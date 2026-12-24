'use strict';

// The buyer's email beside the address, and "Change" for both, before the approval (AGENPAS_DELIVERY_CHANGE_ENABLED;
// docs/agenpas.md, "Ship to"): the view (src/agenpas/view.js), the write, the host guard and the card choice's
// `ship_to_ref` (src/agenpas/router.js), the backend writer (src/agenpas/purchaseReader.js) and the dev fixture. The page itself
// is in agenpas_page_app.node.test.cjs. Placeholder data only. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { projectPurchaseView } = require('../src/agenpas/view');
const { createAgenpasRouter, createAgenpasHostGuard } = require('../src/agenpas/router');
const { createBackendPurchaseReader, INTERNAL_PURCHASES_PATH } = require('../src/agenpas/purchaseReader');
const { mintLinkToken } = require('../src/agenpas/linkToken');
const config = require('../src/agenpas/config');
const { SCENARIOS } = require('../src/agenpas/devFixtures');

const NOW = Date.parse('2026-12-24T12:00:00Z');
const AP = 'ap_0123456789abcdef01234567';
const H1 = 'a'.repeat(24);
const PUBLIC_HOST = 'agenpas.example';
const AUD = `https://${PUBLIC_HOST}`;
const SECRET = 'ship-to-change-test-secret-0123456789abcdef';
const REF = '0123456789abcdef0123456789abcdef';
const REF2 = 'f'.repeat(32);
const EMAIL = 'zqbuyer@example.test';
const RAW = Object.freeze({ first_name: 'Zqfirst', last_name: 'Zqlast', line1: '7731 Zqline', city: 'Zqcity', region: 'ZQ', postal_code: '77319', country: 'US' });
const SHOWN = Object.freeze({ ...RAW, country: 'United States' });
const LEGAL = Object.freeze({ terms_url: 'https://pivota.cc/t', privacy_url: 'https://pivota.cc/p', terms_version: 't1', privacy_version: 'p1' });
const ACCEPTED = Object.freeze({ required: true, available: true, satisfied: true, step: 'approval', ...LEGAL });
const OFFERED = Object.freeze({ required: true, available: true, satisfied: false, step: 'approval', ...LEGAL, offer: { id: 'f'.repeat(64), issued_at: '2026-12-24T11:59:00Z' } });
const CHOICE = Object.freeze({ confirmed: false, expires_at: '2026-12-24T12:30:00Z', cards: [{ handle: H1, network: 'visa', last4: '4242', added_at: '2026-11-20', selected: true }] });
const APPROVE = Object.freeze({ kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-12-24T12:10:00Z' });
const FORM = Object.freeze({ email: 'zqnew@example.test', firstName: 'Zqnewfirst', lastName: 'Zqnewlast', addressLine1: '9 Zqnew Way', city: 'Zqnewcity', region: 'ZN', postalCode: '99999', country: 'US' });

const body = (state = 'locking', extra = {}) => ({
  purchase_id: 'pp_aaaaaaaaaaaaaaaaaaaaaaaa', rail: 'a2a', rail_purchase_id: AP, state, poll_after_seconds: 5,
  totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 2349, ceiling_source: 'allowance_v1' },
  detail: { id: AP, merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', quantity: 1 },
  card_choice: CHOICE, consent: ACCEPTED, ship_to: RAW, ship_to_email: EMAIL, ship_to_ref: REF, can_change_ship_to: true,
  ...extra,
});
const without = (o, ...keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const view = (b, over = {}) => projectPurchaseView(b, {
  purchaseId: AP, hostedHosts: ['pay.partner.example'], now: NOW, cardPicker: true, consentEnabled: true, legalHosts: ['pivota.cc'],
  shipTo: true, pageShowsShipTo: true, deliveryChange: true, ...over,
});
const OFFER_CONFIRMING = body('locking', { card_choice: undefined, consent: OFFERED });
const HOSTED = body('awaiting_buyer_authorization', { card_choice: undefined, next_action: APPROVE });

// ---- the switch ------------------------------------------------------------------------------------------------------

const ENV = Object.freeze({
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: SECRET, AGENPAS_PUBLIC_BASE_URL: AUD, AGENPAS_HOSTED_HOSTS: 'pay.partner.example',
  AGENPAS_LEGAL_HOSTS: 'pivota.cc', AGENPAS_CONSENT_ENABLED: '1', AGENPAS_CARD_PICKER_ENABLED: '1', AGENPAS_SHIP_TO_ENABLED: '1',
  AGENPAS_DELIVERY_CHANGE_ENABLED: '1',
});

test('the switch: off by default, and only with the address on the page and the card choice (which needs the terms)', () => {
  assert.equal(config.deliveryChange(ENV), true);
  for (const value of [undefined, '', '0', 'false', 'off', 'no']) assert.equal(config.deliveryChange({ ...ENV, AGENPAS_DELIVERY_CHANGE_ENABLED: value }), false, String(value));
  for (const name of ['AGENPAS_ENABLED', 'AGENPAS_SHIP_TO_ENABLED', 'AGENPAS_CARD_PICKER_ENABLED', 'AGENPAS_CONSENT_ENABLED']) {
    assert.equal(config.deliveryChange({ ...ENV, [name]: '0' }), false, name);
    assert.equal('deliveryChange' in config.viewFlags({ ...ENV, [name]: '0' }), false, name);
  }
  assert.equal(config.viewFlags(ENV).deliveryChange, true);
});

// ---- the view --------------------------------------------------------------------------------------------------------

test('the email is shown wherever the address is, and "Change" only on the open card choice', () => {
  for (const [name, b, change] of [['choice', body(), true], ['terms first', body('locking', { consent: OFFERED }), true],
    ['confirming, terms offered', OFFER_CONFIRMING, false], ['the hosted approval', HOSTED, false],
    ['a card confirmed', body('locking', { card_choice: { ...CHOICE, confirmed: true, expires_at: null } }), false],
    ['a new card asked for', body('locking', { card_choice: { ...CHOICE, new_card: true } }), false]]) {
    const v = view(b);
    assert.deepEqual([v.ship_to, v.ship_to_email], [SHOWN, EMAIL], name);
    assert.deepEqual(v.ship_to_change, change ? { country: 'US' } : undefined, name);
    // What the page is never told: the reference is between the gateway and the backend.
    assert.equal(JSON.stringify(v).includes(REF), false, name);
  }
});

test('"Change" needs an exact yes, the email and the A2A rail', () => {
  for (const can of [undefined, null, false, 'true', 1, {}]) assert.equal('ship_to_change' in view(body('locking', { can_change_ship_to: can })), false, String(can));
  assert.equal('ship_to_change' in view(body('locking', { ship_to_email: undefined })), false);
  assert.equal('ship_to_change' in view({ ...body(), detail: { ...body().detail, can_change_ship_to: true }, can_change_ship_to: undefined }), false, 'the top level only');
  assert.equal('ship_to_change' in view(body('completed')), false);
  assert.equal('ship_to_change' in view(body(), { pageShowsShipTo: false }), false);
});

test('off, or with a backend that sends no email: byte for byte the view as it was', () => {
  for (const b of [body(), OFFER_CONFIRMING, HOSTED, body('locking', { ship_to_email: '\u200b', can_change_ship_to: true })]) {
    const bare = without(b, 'ship_to_email', 'ship_to_ref', 'can_change_ship_to');
    const before = JSON.stringify(view(bare, { deliveryChange: false }));
    assert.equal(JSON.stringify(view(b, { deliveryChange: false })), before);
    assert.equal(JSON.stringify(view(bare)), before);
  }
});

test('an email the page cannot draw: no approval at all, as for an address it cannot draw', () => {
  for (const bad of [null, '', '   ', 7, {}, [EMAIL], '\u200b\u202e', 'x'.repeat(257)]) {
    for (const b of [body(), body('locking', { consent: OFFERED }), HOSTED]) {
      const v = view({ ...b, ship_to_email: bad });
      assert.deepEqual([v.screen, v.action, v.consent, 'card_choice' in v, 'ship_to' in v, 'ship_to_change' in v],
        ['address_unavailable', null, null, false, false, false], JSON.stringify(bad));
    }
  }
  // One letter of it nobody can see is drawn as what it is, never dropped.
  assert.equal(view(body('locking', { ship_to_email: 'zq\u200bbuyer@example.test' })).ship_to_email, 'zq\uFFFDbuyer@example.test');
});

// ---- the routes ------------------------------------------------------------------------------------------------------

const servers = [];
test.after(() => { for (const srv of servers) { srv.close(); srv.closeAllConnections(); } });
const token = (over = {}) => mintLinkToken({ purchaseId: AP, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture', aud: AUD, secret: SECRET, now: NOW, ...over });

/** A gateway over a scripted backend. `reads`: what each read answers (the last one stays). */
async function world({ reads = [body()], env = ENV, choice, change, limits, guard = false } = {}) {
  const sent = [];
  const logged = [];
  const cache = new Map();
  const queue = [...reads];
  const reader = {
    async read() { const purchase = queue.length > 1 ? queue.shift() : queue[0]; return purchase ? { kind: 'accepted', purchase } : { kind: 'not_found' }; },
    async submitCardChoice(...args) { sent.push(['card', ...args.slice(1)]); return choice || { kind: 'accepted', purchase: body('locking', { card_choice: { ...CHOICE, confirmed: true, expires_at: null }, can_change_ship_to: undefined }) }; },
    async changeShipTo(...args) {
      sent.push(['ship-to', ...args.slice(1)]);
      if (change instanceof Error) throw change;
      return change || { kind: 'accepted', purchase: body('locking', { ship_to: { ...RAW, city: 'Zqnewcity' }, ship_to_email: FORM.email, ship_to_ref: REF2 }) };
    },
  };
  const consentWriter = { async record(claims, c) { sent.push(['consent', c.step]); return { kind: 'recorded' }; } };
  const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((k) => [k, (...a) => logged.push(JSON.stringify(a))]));
  const app = express();
  if (guard) app.use(createAgenpasHostGuard({ env }).front);
  app.use(createAgenpasRouter({ reader, consentWriter, env, now: () => NOW, logger, readCache: cache, limits: { ip: { capacity: 1000 }, ...(limits || {}) } }));
  app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  const srv = http.createServer(app);
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  servers.push(srv);
  const call = (method, sub, payload, headers = {}) => new Promise((resolve, reject) => {
    const text = typeof payload === 'string' ? payload : payload === undefined ? undefined : JSON.stringify(payload);
    const all = {
      Host: PUBLIC_HOST, 'X-Agenpas-Link': token(), 'X-Agenpas-Shows': 'ship-to',
      ...(text === undefined ? {} : { 'Content-Type': 'application/json', Origin: AUD, 'Content-Length': Buffer.byteLength(text) }), ...headers,
    };
    const req = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: `/agenpas/api/p/${AP}${sub}`,
      headers: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: out, body: out.startsWith('{') ? JSON.parse(out) : null, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(text);
  });
  const w = { sent, logged, cache, call, read: () => call('GET', '') };
  /** The page: it reads once, and presses beside what it has drawn. */
  let seal;
  w.drawn = async () => { seal = seal || (await w.read()).body.ship_to_seal; return seal; };
  w.change = async (form = FORM, headers = {}) => call('POST', '/ship-to', form, { 'X-Agenpas-Shown': await w.drawn(), ...headers });
  return w;
}

test('the change: the whole address and the read\'s own reference go to the backend, and its answer is the page\'s next view', async () => {
  const w = await world();
  const r = await w.change();
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(w.sent, [['ship-to', { ...FORM }, REF]]);
  assert.deepEqual([r.body.screen, r.body.ship_to.city, r.body.ship_to_email, r.body.ship_to_change], ['choose_card', 'Zqnewcity', FORM.email, { country: 'US' }]);
  assert.match(String(r.headers['cache-control']), /no-store/);
  assert.equal(w.logged.length > 0, true);
  assert.equal(/zq|example\.test|77319|99999|0123456789abcdef0123456789abcdef/i.test(w.logged.join('\n')), false, 'nothing of it is logged');
});

test('the change: a phone is the store\'s own form of it, and without one the backend keeps its own', async () => {
  const w = await world();
  assert.equal((await w.change({ ...FORM, phone: '(415) 555-0199', addressLine2: ' Unit   2 ' })).status, 200);
  assert.deepEqual(w.sent[0][1], { ...FORM, phone: '+14155550199', addressLine2: 'Unit 2' });
  assert.equal((await w.change({ ...FORM, phone: '  ' })).status, 200);
  assert.equal('phone' in w.sent[1][1], false);
});

test('the change: what is wrong comes back per field, as codes, and nothing is sent', async () => {
  const w = await world();
  for (const [form, errors] of [
    [without(FORM, 'email'), { email: 'required' }], [{ ...FORM, email: 'zq@' }, { email: 'invalid_email' }],
    [without(FORM, 'firstName', 'city'), { firstName: 'required', city: 'required' }], [{ ...FORM, addressLine1: ' ' }, { addressLine1: 'required' }],
    [without(FORM, 'country'), { country: 'required' }], [{ ...FORM, country: 'CA' }, { country: 'unsupported_country' }],
    [{ ...FORM, phone: '12' }, { phone: 'invalid_phone' }], [{ ...FORM, ship_to_ref: REF2 }, { ship_to_ref: 'unknown_field' }],
    [[FORM], { _body: 'invalid' }],
  ]) {
    const r = await w.change(form);
    assert.deepEqual([r.status, r.body], [422, { error: 'invalid_address', field_errors: errors }], JSON.stringify(form));
  }
  assert.deepEqual(w.sent, []);
  // A region and a postcode are the buyer's to leave out: the store's own checkout asks when it needs one.
  assert.equal((await w.change(without(FORM, 'region', 'postalCode'))).status, 200);
});

test('the change: the country is the purchase\'s own, wherever it ships', async () => {
  const w = await world({ reads: [body('locking', { ship_to: { ...RAW, country: 'SG' }, totals: { ...body().totals, currency: 'SGD' } })] });
  assert.equal((await w.change()).body.field_errors.country, 'unsupported_country');
  assert.equal((await w.change({ ...FORM, country: 'SG', phone: '8123 4567' })).status, 200);
  assert.deepEqual([w.sent[0][1].country, w.sent[0][1].phone], ['SG', '+6581234567']);
});

test('the change: only beside the email and address this page had drawn, as they are now', async () => {
  const other = body('locking', { ship_to_email: 'zqother@example.test', ship_to_ref: REF2 });
  for (const [name, reads] of [['the email', [body(), other]], ['the address', [body(), body('locking', { ship_to: { ...RAW, city: 'Zqother' }, ship_to_ref: REF2 })]]]) {
    const w = await world({ reads });
    const r = await w.change();
    assert.deepEqual([r.status, r.body], [409, { error: 'address_changed' }], name);
    assert.deepEqual(w.sent, [], name);
  }
  const w = await world();
  for (const shown of [undefined, '', 'a'.repeat(64)]) assert.equal((await w.change(FORM, { 'X-Agenpas-Shown': shown })).body.error, 'address_changed');
  assert.deepEqual(w.sent, []);
});

test('the change: refused when our own read does not offer it, or has no reference to change it by', async () => {
  for (const [name, b] of [['not offered', body('locking', { can_change_ship_to: undefined })], ['confirmed', body('locking', { card_choice: { ...CHOICE, confirmed: true, expires_at: null } })],
    ['the approval page', HOSTED], ['done', body('completed')], ['no reference', body('locking', { ship_to_ref: undefined })],
    ['a strange reference', body('locking', { ship_to_ref: `${REF}0` })], ['no address', body('locking', { ship_to: undefined })]]) {
    const w = await world({ reads: [b] });
    const r = await w.change();
    assert.deepEqual([r.status, r.body], [409, { error: 'ship_to_closed' }], name);
    assert.deepEqual(w.sent, [], name);
  }
  const gone = await world({ reads: [null] });
  assert.deepEqual([(await gone.change()).body, gone.sent], [{ error: 'not_found' }, []]);
});

test('the change: every answer of the backend is one the page knows, and no value of the buyer\'s comes back', async () => {
  for (const [change, status, error] of [
    [{ kind: 'ship_to_changed' }, 409, 'address_changed'], [{ kind: 'busy' }, 409, 'purchase_busy'], [{ kind: 'closed', code: 'ship_to_closed' }, 409, 'ship_to_closed'],
    [{ kind: 'closed', code: 'ship_to_change_unavailable' }, 409, 'ship_to_closed'], [{ kind: 'not_found' }, 404, 'not_found'],
    [{ kind: 'unavailable', code: 'timeout' }, 503, 'unavailable'], [new Error('Zqboom'), 503, 'unavailable'], [{ kind: 'new_kind' }, 503, 'unavailable'],
  ]) {
    const w = await world({ change });
    const r = await w.change();
    assert.deepEqual([r.status, r.body.error], [status, error], JSON.stringify(change));
    assert.equal(/zq/i.test(r.text + w.logged.join('\n')), false);
    if (status === 503) assert.equal(r.headers['retry-after'], '5');
  }
  const w = await world({ change: { kind: 'invalid', field_errors: { addressLine1: 'invalid', email: 'Zq Leak', nonsense: 'invalid' } } });
  assert.deepEqual((await w.change()).body, { error: 'invalid_address', field_errors: { addressLine1: 'invalid' } });
});

test('the change: the card choice\'s checks: the exact origin, same-origin, JSON, the link, the size and the pace', async () => {
  const w = await world();
  for (const [headers, status] of [[{ Origin: undefined }, 403], [{ Origin: 'https://evil.example' }, 403], [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
    [{ 'Content-Type': 'text/plain' }, 415], [{ 'X-Agenpas-Link': undefined }, 404], [{ 'X-Agenpas-Link': token({ purchaseId: 'ap_ffffffffffffffffffffffff' }) }, 404],
    [{ 'X-Agenpas-Link': token({ now: NOW - 86_400_000 }) }, 410]]) {
    assert.equal((await w.change(FORM, headers)).status, status, JSON.stringify(headers));
  }
  assert.equal((await w.change({ ...FORM, city: 'x'.repeat(5000) })).status, 413);
  assert.equal((await w.change('{')).status, 400);
  assert.deepEqual(w.sent, []);
  assert.equal((await w.change(FORM, { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  const busy = await world({ limits: { ip: { capacity: 3, refillPerSecond: 0.0001 } } }); // the pages behind this address read a lot
  const drawn = { 'X-Agenpas-Shown': await busy.drawn() };
  assert.deepEqual([(await busy.call('GET', '')).status, (await busy.call('GET', '')).status, (await busy.call('GET', '')).status], [200, 200, 429]);
  assert.equal((await busy.call('POST', '/ship-to', FORM, drawn)).status, 200);
  const slow = await world({ limits: { shipTo: { capacity: 2, refillPerSecond: 1 / 60 } } });
  const one = { 'X-Agenpas-Link': token() }; // the pace is per link
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await slow.change(FORM, one)).status);
  assert.deepEqual([statuses, slow.sent.length, (await slow.change()).status], [[200, 200, 429], 2, 200]);
});

test('off: the write does not exist, here or at the host guard; on, the guard lets exactly it through', async () => {
  for (const off of ['AGENPAS_DELIVERY_CHANGE_ENABLED', 'AGENPAS_SHIP_TO_ENABLED', 'AGENPAS_CARD_PICKER_ENABLED', 'AGENPAS_CONSENT_ENABLED']) {
    for (const guard of [false, true]) {
      const w = await world({ env: { ...ENV, [off]: undefined }, guard });
      const r = await w.call('POST', '/ship-to', FORM);
      assert.equal(r.status, 404, off);
      assert.deepEqual([r.text.includes('NOT_FOUND'), r.headers['x-agenpas-guard']], guard ? [false, 'front'] : [true, undefined], off);
      assert.deepEqual(w.sent, []);
    }
  }
  const w = await world({ guard: true });
  assert.equal((await w.change()).status, 200);
  for (const sub of ['/ship-to/', '/ship-to/x', '/ship-too']) assert.equal((await w.call('POST', sub, FORM)).headers['x-agenpas-guard'], 'front', sub);
  assert.equal((await w.call('GET', '/ship-to')).headers['x-agenpas-guard'], 'front');
});

// ---- the approval --------------------------------------------------------------------------------------------------

test('every card choice brings back the read\'s own reference, whatever our switches say; the way back to the saved cards none', async () => {
  for (const env of [ENV, { ...ENV, AGENPAS_DELIVERY_CHANGE_ENABLED: undefined }, { ...ENV, AGENPAS_SHIP_TO_ENABLED: undefined, AGENPAS_DELIVERY_CHANGE_ENABLED: undefined }]) {
    const w = await world({ env });
    const shown = { 'X-Agenpas-Shown': await w.drawn() };
    assert.equal((await w.call('POST', '/card-choice', { handle: H1 }, shown)).status, 200);
    assert.equal((await w.call('POST', '/card-choice', { new_card: true }, shown)).status, 200);
    assert.deepEqual(w.sent, [['card', H1, REF], ['card', { newCard: true }, REF]]);
  }
  const back = await world({ reads: [body('locking', { card_choice: { ...CHOICE, new_card: true }, can_use_saved_card: true })] });
  assert.equal((await back.call('POST', '/card-choice', { saved_card: true })).status, 200);
  assert.deepEqual(back.sent, [['card', { savedCard: true }, null]]);
  // A backend that names none, or not in its own form: nothing is made up.
  for (const ref of [undefined, null, 7, REF.toUpperCase(), `${REF}a`, [REF]]) {
    const w = await world({ reads: [body('locking', { ship_to_ref: ref })] });
    assert.equal((await w.call('POST', '/card-choice', { handle: H1 }, { 'X-Agenpas-Shown': await w.drawn() })).status, 200);
    assert.deepEqual(w.sent, [['card', H1, null]]);
  }
});

test('the approval and its terms go on only beside the email and the address the page had drawn', async () => {
  const other = body('locking', { ship_to_email: 'zqother@example.test', ship_to_ref: REF2, consent: OFFERED });
  for (const [sub, payload] of [['/card-choice', { handle: H1 }], ['/consent', { step: 'approval', offer_id: OFFERED.offer.id, issued_at: OFFERED.offer.issued_at }]]) {
    const w = await world({ reads: [body('locking', { consent: OFFERED }), other] });
    const r = await w.call('POST', sub, payload, { 'X-Agenpas-Shown': await w.drawn() });
    assert.deepEqual([r.status, r.body, w.sent], [409, { error: 'address_changed' }, []], sub);
  }
  // Changed between our read and the backend's write: the backend says so, and the page is told the same.
  const w = await world({ choice: { kind: 'ship_to_changed' } });
  const r = await w.call('POST', '/card-choice', { handle: H1 }, { 'X-Agenpas-Shown': await w.drawn() });
  assert.deepEqual([r.status, r.body], [409, { error: 'address_changed' }]);
});

test('the seal: with the switch off it is the one of the address alone, as before; on, the email is part of it', async () => {
  const seal = async (env, b) => (await world({ env, reads: [b] })).drawn();
  const OFF = { ...ENV, AGENPAS_DELIVERY_CHANGE_ENABLED: undefined };
  const old = await seal(OFF, without(body(), 'ship_to_email', 'ship_to_ref', 'can_change_ship_to'));
  assert.match(old, /^[0-9a-f]{64}$/);
  assert.equal(await seal(OFF, body()), old);
  assert.equal(await seal(ENV, body('locking', { ship_to_email: undefined })), old, 'a backend that sends none');
  const one = await seal(ENV, body());
  assert.notEqual(one, old);
  assert.notEqual(await seal(ENV, body('locking', { ship_to_email: 'zqother@example.test' })), one);
  // The same on the step after: the passkey page may open beside what was drawn at the press.
  assert.equal(await seal(ENV, HOSTED), one);
});

test('the cache never holds the email or the reference, whatever the switches say', async () => {
  for (const env of [ENV, { ...ENV, AGENPAS_DELIVERY_CHANGE_ENABLED: undefined }]) {
    for (const b of [body(), without(body(), 'ship_to'), without(body(), 'ship_to', 'ship_to_email')]) {
      const w = await world({ env, reads: [b] });
      await w.read();
      const kept = [];
      for (const [k, v] of w.cache) kept.push(k, JSON.stringify(await v.promise));
      assert.equal(kept.length, 2);
      assert.equal(/zq|ship_to_email|ship_to_ref|0123456789abcdef0123456789abcdef/i.test(kept.join('\n').replaceAll('can_change_ship_to', '')), false);
    }
  }
});

// ---- the backend writer --------------------------------------------------------------------------------------------

function writerOver(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (answer instanceof Error) throw answer;
    return { status: answer.status, text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)) };
  };
  const logged = [];
  const logger = { info: (...a) => logged.push(JSON.stringify(a)), warn: (...a) => logged.push(JSON.stringify(a)) };
  return { calls, logged, writer: createBackendPurchaseReader({ baseUrl: 'https://backend.example', internalKey: () => 'k'.repeat(32), fetchImpl, logger }) };
}
const CLAIMS = Object.freeze({ purchaseId: AP, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture' });

test('the writer: the backend\'s own address, the flat form and the reference, and no word of it in a log', async () => {
  const { calls, logged, writer } = writerOver({ status: 200, body: body() });
  assert.equal((await writer.changeShipTo(CLAIMS, FORM, REF)).kind, 'accepted');
  assert.equal(calls[0].url, `https://backend.example${INTERNAL_PURCHASES_PATH}/${AP}/ship-to`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { ...FORM, ship_to_ref: REF });
  assert.deepEqual([calls[0].init.method, calls[0].init.redirect, calls[0].init.headers['X-Agenpas-Agent-Id'], calls[0].init.headers['X-Internal-Key']],
    ['POST', 'error', 'agent_fixture_1', 'k'.repeat(32)]);
  assert.equal(/zq|kkkk|0123456789abcdef/i.test(logged.join('\n')), false);
});

test('the writer: every answer is one outcome', async () => {
  const at = (status, error, more = {}) => writerOver({ status, body: { detail: { error, ...more } } }).writer.changeShipTo(CLAIMS, FORM, REF);
  assert.deepEqual(await at(409, 'ship_to_changed'), { kind: 'ship_to_changed' });
  assert.deepEqual(await at(409, 'purchase_busy'), { kind: 'busy' });
  assert.deepEqual(await at(409, 'ship_to_closed'), { kind: 'closed', code: 'ship_to_closed' });
  assert.deepEqual(await at(409, 'ship_to_change_unavailable'), { kind: 'closed', code: 'ship_to_change_unavailable' });
  assert.deepEqual(await at(409, 'Zq?'), { kind: 'closed', code: 'unnamed' });
  assert.deepEqual(await at(422, 'invalid_shipping_address', { field_errors: { firstName: 'invalid', x: 'y' } }), { kind: 'invalid', field_errors: { firstName: 'invalid' } });
  assert.deepEqual(await writerOver({ status: 422, body: { error: 'invalid_shipping_address', field_errors: { email: 'invalid' } } }).writer.changeShipTo(CLAIMS, FORM, REF),
    { kind: 'invalid', field_errors: { email: 'invalid' } });
  assert.deepEqual(await at(404, 'purchase_not_found'), { kind: 'not_found' });
  assert.deepEqual(await at(503, 'temporarily_unavailable'), { kind: 'unavailable', code: 'http_503' });
  assert.deepEqual(await writerOver({ status: 200, body: { ...body(), purchase_id: 'pp_other', rail_purchase_id: 'ap_other' } }).writer.changeShipTo(CLAIMS, FORM, REF), { kind: 'unavailable', code: 'malformed' });
  assert.deepEqual(await writerOver(new Error('Zqboom')).writer.changeShipTo(CLAIMS, FORM, REF), { kind: 'unavailable', code: 'transport' });
  assert.deepEqual(await writerOver({ status: 200, body: body() }).writer.changeShipTo({ purchaseId: '../x' }, FORM, REF), { kind: 'not_found' });
  assert.deepEqual(await createBackendPurchaseReader({ baseUrl: 'https://backend.example', internalKey: () => '' }).changeShipTo(CLAIMS, FORM, REF), { kind: 'unavailable', code: 'unconfigured' });
});

test('the writer: the card choice carries the reference beside the card, at most the backend\'s 256 bytes, and hears that it changed', async () => {
  const { calls, writer } = writerOver({ status: 200, body: body() });
  await writer.submitCardChoice(CLAIMS, H1, REF);
  await writer.submitCardChoice(CLAIMS, { newCard: true }, REF);
  await writer.submitCardChoice(CLAIMS, H1);
  await writer.submitCardChoice(CLAIMS, { savedCard: true }, null);
  assert.deepEqual(calls.map((c) => JSON.parse(c.init.body)), [{ handle: H1, ship_to_ref: REF }, { new_card: true, ship_to_ref: REF }, { handle: H1 }, { saved_card: true }]);
  assert.ok(calls.every((c) => Buffer.byteLength(c.init.body) <= 256));
  assert.deepEqual(await writerOver({ status: 409, body: { detail: { error: 'ship_to_changed' } } }).writer.submitCardChoice(CLAIMS, H1, REF), { kind: 'ship_to_changed' });
});

// ---- the dev fixture -----------------------------------------------------------------------------------------------

test('the dev fixture: the email and address are changed, and the approval goes on beside the new ones', async () => {
  const env = { ...ENV, AGENPAS_PUBLIC_BASE_URL: 'http://localhost', AGENPAS_DEV_FIXTURES: '1' };
  const app = express();
  app.use(createAgenpasRouter({ reader: {}, env, now: () => NOW }));
  const srv = http.createServer(app);
  await new Promise((resolve) => { srv.listen(0, '127.0.0.1', resolve); });
  servers.push(srv);
  env.AGENPAS_PUBLIC_BASE_URL = `http://localhost:${srv.address().port}`;
  const id = SCENARIOS.card_choice.id;
  const link = mintLinkToken({ ...CLAIMS, purchaseId: id, aud: env.AGENPAS_PUBLIC_BASE_URL, secret: SECRET, now: NOW });
  const call = async (method, sub, payload, seal) => {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: `/agenpas/api/p/${id}${sub}`, headers: {
        Host: `localhost:${srv.address().port}`, 'X-Agenpas-Link': link, 'X-Agenpas-Shows': 'ship-to',
        ...(payload ? { Origin: env.AGENPAS_PUBLIC_BASE_URL, 'Content-Type': 'application/json' } : {}), ...(seal ? { 'X-Agenpas-Shown': seal } : {}) } }, resolve);
      req.on('error', reject);
      req.end(payload && JSON.stringify(payload));
    });
    let text = '';
    for await (const c of res) text += c;
    return { status: res.statusCode, body: JSON.parse(text) };
  };
  const first = await call('GET', '');
  assert.deepEqual([first.body.ship_to_email, first.body.ship_to_change], ['sam@example.test', { country: 'US' }]);
  const changed = await call('POST', '/ship-to', FORM, first.body.ship_to_seal);
  assert.deepEqual([changed.status, changed.body.ship_to_email, changed.body.ship_to.city], [200, FORM.email, 'Zqnewcity']);
  assert.equal((await call('POST', '/ship-to', FORM, first.body.ship_to_seal)).body.error, 'address_changed');
  const { offer, step } = changed.body.consent;
  assert.equal((await call('POST', '/consent', { step, offer_id: offer.id, issued_at: offer.issued_at }, changed.body.ship_to_seal)).status, 200);
  const handle = changed.body.card_choice.cards[0].handle;
  assert.equal((await call('POST', '/card-choice', { handle }, first.body.ship_to_seal)).body.error, 'address_changed');
  const approved = await call('POST', '/card-choice', { handle }, changed.body.ship_to_seal);
  assert.deepEqual([approved.status, approved.body.card_choice.confirmed, 'ship_to_change' in approved.body], [200, true, false]);
  assert.equal((await call('POST', '/ship-to', FORM, approved.body.ship_to_seal)).body.error, 'ship_to_closed');
});
