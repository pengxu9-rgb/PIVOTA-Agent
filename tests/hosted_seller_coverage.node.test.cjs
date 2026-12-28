'use strict';
const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHostedCatalogReader } = require('../src/services/hostedCatalogReader');
const { noteGone, resetForTests } = require('../src/services/storefrontProductPage');

let adapter, door, rank, store;
before(async () => {
  adapter = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  rank = await import('../mcp-server/src/hostedCrossSourceRank.js');
  store = await import('../mcp-server/src/hostedStoreCheck.js');
});

const request = 'ceramic mixing bowl';
const a = 'first.example', b = 'second.example', c = 'third.example', d = 'fourth.example';
const extra = 'Large ' + request;
const price = { amount: 2100, currency: 'USD' };

// Exercise the real catalog projection and hosted reader. Both transports are local.
async function check(rows, { query = request, allowed = () => true, topK = 3, activeK, lateK, rankOn = true, change, answer } = {}) {
  const products = rows.map(([domain, title = request, fields, parent], i) => {
    const id = 560001 + i;
    return { title, id: 'gid://shopify/Product/' + id, variant_count: 1, ...parent, variants: [{
      id: 'gid://shopify/ProductVariant/' + id, seller: { domain }, title: 'Default Title',
      url: 'https://' + domain + '/products/listing-' + id + '?variant=' + id,
      price, availability: { available: true }, ...fields,
    }] };
  });
  const supplier = adapter.createHostShopifyCatalogClient({
    env: {}, profileUrl: 'https://agent.example/profile',
    fetchImpl: async () => ({ status: 200, json: async () => ({
      result: { structuredContent: { ucp: { status: 'success' }, products } },
    }) }),
  });
  const context = { query, market: 'US', currency: 'USD', includeBrand: true, limit: 10 };
  const items = door.catalogItemsOf(await supplier.search(context),
    { ...context, observedAt: new Date().toISOString(), compare: true });
  change?.(items);
  const original = JSON.stringify(items);
  const calls = [], verified = new WeakSet();
  const env = { LIST_ROW_PRICE_AS_OF: 'on', SERVE_LIVE_MERCHANT_PRICE: 'true',
    UCP_LIVE_SEARCH_READ: 'enforce', UCP_LIVE_SEARCH_READ_TOP_K: String(topK), UCP_LIVE_SEARCH_READ_BUDGET_MS: '600' };
  const reader = createHostedCatalogReader({
    env,
    hostGate: { admit() {} },
    ucpClient: {
      async discoverEndpoint(origin) { return { status: 200, mcpEndpoint: origin + '/api/ucp/mcp' }; },
      async lookupCatalog(endpoint, args) {
        const host = new URL(endpoint).hostname;
        calls.push({ host, args });
        if (lateK !== undefined) env.UCP_LIVE_SEARCH_READ_TOP_K = String(lateK);
        const payload = { products: args.ids.map(id => ({
          handle: 'listing-' + id.split('/').at(-1), variants: [{ id, price, availability: { available: true } }],
        })) };
        return { ok: true, status: 200, response: { result: { structuredContent: answer ? answer(host, payload) : payload } } };
      },
    },
  });
  if (activeK !== undefined) env.UCP_LIVE_SEARCH_READ_TOP_K = String(activeK);
  const result = await store.checkHostedOptions(items, {
    now: Date.now, deadline: Date.now() + 600, reader, allowed, verified,
    ...(rankOn && { priority: rank.transactionPriority, readTie: rank.canDiversifyRead }),
  });
  assert.equal(JSON.stringify(items), original);
  const positions = calls.flatMap(({ host, args }) => args.ids.map(id => {
    const index = Number(id.split('/').at(-1)) - 560001;
    assert.equal(host, rows[index][0]);
    assert.deepEqual(args, { ids: args.ids, context: { address_country: 'US' } });
    return index + 1;
  })).sort();
  assert.ok(positions.length <= Math.min(topK, 3));
  if (result) {
    assert.deepEqual(result.map(row => row.product_url), items.map(row => row.product_url));
    assert.ok(result.every(row => !row.buy_status && !row.store_check));
  }
  return { positions, result, hint: result ? rank.transactionNote(query, [], result, verified) : '' };
}

test('a later exact listing reaches its own merchant when a repeated seller has weaker support', async () => {
  const rows = [[a], [a, extra], [b], [d, extra], [c]];
  const { positions, result, hint } = await check(rows, { answer(host, payload) {
    if (host === a) return { ...payload, error: true };
    if (host === b) payload.products[0].variants[0].availability.available = false;
    return payload;
  } });
  assert.deepEqual(positions, [1, 3, 5]);
  assert.deepEqual(result.map(r => r.catalog_variants[0].store_check?.in_stock),
    [undefined, undefined, false, undefined, true]);
  assert.match(hint, /shopify_catalog_results row 5 for the exact search name/);
  assert.doesNotMatch(hint, /row [1-4]|Matching words/);
  assert.deepEqual((await check(rows, { topK: 2 })).positions, [1, 3]);
  assert.deepEqual((await check(rows, { allowed: () => false })).positions, []);
});

test('keep the better supported of two repeats even when it appears last', async () => {
  for (const title of ['Another item', extra]) {
    for (const rows of [[[a], [a, title], [b], [c]], [[a], [b, title], [b], [c]]]) {
      assert.deepEqual((await check(rows)).positions, [1, 3, 4]);
    }
  }
});

test('protect a proven buyer option over an unbound title and retain the product order', async () => {
  const query = request + ' blue';
  const bound = host => [host, request,
    { title: 'Blue', options: [{ name: 'Color', label: 'Blue' }] },
    { options: [{ name: 'Color', values: [{ label: 'Blue' }] }] }];
  const rows = [[a, query], bound(a), [b, query], [c, query]];
  const { positions, result } = await check(rows, { query });
  assert.deepEqual(positions, [1, 2, 3]);
  assert.equal(result[1].matched_shopify_variant_id, 'gid://shopify/ProductVariant/560002');
  assert.equal(result[3].matched_shopify_variant_id, undefined);
  assert.deepEqual((await check([...rows, bound(d)], { query })).positions, [1, 3, 5]);
});

test('a replacement needs the intact option with positive stock and price', async () => {
  const rows = [[a], [a], [b]];
  for (const fields of [{ availability: null }, { price: null }, { price: { ...price, amount: 0 } },
    { availability: { available: false } }, { quantityAvailable: 0 }, { title: 'Red' }]) {
    const options = [...rows, [c, request, fields]];
    assert.deepEqual((await check(options)).positions, [1, 2, 3]);
    assert.deepEqual((await check([...options, [d]])).positions, [1, 3, 5]);
  }
  assert.deepEqual((await check([...rows, [c, request, { availability: null }]], {
    change(items) { items[3].catalog_variants[0].catalog_available = true; },
  })).positions, [1, 2, 3]);
});

test('a known removed page cannot invalidate a store batch or use a slot', async t => {
  t.after(resetForTests);
  noteGone('https://' + a + '/products/listing-560002.json', 410);
  const { positions, result } = await check([[a], [a], [b], [c, 'Another item']]);
  assert.deepEqual(positions, [1, 3, 4]);
  assert.deepEqual(result.map(r => r.catalog_variants[0].store_check?.in_stock), [true, undefined, true, true]);
});

test('a cached reader applies a lowered cap across all stores before planning', async () => {
  const rows = [[a], [a, extra], [b], [c]];
  assert.deepEqual((await check(rows, { activeK: 1 })).positions, [1]);
  assert.deepEqual((await check(rows, { activeK: 2 })).positions, [1, 3]);
  assert.deepEqual((await check(rows, { topK: 1, activeK: 3 })).positions, [1]);
});

test('a limit change inside the first lookup constrains all later merchants in this search', async () => {
  for (const rankOn of [true, false]) {
    const rows = [[a], [b], [c]];
    for (const lateK of [1, 2, 3]) {
      const { positions } = await check(rows, { rankOn, lateK });
      assert.equal(positions.length, lateK);
    }
    // Even a failed two-variant batch consumes two slots.
    const batched = await check([[a], [a], [b]], { rankOn, lateK: 2, answer: () => ({ error: true }) });
    assert.equal(batched.positions.length, 2);
  }
});

test('among equally strong new stores keep the strongest repeat that can be retained', async () => {
  const query = request + ' blue';
  const bound = (host, fields) => [host, request,
    { title: 'Blue', options: [{ name: 'Color', label: 'Blue' }], ...fields },
    { options: [{ name: 'Color', values: [{ label: 'Blue' }] }] }];
  for (const fields of [{ title: 'Default Title' }, { availability: { available: false } }]) {
    const rows = [[a, query], bound(b, fields), [b, query], [c, query], bound(d)];
    assert.deepEqual((await check(rows, { query })).positions, [1, 3, 5]);
  }
});
