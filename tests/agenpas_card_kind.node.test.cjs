'use strict';

// Which kind of card the buyer is about to add (the backend's `card_networks`; docs/agenpas.md, "Which kind of card"): the
// view (src/agenpas/view.js), the two POST routes (src/agenpas/router.js) on a bare Express app, the backend writers
// (src/agenpas/purchaseReader.js) against a stubbed fetch, and the dev fixtures. The page's own buttons are in
// agenpas_page_app.node.test.cjs. Placeholder data only. Loopback only.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const supertest = require('supertest');

const { projectPurchaseView } = require('../src/agenpas/view');
const { createAgenpasRouter } = require('../src/agenpas/router');
const { createBackendPurchaseReader, createBackendConsentWriter } = require('../src/agenpas/purchaseReader');
const { mintLinkToken } = require('../src/agenpas/linkToken');

const HOST = 'agenpas.example';
const AUD = `https://${HOST}`;
const PID = 'ap_0123456789abcdef01234567';
const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);
const SECRET = 'card-kind-test-secret-0123456789abcdef-0001';
const CLAIMS = Object.freeze({ purchaseId: PID, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture', aud: AUD });
const ENV = Object.freeze({
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: SECRET, AGENPAS_PUBLIC_BASE_URL: AUD, AGENPAS_CARD_PICKER_ENABLED: '1',
  AGENPAS_CONSENT_ENABLED: '1',
});
const BOTH = ['visa', 'mastercard'];
const NAMED = [{ network: 'visa', label: 'Visa' }, { network: 'mastercard', label: 'Mastercard' }];
const offer = { id: 'fixtureoffer0000000000000001', issued_at: '2026-11-26T12:00:00Z' };
const consent = (step, satisfied = false) => ({
  required: true, available: true, satisfied, step, terms_url: 'https://pivota.cc/terms', privacy_url: 'https://pivota.cc/privacy',
  terms_version: 't-1', privacy_version: 'p-1', ...(satisfied ? {} : { offer }),
});
const body = (state, extra) => ({
  purchase_id: 'pp_aaaaaaaaaaaaaaaaaaaaaaaa', rail: 'a2a', rail_purchase_id: PID, state,
  totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 2349 }, poll_after_seconds: 5,
  detail: { id: PID, merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', quantity: 1 }, ...extra,
});
const first = (extra = {}) => body('needs_payment_method', {
  next_action: { kind: 'card_binding', expires_at: '2026-11-26T12:30:00Z', consent_required: true },
  consent: consent('card_binding'), card_networks: BOTH, ...extra,
});
const choosing = ({ choice, ...extra } = {}) => body('locking', {
  consent: consent('approval', true), card_networks: BOTH,
  card_choice: {
    confirmed: false, expires_at: '2026-11-26T12:30:00Z',
    cards: [{ handle: 'a'.repeat(24), network: 'visa', last4: '4242', added_at: '2026-11-20T00:00:00Z', selected: true }], ...choice,
  },
  ...extra,
});
const view = (b, over = {}) => projectPurchaseView(b, {
  purchaseId: PID, now: NOW, cardPicker: true, consentEnabled: true, legalHosts: ['pivota.cc'], ...over,
});

// ---- the view --------------------------------------------------------------------------------------------------

test('view: the kinds are there, named, wherever the next press opens the card page', () => {
  for (const b of [first(), choosing(), choosing({ consent: { ...consent('approval'), also: 'card_binding' } })]) {
    assert.deepEqual(view(b).card_networks, NAMED);
  }
  assert.deepEqual(view(first({ card_networks: ['mastercard'] })).card_networks, [NAMED[1]]);
});

test('view: no member at all without them, off that step, on the other rail, or once a card is settled', () => {
  const page = { kind: 'card_binding', url: 'https://hosted.example/card', expires_at: '2026-11-26T12:30:00Z' };
  for (const b of [
    first({ card_networks: undefined }), first({ card_networks: [] }), first({ card_networks: 'visa' }), first({ rail: 'reap' }),
    first({ next_action: page, consent: consent('card_binding', true) }), first({ consent: consent('card_binding', true) }),
    choosing({ choice: { confirmed: true, expires_at: null } }), choosing({ choice: { new_card: true } }), choosing({ choice: { new_card_spent: true } }),
    { ...choosing(), state: 'awaiting_buyer_authorization' }, { ...first(), state: 'failed' },
  ]) {
    assert.equal('card_networks' in view(b, { hostedHosts: ['hosted.example'], rails: ['a2a', 'reap'] }), false, JSON.stringify(b).slice(0, 200));
  }
});

test('view: a kind with no name here, a wrong shape or a repeat is left out, never shown as "Card"', () => {
  const raw = ['visa', 'visa', 'newscheme', 'Visa', '<b>', 7, null, 'constructor', 'amex'];
  assert.deepEqual(view(first({ card_networks: raw })).card_networks, [NAMED[0], { network: 'amex', label: 'American Express' }]);
});

test('view: a page that takes one kind of card only is named, beside that page alone', () => {
  const page = { kind: 'card_binding', url: 'https://hosted.example/card', expires_at: '2026-11-26T12:30:00Z' };
  const open = (extra) => view(first({ next_action: page, consent: consent('card_binding', true), card_networks: undefined, card_page_network: 'mastercard', ...extra }),
    { hostedHosts: ['hosted.example'], rails: ['a2a', 'reap'] });
  assert.ok(open().action, 'the page is there to open');
  assert.deepEqual(open().card_page_network, NAMED[1]);
  for (const b of [open({ card_page_network: undefined }), open({ card_page_network: 'newscheme' }), open({ card_page_network: ['mastercard'] }),
    open({ rail: 'reap' }), view(first({ card_page_network: 'mastercard' }))]) assert.equal('card_page_network' in b, false);
});

// ---- the routes ------------------------------------------------------------------------------------------------

async function send(path, payload, read) {
  const calls = [];
  const a = express();
  a.use(createAgenpasRouter({
    env: ENV, now: () => NOW, limits: { ip: { capacity: 1000 } },
    reader: {
      async read() { return { kind: 'accepted', purchase: read }; },
      async submitCardChoice(claims, handle) { calls.push(handle); return { kind: 'accepted', purchase: choosing({ choice: { new_card: true } }) }; },
    },
    consentWriter: { async record(claims, sent) { calls.push(sent); return { kind: 'recorded' }; } },
  }));
  const srv = http.createServer(a);
  await new Promise((resolve) => { srv.listen(0, '127.0.0.1', resolve); });
  try {
    const res = await supertest(srv).post(`/agenpas/api/p/${PID}/${path}`).set('Host', HOST).set('Origin', AUD)
      .set('X-Agenpas-Link', mintLinkToken({ ...CLAIMS, secret: SECRET, now: NOW })).set('Content-Type', 'application/json').send(JSON.stringify(payload));
    return { status: res.status, error: res.body.error, calls };
  } finally {
    srv.close();
  }
}
const terms = (step, extra) => ({ step, offer_id: offer.id, issued_at: offer.issued_at, ...extra });

test('consent: the kind pressed goes on with the card step\'s terms, only one this read offers', async () => {
  const good = await send('consent', terms('card_binding', { card_network: 'mastercard' }), first());
  assert.equal(good.status, 200, JSON.stringify(good));
  assert.deepEqual(good.calls, [terms('card_binding', { card_network: 'mastercard', terms_version: 't-1', privacy_version: 'p-1' })]);
  const none = await send('consent', terms('card_binding'), first());
  assert.equal(none.status, 200);
  assert.equal('card_network' in none.calls[0], false);
  for (const read of [first({ card_networks: ['visa'] }), first({ card_networks: undefined })]) {
    const r = await send('consent', terms('card_binding', { card_network: 'mastercard' }), read);
    assert.deepEqual([r.status, r.error, r.calls], [409, 'consent_stale', []]);
  }
});

test('consent: a kind out of shape, or beside another step\'s terms, is a bad request and nothing is written', async () => {
  for (const [payload, read] of [
    [terms('card_binding', { card_network: 'Visa' }), first()], [terms('card_binding', { card_network: 1 }), first()],
    [terms('card_binding', { card_network: '' }), first()],
    [terms('approval', { card_network: 'visa' }), choosing({ consent: consent('approval') })],
  ]) {
    const r = await send('consent', payload, read);
    assert.deepEqual([r.status, r.calls], [400, []], JSON.stringify(payload));
  }
});

test('card choice: a new card of the kind pressed, only one this read offers', async () => {
  const good = await send('card-choice', { new_card: true, card_network: 'visa' }, choosing());
  assert.equal(good.status, 200, JSON.stringify(good));
  assert.deepEqual(good.calls, [{ newCard: true, cardNetwork: 'visa' }]);
  for (const read of [choosing({ card_networks: ['mastercard'] }), choosing({ card_networks: undefined })]) {
    const r = await send('card-choice', { new_card: true, card_network: 'visa' }, read);
    assert.deepEqual([r.status, r.error, r.calls], [409, 'card_choice_not_offered', []]);
  }
  for (const payload of [{ card_network: 'visa' }, { new_card: false, card_network: 'visa' }, { new_card: true, card_network: 'VISA' },
    { new_card: true, other: 'visa' }, { saved_card: true, card_network: 'visa' }, { handle: 'a'.repeat(24), card_network: 'visa' },
    { new_card: true, card_network: 'visa', more: 1 }]) {
    const r = await send('card-choice', payload, choosing());
    assert.deepEqual([r.status, r.calls], [400, []], JSON.stringify(payload));
  }
});

// ---- what the backend is sent ----------------------------------------------------------------------------------

function stub(status, answer) {
  const sent = [];
  return { sent, fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return { status, text: async () => JSON.stringify(answer) }; } };
}

test('writers: the kind is one more member of the same body, and absent when it was not given', async () => {
  const cards = stub(200, choosing());
  const reader = createBackendPurchaseReader({ baseUrl: 'https://backend.example', internalKey: () => 'k', fetchImpl: cards.fetchImpl });
  assert.equal((await reader.submitCardChoice(CLAIMS, { newCard: true, cardNetwork: 'mastercard' })).kind, 'accepted');
  await reader.submitCardChoice(CLAIMS, { newCard: true });
  assert.deepEqual(cards.sent, [{ new_card: true, card_network: 'mastercard' }, { new_card: true }]);
  const consents = stub(201, { recorded: true });
  const writer = createBackendConsentWriter({ baseUrl: 'https://backend.example', internalKey: () => 'k', fetchImpl: consents.fetchImpl });
  const record = terms('card_binding', { terms_version: 't-1', privacy_version: 'p-1' });
  assert.equal((await writer.record(CLAIMS, { ...record, card_network: 'visa' })).kind, 'recorded');
  await writer.record(CLAIMS, record);
  assert.deepEqual(consents.sent, [{ ...record, card_network: 'visa' }, record]);
});

// ---- a buyer with no card yet, on the card choice --------------------------------------------------------------

const firstCard = (choice = {}, extra = {}) => choosing({ choice: { cards: [], first_card: true, ...choice }, ...extra });

test('view: a choice with no cards is one only as the backend\'s first_card, open and in time', () => {
  assert.deepEqual(view(firstCard()).card_choice, { confirmed: false, first_card: true, cards: [] });
  assert.deepEqual([view(firstCard()).screen, view(firstCard()).card_networks], ['choose_card', NAMED]);
  assert.deepEqual(view(firstCard({ new_card: true })).card_choice, { confirmed: false, first_card: true, new_card: true, cards: [] });
  assert.equal(view(firstCard({}, { consent: { ...consent('approval'), also: 'card_binding' } })).card_choice.consent_pending, true);
  for (const bad of [{ first_card: undefined }, { first_card: 'true' }, { first_card: 1 }, { confirmed: true }, { expires_at: '2026-11-26T11:00:00Z' },
    { expires_at: null }, { cards: [{ handle: 'a'.repeat(24), network: 'visa', last4: '4242', selected: true }] }]) {
    const v = view(firstCard(bad));
    assert.deepEqual([v.screen, 'card_choice' in v], ['unavailable', false], JSON.stringify(bad));
  }
});

test('card choice: with no saved card a new one can be asked for, and nothing else', async () => {
  const good = await send('card-choice', { new_card: true, card_network: 'mastercard' }, firstCard());
  assert.deepEqual([good.status, good.calls], [200, [{ newCard: true, cardNetwork: 'mastercard' }]]);
  const saved = await send('card-choice', { handle: 'a'.repeat(24) }, firstCard());
  assert.deepEqual([saved.status, saved.error, saved.calls], [409, 'card_choice_not_offered', []]);
  const unread = await send('card-choice', { new_card: true }, firstCard({}, { consent: consent('approval') }));
  assert.deepEqual([unread.status, unread.error, unread.calls], [409, 'consent_required', []]);
});

test('one window (AGENPAS_ONE_WINDOW_ENABLED): off by default and no member then; on, the page is told', () => {
  const config = require('../src/agenpas/config');
  assert.equal('oneWindow' in config.viewFlags(ENV), false);
  assert.equal(config.viewFlags({ ...ENV, AGENPAS_ONE_WINDOW_ENABLED: '1' }).oneWindow, true);
  assert.equal(config.oneWindow({ AGENPAS_ONE_WINDOW_ENABLED: '1' }), false, 'not without the page itself');
  assert.equal('one_window' in view(first()), false);
  const { one_window: told, ...rest } = view(first(), { oneWindow: true });
  assert.deepEqual([told, rest], [true, view(first())]);
});
