'use strict';

// Optional evidence on a signed, one-unit guest preview. Nothing here
// selects an executor, changes a price or authorizes a purchase.
const HEADER = 'X-Pivota-Checkout-Compatibility';
const GUIDANCE = ' checkout_compatibility is advisory. shoplazza_store_ajax means pinned store, unknown brand. profile_only lacks a negotiated UCP route. No payment or checkout authorization.';
const KEYS = ['native_evidence', 'ucp_catalog', 'ucp_checkout', 'guest_checkout', 'payment'];
const STOREFRONT = new Map([
  ['shoplinedomain', 'shopline_domain'], ['shopline', 'shopline'], ['woocommerce', 'woocommerce'], ['bigcommerce', 'bigcommerce'], ['structured', 'structured'],
  ['formget', 'form'], ['formpost', 'form'], ['browserlink', 'browser'], ['browsersession', 'browser'],
]);

// Use the backend's live witness only to discard contradictions. Keep its
// internal store binding and product keys out of the agent-visible result.
function evidenceFor(selection, reported) {
  const key = selection.product_key;
  if (typeof key !== 'string') return undefined;
  if (/^shopify_live:v1:sf\.[1-9][0-9]{0,19}:[1-9][0-9]{0,19}$/.test(key)
    && /^[1-9][0-9]{0,19}$/.test(selection.variant_id)) return 'shopify';
  const page = /^storefront_live:v1:([a-z]+)\.[0-9a-f]{64}:([A-Za-z0-9_-]{1,64})$/.exec(key);
  if (!page || page[2] !== selection.variant_id || selection.market !== 'US'
    || selection.currency !== 'USD' || selection.variants !== undefined) return undefined;
  if (page[1] === 'formpost') {
    if (['shoplazza_ajax', 'shoplazza_store_ajax'].includes(reported) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(page[2])) return reported;
    if (reported === 'multipart_form' && /^[1-9][0-9]{0,19}$/.test(page[2])) return reported;
  }
  return STOREFRONT.get(page[1]);
}

function compatibilityFields(answer) {
  const { selection, checkout_compatibility: value } = answer;
  if (answer.execution_rail !== 'a2a' || selection?.quantity !== 1 || selection.item_source !== 'cart_link'
    || !Object.hasOwn(answer, 'checkout_compatibility') || !value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== KEYS.length || !KEYS.every(k => Object.hasOwn(value, k))
    || typeof value.native_evidence !== 'string' || value.native_evidence !== evidenceFor(selection, value.native_evidence)
    || !['match', 'conflict', 'unverified', 'not_checked'].includes(value.ucp_catalog)
    || !['advertised', 'profile_only', 'unverified', 'not_checked'].includes(value.ucp_checkout)
    || (value.ucp_checkout === 'profile_only' && value.ucp_catalog !== 'unverified')
    || (value.native_evidence === 'shopline_domain' && (!/^[1-9][0-9]{20,31}$/.test(selection.variant_id)
      || typeof selection.merchant_domain !== 'string' || selection.merchant_domain.length > 253
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(selection.merchant_domain)
      || /(?:^|\.)myshopline\.com$/.test(selection.merchant_domain)))
    || (value.native_evidence === 'shopline' && (!/^[1-9][0-9]{20,31}$/.test(selection.variant_id)
      || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopline\.com$/.test(selection.merchant_domain)))
    || (value.ucp_catalog === 'not_checked') !== (value.ucp_checkout === 'not_checked')
    || value.guest_checkout !== 'unverified' || value.payment !== 'unverified') return {};
  return { checkout_compatibility: Object.fromEntries(KEYS.map(k => [k, value[k]])) };
}

module.exports = { HEADER, GUIDANCE, compatibilityFields };
