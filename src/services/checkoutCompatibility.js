'use strict';

// Optional evidence on a signed, one-unit guest preview. Nothing here
// selects an executor, changes a price or authorizes a purchase.
const HEADER = 'X-Pivota-Checkout-Compatibility';
const GUIDANCE = ' checkout_compatibility is advisory. profile_only means no negotiated UCP route. UCP evidence never confirms payment or authorizes checkout.';
const KEYS = ['native_evidence', 'ucp_catalog', 'ucp_checkout', 'guest_checkout', 'payment'];
const STOREFRONT = new Map([
  ['shopline', 'shopline'], ['woocommerce', 'woocommerce'], ['bigcommerce', 'bigcommerce'], ['structured', 'structured'],
  ['formget', 'form'], ['formpost', 'form'], ['browserlink', 'browser'], ['browsersession', 'browser'],
]);

// Use the backend's live witness only to discard contradictions. Keep its
// internal store binding and product keys out of the agent-visible result.
function evidenceFor(selection) {
  const key = selection.product_key;
  if (typeof key !== 'string') return undefined;
  if (/^shopify_live:v1:sf\.[1-9][0-9]{0,19}:[1-9][0-9]{0,19}$/.test(key)
    && /^[1-9][0-9]{0,19}$/.test(selection.variant_id)) return 'shopify';
  const page = /^storefront_live:v1:([a-z]+)\.[0-9a-f]{64}:([A-Za-z0-9_-]{1,64})$/.exec(key);
  return page && page[2] === selection.variant_id && selection.market === 'US'
    && selection.currency === 'USD' && selection.variants === undefined
    ? STOREFRONT.get(page[1]) : undefined;
}

function compatibilityFields(answer) {
  const { selection, checkout_compatibility: value } = answer;
  if (answer.execution_rail !== 'a2a' || selection?.quantity !== 1 || selection.item_source !== 'cart_link'
    || !Object.hasOwn(answer, 'checkout_compatibility') || !value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== KEYS.length || !KEYS.every(k => Object.hasOwn(value, k))
    || typeof value.native_evidence !== 'string' || value.native_evidence !== evidenceFor(selection)
    || !['match', 'conflict', 'unverified', 'not_checked'].includes(value.ucp_catalog)
    || !['advertised', 'profile_only', 'unverified', 'not_checked'].includes(value.ucp_checkout)
    || (value.ucp_checkout === 'profile_only' && value.ucp_catalog !== 'unverified')
    || (value.native_evidence === 'shopline' && (!/^[1-9][0-9]{20,31}$/.test(selection.variant_id)
      || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopline\.com$/.test(selection.merchant_domain)))
    || (value.ucp_catalog === 'not_checked') !== (value.ucp_checkout === 'not_checked')
    || value.guest_checkout !== 'unverified' || value.payment !== 'unverified') return {};
  return { checkout_compatibility: Object.fromEntries(KEYS.map(k => [k, value[k]])) };
}

module.exports = { HEADER, GUIDANCE, compatibilityFields };
