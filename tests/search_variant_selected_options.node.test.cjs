'use strict';

// A backend search row can carry a variant's options beside the variant or
// inside variant_attributes. Both must reach the policy step and the answer.
const assert = require('node:assert/strict');
const test = require('node:test');
const nock = require('nock');
const request = require('supertest');

const base = 'https://variant-origin.example';
Object.assign(process.env, { NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', LOG_LEVEL: 'silent',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'fixture' });
for (const name of ['DATABASE_URL', 'MCP_GENERAL_CATALOG_SEARCH_ENABLED']) delete process.env[name];
const policy = require('../src/findProductsMulti/policy');
const applyPolicy = policy.applyFindProductsMultiPolicy;
const seen = [];
policy.applyFindProductsMultiPolicy = args => { seen.push(...(args.response?.products || [])); return applyPolicy(args); };
const server = require('./_support/loopbackServer.cjs').serverFor(require('../src/server'));

test.before(() => { nock.disableNetConnect(); nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/); });
test.after(() => { server.close(); nock.cleanAll(); nock.enableNetConnect(); });

test('a search variant keeps its options wherever the backend put them', async () => {
  const black = [{ name: 'Color', value: 'Black' }], blue = [{ name: 'Color', value: 'Blue' }];
  const variants = [
    { variant_id: 'v1', title: 'One', selected_options: black },
    { variant_id: 'v2', title: 'Two', variant_attributes: { selected_options: blue } },
    { variant_id: 'v3', title: 'Three', selected_options: black, variant_attributes: { selected_options: blue } },
    { variant_id: 'v4', title: 'Four', selected_options: 'Black' },
  ].map(v => ({ ...v, price: 20, currency: 'USD' }));
  // Enough rows that the answer is a page, not a question.
  const products = [...Array(12)].map((_, i) => ({ product_id: 'p' + i, merchant_id: 'external_seed', source: 'external_seed',
    title: 'Steel Water Bottle ' + i, price: 20, currency: 'USD', in_stock: true, variants }));
  nock(base).post(/\/agent\/v2\/products\/search/).reply(200, { status: 'success', total: 12, products });
  const { body } = await request(server).post('/agent/shop/v1/invoke')
    .send({ operation: 'find_products_multi', payload: { search: { query: 'stainless steel water bottle' } } }).expect(200);
  for (const [where, product] of [['policy step', seen[0]], ['answer', body.products[0]]]) {
    assert.deepEqual(product.variants.map(v => v.selected_options), [black, blue, blue, undefined], where);
  }
});
