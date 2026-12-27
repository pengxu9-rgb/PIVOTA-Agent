'use strict';
const assert = require('node:assert/strict');
const { before, test } = require('node:test');
let door, proof;
before(async () => {
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  proof = await import('../mcp-server/src/catalogOptionProof.js');
});

const pilot = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ';
const id = 'agent_0123456789abcdef';
const page = Object.freeze({ success: true, status: 'success', products: Object.freeze([]) });
const query = { market: 'US', query: 'cotton socks' };
const base = 1700000000000;
function listing(n = 1, count = 1, observed = true) {
  const product = { id: 'gid://shopify/Product/' + n, title: 'Cotton socks', variant_count: count,
    variants: Array.from({ length: count }, (_, i) => {
      const number = 100000 + n * 10 + i;
      return { id: 'gid://shopify/ProductVariant/' + number, seller: { domain: 'shop' + n + '.example' },
        title: ['Red', 'Blue', 'Green', 'Black'][i],
        url: 'https://shop' + n + '.example/products/socks?variant=' + number + '&shclid=secret',
        availability: { available: true }, price: { amount: 1200, currency: 'USD' } };
    }) };
  if (observed) proof.observeProduct(product, product,
    { source: door.SERVE_SOURCE, market: 'US', currency: 'USD' });
  return product;
}
const answer = (c, i) => ({ ...c, price: 13.49, price_source: 'live', price_as_of: new Date(base).toISOString(),
  live_read: { status: 'verified', market: 'US', checked_at: new Date(base).toISOString(), currency: 'USD',
    variant_id: c.source_variant_id, variant_in_stock: i === 1 } });
function trial({ env, products = [listing()], primary = page, modify, initial, args = query, ms = 600 } = {}) {
  const config = { [pilot]: '1', SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: id,
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: id, MCP_CATALOG_TESTERS_JSON: '[["fixture",1,2,true]]',
    MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', ...env };
  const auth = { auth_mode: 'mcp_oauth', hostedAgentId: () => id, activeCatalogTesterId: () => id };
  let now = base;
  const calls = [], log = [];
  const state = { config, auth, advance: n => { now += n; } };
  const serve = door.createGlobalCatalogServe({ env: config, now: () => now, search: () => products,
    log: { info: entry => log.push(entry) },
    getHostedReader: () => ({ topK: 3, liveBudgetMs: ms, read(cards, market, time) {
      calls.push({ cards, market, time });
      const results = cards.map(answer);
      return modify ? modify(results, state) : results;
    } }),
  });
  const view = door.globalCatalogServeSurface({ tools: [], callTool() { initial?.(state); return primary; } },
    { serve, invokeContext: () => auth });
  return { calls, log, run: () => view.callTool('search_catalog', args) };
}

test('keep prices and stock on their own options without making a selection or changing catalog evidence', async () => {
  const input = listing(1, 2);
  const f = trial({ products: [input] });
  const out = await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].market, 'US');
  assert.equal(f.calls[0].time, 600);
  assert.deepEqual(f.calls[0].cards, ['100010', '100011'].map(source_variant_id => ({
    destination_url: 'https://shop1.example/products/socks', source_variant_id, currency: 'USD' })));
  const [row] = out.shopify_catalog_results;
  assert.equal(row.price_is_informational, true);
  for (const key of ['matched_shopify_variant_id', 'buy_status', 'price', 'store_check', 'price_range']) {
    assert.equal(row[key], undefined);
  }
  row.catalog_variants.forEach((v, i) => {
    assert.deepEqual(v.store_check, { amount_minor: 1349, currency: 'USD', in_stock: !!i, checked_at: new Date(base).toISOString() });
    assert.equal(v.catalog_list_price.amount_minor, 1200);
    assert.equal(v.catalog_available, true);
    assert.equal(v.product_url, input.variants[i].url);
    assert.equal(input.variants[i].store_check, undefined);
  });
  assert.match(out.shopify_catalog_note, /prepare_purchase/);
  assert.match(out.shopify_catalog_note, /store_check/);
  assert.doesNotMatch(JSON.stringify(f.log), /shop1\.example|100010|secret|cotton|1349/);
  assert.equal(page.shopify_catalog_results, undefined);
});

test('skip unobserved options and oversized groups, cap the entire page, never borrow a sibling’s answer', async () => {
  const f = trial({ products: [listing(1, 1, false), listing(2, 4), listing(3, 2), listing(4), listing(5)],
    modify: rows => rows.length === 2 ? rows.slice(1) : rows });
  const out = await f.run();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.flatMap(call => call.cards.map(c => c.source_variant_id)), ['100030', '100031', '100040']);
  assert.deepEqual(out.shopify_catalog_results.map(r => r.catalog_variants.map(v => !!v.store_check)),
    [[false], [false, false, false, false], [false, true], [true], [false]]);
});

test('a stalled seller cannot erase fresh price and stock from an independent seller', async () => {
  const f = trial({ products: [listing(1), listing(2)], ms: 20,
    modify: rows => rows[0].source_variant_id === '100020' ? new Promise(() => {}) : rows });
  const out = await f.run();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(out.shopify_catalog_results.map(r => r.catalog_variants[0].store_check?.in_stock), [false, undefined]);
});

test('the merchant sees nothing on a veto, a filtered page, incomplete data or late enrollment', async () => {
  assert.ok(require('../src/config/sandbox').LIVE_READ_FLAGS.some(entry => entry.name === pilot));
  for (const config of [
    { env: { [pilot]: 'off' } }, { env: { SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: '' } },
    { env: { [pilot]: '0' }, initial: ({ config }) => { config[pilot] = '1'; } },
    { args: { query: query.query } }, { args: { ...query, market: 'uſ' } }, { args: { ...query, page: 2 } },
    { args: { ...query, merchant_id: 'store' } }, { args: { ...query, query: 'socks test@example.org' } },
    { products: Object.assign([Object.assign(listing(), { [proof.incompleteCatalog]: true })], { [proof.incompleteCatalog]: true }) },
    { products: [listing(1, 1, false)] }, { initial: state => state.advance(1600) },
    ...[{ safety: {} }, { metadata: { partial: true } }, { metadata: { search_decision: { decision_locked: true } } },
      { market: 'SG' }, { page: 2 }, { metadata: { market: 'JP' } }, { metadata: { pagination: { offset: 5 } } },
      { metadata: { route_health: { rows_withheld: true } } },
      { metadata: { proxy_search_fallback: { upstream_error_code: 'ETIMEDOUT' } } },
      { metadata: { route_health: { fallback_triggered: true } } },
      { metadata: { route_health: { external_seed_incomplete: true } } }, { error_code: 'CATALOG_BUSY' },
      { status: 'failed' }, { clarification: 'which?' }].map(extra => ({ primary: { ...page, ...extra } })),
  ]) {
    const f = trial(config);
    const out = await f.run();
    assert.equal(f.calls.length, 0);
    assert.doesNotMatch(JSON.stringify(out), /store_check/);
  }
});

test('an incomplete Shopify product never verifies or suppresses its independently observed neighbor', async () => {
  const product = Object.assign(listing(1), { [proof.incompleteCatalog]: true });
  const f = trial({ products: Object.assign([product, listing(2)], { [proof.incompleteCatalog]: true }) });
  const out = await f.run();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].cards.map(c => c.source_variant_id), ['100020']);
  assert.deepEqual(out.shopify_catalog_results.map(r => !!r.catalog_variants[0].store_check), [false, true]);
  assert.match(out.shopify_catalog_note, /incomplete/);
  assert.doesNotMatch(out.shopify_catalog_note, /English translation/);
});

test('invalid answers and late replies leave search usable, withdrawn authorization stops supplemental output', async () => {
  const expected = await trial({ env: { [pilot]: '0' } }).run();
  for (const modify of [
    () => { throw Error('no store'); }, () => new Promise(() => {}), rows => [...rows, ...rows],
    rows => { rows[0].currency = 'CAD'; return rows; }, rows => { rows[0].price = 1.005; return rows; },
    rows => { rows[0].live_read.variant_id = '100019'; return rows; },
    rows => { rows[0].live_read.market = 'CA'; return rows; },
    rows => { rows[0].live_read.host = 'wrong.example'; return rows; },
    rows => { rows[0].live_read.handle = 'other'; return rows; },
    (rows, s) => { s.advance(1000); return rows; }, (rows, s) => { s.config[pilot] = '0'; return rows; },
  ]) {
    const f = trial({ modify, ms: 20 });
    assert.deepEqual(await f.run(), expected);
    assert.equal(f.calls.length, 1);
  }
  const f = trial({ modify(rows, state) { state.auth.activeCatalogTesterId = () => null; return rows; } });
  assert.equal(await f.run(), page);
  assert.equal(f.calls.length, 1);
});
