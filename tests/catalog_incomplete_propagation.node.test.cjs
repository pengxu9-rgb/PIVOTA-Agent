'use strict';

// Exercise the actual /mcp cache, invoke normalization and optional expansion.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const base = 'https://catalog-guard.example';
const path = '/agent/v2/products/search';
const { server, port } = holdLoopbackPort();

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', COMMERCE_READ_CACHE_ENABLED: '1',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'catalog-service-fixture',
  FIND_PRODUCTS_MULTI_SECOND_STAGE_EXPANSION_MODE: 'aggressive', MCP_GENERAL_CATALOG_SEARCH_ENABLED: '0',
  SELF_INVOKE_BASE: 'http://127.0.0.1:' + port,
});
delete process.env.PUBLIC_READ_MCP_ENABLED;
delete process.env.DATABASE_URL;
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);
server.on('request', require('../src/server'));
const lane = require('./_support/laneAnswers.cjs').recordLaneAnswers(server);
test.afterEach(() => nock.cleanAll());
test.after(() => {
  nock.enableNetConnect();
  server.close();
  server.closeAllConnections();
});

async function search(query) {
  const { body } = await requestTo(server).post('/mcp').send({
    jsonrpc: '2.0', method: 'tools/call', id: 1,
    params: { name: 'search_catalog', arguments: { query } },
  }).expect(200);
  return body.result.structuredContent || JSON.parse(body.result.content[0].text);
}

function product(id) {
  return { product_id: id, merchant_id: 'm2', title: 'USB hub', price: 10, currency: 'USD' };
}

test('an overloaded nested primary is terminal and never cached or expanded', async () => {
  const query = 'usb hub nested probe';
  const upstream = nock(base).post(path).query(true).reply(200, {
    ok: true, metadata: { external_seed_query_timeout: false }, data: {
      products: [], metadata: { route_health: { external_seed_budget_reason: 'agent_capacity' } },
    },
  }).post(path).query(true).reply(403, {});
  assert.equal((await search(query)).error?.code, 'CATALOG_BUSY');
  assert.equal((await search(query)).error?.code, 'CATALOG_ACCESS_DENIED');
  upstream.done();
});

for (const [suffix, secondary, skip, reason] of [
  ['empty', { products: [], metadata: { external_seed_query_timeout: true,
    external_seed_budget_reason: 'sql_timeout' } }, 'query_timeout', 'sql_timeout'],
  ['nested', { ok: true, data: { products: [product('usb_b')], metadata: {
    route_health: { external_seed_skip_reason: 'overloaded', external_seed_budget_reason: 'capacity' },
  } } }, 'overloaded', 'capacity'],
  ['duplicate', { products: [product('usb_a')], metadata: { external_seed_incomplete: true,
    external_seed_budget_reason: 'build_incomplete', primary_lane: 'wrong_lane' } }, 'build_incomplete', 'build_incomplete'],
]) {
  test('incomplete ' + suffix + ' expansion keeps primary products and prevents cache replay', async () => {
    const query = 'usb hub expansion probe';
    const upstream = nock(base).post(path).query(true).reply(200, {
      products: [product('usb_a')], total: 1,
      metadata: { external_seed_rows_fetched: 12, route_health: { external_seed_query_timeout: false } },
    }).post(path).query(true).reply(200, secondary).post(path).query(true).reply(403, {});
    const result = await search(query);
    assert.ok(result.products?.some(p => p.product_id === 'usb_a'));
    if (suffix === 'nested') assert.ok(result.products.some(p => p.product_id === 'usb_b'));
    assert.equal(result.metadata.external_seed_incomplete, true, 'the partner is told the page is partial');
    assert.equal(result.metadata.external_seed_skip_reason,
      { query_timeout: 'query_timeout', overloaded: 'overloaded', build_incomplete: 'source_unavailable' }[skip]);
    const { metadata } = lane.last;
    assert.equal(metadata.external_seed_rows_fetched, 12);
    assert.notEqual(metadata.primary_lane, 'wrong_lane');
    for (const state of [metadata, metadata.route_health]) {
      assert.equal(state.external_seed_incomplete, true);
      assert.equal(state.external_seed_query_timeout, skip === 'query_timeout');
      assert.equal(state.external_seed_skip_reason, skip);
      assert.equal(state.external_seed_budget_reason, reason);
    }
    assert.equal((await search(query)).error?.code, 'CATALOG_ACCESS_DENIED');
    upstream.done();
  });
}

test('healthy expanded results stay cacheable and never promote row-level diagnostics', async () => {
  const query = 'usb hub expansion probe';
  const upstream = nock(base).post(path).query(true).reply(200, {
    products: [product('usb_a')], total: 1,
  }).post(path).query(true).reply(200, {
    products: [{ ...product('usb_b'), metadata: { external_seed_skip_reason: 'overloaded' } }],
  });
  for (let i = 0; i < 2; i++) {
    const result = await search(query);
    assert.ok(result.products?.some(p => p.product_id === 'usb_b'));
    assert.equal(result.metadata.external_seed_incomplete, undefined);
  }
  upstream.done();
});

test('unbudgeted timeouts retain the original empty-page status', () => {
  const { guardedSeed } = require('../src/services/guardedSeed');
  const { emptySeedFailure } = require('../src/services/catalogDiscovery');
  const metadata = { external_seed_query_timeout: true };
  assert.equal(guardedSeed(metadata), false);
  assert.equal(emptySeedFailure('find_products', { success: false, products: [], metadata }), 'timeout');
  assert.equal(guardedSeed({ route_health: { ...metadata, external_seed_budget_reason: 'deadline' } }), true);
});
