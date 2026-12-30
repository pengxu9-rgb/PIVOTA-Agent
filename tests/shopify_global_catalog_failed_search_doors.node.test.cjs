'use strict';

// OUR OWN SEARCH RUNS OUT OF TIME, AT THE REAL DOORS, with and without SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH.
// Through src/server.js: the search runs in the real handler over a backend that reports its listing read as cut off, so
// the failure is the one the doors really send. The cases themselves are in mcp-server/test/catalogBesideFailedSearch.test.js.
// The catalog and its token endpoint are a fake globalThis.fetch; nothing reaches Shopify, a store or a backend.

const test = require('node:test');
const { EventEmitter, once } = require('node:events');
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
const catalogEvents = new EventEmitter();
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
  { id: 'gid://shopify/p/one', title: 'Catalog one', variants: [variant(11, 'shop-x.example.com')] },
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
      catalogEvents.emit('request');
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

const nock = require('nock');
const AUTH = { 'X-Agent-API-Key': KEY };
const QUERY_TEXT = 'garden trowel';
const mcp = (key = AUTH) => () => requestTo(doors.server).post('/mcp').set(key).send(rpc('search_catalog', { query: QUERY_TEXT, market: 'US' }));
const ucp = (key = AUTH) => () => requestTo(doors.server).post('/ucp/mcp').set(key)
  .send(rpc('search_catalog', { meta: AGENT_META, catalog: { query: QUERY_TEXT, context: { address_country: 'US' } } }));

function backendAnswers(status, body) {
  nock.cleanAll();
  nock('http://backend.price-log.test').persist().post(/.*/).reply(status, body).get(/.*/).reply(status, body);
}

async function send(request, { beside, ranked, listed = LISTED, expectBackgroundCall = false } = {}) {
  const env = { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: listed, INVOKE_AUTH_BYPASS_IN_TEST: '0',
    ...(beside ? { SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH: '1' } : {}), ...(ranked ? { RECALL_SERVE_AGENT_IDS: LISTED } : {}) };
  Object.assign(process.env, env);
  catalogCalls.length = 0;
  try {
    const out = await doors.send(request, { flag: false });
    // With the switch off, the error can arrive before the first lazy
    // catalog import and token exchange finish. Wait for the mock request
    // itself before checking its count. Never wait on a refusal or an
    // assertion that the response already contained catalog items.
    if (expectBackgroundCall && !catalogCalls.length) {
      await once(catalogEvents, 'request', { signal: AbortSignal.timeout(2000) });
    }
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    const { result } = JSON.parse(out.text);
    return { ...out, result, value: JSON.parse(result.content[0].text), catalog: catalogCalls.length,
      serveLines: out.lines.filter((l) => l.event === 'shopify_global_catalog_serve') };
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
  }
}

const CUT_OFF = { status: 'success', products: [], total: 0, metadata: { external_seed_query_timeout: true, external_seed_skip_reason: 'query_timeout' } };

test('the backend read was cut off: off, both doors send the error; on, the products Shopify found, and why ours are missing', async () => {
  const { OWN_SEARCH_UNFINISHED } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  backendAnswers(200, CUT_OFF);
  for (const [door, request] of [['mcp', mcp()], ['ucp', ucp()]]) {
    for (const ranked of [false, true]) {
      const off = await send(request, { ranked, expectBackgroundCall: true });
      assert.equal(off.result.isError, true, door);
      assert.deepEqual(off.value, { error: { code: 'CATALOG_SEARCH_TIMEOUT', message: 'The catalog search timed out. Please try again shortly.', retriable: true } });
      assert.equal(off.catalog, 1, 'Shopify was asked, and its answer thrown away');
      assert.equal(off.serveLines.length, 0);

      const on = await send(request, { ranked, beside: true });
      assert.equal('isError' in on.result, false, door);
      assert.deepEqual(on.serveLines.map((l) => [l.reason, l.appended, l.dialect]), [['own_search_failed', 2, door]]);
      assert.equal(JSON.stringify(on.serveLines).includes('trowel'), false);
      assert.equal(on.catalog, 1);
      if (ranked) {
        assert.equal(on.value.contract, 'pivota.search_results.v1');
        assert.deepEqual(on.value.results.map((r) => [r.title, r.buy_status, r.price]), [['Catalog one', 'link_only', null], ['Catalog two', 'link_only', null]]);
        assert.match(on.value.note, /^Our own catalog could not finish this search/);
        assert.equal(on.value.retriable, true);
        continue;
      }
      assert.deepEqual(on.value.shopify_catalog_results.map((r) => r.title), ['Catalog one', 'Catalog two']);
      const { shopify_catalog_results: rows, shopify_catalog_note: note, ...page } = on.value;
      assert.match(note, /^Shopify Global Catalog results are informational\. This is not a quote\./);
      assert.deepEqual(page, door === 'mcp'
        ? { status: 'success', success: true, products: [], message: OWN_SEARCH_UNFINISHED, retriable: true,
          metadata: { partial: true, external_seed_incomplete: true, external_seed_skip_reason: 'query_timeout' } }
        : { ucp: { version: '2026-04-08', status: 'success' }, products: [], messages: [{ type: 'warning', code: 'products.search_incomplete',
          path: '$.products', content: OWN_SEARCH_UNFINISHED, content_type: 'plain' }] });
      assert.equal(rows[0].catalog_variants[0].shopify_variant_id, CATALOG_PRODUCTS[0].variants[0].id);
    }
  }
});

test('an agent not on the list, and a refusal by the backend: the same bytes with the switch on', async () => {
  backendAnswers(200, CUT_OFF);
  for (const request of [mcp(), ucp()]) {
    const [off, on] = [await send(request, { listed: OTHER }), await send(request, { listed: OTHER, beside: true })];
    assert.equal(maskIds(on.text), maskIds(off.text));
    assert.deepEqual([on.catalog, on.serveLines.length], [0, 0]);
  }
  for (const [status, body] of [[403, { detail: 'no' }], [503, { detail: { code: 'CATALOG_AUTH_UNAVAILABLE' } }]]) {
    backendAnswers(status, body);
    for (const request of [mcp(), ucp()]) {
      const [off, on] = [await send(request), await send(request, { beside: true })];
      assert.equal(on.result.isError, true);
      assert.equal(maskIds(on.text), maskIds(off.text), String(status));
      assert.equal(on.serveLines.length, 0);
    }
  }
});

test('the backend could not look up access, or a source of ours is overloaded: the same bytes with the switch on', async () => {
  // To the door both are CATALOG_BUSY, and only one of them comes after a confirmed access.
  for (const [status, body] of [[503, { detail: { code: 'CATALOG_BUSY' } }],
    [200, { status: 'success', products: [], total: 0, metadata: { route_health: { external_seed_budget_reason: 'agent_capacity' } } }]]) {
    backendAnswers(status, body);
    for (const request of [mcp(), ucp()]) {
      for (const ranked of [false, true]) {
        const [off, on] = [await send(request, { ranked }), await send(request, { ranked, beside: true })];
        assert.equal(on.value.error.code, 'CATALOG_BUSY');
        assert.equal(maskIds(on.text), maskIds(off.text));
        assert.equal(on.serveLines.length, 0);
      }
    }
  }
});
