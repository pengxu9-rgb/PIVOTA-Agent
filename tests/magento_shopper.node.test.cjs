'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMagentoShopper } = require('../src/services/magentoShopper');
const { createMagentoShopperHandler, registerMagentoShopperRoutes } = require('../src/services/magentoShopperRoute');

const origin = 'https://shop.example';
const url = origin + '/gear/tee.html';
const config = { store_code: 'main', default_display_currency_code: 'USD' };
const item = { sku: 'TEE-M', name: 'Tee M', stock_status: 'IN_STOCK',
  price_range: { minimum_price: { final_price: { value: 24, currency: 'USD' } } } };
const product = { __typename: 'ConfigurableProduct', sku: 'TEE', name: 'Tee ', stock_status: 'IN_STOCK',
  redirect_code: 0, relative_url: 'gear/tee.html',
  variants: [{ product: item, attributes: [{ uid: 'SIZE-M', label: 'M', code: 'size' }] }] };
const response = { data: { storeConfig: config, route: product } };
const line = { product_url: url, sku: 'TEE-M', parent_sku: 'TEE', quantity: 1, amount: 24 };
const input = { buyer_requested_quote: true, approved_origin: origin, country: 'US', currency: 'USD',
  store_view: 'main', items: [line], shipping_address: { country_id: 'US', city: 'Example' } };
const method = { carrier_code: 'flat', method_code: 'standard' };
const mask = 'private-sample-mask-012345';
const cart = { id: mask, itemsV2: { total_count: 1, items: [{ __typename: 'ConfigurableCartItem',
  quantity: 1, product: { sku: 'TEE' }, configured_variant: { sku: 'TEE-M' } }] },
  prices: { grand_total: { value: 29, currency: 'USD' } } };
const steps = [mask, { data: { addProductsToCart: { cart, user_errors: [] } } },
  [{ ...method, available: true, amount: 5 }], { payment_methods: [{ code: 'offline' }],
    totals: { quote_currency_code: 'USD', subtotal: 24, grand_total: 29, shipping_amount: 5,
      tax_amount: 0, discount_amount: 0 } }, { data: { cart } }];
const env = { MAGENTO_SHOPPER_ENABLED: 'true', MAGENTO_SHOPPER_READ_KEY: 'read-key',
  MAGENTO_SHOPPER_QUOTE_ENABLED: 'true', MAGENTO_SHOPPER_QUOTE_KEY: 'quote-key' };
const request = (key, body) => ({ headers: { 'x-internal-key': key }, body });
function fixture(sequence = [response]) {
  const calls = [];
  const client = createMagentoShopper({ fetchImpl: async (target, init) => {
    calls.push({ target, ...init, body: init.body && JSON.parse(init.body) });
    const value = sequence[calls.length - 1];
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : Response.json(value);
  } });
  return { client, calls, handle: createMagentoShopperHandler({ client, env }) };
}

test('resolves a Search-only URL by relative path without a store binding, SKU filter, or credentials', async () => {
  const { handle, calls } = fixture();
  const res = await handle('resolve', request('read-key', { product_url: url + '?utm_source=private#red' }));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { origin, store_view: 'main', product_url: url, name: 'Tee', parent_sku: 'TEE',
    currency: 'USD', variants: [{ sku: 'TEE-M', amount: 24, available: true, options: [{ code: 'size', label: 'M' }] }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, origin + '/graphql');
  assert.deepEqual(calls[0].body.variables, { path: 'gear/tee.html' });
  assert.match(calls[0].body.query, /route\(url:/);
  assert.doesNotMatch(JSON.stringify(calls), /private|read-key|authorization|cookie|products\(/i);
});
test('simple product uses its own SKU, honors discounted price and unavailable state', async () => {
  const route = { ...product, ...item, __typename: 'SimpleProduct', stock_status: 'OUT_OF_STOCK' };
  const { client } = fixture([{ data: { storeConfig: config, route } }]);
  assert.deepEqual((await client.resolve(url)).variants, [{ sku: 'TEE-M', available: false, amount: 24, options: [] }]);
});
test('unsafe origins and paths cannot reach a transport', async () => {
  const { client, calls } = fixture();
  for (const value of ['http://shop.example/p', 'https://127.0.0.1/p', 'https://[::1]/p',
    'https://metadata.google.internal/p', 'https://u:p@shop.example/p', 'https://shop.example:81/p',
    'https://a.run.app/p', 'https://shop.example//x', 'https://shop.example/a%2Fb', null, {}, origin]) {
    await assert.rejects(client.resolve(value), /invalid_product_url/);
  }
  assert.equal(calls.length, 0);
});
test('wrong path, CMS page, redirect, invalid option, partial or ambiguous response fails closed', async () => {
  for (const mutate of [
    p => { p.relative_url = 'different.html'; }, p => { p.redirect_code = 301; },
    p => { p.__typename = 'CmsPage'; }, p => { p.variants = []; },
    p => { p.variants[0].attributes = []; }, p => { p.variants.push(p.variants[0]); },
    p => { p.variants[0].product.price_range.minimum_price.final_price.currency = 'CAD'; },
    p => { p.variants[0].product.stock_status = null; },
  ]) {
    const body = structuredClone(response);
    mutate(body.data.route);
    await assert.rejects(fixture([body]).client.resolve(url), { status: 409 });
  }
  for (const payload of [new Response(null, { status: 302 }), { ...response, errors: [{ message: 'private' }] },
    new Error('private')]) {
    const { handle, calls } = fixture([payload]);
    const res = await handle('resolve', request('read-key', { product_url: url }));
    assert.ok(res.status >= 400);
    assert.doesNotMatch(JSON.stringify(res), /private/);
    assert.equal(calls.length, 1);
  }
});
test('separate keys and switches guard read and quote independently', async () => {
  const { client, calls } = fixture();
  for (const [action, overrides, key, expected] of [
    ['resolve', { MAGENTO_SHOPPER_ENABLED: '' }, 'read-key', 404],
    ['quote', { MAGENTO_SHOPPER_QUOTE_ENABLED: 'false' }, 'quote-key', 404],
    ['quote', { MAGENTO_SHOPPER_QUOTE_KEY: 'read-key' }, 'read-key', 404],
    ['resolve', {}, 'quote-key', 401], ['quote', {}, 'read-key', 401], ['quote', {}, undefined, 401],
    ['pay', {}, 'quote-key', 404],
  ]) {
    const handle = createMagentoShopperHandler({ client, env: { ...env, ...overrides } });
    assert.equal((await handle(action, request(key, input))).status, expected);
  }
  assert.equal(calls.length, 0);
});
test('intent, recipient, market and all URL origins are checked before any merchant requests', async () => {
  const { client, calls } = fixture();
  for (const override of [{ buyer_requested_quote: false }, { country: 'GB' }, { approved_origin: origin + '.other' },
    { items: [line, { ...line, sku: 'other', product_url: 'https://other.example/bag' }] },
    { items: [line, line] }, { items: [{ ...line, quantity: 0 }] }]) {
    await assert.rejects(client.quote({ ...input, ...override }));
  }
  assert.equal(calls.length, 0);
});
test('fresh checks refuse changes or unavailable parent or child before creating a cart', async () => {
  for (const change of [{ currency: 'CAD' }, { store_view: 'other' }, { items: [{ ...line, amount: 23 }] },
    { items: [{ ...line, parent_sku: 'other' }] }, { items: [{ ...line, sku: 'TEE-L' }] }]) {
    const { client, calls } = fixture();
    await assert.rejects(client.quote({ ...input, ...change }), /selection_changed/);
    assert.equal(calls.length, 1);
  }
  for (const parent of [true, false]) {
    const value = structuredClone(response);
    (parent ? value.data.route : value.data.route.variants[0].product).stock_status = 'OUT_OF_STOCK';
    const { client, calls } = fixture([value]);
    await assert.rejects(client.quote(input), /selection_changed/);
    assert.equal(calls.length, 1);
  }
});
test('only merchant-derived option UIDs and same-origin guest requests, with no payment or guest mask in response', async () => {
  const { handle, calls } = fixture([response, ...steps]);
  const result = await handle('quote', request('quote-key', { ...input, shipping_method: method,
    items: [{ ...line, selected_options: ['wrong'] }] }));
  assert.equal(result.status, 200);
  assert.equal(result.body.state, 'prepared');
  assert.equal(result.body.totals.grand_total, '29');
  assert.equal(result.body.order_available, false);
  assert.doesNotMatch(JSON.stringify(result), /private-sample|offline|payment|continue_url|Example"/);
  assert.equal(calls.length, 6);
  assert.equal(calls[1].target, origin + '/rest/main/V1/guest-carts');
  assert.deepEqual(calls[2].body.variables.items, [{ sku: 'TEE', quantity: 1, selected_options: ['SIZE-M'] }]);
  for (const call of calls) {
    assert.equal(new URL(call.target).origin, origin);
    assert.equal(call.redirect, 'error');
    assert.doesNotMatch(JSON.stringify(call), /quote-key|authorization|cookie|payment-information/i);
  }
});
test('shipping choices precede a final quote and ambiguous mutations are never retried', async () => {
  const { client } = fixture([response, ...steps]);
  assert.equal((await client.quote(input)).state, 'shipping_selection_required');
  const { handle, calls } = fixture([response, new Error('private')]);
  const result = await handle('quote', request('quote-key', input));
  assert.equal(result.status, 502);
  assert.equal(calls.length, 2);
});
test('only two internal no-store routes and no arbitrary actions or card fields', async () => {
  const routes = {};
  const { client, calls } = fixture();
  registerMagentoShopperRoutes({ post(path, fn) { routes[path] = fn; } }, { client, env });
  assert.deepEqual(Object.keys(routes), ['/internal/magento/shopper/resolve', '/internal/magento/shopper/quote']);
  const res = { setHeader(k, v) { assert.equal(k, 'Cache-Control'); this.cache = v; },
    status(n) { this.code = n; return this; }, json(body) { this.body = body; } };
  await routes['/internal/magento/shopper/quote'](request('quote-key', { ...input, payment_method: 'test' }), res);
  assert.equal(res.code, 422);
  assert.equal(res.cache, 'private, no-store');
  assert.equal(calls.length, 0);
});
