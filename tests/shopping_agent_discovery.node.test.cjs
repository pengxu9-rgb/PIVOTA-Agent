'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { mountShoppingAgentDiscovery, createBudget, PATH } = require('../src/services/shoppingAgentDiscovery');

const SECRET = 'fixture'.repeat(7);
const TOKEN = 'https://api.shopify.com/auth/access_token';
const CATALOG = 'https://catalog.shopify.com/api/ucp/mcp';
const PDP = 'https://www.shop.example.org/products/unseen?variant=42&_gsid=abc&utm_source=shopify&utm_medium=catalog';
const GID = 'gid://shopify/ProductVariant/42';
const PRODUCT = 'gid://shopify/p/Abc-12';
const payload = { market: 'US', query: 'Supergoop! Unseen Sunscreen SPF 50 1.7 fl oz' };
const variant = {
  id: GID + '?shcgid=foo&shclid=bar',
  title: '1.7 fl oz',
  url: PDP,
  checkout_url: 'https://shop.example.org/buy/session',
  seller: { domain: 'beauty.myshopify.com', url: 'https://shop.example.org', name: 'Example Beauty' },
  options: [{ name: 'Size', label: '1.7 fl oz' }],
  price: { amount: 3800, currency: 'USD' },
  availability: { available: false },
};
const product = { id: PRODUCT, title: 'Supergoop! Unseen Sunscreen SPF 50', brand: 'Supergoop!', variants: [variant] };
const ok = (products) => Response.json({ result: { structuredContent: { ucp: { status: 'success' }, products } } });

function fixture({ env = {}, answer = () => ok([product]), ...options } = {}) {
  const calls = [];
  const app = express();
  mountShoppingAgentDiscovery(app, {
    env: {
      PIVOTA_ENV: 'production',
      SHOPPING_AGENT_SHOPIFY_DISCOVERY_ENABLED: '1',
      SHOPPING_AGENT_DISCOVERY_SECRET: SECRET,
      SHOPIFY_CATALOG_CLIENT_ID: 'fixture-id',
      SHOPIFY_CATALOG_CLIENT_SECRET: 'fixture-secret',
      ...env,
    },
    blockedHost: req => req.hostname === 'mcp.pivota.cc',
    queryWithheld: () => false,
    reserve: async () => true,
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      if (url === TOKEN) return Response.json({ access_token: 'fake-token' });
      return answer(init);
    },
    ...options,
  });
  // This parser must never get the discovery body, even for a trailing slash.
  app.use(express.json({ limit: '10mb' }));
  const post = (body = payload, path = PATH) => request(app).post(path).set('authorization', 'Bearer ' + SECRET).send(body);
  return { calls, post };
}

test('first-party reads are dark by default, require their own credential before parsing, and refuse sandbox/public hosts', async () => {
  for (const env of [
    { SHOPPING_AGENT_SHOPIFY_DISCOVERY_ENABLED: undefined },
    { SHOPPING_AGENT_SHOPIFY_DISCOVERY_ENABLED: 'on' },
    { PIVOTA_ENV: 'sandbox' },
  ]) {
    const { post, calls } = fixture({ env });
    await post().expect(404).expect('Cache-Control', /no-store/);
    assert.equal(calls.length, 0);
  }
  const { calls, post } = fixture();
  await post().set('host', 'mcp.pivota.cc').expect(404);
  await post().set('origin', 'https://agent.pivota.cc').expect(401);
  await post().unset('authorization').expect(401);
  await post().set('authorization', 'Bearer ' + 'x'.repeat(SECRET.length)).expect(401);
  await post({ query: 'x'.repeat(1500) }).unset('authorization').expect(401);
  await fixture({ env: { SHOPPING_AGENT_DISCOVERY_SECRET: 'short' } }).post().set('authorization', 'Bearer short').expect(401);
  await fixture({ queryWithheld: () => true }).post().expect(404);
  await fixture({ env: { SHOPIFY_CATALOG_CLIENT_SECRET: '' } }).post().expect(503);
  assert.equal(calls.length, 0);
});

test('small US product queries only, no links, sensitive data, alternate RPC bodies or extra request fields', async () => {
  const { calls, post } = fixture();
  for (const query of [
    'a', 'a'.repeat(161), 'red\nshoe', 'test@example.org', 'user at example dot com', 'soap 415-555-2671',
    'card ４１１１ １１１１ １１１１ １１１１', 'ship to 123 First St', 'red shoe 101 Main Ave',
    'https://shop.example.org/products/x', 'www.shop.com', 'shop.com', 'sunscreen token foo', 'otp 123456', 'sk_test_xxxx', {}, ['lip'],
  ]) await post({ ...payload, query }).expect(400);
  await post({ ...payload, market: 'CA' }).expect(400);
  await post({ ...payload, method: 'create_cart' }).expect(400);
  await post([payload]).expect(400);
  await post(payload, PATH + '?x=1').expect(400);
  await post('{"bad":').set('Content-Type', 'application/json').expect(400);
  await post({ query: 'x'.repeat(1400) }, PATH.toUpperCase() + '/').expect(413);
  assert.equal(calls.length, 0);
});

test('private fragments and encoded checkout links never reach the provider or the shared quota', async () => {
  let reservations = 0;
  const { calls, post } = fixture({ reserve: async () => { reservations++; return true; } });
  const suffixes = ['Place', 'Pl', 'Terrace', 'Ter', 'Pkwy', 'Parkway', 'Circle', 'Cir', 'Court', 'Ct', 'Square', 'Sq'];
  for (const query of [
    'face cream 1234 My Place',
    'Find iPhone 17 with my shipping information 123 E. Lincoln Place, Austin TX 78701',
    'Find sunscreen. My PIN is 1234', 'Find body wash. Use 123456 as verification code',
    'Find shampoo. I live at 121 Main Place', 'https%3A%2F%2Fshop%2Ecom%2Fcheckouts%2Fabc',
    'soap jane(at)example(dot)com', 'shoe jane [at] example [dot] com', 'find cream for a patient named Jane',
    'shoe order ID AB123', 'body wash order_number 43219', 'cream Date of birth 20 June 1987', 'shoe DOB 13 March',
    ...suffixes.map(suffix => 'Find cream 121 E. Lincoln ' + suffix),
  ]) await post({ ...payload, query }).expect(400);
  assert.equal(reservations, 0);
  assert.equal(calls.length, 0);
});

test('first-party input stays private before supplier reservation and token acquisition', async () => {
  let debits = 0;
  const { calls, post } = fixture({ reserve: async () => { debits++; return true; } });
  for (const fields of [{ query: 'shampoo Alex Smith' }, { query: 'suitcase UA1234' },
    { query: 'socks PNR: A34HX2' }, { pickup_local_datetime: '2027-04-01' }, { passenger_count: 2 }]) {
    await post({ ...payload, ...fields }).expect('Cache-Control', 'private, no-store').expect(400);
  }
  assert.equal(calls.length + debits, 0);
});

test('requested_size accepts only a single bounded Shopping Agent size, never arbitrary text or extra fields', async () => {
  const { calls, post } = fixture();
  for (const requested_size of [
    '', null, [], {}, 2, '1.7 fl oz email', 'size 1.7 fl oz\n', 'size M XL', 'size 10\u0000',
    '1'.repeat(64) + 'g', 'body 50ml', '1.7 fl oz and 12 oz',
  ]) await post({ ...payload, requested_size }).expect(400);
  await post({ ...payload, requested_size: 'size 10', extra: true }).expect(400);
  assert.equal(calls.length, 0);
  for (const requested_size of ['US size 10', 'size UK 10.5', 'size XL', 'size small', '50ml', '2.5 grams', '1 fluid ounce']) {
    await post({ ...payload, requested_size }).expect(200);
  }
});

test('a matching third option survives the 20-row cap across ten products and stays local', async () => {
  const products = Array.from({ length: 10 }, (_, i) => ({
    ...product, id: 'gid://shopify/p/item-' + i,
    variants: ['0.5 fl oz', '11.7 fl oz', '1.7 FL. OZ'].map((label, j) => ({
      ...variant, id: GID + i + j, url: PDP.split('?')[0], title: i === 0 ? label : 'Default Title',
      options: i === 0 ? [] : [{ name: 'Size', label }],
    })),
  }));
  const { post, calls } = fixture({ answer: () => ok(products) });
  const query = { market: 'US', query: 'Supergoop! Unseen Sunscreen SPF 50' };
  const baseline = await post(query).expect(200);
  assert.ok(!baseline.body.products.some(row => row.variant_id === GID + '02'));
  const response = await post({ ...query, requested_size: '1.7 fl oz' }).expect(200);
  assert.equal(response.body.products.length, 20);
  assert.deepEqual(response.body.products.slice(0, 10).map(row => row.variant_id), products.map(p => p.variants[2].id));
  assert.deepEqual(response.body.products.slice(10).map(row => row.variant_id), products.map(p => p.variants[0].id));
  assert.deepEqual(calls[1].body, calls[2].body);
  assert.ok(!JSON.stringify(calls[2]).includes('1.7 fl oz'));
});

test('US size aliases, shoe and apparel options and available ties survive the 20-row limit', async () => {
  for (const [requested_size, name, labels] of [
    ['size 10', 'Size', ['US 8', 'US 9', 'US 10']],
    ['US size 10', 'Size', ['8', '9', '10']],
    ['US size 10', 'Shoe Size', ['UK 10', 'EU 10', '10']],
    ['size XL', 'Clothing Size', ['S', 'M', 'XL']],
    ['size 10', 'Shoe Size', ['US 10', '10', 'US 10']],
  ]) {
    const products = Array.from({ length: 10 }, (_, i) => ({
      ...product, id: 'gid://shopify/p/item-' + i,
      variants: labels.map((label, j) => ({
        ...variant, id: GID + i + j, url: PDP.split('?')[0], title: 'Default Title',
        options: [{ name, label }], availability: { available: j === 2 },
      })),
    }));
    const { post } = fixture({ answer: () => ok(products) });
    const response = await post({ market: 'US', query: 'Running gear', requested_size }).expect(200);
    assert.equal(response.body.products.length, 20);
    assert.deepEqual(response.body.products.slice(0, 10).map(row => row.variant_id), products.map(p => p.variants[2].id));
    assert.deepEqual(response.body.products.slice(10).map(row => row.variant_id), products.map(p => p.variants[0].id));
  }
});

test('explicit size options override title and region or unit mismatches keep their original relative order', async () => {
  for (const [requested_size, options] of [
    ['US size 10', ['UK 10', 'EU 10', 'US 10']], ['size XL', ['L', 'XXL', 'XL']],
    ['50 ml', ['50 g', '30 ml / 50 ml', '50 milliliters']],
  ]) {
    const variants = options.map((label, i) => ({
      ...variant, id: GID + i, url: PDP.split('?')[0], title: requested_size, options: [{ name: 'Size', label }],
    }));
    const { post } = fixture({ answer: () => ok([{ ...product, variants }]) });
    const result = await post({ ...payload, requested_size }).expect(200);
    assert.deepEqual(result.body.products.map(r => r.variant_id), [GID + '2', GID + '0', GID + '1']);
  }
});

test('one authenticated US search, product identity and seller, native attribution and explicit stock survive, no checkout leakage', async () => {
  const { calls, post } = fixture();
  const result = await post().expect(200).expect('Cache-Control', /no-store/);
  assert.deepEqual(result.body, { market: 'US', products: [{
    source: 'shopify_global_catalog', product_id: PRODUCT, title: product.title, brand: product.brand,
    variant_id: GID, source_variant_id: variant.id, variant_title: variant.title, options: variant.options,
    seller_domain: 'shop.example.org', seller_name: variant.seller.name, product_url: PDP,
    currency: 'USD', price: 38, in_stock: false,
  }] });
  assert.deepEqual(calls.map(c => c.url), [TOKEN, CATALOG]);
  const { body, init } = calls[1];
  assert.equal(init.headers.authorization, 'Bearer fake-token');
  assert.equal(init.redirect, 'error');
  assert.equal(body.params.name, 'search_catalog');
  assert.deepEqual(body.params.arguments.catalog, {
    query: payload.query, pagination: { limit: 10 }, filters: { ships_to: { country: 'US' } },
    context: { address_country: 'US', currency: 'USD' },
  });
  assert.ok(!JSON.stringify(calls).includes(SECRET));
  for (const query of ['e.l.f. Power Grip Primer', 'Sony WH-1000XM5', 'Nike Air Max 90 size 10', 'Dr.Jart+ Cicapair', 'phone case for iPhone 16']) {
    await post({ query, market: 'US' }).expect(200);
    assert.equal(calls.at(-1).body.params.arguments.catalog.query, query);
  }
  assert.equal(calls.filter(c => c.url === TOKEN).length, 1);
  assert.equal(calls.filter(c => c.url === CATALOG).length, 6);
});

test('no substituted seller, variant, attribution or checkout URL and no invented currency/availability', async () => {
  const bad = [
    PDP.replace('www.shop.example.org', 'other.example.org'), PDP.replace('variant=42', 'variant=12'),
    PDP + '&variant=42', PDP + '&shclid=wrong', PDP + '&Variant=43', PDP + '&to=https://evil.example.org',
    'https://shop.example.org/products/x%2F..%2Fcheckout', PDP.replace('products', 'checkout'), PDP + '#fragment',
    PDP.replace('https:', 'http:'), PDP.replace('www.', 'name:pw@www.'),
  ];
  const unknown = { ...variant, id: GID, price: { amount: 800, currency: 'CAD' }, availability: {}, url: PDP.split('?')[0] };
  const { post } = fixture({ answer: () => ok([{ ...product, variants: [
    ...bad.map(url => ({ ...variant, url })), { ...variant, id: GID + '?unknown=1' }, unknown,
  ] }]) });
  const { products } = (await post().expect(200)).body;
  assert.equal(products.length, 1);
  assert.equal(products[0].product_url, unknown.url);
  assert.equal(products[0].source_variant_id, GID);
  assert.equal(products[0].price, undefined);
  assert.equal(products[0].in_stock, undefined);
});

test('one product cannot consume every row, duplicate native IDs collapse and output is bounded', async () => {
  const variants = Array.from({ length: 40 }, (_, i) => ({ ...variant, id: GID + i, url: PDP.split('?')[0] }));
  const { post } = fixture({ answer: () => ok([
    { ...product, variants: [...variants, ...variants] }, { ...product, id: 'gid://shopify/p/B' },
  ]) });
  const { products } = (await post().expect(200)).body;
  assert.equal(products.length, 20);
  assert.equal(products[1].variant_id, GID);
  assert.equal(new Set(products.map(p => p.variant_id)).size, 20);
});

test('one search at a time, no retries on upstream errors, oversized and timed out responses fail closed', async () => {
  const limited = fixture({ answer: () => new Response('sensitive error', { status: 429, headers: { 'Retry-After': '5' } }) });
  await limited.post().expect(429, 'Too Many Requests');
  await limited.post().expect(429);
  assert.equal(limited.calls.length, 2);
  await fixture({ answer: () => new Response('sensitive error', { status: 401 }) }).post().expect(503, 'Service Unavailable');
  await fixture({ answer: () => ok([{ ...product, secret: 'x'.repeat(1024 * 1024) }]) }).post().expect(503);
  const sleeping = fixture({ answer: () => new Promise(() => {}), budgetMs: 100 });
  const first = sleeping.post().expect(504).then(() => {});
  for (let i = 0; i < 50 && sleeping.calls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(sleeping.calls.length, 2);
  await sleeping.post().expect(429);
  await first;
  assert.equal(sleeping.calls[1].init.signal.aborted, true);
});

test('shared quota persists only a fixed key, count and expiry and fails closed without the shared store', async () => {
  const args = [];
  const getDb = () => ({
    async query(sql, params) {
      assert.match(sql, /INSERT INTO commerce_kv/);
      args.push(params);
      return { rows: args.length === 1 ? [{ count: '1' }] : [] };
    },
  });
  const { calls, post } = fixture({ reserve: createBudget(getDb) });
  await post().expect(200);
  await post().expect(429);
  assert.equal(args.length, 1);
  await fixture({ reserve: createBudget(getDb) }).post().expect(429);
  assert.equal(args.length, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(args[0].slice(0, 2), ['shopping_agent_discovery', 'shopify']);
  assert.equal(args[0][3], 1);
  assert.ok(!JSON.stringify(args).includes(payload.query));
  assert.ok(Math.abs(new Date(args[0][2]).getTime() - args[0][4] * 1000 - 1000) < 10);
  for (const budget of [createBudget(() => null), async () => { throw Error('sensitive backend diagnostic'); }]) {
    const unavailable = fixture({ reserve: budget });
    await unavailable.post().expect(503, 'Service Unavailable');
    assert.equal(unavailable.calls.length, 0);
  }
});
