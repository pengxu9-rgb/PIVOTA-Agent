'use strict';

// The comparison through the real /mcp search, from a mocked upstream page.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const base = 'https://catalog-compare.example';
const path = '/agent/v2/products/search';
const { server, port } = holdLoopbackPort();

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', COMMERCE_READ_CACHE_ENABLED: '0',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'catalog-service-fixture',
  MCP_GENERAL_CATALOG_SEARCH_ENABLED: '1', CATALOG_MATCH_COMPARISON_SAMPLE: '1',
  SELF_INVOKE_BASE: 'http://127.0.0.1:' + port,
});
delete process.env.PUBLIC_READ_MCP_ENABLED;
delete process.env.DATABASE_URL;
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);

const logger = require('../src/logger');
const lines = [], info = logger.info;
logger.info = function (line, ...rest) {
  if (line?.event === 'catalog_match_comparison') lines.push(line);
  return info.call(this, line, ...rest);
};
server.on('request', require('../src/server'));
test.beforeEach(() => { lines.length = 0; });
test.afterEach(() => nock.cleanAll());
test.after(() => {
  logger.info = info;
  nock.enableNetConnect();
  server.close();
  server.closeAllConnections();
});

async function search(query, products) {
  nock(base).post(path).query(true).reply(200, { status: 'success', success: true, products, total: products.length, has_more: false });
  const { body } = await requestTo(server).post('/mcp').send({ jsonrpc: '2.0', method: 'tools/call', id: 1,
    params: { name: 'search_catalog', arguments: { query, market: 'US' } } }).expect(200);
  const early = lines.length;
  for (let i = 0; i < 80 && !lines.length; i++) await new Promise(done => setTimeout(done, 100));
  return { page: body.result.structuredContent || JSON.parse(body.result.content[0].text), early, line: lines[0] };
}

const row = (id, title, label, extra = {}) => ({ product_id: id, merchant_id: 'm1', title, brand: 'Harbor', source: 'external_seed',
  price: 20, currency: 'USD', in_stock: true, snapshot_id: 'r', variant_count: 1,
  variants: [{ variant_id: id + 'v', title: label, price: 20, currency: 'USD', snapshot_id: 'r' }], ...extra });

test('rows the old ranker removes from the page are still compared', async () => {
  const query = 'Unseen Garment #02 Large';
  const wrong = row('p1', query, 'Black / Petite L'), right = row('p2', query, 'Large');
  const alone = await search(query, [wrong]);
  assert.ok(!alone.page.products?.some(p => p.product_id === 'p1'));
  assert.equal(alone.early, 0);
  assert.ok(alone.line, 'no comparison was logged');
  assert.equal(alone.line.compared, 1);
  assert.equal(alone.line.disagreed, 1);
  assert.deepEqual(alone.line.totals, { other_named: 1 });
  assert.equal(alone.line.stop_changes, true);
  assert.equal(alone.line.action, 'miss');

  lines.length = 0;
  const both = await search(query, [wrong, right]);
  assert.equal(both.line.compared, 2);
  assert.equal(both.line.disagreed, 1);
  assert.deepEqual(both.line.totals, { other_named: 1, named_named: 1 });
  assert.equal(both.line.stop_changes, false);
  assert.equal(both.line.action, 'named_only');
});

test('a listing named by the shop\'s option list, or by nine complete rows, is logged as named', async () => {
  const listed = row('p1', 'Tee', 'Black / M', { variant_count: 30,
    variants: [['1', 'Black / M'], ['2', 'White / M']].map(([variant_id, title]) => ({ variant_id, title, price: 20, currency: 'USD', snapshot_id: 'r' })),
    listed_options: { v: 2, all_values_seen: true, options: [{ name: 'Color', values: ['Black', 'White'] }, { name: 'Size', values: ['S', 'M'] }],
      variants: { 1: ['Black', 'M'], 2: ['White', 'M'] } } });
  // The served card keeps 8 of these 9. Production decided on all of them.
  const nine = row('p1', 'Garment', '', { variant_count: 9,
    variants: Array.from({ length: 9 }, (_, i) => '#0' + (i + 1) + ' Fig').map((title, i) => ({ variant_id: 's' + i, title,
      price: 20, currency: 'USD', snapshot_id: 'r' })) });
  for (const [query, product] of [['Harbor Tee Black M', listed], ['Harbor Garment #09 Fig', nine]]) {
    lines.length = 0;
    const { line } = await search(query, [product]);
    assert.ok(line, 'no comparison was logged');
    assert.match(Object.keys(line.totals).join(), /^named_[a-z]+$/, String(product.variant_count));
    if (product === listed) assert.equal(line.disagreed, 0);
  }
});
