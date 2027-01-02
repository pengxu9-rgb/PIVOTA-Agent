'use strict';

// THE LIVE LANE'S SELLER CHECKS (ADR-033 Amendment 1): src/services/liveLane/sellerDoorFacts.js reads a catalog seller's
// own UCP door through the merchant door relay; sellerFullChecks.js gathers what the door exposes for the full checks;
// sellerAdmissionClient.js calls the backend's two endpoints. What is pinned:
//   - with MERCHANT_DOOR_RELAY off NOTHING is collected: no client built, no relay, no fetch, no DNS, no socket;
//   - only a result the catalog lane marked WHERE IT PARSED A CATALOG ANSWER gets a read, from the frozen snapshot taken
//     then (a copy, a look-alike, the pure mapper's output, or a result changed afterwards does not redirect it);
//   - every hop is fenced (scheme, IP literal, never-a-merchant names) BEFORE the relay sees it, no redirect is
//     followed, and the MCP endpoint must be on the seller's host or under its registrable domain;
//   - a TRANSIENT FAULT IS A SKIP, never a null (a 429 or 5xx on any hop, a thrown relay/upstream/TLS error): null is
//     only for a 200 that parsed but did not say;
//   - the facts, each one at a time, over the REAL relay client and the REAL UCP client against a fake relay hop;
//   - the full checks never say `found: false`, and legal identity and contact always come back unreadable;
//   - the client sends only what a door read collected, and full checks only for an admission it returned (with the
//     backend's decision token); it reads the HTTP status: 404 is off, any other non-200 is no decision.
// All hosts are invented `.invalid` names. Nothing leaves the process.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// KEEP THE EVENT LOOP UP FOR THIS FILE (as tests/door_relay_fetch.node.test.cjs does): the relay client unrefs its
// timers, and a test whose only pending work is such a timer (a hop that never answers, the budget race) would end the
// file early under Node 20's runner. One ref'd interval stands in for the open socket a real hop would hold.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepLoopAlive));

// A test that waits on the budget gets a timeout of its own, so a removed deadline fails the test instead of hanging.
const BUDGET_TEST = { timeout: 5000 };

const ROOT = path.join(__dirname, '..');
const lane = require('../src/services/shopifyGlobalCatalogLane');
const doorFacts = require('../src/services/liveLane/sellerDoorFacts');
const { gatherSellerFullChecks, evidenceLink } = require('../src/services/liveLane/sellerFullChecks');
const { createSellerAdmissionClient, KIND, LIVE_PATH, FULL_PATH, MODE_PATH } = require('../src/services/liveLane/sellerAdmissionClient');
const mark = require('../src/services/liveLane/catalogResultMark');
const { createRelayFetch } = require('../src/services/doorRelay/relayFetch');

const { readSellerDoorFacts, SKIP } = doorFacts;

const SELLER = 'shop.example-seller.invalid';
const MCP = `https://${SELLER}/api/ucp/mcp`;
const RELAY = 'https://door-relay.example-relay.invalid';
const PRODUCT_ID = 'gid://shopify/Product/9988776655111';
const VARIANT_ID = 'gid://shopify/ProductVariant/9988776655001';
const HANDLE = 'example-hydrating-serum';
const BRAND = 'Brand Alpha';
const RELAY_ON = Object.freeze({ MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY });

/** A catalog transport answer, as the lane's search transport hands it over. */
function catalogAnswer(products) {
  return {
    sent: true,
    status: 200,
    body: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ products }) }] } },
  };
}

/** A result as the live lane will get one: through the catalog lane's own parse of an answer, marked there. */
function catalogResult({ domain = SELLER, variantId = VARIANT_ID } = {}) {
  const [result] = lane.catalogResultsFromAnswer(catalogAnswer([{
    id: PRODUCT_ID,
    title: 'Example Hydrating Serum',
    url: `https://${domain || 'nowhere.invalid'}/products/${HANDLE}`,
    variants: [{
      id: variantId,
      price: { amount: 2500, currency: 'USD' },
      availability: { available: true },
      checkout_url: `https://${domain || 'nowhere.invalid'}/cart/9988776655001:1`,
      seller: { gid: 'gid://shopify/Shop/1234567', domain },
    }],
  }]));
  return result;
}

function profile(endpoint = MCP) {
  return { ucp: { version: '2026-04-08', services: { 'dev.ucp.shopping': [{ transport: 'mcp', endpoint }] } } };
}

function toolAnswer(payload) {
  return { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } };
}

function searchPayload(products = [{ id: PRODUCT_ID, handle: HANDLE, variants: [{ id: VARIANT_ID }] }]) {
  return { products };
}

function lookupPayload({ currency = 'USD', available = true, variantId = VARIANT_ID } = {}) {
  return { products: [{ id: PRODUCT_ID, handle: HANDLE, variants: [{ id: variantId, price: { amount: 2500, currency }, availability: { available } }] }] };
}

function envelope(status, body, headers = [['content-type', 'application/json']]) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status: 200, body: JSON.stringify({ status, headers, body_b64: Buffer.from(text).toString('base64') }) };
}

const relayError = (code, status = 502) => ({ status, body: JSON.stringify({ error_code: code, message: 'x' }) });

/**
 * A fake RELAY HOP: the relay service's answer to each /v1/fetch, built from a per-target handler. The real relay client
 * (createRelayFetch) and the real UCP client run over it.
 */
function fakeRelay(handlers = {}) {
  const calls = [];
  const hopFetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    const target = new URL(payload.url);
    const body = payload.body_b64 ? JSON.parse(Buffer.from(payload.body_b64, 'base64').toString('utf8')) : null;
    const tool = body && body.params ? body.params.name : null;
    calls.push({ hopUrl: url, target: payload.url, host: target.hostname, method: payload.method, tool, timeout_ms: payload.timeout_ms, args: body && body.params ? body.params.arguments : null });
    const key = target.pathname === '/.well-known/ucp' ? 'profile' : tool;
    const handler = handlers[key];
    const answer = typeof handler === 'function' ? await handler({ payload, body, init }) : handler;
    if (answer === undefined) return envelope(404, { error: 'not found' });
    return answer;
  };
  const relay = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 'id.token.value', hopFetch: async (u, i) => {
    const a = await hopFetch(u, i);
    return { status: a.status, text: async () => a.body };
  } });
  return { relay, calls, relayFetchFromEnv: ({ env }) => (env && env.MERCHANT_DOOR_RELAY === 'on' ? relay : null) };
}

function storeHandlers(over = {}) {
  return {
    profile: envelope(200, profile()),
    search_catalog: envelope(200, toolAnswer(searchPayload())),
    lookup_catalog: envelope(200, toolAnswer(lookupPayload())),
    ...over,
  };
}

async function read(handlers, { market = 'US', budgetMs = 2000, result = catalogResult(), brand = BRAND, env = RELAY_ON } = {}) {
  const r = fakeRelay(handlers);
  const out = await readSellerDoorFacts({ result, brand, market, budgetMs }, { env, relayFetchFromEnv: r.relayFetchFromEnv });
  return { out, calls: r.calls };
}

// ── the relay or nothing ───────────────────────────────────────────────────────────────────────────────────

function trapNetwork() {
  const dns = require('node:dns');
  const https = require('node:https');
  const http = require('node:http');
  const net = require('node:net');
  const seen = [];
  const saved = {
    fetch: globalThis.fetch, lookup: dns.lookup, httpsRequest: https.request, httpRequest: http.request,
    connect: net.Socket.prototype.connect,
  };
  globalThis.fetch = async (...a) => { seen.push(['fetch', String(a[0])]); throw new Error('no fetch'); };
  dns.lookup = (...a) => { seen.push(['dns', a[0]]); throw new Error('no dns'); };
  https.request = (...a) => { seen.push(['https']); throw new Error('no https'); };
  http.request = (...a) => { seen.push(['http']); throw new Error('no http'); };
  net.Socket.prototype.connect = function (...a) { seen.push(['socket']); throw new Error('no socket'); };
  return {
    seen,
    restore() {
      globalThis.fetch = saved.fetch; dns.lookup = saved.lookup; https.request = saved.httpsRequest;
      http.request = saved.httpRequest; net.Socket.prototype.connect = saved.connect;
    },
  };
}

for (const env of [{}, { MERCHANT_DOOR_RELAY: 'off', MERCHANT_DOOR_RELAY_URL: RELAY }, { MERCHANT_DOOR_RELAY: '1', MERCHANT_DOOR_RELAY_URL: RELAY }, { MERCHANT_DOOR_RELAY: 'true' }]) {
  test(`relay off (${JSON.stringify(env)}): nothing is collected and nothing is fetched, with the DEFAULT deps`, async () => {
    const trap = trapNetwork();
    let built = 0;
    try {
      const out = await readSellerDoorFacts(
        { result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 2000 },
        { env, createClient: () => { built += 1; throw new Error('a client was built'); } },
      );
      assert.deepEqual(out, { ok: false, skip: SKIP.RELAY_OFF });
    } finally {
      trap.restore();
    }
    assert.deepEqual(trap.seen, []);
    assert.equal(built, 0);
  });
}

test('relay off: the relay factory is not even asked, and the process env is read when none is given', async () => {
  let asked = 0;
  const saved = process.env.MERCHANT_DOOR_RELAY;
  delete process.env.MERCHANT_DOOR_RELAY;
  try {
    const out = await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 2000 },
      { relayFetchFromEnv: () => { asked += 1; return null; } });
    assert.equal(out.skip, SKIP.RELAY_OFF);
    assert.equal(asked, 0);
  } finally {
    if (saved === undefined) delete process.env.MERCHANT_DOOR_RELAY; else process.env.MERCHANT_DOOR_RELAY = saved;
  }
});

test('relay on without a valid URL: the factory refuses, the read never falls back to a direct fetch', async () => {
  const trap = trapNetwork();
  try {
    const out = await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 2000 },
      { env: { MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: 'http://not-https.invalid' } });
    assert.deepEqual(out, { ok: false, skip: SKIP.RELAY_UNAVAILABLE });
  } finally {
    trap.restore();
  }
  assert.deepEqual(trap.seen, []);
});

test('relay on but no relay fetch to be had: nothing is built and nothing is read', async () => {
  let built = 0;
  const out = await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 2000 },
    { env: RELAY_ON, relayFetchFromEnv: () => null, createClient: () => { built += 1; return {}; } });
  assert.deepEqual(out, { ok: false, skip: SKIP.RELAY_OFF });
  assert.equal(built, 0);
});

test('the client is built door-only: its one transport is the fenced relay fetch, no token tier, no retry', async () => {
  const r = fakeRelay(storeHandlers());
  let options;
  const out = await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 2000 }, {
    env: RELAY_ON,
    relayFetchFromEnv: r.relayFetchFromEnv,
    createClient: (o) => {
      options = o;
      return {
        async discoverEndpoint() {
          // A client that tries to make more calls than a read needs is stopped at MAX_HOPS.
          for (let i = 0; i < doorFacts.MAX_HOPS + 2; i += 1) {
            await o.merchantFetchImpl(`https://${SELLER}/.well-known/ucp`, { method: 'GET', redirect: 'manual' })
              .then(() => 'sent', (e) => e.code);
          }
          return { status: 404, mcpEndpoint: undefined };
        },
      };
    },
  });
  assert.equal(out.ok, true);
  assert.equal(r.calls.length, doorFacts.MAX_HOPS);
  assert.equal(options.allowTokenTier, false);
  assert.equal(options.retryAttempts, 0);
  await assert.rejects(options.fetchImpl('https://anything.example-other.invalid/'), /no non-door fetch/);
  assert.equal(r.calls.length, doorFacts.MAX_HOPS);
});

// ── only a catalog result, read from its snapshot ──────────────────────────────────────────────────────────

test('only a result the lane parsed out of a catalog answer is a result: a copy, a look-alike or a string is not', async () => {
  const real = catalogResult();
  assert.equal(mark.isGlobalCatalogResult(real), true);
  const r = fakeRelay(storeHandlers());
  const pure = lane.catalogVariantToOffer({ id: PRODUCT_ID, url: `https://${SELLER}/products/${HANDLE}` },
    { id: VARIANT_ID, seller: { domain: SELLER } });
  for (const fake of [{ ...real }, JSON.parse(JSON.stringify(real)), pure, SELLER, `https://${SELLER}/`, null, { seller: { domain: SELLER } }]) {
    assert.equal(mark.isGlobalCatalogResult(fake), false);
    const out = await readSellerDoorFacts({ result: fake, brand: BRAND, market: 'US', budgetMs: 2000 },
      { env: RELAY_ON, relayFetchFromEnv: r.relayFetchFromEnv });
    assert.deepEqual(out, { ok: false, skip: SKIP.NOT_A_CATALOG_RESULT });
  }
  assert.deepEqual(r.calls, []);
});

test('the pure mapper marks nothing; an answer that is not a catalog answer yields no result', () => {
  const pure = lane.catalogVariantToOffer({ id: PRODUCT_ID }, { id: VARIANT_ID, seller: { domain: SELLER } });
  assert.equal(mark.isGlobalCatalogResult(pure), false);
  for (const answer of [null, { sent: false }, { sent: true, status: 500 }, { sent: true, status: 200, body: { error: { code: 1 } } }]) {
    assert.deepEqual(lane.catalogResultsFromAnswer(answer), []);
  }
});

test('the marker is the catalog lane\'s alone: a claim from another file throws', () => {
  assert.throws(() => mark.claimCatalogResultMarker(module), /catalog lane's alone/);
  assert.throws(() => mark.claimCatalogResultMarker(), /needs the claiming module/);
  // The lane itself, reloaded, claims again and still marks.
  const lanePath = require.resolve('../src/services/shopifyGlobalCatalogLane');
  delete require.cache[lanePath];
  const reloaded = require('../src/services/shopifyGlobalCatalogLane');
  assert.equal(mark.isGlobalCatalogResult(reloaded.catalogResultsFromAnswer(catalogAnswer([{
    id: PRODUCT_ID, variants: [{ id: VARIANT_ID, seller: { domain: SELLER } }] }]))[0]), true);
});

test('changing a result after it was marked does not redirect the read: the snapshot is read', async () => {
  const result = catalogResult();
  assert.ok(Object.isFrozen(result.seller));
  assert.throws(() => { result.seller.domain = 'evil.example-other.invalid'; }, TypeError);
  result.seller = { domain: 'evil.example-other.invalid' };
  result.variant_id = 'gid://shopify/ProductVariant/1';
  result.url = 'https://evil.example-other.invalid/products/x';
  const { out, calls } = await read(storeHandlers(), { result });
  assert.equal(out.ok, true);
  assert.equal(out.seller_host, SELLER);
  assert.ok(calls.every((c) => c.host === SELLER), JSON.stringify(calls.map((c) => c.host)));
  assert.deepEqual(calls[2].args.catalog.ids, [VARIANT_ID]);
  assert.equal(out.door_facts.brand_listed, true);
});

test('a result that names no readable seller host or variant is skipped', async () => {
  for (const result of [catalogResult({ domain: '' }), catalogResult({ domain: 'not a host' }), catalogResult({ domain: 'localhost' }),
    catalogResult({ variantId: 'not-a-variant' })]) {
    const { out, calls } = await read(storeHandlers(), { result });
    assert.ok([SKIP.NO_SELLER_HOST, SKIP.NOT_A_CATALOG_RESULT].includes(out.skip), JSON.stringify(out));
    assert.deepEqual(calls, []);
  }
});

for (const [name, input] of [
  ['an empty brand', { brand: '  ' }], ['a long brand', { brand: 'x'.repeat(201) }], ['a lower-case market', { market: 'us' }],
  ['a three-letter market', { market: 'USA' }], ['no budget', { budgetMs: null }], ['a tiny budget', { budgetMs: 50 }],
]) {
  test(`${name}: nothing is read`, async () => {
    const { out, calls } = await read(storeHandlers(), input);
    assert.equal(out.ok, false);
    assert.ok([SKIP.BAD_INPUT, SKIP.NO_BUDGET].includes(out.skip));
    assert.deepEqual(calls, []);
  });
}

// ── the fence, every hop ───────────────────────────────────────────────────────────────────────────────────

for (const host of ['metadata.google.internal', 'svc-abc.a.run.app', 'x.nip.io', '127.0.0.1', '10.0.0.8', '169.254.169.254']) {
  test(`a seller host that is never a merchant (${host}) is refused before the relay sees it, and before a client is built`, async () => {
    const r = fakeRelay(storeHandlers());
    let built = 0;
    const out = await readSellerDoorFacts({ result: catalogResult({ domain: host }), brand: BRAND, market: 'US', budgetMs: 2000 },
      { env: RELAY_ON, relayFetchFromEnv: r.relayFetchFromEnv, createClient: () => { built += 1; return {}; } });
    assert.equal(out.ok, false);
    assert.ok([SKIP.HOST_REFUSED, SKIP.NO_SELLER_HOST].includes(out.skip), out.skip);
    assert.deepEqual(r.calls, []);
    assert.equal(built, 0);
  });
}

test('the fenced fetch itself refuses every never-a-merchant hop, whatever the client asks for', async () => {
  const r = fakeRelay(storeHandlers());
  const refusals = [];
  await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 2000 }, {
    env: RELAY_ON,
    relayFetchFromEnv: r.relayFetchFromEnv,
    createClient: (o) => ({
      async discoverEndpoint() {
        for (const url of ['https://svc-abc.a.run.app/x', 'https://metadata.google.internal/x', 'http://shop.example-seller.invalid/x',
          'https://127.0.0.1/x', 'https://[::1]/x', 'https://user:pw@shop.example-seller.invalid/x']) {
          refusals.push(await o.merchantFetchImpl(url, { method: 'GET' }).then(() => 'sent', (e) => e.code));
        }
        return { status: 404 };
      },
    }),
  });
  assert.equal(refusals.length, 6);
  assert.ok(refusals.every((c) => typeof c === 'string' && c.startsWith('PIVOTA_SSRF')), JSON.stringify(refusals));
  assert.deepEqual(r.calls, []);
});

test('a hop that starts after the deadline inside one step is refused, and reaches no relay', async () => {
  let t = 5_000_000;
  const r = fakeRelay(storeHandlers());
  const codes = [];
  await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 1000 }, {
    env: RELAY_ON,
    relayFetchFromEnv: r.relayFetchFromEnv,
    now: () => t,
    createClient: (o) => ({
      async discoverEndpoint() {
        codes.push(await o.merchantFetchImpl(`https://${SELLER}/.well-known/ucp`, { method: 'GET' }).then(() => 'sent', (e) => e.code));
        t += 5_000;
        codes.push(await o.merchantFetchImpl(`https://${SELLER}/.well-known/ucp`, { method: 'GET' }).then(() => 'sent', (e) => e.code));
        return { status: 404 };
      },
    }),
  });
  assert.deepEqual(codes, ['sent', 'PIVOTA_RELAY_TIMEOUT']);
  assert.equal(r.calls.length, 1);
});

for (const endpoint of ['https://svc-abc.a.run.app/mcp', 'http://shop.example-seller.invalid/api/ucp/mcp', 'https://[::1]/mcp',
  'https://127.0.0.1/mcp', 'https://user:pw@shop.example-seller.invalid/mcp', 'https://metadata.google.internal/mcp']) {
  test(`an MCP endpoint the profile names (${endpoint}) is fenced on its own hop`, async () => {
    const { out, calls } = await read(storeHandlers({ profile: envelope(200, profile(endpoint)) }));
    assert.deepEqual(out, { ok: false, skip: SKIP.HOST_REFUSED });
    assert.deepEqual(calls.map((c) => c.host), [SELLER], 'only the profile hop reached the relay');
  });
}

for (const [seller, endpointHost, onSeller] of [
  [SELLER, SELLER, true],
  [SELLER, 'api.example-seller.invalid', true],
  [SELLER, 'example-seller.invalid', true],
  [SELLER, 'mcp.shop.example-seller.invalid', true],
  [SELLER, 'example-other.invalid', false],
  [SELLER, 'example-seller.invalid.example-other.invalid', false],
  [SELLER, 'notexample-seller.invalid', false],
  ['example.myshopify.com', 'example.myshopify.com', true],
  ['example.myshopify.com', 'other-example.myshopify.com', false],
  // Unlisted registry suffixes with a generic second-level label: only the seller's exact host.
  ['example.com.co', 'other-example.com.co', false],
  ['example.com.pl', 'other-example.com.pl', false],
  ['example.co.ke', 'other-example.co.ke', false],
  ['example.com.co', 'example.com.co', true],
  ['example.myshopify.com', 'myshopify.com', false],
  // The verified-wrong cases: a tenant of a shared host, and a registry suffix.
  ['example.vercel.app', 'other-example.vercel.app', false],
  ['example.vercel.app', 'example.vercel.app', true],
  ['example.vercel.app', 'api.example.vercel.app', true],
  ['example.com.ar', 'other-example.com.ar', false],
  ['example.com.ar', 'api.example.com.ar', true],
  ['www.example.com.ar', 'example.com.ar', true],
  ['shop.example.com.vn', 'other-example.com.vn', false],
  ['shop.example.org.uk', 'other-example.org.uk', false],
  ['example.github.io', 'other-example.github.io', false],
  // A seller host that is itself a shared suffix has no registrable name of its own: only the exact host.
  ['myshopify.com', 'other-example.myshopify.com', false],
  ['myshopify.com', 'myshopify.com', true],  // no registrable name of its own: only its exact host
  ['vercel.app', 'example.vercel.app', false],
]) {
  test(`an MCP endpoint on ${endpointHost} for seller ${seller}: ${onSeller ? 'read' : 'skipped'}`, async () => {
    const handlers = storeHandlers({ profile: envelope(200, profile(`https://${endpointHost}/api/ucp/mcp`)) });
    const { out, calls } = await read(handlers, { result: catalogResult({ domain: seller }) });
    if (onSeller) {
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(calls.length, 3);
    } else {
      assert.deepEqual(out, { ok: false, skip: SKIP.ENDPOINT_OFF_SELLER });
      assert.equal(calls.length, 1);
    }
  });
}

test('the relay\'s own public-only refusal is a skip, not a fact', async () => {
  const { out } = await read(storeHandlers({ profile: relayError('PIVOTA_SSRF_REFUSED', 403) }));
  assert.deepEqual(out, { ok: false, skip: SKIP.HOST_REFUSED });
});

test('a relay that is unavailable is a skip, not a store that did not answer', async () => {
  for (const answer of [{ status: 503, body: 'Service Unavailable' }, { status: 401, body: '' },
    relayError('PIVOTA_RELAY_BAD_REQUEST', 400)]) {
    const { out } = await read(storeHandlers({ profile: answer }));
    assert.deepEqual(out, { ok: false, skip: SKIP.RELAY_UNAVAILABLE });
  }
});

for (const status of [301, 302, 307, 308, 401, 403, 400, 405, 429, 500, 503]) {
  test(`a profile answered ${status} says nothing about the store's door: a skip, and nothing more is read`, async () => {
    const headers = status < 400 ? [['location', 'https://elsewhere.example-other.invalid/.well-known/ucp']] : undefined;
    const { out, calls } = await read(storeHandlers({ profile: envelope(status, '', headers) }));
    assert.deepEqual(out, { ok: false, skip: SKIP.DOOR_ERROR });
    assert.deepEqual(calls.map((c) => c.host), [SELLER], 'not followed, and nothing after it');
  });
}

test('a redirect on a tool call is refused, never taken, and is a skip', async () => {
  const { out, calls } = await read(storeHandlers({
    search_catalog: envelope(307, '', [['location', 'https://elsewhere.example-other.invalid/mcp']]),
  }));
  assert.deepEqual(out, { ok: false, skip: SKIP.DOOR_ERROR });
  assert.ok(calls.every((c) => c.host === SELLER));
});

// ── a transient fault is a skip, never a null (the reviewer's probes first) ────────────────────────────────

test('probe: a 429 on search_catalog is a skip, nothing to send', async () => {
  const { out } = await read(storeHandlers({ search_catalog: envelope(429, 'slow down') }));
  assert.deepEqual(out, { ok: false, skip: SKIP.DOOR_ERROR });
});

test('probe: a 503 on lookup_catalog is a skip, nothing to send', async () => {
  const { out } = await read(storeHandlers({ lookup_catalog: envelope(503, 'down') }));
  assert.deepEqual(out, { ok: false, skip: SKIP.DOOR_ERROR });
});

test('probe: a relay PIVOTA_RELAY_UPSTREAM fault on any hop is a skip', async () => {
  for (const key of ['profile', 'search_catalog', 'lookup_catalog']) {
    const { out } = await read(storeHandlers({ [key]: relayError('PIVOTA_RELAY_UPSTREAM') }));
    assert.deepEqual(out, { ok: false, skip: SKIP.DOOR_ERROR }, key);
  }
});

test('every other transient fault, on every hop, is a skip', async () => {
  const faults = [envelope(500, 'oops'), envelope(502, 'bad gateway'), envelope(429, 'x'), relayError('ECONNRESET'),
    relayError('ENOTFOUND'), relayError('ERR_TLS_CERT_ALTNAME_INVALID'), relayError('PIVOTA_SIZE_CAP'),
    relayError('PIVOTA_RELAY_TIMEOUT', 504)];
  for (const key of ['profile', 'search_catalog', 'lookup_catalog']) {
    for (const fault of faults) {
      const { out } = await read(storeHandlers({ [key]: fault }));
      assert.equal(out.ok, false, `${key} ${fault.body}`);
      assert.ok([SKIP.DOOR_ERROR, SKIP.BUDGET_EXHAUSTED].includes(out.skip), `${key}: ${out.skip}`);
    }
  }
});

// ── the facts ──────────────────────────────────────────────────────────────────────────────────────────────

test('every live fact, from the seller\'s own door, through the relay', async () => {
  const before = Date.now();
  const { out, calls } = await read(storeHandlers());
  assert.equal(out.ok, true);
  assert.equal(out.seller_host, SELLER);
  const { read_at: readAt, ...facts } = out.door_facts;
  assert.deepEqual(facts, { store_answered: true, currency: 'USD', brand_listed: true, brand_in_stock: true });
  assert.ok(Date.parse(readAt) >= before - 5 && /Z$/.test(readAt));
  assert.deepEqual(calls.map((c) => [c.host, c.method, c.tool]), [
    [SELLER, 'GET', null], [SELLER, 'POST', 'search_catalog'], [SELLER, 'POST', 'lookup_catalog']]);
  assert.ok(calls.every((c) => c.hopUrl === `${RELAY}/v1/fetch`));
  assert.ok(calls.every((c) => c.timeout_ms > 0 && c.timeout_ms <= 2000), JSON.stringify(calls.map((c) => c.timeout_ms)));
  assert.equal(calls[1].args.catalog.query, BRAND);
  assert.deepEqual(calls[1].args.catalog.pagination, { limit: doorFacts.SEARCH_PAGE_LIMIT });
  assert.deepEqual(calls[2].args.catalog, { ids: [VARIANT_ID], context: { address_country: 'US' } });
});

test('the market is asked for, and the currency is the door\'s own answer (the backend compares it)', async () => {
  const { out, calls } = await read(storeHandlers({ lookup_catalog: envelope(200, toolAnswer(lookupPayload({ currency: 'usd' }))) }), { market: 'SG' });
  assert.equal(calls[2].args.catalog.context.address_country, 'SG');
  assert.equal(out.door_facts.currency, 'USD');
});

test('the brand is not listed when the door\'s own completed search does not return the catalog\'s product', async () => {
  const last = { has_next_page: false };
  const other = { ...searchPayload([{ id: 'gid://shopify/Product/1', handle: 'something-else', variants: [] }]), pagination: last };
  const { out } = await read(storeHandlers({ search_catalog: envelope(200, toolAnswer(other)) }));
  assert.equal(out.door_facts.brand_listed, false);
  const empty = await read(storeHandlers({ search_catalog: envelope(200, toolAnswer({ ...searchPayload([]), pagination: last })) }));
  assert.equal(empty.out.door_facts.brand_listed, false);
});

test('the brand is listed by the product handle when the door names the product another way', async () => {
  const byHandle = searchPayload([{ id: 'gid://shopify/Product/42', handle: HANDLE.toUpperCase(), variants: [] }]);
  const { out } = await read(storeHandlers({ search_catalog: envelope(200, toolAnswer(byHandle)) }));
  assert.equal(out.door_facts.brand_listed, true);
});

test('a 200 answer that parsed but did not say is null, not false', async () => {
  for (const answer of [envelope(200, { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Tool not found' }] } }),
    envelope(200, { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'x' } }), envelope(200, 'not json'),
    envelope(200, toolAnswer({ nothing: true }))]) {
    const { out } = await read(storeHandlers({ search_catalog: answer }));
    assert.equal(out.ok, true);
    assert.equal(out.door_facts.brand_listed, null, JSON.stringify(answer));
  }
});

test('a variant the door does not return is not in stock and has no currency', async () => {
  const { out } = await read(storeHandlers({ lookup_catalog: envelope(200, toolAnswer(lookupPayload({ variantId: 'gid://shopify/ProductVariant/1' }))) }));
  assert.equal(out.door_facts.brand_in_stock, false);
  assert.equal(out.door_facts.currency, null);
});

test('out of stock is false; no availability field is null', async () => {
  const sold = await read(storeHandlers({ lookup_catalog: envelope(200, toolAnswer(lookupPayload({ available: false }))) }));
  assert.equal(sold.out.door_facts.brand_in_stock, false);
  const silent = toolAnswer({ products: [{ id: PRODUCT_ID, variants: [{ id: VARIANT_ID, price: { amount: 1, currency: 'USD' } }] }] });
  const unknown = await read(storeHandlers({ lookup_catalog: envelope(200, silent) }));
  assert.equal(unknown.out.door_facts.brand_in_stock, null);
  assert.equal(unknown.out.door_facts.currency, 'USD');
});

test('a door that has no UCP door, or names no MCP endpoint, is store_answered false and nothing more is read', async () => {
  for (const profileAnswer of [envelope(404, 'no'), envelope(410, 'gone'), envelope(200, { ucp: { services: {} } })]) {
    const { out, calls } = await read(storeHandlers({ profile: profileAnswer }));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual({ ...out.door_facts, read_at: null },
      { store_answered: false, currency: null, brand_listed: null, brand_in_stock: null, read_at: null });
    assert.equal(calls.length, 1);
  }
});

// ── the search, paged ──────────────────────────────────────────────────────────────────────────────────────

const OTHER = (n) => ({ id: `gid://shopify/Product/${n}`, handle: `other-${n}`, variants: [] });
const fullPage = (start) => Array.from({ length: doorFacts.SEARCH_PAGE_LIMIT }, (_, i) => OTHER(start + i));

function pagedSearch(pages) {
  let n = 0;
  const seen = [];
  return {
    seen,
    handler: ({ body }) => {
      seen.push(body.params.arguments.catalog.pagination);
      const page = pages[Math.min(n, pages.length - 1)];
      n += 1;
      return envelope(200, toolAnswer(page));
    },
  };
}

test('the result\'s product on page 2 is listed: the next page is asked for with the cursor', async () => {
  const s = pagedSearch([
    { products: fullPage(1), pagination: { has_next_page: true, cursor: 'c2' } },
    { products: [OTHER(99), { id: PRODUCT_ID, handle: HANDLE }], pagination: { has_next_page: false } },
  ]);
  const { out } = await read(storeHandlers({ search_catalog: s.handler }));
  assert.equal(out.door_facts.brand_listed, true);
  assert.deepEqual(s.seen, [{ limit: doorFacts.SEARCH_PAGE_LIMIT }, { limit: doorFacts.SEARCH_PAGE_LIMIT, cursor: 'c2' }]);
});

test('a search that completes without the product is false (only an explicit has_next_page false completes it)', async () => {
  for (const pages of [
    [{ products: [OTHER(1)], pagination: { has_next_page: false } }],
    [{ products: fullPage(1), pagination: { has_next_page: false } }],
    [{ products: fullPage(1), pagination: { has_next_page: true, next_cursor: 'c2' } },
      { products: fullPage(60), pagination: { has_next_page: true, end_cursor: 'c3' } },
      { products: [OTHER(200)], pagination: { has_next_page: false } }],
  ]) {
    const { out } = await read(storeHandlers({ search_catalog: pagedSearch(pages).handler }));
    assert.equal(out.door_facts.brand_listed, false, JSON.stringify(pages.map((p) => p.pagination)));
  }
});

test('a search left incomplete is a skip, never false', async () => {
  for (const pages of [
    // more pages after the third
    [{ products: fullPage(1), pagination: { has_next_page: true, cursor: 'a' } },
      { products: fullPage(60), pagination: { has_next_page: true, cursor: 'b' } },
      { products: fullPage(120), pagination: { has_next_page: true, cursor: 'c' } }],
    // a full page with no way to the next
    [{ products: fullPage(1) }],
    [{ products: [OTHER(1)], pagination: { has_next_page: true } }],
    // no paging information at all, even a short page: a door may cap its own page size
    [{ products: [OTHER(1)] }],
    [{ products: [] }],
    [{ products: [OTHER(1)], pagination: {} }],
  ]) {
    const { out } = await read(storeHandlers({ search_catalog: pagedSearch(pages).handler }));
    assert.deepEqual(out, { ok: false, skip: SKIP.SEARCH_INCOMPLETE });
  }
});

test('the budget running out between pages is a skip', BUDGET_TEST, async () => {
  let calls = 0;
  const handler = () => {
    calls += 1;
    if (calls === 1) return envelope(200, toolAnswer({ products: fullPage(1), pagination: { has_next_page: true, cursor: 'c2' } }));
    return new Promise(() => {});
  };
  const { out } = await read(storeHandlers({ search_catalog: handler }), { budgetMs: 400 });
  assert.deepEqual(out, { ok: false, skip: SKIP.BUDGET_EXHAUSTED });
});

test('a non-200 on a later page is a skip', async () => {
  let calls = 0;
  const handler = () => {
    calls += 1;
    return calls === 1
      ? envelope(200, toolAnswer({ products: fullPage(1), pagination: { has_next_page: true, cursor: 'c2' } }))
      : envelope(503, 'down');
  };
  const { out } = await read(storeHandlers({ search_catalog: handler }));
  assert.deepEqual(out, { ok: false, skip: SKIP.DOOR_ERROR });
});

const { sellerRegistrableHost, SELLER_SUFFIXES } = require('../src/services/liveLane/sellerRegistrableHost');

for (const [host, reg] of [
  ['shop.example-seller.invalid', 'example-seller.invalid'],
  ['www.Shop.Example-Seller.invalid.', 'example-seller.invalid'],
  ['example.vercel.app', 'example.vercel.app'],
  ['api.example.vercel.app', 'example.vercel.app'],
  ['example.com.ar', 'example.com.ar'],
  ['www.example.com.ar', 'example.com.ar'],
  ['shop.example.com.ar', 'example.com.ar'],
  ['www.example.com.vn', 'example.com.vn'],
  ['shop.example.org.uk', 'example.org.uk'],
  ['example.github.io', 'example.github.io'],
  ['example.myshopify.com', 'example.myshopify.com'],
  ['myshopify.com', null], ['vercel.app', null], ['com.ar', null], ['co.uk', null],
  ['www.vercel.app', null], ['www.com.ar', null],
  ['example.com.pe', null], ['192.0.2.10', null], ['localhost', null], ['', null], ['a..b', null],
  // Generic second-level labels under a suffix SELLER_SUFFIXES does not list: no registrable name (as the backend).
  ['example.com.co', null], ['shop.example.com.co', null], ['example.com.pl', null], ['example.co.ke', null],
]) {
  test(`sellerRegistrableHost(${JSON.stringify(host)}) is ${JSON.stringify(reg)}`, () => {
    assert.equal(sellerRegistrableHost(host), reg);
  });
}

test('SELLER_SUFFIXES holds the platforms and registries the backend\'s seller key knows', () => {
  for (const s of ['myshopify.com', 'vercel.app', 'github.io', 'com.ar', 'com.vn', 'org.uk', 'co.uk', 'com.au']) {
    assert.equal(SELLER_SUFFIXES.has(s), true, s);
  }
});

// The shared registrableBase (seller identity, attribution, dedupe and cache keys read it) is left exactly as it was
// at this branch's base (9d5a5b68b). A deliberate change to that shared file belongs in its own PR, not in the live lane:
// a future PR that changes offerSellerIdentity.js updates this pin deliberately, in that PR.
const OFFER_SELLER_IDENTITY_SHA256_AT_BASE = '39a01aad8ae724ad2311807b738ec4ff03c8935ab534e18875fed4cf4fe5a567';

test('only the live lane calls sellerRegistrableHost, and the shared registrableBase file is unchanged', () => {
  const crypto = require('node:crypto');
  const bytes = fs.readFileSync(path.join(ROOT, 'src/services/offerSellerIdentity.js'));
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), OFFER_SELLER_IDENTITY_SHA256_AT_BASE);
  const callers = [];
  for (const root of ['src', 'mcp-server/src', 'safety-kernel/src', 'connectors', 'scripts', 'jobs']) {
    for (const file of runtimeFiles(path.join(ROOT, root))) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      if (/sellerRegistrableHost/.test(fs.readFileSync(file, 'utf8'))) callers.push(rel);
    }
  }
  // liveListingRules: the live lane's seller key for lane-pointers is this domain, when that backend rule agrees.
  assert.deepEqual(callers.sort(), ['src/services/liveLane/liveListingRules.js', 'src/services/liveLane/sellerDoorFacts.js',
    'src/services/liveLane/sellerRegistrableHost.js']);
  assert.ok(callers.every((rel) => rel.startsWith('src/services/liveLane/')));
  const door = fs.readFileSync(path.join(ROOT, 'src/services/liveLane/sellerDoorFacts.js'), 'utf8');
  assert.equal(/registrableBase|offerSellerIdentity/.test(door.replace(/\/\*[\s\S]*?\*\//g, '')), false,
    'the door read uses the live lane\'s own function, not the shared one');
});

test('the paging shapes the reader accepts', () => {
  assert.deepEqual(doorFacts.paginationOf({}), { hasNext: undefined, cursor: null });
  assert.deepEqual(doorFacts.paginationOf({ pagination: { has_next_page: true, cursor: 'x' } }), { hasNext: true, cursor: 'x' });
  assert.deepEqual(doorFacts.paginationOf({ catalog: { pagination: { next_cursor: 'y' } } }), { hasNext: undefined, cursor: 'y' });
  assert.equal(doorFacts.MAX_HOPS, 2 + doorFacts.MAX_SEARCH_PAGES);
});

// ── the budget ─────────────────────────────────────────────────────────────────────────────────────────────

test('a door that never answers is cut at the caller\'s budget, and that is a skip', BUDGET_TEST, async () => {
  const started = Date.now();
  const { out } = await read(storeHandlers({ search_catalog: () => new Promise(() => {}) }), { budgetMs: 300 });
  const took = Date.now() - started;
  assert.deepEqual(out, { ok: false, skip: SKIP.BUDGET_EXHAUSTED });
  assert.ok(took < 1500, `took ${took} ms`);
});

test('each hop is given only what is left of the budget, and the whole read is capped', BUDGET_TEST, async () => {
  const { calls } = await read(storeHandlers(), { budgetMs: 60_000 });
  assert.ok(calls.every((c) => c.timeout_ms <= doorFacts.MAX_BUDGET_MS));
  assert.ok(calls[2].timeout_ms <= calls[0].timeout_ms);
});

test('the deadline stops a hop that starts after it', BUDGET_TEST, async () => {
  let t = 1_000_000;
  const r = fakeRelay(storeHandlers({ profile: () => { t += 10_000; return envelope(200, profile()); } }));
  const out = await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 1000 },
    { env: RELAY_ON, relayFetchFromEnv: r.relayFetchFromEnv, now: () => t });
  assert.deepEqual(out, { ok: false, skip: SKIP.BUDGET_EXHAUSTED });
  assert.equal(r.calls.length, 1);
});

// ── the full checks ────────────────────────────────────────────────────────────────────────────────────────

// The backend's evidence `source` shape (services/seller_admission/agent_admission.py source_ok): no '%'.
const SOURCE_TOKEN_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const SOURCE_LINK_RE = /^https?:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._~/-]*)?$/;
const sourceOk = (s) => SOURCE_TOKEN_RE.test(s) || (s.length <= 512 && SOURCE_LINK_RE.test(s));

test('with no checkout answer, every full check is unreadable (held), never not found', () => {
  const out = gatherSellerFullChecks({ now: () => Date.parse('2026-11-29T08:31:00Z') });
  assert.deepEqual(Object.keys(out), ['legal_identity', 'contact', 'shipping_policy', 'returns_policy']);
  for (const c of Object.values(out)) {
    assert.equal(c.found, null);
    assert.ok(sourceOk(c.source), c.source);
    assert.equal(c.read_at, '2026-11-29T08:31:00.000Z');
  }
});

test('a checkout\'s policy links are read; legal identity and contact are never exposed', () => {
  const checkout = {
    id: 'chk_1',
    links: [
      { type: 'privacy_policy', url: `https://${SELLER}/policies/privacy-policy` },
      { type: 'terms_of_service', url: `https://${SELLER}/policies/terms-of-service` },
      { type: 'shipping_policy', url: `https://${SELLER.toUpperCase()}/policies/shipping-policy?locale=en#top` },
      { type: 'refund_policy', url: `https://${SELLER}/policies/refund-policy` },
    ],
  };
  const out = gatherSellerFullChecks({ checkoutAnswer: checkout });
  assert.deepEqual(out.shipping_policy.found, true);
  assert.equal(out.shipping_policy.source, `https://${SELLER}/policies/shipping-policy`);
  assert.equal(out.returns_policy.source, `https://${SELLER}/policies/refund-policy`);
  assert.equal(out.legal_identity.found, null);
  assert.equal(out.contact.found, null);
  for (const c of Object.values(out)) assert.ok(sourceOk(c.source), c.source);
  // The checkout may come wrapped.
  assert.equal(gatherSellerFullChecks({ checkoutAnswer: { checkout } }).returns_policy.found, true);
});

test('a link the backend could not take as evidence is not used, and nothing is ever false', () => {
  for (const url of ['http://shop.example-seller.invalid/policies/refund', 'https://user:pw@shop.example-seller.invalid/p',
    'https://shop.example-seller.invalid:8443/p', 'not a url', `https://${SELLER}/${'a'.repeat(600)}`, 'javascript:alert(1)',
    `https://${SELLER}/pages/jane%40example.test`, `https://${SELLER}/p%3Femail%3Dx`]) {
    const out = gatherSellerFullChecks({ checkoutAnswer: { links: [{ type: 'refund_policy', url }] } });
    assert.equal(out.returns_policy.found, null, url);
  }
  for (const answer of [null, 'x', { links: 'x' }, { links: [null, 1, { type: 1 }] }]) {
    for (const c of Object.values(gatherSellerFullChecks({ checkoutAnswer: answer }))) assert.notEqual(c.found, false);
  }
  assert.equal(evidenceLink(`https://${SELLER}`), `https://${SELLER}/`);
});

// ── the backend client ─────────────────────────────────────────────────────────────────────────────────────

const BACKEND = 'https://backend.example-backend.invalid';
const KEY_HEADERS = { 'X-API-Key': 'ak_live_gateway_test_key' };
const DECISION_TOKEN = 'D'.repeat(43);

function backend(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const a = typeof answer === 'function' ? await answer(url, init, calls.length) : answer;
    return { status: a.status, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) };
  };
  return { fetchImpl, calls };
}

async function doorRead(handlers = storeHandlers()) {
  const { out } = await read(handlers);
  assert.equal(out.ok, true);
  return out;
}

const DECISION = { show: true, tier: 'verified_retailer', reason: 'live_checks_passed', checks_stage: 'live', mode: 'on', written: true };

function client(b, extra = {}) {
  return createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl, ...extra });
}

test('the mode read: a GET with the gateway\'s key and no body; only exactly {mode, live_check_fail_action} is a mode', async () => {
  const b = backend({ status: 200, body: { mode: 'report', live_check_fail_action: 'refuse' } });
  assert.deepEqual(await client(b).readMode(), { kind: KIND.MODE, mode: 'report', live_check_fail_action: 'refuse' });
  const [call] = b.calls;
  assert.deepEqual([call.url, call.init.method, call.init.body, call.init.redirect], [`${BACKEND}${MODE_PATH}`, 'GET', undefined, 'error']);
  assert.equal(call.init.headers['X-API-Key'], KEY_HEADERS['X-API-Key']);
  for (const body of [{ mode: 'off', live_check_fail_action: 'refuse' }, { mode: 'report' }, { mode: 'report', live_check_fail_action: 'x' },
    { mode: 'report', live_check_fail_action: 'refuse', counts: 3 }, [], 'report']) {
    assert.deepEqual(await client(backend({ status: 200, body })).readMode(), { kind: KIND.NO_DECISION, code: 'malformed', http_status: 200 }, JSON.stringify(body));
  }
  assert.deepEqual(await client(backend({ status: 404, body: {} })).readMode(), { kind: KIND.OFF });
  assert.equal((await client(backend({ status: 503, body: {} })).readMode()).code, 'http_status');
});

test('the live admission call may require report: sent as require_mode, and a 409 is mode_mismatch', async () => {
  const dr = await doorRead();
  const b = backend({ status: 409, body: { detail: { error: 'mode_mismatch' } } });
  assert.deepEqual(await client(b).liveAdmission({ requestId: 'req_0001', doorRead: dr, requireMode: 'report' }),
    { kind: KIND.NO_DECISION, code: 'mode_mismatch', http_status: 409 });
  assert.equal(b.calls[0].body.require_mode, 'report');
  assert.equal((await client(b).liveAdmission({ requestId: 'req_0001', doorRead: dr })).code, 'http_status', 'without require_mode a 409 is no mode answer');
  for (const requireMode of [undefined, 'on', '', null]) {
    const b2 = backend({ status: 200, body: { ...DECISION, decision_token: DECISION_TOKEN } });
    await client(b2).liveAdmission({ requestId: 'req_0001', doorRead: dr, requireMode });
    assert.equal('require_mode' in b2.calls[0].body, false, String(requireMode));
  }
});

test('the live admission call: the gateway\'s own key, and exactly what the door read collected', async () => {
  const b = backend({ status: 200, body: { ...DECISION, decision_token: DECISION_TOKEN } });
  const logs = [];
  const c = createSellerAdmissionClient({ baseUrl: `${BACKEND}/`, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl,
    logger: { info: (f) => logs.push(f), warn: (f) => logs.push(f) } });
  const dr = await doorRead();
  const out = await c.liveAdmission({ requestId: 'req_0001', doorRead: dr });
  assert.deepEqual(out, { kind: KIND.DECISION, ...DECISION });
  assert.equal('decision_token' in out, false, 'the token stays inside the client');
  const [call] = b.calls;
  assert.equal(call.url, `${BACKEND}${LIVE_PATH}`);
  assert.equal(call.init.headers['X-API-Key'], KEY_HEADERS['X-API-Key']);
  assert.equal(call.init.redirect, 'error');
  assert.deepEqual(call.body, {
    request_id: 'req_0001', market: 'US', seller_host: SELLER, brand: BRAND,
    door_facts: { ...dr.door_facts },
  });
  const logged = JSON.stringify(logs);
  for (const value of [SELLER, BRAND, 'ak_live', 'USD', DECISION_TOKEN]) assert.equal(logged.includes(value), false, value);
});

test('the client sends only a door read\'s own answer: a copy, a skip or a changed answer is not a door read', async () => {
  const b = backend({ status: 200, body: DECISION });
  const c = client(b);
  const dr = await doorRead();
  for (const fake of [{ ...dr }, JSON.parse(JSON.stringify(dr)), { ok: false, skip: 'relay_off' }, null, SELLER]) {
    assert.deepEqual(await c.liveAdmission({ requestId: 'req_0001', doorRead: fake }), { kind: KIND.NO_DECISION, code: 'bad_input' });
  }
  dr.seller_host = 'evil.example-other.invalid';
  dr.door_facts.brand_listed = true;
  dr.door_facts.currency = 'EUR';
  await c.liveAdmission({ requestId: 'req_0001', doorRead: dr });
  assert.equal(b.calls.length, 1);
  assert.equal(b.calls[0].body.seller_host, SELLER, 'the host comes from the read, not from the object\'s fields');
  assert.equal(b.calls[0].body.door_facts.currency, 'USD');
});

test('the full checks go only for an admission this client returned, with its decision token', async () => {
  const b = backend((url) => (url.endsWith(LIVE_PATH)
    ? { status: 200, body: { ...DECISION, decision_token: DECISION_TOKEN } }
    : { status: 200, body: { ...DECISION, show: false, reason: 'full_check_unreadable', checks_stage: null } }));
  const c = client(b);
  const admission = await c.liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() });
  const checks = gatherSellerFullChecks({});
  const out = await c.fullChecks({ requestId: 'req_0001', admission, fullChecks: checks });
  assert.equal(out.kind, KIND.DECISION);
  const sent = b.calls[1];
  assert.equal(sent.url, `${BACKEND}${FULL_PATH}`);
  assert.deepEqual({ ...sent.body, full_checks: Object.keys(sent.body.full_checks) }, {
    request_id: 'req_0001', market: 'US', seller_host: SELLER, brand: BRAND,
    full_checks: ['legal_identity', 'contact', 'shipping_policy', 'returns_policy'], decision_token: DECISION_TOKEN,
  });
  for (const fake of [{ ...admission }, JSON.parse(JSON.stringify(admission)), DECISION]) {
    assert.deepEqual(await c.fullChecks({ requestId: 'req_0001', admission: fake, fullChecks: checks }),
      { kind: KIND.NO_DECISION, code: 'no_admission_token' });
  }
  assert.equal(b.calls.length, 2);
});

test('a decision with no token (served, held, report) carries no admission', async () => {
  for (const body of [DECISION, { ...DECISION, mode: 'report', show: false, decision_token: DECISION_TOKEN }]) {
    const b = backend((url) => ({ status: 200, body }));
    const c = client(b);
    const decision = await c.liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() });
    assert.deepEqual(await c.fullChecks({ requestId: 'req_0001', admission: decision, fullChecks: gatherSellerFullChecks({}) }),
      { kind: KIND.NO_DECISION, code: 'no_admission_token' });
    assert.equal(b.calls.length, 1);
  }
});

test('404 is the backend switch off', async () => {
  const b = backend({ status: 404, body: { status: 404, error: { code: 'NOT_FOUND' }, detail: 'Not Found' } });
  assert.deepEqual(await client(b).liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() }), { kind: KIND.OFF });
});

for (const status of [400, 401, 403, 409, 413, 429, 500, 502, 503]) {
  test(`HTTP ${status} is no decision, read from the status and not the wrapped body`, async () => {
    // A wrapped error body that LOOKS like a decision must not be read as one.
    const b = backend({ status, body: { status, error: { code: 'X' }, detail: { error: 'no_decision' }, ...DECISION } });
    const out = await client(b).liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() });
    assert.deepEqual(out, { kind: KIND.NO_DECISION, code: 'http_status', http_status: status });
  });
}

test('a malformed 200 is no decision', async () => {
  for (const body of ['not json', {}, { ...DECISION, show: 'true' }, { ...DECISION, tier: 'trusted' }, { ...DECISION, mode: 'off' },
    { ...DECISION, checks_stage: 'partial' }, { ...DECISION, reason: 'Has Spaces' }, { ...DECISION, decision_token: 'short' }]) {
    const b = backend({ status: 200, body });
    assert.equal((await client(b).liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() })).kind, KIND.NO_DECISION, JSON.stringify(body));
  }
});

test('show is true only in the backend\'s `on` mode', async () => {
  const b = backend({ status: 200, body: { ...DECISION, mode: 'report' } });
  const out = await client(b).liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() });
  assert.equal(out.kind, KIND.DECISION);
  assert.equal(out.show, false);
});

test('a timeout and a transport fault are no decision', BUDGET_TEST, async () => {
  const hang = backend((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => {
    const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
  })));
  const slow = client(hang, { timeoutMs: 60 });
  assert.deepEqual(await slow.liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() }), { kind: KIND.NO_DECISION, code: 'timeout' });
  const broken = backend(() => { throw new Error('ECONNRESET'); });
  assert.deepEqual(await client(broken).liveAdmission({ requestId: 'req_0001', doorRead: await doorRead() }),
    { kind: KIND.NO_DECISION, code: 'transport' });
});

test('no service key, no base URL or bad input: nothing is sent', async () => {
  const b = backend({ status: 200, body: DECISION });
  const dr = await doorRead();
  const noKey = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => null, fetchImpl: b.fetchImpl });
  assert.deepEqual(await noKey.liveAdmission({ requestId: 'req_0001', doorRead: dr }), { kind: KIND.NO_DECISION, code: 'no_service_key' });
  const noBase = createSellerAdmissionClient({ baseUrl: '', authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
  assert.equal((await noBase.liveAdmission({ requestId: 'req_0001', doorRead: dr })).code, 'unconfigured');
  const c = client(b);
  for (const requestId of ['has space', '', null]) {
    assert.deepEqual(await c.liveAdmission({ requestId, doorRead: dr }), { kind: KIND.NO_DECISION, code: 'bad_input' });
  }
  assert.equal((await c.fullChecks({ requestId: 'req_0001', admission: {}, fullChecks: { contact: {} } })).kind, KIND.NO_DECISION);
  assert.deepEqual(b.calls, []);
});

// ── the wiring: modules only ───────────────────────────────────────────────────────────────────────────────

function* runtimeFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* runtimeFiles(full);
    else if (entry.isFile() && /\.(c|m)?[jt]s$/.test(entry.name)) yield full;
  }
}

// The liveLane modules a file loads: require, require.resolve, import() and import/export ... from, by a path that names
// the folder or by a relative path that lands in it (a file of the folder naming its neighbour './x').
const LIVE_LANE_DIR = 'src/services/liveLane';
function liveLaneImports(src, rel) {
  const names = new Set();
  const specifiers = [
    ...src.matchAll(/\b(?:require(?:\.resolve)?|import)\s*\(\s*['"`]([^'"`]+)['"`]/g),
    ...src.matchAll(/\b(?:from|import)\s*['"]([^'"]+)['"]/g),
  ].map((m) => m[1]);
  for (const spec of specifiers) {
    const at = spec.startsWith('.') ? path.posix.join(path.posix.dirname(rel), spec) : spec;
    const i = at.indexOf('liveLane/');
    if (i >= 0 && (at.startsWith(`${LIVE_LANE_DIR}/`) || !spec.startsWith('.'))) names.add(at.slice(i + 9).replace(/\.[cm]?[jt]s$/, ''));
  }
  return names;
}

test('the import scan sees every way a file can name a live lane module, from inside the folder and from outside it', () => {
  const inside = `${LIVE_LANE_DIR}/getOffersLiveLane.js`;
  const outside = 'src/agentSignals/x.js';
  for (const [rel, line] of [
    [inside, "const c = require('./sellerAdmissionClient');"],
    [inside, 'const c = require( "./sellerAdmissionClient.js" );'],
    [inside, "const c = require ('./sellerAdmissionClient');"],
    [inside, "require.resolve('./sellerAdmissionClient')"],
    [inside, "const c = await import('./sellerAdmissionClient.js');"],
    [inside, 'await import(`./sellerAdmissionClient.mjs`)'],
    [inside, "import { c } from './sellerAdmissionClient.js';"],
    [inside, "import './sellerAdmissionClient.js';"],
    [inside, "export * from './sellerAdmissionClient.js';"],
    [inside, "require('../liveLane/sellerAdmissionClient')"],
    [outside, "require('../services/liveLane/sellerAdmissionClient')"],
    [outside, "await import('../services/liveLane/sellerAdmissionClient.js')"],
    ['src/server.js', "require('./services/liveLane/sellerAdmissionClient')"],
    ['mcp-server/src/x.mjs', "import c from '../../src/services/liveLane/sellerAdmissionClient.js';"],
  ]) assert.deepEqual([...liveLaneImports(line, rel)], ['sellerAdmissionClient'], `${rel}: ${line}`);
  for (const [rel, line] of [[outside, "require('./sellerAdmissionClient')"], [inside, "require('../doorRelay/relayFetch')"],
    [inside, "const s = './sellerAdmissionClient';"]]) assert.deepEqual([...liveLaneImports(line, rel)], [], `${rel}: ${line}`);
});

test('no file of the live lane loads a module by a computed name (the scan could not read it)', () => {
  for (const file of runtimeFiles(path.join(ROOT, LIVE_LANE_DIR))) {
    const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of code.matchAll(/\b(?:require(?:\.resolve)?|import)\s*\(\s*([^)]*)\)/g)) {
      assert.match(m[1], /^['"][^'"]+['"]\s*$/, `${path.basename(file)}: ${m[0]}`);
    }
  }
});

// WHO USES THE LIVE LANE'S MODULES, all of it. The live checks (sellerDoorFacts, sellerAdmissionClient) are reached only
// through the five-stage shadow (getOffersLiveShadow, LIVE_LANE_SHADOW_STAGES=full), which serves nothing and writes
// nothing: it reads doors with readSellerDoorListing and asks the live admission in the backend's `report`. sellerFullChecks
// is used by nothing. Only the catalog lane marks a catalog result. The recall test (evalExpect, evalExpectScope; staging
// only): the /mcp door in server.js opens the scope, the shadow compares in memory; evalExpect reads the catalog mark's
// snapshot (never claims it) and the listing rules' link and seller-domain parsing.
test('wiring: every user of a live-lane module, in-folder and ESM included, and the marker is claimed by the catalog lane only', () => {
  const importers = {};
  for (const root of ['src', 'mcp-server/src', 'safety-kernel/src', 'connectors', 'scripts', 'jobs']) {
    for (const file of runtimeFiles(path.join(ROOT, root))) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const src = fs.readFileSync(file, 'utf8');
      for (const name of liveLaneImports(src, rel)) (importers[name] ||= []).push(rel);
      if (/claimCatalogResultMarker\s*\(/.test(src) && !rel.endsWith('liveLane/catalogResultMark.js')) {
        (importers.claimers ||= []).push(rel);
      }
    }
  }
  for (const list of Object.values(importers)) list.sort();
  assert.deepEqual(importers, {
    catalogResultMark: [
      'src/services/liveLane/evalExpect.js', 'src/services/liveLane/getOffersLiveShadow.js',
      'src/services/liveLane/sellerDoorFacts.js', 'src/services/shopifyGlobalCatalogLane.js',
    ],
    catalogSellerDiscovery: ['src/server.js'],
    claimers: ['src/services/shopifyGlobalCatalogLane.js'],
    evalExpect: ['src/services/liveLane/evalExpectScope.js', 'src/services/liveLane/getOffersLiveShadow.js'],
    evalExpectScope: ['src/server.js'],
    getOffersAnchor: [
      'src/agentSignals/intelligenceReads.js', 'src/services/liveLane/getOffersLiveLane.js',
      'src/services/liveLane/getOffersLiveShadow.js',
    ],
    getOffersLiveLane: ['src/server.js', 'src/services/liveLane/catalogSellerDiscovery.js'],
    getOffersLiveShadow: [
      'src/server.js', 'src/services/liveLane/getOffersLiveLane.js', 'src/services/liveLane/liveShadowReport.js',
    ],
    identityLaneClient: ['src/server.js', 'src/services/liveLane/getOffersLiveShadow.js'],
    liveListingRules: [
      'src/services/liveLane/evalExpect.js', 'src/services/liveLane/getOffersLiveShadow.js',
      'src/services/liveLane/sellerDoorFacts.js',
    ],
    partnerDoorScope: ['mcp-server/src/globalCatalogShadowDoor.js', 'src/server.js'],
    sellerAdmissionClient: ['src/server.js'],
    sellerDoorFacts: ['src/services/liveLane/getOffersLiveShadow.js', 'src/services/liveLane/sellerAdmissionClient.js'],
    sellerRegistrableHost: ['src/services/liveLane/liveListingRules.js', 'src/services/liveLane/sellerDoorFacts.js'],
  });
});

test('the five-stage shadow uses the listing read only: no brand search, no full checks, no write-back', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/liveLane/getOffersLiveShadow.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const name of ['readSellerDoorFacts', 'searchCatalog', 'sellerFullChecks', 'fullChecks', 'intake']) {
    assert.equal(src.includes(name), false, name);
  }
});

test('the live lane modules open no transport of their own: no fetch, http(s), net, dns or axios', () => {
  for (const name of ['sellerDoorFacts.js', 'sellerFullChecks.js', 'sellerAdmissionClient.js', 'catalogResultMark.js',
    'getOffersLiveShadow.js', 'identityLaneClient.js', 'liveListingRules.js', 'liveShadowReport.js', 'evalExpect.js',
    'evalExpectScope.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'src/services/liveLane', name), 'utf8');
    assert.equal(/require\(\s*['"](node:)?(https?|net|tls|dns|axios|undici)['"]\s*\)/.test(src), false, name);
    assert.equal(/globalThis\.fetch|\bfetch\(/.test(src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), false, name);
  }
});
