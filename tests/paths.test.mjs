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
  assert.deepEqual(await findPaths('u', 'g2', parentsOf), [['u', 'g2']]);
});

test('a nested chain is followed to the target', async () => {
  const { parentsOf } = graph({ u: ['g1'], g1: ['g2'], g2: ['g3'] });
  assert.deepEqual(await findPaths('u', 'g3', parentsOf), [['u', 'g1', 'g2', 'g3']]);
});

test('several paths come back shortest first', async () => {
  const { parentsOf } = graph({ u: ['a', 'b'], a: ['t'], b: ['c'], c: ['t'] });
  assert.deepEqual(await findPaths('u', 't', parentsOf), [['u', 'a', 't'], ['u', 'b', 'c', 't']]);
});

test('membership cycles terminate and are not reported as paths', async () => {
  const { parentsOf } = graph({ u: ['a'], a: ['b'], b: ['a', 't'] });
  assert.deepEqual(await findPaths('u', 't', parentsOf), [['u', 'a', 'b', 't']]);
});

test('no path returns an empty list', async () => {
  const { parentsOf } = graph({ u: ['a'], a: ['b'] });
  assert.deepEqual(await findPaths('u', 't', parentsOf), []);
});

test('each node is looked up once, however many paths reach it', async () => {
  const { parentsOf, calls } = graph({ u: ['a', 'b'], a: ['c'], b: ['c'], c: ['t'] });
  const paths = await findPaths('u', 't', parentsOf);
  assert.equal(paths.length, 2);
  assert.equal(calls.filter((id) => id === 'c').length, 1);
});

test('maxDepth and maxPaths cap the search', async () => {
  const deep = graph({ u: ['a'], a: ['b'], b: ['c'], c: ['t'] });
  assert.deepEqual(await findPaths('u', 't', deep.parentsOf, { maxDepth: 3 }), []);
  const wide = graph({ u: ['a', 'b', 'c'], a: ['t'], b: ['t'], c: ['t'] });
  assert.equal((await findPaths('u', 't', wide.parentsOf, { maxPaths: 2 })).length, 2);
});

test('maxLookups bounds Graph calls on a dense tenant', async () => {
  const adj = { u: Array.from({ length: 50 }, (_, i) => `g${i}`) };
  for (let i = 0; i < 50; i++) adj[`g${i}`] = [`h${i}`];
  const { parentsOf, calls } = graph(adj);
  await findPaths('u', 'never', parentsOf, { maxLookups: 10 });
  assert.equal(calls.length, 10);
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
