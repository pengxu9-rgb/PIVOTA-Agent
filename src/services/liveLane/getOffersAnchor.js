'use strict';

// THE ANCHOR of a get_offers live-lane search: the product the answer is about, as the backend described it.
//
// Read from the answer's SERVED offers only (what offers.resolve returned and the gateway kept): the offer that
// `best_offer` names, else the first served offer. Its own facts (`source.title`, `source.brand`, ...) and the
// offer's price, currency and link. Nothing is fetched and nothing is written: a pure read of objects the answer
// already holds, so the answer is untouched. PURE: no import, no I/O.

const OWN_HOST_RE = /(^|\.)pivota\.cc$/;
const MAX_TEXT = 300;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max = MAX_TEXT) => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
};
const id = (v) => (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? text(String(v), 512) : null);

function hostOf(value) {
  const s = text(value, 4096);
  if (!s) return null;
  let host = null;
  if (s.includes('://')) {
    try { host = new URL(s).hostname; } catch { return null; }
  } else if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(s)) {
    host = s;
  }
  if (!host) return null;
  const h = host.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
  return h && !OWN_HOST_RE.test(h) ? h : null;
}

function httpsUrl(value) {
  const s = text(value, 4096);
  if (!s || !/^https:\/\//i.test(s)) return null;
  try { new URL(s); } catch { return null; }
  return hostOf(s) ? s : null;
}

/** The variant title of the offer's own variant, from the variant options it lists, when it names one. */
function variantTitleOf(offer, source, variantId) {
  const direct = text(offer.variant_title) || text(source.variant_title);
  if (direct) return direct;
  if (!variantId || !Array.isArray(offer.variants)) return null;
  const match = offer.variants.find((v) => isObj(v) && id(v.variant_id || v.id) === variantId);
  return match ? text(match.title || match.name) : null;
}

/**
 * The served offer `best_offer` names (signals[i] is the projection of the i-th object offer), else the first.
 * @param {Array} offers  the served offers, in the order offersToSignals was handed them
 * @param {{ bestOffer?: object, signals?: Array }} answer
 */
function anchorOfferOf(offers, { bestOffer = null, signals = [] } = {}) {
  const objects = (Array.isArray(offers) ? offers : []).filter(isObj);
  if (!objects.length) return null;
  const i = bestOffer && Array.isArray(signals) ? signals.indexOf(bestOffer) : -1;
  return i >= 0 && i < objects.length ? objects[i] : objects[0];
}

/**
 * The anchor Listing (the judge contract's shape, `source: pivota_catalog`), or null when no offer was served.
 * Every field is a string, a number or null.
 */
function anchorFromServedOffers(offers, answer = {}, { productId = null } = {}) {
  const offer = anchorOfferOf(offers, answer);
  if (!offer) return null;
  const source = isObj(offer.source) ? offer.source : {};
  const spec = isObj(offer.execution_spec) ? offer.execution_spec : {};
  const url = [offer.url, source.canonical_url, source.destination_url].map(httpsUrl).find(Boolean) || null;
  const host = [url, source.domain, offer.merchant_domain].map(hostOf).find(Boolean) || null;
  const variantId = id(source.variant_id) || id(spec.variant_id);
  const price = typeof offer.price === 'number' && Number.isFinite(offer.price) && offer.price > 0 ? offer.price : null;
  const currency = typeof offer.currency === 'string' && /^[A-Z]{3}$/.test(offer.currency.trim().toUpperCase())
    ? offer.currency.trim().toUpperCase() : null;
  return {
    source: 'pivota_catalog',
    host,
    url,
    title: text(source.title) || text(offer.title) || text(offer.product_title),
    variant_title: variantTitleOf(offer, source, variantId),
    brand: text(source.brand) || text(offer.brand),
    price,
    currency,
    image_url: httpsUrl(source.image_url) || httpsUrl(offer.image_url),
    gtin: id(source.gtin) || id(offer.gtin),
    product_id: id(source.product_id) || id(source.external_product_id) || id(productId),
    variant_id: variantId,
  };
}

module.exports = { anchorFromServedOffers, anchorOfferOf, hostOf };
