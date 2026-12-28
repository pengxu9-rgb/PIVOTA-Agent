'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const {
  createUrlPilotReservations,
  readReadLeaseTtlSeconds,
  MIN_READ_LEASE_TTL_SECONDS,
  MAX_READ_LEASE_TTL_SECONDS,
} = require('../src/guardrails/urlPilotReservations');
const { acquire, classifyOperationKind } = require('../src/services/urlPilotDispatch');

const input = { agent: 'agent_url_o_0123456789abcdef', rpm: 10, concurrency: 2 };
const agentKey = createHash('sha256').update('gateway-url-pilot-v1:').update(input.agent).digest();
const denied = { allowed: false, reason: 'unavailable', retryAfterSec: 5 };

function fixture({ env = {}, respond, logFailure = false } = {}) {
  const calls = [];
  const events = [];
  const db = {
    peekPool: () => null,
    async queryWithBudget(sql, args, options) {
      calls.push({ sql, args, options });
      if (respond) return respond(sql, args, options);
      const [action, receipt] = args;
      if (action === 'reserve') return { rows: [{ decision: 'admitted', receipt, expired_ids: [] }] };
      if (action === 'release' || action === 'operator_release') return { rows: [{ decision: 'released', receipt, expired_ids: [] }] };
      if (action === 'sweep_read_expired') return { rows: [{ decision: 'none', receipt, expired_ids: [] }] };
      return { rows: [] };
    },
  };
  const log = {
    warn(event) {
      events.push(event);
      if (logFailure) throw new Error('unavailable logger');
    },
  };
  return { ...createUrlPilotReservations({ db, log, env }), db, calls, events };
}

test('classifies only read_storefront_product and prepare_purchase as read_only, fail-closing everything else', () => {
  assert.equal(classifyOperationKind('read_storefront_product'), 'read_only');
  assert.equal(classifyOperationKind('prepare_purchase'), 'read_only');
  assert.equal(classifyOperationKind('start_purchase'), 'write');
  for (const name of [undefined, null, '', 'get_order', 'other_tool', 'READ_STOREFRONT_PRODUCT']) {
    assert.equal(classifyOperationKind(name), 'unknown');
  }
});

test('read lease TTL env parsing is default-off and strictly bounded above 2x 300s gateway timeout', () => {
  assert.equal(MIN_READ_LEASE_TTL_SECONDS, 600);
  assert.equal(MAX_READ_LEASE_TTL_SECONDS, 86400);
  assert.deepEqual(readReadLeaseTtlSeconds({}), { ok: true, seconds: null });
  assert.deepEqual(readReadLeaseTtlSeconds({ MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '' }), { ok: true, seconds: null });
  for (const raw of ['600', '900', '3600', '86400']) {
    assert.deepEqual(readReadLeaseTtlSeconds({ MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: raw }), { ok: true, seconds: Number(raw) });
  }
  for (const bad of [' ', '0', '-1', '59', '300', '599', '86401', '0600', ' 600', '600 ', '600.0', '1e3', 'true', 600, null]) {
    assert.deepEqual(readReadLeaseTtlSeconds({ MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: bad }), { ok: false, seconds: null }, String(bad));
  }
});

test('default mode stays on v1 even when operationKind is supplied', async () => {
  const { reserve, calls, events } = fixture({ env: {} });
  const slot = await reserve({ ...input, operationKind: 'read_only' });
  assert.equal(slot.allowed, true);
  assert.equal(await slot.release(), true);
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /^CALL public\.gateway_url_pilot_reserve_v1\(/);
  assert.match(calls[1].sql, /^CALL public\.gateway_url_pilot_reserve_v1\(/);
  assert.equal(calls[0].args.length, 5);
  assert.deepEqual(events, []);
});

test('invalid read lease TTL or invalid operationKind fails closed without touching PostgreSQL', async () => {
  const badTtl = fixture({ env: { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '300' } });
  assert.deepEqual(await badTtl.reserve({ ...input, operationKind: 'read_only' }), denied);
  assert.equal(badTtl.calls.length, 0);
  assert.equal(badTtl.events[0].stage, 'invalid_read_ttl');

  const badKind = fixture({ env: { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '600' } });
  for (const kind of [null, '', 'delete', 'READ_ONLY', 1, true]) {
    assert.deepEqual(await badKind.reserve({ ...input, operationKind: kind }), denied);
  }
  assert.equal(badKind.calls.length, 0);
  assert.equal(badKind.events[0].stage, 'invalid_operation_kind');
});

test('opt-in TTL uses v2, logs expired read-only reservations privately, and pins release to v2 across env toggles', async () => {
  const expiredA = randomUUID();
  const expiredB = randomUUID();
  const env = { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '900' };
  const { reserve, calls, events } = fixture({
    env,
    logFailure: true,
    respond: (_sql, args) => {
      if (args[0] === 'reserve') {
        return { rows: [{ decision: 'admitted', receipt: args[1], expired_ids: [expiredA, 'not-a-uuid', expiredB] }] };
      }
      return { rows: [{ decision: 'released', receipt: args[1], expired_ids: [] }] };
    },
  });
  const readSlot = await reserve({ ...input, operationKind: 'read_only' });
  assert.equal(readSlot.allowed, true);
  assert.match(calls[0].sql, /^CALL public\.gateway_url_pilot_reserve_v2\(/);
  assert.equal(calls[0].args[5], 'read_only');
  assert.equal(calls[0].args[6], 900);
  assert.equal(calls[0].options.timeoutMs, 500);
  assert.ok(!calls[0].options.stopOnServer);
  assert.deepEqual(events, [
    { event: 'url_pilot_reservation_expired', reason: 'read_ttl_expired', operation_kind: 'read_only', ttl_seconds: 900, reservation_id: expiredA },
    { event: 'url_pilot_reservation_expired', reason: 'read_ttl_expired', operation_kind: 'read_only', ttl_seconds: 900, reservation_id: expiredB },
  ]);
  assert.equal(JSON.stringify(events).includes(input.agent), false);

  // Even if the env switch is cleared mid-request, release matches v2.
  env.MCP_URL_PILOT_READ_LEASE_TTL_SECONDS = '';
  assert.equal(await readSlot.release(), true);
  assert.match(calls[1].sql, /^CALL public\.gateway_url_pilot_reserve_v2\(/);
  assert.deepEqual(calls[1].args.slice(5), [null, null]);

  // Write and omitted operationKind are preserved as write / unknown.
  env.MCP_URL_PILOT_READ_LEASE_TTL_SECONDS = '600';
  const writeSlot = await reserve({ ...input, operationKind: 'write' });
  const defaultSlot = await reserve(input);
  assert.equal(writeSlot.allowed && defaultSlot.allowed, true);
  assert.equal(calls[2].args[5], 'write');
  assert.equal(calls[3].args[5], 'unknown');
});

test('limits_changed never emits expired events even if mocked response includes expired_ids', async () => {
  const { reserve, events } = fixture({
    env: { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '600' },
    respond: (_sql, args) => ({ rows: [{ decision: 'limits_changed', receipt: args[1], expired_ids: [randomUUID()] }] }),
  });
  assert.deepEqual(await reserve({ ...input, operationKind: 'read_only' }), denied);
  assert.deepEqual(events, [{ event: 'url_pilot_reservation_fault', stage: 'limits_changed', reservation_id: events[0].reservation_id }]);
});

test('concurrency and rate refusals still emit expired read-only audit events when v2 swept rows', async () => {
  const expired = randomUUID();
  const { reserve, events } = fixture({
    env: { MCP_URL_PILOT_READ_LEASE_TTL_SECONDS: '600' },
    respond: (_sql, args) => ({ rows: [{ decision: 'concurrency', receipt: args[1], expired_ids: [expired] }] }),
  });
  assert.deepEqual(await reserve({ ...input, operationKind: 'write' }), { allowed: false, reason: 'concurrency', retryAfterSec: 2 });
  assert.deepEqual(events, [
    { event: 'url_pilot_reservation_expired', reason: 'read_ttl_expired', operation_kind: 'read_only', ttl_seconds: 600, reservation_id: expired },
  ]);
});

test('inspectStale, sweepReadExpired and operatorRelease validate bounds, evidence and audit logs', async () => {
  const expired = randomUUID();
  const targetId = randomUUID();
  const { inspectStale, sweepReadExpired, operatorRelease, calls, events } = fixture({
    respond: (_sql, args) => {
      if (args.length === 2) return { rows: [{ reservation_id: targetId, operation_kind: 'write' }] };
      if (args[0] === 'sweep_read_expired') return { rows: [{ decision: 'swept', receipt: args[1], expired_ids: [expired] }] };
      return { rows: [{ decision: 'released', receipt: args[1], expired_ids: [] }] };
    },
  });

  // Invalid bounds/inputs do not hit the database.
  assert.deepEqual(await inspectStale({ staleAfterSeconds: 599 }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await inspectStale({ staleAfterSeconds: 86401 }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await inspectStale({ limit: 0 }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await inspectStale({ limit: 501 }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await sweepReadExpired({ agentKey: Buffer.alloc(31), staleAfterSeconds: 600 }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await sweepReadExpired({ agentKey: agentKey.toString('hex').toUpperCase(), staleAfterSeconds: 600 }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await sweepReadExpired({ agentKey, staleAfterSeconds: 300 }), { ok: false, reason: 'invalid_input' });
  for (const badEvidence of [undefined, false, 'true', 1]) {
    assert.deepEqual(await operatorRelease({
      reservationId: targetId, agentKey, rpm: 10, concurrency: 2, evidenceConfirmed: badEvidence,
    }), { ok: false, reason: 'invalid_input' });
  }
  assert.deepEqual(await operatorRelease({
    reservationId: 'bad-id', agentKey, rpm: 10, concurrency: 2, evidenceConfirmed: true,
  }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await operatorRelease({
    reservationId: targetId, agentKey, rpm: 601, concurrency: 2, evidenceConfirmed: true,
  }), { ok: false, reason: 'invalid_input' });
  assert.deepEqual(await operatorRelease({
    reservationId: targetId, agentKey, rpm: 10, concurrency: 21, evidenceConfirmed: true,
  }), { ok: false, reason: 'invalid_input' });
  assert.equal(calls.length, 0);

  const inspected = await inspectStale({ staleAfterSeconds: 600, limit: 25 });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.rows.length, 1);
  assert.deepEqual(calls[0].args, [600, 25]);
  assert.equal(calls[0].options.timeoutMs, 5000);

  const swept = await sweepReadExpired({ agentKey: agentKey.toString('hex'), staleAfterSeconds: 1200 });
  assert.equal(swept.ok, true);
  assert.equal(swept.decision, 'swept');
  assert.deepEqual(swept.expiredIds, [expired]);
  assert.deepEqual(calls[1].args.slice(2), [agentKey, null, null, null, 1200]);

  const recovered = await operatorRelease({
    reservationId: targetId, agentKey, rpm: 10, concurrency: 2, evidenceConfirmed: true,
  });
  assert.deepEqual(recovered, { ok: true, decision: 'released', receipt: targetId });
  assert.deepEqual(calls[2].args, ['operator_release', targetId, agentKey, 10, 2, null, null]);
  assert.deepEqual(events, [
    { event: 'url_pilot_reservation_expired', reason: 'read_ttl_expired', operation_kind: 'read_only', ttl_seconds: 1200, reservation_id: expired },
    { event: 'url_pilot_reservation_recovered', reason: 'operator_recovered', decision: 'released', reservation_id: targetId },
  ]);
  assert.equal(JSON.stringify(events).includes(agentKey.toString('hex')), false);
});

test('urlPilotDispatch.acquire forwards classified operationKind when toolName is provided and leaves legacy calls unchanged', async t => {
  const seen = [];
  t.mock.method(require('../src/guardrails/urlPilotReservations'), 'reserve', async req => {
    seen.push(req);
    return { allowed: true, release: async () => true };
  });
  await (await acquire(input, null)).finish();
  await (await acquire(input, null, { toolName: 'read_storefront_product' })).finish();
  await (await acquire(input, null, { toolName: 'prepare_purchase' })).finish();
  await (await acquire(input, null, { toolName: 'start_purchase' })).finish();
  await (await acquire(input, null, { toolName: 'unexpected' })).finish();
  assert.deepEqual(seen, [
    input,
    { ...input, operationKind: 'read_only' },
    { ...input, operationKind: 'read_only' },
    { ...input, operationKind: 'write' },
    { ...input, operationKind: 'unknown' },
  ]);
});

test('migration 068 preserves v1, defaults legacy rows to unknown, bounds TTL to 600..86400 and revokes PUBLIC execute', () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '../src/db/migrations/068_gateway_url_pilot_reservation_recovery.sql'),
    'utf8',
  );
  assert.match(sql, /DEFAULT 'unknown'/);
  assert.match(sql, /operation_kind IN \('read_only', 'write', 'unknown'\)/);
  assert.match(sql, /released_reason IN \('completed', 'operator_recovered', 'read_ttl_expired'\)/);
  assert.match(sql, /p_read_ttl_seconds BETWEEN 600 AND 86400/);
  assert.match(sql, /operation_kind = 'read_only'/);
  assert.match(sql, /REVOKE EXECUTE ON PROCEDURE public\.gateway_url_pilot_reserve_v2\(\s*text,uuid,bytea,integer,integer,text,integer\s*\) FROM PUBLIC;/);
  assert.doesNotMatch(sql, /DROP TABLE|TRUNCATE|DELETE FROM public\.gateway_url_pilot_reservations\s*;/);
});
