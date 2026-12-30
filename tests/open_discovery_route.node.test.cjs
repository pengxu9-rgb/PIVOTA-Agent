'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { createOpenDiscovery } = require('../src/services/openDiscovery');
const { RESOURCE, PUBLIC, DIRECTORY, METADATA, SCOPE } = require('../src/services/openDiscoveryIdentity');
const metrics = require('../src/observability/discoveryMetrics');
const host = 'gateway.example', base = 'https://auth.example';
const issuer = base + '/oauth/discovery', audience = 'https://' + host + RESOURCE;
const client = 'mcpd_' + '1'.repeat(32), subject = 'mcpdu_' + '7'.repeat(64);
const pid = 'sig_' + '3'.repeat(32), url = 'https://merilune.example/products/serum';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'local' }] };
const sample = { product_id: pid, title: 'Merilune Serum', brand: 'Merilune', product_url: url,
  currency: 'USD', price: 15, availability: 'in_stock', internal: 'withhold', checkout_url: 'withhold' };

async function token(override = {}) {
  const { SignJWT } = await import('jose');
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ iss: issuer, aud: audience, sub: subject, client_id: client, scope: SCOPE,
    token_type: 'access', iat: now, nbf: now, exp: now + 900, jti: 'opaque', ...override })
    .setProtectedHeader({ alg: 'RS256', kid: 'local', typ: 'JWT' }).sign(privateKey);
}

const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const search = call('search_catalog', { query: 'Merilune Serum', market: 'US' });
const at = (app, path, body, bearer) => {
  const r = request(app).post(path).set('Host', host);
  if (bearer) r.set('Authorization', 'Bearer ' + bearer);
  return r.send(body);
};
function setup(clientIp = () => '192.0.2.1') {
  const app = express();
  const fixture = { requests: [], calls: [], released: 0, rows: [sample], logs: [] };
  const surface = createOpenDiscovery({
    clientIp, publicEnabled: () => true,
    logger: { info: fields => fixture.logs.push(fields) },
    limits: { admit: async input => {
      fixture.requests.push(input);
      if (fixture.throwStore) throw Error('withhold');
      return fixture.refusal || { ok: true, release: async () => {
        fixture.released++;
        return !fixture.failedRelease;
      } };
    } },
    catalog: async params => {
      fixture.calls.push(params);
      if (fixture.down) throw Object.assign(Error('withhold'), { code: '57014' });
      return fixture.rows;
    },
  });
  surface.mount(app);
  return { app, fixture };
}

const initial = process.env;
test.beforeEach(() => {
  process.env = { ...initial, NODE_ENV: 'test', MCP_OPEN_DISCOVERY_ENABLED: '1', MCP_OAUTH_ENABLED: '1',
    PUBLIC_READ_MCP_ENABLED: '1', MCP_OPEN_DISCOVERY_RESOURCE: audience,
    MCP_OAUTH_RESOURCE: 'https://' + host + '/mcp', MCP_OAUTH_AUTHORIZATION_SERVERS: base,
    MCP_OAUTH_ISSUERS_JSON: JSON.stringify([{ iss: base, jwks, algs: ['RS256'] }]) };
  for (const k of ['MCP_OPEN_DISCOVERY_BLOCKED_CLIENT_IDS', 'MCP_OPEN_DISCOVERY_AS', 'DATABASE_URL']) delete process.env[k];
  metrics.resetDiscoveryMetricsForTest();
});
test.afterEach(() => { process.env = initial; });

test('dedicated DCR, issuer, challenge and no OAuth metadata crossover', async () => {
  const { app, fixture } = setup();
  const read = path => request(app).get(path).set('Host', host);
  assert.equal((await read(DIRECTORY).expect(200)).body.registration_endpoint, base + '/oauth/discovery/register');
  const result = await read(METADATA).expect(200);
  assert.deepEqual(result.body.authorization_servers, [issuer]);
  assert.deepEqual(result.body.scopes_supported, [SCOPE]);
  assert.equal(result.body.resource, audience);
  const r = await at(app, RESOURCE, search).expect(401);
  assert.equal(r.headers['www-authenticate'], 'Bearer resource_metadata="https://' + host + METADATA + '", scope="pivota.discovery"');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(result.headers['x-frame-options'], 'DENY');
  assert.equal(fixture.requests.length, 0);
  await request(app).get(DIRECTORY).set('Host', 'other.example').expect(404);
  await at(app, PUBLIC, search).set('Origin', 'https://other.example').expect(403);
  await at(app, PUBLIC, search).set('MCP-Protocol-Version', 'bad').expect(400);
  await at(app, PUBLIC + '?key=untrusted', search).expect(400);
  await at(app, PUBLIC, search).set('Content-Encoding', 'gzip').expect(415);
  await at(app, PUBLIC.toUpperCase() + '/', { pad: 'a'.repeat(35000) }).expect(413);
  await read(PUBLIC).expect(405);
  assert.equal(fixture.requests.length, 0);
});

test('unset, malformed and crossed configurations close access', async () => {
  const { app } = setup();
  for (const change of [
    { MCP_OPEN_DISCOVERY_ENABLED: 'true' }, { MCP_OAUTH_ENABLED: '0' },
    { MCP_OAUTH_RESOURCE: audience }, { MCP_OPEN_DISCOVERY_RESOURCE: 'https://gateway.example/mcp' },
    { MCP_OPEN_DISCOVERY_BLOCKED_CLIENT_IDS: '*' }, { MCP_OAUTH_ISSUERS_JSON: '[]' },
    { MCP_OPEN_DISCOVERY_AS: 'https://untrusted.example' },
  ]) {
    const old = process.env;
    process.env = { ...old, ...change };
    await at(app, PUBLIC, search).expect(404);
    await at(app, RESOURCE, search).expect(404);
    process.env = old;
  }
});

test('public and signed clients can discover public listings without buyer or pilot authority', async () => {
  const { app, fixture } = setup();
  const signed = await token();
  for (const [path, jwt] of [[PUBLIC, null], [RESOURCE, signed]]) {
    const send = rpc => at(app, path, rpc, jwt).expect(200);
    const init = await send(rpc('initialize', { protocolVersion: '2025-11-25' }));
    assert.equal(init.body.result.protocolVersion, '2025-11-25');
    await at(app, path, { jsonrpc: '2.0', method: 'notifications/initialized' }, jwt).expect(202);
    const list = (await send(rpc('tools/list'))).body.result.tools;
    assert.deepEqual(list.map(t => t.name), ['search_catalog', 'get_product', 'get_alternatives',
      ...(jwt ? ['read_storefront_product'] : [])]);
    assert.ok(list.every(t => t.annotations.readOnlyHint && !t.annotations.destructiveHint));
    const answer = await send(search);
    assert.equal(answer.body.result.structuredContent.products[0].product_id, pid);
    assert.doesNotMatch(answer.text, /withhold|checkout_url/);
    const detail = await send(call('get_product', { product_id: pid }));
    assert.equal(detail.body.result.structuredContent.product.price, 15);
    const snapshot = await send(call('read_storefront_product', { product_url: url }));
    if (jwt) assert.equal(snapshot.body.result.structuredContent.checkout_verified, false);
    else assert.equal(snapshot.body.error.code, -32602);
    const before = fixture.calls.length;
    for (const name of ['prepare_purchase', 'start_purchase', 'get_order', 'get_orders', 'submit_payment',
      'complete_checkout_session', 'add_to_cart', 'select_product', 'get_offers', 'provider-secret']) {
      const denied = await send(call(name, { product_id: pid }));
      assert.equal(denied.body.error.code, -32602);
    }
    assert.equal(fixture.calls.length, before);
    assert.equal(fixture.requests.at(-1).clientId, jwt ? client : null);
    assert.equal(fixture.requests.at(-1).subject, jwt ? subject : null);
  }
  fixture.rows = [];
  const withdrawn = await at(app, RESOURCE, search, signed).expect(200);
  assert.deepEqual(withdrawn.body.result.structuredContent.products, []);
  assert.equal(fixture.released, fixture.requests.length);
  assert.doesNotMatch(JSON.stringify(fixture.calls), /mcpd_|mcpdu_|bearer|192\.0\.2/i);
  const counters = metrics.renderDiscoveryMetricsPrometheus();
  assert.match(counters, /open_discovery_total.*outcome="empty".*tier="registered".*tool="search_catalog"/);
  assert.match(counters, /open_discovery_latency_ms_bucket/);
  assert.doesNotMatch(JSON.stringify(fixture.logs) + counters, /192\.0\.2|withhold|Merilune|mcpd_|mcpdu_|provider-secret|eyJ/);
});

test('invalid or mixed credentials are refused, never downgraded or accepted on commerce', async () => {
  const { app, fixture } = setup();
  for (const change of [{ scope: 'pivota.checkout' }, { scope: 'pivota.discovery pivota.checkout' },
    { scp: ['pivota.checkout'] }, { client_id: 'mcpc_' + '3'.repeat(32) }, { aud: [audience] },
    { iss: base }, { aud: 'https://' + host + '/mcp' }, { sub: 'mcpguest_unknown' }, { sub: 'real-user-id' },
    { azp: 'other' }, { exp: 1 }, { exp: Math.floor(Date.now()/1000) + 1805 }, { token_type: 'id' },
    { jti: '' }]) await at(app, RESOURCE, search, await token(change)).expect(401);
  const signed = await token();
  await at(app, PUBLIC, search, signed).expect(401);
  await at(app, RESOURCE, search, signed).set('x-agent-api-key', 'other').expect(401);
  await at(app, RESOURCE, search).set('Authorization', ['Bearer ' + signed, 'Bearer ' + signed]).expect(401);
  process.env.MCP_OPEN_DISCOVERY_BLOCKED_CLIENT_IDS = client;
  await at(app, RESOURCE, search, signed).expect(401);
  assert.equal(fixture.requests.length, 0);
  const normal = require('../src/commerceMcpOAuth');
  for (const path of ['/mcp', '/ucp/mcp', '/commerce/mcp']) {
    const result = await normal.resolveMcpOAuthIdentity({ path, headers: { authorization: 'Bearer ' + signed } });
    assert.equal(result.mode, 'challenge');
  }
  const wrong = await token({ iss: base, aud: 'https://' + host + '/mcp', scope: 'pivota.checkout' });
  const refused = await normal.resolveMcpOAuthIdentity({ path: '/mcp', headers: { authorization: 'Bearer ' + wrong } });
  assert.equal(refused.mode, 'challenge');
});

test('no implicit identity, source or market override, no RPC batch or write-shaped input', async () => {
  const { app, fixture } = setup();
  const jwt = await token();
  for (const bad of [{ agent_id: 'test' }, { market: 'ZZ' }, { page_size: 11 }, { page_size: -2 }, { page_size: true },
    { source: 'shopify' }, { query: 'foo@example.invalid' }, { query: '1234567890' }, { user_ref: 'owner' },
    { buyer: {} }, { store_domain: 'private.example' }, { merchant_id: 'merchant' }]) {
    assert.ok((await at(app, RESOURCE, call('search_catalog', { query: 'Shampoo', ...bad }), jwt)).body.error);
  }
  const batch = await at(app, RESOURCE, [search, search], jwt);
  assert.ok(batch.body.error);
  for (const product_url of [url + '?private=1', 'http://example.invalid/product/x', 'https://x.example/cart/add',
    'https://u:p@x.example/products/g', 'https://x.example/products/../admin']) {
    assert.ok((await at(app, RESOURCE, call('read_storefront_product', { product_url }), jwt)).body.error);
  }
  assert.equal(fixture.calls.length, 0);
});

test('public and signed search refuse mixed or private data before shared admission', async () => {
  const { app, fixture } = setup();
  const jwt = await token();
  for (const route of [PUBLIC, RESOURCE]) {
    for (const fields of [{ query: 'soap Alex Smith' }, { query: 'case UA1234' }, { query: 'mask PNR: A34HX2' },
      { query: 'soap buyer@example.com' }, { passenger_count: 2 }, { itinerary: { pickup: 'JFK_T4' } }]) {
      const r = await at(app, route, call('search_catalog', { query: 'shampoo', ...fields }), route === PUBLIC ? null : jwt);
      assert.equal(r.headers['cache-control'], 'private, no-store');
      assert.equal(r.body.error?.code, -32602);
    }
  }
  assert.equal(fixture.calls.length + fixture.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(fixture.logs), /Alex|UA1234|A34HX2|buyer@|JFK/);
});

test('overload and timeout do not manufacture misses or leak details', async () => {
  const { app, fixture } = setup();
  fixture.refusal = { ok: false, reason: 'caller_rate', status: 429, retryAfterSec: 60 };
  await at(app, PUBLIC, search).expect(429).expect('Retry-After', '60');
  fixture.throwStore = true;
  await at(app, PUBLIC, search).expect(503);
  assert.equal(fixture.calls.length, 0);
  fixture.throwStore = false;
  fixture.refusal = null;
  fixture.failedRelease = true;
  fixture.down = true;
  const timeout = await at(app, PUBLIC, search).expect(200);
  assert.equal(timeout.body.result.isError, true);
  assert.doesNotMatch(timeout.text, /withhold/);
  assert.equal(fixture.released, 1);
  assert.deepEqual(fixture.logs.map(e => e.outcome), ['caller_rate', 'unavailable', 'catalog_timeout', 'release_failed']);
});

test('one origin cannot spend other callers’ local tokens on rejected requests', async () => {
  let ip = '192.0.2.1';
  const { app } = setup(() => ip);
  for (let i = 0; i < 120; i++) await at(app, PUBLIC, rpc('ping'));
  ip = '192.0.2.2';
  await at(app, PUBLIC, rpc('ping')).expect(200);
});

test('existing public aliases are independent of open discovery store and quotas', async () => {
  const limits = require('../src/guardrails/openDiscoveryLimits');
  const old = limits.createOpenDiscoveryLimits;
  const seen = [];
  limits.createOpenDiscoveryLimits = () => ({ admit: async context => {
    seen.push(context);
    return { ok: false, status: 429, retryAfterSec: 2, reason: 'tier_rate' };
  } });
  process.env.AURORA_BFF_USE_MOCK = 'true';
  process.env.PUBLIC_READ_MCP_HOSTS = 'mcp.pivota.cc';
  delete require.cache[require.resolve('../src/services/openDiscovery')];
  const app = require('../src/server');
  try {
    await at(app, PUBLIC, search).expect(429);
    await at(app, RESOURCE, search, await token()).expect(429);
    await at(app, '/public/mcp', rpc('tools/list')).expect(200);
    await at(app, '/mcp', rpc('tools/list')).set('Host', 'mcp.pivota.cc').expect(200);
    assert.equal(seen.length, 2);
    delete process.env.MCP_OPEN_DISCOVERY_ENABLED;
    await at(app, PUBLIC, search).expect(404);
    await at(app, '/public/mcp', rpc('tools/list')).expect(200);
    assert.equal(seen.length, 2);
  } finally { limits.createOpenDiscoveryLimits = old; }
});
