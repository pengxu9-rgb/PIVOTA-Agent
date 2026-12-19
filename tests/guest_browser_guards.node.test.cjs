'use strict';
// Guest-browser egress and RPC guards without a browser: the real runner, server, interception
// handler and pinned fetch, driven with in-process fakes. Loopback only; nothing resolves a name.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRunner, guardedLookup, dial, inspectWithPromotions } = require('../src/guestBrowser/runner');
const { createBrowserServer } = require('../src/guestBrowser/server');
const { validate, controlledNetwork, fetchPinned, PORTABLE, PARTNER } = require('../src/guestBrowser/storefront');
const { isPrivateIpAddress } = require('../src/photoBackendClient');

const host = 'store.example.org';
const origin = 'https://' + host;
const input = { host, path: '/shop/serum', variant: '123', pins: ['93.184.215.14'], strategy: PORTABLE };
const KEYS = { AGENPAZ_BROWSER_INSPECT_KEY: 'a'.repeat(48), AGENPAZ_BROWSER_OPEN_KEY: 'b'.repeat(48) };

// A Playwright stand-in that records what the runner asks of it and never renders anything.
function fakeChromium({ onLaunch } = {}) {
  const seen = { launches: [], contexts: [] };
  const chromium = {
    async launch(options) {
      seen.launches.push(options);
      if (onLaunch) await onLaunch(options);
      return {
        async newContext(options) {
          seen.contexts.push(options);
          throw new Error('fake_stop');
        },
        async close() {},
      };
    },
  };
  return { chromium, seen };
}

function connectThrough(proxyServer, authority) {
  const { hostname, port } = new URL(proxyServer);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: hostname, port, method: 'CONNECT', path: authority });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20)); // slots free once the browser has closed

test('E1: a private, metadata, documentation or non-IPv4 pin is refused before any browser launches', async () => {
  const { chromium, seen } = fakeChromium();
  const runner = createRunner({ chromium });
  for (const pin of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '192.0.2.10', '198.51.100.10', '203.0.113.10', '224.0.0.1', '::1', '2606:4700::1111', 'store.example.org']) {
    await assert.rejects(runner.run('inspect', { ...input, pins: [pin] }), /guest_browser_refused/, pin);
    await assert.rejects(runner.run('inspect', { ...input, pins: ['93.184.215.14', pin] }), /guest_browser_refused/, pin);
  }
  assert.equal(seen.launches.length, 0);
  // The same request with only public pins does reach the launch (the fake stops it there).
  await assert.rejects(runner.run('inspect', input), /fake_stop/);
  assert.equal(seen.launches.length, 1);
});

test('E2: before adoption the browser proxy refuses every name without resolving it', async () => {
  const lookups = [];
  const lookup = async (...args) => { lookups.push(args); throw new Error('test lookup must not be reached'); };
  const statuses = [];
  const { chromium } = fakeChromium({
    onLaunch: async options => {
      for (const authority of ['store.example.org:443', 'metadata.google.internal:443', 'localhost:443']) {
        statuses.push(await connectThrough(options.proxy.server, authority));
      }
    },
  });
  await assert.rejects(createRunner({ chromium, lookup }).run('inspect', input), /fake_stop/);
  assert.deepEqual(statuses, [403, 403, 403]);
  assert.equal(lookups.length, 0);
  // The guard itself: closed until a partner has adopted the page, then the policy's resolver.
  const session = { adopted: false };
  const calls = [];
  const guarded = guardedLookup(session, async name => { calls.push(name); return [{ address: '93.184.215.14' }]; });
  await assert.rejects(guarded('store.example.org', { all: true }), /guest_browser_refused/);
  session.adopted = 'yes';
  await assert.rejects(guarded('store.example.org', { all: true }), /guest_browser_refused/);
  session.adopted = true;
  assert.deepEqual(await guarded('store.example.org', { all: true }), [{ address: '93.184.215.14' }]);
  assert.deepEqual(calls, ['store.example.org']);
});

test('E5 and E8: sandboxed launch, loopback never bypassed, service workers blocked, no downloads', async () => {
  const { chromium, seen } = fakeChromium();
  await assert.rejects(createRunner({ chromium }).run('inspect', input), /fake_stop/);
  const [launch] = seen.launches;
  assert.equal(launch.chromiumSandbox, true);
  assert.equal(launch.headless, true);
  assert.equal(launch.proxy.bypass, '<-loopback>');
  assert.match(launch.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(!launch.args.some(a => /sandbox/i.test(a)), 'no sandbox switch is passed');
  assert.ok(launch.args.includes('--disable-quic'));
  assert.ok(launch.args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.equal(seen.contexts.length, 1);
  assert.equal(seen.contexts[0].serviceWorkers, 'block');
  assert.equal(seen.contexts[0].acceptDownloads, false);
});

// The interception handler with a fake Playwright route.
const mainFrame = { name: 'main' };
const page = { mainFrame: () => mainFrame };
function routeFor({ url, method = 'GET', type = 'script', frame = mainFrame, redirectedFrom = null, body = null, headers = {} }) {
  const calls = { aborted: 0, fulfilled: null };
  const request = {
    url: () => url, method: () => method, resourceType: () => type, frame: () => frame,
    redirectedFrom: () => redirectedFrom, postDataBuffer: () => body, headers: () => headers, allHeaders: async () => headers,
  };
  return { calls, route: { request: () => request, abort: async () => { calls.aborted++; }, fulfill: async r => { calls.fulfilled = r; } } };
}
function network(reply = {}) {
  const fetched = [];
  const fetchResource = async request => {
    fetched.push(request.url());
    return { status: 200, body: Buffer.from(''), ...reply,
      headers: { 'content-type': 'text/javascript', date: new Date().toUTCString(), ...(reply.headers || {}) } };
  };
  const { state, handler } = controlledNetwork(page, input, input.path, fetchResource);
  return { state, handler, fetched };
}

test('E3: a script from any other origin is refused and never fetched', async () => {
  for (const url of ['https://cdn.example.net/app.js', 'http://store.example.org/app.js', 'https://store.example.org:8443/app.js',
    'https://user:pw@store.example.org/app.js', 'https://sub.store.example.org/app.js']) {
    const { state, handler, fetched } = network();
    const { calls, route } = routeFor({ url });
    await handler(route);
    assert.equal(calls.aborted, 1, url);
    assert.equal(fetched.length, 0, url);
    assert.equal(state.refused, true, url);
  }
  const { handler, fetched } = network();
  const { calls, route } = routeFor({ url: origin + '/app.js' });
  await handler(route);
  assert.equal(calls.aborted, 0);
  assert.deepEqual(fetched, [origin + '/app.js']);
});

test('E6: a same-origin request from a frame other than the main frame is refused and never fetched', async () => {
  const { state, handler, fetched } = network();
  const { calls, route } = routeFor({ url: origin + '/app.js', frame: { name: 'iframe' } });
  await handler(route);
  assert.equal(calls.aborted, 1);
  assert.equal(fetched.length, 0);
  assert.equal(state.refused, true);
});

test('E7: a cart redirect leaving the store is refused; a same-origin checkout redirect is followed by the runner', async () => {
  const add = () => routeFor({ url: origin + '/cart/add', method: 'POST', type: 'document',
    body: Buffer.from('id=123&quantity=1'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  for (const location of ['https://evil.example/checkout', '//evil.example/checkout', 'https://store.example.org.evil.example/checkout']) {
    const { state, handler } = network({ status: 303, headers: { 'content-type': 'text/html', location } });
    state.armed = true;
    const { calls, route } = add();
    await handler(route);
    assert.equal(calls.aborted, 1, location);
    assert.equal(calls.fulfilled, null, location);
    assert.equal(state.next ?? null, null, location);
    assert.equal(state.refused, true, location);
  }
  const { state, handler } = network({ status: 303, headers: { 'content-type': 'text/html', location: '/checkout' } });
  state.armed = true;
  const { calls, route } = add();
  await handler(route);
  assert.equal(calls.aborted, 0);
  assert.equal(state.next, '/checkout');
  assert.equal(state.refused, false);
});

test('E4: the merchant fetch connects only to the backend-pinned address, whatever name is asked', async () => {
  const seen = [];
  const httpsRequest = (url, options, onResponse) => {
    seen.push({ url, options });
    return {
      setTimeout() {}, on() {},
      end() {
        setImmediate(() => {
          const res = new EventEmitter();
          Object.assign(res, { statusCode: 200, headers: {} });
          onResponse(res);
          res.emit('end');
        });
      },
    };
  };
  const request = { method: () => 'GET', url: () => origin + '/shop/serum', postDataBuffer: () => null };
  const reply = await fetchPinned(request, { ...input, pins: ['93.184.215.14', '93.184.215.15'] }, {}, httpsRequest);
  assert.equal(reply.status, 200);
  const [{ url, options }] = seen;
  assert.equal(url, origin + '/shop/serum');
  assert.equal(options.agent, false);
  assert.equal(options.family, 4);
  assert.equal(options.servername, host);
  assert.equal(typeof options.lookup, 'function');
  for (const name of [host, 'metadata.google.internal', 'localhost']) {
    const answer = await new Promise(resolve => options.lookup(name, {}, (...args) => resolve(args)));
    assert.deepEqual(answer, [null, '93.184.215.14', 4]);
  }
});

test('only exact identifiers and product pages reach the browser', () => {
  const path = '/product-page/serum';
  for (const variant of ['PRT-12043', '000135', '188ad7e4-2424-f0d0-9e49-dbe57a2c786c']) {
    assert.doesNotThrow(() => validate({ ...input, path, variant }, false));
    // The authenticated backend verifies Shopify API absence before signing
    // the shared-page RPC. The browser checks the literal signed path and SKU.
    assert.doesNotThrow(() => validate({ ...input, path: '/products/serum', variant }, false));
    for (const value of ['/products/Serum', '/products/serum/', '/products/serum?variant=123',
      '/products/serum#choice', '/products/cart-add', '/en-us/products/serum', '/collections/skin/products/serum']) {
      assert.throws(() => validate({ ...input, path: value, variant }, false), /guest_browser_refused/, value);
    }
  }
  for (const variant of ['0', '-_', '1&qty=2', 'x'.repeat(65), null, 12]) {
    assert.throws(() => validate({ ...input, path, variant }, false));
  }
  for (const value of ['/product-page/orders', '/catalog/oauth', '/dp/p?qty=1', '/sku/add_to_cart/x']) {
    assert.throws(() => validate({ ...input, path: value }, false));
  }
});

test('only a bound, single-item add envelope may POST to /cart once', async () => {
  for (const [values, ok] of [
    [['cart[add][id]=123', 'cart[add][quantity]=1', 'utf8=%E2%9C%93', 'submit='], true],
    [['cart[add][id]=123', 'cart[add][quantity]=2'], false],
    [['cart[add][id]=123', 'cart[add][id]=123'], false],
    [['cart[add][id]=123', 'checkout=true'], false],
    [['cart[add][id]=123', 'submit=pay'], false],
    [['cart[add][id]=00123'], false], [['id=123'], false],
  ]) {
    const { state, handler, fetched } = network();
    state.armed = true;
    const add = () => routeFor({ url: origin + '/cart', method: 'POST', type: 'fetch',
      body: Buffer.from(values.join('&')), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    await handler(add().route);
    assert.equal(state.refused, !ok);
    await handler(add().route);
    assert.equal(fetched.length, Number(ok));
  }
});

test('E9: control, cart, checkout, account and payment paths are refused by validation', () => {
  for (const p of ['/shop/cart/add', '/shop/checkout', '/shop/checkouts/abc', '/p/admin-tools', '/store/login-now',
    '/item/account', '/shop/api/x', '/shop/payment_foo', '/shop/orders/1', '/product/add-to-cart', '/shop/wp/x', '/shop/basket']) {
    assert.throws(() => validate({ host, path: p, variant: '123', strategy: PORTABLE }, false), /guest_browser_refused/, p);
  }
  assert.doesNotThrow(() => validate({ host, path: '/shop/serum', variant: '123', strategy: PORTABLE }, false));
});

test('S5: the server refuses to start with equal, missing or malformed keys', () => {
  const runner = { run: async () => ({}), health: async () => true };
  assert.throws(() => createBrowserServer(runner, { AGENPAZ_BROWSER_INSPECT_KEY: 'c'.repeat(48), AGENPAZ_BROWSER_OPEN_KEY: 'c'.repeat(48) }));
  assert.throws(() => createBrowserServer(runner, { AGENPAZ_BROWSER_INSPECT_KEY: 'c'.repeat(48) }));
  assert.throws(() => createBrowserServer(runner, { AGENPAZ_BROWSER_INSPECT_KEY: 'c'.repeat(48), AGENPAZ_BROWSER_OPEN_KEY: 'short' }));
  assert.throws(() => createBrowserServer(runner, { AGENPAZ_BROWSER_INSPECT_KEY: 'c'.repeat(48), AGENPAZ_BROWSER_OPEN_KEY: 'd'.repeat(47) + '=' }));
  assert.doesNotThrow(() => createBrowserServer(runner, KEYS));
});

const HEALTHY = '{"ok":true,"sandbox":true}';

test('GET /health and GET /healthz report the runner probe; every other unsigned request stays 403', async t => {
  let healthy = true;
  const runner = { run: async () => { throw new Error('not reached'); }, health: async () => {
    if (healthy === 'throw') throw new Error('probe failed');
    return healthy;
  } };
  const server = createBrowserServer(runner, KEYS);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (p, init) => { const r = await fetch(base + p, init); return [r.status, await r.text()]; };
  for (const probe of ['/health', '/healthz']) {
    healthy = true;
    assert.deepEqual(await call(probe), [200, HEALTHY], probe);
    assert.deepEqual(JSON.parse(HEALTHY), { ok: true, sandbox: true });
    healthy = false;
    assert.deepEqual(await call(probe), [503, '{}'], probe);
    healthy = 'yes';
    assert.deepEqual(await call(probe), [503, '{}'], probe);
    healthy = 'throw';
    assert.deepEqual(await call(probe), [503, '{}'], probe);
  }
  healthy = true;
  for (const [p, init] of [['/healthz', { method: 'POST' }], ['/healthz', { method: 'HEAD' }], ['/health', { method: 'POST' }],
    ['/health', { method: 'HEAD' }], ['/', {}], ['/v1/inspect', {}], ['/healthz?x=1', {}], ['/healthz/', {}], ['/health?x=1', {}],
    ['/health/', {}], ['/Health', {}], ['/healthy', {}], ['/v1/open', { method: 'PUT' }]]) {
    assert.equal((await fetch(base + p, init)).status, 403, (init.method || 'GET') + ' ' + p);
  }
});

function startServerChild(stub, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-browser-start-'));
  const preload = path.join(dir, 'stub.cjs');
  fs.writeFileSync(preload, stub);
  const env = { ...process.env, ...KEYS, PORT: '0', ...extraEnv };
  env.NODE_OPTIONS = ((env.NODE_OPTIONS || '') + ' --require ' + preload).trim();
  const out = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'guestBrowser', 'server.js')],
    { env, encoding: 'utf8', timeout: 20000 });
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}
// Reports only the service port (the RPC server listens on every interface; the per-run
// CONNECT proxy always names 127.0.0.1), then ends the child so a success cannot hang the test.
const listenSpy = `
const http = require('node:http');
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...a) {
  if (typeof a[1] === 'string') return listen.apply(this, a);
  process.stdout.write('LISTENING\\n');
  process.exit(0);
};
`;
const fakePlaywright = launch => `
const Module = require('node:module');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'playwright') return { chromium: { launch: ${launch} } };
  return load.call(this, request, ...rest);
};`;

test('startup: no Playwright, bad keys, or a browser that cannot launch sandboxed exits non-zero without listening', () => {
  const missing = startServerChild(listenSpy + `
const Module = require('node:module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'playwright') throw Object.assign(new Error('stub: playwright missing'), { code: 'MODULE_NOT_FOUND' });
  return resolve.call(this, request, ...rest);
};`);
  assert.equal(missing.status, 1, missing.stderr);
  assert.doesNotMatch(missing.stdout, /LISTENING/);
  const noSandbox = startServerChild(listenSpy + fakePlaywright(`async () => { throw new Error('stub: No usable sandbox!'); }`));
  assert.equal(noSandbox.status, 1, noSandbox.stderr);
  assert.doesNotMatch(noSandbox.stdout, /LISTENING/);
  const badKeys = startServerChild(listenSpy + fakePlaywright(`async () => { throw new Error('not reached'); }`),
    { AGENPAZ_BROWSER_OPEN_KEY: KEYS.AGENPAZ_BROWSER_INSPECT_KEY });
  assert.equal(badKeys.status, 1, badKeys.stderr);
  assert.doesNotMatch(badKeys.stdout, /LISTENING/);
  // Control: the same child with a browser that launches sandboxed does open the port.
  const ready = startServerChild(listenSpy + fakePlaywright(`async options => {
    if (options.chromiumSandbox !== true) throw new Error('sandbox off');
    const page = { setContent: async () => {}, locator: () => ({ textContent: async () => 'ok' }) };
    return { newContext: async () => ({ newPage: async () => page }), close: async () => {} };
  }`));
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /LISTENING/);
});

test('capacity dials: parsed safely; rendering and held slots refuse beyond their limits without launching', async () => {
  assert.equal(dial(undefined, 4), 4);
  assert.equal(dial('', 4), 4);
  assert.equal(dial('0', 4), 4);
  assert.equal(dial('2.5', 4), 4);
  assert.equal(dial('33', 4), 4);
  assert.equal(dial('abc', 4), 4);
  assert.equal(dial('7', 4), 7);
  const runner = createRunner({ chromium: fakeChromium().chromium, env: { AGENPAZ_BROWSER_MAX_ACTIVE: '2', AGENPAZ_BROWSER_MAX_HELD: '9' } });
  assert.deepEqual(runner.capacity(), { active: 0, held: 0, maxActive: 2, maxHeld: 9 });
  assert.deepEqual(createRunner({ chromium: fakeChromium().chromium, env: {} }).capacity(), { active: 0, held: 0, maxActive: 4, maxHeld: 4 });
  // Two renders in flight fill a limit of two; a third is refused before it launches.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { chromium, seen } = fakeChromium({ onLaunch: () => gate });
  const busy = createRunner({ chromium, maxActive: 2 });
  const inflight = [busy.run('inspect', input), busy.run('inspect', input)].map(p => p.catch(e => e));
  await assert.rejects(busy.run('inspect', input), /guest_browser_refused/);
  release();
  await Promise.all(inflight);
  await settle();
  assert.equal(seen.launches.length, 2);
  assert.deepEqual(busy.capacity(), { active: 0, held: 0, maxActive: 2, maxHeld: 4 });
  // A partner open also needs a free held slot, reserved before it renders.
  const partner = createRunner({ chromium: fakeChromium().chromium, partner: true, maxHeld: 1 });
  const open = { ...input, strategy: PARTNER, unit: 1450, binding: 'e'.repeat(64), store: PARTNER + '.' + 'f'.repeat(64) };
  const pending = partner.run('open', open);
  assert.deepEqual(partner.capacity(), { active: 1, held: 1, maxActive: 4, maxHeld: 1 });
  await assert.rejects(partner.run('open', { ...open, binding: 'd'.repeat(64) }), /guest_browser_refused/);
  // ...but a held slot never blocks an inspect.
  const inspect = partner.run('inspect', { ...input, strategy: PARTNER });
  assert.deepEqual(partner.capacity(), { active: 2, held: 1, maxActive: 4, maxHeld: 1 });
  await assert.rejects(pending, /fake_stop/);
  await assert.rejects(inspect, /fake_stop/);
  await settle();
  assert.deepEqual(partner.capacity(), { active: 0, held: 0, maxActive: 4, maxHeld: 1 });
});

test('private address ranges, including documentation nets, NAT64 and every IPv6 spelling of a private IPv4', () => {
  for (const ip of ['192.0.2.1', '198.51.100.7', '203.0.113.9', '192.0.0.170', '169.254.169.254', '10.0.0.1', '100.64.0.1',
    '::', '::1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:10.0.0.1', '::a9fe:a9fe', '64:ff9b::a9fe:a9fe',
    '64:ff9b::808:808', '64:ff9b::', '64:ff9b:1::1', '2001:db8::1', '2001:0db8:ffff::1', 'fe80::1', 'febf::1', 'fec0::1',
    'fd00::1', 'fc00::1', 'ff02::1', '2002:a9fe:a9fe::1', '2002:0a00:0001::', 'fe80::1%eth0', 'not-an-ip', '',
    // IPv4-translated ::ffff:0:0:0/96, either spelling of its tail
    '::ffff:0:8.8.8.8', '::ffff:0:808:808', '0:0:0:0:ffff:0:0:0',
    // Teredo 2001::/32, benchmarking 2001:2::/48, ORCHID 2001:10::/28, and the rest of 2001::/23
    '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:2::1', '2001:2:0:ffff::1', '2001:10::1', '2001:1f:ffff::1',
    '2001:20::1', '2001:1ff:ffff::1',
    // 6to4 relay anycast, and discard-only 100::/64
    '192.88.99.1', '192.88.99.255', '100::', '100::1', '100::ffff:ffff:ffff:ffff']) {
    assert.equal(isPrivateIpAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '93.184.215.14', '192.0.3.1', '198.51.101.1', '203.0.114.1', '::ffff:8.8.8.8',
    '::ffff:808:808', '2002:808:808::1', '2606:4700::1111', '2001:4860::8888', '64:ff9c::1', '2001:db9::1',
    // public addresses just outside the new ranges
    '192.88.98.1', '192.88.100.1', '2001:200::1', '2001:4860:4860::8888']) {
    assert.equal(isPrivateIpAddress(ip), false, ip);
  }
});

test('the readiness probe over /health and /healthz: one launch at a time, a success reused for 30 seconds only, a failure never reused', { timeout: 20000 }, async t => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  let fail = false;
  const waiting = [];
  const release = () => { for (const resolve of waiting.splice(0)) resolve(); };
  const launches = [];
  const page = { setContent: async () => {}, locator: () => ({ textContent: async () => 'ok' }) };
  const chromium = { launch: async options => {
    launches.push(options);
    await new Promise(resolve => { waiting.push(resolve); });
    if (fail) throw new Error('stub: No usable sandbox!');
    return { newContext: async () => ({ newPage: async () => page }), close: async () => {} };
  } };
  const runner = createRunner({ chromium });
  const server = createBrowserServer(runner, KEYS);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = async p => { const r = await fetch(base + p); return [r.status, await r.text()]; };
  // Each probe holds its launch until released: once it has started, the other requests (sent at
  // the same time, on loopback) are given time to arrive, so they overlap the one launch.
  let settledLaunches = 0;
  const probe = async paths => {
    const replies = paths.map(get);
    for (let i = 0; i < 400 && launches.length === settledLaunches; i++) await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 300));
    release();
    return Promise.all(replies);
  };
  // Single flight across both paths: three requests, one launch.
  assert.deepEqual(await probe(['/health', '/healthz', '/health']), [[200, HEALTHY], [200, HEALTHY], [200, HEALTHY]]);
  assert.equal(launches.length, settledLaunches = 1);
  assert.equal(launches[0].chromiumSandbox, true);
  // A success is reused for 30 s on either path, without a launch.
  now += 29999;
  assert.deepEqual(await get('/health'), [200, HEALTHY]);
  assert.deepEqual(await get('/healthz'), [200, HEALTHY]);
  assert.equal(launches.length, 1);
  // 30 seconds after it, the probe launches again and reports what it finds now.
  now += 1;
  fail = true;
  assert.deepEqual(await probe(['/healthz', '/health']), [[503, '{}'], [503, '{}']]);
  assert.equal(launches.length, settledLaunches = 2);
  // A failure is never reused, on either path.
  assert.deepEqual(await probe(['/health']), [[503, '{}']]);
  assert.equal(launches.length, settledLaunches = 3);
  assert.deepEqual(await probe(['/healthz']), [[503, '{}']]);
  assert.equal(launches.length, settledLaunches = 4);
  fail = false;
  assert.deepEqual(await probe(['/health']), [[200, HEALTHY]]);
  assert.equal(launches.length, settledLaunches = 5);
  assert.deepEqual(await get('/healthz'), [200, HEALTHY]);
  now += 30000;
  assert.deepEqual(await probe(['/healthz']), [[200, HEALTHY]]);
  assert.equal(launches.length, 6);
});

test('read-only service has no open key and accepts only signed discovery and inspection', async t => {
  const crypto = require('node:crypto');
  const calls = [];
  const runner = { run: async action => { calls.push(action); return {}; } };
  const env = { AGENPAZ_BROWSER_READ_ONLY: '1', AGENPAZ_BROWSER_INSPECT_KEY: KEYS.AGENPAZ_BROWSER_INSPECT_KEY };
  assert.throws(() => createBrowserServer(runner, { ...KEYS, ...env }));
  assert.throws(() => createBrowserServer(runner, { ...KEYS, AGENPAZ_BROWSER_READ_ONLY: 'yes' }));
  const server = createBrowserServer(runner, env);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const post = async (action, key, extras = {}) => {
    const data = { ...input, ...extras, nonce: crypto.randomBytes(16).toString('hex'), at: Math.floor(Date.now() / 1000) };
    if (action === 'discover') delete data.variant;
    if (action === 'open') Object.assign(data, { unit: 1500, store: 's', binding: 'b' });
    const body = JSON.stringify(data);
    const sig = crypto.createHmac('sha256', key).update(action + '\n').update(body).digest('hex');
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/' + action, {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'x-cart-signature': sig },
    });
    await res.text();
    return res.status;
  };
  for (const action of ['inspect', 'discover']) {
    assert.equal(await post(action, KEYS.AGENPAZ_BROWSER_INSPECT_KEY), 200);
    assert.equal(await post(action, KEYS.AGENPAZ_BROWSER_OPEN_KEY), 403);
  }
  for (const key of Object.values(KEYS)) assert.equal(await post('open', key), 403);
  const key = KEYS.AGENPAZ_BROWSER_INSPECT_KEY;
  assert.equal(await post('inspect', key, { promotion_hints: true }), 200);
  for (const value of [false, 'true', 1, {}]) assert.equal(await post('inspect', key, { promotion_hints: value }), 403);
  assert.equal(await post('discover', key, { promotion_hints: true }), 403);
  assert.deepEqual(calls, ['inspect', 'discover', 'inspect']);
});

test('rendered banners are a closed projection with no free-form merchant text or coupon codes', async () => {
  const { inspectPromotions } = require('../src/guestBrowser/promotions');
  const page = evaluateAll => ({ locator: () => ({ filter: () => ({ evaluateAll }) }) });
  const lines = ['Free shipping over US$59', 'Free shipping over $59+', 'Buy one get one free', '13.5% off',
    'No free shipping', 'Free delivery on CA$19+', 'Free gift with purchase', 'Use code SECRET10', '10% off for members'];
  const render = labels => inspectPromotions(page(fn => fn(labels.map(innerText => ({
    innerText, textContent: innerText, contains: () => false, closest: () => null, querySelector: () => null,
    querySelectorAll: () => [], checkVisibility: () => true,
    ownerDocument: { defaultView: { getComputedStyle: () => ({ textDecorationLine: 'none' }) } },
  })))));
  const offers = await render(lines);
  assert.deepEqual(offers, [
    { kind: 'free_shipping', threshold_minor: 5900, boundary: 'exclusive' }, { kind: 'bogo', minimum_quantity: 1 },
    { kind: 'percent_off', percent_bps: 1350 }, { kind: 'gift', restrictions: ['noncash'] },
  ]);
  assert.deepEqual(await render(['Free shipping over $59', 'Free shipping on $59+']),
    [{ kind: 'free_shipping', threshold_minor: 5900, boundary: 'unknown' }]);
  assert.equal(await render(['Free shipping over $59', 'Free shipping on $60+']), undefined);
  assert.equal(await render(Array(41).fill('Free gift with purchase')), undefined);
  const tiers = Array.from({ length: 8 }, (_, i) => 'Buy ' + (i + 1) + ', get 15% off');
  assert.deepEqual(await render(['Free shipping on $59+', ...tiers, 'Free shipping on $60+']), await render(tiers));
  for (const malformed of [{ kind: 'coupon', code: 'SECRET' }, { kind: 'percent_off', percent_bps: -1 },
    { kind: 'arbitrary' }, { kind: 'coupon', restrictions: ['SECRET'] }]) {
    assert.equal(await inspectPromotions(page(() => [malformed])), undefined);
  }
});

const inspectedUrl = origin + input.path;
const bannerPage = evaluateAll => ({ url: () => inspectedUrl, locator: () => ({ filter: () => ({ evaluateAll }) }) });
const inspectedProof = Object.freeze({ unit: 1450, variant: input.variant });

test('a stalled promotion read returns the original proof well before a full inspection expires', { timeout: 1000 }, async () => {
  let called = false;
  const page = bannerPage(() => { called = true; return new Promise(() => {}); });
  const result = await inspectWithPromotions(page, {}, inspectedUrl, inspectedProof, Date.now() + 2250);
  assert.equal(called, true);
  assert.equal(result, inspectedProof);
});

test('skip hints without slack and discard late offers even if the event loop ran the DOM callback first', async t => {
  let now = 1000;
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  let calls = 0;
  const offers = [{ kind: 'free_shipping', threshold_minor: 5900, boundary: 'inclusive' }];
  const page = bannerPage(() => { calls++; now += 20; return offers; });
  const inspect = remaining => inspectWithPromotions(page, {}, inspectedUrl, inspectedProof, now + remaining);
  assert.equal(await inspect(150), inspectedProof);
  assert.equal(calls, 0);
  assert.equal(await inspect(160), inspectedProof);
  assert.deepEqual(await inspect(500), { ...inspectedProof, promotion_hints: offers });
  assert.equal(calls, 2);
  const overrun = bannerPage(() => { now += 2500; return offers; });
  assert.equal(await inspectWithPromotions(overrun, {}, inspectedUrl, inspectedProof, now + 2250), inspectedProof);
});

test('optional timeouts and evaluation errors cannot hide a refused request, write or navigation', async () => {
  const inspect = (page, state = {}) => inspectWithPromotions(page, state, inspectedUrl, inspectedProof, Date.now() + 2250);
  const failed = bannerPage(() => { throw new Error('unavailable'); });
  assert.equal(await inspect(failed), inspectedProof);
  for (const key of ['armed', 'added']) await assert.rejects(inspect(failed, { [key]: true }), /guest_browser_refused/);
  await assert.rejects(inspect({ ...failed, url: () => origin + '/elsewhere' }), /guest_browser_refused/);
  const state = {};
  const stalled = bannerPage(() => { state.refused = true; return new Promise(() => {}); });
  await assert.rejects(inspect(stalled, state), /guest_browser_refused/);
});
