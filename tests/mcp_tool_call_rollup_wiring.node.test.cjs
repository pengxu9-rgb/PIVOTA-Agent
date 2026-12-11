'use strict';

// The MCP tool-call rollup is fed by the SAME fields the `mcp tools/call complete` line prints.
//
// Drives real MCP doors end to end (the harness of tests/mcp_tool_call_outcome_log.node.test.cjs: only the
// loopback search hop and api-key introspection are stubbed), captures the completion line the real logger
// was handed, and checks the process's rollup counted that call under the tool, door, outcome, error code
// and caller the line names. No DATABASE_URL: the server's own rollup therefore counts nothing (with no database
// it could never flush), so once the server has wired it, a rollup with a stub database that never flushes (no
// timer) takes its place in the same holder the completion line feeds.

const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const supertest = require('supertest');

const ORIGINAL_ENV = { ...process.env };
const PORT = '3996';
const LOOPBACK = `http://127.0.0.1:${PORT}`;
const ISS = 'https://as.pivota.test';
const RESOURCE = 'https://agent.test.example/mcp';
const INTROSPECT_BASE = 'https://auth.rollup-wiring.test';
const INTROSPECT_PATH = '/agent/internal/auth/introspect';
const AGENT_KEY = `ak_live_${'d'.repeat(64)}`;
const SERVICE_KEY = `ak_live_${'c'.repeat(64)}`;
const AGENT_ID = 'agent_rollup_wiring';
const OAUTH_CLIENT = 'mcpc_rollup_wiring';

process.env.NODE_ENV = 'test';
process.env.AURORA_CHAT_RESPONSE_FORMAT = 'legacy';
process.env.PORT = PORT;
process.env.AGENT_CHECKOUT_STRICT = '1';
process.env.AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT = '1';
delete process.env.AGENT_CHECKOUT_STRICT_SUBMIT_PAYMENT_ENABLED;
process.env.PIVOTA_API_BASE = 'http://backend.rollup-wiring.test';
process.env.PIVOTA_API_KEY = SERVICE_KEY;
process.env.CONFIRMATION_SECRET = 'strict-confirmation-secret-0123456789';
process.env.PAYMENT_WEBHOOK_SECRET = 'strict-webhook-secret-0123456789';
process.env.MCP_OAUTH_ENABLED = '1';
process.env.MCP_OAUTH_RESOURCE = RESOURCE;
process.env.MCP_OAUTH_AUTHORIZATION_SERVERS = ISS;
process.env.AGENT_AUTH_INTROSPECT_URL = `${INTROSPECT_BASE}${INTROSPECT_PATH}`;
process.env.AGENT_AUTH_INTROSPECT_INTERNAL_KEY = 'internal_test_key';
process.env.AGENT_AUTH_INTROSPECT_TIMEOUT_MS = '1200';
process.env.INVOKE_AUTH_BYPASS_IN_TEST = '0';
process.env.PUBLIC_READ_MCP_ENABLED = '1';
process.env.PUBLIC_READ_MCP_RPM = '6000';
process.env.SELF_INVOKE_TIMEOUT_MS = '6000';
process.env.MCP_TOOL_CALL_ROLLUP_ENABLED = 'true';
process.env.PUBLIC_READ_MCP_HOSTS = 'mcp.rollup-wiring.test';
delete process.env.PUBLIC_READ_CACHE_ENABLED;
delete process.env.COMMERCE_READ_CACHE_ENABLED;
delete process.env.AGENT_CHECKOUT_UPSTREAM_TIMEOUT_MS;
delete process.env.MCP_OAUTH_ISSUERS_JSON;
delete process.env.DATABASE_URL;
for (const prefix of ['COMMERCE_MCP', 'PUBLIC_READ_MCP']) {
  for (const suffix of ['ENABLED', 'DELAY_MS', 'INTERVAL_MS']) delete process.env[`${prefix}_HEARTBEAT_${suffix}`];
}

const app = require('../src/server');
const logger = require('../src/logger');
const {
  activeMcpToolCallRollup, setActiveMcpToolCallRollup, createMcpToolCallRollup, latencyEdge,
} = require('../src/services/mcpToolCallRollup');

const serverRollup = activeMcpToolCallRollup();
setActiveMcpToolCallRollup(createMcpToolCallRollup({ query: async () => ({ rows: [] }) }));

const captured = [];
const realInfo = logger.info.bind(logger);
logger.info = (obj, msg, ...rest) => {
  if (msg === 'mcp tools/call complete') {
    captured.push(obj);
    return undefined;
  }
  return realInfo(obj, msg, ...rest);
};

test.after(() => {
  logger.info = realInfo;
  nock.cleanAll();
  nock.enableNetConnect();
  process.env = { ...ORIGINAL_ENV };
});

let seq = 0;
function uniqueQuery(label) {
  seq += 1;
  return `rollup-wiring-${label}-${process.pid}-${seq}`;
}

function searchUpstream(query, envelope) {
  nock(LOOPBACK)
    .post('/agent/shop/v1/invoke', (body) => body && body.operation === 'find_products_multi' && JSON.stringify(body).includes(query))
    .times(5)
    .reply(200, envelope);
}

function introspectAs(agentId) {
  nock(INTROSPECT_BASE)
    .post(INTROSPECT_PATH, (body) => body && body.api_key === AGENT_KEY)
    .matchHeader('X-Internal-Key', 'internal_test_key')
    .reply(200, { valid: true, agent_id: agentId, is_active: true, auth_source: 'api_keys' });
}

async function oauthToken(clientId) {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const pub = await exportJWK(publicKey);
  pub.kid = 'as-1';
  pub.alg = 'RS256';
  process.env.MCP_OAUTH_ISSUERS_JSON = JSON.stringify([{ iss: ISS, jwks: { keys: [pub] }, algs: ['RS256'] }]);
  require('../src/commerceMcpOAuth.js').__resetVerifierCache();
  return new SignJWT({ scope: 'pivota.checkout', token_type: 'access', client_id: clientId })
    .setProtectedHeader({ alg: 'RS256', kid: 'as-1' })
    .setIssuer(ISS).setAudience(RESOURCE).setSubject('buyer-1').setIssuedAt().setExpirationTime('10m')
    .sign(privateKey);
}

const rpcCall = (name, args, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const OK_ENVELOPE = {
  status: 'success', success: true, total: 1,
  metadata: { primary_lane: 'beauty_discovery_mainline', query_source: 'agent_products_search' },
  products: [{ product_id: 'sig_rollup1', title: 'Row', brand: 'Brand', price: 10, currency: 'USD' }],
};

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function sumBuckets(snapshot) {
  const out = {};
  for (const row of Object.values(snapshot)) {
    for (const [k, v] of Object.entries(row.buckets)) out[k] = (out[k] || 0) + v;
  }
  return out;
}

function totals(snapshot) {
  return Object.values(snapshot).reduce((acc, row) => ({ total: acc.total + row.total, synthetic: acc.synthetic + row.synthetic }), { total: 0, synthetic: 0 });
}

/**
 * Send one tools/call and return [response, the ONE completion line, the rollup's bucket delta, its totals
 * delta]. The delta is the difference between the rollup's in-memory snapshot before and after.
 */
async function callAndDiff(send) {
  assert.ok(serverRollup && typeof serverRollup.record === 'function', 'src/server.js wires the process rollup');
  const rollup = activeMcpToolCallRollup();
  const before = rollup.snapshot();
  captured.length = 0;
  const res = await send();
  await settle();
  assert.equal(captured.length, 1, `expected one completion line, got ${captured.length} (HTTP ${res.status})`);
  const after = rollup.snapshot();
  const b0 = sumBuckets(before);
  const b1 = sumBuckets(after);
  const delta = {};
  for (const [k, v] of Object.entries(b1)) if (v !== (b0[k] || 0)) delta[k] = v - (b0[k] || 0);
  const t0 = totals(before);
  const t1 = totals(after);
  return [res, captured[0], delta, { total: t1.total - t0.total, synthetic: t1.synthetic - t0.synthetic }];
}

// The keys the line's own fields name, spelled out here rather than by calling the module's key builder.
function expectedKeys(line, caller) {
  return {
    [`c|${line.tool}|${line.door}|${line.outcome}|${line.error_code == null ? '-' : line.error_code}|${caller}`]: 1,
    [`l|${line.tool}|${latencyEdge(line.latency_ms)}`]: 1,
  };
}

test('public door: an ok search is counted under the line\'s tool, door, outcome and tier caller', async () => {
  const query = uniqueQuery('public');
  searchUpstream(query, OK_ENVELOPE);
  const [res, line, delta, t] = await callAndDiff(() => supertest(app).post('/public/mcp').send(rpcCall('search_catalog', { query })));
  assert.equal(res.status, 200);
  assert.equal(line.door, 'public_mcp');
  assert.equal(line.tool, 'search_catalog');
  assert.equal(line.outcome, 'ok');
  assert.equal(line.tier, 'public');
  assert.equal(line.caller_agent_id, undefined);
  assert.equal(line.caller_oauth_client_id, undefined);
  assert.deepEqual(delta, expectedKeys(line, 'tier:public'));
  assert.deepEqual(t, { total: 1, synthetic: 0 });
});

test('api-key caller: a tool error is counted with its error code under agent:<caller_agent_id>', async () => {
  introspectAs(AGENT_ID);
  const [, line, delta, t] = await callAndDiff(() => supertest(app).post('/mcp')
    .set('X-Agent-API-Key', AGENT_KEY).set('X-Forwarded-For', '203.0.113.9')
    .send(rpcCall('no_such_tool', {})));
  assert.equal(line.door, 'mcp');
  assert.equal(line.outcome, 'tool_error');
  assert.equal(line.error_code, 'UNKNOWN_TOOL');
  assert.equal(line.tool, 'other');
  assert.equal(line.caller_agent_id, AGENT_ID);
  assert.deepEqual(delta, expectedKeys(line, `agent:${AGENT_ID}`));
  assert.equal(t.total, 1);
});

test('OAuth caller: counted under the caller the line names (agent first, else oauth:<client>)', async () => {
  const query = uniqueQuery('oauth');
  searchUpstream(query, OK_ENVELOPE);
  const token = await oauthToken(OAUTH_CLIENT);
  const [, line, delta] = await callAndDiff(() => supertest(app).post('/mcp')
    .set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', '203.0.113.9')
    .send(rpcCall('search_catalog', { query })));
  assert.equal(line.caller_auth_mode, 'mcp_oauth');
  assert.equal(line.caller_oauth_client_id, OAUTH_CLIENT);
  const caller = line.caller_agent_id ? `agent:${line.caller_agent_id}` : `oauth:${OAUTH_CLIENT}`;
  assert.deepEqual(delta, expectedKeys(line, caller));
});

test('a refusal before dispatch is counted as refused, HTTP_401, under the unauthenticated tier', async () => {
  const [res, line, delta] = await callAndDiff(() => supertest(app).post('/mcp').send(rpcCall('search_catalog', { query: 'x' })));
  assert.equal(res.status, 401);
  assert.equal(line.outcome, 'refused');
  assert.equal(line.error_code, 'HTTP_401');
  assert.deepEqual(delta, expectedKeys(line, 'tier:unauthenticated'));
});

test('flag off: the line is still written and the rollup counts nothing', async () => {
  process.env.MCP_TOOL_CALL_ROLLUP_ENABLED = 'false';
  try {
    const [, line, delta, t] = await callAndDiff(() => supertest(app).post('/public/mcp').send(rpcCall('no_such_tool', {})));
    assert.equal(line.outcome, 'tool_error', 'the log line is unchanged');
    assert.deepEqual(delta, {});
    assert.deepEqual(t, { total: 0, synthetic: 0 });
  } finally {
    process.env.MCP_TOOL_CALL_ROLLUP_ENABLED = 'true';
  }
});
