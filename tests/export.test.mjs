// buildExportJson and exportBaseName are the pure half of Export; exportPng
// needs a browser and is checked there.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExportJson, exportBaseName } from '../src/app/export.js';

const user = { id: 'u1', type: 'user', label: 'Ada Lovelace', hop: 0, photoUrl: 'data:image/png;base64,AAAA', data: { mail: 'ada@x' } };
const group = { id: 'g1', type: 'group', label: 'Engineers', hop: 1, data: {} };
const app = { id: 's1', type: 'servicePrincipal', label: 'Payroll', hop: Infinity, data: {} };
// after a d3 forceLink pass, endpoints are node objects
const edges = [
  { id: 'u1|memberOf|g1', source: user, target: group, kind: 'memberOf' },
  { id: 'g1|assignedApp|s1', source: 'g1', target: 's1', kind: 'assignedApp' }
];
const at = new Date('2026-12-10T09:30:00Z');

test('buildExportJson: focus, nodes and edges as plain data', () => {
  const out = buildExportJson({
    snapshot: { nodes: [user, group, app], edges, focusId: 'u1', highlight: null },
    version: '1.0.0',
    exportedAt: at
  });
  assert.equal(out.exportedAt, '2026-12-10T09:30:00.000Z');
  assert.equal(out.version, '1.0.0');
  assert.deepEqual(out.focus, { id: 'u1', type: 'user', label: 'Ada Lovelace' });
  assert.deepEqual(out.nodes[0], { id: 'u1', type: 'user', label: 'Ada Lovelace', hop: 0, data: { mail: 'ada@x' } });
  assert.equal(out.nodes[2].hop, null, 'Infinity has no JSON form');
  assert.ok(!('photoUrl' in out.nodes[0]), 'photos stay out');
  assert.deepEqual(out.edges.map((e) => [e.source, e.kind, e.target]), [
    ['u1', 'memberOf', 'g1'],
    ['g1', 'assignedApp', 's1']
  ]);
  assert.ok(!('explain' in out));
  assert.doesNotThrow(() => JSON.stringify(out));
});

test('buildExportJson: the explained paths ride along while they are lit up', () => {
  const explain = {
    user: { id: 'u1', label: 'Ada Lovelace' },
    target: { id: 's1', type: 'app', label: 'Payroll' },
    verdict: 'granted',
    paths: [['u1', 'g1', 's1']],
    explanations: ['Ada Lovelace → Engineers → Payroll'],
    notes: [],
    nodes: [user],
    message: 'ignored'
  };
  const lit = { nodeIds: new Set(['u1', 'g1', 's1']), edgeIds: new Set() };
  const withPaths = buildExportJson({ snapshot: { nodes: [user], edges: [], focusId: 'u1', highlight: lit }, explain, exportedAt: at });
  assert.deepEqual(withPaths.explain, {
    user: explain.user,
    target: explain.target,
    verdict: 'granted',
    paths: [['u1', 'g1', 's1']],
    explanations: ['Ada Lovelace → Engineers → Payroll'],
    notes: []
  });
  const cleared = buildExportJson({ snapshot: { nodes: [user], edges: [], focusId: 'u1', highlight: null }, explain, exportedAt: at });
  assert.ok(!('explain' in cleared), 'a cleared highlight leaves the paths out');
});

test('buildExportJson: empty canvas has no focus', () => {
  const out = buildExportJson({ snapshot: { nodes: [], edges: [], focusId: null }, exportedAt: at });
  assert.equal(out.focus, null);
  assert.deepEqual(out.nodes, []);
});

test('exportBaseName: focus slug and date', () => {
  assert.equal(exportBaseName('Ada Lovelace', at), 'polyarchy-ada-lovelace-2026-12-10');
  assert.equal(exportBaseName('  Zoë / O\'Brien (Admin) ', at), 'polyarchy-zoe-o-brien-admin-2026-12-10');
  assert.equal(exportBaseName('', at), 'polyarchy-2026-12-10');
  assert.equal(exportBaseName(null, at), 'polyarchy-2026-12-10');
  assert.ok(exportBaseName('x'.repeat(200), at).length <= 'polyarchy-'.length + 60 + 11);
});
