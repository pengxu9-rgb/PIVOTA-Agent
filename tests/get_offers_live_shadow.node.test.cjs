'use strict';

// THE FIVE-STAGE SHADOW (src/services/liveLane/getOffersLiveShadow.js; LIVE_LANE_SERVE=shadow, LIVE_LANE_SHADOW_STAGES=full).
// What is pinned:
//   - any value of the stages setting but exactly `full` is P1's shadow, line included; `on` stays refused;
//   - REAL THROUGH REAL: the real catalog lane, door reader, UCP client, relay client, pointers, judge and admission
//     clients over a fake relay hop and a fake backend that answers only what the real backend was recorded answering;
//     the three bodies the gateway builds are bodies the real backend accepted;
//   - the catalog is discovery only: nothing of it but the link, the seller and the variant id is used;
//   - each refusal, one bad input at a time, as a count;
//   - the visit caps under a burst, the 429/403 stop, and nothing spent when a switch is missing;
//   - every stage is bounded whatever never settles, and the line carries no query, title, host, id, price or brand.
// Every host is invented. No socket is opened.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The stage timers and the relay client's are unref'd, on purpose: one ref'd interval stands in for an open socket.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepLoopAlive));
const BUDGET_TEST = { timeout: 15_000 };

const rejections = [];
process.on('unhandledRejection', (e) => rejections.push(e));
after(() => assert.deepEqual(rejections, [], 'no unhandled rejection anywhere in this file'));

const catalog = require('../src/services/shopifyGlobalCatalogLane');
const liveLane = require('../src/services/liveLane/getOffersLiveLane');
const shadow = require('../src/services/liveLane/getOffersLiveShadow');
const { passReport, percentile } = require('../src/services/liveLane/liveShadowReport');
const { readSellerDoorListing } = require('../src/services/liveLane/sellerDoorFacts');
const { createIdentityLaneClient } = require('../src/services/liveLane/identityLaneClient');
const { createSellerAdmissionClient } = require('../src/services/liveLane/sellerAdmissionClient');
const { createRelayFetch } = require('../src/services/doorRelay/relayFetch');
const { makeGetOffers } = require('../src/agentSignals/intelligenceReads');
const { runOnPartnerDoor, partnerDoorCall } = require('../src/services/liveLane/partnerDoorScope');

const { createGetOffersLiveLane, createLiveLaneJudgeClient, shadowStages } = liveLane;
const { createDoorGate, doorPerHostMin, doorPerMin, STOPPED_MS } = shadow;

// ── the recorded backend ───────────────────────────────────────────────────────────────────────────────────

const FIXTURES = path.join(__dirname, 'fixtures', 'liveLane');
// The sha256 of each fixture file. A regenerated fixture is a change of the backend's contract: update these on purpose.
const SHA256 = {
  'judge_requests.json': '0e8b73ac664915ee58b45e92062b2210bc5e26a422184c0e2bd6f251267b994d',
  'judge_answers.json': '74c4883b54f6e6628bc2cd97e95e7194540cd145652832305abdbcd24ff65856',
  'admission_requests.json': 'bc314ccd79473c5eb5aa5bd213bd4a387160c264aeaa674ba1fd84a676d304ff',
  'admission_answers.json': 'd6133c7573c7cf0d4f34327c32c34f265b9733398ee12085aa07d182f16f9e9d',
  'admission_mode_answers.json': 'adfa62e973074f096cf091bc764ebe9644621d3b8d6f62ed269174cd8140c6fc',
  'pointers_requests.json': 'd6fb3737efb674952634aacea5a3de6f82e52f4edf96742a3ebf50b7cc0dabb7',
  'pointers_answers.json': '573b22522ad98b817bb720ec29d144c7d087d5626314238a00fa5e43c9e65e0d',
};
const load = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const DOCS = Object.fromEntries(Object.keys(SHA256).map((n) => [n, load(n)]));
const caseOf = (doc, name) => { const c = DOCS[doc].cases.find((x) => x.name === name); assert.ok(c, `${doc}: ${name}`); return c; };

for (const [name, sha] of Object.entries(SHA256)) {
  test(`fixture ${name} is the recorded one, with its source commit`, () => {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(FIXTURES, name))).digest('hex'), sha);
    assert.match(DOCS[name].source.commit, /^[0-9a-f]{40}$/);
    assert.match(DOCS[name].cases_sha256, /^[0-9a-f]{64}$/);
  });
}

const JUDGED = 'both agents say same; one pair vetoed on its size';
const UNKNOWN_SELLER = 'report: nothing known of the seller';

/** A backend that answers recorded answers only: { pointersReady, pointers, judgeReady, judge, admission(body) }. */
function fakeBackend(over = {}) {
  const pick = {
    pointersReady: () => caseOf('pointers_answers.json', 'on, preflight'),
    pointers: () => caseOf('pointers_answers.json', 'on, nothing kept'),
    judgeReady: () => caseOf('judge_answers.json', 'the preflight in shadow'),
    // A partner line's anchor is answered from ITS recorded case: the real route took it (200).
    judge: (body) => caseOf('judge_answers.json', body.anchor && body.anchor.source === 'partner_input' ? PARTNER_JUDGED : JUDGED),
    admission: () => caseOf('admission_answers.json', UNKNOWN_SELLER),
    mode: () => caseOf('admission_mode_answers.json', 'mode report'),
    ...over,
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const at = new URL(url).pathname;
    if (init.method === 'GET') {
      assert.ok(at.endsWith('/internal/sellers/v1/mode'), at);
      calls.push({ kind: 'mode', body: null, headers: init.headers });
      const a = await pick.mode(null, init);
      const text = JSON.stringify(a.body);
      return { status: a.status, json: async () => JSON.parse(text), text: async () => text };
    }
    const body = JSON.parse(init.body);
    let kind = 'admission';
    if (at.endsWith('/lane-pointers')) kind = body.candidates.length ? 'pointers' : 'pointersReady';
    else if (at.endsWith('/judge')) kind = body.candidates ? 'judge' : 'judgeReady';
    else assert.ok(at.endsWith('/live-admission'), at);
    calls.push({ kind, body, headers: init.headers });
    const a = await pick[kind](body, init);
    const text = JSON.stringify(a.body);
    return { status: a.status, json: async () => JSON.parse(text), text: async () => text };
  };
  return { calls, fetchImpl, of: (kind) => calls.filter((c) => c.kind === kind).map((c) => c.body) };
}

// ── the catalog, the doors, the anchor ─────────────────────────────────────────────────────────────────────

const ALPHA = 'zq-alpha.invalid';
const BETA = 'zq-beta.invalid';
const BETA_PLATFORM = 'zq-beta.myshopify.com';
const SIG = `sig_${'ab'.repeat(16)}`;
const RELAY = 'https://door-relay.zq-example.invalid';
const START = 1_800_000_000_000; // 2027-01-15T08:00:00Z, the fixtures' read time
const ENV = Object.freeze({ LIVE_LANE_SERVE: 'shadow', LIVE_LANE_SHADOW_STAGES: 'full', MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY });
const vgid = (n) => `gid://shopify/ProductVariant/${n}`;

/** A catalog product. Its price, currency, stock, title and brand are all wrong on purpose: discovery only. */
function catalogProduct(link, seller, numbers, extra = {}) {
  return { id: 'gid://shopify/p/ZqUpid1', title: 'Catalogword Serum', vendor: 'Catalogbrand', url: `https://${link}/products/catalog`,
    variants: numbers.map((n) => ({ id: `${vgid(n)}?shcgid=zqcg&shclid=zqcl`, title: 'Catalogsize', price: { amount: 99999, currency: 'EUR' },
      availability: { available: false }, url: `https://${link}/products/catalog?variant=${n}&shclid=zqcl`,
      checkout_url: `https://${link}/cart/${n}:1`, seller: { domain: seller }, ...extra })) };
}
const PRODUCTS = () => [catalogProduct(ALPHA, ALPHA, ['1001', '1002']), catalogProduct(BETA, BETA_PLATFORM, ['2001'])];

/** One door product with one variant, as the judge fixtures name it. */
function doorProduct(host, productId, n, size, amount, extra = {}, productExtra = {}) {
  return { id: `gid://shopify/Product/${productId}`, title: `Zqbrand Hydra Serum ${size}`, vendor: 'Zqbrand',
    image_url: `https://${host}/cdn/shop/files/a.jpg?v=17&utm_source=x`, ...productExtra,
    variants: [{ id: vgid(n), title: size, price: { amount, currency: 'USD' }, availability: { available: true },
      url: `https://${host}/products/hydra-serum?variant=${n}&_gsid=zq#top`, ...extra }] };
}
const alphaListing = () => [doorProduct(ALPHA, '7001', '1001', '30 ml', 2400), doorProduct(ALPHA, '7001', '1002', '50 ml', 3900)];
const betaListing = () => [doorProduct(BETA, '7002', '2001', '30 ml', 2600)];

const profileOf = (endpoint) => ({ ucp: { version: '2026-04-08', services: { 'dev.ucp.shopping': [{ transport: 'mcp', endpoint }] } } });
const toolOf = (products) => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ products }) }] } });

/** The relay's answers per store host: { profile, lookup } each [status, body] or a function. */
function doorsOf(over = {}) {
  return {
    [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf(alphaListing())] },
    [BETA]: { profile: [200, profileOf(`https://${BETA_PLATFORM}/api/ucp/mcp`)] },
    [BETA_PLATFORM]: { lookup: [200, toolOf(betaListing())] },
    ...over,
  };
}

function fakeRelay(doors, onHop = () => {}) {
  const hops = [];
  const relay = createRelayFetch({
    relayUrl: RELAY,
    idTokenProvider: async () => 'id.token.value',
    hopFetch: async (url, init) => {
      const payload = JSON.parse(init.body);
      const target = new URL(payload.url);
      const hop = target.pathname === '/.well-known/ucp' ? 'profile' : 'lookup';
      const body = payload.body_b64 ? JSON.parse(Buffer.from(payload.body_b64, 'base64').toString('utf8')) : null;
      hops.push({ host: target.hostname, hop, tool: body ? body.params.name : null, args: body ? body.params.arguments : null, raw: init.body });
      onHop({ host: target.hostname, hop });
      const given = (doors[target.hostname] || {})[hop];
      const [status, answer] = typeof given === 'function' ? await given() : (given || [404, {}]);
      const text = JSON.stringify(answer);
      return { status: 200, text: async () => JSON.stringify({ status, headers: [['content-type', 'application/json']], body_b64: Buffer.from(text).toString('base64') }) };
    },
  });
  return { hops, relayFetchFromEnv: () => relay };
}

const ANCHOR = caseOf('judge_requests.json', 'one run (two stores)').request.anchor;
// The partner line of the RECORDED contract (judge_requests.json, from the real route): its brand is the doors' own (the
// door stage keeps only a listing of the anchor's brand); its title and variant are the partner's words, which no store
// may see. The gateway must send exactly that anchor.
const PARTNER_REQUEST = caseOf('judge_requests.json', 'a partner line (its three fields, no link)');
const { source: _partnerSource, ...PARTNER_FIELDS } = PARTNER_REQUEST.request.anchor;
const PARTNER_TEXT = Object.freeze(PARTNER_FIELDS);
const PARTNER_JUDGED = 'a partner line: its three fields, no link';
const PARTNER_WORDS = ['Zqpartnerline', 'Zqpartnershade'];

function clock(start = START) { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; }
function captureLogger() {
  const lines = [];
  return { lines, info: (fields, msg) => lines.push({ level: 'info', fields, msg }), warn: (fields, msg) => lines.push({ level: 'warn', fields, msg }) };
}

/** The whole lane, real but for the transports. `over` replaces any of its parts. */
function build({ c = clock(), env = ENV, products = PRODUCTS(), search, doors = doorsOf(), onHop, backend = fakeBackend(), gate, stage = {}, logger = captureLogger(), wrapJudge = (j) => j } = {}) {
  const searches = [];
  const catalogLane = catalog.createShopifyGlobalCatalogLane({
    startJitter: () => 0, env: { SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow' }, logger: captureLogger(), now: c.now, random: () => 0.99,
    search: async (args, opts) => {
      searches.push({ args, opts });
      if (search) return search(args, opts);
      return { sent: true, status: 200, body: { jsonrpc: '2.0', id: 1, result: { structuredContent: { products } } } };
    },
  });
  const base = 'https://backend.zq-example.invalid';
  const common = { baseUrl: base, allowedOrigins: () => [base], fetchImpl: backend.fetchImpl, authHeaders: () => ({ 'X-API-Key': 'k-fixture' }) };
  const relay = fakeRelay(doors, onHop);
  const doorGate = gate || createDoorGate({ env: () => env, now: c.now });
  const lane = createGetOffersLiveLane({
    catalogLane, env, now: c.now, logger, schedule: (fn) => fn(), random: () => 0, randomId: () => 'rid-random',
    hasInvokeContext: () => true, doorCall: partnerDoorCall,
    judge: wrapJudge(createLiveLaneJudgeClient(common)),
    stageClients: () => ({
      pointers: createIdentityLaneClient(common),
      admission: createSellerAdmissionClient({ ...common, timeoutMs: shadow.ADMISSION_CLIENT_MS }),
      readDoorListing: (request) => readSellerDoorListing(request, { env, now: c.now, relayFetchFromEnv: relay.relayFetchFromEnv }),
      doorGate,
      ...stage,
    }),
  });
  return { lane, catalogLane, c, backend, hops: relay.hops, searches, logger, doorGate };
}

const input = (c, extra = {}) => ({ anchor: { ...ANCHOR, url: `${ANCHOR.url}?utm_source=x#y` }, productKey: SIG, partnerAnchor: false, market: 'US',
  servedOffers: [{ url: ANCHOR.url }], startedAtMs: c.now(), requestId: 'req-1', ...extra });
async function run(options = {}, extra = {}) {
  const b = build(options);
  const fields = await b.lane.run(input(b.c, extra));
  return { ...b, fields };
}

// ── the switch ─────────────────────────────────────────────────────────────────────────────────────────────

for (const value of [undefined, '', 'FULL', 'Full', ' full', 'full ', 'on', '1', 'true', 'shadow', 'all', null, true]) {
  test(`stages: ${JSON.stringify(value)} is not full`, () => {
    assert.equal(shadowStages({ LIVE_LANE_SHADOW_STAGES: value }), '');
  });
}
test('stages: exactly `full` is full', () => { assert.equal(shadowStages({ LIVE_LANE_SHADOW_STAGES: 'full' }), 'full'); });

test('`on` is serve mode (accepted with the stages setting full or not); unknown words remain refused', () => {
  for (const stages of [undefined, 'full']) {
    liveLane.resetModeWarningsForTest();
    const warned = [];
    assert.equal(liveLane.readMode({ LIVE_LANE_SERVE: 'on', LIVE_LANE_SHADOW_STAGES: stages }, { warn: (f) => warned.push(f) }), 'on');
    assert.equal(warned.length, 0);
    assert.equal(liveLane.readMode({ LIVE_LANE_SERVE: 'enforce', LIVE_LANE_SHADOW_STAGES: stages }, { warn: (f) => warned.push(f) }), 'off');
    assert.equal(warned.length, 1);
    assert.equal(warned[0].event, 'get_offers_live_lane_mode_refused');
  }
});

const P1_FIELDS = ['event', 'request_id', 'market', 'mode', 'outcome', 'skip_reason', 'search_reason', 'search_http_status', 'search_error_code',
  'query_redactions', 'judge_reason', 'judge_http_status', 'judge_error_code', 'judge_deadline_ms', 'backend_deadline_ms', 'anchor_has_brand',
  'anchor_has_variant', 'served_host_count', 'candidates_sent', 'started_after_call_ms', 'search_ms', 'judge_ms', 'total_ms', 'result_count',
  'variant_count', 'seller_count', 'new_seller_count', 'variants_dropped_served', 'variants_dropped_unmapped', 'variants_dropped_no_seller',
  'variants_dropped_store_cap', 'variants_dropped_candidate_cap', 'stores_kept', 'verdict_confirmed', 'verdict_likely', 'verdict_not_shown',
  'verdict_invalid', 'verdict_missing', 'verdict_reasons', 'judge_version', 'judge_mode', 'judge_deadline_hit'];

for (const value of [undefined, '', 'Full', 'on', 'full ']) {
  test(`P1 unchanged with stages ${JSON.stringify(value)}: its line, its judge body, no store, no pointers, no admission, no client built`, async () => {
    let built = 0;
    const { LIVE_LANE_SHADOW_STAGES: _unset, ...env } = ENV;
    const b = build({ env: value === undefined ? env : { ...env, LIVE_LANE_SHADOW_STAGES: value } });
    const lane = createGetOffersLiveLane({ catalogLane: b.catalogLane, env: value === undefined ? env : { ...env, LIVE_LANE_SHADOW_STAGES: value },
      now: b.c.now, logger: b.logger, schedule: (fn) => fn(), random: () => 0,
      judge: createLiveLaneJudgeClient({ baseUrl: 'https://backend.zq-example.invalid', allowedOrigins: () => ['https://backend.zq-example.invalid'],
        fetchImpl: b.backend.fetchImpl, authHeaders: () => ({}) }),
      stageClients: () => { built += 1; return {}; } });
    const fields = await lane.run(input(b.c));
    assert.deepEqual(Object.keys(fields), P1_FIELDS);
    assert.equal(fields.event, 'get_offers_live_lane_shadow');
    assert.equal(fields.outcome, 'judged');
    assert.equal(b.logger.lines.length, 1);
    assert.equal(b.logger.lines[0].msg, 'get_offers live lane shadow');
    assert.deepEqual(b.backend.calls.map((x) => x.kind), ['judge']);
    assert.ok(b.backend.of('judge')[0].candidates.every((x) => x.source === 'shopify_global_catalog'), 'P1 judges the catalog\'s own candidates');
    assert.deepEqual(b.hops, []);
    assert.equal(built, 0);
  });
}

// ── real through real ──────────────────────────────────────────────────────────────────────────────────────

test('one run, all five stages, real through real: the bodies are ones the real backend accepted', async () => {
  const { fields, backend, hops, searches } = await run();
  assert.equal(fields.outcome, 'measured', JSON.stringify(fields));
  assert.deepEqual(backend.calls.map((x) => x.kind), ['pointersReady', 'judgeReady', 'pointers', 'judge', 'mode', 'admission', 'admission', 'admission']);

  const accepted = (doc, name) => { const x = caseOf(doc, name); assert.equal(x.status, 200, name); return x.request; };
  assert.deepEqual(backend.of('pointersReady')[0], accepted('pointers_requests.json', 'preflight: no candidate'));
  assert.deepEqual(backend.of('judgeReady')[0], {});
  assert.deepEqual(backend.of('pointers')[0], accepted('pointers_requests.json', 'the four keys of one run (two stores, one proven pair)'));
  assert.deepEqual(backend.of('judge')[0], accepted('judge_requests.json', 'one run (two stores)'));
  assert.deepEqual(backend.of('admission'), [
    accepted('admission_requests.json', 'store alpha (one key)'),
    accepted('admission_requests.json', 'store beta, the link\'s key'),
    accepted('admission_requests.json', 'store beta, the seller.domain\'s key'),
  ]);
  for (const call of backend.calls) assert.equal(call.headers['X-API-Key'], 'k-fixture');

  assert.deepEqual(hops.map((h) => [h.host, h.hop, h.tool]), [
    [ALPHA, 'profile', null], [ALPHA, 'lookup', 'lookup_catalog'], [BETA, 'profile', null], [BETA_PLATFORM, 'lookup', 'lookup_catalog']]);
  assert.deepEqual(hops[1].args.catalog, { ids: [vgid('1001'), vgid('1002')], context: { address_country: 'US' } });
  assert.deepEqual(hops[3].args.catalog, { ids: [vgid('2001')], context: { address_country: 'US' } });

  assert.equal(searches.length, 1);
  assert.equal(searches[0].opts.budgetMs, 1500);
  assert.equal(searches[0].args.country, 'US');

  assert.equal(fields.door_visits, 2);
  assert.equal(fields.door_requests, 4);
  assert.equal(fields.door_ok, 2);
  assert.deepEqual(fields.door_http, { profile_200: 2, lookup_200: 2 });
  assert.deepEqual(fields.door_pairs, { same: 1, proven: 1 });
  assert.equal(fields.candidates_found, 3);
  assert.equal(fields.candidates_accepted, 3);
  assert.deepEqual(fields.refused, {});
  assert.equal(fields.pointers_reason, 'ok');
  assert.equal(fields.pointers_mode, 'on');
  assert.equal(fields.pointers_calls, 1);
  assert.equal(fields.pointers_keys, 4);
  assert.equal(fields.judge_reason, 'ok');
  assert.equal(fields.judge_mode, 'shadow');
  assert.equal(fields.judge_sent, 3);
  assert.deepEqual([fields.verdict_confirmed, fields.verdict_likely, fields.verdict_not_shown, fields.verdict_invalid, fields.verdict_missing], [0, 2, 1, 0, 0]);
  assert.deepEqual(fields.verdict_reasons, { 'unknown:image': 2, 'veto:size': 1 });
  assert.equal(fields.admission_sellers, 2);
  assert.equal(fields.admission_calls, 3);
  assert.deepEqual(fields.admission_modes, { report: 3 });
  assert.deepEqual(fields.admission_reasons, { live_check_unreadable: 3 });
  assert.deepEqual(fields.admission_http, { 200: 3 });
  assert.equal(fields.admission_sellers_would_show, 0);
  assert.deepEqual(fields.catalog_product_id_shapes, { upid: 3 });
  assert.deepEqual(fields.catalog_variant_id_shapes, { gid_query: 3 });
  assert.deepEqual(fields.door_product_id_shapes, { gid: 3 });
});

test('the judge is sent what the recorded builder then sends the model vendor: eight members a side, no query but variant', async () => {
  const { backend } = await run();
  const sent = backend.of('judge')[0];
  const { vendor_sides: sides } = caseOf('judge_answers.json', 'what the model vendor is sent');
  assert.ok(sides.length >= 1);
  for (const pair of sides) {
    for (const side of [pair.a, pair.b]) {
      assert.deepEqual(Object.keys(side).sort(), ['brand', 'currency', 'host', 'image_url', 'price', 'title', 'url', 'variant_title']);
    }
    assert.ok(sent.candidates.some((x) => x.url === pair.b.url && x.host === pair.b.host));
    for (const u of [pair.a.url, pair.b.url, pair.a.image_url, pair.b.image_url]) {
      assert.deepEqual([...new URL(u).searchParams.keys()].filter((k) => k !== 'variant'), []);
      assert.equal(new URL(u).hash, '');
    }
  }
});

test('nothing of the catalog but the link, the seller and the variant ids goes anywhere', async () => {
  const { backend, hops } = await run();
  const sent = JSON.stringify([backend.calls.map((x) => x.body), hops.map((h) => [h.args, h.host])]);
  for (const word of ['Catalogword', 'Catalogbrand', 'Catalogsize', '99999', '999.99', 'EUR', 'ZqUpid1', 'shcgid', 'shclid', 'zqcl', '/products/catalog', '/cart/']) {
    assert.equal(sent.includes(word), false, word);
  }
});

test('a store is sent no brand, no query text and no search', async () => {
  const { hops } = await run();
  const sent = JSON.stringify(hops.map((h) => h.args));
  for (const word of ['Zqbrand', 'Hydra', 'Serum', 'query', '30 ml']) assert.equal(sent.includes(word), false, word);
  assert.ok(hops.every((h) => h.tool === null || h.tool === 'lookup_catalog'));
});

// ── the line ───────────────────────────────────────────────────────────────────────────────────────────────

const SENTINELS = ['zq-', 'Zqbrand', 'Hydra', 'Serum', '30 ml', 'https', 'shopify.com', 'Catalogword', 'ZqUpid', '24.', '2400', '7001', '1001', 'sig_', 'gid:', '.invalid'];

test('the line: first field and first words are brand_search_time: not_measured; counts, codes and times only', async () => {
  const c = clock();
  const b = build({ c, onHop: () => c.advance(7) });
  const r = b.lane.observe(input(c));
  assert.equal(r.reason, 'scheduled');
  const fields = await r.done;
  assert.equal(b.logger.lines.length, 1, 'one line per run');
  const [line] = b.logger.lines;
  assert.equal(line.fields, fields);
  assert.equal(Object.keys(line.fields)[0], 'brand_search_time');
  assert.equal(line.fields.brand_search_time, 'not_measured');
  assert.ok(line.msg.startsWith('brand_search_time: not_measured'), line.msg);
  assert.equal(line.fields.event, 'get_offers_live_lane_shadow_full');
  assert.equal(line.fields.door_ms, 28);
  assert.equal(line.fields.door_store_max_ms, 14);
  assert.equal(line.fields.would_add_ms, 28, 'the stages one after another, no credit');
  assert.equal(line.fields.door_done_from_call_ms, 28);
  for (const [k, v] of Object.entries(line.fields)) {
    const flat = v !== null && typeof v === 'object' ? Object.values(v) : [v];
    for (const x of flat) assert.ok(x === null || ['string', 'number', 'boolean'].includes(typeof x), k);
    if (v !== null && typeof v === 'object') for (const x of flat) assert.equal(typeof x, 'number', k);
  }
  const text = JSON.stringify(b.logger.lines);
  for (const s of SENTINELS) assert.equal(text.includes(s), false, s);
});

test('the line: a request id that is not a plain id is not in it', async () => {
  const { fields } = await run({}, { requestId: 'x Zqbrand' });
  assert.equal(fields.request_id, null);
});

test('the line: every key of a full run is a key the empty line has, or one of the candidate counts', async () => {
  const { fields } = await run();
  const known = new Set([...Object.keys(shadow.newFields({})), 'result_count', 'variant_count', 'seller_count', 'new_seller_count', 'variants_dropped_served',
    'variants_dropped_unmapped', 'variants_dropped_no_seller', 'variants_dropped_store_cap', 'variants_dropped_candidate_cap', 'stores_kept']);
  assert.deepEqual(Object.keys(fields).filter((k) => !known.has(k)), []);
});

test('the pass report: from log counts only; its first words; the number of stores visited and no host in it or in any line', async () => {
  const lines = [];
  for (let i = 0; i < 3; i += 1) {
    const c = clock();
    const b = build({ c, onHop: () => c.advance(i + 1) });
    await b.lane.run(input(c));
    lines.push(...b.logger.lines.map((x) => x.fields));
  }
  const text = passReport([...lines, { event: 'get_offers_live_lane_shadow', door_visits: 99 }]);
  assert.ok(text.startsWith('brand_search_time: not_measured\n'));
  assert.match(text, /^runs: 3$/m);
  assert.match(text, /^door_visits: 6$/m);
  assert.match(text, /^door_ms: n=3 p50=8 p95=12 max=12$/m);
  assert.match(text, /^door_store_max_ms: n=3 p50=4 p95=6 max=6$/m, 'the parallel reading beside the sum');
  assert.match(text, /^anchors: stored=3$/m);
  assert.match(text, /^admission_mode_read: report=3$/m);
  assert.match(text, /^outcomes: measured=3$/m);
  for (const s of SENTINELS.filter((x) => x !== 'Serum')) assert.equal(text.includes(s), false, s);
  assert.equal(passReport([]).includes('runs: 0'), true);
  assert.equal(passReport(null).startsWith('brand_search_time: not_measured'), true);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
});

// ── nothing spent ──────────────────────────────────────────────────────────────────────────────────────────

const { MERCHANT_DOOR_RELAY: _r, ...NO_RELAY } = ENV;
for (const [name, options, extra, reason] of [
  ['a partner line with no text', {}, { partnerAnchor: true, anchor: null, partnerText: null }, 'partner_no_text'],
  ['a partner line with no title', {}, { partnerAnchor: true, anchor: null, partnerText: { brand: 'Zqpartnerbrand' } }, 'partner_no_text'],
  ['a partner line with no brand', {}, { partnerAnchor: true, anchor: null, partnerText: { title: 'Zqpartnerline Glow' } }, 'anchor_no_brand'],
  ['no market', {}, { market: null }, 'no_market'],
  ['a market with no currency here', {}, { market: 'ZZ' }, 'no_market_currency'],
  ['no anchor', {}, { anchor: null }, 'no_anchor'],
  ['an anchor with no title', {}, { anchor: { ...ANCHOR, title: null } }, 'anchor_no_title'],
  ['an anchor with no link', {}, { anchor: { ...ANCHOR, url: null } }, 'anchor_no_link'],
  ['an anchor with no host', {}, { anchor: { ...ANCHOR, host: null } }, 'anchor_no_link'],
  ['an anchor with no brand', {}, { anchor: { ...ANCHOR, brand: null } }, 'anchor_no_brand'],
  ['an anchor with a brand too long', {}, { anchor: { ...ANCHOR, brand: 'x'.repeat(201) } }, 'anchor_no_brand'],
  ['no product key', {}, { productKey: null }, 'no_anchor_key'],
  ['a product named by another spelling of it (prod::)', {}, { productKey: 'prod::merch_zq::shopify::1' }, 'no_anchor_key'],
  ['an ext_ product id', {}, { productKey: 'ext_0123456789abcdef' }, 'no_anchor_key'],
  ['the relay off', { env: NO_RELAY }, {}, 'relay_off'],
  ['the relay on with no URL', { env: { ...ENV, MERCHANT_DOOR_RELAY_URL: '' } }, {}, 'relay_off'],
  ['the relay on with an http URL', { env: { ...ENV, MERCHANT_DOOR_RELAY_URL: 'http://x.invalid' } }, {}, 'relay_off'],
  ['no pointers client', { stage: { pointers: null } }, {}, 'pointers_not_configured'],
  ['a pointers client that is not configured', { stage: { pointers: { configured: () => false } } }, {}, 'pointers_not_configured'],
  ['a judge that is not configured', { stage: { judge: { configured: () => false } } }, {}, 'judge_not_configured'],
  ['no admission client', { stage: { admission: null } }, {}, 'admission_not_configured'],
  ['no catalog lane', { stage: { catalogLane: () => null } }, {}, 'no_catalog_lane'],
  ['the catalog lane off', { stage: { catalogLane: () => ({ searchForLiveLane: async () => ({}), liveSearchRefusal: () => 'catalog_lane_off' }) } }, {}, 'search_catalog_lane_off'],
  ['the catalog rate-capped', { stage: { catalogLane: () => ({ searchForLiveLane: async () => ({}), liveSearchRefusal: () => 'rate_cap' }) } }, {}, 'search_rate_cap'],
  ['the catalog breaker open', { stage: { catalogLane: () => ({ searchForLiveLane: async () => ({}), liveSearchRefusal: () => 'breaker_open' }) } }, {}, 'search_breaker_open'],
  ['a catalog lane that cannot say whether it would search', { stage: { catalogLane: () => ({ searchForLiveLane: async () => ({}) }) } }, {}, 'search_no_catalog_lane'],
  ['the stop dial', { env: { ...ENV, LIVE_LANE_STOP: 'stop' } }, {}, 'stop_dial'],
  ['no sanitizer', { stage: { loadSanitizer: async () => { throw new Error('x'); } } }, {}, 'sanitizer_unavailable'],
]) {
  test(`nothing is spent: ${name}`, async () => {
    const { fields, backend, hops, searches, logger } = await run(options, extra);
    assert.equal(fields.outcome, 'skipped');
    assert.equal(fields.reason, reason);
    assert.deepEqual([backend.calls.length, hops.length, searches.length], [0, 0, 0]);
    assert.equal(logger.lines.length, 1, 'counted: one line');
    assert.equal(fields.would_add_ms, null);
  });
}

for (const [name, over, reason, kinds] of [
  ['lane-pointers off', { pointersReady: () => caseOf('pointers_answers.json', 'off') }, 'pointers_not_ready', ['pointersReady']],
  ['lane-pointers in shadow', { pointersReady: () => caseOf('pointers_answers.json', 'shadow, preflight') }, 'pointers_not_ready', ['pointersReady']],
  ['lane-pointers unreadable', { pointersReady: () => caseOf('pointers_answers.json', 'the store cannot be read') }, 'pointers_not_ready', ['pointersReady']],
  ['the judge off', { judgeReady: () => caseOf('judge_answers.json', 'the preflight, off') }, 'judge_not_ready', ['pointersReady', 'judgeReady']],
  ['a judge that answers 403', { judgeReady: () => ({ status: 403, body: {} }) }, 'judge_not_ready', ['pointersReady', 'judgeReady']],
  ['a judge that answers 200 to nothing', { judgeReady: () => ({ status: 200, body: { results: [] } }) }, 'judge_not_ready', ['pointersReady', 'judgeReady']],
  ['a judge that answers 500', { judgeReady: () => ({ status: 500, body: {} }) }, 'judge_not_ready', ['pointersReady', 'judgeReady']],
]) {
  test(`nothing is spent: ${name} (asked with nothing in the question)`, async () => {
    const { fields, backend, hops, searches } = await run({ backend: fakeBackend(over) });
    assert.equal(fields.outcome, 'skipped');
    assert.equal(fields.reason, reason);
    assert.deepEqual(backend.calls.map((x) => x.kind), kinds);
    assert.deepEqual([hops.length, searches.length], [0, 0]);
  });
}

test('a partner line runs the five stages through observe on its own text, and uses up the door call\'s run', async () => {
  const b = build();
  const memo = new Map();
  assert.deepEqual(b.lane.observe(input(b.c, { partnerAnchor: true, anchor: null, partnerText: null, memo })), { reason: 'no_anchor' });
  const first = b.lane.observe(input(b.c, { partnerAnchor: true, anchor: null, productKey: null, partnerText: PARTNER_TEXT, memo }));
  assert.equal(first.reason, 'scheduled');
  const fields = await first.done;
  assert.deepEqual([fields.anchor_kind, fields.pointers_skipped, fields.preflight_pointers], ['partner', 'partner_anchor', 'not_asked']);
  assert.equal(b.lane.observe(input(b.c, { memo })).reason, 'already_ran');
});

test('in P1\'s mode a partner anchor with no product is what it always was: no_anchor, no line, its text unused', () => {
  const { LIVE_LANE_SHADOW_STAGES: _unset, ...env } = ENV;
  const b = build({ env });
  assert.deepEqual(b.lane.observe(input(b.c, { partnerAnchor: true, anchor: null, partnerText: PARTNER_TEXT, memo: new Map() })), { reason: 'no_anchor' });
  assert.equal(b.logger.lines.length, 0);
  assert.deepEqual([b.searches.length, b.backend.calls.length, b.hops.length], [0, 0, 0]);
});

// THE PARTNER'S THREE FIELDS (owner 2026-12-02: "Partner's three fields", and "Yes, allow the search"). A line we store
// nothing for runs on its brand, title and variant title: they make the catalog search's words and the judge's anchor
// (source partner_input, nothing else of the line). lane-pointers is skipped (no product of ours to key it by). NOTHING
// OF THE LINE REACHES ANY STORE: the door is asked for variant ids and the country only.
test('a partner line: its words make the catalog query and the judge anchor, pointers is skipped, and no store sees any of it', async () => {
  const { fields, backend, hops, searches, logger } = await run({}, { partnerAnchor: true, anchor: null, productKey: null, partnerText: PARTNER_TEXT });
  assert.deepEqual([fields.anchor_kind, fields.pointers_skipped, fields.preflight_pointers], ['partner', 'partner_anchor', 'not_asked']);
  assert.equal(backend.calls.some((x) => x.kind === 'pointers' || x.kind === 'pointersReady'), false);
  assert.equal(searches.length, 1);
  assert.match(searches[0].args.query, /Zqbrand/);
  assert.match(searches[0].args.query, /Zqpartnerline/);
  assert.match(searches[0].args.query, /Zqpartnershade/);
  const judged = backend.of('judge');
  assert.equal(judged.length, 1);
  // THE CONTRACT: the anchor sent is the recorded request's anchor, which the real route answered 200 (the route before
  // its partner change refused it 400, judge_requests.json's source commit says which took it).
  assert.equal(PARTNER_REQUEST.status, 200);
  assert.deepEqual(judged[0].anchor, PARTNER_REQUEST.request.anchor);
  assert.ok(fields.verdict_likely > 0, 'the recorded answer is read as the real one was given');
  assert.ok(hops.length > 0, 'the doors were read');
  for (const h of hops) {
    for (const w of PARTNER_WORDS) assert.equal(String(h.raw || '').includes(w) || JSON.stringify(h.args || {}).includes(w), false, `${h.host}: ${w}`);
  }
  const logged = JSON.stringify(logger.lines);
  for (const w of PARTNER_WORDS) assert.equal(logged.includes(w), false, w);
});

test('a partner line\'s text never brings a link, an image, a gtin or a price to the judge, whatever it was handed', async () => {
  const handed = { ...PARTNER_TEXT, url: 'https://zq-partner.invalid/p', image_url: 'https://zq-partner.invalid/i.jpg', gtin: '00012345678905', price: 9 };
  const { backend } = await run({}, { partnerAnchor: true, anchor: null, productKey: null, partnerText: handed });
  assert.deepEqual(Object.keys(backend.of('judge')[0].anchor).sort(), ['brand', 'source', 'title', 'variant_title']);
  assert.equal(shadow.partnerListing({ brand: 'x' }), null);
  assert.equal(shadow.partnerListing(null), null);
});

// ── each stage's refusals ──────────────────────────────────────────────────────────────────────────────────

const okSearch = (products) => ({ sent: true, status: 200, body: { jsonrpc: '2.0', id: 1, result: { structuredContent: { products } } } });
for (const [name, search, outcome, reason] of [
  ['a 429', () => ({ sent: true, status: 429, body: {} }), 'search_failed', 'rate_limited'],
  ['a timeout', () => ({ sent: true, timedOut: true }), 'search_failed', 'timeout'],
  ['no token', () => ({ sent: false, reason: 'no_token' }), 'search_not_sent', 'no_token'],
  ['a transport that throws', () => { throw new Error('Zqbrand'); }, 'search_failed', 'network'],
  ['no product', () => okSearch([]), 'no_candidates', null],
]) {
  test(`search: ${name}: no store is visited, nothing is judged`, async () => {
    const { fields, backend, hops, logger } = await run({ search });
    assert.equal(fields.outcome, outcome);
    assert.equal(fields.reason, reason);
    assert.equal(hops.length, 0);
    assert.deepEqual(backend.calls.map((x) => x.kind), ['pointersReady', 'judgeReady']);
    assert.equal(JSON.stringify(logger.lines).includes('Zqbrand'), false);
  });
}

test('search: a rate-capped run still has its one line, no summary line, and spends nothing on the backend', async () => {
  const b = build();
  await b.lane.run(input(b.c));
  const before = b.backend.calls.length;
  const second = await b.lane.run(input(b.c));
  assert.equal(second.outcome, 'skipped');
  assert.equal(second.reason, 'search_rate_cap');
  assert.equal(b.backend.calls.length, before, 'no preflight for a search that could not be sent');
  assert.equal(b.logger.lines.length, 2);
  assert.ok(b.logger.lines.every((x) => Object.keys(x.fields)[0] === 'brand_search_time'));
});

test('search: a live timeout in the five stages counts for the catalog lane\'s breaker (H8)', async () => {
  const c = clock();
  const b = build({ c, search: () => ({ sent: true, timedOut: true }) });
  for (let i = 0; i < 3; i += 1) { await b.lane.run(input(c)); c.advance(20_000); }
  assert.equal(b.catalogLane.laneOutcomes()['breaker:opened'], 1);
});

const oneFound = (over) => [catalogProduct(ALPHA, ALPHA, ['1001'], over)];
for (const [name, products, reason] of [
  ['a variant id that is not one', oneFound({ id: 'zq-variant' }), 'variant_id_shape'],
  ['a variant id with a leading zero', oneFound({ id: vgid('01001') }), 'variant_id_shape'],
  ['a UPID for a variant id', oneFound({ id: 'gid://shopify/p/ZqUpid1' }), 'variant_id_shape'],
  ['a link that is not https', oneFound({ url: `http://${ALPHA}/products/x` }), 'link_missing'],
  ['a link with user info', oneFound({ url: `https://u:p@${ALPHA}/products/x` }), 'link_user_info'],
  ['a link with a port', oneFound({ url: `https://${ALPHA}:8443/products/x` }), 'link_port'],
  ['a link that is an IP', oneFound({ url: 'https://127.0.0.1/products/x' }), 'link_ip'],
  ['a link on a domain the two backend rules read differently', oneFound({ url: 'https://zq-tienda.com.ar/products/x' }), 'domain_not_canonical'],
  ['a seller.domain lane-pointers would refuse', oneFound({ seller: { domain: 'zq-shop.vercel.app' } }), 'domain_not_canonical'],
  ['a seller.domain that is not a host', oneFound({ seller: { domain: 'not a host' } }), 'no_seller_host'],
]) {
  test(`found candidate refused and counted, no store visited: ${name}`, async () => {
    const { fields, hops, backend } = await run({ products });
    assert.deepEqual(fields.refused, { [reason]: 1 });
    assert.equal(fields.outcome, 'none_accepted');
    assert.deepEqual([hops.length, fields.door_visits], [0, 0]);
    assert.deepEqual(backend.of('pointers'), []);
  });
}

test('H5: one odd domain costs only its own candidate', async () => {
  const { fields, backend } = await run({ products: [catalogProduct('zq-tienda.com.ar', 'zq-tienda.com.ar', ['3001']), ...PRODUCTS()] });
  assert.deepEqual(fields.refused, { domain_not_canonical: 1 });
  assert.equal(fields.outcome, 'measured');
  assert.equal(backend.of('pointers')[0].candidates.length, 4);
});

test('two catalog candidates on one door variant: the second is refused and counted, one id is asked', async () => {
  const twice = catalogProduct(ALPHA, ALPHA, ['1001', '1001', '1002']);
  const { fields, hops } = await run({ products: [twice] });
  assert.deepEqual(fields.refused, { duplicate_variant: 1 });
  assert.deepEqual(hops[1].args.catalog.ids, [vgid('1001'), vgid('1002')]);
});

test('M7: one seller under www. and a bare name is one store, visited once', async () => {
  const products = [catalogProduct(ALPHA, ALPHA, ['1001']), catalogProduct(`www.${ALPHA}`, ALPHA, ['1002'])];
  const { fields, hops } = await run({ products });
  assert.equal(fields.door_visits, 1);
  assert.deepEqual(hops[1].args.catalog.ids, [vgid('1001'), vgid('1002')]);
});

test('at most three stores a run, whatever LIVE_LANE_MAX_STORES says', async () => {
  const names = ['zq-a1.invalid', 'zq-a2.invalid', 'zq-a3.invalid', 'zq-a4.invalid'];
  const products = names.map((h, i) => catalogProduct(h, h, [String(4000 + i)]));
  const doors = Object.fromEntries(names.map((h) => [h, { profile: [404, {}] }]));
  const { fields, hops } = await run({ products, doors, env: { ...ENV, LIVE_LANE_MAX_STORES: '8' } });
  assert.equal(fields.door_visits, 3);
  assert.deepEqual(hops.map((h) => h.host), names.slice(0, 3));
  assert.equal(fields.variants_dropped_store_cap, 1);
});

// The alpha door's listing with one fact changed; beta is not found, so one candidate is under test.
const alphaOnly = (product) => ({ products: oneFound({}), doors: doorsOf({ [ALPHA]: {
  profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf(product)] } }) });
const listed = (extra = {}, productExtra = {}) => [doorProduct(ALPHA, '7001', '1001', '30 ml', 2400, extra, productExtra)];
for (const [name, product, reason] of [
  ['another variant than the one found', [doorProduct(ALPHA, '7001', '1002', '50 ml', 3900)], 'variant_not_found'],
  ['no product', [], 'variant_not_found'],
  ['the variant twice', [...listed(), ...listed({ price: { amount: 1, currency: 'USD' } })], 'variant_ambiguous'],
  ['a UPID for its product id', listed({}, { id: 'gid://shopify/p/ZqUpid1' }), 'product_id_shape'],
  ['a product id with a leading zero', listed({}, { id: 'gid://shopify/Product/07001' }), 'product_id_shape'],
  ['no title', listed({}, { title: '' }), 'title_missing'],
  ['no title, and a checkout link on another host', listed({ checkout_url: 'https://shop.app/cart/1001:1' }, { title: '' }), 'title_missing'],
  ['no link', listed({ url: undefined }), 'link_missing'],
  ['a link on another host', listed({ url: 'https://zq-other.invalid/products/hydra-serum' }), 'link_host'],
  ['a link on a subdomain of the host', listed({ url: `https://m.${ALPHA}/products/hydra-serum` }), 'link_host'],
  ['a link with user info', listed({ url: `https://u:p@${ALPHA}/products/hydra-serum` }), 'link_user_info'],
  ['a link with a port', listed({ url: `https://${ALPHA}:8443/products/hydra-serum` }), 'link_port'],
  ['a link that is an IP', listed({ url: 'https://127.0.0.1/products/hydra-serum' }), 'link_ip'],
  ['a link that is not https', listed({ url: `http://${ALPHA}/products/hydra-serum` }), 'link_not_secure'],
  ['a link the sanitizer would change (code=)', listed({ url: `https://${ALPHA}/products/hydra-serum?code=SAVE10` }), 'link_sanitized'],
  ['a link the sanitizer would change (a card-like number)', listed({ url: `https://${ALPHA}/products/4111111111111111` }), 'link_sanitized'],
  ['a checkout link on another host', listed({ checkout_url: 'https://zq-other.invalid/cart/1001:1' }), 'link_host'],
  ['a checkout link the sanitizer would change', listed({ checkout_url: `https://${ALPHA}/cart/1001:1?key=abc` }), 'link_sanitized'],
  ['a link too long for the judge', listed({ url: `https://${ALPHA}/products/${'a'.repeat(1950)}` }), 'link_too_long'],
  ['another brand', listed({}, { vendor: 'Zqbrand Two' }), 'brand_mismatch'],
  ['another brand under brand', listed({}, { vendor: undefined, brand: 'Zqbrand Two' }), 'brand_mismatch'],
  ['another brand under brand.name', listed({}, { vendor: undefined, brand: { name: 'Zqbrand Two' } }), 'brand_mismatch'],
  ['a brand of marks only', listed({}, { vendor: '™' }), 'brand_mismatch'],
  ['no price', listed({ price: undefined }), 'price_missing'],
  ['a zero price', listed({ price: { amount: 0, currency: 'USD' } }), 'price_missing'],
  ['a price in words', listed({ price: { amount: 'twenty', currency: 'USD' } }), 'price_missing'],
  ['another currency', listed({ price: { amount: 2400, currency: 'SGD' } }), 'currency_wrong'],
  ['out of stock', listed({ availability: { available: false } }), 'not_in_stock'],
  ['a stock it does not say', listed({ availability: undefined }), 'stock_unknown'],
]) {
  test(`the door's listing refused and counted, nothing judged: ${name}`, async () => {
    const { fields, backend, logger } = await run(alphaOnly(product));
    assert.deepEqual(fields.refused, { [reason]: 1 });
    // Every link_host refusal is counted again by its detail, and nothing else is.
    assert.equal(Object.values(fields.door_link_host).reduce((a, b) => a + b, 0), reason === 'link_host' ? 1 : 0);
    assert.equal(fields.outcome, 'none_accepted');
    assert.equal(fields.door_visits, 1);
    assert.deepEqual(backend.calls.map((x) => x.kind), ['pointersReady', 'judgeReady']);
    const text = JSON.stringify(logger.lines);
    for (const s of SENTINELS) assert.equal(text.includes(s), false, s);
  });
}

// WHICH link was on another host, and what that host is to the door's (recall run 1, 2026-12-10: four brands' own stores
// refused link_host on every listing, unexplained). Counted as a code; the host itself never reaches the line.
const PAGE = (host) => ({ url: `https://${host}/products/hydra-serum?variant=1001` });
const CHECKOUT = (host) => ({ checkout_url: `https://${host}/cart/1001:1` });
for (const [name, extra, detail] of [
  ['the page on another domain', PAGE('zq-other.invalid'), 'page_other_domain'],
  ['the page on a subdomain of the door host', PAGE(`m.${ALPHA}`), 'page_same_domain'],
  ['the page on a myshopify name', PAGE('zq-alpha.myshopify.com'), 'page_myshopify'],
  ['the page on shop.app', PAGE('shop.app'), 'page_shopify'],
  ['the page on a host with no seller domain', PAGE('zq-alpha.local'), 'page_domain_unread'],
  ['the checkout on another domain', CHECKOUT('zq-other.invalid'), 'checkout_other_domain'],
  ['the checkout on a checkout subdomain', CHECKOUT(`checkout.${ALPHA}`), 'checkout_same_domain'],
  ['the checkout on a myshopify name', CHECKOUT('zq-alpha.myshopify.com'), 'checkout_myshopify'],
  ['the checkout on checkout.shopify.com', CHECKOUT('checkout.shopify.com'), 'checkout_shopify'],
  ['the checkout on shop.app', CHECKOUT('shop.app'), 'checkout_shopify'],
  ['both off, the page first', { ...PAGE(`m.${ALPHA}`), ...CHECKOUT('shop.app') }, 'page_same_domain'],
]) {
  test(`a link_host refusal is counted by its link and host kind, never the host: ${name}`, async () => {
    const { fields, logger } = await run(alphaOnly(listed(extra)));
    assert.deepEqual(fields.refused, { link_host: 1 });
    assert.deepEqual(fields.door_link_host, { [detail]: 1 });
    const text = JSON.stringify(logger.lines);
    for (const s of [...SENTINELS, 'shop.app', 'checkout.', '.myshopify', '.local']) assert.equal(text.includes(s), false, s);
    // The expected seller's recall line names the same detail.
    const withSet = await run(alphaOnly(listed(extra)), { evalExpect: expectOf(ALPHA) });
    assert.equal(withSet.fields.eval.stage, 'door_refused:link_host');
    assert.equal(withSet.fields.eval.link_host, detail);
  });
}

test('an expected seller with two link_host details: the eval line names the first, the line counts both', async () => {
  const [first, second] = alphaListing();
  const products = [{ ...first, variants: first.variants.map((v) => ({ ...v, ...CHECKOUT('shop.app') })) },
    { ...second, variants: second.variants.map((v) => ({ ...v, ...PAGE(`m.${ALPHA}`) })) }];
  const doors = doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf(products)] } });
  const { fields } = await run({ doors }, { evalExpect: expectOf(ALPHA) });
  assert.deepEqual(fields.door_link_host, { checkout_shopify: 1, page_same_domain: 1 });
  assert.equal(fields.eval.stage, 'door_refused:link_host');
  assert.equal(fields.eval.link_host, 'checkout_shopify');
});

test('a link_host detail is only on an eval line whose stage is link_host: another expected seller got further', async () => {
  const doors = doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)],
    lookup: [200, toolOf(alphaListing().map((p) => ({ ...p, variants: p.variants.map((v) => ({ ...v, ...CHECKOUT('shop.app') })) })))] } });
  const { fields } = await run({ doors }, { evalExpect: expectOf(ALPHA, BETA) });
  assert.equal(fields.door_link_host.checkout_shopify, 2);
  assert.equal(fields.eval.stage, 'accepted_not_judged');
  assert.equal(fields.eval.link_host, null);
  const alone = await run({ doors }, { evalExpect: expectOf(ALPHA) });
  assert.equal(alone.fields.eval.stage, 'door_refused:link_host');
  assert.equal(alone.fields.eval.link_host, 'checkout_shopify');
  const none = await run({ doors });
  assert.equal(none.fields.eval, null);
  assert.equal(none.fields.door_link_host.checkout_shopify, 2);
  // The pass report sums the detail over lines, beside refused.
  const text = passReport([none.fields, none.fields, fields]);
  assert.match(text, /^door_link_host: checkout_shopify=6$/m);
  assert.match(text, /^refused: link_host=6$/m);
});

for (const [name, extra, productExtra] of [
  ['the brand with a mark and another case', {}, { vendor: ' ZQBRAND™ ' }],
  ['the brand under brand, no vendor', {}, { vendor: undefined, brand: 'Zqbrand' }],
  ['the brand under brand.name, no vendor', {}, { vendor: undefined, brand: { name: 'Zqbrand' } }],
  ['the link on www.', { url: `https://www.${ALPHA}/products/hydra-serum?variant=1001` }, {}],
  ['a checkout link on the host', { checkout_url: `https://${ALPHA}/cart/1001:1` }, {}],
  ['no image', {}, { image_url: undefined }],
]) {
  test(`the door's listing accepted: ${name}`, async () => {
    const { fields } = await run(alphaOnly(listed(extra, productExtra)));
    assert.deepEqual(fields.refused, {});
    assert.equal(fields.candidates_accepted, 1);
  });
}

// ── a door product that names no brand (owner 2026-12-08: "(d) Judge decides") ─────────────────────────────────
// Shopify UCP stores name no brand on a product (staging read, 2026-12-08). Such a listing is not refused: it goes to
// the judge with brand null, never the anchor's, and the real judge answers it (recorded: 200, likely, unknown:brand).

const NO_BRAND_JUDGED = 'a door candidate that names no brand: both agents say same';
const noBrandBackend = () => fakeBackend({ judge: () => caseOf('judge_answers.json', NO_BRAND_JUDGED) });

for (const [name, productExtra] of [
  ['no vendor and no brand', { vendor: undefined }],
  ['a vendor of blanks only', { vendor: '   ' }],
  ['a brand object with no name', { vendor: undefined, brand: { id: 'zq-1' } }],
]) {
  test(`a door product that names no brand goes to the judge with brand null, counted: ${name}`, async () => {
    const backend = noBrandBackend();
    const { fields, logger } = await run({ ...alphaOnly(listed({}, productExtra)), backend });
    assert.deepEqual(fields.refused, {});
    assert.equal(fields.candidates_accepted, 1);
    assert.equal(fields.door_brand_absent_passed, 1);
    const sent = backend.of('judge')[0];
    assert.equal(sent.candidates.length, 1);
    assert.equal(sent.candidates[0].brand, null, 'never the anchor\'s brand');
    assert.equal(sent.candidates[0].source, 'shopify_door');
    // The body is the one the real judge was recorded taking, member for member.
    assert.deepEqual(sent, caseOf('judge_answers.json', NO_BRAND_JUDGED).request);
    assert.equal(fields.verdict_likely, 1);
    assert.deepEqual(fields.verdicts_brand_absent, { likely: 1 });
    assert.equal(fields.verdict_reasons['unknown:brand'], 1);
    const text = JSON.stringify(logger.lines);
    for (const s of SENTINELS) assert.equal(text.includes(s), false, s);
  });
}

test('the real judge took the gateway\'s body with a brand-less door candidate beside a stated one (recorded 200)', async () => {
  const products = [catalogProduct(ALPHA, ALPHA, ['1001']), catalogProduct(BETA, BETA_PLATFORM, ['2001'])];
  const doors = doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)],
    lookup: [200, toolOf([doorProduct(ALPHA, '7001', '1001', '30 ml', 2400, {}, { vendor: undefined })])] } });
  const backend = fakeBackend({ judge: () => ({ status: 200, body: { mode: 'shadow', results: [
    { index: 0, verdict: 'not_shown', reasons: [] }, { index: 1, verdict: 'likely', reasons: [] }] } }) });
  const { fields } = await run({ products, doors, backend });
  const recorded = caseOf('judge_requests.json', 'a door candidate that names no brand (brand null)');
  assert.equal(recorded.status, 200);
  assert.deepEqual(backend.of('judge')[0], recorded.request);
  // Only the brand-less candidate is in the brand-less counts; the totals hold both.
  assert.equal(fields.door_brand_absent_passed, 1);
  assert.deepEqual(fields.verdicts_brand_absent, { not_shown: 1 });
  assert.equal(fields.verdict_likely, 1);
  assert.equal(fields.verdict_not_shown, 1);
});

test('a brand-less candidate the judge gives no verdict for is counted missing', async () => {
  const backend = fakeBackend({ judge: () => ({ status: 200, body: { mode: 'shadow', results: [] } }) });
  const { fields } = await run({ ...alphaOnly(listed({}, { vendor: undefined })), backend });
  assert.equal(fields.door_brand_absent_passed, 1);
  assert.deepEqual(fields.verdicts_brand_absent, { missing: 1 });
  assert.equal(fields.verdict_missing, 1);
});

test('a candidate whose door names our brand is not in the brand-less counts', async () => {
  const { fields } = await run(alphaOnly(listed()));
  assert.equal(fields.candidates_accepted, 1);
  assert.equal(fields.door_brand_absent_passed, 0);
  assert.deepEqual(fields.verdicts_brand_absent, {});
});

test('the pass report carries the brand-less counts', async () => {
  const { fields } = await run({ ...alphaOnly(listed({}, { vendor: undefined })), backend: noBrandBackend() });
  const text = passReport([fields, fields]);
  assert.match(text, /^door_brand_absent_passed: 2$/m);
  assert.match(text, /^verdicts_brand_absent: likely=2$/m);
});

test('the brand sent to the admission is the STORED one, whatever spelling the door uses (H1, H2)', async () => {
  const doors = doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf(listed({}, { vendor: 'ZQBRAND™' }))] } });
  const backend = fakeBackend({ judge: () => ({ status: 200, body: { mode: 'shadow', results: [{ index: 0, verdict: 'likely', reasons: [] }] } }) });
  await run({ products: oneFound({}), doors, backend });
  assert.deepEqual(backend.of('admission').map((x) => x.brand), ['Zqbrand']);
});

// ── the door stage ─────────────────────────────────────────────────────────────────────────────────────────

const betaOnly = (doors) => ({ products: [catalogProduct(BETA, BETA_PLATFORM, ['2001'])], doors: doorsOf(doors) });
for (const [name, options, reason, skip] of [
  ['the pair not stated (the endpoint on the link\'s own host)', betaOnly({ [BETA]: { profile: [200, profileOf(`https://${BETA}/api/ucp/mcp`)] } }), 'pair_unknown', 'pair_unknown'],
  ['an endpoint on a third host', betaOnly({ [BETA]: { profile: [200, profileOf('https://zq-third.myshopify.com/mcp')] } }), 'pair_unknown', 'pair_unknown'],
  ['a redirect from the link to the seller.domain', betaOnly({ [BETA]: { profile: [301, {}] } }), 'door_not_read', 'door_error'],
  ['no UCP door', betaOnly({ [BETA]: { profile: [404, {}] } }), 'door_not_read', 'no_ucp_door'],
  ['a lookup that fails', betaOnly({ [BETA_PLATFORM]: { lookup: [500, {}] } }), 'door_not_read', 'door_error'],
  ['a lookup that is an error', betaOnly({ [BETA_PLATFORM]: { lookup: [200, { jsonrpc: '2.0', id: 1, error: { code: 1 } }] } }), 'door_not_read', 'lookup_unreadable'],
]) {
  test(`a store not read is refused and counted: ${name}`, async () => {
    const { fields, backend } = await run(options);
    assert.deepEqual(fields.refused, { [reason]: 1 });
    assert.deepEqual(fields.door_skips, { [skip]: 1 });
    assert.deepEqual(backend.of('pointers'), []);
  });
}

test('M2: one store that fails costs only its own candidates', async () => {
  const { fields, backend } = await run({ doors: doorsOf({ [ALPHA]: { profile: [500, {}] } }),
    backend: fakeBackend({ judge: () => ({ status: 200, body: { mode: 'shadow', results: [{ index: 0, verdict: 'likely', reasons: [] }] } }) }) });
  assert.equal(fields.outcome, 'measured');
  assert.deepEqual(fields.refused, { door_not_read: 2 });
  assert.deepEqual(backend.of('pointers')[0].candidates.map((x) => x.seller_domain), [BETA, BETA_PLATFORM]);
});

for (const status of [429, 430, 403]) {
  for (const where of ['profile', 'lookup']) {
    test(`a ${status} on the ${where}: counted, and that store is not visited again for one hour`, async () => {
      const c = clock();
      const gate = createDoorGate({ env: () => ({}), now: c.now });
      const doors = doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf(listed())], [where]: [status, {}] } });
      const visit = async () => { const b = build({ c, gate, doors, products: oneFound({}) }); return { ...b, fields: await b.lane.run(input(c)) }; };
      const first = await visit();
      assert.equal(first.fields.door_stopped_429_403, 1);
      assert.deepEqual(first.fields.door_skips, { door_stopped_429_403: 1 });
      assert.equal(first.fields.door_http[`${where}_${status}`], 1);
      c.advance(STOPPED_MS - 1);
      const second = await visit();
      assert.deepEqual([second.hops.length, second.fields.door_visits], [0, 0]);
      assert.deepEqual(second.fields.door_not_visited, { stopped: 1 });
      c.advance(1);
      const third = await visit();
      assert.equal(third.fields.door_visits, 1, 'and is visited again after it');
    });
  }
}

test('the stop covers both names of a proven pair', async () => {
  const c = clock();
  const gate = createDoorGate({ env: () => ({}), now: c.now });
  gate.stop([BETA, BETA_PLATFORM]);
  assert.equal(gate.take([BETA_PLATFORM]), 'stopped');
  assert.equal(gate.take([BETA]), 'stopped');
  assert.equal(gate.take([ALPHA]), 'ok');
});

for (const status of [500, 503, 401, 404]) {
  test(`one ${status} is not a stop`, async () => {
    const c = clock();
    const gate = createDoorGate({ env: () => ({}), now: c.now });
    const b = build({ c, gate, products: oneFound({}), doors: doorsOf({ [ALPHA]: { profile: [status, {}] } }) });
    const f = await b.lane.run(input(c));
    assert.equal(f.door_stopped_429_403, 0);
    assert.equal(gate.stats().stopped, 0);
  });
}

// THE 5xx RAIL: a second 5xx from one store within STOPPED_MS stops it, as a 429 does.
for (const status of [500, 503]) {
  for (const where of ['profile', 'lookup']) {
    test(`two ${status}s on the ${where} stop that store for one hour; one does not`, async () => {
      const c = clock();
      const gate = createDoorGate({ env: () => ({}), now: c.now });
      const doors = doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf(listed())], [where]: [status, {}] } });
      const visit = async () => { const b = build({ c, gate, doors, products: oneFound({}) }); return { ...b, fields: await b.lane.run(input(c)) }; };
      const first = await visit();
      assert.deepEqual([first.fields.door_visits, first.fields.door_stopped_5xx, gate.stats().stopped], [1, 0, 0]);
      const second = await visit();
      assert.deepEqual([second.fields.door_visits, second.fields.door_stopped_5xx, gate.stats().stopped], [1, 1, 1]);
      const third = await visit();
      assert.deepEqual([third.hops.length, third.fields.door_visits], [0, 0]);
      assert.deepEqual(third.fields.door_not_visited, { stopped: 1 });
      c.advance(STOPPED_MS);
      assert.equal((await visit()).fields.door_visits, 1, 'and is visited again after it');
    });
  }
}

test('the gate: 5xx answers older than STOPPED_MS are forgotten, and both names of a pair count as one store', () => {
  const c = clock();
  const gate = createDoorGate({ env: () => ({}), now: c.now });
  assert.equal(gate.serverError([BETA, BETA_PLATFORM]), false);
  c.advance(STOPPED_MS);
  assert.equal(gate.serverError([BETA, BETA_PLATFORM]), false, 'the first one lapsed');
  assert.equal(gate.serverError([BETA_PLATFORM, BETA]), true);
  assert.equal(gate.take([BETA_PLATFORM]), 'stopped');
  assert.equal(gate.take([ALPHA]), 'ok');
});

// THE STOP DIAL: LIVE_LANE_STOP, read before a run and before every store visit. Any value but unset or empty stops.
for (const [raw, on] of [[undefined, false], ['', false], ['  ', false], ['stop', true], ['1', true], ['no', true], ['off', true]]) {
  test(`stop dial ${JSON.stringify(raw)} ${on ? 'stops' : 'does not stop'}`, () => {
    assert.equal(shadow.stopDialOn(raw === undefined ? {} : { LIVE_LANE_STOP: raw }), on);
  });
}

test('stop dial set before the run: nothing is spent, one line', async () => {
  const { fields, backend, hops, searches, logger } = await run({ env: { ...ENV, LIVE_LANE_STOP: 'stop' } });
  assert.deepEqual([fields.outcome, fields.reason], ['skipped', 'stop_dial']);
  assert.deepEqual([backend.calls.length, hops.length, searches.length, logger.lines.length], [0, 0, 0, 1]);
});

test('stop dial set during the run: the next store is not visited, the run ends, nothing after the door is asked', async () => {
  const env = { ...ENV };
  const { fields, hops, backend } = await run({ env, onHop: ({ host }) => { if (host === ALPHA) env.LIVE_LANE_STOP = 'stop'; } });
  assert.deepEqual([fields.outcome, fields.reason], ['stopped', 'stop_dial']);
  assert.equal(fields.door_not_visited.stop_dial, 1);
  assert.ok(hops.length > 0 && hops.every((h) => h.host === ALPHA), 'only the store visited before the dial');
  assert.deepEqual(backend.calls.map((x) => x.kind).filter((k) => !['pointersReady', 'judgeReady'].includes(k)), []);
});

test('the parallel reading beside the sum: the door stage counted as its slowest store', async () => {
  const c = clock();
  const { fields } = await run({ c, onHop: ({ host }) => c.advance(host === ALPHA ? 5 : 3) });
  assert.equal(typeof fields.door_ms, 'number');
  assert.equal(fields.would_add_parallel_ms, fields.would_add_ms - fields.door_ms + fields.door_store_max_ms);
  assert.ok(fields.would_add_parallel_ms <= fields.would_add_ms);
});

// ── the visit caps ─────────────────────────────────────────────────────────────────────────────────────────

for (const [fn, flag, def, low, high] of [[doorPerHostMin, 'LIVE_LANE_DOOR_PER_HOST_MIN', 2, 1, 30], [doorPerMin, 'LIVE_LANE_DOOR_PER_MIN', 10, 1, 60]]) {
  for (const [raw, want] of [[undefined, def], ['', def], ['abc', def], ['-1', def], ['2.5', def], ['0', low], ['1', 1], [String(high), high], [String(high + 1), high], ['999', high], [' 5 ', 5]]) {
    test(`${flag}=${JSON.stringify(raw)} is ${want}`, () => { assert.equal(fn({ [flag]: raw }), want); });
  }
}

test('the gate: two a minute for one store, in a sliding minute', () => {
  const c = clock();
  const gate = createDoorGate({ env: () => ({}), now: c.now });
  assert.deepEqual([gate.take([ALPHA]), gate.take([ALPHA]), gate.take([ALPHA])], ['ok', 'ok', 'host_cap']);
  c.advance(59_999);
  assert.equal(gate.take([ALPHA]), 'host_cap');
  c.advance(1);
  assert.equal(gate.take([ALPHA]), 'ok');
});

test('the gate: ten a minute for all stores', () => {
  const c = clock();
  const gate = createDoorGate({ env: () => ({}), now: c.now });
  const taken = Array.from({ length: 12 }, (_, i) => gate.take([`zq-s${i}.invalid`]));
  assert.deepEqual(taken, [...Array(10).fill('ok'), 'minute_cap', 'minute_cap']);
});

test('the gate: a store under two names is held to the cap by each of them', () => {
  const gate = createDoorGate({ env: () => ({}), now: clock().now });
  assert.deepEqual([gate.take([BETA, BETA_PLATFORM]), gate.take(['zq-gamma.invalid', BETA_PLATFORM]), gate.take(['zq-delta.invalid', BETA_PLATFORM])], ['ok', 'ok', 'host_cap']);
});

for (const none of [[], [''], null, [undefined]]) {
  test(`the gate: no name (${JSON.stringify(none)}) is no visit`, () => {
    assert.equal(createDoorGate({ env: () => ({}), now: clock().now }).take(none), 'host_cap');
  });
}

test('the gate keeps hashes only', () => {
  const kept = [];
  const realSet = Map.prototype.set;
  Map.prototype.set = function set(k, v) { if (typeof k === 'string') kept.push(k); return realSet.call(this, k, v); };
  try {
    const gate = createDoorGate({ env: () => ({}), now: clock().now });
    gate.take([ALPHA]);
    gate.stop([ALPHA]);
  } finally { Map.prototype.set = realSet; }
  assert.ok(kept.length >= 2);
  for (const k of kept) assert.equal(k.includes('zq-'), false, k);
});

test('caps under a burst: forty runs at once make at most ten visits, two a store, and every run has its line', async () => {
  const c = clock();
  const gate = createDoorGate({ env: () => ({}), now: c.now });
  const names = Array.from({ length: 8 }, (_, i) => `zq-b${i}.invalid`);
  const visits = [];
  const lines = [];
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    // Each run its own catalog lane (its bucket is not what is tested here), one gate for the process, and the runs-in-
    // flight cap raised for this test only (the gate is what is tested; the cap has its own test).
    const hosts = [names[i % 8], names[(i + 1) % 8], names[(i + 2) % 8]];
    const b = build({ c, gate, products: hosts.map((h, k) => catalogProduct(h, h, [String(5000 + k)])),
      stage: { maxRunsInFlight: 40, readDoorListing: async (r) => { visits.push(new URL(r.results[0].url).hostname); return { ok: false, skip: 'door_error', http: {}, hops: 1 }; } } });
    lines.push(await b.lane.run(input(c)));
  }));
  assert.equal(visits.length, 10);
  for (const h of names) assert.ok(visits.filter((v) => v === h).length <= 2, h);
  assert.equal(lines.length, 40);
  assert.equal(lines.reduce((n, f) => n + f.door_visits, 0), 10);
  const refused = lines.reduce((n, f) => n + Object.values(f.door_not_visited).reduce((a, b2) => a + b2, 0), 0);
  assert.equal(refused, 110, 'every other visit was refused before it was made, and counted');
});

// ── pointers, judge, admission ─────────────────────────────────────────────────────────────────────────────

for (const [name, at] of [['on, one key blocked', 1], ['on, the second key of a proven pair blocked', 2]]) {
  test(`pointers: ${name}: that candidate is never judged`, async () => {
    const backend = fakeBackend({ pointers: () => caseOf('pointers_answers.json', name),
      judge: (body) => ({ status: 200, body: { mode: 'shadow', results: body.candidates.map((_, index) => ({ index, verdict: 'likely', reasons: [] })) } }) });
    const { fields } = await run({ backend });
    const all = caseOf('judge_requests.json', 'one run (two stores)').request.candidates;
    assert.equal(fields.pointers_blocked, 1);
    assert.deepEqual(backend.of('judge')[0].candidates, all.filter((_, i) => i !== at));
  });
}

test('pointers: everything blocked ends the run before the judge', async () => {
  const backend = fakeBackend({ pointers: (body) => ({ status: 200, body: { mode: 'on', pointers: [], blocked: body.candidates } }) });
  const { fields } = await run({ backend });
  assert.equal(fields.outcome, 'all_blocked');
  assert.deepEqual(backend.of('judge'), []);
});

for (const name of ['the store cannot be read', 'off', 'shadow, one key would be blocked', 'a body it refuses']) {
  test(`pointers: "${name}" fails closed: nothing is judged`, async () => {
    const backend = fakeBackend({ pointers: () => caseOf('pointers_answers.json', name) });
    const { fields } = await run({ backend });
    assert.equal(fields.outcome, 'pointers_failed');
    assert.deepEqual(backend.of('judge'), []);
    assert.deepEqual(backend.of('admission'), []);
  });
}

for (const [name, reasons] of [
  ['the sceptic says different', { 'sceptic:different': 2, 'veto:size': 1 }],
  ['the matcher reads the line as different', { 'matcher:differ:line': 2, 'veto:size': 1 }],
  ['an agent error', { 'matcher:error:RuntimeError': 2, 'veto:size': 1 }],
]) {
  test(`judge: "${name}": its reasons are counted by their own names (H3), and no seller is admitted`, async () => {
    const backend = fakeBackend({ judge: () => caseOf('judge_answers.json', name) });
    const { fields } = await run({ backend });
    assert.equal(fields.outcome, 'no_match');
    assert.deepEqual(fields.verdict_reasons, reasons);
    assert.deepEqual(backend.of('admission'), []);
  });
}

// Staging pass 3 (2026-12-08) counted 64 `veto:conflict:<word>` reasons as `other`: the backend's own recorded answer
// for a conflict word in one title, and for a partner title past its cap, are counted by their own names.
test('judge: a conflict-word veto is counted by its own name (veto:conflict:refill), never as other', async () => {
  const recorded = caseOf('judge_answers.json', 'a door candidate whose title says refill: vetoed on the conflict word');
  assert.deepEqual(recorded.body.results.map((r) => r.reasons), [['veto:conflict:refill'], ['unknown:image']]);
  const backend = fakeBackend({ judge: () => recorded });
  const { fields } = await run({ backend });
  assert.deepEqual(fields.verdict_reasons, { 'veto:conflict:refill': 1, 'unknown:image': 1 });
});

test('judge: a partner title past the backend cap is counted as partner_text_truncated, never as other', async () => {
  const recorded = caseOf('judge_answers.json', 'a partner line whose title passes the cap: both agents say same');
  const backend = fakeBackend({ judge: () => recorded });
  const { fields } = await run({ backend }, { partnerAnchor: true, anchor: null, productKey: null, partnerText: PARTNER_TEXT });
  assert.deepEqual(fields.verdict_reasons, {
    partner_text_truncated: 1, 'unknown:image': 1, 'unknown:line': 1, 'unknown:price': 1, 'unknown:size': 1,
  });
});

test('judge: only the conflict veto takes a second segment; any other shape is still other', async () => {
  const reasons = ['veto:conflict:market_us', 'veto:conflict:limited_edition', 'veto:conflict:', 'veto:conflict:Refill',
    'veto:conflict:refill:x', 'veto:size:30ml', 'unknown:conflict:refill', 'veto:conflict:zq serum', 'partner_text_truncated',
    'partner_text_truncated:x'];
  const backend = fakeBackend({ judge: () => ({ status: 200, body: { judge_version: 'v1', mode: 'shadow', deadline_hit: false,
    results: [{ index: 0, verdict: 'not_shown', reasons }] } }) });
  const { fields } = await run({ backend });
  assert.deepEqual(fields.verdict_reasons, {
    'veto:conflict:market_us': 1, 'veto:conflict:limited_edition': 1, partner_text_truncated: 1, other: 7,
  });
});

for (const [name, answer, reason] of [
  ['off', () => caseOf('judge_answers.json', 'off'), 'judge_off'],
  ['a 500', () => ({ status: 500, body: {} }), 'judge_http_5xx'],
  ['a 200 with no results', () => ({ status: 200, body: {} }), 'judge_unparseable'],
  ['a fetch that throws', () => { throw new Error('Zqbrand'); }, 'judge_network'],
]) {
  test(`judge: ${name}: no verdict, no admission`, async () => {
    const { fields, backend } = await run({ backend: fakeBackend({ judge: answer }) });
    assert.equal(fields.outcome, 'judge_failed');
    assert.equal(fields.reason, reason);
    assert.deepEqual(backend.of('admission'), []);
  });
}

const judged = (results) => ({ judge: () => ({ status: 200, body: { mode: 'shadow', results } }) });
for (const [name, results, counts] of [
  ['an index answered twice has no verdict (L2)', [{ index: 0, verdict: 'confirmed', reasons: [] }, { index: 0, verdict: 'not_shown', reasons: [] }], [0, 0, 0, 1, 3]],
  ['an index answered three times has none either', [0, 0, 0].map((index) => ({ index, verdict: 'likely', reasons: [] })), [0, 0, 0, 2, 3]],
  ['an index that was not sent', [{ index: 3, verdict: 'confirmed', reasons: [] }], [0, 0, 0, 1, 3]],
  ['a negative index', [{ index: -1, verdict: 'confirmed', reasons: [] }], [0, 0, 0, 1, 3]],
  ['an index in words', [{ index: '0', verdict: 'confirmed', reasons: [] }], [0, 0, 0, 1, 3]],
  ['an unknown verdict', [{ index: 0, verdict: 'same', reasons: [] }], [0, 0, 0, 1, 3]],
  ['no result at all', [], [0, 0, 0, 0, 3]],
]) {
  test(`judge: ${name}`, async () => {
    const { fields } = await run({ backend: fakeBackend(judged(results)) });
    assert.deepEqual([fields.verdict_confirmed, fields.verdict_likely, fields.verdict_not_shown, fields.verdict_invalid, fields.verdict_missing], counts);
    assert.equal(fields.outcome, 'no_match');
  });
}

test('judge: a reason that could carry text is `other`', async () => {
  const { fields, logger } = await run({ backend: fakeBackend(judged([{ index: 0, verdict: 'not_shown', reasons: ['Zqbrand Hydra', 'veto:Has Space', 'https://zq-x.invalid', 7, 'matcher:differ:line'] }])) });
  assert.deepEqual(fields.verdict_reasons, { other: 4, 'matcher:differ:line': 1 });
  assert.equal(JSON.stringify(logger.lines).includes('Hydra'), false);
});

for (const [name, key, stoppedSellers, wouldShow] of [
  ['report: held', 'held', 2, 0], ['report: withdrawn', 'withdrawn', 2, 0], ['report: excluded', 'excluded', 2, 0],
  ['report: a served tier covers it', 'served_tier', 0, 2], ['report: another currency', 'live_check_failed', 0, 0],
  ['report: an international domain', 'international_domain', 0, 0],
]) {
  test(`admission: "${name}" is counted`, async () => {
    const { fields } = await run({ backend: fakeBackend({ admission: () => caseOf('admission_answers.json', name) }) });
    assert.deepEqual(fields.admission_reasons, { [key]: 3 });
    assert.equal(fields.admission_sellers_stopped, stoppedSellers);
    assert.equal(fields.admission_sellers_would_show, wouldShow);
  });
}

for (const held of [BETA, BETA_PLATFORM]) {
  test(`admission: a hold under EITHER key of a proven pair refuses the seller (${held === BETA ? 'the link\'s' : 'the seller.domain\'s'})`, async () => {
    const { fields } = await run({ backend: fakeBackend({ admission: (body) => caseOf('admission_answers.json',
      body.seller_host === held ? 'report: held' : 'report: a served tier covers it') }) });
    assert.equal(fields.admission_sellers_stopped, 1);
    assert.equal(fields.admission_sellers_would_show, 1);
  });
}

for (const [name, outcome] of [['off', 'off'], ['report: nothing can be decided', 'http_status'], ['a body it refuses', 'http_status']]) {
  test(`admission: "${name}" is no decision, counted`, async () => {
    const { fields } = await run({ backend: fakeBackend({ admission: () => caseOf('admission_answers.json', name) }) });
    assert.equal(fields.outcome, 'measured');
    assert.deepEqual(fields.admission_outcomes, { [outcome]: 3 });
    assert.deepEqual(fields.admission_modes, {});
  });
}

for (const name of ['on: nothing known of the seller, brand_listed not read', 'on: a served tier covers it, brand_listed not read']) {
  test(`admission: an answer from mode on ("${name}") ends the stage at once; the recorded answer itself wrote nothing`, async () => {
    assert.equal(caseOf('admission_answers.json', name).body.written, false);
    const { fields, backend } = await run({ backend: fakeBackend({ admission: () => caseOf('admission_answers.json', name) }) });
    assert.equal(backend.of('admission').length, 1);
    assert.equal(fields.reason, 'admission_mode_not_report');
    assert.equal(fields.admission_sellers_would_show, 0);
  });
}

// THE ADMISSION MODE, read before the stage from the recorded mode read; every call then requires `report`.
for (const [name, mode, reason, read] of [
  ['mode on', () => caseOf('admission_mode_answers.json', 'mode on'), 'admission_skipped_mode_not_report', 'on'],
  ['mode off (404)', () => caseOf('admission_mode_answers.json', 'mode off'), 'admission_skipped_mode_unreadable', 'off'],
  ['report, fail action hold', () => ({ status: 200, body: { mode: 'report', live_check_fail_action: 'hold' } }), 'admission_skipped_fail_action_not_refuse', 'report'],
  ['a 500', () => ({ status: 500, body: {} }), 'admission_skipped_mode_unreadable', 'http_status'],
  ['a body with more in it', () => ({ status: 200, body: { mode: 'report', live_check_fail_action: 'refuse', counts: 1 } }), 'admission_skipped_mode_unreadable', 'malformed'],
]) {
  test(`admission mode: ${name} skips the stage; no live admission is asked`, async () => {
    const { fields, backend } = await run({ backend: fakeBackend({ mode }) });
    assert.deepEqual([fields.outcome, fields.reason, fields.admission_mode_read], ['measured', reason, read]);
    assert.deepEqual([backend.of('mode').length, backend.of('admission').length], [1, 0]);
  });
}

test('admission mode: report and refuse run the stage; every call requires report, as the recorded request does', async () => {
  const { fields, backend } = await run();
  assert.equal(fields.admission_mode_read, 'report');
  assert.deepEqual(caseOf('admission_mode_answers.json', 'mode report').body, { live_check_fail_action: 'refuse', mode: 'report' });
  const recorded = caseOf('admission_requests.json', 'store alpha (one key)');
  assert.equal(recorded.status, 200);
  assert.ok(backend.of('admission').length >= 1);
  for (const b of backend.of('admission')) assert.equal(b.require_mode, 'report');
  assert.deepEqual(Object.keys(backend.of('admission')[0]).sort(), Object.keys(recorded.request).sort());
});

test('admission mode: a switch moved after the read (the recorded 409) ends the stage at the first call', async () => {
  const { fields, backend } = await run({ backend: fakeBackend({ admission: () => caseOf('admission_answers.json', 'on: report required is refused') }) });
  assert.equal(caseOf('admission_answers.json', 'on: report required is refused').status, 409);
  assert.equal(backend.of('admission').length, 1);
  assert.deepEqual(fields.admission_outcomes, { mode_mismatch: 1 });
  assert.equal(fields.reason, 'admission_mode_not_report');
});

test('admission: brand_listed is null in every body this lane sends, so no live check of it can pass', async () => {
  const { backend } = await run();
  assert.ok(backend.of('admission').length >= 3);
  for (const b of backend.of('admission')) assert.equal(b.door_facts.brand_listed, null);
});

test('admission: its client waits longer than the backend\'s 500 ms lock wait, and its stage longer than its client (H6)', () => {
  assert.ok(shadow.ADMISSION_CLIENT_MS > 500 + 500);
  assert.ok(shadow.CAP_MS.admission_call > shadow.ADMISSION_CLIENT_MS);
  assert.ok(shadow.CAP_MS.judge > shadow.JUDGE_CLIENT_MS && shadow.JUDGE_CLIENT_MS > shadow.JUDGE_BACKEND_MS);
  assert.ok(shadow.CAP_MS.search > 1500);
});

// ── the judge's deadline (LIVE_LANE_SHADOW_JUDGE_MS) ─────────────────────────────────────────────────────────
// Staging pass 4 (2026-12-08): with real model calls the backend's 2500 ms ran out on 51 of 57 runs.

test('judge deadline: unset, the judge is told 2500 ms, its client waits 2800 and its stage 3000, as before', () => {
  assert.deepEqual(shadow.judgeTimes({}), { backend: 2500, client: 2800, stage: 3000 });
  assert.deepEqual([shadow.JUDGE_BACKEND_MS, shadow.JUDGE_CLIENT_MS, shadow.CAP_MS.judge], [2500, 2800, 3000]);
  assert.equal(shadow.JUDGE_MS_FLAG, 'LIVE_LANE_SHADOW_JUDGE_MS');
  assert.equal(shadow.JUDGE_MS_CEILING, 12000);
});

for (const [raw, want] of [[undefined, 2500], ['', 2500], ['abc', 2500], ['-1', 2500], ['2.5', 2500], ['1e4', 2500],
  ['0', 500], ['499', 500], ['500', 500], ['10000', 10000], [' 10000 ', 10000], ['12000', 12000], ['12001', 12000],
  ['999999', 12000]]) {
  test(`judge deadline: LIVE_LANE_SHADOW_JUDGE_MS=${JSON.stringify(raw)} tells the judge ${want} ms`, () => {
    assert.deepEqual(shadow.judgeTimes({ LIVE_LANE_SHADOW_JUDGE_MS: raw }), { backend: want, client: want + 300, stage: want + 500 });
  });
}

test('judge deadline: the setting is what the backend is told, and it is on the line', async () => {
  const { fields, backend } = await run({ env: { ...ENV, LIVE_LANE_SHADOW_JUDGE_MS: '10000' } });
  assert.deepEqual(backend.of('judge').map((b) => b.deadline_ms), [10000]);
  assert.equal(fields.judge_backend_ms, 10000);
  const unset = await run();
  assert.deepEqual(unset.backend.of('judge').map((b) => b.deadline_ms), [2500]);
  assert.equal(unset.fields.judge_backend_ms, 2500);
});

test('judge deadline: the judge client\'s timer is the setting + 300 (preflight unchanged)', async () => {
  const timers = [];
  const wrapJudge = (j) => ({ ...j, judge: (body, opts) => { timers.push([Object.keys(body).length ? 'judge' : 'preflight', opts.deadlineMs]); return j.judge(body, opts); } });
  await run({ wrapJudge, env: { ...ENV, LIVE_LANE_SHADOW_JUDGE_MS: '10000' } });
  assert.deepEqual(timers, [['preflight', 700], ['judge', 10300]]);
  timers.length = 0;
  await run({ wrapJudge });
  assert.deepEqual(timers, [['preflight', 700], ['judge', 2800]]);
});

test('judge deadline: the stage gives up at the setting + 500 when the judge never answers (real time)', async () => {
  const wrapJudge = (j) => ({ ...j, judge: (body, opts) => (Object.keys(body).length ? new Promise(() => {}) : j.judge(body, opts)) });
  const t0 = Date.now();
  const { fields } = await run({ wrapJudge, env: { ...ENV, LIVE_LANE_SHADOW_JUDGE_MS: '500' } });
  const ms = Date.now() - t0;
  assert.deepEqual([fields.outcome, fields.judge_reason], ['judge_failed', 'judge_timeout']);
  assert.ok(ms >= 950 && ms < 2500, `stage bound ~1000 ms, took ${ms}`); // not the default stage's 3000
});

test('judge deadline: a run without the setting\'s stage time left ends budget_spent at the judge; the default still runs', async () => {
  const left = 9000; // less than 10000 + 500, more than the default's 3000
  const at = (c) => fakeBackend({ pointers: () => { c.advance(shadow.TOTAL_BOUND_MS - left); return caseOf('pointers_answers.json', 'on, nothing kept'); } });
  const c1 = clock();
  const long = await run({ c: c1, backend: at(c1), env: { ...ENV, LIVE_LANE_SHADOW_JUDGE_MS: '10000' } });
  assert.deepEqual([long.fields.outcome, long.fields.reason], ['budget_spent', 'judge']);
  assert.deepEqual(long.backend.of('judge'), []);
  const c2 = clock();
  const short = await run({ c: c2, backend: at(c2) });
  assert.deepEqual(short.backend.of('judge').map((b) => b.deadline_ms), [2500]);
});

// ── bounded, detached, unchanged answers ───────────────────────────────────────────────────────────────────

const never = () => new Promise(() => {});
const deafBody = async () => ({ status: 200, json: never, text: never });

test('bounded: a promise that never settles is a timeout; a late rejection is swallowed', async () => {
  assert.equal((await shadow.bounded(Date.now, 20, never)).timeout, true);
  let reject;
  const late = await shadow.bounded(Date.now, 20, () => new Promise((_, no) => { reject = no; }));
  assert.equal(late.timeout, true);
  reject(new Error('late'));
  await new Promise((r) => setImmediate(r));
  assert.equal((await shadow.bounded(Date.now, 20, () => { throw new Error('x'); })).error, true);
  assert.equal((await shadow.bounded(Date.now, 20, () => 7)).value, 7);
});

for (const [name, options, outcome] of [
  ['the search', { search: never }, 'search_failed'],
  ['lane-pointers\' preflight', { backend: { ...fakeBackend(), fetchImpl: deafBody, calls: [], of: () => [] } }, 'skipped'],
  ['a store visit', { products: oneFound({}), stage: { readDoorListing: never } }, 'none_accepted'],
]) {
  test(`never settles: ${name}: the run ends by its bound, with its line`, BUDGET_TEST, async () => {
    const b = build({ ...options, c: { now: Date.now, advance() {} } });
    const t0 = Date.now();
    const fields = await b.lane.run(input(b.c));
    assert.equal(fields.outcome, outcome, JSON.stringify(fields));
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(b.logger.lines.length, 1);
  });
}

for (const kind of ['pointers', 'judge', 'admission']) {
  test(`never settles: the ${kind} answer: the run ends by its bound, with its line`, BUDGET_TEST, async () => {
    const b = build({ c: { now: Date.now, advance() {} }, backend: fakeBackend({ [kind]: never }), products: oneFound({}),
      doors: doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf(listed())] } }),
      ...(kind === 'admission' ? {} : {}) });
    const fields = await b.lane.run(input(b.c));
    assert.ok(['pointers_failed', 'judge_failed', 'measured', 'no_match'].includes(fields.outcome), JSON.stringify(fields));
    assert.equal(b.logger.lines.length, 1);
  });
}

test('M2: a first store that never settles does not cost the second its visit', BUDGET_TEST, async () => {
  const b = build({ c: { now: Date.now, advance() {} }, doors: doorsOf({ [ALPHA]: { profile: never } }),
    backend: fakeBackend(judged([{ index: 0, verdict: 'likely', reasons: [] }])) });
  const fields = await b.lane.run(input(b.c));
  assert.equal(fields.door_visits, 2);
  assert.equal(fields.door_ok, 1);
  assert.equal(fields.outcome, 'measured');
});

for (const [name, at, outcome, reason] of [['pointers', 'door', 'budget_spent', 'pointers'], ['judge', 'pointers', 'budget_spent', 'judge']]) {
  test(`the total bound: no ${name} stage starts once it is spent`, async () => {
    const c = clock();
    const late = at === 'door'
      ? { stage: { readDoorListing: async (r) => { const out = await readSellerDoorListing(r, { env: ENV, relayFetchFromEnv: fakeRelay(doorsOf()).relayFetchFromEnv, now: c.now }); c.advance(shadow.TOTAL_BOUND_MS); return out; } }, products: oneFound({}) }
      : { backend: fakeBackend({ pointers: () => { c.advance(shadow.TOTAL_BOUND_MS); return caseOf('pointers_answers.json', 'on, nothing kept'); } }) };
    const { fields, backend } = await run({ c, ...late });
    assert.equal(fields.outcome, outcome);
    assert.equal(fields.reason, reason);
    assert.deepEqual(backend.of(name), []);
  });
}

test('the total bound: no store is visited once it is spent', async () => {
  const c = clock();
  const { fields, hops } = await run({ c, search: () => { c.advance(shadow.TOTAL_BOUND_MS); return okSearch(PRODUCTS()); } });
  assert.deepEqual([hops.length, fields.door_visits], [0, 0]);
  assert.deepEqual(fields.door_not_visited, { budget: 2 });
});

test('a hostile anchor is one error line, never an exception', async () => {
  const b = build();
  const fields = await b.lane.run(input(b.c, { anchor: { get title() { throw new Error('Zqbrand'); } } }));
  assert.equal(fields.outcome, 'error');
  assert.equal(Object.keys(fields)[0], 'brand_search_time');
  assert.equal(JSON.stringify(b.logger.lines).includes('Zqbrand'), false);
});

test('clients that cannot be built are one error line, with its first field and words', async () => {
  const logger = captureLogger();
  const lane = createGetOffersLiveLane({ env: ENV, logger, now: clock().now, stageClients: () => { throw new Error('Zqbrand'); } });
  const fields = await lane.run(input(clock()));
  assert.equal(fields.outcome, 'error');
  assert.equal(Object.keys(logger.lines[0].fields)[0], 'brand_search_time');
  assert.ok(logger.lines[0].msg.startsWith('brand_search_time: not_measured'));
  assert.equal(JSON.stringify(logger.lines).includes('Zqbrand'), false);
});

test('a logger that throws changes nothing', async () => {
  const b = build({ logger: { info() { throw new Error('x'); }, warn() { throw new Error('x'); } } });
  assert.equal((await b.lane.run(input(b.c))).outcome, 'measured');
});

const OFFERS = () => [{ merchant_id: 'm_a', merchant_name: 'Store A', price: 25, currency: 'USD', availability: 'in_stock', in_stock: true,
  url: ANCHOR.url, source: { title: ANCHOR.title, brand: ANCHOR.brand, variant_id: '111', image_url: ANCHOR.image_url } }];
const CALL = { product_id: SIG, market: 'US' };
const flush = async () => { for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r)); };

for (const serve of [undefined, 'off', 'shadow', 'SHADOW']) {
  for (const stages of [undefined, '', 'full', 'FULL', 'on']) {
    test(`the answer is byte-identical with LIVE_LANE_SERVE=${serve} LIVE_LANE_SHADOW_STAGES=${stages}`, async () => {
      liveLane.resetModeWarningsForTest();
      const deps = { now: () => START, fetchOffers: async () => ({ offers: OFFERS(), product_group_id: 'pg_1' }) };
      const want = JSON.stringify(await makeGetOffers(deps)(CALL));
      const b = build({ env: { ...ENV, LIVE_LANE_SERVE: serve, LIVE_LANE_SHADOW_STAGES: stages, LIVE_LANE_SAMPLE: '1' } });
      const got = await runOnPartnerDoor({ door: 'mcp', synthetic: false, startedAtMs: START }, () => makeGetOffers({ ...deps, liveLane: b.lane })(CALL));
      assert.equal(JSON.stringify(got), want);
      await flush();
      assert.equal(JSON.stringify(got), want, 'still the same after the lane ran');
      if (String(serve).toLowerCase() !== 'shadow') assert.deepEqual([b.searches.length, b.hops.length, b.backend.calls.length], [0, 0, 0]);
    });
  }
}

test('through makeGetOffers: the answer is handed back before anything starts, then the five stages run for its product key', async () => {
  const b = build({ env: { ...ENV, LIVE_LANE_SAMPLE: '1' } });
  const lane = createGetOffersLiveLane({ catalogLane: b.catalogLane, env: { ...ENV, LIVE_LANE_SAMPLE: '1' }, now: b.c.now, logger: b.logger, random: () => 0,
    doorCall: partnerDoorCall, hasInvokeContext: () => true, requestId: () => 'req-1' });
  const done = [];
  const spy = { ...lane, observe: (x) => { const r = lane.observe(x); done.push(x, r); return r; } };
  await runOnPartnerDoor({ door: 'mcp', synthetic: false, startedAtMs: START }, () => makeGetOffers({ now: () => START, liveLane: spy,
    fetchOffers: async () => ({ offers: OFFERS(), product_group_id: 'pg_1' }) })(CALL));
  assert.deepEqual([b.searches.length, b.backend.calls.length], [0, 0]);
  assert.equal(done[0].productKey, SIG);
  assert.equal(done[0].partnerAnchor, false);
  const fields = await done[1].done;
  assert.equal(fields.event, 'get_offers_live_lane_shadow_full');
  assert.equal(fields.outcome, 'skipped', 'no clients were given to this lane');
});

test('through makeGetOffers: an unresolved partner input runs on its three fields; its gtin and link go nowhere', async () => {
  const b = build({ env: { ...ENV, LIVE_LANE_SAMPLE: '1' } });
  const answer = { offers: [], product_group_id: null, subject_resolution: { by: 'product', status: 'unresolved' }, input: {},
    partner_anchor: { gtin: '00012345678905', product_url: 'https://zq-partner.invalid/p/zqlinkword', product: { ...PARTNER_TEXT } } };
  await runOnPartnerDoor({ door: 'mcp', synthetic: false, startedAtMs: START }, () => makeGetOffers({ now: () => START, liveLane: b.lane,
    partnerInputEnabled: () => true, fetchOffers: async () => answer })({ product: { ...PARTNER_TEXT }, market: 'US' }));
  await flush();
  assert.equal(b.logger.lines.length, 1);
  assert.equal(b.logger.lines[0].fields.anchor_kind, 'partner');
  assert.equal(b.searches.length, 1);
  assert.deepEqual(b.backend.of('judge')[0].anchor, { source: 'partner_input', ...PARTNER_TEXT });
  const everything = JSON.stringify([b.searches, b.backend.calls, b.hops, b.logger.lines]);
  for (const w of ['00012345678905', 'zqlinkword', 'zq-partner']) assert.equal(everything.includes(w), false, w);
  for (const h of b.hops) for (const w of PARTNER_WORDS) assert.equal(String(h.raw || '').includes(w), false, w);
});


// ── the review of ab095e530 ─────────────────────────────────────────────────────────────────────────────────

test('the catalog lane\'s own read: off, withheld or capped is said without taking anything; shadow and ready is null', () => {
  const lane = (env) => catalog.createShopifyGlobalCatalogLane({ startJitter: () => 0, env, logger: captureLogger(), now: () => START, random: () => 0.99,
    search: async () => { throw new Error('never called'); } });
  assert.equal(lane({ SHOPIFY_GLOBAL_CATALOG_LANE: 'off' }).liveSearchRefusal(), 'catalog_lane_off');
  assert.equal(lane({}).liveSearchRefusal(), 'catalog_lane_off');
  assert.equal(lane({ SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: 'none' }).liveSearchRefusal(), 'query_withheld');
  const ready = lane({ SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow' });
  assert.equal(ready.liveSearchRefusal(), null);
  assert.equal(ready.liveSearchRefusal(), null, 'asking twice takes no token');
});

// F1: a partner line's brand is its own spelling; the grant covers the judge and the search only, not the admission.
test('a partner line never reaches the seller admission, even with a brand spelled its own way', async () => {
  const text = { ...PARTNER_TEXT, brand: 'ZQBRAND®' };
  const { fields, backend } = await run({}, { partnerAnchor: true, anchor: null, productKey: null, partnerText: text });
  assert.deepEqual([fields.outcome, fields.reason], ['measured', 'admission_skipped_partner_anchor']);
  assert.deepEqual([backend.of('mode').length, backend.of('admission').length], [0, 0]);
  assert.equal(backend.of('judge').length, 1, 'the judge was asked');
  for (const call of backend.calls.filter((x) => x.kind !== 'judge')) {
    for (const w of ['ZQBRAND', ...PARTNER_WORDS]) assert.equal(JSON.stringify(call.body || {}).includes(w), false, `${call.kind}: ${w}`);
  }
});

// F2: a link, an email, a member id or a GTIN typed inside a field goes nowhere.
test('the partner scrub drops links, emails, member ids and GTINs typed inside a field, and keeps product words', () => {
  const { scrubPartnerText } = shadow;
  const dirty = 'Zqpartnerline Glow Serum zq-partner.invalid/p?member=ab12 jane@zq-mail.invalid 00012345678905';
  assert.deepEqual(scrubPartnerText(dirty), { text: 'Zqpartnerline Glow Serum', dropped: 3 });
  for (const drop of ['https://zq.invalid/p', 'www.zq-shop.com', 'zq-shop.com/products/x', '/products/x', 'x?y', 'member=1', 'a@b',
    '12345678', 'ab12cd34ef56gh']) {
    assert.equal(scrubPartnerText(`Glow ${drop}`).text, 'Glow', drop);
  }
  for (const keep of ['30ml/1oz', '#21', '1.7oz', 'No.5', 'e.l.f.', 'Dr.Jart+', 'SPF50', 'Red / Gold', '2-in-1', '1234567'.slice(0, 6)]) {
    assert.equal(scrubPartnerText(`Glow ${keep}`).text, `Glow ${keep}`, keep);
  }
  assert.deepEqual(scrubPartnerText(null), { text: null, dropped: 0 });
});

test('a partner line with a link, an email and a GTIN in its title: none of them is in the search or the judge anchor', async () => {
  const text = { ...PARTNER_TEXT, title: 'Zqpartnerline Glow Serum zq-partner.invalid/p?member=ab12 jane@zq-mail.invalid 00012345678905' };
  const { fields, backend, searches } = await run({}, { partnerAnchor: true, anchor: null, productKey: null, partnerText: text });
  assert.equal(fields.partner_tokens_dropped, 3);
  const sent = JSON.stringify([searches.map((x) => x.args), backend.calls.map((x) => x.body)]);
  for (const w of ['zq-partner', 'member', 'jane', 'zq-mail', '00012345678905', '@']) assert.equal(sent.includes(w), false, w);
  assert.equal(backend.of('judge')[0].anchor.title, 'Zqpartnerline Glow Serum');
  assert.ok(JSON.stringify(fields).includes('zq-') === false, 'the line carries no token');
});

test('a partner title that is nothing but a link is no text: nothing is spent', async () => {
  const { fields, backend, searches } = await run({}, { partnerAnchor: true, anchor: null, productKey: null,
    partnerText: { ...PARTNER_TEXT, title: 'https://zq-partner.invalid/p' } });
  assert.deepEqual([fields.outcome, fields.reason, backend.calls.length, searches.length], ['skipped', 'partner_no_text', 0, 0]);
});

// F3: the stop dial is read before every outbound call, not only at the doors.
for (const [name, at, after] of [
  ['during the preflight', 'judgeReady', ['search', 'pointers', 'judge', 'mode', 'admission']],
  ['during lane-pointers', 'pointers', ['judge', 'mode', 'admission']],
  ['during the judge', 'judge', ['mode', 'admission']],
  ['during the mode read', 'mode', ['admission']],
]) {
  test(`stop dial set ${name}: no call after it, the run ends stopped`, async () => {
    const env = { ...ENV };
    const set = (inner) => async (...args) => { env.LIVE_LANE_STOP = 'stop'; return inner(...args); };
    const over = {
      judgeReady: () => caseOf('judge_answers.json', 'the preflight in shadow'),
      pointers: () => caseOf('pointers_answers.json', 'on, nothing kept'),
      judge: () => caseOf('judge_answers.json', JUDGED),
      mode: () => caseOf('admission_mode_answers.json', 'mode report'),
    };
    over[at] = set(over[at]);
    const { fields, backend, searches } = await run({ env, backend: fakeBackend(over) });
    assert.deepEqual([fields.outcome, fields.reason], ['stopped', 'stop_dial']);
    const kinds = backend.calls.map((x) => x.kind);
    for (const k of after) {
      if (k === 'search') assert.equal(searches.length, 0, 'no search');
      else assert.equal(kinds.includes(k), false, k);
    }
  });
}

test('stop dial set during the first admission call: no second call', async () => {
  const env = { ...ENV };
  const { fields, backend } = await run({ env, backend: fakeBackend({ admission: async () => { env.LIVE_LANE_STOP = 'stop'; return caseOf('admission_answers.json', UNKNOWN_SELLER); } }) });
  assert.deepEqual([fields.outcome, fields.reason], ['stopped', 'stop_dial']);
  assert.equal(backend.of('admission').length, 1);
});

// F4: at most MAX_RUNS_IN_FLIGHT five-stage runs at once in a process.
test('runs in flight are capped: one past the cap starts nothing, and the cap frees when they end', async () => {
  assert.equal(shadow.MAX_RUNS_IN_FLIGHT, 2);
  let release;
  const held = new Promise((r) => { release = r; });
  // One lane each: one catalog lane's own rate cap would refuse the second search before the run cap is reached.
  const lanes = [0, 1, 2].map(() => build({ backend: fakeBackend({ judge: async () => { await held; return caseOf('judge_answers.json', JUDGED); } }) }));
  const first = lanes[0].lane.run(input(lanes[0].c, { requestId: 'req-a' }));
  const second = lanes[1].lane.run(input(lanes[1].c, { requestId: 'req-b' }));
  const third = await lanes[2].lane.run(input(lanes[2].c, { requestId: 'req-c' }));
  assert.equal(lanes[2].backend.calls.length, 0, 'it spent nothing');
  assert.deepEqual([third.outcome, third.reason], ['skipped', 'runs_in_flight_cap']);
  release();
  await Promise.all([first, second]);
  const b2 = build();
  assert.equal((await b2.lane.run(input(b2.c))).outcome, 'measured', 'the cap is free again');
});

// F5 / M15: the whole run is bounded at 20 s whatever the stages took, the bound stated here, not read from the module.
test('the whole run: 20 s from its start, so a slow preflight leaves no time to search and nothing after it starts', async () => {
  const c = clock();
  const slow = fakeBackend({ judgeReady: () => { c.advance(19_000); return caseOf('judge_answers.json', 'the preflight in shadow'); } });
  const { fields, hops, searches, backend } = await run({ c, backend: slow });
  assert.deepEqual([fields.outcome, fields.reason], ['budget_spent', 'search']);
  assert.deepEqual([searches.length, hops.length], [0, 0]);
  assert.deepEqual(backend.calls.map((x) => x.kind), ['pointersReady', 'judgeReady']);
  assert.ok(fields.total_ms <= 20_000);
});

// M16: a stage's own bound is never longer than the time the run has left.
test('a stage is cut at the time the run has left, not at its own longer cap', async () => {
  const c = clock();
  const r = shadow.newRun({ now: c.now }, {});
  c.advance(19_970);
  const t0 = Date.now();
  const out = await r.bounded(5_000, () => new Promise(() => {}));
  assert.equal(out.timeout, true);
  assert.ok(Date.now() - t0 < 1_000, `cut after ${Date.now() - t0} ms`);
});

// M21: a resolved partner line hands none of its words, even when the backend echoed its product text.
test('through makeGetOffers: a RESOLVED partner line with product text hands no partner text', async () => {
  const b = build({ env: { ...ENV, LIVE_LANE_SAMPLE: '1' } });
  const seen = [];
  const spy = { ...b.lane, observe: (x) => { seen.push(x); return { reason: 'scheduled' }; } };
  const answer = { offers: OFFERS(), product_group_id: 'pg_1', subject_resolution: { by: 'gtin', status: 'resolved' }, input: { product_id: SIG },
    partner_anchor: { gtin: '00012345678905', product: { ...PARTNER_TEXT } } };
  await runOnPartnerDoor({ door: 'mcp', synthetic: false, startedAtMs: START }, () => makeGetOffers({ now: () => START, liveLane: spy,
    partnerInputEnabled: () => true, fetchOffers: async () => answer })({ gtin: '00012345678905', market: 'US' }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].partnerText, null);
  assert.equal(seen[0].partnerAnchor, false);
});

test('nothing in the five-stage modules writes or opens a transport of its own', () => {
  for (const rel of ['getOffersLiveShadow.js', 'identityLaneClient.js', 'liveListingRules.js', 'liveShadowReport.js']) {
    const src = fs.readFileSync(path.join(__dirname, '../src/services/liveLane', rel), 'utf8');
    const specs = [...src.matchAll(/(?:require\(\s*|from\s+|import\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.equal(/(^|[/:])(fs|https?|net|tls|dns|axios|undici|db|pg|redis|ioredis|firestore|cache|priceCache|publicReadCache|stateStore|kvStore)(\.js|\.cjs)?$/i.test(spec), false, `${rel} imports ${spec}`);
    }
    assert.equal(/\b(writeFile|appendFile|createWriteStream|INSERT\s+INTO)/i.test(src), false, rel);
    assert.equal(/lane-intake|full-checks|fullChecks\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), false, rel);
  }
});

// RULES FIRST (backend services/identity_rules_first.py): the backend's own recorded answers in modes only and shadow.
test('judge: rules first only: rules:text and rules:unclear are counted by their own names, and its counts are logged', async () => {
  const recorded = caseOf('judge_answers.json', 'rules first only: the brand\'s own domain settles, the other is unclear, no model call');
  assert.deepEqual(recorded.body.results.map((r) => r.reasons), [['rules:text', 'unknown:image'], ['rules:unclear']]);
  const backend = fakeBackend({ judge: () => recorded });
  const { fields } = await run({ backend });
  assert.deepEqual(fields.verdict_reasons, { 'rules:text': 1, 'unknown:image': 1, 'rules:unclear': 1 });
  assert.deepEqual(fields.rules_first, { mode: 'only', settled_gtin: 0, settled_text: 1, unclear: 1,
    settled_text_own_domain: 1, settled_text_stated_brand: 0, settled_gtin_cores_differ: 0 });
});

test('judge: rules first shadow: the agents\' verdicts on the settled pairs are logged beside the counts', async () => {
  const recorded = caseOf('judge_answers.json', 'rules first shadow: every pair still goes to the agents, the sceptic says different');
  const backend = fakeBackend({ judge: () => recorded });
  const { fields } = await run({ backend });
  assert.deepEqual(fields.rules_first, { mode: 'shadow', settled_gtin: 0, settled_text: 1, unclear: 1,
    settled_text_own_domain: 1, settled_text_stated_brand: 0, settled_gtin_cores_differ: 0,
    agents_on_settled: { confirmed: 0, likely: 0, not_shown: 1, missing: 0 } });
});

test('judge: no rules_first in the answer (its switch off) logs null; an unknown mode or a bad count is never logged as given', async () => {
  const body = (rf) => ({ status: 200, body: { judge_version: 'v1', mode: 'shadow', deadline_hit: false,
    results: [{ index: 0, verdict: 'not_shown', reasons: ['rules:gtin', 'rules:other', 'rules:', 'rules:text:x'] }],
    ...(rf === undefined ? {} : { rules_first: rf }) } });
  for (const [rf, want] of [
    [undefined, null],
    [{ mode: 'off', settled_gtin: 1, settled_text: 0, unclear: 0 }, null],
    [{ mode: 'Only', settled_gtin: 1 }, null],
    ['only', null],
    [{ mode: 'on', settled_gtin: -1, settled_text: 1.5, unclear: 'x' }, { mode: 'on', settled_gtin: null, settled_text: null, unclear: null, settled_text_own_domain: null, settled_text_stated_brand: null, settled_gtin_cores_differ: null }],
    [{ mode: 'on', settled_gtin: 2, settled_text: 1001, unclear: 3, note: 'zq title' }, { mode: 'on', settled_gtin: 2, settled_text: null, unclear: 3, settled_text_own_domain: null, settled_text_stated_brand: null, settled_gtin_cores_differ: null }],
    [{ mode: 'shadow', settled_gtin: 0, settled_text: 0, unclear: 0, agents_on_settled: { likely: 2, other: 5, confirmed: 'x' } },
      { mode: 'shadow', settled_gtin: 0, settled_text: 0, unclear: 0, settled_text_own_domain: null, settled_text_stated_brand: null, settled_gtin_cores_differ: null,
        agents_on_settled: { confirmed: 0, likely: 2, not_shown: 0, missing: 0 } }],
    [{ mode: 'only', settled_gtin: 1, settled_text: 2, unclear: 0, settled_text_own_domain: 1, settled_text_stated_brand: 1,
      settled_gtin_cores_differ: 1001 },
    { mode: 'only', settled_gtin: 1, settled_text: 2, unclear: 0, settled_text_own_domain: 1, settled_text_stated_brand: 1,
      settled_gtin_cores_differ: null }],
  ]) {
    const backend = fakeBackend({ judge: () => body(rf) });
    const { fields } = await run({ backend });
    assert.deepEqual(fields.rules_first, want, JSON.stringify(rf));
    assert.deepEqual(fields.verdict_reasons, { 'rules:gtin': 1, other: 3 });
  }
});

// GROUNDING FLOOR (backend IDENTITY_REQUEST_JUDGE_GROUNDING_FLOOR): the backend's own answers under shadow and on. The
// fixture is written by the backend's route test (tests/test_identity_request_judge_route.py,
// test_the_floor_answers_and_the_gateway_contract_fixture) and copied here byte for byte; the backend test fails when its
// answer drifts from the file, so a contract change re-pins both. Results: #0 grounded likely, #1 cores under half
// (cause_text), #2 an agent left the line unknown (cause_agent), #3 the size veto.
const FLOOR_FIXTURE = path.join(FIXTURES, 'identity_request_judge_grounding_floor.backend.json');
const FLOOR_SHA256 = 'faa1681d7a049f4191c854f1fd1fe4c5b4338053ddbcd488dcf2bc55298c3cab';
const FLOOR_BACKEND_COMMIT = '06ae6429d40a3467b492b20f705d1751e003c17d'; // pivota-backend, the commit that wrote it
const FLOOR = JSON.parse(fs.readFileSync(FLOOR_FIXTURE, 'utf8'));
/** The backend's answer for one mode, its results re-indexed onto the candidates sent: `pick(candidate)` -> result #. */
const floorAnswer = (mode, pick) => (body) => ({ status: 200, body: { ...FLOOR[mode],
  results: body.candidates.map((c, index) => ({ ...FLOOR[mode].results[pick(c, index)], index })) } });

test('grounding floor: the fixture is the backend\'s, byte for byte', () => {
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(FLOOR_FIXTURE)).digest('hex'), FLOOR_SHA256);
  assert.match(FLOOR_BACKEND_COMMIT, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(FLOOR).sort(), ['on', 'shadow']);
});

for (const [mode, token, verdict] of [['shadow', 'floor:would_drop', 'likely'], ['on', 'floor:ungrounded', 'not_shown']]) {
  test(`grounding floor ${mode}: ${token} is counted by its own name and the summary is logged as the backend sent it`, async () => {
    const backend = fakeBackend({ judge: floorAnswer(mode, (_c, i) => i) }); // the backend's first results, as answered
    const { fields } = await run({ backend });
    const sent = backend.of('judge')[0].candidates.length;
    assert.ok(sent >= 3, 'the run sends at least the three judged pairs');
    assert.equal(fields.verdict_reasons[token], 2);
    assert.equal(fields.verdict_reasons.other, undefined, 'no floor token reads as other');
    assert.equal(fields[`verdict_${verdict}`] >= 2, true);
    assert.deepEqual(fields.grounding_floor, FLOOR[mode].grounding_floor);
    assert.deepEqual(fields.grounding_floor, { mode, checked: 3, would_drop: mode === 'shadow' ? 2 : 0,
      dropped: mode === 'on' ? 2 : 0, cause_text: 1, cause_agent: 1 });
  });
}

test('grounding floor on: a floored expected seller reads not_shown:floor in the recall eval; shadow leaves it likely', async () => {
  const floored = (c) => (c.host === ALPHA ? 1 : 0);
  const on = await run({ env: EVAL_JUDGE, backend: fakeBackend({ judge: floorAnswer('on', floored) }) }, { evalExpect: expectOf(ALPHA) });
  assert.equal(on.fields.eval.stage, 'not_shown:floor');
  assert.equal(on.fields.eval.matched_expected, 0);
  const shadow = await run({ env: EVAL_JUDGE, backend: fakeBackend({ judge: floorAnswer('shadow', floored) }) }, { evalExpect: expectOf(ALPHA) });
  assert.equal(shadow.fields.eval.stage, 'likely');
  const alphas = shadow.backend.of('judge')[0].candidates.filter((c) => c.host === ALPHA).length;
  assert.ok(alphas >= 1);
  assert.equal(shadow.fields.eval.matched_expected, alphas); // every ALPHA pair stays likely in shadow
});

test('grounding floor: absent (its switch off) logs null; an unknown mode or a bad count is never logged as given', async () => {
  const body = (gf) => ({ status: 200, body: { judge_version: 'v1', mode: 'shadow', deadline_hit: false,
    results: [{ index: 0, verdict: 'not_shown', reasons: ['floor:ungrounded', 'floor:would_drop', 'floor:', 'floor:other',
      'floor:ungrounded:x', 'Floor:ungrounded'] }],
    ...(gf === undefined ? {} : { grounding_floor: gf }) } });
  const nulls = { checked: null, would_drop: null, dropped: null, cause_text: null, cause_agent: null };
  for (const [gf, want] of [
    [undefined, null],
    [null, null],
    ['on', null],
    [{ mode: 'off', checked: 1 }, null],
    [{ mode: 'On', checked: 1 }, null],
    [{ mode: 'only', checked: 1 }, null],
    [{ mode: 'on', checked: -1, would_drop: 1.5, dropped: 'x', cause_text: 1001, note: 'zq title' }, { mode: 'on', ...nulls }],
    [{ mode: 'shadow', checked: 4, would_drop: 2, dropped: 0, cause_text: 1, cause_agent: 1, extra: 9 },
      { mode: 'shadow', checked: 4, would_drop: 2, dropped: 0, cause_text: 1, cause_agent: 1 }],
  ]) {
    const backend = fakeBackend({ judge: () => body(gf) });
    const { fields } = await run({ backend });
    assert.deepEqual(fields.grounding_floor, want, JSON.stringify(gf));
    assert.deepEqual(fields.verdict_reasons, { 'floor:ungrounded': 1, 'floor:would_drop': 1, other: 4 });
  }
});

test('grounding floor: the recorded answers without it (the backend\'s switch off) log grounding_floor null', async () => {
  const { fields } = await run();
  assert.equal(fields.grounding_floor, null);
  assert.equal(Object.keys(fields.verdict_reasons).some((k) => k.startsWith('floor:')), false);
});

// ── the recall test's expected sellers (Phase A; src/services/liveLane/evalExpect.js) ────────────────────────────
// A run handed an eval set says, as ONE code, how far the furthest expected seller got, and four counts. The set changes
// nothing else: the same calls, bodies and headers go out, and the line is the same but for `eval` (and, with the eval
// judge off, the run ends before the judge). The line names no host.

const { canonicalExpect } = require('../src/services/liveLane/evalExpect');
const expectOf = (...domains) => canonicalExpect(domains).set;
const EVAL_JUDGE = Object.freeze({ ...ENV, LIVE_LANE_EVAL_JUDGE: 'on' });
const likelyAll = () => fakeBackend({
  judge: (body) => ({ status: 200, body: { mode: 'shadow', results: body.candidates.map((_, index) => ({ index, verdict: 'likely', reasons: [] })) } }) });

test('eval: no set, no `eval` (null) and nothing changes', async () => {
  const { fields } = await run();
  assert.equal(fields.eval, null);
  assert.equal(fields.outcome, 'measured');
});

test('eval: with the eval judge on, the set changes no call, body, header, store hop or field but `eval`', async () => {
  const strip = (f) => { const { eval: _e, total_ms: _t, ...rest } = f; return rest; };
  const plain = await run({ env: EVAL_JUDGE });
  const withSet = await run({ env: EVAL_JUDGE }, { evalExpect: expectOf(ALPHA, BETA) });
  assert.deepEqual(withSet.backend.calls, plain.backend.calls);
  // Each store hop as sent, its JSON-RPC id aside (a fresh uuid per call).
  const hopOf = (h) => { const o = JSON.parse(h.raw); const b = o.body_b64 ? JSON.parse(Buffer.from(o.body_b64, 'base64').toString('utf8')) : null;
    if (b) delete b.id; return { ...o, body_b64: b }; };
  assert.deepEqual(withSet.hops.map(hopOf), plain.hops.map(hopOf));
  assert.deepEqual(withSet.searches, plain.searches);
  assert.deepEqual(strip(withSet.fields), strip(plain.fields));
  assert.notEqual(withSet.fields.eval, null);
  const text = JSON.stringify([withSet.backend.calls, withSet.hops, withSet.searches]);
  assert.equal(/eval|expect/i.test(text.replace(/"evaluat/gi, '')), false, 'no outbound call names the set');
});

test('eval: by default (LIVE_LANE_EVAL_JUDGE unset or anything but on) the run ends before the judge', async () => {
  for (const value of [undefined, '', 'yes', 'true', 'off']) {
    const env = value === undefined ? ENV : { ...ENV, LIVE_LANE_EVAL_JUDGE: value };
    const { fields, backend } = await run({ env }, { evalExpect: expectOf(ALPHA) });
    assert.equal(fields.outcome, 'measured', String(value));
    assert.equal(fields.reason, 'eval_judge_off');
    assert.deepEqual(backend.of('judge'), [], 'no judge pass');
    assert.deepEqual(fields.eval, { expected: 1, expected_in_search: 1, stage: 'accepted_not_judged', matched_expected: 0, matched_unexpected: 0, link_host: null });
  }
  // A run with no set is not affected by the eval judge switch.
  const { fields } = await run({ env: ENV });
  assert.equal(fields.reason, null);
  assert.equal(fields.judge_reason, 'ok');
});

test('eval: judged likely, with the matches split expected / unexpected', async () => {
  const { fields } = await run({ env: EVAL_JUDGE, backend: likelyAll() }, { evalExpect: expectOf(BETA) });
  assert.deepEqual(fields.eval, { expected: 1, expected_in_search: 1, stage: 'likely', matched_expected: 1, matched_unexpected: 2, link_host: null });
});

test('eval: the recorded verdicts (two likely, one not shown on its size) read as the furthest seller\'s', async () => {
  const { fields } = await run({ env: EVAL_JUDGE }, { evalExpect: expectOf(ALPHA) });
  assert.equal(fields.eval.stage, 'likely');
  assert.equal(fields.eval.matched_expected + fields.eval.matched_unexpected, 2);
});

test('eval: judged not shown names the first reason\'s kind', async () => {
  const backend = fakeBackend({
    judge: (body) => ({ status: 200, body: { mode: 'shadow', results: body.candidates.map((_, index) => ({ index, verdict: 'not_shown', reasons: ['veto:size'] })) } }) });
  const { fields } = await run({ env: EVAL_JUDGE, backend }, { evalExpect: expectOf(ALPHA) });
  assert.equal(fields.eval.stage, 'not_shown:veto');
  assert.equal(fields.eval.matched_expected, 0);
});

test('eval: a seller the search never named is search_miss', async () => {
  const { fields } = await run({}, { evalExpect: expectOf('zq-gamma.invalid') });
  assert.deepEqual(fields.eval, { expected: 1, expected_in_search: 0, stage: 'search_miss', matched_expected: 0, matched_unexpected: 0, link_host: null });
});

test('eval: a seller the answer already served is already_served', async () => {
  const { fields } = await run({}, { evalExpect: expectOf(ALPHA), servedOffers: [{ url: `https://${ALPHA}/products/x` }] });
  assert.equal(fields.eval.stage, 'already_served');
  assert.equal(fields.eval.expected_in_search, 1);
});

test('eval: a seller past the store cap is cut_before_door', async () => {
  const names = ['zq-a1.invalid', 'zq-a2.invalid', 'zq-a3.invalid', 'zq-a4.invalid'];
  const products = names.map((h, i) => catalogProduct(h, h, [String(4000 + i)]));
  const doors = Object.fromEntries(names.map((h) => [h, { profile: [404, {}] }]));
  const { fields } = await run({ products, doors }, { evalExpect: expectOf('zq-a4.invalid') });
  assert.equal(fields.eval.stage, 'cut_before_door');
  const first = await run({ products, doors }, { evalExpect: expectOf('zq-a1.invalid') });
  assert.match(first.fields.eval.stage, /^door_unread:[a-z0-9_]+$/);
});

test('eval: a store that answered 429 is door_unread with its skip code; stopped later, door_not_visited', async () => {
  const doors = doorsOf({ [BETA]: { profile: [429, {}] } });
  const gate = createDoorGate({ env: () => ENV, now: clock().now });
  const { fields } = await run({ doors, gate }, { evalExpect: expectOf(BETA) });
  assert.equal(fields.eval.stage, 'door_unread:door_stopped_429_403');
  const again = await run({ doors, gate }, { evalExpect: expectOf(BETA) });
  assert.match(again.fields.eval.stage, /^door_not_visited:[a-z0-9_]+$/);
});

test('eval: a listing refused at the door is door_refused with its code', async () => {
  const { fields } = await run(alphaOnly(listed({ availability: { available: false } })), { evalExpect: expectOf(ALPHA) });
  assert.equal(fields.eval.stage, 'door_refused:not_in_stock');
});

test('eval: a candidate blocked by lane-pointers is pointers_blocked', async () => {
  const backend = fakeBackend({ pointers: (body) => ({ status: 200, body: { mode: 'on', pointers: [], blocked: body.candidates } }) });
  const { fields } = await run({ backend }, { evalExpect: expectOf(ALPHA) });
  assert.equal(fields.eval.stage, 'pointers_blocked');
});

test('eval: the furthest of several expected sellers is the one reported', async () => {
  const { fields } = await run({}, { evalExpect: expectOf('zq-gamma.invalid', ALPHA) });
  assert.equal(fields.eval.stage, 'accepted_not_judged');
  assert.equal(fields.eval.expected, 2);
  assert.equal(fields.eval.expected_in_search, 1);
});

test('eval: a seller known by its platform host matches the store read there', async () => {
  const { fields } = await run({}, { evalExpect: expectOf(BETA_PLATFORM) });
  assert.equal(fields.eval.expected_in_search, 1);
  assert.equal(fields.eval.stage, 'accepted_not_judged');
});

test('eval: the line carries no host, domain, title or price of an expected seller', async () => {
  const { fields, logger } = await run({ env: EVAL_JUDGE }, { evalExpect: expectOf(ALPHA, BETA, BETA_PLATFORM) });
  const text = JSON.stringify([fields, logger.lines]);
  for (const s of [ALPHA, BETA, BETA_PLATFORM, 'zq-alpha', 'zq-beta', ...SENTINELS]) assert.equal(text.includes(s), false, s);
});

test('eval: observe reads the set from the injected getter, for the five stages only', async () => {
  // The getter is read inside observe; P1 (stages not full) never reads it.
  const reads = { n: 0 };
  const lane = createGetOffersLiveLane({ env: { LIVE_LANE_SERVE: 'shadow' }, now: () => START, schedule: () => {}, random: () => 0,
    hasInvokeContext: () => true, doorCall: () => null, evalExpect: () => { reads.n += 1; return expectOf(ALPHA); } });
  lane.observe({ anchor: ANCHOR, market: 'US' });
  assert.equal(reads.n, 0, 'P1 never reads the set');
  const full = createGetOffersLiveLane({ env: ENV, now: () => START, schedule: () => {}, random: () => 0,
    hasInvokeContext: () => true, doorCall: () => null, evalExpect: () => { reads.n += 1; throw new Error('x'); } });
  assert.equal(full.observe({ anchor: ANCHOR, market: 'US' }).reason, 'scheduled', 'a getter that throws is no set');
  assert.equal(reads.n, 1);
});

// ── the shade (src/services/liveLane/evalExpect.js, THE SHADE; 2026-12-10) ──────────────────────────────────────
// With a shade named, the line gains `shade` (the expected sellers' best listing relation) and two store counts. Without
// one, the line is exactly as before (the tests above). The shade and the titles never leave the run.

const { canonicalShade, shadeRelation } = require('../src/services/liveLane/evalExpect');

test('shade: the relation of a variant title to a shade', () => {
  const s = canonicalShade('Fenty Glow');
  assert.equal(shadeRelation('Fenty Glow', s), 'exact');
  assert.equal(shadeRelation('FENTY GLOW / 9 ml', s), 'exact');
  assert.equal(shadeRelation('Fenty Glow™ / 9 ml', s), 'exact', 'a mark in the title is no letter');
  assert.equal(shadeRelation('Fenty Glow® Shimmer', s), 'in_title');
  assert.equal(shadeRelation('9 ml - Fenty Glow', s), 'exact');
  assert.equal(shadeRelation('Fenty Glow Shimmer', s), 'in_title');
  assert.equal(shadeRelation('Fenty Glowy', s), 'other', 'a word, not a prefix');
  assert.equal(shadeRelation('Hot Chocolit', s), 'other');
  assert.equal(shadeRelation('', s), 'variant_title_missing');
  assert.equal(shadeRelation(null, s), 'variant_title_missing');
  for (const bad of [null, '', ' ', 5, 'z'.repeat(65), 'https://zq.invalid/x', 'a<b', '-lead']) assert.equal(canonicalShade(bad), null, String(bad));
  assert.equal(canonicalShade('No. 5 Rose & Gold'), 'no 5 rose gold');
});

test('shade: named and matched exactly at the expected seller; stores counted, any seller', async () => {
  const { fields } = await run({}, { evalExpect: expectOf(ALPHA), evalShade: canonicalShade('30 ml') });
  assert.deepEqual(fields.eval, { expected: 1, expected_in_search: 1, stage: 'accepted_not_judged', matched_expected: 0,
    matched_unexpected: 0, link_host: null, shade: 'exact', shade_read: 'exact', accepted_sellers: 2, accepted_sellers_shade: 2 });
});

test('shade: a reseller has it exactly, the expected seller only another shade -> other; the reseller is only counted', async () => {
  // Alpha (not expected) lists 50 ml; beta (expected) lists 30 ml only.
  const { fields } = await run({}, { evalExpect: expectOf(BETA), evalShade: canonicalShade('50 ml') });
  assert.equal(fields.eval.stage, 'accepted_not_judged');
  assert.equal(fields.eval.shade, 'other');
  assert.equal(fields.eval.shade_read, 'other');
  assert.equal(fields.eval.accepted_sellers, 2);
  assert.equal(fields.eval.accepted_sellers_shade, 1);
});

test('shade: in_title when its words stand in a longer variant title', async () => {
  const { fields } = await run(alphaOnly([doorProduct(ALPHA, '7001', '1001', 'Zqshade Rose Matte / 30 ml', 2400)]),
    { evalExpect: expectOf(ALPHA), evalShade: canonicalShade('Rose Matte') });
  assert.equal(fields.eval.shade, 'in_title');
  assert.equal(fields.eval.accepted_sellers_shade, 1);
});

test('shade: a refused listing is no accepted store and sets no `shade`; shade_read still says it was there', async () => {
  const { fields } = await run(alphaOnly(listed({ availability: { available: false } })),
    { evalExpect: expectOf(ALPHA), evalShade: canonicalShade('30 ml') });
  assert.equal(fields.eval.stage, 'door_refused:not_in_stock');
  assert.equal(fields.eval.shade, null);
  assert.equal(fields.eval.shade_read, 'exact');
  assert.equal(fields.eval.accepted_sellers, 0);
  assert.equal(fields.eval.accepted_sellers_shade, 0);
});

test('shade: the expected store\'s exact listing refused, another shade of it accepted -> shade other, never exact', async () => {
  // The line reaches accepted_not_judged on the 50 ml listing; the 30 ml one is out of stock. `shade` must not read exact.
  const doors = doorsOf({ [ALPHA]: { profile: [200, profileOf(`https://${ALPHA}/api/ucp/mcp`)], lookup: [200, toolOf([
    doorProduct(ALPHA, '7001', '1001', '30 ml', 2400, { availability: { available: false } }),
    doorProduct(ALPHA, '7001', '1002', '50 ml', 3900)])] } });
  const { fields } = await run({ doors }, { evalExpect: expectOf(ALPHA), evalShade: canonicalShade('30 ml') });
  assert.equal(fields.eval.stage, 'accepted_not_judged');
  assert.equal(fields.eval.shade, 'other');
  assert.equal(fields.eval.shade_read, 'exact');
  assert.equal(fields.eval.accepted_sellers_shade, 1, 'beta has 30 ml and is counted; alpha is not');
});

test('shade: no expected seller read -> shade null, counts still kept', async () => {
  const { fields } = await run({}, { evalExpect: expectOf('zq-gamma.invalid'), evalShade: canonicalShade('30 ml') });
  assert.equal(fields.eval.stage, 'search_miss');
  assert.equal(fields.eval.shade, null);
  assert.equal(fields.eval.shade_read, null);
  assert.equal(fields.eval.accepted_sellers, 2);
});

test('shade: a shade without a set is nothing (no `eval`)', async () => {
  const { fields } = await run({}, { evalShade: canonicalShade('30 ml') });
  assert.equal(fields.eval, null);
});

test('shade: changes no call, body, hop or field but `eval`; the line never carries the shade or a title', async () => {
  const strip = (f) => { const { eval: _e, total_ms: _t, ...rest } = f; return rest; };
  const plain = await run({ env: EVAL_JUDGE }, { evalExpect: expectOf(ALPHA) });
  const SHADE = 'Zqshadeword Rosa';
  const withShade = await run({ env: EVAL_JUDGE }, { evalExpect: expectOf(ALPHA), evalShade: canonicalShade(SHADE) });
  assert.deepEqual(withShade.backend.calls, plain.backend.calls);
  assert.deepEqual(withShade.searches, plain.searches);
  assert.deepEqual(strip(withShade.fields), strip(plain.fields));
  // The shade is in nothing sent and nothing logged; a title is in nothing logged (the judge is sent titles, as before).
  const sent = JSON.stringify([withShade.backend.calls, withShade.hops, withShade.searches]).toLowerCase();
  assert.equal(sent.includes('zqshadeword'), false, 'no outbound call names the shade');
  const line = JSON.stringify([withShade.fields, withShade.logger.lines]).toLowerCase();
  for (const s of ['zqshadeword', '30 ml', '50 ml', 'hydra serum']) assert.equal(line.includes(s), false, s);
});

test('shade: observe reads the shade getter only with a set, in the five stages only', async () => {
  const reads = { n: 0 };
  const shadeGetter = () => { reads.n += 1; return 'zq rose'; };
  const p1 = createGetOffersLiveLane({ env: { LIVE_LANE_SERVE: 'shadow' }, now: () => START, schedule: () => {}, random: () => 0,
    hasInvokeContext: () => true, doorCall: () => null, evalExpect: () => expectOf(ALPHA), evalShade: shadeGetter });
  p1.observe({ anchor: ANCHOR, market: 'US' });
  const noSet = createGetOffersLiveLane({ env: ENV, now: () => START, schedule: () => {}, random: () => 0,
    hasInvokeContext: () => true, doorCall: () => null, evalExpect: () => null, evalShade: shadeGetter });
  noSet.observe({ anchor: ANCHOR, market: 'US' });
  assert.equal(reads.n, 0, 'P1 and a call with no set never read the shade');
  const full = createGetOffersLiveLane({ env: ENV, now: () => START, schedule: () => {}, random: () => 0,
    hasInvokeContext: () => true, doorCall: () => null, evalExpect: () => expectOf(ALPHA), evalShade: () => { reads.n += 1; throw new Error('x'); } });
  assert.equal(full.observe({ anchor: ANCHOR, market: 'US' }).reason, 'scheduled', 'a shade getter that throws is no shade');
  assert.equal(reads.n, 1);
});

// ── the page-link rule (LIVE_LANE_PAGE_LINK_RULE; owner 2026-12-10, "go build the page-link rule") ─────────────────────
// Recall run 3 refused four brands' own stores on every listing: the door's PAGE link on another host of the door's
// registrable domain. `same_domain` lets such a page pass when one side IS the domain and the pair is proven or same;
// the checkout link stays sameHost. Anything else is `same_host`, today's rule, every decision unchanged.

const RULE_ON = Object.freeze({ ...ENV, LIVE_LANE_PAGE_LINK_RULE: 'same_domain' });

for (const value of [undefined, '', 'same_host', 'SAME_HOST', 'same-domain', 'samedomain', 'domain', 'on', 'true', '1', 'same_domain_x', null, 7]) {
  test(`page-link rule: ${JSON.stringify(value)} is same_host`, () => {
    assert.equal(shadow.pageLinkRule({ LIVE_LANE_PAGE_LINK_RULE: value }), 'same_host');
  });
}
for (const value of ['same_domain', 'SAME_DOMAIN', ' same_domain ', 'Same_Domain']) {
  test(`page-link rule: ${JSON.stringify(value)} is same_domain`, () => {
    assert.equal(shadow.pageLinkRule({ LIVE_LANE_PAGE_LINK_RULE: value }), 'same_domain');
  });
}
test('page-link rule: its flag name, and unset is same_host', () => {
  assert.equal(shadow.PAGE_LINK_RULE_FLAG, 'LIVE_LANE_PAGE_LINK_RULE');
  assert.equal(shadow.pageLinkRule({}), 'same_host');
  assert.equal(shadow.pageLinkRule(undefined), 'same_host');
});

// Every link case of today's tests, run with the switch unset and with values that are not same_domain: the lines are
// identical, field for field, and say same_host; nothing passed by the rule.
const LINK_CASES = [
  ['a page on the door host', {}],
  ['a page on a subdomain of the door host', PAGE(`shop.${ALPHA}`)],
  ['a page on another domain', PAGE('zq-other.invalid')],
  ['a page on a myshopify name', PAGE('zq-alpha.myshopify.com')],
  ['a checkout on a subdomain', CHECKOUT(`checkout.${ALPHA}`)],
  ['a page and a checkout on subdomains', { ...PAGE(`shop.${ALPHA}`), ...CHECKOUT(`checkout.${ALPHA}`) }],
  ['a page on a subdomain with a port', { url: `https://shop.${ALPHA}:8443/products/hydra-serum` }],
];
for (const [name, extra] of LINK_CASES) {
  test(`page-link rule off is today's lane, field for field: ${name}`, async () => {
    const base = await run({ ...alphaOnly(listed(extra)) });
    assert.equal(base.fields.page_link_rule, 'same_host');
    assert.deepEqual(base.fields.door_link_host_passed, {});
    for (const value of ['', 'same_host', 'same-domain', 'on']) {
      const other = await run({ ...alphaOnly(listed(extra)), env: { ...ENV, LIVE_LANE_PAGE_LINK_RULE: value } });
      assert.deepEqual(other.fields, base.fields, value);
      // The hops, but for each JSON-RPC body's random id.
      const hops = (r) => r.hops.map((h) => [h.host, h.hop, h.tool, JSON.stringify(h.args)]);
      assert.deepEqual(hops(other), hops(base));
      assert.deepEqual(other.backend.calls, base.backend.calls);
    }
  });
}

test('page-link rule on: a page on a subdomain of the door domain passes (pair same), counted, never named', async () => {
  const off = await run(alphaOnly(listed(PAGE(`shop.${ALPHA}`))));
  assert.deepEqual(off.fields.refused, { link_host: 1 });
  const { fields, logger } = await run({ ...alphaOnly(listed(PAGE(`shop.${ALPHA}`))), env: RULE_ON });
  assert.equal(fields.page_link_rule, 'same_domain');
  assert.deepEqual(fields.door_pairs, { same: 1 });
  assert.deepEqual(fields.refused, {});
  assert.deepEqual(fields.door_link_host, {});
  assert.deepEqual(fields.door_link_host_passed, { page_same_domain: 1 });
  assert.equal(fields.candidates_accepted, 1);
  const text = JSON.stringify(logger.lines);
  for (const s of [...SENTINELS, 'shop.']) assert.equal(text.includes(s), false, s);
  // The recall line for the expected seller moves past the door.
  const withSet = await run({ ...alphaOnly(listed(PAGE(`shop.${ALPHA}`))), env: RULE_ON }, { evalExpect: expectOf(ALPHA) });
  assert.equal(withSet.fields.eval.stage, 'accepted_not_judged');
  assert.equal(withSet.fields.eval.link_host, null);
});

test('page-link rule on: the judge is sent the door\'s own page link, on its own host', async () => {
  const { backend } = await run({ ...alphaOnly(listed(PAGE(`shop.${ALPHA}`))), env: { ...RULE_ON, LIVE_LANE_EVAL_JUDGE: 'on' } },
    { evalExpect: expectOf(ALPHA) });
  const judged = backend.of('judge').flatMap((b) => b.candidates);
  assert.equal(judged.length, 1);
  assert.equal(judged[0].source, 'shopify_door');
  assert.equal(new URL(judged[0].url).hostname, `shop.${ALPHA}`);
  assert.equal(judged[0].host, ALPHA);
});

test('page-link rule on: a page on the domain with the door read at a subdomain passes too (either way round)', async () => {
  const link = `shop.${ALPHA}`;
  const products = [catalogProduct(link, ALPHA, ['1001'])];
  const doors = doorsOf({ [link]: { profile: [200, profileOf(`https://${link}/api/ucp/mcp`)],
    lookup: [200, toolOf([doorProduct(link, '7001', '1001', '30 ml', 2400, PAGE(ALPHA))])] } });
  const off = await run({ products, doors });
  assert.deepEqual(off.fields.door_link_host, { page_same_domain: 1 });
  const { fields } = await run({ products, doors, env: RULE_ON });
  assert.deepEqual(fields.refused, {});
  assert.deepEqual(fields.door_link_host_passed, { page_same_domain: 1 });
});

test('page-link rule on: a pair that is not proven or same never passes (the door read itself is the real producer)', async () => {
  for (const pair of ['zq_other', null, undefined, '']) {
    const stage = { readDoorListing: async (request) => {
      const out = await readSellerDoorListing(request, { env: RULE_ON, now: clock().now, relayFetchFromEnv: fakeRelay(alphaOnly(listed(PAGE(`shop.${ALPHA}`))).doors).relayFetchFromEnv });
      return { ...out, pair };
    } };
    const { fields } = await run({ ...alphaOnly(listed(PAGE(`shop.${ALPHA}`))), env: RULE_ON, stage });
    assert.deepEqual(fields.refused, { link_host: 1 }, String(pair));
    assert.deepEqual(fields.door_link_host, { page_same_domain: 1 });
    assert.deepEqual(fields.door_link_host_passed, {});
  }
});

test('page-link rule on: a proven pair passes (the beta store, its endpoint on its myshopify name)', async () => {
  const products = [catalogProduct(BETA, BETA_PLATFORM, ['2001'])];
  const page = (host) => doorsOf({ [BETA_PLATFORM]: { lookup: [200, toolOf([doorProduct(BETA, '7002', '2001', '30 ml', 2600, PAGE(host))])] } });
  const ok = await run({ products, doors: page(`shop.${BETA}`), env: RULE_ON });
  assert.deepEqual(ok.fields.door_pairs, { proven: 1 });
  assert.deepEqual(ok.fields.refused, {});
  assert.deepEqual(ok.fields.door_link_host_passed, { page_same_domain: 1 });
  // The page on the store's myshopify name (its own seller.domain) is still refused: never a domain pass.
  const shared = await run({ products, doors: page(BETA_PLATFORM), env: RULE_ON });
  assert.deepEqual(shared.fields.refused, { link_host: 1 });
  assert.deepEqual(shared.fields.door_link_host, { page_myshopify: 1 });
  assert.deepEqual(shared.fields.door_link_host_passed, {});
});

for (const [name, extra, detail] of [
  ['a myshopify name', PAGE('zq-alpha.myshopify.com'), 'page_myshopify'],
  ['Shopify\'s own host', PAGE('shop.app'), 'page_shopify'],
  ['another domain', PAGE('zq-other.invalid'), 'page_other_domain'],
  ['an unread host', PAGE('zq-alpha.local'), 'page_domain_unread'],
]) {
  test(`page-link rule on: a page on ${name} is still refused, by the same detail`, async () => {
    const { fields } = await run({ ...alphaOnly(listed(extra)), env: RULE_ON });
    assert.deepEqual(fields.refused, { link_host: 1 });
    assert.deepEqual(fields.door_link_host, { [detail]: 1 });
    assert.deepEqual(fields.door_link_host_passed, {});
  });
}

test('page-link rule on: two subdomains, or two tenants of a shared host, never pass', async () => {
  for (const [door, page] of [[`b.${ALPHA}`, `a.${ALPHA}`], ['zqa.pages.dev', 'zqb.pages.dev'], ['zqa.blogspot.com', 'zqb.blogspot.com']]) {
    const products = [catalogProduct(door, door, ['1001'])];
    const doors = doorsOf({ [door]: { profile: [200, profileOf(`https://${door}/api/ucp/mcp`)],
      lookup: [200, toolOf([doorProduct(door, '7001', '1001', '30 ml', 2400, PAGE(page))])] } });
    const { fields } = await run({ products, doors, env: RULE_ON });
    assert.equal(fields.door_ok, 1, door);
    assert.deepEqual(fields.refused, { link_host: 1 }, door);
    assert.deepEqual(fields.door_link_host_passed, {}, door);
  }
});

test('page-link rule on: the checkout link is never loosened; the line counts the page\'s pass and the checkout\'s refusal', async () => {
  const extra = { ...PAGE(`shop.${ALPHA}`), ...CHECKOUT(`checkout.${ALPHA}`) };
  const { fields } = await run({ ...alphaOnly(listed(extra)), env: RULE_ON }, { evalExpect: expectOf(ALPHA) });
  assert.deepEqual(fields.refused, { link_host: 1 });
  assert.deepEqual(fields.door_link_host, { checkout_same_domain: 1 });
  assert.deepEqual(fields.door_link_host_passed, { page_same_domain: 1 });
  assert.equal(fields.eval.link_host, 'checkout_same_domain');
  // A page on the door host with the checkout on a subdomain: refused as before, nothing passed by the rule.
  const alone = await run({ ...alphaOnly(listed(CHECKOUT(`checkout.${ALPHA}`))), env: RULE_ON });
  assert.deepEqual(alone.fields.door_link_host, { checkout_same_domain: 1 });
  assert.deepEqual(alone.fields.door_link_host_passed, {});
});

test('page-link rule on: every other link check still applies to a page on the door domain', async () => {
  for (const [url, reason] of [
    [`https://u:p@shop.${ALPHA}/products/hydra-serum`, 'link_user_info'],
    [`https://shop.${ALPHA}:8443/products/hydra-serum`, 'link_port'],
    [`http://shop.${ALPHA}/products/hydra-serum`, 'link_not_secure'],
    [`https://shop.${ALPHA}/products/hydra-serum?code=SAVE10`, 'link_sanitized'],
    [`https://shop.${ALPHA}/products/${'a'.repeat(1950)}`, 'link_too_long'],
  ]) {
    const { fields } = await run({ ...alphaOnly(listed({ url })), env: RULE_ON });
    assert.deepEqual(fields.refused, { [reason]: 1 }, reason);
    // link_too_long is checked after the links: the page had passed them.
    assert.deepEqual(fields.door_link_host_passed, reason === 'link_too_long' ? { page_same_domain: 1 } : {}, reason);
  }
});

test('page-link rule on: a page that passed is counted even when a later check refuses the listing', async () => {
  const { fields } = await run({ ...alphaOnly(listed({ ...PAGE(`shop.${ALPHA}`), price: undefined })), env: RULE_ON });
  assert.deepEqual(fields.refused, { price_missing: 1 });
  assert.deepEqual(fields.door_link_host_passed, { page_same_domain: 1 });
  const early = await run({ ...alphaOnly(listed(PAGE(`shop.${ALPHA}`), { title: '' })), env: RULE_ON });
  assert.deepEqual(early.fields.refused, { title_missing: 1 });
  assert.deepEqual(early.fields.door_link_host_passed, {});
});

test('page-link rule: read once per run, from the env each run is given', async () => {
  const reads = [];
  const env = new Proxy({ ...RULE_ON }, { get: (t, k) => { if (k === 'LIVE_LANE_PAGE_LINK_RULE') reads.push(k); return t[k]; } });
  await run({ ...alphaOnly(listed(PAGE(`shop.${ALPHA}`))), env });
  assert.equal(reads.length, 1);
});

test('page-link rule: the pass report sums door_link_host_passed and tallies page_link_rule', async () => {
  const on = await run({ ...alphaOnly(listed(PAGE(`shop.${ALPHA}`))), env: RULE_ON });
  const off = await run(alphaOnly(listed(PAGE(`shop.${ALPHA}`))));
  const text = passReport([on.fields, on.fields, off.fields]);
  assert.match(text, /^door_link_host_passed: page_same_domain=2$/m);
  assert.match(text, /^door_link_host: page_same_domain=1$/m);
  assert.match(text, /^page_link_rule: same_domain=2 same_host=1$/m);
});

test('doorCheck directly: defaults to same_host; doorRefusal is its refusal', async () => {
  const sanitize = await shadow.loadSanitizer();
  const base = { state: 'listed', product_id: '7001', title: 'Zq', url: `https://shop.${ALPHA}/products/x`, price: 1, currency: 'USD', in_stock: true };
  const opts = { host: ALPHA, currency: 'USD', brand: 'Zq', sanitize };
  assert.deepEqual(shadow.doorCheck(base, opts), { refused: 'link_host', pageByDomain: false });
  assert.deepEqual(shadow.doorCheck(base, { ...opts, pageRule: 'same_domain' }), { refused: 'link_host', pageByDomain: false }, 'no pair');
  assert.deepEqual(shadow.doorCheck(base, { ...opts, pageRule: 'same_domain', pair: 'same' }), { refused: null, pageByDomain: true });
  assert.deepEqual(shadow.doorCheck(base, { ...opts, pageRule: 'same_domain', pair: 'proven' }), { refused: null, pageByDomain: true });
  assert.deepEqual(shadow.doorCheck(base, { ...opts, pageRule: 'same_host', pair: 'same' }), { refused: 'link_host', pageByDomain: false });
  assert.deepEqual(shadow.doorCheck(base, { ...opts, pageRule: 'SAME_DOMAIN', pair: 'same' }), { refused: 'link_host', pageByDomain: false },
    'doorCheck takes the rule as pageLinkRule gives it');
  const onHost = { ...base, url: `https://${ALPHA}/products/x` };
  assert.deepEqual(shadow.doorCheck(onHost, { ...opts, pageRule: 'same_domain', pair: 'same' }), { refused: null, pageByDomain: false });
  assert.equal(shadow.doorRefusal(base, opts), 'link_host');
  assert.equal(shadow.doorRefusal(base, { ...opts, pageRule: 'same_domain', pair: 'same' }), null);
});

test('page-link rule on: a page that passed with a checkout link on the door host: accepted, the page\'s pass counted once', async () => {
  const { fields } = await run({ ...alphaOnly(listed({ ...PAGE(`shop.${ALPHA}`), ...CHECKOUT(ALPHA) })), env: RULE_ON });
  assert.deepEqual(fields.refused, {});
  assert.deepEqual(fields.door_link_host, {});
  assert.deepEqual(fields.door_link_host_passed, { page_same_domain: 1 });
  assert.equal(fields.candidates_accepted, 1);
});
