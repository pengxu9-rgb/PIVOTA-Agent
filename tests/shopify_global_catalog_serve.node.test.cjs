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
function catalogProduct(n, variants, title = `Catalog item ${n}`) {
  return { id: `gid://shopify/p/prod${n}`, title, variants };
}

// The answer the catalog sends for a search: product 1 carries the attribution on its id AND on its page URL; product
// 2 is a page our own rows already name (another spelling of it); products 3..16 are fourteen more sellers.
function catalogProducts() {
  return [
    catalogProduct(1, [
      catalogVariant(1001, 'shop-a.example.com', { url: 'https://shop-a.example.com/products/trail-runner?variant=1001&shcgid=cat-1&shclid=clk-url' }),
      catalogVariant(1002, 'shop-a.example.com', { url: 'https://shop-a.example.com/products/trail-runner?variant=1002', title: 'Size 10', price: 13900, available: false }),
    ], 'Trail runner'),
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
  // The shared marked-price parser prevents budgeted requests from leaving
  // for a query-only source. Pin its imports and audit it for sinks too.
  assert.deepEqual(specs, ['../../src/findProductsMulti/intent.js', '../../src/services/catalogSearchQuery.js',
    './catalogOptionProof.js', './ucpCheckoutEscalation.js', './ucpExpectedSeller.js']);
  const intent = fs.readFileSync(path.join(ROOT, 'src/findProductsMulti/intent.js'), 'utf8');
  assert.deepEqual([...intent.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map(m => m[1]), ['zod']);
  const proof = fs.readFileSync(path.join(ROOT, 'mcp-server/src/catalogOptionProof.js'), 'utf8');
  const matcher = fs.readFileSync(path.join(ROOT, 'src/services/catalogOptionEvidence.js'), 'utf8');
  assert.match(proof, /^import evidence from "\.\.\/\.\.\/src\/services\/catalogOptionEvidence\.js";/);
  assert.doesNotMatch(proof.slice(proof.indexOf('\n')) + matcher, /\b(?:require\(|import\s|import\()/);
  assert.equal(/\b(writeFile|appendFile|createWriteStream|INSERT\s+INTO|localStorage|setex|\.set\(\s*['"`]?cache)/i.test(src + intent + proof + matcher), false);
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
  assert.equal((src.match(/createRemoteMcpAdapter\(partnerSearchAnswerSurface\(federatedCatalogSurface\(legacy, \{/g) || []).length, 1);
  assert.equal((src.match(/createRemoteMcpAdapter\(federatedCatalogSurface\(legacy, \{/g) || []).length, 1);
  assert.equal((src.match(/rankedPrimary: recallServeSurface\(/g) || []).length, 2);
  // The agent comes from the invoke auth context the door built after verifying the key.
  const opts = src.slice(src.indexOf('function globalCatalogServeOptions('), src.indexOf('function globalCatalogServeOptions(') + 600);
  assert.match(opts, /invokeContext: getCatalogInvokeContext,/);
  assert.match(src, /function getCatalogInvokeContext\(\) \{\s*const context = getInvokeAuthContext\(\);\s*if \(context\?\.auth_mode !== 'mcp_oauth'\) return context;\s*return \{ \.\.\.context, hostedAgentId: mcpPurchaseIdentity\.catalogAgentId \};\s*\}/);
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
