'use strict';

// A local capability, never an HTTP endpoint. The owner retains its own Playwright
// page from cart creation. No profile, browser handle or cookies cross the handoff.
async function pinSparkFunReview(page, expected, { provider = null, ttlMs = 300000 } = {}) {
  const url = 'https://www.sparkfun.com/checkout/#payment';
  const processor = 'https://assets.braintreegateway.com';
  const titles = ['Credit Card Number', 'Expiration Date', 'CVV'];
  const fail = code => { throw new Error(code); };
  const requireMatch = (condition, code) => { if (!condition) fail(code); };
  const context = page.context();
  const deadline = Date.now() + ttlMs;
  const anchors = [];
  let state = 'initial';
  let invalid = false;

  const quote = Object.freeze({
    merchant: 'www.sparkfun.com', currency: 'USD', item: expected.item, quantity: expected.quantity,
    shippingMethod: expected.shippingMethod, subtotal: expected.subtotal, shipping: expected.shipping,
    tax: expected.tax, total: expected.total,
  });
  requireMatch(expected.merchant === quote.merchant && expected.currency === quote.currency &&
    Number.isInteger(ttlMs) && ttlMs > 0 && ttlMs <= 300000 &&
    [quote.item, quote.shippingMethod].every(x => typeof x === 'string' && x.trim() && x.length <= 160) &&
    Number.isSafeInteger(quote.quantity) && quote.quantity > 0 &&
    [quote.subtotal, quote.shipping, quote.tax, quote.total].every(x => Number.isSafeInteger(x) && x >= 0) &&
    quote.subtotal > 0 && quote.subtotal + quote.shipping + quote.tax === quote.total, 'invalid_quote');

  const checkPage = () => {
    requireMatch(state !== 'closed' && !invalid && !page.isClosed() && page.context() === context && page.url() === url, 'session_changed');
    requireMatch(Date.now() < deadline, 'review_expired');
  };
  const boundary = frame => { if (frame === page.mainFrame()) invalid = true; };
  const timeout = { timeout: 2500 };
  const summary = page.locator('.opc-block-summary:visible');
  const card = page.locator('.payment-method._active:visible');
  const text = async selector => (await summary.locator(selector).innerText(timeout)).trim();
  const amount = async selector => {
    const raw = await text(selector);
    requireMatch(/^\$\d+\.\d{2}$/.test(raw), 'price_format');
    return Number(raw.slice(1).replace('.', ''));
  };

  async function verify(first) {
    checkPage();
    // Compare the private portions inside the document, never returning their text.
    if (first) {
      for (const section of [page.locator('.opc-block-shipping-information:visible'),
        card.locator('.payment-method-billing-address:visible')]) {
        const guard = await section.evaluateHandle(el => {
          const initial = el.innerText;
          return () => el.isConnected && el.getClientRects().length > 0 &&
            initial.trim().length > 0 && el.innerText === initial;
        }, undefined, timeout);
        anchors.push(guard);
      }
    }
    for (const guard of anchors) requireMatch(await guard.evaluate(matches => matches()), 'review_changed');
    requireMatch(await summary.locator('.product-item').count() === 1 &&
      await text('.product-item-name') === quote.item &&
      await text('.details-qty .value') === String(quote.quantity) &&
      await text('.shipping .value') === quote.shippingMethod, 'cart_changed');
    requireMatch(await summary.locator('.amount:visible').count() === 4 &&
      await amount('.product-item .price') === quote.subtotal &&
      await amount('.totals.sub .amount') === quote.subtotal &&
      await amount('.totals.shipping .amount') === quote.shipping &&
      await amount('.totals-tax .amount') === quote.tax &&
      await amount('.grand.totals .amount') === quote.total, 'totals_changed');
    requireMatch((await card.locator('.payment-method-title').innerText(timeout)).trim() === 'New Credit Card' &&
      await card.locator('iframe[title^="Secure Credit Card Frame"]:visible').count() === 3, 'payment_changed');
    for (const title of titles) {
      const frame = card.locator('iframe[title="Secure Credit Card Frame - ' + title + '"]:visible');
      const src = new URL(await frame.getAttribute('src', timeout));
      requireMatch(src.origin === processor && !src.username && !src.password &&
        src.pathname.endsWith('/hosted-fields-frame.min.html'), 'untrusted_field');
      const html = frame.contentFrame().locator('html');
      requireMatch(await html.evaluate((el, origin) => location.origin === origin &&
        location.pathname.endsWith('/hosted-fields-frame.min.html'), processor, timeout), 'untrusted_field');
      // Never overwrite a buyer's in-progress entry or read input contents into Node.
      requireMatch(await html.evaluate(el => {
        const controls = Array.from(el.querySelectorAll('input'));
        return controls.some(input => input.getClientRects().length) && controls.every(input => !input.value);
      }, undefined, timeout), 'field_not_empty');
      if (first) anchors.push(await html.evaluateHandle(el => () => el.isConnected &&
        el === document.documentElement, undefined, timeout));
    }
    checkPage();
  }

  async function release() {
    page.off('framenavigated', boundary);
    await Promise.allSettled(anchors.splice(0).map(anchor => anchor.dispose()));
  }
  async function validate(first = false) {
    try { await verify(first); }
    catch (err) {
      state = 'closed';
      await release();
      const safe = ['session_changed', 'review_expired', 'cart_changed', 'review_changed',
        'price_format', 'totals_changed', 'payment_changed', 'untrusted_field', 'field_not_empty'];
      fail(safe.includes(err.message) ? err.message : 'review_unavailable');
    }
  }

  page.on('framenavigated', boundary);
  await validate(true);
  state = 'ready';
  return Object.freeze({
    quote,
    async check() {
      requireMatch(state === 'ready', 'review_closed');
      state = 'checking';
      await validate();
      checkPage();
      state = 'ready';
      return quote;
    },
    async close() {
      state = 'closed';
      await release();
    },
    // Only a provider already operating the same page can implement this contract.
    // No URL-only relay, raw token arguments, or order submission. Never retry an
    // uncertain handoff. A second attempt needs a new review and authorization.
    async handoff() {
      requireMatch(state === 'ready', 'review_closed');
      state = 'authorizing';
      let started = false;
      try {
        await validate();
        requireMatch(provider && provider.page === page && typeof provider.authorize === 'function',
          'same_session_provider_required');
        started = true;
        const approval = await provider.authorize(quote);
        if (state !== 'authorizing') return 'review_closed';
        if (!approval || approval.status !== 'approved') return 'approval_not_granted';
        if (approval.page !== page || approval.quote !== quote || typeof approval.prepareFields !== 'function' ||
            !Number.isSafeInteger(approval.expiresAt)) return 'approval_mismatch';
        await validate();
        if (approval.expiresAt <= Date.now()) return 'approval_expired';
        requireMatch(provider.page === page && approval.page === page, 'session_changed');
        checkPage();
        state = 'preparing';
        // The trusted provider owns verification, single-use redemption and any
        // field entry. This module neither takes credentials nor clicks Place Order.
        const outcome = await approval.prepareFields();
        return outcome === 'prepared' ? 'prepared_not_submitted' : 'provider_outcome_unknown';
      } catch (err) {
        if (!started && err.message === 'same_session_provider_required') fail(err.message);
        if (state === 'closed') fail('review_invalidated');
        fail(started ? 'provider_outcome_unknown' : 'review_unavailable');
      } finally {
        state = 'closed';
        await release();
      }
    },
  });
}

module.exports = { pinSparkFunReview };
