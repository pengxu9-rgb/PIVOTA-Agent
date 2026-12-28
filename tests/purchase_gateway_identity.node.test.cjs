'use strict';
// The gateway's own identity (X-Pivota-Gateway-Identity) on EVERY purchase POST: the rail-neutral create and prepare
// (src/services/agentPurchaseCreateClient.js) and the Reap rail's start, prepare, resume and recover
// (src/services/reapAgenticPurchaseClient.js). Local synthetic input only; the one network test is loopback.
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createReapAgenticPurchaseClient } = require('../src/services/reapAgenticPurchaseClient');
const { createPrivateBackendHop } = require('../src/services/privateBackendHop');
const { GATEWAY_IDENTITY_HEADER: IDH, IDENTITY_TIMEOUT_MS, gatewayIdentityToken } = require('../src/services/gatewayPurchaseIdentity');

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.c2ln'; // token-SHAPED fixture
const AUTH = { 'X-API-Key': 'ak_fixture', 'X-Agent-User-JWT': 'jwt.fixture.sig' };
const BASE = 'https://backend.example';
const AP = 'ap_' + 'a'.repeat(24);
const RP = 'rp_' + 'b'.repeat(24);

function identity(token = TOKEN, delayMs = 0) {
  const asks = [];
  return {
    asks,
    async getToken() {
      asks.push(Date.now());
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (token instanceof Error) throw token;
      return token;
    },
  };
}

function recorder(answer) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init, headers: { ...init.headers } });
      const [status, body] = answer(url, init);
      return { status, text: async () => JSON.stringify(body) };
    },
  };
}

const prepareBody = { merchant_domain: 'shop.example', product_url: 'https://shop.example/products/x', variant_id: '1', item_source: 'cart_link', quantity: 1, market_country: 'US' };
const linkCreateBody = { item_source: 'cart_link', ...prepareBody, idempotency_key: 'k', payment_preference: { rail: 'a2a', source: 'link_policy' } };
const catalogCreateBody = { item_source: 'cart_link', merchant_domain: 'shop.example', product_key: 'pk', quantity: 1 };

function agentClient(gatewayIdentity, extra = {}) {
  const rec = recorder((url) => (url.endsWith('/prepare')
    ? [200, { selection: { any: 1 }, execution_rail: 'a2a' }]
    : [202, { purchase_id: AP, rail: 'a2a', rail_state: 'opened' }]));
  const client = createAgentPurchaseCreateClient({
    baseUrl: BASE, fetchImpl: rec.fetchImpl, authHeaders: () => AUTH,
    ...(gatewayIdentity !== undefined ? { gatewayIdentity } : {}), ...extra,
  });
  return { client, rec };
}

test('create (catalog and URL) and prepare each carry the gateway identity, asked once per POST, with redirect:error', async () => {
  const gi = identity();
  const { client, rec } = agentClient(gi);
  assert.equal((await client.startPurchase(catalogCreateBody)).kind, 'accepted');
  assert.equal((await client.startPurchase(linkCreateBody)).kind, 'accepted');
  assert.equal((await client.preparePurchase(prepareBody)).kind, 'accepted');
  assert.equal(rec.calls.length, 3);
  assert.equal(gi.asks.length, 3);
  for (const call of rec.calls) {
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.redirect, 'error');
    assert.equal(call.headers[IDH], TOKEN);
    // The caller's credentials are unchanged beside it; the token never goes in Authorization.
    assert.equal(call.headers['X-API-Key'], AUTH['X-API-Key']);
    assert.equal('Authorization' in call.headers, false);
  }
  assert.ok(rec.calls[2].url.endsWith('/agent/v2/commerce/purchases/prepare'));
});

test('no usable token (none, empty, a throw, unsafe, not token-shaped, too long, no provider): no header, the POST goes as before', async () => {
  for (const gi of [identity(null), identity(''), identity(new Error('metadata down')), identity('a.b.c\r\nX-Evil: 1'),
    identity('not-a-jwt'), identity(`a.${'b'.repeat(9000)}.c`), identity({ token: TOKEN }), { getToken: 'nope' }, null, undefined]) {
    const { client, rec } = agentClient(gi);
    assert.equal((await client.startPurchase(linkCreateBody)).kind, 'accepted');
    assert.equal((await client.preparePurchase(prepareBody)).kind, 'accepted');
    assert.equal(rec.calls.length, 2);
    for (const call of rec.calls) assert.equal(IDH in call.headers, false);
  }
});

test('the identity is asked BEFORE the request timer: a slow mint does not spend the POST budget', async () => {
  const gi = identity(TOKEN, 200);
  const { client, rec } = agentClient(gi, { timeoutMs: 50 });
  assert.equal((await client.startPurchase(linkCreateBody)).kind, 'accepted');
  assert.equal(rec.calls[0].headers[IDH], TOKEN);
  assert.equal(rec.calls[0].init.signal.aborted, false);
});

test('a provider that never answers is bounded: no header after its budget, and the purchase still goes', async () => {
  const hung = { asks: 0, getToken() { this.asks++; return new Promise(() => {}); } };
  const started = Date.now();
  assert.equal(await gatewayIdentityToken(hung, 30), null);
  assert.ok(Date.now() - started < 1000);
  const { client, rec } = agentClient(hung);
  const t0 = Date.now();
  assert.equal((await client.startPurchase(catalogCreateBody)).kind, 'accepted');
  assert.ok(Date.now() - t0 >= IDENTITY_TIMEOUT_MS - 50);
  assert.equal(IDH in rec.calls[0].headers, false);
});

test('Reap rail: start, prepare, resume and recover carry the identity; the GET read never does', async () => {
  const gi = identity();
  const rec = recorder((url, init) => {
    if (init.method === 'GET') return [200, { id: RP, state: 'quoting' }];
    if (url.endsWith('/recover')) return [200, { id: RP }];
    if (url.endsWith('/resume')) return [200, { id: RP }];
    if (url.endsWith('/prepare')) return [409, { detail: { error: 'row_not_found' } }];
    return [202, { purchase_id: RP, status: 'quoting' }];
  });
  const client = createReapAgenticPurchaseClient({ baseUrl: BASE, fetchImpl: rec.fetchImpl, authHeaders: () => AUTH, gatewayIdentity: gi });
  assert.equal((await client.startPurchase({ a: 1 })).kind, 'accepted');
  await client.preparePurchase({ a: 1 });
  assert.equal((await client.resumePurchase(RP, { a: 1 })).kind, 'accepted');
  assert.equal((await client.recoverPurchase({ a: 1 })).kind, 'accepted');
  assert.equal((await client.getPurchase(RP)).kind, 'accepted');
  const byRoute = rec.calls.map((c) => [c.init.method, c.url.slice(BASE.length), c.headers[IDH], c.init.redirect]);
  assert.deepEqual(byRoute, [
    ['POST', '/agent/v2/commerce/reap/purchases', TOKEN, 'error'],
    ['POST', '/agent/v2/commerce/reap/purchases/prepare', TOKEN, 'error'],
    ['POST', `/agent/v2/commerce/reap/purchases/${RP}/resume`, TOKEN, 'error'],
    ['POST', '/agent/v2/commerce/reap/purchases/recover', TOKEN, 'error'],
    ['GET', `/agent/v2/commerce/reap/purchases/${RP}`, undefined, 'error'],
  ]);
  assert.equal(gi.asks.length, 4);
});

test('Reap rail: no token, no header (the calls go exactly as before)', async () => {
  for (const gi of [identity(null), identity(new Error('down')), identity('x\ny'), undefined]) {
    const rec = recorder(() => [202, { purchase_id: RP, status: 'quoting' }]);
    const client = createReapAgenticPurchaseClient({
      baseUrl: BASE, fetchImpl: rec.fetchImpl, authHeaders: () => AUTH, ...(gi ? { gatewayIdentity: gi } : {}),
    });
    assert.equal((await client.startPurchase({ a: 1 })).kind, 'accepted');
    await client.preparePurchase({ a: 1 });
    await client.resumePurchase(RP, { a: 1 });
    await client.recoverPurchase({ a: 1 });
    assert.equal(rec.calls.length, 4);
    for (const call of rec.calls) assert.equal(IDH in call.headers, false);
  }
});

test('through the private backend hop (off and on) the identity header is kept and redirects stay refused', async () => {
  const AUD = 'https://backend-fixture-123.us-west1.run.app';
  const clock = Date.now();
  const platformJwt = `e30.${Buffer.from(JSON.stringify({ aud: AUD, exp: clock / 1000 + 3600 })).toString('base64url')}.signature`;
  for (const env of [{}, { GATEWAY_BACKEND_ID_TOKEN_AUDIENCE: AUD, GATEWAY_BACKEND_ID_TOKEN_TARGET_ORIGIN: AUD }]) {
    const hop = createPrivateBackendHop({
      env, now: () => clock, metadataFetch: async () => ({ ok: true, text: async () => platformJwt }),
    });
    const rec = recorder(() => [202, { purchase_id: AP, rail: 'a2a', rail_state: 'opened' }]);
    const client = createAgentPurchaseCreateClient({
      baseUrl: AUD, fetchImpl: hop.wrapFetch(rec.fetchImpl), authHeaders: () => AUTH, gatewayIdentity: identity(),
    });
    assert.equal((await client.startPurchase(linkCreateBody)).kind, 'accepted');
    await client.preparePurchase(prepareBody);
    for (const call of rec.calls) {
      assert.equal(call.headers[IDH], TOKEN);
      assert.equal(call.init.redirect, 'error');
      if (hop.enabled) assert.equal(call.headers['X-Serverless-Authorization'], `Bearer ${platformJwt}`);
    }
  }
});

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('a real redirect is never followed: the token reaches only the backend that was asked, never the Location', async (t) => {
  const elsewhere = [];
  const target = await listen((req, res) => { elsewhere.push(req.headers); res.end('{}'); });
  const seen = [];
  const backend = await listen((req, res) => {
    seen.push(req.headers);
    res.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/steal` });
    res.end();
  });
  t.after(() => { target.close(); backend.close(); });
  const base = `http://127.0.0.1:${backend.address().port}`;
  const agent = createAgentPurchaseCreateClient({ baseUrl: base, fetchImpl: globalThis.fetch, authHeaders: () => AUTH, gatewayIdentity: identity() });
  const reap = createReapAgenticPurchaseClient({ baseUrl: base, fetchImpl: globalThis.fetch, authHeaders: () => AUTH, gatewayIdentity: identity() });
  assert.equal((await agent.startPurchase(linkCreateBody)).kind, 'unavailable');
  assert.equal((await agent.preparePurchase(prepareBody)).kind, 'unavailable');
  assert.equal((await reap.startPurchase({ a: 1 })).kind, 'unavailable');
  assert.equal((await reap.resumePurchase(RP, { a: 1 })).kind, 'unavailable');
  assert.equal(seen.length, 4);
  for (const headers of seen) assert.equal(headers[IDH.toLowerCase()], TOKEN);
  assert.equal(elsewhere.length, 0);
});

const GUEST_ON = { AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '1' };

test('AgenPaz policy is private to identified storefront links, never passed through from caller headers', async () => {
  const header = 'X-Pivota-AgenPaz-Policy';
  for (const token of [TOKEN, null]) {
    const { client, rec } = agentClient(identity(token), {
      authHeaders: () => ({ ...AUTH, [header]: 'caller', [header.toLowerCase()]: 'caller' }), env: GUEST_ON,
    });
    const start = { ...linkCreateBody, expected_currency: 'USD' };
    await client.preparePurchase(prepareBody);
    await client.startPurchase(start);
    await client.preparePurchase({ ...prepareBody, variant_id: 'SKU-123' });
    await client.startPurchase(catalogCreateBody);
    await client.startPurchase({ ...start, payment_preference: { rail: 'a2a' } });
    await client.startPurchase({ ...start, payment_preference: { rail: 'reap', source: 'link_policy' } });
    await client.startPurchase({ ...start, expected_currency: 'CAD' });
    await client.preparePurchase({ ...prepareBody, market_country: 'GB' });
    await client.preparePurchase({ ...prepareBody, variant_id: undefined });
    for (const [path, variant_id, quantity] of [['/product-page/kit', '00', 1], ['/shop/item', 'sku', 2],
      ['/cart/item', 'sku', 1], ['/product/simple/', '../../x', 1]]) {
      await client.preparePurchase({ ...prepareBody, product_url: 'https://shop.example' + path, variant_id, quantity });
    }
    for (const [i, call] of rec.calls.entries()) {
      assert.equal(call.headers[header], token && i < 3 ? 'guest-browser-v5' : undefined);
      assert.equal(call.headers[header.toLowerCase()], undefined);
      assert.ok(!call.init.body.includes('guest-browser-v5'));
    }
  }
});

// The abort deadline each POST arms (the client's `setTimeout(() => controller.abort(), budget)`), captured by
// wrapping the global setTimeout for one awaited call.
async function deadlines(run) {
  const real = global.setTimeout;
  const seen = [];
  global.setTimeout = (fn, ms, ...rest) => {
    if (String(fn).includes('controller.abort()')) seen.push(ms);
    return real(fn, ms, ...rest);
  };
  try { await run(); } finally { global.setTimeout = real; }
  return seen;
}

test('AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED off (unset, 0, false, empty, any other word): the purchase hop is the pre-lane one', async () => {
  const header = 'X-Pivota-AgenPaz-Policy';
  const compatibility = 'X-Pivota-Checkout-Compatibility';
  const start = { ...linkCreateBody, expected_currency: 'USD' };
  const sent = async (env, extra = {}) => {
    const { client, rec } = agentClient(identity(), { env, ...extra });
    const budgets = await deadlines(async () => {
      await client.preparePurchase(prepareBody);
      await client.startPurchase(start);
    });
    return { budgets, headers: rec.calls.map(c => c.headers), bodies: rec.calls.map(c => c.init.body) };
  };
  const on = await sent(GUEST_ON);
  assert.deepEqual(on.headers.map(h => h[header]), ['guest-browser-v5', 'guest-browser-v5']);
  assert.deepEqual(on.headers.map(h => h[compatibility]), ['v1', undefined]);
  assert.deepEqual(on.budgets, [8500, 8500]);
  for (const env of [{}, { AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '0' }, { AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: 'false' },
    { AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '' }, { AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: 'enabled' }]) {
    const off = await sent(env);
    // No guest policy or compatibility opt-in. All other headers and the body stay identical.
    for (const [i, h] of off.headers.entries()) {
      assert.equal(header in h, false, JSON.stringify(env));
      assert.equal(compatibility in h, false, JSON.stringify(env));
      const { [header]: _policy, [compatibility]: _compatibility, ...rest } = on.headers[i];
      assert.deepEqual(h, rest, JSON.stringify(env));
    }
    assert.deepEqual(off.bodies, on.bodies);
    // The client's own deadline: the default, never the lane's 8500 ms.
    assert.deepEqual(off.budgets, [5000, 5000], JSON.stringify(env));
    // ...and a custom one stays capped at MAX_TIMEOUT_MS (5000) or kept as given.
    assert.deepEqual((await sent(env, { timeoutMs: 99999 })).budgets, [5000, 5000]);
    assert.deepEqual((await sent(env, { timeoutMs: 1200 })).budgets, [1200, 1200]);
  }
  // On, a custom deadline is also kept as given and capped: only the default becomes 8500.
  assert.deepEqual((await sent(GUEST_ON, { timeoutMs: 99999 })).budgets, [5000, 5000]);
  assert.deepEqual((await sent(GUEST_ON, { timeoutMs: 1200 })).budgets, [1200, 1200]);
  // Read per request: the same client follows the setting as it changes.
  const env = {};
  const { client, rec } = agentClient(identity(), { env });
  const flips = await deadlines(async () => {
    await client.preparePurchase(prepareBody);
    env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = 'on';
    await client.preparePurchase(prepareBody);
    env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = 'off';
    await client.preparePurchase(prepareBody);
  });
  assert.deepEqual(rec.calls.map(c => c.headers[header]), [undefined, 'guest-browser-v5', undefined]);
  assert.deepEqual(flips, [5000, 8500, 5000]);
});

test('AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED is read from process.env when the client is given no env', async t => {
  const old = process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED;
  t.after(() => {
    if (old === undefined) delete process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED;
    else process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = old;
  });
  const { client, rec } = agentClient(identity());
  delete process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED;
  const budgets = await deadlines(async () => {
    await client.preparePurchase(prepareBody);
    process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = 'yes';
    await client.preparePurchase(prepareBody);
  });
  assert.deepEqual(rec.calls.map(c => c.headers['X-Pivota-AgenPaz-Policy']), [undefined, 'guest-browser-v5']);
  assert.deepEqual(budgets, [5000, 8500]);
});
