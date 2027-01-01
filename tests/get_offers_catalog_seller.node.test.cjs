'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeGetOffers } = require('../src/agentSignals/intelligenceReads');
const { runOnPartnerDoor, partnerDoorCall } = require('../src/services/liveLane/partnerDoorScope');
const { createCatalogSellerDiscovery } = require('../src/services/liveLane/catalogSellerDiscovery');
const { createUcpLiveOfferReader } = require('../src/services/ucpLiveOfferRead');

const a = 'sig_' + '1'.repeat(32);
const b = 'sig_' + '2'.repeat(32);
const agent = 'agent_0123456789abcdef';
const v = '123456789', other = '456781234';
const host = 'other.example';
const url = 'https://' + host + '/products/serum';
const request = { product_id: a, variant_id: v, market: 'US', limit: 1 };
const now = 1800000000000;

function setup(change = () => {}) {
  const product = { pivota_signature_id: a, merchant_id: 'merchant-a', serving_eligible: true,
    source: 'external_seed', brand: 'Example', title: 'Example Serum 40 ml', variants: [{ variant_id: v, title: '40 ml' }],
    destination_url: 'https://first.example/products/serum' };
  const alt = { ...product, pivota_signature_id: b, merchant_id: 'merchant-b', destination_url: url,
    variants: [{ variant_id: other, title: '40 mL' }] };
  const offer = { merchant_id: host, purchase_route: 'affiliate_outbound', currency: 'USD', price: 9,
    source: { type: 'external_seed', variant_id: other, variant_match: 'exact', destination_url: url, canonical_url: url },
    execution_spec: { pdp_url: url, merchant_domain: host, variant_id: other,
      cart_url: 'https://' + host + '/cart/' + other + ':1?country=US' } };
  const base = { merchant_id: 'first.example', currency: 'USD', price: 5,
    source: { type: 'external_seed', variant_id: v, variant_match: 'exact' }, purchase_route: 'affiliate_outbound',
    execution_spec: { merchant_domain: 'first.example', pdp_url: product.destination_url } };
  const state = { product, alt, offer, base, handle: 'serum', currency: 'USD', stock: true,
    env: { GET_OFFERS_CATALOG_SELLER_AGENT_IDS: agent }, auth: { auth_mode: 'api_key', agent_id: agent },
    seller: 'allow', elapsed: 0, calls: [], events: [], lookups: 0, resolved: 0 };
  change(state);
  const clock = () => now + state.elapsed;
  const discoverCatalogSeller = createCatalogSellerDiscovery({
    doorCall: partnerDoorCall,
    now: clock, env: state.env, context: () => state.auth,
    invoke: async (op, payload) => {
      state.calls.push(op);
      if (op === 'get_product_detail') return { product: payload.product.product_id === a ? state.product : alt };
      assert.equal(op, 'find_products_multi');
      if (state.outage) throw new Error('search unavailable');
      const ref = { pivota_signature_id: b, merchant_id: 'merchant-b', title: alt.title, brand: alt.brand };
      return { products: state.direct ? [ref] : [{ ...product, other_seller_listings: [ref, ref] }] };
    },
  });
  const reader = createUcpLiveOfferReader({ now: clock, mode: 'enforce', ucpClient: {
    discoverEndpoint: async origin => ({ mcpEndpoint: origin + '/api/ucp/mcp' }),
    lookupCatalog: async (_url, { ids }) => {
      state.lookups++;
      assert.deepEqual(ids, ['gid://shopify/ProductVariant/' + other]);
      const data = { ucp: { version: '2026-08-25' }, products: [{
        id: 'gid://shopify/Product/12345', handle: state.handle, variants: [{
          id: ids[0], price: { amount: 1799, currency: state.currency }, availability: { available: state.stock },
        }],
      }] };
      return { ok: true, status: 200, response: { jsonrpc: '2.0', result: { content: [{ type: 'text', text: JSON.stringify(data) }] } } };
    },
  } });
  const get = makeGetOffers({ now: clock, discoverCatalogSeller, readOffersLive: state.readOffersLive || reader.readOffers,
    liveVerificationOptIn: () => true, variantIdEnabled: true, log: (event, fields) => state.events.push([event, fields]),
    fetchOffers: async args => {
      if (args.product_id === a) return { offers: state.empty ? [] : [base] };
      state.resolved++;
      assert.equal(args.product_id, b);
      assert.equal(args.variant_id, other);
      assert.equal(args.limit, 3);
      return { offers: [base, offer] };
    },
  });
  const proof = async (offers, market, options) => {
    if (!options?.requireDecision) return new Map();
    assert.equal(market, 'US');
    return state.seller === 'missing' ? null : state.seller === 'deny' ? new Map([[offers[0], {}]]) : new Map();
  };
  const invoke = (p = request) => get(p, state.noProof ? {} : { checkSellerOffers: proof });
  const door = fn => runOnPartnerDoor({ door: 'mcp', synthetic: !!state.synthetic, startedAtMs: now }, fn);
  return { state, invoke, door, run: p => door(() => invoke(p)) };
}

test('catalog discovery replaces a skipped full slot using the other listing’s own option and verified price', async () => {
  const { state, run } = setup();
  const result = await run();
  assert.equal(result.signals.length, 1);
  assert.equal(result.best_offer.value.merchant_id, host);
  assert.equal(result.best_offer.value.price, 17.99);
  assert.equal(result.best_offer.value.execution_spec.variant_id, other);
  assert.equal(result.metadata.variant_id, v);
  assert.equal(result.metadata.catalog_seller_discovery.verified, 1);
  assert.equal(state.lookups, 1);
  assert.equal(state.resolved, 1);
  assert(!JSON.stringify(state.events).includes(host));
});

test('a direct card can recover an empty list from an unnamed single option', async () => {
  const { run } = setup(s => { s.empty = true; s.direct = true; });
  const r = await run({ product_id: a, market: 'US', limit: 10 });
  assert.equal(r.signals[0].value.merchant_id, host);
});

test('caller scope, disabled controls and exhausted budgets make no discovery calls', async () => {
  for (const change of [s => { s.env = {}; }, s => { s.auth.auth_degraded = true; },
    s => { s.env.LIVE_LANE_STOP = 'stop'; }, s => { s.auth.agent_id = null; }, s => { s.noProof = true; },
    s => { s.synthetic = true; }, s => { s.elapsed = 5001; }]) {
    const { run, state } = setup(change);
    await run();
    assert.equal(state.calls.length, 0);
  }
  const { run, state, invoke } = setup();
  await invoke();
  for (const p of [{ merchant_id: 'first.example' }, { market: 'SG' }, { market_assumed: true }, { market: undefined }]) {
    await run({ ...request, ...p });
  }
  assert.equal(state.calls.length, 0);
});

test('no guessing an option, no trusting a collapsed listing, no checking a mismatched store', async () => {
  for (const change of [
    s => { s.alt.merchant_id = 'third'; }, s => { s.alt.serving_eligible = false; },
    s => { s.alt.variants.push({ variant_id: '987654321', title: '40 ml' }); },
    s => { s.alt.variants[0].title = '10 ml'; }, s => { s.alt.title += ' Refill'; },
    s => { s.alt.brand = 'Different'; }, s => { s.alt.destination_url = s.product.destination_url; },
    s => { s.alt.destination_url += '?variant=' + v; }, s => { s.offer.source.variant_match = 'fallback'; },
    s => { s.offer.execution_spec.cart_url = 'https://wrong.example/cart/' + other + ':1?country=US'; },
    s => { s.offer.execution_spec.variant_id = v; }, s => { s.offer.source.destination_url += '-wrong'; },
    s => { s.product.variants[0].variant_id = other; }, s => { s.outage = true; },
  ]) {
    const { run, state } = setup(change);
    assert.equal((await run()).signals[0].value.merchant_id, 'first.example');
    assert.equal(state.lookups, 0);
  }
  const { run, state } = setup(s => s.product.variants.push({ variant_id: '99887766', title: '20 ml' }));
  await run({ product_id: a, market: 'US' });
  assert.equal(state.resolved, 0);
});

test('missing or adverse proof, sold out, wrong page or currency preserve the base', async () => {
  for (const change of [s => { s.seller = 'missing'; }, s => { s.seller = 'deny'; },
    s => { s.stock = false; }, s => { s.handle = 'other'; }, s => { s.currency = 'EUR'; }]) {
    const { run, state } = setup(change);
    const answer = await run();
    assert.equal(state.lookups, 1);
    assert.equal(answer.signals[0].value.merchant_id, 'first.example');
    assert.equal(answer.metadata.catalog_seller_discovery, undefined);
  }
});

test('one partner door run even when the inner tool retries', async () => {
  const { door, invoke, state } = setup();
  await door(async () => { await invoke(); await invoke(); });
  assert.equal(state.resolved, 1);
});

test('a referral with an expired execution link or unverifiable option never displaces the original', async () => {
  for (const change of [
    s => { s.offer.execution_spec.expires_at = new Date(now - 1000).toISOString(); },
    s => { s.offer.source.live_lookup_variant_id = v; },
    s => { s.alt.destination_url += '?selling_plan=12'; },
    s => { s.alt.variants[0].hidden_from_selector = true; },
    s => { s.product.title = s.alt.title = 'Email buyer@example.com'; },
  ]) {
    const { run } = setup(change);
    const r = await run();
    assert.equal(r.signals[0].value.merchant_id, 'first.example');
  }
});

test('an existing skipped listing is replaced once when independently verified', async () => {
  const { run } = setup(s => {
    s.base.merchant_id = host;
    s.base.execution_spec.merchant_domain = host;
    s.base.execution_spec.pdp_url = url;
  });
  const r = await run({ ...request, limit: 10 });
  assert.equal(r.signals.length, 1);
  assert.equal(r.signals[0].value.execution_spec.variant_id, other);
});

test('proof cannot add a price after the door deadline', async () => {
  const { run, state } = setup(s => {
    Object.defineProperty(s, 'seller', { get() { s.elapsed = 5001; return 'allow'; } });
  });
  const r = await run();
  assert.equal(state.lookups, 1);
  assert.equal(r.metadata.catalog_seller_discovery, undefined);
});

function implicitPair(s) {
  for (const p of [s.product, s.alt]) {
    p.default_variant_id = p.variants[0].variant_id;
    Object.assign(p.variants[0], { title: '', options: [], hidden_from_selector: true, sku_id: 'EX-401' });
  }
  delete s.offer.execution_spec.cart_url;
  delete s.offer.execution_spec.variant_id;
  s.offer.source.live_lookup_variant_id = other;
  // Model the pending read-only referral reader. The existing reader must
  // return skipped until the resolver and the reader are both available.
  s.readOffersLive = async offers => ({ offers: offers.map(o => {
    if (o !== s.offer) return { ...o, live_read: { status: 'skipped' } };
    s.lookups++;
    return { ...o, stock_verified: true, merchant_price_verified: true, in_stock: s.stock,
      live_read: { status: 'verified', host, handle: s.handle, variant_id: other, checked_at: new Date(now).toISOString() } };
  }) });
}

const implicitRequest = { product_id: a, market: 'US', limit: 1 };
test('implicit single items use matching independent SKUs only for a verified referral', async () => {
  const { run, state } = setup(implicitPair);
  const answer = await run(implicitRequest);
  assert.equal(state.lookups, 1);
  assert.equal(answer.best_offer.value.merchant_id, host);
  assert(!answer.best_offer.value.execution_spec.cart_url);
  assert(!answer.best_offer.value.execution_spec.variant_id);
  assert(!JSON.stringify(answer).includes('EX-401'));
  assert(!JSON.stringify(answer).includes('live_lookup_variant_id'));
});

test('implicit comparisons reject conflicting identifiers, choices, labels and checkout authority', async () => {
  for (const change of [
    s => { s.alt.variants[0].sku_id = 'EX-402'; },
    s => { s.alt.variants[0].sku_id = s.product.variants[0].sku_id = '123456789'; },
    s => { s.alt.default_variant_id = v; },
    s => { s.product.variants[0].title = '40ml'; },
    s => { s.alt.variants[0].options = [{ value: 'refill' }]; },
    s => { s.alt.variants[0].current_own_offer_status = 'unavailable'; },
    s => { s.alt.product_line_options = [{}, {}]; },
    s => { s.alt.variants.push({ variant_id: '44557788', title: '10 mL' }); },
    s => { s.alt.title += ' + gift'; },
    s => { s.alt.title = 'Serum 40 ml'; },
    s => { delete s.offer.source.live_lookup_variant_id; },
    s => { s.offer.source.live_lookup_variant_id = v; },
    s => { s.offer.execution_spec.cart_url = 'https://' + host + '/cart/' + other + ':1?country=US'; },
  ]) {
    const { run, state } = setup(s => { implicitPair(s); change(s); });
    const answer = await run(implicitRequest);
    assert.equal(answer.metadata.catalog_seller_discovery, undefined);
    assert.equal(state.lookups, 0);
  }
});

test('implicit referrals still require stock, handle and an affirmative seller decision', async () => {
  for (const change of [s => { s.seller = 'missing'; }, s => { s.seller = 'deny'; },
    s => { s.stock = false; }, s => { s.handle = 'other'; }]) {
    const { run, state } = setup(s => { implicitPair(s); change(s); });
    const answer = await run(implicitRequest);
    assert.equal(state.lookups, 1);
    assert.equal(answer.metadata.catalog_seller_discovery, undefined);
  }
});
