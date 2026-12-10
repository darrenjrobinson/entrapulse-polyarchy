// Server-side Microsoft Graph layer — port of the former SPA graph client
// (fetch + Retry-After handling + paging) with delta builders that return
// {nodes, edges} in the exact shape the app's store consumes.

import { AuthManager } from './auth.js';
import { findPaths, memberOfRuleSources } from './paths.js';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const MAX_RETRIES = 3;
/** Graph JSON batching takes at most 20 requests per $batch. */
const BATCH_SIZE = 20;
/** $batch calls in flight at once while fetching many photos. */
const BATCH_CONCURRENCY = 4;
/** Pages of an app's assignees read in full before switching to per-principal lookups. */
const APP_ASSIGNEE_PAGES = 10;
/** Per-principal assignment lookups in flight at once. */
const PRINCIPAL_CONCURRENCY = 6;
/** App logos fetched at once: each is a Graph read or two plus a CDN download. */
const LOGO_CONCURRENCY = 6;

export const USER_FIELDS = [
  'id', 'displayName', 'userPrincipalName', 'mail', 'jobTitle', 'department',
  'companyName', 'city', 'state', 'officeLocation', 'employeeType', 'userType',
  'accountEnabled'
].join(',');

const SELECT = `$select=${USER_FIELDS}`;
/** Service principal fields an explain-access target carries. */
const SP_TARGET_FIELDS = 'id,displayName,appId,appRoleAssignmentRequired';
const GROUP_FIELDS = [
  'id', 'displayName', 'description', 'groupTypes', 'mailEnabled', 'securityEnabled',
  'membershipRule', 'membershipRuleProcessingState', 'isAssignableToRole'
].join(',');

export interface GraphNode {
  id: string;
  type: 'user' | 'group' | 'role' | 'servicePrincipal' | 'attribute';
  label: string;
  data: Record<string, any>;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: 'reportsTo' | 'memberOf' | 'hasRole' | 'assignedApp' | 'attribute';
}

export interface Delta {
  nodes: GraphNode[];
  edges: GraphEdge[];
  message: string;
}

export type AccessTargetType = 'group' | 'role' | 'app';

export interface AccessTarget {
  id: string;
  type: AccessTargetType;
  label: string;
  data?: Record<string, any>;
}

/** polyarchy-explain-access: how one user reaches one group, role or app. */
export interface AccessExplanation extends Delta {
  user: { id: string; label: string };
  target: AccessTarget;
  /** not-required: no assignment, but the app doesn't require one to sign in. */
  verdict: 'granted' | 'not-granted' | 'not-required';
  /** Each path as node ids, user first, target last; shortest first. */
  paths: string[][];
  /** One sentence per path, same order as paths. */
  explanations: string[];
  /** Caveats and insights that are not paths (nesting, rules, PIM). */
  notes: string[];
}

/** The appRoleId Graph uses for "assigned, no specific app role". */
const DEFAULT_ACCESS_ROLE = '00000000-0000-0000-0000-000000000000';

function userNode(u: any): GraphNode {
  return { id: u.id, type: 'user', label: u.displayName ?? u.userPrincipalName ?? u.id, data: u };
}

function groupNode(g: any): GraphNode {
  return { id: g.id, type: 'group', label: g.displayName ?? g.id, data: g };
}

function roleNode(r: any): GraphNode {
  return { id: r.id, type: 'role', label: r.displayName ?? r.id, data: r };
}

function spNode(sp: any): GraphNode {
  return { id: sp.id, type: 'servicePrincipal', label: sp.displayName ?? sp.id, data: sp };
}

function attributeNode(attr: string, value: string): GraphNode {
  return {
    id: `attr:${attr}:${value}`,
    type: 'attribute',
    label: String(value),
    data: { attr, value, description: `Everyone sharing ${attr} = “${value}”` }
  };
}

function edge(source: string, kind: GraphEdge['kind'], target: string): GraphEdge {
  return { id: `${source}|${kind}|${target}`, source, target, kind };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A batch response's headers object with lower-case names. */
function lowerKeys(h: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}

// Pivot attributes may be nested paths like onPremisesExtensionAttributes/
// extensionAttribute9 — $select takes the first segment, the rest resolves in
// JS. The shape is validated because the attr lands inside an OData $filter.
const ATTR_PATH = /^[A-Za-z][A-Za-z0-9]*(\/[A-Za-z][A-Za-z0-9]*)?$/;

function assertAttrPath(attr: string) {
  if (!ATTR_PATH.test(attr)) {
    throw new Error(
      `Invalid attribute path "${attr}" — expected a Graph user property like ` +
      `department or onPremisesExtensionAttributes/extensionAttribute9.`
    );
  }
}

const attrSelectField = (attr: string) => attr.split('/')[0];

// App logos come from two CDNs: a tenant's own branding upload lands on
// Entra's branding CDN (servicePrincipal.info.logoUrl); gallery apps carry
// none there and use their gallery template's logo instead. The URLs come
// from Graph but are fetched server-side, so they're held to https + these
// hosts (SSRF guard). Branding host families match subdomains; the gallery
// host is exact because azureedge.net is a shared CDN domain anyone can get a
// subdomain of. A rejected host is logged to stderr — if a tenant's logos
// stop showing, the line names the host to add.
const LOGO_CDN_HOST_FAMILIES = [
  'aadcdn.microsoftonline-p.com',
  'aadcdn.msftauthimages.net',
  'aadcdn.msauthimages.net',
  'aadcdn.msftauth.net',
  'aadcdn.msauth.net'
];
const LOGO_CDN_EXACT_HOSTS = ['galleryapplogos1.azureedge.net'];
const LOGO_TIMEOUT_MS = 5000;

/**
 * Raster image type from magic bytes, or null. The logo CDNs can't be trusted
 * to label their bytes (the gallery CDN says application/octet-stream, the
 * branding CDN a literal image/*), so the type is read from the file itself.
 * SVG is deliberately not recognised — it can carry script.
 */
export function sniffImageType(b: Uint8Array): string | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((v, k) => b[i + k] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

export function isAllowedLogoUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === 'https:' && (
    LOGO_CDN_EXACT_HOSTS.includes(host) ||
    LOGO_CDN_HOST_FAMILIES.some((h) => host === h || host.endsWith(`.${h}`))
  );
}

const attrValueOf = (obj: any, attr: string) =>
  attr.split('/').reduce((o, k) => o?.[k], obj);

/** Pivot presence: false and 0 are real values — only null/undefined/'' are absent. */
export const hasAttrValue = (value: any) =>
  value !== undefined && value !== null && value !== '';

// Graph boolean properties take unquoted OData literals — 'true' quoted is a 400.
const BOOLEAN_ATTRS = new Set(['accountEnabled', 'onPremisesSyncEnabled']);

/** Serialize a pivot value as an OData $filter literal for the given attr. */
export function odataLiteral(attr: string, value: string): string {
  if (BOOLEAN_ATTRS.has(attr)) {
    const v = String(value).toLowerCase();
    if (v !== 'true' && v !== 'false') {
      throw new Error(`${attr} is a boolean attribute — value must be true or false, got "${value}".`);
    }
    return v;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

export class GraphClient {
  constructor(private auth: AuthManager) {}

  private apiCalls = 0;
  get apiCallCount() { return this.apiCalls; }

  async gfetch(
    path: string,
    opts: { advanced?: boolean; tolerate404?: boolean; raw?: boolean; body?: unknown } = {}
  ): Promise<any> {
    const token = await this.auth.getGraphToken();
    const url = path.startsWith('http') ? path : GRAPH_BASE + path;
    const post = opts.body !== undefined;

    for (let attempt = 0; ; attempt++) {
      this.apiCalls++;
      const res = await fetch(url, {
        // only $batch posts, and it reads nothing but GETs
        ...(post ? { method: 'POST', body: JSON.stringify(opts.body) } : {}),
        headers: {
          Authorization: `Bearer ${token}`,
          ...(post ? { 'Content-Type': 'application/json' } : {}),
          ...(opts.advanced ? { ConsistencyLevel: 'eventual' } : {})
        }
      });

      if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
        const wait = Number(res.headers.get('Retry-After')) || 2 ** attempt;
        await sleep(wait * 1000);
        continue;
      }
      if (res.status === 404 && opts.tolerate404) return null;
      if (res.status === 204) return null;
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err: any = new Error(graphErrorMessage(res.status, path, body));
        err.status = res.status;
        throw err;
      }
      return opts.raw ? res : res.json();
    }
  }

  async getAll(path: string, opts: { advanced?: boolean } = {}): Promise<any[]> {
    const items: any[] = [];
    let next: string | null = path;
    while (next) {
      const page = await this.gfetch(next, opts);
      if (!page) break;
      items.push(...(page.value ?? []));
      next = page['@odata.nextLink'] ?? null;
    }
    return items;
  }

  // ---------- queries ----------

  getMe() {
    return this.gfetch(`/me?${SELECT}`);
  }

  getUser(id: string) {
    return this.gfetch(`/users/${id}?${SELECT}`);
  }

  async getManager(id: string) {
    return this.gfetch(`/users/${id}/manager?${SELECT}`, { tolerate404: true });
  }

  async getManagerChain(id: string): Promise<any[]> {
    const chain: any[] = [];
    const seen = new Set([id]);
    let current = id;
    while (true) {
      const mgr = await this.getManager(current);
      if (!mgr || seen.has(mgr.id)) break; // top of chain, or a cycle in dirty data
      chain.push(mgr);
      seen.add(mgr.id);
      current = mgr.id;
    }
    return chain;
  }

  getDirectReports(id: string) {
    return this.getAll(`/users/${id}/directReports?${SELECT}`);
  }

  async getMemberships(id: string) {
    const items = await this.getAll(
      `/users/${id}/memberOf?$select=${GROUP_FIELDS}`
    );
    return {
      groups: items.filter((o) => o['@odata.type'] === '#microsoft.graph.group'),
      roles: items.filter((o) => o['@odata.type'] === '#microsoft.graph.directoryRole')
    };
  }

  async getGroupMembers(groupId: string) {
    const items = await this.getAll(`/groups/${groupId}/members?${SELECT}`);
    return items.filter((o) => o['@odata.type'] === '#microsoft.graph.user');
  }

  async getRoleMembers(roleId: string) {
    const items = await this.getAll(`/directoryRoles/${roleId}/members?${SELECT}`);
    return items.filter((o) => o['@odata.type'] === '#microsoft.graph.user');
  }

  getAppRoleAssignments(userId: string) {
    return this.getAll(`/users/${userId}/appRoleAssignments`);
  }

  async searchUsers(term: string): Promise<any[]> {
    const q = encodeURIComponent(`"displayName:${term}" OR "userPrincipalName:${term}"`);
    const page = await this.gfetch(`/users?$search=${q}&${SELECT}&$top=15`, { advanced: true });
    return page?.value ?? [];
  }

  /** Groups by display name (tokenised) or mail (prefix) — $search needs the eventual-consistency header. */
  async searchGroups(term: string): Promise<any[]> {
    const q = encodeURIComponent(`"displayName:${term}" OR "mail:${term}"`);
    const page = await this.gfetch(`/groups?$search=${q}&$select=${GROUP_FIELDS}&$top=15`, { advanced: true });
    return page?.value ?? [];
  }

  getUsersByAttribute(attr: string, value: string) {
    assertAttrPath(attr);
    const filter = encodeURIComponent(`${attr} eq ${odataLiteral(attr, value)}`);
    // cohort members carry the pivot attribute too, so client-side re-pivots see it
    return this.getAll(
      `/users?$filter=${filter}&$count=true&${SELECT},${attrSelectField(attr)}`,
      { advanced: true }
    );
  }

  /**
   * 48x48 photo as a data: URI (CSP-allowed in the iframe), or null. Users by
   * default; `groups` reads a Microsoft 365 group's photo (only Unified groups
   * carry one — the app doesn't ask for the rest).
   */
  async getPhotoDataUri(id: string, entity: 'users' | 'groups' = 'users'): Promise<string | null> {
    try {
      const res: Response | null = await this.gfetch(`/${entity}/${id}/photos/48x48/$value`, {
        raw: true,
        tolerate404: true
      });
      if (!res) return null;
      const contentType = res.headers.get('Content-Type') ?? 'image/jpeg';
      const buf = Buffer.from(await res.arrayBuffer());
      return `data:${contentType};base64,${buf.toString('base64')}`;
    } catch {
      return null; // 401/403 in some tenants — the app falls back to initials
    }
  }

  /**
   * Many 48x48 photos at once, through Graph JSON batching: 20 per $batch, a
   * few batches in flight. Returns id -> data: URI, or null for no photo (or
   * any failure: the app falls back to initials). Throttled requests inside a
   * batch are retried after their Retry-After, as Graph's guidance asks.
   */
  async getPhotoDataUris(
    items: { id: string; entity: 'users' | 'groups' }[]
  ): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    const seen = new Set<string>();
    const unique = items.filter((it) => !seen.has(it.id) && seen.add(it.id));
    const chunks: (typeof unique)[] = [];
    for (let i = 0; i < unique.length; i += BATCH_SIZE) chunks.push(unique.slice(i, i + BATCH_SIZE));
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) await this.photoBatch(chunks[next++], out);
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, chunks.length) }, worker));
    for (const it of unique) if (!(it.id in out)) out[it.id] = null;
    return out;
  }

  private async photoBatch(chunk: { id: string; entity: 'users' | 'groups' }[], out: Record<string, string | null>) {
    let pending = chunk;
    for (let attempt = 0; pending.length; attempt++) {
      let res: any;
      try {
        res = await this.gfetch('/$batch', {
          body: {
            requests: pending.map((it, i) => ({
              id: String(i),
              method: 'GET',
              url: `/${it.entity}/${it.id}/photos/48x48/$value`
            }))
          }
        });
      } catch {
        return; // the whole batch failed: initials for these
      }
      const retry: typeof pending = [];
      let wait = 0;
      for (const r of res?.responses ?? []) {
        const it = pending[Number(r.id)];
        if (!it) continue;
        const headers = lowerKeys(r.headers);
        if ((r.status === 429 || r.status === 503) && attempt < MAX_RETRIES) {
          retry.push(it);
          wait = Math.max(wait, Number(headers['retry-after']) || 2 ** attempt);
          continue;
        }
        // a binary body comes back base64-encoded in the batch response
        out[it.id] = r.status === 200 && typeof r.body === 'string' && r.body
          ? `data:${headers['content-type'] ?? 'image/jpeg'};base64,${r.body}`
          : null;
      }
      if (!retry.length) return;
      pending = retry;
      await sleep(wait * 1000);
    }
  }

  /**
   * Where an application's logo lives: the tenant's own branding upload
   * (servicePrincipal.info.logoUrl) wins; a gallery app has none there, so
   * fall back to its gallery template's logoUrl. Microsoft first-party apps
   * have neither — null, and the app keeps its icon.
   */
  async getAppLogoUrl(spId: string): Promise<string | null> {
    const sp = await this.gfetch(
      `/servicePrincipals/${spId}?$select=id,info,applicationTemplateId`,
      { tolerate404: true }
    );
    if (sp?.info?.logoUrl) return sp.info.logoUrl;
    if (!sp?.applicationTemplateId) return null;
    const tpl = await this.gfetch(
      `/applicationTemplates/${sp.applicationTemplateId}?$select=id,logoUrl`,
      { tolerate404: true }
    );
    return tpl?.logoUrl ?? null;
  }

  /**
   * An application's logo (see getAppLogoUrl) as a data: URI, or null when it
   * has none or anything fails — the app keeps the app icon. The iframe CSP
   * allows no external hosts, so the CDN bytes are inlined like photos. The
   * CDN fetch is a plain fetch: the Graph bearer token must never leave for it.
   */
  async getAppLogoDataUri(spId: string): Promise<string | null> {
    try {
      const logoUrl = await this.getAppLogoUrl(spId);
      if (!logoUrl) return null;
      if (!isAllowedLogoUrl(logoUrl)) {
        console.error(`[polyarchy] app logo host not allowlisted, skipped: ${logoUrl}`);
        return null;
      }
      // redirect: 'error' — the allowlist vets only this URL, so a redirect
      // (to an off-list, http or internal host) must never be followed.
      const res = await fetch(logoUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(LOGO_TIMEOUT_MS)
      });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      const contentType = sniffImageType(buf);
      if (!contentType) return null;
      return `data:${contentType};base64,${buf.toString('base64')}`;
    } catch {
      return null; // 403 without Application.Read.All, CDN timeout — icon fallback
    }
  }

  /**
   * Many applications' logos (see getAppLogoDataUri), a few at a time.
   * Returns service principal id -> data: URI, or null for no logo.
   */
  async getAppLogoDataUris(spIds: string[]): Promise<Record<string, string | null>> {
    const ids = [...new Set(spIds)];
    const out: Record<string, string | null> = {};
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        out[id] = await this.getAppLogoDataUri(id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(LOGO_CONCURRENCY, ids.length) }, worker));
    return out;
  }

  // ---------- delta builders (mirror the former SPA expandNode dispatch) ----------

  async expandUserOrg(userId: string): Promise<Delta> {
    const user = await this.getUser(userId);
    const [chain, reports] = await Promise.all([
      this.getManagerChain(userId),
      this.getDirectReports(userId)
    ]);
    const nodes: GraphNode[] = [userNode(user)];
    const edges: GraphEdge[] = [];
    let childId = userId;
    for (const mgr of chain) {
      nodes.push(userNode(mgr));
      edges.push(edge(childId, 'reportsTo', mgr.id));
      childId = mgr.id;
    }
    for (const r of reports) {
      nodes.push(userNode(r));
      edges.push(edge(r.id, 'reportsTo', userId));
    }
    return { nodes, edges, message: `${user.displayName}: ${chain.length} up, ${reports.length} down` };
  }

  async expandUserGroups(userId: string): Promise<Delta> {
    const { groups } = await this.getMemberships(userId);
    return {
      nodes: groups.map(groupNode),
      edges: groups.map((g) => edge(userId, 'memberOf', g.id)),
      message: `${groups.length} group${groups.length === 1 ? '' : 's'}`
    };
  }

  async expandUserAccess(userId: string): Promise<Delta> {
    const [{ groups, roles }, assignments] = await Promise.all([
      this.getMemberships(userId),
      this.getAppRoleAssignments(userId)
    ]);
    const nodes: GraphNode[] = [...roles.map(roleNode)];
    const edges: GraphEdge[] = [...roles.map((r) => edge(userId, 'hasRole', r.id))];
    // /users/{id}/appRoleAssignments also returns assignments made to the
    // user's direct groups (principalType 'Group'): draw those as
    // user → group → app, not as if the app were assigned to the user
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const apps = new Set<string>();
    for (const a of assignments) {
      apps.add(a.resourceId);
      nodes.push(spNode({ id: a.resourceId, displayName: a.resourceDisplayName }));
      if (viaGroup(a, userId)) {
        nodes.push(groupNode(groupById.get(a.principalId) ?? { id: a.principalId, displayName: a.principalDisplayName }));
        edges.push(edge(userId, 'memberOf', a.principalId));
        edges.push(edge(a.principalId, 'assignedApp', a.resourceId));
      } else {
        edges.push(edge(userId, 'assignedApp', a.resourceId));
      }
    }
    return { nodes, edges, message: `${roles.length} roles, ${apps.size} apps` };
  }

  async expandUserAttribute(userId: string, attr: string): Promise<Delta> {
    assertAttrPath(attr);
    const user = await this.gfetch(`/users/${userId}?${SELECT},${attrSelectField(attr)}`);
    const value = attrValueOf(user, attr);
    if (!hasAttrValue(value)) return { nodes: [], edges: [], message: `${user.displayName} has no ${attr}` };
    const hub = attributeNode(attr, value);
    return {
      nodes: [hub],
      edges: [edge(userId, 'attribute', hub.id)],
      message: `${attr}: ${value}`
    };
  }

  async expandGroup(groupId: string): Promise<Delta> {
    const members = await this.getGroupMembers(groupId);
    return {
      nodes: members.map(userNode),
      edges: members.map((m) => edge(m.id, 'memberOf', groupId)),
      message: `${members.length} members`
    };
  }

  async expandRole(roleId: string): Promise<Delta> {
    const members = await this.getRoleMembers(roleId);
    return {
      nodes: members.map(userNode),
      edges: members.map((m) => edge(m.id, 'hasRole', roleId)),
      message: `${members.length} members`
    };
  }

  async expandAttributeCohort(attr: string, value: string): Promise<Delta> {
    const cohort = await this.getUsersByAttribute(attr, value);
    const hub = attributeNode(attr, value);
    return {
      nodes: [hub, ...cohort.map(userNode)],
      edges: cohort.map((u) => edge(u.id, 'attribute', hub.id)),
      message: `${attr}: ${value} — ${cohort.length} people`
    };
  }

  /** Seed graph for visualize-identity: focus + org neighborhood. */
  async seed(userId: string): Promise<Delta & { focusId: string }> {
    const delta = await this.expandUserOrg(userId);
    return { ...delta, focusId: userId };
  }

  // ---------- explain access (polyarchy-explain-access) ----------

  /** Every group and role the user belongs to, directly or through nesting. */
  async getTransitiveMemberships(userId: string) {
    const items = await this.getAll(`/users/${userId}/transitiveMemberOf?$select=${GROUP_FIELDS}`);
    return {
      groups: items.filter((o) => o['@odata.type'] === '#microsoft.graph.group'),
      roles: items.filter((o) => o['@odata.type'] === '#microsoft.graph.directoryRole')
    };
  }

  /** Ids of the groups and roles a group is itself a direct member of. */
  async getGroupParents(groupId: string): Promise<string[]> {
    const items = await this.getAll(`/groups/${groupId}/memberOf?$select=id`);
    return items.map((o) => o.id);
  }

  async searchServicePrincipals(term: string): Promise<any[]> {
    const q = encodeURIComponent(`"displayName:${term}"`);
    const res = await this.gfetch(`/servicePrincipals?$search=${q}&$select=${SP_TARGET_FIELDS}&$top=15`, {
      advanced: true
    });
    return res?.value ?? [];
  }

  /** Activated directory roles whose name contains the term (the list is short, so match locally). */
  async findDirectoryRoles(term: string): Promise<any[]> {
    const roles = await this.getAll('/directoryRoles?$select=id,displayName,description,roleTemplateId');
    const t = term.toLowerCase();
    return roles.filter((r) => String(r.displayName ?? '').toLowerCase().includes(t));
  }

  /**
   * An explain-access target by object id, through the typed endpoints the
   * documented scopes already cover (/directoryObjects would need
   * Directory.Read.All). type narrows the lookup when the caller knows it.
   * Null when nothing matches; a lookup error surfaces only if no other
   * lookup found the object.
   */
  async getAccessTargetById(id: string, type?: AccessTargetType): Promise<AccessTarget | null> {
    const want = (t: AccessTargetType) => !type || type === t;
    const lower = id.toLowerCase(); // GUIDs are accepted in any case; Graph returns them lower-case
    const lookups = await Promise.allSettled([
      want('group') ? this.gfetch(`/groups/${id}?$select=${GROUP_FIELDS}`, { tolerate404: true }) : null,
      want('role')
        ? this.getAll('/directoryRoles?$select=id,displayName,description,roleTemplateId').then(
            (roles) => roles.find((r) => r.id?.toLowerCase() === lower || r.roleTemplateId?.toLowerCase() === lower) ?? null
          )
        : null,
      want('app') ? this.gfetch(`/servicePrincipals/${id}?$select=${SP_TARGET_FIELDS}`, { tolerate404: true }) : null
    ]);
    const types: AccessTargetType[] = ['group', 'role', 'app'];
    for (let i = 0; i < lookups.length; i++) {
      const l = lookups[i];
      if (l.status === 'fulfilled' && l.value) {
        return { id: l.value.id, type: types[i], label: l.value.displayName ?? l.value.id, data: l.value };
      }
    }
    const failed = lookups.find((l): l is PromiseRejectedResult => l.status === 'rejected');
    if (failed) throw failed.reason;
    return null;
  }

  /**
   * Who holds a role and where: principal id → the directory scopes of their
   * active assignments ('/' is the whole tenant, '/administrativeUnits/{id}'
   * one unit). PIM-eligible assignments aren't included.
   */
  async getRoleAssignmentScopes(roleTemplateId: string): Promise<Map<string, string[]>> {
    const filter = encodeURIComponent(`roleDefinitionId eq '${roleTemplateId}'`);
    const items = await this.getAll(
      `/roleManagement/directory/roleAssignments?$filter=${filter}&$select=principalId,directoryScopeId`
    );
    const scopes = new Map<string, string[]>();
    for (const a of items) {
      const list = scopes.get(a.principalId) ?? [];
      list.push(a.directoryScopeId ?? '/');
      scopes.set(a.principalId, list);
    }
    return scopes;
  }

  /** The app's roles (appRoleId → display name) and whether sign-in needs an assignment. */
  async getAppAccessSettings(spId: string): Promise<{ roleNames: Map<string, string>; assignmentRequired: boolean | null }> {
    const sp = await this.gfetch(`/servicePrincipals/${spId}?$select=id,appRoles,appRoleAssignmentRequired`, {
      tolerate404: true
    });
    const roleNames = new Map<string, string>([[DEFAULT_ACCESS_ROLE, 'Default access']]);
    for (const r of sp?.appRoles ?? []) roleNames.set(r.id, r.displayName ?? r.value ?? r.id);
    return { roleNames, assignmentRequired: typeof sp?.appRoleAssignmentRequired === 'boolean' ? sp.appRoleAssignmentRequired : null };
  }

  /**
   * An app's assignees (users, groups, service principals), read a bounded
   * number of pages so a widely assigned app can't cost hundreds of calls.
   * complete is false when there were more pages than that.
   */
  async getAppAssignees(spId: string): Promise<{ items: any[]; complete: boolean }> {
    const items: any[] = [];
    let next: string | null =
      `/servicePrincipals/${spId}/appRoleAssignedTo?$select=principalId,principalType,principalDisplayName,appRoleId`;
    for (let page = 0; next && page < APP_ASSIGNEE_PAGES; page++) {
      const res = await this.gfetch(next);
      items.push(...(res?.value ?? []));
      next = res?.['@odata.nextLink'] ?? null;
    }
    return { items, complete: !next };
  }

  /**
   * An app's assignments to particular principals, one filtered read each, a
   * few at a time. appRoleAssignedTo rejects a principalId filter but accepts
   * principalDisplayName, so filter by name and keep only the matching ids.
   */
  async getAppAssignmentsFor(spId: string, principals: { id: string; displayName?: string }[]): Promise<any[]> {
    const named = principals.filter((p) => p.displayName);
    const out: any[] = [];
    let i = 0;
    const worker = async () => {
      while (i < named.length) {
        const p = named[i++];
        const filter = encodeURIComponent(`principalDisplayName eq '${p.displayName!.replace(/'/g, "''")}'`);
        const rows = await this.getAll(
          `/servicePrincipals/${spId}/appRoleAssignedTo?$filter=${filter}&$select=principalId,principalType,principalDisplayName,appRoleId`
        );
        out.push(...rows.filter((r) => r.principalId === p.id));
      }
    };
    await Promise.all(Array.from({ length: Math.min(PRINCIPAL_CONCURRENCY, named.length) }, worker));
    return out;
  }

  /**
   * How userId reaches target: every path through direct and nested group
   * membership, role-assignable groups and group app assignments, plus notes
   * for the things a path can't show (nesting that grants nothing, rule-based
   * membership, PIM).
   */
  async explainAccess(userId: string, target: AccessTarget): Promise<AccessExplanation> {
    const [user, direct, transitive] = await Promise.all([
      this.getUser(userId),
      this.getMemberships(userId),
      this.getTransitiveMemberships(userId)
    ]);
    const nodes = new Map<string, GraphNode>([[user.id, userNode(user)]]);
    const edges = new Map<string, GraphEdge>();
    const notes: string[] = [];
    const found: { path: string[]; text: string }[] = [];
    let assignmentNotRequired = false;

    const groupInfo = new Map<string, any>();
    for (const g of [...transitive.groups, ...direct.groups]) groupInfo.set(g.id, g);
    const directGroupIds = new Set(direct.groups.map((g) => g.id));
    const transitiveGroupIds = new Set(transitive.groups.map((g) => g.id));
    const name = (id: string) =>
      id === user.id ? user.displayName : id === target.id ? target.label : groupInfo.get(id)?.displayName ?? id;
    const chain = (path: string[]) => path.map(name).join(' → ');

    const targetNode: GraphNode =
      target.type === 'group'
        ? groupNode(groupInfo.get(target.id) ?? { id: target.id, displayName: target.label, ...target.data })
        : target.type === 'role'
          ? roleNode({ id: target.id, displayName: target.label, ...target.data })
          : spNode({ id: target.id, displayName: target.label, ...target.data });
    nodes.set(target.id, targetNode);

    /** Draw a path: member → group edges, then the last hop by target type. */
    const addPath = (path: string[], text: string) => {
      for (let i = 1; i < path.length; i++) {
        const [from, to] = [path[i - 1], path[i]];
        if (to !== target.id) {
          nodes.set(to, groupNode(groupInfo.get(to) ?? { id: to, displayName: to }));
          edges.set(`${from}|memberOf|${to}`, edge(from, 'memberOf', to));
        } else {
          const kind = target.type === 'group' ? 'memberOf' : target.type === 'role' ? 'hasRole' : 'assignedApp';
          edges.set(`${from}|${kind}|${to}`, edge(from, kind, to));
        }
      }
      found.push({ path, text });
    };

    if (target.type === 'group') {
      if (transitiveGroupIds.has(target.id)) {
        const parentsOf = async (id: string) =>
          id === user.id
            ? [...directGroupIds]
            : (await this.getGroupParents(id)).filter((p) => transitiveGroupIds.has(p));
        const { paths, truncated } = await findPaths(user.id, target.id, parentsOf);
        for (const p of paths) {
          addPath(p, p.length === 2 ? `Direct member of ${target.label}.` : `Member through nesting: ${chain(p)}.`);
        }
        if (!found.length) {
          notes.push(`Entra lists ${user.displayName} as a nested member of ${target.label}, but the chain is too deep or too wide to trace here.`);
        } else if (truncated) {
          notes.push(
            `The search stopped at its limits (10 paths, 8 levels of nesting, 200 group lookups), so ${user.displayName} ` +
            `may reach ${target.label} by more routes than shown. Each route grants access, so all of them matter when removing it.`
          );
        }
      }
    } else if (target.type === 'role') {
      const templateId = target.data?.roleTemplateId;
      const holders = templateId ? await this.getRoleAssignmentScopes(templateId) : new Map<string, string[]>();
      const userScopes = holders.get(user.id);
      if (direct.roles.some((r) => r.id === target.id) || userScopes) {
        addPath([user.id, target.id], `Assigned ${target.label} directly${scopeText(userScopes)}.`);
      }
      // role-assignable groups can't be nested, so only direct groups can carry a role
      for (const g of direct.groups.filter((x) => x.isAssignableToRole)) {
        const groupScopes = holders.get(g.id);
        if (!groupScopes) continue;
        addPath(
          [user.id, g.id, target.id],
          `Member of role-assignable group ${g.displayName}, which holds ${target.label}${scopeText(groupScopes)}.`
        );
      }
      if ([userScopes, ...direct.groups.map((g) => holders.get(g.id))].some((sc) => sc?.some((x) => x !== '/'))) {
        notes.push('A role assigned at an administrative-unit scope applies only to the objects in that unit, not the whole tenant.');
      }
      if (!found.length && transitive.roles.some((r) => r.id === target.id)) {
        notes.push(`Entra lists ${user.displayName} as holding ${target.label}, but not through a direct assignment or a role-assignable group this tool can see.`);
      }
      notes.push('Only active role assignments are shown; PIM-eligible assignments are not included.');
    } else {
      // everything comes from the app's own assignee list (Application.Read.All);
      // a user's /appRoleAssignments would need Directory.Read.All
      const [settings, assignees] = await Promise.all([
        this.getAppAccessSettings(target.id),
        this.getAppAssignees(target.id)
      ]);
      const mine = new Set([user.id, ...directGroupIds]);
      const relevant = assignees.complete
        ? assignees.items.filter((a: any) => mine.has(a.principalId))
        : await this.getAppAssignmentsFor(target.id, [user, ...direct.groups]); // too many to read: ask about this person's own
      for (const a of relevant) {
        const role = settings.roleNames.get(a.appRoleId) ?? 'an app role';
        if (viaGroup(a, user.id)) {
          if (!groupInfo.has(a.principalId)) groupInfo.set(a.principalId, { id: a.principalId, displayName: a.principalDisplayName });
          addPath([user.id, a.principalId, target.id], `Member of ${a.principalDisplayName}, which is assigned ${target.label} (${role}).`);
        } else {
          addPath([user.id, target.id], `Assigned ${target.label} directly (${role}).`);
        }
      }
      // Entra gives an app assignment to a group's direct members only
      for (const a of assignees.items) {
        if (a.principalType !== 'Group' || directGroupIds.has(a.principalId) || !transitiveGroupIds.has(a.principalId)) continue;
        notes.push(
          `${user.displayName} is in ${a.principalDisplayName} only through nesting. ${a.principalDisplayName} is assigned ` +
          `${target.label}, but Entra passes app assignments to a group's direct members only, so this grants nothing.`
        );
      }
      if (!assignees.complete) {
        notes.push(
          `${target.label} has more assignments than this tool reads in full, so the check for groups ${user.displayName} ` +
          `reaches only through nesting covered the first ${assignees.items.length}.`
        );
      }
      if (settings.assignmentRequired === false) {
        notes.push(
          found.length
            ? `${target.label} doesn't require assignment, so ${user.displayName} could sign in even without the assignments above.`
            : `${target.label} doesn't require assignment: anyone in the tenant can sign in to it without one, so having no ` +
              `assignment doesn't mean ${user.displayName} has no access.`
        );
      }
      assignmentNotRequired = settings.assignmentRequired === false;
    }

    // dynamic groups on a path: say which rule put the user there
    for (const id of new Set(found.flatMap((f) => f.path))) {
      const g = groupInfo.get(id);
      if (!g || !(g.groupTypes ?? []).includes('DynamicMembership')) continue;
      const sources = memberOfRuleSources(g.membershipRule).filter((s) => directGroupIds.has(s));
      if (sources.length) {
        const via = sources.map((s) => groupInfo.get(s)?.displayName ?? s).join(', ');
        notes.push(
          `${g.displayName} is rule-based, and ${user.displayName} currently matches its rule as a direct member of ${via}. ` +
          `Rules that use memberOf update about twice a day, so the membership Entra holds may come from an earlier ` +
          `evaluation; a change to the source groups can take hours to show.`
        );
      }
      if (g.membershipRuleProcessingState === 'Paused') {
        notes.push(`${g.displayName}'s membership rule is paused, so its membership is frozen.`);
      }
    }

    // shortest first across all the ways a path was found (stable for equal lengths)
    found.sort((a, b) => a.path.length - b.path.length);
    const paths = found.map((f) => f.path);
    const verdict: AccessExplanation['verdict'] =
      paths.length || notes.some((n) => n.startsWith(`Entra lists`))
        ? 'granted'
        : assignmentNotRequired ? 'not-required' : 'not-granted';
    const message =
      verdict === 'granted'
        ? `${user.displayName} → ${target.label}: ${paths.length} path${paths.length === 1 ? '' : 's'}`
        : verdict === 'not-required'
          ? `${user.displayName} has no assignment to ${target.label}, but it doesn't require one`
          : `${user.displayName} has no access to ${target.label} that Entra shows`;
    return {
      user: { id: user.id, label: user.displayName },
      target,
      verdict,
      paths,
      explanations: found.map((f) => f.text),
      notes,
      nodes: [...nodes.values()],
      edges: [...edges.values()],
      message
    };
  }

  // ---------- structured report (polyarchy-report — semantic JSON, not nodes/edges) ----------

  async report(userId: string, dimensions: string[]): Promise<Record<string, any>> {
    const want = (d: string) => dimensions.includes('all') || dimensions.includes(d);
    const user = await this.getUser(userId);
    const report: Record<string, any> = { user: reportUser(user) };

    const tasks: Promise<void>[] = [];
    if (want('org')) {
      tasks.push((async () => {
        const [chain, reports] = await Promise.all([
          this.getManagerChain(userId),
          this.getDirectReports(userId)
        ]);
        report.org = {
          managerChain: chain.map(reportUser), // immediate manager first, root last
          directReports: reports.map(reportUser)
        };
      })());
    }
    if (want('groups') || want('roles')) {
      tasks.push((async () => {
        const { groups, roles } = await this.getMemberships(userId);
        if (want('groups')) report.groups = groups.map(reportGroup);
        if (want('roles')) {
          report.roles = roles.map((r) => ({
            id: r.id, displayName: r.displayName, description: r.description
          }));
        }
      })());
    }
    if (want('applications')) {
      tasks.push((async () => {
        const assignments = await this.getAppRoleAssignments(userId);
        report.applications = assignments.map((a: any) => ({
          id: a.resourceId,
          displayName: a.resourceDisplayName,
          // assigned to one of the user's direct groups rather than to the user
          ...(viaGroup(a, userId)
            ? { via: { groupId: a.principalId, displayName: a.principalDisplayName } }
            : {})
        }));
      })());
    }
    await Promise.all(tasks);

    if (want('attributes')) {
      const { mail, jobTitle, department, companyName, city, state, officeLocation,
        employeeType, userType, accountEnabled } = user;
      report.attributes = { mail, jobTitle, department, companyName, city, state,
        officeLocation, employeeType, userType, accountEnabled };
    }
    return report;
  }
}

/** An app role assignment granted to one of the user's groups, not to the user. */
/** " (at the whole tenant / administrative unit …)" for a role assignment's scopes; empty for tenant-wide only. */
function scopeText(scopes: string[] | undefined): string {
  if (!scopes?.length || scopes.every((x) => x === '/')) return '';
  const where = [...new Set(scopes)].map((x) =>
    x === '/' ? 'the whole tenant' : x.startsWith('/administrativeUnits/') ? `administrative unit ${x.split('/')[2]}` : `scope ${x}`
  );
  return `, at ${where.join(' and ')}`;
}

function viaGroup(a: any, userId: string): boolean {
  return a.principalType === 'Group' && a.principalId !== userId;
}

function reportUser(u: any) {
  const { id, displayName, userPrincipalName, jobTitle, department } = u;
  return { id, displayName, userPrincipalName, jobTitle, department };
}

export function reportGroup(g: any) {
  const dynamic = (g.groupTypes ?? []).includes('DynamicMembership');
  return {
    id: g.id,
    displayName: g.displayName,
    description: g.description,
    type: groupKind(g),
    membership: dynamic ? 'dynamic' : 'assigned',
    ...(dynamic && g.membershipRule ? { membershipRule: g.membershipRule } : {})
  };
}

function groupKind(g: any): string {
  if ((g.groupTypes ?? []).includes('Unified')) return 'Microsoft 365';
  if (g.securityEnabled && g.mailEnabled) return 'Mail-enabled security';
  if (g.securityEnabled) return 'Security';
  if (g.mailEnabled) return 'Distribution list';
  return 'Unknown';
}

/** Errors double as model guidance (the Lokka pattern). */
function graphErrorMessage(status: number, path: string, body: string): string {
  const detail = body.slice(0, 300);
  if (status === 401) {
    return `Graph returned 401 (not signed in or token expired) on ${path}. ` +
      `Tell the user a sign-in is required — in interactive mode a browser window opens on retry; ` +
      `in token mode call set-access-token with a fresh token. Detail: ${detail}`;
  }
  if (status === 403) {
    // a person's app assignments are the one read Application.Read.All doesn't cover
    const scope = /^\/users\/[^/?]+\/appRoleAssignments/.test(path)
      ? 'Directory.Read.All (a person\'s app assignments need it; Application.Read.All is not enough)'
      : 'likely User.Read.All, Group.Read.All, RoleManagement.Read.Directory, Application.Read.All ' +
        'or Directory.Read.All depending on the view';
    return `Graph returned 403 (missing permission) on ${path}. ` +
      `The signed-in identity lacks a required scope — ${scope}. ` +
      `Explain which consent is missing. Detail: ${detail}`;
  }
  return `Graph ${status} on ${path}: ${detail}`;
}
