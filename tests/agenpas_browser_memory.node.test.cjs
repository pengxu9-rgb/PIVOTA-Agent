'use strict';

// The remembered browser (AGENPAS_BROWSER_MEMORY_ENABLED; src/agenpas/browserMemory.js, docs/agenpas.md): the cookie the card
// step's acceptance sets, who sees a browser's saved cards, and the hand-over to another browser. The router on a bare
// Express app with stub backends, and the backend consent client against a stubbed fetch. Placeholder data. Loopback only.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const supertest = require('supertest');

const browserMemory = require('../src/agenpas/browserMemory');
const config = require('../src/agenpas/config');
const { createAgenpasRouter } = require('../src/agenpas/router');
const { createBackendConsentWriter } = require('../src/agenpas/purchaseReader');
const { mintLinkToken } = require('../src/agenpas/linkToken');

const PUBLIC_HOST = 'agenpas.example';
const AUD = `https://${PUBLIC_HOST}`;
const SECRET = 'browser-memory-test-secret-0123456789abcdef';
const PID = 'pp_0123456789abcdef01234567';
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const CLAIMS = Object.freeze({ purchaseId: PID, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture', aud: AUD });
const ENV_ON = Object.freeze({
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: SECRET, AGENPAS_PUBLIC_BASE_URL: AUD, AGENPAS_CARD_PICKER_ENABLED: '1',
  AGENPAS_CONSENT_ENABLED: '1', AGENPAS_LEGAL_HOSTS: 'legal.example', AGENPAS_BROWSER_MEMORY_ENABLED: '1',
});
const ENV_OFF = Object.freeze({ ...ENV_ON, AGENPAS_BROWSER_MEMORY_ENABLED: undefined });
const COOKIE = 'c'.repeat(43);
const STRANGER = 'd'.repeat(43);
const BUYER = browserMemory.buyerOf(COOKIE);
const OFFER = Object.freeze({ id: 'offer0123456789abcdef0123456789ab', issued_at: '2026-12-22T11:59:50Z' });
const HANDLE = 'a'.repeat(24);
const LEGAL = { terms_url: 'https://legal.example/terms', privacy_url: 'https://legal.example/privacy', terms_version: 't-1', privacy_version: 'p-1' };

const servers = [];
test.after(() => { for (const srv of servers) srv.close(); });

const base = (state, over) => ({
  purchase_id: PID, rail: 'a2a', rail_purchase_id: 'ap_0123456789abcdef01234567', state,
  totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 2349 }, poll_after_seconds: 5,
  detail: { merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', quantity: 1 }, ...over,
});
const cardStep = (over = {}) => base('needs_payment_method', {
  browser_memory: true, next_action: { kind: 'card_binding', expires_at: '2026-12-22T12:20:00Z', consent_required: true },
  consent: { required: true, available: true, satisfied: false, step: 'card_binding', ...LEGAL, offer: { ...OFFER } }, ...over,
});
const choosing = (over = {}) => base('locking', {
  browser_buyer: BUYER, consent: { required: true, available: true, satisfied: true, step: 'approval', ...LEGAL },
  card_choice: { confirmed: false, expires_at: '2026-12-22T12:30:00Z',
    cards: [{ handle: HANDLE, network: 'visa', last4: '4242', added_at: '2026-12-20T00:00:00Z', selected: true }] },
  ...over,
});

function setup(purchase, { env = ENV_ON, answers = [{ kind: 'recorded', linked: true }], card } = {}) {
  const writes = [];
  const choices = [];
  const logs = [];
  const queue = [...answers];
  const log = (...x) => logs.push(JSON.stringify(x));
  const a = express();
  a.use(createAgenpasRouter({
    env, now: () => NOW, busyWait: async () => {}, logger: { info: log, warn: log, error: log },
    reader: {
      async read() { return { kind: 'accepted', purchase }; },
      async submitCardChoice(claims, handle) { choices.push(handle); return { kind: 'accepted', purchase: card || choosing({ card_choice: { ...choosing().card_choice, confirmed: true, expires_at: null } }) }; },
    },
    consentWriter: { async record(claims, consent) { writes.push(consent); return queue.length > 1 ? queue.shift() : queue[0]; } },
  }));
  const token = mintLinkToken({ ...CLAIMS, secret: SECRET, now: NOW });
  const call = async (method, path, { cookie, handed, body } = {}) => {
    const srv = await new Promise((resolve) => { const s = http.createServer(a); s.listen(0, '127.0.0.1', () => { servers.push(s); resolve(s); }); });
    let r = supertest(srv)[method](`/agenpas/api/p/${PID}${path}`).set('Host', PUBLIC_HOST).set('X-Agenpas-Link', token)
      .set('Origin', AUD).set('Sec-Fetch-Site', 'same-origin').set('X-Agenpas-Shows', 'ship-to');
    if (cookie) r = r.set('Cookie', `other=1; ${browserMemory.COOKIE}=${cookie}`);
    if (handed) r = r.set('X-Agenpas-Browser', handed);
    return method === 'post' ? r.send(body) : r;
  };
  return {
    writes, choices, logs,
    read: (o) => call('get', '', o),
    accept: (remember, o = {}) => call('post', '/consent', { ...o, body: { step: 'card_binding', offer_id: OFFER.id, issued_at: OFFER.issued_at, ...(remember === undefined ? {} : { remember }) } }),
    choose: (body, o = {}) => call('post', '/card-choice', { ...o, body }),
  };
}
const cookiesOf = (res) => res.headers['set-cookie'] || [];
const valueOf = (res) => /^__Host-agenpaz_browser=([^;]*);/.exec(cookiesOf(res)[0] || '')?.[1];

test('the flag needs the card choice', () => {
  assert.equal(config.browserMemory(ENV_ON), true);
  for (const over of [{ AGENPAS_BROWSER_MEMORY_ENABLED: undefined }, { AGENPAS_CARD_PICKER_ENABLED: undefined }, { AGENPAS_CONSENT_ENABLED: undefined }, { AGENPAS_ENABLED: undefined }]) {
    assert.equal(config.browserMemory({ ...ENV_ON, ...over }), false);
  }
});

test('accepting with the notice on: the backend gets only the hash, the browser gets the cookie, neither is logged', async () => {
  const s = setup(cardStep());
  const res = await s.accept(true);
  assert.equal(res.status, 200);
  const value = valueOf(res);
  assert.match(value, /^[A-Za-z0-9_-]{43}$/);
  assert.match(cookiesOf(res)[0], /; Path=\/; Max-Age=15552000; Secure; HttpOnly; SameSite=Strict$/);
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0].browser_buyer, crypto.createHash('sha256').update(`agenpaz-browser/v1:${value}`).digest('hex'));
  assert.equal('remember' in s.writes[0], false);
  const said = s.logs.join('') + JSON.stringify(res.body) + JSON.stringify(s.writes);
  assert.equal(said.includes(value), false);
  assert.equal((s.logs.join('') + JSON.stringify(res.body)).includes(s.writes[0].browser_buyer), false);
  // The next assistant's purchase in this browser: the same cookie, so the same browser.
  const next = setup(cardStep());
  assert.equal(valueOf(await next.accept(true, { cookie: value })), value);
  assert.equal(next.writes[0].browser_buyer, s.writes[0].browser_buyer);
});

test('a junk cookie is not a browser: a new one is made', async () => {
  const s = setup(cardStep());
  const value = valueOf(await s.accept(true, { cookie: 'short' }));
  assert.match(value, /^[A-Za-z0-9_-]{43}$/);
});

test('"Don\'t remember" / "Not you?": nothing is linked, and a browser that was remembered is forgotten', async () => {
  const s = setup(cardStep());
  const fresh = await s.accept(false);
  assert.deepEqual([fresh.status, cookiesOf(fresh).length, 'browser_buyer' in s.writes[0]], [200, 0, false]);
  const known = await s.accept(false, { cookie: COOKIE });
  assert.match(cookiesOf(known)[0], /^__Host-agenpaz_browser=; Path=\/; Max-Age=0; Secure; HttpOnly; SameSite=Strict$/);
  assert.equal('browser_buyer' in s.writes[1], false);
});

test('never without the notice: no `remember`, the backend not offering it, or the flag off records exactly as before', async () => {
  for (const [purchase, env, remember] of [[cardStep(), ENV_ON, undefined], [cardStep({ browser_memory: undefined }), ENV_ON, true], [cardStep(), ENV_OFF, true]]) {
    const s = setup(purchase, { env, answers: [{ kind: 'recorded' }] });
    const res = await s.accept(remember, { cookie: COOKIE });
    assert.equal(res.status, 200);
    assert.deepEqual(s.writes, [{ step: 'card_binding', offer_id: OFFER.id, issued_at: OFFER.issued_at, terms_version: 't-1', privacy_version: 'p-1' }]);
    assert.equal(cookiesOf(res).length, 0);
  }
});

test('`remember` is a boolean on the card step only', async () => {
  const s = setup(cardStep());
  for (const bad of ['true', 1, null]) assert.equal((await s.accept(bad)).status, 400);
  assert.equal(s.writes.length, 0);
});

test('it never costs the buyer the step: busy is tried again, then accepted without the browser; so is a refusal', async () => {
  const busy = { kind: 'browser_busy', code: 'browser_busy' };
  const once = setup(cardStep(), { answers: [busy, { kind: 'recorded', linked: true }] });
  assert.ok(valueOf(await once.accept(true)));
  assert.equal(once.writes.length, 2);
  assert.equal(once.writes[0].browser_buyer, once.writes[1].browser_buyer);
  for (const answers of [[busy, busy, busy, busy, busy, { kind: 'recorded' }], [{ kind: 'refused', code: 'x' }, { kind: 'recorded' }]]) {
    const s = setup(cardStep(), { answers });
    const res = await s.accept(true);
    assert.equal(res.status, 200);
    assert.equal(s.writes.length, answers.length);
    assert.equal('browser_buyer' in s.writes.at(-1), false);
    assert.equal(cookiesOf(res).length, 0);
  }
  const notOffered = setup(cardStep(), { answers: [{ kind: 'recorded' }] });
  assert.equal(cookiesOf(await notOffered.accept(true)).length, 0);
});

test('an answer that never came keeps the cookie, so the next try is the same browser', async () => {
  const s = setup(cardStep(), { answers: [{ kind: 'unavailable', code: 'timeout' }, { kind: 'recorded', linked: true }] });
  const lost = await s.accept(true);
  assert.equal(lost.status, 503);
  const again = await s.accept(true, { cookie: valueOf(lost) });
  assert.equal(again.status, 200);
  assert.equal(s.writes[1].browser_buyer, s.writes[0].browser_buyer);
});

test('the notice: `new` or `known`, only on the card step the backend offers it on', async () => {
  const s = setup(cardStep());
  assert.equal((await s.read()).body.browser_memory, 'new');
  assert.equal((await s.read({ cookie: COOKIE })).body.browser_memory, 'known');
  assert.equal('browser_memory' in (await setup(cardStep({ browser_memory: undefined })).read()).body, false);
  assert.equal('browser_memory' in (await setup(choosing({ browser_memory: true })).read({ cookie: COOKIE })).body, false);
  const off = (await setup(cardStep(), { env: ENV_OFF }).read({ cookie: COOKIE })).body;
  assert.equal('browser_memory' in off || 'browser_handover' in off, false);
});

test('saved cards show only in their own browser: the link alone (the agent holds it too) shows none, flag on or off', async () => {
  for (const env of [ENV_ON, ENV_OFF]) {
    const s = setup(choosing(), { env });
    const own = (await s.read({ cookie: COOKIE })).body;
    assert.equal(own.card_choice.cards[0].last4, '4242');
    assert.equal(JSON.stringify(own).includes(BUYER), false);
    for (const o of [{}, { cookie: STRANGER }, { cookie: 'junk' }, { handed: 'e'.repeat(43) }]) {
      const res = await s.read(o);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.card_choice.cards, []);
      assert.equal(res.body.card_choice.withheld, true);
      assert.equal(res.text.includes('4242') || res.text.includes(HANDLE) || res.text.includes(BUYER), false);
    }
  }
  const paid = setup(base('awaiting_buyer_authorization', { browser_buyer: BUYER, payment_card: { network: 'visa', last4: '4242' } }));
  assert.equal((await paid.read()).text.includes('4242'), false);
});

test('a browser the backend names in a shape we do not know: no cards for anyone', async () => {
  for (const owner of [null, '', 7, BUYER.toUpperCase(), { a: 1 }]) {
    const res = await setup(choosing({ browser_buyer: owner })).read({ cookie: COOKIE });
    assert.deepEqual(res.body.card_choice.cards, [], String(owner));
  }
});

test('a purchase with no browser on it is shown as before to anyone with the link', async () => {
  const res = await setup(choosing({ browser_buyer: undefined })).read();
  assert.equal(res.body.card_choice.cards[0].last4, '4242');
  assert.equal('withheld' in res.body.card_choice, false);
});

test('the card choice: only that browser can pick a saved card; anyone else can still add one', async () => {
  const s = setup(choosing());
  const stranger = await s.choose({ handle: HANDLE });
  assert.notEqual(stranger.status, 200);
  assert.deepEqual(s.choices, []);
  assert.equal((await s.choose({ handle: HANDLE }, { cookie: COOKIE })).status, 200);
  const added = await s.choose({ new_card: true });
  assert.equal(added.status, 200);
  assert.equal(s.choices.length, 2);
  assert.equal(added.text.includes('4242'), false);
});

test('the hand-over: given only to a browser with the cookie, for this purchase and this browser', async () => {
  const s = setup(choosing());
  assert.equal('browser_handover' in (await s.read()).body, false);
  const handed = (await s.read({ cookie: COOKIE })).body.browser_handover;
  assert.match(handed, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await s.read({ handed })).body.card_choice.cards[0].last4, '4242');
  assert.equal((await s.choose({ handle: HANDLE }, { handed })).status, 200);
  const strangers = (await s.read({ cookie: STRANGER })).body.browser_handover;
  assert.deepEqual((await s.read({ handed: strangers })).body.card_choice.cards, []);
  assert.deepEqual((await setup(choosing({ browser_buyer: browserMemory.buyerOf(STRANGER) })).read({ handed })).body.card_choice.cards, []);
});

test('the backend client: `browser_buyer` only when given; linked, busy and an older backend are told apart', async () => {
  const consent = { step: 'card_binding', offer_id: OFFER.id, issued_at: OFFER.issued_at, terms_version: 't-1', privacy_version: 'p-1' };
  const run = async (status, answer, extra = {}) => {
    const sent = [];
    const writer = createBackendConsentWriter({
      baseUrl: 'https://backend.example', internalKey: () => 'k'.repeat(40),
      fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } }); },
    });
    return { out: await writer.record(CLAIMS, { ...consent, ...extra }), sent };
  };
  const plain = await run(201, { created: true, browser: 'linked' });
  assert.deepEqual([plain.out, plain.sent], [{ kind: 'recorded' }, [consent]]);
  const linked = await run(201, { created: true, browser: 'linked' }, { browser_buyer: BUYER });
  assert.deepEqual([linked.out, linked.sent], [{ kind: 'recorded', linked: true }, [{ ...consent, browser_buyer: BUYER }]]);
  assert.deepEqual((await run(201, { created: true, browser: 'not_offered' }, { browser_buyer: BUYER })).out, { kind: 'recorded' });
  assert.equal((await run(409, { error: 'browser_busy' }, { browser_buyer: BUYER })).out.kind, 'browser_busy');
  assert.equal((await run(400, { error: 'consent_refused' }, { browser_buyer: BUYER })).out.kind, 'refused');
});
