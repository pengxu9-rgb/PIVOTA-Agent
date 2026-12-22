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
delete process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED;
// Throw from a non-catalog dependency after a successful primary response.
const policy = require('../src/findProductsMulti/policy');
const originalPolicy = policy.applyFindProductsMultiPolicy;
let dependencyFailure;
policy.applyFindProductsMultiPolicy = (...args) => {
  if (dependencyFailure) throw dependencyFailure;
  return originalPolicy(...args);
};
const app = require('../src/server');
policy.applyFindProductsMultiPolicy = originalPolicy;
const ingress = require('./_support/loopbackServer.cjs').serverFor(app);
let server, lane;
test.before(async () => {
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);
  server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  lane = require('./_support/laneAnswers.cjs').recordLaneAnswers(server);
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
  assert.equal(result.structuredContent, undefined);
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
    error: { details: { error: 'TEMPORARY_UNAVAILABLE', code: 'CATALOG_BUSY', message: 'private-response' } },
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

test('unrelated 401/403 in the search policy is a safe 502, never a catalog denial', async t => {
  t.after(() => { dependencyFailure = null; });
  for (const status of [401, 403]) {
    const q = 'linen tea towel';
    const upstream = nock(base).persist().post('/agent/v2/products/search').query(true)
      .reply(200, { products: [{ product_id: 'test', title: q, price: 3, currency: 'USD' }], total: 1 });
    dependencyFailure = Object.assign(new Error('private-response'), { response: { status, data: 'private-response' } });
    const r = await request(ingress).post('/agent/shop/v1/invoke')
      .send({ operation: 'find_products_multi', payload: { search: { query: q, market: 'US' } } }).expect(502);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.deepEqual(r.body, { success: false, error: 'SEARCH_DEPENDENCY_UNAVAILABLE', retriable: true });
    upstream.done();
    nock.cleanAll();
  }
});

const ordinaryBusy = { error: { details: { error: 'TEMPORARY_UNAVAILABLE' } } };
test('a generic busy database preserves the REST soft fallback, only credential busy is terminal', async () => {
  for (const op of ['find_products', 'find_products_multi']) {
    assert.equal(catalogDenial(op, 503, ordinaryBusy), null);
    assert.equal(catalogDenial(op, 503, { detail: ordinaryBusy.error.details }), null);
    assert.equal(catalogDenial(op, 503, { detail: { ...ordinaryBusy.error.details, code: 'CATALOG_BUSY' } }), 503);
  }
  const upstream = nock(base).persist().post('/agent/v2/products/search').query(true).reply(503, ordinaryBusy);
  const r = await request(ingress).post('/agent/shop/v1/invoke')
    .send({ operation: 'find_products_multi', payload: { search: { query: 'small mixing bowl' } } }).expect(200);
  assert.deepEqual(r.body.products, []);
  assert.doesNotMatch(JSON.stringify(r.body), /CATALOG_BUSY/);
  upstream.done();
});

test('a busy optional expansion preserves the authorized primary page', async () => {
  const upstream = nock(base).post('/agent/v2/products/search').query(true)
    .reply(200, { products: [{ title: 'USB hub', product_id: 'usb_a', merchant_id: 'm2', price: 10, currency: 'USD' }], total: 1 })
    .post('/agent/v2/products/search').query(true).reply(503, ordinaryBusy);
  const result = await search('usb hub expansion probe');
  assert.notEqual(result?.isError, true);
  assert.match(JSON.stringify(result), /usb_a/);
  upstream.done();
});

test('REST and UCP report the same empty external timeout as MCP, without a clarification', async t => {
  process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = '1';
  t.after(() => { delete process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED; });
  const upstream = nock(base).post('/agent/v2/products/search').query(true).times(2)
    .reply(200, { products: [], total: 0, metadata: { external_seed_cache_status: 'query_timeout' } });
  const query = 'teal mixing bowl';
  const r = await request(ingress).post('/agent/shop/v1/invoke')
    .send({ operation: 'find_products_multi', payload: { search: { query } } }).expect(504);
  assert.deepEqual(r.body, { success: false, error: 'CATALOG_SEARCH_TIMEOUT', retriable: true });
  assert.equal(r.headers['cache-control'], 'no-store');
  const ucp = await search(query, true);
  assert.equal(ucp?.isError, true);
  const error = JSON.parse(ucp.content[0].text).error;
  assert.equal(error.code, 'CATALOG_SEARCH_TIMEOUT');
  assert.deepEqual(ucp.structuredContent.error, error);
  assert.ok(error.message);
  assert.equal(ucp.structuredContent.retriable, true);
  assert.equal(error.retriable, true);
  upstream.done();
});

test('a final currency filter that empties a partial page still reports the timeout', async () => {
  const q = 'steel camping lantern';
  const upstream = nock(base).post('/agent/v2/products/search').query(true)
    .reply(200, { products: [{ product_id: 'uk', merchant_id: 'store', title: q, price: 20, currency: 'GBP' }],
      total: 1, metadata: { external_seed_query_timeout: true } });
  const r = await request(ingress).post('/agent/shop/v1/invoke')
    .send({ operation: 'find_products_multi', payload: { search: { query: q, market: 'US' } } }).expect(504);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.deepEqual(r.body, { success: false, error: 'CATALOG_SEARCH_TIMEOUT', retriable: true });
  upstream.done();
});

test('deferred removal of the last product cannot restore a cached HTTP 200', async () => {
  const { installInvokeEgress } = require('../src/invokeEgress');
  let done;
  const sent = new Promise(resolve => { done = resolve; });
  const res = { statusCode: 200, json: done, setHeader(key, value) { this[key] = value; } };
  installInvokeEgress(res, { operation: 'find_products_multi' }, {
    finalize: async body => ({ ...body, products: [] }),
  });
  res.json({ products: [{ product_id: 'gone' }], metadata: { external_seed_query_timeout: true } });
  assert.deepEqual(await sent, { success: false, error: 'CATALOG_SEARCH_TIMEOUT', retriable: true });
  assert.equal(res.statusCode, 504);
  assert.equal(res['Cache-Control'], 'no-store');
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
  assert.equal(result.metadata.external_seed_incomplete, true, 'the partner is told the page is partial');
  assert.equal(result.metadata.external_seed_skip_reason, 'query_timeout');
  const { metadata } = lane.last;
  assert.equal(metadata.external_seed_query_timeout, true);
  assert.equal(metadata.route_health.external_seed_query_timeout, true);
  assert.equal(metadata.external_seed_rows_fetched, 99);
  assert.equal(metadata.external_seed_rows_built, 2);
  assertRefusal(await search(q));
  upstream.done();
});

test('empty guarded results reach REST as busy without timeout, negative caching or retry', async () => {
  const query = 'charcoal glazed serving platter';
  for (const reason of ['overloaded', 'source_unavailable', 'build_incomplete']) {
    const upstream = nock(base).post('/agent/v2/products/search').query(true)
      .reply(200, { products: [], total: 0, metadata: { external_seed_incomplete: true, external_seed_skip_reason: reason } });
    const r = await request(ingress).post('/agent/shop/v1/invoke')
      .send({ operation: 'find_products_multi', payload: { search: { query } } }).expect(503);
    assert.equal(r.body.error, 'CATALOG_BUSY');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['retry-after'], '1');
    upstream.done();
  }
});
