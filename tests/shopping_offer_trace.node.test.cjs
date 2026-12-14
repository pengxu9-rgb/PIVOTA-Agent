'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { createPurchaseOfferTrace, mountShoppingOfferTrace, PATH } = require('../src/services/shoppingOfferTrace');
const { INVOKE_AUTH_CONTEXT } = require('../src/guardrails/syntheticContext');

const uiSecret = 'u'.repeat(48);
const internal = 'i'.repeat(48);
const baseUrl = 'https://backend.example';
const session = { agent_id: 'test-agent', user_ref: 'verified-buyer', acp_session_id: 'session' };
const flags = {
  PIVOTA_ENV: 'production',
  SHOPPING_AGENT_OFFER_TRACE_ENABLED: '1', SHOPPING_AGENT_OFFER_TRACE_SECRET: uiSecret,
  OFFER_TRACE_INTERNAL_SECRET: internal,
  AGENT_PURCHASE_OFFER_TRACE_ENABLED: '1', AGENT_PURCHASE_OFFER_TRACE_HMAC_KEY: 'k'.repeat(48),
};
const observation = {
  entry_mode: 'recommendation', request_id: randomUUID(), action_id: randomUUID(),
  event: 'requested', market: 'US', provider: 'pivota', is_test: true,
};
const selected = {
  ...observation, event: 'selected', action_id: randomUUID(), prior_action_id: randomUUID(),
  product_ref: 'a'.repeat(64), offer_ref: 'b'.repeat(64), merchant_ref: 'c'.repeat(64), variant_ref: 'd'.repeat(64),
  actor_alias: 'e'.repeat(64), quantity: 1, price_minor: 3800, currency: 'USD',
};

function ui({ env, answer = async () => new Response('ignored', { status: 202 }), ...settings } = {}) {
  const calls = [];
  const app = express();
  mountShoppingOfferTrace(app, {
    env: { ...flags, ...env }, baseUrl, blockedHost: req => req.hostname === 'public.example',
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init, body: JSON.parse(init.body) });
      return answer(init);
    }, ...settings,
  });
  app.use(express.json({ limit: '10mb' }));
  const post = (event = observation, path = PATH) => request(app).post(path)
    .set('Authorization', 'Bearer ' + uiSecret).send(event);
  return { calls, post };
}

test('off and sandbox are dark. Authenticate before parsing. Do not accept browser traffic or caller-selected destinations', async () => {
  for (const env of [{ SHOPPING_AGENT_OFFER_TRACE_ENABLED: '' }, { SHOPPING_AGENT_OFFER_TRACE_ENABLED: 'true' }, { PIVOTA_ENV: 'sandbox' }]) {
    const fixture = ui({ env });
    await fixture.post().expect(404).expect('Cache-Control', /no-store/);
    assert.equal(fixture.calls.length, 0);
  }
  const { post, calls } = ui();
  await post().set('Host', 'public.example').expect(404);
  await post().set('Origin', 'https://agent.pivota.cc').expect(401);
  await post().set('Authorization', 'Bearer ' + internal).expect(401);
  await post({ blob: 'x'.repeat(3000) }).unset('Authorization').expect(401);
  await post({ blob: 'x'.repeat(3000) }, PATH.toUpperCase() + '/').expect(413);
  await post(observation, PATH + '?x=1').expect(400);
  await post('{bad').set('Content-Type', 'application/json').expect(400);
  assert.equal(calls.length, 0);
  for (const settings of [
    { env: { OFFER_TRACE_INTERNAL_SECRET: 'short' } }, { env: { OFFER_TRACE_INTERNAL_SECRET: uiSecret } },
    { baseUrl: 'http://backend.example' }, { baseUrl: 'https://backend.example/other' },
  ]) {
    const fixture = ui(settings);
    await fixture.post().expect(503);
    assert.equal(fixture.calls.length, 0);
  }
});

test('forwards only versioned UI observations, never buyer credentials, upstream output or private page data', async () => {
  const { post, calls } = ui();
  const { prior_action_id, ...offer } = selected;
  const samples = [
    observation, { ...observation, entry_mode: 'external_link', provider: 'external_link' }, selected,
    { ...offer, event: 'checkout_started', action_id: randomUUID(), choice_action_id: selected.action_id },
    ...['delivered', 'rendered', 'outbound'].map(event => ({
      ...observation, provider: 'shopify_global', event, action_id: randomUUID(), product_ref: 'a'.repeat(64), rank: 1,
    })),
  ];
  for (const event of samples) {
    const res = await post(event).set('X-API-Key', 'caller').set('Cookie', 'private').expect(202);
    assert.equal(res.text, '');
    const call = calls.at(-1);
    assert.equal(call.url, baseUrl + '/internal/commerce/offer-trace');
    assert.equal(call.redirect, 'error');
    assert.deepEqual(call.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer ' + internal });
    assert.deepEqual(call.body, event);
  }
});

test('rejects unauthorized outcome assertions, raw identifiers and invalid or cross-channel records', async () => {
  const { post, calls } = ui();
  for (const override of [
    { event: 'paid' }, { paid: true }, { event: 'clicked' }, { merchant_ref: 'store.example' },
    { product_ref: 'https://private.example' }, { query: 'private' }, { user_ref: 'private' },
    { actor_alias: 'alice' }, { action_id: ['id'] }, { request_id: 'incorrect' }, { price_minor: -1 },
    { quantity: 0 }, { rank: 10001 }, { currency: null }, { price_minor: 500.2 }, { currency: undefined },
    { market: 'CA' }, { is_test: false }, { is_test: undefined }, { prior_action_id: selected.action_id },
    { provider: 'shopify_global' }, { provider: 'external_link' }, { merchant_ref: undefined },
    { event: 'rendered', provider: 'shopify_global', prior_action_id: undefined, rank: 1 },
  ]) await post({ ...selected, ...override }).expect(400);
  await post([observation]).expect(400);
  assert.equal(calls.length, 0);
});

test('bounded backend failures never echo data or retry, even if the transport ignores the signal', async () => {
  for (const answer of [() => { throw Error('private'); }, () => new Promise(() => {}), () => new Response('private')]) {
    const { post, calls } = ui({ answer, budgetMs: 15 });
    const res = await post().expect(503);
    assert.equal(res.text, '');
    assert.equal(calls.length, 1);
  }
});

const auth = { 'X-API-Key': 'key', 'X-Agent-User-JWT': 'jwt', 'X-Buyer-Ref': 'never', 'Cookie': 'never' };
const args = { idempotency_key: 'internal-attempt-key', shipping_address: { country: 'us', name: 'buyer-name' } };
function partner({ env, authHeaders = () => auth, result = () => ({ status: 202 }) } = {}) {
  const calls = [], creates = [], logs = [];
  const trace = createPurchaseOfferTrace({
    env: { ...flags, ...env }, baseUrl, authHeaders, budgetMs: 15,
    logger: { warn: fields => logs.push(fields) },
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init, body: JSON.parse(init.body) });
      return result();
    },
  });
  const client = {
    hasCallerCredentials: () => true,
    startPurchase: (...args) => { creates.push(args); return { kind: 'accepted' }; },
  };
  return { calls, creates, trace, client, logs };
}

test('disabled, sandbox, eval, incomplete identity, missing key or absent purchase credentials leave create untouched', async () => {
  for (const env of [
    { AGENT_PURCHASE_OFFER_TRACE_ENABLED: undefined }, { AGENT_PURCHASE_OFFER_TRACE_ENABLED: 'on' },
    { AGENT_PURCHASE_OFFER_TRACE_HMAC_KEY: '' }, { AGENT_PURCHASE_OFFER_TRACE_HMAC_KEY: internal }, { PIVOTA_ENV: 'sandbox' },
  ]) {
    const { trace, client, calls } = partner({ env });
    assert.equal(await trace(client, args, session), client);
    assert.equal(calls.length, 0);
  }
  const { trace, client, calls } = partner();
  for (const k of Object.keys(session)) assert.equal(await trace(client, args, { ...session, [k]: undefined }), client);
  assert.equal(await INVOKE_AUTH_CONTEXT.run({ synthetic: true }, () => trace(client, args, session)), client);
  assert.equal(calls.length, 0);
  for (const authHeaders of [() => ({}), () => ({ 'X-API-Key': 'ak' }), () => { throw Error('sensitive'); }]) {
    const fixture = partner({ authHeaders });
    assert.equal(await fixture.trace(client, args, session), client);
    assert.equal(fixture.calls.length, 0);
  }
});

test('same buyer and purchase key survive refresh. New buyer, agent or action produce unrelated IDs. Trace and link payload never mix', async () => {
  const { trace, client, calls, creates } = partner();
  const cases = [
    [args, session], [args, { ...session, acp_session_id: 'refresh' }],
    [args, { ...session, agent_id: 'another-agent' }], [args, { ...session, user_ref: 'another-buyer' }],
    [{ ...args, idempotency_key: 'new-action' }, session],
    [{ idempotency_key: 'external', product_url: 'https://merchant.example/products/x', collect_shipping: true }, session],
  ];
  for (const [input, ctx] of cases) await trace(client, input, ctx);
  const first = calls[0];
  assert.deepEqual(first.body, calls[1].body);
  assert.equal(new Set(calls.map(c => c.body.request_id)).size, 5);
  assert.equal(new Set(calls.map(c => c.body.action_id)).size, 5);
  assert.notEqual(first.body.request_id, first.body.action_id);
  assert.equal(first.url, baseUrl + '/agent/v2/commerce/offer-intents');
  assert.deepEqual(first.headers, { 'Content-Type': 'application/json', 'X-API-Key': 'key', 'X-Agent-User-JWT': 'jwt' });
  assert.equal(first.body.entry_mode, 'recommendation');
  assert.equal(calls.at(-1).body.entry_mode, 'external_link');
  assert.equal(calls.at(-1).body.market, 'US');
  assert.equal(creates.length, 0);
  for (const { body } of calls) {
    assert.deepEqual(Object.keys(body).sort(), ['action_id', 'entry_mode', 'market', 'request_id']);
    for (const id of [body.action_id, body.request_id]) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test('metadata rides exactly one create even after a failed intent. Keep the idempotency key, door proof and payment policy', async () => {
  for (const result of [() => ({ status: 403 }), () => { throw Error('private'); }, () => new Promise(() => {})]) {
    const { trace, client, calls, creates, logs } = partner({ result });
    const wrapped = await trace(client, args, session);
    const options = { doorRead: { proof: 'fixture' } };
    const body = { idempotency_key: 'original', payment_preference: { rail: 'a2a' } };
    assert.deepEqual(await wrapped.startPurchase(body, options), { kind: 'accepted' });
    assert.deepEqual(creates, [[{ ...body, offer_trace: calls[0].body }, options]]);
    assert.equal(calls.length, 1);
    assert.deepEqual(logs, [{ event: 'purchase_offer_intent_unavailable' }]);
  }
});
