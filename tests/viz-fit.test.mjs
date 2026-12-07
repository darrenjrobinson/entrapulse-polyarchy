// outsideView is the pure half of the auto-fit check (bounds and zoom transform
// in, boolean out); canvas.js has no top-level DOM calls, so it imports in Node.

import test from 'node:test';
import assert from 'node:assert/strict';
import { outsideView } from '../src/app/viz/canvas.js';

const W = 800;
const H = 600;
const identity = { k: 1, x: 0, y: 0 };
const bounds = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });

test('a graph inside the viewport does not trigger a fit', () => {
  assert.equal(outsideView(bounds(100, 100, 700, 500), identity, W, H), false);
});

test('a graph larger than the viewport triggers a fit', () => {
  assert.equal(outsideView(bounds(-100, 0, 900, 500), identity, W, H), true);
});

test('a small graph panned partly off screen triggers a fit', () => {
  // 200x200 fits easily, but the pan has pushed its right edge past the viewport
  assert.equal(outsideView(bounds(0, 0, 200, 200), { k: 1, x: 700, y: 100 }, W, H), true);
  // same graph, same size, panned off the top instead
  assert.equal(outsideView(bounds(0, 0, 200, 200), { k: 1, x: 100, y: -50 }, W, H), true);
});

test('zoom is applied before the pan', () => {
  // graph x 100..300 at k=2 spans 200..600 screen px, then +100 pan: 300..700, inside
  assert.equal(outsideView(bounds(100, 100, 300, 200), { k: 2, x: 100, y: 0 }, W, H), false);
  // the same pan at k=3 pushes the right edge to 1000, outside
  assert.equal(outsideView(bounds(100, 100, 300, 200), { k: 3, x: 100, y: 0 }, W, H), true);
});
