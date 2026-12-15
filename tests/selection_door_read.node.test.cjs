'use strict';

// The product picker's live DOOR READ (Peng 12-16): src/services/startPurchaseDoorRead.js `readVariants` over a REAL
// lookup core and a fake UCP store, and src/selection/router.js sending what the store said to the backend
// (`door_reads` with eligibility, `door_read` with quote and approve) only while AGENT_SELECTION_DOOR_READ_ENABLED is on.
// The backend decides what a read proves (pivota-backend services/a2a_door_live_proof.py). NO NETWORK; *.example only.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');

const { createLookupCore } = require('../src/services/ucpLiveOfferRead');
const { createStartPurchaseDoorReader, DOOR_READ_SOURCE, LOOKUP_CHUNK } = require('../src/services/startPurchaseDoorRead');
const { createSelectionRouter, SESSION_HEADER } = require('../src/selection/router');
const { KIND, mintSelectionToken } = require('../src/selection/token');

const HOST = 'www.brand.example';
const NOW = Date.parse('2026-12-16T09:00:00.000Z');
const AT = '2026-12-16T09:00:00.000Z';
const id = (n) => String(40000000000000 + n);
const gid = (v) => `gid://shopify/ProductVariant/${v}`;

function toolResult(payload) {
  return { ok: true, status: 200, response: { jsonrpc: '2.0', result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } } };
}

/** A store answering every asked id as found, except `gone` (its own not_found) and `quiet` (left out). */
function fakeStore({ gone = [], quiet = [], fail = null, hang = false } = {}) {
  const calls = [];
  return {
    calls,
    async discoverEndpoint(base) {
      calls.push(['discover', base]);
      return { mcpEndpoint: `${base}/api/ucp/mcp`, status: 200 };
    },
    async lookupCatalog(endpoint, { ids, context }) {
      calls.push(['lookup', ids.map((g) => g.split('/').pop()), context.address_country]);
      const n = calls.filter((c) => c[0] === 'lookup').length;
      if (hang) return new Promise(() => {});
      if (fail && fail(n)) return { ok: false, status: 503 };
      const asked = ids.map((g) => g.split('/').pop());
      return toolResult({
        products: [{ id: 'gid://shopify/Product/9', handle: 'Glow-Serum', variants: asked
          .filter((v) => !gone.includes(v) && !quiet.includes(v))
          .map((v) => ({ id: gid(v), price: { amount: 699, currency: 'USD' }, availability: { available: true } })) }],
        messages: asked.filter((v) => gone.includes(v)).map((v) => ({ type: 'info', code: 'not_found', content: gid(v) })),
      });
    },
  };
}

function reader(store, { budgetMs = 500, log } = {}) {
  const core = createLookupCore({ ucpClient: store, now: () => Date.now(), endpointTtlMs: 60000, memoTtlMs: 30000, maxPerHost: 1 });
  return createStartPurchaseDoorReader({ core, now: () => NOW, budgetMs, log });
}

const foundBlock = (v) => ({
  source: DOOR_READ_SOURCE, host: HOST, market: 'US', variant_id: v, outcome: 'found', product_handle: 'glow-serum',
  available: true, price_minor: 699, currency: 'USD', read_at: AT,
});

// ---- readVariants ------------------------------------------------------------------------------------------

test('many: lookups of at most LOOKUP_CHUNK ids, in order; each block is exactly what readVariant sends for that id', async () => {
  assert.equal(LOOKUP_CHUNK, 10);
  const ids = Array.from({ length: 25 }, (_, i) => id(i + 1));
  const store = fakeStore({ gone: [id(3)], quiet: [id(12)] });
  const out = await reader(store).readVariants({ host: HOST, variantIds: ids, country: 'us' });
  assert.deepEqual(store.calls.filter((c) => c[0] === 'lookup').map((c) => [c[1].length, c[2]]), [[10, 'US'], [10, 'US'], [5, 'US']]);
  assert.deepEqual(Object.keys(out).sort(), ids.filter((v) => v !== id(12)).sort());
  assert.deepEqual(out[id(1)], foundBlock(id(1)));
  assert.deepEqual(out[id(3)], { source: DOOR_READ_SOURCE, host: HOST, market: 'US', variant_id: id(3), outcome: 'not_found', read_at: AT });
  // The single read gives the same bytes for the same id.
  const one = await reader(fakeStore()).readVariant({ host: HOST, variantId: id(1), country: 'US' });
  assert.deepEqual(one, out[id(1)]);
});

test('many: a failed lookup keeps what earlier lookups said and asks nothing more (one attempt, no retry)', async () => {
  const ids = Array.from({ length: 25 }, (_, i) => id(i + 1));
  const store = fakeStore({ fail: (n) => n === 2 });
  const out = await reader(store).readVariants({ host: HOST, variantIds: ids, country: 'US' });
  assert.deepEqual(Object.keys(out).sort(), ids.slice(0, 10).sort());
  assert.equal(store.calls.filter((c) => c[0] === 'lookup').length, 2);
});

test('many: a hung store returns within the budget with nothing', async () => {
  const keep = setTimeout(() => {}, 5000); // the read's own timer is unref'd; hold the loop here
  try {
    const t0 = Date.now();
    const out = await reader(fakeStore({ hang: true }), { budgetMs: 60 }).readVariants({ host: HOST, variantIds: [id(1)], country: 'US' });
    assert.deepEqual(out, {});
    assert.ok(Date.now() - t0 < 1000);
  } finally {
    clearTimeout(keep);
  }
});

test('many: unusable input asks nothing', async () => {
  for (const input of [
    { host: 'not a host', variantIds: [id(1)], country: 'US' },
    { host: HOST, variantIds: [], country: 'US' },
    { host: HOST, variantIds: [gid(id(1))], country: 'US' },
    { host: HOST, variantIds: [id(1)], country: 'USA' },
    { host: HOST, variantIds: Array.from({ length: 101 }, (_, i) => id(i + 1)), country: 'US' },
    { host: HOST, variantIds: 'nope', country: 'US' },
  ]) {
    const store = fakeStore();
    assert.deepEqual(await reader(store).readVariants(input), {});
    assert.deepEqual(store.calls, []);
  }
});

test('many: the log carries counts and a reason, never an id, a price or the handle', async () => {
  const lines = [];
  await reader(fakeStore(), { log: (e, f) => lines.push([e, f]) }).readVariants({ host: HOST, variantIds: [id(1), id(2)], country: 'US' });
  const many = lines.find(([, f]) => f.outcome === 'many');
  assert.deepEqual([many[1].asked, many[1].answered, many[1].reason], [2, 2, 'done']);
  const text = JSON.stringify(lines);
  for (const secret of [id(1), '699', 'glow']) assert.equal(text.includes(secret), false, secret);
});

// ---- the picker ------------------------------------------------------------------------------------------------

const ORIGIN = 'https://buyer.example';
const SECRET = 'selection-link-secret-for-tests-0123456789';
const ENV = {
  AGENT_PRODUCT_SELECTION_ENABLED: '1', AGENT_SELECTION_LINK_SECRET: SECRET,
  AGENPAS_ENABLED: '1', AGENPAS_PUBLIC_BASE_URL: ORIGIN, AGENPAS_LINK_SECRET: 'a-different-agenpas-secret-0123456789',
  AGENPAS_INTERNAL_SELECTION_KEY: 'k'.repeat(40),
};
const SEL = 'sel_' + 'c'.repeat(24);
const AGENT = 'agent_chance';
const USER = 'usr_fixtureBuyerRef01';
const PDP = 'https://shop.example/products/glow-serum';
const T0 = 1_800_000_000_000;
const READ = (v) => ({ source: DOOR_READ_SOURCE, host: 'shop.example', market: 'US', variant_id: v, outcome: 'found' });

function picker({ env = ENV, reads = (ids) => Object.fromEntries(ids.map((v) => [v, READ(v)])) } = {}) {
  const row = {
    selection_id: SEL, agent_id: AGENT, gateway_user_ref: USER, status: 'awaiting_buyer', phase: 'choosing', version: 1,
    expires_at: T0 / 1000 + 86400, merchant_domain: 'shop.example', product_url: PDP, suggested_variant_id: null,
    purchase_id: null, data: {}, offer_expires_at: null, approval: null,
  };
  const sent = [];
  const asked = [];
  const view = () => JSON.parse(JSON.stringify(row));
  const advance = (phase, extra = {}) => Object.assign(row, { phase, version: row.version + 1, ...extra });
  const backend = {
    async read() { return { kind: 'ok', status: 200, body: view() }; },
    async state(id, agentId, body) { advance('choosing', { data: body.data }); return { kind: 'ok', status: 200, body: view() }; },
    async eligibility(id, agentId, body) {
      sent.push(['eligibility', body]);
      return { kind: 'ok', status: 200, body: { selection_id: SEL, eligible: body.variant_ids, refused: {} } };
    },
    async quote(id, agentId, body) {
      sent.push(['quote', body]);
      const quote = { variant_id: body.variant_id, unit_minor: 2800, currency: 'USD', product_name: 'Glow Serum', variant_title: '30 ml' };
      advance('verified', { data: { ...row.data, quote }, offer_expires_at: T0 / 1000 + 900 });
      return { kind: 'ok', status: 200, body: { ...view(), quote } };
    },
    async approve(id, agentId, body) {
      sent.push(['approve', body]);
      advance('started', { purchase_id: 'ap_' + '1'.repeat(24) });
      return { kind: 'ok', status: 200, body: { ...view(), purchase: { purchase_id: row.purchase_id } } };
    },
  };
  const product = {
    id: 7001, handle: 'glow-serum', title: 'Glow Serum', options: [{ name: 'Size', position: 1, values: ['30 ml', '50 ml'] }],
    variants: [
      { id: 101, title: '30 ml', options: ['30 ml'], available: true, price: 2800 },
      { id: 102, title: '50 ml', options: ['50 ml'], available: true, price: 4200 },
    ],
  };
  const fetchStore = async () => ({ status: 200, redirected: false, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(product) });
  const doorReader = {
    async readVariants(input) {
      asked.push(input);
      return typeof reads === 'function' ? reads(input.variantIds) : reads;
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createSelectionRouter({ backend, fetchStore, env, now: () => T0, doorReader, mintCheckoutLink: () => `${ORIGIN}/agenpaz/p/x#t=f` }));
  const post = (body, session) => {
    let r = request(app).post(`/agenpaz/api/s/${SEL}`).set('Host', 'buyer.example').set('Origin', ORIGIN)
      .set('Sec-Fetch-Site', 'same-origin').set('Content-Type', 'application/json');
    if (session) r = r.set(SESSION_HEADER, session);
    return r.send(body);
  };
  const launch = mintSelectionToken({ kind: KIND.launch, selectionId: SEL, agentId: AGENT, userRef: USER, aud: ORIGIN, secret: SECRET, now: T0 });
  async function walk() {
    const opened = await post({ action: 'open', token: launch });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const picked = await post({ action: 'select', version: opened.body.version, variant_id: '101' }, opened.body.session);
    assert.equal(picked.status, 200, JSON.stringify(picked.body));
    const approved = await post({ action: 'approve', version: picked.body.version, confirmed: true }, picked.body.session);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.state, 'checkout');
  }
  return { walk, sent, asked };
}

test('picker, dial off (the default): no door is asked and every backend body is the body it was', async () => {
  for (const value of [undefined, '', '0', 'off']) {
    const p = picker({ env: { ...ENV, AGENT_SELECTION_DOOR_READ_ENABLED: value } });
    await p.walk();
    assert.deepEqual(p.asked, []);
    for (const [, body] of p.sent) {
      assert.equal('door_read' in body, false);
      assert.equal('door_reads' in body, false);
    }
  }
});

test('picker, dial on: the store door is asked for the row host and the US; its answer goes with eligibility, quote and approve', async () => {
  const p = picker({ env: { ...ENV, AGENT_SELECTION_DOOR_READ_ENABLED: '1' } });
  await p.walk();
  assert.ok(p.asked.length >= 3);
  for (const input of p.asked) assert.deepEqual([input.host, input.country], ['shop.example', 'US']);
  const byOp = (op) => p.sent.filter(([o]) => o === op).map(([, b]) => b);
  for (const body of byOp('eligibility')) assert.deepEqual(body.door_reads, { 101: READ('101'), 102: READ('102') });
  assert.deepEqual(byOp('quote').map((b) => b.door_read), [READ('101')]);
  assert.deepEqual(byOp('approve').map((b) => b.door_read), [READ('101')]);
  // The approval itself is unchanged by the read.
  assert.deepEqual(Object.keys(byOp('approve')[0]).sort(), ['consent_version', 'display_hash', 'door_read', 'unit_minor', 'variant_id', 'version']);
});

test('picker, dial on: a door that says nothing, throws or answers junk sends nothing, and the buyer still gets to checkout', async () => {
  for (const reads of [{}, null, 'x', () => { throw new Error('boom'); }, { 101: 'not an object' }, { 999: READ('999') }]) {
    const p = picker({ env: { ...ENV, AGENT_SELECTION_DOOR_READ_ENABLED: '1' }, reads });
    await p.walk();
    for (const [op, body] of p.sent) {
      assert.equal('door_read' in body, false, op);
      assert.equal('door_reads' in body, false, op);
    }
  }
});

test('picker, dial on: only an object block per asked variant goes with eligibility', async () => {
  const reads = { 101: READ('101'), 102: 'junk', 999: READ('999') };
  const p = picker({ env: { ...ENV, AGENT_SELECTION_DOOR_READ_ENABLED: '1' }, reads });
  await p.walk();
  for (const [op, body] of p.sent.filter(([o]) => o === 'eligibility')) assert.deepEqual(body.door_reads, { 101: READ('101') }, op);
});
