'use strict';

// Optional agent-only data from the authenticated backend. A promotion never
// changes price, spending limits, consent, checkout parameters or cart lines.
const GUIDANCE = ' Store promotions are conditional. Never assume eligibility, combine offers, change items, apply codes or reduce the verified price. Check the final delivered total with the buyer.';
const KINDS = new Set(['free_shipping', 'shipping_discount', 'percent_off', 'amount_off', 'quantity',
  'bundle', 'bogo', 'gift', 'coupon', 'member', 'cashback']);
const RESTRICTIONS = new Set(['code', 'first_order', 'member', 'payment', 'subscription',
  'region', 'exclusions', 'limited_time', 'noncash', 'up_to']);
const LIMITS = { threshold_minor: 1e9, minimum_quantity: 10000, percent_bps: 10000, amount_minor: 1e9 };
const OFFER_KEYS = new Set(['kind', 'boundary', 'restrictions', ...Object.keys(LIMITS)]);
const plain = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

// An advertised benefit has at most one value. Never reinterpret a threshold
// or a bundle price as money saved, or a gift or future credit as cash.
function coherentOffer(offer) {
  const percent = Object.hasOwn(offer, 'percent_bps');
  const amount = Object.hasOwn(offer, 'amount_minor');
  if (percent && amount) return false;
  const valued = percent || amount;
  const restrictions = offer.restrictions || [];
  switch (offer.kind) {
    case 'percent_off': return percent;
    case 'amount_off': return amount;
    case 'free_shipping': return !valued;
    case 'quantity': return Object.hasOwn(offer, 'minimum_quantity');
    case 'bundle': return valued || Object.hasOwn(offer, 'minimum_quantity');
    case 'member': return restrictions.includes('member');
    case 'gift': return !valued && restrictions.includes('noncash');
    case 'cashback': return valued && restrictions.includes('noncash');
    default: return true;
  }
}

/** Drop the entire optional block on any malformed offer. Never strip a
 * restriction from an offer or return free-form merchant strings. */
function readPromotion(value, currency) {
  if (!plain(value) || Object.keys(value).length !== 4
      || !['status', 'checkout_verified', 'currency', 'offers'].every(k => Object.hasOwn(value, k))
      || value.status !== 'conditional'
      || value.checkout_verified !== false || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)
      || value.currency !== currency || !Array.isArray(value.offers)
      || value.offers.length < 1 || value.offers.length > 8) return null;
  const offers = [];
  for (const raw of value.offers) {
    if (!plain(raw) || !Object.hasOwn(raw, 'kind') || !KINDS.has(raw.kind)
        || Object.keys(raw).some(k => !OFFER_KEYS.has(k))) return null;
    const offer = { kind: raw.kind };
    for (const [k, max] of Object.entries(LIMITS)) {
      if (!Object.hasOwn(raw, k)) continue;
      if (!Number.isSafeInteger(raw[k]) || raw[k] < 1 || raw[k] > max) return null;
      offer[k] = raw[k];
    }
    if (Object.hasOwn(raw, 'boundary') !== Object.hasOwn(raw, 'threshold_minor')) return null;
    if (Object.hasOwn(raw, 'boundary')) {
      if (!['inclusive', 'exclusive', 'unknown'].includes(raw.boundary)) return null;
      offer.boundary = raw.boundary;
    }
    if (Object.hasOwn(raw, 'restrictions')) {
      const r = raw.restrictions;
      if (!Array.isArray(r) || !r.length || r.length > RESTRICTIONS.size
          || new Set(r).size !== r.length || ![...r].every(key => RESTRICTIONS.has(key))) return null;
      offer.restrictions = [...r];
    }
    if (!coherentOffer(offer)) return null;
    offers.push(offer);
  }
  return { status: 'conditional', currency, offers, checkout_verified: false };
}

function promotionFields(value, currency) {
  const promotion = readPromotion(value, currency);
  return promotion ? { promotion } : {};
}

// A dated product observation can be shown with its age, but cannot
// establish that an advertised offer is still current.
function productPromotionFields(value, product) {
  return Object.hasOwn(product, 'observation_age_seconds') ? {} : promotionFields(value, product.currency);
}

// What the store's own cart took off this exact item and quantity by itself, read by the backend during the preview.
// The backend answers it only when asked with this header, so either side can be released or rolled back alone.
const CART_CHECK_HEADER = 'X-Pivota-Cart-Check';
const CART_CHECK_VERSION = 'v1';
// Example: contracts/agenpaz-cart-check-v1.json, the same file in the backend. Rules: docs/agenpaz-promotions.md.
const CART_CHECK_KEYS = ['status', 'source', 'variant_id', 'quantity', 'currency', 'items_minor', 'discount_minor',
  'subtotal_minor', 'checked_at'];
// Fixed text of ours, never the store's. Unknown must not be read as "no discount", or a discount as a lower price.
const CART_CHECK_NOTES = Object.freeze({
  not_checked: "The store's cart was not checked, so whether a discount applies is unknown. Do not say that none applies.",
  none: "The store's cart was checked for this exact item and quantity, and it applied no automatic discount. Shipping and tax are not included.",
  applied: "The store's cart applied this discount by itself to this exact item and quantity when it was checked. It is not reserved. The price the buyer approves stays the same, and the final charge may be lower. Shipping and tax are not included.",
});

/** The checked cart of exactly this selection, or null. A field that does not fit makes the whole check unusable. */
function readCartCheck(value, selection) {
  if (!plain(value) || !plain(selection) || value.status !== 'checked' || value.source !== 'shopify_cart'
      || Object.keys(value).length !== CART_CHECK_KEYS.length || !CART_CHECK_KEYS.every(k => Object.hasOwn(value, k))) return null;
  const minor = ['items_minor', 'discount_minor', 'subtotal_minor'].map(k => value[k]);
  const [items, discount, subtotal] = minor;
  if (!minor.every(n => Number.isSafeInteger(n) && n >= 0) || subtotal <= 0 || items - discount !== subtotal
      || value.variant_id !== selection.variant_id || value.quantity !== selection.quantity
      || value.currency !== selection.currency || items !== selection.unit_price_minor * selection.quantity
      || typeof value.checked_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value.checked_at)
      || Number.isNaN(Date.parse(value.checked_at))) return null;
  return Object.fromEntries(CART_CHECK_KEYS.map(k => [k, value[k]]));
}

/** Nothing when the backend said nothing; otherwise the check, or that there is none. It never fails a preview. */
function cartCheckFields(answer, selection) {
  if (!Object.hasOwn(answer, 'cart_check')) return {};
  return { cart_check: readCartCheck(answer.cart_check, selection) || { status: 'not_checked' } };
}

function explainedCartCheckFields(answer, selection) {
  const { cart_check: check } = cartCheckFields(answer, selection);
  if (!check) return {};
  const note = check.status !== 'checked' ? 'not_checked' : check.discount_minor ? 'applied' : 'none';
  return { cart_check: { ...check, note: CART_CHECK_NOTES[note] } };
}

module.exports = { GUIDANCE, readPromotion, promotionFields, productPromotionFields, CART_CHECK_HEADER,
  CART_CHECK_VERSION, CART_CHECK_NOTES, readCartCheck, cartCheckFields, explainedCartCheckFields };
