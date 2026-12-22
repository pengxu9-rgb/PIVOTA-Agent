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
