// THE STORE'S ADVERTISED PAYMENT HANDLERS ON THE HAND-OFF RECORD (UCP_HANDOFF_PAYMENT_HANDLERS_ENABLED, default off).
//
// Pinned here, through the real escalation lane (tryEscalateUcpCheckout) with a fake store door and recorder, as in
// ucpStorefrontHandoffRecord.test.js:
//   - on: the KEYS of the store cart's `ucp.payment_handlers` ride the record as `payment_handlers` + source `cart`;
//   - off: the record is exactly what it was;
//   - never: a handler's `config` (merchant ids, auth tokens) in the record, the checkout or a log line;
//   - a key that is not a namespace, too long, or past the 10th is left out; none left, neither member is sent;
//   - a catalogue-priced hand-off sends neither.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  MERCHANT_PRICING_FLAG,
  HANDOFF_PAYMENT_HANDLERS_FLAG,
  advertisedPaymentHandlers,
} from '../src/ucpMerchantDoorPricing.js';
import { UCP_ESCALATION_FLAG, tryEscalateUcpCheckout, escalationRecordIdOf } from '../src/ucpCheckoutEscalation.js';

const ON = {
  [UCP_ESCALATION_FLAG]: '1', [MERCHANT_PRICING_FLAG]: '1',
  UCP_STOREFRONT_HANDOFF_RECORD_ENABLED: '1', PARTNER_IDENTITY_FORWARDING_ENABLED: '1',
  [HANDOFF_PAYMENT_HANDLERS_FLAG]: '1',
};
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const GID = 'gid://shopify/ProductVariant/44012345678901';
const ENDPOINT = 'https://shop-a.example.com/api/ucp/mcp';
const SECRET_JWT = 'eyJ.test-auth-jwt.sig';
const SEED = Object.freeze({
  product_id: 'sig_payh_a', merchant_id: 'merch_obs_shop_a', title: 'Serum X', price: 25, currency: 'USD',
  external_redirect_url: 'https://shop-a.example.com/products/serum-x', price_as_of: '2026-11-01T10:00:00Z',
  variants: [{ variant_id: 'sig_payh_a', source_variant_id: '44012345678901' }],
});

// Shaped like a live UCP answer (tests/fixtures/ucp_search_catalog_murad.json): a map keyed by namespace, each entry
// carrying config the gateway must never pass on.
const HANDLERS = {
  'com.google.pay': [{ id: 'gpay', version: '2026-04-08', config: { merchant_info: { merchant_id: 'BCR2DN_TEST', auth_jwt: SECRET_JWT } } }],
  'dev.shopify.card': [{ id: 'shopify.card', version: '2026-04-08', config: { payment_methods: [{ type: 'card' }] } }],
  'dev.shopify.shop_pay': [{ id: 'shop_pay', version: '2026-04-08', config: { shop_id: '777000111' } }],
};

function sellerCart(ucp) {
  const payload = {
    id: 'gid://shopify/Cart/c1', currency: 'USD', continue_url: 'https://shop-a.example.com/cart/c/abc123?key=k',
    line_items: [{ id: 'line_0', item: { id: GID, title: 'Seller title', price: 2400 }, quantity: 2,
      totals: [{ type: 'subtotal', amount: 4800 }, { type: 'total', amount: 4800 }] }],
    totals: [{ type: 'subtotal', amount: 4800 }, { type: 'total', amount: 4800 }],
    ...(ucp === null ? {} : { ucp }),
  };
  return { ok: true, status: 200, response: { result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } } };
}

function door(ucp) {
  return {
    async endpointFor() { return ENDPOINT; },
    async createCart() { return sellerCart(ucp); },
    async getCart() { return sellerCart(ucp); },
  };
}

function recorder() {
  const calls = [];
  return { calls, async record(fields) { calls.push(structuredClone(fields)); return { kind: 'recorded' }; } };
}

function logger() {
  const lines = [];
  const put = (o) => lines.push(JSON.stringify(o));
  return { lines, info: put, warn: put, error: put, debug: put };
}

async function create({ env = ON, ucp = { version: '2026-04-08', payment_handlers: HANDLERS }, rows = { [SEED.product_id]: SEED }, log } = {}) {
  const rec = recorder();
  const out = await tryEscalateUcpCheckout({
    op: { id: 'create_checkout_session', capability: 'checkout' },
    params: { idempotency_key: 'idem-0001', quote: { items: [{ product_id: SEED.product_id, quantity: 2 }] } },
    ctx: {}, ucpArgs: { checkout: { context: { address_country: 'US' } } }, env, now: NOW,
    executor: { async execute(op, params) {
      if (op === 'get_product') return { product: structuredClone(rows[params.payload.product.product_id] || null) };
      return { session_id: 'q_kernel' };
    } },
    merchantDoor: door(ucp), handoffRecorder: rec, ...(log ? { log } : {}),
  });
  return { out, rec };
}

describe('the store cart advertises handlers', () => {
  test('on: the namespaces ride the record with source cart, and no config goes anywhere', async () => {
    const log = logger();
    const { out, rec } = await create({ log });
    assert.equal(rec.calls.length, 1);
    assert.ok(escalationRecordIdOf(out.id));
    assert.equal(rec.calls[0].quote_source, 'seller_cart');
    assert.deepEqual(rec.calls[0].payment_handlers, ['com.google.pay', 'dev.shopify.card', 'dev.shopify.shop_pay']);
    assert.equal(rec.calls[0].payment_handlers_source, 'cart');
    for (const text of [JSON.stringify(rec.calls[0]), JSON.stringify(out), ...log.lines]) {
      for (const secret of [SECRET_JWT, 'BCR2DN_TEST', '777000111', 'merchant_info']) assert.ok(!text.includes(secret), secret);
    }
  });

  test('off: the record is exactly the record without them', async () => {
    const { [HANDOFF_PAYMENT_HANDLERS_FLAG]: _off, ...env } = ON;
    const { rec } = await create({ env });
    assert.equal(rec.calls.length, 1);
    assert.ok(!('payment_handlers' in rec.calls[0]) && !('payment_handlers_source' in rec.calls[0]));
    const { rec: onRec } = await create();
    const { payment_handlers: _h, payment_handlers_source: _s, record_id: _r1, binding: _b1, ...onRest } = onRec.calls[0];
    const { record_id: _r2, binding: _b2, ...offRest } = rec.calls[0];
    assert.deepEqual(onRest, offRest);
  });

  test('a cart that advertises none sends neither member', async () => {
    for (const ucp of [null, {}, { payment_handlers: {} }, { payment_handlers: [] }, { payment_handlers: 'dev.shopify.shop_pay' }]) {
      const { rec } = await create({ ucp });
      assert.equal(rec.calls.length, 1);
      assert.ok(!('payment_handlers' in rec.calls[0]) && !('payment_handlers_source' in rec.calls[0]), JSON.stringify(ucp));
    }
  });

  test('a catalogue-priced hand-off sends neither', async () => {
    const { [MERCHANT_PRICING_FLAG]: _p, ...env } = ON;
    const { rec } = await create({ env });
    assert.equal(rec.calls[0].quote_source, 'catalogue_fallback');
    assert.ok(!('payment_handlers' in rec.calls[0]));
  });
});

describe('advertisedPaymentHandlers', () => {
  test('keeps namespace keys only, at most 10, in the store order', () => {
    const map = {
      gpay: [{}], 'Dev.Shopify.Card': [{}], ['a.' + 'b'.repeat(70)]: [{}], 'dev.shopify.shop_pay': [{}],
      'com.example pay': [{}], 'x.y': [{}],
    };
    assert.deepEqual(advertisedPaymentHandlers({ ucp: { payment_handlers: map } }), ['dev.shopify.shop_pay', 'x.y']);
    const many = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`dev.test.h${i}`, []]));
    assert.equal(advertisedPaymentHandlers({ ucp: { payment_handlers: many } }).length, 10);
    assert.deepEqual(advertisedPaymentHandlers(JSON.parse('{"ucp":{"payment_handlers":{"__proto__":[],"dev.a.b":[]}}}')), ['dev.a.b']);
    for (const p of [null, [], 'x', { ucp: null }, { ucp: [] }, { ucp: { payment_handlers: null } }]) {
      assert.deepEqual(advertisedPaymentHandlers(p), []);
    }
  });
});
