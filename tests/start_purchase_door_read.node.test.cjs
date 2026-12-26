'use strict';

// start_purchase's live DOOR READ (src/services/startPurchaseDoorRead.js), through the REAL pieces:
//   the reader over a REAL lookup core (src/services/ucpLiveOfferRead.js createLookupCore) and a fake UCP client
//   answering in Shopify's lookup_catalog shape; then start_purchase end to end (commerceToolSurface ->
//   orchestratedPurchaseTool -> the REAL create client -> a stubbed backend fetch), with the flag off and on.
// NO NETWORK. Fixture stores are *.example; no real store, brand or figure.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createLookupCore } = require('../src/services/ucpLiveOfferRead');
const { createStartPurchaseDoorReader, DOOR_READ_SOURCE, minorOf } = require('../src/services/startPurchaseDoorRead');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');

const HOST = 'www.brand.example';
const VID = '40000000000001';
const GID = `gid://shopify/ProductVariant/${VID}`;
const NOW = Date.parse('2026-12-11T15:00:00.000Z');

function toolResult(payload) {
  return { ok: true, status: 200, response: { jsonrpc: '2.0', result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } } };
}
function variant(id, amount, currency, available) {
  return { id: `gid://shopify/ProductVariant/${id}`, price: { amount, currency }, availability: { available } };
}

/** A store: `answer(ids, country)` -> the lookup_catalog payload (or a raw client result via { raw }). */
function fakeStore({ answer, discover } = {}) {
  const calls = [];
  return {
    calls,
    async discoverEndpoint(base) {
      calls.push(['discover', base]);
      return discover ? discover(base) : { mcpEndpoint: `${base}/api/ucp/mcp`, status: 200 };
    },
    async lookupCatalog(endpoint, { ids, context }) {
      calls.push(['lookup', endpoint, ids, context.address_country]);
      const a = answer(ids, context.address_country);
      if (a && a.raw) return a.raw;
      if (a && typeof a.then === 'function') return a;
      return toolResult(a);
    },
  };
}
const found = (over = {}) => () => ({
  products: [{ id: 'gid://shopify/Product/9', handle: over.handle ?? 'Glow-Serum', variants: [variant(VID, over.amount ?? 699, over.currency ?? 'USD', over.available ?? true)] }],
  messages: [],
});

function reader(store, { budgetMs = 500, log } = {}) {
  const core = createLookupCore({ ucpClient: store, now: () => Date.now(), endpointTtlMs: 60000, memoTtlMs: 30000, maxPerHost: 1 });
  return createStartPurchaseDoorReader({ core, now: () => NOW, budgetMs, log });
}

// ---- the reader ---------------------------------------------------------------------------------------------

test('found: one lookup of exactly the chosen variant, for the buyer market; every fact the backend needs', async () => {
  const store = fakeStore({ answer: found() });
  const lines = [];
  const out = await reader(store, { log: (e, f) => lines.push([e, f]) }).readVariant({ host: HOST, variantId: VID, country: 'us' });
  assert.deepEqual(out, {
    source: DOOR_READ_SOURCE, host: HOST, market: 'US', variant_id: VID, outcome: 'found',
    product_handle: 'glow-serum', available: true, price_minor: 699, currency: 'USD', read_at: '2026-12-11T15:00:00.000Z',
  });
  assert.deepEqual(store.calls, [['discover', `https://${HOST}`], ['lookup', `https://${HOST}/api/ucp/mcp`, [GID], 'US']]);
  assert.deepEqual(lines.map(([e, f]) => [e, f.outcome]), [['start_purchase_door_read', 'found']]);
  // The log never carries the price, the handle or the variant.
  assert.equal(JSON.stringify(lines).includes('699'), false);
  assert.equal(JSON.stringify(lines).includes(VID), false);
});

test('found but unavailable is an answer too (the backend refuses on it)', async () => {
  const out = await reader(fakeStore({ answer: found({ available: false }) })).readVariant({ host: HOST, variantId: VID, country: 'US' });
  assert.equal(out.outcome, 'found');
  assert.equal(out.available, false);
});

test("the store's own not_found for this id is a negative answer; a variant simply missing is silence", async () => {
  const gone = fakeStore({ answer: (ids) => ({ products: [], messages: [{ type: 'info', code: 'not_found', content: ids[0] }] }) });
  const out = await reader(gone).readVariant({ host: HOST, variantId: VID, country: 'US' });
  assert.deepEqual(out, { source: DOOR_READ_SOURCE, host: HOST, market: 'US', variant_id: VID, outcome: 'not_found', read_at: '2026-12-11T15:00:00.000Z' });
  const quiet = fakeStore({ answer: () => ({ products: [], messages: [] }) });
  assert.equal(await reader(quiet).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
  // A not_found for ANOTHER id says nothing about this one.
  const other = fakeStore({ answer: () => ({ products: [], messages: [{ type: 'info', code: 'not_found', content: 'gid://shopify/ProductVariant/40000000000002' }] }) });
  assert.equal(await reader(other).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
});

test('an answer carrying an error is silence, even when it also lists the variant or a not_found', async () => {
  for (const extra of [{ ucp: { status: 'error' } }, { messages: [{ type: 'error', code: 'rate_limited', content: 'slow down' }] }]) {
    const withVariant = fakeStore({ answer: () => ({ ...found()(), ...extra }) });
    assert.equal(await reader(withVariant).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
    const withGone = fakeStore({ answer: (ids) => ({ products: [], messages: [{ type: 'info', code: 'not_found', content: ids[0] }, ...(extra.messages || [])], ...(extra.ucp ? { ucp: extra.ucp } : {}) }) });
    assert.equal(await reader(withGone).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
  }
});

test('no door, a failed discovery or lookup, or a timeout: silence, one attempt, no retry', async () => {
  const cases = [
    fakeStore({ answer: found(), discover: () => ({ mcpEndpoint: null, status: 404 }) }),
    fakeStore({ answer: found(), discover: () => ({ mcpEndpoint: null, status: 429 }) }),
    fakeStore({ answer: found(), discover: () => { throw Object.assign(new Error('boom'), { code: 'ECONNRESET' }); } }),
    fakeStore({ answer: () => ({ raw: { ok: false, status: 429, error: 'rate_limited' } }) }),
    fakeStore({ answer: () => ({ raw: { ok: false, status: 503 } }) }),
  ];
  for (const store of cases) {
    assert.equal(await reader(store).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
    assert.ok(store.calls.filter((c) => c[0] === 'lookup').length <= 1);
  }
  const hang = fakeStore({ answer: () => new Promise(() => {}) });
  const t0 = Date.now();
  // The read's own deadline timer is unref'd (it must never hold a server open); this test holds the loop itself.
  const keep = setTimeout(() => {}, 5000);
  try {
    assert.equal(await reader(hang, { budgetMs: 60 }).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
  } finally {
    clearTimeout(keep);
  }
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(hang.calls.filter((c) => c[0] === 'lookup').length, 1);
});

test('an incomplete answer about the variant is silence: no boolean availability, no price, no known currency, no handle', async () => {
  const shapes = [
    () => ({ products: [{ handle: 'glow-serum', variants: [{ id: GID, price: { amount: 699, currency: 'USD' }, availability: {} }] }] }),
    () => ({ products: [{ handle: 'glow-serum', variants: [{ id: GID, availability: { available: true } }] }] }),
    () => ({ products: [{ handle: 'glow-serum', variants: [variant(VID, '6.99', 'USD', true)] }] }),
    () => ({ products: [{ handle: 'glow-serum', variants: [variant(VID, 699, 'XXX', true)] }] }),
    () => ({ products: [{ handle: 'glow-serum', variants: [variant(VID, 0, 'USD', true)] }] }),
    () => ({ products: [{ variants: [variant(VID, 699, 'USD', true)] }] }),
    () => ({ products: [{ handle: 'bad handle!', variants: [variant(VID, 699, 'USD', true)] }] }),
  ];
  for (const answer of shapes) {
    assert.equal(await reader(fakeStore({ answer })).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
  }
});

test('nothing is asked for an unusable input: a bad host, a non-bare variant id, a bad market, no core', async () => {
  const store = fakeStore({ answer: found() });
  const r = reader(store);
  for (const input of [
    { host: 'https://www.brand.example', variantId: VID, country: 'US' },
    { host: 'brand', variantId: VID, country: 'US' },
    { host: HOST, variantId: GID, country: 'US' },
    { host: HOST, variantId: '123', country: 'US' },
    { host: HOST, variantId: 'abc', country: 'US' },
    { host: HOST, variantId: VID, country: 'USA' },
    { host: HOST, variantId: VID },
  ]) assert.equal(await r.readVariant(input), null);
  assert.equal(store.calls.length, 0);
  assert.equal(await createStartPurchaseDoorReader({}).readVariant({ host: HOST, variantId: VID, country: 'US' }), null);
});

test('a fresh read: a lookup this core already completed is not reused for a purchase', async () => {
  const store = fakeStore({ answer: found() });
  const r = reader(store);
  await r.readVariant({ host: HOST, variantId: VID, country: 'US' });
  await r.readVariant({ host: HOST, variantId: VID, country: 'US' });
  assert.equal(store.calls.filter((c) => c[0] === 'lookup').length, 2);
});

test('a zero-decimal currency is read in its own minor units', () => {
  assert.equal(minorOf(1500, 'JPY'), 1500);
  assert.equal(minorOf(6.99, 'USD'), 699);
  assert.equal(minorOf(0, 'USD'), null);
  assert.equal(minorOf(6.99, 'usd'), null);
});

// ---- start_purchase end to end ----------------------------------------------------------------------------

let modsPromise = null;
function mods() {
  if (!modsPromise) {
    modsPromise = (async () => ({
      surface: await import('../mcp-server/src/commerceToolSurface.js'),
      tool: await import('../mcp-server/src/orchestratedPurchaseTool.js'),
    }))();
  }
  return modsPromise;
}
const SESSION = Object.freeze({ user_ref: 'buyer_1', acp_session_id: 'sess_1' });
const AP = 'ap_283fba3ce85c4e59bb331e54';
const PP = 'pp_aaaaaaaaaaaaaaaaaaaaaaaa'; // the purchase the answer names (get_order shape)
const ROW = Object.freeze({
  product_id: 'sig_door_one', title: 'Glow Serum', brand: 'Brand', price: 6.99, currency: 'USD', merchant_id: 'external_seed',
  platform: 'external', product_key: 'prod::external_seed::external_seed::ext_000000000000000000000001',
  external_redirect_url: `https://${HOST}/products/glow-serum`, destination_url: `https://${HOST}/products/glow-serum`,
  purchase_grain: 'product',
  variants: [{ variant_id: VID, price: { current: { amount: 6.99, currency: 'USD' } } }],
});

function fakeBackend() {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    calls.push({ method: init.method, path: new URL(url).pathname, headers: { ...(init.headers || {}) }, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    const r = init.method === 'POST'
      ? { status: 202, body: { purchase_id: AP, rail: 'a2a', state: 'routing', rail_state: 'opened', poll_after_seconds: 5 } }
      : { status: 200, body: { purchase_id: 'pp_aaaaaaaaaaaaaaaaaaaaaaaa', rail: 'a2a', executor: 'rail_managed', rail_purchase_id: AP, state: 'needs_payment_method', rail_state: 'needs_payment_method', created_at: '2026-12-11T00:00:00Z', totals: { currency: 'USD', our_price_minor: 699 }, poll_after_seconds: 15 } };
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  }
  return { calls, fetchImpl };
}

const GW_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.c2ln'; // a token-SHAPED fixture; the backend verifies
function identity(token = GW_TOKEN) {
  const asks = [];
  return { asks, async getToken() { asks.push(1); if (token instanceof Error) throw token; return token; } };
}
async function build(doorReader, gatewayIdentity = identity()) {
  const m = await mods();
  const backend = fakeBackend();
  const deps = {
    baseUrl: 'https://backend.example', fetchImpl: backend.fetchImpl,
    authHeaders: () => ({ 'X-API-Key': 'ak_fixture', 'X-Agent-User-JWT': 'jwt.fixture.sig' }),
    ...(gatewayIdentity ? { gatewayIdentity } : {}), logger: { info() {}, warn() {}, error() {} },
  };
  const executor = {
    async execute(op, params) {
      if (op === 'get_product') return params.payload.product.product_id === ROW.product_id ? { product: { ...ROW } } : { product: null };
      throw new Error(`unexpected op ${op}`);
    },
  };
  const surface = m.surface.createCommerceToolSurface(executor, {
    cache: false, log: { info() {}, warn() {}, error() {} },
    orchestratedPurchase: { createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps), ...(doorReader !== undefined ? { doorReader } : {}) },
  });
  return { surface, backend, m, gatewayIdentity: gatewayIdentity || { asks: [] }, createClient: createAgentPurchaseCreateClient(deps) };
}
async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k];
  }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const ON = { ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1' };
const DOOR = 'START_PURCHASE_DOOR_READ_ENABLED';
function args(over = {}) {
  return {
    idempotency_key: 'idem-door-read-0001', merchant_id: 'external_seed', product_id: ROW.product_id, variant_id: VID, quantity: 1,
    expected_unit_price_minor: 699, expected_currency: 'USD', consent_version: 'terms-2026-12', customer_email: 'zq-buyer@example.test',
    shipping_address: { name: 'Zq Buyer', phone: '+15550100', address_line1: '1 Main St', city: 'Springfield', state: 'CA', postal_code: '94103', country: 'us' },
    ...over,
  };
}
function recordingReader(result) {
  const seen = [];
  return { seen, async readVariant(input) { seen.push(input); if (result instanceof Error) throw result; return typeof result === 'function' ? result(input) : result; } };
}
const FOUND = Object.freeze({ source: DOOR_READ_SOURCE, host: HOST, market: 'US', variant_id: VID, outcome: 'found', product_handle: 'glow-serum', available: true, price_minor: 699, currency: 'USD', read_at: '2026-12-11T15:00:00.000Z' });
const post = (backend) => backend.calls.find((c) => c.method === 'POST');

test('flag off (unset, empty, 0, off): no read is made and the create body has no door_read, exactly as before', async () => {
  for (const value of [undefined, '', '0', 'off', 'no']) {
    const r = recordingReader(FOUND);
    const ctx = await build(r);
    await withEnv({ ...ON, [DOOR]: value }, () => ctx.surface.callTool('start_purchase', args(), SESSION));
    assert.equal(r.seen.length, 0);
    assert.equal('door_read' in post(ctx.backend).body, false);
  }
});

test('flag on: the store is read for the row host, the chosen variant and the buyer market; its answer goes as door_read', async () => {
  for (const value of ['1', 'true', 'on', 'yes', ' ON ']) {
    const r = recordingReader(FOUND);
    const ctx = await build(r);
    await withEnv({ ...ON, [DOOR]: value }, () => ctx.surface.callTool('start_purchase', args(), SESSION));
    assert.deepEqual(r.seen, [{ host: HOST, variantId: VID, country: 'US' }]);
    const body = post(ctx.backend).body;
    assert.deepEqual(body.door_read, FOUND);
    // Everything else in the body is what it was without the read.
    const offCtx = await build(recordingReader(FOUND));
    await withEnv({ ...ON, [DOOR]: undefined }, () => offCtx.surface.callTool('start_purchase', args(), SESSION));
    const { door_read: _dr, ...rest } = body;
    assert.deepEqual(rest, post(offCtx.backend).body);
  }
});

test('flag on: a not_found answer goes too (the backend refuses on it); the tool decides nothing itself', async () => {
  const gone = { source: DOOR_READ_SOURCE, host: HOST, market: 'US', variant_id: VID, outcome: 'not_found', read_at: '2026-12-11T15:00:00.000Z' };
  const ctx = await build(recordingReader(gone));
  const out = await withEnv({ ...ON, [DOOR]: '1' }, () => ctx.surface.callTool('start_purchase', args(), SESSION));
  assert.deepEqual(post(ctx.backend).body.door_read, gone);
  assert.equal(out.order_id, PP);
});

test('flag on: silence, a throw, a non-object answer, or no reader -- no door_read, and the purchase is still created', async () => {
  for (const reader of [recordingReader(null), recordingReader(new Error('boom')), recordingReader('found'), recordingReader([FOUND]), null, undefined, {}]) {
    const ctx = await build(reader === undefined ? undefined : reader);
    const out = await withEnv({ ...ON, [DOOR]: '1' }, () => ctx.surface.callTool('start_purchase', args(), SESSION));
    assert.equal('door_read' in post(ctx.backend).body, false);
    assert.equal(out.order_id, PP);
  }
});

test('flag on: a call that names no variant reads nothing', async () => {
  const r = recordingReader(FOUND);
  const ctx = await build(r);
  const { variant_id: _v, ...noVariant } = args();
  await withEnv({ ...ON, [DOOR]: '1' }, () => ctx.surface.callTool('start_purchase', noVariant, SESSION)).catch(() => {});
  assert.equal(r.seen.length, 0);
  const p = post(ctx.backend);
  if (p) assert.equal('door_read' in p.body, false);
});

test('a refused row is refused before any read: nothing is asked of the store', async () => {
  const r = recordingReader(FOUND);
  const ctx = await build(r);
  await withEnv({ ...ON, [DOOR]: '1' }, () => ctx.surface.callTool('start_purchase', args({ product_id: 'sig_unknown' }), SESSION)).catch(() => {});
  assert.equal(r.seen.length, 0);
  assert.equal(ctx.backend.calls.length, 0);
});

test('the real reader end to end: the store answer it read is the door_read the backend receives', async () => {
  const store = fakeStore({ answer: found() });
  const ctx = await build(reader(store));
  await withEnv({ ...ON, [DOOR]: '1' }, () => ctx.surface.callTool('start_purchase', args(), SESSION));
  assert.deepEqual(post(ctx.backend).body.door_read, FOUND);
  assert.deepEqual(store.calls.map((c) => c[0]), ['discover', 'lookup']);
});

// ---- WHO may send a door_read: only the gateway, with its own identity ---------------------------------------
// The backend reads a door_read only with the gateway's verified identity token. The token now goes on EVERY purchase
// POST (src/services/gatewayPurchaseIdentity.js), so what earns a door_read is the gateway's OWN reader's answer: never
// anything a caller supplied, and never without the token.

const IDH = 'X-Pivota-Gateway-Identity';

test('identity: the door read goes WITH the gateway token header; off, the header still goes but no read does', async () => {
  const on = await build(recordingReader(FOUND));
  await withEnv({ ...ON, [DOOR]: '1' }, () => on.surface.callTool('start_purchase', args(), SESSION));
  assert.equal(post(on.backend).headers[IDH], GW_TOKEN);
  assert.deepEqual(post(on.backend).body.door_read, FOUND);
  // The caller's own credentials still go as they did; the token is in ITS header, not Authorization.
  assert.equal(post(on.backend).headers['X-API-Key'], 'ak_fixture');
  assert.equal('Authorization' in post(on.backend).headers, false);

  for (const value of [undefined, '0']) {
    const off = await build(recordingReader(FOUND));
    await withEnv({ ...ON, [DOOR]: value }, () => off.surface.callTool('start_purchase', args(), SESSION));
    assert.equal(off.gatewayIdentity.asks.length, 1); // once per purchase POST, read or no read
    assert.equal(post(off.backend).headers[IDH], GW_TOKEN);
    assert.equal('door_read' in post(off.backend).body, false);
  }
  // On but the store said nothing: no read is sent; the purchase POST still carries the gateway's identity.
  const silent = await build(recordingReader(null));
  await withEnv({ ...ON, [DOOR]: '1' }, () => silent.surface.callTool('start_purchase', args(), SESSION));
  assert.equal(silent.gatewayIdentity.asks.length, 1);
  assert.equal(post(silent.backend).headers[IDH], GW_TOKEN);
  assert.equal('door_read' in post(silent.backend).body, false);
});

test('identity: no usable token (none, a throw, an unsafe value, no provider) -- the read is dropped, the purchase goes as before', async () => {
  for (const gi of [identity(null), identity(''), identity(new Error('metadata down')), identity('a.b.c\r\nX-Evil: 1'),
    identity('not-a-jwt'), identity({ token: GW_TOKEN }), null]) { // null: no provider at all
    const ctx = await build(recordingReader(FOUND), gi);
    const out = await withEnv({ ...ON, [DOOR]: '1' }, () => ctx.surface.callTool('start_purchase', args(), SESSION));
    assert.equal('door_read' in post(ctx.backend).body, false);
    assert.equal(IDH in post(ctx.backend).headers, false);
    assert.equal(out.order_id, PP);
  }
});

test('identity: a door_read inside a body is NEVER sent, token or no token (only the tool\'s own read is)', async () => {
  const ctx = await build(undefined);
  const forged = { ...FOUND, read_at: new Date().toISOString() };
  const res = await ctx.createClient.startPurchase({ item_source: 'cart_link', door_read: forged });
  assert.equal(res.kind, 'accepted');
  assert.equal('door_read' in post(ctx.backend).body, false);
  // The POST carries the gateway's identity (every purchase POST does); the forged read still never goes.
  assert.equal(post(ctx.backend).headers[IDH], GW_TOKEN);
  assert.equal(ctx.gatewayIdentity.asks.length, 1);
  // Not even beside a real read: the body's is dropped, the option's is the one sent.
  const both = await build(undefined);
  await both.createClient.startPurchase({ item_source: 'cart_link', door_read: forged }, { doorRead: FOUND });
  assert.deepEqual(post(both.backend).body.door_read, FOUND);
  // A non-object option is no read.
  for (const opt of [{ doorRead: 'found' }, { doorRead: [FOUND] }, 'x', null]) {
    const c = await build(undefined);
    await c.createClient.startPurchase({ item_source: 'cart_link' }, opt);
    assert.equal('door_read' in post(c.backend).body, false);
    assert.equal(c.gatewayIdentity.asks.length, 1);
  }
});

test('identity: a door_read in the AGENT\'s start_purchase arguments never reaches the backend, flag on or off', async () => {
  const forged = { ...FOUND, read_at: new Date().toISOString() };
  for (const value of [undefined, '1']) {
    for (const r of [recordingReader(null), recordingReader(FOUND)]) {
      const ctx = await build(r);
      await withEnv({ ...ON, [DOOR]: value }, () => ctx.surface.callTool('start_purchase', args({ door_read: forged }), SESSION)).catch(() => {});
      const p = post(ctx.backend);
      if (!p) continue; // refused at the argument schema: nothing sent at all
      if (value === '1' && r.seen.length) assert.deepEqual(p.body.door_read, FOUND); // the tool's own read, never the agent's
      else {
        assert.equal('door_read' in p.body, false);
        assert.equal(p.headers[IDH], GW_TOKEN); // the purchase POST's identity, never an earned read
      }
    }
  }
});

// ---- the contract with the backend --------------------------------------------------------------------------
//
// tests/fixtures/start_purchase_door_read/*.json are the bytes the backend's contract test posts through its REAL A2A
// create (pivota-backend tests/a2a_door_live_proof_cases.py, which pins the same sha256s). Here the REAL reader must
// produce exactly those bytes from a store's lookup_catalog answer: any change to the block's shape breaks one side.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CONTRACT = path.join(__dirname, 'fixtures', 'start_purchase_door_read');
const CONTRACT_SHA256 = {
  'found.json': '916580e17985de48841c2b1be53d325993454714c613ece5a38e5d99b175b09b',
  'not_found.json': 'a62f7d73814ae349aa9a2be88108d8a9d84055f87ad9ea89495268111092f79b',
};
function contractBytes(name) {
  const raw = fs.readFileSync(path.join(CONTRACT, name));
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), CONTRACT_SHA256[name], `${name} drifted`);
  return raw.toString('utf8');
}

test('contract: the real reader writes exactly the found block the backend accepts', async () => {
  const store = fakeStore({
    answer: () => ({
      products: [{ id: 'gid://shopify/Product/9', handle: 'Lip-Ink', variants: [variant(VID, 1399, 'USD', true)] }],
      messages: [],
    }),
  });
  const out = await reader(store).readVariant({ host: 'store.example', variantId: VID, country: 'US' });
  assert.equal(`${JSON.stringify(out)}\n`, contractBytes('found.json'));
});

test('contract: the real reader writes exactly the not_found block the backend refuses on', async () => {
  const store = fakeStore({ answer: (ids) => ({ products: [], messages: [{ type: 'info', code: 'not_found', content: ids[0] }] }) });
  const out = await reader(store).readVariant({ host: 'store.example', variantId: VID, country: 'US' });
  assert.equal(`${JSON.stringify(out)}\n`, contractBytes('not_found.json'));
});

// ---- server.js wiring ---------------------------------------------------------------------------------------
// The reader's construction lives in src/server.js (too large to boot here); its source is the contract: built
// lazily (never at startup), its own pool, ONE lookup per store in flight, the host budget's reserved `cart` class,
// and handed to start_purchase only through orchestratedPurchase.doorReader.

test('server.js builds the door reader lazily, one lookup per store, in the reserved cart class', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const fn = src.slice(src.indexOf('function getStartPurchaseDoorReader()'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /if \(_startPurchaseDoorReader\) return _startPurchaseDoorReader;/);
  assert.match(body, /ucpLiveReaderDeps\(4, \{ maxPerHost: 1, readClass: 'cart' \}\)\.core/);
  assert.equal((src.match(/getStartPurchaseDoorReader\(\)/g) || []).length, 2, 'defined once, called only by the read');
  assert.match(src, /doorReader: \{ readVariant: \(input\) => getStartPurchaseDoorReader\(\)\.readVariant\(input\) \}/);
});

test('server.js gives the purchase clients the gateway identity lazily, on the PURCHASE audience env (never the ops one)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const client = src.slice(src.indexOf('function buildAgentPurchaseCreateClient('));
  assert.match(client.slice(0, client.indexOf('\n}\n')), /gatewayIdentity: \{ getToken: \(\) => getStartPurchaseGatewayIdentity\(\)\.getToken\(\) \}/);
  const fn = src.slice(src.indexOf('function getStartPurchaseGatewayIdentity()'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /if \(_startPurchaseGatewayIdentity\) return _startPurchaseGatewayIdentity;/);
  assert.match(body, /createRefreshingCloudRunIdTokenProvider\(\{ audienceEnvVar: 'PIVOTA_PURCHASE_OIDC_AUDIENCE' \}\)/);
  assert.doesNotMatch(body, /PIVOTA_OPS_OIDC_AUDIENCE/);
  const reap = src.slice(src.indexOf('function buildReapAgenticPurchaseClient('));
  assert.match(reap.slice(0, reap.indexOf('\n}\n')), /gatewayIdentity: \{ getToken: \(\) => getStartPurchaseGatewayIdentity\(\)\.getToken\(\) \}/);
  const read = src.slice(src.indexOf('function buildAgentPurchaseReadClient('));
  const readBody = read.slice(0, read.indexOf('\n}\n'));
  assert.match(readBody, /isolatedPilot: mcpPurchaseIdentity\.isolatedPilot/);
  assert.match(readBody, /gatewayIdentity: \{ getToken: \(\) => getStartPurchaseGatewayIdentity\(\)\.getToken\(\) \}/);
  assert.equal((src.match(/getStartPurchaseGatewayIdentity\(\)/g) || []).length, 4, 'defined once, two purchase clients and isolated receipt reads');
  assert.equal((src.match(/gatewayIdentity:/g) || []).length, 3);
});

test('the recall proof read uses only the ops audience', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const fn = src.slice(src.indexOf('function getRecallSellerProof()'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /opsIdentity: createRefreshingCloudRunIdTokenProvider\(\{ audienceEnvVar: 'PIVOTA_OPS_OIDC_AUDIENCE' \}\)/);
  assert.doesNotMatch(body, /PIVOTA_PURCHASE_OIDC_AUDIENCE|getStartPurchaseGatewayIdentity/);
});
