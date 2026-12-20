'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOpenDiscoveryLimits } = require('../src/guardrails/openDiscoveryLimits');

const ip = '192.0.2.150';
const clientId = 'mcpd_' + 'a'.repeat(32);
const subject = 'subject-secret-123';

function fixture({ env = {}, reply = { rows: [{ decision: 'admitted' }] }, fail, pool,
  release = { rowCount: 1 }, localTime = () => 0 } = {}) {
  const calls = [];
  const saltCalls = [];
  const salts = { async getOrCreateSalt(args) {
    saltCalls.push(args);
    if (fail === 'salt') throw new Error('private salt error');
    if (fail === 'invalid_salt') return null;
    return Buffer.alloc(32, saltCalls.length);
  } };
  const db = {
    peekPool: () => pool,
    async queryWithBudget(sql, params, options) {
      calls.push({ sql, params, options });
      if (sql.startsWith('UPDATE')) {
        if (fail === 'release') throw new Error('private release error');
        return release;
      }
      if (fail === 'admit') throw new Error('private connection error');
      return reply;
    },
  };
  const gate = createOpenDiscoveryLimits({ env, db, salts, now: () => 1_800_000_000_000, monotonic: localTime });
  return { ...gate, calls, saltCalls };
}

test('production ceilings and separate dimensions, no IP or verified identity in SQL, logs or parameters', async () => {
  const { admit, calls, saltCalls } = fixture();
  await admit({ ip });
  await admit({ clientId, subject, ip, tool: 'query-secret' });
  await admit({ clientId, subject, ip: '192.0.2.151', tool: 'another_tool' });
  assert.equal(saltCalls.length, 2);
  for (const privateText of [ip, clientId, subject, 'query-secret']) {
    assert.equal(JSON.stringify({ calls, saltCalls }).includes(privateText), false);
  }
  assert.deepEqual(calls[0].params.slice(3), [null, 600, 20, 300, 10, 20, 3]);
  assert.deepEqual(calls[1].params.slice(4), [600, 20, 300, 10, 60, 3]);
  assert.deepEqual(calls[1].params.slice(2, 4), calls[2].params.slice(2, 4));
  assert.notDeepEqual(calls[1].params[2][0], calls[1].params[3][0]);
  assert.notDeepEqual(calls[1].params[2][0], calls[1].params[2][1]);
  assert.notEqual(calls[1].params[0], calls[2].params[0]);
  assert.equal(calls[1].options.timeoutMs, 250);
});

test('IPv4 and mapped IPv6 aliases share a key, IPv6 uses one key per /48', async () => {
  const { admit, calls } = fixture();
  for (const addr of [ip, '::ffff:' + ip, '0:0:0:0:0:ffff:c000:296',
    '2001:db8:1:2::1', '2001:0db8:1:2:3:4:5:6', '2001:db8:1:3::1', '2001:db8:2::1']) {
    await admit({ ip: addr });
  }
  const keys = calls.map(r => r.params[2]);
  assert.deepEqual(keys[0], keys[1]);
  assert.deepEqual(keys[0], keys[2]);
  assert.deepEqual(keys[3], keys[4]);
  assert.deepEqual(keys[3], keys[5]);
  assert.notDeepEqual(keys[3], keys[6]);
});

test('missing identity, partial login, guest claims and raw proxy input do not get anonymous budgets', async () => {
  const { admit, calls, saltCalls } = fixture();
  for (const invalid of [{}, { ip: 'untrusted, ' + ip }, { ip: '::1%lo' }, { ip, clientId },
    { ip, subject }, { clientId: 'legacy', subject }, { clientId, subject: '' },
    { clientId, subject: 'mcpguest_a' }, { clientId, subject: 'guest:abc' },
    { clientId, subject: 'abc\n' }, { clientId, subject: 'a'.repeat(513) }]) {
    assert.equal((await admit(invalid)).reason, 'identity');
  }
  assert.equal(calls.length + saltCalls.length, 0);
});

test('a cap can be lowered, never disabled, made unlimited or increased in configuration', async () => {
  for (const value of ['0', '-1', '999', ' 1 ', '2.0', '1e1', '01', '', 'true', '21']) {
    const { admit, calls } = fixture({ env: { MCP_OPEN_DISCOVERY_ANON_RPM: value } });
    assert.equal((await admit({ ip })).reason, 'configuration');
    assert.equal(calls.length, 0);
  }
  const { admit, calls } = fixture({ env: { MCP_OPEN_DISCOVERY_GLOBAL_RPM: '48',
    MCP_OPEN_DISCOVERY_CLIENT_CONCURRENCY: '5', MCP_OPEN_DISCOVERY_BUYER_RPM: '12' } });
  await admit({ clientId, subject });
  assert.deepEqual(calls[0].params.slice(4), [48, 20, 300, 5, 12, 3]);
});

test('missing salt, lost receipt or malformed store response never exposes SQL errors or starts work', async () => {
  for (const config of [{ fail: 'salt' }, { fail: 'invalid_salt' }, { fail: 'admit' },
    { reply: {} }, { reply: { rows: [] } }, { reply: { rows: [{ decision: 'admitted' }, {}] } },
    { reply: { rows: [{ decision: 'internal connection error' }] } }]) {
    const { admit } = fixture(config);
    assert.deepEqual(await admit({ ip }), { ok: false, status: 503, reason: 'store', retryAfterSec: 2 });
  }
});

test('caller and agent budgets return 429, fleet limits and unavailable stores return 503', async () => {
  for (const reason of ['caller_rate', 'tier_rate', 'caller_concurrency', 'tier_concurrency',
    'global_rate', 'global_concurrency', 'clock', 'configuration']) {
    const { admit } = fixture({ reply: { rows: [{ decision: reason }] } });
    assert.deepEqual(await admit({ ip }), {
      ok: false, reason, status: /^(caller|tier)/.test(reason) ? 429 : 503,
      retryAfterSec: reason.endsWith('_rate') ? 60 : 2,
    });
  }
});

test('one release attempt for the exact lease, including failed or ambiguous receipts', async () => {
  for (const config of [{}, { release: { rowCount: 0 } }, { fail: 'release' }]) {
    const { admit, calls } = fixture(config);
    const { release } = await admit({ ip });
    const ok = !config.release && !config.fail;
    assert.deepEqual(await Promise.all([release(), release()]), [ok, ok]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].params, [calls[0].params[0]]);
  }
});

test('local pressure limits bound attempted admissions even when PostgreSQL denies them', async () => {
  let tick = 0;
  const { admit, calls } = fixture({ localTime: () => tick, reply: { rows: [{ decision: 'caller_rate' }] } });
  for (let i = 0; i < 20; i++) assert.equal((await admit({ ip })).reason, 'caller_rate');
  assert.equal((await admit({ ip })).reason, 'local_pressure');
  assert.equal(calls.length, 20);
  assert.equal((await admit({ ip: '192.0.2.99' })).reason, 'caller_rate');
  tick += 100;
  assert.equal((await admit({ ip })).reason, 'caller_rate');
});

test('a saturated pool cannot start a salt lookup and a burst cannot queue more than two admissions', async () => {
  for (const pool of [{ waitingCount: 1 }, { idleCount: 0, totalCount: 4, options: { max: 4 } }]) {
    const { admit, calls, saltCalls } = fixture({ pool });
    assert.equal((await admit({ ip })).reason, 'pool_pressure');
    assert.equal(calls.length + saltCalls.length, 0);
  }
  const pool = { waitingCount: 0, idleCount: 2, totalCount: 4, options: { max: 4 } };
  const guarded = fixture({ pool });
  const lease = await guarded.admit({ ip });
  pool.idleCount = 1;
  assert.equal((await guarded.admit({ ip })).reason, 'pool_pressure');
  pool.idleCount = 0;
  pool.waitingCount = 1;
  assert.equal(await lease.release(), true);
  assert.equal(guarded.calls[1].options.timeoutMs, 250);
  const { admit, calls, saltCalls } = fixture();
  const results = await Promise.all([admit({ ip }), admit({ ip }), admit({ ip })]);
  assert.equal(results[2].reason, 'local_pressure');
  assert.equal(calls.length, 2);
  assert.equal(saltCalls.length, 2);
});
