'use strict';

// The MCP tool-call rollup's merge and prune SQL (src/services/mcpToolCallRollup.js) on a REAL PostgreSQL.
// The unit tests run the rollup over a fake query; only this file runs the statements themselves. The
// backend's staff Rails page reads these rows, so the merged row must equal the sum of every instance's
// deltas, also when instances flush the same hour at the same moment, and the prune must remove only this
// namespace's old hours.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const { createMcpToolCallRollup } = require('../../src/services/mcpToolCallRollup');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const MIGRATION = path.join(__dirname, '..', '..', 'src', 'db', 'migrations', '052_commerce_kv.sql');
const NS = 'mcp_tool_call_rollup';
const INSTANCES = 6;
const CALLS_PER_INSTANCE = 40;

function line(i, extra = {}) {
  return {
    door: 'mcp', tool: i % 2 ? 'search_catalog' : 'get_offers', tier: 'authenticated',
    latency_ms: (i * 37) % 1000, outcome: i % 5 ? 'ok' : 'tool_error', error_code: i % 5 ? null : 'UNKNOWN_PRODUCT_ID',
    caller_agent_id: `agent_pg_${i % 3}`, ...extra,
  };
}

test('MCP tool-call rollup SQL on PostgreSQL', { skip: url ? false : 'CANONICAL_MAINLINE_TEST_DATABASE_URL is unset' }, async (t) => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) {
    throw new Error('MCP tool-call rollup Postgres tests require a local database');
  }
  const schema = `mcp_rollup_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pools = Array.from({ length: INSTANCES }, () => new Pool({
    connectionString: url, max: 2, options: `-c search_path=${schema}`,
  }));
  t.after(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await pools[0].query(fs.readFileSync(MIGRATION, 'utf8'));
  const row = async (k) => (await pools[0].query('SELECT v FROM commerce_kv WHERE ns = $1 AND k = $2', [NS, k])).rows[0]?.v;

  function instance(i, nowMs) {
    const clock = { t: nowMs };
    const r = createMcpToolCallRollup({
      now: () => clock.t,
      enabled: () => true,
      query: (sql, params) => pools[i].query(sql, params),
    });
    return { r, clock };
  }

  await t.test('concurrent flushes of the same hour from every instance sum exactly', async () => {
    const at = Date.parse('2026-12-11T07:10:00.000Z');
    const expected = { total: 0, synthetic: 0, buckets: {} };
    // What each instance holds before it flushes is what the row must gain.
    const expectPending = (r) => {
      const snap = r.snapshot()['2026-12-11T07'];
      expected.total += snap.total;
      expected.synthetic += snap.synthetic;
      for (const [k, v] of Object.entries(snap.buckets)) expected.buckets[k] = (expected.buckets[k] || 0) + v;
    };
    const insts = Array.from({ length: INSTANCES }, (_, i) => instance(i, at + i * 1000));
    for (const [i, { r }] of insts.entries()) {
      for (let j = 0; j < CALLS_PER_INSTANCE; j += 1) r.record(line(i + j, j % 10 === 0 ? { synthetic: true } : {}));
      expectPending(r);
    }
    // All instances flush at once, racing on one row (the first round races on its INSERT), then again on
    // fresh counts (racing on the UPDATE).
    await Promise.all(insts.map(({ r }) => r.flush()));
    for (const [i, { r }] of insts.entries()) {
      r.record(line(i, { tool: 'get_product' }));
      expectPending(r);
    }
    await Promise.all(insts.map(({ r }) => r.flush()));

    const v = await row('2026-12-11T07');
    assert.equal(v.schema, 1);
    assert.equal(v.total, expected.total);
    assert.equal(v.synthetic, expected.synthetic);
    assert.deepEqual(v.buckets, expected.buckets);
    assert.equal(v.first_seen, '2026-12-11T07:10:00.000Z', 'the earliest instance\'s first_seen');
    assert.equal(v.last_seen, `2026-12-11T07:10:0${INSTANCES - 1}.000Z`, 'the latest instance\'s last_seen');
    const sumC = Object.entries(v.buckets).filter(([k]) => k.startsWith('c|')).reduce((a, [, n]) => a + n, 0);
    assert.equal(sumC, v.total, 'every non-synthetic call is in exactly one c| bucket');
    for (const pending of insts.map(({ r }) => r.snapshot())) assert.deepEqual(pending, {});
  });

  await t.test('a second hour is its own row; a repeat flush with nothing new changes nothing', async () => {
    const { r } = instance(0, Date.parse('2026-12-11T08:00:00.000Z'));
    r.record(line(1));
    await r.flush();
    const before = await row('2026-12-11T07');
    await r.flush();
    assert.deepEqual(await row('2026-12-11T07'), before);
    const v8 = await row('2026-12-11T08');
    assert.equal(v8.total, 1);
    assert.equal(v8.synthetic, 0);
  });

  await t.test('prune deletes only this namespace\'s hours older than 40 days', async () => {
    const now = Date.parse('2026-12-11T09:05:00.000Z');
    await pools[0].query(
      `INSERT INTO commerce_kv (ns, k, v) VALUES
         ($1, '2026-10-01T00', '{}'), ($1, '2026-11-01T08', '{}'), ($1, '2026-11-01T09', '{}'),
         ('another_ns', '2026-10-01T00', '{}')`,
      [NS],
    );
    const { r } = instance(1, now);
    await r.flush(); // nothing pending: the prune still runs (once this hour)
    const keys = (await pools[0].query('SELECT ns, k FROM commerce_kv ORDER BY ns, k')).rows.map((x) => `${x.ns}/${x.k}`);
    assert.deepEqual(keys, [
      'another_ns/2026-10-01T00',
      `${NS}/2026-11-01T09`,
      `${NS}/2026-12-11T07`,
      `${NS}/2026-12-11T08`,
    ]);
  });
});
