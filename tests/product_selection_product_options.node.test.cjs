'use strict';

// src/selection/productOptions.js: the store reader builds with its DEFAULT wiring (the prototype threw a
// ReferenceError there and had never run), reads through the injected or default fetch with the fixed request shape,
// and refuses anything that is not exactly the product the link names. No network: every fetch is a stub.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  productLink,
  optionsFromProduct,
  shopifyOptions,
  SelectionUnavailable,
  StoreUnavailable,
} = require('../src/selection/productOptions');

const URL_ = 'https://shop.example/products/glow-serum';
const HOSTS = ['shop.example'];

function product(over = {}) {
  return {
    id: 7001,
    handle: 'glow-serum',
    title: 'Glow Serum',
    options: [{ name: 'Size', position: 1, values: ['30 ml', '50 ml'] }],
    featured_image: '//cdn.shopify.com/s/files/1/0001/serum.jpg',
    variants: [
      { id: 101, title: '30 ml', options: ['30 ml'], available: true, price: 2800 },
      { id: 102, title: '50 ml', options: ['50 ml'], available: false, price: 4200 },
    ],
    ...over,
  };
}

function reply(body, { status = 200, type = 'application/json', redirected = false } = {}) {
  return {
    status,
    redirected,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? type : null) },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

async function refused(promise, reason) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof SelectionUnavailable, String(err));
    if (reason) assert.equal(err.reason, reason);
    return true;
  });
}

test('the default wiring builds: no fetchStore injected, no ReferenceError, nothing fetched at build time', () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('no network in tests');
  };
  try {
    const read = shopifyOptions({ hosts: HOSTS, beforeRead: async () => true });
    assert.equal(typeof read, 'function');
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a reader with no admission gate is refused at build time', () => {
  assert.throws(() => shopifyOptions({ hosts: HOSTS, fetchStore: async () => reply(product()) }), TypeError);
});

test('reads the .js projection with a fixed request shape and returns choices, model and safe photos', async () => {
  const seen = [];
  const read = shopifyOptions({
    hosts: HOSTS,
    beforeRead: async (host) => (seen.push(['gate', host]), true),
    fetchStore: async (url, init) => {
      seen.push(['get', url, init.method, init.redirect, init.cache, init.headers.accept]);
      return reply(product());
    },
  });
  const out = await read({ product_url: URL_ });
  assert.deepEqual(seen, [
    ['gate', 'shop.example'],
    ['get', URL_ + '.js', 'GET', 'error', 'no-store', 'application/json'],
  ]);
  assert.equal(out.productId, '7001');
  assert.equal(out.name, 'Glow Serum');
  assert.equal(out.currency, null, 'a .js price with no currency is not a USD price');
  assert.deepEqual(out.choices, [
    { id: '101', title: '30 ml', available: true, amount: 2800 },
    { id: '102', title: '50 ml', available: false, amount: 4200 },
  ]);
  assert.deepEqual(out.model.axes, [{ name: 'Size', values: ['30 ml', '50 ml'] }]);
  assert.deepEqual(out.photos, { product: 'https://cdn.shopify.com/s/files/1/0001/serum.jpg' });
});

test('www. and the bare host are the same allowed store', async () => {
  assert.equal(productLink('https://www.shop.example/products/glow-serum', HOSTS).product_url,
    'https://www.shop.example/products/glow-serum');
  assert.equal(productLink(URL_, ['www.shop.example']).product_url, URL_);
});

test('shared link shapes canonicalize before the host check (review B6)', () => {
  for (const shape of [
    'https://shop.example/collections/new/products/Glow-Serum/?srsltid=abc',
    'https://shop.example/en-us/products/glow-serum?_pos=2&_sid=x&_ss=r',
  ]) {
    assert.deepEqual(productLink(shape, HOSTS), { product_url: URL_, handle: 'glow-serum', variant_id: null });
  }
});

test('refusals carry a reason and never echo the URL', async () => {
  for (const [raw, reason] of [
    ['https://other.example/products/glow-serum', 'host_not_allowed'],
    ['https://shop.example/en-ca/products/glow-serum', 'unsupported_locale'],
    ['https://shop.example/products/glow-serum?color=red', 'unknown_parameter'],
    ['http://shop.example/products/glow-serum', 'invalid_url'],
  ]) {
    try {
      productLink(raw, HOSTS);
      assert.fail('expected a refusal for ' + raw);
    } catch (err) {
      assert.ok(err instanceof SelectionUnavailable);
      assert.equal(err.reason, reason, raw);
      assert.ok(!String(err.message).includes('example'));
    }
  }
});

test('the reader only reads canonical, variant-free links it was given', async () => {
  const read = shopifyOptions({ hosts: HOSTS, beforeRead: async () => true, fetchStore: async () => reply(product()) });
  await refused(read({ product_url: URL_ + '/' }));
  await refused(read({ product_url: URL_ + '?variant=101' }));
  await refused(read({ product_url: 'https://shop.example/collections/x/products/glow-serum' }));
});

test('a refused gate stops the read before any fetch', async () => {
  let fetched = false;
  const read = shopifyOptions({
    hosts: HOSTS,
    beforeRead: async () => 'yes',
    fetchStore: async () => ((fetched = true), reply(product())),
  });
  await refused(read({ product_url: URL_ }), 'read_refused');
  assert.equal(fetched, false);
});

test('redirects, errors, wrong types, oversize and unparseable bodies are refused', async () => {
  for (const res of [
    reply(product(), { redirected: true }),
    reply(product(), { status: 404 }),
    reply(product(), { type: 'text/html' }),
    reply('x'.repeat(2 * 1024 * 1024 + 1)),
    reply('{not json'),
  ]) {
    const read = shopifyOptions({ hosts: HOSTS, beforeRead: async () => true, fetchStore: async () => res });
    await refused(read({ product_url: URL_ }));
  }
});

test('the product must be the one the link names, in USD when a currency is given', () => {
  const link = { product_url: URL_ };
  for (const bad of [
    product({ handle: 'other' }),
    product({ handle: 'Glow-Serum' }),
    product({ currency: 'CAD' }),
    product({ id: 0 }),
    product({ variants: [] }),
    product({ variants: Array.from({ length: 251 }, (_, i) => ({ id: i + 1, title: 'v' + i, available: true, price: 1 })) }),
  ]) {
    assert.throws(() => optionsFromProduct(link, bad), SelectionUnavailable);
  }
  assert.equal(optionsFromProduct(link, product({ currency: 'USD' })).currency, 'USD');
  assert.throws(() => optionsFromProduct({ ...link, variant_id: '999' }, product()), (e) => e.reason === 'variant_not_found');
});

test('selling-plan-only variants are shown but not available to buy', () => {
  const p = product({ requires_selling_plan: true });
  assert.ok(optionsFromProduct({ product_url: URL_ }, p).choices.every((c) => c.available === false));
});

test('a store that says nothing about the product (401, 403, 408, 429, 5xx) is an outage, not a refusal', async () => {
  for (const status of [401, 403, 408, 429, 500, 502, 503, 504]) {
    const read = shopifyOptions({ hosts: HOSTS, beforeRead: async () => true, fetchStore: async () => reply('<html>wall</html>', { status, type: 'text/html' }) });
    await assert.rejects(read({ product_url: URL_ }), (err) => {
      assert.ok(err instanceof StoreUnavailable && !(err instanceof SelectionUnavailable), String(err));
      assert.equal(err.status, status);
      return true;
    });
  }
  // the store's own answers about the page stay refusals
  for (const status of [400, 404, 410]) {
    const read = shopifyOptions({ hosts: HOSTS, beforeRead: async () => true, fetchStore: async () => reply(product(), { status }) });
    await refused(read({ product_url: URL_ }));
  }
  // a redirect is refused whatever its status
  const read = shopifyOptions({ hosts: HOSTS, beforeRead: async () => true, fetchStore: async () => reply(product(), { status: 403, redirected: true }) });
  await refused(read({ product_url: URL_ }));
});

test('the store read declares the PivotaAgent User-Agent (a read with none is walled by Cloudflare stores)', async () => {
  const sent = [];
  const read = shopifyOptions({
    hosts: HOSTS, beforeRead: async () => true,
    fetchStore: async (url, init) => (sent.push([url, init.headers]), reply(product())),
  });
  await read({ product_url: URL_ });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1]['user-agent'], 'Mozilla/5.0 (compatible; PivotaAgent/1.0; +https://pivota.cc)');
  assert.equal(require('../src/services/checkoutMeasure').DECLARED_USER_AGENT, sent[0][1]['user-agent']);
});
