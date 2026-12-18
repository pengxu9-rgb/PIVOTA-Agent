'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRunner } = require('../src/guestBrowser/runner');
const { createBrowserServer } = require('../src/guestBrowser/server');
const { hash, PARTNER, PORTABLE } = require('../src/guestBrowser/storefront');
const host = 'store.example.org';
const path = '/shop/serum';
const variant = '123';
const key = 'pvt-ap_0123456789abcdef01234567-checkout';
const base = { host, path, variant, pins: ['93.184.215.14'], strategy: PARTNER };
// Every storefront response below is a local fixture served through the interception handler.
// Chromium's only other route out is this process's CONNECT proxy, and its resolver refuses
// every name here, even after a partner adopts the page: these tests never reach a network.
const noNetwork = async () => { throw new Error('guest browser tests resolve no names'); };
const keyFor = i => 'pvt-ap_0123456789abcdef0123456' + i + '-checkout';
const fixture = ({ portable = false, wrong = false, sku = variant, variantSent = sku, login = false, prewrite = false,
  productPath = path, graph = false, duplicate = false, cartId = sku, conflictingId = false,
  htmlForm = false, leaseMs = 30000 } = {}) => {
  const records = [];
  const checkout = portable ? '/checkout/portable_key_123' : '/checkout';
  async function fetchResource(req, input, headers) {
    const target = new URL(req.url()).pathname;
    records.push([req.method(), target]);
    const reply = (body, more = {}, status = 200) => ({ body: Buffer.from(body), status,
      headers: { 'content-type': 'text/html', date: new Date().toUTCString(), ...more } });
    if (target === productPath) {
      const doc = { '@context': 'https://schema.org', '@type': 'Product', name: 'Serum', brand: { name: 'A' }, sku,
        offers: { '@type': 'Offer', price: '14.50', priceCurrency: 'USD', availability: 'https://schema.org/InStock' } };
      const metadata = graph ? [{ '@context': doc['@context'], '@graph': [
        { '@type': 'Product', name: doc.name, brand: 'A', offers: { '@id': '#offer' } },
        { ...doc.offers, sku, '@id': '#offer' }, ...(duplicate ? [doc] : []),
      ] }] : doc;
      return reply(`<link rel="canonical" href="https://${host}${productPath}"><body><div id="app"></div><script>
      const product=document.createElement('script'); product.type='application/ld+json';
      product.textContent=JSON.stringify(${JSON.stringify(metadata)}); document.head.appendChild(product);
      document.querySelector('#app').innerHTML='${htmlForm
        ? `<form method="post" action="/cart/add"><input type="hidden" name="id" value="${sku}"><button>Add to cart</button></form>`
        : '<button>Add to cart</button>'}';
      ${prewrite ? "fetch('/cart/add',{method:'POST'});" : ''}
      ${htmlForm ? '' : `document.querySelector('button').onclick=async()=>{
        await fetch('/api/cart/add',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({variantId:'${variantSent}',quantity:1})});
        location.href='${checkout}';
      };`}
      </script></body>`);
    }
    if (['/cart/add', '/api/cart/add'].includes(target)) {
      assert.equal(req.method(), 'POST');
      const cookie = { 'set-cookie': ['cart=session-private; HttpOnly; Secure; Path=/'] };
      return htmlForm ? reply('', { ...cookie, location: checkout }, 303) : reply('{}', cookie);
    }
    assert.equal(target, checkout);
    if (!portable) assert.equal(headers.cookie, 'cart=session-private');
    else if (records.filter(([, p]) => p === checkout).length === 2) assert.equal(headers.cookie, undefined);
    if (graph) {
      const cart = { items: [{ variant_id: cartId, quantity: 1, final_price: 1450 }], item_count: 1,
        currency: 'USD', items_subtotal_price: 1450 };
      const data = JSON.stringify(cart);
      const evidence = conflictingId ? data.replace('"variant_id":', '"variant_id":"other","variant_id":') : data;
      return reply(`<body><script type="application/json" id="cart-data">${evidence}</script></body>`);
    }
    return reply(`<body>${login ? '<input type="password">' : ''}<div data-cart-line data-variant-id="${wrong ? 999 : sku}"
      data-unit-minor="1450" data-currency="USD" data-quantity="1">Serum</div></body>`);
  }
  const makeRunner = (more = {}) => createRunner({ partner: !portable, fetchResource, leaseMs, lookup: noNetwork,
    executablePath: process.env.TEST_CHROMIUM, ...more });
  const runner = makeRunner();
  const input = { ...base, variant: sku, path: productPath, strategy: portable ? PORTABLE : PARTNER };
  const openWith = (r, proof, k = key) => r.run('open', { ...input, unit: proof.unit, binding: hash(k),
    store: input.strategy + '.' + hash(JSON.stringify([input.strategy, host, productPath, sku, sku, proof.name, proof.brand, proof.control])) });
  const open = (proof, k) => openWith(runner, proof, k);
  return { runner, records, inspect: () => runner.run('inspect', input), open, openWith, makeRunner };
};

// Every browser test has a deadline, so a session that leaks fails its test instead of hanging the file.
const BROWSER_TEST_TIMEOUT_MS = 60000;
const browserTest = process.env.TEST_CHROMIUM || process.env.GUEST_BROWSER_TESTS === '1'
  ? (name, fn) => test(name, { timeout: BROWSER_TEST_TIMEOUT_MS }, fn) : test.skip;
// A leaked browser keeps this process alive after the last test. Once every test has reported,
// exit with the run's own status rather than wait for it; a clean run has already exited.
test.after(() => { setTimeout(() => process.exit(), 3000).unref(); });
for (const htmlForm of [false, true]) browserTest('real Chromium maintains the HttpOnly cart and one-time adoption ' + htmlForm, async () => {
  const f = fixture({ htmlForm });
  const proof = await f.inspect();
  assert.equal(proof.unit, 1450);
  assert.deepEqual(f.records, [['GET', path]]);
  const session = await f.open(proof);
  assert.equal(session.url, 'https://' + host + '/checkout');
  assert.doesNotMatch(JSON.stringify({ proof, session }), /session-private/);
  await assert.rejects(f.open(proof));
  await assert.rejects(f.runner.takeSession('other', session.url, async () => {}));
  const adopted = await f.runner.takeSession(key, session.url, async page => assert.equal(page.url(), session.url));
  try {
    assert.equal(adopted.guestCartReceipt, session.receipt);
    assert.equal((await adopted.page.context().cookies())[0].httpOnly, true);
    await assert.rejects(f.runner.takeSession(key, session.url, async () => {}));
    assert.equal(f.records.filter(([m]) => m === 'POST').length, 1);
  } finally { await adopted.close(); }
});
browserTest('portable checkout is checked twice in separate browser contexts', async () => {
  const f = fixture({ portable: true });
  assert.deepEqual(await f.open(await f.inspect()), { url: 'https://' + host + '/checkout/portable_key_123' });
  assert.equal(f.records.filter(([, p]) => p.startsWith('/checkout')).length, 2);
});
browserTest('rendered SKU, UUID and leading zeros survive inspect, one add and portable recheck', async () => {
  const productPath = '/product-page/serum';
  for (const sku of ['PRT-12043', '000135', '188ad7e4-2424-f0d0-9e49-dbe57a2c786c']) {
    const f = fixture({ portable: true, productPath, sku, graph: true });
    const proof = await f.inspect();
    assert.equal(proof.variant, sku);
    assert.deepEqual(f.records, [['GET', productPath]]);
    await f.open(proof);
    assert.equal(f.records.filter(([m]) => m === 'POST').length, 1);
    assert.equal(f.records.filter(([, p]) => p.startsWith('/checkout')).length, 2);
  }
  const ambiguous = fixture({ portable: true, productPath, graph: true, duplicate: true });
  await assert.rejects(ambiguous.inspect());
  assert.deepEqual(ambiguous.records, [['GET', productPath]]);
  for (const [sku, cartId, conflictingId] of [['000135', 135], ['null', null], ['true', true], ['Case', 'Case', true]]) {
    const drift = fixture({ portable: true, productPath, sku, graph: true, cartId, conflictingId });
    const proof = await drift.inspect();
    await assert.rejects(drift.open(proof));
    assert.equal(drift.records.filter(([m]) => m === 'POST').length, 1);
  }
});
browserTest('unsafe JS, cart drift, login and wrong item fail closed', async () => {
  const early = fixture({ prewrite: true });
  await assert.rejects(early.inspect());
  assert.deepEqual(early.records, [['GET', path]]);
  for (const options of [{ variantSent: '124' }, { wrong: true }, { login: true }]) {
    const f = fixture(options);
    const proof = await f.inspect();
    await assert.rejects(f.open(proof));
    assert.equal(f.records.filter(([m]) => m === 'POST').length, options.variantSent ? 0 : 1);
  }
});
test('standalone service rejects partner mode, local addresses, control paths and caller fields', async () => {
  const r = createRunner();
  await assert.rejects(r.run('inspect', base));
  for (const patch of [{ pins: ['127.0.0.1'] }, { path: '/shop/cart/add' }, { path: '/checkout' }, { variant: '12.5' }]) {
    await assert.rejects(r.run('inspect', { ...base, strategy: PORTABLE, ...patch }));
  }
});
test('private RPC separates inspect and open credentials, rejects stale, replayed and extra fields', async t => {
  const inspect = 'a'.repeat(48), open = 'b'.repeat(48);
  const calls = [];
  const server = createBrowserServer({ run: async action => { calls.push(action); return { unit: 1450 }; } },
    { AGENPAZ_BROWSER_INSPECT_KEY: inspect, AGENPAZ_BROWSER_OPEN_KEY: open });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/';
  const payload = { ...base, nonce: 'd'.repeat(32), at: Math.floor(Date.now() / 1000) };
  async function send(action, token, item) {
    const body = JSON.stringify(item);
    return (await fetch(url + action, { method: 'POST', body, headers: { 'Content-Type': 'application/json',
      'X-Cart-Signature': crypto.createHmac('sha256', token).update(action + '\n' + body).digest('hex') } })).status;
  }
  assert.equal(await send('inspect', inspect, { ...payload, at: 1 }), 403);
  assert.equal(await send('inspect', inspect, { ...payload, cookies: [] }), 403);
  assert.equal(await send('inspect', inspect, payload), 200);
  assert.equal(await send('inspect', inspect, payload), 403);
  const item = { ...payload, nonce: '0'.repeat(32), unit: 1450, store: '', binding: hash(key) };
  assert.equal(await send('open', inspect, item), 403);
  assert.equal(await send('open', open, item), 200);
  assert.deepEqual(calls, ['inspect', 'open']);
});

browserTest('expiry, misbinding and price changes never transfer a guest session, and each frees its held slot', async () => {
  const idle = { active: 0, held: 0, maxActive: 4, maxHeld: 4 };
  const expired = fixture({ leaseMs: 50 });
  const proof = await expired.inspect();
  const result = await expired.open(proof);
  // The lease ends by itself: its browser closes and the held slot is released, unclaimed.
  await settled(expired.runner, idle);
  await assert.rejects(expired.runner.takeSession(key, result.url, async () => {}));
  const mismatch = fixture();
  const pending = await mismatch.open(proof);
  await settled(mismatch.runner, { ...idle, held: 1 });
  // A refused adoption closes the booking at once and releases its held slot.
  await assert.rejects(mismatch.runner.takeSession(key, 'https://other.example/checkout', async () => {}), /guest_session_refused/);
  await settled(mismatch.runner, idle);
  await assert.rejects(mismatch.runner.takeSession(key, pending.url, async () => {}));
  // So does an adoption refused by the partner's own policy step.
  const policy = fixture();
  const booked = await policy.open(proof);
  await assert.rejects(policy.runner.takeSession(key, booked.url, async () => { throw new Error('policy refused'); }), /guest_session_refused/);
  await settled(policy.runner, idle);
  const drift = fixture();
  await assert.rejects(drift.open({ ...proof, unit: 1449 }));
  assert.equal(drift.records.filter(([method]) => method === 'POST').length, 0);
  await settled(drift.runner, idle);
});

test('control digest matches Python UTF-8 product binding', () => {
  assert.equal(hash(JSON.stringify([PARTNER, host, path, variant, variant, 'Sérum', 'A', 'f'.repeat(64)])),
    '39d44043ccb59a39336a92ee7f8a69977ed92b404dc0d0cb764a59208ed1c187');
});

// The backend's receipt shape (pivota-backend browser_cart.open_cart).
const RECEIPT_RE = /^gc(?:-[a-f0-9]{8}){4}$/;
// The backend's confirmation check (a2a_rail: hmac.compare_digest of the partner's
// guestCartReceipt with the receipt ITS open call returned), as a constant-time compare.
const backendAccepts = (confirmed, issued) => confirmed.length === issued.length
  && crypto.timingSafeEqual(Buffer.from(confirmed), Buffer.from(issued));
// A finished run keeps its slot until its browser has closed (teardown is asynchronous, and slow
// on a loaded machine). A slot that never frees fails here, well inside the test's deadline.
async function settled(runner, want) {
  for (let i = 0; i < 800 && JSON.stringify(runner.capacity()) !== JSON.stringify(want); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(runner.capacity(), want);
}

browserTest('a replayed open on a second, fresh instance cannot yield the session the backend bound', async () => {
  const f = fixture();
  const proof = await f.inspect();
  const first = await f.open(proof);
  await assert.rejects(f.open(proof)); // same process: refused before any browser
  // A second instance has no memory of the first: the replay renders and books again. What
  // keeps it harmless is not this process: its receipt is fresh and unpredictable, so the
  // partner session it produces never matches the receipt the backend holds.
  const other = f.makeRunner();
  const replay = await f.openWith(other, proof);
  assert.equal(replay.url, first.url);
  assert.match(first.receipt, RECEIPT_RE);
  assert.match(replay.receipt, RECEIPT_RE);
  assert.notEqual(replay.receipt, first.receipt);
  const stolen = await other.takeSession(key, replay.url, async () => {});
  const genuine = await f.runner.takeSession(key, first.url, async () => {});
  try {
    assert.equal(backendAccepts(stolen.guestCartReceipt, first.receipt), false);
    assert.equal(backendAccepts(genuine.guestCartReceipt, first.receipt), true);
  } finally {
    await stolen.close();
    await genuine.close();
  }
  await settled(other, { active: 0, held: 0, maxActive: 4, maxHeld: 4 });
});

browserTest('four held partner sessions do not block an inspect; a fifth booking is refused before any write', async () => {
  const f = fixture();
  const proof = await f.inspect();
  const sessions = [];
  for (let i = 0; i < 4; i++) sessions.push(await f.open(proof, keyFor(i)));
  await settled(f.runner, { active: 0, held: 4, maxActive: 4, maxHeld: 4 });
  const posts = () => f.records.filter(([m]) => m === 'POST').length;
  assert.equal(posts(), 4);
  assert.equal((await f.inspect()).unit, 1450);
  await assert.rejects(f.open(proof, keyFor(4)), /guest_browser_refused/);
  assert.equal(posts(), 4);
  const adopted = [];
  try {
    for (let i = 0; i < 4; i++) adopted.push(await f.runner.takeSession(keyFor(i), sessions[i].url, async () => {}));
    // Adopted checkouts keep their held slot (up to 15 minutes) and still leave inspection free.
    await settled(f.runner, { active: 0, held: 4, maxActive: 4, maxHeld: 4 });
    assert.equal((await f.inspect()).unit, 1450);
  } finally {
    for (const s of adopted) await s.close();
  }
  await settled(f.runner, { active: 0, held: 0, maxActive: 4, maxHeld: 4 });
});

browserTest('the readiness probe launches a sandboxed Chromium and reuses a fresh success', async () => {
  const { chromium } = require('playwright');
  const launches = [];
  const spy = { launch: options => { launches.push(options); return chromium.launch(options); } };
  const runner = createRunner({ chromium: spy, lookup: noNetwork, executablePath: process.env.TEST_CHROMIUM });
  assert.equal(await runner.health(), true);
  assert.equal(await runner.health(), true);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].chromiumSandbox, true);
  assert.equal(launches[0].proxy.bypass, '<-loopback>');
});
