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
