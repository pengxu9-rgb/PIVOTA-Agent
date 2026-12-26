'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/guardrails/mcpCallerLimitsConfig');
const limits = require('../src/guardrails/mcpCallerLimits');

const id = 'agent:agent_host';
const opts = { door: 'mcp', pilotQuota: { id } };
const pair = { rpm: 8, concurrency: 4 };
const env = {
  MCP_CALLER_LIMITS_MODE: 'observe', MCP_URL_PILOT_LIMITS_ENFORCE: '1',
  MCP_CALLER_LIMITS_STORE: 'postgres', DATABASE_URL: 'postgresql://db.invalid/test',
  MCP_CALLER_LIMITS_OVERRIDES_JSON: JSON.stringify({ [id]: pair }),
  MCP_CALLER_LIMITS_EXPECTED_INSTANCES: '4', MCP_CALLER_LIMITS_FIRST_PARTY_AGENT_IDS: '',
};
const req = () => ({
  invokeAuth: { auth_mode: 'api_key', agent_id: 'agent_host' },
  body: { method: 'tools/call', id: 17, params: { name: 'prepare_purchase' } },
});
const fakeStore = () => ({ ...limits.createMemoryCallerLimitStore(), kind: 'postgres' });
function setup(t, options = {}) {
  const prior = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    limits.resetProcessCallerLimiterForTest();
    process.env = prior;
  });
  return limits.resetProcessCallerLimiterForTest({
    store: fakeStore(), autoSync: false, log: null, now: () => 121000, ...options,
  });
}
function configured(diff) {
  const e = { ...env, ...diff };
  return config.urlPilotQuotaConfigured(id, config.readCallerLimitsConfig(e), e);
}

test('only an explicit opt-in with a PostgreSQL configuration can enforce under global observe', () => {
  assert.equal(configured(), true);
  assert.equal(configured({ MCP_CALLER_LIMITS_STORE: undefined }), true);
  assert.equal(configured({ DATABASE_URL: 'postgresql://user:test@/db?host=/cloudsql/project:region:instance' }), true);
  for (const value of [undefined, '', '0', 'true', ' 1', 'yes', 1]) {
    assert.equal(configured({ MCP_URL_PILOT_LIMITS_ENFORCE: value }), false);
  }
  for (const value of [undefined, 'off', 'invalid']) {
    assert.equal(configured({ MCP_CALLER_LIMITS_MODE: value }), false);
  }
  for (const value of ['local', 'other', '']) {
    assert.equal(configured({ MCP_CALLER_LIMITS_STORE: value }), false);
  }
  for (const value of [undefined, '', ' ', 'postgresql://', 'postgres', 'https://db.invalid', 'postgres://a b',
    'postgresql://user:test@/db', 'postgres:///db?host=%20']) {
    assert.equal(configured({ DATABASE_URL: value }), false);
  }
  assert.equal(configured({ MCP_CALLER_LIMITS_MODE: 'enforce', MCP_URL_PILOT_LIMITS_ENFORCE: undefined,
    MCP_CALLER_LIMITS_STORE: 'local', DATABASE_URL: undefined }), true);
});

test('both modes require a single exact positive pair even when ordinary override parsing accepts aliases', () => {
  for (const mode of ['observe', 'enforce']) {
    const valid = raw => configured({ MCP_CALLER_LIMITS_MODE: mode, MCP_CALLER_LIMITS_OVERRIDES_JSON: raw });
    assert.equal(valid(JSON.stringify({ 'agent:other': { rpm: '5' }, [id]: pair }, null, 2)), true);
    for (const raw of ['', '{}', 'bad', '[]', '{"agent:agent_host":{"rpm":1,"rpm":2,"concurrency":2}}',
      '{"agent:agent_host":{"rpm":1,"concurrency":2},"agent:agent_host":{"rpm":8,"concurrency":4}}',
      JSON.stringify({ [id + ' ']: pair }), JSON.stringify({ [' ' + id]: pair, [id]: pair }),
      JSON.stringify({ [id]: { ...pair, extra: true } }), JSON.stringify({ [id]: [] }),
      JSON.stringify({ [id]: null }), JSON.stringify({ [id]: { rpm: 1 } })]) {
      assert.equal(valid(raw), false, raw);
    }
    for (const key of ['rpm', 'concurrency']) {
      for (const value of [0, -1, 0.5, '4', true, null, [], [4], Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal(valid(JSON.stringify({ [id]: { ...pair, [key]: value } })), false);
      }
    }
  }
  assert.equal(config.readCallerLimitsConfig({ MCP_CALLER_LIMITS_OVERRIDES_JSON:
    JSON.stringify({ [' ' + id]: { rpm: '3' } }) }).overrides.get(id).rpm, 3);
});

test('cold shared limits enforce before accounting, release once, then shed only the pilot under observe', t => {
  const limiter = setup(t);
  const key = limits.resolveDoorCaller(req()).key;
  const call = () => limits.admitMcpCallerLimit(req(), {}, opts);
  const first = call();
  assert.equal(limiter.inspect(key).held, 1);
  const blocked = call();
  assert.equal(blocked.refusal.status, 429);
  assert.equal(blocked.refusal.body.error.data.reason, 'concurrency');
  assert.equal(limiter.inspect(key).local.cur, 1);
  first.release();
  first.release();
  call().release();
  assert.equal(call().refusal.body.error.data.reason, 'rate');
  assert.equal(limiter.inspect(key).local.cur, 2);
  assert.equal(limiter.inspect(key).held, 0);
  const ordinary = limits.admitMcpCallerLimit(req(), {}, { door: 'mcp' });
  assert.equal(ordinary.refusal, undefined);
  ordinary.release();
  assert.equal(limiter.inspect(key).local.cur, 3);
  assert.equal(process.env.MCP_CALLER_LIMITS_MODE, 'observe');
});

test('a stale caller, an exemption, invalid store, wrong door or disabled mode cannot bypass admission', t => {
  const limiter = setup(t);
  const request = req();
  limits.attachMcpLimitCaller(request);
  const refuse = (r = request, o = opts) => {
    const { refusal } = limits.admitMcpCallerLimit(r, {}, o);
    assert.equal(refusal.status, 503);
    assert.equal(refusal.body.error.data.reason, 'limit_unavailable');
    assert.equal(refusal.body.id, 17);
  };
  refuse(request, { ...opts, door: 'ucp_mcp' });
  refuse(request, { ...opts, pilotQuota: {} });
  refuse({ ...request, invokeAuth: { auth_mode: 'api_key', agent_id: 'agent_other' } });
  refuse({ ...request, mcpLimitCaller: { ...request.mcpLimitCaller, key: 'changed' } });
  process.env.MCP_CALLER_LIMITS_FIRST_PARTY_AGENT_IDS = 'agent_host';
  refuse();
  process.env.MCP_CALLER_LIMITS_FIRST_PARTY_AGENT_IDS = '';
  process.env.MCP_CALLER_LIMITS_MODE = 'off';
  refuse();
  assert.equal(limits.admitMcpCallerLimit(req(), {}, { door: 'mcp' }).refusal, undefined);
  process.env.MCP_CALLER_LIMITS_MODE = 'observe';
  process.env.MCP_URL_PILOT_LIMITS_ENFORCE = '0';
  refuse();
  process.env.MCP_URL_PILOT_LIMITS_ENFORCE = '1';
  assert.equal(limiter.inspect(request.mcpLimitCaller.key).local, null);
  for (const store of [null, { kind: 'postgres' }, limits.createMemoryCallerLimitStore()]) {
    limits.resetProcessCallerLimiterForTest({ store, autoSync: false });
    refuse();
  }
});

test('client disconnect, pressure and limiter faults stop pilot dispatch before counters change', t => {
  const limiter = setup(t, { poolStats: () => ({ waiting: 50 }) });
  const key = limits.resolveDoorCaller(req()).key;
  assert.equal(limits.admitMcpCallerLimit(req(), { destroyed: true }, opts).gone, true);
  assert.equal(limits.admitMcpCallerLimit(req(), {}, opts).refusal.body.error.data.reason, 'shed');
  assert.equal(limiter.inspect(key).local, null);
  for (const fault of [() => { throw new Error('private'); }, () => ({ allowed: true, release() {} })]) {
    const method = t.mock.method(limiter, 'admit', fault);
    const { refusal } = limits.admitMcpCallerLimit(req(), {}, opts);
    assert.equal(refusal.status, 503);
    assert.ok(!JSON.stringify(refusal).includes('private'));
    assert.equal(limits.admitMcpCallerLimit(req(), {}, { door: 'mcp' }).refusal, undefined);
    method.mock.restore();
  }
});
