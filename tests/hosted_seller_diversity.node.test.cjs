'use strict';
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { rankFixture } = require('./_support/hostedRankScope.cjs');

// Keep bare measurements on the unfiltered route, as in hosted_korean_ranking.
const original = process.env;
process.env = { ...original, SEARCH_BUDGET_REQUIRE_MARKER: '1' };
after(() => { process.env = original; });

let door, proof;
before(async () => {
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  proof = await import('../mcp-server/src/catalogOptionProof.js');
});

const agent = 'agent_0123456789abcdef';
const query = 'stainless steel measuring spoons';
const longer = 'Nested ' + query;
const iso = '2026-12-26T00:00:00.000Z';
async function run(inputs, { enabled = true, topK = 3, respond = c => c, access = true, text = query } = {}) {
  const env = {
    SHOPIFY_GLOBAL_CATALOG_HOSTED_TRANSACTION: enabled ? '1' : '0',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ: '1', SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: '1',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: agent, SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent,
    ...rankFixture(Date.parse(iso)), MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
  };
  const auth = { auth_mode: 'mcp_oauth', hostedAgentId: () => agent, activeCatalogTesterId: () => access ? agent : null };
  const products = inputs.map(([domain, title = query, fields = {}, extra = {}, sibling], i) => {
    const number = 123451 + i;
    const product = { id: 'gid://shopify/Product/' + number, title, variant_count: 1, ...extra, variants: [{
      id: 'gid://shopify/ProductVariant/' + number, title: 'Default Title', seller: { domain },
      url: 'https://' + domain + '/products/p-' + number + '?variant=' + number + '&shclid=tracking',
      availability: { available: true }, price: { currency: 'USD', amount: 1900 }, ...fields,
    }] };
    if (sibling) {
      product.variant_count = 2;
      product.variants[0].title = 'Green';
      product.variants.push({ ...product.variants[0], id: 'gid://shopify/ProductVariant/234567', title: 'Blue',
        url: product.variants[0].url.replace('variant=' + number, 'variant=234567'), ...sibling });
    }
    proof.observeProduct(product, product, { source: door.SERVE_SOURCE, market: 'US', currency: 'USD' });
    return product;
  });
  const before = JSON.stringify(products), reads = [], batches = [];
  let searches = 0;
  const serve = door.createGlobalCatalogServe({
    env, now: () => Date.parse(iso), search() { searches++; return products; }, log: { info() {} },
    getHostedReader: () => ({ topK, liveBudgetMs: 600, read(cards, market, ms) {
      batches.push({ market, ms, cards });
      reads.push(...cards.map(c => c.source_variant_id));
      return cards.map(c => respond({ ...c, price: 19, price_source: 'merchant_live', price_as_of: iso,
        live_read: { status: 'verified', market, currency: 'USD', checked_at: iso,
          variant_id: c.source_variant_id, variant_in_stock: true } })).filter(Boolean);
    } }),
  });
  const primary = { success: true, status: 'success', products: [] };
  const view = door.globalCatalogServeSurface({ tools: [], callTool: () => primary }, { serve, invokeContext: () => auth });
  const response = await view.callTool('search_catalog', { query: text, market: 'US', page: 1 });
  assert.equal(JSON.stringify(products), before);
  assert.equal(searches, 1); // Catalog enrollment is separate from the extra merchant read.
  assert.ok(reads.length <= Math.min(3, topK));
  for (const { market, ms, cards } of batches) {
    assert.equal(market, 'US');
    assert.ok(ms > 0 && ms <= 600);
    assert.ok(cards.every(c => !c.destination_url.includes('?')));
  }
  return { response, reads, batches };
}

const a = 'first.example', alias = 'www.' + a, b = 'second.example', c = 'third.example';

test('a seller refusal leaves room to verify the fourth listing at a distinct store', async () => {
  const inputs = [[a], [alias], [b], [c]];
  const { response, reads } = await run(inputs, { respond: card => card.source_variant_id === '123454' ? card : null });
  assert.deepEqual(reads, ['123451', '123453', '123454']);
  assert.deepEqual(response.shopify_catalog_results.map(r => r.merchant_domain), [a, alias, b, c]);
  assert.deepEqual(response.shopify_catalog_results.map(r => r.catalog_variants[0].store_check?.in_stock),
    [undefined, undefined, undefined, true]);
  assert.match(response.shopify_catalog_note, /shopify_catalog_results row 4/);
  assert.ok(response.shopify_catalog_results.every(r => !r.matched_shopify_variant_id && !r.buy_status));
});

test('a mixed-script measurement can diversify weak reads without making a match claim', async () => {
  for (const text of ['2m HDMI高清线', 'HDMI 케이블 2m', '2m HDMIケーブル']) {
    const inputs = [[a, 'HDMI cable 4K'], [b, '2m HDMI cable'], [a, 'HDMI cable 10ft'],
      [c, 'Braided 2m (6.6ft) HDMI cable']];
    const { response, reads } = await run(inputs, { text });
    assert.deepEqual(reads, ['123451', '123452', '123454'], text);
    assert.equal(response.shopify_catalog_results[3].catalog_variants[0].store_check.in_stock, true);
    assert.doesNotMatch(response.shopify_catalog_note, /Store-checked|Matching words only|Inspect .* row/);
  }
});

test('a weak seller tie requires both complete tokens and an intact observation', async () => {
  const same = [[a, 'Type C'], [b, 'Cable'], [a, 'Adapter']];
  for (const [text, other] of [
    ['HDMI 케이블 2m', [c, 'HDMI 12m cable']],
    ['HDMI 케이블 2m', [c, 'HDMI 1.2m cable']],
    ['HDMI 케이블 2m', [c, 'HDMI 1,2m cable']],
    ['HDMI 케이블 2m', [c, 'HDMI 1/2m cable']],
    ['HDMI 케이블 2m', [c, 'HDMI .2m cable']],
    ['HDMI 케이블 2m', [c, 'HDMI 1·2m cable']],
    ['HDMI 케이블 2m', [c, 'HDMI 1-2m cable']],
    ['Model 737 케이스 2mm', [c, 'Model 737-X 2mm shell']],
    ['HDMI 케이블 2m', [c, 'HDMI 2mm cable']],
    ['HDMI 케이블 2m', [c, 'HDMIX 2m cable']],
    ['HDMI 케이블 2m', [c, 'HDMI 2m cable', { currentlyNotInStock: true }]],
    ['HDMI 케이블 2m', [c, 'HDMI 2m cable', {}, { variant_count: undefined }]],
    ['HDMI 케이블 2m 3개', [c, 'HDMI 2m cable']],
    ['HDMI 케이블 2m ABC', [c, 'HDMI 2m cable']],
    ['케이블 2m', [c, 'HDMI 2m cable']],
    ['HDMI 케이블 2', [c, 'HDMI 2m cable']],
  ]) {
    const { reads } = await run([...same, other], { text });
    assert.deepEqual(reads, ['123451', '123453', '123452'], text);
  }
});

test('one seller with exact and longer titles cannot crowd out another equally supported longer title', async () => {
  const { reads } = await run([[a], [alias, longer], [b, longer], [c, longer]]);
  assert.deepEqual(reads, ['123451', '123453', '123454']);
});

test('a candidate at another seller must be a readable product link before moving forward', async () => {
  const invalid = { url: 'https://' + b + '/collections/new?variant=123453' };
  const { reads } = await run([[a], [alias], [b, query, invalid], [c]]);
  assert.deepEqual(reads, ['123451', '123452', '123454']);
});

test('an impossible first read cannot spend the only slot', async () => {
  const { reads } = await run([[a, query, { url: 'https://' + a + '/collections/new?variant=123451' }], [b]],
    { topK: 1 });
  assert.deepEqual(reads, ['123452']);
});

test('a weaker or conflicting option cannot displace an exact match just to check another seller', async () => {
  for (const alternate of [[c, longer], [c, 'Unrelated bowl'], [c, query, { color: 'Red' }],
    [c, query, {}, { commerce_suppressed: true }], [c, query, {}, { variant_count: undefined }]]) {
    const { reads } = await run([[a], [alias], [b], alternate]);
    assert.deepEqual(reads, ['123451', '123452', '123453']);
  }
});

test('two slots preserve the first exact seller and move the next eligible distinct seller ahead of a repeat', async () => {
  const { reads } = await run([[a], [alias], [b], [c]], { topK: 2 });
  assert.deepEqual(reads, ['123451', '123453']);
});

test('a single store still receives at most two reads including its www alias', async () => {
  const { reads } = await run([[a], [alias], [a], [a]]);
  assert.deepEqual(reads, ['123451', '123452']);
});

test('never split a two-option listing to fill one remaining slot or bypass a malformed sibling link', async () => {
  const group = [b, query, {}, {}, {}];
  const whole = await run([[a], group, [c]]);
  assert.deepEqual(whole.reads, ['123451', '123452', '234567']);
  assert.equal(whole.response.shopify_catalog_results[1].matched_shopify_variant_id, undefined);
  const tooSmall = await run([[a], group, [c]], { topK: 2 });
  assert.deepEqual(tooSmall.reads, ['123451', '123453']);
  const invalid = await run([[a], [b, query, {}, {}, {
    url: 'https://' + b + '/products/p-123452?variant=234567&selling_plan=111',
  }], [c]]);
  assert.deepEqual(invalid.reads, ['123451', '123453']);
  assert.ok(invalid.response.shopify_catalog_results[1].catalog_variants.every(v => !v.store_check));
});

test('without transaction guidance, preserve existing reads and enforce the active tester gate', async () => {
  const inputs = [[a], [a], [b], [c]];
  assert.deepEqual((await run(inputs, { enabled: false })).reads, ['123451', '123452', '123453']);
  assert.deepEqual((await run(inputs, { access: false })).reads, []);
});
