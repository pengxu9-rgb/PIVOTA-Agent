'use strict';
// src/basket/token.js: one basket per token, the selection token's agent and buyer-ref rules, and no token of one
// page verifying on the other.
const assert = require('node:assert/strict');
const test = require('node:test');
const basket = require('../src/basket/token');
const selection = require('../src/selection/token');

const SECRET = 'selection-link-secret-for-tests-0123456789';
const AUD = 'https://buyer.example';
const BSK = 'bsk_' + 'a'.repeat(24);
const NOW = 1_800_000_000_000;
const mint = (over = {}) => basket.mintBasketToken({
  kind: 'l', basketId: BSK, agentId: 'partner_a', userRef: 'usr_fixtureBuyerRef01', aud: AUD, secret: SECRET, now: NOW, ...over,
});
const verify = (token, over = {}) => basket.verifyBasketToken(token, { kind: 'l', basketId: BSK, aud: AUD, secret: SECRET, now: NOW, ...over });

test('a launch token lasts at most 24 h and never past the basket', () => {
  const t = verify(mint());
  assert.equal(t.ok, true);
  assert.equal(t.claims.exp - t.claims.iat, 24 * 3600);
  const short = verify(mint({ notAfter: NOW / 1000 + 600 }));
  assert.equal(short.claims.exp, NOW / 1000 + 600);
  assert.equal(verify(mint(), { now: NOW + 24 * 3600 * 1000 }).reason, 'expired');
});

test('the wrong basket, audience, secret or a tampered payload is refused by name', () => {
  const token = mint();
  assert.equal(verify(token, { basketId: 'bsk_' + 'b'.repeat(24) }).reason, 'wrong_basket');
  assert.equal(verify(token, { aud: 'https://other.example' }).reason, 'wrong_audience');
  assert.equal(verify(token, { secret: SECRET + 'x' }).reason, 'bad_signature');
  const [v, p, s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), b: 'bsk_' + 'b'.repeat(24) })).toString('base64url');
  assert.equal(verify(`${v}.${forged}.${s}`, { basketId: 'bsk_' + 'b'.repeat(24) }).reason, 'bad_signature');
});

test('the agent rule is the selection token\'s own; ids of the other page are refused', () => {
  assert.throws(() => mint({ agentId: '_partner' }), /bad agent/);
  assert.equal(selection.AGENT_RE.test('_partner'), false);
  assert.throws(() => mint({ basketId: 'sel_' + 'a'.repeat(24) }), /bad id/);
  assert.throws(() => mint({ userRef: 'buyer@example.com' }), /bad user ref/);
  const sel = selection.mintSelectionToken({
    kind: 'l', selectionId: 'sel_' + 'a'.repeat(24), agentId: 'partner_a', userRef: 'usr_fixtureBuyerRef01', aud: AUD, secret: SECRET, now: NOW,
  });
  assert.equal(verify(sel).ok, false, 'a selection token is not a basket token');
});
