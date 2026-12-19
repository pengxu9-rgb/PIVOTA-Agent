'use strict';

// Optional display data from the authenticated backend. A promotion never
// changes price, spending limits, consent, checkout parameters or cart lines.
const GUIDANCE = ' Store promotions are conditional. Never assume eligibility, combine offers, change items, apply codes or reduce the verified price. Check the final delivered total with the buyer.';
const KINDS = {
  free_shipping: 'free shipping', shipping_discount: 'discounted shipping',
  percent_off: 'a percentage discount', amount_off: 'a discount', quantity: 'a quantity discount',
  bundle: 'a bundle offer', bogo: 'a buy-one-get-one offer', gift: 'a gift',
  coupon: 'a coupon', member: 'a member offer', cashback: 'cash back',
};
const RESTRICTIONS = {
  code: 'code required', first_order: 'first order only', member: 'members only',
  payment: 'payment restrictions', subscription: 'subscription required',
  region: 'select regions', exclusions: 'exclusions apply', limited_time: 'limited time',
  noncash: 'noncash benefit', up_to: 'actual benefit may vary',
};
const LIMITS = { threshold_minor: 1e9, minimum_quantity: 10000, percent_bps: 10000, amount_minor: 1e9 };
const OFFER_KEYS = new Set(['kind', 'boundary', 'restrictions', ...Object.keys(LIMITS)]);
const plain = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const known = (map, key) => typeof key === 'string' && Object.hasOwn(map, key);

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
    if (!plain(raw) || !Object.hasOwn(raw, 'kind') || !known(KINDS, raw.kind)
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
      if (!Array.isArray(r) || !r.length || r.length > Object.keys(RESTRICTIONS).length
          || new Set(r).size !== r.length || ![...r].every(key => known(RESTRICTIONS, key))) return null;
      offer.restrictions = [...r];
    }
    offers.push(offer);
  }
  return { status: 'conditional', currency, offers, checkout_verified: false };
}

function promotionFields(value, currency) {
  const promotion = readPromotion(value, currency);
  return promotion ? { promotion } : {};
}

// The US-only picker and basket show one example for the matching line,
// outside the approval terms. Do not infer the qualifying subtotal or savings.
function promotionNotice(value, currency, storeItemsMinor) {
  const promotion = currency === 'USD' && readPromotion(value, currency);
  if (!promotion) return {};
  const offer = promotion.offers.find(o => o.kind === 'free_shipping') || promotion.offers[0];
  const restrictions = offer.restrictions || [];
  const money = minor => '$' + (minor / 100).toFixed(2);
  let benefit = KINDS[offer.kind];
  if (!restrictions.includes('up_to') && !restrictions.includes('noncash')) {
    if (offer.kind === 'percent_off' && offer.percent_bps) benefit = (offer.percent_bps / 100) + '% off';
    if (offer.kind === 'amount_off' && offer.amount_minor) benefit = money(offer.amount_minor) + ' off';
  }
  const conditions = [];
  if (offer.threshold_minor) {
    const amount = money(offer.threshold_minor);
    conditions.push(offer.boundary === 'inclusive' ? amount + ' or more'
      : offer.boundary === 'exclusive' ? 'over ' + amount : amount + ' threshold, exact cutoff unconfirmed');
  }
  if (offer.minimum_quantity) conditions.push('minimum quantity ' + offer.minimum_quantity);
  for (const key of restrictions) conditions.push(RESTRICTIONS[key]);
  const terms = conditions.length ? ' (' + conditions.join(', ') + ')' : '';
  const shipping = ['free_shipping', 'shipping_discount'].includes(offer.kind)
    ? ' Discounts, destination and delivery method affect eligibility.' : '';
  let gap = '';
  // Compare one seller's verified merchandise before discounts, never the approval
  // ceiling or the whole multi-store basket. A difference is not a saving or an instruction.
  if (offer.kind === 'free_shipping' && offer.threshold_minor && !offer.minimum_quantity &&
      !restrictions.length && offer.boundary !== 'unknown' &&
      Number.isSafeInteger(storeItemsMinor) && storeItemsMinor > 0) {
    const difference = offer.threshold_minor + (offer.boundary === 'exclusive' ? 1 : 0) - storeItemsMinor;
    if (difference > 0) gap = ' This store’s items are ' + money(difference) + ' below that minimum before discounts.';
  }
  return { promotion_notice: 'Store advertises ' + benefit + terms + '.' + gap + shipping + ' Unconfirmed at checkout.' };
}

module.exports = { GUIDANCE, readPromotion, promotionFields, promotionNotice };
