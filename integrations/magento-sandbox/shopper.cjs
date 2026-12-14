'use strict';

const assert = require('node:assert/strict');
const { createMagentoShopper } = require('../../src/services/magentoShopper');

// Never allow this fixture to send a request to another host or follow a redirect.
const origin = 'https://sandbox.invalid';
function localShopper() {
  return createMagentoShopper({ fetchImpl(url, init) {
    const target = new URL(url);
    assert.equal(target.origin, origin);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.equal(new Headers(init.headers).has('cookie'), false);
    return fetch('http://127.0.0.1:18080' + target.pathname, init);
  } });
}

async function guestQuote({ address, shipping_method, coupon }) {
  const shopper = localShopper();
  const tee = await shopper.resolve(origin + '/radiant-tee.html');
  const bag = await shopper.resolve(origin + '/joust-duffle-bag.html');
  const line = (product, sku) => {
    const variant = product.variants.find(v => v.sku === sku);
    assert.ok(variant?.available);
    return { product_url: product.product_url, parent_sku: product.parent_sku, sku,
      amount: variant.amount, quantity: 1 };
  };
  const input = { approved_origin: origin, buyer_requested_quote: true,
    store_view: tee.store_view, country: 'US', currency: tee.currency,
    items: [line(tee, 'WS12-M-Orange'), line(bag, '24-MB01')], shipping_address: address,
    coupon, shipping_method };
  await assert.rejects(shopper.quote({ ...input, items: [{ ...input.items[0], sku: '24-MB01' }] }),
    /selection_changed/);
  return shopper.quote(input);
}

module.exports = { guestQuote, localShopper };
