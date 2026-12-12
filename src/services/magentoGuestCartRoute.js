'use strict';
const { timingSafeEqual } = require('node:crypto');
const { CartError, createMagentoGuestCart } = require('./magentoGuestCart');

function createMagentoGuestCartHandler({ env = process.env, createClient = createMagentoGuestCart } = {}) {
  return async function handle({ headers, body }) {
    const key = env.MAGENTO_CART_INTERNAL_KEY;
    if (env.MAGENTO_NATIVE_CART_ENABLED !== 'true' || !key) {
      return { status: 404, body: { error: 'disabled' } };
    }
    const expected = Buffer.from(key);
    const presented = Buffer.from(String(headers?.['x-internal-key'] || ''));
    if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
      return { status: 401, body: { error: 'unauthorized' } };
    }
    try {
      const bindings = JSON.parse(env.MAGENTO_CART_STORE_BINDINGS || '[]');
      const matches = bindings.filter(b => b?.store_id && b.store_id === body?.store_id &&
        b.country === body.country && b.currency === body.currency && b.acceptance_approved === true);
      if (matches.length !== 1) return { status: 403, body: { error: 'store_market_not_enabled' } };
      return { status: 200, body: await createClient(matches[0]).prepare(body) };
    } catch (error) {
      if (error instanceof CartError) {
        return { status: error.status, body: { error: error.message,
          ...(error.merchantMessage ? { merchant_message: error.merchantMessage } : {}) } };
      }
      return { status: 503, body: { error: 'magento_cart_unavailable' } };
    }
  };
}

module.exports = { createMagentoGuestCartHandler };
