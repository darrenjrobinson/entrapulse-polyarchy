// Unit tests for the server Graph layer, driven against the built output like
// the integration suite (pretest runs build:server). gfetch is shadowed
// per-instance so no network or sign-in is involved.

import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphClient, hasAttrValue, isAllowedLogoUrl, odataLiteral, sniffImageType } from '../build/server/graph.js';

const stubClient = () => new GraphClient({ getGraphToken: async () => 'token' });

test('odataLiteral quotes and escapes string values', () => {
  assert.equal(odataLiteral('department', "O'Brien"), "'O''Brien'");
});

test('odataLiteral emits unquoted lowercase literals for boolean attributes', () => {
  assert.equal(odataLiteral('accountEnabled', 'true'), 'true');
  assert.equal(odataLiteral('accountEnabled', 'False'), 'false');
  assert.equal(odataLiteral('onPremisesSyncEnabled', 'true'), 'true');
});

test('odataLiteral rejects non-boolean values for boolean attributes', () => {
  assert.throws(() => odataLiteral('accountEnabled', 'yes'), /true or false/);
});

test('hasAttrValue treats false and 0 as present, null/undefined/empty as absent', () => {
  for (const present of [false, 0, 'Sales']) {
    assert.equal(hasAttrValue(present), true, `expected present: ${String(present)}`);
  }
  for (const absent of [undefined, null, '']) {
    assert.equal(hasAttrValue(absent), false, `expected absent: ${String(absent)}`);
  }
});

test('getUsersByAttribute builds an unquoted boolean $filter', async () => {
  const client = stubClient();
  const paths = [];
  client.gfetch = async (path) => {
    paths.push(path);
    return { value: [] };
  };

  await client.getUsersByAttribute('accountEnabled', 'true');

  assert.match(paths[0], /\$filter=accountEnabled%20eq%20true&/);
});

test('getUsersByAttribute still quotes and escapes string values', async () => {
  const client = stubClient();
  const paths = [];
  client.gfetch = async (path) => {
    paths.push(path);
    return { value: [] };
  };

  await client.getUsersByAttribute('department', "O'Brien");

  assert.ok(paths[0].includes(encodeURIComponent("department eq 'O''Brien'")));
});

test('expandUserAttribute builds a hub for a false-valued attribute', async () => {
  const client = stubClient();
  client.gfetch = async () => ({ id: 'u1', displayName: 'Miriam', accountEnabled: false });

  const delta = await client.expandUserAttribute('u1', 'accountEnabled');

  assert.equal(delta.nodes.length, 1);
  assert.equal(delta.nodes[0].id, 'attr:accountEnabled:false');
  assert.equal(delta.edges.length, 1);
  assert.doesNotMatch(delta.message, /has no/);
});

test('expandUserAttribute still reports a genuinely absent attribute', async () => {
  const client = stubClient();
  client.gfetch = async () => ({ id: 'u1', displayName: 'Miriam' });

  const delta = await client.expandUserAttribute('u1', 'department');

  assert.deepEqual(delta.nodes, []);
  assert.deepEqual(delta.edges, []);
  assert.match(delta.message, /has no department/);
});

// ---------- node images: group photos + application logos ----------

const SP = '00000000-0000-0000-0000-000000000001';
const CDN = 'https://secure.aadcdn.microsoftonline-p.com/abc/appbranding/xyz/1.0/LogoImage';
// a PNG signature + filler: the logo path sniffs types from the bytes
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_URI = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;

/** Swap globalThis.fetch (the CDN leg) for the duration of fn. */
async function withFetch(impl, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return impl(url, init);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

test('getPhotoDataUri reads a group photo from /groups when asked', async () => {
  const client = stubClient();
  const paths = [];
  client.gfetch = async (path) => {
    paths.push(path);
    return new Response(new Uint8Array([7]), { headers: { 'Content-Type': 'image/jpeg' } });
  };

  assert.equal(await client.getPhotoDataUri('g1', 'groups'), 'data:image/jpeg;base64,Bw==');
  await client.getPhotoDataUri('u1');
  assert.deepEqual(paths, ['/groups/g1/photos/48x48/$value', '/users/u1/photos/48x48/$value']);
});

test('getPhotoDataUris batches 20 per $batch, by entity, deduplicated', async () => {
  const client = stubClient();
  const batches = [];
  client.gfetch = async (path, opts) => {
    assert.equal(path, '/$batch');
    batches.push(opts.body.requests);
    return {
      responses: opts.body.requests.map((r) => r.url.includes('/nophoto')
        ? { id: r.id, status: 404, body: { error: { code: 'ImageNotFound' } } }
        : { id: r.id, status: 200, headers: { 'Content-Type': 'image/png' }, body: 'AAEC' })
    };
  };
  const items = [
    ...Array.from({ length: 24 }, (_, i) => ({ id: 'u' + i, entity: 'users' })),
    { id: 'g1', entity: 'groups' },
    { id: 'u0', entity: 'users' }, // asked twice, fetched once
    { id: 'nophoto', entity: 'users' }
  ];
  const photos = await client.getPhotoDataUris(items);
  assert.deepEqual(batches.map((b) => b.length), [20, 6]);
  assert.ok(batches.flat().every((r) => r.method === 'GET' && /\/photos\/48x48\/\$value$/.test(r.url)));
  assert.ok(batches.flat().some((r) => r.url === '/groups/g1/photos/48x48/$value'));
  assert.equal(photos.u0, 'data:image/png;base64,AAEC');
  assert.equal(photos.g1, 'data:image/png;base64,AAEC');
  assert.equal(photos.nophoto, null);
  assert.equal(Object.keys(photos).length, 26);
});

test('getPhotoDataUris retries throttled requests and gives up quietly on failure', async () => {
  const client = stubClient();
  let round = 0;
  client.gfetch = async (_path, opts) => {
    round++;
    return {
      responses: opts.body.requests.map((r) => r.url.startsWith('/users/slow/') && round === 1
        ? { id: r.id, status: 429, headers: { 'retry-after': '0' } }
        : { id: r.id, status: 200, headers: {}, body: 'Bw==' })
    };
  };
  const photos = await client.getPhotoDataUris([{ id: 'slow', entity: 'users' }, { id: 'fast', entity: 'users' }]);
  assert.equal(round, 2, 'only the throttled request goes round again');
  assert.equal(photos.slow, 'data:image/jpeg;base64,Bw==');
  assert.equal(photos.fast, 'data:image/jpeg;base64,Bw==');

  const failing = stubClient();
  failing.gfetch = async () => { throw new Error('403'); };
  assert.deepEqual(await failing.getPhotoDataUris([{ id: 'a', entity: 'users' }]), { a: null });
});

test('getAppLogoDataUris fetches each app once, a few at a time', async () => {
  const client = stubClient();
  let inFlight = 0;
  let peak = 0;
  const asked = [];
  client.getAppLogoDataUri = async (id) => {
    asked.push(id);
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return id === 'none' ? null : `data:image/png;base64,${id}`;
  };
  const ids = [...Array.from({ length: 15 }, (_, i) => 'sp' + i), 'sp0', 'none'];
  const logos = await client.getAppLogoDataUris(ids);
  assert.equal(asked.length, 16, 'duplicates fetched once');
  assert.ok(peak > 1 && peak <= 6, `concurrency ${peak} stays within the limit`);
  assert.equal(logos.sp3, 'data:image/png;base64,sp3');
  assert.equal(logos.none, null);
  assert.equal(Object.keys(logos).length, 16);
});

test('getAppLogoDataUri inlines the CDN logo, fetched without the Graph token', async () => {
  const client = stubClient();
  client.gfetch = async (path) => {
    assert.equal(path, `/servicePrincipals/${SP}?$select=id,info,applicationTemplateId`);
    return { id: SP, info: { logoUrl: CDN } };
  };

  await withFetch(
    // the gallery CDN labels its PNGs application/octet-stream — the type comes from the bytes
    async () => new Response(PNG, { headers: { 'Content-Type': 'application/octet-stream' } }),
    async (calls) => {
      assert.equal(await client.getAppLogoDataUri(SP), PNG_URI);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, CDN);
      assert.equal(calls[0].init?.headers, undefined);
      assert.ok(calls[0].init?.signal instanceof AbortSignal);
      // the allowlist vets only the first URL — a redirect must never be followed
      assert.equal(calls[0].init?.redirect, 'error');
    }
  );
});

test('getAppLogoUrl prefers the tenant branding logo, else the gallery template logo', async () => {
  const client = stubClient();
  const GALLERY = 'https://galleryapplogos1.azureedge.net/app-logo/slack_BA2EAFA8_215.png';
  const paths = [];
  const route = (sp) => async (path) => {
    paths.push(path);
    return path.startsWith('/applicationTemplates/') ? { id: 'tpl1', logoUrl: GALLERY } : sp;
  };

  client.gfetch = route({ id: SP, info: { logoUrl: CDN }, applicationTemplateId: 'tpl1' });
  assert.equal(await client.getAppLogoUrl(SP), CDN);
  assert.equal(paths.length, 1, 'a branding logo needs no template lookup');

  paths.length = 0;
  client.gfetch = route({ id: SP, info: { logoUrl: null }, applicationTemplateId: 'tpl1' });
  assert.equal(await client.getAppLogoUrl(SP), GALLERY);
  assert.deepEqual(paths, [
    `/servicePrincipals/${SP}?$select=id,info,applicationTemplateId`,
    '/applicationTemplates/tpl1?$select=id,logoUrl'
  ]);

  client.gfetch = route({ id: SP, info: {}, applicationTemplateId: null });
  assert.equal(await client.getAppLogoUrl(SP), null, 'first-party apps have neither');
});

test('getAppLogoDataUri is null when the CDN redirects (fetch rejects under redirect: error)', async () => {
  const client = stubClient();
  client.gfetch = async () => ({ id: SP, info: { logoUrl: CDN } });
  await withFetch(
    async () => {
      throw new TypeError('fetch failed: unexpected redirect');
    },
    async (calls) => {
      assert.equal(await client.getAppLogoDataUri(SP), null);
      assert.equal(calls.length, 1, 'no second request to the redirect target');
    }
  );
});

test('getAppLogoDataUri is null for no logo, an off-allowlist host, or a non-image', async () => {
  const client = stubClient();
  const realError = console.error;
  console.error = () => {};
  try {
    await withFetch(
      async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } }),
      async (calls) => {
        client.gfetch = async () => ({ id: SP, info: { logoUrl: null } });
        assert.equal(await client.getAppLogoDataUri(SP), null);

        client.gfetch = async () => ({ id: SP, info: { logoUrl: 'https://169.254.169.254/metadata' } });
        assert.equal(await client.getAppLogoDataUri(SP), null);
        assert.equal(calls.length, 0, 'an off-allowlist host is never fetched');

        client.gfetch = async () => ({ id: SP, info: { logoUrl: CDN } });
        assert.equal(await client.getAppLogoDataUri(SP), null);

        client.gfetch = async () => {
          throw Object.assign(new Error('Graph returned 403'), { status: 403 });
        };
        assert.equal(await client.getAppLogoDataUri(SP), null);
      }
    );
  } finally {
    console.error = realError;
  }
});

test('sniffImageType recognises raster images only (no SVG — it can carry script)', () => {
  const b = (...x) => new Uint8Array(x);
  assert.equal(sniffImageType(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'image/png');
  assert.equal(sniffImageType(b(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
  assert.equal(sniffImageType(b(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)), 'image/gif');
  assert.equal(sniffImageType(b(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)), 'image/webp');
  assert.equal(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">')), null);
  assert.equal(sniffImageType(new TextEncoder().encode('<html>')), null);
  assert.equal(sniffImageType(b()), null);
});

test('isAllowedLogoUrl holds logo fetches to https Entra CDN hosts', () => {
  for (const [url, ok] of [
    [CDN, true],
    ['https://aadcdn.msftauthimages.net/x/logo.png', true],
    ['https://galleryapplogos1.azureedge.net/app-logo/slack_BA2EAFA8_215.png', true],
    ['https://evil.azureedge.net/app-logo/x.png', false],
    ['https://x.galleryapplogos1.azureedge.net/app-logo/x.png', false],
    ['http://secure.aadcdn.microsoftonline-p.com/x', false],
    ['https://aadcdn.msftauth.net.evil.example/x', false],
    ['https://evilaadcdn.msauth.net/x', false],
    ['not a url', false]
  ]) {
    assert.equal(isAllowedLogoUrl(url), ok, url);
  }
});

test('searchGroups searches /groups by display name or mail as an advanced query', async () => {
  const client = stubClient();
  const calls = [];
  client.gfetch = async (path, opts) => {
    calls.push({ path, opts });
    return { value: [{ id: 'g1', displayName: 'Sales' }] };
  };

  const hits = await client.searchGroups('sales');

  assert.equal(hits.length, 1);
  assert.match(calls[0].path, /^\/groups\?\$search=/);
  assert.ok(calls[0].path.includes(encodeURIComponent('"displayName:sales" OR "mail:sales"')), 'both clauses');
  assert.match(calls[0].path, /groupTypes/, 'selects the fields the UI classifies groups by');
  assert.equal(calls[0].opts?.advanced, true, 'needs ConsistencyLevel: eventual');
});

test('expandUserAccess draws a group-granted app as user → group → app', async () => {
  const client = stubClient();
  client.gfetch = async (path) => {
    if (path.startsWith('/users/u1/memberOf')) {
      return { value: [{ '@odata.type': '#microsoft.graph.group', id: 'g1', displayName: 'Sales', securityEnabled: true }] };
    }
    if (path.startsWith('/users/u1/appRoleAssignments')) {
      return {
        value: [
          { resourceId: 'sp1', resourceDisplayName: 'Salesforce', principalType: 'Group', principalId: 'g1', principalDisplayName: 'Sales' },
          { resourceId: 'sp2', resourceDisplayName: 'Payroll', principalType: 'User', principalId: 'u1' }
        ]
      };
    }
    throw new Error(`unexpected path ${path}`);
  };

  const delta = await client.expandUserAccess('u1');
  const edges = delta.edges.map((e) => e.id).sort();
  assert.deepEqual(edges, ['g1|assignedApp|sp1', 'u1|assignedApp|sp2', 'u1|memberOf|g1']);
  assert.equal(delta.nodes.find((n) => n.id === 'g1').data.securityEnabled, true, 'reuses the full membership record');
  assert.equal(delta.message, '0 roles, 2 apps');
});

test('report() marks a group-granted app with the group it came through', async () => {
  const client = stubClient();
  client.gfetch = async (path) => {
    if (path.startsWith('/users/u1/appRoleAssignments')) {
      return { value: [{ resourceId: 'sp1', resourceDisplayName: 'Salesforce', principalType: 'Group', principalId: 'g1', principalDisplayName: 'Sales' }] };
    }
    if (path.startsWith('/users/u1')) return { id: 'u1', displayName: 'Una' };
    throw new Error(`unexpected path ${path}`);
  };
  const r = await client.report('u1', ['applications']);
  assert.deepEqual(r.applications, [{ id: 'sp1', displayName: 'Salesforce', via: { groupId: 'g1', displayName: 'Sales' } }]);
});

test('getMemberships selects the group fields the UI and explain-access need', async () => {
  const client = stubClient();
  const paths = [];
  client.gfetch = async (path) => { paths.push(path); return { value: [] }; };
  await client.getMemberships('u1');
  for (const f of ['groupTypes', 'membershipRule', 'membershipRuleProcessingState', 'isAssignableToRole']) {
    assert.ok(paths[0].includes(f), `selects ${f}`);
  }
});

// ---------- explainAccess ----------

const G = '#microsoft.graph.group';
const R = '#microsoft.graph.directoryRole';
const grp = (id, displayName, extra = {}) => ({ '@odata.type': G, id, displayName, securityEnabled: true, ...extra });

/** Route gfetch by path prefix, longest prefix first; unknown paths fail the test. */
function routed(client, table) {
  const keys = Object.keys(table).sort((a, b) => b.length - a.length);
  client.gfetch = async (path) => {
    const key = keys.find((k) => path.startsWith(k));
    if (!key) throw new Error(`unexpected path ${path}`);
    const v = table[key];
    return typeof v === 'function' ? v(path) : v;
  };
}

const USER = { '/users/u1?': { id: 'u1', displayName: 'Una' } };
const DEFAULT_ROLE = '00000000-0000-0000-0000-000000000000';

test('explainAccess traces a nested group chain and ignores side branches', async () => {
  const client = stubClient();
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [grp('g1', 'Sales-EMEA'), grp('gx', 'Unrelated')] },
    '/users/u1/transitiveMemberOf': { value: [grp('g1', 'Sales-EMEA'), grp('gx', 'Unrelated'), grp('g2', 'Sales'), grp('g3', 'All-Sales')] },
    '/groups/g1/memberOf': { value: [{ id: 'g2' }] },
    '/groups/g2/memberOf': { value: [{ id: 'g3' }, { id: 'not-in-transitive-set' }] },
    '/groups/gx/memberOf': { value: [] }
  });
  const r = await client.explainAccess('u1', { id: 'g3', type: 'group', label: 'All-Sales' });
  assert.equal(r.verdict, 'granted');
  assert.deepEqual(r.paths, [['u1', 'g1', 'g2', 'g3']]);
  assert.equal(r.explanations[0], 'Member through nesting: Una → Sales-EMEA → Sales → All-Sales.');
  assert.deepEqual(r.edges.map((e) => e.id).sort(), ['g1|memberOf|g2', 'g2|memberOf|g3', 'u1|memberOf|g1']);
});

test('explainAccess says not granted when the group is outside the transitive set', async () => {
  const client = stubClient();
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [grp('g1', 'Sales-EMEA')] },
    '/users/u1/transitiveMemberOf': { value: [grp('g1', 'Sales-EMEA')] }
  });
  const r = await client.explainAccess('u1', { id: 'g9', type: 'group', label: 'Finance' });
  assert.equal(r.verdict, 'not-granted');
  assert.deepEqual(r.paths, []);
  assert.match(r.message, /no access to Finance/);
});

test('explainAccess explains an app granted to a direct group, with the app role name', async () => {
  const client = stubClient();
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [grp('g1', 'Sales')] },
    '/users/u1/transitiveMemberOf': { value: [grp('g1', 'Sales')] },
    '/servicePrincipals/sp1?': { id: 'sp1', appRoles: [{ id: 'r-user', displayName: 'User' }], appRoleAssignmentRequired: true },
    '/servicePrincipals/sp1/appRoleAssignedTo': {
      value: [
        { principalId: 'g1', principalType: 'Group', principalDisplayName: 'Sales', appRoleId: 'r-user' },
        { principalId: 'someone-else', principalType: 'User', principalDisplayName: 'Other', appRoleId: 'r-user' }
      ]
    }
  });
  const r = await client.explainAccess('u1', { id: 'sp1', type: 'app', label: 'Salesforce' });
  assert.equal(r.verdict, 'granted');
  assert.deepEqual(r.paths, [['u1', 'g1', 'sp1']]);
  assert.equal(r.explanations[0], 'Member of Sales, which is assigned Salesforce (User).');
  assert.ok(r.edges.some((e) => e.id === 'g1|assignedApp|sp1'));
  assert.deepEqual(r.notes, []);
});

test('explainAccess flags an app group the user reaches only through nesting', async () => {
  const client = stubClient();
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [grp('g1', 'Sales-EMEA')] },
    '/users/u1/transitiveMemberOf': { value: [grp('g1', 'Sales-EMEA'), grp('g2', 'All-Sales')] },
    '/servicePrincipals/sp1?': { id: 'sp1', appRoles: [], appRoleAssignmentRequired: true },
    '/servicePrincipals/sp1/appRoleAssignedTo': { value: [{ principalId: 'g2', principalType: 'Group', principalDisplayName: 'All-Sales' }] }
  });
  const r = await client.explainAccess('u1', { id: 'sp1', type: 'app', label: 'Salesforce' });
  assert.equal(r.verdict, 'not-granted');
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /only through nesting.*direct members only/);
});

test('explainAccess finds a role held through a role-assignable group', async () => {
  const client = stubClient();
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [grp('g1', 'Helpdesk Admins', { isAssignableToRole: true }), grp('g2', 'Sales')] },
    '/users/u1/transitiveMemberOf': { value: [grp('g1', 'Helpdesk Admins'), grp('g2', 'Sales'), { '@odata.type': R, id: 'role1', displayName: 'Helpdesk Administrator' }] },
    '/roleManagement/directory/roleAssignments': (path) => {
      assert.ok(path.includes(encodeURIComponent("roleDefinitionId eq 'tpl1'")));
      return { value: [{ principalId: 'g1', directoryScopeId: '/' }, { principalId: 'someone-else', directoryScopeId: '/' }] };
    }
  });
  const r = await client.explainAccess('u1', {
    id: 'role1', type: 'role', label: 'Helpdesk Administrator', data: { roleTemplateId: 'tpl1' }
  });
  assert.deepEqual(r.paths, [['u1', 'g1', 'role1']]);
  assert.ok(r.edges.some((e) => e.id === 'g1|hasRole|role1'));
  assert.ok(r.notes.some((n) => /PIM-eligible/.test(n)));
});

test('explainAccess names the source group behind a memberOf rule', async () => {
  const SRC = 'aaaaaaaa-0000-1111-2222-bbbbbbbbbbbb';
  const client = stubClient();
  const dyn = grp('dyn', 'Sales-All', {
    groupTypes: ['DynamicMembership'],
    membershipRule: `user.memberOf -any (group.objectId -in ['${SRC}'])`,
    membershipRuleProcessingState: 'Paused'
  });
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [dyn, grp(SRC, 'Sales-EMEA')] },
    '/users/u1/transitiveMemberOf': { value: [dyn, grp(SRC, 'Sales-EMEA')] },
    '/groups/': { value: [] }
  });
  const r = await client.explainAccess('u1', { id: 'dyn', type: 'group', label: 'Sales-All' });
  assert.deepEqual(r.paths, [['u1', 'dyn']]);
  assert.ok(r.notes.some((n) => /currently matches its rule as a direct member of Sales-EMEA/.test(n)), r.notes.join(' | '));
  assert.ok(r.notes.some((n) => /rule is paused/.test(n)));
});

test('explainAccess: no assignment to an app that does not require one is not a denial', async () => {
  const client = stubClient();
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [] },
    '/users/u1/transitiveMemberOf': { value: [] },
    '/servicePrincipals/sp1?': { id: 'sp1', appRoles: [], appRoleAssignmentRequired: false },
    '/servicePrincipals/sp1/appRoleAssignedTo': { value: [] }
  });
  const r = await client.explainAccess('u1', { id: 'sp1', type: 'app', label: 'Wiki' });
  assert.equal(r.verdict, 'not-required');
  assert.match(r.message, /doesn't require one/);
  assert.ok(r.notes.some((n) => /anyone in the tenant can sign in/.test(n)));
});

test('explainAccess asks per principal when an app has too many assignees to read', async () => {
  const client = stubClient();
  const filtered = [];
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [grp('g1', 'Sales')] },
    '/users/u1/transitiveMemberOf': { value: [grp('g1', 'Sales')] },
    '/servicePrincipals/sp1?': { id: 'sp1', appRoles: [], appRoleAssignmentRequired: true },
    '/servicePrincipals/sp1/appRoleAssignedTo': (path) => {
      if (path.includes('$filter=')) {
        const f = decodeURIComponent(path.split('$filter=')[1].split('&')[0]);
        filtered.push(f);
        // a namesake in another group must not count
        return f.includes("'Sales'")
          ? { value: [
              { principalId: 'g1', principalType: 'Group', principalDisplayName: 'Sales', appRoleId: DEFAULT_ROLE },
              { principalId: 'g-other', principalType: 'Group', principalDisplayName: 'Sales', appRoleId: DEFAULT_ROLE }
            ] }
          : { value: [] };
      }
      // every page has a next page: more than the tool reads in full
      return { value: [{ principalId: 'x', principalType: 'User' }], '@odata.nextLink': '/servicePrincipals/sp1/appRoleAssignedTo?page=next' };
    }
  });
  const r = await client.explainAccess('u1', { id: 'sp1', type: 'app', label: 'Payroll' });
  assert.deepEqual(filtered.sort(), ["principalDisplayName eq 'Sales'", "principalDisplayName eq 'Una'"]);
  assert.deepEqual(r.paths, [['u1', 'g1', 'sp1']]);
  assert.equal(r.explanations[0], 'Member of Sales, which is assigned Payroll (Default access).');
  assert.ok(r.notes.some((n) => /more assignments than this tool reads in full/.test(n)));
});

test('explainAccess keeps role assignments scoped to an administrative unit', async () => {
  const client = stubClient();
  routed(client, {
    ...USER,
    '/users/u1/memberOf': { value: [grp('g1', 'EMEA Helpdesk', { isAssignableToRole: true })] },
    '/users/u1/transitiveMemberOf': { value: [grp('g1', 'EMEA Helpdesk')] },
    '/roleManagement/directory/roleAssignments': { value: [{ principalId: 'g1', directoryScopeId: '/administrativeUnits/au1' }] }
  });
  const r = await client.explainAccess('u1', {
    id: 'role1', type: 'role', label: 'Helpdesk Administrator', data: { roleTemplateId: 'tpl1' }
  });
  assert.equal(r.verdict, 'granted');
  assert.deepEqual(r.paths, [['u1', 'g1', 'role1']]);
  assert.match(r.explanations[0], /holds Helpdesk Administrator, at administrative unit au1\./);
  assert.ok(r.notes.some((n) => /administrative-unit scope/.test(n)));
});

test('explainAccess says when the path search hit its limits', async () => {
  const client = stubClient();
  // 11 parallel routes to the target: one more than the 10 reported
  const mids = Array.from({ length: 11 }, (_, i) => grp(`m${i}`, `Team ${i}`));
  const table = {
    ...USER,
    '/users/u1/memberOf': { value: mids },
    '/users/u1/transitiveMemberOf': { value: [...mids, grp('t', 'Everyone')] }
  };
  for (const m of mids) table[`/groups/${m.id}/memberOf`] = { value: [{ id: 't' }] };
  routed(client, table);
  const r = await client.explainAccess('u1', { id: 't', type: 'group', label: 'Everyone' });
  assert.equal(r.paths.length, 10);
  assert.ok(r.notes.some((n) => /stopped at its limits/.test(n)));
});

test('getAccessTargetById uses the typed endpoints, never /directoryObjects', async () => {
  const client = stubClient();
  const paths = [];
  routed(client, {
    '/groups/': (p) => { paths.push(p); return null; },
    '/directoryRoles': (p) => { paths.push(p); return { value: [{ id: 'role1', roleTemplateId: 'tpl1', displayName: 'Helpdesk Administrator' }] }; },
    '/servicePrincipals/': (p) => { paths.push(p); return null; }
  });
  const byTemplate = await client.getAccessTargetById('tpl1');
  assert.deepEqual([byTemplate.id, byTemplate.type, byTemplate.label], ['role1', 'role', 'Helpdesk Administrator']);
  assert.equal((await client.getAccessTargetById('TPL1')).id, 'role1', 'template id matched in any case');
  assert.equal((await client.getAccessTargetById('Role1', 'role')).id, 'role1', 'object id matched in any case');
  assert.ok(paths.every((p) => !p.startsWith('/directoryObjects')));
  paths.length = 0;
  assert.equal(await client.getAccessTargetById('nothing', 'app'), null);
  assert.deepEqual(paths.map((p) => p.split('?')[0]), ['/servicePrincipals/nothing'], 'targetType narrows the lookup');
});

test('a 403 on a person\'s app assignments names Directory.Read.All', async () => {
  const forbidden = () => new Response('{"error":{"code":"Authorization_RequestDenied"}}', { status: 403 });
  await withFetch(forbidden, async () => {
    await assert.rejects(stubClient().getAppRoleAssignments('u1'), /Directory\.Read\.All \(a person's app assignments need it/);
    await assert.rejects(stubClient().gfetch('/groups/g1/members'), /likely User\.Read\.All.*or Directory\.Read\.All/);
  });
});
