'use strict';

// The chat card's step (src/agenpas/cards.js): the picture a posted link shows names the screen the buyer opens on.

const test = require('node:test');
const assert = require('node:assert/strict');

const cards = require('../src/agenpas/cards');
const view = require('../src/agenpas/view');
const config = require('../src/agenpas/config');
const { SCENARIOS, fixturePurchase } = require('../src/agenpas/devFixtures');

// Every switch that changes which screen the page draws, on: the card must follow each of them.
const ENV_ALL = Object.freeze({
  AGENPAS_ENABLED: '1',
  AGENPAS_HOSTED_HOSTS: 'hosted.example',
  AGENPAS_CONSENT_ENABLED: '1',
  AGENPAS_COLLECT_SHIPPING: '1',
  AGENPAS_CARD_PICKER_ENABLED: '1',
  AGENPAS_SHOP_PAY_ENABLED: '1',
});

test('each card names one of the page\'s own headlines, and its picture is a distinct file', () => {
  assert.deepEqual(Object.keys(cards.CARDS).sort(), ['add-card', 'address', 'approve', 'bank', 'done', 'pay', 'review']);
  assert.equal(new Set(cards.CARD_FILES).size, cards.CARD_FILES.length);
  for (const [step, card] of Object.entries(cards.CARDS)) {
    assert.match(card.file, new RegExp(`^agenpaz-card-${step}-white-1200x630\\.png$`));
    assert.equal(cards.cardFor(step).headline, card.headline);
  }
  assert.equal(cards.DEFAULT_STEP, 'review');
  for (const unknown of [undefined, null, '', 'Approve', 'unknown', '__proto__', 'constructor', 'hasOwnProperty', 7, {}]) {
    assert.deepEqual(cards.cardFor(unknown), { step: 'review', ...cards.CARDS.review }, String(unknown));
    assert.equal(cards.isCardStep(unknown), false);
  }
});

test('only a screen that asks the buyer to act gets its own card; every other screen gets the general one', () => {
  assert.deepEqual({ ...cards.SCREEN_CARDS }, {
    approve: 'approve', choose_card: 'approve', add_card: 'add-card', shipping_address: 'address',
    authenticate: 'bank', shop_sign_in: 'pay', shop_pay_review: 'pay', done: 'done',
  });
  for (const screen of ['preparing', 'confirming_total', 'placing', 'parked', 'unavailable', 'address_unavailable',
    'details_needed', 'shipping_address_elsewhere', 'failed', 'refused', 'expired', 'outcome_unknown', 'unknown',
    undefined, null, '__proto__', 'toString']) {
    assert.equal(cards.cardStepForScreen(screen), 'review', String(screen));
  }
});

test('the card a link gets is the screen the page draws for the same purchase, across every dev scenario', () => {
  const seen = new Set();
  const nowS = Math.floor(Date.now() / 1000);
  for (const [name, { id }] of Object.entries(SCENARIOS)) {
    for (const elapsed of [0, 2, 4, 10, 20, 26, 31, 45, 52, 57, 70, 120, 400]) {
      const claims = { purchaseId: id, iat: nowS - elapsed, exp: nowS - elapsed + 1800 };
      const body = fixturePurchase(claims, { now: Date.now() });
      assert.ok(body, name);
      const screen = view.projectPurchaseView(body, { purchaseId: id, ...config.viewFlags(ENV_ALL) }).screen;
      const step = cards.cardStepForPurchase(body, { purchaseId: id, env: ENV_ALL });
      assert.equal(step, cards.cardStepForScreen(screen), `${name} at ${elapsed}s: ${screen}`);
      seen.add(step);
    }
  }
  // The scenarios reach the approval, the card, the address, Shop Pay, the order and the general card.
  for (const step of ['approve', 'add-card', 'address', 'pay', 'done', 'review']) assert.ok(seen.has(step), step);
});

test('with a switch off, the card follows the page: no address form, no address card', () => {
  const nowS = Math.floor(Date.now() / 1000);
  const { id } = SCENARIOS.needs_address;
  const steps = (env) => [0, 4, 10, 20, 31, 45].map((elapsed) => cards.cardStepForPurchase(
    fixturePurchase({ purchaseId: id, iat: nowS - elapsed, exp: nowS - elapsed + 1800 }), { purchaseId: id, env }));
  assert.ok(steps(ENV_ALL).includes('address'));
  const off = { ...ENV_ALL };
  delete off.AGENPAS_COLLECT_SHIPPING;
  // Off, the page tells the buyer to give the address in the chat ("shipping_address_elsewhere"): the general card.
  assert.ok(!steps(off).includes('address'));
});

test('an approval that is too late to start gets the general card, as the page then has nothing to approve', () => {
  const purchaseId = 'ap_000000000000000000000001';
  const body = { purchase_id: purchaseId, rail: 'a2a', state: 'awaiting_buyer_authorization', totals: {}, detail: { id: purchaseId } };
  const step = (detail) => cards.cardStepForPurchase({ ...body, detail: { ...body.detail, ...detail } }, { purchaseId, env: ENV_ALL });
  assert.deepEqual([step({}), step({ approval_link_closed: { ends_at: '2026-11-17T12:15:00Z' } })], ['approve', 'review']);
});

test('a body the page cannot project gets the general card, never an error', (t) => {
  for (const body of [null, undefined, 'text', 42, {}, { state: 'awaiting_buyer_authorization' }]) {
    assert.ok(cards.isCardStep(cards.cardStepForPurchase(body, { purchaseId: 'ap_000000000000000000000001', env: ENV_ALL })));
  }
  t.mock.method(view, 'projectPurchaseView', () => { throw new Error('projector failed'); });
  assert.equal(cards.cardStepForPurchase({ state: 'completed' }, { purchaseId: 'ap_000000000000000000000001', env: ENV_ALL }), 'review');
});
