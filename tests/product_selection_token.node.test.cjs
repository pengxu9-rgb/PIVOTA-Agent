'use strict';

// src/selection/token.js: the picker's launch and session tokens (Chance fix plan step 5a).

const test = require('node:test');
const assert = require('node:assert/strict');
const { KIND, REASON, mintSelectionToken, verifySelectionToken } = require('../src/selection/token');
const { mintLinkToken, verifyLinkToken } = require('../src/agenpas/linkToken');

const SECRET = 's'.repeat(40);
const AUD = 'https://buyer.example';
const SEL = 'sel_' + 'a'.repeat(24);
const T0 = 1_800_000_000_000;
const base = { selectionId: SEL, agentId: 'agent_chance', userRef: 'usr_fixtureFixture01', aud: AUD, secret: SECRET };

function verify(token, over = {}) {
  return verifySelectionToken(token, { kind: KIND.launch, selectionId: SEL, aud: AUD, secret: SECRET, now: T0, ...over });
}

test('a launch token verifies for its selection, kind and audience only', () => {
  const token = mintSelectionToken({ ...base, kind: KIND.launch, now: T0 });
  const ok = verify(token);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.claims, { selectionId: SEL, agentId: 'agent_chance', userRef: 'usr_fixtureFixture01', iat: T0 / 1000, exp: T0 / 1000 + 86400 });
  assert.equal(verify(token, { kind: KIND.session }).reason, REASON.wrongKind);
  assert.equal(verify(token, { selectionId: 'sel_' + 'b'.repeat(24) }).reason, REASON.wrongSelection);
  assert.equal(verify(token, { aud: 'https://other.example' }).reason, REASON.wrongAudience);
  assert.equal(verify(token, { secret: 't'.repeat(40) }).reason, REASON.badSignature);
  assert.equal(verify(token, { now: T0 + 86400 * 1000 }).reason, REASON.expired);
});

test('a token never outlives the selection, and a session lasts at most 30 minutes', () => {
  const notAfter = T0 / 1000 + 600;
  const launch = mintSelectionToken({ ...base, kind: KIND.launch, notAfter, now: T0 });
  assert.equal(verify(launch).claims.exp, notAfter);
  const session = mintSelectionToken({ ...base, kind: KIND.session, ttlSeconds: 86400, now: T0 });
  assert.equal(verify(session, { kind: KIND.session }).claims.exp, T0 / 1000 + 1800);
  assert.throws(() => mintSelectionToken({ ...base, kind: KIND.launch, notAfter: T0 / 1000, now: T0 }));
});

test('a re-spelled signature, a tampered payload and garbage are refused', () => {
  const token = mintSelectionToken({ ...base, kind: KIND.launch, now: T0 });
  const [v, p, s] = token.split('.');
  const last = s.slice(-1);
  const respelled = `${v}.${p}.${s.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`;
  assert.equal(verify(respelled).ok, false);
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, a: 'agent_other' })).toString('base64url');
  assert.equal(verify(`${v}.${forged}.${s}`).reason, REASON.badSignature);
  for (const bad of ['', 'v1..', 'v2.a.b', 'x'.repeat(3000), null]) assert.equal(verify(bad).ok, false);
});

test('neither page accepts the other page\'s token, even under one secret', () => {
  const selection = mintSelectionToken({ ...base, kind: KIND.launch, now: T0 });
  assert.equal(verifyLinkToken(selection, { purchaseId: 'ap_' + '1'.repeat(24), aud: AUD, secret: SECRET, now: T0 }).ok, false);
  const agenpas = mintLinkToken({ purchaseId: 'ap_' + '1'.repeat(24), agentId: 'agent_chance', userRef: 'usr_fixtureFixture01', aud: AUD, secret: SECRET, now: T0 });
  assert.equal(verify(agenpas).ok, false);
});

test('only a gateway user ref is minted', () => {
  assert.throws(() => mintSelectionToken({ ...base, kind: KIND.launch, userRef: 'buyer@example.test', now: T0 }));
});
