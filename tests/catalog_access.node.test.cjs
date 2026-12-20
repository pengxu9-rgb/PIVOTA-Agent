'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const nock = require('nock');
const request = require('supertest');
const { catalogDenial } = require('../src/services/catalogAccess');

const base = 'https://catalog-origin.example';
Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'catalog-service-fixture',
  AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1',
  CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789',
  COMMERCE_READ_CACHE_ENABLED: '1',
});
delete process.env.PUBLIC_READ_MCP_ENABLED;
const app = require('../src/server');
const ingress = require('./_support/loopbackServer.cjs').serverFor(app);
let server;
test.before(async () => {
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);
  server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  process.env.SELF_INVOKE_BASE = 'http://127.0.0.1:' + server.address().port;
});
test.afterEach(() => nock.cleanAll());
test.after(() => {
  ingress.close();
  server?.close();
  server?.closeAllConnections();
  nock.enableNetConnect();
});

async function search(query, ucp = false) {
  const args = ucp ? { meta: { 'ucp-agent': { profile: 'https://agent.example/.well-known/ucp-agent' } },
    catalog: { query } } : { query };
  const response = await request(ingress).post(ucp ? '/ucp/mcp' : '/mcp').send({
    jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'search_catalog', arguments: args },
  }).expect(200);
  return response.body.result;
}

function assertRefusal(result) {
  assert.equal(result?.isError, true, JSON.stringify(result)?.slice(0, 300));
  const error = JSON.parse(result.content[0].text).error;
  assert.equal(error.code, 'CATALOG_ACCESS_DENIED');
  assert.equal(error.retriable, false);
  assert.doesNotMatch(JSON.stringify(result), /fixture|clarification|Invalid API Key|products|private-response/i);
}

test('only operation-level denials count, never merchant text, other operations or an empty list', () => {
  for (const op of ['find_products', 'find_products_multi']) {
    assert.equal(catalogDenial(op, 200, { products: [], success: true }), null);
    assert.equal(catalogDenial(op, 200, { products: [{ metadata: { upstream_status: 401 } }] }), null);
    assert.equal(catalogDenial(op, 200, { ok: true, data: { metadata: { upstream_status: '403' } } }), 403);
    assert.equal(catalogDenial(op, 429), null);
    assert.equal(catalogDenial(op, 500), null);
    assert.equal(catalogDenial(op, 503, { error: 'AUTH_INTROSPECT_UNAVAILABLE' }), 503);
    assert.equal(catalogDenial(op, 503, { error: { details: { code: 'CATALOG_AUTH_UNAVAILABLE' } } }), 503);
  }
  assert.equal(catalogDenial('submit_payment', 401), null);
  assert.equal(catalogDenial('get_order_status', 403), null);
});

test('real invoke route returns a safe refusal on a backend 401 instead of a clarification', async () => {
  const upstream = nock(base).post('/agent/v2/products/search').query(true).reply(401, {
    detail: 'private-response Invalid API Key',
  });
  const r = await request(ingress).post('/agent/shop/v1/invoke')
    .send({ operation: 'find_products_multi', payload: { search: { query: 'garden trowel', market: 'US' } } });
  assert.equal(r.status, 401, JSON.stringify(r.body)?.slice(0, 350));
  assert.equal(r.body.error, 'CATALOG_ACCESS_DENIED');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.doesNotMatch(JSON.stringify(r.body), /private-response|clarification|Invalid API Key/);
  upstream.done();
});

test('real MCP to loopback to catalog, no cross-client denial caching or buyer key forwarding', async () => {
  const q = 'stainless garden shovel';
  const upstream = nock(base).matchHeader('x-api-key', 'catalog-service-fixture')
    .post('/agent/v2/products/search').query(true).reply(401, { detail: 'private-response Invalid API Key' })
    .post('/agent/v2/products/search').query(true).reply(403, { detail: 'private-response forbidden' });
  assertRefusal(await search(q));
  assertRefusal(await search(q, true));
  upstream.done();
});

test('a supplemental denial terminates a partial search before it reaches the shared cache', async () => {
  const upstream = nock(base).post('/agent/v2/products/search').query(true)
    .reply(200, { products: [{ title: 'USB hub', product_id: 'usb_a', merchant_id: 'm2', price: 10, currency: 'USD' }], total: 1 })
    .post('/agent/v2/products/search').query(true).reply(403, { detail: 'private-response' });
  assertRefusal(await search('usb hub overlay probe'));
  upstream.done();
});

test('older gateway envelope with HTTP 200 cannot enter the cache or conceal an auth refusal', async () => {
  const q = 'model car';
  const hop = nock(process.env.SELF_INVOKE_BASE)
    .post('/agent/shop/v1/invoke').reply(200, { status: 'success', success: true, products: [],
      metadata: { upstream_status: 401, upstream_error_message: 'private-response Invalid API Key' } })
    .post('/agent/shop/v1/invoke').reply(200, { success: true, products: [{ title: 'private-response' }],
      metadata: { proxy_search_fallback: { upstream_status: '403' } } })
    .post('/agent/shop/v1/invoke').reply(200, { status: 'success', success: true, products: [
      { product_id: 'sig_probe', title: 'Recovered', price: 10, currency: 'USD' }], total: 1 });
  assertRefusal(await search(q));
  assertRefusal(await search(q));
  const success = await search(q);
  assert.notEqual(success?.isError, true);
  assert.match(JSON.stringify(success), /Recovered/);
  hop.done();
});

test('a failed catalog auth lookup is not an ordinary source outage or a rejected buyer sign-in', async () => {
  const upstream = nock(base).post('/agent/v2/products/search').query(true).reply(503, {
    detail: { code: 'CATALOG_AUTH_UNAVAILABLE', retriable: false, message: 'private-response' },
  });
  const result = await search('wooden storage tray');
  assert.equal(result.isError, true);
  const error = JSON.parse(result.content[0].text).error;
  assert.equal(error.code, 'CATALOG_AUTH_UNAVAILABLE');
  assert.equal(error.retriable, false);
  assert.doesNotMatch(JSON.stringify(result), /private-response|clarification|Invalid API Key/);
  assert.equal(catalogDenial('find_products_multi', 503, { detail: { code: 'DB_BUSY' } }), null);
  upstream.done();
});

test('a busy lookup is retryable, has no fallback and is never cached or retried in the gateway', async () => {
  const query = 'green glass tray';
  const calls = nock(base).post('/agent/v2/products/search').query(true).times(3).reply(503, {
    error: { details: { error: 'TEMPORARY_UNAVAILABLE', message: 'private-response' } },
  });
  for (const ucp of [false, true]) {
    const result = await search(query, ucp);
    assert.equal(result.isError, true);
    const error = JSON.parse(result.content[0].text).error;
    assert.equal(error.code, 'CATALOG_BUSY');
    assert.equal(error.retriable, true);
    assert.doesNotMatch(JSON.stringify(result), /private-response|clarification|Invalid API Key/);
  }
  const rest = await request(ingress).post('/agent/shop/v1/invoke')
    .send({ operation: 'find_products_multi', payload: { search: { query, market: 'US' } } }).expect(503);
  assert.equal(rest.headers['retry-after'], '1');
  assert.equal(rest.headers['cache-control'], 'no-store');
  assert.equal(rest.body.error, 'CATALOG_BUSY');
  calls.done();
});

test('HTTP 200 with an exhausted external lookup cannot be served as a genuine miss', async () => {
  const q = 'blue water bottle';
  const upstream = nock(base).post('/agent/v2/products/search').query(true)
    .reply(200, { success: true, products: [], total: 0, metadata: {
      external_seed_skip_reason: 'query_timeout', external_seed_query_timeout: false } })
    .post('/agent/v2/products/search').query(true).reply(403, {});
  const result = await search(q);
  assert.equal(result.isError, true, JSON.stringify(result).slice(0, 220));
  const error = JSON.parse(result.content[0].text).error;
  assert.equal(error.code, 'CATALOG_SEARCH_TIMEOUT');
  assert.equal(error.retriable, true);
  assertRefusal(await search(q));
  upstream.done();
});

test('a partial page preserves measured work, marks the timeout and stays out of the search cache', async () => {
  const q = 'aluminum camping lantern';
  const upstream = nock(base).post('/agent/v2/products/search').query(true)
    .reply(200, { success: true, products: [{ title: q, product_id: 'lantern', merchant_id: 'm1', price: 12, currency: 'USD' }],
      total: 1, metadata: { external_seed_cache_status: 'query_timeout', external_seed_rows_fetched: 99,
        external_seed_rows_built: 2, route_health: { external_seed_query_timeout: false } } })
    .post('/agent/v2/products/search').query(true).reply(403, {});
  const wire = await search(q);
  const result = wire.structuredContent || JSON.parse(wire.content[0].text);
  assert.equal(result.products?.length, 1, JSON.stringify(result).slice(0, 260));
  assert.equal(result.metadata.external_seed_query_timeout, true);
  assert.equal(result.metadata.route_health.external_seed_query_timeout, true);
  assert.equal(result.metadata.external_seed_rows_fetched, 99);
  assert.equal(result.metadata.external_seed_rows_built, 2);
  assertRefusal(await search(q));
  upstream.done();
});
