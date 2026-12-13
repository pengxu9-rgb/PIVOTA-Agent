'use strict';

const { timingSafeEqual } = require('node:crypto');
const { CartError } = require('./magentoGuestCart');
const { createMagentoShopper } = require('./magentoShopper');

const QUOTE_FIELDS = new Set(['approved_origin', 'buyer_requested_quote', 'store_view', 'country', 'currency',
  'items', 'coupon', 'shipping_method', 'shipping_address', 'billing_address']);

// Internal service credentials only. Read access cannot create quotes or release buyer data.
// Authorization for this merchant and this buyer must come from the trusted quoting service.
function createMagentoShopperHandler({ env = process.env, client = createMagentoShopper() } = {}) {
  return async function handle(action, { headers, body }) {
    const quote = action === 'quote';
    const key = quote ? env.MAGENTO_SHOPPER_QUOTE_KEY : env.MAGENTO_SHOPPER_READ_KEY;
    if ((!quote && action !== 'resolve') || env.MAGENTO_SHOPPER_ENABLED !== 'true' || !key ||
        (quote && (env.MAGENTO_SHOPPER_QUOTE_ENABLED !== 'true' || key === env.MAGENTO_SHOPPER_READ_KEY))) {
      return { status: 404, body: { error: 'disabled' } };
    }
    const presented = headers?.['x-internal-key'];
    if (typeof presented !== 'string' || Buffer.byteLength(key) !== Buffer.byteLength(presented) ||
        !timingSafeEqual(Buffer.from(key), Buffer.from(presented))) {
      return { status: 401, body: { error: 'unauthorized' } };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(k => quote ? !QUOTE_FIELDS.has(k) : k !== 'product_url')) {
      return { status: 422, body: { error: 'invalid_shopper_request' } };
    }
    try {
      if (!quote) return { status: 200, body: await client.resolve(body.product_url) };
      const result = await client.quote(body);
      // Use a positive list. Guest masks and payment details never leave the quote boundary.
      const { state, origin, store_view, country, currency, items, shipping_methods, totals } = result;
      return { status: 200, body: { state, origin, store_view, country, currency, items,
        shipping_methods, totals, order_available: false } };
    } catch (error) {
      if (error instanceof CartError) return { status: error.status, body: { error: error.message } };
      return { status: 503, body: { error: 'magento_shopper_unavailable' } };
    }
  };
}

function registerMagentoShopperRoutes(app, options) {
  const handle = createMagentoShopperHandler(options);
  for (const action of ['resolve', 'quote']) {
    app.post('/internal/magento/shopper/' + action, async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      const result = await handle(action, req);
      return res.status(result.status).json(result.body);
    });
  }
}

module.exports = { createMagentoShopperHandler, registerMagentoShopperRoutes };
