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
  const real = (calls) => createGetOffersLiveLane({
    env: { LIVE_LANE_SERVE: 'shadow' },
    catalogLane: { searchForLiveLane: async () => { calls.push(1); return { reason: 'ok', products: [] }; } },
    doorCall: partnerDoorCall,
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
  // The UCP door, not synthetic: it runs.
  const calls = [];
  await runOnPartnerDoor({ door: 'ucp', synthetic: false }, () => makeGetOffers(deps({ liveLane: real(calls) }).d)(ARGS));
  await settle();
  assert.equal(calls.length, 1);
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
    assert.deepEqual({ ...seen[0].call }, want, dialect);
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
  assert.match(body, /privateBackendHop\)\.wrapFetch\(/);
  assert.match(body, /forceInternalFallback: true, forwardAgentUserJwt: false, forwardBuyerRef: false/);
});

test('sandbox: the partner sandbox refuses the switch by name', () => {
  const sandbox = require('../src/config/sandbox');
  assert.ok(sandbox.LIVE_READ_FLAGS.some((f) => f.name === 'LIVE_LANE_SERVE'));
});

test('flag manifest: LIVE_LANE_SERVE is recorded', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/agent-checkout/FLAG_MANIFEST.md'), 'utf8');
  assert.match(doc, /^\| `LIVE_LANE_SERVE` \| absent \(off\) \|/m);
});
