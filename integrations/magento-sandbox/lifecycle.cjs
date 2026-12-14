'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createMagentoGuestCart } = require('../../src/services/magentoGuestCart');

// Both the port and payment method are fixed. No environment-provided merchant endpoint.
const loopback = 'http://127.0.0.1:18080';
const localStore = 'https://sandbox.invalid';
const address = { email: 'sandbox@example.invalid', firstname: 'Sample', lastname: 'Shopper',
  street: ['100 Example St'], city: 'Detroit', region: 'Michigan', region_id: 33,
  region_code: 'MI', country_id: 'US', postcode: '48201', telephone: '2025550100' };

function compose(...args) {
  return execFileSync(process.env.MAGENTO_SANDBOX_COMPOSE_BIN || 'docker',
    [...(process.env.MAGENTO_SANDBOX_COMPOSE_BIN ? [] : ['compose']), ...args],
    { cwd: __dirname, encoding: 'utf8' }).trim();
}

async function run() {
  assert.equal(compose('port', 'app', '8080'), '127.0.0.1:18080');
  compose('exec', '-T', 'app', 'test', '-f', 'var/pivota-sample-ready');
  const cart = createMagentoGuestCart({
    store_url: localStore, store_view: 'default', country: 'US', currency: 'USD',
  }, (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, localStore);
    return fetch(loopback + parsed.pathname, init);
  });
  const items = [{ parent_sku: 'WS12', sku: 'WS12-M-Orange', quantity: 1 }, { sku: '24-MB01', quantity: 1 }];
  const fromUrl = process.argv.includes('--from-url');
  const result = fromUrl ? await require('./shopper.cjs').guestQuote({
    address, coupon: 'PIVOTA-SANDBOX',
    shipping_method: { carrier_code: 'flatrate', method_code: 'flatrate' },
  }) : await cart.prepare({
    country: 'US', currency: 'USD', items, shipping_address: address, coupon: 'PIVOTA-SANDBOX',
    shipping_method: { carrier_code: 'flatrate', method_code: 'flatrate' },
  });
  assert.equal(result.state, 'prepared');
  assert.ok(result.payment_methods.includes('checkmo'));
  assert.ok(Number(result.totals.shipping) > 0);
  assert.ok(Number(result.totals.tax) > 0);
  assert.ok(Number(result.totals.discount) < 0);
  assert.ok(Number(result.totals.grand_total) > 0);
  const response = await fetch(loopback + '/rest/default/V1/guest-carts/' + result.cart_id + '/payment-information', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: address.email, paymentMethod: { method: 'checkmo' }, billing_address: address }),
  });
  assert.equal(response.ok, true, 'offline order declined (HTTP ' + response.status + ')');
  const orderId = await response.json();
  assert.match(String(orderId), /^[1-9]\d*$/);
  const order = JSON.parse(compose('exec', '-T', 'app', 'php', '/sandbox/verify-order.php', String(orderId)));
  assert.equal(String(order.id), String(orderId));
  assert.ok(order.number && order.status);
  assert.equal(order.method, 'checkmo');
  assert.equal(order.currency, result.currency);
  assert.equal(Number(order.total), Number(result.totals.grand_total));
  assert.deepEqual(order.skus.sort(), items.map(item => item.sku).sort());
  assert.equal(order.coupon, 'PIVOTA-SANDBOX');
  assert.equal(order.quote_active, false);
  const cancelled = JSON.parse(compose('exec', '-T', 'app', 'php', '/sandbox/verify-order.php', String(orderId), 'cancel'));
  assert.equal(cancelled.status, 'canceled');
  assert.equal(cancelled.number, order.number);
  await assert.rejects(cart.prepare({
    country: 'US', currency: 'USD', items: [{ parent_sku: 'WS12', sku: '24-MB01', quantity: 1 }],
    shipping_address: address,
  }), /magento_item_rejected|cart_variant_mismatch/);
  console.log(JSON.stringify({ environment: 'local_magento_open_source', fromUrl, order, totals: result.totals,
    after_cancellation: cancelled.status, mismatched_variant_rejected: true }, null, 2));
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });
