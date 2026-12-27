'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const original = process.env;
// The trial treats a model code as a product identifier. Explicit budgets
// are still scoped primary searches, outside the ranking pilot.
process.env = { ...original, SEARCH_BUDGET_REQUIRE_MARKER: '1' };
after(() => { process.env = original; });
let door, proof, project;
before(async () => {
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  proof = await import('../mcp-server/src/catalogOptionProof.js');
  project = (await import('../mcp-server/src/partnerSearchAnswer.js')).partnerSearchAnswer;
});
const agent = 'agent_0123456789abcdef';
const korean = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_KOREAN';
const compare = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK';
const trial = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID';
const guard = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_MODEL_GUARD';
const store = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ';
const item = (title, extra) => ({ title, currency: 'USD', price: 21, in_stock: true, ...extra });
const query = 'stainless steel garlic press';
const ko = '스테인리스 마늘 압착기';
const primary = Object.freeze({ success: true, status: 'success', products: Object.freeze([item('Unrelated bowl'), item(query)]) });
const iso = '2026-12-26T00:00:00.000Z';
function product(title, id, raw = {}) {
  const product = { id: 'gid://shopify/Product/' + id, title, variant_count: 1, variants: [{
    id: 'gid://shopify/ProductVariant/' + id, title: 'Default Title', seller: { domain: 'seller.example' },
    url: 'https://seller.example/products/a-' + id + '?variant=' + id, availability: { available: true },
    price: { currency: 'USD', amount: 1900 }, ...raw,
  }] };
  proof.observeProduct(product, product, { source: door.SERVE_SOURCE, market: 'US', currency: 'USD' });
  return product;
}

function fixture({ config, auth, change, page = primary, products = [product('Holder', 123456), product(query, 123457)],
  stock = true, onRead } = {}) {
  const env = { [trial]: agent, [korean]: '1', [compare]: '1', SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent,
    MCP_CATALOG_TESTERS_JSON: '[["fixture",1,2,true]]', MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', ...config };
  const context = { auth_mode: 'mcp_oauth', hostedAgentId: () => agent, activeCatalogTesterId: () => agent, ...auth };
  const calls = [], log = [];
  const serve = door.createGlobalCatalogServe({ env, now: () => Date.parse(iso),
    search(args) { calls.push(args); return products; }, log: { info: fields => log.push(fields) },
    getHostedReader: () => ({ topK: 3, liveBudgetMs: 600, read(cards) {
      onRead?.(env);
      return cards.map(c => ({ ...c, price: 18, price_source: 'merchant_live', price_as_of: iso,
        live_read: { status: 'verified', market: 'US', currency: 'USD', checked_at: iso,
          variant_id: c.source_variant_id, variant_in_stock: stock } }));
    } }),
  });
  const schema = Object.freeze({ type: 'object', properties: Object.freeze({ query: Object.freeze({ type: 'string', maxLength: 500 }) }) });
  const view = door.globalCatalogServeSurface({
    tools: [{ name: 'search_catalog', inputSchema: schema, description: 'Catalog.' }],
    callTool() { change?.(env); return page; },
  }, { serve, invokeContext: () => context });
  return { schema, view, calls, log, ask: (args = {}, options = {}) =>
    view.callTool('search_catalog', { query, market: 'US', page: 1, ...args }, {}, options) };
}

test('scope the Korean instruction to a cloned search field, no new inputs or search calls', async () => {
  const f = fixture();
  assert.match(f.view.tools[0].inputSchema.properties.query.description, /Korean.*English/);
  assert.equal(f.schema.properties.query.description, undefined);
  assert.deepEqual(Object.keys(f.view.tools[0].inputSchema.properties), ['query']);
  assert.equal(f.calls.length, 0);
  for (const key of [korean, compare]) assert.ok(require('../src/config/sandbox').LIVE_READ_FLAGS.some(e => e.name === key));
  for (const options of [{ config: { [korean]: 'true' } }, { config: { [trial]: '' } },
    { auth: { activeCatalogTesterId: () => null } }, { auth: { auth_replayed: true } }]) {
    const other = fixture(options);
    assert.equal(other.view.tools[0].inputSchema, other.schema);
  }
});

test('rank the two final arrays after store evidence and after model exclusions, retain all attribution', async () => {
  const a = await fixture().ask();
  assert.match(a.shopify_catalog_note, /Inspect products row 2 and shopify_catalog_results row 2 first/);
  for (const stock of [true, false]) {
    const f = fixture({ stock, config: { [store]: '1' } });
    const v = project(await f.ask());
    assert.match(v.shopify_catalog_note, stock ? /Inspect shopify_catalog_results row 2 first/ : /Inspect products row 2 first/);
    assert.match(v.shopify_catalog_note, /prepare_purchase/);
    assert.match(v.shopify_catalog_note, /store_check/);
    assert.equal(v.products, primary.products);
    assert.equal(f.calls.length, 1);
    assert.equal(v.shopify_catalog_results[1].catalog_variants[0].product_url, a.shopify_catalog_results[1].catalog_variants[0].product_url);
    assert.doesNotMatch(JSON.stringify(f.log), /press|seller\.example|\b12345[67]\b/);
  }
  const model = 'Sony WH-1000XM5 replacement ear pads';
  const page = { ...primary, products: [item('Body milk', { source: 'external_seed', platform: 'external' }), item(model)] };
  const out = await fixture({ page, config: { [guard]: '1' } }).ask({ query: model });
  assert.deepEqual(out.products, [page.products[1]]);
  assert.match(out.shopify_catalog_note, /Inspect products row 1 first/);
  assert.equal(page.products.length, 2);
});

test('a listing-level mismatch and partial supplier data never produce an ungrounded rank', async () => {
  const products = [product(query, 123457, { options: [{ name: 'Material', label: 'Aluminum' }] })];
  const page = { ...primary, products: [] };
  const v = await fixture({ page, products }).ask();
  assert.doesNotMatch(v.shopify_catalog_note, /Inspect/);
  products[0][proof.incompleteCatalog] = true;
  products[proof.incompleteCatalog] = true;
  const f = fixture({ page, products });
  const out = await f.ask({ query: ko });
  assert.match(out.shopify_catalog_note, /incomplete/);
  assert.match(out.shopify_catalog_note, /ask the buyer in Korean/);
  assert.doesNotMatch(out.shopify_catalog_note, /Inspect|스테인리스|Aluminum/);
  assert.deepEqual(f.calls.map(c => c.query), [ko]);
  const empty = fixture({ products: [], page });
  assert.match((await empty.ask({ query: ko })).shopify_catalog_note, /Korean/);
  assert.equal(page.shopify_catalog_note, undefined);
});

test('no late enrollment or rank on a degraded, scoped, withheld, replayed or non-US response', async () => {
  for (const o of [
    { config: { [compare]: '0' }, change: env => { env[compare] = '1'; } },
    { change: env => { env[compare] = '0'; } },
    { config: { [store]: '1' }, onRead: env => { env[compare] = '0'; } },
    { config: { [trial]: '' } }, { auth: { auth_replayed: true } }, { auth: { activeCatalogTesterId: () => null } },
    ...[{ market: 'KR' }, { page: 2 }, { metadata: { partial: true } }, { safety: {} }, { metadata: { rows_withheld: true } },
      { data: { products: [] } }, { metadata: { search_decision: { catalog_match: 'named' } } },
      { metadata: { route_health: { fallback_triggered: true } } }].map(extra => ({ page: { ...primary, ...extra } })),
  ]) assert.doesNotMatch((await fixture(o).ask()).shopify_catalog_note || '', /Inspect/);
  for (const extra of [{ page: 2 }, { market: undefined }, { market: 'uſ' }, { market: 'SG' }, { price_max: 25 },
    { merchant_id: 'example' }, { category: 'tools' }]) {
    const f = fixture();
    assert.doesNotMatch((await f.ask(extra)).shopify_catalog_note || '', /Inspect/);
    assert.doesNotMatch((await f.ask({ ...extra, query: ko })).shopify_catalog_note || '', /Korean/);
  }
  assert.doesNotMatch((await fixture().ask({}, { searchRows: new WeakMap() })).shopify_catalog_note || '', /Inspect/);
  const withdrawn = fixture({ config: { [store]: '1' }, onRead: env => { env[korean] = '0'; } });
  assert.doesNotMatch((await withdrawn.ask({ query: ko })).shopify_catalog_note, /Korean/);
  assert.equal(primary.shopify_catalog_note, undefined);
});

test('privacy labels are checked before truncation, including fragmented or decomposed Hangul', async () => {
  const f = fixture();
  for (const text of ['환자 이름', '생년월일', '계좌 번호', '비 밀 번 호', '주문번호', '내 이름', '배 송 주 소',
    '인증 코드', '비밀+번호', '비ㆍ밀ㆍ번ㆍ호', '인증=코드', '주소', '수취인 이름', '받는 분 성함', '휴대폰번호', '개인통관고유부호']) {
    assert.equal(await f.ask({ query: ko + ' 가'.repeat(110) + text.normalize('NFD') }), primary);
  }
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(f.log), /스테인리스|생년|인증/);
});
