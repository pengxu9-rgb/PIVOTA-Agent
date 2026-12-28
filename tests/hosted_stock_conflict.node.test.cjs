'use strict';
const { before, test } = require('node:test');
const assert = require('node:assert/strict');

let proof, rank, catalogItemsOf, createHostShopifyCatalogClient;
before(async () => {
  proof = await import('../mcp-server/src/catalogOptionProof.js');
  rank = await import('../mcp-server/src/hostedCrossSourceRank.js');
  ({ catalogItemsOf } = await import('../mcp-server/src/globalCatalogServeDoor.js'));
  ({ createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js'));
});

const query = 'blue silicone swim cap';
const context = { query, market: 'US', currency: 'USD' };
const own = { title: query, in_stock: true, price: 19, currency: 'USD' };
function variant(id, extra = {}) {
  return {
    id: 'gid://shopify/ProductVariant/' + id, title: 'Default Title', seller: { domain: 'shop.example' },
    url: 'https://shop.example/products/cap?variant=' + id,
    price: { amount: 1900, currency: 'USD' }, availability: { available: true }, ...extra,
  };
}

// Inspect the actual adapter projection. A dropped stock field must still prevent
// both an ordinary comparison and transaction priority, without hiding the row.
async function adapt(parent, ...variants) {
  const product = { id: 'gid://shopify/Product/1001', title: query, variant_count: variants.length, variants, ...parent };
  const client = createHostShopifyCatalogClient({
    env: {}, profileUrl: 'https://agent.example/.well-known/ucp-agent',
    fetchImpl: async () => ({ status: 200, json: async () => ({
      result: { structuredContent: { ucp: { status: 'success' }, products: [product] } },
    }) }),
  });
  return client.search({ ...context, includeBrand: true });
}

const observations = [
  ['backorder', { currentlyNotInStock: true }],
  ['backorder alias', { currently_not_in_stock: true }],
  ['zero quantity', { quantityAvailable: 0 }],
  ['quantity alias', { quantity_available: 0 }],
  ['unavailable', { availableForSale: false }],
  ['stock count', { stockQuantity: 0 }],
  ['stock status', { stockStatus: 'sold_out' }],
  ['nested inventory', { availability: { available: true, inventory: { quantity: 0 } } }],
  ['nested commerce stock', { commerce_facts_v1: { inventory: { available: false } } }],
  ['nested commerce backorder', { commerceFactsV1: { availability: { currentlyNotInStock: true } } }],
];

for (const [name, conflict] of observations) {
  test('upstream ' + name + ' vetoes an exact listing on both sources', async () => {
    for (const [parent, fields] of [[conflict, {}], [{}, conflict]]) {
      const products = await adapt(parent, variant(123456, fields));
      const rows = catalogItemsOf(products, { ...context, compare: true });
      assert.equal(rows.length, 1);
      assert.equal(rank.crossSourceNote(query, [], rows), '');
      assert.equal(rank.transactionPriority(rows[0]), 0);
    }
    assert.equal(rank.crossSourceNote(query, [{ ...own, ...conflict }], []), '');
  });
}

test('positive stock evidence still permits both comparisons', async () => {
  const positive = { currentlyNotInStock: false, currently_not_in_stock: false, quantityAvailable: 3,
    availableForSale: true, stockQuantity: 1, stockStatus: 'in_stock', inventory: { quantity_available: 2 } };
  const rows = catalogItemsOf(await adapt(positive, variant(123456, positive)), { ...context, compare: true });
  assert.match(rank.crossSourceNote(query, [], rows), /shopify_catalog_results row 1/);
  assert.equal(rank.transactionPriority(rows[0]), 2);
  assert.match(rank.crossSourceNote(query, [{ ...own, ...positive }], []), /products row 1/);
});

test('a backordered sibling cannot deny evidence for an independent option', async () => {
  const [product] = await adapt({}, variant(123456), variant(123457, { currentlyNotInStock: true }));
  assert.equal(proof.rankEvidenceIntact(product, product.variants[0]), true);
  assert.equal(proof.rankEvidenceIntact(product, product.variants[1]), false);
});

test('stock evidence must be explicit and correctly typed when supplied', () => {
  for (const key of ['currentlyNotInStock', 'currently_not_in_stock']) {
    for (const value of [null, 0, 'false', true]) assert.equal(proof.stockConflict({ [key]: value }), true);
  }
  for (const key of ['quantityAvailable', 'quantity_available', 'stockQuantity']) {
    for (const value of [null, true, '1', 1.5, -1, 0, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(proof.stockConflict({ [key]: value }), true);
    }
  }
});

test('stock traversal is bounded and restricted to known stock containers', () => {
  const cycle = {};
  cycle.availability = cycle;
  assert.equal(proof.stockConflict(cycle), true);
  let deep = {};
  for (let i = 0; i < 1000; i++) deep = { inventory: deep };
  assert.equal(proof.stockConflict(deep), true);
  assert.equal(proof.stockConflict({ variants: [cycle], description: deep }), false);
  assert.equal(proof.stockConflict({ inventory: { availability: { available: true } } }), true);
});
