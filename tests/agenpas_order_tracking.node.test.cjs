'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const supertest = require('supertest');
const { once } = require('node:events');
const { createAgenpasRouter } = require('../src/agenpas/router');
const { fixturePurchase, SCENARIOS } = require('../src/agenpas/devFixtures');
const { mintLinkToken } = require('../src/agenpas/linkToken');
const { mintPreviewToken } = require('../src/agenpas/preview');
const { cardStepForPurchase } = require('../src/agenpas/cards');
const { projectPurchaseView } = require('../src/agenpas/view');

const now = Date.UTC(2026, 11, 19, 10);
const purchaseId = SCENARIOS.happy.id;
const env = {
  AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: 'synthetic-test-fixture-secret-for-receipt',
  AGENPAS_PUBLIC_BASE_URL: 'https://checkout.example', AGENPAZ_ORDER_TRACKING_ENABLED: '1',
};
const receipt = () => fixturePurchase({ purchaseId, iat: now / 1000 - 90 }, { now });
const project = body => projectPurchaseView(body, { purchaseId, now, orderTracking: true });
const rawCases = [
  ...['store_link', 'receipt_only'].map(coverage => ({
    order_state: 'placed', coverage, delivery_summary: 'unknown', packages: [],
  })),
  ...['delivered', 'in_transit', 'returned', 'exception'].map(status => ({
    order_state: 'placed', coverage: 'automatic', delivery_summary: status, revision: 3,
    confirmed_package_count: 1, last_checked_at: '2026-12-19T09:50:00Z',
    freshness: status === 'in_transit' ? 'stale' : 'current',
    packages: [{ package_id: 'pkg_01', status, source: 'carrier', event_at: '2026-12-19T09:20:00Z',
      carrier: 'Sample Parcel', tracking_number: 'PRIVATE-CODE', estimated_delivery_date: '2026-12-23' }],
  })),
];
const shipmentFields = /tracking|Sample Parcel|pkg_01|PRIVATE-CODE|delivery_summary|estimated_delivery|in_transit|delivered|returned|exception|receipt_only|store_link/i;

test('completed buyer projection and card stay identical with shipping data on either level', () => {
  const baseline = projectPurchaseView(receipt(), { purchaseId, now });
  assert.equal(baseline.screen, 'done');
  assert.equal(baseline.order.reference, '#1001');
  assert.equal(baseline.order.status_url, null);
  assert.doesNotMatch(JSON.stringify(baseline), shipmentFields);
  for (const tracking of rawCases) {
    const body = receipt();
    body.tracking = tracking;
    body.detail.tracking = tracking;
    assert.deepEqual(project(body), baseline);
    assert.equal(cardStepForPurchase(body, { purchaseId, env }), 'done');
    delete body.detail.merchant_order_status_url;
    assert.deepEqual(project(body), { ...baseline, order: { ...baseline.order, status_url: null } });
  }
});

test('a verified Shop Pay receipt still requires an unambiguous completed order and vetted store URL', () => {
  const id = 'sp_' + 'b'.repeat(24);
  const body = { purchase_id: 'pp_' + 'a'.repeat(24), rail: 'shop_pay', rail_purchase_id: id,
    state: 'completed', rail_state: 'completed', detail: { id, state: 'completed', merchant_domain: 'merchant.example' } };
  const options = { purchaseId: id, now, shopPay: true, shopSessionPurchaseId: id };
  const project = value => projectPurchaseView(value, options);
  body.detail.merchant_order_status_url = 'https://merchant.example/orders/1001';
  body.detail.order_reference = 'gid://shopify/Order/77';
  assert.equal(project(body).order.reference, body.detail.order_reference);
  for (const ref of ['Order #123', 'INV-2026/456', '123 / 456']) {
    assert.equal(project({ ...body, detail: { ...body.detail, order_reference: ref } }).order.reference, ref);
  }
  for (const ref of ['Pay now at evil.example', 'Visit evil1.example', 'pay now', 'Pay now 77', 'Order  #123',
    'evil1.example', 'ABC', 'INV-22/evil', 'host/77', 'shop.example/123', 'shop.example / 77', 'INV-2026/access',
    '123/456/789', '123\\456', 'order\n123', 'gid://shopify/Order/0', 'gid://shopify/Order/01', 'gid://shopify/Order/1?key=x',
    'gid://shopify/Order/7/secret', 'gid://shopify/Order/1 ', 'gid://shopify/Order/' + '7'.repeat(21),
    'host/path?key=x', 'host.example/orders/77', '/orders/access', 'host%2Fopaque', 'gid://shopify/Product/77', 'gid://merchant.example/Order/77', 'https://merchant.example/orders/77']) {
    assert.equal(project({ ...body, detail: { ...body.detail, order_reference: ref } }).order.reference, null);
  }
  for (const overrides of [{ shopSessionPurchaseId: null }, { shopPay: false }, { purchaseId: body.purchase_id }]) {
    assert.equal(projectPurchaseView(body, { ...options, ...overrides }).order.status_url, null);
    assert.equal(projectPurchaseView(body, { ...options, ...overrides }).order.reference, null);
  }
  for (const overrides of [{ rail: 'a2a' }, { rail: 'reap' }, { rail_state: 'paying' },
    { purchase_id: 'ap_' + 'b'.repeat(24) }, { reconciliation_required: true }, { next_action: {} }]) {
    assert.equal(project({ ...body, ...overrides }).order.status_url, null);
    assert.equal(project({ ...body, ...overrides }).order.reference, null);
  }
  for (const change of [{ id: 'sp_' + 'c'.repeat(24) }, { state: 'paying' }, { action: {} },
    { reconciliation_required: true }, { rail: 'a2a' }, { rail: 'reap' }]) {
    assert.equal(project({ ...body, detail: { ...body.detail, ...change } }).order.status_url, null);
  }
  body.detail.merchant_order_status_url = 'https://orders.merchant.example:443/confirmed?key=abc';
  assert.equal(project(body).order.status_url, 'https://orders.merchant.example/confirmed?key=abc');
  const signed = 'https://merchant.example/checkouts/cn/abc/thank-you?key=abc%2F123%3D';
  body.detail.merchant_order_status_url = signed;
  assert.equal(project(body).order.status_url, signed);
  for (const value of [
    undefined, 'http://merchant.example/1', 'https://merchant.example.evil.example/1', 'https://merchant.example:8443/',
    'https://me@merchant.example/', 'https://@merchant.example/', 'https://merchant.example:/', 'https:/merchant.example',
    'https://[bad/', 'https://.merchant.example', 'https://foo..merchant.example', 'https://merchant.example\\@elsewhere',
    'https://merch\tant.example/', 'https://merch%61nt.example/', 'https://merchant.example/a%xy',
    'https://merchant.example/cart/100:1?checkout', 'https://merchant.example/en-US/%63art/100:1',
    'https://merchant.example/checkout?pay', 'https://merchant.example/checkouts/cn/abc/payment',
    'https://merchant.example/orders/a?cvv=123', 'https://merchant.example/orders/a?cvv%3D123',
    'https://merchant.example/orders/a?key=4111%201111%201111%201111', 'https://merchant.example/\ud800',
  ]) {
    body.detail.merchant_order_status_url = value;
    assert.equal(project(body).order.status_url, null, value);
  }
  for (const host of ['127.0.0.1', 'shop.localhost', 'agent.internal']) {
    body.detail.merchant_domain = host;
    body.detail.merchant_order_status_url = 'https://' + host + '/orders/1';
    assert.equal(project(body).order.status_url, null);
  }
});

test('even with tracking enabled, the verified confirmation and public preview do not expose shipments', async t => {
  const body = receipt();
  const reader = { read: async () => ({ kind: 'accepted', purchase: body }) };
  const app = express();
  const readCache = new Map();
  app.use(createAgenpasRouter({ env, reader, now: () => now, readCache }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const binding = { purchaseId, aud: env.AGENPAS_PUBLIC_BASE_URL, secret: env.AGENPAS_LINK_SECRET };
  const token = mintLinkToken({ ...binding, agentId: 'agent_fixture', userRef: 'usr_fixtureFixtureFixture', now });
  const get = path => supertest(server).get(path).set('Host', 'checkout.example');
  const api = '/agenpas/api/p/' + purchaseId;
  await get(api).expect(404);
  const initial = await get(api).set('X-Agenpas-Link', token).expect(200);
  for (const tracking of rawCases) {
    readCache.clear();
    body.tracking = tracking;
    body.detail.tracking = tracking;
    const preview = mintPreviewToken({
      ...binding, issuedAt: now / 1000, expiresAt: now / 1000 + 600,
      preview: { merchant: 'merchant.example', quantity: 1, step: 'done', tracking },
    });
    const shell = await get('/agenpaz/p/' + purchaseId + '?preview=' + preview).expect(200);
    assert.match(shell.text, /merchant\.example · 1 item/);
    assert.doesNotMatch(shell.text, shipmentFields);
    const active = await get(api).set('X-Agenpas-Link', token).expect(200);
    assert.match(active.headers['cache-control'], /no-store/);
    assert.deepEqual(active.body, initial.body);
    assert.doesNotMatch(active.text, shipmentFields);
  }
});

test('a withheld reference cannot reveal a private link in a bearer receipt', () => {
  const { projectOrderTracking } = require('../src/services/orderTracking');
  for (const code of ['vic_order_number_missing', 'checkout_order_reference_invalid', 'checkout_order_reference_withheld']) {
    const body = receipt();
    delete body.order_reference;
    delete body.detail.order_reference;
    body.detail.last_error_code = code;
    const link = 'https://merchant.example/orders/opaque?key=private-test%2Fx&lang=en';
    body.detail.merchant_order_status_url = link;
    const projected = project(body);
    assert.equal(projected.screen, 'done');
    assert.equal(projected.order.reference, null);
    assert.equal(projected.order.status_url, null);
    assert.doesNotMatch(JSON.stringify(projected), /private-test/);
    assert.equal(projected.order.reference_withheld, true);
    assert.doesNotMatch(JSON.stringify(projected), shipmentFields);
    const answer = projectOrderTracking({ ...body, status: 'completed', tracking: rawCases[0],
      agenpas_url: 'https://checkout.example/private-receipt' }, true, {orderRead: true});
    assert.equal(answer.tracking.coverage, 'receipt_only');
    assert.equal(answer.agenpas_url, 'https://checkout.example/private-receipt');
    assert.doesNotMatch(JSON.stringify(answer), /private-test|merchant_order_status_url|order_reference_kind/);
  }
});

test('a contradictory hold or unfinished rail hides the destination even on a completed envelope', () => {
  for (const change of [{reconciliation_required: true}, {retry_allowed: false}, {state: 'paying'},
    {next_action: {kind: 'approval'}}, {action: {kind: 'approval'}}, {card_choice: {}}, {card_choice_required: {}},
    {status: 'paying'}, {rail_state: 'paying'}, {rail: 'shop_pay'}, {rail: 'reap', reconciliation_required: true}]) {
    const body = receipt();
    Object.assign(body.detail, change);
    assert.equal(project(body).order.status_url, null);
  }
  assert.equal(project({ ...receipt(), rail_state: 'paying' }).order.status_url, null);
  assert.equal(project({ ...receipt(), status: 'pending' }).order.status_url, null);
  assert.equal(project({ ...receipt(), action: {kind: 'approval'} }).order.status_url, null);
});

test('conflicting rail markers cannot expose a private A2A link to the agent', () => {
  const { projectOrderTracking } = require('../src/services/orderTracking');
  for (const enabled of [false, true]) {
    const body = receipt();
    body.rail = 'shop_pay';
    body.detail.rail = 'a2a';
    body.merchant_order_url = body.detail.merchant_order_status_url;
    body.tracking = rawCases[0];
    assert.equal(project(body).order.status_url, null);
    const answer = projectOrderTracking(body, enabled, { orderRead: true });
    assert.doesNotMatch(JSON.stringify(answer), /merchant_order_(status_)?url|store_link/);
  }
});

test('a bearer cannot get a purchase URL from a raw or cached receipt, including in an order reference', async t => {
  const purchase = receipt();
  const privatePath = 'https://merchant.example/orders/private-path';
  purchase.detail.merchant_order_status_url = privatePath + '?key=private-key';
  purchase.merchant_order_status_url = privatePath;
  purchase.merchant_order_url = privatePath + '#private-fragment';
  purchase.order_reference = privatePath;
  purchase.detail.order_reference = privatePath;
  let reads = 0;
  const reader = { async read() { reads++; return { kind: 'accepted', purchase }; } };
  const app = express();
  app.use(createAgenpasRouter({ env, reader, now: () => now }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const token = mintLinkToken({ purchaseId, aud: env.AGENPAS_PUBLIC_BASE_URL, secret: env.AGENPAS_LINK_SECRET,
    agentId: 'agent_fixture', userRef: 'usr_fixtureFixtureFixture', now });
  for (const cookie of ['', '__Host-agenpas_sp_' + purchaseId + '=not-a-session']) {
    const response = await supertest(server).get('/agenpas/api/p/' + purchaseId).set('Host', 'checkout.example')
      .set('X-Agenpas-Link', token).set('Cookie', cookie).expect(200);
    assert.equal(response.body.order.status_url, null);
    assert.equal(response.body.order.reference, null);
    assert.doesNotMatch(response.text, /private-|merchant_order_url|merchant_order_status_url/);
  }
  assert.equal(reads, 1);
});
