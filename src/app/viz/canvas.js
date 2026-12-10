import * as d3 from 'd3';
import { edgeColor, EDGE_LABELS } from './colors.js';
import { installDefs, drawNode, radiusOf } from './nodes.js';
import { isDynamicGroup } from '../store/model.js';

const LINK_DISTANCE = {
  reportsTo: 90,
  memberOf: 110,
  hasRole: 120,
  assignedApp: 120,
  attribute: 100
};

// Hop rings: the focus is pinned at the ring centre and every hop sits on its
// own ring, so distance from the focus is a position, not just a colour.
const RING_BASE = 120; // ring spacing — ring 1 matches the reportsTo link distance
const RING_GAP = 10; // breathing room between neighbours sharing a ring

let svg, viewport, edgeLayer, edgeHitLayer, nodeLayer, simulation, zoomBehavior;
let edgeTip; // the edge hover tooltip, a div over the svg
let handlers = {};
let lastNodeCount = 0;
let lastEdgeCount = 0;
let lastFocusId = null;
let lastFocusNode = null; // kept by reference: the store caches node objects across resets
let ringCenter = { x: 0, y: 0 };
let ringRadii = new Map(); // hop -> radius, recomputed on every reheat
let outerRing = RING_BASE; // where unreachable (hop Infinity) nodes sit
let lastClick = { id: null, t: 0 };

const DBLCLICK_MS = 450;
const FADE_IN_MS = 300;
const FADE_OUT_MS = 200;
const LABEL_MIN_SCALE = 0.6; // below this zoom only the focus and selection keep labels
const FIT_PADDING = 40;
const FIT_MAX_SCALE = 1.5; // a tiny graph is not blown up past this
let fitPending = false; // a structural change happened; fit once the layout settles
let fitAlways = false; // set by redistribute(): frame the new layout even when it already fits
let currentFilters = { edgeKinds: new Set(), nodeTypes: new Set() }; // sets = hidden
let hoverId = null;
let highlight = null; // explain-access paths from the snapshot: { nodeIds, edgeIds } or null
let dragging = false;

const idOf = (endpoint) => (typeof endpoint === 'object' ? endpoint.id : endpoint);

export function initCanvas(container, callbacks = {}) {
  handlers = callbacks;

  svg = d3
    .select(container)
    .append('svg')
    .attr('width', '100%')
    .attr('height', '100%');

  installDefs(svg);

  viewport = svg.append('g').attr('class', 'viewport');
  edgeLayer = viewport.append('g').attr('class', 'edges');
  // a wide transparent twin of every edge, between the edges and the nodes: a
  // 1.5px line is too thin to hover, more so zoomed out
  edgeHitLayer = viewport.append('g').attr('class', 'edge-hits');
  edgeTip = d3.select(container).append('div').attr('class', 'edge-tip').attr('role', 'tooltip').property('hidden', true);
  nodeLayer = viewport.append('g').attr('class', 'nodes');

  zoomBehavior = d3
    .zoom()
    .scaleExtent([0.15, 4])
    .on('zoom', (event) => {
      hideEdgeTip();
      viewport.attr('transform', event.transform);
      viewport.classed('zoomed-out', event.transform.k < LABEL_MIN_SCALE);
    });

  svg.call(zoomBehavior).on('dblclick.zoom', null);
  svg.on('click', (event) => {
    if (event.target === svg.node()) handlers.onBackgroundClick?.();
  });

  simulation = d3
    .forceSimulation()
    .force('link', d3.forceLink().id((d) => d.id).distance((l) => LINK_DISTANCE[l.kind] ?? 100))
    .force('charge', d3.forceManyBody().strength(-300))
    .force('collide', d3.forceCollide().radius((d) => radiusOf(d, false) + 14))
    // the radial force also centres the graph, so no forceX/forceY
    .force('radial', d3.forceRadial(ringRadius, 0, 0).strength(0.8))
    .on('tick', tick)
    .on('end', () => {
      // auto-fit after an expansion only when the graph no longer fits; a small
      // graph keeps the zoom the user (or the open glide) chose. Redistribute
      // always frames its result.
      if (!fitPending) return;
      fitPending = false;
      const always = fitAlways;
      fitAlways = false;
      if (always || overflows()) fitToView();
    });
}

/** Bounding box of the positioned nodes, padded for radius and label; null when empty. */
function graphBounds() {
  const placed = simulation.nodes().filter((n) => Number.isFinite(n.x) && Number.isFinite(n.y));
  if (!placed.length) return null;
  const [x0, x1] = d3.extent(placed, (n) => n.x);
  const [y0, y1] = d3.extent(placed, (n) => n.y);
  const pad = 30;
  return { x0: x0 - pad, x1: x1 + pad, y0: y0 - pad, y1: y1 + pad };
}

/**
 * What Export needs to draw the whole graph, not just the visible part: the
 * svg, its viewport group, and the graph's extent in graph space, labels
 * included. Null when the canvas is empty.
 */
export function getExportFrame() {
  const b = graphBounds();
  if (!b) return null;
  let x = b.x0, y = b.y0, width = b.x1 - b.x0, height = b.y1 - b.y0;
  // exportPng shows labels that semantic zoom hides, so measure with them showing
  const zoomedOut = viewport.classed('zoomed-out');
  viewport.classed('zoomed-out', false);
  try {
    // the viewport's own box, in its untransformed space, covers the labels too
    const bb = viewport.node().getBBox();
    if (bb.width > 0 && bb.height > 0) ({ x, y, width, height } = bb);
  } catch {
    // getBBox needs a rendered SVG; the node extent will do
  } finally {
    viewport.classed('zoomed-out', zoomedOut);
  }
  const pad = 24;
  return {
    svg: svg.node(),
    viewport: viewport.node(),
    bounds: { x: x - pad, y: y - pad, width: width + 2 * pad, height: height + 2 * pad }
  };
}

/** True when any part of the graph lies outside the viewport at the current pan and zoom. */
function overflows() {
  const b = graphBounds();
  if (!b) return false;
  const { width, height } = svg.node().getBoundingClientRect();
  return outsideView(b, d3.zoomTransform(svg.node()), width, height);
}

/**
 * Pure part of overflows(): project graph-space bounds through the zoom
 * transform ({ k, x, y }) and test them against the viewport. Size alone is
 * not enough: a graph small enough to fit can still be panned partly off
 * screen by an expansion that grows it on one side. Unit-tested in
 * tests/viz-fit.test.mjs.
 */
export function outsideView(b, { k, x, y }, width, height) {
  return b.x0 * k + x < 0 || b.y0 * k + y < 0 || b.x1 * k + x > width || b.y1 * k + y > height;
}

/**
 * Pan and zoom so every node is in view, never magnifying past FIT_MAX_SCALE.
 * A graph too big for the default zoom floor lowers the floor to the scale it
 * needs, so Fit (and Redistribute's framing) never leaves nodes clipped.
 */
/**
 * Frame the whole graph once the layout has settled, even if it already fits;
 * at once when it has settled already. For results that should be seen whole,
 * like explained paths, whose nodes are still moving when they arrive.
 */
export function frameWhenSettled() {
  if (simulation.alpha() < simulation.alphaMin()) {
    fitToView();
    return;
  }
  fitPending = true;
  fitAlways = true;
}

export function fitToView() {
  const b = graphBounds();
  if (!b) return;
  const { width, height } = svg.node().getBoundingClientRect();
  if (width < 10 || height < 10) return;
  const [kMin, kMax] = zoomBehavior.scaleExtent();
  const k = Math.min(
    FIT_MAX_SCALE,
    kMax,
    (width - 2 * FIT_PADDING) / (b.x1 - b.x0),
    (height - 2 * FIT_PADDING) / (b.y1 - b.y0)
  );
  if (k < kMin) zoomBehavior.scaleExtent([k, kMax]);
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const t = d3.zoomIdentity.translate(width / 2 - cx * k, height / 2 - cy * k).scale(k);
  svg.transition().duration(600).call(zoomBehavior.transform, t);
}

/** Radial force target: each hop is a ring; unreachable nodes sit outside them all. */
function ringRadius(d) {
  if (d.hop === Infinity || d.hop == null) return outerRing;
  return ringRadii.get(d.hop) ?? d.hop * RING_BASE;
}

/**
 * Size each ring so its population fits around the circumference — a big
 * group fan-out grows its ring instead of overlapping — and keep rings
 * monotonic so a crowded inner ring never swallows the next one.
 */
function computeRings(nodes) {
  const span = new Map(); // hop -> summed node diameters + gaps
  for (const n of nodes) {
    if (n.hop === Infinity || n.hop == null) continue;
    span.set(n.hop, (span.get(n.hop) ?? 0) + 2 * radiusOf(n, n.hop === 0) + RING_GAP);
  }
  ringRadii = new Map();
  let prev = 0;
  for (const hop of [...span.keys()].sort((a, b) => a - b)) {
    const r = hop === 0
      ? 0
      : Math.max(hop * RING_BASE, span.get(hop) / (2 * Math.PI), prev + RING_BASE * 0.6);
    ringRadii.set(hop, r);
    prev = r;
  }
  outerRing = prev + RING_BASE;
}

/**
 * Give never-positioned nodes a starting spot next to a positioned neighbour
 * (or the focus), instead of d3's default spiral around the global origin —
 * expansions bloom out of the node they came from, and a node can never
 * render without coordinates even if the simulation is frozen.
 * Ported from graph-atlas-mcp app-ui/atlas-app/viz/canvas.ts; pure, so it is
 * unit-tested without a DOM in tests/viz-place.test.mjs.
 */
export function placeNewNodes(nodes, edges, focusId) {
  const positioned = new Map();
  for (const n of nodes) {
    if (Number.isFinite(n.x) && Number.isFinite(n.y)) positioned.set(n.id, n);
  }
  const focus = focusId ? positioned.get(focusId) : undefined;
  // index neighbours once so each new node inspects only its own edges
  // (a 10k-member group fan-out would otherwise rescan every edge per node)
  const neighbours = new Map();
  const link = (a, b) => (neighbours.get(a) ?? neighbours.set(a, []).get(a)).push(b);
  for (const e of edges) {
    const src = idOf(e.source);
    const tgt = idOf(e.target);
    link(src, tgt);
    link(tgt, src);
  }
  for (const n of nodes) {
    if (positioned.has(n.id)) continue;
    // first positioned neighbour other than the focus; else the focus
    let anchor = focus;
    for (const id of neighbours.get(n.id) ?? []) {
      const p = positioned.get(id);
      if (!p) continue;
      anchor = p;
      if (p !== focus) break;
    }
    const angle = Math.random() * 2 * Math.PI;
    const radius = 40 + Math.random() * 50;
    n.x = (anchor?.x ?? 0) + Math.cos(angle) * radius;
    n.y = (anchor?.y ?? 0) + Math.sin(angle) * radius;
    positioned.set(n.id, n);
  }
}

function moveRingCenter(x, y) {
  ringCenter = { x, y };
  simulation.force('radial').x(x).y(y);
}

/**
 * The focus is the ring centre. Rather than teleporting a new focus to the
 * origin, the rings move to wherever that node already sits, so a context flip
 * re-rings the graph in place and the centerOn glide lands on it.
 */
function retarget(nodes, focusId) {
  if (lastFocusNode) {
    lastFocusNode.fx = null;
    lastFocusNode.fy = null;
  }
  lastFocusId = focusId;
  lastFocusNode = nodes.find((n) => n.id === focusId) ?? null;
  if (!lastFocusNode) return;
  if (Number.isFinite(lastFocusNode.x) && Number.isFinite(lastFocusNode.y)) {
    moveRingCenter(lastFocusNode.x, lastFocusNode.y);
  } else {
    lastFocusNode.x = ringCenter.x; // a freshly loaded focus starts at the centre
    lastFocusNode.y = ringCenter.y;
  }
  lastFocusNode.fx = ringCenter.x;
  lastFocusNode.fy = ringCenter.y;
}

function tick() {
  edgeLayer
    .selectAll('line')
    .attr('x1', (d) => d.source.x)
    .attr('y1', (d) => d.source.y)
    .attr('x2', (d) => d.target.x)
    .attr('y2', (d) => d.target.y);
  edgeHitLayer
    .selectAll('line')
    .attr('x1', (d) => d.source.x)
    .attr('y1', (d) => d.source.y)
    .attr('x2', (d) => d.target.x)
    .attr('y2', (d) => d.target.y);
  nodeLayer.selectAll('g.node').attr('transform', (d) => `translate(${d.x},${d.y})`);
}

function dragBehavior() {
  // Heat the simulation only once real movement starts — a bare mousedown
  // (e.g. the first press of a double-click) must not shuffle the graph.
  let heated = false;
  return d3
    .drag()
    .clickDistance(4)
    .on('start', (event, d) => {
      heated = false;
      d.fx = d.x;
      d.fy = d.y;
    })
    .on('drag', (event, d) => {
      if (!heated) {
        heated = true;
        dragging = true;
        if (!event.active) simulation.alphaTarget(0.3).restart();
      }
      d.fx = event.x;
      d.fy = event.y;
      if (d === lastFocusNode) moveRingCenter(event.x, event.y); // the rings follow the focus
    })
    .on('end', (event, d) => {
      if (heated && !event.active) simulation.alphaTarget(0);
      dragging = false;
      if (d === lastFocusNode) return; // the focus stays pinned as the ring centre
      d.fx = null;
      d.fy = null;
    });
}

export function setFilters(filters) {
  currentFilters = filters;
  applyFilters();
}

/**
 * Hover spotlight: everything outside the hovered node's neighbourhood dims.
 * A class separate from the legend's .dim, so the two compose.
 */
function applyHover() {
  const keep = hoverId ? new Set([hoverId, ...(handlers.neighbors?.(hoverId) ?? [])]) : null;
  nodeLayer
    .selectAll('g.node')
    .classed('hover', (d) => d.id === hoverId)
    .classed('dim-hover', (d) => keep !== null && !keep.has(d.id));
  edgeLayer
    .selectAll('line')
    .classed('dim-hover', (d) => keep !== null && idOf(d.source) !== hoverId && idOf(d.target) !== hoverId);
  if (hoverId) keepingFocus(() => nodeLayer.selectAll('g.node').filter((d) => d.id === hoverId).raise());
}

/**
 * Explain-access paths: everything off the paths fades, path edges thicken.
 * Its own classes again, so it composes with the legend filter and hover.
 */
function applyHighlight() {
  const on = highlight !== null;
  nodeLayer
    .selectAll('g.node')
    .classed('on-path', (d) => on && highlight.nodeIds.has(d.id))
    .classed('dim-path', (d) => on && !highlight.nodeIds.has(d.id));
  edgeLayer
    .selectAll('line')
    .classed('path', (d) => on && highlight.edgeIds.has(d.id))
    .classed('dim-path', (d) => on && !highlight.edgeIds.has(d.id));
}

/**
 * Run fn, then hand keyboard focus back if fn moved the focused element.
 * Moving a focused element in the DOM drops focus to <body>, and the canvas
 * moves nodes all the time: raise() puts the focus/selection/hovered node on
 * top, and the next join() re-orders it back. Clicking a node (select, then
 * re-render) would otherwise lose focus at once, and R/F/Enter stop working.
 */
function keepingFocus(fn) {
  const active = document.activeElement;
  try {
    return fn();
  } finally {
    if (active && active !== document.activeElement && active.isConnected) {
      active.focus({ preventScroll: true });
    }
  }
}

/**
 * Edge decorations that need both endpoints as node objects. d3 resolves
 * source/target from ids only once the link force has seen the edges, so this
 * runs at the end of render, after links(), never in the join.
 */
function styleEdges() {
  edgeLayer
    .selectAll('line')
    .filter((d) => typeof d.source === 'object' && typeof d.target === 'object')
    .attr('stroke-dasharray', (d) =>
      d.kind === 'memberOf' && isDynamicGroup(d.target.data) ? '5 4' : null
    )
;
}

/** "Ada · Member of · Engineers", plus "(dynamic)" for a rule-based membership. */
function edgeText(d) {
  const label = (end) => (typeof end === 'object' ? end.label : end);
  const dynamic = d.kind === 'memberOf' && typeof d.target === 'object' && isDynamicGroup(d.target.data);
  return `${label(d.source)} · ${EDGE_LABELS[d.kind] ?? d.kind}${dynamic ? ' (dynamic)' : ''} · ${label(d.target)}`;
}

function showEdgeTip(event, d) {
  if (dragging) return;
  const line = edgeLayer.selectAll('line').filter((l) => l.id === d.id);
  if (line.classed('dim')) return; // filtered out by the legend
  line.classed('hovered', true);
  edgeTip.text(edgeText(d)).property('hidden', false);
  moveEdgeTip(event);
}

function moveEdgeTip(event) {
  const box = edgeTip.node().parentNode.getBoundingClientRect();
  const tip = edgeTip.node().getBoundingClientRect();
  // beside the pointer, flipped to stay inside the canvas
  let x = event.clientX - box.left + 14;
  let y = event.clientY - box.top + 14;
  if (x + tip.width > box.width - 4) x = event.clientX - box.left - tip.width - 10;
  if (y + tip.height > box.height - 4) y = event.clientY - box.top - tip.height - 10;
  edgeTip.style('left', `${Math.max(4, x)}px`).style('top', `${Math.max(4, y)}px`);
}

function hideEdgeTip() {
  if (!edgeTip || edgeTip.property('hidden')) return;
  edgeTip.property('hidden', true);
  edgeLayer.selectAll('line.hovered').classed('hovered', false);
}

function applyFilters() {
  const { edgeKinds, nodeTypes } = currentFilters;
  nodeLayer.selectAll('g.node').classed('dim', (d) => nodeTypes.has(d.type));
  edgeLayer
    .selectAll('line')
    .classed('dim', (d) =>
      edgeKinds.has(d.kind) ||
      nodeTypes.has((d.source.type ?? '')) ||
      nodeTypes.has((d.target.type ?? ''))
    );
}

/** Re-join the store snapshot into the SVG and reheat the simulation. */
export function render(snapshot) {
  keepingFocus(() => draw(snapshot));
}

function draw(snapshot) {
  const { nodes, edges, focusId } = snapshot;
  const maxHop = nodes.reduce((m, n) => (n.hop !== Infinity && n.hop > m ? n.hop : m), 1);

  edgeLayer
    .selectAll('line')
    .data(edges, (d) => d.id)
    .join(
      (enter) => {
        const line = enter.append('line').attr('opacity', 0);
        line.transition('fade').duration(FADE_IN_MS).attr('opacity', 1);
        return line;
      },
      // an element still fading out can be re-joined: cancel the pending remove
      (update) => update.interrupt('fade').attr('opacity', 1),
      (exit) => exit.interrupt('fade').transition('fade').duration(FADE_OUT_MS).attr('opacity', 0).remove()
    )
    .attr('class', 'edge')
    .attr('stroke', (d) => edgeColor(d.kind))
    .attr('stroke-width', 1.5);

  edgeHitLayer
    .selectAll('line')
    .data(edges, (d) => d.id)
    .join((enter) =>
      enter
        .append('line')
        .attr('class', 'edge-hit')
        .on('mouseenter', showEdgeTip)
        .on('mousemove', moveEdgeTip)
        .on('mouseleave', hideEdgeTip)
    );
  if (!edges.length) hideEdgeTip();

  nodeLayer
    .selectAll('g.node')
    .data(nodes, (d) => d.id)
    .join(
      (enter) => {
        const g = enter
          .append('g')
          .attr('class', 'node')
          .attr('tabindex', 0)
          .attr('role', 'button')
          .attr('opacity', 0); // a presentation attribute, so the .dim CSS rule still wins
        g.transition('fade').duration(FADE_IN_MS).attr('opacity', 1);
        g.call(dragBehavior());
        // Double-click is detected from two clicks on the same node rather
        // than the native dblclick event — the native event needs both clicks
        // to land on the same pixel-stable element, which host iframes and
        // node drift make unreliable.
        g.on('click', (event, d) => {
          event.stopPropagation();
          handlers.onNodeClick?.(d);
          if (lastClick.id === d.id && event.timeStamp - lastClick.t < DBLCLICK_MS) {
            lastClick = { id: null, t: 0 };
            handlers.onNodeDblClick?.(d);
          } else {
            lastClick = { id: d.id, t: event.timeStamp };
          }
        });
        g.on('dblclick', (event) => event.stopPropagation());
        g.on('mouseenter', (event, d) => {
          if (dragging) return; // the pointer crosses other nodes mid-drag
          hoverId = d.id;
          applyHover();
        });
        g.on('mouseleave', () => {
          hoverId = null;
          applyHover();
        });
        g.on('keydown', (event, d) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault(); // Space must not scroll the host page
            handlers.onNodeClick?.(d);
          } else if ((event.key === 'f' || event.key === 'F') && !event.ctrlKey && !event.metaKey) {
            event.preventDefault();
            handlers.onNodeDblClick?.(d); // flip context
          }
        });
        return g;
      },
      (update) => update.interrupt('fade').attr('opacity', 1),
      (exit) => exit.interrupt('fade').transition('fade').duration(FADE_OUT_MS).attr('opacity', 0).remove()
    )
    .classed('focus', (d) => d.id === focusId)
    .classed('selected', (d) => d.id === snapshot.selectedId)
    // on the merged selection so it tracks label changes
    .attr('aria-label', (d) => `${d.type}: ${d.label}`)
    .call(drawNode, { focusId, maxHop });

  // the focus and the selection sit on top so their labels are never covered
  nodeLayer
    .selectAll('g.node')
    .filter((d) => d.id === focusId || d.id === snapshot.selectedId)
    .raise();

  // Reheat only on structural change or a context flip — selection/photo/theme
  // re-renders must leave positions alone or a double-click's first click
  // scatters the graph before the second click lands (the first click only
  // selects; the focus moves on the second). Counts suffice for structure:
  // nodes/edges are only ever added (or wiped by clear()), never swapped.
  const structural = nodes.length !== lastNodeCount || edges.length !== lastEdgeCount;
  if (structural || focusId !== lastFocusId) {
    lastNodeCount = nodes.length;
    lastEdgeCount = edges.length;
    if (focusId !== lastFocusId) retarget(nodes, focusId);
    placeNewNodes(nodes, edges, focusId);
    computeRings(nodes);
    simulation.nodes(nodes);
    simulation.force('link').links(edges);
    simulation.force('radial').radius(ringRadius); // re-read every node's fresh hop
    simulation.alpha(0.5).restart();
    tick(); // position everything immediately — never render a frame without transforms
    fitPending = true;
  }

  styleEdges();
  applyFilters();
  if (hoverId && !nodes.some((n) => n.id === hoverId)) hoverId = null; // hovered node left the canvas
  applyHover();
  highlight = snapshot.highlight ?? null;
  applyHighlight();
}

/**
 * Redistribute: re-seed every node onto a radial tidy tree around the focus,
 * then let the forces relax from that clean start. Once several intersections
 * are loaded the layout tangles, and a plain reheat mostly reproduces the
 * tangle. Returns the number of nodes placed (0 when there is no focus).
 */
export function redistribute() {
  const nodes = simulation.nodes();
  const placed = radialSeed(nodes, simulation.force('link').links());
  if (!placed) return 0;
  // release every drag pin and relax from the clean start; the focus stays
  // pinned as the ring centre, which radialSeed laid everything around
  for (const n of nodes) {
    n.vx = 0;
    n.vy = 0;
    if (n === lastFocusNode) continue;
    n.fx = null;
    n.fy = null;
  }
  if (lastFocusNode) {
    lastFocusNode.fx = lastFocusNode.x;
    lastFocusNode.fy = lastFocusNode.y;
    moveRingCenter(lastFocusNode.x, lastFocusNode.y);
  }
  fitPending = true;
  fitAlways = true; // frame the re-laid graph once it settles
  simulation.alpha(0.6).restart();
  return placed;
}

/**
 * The pure part of Redistribute: place every node on a radial tidy tree around
 * the focus (hop 0) using the store's BFS hops, with unreachable nodes on an
 * outer ring. Mutates x/y only. Returns the number of nodes placed, or 0 when
 * there is no focus. Unit-tested without a DOM in tests/viz-redistribute.test.mjs.
 */
export function radialSeed(nodes, edges) {
  const focus = nodes.find((n) => n.hop === 0);
  if (!focus) return 0;

  // 1. spanning tree from the store's BFS hops: a node's parent is the first
  //    neighbour one hop nearer the focus; other edges stay as cross-links
  const children = new Map();
  const inTree = new Set([focus.id]);
  const adopt = (parent, child) => {
    // Infinity + 1 === Infinity: without the finiteness check two linked nodes
    // left over from an earlier, disconnected exploration would adopt each
    // other, land in neither the tree nor the outer ring, and never move
    if (inTree.has(child.id) || !Number.isFinite(parent.hop) || child.hop !== parent.hop + 1) return;
    inTree.add(child.id);
    (children.get(parent.id) ?? children.set(parent.id, []).get(parent.id)).push(child);
  };
  for (const e of edges) {
    if (typeof e.source !== 'object' || typeof e.target !== 'object') continue;
    adopt(e.source, e.target);
    adopt(e.target, e.source);
  }
  const root = d3.hierarchy(focus, (n) => children.get(n.id));
  const maxHop = root.height;

  // 2. ring radius: RING_BASE per hop, grown until the busiest ring fits its nodes
  const span = new Map();
  root.each((h) => span.set(h.depth, (span.get(h.depth) ?? 0) + 2 * radiusOf(h.data, h.depth === 0) + RING_GAP));
  let R = RING_BASE * maxHop;
  for (const [depth, s] of span) {
    if (depth > 0) R = Math.max(R, (s / (2 * Math.PI)) * (maxHop / depth));
  }

  // 3. radial tidy tree, polar -> cartesian around wherever the focus sits now
  d3.tree()
    .size([2 * Math.PI, R])
    .separation((a, b) => (a.parent === b.parent ? 1 : 2) / a.depth)(root);
  const cx = Number.isFinite(focus.x) ? focus.x : 0;
  const cy = Number.isFinite(focus.y) ? focus.y : 0;
  root.each((h) => {
    const angle = h.x - Math.PI / 2;
    h.data.x = cx + Math.cos(angle) * h.y;
    h.data.y = cy + Math.sin(angle) * h.y;
  });

  // 4. unreachable nodes: evenly spaced on one ring outside the tree
  const loose = nodes.filter((n) => !inTree.has(n.id));
  loose.forEach((n, i) => {
    const angle = (i / loose.length) * 2 * Math.PI - Math.PI / 2;
    n.x = cx + Math.cos(angle) * (R + RING_BASE);
    n.y = cy + Math.sin(angle) * (R + RING_BASE);
  });

  return nodes.length;
}

/** Smoothly pan/zoom so the given node is centered (context flip). */
export function centerOn(nodeId, snapshot) {
  const node = snapshot.nodes.find((n) => n.id === nodeId);
  if (!node || node.x == null) return;
  const { width, height } = svg.node().getBoundingClientRect();
  const t = d3.zoomIdentity.translate(width / 2 - node.x, height / 2 - node.y);
  svg.transition().duration(600).call(zoomBehavior.transform, t);
}
