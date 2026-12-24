// Who handles a return or a refund (src/protocol/afterSalesAnswer.cjs): what the words may say, and that no caller of the
// executor or the invoke handler can get past them. The doors: tests/after_sales_by_store_door.node.test.cjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import answer from '../src/protocol/afterSalesAnswer.cjs';
import { SafetyKernel } from '../src/kernel.js';
import { createInvokeHandler } from '../src/invokeHandler.js';
import { PivotaCommerceError, claimsNoEffect } from '../src/errors.js';
import { invokeErrorOf } from '../src/contractValidation.js';
import { canonicalOp } from '../src/protocol/canonicalContract.js';
import { createCanonicalExecutor } from '../src/protocol/canonicalExecutor.js';
import { NO_EFFECT, restartInstructions } from '../test-support/noEffectWords.js';

const { ANSWERS, AFTER_SALES_BY_STORE_REASON: BY_STORE, ORDER_NOT_FOUND_REASON: NOT_FOUND, storeAfterSales, recoveryOf } = answer;
const quiet = { info() {}, warn() {}, error() {} };
const CTX = { user_ref: 'user_1', acp_session_id: 'sess_1' };

test('the words never say what one call did, never send the buyer to buy again, and carry no link', () => {
  const said = [...Object.values(ANSWERS).flatMap((a) => [a.message, a.recovery]), storeAfterSales('shop.example').message];
  assert.equal(said.length, 5);
  for (const words of said) {
    assert.doesNotMatch(words, NO_EFFECT);
    assert.deepEqual(restartInstructions(words), []);
    assert.doesNotMatch(words, /https?:|www\.|temporarily|try again|new price/i);
    assert.match(words, /store that sold/);
  }
  // A get_order that found nothing may be about this buyer's own order from an earlier session: it never says there is none.
  assert.doesNotMatch(ANSWERS[NOT_FOUND].message, /no such order|does not exist|was found/i);
});

test('a store domain is a bare host name or it is left out', () => {
  for (const [given, kept] of [['shop.example', 'shop.example'], ['Shop-A.Example.com', 'shop-a.example.com'], ['xn--caf-dma.example', 'xn--caf-dma.example']]) {
    assert.equal(storeAfterSales(given).store_domain, kept);
  }
  for (const bad of [undefined, null, '', 7, 'localhost', 'https://shop.example', 'shop.example/returns', 'shop.example:8443', 'shop.example?x=1',
    'a@shop.example', '10.0.0.1', '-shop.example', 'shop..example', 'shop.example ', `${'a'.repeat(64)}.example`, ['shop.example']]) {
    assert.equal(Object.hasOwn(storeAfterSales(bad), 'store_domain'), false, String(bad));
  }
});

const SUPPORT = Object.freeze({ email: 'help@shop.example', page_url: 'https://shop.example/policies/contact-information', source: 'store_page', checked_at: '2026-12-23T01:02:03Z' });
const contactOf = (over, domain = 'shop.example') => storeAfterSales(domain, { ...SUPPORT, ...over }).contact;

test('a store contact is passed on field by field, and changes only the words that say how to reach the store', () => {
  const plain = storeAfterSales('shop.example');
  const said = storeAfterSales('shop.example', { ...SUPPORT, phone: '+1 555 0100', note: 'call me', reviewed_by: 'someone' });
  assert.deepEqual(said, { handled_by: 'store', store_domain: 'shop.example', contact: { ...SUPPORT }, message: said.message });
  assert.match(said.message, /handled by the store that sold it, not by Pivota.*contact details given here.*order number/);
  assert.doesNotMatch(said.message, NO_EFFECT);
  assert.deepEqual(restartInstructions(said.message), []);
  assert.doesNotMatch(said.message, /https?:|www\.|@/);
  for (const nothing of [undefined, null, {}, [], 'help@shop.example', [SUPPORT]]) assert.deepEqual(storeAfterSales('shop.example', nothing), plain);
  assert.deepEqual(contactOf({ email: undefined }), { page_url: SUPPORT.page_url, source: 'store_page', checked_at: SUPPORT.checked_at });
  assert.deepEqual(contactOf({ page_url: undefined }), { email: SUPPORT.email, source: 'store_page', checked_at: SUPPORT.checked_at });
  assert.equal(contactOf({ source: 'merchant' }).source, 'merchant');
  // Any address the store publishes may be given: at a mail provider, at another company, under any mailbox name.
  for (const email of ['the.shop+orders@mailprovider.example', 'care@parent-company.example', 'hello2_you@mail.shop.example']) assert.equal(contactOf({ email }).email, email);
});

test('a store with a contact page and no email: the agent passes the link on, or prefills the form for the buyer to send', () => {
  const page = storeAfterSales('shop.example', { ...SUPPORT, email: undefined });
  assert.match(page.message, /handled by the store that sold it, not by Pivota.*give the buyer the link in contact\.page_url to open.*If the page has a form.*you may prefill it with the order number.*the buyer checks it and sends it\.$/);
  assert.equal(page.contact.page_url, SUPPORT.page_url);
  assert.doesNotMatch(page.message, NO_EFFECT);
  assert.deepEqual(restartInstructions(page.message), []);
  assert.doesNotMatch(page.message, /https?:|www\.|@|contact details given here/);
  // An email that may not be given counts as none; with an email, or with nothing, the words are the ones without a page.
  assert.equal(storeAfterSales('shop.example', { ...SUPPORT, email: 'help@shop' }).message, page.message);
  const [both, email, none] = [SUPPORT, { ...SUPPORT, page_url: undefined }, undefined].map((s) => storeAfterSales('shop.example', s).message);
  assert.equal(both, email);
  for (const words of [both, none]) assert.doesNotMatch(words, /page_url|prefill/);
  // A page that may not be given is never spoken of.
  assert.equal(storeAfterSales('shop.example', { ...SUPPORT, email: undefined, page_url: 'https://other.example/pages/contact' }).message, none);
});

test('an order without a contact yet: the agent is told to read it again when the buyer needs the store', () => {
  const plain = storeAfterSales('shop.example');
  const waits = storeAfterSales('shop.example', undefined, true);
  assert.deepEqual({ ...waits, message: plain.message }, plain, 'only the words differ');
  assert.ok(waits.message.startsWith(plain.message), 'and what to do meanwhile stays');
  assert.match(waits.message.slice(plain.message.length), /when the buyer needs the store, call get_order for this order again.*if one was found/);
  assert.doesNotMatch(waits.message, NO_EFFECT);
  assert.deepEqual(restartInstructions(waits.message), []);
  assert.doesNotMatch(waits.message, /https?:|www\.|@|temporarily|try again|new price/i);
  for (const given of [SUPPORT, { ...SUPPORT, email: undefined }]) {
    assert.deepEqual(storeAfterSales('shop.example', given, true), storeAfterSales('shop.example', given), 'a contact is there: nothing to wait for');
  }
  assert.deepEqual(storeAfterSales(undefined, undefined, true), storeAfterSales(), 'no store is known: nothing will follow');
});

test('a store contact that is not what it should be is left out, never repaired', () => {
  for (const email of ['', 7, 'help', 'help@shop', '@shop.example', 'a b@shop.example', 'help@shop.example ', 'help@shop.example\n', 'Help <help@shop.example>', 'help@shop.example?subject=x',
    'mailto:help@shop.example', 'a..b@shop.example', 'help@shop..example', 'help@10.0.0.1', `${'a'.repeat(65)}@shop.example`, `help@${'a.'.repeat(130)}example`]) {
    const got = contactOf({ email });
    assert.equal(Object.hasOwn(got, 'email'), false, String(email));
    assert.equal(got.page_url, SUPPORT.page_url);
    assert.equal(contactOf({ email, page_url: undefined }), undefined);
  }
  for (const page_url of ['', 7, 'shop.example/pages/contact', 'http://shop.example/pages/contact', 'https://other.example/pages/contact', 'https://shop.example.other.example/pages/contact',
    'https://notshop.example/pages/contact', 'https://pay.shop.example/pages/contact', 'https://u:p@shop.example/pages/contact', 'https://shop.example:8443/pages/contact', 'https://shop.example/pages/contact?x=1',
    'https://shop.example/pages/contact#x', 'https://shop.example/pages/../contact', 'https://shop.example/', 'https://shop.example', 'https://shop.example/%2e%2e/contact', 'HTTPS://shop.example/pages/contact',
    'https://shop.example/pages/contact ', 'javascript:alert(1)', `https://shop.example/${'a'.repeat(201)}`]) {
    const got = contactOf({ page_url });
    assert.equal(Object.hasOwn(got, 'page_url'), false, String(page_url));
    assert.equal(got.email, SUPPORT.email);
  }
  for (const over of [{ source: undefined }, { source: 'guess' }, { checked_at: undefined }, { checked_at: 'yesterday' }, { checked_at: '2026-13-41T01:02:03Z' }, { checked_at: '2026-12-23' }, { checked_at: '2026-02-31T01:02:03Z' }, { checked_at: 1 }]) {
    assert.equal(contactOf(over), undefined, JSON.stringify(over));
  }
  // www and the bare domain are one store; and with no store to name there is no contact either.
  assert.equal(contactOf({ page_url: 'https://www.shop.example/pages/contact' }).page_url, 'https://www.shop.example/pages/contact');
  assert.equal(contactOf({}, 'www.shop.example').page_url, SUPPORT.page_url);
  for (const domain of [null, 'https://shop.example', 'localhost']) assert.equal(contactOf({}, domain), undefined);
});

async function refused(promise) {
  try { await promise; } catch (err) { assert.ok(err instanceof PivotaCommerceError, String(err)); return err; }
  return assert.fail('expected a refusal');
}
/** A real kernel whose every lookup and call fails the test. */
function sealedKernel() {
  const kernel = new SafetyKernel({ upstream: async (op) => assert.fail(`sent ${op}`), secret: 'x'.repeat(32), log: quiet });
  kernel._orderStore.get = async () => assert.fail('no order is looked up');
  kernel.requestAfterSales = async () => assert.fail('the kernel is not reached');
  return kernel;
}

test('executor: refused by the contract, before any gate, reading neither the arguments nor the caller', async () => {
  assert.equal(canonicalOp('request_after_sales').refusalOnly, true);
  const { execute } = createCanonicalExecutor({ kernel: sealedKernel() });
  const unread = new Proxy({}, { get: (_t, name) => assert.fail(`read ${String(name)}`) });
  for (const args of [[], [{}, {}], [{ idempotency_key: 'k' }, CTX], [unread, unread]]) {
    const err = await refused(execute('request_after_sales', ...args));
    assert.deepEqual([err.code, err.retriable, err.detail.reason, recoveryOf(err)], ['OPERATION_NOT_ALLOWED', false, BY_STORE, ANSWERS[BY_STORE].recovery]);
    assert.equal(claimsNoEffect(err), false);
  }
});

test('invoke handler: the same refusal for any payload, counted as a refused operation, with what to do next', async () => {
  const counted = [];
  const audited = [];
  const handler = createInvokeHandler({ kernel: sealedKernel(), upstream: async (op) => assert.fail(`sent ${op}`), log: quiet,
    metrics: { inc: (name) => counted.push(name) }, audit: { record: (event, entry) => audited.push([event, entry.operation, entry.order_id]) } });
  for (const payload of [undefined, {}, { idempotency_key: 'idem-after-sales-1', status: { order_id: 'ORD_1', requested_action: 'refund' } }]) {
    counted.length = 0;
    const res = await handler.handle('request_after_sales', payload, CTX);
    assert.equal(res.ok, false);
    assert.deepEqual([res.error.code, res.error.message, res.error.recovery, res.error.detail], ['OPERATION_NOT_ALLOWED', ANSWERS[BY_STORE].message, ANSWERS[BY_STORE].recovery, { reason: BY_STORE }]);
    assert.ok(counted.includes('operation_not_allowed'), counted.join());
  }
  // The audit names the order that was asked about, when the call named one.
  assert.deepEqual(audited, [undefined, undefined, 'ORD_1'].map((orderId) => ['operation_blocked', 'request_after_sales', orderId]));
  // Any other OPERATION_NOT_ALLOWED keeps the plain body.
  assert.equal(Object.hasOwn(invokeErrorOf(new PivotaCommerceError('OPERATION_NOT_ALLOWED', { reason: 'status_required' })), 'detail'), false);
});

test('executor: a get_order that finds nothing keeps its code and reason for our logs, and says the shared words', async () => {
  const kernel = new SafetyKernel({ upstream: async (op) => assert.fail(`sent ${op}`), secret: 'x'.repeat(32), log: quiet });
  const { execute } = createCanonicalExecutor({ kernel, upstream: async (op) => assert.fail(`read ${op}`), readStorefrontHandoff: async () => ({ kind: 'not_found' }) });
  for (const [order_id, reason] of [['ORD_1', 'order_not_found'], ['esc_x', 'storefront_handoff_not_found'], ['', 'missing_order_id']]) {
    const err = await refused(execute('get_order', { order_id }, CTX));
    assert.deepEqual([err.code, err.detail.reason, err.detail.acp_detail, err.detail.acp_message], ['QUOTE_NOT_FOUND', reason, { reason: NOT_FOUND }, ANSWERS[NOT_FOUND].message]);
  }
  // Only get_order: a session that is gone still says its own words.
  const other = await refused(execute('get_checkout_session', { session_id: 'cs_1' }, CTX));
  assert.equal(recoveryOf(other), null);
});
