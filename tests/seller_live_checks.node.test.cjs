'use strict';

// THE LIVE LANE'S SELLER CHECKS (ADR-033 Amendment 1): src/services/liveLane/sellerDoorFacts.js reads a catalog seller's
// own UCP door through the merchant door relay; sellerFullChecks.js gathers what the door exposes for the full checks;
// sellerAdmissionClient.js calls the backend's two endpoints. What is pinned:
//   - with MERCHANT_DOOR_RELAY off NOTHING is collected: no client built, no relay, no fetch, no DNS, no socket;
//   - only a Global Catalog RESULT OBJECT gets a read (a copy or a host string does not);
//   - every hop is fenced (scheme, IP literal, never-a-merchant names) BEFORE the relay sees it, and no redirect is
//     followed; the relay's own refusal and the budget are skips, never facts;
//   - the facts, each one at a time, over the REAL relay client and the REAL UCP client against a fake relay hop;
//   - the full checks never say `found: false`, and legal identity and contact always come back unreadable;
//   - the client reads the HTTP status: 404 is off, any other non-200 is no decision, and show needs mode `on`.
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

const ROOT = path.join(__dirname, '..');
const doorFacts = require('../src/services/liveLane/sellerDoorFacts');
const { gatherSellerFullChecks, evidenceLink } = require('../src/services/liveLane/sellerFullChecks');
const { createSellerAdmissionClient, KIND, LIVE_PATH, FULL_PATH } = require('../src/services/liveLane/sellerAdmissionClient');
const { isGlobalCatalogResult, markCatalogResult } = require('../src/services/liveLane/catalogResultMark');
const { createRelayFetch } = require('../src/services/doorRelay/relayFetch');
const lane = require('../src/services/shopifyGlobalCatalogLane');

const { readSellerDoorFacts, SKIP } = doorFacts;

const SELLER = 'shop.example-seller.invalid';
const MCP = `https://${SELLER}/api/ucp/mcp`;
const RELAY = 'https://door-relay.example-relay.invalid';
const PRODUCT_ID = 'gid://shopify/Product/9988776655111';
const VARIANT_ID = 'gid://shopify/ProductVariant/9988776655001';
const HANDLE = 'example-hydrating-serum';
const BRAND = 'Brand Alpha';
const RELAY_ON = Object.freeze({ MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY });

function catalogResult({ domain = SELLER, variantId = VARIANT_ID } = {}) {
  return lane.catalogVariantToOffer(
    { id: PRODUCT_ID, title: 'Example Hydrating Serum', url: `https://${domain}/products/${HANDLE}` },
    {
      id: variantId,
      price: { amount: 2500, currency: 'USD' },
      availability: { available: true },
      checkout_url: `https://${domain}/cart/9988776655001:1`,
      seller: { gid: 'gid://shopify/Shop/1234567', domain },
    },
  );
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
    return { status: answer.status ?? 200, text: async () => answer.body };
  };
  const relay = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 'id.token.value', hopFetch: async (u, i) => {
    const a = await hopFetch(u, i);
    return { status: a.status, text: typeof a.text === 'function' ? a.text : async () => a.body };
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
        { env, createClient: (...a) => { built += 1; throw new Error('a client was built'); } },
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
          const results = [];
          for (let i = 0; i < doorFacts.MAX_HOPS + 2; i += 1) {
            results.push(await o.merchantFetchImpl(`https://${SELLER}/.well-known/ucp`, { method: 'GET', redirect: 'manual' })
              .then(() => 'sent', (e) => e.code));
          }
          return { status: 200, mcpEndpoint: undefined, results };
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

// ── only a catalog result ──────────────────────────────────────────────────────────────────────────────────

test('only an object the catalog lane mapped is a result: a copy, a look-alike or a string is not', async () => {
  const real = catalogResult();
  assert.equal(isGlobalCatalogResult(real), true);
  const r = fakeRelay(storeHandlers());
  for (const fake of [{ ...real }, JSON.parse(JSON.stringify(real)), SELLER, `https://${SELLER}/`, null, { seller: { domain: SELLER } }]) {
    assert.equal(isGlobalCatalogResult(fake), false);
    const out = await readSellerDoorFacts({ result: fake, brand: BRAND, market: 'US', budgetMs: 2000 },
      { env: RELAY_ON, relayFetchFromEnv: r.relayFetchFromEnv });
    assert.deepEqual(out, { ok: false, skip: SKIP.NOT_A_CATALOG_RESULT });
  }
  assert.deepEqual(r.calls, []);
  assert.equal(markCatalogResult('x'), 'x');
  assert.equal(isGlobalCatalogResult('x'), false);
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
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.skip, SKIP.HOST_REFUSED);
    assert.deepEqual(calls.map((c) => c.host), [SELLER], 'only the profile hop reached the relay');
  });
}

test('the relay\'s own public-only refusal is a skip, not a fact', async () => {
  const refused = { status: 403, body: JSON.stringify({ error_code: 'PIVOTA_SSRF_REFUSED', message: 'refused' }) };
  const { out } = await read(storeHandlers({ profile: refused }));
  assert.deepEqual(out, { ok: false, skip: SKIP.HOST_REFUSED });
});

test('a relay that is unavailable is a skip, not a store that did not answer', async () => {
  for (const answer of [{ status: 503, body: 'Service Unavailable' }, { status: 401, body: '' },
    { status: 400, body: JSON.stringify({ error_code: 'PIVOTA_RELAY_BAD_REQUEST', message: 'x' }) }]) {
    const { out } = await read(storeHandlers({ profile: answer }));
    assert.deepEqual(out, { ok: false, skip: SKIP.RELAY_UNAVAILABLE });
  }
});

test('a redirect on the profile is not followed: the store did not answer', async () => {
  const { out, calls } = await read(storeHandlers({
    profile: envelope(301, '', [['location', 'https://elsewhere.example-other.invalid/.well-known/ucp']]),
  }));
  assert.equal(out.ok, true);
  assert.equal(out.door_facts.store_answered, false);
  assert.deepEqual(calls.map((c) => c.host), [SELLER]);
});

test('a redirect on a tool call is refused, never taken', async () => {
  const { out, calls } = await read(storeHandlers({
    search_catalog: envelope(307, '', [['location', 'https://elsewhere.example-other.invalid/mcp']]),
  }));
  assert.equal(out.ok, true);
  assert.equal(out.door_facts.brand_listed, null);
  assert.ok(calls.every((c) => c.host === SELLER));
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
  assert.deepEqual(calls[2].args.catalog, { ids: [VARIANT_ID], context: { address_country: 'US' } });
});

test('the market is asked for, and the currency is the door\'s own answer (the backend compares it)', async () => {
  const { out, calls } = await read(storeHandlers({ lookup_catalog: envelope(200, toolAnswer(lookupPayload({ currency: 'usd' }))) }), { market: 'SG' });
  assert.equal(calls[2].args.catalog.context.address_country, 'SG');
  assert.equal(out.door_facts.currency, 'USD');
});

test('the brand is not listed when the door\'s own search does not return the catalog\'s product', async () => {
  const other = searchPayload([{ id: 'gid://shopify/Product/1', handle: 'something-else', variants: [] }]);
  const { out } = await read(storeHandlers({ search_catalog: envelope(200, toolAnswer(other)) }));
  assert.equal(out.door_facts.brand_listed, false);
  const empty = await read(storeHandlers({ search_catalog: envelope(200, toolAnswer(searchPayload([]))) }));
  assert.equal(empty.out.door_facts.brand_listed, false);
});

test('the brand is listed by the product handle when the door names the product another way', async () => {
  const byHandle = searchPayload([{ id: 'gid://shopify/Product/42', handle: HANDLE.toUpperCase(), variants: [] }]);
  const { out } = await read(storeHandlers({ search_catalog: envelope(200, toolAnswer(byHandle)) }));
  assert.equal(out.door_facts.brand_listed, true);
});

test('an unreadable search answer is null, not false', async () => {
  for (const answer of [envelope(200, { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'Tool not found' }] } }),
    envelope(200, { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'x' } }), envelope(200, 'not json'),
    envelope(500, 'oops'), envelope(200, toolAnswer({ nothing: true }))]) {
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

test('a door that does not answer, or names no MCP endpoint, is store_answered false and nothing more is read', async () => {
  for (const profileAnswer of [envelope(404, 'no'), envelope(200, { ucp: { services: {} } }), envelope(503, 'down'),
    { status: 502, body: JSON.stringify({ error_code: 'PIVOTA_RELAY_UPSTREAM', message: 'x' }) },
    { status: 502, body: JSON.stringify({ error_code: 'ENOTFOUND', message: 'x' }) }]) {
    const { out, calls } = await read(storeHandlers({ profile: profileAnswer }));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual({ ...out.door_facts, read_at: null },
      { store_answered: false, currency: null, brand_listed: null, brand_in_stock: null, read_at: null });
    assert.equal(calls.length, 1);
  }
});

// ── the budget ─────────────────────────────────────────────────────────────────────────────────────────────

test('a door that never answers is cut at the caller\'s budget, and that is a skip', async () => {
  const started = Date.now();
  const { out } = await read(storeHandlers({ search_catalog: () => new Promise(() => {}) }), { budgetMs: 300 });
  const took = Date.now() - started;
  assert.deepEqual(out, { ok: false, skip: SKIP.BUDGET_EXHAUSTED });
  assert.ok(took < 1500, `took ${took} ms`);
});

test('each hop is given only what is left of the budget, and the whole read is capped', async () => {
  const { calls } = await read(storeHandlers(), { budgetMs: 60_000 });
  assert.ok(calls.every((c) => c.timeout_ms <= doorFacts.MAX_BUDGET_MS));
  assert.ok(calls[2].timeout_ms <= calls[0].timeout_ms);
});

test('the deadline stops a hop that starts after it', async () => {
  let t = 1_000_000;
  const r = fakeRelay(storeHandlers({ profile: () => { t += 10_000; return envelope(200, profile()); } }));
  const out = await readSellerDoorFacts({ result: catalogResult(), brand: BRAND, market: 'US', budgetMs: 1000 },
    { env: RELAY_ON, relayFetchFromEnv: r.relayFetchFromEnv, now: () => t });
  assert.deepEqual(out, { ok: false, skip: SKIP.BUDGET_EXHAUSTED });
  assert.equal(r.calls.length, 1);
});

// ── the full checks ────────────────────────────────────────────────────────────────────────────────────────

// The backend's evidence `source` shape (services/seller_admission/agent_admission.py source_ok).
const SOURCE_TOKEN_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const SOURCE_LINK_RE = /^https?:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._~%/-]*)?$/;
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
    'https://shop.example-seller.invalid:8443/p', 'not a url', `https://${SELLER}/${'a'.repeat(600)}`, 'javascript:alert(1)']) {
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

function backend(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (typeof answer === 'function') return answer(url, init);
    return { status: answer.status, text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)) };
  };
  return { fetchImpl, calls };
}

function liveFields(over = {}) {
  return {
    requestId: 'req_0001', market: 'US', sellerHost: SELLER, brand: BRAND,
    doorFacts: { store_answered: true, currency: 'USD', brand_listed: true, brand_in_stock: true, read_at: '2026-11-29T08:30:15.000Z' },
    ...over,
  };
}

const DECISION = { show: true, tier: 'verified_retailer', reason: 'live_checks_passed', checks_stage: 'live', mode: 'on', written: true };

test('the live admission call: the gateway\'s own key, the exact body, the decision', async () => {
  const b = backend({ status: 200, body: DECISION });
  const logs = [];
  const client = createSellerAdmissionClient({ baseUrl: `${BACKEND}/`, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl,
    logger: { info: (f) => logs.push(f), warn: (f) => logs.push(f) } });
  const out = await client.liveAdmission(liveFields());
  assert.deepEqual(out, { kind: KIND.DECISION, ...DECISION });
  const [call] = b.calls;
  assert.equal(call.url, `${BACKEND}${LIVE_PATH}`);
  assert.equal(call.init.headers['X-API-Key'], KEY_HEADERS['X-API-Key']);
  assert.equal(call.init.redirect, 'error');
  assert.deepEqual(call.body, {
    request_id: 'req_0001', market: 'US', seller_host: SELLER, brand: BRAND,
    door_facts: { store_answered: true, currency: 'USD', brand_listed: true, brand_in_stock: true, read_at: '2026-11-29T08:30:15.000Z' },
  });
  const logged = JSON.stringify(logs);
  for (const value of [SELLER, BRAND, 'ak_live', 'USD']) assert.equal(logged.includes(value), false, value);
});

test('the full checks call', async () => {
  const b = backend({ status: 200, body: { ...DECISION, show: false, reason: 'full_check_unreadable', checks_stage: null } });
  const client = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
  const checks = gatherSellerFullChecks({});
  const out = await client.fullChecks({ requestId: 'req_0001', market: 'US', sellerHost: SELLER, brand: BRAND, fullChecks: checks });
  assert.equal(out.kind, KIND.DECISION);
  assert.equal(out.show, false);
  assert.equal(b.calls[0].url, `${BACKEND}${FULL_PATH}`);
  assert.deepEqual(Object.keys(b.calls[0].body.full_checks), ['legal_identity', 'contact', 'shipping_policy', 'returns_policy']);
});

test('404 is the backend switch off', async () => {
  const b = backend({ status: 404, body: { status: 404, error: { code: 'NOT_FOUND' }, detail: 'Not Found' } });
  const client = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
  assert.deepEqual(await client.liveAdmission(liveFields()), { kind: KIND.OFF });
});

for (const status of [400, 401, 403, 413, 429, 500, 502, 503]) {
  test(`HTTP ${status} is no decision, read from the status and not the wrapped body`, async () => {
    // A wrapped error body that LOOKS like a decision must not be read as one.
    const b = backend({ status, body: { status, error: { code: 'X' }, detail: { error: 'no_decision' }, ...DECISION } });
    const client = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
    const out = await client.liveAdmission(liveFields());
    assert.deepEqual(out, { kind: KIND.NO_DECISION, code: 'http_status', http_status: status });
  });
}

test('a malformed 200 is no decision', async () => {
  for (const body of ['not json', {}, { ...DECISION, show: 'true' }, { ...DECISION, tier: 'trusted' }, { ...DECISION, mode: 'off' },
    { ...DECISION, checks_stage: 'partial' }, { ...DECISION, reason: 'Has Spaces' }]) {
    const b = backend({ status: 200, body });
    const client = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
    assert.equal((await client.liveAdmission(liveFields())).kind, KIND.NO_DECISION, JSON.stringify(body));
  }
});

test('show is true only in the backend\'s `on` mode', async () => {
  const b = backend({ status: 200, body: { ...DECISION, mode: 'report' } });
  const client = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
  const out = await client.liveAdmission(liveFields());
  assert.equal(out.kind, KIND.DECISION);
  assert.equal(out.show, false);
});

test('a timeout and a transport fault are no decision', async () => {
  const hang = backend((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => {
    const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
  })));
  const slow = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: hang.fetchImpl, timeoutMs: 60 });
  assert.deepEqual(await slow.liveAdmission(liveFields()), { kind: KIND.NO_DECISION, code: 'timeout' });
  const broken = backend(() => { throw new Error('ECONNRESET'); });
  const client = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: broken.fetchImpl });
  assert.deepEqual(await client.liveAdmission(liveFields()), { kind: KIND.NO_DECISION, code: 'transport' });
});

test('no service key, no base URL or bad input: nothing is sent', async () => {
  const b = backend({ status: 200, body: DECISION });
  const noKey = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => null, fetchImpl: b.fetchImpl });
  assert.deepEqual(await noKey.liveAdmission(liveFields()), { kind: KIND.NO_DECISION, code: 'no_service_key' });
  const noBase = createSellerAdmissionClient({ baseUrl: '', authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
  assert.equal((await noBase.liveAdmission(liveFields())).code, 'unconfigured');
  const client = createSellerAdmissionClient({ baseUrl: BACKEND, authHeaders: () => KEY_HEADERS, fetchImpl: b.fetchImpl });
  for (const over of [{ market: 'us' }, { requestId: 'has space' }, { brand: '' }, { doorFacts: null }, { sellerHost: '' }]) {
    assert.deepEqual(await client.liveAdmission(liveFields(over)), { kind: KIND.NO_DECISION, code: 'bad_input' });
  }
  assert.equal((await client.fullChecks({ ...liveFields(), fullChecks: { contact: {} } })).code, 'bad_input');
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

test('not wired: no runtime file uses the live checks yet (P6 wires them), and the mark is the catalog mapping\'s only', () => {
  const importers = {};
  for (const root of ['src', 'mcp-server/src', 'safety-kernel/src', 'connectors', 'scripts', 'jobs']) {
    for (const file of runtimeFiles(path.join(ROOT, root))) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/require\(\s*['"]([^'"]*liveLane\/[^'"]+)['"]/g)) {
        (importers[m[1].replace(/^.*liveLane\//, '').replace(/\.js$/, '')] ||= []).push(rel);
      }
    }
  }
  for (const list of Object.values(importers)) list.sort();
  assert.deepEqual(importers, { catalogResultMark: ['src/services/shopifyGlobalCatalogLane.js'] });
  const doorSrc = fs.readFileSync(path.join(ROOT, 'src/services/liveLane/sellerDoorFacts.js'), 'utf8');
  assert.match(doorSrc, /require\('\.\/catalogResultMark'\)/);
});

test('the live lane modules open no transport of their own: no fetch, http(s), net, dns or axios', () => {
  for (const name of ['sellerDoorFacts.js', 'sellerFullChecks.js', 'sellerAdmissionClient.js', 'catalogResultMark.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'src/services/liveLane', name), 'utf8');
    assert.equal(/require\(\s*['"](node:)?(https?|net|tls|dns|axios|undici)['"]\s*\)/.test(src), false, name);
    assert.equal(/globalThis\.fetch|\bfetch\(/.test(src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), false, name);
  }
});
