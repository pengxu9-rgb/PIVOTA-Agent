'use strict';

// THE SHOPIFY GLOBAL CATALOG SERVED TO LISTED PARTNER AGENTS, AT THE REAL DOORS (SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS).
// Through src/server.js, with the invoke auth the doors really use: a request carrying the gateway's configured
// service key is authenticated as that key's agent (the fast path, no backend call), and that agent is the listed one.
//   - unset, or a list naming another agent: the answer is byte-identical to the unset answer and no catalog call is made;
//   - listed: /mcp and /ucp/mcp append the catalog items after our own rows;
//   - a caller that is NOT authenticated as the listed agent but names it in a header gets nothing;
//   - get_offers is unchanged for the listed agent.
// The doors are offline (tests/_support/priceLogDoors.cjs). The catalog and its token endpoint are a fake
// globalThis.fetch; nothing reaches Shopify or a store. Every store host is an example.com host.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPriceLogDoors, QUERY, AGENT_META, maskIds, rpc } = require('./_support/priceLogDoors.cjs');
const { requestTo } = require('./_support/loopbackServer.cjs');

const TOKEN_ENDPOINT = 'https://api.shopify.com/auth/access_token';
const CATALOG_ENDPOINT = 'https://catalog.shopify.com/api/ucp/mcp';
const LISTED = 'agent_0123456789abcdef';
const OTHER = 'agent_fedcba9876543210';
// A key of the accepted format (ak_live_ + 64 hex), configured as the gateway's own service key: a test value only.
const KEY = `ak_live_${'0f'.repeat(32)}`;

const doors = createPriceLogDoors({
  env: {
    PIVOTA_API_KEY: KEY,
    AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: LISTED,
    SHOPIFY_CATALOG_CLIENT_ID: 'client-id-fixture',
    SHOPIFY_CATALOG_CLIENT_SECRET: 'client-secret-fixture',
    SHOPIFY_CATALOG_DRAFT_PROFILE_URL: 'https://agent.example.com/.well-known/ucp-agent-catalog-draft',
  },
});

const catalogCalls = [];
let realFetch;

const variant = (n, host) => ({
  id: `gid://shopify/ProductVariant/${n}?shcgid=cat-1&shclid=clk-${n}`,
  title: `Option ${n}`,
  url: `https://${host}/products/item-${n}`,
  seller: { domain: host, url: `https://${host}` },
  price: { amount: 2500 + n, currency: 'USD' },
  availability: { available: true },
});
const CATALOG_PRODUCTS = [
  { id: 'gid://shopify/p/one', title: 'Catalog one', brand: 'North Fork', media: [{ type: 'image', url: 'https://cdn.example.com/one.jpg?v=1' }], variants: [variant(11, 'shop-x.example.com')] },
  { id: 'gid://shopify/p/two', title: 'Catalog two', variants: [variant(22, 'shop-y.example.com')] },
];

test.before(async () => {
  await doors.start(test.mock.timers);
  realFetch = globalThis.fetch;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === TOKEN_ENDPOINT) return new Response(JSON.stringify({ access_token: token }), { status: 200 });
    if (u === CATALOG_ENDPOINT) {
      catalogCalls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: {
        ucp: { status: 'success' }, products: CATALOG_PRODUCTS,
      } } }), { status: 200 });
    }
    return realFetch(url, init);
  };
});
test.after(async () => {
  globalThis.fetch = realFetch;
  await doors.stop(test.mock.timers);
});

async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
}

const mcpSearch = (headers = {}, args = { query: QUERY }) => () => {
  let r = requestTo(doors.server).post('/mcp');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(rpc('search_catalog', { ...args, market: 'US' }));
};
const ucpSearch = (headers = {}, catalog = { query: 'tint' }) => () => {
  let r = requestTo(doors.server).post('/ucp/mcp');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(rpc('search_catalog', { meta: AGENT_META, catalog }));
};
const mcpGetOffers = (headers = {}) => () => {
  let r = requestTo(doors.server).post('/mcp');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(rpc('get_offers', { product_id: 'sig_live', market: 'US' }));
};
const AUTH = { 'X-Agent-API-Key': KEY };

/** One request with the serve list set to `listed` (null: unset) and the test auth bypass on or off. */
async function send(request, { listed = null, bypass = false } = {}) {
  if (listed === null) delete process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
  else process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS = listed;
  process.env.INVOKE_AUTH_BYPASS_IN_TEST = bypass ? '1' : '0';
  catalogCalls.length = 0;
  try {
    const out = await doors.send(request, { flag: false });
    await settle();
    return { ...out, catalog: [...catalogCalls], serveLines: out.lines.filter((l) => l.event === 'shopify_global_catalog_serve') };
  } finally {
    delete process.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
    delete process.env.INVOKE_AUTH_BYPASS_IN_TEST;
  }
}

/** The tool answer inside a JSON-RPC body: the first text content (what an LLM agent reads), parsed. When the door
 *  also sends structuredContent, it must say the same thing. */
function toolValue(text) {
  const body = JSON.parse(text);
  assert.ok(body.result, `a result: ${String(text).slice(0, 300)}`);
  assert.equal(body.result.content[0].type, 'text');
  const fromText = JSON.parse(body.result.content[0].text);
  if (body.result.structuredContent !== undefined) assert.deepEqual(body.result.structuredContent, fromText);
  return fromText;
}
/** The raw text content of a JSON-RPC body, unparsed. */
const textContent = (text) => JSON.parse(text).result.content[0].text;
const catalogItems = (value) => (Array.isArray(value.shopify_catalog_results) ? value.shopify_catalog_results : []);
const inProducts = (value) => (value.products || []).filter((p) => p && p.source === 'shopify_global_catalog');

function assertCompletionCounts(out, value) {
  const lines = out.lines.filter(l => l.msg === 'mcp tools/call complete' && l.tool === 'search_catalog');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].result_count, (value.products ?? value.results).length);
  assert.equal(lines[0].shopify_result_count, value.shopify_catalog_results?.length);
  assert.doesNotMatch(JSON.stringify(lines[0]), /Catalog one|shop-x\.example\.com|shclid|shopify_catalog_results/);
}

// The UCP catalog_search `required` arrays, as mcp-server/test/ucpResponseShaper.test.js transcribes them from the
// published schema: the strict check a partner's validator runs on /ucp/mcp products[].
const UCP_REQUIRED = Object.freeze({
  search_response: ['ucp', 'products'],
  product: ['id', 'title', 'description', 'price_range', 'variants'],
  variant: ['id', 'title', 'description', 'price'],
  price_range: ['min', 'max'],
  price: ['amount', 'currency'],
});
function assertStrictUcpProducts(value) {
  const has = (obj, keys, label) => {
    for (const k of keys) assert.ok(obj && Object.prototype.hasOwnProperty.call(obj, k), `${label}: missing required "${k}"`);
  };
  has(value, UCP_REQUIRED.search_response, 'search_response');
  assert.ok(Array.isArray(value.products));
  value.products.forEach((p, i) => {
    has(p, UCP_REQUIRED.product, `products[${i}]`);
    has(p.price_range, UCP_REQUIRED.price_range, `products[${i}].price_range`);
    has(p.price_range.min, UCP_REQUIRED.price, `products[${i}].price_range.min`);
    assert.ok(Array.isArray(p.variants) && p.variants.length > 0, `products[${i}].variants`);
    p.variants.forEach((v, j) => {
      has(v, UCP_REQUIRED.variant, `products[${i}].variants[${j}]`);
      has(v.price, UCP_REQUIRED.price, `products[${i}].variants[${j}].price`);
    });
    assert.equal('source' in p, false, `products[${i}] is ours, not a catalog item`);
  });
}

test('unset, or a list naming another agent: the authenticated answer is byte for byte the unset one; no catalog call', async () => {
  for (const request of [mcpSearch(AUTH), ucpSearch(AUTH)]) {
    const unset = await send(request);
    assert.equal(unset.status, 200, unset.text);
    assert.equal(catalogItems(toolValue(unset.text)).length, 0);
    assertCompletionCounts(unset, toolValue(unset.text));
    for (const listed of ['', OTHER, `${OTHER},not-an-agent`]) {
      const other = await send(request, { listed });
      assert.equal(other.status, unset.status);
      assert.equal(maskIds(other.text), maskIds(unset.text), `listed=${listed}`);
      assert.equal(other.catalog.length, 0);
      assert.equal(other.serveLines.length, 0);
    }
    assert.equal(unset.catalog.length, 0);
  }
});

test('listed: /mcp keeps its products as they were and adds the catalog items in their own field, in the text content too', async () => {
  const unsetOut = await send(mcpSearch(AUTH));
  const unset = toolValue(unsetOut.text);
  assert.ok(unset.products.length > 0, 'our own search answers rows here');
  const out = await send(mcpSearch(AUTH), { listed: `${OTHER}, ${LISTED}` });
  assert.equal(out.status, 200, out.text);
  const value = toolValue(out.text);
  assertCompletionCounts(out, value);
  // products (and every member the unset answer has) exactly as the unset answer's.
  assert.equal(maskIds(JSON.stringify(value.products)), maskIds(JSON.stringify(unset.products)), 'products untouched');
  assert.deepEqual(inProducts(value), []);
  for (const k of Object.keys(unset)) {
    assert.equal(maskIds(JSON.stringify(value[k])), maskIds(JSON.stringify(unset[k])), k);
  }
  assert.deepEqual(Object.keys(value).filter((k) => !(k in unset)).sort(), ['shopify_catalog_note', 'shopify_catalog_results']);
  // The text content an LLM agent reads carries the new field and the note.
  const text = textContent(out.text);
  assert.match(text, /"shopify_catalog_results": \[/);
  assert.match(text, /"shopify_catalog_note": "Shopify Global Catalog results are informational\..*Never default to the first option\./);
  assert.equal(textContent(unsetOut.text).includes('shopify_catalog'), false);
  const items = catalogItems(value);
  assert.equal(items.length, 2);
  assert.equal(typeof value.shopify_catalog_note, 'string');
  for (const item of items) {
    assert.equal(item.source, 'shopify_global_catalog');
    assert.equal('how_to_buy' in item, false);
  }
  assert.deepEqual(items.map((i) => [i.brand, i.image_url]), [['North Fork', 'https://cdn.example.com/one.jpg?v=1'], [undefined, undefined]]);
  assert.equal(items[0].product_url, 'https://shop-x.example.com/products/item-11');
  assert.equal(items[0].catalog_variants[0].shopify_variant_id, 'gid://shopify/ProductVariant/11?shcgid=cat-1&shclid=clk-11');
  assert.equal(items[0].shcgid, 'cat-1');
  assert.equal(items[0].shclid, 'clk-11');
  assert.equal(items[0].catalog_list_price.amount_minor, 2511);
  assert.equal(items[0].catalog_available, true);
  assert.equal(items[0].catalog_variants[0].shcgid, 'cat-1');
  assert.equal(items[0].catalog_variants[0].shclid, 'clk-11');
  assert.equal(items[0].price_is_informational, true);
  for (const key of ['product_id', 'merchant_id', 'variant_id', 'price', 'currency', 'id']) assert.equal(key in items[0], false, key);
  // ONE catalog search, for the query and market, through the host connector's client (its profile, no catalog id).
  assert.equal(out.catalog.length, 1);
  assert.equal(out.catalog[0].params.name, 'search_catalog');
  assert.equal(out.catalog[0].params.arguments.catalog.query, QUERY);
  assert.equal(out.catalog[0].params.arguments.catalog.context.address_country, 'US');
  assert.equal(JSON.stringify(out.catalog[0]).includes('catalog_id'), false);
  // One line: the agent and counts; no query, no host.
  assert.equal(out.serveLines.length, 1);
  assert.equal(out.serveLines[0].agent_id, LISTED);
  assert.equal(out.serveLines[0].reason, 'ok');
  assert.equal(out.serveLines[0].appended, 2);
  const lineText = JSON.stringify(out.serveLines);
  for (const s of [QUERY, 'example.com', 'clk-']) assert.equal(lineText.includes(s), false, s);
});

test('listed: /ucp/mcp keeps a strict-UCP products[] exactly as it was; the items sit beside it, in the text content too', async () => {
  const unsetOut = await send(ucpSearch(AUTH));
  const unset = toolValue(unsetOut.text);
  assert.ok(unset.products.length > 0, 'our own search answers rows here');
  assertStrictUcpProducts(unset);
  const out = await send(ucpSearch(AUTH), { listed: LISTED });
  assert.equal(out.status, 200, out.text);
  const value = toolValue(out.text);
  assertCompletionCounts(out, value);
  assertStrictUcpProducts(value);
  assert.equal(maskIds(JSON.stringify(value.products)), maskIds(JSON.stringify(unset.products)), 'products[] untouched');
  assert.deepEqual(inProducts(value), []);
  assert.deepEqual(value.ucp, unset.ucp);
  assert.deepEqual(Object.keys(value).filter((k) => !(k in unset)).sort(), ['shopify_catalog_note', 'shopify_catalog_results']);
  assert.equal(catalogItems(value).length, 2);
  assert.deepEqual([catalogItems(value)[0].brand, catalogItems(value)[0].image_url], ['North Fork', 'https://cdn.example.com/one.jpg?v=1']);
  const text = textContent(out.text);
  assert.match(text, /"shopify_catalog_results": \[/);
  assert.match(text, /"shopify_catalog_note": "Shopify Global Catalog results are informational\..*Never default to the first option\./);
  assert.equal(textContent(unsetOut.text).includes('shopify_catalog'), false);
  assert.equal(out.catalog.length, 1);
  assert.equal(out.serveLines[0].appended, 2);
});

test('both partner doors withhold sensitive queries before primary, served and shadow searches', async (t) => {
  const { resetDefaultGlobalCatalogLane } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  const flags = { SEARCH_BUDGET_REQUIRE_MARKER: '1', SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS: '1',
    SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1' };
  const original = { ...process.env };
  t.after(() => {
    resetDefaultGlobalCatalogLane();
    for (const key of Object.keys(flags)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  Object.assign(process.env, flags);
  const listed = (request) => {
    // Date is frozen. Give each request a fresh shadow budget so an empty bucket cannot hide a leak.
    resetDefaultGlobalCatalogLane({ startJitter: () => 0 });
    process.env.SHOPIFY_GLOBAL_CATALOG_LANE = 'shadow';
    return send(request, { listed: LISTED });
  };
  const searches = {
    mcp: (query, category) => mcpSearch(AUTH, { query, category }),
    ucp: (query, category) => ucpSearch(AUTH, { query, filters: category ? { categories: [category] } : undefined }),
  };
  for (const [door, search] of Object.entries(searches)) {
    const control = await listed(search('tint 27', 'Lipstick'));
    assert.deepEqual(control.catalog.map(c => c.params.arguments.catalog.query).sort(), ['tint 27', 'tint 27 Lipstick']);
    for (const [label, query, category] of [
      ['password', 'tint password: privatefixture'],
      ['unlabeled customer', 'tint Alex Smith'],
      ['flight', 'tint JL701'],
      ['PNR', 'tint G3T6XN'],
      ['phone', 'tint +1 415 555 0143'],
      ['email', 'tint alex@privatefixture.test'],
      ['street address', 'tint 27 Pineview Street'],
      ['address split across query and category', 'tint 27 Pineview', 'Street'],
    ]) await t.test(`${door} ${label}`, async () => {
      const request = search(query, category);
      process.env.SHOPIFY_GLOBAL_CATALOG_LANE = 'off';
      const primary = await send(request);
      assert.equal(JSON.parse(primary.text).result.isError, true);
      assert.equal(primary.headers.length, 0);
      const out = await listed(request);
      assert.equal(out.status, 200);
      assert.equal(out.catalog.length, 0);
      assert.deepEqual(out.serveLines, []);
      assert.equal(out.headers.length, 0);
      assert.equal(out.backend.length, 0);
      assert.doesNotMatch(JSON.stringify([out.lines, out.text]), /privatefixture|Pineview|Alex|JL701|G3T6XN|0143/);
      assert.equal(maskIds(out.text), maskIds(primary.text));
    });
  }
});

test('a caller not authenticated as the listed agent gets nothing, whatever agent id its headers name', async () => {
  const forged = { 'X-Agent-Id': LISTED, 'X-Pivota-Agent-Id': LISTED, 'X-Agent-ID': LISTED, 'X-Partner-Agent-Id': LISTED };
  for (const request of [mcpSearch(forged), ucpSearch(forged)]) {
    // The test bypass authenticates the channel with no agent id: only the headers name the listed one.
    const out = await send(request, { listed: LISTED, bypass: true });
    assert.equal(out.status, 200, out.text);
    assert.equal(catalogItems(toolValue(out.text)).length, 0);
    assert.equal(out.catalog.length, 0);
    assert.equal(out.serveLines.length, 0);
  }
  // Without the bypass, a request with no key is refused before any tool runs.
  const refused = await send(mcpSearch(forged), { listed: LISTED });
  assert.equal(refused.status, 401);
  assert.equal(refused.catalog.length, 0);
});

test('get_offers is unchanged for the listed agent: no catalog call, the same answer', async () => {
  const unset = await send(mcpGetOffers(AUTH));
  const listed = await send(mcpGetOffers(AUTH), { listed: LISTED });
  assert.equal(listed.status, unset.status);
  assert.equal(maskIds(listed.text), maskIds(unset.text));
  assert.equal(listed.catalog.length, 0);
  assert.equal(listed.serveLines.length, 0);
});

test('recall on /ucp/mcp: only a listed agent gets lean results, with one own search and one catalog search', async () => {
  const request = ucpSearch(AUTH, { query: QUERY, context: { address_country: 'US' } });
  const original = process.env.RECALL_SERVE_AGENT_IDS;
  try {
    delete process.env.RECALL_SERVE_AGENT_IDS;
    const unset = await send(request, { listed: LISTED });
    assertStrictUcpProducts(toolValue(unset.text));
    process.env.RECALL_SERVE_AGENT_IDS = OTHER;
    const other = await send(request, { listed: LISTED });
    assert.equal(maskIds(other.text), maskIds(unset.text));
    assert.equal(other.lines.some((l) => l.event === 'recall_serve'), false);

    process.env.RECALL_SERVE_AGENT_IDS = LISTED;
    const out = await send(request, { listed: LISTED });
    const value = toolValue(out.text);
    assert.equal(value.contract, 'pivota.search_results.v1');
    assertCompletionCounts(out, value);
    assert.equal(value.market, 'US');
    assert.equal(out.headers.filter((h) => h.operation === 'find_products_multi').length, 1);
    assert.equal(out.catalog.length, 1);
    assert.equal(out.lines.filter((l) => l.event === 'recall_serve').length, 1);
    const live = value.results.find((r) => r.product_id === 'sig_live');
    assert.equal(live.buy_status, 'link_only', 'no variant stock confirmation on this fixture');
    assert.equal(live.price, null);
    assert.equal(live.product_url, 'https://agent.pivota.cc/products/sig_live');
    assert.equal(live.merchant_domain, null);
    assert.equal(value.results.some((r) => r.product_id === 'sig_held'), false);
    const catalog = value.results.filter((r) => r.source === 'shopify_global_catalog');
    assert.equal(catalog.length, 2);
    assert.ok(catalog.every((r) => r.buy_status === 'link_only' && r.price === null));
    assert.equal(catalog[0].catalog_variants[0].shcgid, 'cat-1');
    assert.equal(catalog[0].catalog_variants[0].shclid, 'clk-11');
    assert.equal(catalog[0].catalog_variants[0].shopify_variant_id, CATALOG_PRODUCTS[0].variants[0].id);
    assert.equal(JSON.stringify(catalog).includes('catalog_list_price'), false);
  } finally {
    if (original === undefined) delete process.env.RECALL_SERVE_AGENT_IDS;
    else process.env.RECALL_SERVE_AGENT_IDS = original;
  }
});

test('instead of our list: a named agent gets the catalog items alone on both doors, and says so in words that are true', async () => {
  const { OWN_PAGE_EMPTY } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const third = { id: 'gid://shopify/p/three', title: 'Catalog three', variants: [variant(33, 'shop-z.example.com')] };
  const names = (value) => catalogItems(value).map((item) => item.title);
  try {
    for (const [door, search] of [['mcp', mcpSearch(AUTH)], ['ucp', ucpSearch(AUTH)]]) {
      const usual = toolValue((await send(search, { listed: LISTED })).text);
      assert.ok(usual.products.length > 0, door);
      process.env.SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS = LISTED;
      const two = toolValue((await send(search, { listed: LISTED })).text);
      assert.equal(maskIds(JSON.stringify(two.products)), maskIds(JSON.stringify(usual.products)), `${door}: two items are too few`);
      CATALOG_PRODUCTS.push(third);
      const out = await send(search, { listed: LISTED });
      const value = toolValue(out.text);
      assert.deepEqual([value.products, names(value)], [[], ['Catalog one', 'Catalog two', 'Catalog three']], door);
      assertCompletionCounts(out, value);
      if (door === 'ucp') {
        assertStrictUcpProducts(value);
        const codes = (answer) => (answer.messages || []).map((m) => m.code);
        assert.deepEqual([codes(usual).includes('products.omitted_no_price'), codes(value)], [true, ['market_assumed']]);
      }
      assert.equal(out.serveLines[0].own_left_out, usual.products.length);
      if (door === 'mcp') assert.deepEqual([value.total, value.reply === undefined || value.reply === OWN_PAGE_EMPTY, value.has_good_match, 'match_tier' in value], [0, true, undefined, false]);
      // On the replacing list alone, an agent is not served at all.
      assert.equal(maskIds(textContent((await send(search, { listed: OTHER })).text)), maskIds(textContent((await send(search)).text)), `${door}: not a served agent`);
      CATALOG_PRODUCTS.pop();
      delete process.env.SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS;
    }
  } finally {
    delete process.env.SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS;
    if (CATALOG_PRODUCTS.length > 2) CATALOG_PRODUCTS.length = 2;
  }
});

test('listed, and our own page is empty: no door says nothing was found beside the items', async () => {
  const { OWN_PAGE_EMPTY } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const search = (path, args) => () => requestTo(doors.server).post(path).set('X-Agent-API-Key', KEY).send(rpc('search_catalog', args));
  // Last in this file: from here the searches run in the real handler, over a backend that holds nothing.
  const nock = require('nock');
  nock.cleanAll();
  const nothing = { status: 'success', products: [], total: 0 };
  nock('http://backend.price-log.test').persist().post(/.*/).reply(200, nothing).get(/.*/).reply(200, nothing);
  const query = 'garden trowel';
  const mcp = search('/mcp', { query, market: 'US' });
  const before = toolValue((await send(mcp)).text);
  assert.deepEqual([before.products, Boolean(before.reply)], [[], true], 'our own page is empty and says so');
  const nativeOut = await send(mcp, { listed: LISTED });
  const value = toolValue(nativeOut.text);
  assertCompletionCounts(nativeOut, value);
  assert.equal(catalogItems(value).length, 2);
  assert.equal(value.reply, OWN_PAGE_EMPTY);
  assert.deepEqual([value.products, value.clarification], [before.products, before.clarification]);
  const ucpOut = await send(search('/ucp/mcp', { meta: AGENT_META, catalog: { query } }), { listed: LISTED });
  const ucp = toolValue(ucpOut.text);
  assertCompletionCounts(ucpOut, ucp);
  assert.equal(catalogItems(ucp).length, 2);
  assert.equal('reply' in ucp, false);
});

test('the check on our own listings never touches the catalog items: same items, same order, same number', async () => {
  // None of the catalog items is what is asked for. Our own hub is none either under "strict".
  const { REAL_LOOPBACK_QUERY, OVERLAID_ELSEWHERE_QUERY } = require('./_support/priceLogDoors.cjs');
  const search = (path, query) => () => requestTo(doors.server).post(path).set('X-Agent-API-Key', KEY).send(rpc('search_catalog', path === '/mcp'
    ? { query, market: 'US' } : { meta: AGENT_META, catalog: { query } }));
  try {
    for (const path of ['/mcp', '/ucp/mcp']) for (const query of [QUERY, REAL_LOOPBACK_QUERY, OVERLAID_ELSEWHERE_QUERY]) {
      const seen = {};
      for (const mode of ['', '1', 'strict']) {
        process.env.SEARCH_ONLY_REQUESTED_PRODUCT = mode;
        const out = await send(search(path, query), { listed: LISTED });
        assert.equal(out.status, 200, out.text);
        assert.equal(out.catalog.length, 1, `${path} ${query} ${mode}: one catalog call`);
        seen[mode] = { items: catalogItems(toolValue(out.text)), asked: out.catalog[0].params };
      }
      assert.equal(seen[''].items.length, CATALOG_PRODUCTS.length, `${path} ${query}`);
      for (const mode of ['1', 'strict']) assert.deepEqual(seen[mode], seen[''], `${path} ${query} ${mode}`);
    }
    // A search with nothing of ours left, whose beauty word has another meaning.
    process.env.SEARCH_ONLY_REQUESTED_PRODUCT = 'strict';
    const value = toolValue((await send(search('/mcp', 'primer for dark walls'), { listed: LISTED })).text);
    assert.deepEqual(value.products, []);
    assert.deepEqual(catalogItems(value).map((item) => item.title), CATALOG_PRODUCTS.map((product) => product.title));
  } finally { delete process.env.SEARCH_ONLY_REQUESTED_PRODUCT; }
});
