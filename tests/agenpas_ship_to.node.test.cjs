'use strict';

// The address before the approval (AGENPAS_SHIP_TO_ENABLED; docs/agenpas.md, "Ship to"): the view (src/agenpas/view.js) over
// {flag on, off} x {what the backend sends}, and the routes on a server bound to 127.0.0.1. Placeholder data only. No
// network.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');

const { projectPurchaseView, consentToRecord } = require('../src/agenpas/view');
const { createAgenpasRouter } = require('../src/agenpas/router');
const { mintLinkToken } = require('../src/agenpas/linkToken');
const config = require('../src/agenpas/config');

const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);
const PP = 'pp_aaaaaaaaaaaaaaaaaaaaaaaa';
const AP = 'ap_0123456789abcdef01234567';
const RP = 'rp_0123456789abcdef01234567';
const H1 = 'a'.repeat(24);
const LEGAL = Object.freeze({ terms_url: 'https://pivota.cc/t', privacy_url: 'https://pivota.cc/p', terms_version: 't1', privacy_version: 'p1' });
const OFFER = Object.freeze({ id: 'f'.repeat(64), issued_at: '2026-11-26T11:59:00Z' });
const ACCEPTED = Object.freeze({ required: true, available: true, satisfied: true, step: 'approval', ...LEGAL });
const OFFERED = Object.freeze({ required: true, available: true, satisfied: false, step: 'approval', ...LEGAL, offer: OFFER });
const RAW = Object.freeze({ first_name: 'Zqfirst', last_name: 'Zqlast', line1: '7731 Zqline One', line2: 'Zqline Two', city: 'Zqcity', region: 'ZQ', postal_code: '77319', country: 'US' });
const SHOWN = Object.freeze({ ...RAW, country: 'United States' });
const CHOICE = Object.freeze({ confirmed: false, expires_at: '2026-11-26T12:30:00Z', cards: [{ handle: H1, network: 'visa', last4: '4242', added_at: '2026-11-20', selected: true }] });
// A buyer with no card yet: they approve while adding one, on the same step.
const FIRST_CARD = Object.freeze({ confirmed: false, first_card: true, expires_at: CHOICE.expires_at, cards: [] });
const APPROVE = Object.freeze({ kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-26T12:10:00Z' });

const body = (state, extra = {}) => ({
  purchase_id: PP, rail: 'a2a', rail_purchase_id: AP, state, poll_after_seconds: 5,
  totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 2349, ceiling_source: 'allowance_v1' },
  detail: { id: AP, merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', quantity: 1 },
  ...extra,
});
const opts = (over = {}) => ({ purchaseId: PP, hostedHosts: ['pay.partner.example'], now: NOW, cardPicker: true, consentEnabled: true, legalHosts: ['pivota.cc'], ...over });
const view = (b, over = {}) => projectPurchaseView(b, opts({ shipTo: true, pageShowsShipTo: true, ...over }));

// Every way the buyer is asked for the approval: the steps that must not exist without the address.
const ASKS = Object.freeze({
  'choose card, terms accepted': body('locking', { card_choice: CHOICE, consent: ACCEPTED }),
  'choose card, terms first': body('locking', { card_choice: CHOICE, consent: OFFERED }),
  'first card, terms accepted': body('locking', { card_choice: FIRST_CARD, consent: ACCEPTED }),
  'first card, terms first': body('locking', { card_choice: FIRST_CARD, consent: { ...OFFERED, also: 'card_binding' } }),
  'the hosted approval': body('awaiting_buyer_authorization', { next_action: APPROVE, consent: ACCEPTED }),
  'the approval terms': body('awaiting_buyer_authorization', { next_action: { kind: 'approval', expires_at: APPROVE.expires_at, consent_required: true }, consent: OFFERED }),
  'the approval, no gate': body('awaiting_buyer_authorization', { next_action: APPROVE }),
});
const without = (o, ...keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const BAD = Object.freeze({
  absent: undefined, null: null, text: 'x', list: [RAW], empty: {}, number: 7, yes: true,
  ...Object.fromEntries(['first_name', 'last_name', 'line1', 'city', 'country'].map((k) => [`no ${k}`, without(RAW, k)])),
  ...Object.fromEntries(['first_name', 'last_name', 'line1', 'line2', 'city', 'region', 'postal_code'].flatMap((k) => [
    [`${k} a number`, { ...RAW, [k]: 7 }], [`${k} an object`, { ...RAW, [k]: {} }], [`${k} empty`, { ...RAW, [k]: '' }],
    [`${k} blank`, { ...RAW, [k]: '   ' }], [`${k} only a bidi mark`, { ...RAW, [k]: '\u202e' }], [`${k} no letter or digit`, { ...RAW, [k]: ' -., ' }],
    [`${k} too long`, { ...RAW, [k]: 'x'.repeat(257) }],
  ])),
  ...Object.fromEntries(['us', 'USA', 'GB', 'XX', '', 'United States', null, 7, 'toString', '__proto__', ['US']].map((c) => [`country ${JSON.stringify(c)}`, { ...RAW, country: c }])),
});

for (const [name, ask] of Object.entries(ASKS)) {
  test(`ship-to: ${name}: shown beside the step, and the step is what it was`, () => {
    const v = view({ ...ask, ship_to: RAW });
    const off = view({ ...ask, ship_to: RAW }, { shipTo: false });
    assert.deepEqual(v.ship_to, SHOWN);
    assert.deepEqual(without(v, 'ship_to'), off);
    assert.ok(off.action || off.consent || off.card_choice, 'the step asks something');
  });

  for (const [what, raw] of Object.entries(BAD)) {
    test(`ship-to: ${name}: ${what}: no terms, no card choice, no hosted page, nothing to record`, () => {
      const b = raw === undefined ? ask : { ...ask, ship_to: raw };
      const v = view(b);
      assert.equal(v.screen, 'address_unavailable');
      assert.equal(v.action, null);
      assert.equal(v.consent, null);
      assert.equal('card_choice' in v, false);
      assert.equal('ship_to' in v, false);
      assert.equal(consentToRecord(b, opts({ shipTo: true, pageShowsShipTo: true })), null);
      assert.equal(v.terminal, false);
      assert.ok(v.poll_after_seconds >= 2, 'polling goes on');
      assert.equal(JSON.stringify(v).includes('pay.partner.example'), false);
    });
  }

  test(`ship-to: ${name}: the flag off is byte for byte the view without the member, whatever the backend sends`, () => {
    const before = JSON.stringify(projectPurchaseView(ask, opts()));
    for (const raw of [RAW, ...Object.values(BAD)]) {
      for (const token of [undefined, true, false]) {
        assert.equal(JSON.stringify(projectPurchaseView({ ...ask, ship_to: raw, token_requested: token }, opts())), before);
        assert.equal(JSON.stringify(projectPurchaseView({ ...ask, ship_to: raw, token_requested: token }, opts({ shipTo: false }))), before);
      }
    }
  });

  test(`ship-to: ${name}: read from the top level only`, () => {
    assert.equal(view({ ...ask, detail: { ...ask.detail, ship_to: RAW } }).screen, 'address_unavailable');
    assert.equal(view({ ...ask, totals: { ...ask.totals, ship_to: RAW } }).screen, 'address_unavailable');
  });

  test(`ship-to: ${name}: a body that names no rail still needs the address; the Reap rail does not`, () => {
    const noRail = { ...ask, rail: undefined, rail_purchase_id: undefined, detail: without(ask.detail, 'id') };
    if (!('card_choice' in ask)) assert.equal(view(noRail).screen, 'address_unavailable');
    // Fields that disagree on the rail: not the Reap rail, so the address is asked for.
    for (const mixed of [{ ...ask, detail: { ...ask.detail, rail: 'reap' } }, { ...ask, rail: 'reap' }, { ...ask, rail_purchase_id: RP }]) {
      const v = view(mixed);
      assert.deepEqual([v.action, v.consent, 'card_choice' in v, 'ship_to' in v], [null, null, false, false]);
      assert.equal(JSON.stringify(v).includes('pay.partner.example'), false);
      assert.equal(consentToRecord(mixed, opts({ shipTo: true, pageShowsShipTo: true })), null);
    }
    const reap = { ...ask, rail: 'reap', rail_purchase_id: RP, detail: { ...ask.detail, id: RP } };
    for (const raw of [undefined, RAW]) {
      assert.equal(JSON.stringify(view({ ...reap, ship_to: raw })), JSON.stringify(view({ ...reap }, { shipTo: false })));
    }
  });
}

test('ship-to: the terms offered while the total is confirmed need it too: without it the screen stays and offers nothing', () => {
  const b = body('locking', { consent: OFFERED });
  const before = JSON.stringify(projectPurchaseView(b, opts()));
  assert.equal(JSON.parse(before).consent.step, 'approval');
  for (const raw of [RAW, ...Object.values(BAD)]) assert.equal(JSON.stringify(projectPurchaseView({ ...b, ship_to: raw }, opts())), before, 'the flag off');
  const shown = view({ ...b, ship_to: RAW });
  assert.equal(shown.screen, 'confirming_total');
  assert.equal(shown.consent.step, 'approval');
  assert.deepEqual(shown.ship_to, SHOWN);
  for (const raw of Object.values(BAD)) {
    const v = view({ ...b, ship_to: raw });
    assert.equal(v.screen, 'confirming_total');
    assert.equal(v.consent, null);
    assert.equal('ship_to' in v, false);
    assert.equal(consentToRecord({ ...b, ship_to: raw }, opts({ shipTo: true, pageShowsShipTo: true })), null);
    const noRail = { ...b, rail: undefined, rail_purchase_id: undefined, detail: without(b.detail, 'id'), ship_to: raw };
    assert.equal(view(noRail).consent, null, 'a body that names no rail too');
  }
});

test('ship-to: the approval\'s terms are never offered without it, whatever the screen (a card confirmed, a new card asked for)', () => {
  for (const card_choice of [{ ...CHOICE, confirmed: true, expires_at: null }, { ...CHOICE, new_card: true }]) {
    const b = body('locking', { card_choice, consent: OFFERED });
    const off = projectPurchaseView(b, opts());
    assert.equal(off.consent ? off.consent.step : null, 'approval', 'the flag off offers them');
    for (const raw of [undefined, ...Object.values(BAD)]) {
      assert.equal(view({ ...b, ship_to: raw }).consent, null);
      assert.equal(consentToRecord({ ...b, ship_to: raw }, opts({ shipTo: true, pageShowsShipTo: true })), null);
    }
    assert.equal(view({ ...b, ship_to: RAW }, { pageShowsShipTo: false }).consent, null);
    const v = view({ ...b, ship_to: RAW });
    assert.deepEqual([v.consent.step, v.ship_to], ['approval', SHOWN]);
  }
  // The other steps' terms are not the approval's: they need no address.
  const card = body('needs_payment_method', { next_action: { kind: 'card_binding', expires_at: APPROVE.expires_at, consent_required: true }, consent: { ...OFFERED, step: 'card_binding' } });
  assert.equal(view(card).consent.step, 'card_binding');
  assert.equal(JSON.stringify(view(card)), JSON.stringify(view(card, { shipTo: false })));
});

test('ship-to: without it no answer carries the approval page, on any screen the body can be bent to', () => {
  const bends = [{}, { buyer_step: { kind: 'shipping_address', consent_required: true } }, { buyer_step: { kind: 'shipping_address' } }, { consent: { ...OFFERED, step: 'shipping_address' } },
    { consent: { ...ACCEPTED, step: 'card_binding' } }, { detail: { ...ASKS['the hosted approval'].detail, contact_reentry_required: true } }];
  for (const bend of bends) {
    for (const more of [{}, { collectShipping: true }, { consentEnabled: false }, { embed: true }]) {
      // Accepted terms too: there no other rule takes the page away.
      for (const ask of ['the approval, no gate', 'the hosted approval']) {
        const v = view({ ...ASKS[ask], ...bend }, more);
        assert.equal(v.action, null, JSON.stringify([ask, bend, more]));
        assert.equal(JSON.stringify(v).includes('pay.partner.example'), false);
        assert.equal('ship_to' in v, false);
      }
    }
  }
});

test('ship-to: a choice already confirmed, or a new card already asked for, is never blocked (the write\'s own answer has no address)', () => {
  for (const card_choice of [{ ...CHOICE, confirmed: true, expires_at: null }, { ...CHOICE, new_card: true }]) {
    const b = body('locking', { card_choice, consent: ACCEPTED });
    assert.equal(view(b).screen, 'choose_card');
    assert.deepEqual(view({ ...b, ship_to: RAW }).ship_to, SHOWN);
  }
});

test('ship-to: on no other screen, and never on a held, stopped or finished purchase', () => {
  for (const state of ['routing', 'needs_payment_method', 'placing', 'completed', 'failed', 'refused', 'expired', 'strange']) {
    const b = body(state, { ship_to: RAW, next_action: { kind: 'card_binding', url: 'https://pay.partner.example/b', expires_at: APPROVE.expires_at } });
    const v = view(b);
    assert.equal('ship_to' in v, false, state);
    assert.equal(JSON.stringify(v).includes('Zq'), false, state);
    assert.equal(JSON.stringify(v), JSON.stringify(view(b, { shipTo: false })), state);
  }
  const held = body('awaiting_buyer_authorization', { ship_to: RAW, next_action: APPROVE, consent: ACCEPTED });
  held.detail.last_error_code = 'checkout_confirm_unresolved';
  assert.equal(view(held).screen, 'outcome_unknown');
  assert.equal('ship_to' in view(held), false);
  assert.equal(view(body('locking', { ship_to: RAW })).ship_to, undefined, 'no terms, no choice: nothing asked');
});

test('ship-to: values are never joined, never cut, and nothing in them is dropped without a trace; only the named fields are read', () => {
  const ask = ASKS['the hosted approval'];
  const v = view({ ...ask, ship_to: { ...RAW, first_name: ' Zq\u202e\u200bfirst\u0007 ', line1: '7731\n\tZq  One', email: 'zq@example.test', phone: '+15550107731', extra: 'Zqextra' } });
  assert.deepEqual(v.ship_to, { ...SHOWN, first_name: 'Zq\uFFFD\uFFFDfirst\uFFFD', line1: '7731 Zq One' });
  for (const code of [0x202e, 0x202d, 0x2066, 0x2069, 0x200b, 0x200f, 0xfeff, 0x2028, 0x2029, 0, 7, 0x7f, 0x85, 0xe000, 0xd800, 0x0600, 0x06dd, 0x070f, 0x0890, 0x08e2, 0xfff9, 0xfffb]) {
    assert.equal(view({ ...ask, ship_to: { ...RAW, city: `Zq${String.fromCharCode(code)}city` } }).ship_to.city, 'Zq\uFFFDcity', code.toString(16));
  }
  for (const code of [0x0378, 0x1cfff, 0x2fe0]) assert.equal(view({ ...ask, ship_to: { ...RAW, city: `Zq${String.fromCodePoint(code)}city` } }).ship_to.city, 'Zq\uFFFDcity', 'unassigned');
  assert.equal(/example\.test|5550107731|Zqextra/.test(JSON.stringify(v)), false);
  const optional = view({ ...ask, ship_to: without(RAW, 'line2', 'region', 'postal_code') });
  assert.deepEqual(optional.ship_to, without(SHOWN, 'line2', 'region', 'postal_code'));
  const longest = Object.fromEntries(Object.keys(RAW).filter((k) => k !== 'country').map((k) => [k, '\u{1d4b3}'.repeat(256)]));
  assert.deepEqual(view({ ...ask, ship_to: { ...longest, country: 'US' } }).ship_to, { ...longest, country: 'United States' });
  const markup = view({ ...ask, ship_to: { ...RAW, line1: '<img src=x onerror=alert(1)>' } });
  assert.equal(markup.ship_to.line1, '<img src=x onerror=alert(1)>', 'text: the page draws it with textContent');
});

const TEXT = require('./fixtures/agenpas_ship_to_text.json');

test('ship-to: what a reader cannot see is no name and no street, and inside one it is shown as U+FFFD (the list both repos hold)', () => {
  const ask = ASKS['the hosted approval'];
  const points = [...TEXT.ignorable_ranges.flatMap(([a, b]) => Array.from({ length: parseInt(b, 16) - parseInt(a, 16) + 1 }, (_, i) => parseInt(a, 16) + i)), ...TEXT.blank_symbols.map((h) => parseInt(h, 16))];
  const listed = new Set(points);
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ignorable = /\p{Default_Ignorable_Code_Point}/u.test(String.fromCodePoint(cp)) || [0x2800, 0x1d159, 0x13441, 0x13442].includes(cp);
    if (ignorable !== listed.has(cp)) assert.fail(`U+${cp.toString(16)}`);
  }
  for (const cp of points.filter((p) => p < 0xe0000 || p % 97 === 0)) {
    assert.equal(view({ ...ask, ship_to: { ...RAW, city: `Zq${String.fromCodePoint(cp)}city` } }).ship_to.city, 'Zq\uFFFDcity', cp.toString(16));
  }
  for (const field of ['first_name', 'last_name', 'line1', 'line2', 'city', 'region', 'postal_code']) {
    for (const text of TEXT.not_shown) assert.equal(view({ ...ask, ship_to: { ...RAW, [field]: text } }).screen, 'address_unavailable', `${field} ${JSON.stringify(text)}`);
    for (const text of TEXT.shown) assert.equal(view({ ...ask, ship_to: { ...RAW, [field]: text } }).screen, 'approve', `${field} ${JSON.stringify(text)}`);
  }
});

test('ship-to: a joiner inside a word of a script that is written with it is drawn; every other joiner is U+FFFD, and none is a letter', () => {
  const ask = ASKS['the hosted approval'];
  const drawn = (text) => view({ ...ask, ship_to: { ...RAW, first_name: text } }).ship_to.first_name;
  assert.ok(TEXT.joined.length >= 5);
  for (const text of TEXT.joined) {
    assert.match(text, /[\u200c\u200d]/);
    assert.equal(drawn(text), text);
    assert.equal(drawn(`${text} Zq`), `${text} Zq`);
    const at = text.search(/[\u200c\u200d]/);
    const [head, joiner, rest] = [text.slice(0, at), text[at], text.slice(at + 1)];
    const other = joiner === '\u200c' ? '\u200d' : '\u200c';
    assert.equal(drawn(head + other + rest), head + other + rest);
    for (const [bad, want] of [[head + joiner, `${head}\uFFFD`], [joiner + rest, `\uFFFD${rest}`], [head + joiner + joiner + rest, `${head}\uFFFD\uFFFD${rest}`],
      [head + other + joiner + rest, `${head}\uFFFD\uFFFD${rest}`], [`${head}${joiner}7`, `${head}\uFFFD7`], [`7${joiner}${rest}`, `7\uFFFD${rest}`],
      [`${head}${joiner} ${rest}`, `${head}\uFFFD ${rest}`], [`${head} ${joiner}${rest}`, `${head} \uFFFD${rest}`], [`${head}${joiner}Zq`, `${head}\uFFFDZq`], [`Zq${joiner}${rest}`, `Zq\uFFFD${rest}`],
      [`${head}\u200b${rest}`, `${head}\uFFFD${rest}`], [`${head}\u202e${rest}`, `${head}\uFFFD${rest}`], [`${head}\u2060${rest}`, `${head}\uFFFD${rest}`]]) assert.equal(drawn(bad), want, JSON.stringify(bad));
  }
  // A mark alone before it is no letter; letters of scripts that are not written with it; emoji sequences.
  for (const [a, b] of [['Z', 'q'], ['\u03b1', '\u03b2'], ['\u0436', '\u0438'], ['\u5f35', '\u4e09'], ['\uae40', '\uae40'], ['\u0e01', '\u0e02'], ['\u05d0', '\u05d1'],
    ['7', '\u0915'], ['\u0967', '\u0915'], ['\u0915', '\u093e'], ['q\u094d', '\u0915'], ['\u{1f469}', '\u{1f4bb}']]) {
    for (const joiner of ['\u200c', '\u200d']) assert.equal(drawn(`Zq ${a}${joiner}${b}`), `Zq ${a}\uFFFD${b}`, JSON.stringify([a, b]));
  }
  for (const text of ['\u200c', '\u200d\u200c', '\u200c-']) assert.equal(view({ ...ask, ship_to: { ...RAW, first_name: text } }).screen, 'address_unavailable');
});

test('ship-to: every market of the A2A rail has a name', () => {
  for (const [code, name] of [['US', 'United States'], ['CA', 'Canada'], ['AU', 'Australia'], ['NZ', 'New Zealand'], ['SG', 'Singapore'],
    ['JP', 'Japan'], ['KR', 'South Korea'], ['TW', 'Taiwan'], ['HK', 'Hong Kong']]) {
    assert.equal(view({ ...ASKS['the hosted approval'], ship_to: { ...RAW, country: code } }).ship_to.country, name);
  }
});

// ---- the token note ------------------------------------------------------------------------------------------------

const stopped = (state, code, extra = {}) => {
  const b = body(state, extra);
  b.detail = { ...b.detail, [state === 'refused' ? 'refusal_reason' : 'last_error_code']: code };
  return b;
};
const STOPS = [['failed', 'checkout_setup_incomplete'], ['failed', 'shipping_market_mismatch'], ['failed', 'checkout_contact_incomplete'], ['failed', 'token_request_unresolved'],
  ['expired', 'stale'], ['expired', 'buyer_action_expired'], ['refused', 'buyer_approval_missing']];

test('no address: what has nothing to do with the approval stays: the card page, and the address form with its own terms', () => {
  const card = body('needs_payment_method', { next_action: { kind: 'card_binding', url: 'https://pay.partner.example/b', expires_at: APPROVE.expires_at }, consent: { ...ACCEPTED, step: 'card_binding' } });
  assert.equal(view(card).action.kind, 'card_binding');
  assert.equal(JSON.stringify(view(card)), JSON.stringify(view(card, { shipTo: false })));
  let asked = 0;
  for (const state of ['routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization']) {
    const form = body(state, { next_action: { kind: 'shipping_address', expires_at: APPROVE.expires_at, consent_required: true }, consent: { ...OFFERED, step: 'shipping_address' } });
    const plain = view(form, { shipTo: false, collectShipping: true });
    if (plain.screen !== 'shipping_address') continue;
    asked += 1;
    assert.equal(plain.consent.step, 'shipping_address');
    assert.equal(JSON.stringify(view(form, { collectShipping: true })), JSON.stringify(plain), state);
  }
  assert.equal(asked, 4);
});

test('token note: only an exact yes, only with the flag, on an A2A purchase that stopped for good', () => {
  for (const [state, code] of STOPS) {
    const plain = JSON.stringify(view(stopped(state, code)));
    const v = view(stopped(state, code, { token_requested: true }));
    assert.equal(v.token_note, true, code);
    assert.equal(JSON.stringify(without(v, 'token_note')), plain, code);
    for (const said of [false, null, undefined, 'true', 1, 'yes', {}, [true]]) assert.equal(JSON.stringify(view(stopped(state, code, { token_requested: said }))), plain, `${code} ${JSON.stringify(said)}`);
    assert.equal(JSON.stringify(view(stopped(state, code, { token_requested: true }), { shipTo: false })), plain);
    const inDetail = stopped(state, code);
    inDetail.detail.token_requested = true;
    assert.equal(JSON.stringify(view(inDetail)), plain);
  }
});

test('token note: never while nothing is settled, on a live or finished purchase, or on the Reap rail', () => {
  assert.equal('token_note' in view(stopped('failed', 'checkout_confirm_unresolved', { token_requested: true })), false, 'checking');
  for (const state of ['routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization', 'placing', 'completed', 'strange']) {
    assert.equal('token_note' in view(body(state, { token_requested: true, ship_to: RAW })), false, state);
  }
  for (const state of ['routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization', 'placing']) {
    const parked = body(state, { token_requested: true });
    parked.detail.last_error_code = 'checkout_step_disabled';
    assert.ok(view(parked).outcome, `${state}: an outcome, but not an end`);
    assert.equal('token_note' in view(parked), false, `${state}, paused`);
  }
  // Reap in every field: no note. A body whose fields disagree counts as A2A, here as for the address.
  const reap = { ...stopped('failed', 'checkout_failed', { token_requested: true }), rail: 'reap', rail_purchase_id: RP };
  assert.equal(view(reap).token_note, true, 'its detail still names the A2A purchase');
  reap.detail = { ...reap.detail, id: RP };
  assert.equal('token_note' in view(reap), false);
});

// ---- the flag and the routes ---------------------------------------------------------------------------------------

const SECRET = 'ship-to-test-secret-0123456789abcdef-0001';
const PUBLIC_HOST = 'agenpas.example';
const AUD = `https://${PUBLIC_HOST}`;
const ENV = Object.freeze({
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: SECRET, AGENPAS_PUBLIC_BASE_URL: AUD, AGENPAS_INTERNAL_READ_KEY: 'r'.repeat(40),
  AGENPAS_HOSTED_HOSTS: 'pay.partner.example', AGENPAS_LEGAL_HOSTS: 'pivota.cc', AGENPAS_CONSENT_ENABLED: '1', AGENPAS_CARD_PICKER_ENABLED: '1',
  AGENPAS_SHIP_TO_ENABLED: '1',
});

test('the flag: off unless it is on, and only inside AGENPAS_ENABLED', () => {
  for (const value of ['1', 'true', 'on', 'yes']) assert.equal(config.shipTo({ ...ENV, AGENPAS_SHIP_TO_ENABLED: value }), true, value);
  for (const value of [undefined, '', '0', 'false', 'off', 'no']) assert.equal(config.shipTo({ ...ENV, AGENPAS_SHIP_TO_ENABLED: value }), false, String(value));
  assert.equal(config.shipTo({ ...ENV, AGENPAS_ENABLED: '0' }), false);
});

const servers = [];
test.after(() => { for (const srv of servers) { srv.close(); srv.closeAllConnections(); } });
// One server per router, however many requests it gets (a test here sends thousands).
const listening = new WeakMap();
function serverOf(router) {
  if (!listening.has(router)) {
    const app = express();
    app.use(router);
    app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
    listening.set(router, new Promise((resolve, reject) => {
      const srv = http.createServer(app);
      servers.push(srv);
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    }));
  }
  return listening.get(router);
}
const agent = new http.Agent({ keepAlive: true });
test.after(() => agent.destroy());
// `shown`: the seal a write sends. Undefined: the one of RAW (a page that drew it); null: none.
async function call(router, { method = 'GET', path, payload, shows = 'ship-to', shown, userRef, link }) {
  const seal = shown === undefined ? sealOf(RAW) : shown;
  const srv = await serverOf(router);
  return new Promise((resolve, reject) => {
    const req = http.request({
      agent, host: '127.0.0.1', port: srv.address().port, method, path,
      headers: { Host: PUBLIC_HOST, 'X-Agenpas-Link': link || token(userRef), ...(payload && seal ? { 'X-Agenpas-Shown': seal } : {}), ...(shows ? { 'X-Agenpas-Shows': shows } : {}), ...(payload ? { 'Content-Type': 'application/json', Origin: AUD } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, body: text.startsWith('{') ? JSON.parse(text) : null, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(payload ? JSON.stringify(payload) : undefined);
  });
}
const sealKey = (secret) => crypto.createHmac('sha256', secret).update('agenpas/ship-to-seal/v1').digest();
const sealOf = (raw, purchaseId = AP, secret = SECRET) => crypto.createHmac('sha256', sealKey(secret)).update(JSON.stringify([purchaseId,
  ['first_name', 'last_name', 'line1', 'line2', 'city', 'region', 'postal_code', 'country'].map((k) => (k in raw ? raw[k] : null))])).digest('hex');
const token = (userRef = 'usr_fixtureFixtureFixture') => mintLinkToken({ purchaseId: AP, agentId: 'agent_fixture_1', userRef, aud: AUD, secret: SECRET, now: NOW });

function world({ read, env = ENV, answer = null, extra = {} }) {
  const sent = [];
  const logged = [];
  const reader = {
    async read() { return { kind: 'accepted', purchase: read }; },
    async submitCardChoice(claims, handle) { sent.push(['card', handle]); return { kind: 'accepted', purchase: answer || body('locking', { card_choice: { ...CHOICE, confirmed: true, expires_at: null } }) }; },
  };
  const consentWriter = { async record(claims, c) { sent.push(['consent', c.step]); return { kind: 'recorded' }; } };
  const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((k) => [k, (...a) => logged.push(JSON.stringify(a))]));
  const router = () => createAgenpasRouter({ reader, consentWriter, env, now: () => NOW, logger, limits: { ip: { capacity: 1000 } }, ...extra });
  return { sent, logged, router };
}
const ENV_OFF = Object.freeze({ ...ENV, AGENPAS_SHIP_TO_ENABLED: undefined });

test('routes: GET carries the address only with the flag; the answer is never stored, and nothing is logged of it', async () => {
  for (const [env, shown] of [[ENV, SHOWN], [ENV_OFF, undefined]]) {
    const w = world({ read: { ...ASKS['choose card, terms first'], ship_to: RAW }, env });
    const r = await call(w.router(), { path: `/agenpas/api/p/${AP}` });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.ship_to, shown);
    assert.equal(r.body.screen, 'choose_card');
    assert.match(String(r.headers['cache-control']), /no-store/);
    assert.equal(/Zq|ship_to/.test(w.logged.join('\n')), false);
    if (!shown) assert.equal(/Zq|ship_to/.test(r.text), false);
  }
});

// Everything the cache holds, the kept answers included.
async function cached(map) {
  const out = [];
  for (const [k, v] of map) out.push(k, JSON.stringify({ ...v, promise: undefined }), JSON.stringify(await v.promise), JSON.stringify(Object.keys(v)));
  return out.join('\n');
}

test('cache: the name and address are never in it: settled, under load, after a failed read, after an eviction, flag on or off', async () => {
  for (const env of [ENV, ENV_OFF]) {
    const map = new Map();
    const drops = [];
    let calls = 0;
    let mode = 'ok';
    const reader = { async read() { calls += 1; if (mode === 'throw') throw new Error('Zqboom'); if (mode === 'down') return { kind: 'unavailable', code: 'x' }; return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
    const router = createAgenpasRouter({ reader, env, now: () => NOW, readCache: map, dropLater: (fn) => drops.push(fn), busyWait: async () => {}, limits: { ip: { capacity: 1000 } } });
    const get = () => call(router, { path: `/agenpas/api/p/${AP}` });
    const first = await get();
    assert.deepEqual(first.body.ship_to, env === ENV ? SHOWN : undefined);
    assert.equal(map.size, 1);
    assert.equal(/Zq|ship_to/.test(await cached(map)), false);
    await Promise.all([get(), get(), get()]); // 429 or an answer: either way
    assert.equal(/Zq|ship_to/.test(await cached(map)), false);
    for (const m of ['down', 'throw']) {
      mode = m;
      map.clear();
      assert.equal((await get()).status, 503);
      assert.equal(/Zq/.test(await cached(map)), false, m);
    }
    mode = 'ok';
    map.clear();
    await get();
    for (const drop of drops) drop();
    assert.equal(map.size, 0, 'evicted');
    await get();
    assert.equal(map.size, 1);
    assert.equal(/Zq|ship_to/.test(await cached(map)), false);
    assert.ok(calls > 0);
  }
});

test('cache: with the flag on a kept answer that had an address is never shown: each ask reads afresh and shows it', async () => {
  let clock = NOW;
  const map = new Map();
  let calls = 0;
  const reads = [];
  const reader = { async read() { calls += 1; return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
  const consentWriter = { async record(claims, c) { reads.push(c.step); return { kind: 'recorded' }; } };
  const router = createAgenpasRouter({ reader, consentWriter, env: ENV, now: () => clock, readCache: map, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
  for (let i = 1; i <= 3; i += 1) {
    clock += 2000;
    const r = await call(router, { path: `/agenpas/api/p/${AP}` });
    assert.deepEqual([r.body.screen, r.body.ship_to, calls], ['choose_card', SHOWN, i]);
    assert.equal(r.body.ship_to_seal, sealOf(RAW));
  }
  const c = await call(router, { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: { step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at } });
  assert.deepEqual([c.status, reads], [200, ['approval']], c.text);
});

// A purchase with an address to show, its backend reads counted, its clock ours. `waited`: how long polls that came too soon
// were kept; `patient: false`: the clock stands still meanwhile, so each of them is still too soon after it.
function polled({ env = ENV, read = { ...ASKS['choose card, terms first'], ship_to: RAW }, kind = 'recorded', patient = true } = {}) {
  const w = { clock: NOW, reads: 0, sent: 0, map: new Map(), read, waited: [] };
  const reader = {
    async read() { w.reads += 1; return { kind: 'accepted', purchase: w.read }; },
    async submitCardChoice() { w.sent += 1; return { kind: 'accepted', purchase: body('locking', { card_choice: { ...CHOICE, confirmed: true, expires_at: null }, ship_to: RAW }) }; },
  };
  const busyWait = async (ms) => { w.waited.push(ms); if (patient) w.clock += ms; };
  const router = createAgenpasRouter({ reader, consentWriter: { async record() { w.sent += 1; return { kind }; } }, env, now: () => w.clock, readCache: w.map, dropLater: () => {}, busyWait, limits: { ip: { capacity: 1000 }, token: { capacity: 1000 } } });
  w.router = router;
  w.get = () => call(router, { path: `/agenpas/api/p/${AP}` });
  w.consent = () => call(router, { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: { step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at } });
  w.card = () => call(router, { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { handle: H1 } });
  return w;
}

test('bound: at most one address read per purchase per second for polls: a faster ask waits out the second, then gets a read of its own', async () => {
  for (const at of [1, 500, 999]) {
    const w = polled();
    assert.equal((await w.get()).status, 200);
    w.clock = NOW + at;
    const r = await w.get();
    assert.deepEqual([r.status, r.body.ship_to, w.waited, w.reads], [200, SHOWN, [1005 - at], 2]);
    assert.equal(/Zq|ship_to/.test(await cached(w.map)), false);
  }
});

test('bound: a poll that is still too soon after that one wait is 429 with a Retry-After and no body of the buyer\'s', async () => {
  const w = polled({ patient: false });
  assert.equal((await w.get()).status, 200);
  for (const at of [1, 500, 999]) {
    w.clock = NOW + at;
    const r = await w.get();
    assert.deepEqual([r.status, r.body.error, r.headers['retry-after']], [429, 'rate_limited', '2'], String(at));
    assert.equal(/Zq|ship_to/.test(r.text), false);
  }
  assert.deepEqual([w.reads, w.waited.length], [1, 3]);
  w.clock = NOW + 1000;
  assert.equal((await w.get()).status, 200);
  assert.deepEqual([w.reads, w.waited.length], [2, 3], 'a second after it: at once');
  assert.equal(/Zq|ship_to/.test(await cached(w.map)), false);
});

test('bound: a script that asks ten times a second gets one read a second', async () => {
  const w = polled({ patient: false });
  let served = 0;
  for (let ms = 0; ms < 60000; ms += 100) {
    w.clock = NOW + ms;
    if ((await w.get()).status === 200) served += 1;
  }
  assert.deepEqual([w.reads, served], [60, 60]);
});

test('bound: two pages of one link, each a second after its own answer, share it: every ask is answered, one read a second', async () => {
  const starts = [];
  const from = Date.now();
  const clock = () => NOW + (Date.now() - from); // real time, on the fixtures' day
  const reader = { async read() { starts.push(clock()); await new Promise((ok) => { setTimeout(ok, 60); }); return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
  const router = createAgenpasRouter({ reader, env: ENV, now: clock, limits: { ip: { capacity: 1000 } } });
  const openPage = async (after) => {
    const seen = [];
    await new Promise((ok) => { setTimeout(ok, after); });
    while (Date.now() - from < 4000) {
      const r = await call(router, { path: `/agenpas/api/p/${AP}` });
      seen.push([r.status, Boolean(r.body.ship_to)]);
      await new Promise((ok) => { setTimeout(ok, 1000); });
    }
    return seen;
  };
  const pages = await Promise.all([openPage(0), openPage(400)]);
  for (const seen of pages) {
    assert.ok(seen.length >= 2, String(seen.length));
    for (const one of seen) assert.deepEqual(one, [200, true]);
  }
  assert.ok(starts.slice(1).every((t, i) => t - starts[i] >= 1000), starts.map((t) => t - NOW).join());
});

test('bound: a page that waits 1 s after each answer never meets it, through both POSTs', async () => {
  for (const kind of ['recorded', 'stale', 'too_soon', 'refused', 'unavailable']) {
    const w = polled({ kind });
    let polls = 0;
    const poll = async () => { polls += 1; const r = await w.get(); assert.equal(r.status, 200, `${kind} at ${w.clock - NOW}`); };
    await poll();
    w.clock += 1000;
    await poll();
    // Agree, 0.4 s after an answer; the page then asks no sooner than 1 s after that answer.
    w.clock += 400;
    const c = await w.consent();
    assert.notEqual(c.status, 429, kind);
    assert.equal(w.sent, 1);
    w.clock += 600;
    await poll();
    w.read = { ...ASKS['choose card, terms accepted'], ship_to: RAW };
    w.clock += 1000;
    await poll();
    w.clock += 700;
    assert.equal((await w.card()).status, 200);
    w.clock += 300;
    await poll();
    for (let i = 0; i < 880; i += 1) { w.clock += 1000; await poll(); }
    assert.ok(w.reads >= polls && w.reads <= polls + 2);
    assert.deepEqual(w.waited, []);
  }
});

test('bound: a POST\'s read delays no poll, and a poll delays no POST', async () => {
  const w = polled();
  assert.equal((await w.get()).status, 200);
  w.clock += 10;
  assert.equal((await w.consent()).status, 200);
  assert.equal((await w.get()).status, 200); // recorded: the next poll reads afresh, at once
  const stale = polled({ kind: 'stale', patient: false });
  await stale.get();
  stale.clock += 990;
  assert.equal((await stale.consent()).status, 409);
  assert.equal((await stale.get()).status, 429); // the first poll's second is not up, whatever the POST read
  stale.clock += 10;
  assert.equal((await stale.get()).status, 200);
});

test('bound: counted from the read\'s start: a slow read does not push the next poll back', async () => {
  let clock = NOW;
  let calls = 0;
  let release;
  let gate = new Promise((ok) => { release = ok; });
  const reader = { async read() { calls += 1; await gate; return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
  const waited = [];
  const router = createAgenpasRouter({ reader, env: ENV, now: () => clock, dropLater: () => {}, busyWait: async (ms) => { waited.push(ms); }, limits: { ip: { capacity: 1000 } } });
  const first = call(router, { path: `/agenpas/api/p/${AP}` });
  await new Promise((ok) => setTimeout(ok, 100));
  clock += 800; // it took 0.8 s
  release();
  assert.equal((await first).status, 200);
  gate = Promise.resolve();
  clock += 200;
  assert.equal((await call(router, { path: `/agenpas/api/p/${AP}` })).status, 200);
  assert.deepEqual([calls, waited], [2, []]);
});

test('bound: not for a purchase with no address to show, not with the flag off, not across purchases\' links', async () => {
  for (const w of [polled({ read: body('needs_payment_method') }), polled({ env: ENV_OFF })]) {
    for (let i = 0; i < 5; i += 1) assert.equal((await w.get()).status, 200);
    assert.equal(w.reads, 1);
  }
});

test('cache: an answer with no address, and the flag off, share one read for a second', async () => {
  for (const [env, purchase] of [[ENV, body('needs_payment_method')], [ENV_OFF, { ...ASKS['choose card, terms first'], ship_to: RAW }]]) {
    let calls = 0;
    const reader = { async read() { calls += 1; return { kind: 'accepted', purchase }; } };
    const router = createAgenpasRouter({ reader, env, now: () => NOW, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
    for (let i = 0; i < 3; i += 1) await call(router, { path: `/agenpas/api/p/${AP}` });
    assert.equal(calls, 1);
  }
});

test('cache: pages that ask while one read is under way share it, however slow it is, and all of them get the address', async () => {
  let clock = NOW;
  let calls = 0;
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const map = new Map();
  const reader = { async read() { calls += 1; await gate; return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
  const router = createAgenpasRouter({ reader, env: ENV, now: () => clock, readCache: map, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
  const asks = [call(router, { path: `/agenpas/api/p/${AP}` })];
  await new Promise((ok) => setTimeout(ok, 100));
  clock += 3000; // past the second, and still the one read
  asks.push(call(router, { path: `/agenpas/api/p/${AP}` }), call(router, { path: `/agenpas/api/p/${AP}` }));
  await new Promise((ok) => setTimeout(ok, 100));
  release();
  for (const r of await Promise.all(asks)) assert.deepEqual(r.body.ship_to, SHOWN);
  assert.equal(calls, 1);
  assert.equal(/Zq|ship_to/.test(await cached(map)), false);
});

test('routes: without the address the consent POST and the card-choice POST are refused and nothing is sent on', async () => {
  const consent = { step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at };
  for (const raw of [undefined, without(RAW, 'line1'), { ...RAW, country: 'GB' }]) {
    const terms = world({ read: { ...ASKS['choose card, terms first'], ship_to: raw } });
    const c = await call(terms.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: consent });
    assert.equal(c.status, 409, c.text);
    assert.deepEqual(terms.sent, []);
    const pick = world({ read: { ...ASKS['choose card, terms accepted'], ship_to: raw } });
    const p = await call(pick.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { handle: H1 } });
    assert.equal(p.status, 409, p.text);
    assert.equal(p.body.error, 'card_choice_not_offered');
    assert.deepEqual(pick.sent, []);
    const fresh = await call(pick.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { new_card: true } });
    assert.equal(fresh.status, 409, fresh.text);
    assert.deepEqual(pick.sent, []);
  }
});

test('routes: with the address both POSTs go on, and the card-choice answer (which has no address) is the confirmed card', async () => {
  const consent = { step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at };
  const terms = world({ read: { ...ASKS['choose card, terms first'], ship_to: RAW } });
  const c = await call(terms.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: consent });
  assert.deepEqual([c.status, terms.sent], [200, [['consent', 'approval']]], c.text);
  const pick = world({ read: { ...ASKS['choose card, terms accepted'], ship_to: RAW } });
  const p = await call(pick.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { handle: H1 } });
  assert.equal(p.status, 200, p.text);
  assert.deepEqual([p.body.screen, p.body.card_choice.confirmed, pick.sent.length], ['choose_card', true, 1]);
});

test('routes: an old backend (no member at all): the flag on blocks the approval, the flag off is the page as before', async () => {
  const on = await call(world({ read: ASKS['the hosted approval'] }).router(), { path: `/agenpas/api/p/${AP}` });
  assert.deepEqual([on.body.screen, on.body.action], ['address_unavailable', null]);
  const off = await call(world({ read: ASKS['the hosted approval'], env: ENV_OFF }).router(), { path: `/agenpas/api/p/${AP}` });
  assert.deepEqual([off.body.screen, off.body.action.url], ['approve', APPROVE.url]);
});

test('a page that does not say it draws the address gets no approval to act on, at any step, whatever the backend sends', () => {
  for (const [name, ask] of Object.entries(ASKS)) {
    for (const raw of [undefined, RAW]) {
      const v = projectPurchaseView({ ...ask, ship_to: raw }, opts({ shipTo: true }));
      assert.deepEqual([v.screen, v.action, v.consent, 'ship_to' in v, 'card_choice' in v], ['address_unavailable', null, null, false, false], name);
      assert.equal(consentToRecord({ ...ask, ship_to: raw }, opts({ shipTo: true })), null);
    }
  }
  const total = projectPurchaseView(body('locking', { consent: OFFERED, ship_to: RAW }), opts({ shipTo: true }));
  assert.deepEqual([total.screen, total.consent], ['confirming_total', null]);
});

test('the passkey is never reached without the address on the page first: a card chosen on an older page, then the gateway updated', async () => {
  // The older page: the flag off, no header. It confirms the card with no address anywhere.
  const before = world({ read: { ...ASKS['choose card, terms accepted'], ship_to: RAW }, env: ENV_OFF });
  const chosen = await call(before.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { handle: H1 }, shows: null });
  assert.deepEqual([chosen.status, chosen.body.card_choice.confirmed, before.sent.length], [200, true, 1]);
  // The gateway is updated and the flag turned on; the worker has the token and the approval page. The OLDER page polls on.
  const ready = { ...ASKS['the hosted approval'], ship_to: RAW };
  for (const shows of [null, 'ship_to', 'SHIP-TO', 'ship-to,x', 'other']) {
    const old = await call(world({ read: ready }).router(), { path: `/agenpas/api/p/${AP}`, shows });
    assert.deepEqual([old.status, old.body.screen, old.body.action], [200, 'address_unavailable', null], String(shows));
    assert.equal(old.text.includes('pay.partner.example'), false, 'no link to the passkey page');
    assert.equal(old.text.includes('Zq'), false, 'and no address for a page that would not draw it');
    // Nor through either write.
    const w = world({ read: { ...ASKS['choose card, terms first'], ship_to: RAW } });
    const terms = await call(w.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: { step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at }, shows });
    const card = await call(w.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { handle: H1 }, shows });
    assert.deepEqual([terms.status, card.status, w.sent], [409, 409, []]);
  }
  // The link reloaded: the current page gets the passkey link and the address in ONE answer.
  const now = await call(world({ read: ready }).router(), { path: `/agenpas/api/p/${AP}` });
  assert.deepEqual([now.body.screen, now.body.action.url, now.body.ship_to], ['approve', APPROVE.url, SHOWN]);
});

test('routes: the card-choice answer that lands at the approval page shows it, with the address the backend put in that answer', async () => {
  const w = world({ read: { ...ASKS['choose card, terms accepted'], ship_to: RAW }, answer: { ...ASKS['the hosted approval'], ship_to: RAW } });
  const p = await call(w.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { handle: H1 } });
  assert.deepEqual([p.status, p.body.screen, p.body.ship_to], [200, 'approve', SHOWN]);
});

test('routes: back to the saved cards needs no address drawn: nothing is approved by it, and the next answer carries the address', async () => {
  const asked = ASKS['choose card, terms accepted'];
  const w = world({ read: { ...asked, card_choice: { ...asked.card_choice, new_card: true }, ship_to: RAW, can_use_saved_card: true },
    answer: { ...asked, ship_to: RAW } });
  const p = await call(w.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { saved_card: true }, shown: null });
  assert.deepEqual([p.status, p.body.screen, p.body.ship_to, w.sent.length], [200, 'choose_card', SHOWN, 1]);
});

// ---- what the page had drawn when the buyer pressed -----------------------------------------------------------------

const TERMS = Object.freeze({ step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at });
const writes = [
  ['the approval terms', { ...ASKS['choose card, terms first'] }, 'consent', TERMS],
  ['the approval terms beside the total', body('locking', { consent: OFFERED }), 'consent', TERMS],
  ['the approval terms at the approval', { ...ASKS['the approval terms'] }, 'consent', TERMS],
  ['the card', { ...ASKS['choose card, terms accepted'] }, 'card-choice', { handle: H1 }],
  ['a new card', { ...ASKS['choose card, terms accepted'] }, 'card-choice', { new_card: true }],
];
for (const [name, read, route, payload] of writes) {
  test(`seal: ${name}: goes on only beside the address this page had drawn, as it is now`, async () => {
    const post = (w, over) => call(w.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/${route}`, payload, ...over });
    const now = { ...RAW, line1: '7731 Zqline Two' };
    for (const [what, over, stored] of [['none drawn', { shown: null }, RAW], ['another', { shown: sealOf(now) }, RAW], ['changed since', {}, now],
      ['another purchase\'s', { shown: sealOf(RAW, 'ap_00000000000000000000ffff') }, RAW], ['another key', { shown: sealOf(RAW, AP, 'x'.repeat(40)) }, RAW],
      ['upper case', { shown: sealOf(RAW).toUpperCase() }, RAW], ['part of it', { shown: sealOf(RAW).slice(0, 63) }, RAW], ['two of them', { shown: `${sealOf(RAW)}, ${sealOf(RAW)}` }, RAW],
      ['the values themselves', { shown: 'Zqfirst' }, RAW], ['a space added to a value', {}, { ...RAW, city: 'Zqcity ' }], ['an optional value gone', {}, without(RAW, 'line2')]]) {
      const w = world({ read: { ...read, ship_to: stored } });
      const r = await post(w, over);
      assert.deepEqual([r.status, r.body], [409, { error: 'address_changed' }], what);
      assert.deepEqual(w.sent, [], what);
      assert.equal(/Zq|ship_to/.test(r.text + w.logged.join('\n')), false, what);
      assert.equal(w.logged.join('\n').includes(sealOf(RAW).slice(0, 12)), false, 'nor is a seal logged');
    }
    const w = world({ read: { ...read, ship_to: RAW } });
    assert.equal((await post(w, {})).status, 200);
    assert.equal(w.sent.length, 1);
    // The flag off: nobody asks for it.
    const off = world({ read: { ...read, ship_to: RAW }, env: ENV_OFF });
    assert.equal((await post(off, { shown: null })).status, 200);
    assert.equal(off.sent.length, 1);
  });
}

test('seal: the terms of another step, and a purchase of the Reap rail, need none', async () => {
  const card = world({ read: body('needs_payment_method', { ship_to: RAW, next_action: { kind: 'card_binding', expires_at: APPROVE.expires_at, consent_required: true }, consent: { ...OFFERED, step: 'card_binding' } }) });
  const c = await call(card.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: { ...TERMS, step: 'card_binding' }, shown: null });
  assert.deepEqual([c.status, card.sent.length], [200, 1], c.text);
});

test('seal: it is the read of the write itself that is judged, never a kept answer and never a read under way', async () => {
  for (const [route, payload, ask] of [['consent', TERMS, 'choose card, terms first'], ['card-choice', { handle: H1 }, 'choose card, terms accepted']]) {
    let stored = RAW;
    let calls = 0;
    let gate = null;
    const sent = [];
    const reader = {
      async read() { calls += 1; const ship_to = stored; const held = gate; gate = null; if (held) await held; return { kind: 'accepted', purchase: { ...ASKS[ask], ship_to } }; },
      async submitCardChoice() { sent.push(1); return { kind: 'stale' }; },
    };
    const router = createAgenpasRouter({ reader, consentWriter: { async record() { sent.push(1); return { kind: 'recorded' }; } }, env: ENV, now: () => NOW, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
    let release;
    gate = new Promise((ok) => { release = ok; });
    const slow = call(router, { path: `/agenpas/api/p/${AP}` }); // a poll under way, with the old address
    await new Promise((ok) => setTimeout(ok, 80));
    stored = { ...RAW, city: 'Zqother' };
    // Judged while that poll is still under way: one that waited for it would wait for ever.
    let late;
    const r = await Promise.race([call(router, { method: 'POST', path: `/agenpas/api/p/${AP}/${route}`, payload }), new Promise((done) => { late = setTimeout(() => done(null), 3000); })]);
    clearTimeout(late);
    release();
    assert.ok(r, `${route}: waits for a read under way`);
    assert.deepEqual([r.status, r.body.error, sent.length, calls], [409, 'address_changed', 0, 2], route);
    assert.equal((await slow).status, 200);
  }
});

test('the flag off: the consent is judged by the answer kept for a second', async () => {
  for (const [env, reads] of [[ENV_OFF, 1], [ENV, 2]]) {
    let calls = 0;
    const reader = { async read() { calls += 1; return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
    const router = createAgenpasRouter({ reader, consentWriter: { async record() { return { kind: 'recorded' }; } }, env, now: () => NOW, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
    assert.equal((await call(router, { path: `/agenpas/api/p/${AP}` })).status, 200);
    const r = await call(router, { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: TERMS });
    assert.deepEqual([r.status, calls], [200, reads], r.text);
  }
});

test('seal: the link secret changed between the read and the write: refused once, drawn with the new seal, and then taken', async () => {
  let at = 0;
  const env = { ...ENV };
  const sent = [];
  const reader = { async read() { return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
  const router = createAgenpasRouter({ reader, consentWriter: { async record() { sent.push(1); return { kind: 'recorded' }; } }, env, now: () => NOW + at, dropLater: () => {}, busyWait: async (ms) => { at += ms; }, limits: { ip: { capacity: 1000 } } });
  const before = (await call(router, { path: `/agenpas/api/p/${AP}` })).body.ship_to_seal;
  const NEXT = 'ship-to-test-secret-0123456789abcdef-0002';
  env.AGENPAS_LINK_SECRET = NEXT;
  const link = mintLinkToken({ purchaseId: AP, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture', aud: AUD, secret: NEXT, now: NOW });
  const post = (shown) => call(router, { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: TERMS, shown, link });
  const refused = await post(before);
  assert.deepEqual([refused.status, refused.body.error, sent.length], [409, 'address_changed', 0]);
  // The poll after it comes at once and is kept for the rest of the second, as any poll is.
  const drawn = await call(router, { path: `/agenpas/api/p/${AP}`, link });
  assert.deepEqual([drawn.status, drawn.body.ship_to_seal !== before, drawn.body.ship_to_seal], [200, true, sealOf(RAW, AP, NEXT)]);
  assert.deepEqual([(await post(drawn.body.ship_to_seal)).status, sent.length], [200, 1]);
});

test('seal: never a link\'s signature: its key is not the link secret, and a link\'s own parts are no seal', async () => {
  const parts = token().split('.');
  const hex = Buffer.from(parts[2], 'base64url').toString('hex');
  const plain = crypto.createHmac('sha256', SECRET).update(JSON.stringify([AP, Object.values(RAW)])).digest('hex');
  for (const shown of [hex, parts[2], parts[1], plain]) {
    const w = world({ read: { ...ASKS['choose card, terms first'], ship_to: RAW } });
    const r = await call(w.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/consent`, payload: TERMS, shown });
    assert.deepEqual([r.status, r.body.error, w.sent.length], [409, 'address_changed', 0]);
  }
  assert.notEqual(sealOf(RAW), plain);
});

test('seal: one per purchase and per address, keyed, and nothing of the address in it', async () => {
  const seals = new Set();
  for (const ship_to of [RAW, { ...RAW, city: 'Zqb' }, { ...RAW, city: `Zq\u202ea` }, { ...RAW, city: `Zq\u200ba` }, { ...RAW, line2: 'ZQ', region: 'Zqline Two' }, { ...RAW, first_name: 'Zqfirst Zqlast', last_name: 'x' }, { ...RAW, first_name: 'Zqfirst', last_name: 'Zqlast x' }, { ...RAW, line1: '7731', line2: 'Zqline One' }, { ...RAW, country: 'CA' }, without(RAW, 'line2'), without(RAW, 'region')]) {
    const r = await call(world({ read: { ...ASKS['the hosted approval'], ship_to } }).router(), { path: `/agenpas/api/p/${AP}` });
    assert.match(r.body.ship_to_seal, /^[0-9a-f]{64}$/);
    assert.equal(r.body.ship_to_seal, sealOf(ship_to));
    seals.add(r.body.ship_to_seal);
  }
  assert.equal(seals.size, 11, 'two that are drawn alike are still two');
  const other = await call(world({ read: { ...ASKS['the hosted approval'], ship_to: RAW }, env: { ...ENV, AGENPAS_LINK_SECRET: SECRET } }).router(), { path: `/agenpas/api/p/${AP}` });
  assert.equal(other.body.ship_to_seal, sealOf(RAW));
  for (const read of [ASKS['the hosted approval'], body('placing', { ship_to: RAW }), body('locking', { ship_to: RAW })]) {
    const r = await call(world({ read }).router(), { path: `/agenpas/api/p/${AP}` });
    assert.equal('ship_to_seal' in r.body, false, 'no address shown, no seal');
  }
});

test('a page that draws no address never gets the approval page from a write\'s answer either: the card again, and the address form', async () => {
  const landed = { ...ASKS['the hosted approval'], ship_to: RAW };
  // The card was confirmed; the same card posted again by a page without the header: the answer is at the approval.
  const again = world({ read: body('locking', { card_choice: { ...CHOICE, confirmed: true, expires_at: null }, consent: ACCEPTED }), answer: landed });
  const card = await call(again.router(), { method: 'POST', path: `/agenpas/api/p/${AP}/card-choice`, payload: { handle: H1 }, shows: null, shown: null });
  assert.deepEqual([card.status, card.body.screen, card.body.action, 'ship_to' in card.body], [200, 'address_unavailable', null, false], card.text);
  assert.equal(card.text.includes('pay.partner.example'), false);
  // The address form's own answer.
  const form = body('routing', { next_action: { kind: 'shipping_address', fields_missing: ['email', 'firstName', 'lastName', 'addressLine1', 'city', 'country'], expires_at: '2026-11-26T12:30:00Z' } });
  const value = { email: 'zq@example.test', firstName: 'Zqfirst', lastName: 'Zqlast', addressLine1: '7731 Zqline', city: 'Zqcity', region: 'CA', postalCode: '94105', country: 'US' };
  for (const [shows, want] of [[null, 'address_unavailable'], ['ship-to', 'approve']]) {
    const reader = { async read() { return { kind: 'accepted', purchase: form }; }, async submitShippingAddress() { return { kind: 'accepted', purchase: landed }; } };
    const router = createAgenpasRouter({ reader, env: { ...ENV, AGENPAS_COLLECT_SHIPPING: '1' }, now: () => NOW, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
    const r = await call(router, { method: 'POST', path: `/agenpas/api/p/${AP}/shipping-address`, payload: value, shows });
    assert.deepEqual([r.status, r.body.screen], [200, want], r.text);
    assert.equal(r.text.includes('pay.partner.example'), want === 'approve');
  }
});

test('the address: a link signed for another buyer never gets it from a read under way for this one', async () => {
  for (const env of [ENV, ENV_OFF]) {
    const seen = [];
    let release;
    const gate = new Promise((ok) => { release = ok; });
    const reader = { async read(claims) { seen.push(claims.userRef); await gate; return claims.userRef === 'usr_fixtureFixtureFixture' ? { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } } : { kind: 'not_found' }; } };
    const router = createAgenpasRouter({ reader, env, now: () => NOW, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
    const mine = call(router, { path: `/agenpas/api/p/${AP}` });
    await new Promise((ok) => setTimeout(ok, 80));
    const other = call(router, { path: `/agenpas/api/p/${AP}`, userRef: 'usr_anotherAnotherAnother' });
    await new Promise((ok) => setTimeout(ok, 80));
    release();
    assert.equal((await mine).status, 200);
    const r = await other;
    if (env === ENV) {
      assert.deepEqual([r.status, seen.length], [404, 2]);
      assert.equal(/Zq/.test(r.text), false);
    } else assert.deepEqual([r.status, seen.length], [200, 1], 'the flag off: one read, as it was');
  }
});

test('bound: a page that draws no address, the image, and a purchase whose address is null do not spend it', async () => {
  const w = polled({ patient: false });
  const older = () => call(w.router, { path: `/agenpas/api/p/${AP}`, shows: null });
  const image = () => call(w.router, { path: `/agenpas/api/p/${AP}/image` });
  for (const ask of [older, image]) {
    w.clock += 10000;
    w.map.clear();
    for (let i = 0; i < 3; i += 1) assert.notEqual((await ask()).status, 429);
    assert.equal((await w.get()).status, 200, 'the buyer\'s page is answered at once');
    w.clock += 500;
    for (let i = 0; i < 2; i += 1) assert.notEqual((await ask()).status, 429, 'and meets no bound of its own');
    assert.equal((await w.get()).status, 429);
    w.clock += 500;
    assert.equal((await w.get()).status, 200);
  }
  const none = polled({ read: body('placing', { ship_to: null }) });
  for (let i = 0; i < 5; i += 1) assert.equal((await none.get()).status, 200);
  assert.equal(none.reads, 1);
  assert.equal(/ship_to/.test(await cached(none.map)), false);
});

test('cache: what is kept counts its second from the answer, not from the question', async () => {
  let clock = NOW;
  let calls = 0;
  const reader = { async read() { calls += 1; clock += 900; return { kind: 'accepted', purchase: body('needs_payment_method') }; } };
  const router = createAgenpasRouter({ reader, env: ENV, now: () => clock, dropLater: () => {}, limits: { ip: { capacity: 1000 } } });
  const get = () => call(router, { path: `/agenpas/api/p/${AP}` });
  await get();
  clock += 900;
  await get();
  assert.equal(calls, 1);
  clock += 100;
  await get();
  assert.equal(calls, 2);
});

test('cache: in production it empties itself a second after the answer, with nobody asking again, and keeps no process alive', async () => {
  const map = new Map();
  const reader = { async read() { return { kind: 'accepted', purchase: { ...ASKS['choose card, terms first'], ship_to: RAW } }; } };
  const timers = [];
  const real = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => { const t = real(fn, ms, ...rest); if (ms === 1000) timers.push(t); return t; };
  let router;
  try {
    router = createAgenpasRouter({ reader, env: ENV, now: () => NOW, readCache: map, limits: { ip: { capacity: 1000 } } }); // no dropLater: the real one
    assert.equal((await call(router, { path: `/agenpas/api/p/${AP}` })).status, 200);
  } finally {
    global.setTimeout = real;
  }
  assert.equal(map.size, 1);
  assert.deepEqual([timers.length, timers[0].hasRef()], [1, false]);
  await new Promise((ok) => setTimeout(ok, 700));
  assert.equal(map.size, 1);
  await new Promise((ok) => setTimeout(ok, 500));
  assert.equal(map.size, 0);
});

test('the page sends the header on every read and write it makes', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'agenpas', 'assets', 'app.js'), 'utf8');
  const json = src.match(/Accept: 'application\/json'/g).length;
  assert.equal(json, 4, 'the read, the address write, writeHeaders (the consent, the card, the Shop sign-in and Pay), and the Shop review');
  // The Shop Pay review read is the one without it: it is not the purchase read and draws no projected address.
  assert.equal(src.match(/'X-Agenpas-Shows': 'ship-to'/g).length, json - 1);
  assert.equal(src.match(/headers: \{ Accept: 'application\/json', 'X-Agenpas-Link': token \},/g).length, 1);
  assert.equal(src.match(/headers: writeHeaders\(shown\),/g).length, 2);
});
