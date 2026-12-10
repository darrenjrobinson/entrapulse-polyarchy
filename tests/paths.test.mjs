// findPaths and memberOfRuleSources are pure (no Graph), so they are tested
// directly against the built output, like the other server unit tests.

import test from 'node:test';
import assert from 'node:assert/strict';
import { findPaths, memberOfRuleSources } from '../build/server/paths.js';

/** parentsOf over a plain adjacency object, counting lookups. */
function graph(adj) {
  const calls = [];
  const parentsOf = async (id) => {
    calls.push(id);
    return adj[id] ?? [];
  };
  return { parentsOf, calls };
}

test('a direct membership is a one-hop path', async () => {
  const { parentsOf } = graph({ u: ['g1', 'g2'] });
  assert.deepEqual((await findPaths('u', 'g2', parentsOf)).paths, [['u', 'g2']]);
});

test('a nested chain is followed to the target', async () => {
  const { parentsOf } = graph({ u: ['g1'], g1: ['g2'], g2: ['g3'] });
  assert.deepEqual((await findPaths('u', 'g3', parentsOf)).paths, [['u', 'g1', 'g2', 'g3']]);
});

test('several paths come back shortest first', async () => {
  const { parentsOf } = graph({ u: ['a', 'b'], a: ['t'], b: ['c'], c: ['t'] });
  assert.deepEqual((await findPaths('u', 't', parentsOf)).paths, [['u', 'a', 't'], ['u', 'b', 'c', 't']]);
});

test('membership cycles terminate and are not reported as paths', async () => {
  const { parentsOf } = graph({ u: ['a'], a: ['b'], b: ['a', 't'] });
  assert.deepEqual((await findPaths('u', 't', parentsOf)).paths, [['u', 'a', 'b', 't']]);
});

test('no path returns an empty list', async () => {
  const { parentsOf } = graph({ u: ['a'], a: ['b'] });
  assert.deepEqual((await findPaths('u', 't', parentsOf)).paths, []);
});

test('each node is looked up once, however many paths reach it', async () => {
  const { parentsOf, calls } = graph({ u: ['a', 'b'], a: ['c'], b: ['c'], c: ['t'] });
  const { paths, truncated } = await findPaths('u', 't', parentsOf);
  assert.equal(paths.length, 2);
  assert.equal(truncated, false);
  assert.equal(calls.filter((id) => id === 'c').length, 1);
});

test('maxDepth and maxPaths cap the search', async () => {
  const deep = graph({ u: ['a'], a: ['b'], b: ['c'], c: ['t'] });
  assert.deepEqual(await findPaths('u', 't', deep.parentsOf, { maxDepth: 3 }), { paths: [], truncated: true });
  const wide = graph({ u: ['a', 'b', 'c'], a: ['t'], b: ['t'], c: ['t'] });
  const capped = await findPaths('u', 't', wide.parentsOf, { maxPaths: 2 });
  assert.equal(capped.paths.length, 2);
  assert.equal(capped.truncated, true, 'a third path existed');
  const exact = await findPaths('u', 't', wide.parentsOf, { maxPaths: 3 });
  assert.equal(exact.paths.length, 3);
  assert.equal(exact.truncated, false, 'exactly maxPaths is not truncated');
});

test('maxLookups bounds Graph calls on a dense tenant', async () => {
  const adj = { u: Array.from({ length: 50 }, (_, i) => `g${i}`) };
  for (let i = 0; i < 50; i++) adj[`g${i}`] = [`h${i}`];
  const { parentsOf, calls } = graph(adj);
  const r = await findPaths('u', 'never', parentsOf, { maxLookups: 10 });
  assert.equal(calls.length, 10);
  assert.equal(r.truncated, true);
});

test('shared ancestors cannot queue unbounded partial paths', async () => {
  // 6 layers of 6 nodes, each linked to every node above: 6^6 partial paths, 37 lookups
  const adj = { u: ['L1-0', 'L1-1', 'L1-2', 'L1-3', 'L1-4', 'L1-5'] };
  for (let l = 1; l < 6; l++) {
    for (let i = 0; i < 6; i++) adj[`L${l}-${i}`] = Array.from({ length: 6 }, (_, j) => `L${l + 1}-${j}`);
  }
  const { parentsOf } = graph(adj);
  const r = await findPaths('u', 'never', parentsOf, { maxQueued: 500 });
  assert.equal(r.truncated, true);
  assert.deepEqual(r.paths, []);
});

test('a level is looked up in parallel, a few at a time', async () => {
  let inFlight = 0;
  let peak = 0;
  const adj = { u: Array.from({ length: 12 }, (_, i) => `g${i}`) };
  const parentsOf = async (id) => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return adj[id] ?? [];
  };
  await findPaths('u', 'never', parentsOf, { concurrency: 4 });
  assert.equal(peak, 4);
});

const A = 'aaaaaaaa-0000-1111-2222-bbbbbbbbbbbb';
const B = 'cccccccc-3333-4444-5555-dddddddddddd';

test('memberOfRuleSources reads the source groups of a memberOf rule', () => {
  assert.deepEqual(memberOfRuleSources(`user.memberOf -any (group.objectId -in ['${A}'])`), [A]);
  assert.deepEqual(
    memberOfRuleSources(`user.memberOf -any (group.objectId -in ['${A}', "${B}"])`),
    [A, B]
  );
});

test('memberOfRuleSources copes with other clauses, spacing and case', () => {
  const rule = `(user.city -eq "Redmond") -and (user.MemberOf -any(group.ObjectId -in [ '${A.toUpperCase()}' ,'${B}' ]))`;
  assert.deepEqual(memberOfRuleSources(rule), [A, B]);
});

test('memberOfRuleSources returns nothing for rules without memberOf', () => {
  assert.deepEqual(memberOfRuleSources('user.department -eq "Sales"'), []);
  assert.deepEqual(memberOfRuleSources(null), []);
});
