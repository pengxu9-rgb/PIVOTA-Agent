'use strict';

// AgenPas, the Shop Pay rail's page steps (pivota-backend ADR-036, S1 PR 5; AGENPAS_SHOP_PAY_ENABLED): the view's two
// screens (src/agenpas/view.js), the four routes (src/agenpas/router.js) on a bare Express app, the host guard, the
// backend client (src/agenpas/shopPay.js) against a stubbed fetch, the rails flag, the purchase-id shapes and the second
// agent profile. Placeholder data only. Loopback only.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const supertest = require('supertest');

const { projectPurchaseView } = require('../src/agenpas/view');
const { createAgenpasRouter, createAgenpasHostGuard } = require('../src/agenpas/router');
const { createBackendShopPayClient, INTERNAL_BASE } = require('../src/agenpas/shopPay');
const { mintLinkToken } = require('../src/agenpas/linkToken');
const config = require('../src/agenpas/config');
const { railOf } = require('../src/services/agentPurchaseCreateClient');
const profiles = require('../src/services/ucpBuyerAgentProfile');

const servers = [];
test.after(() => { for (const srv of servers) srv.close(); });
function listening(a) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(a);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { servers.push(srv); resolve(srv); });
  });
}
const PUBLIC_HOST = 'agenpas.example';
function request(a, host = PUBLIC_HOST) {
  const verb = (method) => (path) => {
    const steps = [];
    const chain = {
      set(...x) { steps.push(['set', x]); return chain; },
      send(...x) { steps.push(['send', x]); return chain; },
      then(onOk, onErr) {
        return listening(a).then((srv) => {
          let t = supertest(srv)[method](path).set('Host', host);
          for (const [name, x] of steps) t = t[name](...x);
          return t;
        }).then(onOk, onErr);
      },
    };
    return chain;
  };
  return { get: verb('get'), post: verb('post') };
}

const SECRET = 'shop-pay-test-secret-0123456789abcdef-0123';
const AUD = `https://${PUBLIC_HOST}`;
const PID = 'pp_0123456789abcdef01234567';
const SP = 'sp_0123456789abcdef01234567';
const OTHER = 'pp_76543210fedcba9876543210';
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const CLAIMS = Object.freeze({ purchaseId: PID, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture', aud: AUD });
const ENV_ON = Object.freeze({
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: SECRET, AGENPAS_PUBLIC_BASE_URL: AUD, AGENPAS_CONSENT_ENABLED: '1',
  AGENPAS_SHOP_PAY_ENABLED: '1',
});
const ENV_OFF = Object.freeze({ ...ENV_ON, AGENPAS_SHOP_PAY_ENABLED: undefined });
const LEGAL = { terms_url: 'https://pivota.cc/terms', privacy_url: 'https://pivota.cc/privacy', terms_version: 't-1', privacy_version: 'p-1' };
const SIGNED_IN_CONSENT = Object.freeze({ required: true, available: true, satisfied: true, step: 'wallet_sign_in', ...LEGAL });
const SIGN_IN_OFFER = Object.freeze({
  required: true, available: true, satisfied: false, step: 'wallet_sign_in', ...LEGAL,
  offer: { id: 'fixtureoffer0000000000000001', issued_at: '2026-12-11T12:00:00Z' },
});
const FP = 'f'.repeat(64);
const BINDING = 'B'.repeat(43);
const AHEAD = '2026-12-11T12:20:00Z';

// The backend's unified body for a Shop Pay purchase (pivota-backend purchase_view.py, the shop_pay branch): its page
// steps carry {kind, expires_at} and never a URL.
function body(state, extra = {}) {
  const kind = state === 'needs_payment_method' ? 'wallet_sign_in' : state === 'awaiting_buyer_authorization' ? 'pay_confirm' : null;
  return {
    purchase_id: PID, rail: 'shop_pay', rail_purchase_id: SP, state,
    totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 2349 }, poll_after_seconds: 5,
    detail: { id: SP, merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', quantity: 1 },
    ...(kind ? { next_action: { kind, expires_at: AHEAD } } : {}),
    consent: SIGNED_IN_CONSENT,
    ...extra,
  };
}

const view = (b, over = {}) => projectPurchaseView(b, {
  purchaseId: PID, now: NOW, consentEnabled: true, legalHosts: ['pivota.cc'], shopPay: true, ...over,
});

const REVIEW = Object.freeze({
  purchase_id: PID, store_domain: 'merchant.example',
  item: { name: 'Sample Lip Gloss', variant: 'Rose', quantity: 1 },
  currency: 'USD', total_minor: 2349, subtotal_minor: 1800, shipping_minor: 399, tax_minor: 150,
  ship_to: { first_name: 'Sam', last_name: 'Placeholder', street_address: '1 Example St', address_locality: 'Exampletown',
    address_region: 'CA', postal_code: '90001', address_country: 'US', unknown_key: 'dropped' },
  pay_with: 'Shop Pay · Visa •••• 4242', checkout_fingerprint: FP, terms_version: 't-1', pay_by: '2026-12-11T12:20:00Z',
});
const TAP = Object.freeze({ total_minor: 2349, currency: 'USD', instrument_label: 'Shop Pay · Visa •••• 4242', checkout_fingerprint: FP, terms_version: 't-1' });

function fakeReader({ read = body('awaiting_buyer_authorization') } = {}) {
  const calls = [];
  return {
    calls,
    async read(claims) { calls.push({ op: 'read', claims }); return { kind: 'accepted', purchase: typeof read === 'function' ? read() : read }; },
  };
}

function fakeShopPay(over = {}) {
  const calls = [];
  const answer = (op, args, dflt) => { calls.push({ op, args }); return over[op] ? over[op](...args) : dflt; };
  return {
    calls,
    async startLogin(...args) { return answer('startLogin', args, { kind: 'ok', body: { authorize_url: 'https://accounts.shop.app/oauth/authorize?client_id=x&state=s', binding: BINDING, expires_at: '2026-12-11T12:10:00Z' } }); },
    async finishLogin(...args) { return answer('finishLogin', args, { kind: 'ok', body: { signed_in: true } }); },
    async review(...args) { return answer('review', args, { kind: 'ok', body: { ...REVIEW } }); },
    async pay(...args) { return answer('pay', args, { kind: 'ok', body: { accepted: true } }); },
  };
}

function app({ env = ENV_ON, reader = fakeReader(), shopPay = fakeShopPay(), now = NOW } = {}) {
  const a = express();
  a.use(createAgenpasRouter({ reader, env, now: () => now, shopPay, limits: { ip: { capacity: 1000 }, shopPay: { capacity: 1000 }, shopCallback: { capacity: 1000 } } }));
  a.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  return a;
}

const token = (over = {}) => mintLinkToken({ ...CLAIMS, secret: SECRET, now: NOW, ...over });
function post(a, path, payload, { t = token(), origin = AUD, cookie } = {}) {
  const r = request(a).post(path).set('Content-Type', 'application/json');
  if (t) r.set('X-Agenpas-Link', t);
  if (origin) r.set('Origin', origin);
  if (cookie) r.set('Cookie', cookie);
  return r.send(JSON.stringify(payload));
}
const payPath = `/agenpas/api/p/${PID}/shop-pay`;
const loginPath = `/agenpas/api/p/${PID}/shop-login`;
const reviewPath = `/agenpas/api/p/${PID}/shop-review`;
const callbackPath = '/agenpas/api/oauth/shop/callback';

// ---- the view --------------------------------------------------------------------------------------------------

test('view: the sign-in step is the shop_sign_in screen, with no URL; the review step is shop_pay_review', () => {
  const signIn = view(body('needs_payment_method'));
  assert.equal(signIn.screen, 'shop_sign_in');
  assert.deepEqual(signIn.shop_step, { kind: 'wallet_sign_in', expires_at: '2026-12-11T12:20:00.000Z' });
  assert.equal(signIn.action, null);
  const review = view(body('awaiting_buyer_authorization'));
  assert.equal(review.screen, 'shop_pay_review');
  assert.deepEqual(review.shop_step, { kind: 'pay_confirm', expires_at: '2026-12-11T12:20:00.000Z' });
  assert.equal(review.action, null);
});

test('view: the sign-in\'s terms not yet accepted: offered with it (consent_pending), or "not available" when they cannot be', () => {
  const pending = view(body('needs_payment_method', { consent: SIGN_IN_OFFER }));
  assert.equal(pending.screen, 'shop_sign_in');
  assert.equal(pending.shop_step.consent_pending, true);
  assert.equal(pending.consent.step, 'wallet_sign_in');
  const none = view(body('needs_payment_method', { consent: undefined }));
  assert.equal(none.screen, 'unavailable');
  assert.equal(none.shop_step, undefined);
  const flagOff = view(body('needs_payment_method', { consent: SIGN_IN_OFFER }), { consentEnabled: false });
  assert.equal(flagOff.screen, 'unavailable');
});

test('view: with AGENPAS_SHOP_PAY_ENABLED off, neither step is shown and the view has no shop_step', () => {
  for (const state of ['needs_payment_method', 'awaiting_buyer_authorization']) {
    const v = view(body(state), { shopPay: false });
    assert.equal(v.screen, 'unavailable', state);
    assert.equal('shop_step' in v, false, state);
  }
});

test('view: no step from the backend (the tap is in, or it lapsed): placing after the review, preparing before the sign-in', () => {
  assert.equal(view(body('awaiting_buyer_authorization', { next_action: null })).screen, 'placing');
  assert.equal(view(body('awaiting_buyer_authorization', { next_action: { kind: 'pay_confirm', expires_at: '2026-12-11T11:59:00Z' } })).screen, 'placing');
  assert.equal(view(body('needs_payment_method', { next_action: null })).screen, 'preparing');
  // A step that carries a URL is not a page step: never shown, never opened.
  const withUrl = view(body('awaiting_buyer_authorization', { next_action: { kind: 'pay_confirm', expires_at: AHEAD, url: 'https://merchant.example/x' } }));
  assert.equal(withUrl.screen, 'placing');
  assert.equal(withUrl.action, null);
});

test('view: held or final, no Shop Pay step whatever the body lists', () => {
  const held = view(body('awaiting_buyer_authorization', { last_error_code: 'complete_outcome_unknown' }));
  assert.equal(held.screen, 'outcome_unknown');
  assert.equal(held.shop_step, undefined);
  const placingHeld = view(body('placing', { last_error_code: 'held_waiting_on_store' }));
  assert.equal(placingHeld.screen, 'outcome_unknown');
});

test('view: the store\'s escalation page (authenticate) opens only on the store, its www sibling or shop.app', () => {
  const step = (url) => view(body('placing', { next_action: { kind: 'authenticate', url } }));
  assert.equal(step('https://merchant.example/checkouts/c/1').action.url, 'https://merchant.example/checkouts/c/1');
  assert.equal(step('https://www.merchant.example/checkouts/c/1').action.kind, 'authenticate');
  assert.equal(step('https://shop.app/pay/1').screen, 'authenticate');
  for (const bad of ['https://evil.example/x', 'http://merchant.example/x', 'https://merchant.example.evil.example/x',
    'https://user:pw@merchant.example/x', 'https://merchant.example:8443/x', 'https://notshop.app/x']) {
    const v = step(bad);
    assert.equal(v.action, null, bad);
    assert.equal(v.screen, 'placing', bad);
  }
});

test('view: the Shop Pay failure codes say "no order was sent"; its holds say "checking"; a declined complete is never "not sent"', () => {
  for (const code of ['create_outcome_unknown', 'cart_link_unreadable', 'checkout_unstorable', 'checkout_read_mismatch']) {
    const v = view(body('failed', { last_error_code: code }));
    assert.equal(v.screen, 'failed', code);
    assert.equal(v.outcome.outcome_unknown, false, code);
  }
  for (const code of ['complete_outcome_unknown', 'complete_refused_unproven', 'held_waiting_on_store', 'held_token_gone', 'held_read_timeout']) {
    assert.equal(view(body('placing', { last_error_code: code })).screen, 'outcome_unknown', code);
  }
  // Follows a SENT complete: never "no order was sent".
  const declined = view(body('failed', { last_error_code: 'complete_declined' }));
  assert.equal(declined.screen, 'outcome_unknown');
  // The buyer is on the store's page: progress, not a hold.
  assert.equal(view(body('placing', { last_error_code: 'waiting_on_buyer_step' })).screen, 'placing');
});

test('view: a body whose fields name two rails is no Shop Pay step', () => {
  const v = view(body('awaiting_buyer_authorization', { rail: 'a2a' }));
  assert.equal(v.shop_step, undefined);
  assert.notEqual(v.screen, 'shop_pay_review');
});

test('view: the address-before-approval flag never asks a Shop Pay purchase for an address', () => {
  const v = view(body('awaiting_buyer_authorization'), { shipTo: true, pageShowsShipTo: true });
  assert.equal(v.screen, 'shop_pay_review');
  assert.equal(v.ship_to, undefined);
});

// ---- the Pay tap (the controller's carry: no valid, unexpired buyer link for THIS purchase, no /pay) ---------------

test('pay: a valid link and the review offered: the exact tap goes to the backend, 202', async () => {
  const shopPay = fakeShopPay();
  const res = await post(app({ shopPay }), payPath, TAP);
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { accepted: true });
  const sent = shopPay.calls.filter((c) => c.op === 'pay');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].args[1], { ...TAP });
  assert.equal(sent[0].args[0].purchaseId, PID);
  assert.equal(sent[0].args[0].agentId, 'agent_fixture_1');
});

test('pay: REFUSED without a valid, unexpired buyer link for this purchase; nothing reaches the backend', async () => {
  const cases = [
    ['no link', { t: null }, 404],
    ['garbage', { t: 'v1.garbage.garbage' }, 404],
    ['expired', { t: token({ now: NOW - 3 * 3600 * 1000, ttlSeconds: 60 }) }, 410],
    ['another purchase', { t: token({ purchaseId: OTHER }) }, 404],
    ['another audience', { t: token({ aud: 'https://other.example' }) }, 404],
    ['another secret', { t: mintLinkToken({ ...CLAIMS, secret: 'x'.repeat(40), now: NOW }) }, 404],
  ];
  for (const [name, opts, status] of cases) {
    const shopPay = fakeShopPay();
    const reader = fakeReader();
    const res = await post(app({ shopPay, reader }), payPath, TAP, opts);
    assert.equal(res.status, status, name);
    assert.equal(shopPay.calls.length, 0, `${name}: nothing sent`);
    assert.equal(reader.calls.length, 0, `${name}: not even a read`);
  }
});

test('pay: a link that was valid when the page loaded but has since expired is refused (410)', async () => {
  const shopPay = fakeShopPay();
  const t = token({ ttlSeconds: 600 });
  const res = await post(app({ shopPay, now: NOW + 601 * 1000 }), payPath, TAP, { t });
  assert.equal(res.status, 410);
  assert.equal(shopPay.calls.length, 0);
});

test('pay: refused unless the page\'s own FRESH read offers the review (another step, held, final, flag off)', async () => {
  for (const [name, read] of [
    ['sign-in', body('needs_payment_method')],
    ['tap already in', body('awaiting_buyer_authorization', { next_action: null })],
    ['held', body('awaiting_buyer_authorization', { last_error_code: 'complete_outcome_unknown' })],
    ['completed', body('completed', { next_action: null })],
    ['another rail', { ...body('awaiting_buyer_authorization'), rail: 'a2a' }],
  ]) {
    const shopPay = fakeShopPay();
    const res = await post(app({ shopPay, reader: fakeReader({ read }) }), payPath, TAP);
    assert.equal(res.status, 409, name);
    assert.deepEqual(res.body, { error: 'pay_not_offered' }, name);
    assert.equal(shopPay.calls.length, 0, name);
  }
});

test('pay: cross-site and malformed taps are refused before the backend', async () => {
  const shopPay = fakeShopPay();
  const a = app({ shopPay });
  assert.equal((await post(a, payPath, TAP, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(a, payPath, TAP, { origin: null })).status, 403);
  const site = await request(a).post(payPath).set('X-Agenpas-Link', token()).set('Origin', AUD)
    .set('Sec-Fetch-Site', 'cross-site').set('Content-Type', 'application/json').send(JSON.stringify(TAP));
  assert.equal(site.status, 403);
  const form = await request(a).post(payPath).set('X-Agenpas-Link', token()).set('Origin', AUD)
    .set('Content-Type', 'application/x-www-form-urlencoded').send('total_minor=1');
  assert.equal(form.status, 415);
  for (const bad of [{ ...TAP, extra: 1 }, { ...TAP, total_minor: '2349' }, { ...TAP, total_minor: -1 }, { ...TAP, currency: 'usd' },
    { ...TAP, checkout_fingerprint: 'abc' }, { ...TAP, instrument_label: '' }, { ...TAP, terms_version: ' t ' }, (() => { const { currency, ...r } = TAP; return r; })()]) {
    const res = await post(a, payPath, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.deepEqual(res.body, { error: 'pay_invalid' });
  }
  assert.equal(shopPay.calls.length, 0);
});

test('pay: the backend\'s answers are mapped; a fault is 503, never a 200', async () => {
  const cases = [
    [{ kind: 'refused', code: 'pay_closed', status: 409 }, 409, 'pay_not_offered'],
    [{ kind: 'refused', code: 'pay_invalid', status: 400 }, 409, 'review_changed'],
    [{ kind: 'not_found' }, 404, 'not_found'],
    [{ kind: 'unavailable', code: 'timeout' }, 503, 'unavailable'],
  ];
  for (const [answer, status, error] of cases) {
    const res = await post(app({ shopPay: fakeShopPay({ pay: () => answer }) }), payPath, TAP);
    assert.equal(res.status, status, error);
    assert.equal(res.body.error, error);
  }
  const threw = await post(app({ shopPay: fakeShopPay({ pay: () => { throw new Error('x'); } }) }), payPath, TAP);
  assert.equal(threw.status, 503);
});

test('pay / login / review / callback: with AGENPAS_SHOP_PAY_ENABLED off the routes do not exist', async () => {
  const shopPay = fakeShopPay();
  const a = app({ env: ENV_OFF, shopPay });
  assert.equal((await post(a, payPath, TAP)).status, 404);
  assert.equal((await post(a, loginPath, {})).status, 404);
  assert.equal((await post(a, callbackPath, { state: 's', code: 'c' }, { t: null, cookie: `__Host-agenpas_shop=${BINDING}` })).status, 404);
  assert.equal((await request(a).get(reviewPath).set('X-Agenpas-Link', token())).body.error, 'NOT_FOUND');
  assert.equal((await request(a).get('/agenpas/oauth/shop/callback?code=c&state=s')).body.error, 'NOT_FOUND');
  assert.equal(shopPay.calls.length, 0);
});

// ---- the review ------------------------------------------------------------------------------------------------

test('review: a valid link and the review offered: the store\'s money, the address keys known, the label, fingerprint and terms', async () => {
  const res = await request(app()).get(reviewPath).set('X-Agenpas-Link', token());
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.body.total_minor, 2349);
  assert.equal(res.body.currency, 'USD');
  assert.equal(res.body.pay_with, 'Shop Pay · Visa •••• 4242');
  assert.equal(res.body.checkout_fingerprint, FP);
  assert.equal(res.body.terms_version, 't-1');
  assert.equal(res.body.ship_to.unknown_key, undefined);
  assert.equal(res.body.ship_to.postal_code, '90001');
  assert.equal(res.body.purchase_id, undefined);
});

test('review: refused without a valid link, or when the fresh read does not offer it; a review that cannot be trusted whole is 503', async () => {
  const shopPay = fakeShopPay();
  assert.equal((await request(app({ shopPay })).get(reviewPath)).status, 404);
  assert.equal((await request(app({ shopPay })).get(reviewPath).set('X-Agenpas-Link', token({ purchaseId: OTHER }))).status, 404);
  const notOffered = await request(app({ shopPay, reader: fakeReader({ read: body('needs_payment_method') }) })).get(reviewPath).set('X-Agenpas-Link', token());
  assert.equal(notOffered.status, 409);
  assert.equal(shopPay.calls.length, 0);
  for (const bad of [{ ...REVIEW, currency: 'usd' }, { ...REVIEW, total_minor: null }, { ...REVIEW, checkout_fingerprint: 'x' }, { ...REVIEW, pay_with: 'a\nb' }]) {
    const res = await request(app({ shopPay: fakeShopPay({ review: () => ({ kind: 'ok', body: bad }) }) })).get(reviewPath).set('X-Agenpas-Link', token());
    assert.equal(res.status, 503);
  }
  const changed = await request(app({ shopPay: fakeShopPay({ review: () => ({ kind: 'refused', code: 'checkout_changed', status: 409 }) }) })).get(reviewPath).set('X-Agenpas-Link', token());
  assert.deepEqual([changed.status, changed.body.error], [409, 'checkout_changed']);
});

// ---- the sign-in -----------------------------------------------------------------------------------------------

test('login: the start sets the __Host- binding cookie and answers the Shop URL only, never the binding', async () => {
  const shopPay = fakeShopPay();
  const res = await post(app({ shopPay, reader: fakeReader({ read: body('needs_payment_method') }) }), loginPath, {});
  assert.equal(res.status, 200);
  assert.equal(res.body.authorize_url.startsWith('https://accounts.shop.app/'), true);
  assert.equal(JSON.stringify(res.body).includes(BINDING), false);
  const cookie = [].concat(res.headers['set-cookie'] || []).join('\n');
  assert.match(cookie, new RegExp(`^__Host-agenpas_shop=${BINDING}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$`));
});

test('login: refused without a link, with the terms pending, or with another step; a URL of another host is never passed on', async () => {
  const shopPay = fakeShopPay();
  assert.equal((await post(app({ shopPay }), loginPath, {}, { t: null })).status, 404);
  const pending = await post(app({ shopPay, reader: fakeReader({ read: body('needs_payment_method', { consent: SIGN_IN_OFFER }) }) }), loginPath, {});
  assert.deepEqual([pending.status, pending.body.error], [409, 'consent_required']);
  const other = await post(app({ shopPay }), loginPath, {});
  assert.deepEqual([other.status, other.body.error], [409, 'sign_in_not_offered']);
  assert.equal((await post(app({ shopPay, reader: fakeReader({ read: body('needs_payment_method') }) }), loginPath, { x: 1 })).status, 400);
  assert.equal(shopPay.calls.length, 0);
  for (const url of ['https://evil.example/oauth', 'http://accounts.shop.app/x', 'https://accounts.shop.app.evil.example/x']) {
    const res = await post(app({
      reader: fakeReader({ read: body('needs_payment_method') }),
      shopPay: fakeShopPay({ startLogin: () => ({ kind: 'ok', body: { authorize_url: url, binding: BINDING, expires_at: AHEAD } }) }),
    }), loginPath, {});
    assert.equal(res.status, 503, url);
    assert.equal(res.headers['set-cookie'], undefined, url);
  }
});

test('callback page: static HTML, its own script, no-store, nothing from the query in it', async () => {
  const res = await request(app()).get('/agenpas/oauth/shop/callback?code=SECRETCODE123&state=abc.def');
  assert.equal(res.status, 200);
  assert.match(res.text, /<script src="\/agenpas\/assets\/shop-callback\.js" defer><\/script>/);
  assert.equal(res.text.includes('SECRETCODE123'), false);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.match(res.headers['content-security-policy'], /script-src 'self'/);
});

test('callback: the browser\'s binding and exactly {state, code} or {state, error} go to the backend; the cookie goes after', async () => {
  const shopPay = fakeShopPay();
  const ok = await post(app({ shopPay }), callbackPath, { state: 'abc.def', code: 'code-1' }, { t: null, cookie: `__Host-agenpas_shop=${BINDING}` });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { signed_in: true });
  assert.deepEqual(shopPay.calls[0].args[0], { state: 'abc.def', binding: BINDING, code: 'code-1' });
  assert.match([].concat(ok.headers['set-cookie']).join('\n'), /^__Host-agenpas_shop=; Path=\/; Max-Age=0/);
  const declined = await post(app({ shopPay }), callbackPath, { state: 'abc.def', error: 'access_denied' }, { t: null, cookie: `__Host-agenpas_shop=${BINDING}` });
  assert.equal(declined.status, 200);
  assert.deepEqual(shopPay.calls[1].args[0], { state: 'abc.def', binding: BINDING, error: 'access_denied' });
});

test('callback: no binding cookie (another browser) or a cross-site post: refused, nothing sent', async () => {
  const shopPay = fakeShopPay();
  const a = app({ shopPay });
  const none = await post(a, callbackPath, { state: 'abc', code: 'c' }, { t: null });
  assert.deepEqual([none.status, none.body.error], [409, 'login_invalid']);
  const badCookie = await post(a, callbackPath, { state: 'abc', code: 'c' }, { t: null, cookie: '__Host-agenpas_shop=short' });
  assert.equal(badCookie.status, 409);
  const cross = await post(a, callbackPath, { state: 'abc', code: 'c' }, { t: null, origin: 'https://accounts.shop.app', cookie: `__Host-agenpas_shop=${BINDING}` });
  assert.equal(cross.status, 403);
  for (const bad of [{ state: 'abc' }, { state: 'abc', code: 'c', error: 'e' }, { state: 'a b', code: 'c' }, { state: 'abc', code: 'c', extra: 1 }, { state: 'abc', error: 'Bad Error' }]) {
    assert.equal((await post(a, callbackPath, bad, { t: null, cookie: `__Host-agenpas_shop=${BINDING}` })).status, 400, JSON.stringify(bad));
  }
  assert.equal(shopPay.calls.length, 0);
});

test('callback: a refusal keeps its code and clears the cookie; the backend unreachable keeps the cookie (the page may retry)', async () => {
  const refused = await post(app({ shopPay: fakeShopPay({ finishLogin: () => ({ kind: 'refused', code: 'login_expired', status: 409 }) }) }),
    callbackPath, { state: 'abc', code: 'c' }, { t: null, cookie: `__Host-agenpas_shop=${BINDING}` });
  assert.deepEqual([refused.status, refused.body.error], [409, 'login_expired']);
  assert.match([].concat(refused.headers['set-cookie']).join('\n'), /Max-Age=0/);
  const down = await post(app({ shopPay: fakeShopPay({ finishLogin: () => ({ kind: 'unavailable', code: 'timeout' }) }) }),
    callbackPath, { state: 'abc', code: 'c' }, { t: null, cookie: `__Host-agenpas_shop=${BINDING}` });
  assert.equal(down.status, 503);
  assert.equal(down.headers['set-cookie'], undefined);
});

// ---- the host guard ----------------------------------------------------------------------------------------------

test('host guard: the Shop Pay paths are admitted only while the flag is on', async () => {
  for (const [env, expected] of [[ENV_ON, true], [ENV_OFF, false]]) {
    const a = express();
    const guard = createAgenpasHostGuard({ env });
    a.use(guard.front);
    a.use((req, res) => res.status(200).json({ through: true }));
    for (const [method, path] of [['get', '/agenpas/oauth/shop/callback'], ['get', reviewPath], ['post', payPath], ['post', loginPath], ['post', callbackPath]]) {
      const res = await request(a)[method](path).set('Content-Type', 'application/json').send(method === 'post' ? '{}' : undefined);
      assert.equal(res.status === 200 && res.body.through === true, expected, `${method} ${path} ${expected}`);
    }
  }
});

// ---- the backend client ----------------------------------------------------------------------------------------

function stubFetch(answer) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const a = typeof answer === 'function' ? answer(url, init) : answer;
    return { status: a.status, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) };
  };
  fn.calls = calls;
  return fn;
}
const LOGIN_KEY = 'L'.repeat(40);
const CHECKOUT_KEY = 'C'.repeat(40);
const client = (fetchImpl) => createBackendShopPayClient({ baseUrl: 'https://backend.example/', fetchImpl, loginKey: () => LOGIN_KEY, checkoutKey: () => CHECKOUT_KEY });

test('client: each call carries its own dedicated key and the agent id, never the user ref; no redirects followed', async () => {
  const f = stubFetch({ status: 202, body: { accepted: true } });
  assert.deepEqual(await client(f).pay(CLAIMS, { ...TAP }), { kind: 'ok', body: { accepted: true } });
  const call = f.calls[0];
  assert.equal(call.url, `https://backend.example${INTERNAL_BASE}/purchases/${PID}/shop-pay/pay`);
  assert.equal(call.init.headers['X-Internal-Key'], CHECKOUT_KEY);
  assert.equal(call.init.headers['X-Agenpas-Agent-Id'], 'agent_fixture_1');
  assert.equal('X-Agenpas-Agent-User-Ref' in call.init.headers, false);
  assert.equal(call.init.redirect, 'error');
  assert.deepEqual(JSON.parse(call.init.body), { ...TAP });

  const l = stubFetch({ status: 200, body: { authorize_url: 'https://accounts.shop.app/a', binding: BINDING, expires_at: AHEAD } });
  assert.equal((await client(l).startLogin(CLAIMS)).kind, 'ok');
  assert.equal(l.calls[0].init.headers['X-Internal-Key'], LOGIN_KEY);
  const cb = stubFetch({ status: 200, body: { purchase_id: PID, signed_in: true } });
  assert.deepEqual(await client(cb).finishLogin({ state: 's', binding: BINDING, code: 'c' }), { kind: 'ok', body: { signed_in: true } });
  assert.equal(cb.calls[0].url, `https://backend.example${INTERNAL_BASE}/shop-pay/login/callback`);
  assert.equal('X-Agenpas-Agent-Id' in cb.calls[0].init.headers, false);
  const rv = stubFetch({ status: 200, body: REVIEW });
  assert.equal((await client(rv).review(CLAIMS)).kind, 'ok');
  assert.equal(rv.calls[0].init.method, 'GET');
  assert.equal(rv.calls[0].init.headers['X-Internal-Key'], CHECKOUT_KEY);
});

test('client: refusals keep their code; a 2xx of the wrong shape, a 5xx, no key or a fault is unavailable', async () => {
  assert.deepEqual(await client(stubFetch({ status: 409, body: { error: 'pay_closed' } })).pay(CLAIMS, TAP), { kind: 'refused', code: 'pay_closed', status: 409 });
  assert.deepEqual(await client(stubFetch({ status: 404, body: { error: 'purchase_not_found' } })).pay(CLAIMS, TAP), { kind: 'not_found' });
  assert.equal((await client(stubFetch({ status: 200, body: { accepted: true } })).pay(CLAIMS, TAP)).kind, 'unavailable');
  assert.equal((await client(stubFetch({ status: 502, body: 'x' })).review(CLAIMS)).kind, 'unavailable');
  assert.equal((await client(async () => { throw new Error('down'); }).review(CLAIMS)).kind, 'unavailable');
  const noKey = createBackendShopPayClient({ baseUrl: 'https://backend.example', fetchImpl: stubFetch({ status: 202, body: { accepted: true } }), loginKey: () => '', checkoutKey: () => '' });
  assert.deepEqual(await noKey.pay(CLAIMS, TAP), { kind: 'unavailable', code: 'unconfigured' });
  assert.deepEqual(await client(stubFetch({ status: 202, body: { accepted: true } })).pay({ ...CLAIMS, purchaseId: 'ap_0123456789abcdef01234567' }, TAP), { kind: 'not_found' });
});

// ---- flags, ids, rails ---------------------------------------------------------------------------------------------

test('config: shopPay needs AgenPas, its own flag and the consent page; the keys need 32 characters', () => {
  assert.equal(config.shopPay(ENV_ON), true);
  assert.equal(config.shopPay(ENV_OFF), false);
  assert.equal(config.shopPay({ ...ENV_ON, AGENPAS_CONSENT_ENABLED: undefined }), false);
  assert.equal(config.shopPay({ ...ENV_ON, AGENPAS_ENABLED: undefined }), false);
  assert.equal(config.shopPayLoginKey({ AGENPAS_SHOP_PAY_LOGIN_KEY: 'short' }), '');
  assert.equal(config.shopPayCheckoutKey({ AGENPAS_SHOP_PAY_CHECKOUT_KEY: 'k'.repeat(32) }), 'k'.repeat(32));
});

test('config: AGENPAS_RAILS serves shop_pay only with its flag on; a2a and reap unchanged', () => {
  assert.deepEqual(config.rails({ ...ENV_ON, AGENPAS_RAILS: 'a2a,shop_pay' }), ['a2a', 'shop_pay']);
  assert.deepEqual(config.rails({ ...ENV_OFF, AGENPAS_RAILS: 'a2a,shop_pay' }), ['a2a']);
  assert.deepEqual(config.rails({ ...ENV_OFF, AGENPAS_RAILS: 'shop_pay' }, () => {}), ['a2a']);
  assert.deepEqual(config.rails({ ...ENV_ON, AGENPAS_RAILS: 'a2a,reap' }), ['a2a', 'reap']);
  assert.deepEqual(config.rails({ AGENPAS_RAILS: '' }), ['a2a']);
});

test('ids: an sp_ id is a rail purchase id of the Shop Pay rail; links mint for it', () => {
  assert.equal(railOf(SP), 'shop_pay');
  assert.equal(railOf('ap_0123456789abcdef01234567'), 'a2a');
  assert.equal(railOf('sp_0123456789ABCDEF01234567'), null);
  assert.doesNotThrow(() => mintLinkToken({ ...CLAIMS, purchaseId: SP, secret: SECRET, now: NOW }));
});

// ---- the second agent profile ------------------------------------------------------------------------------------

test('profile: the first profile is unchanged; the Shop Pay profile adds identity linking and completes with Shop Pay only', () => {
  const first = profiles.buildUcpBuyerAgentProfile({});
  assert.deepEqual(first.ucp.payment_handlers, {});
  assert.equal(first.agent.completes_payment, false);
  assert.equal(profiles.IDENTITY_LINKING_CAPABILITY in first.ucp.capabilities, false);
  const second = profiles.buildUcpShopPayAgentProfile({});
  assert.equal(second.agent.completes_payment, true);
  assert.deepEqual(second.agent.completes_payment_with, ['shop_pay']);
  assert.equal(second.agent.is_payment_processor, false);
  assert.equal(profiles.IDENTITY_LINKING_CAPABILITY in second.ucp.capabilities, true);
  // Until Shopify confirms the shape (ADR-036 Q3), no payment handler is declared.
  assert.deepEqual(second.ucp.payment_handlers, {});
  // Every capability of the first is still there, unchanged.
  for (const [name, entry] of Object.entries(first.ucp.capabilities)) assert.deepEqual(second.ucp.capabilities[name], entry, name);
  // The first profile is not mutated by building the second.
  assert.deepEqual(profiles.buildUcpBuyerAgentProfile({}), first);
});

// ---- the sign-in's terms (the consent POST) -------------------------------------------------------------------------

test('consent: the sign-in\'s terms are recorded for wallet_sign_in only while the flag is on and the read offers them', async () => {
  const writes = [];
  const consentWriter = { async record(claims, consent) { writes.push(consent); return { kind: 'recorded' }; } };
  const offered = body('needs_payment_method', { consent: SIGN_IN_OFFER });
  const sent = { step: 'wallet_sign_in', offer_id: SIGN_IN_OFFER.offer.id, issued_at: SIGN_IN_OFFER.offer.issued_at };
  const make = (env) => {
    const a = express();
    a.use(createAgenpasRouter({ reader: fakeReader({ read: offered }), consentWriter, env, now: () => NOW, shopPay: fakeShopPay(), limits: { ip: { capacity: 1000 } } }));
    a.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
    return a;
  };
  const ok = await post(make(ENV_ON), `/agenpas/api/p/${PID}/consent`, sent);
  assert.equal(ok.status, 200);
  assert.deepEqual(writes, [{ ...sent, terms_version: 't-1', privacy_version: 'p-1' }]);
  const off = await post(make(ENV_OFF), `/agenpas/api/p/${PID}/consent`, sent);
  assert.equal(off.status, 409);
  assert.equal(writes.length, 1, 'nothing written with the flag off');
});
