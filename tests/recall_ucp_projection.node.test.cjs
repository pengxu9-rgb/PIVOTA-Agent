'use strict';

// The real UCP door, canonical executor, authenticated invoke loopback and search projector.
// Only the catalog backend and merchant client are fixtures. Freeze time to catch a memo hit
// even when its timestamp and this request's start are the same millisecond.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { createPriceLogDoors, REAL_LOOPBACK_QUERY, AGENT_META, NOW, iso, rpc } = require('./_support/priceLogDoors.cjs');
const { requestTo } = require('./_support/loopbackServer.cjs');

const LISTED = 'agent_0123456789abcdef';
const KEY = 'ak_live_' + 'ab'.repeat(32);
const variant = '43734829564039';
const offer = 'of:fixture:tint';
let searches = 0;
const fixture = {
  product_id: 'sig_live', merchant_id: 'm_test', title: 'USB charging cable', price: 25, currency: 'USD',
  destination_url: 'https://store.example/products/tint?variant=' + variant,
  source_variant_id: variant, offer_id: offer,
  // Plausible stale evidence from a different search. It has no authority, even with a matching clock.
  price_source: 'merchant_live', price_as_of: iso(NOW),
  live_read: { status: 'verified', checked_at: iso(NOW), currency: 'USD', market: 'US', variant_in_stock: true },
};
nock('http://backend.price-log.test').persist()
  .post(/^\/agent\/v2\/products\/search/)
  .reply(function () {
    searches++;
    assert.equal(this.req.headers['x-pivota-recall-search'], undefined);
    return [200, { status: 'success', products: [fixture], total: 1 }];
  });

const doors = createPriceLogDoors({ env: {
  PIVOTA_API_KEY: KEY, AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: LISTED, INVOKE_AUTH_BYPASS_IN_TEST: '0',
  SEARCH_AMBIGUITY_GATE_ENABLED: 'false', COMMERCE_READ_CACHE_ENABLED: '1',
  LIST_ROW_PRICE_AS_OF: 'on', UCP_LIVE_SEARCH_READ: 'enforce', RECALL_LIVE_READ: 'off', RECALL_INVOKE_OVERLAY: 'on',
  UCP_LIVE_SEARCH_READ_TOP_K: '3', RECALL_SERVE_AGENT_IDS: LISTED,
} });
doors.app._debug.useSearchOverlayFetchForTest(async () => { throw new Error('offline'); });
test.before(async () => doors.start(test.mock.timers));
test.after(async () => doors.stop(test.mock.timers));

const projection = require('../src/services/recallProjection');
const { kernelSearchHopHeaders } = require('../src/invokeEgress');
const loopback = 'http://127.0.0.1:8080/agent/shop/v1/invoke';
const socket = { remoteAddress: '127.0.0.1' };
const hop = Object.fromEntries(Object.entries(kernelSearchHopHeaders()).map(([key, value]) => [key.toLowerCase(), value]));
async function search() {
  const answer = await doors.send(() => requestTo(doors.server).post('/ucp/mcp').set('X-Agent-API-Key', KEY)
    .send(rpc('search_catalog', { meta: AGENT_META, catalog: {
      query: REAL_LOOPBACK_QUERY, context: { address_country: 'US' },
    } })), { flag: false });
  assert.equal(answer.status, 200);
  const parsed = JSON.parse(answer.text);
  assert.doesNotMatch(answer.text, /x-pivota-recall-search|live_read|market_basis|deferOverlay/);
  const out = JSON.parse(parsed.result.content[0].text);
  return { out, merchant: answer.merchant };
}

test('UCP carries this request’s verified merchant price, stock and IDs through invoke on the first lookup', async () => {
  const first = await search();
  const second = await search();
  assert.ok(first.merchant.some((line) => line.includes(variant)));
  assert.equal(searches, 2, 'the listed request cannot consume or populate a door cache hit');
  assert.equal(first.out.contract, 'pivota.search_results.v1');
  const [row] = first.out.results;
  assert.equal(row.check, 'live_verified');
  assert.equal(row.buy_status, 'buyable');
  assert.equal(row.availability, 'in_stock');
  assert.deepEqual(row.price, { amount: 23, currency: 'USD' });
  assert.equal(row.price_as_of, iso(NOW));
  assert.equal(row.merchant_id, 'm_test');
  assert.equal(row.offer_id, offer);
  assert.equal(row.variant_id, variant);
  assert.equal(second.merchant.length, 0, 'the UCP memo was hit');
  assert.equal(second.out.results[0].check, 'not_checked');
  assert.equal(second.out.results[0].price, null);
});

test('a replayed upstream live_read cannot verify a price without a merchant call', async () => {
  delete process.env.RECALL_INVOKE_OVERLAY;
  try {
    const { out, merchant } = await search();
    assert.equal(merchant.length, 0);
    const [row] = out.results;
    assert.equal(row.price, null);
    assert.equal(row.check, 'not_checked');
    assert.equal(row.offer_id, offer);
    assert.equal(row.variant_id, variant);
  } finally {
    process.env.RECALL_INVOKE_OVERLAY = 'on';
  }
});

test('an unlisted caller uses the unchanged, cacheable UCP answer without the recall overlay', async () => {
  const before = searches;
  try {
    process.env.RECALL_SERVE_AGENT_IDS = 'agent_fedcba9876543210';
    const unlisted = await search();
    delete process.env.RECALL_SERVE_AGENT_IDS;
    const off = await search();
    assert.ok(off.out.products.length);
    assert.deepEqual(unlisted.out, off.out);
    assert.equal(searches, before + 1);
    assert.equal(off.merchant.length + unlisted.merchant.length, 0);
  } finally {
    process.env.RECALL_SERVE_AGENT_IDS = LISTED;
  }
});

test('only the authenticated loopback can claim or defer a listed search, once', async () => {
  const rows = new WeakMap();
  const calls = [];
  rows[Symbol.for('pivota.recall.deferOverlay')] = (allow) => { calls.push(allow); return allow; };
  let expired;
  await projection.run(rows, () => { expired = projection.hopHeaders(loopback); });
  assert.deepEqual(projection.requestContext({ socket, headers: { ...expired, ...hop } }), {});
  await projection.run(rows, async () => {
    assert.deepEqual(projection.hopHeaders('https://external.example'), {});
    assert.equal(projection.received({ products: [fixture] }).products[0].live_read, undefined);
    const headers = { ...projection.hopHeaders(loopback), ...hop };
    assert.deepEqual(projection.requestContext({ socket, headers: projection.hopHeaders(loopback) }), {});
    assert.deepEqual(projection.requestContext({ socket, headers: { ...headers, 'x-forwarded-for': '192.0.2.1' } }), {});
    const ctx = projection.requestContext({ socket, headers });
    assert.deepEqual(projection.requestContext({ socket, headers }), {});
    await doors.app._debug.__agentCheckoutStrict.runInInvokeAuthContextForTest(ctx, async () => {
      const page = { products: [fixture] };
      assert.strictEqual(await doors.app._debug.maybeOverlayLiveSearchPrice(page, { market: 'US' }), page);
      // Not read yet, so not withheld either: the read of the shortlist needs each card's currency.
      const stored = { products: [{ ...fixture, price_source: 'catalog_offer', [Symbol.for('pivota.search.priceReadAt')]: null }] };
      process.env.SEARCH_OLD_PRICE_WITHHOLD = 'on';
      try {
        assert.strictEqual(await doors.app._debug.maybeOverlayLiveSearchPrice(stored, { market: 'US' }), stored);
      } finally {
        delete process.env.SEARCH_OLD_PRICE_WITHHOLD;
      }
      const constrained = await doors.app._debug.maybeOverlayLiveSearchPrice(page, { market: 'US', price_max: 12 });
      assert.equal(constrained.metadata.live_merchant_price.skipped_reason, 'budget_constraint');
    });
  });
  assert.deepEqual(calls, [true, false]);
});

test('transport carries only matching evidence and never trusts a reconstructed mark', async () => {
  await projection.run(new WeakMap(), async () => {
    const headers = { ...projection.hopHeaders(loopback), ...hop };
    const ctx = projection.requestContext({ socket, headers });
    await doors.app._debug.__agentCheckoutStrict.runInInvokeAuthContextForTest(ctx, async () => {
      const card = { ...fixture, destination_url: 'https://second.example/products/tint?variant=' + variant };
      const page = await doors.app._debug.maybeOverlayLiveSearchPrice({ products: [card] }, { market: 'US' });
      const { products: [projected] } = doors.app._debug.projectFindProductsMultiTransportResponse(
        page, { operation: 'find_products_multi' },
      );
      assert.deepEqual(projected.live_read, {
        variant_id: variant,
        status: 'verified', market: 'US', currency: 'USD', checked_at: iso(NOW), variant_in_stock: true,
      });
      const row = { ...projected, price_source: 'live' };
      const { products } = projection.finish({ products: [
        row, JSON.parse(JSON.stringify(row)), { ...row, offer_id: 'other' },
        { ...row, source_variant_id: '999999' }, { ...row, currency: 'CAD' }, { ...row, price: 35 }, { ...row, variant_id: '123456' },
        { ...row, destination_url: 'https://other.example/products/tint?variant=' + variant },
      ] });
      assert.deepEqual(products[0].live_read, projected.live_read);
      assert.ok(products.slice(1).every((item) => !Object.hasOwn(item, 'live_read')));
    });
  });
});

test('delivery on one hop cannot authenticate a sibling or a second response', async () => {
  await projection.run(new WeakMap(), async () => {
    const first = projection.hopHeaders(loopback);
    const second = projection.hopHeaders(loopback);
    const ctx = projection.requestContext({ socket, headers: { ...first, ...hop } });
    await doors.app._debug.__agentCheckoutStrict.runInInvokeAuthContextForTest(ctx, async () => {
      projection.finish({ products: [] });
    });
    const replay = { products: [fixture] };
    assert.equal(projection.received(replay, second).products[0].live_read, undefined);
    assert.equal(projection.received(replay).products[0].live_read, undefined);
    assert.strictEqual(projection.received(replay, first), replay);
    assert.equal(projection.received(replay, first).products[0].live_read, undefined);
  });
});
