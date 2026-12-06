// radialSeed is the pure half of Redistribute (nodes and resolved edges in,
// coordinates out); canvas.js has no top-level DOM calls, so it imports in Node.

import test from 'node:test';
import assert from 'node:assert/strict';
import { radialSeed } from '../src/app/viz/canvas.js';

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const link = (a, b) => ({ id: `${a.id}|memberOf|${b.id}`, source: a, target: b, kind: 'memberOf' });

/** focus -> a, b; a -> c; b -> c (an intersection) and b -> d; z unreachable */
function graph() {
  const f = { id: 'f', type: 'user', hop: 0, x: 50, y: -20 };
  const a = { id: 'a', type: 'user', hop: 1, x: 999, y: 999 };
  const b = { id: 'b', type: 'group', hop: 1 };
  const c = { id: 'c', type: 'user', hop: 2 };
  const d = { id: 'd', type: 'user', hop: 2 };
  const z = { id: 'z', type: 'user', hop: Infinity };
  return { f, a, b, c, d, z, nodes: [f, a, b, c, d, z], edges: [link(f, a), link(f, b), link(a, c), link(b, c), link(b, d)] };
}

test('every node gets coordinates and the focus stays where it was', () => {
  const g = graph();
  assert.equal(radialSeed(g.nodes, g.edges), 6);
  for (const n of g.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), `${n.id} placed`);
  assert.equal(g.f.x, 50);
  assert.equal(g.f.y, -20);
});

test('each hop shares one ring, rings grow outward, unreachable nodes sit outside', () => {
  const g = graph();
  radialSeed(g.nodes, g.edges);
  const r1 = dist(g.f, g.a);
  const r2 = dist(g.f, g.c);
  assert.ok(Math.abs(dist(g.f, g.b) - r1) < 1e-6, 'hop-1 nodes share a ring');
  assert.ok(Math.abs(dist(g.f, g.d) - r2) < 1e-6, 'hop-2 nodes share a ring, intersection included');
  assert.ok(r2 > r1, 'hop 2 is further out than hop 1');
  assert.ok(dist(g.f, g.z) > r2, 'the unreachable node is outermost');
});

test('an uncrowded graph uses 120px per hop', () => {
  const g = graph();
  radialSeed(g.nodes, g.edges);
  assert.ok(Math.abs(dist(g.f, g.a) - 120) < 1e-6);
  assert.ok(Math.abs(dist(g.f, g.c) - 240) < 1e-6);
});

test('a crowded ring grows instead of overlapping', () => {
  const f = { id: 'f', type: 'user', hop: 0, x: 0, y: 0 };
  const members = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, type: 'user', hop: 1 }));
  radialSeed([f, ...members], members.map((m) => link(f, m)));
  const r = dist(f, members[0]);
  assert.ok(r > 120, `ring grew to ${r}`);
  const circumference = 2 * Math.PI * r;
  assert.ok(circumference >= 60 * (2 * 16 + 10), 'everyone fits around it');
});

test('returns 0 and moves nothing when there is no focus', () => {
  const lone = { id: 'x', type: 'user', hop: Infinity, x: 7, y: 8 };
  assert.equal(radialSeed([lone], []), 0);
  assert.equal(lone.x, 7);
});

test('edges still carrying id strings are skipped, not crashed on', () => {
  const f = { id: 'f', type: 'user', hop: 0, x: 0, y: 0 };
  const a = { id: 'a', type: 'user', hop: 1 };
  assert.equal(radialSeed([f, a], [{ id: 'e', source: 'f', target: 'a', kind: 'memberOf' }]), 2);
  assert.ok(Number.isFinite(a.x), 'unparented reachable node still lands on the outer ring');
});

test('linked nodes from a disconnected earlier exploration land on the outer ring', () => {
  const f = { id: 'f', type: 'user', hop: 0, x: 0, y: 0 };
  const a = { id: 'a', type: 'user', hop: 1 };
  const y1 = { id: 'y1', type: 'user', hop: Infinity, x: 999, y: 999 };
  const y2 = { id: 'y2', type: 'group', hop: Infinity, x: -999, y: 999 };
  radialSeed([f, a, y1, y2], [link(f, a), link(y1, y2)]);
  const outer = dist(f, a) + 120; // R + RING_BASE for an uncrowded one-hop tree
  for (const n of [y1, y2]) {
    assert.ok(Math.abs(dist(f, n) - outer) < 1e-6, `${n.id} sits on the outer ring, ${dist(f, n)} from the focus`);
  }
});
