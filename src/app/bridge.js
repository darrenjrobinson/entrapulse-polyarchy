// Replaces the SPA's direct-Graph layer: every data need becomes a
// tools/call to the entrapulse-polyarchy server via the MCP Apps host bridge.

let app = null;
let toolCalls = 0;
const countListeners = new Set();
const photoCache = new Map(); // `${kind}:${id}` -> Promise<string|null>

// Images are asked for one node at a time as a fan-out lands, but each tool
// call is a full host round trip: collect them for a moment and fetch up to
// IMAGE_BATCH_MAX per call (the server batches Graph in turn).
const IMAGE_BATCH_MAX = 100;
const IMAGE_BATCH_DELAY_MS = 30;

/**
 * A queue that turns one-at-a-time requests into one tool call per burst.
 * argsFor(ids, kinds) builds the call's arguments; resultsOf(structuredContent)
 * returns the id -> data: URI map. Every promise resolves, to null on failure.
 */
function imageBatcher(tool, argsFor, resultsOf) {
  let queue = []; // { id, kind, resolve }
  let timer = null;
  function flush() {
    clearTimeout(timer);
    timer = null;
    const batch = queue.splice(0, IMAGE_BATCH_MAX);
    if (queue.length) timer = setTimeout(flush, IMAGE_BATCH_DELAY_MS);
    if (!batch.length) return;
    call(tool, argsFor(batch))
      .then((sc) => {
        const found = resultsOf(sc) ?? {};
        batch.forEach((b) => b.resolve(found[b.id] ?? null));
      })
      .catch(() => batch.forEach((b) => b.resolve(null)));
  }
  return (id, kind) =>
    new Promise((resolve) => {
      queue.push({ id, kind, resolve });
      if (queue.length >= IMAGE_BATCH_MAX) flush();
      else timer ??= setTimeout(flush, IMAGE_BATCH_DELAY_MS);
    });
}

const queuePhoto = imageBatcher(
  'get-photos',
  (batch) => ({ items: batch.map(({ id, kind }) => ({ id, kind })) }),
  (sc) => sc.photos
);
const queueLogo = imageBatcher(
  'get-app-logos',
  (batch) => ({ servicePrincipalIds: batch.map(({ id }) => id) }),
  (sc) => sc.logos
);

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
  const p = kind === 'servicePrincipal' ? queueLogo(id) : queuePhoto(id, kind);
  photoCache.set(key, p);
  return p;
}
