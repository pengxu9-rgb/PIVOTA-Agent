'use strict';

// Only product reads and purchase-link operations use these details. Never forward an exception,
// page content, caller data, or an arbitrary explanation from a merchant.
const LIMIT = 'store_check_rate_limited';
const VERIFICATION_MESSAGES = Object.freeze({
  store_timeout: 'The store did not answer in time.',
  store_response_invalid: 'The store response could not be verified.',
  store_response_too_large: 'The product page exceeded the verification size limit.',
  store_response_stale: 'The store response was too old to verify this offer.',
  product_metadata_invalid: 'The product page lacks consistent item information.',
  product_ambiguous: 'The page did not identify one exact product.',
  product_url_mismatch: 'The product page disagrees with the supplied URL.',
  variant_mismatch: 'The store could not confirm this exact variant or SKU.',
  out_of_stock: 'The selected item is out of stock.',
  price_unverified: 'The current unit price could not be verified.',
  payment_method_unsupported: 'The item does not have a supported payment method.',
  checkout_unverified: 'Guest checkout could not be verified for this item.',
  checkout_disabled: 'The checkout method for this item is disabled.',
});

// Only these fixed phrases and actions may reach a buyer. Return new arrays so
// downstream callers cannot change another session's choices.
function buyerGuidance(reason) {
  const base = { verified: false, can_start_purchase: false };
  switch (reason) {
    case LIMIT:
      return { ...base, suggestion: 'Give me a moment.', next_actions: ['retry_after'] };
    case 'out_of_stock':
      return { ...base, suggestion: 'That one is sold out at this store.',
        next_actions: ['choose_variant', 'find_other_sellers'] };
    case 'variant_mismatch':
    case 'product_ambiguous':
    case 'product_url_mismatch':
      return { ...base, suggestion: "Which size or colour do you want? Or share the product's own page link.",
        next_actions: ['choose_variant', 'ask_product_link'] };
    case 'store_timeout':
    case 'store_response_stale':
    case 'store_response_invalid':
    case 'store_response_too_large':
    case 'price_unverified':
      return { ...base, suggestion: "I couldn't confirm the current price just now.",
        next_actions: ['retry_after', 'find_other_sellers'] };
    case 'checkout_unverified':
    case 'checkout_disabled':
    case 'payment_method_unsupported':
    case 'product_metadata_invalid':
      return { ...base, suggestion: "I can't buy from this store for you yet.",
        next_actions: ['find_other_sellers', 'buy_on_store_site'] };
    default:
      return null;
  }
}

// The store does not confirm the option an agent named, usually because its number is outdated. Naming none lists what the
// store sells now. The link's own ?variant= would name it again.
const LIST_OPTIONS_AGAIN = 'To see the options the store sells now, call prepare_purchase again with the same product_url '
  + 'and quantity 1, but without variant_id (and without ?variant= in the link). Then let the buyer choose.';

function previewGuidance(guidance) {
  if (guidance?.next_actions[0] === 'retry_after' && guidance.next_actions.length > 1) {
    return ' Recheck with prepare_purchase at most once after waiting, then look for other sellers.';
  }
  if (guidance?.next_actions.includes('buy_on_store_site')) {
    return ' Try get_offers or get_alternatives before suggesting the store site.';
  }
  return '';
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const validDelay = n => Number.isSafeInteger(n) && n >= 1 && n <= 86400;
function verificationMessage(reason, productRead = false) {
  if (productRead === true && reason === 'store_access_denied') {
    return 'The store declined product verification. Look for the same item at another seller and verify its price and stock.';
  }
  return typeof reason === 'string' && Object.hasOwn(VERIFICATION_MESSAGES, reason)
    ? VERIFICATION_MESSAGES[reason] : null;
}

// Direct route JSON or the app's ErrorHandlerMiddleware envelope. If both detail copies
// are present, they must agree. The reason for a 409 is checked by canonicalBackendReasonCode.
function field(body, name, reason) {
  if (!isObject(body)) return null;
  const sources = [];
  if (Object.hasOwn(body, 'detail')) sources.push(body.detail);
  if (isObject(body.error)) sources.push(body.error.details);
  else if (typeof body.error === 'string') sources.push(body);
  if (!sources.length || !sources.every(s => isObject(s) && s.error === reason && Object.hasOwn(s, name)
    && s[name] === sources[0][name])) return null;
  return sources[0][name];
}

function readVerificationReason(body, productRead = false) {
  const reason = field(body, 'verification_reason', 'row_variant_unverified');
  return verificationMessage(reason, productRead) ? reason : null;
}

// A generic proxy 429 or agent_daily_limit_reached is never this refusal. A malformed
// answer cannot turn an unknown purchase outcome into permission to open another one.
function readStoreCheckDelay(body) {
  if (!isObject(body) || (Object.hasOwn(body, 'status') && body.status !== 'error')) return null;
  if (isObject(body.error)) {
    if (body.status !== 'error' || body.error.code !== 'RATE_LIMIT_EXCEEDED' || body.error.message !== LIMIT) return null;
  } else if (body.error !== LIMIT || Object.hasOwn(body, 'detail')) return null;
  const delay = field(body, 'retry_after_seconds', LIMIT);
  return validDelay(delay) ? delay : null;
}

module.exports = { LIST_OPTIONS_AGAIN, buyerGuidance, previewGuidance, LIMIT, validDelay, verificationMessage, readVerificationReason, readStoreCheckDelay };
