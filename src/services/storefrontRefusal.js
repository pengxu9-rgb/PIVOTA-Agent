'use strict';

// Only the two purchase-link operations use these details. Never forward an exception,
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

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const validDelay = n => Number.isSafeInteger(n) && n >= 1 && n <= 86400;
const verificationMessage = reason => typeof reason === 'string' && Object.hasOwn(VERIFICATION_MESSAGES, reason)
  ? VERIFICATION_MESSAGES[reason] : null;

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

function readVerificationReason(body) {
  const reason = field(body, 'verification_reason', 'row_variant_unverified');
  return verificationMessage(reason) ? reason : null;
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

module.exports = { LIMIT, validDelay, verificationMessage, readVerificationReason, readStoreCheckDelay };
