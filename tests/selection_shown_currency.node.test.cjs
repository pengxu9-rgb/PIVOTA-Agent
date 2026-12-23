'use strict';

// src/selection/shownCurrency.js: a storefront price is shown before the backend's quote only when the store itself
// says it is in US dollars (its answer's own cookie, else its classic product JSON). No network: every fetch is a stub.

const test = require('node:test');
const assert = require('node:assert/strict');

const { shopifyOptions } = require('../src/selection/productOptions');
const { cookieCurrency, createCurrencyMemo, MEMO_MS } = require('../src/selection/shownCurrency');
const { toFetchResponse } = require('../src/services/ucpBuyerAgentClient');

const PDP = 'https://shop.example/products/glow-serum';
const EXPIRES = 'expires=Thu, 23 Dec 2027 08:00:00 GMT';
const product = (over = {}) => ({
  id: 7001, handle: 'glow-serum', title: 'Glow Serum', options: [{ name: 'Size', position: 1, values: ['30 ml', '50 ml'] }],
  variants: [{ id: 101, title: '30 ml', options: ['30 ml'], available: true, price: 2800 },
    { id: 102, title: '50 ml', options: ['50 ml'], available: true, price: 4250 }],
  ...over,
});
const classic = (over = {}, variants) => ({ product: { id: 7001, handle: 'glow-serum',
  variants: variants || [{ id: 101, price: '28.00', price_currency: 'USD' }, { id: 102, price: '42.50', price_currency: 'USD' }], ...over } });
// The transport's own response, so the cookie header has the shape production sees.
const answer = (body, { cookies, status = 200 } = {}) => toFetchResponse(status,
  { 'content-type': 'application/json', ...(cookies ? { 'set-cookie': cookies } : {}) }, Buffer.from(JSON.stringify(body)));

function reader({ cookies, json, admit = () => true, memo = createCurrencyMemo(), body = product(), askCurrency } = {}) {
  const asked = [];
  const read = shopifyOptions({
    hosts: ['shop.example'], beforeRead: async () => admit(asked.length), currencies: memo || undefined, askCurrency,
    fetchStore: async (url, init) => {
      asked.push([url, init]);
      if (url === PDP + '.js') return answer(body, { cookies });
      const out = typeof json === 'function' ? json() : json;
      if (out instanceof Error) throw out;
      return out || answer({}, { status: 404 });
    },
  });
  return { asked, paths: () => asked.map(([url]) => url.slice(PDP.length)), read: () => read({ product_url: PDP }) };
}

test('the answer\'s own cookie names the currency, however the transport joins the cookies; no second read', async () => {
  for (const cookies of [['cart_currency=USD; path=/; SameSite=Lax'],
    [`localization=US; path=/; ${EXPIRES}`, `cart_currency=USD; path=/; ${EXPIRES}`, '_shopify_essential=:AZ, x:; path=/']]) {
    const r = reader({ cookies });
    assert.equal((await r.read()).currency, 'USD', cookies.length);
    assert.equal(r.asked.length, 1);
  }
});

test('another currency, two currencies or a malformed one: not known, and the store is not asked again', async () => {
  for (const cookies of [['cart_currency=CAD; path=/'], ['cart_currency=USD; path=/', 'cart_currency=CAD; path=/'], ['cart_currency=usd; path=/'], ['cart_currency=; path=/']]) {
    const r = reader({ cookies, json: answer(classic()) });
    const out = await r.read();
    assert.equal(out.currency, null, cookies.join());
    assert.equal(out.choices.length, 2, 'the options still open');
    assert.equal(r.asked.length, 1);
  }
  assert.deepEqual(cookieCurrency(new Headers({ 'set-cookie': 'xcart_currency=USD; path=/' })), { absent: true });
});

test('no cookie: the classic product JSON names it, for the same product with the same prices, asked once', async () => {
  let t = 1000;
  const memo = createCurrencyMemo({ now: () => t });
  const r = reader({ memo, json: () => answer(classic()) });
  assert.equal((await r.read()).currency, 'USD');
  assert.equal((await r.read()).currency, 'USD');
  assert.deepEqual(r.asked.map(([url]) => url.slice(PDP.length)), ['.js', '.json', '.js'], 'remembered for the next view');
  const [, init] = r.asked[1];
  assert.deepEqual([init.redirect, init.method, Object.keys(init.headers).some((h) => /cookie/i.test(h))], ['error', 'GET', false]);
  t += MEMO_MS;
  await r.read();
  assert.equal(r.asked.length, 5, 'asked again once it is old');
});

test('a classic JSON that is not this product, not USD, or not these prices proves nothing', async () => {
  const usd = (price, id = 101) => ({ id, price, price_currency: 'USD' });
  const bad = {
    'another product': classic({ id: 7002 }),
    'another handle': classic({ handle: 'other' }),
    'another currency': classic({}, [{ id: 101, price: '28.00', price_currency: 'CAD' }, { id: 102, price: '42.50', price_currency: 'CAD' }]),
    'one variant in another currency': classic({}, [usd('28.00'), { id: 102, price: '42.50', price_currency: 'CAD' }]),
    'no currency': classic({}, [{ id: 101, price: '28.00' }, { id: 102, price: '42.50' }]),
    'a price that differs': classic({}, [usd('28.00'), usd('42.51', 102)]),
    'a missing variant': classic({}, [usd('28.00')]),
    'a repeated variant': classic({}, [usd('28.00'), usd('42.50', 102), usd('42.50', 102)]),
    'a price that is not one': classic({}, [usd('28.001'), usd('42.50', 102)]),
    'nothing': {},
  };
  for (const [name, body] of Object.entries(bad)) {
    const out = await reader({ json: answer(body) }).read();
    assert.equal(out.currency, null, name);
    assert.equal(out.choices.length, 2, name);
  }
});

test('the second read is display only: a failure, a wall, the host\'s limit or no memo never costs the buyer the options', async () => {
  for (const json of [new Error('reset'), answer({}, { status: 403 }), answer(classic(), { status: 500 })]) {
    const out = await reader({ json }).read();
    assert.deepEqual([out.currency, out.choices.length], [null, 2]);
  }
  const limited = reader({ json: answer(classic()), admit: (n) => n === 0 });
  assert.deepEqual([(await limited.read()).currency, limited.asked.length], [null, 1], 'the store\'s own limit is kept');
  const plain = reader({ json: answer(classic()), memo: null });
  assert.deepEqual([(await plain.read()).currency, plain.asked.length], [null, 1], 'the create-time check asks once, as before');
});

test('what is remembered speaks only for the same prices: other numbers are asked about again', async () => {
  const memo = createCurrencyMemo();
  assert.equal((await reader({ memo, json: answer(classic()) }).read()).currency, 'USD');
  // The next answer comes in another market's numbers, still without naming a currency.
  const other = product();
  other.variants[1].price = 5750;
  const cad = [{ id: 101, price: '28.00', price_currency: 'CAD' }, { id: 102, price: '57.50', price_currency: 'CAD' }];
  const next = reader({ memo, body: other, json: answer(classic({}, cad)) });
  assert.deepEqual([(await next.read()).currency, next.paths()], [null, ['.js', '.json']], 'never called dollars from memory');
  // A price that changed in the store, still in dollars: asked again, and shown.
  const usd = [{ id: 101, price: '28.00', price_currency: 'USD' }, { id: 102, price: '57.50', price_currency: 'USD' }];
  const changed = reader({ memo: createCurrencyMemo(), body: other, json: answer(classic({}, usd)) });
  assert.equal((await changed.read()).currency, 'USD');
});

test('the read right before a check or an approval never asks twice: the answer itself, or what is remembered', async () => {
  let t = 1000;
  const memo = createCurrencyMemo({ now: () => t });
  const unknown = reader({ memo, askCurrency: false, json: answer(classic()) });
  assert.deepEqual([(await unknown.read()).currency, unknown.paths()], [null, ['.js']]);
  const cookie = reader({ memo, askCurrency: false, cookies: ['cart_currency=USD; path=/'] });
  assert.deepEqual([(await cookie.read()).currency, cookie.paths()], ['USD', ['.js']]);
  await reader({ memo, json: answer(classic()) }).read();
  t += 10 * MEMO_MS;
  const later = reader({ memo, askCurrency: false, json: answer(classic()) });
  assert.deepEqual([(await later.read()).currency, later.paths()], ['USD', ['.js']], 'the same prices: the price stays on the page');
  const other = product();
  other.variants[0].price = 3900;
  const moved = reader({ memo, askCurrency: false, body: other, json: answer(classic()) });
  assert.deepEqual([(await moved.read()).currency, moved.paths()], [null, ['.js']]);
});
