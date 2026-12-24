'use strict';

// src/basket/router.js: the basket page's JSON API on the AgenPas host (ADR-035 D7, phase B1). One in-memory backend
// that keeps the basket the way pivota-backend routes/agent_product_baskets.py does (phases, per-store checks, the
// checkout's allowance ceiling, the approval echo). The stores are a stub fetch. No cookie anywhere.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const { createBasketRouter, SESSION_HEADER } = require('../src/basket/router');
const { KIND, mintBasketToken, verifyBasketToken } = require('../src/basket/token');
const { assertPacked } = require('./_support/packedAssets.cjs');

const ORIGIN = 'https://buyer.example';
const SECRET = 'selection-link-secret-for-tests-0123456789';
const ENV = {
  AGENT_PRODUCT_SELECTION_ENABLED: '1', AGENT_SELECTION_LINK_SECRET: SECRET,
  AGENPAS_ENABLED: '1', AGENPAS_PUBLIC_BASE_URL: ORIGIN, AGENPAS_LINK_SECRET: 'a-different-agenpas-secret-0123456789',
  AGENPAS_INTERNAL_SELECTION_KEY: 'k'.repeat(40), AGENT_PRODUCT_BASKET_ENABLED: '1',
};
const BSK = 'bsk_' + 'c'.repeat(24);
const AGENT = 'agent_chance';
const USER = 'usr_fixtureBuyerRef01';
const TEE = 'https://goods.example/products/pocket-tee';
const TINT = 'https://shop.example/products/lip-tint';
const BALM = 'https://shop.example/products/lip-balm';
const T0 = 1_800_000_000_000;

const PRODUCTS = {
  [TEE]: { id: 1, handle: 'pocket-tee', title: 'Pocket Tee', featured_image: 'https://cdn.shopify.com/s/files/1/tee.jpg', options: [{ name: 'Size', position: 1, values: ['S', 'M'] }],
    variants: [{ id: 101, title: 'S', options: ['S'], available: true, price: 1600 },
      { id: 102, title: 'M', options: ['M'], available: true, price: 1600 }] },
  [TINT]: { id: 2, handle: 'lip-tint', title: 'Lip Tint', options: [{ name: 'Shade', position: 1, values: ['Rose', 'Coral'] }],
    variants: [{ id: 201, title: 'Rose', options: ['Rose'], available: true, price: 1400 },
      { id: 202, title: 'Coral', options: ['Coral'], available: true, price: 1400,
        featured_image: { src: '//shop.example/cdn/shop/files/coral.png' } }] },
  [BALM]: { id: 3, handle: 'lip-balm', title: 'Lip Balm', options: [{ name: 'Title', position: 1, values: ['Default Title'] }],
    variants: [{ id: 301, title: 'Default Title', options: ['Default Title'], available: true, price: 500 }] },
};

const IMAGES = {
  'https://cdn.shopify.com/s/files/1/tee.jpg': { ok: true, type: 'image/jpeg', body: Buffer.from('tee-jpeg-bytes') },
  'https://shop.example/cdn/shop/files/coral.png': { ok: true, type: 'image/png', body: Buffer.from('coral-png-bytes') },
};

function fixture({ checkPrice = {}, images = IMAGES, limits } = {}) {
  const clock = { t: T0 };
  const store = { products: JSON.parse(JSON.stringify(PRODUCTS)), reads: 0, cookie: 'cart_currency=USD; path=/' };
  const lines = [
    { line_no: 1, store_no: 1, merchant_domain: 'goods.example', product_url: TEE, suggested_variant_id: '101', quantity: 1 },
    { line_no: 2, store_no: 2, merchant_domain: 'shop.example', product_url: TINT, suggested_variant_id: null, quantity: 1 },
    { line_no: 3, store_no: 2, merchant_domain: 'shop.example', product_url: BALM, suggested_variant_id: null, quantity: 2 },
  ];
  const b = {
    basket_id: BSK, agent_id: AGENT, gateway_user_ref: USER, status: 'awaiting_buyer', phase: 'choosing', version: 1,
    expires_at: T0 / 1000 + 86400, lines,
    stores: [{ store_no: 1, merchant_domain: 'goods.example', state: 'pending', reason: null, purchase_id: null, limit_minor: null, version: 1, asked_minor: null },
      { store_no: 2, merchant_domain: 'shop.example', state: 'pending', reason: null, purchase_id: null, limit_minor: null, version: 1, asked_minor: null }],
    page: {}, checks: {}, approval: null, terms: null,
  };
  const calls = [];
  // The backend's presence verifier, as a stand-in: a reference is good only for the exact terms it was started for,
  // and only once the buyer passed it (ADR-035 D7.1). `presenceDown` is today's production: no verifier.
  const passkeys = { started: {}, passed: new Set(), down: false, n: 0 };
  const nowS = () => Math.floor(clock.t / 1000);
  const open = () => b.stores.filter((s) => s.state !== 'skipped');
  function terms() {
    if (b.phase !== 'ready') return null;
    const limits = b.termsLimits || Object.fromEntries(open().map((s) => [String(s.store_no), b.checks[String(s.store_no)].limit_minor]));
    return { limits, total_limit_minor: Object.values(limits).reduce((x, y) => x + y, 0), line_set_digest: 'd'.repeat(64),
      consent_version: 'agenpaz-basket-v1', expired: open().some((s) => b.checks[String(s.store_no)].checked_until <= nowS()) };
  }
  const view = () => JSON.parse(JSON.stringify({ ...b, terms: terms() }));
  const bump = (phase) => { b.version += 1; b.phase = phase; };
  const backend = {
    async read(id, agentId) {
      calls.push(['read']);
      return id === BSK && agentId === AGENT ? { kind: 'ok', status: 200, body: view() } : { kind: 'refused', status: 404, code: 'basket_not_found' };
    },
    async state(id, agentId, body) {
      calls.push(['state', body.action]);
      if (body.version !== b.version) return { kind: 'refused', status: 409, code: 'basket_stale' };
      if (body.action === 'cancel') bump('closed');
      else if (body.action === 'draft') { b.page = body.data; b.checks = {}; bump('choosing'); }
      else if (body.action === 'remove_store') {
        const s = b.stores.find((x) => x.store_no === body.store_no);
        if (!s || s.state !== 'pending' || open().length < 2) return { kind: 'refused', status: 409, code: 'basket_stale' };
        Object.assign(s, { state: 'skipped', reason: 'buyer_removed' });
        b.checks = {};
        bump('choosing');
      }
      return { kind: 'ok', status: 200, body: view() };
    },
    async check(id, agentId, body) {
      calls.push(['check', body.store_no, body.variants]);
      if (body.version !== b.version) return { kind: 'refused', status: 409, code: 'basket_stale' };
      const refusal = checkPrice.refuse && checkPrice.refuse[body.store_no];
      if (refusal) return { kind: 'refused', status: 409, code: refusal.code, line_no: refusal.line_no };
      const own = b.lines.filter((l) => l.store_no === body.store_no);
      const priced = own.map((l) => {
        const v = body.variants[String(l.line_no)];
        const unit = (checkPrice.units && checkPrice.units[v]) || PRODUCTS[l.product_url].variants.find((x) => String(x.id) === v).price;
        return { line_no: l.line_no, variant_id: v, unit_minor: unit, quantity: l.quantity };
      });
      const items = priced.reduce((n, p) => n + p.unit_minor * p.quantity, 0);
      const tax = Math.ceil(items * 0.15);
      b.checks[String(body.store_no)] = { lines: priced, currency: 'USD', limit_minor: items + tax + 1000,
        parts: { items_minor: items, tax_allowance_minor: tax, shipping_allowance_minor: 1000 }, checked_until: nowS() + 900 };
      bump(open().every((s) => b.checks[String(s.store_no)]) ? 'ready' : 'choosing');
      return { kind: 'ok', status: 200, body: view() };
    },
    async presence(id, agentId, body) {
      calls.push(['presence', body]);
      const t = terms();
      if (body.version !== b.version || !t) return { kind: 'refused', status: 409, code: 'basket_stale' };
      if (passkeys.down) return { kind: 'unavailable', code: 'http_5xx', http_status: 503 };
      const ref = `vpk_fixture_${String(++passkeys.n).padStart(4, '0')}`;
      passkeys.started[ref] = JSON.stringify(['basket', body.limits, body.line_set_digest, body.display_hash]);
      return { kind: 'ok', status: 200, body: { presence_ref: ref, kind: 'card_passkey', step: { challenge: 'fixture' } } };
    },
    async storePresence(id, agentId, storeNo, body) {
      calls.push(['store_presence', storeNo, body]);
      const s = b.stores.find((x) => x.store_no === storeNo);
      if (s.state !== 'paused' || s.version !== body.store_version) return { kind: 'refused', status: 409, code: 'basket_stale' };
      if (passkeys.down) return { kind: 'unavailable', code: 'http_5xx', http_status: 503 };
      const ref = `vpk_fixture_${String(++passkeys.n).padStart(4, '0')}`;
      passkeys.started[ref] = JSON.stringify(['store', storeNo, body.limit_minor]);
      return { kind: 'ok', status: 200, body: { presence_ref: ref, kind: 'card_passkey', step: { challenge: 'fixture' } } };
    },
    async approve(id, agentId, body) {
      calls.push(['approve', body]);
      const t = terms();
      if (body.version !== b.version || !t) return { kind: 'refused', status: 409, code: 'basket_stale' };
      if (JSON.stringify(body.limits) !== JSON.stringify(t.limits) || body.line_set_digest !== t.line_set_digest) {
        return { kind: 'refused', status: 409, code: 'basket_changed' };
      }
      if (passkeys.down || !passkeys.passed.has(body.presence_ref) || passkeys.started[body.presence_ref]
          !== JSON.stringify(['basket', body.limits, body.line_set_digest, body.display_hash])) {
        return { kind: 'refused', status: 403, code: 'buyer_presence_required' };
      }
      for (const s of open()) Object.assign(s, { state: 'approved', limit_minor: t.limits[String(s.store_no)] });
      b.approval = { total_limit_minor: t.total_limit_minor, display_hash: body.display_hash };
      bump('approved');
      return { kind: 'ok', status: 200, body: view() };
    },
    async reapproveStore(id, agentId, storeNo, body) {
      calls.push(['reapprove', storeNo, body]);
      const s = b.stores.find((x) => x.store_no === storeNo);
      if (s.state !== 'paused' || s.version !== body.store_version) return { kind: 'refused', status: 409, code: 'basket_stale' };
      if (body.limit_minor !== s.asked_minor) return { kind: 'refused', status: 409, code: 'basket_changed' };
      if (passkeys.down || !passkeys.passed.has(body.presence_ref)
          || passkeys.started[body.presence_ref] !== JSON.stringify(['store', storeNo, body.limit_minor])) {
        return { kind: 'refused', status: 403, code: 'buyer_presence_required' };
      }
      Object.assign(s, { state: 'approved', limit_minor: s.asked_minor, asked_minor: null, reason: null, version: s.version + 1 });
      return { kind: 'ok', status: 200, body: view() };
    },
    async skipStore(id, agentId, storeNo, body) {
      calls.push(['skip', storeNo, body]);
      const s = b.stores.find((x) => x.store_no === storeNo);
      if (s.state !== 'paused' || s.version !== body.store_version) return { kind: 'refused', status: 409, code: 'basket_stale' };
      Object.assign(s, { state: 'skipped', asked_minor: null, reason: 'buyer_skipped', version: s.version + 1 });
      return { kind: 'ok', status: 200, body: view() };
    },
  };
  // What the placing driver does (backend jobs/agent_product_basket_place.py), done by the test by hand.
  const placeStore = (storeNo, state, extra = {}) => {
    const s = b.stores.find((x) => x.store_no === storeNo);
    Object.assign(s, { state, version: s.version + 1, ...extra });
    if (b.phase === 'approved') bump('placing');
  };
  const fetched = [];
  const fetcher = { get: async (url) => { fetched.push(url); return images[url] || { ok: false }; } };
  const fetchStore = async (url) => {
    store.reads++;
    (store.asked = store.asked || []).push(url);
    const thrown = store.throws && store.throws[url.replace(/\.js$/, '')];
    if (thrown) throw thrown;
    const forced = store.status && store.status[url.replace(/\.js$/, '')];
    if (forced) return { status: forced, redirected: false, headers: { get: () => 'text/html' }, text: async () => '' };
    const product = store.products[url.replace(/\.js$/, '')];
    if (!product) return { status: 404, redirected: false, headers: { get: () => 'text/html' }, text: async () => '' };
    const headers = { 'content-type': 'application/json', ...(store.cookie ? { 'set-cookie': store.cookie } : {}) };
    return { status: 200, redirected: false, headers: new Headers(headers), text: async () => JSON.stringify(product) };
  };
  const app = (env = ENV) => {
    const a = express();
    a.use(express.json());
    a.use(createBasketRouter({ backend, fetchStore, env, now: () => clock.t, limits, imageFetcher: images && fetcher }));
    return a;
  };
  const a = app();
  const post = (server, body, session) => {
    let r = request(server).post(`/agenpaz/api/b/${BSK}`).set('Host', 'buyer.example').set('Origin', ORIGIN)
      .set('Sec-Fetch-Site', 'same-origin').set('Content-Type', 'application/json');
    if (session) r = r.set(SESSION_HEADER, session);
    return r.send(body);
  };
  const launch = (over = {}) => mintBasketToken({
    kind: KIND.launch, basketId: BSK, agentId: AGENT, userRef: USER, aud: ORIGIN, secret: SECRET, now: clock.t, ...over });
  async function opened() {
    const r = await post(a, { action: 'open', token: launch() });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  }
  /** "Confirm with passkey" on the approval screen `v`: the step starts, the buyer passes it, the page approves. */
  async function confirm(v, { pass = true } = {}) {
    const started = await post(a, { action: 'presence', version: v.version, confirmed: true }, v.session);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    if (!started.body.presence) return started;
    if (pass) passkeys.passed.add(started.body.presence.presence_ref);
    return post(a, { action: 'approve', version: started.body.version, confirmed: true,
      presence_ref: started.body.presence.presence_ref }, started.body.session);
  }
  return { a, app, post, launch, opened, b, store, calls, clock, placeStore, fetched, passkeys, confirm };
}

const lineOf = (v, no) => v.stores.flatMap((s) => s.lines).find((l) => l.line_no === no);

test('dark unless configured, on the AgenPas host only; exact Origin; JSON only; no cookie is ever set', async () => {
  const f = fixture();
  assert.equal((await f.post(f.app({ ...ENV, AGENT_PRODUCT_BASKET_ENABLED: '0' }), { action: 'open', token: f.launch() })).status, 404);
  assert.equal((await f.post(f.app({ ...ENV, AGENT_PRODUCT_SELECTION_ENABLED: '0' }), { action: 'open', token: f.launch() })).status, 404);
  const otherHost = await request(f.a).post(`/agenpaz/api/b/${BSK}`).set('Host', 'api.example').set('Origin', ORIGIN)
    .set('Content-Type', 'application/json').send({ action: 'open', token: f.launch() });
  assert.equal(otherHost.status, 404);
  const crossSite = await request(f.a).post(`/agenpaz/api/b/${BSK}`).set('Host', 'buyer.example').set('Origin', 'https://evil.example')
    .set('Content-Type', 'application/json').send({ action: 'open', token: f.launch() });
  assert.equal(crossSite.status, 403);
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(opened.status, 200);
  assert.equal(opened.headers['set-cookie'], undefined);
  assert.equal(opened.headers['cache-control'], 'no-store');
  const page = await request(f.a).get(`/agenpaz/b/${BSK}`).set('Host', 'buyer.example');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.doesNotMatch(page.text, /<script>|style=|bsk_/, 'a static shell: nothing inline, no id');
  assert.doesNotMatch(page.text, /agenpas\b(?!\/assets)/i, 'buyers see agenpaz');
  for (const asset of ['basket.js', 'basket.css']) {
    assert.equal((await request(f.a).get(`/agenpas/assets/${asset}`).set('Host', 'buyer.example')).status, 200, asset);
    await assertPacked(f.a, { host: 'buyer.example', path: `/agenpas/assets/${asset}`, file: fs.readFileSync(path.join(__dirname, '..', 'src', 'basket', 'assets', asset)) });
  }
});

test('the first view groups lines by store and starts each pick from the agent\'s variant or the only option', async () => {
  const f = fixture();
  const v = await f.opened();
  assert.equal(v.state, 'choose');
  assert.deepEqual(v.stores.map((s) => [s.store_no, s.merchant, s.lines.map((l) => l.line_no)]), [[1, 'goods.example', [1]], [2, 'shop.example', [2, 3]]]);
  assert.deepEqual([lineOf(v, 1).picks, lineOf(v, 1).variant_id], [['S'], '101'], 'the suggested variant, preselected');
  assert.deepEqual([lineOf(v, 2).picks, lineOf(v, 2).variant_id], [[null], null]);
  assert.deepEqual([lineOf(v, 3).picks, lineOf(v, 3).variant_id, lineOf(v, 3).quantity], [['Default Title'], '301', 2]);
  assert.equal(typeof v.session, 'string');
  assert.equal(f.store.reads, 3);
  assert.deepEqual(lineOf(v, 2).choices.map((c) => c.listed_minor), [1400, 1400], 'the store says US dollars: its prices from the start');
});

test('a store that prices in another currency: no price on the page, and the checked one still comes', async () => {
  const f = fixture();
  f.store.cookie = 'cart_currency=CAD; path=/';
  const v = await f.opened();
  assert.equal(v.stores.flatMap((s) => s.lines).flatMap((l) => l.choices).some((c) => 'listed_minor' in c), false);
  const picked = await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Coral'] } }, v.session);
  const ready = await f.post(f.a, { action: 'check', version: picked.body.version }, v.session);
  assert.deepEqual([ready.body.state, lineOf(ready.body, 1).unit_minor], ['approve', 1600]);
});

test('a store without a named currency is asked for it when the page opens, never while the buyer waits for the check', async () => {
  const f = fixture();
  f.store.cookie = null;
  const v = await f.opened();
  const extra = () => f.store.asked.filter((url) => url.endsWith('.json')).length;
  assert.equal(extra(), 3, 'once for each item');
  const picked = await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Coral'] } }, v.session);
  f.clock.t += 6 * 60 * 1000;
  f.store.asked.length = 0;
  const ready = await f.post(f.a, { action: 'check', version: picked.body.version }, v.session);
  assert.equal(ready.body.state, 'approve');
  const fresh = f.store.asked.slice(-3);
  assert.deepEqual(fresh.map((url) => url.endsWith('.js')), [true, true, true]);
  assert.equal(extra(), 0);
});

test('choose, check every store, approve once: the backend gets the limits it computed and the screen\'s hash', async () => {
  const f = fixture();
  let v = await f.opened();
  let r = await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Coral'] } }, v.session);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  v = r.body;
  assert.equal(lineOf(v, 2).variant_id, '202');
  r = await f.post(f.a, { action: 'check', version: v.version }, v.session);
  v = r.body;
  assert.equal(v.state, 'approve', JSON.stringify(v));
  assert.deepEqual(f.calls.filter((c) => c[0] === 'check').map((c) => [c[1], c[2]]), [[1, { 1: '101' }], [2, { 2: '202', 3: '301' }]]);
  // goods: 1600 + 240 + 1000; shop: 1400 + 2 x 500 = 2400, + 360 + 1000
  assert.deepEqual(v.stores.map((s) => s.limit_minor), [2840, 3760]);
  assert.equal(v.total_limit_minor, 6600);
  assert.equal(lineOf(v, 3).unit_minor, 500);
  r = await f.confirm(v);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.state, 'placing', 'after the approval the page follows each store');
  assert.deepEqual(r.body.stores.map((s) => [s.merchant, s.state, s.limit_minor]),
    [['goods.example', 'approved', 2840], ['shop.example', 'approved', 3760]]);
  assert.equal(r.body.total_limit_minor, 6600);
  const sent = f.calls.find((c) => c[0] === 'approve')[1];
  const started = f.calls.find((c) => c[0] === 'presence')[1];
  assert.deepEqual(sent.limits, { 1: 2840, 2: 3760 });
  assert.match(sent.display_hash, /^[0-9a-f]{64}$/);
  assert.equal(sent.consent_version, 'agenpaz-basket-v1');
  assert.deepEqual({ ...sent, presence_ref: undefined }, { ...started, presence_ref: undefined },
    'the passkey was started for exactly the terms and screen the approval sends');
  assert.equal(sent.presence_ref, 'vpk_fixture_0001');
  const again = await f.post(f.a, { action: 'approve', version: r.body.version, confirmed: true, presence_ref: sent.presence_ref }, r.body.session);
  assert.equal(f.calls.filter((c) => c[0] === 'approve').length, 1, 'an approved basket is shown, never approved twice');
  assert.equal(again.body.state, 'placing');
});

test('the check refuses an incomplete pick before the backend, and a priced line that disagrees with the store', async () => {
  const f = fixture({ checkPrice: { units: { 202: 1500 } } });
  let v = await f.opened();
  let r = await f.post(f.a, { action: 'check', version: v.version }, v.session);
  assert.deepEqual(r.body.refused, { line_no: 2, reason: 'choose_option' });
  assert.equal(f.calls.filter((c) => c[0] === 'check').length, 1, 'store 1 checked; store 2 waits for a pick');
  v = (await f.post(f.a, { action: 'draft', version: r.body.version, picks: { 2: ['Coral'] } }, r.body.session)).body;
  r = await f.post(f.a, { action: 'check', version: v.version }, v.session);
  assert.deepEqual(r.body.refused, { store_no: 2, line_no: 2, reason: 'price_mismatch' });
  assert.equal(r.body.state, 'choose');
  assert.deepEqual(f.b.checks, {}, 'the mismatched check is dropped');
});

test('a store refusal names its line; the buyer removes that store and approves the rest', async () => {
  const f = fixture({ checkPrice: { refuse: { 2: { code: 'variant_out_of_stock', line_no: 3 } } } });
  let v = await f.opened();
  v = (await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Rose'] } }, v.session)).body;
  let r = await f.post(f.a, { action: 'check', version: v.version }, v.session);
  assert.deepEqual(r.body.refused, { store_no: 2, line_no: 3, reason: 'variant_out_of_stock' });
  r = await f.post(f.a, { action: 'remove_store', version: r.body.version, store_no: 2 }, r.body.session);
  assert.deepEqual(r.body.stores.map((s) => [s.state, s.reason || null]), [['pending', null], ['skipped', 'buyer_removed']]);
  r = await f.post(f.a, { action: 'check', version: r.body.version }, r.body.session);
  assert.equal(r.body.state, 'approve');
  assert.equal(r.body.total_limit_minor, 2840);
  const last = await f.post(f.a, { action: 'remove_store', version: r.body.version, store_no: 1 }, r.body.session);
  assert.equal(last.status, 409, 'never the last store');
});

test('a store that changed after the check sends the buyer back before anything is approved', async () => {
  const f = fixture();
  let v = await f.opened();
  v = (await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Rose'] } }, v.session)).body;
  v = (await f.post(f.a, { action: 'check', version: v.version }, v.session)).body;
  assert.equal(v.state, 'approve');
  f.store.products[TINT].variants[0].price = 1700;
  const r = await f.post(f.a, { action: 'presence', version: v.version, confirmed: true }, v.session);
  assert.deepEqual(r.body.refused, { store_no: 2, line_no: 2, reason: 'store_changed' });
  assert.equal(r.body.state, 'choose');
  assert.equal(f.calls.filter((c) => c[0] === 'presence' || c[0] === 'approve').length, 0, 'no passkey for terms that moved');
});

test('basket omits conditional terms from every buyer line and leaves each store limit unchanged', async () => {
  const f = fixture();
  let v = await f.opened();
  v = (await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Coral'] } }, v.session)).body;
  v = (await f.post(f.a, { action: 'check', version: v.version }, v.session)).body;
  assert.equal(v.state, 'approve');
  const line = f.b.checks[2].lines[0];
  line.promotion = { status: 'conditional', currency: 'USD', checkout_verified: false,
    offers: [{ kind: 'free_shipping', threshold_minor: 5900, boundary: 'inclusive' }] };
  const read = async () => (await f.post(f.a, { action: 'read' }, v.session)).body;
  const shown = await read();
  assert.equal(shown.state, 'approve');
  assert.equal(lineOf(shown, 2).variant_id, '202');
  assert.doesNotMatch(JSON.stringify(shown), /promotion|free_shipping|threshold_minor/);
  assert.deepEqual(shown.stores.map(s => s.limit_minor), [2840, 3760]);
  assert.equal(shown.total_limit_minor, 6600);
  line.promotion_notice = 'untrusted notice';
  assert.doesNotMatch(JSON.stringify(await read()), /promotion|untrusted notice/);
});

test('an expired check is checked again before the approval', async () => {
  const f = fixture();
  let v = await f.opened();
  v = (await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Rose'] } }, v.session)).body;
  v = (await f.post(f.a, { action: 'check', version: v.version }, v.session)).body;
  f.clock.t += 901 * 1000;
  const read = await f.post(f.a, { action: 'read' }, v.session);
  assert.equal(read.body.state, 'choose', 'the terms ran out');
  assert.equal((await f.post(f.a, { action: 'presence', version: read.body.version, confirmed: true }, read.body.session)).status, 409);
});

test('the link: session required, bound to the buyer, ends with the basket; transfer gives a 5-minute link', async () => {
  const f = fixture();
  const v = await f.opened();
  assert.equal((await f.post(f.a, { action: 'read' })).status, 401);
  assert.equal((await f.post(f.a, { action: 'open', token: f.launch({ userRef: 'usr_someoneElse0001' }) })).status, 404);
  assert.equal((await f.post(f.a, { action: 'open', token: f.launch({ agentId: 'agent_other' }) })).status, 404);
  const t = await f.post(f.a, { action: 'transfer' }, v.session);
  const url = new URL(t.body.url);
  assert.equal(url.pathname, `/agenpaz/b/${BSK}`);
  const claims = verifyBasketToken(url.hash.slice(3), { kind: KIND.launch, basketId: BSK, aud: ORIGIN, secret: SECRET, now: f.clock.t });
  assert.equal(claims.claims.exp - claims.claims.iat, 300);
  f.clock.t = (f.b.expires_at + 1) * 1000;
  const late = await f.post(f.a, { action: 'open', token: f.launch({ now: f.clock.t - 60_000 }) });
  assert.deepEqual([late.status, late.body.reason], [401, 'expired']);
});

test('drafts must fit the store: unknown lines, wrong lengths and sold-out options are refused', async () => {
  const f = fixture();
  f.store.products[TINT].variants[1].available = false;
  const v = await f.opened();
  for (const picks of [{ 9: ['Rose'] }, { 2: ['Rose', 'x'] }, { 2: ['Coral'] }, { 2: 'Rose' }, []]) {
    const r = await f.post(f.a, { action: 'draft', version: v.version, picks }, v.session);
    assert.equal(r.status, 400, JSON.stringify(picks));
  }
  assert.equal((await f.post(f.a, { action: 'draft', version: v.version + 1, picks: { 2: ['Rose'] } }, v.session)).status, 409);
  assert.equal(f.calls.filter((c) => c[0] === 'state').length, 0);
});

test('"Change an option" goes back from the approval screen with every pick kept', async () => {
  const f = fixture();
  let v = await f.opened();
  v = (await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Rose'] } }, v.session)).body;
  assert.equal((await f.post(f.a, { action: 'edit', version: v.version }, v.session)).status, 409, 'only from the approval screen');
  v = (await f.post(f.a, { action: 'check', version: v.version }, v.session)).body;
  assert.equal(v.state, 'approve');
  const back = (await f.post(f.a, { action: 'edit', version: v.version }, v.session)).body;
  assert.equal(back.state, 'choose');
  assert.deepEqual([lineOf(back, 1).picks, lineOf(back, 2).picks, lineOf(back, 3).picks], [['S'], ['Rose'], ['Default Title']]);
  assert.deepEqual(f.b.checks, {}, 'the checks go: a change is checked again');
});


async function approvedBasket() {
  const f = fixture();
  const v = await f.opened();
  let r = await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Coral'] } }, v.session);
  r = await f.post(f.a, { action: 'check', version: r.body.version }, r.body.session);
  r = await f.confirm(r.body);
  assert.equal(r.body.state, 'placing');
  return { f, v: r.body };
}

test('placing: each store’s state is shown, a paused store asks the buyer, and a finished basket is done', async () => {
  const { f, v } = await approvedBasket();
  f.placeStore(1, 'placed', { purchase_id: 'ap_' + '1'.repeat(24) });
  f.placeStore(2, 'paused', { purchase_id: 'ap_' + '2'.repeat(24), reason: 'over_limit', asked_minor: 4110 });
  let r = await f.post(f.a, { action: 'read' }, v.session);
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'placing');
  assert.deepEqual(r.body.stores.map((s) => [s.state, s.asked_minor]), [['placed', undefined], ['paused', 4110]]);
  assert.ok(!JSON.stringify(r.body).includes('ap_'), 'the page never sees a purchase id');
  const paused = r.body.stores[1];

  const ask = (over) => ({ action: 'store_presence', store_no: 2, store_version: paused.version, confirmed: true, ...over });
  assert.equal((await f.post(f.a, ask({ store_version: paused.version - 1 }), r.body.session)).status, 409);
  assert.equal((await f.post(f.a, ask({ store_no: 1, store_version: r.body.stores[0].version }), r.body.session)).status, 409);
  assert.equal((await f.post(f.a, ask({ limit_minor: 1 }), r.body.session)).status, 400,
    'the page never names an amount: the store’s own ask is approved');
  assert.equal((await f.post(f.a, ask({ confirmed: false }), r.body.session)).status, 400);
  const started = await f.post(f.a, ask(), r.body.session);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual(started.body.presence, { store_no: 2, presence_ref: 'vpk_fixture_0002', kind: 'card_passkey', step: { challenge: 'fixture' } });
  assert.deepEqual(f.calls.find((c) => c[0] === 'store_presence'), ['store_presence', 2, { store_version: paused.version, limit_minor: 4110 }]);
  const reapprove = (over) => ({ action: 'reapprove_store', store_no: 2, store_version: paused.version, confirmed: true,
    presence_ref: 'vpk_fixture_0002', ...over });
  for (const over of [{ confirmed: undefined }, { confirmed: false }, { presence_ref: undefined }, { presence_ref: 'bad ref' }]) {
    const body = reapprove(over);
    for (const k of Object.keys(over)) if (over[k] === undefined) delete body[k];
    assert.equal((await f.post(f.a, body, r.body.session)).status, 400, JSON.stringify(over));
  }
  const notYet = await f.post(f.a, reapprove(), started.body.session);
  assert.deepEqual([notYet.status, notYet.body.refused], [200, { store_no: 2, reason: 'buyer_presence_required' }],
    'a passkey the buyer has not passed approves nothing');
  assert.equal(notYet.body.stores[1].state, 'paused');
  f.passkeys.passed.add('vpk_fixture_0001');
  const basketsOwn = await f.post(f.a, reapprove({ presence_ref: 'vpk_fixture_0001' }), notYet.body.session);
  assert.equal(basketsOwn.body.refused.reason, 'buyer_presence_required', 'the basket’s passkey cannot raise a store');
  f.passkeys.passed.add('vpk_fixture_0002');
  r = await f.post(f.a, reapprove(), basketsOwn.body.session);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(f.calls.filter((c) => c[0] === 'reapprove').at(-1),
    ['reapprove', 2, { store_version: paused.version, limit_minor: 4110, presence_ref: 'vpk_fixture_0002' }]);
  assert.deepEqual(r.body.stores.map((s) => [s.state, s.limit_minor]), [['placed', 2840], ['approved', 4110]]);

  f.placeStore(2, 'placed');
  f.b.phase = 'finished';
  r = await f.post(f.a, { action: 'read' }, r.body.session);
  assert.equal(r.body.state, 'done');
});

test('placing: the buyer skips a paused store', async () => {
  const { f, v } = await approvedBasket();
  f.placeStore(2, 'paused', { purchase_id: 'ap_' + '2'.repeat(24), reason: 'over_limit', asked_minor: 4110 });
  let r = await f.post(f.a, { action: 'read' }, v.session);
  r = await f.post(f.a, { action: 'skip_store', store_no: 2, store_version: r.body.stores[1].version }, r.body.session);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.stores[1], { store_no: 2, merchant: 'shop.example', state: 'skipped', version: 3, reason: 'buyer_skipped', limit_minor: 3760 });
  const again = await f.post(f.a, { action: 'skip_store', store_no: 2, store_version: 2 }, r.body.session);
  assert.equal(again.status, 409);
});


// ── photos ──────────────────────────────────────────────────────────────────────────────────────────────────

const lineIn = (v, no) => v.stores.flatMap((s) => s.lines).find((l) => l.line_no === no);

test('photos: opaque keys in the view, bytes from our own API, never a store URL', async () => {
  const f = fixture();
  const v = await f.opened();
  assert.ok(!/cdn|https?:/.test(JSON.stringify(v)), 'no photo URL reaches the page');
  const tee = lineIn(v, 1);
  const tint = lineIn(v, 2);
  assert.match(tee.product_photo, /^[0-9a-f]{16}$/);
  assert.equal(tint.product_photo, undefined, 'the tint has only an option photo');
  assert.match(tint.choices.find((c) => c.id === '202').photo, /^[0-9a-f]{16}$/);
  assert.equal(lineIn(v, 3).product_photo, undefined);

  let r = await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, v.session);
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/jpeg');
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.equal(Buffer.from(r.body).toString(), 'tee-jpeg-bytes');
  r = await f.post(f.a, { action: 'photo', line_no: 1, variant_id: '102' }, v.session);
  assert.equal(Buffer.from(r.body).toString(), 'tee-jpeg-bytes', 'an option without its own photo shows the product');
  r = await f.post(f.a, { action: 'photo', line_no: 2, variant_id: '202' }, v.session);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.deepEqual(f.fetched, ['https://cdn.shopify.com/s/files/1/tee.jpg', 'https://cdn.shopify.com/s/files/1/tee.jpg',
    'https://shop.example/cdn/shop/files/coral.png']);
  const reads = f.calls.filter((c) => c[0] === 'read').length;
  await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, v.session);
  assert.equal(f.calls.filter((c) => c[0] === 'read').length, reads, 'a photo needs no backend read while the view is fresh');
});

test('photos: refused for a line without one, a bad body, no session, and once the basket is approved', async () => {
  const f = fixture();
  const v = await f.opened();
  for (const [body, status] of [
    [{ action: 'photo', line_no: 3, variant_id: 'product' }, 404],
    [{ action: 'photo', line_no: 2, variant_id: '201' }, 404],
    [{ action: 'photo', line_no: 9, variant_id: 'product' }, 404],
    [{ action: 'photo', line_no: '1', variant_id: 'product' }, 400],
    [{ action: 'photo', line_no: 1, variant_id: 'https://x.example/a.jpg' }, 400],
    [{ action: 'photo', line_no: 1 }, 400],
  ]) {
    const r = await f.post(f.a, body, v.session);
    assert.equal(r.status, status, JSON.stringify(body));
  }
  assert.equal((await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' })).status, 401);
  let r = await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Coral'] } }, v.session);
  r = await f.post(f.a, { action: 'check', version: r.body.version }, r.body.session);
  r = await f.confirm(r.body);
  assert.equal(r.body.state, 'placing');
  const after = await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, r.body.session);
  assert.equal(after.status, 404, 'approved: nothing left to choose, no photos');
});

test('photos: limited per basket; a fetch that is not an image is not served; no fetcher, no keys', async () => {
  const f = fixture({ limits: { photo: { capacity: 2, refillPerSecond: 0 } } });
  const v = await f.opened();
  const ask = () => f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, v.session);
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429);

  const html = fixture({ images: { 'https://cdn.shopify.com/s/files/1/tee.jpg': { ok: true, type: 'text/html', body: Buffer.from('<p>') } } });
  const w = await html.opened();
  assert.equal((await html.post(html.a, { action: 'photo', line_no: 1, variant_id: 'product' }, w.session)).status, 404);

  const none = fixture({ images: null });
  const u = await none.opened();
  assert.ok(!JSON.stringify(u).includes('photo'), 'without the image fetcher the page shows no photos');
  assert.equal((await none.post(none.a, { action: 'photo', line_no: 1, variant_id: 'product' }, u.session)).status, 404);
});


// ── the buyer is present at the money step (ADR-035 D7.1) and the review's fixes ──────────────────────────────

async function readyBasket() {
  const f = fixture();
  const v = await f.opened();
  let r = await f.post(f.a, { action: 'draft', version: v.version, picks: { 2: ['Coral'] } }, v.session);
  r = await f.post(f.a, { action: 'check', version: r.body.version }, r.body.session);
  assert.equal(r.body.state, 'approve');
  return { f, v: r.body };
}

test('the agent holding the link cannot approve: no passkey, an unpassed one, or one for other terms', async () => {
  const { f, v } = await readyBasket();
  // The agent's own call, through the page API with the bearer session (an Origin header is any caller's to set).
  for (const presence_ref of ['vpk_made_up_by_agent', 'vpk_fixture_0001']) {
    const r = await f.post(f.a, { action: 'approve', version: v.version, confirmed: true, presence_ref }, v.session);
    assert.deepEqual([r.status, r.body.state, r.body.refused], [200, 'approve', { reason: 'buyer_presence_required' }], presence_ref);
  }
  const started = await f.post(f.a, { action: 'presence', version: v.version, confirmed: true }, v.session);
  const ref = started.body.presence.presence_ref;
  let r = await f.post(f.a, { action: 'approve', version: v.version, confirmed: true, presence_ref: ref }, started.body.session);
  assert.deepEqual(r.body.refused, { reason: 'buyer_presence_required' }, 'started but never passed by the buyer');
  for (const body of [{ action: 'approve', version: v.version, confirmed: true },
    { action: 'approve', version: v.version, presence_ref: ref }, { action: 'approve', version: v.version, confirmed: true, presence_ref: 'x y' }]) {
    assert.equal((await f.post(f.a, body, r.body.session)).status, 409, JSON.stringify(body));
  }
  assert.equal(f.b.phase, 'ready');
  assert.equal(f.b.approval, null, 'nothing was approved');
});

test('with no verifier (today), "Confirm with passkey" says so and approves nothing', async () => {
  const { f, v } = await readyBasket();
  f.passkeys.down = true;
  const r = await f.post(f.a, { action: 'presence', version: v.version, confirmed: true }, v.session);
  assert.deepEqual([r.status, r.body.state, r.body.refused, r.body.presence], [200, 'approve', { reason: 'buyer_presence_unavailable' }, undefined]);
  assert.equal(f.b.phase, 'ready');
});

test('photos stop at once when the basket closes here, and within 30 s when it closes elsewhere; no session renews', async () => {
  let f = fixture();
  let v = await f.opened();
  assert.equal((await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, v.session)).status, 200);
  const closed = await f.post(f.a, { action: 'cancel', version: v.version }, v.session);
  assert.deepEqual(closed.body, { state: 'closed' }, 'a closed basket renews no session');
  assert.equal((await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, v.session)).status, 404);

  f = fixture();
  v = await f.opened();
  assert.equal((await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, v.session)).status, 200);
  f.b.phase = 'closed'; // the agent or another tab closed it
  f.clock.t += 31 * 1000;
  assert.equal((await f.post(f.a, { action: 'photo', line_no: 1, variant_id: 'product' }, v.session)).status, 404);
});

test('an open basket at its expiry: the session ends with it, and nothing is drafted or renewed at the edge', async () => {
  const f = fixture();
  const v = await f.opened();
  // The session's lifetime is 30 minutes; keep it fresh until a minute before the basket ends.
  f.b.expires_at = Math.floor(f.clock.t / 1000) + 600;
  let r = await f.post(f.a, { action: 'read' }, v.session);
  const claims = verifyBasketToken(r.body.session, { kind: KIND.session, basketId: BSK, aud: ORIGIN, secret: SECRET, now: f.clock.t });
  assert.equal(claims.claims.exp, f.b.expires_at, 'never past the open basket');
  f.clock.t = (f.b.expires_at + 1) * 1000;
  assert.deepEqual((await f.post(f.a, { action: 'read' }, r.body.session)).body, { error: 'link_invalid', reason: 'expired' });
  // Half a second before: still answered, and the session it renews still ends with the basket.
  f.clock.t = f.b.expires_at * 1000 - 500;
  const fresh = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(fresh.status, 200);
  assert.equal(verifyBasketToken(fresh.body.session, { kind: KIND.session, basketId: BSK, aud: ORIGIN, secret: SECRET, now: f.clock.t })
    .claims.exp, f.b.expires_at);
  f.clock.t = f.b.expires_at * 1000;
  const edge = await f.post(f.a, { action: 'draft', version: f.b.version, picks: {} }, fresh.body.session);
  assert.deepEqual([edge.status, edge.body.reason], [401, 'expired'], 'at the second it ends, nothing is drafted or renewed');
  assert.equal(f.calls.filter((c) => c[0] === 'state').length, 0);
});

test('after the approval the page goes on past the basket’s expiry, up to its own horizon', async () => {
  const { f } = await approvedBasket();
  const t0 = Math.floor(f.clock.t / 1000);
  f.b.expires_at = t0 + 300; // the basket would have expired five minutes after the approval
  f.b.approval.approval_expires_at = t0 + 1800;
  for (const s of f.b.stores) s.limit_approved_at = t0;
  f.placeStore(2, 'paused', { purchase_id: 'ap_' + '2'.repeat(24), reason: 'over_limit', asked_minor: 4110 });
  let session = (await f.post(f.a, { action: 'open', token: f.launch({ notAfter: t0 + 300 }) })).body.session;
  const horizonS = t0 + 1800 + 2 * 3600;
  const exp = (tok) => verifyBasketToken(tok, { kind: KIND.session, basketId: BSK, aud: ORIGIN, secret: SECRET, now: f.clock.t }).claims.exp;
  assert.equal(exp(session), t0 + 1800, 'a session after the approval lives its full 30 minutes, past the basket’s expiry');
  f.clock.t = (t0 + 600) * 1000;
  const read = await f.post(f.a, { action: 'read' }, session);
  assert.equal(read.body.state, 'placing');
  const started = await f.post(f.a, { action: 'store_presence', store_no: 2, store_version: read.body.stores[1].version, confirmed: true },
    read.body.session);
  assert.equal(started.body.presence.store_no, 2, 'a paused store’s own passkey starts after the basket’s expiry');
  session = started.body.session;
  // The page polls every few seconds; a poll every 20 minutes is enough to keep it here.
  for (let t = t0 + 1800; t < horizonS - 60; t += 1200) {
    f.clock.t = t * 1000;
    const r = await f.post(f.a, { action: 'read' }, session);
    assert.equal(r.status, 200, `t=${t - t0}`);
    assert.equal(r.body.state, 'placing', 'never "expired": stores may be charging');
    session = r.body.session;
    assert.ok(exp(session) <= horizonS);
  }
  f.clock.t = (horizonS + 1) * 1000;
  const late = await f.post(f.a, { action: 'read' }, session);
  assert.deepEqual([late.status, late.body.reason], [401, 'expired'], 'past the horizon, the link ends');
});

test('a paused store with no well-formed ask is not offered for a passkey', async () => {
  const { f, v } = await approvedBasket();
  f.placeStore(2, 'paused', { purchase_id: 'ap_' + '2'.repeat(24), reason: 'over_limit', asked_minor: null });
  let r = await f.post(f.a, { action: 'read' }, v.session);
  const paused = r.body.stores[1];
  r = await f.post(f.a, { action: 'store_presence', store_no: 2, store_version: paused.version, confirmed: true }, r.body.session);
  assert.equal(r.status, 409);
  f.b.stores[1].asked_minor = f.b.stores[1].limit_minor; // not above the limit
  r = await f.post(f.a, { action: 'store_presence', store_no: 2, store_version: paused.version, confirmed: true }, v.session);
  assert.equal(r.status, 409);
  assert.equal(f.calls.filter((c) => c[0] === 'store_presence').length, 0);
});

test('the approval screen shows the limit the backend enforces, never the check’s own', async () => {
  const { f, v } = await readyBasket();
  f.b.termsLimits = { 1: 2840, 2: 3800 }; // the terms (what approve enforces and the hash covers) differ from check 2's 3760
  const r = await f.post(f.a, { action: 'read' }, v.session);
  assert.equal(r.body.state, 'approve');
  assert.deepEqual(r.body.stores.map((s) => [s.limit_minor, s.parts === null]), [[2840, false], [3800, true]],
    'the terms’ number; a breakdown only where it adds up to it');
  assert.equal(r.body.total_limit_minor, 6640);
});


test('a walled or failing store is an outage of its own lines: the basket opens, nothing is cached, the next read works', async () => {
  for (const status of [403, 429, 503]) {
    const f = fixture();
    f.store.status = { [TINT]: status };
    const v = await f.opened();
    assert.equal(v.state, 'choose', String(status));
    assert.deepEqual([lineOf(v, 2).unreadable, lineOf(v, 1).unreadable, lineOf(v, 3).unreadable],
      ['store_unavailable', undefined, undefined], 'only the walled product’s line');
    const r = await f.post(f.a, { action: 'check', version: v.version }, v.session);
    assert.deepEqual(r.body.refused, { line_no: 2, reason: 'store_unavailable' });
    f.store.status = {};
    const back = await f.post(f.a, { action: 'read' }, r.body.session);
    assert.equal(lineOf(back.body, 2).unreadable, undefined, 'the store is read again, not remembered as down');
    assert.equal(lineOf(back.body, 2).picks.length, 1);
  }
});


test('a store that does not answer at the money step keeps the basket ready, every check, and the passkey', async () => {
  const { f, v } = await readyBasket();
  const checks = JSON.stringify(f.b.checks);
  const before = f.calls.length;
  // The buyer starts the passkey and passes it; then the store walls the approval's re-read.
  const started = await f.post(f.a, { action: 'presence', version: v.version, confirmed: true }, v.session);
  const ref = started.body.presence.presence_ref;
  f.passkeys.passed.add(ref);
  f.store.status = { [TINT]: 429 };
  const out = await f.post(f.a, { action: 'approve', version: v.version, confirmed: true, presence_ref: ref }, started.body.session);
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.state, out.body.refused], ['approve', { store_no: 2, line_no: 2, reason: 'store_unavailable' }]);
  assert.equal(f.b.phase, 'ready');
  assert.equal(JSON.stringify(f.b.checks), checks, 'no draft: every check stands');
  assert.equal(f.calls.slice(before).filter((c) => c[0] === 'state' || c[0] === 'approve').length, 0);
  // The store answers again: the same passkey approves.
  f.store.status = {};
  const done = await f.post(f.a, { action: 'approve', version: v.version, confirmed: true, presence_ref: ref }, out.body.session);
  assert.equal(done.body.state, 'placing', JSON.stringify(done.body));
  assert.equal(f.calls.find((c) => c[0] === 'approve')[1].presence_ref, ref);
});

test('a store that does not answer when the passkey would start: no step starts, the basket stays ready', async () => {
  const { f, v } = await readyBasket();
  const before = f.calls.length;
  f.store.status = { [TINT]: 503 };
  const out = await f.post(f.a, { action: 'presence', version: v.version, confirmed: true }, v.session);
  assert.deepEqual([out.body.state, out.body.refused, out.body.presence], ['approve', { store_no: 2, line_no: 2, reason: 'store_unavailable' }, undefined]);
  assert.equal(f.b.phase, 'ready');
  assert.equal(f.calls.slice(before).filter((c) => c[0] === 'presence' || c[0] === 'state').length, 0);
});

test('a timeout or a network failure is the line\'s outage too; our own refusals are still the basket\'s 503', async () => {
  const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  const timeout = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND shop.example'), { code: 'ENOTFOUND' });
  const tls = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('cert'), { code: 'CERT_HAS_EXPIRED' }) });
  for (const err of [reset, timeout, dns, tls]) {
    const f = fixture();
    f.store.throws = { [TINT]: err };
    const v = await f.opened();
    assert.equal(lineOf(v, 2).unreadable, 'store_unavailable', err.message);
    assert.equal(lineOf(v, 1).unreadable, undefined);
  }
  for (const err of [Object.assign(new Error('merchant endpoint must resolve to a public address'), { code: 'PIVOTA_SSRF_LITERAL' }),
    new RangeError('a bug')]) {
    const f = fixture();
    f.store.throws = { [TINT]: err };
    const r = await f.post(f.a, { action: 'open', token: f.launch() });
    assert.deepEqual([r.status, r.body.error], [503, 'unavailable'], err.message);
  }
});
