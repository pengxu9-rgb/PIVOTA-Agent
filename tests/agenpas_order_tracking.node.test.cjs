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
const { projectPurchaseView, projectReceipt } = require('../src/agenpas/view');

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
  assert.equal(baseline.order.status_url, 'https://merchant.example/orders/1001');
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

test('the confirmation keeps only a vetted generic store-order link', () => {
  const body = receipt();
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

test('receipt link and tracking coverage do not depend on a partner reference', () => {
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
    assert.equal(projected.order.status_url, link);
    assert.equal(projected.order.reference_withheld, true);
    assert.doesNotMatch(JSON.stringify(projected), shipmentFields);
    const answer = projectOrderTracking({ ...body, status: 'completed', tracking: rawCases[0],
      agenpas_url: 'https://checkout.example/private-receipt' }, true, {orderRead: true});
    assert.equal(answer.tracking.coverage, 'store_link');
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

test('pending purchases and other rails have no merchant link diagnostic', () => {
  const pending = { ...receipt(), state: 'paying' };
  const other = { rail: 'reap', state: 'completed', detail: { state: 'completed' } };
  for (const purchase of [pending, other]) {
    const { view, linkDiagnostic } = projectReceipt(purchase, { now });
    assert.equal(linkDiagnostic, null);
    assert.deepEqual(view, projectPurchaseView(purchase, { now }));
  }
});

test('only authenticated receipt reads log link decisions, never identifiers or upstream values', async t => {
  const lines = [];
  const body = receipt();
  const readCache = new Map();
  const reader = { read: async () => ({ kind: 'accepted', purchase: body }) };
  const logger = { info: fields => lines.push(fields) };
  const app = express();
  app.use(createAgenpasRouter({ env, reader, logger, now: () => now, readCache }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const token = mintLinkToken({ purchaseId, aud: env.AGENPAS_PUBLIC_BASE_URL, secret: env.AGENPAS_LINK_SECRET,
    agentId: 'agent_fixture', userRef: 'usr_fixtureFixtureFixture', now });
  const get = () => supertest(server).get('/agenpas/api/p/' + purchaseId).set('Host', 'checkout.example');
  await get().expect(404);
  assert.equal(lines.some(line => line.merchant_link_receipt), false);
  const url = 'https://merchant.example/orders/secret-order?key=private-token';
  delete body.detail.order_reference;
  delete body.order_reference;
  for (const [candidate, reason, ref] of [
    [url, null, null], [url, null, 'WRONGREF'], [undefined, 'missing', null],
    ['https://other.example/orders/private-token', 'invalid_destination', 'WRONGREF'],
    [url, 'payment_state', null],
  ]) {
    readCache.clear();
    Object.assign(body.detail, { merchant_order_status_url: candidate, order_reference: ref,
      reconciliation_required: reason === 'payment_state' });
    const res = await get().set('X-Agenpas-Link', token).expect(200);
    assert.equal(res.body.order.status_url, reason ? null : url);
    assert.doesNotMatch(res.text, /merchant_link_receipt|status_url_visible_on_receipt|rejection_reason/);
    assert.deepEqual(lines.at(-1).merchant_link_receipt, {
      status_url_received_by_gateway: Boolean(candidate), status_url_visible_on_receipt: !reason,
      status_url_rejection_reason: reason, order_reference_present: Boolean(ref),
    });
  }
  assert.doesNotMatch(JSON.stringify(lines), /private-token|merchant\.example|secret-order|WRONGREF|fixtureFixture/);
  assert.ok(!JSON.stringify(lines).includes(purchaseId) && !JSON.stringify(lines).includes(token));
  logger.info = () => { throw new Error('logger unavailable'); };
  readCache.clear();
  body.detail.reconciliation_required = false;
  const res = await get().set('X-Agenpas-Link', token).expect(200);
  assert.equal(res.body.order.status_url, url);
});
