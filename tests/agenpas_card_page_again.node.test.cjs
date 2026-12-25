'use strict';

// "Add card again": the buyer says that their card was not added (docs/agenpas.md). The view's member, the gateway's route, the
// write to the backend, and the dev fixture. What the page does with it: tests/agenpas_page_app.node.test.cjs. Placeholders only.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');

const { createAgenpasRouter } = require('../src/agenpas/router');
const { createBackendPurchaseReader } = require('../src/agenpas/purchaseReader');
const { projectPurchaseView } = require('../src/agenpas/view');
const { SCENARIOS } = require('../src/agenpas/devFixtures');
const { mintLinkToken } = require('../src/agenpas/linkToken');

const HOST = 'agenpas.example';
const BASE = `https://${HOST}`;
const SECRET = 'placeholder-link-secret-placeholder-link-secret';
const PID = 'ap_0123456789abcdef01234567';
const NOW = Date.parse('2026-12-25T12:00:00Z');
const PAGE = 'https://hosted.example/bind?s=1';
const ENV = { AGENPAS_ENABLED: '1', AGENPAS_PUBLIC_BASE_URL: BASE, AGENPAS_LINK_SECRET: SECRET, AGENPAS_HOSTED_HOSTS: 'hosted.example' };

function body(state = 'needs_payment_method', over = {}) {
  return {
    purchase_id: null, rail: 'a2a', rail_purchase_id: PID, executor: 'a2a', state, merchant_domain: 'merchant.example',
    product: { name: 'Sample', url: 'https://merchant.example/p', variant: null, quantity: 1 }, totals: { currency: 'USD', unit_price_minor: 1800 },
    next_action: { kind: 'card_binding', url: PAGE, expires_at: new Date(NOW + 20 * 60_000).toISOString() },
    detail: { id: PID, merchant_domain: 'merchant.example', last_error_code: null, card_step_reason: null },
    card_page_again: { number: 0, again: 'yes' }, ...over,
  };
}
const view = (b, over = {}) => projectPurchaseView(b, { purchaseId: PID, now: NOW, hostedHosts: ['hosted.example'], ...over });

// ---- the view ----------------------------------------------------------------------------------------------------------

test('view: what the backend offers is carried on the step that waits on the card page, exactly', () => {
  for (const again of [{ number: 0, again: 'yes' }, { number: 1, again: 'yes' }, { number: 2, again: 'no' }]) {
    const seen = view(body(undefined, { card_page_again: { ...again, more: 'x' } }));
    assert.deepEqual([seen.screen, seen.card_page_again, seen.action.url], ['add_card', again, PAGE]);
  }
  const none = view(body(undefined, { card_page_again: undefined }));
  assert.equal('card_page_again' in none, false);
  for (const bad of [null, true, 'yes', [], {}, { number: 0 }, { again: 'yes' }, { number: '0', again: 'yes' }, { number: -1, again: 'yes' },
    { number: 3, again: 'yes' }, { number: 0.5, again: 'yes' }, { number: 0, again: 'maybe' }, { number: 0, again: true }]) {
    assert.deepEqual(view(body(undefined, { card_page_again: bad })), none, JSON.stringify(bad));
  }
});

test('view: once it is asked for, the step is the same and the page that is over has no address any more', () => {
  for (const reason of [null, 'card_not_added']) {
    const b = body(undefined, { card_page_again: { number: 1, again: 'asked' } });
    b.detail.card_step_reason = reason;
    const seen = view(b);
    // The window opened ahead for the next page lives only on this screen (assets/app.js PENDING_POPUP_SCREENS).
    assert.deepEqual([seen.screen, seen.action, seen.terminal, seen.card_page_again], ['add_card', null, false, { number: 1, again: 'asked' }]);
    assert.equal(JSON.stringify(seen).includes(PAGE), false);
  }
});

test('view: nowhere else: another step, another rail, a held or ended purchase, no page to open', () => {
  const held = { reconciliation_required: true };
  for (const [b, over] of [[body('locking'), {}], [body('placing'), {}], [body('expired'), {}], [body(undefined, { next_action: undefined }), {}],
    [body('awaiting_buyer_authorization', { next_action: { ...body().next_action, kind: 'approval' } }), {}],
    [body(undefined, held), { reconciliationHold: true }], [body(undefined, { rail: 'reap', rail_purchase_id: PID.replace('ap_', 'rp_') }), {}]]) {
    assert.equal('card_page_again' in view(b, over), false, b.state);
  }
});

test('view: a card page whose time ran out says that the card was not added, not that an approval timed out', () => {
  const ended = body('expired', { next_action: undefined, card_page_again: undefined });
  ended.detail.last_error_code = 'card_page_expired';
  const { outcome, screen } = view(ended);
  assert.deepEqual([screen, outcome.kind, outcome.title, outcome.retry_hint], ['expired', 'card_not_added', "Your card wasn't added", true]);
  assert.match(outcome.message, /weren't charged/);
});

// ---- the route ---------------------------------------------------------------------------------------------------------

function backend({ read = body(), ask = null } = {}) {
  const calls = [];
  return {
    calls,
    async read(claims) { calls.push({ op: 'read', claims }); return read ? { kind: 'accepted', purchase: read } : { kind: 'not_found' }; },
    async askCardPage(claims, number) {
      calls.push({ op: 'ask', claims, number });
      return ask ? ask(number) : { kind: 'accepted', purchase: body(undefined, { card_page_again: { number, again: 'asked' } }) };
    },
  };
}
const app = ({ reader = backend(), env = ENV, limits } = {}) => {
  const a = express();
  a.use(createAgenpasRouter({ reader, env, now: () => NOW, limits }));
  return a;
};
const token = (over = {}) => mintLinkToken({ purchaseId: PID, agentId: 'agent_placeholder', userRef: 'user-1', aud: BASE, secret: SECRET, now: NOW, ttlSeconds: 1200, ...over });
const post = (a, payload, { link = token(), origin = BASE, type = 'application/json', id = PID, site = 'same-origin' } = {}) => {
  const r = request(a).post(`/agenpas/api/p/${id}/card-page`).set('Host', HOST).set('X-Agenpas-Link', link).set('Content-Type', type);
  if (origin) r.set('Origin', origin);
  if (site) r.set('Sec-Fetch-Site', site);
  return r.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
};
const asks = (reader) => reader.calls.filter((c) => c.op === 'ask');

test('POST: goes on for the link\'s own buyer with the page\'s number, and answers with the next view', async () => {
  const reader = backend();
  const res = await post(app({ reader }), { number: 0 });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.body.screen, res.body.action, res.body.card_page_again], ['add_card', null, { number: 0, again: 'asked' }]);
  assert.deepEqual(asks(reader).map((c) => [c.number, c.claims.purchaseId, c.claims.agentId, c.claims.userRef]), [[0, PID, 'agent_placeholder', 'user-1']]);
});

test('POST: a page that has a later one, or one on its way, gets what is there now; nothing is asked for again', async () => {
  for (const [read, number] of [[body(undefined, { card_page_again: { number: 1, again: 'yes' } }), 0],
    [body(undefined, { card_page_again: { number: 1, again: 'asked' } }), 1], [body(undefined, { card_page_again: { number: 2, again: 'no' } }), 1]]) {
    const reader = backend({ read });
    const res = await post(app({ reader }), { number });
    assert.deepEqual([res.status, res.body.card_page_again], [200, read.card_page_again]);
    assert.equal(asks(reader).length, 0);
  }
});

test('POST: refused in the gateway where our own read does not offer it', async () => {
  for (const [read, number] of [[body(undefined, { card_page_again: undefined }), 0], [body('locking'), 0], [body('expired'), 0],
    [body(undefined, { card_page_again: { number: 2, again: 'no' } }), 2], [body(undefined, { card_page_again: { number: 0, again: 'yes' } }), 1]]) {
    const reader = backend({ read });
    const res = await post(app({ reader }), { number });
    assert.deepEqual([res.status, res.body], [409, { error: 'card_page_closed' }]);
    assert.equal(asks(reader).length, 0);
  }
  assert.equal((await post(app({ reader: backend({ read: null }) }), { number: 0 })).status, 404);
});

test('POST: the backend\'s other answers', async () => {
  for (const [answer, status, error] of [[{ kind: 'busy' }, 409, 'purchase_busy'], [{ kind: 'closed', code: 'card_page_closed' }, 409, 'card_page_closed'],
    [{ kind: 'not_found' }, 404, 'not_found'], [{ kind: 'unavailable', code: 'http_503' }, 503, 'unavailable'], [null, 503, 'unavailable']]) {
    const res = await post(app({ reader: backend({ ask: () => answer }) }), { number: 0 });
    assert.deepEqual([res.status, res.body.error], [status, error]);
  }
  const thrown = backend({ ask: () => { throw new Error('down'); } });
  assert.equal((await post(app({ reader: thrown }), { number: 0 })).status, 503);
  const reader = backend();
  delete reader.askCardPage;
  assert.equal((await post(app({ reader }), { number: 0 })).status, 503);
});

test('POST: exactly a page number, as JSON, from the page itself, with its own link', async () => {
  const reader = backend();
  const a = app({ reader });
  for (const bad of [{}, [], { number: '0' }, { number: -1 }, { number: 3 }, { number: 0.5 }, { number: true }, { number: null }, { number: 0, x: 1 }, [0], 'null']) {
    assert.equal((await post(a, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post(app({ reader }), '{')).status, 400);
  assert.equal((await post(a, { number: 0 }, { origin: 'https://other.example' })).status, 403);
  assert.equal((await post(a, { number: 0 }, { origin: null })).status, 403);
  assert.equal((await post(a, { number: 0 }, { site: 'cross-site' })).status, 403);
  assert.equal((await post(a, 'number=0', { type: 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await post(a, { number: 0 }, { link: 'x' })).status, 404);
  assert.equal((await post(a, { number: 0 }, { link: token({ purchaseId: PID.replace('0', '1') }) })).status, 404);
  assert.equal((await post(a, { number: 0 }, { link: token({ now: NOW - 3 * 3600_000 }) })).status, 410);
  assert.equal(asks(reader).length, 0);
});

test('POST: a press and its repeats fit the allowance of one link; no other method or rail is ours', async () => {
  const reader = backend({ ask: () => ({ kind: 'busy' }) });
  const a = app({ reader, limits: { ip: { capacity: 1000 } } });
  const link = token();
  for (let i = 0; i < 15; i += 1) assert.equal((await post(a, { number: 0 }, { link })).status, 409);
  const over = await post(a, { number: 0 }, { link });
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers['retry-after']) >= 1);
  assert.equal(asks(reader).length, 15);
  assert.equal((await request(a).put(`/agenpas/api/p/${PID}/card-page`).set('Host', HOST)).status, 404);
  assert.equal((await post(a, { number: 0 }, { id: PID.replace('ap_', 'rp_') })).status, 404);
  assert.equal((await post(app({ reader, env: { ...ENV, AGENPAS_ENABLED: '0' } }), { number: 0 })).status, 404);
});

// ---- the write to the backend --------------------------------------------------------------------------------------------

test('writer: exactly {number}, for the link\'s agent, and each answer its own outcome', async () => {
  const claims = { purchaseId: PID, agentId: 'agent_placeholder', userRef: 'user-1' };
  const mk = (status, answer) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      if (answer instanceof Error) throw answer;
      return { status, text: async () => (typeof answer === 'string' ? answer : JSON.stringify(answer)) };
    };
    return { calls, reader: createBackendPurchaseReader({ baseUrl: 'https://b.example', internalKey: () => 'k', fetchImpl }) };
  };
  const good = mk(200, body());
  assert.equal((await good.reader.askCardPage(claims, 1)).kind, 'accepted');
  const [{ url, init }] = good.calls;
  assert.deepEqual([url, init.method, JSON.parse(init.body)], [`https://b.example/agent/internal/commerce/purchases/${PID}/card-page`, 'POST', { number: 1 }]);
  assert.deepEqual([init.headers['X-Internal-Key'], init.headers['X-Agenpas-Agent-Id'], init.headers['X-Agenpas-Agent-User-Ref']], ['k', 'agent_placeholder', 'user-1']);
  for (const [status, answer, outcome] of [
    [409, { detail: { error: 'purchase_busy' } }, { kind: 'busy' }], [409, { error: 'card_page_closed' }, { kind: 'closed', code: 'card_page_closed' }],
    [409, {}, { kind: 'closed', code: 'unnamed' }], [404, {}, { kind: 'not_found' }], [503, {}, { kind: 'unavailable', code: 'http_503' }],
    [200, 'not json', { kind: 'unavailable', code: 'malformed' }], [200, { ...body(), rail_purchase_id: 'ap_other' }, { kind: 'unavailable', code: 'malformed' }],
    [0, new Error('down'), { kind: 'unavailable', code: 'transport' }]]) {
    assert.deepEqual(await mk(status, answer).reader.askCardPage(claims, 0), outcome);
  }
  assert.deepEqual(await good.reader.askCardPage({ ...claims, purchaseId: 'x' }, 0), { kind: 'not_found' });
  const noKey = createBackendPurchaseReader({ baseUrl: 'https://b.example', internalKey: () => '', fetchImpl: async () => assert.fail('no key, no call') });
  assert.deepEqual(await noKey.askCardPage(claims, 0), { kind: 'unavailable', code: 'unconfigured' });
});

// ---- the dev fixture -----------------------------------------------------------------------------------------------------

test('fixture card_stuck: two more pages, each once it is asked for, then the card comes in', async () => {
  const env = { ...ENV, AGENPAS_DEV_FIXTURES: '1', AGENPAS_PUBLIC_BASE_URL: 'http://localhost:4000' };
  let clock = NOW;
  const a = express();
  a.use(createAgenpasRouter({ reader: backend(), env, now: () => clock, limits: { ip: { capacity: 1000 } } }));
  const { id } = SCENARIOS.card_stuck;
  const start = await request(a).get('/agenpas/dev/start?scenario=card_stuck').set('Host', 'localhost:4000');
  const link = new URLSearchParams(new URL(start.headers.location, 'http://localhost').hash.slice(1)).get('t');
  const get = async () => { clock += 5000; return (await request(a).get(`/agenpas/api/p/${id}`).set('Host', 'localhost:4000').set('X-Agenpas-Link', link)).body; };
  const ask = (number) => request(a).post(`/agenpas/api/p/${id}/card-page`).set('Host', 'localhost:4000').set('X-Agenpas-Link', link)
    .set('Origin', 'http://localhost:4000').set('Content-Type', 'application/json').send(JSON.stringify({ number }));
  const urls = new Set();
  for (const number of [0, 1]) {
    const before = await get();
    assert.deepEqual([before.screen, before.card_page_again, before.card_retry === true], ['add_card', { number, again: 'yes' }, number > 0]);
    urls.add(before.action.url);
    const pressed = await ask(number);
    assert.deepEqual([pressed.status, pressed.body.action, pressed.body.card_page_again.again], [200, null, 'asked']);
  }
  const last = await get();
  assert.deepEqual([last.card_page_again, last.card_retry], [{ number: 2, again: 'no' }, true]);
  urls.add(last.action.url);
  assert.equal(urls.size, 3);
  assert.equal((await ask(2)).status, 409);
  clock += 20_000;
  assert.equal((await get()).screen, 'confirming_total');
});
