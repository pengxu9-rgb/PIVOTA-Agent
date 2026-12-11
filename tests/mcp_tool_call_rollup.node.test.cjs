'use strict';

/*
 * The durable hourly rollup of MCP tools/call completions (src/services/mcpToolCallRollup.js).
 *
 * The backend's staff Rails page reads the row shape as a contract, so the keys are asserted literally. The
 * other failure modes are the aurora rollup's: an instrument that throws breaks the request it measures, one
 * that drops counts on a flush failure under-reports, and one with an unbounded key space grows a jsonb row
 * forever. The store takes an injected `query` and an injected flag, so all of this runs without a database
 * and without touching process.env.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createMcpToolCallRollup, utcHour, callerLabel, callBucketKey, latencyEdge, errorCodeLabel, isEnabled,
  recordMcpToolCall, setActiveMcpToolCallRollup, activeMcpToolCallRollup,
  DEFAULT_NS, OVERFLOW_CALLER, OVERFLOW_AGENT_CALLER, KNOWN_TIER_CALLERS, MAX_CALLERS_PER_HOUR, MAX_AGENT_CALLERS_PER_HOUR, LATENCY_EDGES_MS,
} = require('../src/services/mcpToolCallRollup');

const T = { timeout: 20_000 };
const AT = '2026-12-11T07:30:00.000Z';
const HOUR = '2026-12-11T07';
const on = () => true;

// A database stub by default: with no query the rollup counts nothing (it could never flush).
const noRows = async () => ({ rows: [] });
function rollup(extra = {}) {
  return createMcpToolCallRollup({ now: () => Date.parse(AT), enabled: on, query: noRows, ...extra });
}

function line(extra = {}) {
  return {
    door: 'mcp', tool: 'search_catalog', tier: 'authenticated', status: 200, latency_ms: 120,
    outcome: 'ok', error_code: null, caller_auth_mode: 'api_key', caller_agent_id: 'agent_rollup_a', ...extra,
  };
}

function fakeQuery() {
  const calls = [];
  const fn = async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; };
  fn.calls = calls;
  return fn;
}

test('a call lands under the contract keys: c|tool|door|outcome|error_code|caller and l|tool|edge', T, () => {
  const r = rollup();
  r.record(line());
  r.record(line({ outcome: 'tool_error', error_code: 'UNKNOWN_PRODUCT_ID', tool: 'get_product', latency_ms: 30 }));
  const row = r.snapshot()[HOUR];
  assert.deepEqual(Object.keys(row).sort(), ['buckets', 'first_seen', 'last_seen', 'schema', 'synthetic', 'total']);
  assert.equal(row.schema, 1);
  assert.equal(row.total, 2);
  assert.equal(row.synthetic, 0);
  assert.deepEqual(row.buckets, {
    'c|search_catalog|mcp|ok|-|agent:agent_rollup_a': 1,
    'l|search_catalog|le_200': 1,
    'c|get_product|mcp|tool_error|UNKNOWN_PRODUCT_ID|agent:agent_rollup_a': 1,
    'l|get_product|le_50': 1,
  });
  assert.equal(row.first_seen, AT);
  assert.equal(row.last_seen, AT);
});

test('caller: agent, else oauth client, else tier (cut to 32); "|" is stripped from every component', T, () => {
  assert.equal(callerLabel({ caller_agent_id: 'agent_1', caller_oauth_client_id: 'mcpc_1', tier: 'authenticated' }), 'agent:agent_1');
  assert.equal(callerLabel({ caller_oauth_client_id: 'mcpc_1', tier: 'authenticated' }), 'oauth:mcpc_1');
  assert.equal(callerLabel({ tier: 'public' }), 'tier:public');
  assert.equal(callerLabel({ tier: 't'.repeat(100) }), `tier:${'t'.repeat(32)}`);
  assert.equal(callerLabel({}), 'tier:unknown');
  assert.equal(callerLabel({ caller_agent_id: 'a|b|c' }), 'agent:abc');
  assert.equal(callerLabel({ caller_oauth_client_id: 'x|y' }), 'oauth:xy');
  assert.equal(callerLabel({ caller_agent_id: '|', tier: 'p|ub' }), 'tier:pub', 'an id that is only "|" is absent');

  const key = callBucketKey({ tool: 'se|arch', door: 'mcp', outcome: 'ok', errorCode: null, caller: 'agent:x' });
  assert.equal(key, 'c|search|mcp|ok|-|agent:x');
  assert.equal(key.split('|').length, 6);
});

test('sanitising: door and outcome from fixed sets, error_code by pattern, tool cut to 64', T, () => {
  const r = rollup();
  r.record(line({ door: 'invented_door', outcome: 'weird', error_code: 'lower_case', tool: 'x'.repeat(100), caller_agent_id: 'a' }));
  r.record(line({ door: 'ucp_mcp', outcome: 'shed', error_code: 'A'.repeat(49), tool: 'get_offers', caller_agent_id: 'a' }));
  r.record(line({ door: 'public_mcp', outcome: 'refused', error_code: 'HTTP_429', tool: 'search_catalog', caller_agent_id: 'a' }));
  const keys = Object.keys(r.snapshot()[HOUR].buckets).filter((k) => k.startsWith('c|'));
  assert.deepEqual(keys.sort(), [
    `c|${'x'.repeat(64)}|other|unknown|OTHER|agent:a`,
    'c|get_offers|ucp_mcp|shed|OTHER|agent:a',
    'c|search_catalog|public_mcp|refused|HTTP_429|agent:a',
  ].sort());

  for (const door of ['public_mcp', 'commerce_mcp', 'host_commerce_mcp', 'mcp', 'ucp_mcp']) {
    assert.ok(callBucketKey({ tool: 't', door, outcome: 'ok', caller: 'tier:x' }).includes(`|${door}|`));
  }
  for (const outcome of ['ok', 'tool_error', 'rpc_error', 'internal_error', 'refused', 'shed', 'unknown']) {
    assert.ok(callBucketKey({ tool: 't', door: 'mcp', outcome, caller: 'tier:x' }).includes(`|${outcome}|`));
  }
  assert.equal(errorCodeLabel(null), '-');
  assert.equal(errorCodeLabel(undefined), '-');
  assert.equal(errorCodeLabel('JSONRPC_M32601'), 'JSONRPC_M32601');
  assert.equal(errorCodeLabel('A'.repeat(48)), 'A'.repeat(48));
  assert.equal(errorCodeLabel('A'.repeat(49)), 'OTHER');
  assert.equal(errorCodeLabel('BAD|CODE'), 'OTHER');
  assert.equal(errorCodeLabel(42), 'OTHER');
});

test('latency edges: exact boundaries, and past the last edge is inf', T, () => {
  assert.deepEqual([...LATENCY_EDGES_MS], [25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600]);
  assert.equal(latencyEdge(0), 'le_25');
  assert.equal(latencyEdge(25), 'le_25');
  assert.equal(latencyEdge(26), 'le_50');
  assert.equal(latencyEdge(50), 'le_50');
  assert.equal(latencyEdge(25600), 'le_25600');
  assert.equal(latencyEdge(25601), 'inf');
  assert.equal(latencyEdge(30000), 'inf');
  assert.equal(latencyEdge(undefined), null);
  assert.equal(latencyEdge('abc'), null);

  const r = rollup();
  r.record(line({ latency_ms: 25 }));
  r.record(line({ latency_ms: 26 }));
  r.record(line({ latency_ms: 30000 }));
  r.record(line({ latency_ms: undefined }));
  const b = r.snapshot()[HOUR].buckets;
  assert.equal(b['l|search_catalog|le_25'], 1);
  assert.equal(b['l|search_catalog|le_50'], 1);
  assert.equal(b['l|search_catalog|inf'], 1);
  assert.equal(b['c|search_catalog|mcp|ok|-|agent:agent_rollup_a'], 4, 'a call with no latency is still counted');
});

test('synthetic calls count only in `synthetic` and add nothing to buckets', T, () => {
  const r = rollup();
  r.record(line({ synthetic: true }));
  r.record(line({ synthetic: true, outcome: 'tool_error', error_code: 'X' }));
  r.record(line({ synthetic_classified: true })); // observe mode is not synthetic: it is counted as a call
  const row = r.snapshot()[HOUR];
  assert.equal(row.synthetic, 2);
  assert.equal(row.total, 1);
  assert.deepEqual(row.buckets, {
    'c|search_catalog|mcp|ok|-|agent:agent_rollup_a': 1,
    'l|search_catalog|le_200': 1,
  });
});

test('the caller cap: after 200 distinct callers in an hour, new ones count as "overflow", and flush does not reset it', T, async () => {
  assert.equal(MAX_CALLERS_PER_HOUR, 200);
  const q = fakeQuery();
  const r = rollup({ query: q });
  for (let i = 0; i < 150; i += 1) r.record(line({ caller_agent_id: null, caller_oauth_client_id: `mcpc_${i}` }));
  await r.flush(); // the in-memory buckets are cleared; the distinct-caller set must not be
  for (let i = 150; i < 260; i += 1) r.record(line({ caller_agent_id: null, caller_oauth_client_id: `mcpc_${i}` }));
  // A caller admitted before the cap keeps its own key.
  r.record(line({ caller_agent_id: null, caller_oauth_client_id: 'mcpc_3' }));

  const row = r.snapshot()[HOUR];
  assert.equal(row.total, 111, 'every call is counted, capped or not');
  const callers = Object.keys(row.buckets).filter((k) => k.startsWith('c|')).map((k) => k.split('|')[5]);
  assert.equal(callers.filter((c) => c !== OVERFLOW_CALLER).length, 51, '50 more admitted (150..199) + mcpc_3');
  assert.equal(row.buckets[`c|search_catalog|mcp|ok|-|${OVERFLOW_CALLER}`], 60, 'callers 200..259 overflow');
  assert.equal(row.buckets['c|search_catalog|mcp|ok|-|oauth:mcpc_3'], 1);
  assert.equal(row.buckets['c|search_catalog|mcp|ok|-|oauth:mcpc_250'], undefined);

  // A new hour admits new callers again (one hour = one row).
  const r2Time = { t: Date.parse(AT) };
  const r2 = rollup({ now: () => r2Time.t, maxAgentCallers: 2 });
  r2.record(line({ caller_agent_id: 'a1' }));
  r2.record(line({ caller_agent_id: 'a2' }));
  r2.record(line({ caller_agent_id: 'a3' }));
  r2Time.t = Date.parse('2026-12-11T08:00:00.000Z');
  r2.record(line({ caller_agent_id: 'a3' }));
  const snap = r2.snapshot();
  assert.ok(snap[HOUR].buckets[`c|search_catalog|mcp|ok|-|${OVERFLOW_AGENT_CALLER}`]);
  assert.equal(snap['2026-12-11T08'].buckets['c|search_catalog|mcp|ok|-|agent:a3'], 1);
});

test('the hour key is the UTC hour, and a day boundary splits rows', T, async () => {
  assert.equal(utcHour(Date.parse('2026-12-11T07:59:59.999Z')), '2026-12-11T07');
  assert.equal(utcHour(Date.parse('2026-12-31T23:59:59.999Z')), '2026-12-31T23');
  assert.equal(utcHour(Date.parse('2027-01-01T00:00:00.000Z')), '2027-01-01T00');
  assert.equal(utcHour(Date.parse('2026-12-11T01:30:00.000+05:00')), '2026-12-10T20');

  const seen = [];
  let t = Date.parse('2026-12-31T23:59:59.500Z');
  const r = rollup({ now: () => t, query: async (sql, p) => { if (/INSERT/.test(sql)) seen.push(p[1]); return { rows: [] }; } });
  r.record(line());
  t = Date.parse('2027-01-01T00:00:00.100Z');
  r.record(line());
  await r.flush();
  assert.deepEqual(seen.sort(), ['2026-12-31T23', '2027-01-01T00']);
});

test('flag off: record is a no-op, flush and start touch nothing', T, async () => {
  const q = fakeQuery();
  const r = createMcpToolCallRollup({ now: () => Date.parse(AT), enabled: () => false, query: q });
  r.record(line());
  assert.deepEqual(r.snapshot(), {});
  await r.flush();
  const realSet = global.setInterval;
  let made = 0;
  global.setInterval = (...a) => { made += 1; return realSet(...a); };
  try { r.start(10); } finally { global.setInterval = realSet; }
  assert.equal(made, 0, 'no flush timer with the flag off');
  assert.equal(q.calls.length, 0, 'the database is never touched with the flag off');
});

test('the default flag is exactly MCP_TOOL_CALL_ROLLUP_ENABLED=true', T, () => {
  assert.equal(isEnabled({}), false);
  for (const v of ['1', 'TRUE', 'True', 'yes', 'on', ' true', 'true ']) assert.equal(isEnabled({ MCP_TOOL_CALL_ROLLUP_ENABLED: v }), false, v);
  assert.equal(isEnabled({ MCP_TOOL_CALL_ROLLUP_ENABLED: 'true' }), true);

  // With no injected flag the module reads process.env per call.
  const saved = process.env.MCP_TOOL_CALL_ROLLUP_ENABLED;
  try {
    delete process.env.MCP_TOOL_CALL_ROLLUP_ENABLED;
    const r = createMcpToolCallRollup({ now: () => Date.parse(AT), query: noRows });
    r.record(line());
    assert.deepEqual(r.snapshot(), {});
    process.env.MCP_TOOL_CALL_ROLLUP_ENABLED = 'true';
    r.record(line());
    assert.equal(r.snapshot()[HOUR].total, 1);
  } finally {
    if (saved === undefined) delete process.env.MCP_TOOL_CALL_ROLLUP_ENABLED;
    else process.env.MCP_TOOL_CALL_ROLLUP_ENABLED = saved;
  }
});

test('flush writes a server-side merge for the hour, then is a no-op until new counts', T, async () => {
  const q = fakeQuery();
  const r = rollup({ query: q });
  r.record(line());
  r.record(line({ synthetic: true }));
  await r.flush();
  const inserts = q.calls.filter((c) => /INSERT INTO commerce_kv/.test(c.sql));
  assert.equal(inserts.length, 1);
  const { sql, params } = inserts[0];
  assert.match(sql, /ON CONFLICT \(ns, k\) DO UPDATE/);
  assert.match(sql, /jsonb_each_text/);
  assert.match(sql, /'synthetic'/);
  assert.match(sql, /'schema',\s+1/);
  assert.equal(params[0], DEFAULT_NS);
  assert.equal(params[0], 'mcp_tool_call_rollup');
  assert.equal(params[1], HOUR);
  assert.deepEqual(JSON.parse(params[2]), {
    schema: 1, total: 1, synthetic: 1,
    buckets: { 'c|search_catalog|mcp|ok|-|agent:agent_rollup_a': 1, 'l|search_catalog|le_200': 1 },
    first_seen: AT, last_seen: AT,
  });
  await r.flush();
  assert.equal(q.calls.filter((c) => /INSERT/.test(c.sql)).length, 1, 'no double count');
});

test('a failed flush puts the delta back, and the next flush carries old and new counts together', T, async () => {
  let fail = true;
  const writes = [];
  const warns = [];
  const r = rollup({
    query: async (sql, p) => {
      if (!/INSERT/.test(sql)) return { rows: [] };
      if (fail) throw new Error('connection reset');
      writes.push(JSON.parse(p[2]));
      return { rows: [] };
    },
    logger: { warn: (o, m) => warns.push([o, m]), info() {} },
  });
  r.record(line());
  r.record(line({ synthetic: true }));
  await r.flush();
  const kept = r.snapshot()[HOUR];
  assert.equal(kept.total, 1, 'counts restored after a failed flush');
  assert.equal(kept.synthetic, 1);
  assert.equal(kept.buckets['c|search_catalog|mcp|ok|-|agent:agent_rollup_a'], 1);
  assert.equal(warns.length, 1);
  assert.equal(warns[0][1], 'mcp tool call rollup flush failed');

  r.record(line());
  fail = false;
  await r.flush();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].total, 2);
  assert.equal(writes[0].synthetic, 1);
  assert.equal(writes[0].buckets['c|search_catalog|mcp|ok|-|agent:agent_rollup_a'], 2);
  assert.equal(writes[0].buckets['l|search_catalog|le_200'], 2);
  assert.deepEqual(r.snapshot(), {});
});

test('flush-failure warns are throttled: the first three, then every 40th', T, async () => {
  const warns = [];
  const r = rollup({
    query: async (sql) => { if (/INSERT/.test(sql)) throw new Error('down'); return { rows: [] }; },
    logger: { warn: (o, m) => { if (m === 'mcp tool call rollup flush failed') warns.push(o.consecutive_failures); }, info() {} },
  });
  for (let i = 0; i < 80; i += 1) { r.record(line()); await r.flush(); }
  assert.deepEqual(warns, [1, 2, 3, 40, 80]);
  assert.equal(r.snapshot()[HOUR].total, 80, 'nothing dropped across 80 failed flushes');
});

test('prune: at most once per UTC hour, only this ns, cutoff 40 days back; a failure is swallowed', T, async () => {
  let t = Date.parse(AT);
  const deletes = [];
  let failPrune = true;
  const warns = [];
  const r = rollup({
    now: () => t,
    query: async (sql, p) => {
      if (/DELETE/.test(sql)) { deletes.push({ sql, p }); if (failPrune) throw new Error('nope'); }
      return { rows: [] };
    },
    logger: { warn: (o, m) => warns.push(m), info() {} },
  });
  await r.flush();
  await r.flush();
  assert.equal(deletes.length, 1, 'once per hour, failed or not');
  assert.match(deletes[0].sql, /DELETE FROM commerce_kv WHERE ns = \$1 AND k COLLATE "C" < \$2/);
  assert.deepEqual(deletes[0].p, ['mcp_tool_call_rollup', '2026-11-01T07']);
  assert.deepEqual(warns, ['mcp tool call rollup prune failed']);

  failPrune = false;
  t = Date.parse('2026-12-11T08:00:01.000Z');
  await r.flush();
  assert.equal(deletes.length, 2);
  assert.deepEqual(deletes[1].p, ['mcp_tool_call_rollup', '2026-11-01T08']);
});

test('record NEVER throws, whatever it is handed', T, () => {
  const r = rollup();
  const hostile = [
    undefined, null, 0, 'x', [], {},
    { door: {}, tool: [], outcome: Symbol('o'), error_code: {}, caller_agent_id: 5, tier: null, latency_ms: {} },
    { tool: 'a'.repeat(100_000), caller_oauth_client_id: 'b'.repeat(100_000), latency_ms: -5 },
    { get door() { throw new Error('boom'); } },
    { tool: { toString() { throw new Error('boom'); } } },
  ];
  for (const h of hostile) assert.doesNotThrow(() => r.record(h));
  const brokenClock = createMcpToolCallRollup({ now: () => { throw new Error('clock'); }, enabled: on });
  assert.doesNotThrow(() => brokenClock.record(line()));
  const brokenFlag = createMcpToolCallRollup({ enabled: () => { throw new Error('flag'); } });
  assert.doesNotThrow(() => brokenFlag.record(line()));

  // The module-level holder the server wires: unset is a no-op, a throwing rollup is swallowed.
  const before = activeMcpToolCallRollup();
  try {
    setActiveMcpToolCallRollup(null);
    assert.doesNotThrow(() => recordMcpToolCall(line()));
    setActiveMcpToolCallRollup({ record() { throw new Error('boom'); } });
    assert.doesNotThrow(() => recordMcpToolCall(line()));
    const live = rollup();
    setActiveMcpToolCallRollup(live);
    recordMcpToolCall(line());
    assert.equal(live.snapshot()[HOUR].total, 1);
  } finally {
    setActiveMcpToolCallRollup(before);
  }
});

test('the flush timer is unref\'d and stop() clears it', T, () => {
  const handles = [];
  const realSet = global.setInterval;
  global.setInterval = (...a) => { const h = realSet(...a); handles.push(h); return h; };
  try {
    const noDb = rollup({ query: undefined });
    noDb.start(50);
    assert.equal(handles.length, 0, 'no timer without a database');
    const r = rollup({ query: fakeQuery() });
    r.start(50);
    r.start(50);
    assert.equal(handles.length, 1, 'start() creates exactly one interval');
    assert.equal(handles[0].hasRef(), false);
    r.stop();
    assert.equal(handles[0]._destroyed, true);
  } finally {
    global.setInterval = realSet;
    for (const h of handles) clearInterval(h);
  }
});


test('throwaway OAuth clients fill only their own cap: a verified agent keeps its key, and agents have their own cap', T, () => {
  assert.equal(MAX_AGENT_CALLERS_PER_HOUR, 1000);
  const r = rollup();
  for (let i = 0; i < 500; i += 1) r.record(line({ caller_agent_id: null, caller_oauth_client_id: `mcpc_dyn_${i}` }));
  for (let i = 0; i < 36; i += 1) r.record(line({ caller_agent_id: 'agent_verified_a' }));
  const row = r.snapshot()[HOUR];
  assert.equal(row.buckets['c|search_catalog|mcp|ok|-|agent:agent_verified_a'], 36, 'all 36 under its own key');
  assert.equal(row.buckets[`c|search_catalog|mcp|ok|-|${OVERFLOW_CALLER}`], 300);
  assert.equal(row.buckets[`c|search_catalog|mcp|ok|-|${OVERFLOW_AGENT_CALLER}`], undefined);

  const small = rollup({ maxCallers: 1, maxAgentCallers: 1 });
  small.record(line({ caller_agent_id: 'a1' }));
  small.record(line({ caller_agent_id: 'a2' }));
  small.record(line({ caller_agent_id: null, caller_oauth_client_id: 'c1' }));
  small.record(line({ caller_agent_id: null, caller_oauth_client_id: 'c2' }));
  small.record(line({ caller_agent_id: null, caller_oauth_client_id: null, tier: 'anonymous' }));
  const b = small.snapshot()[HOUR].buckets;
  assert.equal(b['c|search_catalog|mcp|ok|-|agent:a1'], 1);
  assert.equal(b[`c|search_catalog|mcp|ok|-|${OVERFLOW_AGENT_CALLER}`], 1, 'a2 over the agent cap');
  assert.equal(b['c|search_catalog|mcp|ok|-|oauth:c1'], 1);
  assert.equal(b[`c|search_catalog|mcp|ok|-|${OVERFLOW_CALLER}`], 2, 'c2 and the tier caller over the other cap');
});

test('no database: record counts nothing, so no hour state builds up that could never be flushed', T, () => {
  const r = rollup({ query: undefined });
  for (let i = 0; i < 50; i += 1) r.record(line({ caller_agent_id: `a${i}` }));
  assert.deepEqual(r.snapshot(), {});
});

test('a timer tick skips while the last flush is still running, and the counts go with the next one', T, async () => {
  let release;
  const inserts = [];
  const q = async (sql, p) => {
    if (/INSERT/.test(sql)) {
      inserts.push(JSON.parse(p[2]).total);
      if (inserts.length === 1) await new Promise((res) => { release = res; });
    }
    return { rows: [] };
  };
  const r = rollup({ query: q });
  r.record(line());
  const first = r.tick();
  await new Promise((res) => setImmediate(res));
  r.record(line());
  const second = r.tick();
  assert.equal(second, first, 'the running flush is returned, no second one started');
  assert.equal(inserts.length, 1);
  release();
  await first;
  await r.tick();
  assert.deepEqual(inserts, [1, 1], 'the call recorded meanwhile went with the next flush');
});

test('no-key callers keep their tier key after an OAuth burst fills the cap; an unexpected tier still counts against it', T, () => {
  const { mcpCallerTier } = require('../src/observability/mcpToolCallOutcome');
  // Every tier the producer can return is a known one.
  const produced = new Set([
    mcpCallerTier({}, 'public_mcp'),
    mcpCallerTier({}, 'mcp'),
    mcpCallerTier({ invokeAuth: { introspect_auth_source: 'configured_service_key' } }, 'mcp'),
    mcpCallerTier({ invokeAuth: {} }, 'mcp'),
    mcpCallerTier({ get invokeAuth() { throw new Error('x'); } }, 'mcp'),
  ]);
  for (const t of produced) assert.ok(KNOWN_TIER_CALLERS.has(`tier:${t}`), t);
  assert.equal(KNOWN_TIER_CALLERS.size, 5);

  const r = rollup({ maxCallers: 2 });
  for (let i = 0; i < 10; i += 1) r.record(line({ caller_agent_id: null, caller_oauth_client_id: `mcpc_burst_${i}` }));
  r.record(line({ caller_agent_id: null, tier: 'unauthenticated' }));
  r.record(line({ caller_agent_id: null, tier: 'public' }));
  r.record(line({ caller_agent_id: null, tier: 'made_up_tier' }));
  const b = r.snapshot()[HOUR].buckets;
  assert.equal(b['c|search_catalog|mcp|ok|-|tier:unauthenticated'], 1);
  assert.equal(b['c|search_catalog|mcp|ok|-|tier:public'], 1);
  assert.equal(b['c|search_catalog|mcp|ok|-|tier:made_up_tier'], undefined, 'not a known tier: capped');
  assert.equal(b[`c|search_catalog|mcp|ok|-|${OVERFLOW_CALLER}`], 9, '8 OAuth clients past the cap + the made-up tier');
});
