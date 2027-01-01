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
const SHOPIFY_VARIANT_GID_RE = /^gid:\/\/shopify\/ProductVariant\/(\d{1,24})$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max = MAX_TEXT) => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
};
const id = (v) => {
  if (!(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) return null;
  const t = String(v).trim();
  if (!t || t.length > MAX_ID || /[\s\u0000-\u001f\u007f]/.test(t)) return null;
  const low = t.toLowerCase();
  if (low === 'default' || low.endsWith('-default') || low.endsWith('::canonical')) return null;
  return t;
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

/**
 * Inspect `?variant=` on a URL or URL-shaped variant ID.
 * Returns `{ variantId: null, invalid: false }` when no `variant` parameter is present,
 * `{ variantId: '<id>', invalid: false }` when a single valid `variant` is present without `selling_plan`,
 * or `{ variantId: null, invalid: true }` on `selling_plan`, blank `variant=`, or conflicting `variant=` values.
 */
function inspectUrlVariant(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    return { variantId: null, invalid: false };
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { variantId: null, invalid: true };
  }
  let u;
  try {
    u = new URL(value.trim(), 'https://variant.invalid');
  } catch {
    return { variantId: null, invalid: true };
  }
  for (const [k] of u.searchParams.entries()) {
    if (k.trim().toLowerCase() === 'selling_plan') {
      return { variantId: null, invalid: true };
    }
  }
  const found = [];
  let sawVariantParam = false;
  for (const [k, rawVal] of u.searchParams.entries()) {
    if (k.trim().toLowerCase() !== 'variant') continue;
    sawVariantParam = true;
    const clean = id(rawVal);
    if (!clean) return { variantId: null, invalid: true };
    found.push(clean);
  }
  if (!sawVariantParam) return { variantId: null, invalid: false };
  const normalized = [...new Set(found.map((v) => comparableVariantKey(v)).filter(Boolean))];
  if (normalized.length !== 1) return { variantId: null, invalid: true };
  return { variantId: normalized[0], invalid: false };
}

function comparableVariantKey(raw) {
  const clean = id(raw);
  if (!clean) return null;
  const gid = SHOPIFY_VARIANT_GID_RE.exec(clean);
  if (gid) return gid[1];
  if (clean.includes('variant=')) {
    const parsed = inspectUrlVariant(clean);
    return parsed.invalid ? null : parsed.variantId;
  }
  return clean;
}

/** The variant title of the offer's own variant, from the variant options it lists, when it names one. */
function variantTitleOf(offer, source, spec, variantId) {
  const direct = text(offer.variant_title) || text(source.variant_title) || text(spec.variant_title);
  if (direct) return direct;
  const key = comparableVariantKey(variantId);
  if (!key || !Array.isArray(offer.variants)) return null;
  const match = offer.variants.find((v) => isObj(v) && comparableVariantKey(v.variant_id || v.id) === key);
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
  const url = [offer.url, offer.product_url, source.canonical_url, source.destination_url].map(httpsUrl).find(Boolean) || null;
  const host = [url, source.domain, offer.merchant_domain].map(hostOf).find(Boolean) || null;
  const isFallbackVariant = typeof source.variant_match === 'string' && source.variant_match.trim().toLowerCase() !== 'exact';
  const urlVar = url ? inspectUrlVariant(url) : { variantId: null, invalid: false };
  const variantId = (!isFallbackVariant ? id(source.variant_id) : null)
    || id(spec.variant_id)
    || (!isFallbackVariant ? id(offer.variant_id) : null)
    || (!urlVar.invalid ? urlVar.variantId : null);
  const price = typeof offer.price === 'number' && Number.isFinite(offer.price) && offer.price > 0 ? offer.price : null;
  const currency = typeof offer.currency === 'string' && /^[A-Z]{3}$/.test(offer.currency.trim().toUpperCase())
    ? offer.currency.trim().toUpperCase() : null;
  return {
    source: 'pivota_catalog',
    host,
    url,
    title: text(source.title) || text(offer.title) || text(offer.product_title),
    variant_title: variantTitleOf(offer, source, spec, variantId),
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
 * Derive a bounded catalog anchor from withheld or seller-refused local offers when no local offer survived
 * serving filters (e.g. local seller failed live verification, carried a foreign currency, or was refused by
 * seller admission). Never carries a foreign-currency price into a declared market's price comparisons.
 */
function anchorFromFallbackOffers(offers, { productId = null, marketCurrency = null } = {}) {
  const objects = (Array.isArray(offers) ? offers : []).filter(isObj);
  if (!objects.length) return null;
  const targetCurrency = typeof marketCurrency === 'string' && /^[A-Z]{3}$/.test(marketCurrency.trim().toUpperCase())
    ? marketCurrency.trim().toUpperCase()
    : null;
  for (const offer of objects) {
    const built = anchorFromServedOffers([offer], {}, { productId });
    if (!built || !built.title) continue;
    if (targetCurrency && built.currency && built.currency !== targetCurrency) {
      return { ...built, price: null, currency: null };
    }
    return built;
  }
  return null;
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
 * `partnerText` lacks a title, preserving a single valid `?variant=` pin in `variant_id`, and stripping query/hash
 * from `url`), and optional `partnerGtin`. Returns null when `partnerUrl` has conflicting/subscription variant params
 * or when no usable title can be formed.
 */
function anchorFromPartnerInput({ partnerText = null, partnerUrl = null, partnerGtin = null } = {}) {
  const pt = isObj(partnerText) ? partnerText : {};
  const urlVar = partnerUrl != null ? inspectUrlVariant(partnerUrl) : { variantId: null, invalid: false };
  if (urlVar.invalid) return null;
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
    variant_id: urlVar.variantId,
  };
}

/**
 * Build a bounded `source: 'pivota_catalog'` anchor directly from a resolved local catalog product record
 * (e.g. `catalog_products` by `sig_*`) when `offers.resolve` returned zero local offers.
 * Carries product identity only (never stale commercial price/currency) and fails closed on suppressed records.
 */
function anchorFromCatalogProduct(ref, { productId = null, variantId = null } = {}) {
  if (!isObj(ref)) return null;
  if (ref.suppression_reason || ref.suppressed_at || ref.signature_serving_eligible === false) return null;
  if (productId && ref.pivota_signature_id && productId !== ref.pivota_signature_id) return null;
  const title = text(ref.title) || text(ref.catalog_title);
  if (!title) return null;
  const payload = isObj(ref.product_payload) ? ref.product_payload : {};
  const seedData = isObj(payload.seed_data) ? payload.seed_data : {};
  // An offerless product lookup resolves the parent only. The request is
  // never evidence for a selected option, nor is a list of sibling variants.
  const snapshot = isObj(seedData.snapshot) ? seedData.snapshot : {};
  const carriers = [ref, payload, seedData, snapshot];
  const urls = carriers.flatMap(row => [row.canonical_url, row.destination_url, row.pivota_canonical_url, row.product_url]);
  const url = urls.map(httpsUrl).find(Boolean) || null;
  const host = url ? hostOf(url) : null;
  const selected = new Set();
  for (const raw of urls) {
    if (!raw) continue;
    const pin = inspectUrlVariant(raw);
    if (pin.invalid || !host || !httpsUrl(raw) || hostOf(raw) !== host) return null;
    // Tracking queries may differ. Every page must still identify the same listing.
    const page = new URL(raw);
    if (page.username || page.password || page.port
        || page.pathname.replace(/\/+$/, '') !== new URL(url).pathname.replace(/\/+$/, '')) return null;
    if (pin.variantId) selected.add(pin.variantId);
  }
  for (const row of carriers) {
    for (const raw of [row.variant_id, row.source_variant_id, row.shopify_variant_id, row.variantId]) {
      if (raw == null) continue;
      const key = comparableVariantKey(raw);
      if (!key) return null;
      selected.add(key);
    }
  }
  if (selected.size > 1) return null;
  const [selectedId = null] = selected;
  if (variantId && (!host || !selectedId || comparableVariantKey(variantId) !== selectedId)) return null;
  return {
    source: 'pivota_catalog',
    host,
    url,
    title,
    variant_title: text(ref.variant_title) || text(payload.variant_title),
    brand: text(ref.brand) || text(ref.catalog_brand),
    price: null,
    currency: null,
    image_url: httpsUrl(ref.image_url) || httpsUrl(ref.catalog_image_url),
    gtin: id(ref.gtin) || id(payload.gtin) || id(payload.barcode) || id(seedData.gtin) || id(seedData.barcode),
    product_id: id(ref.pivota_signature_id) || id(ref.product_id) || id(productId),
    variant_id: selectedId,
  };
}

module.exports = {
  anchorFromServedOffers, anchorFromFallbackOffers, anchorFromCatalogProduct, anchorOfferOf, anchorFromPartnerInput, productSlugWordsFromUrl, stripUrlQueryAndHash, hostOf,
  inspectUrlVariant, comparableVariantKey,
  // The Listing bounds, for the catalog candidates too.
  capText: (v) => text(v), capUrl: httpsUrl, capId: id, MAX_TEXT, MAX_URL, MAX_ID,
};
