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

module.exports = { GUIDANCE, readPromotion, promotionFields, productPromotionFields };
