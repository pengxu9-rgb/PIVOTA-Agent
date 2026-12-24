'use strict';

// src/selection/router.js: the picker's JSON API on the AgenPas host (Chance fix plan step 5a). Two router instances
// share ONE in-memory backend (the row is the backend's; nothing but a 30 s store cache lives in the gateway). The store
// is a stub fetch. No cookie anywhere: the session travels in X-Selection-Session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const { createSelectionRouter, SESSION_HEADER } = require('../src/selection/router');
const { KIND, mintSelectionToken } = require('../src/selection/token');
const { assertPacked } = require('./_support/packedAssets.cjs');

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
const AP = 'ap_' + '1'.repeat(24);
const T0 = 1_800_000_000_000;

function storeProduct(over = {}) {
  return {
    id: 7001, handle: 'glow-serum', title: 'Glow Serum',
    options: [{ name: 'Size', position: 1, values: ['30 ml', '50 ml'] }],
    variants: [
      { id: 101, title: '30 ml', options: ['30 ml'], available: true, price: 2800 },
      { id: 102, title: '50 ml', options: ['50 ml'], available: true, price: 4200 },
    ],
    ...over,
  };
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function fixture({ quoteUnit, approveLost = false, images = true, limits } = {}) {
  const clock = { t: T0 };
  const store = { product: storeProduct(), reads: 0 };
  const row = {
    selection_id: SEL, agent_id: AGENT, gateway_user_ref: USER, status: 'awaiting_buyer', phase: 'choosing', version: 1,
    expires_at: T0 / 1000 + 86400, merchant_domain: 'shop.example', product_url: PDP, suggested_variant_id: null,
    purchase_id: null, data: {}, offer_expires_at: null, approval: null,
  };
  const calls = [];
  const view = () => ({ ...JSON.parse(JSON.stringify(row)) });
  const advance = (phase, extra = {}) => {
    Object.assign(row, { phase, version: row.version + 1, ...extra });
    row.status = { choosing: 'awaiting_buyer', verified: 'awaiting_buyer', review_required: 'awaiting_buyer' }[phase] || phase;
  };
  let lose = approveLost;
  const backend = {
    async read(id, agentId) {
      calls.push(['read']);
      return id === SEL && agentId === AGENT ? { kind: 'ok', status: 200, body: view() } : { kind: 'refused', status: 404, code: 'selection_not_found' };
    },
    async state(id, agentId, body) {
      calls.push(['state', body.action]);
      if (body.version !== row.version) return { kind: 'refused', status: 409, code: 'selection_stale' };
      if (body.action === 'cancel') advance('closed');
      else advance('choosing', { data: body.data });
      return { kind: 'ok', status: 200, body: view() };
    },
    async eligibility(id, agentId, body) {
      calls.push(['eligibility']);
      return { kind: 'ok', status: 200, body: { selection_id: SEL, eligible: body.variant_ids, refused: {} } };
    },
    async quote(id, agentId, body) {
      calls.push(['quote', body.variant_id]);
      if (body.version !== row.version) return { kind: 'refused', status: 409, code: 'selection_stale' };
      const v = store.product.variants.find((x) => String(x.id) === body.variant_id);
      const quote = { variant_id: body.variant_id, unit_minor: quoteUnit ?? v.price, currency: 'USD', product_name: 'Catalog name', variant_title: v.title };
      advance('verified', { data: { ...row.data, quote }, offer_expires_at: Math.floor(clock.t / 1000) + 900 });
      return { kind: 'ok', status: 200, body: { ...view(), quote } };
    },
    async approve(id, agentId, body) {
      calls.push(['approve', body]);
      if (row.phase === 'verified') {
        if (body.version !== row.version) return { kind: 'refused', status: 409, code: 'selection_stale' };
        advance('starting', { approval: { variant_id: body.variant_id, unit_minor: body.unit_minor, display_hash: body.display_hash } });
      }
      if (row.phase === 'starting' || row.phase === 'started') {
        advance('started', { purchase_id: AP });
        if (lose) {
          lose = false;
          return { kind: 'unavailable', code: 'timeout' };
        }
        return { kind: 'ok', status: 200, body: { ...view(), purchase: { purchase_id: AP } } };
      }
      return { kind: 'refused', status: 409, code: 'selection_stale' };
    },
  };
  const fetchStore = async (url) => {
    store.reads++;
    (store.asked = store.asked || []).push(url);
    assert.equal(url, PDP + '.js');
    const status = store.status || 200;
    const headers = { 'content-type': status === 200 ? 'application/json' : 'text/html', ...(store.cookie ? { 'set-cookie': store.cookie } : {}) };
    return { status, redirected: false, headers: new Headers(headers), text: async () => JSON.stringify(store.product) };
  };
  const minted = [];
  const imageGets = [];
  const app = (env = ENV) => {
    const a = express();
    a.use(express.json());
    a.use(createSelectionRouter({
      backend, fetchStore, env, now: () => clock.t, limits,
      imageFetcher: images ? {
        async get(url) {
          imageGets.push(url);
          return { ok: true, type: 'image/png', body: PNG };
        },
      } : undefined,
      mintCheckoutLink: (input) => {
        minted.push(input);
        return `${ORIGIN}/agenpaz/p/${input.purchaseId}#t=fixture`;
      },
    }));
    return a;
  };
  const a = app();
  const b = app();
  const post = (server, body, session) => {
    let r = request(server).post(`/agenpaz/api/s/${SEL}`).set('Host', 'buyer.example').set('Origin', ORIGIN)
      .set('Sec-Fetch-Site', 'same-origin').set('Content-Type', 'application/json');
    if (session) r = r.set(SESSION_HEADER, session);
    return r.send(body);
  };
  const launch = (over = {}) => mintSelectionToken({
    kind: KIND.launch, selectionId: SEL, agentId: AGENT, userRef: USER, aud: ORIGIN, secret: SECRET, now: clock.t, ...over });
  return { a, b, app, post, launch, row, store, calls, clock, minted, imageGets, backend };
}

test('dark unless configured, on the AgenPas host only; exact Origin; no cookie is ever set', async () => {
  const f = fixture();
  const off = f.app({ ...ENV, AGENT_PRODUCT_SELECTION_ENABLED: '0' });
  assert.equal((await f.post(off, { action: 'open', token: f.launch() })).status, 404);
  const sameKeyAsAgenpas = f.app({ ...ENV, AGENT_SELECTION_LINK_SECRET: ENV.AGENPAS_LINK_SECRET });
  assert.equal((await f.post(sameKeyAsAgenpas, { action: 'open', token: f.launch() })).status, 404);
  const otherHost = await request(f.a).post(`/agenpaz/api/s/${SEL}`).set('Host', 'api.example').set('Origin', ORIGIN)
    .set('Content-Type', 'application/json').send({ action: 'open', token: f.launch() });
  assert.equal(otherHost.status, 404);
  const crossSite = await request(f.a).post(`/agenpaz/api/s/${SEL}`).set('Host', 'buyer.example').set('Origin', 'https://evil.example')
    .set('Content-Type', 'application/json').send({ action: 'open', token: f.launch() });
  assert.equal(crossSite.status, 403);
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(opened.status, 200);
  assert.equal(opened.headers['set-cookie'], undefined);
  assert.equal(opened.headers['cache-control'], 'no-store');
});

test('open -> choose -> verified offer -> approve -> AgenPas checkout, across two instances', async () => {
  const f = fixture();
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(opened.body.state, 'choose_variant');
  assert.equal(opened.body.name, 'Glow Serum');
  // The store's .js names no currency: no list price is shown until the backend quotes one.
  assert.deepEqual(opened.body.choices.map((c) => [c.id, c.checkout, c.listed_minor]), [['101', true, undefined], ['102', true, undefined]]);
  const selected = await f.post(f.b, { action: 'select', version: opened.body.version, variant_id: '102' }, opened.body.session);
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  assert.equal(selected.body.state, 'verified_offer');
  assert.equal(selected.body.unit_minor, 4200);
  assert.equal(selected.body.option, '50 ml'); // the store's name, which the approval hash covers
  const approved = await f.post(f.a, { action: 'approve', version: selected.body.version, confirmed: true }, selected.body.session);
  assert.deepEqual([approved.body.state, approved.body.url], ['checkout', `${ORIGIN}/agenpaz/p/${AP}#t=fixture`]);
  assert.deepEqual(f.minted.at(-1), { purchaseId: AP, agentId: AGENT, userRef: USER });
  const sent = f.calls.find((c) => c[0] === 'approve')[1];
  assert.equal(sent.variant_id, '102');
  assert.equal(sent.unit_minor, 4200);
  assert.match(sent.display_hash, /^[0-9a-f]{64}$/);
  // Re-entry: the same link later answers the checkout again.
  const again = await f.post(f.b, { action: 'open', token: f.launch() });
  assert.equal(again.body.state, 'checkout');
});

test('the store says its prices are US dollars: they are shown from the start, and still after a pick', async () => {
  const f = fixture();
  f.store.cookie = 'cart_currency=USD; path=/';
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.deepEqual(opened.body.choices.map((c) => c.listed_minor), [2800, 4200]);
  const selected = await f.post(f.a, { action: 'select', version: opened.body.version, variant_id: '102' }, opened.body.session);
  assert.deepEqual([selected.body.state, selected.body.unit_minor, selected.body.choices[0].listed_minor], ['verified_offer', 4200, 2800]);
});

test('the currency is asked for when the page opens, never while the buyer waits for a pick or the approval', async () => {
  const f = fixture();
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.deepEqual(f.store.asked, [PDP + '.js', PDP + '.json']);
  f.clock.t += 6 * 60 * 1000;
  f.store.asked.length = 0;
  const selected = await f.post(f.a, { action: 'select', version: opened.body.version, variant_id: '102' }, opened.body.session);
  assert.equal(selected.body.state, 'verified_offer');
  const approved = await f.post(f.a, { action: 'approve', version: selected.body.version, confirmed: true }, selected.body.session);
  assert.equal(approved.body.state, 'checkout');
  assert.deepEqual(f.store.asked, [PDP + '.js', PDP + '.js']);
});

test('picker ignores agent-only promotions even on an exact verified quote', async () => {
  const f = fixture();
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const picked = await f.post(f.b, { action: 'select', version: opened.body.version, variant_id: '102' }, opened.body.session);
  assert.equal(picked.body.promotion_notice, undefined);
  const quote = f.row.data.quote;
  quote.promotion = { status: 'conditional', currency: 'USD', checkout_verified: false,
    offers: [{ kind: 'free_shipping', threshold_minor: 5900, boundary: 'exclusive' }] };
  const read = async () => (await f.post(f.b, { action: 'read' }, picked.body.session)).body;
  const shown = await read();
  assert.equal(shown.state, 'verified_offer');
  assert.equal(shown.unit_minor, 4200);
  assert.doesNotMatch(JSON.stringify(shown), /promotion|threshold_minor|free_shipping/);
  quote.promotion.private = 'sensitive';
  quote.promotion_notice = 'untrusted notice';
  assert.doesNotMatch(JSON.stringify(await read()), /promotion|sensitive|untrusted notice/);
  assert.equal(f.calls.some(c => c[0] === 'approve'), false);
});

test('the backend quote must agree exactly with the store: otherwise the buyer chooses again', async () => {
  const f = fixture({ quoteUnit: 4100 });
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const selected = await f.post(f.a, { action: 'select', version: opened.body.version, variant_id: '102' }, opened.body.session);
  assert.equal(selected.body.state, 'choose_variant');
  assert.deepEqual(selected.body.refused, { variant_id: '102', reason: 'price_mismatch' });
  assert.equal(f.calls.some((c) => c[0] === 'approve'), false);
});

test('a product renamed before approve is "changed", not an error, and nothing is approved', async () => {
  const f = fixture();
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const selected = await f.post(f.a, { action: 'select', version: opened.body.version, variant_id: '101' }, opened.body.session);
  f.store.product = storeProduct({ title: 'Glow Serum (new formula)' });
  const approved = await f.post(f.a, { action: 'approve', version: selected.body.version, confirmed: true }, selected.body.session);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.changed, true);
  assert.equal(approved.body.state, 'choose_variant');
  assert.equal(f.calls.some((c) => c[0] === 'approve'), false);
});

test('a lost approve answer: the page shows check_status, and a read on another instance hands over to checkout', async () => {
  const f = fixture({ approveLost: true });
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const selected = await f.post(f.a, { action: 'select', version: opened.body.version, variant_id: '101' }, opened.body.session);
  const lost = await f.post(f.a, { action: 'approve', version: selected.body.version, confirmed: true }, selected.body.session);
  assert.equal(lost.body.state, 'check_status');
  const read = await f.post(f.b, { action: 'read' }, lost.body.session);
  assert.deepEqual([read.body.state, read.body.url], ['checkout', `${ORIGIN}/agenpaz/p/${AP}#t=fixture`]);
});

test('tokens: a session is required after open; replayed launch links keep working until expiry; wrong selection, user or kind is refused', async () => {
  const f = fixture();
  assert.equal((await f.post(f.a, { action: 'read' })).status, 401);
  const token = f.launch();
  assert.equal((await f.post(f.a, { action: 'open', token })).status, 200);
  assert.equal((await f.post(f.b, { action: 'open', token })).status, 200); // reusable within its lifetime
  const otherSel = mintSelectionToken({ kind: KIND.launch, selectionId: 'sel_' + 'd'.repeat(24), agentId: AGENT, userRef: USER, aud: ORIGIN, secret: SECRET, now: f.clock.t });
  assert.equal((await f.post(f.a, { action: 'open', token: otherSel })).status, 401);
  const otherUser = f.launch({ userRef: 'usr_someoneElse0001' });
  assert.equal((await f.post(f.a, { action: 'open', token: otherUser })).status, 404);
  const otherAgent = f.launch({ agentId: 'agent_other' });
  assert.equal((await f.post(f.a, { action: 'open', token: otherAgent })).status, 404);
  assert.equal((await f.post(f.a, { action: 'read' }, token)).status, 401); // a launch token is not a session
  f.clock.t += 86400 * 1000;
  const expired = await f.post(f.a, { action: 'open', token });
  assert.deepEqual([expired.status, expired.body.reason], [401, 'expired']);
});

test('transfer ("Open in browser") answers a 5-minute launch link for the same selection', async () => {
  const f = fixture();
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const moved = await f.post(f.a, { action: 'transfer' }, opened.body.session);
  assert.equal(moved.body.state, 'transfer');
  const [path, frag] = moved.body.url.split('#s=');
  // Exactly the page: never the agent's `?in_app=1`, so the offer does not follow the buyer into the real browser.
  assert.equal(path, `${ORIGIN}/agenpaz/s/${SEL}`);
  const claims = JSON.parse(Buffer.from(frag.split('.')[1], 'base64url').toString());
  assert.equal(claims.exp - claims.iat, 300);
  assert.equal((await f.post(f.b, { action: 'open', token: frag })).status, 200);
});

test('draft keeps a partial pick; cancel closes; a stale version is refused', async () => {
  const f = fixture();
  const p = storeProduct({
    options: [{ name: 'Format', position: 1, values: ['Full', 'Mini'] }, { name: 'Shade', position: 2, values: ['Rose', 'Nude'] }],
    variants: [
      { id: 201, title: 'Full / Rose', options: ['Full', 'Rose'], available: true, price: 3000 },
      { id: 202, title: 'Mini / Nude', options: ['Mini', 'Nude'], available: true, price: 1500 },
    ],
  });
  f.store.product = p;
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const width = opened.body.model.axes.length;
  const picks = Array(width).fill(null);
  picks[0] = opened.body.model.rows[0].values[0];
  const drafted = await f.post(f.a, { action: 'draft', version: opened.body.version, picks }, opened.body.session);
  assert.equal(drafted.status, 200, JSON.stringify(drafted.body));
  assert.deepEqual(drafted.body.picks, picks);
  assert.equal((await f.post(f.a, { action: 'cancel', version: opened.body.version }, opened.body.session)).status, 409);
  const closed = await f.post(f.a, { action: 'cancel', version: drafted.body.version }, drafted.body.session);
  assert.equal(closed.body.state, 'closed');
});

test('the page: a static shell on the AgenPas host only, strict CSP, no store, nothing from the request in it', async () => {
  const f = fixture();
  const page = await request(f.a).get(`/agenpaz/s/${SEL}`).set('Host', 'buyer.example');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.headers['content-security-policy'], /script-src 'self'; style-src 'self'; img-src 'self' data:/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.ok(!page.text.includes(SEL));
  assert.ok(!/<script>|<style>| style=| on[a-z]+=/.test(page.text), 'nothing inline');
  assert.match(page.text, /src="\/agenpas\/assets\/select\.js"/);
  for (const [name, type] of [['select.js', /javascript/], ['select.css', /text\/css/]]) {
    const asset = await request(f.a).get(`/agenpas/assets/${name}`).set('Host', 'buyer.example');
    assert.equal(asset.status, 200, name);
    assert.match(asset.headers['content-type'], type);
    await assertPacked(f.a, { host: 'buyer.example', path: `/agenpas/assets/${name}`, file: fs.readFileSync(path.join(__dirname, '..', 'src', 'selection', 'assets', name)) });
  }
  // The agent's in-app marker (step 6) is read by the page script only: the same shell, nothing from it in the page.
  const inApp = await request(f.a).get(`/agenpaz/s/${SEL}?in_app=1`).set('Host', 'buyer.example');
  assert.equal(inApp.status, 200);
  assert.equal(inApp.text, page.text);
  for (const id of ['toBrowser', 'finishToBrowser', 'transfer', 'transferUrl', 'copy', 'openBrowser', 'notNow']) {
    assert.match(page.text, new RegExp(`id="${id}"`), id);
  }
  assert.match(page.text, /id="toBrowser" class="aux to-browser" hidden/);
  assert.match(page.text, /id="openBrowser" class="action" target="_blank" rel="noreferrer" hidden/);
  assert.equal((await request(f.a).get(`/agenpaz/s/${SEL}`).set('Host', 'api.example')).status, 404);
  const off = f.app({ ...ENV, AGENT_PRODUCT_SELECTION_ENABLED: '0' });
  assert.equal((await request(off).get(`/agenpaz/s/${SEL}`).set('Host', 'buyer.example')).status, 404);
  assert.equal((await request(off).get('/agenpas/assets/select.js').set('Host', 'buyer.example')).status, 404);
});

test('photos: the view names opaque keys, never a URL; `photo` fetches only what this selection named, for its buyer', async () => {
  const f = fixture();
  f.store.product = storeProduct({
    featured_image: '//cdn.shopify.com/s/files/1/0001/serum.jpg',
    variants: [
      { id: 101, title: '30 ml', options: ['30 ml'], available: true, price: 2800, featured_image: { src: 'https://cdn.shopify.com/s/files/1/0001/small.jpg' } },
      { id: 102, title: '50 ml', options: ['50 ml'], available: true, price: 4200 },
    ],
  });
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(opened.body.photos, true);
  assert.match(opened.body.product_photo, /^[0-9a-f]{16}$/);
  assert.match(opened.body.choices[0].photo, /^[0-9a-f]{16}$/);
  assert.equal(opened.body.choices[1].photo, undefined);
  assert.ok(!JSON.stringify(opened.body).includes('cdn.shopify.com'));
  const small = await f.post(f.a, { action: 'photo', variant_id: '101' }, opened.body.session).buffer(true);
  assert.equal(small.status, 200);
  assert.equal(small.headers['content-type'], 'image/png');
  assert.equal(f.imageGets.at(-1), 'https://cdn.shopify.com/s/files/1/0001/small.jpg');
  // An option without its own photo falls back to the product's; another instance reads the row first.
  await f.post(f.b, { action: 'photo', variant_id: '102' }, opened.body.session).buffer(true);
  assert.equal(f.imageGets.at(-1), 'https://cdn.shopify.com/s/files/1/0001/serum.jpg');
  for (const bad of [{ action: 'photo', variant_id: 'https://evil.example/x.png' }, { action: 'photo', url: 'x', variant_id: '101' }]) {
    assert.equal((await f.post(f.a, bad, opened.body.session)).status, 400);
  }
  assert.equal((await f.post(f.a, { action: 'photo', variant_id: '101' })).status, 401);
  const none = fixture({ images: false });
  const plain = await none.post(none.a, { action: 'open', token: none.launch() });
  assert.equal(plain.body.photos, false);
});

// ---- follow-up fixes (controller review of gw#2727-2732): expiry, photos, store reads -------------------------------
const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
const sessionToken = (f, over = {}) => mintSelectionToken({
  kind: KIND.session, selectionId: SEL, agentId: AGENT, userRef: USER, aud: ORIGIN, secret: SECRET, now: f.clock.t, ...over });

async function toCheckout(f) {
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const selected = await f.post(f.a, { action: 'select', version: opened.body.version, variant_id: '101' }, opened.body.session);
  const approved = await f.post(f.a, { action: 'approve', version: selected.body.version, confirmed: true }, selected.body.session);
  assert.equal(approved.body.state, 'checkout');
  return approved.body;
}

test('expiry ends every answer: a started row mints no checkout link once expired, whatever session the client holds', async () => {
  const f = fixture();
  await toCheckout(f);
  f.row.expires_at = Math.floor(f.clock.t / 1000) + 120;
  // A session that outlives the row (as every renewal did before this fix) is still stopped by the row's own expiry.
  const longSession = sessionToken(f);
  assert.ok(claimsOf(longSession).exp > f.row.expires_at);
  const before = f.minted.length;
  const live = await f.post(f.a, { action: 'read' }, longSession);
  assert.deepEqual([live.status, live.body.state], [200, 'checkout']);
  assert.equal(f.minted.length, before + 1);
  assert.ok(claimsOf(live.body.session).exp <= f.row.expires_at, 'a renewed session never passes the row expiry');
  f.clock.t = f.row.expires_at * 1000;
  for (const body of [{ action: 'read' }, { action: 'transfer' }, { action: 'photo', variant_id: '101' }]) {
    const r = await f.post(f.b, body, longSession);
    assert.deepEqual([r.status, r.body.error, r.body.reason], [401, 'link_invalid', 'expired'], body.action);
  }
  const reopened = await f.post(f.a, { action: 'open', token: f.launch() }); // a launch token still in its own life
  assert.deepEqual([reopened.status, reopened.body.reason], [401, 'expired']);
  assert.equal(f.minted.length, before + 1, 'no checkout link minted after expiry');
});

test('a client reading every 50 s cannot renew past the expiry (it used to get a fresh session and link each time)', async () => {
  const f = fixture();
  await toCheckout(f);
  f.row.expires_at = Math.floor(f.clock.t / 1000) + 200;
  let session = sessionToken(f);
  const statuses = [];
  for (let i = 0; i < 8; i++) {
    const r = await f.post(f.a, { action: 'read' }, session);
    statuses.push(r.status);
    if (r.status === 200) session = r.body.session;
    f.clock.t += 50 * 1000;
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 401, 401, 401, 401]);
});

test('transfer: inside the last 5 minutes the link ends with the selection; after it, a clean 401 (never a 503)', async () => {
  const f = fixture();
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  f.row.expires_at = Math.floor(f.clock.t / 1000) + 100;
  const moved = await f.post(f.a, { action: 'transfer' }, opened.body.session);
  assert.equal(moved.status, 200);
  assert.equal(claimsOf(moved.body.url.split('#s=')[1]).exp, f.row.expires_at);
  f.clock.t = (f.row.expires_at + 1) * 1000;
  const late = await f.post(f.a, { action: 'transfer' }, sessionToken(f, { now: f.clock.t - 60_000 }));
  assert.deepEqual([late.status, late.body.reason], [401, 'expired']);
});

test('photos: limited per selection (429), and none once the selection is closed or expired', async () => {
  const f = fixture({ limits: { photo: { capacity: 2, refillPerSecond: 0 } } });
  f.store.product = storeProduct({ featured_image: '//cdn.shopify.com/s/files/1/0001/serum.jpg' });
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  const s = opened.body.session;
  assert.equal((await f.post(f.a, { action: 'photo', variant_id: '101' }, s).buffer(true)).status, 200);
  assert.equal((await f.post(f.a, { action: 'photo', variant_id: 'product' }, s).buffer(true)).status, 200);
  const third = await f.post(f.a, { action: 'photo', variant_id: '101' }, s);
  assert.deepEqual([third.status, third.body.error], [429, 'rate_limited']);
  assert.equal(f.imageGets.length, 2);

  const g = fixture();
  const gOpen = await g.post(g.a, { action: 'open', token: g.launch() });
  // expired: the entry's own expiry refuses without a backend read
  g.row.expires_at = Math.floor(g.clock.t / 1000) + 10;
  const fresh = await g.post(g.a, { action: 'read' }, gOpen.body.session); // the entry now carries the new expiry
  g.clock.t += 11 * 1000;
  const reads = g.calls.filter((c) => c[0] === 'read').length;
  const expired = await g.post(g.a, { action: 'photo', variant_id: '101' }, sessionToken(g, { now: g.clock.t - 1000 }));
  assert.deepEqual([fresh.status, expired.status, expired.body.reason], [200, 401, 'expired']);
  assert.equal(g.calls.filter((c) => c[0] === 'read').length, reads);

  const h = fixture();
  const hOpen = await h.post(h.a, { action: 'open', token: h.launch() });
  const cancelled = await h.post(h.a, { action: 'cancel', version: hOpen.body.version }, hOpen.body.session);
  assert.equal(cancelled.body.state, 'closed');
  assert.equal((await h.post(h.a, { action: 'photo', variant_id: '101' }, cancelled.body.session)).status, 404);
  assert.equal(h.imageGets.length, 0);
});

test('store reads are capped per merchant host across selections, not only per selection', async () => {
  const f = fixture({ limits: { hostRead: { capacity: 1, refillPerSecond: 0 } } });
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(opened.status, 200);
  f.clock.t += 31 * 1000; // past the 30 s store cache: the next view reads the store again
  const again = await f.post(f.a, { action: 'read' }, opened.body.session);
  assert.deepEqual([again.status, again.body.error, again.body.reason], [409, 'store_read_failed', 'read_refused']);
  assert.equal(f.store.reads, 1);
});

test('a store that walls the read (403) is a retryable outage: 503, the selection untouched, the next read works', async () => {
  const f = fixture();
  f.store.status = 403;
  const walled = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.deepEqual([walled.status, walled.body.error], [503, 'unavailable']);
  assert.equal(f.calls.some((c) => c[0] === 'state'), false);
  f.store.status = 200;
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.state, 'choose_variant');
});

// One call may ask the backend about 100 options; a store page may list 250. An option nobody asked about is unknown
// (the quote decides), never "not available".
test('a product with more options than one check may ask: the rest stay choosable, and a refused one stays refused', async () => {
  const f = fixture();
  const names = Array.from({ length: 130 }, (_, i) => `Set ${i + 1}`);
  f.store.product = storeProduct({
    options: [{ name: 'Set', position: 1, values: names }],
    variants: names.map((name, i) => ({ id: 1001 + i, title: name, options: [name], available: i !== 4, price: 2800 + i })),
  });
  const asked = [];
  f.backend.eligibility = async (id, agentId, body) => {
    asked.push(body.variant_ids);
    return { kind: 'ok', status: 200, body: { selection_id: SEL, eligible: body.variant_ids.filter((v) => v !== '1003'), refused: { 1003: 'row_variant_unverified' } } };
  };
  const opened = await f.post(f.a, { action: 'open', token: f.launch() });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.deepEqual(asked.map((ids) => ids.length), [100]);
  const checkout = opened.body.choices.map((c) => c.checkout);
  // 1005 is sold out, so the 100 asked are 1001..1101 without it.
  assert.deepEqual(checkout.slice(0, 101), names.slice(0, 101).map((_, i) => i !== 2 && i !== 4));
  assert.deepEqual(checkout.slice(101), Array(29).fill(null));
  const picked = await f.post(f.a, { action: 'select', version: opened.body.version, variant_id: '1130' }, opened.body.session);
  assert.deepEqual([picked.status, picked.body.state, picked.body.variant_id], [200, 'verified_offer', '1130'], JSON.stringify(picked.body));
});

test('the option from the chat is named to the page only while its switch is on, until a pick or a quote', async () => {
  const f = fixture();
  Object.assign(f.row, { suggested_variant_id: '102', data: { chosen_in_chat: true } });
  const view = async (env) => (await f.post(f.app(env), { action: 'open', token: f.launch() })).body;
  assert.equal('chosen_in_chat' in await view(ENV), false);
  const ON = { ...ENV, AGENT_SELECTION_CHAT_CHOICE_ENABLED: '1' };
  const named = await view(ON);
  assert.deepEqual([named.state, named.suggested, named.chosen_in_chat], ['choose_variant', '102', true]);
  const on = f.app(ON);
  // A quote for either option, then the same row after the offer ran out: the page's own word counts from then on.
  const quoted = await f.post(on, { action: 'select', version: named.version, variant_id: '101' }, named.session);
  assert.deepEqual([quoted.body.state, quoted.body.chosen_in_chat], ['verified_offer', false]);
  assert.equal(f.row.data.chosen_in_chat, true);
  f.clock.t += 16 * 60 * 1000;
  const later = await view(ON);
  assert.deepEqual([later.expired_offer, later.chosen_in_chat], [true, false]);
  for (const [suggested_variant_id, data] of [[null, { chosen_in_chat: true }], ['102', { chosen_in_chat: 'yes' }], ['102', null], ['102', { picks: [null] }]]) {
    Object.assign(f.row, { phase: 'choosing', suggested_variant_id, data });
    assert.equal((await view(ON)).chosen_in_chat, false);
  }
});

test('a page the chat closed says so; a cancelled one answers what it did', async () => {
  const f = fixture();
  f.row.phase = 'closed';
  const answer = async (data) => {
    f.row.data = data;
    const { session, ...body } = (await f.post(f.a, { action: 'open', token: f.launch() })).body;
    return body;
  };
  assert.deepEqual(await answer({ closed_by: 'chat' }), { state: 'closed', closed_by: 'chat' });
  for (const data of [null, {}, { picks: [null] }, { closed_by: 'someone' }]) assert.deepEqual(await answer(data), { state: 'closed' });
});
