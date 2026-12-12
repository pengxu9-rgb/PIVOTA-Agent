'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CartError, createMagentoGuestCart } = require('../src/services/magentoGuestCart');
const { createMagentoGuestCartHandler } = require('../src/services/magentoGuestCartRoute');

const binding = { store_id: 'store-fixture', store_url: 'https://shop.example/commerce',
  store_view: 'en_us', country: 'US', currency: 'USD', acceptance_approved: true };
const id = '00000000000000000000000000000001';
const address = { firstname: 'Sample', lastname: 'Shopper', street: ['100 Example St'], city: 'Austin',
  country_id: 'US', postcode: '78701', telephone: '2025550100', email: 'guest@example.invalid' };
const shippingMethod = { carrier_code: 'flatrate', method_code: 'flatrate' };
const input = { store_id: binding.store_id, country: 'US', currency: 'USD',
  items: [{ parent_sku: 'shirt', sku: 'shirt-small', quantity: 2 }, { sku: 'hat', quantity: 1 }],
  coupon: 'TEST 10', shipping_address: address, shipping_method: shippingMethod };
const priced = { payment_methods: [{ code: 'checkmo' }], totals: { quote_currency_code: 'USD',
  subtotal: 30, shipping_amount: 5, tax_amount: 2, discount_amount: -3, grand_total: 34, coupon_code: 'TEST 10' } };
const added = { data: { addProductsToCart: { user_errors: [], cart: { id, prices: { grand_total: { currency: 'USD' } }, itemsV2: { total_count: 2, items: [
  { __typename: 'SimpleCartItem', product: { sku: 'hat' }, quantity: 1 },
  { __typename: 'ConfigurableCartItem', product: { sku: 'shirt' }, configured_variant: { sku: 'shirt-small' }, quantity: 2 },
] } } } } };
const readback = { data: { cart: { ...added.data.addProductsToCart.cart, prices: { grand_total: { currency: 'USD', value: 34 } } } } };
const applied = { data: { applyCouponToCart: { cart: { id, applied_coupons: [{ code: input.coupon }] } } } };
const choices = [{ ...shippingMethod, amount: 5, available: true }];
const catalog = { data: { products: { items: [{ sku: 'shirt', variants: [
  { product: { sku: 'shirt-small', stock_status: 'IN_STOCK' }, attributes: [{ uid: 'option-size-small' }] },
] }] } } };
function fixture(responses = [id, added, applied, choices, priced, readback]) {
  const calls = [];
  const client = createMagentoGuestCart(binding, async (url, init) => {
    calls.push({ url, ...init, body: init.body && JSON.parse(init.body) });
    const value = calls.length === 1 ? catalog : responses[calls.length - 2];
    assert.notEqual(value, undefined, 'unexpected Magento call');
    return value instanceof Response ? value : Response.json(value);
  });
  return { calls, client };
}
test('prepares a guest quote with exact SKUs, tax, shipping, discount and currency from Magento', async () => {
  const { calls, client } = fixture();
  const result = await client.prepare({ ...input, shipping_address: { ...address, extension_attributes: { unsafe: true } } });
  assert.equal(result.state, 'prepared');
  assert.equal(result.cart_id, id);
  assert.deepEqual(result.totals, { subtotal: '30', shipping: '5', tax: '2', discount: '-3', grand_total: '34' });
  assert.deepEqual(result.payment_methods, ['checkmo']);
  const restBase = binding.store_url + '/rest/en_us/V1/guest-carts';
  assert.deepEqual(calls.map(({ url, method }) => [method, url]), [
    ['POST', binding.store_url + '/graphql'], ['POST', restBase], ['POST', binding.store_url + '/graphql'], ['POST', binding.store_url + '/graphql'],
    ['POST', restBase + '/' + id + '/estimate-shipping-methods'], ['POST', restBase + '/' + id + '/shipping-information'],
    ['POST', binding.store_url + '/graphql'],
  ]);
  assert.deepEqual(calls[0].body.variables, { parents: ['shirt'] });
  assert.deepEqual(calls[2].body.variables, { id, items: [
    { sku: 'shirt', quantity: 2, selected_options: ['option-size-small'] }, input.items[1],
  ] });
  assert.deepEqual(calls[3].body.variables.input, { cart_id: id, coupon_code: 'TEST 10' });
  assert.deepEqual(calls[5].body.addressInformation.shipping_address, address);
  for (const call of calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Store, binding.store_view);
    assert.equal(call.headers.Authorization, undefined);
  }
  assert.equal(result.continue_url, undefined);
});
test('missing method returns merchant choices without selecting a method or quoting a final total', async () => {
  const { calls, client } = fixture();
  const result = await client.prepare({ ...input, shipping_method: undefined });
  assert.equal(result.state, 'shipping_selection_required');
  assert.deepEqual(result.shipping_methods, [{ ...shippingMethod, amount: '5' }]);
  assert.equal(calls.length, 5);
});
test('partially added, wrong child, wrong parent or mismatched quantity cannot be quoted', async () => {
  const badVariants = [
    page => { page.total_count = 1; }, page => { page.items[1].configured_variant.sku = 'shirt-large'; },
    page => { page.items[1].product.sku = 'other'; }, page => { page.items[0].quantity = 3; },
  ];
  for (const mutate of badVariants) {
    const changed = structuredClone(added);
    mutate(changed.data.addProductsToCart.cart.itemsV2);
    const { client, calls } = fixture([id, changed]);
    await assert.rejects(client.prepare(input), /cart_(line_count|variant)_mismatch/);
    assert.equal(calls.length, 3);
  }
});
test('credential-free guest checkout rejects merchant or market inconsistencies', async () => {
  for (const [responses, reason] of [
    [[id, { errors: [{ message: 'has PII' }] }], 'magento_item_rejected'],
    [[id, { data: { addProductsToCart: { user_errors: [{ code: 'NOT_SALABLE' }] } } }], 'magento_item_rejected'],
    [[id, added, false], 'coupon_rejected'],
    [[id, added, applied, [{ ...choices[0], available: false }]], 'shipping_method_unavailable'],
    [[id, added, applied, choices, { ...priced, totals: { ...priced.totals, coupon_code: null } }], 'coupon_not_applied'],
    [[id, added, applied, choices, { ...priced, totals: { ...priced.totals, quote_currency_code: 'CAD' } }], 'quote_currency_mismatch'],
    [[id, added, applied, choices, { ...priced, totals: { ...priced.totals, tax_amount: null } }, readback], 'invalid_merchant_amount'],
    [[id, added, applied, choices, priced, { data: { cart: { ...readback.data.cart, prices: { grand_total: { currency: 'USD', value: 35 } } } } }], 'quote_total_changed'],
    [[id, added, applied, choices, priced, { data: { cart: { ...readback.data.cart, itemsV2: { total_count: 0, items: [] } } } }], 'cart_line_count_mismatch'],
    [[new Response('sensitive', { status: 503 })], 'magento_request_declined'],
  ]) {
    const { client, calls } = fixture(responses);
    await assert.rejects(client.prepare(input), { message: reason });
    assert.equal(calls.length, responses.length + 1);
  }
});
test('invalid selection, quantity, country or address fails before Magento receives any data', async () => {
  for (const override of [{ country: null }, { currency: 'EUR' }, { shipping_address: { ...address, country_id: 'CA' } },
    { items: [] }, { items: [{ sku: 'shirt', parent_sku: 'shirt', quantity: 1 }] },
    { items: [{ sku: 'hat', quantity: -1 }] }, { items: [input.items[0], input.items[0]] }]) {
    const { client, calls } = fixture([]);
    await assert.rejects(client.prepare({ ...input, ...override }));
    assert.equal(calls.length, 0);
  }
});
test('internal route requires flag, key, authorized store and explicit market before dispatch', async () => {
  const env = {};
  let used = 0;
  const handler = createMagentoGuestCartHandler({ env, createClient(selected) {
    used++;
    assert.deepEqual(selected, binding);
    return { prepare: async () => ({ state: 'prepared' }) };
  } });
  const headers = { 'x-internal-key': 'fixture-only' };
  const req = { headers, body: input };
  assert.equal((await handler(req)).status, 404);
  Object.assign(env, { MAGENTO_NATIVE_CART_ENABLED: 'true', MAGENTO_CART_INTERNAL_KEY: 'fixture-only' });
  assert.equal((await handler({ ...req, headers: {} })).status, 401);
  assert.equal((await handler(req)).status, 403);
  env.MAGENTO_CART_STORE_BINDINGS = JSON.stringify([binding]);
  for (const override of [{ store_id: 'other' }, { country: null }, { currency: 'GBP' }]) {
    assert.equal((await handler({ ...req, body: { ...input, ...override } })).status, 403);
  }
  assert.equal(used, 0);
  assert.equal((await handler(req)).status, 200);
  assert.equal(used, 1);
});
test('the store, not Pivota, decides which address fields a country needs', async () => {
  // No postcode, phone, email or region: still sent to Magento as given.
  const sparse = { firstname: 'Sample', lastname: 'Shopper', street: ['1 Queen Rd'], city: 'Central', country_id: 'US' };
  const { calls, client } = fixture();
  const result = await client.prepare({ ...input, shipping_address: sparse });
  assert.equal(result.state, 'prepared');
  assert.deepEqual(calls[5].body.addressInformation.shipping_address, sparse);
  assert.deepEqual(calls[4].body.address, sparse);
});
test("Magento's own address rejection reaches the buyer, rendered and plain", async () => {
  const rejection = new Response(JSON.stringify({ message: '"%fieldName" is required. Enter and try again.',
    parameters: { fieldName: 'postcode' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  const { client } = fixture([id, added, applied, choices, rejection]);
  await assert.rejects(client.prepare({ ...input, shipping_address: { ...address, postcode: undefined } }),
    error => error.message === 'address_rejected_by_store' && error.status === 422 &&
      error.merchantMessage === '"postcode" is required. Enter and try again.');
  const handler = createMagentoGuestCartHandler({
    env: { MAGENTO_NATIVE_CART_ENABLED: 'true', MAGENTO_CART_INTERNAL_KEY: 'k', MAGENTO_CART_STORE_BINDINGS: JSON.stringify([binding]) },
    createClient: () => ({ prepare: async () => { throw new CartError('address_rejected_by_store', 422, 'Region is required.'); } }),
  });
  assert.deepEqual(await handler({ headers: { 'x-internal-key': 'k' }, body: input }),
    { status: 422, body: { error: 'address_rejected_by_store', merchant_message: 'Region is required.' } });
});
test('address fields may not carry structure or control characters', async () => {
  for (const bad of [{ postcode: 12345 }, { city: 'Austin\n' }, { street: 'not a list' }, { firstname: { $gt: '' } }]) {
    const { client, calls } = fixture([]);
    await assert.rejects(client.prepare({ ...input, shipping_address: { ...address, ...bad } }), { message: 'invalid_address' });
    assert.equal(calls.length, 0); // refused before Magento receives anything
  }
});
