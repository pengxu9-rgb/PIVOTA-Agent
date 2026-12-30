'use strict';

// Native MCP request through the gateway, with a synthetic identity and a mocked offers.resolve.
// A SKU discovered from a barcode must constrain price and stock even if GET_OFFERS_VARIANT_ID is off.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const support = require('./_support/getOffersEmptyReasonDoor.cjs');
const originalEnv = { ...process.env };
support.setDoorEnv();
Object.assign(process.env, { GET_OFFERS_PARTNER_INPUT: 'on', LIVE_LANE_STOP: '1' });
nock.disableNetConnect();
nock.enableNetConnect('127.0.0.1');
const app = require('../src/server');

test.after(() => {
  nock.cleanAll();
  nock.enableNetConnect();
  process.env = originalEnv;
});

function offer(id) {
  return {
    offer_id: 'off_' + id,
    price: id === '34' ? 19.99 : 1.23,
    currency: 'USD',
    merchant_id: 'shop_1',
    merchant_name: 'Shop',
    in_stock: true,
    source: { type: 'external_seed', seed_id: 'eps_one', variant_match: 'exact', variant_id: id },
  };
}

const exact = offer('34');
const sibling = offer('777');
const cart = { variant_id: '34', cart_url: 'https://shop.invalid/cart/34:1' };
const item = (variant_id) => ({ variant_id, quantity: 1 });
const internal = { ...exact, source: { type: 'internal_product', variant_id: '34' } };
const fallback = { ...sibling, source: { type: 'external_seed', variant_match: 'fallback', variant_id: '34' } };
const cases = [
  ['exact', [exact], true],
  ['exact cart', [{ ...exact, execution_spec: cart }], true],
  ['consistent items', [{ ...internal, internal_checkout_items: [item('34')] }], true],
  ['only sibling', [sibling], false],
  ['fallback copying requested ID', [fallback], false],
  ['source contradicts cart', [{ ...sibling, execution_spec: cart }], false],
  ['cart contradicts source', [{ ...exact, execution_spec: { ...cart, cart_url: 'https://shop.invalid/cart/777:1' } }], false],
  ['mixed checkout items', [{ ...exact, internal_checkout_items: [item('34'), item('777')] }], false],
  ['cheaper sibling and exact', [sibling, exact], true],
  ['product GTIN without SKU', [sibling], true, null],
];

for (const market of ['US', undefined]) {
  for (const [label, offers, keep, sku = '34'] of cases) {
    test('GTIN through /mcp, ' + (market || 'no market') + ' ' + label, async () => {
      const body = {
        status: 'success',
        input: { product_id: support.SIG, sku_id: sku },
        subject_resolution: { by: 'gtin', status: 'resolved' },
        offers,
      };
      const args = { gtin: '4006381333931', ...(market ? { market } : {}) };
      const out = support.answerOf(await support.callGetOffersRaw(app, '/mcp', body, args));
      assert.equal(out.metadata.subject_resolution?.status, 'resolved');
      assert.equal(out.metadata.offer_count, Number(keep));
      assert.equal(out.signals.length, Number(keep));
      if (!keep) {
        assert.equal(out.best_offer, null);
        return;
      }
      const expectedPrice = sku ? 19.99 : 1.23;
      assert.equal(out.best_offer.value.price, expectedPrice);
      assert.equal(out.signals[0].value.price, expectedPrice);
    });
  }
}
