'use strict';

// The buyer's cancel (AGENPAS_BUYER_CANCEL_ENABLED; docs/agenpas.md, "Cancel"): the view's `can_cancel` and the ended wording
// (src/agenpas/view.js), the POST route and the host guard (src/agenpas/router.js), the backend writer
// (src/agenpas/purchaseReader.js) and the dev fixture. The page itself is in agenpas_page_app.node.test.cjs. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const supertest = require('supertest');

const { projectPurchaseView } = require('../src/agenpas/view');
const { createAgenpasRouter, createAgenpasHostGuard } = require('../src/agenpas/router');
const { createBackendPurchaseReader, INTERNAL_PURCHASES_PATH } = require('../src/agenpas/purchaseReader');
const { mintLinkToken } = require('../src/agenpas/linkToken');
const config = require('../src/agenpas/config');
const { SCENARIOS } = require('../src/agenpas/devFixtures');

const PUBLIC_HOST = 'agenpas.example';
const AUD = `https://${PUBLIC_HOST}`;
const SECRET = 'buyer-cancel-test-secret-0123456789abcdef-01';
const NOW = Date.parse('2026-12-23T12:00:00Z');
const PID = 'ap_0123456789abcdef01234567';
const CLAIMS = Object.freeze({ purchaseId: PID, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture', aud: AUD });
const ENV_ON = Object.freeze({
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: SECRET, AGENPAS_PUBLIC_BASE_URL: AUD, AGENPAS_BUYER_CANCEL_ENABLED: '1',
});
const ENV_OFF = Object.freeze({ ...ENV_ON, AGENPAS_BUYER_CANCEL_ENABLED: undefined });

const servers = [];
test.after(() => { for (const srv of servers) srv.close(); });
async function request(a, method, path, headers = {}, payload, host = PUBLIC_HOST) {
  const srv = http.createServer(a);
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  servers.push(srv);
  let r = supertest(srv)[method](path).set('Host', host);
  for (const [k, v] of Object.entries(headers)) if (v) r = r.set(k, v);
  return payload === undefined ? r : r.send(payload);
}

function body(state = 'locking', extra = {}) {
  return {
    purchase_id: 'pp_aaaaaaaaaaaaaaaaaaaaaaaa', rail: 'a2a', rail_purchase_id: PID, state,
    totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 2349 }, poll_after_seconds: 5,
    detail: { id: PID, merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', quantity: 1, ...(extra.detail || {}) },
    can_cancel: true,
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'detail')),
  };
}
const ENDED = body('expired', { can_cancel: undefined, detail: { last_error_code: 'buyer_cancelled' } });
const view = (b, over = {}) => projectPurchaseView(b, { purchaseId: PID, now: NOW, buyerCancel: true, ...over });

function fakeBackend(answer = { kind: 'accepted', purchase: ENDED }) {
  const calls = [];
  return {
    calls,
    async read(claims) { calls.push({ op: 'read', claims }); return { kind: 'accepted', purchase: body() }; },
    async cancelPurchase(claims) { calls.push({ op: 'cancel', claims }); if (answer instanceof Error) throw answer; return answer; },
  };
}
function app({ env = ENV_ON, reader = fakeBackend(), logger, limits, clock = () => NOW } = {}) {
  const a = express();
  a.use(createAgenpasRouter({ reader, env, now: clock, logger, limits: { ip: { capacity: 1000 }, ...(limits || {}) } }));
  a.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  return a;
}
const token = () => mintLinkToken({ ...CLAIMS, secret: SECRET, now: NOW });
const post = (a, { t = token(), origin = AUD, headers = {}, payload = '{}' } = {}) => request(a, 'post', `/agenpas/api/p/${PID}/cancel`,
  { 'X-Agenpas-Link': t, 'Content-Type': 'application/json', Origin: origin, ...headers }, payload);

// ---- the view --------------------------------------------------------------------------------------------------

test('view: can_cancel only for the backend\'s exact yes, before the order is being placed', () => {
  for (const state of ['routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization']) {
    assert.equal(view(body(state)).can_cancel, true, state);
  }
  for (const state of ['placing', 'completed', 'failed', 'refused', 'expired']) {
    assert.equal(Object.hasOwn(view(body(state)), 'can_cancel'), false, state);
  }
  for (const value of [undefined, null, false, 1, 'true', {}]) {
    assert.equal(Object.hasOwn(view(body('locking', { can_cancel: value })), 'can_cancel'), false, String(value));
  }
  // Only the top level is read, only the A2A rail has it, and never beside a purchase whose outcome is unsure.
  assert.equal(Object.hasOwn(view(body('locking', { can_cancel: undefined, detail: { can_cancel: true } })), 'can_cancel'), false);
  assert.equal(Object.hasOwn(projectPurchaseView({ ...body(), rail: 'reap', rail_purchase_id: 'rp_0123456789abcdef01234567' },
    { purchaseId: 'rp_0123456789abcdef01234567', now: NOW, buyerCancel: true }), 'can_cancel'), false);
  assert.equal(Object.hasOwn(view(body('awaiting_buyer_authorization', { detail: { last_error_code: 'money_result_seen' } })), 'can_cancel'), false);
  assert.equal(Object.hasOwn(view(body('locking', { reconciliation_required: true }), { reconciliationHold: true }), 'can_cancel'), false);
});

test('view: with the flag off the view has exactly its old members', () => {
  assert.deepEqual(view(body(), { buyerCancel: false }), view(body('locking', { can_cancel: undefined })));
  assert.equal(config.viewFlags(ENV_ON).buyerCancel, true);
  for (const value of [undefined, '', '0', 'false']) {
    assert.equal(Object.hasOwn(config.viewFlags({ ...ENV_ON, AGENPAS_BUYER_CANCEL_ENABLED: value }), 'buyerCancel'), false);
  }
  assert.equal(config.buyerCancel({ ...ENV_ON, AGENPAS_ENABLED: '0' }), false);
});

test('view: a purchase its buyer cancelled says so, whatever the flag', () => {
  for (const buyerCancel of [true, false]) {
    const v = view(ENDED, { buyerCancel });
    assert.equal(v.terminal, true);
    assert.deepEqual([v.outcome.kind, v.outcome.title, v.outcome.message, v.outcome.retry_hint, v.outcome.outcome_unknown], [
      'buyer_cancelled', 'You cancelled this purchase',
      "Nothing was ordered and you weren't charged. You can go back to the chat now.", false, false]);
  }
});

// ---- the route -------------------------------------------------------------------------------------------------

test('route: the cancel goes to the backend for the link\'s own agent and purchase, and the ended page comes back', async () => {
  const reader = fakeBackend();
  const res = await post(app({ reader }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.terminal, res.body.outcome.title], [true, 'You cancelled this purchase']);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(reader.calls.map((c) => c.op), ['cancel']);
  const { purchaseId, agentId, userRef } = reader.calls[0].claims;
  assert.deepEqual({ purchaseId, agentId, userRef }, { purchaseId: PID, agentId: CLAIMS.agentId, userRef: CLAIMS.userRef });
});

test('route: the backend\'s refusals and faults, each with its own answer', async () => {
  for (const [answer, status, error] of [
    [{ kind: 'busy' }, 409, 'purchase_busy'],
    [{ kind: 'closed', code: 'cancel_too_late' }, 409, 'cancel_too_late'],
    [{ kind: 'closed', code: 'cancel_unavailable' }, 409, 'cancel_too_late'],
    [{ kind: 'not_found' }, 404, 'not_found'],
    [{ kind: 'unavailable', code: 'timeout' }, 503, 'unavailable'],
    [new Error('boom'), 503, 'unavailable'],
    [undefined, 503, 'unavailable'],
  ]) {
    const res = await post(app({ reader: answer === undefined ? { read: async () => null } : fakeBackend(answer) }));
    assert.deepEqual([res.status, res.body.error], [status, error], JSON.stringify(answer));
    if (status === 503) assert.ok(Number(res.headers['retry-after']) > 0);
  }
});

test('route: nothing reaches the backend without the page\'s origin, JSON and a valid link for this purchase', async () => {
  const other = mintLinkToken({ ...CLAIMS, purchaseId: 'ap_ffffffffffffffffffffffff', secret: SECRET, now: NOW });
  const old = mintLinkToken({ ...CLAIMS, secret: SECRET, now: NOW - 3600 * 1000 });
  for (const [given, status] of [
    [{ origin: 'https://evil.example' }, 403], [{ origin: '' }, 403], [{ headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
    [{ headers: { 'Content-Type': 'text/plain' } }, 415], [{ t: 'nonsense' }, 404], [{ t: other }, 404], [{ t: old }, 410],
    [{ payload: JSON.stringify({ pad: 'x'.repeat(5000) }) }, 413], [{ payload: '{' }, 400],
  ]) {
    const reader = fakeBackend();
    assert.equal((await post(app({ reader }), given)).status, status, JSON.stringify(given).slice(0, 90));
    assert.equal(reader.calls.length, 0);
  }
  const reader = fakeBackend();
  assert.equal((await post(app({ reader }), { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
});

test('route: one press and its retries fit the link\'s bucket; more is a 429', async () => {
  const a = app();
  const t = token();
  const statuses = [];
  for (let i = 0; i < 16; i += 1) statuses.push((await post(a, { t })).status);
  assert.deepEqual(statuses, [...Array(15).fill(200), 429]);
});

test('route and host guard: with the flag off the path does not exist, and a GET never cancels', async () => {
  for (const [env, admitted] of [[ENV_ON, true], [ENV_OFF, false]]) {
    const guard = createAgenpasHostGuard({ env });
    const reader = fakeBackend();
    const a = express();
    a.use(guard.front);
    a.use(createAgenpasRouter({ reader, env, now: () => NOW, limits: { ip: { capacity: 1000 } } }));
    a.use(guard.back);
    const res = await post(a);
    assert.equal(res.status, admitted ? 200 : 404);
    if (!admitted) assert.equal(res.headers['x-agenpas-guard'], 'front');
    assert.equal(reader.calls.length, admitted ? 1 : 0);
    const got = await request(a, 'get', `/agenpas/api/p/${PID}/cancel`, { 'X-Agenpas-Link': token() });
    assert.equal(got.status, 404);
    assert.equal(reader.calls.length, admitted ? 1 : 0);
  }
  assert.equal((await post(app({ env: ENV_OFF }))).body.error, 'NOT_FOUND');
});

test('route: the next read is a fresh one, and no log carries the link', async () => {
  const lines = [];
  const sink = (o, msg) => lines.push(JSON.stringify({ ...o, msg }));
  const reader = fakeBackend({ kind: 'busy' });
  const a = app({ reader, logger: { info: sink, warn: sink, error: sink } });
  const t = token();
  const read = () => request(a, 'get', `/agenpas/api/p/${PID}`, { 'X-Agenpas-Link': t });
  assert.equal((await read()).body.can_cancel, true);
  await post(a, { t });
  await read();
  assert.deepEqual(reader.calls.map((c) => c.op), ['read', 'cancel', 'read']);
  assert.ok(lines.length > 0 && lines.every((line) => !line.includes(t)), lines.join('\n'));
});

// ---- the writer ------------------------------------------------------------------------------------------------

test('writer: the backend\'s path, keys and answers', async () => {
  const calls = [];
  const mk = (status, given) => createBackendPurchaseReader({
    baseUrl: 'https://backend.internal.example', internalKey: () => 'k',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (status === 'throw') throw new Error('down');
      return { status, text: async () => (typeof given === 'string' ? given : JSON.stringify(given)) };
    },
  });
  const wrapped = (error) => ({ status: 'error', detail: { error } });
  assert.deepEqual(await mk(200, ENDED).cancelPurchase(CLAIMS), { kind: 'accepted', purchase: JSON.parse(JSON.stringify(ENDED)) });
  const [{ url, init }] = calls;
  assert.equal(url, `https://backend.internal.example${INTERNAL_PURCHASES_PATH}/${PID}/cancel`);
  assert.deepEqual([init.method, init.body, init.redirect], ['POST', '{}', 'error']);
  assert.deepEqual([init.headers['X-Internal-Key'], init.headers['X-Agenpas-Agent-Id']], ['k', CLAIMS.agentId]);
  for (const [status, given, want] of [
    [409, wrapped('purchase_busy'), { kind: 'busy' }],
    [409, wrapped('cancel_too_late'), { kind: 'closed', code: 'cancel_too_late' }],
    [409, wrapped('cancel_unavailable'), { kind: 'closed', code: 'cancel_unavailable' }],
    [409, 'not json', { kind: 'closed', code: 'unnamed' }],
    [404, wrapped('purchase_not_found'), { kind: 'not_found' }],
    [503, {}, { kind: 'unavailable', code: 'http_503' }],
    [200, { ...ENDED, purchase_id: 'pp_bbbbbbbbbbbbbbbbbbbbbbbb', rail_purchase_id: 'ap_bbbbbbbbbbbbbbbbbbbbbbbb' }, { kind: 'unavailable', code: 'malformed' }],
    ['throw', {}, { kind: 'unavailable', code: 'transport' }],
  ]) assert.deepEqual(await mk(status, given).cancelPurchase(CLAIMS), want);
  assert.equal((await createBackendPurchaseReader({ baseUrl: 'https://b.example', internalKey: () => '' }).cancelPurchase(CLAIMS)).code, 'unconfigured');
  assert.equal((await mk(200, ENDED).cancelPurchase({ ...CLAIMS, purchaseId: '../x' })).kind, 'not_found');
});

// ---- the dev fixture -------------------------------------------------------------------------------------------

test('fixture: an open purchase can be cancelled from the page, once, and stays cancelled', async () => {
  const env = { ...ENV_ON, AGENPAS_DEV_FIXTURES: '1', AGENPAS_PUBLIC_BASE_URL: 'http://localhost:4000', AGENPAS_HOSTED_HOSTS: 'hosted.example' };
  let now = NOW;
  const a = app({ env, clock: () => now });
  const start = await request(a, 'get', '/agenpas/dev/start?scenario=happy', {}, undefined, 'localhost:4000');
  const t = new URLSearchParams(new URL(start.headers.location, 'http://localhost').hash.slice(1)).get('t');
  const path = `/agenpas/api/p/${SCENARIOS.happy.id}`;
  const read = () => request(a, 'get', path, { 'X-Agenpas-Link': t }, undefined, 'localhost:4000');
  const cancel = () => request(a, 'post', `${path}/cancel`,
    { 'X-Agenpas-Link': t, 'Content-Type': 'application/json', Origin: 'http://localhost:4000' }, '{}', 'localhost:4000');
  assert.equal((await read()).body.can_cancel, true);
  assert.equal((await cancel()).body.outcome.kind, 'buyer_cancelled');
  now += 60 * 1000;
  assert.equal((await read()).body.outcome.kind, 'buyer_cancelled');
  assert.equal((await cancel()).status, 200);
});
