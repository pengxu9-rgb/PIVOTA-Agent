'use strict';

// THE ANCHOR of a get_offers live-lane search: the product the answer is about, as the backend described it.
//
// Read from the answer's SERVED offers only (what offers.resolve returned and the gateway kept): the offer that
// `best_offer` names, else the first served offer. Its own facts (`source.title`, `source.brand`, ...) and the
// offer's price, currency and link. Nothing is fetched and nothing is written: a pure read of objects the answer
// already holds, so the answer is untouched. PURE: no import, no I/O.

const OWN_HOST_RE = /(^|\.)pivota\.cc$/;
// Every string a Listing carries is bounded, for the anchor AND the catalog candidates (getOffersLiveLane), well under
// the judge's own limits (strings <= 2000, body <= 1 MiB): an oversized catalog answer can never make the judge
// refuse our request. Text is clipped; a URL or an id that is too long is null (a clipped URL is another URL).
const MAX_TEXT = 300;
const MAX_URL = 1900;
const MAX_ID = 256;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max = MAX_TEXT) => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
};
const id = (v) => {
  if (!(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) return null;
  const t = String(v).trim();
  return t && t.length <= MAX_ID ? t : null;
};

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
  if (typeof value !== 'string' || value.length > MAX_URL) return null;
  const s = text(value, MAX_URL);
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

/**
 * An https URL with query string and fragment stripped, for deriving a safe partner_input anchor URL without
 * leaking tokens, emails, UTM parameters, or session identifiers. Null when invalid or not https.
 */
function stripUrlQueryAndHash(value) {
  const raw = httpsUrl(value);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    const clean = `${u.origin}${u.pathname}`;
    return clean.length <= MAX_URL && hostOf(clean) ? clean : null;
  } catch {
    return null;
  }
}

const SLUG_HEX_ID_RE = /^[0-9a-f]{8,}$/i;
const SLUG_PATH_RE = /^(?:\/[a-z]{2}(?:-(?:[a-z]{2}|[a-z]{4}))?)?(?:\/collections\/[^/]+)?\/products\/([^/]+?)(?:\.json|\.js)?\/?$/i;

function slugTokenDropped(tok) {
  if (!tok) return true;
  if (/[@\\?=/:]/.test(tok)) return true;
  if (/\d{7,}/.test(tok)) return true;
  if (SLUG_HEX_ID_RE.test(tok)) return true;
  const digits = (tok.match(/\d/g) || []).length;
  const letters = (tok.match(/[A-Za-z]/g) || []).length;
  return tok.length >= 12 && digits >= 3 && letters >= 3;
}

/**
 * Derive clean product words from a `/products/<handle>` URL path (supporting optional Markets locale prefix,
 * `/collections/<c>`, and `.json`/`.js` suffix). Only the pathname is inspected; query and hash are ignored.
 * Drops opaque IDs, hex hashes, long digit runs, and mixed-alphanumeric tokens. Returns null if no usable words remain.
 */
function productSlugWordsFromUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let u;
  try { u = new URL(value.trim()); } catch { return null; }
  if (!/^https?:$/i.test(u.protocol) || u.username || u.password) return null;
  if (!hostOf(u.hostname)) return null;
  const match = SLUG_PATH_RE.exec(u.pathname);
  if (!match) return null;
  let handle = match[1];
  try { handle = decodeURIComponent(handle); } catch { /* keep raw segment */ }
  const tokens = handle
    .replace(/\.[^.]+$/i, (ext) => (/^\.(json|js)$/i.test(ext) ? '' : ext))
    .split(/[-_\s]+/u)
    .map((t) => t.trim())
    .filter((t) => t && !slugTokenDropped(t));
  const joined = text(tokens.slice(0, 12).join(' '));
  return joined && /[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(joined) ? joined : null;
}

/**
 * Build a `source: 'partner_input'` anchor for an unresolved partner `get_offers` call from `partnerText`
 * ({ brand, title, variant_title }), optional `partnerUrl` (deriving title words from `/products/<handle>` only when
 * `partnerText` lacks a title, and stripping query/hash from `url`), and optional `partnerGtin`.
 * Returns null when no usable title can be formed.
 */
function anchorFromPartnerInput({ partnerText = null, partnerUrl = null, partnerGtin = null } = {}) {
  const pt = isObj(partnerText) ? partnerText : {};
  const cleanUrl = stripUrlQueryAndHash(partnerUrl);
  const host = cleanUrl ? hostOf(cleanUrl) : null;
  const title = text(pt.title) || productSlugWordsFromUrl(partnerUrl);
  if (!title) return null;
  return {
    source: 'partner_input',
    host,
    url: cleanUrl,
    title,
    variant_title: text(pt.variant_title),
    brand: text(pt.brand),
    price: null,
    currency: null,
    image_url: null,
    gtin: id(partnerGtin),
    product_id: null,
    variant_id: null,
  };
}

module.exports = {
  anchorFromServedOffers, anchorOfferOf, anchorFromPartnerInput, productSlugWordsFromUrl, stripUrlQueryAndHash, hostOf,
  // The Listing bounds, for the catalog candidates too.
  capText: (v) => text(v), capUrl: httpsUrl, capId: id, MAX_TEXT, MAX_URL, MAX_ID,
};
