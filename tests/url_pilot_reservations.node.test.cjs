'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUrlPilotReservations } = require('../src/guardrails/urlPilotReservations');

const input = { agent: 'agent_url_o_0123456789abcdef', rpm: 10, concurrency: 2 };
const denied = { allowed: false, reason: 'unavailable', retryAfterSec: 5 };
const success = ([action, receipt]) => ({ rows: [{ decision: action === 'reserve' ? 'admitted' : 'released', receipt }] });

function fixture({ respond = success, pool, logFailure = false } = {}) {
  const calls = [];
  const events = [];
  const db = {
    peekPool: () => pool,
    async queryWithBudget(sql, args, options) {
      calls.push({ sql, args, options });
      return respond(args);
    },
  };
  const log = { warn(event) {
    events.push(event);
    if (logFailure) throw new Error('unavailable logger');
  } };
  return { ...createUrlPilotReservations({ db, log }), db, calls, events };
}

test('rejects missing or noncanonical agent ids and out-of-range budgets before touching PostgreSQL', async () => {
  const { reserve, calls } = fixture();
  for (const bad of [null, undefined, '', ' ', 'a\nb', ' agent', 'a.b', 'a/b', 'agent_existing', input.agent.toUpperCase(), input.agent + '0', 'b'.repeat(129), 2, ['a']]) {
    assert.deepEqual(await reserve({ ...input, agent: bad }), denied);
  }
  for (const field of ['rpm', 'concurrency']) {
    for (const bad of [null, undefined, NaN, Infinity, -1, 0, 1.5, '1', true, [1], field === 'rpm' ? 601 : 21]) {
      assert.deepEqual(await reserve({ ...input, [field]: bad }), denied);
    }
  }
  assert.deepEqual(await reserve(null), denied);
  assert.equal(calls.length, 0);
});

test('uses a stable agent digest, distinct reservations and a bounded one-statement autocommit call', async () => {
  const { reserve, calls, events } = fixture();
  const a = await reserve(input);
  const b = await reserve({ ...input, rpm: 600, concurrency: 20 });
  const c = await reserve({ ...input, agent: 'agent_url_d_0123456789abcdef' });
  assert.equal(a.allowed && b.allowed && c.allowed, true);
  assert.match(a.reservationId, /^[a-f\d-]{36}$/);
  assert.notEqual(a.reservationId, b.reservationId);
  assert.equal(calls[0].args[2].length, 32);
  assert.deepEqual(calls[0].args[2], calls[1].args[2]);
  assert.notDeepEqual(calls[0].args[2], calls[2].args[2]);
  assert.deepEqual(await Promise.all([a.release(), a.release(), a.release()]), [true, true, true]);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3].args, ['release', ...calls[0].args.slice(1)]);
  for (const { sql, options } of calls) {
    assert.match(sql, /^CALL public\.gateway_url_pilot_reserve_v1\(/);
    assert.equal(options.timeoutMs, 500);
    assert.ok(!options.stopOnServer);
  }
  assert.ok(!JSON.stringify(calls).includes(input.agent));
  assert.deepEqual(events, []);
});

test('only a single matching receipt can admit work, and only positive refusals map to 429 reasons', async () => {
  for (const response of [undefined, null, {}, { rows: [] }, { rows: [null] },
    { rows: [{ decision: 'admitted' }] }, { rows: [{ decision: 'admitted', receipt: 'another' }] }]) {
    const { reserve, calls } = fixture({ respond: () => response });
    assert.deepEqual(await reserve(input), denied);
    assert.equal(calls.length, 1);
  }
  for (const decision of ['rate', 'concurrency', 'released', 'limits_changed', 'deny', undefined, true]) {
    const { reserve } = fixture({ respond: ([, receipt]) => ({ rows: [{ receipt, decision }] }) });
    const expected = { allowed: false, reason: decision, retryAfterSec: decision === 'rate' ? 60 : 2 };
    assert.deepEqual(await reserve(input), ['rate', 'concurrency'].includes(decision) ? expected : denied);
  }
  const multiple = fixture({ respond: args => ({ rows: [...success(args).rows, ...success(args).rows] }) });
  assert.deepEqual(await multiple.reserve(input), denied);
});

test('declines new work under pool pressure but still lets the last connection finish active work', async () => {
  const pool = { idleCount: 2, totalCount: 8, options: { max: 8 }, waitingCount: 0 };
  const { reserve, calls } = fixture({ pool });
  const active = await reserve(input);
  assert.ok(active.allowed);
  pool.idleCount = 1;
  assert.deepEqual(await reserve(input), denied);
  assert.equal(await active.release(), true);
  pool.idleCount = 0;
  assert.deepEqual(await reserve(input), denied);
  pool.waitingCount = 1;
  assert.deepEqual(await reserve(input), denied);
  assert.equal(calls.length, 2);
});

test('no retries or speculative release on a lost response, even if logging fails', async () => {
  for (const stage of ['reserve', 'release']) {
    const { reserve, calls, events } = fixture({ logFailure: true, respond: args => {
      if (args[0] === stage) throw new Error(input.agent + ' private failure');
      return success(args);
    } });
    const first = await reserve(input);
    if (stage === 'reserve') {
      assert.deepEqual(first, denied);
      assert.equal(calls.length, 1);
    } else {
      assert.deepEqual(await Promise.all([first.release(), first.release()]), [false, false]);
      assert.equal(calls.length, 2);
    }
    assert.deepEqual(events, [{ event: 'url_pilot_reservation_fault', stage, reservation_id: calls[0].args[1] }]);
  }
  const badReceipt = fixture({ respond: args => success(['reserve', args[1]]) });
  const granted = await badReceipt.reserve(input);
  assert.equal(await granted.release(), false);
});

test('absent or broken shared clients always refuse new operations', async () => {
  for (const db of [null, {}, { peekPool() { throw new Error('fault'); } },
    { peekPool: () => null, queryWithBudget: async () => { throw new Error('disconnected'); } }]) {
    assert.deepEqual(await createUrlPilotReservations({ db, log: null }).reserve(input), denied);
  }
});

test('Gemini reviews have their own reservation identity and a smaller hard ceiling', async () => {
  const { reserve, calls } = fixture();
  const gemini = { ...input, agent: 'agent_url_g_0123456789abcdef', rpm: 60 };
  assert.deepEqual(await reserve({ ...gemini, rpm: 61 }), denied);
  assert.deepEqual(await reserve({ ...gemini, concurrency: 3 }), denied);
  assert.equal(calls.length, 0);
  const review = await reserve(gemini);
  const ordinary = await reserve(input);
  assert.notDeepEqual(calls[0].args[2], calls[1].args[2]);
  assert.equal(await review.release(), true);
  assert.equal(await ordinary.release(), true);
});
