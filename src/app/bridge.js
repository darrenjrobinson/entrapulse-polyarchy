// Replaces the SPA's direct-Graph layer: every data need becomes a
// tools/call to the entrapulse-polyarchy server via the MCP Apps host bridge.

let app = null;
let toolCalls = 0;
const countListeners = new Set();
const photoCache = new Map(); // `${kind}:${id}` -> Promise<string|null>

// Photos are asked for one node at a time as a fan-out lands, but each tool
// call is a full host round trip: collect them for a moment and fetch up to
// PHOTO_BATCH_MAX per call (the server batches Graph in turn).
const PHOTO_BATCH_MAX = 100;
const PHOTO_BATCH_DELAY_MS = 30;
let photoQueue = []; // { id, kind, resolve }
let photoTimer = null;

function queuePhoto(kind, id) {
  return new Promise((resolve) => {
    photoQueue.push({ id, kind, resolve });
    if (photoQueue.length >= PHOTO_BATCH_MAX) flushPhotos();
    else photoTimer ??= setTimeout(flushPhotos, PHOTO_BATCH_DELAY_MS);
  });
}

function flushPhotos() {
  clearTimeout(photoTimer);
  photoTimer = null;
  const batch = photoQueue.splice(0, PHOTO_BATCH_MAX);
  if (photoQueue.length) photoTimer = setTimeout(flushPhotos, PHOTO_BATCH_DELAY_MS);
  if (!batch.length) return;
  call('get-photos', { items: batch.map(({ id, kind }) => ({ id, kind })) })
    .then(({ photos }) => batch.forEach((b) => b.resolve(photos?.[b.id] ?? null)))
    .catch(() => batch.forEach((b) => b.resolve(null)));
}

export function setApp(a) {
  app = a;
}

export function onToolCall(fn) {
  countListeners.add(fn);
}

async function call(name, args) {
  toolCalls++;
  countListeners.forEach((fn) => fn(toolCalls));
  const result = await app.callServerTool({
    name,
    arguments: args,
    _meta: { 'polyarchy/origin': 'app' }
  });
  if (result.isError) {
    throw new Error(result.content?.find((c) => c.type === 'text')?.text ?? `${name} failed`);
  }
  return result.structuredContent ?? {};
}

/** One call per double-click/Expand — returns a {nodes, edges, message} delta. */
export function expand(args) {
  return call('polyarchy-expand', args);
}

/** Every path from a user to a group, role or app — see polyarchy-explain-access. */
export function explainAccess(userId, target) {
  return call('polyarchy-explain-access', { userId, target });
}

export async function searchUsers(term) {
  const { users } = await call('polyarchy-search', { term });
  return users ?? [];
}

export async function searchGroups(term) {
  const { groups } = await call('polyarchy-search', { term, scope: 'groups' });
  return groups ?? [];
}

export async function getManager(userId) {
  const { manager } = await call('get-manager', { userId });
  return manager ?? null;
}

/**
 * Node image as a data: URI or null; memoized per kind + id. Users and
 * Microsoft 365 groups get their photo, applications their logo.
 */
export function getAvatarDataUri(kind, id) {
  const key = `${kind}:${id}`;
  if (photoCache.has(key)) return photoCache.get(key);
  const p = (kind !== 'servicePrincipal'
    ? queuePhoto(kind, id)
    : call('get-app-logo', { servicePrincipalId: id }).then(({ dataUri }) => dataUri ?? null))
    .catch(() => null);
  photoCache.set(key, p);
  return p;
}
