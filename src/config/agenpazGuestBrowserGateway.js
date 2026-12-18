'use strict';

// The gateway half of the AgenPaz guest-browser lane (gw#2740), off by default. Read per request
// and per tools/list, so the listing and the call-time gate always read the same value.
//
// Off (unset): the product-link tools, their link gate and the authenticated purchase hop are
// exactly as before the lane: Shopify product paths only, the original prepare_purchase wording
// with openWorldHint false, no X-Pivota-AgenPaz-Policy header, the client's own capped timeout.
// On: storefront product routes (www-folded host match), the guest-browser wording with
// openWorldHint true, the policy header on a signed storefront link hop, and its 8500 ms budget.
//
// Activation order: the backend's guest-browser flags first, then this one. Turn this off first.
const GUEST_BROWSER_GATEWAY_FLAG = 'AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED';
const TRUTHY = new Set(['1', 'true', 'on', 'yes']);

function guestBrowserGatewayEnabled(env = process.env) {
  return TRUTHY.has(String((env && env[GUEST_BROWSER_GATEWAY_FLAG]) || '').trim().toLowerCase());
}

const linkCurrencies = Object.freeze({ US: 'USD', CA: 'CAD', HK: 'HKD', JP: 'JPY' });
module.exports = { linkCurrencies, GUEST_BROWSER_GATEWAY_FLAG, guestBrowserGatewayEnabled };
