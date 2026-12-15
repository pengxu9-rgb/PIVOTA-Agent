'use strict';
// src/selection/backend.js (the picker's internal client) and src/selection/storeCheck.js (the create-time read).
// Stub fetches only; no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSelectionBackend } = require('../src/selection/backend');
const { createSelectionStoreCheck } = require('../src/selection/storeCheck');

const SEL = 'sel_' + 'f'.repeat(24);
const KEY = 'k'.repeat(40);

function client(reply, logs = []) {
  const calls = [];
  const backend = createSelectionBackend({
    baseUrl: 'https://backend.example/', internalKey: () => KEY, logger: { warn: (o) => logs.push(o) },
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      if (reply instanceof Error) throw reply;
      return { status: reply[0], text: async () => (typeof reply[1] === 'string' ? reply[1] : JSON.stringify(reply[1])) };
    },
  });
  return { backend, calls, logs };
}

test('each route, with the dedicated key and the token\'s agent; no redirect is followed', async () => {
  const { backend, calls } = client([200, { selection_id: SEL }]);
  assert.equal((await backend.read(SEL, 'agent_a')).kind, 'ok');
  await backend.quote(SEL, 'agent_a', { version: 1, variant_id: '1' });
  assert.deepEqual(calls.map((c) => [c.method, c.url.replace('https://backend.example', '')]), [
    ['GET', `/agent/internal/commerce/product-selections/${SEL}`],
    ['POST', `/agent/internal/commerce/product-selections/${SEL}/quote`],
  ]);
  assert.equal(calls[1].headers['X-Internal-Key'], KEY);
  assert.equal(calls[1].headers['X-Agenpas-Agent-Id'], 'agent_a');
  assert.equal(calls[1].redirect, 'error');
  assert.deepEqual(JSON.parse(calls[1].body), { version: 1, variant_id: '1' });
});

test('a named 4xx is a refusal; 5xx, garbage and transport errors are unavailable; logs name no id', async () => {
  assert.deepEqual(await client([409, { error: 'selection_stale' }]).backend.approve(SEL, 'a', {}), { kind: 'refused', status: 409, code: 'selection_stale' });
  assert.deepEqual(await client([404, { detail: { error: 'selection_not_found' } }]).backend.read(SEL, 'a'), { kind: 'refused', status: 404, code: 'selection_not_found' });
  const logs = [];
  assert.equal((await client([503, { error: 'selection_unavailable' }], logs).backend.read(SEL, 'a')).kind, 'unavailable');
  assert.equal((await client([200, 'not json']).backend.read(SEL, 'a')).kind, 'unavailable');
  assert.equal((await client(new Error('boom')).backend.read(SEL, 'a')).code, 'transport');
  assert.ok(!JSON.stringify(logs).includes(SEL));
  // A malformed id never leaves the gateway.
  const bad = client([200, {}]);
  assert.equal((await bad.backend.read('sel_../x', 'a')).kind, 'refused');
  assert.equal(bad.calls.length, 0);
  // No key: nothing is sent.
  const none = createSelectionBackend({ baseUrl: 'https://backend.example', internalKey: () => '', fetchImpl: async () => assert.fail('sent') });
  assert.deepEqual(await none.read(SEL, 'a'), { kind: 'unavailable', code: 'unconfigured' });
});

const ROW = { selection_id: SEL, version: 3, merchant_domain: 'shop.example', product_url: 'https://shop.example/products/glow-serum' };
const page = (status, body, type = 'application/json') => async () => ({
  status, redirected: false, headers: { get: () => type }, text: async () => JSON.stringify(body) });
const product = {
  id: 1, handle: 'glow-serum', title: 'Glow Serum', options: [{ name: 'Size', position: 1, values: ['30 ml'] }],
  variants: [{ id: 101, title: '30 ml', options: ['30 ml'], available: true, price: 2800 }],
};

test('store check: a readable page is ok; a page the store says is not a product cancels the row', async () => {
  const states = [];
  const backend = { state: async (...a) => { states.push(a); return { kind: 'ok' }; } };
  assert.equal(await createSelectionStoreCheck({ backend, fetchStore: page(200, product) })(ROW, 'agent_a'), 'ok');
  assert.equal(await createSelectionStoreCheck({ backend, fetchStore: page(404, {}) })(ROW, 'agent_a'), 'store_read_failed');
  assert.deepEqual(states, [[SEL, 'agent_a', { version: 3, action: 'cancel' }]]);
});

test('store check: an outage (5xx, 429, transport, our own rate limit) never cancels', async () => {
  const backend = { state: async () => assert.fail('cancelled on an outage') };
  for (const fetchStore of [page(503, {}), page(429, {}), page(403, {}, 'text/html'), page(401, {}), page(408, {}), async () => { throw new Error('reset'); }]) {
    assert.equal(await createSelectionStoreCheck({ backend, fetchStore })(ROW, 'agent_a'), 'unknown');
  }
  const check = createSelectionStoreCheck({ backend, fetchStore: page(200, product), now: () => 0 });
  for (let i = 0; i < 60; i++) assert.equal(await check(ROW, 'agent_a'), 'ok');
  assert.equal(await check(ROW, 'agent_a'), 'unknown');
});

test('store check: the log carries the outcome and the store status, nothing else', async () => {
  const seen = [];
  const logger = { warn: (fields) => seen.push(fields) };
  const backend = { state: async () => ({ kind: 'ok' }) };
  await createSelectionStoreCheck({ backend, logger, fetchStore: page(403, {}, 'text/html') })(ROW, 'agent_a');
  await createSelectionStoreCheck({ backend, logger, fetchStore: page(404, {}) })(ROW, 'agent_a');
  assert.deepEqual(seen, [
    { event: 'product_selection_store_check', outcome: 'unknown', status: 403 },
    { event: 'product_selection_store_check', outcome: 'store_read_failed', status: 404, cancelled: true },
  ]);
});
