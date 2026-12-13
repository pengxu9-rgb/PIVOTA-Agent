'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pinSparkFunReview } = require('../src/services/magentoSessionReview');

const target = 'https://www.sparkfun.com/checkout/#payment';
const fields = ['Credit Card Number', 'Expiration Date', 'CVV'];
const item = { merchant: 'www.sparkfun.com', currency: 'USD', item: 'Test LED', quantity: 1,
  shippingMethod: 'Ground', subtotal: 50, shipping: 932, tax: 5, total: 987 };
const frameOrigin = 'https://assets.braintreegateway.com';
const html = `<section class="opc-block-summary">
  <div class="totals sub"><span class="amount">$0.50</span></div>
  <div class="totals shipping"><span class="value">Ground</span><span class="amount">$9.32</span></div>
  <div class="totals-tax"><span class="amount">$0.05</span></div>
  <div class="grand totals"><span class="amount">$9.87</span></div>
  <div class="product-item"><b class="product-item-name">Test LED</b>
    <div class="details-qty"><span class="value">1</span></div><span class="price">$0.50</span></div>
</section>
<div class="opc-block-shipping-information">Fixture destination</div>
<section class="payment-method _active"><h2 class="payment-method-title">New Credit Card</h2>
  <div class="payment-method-billing-address">Fixture billing</div>
  ${fields.map((name, i) => `<iframe title="Secure Credit Card Frame - ${name}"
     src="${frameOrigin}/fixture/${i}/hosted-fields-frame.min.html"></iframe>`).join('')}
  <button onclick="document.title='SUBMITTED'">Place Order</button>
</section>`;

test('rejects an unapproved origin, currency or inconsistent amount before observing a cart', async () => {
  for (const diff of [{ merchant: 'other.example' }, { currency: 'EUR' }, { total: 986 }, { tax: -1 },
    { quantity: 0 }, { subtotal: 0.5 }, { total: Number.MAX_SAFE_INTEGER + 1 }]) {
    await assert.rejects(pinSparkFunReview({ context() {} }, { ...item, ...diff }), /invalid_quote/);
  }
});

test('same-session review in isolated Chromium', { skip: process.env.MAGENTO_SESSION_TEST !== '1' }, async t => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true, channel: process.env.MAGENTO_TEST_BROWSER || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  // Every response is local. No passthrough, saved state, real payment SDK or payment data.
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(target).origin && url.pathname === '/checkout/')
      return route.fulfill({ contentType: 'text/html', body: html });
    if (url.origin === frameOrigin && url.pathname.startsWith('/fixture/'))
      return route.fulfill({ contentType: 'text/html', body: '<input aria-label="nonpayment-marker">' });
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(3500);
  await page.goto(target);
  const start = () => page.reload();
  const count = async () => Promise.all(fields.map(title => page.frameLocator(
    'iframe[title="Secure Credit Card Frame - ' + title + '"]').getByLabel('nonpayment-marker').inputValue()));
  let writes = 0;
  function mockProvider(change = async () => {}, patch = {}) {
    return { page, async authorize(quote) {
      assert.deepEqual(quote, item);
      assert(Object.isFrozen(quote));
      await change();
      return { status: 'approved', quote, page, expiresAt: Date.now() + 30000,
        async prepareFields(targets) {
          writes++;
          for (const key of ['number', 'expiry', 'securityCode']) await targets[key].fill('fixture-only');
          return 'prepared';
        }, ...patch };
    } };
  }
  await t.test('keeps the original document through approval and prepares only once', async () => {
    const session = await pinSparkFunReview(page, item, { provider: mockProvider() });
    assert.deepEqual(await session.check(), item);
    const first = session.handoff();
    await assert.rejects(session.handoff(), /review_closed/);
    assert.equal(await first, 'prepared_not_submitted');
    assert.equal(writes, 1);
    assert.deepEqual(await count(), fields.map(() => 'fixture-only'));
    assert.equal(await page.title(), '');
    await assert.rejects(session.handoff(), /review_closed/);
  });
  await t.test('no provider and a different tab with identical URL and totals are refused', async () => {
    await start();
    const tab = await context.newPage();
    await tab.goto(target);
    for (const provider of [null, { ...mockProvider(), page: tab }]) {
      const session = await pinSparkFunReview(page, item, { provider });
      await assert.rejects(session.handoff(), /same_session_provider_required/);
    }
    await tab.close();
  });
  for (const [name, change] of [
    ['total', () => page.locator('.grand .amount').evaluate(el => { el.textContent = '$9.88'; })],
    ['quantity', () => page.locator('.details-qty .value').evaluate(el => { el.textContent = '2'; })],
    ['item', () => page.locator('.product-item-name').evaluate(el => { el.textContent = 'Other'; })],
    ['shipping', () => page.locator('.shipping .value').evaluate(el => { el.textContent = 'Express'; })],
    ['destination', () => page.locator('.opc-block-shipping-information').evaluate(el => { el.textContent = 'Other'; })],
    ['billing', () => page.locator('.payment-method-billing-address').evaluate(el => { el.textContent = 'Other'; })],
    ['document reload', start],
    ['buyer input', () => page.frameLocator('iframe').first().getByLabel('nonpayment-marker').fill('already-filled')],
    ['frame replacement', () => page.locator('iframe').first().evaluate(el => el.replaceWith(el.cloneNode()))],
    ['frame origin', () => page.locator('iframe').first().evaluate(el => { el.src = 'https://other.invalid/'; })],
  ]) {
    await t.test('rejects changes during approval: ' + name, async () => {
      await start();
      const session = await pinSparkFunReview(page, item, { provider: mockProvider(change) });
      await assert.rejects(session.handoff(), /review_invalidated/);
      await assert.rejects(session.handoff(), /review_closed/);
    });
  }
  for (const [patch, reason] of [[{ expiresAt: 0 }, 'approval_expired'], [{ status: 'declined' }, 'approval_not_granted'],
    [{ quote: { ...item } }, 'approval_mismatch'], [{ page: {} }, 'approval_mismatch']]) {
    await t.test('declines ' + Object.keys(patch)[0] + ' mismatch', async () => {
      await start();
      const session = await pinSparkFunReview(page, item, { provider: mockProvider(undefined, patch) });
      assert.equal(await session.handoff(), reason);
    });
  }
  await t.test('cancellation while approval is pending prevents preparation', async () => {
    let session;
    const provider = mockProvider(async () => session.close());
    session = await pinSparkFunReview(page, item, { provider });
    assert.equal(await session.handoff(), 'review_closed');
    await assert.rejects(session.handoff(), /review_closed/);
  });
  await t.test('ambiguous outcome is terminal and provider exception details never escape', async () => {
    const provider = mockProvider(undefined, { async prepareFields() { throw Error('private provider details'); } });
    const session = await pinSparkFunReview(page, item, { provider });
    await assert.rejects(session.handoff(), { message: 'provider_outcome_unknown' });
    await assert.rejects(session.handoff(), /review_closed/);
  });
  // The trusted adapter holds a single purchase and authorization. Its relay
  // fixtures exchange only nonpayment markers with a mock checkout service.
  function routes(events, { local = 'ready', proof = {}, terms = {}, onVerify, onWrite, onRelay } = {}) {
    return { page, async authorize(quote) {
      events.push('authorize');
      const approval = { page, quote, status: 'approved', expiresAt: Date.now() + 30000,
        async checkLocal() { events.push('preflight'); return local; },
        async prepareFields(targets) {
          events.push('local');
          if (onWrite) return onWrite(targets);
          for (const element of Object.values(targets)) await element.fill('local-marker');
          return 'prepared';
        },
        agenzo: {
          async verifyCart() {
            events.push('recover');
            if (onVerify) await onVerify();
            return { status: 'verified', approval, terms: { ...quote, ...terms },
              buyerAndDestinationMatch: true, expiresAt: Date.now() + 30000, ...proof };
          },
          async setup(verified) {
            assert.equal(verified.approval, approval);
            events.push('relay');
            return onRelay ? onRelay(verified.terms) : 'confirmation_required';
          },
        },
      };
      return approval;
    } };
  }
  async function attempt(route, options = {}, configure) {
    await start();
    const events = [];
    if (configure) await configure();
    const session = await pinSparkFunReview(page, item, { provider: routes(events, options), route });
    let outcome;
    try { outcome = await session.handoff(); } catch (error) { outcome = error.message; }
    await assert.rejects(session.handoff(), /review_closed/);
    assert.equal(await page.title(), '');
    return [outcome, ...events];
  }
  await t.test('defaults to local and never calls the relay after a successful fill', async () => {
    assert.deepEqual(await attempt(undefined), ['prepared_not_submitted', 'authorize', 'preflight', 'local']);
    assert.deepEqual(await count(), fields.map(() => 'local-marker'));
  });
  await t.test('Agenzo only skips local; no change to the local inputs', async () => {
    assert.deepEqual(await attempt('agenzo_only'), ['agenzo_confirmation_required', 'authorize', 'recover', 'relay']);
    assert.deepEqual(await count(), ['', '', '']);
  });
  await t.test('unsupported local adapter switches exactly once under the same approval', async () => {
    assert.deepEqual(await attempt('local_first', { local: 'unsupported' }),
      ['agenzo_confirmation_required', 'authorize', 'preflight', 'recover', 'relay']);
  });
  await t.test('a read-only hosted input triggers fallback before any write', async () => {
    const lock = () => page.frameLocator('iframe').last().getByLabel('nonpayment-marker')
      .evaluate(input => { input.readOnly = true; });
    assert.deepEqual(await attempt('local_first', {}, lock),
      ['agenzo_confirmation_required', 'authorize', 'recover', 'relay']);
    assert.deepEqual(await count(), ['', '', '']);
  });
  await t.test('local-only never forwards and inconclusive readiness stops', async () => {
    assert.deepEqual(await attempt('local_only', { local: 'unsupported' }),
      ['local_unavailable', 'authorize', 'preflight']);
    assert.deepEqual(await attempt('local_first', { local: 'unknown' }),
      ['local_check_inconclusive', 'authorize', 'preflight']);
  });
  for (const [name, config] of [
    ['empty cart', { proof: { status: 'empty' } }], ['unbound approval', { proof: { approval: {} } }],
    ['buyer mismatch', { proof: { buyerAndDestinationMatch: false } }], ['changed total', { terms: { total: 988 } }],
    ['changed merchant', { terms: { merchant: 'other.example' } }], ['changed item', { terms: { item: 'Other' } }],
  ]) {
    await t.test('relay refuses ' + name, async () => {
      assert.deepEqual(await attempt('local_first', { local: 'unsupported', ...config }),
        ['agenzo_cart_unverified', 'authorize', 'preflight', 'recover']);
    });
  }
  await t.test('expired recovery or a late change in the original page stops the relay', async () => {
    assert.deepEqual(await attempt('agenzo_only', { proof: { expiresAt: 0 } }),
      ['approval_expired', 'authorize', 'recover']);
    assert.deepEqual(await attempt('agenzo_only', { onVerify: () => page.locator('.grand .amount')
      .evaluate(el => { el.textContent = '$99.00'; }) }), ['review_invalidated', 'authorize', 'recover']);
  });
  await t.test('first write, partial fill, rejection and timeout never fall back', async () => {
    for (const onWrite of [async () => 'unsupported', async () => 'declined',
      async targets => { await targets.number.fill('partial'); throw Error('private'); }]) {
      assert.deepEqual(await attempt('local_first', { onWrite }),
        ['provider_outcome_unknown', 'authorize', 'preflight', 'local']);
    }
    assert.deepEqual(await count(), ['partial', '', '']);
  });
  await t.test('a relay error cannot loop back to local entry', async () => {
    assert.deepEqual(await attempt('agenzo_only', { onRelay: () => { throw Error('private'); } }),
      ['provider_outcome_unknown', 'authorize', 'recover', 'relay']);
  });
  await t.test('offline local fallback reaches the Python A2A checkout setup exactly once',
    { skip: !process.env.MAGENTO_TEST_BACKEND }, async () => {
      const { spawnSync } = require('node:child_process');
      const path = require('node:path');
      const onRelay = terms => {
        const fixture = path.resolve(__dirname, '../integrations/magento-sandbox/relay_fixture.py');
        const result = spawnSync(process.env.MAGENTO_TEST_PYTHON || 'python3', [fixture], {
          cwd: process.env.MAGENTO_TEST_BACKEND, input: JSON.stringify(terms), timeout: 15000,
          env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8',
        });
        if (result.status !== 0 || result.stdout.trim().split('\n').pop() !== 'confirmation_required')
          throw new Error('offline_relay_failed');
        return 'confirmation_required';
      };
      assert.deepEqual(await attempt('local_first', { local: 'unsupported', onRelay }),
        ['agenzo_confirmation_required', 'authorize', 'preflight', 'recover', 'relay']);
      assert.deepEqual(await count(), ['', '', '']);
    });
  await t.test('unknown policy fails before authorization', async () => {
    await assert.rejects(pinSparkFunReview(page, item, { route: 'retry' }), /invalid_route/);
  });
  assert.equal(writes, 1);
  assert.deepEqual(await count(), ['', '', '']);
  assert.equal(await page.title(), '');
});
