'use strict';

// SHOPIFY GLOBAL CATALOG LANE (src/services/shopifyGlobalCatalogLane.js) and its partner-door view
// (mcp-server/src/globalCatalogShadowDoor.js): SHADOW ONLY, serves nothing, stores nothing.
//
// What is pinned:
//   - the switch: off by default; `shadow` is the only on-word; `on` (and any other value) is off with ONE warning;
//   - no code path serves lane results: a door answer is the inner answer itself, byte for byte, in every mode;
//   - partner doors only: the view is applied to exactly the /mcp and /ucp/mcp adapters, and nothing else in the
//     gateway imports the lane (read from source);
//   - sampling, the per-instance rate cap and its bound against Shopify's client-wide limit x max instances, one call
//     in flight, the breaker, and the per-call budget;
//   - the log line carries counts and codes only: no query, seller domain, id, URL, checkout_url or price;
//   - nothing is stored: the lane keeps numbers only, and neither module touches a DB, cache or file;
//   - catalogVariantToOffer passes checkout_url, url and Shopify's attribution parameters through byte for byte.
//
// FIXTURES ARE CONSTRUCTED. Every shop is an example.com host; every id, query and price is made up. Every transport
// is a fake: nothing here reaches Shopify or any host.

const test = require('node:test');
const assert = require('node:assert/strict');

// KEEP THE EVENT LOOP UP FOR THIS FILE. The code under test unrefs its timers on purpose (the search budget race,
// the lane's scheduled call), so they never hold a process open. A test whose only pending work is such a timer has
// nothing keeping the loop alive, and Node 20's test runner, which CI uses, then ends the file ("Promise resolution is
// still pending but the event loop has already resolved") and cancels every test after it. Node 22+ keeps the loop up
// itself, so a local run passed. One ref'd interval stands in for the open socket a real call would hold.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
test.after(() => clearInterval(keepLoopAlive));
const fs = require('node:fs');
const path = require('node:path');

const lane = require('../src/services/shopifyGlobalCatalogLane');

const {
  createShopifyGlobalCatalogLane,
  readMode,
  sampleOneIn,
  classifySearchAnswer,
  summarizeCatalogAnswer,
  normalOfferDomains,
  catalogVariantToOffer,
  rawAttributionParams,
  resetModeWarningsForTest,
  REASON,
  ON_REFUSAL,
} = lane;

const ROOT = path.join(__dirname, '..');
const SHADOW = Object.freeze({ SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1' });

// Sentinels: none of these may ever appear in a log line or in the lane's state.
const QUERY = 'sentinel-query-zq81 hydrating serum';
const SELLER_DOMAIN = 'sentinel-shop-zq81.myshopify.example.com';
const STOREFRONT = 'sentinel-storefront-zq81.example.com';
const OTHER_DOMAIN = 'sentinel-other-zq81.example.com';
const PRODUCT_ID = 'gid://shopify/Product/9988776655443';
const VARIANT_ID = 'gid://shopify/ProductVariant/9988776655001';
const SELLER_GID = 'gid://shopify/Shop/77665544';
const CHECKOUT_URL = `https://${STOREFRONT}/cart/9988776655001:1?shcgid=sentcat01&shclid=sentclick01&utm_source=sentsrc`;
const PRICE_MINOR = 4321987;
const SENTINELS = [QUERY, 'zq81', SELLER_DOMAIN, STOREFRONT, OTHER_DOMAIN, PRODUCT_ID, VARIANT_ID, '9988776655', SELLER_GID,
  '77665544', CHECKOUT_URL, 'sentclick01', 'sentcat01', 'sentsrc', String(PRICE_MINOR), '43219.87'];

function catalogBody(products) {
  return {
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: JSON.stringify({ products }) }] },
  };
}

function catalogProducts() {
  return [
    {
      id: PRODUCT_ID,
      title: 'Example Hydrating Serum',
      url: `https://${STOREFRONT}/products/example-serum`,
      variants: [
        {
          id: VARIANT_ID,
          title: '30 ml',
          price: { amount: PRICE_MINOR, currency: 'USD' },
          availability: { available: true },
          eligible: { native_checkout: true },
          url: `https://${STOREFRONT}/products/example-serum?variant=9988776655001`,
          checkout_url: CHECKOUT_URL,
          seller: { gid: SELLER_GID, domain: SELLER_DOMAIN },
        },
        {
          id: 'gid://shopify/ProductVariant/9988776655002',
          price: { amount: PRICE_MINOR, currency: 'USD' },
          availability: { available: false },
          eligible: { native_checkout: false },
          checkout_url: `https://${STOREFRONT}/cart/9988776655002:1`,
          seller: { gid: SELLER_GID, domain: SELLER_DOMAIN },
        },
      ],
    },
    {
      id: 'gid://shopify/Product/9988776655444',
      variants: [{
        id: 'gid://shopify/ProductVariant/9988776655003',
        price: { amount: 1999, currency: 'USD' },
        eligible: { native_checkout: true },
        checkout_url: `https://${OTHER_DOMAIN}/cart/9988776655003:1`,
        seller: { gid: 'gid://shopify/Shop/77665545', domain: OTHER_DOMAIN },
      }],
    },
  ];
}

// The normal path's answer for the same request: names the first seller by its STOREFRONT host only.
function normalSearchAnswer() {
  return {
    products: [
      { product_id: 'sig_0000000000000000000000000000aaaa', title: 'A row', merchant_name: 'Example', url: `https://www.${STOREFRONT}/products/x`,
        image_url: 'https://cdn.example.com/a.jpg', affiliate_url: 'https://agent.pivota.cc/r/abc' },
    ],
    metadata: { total: 1 },
  };
}

function captureLogger() {
  const lines = [];
  return {
    lines,
    info: (fields, msg) => lines.push({ level: 'info', fields, msg }),
    warn: (fields, msg) => lines.push({ level: 'warn', fields, msg }),
    error: (fields, msg) => lines.push({ level: 'error', fields, msg }),
  };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function buildLane({ env = SHADOW, search, logger = captureLogger(), c = clock(), random = () => 0 } = {}) {
  const calls = [];
  const transport = search || (async (args, opts) => { calls.push({ args, opts }); return { sent: true, status: 200, body: catalogBody(catalogProducts()) }; });
  const l = createShopifyGlobalCatalogLane({
    startJitter: () => 0,
    env, logger, now: c.now, random, schedule: (fn) => fn(),
    search: async (args, opts) => { if (search) calls.push({ args, opts }); return transport(args, opts); },
  });
  return { l, calls, logger, c };
}

const searchRequest = (extra = {}) => ({ tool: 'search_catalog', dialect: 'mcp', query: QUERY, market: 'US', firstPage: true, normalValue: normalSearchAnswer(), ...extra });

test('sensitive text never schedules a shadow or live lookup or consumes its budget', async () => {
  const { l, calls, logger } = buildLane();
  const before = l.stateForTest();
  for (const query of ['mug my passcode sunflower', 'mug 15 Fictional Ct', 'mug '.repeat(45) + 'sunflower is my password']) {
    assert.deepEqual(l.observe(searchRequest({ query })), { reason: 'query_sensitive' });
    assert.deepEqual(await l.searchForLiveLane({ query, country: 'US' }), { reason: 'query_sensitive', sent: false });
  }
  assert.deepEqual(l.observe(searchRequest({ query: 'mug my', category: ['Home > phone'] })), { reason: 'query_sensitive' });
  assert.deepEqual(l.stateForTest(), before);
  assert.equal(calls.length, 0);
  assert.deepEqual(l.laneOutcomes(), { 'refused:query_sensitive': 4, 'live:refused:query_sensitive': 3 });
  assert.deepEqual(logger.lines, []);
  await l.observe(searchRequest({ query: 'ceramic co\u200bffee mug' })).done;
  assert.deepEqual(calls.map(call => call.args.query), ['ceramic coffee mug']);
});

// --- the switch ------------------------------------------------------------------------------------------------

test('mode: off by default; `shadow` (trimmed, any case) is the only on-word', () => {
  resetModeWarningsForTest();
  assert.equal(readMode({}), 'off');
  assert.equal(readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: '' }), 'off');
  assert.equal(readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: 'off' }), 'off');
  assert.equal(readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow' }), 'shadow');
  assert.equal(readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: ' Shadow ' }), 'shadow');
});

test('mode: `on` is refused: read as off, with ONE warning that names the value and says why', () => {
  resetModeWarningsForTest();
  const warnings = [];
  const warn = (fields, msg) => warnings.push({ fields, msg });
  for (let i = 0; i < 3; i += 1) assert.equal(readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: 'on' }, { warn }), 'off');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields.value, 'on');
  assert.match(warnings[0].msg, /SHOPIFY_GLOBAL_CATALOG_LANE=on/);
  assert.ok(warnings[0].msg.includes(ON_REFUSAL));
  assert.equal(ON_REFUSAL, 'on is not available until the request judge and seller admission ship');
  // Every other unknown value: off, one warning each.
  for (const v of ['enforce', 'serve', 'true', '1']) assert.equal(readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: v }, { warn }), 'off');
  assert.equal(warnings.length, 5);
  // off and unset never warn.
  readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: 'off' }, { warn });
  readMode({}, { warn });
  assert.equal(warnings.length, 5);
});

test('mode: the warning prints only plain characters of the value, clipped', () => {
  resetModeWarningsForTest();
  const warnings = [];
  readMode({ SHOPIFY_GLOBAL_CATALOG_LANE: `on\n${'x'.repeat(100)}` }, { warn: (f, m) => warnings.push({ f, m }) });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].f.value.length, 32);
  assert.equal(/\n/.test(warnings[0].m), false);
});

test('lane: off (and on) observe nothing and send nothing', () => {
  resetModeWarningsForTest();
  for (const env of [{}, { SHOPIFY_GLOBAL_CATALOG_LANE: 'on' }, { SHOPIFY_GLOBAL_CATALOG_LANE: 'enforce' }]) {
    const { l, calls, logger } = buildLane({ env, search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
    assert.equal(l.observe(searchRequest()).reason, 'off');
    assert.equal(calls.length, 0);
    assert.equal(logger.lines.filter((x) => x.level === 'info').length, 0);
  }
});

// --- sampling --------------------------------------------------------------------------------------------------

test('sampling: an integer 1..1000000, default 20; anything else is the default', () => {
  assert.equal(sampleOneIn({}), 20);
  assert.equal(sampleOneIn({ SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1' }), 1);
  assert.equal(sampleOneIn({ SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: ' 50 ' }), 50);
  assert.equal(sampleOneIn({ SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1000000' }), 1000000);
  for (const bad of ['0', '-3', '2.5', '1e3', 'abc', '1000001', '']) {
    assert.equal(sampleOneIn({ SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: bad }), 20, bad);
  }
});

test('sampling: one in N requests is observed (random < 1/N), the rest are counted and send nothing', async () => {
  const c = clock();
  let r = 0;
  const { l, calls } = buildLane({
    env: { SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '4' },
    c, random: () => r,
    search: async () => ({ sent: true, status: 200, body: catalogBody([]) }),
  });
  r = 0.26; assert.equal(l.observe(searchRequest()).reason, 'not_sampled');
  r = 0.99; assert.equal(l.observe(searchRequest()).reason, 'not_sampled');
  r = 0.24; const hit = l.observe(searchRequest());
  assert.equal(hit.reason, 'scheduled');
  await hit.done;
  assert.equal(calls.length, 1);
  assert.equal(l.laneOutcomes()['skipped:not_sampled'], 2);
});

// --- the rate cap ----------------------------------------------------------------------------------------------

test('rate cap: per-instance rate x the gateway max instances stays within Shopify\'s client-wide limit', () => {
  // Shopify: 5 requests/second per API client. The gateway: max-instances 20 in prod (the backend repo's
  // infra/gcp/deploy_gateway.sh, `prod) ... MAX=20`). The attribution lookups use the same client: this lane takes
  // at most half of the limit.
  assert.equal(lane.CLIENT_WIDE_LIMIT_RPS, 5);
  assert.equal(lane.GATEWAY_MAX_INSTANCES, 20);
  assert.ok(lane.LANE_SHARE_OF_CLIENT > 0 && lane.LANE_SHARE_OF_CLIENT <= 1);
  assert.ok(lane.PER_INSTANCE_RATE_RPS * lane.GATEWAY_MAX_INSTANCES <= lane.CLIENT_WIDE_LIMIT_RPS * lane.LANE_SHARE_OF_CLIENT + 1e-12);
  assert.ok(lane.PER_INSTANCE_RATE_RPS * lane.GATEWAY_MAX_INSTANCES <= lane.CLIENT_WIDE_LIMIT_RPS);
  assert.equal(lane.PER_INSTANCE_RATE_RPS, 0.125);
  assert.equal(lane.BUCKET_CAPACITY, 1);
  assert.equal(lane.MAX_IN_FLIGHT, 1);
});

test('rate cap: the token bucket sends at most one call per 8 s per instance, and refuses before sending', async () => {
  const c = clock();
  const { l, calls } = buildLane({ c, search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
  await l.observe(searchRequest()).done;
  assert.equal(l.observe(searchRequest()).reason, 'rate_cap');
  c.advance(7999);
  assert.equal(l.observe(searchRequest()).reason, 'rate_cap');
  c.advance(1);
  await l.observe(searchRequest()).done;
  assert.equal(calls.length, 2);
  assert.equal(l.laneOutcomes()['refused:rate_cap'], 2);
});

test('rate cap: a flood of an hour of requests sends at most capacity + rate x 3600 calls', async () => {
  const c = clock();
  const { l, calls } = buildLane({ c, search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
  for (let ms = 0; ms < 3600 * 1000; ms += 50) {
    const out = l.observe(searchRequest());
    if (out.done) await out.done;
    c.advance(50);
  }
  assert.ok(calls.length <= lane.BUCKET_CAPACITY + lane.PER_INSTANCE_RATE_RPS * 3600, String(calls.length));
  assert.ok(calls.length >= lane.PER_INSTANCE_RATE_RPS * 3600 - 1, String(calls.length));
});

test('bounds: one call in flight; a second is refused while the first runs, without taking a bucket token', async () => {
  const c = clock();
  let release;
  const { l, calls } = buildLane({
    c,
    search: () => new Promise((resolve) => { release = () => resolve({ sent: true, status: 200, body: catalogBody([]) }); }),
  });
  const first = l.observe(searchRequest());
  assert.equal(first.reason, 'scheduled');
  c.advance(20000);
  assert.equal(l.observe(searchRequest()).reason, 'in_flight_cap');
  release();
  await first.done;
  assert.equal(l.observe(searchRequest()).reason, 'scheduled', 'the refused call left the token for the next one');
  assert.equal(calls.length, 2);
});

// --- budget ----------------------------------------------------------------------------------------------------

test('budget: every call is handed the hard 1500 ms budget, one page of 10, the market or US', async () => {
  const c = clock();
  const { l, calls } = buildLane({ c, search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
  await l.observe(searchRequest({ market: 'ca' })).done;
  c.advance(10000);
  await l.observe(searchRequest({ market: undefined })).done;
  c.advance(10000);
  await l.observe(searchRequest({ market: 'not-a-country' })).done;
  assert.deepEqual(calls.map((x) => x.opts), [{ budgetMs: 1500 }, { budgetMs: 1500 }, { budgetMs: 1500 }]);
  assert.deepEqual(calls.map((x) => x.args.country), ['CA', 'US', 'US']);
  assert.deepEqual(calls.map((x) => x.args.limit), [10, 10, 10]);
  assert.equal(calls[0].args.query, QUERY);
  assert.equal(lane.CALL_BUDGET_MS, 1500);
});

test('budget: a timed-out answer is a timeout, logged once, never retried', async () => {
  const { l, calls, logger } = buildLane({ search: async () => ({ sent: true, timedOut: true }) });
  const fields = await l.observe(searchRequest()).done;
  assert.equal(fields.reason, 'timeout');
  assert.equal(calls.length, 1);
  assert.equal(logger.lines.filter((x) => x.fields.event === 'shopify_global_catalog_shadow').length, 1);
});

// --- breaker ---------------------------------------------------------------------------------------------------

async function stepCall(l, c, ms = 8000) {
  c.advance(ms);
  const out = l.observe(searchRequest());
  if (out.done) await out.done;
  return out.reason;
}

test('breaker: three failures in a row open it for 60 s; then ONE probe; a failed probe reopens it at once', async () => {
  const c = clock();
  let answer = { sent: true, status: 503, body: null };
  const { l, calls } = buildLane({ c, search: async () => answer });
  for (let i = 0; i < 3; i += 1) assert.equal(await stepCall(l, c), 'scheduled');
  assert.equal(calls.length, 3);
  assert.equal(await stepCall(l, c), 'breaker_open');
  assert.equal(await stepCall(l, c, 50000), 'breaker_open');
  // Past the window: one probe goes, it fails, and the breaker is open again at once.
  assert.equal(await stepCall(l, c, 10000), 'scheduled');
  assert.equal(calls.length, 4);
  assert.equal(await stepCall(l, c), 'breaker_open');
  // Next probe answers: closed.
  answer = { sent: true, status: 200, body: catalogBody([]) };
  assert.equal(await stepCall(l, c, 60000), 'scheduled');
  assert.equal(await stepCall(l, c), 'scheduled');
  assert.equal(await stepCall(l, c), 'scheduled');
  assert.equal(l.stateForTest().halfOpen, false);
  assert.ok(l.laneOutcomes()['breaker:opened'] >= 2);
});

test('breaker: a 429 opens it at once (the limit is shared with the attribution lookups)', async () => {
  const c = clock();
  const { l, calls } = buildLane({ c, search: async () => ({ sent: true, status: 429, body: {} }) });
  assert.equal(await stepCall(l, c), 'scheduled');
  assert.equal(await stepCall(l, c), 'breaker_open');
  assert.equal(calls.length, 1);
});

test('breaker: an answered non-failure resets the count; a 4xx or schema mismatch is not a breaker failure', async () => {
  const c = clock();
  const seq = [{ sent: true, timedOut: true }, { sent: true, timedOut: true }, { sent: true, status: 200, body: catalogBody([]) },
    { sent: true, error: true }, { sent: true, error: true }, { sent: true, status: 400, body: {} }, { sent: true, status: 200, body: { result: {} } }];
  const { l } = buildLane({ c, search: async () => seq.shift() });
  for (let i = 0; i < 7; i += 1) assert.equal(await stepCall(l, c), 'scheduled', `call ${i}`);
  assert.equal(l.stateForTest().breakerOpenUntilMs, 0);
});

test('breaker: no token counts as a failure; a lane with no credentials configured sends nothing', async () => {
  const c = clock();
  const { l, logger } = buildLane({ c, search: async () => ({ sent: false, reason: 'not_configured' }) });
  const f = await l.observe(searchRequest()).done;
  assert.equal(f.reason, 'not_configured');
  assert.equal(f.sent, false);
  assert.equal(l.laneOutcomes()['not_sent:not_configured'], 1);
  assert.equal(logger.lines.length, 1);
  const t = buildLane({ c, search: async () => ({ sent: false, reason: 'no_token' }) });
  for (let i = 0; i < 3; i += 1) await stepCall(t.l, c);
  assert.equal(await stepCall(t.l, c), 'breaker_open');
});

// --- classification and counts ---------------------------------------------------------------------------------

test('classify: transport, HTTP, JSON-RPC, tool, unauthorized and schema failures are separate outcomes', () => {
  assert.equal(classifySearchAnswer({ sent: true, timedOut: true }).reason, REASON.TIMEOUT);
  assert.equal(classifySearchAnswer({ sent: true, error: true }).reason, REASON.NETWORK);
  assert.equal(classifySearchAnswer({ sent: true, status: 429 }).reason, REASON.RATE_LIMITED);
  assert.equal(classifySearchAnswer({ sent: true, status: 401 }).reason, REASON.TOKEN_REFUSED);
  assert.equal(classifySearchAnswer({ sent: true, status: 502 }).reason, REASON.HTTP_5XX);
  assert.equal(classifySearchAnswer({ sent: true, status: 404 }).reason, REASON.HTTP_4XX);
  assert.equal(classifySearchAnswer({ sent: true, status: 200, body: null }).reason, REASON.UNPARSEABLE);
  const rpc = classifySearchAnswer({ sent: true, status: 200, body: { jsonrpc: '2.0', error: { code: -32602, message: QUERY } } });
  assert.deepEqual([rpc.reason, rpc.error_code], [REASON.MCP_ERROR, -32602]);
  const echoed = classifySearchAnswer({ sent: true, status: 200, body: { error: { code: QUERY } } });
  assert.equal(echoed.error_code, 'other', 'an unknown string code is never logged as itself');
  const tool = classifySearchAnswer({ sent: true, status: 200, body: { result: { isError: true, structuredContent: { messages: [{ type: 'error', code: 'invalid_params' }] } } } });
  assert.deepEqual([tool.reason, tool.error_code], [REASON.TOOL_ERROR, 'invalid_params']);
  const unauth = classifySearchAnswer({ sent: true, status: 200, body: { result: { structuredContent: { products: [], messages: [{ type: 'error', code: 'unauthorized' }] } } } });
  assert.equal(unauth.reason, REASON.UNAUTHORIZED);
  assert.equal(classifySearchAnswer({ sent: true, status: 200, body: { result: { structuredContent: { items: [] } } } }).reason, REASON.SCHEMA_MISMATCH);
  const ok = classifySearchAnswer({ sent: true, status: 200, body: catalogBody(catalogProducts()) });
  assert.equal(ok.reason, REASON.OK);
  assert.equal(ok.products.length, 2);
  assert.equal(classifySearchAnswer({ sent: true, status: 200, body: { result: { structuredContent: { products: [] } } } }).reason, REASON.OK);
});

test('counts: results, variants, sellers, sellers the normal answer did not name, native checkout', () => {
  const normal = normalOfferDomains(normalSearchAnswer());
  const s = summarizeCatalogAnswer(catalogProducts(), normal);
  assert.deepEqual(s, {
    result_count: 2,
    variant_count: 3,
    seller_count: 2,
    // The first seller is named by its myshopify domain but sells on the storefront the normal answer named.
    sellers_not_in_normal: 1,
    native_checkout_variants: 2,
    available_variants: 1,
    normal_domain_count: 1,
  });
  assert.equal(summarizeCatalogAnswer(catalogProducts(), new Set()).sellers_not_in_normal, 2);
  assert.equal(summarizeCatalogAnswer([], new Set()).result_count, 0);
});

test('normal domains: seller hosts from search rows and get_offers signals; not images, tracking or our own links', () => {
  assert.deepEqual([...normalOfferDomains(normalSearchAnswer())], [STOREFRONT]);
  const offers = {
    signals: [
      { value: { url: 'https://shop-a.example.com/p/1', affiliate_url: 'https://agent.pivota.cc/r/x' },
        execution_spec: { merchant_domain: 'shop-b.example.com', pdp_url: 'https://shop-b.example.com/p', cart_url: 'https://shop-b.example.com/cart/1:1' } },
    ],
    best_offer: { value: { url: 'https://WWW.Shop-C.example.com./p' } },
    metadata: { offer_count: 1 },
  };
  assert.deepEqual([...normalOfferDomains(offers)].sort(), ['shop-a.example.com', 'shop-b.example.com', 'shop-c.example.com']);
  assert.equal(normalOfferDomains(null).size, 0);
});

// --- the log line, and nothing stored --------------------------------------------------------------------------

test('log: one line per shadow call with counts and codes only; no query, domain, id, URL, checkout_url or price', async () => {
  const c = clock();
  const { l, logger } = buildLane({ c });
  const fields = await l.observe(searchRequest()).done;
  c.advance(8000);
  await l.observe(searchRequest({ tool: 'search_catalog', dialect: 'ucp' })).done;
  const lines = logger.lines.filter((x) => x.fields.event === 'shopify_global_catalog_shadow');
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(fields).sort(), [
    'available_variants', 'dialect', 'error_code', 'event', 'http_status', 'latency_ms', 'market', 'native_checkout_variants',
    'normal_domain_count', 'query_mode', 'query_redactions', 'reason', 'result_count', 'sample_one_in', 'sampled',
    'seller_count', 'sellers_not_in_normal', 'sent', 'tool', 'variant_count',
  ]);
  assert.equal(fields.sampled, true);
  assert.equal(fields.sample_one_in, 1);
  assert.equal(fields.reason, 'ok');
  assert.equal(fields.result_count, 2);
  for (const v of Object.values(fields)) assert.ok(v === null || v === undefined || ['string', 'number', 'boolean'].includes(typeof v));
  const text = JSON.stringify(logger.lines);
  for (const s of SENTINELS) assert.equal(text.includes(s), false, `log carries ${s}`);
  assert.equal(/https?:\/\//.test(text), false, 'no URL of any kind');
});

test('nothing stored: after calls, the lane holds numbers only; its outcomes are labels; no module touches a store', async () => {
  const c = clock();
  const { l } = buildLane({ c });
  await l.observe(searchRequest()).done;
  const state = l.stateForTest();
  for (const v of Object.values(state)) assert.ok(typeof v === 'number' || typeof v === 'boolean');
  const kept = JSON.stringify({ state, outcomes: l.laneOutcomes() });
  for (const s of SENTINELS) assert.equal(kept.includes(s), false, s);
  for (const k of Object.keys(l.laneOutcomes())) assert.match(k, /^[a-z_:]+$/);
  // The two modules import nothing that writes: no fs, DB, cache, Redis or Firestore module.
  for (const rel of ['src/services/shopifyGlobalCatalogLane.js', 'mcp-server/src/globalCatalogShadowDoor.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const specs = [...src.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.equal(/(^|[/:])(fs|db|pg|redis|ioredis|firestore|cache|priceCache|publicReadCache|stateStore|kvStore)(\.js|\.cjs)?$/i.test(spec), false, `${rel} imports ${spec}`);
    }
    assert.equal(/\b(writeFile|appendFile|createWriteStream|INSERT\s+INTO|\.set\(\s*['"`]?cache)/i.test(src), false, rel);
  }
  assert.deepEqual(
    [...fs.readFileSync(path.join(ROOT, 'mcp-server/src/globalCatalogShadowDoor.js'), 'utf8').matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).sort(),
    ['../../src/services/liveLane/partnerDoorScope.js', '../../src/services/shopifyGlobalCatalogLane.js', './shopifyCatalogAttribution.js'],
  );
});

test('requests: a synthetic call, a later page and a get_offers (no query text) send nothing', async () => {
  const { l, calls } = buildLane({ search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
  assert.equal(l.observe(searchRequest({ synthetic: true })).reason, 'synthetic');
  assert.equal(l.observe(searchRequest({ firstPage: false })).reason, 'not_first_page');
  assert.equal(l.observe({ tool: 'get_offers', dialect: 'mcp', query: '', market: 'US' }).reason, 'no_query');
  assert.equal(l.observe(searchRequest({ query: '   ' })).reason, 'no_query');
  assert.equal(l.observe(searchRequest({ tool: 'get_product' })).reason, 'not_observed');
  assert.equal(l.observe(searchRequest({ tool: 'create_checkout_session' })).reason, 'not_observed');
  assert.equal(calls.length, 0);
  assert.equal(l.laneOutcomes()['refused:no_query:get_offers'], 1);
});

test('lane: a throwing transport is a network outcome; observe never throws', async () => {
  const { l } = buildLane({ search: async () => { throw new Error(QUERY); } });
  const f = await l.observe(searchRequest()).done;
  assert.equal(f.reason, 'network');
  assert.doesNotThrow(() => l.observe(null));
  assert.doesNotThrow(() => l.observe({ tool: 'search_catalog', query: { toString() { throw new Error('x'); } } }));
});

// --- the "on" step's mapping (wired to nothing) ----------------------------------------------------------------

test('mapping: checkout_url, url and the variant id travel byte for byte, attribution parameters included', () => {
  // Spellings a URL parser would rewrite: an upper-case host, a lower-case percent escape, a bare `[`, a trailing
  // `&`, `+`, an empty parameter, a fragment, a default port.
  const checkoutUrl = 'https://Shop-One.EXAMPLE.com:443/cart/123:1?shcgid=01cat&shclid=c-9_x.y~z&utm_source=pivota+agent&utm_medium=%2fai&utm_campaign=&x=[a]&#frag';
  const url = 'https://shop-one.example.com/products/p%2fq?variant=123&shclid=c-9_x.y~z&utm_source=a%20b';
  const variantId = 'gid://shopify/ProductVariant/123?shcgid=01cat&shclid=c-9_x.y~z';
  assert.notEqual(new URL(checkoutUrl).href, checkoutUrl, 'the fixture is one a parser would rewrite');
  const offer = catalogVariantToOffer(
    { id: 'gid://shopify/Product/1', title: 'Example', url: 'https://shop-one.example.com/products/p' },
    { id: variantId, url, checkout_url: checkoutUrl, price: { amount: 2599, currency: 'USD' }, availability: { available: true },
      eligible: { native_checkout: true }, seller: { gid: 'gid://shopify/Shop/1', domain: 'Shop-One.myshopify.example.com' } },
  );
  assert.equal(offer.checkout_url, checkoutUrl);
  assert.equal(offer.url, url);
  assert.equal(offer.variant_id, variantId);
  assert.equal(Buffer.compare(Buffer.from(offer.checkout_url), Buffer.from(checkoutUrl)), 0);
  assert.deepEqual(offer.attribution.checkout_url, {
    shcgid: '01cat', shclid: 'c-9_x.y~z', utm_source: 'pivota+agent', utm_medium: '%2fai', utm_campaign: '',
  });
  assert.deepEqual(offer.attribution.url, { shclid: 'c-9_x.y~z', utm_source: 'a%20b' });
  assert.deepEqual(offer.attribution.variant_id, { shcgid: '01cat', shclid: 'c-9_x.y~z' });
  assert.deepEqual(offer.seller, { domain: 'Shop-One.myshopify.example.com', gid: 'gid://shopify/Shop/1' }, 'the seller domain is kept as given, for admission');
  assert.equal(offer.price, 25.99);
  assert.equal(offer.currency, 'USD');
  assert.equal(offer.in_stock, true);
  assert.equal(offer.native_checkout, true);
});

test('mapping: never buyable, never served; a URL that would need cleaning is null, never repaired', () => {
  const offer = catalogVariantToOffer({ id: 'p', url: ' https://shop.example.com/p' }, { id: 'v', checkout_url: 'http://shop.example.com/cart/1:1' });
  assert.equal(offer.url, null);
  assert.equal(offer.checkout_url, null);
  assert.equal(offer.buyable, false);
  assert.equal(offer.served, false);
  assert.equal(offer.execution.eligible, false);
  assert.deepEqual(offer.execution.blockers, ['match_unjudged', 'seller_not_admitted', 'seller_unresolved', 'checkout_url_missing']);
  assert.equal(offer.provenance.stored, false);
  assert.equal(catalogVariantToOffer({ id: 'p' }, { id: 'v', checkout_url: 'https://shop.example.com/cart/1:1\n' }).checkout_url, null);
  assert.equal(catalogVariantToOffer({ id: 'p' }, {}), null);
  assert.equal(rawAttributionParams('https://shop.example.com/p'), null);
});

// --- no code path serves lane results --------------------------------------------------------------------------

function* runtimeFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* runtimeFiles(full);
    else if (entry.isFile() && /\.(c|m)?[jt]s$/.test(entry.name)) yield full;
  }
}
const RUNTIME_ROOTS = ['src', 'mcp-server/src', 'safety-kernel/src', 'connectors', 'scripts', 'jobs'];
function runtimeSources() {
  const out = [];
  for (const root of RUNTIME_ROOTS) {
    for (const file of runtimeFiles(path.join(ROOT, root))) out.push([path.relative(ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')]);
  }
  return out;
}

test('no serving: the mapping feeds only the get_offers live-lane shadow, and only it and the door view import the lane', () => {
  const sources = runtimeSources();
  const callers = sources.filter(([rel, src]) => rel !== 'src/services/shopifyGlobalCatalogLane.js' && /catalogVariantToOffer/.test(src)).map(([rel]) => rel);
  // The live lane's shadow (LIVE_LANE_SERVE=shadow) maps candidates for the backend judge and counts them; it serves
  // nothing (tests/get_offers_live_lane.node.test.cjs). No other runtime file may use the mapping.
  assert.deepEqual(callers, ['src/services/liveLane/getOffersLiveLane.js'], 'catalogVariantToOffer: only the live-lane shadow');
  // MARKED results (searchForLiveLane's `markResults`) are a second way to the mapping, without its name: their one
  // consumer is the five-stage shadow (LIVE_LANE_SHADOW_STAGES=full), which uses them for discovery and serves nothing.
  const marked = sources.filter(([, src]) => /\bmarkResults\b/.test(src)).map(([rel]) => rel).sort();
  assert.deepEqual(marked, ['src/services/liveLane/getOffersLiveShadow.js', 'src/services/shopifyGlobalCatalogLane.js']);
  const importers = sources.filter(([, src]) => /(?:require\(\s*|from\s+|import\(\s*)['"][^'"]*shopifyGlobalCatalogLane(?:\.js)?['"]/.test(src)).map(([rel]) => rel);
  assert.deepEqual(importers.sort(), ['mcp-server/src/globalCatalogShadowDoor.js', 'src/services/liveLane/getOffersLiveLane.js']);
  const viewImporters = sources.filter(([, src]) => /(?:require\(\s*|from\s+|import\(\s*)['"][^'"]*globalCatalogShadowDoor(?:\.js)?['"]/.test(src)).map(([rel]) => rel);
  assert.deepEqual(viewImporters, ['src/server.js']);
});

test('partner doors only: the view wraps exactly the /mcp and /ucp/mcp adapters, never the public read door', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const calls = [...src.matchAll(/globalCatalogShadowSurface\(/g)].map((m) => m.index);
  assert.equal(calls.length, 2);
  const fnOf = (index) => {
    const head = src.slice(0, index);
    const names = [...head.matchAll(/\nasync function (\w+)\(/g)];
    return names[names.length - 1][1];
  };
  assert.deepEqual(calls.map(fnOf), ['getCommerceRemoteMcpAdapter', 'getCommerceUcpMcpAdapter']);
  // Both are authenticated doors: their adapters refuse a request the invoke auth did not authenticate.
  for (const name of ['getCommerceRemoteMcpAdapter', 'getCommerceUcpMcpAdapter']) {
    const start = src.indexOf(`async function ${name}(`);
    const body = src.slice(start, src.indexOf('\nasync function ', start + 10));
    assert.match(body, /invoke_authenticated !== true/);
    assert.match(body, /isSynthetic: isSyntheticCall/);
  }
  const pub = src.slice(src.indexOf('async function getPublicReadMcpAdapter('), src.indexOf('async function getPublicReadMcpAdapter(') + 4000);
  assert.equal(/globalCatalogShadow/.test(pub), false);
  // The public read surface, the portal, pages, sitemaps and exports name neither module.
  for (const [rel, text] of runtimeSources()) {
    // The wiring, the sandbox refusal, the two modules, and the catalog client whose search they use.
    // And the get_offers live-lane shadow, which searches through the lane, and the door scope the view opens for it.
    if (['src/server.js', 'src/config/sandbox.js', 'mcp-server/src/globalCatalogShadowDoor.js', 'src/services/shopifyGlobalCatalogLane.js',
      'mcp-server/src/shopifyCatalogAttribution.js', 'src/services/liveLane/getOffersLiveLane.js',
      'src/services/liveLane/partnerDoorScope.js',
      // The five-stage shadow (LIVE_LANE_SHADOW_STAGES=full): searches through the lane instance it is handed.
      'src/services/liveLane/getOffersLiveShadow.js'].includes(rel)) continue;
    assert.equal(/globalCatalogShadow|shopifyGlobalCatalogLane|SHOPIFY_GLOBAL_CATALOG_LANE/.test(text), false, rel);
  }
});

// --- the door view ---------------------------------------------------------------------------------------------

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}

function innerSurface(answers) {
  const seen = [];
  return {
    seen,
    tools: [{ name: 'search_catalog' }, { name: 'get_offers' }],
    isCommerceTool: (n) => n in answers,
    extra: 'kept',
    async callTool(name, args, ctx, opts) {
      seen.push({ name, args, ctx, opts });
      const a = answers[name];
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

test('door: the answer is the inner answer itself, byte for byte, in every mode, and the search starts after it', async () => {
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  resetModeWarningsForTest();
  const answer = deepFreeze(normalSearchAnswer());
  const offersAnswer = deepFreeze({ signals: [{ value: { url: 'https://shop-a.example.com/p' } }], metadata: { offer_count: 1 } });
  const bytes = JSON.stringify(answer);
  for (const mode of ['', 'off', 'shadow', 'on', 'enforce', 'serve', 'ON']) {
    const calls = [];
    const env = { SHOPIFY_GLOBAL_CATALOG_LANE: mode, SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1' };
    const l = createShopifyGlobalCatalogLane({
    startJitter: () => 0,
      env, logger: captureLogger(), random: () => 0,
      search: async (args) => { calls.push(args); return { sent: true, status: 200, body: catalogBody(catalogProducts()) }; },
    });
    const inner = innerSurface({ search_catalog: answer, get_offers: offersAnswer });
    const view = globalCatalogShadowSurface(inner, { dialect: 'mcp', lane: l });
    const got = await view.callTool('search_catalog', { query: QUERY, market: 'US' }, { user_ref: 'u' }, { observe() {} });
    assert.equal(got, answer, `${mode}: the same object`);
    assert.equal(JSON.stringify(got), bytes, `${mode}: the same bytes`);
    assert.equal(calls.length, 0, `${mode}: nothing has started when the answer is handed back`);
    await flush(); await flush();
    assert.equal(calls.length, mode === 'shadow' ? 1 : 0, mode);
    assert.equal(JSON.stringify(got), bytes, `${mode}: still the same bytes after the shadow ran`);
    for (const s of [VARIANT_ID, CHECKOUT_URL, SELLER_DOMAIN]) assert.equal(JSON.stringify(got).includes(s), false);
    const offers = await view.callTool('get_offers', { product_id: 'sig_x' }, {});
    assert.equal(offers, offersAnswer);
    // The caller's arguments and session reach the inner surface untouched.
    assert.deepEqual(inner.seen[0].args, { query: QUERY, market: 'US' });
    assert.deepEqual(inner.seen[0].ctx, { user_ref: 'u' });
    assert.equal(typeof inner.seen[0].opts.observe, 'function');
  }
});

test('door: off vs shadow answers are byte-identical for both dialects and both tools', async () => {
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  const answers = { search_catalog: normalSearchAnswer(), get_offers: { signals: [], metadata: { offer_count: 0, reason: 'no_offer' } } };
  const run = async (mode, dialect, name, args) => {
    const l = createShopifyGlobalCatalogLane({
    startJitter: () => 0,
      env: { SHOPIFY_GLOBAL_CATALOG_LANE: mode, SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1' }, random: () => 0, logger: captureLogger(),
      search: async () => ({ sent: true, status: 200, body: catalogBody(catalogProducts()) }),
    });
    const view = globalCatalogShadowSurface(innerSurface(JSON.parse(JSON.stringify(answers))), { dialect, lane: l });
    const out = JSON.stringify(await view.callTool(name, args, {}));
    await flush(); await flush();
    return out;
  };
  for (const [dialect, name, args] of [
    ['mcp', 'search_catalog', { query: QUERY }], ['ucp', 'search_catalog', { catalog: { query: QUERY } }],
    ['mcp', 'get_offers', { product_id: 'p' }], ['ucp', 'get_offers', { insights: { id: 'p' } }],
  ]) {
    assert.equal(await run('shadow', dialect, name, args), await run('off', dialect, name, args), `${dialect} ${name}`);
  }
});

test('door: an inner failure is rethrown untouched and observes nothing; a broken lane never reaches the answer', async () => {
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  const boom = new Error('inner failed');
  let observed = 0;
  const view = globalCatalogShadowSurface(innerSurface({ search_catalog: boom }), { lane: { observe: () => { observed += 1; } } });
  await assert.rejects(view.callTool('search_catalog', { query: QUERY }, {}), (e) => e === boom);
  assert.equal(observed, 0);
  const answer = normalSearchAnswer();
  const broken = globalCatalogShadowSurface(innerSurface({ search_catalog: answer }), { lane: { observe: () => { throw new Error('lane'); } } });
  assert.equal(await broken.callTool('search_catalog', { query: QUERY }, {}), answer);
  const synthThrows = globalCatalogShadowSurface(innerSurface({ search_catalog: answer }), {
    lane: { observe: (r) => { assert.equal(r.synthetic, true); } }, isSynthetic: () => { throw new Error('x'); },
  });
  assert.equal(await synthThrows.callTool('search_catalog', { query: QUERY }, {}), answer);
});

test('door: only search_catalog and get_offers are observed; other tools pass straight through', async () => {
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  const seen = [];
  const answers = { search_catalog: { products: [] }, get_offers: { signals: [] }, get_product: { product: {} }, create_checkout_session: { id: 'c' } };
  const view = globalCatalogShadowSurface(innerSurface(answers), { lane: { observe: (r) => seen.push(r.tool) } });
  for (const name of Object.keys(answers)) assert.equal(await view.callTool(name, {}, {}), answers[name]);
  assert.deepEqual(seen, ['search_catalog', 'get_offers']);
});

test('door: the view lists the inner tools and keeps every other member', async () => {
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  let listed = 0;
  const inner = { get tools() { listed += 1; return [{ name: `t${listed}` }]; }, callTool: async () => ({}), isCommerceTool: () => true, extra: 'kept' };
  const view = globalCatalogShadowSurface(inner, { lane: { observe() {} } });
  assert.equal(listed, 0, 'tools is not read at construction');
  assert.deepEqual(view.tools, [{ name: 't1' }]);
  assert.deepEqual(view.tools, [{ name: 't2' }], 'read per tools/list, as the inner getter is');
  assert.equal(view.isCommerceTool('x'), true);
  assert.equal(view.extra, 'kept');
  assert.ok(Object.isFrozen(view));
});

test('door: what the lane is told, per dialect (query, market, first page, synthetic)', async () => {
  const { globalCatalogShadowSurface, shadowRequestOf } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  assert.deepEqual(shadowRequestOf('search_catalog', { query: 'q', market: 'CA', page: 2 }, 'mcp'), { query: 'q', market: 'CA', firstPage: false });
  assert.deepEqual(shadowRequestOf('search_catalog', { query: 'q' }, 'mcp'), { query: 'q', market: '', firstPage: true });
  assert.deepEqual(shadowRequestOf('search_catalog', { catalog: { query: 'q', context: { address_country: 'JP' }, pagination: { cursor: 'abc' } } }, 'ucp'),
    { query: 'q', market: 'JP', firstPage: false });
  assert.deepEqual(shadowRequestOf('get_offers', { product_id: 'p', market: 'SG' }, 'mcp'), { query: '', market: 'SG', firstPage: true });
  assert.deepEqual(shadowRequestOf('get_offers', { insights: { id: 'p', market: 'AU' } }, 'ucp'), { query: '', market: 'AU', firstPage: true });
  assert.deepEqual(shadowRequestOf('search_catalog', null, 'mcp'), { query: '', market: '', firstPage: true });
  const seen = [];
  const answer = normalSearchAnswer();
  const view = globalCatalogShadowSurface(innerSurface({ search_catalog: answer }), {
    dialect: 'ucp', lane: { observe: (r) => seen.push(r) }, isSynthetic: () => true,
  });
  await view.callTool('search_catalog', { catalog: { query: 'q' } }, {});
  assert.equal(seen[0].dialect, 'ucp');
  assert.equal(seen[0].synthetic, true);
  assert.equal(seen[0].normalValue, answer);
});

test('door + lane: a sampled partner search sends one catalog search and logs one line of counts', async () => {
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  const logger = captureLogger();
  const calls = [];
  const l = createShopifyGlobalCatalogLane({
    startJitter: () => 0,
    env: SHADOW, logger, random: () => 0,
    search: async (args, opts) => { calls.push({ args, opts }); return { sent: true, status: 200, body: catalogBody(catalogProducts()) }; },
  });
  const view = globalCatalogShadowSurface(innerSurface({ search_catalog: normalSearchAnswer() }), { lane: l });
  await view.callTool('search_catalog', { query: QUERY, market: 'US' }, {});
  for (let i = 0; i < 5 && !logger.lines.length; i += 1) await flush();
  assert.equal(calls.length, 1);
  const [line] = logger.lines;
  assert.equal(line.fields.event, 'shopify_global_catalog_shadow');
  assert.equal(line.fields.seller_count, 2);
  assert.equal(line.fields.sellers_not_in_normal, 1);
  assert.equal(line.fields.native_checkout_variants, 2);
  const text = JSON.stringify(logger.lines);
  for (const s of SENTINELS) assert.equal(text.includes(s), false, s);
});

test('sandbox: the partner sandbox refuses the lane switch by name', () => {
  const sandbox = require('../src/config/sandbox');
  assert.ok(sandbox.LIVE_READ_FLAGS.some((f) => f.name === 'SHOPIFY_GLOBAL_CATALOG_LANE'));
});

// --- review follow-ups ------------------------------------------------------------------------------------------

test('wiring: the shadow view sits inside catalog and recall on both adapters, around the full composition each door serves', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  // /mcp: the adapter receives the listed-agent recall and catalog views, which wrap the
  // shadow view, which wraps partner door ( empty reason ( storefront cart ( surface ))). The shadow therefore observes
  // the door's own answer, never the appended catalog items.
  assert.match(src, /const primary = partnerDoorSurface\(getOffersEmptyReasonSurface\(mcpStorefrontCartSurface\(surface\)\), \{ log: logger \}\);/);
  assert.match(src, /const legacy = recallServeSurface\(globalCatalogServeSurface\(globalCatalogShadowSurface\(primary, shadowOptions\),\s*globalCatalogServeOptions\('mcp'\)\), recallServeOptions\(\)\);(?:\s*const \{[^}]+\} = await import\([^)]+\);)*\s*const federated = federatedCatalogSurface\(legacy, \{\s*\.\.\.globalCatalogServeOptions\('mcp'\), primary,/);
  assert.match(src, /const withNameSearch = partnerNameSearchSurface\(federated, \{[\s\S]*?const withSlimTools = partnerSlimToolSurface\(withNameSearch, \{[\s\S]*?const native = recommendServicesSurface\(partnerSearchAnswerSurface\(withSlimTools\), \{[\s\S]*?return createRemoteMcpAdapter\(native, \{/);
  // /ucp/mcp: the same three views around the UCP projection of the shared surface.
  assert.match(src, /const primary = ucpDialectSurface\(await getCommerceToolSurface\(\)\);\s*const surface = globalCatalogShadowSurface\(primary, shadowOptions\);/);
  assert.match(src, /const legacy = recallServeSurface\(globalCatalogServeSurface\(surface, globalCatalogServeOptions\('ucp'\)\),\s*\{ \.\.\.recallServeOptions\(\), dialect: 'ucp' \}\);(?:\s*const \{[^}]+\} = await import\([^)]+\);)*\s*const federated = federatedCatalogSurface\(legacy, \{\s*\.\.\.globalCatalogServeOptions\('ucp'\), primary,[\s\S]*?return createRemoteMcpAdapter\(ucpNameSearchSurface, \{/);
  // Each adapter function builds exactly one adapter, and its shadow options name its own dialect.
  for (const [name, dialect] of [['getCommerceRemoteMcpAdapter', 'mcp'], ['getCommerceUcpMcpAdapter', 'ucp']]) {
    const start = src.indexOf(`async function ${name}(`);
    const body = src.slice(start, src.indexOf('\nasync function ', start + 10));
    assert.equal((body.match(/createRemoteMcpAdapter\(/g) || []).length, 1, name);
    assert.ok(body.includes(`const shadowOptions = { dialect: '${dialect}', log: logger, isSynthetic: isSyntheticCall };`), name);
  }
  // The partner view stays on the native door, and the UCP projection stays on its own door.
  assert.equal((src.match(/partnerDoorSurface\(/g) || []).length, 1);
  assert.equal((src.match(/ucpDialectSurface\(/g) || []).length, 1);
});

test('rate cap: the bucket starts EMPTY; the first token comes at the start jitter x one refill period', async () => {
  for (const [jitter, firstAtMs] of [[0, 0], [0.5, 4000], [0.999, 7992]]) {
    const c = clock();
    const l = createShopifyGlobalCatalogLane({
      env: SHADOW, now: c.now, random: () => 0, startJitter: () => jitter, schedule: (fn) => fn(), logger: captureLogger(),
      search: async () => ({ sent: true, status: 200, body: catalogBody([]) }),
    });
    if (firstAtMs > 0) {
      assert.equal(l.observe(searchRequest()).reason, 'rate_cap', `jitter ${jitter}: empty at start`);
      c.advance(firstAtMs - 1);
      assert.equal(l.observe(searchRequest()).reason, 'rate_cap', `jitter ${jitter}: not before ${firstAtMs} ms`);
      c.advance(1);
    }
    const first = l.observe(searchRequest());
    assert.equal(first.reason, 'scheduled', `jitter ${jitter}: the first token at ${firstAtMs} ms`);
    await first.done;
    assert.equal(l.observe(searchRequest()).reason, 'rate_cap', `jitter ${jitter}: then one per period`);
  }
  // A jitter that is not a number in [0, 1) (or throws) is 0, never a long silence.
  for (const startJitter of [() => 5, () => -1, () => NaN, () => { throw new Error('x'); }]) {
    const l = createShopifyGlobalCatalogLane({ env: SHADOW, random: () => 0, startJitter, schedule: () => {}, logger: captureLogger(), search: async () => ({}) });
    assert.equal(l.observe(searchRequest()).reason, 'scheduled');
  }
});

test('rate cap: a cold fleet of max instances, all asking every 10 ms, sends no more than the limit in its first second', () => {
  const c = clock();
  const n = lane.GATEWAY_MAX_INSTANCES;
  // Spread start jitters over [0, 1), as Math.random would; the worst case for the first second is the smallest ones.
  const fleet = Array.from({ length: n }, (_, i) => createShopifyGlobalCatalogLane({
    env: SHADOW, now: c.now, random: () => 0, startJitter: () => i / n, schedule: () => {}, logger: captureLogger(),
    search: async () => ({}),
  }));
  let sent = 0;
  for (let ms = 0; ms < 1000; ms += 10) {
    for (const l of fleet) if (l.observe(searchRequest()).reason === 'scheduled') sent += 1;
    c.advance(10);
  }
  // Spread over one 8 s refill period: ceil(20 x 1 s / 8 s) = 3 in the first second, within Shopify's 5/s.
  assert.equal(sent, 3);
  assert.ok(sent <= lane.CLIENT_WIDE_LIMIT_RPS, `first second: ${sent}`);
  // A full bucket at start (the old behaviour) would have sent n in the first instant.
  assert.ok(n > lane.CLIENT_WIDE_LIMIT_RPS);
});

test('rate cap: the instance count is SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES (default 20); the rate follows it', async () => {
  // Pinned, not read from the backend repo in a test (CI has no sibling checkout): deploy_gateway.sh on the backend's
  // origin/main sets `prod) ... MAX=20` (read 2026-11-28 for this change).
  assert.equal(lane.gatewayMaxInstances({}), 20);
  assert.equal(lane.gatewayMaxInstances({ SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES: '40' }), 40);
  for (const bad of ['0', '-1', '2.5', 'many', '1001', '']) assert.equal(lane.gatewayMaxInstances({ SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES: bad }), 20, bad);
  for (const n of [1, 4, 20, 40, 1000]) {
    const env = { SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES: String(n) };
    const rate = lane.perInstanceRateRps(env);
    assert.ok(rate * n <= lane.CLIENT_WIDE_LIMIT_RPS * lane.LANE_SHARE_OF_CLIENT + 1e-12, String(n));
  }
  assert.equal(lane.perInstanceRateRps({}), lane.PER_INSTANCE_RATE_RPS);
  // 40 instances: one call per 16 s here.
  const c = clock();
  const { l } = buildLane({ c, env: { ...SHADOW, SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES: '40' }, search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
  await l.observe(searchRequest()).done;
  c.advance(15999);
  assert.equal(l.observe(searchRequest()).reason, 'rate_cap');
  c.advance(1);
  assert.equal(l.observe(searchRequest()).reason, 'scheduled');
});

// Error answers that carry the sentinels back (an echoing server), each of which must still log nothing of them.
const ECHO = `${QUERY} ${SELLER_DOMAIN} ${CHECKOUT_URL} ${PRICE_MINOR}`;
const ERROR_ANSWERS = {
  thrown: async () => { throw Object.assign(new Error(ECHO), { code: ECHO, url: CHECKOUT_URL }); },
  http_5xx: async () => ({ sent: true, status: 503, body: { error: ECHO, products: catalogProducts() } }),
  jsonrpc_error: async () => ({ sent: true, status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: ECHO, message: ECHO, data: { url: CHECKOUT_URL, domain: SELLER_DOMAIN, price: PRICE_MINOR } } } }),
  tool_error: async () => ({ sent: true, status: 200, body: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({
    messages: [{ type: 'error', code: ECHO, content: ECHO }], products: catalogProducts() }) }] } } }),
  unauthorized: async () => ({ sent: true, status: 200, body: { result: { structuredContent: { products: catalogProducts(), messages: [{ type: 'error', code: 'unauthorized', content: ECHO }] } } } }),
  schema_mismatch: async () => ({ sent: true, status: 200, body: { result: { structuredContent: { items: catalogProducts(), note: ECHO } } } }),
};

test('log: the error paths (thrown, 5xx, JSON-RPC error, tool error, ...) log no query, domain, URL, id or price either', async () => {
  for (const [name, search] of Object.entries(ERROR_ANSWERS)) {
    const logger = captureLogger();
    const { l } = buildLane({ logger, search });
    const fields = await l.observe(searchRequest()).done;
    assert.notEqual(fields.reason, 'ok', name);
    assert.equal(fields.result_count, 0, `${name}: an error answer's products are not read`);
    const text = JSON.stringify({ lines: logger.lines, outcomes: l.laneOutcomes(), state: l.stateForTest() });
    for (const s of SENTINELS) assert.equal(text.includes(s), false, `${name} carries ${s}`);
    assert.equal(/https?:\/\//.test(text), false, `${name}: no URL`);
    if (fields.error_code !== null) assert.ok(Number.isInteger(fields.error_code) || /^[a-z_]+$/.test(fields.error_code), name);
  }
});

// --- the query sent (owner decision: scrub, then send) ----------------------------------------------------------

const EMAIL = 'sentinel.buyer+zz@mail-example.com';
// Every email form the second review found going out unchanged, plus the plain one.
const EMAILS = [EMAIL, 'jane at example dot com', 'jane(at)x.com', 'jane [at] example [dot] com', 'jane @ example.com',
  'jane@ example.com', 'jane＠example.com', 'jane.doe at example.co.uk'];
const PHONES = ['+1 (415) 555-0134', '+44 20 7946 0958', '415.555.0134', '0049-30-1234567', '06 12 34 56 78', '(212) 555 0199',
  '415-555-0100', '415,555,0100', '415_555_0100', '４１５５５５０１００', '٤١٥ 555 0100', '415 555 0100'];
const DIGIT_RUNS = ['4111 1111 1111 1111', '9876543210123', '12-34-56-78-90', '12 34 56 78', '06 12 34 56', '1234567'];
const PRIVATE = [...EMAILS, ...PHONES, ...DIGIT_RUNS];
const PRIVATE_FRAGMENTS = ['sentinel.buyer', 'mail-example', 'jane', 'example dot', '555', '7946', '0958', '1234567', '4111',
  '9876543210123', '56 78', '34-56', '0199', '0100', '٤١٥', '４１５'];
// Product searches that must reach the catalog UNCHANGED.
const PRODUCT_QUERIES = ['65 inch tv 2024 120hz', '2023-2024 season jersey', 'iphone 15 pro 256gb',
  'size 10 1/2', 'spf 50 pa++++', 'spf 50 sunscreen', 'iphone 15 128gb case', 'serum 30 ml 2 pack', 'nike 1999/2000 jersey',
  '4k tv 55 inch', 'polka dot dress', 'eye cream for night', '30ml serum 2 pack 50ml'];

test('scrub: every email form, phone form and 7+ digit run goes, the product words around it stay', () => {
  for (const p of PRIVATE) {
    const out = lane.scrubQuery(`hydrating   serum ${p} mini 30 ml`);
    assert.equal(out.text, 'hydrating serum mini 30 ml', p);
    assert.ok(out.redactions >= 1, p);
  }
  assert.equal(lane.scrubQuery('ABC1234567 brush').text, 'ABC brush', 'a 7+ digit group glued to letters goes too');
  assert.equal(lane.scrubQuery('serum 12345678gb').text, 'serum gb', 'a unit does not save a 7+ digit group');
  assert.equal(lane.hasProductWords(lane.scrubQuery(`${EMAIL} ${PHONES[0]}`).text), false);
  assert.equal(lane.hasProductWords('a'), false);
  assert.equal(lane.hasProductWords('lip'), true);
});

test('scrub: product searches go through unchanged (units, lone 3-4 digit groups, year ranges)', () => {
  for (const q of PRODUCT_QUERIES) assert.deepEqual(lane.scrubQuery(q), { text: q, redactions: 0 }, q);
});

test('scrub: STRICT (owner decision): any 7+ digit run goes, a model number beside a year included', () => {
  assert.deepEqual(lane.scrubQuery('nike air max 270 2024'), { text: 'nike air max', redactions: 1 });
  assert.deepEqual(lane.scrubQuery('call 555 2024 serum'), { text: 'call serum', redactions: 1 });
  assert.equal(lane.scrubQuery('555 2024').text, '');
  // The lone group, the year range and the unit-glued rules are unchanged.
  assert.equal(lane.scrubQuery('nike air max 270').text, 'nike air max 270');
  assert.equal(lane.scrubQuery('jersey 2024').text, 'jersey 2024');
  assert.equal(lane.scrubQuery('2023-2024 season jersey').text, '2023-2024 season jersey');
  assert.equal(lane.scrubQuery('tv 2024 120hz').text, 'tv 2024 120hz');
});

test('scrub: the 200-character cap is applied AFTER the scrub', () => {
  const tail = 'tailword';
  const raw = `${PRIVATE.slice(0, 8).join(' ')} ${'y'.repeat(190)} ${tail}`;
  assert.ok(raw.length > 200 && raw.length <= lane.SCRUB_INPUT_MAX, String(raw.length));
  const out = lane.scrubQuery(raw).text;
  // Capping first would have sent the private runs and cut the product words; capping after keeps the words.
  assert.equal(out, `${'y'.repeat(190)} ${tail}`);
  assert.equal(lane.scrubQuery(`serum ${'z'.repeat(300)}`).text.length, 200);
});

test('scrub: the input is bounded at 500 characters at a token boundary first; a number cut by the bound goes whole', () => {
  const pad = `${'serum '.repeat(82)}xx`; // 494 characters
  const out = lane.scrubQuery(`${pad} 415-555-0100 and more words`);
  assert.equal(/\d/.test(out.text), false, 'no half of the number survives the bound');
  assert.ok(out.text.length <= 200);
  assert.equal(lane.SCRUB_INPUT_MAX, 500);
});

test('scrub: a 500-character worst case scrubs in well under 50 ms', () => {
  const worst = ['a'.repeat(500), 'a.'.repeat(250), 'a at '.repeat(100), 'a at b dot '.repeat(45), '1 '.repeat(250), '1-'.repeat(250),
    'x@'.repeat(250), `${'jane'.repeat(8000)}@example.com`, '９'.repeat(500), '1a'.repeat(250)];
  for (const w of worst) {
    const t0 = process.hrtime.bigint();
    lane.scrubQuery(w);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 50, `${w.slice(0, 12)}...: ${ms} ms`);
  }
});

test('scrub: what reaches the transport (and its OUTBOUND body) is the scrubbed text; no sentinel in the body or the logs', async () => {
  const { createCatalogAttribution, TOKEN_ENDPOINT } = await import('../mcp-server/src/shopifyCatalogAttribution.js');
  const bodies = [];
  const fakeFetch = async (url, init = {}) => {
    if (String(url) === TOKEN_ENDPOINT) return new Response(JSON.stringify({ access_token: 'tkn-fixture' }), { status: 200 });
    bodies.push(String(init.body));
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { products: [] } } }), { status: 200 });
  };
  const client = createCatalogAttribution({
    env: { SHOPIFY_CATALOG_CLIENT_ID: 'id-fixture', SHOPIFY_CATALOG_CLIENT_SECRET: 'secret-fixture', SHOPIFY_CATALOG_DRAFT_PROFILE_URL: 'https://agent.example/p' },
    fetchImpl: fakeFetch,
  });
  // Three requests (each under the 500-character input bound), together carrying every private form.
  const chunks = [EMAILS, PHONES, DIGIT_RUNS];
  for (const chunk of chunks) {
    const c = clock();
    const logger = captureLogger();
    const seen = [];
    const l = createShopifyGlobalCatalogLane({
      env: SHADOW, now: c.now, random: () => 0, startJitter: () => 0, logger,
      search: (args, opts) => { seen.push(args.query); return client.searchCatalog(args, opts); },
    });
    const raw = `a gentle hydrating serum, reach me ${chunk.join(' or ')} thanks`;
    assert.ok(raw.length <= lane.SCRUB_INPUT_MAX, String(raw.length));
    bodies.length = 0;
    const fields = await l.observe(searchRequest({ query: raw })).done;
    assert.equal(fields.reason, 'ok');
    assert.equal(fields.query_mode, 'scrub');
    assert.ok(fields.query_redactions >= 1);
    assert.equal(bodies.length, 1);
    const sent = JSON.parse(bodies[0]).params.arguments.catalog.query;
    assert.equal(sent, seen[0]);
    assert.match(sent, /^a gentle hydrating serum, reach me/);
    assert.match(sent, /thanks$/);
    for (const s of [...chunk, ...PRIVATE_FRAGMENTS]) {
      assert.equal(bodies[0].includes(s), false, `outbound body carries ${s}`);
      assert.equal(JSON.stringify(logger.lines).includes(s), false, `log carries ${s}`);
    }
  }
});

test('query setting: scrub when unset or invalid (`raw` included: there is no raw mode); none sends nothing', async () => {
  assert.equal(lane.readQueryMode({}), 'scrub');
  for (const v of ['scrub', 'SCRUB', 'raw', ' Raw ', 'RAW', 'on', 'off', 'redact', '']) {
    assert.equal(lane.readQueryMode({ SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: v }), 'scrub', v);
  }
  assert.equal(lane.readQueryMode({ SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: 'none' }), 'none');
  assert.equal(lane.readQueryMode({ SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: ' NONE ' }), 'none');
  assert.equal('RAW' in lane.QUERY_MODES, false);
  assert.deepEqual(Object.values(lane.QUERY_MODES).sort(), ['none', 'scrub']);
  const raw = `serum ${PHONES[1]}`;
  const run = async (mode) => {
    const c = clock();
    const { l, calls } = buildLane({ c, env: { ...SHADOW, ...(mode ? { SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: mode } : {}) }, search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
    const out = l.observe(searchRequest({ query: raw }));
    if (out.done) await out.done;
    return { out, calls, l };
  };
  assert.equal((await run(undefined)).calls[0].args.query, 'serum');
  assert.equal((await run('raw')).calls[0].args.query, 'serum', 'raw now means scrub');
  assert.equal((await run('garbage')).calls[0].args.query, 'serum');
  const none = await run('none');
  assert.equal(none.out.reason, 'query_withheld');
  assert.equal(none.calls.length, 0);
  assert.equal(none.l.laneOutcomes()['refused:query_withheld'], 1);
  // Scrubbing that leaves fewer than two letters or digits sends nothing.
  const c = clock();
  const { l, calls } = buildLane({ c, search: async () => ({ sent: true, status: 200, body: catalogBody([]) }) });
  assert.equal(l.observe(searchRequest({ query: `${EMAIL} ${PHONES[0]} !` })).reason, 'query_scrubbed_empty');
  assert.equal(calls.length, 0);
  assert.equal(l.laneOutcomes()['refused:query_scrubbed_empty'], 1);
  // Nothing in the lane source can send the text unscrubbed.
  const src = fs.readFileSync(path.join(ROOT, 'src/services/shopifyGlobalCatalogLane.js'), 'utf8');
  assert.equal(/RAW\s*:/.test(src), false);
  assert.match(src, /const prepared = prepareShopifyQuery\(rawQuery\);/);
});
