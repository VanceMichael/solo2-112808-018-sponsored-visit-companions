import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { makeSourceServer } from '../sources/serve.mjs';

async function readSample(name) {
  const file = new URL(`../samples/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(file, 'utf8'));
}

const names = await readSample('index');
const samples = Object.fromEntries(
  await Promise.all(names.map(async (name) => [name, await readSample(name)]))
);

test('资料端提供完整清单和原始记录', async () => {
  const server = await makeSourceServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}/feeds`;
    const index = await fetch(base);
    assert.equal(index.status, 200);
    assert.deepEqual(await index.json(), names);

    await Promise.all(names.map(async (name) => {
      const reply = await fetch(`${base}/${name}`);
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), samples[name], name);
    }));
    assert.equal((await fetch(`${base}/unknown`)).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});

test('资料记录的主键与列名一致', () => {
  for (const [name, rows] of Object.entries(samples)) {
    assert.ok(rows.length > 0, name);
    const ids = new Set();
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), Object.keys(rows[0]), name);
      assert.equal(typeof row.id, 'string');
      assert.ok(!ids.has(row.id), `${name} ${row.id}`);
      ids.add(row.id);
    }
  }
});

const references = [
  [
    "guardians",
    "beneficiary",
    "",
    "awards",
    "beneficiary"
  ],
  [
    "visit_segments",
    "award",
    "",
    "awards",
    "id"
  ],
  [
    "visit_segments",
    "capacity",
    "",
    "capacity",
    "id"
  ],
  [
    "gate_facts",
    "pass_ref",
    "",
    "visit_segments",
    "pass_ref"
  ],
  [
    "route_notices",
    "segment",
    "",
    "capacity",
    "segment"
  ],
  [
    "sponsor_terms",
    "award",
    "",
    "awards",
    "id"
  ],
  [
    "support_checks",
    "visit_segment",
    "",
    "visit_segments",
    "id"
  ],
  [
    "family_changes",
    "visit",
    "",
    "visit_segments",
    "visit"
  ],
  [
    "family_changes",
    "segment",
    "",
    "visit_segments",
    "id"
  ],
  [
    "family_changes",
    "target",
    "",
    "capacity",
    "id"
  ],
  [
    "family_changes",
    "delegate",
    "",
    "guardians",
    "delegate"
  ]
];

test('来源中用于关联的记录编号可定位', () => {
  for (const [table, field, flag, target, key] of references) {
    const known = new Set(samples[target].map((row) => row[key]));
    for (const row of samples[table]) {
      const cell = row[field];
      const values = flag === '*' ? cell.split(',') : [cell];
      for (const value of values) {
        if (value === null && flag === '?') continue;
        assert.ok(known.has(value), `${table} ${row.id} 的 ${field} 引用无法定位`);
      }
    }
  }
});

test('原始资料可按业务编号和时点交叉核对', () => {
  assert.ok(Date.parse(samples.gate_facts.find((row) => row.id === 'E2').received_at) > Date.parse(samples.route_notices.find((row) => row.id === 'R1').noticed_at));
  const [oldDelegate, activeDelegate, alternate] = samples.family_changes;
  assert.equal(oldDelegate.target, activeDelegate.target);
  assert.notEqual(oldDelegate.delegate, activeDelegate.delegate);
  assert.equal(samples.capacity.find(({ id }) => id === activeDelegate.target).support_units, 1);
  assert.ok(samples.visit_segments.some(({ capacity, visit }) => capacity === activeDelegate.target && visit !== activeDelegate.visit));
  assert.ok(alternate.requested_at > samples.gate_facts.find(({ event }) => event === 'erased').received_at);
});
