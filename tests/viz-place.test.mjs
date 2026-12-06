// placeNewNodes is pure (nodes and edges in, coordinates out) and canvas.js
// has no top-level DOM calls, so it imports in Node the same way the store does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { placeNewNodes } from '../src/app/viz/canvas.js';

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test('a new node starts 40–90px from its positioned neighbour, not at the origin', () => {
  const parent = { id: 'p', x: 400, y: -200 };
  const child = { id: 'c' };
  placeNewNodes([parent, child], [{ id: 'e', source: 'p', target: 'c' }], 'p');
  assert.ok(Number.isFinite(child.x) && Number.isFinite(child.y), 'child got coordinates');
  const d = dist(parent, child);
  assert.ok(d >= 40 && d <= 90, `distance from parent was ${d}`);
});

test('a neighbour beats the focus as the anchor', () => {
  const focus = { id: 'f', x: 0, y: 0 };
  const parent = { id: 'p', x: 900, y: 900 };
  const child = { id: 'c' };
  placeNewNodes([focus, parent, child], [{ id: 'e', source: 'c', target: 'p' }], 'f');
  assert.ok(dist(parent, child) <= 90, 'child blooms from its parent');
  assert.ok(dist(focus, child) > 90, 'not from the focus');
});

test('an already positioned node is left where it is', () => {
  const settled = { id: 's', x: 123, y: 456 };
  placeNewNodes([settled, { id: 'n' }], [{ id: 'e', source: 's', target: 'n' }], 's');
  assert.equal(settled.x, 123);
  assert.equal(settled.y, 456);
});

test('with no positioned neighbour a new node starts near the focus', () => {
  const focus = { id: 'f', x: 10, y: 20 };
  const loner = { id: 'l' };
  placeNewNodes([focus, loner], [], 'f');
  assert.ok(dist(focus, loner) <= 90, 'anchored on the focus');
});

test('edges d3 has already resolved to node objects still anchor', () => {
  const parent = { id: 'p', x: -50, y: 75 };
  const child = { id: 'c' };
  placeNewNodes([parent, child], [{ id: 'e', source: parent, target: child }], null);
  assert.ok(dist(parent, child) <= 90);
});

test('a neighbour beats the focus even when the focus edge comes first', () => {
  const focus = { id: 'f', x: 0, y: 0 };
  const parent = { id: 'p', x: 900, y: 900 };
  const child = { id: 'c' };
  placeNewNodes(
    [focus, parent, child],
    [{ id: 'e1', source: 'f', target: 'c' }, { id: 'e2', source: 'c', target: 'p' }],
    'f'
  );
  assert.ok(dist(parent, child) <= 90, 'child blooms from its non-focus neighbour');
});

test('a big fan-out reads each edge once, not once per new node', () => {
  const focus = { id: 'f', x: 0, y: 0 };
  const members = Array.from({ length: 2000 }, (_, i) => ({ id: `m${i}` }));
  let reads = 0;
  const edges = members.map((m) => ({
    id: `f|${m.id}`,
    get source() { reads++; return 'f'; },
    target: m.id
  }));
  placeNewNodes([focus, ...members], edges, 'f');
  for (const m of members) assert.ok(dist(focus, m) <= 90, `${m.id} anchored on the focus`);
  assert.ok(reads <= 2 * edges.length, `edge sources were read ${reads} times for ${edges.length} edges`);
});
