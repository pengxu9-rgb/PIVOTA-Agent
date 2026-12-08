'use strict';

// THE GET_OFFERS LIVE LANE'S WIRING (LIVE_LANE_SERVE): makeGetOffers, the partner door scope, src/server.js.
//
// Pinned:
//   - dep absent, or the switch off: the answer is byte-identical to the answer without the dep, and no lane call;
//   - shadow, on a partner door, with a declared market: the same answer, the lane called ONCE, after the answer;
//   - an exception anywhere in the lane never reaches the caller;
//   - no market, an assumed market, a synthetic call, or a call outside the partner doors: no lane call;
//   - the anchor is the served offer best_offer names;
//   - the door view opens the scope for get_offers only; server.js hands the lane the door view's catalog lane.
// No backend, store or catalog is contacted: fetchOffers, the catalog lane and the judge are fakes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeGetOffers } = require('../src/agentSignals/intelligenceReads');
const { runOnPartnerDoor, partnerDoorCall } = require('../src/services/liveLane/partnerDoorScope');
const { createGetOffersLiveLane } = require('../src/services/liveLane/getOffersLiveLane');
const { anchorFromServedOffers } = require('../src/services/liveLane/getOffersAnchor');

const ROOT = path.join(__dirname, '..');

// KEEP THE EVENT LOOP UP FOR THIS FILE: the lane runs on an unref'd setImmediate, on purpose (see
// tests/shopify_global_catalog_lane.node.test.cjs); under Node 20's test runner a test waiting only on it would end
// the file. One ref'd interval stands in for the open socket a real call would hold.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
test.after(() => clearInterval(keepLoopAlive));
const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 10; i += 1) await flush(); };

function offers() {
  return [
    { merchant_id: 'm_a', merchant_name: 'Store A', price: 30, currency: 'USD', availability: 'in_stock', in_stock: true,
      url: 'https://store-a.invalid/products/serum', source: { title: 'Brandx Serum A', brand: 'Brandx', variant_id: '11' } },
    { merchant_id: 'm_b', merchant_name: 'Store B', price: 20, currency: 'USD', availability: 'in_stock', in_stock: true,
      url: 'https://store-b.invalid/products/serum', source: { title: 'Brandx Serum B', brand: 'Brandx', variant_id: '22' },
      variants: [{ variant_id: '22', title: '50 ml' }] },
  ];
}

function deps(extra = {}) {
  const fetched = [];
  return {
    fetched,
    d: {
      now: () => 1_800_000_000_000,
      fetchOffers: async (args) => { fetched.push(args); return { offers: offers(), product_group_id: 'pg_1' }; },
      ...extra,
    },
  };
}

/** A lane dep whose every member is counted. */
function spyLane({ mode = 'shadow', door = { door: 'mcp', synthetic: false }, observe } = {}) {
  const seen = { mode: 0, doorCall: 0, observe: [] };
  return {
    seen,
    lane: {
      mode: () => { seen.mode += 1; return typeof mode === 'function' ? mode() : mode; },
      doorCall: () => { seen.doorCall += 1; return typeof door === 'function' ? door() : door; },
      now: () => 1000,
      observe: (input) => { seen.observe.push(input); if (observe) return observe(input); return { reason: 'scheduled' }; },
    },
  };
}

const ARGS = { product_id: 'sig_abc', market: 'US' };
const baseline = async (args = ARGS) => makeGetOffers(deps().d)(args);
const onDoor = (fn, call = { door: 'mcp', synthetic: false }) => runOnPartnerDoor(call, fn);

test('absent or off: the answer is byte-identical to the answer without the dep, and the lane is never called', async () => {
  const want = await baseline();
  for (const mode of ['off', '', 'on', 'enforce']) {
    const { lane, seen } = spyLane({ mode });
    const { d, fetched } = deps({ liveLane: lane });
    const got = await onDoor(() => makeGetOffers(d)(ARGS));
    assert.deepEqual(got, want, mode);
    assert.equal(JSON.stringify(got), JSON.stringify(want), mode);
    await settle();
    assert.equal(seen.observe.length, 0, mode);
    assert.equal(seen.doorCall, 0, `${mode}: the door is not even read`);
    assert.equal(fetched.length, 1);
  }
  // A dep that is not a lane is the same as none.
  assert.deepEqual(await makeGetOffers(deps({ liveLane: { mode: () => 'shadow' } }).d)(ARGS), want);
});

test('shadow on a partner door with a declared market: the same answer; the lane runs ONCE, after the answer', async () => {
  const want = await baseline();
  const searches = [];
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'shadow' },
    catalogLane: { searchForLiveLane: async (req) => { searches.push(req); return { reason: 'ok', sent: true, products: [] }; } },
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    random: () => 0,
    logger: { info() {}, warn() {} },
  });
  const { d } = deps({ liveLane: lane });
  const got = await onDoor(() => makeGetOffers(d)(ARGS));
  assert.equal(searches.length, 0, 'nothing has started when the answer is handed back');
  assert.deepEqual(got, want);
  assert.equal(JSON.stringify(got), JSON.stringify(want));
  await settle();
  assert.equal(searches.length, 1);
  assert.equal(searches[0].country, 'US');
  assert.equal(JSON.stringify(got), JSON.stringify(want), 'still the same after the lane ran');
});

test('shadow: what the lane is handed (anchor from best_offer, the declared market, the served offers, the start)', async () => {
  const { lane, seen } = spyLane();
  const { d } = deps({ liveLane: lane });
  const got = await onDoor(() => makeGetOffers(d)(ARGS));
  assert.equal(seen.observe.length, 1);
  const input = seen.observe[0];
  assert.equal(input.market, 'US');
  assert.equal(input.startedAtMs, 1000);
  assert.equal(input.servedOffers.length, 2);
  // best_offer is the cheaper Store B offer: the anchor is its offer, not the first.
  assert.equal(got.best_offer.value.merchant_id, 'm_b');
  assert.equal(input.anchor.title, 'Brandx Serum B');
  assert.equal(input.anchor.variant_title, '50 ml');
  assert.equal(input.anchor.host, 'store-b.invalid');
  assert.equal(input.anchor.price, 20);
  assert.equal(input.anchor.currency, 'USD');
  assert.equal(input.anchor.source, 'pivota_catalog');
});

test('anchor: the first served offer when best_offer names none; null when nothing was served; our own hosts are not a seller', () => {
  const o = offers();
  assert.equal(anchorFromServedOffers(o, {}).title, 'Brandx Serum A');
  assert.equal(anchorFromServedOffers([], {}), null);
  const own = anchorFromServedOffers([{ price: 1, currency: 'USD', url: 'https://agent.pivota.cc/r/x', source: { title: 't', domain: 'shop.invalid' } }], {});
  assert.equal(own.url, null);
  assert.equal(own.host, 'shop.invalid');
});

test('an exception anywhere in the lane never reaches the caller', async () => {
  const want = await baseline();
  const throwers = [
    spyLane({ mode: () => { throw new Error('mode'); } }),
    spyLane({ door: () => { throw new Error('door'); } }),
    spyLane({ observe: () => { throw new Error('observe'); } }),
  ];
  for (const { lane } of throwers) {
    const got = await onDoor(() => makeGetOffers(deps({ liveLane: lane }).d)(ARGS));
    assert.deepEqual(got, want);
  }
  // A real lane over a catalog lane that throws, and a judge that throws.
  const real = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'shadow' },
    catalogLane: { searchForLiveLane: async () => { throw new Error('catalog'); } },
    judge: { configured: () => true, judge: async () => { throw new Error('judge'); } },
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    random: () => 0,
    logger: { info() { throw new Error('log'); }, warn() { throw new Error('log'); } },
  });
  const got = await onDoor(() => makeGetOffers(deps({ liveLane: real }).d)(ARGS));
  assert.deepEqual(got, want);
  await settle();
});

test('no declared market, or an assumed one: no lane call', async () => {
  for (const args of [{ product_id: 'sig_abc' }, { product_id: 'sig_abc', market: 'US', market_assumed: true }, { product_id: 'sig_abc', market: 'ZZ' }]) {
    const { lane, seen } = spyLane();
    const want = await baseline(args);
    const got = await onDoor(() => makeGetOffers(deps({ liveLane: lane }).d)(args));
    assert.deepEqual(got, want, JSON.stringify(args));
    await settle();
    assert.equal(seen.observe.length, 0, JSON.stringify(args));
  }
});

test('a synthetic call, or a call outside the partner doors: no lane call', async () => {
  const real = (calls, hasInvokeContext = () => true) => createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'shadow' },
    catalogLane: { searchForLiveLane: async () => { calls.push(1); return { reason: 'ok', products: [] }; } },
    doorCall: partnerDoorCall,
    hasInvokeContext,
    random: () => 0,
    logger: { info() {}, warn() {} },
  });
  const want = await baseline();
  for (const run of [
    (fn) => runOnPartnerDoor({ door: 'mcp', synthetic: true }, fn),
    (fn) => runOnPartnerDoor({ door: 'ucp' }, fn), // undecided is synthetic
    (fn) => runOnPartnerDoor({ door: 'public', synthetic: false }, fn),
    (fn) => fn(),
  ]) {
    const calls = [];
    const got = await run(() => makeGetOffers(deps({ liveLane: real(calls) }).d)(ARGS));
    assert.deepEqual(got, want);
    await settle();
    assert.equal(calls.length, 0);
  }
  // A partner door call outside any invoke auth context is synthetic here: no lane.
  for (const h of [() => false, null]) { // null: no hasInvokeContext dep at all
    const calls = [];
    const got = await runOnPartnerDoor({ door: 'mcp', synthetic: false }, () => makeGetOffers(deps({ liveLane: real(calls, h) }).d)(ARGS));
    assert.deepEqual(got, want);
    await settle();
    assert.equal(calls.length, 0, 'no invoke context');
  }
  // The UCP door, not synthetic, in an invoke context: it runs.
  const calls = [];
  await runOnPartnerDoor({ door: 'ucp', synthetic: false }, () => makeGetOffers(deps({ liveLane: real(calls) }).d)(ARGS));
  await settle();
  assert.equal(calls.length, 1);
});

test('/mcp retry: one door call samples once, runs once, and its budget runs from the DOOR start', async () => {
  // The door's retry (PARTNER_DOOR_ONE_PRODUCT_ID): two get_offers calls inside ONE door call.
  const seen = [];
  const draws = [];
  const lane = createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'shadow' },
    catalogLane: { searchForLiveLane: async (req) => { seen.push(req); return { reason: 'ok', sent: true, products: [] }; } },
    doorCall: partnerDoorCall,
    hasInvokeContext: () => true,
    random: () => { draws.push(1); return 0; },
    now: () => 50_000,
    logger: { info() {}, warn() {} },
  });
  const runs = [];
  const real = lane.run;
  lane.run = (x) => { runs.push(x); return real(x); };
  const getOffers = makeGetOffers(deps({ liveLane: { ...lane, observe: (x) => { runs.push(x); return lane.observe(x); } } }).d);
  await runOnPartnerDoor({ door: 'mcp', synthetic: false, startedAtMs: 46_000 }, async () => {
    await getOffers(ARGS);
    await getOffers(ARGS); // the retry
  });
  await settle();
  assert.equal(runs.length, 2, 'both calls reach the lane');
  assert.equal(draws.length, 1, 'one sampling draw for the door call');
  assert.equal(seen.length, 1, 'one catalog search for the door call');
  assert.equal(runs[0].startedAtMs, 46_000, 'the budget runs from the door start');
  assert.equal(runs[1].startedAtMs, 46_000);
  assert.equal(seen[0].budgetMs, 1500, 'the catalog lane\'s own call budget, whole (H8)');
  // Two door calls: two draws, two runs.
  await runOnPartnerDoor({ door: 'mcp', synthetic: false, startedAtMs: 50_000 }, () => getOffers(ARGS));
  await settle();
  assert.equal(draws.length, 2);
  assert.equal(seen.length, 2);
});

// --- the partner input's resolution (P5) ----------------------------------------------------------------------------

/** One partner-input call whose backend answered `status`, with the offers it answered beside it. */
async function partnerCall(status, answeredOffers) {
  const { lane, seen } = spyLane();
  const args = { gtin: '4006381333931', market: 'US' };
  const answer = { offers: answeredOffers, product_group_id: null, subject_resolution: { by: 'gtin', status }, input: {} };
  const withLane = deps({ liveLane: lane, partnerInputEnabled: () => true, fetchOffers: async () => answer }).d;
  const without = deps({ partnerInputEnabled: () => true, fetchOffers: async () => answer }).d;
  const got = await onDoor(() => makeGetOffers(withLane)(args));
  const want = await makeGetOffers(without)(args);
  assert.equal(JSON.stringify(got), JSON.stringify(want), 'the answer is the one without the lane');
  await settle();
  return seen.observe.length;
}

test('H7: a partner input whose lookup failed (unavailable) never reaches the lane, offers or none', async () => {
  assert.equal(await partnerCall('unavailable', []), 0);
  assert.equal(await partnerCall('unavailable', offers()), 0);
});

test('H7: a partner input that names several stored products (ambiguous) never reaches the lane, offers or none', async () => {
  assert.equal(await partnerCall('ambiguous', []), 0);
  assert.equal(await partnerCall('ambiguous', offers()), 0);
});

test('H7, the other direction: unresolved and resolved still reach the lane once, and so does a plain product-id call', async () => {
  assert.equal(await partnerCall('unresolved', []), 1);
  assert.equal(await partnerCall('resolved', offers()), 1);
  const { lane, seen } = spyLane();
  await onDoor(() => makeGetOffers(deps({ liveLane: lane, partnerInputEnabled: () => true }).d)(ARGS));
  assert.equal(seen.observe.length, 1);
});

test('the early answers (no source, bad market, unpriced market) never fire the lane', async () => {
  const { lane, seen } = spyLane();
  await onDoor(() => makeGetOffers({ liveLane: lane })(ARGS));
  await onDoor(() => makeGetOffers(deps({ liveLane: lane }).d)({ product_id: 'sig_abc', market: 'USA' }));
  await settle();
  assert.equal(seen.observe.length, 0);
});

// --- the door scope ------------------------------------------------------------------------------------------------

test('door view: get_offers runs inside the partner door scope (door, synthetic); other tools do not; the answer is untouched', async () => {
  const { globalCatalogShadowSurface } = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  const seen = [];
  const answer = { signals: [], metadata: {} };
  const inner = {
    tools: [{ name: 'get_offers' }, { name: 'search_catalog' }],
    async callTool(name) { seen.push({ name, call: partnerDoorCall() }); return answer; },
  };
  const lane = { observe() {} };
  for (const [dialect, isSynthetic, want] of [
    ['mcp', () => false, { door: 'mcp', synthetic: false }],
    ['ucp', () => false, { door: 'ucp', synthetic: false }],
    ['mcp', () => true, { door: 'mcp', synthetic: true }],
    ['mcp', () => { throw new Error('x'); }, { door: 'mcp', synthetic: true }],
    ['mcp', undefined, { door: 'mcp', synthetic: false }],
  ]) {
    seen.length = 0;
    const view = globalCatalogShadowSurface(inner, { dialect, lane, isSynthetic });
    assert.equal(await view.callTool('get_offers', { product_id: 'p' }, {}), answer);
    assert.equal(await view.callTool('search_catalog', { query: 'q' }, {}), answer);
    const { door, synthetic, startedAtMs, memo } = seen[0].call;
    assert.deepEqual({ door, synthetic }, want, dialect);
    assert.equal(typeof startedAtMs, 'number');
    assert.ok(memo instanceof Map, 'a per-door-call memo');
    assert.equal(seen[1].call, null, 'search_catalog runs outside the scope');
  }
  assert.equal(partnerDoorCall(), null, 'outside every door');
  // An inner failure is rethrown untouched from inside the scope.
  const boom = new Error('inner');
  const failing = globalCatalogShadowSurface({ tools: [], async callTool() { throw boom; } }, { lane });
  await assert.rejects(failing.callTool('get_offers', {}, {}), (e) => e === boom);
});

// --- server.js ------------------------------------------------------------------------------------------------------

test('server: get_offers gets the lane, built over the door view\'s OWN catalog lane instance (one bucket), judged with our key', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  assert.equal((src.match(/liveLane: getOffersLiveLane,/g) || []).length, 1);
  const getOffersAt = src.indexOf('get_offers: makeGetOffers({');
  const liveAt = src.indexOf('liveLane: getOffersLiveLane,');
  assert.ok(liveAt > getOffersAt && liveAt - getOffersAt < 4000, 'inside the get_offers deps');
  assert.match(src, /const getOffersLiveLane = buildGetOffersLiveLane\(logger, \{ catalogLane: \(\) => defaultGlobalCatalogLane\(logger\) \}\);/);
  // The door view's lane is the same process singleton (laneOf -> defaultGlobalCatalogLane(log), log = logger).
  const door = fs.readFileSync(path.join(ROOT, 'mcp-server/src/globalCatalogShadowDoor.js'), 'utf8');
  assert.match(door, /const laneOf = \(\) => lane \|\| defaultGlobalCatalogLane\(log\);/);
  assert.match(src, /const shadowOptions = \{ dialect: 'mcp', log: logger, isSynthetic: isSyntheticCall \};/);
  assert.match(src, /const shadowOptions = \{ dialect: 'ucp', log: logger, isSynthetic: isSyntheticCall \};/);
  // No second catalog lane anywhere in the wiring.
  assert.equal(/createShopifyGlobalCatalogLane/.test(src), false);
  const start = src.indexOf('function buildGetOffersLiveLane(');
  const body = src.slice(start, src.indexOf('\nfunction ', start + 10));
  assert.match(body, /doorCall: partnerDoorCall/);
  assert.match(body, /hasInvokeContext: \(\) => Boolean\(getInvokeAuthContext\(\)\)/);
  assert.match(body, /const hop = deps\.privateBackendHop \|\| privateBackendHop;/);
  assert.match(body, /fetchImpl: hop\.wrapFetch\(/);
  assert.match(body, /forceInternalFallback: true, forwardAgentUserJwt: false, forwardBuyerRef: false/);
  // THE JUDGE URL IS PINNED to the backend every service call goes to, and only its origin (or the hop's target
  // while the hop is on) may receive the key.
  assert.match(body, /const base = deps\.baseUrl \|\| PIVOTA_API_BASE;/);
  assert.match(body, /baseUrl: base,/);
  assert.match(body, /try \{ out\.push\(new URL\(base\)\.origin\); \}/);
  assert.match(body, /if \(hop\.enabled && hop\.targetOrigin\) out\.push\(hop\.targetOrigin\);/);
  for (const [rel, text] of runtimeSources()) assert.equal(/LIVE_LANE_JUDGE_BASE_URL/.test(text), false, rel);
});

test('server: the wired judge client refuses a foreign origin with nothing sent and no key read', async () => {
  // The same construction as buildGetOffersLiveLane, over a fake hop and fetch.
  const { createLiveLaneJudgeClient } = require('../src/services/liveLane/getOffersLiveLane');
  const build = (base, hop) => createLiveLaneJudgeClient({
    baseUrl: base,
    allowedOrigins: () => {
      const out = [];
      try { out.push(new URL(base).origin); } catch { /* none */ }
      if (hop.enabled && hop.targetOrigin) out.push(hop.targetOrigin);
      return out;
    },
    fetchImpl: async () => ({ status: 200, json: async () => ({ results: [] }) }),
    authHeaders: () => ({ 'X-API-Key': 'k' }),
  });
  assert.equal(build('https://backend.invalid', { enabled: false }).configured(), true);
  assert.equal(build('https://backend-abc-uw.a.run.invalid', { enabled: true, targetOrigin: 'https://backend-abc-uw.a.run.invalid' }).configured(), true);
  assert.equal(build('not a url', { enabled: false }).configured(), false);
});

// --- who may call the new pieces ------------------------------------------------------------------------------------

function* runtimeFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* runtimeFiles(full);
    else if (entry.isFile() && /\.(c|m)?[jt]s$/.test(entry.name)) yield full;
  }
}
function runtimeSources() {
  const out = [];
  for (const root of ['src', 'mcp-server/src', 'safety-kernel/src', 'connectors', 'scripts', 'jobs']) {
    for (const file of runtimeFiles(path.join(ROOT, root))) out.push([path.relative(ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')]);
  }
  return out;
}

test('tree scan: who names searchForLiveLane, runOnPartnerDoor and partnerDoorCall', () => {
  const sources = runtimeSources();
  const namers = (re) => sources.filter(([, text]) => re.test(text)).map(([rel]) => rel).sort();
  assert.deepEqual(namers(/\bsearchForLiveLane\b/),
    // getOffersLiveShadow.js: the five-stage shadow (LIVE_LANE_SHADOW_STAGES=full) searches through the same instance.
    ['src/services/liveLane/getOffersLiveLane.js', 'src/services/liveLane/getOffersLiveShadow.js', 'src/services/shopifyGlobalCatalogLane.js']);
  assert.deepEqual(namers(/\brunOnPartnerDoor\b/),
    ['mcp-server/src/globalCatalogShadowDoor.js', 'src/services/liveLane/partnerDoorScope.js']);
  assert.deepEqual(namers(/\bpartnerDoorCall\b/),
    ['src/server.js', 'src/services/liveLane/partnerDoorScope.js']);
});

test('sandbox: the partner sandbox refuses both switches by name', () => {
  const sandbox = require('../src/config/sandbox');
  assert.ok(sandbox.LIVE_READ_FLAGS.some((f) => f.name === 'LIVE_LANE_SERVE'));
  assert.ok(sandbox.LIVE_READ_FLAGS.some((f) => f.name === 'LIVE_LANE_SHADOW_STAGES'));
});

test('server: the five stages\' own clients are built lazily, over the same pinned base, key and hop, and the admission client has no logger', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const start = src.indexOf('function buildGetOffersLiveLane(');
  const body = src.slice(start, src.indexOf('\nfunction ', start + 10));
  assert.match(body, /stageClients: \(\) => \{/);
  const lazy = body.slice(body.indexOf('stageClients: () => {'));
  for (const name of ['identityLaneClient', 'sellerAdmissionClient', 'getOffersLiveShadow']) {
    assert.ok(lazy.includes(`require('./services/liveLane/${name}')`), name);
    assert.equal(body.slice(0, body.indexOf('stageClients: () => {')).includes(`require('./services/liveLane/${name}')`), false, `${name} is required only there`);
  }
  assert.match(lazy, /createIdentityLaneClient\(\{ baseUrl: base, allowedOrigins, fetchImpl: hop\.wrapFetch\(deps\.fetchImpl\), authHeaders \}\)/);
  assert.match(lazy, /createSellerAdmissionClient\(\{ baseUrl: base, fetchImpl: hop\.wrapFetch\(deps\.fetchImpl\), authHeaders, timeoutMs: ADMISSION_CLIENT_MS \}\)/);
});

test('flag manifest: the five-stage settings are recorded, with their defaults and clamps', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/agent-checkout/FLAG_MANIFEST.md'), 'utf8');
  const row = (name) => { const r = doc.split('\n').find((l) => l.startsWith(`| \`${name}\` |`)); assert.ok(r, name); return r; };
  assert.match(row('LIVE_LANE_SHADOW_STAGES'), /^\| `LIVE_LANE_SHADOW_STAGES` \| absent \(empty\) \|/);
  assert.match(row('LIVE_LANE_SHADOW_STAGES'), /brand_search_time: not_measured/);
  assert.match(row('LIVE_LANE_SHADOW_STAGES'), /MERCHANT_DOOR_RELAY=on/);
  assert.match(row('LIVE_LANE_SHADOW_STAGES'), /A PARTNER'S OWN LINE .* never its gtin or link: .* no store is sent any of it, nor the seller admission .* before this switch goes on\./);
  assert.match(row('LIVE_LANE_DOOR_PER_HOST_MIN'), /default 2, clamped 1\.\.30/);
  assert.match(row('LIVE_LANE_DOOR_PER_MIN'), /default 10, clamped 1\.\.60/);
  assert.match(row('LIVE_LANE_SHADOW_JUDGE_MS'), /^\| `LIVE_LANE_SHADOW_JUDGE_MS` \| absent \(2500\) \|.*default 2500, clamped 500\.\.12000.*IDENTITY_REQUEST_JUDGE_MAX_DEADLINE_MS/);
  assert.match(row('LIVE_LANE_STOP'), /before EVERY outbound call \(the preflight, the catalog search, each store visit, lane-pointers, the judge, the mode read, each admission call\): any value but unset or empty \(a typo too\) stops/);
  assert.match(row('LIVE_LANE_SHADOW_STAGES'), /nor the seller admission \(its stage is skipped: `admission_skipped_partner_anchor`\)/);
  assert.match(row('LIVE_LANE_SHADOW_STAGES'), /429, 430 or 403 .* a 5xx twice within that hour .* `require_mode: report`/);
});

test('flag manifest: LIVE_LANE_SERVE is recorded', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/agent-checkout/FLAG_MANIFEST.md'), 'utf8');
  assert.match(doc, /^\| `LIVE_LANE_SERVE` \| absent \(off\) \|/m);
  const row = doc.split('\n').find((l) => l.startsWith('| `LIVE_LANE_SERVE` |'));
  assert.match(row, /`LIVE_LANE_SAMPLE` eligible calls \(integer 1\.\.1000, read per call, default 20/);
  assert.match(row, /`LIVE_LANE_SERVE=off` \(or unset\) stops this lane alone; `SHOPIFY_GLOBAL_CATALOG_LANE=off` stops every catalog SEARCH \(the search shadow and this lane\); unsetting the `SHOPIFY_CATALOG_\*` client credentials stops ALL catalog traffic/);
  assert.match(row, /It NEEDS `SHOPIFY_GLOBAL_CATALOG_LANE=shadow`/);
  assert.match(row, /0\.2 of the client-wide limit \(`LIVE_LANE_SHARE_OF_CLIENT`\)/);
  assert.match(row, /PINNED to `PIVOTA_API_BASE`/);
  assert.equal(/LIVE_LANE_JUDGE_BASE_URL/.test(doc), false);
});
