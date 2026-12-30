'use strict';

// THE SHOPIFY GLOBAL CATALOG SERVED TO LISTED PARTNER AGENTS (mcp-server/src/globalCatalogServeDoor.js,
// SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS). Offline: the catalog is the /commerce/mcp host connector's REAL client
// (mcp-server/src/hostShopifyCatalogClient.js) over a fake fetch, or a fake search; nothing reaches Shopify or a store.
// Every host is an example.com host.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LISTED = 'agent_0123456789abcdef';
const OTHER = 'agent_fedcba9876543210';
const CATALOG_ENDPOINT = 'https://catalog.shopify.com/api/ucp/mcp';
const QUERY = 'trail running shoe';

let serveMod;
let shadowMod;
let clientMod;
let purchase;
let purchaseLink;
let shaper;
let projection;
let variantIds;
let buyerIntake;
const priceFacts = require('../src/observability/priceVerificationFacts');

test.before(async () => {
  serveMod = await import('../mcp-server/src/globalCatalogServeDoor.js');
  shadowMod = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  clientMod = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  purchase = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  purchaseLink = await import('../mcp-server/src/purchaseLink.js');
  shaper = await import('../mcp-server/src/ucpResponseShaper.js');
  projection = await import('../mcp-server/src/publicReadProjection.js');
  variantIds = await import('../mcp-server/src/ucpVariantIds.js');
  buyerIntake = await import('../safety-kernel/src/protocol/buyerIntake.js');
});

// --- fixtures ----------------------------------------------------------------------------------------------------

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}

// One catalog variant as Shopify's catalog returns it (the host client validates it).
function catalogVariant(n, host, { url, tracked = true, price = 12900, available = true, title = `Size ${n}` } = {}) {
  return {
    id: tracked ? `gid://shopify/ProductVariant/${n}?shcgid=cat-1&shclid=clk-${n}` : `gid://shopify/ProductVariant/${n}`,
    title,
    url: url === undefined ? `https://${host}/products/item-${n}` : url,
    seller: { id: `gid://shopify/Shop/${n}`, name: 'A store', domain: host, url: `https://${host}` },
    price: { amount: price, currency: 'USD' },
    availability: { available },
  };
}
function catalogProduct(n, variants, title = `Catalog item ${n}`, fields = {}) {
  return { id: `gid://shopify/p/prod${n}`, title, variants, ...fields };
}
const PICTURE = 'https://cdn.example.com/s/files/1/trail.jpg?v=17&width=640';

// The answer the catalog sends for a search: product 1 carries the attribution on its id AND on its page URL; product
// 2 is a page our own rows already name (another spelling of it); products 3..16 are fourteen more sellers.
function catalogProducts() {
  return [
    catalogProduct(1, [
      catalogVariant(1001, 'shop-a.example.com', { url: 'https://shop-a.example.com/products/trail-runner?variant=1001&shcgid=cat-1&shclid=clk-url' }),
      catalogVariant(1002, 'shop-a.example.com', { url: 'https://shop-a.example.com/products/trail-runner?variant=1002', title: 'Size 10', price: 13900, available: false }),
    ], 'Trail runner', { brand: 'North Fork', media: [{ type: 'image', url: PICTURE, alt_text: 'A shoe' }, { type: 'image', url: 'https://cdn.example.com/second.jpg' }] }),
    catalogProduct(2, [catalogVariant(2001, 'shop-b.example.com', { url: 'https://www.shop-b.example.com/products/Dup-Item/' })]),
    ...Array.from({ length: 14 }, (_, i) => catalogProduct(3 + i, [catalogVariant(3001 + i, `shop-c${i}.example.com`)])),
  ];
}

function catalogFetch(products, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    if (String(url) !== CATALOG_ENDPOINT) throw new Error(`unexpected fetch ${url}`);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ucp: { status: 'success' }, products } } }), { status: 200 });
  };
}

// The real host client (no credentials configured: no token exchange), over a fake fetch.
function realClient(products = catalogProducts(), calls = []) {
  const client = clientMod.createHostShopifyCatalogClient({
    env: {}, fetchImpl: catalogFetch(products, calls), profileUrl: 'https://agent.example.com/.well-known/ucp-agent',
  });
  return { search: (args) => client.search(args), calls };
}

const OWN_ROW = { product_id: 'sig_own_1', title: 'Our row', price: 10, currency: 'USD', merchant_id: 'merch_1',
  url: 'https://shop-b.example.com/collections/all/products/dup-item' };
function nativeAnswer() {
  return deepFreeze({ status: 'success', products: [OWN_ROW], total: 1, metadata: { market: 'US' } });
}
function ucpAnswer() {
  return deepFreeze({
    ucp: { version: '2026-04-08', status: 'success' },
    products: [{ id: 'sig_own_1', title: 'Our row', description: { plain: 'Our row' }, url: 'https://agent.example.org/products/sig_own_1',
      price_range: { min: { amount: 1000, currency: 'USD' }, max: { amount: 1000, currency: 'USD' } }, variants: [] }],
    pagination: { has_next_page: false },
  });
}

function innerSurface(answers) {
  const seen = [];
  return {
    seen,
    tools: [{ name: 'search_catalog' }, { name: 'get_offers' }, { name: 'get_product' }, { name: 'recommend_products' }],
    isCommerceTool: (n) => n in answers,
    extra: 'kept',
    async callTool(name, args, ctx, opts) {
      seen.push({ name, args, ctx, opts });
      const a = answers[name];
      if (a instanceof Error) throw a;
      return typeof a === 'function' ? a() : a;
    },
  };
}

function captureLog() {
  const info = [];
  const warn = [];
  return { info, warn, log: { info: (f, m) => info.push({ ...f, m }), warn: (f, m) => warn.push({ ...f, m }) } };
}

const authAs = (agentId, extra = {}) => () => ({ auth_mode: 'api_key', agent_id: agentId, auth_degraded: false, ...extra });

function buildView({ listed = LISTED, search, inner, dialect = 'mcp', context = authAs(LISTED), synthetic = false, deadlineMs, env } = {}) {
  serveMod.resetServeAgentIdsForTest();
  const cap = captureLog();
  const searchCalls = [];
  const s = search || realClient().search;
  const serve = serveMod.createGlobalCatalogServe({
    env: env || (listed === null ? {} : { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: listed }),
    log: cap.log,
    search: (args) => { searchCalls.push(args); return s(args); },
    ...(deadlineMs ? { deadlineMs } : {}),
  });
  const surface = inner || innerSurface({ search_catalog: dialect === 'ucp' ? ucpAnswer() : nativeAnswer() });
  const view = serveMod.globalCatalogServeSurface(surface, {
    dialect, serve, invokeContext: context, isSynthetic: () => synthetic,
  });
  return { view, surface, cap, searchCalls, serve };
}

const nativeSearch = { query: QUERY, market: 'US' };
const ucpSearch = { catalog: { query: QUERY, context: { address_country: 'US' } } };
// The catalog items live in their OWN top-level array, never in products[] (or its results alias).
const catalogItems = (value) => (value && Array.isArray(value.shopify_catalog_results) ? value.shopify_catalog_results : []);
const productsHaveNoCatalogItem = (value) => !(value.products || []).some((p) => p && p.source === 'shopify_global_catalog');

// --- 1. the flag unset is today's answer ------------------------------------------------------------------------

test('unset or empty: the answer is the inner answer itself (same object, deep-equal), no search, no line', async () => {
  for (const [listed, env] of [[null, {}], ['', null], ['  ,  ', null]]) {
    for (const [dialect, args, answer] of [['mcp', nativeSearch, nativeAnswer()], ['ucp', ucpSearch, ucpAnswer()]]) {
      const { view, cap, searchCalls } = buildView({ listed, env, dialect, inner: innerSurface({ search_catalog: answer }) });
      const out = await view.callTool('search_catalog', args, { session: 1 });
      assert.equal(out, answer, `${dialect}: the same object`);
      assert.deepEqual(out, dialect === 'ucp' ? ucpAnswer() : nativeAnswer());
      assert.equal(searchCalls.length, 0);
      assert.equal(cap.info.length + cap.warn.length, 0);
    }
  }
});

test('the view passes every argument through and keeps every member of the surface', async () => {
  const { view, surface } = buildView({ listed: null });
  await view.callTool('search_catalog', nativeSearch, { session: 1 }, { freshMerchantRead: true });
  assert.deepEqual(surface.seen[0], { name: 'search_catalog', args: nativeSearch, ctx: { session: 1 }, opts: { freshMerchantRead: true } });
  assert.equal(view.extra, 'kept');
  assert.equal(view.tools, surface.tools);
  assert.equal(view.isCommerceTool('search_catalog'), true);
});

// --- 2. a listed agent -------------------------------------------------------------------------------------------

test('every option served can be bought as served: its link and the number in its id pass each buying step', async (t) => {
  const { canonicalProductUrl } = require('../src/selection/productUrl');
  const old = process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED;
  t.after(() => { if (old === undefined) delete process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED; else process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = old; });
  // The three forms seen on real answers: the search tag alone, the commission tags, and both.
  const tags = ['_gsid=Ab1-x&utm_source=shopify&utm_medium=catalog', 'shcgid=cat-1&shclid=clk-url', '_gsid=Ab1&shcgid=cat-1&shclid=clk-url'];
  const products = tags.map((tag, i) => catalogProduct(i + 1, [1, 2].map((n) => catalogVariant(`${i + 1}00${n}`, `shop-${i}.example.com`,
    { url: `https://shop-${i}.example.com/products/trail-runner?variant=${i + 1}00${n}&${tag}` }))));
  const { view } = buildView({ inner: innerSurface({ search_catalog: nativeAnswer() }), search: realClient(products).search });
  const out = await view.callTool('search_catalog', nativeSearch);
  assert.match(out.shopify_catalog_note, /For prepare_purchase, send the chosen option's product_url and, as variant_id, the number in its shopify_variant_id\./);
  const options = catalogItems(out).flatMap((item) => item.catalog_variants.map((v) => ({ ...v, host: item.merchant_domain })));
  assert.equal(options.length, 6);
  for (const flag of ['0', '1']) {
    process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = flag;
    for (const { product_url, shopify_variant_id, host } of options) {
      const variant_id = /ProductVariant\/(\d+)/.exec(shopify_variant_id)[1];
      const args = { merchant_domain: host, product_url, variant_id, quantity: 1 };
      const clean = { merchant_domain: host, product_url: `https://${host}/products/trail-runner`, variant_id };
      assert.deepEqual(purchaseLink.linkProblems({ ...args, market_country: 'US' }, true), [], product_url);
      assert.deepEqual(purchaseLink.linkProblems({ ...args, market_country: 'US' }, true, true), [], product_url);
      assert.deepEqual(purchaseLink.linkProblems({ ...args, expected_currency: 'USD', shipping_address: { country: 'US' } }), [], product_url);
      assert.deepEqual(purchaseLink.purchaseLinkSelector({ ...args, expected_currency: 'USD', shipping_address: { country: 'US' } }), clean);
      // The picker and the basket read a link with this.
      const page = canonicalProductUrl(product_url, { variantId: variant_id });
      assert.deepEqual([page.ok, page.product_url, page.variant_id], [true, clean.product_url, variant_id]);
    }
  }
});

test('listed agent, /mcp: products untouched, catalog items in their own field: capped at 10, marked, deduped, attribution as returned', async () => {
  const inner = nativeAnswer();
  const before = JSON.stringify(inner);
  const { view, cap, searchCalls } = buildView({ inner: innerSurface({ search_catalog: inner }) });
  const out = await view.callTool('search_catalog', nativeSearch);
  assert.notEqual(out, inner, 'a new object');
  assert.equal(JSON.stringify(inner), before, 'the inner answer (maybe a cache entry) is never written');
  assert.equal(out.products, inner.products, 'products is the inner answer\'s own array, the same object');
  assert.deepEqual(out.products, inner.products);
  assert.equal(productsHaveNoCatalogItem(out), true);
  assert.equal(out.total, 1);
  assert.deepEqual(out.metadata, inner.metadata);
  // Every inner member is the inner answer's own; the only new members are the two catalog fields.
  for (const k of Object.keys(inner)) assert.equal(out[k], inner[k], k);
  assert.deepEqual(Object.keys(out).filter((k) => !(k in inner)).sort(), ['shopify_catalog_note', 'shopify_catalog_results']);
  assert.equal(out.shopify_catalog_note, serveMod.HOW_TO_BUY, 'the how-to-buy text, once, at the top');
  const items = catalogItems(out);
  assert.equal(items.length, 10, 'capped at 10 (15 distinct pages, one a duplicate of our own row)');
  for (const item of items) {
    assert.equal(item.source, 'shopify_global_catalog');
    assert.equal(item.price_is_informational, true);
    assert.equal('how_to_buy' in item, false, 'the note is not repeated per item');
    if (item.product_url) assert.match(item.product_url, /^https:\/\/[a-z0-9.-]+\.example\.com\/products\//);
  }
  assert.ok(items.every(i => i.catalog_variants.length && i.catalog_variants.every(v => /^https:\/\/[a-z0-9.-]+\.example\.com\/products\//.test(v.product_url))));
  // The duplicate (shop-b's page, another spelling of our row's URL) is gone.
  assert.equal(items.some((i) => /shop-b\.example\.com/.test(i.product_url)), false);
  // Product 1: the page URL as returned (its query included), shcgid/shclid and the variant ids exactly as returned.
  const first = items[0];
  assert.equal(first.product_url, undefined);
  assert.equal(first.shcgid, undefined);
  assert.equal(first.shclid, undefined);
  assert.equal(first.catalog_available, null);
  assert.deepEqual([first.brand, first.image_url], ['North Fork', PICTURE], 'the brand and the first picture, its address exactly as sent');
  assert.ok(items.slice(1).every((i) => !('brand' in i) && !('image_url' in i)), 'a product sent without them says nothing about them');
  assert.equal(first.catalog_variants[0].product_url, 'https://shop-a.example.com/products/trail-runner?variant=1001&shcgid=cat-1&shclid=clk-url');
  assert.equal(first.merchant_domain, 'shop-a.example.com');
  assert.equal(first.catalog_variants[0].shcgid, 'cat-1');
  assert.equal(first.catalog_variants[0].shclid, 'clk-1001', 'the tracked variant id carries the click id the catalog minted for it');
  assert.deepEqual(first.catalog_variants.map((v) => v.shopify_variant_id), [
    'gid://shopify/ProductVariant/1001?shcgid=cat-1&shclid=clk-1001',
    'gid://shopify/ProductVariant/1002?shcgid=cat-1&shclid=clk-1002',
  ]);
  assert.deepEqual(first.catalog_variants[1], {
    shopify_variant_id: 'gid://shopify/ProductVariant/1002?shcgid=cat-1&shclid=clk-1002', title: 'Size 10',
    product_url: 'https://shop-a.example.com/products/trail-runner?variant=1002', shcgid: 'cat-1', shclid: 'clk-1002',
    catalog_list_price: { amount_minor: 13900, currency: 'USD' }, catalog_available: false,
  });
  assert.equal(first.catalog_list_price, null);
  assert.deepEqual(first.catalog_variants[0].catalog_list_price, { amount_minor: 12900, currency: 'USD' });
  // ONE catalog search: the query and market, in the market's currency, one page of 10.
  assert.equal(searchCalls.length, 1);
  assert.equal(searchCalls[0].query, QUERY);
  assert.equal(searchCalls[0].market, 'US');
  assert.equal(searchCalls[0].currency, 'USD');
  assert.equal(searchCalls[0].limit, 10);
  // One line: the agent, counts, a reason; nothing of the query, a page, a host or an id.
  assert.equal(cap.info.length, 1);
  const line = cap.info[0];
  assert.equal(line.event, 'shopify_global_catalog_serve');
  assert.equal(line.agent_id, LISTED);
  assert.equal(line.reason, 'ok');
  assert.equal(line.appended, 10);
  assert.equal(line.bound_leads, 0);
  assert.equal(line.observed_leads, 0);
  assert.equal(line.incomplete_responses, 1);
  assert.match(out.shopify_catalog_note, /prepare_purchase/);
  assert.equal(line.duplicates, 1);
  const text = JSON.stringify(cap.info);
  for (const s of [QUERY, 'example.com', 'gid://', 'shclid', 'clk-', '12900', 'Trail runner']) assert.equal(text.includes(s), false, s);
});

test('listed agent, /ucp/mcp: the UCP answer keeps its envelope and its products; the catalog items sit beside them', async () => {
  const inner = ucpAnswer();
  const { view } = buildView({ dialect: 'ucp', inner: innerSurface({ search_catalog: inner }) });
  const out = await view.callTool('search_catalog', ucpSearch);
  assert.equal(out.ucp, inner.ucp);
  assert.equal(out.pagination, inner.pagination);
  assert.equal(out.products, inner.products, 'the same products array');
  assert.deepEqual(out.products, inner.products);
  assert.equal(productsHaveNoCatalogItem(out), true);
  assert.equal(catalogItems(out).length, 10);
  assert.equal(out.shopify_catalog_note, serveMod.HOW_TO_BUY);
});

test('a native answer that aliases `results` to `products` keeps the alias; a failed answer is not dressed', async () => {
  const products = [OWN_ROW];
  const aliased = deepFreeze({ products, results: products, total: 1 });
  const a = buildView({ inner: innerSurface({ search_catalog: aliased }) });
  const out = await a.view.callTool('search_catalog', nativeSearch);
  assert.equal(out.products, products, 'products untouched, the same array');
  assert.equal(out.results, products, 'the results alias untouched, the same array');
  assert.equal(out.products.length, 1);
  assert.equal(catalogItems(out).length, 10);
  // An inner answer that already names either catalog field is never overwritten: it is not served.
  for (const taken of [deepFreeze({ products, shopify_catalog_results: [] }), deepFreeze({ products, shopify_catalog_note: 'x' })]) {
    const c = buildView({ inner: innerSurface({ search_catalog: taken }) });
    assert.equal(await c.view.callTool('search_catalog', nativeSearch), taken);
    assert.equal(c.cap.info[0].reason, 'answer_not_a_list');
  }
  for (const failed of [deepFreeze({ status: 'error', products: [] }), deepFreeze({ success: false, products: [] }), deepFreeze({ error: 'x' })]) {
    const b = buildView({ inner: innerSurface({ search_catalog: failed }) });
    assert.equal(await b.view.callTool('search_catalog', nativeSearch), failed);
    assert.equal(b.cap.info[0].reason, 'answer_not_a_list');
  }
});

test('beside catalog items, an empty page of ours says where they are, and a beauty miss is no failure', async () => {
  const { OWN_PAGE_EMPTY } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { applyPivotBeautyContractToInvokeSearchResponse: wrap } = require('../src/server')._debug;
  const { buildSearchQualityContract } = require('../src/findProductsMulti/queryUnderstanding');
  const { seedStatus } = require('../src/services/catalogDiscovery');
  const { partnerSearchAnswer } = await import('../mcp-server/src/partnerSearchAnswer.js');
  const search = { query: 'red lipstick', market: 'US' };
  const contract = buildSearchQualityContract({ rawQuery: search.query });
  // The real producer's empty beauty page: marked failed although nothing went wrong.
  const page = more => deepFreeze(JSON.parse(JSON.stringify(wrap({ operation: 'find_products_multi',
    req: { headers: {}, body: { operation: 'find_products_multi', payload: { search } } },
    body: { status: 'success', success: true, products: [], reply: 'No matching beauty products found.', metadata: { ...more,
      query_source: 'agent_products_beauty_external_seed_mainline', query_understanding: contract.query_understanding,
      search_quality_contract_applied: true, search_quality_contract: contract, search_decision: { final_decision: 'empty' } } } }))));
  const beauty = page();
  // The same page when our own read ran out of time or came back short.
  const late = page({ external_seed_query_timeout: true });
  const short = page({ external_seed_incomplete: true });
  assert.deepEqual([beauty, late, short].map(p => seedStatus(p.metadata)), [null, 'timeout', 'unavailable']);
  for (const p of [beauty, late, short]) {
    assert.deepEqual([p.status, p.success, p.metadata.failure_class], ['failed', false, 'beauty_mainline_empty']);
  }
  const question = { question: 'Which type?', options: ['A', 'B'] };
  const other = deepFreeze({ status: 'success', success: true, products: [], total: 0, clarification: question,
    reply: "I couldn't find enough matches.", assistant_text: "I couldn't find enough matches." });
  const lateOther = deepFreeze({ ...other, metadata: { external_seed_query_timeout: true } });
  for (const inner of [beauty, late, short, other, lateOther]) {
    const a = buildView({ inner: innerSurface({ search_catalog: inner }) });
    const out = await a.view.callTool('search_catalog', nativeSearch);
    assert.equal(catalogItems(out).length, 10);
    assert.deepEqual([out.status, out.success, out.reply], ['success', true, OWN_PAGE_EMPTY]);
    assert.equal(out.assistant_text, inner.assistant_text && OWN_PAGE_EMPTY);
    assert.deepEqual([out.products, out.metadata, out.clarification], [inner.products, inner.metadata, inner.clarification]);
    assert.equal('assistant_message' in out, false, 'no member is invented');
    // An unfinished read proves nothing about our catalog: the partner is told it was unfinished, never "no match".
    const partner = partnerSearchAnswer(out);
    assert.equal(partner.metadata?.external_seed_incomplete === true, seedStatus(inner.metadata) !== null);
    assert.doesNotMatch(partner.reply, /no match|not found|couldn't find|does not have/i);
    // Nothing to show beside it: the page is what it was.
    const none = buildView({ inner: innerSurface({ search_catalog: inner }), search: async () => [] });
    assert.equal(await none.view.callTool('search_catalog', nativeSearch), inner);
  }
  // A page with products keeps its words. A search that broke is still not dressed.
  const full = deepFreeze({ status: 'success', products: [OWN_ROW], reply: 'Here is one.' });
  const b = buildView({ inner: innerSurface({ search_catalog: full }) });
  assert.equal((await b.view.callTool('search_catalog', nativeSearch)).reply, full.reply);
  const broken = deepFreeze({ ...beauty, metadata: { ...beauty.metadata, failure_class: 'beauty_primary_recall_failed' } });
  const c = buildView({ inner: innerSurface({ search_catalog: broken }) });
  assert.equal(await c.view.callTool('search_catalog', nativeSearch), broken);
});

test('a later page, a synthetic call, a withheld or empty query and an unpriced market are not served', async () => {
  const cases = [
    ['mcp', { ...nativeSearch, page: 2 }, 'not_first_page'],
    ['ucp', { catalog: { ...ucpSearch.catalog, pagination: { cursor: 'c2' } } }, 'not_first_page'],
    ['mcp', { query: '555 123 4567', market: 'US' }, 'query_scrubbed_empty'],
    ['mcp', { query: QUERY, market: 'ZZ' }, 'market_unpriced'],
  ];
  for (const [dialect, args, reason] of cases) {
    const answer = dialect === 'ucp' ? ucpAnswer() : nativeAnswer();
    const { view, searchCalls, cap } = buildView({ dialect, inner: innerSurface({ search_catalog: answer }) });
    assert.equal(await view.callTool('search_catalog', args), answer, reason);
    assert.equal(searchCalls.length, 0, reason);
    assert.equal(cap.info[0].reason, reason);
  }
  // Synthetic: unchanged and not even logged (eval traffic is not a partner's call).
  const answer = nativeAnswer();
  const syn = buildView({ synthetic: true, inner: innerSurface({ search_catalog: answer }) });
  assert.equal(await syn.view.callTool('search_catalog', nativeSearch), answer);
  assert.equal(syn.searchCalls.length, 0);
  assert.equal(syn.cap.info.length, 0);
  // The query kill switch the server injects withholds this search too.
  serveMod.resetServeAgentIdsForTest();
  const calls = [];
  const cap = captureLog();
  const serve = serveMod.createGlobalCatalogServe({
    env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED }, log: cap.log, queryWithheld: () => true,
    search: async (a) => { calls.push(a); return []; },
  });
  const withheld = serveMod.globalCatalogServeSurface(innerSurface({ search_catalog: answer }), { serve, invokeContext: authAs(LISTED) });
  assert.equal(await withheld.callTool('search_catalog', nativeSearch), answer);
  assert.equal(calls.length, 0);
  assert.equal(cap.info[0].reason, 'query_withheld');
  // No market named: the doors' own assumed market, US.
  const us = buildView();
  await us.view.callTool('search_catalog', { query: QUERY });
  assert.equal(us.searchCalls[0].market, 'US');
});

// --- 3. who counts -----------------------------------------------------------------------------------------------

test('an agent not on the list gets nothing, whatever it names in its arguments, context or session', async () => {
  const forgedArgs = { ...nativeSearch, agent_id: LISTED, agentId: LISTED, x_agent_id: LISTED };
  const forgedCtx = { agent_id: LISTED, agentId: LISTED, headers: { 'x-agent-id': LISTED }, invokeAuth: { agent_id: LISTED } };
  const contexts = [
    authAs(OTHER),                                          // another authenticated agent
    () => null,                                             // no auth context (test bypass, a call outside a request)
    authAs(LISTED, { auth_mode: 'mcp_oauth' }),             // an OAuth caller: no agent id of its own
    authAs(LISTED, { auth_mode: 'test_bypass' }),
    authAs(LISTED, { auth_mode: 'checkout_token' }),
    authAs(LISTED, { auth_degraded: true }),                // an emergency fallback identity
    authAs(`${LISTED} `),                                   // not the exact id
    () => { throw new Error('context unreadable'); },
  ];
  for (const context of contexts) {
    const answer = nativeAnswer();
    const { view, searchCalls, cap } = buildView({ context, inner: innerSurface({ search_catalog: answer }) });
    const out = await view.callTool('search_catalog', forgedArgs, forgedCtx);
    assert.equal(out, answer);
    assert.equal(searchCalls.length, 0);
    assert.equal(cap.info.length, 0, 'an unlisted call is not even logged');
  }
});

test('the list: only agent ids count; anything else is ignored with ONE warning per value, naming how many', async () => {
  serveMod.resetServeAgentIdsForTest();
  const warns = [];
  const warn = (f, m) => warns.push({ ...f, m });
  const raw = ` ${LISTED} , not-an-agent, agent_XYZ, ${OTHER},agent_12, https://x.example.com ,`;
  const ids = serveMod.serveAgentIds({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: raw }, { warn });
  assert.deepEqual([...ids].sort(), [LISTED, OTHER].sort());
  serveMod.serveAgentIds({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: raw }, { warn });
  serveMod.serveAgentIds({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: `${LISTED}` }, { warn });
  serveMod.serveAgentIds({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: raw }, { warn });
  assert.equal(warns.length, 1, 'one warning for that value, however often it is read');
  assert.equal(warns[0].ignored, 4);
  assert.equal(warns[0].kept, 2);
  assert.equal(JSON.stringify(warns).includes('not-an-agent'), false, 'never the entries themselves');
  // The off spellings the sandbox accepts read as nobody.
  for (const v of ['', 'off', 'false', '0']) assert.equal(serveMod.serveAgentIds({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: v }).size, 0, v);
  // The id the backend mints (`agent_` + 16 hex) is the shape.
  assert.match(LISTED, serveMod.AGENT_ID_RE);
  assert.doesNotMatch('agent_0123456789ABCDEF', serveMod.AGENT_ID_RE);
  // The agent is read from the auth context alone.
  assert.equal(serveMod.servedAgentIdOf({ auth_mode: 'api_key', agent_id: LISTED }), LISTED);
  assert.equal(serveMod.servedAgentIdOf({ auth_mode: 'api_key', agent_id: LISTED, auth_degraded: true }), null);
  assert.equal(serveMod.servedAgentIdOf({ auth_mode: 'mcp_oauth', agent_id: LISTED }), null);
});

// --- 4. failures keep the answer, within the deadline ------------------------------------------------------------

test('a catalog timeout gives the unchanged answer within the deadline, and the call is aborted', async () => {
  let signal;
  const hang = (args) => { signal = args.signal; return new Promise(() => {}); };
  const answer = nativeAnswer();
  const { view, cap } = buildView({ search: hang, deadlineMs: 60, inner: innerSurface({ search_catalog: answer }) });
  const t0 = Date.now();
  const out = await view.callTool('search_catalog', nativeSearch);
  const elapsed = Date.now() - t0;
  assert.equal(out, answer);
  assert.ok(elapsed >= 50 && elapsed < 1000, `${elapsed} ms`);
  assert.equal(signal.aborted, true);
  assert.equal(cap.info[0].reason, 'timeout');
});

test('the default deadline is 1.5 s from the call\'s start, own search time included', async () => {
  assert.equal(serveMod.SERVE_DEADLINE_MS, 1500);
  const answer = nativeAnswer();
  // Our own search takes 400 ms; the catalog never answers: the door answers at about 1.5 s, not 1.9 s.
  const slowInner = innerSurface({ search_catalog: () => new Promise((r) => setTimeout(() => r(answer), 400)) });
  const { view } = buildView({ search: () => new Promise(() => {}), inner: slowInner });
  const t0 = Date.now();
  assert.equal(await view.callTool('search_catalog', nativeSearch), answer);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 1400 && elapsed < 1850, `${elapsed} ms`);
});

// --- the empty-page wait (SHOPIFY_GLOBAL_CATALOG_EMPTY_PAGE_WAIT_MS) ------------------------------------------------

const WAIT_FLAG = 'SHOPIFY_GLOBAL_CATALOG_EMPTY_PAGE_WAIT_MS';
const waiting = (ms = '4000') => ({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED, [WAIT_FLAG]: ms });
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };
const emptyAnswer = (extra = {}) => deepFreeze({ status: 'success', products: [], total: 0, reply: 'I found nothing.', metadata: { market: 'US' }, ...extra });

// One call on a mocked clock: our own search ends after `own` ms, the catalog after `catalog` ms (null: never).
async function timed(t, { env = waiting(), own, catalog, answer = nativeAnswer(), calls = 1, dialect }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let aborted = 0;
  // Small steps, so what one timer settles is seen before the next one fires; then the timers of 0 ms it set.
  const step = async () => { t.mock.timers.tick(100); await settle(); t.mock.timers.tick(0); await settle(); };
  const built = buildView({ env, dialect,
    search: ({ signal }) => new Promise((ok, no) => {
      signal.addEventListener('abort', () => { aborted += 1; no(new Error('aborted')); });
      if (catalog !== null) setTimeout(() => ok([catalogProduct(1, [catalogVariant(1001, 'shop-a.example.com')])]), catalog);
    }),
    inner: innerSurface({ search_catalog: () => new Promise((r) => setTimeout(() => r(answer), own)) }) });
  const run = async () => {
    const started = Date.now();
    let done = null;
    const pending = built.view.callTool('search_catalog', dialect === 'ucp' ? ucpSearch : nativeSearch).then((value) => { done = { value, ms: Date.now() - started }; });
    await settle();
    while (!done) { await step(); assert.ok(Date.now() - started < 20000, 'never answered'); }
    await pending;
    return { ...done, items: catalogItems(done.value).length };
  };
  const results = [];
  for (let i = 0; i < calls; i += 1) results.push(await run());
  return { ...built, results, ...results[0], aborted: () => aborted,
    async pass(ms) { for (let at = 0; at < ms; at += 100) await step(); } };
}

test('empty-page wait: what a page waits for, and for how long', async (t) => {
  const cases = [
    // [name, options, answered after ms, catalog items]
    ['an empty page waits past 1.5 s', { answer: emptyAnswer(), own: 300, catalog: 3000 }, 3000, 1],
    ['and no longer than it takes', { answer: emptyAnswer(), own: 300, catalog: 1000 }, 1000, 1],
    ['the setting is the limit, own search time included', { answer: emptyAnswer(), own: 1000, catalog: null }, 4000, 0],
    ['an empty page on the UCP door waits too', { answer: deepFreeze({ ...ucpAnswer(), products: [] }), own: 300, catalog: 3000, dialect: 'ucp' }, 3000, 1],
    ['a page with products keeps 1.5 s', { own: 300, catalog: 3000 }, 1500, 0],
    ['a page with products uses an answer that came while our own search ran', { own: 2600, catalog: 2000 }, 2600, 1],
    ['but waits no longer for one that did not', { own: 2600, catalog: 2800 }, 2600, 0],
    ['a failed answer of ours, which takes no items, does not wait longer', { answer: deepFreeze({ status: 'error', products: [] }), own: 300, catalog: 3000 }, 1500, 0],
  ];
  for (const [name, options, ms, items] of cases) {
    await t.test(name, async (tt) => {
      const got = await timed(tt, options);
      assert.deepEqual([got.ms, got.items], [ms, items]);
      if (!items) assert.equal(got.value, options.answer || got.value);
    });
  }
});

test('empty-page wait: unset, unreadable or out of range, every page keeps 1.5 s, late answers included', async (t) => {
  const { emptyPageWaitMs, EMPTY_PAGE_WAIT_MAX_MS, EMPTY_PAGE_WAIT_FLAG } = serveMod;
  assert.equal(EMPTY_PAGE_WAIT_FLAG, WAIT_FLAG);
  assert.ok(EMPTY_PAGE_WAIT_MAX_MS < (await import('../mcp-server/src/recallServeDoor.js')).BUDGET_MS, 'merged search waits for this answer inside its own budget');
  for (const raw of [undefined, '', '0', '1500', '4001', '99999', '400000', '-4000', '3000.5', '4e3', '4s', 'on', 'true']) {
    assert.equal(emptyPageWaitMs({ [WAIT_FLAG]: raw }), 0, String(raw));
  }
  assert.deepEqual(['1501', ' 2500 ', '4000'].map((raw) => emptyPageWaitMs({ [WAIT_FLAG]: raw })), [1501, 2500, 4000]);
  for (const env of [{ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED }, waiting('9000')]) {
    await t.test(`empty page, ${env[WAIT_FLAG] || 'unset'}`, async (tt) => {
      const got = await timed(tt, { env, answer: emptyAnswer(), own: 300, catalog: 3000 });
      assert.deepEqual([got.ms, got.items, got.aborted()], [1500, 0, 1]);
    });
    await t.test(`late answer, ${env[WAIT_FLAG] || 'unset'}`, async (tt) => {
      const got = await timed(tt, { env, own: 2600, catalog: 2000 });
      assert.deepEqual([got.ms, got.items], [2600, 0]);
    });
  }
});

test('empty-page wait: the pause counts a catalog that did not answer by the limit, not a page that could not wait', async (t) => {
  await t.test('answers after 2 s: pages with products leave without it, and nothing is paused', async (tt) => {
    const got = await timed(tt, { own: 300, catalog: 2000, calls: 6 });
    assert.deepEqual(got.results.map((r) => [r.ms, r.items]), Array(6).fill([1500, 0]));
    await got.pass(4000);
    assert.deepEqual(got.cap.info.map((l) => l.reason), Array(6).fill('timeout'));
    assert.deepEqual(got.serve.stateForTest(), { inFlight: 0, failures: 0, openUntilMs: 0 });
    assert.equal(got.aborted(), 0);
  });
  await t.test('never answers: stopped at the limit, slots freed, paused after three', async (tt) => {
    const got = await timed(tt, { own: 300, catalog: null, calls: 3 });
    // The first search reached 4 s while the third page waited: that is one failure, and the pages that left are none.
    assert.deepEqual(got.serve.stateForTest(), { inFlight: 2, failures: 1, openUntilMs: 0 });
    await got.pass(4000);
    assert.equal(got.aborted(), 3);
    assert.equal(got.serve.stateForTest().inFlight, 0);
    assert.ok(got.serve.stateForTest().openUntilMs > Date.now());
  });
});

test('a catalog error (rate limit, unauthorized, unavailable, a throw) gives the unchanged answer', async () => {
  const { HostCommerceError } = await import('../mcp-server/src/hostCommerceError.js');
  const errors = [
    [new HostCommerceError('SHOPIFY_CATALOG_RATE_LIMITED', 'x'), 'rate_limited'],
    [new HostCommerceError('SHOPIFY_CATALOG_UNAUTHORIZED', 'x'), 'unauthorized'],
    [new HostCommerceError('SHOPIFY_CATALOG_UNAVAILABLE', 'x'), 'unavailable'],
    [new Error('boom'), 'error'],
  ];
  for (const [error, reason] of errors) {
    const answer = nativeAnswer();
    const { view, cap } = buildView({ search: async () => { throw error; }, inner: innerSurface({ search_catalog: answer }) });
    assert.equal(await view.callTool('search_catalog', nativeSearch), answer, reason);
    assert.equal(cap.info[0].reason, reason);
  }
  // A search that throws synchronously, and an unreadable answer from the real client.
  const sync = buildView({ search: () => { throw new Error('sync'); } });
  assert.equal(catalogItems(await sync.view.callTool('search_catalog', nativeSearch)).length, 0);
  const bad = clientMod.createHostShopifyCatalogClient({ env: {}, profileUrl: 'https://agent.example.com/p', fetchImpl: async () => new Response('nope', { status: 502 }) });
  const unreadable = buildView({ search: (a) => bad.search(a) });
  const answer = await unreadable.view.callTool('search_catalog', nativeSearch);
  assert.equal(catalogItems(answer).length, 0);
  assert.equal(unreadable.cap.info[0].reason, 'unavailable');
});

test('an inner failure is rethrown untouched; the catalog result is dropped', async () => {
  const boom = new Error('inner failed');
  const { view } = buildView({ inner: innerSurface({ search_catalog: boom }) });
  await assert.rejects(view.callTool('search_catalog', nativeSearch), (e) => e === boom);
});

test('bounds: the breaker opens after 3 failures (at once on a 429) and skips the catalog; the in-flight cap holds', async () => {
  const { HostCommerceError } = await import('../mcp-server/src/hostCommerceError.js');
  let calls = 0;
  const failing = buildView({ search: async () => { calls += 1; throw new HostCommerceError('SHOPIFY_CATALOG_UNAVAILABLE', 'x'); } });
  for (let i = 0; i < 5; i += 1) await failing.view.callTool('search_catalog', nativeSearch);
  assert.equal(calls, 3);
  assert.deepEqual(failing.cap.info.map((l) => l.reason), ['unavailable', 'unavailable', 'unavailable', 'breaker_open', 'breaker_open']);
  let limited = 0;
  const rate = buildView({ search: async () => { limited += 1; throw new HostCommerceError('SHOPIFY_CATALOG_RATE_LIMITED', 'x'); } });
  for (let i = 0; i < 3; i += 1) await rate.view.callTool('search_catalog', nativeSearch);
  assert.equal(limited, 1);
  // In flight: four searches held open; a fifth call is not searched.
  const release = [];
  const held = buildView({ search: () => new Promise((r) => release.push(() => r([]))) });
  const pending = Array.from({ length: 5 }, () => held.view.callTool('search_catalog', nativeSearch));
  await new Promise((r) => setImmediate(r));
  assert.equal(release.length, serveMod.SERVE_MAX_IN_FLIGHT);
  release.forEach((r) => r());
  await Promise.all(pending);
  assert.deepEqual(held.cap.info.map((l) => l.reason).sort(), ['in_flight_cap', 'no_results', 'no_results', 'no_results', 'no_results']);
  assert.equal(held.serve.stateForTest().inFlight, 0);
});

// --- 5. other tools ----------------------------------------------------------------------------------------------

test('get_offers, recommend_products and get_product are unchanged for a listed agent; nothing is searched', async () => {
  const answers = {
    search_catalog: nativeAnswer(),
    get_offers: deepFreeze({ signals: [{ value: { url: 'https://shop-a.example.com/products/x', price: 10 } }], metadata: {} }),
    recommend_products: deepFreeze({ signals: [{ value: { product: { product_id: 'sig_1' } } }], metadata: {} }),
    get_product: deepFreeze({ product: { product_id: 'sig_1', title: 'One' } }),
  };
  for (const dialect of ['mcp', 'ucp']) {
    const { view, searchCalls, cap } = buildView({ dialect, inner: innerSurface(answers) });
    for (const tool of ['get_offers', 'recommend_products', 'get_product']) {
      assert.equal(await view.callTool(tool, { query: QUERY, product_id: 'sig_1', need: QUERY, market: 'US' }), answers[tool], `${dialect} ${tool}`);
    }
    assert.equal(searchCalls.length, 0);
    assert.equal(cap.info.length, 0);
  }
});

// --- 6. the shadow lane ------------------------------------------------------------------------------------------

test('the shadow still observes every partner call (listed or not), and always the door\'s own answer', async () => {
  for (const context of [authAs(OTHER), authAs(LISTED), () => null]) {
    const observed = [];
    const lane = { observe: (r) => { observed.push(r); return { reason: 'scheduled' }; } };
    const answer = nativeAnswer();
    const shadowView = shadowMod.globalCatalogShadowSurface(innerSurface({ search_catalog: answer }), { dialect: 'mcp', lane, isSynthetic: () => false });
    const { view } = buildView({ context, inner: shadowView });
    const out = await view.callTool('search_catalog', nativeSearch);
    assert.equal(observed.length, 1);
    assert.equal(observed[0].normalValue, answer, 'the shadow sees the inner answer, not the catalog items');
    assert.equal(observed[0].query, QUERY);
    assert.equal(out.products[0], answer.products[0]);
  }
});

test('a picture is passed on only as a plain https image, from the product or from one of its options', async () => {
  const shown = async (fields, media) => {
    const v = catalogVariant(1001, 'shop-a.example.com');
    const { view } = buildView({ search: realClient([catalogProduct(1, [media === undefined ? v : { ...v, media }], 'Trail runner', fields)]).search });
    return catalogItems(await view.callTool('search_catalog', nativeSearch))[0];
  };
  const image = (url, type = 'image') => ({ type, url });
  assert.equal((await shown({ media: [image('https://cdn.example.com/film.mp4', 'video'), image(PICTURE)] })).image_url, PICTURE);
  assert.equal((await shown({ media: [] }, [image(PICTURE)])).image_url, PICTURE, "the option's own");
  assert.equal((await shown({ media: [image(PICTURE)] }, [image('https://cdn.example.com/option.jpg')])).image_url, PICTURE, "the product's comes first");
  assert.equal((await shown({ media: [{ url: PICTURE }] })).image_url, PICTURE, 'an entry that names no type');
  for (const url of ['http://cdn.example.com/a.jpg', 'javascript:alert(1)', 'data:image/png;base64,AA==', 'https://user:pw@cdn.example.com/a.jpg',
    'https://cdn.example.com/a.jpg"onerror="x', 'https://cdn.example.com/a b.jpg', 'https://127.0.0.1/a.jpg', `https://cdn.example.com/${'a'.repeat(512)}`, '', 7, null, undefined]) {
    const item = await shown({ media: [image(url)] });
    assert.equal(item.title, 'Trail runner', String(url).slice(0, 40));
    assert.equal('image_url' in item, false, String(url).slice(0, 40));
  }
  for (const media of [undefined, null, 'x', 7, {}, [null], [[]]]) assert.equal('image_url' in await shown({ media }), false, JSON.stringify(media));
  // The brand as a name. An empty one, or one that is no text, is left out. The older field name counts too.
  for (const [fields, brand] of [[{ brand: ' North Fork ' }, 'North Fork'], [{ vendor: 'North Fork' }, 'North Fork'], [{ brand: '  ' }, undefined], [{ brand: { name: 'x' } }, undefined]]) {
    assert.equal((await shown(fields)).brand, brand, JSON.stringify(fields));
  }
});

// --- 7. the guard: a catalog item never reaches a field our purchase path reads as known or priced -----------------

test('guard: no catalog item, from the real client through the real view, carries a field the purchase path reads as known or priced', async () => {
  const { view } = buildView();
  const items = catalogItems(await view.callTool('search_catalog', nativeSearch));
  assert.equal(items.length, 10);
  // The fields the purchase path takes as known: start_purchase's own arguments (minus nothing), get_product's and
  // the UCP checkout's ids, offer and variant refs, and every price spelling our readers take.
  const KNOWN = new Set([
    ...Object.keys(purchase.START_PURCHASE_INPUT_SCHEMA.properties),
    'id', 'sku_id', 'offer_id', 'offer_ref', 'variant_ref', 'pivota_signature_id', 'product_group_id',
    'price', 'currency', 'unit_price', 'unit_price_minor', 'amount', 'price_range', 'variants', 'checkout_url',
    'in_stock', 'availability', 'commerce_verification', 'execution_spec', 'live_read',
  ]);
  for (const item of items) {
    for (const key of Object.keys(item)) assert.equal(KNOWN.has(key), false, `item.${key}`);
    for (const v of item.catalog_variants) for (const key of Object.keys(v)) assert.equal(KNOWN.has(key), false, `variant.${key}`);
    // The real consumers, fed the item as a row or as arguments:
    //   start_purchase refuses it: no shown price it would bind, no catalog ids, no exact variant;
    const problems = purchase.startPurchaseArgumentProblems({ ...item, idempotency_key: 'k'.repeat(32), quantity: 1 }).map((p) => p.field);
    for (const field of ['expected_unit_price_minor', 'expected_currency', 'product_url']) assert.ok(problems.includes(field), `${field}: ${problems}`);
    //   prepare_purchase (the live read) needs the variant the buyer chose: the item names none it would take;
    const prepareFields = Object.keys(purchaseLink.prepareTool({}).inputSchema.properties);
    assert.deepEqual(prepareFields.filter((f) => Object.hasOwn(item, f)).sort(), item.product_url ? ['merchant_domain', 'product_url'] : ['merchant_domain'], 'the lookup keys only');
    //   the UCP shaper publishes no product from it (no id, no price), the public projector reads no price, the
    //   variant readers and checkout's own variant reader find no variant, and the price log reads it as unpriced.
    assert.equal(shaper.shapeUcpProduct(item).product, undefined);
    const summary = projection.productSummary(item);
    assert.equal(summary ? summary.price ?? null : null, null, 'no price');
    assert.equal(summary ? summary.product_id ?? null : null, null, 'no product id');
    assert.deepEqual(variantIds.realVariantsOf(item), []);
    assert.deepEqual(buyerIntake.variantIdsFromProductRead({ product: item }), []);
    assert.equal(priceFacts.priceFactOf(item).priced, false);
  }
});

// --- 8. nothing kept, nothing logged, wiring ----------------------------------------------------------------------

test('nothing is kept: the module imports nothing that writes and holds counters only', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'mcp-server/src/globalCatalogServeDoor.js'), 'utf8');
  const specs = [...src.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
  // Audit the typed validation error and both leaf modules separately.
  assert.deepEqual(specs.filter(s => s === './toolValidationError.js'), ['./toolValidationError.js']);
  specs.splice(specs.indexOf('./toolValidationError.js'), 1);
  const validation = fs.readFileSync(path.join(ROOT, 'mcp-server/src/toolValidationError.js'), 'utf8');
  const leaves = ['../../src/services/marketNotSupported.js', '../../src/services/storefrontRefusal.js'];
  assert.deepEqual([...validation.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map(m => m[1]), leaves);
  const deps = leaves.map(s => fs.readFileSync(path.join(ROOT, 'mcp-server/src', s), 'utf8')).join('\n');
  assert.doesNotMatch(deps, /\b(?:require\(|import\s|import\()/);
  assert.doesNotMatch(validation + deps, /\b(?:node:|fetch\(|axios|query\(|writeFile|appendFile|createWriteStream|INSERT\s+INTO|localStorage|setex)/i);
  // The shared marked-price parser prevents budgeted requests from leaving
  // for a query-only source. Pin its imports and audit it for sinks too.
  // errors.js, catalogPrimaryDecision.js and ucpResponseShaper.js name a failed search and version its answer.
  assert.deepEqual(specs, ['../../safety-kernel/src/errors.js', '../../safety-kernel/src/money.js', '../../src/findProductsMulti/intent.js',
    '../../src/findProductsMulti/queryLengthLimit.js', '../../src/services/catalogSearchQuery.js', '../../src/services/sgMalayQuery.js',
    './catalogOptionProof.js', './catalogPrimaryDecision.js', './hostedAnswerRank.js', './hostedCatalogRelevance.js', './hostedCrossSourceRank.js', './hostedDiscoveryRank.js', './hostedPrimaryModel.js', './hostedRankScope.js', './hostedSearchAccuracy.js', './hostedSearchWording.js', './hostedStoreCheck.js', './ucpCheckoutEscalation.js',
    './ucpExpectedSeller.js', './ucpResponseShaper.js']);
  for (const [name, imports] of [
    ['hostedSearchWording', ['../../src/services/catalogSearchQuery.js']],
    ['hostedAnswerRank', ['../../src/services/catalogOfferIdentity.js', '../../src/services/catalogSearchQuery.js', '../../src/services/ucpLiveOfferRead.js',
      './catalogOptionProof.js', './hostedSearchAccuracy.js']],
  ]) {
    const moduleText = fs.readFileSync(path.join(ROOT, 'mcp-server/src', name + '.js'), 'utf8');
    assert.deepEqual([...moduleText.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]), imports);
    assert.doesNotMatch(moduleText, /\b(?:require\(|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|createWriteStream|localStorage|setex)/);
  }
  const scope = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedRankScope.js'), 'utf8');
  assert.deepEqual([...scope.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]), ['node:crypto']);
  assert.doesNotMatch(scope, /\b(?:require\(|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|localStorage)/);
  const ordering = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedDiscoveryRank.js'), 'utf8');
  assert.deepEqual([...ordering.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]).sort(),
    ['../../src/services/catalogDiscovery.js', '../../src/services/catalogSubject.js', './catalogOptionProof.js',
      './hostedPrimaryModel.js', './hostedSearchAccuracy.js']);
  assert.doesNotMatch(ordering, /\b(?:require\(|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|createWriteStream|localStorage|setex)/);
  const comparison = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedCatalogRelevance.js'), 'utf8');
  assert.match(comparison, /^import subject from "\.\.\/\.\.\/src\/services\/catalogSubject\.js";/m);
  assert.doesNotMatch(comparison.replace(/^import subject .+$/m, '') + fs.readFileSync(path.join(ROOT, 'src/services/catalogSubject.js'), 'utf8'),
    /\b(?:require\(|import\s|import\()/);
  const store = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedStoreCheck.js'), 'utf8');
  assert.deepEqual([...store.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]), ['./catalogOptionProof.js', './recallLive.js']);
  assert.doesNotMatch(store, /\b(?:require\(|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|localStorage)/);
  const guidance = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedSearchAccuracy.js'), 'utf8');
  const rank = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedCrossSourceRank.js'), 'utf8');
  assert.deepEqual([...rank.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]).sort(),
    ['../../src/services/catalogDiscovery.js', '../../src/services/catalogOfferIdentity.js', '../../src/services/ucpLiveOfferRead.js', './catalogOptionProof.js', './hostedTitleCandidate.js']);
  const titles = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedTitleCandidate.js'), 'utf8') +
    fs.readFileSync(path.join(ROOT, 'src/services/catalogOfferIdentity.js'), 'utf8');
  assert.doesNotMatch(titles, /\b(?:require\(|import\s|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|createWriteStream|localStorage|setex)/);
  assert.doesNotMatch(rank, /\b(?:require\(|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|localStorage)/);
  const guard = fs.readFileSync(path.join(ROOT, 'mcp-server/src/hostedPrimaryModel.js'), 'utf8');
  assert.match(guard, /^import discovery from "\.\.\/\.\.\/src\/services\/catalogDiscovery\.js";/);
  assert.doesNotMatch(guard.slice(guard.indexOf('\n')), /\b(?:require\(|import\s|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|localStorage)/);
  const languageImports = [...guidance.matchAll(/^import [^;\n]+ from "([^"]+)";$/gm)].map(m => m[1]);
  assert.deepEqual(languageImports, ['./hostedChineseRetrieval.js', './hostedJapaneseRetrieval.js']);
  const isolated = [guidance.replace(/^import [^;\n]+ from "[^"]+";$/gm, ''), ...languageImports.map(p =>
    fs.readFileSync(path.join(ROOT, 'mcp-server/src', p), 'utf8'))];
  for (const code of isolated) assert.doesNotMatch(code, /\b(?:require\(|import\s|import\(|fetch\(|axios|console\.|process\.|writeFile|appendFile|localStorage)/);
  const named = ['safety-kernel/src/errors.js', 'mcp-server/src/catalogPrimaryDecision.js', 'mcp-server/src/ucpResponseShaper.js',
    'mcp-server/src/hostedCatalogRelevance.js', 'src/services/catalogSubject.js']
    .map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  assert.equal(/\b(?:node:|fetch\(|axios|query\()/.test(named), false);
  const intent = fs.readFileSync(path.join(ROOT, 'src/findProductsMulti/intent.js'), 'utf8');
  const malay = fs.readFileSync(path.join(ROOT, 'src/services/sgMalayQuery.js'), 'utf8');
  const cap = fs.readFileSync(path.join(ROOT, 'src/findProductsMulti/queryLengthLimit.js'), 'utf8');
  assert.doesNotMatch(malay, /\bprocess\./);
  assert.doesNotMatch(malay + cap, /\b(?:require\(|import\s|import\(|fetch\(|axios|console\.|writeFile|appendFile|localStorage)/);
  assert.deepEqual([...intent.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map(m => m[1]), ['zod']);
  const proof = fs.readFileSync(path.join(ROOT, 'mcp-server/src/catalogOptionProof.js'), 'utf8');
  const matcher = fs.readFileSync(path.join(ROOT, 'src/services/catalogOptionEvidence.js'), 'utf8');
  const offerChecks = fs.readFileSync(path.join(ROOT, 'src/services/catalogOfferCompleteness.js'), 'utf8');
  assert.deepEqual(proof.split('\n', 2), [
    'import offerChecks from "../../src/services/catalogOfferCompleteness.js";',
    'import evidence from "../../src/services/catalogOptionEvidence.js";',
  ]);
  assert.doesNotMatch(proof.split('\n').slice(2).join('\n') + matcher + offerChecks, /\b(?:require\(|import\s|import\()/);
  assert.doesNotMatch(offerChecks, /\b(?:node:|fetch\(|axios|query\(|console\.|process\.|writeFile|appendFile|createWriteStream|INSERT\s+INTO|localStorage|setex|\.set\()/i);
  assert.equal(/\b(writeFile|appendFile|createWriteStream|INSERT\s+INTO|localStorage|setex|\.set\(\s*['"`]?cache)/i.test(src + intent + proof + matcher + named + guidance), false);
  const { view, serve } = buildView();
  await view.callTool('search_catalog', nativeSearch);
  for (const v of Object.values(serve.stateForTest())) assert.equal(typeof v, 'number');
});

test('wiring: just inside recall on exactly the /mcp and /ucp/mcp adapters, with the door\'s own auth context, never elsewhere', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const calls = [...src.matchAll(/globalCatalogServeSurface\(/g)].map((m) => m.index);
  assert.equal(calls.length, 2);
  const fnOf = (index) => {
    const names = [...src.slice(0, index).matchAll(/\nasync function (\w+)\(/g)];
    return names[names.length - 1][1];
  };
  assert.deepEqual(calls.map(fnOf), ['getCommerceRemoteMcpAdapter', 'getCommerceUcpMcpAdapter']);
  // Both adapters preserve the complete original stack for unenrolled users.
  assert.match(src, /const legacy = recallServeSurface\(globalCatalogServeSurface\(globalCatalogShadowSurface\(primary, shadowOptions\),\s*globalCatalogServeOptions\('mcp'\)\), recallServeOptions\(\)\)/);
  assert.match(src, /const legacy = recallServeSurface\(globalCatalogServeSurface\(surface, globalCatalogServeOptions\('ucp'\)\),\s*\{ \.\.\.recallServeOptions\(\), dialect: 'ucp' \}\)/);
  // The native door's last view keeps partner fields only (partnerSearchAnswer.js); the UCP dialect has its own shaper.
  assert.equal((src.match(/const federated = federatedCatalogSurface\(legacy, \{/g) || []).length, 2);
  assert.equal((src.match(/createRemoteMcpAdapter\(partnerSearchAnswerSurface\(withSlimTools\), \{/g) || []).length, 1);
  assert.equal((src.match(/createRemoteMcpAdapter\(ucpNameSearchSurface, \{/g) || []).length, 1);
  assert.equal((src.match(/rankedPrimary: recallServeSurface\(/g) || []).length, 2);
  // The agent comes from the invoke auth context the door built after verifying the key.
  const opts = src.slice(src.indexOf('function globalCatalogServeOptions('), src.indexOf('function globalCatalogServeOptions(') + 600);
  assert.match(opts, /invokeContext: getCatalogInvokeContext,/);
  assert.match(src, /function getCatalogInvokeContext\(\) \{\s*const context = getInvokeAuthContext\(\);\s*if \(context\?\.auth_mode !== 'mcp_oauth'\) return context;\s*return \{ \.\.\.context, hostedAgentId: mcpPurchaseIdentity\.catalogAgentId,\s*activeCatalogTesterId: \(\) => \(process\.env\.SHOPIFY_GLOBAL_CATALOG_LANE \|\| 'off'\)\.trim\(\)\.toLowerCase\(\) === 'off'\s*\? mcpPurchaseIdentity\.activeCatalogTesterId\(\) : null \};\s*\}/);
  assert.match(opts, /isSynthetic: isSyntheticCall,/);
  // Only the server imports the view; the /commerce/mcp host connector does not know it.
  for (const rel of ['mcp-server/src/hostCatalog.js', 'mcp-server/src/hostShopifyCatalogClient.js', 'mcp-server/src/hostShopifyOffers.js',
    'mcp-server/src/publicReadToolSurface.js', 'mcp-server/src/commerceToolSurface.js']) {
    assert.equal(fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('globalCatalogServe'), false, rel);
  }
});

test('sandbox: the partner sandbox refuses the setting by name', () => {
  const sandbox = require('../src/config/sandbox');
  assert.ok(sandbox.LIVE_READ_FLAGS.some((f) => f.name === 'SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS'));
});

test('both partner doors count observed and proven leads separately after deduplication', async () => {
  for (const dialect of ['mcp','ucp']) {
    const products = [1,2,3].map(n => {
      const v = catalogVariant(11000+n,'store'+(n === 3 ? 1 : n)+'.example.com',{title:'Plum'});
      v.options = [{name:'Shade',label:'Plum'}];
      if (n === 3) v.url = 'https://store1.example.com/products/item-11001';
      return {...catalogProduct(n,[v],'Lip Tint'), ...(n === 1 ? {variant_count:1, options:[{name:'Shade',values:[{label:'Plum'}]}]} : {})};
    });
    const {view,cap} = buildView({dialect,search:realClient(products).search});
    const out = await view.callTool('search_catalog', dialect === 'mcp'
      ? {...nativeSearch,query:'Lip Tint Plum'} : {catalog:{...ucpSearch.catalog,query:'Lip Tint Plum'}});
    const items = catalogItems(out);
    assert.equal(items.length,2,dialect);
    assert.equal(items.filter(i => i.observed_shopify_variant_id).length,1,dialect);
    assert.equal(items.filter(i => i.matched_shopify_variant_id).length,1);
    assert.equal(cap.info[0].observed_leads,1);
    assert.equal(cap.info[0].bound_leads,1);
    assert.equal(cap.info[0].appended,2);
    assert.equal(cap.info[0].duplicates,1);
    assert.doesNotMatch(JSON.stringify(cap.info),/Lip Tint|Plum|gid:|clk-|example\.com/);
  }
});

// --- price and stock limits (SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS) ------------------------------------------------

const LIMITS_FLAG = 'SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS';
const limitsEnv = (value) => ({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED, ...(value === undefined ? {} : { [LIMITS_FLAG]: value }) });
const ucpWith = ({ filters, context }) => ({ catalog: { query: QUERY, context: { address_country: 'US', ...context }, ...(filters ? { filters } : {}) } });
// Three sizes at 40, 60 and 80 dollars, the 60 sold out; a one-option product at 90; one whose price is unknown.
const sized = (n, prices, title) => catalogProduct(n, prices.map(([price, available = true], i) => {
  const v = catalogVariant(n * 100 + i, `shop-${n}.example.com`, { price, available, title: `Size ${i + 1}`,
    url: `https://shop-${n}.example.com/products/item-${n}?variant=${n * 100 + i}` });
  v.seller.id = `gid://shopify/Shop/${n}`;
  if (price === null) delete v.price;
  return v;
}), title);
const limitProducts = () => [sized(1, [[4000], [6000, false], [8000]], 'Shoe one'), sized(2, [[9000]], 'Shoe two'), sized(3, [[null]], 'Shoe three')];

test('limits: unset, or any value but 1, no search with a limit is sent, and the line names the inputs, never a value', async () => {
  for (const value of [undefined, '', '0', 'true', 'on', ' 1']) {
    for (const [dialect, args, names] of [
      ['mcp', { ...nativeSearch, price_max: 61.5 }, 'price_max'],
      ['mcp', { ...nativeSearch, in_stock_only: true, currency: 'USD' }, 'currency+in_stock_only'],
      ['ucp', ucpWith({ filters: { price: { max: 6150 } }, context: { language: 'en' } }), 'language+price'],
    ]) {
      const answer = dialect === 'ucp' ? ucpAnswer() : nativeAnswer();
      const { view, searchCalls, cap } = buildView({ dialect, env: limitsEnv(value), inner: innerSurface({ search_catalog: answer }) });
      assert.equal(await view.callTool('search_catalog', args), answer, 'the same object');
      assert.equal(searchCalls.length, 0);
      assert.equal(cap.info.length, 1);
      assert.equal(cap.info[0].reason, 'scoped_search');
      assert.equal(cap.info[0].narrowed_by, names);
      assert.doesNotMatch(JSON.stringify(cap.info), /61|6150|USD/);
    }
  }
});

test('limits: a search without one is the same with the setting on or off', async () => {
  for (const [dialect, args] of [['mcp', nativeSearch], ['ucp', ucpSearch]]) {
    const run = async (value) => {
      const calls = [];
      const { view, cap } = buildView({ dialect, env: limitsEnv(value), search: realClient(limitProducts(), calls).search });
      const out = await view.callTool('search_catalog', args);
      return { items: catalogItems(out).map(({ observed_at: _, ...item }) => item), body: calls[0].body, logged: Object.keys(cap.info[0]) };
    };
    const off = await run(undefined);
    assert.equal(off.items.length, 3);
    assert.equal(/options_outside_limits|narrowed_by/.test(JSON.stringify(off)), false);
    assert.deepEqual(await run('1'), off, dialect);
  }
});

// [title, reason] of the options an item says it left out.
const leftOut = (item) => (item.options_outside_limits || []).map((o) => { assert.deepEqual(Object.keys(o), ['title', 'reason']); return [o.title, o.reason]; });

test('limits: the price goes to Shopify in cents, and every option of the answer is held to it', async () => {
  const over = (n) => [`Size ${n}`, 'above_price_max'];
  const under = (n) => [`Size ${n}`, 'below_price_min'];
  for (const [dialect, args, sent, options, outside] of [
    ['mcp', { ...nativeSearch, price_max: 60 }, { max: 6000 }, ['Size 1', 'Size 2'], [over(3)]],
    ['mcp', { ...nativeSearch, price_max: 60, in_stock_only: true, currency: 'usd' }, { max: 6000 }, ['Size 1'], [['Size 2', 'sold_out'], over(3)]],
    ['mcp', { ...nativeSearch, price_max: 60, in_stock_only: false }, { max: 6000 }, ['Size 1', 'Size 2'], [over(3)]],
    ['mcp', { ...nativeSearch, price_min: 60, price_max: 80, page_size: 5 }, { min: 6000, max: 8000 }, ['Size 2', 'Size 3'], [under(1)]],
    ['mcp', { ...nativeSearch, price_min: 40.001 }, { min: 4001 }, ['Size 2', 'Size 3'], [under(1)]],
    ['mcp', { ...nativeSearch, price_max: 60, currency: null, category: '', merchant_id: '' }, { max: 6000 }, ['Size 1', 'Size 2'], [over(3)]],
    ['ucp', ucpWith({ filters: { price: { max: 6000 } } }), { max: 6000 }, ['Size 1', 'Size 2'], [over(3)]],
    ['ucp', ucpWith({ filters: { price: { max: 6000 }, available: true }, context: { currency: 'USD' } }), { max: 6000 }, ['Size 1'], [['Size 2', 'sold_out'], over(3)]],
    ['ucp', ucpWith({ filters: { price: { max: 6000 } }, context: { currency: '' } }), { max: 6000 }, ['Size 1', 'Size 2'], [over(3)]],
    ['ucp', ucpWith({ filters: { price: { max: 6000 } }, context: { currency: null } }), { max: 6000 }, ['Size 1', 'Size 2'], [over(3)]],
  ]) {
    const calls = [];
    const { view, cap } = buildView({ dialect, env: limitsEnv('1'), search: realClient(limitProducts(), calls).search });
    const out = await view.callTool('search_catalog', args);
    const items = catalogItems(out).filter((i) => i.title !== 'Shoe two');
    const said = JSON.stringify(args);
    assert.deepEqual(calls[0].body.params.arguments.catalog.filters, { ships_to: { country: 'US' }, price: sent }, said);
    assert.equal(calls[0].body.params.arguments.catalog.query, QUERY);
    assert.deepEqual(items.map((i) => i.title), ['Shoe one'], `${said}: no price to compare`);
    assert.equal(catalogItems(out).length, sent.max ? 1 : 2, `${said}: 90 dollars`);
    assert.deepEqual(items[0].catalog_variants.map((v) => v.title), options, said);
    assert.deepEqual(leftOut(items[0]), outside, said);
    assert.equal(out.shopify_catalog_note, `${serveMod.HOW_TO_BUY} ${serveMod.LEFT_OUT}`);
    assert.equal(cap.info[0].reason, 'ok');
    assert.ok(cap.info[0].narrowed_by.includes('price'), 'the names of the limits');
    assert.doesNotMatch(JSON.stringify(cap.info), /[4-8]000|79|USD|usd/);
  }
});

test('limits: money is exact at the limit, in cents and in currencies without them', async () => {
  const read = (o, currency) => serveMod.limitsIn({ minor: false, ...o }, currency);
  for (const [given, currency, price] of [
    [{ max: 19.99 }, 'USD', { max: 1999 }], [{ max: 1.15 }, 'USD', { max: 115 }], [{ max: 0.07 }, 'USD', { max: 7 }], [{ min: 1.1 }, 'USD', { min: 110 }],
    [{ max: 19.999 }, 'USD', { max: 1999 }], [{ min: 0 }, 'USD', { min: 0 }], [{ min: 20, max: 20 }, 'USD', { min: 2000, max: 2000 }],
    [{ max: 1500 }, 'JPY', { max: 1500 }], [{ min: 1500.5 }, 'JPY', { min: 1501 }], [{ max: 1.5 }, 'KWD', { max: 1500 }],
    [{ max: 6000, minor: true }, 'SGD', { max: 6000 }], [{ max: 6000, minor: true, currency: 'JPY' }, 'JPY', { max: 6000 }],
  ]) assert.deepEqual(read(given, currency), { price, inStock: undefined }, JSON.stringify([given, currency]));
  // Nothing between them once rounded; no number; and hundredths of a currency that has none.
  for (const [given, currency] of [[{ min: 10.001, max: 10.004 }, 'USD'], [{ max: 0.004 }, 'USD'], [{ max: 0 }, 'USD'], [{ min: 80, max: 60 }, 'USD'],
    [{ max: 1e300 }, 'USD'], [{ max: 6000, minor: true }, 'JPY'], [{ max: 60, currency: 'EUR' }, 'USD'], [{ inStock: true, currency: 'EUR' }, 'USD']]) {
    assert.equal(read(given, currency), null, JSON.stringify([given, currency]));
  }
});

test('limits: a price past 32 bits is checked here and not sent, so Shopify has nothing to refuse', async () => {
  for (const [args, sent, shown] of [
    [{ price_max: 21474836.47 }, { max: 2147483647 }, 2], [{ price_max: 21474836.48 }, undefined, 2],
    [{ price_min: 50, price_max: 1e9 }, { min: 5000 }, 2], [{ price_min: 1e9 }, undefined, 0],
  ]) {
    const calls = [];
    const { view } = buildView({ env: limitsEnv('1'), search: realClient(limitProducts(), calls).search });
    const items = catalogItems(await view.callTool('search_catalog', { ...nativeSearch, ...args }));
    assert.deepEqual(calls[0].body.params.arguments.catalog.filters.price, sent, JSON.stringify(args));
    assert.equal(items.length, shown, JSON.stringify(args));
  }
});

test('limits: in stock only leaves out what is marked sold out, keeps what says nothing, and sends no price', async () => {
  const products = [sized(1, [[4000], [6000, false]], 'Shoe one'), sized(2, [[9000, false]], 'Shoe two'), sized(3, [[null, null]], 'Shoe three')];
  const calls = [];
  const { view } = buildView({ env: limitsEnv('1'), search: realClient(products, calls).search });
  const items = catalogItems(await view.callTool('search_catalog', { ...nativeSearch, in_stock_only: true }));
  assert.deepEqual(calls[0].body.params.arguments.catalog.filters, { ships_to: { country: 'US' } }, 'Shopify sends sale-ready items unless told otherwise');
  assert.deepEqual(items.map((i) => [i.title, i.catalog_variants.length, leftOut(i)]), [['Shoe one', 1, [['Size 2', 'sold_out']]], ['Shoe three', 1, []]]);
});

test('limits: an item whose only option inside the price is sold out is no answer, unless sold out was asked for', async () => {
  const products = () => [sized(1, [[1500, false], [9000]], 'Shoe one'), sized(2, [[1500, null], [1600, false]], 'Shoe two')];
  for (const [extra, titles] of [[{}, ['Shoe two']], [{ in_stock_only: true }, ['Shoe two']], [{ in_stock_only: false }, ['Shoe one', 'Shoe two']]]) {
    const { view } = buildView({ env: limitsEnv('1'), search: realClient(products()).search });
    const items = catalogItems(await view.callTool('search_catalog', { ...nativeSearch, price_max: 20, ...extra }));
    assert.deepEqual(items.map((i) => i.title), titles, JSON.stringify(extra));
  }
  const { view } = buildView({ env: limitsEnv('1'), search: realClient([sized(1, [[1500, false]], 'Shoe one')]).search });
  assert.equal(catalogItems(await view.callTool('search_catalog', nativeSearch)).length, 1, 'without a limit it is served, marked sold out');
});

// A lip tint in shades at the prices given. `listed` is what Shopify says the shades are, `count` how many options.
const tint = (prices, { listed = Object.keys(prices), count } = {}) => {
  const p = sized(1, Object.values(prices).map((n) => [n]), 'Lip Tint');
  p.variants.forEach((v, i) => { v.title = Object.keys(prices)[i]; v.options = [{ name: 'Shade', label: v.title }]; });
  return [{ ...p, ...(count ? { variant_count: count } : {}), options: [{ name: 'Shade', values: listed.map((label) => ({ label })) }] }];
};
const LEADS = ['matched_shopify_variant_id', 'observed_shopify_variant_id', 'shclid'];
const tints = async (query, products, extra = { price_max: 20 }) => {
  const { view } = buildView({ env: limitsEnv('1'), search: realClient(products).search });
  return catalogItems(await view.callTool('search_catalog', { ...nativeSearch, query, ...extra }));
};

test('limits: a shade over the limit is named as such, however the buyer words it, and no other shade stands in for it', async () => {
  for (const count of [undefined, 2, 5]) {
    for (const query of ['Lip Tint Rose', 'rose lip tint', 'Lip Tint in Rose', 'long lasting rose lip tint', 'Lip Tint']) {
      const [item] = await tints(query, tint({ Plum: 1500, Rose: 2500 }, { count }));
      assert.deepEqual(item.catalog_variants.map((v) => v.title), ['Plum'], query);
      assert.deepEqual(leftOut(item), [['Rose', 'above_price_max']], query);
      assert.equal(item.catalog_list_price, null, query);
      assert.equal(item.catalog_available, null, query);
      for (const field of ['product_url', 'requested_option_confirmed', ...LEADS]) assert.equal(field in item, false, `${query}: ${field}`);
    }
  }
  // Named and inside the limit: the same listing as without one, beside what was left out.
  const [plum] = await tints('Lip Tint Plum', tint({ Plum: 1500, Rose: 2500 }, { count: 2 }));
  const [free] = await tints('Lip Tint Plum', tint({ Plum: 1500, Rose: 2500 }, { count: 2 }), {});
  assert.match(plum.matched_shopify_variant_id, /ProductVariant\/100\b/);
  for (const field of ['product_url', 'catalog_list_price', 'catalog_available', ...LEADS]) assert.deepEqual(plum[field], free[field], field);
  assert.deepEqual(leftOut(plum), [['Rose', 'above_price_max']]);
  assert.deepEqual(await tints('Lip Tint Rose', tint({ Rose: 2500 })), [], 'nothing left to offer');
});

test('limits: when Shopify may have trimmed a product to what fits the price, the option left is no sole listing', async () => {
  const trimmed = () => tint({ Plum: 1500 }, { listed: ['Plum', 'Rose'] });
  for (const query of ['Lip Tint', 'rose lip tint', 'Lip Tint Rose']) {
    const [item] = await tints(query, trimmed());
    assert.deepEqual(item.catalog_variants.map((v) => v.title), ['Plum'], query);
    assert.equal(item.variant_coverage, 'unknown', query);
    assert.equal(item.catalog_list_price, null, query);
    for (const field of ['product_url', 'options_outside_limits', ...LEADS]) assert.equal(field in item, false, `${query}: ${field}`);
  }
  // The buyer named the option that came back; a product with one option; and no price in the search: as before.
  assert.match((await tints('Lip Tint Plum', trimmed()))[0].observed_shopify_variant_id, /ProductVariant\/100\b/);
  assert.equal((await tints('Lip Tint', tint({ Plum: 1500 })))[0].catalog_list_price.amount_minor, 1500);
  for (const extra of [{}, { in_stock_only: true }]) assert.equal((await tints('Lip Tint', trimmed(), extra))[0].catalog_list_price.amount_minor, 1500);
});

test('limits: what Shopify cannot be held to still keeps the search here, and the line says what it was', async () => {
  const mcp = (extra) => ['mcp', { ...nativeSearch, ...extra }];
  const ucp = (o) => ['ucp', ucpWith(o)];
  for (const [[dialect, args], names] of [
    [mcp({ merchant_id: 'm_1', price_max: 60 }), 'merchant_id+price_max'],
    [mcp({ category: 'shoes', in_stock_only: true }), 'category+in_stock_only'],
    [mcp({ price_max: 60, currency: 'EUR' }), 'currency+price_max'], [mcp({ in_stock_only: true, currency: 'EUR' }), 'currency+in_stock_only'],
    [mcp({ price_max: 60, currency: 'dollars' }), 'currency+price_max'], [mcp({ price_max: 60, currency: 7 }), 'currency+price_max'],
    [mcp({ price_max: 0 }), 'price_max'], [mcp({ price_max: -5 }), 'price_max'], [mcp({ price_max: '60' }), 'price_max'],
    [mcp({ price_max: NaN }), 'price_max'], [mcp({ price_min: 80, price_max: 60 }), 'price_max+price_min'],
    [mcp({ in_stock_only: 'yes' }), 'in_stock_only'],
    [mcp({ colour_of_the_buyers_door: 'red', price_max: 60 }), 'other+price_max'],
    [mcp({ query: `${QUERY} under $50` }), 'query'], [mcp({ query: `${QUERY} under $50`, price_max: 60 }), 'price_max+query'],
    [ucp({ filters: { categories: ['shoes'], price: { max: 6000 } } }), 'categories+price'],
    [ucp({ filters: { price: { max: 60.5 } } }), 'price'], [ucp({ filters: { price: { max: 6000, step: 1 } } }), 'price'],
    [ucp({ filters: { price: null } }), 'price'], [ucp({ filters: { price: { max: 6000 } }, context: { currency: 'EUR' } }), 'currency+price'],
    [ucp({ filters: { price: { max: 6000 } }, context: { intent: 'gift' } }), 'intent+price'],
    [['ucp', { catalog: { ...ucpWith({ filters: { available: true } }).catalog, signals: {} } }], 'available+signals'],
    [['ucp', { catalog: { ...ucpSearch.catalog, pagination: { limit: 5, offset: 5 } } }], 'pagination'],
  ]) {
    const { view, searchCalls, cap } = buildView({ dialect, env: limitsEnv('1') });
    assert.equal(catalogItems(await view.callTool('search_catalog', args)).length, 0);
    assert.equal(searchCalls.length, 0, JSON.stringify(args));
    assert.equal(cap.info[0].reason, 'scoped_search');
    assert.equal(cap.info[0].narrowed_by, names, JSON.stringify(args));
  }
  // A price without a currency is in the market's own, on both doors.
  for (const [dialect, args, sent] of [
    ['ucp', { catalog: { query: QUERY, context: { address_country: 'SG' }, filters: { price: { max: 6000 } } } }, { max: 6000 }],
    ['ucp', { catalog: { query: QUERY, context: { address_country: 'SG', currency: 'SGD' }, filters: { price: { max: 6000 } } } }, { max: 6000 }],
    ['mcp', { query: QUERY, market: 'SG', price_max: 60 }, { max: 6000 }],
    ['mcp', { query: QUERY, market: 'SG', price_max: 60, currency: 'USD' }, null],
    ['mcp', { ...nativeSearch, price_max: 60, page: 2 }, null],
  ]) {
    const { view, searchCalls } = buildView({ dialect, env: limitsEnv('1') });
    await view.callTool('search_catalog', args);
    assert.deepEqual(searchCalls.map((c) => [c.price, c.currency]), sent ? [[sent, 'SGD']] : [], JSON.stringify(args));
  }
});

// --- how many products (SHOPIFY_GLOBAL_CATALOG_MAX_PRODUCTS) --------------------------------------------------------

const withEnv = (more) => ({ SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: LISTED, ...more });
const manyProducts = (count) => Array.from({ length: count }, (_, i) => catalogProduct(100 + i, [catalogVariant(9000 + i, `shop-m${i}.example.com`)]));

test('how many: one to twenty by the setting, ten without it or with anything else, asked for and served', async () => {
  const none = serveMod.SERVE_MAX_ITEMS;
  assert.equal(none, 10);
  for (const [value, count] of [[undefined, none], ['', none], ['20', 20], [' 15 ', 15], ['1', 1], ['0', none], ['21', none], ['99', none], ['-5', none], ['12.5', none], ['twenty', none], ['020', none]]) {
    assert.equal(serveMod.maxItemsOf({ SHOPIFY_GLOBAL_CATALOG_MAX_PRODUCTS: value }), count, String(value));
    for (const [dialect, args] of [['mcp', nativeSearch], ['ucp', ucpSearch]]) {
      const calls = [];
      const { view, cap } = buildView({ dialect, env: withEnv(value === undefined ? {} : { SHOPIFY_GLOBAL_CATALOG_MAX_PRODUCTS: value }), search: realClient(manyProducts(30), calls).search });
      const out = await view.callTool('search_catalog', args);
      assert.deepEqual([calls[0].body.params.arguments.catalog.pagination.limit, catalogItems(out).length, cap.info[0].appended], [count, count, count], `${value} ${dialect}`);
      assert.deepEqual(catalogItems(out).map((i) => i.title), manyProducts(count).map((p) => p.title), 'in the order Shopify sent them');
    }
  }
});

test('how many: the same number stands in for a search of ours that ran out of time', async () => {
  const { PivotaCommerceError } = await import('../safety-kernel/src/errors.js');
  const late = new PivotaCommerceError('CATALOG_SEARCH_TIMEOUT', { operation: 'find_products_multi', upstream_timeout: true });
  for (const [value, count] of [['20', 20], ['', 10]]) {
    const inner = { ...innerSurface({}), callTool: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); throw late; } };
    const { view } = buildView({ inner, env: withEnv({ SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH: '1', SHOPIFY_GLOBAL_CATALOG_MAX_PRODUCTS: value }), search: realClient(manyProducts(30)).search });
    assert.equal(catalogItems(await view.callTool('search_catalog', nativeSearch)).length, count);
  }
});

// --- the category as words (SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS) --------------------------------------------------

const inCategory = (category, { query = QUERY, ...more } = {}) => ({ query, market: 'US', category, ...more });
const inCategories = (categories, { query = QUERY, filters = {}, ...more } = {}) => ({ catalog: { query, context: { address_country: 'US' }, filters: { categories, ...filters }, ...more } });
const categoryEnv = (more) => withEnv({ SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS: '1', ...more });

test('partner privacy checks the full query and category, and the exact text that would leave', async (t) => {
  const old = process.env.SEARCH_BUDGET_REQUIRE_MARKER;
  t.after(() => {
    if (old === undefined) delete process.env.SEARCH_BUDGET_REQUIRE_MARKER;
    else process.env.SEARCH_BUDGET_REQUIRE_MARKER = old;
  });
  process.env.SEARCH_BUDGET_REQUIRE_MARKER = '1';
  const env = categoryEnv();
  // These product names include numbers, street words and personal phrases
  // that are also common in ordinary partner searches.
  const products = [
    // Shoes and apparel
    'size 10 womens trail running shoes', 'mens size 9 court shoes', 'nike pegasus 41 gore tex trail',
    'size 8 dress square neck', '4 in heel pumps square toe', 'air jordan 1 court purple',
    'size 7 trail shoes', 'new balance 1080 road running shoes', 'hoka speedgoat 6 trail',
    'adidas court shoes', '55mm road bike wheels', '4 inch heel pumps square toe',
    'waterproof road bike gloves', 'blue street style jacket', 'size 10 1/2',
    'women’s size 8 tennis court sneakers', 'trail shoes with 4 mm drop',
    // Beauty
    'elizabeth arden 5th avenue', 'elizabeth arden fifth avenue', 'bond no 9 park avenue',
    '1 fl oz serum dr jart', '100 g cream dr dennis gross', 'spf 50 dr jart sunscreen',
    'dr dennis gross peel 30 ct', '3 step skin care dr barbara sturm', 'jo malone',
    'st tropez tan', 'st ives scrub', '2 in 1 shampoo dr squatch', 'dr squatch soap 5 pack',
    '25 count dr teals', 'chanel no 5', 'mail order brow kit', 'way of will deodorant',
    '30 ml serum dr jart', '2 pack cream dr dennis gross', 'dr jart cream 50 ml',
    // Home, electronics and gifts
    'king size bed 6 drawer', '60 inch round table', '2 tier square cake stand', '500 gb usb drive',
    '2 terabyte external hard drive', '3 way light bulb', '12 cup coffee maker', '8 place setting dinnerware',
    '24 piece place settings', '5 gallon plant pot circle', 'apartment 2 seat sofa', 'unit 2 shelf',
    'monopoly park place 2 player', 'abbey road vinyl', 'sesame street', 'sesame street toys',
    'security code lock', 'confirmation dress', 'my name necklace', 'token ring gold',
    'email marketing book', 'wall street poster', 'coach bag', '1000 piece puzzle paris street',
    '42 inch tv stand', 'living at home sofa', 'dog crate 36 inch close mesh',
    '6 piece dinner set square plates', '500 ml bottle one way valve', 'address book leather',
    'password notebook', 'iphone 15 pro 256gb', 'mug Fictional Avenue', '128 gb flash drive',
    'security code keypad', 'my name bracelet', 'email marketing guide', 'living at home blanket',
    'usb 3.0 portable drive', 'usb 3 external hard drive', 'street name sign kit',
    // Counts, saints’ names and products that resemble a field label
    '501 levis straight way fit', 'air max 90 court', '3 piece wall street suit',
    '574 new balance road shoe', '2 pack abbey road tshirt', '4 person tent trail',
    '12 oz street coffee mug', '6 ft christmas tree lane', '100 cotton square scarf',
    '1 carat square ring', '7 day pill box square', '90s street wear', '20 inch road bike tire',
    '700c road bike tube', '4x4 off road tires', '2 burner stove', '5 star dr brown bottles',
    '8 oz dr brown bottles', '4 pack dr brown bottles', '3 month supply dr ho', '1460 dr martens',
    '1461 dr martens smooth', 'size 8 dr martens 1460', '2976 dr martens chelsea',
    '24 hour dr scholls insoles', 'dr scholls size 9', '2 pairs dr scholls',
    '10 dollar st patricks day shirt', '30 day st johns wort', '3 wick candle', '9 west pumps', '21 drops',
    '1 gallon st augustine seed', '1000 thread count sheets', '400 thread king sheets way',
    '2023 topps chrome', '6 foot table plaza', '3 seat sofa', 'password keeper book', 'address labels',
    'address book', 'token of love necklace', 'api skincare', 'otp thigh boots', 'otp boots black',
    'mail organizer', 'ship to shore toy', 'security camera', 'bearer bonds poster',
    'order number stickers', 'call me by your name book', 'call me maybe shirt', 'patient gown', 'otp',
    'date of birth necklace', 'birth date necklace', 'pin code lock', 'door lock pin code',
    'phone number tag for dogs', 'dog tag with phone number', 'credit card holder', 'credit card wallet',
    'passcode lock box', 'password journal', 'return address stamp', 'address sign for house',
    'house address numbers', 'custom address stamp', 'apartment 9 perfume', 'unit 1 toner',
    'suite 7 bedding', 'leather password organizer with tabs', 'pocket password log book',
    'embossed return address labels', 'RFID credit card case', 'engraved phone number keychain',
    '12 month st ives calendar', '6 person cabin tent trail', 'shipping label address stamp',
    'wedding address books', '3 day st tropez mousse', '6 pack St. John’s wort',
    '20 dollar st augustine poster', 'handmade password log', 'travel password book',
    '2 bottle st ives cleanser', '2 boxes st johns wort', '2 tube st tropez set',
  ];
  // The existing price parser treats these as budgeted under both protocols.
  const budgeted = new Set(['air max 90 court', '10 dollar st patricks day shirt', '20 dollar st augustine poster']);
  for (const dialect of ['mcp', 'ucp']) {
    const answer = dialect === 'mcp' ? nativeAnswer() : ucpAnswer();
    const { view, searchCalls, cap, surface } = buildView({ dialect, env, search: async () => [],
      inner: innerSurface({ search_catalog: answer }) });
    for (const [query, category] of [
      ['mug my password sunflower'], ['mug', 'Home > my password sunflower'],
      ['mug pass', 'word sunflower'], ['mug my', 'phone'], ['mug 15 Fictional', 'Home > Street'],
      ['mug pass', 'word > sunflower'], ['mug 15 Fictional', 'Street > Mugs'], ['password', 'notebook sunflower'],
      ['mug', 'password > sunflower'], ['mug 123 G St NW'], ['mug 11, Fictional St'], ['mug Apt 4B'],
      ['mug myPassword sunflower'], ['mug shippingAddress sunflower'], ['mug 15-B Fictional St'],
      ['mug my password notebook'], ['token ring gold my pin is blue'], ['mug pwd=sunflower'],
      ['mug pass\u200bword sunflower'], ['mug ＰＡＳＳＷＯＲＤ sunflower'], ['mug passphrase sunflower'],
      ['mug password=sunflower@example.org extra'], ['mug\u0001sunflower'],
      ['mug '.repeat(45) + 'sunflower is my password'], // The label ends after the cut.
      ['mug '.repeat(48) + 'sunflower.example.com'], // Only the input has the full domain.
      ['mug '.repeat(48) + 'passwordless lock'], // The cut itself creates a label.
      ['mug '.repeat(125) + 'password sunflower'], ['mug １２３B Fictional Rd.'],
      ['30 ml serum dr jart 15 Fictional Street'], ['mug P.O. Box 54'], ['mug living at 15 Fictional Avenue'],
      ['lamp to 1234 Sample Oak Street'], ['1234 Sample Oak Street lamp'], ['12B Sample Oak Street lamp'],
      ['lamp 15 Fictional St'], ['lamp 9 Elm Court'], ['lamp 221 Hill Drive, Springfield'],
      ['lamp 77 River Way 90210'], ['ship 4 Oak Ln'],
      ['mug 18 North Wild Rose Boulevard'], ['earbuds 19 Pine Place Apt 3B'], ['box 43 Cedar Square'],
      ['shirt 7 Forest Drive West'], ['mug house number 15 Maple Drive'], ['chair 33 W. 5th Avenue'],
      ['mug 35 Martin Luther King Jr Blvd'], ['mug Sample Oak Street 12345'],
      ['mug security code 321'], ['mug my name is Jane Sample'], ['mug my email is sunflower@example.org'],
      ['security code lock 14 Forest Court'], ['my name necklace my password sunflower'],
      ['mug shipping_address sunflower'], ['mug contraseña sunflower'], ['mug 密码 sunflower'],
      ['desk 42 Fictional Avenue'], ['desk 42 Fictional Avenue apt 3'], ['1600 Sample Parkway desk'],
      ['desk 7 Old Sample Mill Road'], ['desk 350 West Sample 5th Ave'], ['desk 350 5th Ave'],
      ['desk 18 Elm Dr'], ['desk 18 Elm Drive Springfield'], ['desk 18 Elm Drive, Springfield'],
      ['desk 18 Elm Drive Springfield 62704'], ['desk 18 Elm Ct unit 4'], ['desk 1 Main St'],
      ['desk 99 St Marks Place'], ['desk 5 Cherry Tree Lane London'], ['desk 221B Fictional Street'],
      ['desk 100 Court St'], ['desk 12 Drive Way'], ['desk po box 99'], ['desk 4 Privet Close'],
      ['desk password is tulip'], ['desk pwd: tulip'], ['desk my email is x'], ['desk my phone 5550100'],
      ['desk cvv 123'], ['desk otp 123456'], ['desk i live at 12 Elm'],
      ['leather password organizer my password sunflower'], ['password notebook password=violet'],
      ['my password journal'], ['mug sunbeam is my password'], ['credit card holder my card number is 1234'],
      ['return address labels 48 Maple Court Lake View 44101'], ['desk 18B Elm Dr New York NY 10001'],
      ['shirt 44 St Johns Rd'], ['lamp 99 St Augustine Ave Apt 7'], ['mug my address is Fictional Village'],
      ['lamp 62 Fern Pl River Falls, WI 54022'], ['credit card: 1234'], ['pin code=blue'],
      ['my date of birth March fifth'], ['phone number 01555'], ['order number #ABCDE'],
      ['my token sunflower'], ['token=violet'], ['patient: sunflower'], ['call me at 555'],
      ['mug passcode 8932'], ['mug passcode sunflower'], ['mug password journal123'], ['address 123 Oak'],
      ['shipping address somewhere'], ['12 North Main St Johns NY 12345'], ['desk 13 Hill Drive, Near Lake'],
      ['wallet address: Fictional Village'], ['otp is 1200'], ['my address book'],
      ['mug secret is my passcode'], ['book password: notebook'], ['shirt password notebook pwd=violet'],
      ['password journal', 'Home > my password sunflower'], ['return address stamp 39 Maple', 'Court'],
    ]) {
      const args = dialect === 'mcp' ? { query, ...(category && { category }) }
        : { catalog: { query, ...(category && { filters: { categories: [category] } }) } };
      assert.equal(await view.callTool('search_catalog', args), answer);
      assert.equal(surface.seen.at(-1).args, args);
      assert.equal(searchCalls.length, 0, `${dialect} unexpectedly sent ${query}`);
      assert.equal(cap.info.length, surface.seen.length, 'one skip reason for every primary request');
      assert.equal(cap.info.at(-1).reason, 'query_sensitive');
    }
    assert.doesNotMatch(JSON.stringify([cap.info, cap.warn]), /sunflower|Fictional|mug|password|Sample|Springfield/i);
    for (const query of products) {
      const before = searchCalls.length;
      await view.callTool('search_catalog', dialect === 'mcp' ? { query } : { catalog: { query } });
      if (budgeted.has(query)) {
        assert.deepEqual([searchCalls.length, cap.info.at(-1).reason], [before, 'scoped_search'], query);
        continue;
      }
      assert.equal(searchCalls.length, before + 1, `${dialect} must send ${query} once`);
      assert.equal(searchCalls.at(-1).query, query);
    }
  }
});

test('category: unset, or any value but 1, a search in a category is not sent, as before', async () => {
  for (const value of [undefined, '', '0', 'true', 'on', ' 1']) {
    for (const [dialect, args, name] of [['mcp', inCategory('shoes'), 'category'], ['ucp', inCategories(['shoes']), 'categories']]) {
      const answer = dialect === 'ucp' ? ucpAnswer() : nativeAnswer();
      const { view, searchCalls, cap } = buildView({ dialect, env: withEnv({ SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS: '1', SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS: value }), inner: innerSurface({ search_catalog: answer }) });
      assert.equal(await view.callTool('search_catalog', args), answer);
      assert.deepEqual([searchCalls.length, cap.info[0].reason, cap.info[0].narrowed_by], [0, 'scoped_search', name]);
    }
  }
});

test('category: its words go beside the buyer\'s, once, and our own search is asked exactly what the buyer asked', async () => {
  for (const [category, query, sent] of [
    ['Serums', 'hydrating', 'hydrating Serums'],
    ['Beauty > Skincare > Serums', 'hydrating', 'hydrating Serums'], ['beauty/skincare/face_serum/', 'hydrating', 'hydrating face serum'],
    // What the buyer said already is not said again, however it is written.
    ['Serums', 'hydrating serum', 'hydrating serum'], ['serum', 'Hydrating SERUMS, light', 'Hydrating SERUMS, light'], ['Face Serum', 'serum for the face', 'serum for the face'],
    ['Hair & Body', 'mild soap', 'mild soap Hair Body'], ['Gas', 'gas lamp', 'gas lamp'], ['精华', '保湿', '保湿 精华'],
    // The category alone is something to look for.
    ['lipstick', '', 'lipstick'],
    ['', 'hydrating', 'hydrating'], [null, 'hydrating', 'hydrating'],
  ]) {
    for (const [dialect, args] of [['mcp', inCategory(category, { query })], ['ucp', inCategories([category], { query })], ['ucp', inCategories(category === '' ? [] : [category, ''], { query })]]) {
      const frozen = deepFreeze(args);
      const { view, surface, searchCalls, cap } = buildView({ dialect, env: categoryEnv() });
      const out = await view.callTool('search_catalog', frozen);
      assert.deepEqual(searchCalls.map((c) => c.query), [sent], JSON.stringify(args));
      assert.equal(surface.seen[0].args, frozen);
      assert.equal(catalogItems(out).length, 10);
      assert.deepEqual([cap.info[0].reason, cap.info[0].narrowed_by], ['ok', dialect === 'ucp' ? 'categories' : 'category']);
      assert.equal(/serum|lipstick|hydrating/i.test(JSON.stringify(cap.info)), false, 'the line names the input, never its value');
    }
  }
});

test('category: several, a code, a link, a sentence or no text keep the search here', async () => {
  for (const [dialect, args] of [
    ['ucp', inCategories(['shoes', 'boots'])], ['ucp', inCategories([{ id: 'shoes' }])], ['ucp', inCategories('hb-3-2')], ['mcp', inCategory('10042')], ['mcp', inCategory('gid://catalog/TaxonomyCategory/shoes')],
    ['mcp', inCategory('things for a long walk outside')], ['mcp', inCategory(7)], ['mcp', inCategory({ name: 'shoes' })], ['mcp', inCategory(['shoes', 'boots'])],
    // Everything else that keeps a search here still does.
    ['mcp', inCategory('shoes', { merchant_id: 'm_1' })], ['mcp', inCategory('shoes', { query: `${QUERY} under $50` })], ['mcp', inCategory('shoes', { price_max: 60 })],
    ['ucp', inCategories(['shoes'], { filters: { material: 'mesh' } })], ['ucp', inCategories(['shoes'], { signals: {} })],
  ]) {
    const { view, searchCalls, cap } = buildView({ dialect, env: categoryEnv() });
    assert.equal(catalogItems(await view.callTool('search_catalog', args)).length, 0);
    assert.deepEqual([searchCalls.length, cap.info[0].reason], [0, 'scoped_search'], JSON.stringify(args));
  }
  const { view, searchCalls } = buildView({ env: categoryEnv() });
  await view.callTool('search_catalog', inCategory('shoes', { page: 2 }));
  assert.equal(searchCalls.length, 0);
});

test('category: with a price limit both hold, and what must not leave is taken out of a category too', async () => {
  const env = categoryEnv({ SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS: '1' });
  for (const [dialect, args, names] of [['mcp', inCategory('Sneakers', { price_max: 61 }), 'category+price_max'], ['ucp', inCategories(['Sneakers'], { filters: { price: { max: 6100 } } }), 'categories+price']]) {
    const { view, searchCalls, cap } = buildView({ dialect, env, search: realClient(limitProducts()).search });
    const out = await view.callTool('search_catalog', args);
    assert.deepEqual([searchCalls[0].query, searchCalls[0].price, cap.info[0].narrowed_by], [`${QUERY} Sneakers`, { max: 6100 }, names]);
    assert.deepEqual(catalogItems(out).map((i) => i.title), ['Shoe one']);
  }
  const { view, searchCalls } = buildView({ env });
  await view.callTool('search_catalog', inCategory('jane@example.com'));
  assert.deepEqual(searchCalls.map((c) => c.query), [QUERY]);
});

test('category: the option is chosen by the buyer\'s words, as without a category', async () => {
  const served = async (args, env) => {
    const { view, searchCalls } = buildView({ env, search: realClient(tint({ Plum: 1500, Rose: 2500 }, { count: 2 })).search });
    const items = catalogItems(await view.callTool('search_catalog', args)).map(({ observed_at: _, ...item }) => item);
    return { items, sent: searchCalls[0].query };
  };
  // "Rose" as a category is no choice of the shade. An email address is taken out, and then no shade is chosen either way.
  for (const [query, chosen, said] of [['Lip Tint Plum', true, 'Lip Tint Plum Rose'], ['Lip Tint', false, 'Lip Tint Rose'], ['Lip Tint Plum jane@example.com', false, 'Lip Tint Plum Rose']]) {
    const plain = await served({ query, market: 'US' }, withEnv());
    assert.equal(plain.items.length, 1);
    assert.equal(/ProductVariant\/100\b/.test(plain.items[0].matched_shopify_variant_id), chosen, query);
    assert.deepEqual(await served(inCategory('Rose', { query }), categoryEnv()), { items: plain.items, sent: said }, query);
  }
});

// --- the word about both lists (SHOPIFY_GLOBAL_CATALOG_BOTH_LISTS_NOTE) ----------------------------------------------

test('both lists: the note says how to choose between them, only when both have products and the setting is 1', async () => {
  const said = 'products and shopify_catalog_results answer the same search. Choose by how well a product fits the buyer\'s words, not by the list it comes from.';
  const empty = deepFreeze({ status: 'success', products: [], total: 0 });
  for (const value of [undefined, '', '0', 'true', '1']) {
    for (const [dialect, args, inner, products] of [['mcp', nativeSearch, nativeAnswer(), 1], ['ucp', ucpSearch, ucpAnswer(), 1], ['mcp', nativeSearch, empty, 0]]) {
      const { view } = buildView({ dialect, env: withEnv({ SHOPIFY_GLOBAL_CATALOG_BOTH_LISTS_NOTE: value }), inner: innerSurface({ search_catalog: inner }) });
      const out = await view.callTool('search_catalog', args);
      assert.equal(out.products.length, products);
      assert.equal(out.shopify_catalog_note, value === '1' && products ? `${said} ${serveMod.HOW_TO_BUY}` : serveMod.HOW_TO_BUY, `${value} ${dialect} ${products}`);
    }
  }
  // What the note says about options left out stays at its end.
  const { view } = buildView({ env: withEnv({ SHOPIFY_GLOBAL_CATALOG_BOTH_LISTS_NOTE: '1', SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS: '1' }), search: realClient(limitProducts()).search });
  const out = await view.callTool('search_catalog', { ...nativeSearch, price_max: 61 });
  assert.equal(out.shopify_catalog_note, `${said} ${serveMod.HOW_TO_BUY} ${serveMod.LEFT_OUT}`);
  // Nothing from Shopify: no note.
  const none = buildView({ env: withEnv({ SHOPIFY_GLOBAL_CATALOG_BOTH_LISTS_NOTE: '1' }), search: async () => [] });
  assert.equal('shopify_catalog_note' in await none.view.callTool('search_catalog', nativeSearch), false);
});

// --- the catalog instead of our own list (SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS) ----------------------------

const replacing = (ids = LISTED, more = {}) => withEnv({ SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS: ids, ...more });
const ownPage = (titles, more = {}) => deepFreeze({ status: 'success', success: true, products: titles.map((title, i) => ({ ...OWN_ROW, product_id: `sig_${i}`, title, brand: 'Maker',
  url: `https://own-${i}.example.com/products/p` })), total: titles.length, has_more: true, next_cursor: 'c2', page: 1, reply: 'Here are some picks.', has_good_match: true, match_tier: 'strong', match_confidence: 0.9,
  reason_codes: ['X'], metadata: { market: 'US' }, ...more });

test('instead: our own list goes for a named agent once three catalog products are in, on both doors', async () => {
  const other = 'agent_ffffffffffffffff';
  for (const [ids, gone] of [[undefined, false], ['', false], [other, false], ['1', false], [LISTED.slice(0, -1), false], [LISTED, true], [`${other}, ${LISTED}`, true]]) {
    for (const [dialect, args, answer] of [['mcp', nativeSearch, ownPage(['Our row', 'Second row'])], ['ucp', ucpSearch, ucpAnswer()]]) {
      const { view, cap } = buildView({ dialect, env: ids === undefined ? withEnv({}) : replacing(ids), inner: innerSurface({ search_catalog: answer }), search: realClient(manyProducts(3)).search });
      const out = await view.callTool('search_catalog', args);
      assert.equal(catalogItems(out).length, 3, `${ids} ${dialect}`);
      if (gone) assert.deepEqual(out.products, []); else assert.equal(out.products, answer.products, 'the very same list');
      assert.equal(cap.info[0].own_left_out, gone ? answer.products.length : undefined);
    }
  }
});

test('a hosted tester keeps our list even when the same direct agent replaces it', async () => {
  const env = replacing(LISTED, { SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: LISTED, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1' });
  const answer = ownPage(['Our row', 'Second row']);
  const search = realClient(manyProducts(3)).search;
  const run = async context => {
    const { view } = buildView({ env, context, search, inner: innerSurface({ search_catalog: answer }) });
    const out = await view.callTool('search_catalog', nativeSearch);
    assert.equal(catalogItems(out).length, 3);
    return out;
  };
  const direct = await run(authAs(LISTED));
  assert.deepEqual(direct.products, [], 'the same three Shopify pages trigger replacement for the API key');
  const hosted = await run(() => ({ auth_mode: 'mcp_oauth', hostedAgentId: () => LISTED }));
  assert.equal(hosted.products, answer.products, 'the hosted grant permits supplementation only');
  assert.equal(hosted.next_cursor, answer.next_cursor);
});

test('instead: what described our list goes with it, and what the page says is true', async () => {
  const answer = ownPage(['Our row']);
  const { view } = buildView({ env: replacing(LISTED, { SHOPIFY_GLOBAL_CATALOG_BOTH_LISTS_NOTE: '1' }), inner: innerSurface({ search_catalog: { ...answer, results: answer.products } }), search: realClient(manyProducts(4)).search });
  const { shopify_catalog_results: items, ...out } = await view.callTool('search_catalog', nativeSearch);
  assert.equal(items.length, 4);
  assert.deepEqual(out, { status: 'success', success: true, products: [], results: [], total: 0, has_more: false, page: 1, reply: serveMod.OWN_PAGE_EMPTY, metadata: { market: 'US' },
    shopify_catalog_note: serveMod.HOW_TO_BUY });
  const ucp = buildView({ dialect: 'ucp', env: replacing(), inner: innerSurface({ search_catalog: ucpAnswer() }), search: realClient(manyProducts(4)).search });
  const said = await ucp.view.callTool('search_catalog', ucpSearch);
  assert.deepEqual(Object.keys(said).sort(), ['products', 'shopify_catalog_note', 'shopify_catalog_results', 'ucp']);
  // What was left out of our list is said only beside our list; what is said of the whole answer stays.
  const [omitted, market] = [{ code: 'products.omitted_no_price', path: '$.products', content: 'x' }, { code: 'market_assumed', path: '$', content: 'y' }];
  for (const [ids, messages] of [[LISTED, [market]], ['', [omitted, market]]]) {
    const noted = buildView({ dialect: 'ucp', env: replacing(ids), inner: innerSurface({ search_catalog: { ...ucpAnswer(), messages: [omitted, market] } }), search: realClient(manyProducts(4)).search });
    assert.deepEqual((await noted.view.callTool('search_catalog', ucpSearch)).messages, messages);
  }
});

test('instead: nothing our search said about its own list is left, on a page with products or without', async () => {
  const about = { clarification: { question: 'Which type?', options: ['A'] }, follow_up_questions: ['For whom?'], reason_codes: ['NEEDS_CLARIFICATION'], safety: { risk_level: 'warn', rules_applied: ['x'] },
    filters_applied: { category: 'serum' }, note: 'n', message: 'm', counts: { a: 1 }, pagination: { has_more: true }, a_later_field: 'Our row is the lead', assistant_text: 'Our row is the current lead.',
    assistant_message: { role: 'assistant', content: 'Our row is the current lead.' }, metadata: { market: 'US', request_id: 'r1', partial: true, price_staleness: {}, failure_class: 'x', search_decision: { catalog_match: 'named', clarify_triggered: true } } };
  for (const titles of [['Our row', 'Second row'], []]) {
    const answer = ownPage(titles, { ...about, contract: 'c1', trace_id: 't1', page_size: 10 });
    const { view, cap } = buildView({ env: replacing(), inner: innerSurface({ search_catalog: answer }), search: realClient(manyProducts(3)).search });
    const { shopify_catalog_results: items, ...out } = await view.callTool('search_catalog', nativeSearch);
    assert.equal(items.length, 3);
    assert.deepEqual(out, { contract: 'c1', trace_id: 't1', page: 1, page_size: 10, products: [], status: 'success', success: true, total: 0, has_more: false, reply: serveMod.OWN_PAGE_EMPTY, assistant_text: serveMod.OWN_PAGE_EMPTY,
      assistant_message: { role: 'assistant', content: serveMod.OWN_PAGE_EMPTY }, metadata: { market: 'US', request_id: 'r1' }, shopify_catalog_note: serveMod.HOW_TO_BUY });
    assert.equal(cap.info[0].own_left_out, titles.length || undefined);
  }
  // A beauty miss is marked failed. Beside the catalog's products it is no failure, and the mark goes too.
  const miss = deepFreeze({ status: 'failed', success: false, products: [], reply: 'None.', metadata: { failure_class: 'beauty_mainline_empty' } });
  const { view } = buildView({ env: replacing(), inner: innerSurface({ search_catalog: miss }), search: realClient(manyProducts(3)).search });
  const { shopify_catalog_results: _items, ...out } = await view.callTool('search_catalog', nativeSearch);
  assert.deepEqual(out, { products: [], status: 'success', success: true, reply: serveMod.OWN_PAGE_EMPTY, metadata: {}, shopify_catalog_note: serveMod.HOW_TO_BUY });
});

test('beside catalog items, an assistant message that is an object gives way like the reply, and only on an empty page', async () => {
  const assistant_message = { role: 'assistant', content: 'I need a bit more context.' };
  for (const [products, content] of [[[], serveMod.OWN_PAGE_EMPTY], [[OWN_ROW], assistant_message.content]]) {
    const { view } = buildView({ inner: innerSurface({ search_catalog: deepFreeze({ status: 'success', products, assistant_message }) }) });
    assert.deepEqual((await view.callTool('search_catalog', nativeSearch)).assistant_message, { role: 'assistant', content });
  }
});

test('instead: with fewer than three, none, an error or none in time, our list stays exactly as it was', async () => {
  const answer = ownPage(['Our row']);
  const error = Object.assign(new Error('x'), { code: 'SHOPIFY_CATALOG_UNAVAILABLE' });
  for (const [search, count] of [[realClient(manyProducts(2)).search, 2], [realClient([]).search, 0], [async () => { throw error; }, 0], [() => new Promise(() => {}), 0]]) {
    const { view, cap } = buildView({ env: replacing(), deadlineMs: 30, inner: innerSurface({ search_catalog: answer }), search });
    const out = await view.callTool('search_catalog', nativeSearch);
    if (count) assert.deepEqual(out, { ...answer, shopify_catalog_results: out.shopify_catalog_results, shopify_catalog_note: serveMod.HOW_TO_BUY }); else assert.equal(out, answer);
    assert.equal(catalogItems(out).length, count);
    assert.equal('own_left_out' in cap.info[0], false);
  }
});

test('instead: three are counted without our list, so a page of ours no longer hides the same page at Shopify', async () => {
  const answer = deepFreeze({ status: 'success', products: manyProducts(2).map((p, i) => ({ ...OWN_ROW, product_id: `s${i}`, url: `https://shop-m${i}.example.com/products/${p.variants[0].url.split('/products/')[1].split('?')[0]}` })), total: 2 });
  const search = realClient(manyProducts(3)).search;
  const before = await buildView({ inner: innerSurface({ search_catalog: answer }), search }).view.callTool('search_catalog', nativeSearch);
  assert.equal(catalogItems(before).length, 1, 'two of them are ours already');
  const out = await buildView({ env: replacing(), inner: innerSurface({ search_catalog: answer }), search }).view.callTool('search_catalog', nativeSearch);
  assert.deepEqual([out.products.length, catalogItems(out).length], [0, 3]);
});

test('instead: a listing of ours stays when the buyer typed its whole name, with or without the brand', async () => {
  const titles = ['Rose Glow Mist', 'Glow Mist', 'Maker Rose Glow Mist', 'Rose Glow Mist Duo', 'Rosé Glow Mist', 'Mist', 'Maker'];
  for (const [query, kept] of [['rose glow mist', ['Rose Glow Mist', 'Maker Rose Glow Mist']], ['Maker ROSE glow-mist', ['Rose Glow Mist', 'Maker Rose Glow Mist']], ['glow mist', ['Glow Mist']],
    ['rose glow mist for my face', []], ['maker', []], ['mist', []], ['hydrating mist', []]]) {
    const { view, cap } = buildView({ env: replacing(), inner: innerSurface({ search_catalog: ownPage(titles) }), search: realClient(manyProducts(3)).search });
    const out = await view.callTool('search_catalog', { ...nativeSearch, query });
    assert.equal(cap.info[0].own_left_out, titles.length - kept.length, query);
    assert.deepEqual([out.products.map((p) => p.title), out.total, out.reply], [kept, kept.length, kept.length ? undefined : serveMod.OWN_PAGE_EMPTY], query);
  }
});

// --- the same wait for a page with products (SHOPIFY_GLOBAL_CATALOG_PAGE_WAIT_MS) -----------------------------------

test('page wait: a page with products waits up to the setting, and an empty one no shorter than that', async (t) => {
  const failed = deepFreeze({ status: 'error', products: [] });
  const cases = [
    // [name, page wait, empty-page wait, options, answered after ms, catalog items]
    ['a page with products waits past 1.5 s', '2500', '4000', { own: 300, catalog: 2000 }, 2000, 1],
    ['and no longer than it takes', '2500', '4000', { own: 300, catalog: 1000 }, 1000, 1],
    ['the setting is the limit, own search time included', '2500', '4000', { own: 1000, catalog: 3000 }, 2500, 0],
    ['a slow search of ours adds nothing', '2500', '4000', { own: 3200, catalog: 3500 }, 3200, 0],
    ['an answer that came meanwhile is used', '2500', '4000', { own: 3200, catalog: 3000 }, 3200, 1],
    ['on the UCP door too', '2500', '4000', { own: 300, catalog: 2000, answer: ucpAnswer(), dialect: 'ucp' }, 2000, 1],
    ['an empty page keeps its own, longer wait', '2500', '4000', { own: 300, catalog: 3000, answer: emptyAnswer() }, 3000, 1],
    ['without one of its own it waits as long', '2500', undefined, { own: 300, catalog: 2000, answer: emptyAnswer() }, 2000, 1],
    ['so does it when its own is shorter', '3000', '2000', { own: 300, catalog: 2800, answer: emptyAnswer() }, 2800, 1],
    ['a failed answer of ours, which takes no items, waits no longer than before', '2500', '4000', { own: 300, catalog: 2000, answer: failed }, 1500, 0],
    ['nor without the empty-page wait', '2500', undefined, { own: 300, catalog: 2000, answer: failed }, 1500, 0],
    ['alone it is the limit as well', '2500', undefined, { own: 300, catalog: null }, 2500, 0],
    ...[undefined, '', '1500', '4001', '2.5', 'on'].map((value) => [`"${value}" is no wait`, value, '4000', { own: 300, catalog: 2000 }, 1500, 0]),
  ];
  for (const [name, page, empty, options, ms, items] of cases) {
    await t.test(name, async (tt) => {
      const got = await timed(tt, { ...options, env: withEnv({ SHOPIFY_GLOBAL_CATALOG_PAGE_WAIT_MS: page, [WAIT_FLAG]: empty }) });
      assert.deepEqual([got.ms, got.items], [ms, items]);
    });
  }
});

test('a hosted tester entry never enrolls the same API key, UCP or synthetic caller', async () => {
  const env = { SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: LISTED, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1' };
  const hosted = { auth_mode: 'mcp_oauth', hostedAgentId: () => LISTED };
  for (const [dialect, context, synthetic] of [
    ['mcp', authAs(LISTED)], ['ucp', authAs(LISTED)], ['ucp', () => hosted], ['mcp', () => hosted, true],
    ...['auth_degraded', 'auth_replayed', 'ambiguous_credentials', 'synthetic'].map(k =>
      ['mcp', () => ({ ...hosted, [k]: true })]),
  ]) {
    const { view, surface, searchCalls } = buildView({ env, context, synthetic, dialect });
    assert.equal(view.tools, surface.tools);
    const out = await view.callTool('search_catalog', dialect === 'mcp' ? nativeSearch : ucpSearch);
    assert.equal(catalogItems(out).length, 0);
    assert.equal(searchCalls.length, 0);
  }
});

test('hosted search also withholds queries that required redaction and keeps the primary answer', async t => {
  const old = process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED;
  t.after(() => {
    if (old === undefined) delete process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED;
    else process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = old;
  });
  process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = '1'; // A bare number must not be skipped as a budget.
  const env = { SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: LISTED, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS: '1', SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: OTHER };
  const context = () => ({ auth_mode: 'mcp_oauth', hostedAgentId: () => LISTED });
  for (const query of [
    '30 ml serum dr jart', '2 pack cream dr dennis gross', '4 inch heel pumps square toe',
    '6 piece dinner set square plates', 'address book leather', 'password notebook', 'token ring gold',
    '500 ml bottle one way valve', 'iphone 15 pro 256gb', 'size 10 1/2', 'serum 30ml 2 pack',
  ]) {
    const { view, searchCalls } = buildView({ env, context });
    await view.callTool('search_catalog', { query });
    assert.deepEqual(searchCalls.map(c => c.query), [query]);
  }
  const invisible = buildView({ env, context });
  await invisible.view.callTool('search_catalog', { query: 'ceramic co\u200bffee mug' });
  assert.deepEqual(invisible.searchCalls.map(c => c.query), ['ceramic coffee mug']);
  const category = buildView({ env, context });
  await category.view.callTool('search_catalog', { query: 'ceramic', category: 'Kitchen > Mugs' });
  assert.deepEqual(category.searchCalls.map(c => c.query), ['ceramic Mugs']);
  const answer = nativeAnswer();
  for (const args of [
    { query: 'mug my password sunflower' }, { query: 'mug', category: 'Home > my password sunflower' },
    { query: 'mug my', category: 'phone' }, { query: 'mug 15 Fictional', category: 'Street' },
    { query: '30 ml serum dr jart 15 Fictional Street' }, { query: 'token ring gold my pin is blue' },
    { query: 'mug pass\u200bword sunflower' }, { query: 'mug nobody@example.invalid' },
    { query: 'mug '.repeat(45) + 'sunflower is my password' },
    { query: 'mug my password notebook' }, // Only an initial product noun gets the exception.
    { query: 'ceramic\u0001coffee mug' },
    { query: 'mug '.repeat(48) + 'passwordless lock' }, // The 200-character outbound text ends at "password".
  ]) {
    const { view, surface, searchCalls, cap } = buildView({ env, context, inner: innerSurface({ search_catalog: answer }) });
    assert.equal(await view.callTool('search_catalog', args), answer);
    assert.equal(surface.seen[0].args, args);
    assert.equal(searchCalls.length, 0);
    assert.deepEqual(cap.info.map(f => f.reason), ['query_sensitive']);
    assert.doesNotMatch(JSON.stringify([cap.info, cap.warn]), /mug|sunflower|Fictional|gold|nobody/i);
  }
  const direct = buildView({ env, context: authAs(OTHER) });
  await direct.view.callTool('search_catalog', { query: 'mug my', category: 'phone' });
  assert.equal(direct.searchCalls.length, 0);
  await direct.view.callTool('search_catalog', { query: 'mug nobody@example.invalid' });
  assert.deepEqual(direct.searchCalls.map(c => c.query), ['mug']);
});

test('only an approved hosted tester gets guidance and a wrapped access failure never gets supplemental rows', async () => {
  const env = { SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: LISTED, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: OTHER };
  const direct = buildView({ env, context: authAs(OTHER) });
  assert.equal(direct.view.tools, direct.surface.tools);
  const context = () => ({ auth_mode: 'mcp_oauth', hostedAgentId: () => LISTED });
  for (const failure of [{ http_status: 403 }, { upstream_status: 401 }, { code: 'CATALOG_BUSY' },
    { error_code: 'CATALOG_ACCESS_DENIED' }, { error: { code: 'CATALOG_AUTH_UNAVAILABLE' } }]) {
    const answer = { status: 'success', products: [], metadata: { route_health: failure } };
    const { view, searchCalls } = buildView({ env, context, inner: innerSurface({ search_catalog: answer }) });
    assert.equal(await view.callTool('search_catalog', nativeSearch), answer);
    assert.equal(searchCalls.length, 1);
  }
});
