'use strict';

// THE GET_OFFERS LIVE LANE, SHADOW ONLY (LIVE_LANE_SERVE; src/services/liveLane/getOffersLiveLane.js).
//
// What is pinned here, with injected fakes only (every host is `.invalid`; no transport is real):
//   - the switch: off by default, `shadow` the only on-word, anything else off with ONE warning;
//   - the query: brand + title core + variant words, scrubbed by the catalog lane's own scrub before the transport;
//   - ONE bucket: the live lane searches through the catalog lane instance the search shadow uses, so a call by
//     either takes the other's token, and a 429 on either opens the other's breaker;
//   - the store cap (LIVE_LANE_MAX_STORES, default 3), the candidate cap (8) and the served-host dedupe;
//   - the judge deadline: 5000 ms from the call's start, less 300 ms; the backend is told 150 ms less; skipped
//     under 200 ms for the backend;
//   - the judge client: pinned to its backend origin (a foreign origin sends nothing and no key); path, auth, body;
//     the HTTP status decides each failure;
//   - LIVE_LANE_SAMPLE and quiet refusals: with both consumers at their default rates the search shadow keeps its
//     tokens; a refused search gets no line of its own, only a once-a-minute summary;
//   - the log line: one record, counts and codes; no query, title, URL, host or price.

const test = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../src/services/shopifyGlobalCatalogLane');
const liveLane = require('../src/services/liveLane/getOffersLiveLane');
const { anchorFromServedOffers } = require('../src/services/liveLane/getOffersAnchor');

// KEEP THE EVENT LOOP UP FOR THIS FILE (as tests/shopify_global_catalog_lane.node.test.cjs does). The lane schedules
// its run on an unref'd setImmediate and the judge client's deadline is an unref'd timer, on purpose, so they never
// hold a process open. A test whose only pending work is one of them has nothing keeping the loop alive, and Node
// 20's test runner, which CI uses, then ends the file and cancels every test after it. One ref'd interval stands in
// for the open socket a real call would hold.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
test.after(() => clearInterval(keepLoopAlive));

const {
  createGetOffersLiveLane,
  createLiveLaneJudgeClient,
  buildAnchorQuery,
  selectCandidates,
  readMode,
  maxStores,
  resetModeWarningsForTest,
  JUDGE_PATH,
} = liveLane;

// Sentinels: none may appear in a log line.
const TITLE = 'Zqbrand Hydra Serum Sentinelword';
const BRAND = 'Zqbrand';
const SERVED_HOST = 'served-zq93.invalid';
const ANCHOR_PRICE = 43.21;
const CAT_PRICE_MINOR = 9876;
const SENTINELS = ['zq93', 'Sentinelword', 'Zqbrand', 'Hydra', '43.21', '98.76', '9876', 'https://', 'Catalogword'];

const flush = () => new Promise((r) => setImmediate(r));
// The live sub-bucket's refill period at the defaults: 5/s x 0.2 / 20 instances = 0.05/s.
const LIVE_PERIOD_MS = 20_000;

function clock(start = 2_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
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

function anchor(extra = {}) {
  return {
    source: 'pivota_catalog',
    host: SERVED_HOST,
    url: `https://${SERVED_HOST}/products/hydra-serum`,
    title: TITLE,
    variant_title: '30 ml',
    brand: BRAND,
    price: ANCHOR_PRICE,
    currency: 'USD',
    image_url: 'https://img-zq93.invalid/a.jpg',
    gtin: null,
    product_id: 'sig_zq93',
    variant_id: '111',
    ...extra,
  };
}

const servedOffers = () => [{ merchant_id: 'm1', price: ANCHOR_PRICE, currency: 'USD', url: `https://${SERVED_HOST}/products/hydra-serum`,
  source: { title: TITLE, brand: BRAND } }];

/** A catalog product sold by `seller`, with `n` variants. */
function product(seller, n = 1, { storefront = seller, idBase = 1 } = {}) {
  return {
    id: `gid://shopify/Product/${seller}`,
    title: 'Catalogword Hydra Serum zq93',
    url: `https://${storefront}/products/hydra-serum`,
    vendor: 'Zqbrand',
    variants: Array.from({ length: n }, (_, i) => ({
      id: `gid://shopify/ProductVariant/${idBase + i}`,
      title: `Size ${i}`,
      price: { amount: CAT_PRICE_MINOR, currency: 'USD' },
      url: `https://${storefront}/products/hydra-serum?variant=${idBase + i}`,
      checkout_url: `https://${storefront}/cart/${idBase + i}:1`,
      seller: { domain: seller },
      availability: { available: true },
    })),
  };
}

const catalogBody = (products) => ({ jsonrpc: '2.0', id: 1, result: { structuredContent: { products } } });

/** One REAL catalog lane over a fake transport. */
function buildCatalog({ c, env = {}, products = [product('store-a-zq93.invalid', 2)], answer } = {}) {
  const calls = [];
  const logger = captureLogger();
  const l = catalog.createShopifyGlobalCatalogLane({
    startJitter: () => 0,
    env: { SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1', ...env },
    logger,
    now: c.now,
    random: () => 0,
    schedule: (fn) => fn(),
    search: async (args, opts) => {
      calls.push({ args, opts });
      if (answer) return answer(args, opts);
      return { sent: true, status: 200, body: catalogBody(products) };
    },
  });
  return { l, calls, logger };
}

function fakeJudge(respond) {
  const calls = [];
  return {
    calls,
    configured: () => true,
    judge: async (body, opts) => {
      calls.push({ body, opts });
      return respond ? respond(body, opts) : {
        reason: 'ok',
        http_status: 200,
        payload: {
          judge_version: 'v1', mode: 'live', deadline_hit: false,
          results: body.candidates.map((_, index) => ({ index, verdict: index === 0 ? 'confirmed' : 'not_shown', reasons: ['veto:brand_mismatch'] })),
        },
      };
    },
  };
}

function buildLive({ c, catalogLane, judge = fakeJudge(), env = {}, logger = captureLogger() } = {}) {
  const lane = createGetOffersLiveLane({
    catalogLane, judge, env: { LIVE_LANE_SERVE: 'shadow', ...env }, now: c.now, logger, schedule: (fn) => fn(), randomId: () => 'rid-random',
    random: () => 0, hasInvokeContext: () => true,
  });
  return { lane, logger, judge };
}

const input = (c, extra = {}) => ({ anchor: anchor(), market: 'US', servedOffers: servedOffers(), startedAtMs: c.now(), requestId: 'req-1', ...extra });

// --- the switch ------------------------------------------------------------------------------------------------

test('switch: off by default; `shadow` and `on` (trimmed, any case) are accepted; others are off with ONE warning', () => {
  resetModeWarningsForTest();
  assert.equal(readMode({}), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: 'off' }), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: ' Shadow ' }), 'shadow');
  assert.equal(readMode({ LIVE_LANE_SERVE: ' ON ' }), 'on');
  const warnings = [];
  const warn = (f, m) => warnings.push({ f, m });
  for (let i = 0; i < 3; i += 1) assert.equal(readMode({ LIVE_LANE_SERVE: 'enforce' }, { warn }), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: 'serve' }, { warn }), 'off');
  assert.equal(warnings.length, 2, 'one warning per distinct value');
  assert.equal(warnings[0].f.event, 'get_offers_live_lane_mode_refused');
  assert.match(warnings[0].m, /LIVE_LANE_SERVE=enforce is not a mode/);
});

test('store cap setting: an integer 1..8, default 3', () => {
  assert.equal(maxStores({}), 3);
  assert.equal(maxStores({ LIVE_LANE_MAX_STORES: '1' }), 1);
  assert.equal(maxStores({ LIVE_LANE_MAX_STORES: '8' }), 8);
  for (const bad of ['0', '9', '-1', '2.5', 'three', '']) assert.equal(maxStores({ LIVE_LANE_MAX_STORES: bad }), 3, bad);
});

// --- the query -------------------------------------------------------------------------------------------------

test('query: brand + title core + variant words; brackets, separators, a repeated brand and Default Title dropped', () => {
  assert.equal(buildAnchorQuery(anchor()), 'Zqbrand Hydra Serum Sentinelword 30 ml');
  assert.equal(buildAnchorQuery(anchor({ title: 'Zqbrand Hydra Serum (Limited Edition) - Free Gift | Shop', variant_title: 'Rose / 30 ml' })),
    'Zqbrand Hydra Serum Rose 30 ml');
  assert.equal(buildAnchorQuery(anchor({ variant_title: 'Default Title' })), 'Zqbrand Hydra Serum Sentinelword');
  assert.equal(buildAnchorQuery(anchor({ brand: null })), 'Zqbrand Hydra Serum Sentinelword 30 ml', 'no brand: the title alone');
  assert.equal(buildAnchorQuery(anchor({ variant_title: 'Hydra' })), 'Zqbrand Hydra Serum Sentinelword', 'a variant word already in the title');
  assert.equal(buildAnchorQuery(anchor({ title: null })), null);
  assert.equal(buildAnchorQuery(anchor({ title: '   ' })), null);
  assert.equal(buildAnchorQuery(null), null);
});

test('query: what reaches the transport is the catalog lane\'s scrubbed text (email, phone gone); none withholds it', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const { lane } = buildLive({ c, catalogLane: l });
  const dirty = anchor({ title: 'Zqbrand Hydra Serum call 415 555 2671 jane.doe@example.invalid', variant_title: null });
  const fields = await lane.run(input(c, { anchor: dirty }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.query, 'Zqbrand Hydra Serum call');
  assert.equal(calls[0].args.country, 'US');
  assert.equal(fields.query_redactions, 2);
  // The same scrub function, not a copy: what it gives is what was sent.
  assert.equal(catalog.scrubQuery(buildAnchorQuery(dirty)).text, calls[0].args.query);
  // The kill switch of the catalog lane holds here too.
  const c2 = clock();
  const b = buildCatalog({ c: c2, env: { SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: 'none' } });
  const f2 = await buildLive({ c: c2, catalogLane: b.l }).lane.run(input(c2));
  assert.equal(b.calls.length, 0);
  assert.equal(f2.search_reason, 'query_withheld');
  assert.equal(f2.outcome, 'search_not_sent');
});

test('query: no title is skipped by name, nothing searched', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const { lane, judge } = buildLive({ c, catalogLane: l });
  const f = await lane.run(input(c, { anchor: anchor({ title: null, brand: null }) }));
  assert.equal(f.skip_reason, 'anchor_no_title');
  const g = await lane.run(input(c, { anchor: null }));
  assert.equal(g.skip_reason, 'no_anchor');
  const h = await lane.run(input(c, { market: null }));
  assert.equal(h.skip_reason, 'no_market');
  assert.equal(calls.length, 0);
  assert.equal(judge.calls.length, 0);
});

// --- one bucket ------------------------------------------------------------------------------------------------

test('one bucket: the search shadow takes the token, the live lane is refused rate_cap without a send (and back)', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const { lane } = buildLive({ c, catalogLane: l });
  const shadow = l.observe({ tool: 'search_catalog', dialect: 'mcp', query: 'hydra serum', market: 'US', firstPage: true, normalValue: {} });
  assert.equal(shadow.reason, 'scheduled');
  await shadow.done;
  assert.equal(calls.length, 1);
  const f = await lane.run(input(c));
  assert.equal(f.search_reason, 'rate_cap');
  assert.equal(calls.length, 1, 'the live lane sent nothing: one bucket');
  // One refill period later (0.125/s: 8 s) the live lane gets the token, and the shadow is then refused.
  c.advance(8000);
  const g = await lane.run(input(c));
  assert.equal(g.search_reason, 'ok');
  assert.equal(calls.length, 2);
  assert.equal(l.observe({ tool: 'search_catalog', dialect: 'mcp', query: 'hydra serum', market: 'US', firstPage: true }).reason, 'rate_cap');
  assert.equal(l.laneOutcomes()['live:sent:ok'], 1);
  assert.equal(l.laneOutcomes()['refused:rate_cap'], 1);
});

test('one bucket: a 429 on a live-lane search opens the breaker the search shadow reads', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c, answer: () => ({ sent: true, status: 429, body: {} }) });
  const { lane } = buildLive({ c, catalogLane: l });
  const f = await lane.run(input(c));
  assert.equal(f.search_reason, 'rate_limited');
  assert.equal(f.search_http_status, 429);
  c.advance(8000);
  assert.equal(l.observe({ tool: 'search_catalog', dialect: 'mcp', query: 'hydra serum', market: 'US', firstPage: true }).reason, 'breaker_open');
  assert.equal(calls.length, 1);
});

test('one bucket: the live lane never builds a catalog lane of its own', () => {
  const src = require('node:fs').readFileSync(require.resolve('../src/services/liveLane/getOffersLiveLane.js'), 'utf8');
  assert.equal(/createShopifyGlobalCatalogLane/.test(src), false);
  assert.equal(/defaultGlobalCatalogLane/.test(src), false, 'the instance is injected by the wiring');
});

test('H8: the live search is handed the catalog lane\'s own 1500 ms, whole, however late the call; under 500 ms of the 5 s left it is not sent', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const { lane } = buildLive({ c, catalogLane: l });
  await lane.run(input(c));
  assert.equal(calls[0].opts.budgetMs, 1500);
  c.advance(LIVE_PERIOD_MS);
  await lane.run(input(c, { startedAtMs: c.now() - 4000 })); // 1000 left
  assert.equal(calls[1].opts.budgetMs, 1500);
  c.advance(LIVE_PERIOD_MS);
  await lane.run(input(c, { startedAtMs: c.now() - 4500 })); // 500 left: the last call that is searched
  assert.equal(calls[2].opts.budgetMs, 1500);
  c.advance(LIVE_PERIOD_MS);
  const f = await lane.run(input(c, { startedAtMs: c.now() - 4501 })); // 499 left: skipped
  assert.equal(f.skip_reason, 'budget_spent');
  assert.equal(calls.length, 3);
});

// --- candidates --------------------------------------------------------------------------------------------------

test('store cap: at most LIVE_LANE_MAX_STORES distinct sellers (default 3), the rest counted', async () => {
  const products = ['s1', 's2', 's3', 's4', 's5'].map((s, i) => product(`${s}-zq93.invalid`, 2, { idBase: i * 10 + 1 }));
  const c = clock();
  const { l } = buildCatalog({ c, products });
  const { lane, judge } = buildLive({ c, catalogLane: l });
  const f = await lane.run(input(c));
  assert.equal(f.seller_count, 5);
  assert.equal(f.new_seller_count, 5);
  assert.equal(f.stores_kept, 3);
  assert.equal(f.candidates_sent, 6);
  assert.equal(f.variants_dropped_store_cap, 4);
  assert.equal(new Set(judge.calls[0].body.candidates.map((x) => x.host)).size, 3);
  const c2 = clock();
  const b = buildCatalog({ c: c2, products });
  const one = await buildLive({ c: c2, catalogLane: b.l, env: { LIVE_LANE_MAX_STORES: '1' } }).lane.run(input(c2));
  assert.equal(one.stores_kept, 1);
  assert.equal(one.candidates_sent, 2);
  assert.equal(one.variants_dropped_store_cap, 8);
});

test('candidate cap: at most 8 candidates, the rest counted', async () => {
  const c = clock();
  const { l } = buildCatalog({ c, products: [product('one-zq93.invalid', 12)] });
  const { lane, judge } = buildLive({ c, catalogLane: l });
  const f = await lane.run(input(c));
  assert.equal(f.candidates_sent, 8);
  assert.equal(f.variants_dropped_candidate_cap, 4);
  assert.equal(judge.calls[0].body.candidates.length, 8);
});

test('dedupe: a seller the answer served is dropped, by any host it is named by (domain, storefront url)', async () => {
  // The catalog names the served store by its myshopify domain while its urls use the storefront the answer served.
  const products = [
    product('served-zq93.myshopify.invalid', 2, { storefront: SERVED_HOST, idBase: 1 }),
    product('fresh-zq93.invalid', 1, { idBase: 20 }),
  ];
  const c = clock();
  const { l } = buildCatalog({ c, products });
  const { lane, judge } = buildLive({ c, catalogLane: l });
  const f = await lane.run(input(c));
  assert.equal(f.variants_dropped_served, 2);
  assert.equal(f.seller_count, 2);
  assert.equal(f.new_seller_count, 1);
  assert.equal(f.candidates_sent, 1);
  assert.deepEqual(judge.calls[0].body.candidates.map((x) => x.host), ['fresh-zq93.invalid']);
  // Nothing new: no judge call.
  const c2 = clock();
  const b = buildCatalog({ c: c2, products: [products[0]] });
  const j2 = fakeJudge();
  const g = await buildLive({ c: c2, catalogLane: b.l, judge: j2 }).lane.run(input(c2));
  assert.equal(g.judge_reason, 'no_candidates');
  assert.equal(j2.calls.length, 0);
});

test('candidates: the judge contract\'s Listing shape, catalog source, nothing buyable', () => {
  const { listings } = selectCandidates([product('x-zq93.invalid', 1)], new Set());
  assert.deepEqual(Object.keys(listings[0]).sort(),
    ['brand', 'currency', 'gtin', 'host', 'image_url', 'price', 'product_id', 'source', 'title', 'url', 'variant_id', 'variant_title']);
  assert.equal(listings[0].source, 'shopify_global_catalog');
  assert.equal(listings[0].price, 98.76);
  assert.equal(listings[0].currency, 'USD');
  assert.equal(listings[0].brand, 'Zqbrand');
});

// --- the judge deadline -------------------------------------------------------------------------------------------

test('judge deadline: 5000 ms from the call start, less the search time and a 300 ms margin; the backend 150 ms less; skipped under 200 ms', async () => {
  const searchMs = 500;
  const run = async (sinceStartMs) => {
    const c = clock();
    const { l } = buildCatalog({ c, answer: () => { c.advance(searchMs); return { sent: true, status: 200, body: catalogBody([product('n-zq93.invalid', 1)]) }; } });
    const judge = fakeJudge();
    const f = await buildLive({ c, catalogLane: l, judge }).lane.run(input(c, { startedAtMs: c.now() - sinceStartMs }));
    return { f, judge };
  };
  const a = await run(1000);
  assert.equal(a.f.judge_deadline_ms, 5000 - 1000 - searchMs - 300);
  assert.equal(a.judge.calls[0].opts.deadlineMs, 3200, 'the client timer');
  assert.equal(a.judge.calls[0].body.deadline_ms, 3050, 'the backend stops 150 ms before the client gives up');
  assert.equal(a.f.backend_deadline_ms, 3050);
  const edge = await run(5000 - searchMs - 300 - 150 - 200); // exactly 200 left for the backend
  assert.equal(edge.judge.calls.length, 1);
  assert.equal(edge.judge.calls[0].body.deadline_ms, 200);
  assert.equal(edge.judge.calls[0].opts.deadlineMs, 350);
  const under = await run(5000 - searchMs - 300 - 150 - 199); // 199 left for the backend
  assert.equal(under.judge.calls.length, 0);
  assert.equal(under.f.judge_reason, 'judge_skipped_deadline');
  assert.equal(under.f.judge_deadline_ms, 349);
  assert.equal(under.f.backend_deadline_ms, 199);
  assert.equal(under.f.outcome, 'not_judged');
});

test('judge: the request body is the contract (request id, market, deadline, anchor, candidates)', async () => {
  const c = clock();
  const { l } = buildCatalog({ c });
  const { lane, judge } = buildLive({ c, catalogLane: l });
  const f = await lane.run(input(c));
  const body = judge.calls[0].body;
  assert.deepEqual(Object.keys(body).sort(), ['anchor', 'candidates', 'deadline_ms', 'market', 'request_id']);
  assert.equal(body.request_id, 'req-1');
  assert.equal(body.market, 'US');
  assert.equal(body.anchor.source, 'pivota_catalog');
  assert.equal(f.verdict_confirmed, 1);
  assert.equal(f.verdict_not_shown, 1);
  assert.deepEqual(f.verdict_reasons, { 'veto:brand_mismatch': 2 });
  assert.equal(f.outcome, 'judged');
});

test('judge: unconfigured, refused or failing judges are reasons on the line; a throwing judge never reaches the caller', async () => {
  for (const [judge, reason] of [
    [null, 'judge_not_configured'],
    [{ configured: () => false, judge: async () => assert.fail('not called') }, 'judge_not_configured'],
    [fakeJudge(() => ({ reason: 'judge_off', http_status: 404 })), 'judge_off'],
    [fakeJudge(() => ({ reason: 'judge_timeout' })), 'judge_timeout'],
    [fakeJudge(() => { throw new Error('boom'); }), 'judge_network'],
    [fakeJudge(() => Promise.reject(new Error('boom'))), 'judge_network'],
  ]) {
    const c = clock();
    const { l } = buildCatalog({ c });
    const lane = createGetOffersLiveLane({ catalogLane: l, judge, env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now, logger: captureLogger(), schedule: (fn) => fn(), random: () => 0 });
    const f = await lane.run(input(c));
    assert.equal(f.judge_reason, reason);
    assert.equal(f.verdict_confirmed, undefined);
  }
});

// --- the judge client ---------------------------------------------------------------------------------------------

function fakeFetch(respond) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return respond(url, init); };
  fn.calls = calls;
  return fn;
}
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const BASE = 'https://backend-zq93.invalid/';
const ORIGINS = () => ['https://backend-zq93.invalid'];
const AUTH = () => ({ 'X-API-Key': 'k-fixture', Authorization: 'Bearer k-fixture' });
const clientOf = (extra = {}) => createLiveLaneJudgeClient({ baseUrl: BASE, allowedOrigins: ORIGINS, authHeaders: AUTH, ...extra });

test('judge client: POST to {base}/internal/identity/v1/judge with the service-caller headers and the body', async () => {
  const fetchImpl = fakeFetch(() => json(200, { judge_version: 'v1', results: [] }));
  const client = clientOf({ fetchImpl });
  assert.equal(client.configured(), true);
  const out = await client.judge({ request_id: 'r', candidates: [] }, { deadlineMs: 1000 });
  assert.equal(out.reason, 'ok');
  assert.equal(fetchImpl.calls[0].url, `https://backend-zq93.invalid${JUDGE_PATH}`);
  assert.equal(fetchImpl.calls[0].init.method, 'POST');
  assert.equal(fetchImpl.calls[0].init.redirect, 'error');
  assert.equal(fetchImpl.calls[0].init.headers['X-API-Key'], 'k-fixture');
  assert.equal(fetchImpl.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { request_id: 'r', candidates: [] });
});

test('judge client: no base URL, a credentialed, query-bearing or unreadable one, or no service key: nothing is sent', async () => {
  for (const baseUrl of [undefined, '', 'https://u:p@backend-zq93.invalid', 'https://backend-zq93.invalid/?x=1', 'not a url',
    'ftp://backend-zq93.invalid', () => { throw new Error('x'); }]) {
    const fetchImpl = fakeFetch(() => json(200, { results: [] }));
    const client = clientOf({ fetchImpl, baseUrl });
    assert.equal(client.configured(), false);
    assert.equal((await client.judge({}, { deadlineMs: 100 })).reason, 'judge_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  }
  const fetchImpl = fakeFetch(() => json(200, { results: [] }));
  const noKey = clientOf({ fetchImpl, authHeaders: () => null });
  assert.equal((await noKey.judge({}, { deadlineMs: 100 })).reason, 'judge_auth_unavailable');
  assert.equal(fetchImpl.calls.length, 0);
});

test('judge client: the key goes to the pinned backend origin only; a foreign origin sends nothing and reads no key', async () => {
  for (const [baseUrl, allowedOrigins] of [
    ['https://elsewhere-zq93.invalid/', ORIGINS],
    ['https://backend-zq93.invalid.elsewhere.invalid/', ORIGINS],
    ['http://backend-zq93.invalid/', ORIGINS], // same host, another origin (scheme)
    ['https://backend-zq93.invalid:8443/', ORIGINS], // same host, another origin (port)
    [BASE, () => []],
    [BASE, undefined],
    [BASE, () => { throw new Error('x'); }],
  ]) {
    const fetchImpl = fakeFetch(() => json(200, { results: [] }));
    let keyReads = 0;
    const client = createLiveLaneJudgeClient({ baseUrl, allowedOrigins, fetchImpl, authHeaders: () => { keyReads += 1; return AUTH(); } });
    assert.equal(client.configured(), false, String(baseUrl));
    assert.equal((await client.judge({ request_id: 'r' }, { deadlineMs: 100 })).reason, 'judge_origin_refused', String(baseUrl));
    assert.equal(fetchImpl.calls.length, 0, 'nothing sent');
    assert.equal(keyReads, 0, 'the key is never read');
  }
  // The hop's target (or a plain-http local backend) is accepted when it is the allowed origin.
  const fetchImpl = fakeFetch(() => json(200, { results: [] }));
  const local = createLiveLaneJudgeClient({ baseUrl: 'http://127.0.0.1:8080', allowedOrigins: () => ['http://127.0.0.1:8080'], fetchImpl, authHeaders: AUTH });
  assert.equal((await local.judge({}, { deadlineMs: 100 })).reason, 'ok');
  assert.equal(fetchImpl.calls[0].url, `http://127.0.0.1:8080${JUDGE_PATH}`);
});

// What the backend's error middleware hands back for every 4xx/5xx.
const wrapped = (code) => ({ status: 'error', error: { code: 'HTTP_ERROR', message: code }, detail: { error: code } });

test('judge client: the HTTP status decides (404 off, 503 misconfigured, 400/413 our bug); detail.error only as a fallback', async () => {
  const cases = [
    [() => json(404, wrapped('judge_off')), 'judge_off', 'judge_off'],
    [() => json(404, {}), 'judge_off', null],
    [() => json(503, wrapped('judge_off')), 'judge_misconfigured', null],
    [() => json(400, wrapped('invalid_request')), 'judge_bad_request', 'invalid_request'],
    [() => json(413, wrapped('too_large')), 'judge_bad_request', 'too_large'],
    [() => json(401, {}), 'judge_auth_refused', null],
    [() => json(500, wrapped('judge_off')), 'judge_http_5xx', null], // a 5xx is never read for a code
    [() => json(502, wrapped('internal_error')), 'judge_http_5xx', null],
    [() => json(422, wrapped('judge_off')), 'judge_off', 'judge_off'],
    [() => json(422, wrapped(`${TITLE}`)), 'judge_http_4xx', 'other'],
    [() => json(201, { results: [] }), 'judge_http_other', null],
    [() => json(204, wrapped('judge_off')), 'judge_http_other', null],
    [() => json(302, wrapped('judge_off')), 'judge_http_other', null],
    [() => ({ json: async () => wrapped('judge_off') }), 'judge_http_other', null], // no status at all
  ];
  for (const [respond, reason, code] of cases) {
    const client = clientOf({ fetchImpl: fakeFetch(respond) });
    const out = await client.judge({}, { deadlineMs: 1000 });
    assert.equal(out.reason, reason, reason);
    assert.equal(out.error_code, code, `${reason} code`);
    assert.equal(out.payload, undefined, 'no verdicts on any non-200');
  }
});

test('judge: a 400/413 (our request refused) is said with one warning line, without the request', async () => {
  const c = clock();
  const { l } = buildCatalog({ c });
  const logger = captureLogger();
  const judge = fakeJudge(() => ({ reason: 'judge_bad_request', http_status: 413, error_code: 'too_large' }));
  const f = await buildLive({ c, catalogLane: l, judge, logger }).lane.run(input(c));
  assert.equal(f.judge_reason, 'judge_bad_request');
  assert.equal(f.judge_error_code, 'too_large');
  const warns = logger.lines.filter((x) => x.level === 'warn');
  assert.equal(warns.length, 1);
  assert.equal(warns[0].fields.event, 'get_offers_live_lane_judge_refused_request');
  const text = JSON.stringify(logger.lines);
  for (const s of SENTINELS) assert.equal(text.includes(s), false, s);
});

test('judge reasons: only the contract\'s token shapes are logged as they are', () => {
  for (const t of ['veto:brand_mismatch', 'source_terms', 'deadline', 'text:dropped', 'image:different', 'text:error:TimeoutError',
    'veto:conflict:refill', 'veto:conflict:market_us', 'partner_text_truncated', 'text:error:AgentHTTPError_403',
    'rules:gtin', 'rules:text', 'rules:unclear', 'floor:ungrounded', 'floor:would_drop']) {
    assert.equal(liveLane.safeReasonToken(t), t, t);
  }
  for (const t of ['serum', TITLE, 'https://x.invalid/p', 'veto:', 'veto:Has Space', 'a:error:', 'text:error:1x', 'x'.repeat(200), 42, null,
    'veto:conflict:', 'veto:conflict:Refill', 'veto:conflict:refill:x', 'veto:size:30ml', 'partner_text_truncated:x',
    'rules:', 'rules:other', 'rules:text:x', 'rules:Text', 'floor:', 'floor:other', 'floor:ungrounded:x', 'Floor:ungrounded',
    'floor:kept']) {
    assert.equal(liveLane.safeReasonToken(t), 'other', String(t));
  }
});

test('judge client: unparseable, network and hop refusals are reasons; never throws', async () => {
  const cases = [
    [() => json(200, { results: 'x' }), 'judge_unparseable'],
    [() => ({ status: 200, json: async () => { throw new SyntaxError('bad'); } }), 'judge_unparseable'],
    [() => { throw new Error('ECONNREFUSED'); }, 'judge_network'],
    [() => { const e = new Error('backend_iam_destination_refused'); e.code = 'backend_iam_destination_refused'; throw e; }, 'judge_auth_refused'],
  ];
  for (const [respond, reason] of cases) {
    const client = clientOf({ fetchImpl: fakeFetch(respond) });
    assert.equal((await client.judge({}, { deadlineMs: 1000 })).reason, reason, reason);
  }
});

test('judge client: the deadline aborts the call and answers judge_timeout', async () => {
  let aborted = false;
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
  });
  const client = clientOf({ fetchImpl });
  const t0 = Date.now();
  const out = await client.judge({}, { deadlineMs: 30 });
  assert.equal(out.reason, 'judge_timeout');
  assert.equal(aborted, true);
  assert.ok(Date.now() - t0 < 1000);
});

// --- the log line -------------------------------------------------------------------------------------------------

test('log: ONE get_offers_live_lane_shadow line with counts, verdicts and per-stage ms; no query, title, URL, host or price', async () => {
  const products = [product('store-a-zq93.invalid', 2, { idBase: 1 }), product('store-b-zq93.invalid', 1, { idBase: 9 })];
  const c = clock();
  const { l } = buildCatalog({ c, products, answer: () => { c.advance(120); return { sent: true, status: 200, body: catalogBody(products) }; } });
  // A judge that echoes catalog text back in its reasons: those are codes or `other`, never the text.
  const judge = fakeJudge((body) => ({
    reason: 'ok', http_status: 200,
    payload: { judge_version: 'v1', mode: 'live', results: body.candidates.map((x, index) => ({ index, verdict: 'likely', reasons: [x.title, x.url, 'text:different', 'text:error:TimeoutError', 'deadline'] })) },
  }));
  const logger = captureLogger();
  const { lane } = buildLive({ c, catalogLane: l, judge, logger });
  const r = lane.observe(input(c));
  await r.done;
  const mine = logger.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow');
  assert.equal(mine.length, 1);
  const f = mine[0].fields;
  assert.equal(f.request_id, 'req-1');
  assert.equal(f.market, 'US');
  assert.equal(f.result_count, 2);
  assert.equal(f.variant_count, 3);
  assert.equal(f.seller_count, 2);
  assert.equal(f.new_seller_count, 2);
  assert.equal(f.candidates_sent, 3);
  assert.equal(f.verdict_likely, 3);
  assert.deepEqual(f.verdict_reasons, { other: 6, 'text:different': 3, 'text:error:TimeoutError': 3, deadline: 3 });
  assert.equal(f.search_ms, 120);
  assert.equal(typeof f.judge_ms, 'number');
  assert.equal(typeof f.total_ms, 'number');
  for (const [k, v] of Object.entries(f)) {
    if (k === 'verdict_reasons') { for (const n of Object.values(v)) assert.equal(typeof n, 'number'); continue; }
    assert.ok(v === null || ['string', 'number', 'boolean'].includes(typeof v), k);
  }
  const text = JSON.stringify(logger.lines);
  for (const s of SENTINELS) assert.equal(text.includes(s), false, `the log carries ${s}`);
  assert.equal(/Size \d/.test(text), false, 'no variant title');
});

test('log: every failure path logs no query, title, URL, host or price either', async () => {
  const answers = [
    () => ({ sent: true, status: 500, body: {} }),
    () => ({ sent: true, status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: TITLE } } }),
    () => { throw new Error(`boom ${TITLE} https://${SERVED_HOST}`); },
    () => ({ timedOut: true }),
  ];
  for (const answer of answers) {
    const c = clock();
    const { l } = buildCatalog({ c, answer });
    const logger = captureLogger();
    await buildLive({ c, catalogLane: l, logger }).lane.run(input(c));
    const text = JSON.stringify(logger.lines);
    for (const s of SENTINELS) assert.equal(text.includes(s), false, `the log carries ${s}`);
  }
});

test('log: a request id that is not a plain id is not logged', async () => {
  const c = clock();
  const { l } = buildCatalog({ c });
  const f = await buildLive({ c, catalogLane: l }).lane.run(input(c, { requestId: `x ${TITLE}` }));
  assert.equal(f.request_id, null);
});

// --- never throws, never serves --------------------------------------------------------------------------------

test('observe: synchronous, schedules the run after the current tick, never throws; returns nothing from the catalog', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const lane = createGetOffersLiveLane({ catalogLane: l, judge: fakeJudge(), env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now, logger: captureLogger(), random: () => 0 });
  const r = lane.observe(input(c));
  assert.deepEqual(Object.keys(r).sort(), ['done', 'reason']);
  assert.equal(calls.length, 0, 'nothing has started when observe returns');
  await flush();
  await r.done;
  assert.equal(calls.length, 1);
  // A broken catalog lane, a throwing getter, a throwing logger: observe still returns, run still resolves.
  for (const catalogLane of [() => { throw new Error('x'); }, { searchForLiveLane: () => { throw new Error('x'); } }, null]) {
    const broken = createGetOffersLiveLane({
      catalogLane, env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now, schedule: (fn) => fn(), random: () => 0,
      logger: { info: () => { throw new Error('log'); }, warn: () => { throw new Error('log'); } },
    });
    const out = broken.observe(input(c));
    assert.equal(out.reason, 'scheduled');
    const f = await out.done;
    assert.ok(f === null || typeof f === 'object');
  }
});

// --- review round 1 ---------------------------------------------------------------------------------------------

test('labels: a judge version or mode is logged only as a plain version label; a host, a URL or a title is null', async () => {
  for (const ok of ['v1', 'judge-v2', 'p2.1.3', 'hydrogen', 'live', 'shadow_mode']) assert.equal(liveLane.safeLabel(ok), ok, ok);
  for (const bad of ['shop.example.com', 'shop-zq93.invalid', 'https://x.invalid/p', TITLE, 'V1', 'v1 beta', 'a..b', 'v1.x', '', 'x'.repeat(65), 7, null]) {
    assert.equal(liveLane.safeLabel(bad), null, String(bad));
  }
  const hostile = [
    { judge_version: 'shop-zq93.example.com', mode: `https://${SERVED_HOST}/products/hydra-serum` },
    { judge_version: `https://${SERVED_HOST}/p`, mode: TITLE },
    { judge_version: TITLE, mode: 'store-a-zq93.invalid' },
  ];
  for (const h of hostile) {
    const c = clock();
    const { l } = buildCatalog({ c });
    const logger = captureLogger();
    const judge = fakeJudge((body) => ({ reason: 'ok', http_status: 200,
      payload: { ...h, results: body.candidates.map((_, index) => ({ index, verdict: 'likely', reasons: ['deadline'] })) } }));
    const f = await buildLive({ c, catalogLane: l, judge, logger }).lane.run(input(c));
    assert.equal(f.outcome, 'judged');
    assert.equal(f.judge_version, null);
    assert.equal(f.judge_mode, null);
    const text = JSON.stringify(logger.lines);
    for (const s of SENTINELS) assert.equal(text.includes(s), false, `the log carries ${s}`);
  }
});

test('verdicts: a duplicate, out-of-range or malformed result index never inflates the counts', async () => {
  const c = clock();
  const { l } = buildCatalog({ c, products: [product('one-zq93.invalid', 2)] });
  const judge = fakeJudge(() => ({ reason: 'ok', http_status: 200, payload: { results: [
    { index: 0, verdict: 'confirmed', reasons: ['deadline'] },
    { index: 0, verdict: 'confirmed', reasons: ['deadline'] }, // duplicate
    { index: 0, verdict: 'likely' }, // duplicate, another verdict
    { index: 2, verdict: 'confirmed' }, // out of range (2 candidates)
    { index: 99, verdict: 'confirmed' },
    { index: -1, verdict: 'confirmed' },
    { index: '1', verdict: 'confirmed' },
    { index: 1.5, verdict: 'confirmed' },
    null,
  ] } }));
  const f = await buildLive({ c, catalogLane: l, judge }).lane.run(input(c));
  assert.equal(f.candidates_sent, 2);
  assert.equal(f.verdict_confirmed, 1);
  assert.equal(f.verdict_likely, 0);
  assert.equal(f.verdict_not_shown, 0);
  assert.equal(f.verdict_invalid, 8);
  assert.equal(f.verdict_missing, 1, 'candidate 1 got no valid verdict');
  assert.deepEqual(f.verdict_reasons, { deadline: 1 }, 'a duplicate\'s reasons are not counted');
  assert.ok(f.verdict_confirmed + f.verdict_likely + f.verdict_not_shown <= f.candidates_sent);
});

test('searchForLiveLane: a market that is not ISO-2 sends nothing; the budget is never above the lane\'s 1500 ms', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  for (const country of ['USA', 'U', '', null, 'en-US', 42]) {
    const out = await l.searchForLiveLane({ query: 'hydra serum', country, budgetMs: 1000 });
    assert.equal(out.reason, 'no_market', String(country));
    assert.equal(out.sent, false);
  }
  assert.equal(calls.length, 0);
  for (const [asked, given] of [[9000, 1500], [1500, 1500], [700, 700], [0, 1500], [-5, 1500], ['x', 1500], [undefined, 1500], [Infinity, 1500]]) {
    c.advance(LIVE_PERIOD_MS);
    const out = await l.searchForLiveLane({ query: 'hydra serum', country: 'us', budgetMs: asked });
    assert.equal(out.reason, 'ok', String(asked));
    assert.equal(calls[calls.length - 1].opts.budgetMs, given, String(asked));
    assert.equal(calls[calls.length - 1].args.country, 'US');
  }
});

test('anchor: an image that is not an https URL (http, javascript:, data:) is null', () => {
  for (const image of ['http://img-zq93.invalid/a.jpg', 'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:image/png;base64,AAAA', '//img.invalid/a.jpg', 'https://']) {
    const a = anchorFromServedOffers([{ price: 1, currency: 'USD', url: 'https://shop.invalid/p', source: { title: 't', image_url: image }, image_url: image }], {});
    assert.equal(a.image_url, null, image);
  }
  const ok = anchorFromServedOffers([{ price: 1, currency: 'USD', source: { title: 't', image_url: 'https://img.invalid/a.jpg' } }], {});
  assert.equal(ok.image_url, 'https://img.invalid/a.jpg');
});

test('invoke context: a door call outside an invoke auth context is synthetic (no lane); inside it, the door decides', () => {
  const door = { door: 'mcp', synthetic: false };
  const make = (hasInvokeContext) => createGetOffersLiveLane({ doorCall: () => door, hasInvokeContext, env: {} });
  assert.deepEqual(make(() => true).doorCall(), door);
  for (const h of [() => false, undefined, () => { throw new Error('x'); }, () => 'yes']) {
    assert.equal(make(h).doorCall().synthetic, true);
  }
  assert.equal(createGetOffersLiveLane({ doorCall: () => null, hasInvokeContext: () => true }).doorCall(), null);
  assert.equal(createGetOffersLiveLane({ doorCall: () => ({ door: 'mcp', synthetic: true }), hasInvokeContext: () => true }).doorCall().synthetic, true);
});

test('sampling: LIVE_LANE_SAMPLE is an integer 1..1000, default 20; one in N observed calls runs', async () => {
  assert.equal(liveLane.sampleOneIn({}), 20);
  assert.equal(liveLane.sampleOneIn({ LIVE_LANE_SAMPLE: '1' }), 1);
  assert.equal(liveLane.sampleOneIn({ LIVE_LANE_SAMPLE: '1000' }), 1000);
  for (const bad of ['0', '1001', '-1', '2.5', 'ten', '']) assert.equal(liveLane.sampleOneIn({ LIVE_LANE_SAMPLE: bad }), 20, bad);
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const draws = [0.049, 0.05, 0.5, 0.999, 0];
  const lane = createGetOffersLiveLane({ catalogLane: l, judge: fakeJudge(), env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now,
    logger: captureLogger(), schedule: (fn) => fn(), random: () => draws.shift() });
  const reasons = [];
  for (let i = 0; i < 5; i += 1) {
    const r = lane.observe(input(c));
    reasons.push(r.reason);
    if (r.done) await r.done;
    c.advance(8000);
  }
  assert.deepEqual(reasons, ['scheduled', 'not_sampled', 'not_sampled', 'not_sampled', 'scheduled']);
  assert.equal(calls.length, 2);
  assert.equal(lane.laneOutcomes()['skipped:not_sampled'], 3);
});

test('quiet refusals: a rate-capped or in-flight-capped search writes no line; one summary at most once a minute', async () => {
  const c = clock();
  const { l } = buildCatalog({ c });
  const logger = captureLogger();
  const { lane } = buildLive({ c, catalogLane: l, logger });
  await lane.run(input(c)); // takes the token: one full line
  const full = () => logger.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow');
  const summaries = () => logger.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow_refusals');
  assert.equal(full().length, 1);
  c.advance(1000);
  await lane.run(input(c)); // within the refill period: rate_cap
  assert.equal(full().length, 1, 'no line for the refusal');
  assert.equal(summaries().length, 1, 'the first refusal opens a summary');
  assert.equal(summaries()[0].fields.refused_rate_cap, 1);
  assert.equal(lane.laneOutcomes()['search_refused:rate_cap'], 1);
  // The timing, over a catalog lane that refuses every call: counted within the minute, one summary per minute.
  const c3 = clock();
  const log3 = captureLogger();
  const refusing = { searchForLiveLane: async () => ({ reason: 'rate_cap', sent: false }) };
  const live3 = buildLive({ c: c3, catalogLane: refusing, logger: log3 }).lane;
  const sums = () => log3.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow_refusals');
  await live3.run(input(c3));
  assert.equal(sums().length, 1);
  for (let i = 0; i < 59; i += 1) { c3.advance(1000); await live3.run(input(c3)); }
  assert.equal(sums().length, 1, 'nothing more within the minute');
  c3.advance(1000);
  await live3.run(input(c3));
  assert.equal(sums().length, 2, 'one summary a minute later');
  assert.equal(sums()[1].fields.refused_rate_cap, 60, 'everything counted since the last summary');
  assert.equal(sums()[1].fields.since_ms, 60_000);
  assert.equal(log3.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow').length, 0);
  assert.equal(live3.laneOutcomes()['search_refused:rate_cap'], 61);
  // A refusal that is not a bucket refusal (the breaker) still writes its line.
  const live4log = captureLogger();
  const live4 = buildLive({ c: c3, catalogLane: { searchForLiveLane: async () => ({ reason: 'breaker_open', sent: false }) }, logger: live4log }).lane;
  await live4.run(input(c3));
  assert.equal(live4log.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow').length, 1);
  // The in-flight cap is quiet too.
  const c2 = clock();
  let release;
  const b = buildCatalog({ c: c2, answer: () => new Promise((r) => { release = () => r({ sent: true, status: 200, body: catalogBody([]) }); }) });
  const log2 = captureLogger();
  const live2 = buildLive({ c: c2, catalogLane: b.l, logger: log2 }).lane;
  const first = live2.run(input(c2));
  await flush();
  const second = await live2.run(input(c2));
  assert.equal(second.search_reason, 'in_flight_cap');
  release();
  await first;
  assert.equal(log2.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow').length, 1, 'only the call that ran');
  assert.equal(log2.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow_refusals')[0].fields.refused_in_flight_cap, 1);
  const text = JSON.stringify([logger.lines, log2.lines]);
  for (const s of SENTINELS) assert.equal(text.includes(s), false, s);
});

/** A deterministic draw stream (mulberry32). */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One simulated hour through ONE catalog lane: a partner search every second (the search shadow, sampled 1 in 20 by
 * its own default) and `getOffersPerSecond` partner get_offers calls a second (the live lane), evenly spaced.
 */
async function simulateHour({ getOffersPerSecond = 0, liveSample, shadowSample } = {}) {
  const c = clock();
  const calls = [];
  const l = catalog.createShopifyGlobalCatalogLane({
    startJitter: () => 0, env: { SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', ...(shadowSample ? { SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: shadowSample } : {}) }, logger: captureLogger(), now: c.now, random: prng(1), schedule: (fn) => fn(),
    search: async (args) => { calls.push(args); return { sent: true, status: 200, body: catalogBody([]) }; },
  });
  const lane = createGetOffersLiveLane({
    catalogLane: l, judge: fakeJudge(), now: c.now, logger: captureLogger(), schedule: (fn) => fn(), random: prng(2),
    env: { LIVE_LANE_SERVE: 'shadow', ...(liveSample ? { LIVE_LANE_SAMPLE: liveSample } : {}) },
  });
  // The search lands at a random tick of each second (a fixed tick would line up with the 8 s refill and always win
  // it); the get_offers calls take the odd ticks.
  const ticks = Math.max(1, getOffersPerSecond) * 2;
  const where = prng(3);
  for (let sec = 0; sec < 3600; sec += 1) {
    const searchTick = Math.floor(where() * ticks);
    for (let k = 0; k < ticks; k += 1) {
      if (k === searchTick) {
        const shadow = l.observe({ tool: 'search_catalog', dialect: 'mcp', query: 'hydra serum', market: 'US', firstPage: true, normalValue: {} });
        if (shadow.done) await shadow.done;
      }
      if (getOffersPerSecond && k % 2 === 1) {
        const r = lane.observe(input(c));
        if (r.done) await r.done;
      }
      c.advance(1000 / ticks);
    }
  }
  const o = l.laneOutcomes();
  return { shadowSent: o['sent:ok'] || 0, liveSent: o['live:sent:ok'] || 0, total: calls.length };
}

test('shares: the live lane\'s 0.2 sub-share sits inside the lane\'s 0.5; the search shadow\'s floor is the other 0.3', () => {
  assert.equal(catalog.LIVE_LANE_SHARE_OF_CLIENT, 0.2);
  assert.ok(Math.abs(catalog.SEARCH_SHADOW_FLOOR_SHARE - 0.3) < 1e-12);
  assert.ok(catalog.LIVE_LANE_SHARE_OF_CLIENT < catalog.LANE_SHARE_OF_CLIENT);
  for (const n of ['1', '20', '100']) {
    const env = { SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES: n };
    assert.ok(catalog.liveLaneRateRps(env) * Number(n) <= catalog.CLIENT_WIDE_LIMIT_RPS * catalog.LIVE_LANE_SHARE_OF_CLIENT + 1e-12);
    assert.ok(catalog.liveLaneRateRps(env) < catalog.perInstanceRateRps(env));
  }
});

test('shares: under heavy get_offers volume (3/s and 10/s, sampled or not) the search shadow keeps its floor', async (t) => {
  const HOUR = 3600;
  const sharedCeiling = 1 + 0.125 * HOUR; // the lane's whole bucket: 5/s x 0.5 / 20
  const liveCeiling = 1 + 0.05 * HOUR; // the live sub-bucket: 5/s x 0.2 / 20
  const alone = await simulateHour();
  const runs = {
    alone,
    gps3: await simulateHour({ getOffersPerSecond: 3 }),
    gps10: await simulateHour({ getOffersPerSecond: 10 }),
    gps10_unsampled: await simulateHour({ getOffersPerSecond: 10, liveSample: '1' }),
  };
  t.diagnostic(JSON.stringify(runs));
  assert.ok(alone.shadowSent > 100, JSON.stringify(alone));
  for (const [name, r] of Object.entries(runs)) {
    assert.ok(r.total <= sharedCeiling, `${name}: the lane's bucket holds for both consumers: ${JSON.stringify(r)}`);
    assert.ok(r.liveSent <= liveCeiling, `${name}: the live lane never exceeds its sub-share: ${JSON.stringify(r)}`);
    // The floor: the search shadow keeps at least 60% of what it sends alone (its demand, 1 in 20 searches, is below
    // its 0.3 floor, so it should lose only the calls that collide with a live call in the same refill period).
    assert.ok(r.shadowSent >= 0.6 * alone.shadowSent, `${name}: the search shadow keeps its floor: ${JSON.stringify({ alone, r })}`);
  }
  assert.ok(runs.gps10_unsampled.liveSent > 0.8 * (liveCeiling - 1), 'unsampled, the live lane fills its sub-share and no more');
  // THE FLOOR ITSELF: with BOTH consumers unsampled (each asking every second), the search shadow still gets at least
  // its 0.3 share of the hour (5/s x 0.3 / 20 x 3600 = 270 calls), less one refill period of slack.
  const saturated = await simulateHour({ getOffersPerSecond: 10, liveSample: '1', shadowSample: '1' });
  t.diagnostic(JSON.stringify({ saturated }));
  assert.ok(saturated.total <= sharedCeiling, JSON.stringify(saturated));
  assert.ok(saturated.shadowSent >= 0.3 / 0.5 * (sharedCeiling - 1) - 2, `the shadow's 0.3 floor: ${JSON.stringify(saturated)}`);
  assert.ok(saturated.liveSent <= liveCeiling, JSON.stringify(saturated));
  assert.ok(saturated.liveSent > 0.5 * (liveCeiling - 1), `and the live lane still gets its share: ${JSON.stringify(saturated)}`);
});

// --- review round 2 ---------------------------------------------------------------------------------------------

const TIMEOUT = () => ({ timedOut: true });
const shadowSearch = (l) => l.observe({ tool: 'search_catalog', dialect: 'mcp', query: 'hydra serum', market: 'US', firstPage: true, normalValue: {} });

test('breaker: a live timeout on a SHORTENED budget never counts toward the shared breaker; on the full budget it does', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c, answer: TIMEOUT });
  for (let i = 0; i < 5; i += 1) {
    const out = await l.searchForLiveLane({ query: 'hydra serum', country: 'US', budgetMs: 200 });
    assert.equal(out.reason, 'timeout');
    c.advance(LIVE_PERIOD_MS);
  }
  assert.equal(calls.length, 5);
  assert.equal(l.stateForTest().consecutiveFailures, 0);
  assert.equal(l.stateForTest().halfOpen, false);
  assert.equal(l.laneOutcomes()['breaker:opened'], undefined);
  assert.equal(l.laneOutcomes()['live:timeout_not_counted'], 5);
  assert.equal(shadowSearch(l).reason, 'scheduled', 'the search shadow still runs');
  // The same timeouts on the FULL budget are failures like the shadow's own: three open the breaker.
  const c2 = clock();
  const b = buildCatalog({ c: c2, answer: TIMEOUT });
  for (let i = 0; i < 3; i += 1) {
    await b.l.searchForLiveLane({ query: 'hydra serum', country: 'US', budgetMs: 1500 });
    c2.advance(LIVE_PERIOD_MS);
  }
  assert.equal(b.l.laneOutcomes()['breaker:opened'], 1);
  assert.equal(shadowSearch(b.l).reason, 'breaker_open');
});

test('H8: live timeouts through the lane count for the breaker, late calls included: two leave it closed, the third opens it', async () => {
  const c = clock();
  const d = buildCatalog({ c, answer: TIMEOUT });
  const { lane } = buildLive({ c, catalogLane: d.l });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(d.l.laneOutcomes()['breaker:opened'], undefined, `closed before timeout ${i + 1}`);
    const f = await lane.run(input(c, { startedAtMs: c.now() - 4000 }));
    assert.equal(f.search_reason, 'timeout');
    assert.equal(d.calls[i].opts.budgetMs, 1500);
    c.advance(LIVE_PERIOD_MS);
  }
  assert.equal(d.l.laneOutcomes()['breaker:opened'], 1);
  assert.equal(d.l.laneOutcomes()['live:timeout_not_counted'], undefined);
  const refused = await lane.run(input(c));
  assert.equal(refused.search_reason, 'breaker_open');
  assert.equal(d.calls.length, 3, 'nothing is sent while it is open');
});

test('breaker: a live call is never the half-open probe; it is refused while half-open, and the shadow probes', async () => {
  const c = clock();
  let fail = true;
  const { l, calls } = buildCatalog({ c, answer: () => (fail ? { sent: true, status: 429, body: {} } : { sent: true, status: 200, body: catalogBody([]) }) });
  await shadowSearch(l).done; // a 429 opens the breaker at once
  assert.equal(l.laneOutcomes()['breaker:opened'], 1);
  c.advance(60_000 + 1); // past the window: half-open, no probe yet
  assert.equal(l.stateForTest().halfOpen, true);
  fail = false;
  const live = await l.searchForLiveLane({ query: 'hydra serum', country: 'US', budgetMs: 1500 });
  assert.equal(live.reason, 'breaker_half_open');
  assert.equal(calls.length, 1, 'the live call sent nothing');
  assert.equal(l.stateForTest().probing, false, 'and did not become the probe');
  assert.equal(l.stateForTest().liveTokens <= 1, true);
  const probe = shadowSearch(l);
  assert.equal(probe.reason, 'scheduled', 'the shadow takes the probe');
  await probe.done;
  assert.equal(l.stateForTest().halfOpen, false, 'the shadow probe closed it');
  c.advance(LIVE_PERIOD_MS);
  assert.equal((await l.searchForLiveLane({ query: 'hydra serum', country: 'US' })).reason, 'ok', 'then live calls go again');
});

test('breaker: a live answer that lands while half-open neither closes the breaker nor ends the shadow probe', async () => {
  const c = clock();
  let releaseLive;
  let releaseProbe;
  let phase = 'live';
  const { l } = buildCatalog({ c, answer: () => {
    if (phase === 'live') return new Promise((r) => { releaseLive = () => r({ sent: true, status: 200, body: catalogBody([]) }); });
    if (phase === 'probe') return new Promise((r) => { releaseProbe = () => r({ sent: true, status: 429, body: {} }); });
    return { sent: true, status: 429, body: {} };
  } });
  const pending = l.searchForLiveLane({ query: 'hydra serum', country: 'US' }); // in flight on its own slot
  await flush();
  phase = 'shadow';
  c.advance(8000);
  const opened = shadowSearch(l);
  assert.equal(opened.reason, 'scheduled', 'the live call in flight does not hold the shadow\'s slot');
  await opened.done; // 429: open
  c.advance(60_000 + 1); // half-open
  phase = 'probe';
  const probe = shadowSearch(l);
  assert.equal(probe.reason, 'scheduled');
  await flush();
  assert.equal(l.stateForTest().probing, true, 'the shadow is the probe');
  releaseLive(); // the live answer lands while the probe is out
  await pending;
  assert.equal(l.stateForTest().probing, true, 'the live answer did not end the probe');
  assert.equal(l.stateForTest().halfOpen, true, 'nor close the breaker');
  releaseProbe(); // the probe fails
  await probe.done;
  assert.equal(l.stateForTest().halfOpen, true);
  assert.equal(l.stateForTest().probing, false);
  assert.ok(l.stateForTest().breakerOpenUntilMs > c.now(), 'the failed probe reopened it');
});

test('kill switch: SHOPIFY_GLOBAL_CATALOG_LANE off refuses every live search, nothing sent', async () => {
  for (const mode of ['', 'off', 'on', 'enforce']) {
    const c = clock();
    const { l, calls } = buildCatalog({ c, env: { SHOPIFY_GLOBAL_CATALOG_LANE: mode } });
    const out = await l.searchForLiveLane({ query: 'hydra serum', country: 'US' });
    assert.equal(out.reason, 'catalog_lane_off', mode);
    const f = await buildLive({ c, catalogLane: l }).lane.run(input(c));
    assert.equal(f.search_reason, 'catalog_lane_off', mode);
    assert.equal(calls.length, 0, mode);
  }
});

test('caps: an oversized catalog answer yields bounded candidate fields and a small judge body', async () => {
  const huge = 'Hugeword '.repeat(20_000); // 180 kB
  const hugeUrl = `https://store-a-zq93.invalid/${'p'.repeat(50_000)}`;
  // Over our 1900 but under catalogVariantToOffer's own 4096: only the Listing cap stops it.
  const longUrl = `https://store-a-zq93.invalid/${'p'.repeat(3000)}`;
  const p = product('store-a-zq93.invalid', 8);
  p.title = huge;
  p.vendor = huge;
  p.images = [{ url: hugeUrl }];
  for (const v of p.variants) { v.title = huge; v.barcode = '9'.repeat(50_000); v.url = longUrl; v.id = `${v.id}`; }
  const c = clock();
  const { l } = buildCatalog({ c, products: [p] });
  const { lane, judge } = buildLive({ c, catalogLane: l });
  const f = await lane.run(input(c, { anchor: anchor({ title: `Zqbrand ${huge}`, image_url: hugeUrl, url: hugeUrl }) }));
  assert.equal(f.candidates_sent, 8);
  const body = judge.calls[0].body;
  const strings = [];
  const walk = (x) => { if (typeof x === 'string') strings.push(x); else if (x && typeof x === 'object') Object.values(x).forEach(walk); };
  for (const cand of body.candidates) walk(cand);
  walk(body.anchor);
  for (const str of strings) assert.ok(str.length <= 1900, `a ${str.length}-character string`);
  for (const cand of body.candidates) {
    assert.ok(cand.title.length <= 300 && cand.variant_title.length <= 300 && cand.brand.length <= 300);
    assert.equal(cand.url, null, 'an oversized URL is null, never clipped');
    assert.equal(cand.image_url, null);
    assert.equal(cand.gtin, null);
  }
  assert.ok(body.anchor.title.length <= 300);
  assert.equal(body.anchor.url, null);
  assert.equal(body.anchor.image_url, null);
  assert.ok(JSON.stringify(body).length < 64 * 1024, `${JSON.stringify(body).length} bytes`);
  // The anchor side of the body is bounded the same way.
  const a = anchorFromServedOffers([{ price: 1, currency: 'USD', url: hugeUrl, source: { title: huge, brand: huge, image_url: hugeUrl, variant_id: '1'.repeat(1000) } }], {});
  assert.ok(a.title.length <= 300 && a.brand.length <= 300);
  assert.equal(a.url, null);
  assert.equal(a.image_url, null);
  assert.equal(a.variant_id, null);
});

test('one door call: a retried get_offers is sampled once and runs the lane at most once; an empty first call keeps the run', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  let draws = 0;
  const lane = createGetOffersLiveLane({ catalogLane: l, judge: fakeJudge(), env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now,
    logger: captureLogger(), schedule: (fn) => fn(), random: () => { draws += 1; return 0; } });
  // One door call: the first get_offers answered nothing (no anchor), the retry under the signature has one.
  const memo = new Map();
  assert.equal(lane.observe(input(c, { anchor: null, memo })).reason, 'no_anchor');
  const second = lane.observe(input(c, { memo }));
  assert.equal(second.reason, 'scheduled');
  await second.done;
  assert.equal(lane.observe(input(c, { memo })).reason, 'already_ran');
  assert.equal(draws, 1, 'one draw for the door call');
  assert.equal(calls.length, 1, 'one search for the door call');
  // A door call the draw did not sample stays unsampled on its retry (no second draw).
  const lane2 = createGetOffersLiveLane({ catalogLane: l, env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now, logger: captureLogger(),
    schedule: (fn) => fn(), random: () => { draws += 1; return 0.99; } });
  const memo2 = new Map();
  draws = 0;
  assert.equal(lane2.observe(input(c, { memo: memo2 })).reason, 'not_sampled');
  assert.equal(lane2.observe(input(c, { memo: memo2 })).reason, 'not_sampled');
  assert.equal(draws, 1);
});

test('outcome error: an exception inside the run is ONE `outcome: error` line, and done resolves to it', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const logger = captureLogger();
  const { lane } = buildLive({ c, catalogLane: l, logger });
  const hostile = { get title() { throw new Error(`boom ${TITLE}`); }, brand: BRAND };
  const r = lane.observe(input(c, { anchor: hostile }));
  const f = await r.done;
  assert.ok(f && typeof f === 'object', 'run caught it: done resolves to the line, not null');
  assert.equal(f.outcome, 'error');
  assert.equal(f.skip_reason, 'error');
  const lines = logger.lines.filter((x) => x.fields.event === 'get_offers_live_lane_shadow');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].fields.outcome, 'error');
  assert.equal(calls.length, 0);
  const text = JSON.stringify(logger.lines);
  for (const s of SENTINELS) assert.equal(text.includes(s), false, s);
  // A broken catalog lane getter is the same: an error line.
  const log2 = captureLogger();
  const broken = createGetOffersLiveLane({ catalogLane: () => { throw new Error('x'); }, env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now,
    schedule: (fn) => fn(), random: () => 0, logger: log2 });
  const g = await broken.observe(input(c)).done;
  assert.equal(g.outcome, 'error');
  assert.equal(log2.lines.filter((x) => x.fields.outcome === 'error').length, 1);
});

test('nothing stored: the live-lane modules import nothing that writes', () => {
  const fs = require('node:fs');
  for (const rel of ['getOffersLiveLane.js', 'getOffersAnchor.js', 'partnerDoorScope.js', 'getOffersLiveShadow.js', 'identityLaneClient.js',
    'liveListingRules.js', 'liveShadowReport.js']) {
    const src = fs.readFileSync(require.resolve(`../src/services/liveLane/${rel}`), 'utf8');
    const specs = [...src.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.equal(/(^|[/:])(fs|db|pg|redis|ioredis|firestore|cache|priceCache|publicReadCache|stateStore|kvStore)(\.js|\.cjs)?$/i.test(spec), false, `${rel} imports ${spec}`);
    }
    assert.equal(/\b(writeFile|appendFile|createWriteStream|INSERT\s+INTO)/i.test(src), false, rel);
  }
});
