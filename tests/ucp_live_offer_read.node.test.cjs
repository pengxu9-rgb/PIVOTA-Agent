'use strict';

// UCP LIVE OFFER READ (get_offers, decision time). The merchant's own `lookup_catalog`, asked for the
// buyer's declared market, decides price and stock for the offers an answer returns.
//
// The fake client answers in the SHAPE live Shopify stores answered on 2026-10-14 (20-store probe:
// `{ result: { content: [{ type: 'text', text: '<json>' }] } }`, prices in minor units, variants keyed
// `gid://shopify/ProductVariant/<n>`), and the real `unwrapToolPayload` unwraps it.

const test = require('node:test');
const assert = require('node:assert/strict');

// The readers' budget/deadline timers are unref'd (right in prod: they must never hold the process open).
// A test whose only pending work is such a timer would let this file's node:test child exit with the
// promise unresolved, cancelling every later test (cancelledByParent; CI's Node 20). Keep the loop alive
// for the file's duration.
const keepAlive = setInterval(() => {}, 60 * 60 * 1000);
require('node:test').after(() => clearInterval(keepAlive));

const {
  createUcpLiveOfferReader,
  lookupIdsFor,
  numericVariantId,
  readMode,
  STATUS,
} = require('../src/services/ucpLiveOfferRead');
const { makeGetOffers } = require('../src/agentSignals/intelligenceReads');

const RB = 'www.rarebeauty.com';
const BLISS = '43734829564039';
const HOPE = '43734829695111';

function toolResult(payload) {
  return { ok: true, status: 200, response: { jsonrpc: '2.0', result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } } };
}

function variant(id, amount, currency, available, title = 'Shade') {
  return { id: `gid://shopify/ProductVariant/${id}`, title, sku: `SKU${id}`, price: { amount, currency }, availability: { available } };
}

/** A store: per country, the variants it answers. `discover` false = no UCP endpoint. */
function fakeClient(store, { discover = true, calls = [] } = {}) {
  return {
    calls,
    async discoverEndpoint(base) {
      calls.push(['discover', base]);
      return discover ? { mcpEndpoint: `${base}/api/ucp/mcp` } : { mcpEndpoint: undefined, status: 404 };
    },
    async lookupCatalog(endpoint, { ids, context }) {
      calls.push(['lookup', endpoint, ids, context]);
      const byCountry = store[context.address_country] || store['*'] || [];
      const wanted = new Set(ids);
      const variants = byCountry.filter((v) => wanted.has(v.id));
      // Shopify names each id it does not have (live, rarebeauty.com 2026-10-14).
      const missing = ids.filter((id) => !variants.some((v) => v.id === id));
      return toolResult({
        ucp: { version: '2026-08-25' },
        products: variants.length ? [{ id: 'gid://shopify/Product/1', ...(store.handle ? { handle: store.handle } : {}), variants }] : [],
        messages: missing.map((id) => ({ type: 'info', code: 'not_found', content: id })),
      });
    },
  };
}

const rareBeauty = {
  US: [variant(BLISS, 2500, 'USD', true, 'Bliss'), variant(HOPE, 2500, 'USD', false, 'Hope')],
  SG: [variant(BLISS, 3700, 'SGD', true, 'Bliss'), variant(HOPE, 3700, 'SGD', true, 'Hope')],
  // A store that does not price for GB answers its own currency, silently (fentybeauty.com, live).
  GB: [variant(BLISS, 2500, 'USD', true, 'Bliss')],
  handle: 'soft-pinch-liquid-blush',
};

function offer(extra = {}) {
  return {
    offer_id: 'of:external_seed:eps_rb:' + BLISS,
    merchant_id: RB,
    price: 25,
    currency: 'USD',
    in_stock: true,
    execution_spec: { merchant_domain: RB, variant_id: BLISS, cart_url: `https://${RB}/cart/${BLISS}:1?country=US` },
    ...extra,
  };
}

function reader(store, opts = {}) {
  const calls = [];
  const logs = [];
  const r = createUcpLiveOfferReader({
    ucpClient: fakeClient(store, { calls, discover: opts.discover !== false }),
    mode: opts.mode || 'enforce',
    log: (event, fields) => logs.push({ event, ...fields }),
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { r, calls, logs };
}

test('readMode: off unless shadow or enforce is named', () => {
  assert.equal(readMode({}), 'off');
  assert.equal(readMode({ UCP_LIVE_OFFER_READ: 'ENFORCE' }), 'enforce');
  assert.equal(readMode({ UCP_LIVE_OFFER_READ: 'shadow' }), 'shadow');
  assert.equal(readMode({ UCP_LIVE_OFFER_READ: 'yes' }), 'off');
});

test('the merchant price and stock replace the stored ones, and both flags say we asked', async () => {
  const { r, calls } = reader(rareBeauty);
  const { offers, stats } = await r.readOffers([offer({ price: 22 })], { market: 'US', currency: 'USD' });
  const [o] = offers;
  assert.equal(o.live_read.status, STATUS.VERIFIED);
  assert.equal(o.price, 25);
  assert.equal(o.live_read.stored_price, 22);
  assert.equal(o.in_stock, true);
  assert.equal(o.stock_verified, true);
  assert.equal(o.merchant_price_verified, true);
  assert.equal(o.execution_spec.expected_item_total, 25, 'the cart is pinned to US, so the total is offered');
  assert.equal(o.execution_spec.expected_currency, 'USD');
  assert.equal(o.execution_spec.expected_quantity, 1);
  assert.ok(Date.parse(o.execution_spec.expected_total_expires_at) > Date.now());
  // Asked for the buyer's country, by variant GID, on the host's discovered endpoint.
  const lookup = calls.find((c) => c[0] === 'lookup');
  assert.deepEqual(lookup[2], [`gid://shopify/ProductVariant/${BLISS}`]);
  assert.deepEqual(lookup[3], { address_country: 'US' });
  assert.equal(stats.price_changed, 1);
});

test('the SG buyer gets the merchant SGD price for each listed shade', async () => {
  const { r } = reader(rareBeauty);
  const o = offer({ currency: 'SGD', price: 30, variants: [{ variant_id: BLISS, title: 'Bliss' }, { variant_id: HOPE, title: 'Hope' }] });
  const { offers } = await r.readOffers([o], { market: 'SG', currency: 'SGD' });
  assert.equal(offers[0].price, 37);
  assert.deepEqual(offers[0].variants.map((v) => [v.price, v.currency, v.in_stock, v.live_verified]), [
    [37, 'SGD', true, true],
    [37, 'SGD', true, true],
  ]);
});

test('a merchant that answers another currency for the market is not a verified price', async () => {
  const { r } = reader(rareBeauty);
  const gb = offer({ currency: 'GBP', price: 20 });
  // A total the backend had offered for this offer cannot stand beside "could not be compared".
  gb.execution_spec = { ...gb.execution_spec, expected_item_total: 20, expected_currency: 'GBP', expected_quantity: 1 };
  const { offers } = await r.readOffers([gb], { market: 'GB', currency: 'GBP' });
  const [o] = offers;
  assert.equal(o.live_read.status, STATUS.CURRENCY_MISMATCH);
  assert.equal(o.live_read.merchant_currency, 'USD');
  assert.equal(o.merchant_price_verified, false);
  assert.equal(o.price, 20, 'the stored price is not replaced by a price in another currency');
  assert.equal(o.currency, 'GBP');
  assert.equal(o.stock_verified, undefined);
  assert.equal(o.execution_spec.expected_item_total, undefined, 'a mismatch clears any expected total');
});

test('a variant the merchant says it does not have is out of stock, checked', async () => {
  const { r } = reader({ US: [] });
  const { offers } = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(offers[0].live_read.status, STATUS.VARIANT_GONE);
  assert.equal(offers[0].in_stock, false);
  assert.equal(offers[0].stock_verified, true, 'we asked, and the merchant said it does not have it');
  assert.equal(offers[0].merchant_price_verified, undefined, 'price was not compared');
});

test('a 200 that carries an error, not the variant, is an error, never gone (review of #2438)', async () => {
  const client = {
    async discoverEndpoint(base) { return { mcpEndpoint: `${base}/api/ucp/mcp`, status: 200 }; },
    async lookupCatalog() {
      // An error that ALSO lists the variant: the error wins.
      return toolResult({
        ucp: { status: 'error' },
        products: [{ id: 'gid://shopify/Product/1', variants: [variant(BLISS, 100, 'USD', false)] }],
        messages: [{ type: 'error', code: 'rate_limited', content: 'slow down' }],
      });
    },
  };
  const r = createUcpLiveOfferReader({ ucpClient: client, mode: 'enforce' });
  const { offers } = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(offers[0].live_read.status, STATUS.ERROR);
  assert.equal(offers[0].in_stock, true, 'stock untouched');
  assert.equal(offers[0].stock_verified, undefined);
});

test('an offer naming no variant of its own is not priced from a listed option (review of #2438)', async () => {
  const { r, calls } = reader(rareBeauty);
  const o = offer({ variants: [{ variant_id: HOPE, title: 'Hope' }] });
  delete o.execution_spec.variant_id;
  const { offers } = await r.readOffers([o], { market: 'US', currency: 'USD' });
  assert.equal(offers[0].live_read.status, STATUS.SKIPPED);
  assert.equal(offers[0].price, 25);
  assert.equal(calls.filter((c) => c[0] === 'lookup').length, 0);
});

test('a verified price beside a cart NOT pinned to the market offers no expected total (review of #2438)', async () => {
  const { r } = reader(rareBeauty);
  const o = offer();
  o.execution_spec = { ...o.execution_spec, cart_url: `https://${RB}/cart/${BLISS}:1`, expected_item_total: 22, expected_currency: 'USD' };
  const { offers } = await r.readOffers([o], { market: 'US', currency: 'USD' });
  assert.equal(offers[0].live_read.status, STATUS.VERIFIED);
  assert.equal(offers[0].execution_spec.expected_item_total, undefined);
  assert.equal(offers[0].execution_spec.expected_currency, undefined);
  assert.equal(offers[0].live_read.expected_total_withheld, 'cart_not_pinned_to_market');
});

test('a store with no UCP endpoint changes nothing', async () => {
  const { r } = reader(rareBeauty, { discover: false });
  const { offers } = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(offers[0].live_read.status, STATUS.NOT_UCP);
  assert.equal(offers[0].price, 25);
  assert.equal(offers[0].stock_verified, undefined);
});

test('no declared market: nothing is read', async () => {
  const { r, calls } = reader(rareBeauty);
  const input = [offer()];
  const { offers, stats } = await r.readOffers(input, {});
  assert.equal(offers, input);
  assert.equal(stats, null);
  assert.equal(calls.length, 0);
});

test('shadow answers at once, untouched and with no stats, and logs the comparison afterwards (review of #2438)', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const slowFirst = fakeClient(rareBeauty);
  const realLookup = slowFirst.lookupCatalog;
  slowFirst.lookupCatalog = async (...args) => { await gate; return realLookup(...args); };
  const logs = [];
  const r = createUcpLiveOfferReader({ ucpClient: slowFirst, mode: 'shadow', log: (e, f) => logs.push({ event: e, ...f }) });
  const input = [offer({ price: 22 })];
  const { offers, stats } = await r.readOffers(input, { market: 'US', currency: 'USD' });
  assert.equal(offers, input, 'answered while the merchant had not replied yet');
  assert.equal(stats, null, 'nothing about the comparison reaches the answer');
  assert.equal(logs.length, 0);
  release();
  for (let i = 0; i < 5 && !logs.length; i += 1) await new Promise((res) => setImmediate(res));
  assert.equal(logs[0].event, 'get_offers_ucp_live_read');
  assert.equal(logs[0].mode, 'shadow');
  assert.equal(logs[0].price_changed, 1);
  assert.deepEqual(logs[0].hosts, [{ host: RB, status: 'verified' }]);
});

test('a failure to ASK the store is not remembered as "not a UCP store" (review of #2438)', async () => {
  let attempts = 0;
  const client = {
    async discoverEndpoint(base) {
      attempts += 1;
      if (attempts === 1) throw new Error('ETIMEDOUT');
      return { mcpEndpoint: `${base}/api/ucp/mcp`, status: 200 };
    },
    lookupCatalog: fakeClient(rareBeauty).lookupCatalog,
  };
  let t = 1_000_000;
  const r = createUcpLiveOfferReader({ ucpClient: client, mode: 'enforce', now: () => t });
  const first = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(first.offers[0].live_read.status, STATUS.ERROR);
  // For a minute the failure is remembered AS a failure (the store is not asked again), never as non-UCP.
  t += 59_000;
  const held = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(held.offers[0].live_read.status, STATUS.ERROR);
  assert.equal(attempts, 1);
  t += 2_000;
  const second = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(second.offers[0].live_read.status, STATUS.VERIFIED);
  assert.equal(attempts, 2);
});

test('a store answering discovery 429 or 5xx is asked again next time, not remembered as non-UCP', async () => {
  let attempts = 0;
  const client = {
    async discoverEndpoint(base) {
      attempts += 1;
      return attempts === 1 ? { mcpEndpoint: undefined, status: 503 } : { mcpEndpoint: `${base}/api/ucp/mcp`, status: 200 };
    },
    lookupCatalog: fakeClient(rareBeauty).lookupCatalog,
  };
  let t = 1_000_000;
  const r = createUcpLiveOfferReader({ ucpClient: client, mode: 'enforce', now: () => t });
  assert.equal((await r.readOffers([offer()], { market: 'US', currency: 'USD' })).offers[0].live_read.status, STATUS.ERROR);
  // Asked again after the minute's negative cache, and only then: a 503 store is not hammered.
  assert.equal((await r.readOffers([offer()], { market: 'US', currency: 'USD' })).offers[0].live_read.status, STATUS.ERROR);
  assert.equal(attempts, 1);
  t += 60_001;
  assert.equal((await r.readOffers([offer()], { market: 'US', currency: 'USD' })).offers[0].live_read.status, STATUS.VERIFIED);
  assert.equal(attempts, 2);
});

test('a store that ANSWERED with no UCP endpoint is remembered as non-UCP', async () => {
  let attempts = 0;
  const client = {
    async discoverEndpoint() { attempts += 1; return { mcpEndpoint: undefined, status: 404 }; },
    lookupCatalog: fakeClient(rareBeauty).lookupCatalog,
  };
  const r = createUcpLiveOfferReader({ ucpClient: client, mode: 'enforce' });
  await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  const second = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(second.offers[0].live_read.status, STATUS.NOT_UCP);
  assert.equal(attempts, 1);
});

test('concurrent identical reads share one discovery and one lookup (review of #2438)', async () => {
  const { r, calls } = reader(rareBeauty);
  await Promise.all(Array.from({ length: 5 }, () => r.readOffers([offer()], { market: 'US', currency: 'USD' })));
  assert.equal(calls.filter((c) => c[0] === 'discover').length, 1);
  assert.equal(calls.filter((c) => c[0] === 'lookup').length, 1);
});

test('off reads nothing', async () => {
  const { r, calls } = reader(rareBeauty, { mode: 'off' });
  const { stats } = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(stats, null);
  assert.equal(calls.length, 0);
});

test('discovery is remembered per host; a lookup is coalesced for seconds only', async () => {
  let t = 1_000_000;
  const { r, calls } = reader(rareBeauty, { now: () => t });
  await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(calls.filter((c) => c[0] === 'discover').length, 1);
  assert.equal(calls.filter((c) => c[0] === 'lookup').length, 1);
  t += 31_000;
  await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(calls.filter((c) => c[0] === 'discover').length, 1, 'discovery memo is an hour');
  assert.equal(calls.filter((c) => c[0] === 'lookup').length, 2, 'a price is never served from memo past 30s');
});

test('a slow merchant costs the read, not the answer', async () => {
  const slow = {
    async discoverEndpoint(base) { return { mcpEndpoint: `${base}/api/ucp/mcp` }; },
    lookupCatalog: () => new Promise(() => {}),
  };
  const r = createUcpLiveOfferReader({ ucpClient: slow, mode: 'enforce', budgetMs: 30 });
  const { offers } = await r.readOffers([offer()], { market: 'US', currency: 'USD' });
  assert.equal(offers[0].live_read.status, STATUS.TIMEOUT);
  assert.equal(offers[0].price, 25);
});

test('only the first maxOffers offers are read', async () => {
  const { r, calls } = reader(rareBeauty);
  const many = Array.from({ length: 5 }, () => offer());
  await r.readOffers(many, { market: 'US', currency: 'USD' });
  // Same host+ids coalesce; the bound is on what is ATTEMPTED (3 by default).
  const { stats, offers } = await createUcpLiveOfferReader({ ucpClient: fakeClient(rareBeauty), mode: 'enforce' })
    .readOffers(many, { market: 'US', currency: 'USD' });
  assert.equal(stats.read, 3);
  assert.equal(offers[3].live_read, undefined, 'the 4th offer is not read');
  assert.ok(calls.length >= 1);
});

test('lookup ids: the offer variant first, listed options next, numeric only, at most 10', () => {
  const ids = lookupIdsFor({
    execution_spec: { variant_id: '111111111' },
    variants: [
      { variant_id: '111111111' },
      { variant_id: 'SKU-30ML' },
      ...Array.from({ length: 12 }, (_, i) => ({ variant_id: String(222222200 + i) })),
    ],
  });
  assert.equal(ids[0], '111111111');
  assert.equal(ids.length, 10);
  assert.ok(!ids.includes('SKU-30ML'));
  assert.equal(numericVariantId('gid://shopify/ProductVariant/43734829564039'), '43734829564039');
  assert.equal(numericVariantId('SKU-30ML'), null);
});

// ------------------------------------------------------------- makeGetOffers: where the read is applied

function backendOffer(extra = {}) {
  return { ...offer(), purchase_route: 'affiliate_outbound', affiliate_url: 'https://api.pivota.cc/r?token=x', ...extra };
}

test('get_offers: a declared market answers with the merchant live price and both flags', async () => {
  const { r } = reader(rareBeauty);
  const getOffers = makeGetOffers({
    fetchOffers: async () => ({ offers: [backendOffer({ price: 22 })] }),
    readOffersLive: (offers, ctx) => r.readOffers(offers, ctx),
  });
  const res = await getOffers({ payload: { product_id: 'sig_rb', market: 'US' } });
  const v = res.best_offer.value;
  assert.equal(v.price, 25);
  assert.equal(v.stock_verified, true);
  assert.equal(v.merchant_price_verified, true);
  assert.equal(res.metadata.live_read.by_status.verified, 1);
});

test('get_offers: no market reads nothing and the answer is unchanged', async () => {
  let asked = 0;
  const getOffers = makeGetOffers({
    fetchOffers: async () => ({ offers: [backendOffer({ price: 22 })] }),
    readOffersLive: async (offers) => { asked += 1; return { offers, stats: {} }; },
  });
  const res = await getOffers({ payload: { product_id: 'sig_rb' } });
  assert.equal(asked, 0);
  assert.equal(res.best_offer.value.price, 22);
  assert.equal(res.metadata.live_read, undefined);
});

test('get_offers: a reader that throws costs the live read, never the answer', async () => {
  const getOffers = makeGetOffers({
    fetchOffers: async () => ({ offers: [backendOffer({ price: 22 })] }),
    readOffersLive: async () => { throw new Error('boom'); },
  });
  const res = await getOffers({ payload: { product_id: 'sig_rb', market: 'US' } });
  assert.equal(res.best_offer.value.price, 22);
  assert.deepEqual(res.metadata.live_read, { error: 'live_read_failed' });
});

test('listed shades priced in another currency are never relabelled as the buyer currency', async () => {
  // The offer's own variant is gone, and the store answers its siblings in USD for an SG buyer.
  const { r } = reader({ SG: [variant(HOPE, 2500, 'USD', true, 'Hope')] });
  const o = offer({ currency: 'SGD', price: 30, variants: [{ variant_id: BLISS, title: 'Bliss' }, { variant_id: HOPE, title: 'Hope' }] });
  const { offers } = await r.readOffers([o], { market: 'SG', currency: 'SGD' });
  assert.equal(offers[0].live_read.status, STATUS.VARIANT_GONE);
  const hope = offers[0].variants.find((v) => v.variant_id === HOPE);
  assert.equal(hope.live_verified, undefined, 'a USD answer is not an SGD price');
  assert.equal(hope.price, undefined);
});

// ------------------------------------------------------------- what reaches the agent (review of #2438)

test('the agent sees live_read, the listing variants and a live observed_at', async () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const { r } = reader(rareBeauty);
  const o = offer({
    updated_at: '2026-09-01T00:00:00Z',
    price: 22,
    variant_count: 2,
    variants: [{ variant_id: BLISS, title: 'Bliss' }, { variant_id: HOPE, title: 'Hope' }],
  });
  const { offers } = await r.readOffers([o], { market: 'US', currency: 'USD' });
  const sig = offerToSignal(offers[0], { productId: 'sig_rb' });
  assert.equal(sig.value.live_read.status, 'verified');
  assert.equal(sig.value.live_read.stored_price, 22);
  assert.ok(sig.value.live_read.checked_at);
  assert.equal(sig.freshness.observed_at, sig.value.live_read.checked_at, 'observed when the merchant answered, not at crawl time');
  assert.equal(sig.value.variant_count, 2);
  assert.deepEqual(sig.value.variants, [
    { variant_id: BLISS, title: 'Bliss', price: 25, currency: 'USD', in_stock: true, live_verified: true },
    { variant_id: HOPE, title: 'Hope', price: 25, currency: 'USD', in_stock: false, live_verified: true },
  ]);
});

test('the agent sees a currency mismatch named, and no total', async () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const { r } = reader(rareBeauty);
  const { offers } = await r.readOffers([offer({ currency: 'GBP', price: 20 })], { market: 'GB', currency: 'GBP' });
  const sig = offerToSignal(offers[0], {});
  assert.deepEqual({ status: sig.value.live_read.status, merchant_currency: sig.value.live_read.merchant_currency }, { status: 'currency_mismatch', merchant_currency: 'USD' });
  assert.equal(sig.value.merchant_price_verified, false);
});

test('get_offers: a named variant_id reaches the backend as the product sku_id', async () => {
  let fetched;
  const getOffers = makeGetOffers({ variantIdEnabled: true,
    fetchOffers: async (args) => { fetched = args; return { offers: [backendOffer()] }; },
  });
  await getOffers({ payload: { product_id: 'sig_rb', variant_id: HOPE, market: 'US' } });
  assert.equal(fetched.variant_id, HOPE);
  await getOffers({ payload: { product_id: 'sig_rb' } });
  assert.equal('variant_id' in fetched, false, 'absent, the fetch is unchanged');
});

// ------------------------------------------------------------- PR controller review of #2438

test('get_offers variant_id is IGNORED while GET_OFFERS_VARIANT_ID is off: not forwarded, not filtered', async () => {
  let fetched;
  const seedFallback = backendOffer({ execution_spec: { merchant_domain: 'other.com', variant_id: null }, source: { variant_id: HOPE } });
  const res = await makeGetOffers({ fetchOffers: async (args) => { fetched = args; return { offers: [seedFallback] }; } })(
    { payload: { product_id: 'sig_rb', variant_id: HOPE } },
  );
  assert.equal('variant_id' in fetched, false);
  assert.equal(res.signals.length, 1);
  assert.equal('withheld_other_variant_count' in res.metadata, false);
  assert.equal(res.metadata.reason, undefined);
});

test('the get_offers tool declares, describes and forwards variant_id only with GET_OFFERS_VARIANT_ID on', () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const probe = (flag) => {
    const env = { ...process.env };
    delete env.GET_OFFERS_VARIANT_ID;
    if (flag) env.GET_OFFERS_VARIANT_ID = flag;
    const url = require('node:url').pathToFileURL(path.join(__dirname, '..', 'mcp-server', 'src', 'commerceToolSurface.js')).href;
    const code = `const m = await import(${JSON.stringify(url)});
      const t = m.commerceToolDefinitions.find((d) => d.name === 'get_offers');
      console.log(JSON.stringify({ declared: 'variant_id' in t.inputSchema.properties, described: /variant_id/.test(t.description) }));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  assert.deepEqual(probe(''), { declared: false, described: false });
  assert.deepEqual(probe('on'), { declared: true, described: true });
});

test('with no live read, a get_offers signal carries no live_read key at all (flags-off byte identity)', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const sig = offerToSignal(backendOffer(), {});
  assert.equal('live_read' in sig.value, false);
  const empty = offerToSignal(backendOffer({ live_read: {} }), {});
  assert.equal('live_read' in empty.value, false);
});

test('one empty-answer reason, in filter order: variant first, then market currency', async () => {
  const other = backendOffer({ currency: 'USD', execution_spec: { merchant_domain: RB, variant_id: BLISS } });
  const both = await makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({ offers: [other] }) })(
    { payload: { product_id: 'sig_rb', variant_id: HOPE, market: 'SG' } },
  );
  assert.equal(both.metadata.reason, 'variant_not_offered');
  const sameShadeWrongCcy = backendOffer({ currency: 'USD', execution_spec: { merchant_domain: RB, variant_id: HOPE } });
  const ccy = await makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({ offers: [sameShadeWrongCcy] }) })(
    { payload: { product_id: 'sig_rb', variant_id: HOPE, market: 'SG' } },
  );
  assert.equal(ccy.metadata.reason, 'no_offer_in_market_currency');
});

test('a cart that is not exactly ONE readable line is a cart, and not the named variant', async () => {
  const run = (cart_url) => makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({
    offers: [backendOffer({ execution_spec: { merchant_domain: RB, variant_id: null, cart_url }, source: { variant_id: HOPE, variant_match: 'exact' } })],
  }) })({ payload: { product_id: 'sig_rb', variant_id: HOPE } });
  for (const cart of [
    `https://${RB}/cart/${HOPE}:1,${BLISS}:1`,
    `https://${RB}/cart/c/Z2NwLXVzLWNlbnRyYWwx`,
    `https://${RB}/cart/add?id=${HOPE}`,
    'not a url',
  ]) {
    const res = await run(cart);
    assert.equal(res.signals.length, 0, cart);
  }
  const one = await run(`https://${RB}/cart/${HOPE}:2?country=US`);
  assert.equal(one.signals.length, 1);
});

// ------------------------------------------------------------- review of #2438, round 2

test('get_offers variant_id: only offers whose cart IS that variant; the seed fallback copy is withheld', async () => {
  const seedFallback = backendOffer({ execution_spec: { merchant_domain: 'other.com', variant_id: null }, source: { variant_id: HOPE } });
  const wrongInternal = backendOffer({ merchant_id: 'm_int', execution_spec: {}, internal_checkout_items: [{ variant_id: 'v_first' }] });
  const right = backendOffer({ execution_spec: { merchant_domain: RB, variant_id: HOPE } });
  const getOffers = makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({ offers: [seedFallback, wrongInternal, right] }) });
  const res = await getOffers({ payload: { product_id: 'sig_rb', variant_id: HOPE } });
  assert.equal(res.signals.length, 1);
  assert.equal(res.best_offer.value.execution_spec.variant_id, HOPE);
  assert.equal(res.metadata.withheld_other_variant_count, 2);
  const none = await makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({ offers: [seedFallback] }) })({ payload: { product_id: 'sig_rb', variant_id: HOPE } });
  assert.equal(none.metadata.reason, 'variant_not_offered');
});

test('a listed shade whose stock the merchant did not state is not marked live-verified', async () => {
  const store = { US: [variant(BLISS, 2500, 'USD', true), { ...variant(HOPE, 2500, 'USD', true), availability: {} }] };
  const { r } = reader(store);
  const o = offer({ variants: [{ variant_id: BLISS, title: 'Bliss' }, { variant_id: HOPE, title: 'Hope' }] });
  const { offers } = await r.readOffers([o], { market: 'US', currency: 'USD' });
  const hope = offers[0].variants.find((v) => v.variant_id === HOPE);
  assert.equal(hope.live_verified, undefined);
});

test('get_offers variant_id: the backend marking an offer variant_match exact keeps it with no cart (round 3)', async () => {
  // A sold-out or non-Shopify seller of the variant: no cart, but the backend matched the variant.
  const exactNoCart = backendOffer({ execution_spec: { merchant_domain: 'other.com', variant_id: null }, source: { variant_id: HOPE, variant_match: 'exact' } });
  const fallback = backendOffer({ execution_spec: { merchant_domain: 'third.com', variant_id: null }, source: { variant_id: HOPE, variant_match: 'fallback' } });
  const res = await makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({ offers: [exactNoCart, fallback] }) })({ payload: { product_id: 'sig_rb', variant_id: HOPE } });
  assert.equal(res.signals.length, 1);
  assert.equal(res.metadata.withheld_other_variant_count, 1);
});

test('get_offers variant_id: a cart for ANOTHER shade is withheld even when the backend says exact (round 4)', async () => {
  // An attached seed builds its cart from the operator's attached shade whatever was asked (backend repro).
  const wrongCart = backendOffer({
    execution_spec: { merchant_domain: RB, variant_id: BLISS, cart_url: `https://${RB}/cart/${BLISS}:1` },
    source: { variant_id: HOPE, variant_match: 'exact' },
  });
  const res = await makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({ offers: [wrongCart] }) })({ payload: { product_id: 'sig_rb', variant_id: HOPE } });
  assert.equal(res.signals.length, 0);
  assert.equal(res.metadata.reason, 'variant_not_offered');
});

test('get_offers variant_id: a cart permalink with no variant_id still decides (the cart is what is bought)', async () => {
  const run = (offer) => makeGetOffers({ variantIdEnabled: true, fetchOffers: async () => ({ offers: [offer] }) })({ payload: { product_id: 'sig_rb', variant_id: HOPE } });
  const wrong = await run(backendOffer({
    execution_spec: { merchant_domain: RB, variant_id: null, cart_url: `https://${RB}/cart/${BLISS}:1?country=US` },
    source: { variant_id: HOPE, variant_match: 'exact' },
  }));
  assert.equal(wrong.signals.length, 0);
  assert.equal(wrong.metadata.reason, 'variant_not_offered');
  const same = await run(backendOffer({
    execution_spec: { merchant_domain: RB, variant_id: '', cart_url: `https://${RB}/cart/${HOPE}:2` },
    source: { variant_id: HOPE, variant_match: 'fallback' },
  }));
  assert.equal(same.signals.length, 1);
});

// ------------------------------------------------------------- freshness-gated offers (pivota-backend #2629)

function flaggedOffer(extra = {}) {
  // As offers.resolve returns it to an opted-in caller: no cart, no stock claim, a stale price.
  return backendOffer({
    price: 22,
    in_stock: undefined,
    availability: 'unknown',
    execution_spec: { merchant_domain: RB, variant_id: null, cart_url: null },
    requires_live_verification: { reasons: ['stale_snapshot'], price_stale: true, lookup_variant_id: BLISS },
    source: { type: 'external_seed', seed_id: 'eps_rb', canonical_url: `https://${RB}/products/soft-pinch-liquid-blush` },
    variants: [{ variant_id: BLISS, title: 'Bliss', price: 22, currency: 'USD' }, { variant_id: '99999999999', title: 'Other', price: 22, currency: 'USD' }],
    ...extra,
  });
}

test('a flagged offer with no cart is looked up by the variant the backend names', () => {
  assert.deepEqual(lookupIdsFor(flaggedOffer()), [BLISS, '99999999999'], 'its own variant first, then its listed options');
  assert.deepEqual(lookupIdsFor(flaggedOffer({ requires_live_verification: { reasons: ['stale_snapshot'] } })), []);
});

test('get_offers serves a flagged offer ONLY when the merchant just verified it, at the merchant price', async () => {
  const { r } = reader(rareBeauty);
  const res = await makeGetOffers({
    fetchOffers: async () => ({ offers: [flaggedOffer()] }),
    readOffersLive: (offers, ctx) => r.readOffers(offers, ctx),
    liveVerificationOptIn: () => true,
  })({ payload: { product_id: 'sig_rb', market: 'US' } });
  assert.equal(res.signals.length, 1);
  const v = res.best_offer.value;
  assert.equal(v.price, 25, 'the live price, never the stale 22');
  assert.equal(v.stock_verified, true);
  assert.equal(v.merchant_price_verified, true);
  assert.equal(res.metadata.withheld_unverified_count, undefined);
});

test('get_offers withholds a flagged offer the live read did not verify (shadow, off, failure, no market)', async () => {
  const cases = [
    { name: 'no live read at all', deps: {} },
    { name: 'shadow', deps: { readOffersLive: (o, ctx) => reader(rareBeauty, { mode: 'shadow' }).r.readOffers(o, ctx) } },
    { name: 'merchant has no such variant', deps: { readOffersLive: (o, ctx) => reader({ US: [] }).r.readOffers(o, ctx) } },
  ];
  for (const c of cases) {
    const res = await makeGetOffers({ fetchOffers: async () => ({ offers: [flaggedOffer(), backendOffer({ merchant_id: 'other' })] }), ...c.deps })(
      { payload: { product_id: 'sig_rb', market: 'US' } },
    );
    assert.equal(res.signals.length, 1, c.name);
    assert.equal(res.best_offer.value.merchant_id, 'other', c.name);
    assert.equal(res.metadata.withheld_unverified_count, 1, c.name);
  }
  const only = await makeGetOffers({ fetchOffers: async () => ({ offers: [flaggedOffer()] }) })({ payload: { product_id: 'sig_rb', market: 'US' } });
  assert.equal(only.signals.length, 0);
  assert.equal(only.metadata.reason, 'offer_needs_live_verification');
});

test('get_offers asks for flagged offers only with a declared market and the read enforcing', async () => {
  const seen = [];
  const mk = (optIn) => makeGetOffers({ fetchOffers: async (a) => { seen.push(a); return { offers: [] }; }, liveVerificationOptIn: () => optIn });
  await mk(true)({ payload: { product_id: 'p', market: 'US' } });
  await mk(true)({ payload: { product_id: 'p' } });
  await mk(false)({ payload: { product_id: 'p', market: 'US' } });
  await makeGetOffers({ fetchOffers: async (a) => { seen.push(a); return { offers: [] }; } })({ payload: { product_id: 'p', market: 'US' } });
  assert.deepEqual(seen.map((a) => a.include_live_verification === true), [true, false, false, false]);
});

test('STRUCTURAL: the server opts in only while the offer reader enforces, as includeLiveVerificationOffers', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(src, /liveVerificationOptIn: liveOfferVerificationOptIn,/);
  const i = src.indexOf('function liveOfferVerificationOptIn() {');
  assert.ok(i > 0);
  // Never for a synthetic call (src/guardrails/syntheticContext.js), then only while the reader enforces.
  assert.match(src.slice(i, i + 300), /if \(!syntheticLiveReadsAllowed\(\)\) return false;\s+const reader = getUcpLiveOfferReader\(\);\s+return Boolean\(reader && reader\.mode === 'enforce'\);/);
  assert.match(src, /\.\.\.\(include_live_verification \? \{ includeLiveVerificationOffers: true \} : \{\}\),/);
});

test('a flagged offer verifies only if the merchant answers under the product its page names', async () => {
  const run = (src) => makeGetOffers({
    fetchOffers: async () => ({ offers: [flaggedOffer({ source: { type: 'external_seed', canonical_url: src } })] }),
    readOffersLive: (offers, ctx) => reader(rareBeauty).r.readOffers(offers, ctx),
    liveVerificationOptIn: () => true,
  })({ payload: { product_id: 'sig_rb', market: 'US' } });
  assert.equal((await run(`https://${RB}/en-us/products/soft-pinch-liquid-blush`)).signals.length, 1, 'same handle (subfolder ok)');
  const other = await run(`https://${RB}/products/soft-pinch-liquid-blush-mini`);
  assert.equal(other.signals.length, 0);
  assert.equal(other.metadata.reason, 'offer_needs_live_verification');
  assert.equal((await run(`https://${RB}/pages/whatever`)).signals.length, 0, 'no handle, no verification');
  const { handle: _h, ...noHandleStore } = rareBeauty;
  const quiet = reader(noHandleStore);
  const silent = await makeGetOffers({
    fetchOffers: async () => ({ offers: [flaggedOffer()] }),
    readOffersLive: (offers, ctx) => quiet.r.readOffers(offers, ctx),
    liveVerificationOptIn: () => true,
  })({ payload: { product_id: 'sig_rb', market: 'US' } });
  assert.equal(silent.signals.length, 0, 'a merchant answer that names no product handle verifies nothing');
  assert.equal(quiet.logs[0].hosts[0].reason, 'handle_unknown', 'and it says why');
});

test('KR/JP and Markets URLs name the page the merchant answers for: encoded non-Latin, zh-hant, underscore, .json', async () => {
  // A Korean store's page URL carries its Hangul handle percent-encoded. No captured lookup_catalog answer
  // shows which form its `handle` takes, so both forms must match, and another product must not.
  const KO = '라네즈-립-슬리핑-마스크';
  const run = async (src, handle) => {
    const { r, logs } = reader({ ...rareBeauty, handle });
    const res = await makeGetOffers({
      fetchOffers: async () => ({ offers: [flaggedOffer({ source: { type: 'external_seed', canonical_url: src } })] }),
      readOffersLive: (offers, ctx) => r.readOffers(offers, ctx),
      liveVerificationOptIn: () => true,
    })({ payload: { product_id: 'sig_rb', market: 'US' } });
    return { served: res.signals.length, reason: logs[0] && logs[0].hosts[0] && logs[0].hosts[0].reason };
  };
  const enc = encodeURIComponent(KO);
  assert.equal((await run(`https://${RB}/products/${enc}`, KO)).served, 1, 'encoded page, Unicode answer');
  assert.equal((await run(`https://${RB}/products/${enc}`, enc)).served, 1, 'encoded page, encoded answer');
  assert.equal((await run(`https://${RB}/products/${enc}`, enc.toLowerCase())).served, 1, 'escapes in lowercase hex');
  assert.equal((await run(`https://${RB}/ko/collections/lips/products/${enc}?variant=${BLISS}`, KO)).served, 1, 'locale + collection + query');
  assert.equal((await run(`https://${RB}/zh-hant/products/soft-pinch-liquid-blush`, 'soft-pinch-liquid-blush')).served, 1, 'zh-hant locale');
  assert.equal((await run(`https://${RB}/products/soft_pinch_blush`, 'soft_pinch_blush')).served, 1, 'underscore handle');
  assert.equal((await run(`https://${RB}/products/soft-pinch-liquid-blush.json`, 'soft-pinch-liquid-blush')).served, 1, '.json suffix');
  // Still refused: another product, in either script, or an underscore spelling of a hyphen handle.
  const otherKo = await run(`https://${RB}/products/${encodeURIComponent('라네즈-립-밤')}`, KO);
  assert.deepEqual(otherKo, { served: 0, reason: 'other_product' });
  assert.deepEqual(await run(`https://${RB}/products/soft_pinch_liquid_blush`, 'soft-pinch-liquid-blush'), { served: 0, reason: 'other_product' });
  assert.deepEqual(await run(`https://${RB}/products/${enc}`, 'lip-sleeping-mask'), { served: 0, reason: 'other_product' });
  // A malformed escape or a non-product path names no handle: withheld, never matched.
  assert.deepEqual(await run(`https://${RB}/products/%E0%A4`, 'soft-pinch-liquid-blush'), { served: 0, reason: 'handle_unknown' });
  assert.deepEqual(await run(`https://${RB}/products/a.b`, 'a.b'), { served: 0, reason: 'handle_unknown' });
});

test('a verified flagged offer shows a price only for the options the merchant just answered', async () => {
  const res = await makeGetOffers({
    fetchOffers: async () => ({ offers: [flaggedOffer()] }),
    readOffersLive: (offers, ctx) => reader(rareBeauty).r.readOffers(offers, ctx),
    liveVerificationOptIn: () => true,
  })({ payload: { product_id: 'sig_rb', market: 'US' } });
  const opts = res.best_offer.value.variants;
  const bliss = opts.find((o) => o.variant_id === BLISS);
  const other = opts.find((o) => o.variant_id === '99999999999');
  assert.equal(bliss.price, 25);
  assert.equal(bliss.live_verified, true);
  assert.equal(other.price, undefined, 'a stale option shows no price');
  assert.equal(other.in_stock, null);
});

test('the empty-answer reason names the LAST filter that emptied it (live verification after currency)', async () => {
  const gbp = backendOffer({ merchant_id: 'gbp', currency: 'GBP' });
  const res = await makeGetOffers({ fetchOffers: async () => ({ offers: [gbp, flaggedOffer()] }) })(
    { payload: { product_id: 'sig_rb', market: 'US' } },
  );
  assert.equal(res.signals.length, 0);
  assert.equal(res.metadata.withheld_other_currency_count, 1);
  assert.equal(res.metadata.withheld_unverified_count, 1);
  assert.equal(res.metadata.reason, 'offer_needs_live_verification');
});

function boundSku(sku) {
  return { variant_id: BLISS, sku_state: 'sha256',
    sku_sha256: require('node:crypto').createHash('sha256').update(sku).digest('hex') };
}

function freshReferral() {
  const page = 'https://' + RB + '/products/' + rareBeauty.handle;
  return offer({
    price: 19, purchase_route: 'affiliate_outbound', cart_prefilled: false,
    source: { type: 'external_seed', seed_id: 'eps_rb', variant_id: BLISS, variant_match: 'exact',
      referral_lookup_v2: { variant_id: BLISS, sku_state: 'absent' }, canonical_url: page, destination_url: page },
    execution_spec: { merchant_domain: RB, pdp_url: page + '?utm_source=pivota', variant_id: null, cart_url: null },
  });
}

test('get_offers reads a fresh referral without minting a cart, quote, or public lookup field', async () => {
  const { r, calls } = reader(rareBeauty);
  const get = makeGetOffers({
    variantIdEnabled: true, liveVerificationOptIn: () => true,
    fetchOffers: async args => {
      assert.equal(args.include_live_verification, true);
      return { offers: [freshReferral()] };
    },
    readOffersLive: r.readOffers,
  });
  const result = await get({ product_id: 'sig_rb', variant_id: BLISS, market: 'US' });
  const { value } = result.signals[0];
  assert.equal(value.live_read.status, 'verified');
  assert.equal(value.price, 25);
  assert.equal(value.stock_verified, true);
  assert.equal(value.merchant_price_verified, true);
  assert.equal(value.execution_spec.cart_url, null);
  assert.equal(value.execution_spec.variant_id, null);
  assert.ok(!value.execution_spec.expected_total_expires_at);
  assert.ok(!JSON.stringify(result).includes('live_lookup_variant_id'));
  assert.ok(!JSON.stringify(result).includes('referral_lookup_v2'));
  assert.deepEqual(calls[1][2], ['gid://shopify/ProductVariant/' + BLISS]);
  const other = await get({ product_id: 'sig_rb', variant_id: HOPE, market: 'US' });
  assert.deepEqual(other.signals, []);
});

test('read-only seed binding rejects wrong seller, selection, page, subscription and ambiguous options', async () => {
  const { r, calls } = reader(rareBeauty);
  for (const change of [
    o => delete o.source.referral_lookup_v2,
    o => { o.source.variant_id = HOPE; },
    o => { o.source.variant_match = 'fallback'; },
    o => { o.source.external_product_id = BLISS; },
    o => { o.source.destination_url += '?selling_plan=123'; },
    o => { o.source.canonical_url = '/products/' + rareBeauty.handle; },
    o => {
      const unsupported = 'https://' + RB + '/products/item™';
      o.source.canonical_url = o.source.destination_url = o.execution_spec.pdp_url = unsupported;
    },
    o => { o.source.canonical_url += '?variant=' + HOPE; },
    o => { o.source.variant_id = '/products/another?variant=' + BLISS; },
    o => { o.execution_spec.pdp_url = 'https://other.example/products/' + rareBeauty.handle; },
    o => { o.merchant_id = 'other.example'; },
    o => { o.execution_spec.merchant_domain = null; },
    o => { delete o.source.variant_match; o.variant_count = 2; },
  ]) {
    const input = freshReferral();
    change(input);
    const { offers: [answer] } = await r.readOffers([input], { market: 'US', currency: 'USD' });
    assert.equal(answer.live_read.status, 'skipped');
  }
  assert.equal(calls.length, 0);
});

test('single option referrals support JSON-LD ids and still require a matching merchant handle and currency', async () => {
  const input = freshReferral();
  delete input.source.variant_match;
  input.source.variant_id = '/products/' + rareBeauty.handle + '?variant=' + BLISS + '#offer';
  for (const [handle, market, currency, status] of [
    [rareBeauty.handle, 'US', 'USD', 'verified'], [null, 'US', 'USD', 'error'],
    ['wrong', 'US', 'USD', 'error'], [rareBeauty.handle, 'GB', 'GBP', 'currency_mismatch'],
  ]) {
    const { r } = reader({ ...rareBeauty, handle });
    const { offers: [answer] } = await r.readOffers([input], { market, currency });
    assert.equal(answer.live_read.status, status);
    const { offerLiveVerificationClaims } = require('../src/services/offerLiveVerification');
    assert.equal(offerLiveVerificationClaims(answer, { market, currency }), null);
  }
});


test('every referral page must agree with the declared market before discovery', async () => {
  for (const key of ['canonical_url', 'destination_url', 'pdp_url']) {
    for (const query of ['country=CA', 'currency=EUR', 'country=US&Country=CA', 'market=GB', 'currency=']) {
      const { r, calls } = reader(rareBeauty);
      const o = freshReferral();
      const page = key === 'pdp_url' ? o.execution_spec : o.source;
      page[key] += (page[key].includes('?') ? '&' : '?') + query;
      const { offers: [result] } = await r.readOffers([o], { market: 'US', currency: 'USD' });
      assert.equal(result.live_read.status, 'skipped');
      assert.equal(calls.length, 0);
    }
  }
  const { r } = reader(rareBeauty);
  const o = freshReferral();
  o.source.canonical_url += '?country=us&currency=USD';
  const { offers: [result] } = await r.readOffers([o], { market: 'US', currency: 'USD' });
  assert.equal(result.live_read.status, 'verified');
});

test('contradictory merchant evidence is rejected independent of row order', () => {
  const { parseLookup } = require('../src/services/ucpLiveOfferRead');
  const item = variant(BLISS, 2500, 'USD', true);
  const row = (v, handle = 'blush') => ({ handle, variants: [v] });
  const a = row(item);
  assert.equal(parseLookup({ products: [a, row({ ...item })] }).error, false);
  for (const b of [row(variant(BLISS, 7500, 'USD', true)), row(variant(BLISS, 2500, 'USD', false)),
    row(variant(BLISS, 2500, 'EUR', true)), row(item, 'different')]) {
    for (const products of [[a, b], [b, a], [a, b, a]]) {
      const result = parseLookup({ products });
      assert.equal(result.error, true);
      assert.equal(result.variants.has(BLISS), false);
    }
  }
  assert.equal(parseLookup({ products: [a], messages: [{ code: 'not_found', content: item.id }] }).error, true);
});

test('read-only referral binding aligns www. storefront hosts and /collections/ paths while rejecting subdomains and foreign locale prefixes', async () => {
  const bareRb = RB.replace(/^www\./, '');
  const wwwPage = 'https://' + RB + '/products/' + rareBeauty.handle;
  const bareCollection = 'https://' + bareRb + '/collections/all/products/' + rareBeauty.handle;
  const mixed = freshReferral();
  delete mixed.source.variant_match;
  mixed.merchant_id = bareRb;
  mixed.execution_spec.merchant_domain = RB;
  mixed.execution_spec.pdp_url = wwwPage + '?utm_source=pivota';
  mixed.source.canonical_url = wwwPage;
  mixed.source.destination_url = bareCollection;
  {
    const { r, calls } = reader(rareBeauty);
    const get = makeGetOffers({
      variantIdEnabled: true, liveVerificationOptIn: () => true,
      fetchOffers: async () => ({ offers: [mixed] }),
      readOffersLive: r.readOffers,
    });
    const res = await get({ product_id: 'sig_rb', market: 'US' });
    const { value } = res.signals[0];
    assert.equal(value.live_read.status, 'verified');
    assert.equal(value.price, 25);
    assert.equal(value.stock_verified, true);
    assert.equal(value.merchant_price_verified, true);
    assert.equal(value.cart_prefilled, false);
    assert.equal(value.execution_spec.cart_url, null);
    assert.equal(value.execution_spec.variant_id, null);
    assert.equal(value.execution_spec.expected_item_total, null);
    assert.ok(!JSON.stringify(res).includes('live_lookup_variant_id'));
    assert.ok(!JSON.stringify(res).includes('referral_lookup_v2'));
    assert.equal(calls.length, 2);
  }
  // Matching US locale prefix is accepted; foreign locale country prefix, other subdomains, and www.tld are rejected.
  const usLocale = freshReferral();
  usLocale.source.destination_url = 'https://' + RB + '/en-us/products/' + rareBeauty.handle;
  {
    const { r } = reader(rareBeauty);
    const { offers: [ok] } = await r.readOffers([usLocale], { market: 'US', currency: 'USD' });
    assert.equal(ok.live_read.status, 'verified');
  }
  for (const mutate of [
    o => { o.source.destination_url = 'https://shop.' + bareRb + '/products/' + rareBeauty.handle; },
    o => { o.source.destination_url = 'https://www.' + RB + '/products/' + rareBeauty.handle; },
    o => { o.merchant_id = 'www.com'; o.execution_spec.merchant_domain = 'www.com'; },
    o => { o.source.destination_url = 'https://' + bareRb + '/en-ca/products/' + rareBeauty.handle; },
    o => { o.execution_spec.pdp_url = 'https://' + RB + '/en-gb/products/' + rareBeauty.handle; },
    o => { o.source.destination_url = 'https://' + bareRb + ':8443/products/' + rareBeauty.handle; },
    o => { o.source.destination_url = 'https://user:pass@' + bareRb + '/products/' + rareBeauty.handle; },
  ]) {
    const { r, calls } = reader(rareBeauty);
    const bad = freshReferral();
    mutate(bad);
    const { offers: [out] } = await r.readOffers([bad], { market: 'US', currency: 'USD' });
    assert.equal(out.live_read.status, 'skipped');
    assert.equal(calls.length, 0);
  }
});

test('real createUcpLiveOfferReader composes referralLookupId with catalogGuard on read-only referrals', async () => {
  const input = freshReferral();
  delete input.source.variant_match;
  let allowedCalls = 0;
  let acceptsCalls = 0;
  const { r, calls } = reader(rareBeauty);
  const { offers: [verified] } = await r.readOffers([input], {
    market: 'US',
    currency: 'USD',
    freshMerchantRead: true,
    catalogGuard: {
      allowed(o, host, variantId) {
        allowedCalls += 1;
        return o === input && host === RB && variantId === BLISS;
      },
      accepts(o, payload) {
        acceptsCalls += 1;
        return o === input && Array.isArray(payload?.products);
      },
    },
  });
  assert.equal(verified.live_read.status, 'verified');
  assert.equal(verified.price, 25);
  assert.equal(verified.merchant_price_verified, true);
  assert.equal(verified.stock_verified, true);
  assert.ok(allowedCalls >= 2);
  assert.equal(acceptsCalls, 1);
  assert.equal(calls.length, 2);

  // Guard refusal or handle mismatch still fails closed on the real reader.
  const { r: wrongHandleReader } = reader({ ...rareBeauty, handle: 'other-product' });
  const { offers: [mismatch] } = await wrongHandleReader.readOffers([freshReferral()], {
    market: 'US',
    currency: 'USD',
    freshMerchantRead: true,
    catalogGuard: { allowed: () => true, accepts: () => true },
  });
  assert.equal(mismatch.live_read.status, 'error');

  // variant_gone on a read-only referral records the exact referral lookup id in priceCache.
  const goneCalls = [];
  const goneReader = createUcpLiveOfferReader({
    ucpClient: fakeClient({ US: [], handle: rareBeauty.handle }),
    mode: 'enforce',
    priceCache: { recordVerifiedPrice() {}, recordVariantGone(ev) { goneCalls.push(ev); } },
  });
  const goneOffer = freshReferral();
  goneOffer.source.canonical_url += '?country=US&currency=USD';
  const { offers: [gone] } = await goneReader.readOffers([goneOffer], { market: 'US', currency: 'USD' });
  assert.equal(gone.live_read.status, 'variant_gone');
  assert.equal(goneCalls.length, 1);
  assert.equal(goneCalls[0].variant_id, BLISS);
});

test('read-only referral lookup blocks contradictory variant and SKU selectors before any mock merchant lookup', async () => {
  const page = 'https://' + RB + '/products/' + rareBeauty.handle;
  const cases = [
    ['pdp_sku', o => { o.execution_spec.pdp_url = page + '?sku=SHADE-2'; }],
    ['pdp_uppercase_sku', o => { o.execution_spec.pdp_url = page + '?SKU=SHADE-2'; }],
    ['pdp_options', o => { o.execution_spec.pdp_url = page + '?option_values=1,2'; }],
    ['encoded_options', o => { o.source.destination_url = page + '?option%5Fvalues=1%2C2'; }],
    ['mixed_options', o => { o.source.canonical_url = page + '?variant=' + BLISS + '&option_values=1,2'; }],
    ['selected_camel', o => { o.source.canonical_url = page + '?selectedVariantId=' + HOPE; }],
    ['selected_sku', o => { o.source.canonical_url = page + '?selectedSkuId=' + HOPE; }],
    ['invalid_sku_digest', o => { o.source.referral_lookup_v2 = boundSku('RED-S'); o.source.referral_lookup_v2.sku_sha256 = 'invalid'; }],
    ['contradictory_sku_digest', o => { o.source.referral_lookup_v2 = boundSku('BLUE-M'); o.source.sku = 'RED-S'; }],
    ['pdp_blank_sku', o => { o.execution_spec.pdp_url = page + '?sku='; }],
    ['pdp_encoded_sku', o => { o.execution_spec.pdp_url = page + '?%73ku=SHADE-2'; }],
    ['pdp_variant_and_sku', o => { o.execution_spec.pdp_url = page + '?variant=' + BLISS + '&sku=SHADE-2'; }],
    ['pdp_sku_id', o => { o.execution_spec.pdp_url = page + '?sku_id=SHADE-2'; }],
    ['pdp_variant_id', o => { o.execution_spec.pdp_url = page + '?variant_id=' + HOPE; }],
    ['pdp_uppercase_variant', o => { o.execution_spec.pdp_url = page + '?Variant=' + BLISS; }],
    ['pdp_mixed_case_variant', o => { o.execution_spec.pdp_url = page + '?variant=' + BLISS + '&Variant=' + HOPE; }],
    ['pdp_uppercase_selling_plan', o => { o.execution_spec.pdp_url = page + '?Selling_Plan=123'; }],
    ['pdp_fragment_sku', o => { o.execution_spec.pdp_url = page + '#sku=SHADE-2'; }],
    ['pdp_fragment_variant', o => { o.execution_spec.pdp_url = page + '#variant=' + HOPE; }],
    ['pdp_control_char_variant', o => { o.execution_spec.pdp_url = page + '?variant=4373\n4829564039'; }],
    ['dest_sku', o => { o.source.destination_url = page + '?sku=SHADE-2'; }],
    ['canonical_sku', o => { o.source.canonical_url = page + '?sku=SHADE-2'; }],
    ['offer_url_other_variant', o => { o.url = page + '?variant=' + HOPE; }],
    ['offer_url_sku', o => { o.url = page + '?sku=SHADE-2'; }],
    ['offer_url_other_product', o => { o.url = 'https://' + RB + '/products/other-product'; }],
    ['offer_product_url_sku', o => { o.product_url = page + '?sku=SHADE-2'; }],
    ['source_product_url_variant', o => { o.source.product_url = page + '?variant=' + HOPE; }],
    ['source_variant_jsonld_with_sku', o => { o.source.variant_id = '/products/' + rareBeauty.handle + '?variant=' + BLISS + '&sku=SHADE-2#offer'; }],
    ['source_variant_jsonld_with_upper_variant', o => { o.source.variant_id = '/products/' + rareBeauty.handle + '?variant=' + BLISS + '&Variant=' + HOPE; }],
    ['offer_variant_id_conflict', o => { o.variant_id = HOPE; }],
    ['offer_shopify_variant_id_conflict', o => { o.shopify_variant_id = HOPE; }],
    ['source_shopify_variant_id_conflict', o => { o.source.shopify_variant_id = HOPE; }],
    ['source_source_variant_id_conflict', o => { o.source.source_variant_id = HOPE; }],
    ['source_selected_variant_id_conflict', o => { o.source.selected_variant_id = HOPE; }],
    ['source_retailer_variant_id_conflict', o => { o.source.retailer_variant_id = HOPE; }],
    ['spec_lookup_variant_id_conflict', o => { o.execution_spec.lookup_variant_id = HOPE; }],
    ['unscoped_default_variant_conflict', o => { delete o.source.variant_match; o.default_variant_id = HOPE; }],
    ['unscoped_single_variant_mismatch', o => { delete o.source.variant_match; o.variants = [{ variant_id: HOPE, title: 'Hope' }]; }],
    ['scoped_variants_missing_target', o => { o.variants = [{ variant_id: HOPE, title: 'Hope' }]; }],
    ['scoped_variants_duplicate_target', o => { o.variants = [{ variant_id: BLISS }, { variant_id: BLISS }]; }],
    ['scoped_variant_entry_url_sku', o => { o.variants = [{ variant_id: BLISS, url: page + '?sku=SHADE-2' }]; }],
    ['offer_sku_vs_sku_id', o => { o.sku = 'SKU-A'; o.sku_id = 'SKU-B'; }],
    ['offer_sku_vs_source_sku', o => { o.sku = 'SKU-A'; o.source.sku = 'SKU-B'; }],
    ['source_sku_vs_variant_sku', o => { o.source.sku = 'SKU-A'; o.variants = [{ variant_id: BLISS, sku: 'SKU-B' }]; }],
    ['source_sku_url_shaped', o => { o.source.sku = page + '?variant=' + HOPE; }],
  ];

  for (const [name, mutate] of cases) {
    const { r, calls } = reader(rareBeauty);
    const input = freshReferral();
    mutate(input);
    const get = makeGetOffers({
      variantIdEnabled: true, liveVerificationOptIn: () => true,
      fetchOffers: async () => ({ offers: [input] }),
      readOffersLive: r.readOffers,
    });
    const res = await get({ product_id: 'sig_rb', market: 'US' });
    const { value } = res.signals[0];
    assert.equal(value.live_read.status, 'skipped', name);
    assert.equal(value.merchant_price_verified, null, name);
    assert.equal(value.stock_verified, null, name);
    assert.equal(calls.length, 0, name + ': must never call merchant lookup');
  }
});

test('read-only referral lookup rejects contradictory merchant UCP URL or SKU answers', async () => {
  const page = 'https://' + RB + '/products/' + rareBeauty.handle;
  const makeCustomReader = (productOverride, variantOverride) => {
    const ucpClient = {
      async discoverEndpoint(base) { return { mcpEndpoint: base + '/api/ucp/mcp' }; },
      async lookupCatalog() {
        return toolResult({
          ucp: { version: '2026-08-25' },
          products: [{
            id: 'gid://shopify/Product/1',
            handle: rareBeauty.handle,
            ...productOverride,
            variants: [{ ...variant(BLISS, 2500, 'USD', true, 'Bliss'), ...variantOverride }],
          }],
        });
      },
    };
    return createUcpLiveOfferReader({ ucpClient, mode: 'enforce' });
  };

  for (const [name, prodOver, varOver, offerEdit] of [
    ['merchant_product_url_other_product', { url: 'https://' + RB + '/products/other' }, {}, null],
    ['merchant_product_url_sku', { url: page + '?sku=SHADE-2' }, {}, null],
    ['merchant_product_url_encoded_fragment', { url: page + '#%76ariant=' + HOPE }, {}, null],
    ['merchant_product_url_product_sku_fragment', { url: page + '#product_sku=RED-S' }, {}, null],
    ['merchant_product_url_encoded_eq_fragment', { url: page + '#variant%3D' + HOPE }, {}, null],
    ['merchant_product_url_array', { url: [page] }, {}, null],
    ['merchant_product_online_store_url_fragment', { online_store_url: page + '#option%5Fvalues=1,2' }, {}, null],
    ['merchant_variant_url_other_variant', {}, { url: page + '?variant=' + HOPE }, null],
    ['merchant_variant_url_sku', {}, { url: page + '?variant=' + BLISS + '&sku=SHADE-2' }, null],
    ['merchant_variant_options', {}, { url: page + '?option_values=1,2' }, null],
    ['merchant_variant_url_selling_plan', {}, { url: page + '?variant=' + BLISS + '&selling_plan=9' }, null],
    ['merchant_variant_url_encoded_fragment', {}, { url: page + '?variant=' + BLISS + '#%76ariant=' + HOPE }, null],
    ['merchant_variant_url_matching_fragment', {}, { url: page + '#variant=' + BLISS }, null],
    ['merchant_variant_url_encoded_opt_fragment', {}, { url: page + '#option%5Fvalues=990001%2C990002' }, null],
    ['merchant_variant_url_product_sku_fragment', {}, { url: page + '#product_sku=RED-S' }, null],
    ['merchant_variant_selectedVariantId_conflict', {}, { selectedVariantId: HOPE }, null],
    ['merchant_product_selected_variant_id_conflict', { selected_variant_id: HOPE }, {}, null],
    ['merchant_product_selectedVariantId_conflict', { selectedVariantId: HOPE }, {}, null],
    ['merchant_product_variant_id_conflict', { variant_id: HOPE }, {}, null],
    ['merchant_product_default_variant_id_conflict', { default_variant_id: HOPE }, {}, null],
    ['merchant_product_selected_variant_dict_conflict', { selected_variant: { id: HOPE } }, {}, null],
    ['merchant_product_sku_conflict', { sku: 'SKU-OTHER' }, {}, null],
    ['merchant_product_domain_conflict', { domain: 'other.example' }, {}, null],
    ['merchant_product_shop_object_conflict', { shop: { domain: 'other.example' } }, {}, null],
    ['merchant_product_currency_conflict', { currency: 'EUR' }, {}, null],
    ['merchant_product_handle_array_coercion', { handle: [rareBeauty.handle] }, {}, null],
    ['merchant_variant_selected_false', {}, { selected: false }, null],
    ['merchant_variant_available_conflict', {}, { available: false }, null],
    ['merchant_variant_selling_plan_id', {}, { selling_plan_id: 'plan_1' }, null],
    ['merchant_variant_option_values', {}, { option_values: ['990001'] }, null],
    ['merchant_variant_cart_url_other_variant', {}, { cart_url: 'https://' + RB + '/cart/' + HOPE + ':1' }, null],
    ['merchant_variant_product_sku_conflict', {}, { product_sku: 'SKU-OTHER' }, null],
    ['merchant_variant_gtin_conflict', {}, { gtin: '0123456789012', barcode: '9999999999999' }, null],
    ['merchant_sku_mismatch', {}, { sku: 'SKU-MERCHANT-B' }, o => { o.source.sku = 'SKU-SEED-A'; o.source.referral_lookup_v2 = boundSku(o.source.sku); }],
  ]) {
    const r = makeCustomReader(prodOver, varOver);
    const input = freshReferral();
    if (offerEdit) offerEdit(input);
    const { offers: [out] } = await r.readOffers([input], { market: 'US', currency: 'USD' });
    assert.equal(out.live_read.status, 'error', name);
    assert.notEqual(out.merchant_price_verified, true, name);
    assert.notEqual(out.stock_verified, true, name);
  }

  // Additional merchant seller/selection conflicts: endpoint host mismatch, top-level context/selection,
  // duplicate product.id mismatch, and sibling variant marked selected or aliasing the target ID.
  for (const [name, customClient] of [
    ['other_seller_mcp_endpoint', {
      async discoverEndpoint() { return { mcpEndpoint: 'https://other.example/api/ucp/mcp' }; },
      async lookupCatalog() { throw new Error('must_not_call_other_seller_endpoint'); },
    }],
    ['payload_selected_variant_conflict', {
      async discoverEndpoint(base) { return { mcpEndpoint: base + '/api/ucp/mcp' }; },
      async lookupCatalog() {
        return toolResult({
          ucp: { version: '2026-08-25' },
          selected_variant_id: HOPE,
          products: [{ id: 'gid://shopify/Product/1', handle: rareBeauty.handle, variants: [variant(BLISS, 2500, 'USD', true)] }],
        });
      },
    }],
    ['payload_context_country_conflict', {
      async discoverEndpoint(base) { return { mcpEndpoint: base + '/api/ucp/mcp' }; },
      async lookupCatalog() {
        return toolResult({
          ucp: { version: '2026-08-25' },
          context: { address_country: 'GB' },
          products: [{ id: 'gid://shopify/Product/1', handle: rareBeauty.handle, variants: [variant(BLISS, 2500, 'USD', true)] }],
        });
      },
    }],
    ['two_distinct_products_same_variant', {
      async discoverEndpoint(base) { return { mcpEndpoint: base + '/api/ucp/mcp' }; },
      async lookupCatalog() {
        const v = variant(BLISS, 2500, 'USD', true);
        return toolResult({
          ucp: { version: '2026-08-25' },
          products: [
            { id: 'gid://shopify/Product/1', handle: rareBeauty.handle, variants: [v] },
            { id: 'gid://shopify/Product/2', handle: rareBeauty.handle, variants: [{ ...v }] },
          ],
        });
      },
    }],
    ['sibling_variant_marked_selected', {
      async discoverEndpoint(base) { return { mcpEndpoint: base + '/api/ucp/mcp' }; },
      async lookupCatalog() {
        return toolResult({
          ucp: { version: '2026-08-25' },
          products: [{
            id: 'gid://shopify/Product/1',
            handle: rareBeauty.handle,
            variants: [
              variant(BLISS, 2500, 'USD', true),
              { ...variant(HOPE, 2500, 'USD', true), selected: true },
            ],
          }],
        });
      },
    }],
    ['sibling_variant_aliases_target', {
      async discoverEndpoint(base) { return { mcpEndpoint: base + '/api/ucp/mcp' }; },
      async lookupCatalog() {
        return toolResult({
          ucp: { version: '2026-08-25' },
          products: [{
            id: 'gid://shopify/Product/1',
            handle: rareBeauty.handle,
            variants: [
              variant(BLISS, 2500, 'USD', true),
              { ...variant(HOPE, 2500, 'USD', true), selectedVariantId: BLISS },
            ],
          }],
        });
      },
    }],
  ]) {
    const r = createUcpLiveOfferReader({ ucpClient: customClient, mode: 'enforce' });
    const { offers: [out] } = await r.readOffers([freshReferral()], { market: 'US', currency: 'USD' });
    assert.equal(out.live_read.status, 'error', name);
    assert.notEqual(out.merchant_price_verified, true, name);
    assert.notEqual(out.stock_verified, true, name);
  }

  // Harmless anchors on returned merchant links are preserved and still verify.
  {
    const r = makeCustomReader({ url: page + '#reviews' }, { url: page + '?variant=' + BLISS + '#reviews' });
    const { offers: [out] } = await r.readOffers([freshReferral()], { market: 'US', currency: 'USD' });
    assert.equal(out.live_read.status, 'verified');
    assert.equal(out.merchant_price_verified, true);
    assert.equal(out.stock_verified, true);
  }

  // Duplicate merchant copies with conflicting SKU or URL are rejected as parseLookup errors.
  const { parseLookup } = require('../src/services/ucpLiveOfferRead');
  const vA = { ...variant(BLISS, 2500, 'USD', true), sku: 'SKU-A', url: page + '?variant=' + BLISS };
  const vB = { ...vA, sku: 'SKU-B' };
  const vC = { ...vA, url: page + '?variant=' + HOPE };
  assert.equal(parseLookup({ products: [{ handle: rareBeauty.handle, variants: [vA, vB] }] }).error, true);
  assert.equal(parseLookup({ products: [{ handle: rareBeauty.handle, variants: [vA, vC] }] }).error, true);
});

test('opt-in merchant SKU binding survives projection without exposing the comparison value', async () => {
  const digest = require('node:crypto').createHash('sha256').update('RED-S').digest('hex');
  for (const sku of ['RED-S', 'BLUE-M', undefined]) {
    const input = freshReferral();
    input.source.referral_lookup_v2 = boundSku('RED-S');
    const { r, calls } = reader({ ...rareBeauty, US: [{ ...variant(BLISS, 2500, 'USD', true), sku }] });
    const get = makeGetOffers({
      variantIdEnabled: true, liveVerificationOptIn: () => true,
      fetchOffers: async () => ({ offers: [input] }), readOffersLive: r.readOffers,
    });
    const res = await get({ product_id: 'sig_rb', market: 'US' });
    const { value } = res.signals[0];
    assert.equal(calls.length, 2);
    assert.equal(value.live_read.status, sku === 'RED-S' ? 'verified' : 'error');
    assert.equal(value.merchant_price_verified === true, sku === 'RED-S');
    assert.equal(value.stock_verified === true, sku === 'RED-S');
    assert.equal(JSON.stringify(res).includes(digest), false);
  }
});

for (const [reason, edit] of [
  ['legacy', o => { delete o.source.referral_lookup_v2; o.source.live_lookup_variant_id = BLISS; }],
  ['legacy plus cart', o => {
    delete o.source.referral_lookup_v2;
    o.source.live_lookup_variant_id = BLISS;
    o.execution_spec.variant_id = BLISS;
  }],
  ['mixed legacy ID', o => { o.source.live_lookup_variant_id = BLISS; }],
  ['mixed legacy hash', o => { o.source.live_lookup_sku_sha256 = null; }],
  ['future version', o => { o.source.referral_lookup_v3 = o.source.referral_lookup_v2; }],
  ['unknown shape', o => { o.source.referral_lookup_v2 = [o.source.referral_lookup_v2]; }],
  ['incomplete observation', o => { delete o.source.referral_lookup_v2.sku_state; }],
  ['unknown SKU state', o => { o.source.referral_lookup_v2.sku_state = 'unknown'; }],
  ['absent with digest', o => { o.source.referral_lookup_v2.sku_sha256 = 'a'.repeat(64); }],
  ['absent with hidden SKU', o => { o.variants = [{ selected_variant_id: BLISS, sku_id: 'RED-S' }]; }],
  ['absent with visible SKU', o => { o.source.sku = 'RED-S'; }],
  ['absent with offer skuId', o => { o.skuId = 'RED-S'; }],
  ['absent with source skuId', o => { o.source.skuId = 'RED-S'; }],
  ['absent with spec skuId', o => { o.execution_spec.skuId = 'RED-S'; }],
  ['absent with option skuId', o => { o.variants = [{ variant_id: BLISS, skuId: 'RED-S' }]; }],
  ['absent with option variant_sku', o => { o.variants = [{ variant_id: BLISS, variant_sku: 'RED-S' }]; }],
  ['other offer selection', o => { o.selectedVariantId = HOPE; }],
  ['other source selection', o => { o.source.selectedVariantId = HOPE; }],
  ['other spec selection', o => { o.execution_spec.selectedVariantId = HOPE; }],
  ['other option selection', o => { o.variants = [{ variant_id: BLISS, selectedVariantId: HOPE }]; }],
  ['other option retailer_variant_id', o => { o.variants = [{ variant_id: BLISS, retailer_variant_id: HOPE }]; }],
  ['new alias alone cannot select option', o => { o.variants = [{ selectedVariantId: BLISS }]; }],
  ['encoded variant fragment on canonical_url', o => { o.source.canonical_url += '#%76ariant=' + HOPE; }],
  ['double-encoded variant fragment on canonical_url', o => { o.source.canonical_url += '#%2576ariant=' + HOPE; }],
  ['encoded equals fragment on destination_url', o => { o.source.destination_url += '#variant%3D' + HOPE; }],
  ['encoded underscore fragment on pdp_url', o => { o.execution_spec.pdp_url += '#variant%5Fid=' + HOPE; }],
  ['encoded option fragment on canonical_url', o => { o.source.canonical_url += '#option%5Fvalues=990001%2C990002'; }],
  ['product_sku fragment on destination_url', o => { o.source.destination_url += '#product_sku=RED-S'; }],
  ['encoded equals query on canonical_url', o => { o.source.canonical_url += '?variant%3D' + HOPE; }],
  ['semicolon query selector on destination_url', o => { o.source.destination_url += '?foo=1;variant=' + HOPE; }],
  ['encoded ampersand query selector on canonical_url', o => { o.source.canonical_url += '?%26variant=' + HOPE; }],
  ['country mismatch fragment on canonical_url', o => { o.source.canonical_url += '#country=GB'; }],
  ['source domain seller conflict', o => { o.source.domain = 'other.example'; }],
  ['source merchant_id seller conflict', o => { o.source.merchant_id = 'other.example'; }],
  ['offer domain seller conflict', o => { o.domain = 'other.example'; }],
  ['offer seller domain-shaped conflict', o => { o.seller = 'other.example'; }],
  ['source seller object conflict', o => { o.source.seller = { domain: 'other.example' }; }],
  ['offer merchant_id array coercion', o => { o.merchant_id = [RB]; }],
  ['offer_id variant mismatch', o => { o.offer_id = 'of:external_seed:eps_rb:' + HOPE; }],
  ['offer_id seed_id mismatch', o => { o.offer_id = 'of:external_seed:other_seed:' + BLISS; }],
  ['spec rail shopify_cart conflict', o => { o.execution_spec.rail = 'shopify_cart'; }],
  ['spec tracking join_mode cart_permalink conflict', o => { o.execution_spec.tracking = { join_mode: 'cart_permalink' }; }],
  ['offer internal_checkout_items present', o => { o.internal_checkout_items = [{ variant_id: BLISS }]; }],
  ['source handle mismatch', o => { o.source.handle = 'other-product'; }],
  ['source canonicalUrl other product', o => { o.source.canonicalUrl = 'https://' + RB + '/products/other'; }],
  ['source urls list other product', o => { o.source.urls = ['https://' + RB + '/products/other']; }],
  ['option product_sku when absent', o => { o.variants = [{ variant_id: BLISS, product_sku: 'RED-S' }]; }],
  ['option selected false', o => { o.variants = [{ variant_id: BLISS, selected: false }]; }],
  ['sibling option selected true', o => { o.variants = [{ variant_id: BLISS }, { variant_id: HOPE, selected: true }]; }],
  ['option selling_plan_id', o => { o.variants = [{ variant_id: BLISS, selling_plan_id: 'plan_1' }]; }],
  ['explicit default port 443 on destination_url', o => { o.source.destination_url = 'https://' + RB + ':443/products/' + rareBeauty.handle; }],
  ['backslash in destination_url', o => { o.source.destination_url = 'https://' + RB + '/products/' + rareBeauty.handle + '\\?variant=' + HOPE; }],
  ['dot segment in destination_url', o => { o.source.destination_url = 'https://' + RB + '/products/other/../' + rareBeauty.handle; }],
  ['bare uk country prefix', o => { o.source.destination_url = 'https://' + RB + '/uk/products/' + rareBeauty.handle; }],
  ['fullwidth fragment selector', o => { o.source.canonical_url += '#\uff56ariant\uff1d' + HOPE; }],
  ['shade query selector', o => { o.source.canonical_url += '?shade=Hope'; }],
  ['option1 query selector', o => { o.source.canonical_url += '?option1=Red'; }],
  ['missing digest', o => { o.source.referral_lookup_v2.sku_state = 'sha256'; }],
  ['unexpected extra field', o => { o.source.referral_lookup_v2.extra = true; }],
  ['conflicting option', o => { o.source.referral_lookup_v2.variant_id = HOPE; }],
]) {
  test('no referral traffic for ' + reason, async () => {
    const input = freshReferral();
    edit(input);
    const { r, calls } = reader(rareBeauty);
    const { offers: [out] } = await r.readOffers([input], { market: 'US', currency: 'USD' });
    assert.equal(out.live_read.status, 'skipped');
    assert.notEqual(out.stock_verified, true);
    assert.notEqual(out.merchant_price_verified, true);
    assert.deepEqual(calls, []);
  });
}

for (const stage of ['discoverEndpoint', 'lookupCatalog']) {
  test('changing SKU evidence during ' + stage + ' cannot verify a referral', async () => {
    const input = freshReferral();
    input.source.referral_lookup_v2 = boundSku('RED-S');
    const client = fakeClient(rareBeauty);
    const original = client[stage];
    client[stage] = async (...args) => {
      const response = await original(...args);
      input.source.referral_lookup_v2 = { variant_id: BLISS, sku_state: 'absent' };
      return response;
    };
    const r = createUcpLiveOfferReader({ ucpClient: client, mode: 'enforce' });
    const { offers: [out] } = await r.readOffers([input], { market: 'US', currency: 'USD' });
    assert.equal(client.calls.length, stage === 'discoverEndpoint' ? 1 : 2);
    assert.notEqual(out.live_read.status, 'verified');
    assert.notEqual(out.stock_verified, true);
    assert.notEqual(out.merchant_price_verified, true);
  });
}

for (const [reason, fields, expected] of [
  ['matching sibling key', { sku: 'RED-S', sku_id: 'RED-S' }, true],
  ['array', { sku: ['RED-S'] }, false],
  ['different SKU alias', { sku: 'RED-S', sku_id: 'BLUE-M' }, false],
  ['different camel-case alias', { sku: 'RED-S', skuId: 'BLUE-M' }, false],
  ['different variant_sku alias', { sku: 'RED-S', variant_sku: 'BLUE-M' }, false],
  ['only an alias', { sku: undefined, sku_id: 'RED-S' }, false],
  ['only camel-case alias', { sku: undefined, skuId: 'RED-S' }, false],
]) {
  test('raw referral SKU evidence checks ' + reason, async () => {
    const input = freshReferral();
    input.source.referral_lookup_v2 = boundSku('RED-S');
    const { r } = reader({ ...rareBeauty, US: [{ ...variant(BLISS, 2500, 'USD', true), ...fields }] });
    const { offers: [out] } = await r.readOffers([input], { market: 'US', currency: 'USD' });
    assert.equal(out.live_read.status, expected ? 'verified' : 'error');
    assert.equal(out.stock_verified === true, expected);
    assert.equal(out.merchant_price_verified === true, expected);
  });
}
