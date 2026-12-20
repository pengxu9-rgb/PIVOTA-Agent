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
  htmlForm = false, banners = false, leaseMs = 30000 } = {}) => {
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
      ${banners ? `document.body.insertAdjacentHTML('beforeend',
        '<aside class="announcement">Free Shipping On $59+</aside><aside class="announcement">Buy 4, Get 10% Off</aside>'
        + '<div data-promotion>Use code PRIVATE15</div><div class="promo-banner" hidden>26% off</div>');` : ''}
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
// Start with the sandboxed readiness check, as on a cold service. This lets
// Chromium initialize under its readiness budget before the 1.8s request limit.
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
browserTest('JS-only offers require opt-in inspect and expose no page text or additional requests', async () => {
  const f = fixture({ portable: true, banners: true });
  const plain = await f.inspect();
  assert.equal(Object.hasOwn(plain, 'promotion_hints'), false);
  const proof = await f.runner.run('inspect', { ...base, strategy: PORTABLE, promotion_hints: true });
  assert.deepEqual(proof.promotion_hints, [
    { kind: 'free_shipping', threshold_minor: 5900, boundary: 'inclusive' },
    { kind: 'quantity', minimum_quantity: 4, percent_bps: 1000 },
  ]);
  assert.equal(proof.control, plain.control);
  assert.doesNotMatch(JSON.stringify(proof), /PRIVATE15|shipping on/i);
  assert.deepEqual(f.records, [['GET', path], ['GET', path]]);
});
function readOnlyShell({ extra = '', change = doc => doc, script = '' } = {}) {
  const input = { path, host, strategy: PORTABLE, pins: base.pins };
  const records = [];
  const doc = change({ '@context': 'https://schema.org', '@type': 'Product', '@id': '#product',
    sku: '000716', name: 'Serum', brand: 'Sample', offers: { '@type': 'Offer', sku: '000716',
      availability: 'InStock', priceCurrency: 'USD', price: '14.50' } });
  const body = '<link rel="canonical" href="' + path + '"><button>Add to cart</button>' + extra
    + '<script>setTimeout(() => {const data = document.createElement("script");'
    + 'data.type="application/ld+json"; data.textContent=JSON.stringify(' + JSON.stringify(doc) + ');'
    + 'document.head.appendChild(data);' + script + '}, 120);</script>';
  const fetchResource = async req => {
    records.push([req.method(), new URL(req.url()).pathname]);
    return { status: 200, body: Buffer.from(body), headers: { 'content-type': 'text/html', date: new Date().toUTCString() } };
  };
  const runner = createRunner({ lookup: noNetwork, fetchResource, executablePath: process.env.TEST_CHROMIUM,
    env: { AGENPAZ_BROWSER_READ_ONLY: '1' } });
  return { runner, records, input, inspect: () => runner.run('inspect', {
    ...input, variant: '000716', promotion_hints: true,
  }) };
}

browserTest('isolated discovery waits for the hydrated product, preserving exact identity and closed proof', async () => {
  const f = readOnlyShell({ extra: '<meta property="og:url" content="https://' + host + path + '">' });
  assert.deepEqual(await f.runner.run('discover', f.input), { variant: '000716' });
  const proof = await f.inspect();
  assert.deepEqual(Object.keys(proof).sort(), ['brand', 'control', 'currency', 'name', 'observed', 'quantity', 'unit', 'variant']);
  assert.equal(proof.variant, '000716');
  assert.equal(proof.unit, 1450);
  assert.equal(proof.quantity, 1);
  await assert.rejects(f.runner.run('open', { ...f.input, variant: '000716', binding: hash(key), unit: 1450,
    store: PORTABLE + '.' + 'a'.repeat(64) }), /guest_browser_refused/);
  assert.deepEqual(f.records, [['GET', path], ['GET', path]]);
});

browserTest('isolated hydration never retries conflicting evidence or sends an early write', async () => {
  const meta = (key, value) => 'const meta = document.createElement("meta");meta.setAttribute("property","' + key
    + '"); meta.content="' + value + '";document.head.appendChild(meta);';
  for (const opts of [
    { extra: '<link rel="canonical" href="/other">' },
    { extra: '<meta property="product:price:amount" content="1.25">' },
    { change: p => ({ ...p, '@id': 'https://other.example.org/shop/serum#product' }) },
    { change: p => ({ ...p, offers: { ...p.offers, sku: '716' } }) },
    { script: 'history.replaceState({}, "", "/other");' },
    { script: 'fetch("/cart/add", { method: "POST" });' },
    { script: meta('product:price:currency', 'CAD') },
    { script: meta('product:sale_price:amount', '12.50') },
    { script: meta('product:availability', 'OutOfStock') },
  ]) {
    const f = readOnlyShell(opts);
    await assert.rejects(f.inspect(), /guest_browser_refused/);
    assert.deepEqual(f.records, [['GET', path]]);
  }
});

browserTest('optional rendered offers require a complete visible banner outside navigation, item cards and markdowns', async () => {
  const f = readOnlyShell({ extra: [
    '<aside class="announcement">Free Shipping On <strong>$59+</strong></aside>',
    '<aside class="announcement">Buy 4, Get 10% Off</aside>',
    '<nav><div data-promotion>12% off</div></nav>',
    '<div class="product-price"><div data-promotion>13% off</div></div>',
    '<div class="announcement"><div data-promotion>14% off</div> for subscribers</div>',
    '<div class="announcement" style="opacity:0">15% off</div>',
    '<div class="announcement">16% off<span style="display:none"> for members only</span></div>',
    '<aside data-variant-id="other"><div data-promotion>17% off</div></aside>',
    '<s><div data-promotion>18% off</div></s>',
    '<div class="announcement" style="text-decoration:line-through">19% off</div>',
    '<div class="announcement" data-expires="2001-01-01">20% off</div>',
    '<div class="announcement"><span style="opacity:0">21% off</span></div>',
    '<div class="announcement">22% off</div><small>New customers only</small>',
    '<div class="announcement" aria-describedby="terms">Buy one get one free</div>',
    '<div id="terms">Members only</div>',
  ].join('') });
  assert.deepEqual((await f.inspect()).promotion_hints, [
    { kind: 'free_shipping', threshold_minor: 5900, boundary: 'inclusive' },
    { kind: 'quantity', minimum_quantity: 4, percent_bps: 1000 },
  ]);
  assert.deepEqual(f.records, [['GET', path]]);
});

browserTest('rendered SKU, UUID and leading zeros survive inspect, one add and portable recheck', async () => {
  const productPath = '/product-page/serum';
  for (const sku of ['SKU-10112', '000716', 'aaaaaaaa-bbbb-4ccc-8ddd-000000000022']) {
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
  for (const [sku, cartId, conflictingId] of [['000716', 135], ['null', null], ['true', true], ['Case', 'Case', true]]) {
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

// Synthetic forms run against intercepted responses only, including checkout replay.
const controls = require('../src/guestBrowser/controls');
const sfPath = '/on/demandware.store/Sites-Example-Site/en_US/Cart-AddProduct';
const magPath = '/checkout/cart/add/product/77/';
test('strict Magento and Demandware form boundaries', () => {
  const check = (binding, data) => controls.checkBoundPost(binding, [...new URLSearchParams(data)]);
  const grouped = { kind: 'magento', id: '77', path: magPath, child: '459' };
  const single = { kind: 'sfcc', path: sfPath, id: '000716' };
  const good = 'product=77&form_key=abc12345&super_group[459]=1&super_group[460]=0';
  check(grouped, good);
  check(single, 'pid=000716&quantity=1&options=[]');
  for (const bad of [good + '&qty=1', good + '&product=77', good.replace('459', '457'),
    good.replace('460]=0', '460]=1'), good + '&checkout=1', good.replace('77', '79')]) {
    assert.throws(() => check(grouped, bad));
  }
  for (const bad of ['pid=135&quantity=1', 'pid=000716&quantity=2', 'pid=000716&quantity=1&options=[1]']) {
    assert.throws(() => check(single, bad));
  }
  assert.throws(() => controls.magentoPath('https://other.org' + magPath, base, '77'));
  assert.throws(() => controls.magentoPath('/checkout/cart/add/uenc/AAAA/product/77/', base, '77'));
  assert.throws(() => controls.magentoPath(magPath, base, '78'));
});

function scoped(kind, { wrong = false, changedRoute = false, stale = false, single = false, change = s => s } = {}) {
  const sku = '000716';
  const path = { wix: '/product-page/tray', square: '/shop/p/tray' }[kind] || '/item/tray.html';
  const input = { ...base, path, variant: sku, strategy: PORTABLE };
  const records = [];
  const cart = '/checkout/portable_key_123';
  const action = { magento: magPath, sfcc: sfPath }[kind] || '/api/cart/add';
  const doc = { '@context': 'https://schema.org', '@type': 'Product', name: 'Tray', brand: 'Tools', sku,
    offers: { '@type': 'Offer', price: '4.25', priceCurrency: 'USD', availability: 'InStock' } };
  const submit = '<button>Add to cart</button>';
  const item = { id: 'main', title: 'Tray', fullUrl: path, soldOut: false, onSale: false,
    variants: [{ id: 'a', sku: '000134', price: { value: '3.00', currency: 'USD' } },
      { id: 'b', sku, price: { value: '4.25', currency: 'USD' }, qtyInStock: 3, soldOut: false }] };
  if (kind === 'square' && single) {
    delete doc.sku;
    doc.offers.sku = sku;
    item.variants = [{ ...item.variants[1], id: '984ae120-d819-4f40-9189-4b47b47156e1',
      unlimited: true, qtyInStock: 0, attributes: { Size: 'Small' } }];
    item.firstInStockVariant = item.variants[0];
    item.price = item.variants[0].price;
    item.userDefinedVariantOptions = [];
  } else if (kind === 'square') doc.offers = { '@type': 'AggregateOffer', priceCurrency: 'USD',
    lowPrice: '3.00', highPrice: '4.25', availability: 'InStock', offerCount: 2 };
  const hidden = (name, value) => '<input type=hidden name="' + name + '" value="' + value + '">';
  let html = '<link rel="canonical" href="' + path + '">';
  if (kind !== 'magento') html += '<script type="application/ld+json">' + JSON.stringify(doc) + '</script>';
  const form = '<form method=post action="' + (changedRoute ? '/cart/add' : action) + '">';
  if (kind === 'magento') {
    html += '<meta property="product:brand" content="Tools"><meta property="product:price:currency" content="USD">'
      + form.replace('<form', '<form id="product_addtocart_form"') + hidden('product', '77') + hidden('form_key', 'abc12345')
      + '<table id="super-product-table"><tr><td><div class="product-sku">SKU: 000716</div>'
      + '<div class="product-item-name">Tray</div><span class="stock available">In stock</span>'
      + '<span id="product-price-459">$4.25</span><input name="super_group[459]" value="0"></td></tr></table>'
      + submit + '</form>';
  } else if (kind === 'sfcc') {
    html += '<div class="product-detail" data-pid="000716"><input type=hidden class="add-to-cart-url" value="' + action + '">'
      + form + (changedRoute ? hidden('id', sku) : hidden('pid', wrong ? '135' : sku))
      + hidden('quantity', '1') + submit + '</form></div>';
  } else if (kind === 'wix') {
    html += '<div data-hook="product-page"><div data-hook="sku">SKU: 000716</div>'
      + '<div data-hook="product-options-inputs"><fieldset data-hook="product-quantity-counter">'
      + '<button data-hook="counter-minus-button">-</button><input type="number" role="spinbutton" value="1">'
      + '<button data-hook="counter-plus-button">+</button></fieldset></div>' + form
      + hidden('sku', wrong ? '135' : sku) + hidden('quantity', '1') + '<button data-hook="add-to-cart">Add to cart</button></form></div>';
  } else {
    html += '<article data-item-id="main"><div class="product-detail" data-context=\'' + JSON.stringify({ product: item }) + '\'>'
      + (single ? '<input type="number" name="quantity-input" value="1">' : '')
      + form + hidden('variantId', wrong ? 'a' : item.variants.at(-1).id) + hidden('quantity', '1')
      + (single ? '<button class="sqs-add-to-cart-button">' : '<button data-variant-id="b">')
      + 'Add to cart</button></form></div></article>';
  }
  async function fetchResource(req) {
    const target = new URL(req.url()).pathname;
    records.push([req.method(), target]);
    const headers = { 'content-type': 'text/html', date: new Date().toUTCString() };
    if (target === path) return { status: 200, headers: stale ? { ...headers, age: '40' } : headers, body: Buffer.from(change(html)) };
    if (target === action) return { status: 303, headers: { ...headers, location: cart }, body: Buffer.alloc(0) };
    assert.equal(target, cart);
    return { status: 200, headers, body: Buffer.from('<div data-cart-line data-variant-id="000716" '
      + 'data-unit-minor="425" data-currency="USD" data-quantity="1">Tray</div>') };
  }
  const runner = createRunner({ partner: false, fetchResource, lookup: noNetwork, executablePath: process.env.TEST_CHROMIUM });
  const open = proof => runner.run('open', { ...input, unit: proof.unit, binding: hash(key),
    store: PORTABLE + '.' + hash(JSON.stringify([PORTABLE, host, path, sku, sku, proof.name, proof.brand, proof.control])) });
  return { inspect: () => runner.run('inspect', input), open, records, path, action };
}

for (const kind of ['magento', 'sfcc', 'square', 'wix']) {
  browserTest(kind + ' inspects read-only and binds one exact form submission to verified checkout', async () => {
    const f = scoped(kind);
    const proof = await f.inspect();
    assert.deepEqual(f.records, [['GET', f.path]]);
    assert.equal(proof.unit, 425);
    assert.equal(proof.variant, '000716');
    const opened = await f.open(proof);
    assert.equal(opened.url, 'https://' + host + '/checkout/portable_key_123');
    assert.deepEqual(f.records.filter(([method]) => method === 'POST'), [['POST', f.action]]);
  });
}

browserTest('scoped controls deny price drift, ID changes and generic route substitution before sending', async () => {
  for (const [kind, opts] of [['sfcc', { wrong: true }], ['sfcc', { changedRoute: true }], ['magento', {}]]) {
    const f = scoped(kind, opts);
    const proof = await f.inspect();
    await assert.rejects(f.open(kind === 'magento' ? { ...proof, unit: 424 } : proof));
    assert.ok(f.records.every(([method]) => method === 'GET'));
  }
  await assert.rejects(scoped('wix', { stale: true }).inspect());
});

browserTest('Wix and Squarespace require an observed exact cart form at inspection time', async () => {
  for (const kind of ['wix', 'square']) {
    // The sampled button-only DOM supplies no trustworthy request contract.
    for (const opts of [{ wrong: true }, { changedRoute: true },
      { single: true, change: s => s.replace(/<form[^>]*>.*?<button/, '<button type="button"').replace('</form>', '') },
      { change: s => s.replace('/api/cart/add', 'https://other.example.org/api/cart/add') },
      { change: s => s.replace('name="quantity" value="1"', 'name="quantity" value="2"') }]) {
      const f = scoped(kind, opts);
      await assert.rejects(f.inspect());
      assert.deepEqual(f.records, [['GET', f.path]]);
    }
  }
  for (const extra of ['<select><option>Blue</option></select>', '<input type="text" value="1">', '<button>Size</button>']) {
    const f = scoped('wix', { change: s => s.replace('</fieldset>', '</fieldset>' + extra) });
    await assert.rejects(f.inspect());
  }
});

browserTest('Squarespace singleton matches the exact article, price, SKU and bound UUID without selecting an option', async () => {
  const f = scoped('square', { single: true });
  const proof = await f.inspect();
  assert.deepEqual(f.records, [['GET', f.path]]);
  assert.equal(proof.variant, '000716');
  assert.equal(proof.unit, 425);
  await f.open(proof);
  assert.deepEqual(f.records.filter(([method]) => method === 'POST'), [['POST', f.action]]);
  for (const [old, value] of [['"sku":"000716"', '"sku":"135"'], ['"value":"4.25"', '"value":"4.26"'],
    ['"userDefinedVariantOptions":[]', '"userDefinedVariantOptions":[{"optionName":"Size"}]'],
    ['"soldOut":false', '"soldOut":true'], ['"onSale":false', '"onSale":false,"paymentMethodTypes":["klarna"]'],
    ['name="quantity-input" value="1"', 'name="quantity-input" value="2"']]) {
    await assert.rejects(scoped('square', { single: true, change: s => s.replace(old, value) }).inspect());
  }
});

function cartelFixture({ change = s => s, script = '' } = {}) {
  const path = '/product/tray';
  const input = { ...base, path, strategy: PORTABLE };
  const url = 'https://' + host + path;
  const records = [];
  const cart = '/checkout/portable_key_123';
  const doc = { '@context': 'https://schema.org', '@type': 'Product', name: 'Tray', brand: 'Garden', sku: '99', url,
    offers: [{ '@type': 'Offer', sku: variant, price: '1.25', priceCurrency: 'USD', availability: 'InStock', url,
      additionalProperty: [{ '@type': 'PropertyValue', propertyID: 'item_group_id', value: '99' }] }] };
  const src = '/assets/instant-checkout-' + 'a'.repeat(64) + '.js';
  const html = '<meta charset="utf-8"><link rel="canonical" href="' + url + '"><meta name="generator" content="Big Cartel">'
    + '<script type="application/ld+json">' + JSON.stringify(doc) + '</script>'
    + '<form method="post" action="/cart"><input type="hidden" name="utf8" value="✓">'
    + '<input type="hidden" name="cart[add][id]" value="123">'
    + '<input type="number" name="cart[add][quantity]" type="text" value="1">'
    + '<button type="submit" name="submit" data-selected-price="1.25"><span>$1.25 USD</span> Add to cart</button>'
    + '<script src="' + src + '"></script></form>';
  async function fetchResource(req) {
    const target = new URL(req.url()).pathname;
    records.push([req.method(), target]);
    const headers = { 'content-type': 'text/html', date: new Date().toUTCString() };
    if (target === path) return { status: 200, headers, body: Buffer.from(change(html)) };
    if (target === src) return { status: 200, headers: { ...headers, 'content-type': 'text/javascript' }, body: Buffer.from(script) };
    if (target === '/cart') {
      const fields = new URLSearchParams(req.postData());
      assert.equal(fields.get('cart[add][id]'), variant);
      assert.equal(fields.get('cart[add][quantity]'), '1');
      return { status: 303, headers: { ...headers, location: cart }, body: Buffer.alloc(0) };
    }
    assert.equal(target, cart);
    return { status: 200, headers, body: Buffer.from('<div data-cart-line data-variant-id="123" '
      + 'data-unit-minor="125" data-currency="USD" data-quantity="1">Tray</div>') };
  }
  const runner = createRunner({ partner: false, fetchResource, lookup: noNetwork, executablePath: process.env.TEST_CHROMIUM });
  const open = proof => runner.run('open', { ...input, unit: proof.unit, binding: hash(key),
    store: PORTABLE + '.' + hash(JSON.stringify([PORTABLE, host, path, variant, variant, proof.name, proof.brand, proof.control])) });
  return { inspect: () => runner.run('inspect', input), open, records };
}

browserTest('Big Cartel rendered option binds its parent and allows one exact add only on open', async () => {
  const f = cartelFixture();
  const proof = await f.inspect();
  assert.ok(f.records.every(([method]) => method === 'GET'));
  // Independent Python witness in tests/test_storefront_cartel_browser.py.
  assert.equal(proof.control, 'e3b117736019f62f3cc166b9572f16a2738e8dc1c4c1968d6f8f0415386b65cb');
  assert.equal(proof.unit, 125);
  assert.equal((await f.open(proof)).url, 'https://' + host + '/checkout/portable_key_123');
  assert.deepEqual(f.records.filter(([method]) => method === 'POST'), [['POST', '/cart']]);
});

browserTest('Big Cartel rendered option rejects conflicting evidence before inspection completes', async () => {
  for (const [old, value] of [['value="123"', 'value="321"'], ['"value":"99"', '"value":"98"'],
    ['value="1"', 'value="2"'], ['$1.25', '$1.26'], ['data-selected-price="1.25"', 'data-selected-price="1.27'],
    ['name="generator"', 'name="other"'], ['action="/cart"', 'action="/cart/add"'],
    ['</form>', '<input type=hidden name="checkout" value="1"></form>']]) {
    const f = cartelFixture({ change: s => s.replace(old, value) });
    await assert.rejects(f.inspect());
    assert.ok(f.records.every(([method]) => method === 'GET'));
  }
});

browserTest('Big Cartel rendered control refuses changed parent and post-inspection script mutations', async () => {
  const proof = await cartelFixture().inspect();
  for (const f of [cartelFixture({ change: s => s.replaceAll('"99"', '"98"') }),
    ...['this.form.action="/cart/add"', 'this.form.elements["cart[add][id]"].value="321"',
      'this.form.elements["cart[add][quantity]"].value="2"'].map(code => cartelFixture({
      script: 'document.querySelector("button").onclick=function(){' + code + '}'
    }))]) {
    await assert.rejects(f.open(proof));
    assert.ok(f.records.every(([method]) => method === 'GET'));
  }
});

test('discover binds the inspect credential to its own signed read action and returns only a SKU and nonce', async t => {
  const inspect = 'a'.repeat(48), open = 'b'.repeat(48);
  const actions = [];
  const server = createBrowserServer({ run: async action => {
    actions.push(action);
    return { variant: '000716', unit: 1450, private: 'secret' };
  } }, { AGENPAZ_BROWSER_INSPECT_KEY: inspect, AGENPAZ_BROWSER_OPEN_KEY: open });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/discover';
  const payload = { host, path, strategy: PORTABLE, pins: base.pins, nonce: 'a'.repeat(32), at: Math.floor(Date.now() / 1000) };
  const post = async (fields = {}, secret = inspect, action = 'discover') => {
    const body = JSON.stringify({ ...payload, ...fields });
    const signature = crypto.createHmac('sha256', secret).update(action + '\n' + body).digest('hex');
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cart-Signature': signature }, body });
  };
  for (const args of [[{}, open], [{}, inspect, 'inspect'], [{ variant: '123' }], [{ at: 1 }], [{ binding: hash(key) }]]) {
    assert.equal((await post(...args)).status, 403);
  }
  assert.deepEqual(await (await post()).json(), { variant: '000716', nonce: payload.nonce });
  assert.equal((await post()).status, 403);
  assert.deepEqual(actions, ['discover']);
});

browserTest('discover reads one hydrated SKU, never arms a cart, and requires a separate exact inspection', async () => {
  for (const [productPath, sku] of [['/products/serum', 'SKU-a'], ['/shop/serum', '000716']]) {
    const f = fixture({ portable: true, productPath, sku, graph: true });
    const input = { path: productPath, host, strategy: PORTABLE, pins: base.pins };
    await assert.rejects(f.runner.run('discover', { ...input, variant: sku }));
    await assert.rejects(f.runner.run('inspect', input));
    assert.deepEqual(await f.runner.run('discover', input), { variant: sku });
    assert.deepEqual(f.records, [['GET', productPath]]);
    assert.equal((await f.inspect()).unit, 1450);
    assert.deepEqual(f.records, [['GET', productPath], ['GET', productPath]]);
  }
  for (const options of [{ graph: true, duplicate: true }, { prewrite: true }]) {
    const f = fixture({ portable: true, ...options });
    await assert.rejects(f.runner.run('discover', { path, host, strategy: PORTABLE, pins: base.pins }));
    assert.deepEqual(f.records, [['GET', path]]);
  }
});

browserTest('discover fails closed for missing canonical, conflicting metadata, option pickers and product drift', async () => {
  for (const change of ['canonical', 'sku', 'options', 'drift', 'group']) {
    const records = [];
    const input = { path, host, strategy: PORTABLE, pins: base.pins };
    const fetchResource = async req => {
      records.push([req.method(), new URL(req.url()).pathname]);
      const doc = { '@context': 'https://schema.org', '@type': 'Product', name: 'Serum', brand: 'A', sku: '001',
        offers: { '@type': 'Offer', price: '14.50', priceCurrency: 'USD', availability: 'InStock',
          sku: change === 'sku' ? '1' : '001' } };
      if (change === 'group') doc.hasVariant = [];
      const body = (change === 'canonical' ? '' : '<link rel="canonical" href="' + path + '">')
        + '<script type="application/ld+json">' + JSON.stringify(doc) + '</script>'
        + (change === 'options' ? '<select hidden><option>Size</option></select>' : '')
        + (change === 'drift' ? '<script>history.replaceState({}, "", "/other")</script>' : '')
        + '<button>Add to cart</button>';
      return { status: 200, body: Buffer.from(body), headers: { 'content-type': 'text/html', date: new Date().toUTCString() } };
    };
    const runner = createRunner({ lookup: noNetwork, fetchResource, executablePath: process.env.TEST_CHROMIUM });
    await assert.rejects(runner.run('discover', input), /guest_browser_refused/, change);
    assert.deepEqual(records, [['GET', path]]);
  }
});
