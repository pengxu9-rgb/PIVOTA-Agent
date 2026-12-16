const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { mountSandboxCheckoutExamples } = require('../src/services/sandboxCheckoutExamples');

const path = '/sandbox/checkout-examples';
const host = 'sandbox.mcp.pivota.cc';
const key = 'ak_test_' + 'a'.repeat(64);
const portal = 'https://developer.pivota.cc';
const item = {
  merchant_id: 'merch_obs_' + '3'.repeat(16), product_id: 'sig_' + 'b'.repeat(32),
  variant_id: '422233332222', expected_unit_price_minor: 1399, expected_currency: 'USD',
  quantity: 1, title: 'Lip ink', variant_title: 'Selected shade',
};

function setup(t, state = {}) {
  const saved = process.env;
  process.env = { PIVOTA_ENV: 'sandbox' };
  t.after(() => { process.env = saved; });
  const calls = [];
  const app = express();
  mountSandboxCheckoutExamples(app, {
    baseUrl: 'https://sandbox.example', enabled: () => state.enabled !== false,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (state.fail) throw new Error('private provider error');
      return { status: state.status || 200, json: async () => state.body };
    },
  });
  const read = () => request(app).get(path).set('Host', host).set('X-Agent-API-Key', key);
  const options = () => request(app).options(path).set('Host', host).set('Origin', portal)
    .set('Access-Control-Request-Method', 'GET').set('Access-Control-Request-Headers', 'x-agent-api-key');
  return { app, calls, read, options };
}

test('only the test key goes to the fixed backend path and public checkout arguments return', async t => {
  const state = { body: { sandbox: true, internal: 'secret', examples: [{ ...item, product_key: 'internal' }] } };
  const { calls, read } = setup(t, state);
  const reply = await read().set('X-Forwarded-Host', 'another.example').expect(200);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.deepEqual(reply.body, { sandbox: true, examples: [item] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://sandbox.example/agent/v2/commerce/purchases/sandbox/examples');
  assert.deepEqual(calls[0].options.headers, { 'X-API-Key': key, Accept: 'application/json' });
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.body, undefined);
  state.body = { sandbox: true, examples: [], reason: 'no_verified_examples' };
  assert.deepEqual((await read().expect(200)).body, state.body);
});

test('only branded portals can preflight GET with the test key, no cookies or buyer JWT', async t => {
  const { calls, options, read } = setup(t, { body: { sandbox: true, examples: [item] } });
  for (const origin of [portal, 'https://agents.pivota.cc']) {
    const res = await options().set('Origin', origin).expect(204);
    assert.equal(res.headers['access-control-allow-origin'], origin);
    assert.equal(res.headers['access-control-allow-methods'], 'GET');
    assert.equal(res.headers['access-control-allow-headers'], 'X-Agent-API-Key');
    assert.equal(res.headers['access-control-allow-credentials'], undefined);
    const reply = await read().set('Origin', origin).expect(200);
    assert.equal(reply.headers['access-control-allow-origin'], origin);
    assert.equal(reply.headers['access-control-allow-credentials'], undefined);
  }
  for (const [name, value] of [['Origin', portal + '.org'], ['Origin', 'null'],
    ['Access-Control-Request-Headers', 'x-agent-api-key,authorization'], ['Access-Control-Request-Method', 'POST']]) {
    const reply = await options().set(name, value).expect(403);
    assert.equal(reply.headers['access-control-allow-origin'], undefined);
  }
  assert.equal(calls.length, 2);
});

test('no transport for wrong methods, credentials, origins, hosts or environments', async t => {
  const state = {};
  const { calls, app, read } = setup(t, state);
  await request(app).post(path).set('Host', host).expect(405);
  await request(app).head(path).set('Host', host).expect(405);
  await request(app).get(path).set('Host', host).expect(401);
  for (const bad of ['ak_live_' + 'a'.repeat(64), key + 'f', 'fake']) {
    await read().set('X-Agent-API-Key', bad).expect(401);
  }
  for (const header of ['Cookie', 'Authorization', 'X-Checkout-Token', 'X-Agent-User-JWT', 'X-API-Key', 'Origin']) {
    await read().set(header, 'bad').expect(403);
  }
  await read().set('Host', 'commerce.mcp.pivota.cc').expect(404);
  await read().query({ url: 'https://example.org' }).expect(404);
  state.enabled = false;
  await read().expect(404);
  state.enabled = true;
  for (const env of ['production', 'staging', '']) {
    process.env.PIVOTA_ENV = env;
    await read().expect(404);
  }
  assert.equal(calls.length, 0);
});

test('authentication failures are preserved and malformed or unmarked upstream data fails closed', async t => {
  const state = { body: { private: 'secret' } };
  const { read } = setup(t, state);
  for (const status of [401, 403, 429, 302, 500]) {
    state.status = status;
    const res = await read().expect(status === 302 || status === 500 ? 503 : status);
    assert.ok(!res.text.includes('secret'));
  }
  state.status = 200;
  for (const body of [{ examples: [item] }, { sandbox: false, examples: [item] }, { sandbox: true, examples: [] },
    { sandbox: true, examples: [item, item, item] },
    ...[{ variant_id: 1 }, { merchant_id: 'external_seed' }, { product_id: 'https://example.org' },
      { expected_currency: 'EUR' }, { expected_unit_price_minor: -1 }, { quantity: 2 }].map(change =>
      ({ sandbox: true, examples: [{ ...item, ...change }] }))]) {
    state.body = body;
    assert.equal((await read().expect(503)).body.error, 'examples_unavailable');
  }
  state.fail = true;
  assert.ok(!(await read().expect(503)).text.includes('private provider'));
});

test('the store page for the product-URL lane passes through only when valid, as a pair', async t => {
  const page = { merchant_domain: 'shop.example', product_url: 'https://shop.example/products/lip-ink' };
  const state = { body: { sandbox: true, examples: [{ ...item, ...page }, item] } };
  const { read } = setup(t, state);
  assert.deepEqual((await read().expect(200)).body, { sandbox: true, examples: [{ ...item, ...page }, item] });
  for (const [good, served] of [['https://www.shop.example/products/lip-ink'], ['https://shop.example/products/-x'],
    ['https://shop.example:443/products/Lip-Ink_2', 'https://shop.example/products/Lip-Ink_2'],
    ['https://shop.example/products/' + 'a'.repeat(255)]]) {
    state.body = { sandbox: true, examples: [{ ...item, ...page, product_url: good }] };
    assert.deepEqual((await read().expect(200)).body.examples, [{ ...item, ...page, product_url: served || good }], good);
  }
  const user = 'buyer' + String.fromCharCode(64);
  const badUrls = [
    'http://shop.example/products/lip-ink', 'ftp://shop.example/products/lip-ink', '//shop.example/products/lip-ink',
    'https:shop.example/products/lip-ink', 'https://' + user + 'shop.example/products/lip-ink',
    'https://' + user.replace('buyer', 'buyer:pw') + 'shop.example/products/lip-ink',
    'https://shop.example:8443/products/lip-ink', 'https://shop.example:80/products/lip-ink',
    'https://uk.shop.example/products/lip-ink', 'https://www.www.shop.example/products/lip-ink',
    'https://shop.example.evil.example/products/lip-ink', 'https://SHOP.example/products/lip-ink',
    'https://shop.example./products/lip-ink', 'https://203.0.113.7/products/lip-ink',
    'https://shop.example/', 'https://shop.example', 'https://shop.example/products/', 'https://shop.example/products/a/b',
    'https://shop.example/collections/all/products/lip-ink', 'https://shop.example/en-us/products/lip-ink',
    'https://shop.example/products/lip-ink?variant=1', 'https://shop.example/products/lip-ink?',
    'https://shop.example/products/lip-ink#x', 'https://shop.example/products/../products/lip-ink',
    'https://shop.example\\products\\lip-ink', 'https://shop.example/products/lip\tink', ' https://shop.example/products/lip-ink',
    'https://shop.example/products/lip ink', 'https://shop.example/products/café', 'https://shop.example/products/caf%C3%A9',
    'https://shop.example/products/lip.ink', 'https://shop.example/products/lip~ink', 'https://shop.example/products/' + 'a'.repeat(256),
    'https://shop.example/products/' + 'a'.repeat(2048), 'not a url', '', 42, null, ['https://shop.example/products/x'],
  ];
  const badDomains = ['SHOP.example', 'shop', 'shop.example.', '.shop.example', 'shop..example', '203.0.113.7', 'shop.xn--p1ai',
    'shop.example:443', 'https://shop.example', 'shop.example/products', 'shop_store.example', '-shop.example',
    'a'.repeat(64) + '.example', '', 7, null, undefined];
  const cases = [...badUrls.map(product_url => ({ ...page, product_url })),
    ...badDomains.map(merchant_domain => ({ ...page, merchant_domain })),
    { merchant_domain: 'other.example', product_url: page.product_url }, { product_url: page.product_url },
    { merchant_domain: page.merchant_domain }];
  for (const change of cases) {
    state.body = { sandbox: true, examples: [{ ...item, ...change }] };
    const reply = await read().expect(200);
    assert.deepEqual(reply.body.examples, [item], JSON.stringify(change));
  }
});

test('every store page served is one prepare_purchase accepts unchanged', async t => {
  const { linkProblems, purchaseLinkSelector } = await import('../mcp-server/src/purchaseLink.js');
  const state = {};
  const { read } = setup(t, state);
  for (const [merchant_domain, product_url] of [['shop.example', 'https://shop.example/products/lip-ink'],
    ['shop.example', 'https://www.shop.example/products/Lip-Ink_2'], ['shop.example', 'https://shop.example:443/products/-x'],
    ['a-b.shop.example', 'https://www.a-b.shop.example/products/' + 'a'.repeat(255)]]) {
    state.body = { sandbox: true, examples: [{ ...item, merchant_domain, product_url }] };
    const [served] = (await read().expect(200)).body.examples;
    assert.equal(served.product_url, product_url.replace(':443/', '/'));
    const args = { merchant_domain: served.merchant_domain, product_url: served.product_url, variant_id: served.variant_id,
      quantity: served.quantity, market_country: 'US' };
    assert.deepEqual(linkProblems(args, true), [], product_url);
    assert.equal(purchaseLinkSelector(args).merchant_domain, merchant_domain);
  }
});
