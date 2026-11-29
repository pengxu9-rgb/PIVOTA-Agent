'use strict';

// THE GET_OFFERS LIVE LANE, SHADOW ONLY (LIVE_LANE_SERVE; src/services/liveLane/getOffersLiveLane.js).
//
// What is pinned here, with injected fakes only (every host is `.invalid`; no transport is real):
//   - the switch: off by default, `shadow` the only on-word, anything else off with ONE warning;
//   - the query: brand + title core + variant words, scrubbed by the catalog lane's own scrub before the transport;
//   - ONE bucket: the live lane searches through the catalog lane instance the search shadow uses, so a call by
//     either takes the other's token, and a 429 on either opens the other's breaker;
//   - the store cap (LIVE_LANE_MAX_STORES, default 3), the candidate cap (8) and the served-host dedupe;
//   - the judge deadline: 5000 ms from the call's start, less 300 ms; skipped under 200 ms;
//   - the judge client: path, auth, body; 404 judge_off, timeout, network error, 5xx, unparseable are reasons;
//   - the log line: one record, counts and codes; no query, title, URL, host or price.

const test = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../src/services/shopifyGlobalCatalogLane');
const liveLane = require('../src/services/liveLane/getOffersLiveLane');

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
  });
  return { lane, logger, judge };
}

const input = (c, extra = {}) => ({ anchor: anchor(), market: 'US', servedOffers: servedOffers(), startedAtMs: c.now(), requestId: 'req-1', ...extra });

// --- the switch ------------------------------------------------------------------------------------------------

test('switch: off by default; `shadow` (trimmed, any case) is the only on-word; `on` and others are off with ONE warning', () => {
  resetModeWarningsForTest();
  assert.equal(readMode({}), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: 'off' }), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: ' Shadow ' }), 'shadow');
  const warnings = [];
  const warn = (f, m) => warnings.push({ f, m });
  for (let i = 0; i < 3; i += 1) assert.equal(readMode({ LIVE_LANE_SERVE: 'on' }, { warn }), 'off');
  assert.equal(readMode({ LIVE_LANE_SERVE: 'serve' }, { warn }), 'off');
  assert.equal(warnings.length, 2, 'one warning per distinct value');
  assert.equal(warnings[0].f.event, 'get_offers_live_lane_mode_refused');
  assert.match(warnings[0].m, /LIVE_LANE_SERVE=on is not a mode/);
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

test('budget: the live search is handed at most the catalog lane\'s 1500 ms; less when the 5 s call budget is nearly spent', async () => {
  const c = clock();
  const { l, calls } = buildCatalog({ c });
  const { lane } = buildLive({ c, catalogLane: l });
  await lane.run(input(c));
  assert.equal(calls[0].opts.budgetMs, 1500);
  c.advance(8000);
  await lane.run(input(c, { startedAtMs: c.now() - 4000 })); // 1000 left, 300 kept for the judge margin
  assert.equal(calls[1].opts.budgetMs, 700);
  c.advance(8000);
  const f = await lane.run(input(c, { startedAtMs: c.now() - 4600 })); // 400 left -> 100 for the search: skipped
  assert.equal(f.skip_reason, 'budget_spent');
  assert.equal(calls.length, 2);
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

test('judge deadline: 5000 ms from the call start, less the search time and a 300 ms margin; skipped under 200 ms', async () => {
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
  assert.equal(a.judge.calls[0].body.deadline_ms, 3200);
  assert.equal(a.judge.calls[0].opts.deadlineMs, 3200);
  const edge = await run(5000 - searchMs - 300 - 200); // exactly 200 left
  assert.equal(edge.judge.calls.length, 1);
  assert.equal(edge.judge.calls[0].body.deadline_ms, 200);
  const under = await run(5000 - searchMs - 300 - 199); // 199 left
  assert.equal(under.judge.calls.length, 0);
  assert.equal(under.f.judge_reason, 'judge_skipped_deadline');
  assert.equal(under.f.judge_deadline_ms, 199);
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
    const lane = createGetOffersLiveLane({ catalogLane: l, judge, env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now, logger: captureLogger(), schedule: (fn) => fn() });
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
const ENV = { LIVE_LANE_JUDGE_BASE_URL: 'https://backend-zq93.invalid/' };
const AUTH = () => ({ 'X-API-Key': 'k-fixture', Authorization: 'Bearer k-fixture' });

test('judge client: POST to {base}/internal/identity/v1/judge with the service-caller headers and the body', async () => {
  const fetchImpl = fakeFetch(() => json(200, { judge_version: 'v1', results: [] }));
  const client = createLiveLaneJudgeClient({ fetchImpl, authHeaders: AUTH, env: ENV });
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

test('judge client: no base URL, an http or credentialed URL, or no service key: nothing is sent', async () => {
  for (const env of [{}, { LIVE_LANE_JUDGE_BASE_URL: 'http://backend-zq93.invalid' }, { LIVE_LANE_JUDGE_BASE_URL: 'https://u:p@backend-zq93.invalid' },
    { LIVE_LANE_JUDGE_BASE_URL: 'https://backend-zq93.invalid/?x=1' }, { LIVE_LANE_JUDGE_BASE_URL: 'not a url' }]) {
    const fetchImpl = fakeFetch(() => json(200, { results: [] }));
    const client = createLiveLaneJudgeClient({ fetchImpl, authHeaders: AUTH, env });
    assert.equal(client.configured(), false);
    assert.equal((await client.judge({}, { deadlineMs: 100 })).reason, 'judge_not_configured');
    assert.equal(fetchImpl.calls.length, 0);
  }
  const fetchImpl = fakeFetch(() => json(200, { results: [] }));
  const noKey = createLiveLaneJudgeClient({ fetchImpl, authHeaders: () => null, env: ENV });
  assert.equal((await noKey.judge({}, { deadlineMs: 100 })).reason, 'judge_auth_unavailable');
  assert.equal(fetchImpl.calls.length, 0);
});

// What the backend's error middleware hands back for every 4xx/5xx.
const wrapped = (code) => ({ status: 'error', error: { code: 'HTTP_ERROR', message: code }, detail: { error: code } });

test('judge client: the HTTP status decides (404 off, 503 misconfigured, 400/413 our bug); detail.error only as a fallback', async () => {
  const cases = [
    [() => json(404, wrapped('judge_off')), 'judge_off', 'judge_off'],
    [() => json(404, {}), 'judge_off', null],
    [() => json(503, wrapped('judge_misconfigured')), 'judge_misconfigured', 'judge_misconfigured'],
    [() => json(400, wrapped('invalid_request')), 'judge_bad_request', 'invalid_request'],
    [() => json(413, wrapped('too_large')), 'judge_bad_request', 'too_large'],
    [() => json(401, {}), 'judge_auth_refused', null],
    [() => json(500, wrapped('internal_error')), 'judge_http_5xx', 'internal_error'],
    [() => json(422, wrapped('judge_off')), 'judge_off', 'judge_off'],
    [() => json(422, wrapped(`${TITLE}`)), 'judge_http_4xx', 'other'],
    [() => json(201, { results: [] }), 'judge_http_4xx', null],
  ];
  for (const [respond, reason, code] of cases) {
    const client = createLiveLaneJudgeClient({ fetchImpl: fakeFetch(respond), authHeaders: AUTH, env: ENV });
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
  for (const t of ['veto:brand_mismatch', 'source_terms', 'deadline', 'text:dropped', 'image:different', 'text:error:TimeoutError']) {
    assert.equal(liveLane.safeReasonToken(t), t, t);
  }
  for (const t of ['serum', TITLE, 'https://x.invalid/p', 'veto:', 'veto:Has Space', 'a:error:', 'text:error:1x', 'x'.repeat(200), 42, null]) {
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
    const client = createLiveLaneJudgeClient({ fetchImpl: fakeFetch(respond), authHeaders: AUTH, env: ENV });
    assert.equal((await client.judge({}, { deadlineMs: 1000 })).reason, reason, reason);
  }
});

test('judge client: the deadline aborts the call and answers judge_timeout', async () => {
  let aborted = false;
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
  });
  const client = createLiveLaneJudgeClient({ fetchImpl, authHeaders: AUTH, env: ENV });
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
  const lane = createGetOffersLiveLane({ catalogLane: l, judge: fakeJudge(), env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now, logger: captureLogger() });
  const r = lane.observe(input(c));
  assert.deepEqual(Object.keys(r).sort(), ['done', 'reason']);
  assert.equal(calls.length, 0, 'nothing has started when observe returns');
  await flush();
  await r.done;
  assert.equal(calls.length, 1);
  // A broken catalog lane, a throwing getter, a throwing logger: observe still returns, run still resolves.
  for (const catalogLane of [() => { throw new Error('x'); }, { searchForLiveLane: () => { throw new Error('x'); } }, null]) {
    const broken = createGetOffersLiveLane({
      catalogLane, env: { LIVE_LANE_SERVE: 'shadow' }, now: c.now, schedule: (fn) => fn(),
      logger: { info: () => { throw new Error('log'); }, warn: () => { throw new Error('log'); } },
    });
    const out = broken.observe(input(c));
    assert.equal(out.reason, 'scheduled');
    const f = await out.done;
    assert.ok(f === null || typeof f === 'object');
  }
});

test('nothing stored: the live-lane modules import nothing that writes', () => {
  const fs = require('node:fs');
  for (const rel of ['getOffersLiveLane.js', 'getOffersAnchor.js', 'partnerDoorScope.js']) {
    const src = fs.readFileSync(require.resolve(`../src/services/liveLane/${rel}`), 'utf8');
    const specs = [...src.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.equal(/(^|[/:])(fs|db|pg|redis|ioredis|firestore|cache|priceCache|publicReadCache|stateStore|kvStore)(\.js|\.cjs)?$/i.test(spec), false, `${rel} imports ${spec}`);
    }
    assert.equal(/\b(writeFile|appendFile|createWriteStream|INSERT\s+INTO)/i.test(src), false, rel);
  }
});
