import './styles.css';
import { App } from '@modelcontextprotocol/ext-apps';
import * as bridge from './bridge.js';
import * as store from './store/store.js';
import { initCanvas, render, centerOn, fitToView, frameWhenSettled, redistribute, getExportFrame } from './viz/canvas.js';
import { buildExportJson, exportBaseName, exportPng } from './export.js';
import { attributeNode, attrValue, edge, groupNode, hasAttrValue } from './store/model.js';
import { renderLegend } from './viz/legend.js';
import { initPanel, showPanel, hidePanel } from './ui/panel.js';
import { initSearch, setSearchScope } from './ui/search.js';
import { initToolbar, getView, getPivotAttr } from './ui/toolbar.js';

const $ = (id) => document.getElementById(id);

// ---------- status bar ----------

function setStatus(msg, isError = false) {
  const el = $('stat-msg');
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

bridge.onToolCall((n) => ($('stat-api').textContent = `${n} tool calls`));

// ---------- graph merging ----------

let photoNotifyTimer = null;

/** Which image a node can carry, if any. Only Microsoft 365 (Unified) groups
 *  have photos — security/distribution groups would be a guaranteed 404, so
 *  they're skipped; a group whose groupTypes are unknown gets one try. Roles
 *  and attribute hubs have no image in Graph. */
function avatarKind(node) {
  if (node.type === 'user' || node.type === 'servicePrincipal') return node.type;
  if (node.type === 'group') {
    const types = node.data?.groupTypes;
    return !Array.isArray(types) || types.includes('Unified') ? 'group' : null;
  }
  return null;
}

/** Lazy node image: user/M365-group photo or application logo. */
function loadPhoto(node) {
  const kind = avatarKind(node);
  if (!kind || node.photoUrl || node.photoTried) return;
  node.photoTried = true;
  bridge.getAvatarDataUri(kind, node.id).then((uri) => {
    if (!uri) return;
    node.photoUrl = uri;
    clearTimeout(photoNotifyTimer);
    photoNotifyTimer = setTimeout(() => store.notify(), 250);
  });
}

/** Fold a server {nodes, edges} delta into the store. */
function mergeDelta(delta) {
  for (const n of delta.nodes ?? []) {
    const node = store.upsertNode({ hop: Infinity, expanded: false, photoUrl: null, ...n });
    loadPhoto(node);
  }
  for (const e of delta.edges ?? []) store.upsertEdge(e);
}

// ---------- model context ----------

// what the canvas is lighting up, so the model can talk about it
let lastExplain = null;
// the full result behind it, for Export
let lastExplainResult = null;
// bumped by every new explanation, Reset and clear: a panel request still in
// flight when it changes is stale and its answer is dropped
let explainGeneration = 0;

function tellModel() {
  try {
    const snap = store.snapshot();
    const focus = snap.nodes.find((n) => n.id === snap.focusId);
    app.updateModelContext({
      structuredContent: {
        view: getView(),
        focus: focus ? { id: focus.id, type: focus.type, label: focus.label } : null,
        nodes: snap.nodes.length,
        edges: snap.edges.length,
        explain: lastExplain
      }
    });
  } catch {
    // model-context updates are best-effort; never break the UI over them
  }
}

// ---------- expansion (all dimensions go through the server) ----------

/** Edge kinds a node's expansion produces — used to restore from cache. */
function expansionKinds(node, view) {
  if (node.type === 'group') return ['memberOf'];
  if (node.type === 'role') return ['hasRole'];
  if (node.type === 'attribute') return ['attribute'];
  return {
    org: ['reportsTo'],
    groups: ['memberOf'],
    access: ['hasRole', 'assignedApp'],
    attributes: ['attribute']
  }[view] ?? ['reportsTo'];
}

/** Cache key for expandedIn — a user's attribute expansion is per pivot attr, not just per view. */
function expansionKey(node, view) {
  return node.type === 'user' && view === 'attributes' ? `attributes:${getPivotAttr()}` : view;
}

async function expandNode(node) {
  const view = getView();
  // captured before any await — the pivot can change while the fetch is in
  // flight, and the delta must be cached under the attr it was requested for
  const key = expansionKey(node, view);
  if (node.expandedIn?.has(key)) {
    // fetched earlier this session — rebuild from cache, no server round-trip.
    // An expansion remembered edge by edge comes back whole (group-granted apps
    // reach past the node's own edges); the opening org view falls back to the
    // node's edges by kind, and a user's attribute restore may only bring back
    // this pivot's hub edges.
    const remembered = node.expansionEdges?.get(key);
    const hubPrefix = node.type === 'user' && view === 'attributes'
      ? `attr:${getPivotAttr()}:` : null;
    const restored = remembered
      ? store.restoreEdges(node.id, remembered)
      : store.restoreExpansion(
        node.id,
        expansionKinds(node, view),
        hubPrefix ? (e, src, tgt) => src.startsWith(hubPrefix) || tgt.startsWith(hubPrefix) : undefined
      );
    store.computeHops(store.getFocusId());
    store.notify();
    if (restored) setStatus(`${node.label}: ${restored} relationship(s) from cache`);
    tellModel();
    return;
  }
  setStatus(`Expanding ${node.label}…`);
  try {
    let args;
    if (node.type === 'attribute') {
      args = { nodeType: 'attribute', attr: node.data.attr, value: String(node.data.value) };
    } else if (node.type === 'group' || node.type === 'role') {
      args = { nodeId: node.id, nodeType: node.type };
    } else if (node.type === 'user') {
      args = { nodeId: node.id, nodeType: 'user', dimension: view };
      if (view === 'attributes') args.attr = getPivotAttr();
    } else {
      setStatus('Applications have nothing to expand yet');
      return;
    }
    const delta = await bridge.expand(args);
    mergeDelta(delta);
    node.expanded = true;
    (node.expandedIn ??= new Set()).add(key);
    (node.expansionEdges ??= new Map()).set(key, (delta.edges ?? []).map((e) => e.id));
    store.computeHops(store.getFocusId());
    store.notify();
    setStatus(delta.message ?? 'Expanded');
    tellModel();
  } catch (err) {
    console.error(err);
    setStatus(err.message, true);
  }
}

// ---------- explain access ----------

const idOf = (endpoint) => (typeof endpoint === 'object' ? endpoint.id : endpoint);

/**
 * Node and edge ids along the explained paths; with no path, just the two
 * ends. Steps match forward only: a path runs member → group → target, the
 * same way its edges point, so a cached reverse edge (B → A in a membership
 * cycle) isn't part of the explanation and stays unlit.
 */
function pathHighlight(r, edges) {
  const paths = r.paths ?? [];
  const nodeIds = new Set(paths.length ? paths.flat() : [r.user?.id, r.target?.id].filter(Boolean));
  const steps = new Set();
  for (const p of paths) {
    for (let i = 1; i < p.length; i++) steps.add(`${p[i - 1]}|${p[i]}`);
  }
  const edgeIds = new Set(
    edges.filter((e) => steps.has(`${idOf(e.source)}|${idOf(e.target)}`)).map((e) => e.id)
  );
  return { nodeIds, edgeIds };
}

/** Show an explain-access result: merge its paths, light them up, frame them. */
function applyExplain(r) {
  const fresh = !store.getFocusId();
  if (fresh) {
    $('welcome').hidden = true;
    claimSpace();
  }
  mergeDelta(r);
  // the paths belong to the explained person, so they become the focus: hops,
  // the panel's Why buttons and the export name all follow
  if (r.user?.id && store.getFocusId() !== r.user.id) store.setFocus(r.user.id);
  store.computeHops(store.getFocusId());
  store.setHighlight(pathHighlight(r, store.snapshot().edges)); // notifies
  lastExplainResult = r;
  lastExplain = {
    user: r.user?.label,
    target: r.target?.label,
    verdict: r.verdict,
    paths: r.paths?.length ?? 0
  };
  const n = r.paths?.length ?? 0;
  setStatus(
    r.verdict === 'granted' && n
      ? `Showing ${n} access path${n === 1 ? '' : 's'} · Esc to clear`
      : `${r.message ?? 'No access found'} · Esc to clear`
  );
  renderExplainCard(r);
  // a first framing once the new nodes are roughly placed, and a final one when
  // the layout settles (an app opened by the explanation is still resizing at first)
  setTimeout(() => fitToView(), 600);
  frameWhenSettled();
  tellModel();
}

const VERDICTS = {
  granted: (r) => `Has access: ${r.paths.length} path${r.paths.length === 1 ? '' : 's'}`,
  'not-required': () => "No assignment, but the app doesn't require one",
  'not-granted': () => 'No access that Entra shows'
};

/** What the lit-up paths mean, in words: the same explanations and notes the model gets. */
function renderExplainCard(r) {
  const box = $('explain-content');
  box.replaceChildren();
  const el = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  box.append(
    el('h2', `${r.user?.label ?? 'This person'} → ${r.target?.label ?? 'target'}`),
    el('p', (VERDICTS[r.verdict] ?? VERDICTS['not-granted'])(r), `verdict ${r.verdict}`)
  );
  const list = (heading, items, tag) => {
    if (!items?.length) return;
    const l = el(tag);
    for (const t of items) l.append(el('li', t));
    box.append(el('h3', heading), l);
  };
  list('How', r.explanations, 'ol');
  list('Notes', r.notes, 'ul');
  $('explain-card').hidden = false;
}

/** Panel "Why does … have this?": explain the focused person's access to node. */
async function explainNode(node) {
  const focus = store.getNode(store.getFocusId());
  if (focus?.type !== 'user') return;
  const generation = ++explainGeneration;
  setStatus(`Finding how ${focus.label} reaches ${node.label}…`);
  try {
    const r = await bridge.explainAccess(focus.id, node.id);
    if (generation !== explainGeneration) return; // Reset, Esc or a newer explanation came first
    applyExplain(r);
  } catch (err) {
    if (generation !== explainGeneration) return;
    console.error(err);
    setStatus(err.message, true);
  }
}

/** Panel options for node: whether it's the focus, and whom "Why does … have this?" asks about. */
function panelOptions(node) {
  const focusId = store.getFocusId();
  const focus = store.getNode(focusId);
  const explainable = focus?.type === 'user' && ['group', 'role', 'servicePrincipal'].includes(node.type);
  return { isFocus: node.id === focusId, explainFor: explainable ? focus.label : null };
}

function clearExplain() {
  explainGeneration++;
  lastExplain = null;
  lastExplainResult = null;
  $('explain-card').hidden = true;
  if (!store.clearHighlight()) return false;
  setStatus('Paths cleared');
  tellModel();
  return true;
}

/** Context flip: new focus, recompute hops, recolor, glide to center. */
function flipContext(node) {
  store.setFocus(node.id);
  centerOn(node.id, store.snapshot());
  expandNode(node); // served from cache when already fetched in this view
}

/** Pivot every known user onto the selected attribute's hub nodes (local-only). */
function buildAttributeHubs() {
  const attr = getPivotAttr();
  let hubs = 0;
  for (const n of store.snapshot().nodes) {
    const value = n.type === 'user' ? attrValue(n.data, attr) : undefined;
    if (!hasAttrValue(value)) continue;
    const hub = store.upsertNode({
      hop: Infinity, expanded: false, ...attributeNode(attr, value)
    });
    store.upsertEdge(edge(n.id, 'attribute', hub.id));
    hubs++;
  }
  store.computeHops(store.getFocusId());
  store.notify();
  return hubs;
}

function resolveManager(node) {
  if (node.managerTried) return;
  node.managerTried = true;
  queueMicrotask(async () => {
    try {
      const known = store.managerOf(node.id);
      node.managerInfo = known ? known.data : (await bridge.getManager(node.id)) ?? false;
      store.notify();
    } catch (err) {
      console.error(err);
      node.managerTried = false;
    }
  });
}

async function loadUserAndFocus(u) {
  $('welcome').hidden = true;
  const node = store.upsertNode({
    hop: Infinity, expanded: false, photoUrl: null,
    id: u.id, type: 'user', label: u.displayName ?? u.userPrincipalName ?? u.id, data: u
  });
  loadPhoto(node);
  store.notify();
  flipContext(node);
}

/** A group picked from search becomes the focus and its members fan out. */
async function loadGroupAndFocus(g) {
  $('welcome').hidden = true;
  const node = store.upsertNode({ hop: Infinity, expanded: false, photoUrl: null, ...groupNode(g) });
  loadPhoto(node);
  store.notify();
  flipContext(node);
}

function resetCanvas() {
  explainGeneration++;
  lastExplain = null;
  lastExplainResult = null;
  $('explain-card').hidden = true;
  store.resetCanvas();
  hidePanel();
  $('welcome-msg').textContent =
    'Canvas cleared. Search for a person or group above, or ask the host to open a new polyarchy — ' +
    'anything already explored reloads instantly from cache.';
  $('welcome').hidden = false;
  setStatus('Canvas cleared (cache kept)');
  tellModel();
}

// ---------- export ----------

/** Hosts that can save files get an Export button; others never see it. */
function syncExportButton() {
  try {
    $('export-btn').hidden = !app.getHostCapabilities?.()?.downloadFile;
  } catch {
    $('export-btn').hidden = true;
  }
}

/** One host download: the graph as a PNG and as JSON, named after the focus. */
async function exportGraph() {
  const frame = getExportFrame();
  if (!frame) return;
  const btn = $('export-btn');
  btn.disabled = true;
  setStatus('Preparing export…');
  try {
    const snap = store.snapshot();
    const focus = snap.nodes.find((n) => n.id === snap.focusId);
    const name = exportBaseName(focus?.label);
    const background = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#0e1117';
    const png = await exportPng(frame, { background });
    const json = buildExportJson({ snapshot: snap, explain: lastExplainResult, version: __APP_VERSION__ });
    const { isError } = await app.downloadFile({
      contents: [
        { type: 'resource', resource: { uri: `file:///${name}.png`, mimeType: 'image/png', blob: png } },
        { type: 'resource', resource: { uri: `file:///${name}.json`, mimeType: 'application/json', text: JSON.stringify(json, null, 2) } }
      ]
    });
    setStatus(isError ? 'Export cancelled' : `Exported ${name}.png and .json`);
  } catch (err) {
    console.error(err);
    setStatus(`Export failed: ${err.message}`, true);
  } finally {
    btn.disabled = store.snapshot().nodes.length === 0;
  }
}

// ---------- UI wiring ----------

function redistributeNow() {
  const n = redistribute();
  if (!n) return;
  // no centerOn here: the canvas frames the new layout itself once it settles
  setStatus(`Redistributed ${n} nodes`);
}

function onStoreChange(snapshot) {
  render(snapshot);
  $('redistribute-btn').disabled = snapshot.nodes.length === 0;
  $('export-btn').disabled = snapshot.nodes.length === 0;
  $('stat-nodes').textContent = `${snapshot.nodes.length} nodes`;
  $('stat-edges').textContent = `${snapshot.edges.length} edges`;

  const presentKinds = [...new Set(snapshot.edges.map((e) => e.kind))];
  const presentTypes = [...new Set(snapshot.nodes.map((n) => n.type))];
  renderLegend($('legend'), { presentKinds, presentTypes });

  const sel = snapshot.nodes.find((n) => n.id === snapshot.selectedId);
  if (sel && !$('panel').hidden) {
    showPanel(sel, panelOptions(sel));
  }
}

function onViewChange(view) {
  setSearchScope(view === 'groups' ? 'groups' : 'users');
  if (view === 'attributes') {
    const hubs = buildAttributeHubs();
    setStatus(hubs ? `Pivoted on ${getPivotAttr()}` : `No ${getPivotAttr()} values loaded yet`);
  }
  const focus = store.getNode(store.getFocusId());
  if (focus?.type === 'user' && !focus.expandedIn?.has(expansionKey(focus, view))) expandNode(focus);
}

function initUi() {
  initCanvas($('canvas'), {
    onNodeClick: (node) => {
      store.setSelected(node.id);
      showPanel(node, panelOptions(node));
    },
    onNodeDblClick: (node) => flipContext(node),
    onBackgroundClick: () => {
      store.setSelected(null);
      hidePanel();
      clearExplain();
    },
    neighbors: (id) => store.neighbors(id).map((n) => n.id)
  });

  initPanel({
    onFocus: (node) => flipContext(node),
    onExpand: (node) => expandNode(node),
    onExplain: (node) => explainNode(node),
    onClose: () => store.setSelected(null),
    onNeedManager: (node) => resolveManager(node),
    onPickManager: (mgr) => loadUserAndFocus(mgr)
  });

  initToolbar({
    onViewChange,
    onAttrChange: () => {
      const hubs = buildAttributeHubs();
      setStatus(hubs ? `Pivoted on ${getPivotAttr()}` : `No ${getPivotAttr()} values loaded yet`);
    },
    onReset: resetCanvas
  });
  $('fit-btn').addEventListener('click', () => fitToView());
  $('redistribute-btn').addEventListener('click', redistributeNow);
  $('export-btn').addEventListener('click', exportGraph);
  $('explain-close').addEventListener('click', () => clearExplain());
  // R redistributes and Esc clears explained paths only while the graph itself has keyboard focus (the canvas,
  // or a node in it), never from the toolbar, panel or search: a stray "r"
  // from speech input elsewhere must not re-lay out the graph (WCAG 2.1.4)
  $('canvas').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (clearExplain()) e.preventDefault();
      return;
    }
    if ((e.key !== 'r' && e.key !== 'R') || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    redistributeNow();
  });
  initSearch((hit, scope) => (scope === 'groups' ? loadGroupAndFocus(hit) : loadUserAndFocus(hit)));
  initExpandToggle();
  $('stat-credit').textContent = `Darren Robinson · v${__APP_VERSION__}`;
  store.subscribe(onStoreChange);
}

// ---------- display mode ----------

const INLINE_HEIGHT = 820; // a force graph needs room even when stuck inline

/**
 * Ask the host for fullscreen; if declined or unsupported, ask for a tall
 * inline frame instead. Both are requests — hosts are free to ignore them.
 */
async function claimSpace() {
  let mode;
  try {
    const ctx = app.getHostContext?.();
    mode = ctx?.displayMode ?? 'inline';
    if (mode !== 'fullscreen' &&
        (!ctx?.availableDisplayModes || ctx.availableDisplayModes.includes('fullscreen'))) {
      mode = (await app.requestDisplayMode({ mode: 'fullscreen' })).mode;
    }
  } catch {
    // host without display-mode support
  }
  if (mode !== 'fullscreen') {
    try {
      app.sendSizeChanged({ height: INLINE_HEIGHT });
    } catch {
      // inline at host-default size it is
    }
  }
  lastDisplayMode = mode ?? lastDisplayMode;
  syncExpandButton(mode);
}

// getHostContext().displayMode only updates on host notifications, so it can be
// stale right after a requestDisplayMode grant — track the mode ourselves.
let lastDisplayMode;

/** A display-mode flip landed (ours or host-initiated): height, button label, re-centre. */
function displayModeSettled(mode) {
  if (!mode || mode === lastDisplayMode) return;
  lastDisplayMode = mode;
  syncExpandButton(mode);
  if (mode !== 'fullscreen') {
    try {
      app.sendSizeChanged({ height: INLINE_HEIGHT }); // restore the tall inline frame
    } catch {
      // host-default size it is
    }
  }
  // the iframe reshapes only after the host applies the flip — reuse the
  // open-glide delay so centerOn measures post-resize geometry (it no-ops
  // safely when nothing is focused yet)
  // explained paths are framed whole; otherwise the focus is centred
  setTimeout(() => (store.getHighlight() ? fitToView() : centerOn(store.getFocusId(), store.snapshot())), 400);
}

// The fullscreen claim above is one-shot, so once the user minimises there'd be
// no way back to full canvas from inside the app — this toggle re-requests it
// (and hands the surface back). Hidden when the host declares fullscreen
// unavailable or can't switch modes.
function syncExpandButton(mode) {
  const btn = $('expand-btn');
  try {
    const ctx = app.getHostContext?.();
    if (ctx?.availableDisplayModes && !ctx.availableDisplayModes.includes('fullscreen')) {
      btn.hidden = true;
      return;
    }
    const full = (mode ?? ctx?.displayMode) === 'fullscreen';
    btn.textContent = full ? 'Minimise' : 'Expand';
    btn.title = full ? 'Return to inline view' : 'Expand to fullscreen';
  } catch {
    // host context optional — leave the button as-is
  }
}

function initExpandToggle() {
  $('expand-btn').addEventListener('click', async () => {
    try {
      const current = lastDisplayMode ?? app.getHostContext?.()?.displayMode;
      const target = current === 'fullscreen' ? 'inline' : 'fullscreen';
      const result = await app.requestDisplayMode({ mode: target });
      displayModeSettled(result.mode);
    } catch {
      $('expand-btn').hidden = true; // host can't switch modes
    }
  });
}

// ---------- host theme ----------

function applyHostTheme(ctx) {
  const theme = ctx?.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  if (store.snapshot().nodes.length) store.notify(); // re-render SVG colors
}

// ---------- MCP App bootstrap ----------

// autoResize (default on) measures the document's *intrinsic* height, which for
// this full-viewport app collapses to toolbar+statusbar and would clobber our
// explicit INLINE_HEIGHT reports on every fullscreen/inline flip.
const app = new App(
  { name: 'entrapulse-polyarchy-app', version: __APP_VERSION__ },
  undefined,
  { autoResize: false }
);
bridge.setApp(app);

app.ontoolresult = (params) => {
  const sc = params?.structuredContent;
  if (!sc) return;
  if (sc.explain) {
    explainGeneration++; // supersedes any panel request still in flight
    applyExplain(sc); // explain-access opened the app, or ran while it was open
  } else if (sc.polyarchy === 'opened' && sc.focusId) {
    $('welcome').hidden = true;
    claimSpace(); // fullscreen where supported, a tall inline frame otherwise
    mergeDelta(sc);
    const focusNode = store.getNode(sc.focusId);
    if (focusNode) {
      focusNode.expanded = true;
      (focusNode.expandedIn ??= new Set()).add('org');
    }
    store.setFocus(sc.focusId);
    setStatus(sc.message ?? 'Loaded');
    // let the force layout place nodes before gliding to the focus
    setTimeout(() => centerOn(sc.focusId, store.snapshot()), 400);
    tellModel();
  } else if (sc.nodes) {
    // model-driven expansion delivered to the app
    mergeDelta(sc);
    store.computeHops(store.getFocusId());
    store.notify();
  }
};

app.onhostcontextchanged = (params) => {
  // params is a PARTIAL delta (only changed fields), already merged into
  // getHostContext() before this handler runs — theme must come from the
  // merged context or a displayMode-only delta would flip light hosts to dark.
  applyHostTheme(app.getHostContext?.() ?? (params?.hostContext ?? params));
  const mode = (params?.hostContext ?? params)?.displayMode;
  if (typeof mode === 'string') displayModeSettled(mode); // host-initiated flips
  else syncExpandButton(); // availableDisplayModes may still have changed
};

initUi();

app
  .connect()
  .then(() => {
    try {
      applyHostTheme(app.getHostContext?.());
    } catch { /* host context optional */ }
    syncExpandButton();
    syncExportButton();
  })
  .catch((err) => {
    console.error(err);
    $('welcome-msg').textContent =
      'Could not connect to the MCP host. This app must run inside an MCP Apps-capable client.';
  });
