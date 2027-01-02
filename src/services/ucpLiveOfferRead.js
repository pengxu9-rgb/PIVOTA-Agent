'use strict';

/*
 * LIVE OFFER READ through the merchant's own UCP catalog (get_offers, decision time).
 *
 * WHY. An offer's price and stock come from our stored crawl. The `get_offers` contract already defines
 * `stock_verified` / `merchant_price_verified` as "Pivota asked the MERCHANT'S own storefront moments ago",
 * and on 2026-10-14 every live offer carried null for both. Shopify stores now serve `lookup_catalog` on
 * their per-store UCP endpoint (`/api/ucp/mcp`, discovered from `/.well-known/ucp`): one call takes up to 10
 * `gid://shopify/ProductVariant/<n>` ids and answers exactly those variants, priced for
 * `context.address_country`, with `availability.available`. 20-store probe 2026-10-14: ~0.8s per call.
 *
 * WHAT IT DOES, per offer this answer returns (at most `maxOffers`, inside `budgetMs`):
 *   - the offer's own variant (execution_spec.variant_id, a numeric Shopify id) plus, when the offer lists
 *     `variants` (one offer per seller listing, pivota-backend #2622), up to 9 more, in ONE lookup;
 *   - for the buyer's DECLARED market only (no market: nothing is read; an undeclared buyer has no price);
 *   - and it trusts the answer only in the market's currency. A store that does not sell to the buyer's
 *     country answers in its own currency without saying so (us.laneige.com: USD for SG and GB; GB on
 *     fentybeauty.com: USD), so a currency mismatch is "this merchant does not price for you", never a price.
 *
 * OUTCOMES (`offer.live_read.status`):
 *   verified          price + stock from the merchant; offer price/currency/in_stock replaced by the live
 *                     values, both flags true, expected_item_total set (the handoff contract: abort if the
 *                     merchant's checkout shows a different total).
 *   currency_mismatch the merchant answered another currency for this market: merchant_price_verified=false,
 *                     price untouched (the stored price may still be an honest referral price elsewhere).
 *   variant_gone      the merchant does not return this variant: stock_verified=false, in_stock=false.
 *   not_ucp / error / timeout / skipped   nothing learned: flags untouched (null = we did not check).
 *
 * MODES (env UCP_LIVE_OFFER_READ): off (default) | shadow | enforce. Shadow reads and LOGS what enforce
 * would have changed (event `get_offers_ucp_live_read`), and returns the offers untouched, so agreement
 * between our stored offers and the merchants can be measured in production before any answer changes.
 *
 * NOT STORED. Results live only in this response and a seconds-long in-memory memo (request coalescing);
 * nothing is written back. Pivota stores its own judgement and reads merchant facts live (2026-10-14).
 */

const { currencyExponent, majorUnitsOf, isRestatedProductId } = require('./merchantVariantSource');
const { createHash } = require('node:crypto');
const { unwrapToolPayload } = require('./ucpBuyerAgentClient');
// The epoch ms a UCP lookup answer arrived (createLookupCore), carried on the payload object.
const UCP_ANSWERED_AT = Symbol.for('pivota.ucp.answeredAtMs');
const recallProjection = require('./recallProjection');

const { currencyForBuyerRegion } = require('../auroraBff/buyerRegion');
const { priceVerificationLogEnabled } = require('../observability/priceVerificationFacts');

const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ENFORCE: 'enforce' });
const STATUS = Object.freeze({
  VERIFIED: 'verified',
  CURRENCY_MISMATCH: 'currency_mismatch',
  VARIANT_GONE: 'variant_gone',
  NOT_UCP: 'not_ucp',
  ERROR: 'error',
  TIMEOUT: 'timeout',
  SKIPPED: 'skipped',
});
const MAX_IDS_PER_LOOKUP = 10;

// LOG-ONLY: the HTTP status a failed discovery or lookup answered (a 429 is not just `lookup_failed`), kept
// BESIDE the read and never in it, so nothing that builds an answer (or the PDP cache's record) can see it.
// Logged as `http_status` under PRICE_VERIFICATION_LOG only.
const readHttpStatus = new WeakMap();
function withHttpStatus(read, e) {
  const s = e && Number(e.status);
  if (Number.isInteger(s) && s >= 100 && s <= 599) readHttpStatus.set(read, s);
  return read;
}
function httpStatusLogField(read) {
  return read && readHttpStatus.has(read) && priceVerificationLogEnabled() ? { http_status: readHttpStatus.get(read) } : {};
}

function readMode(env = process.env, key = 'UCP_LIVE_OFFER_READ') {
  const v = String(env[key] || '').trim().toLowerCase();
  return v === MODES.SHADOW || v === MODES.ENFORCE ? v : MODES.OFF;
}

function str(v) {
  return v == null ? '' : String(v).trim();
}

/**
 * A Shopify product handle in the one form both sides of a "same product" check are compared in:
 * percent-decoded, NFC, lowercased; letters, marks and digits of any script, `-` and `_`. KR/JP stores
 * name products in Hangul/kana, and their page URLs carry the handle percent-encoded. No captured
 * lookup_catalog answer shows which form its `handle` takes, so the URL's handle and the merchant's
 * answer both pass through here and either form compares equal. Anything else is null (no handle).
 */
function normalizeProductHandle(raw) {
  let h = str(raw);
  try {
    h = decodeURIComponent(h);
  } catch {
    return null; // a malformed escape names no handle
  }
  h = h.normalize('NFC').toLowerCase();
  return /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$/u.test(h) ? h : null;
}

/**
 * The product handle a store page URL names: /products/<handle>, under an optional Markets locale
 * (/ko, /en-us, /zh-hant) and an optional /collections/<c>, with a `.json`/`.js` suffix dropped. Only
 * the path is read (a query string never matters). Any other path names no product: null.
 */
function productHandleFromUrl(url) {
  let path;
  try {
    path = new URL(str(url)).pathname;
  } catch {
    return null; // not a url
  }
  const m = path.match(/^(?:\/[a-z]{2}(?:-(?:[a-z]{2}|[a-z]{4}))?)?(?:\/collections\/[^/]+)?\/products\/([^/]+?)(?:\.json|\.js)?\/?$/i);
  return m ? normalizeProductHandle(m[1]) : null;
}

function numericVariantId(v) {
  const s = str(v);
  const m = /^(?:gid:\/\/shopify\/ProductVariant\/)?(\d{6,20})$/.exec(s);
  if (m) return m[1];
  return urlNamedVariantId(s);
}

/**
 * The Shopify variant a URL-SHAPED id names through `variant=N`, or null. Stored seed entries routinely
 * carry the JSON-LD offer `@id` as their `variant_id` (`/products/<handle>?variant=45253610242298#offer`),
 * so a reader that took only a gid or bare digits never saw those variants: the offer's options came
 * back unread (price null after a live-verified swap, gw#2451's golden cross-test) and a named variant
 * never matched its offer. The rules are pivota-backend's `url_named_variant_id`
 * (services/handover_variant_identity.py, #2627), so both sides name the same variant:
 *   - every `variant=` value is ASCII digits (here also 6-20 of them, as the bare form), and exactly one
 *     distinct value, or the URL names nothing;
 *   - a `selling_plan` makes it a SUBSCRIPTION offer of the variant, priced at the plan: nothing.
 */
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const EXPLICIT_PORT_RE = /^https?:\/\/[^/?#]+:\d+/i;
const TRAILING_BRACKETS_RE = /(?:\[[^\]]*\])+$/;
const SELECTOR_KEY_SEP_RE = /[\s_+-]+/g;
const FIELD_KEY_SEP_RE = /[\s_-]+/g;
const FRAGMENT_SPLIT_RE = /[&#;?!,/]+/;
const FRAGMENT_KEY_TRIM_RE = /^[ \t\r\n"'{}()]+|[ \t\r\n"'{}()]+$/g;
const OPTION_INDEX_KEY_RE = /^options?\d*$/;
// Same selector rules as handover_variant_identity.py.
const EXPLICIT_UNSUPPORTED_SELECTOR_KEYS = new Set([
  'sellingplan', 'sellingplanid',
  'optionvalue', 'optionvalues', 'optionvalueid', 'optionvalueids',
  'selectedoption', 'selectedoptions',
  'vid', 'var',
  'color', 'colour', 'shade', 'size', 'finish', 'scent', 'flavor', 'flavour',
  'style', 'pack', 'bundle', 'quantity', 'qty', 'plan',
  'locale', 'region', 'countrycode', 'currencycode', 'marketcode',
  'shop', 'store', 'domain', 'merchant', 'seller', 'handle', 'producthandle',
]);
const FOREIGN_BARE_COUNTRY_PREFIXES = new Set([
  'AT', 'AU', 'BE', 'BR', 'CA', 'CH', 'CN', 'DE', 'DK', 'ES', 'EU', 'FR',
  'GB', 'HK', 'IE', 'IN', 'IT', 'JP', 'KR', 'MX', 'NL', 'NO', 'NZ', 'PL',
  'SE', 'SG', 'TW', 'UK', 'US',
]);
const NON_SELECTOR_VARIANT_KEYS = new Set([
  'hasvariant', 'isvariant', 'solevariant', 'namedvariant',
  'variantmatch', 'variantcount', 'variants',
  'varianttitle', 'variantname', 'variantlabel',
  'variantsku', 'varianturl', 'variantprice', 'variantinstock',
  'variantoptions', 'variantattributes', 'variantidprovenance',
  'variantimage', 'variantimages', 'variantaliases',
  'defaultvariant', 'defaultvariantid',
]);
const EXCLUDED_SKU_META_KEYS = new Set([
  'skustate', 'skusha256', 'livelookupskusha256',
  'skupayload', 'skualiases', 'skucount', 'hassku', 'skuprefix', 'skusource',
]);
const MEDIA_URL_WORDS = [
  'image', 'img', 'thumb', 'avatar', 'logo', 'icon', 'photo',
  'media', 'video', 'poster', 'swatch', 'banner', 'gallery', 'favicon',
];
const EXCLUDED_INTERNAL_URL_KEYS = new Set([
  'affiliateurl', 'redirecturl', 'trackingurl', 'clickurl',
  'pivotacanonicalurl', 'pivotaurl', 'webhookurl', 'callbackurl',
  'apiurl', 'endpointurl', 'mcpurl', 'wellknownurl',
  'carturl', 'checkouturl', 'utmurl',
]);
const FORBIDDEN_PLAN_OPTION_KEYS = new Set([
  'sellingplan', 'sellingplanid', 'sellingplanname', 'sellingplangroup',
  'sellingplangroupid', 'sellingplanallocations',
  'optionid', 'optionids', 'selectedoptionid', 'selectedoptionids',
  'optionvalue', 'optionvalues', 'optionvalueid', 'optionvalueids',
  'selectedoptionvalues', 'subscriptionplan', 'subscriptionplanid',
]);
const HANDLE_KEYS = new Set(['handle', 'producthandle', 'slug', 'productslug', 'urlhandle', 'shopifyhandle']);
const MARKET_KEYS = new Set(['market', 'country', 'countrycode', 'addresscountry']);
const CURRENCY_KEYS = new Set(['currency', 'pricecurrency', 'currencycode', 'expectedcurrency']);
const PRODUCT_ID_KEYS = new Set([
  'externalproductid', 'productid', 'shopifyproductid', 'sourceproductid',
  'attachedproductkey', 'catalogproductkey',
]);
const GTIN_KEYS = new Set(['gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14', 'barcode', 'upc', 'ean']);
const SELLER_META_KEYS = new Set([
  'seller', 'merchant', 'shop', 'store', 'vendor',
  'sellerid', 'merchantname', 'sellername', 'shopname', 'storename', 'merchantdisplayname',
]);
const NESTED_EVIDENCE_KEYS = new Set(['variantattributes', 'attributes', 'selectedvariant', 'product', 'offer', 'context']);

function normFieldKey(key) {
  return String(key || '').trim().toLowerCase().replace(FIELD_KEY_SEP_RE, '');
}

function cleanGtinToken(value) {
  if (value == null) return { valid: true, token: null };
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return { valid: false, token: null };
  const text = String(value).trim();
  if (!text) return { valid: true, token: null };
  const compact = text.replace(/[ -]/g, '');
  if (/^(?:[0-9]{8}|[0-9]{12,14})$/.test(compact)) return { valid: true, token: compact.padStart(14, '0') };
  return { valid: true, token: text };
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isNonEmptyValue(v) {
  if (v == null || v === false) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

function isSkuKey(key) {
  const nk = normFieldKey(key);
  if (!nk || EXCLUDED_SKU_META_KEYS.has(nk)) return false;
  return nk === 'sku' || nk === 'skuid' || nk === 'skucode' || nk === 'skunumber' || nk === 'skukey'
    || nk.endsWith('sku') || nk.endsWith('skuid') || nk.endsWith('skucode') || nk.endsWith('skunumber');
}

function isSkuListKey(key) {
  const nk = normFieldKey(key);
  return nk === 'skus' || nk === 'skuids';
}

function isVariantSelectorListKey(key, { allowDefault = false, isOption = false } = {}) {
  const nk = normFieldKey(key);
  if (!nk) return false;
  if (nk === 'selectedvariantids' || nk === 'selectedvariants') return true;
  return (isOption || allowDefault) && (nk === 'variantids' || nk.endsWith('variantids'));
}

function isVariantSelectorKey(key, { allowDefault = false, isOption = false } = {}) {
  const nk = normFieldKey(key);
  if (!nk) return false;
  if (isOption && nk === 'id') return true;
  if (allowDefault && (nk === 'defaultvariant' || nk === 'defaultvariantid')) return true;
  if (nk === 'variant' || nk === 'variantid' || nk === 'selectedvariant'
      || nk === 'selectedvariantid' || nk === 'buyerselectedvariant') return true;
  if (NON_SELECTOR_VARIANT_KEYS.has(nk)) return false;
  return nk.endsWith('variantid') || nk.endsWith('variant');
}

function isProductUrlKey(key) {
  const nk = normFieldKey(key);
  if (!nk || EXCLUDED_INTERNAL_URL_KEYS.has(nk) || MEDIA_URL_WORDS.some((w) => nk.includes(w))) return false;
  return nk === 'url' || nk === '@id' || nk === 'href' || nk === 'link'
    || nk === 'permalink' || nk === 'canonical' || nk === 'destination' || nk === 'uri'
    || nk.endsWith('url') || nk.endsWith('href') || nk.endsWith('link')
    || nk.endsWith('permalink') || nk.endsWith('uri');
}

function isProductUrlListKey(key) {
  const nk = normFieldKey(key);
  if (!nk || MEDIA_URL_WORDS.some((w) => nk.includes(w))) return false;
  return nk === 'urls' || nk === 'links' || nk === 'permalinks' || nk === 'uris'
    || nk.endsWith('urls') || nk.endsWith('links') || nk.endsWith('permalinks');
}

function isHostKey(key, { includeMerchantId = true } = {}) {
  const nk = normFieldKey(key);
  if (!nk || nk === 'myshopifydomain') return false;
  if (includeMerchantId && nk === 'merchantid') return true;
  return nk === 'domain' || nk === 'host' || nk === 'hostname' || nk === 'origin'
    || nk.endsWith('domain') || nk.endsWith('host');
}

function hasUnsafeRawUrlPath(text) {
  if (text.includes('\\') || EXPLICIT_PORT_RE.test(text)) return true;
  const body = text.split('#', 1)[0].split('?', 1)[0];
  let rawPath = body;
  const schemeIdx = body.indexOf('://');
  if (schemeIdx >= 0) {
    const afterScheme = body.slice(schemeIdx + 3);
    const slashIdx = afterScheme.indexOf('/');
    rawPath = slashIdx >= 0 ? afterScheme.slice(slashIdx) : '';
  }
  if (rawPath.includes('//')) return true;
  return rawPath.split('/').some((seg) => seg === '.' || seg === '..');
}

function safeUnquote(text) {
  return String(text).replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq.replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

function decodeUrlVariants(text, maxPasses = 5) {
  const out = [];
  const seen = new Set();
  const add = (s) => {
    if (!seen.has(s)) { seen.add(s); out.push(s); }
    const nfkc = s.normalize('NFKC');
    if (!seen.has(nfkc)) { seen.add(nfkc); out.push(nfkc); }
  };
  let cur = text;
  add(cur);
  for (let i = 0; i < maxPasses; i += 1) {
    const nxt = safeUnquote(cur);
    if (nxt === cur) break;
    add(nxt);
    cur = nxt;
  }
  return out;
}

function normalizeSelectorKey(rawKey) {
  return String(rawKey || '').normalize('NFKC').trim().toLowerCase()
    .replace(TRAILING_BRACKETS_RE, '')
    .replace(SELECTOR_KEY_SEP_RE, '');
}

function isUnsupportedSelectorNorm(norm, { includeVariant = false } = {}) {
  if (!norm) return false;
  if (norm === 'variant') return includeVariant;
  if (norm.includes('variant') || norm.includes('sku')) return true;
  if (norm.includes('sellingplan') || norm.includes('subscription')
      || norm.includes('optionvalue') || norm.includes('selectedoption')) return true;
  if (OPTION_INDEX_KEY_RE.test(norm)) return true;
  return EXPLICIT_UNSUPPORTED_SELECTOR_KEYS.has(norm);
}

function fragmentKeyMatches(left, { includeVariant = true, extraKeys = null } = {}) {
  const cleaned = String(left || '').replace(FRAGMENT_KEY_TRIM_RE, '');
  if (!cleaned) return null;
  const candidates = [cleaned];
  if (/\s/.test(cleaned)) {
    const tokens = cleaned.split(/\s+/);
    const tail = tokens[tokens.length - 1].replace(FRAGMENT_KEY_TRIM_RE, '');
    if (tail) candidates.push(tail);
  }
  for (const cand of candidates) {
    const norm = normalizeSelectorKey(cand);
    if (isUnsupportedSelectorNorm(norm, { includeVariant })) return norm;
    if (extraKeys && extraKeys.has(norm)) return norm;
  }
  return null;
}

function hasSelectorFragment(fragment, selectors = null) {
  if (fragment == null) return false;
  let raw = String(fragment);
  if (raw.startsWith('#')) raw = raw.slice(1);
  if (!raw) return false;
  const selectorKeys = selectors ? new Set(Object.keys(selectors)) : null;
  for (const form of decodeUrlVariants(raw)) {
    if (CONTROL_CHAR_RE.test(form)) return true;
    if (form.includes('/')) {
      const segments = form.split('/');
      for (let i = 0; i < segments.length - 1; i += 1) {
        if (segments[i + 1].trim() && fragmentKeyMatches(segments[i], { includeVariant: true })) {
          return true;
        }
      }
    }
    for (const part of form.split(FRAGMENT_SPLIT_RE)) {
      if (!part) continue;
      for (const sep of ['=', ':']) {
        const idx = part.indexOf(sep);
        if (idx < 0) continue;
        const left = part.slice(0, idx);
        const right = part.slice(idx + 1);
        if (fragmentKeyMatches(left, { includeVariant: true })) return true;
        if (selectorKeys) {
          const matchedSel = fragmentKeyMatches(left, { includeVariant: false, extraKeys: selectorKeys });
          if (matchedSel && selectorKeys.has(matchedSel)) {
            const expected = selectors[matchedSel];
            const val = right.replace(/\+/g, ' ').replace(FRAGMENT_KEY_TRIM_RE, '').toUpperCase();
            if (!expected || val !== expected.toUpperCase()) return true;
          }
        }
        if (right.includes('=') || right.includes(':')) {
          for (const sub of right.split(FRAGMENT_SPLIT_RE)) {
            for (const subSep of ['=', ':']) {
              const subIdx = sub.indexOf(subSep);
              if (subIdx >= 0 && fragmentKeyMatches(sub.slice(0, subIdx), { includeVariant: true })) {
                return true;
              }
            }
          }
        }
      }
    }
  }
  return false;
}

function unsupportedSelector(key) {
  if (typeof key !== 'string') return true;
  for (const form of decodeUrlVariants(key)) {
    if (CONTROL_CHAR_RE.test(form) || hasSelectorFragment(form)) return true;
    for (const candidate of [form, form.replace(/\+/g, ' ')]) {
      if (isUnsupportedSelectorNorm(normalizeSelectorKey(candidate), { includeVariant: false })) return true;
    }
  }
  return false;
}

function inspectUrlQuery(rawQuery, { expectedVariant = null, selectors = null } = {}) {
  if (!rawQuery) return { ok: true, variants: [] };
  const variants = [];
  const selectorKeys = selectors ? new Set(Object.keys(selectors)) : null;
  for (const ampPair of rawQuery.split('&')) {
    if (!ampPair) continue;
    const semicolonParts = ampPair.split(';');
    const hasSemicolon = semicolonParts.length > 1;
    for (const pair of semicolonParts) {
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      const hasEq = eqIdx >= 0;
      const rawK = hasEq ? pair.slice(0, eqIdx) : pair;
      const rawV = hasEq ? pair.slice(eqIdx + 1) : '';
      const keyForms = decodeUrlVariants(rawK);
      const valForms = hasEq ? decodeUrlVariants(rawV) : [''];
      if (keyForms.some((f) => CONTROL_CHAR_RE.test(f)) || valForms.some((f) => CONTROL_CHAR_RE.test(f))) {
        return { ok: false, variants: [] };
      }
      if (hasSelectorFragment(rawK, selectors)) return { ok: false, variants: [] };
      if (rawK !== 'variant' && hasSelectorFragment(pair, selectors)) return { ok: false, variants: [] };
      let isVariantKey = false;
      let matchedSelector = null;
      for (const form of keyForms) {
        for (const candidate of [form, form.replace(/\+/g, ' ')]) {
          const norm = normalizeSelectorKey(candidate);
          if (isUnsupportedSelectorNorm(norm, { includeVariant: false })) return { ok: false, variants: [] };
          if (norm === 'variant') isVariantKey = true;
          else if (selectorKeys && selectorKeys.has(norm)) matchedSelector = norm;
        }
      }
      if (isVariantKey) {
        if (hasSemicolon || !hasEq || rawK !== 'variant' || !/^[0-9]+$/.test(rawV)) {
          return { ok: false, variants: [] };
        }
        if (expectedVariant !== null && rawV !== expectedVariant) return { ok: false, variants: [] };
        variants.push(rawV);
      } else if (matchedSelector !== null) {
        if (hasSemicolon || !hasEq) return { ok: false, variants: [] };
        const expected = selectors[matchedSelector];
        const decodedV = safeUnquote(rawV.replace(/\+/g, ' ')).trim().toUpperCase();
        if (!expected || decodedV !== expected.toUpperCase()) return { ok: false, variants: [] };
      }
    }
  }
  return { ok: true, variants };
}

function urlNamedVariantId(raw) {
  const s = str(raw);
  if (!s.includes('variant=')) return null;
  // The WHATWG parser silently strips tab/newline inside a URL (`?variant=4525\n3610242298` would parse
  // here and not in Python's urlparse): a control character names nothing, on both sides.
  if (CONTROL_CHAR_RE.test(s)) return null;
  let parsed;
  try {
    parsed = new URL(s, 'https://variant.invalid');
  } catch {
    return null;
  }
  if (hasSelectorFragment(parsed.hash || '')) return null;
  const { ok, variants: values } = inspectUrlQuery(parsed.search.slice(1));
  if (!ok || !values.length) return null;
  const distinct = [...new Set(values)];
  return distinct.length === 1 && /^\d{6,20}$/.test(distinct[0]) ? distinct[0] : null;
}

function variantGid(numericId) {
  return `gid://shopify/ProductVariant/${numericId}`;
}

function hostOf(offer) {
  const spec = (offer && offer.execution_spec) || {};
  const raw = str(spec.merchant_domain) || str(offer && offer.merchant_id);
  const host = raw.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : null;
}

/**
 * The ids one lookup asks for: the offer's own variant first, then listed options, at most 10, numeric
 * only. NONE when the offer names no numeric variant of its own: the first listed option is another
 * shade, and pricing the offer from it would stamp a different variant's price and stock as verified.
 */
/**
 * The product page a URL-SHAPED variant id itself names (`/products/<h>?variant=N#offer`), or null for a
 * bare or gid id. A relative id is read against a placeholder origin: only its path matters.
 */
function variantIdProductHandle(id) {
  const s = str(id);
  if (!s.includes('/products/')) return null;
  try {
    return productHandleFromUrl(new URL(s, 'https://variant.invalid').href);
  } catch {
    return null;
  }
}

/**
 * May this live answer price a variant stored under `id`? Only an answer for the SAME product page the
 * read's own variant was answered under (`ownHandle`), and never for an id whose own URL names another
 * product's page. A merchant answers any variant number it has, whichever product it belongs to: matched by
 * number alone, an option stored as another product's offer @id took that product's price (controller
 * review of #2453). No handle on either side: not this product's, by default.
 */
function liveAnswerIsSameProduct(live, id, ownHandle) {
  if (!live || !ownHandle || live.handle !== ownHandle) return false;
  const named = variantIdProductHandle(id);
  return !named || named === ownHandle;
}

/**
 * The product handle of a product's own STORE page, or null: only a URL on the merchant host `productHost`
 * reads (www.-insensitive). Pivota's own product URL (`agent.pivota.cc/products/sig_x`) names a Pivota id,
 * not the store's handle; read as the page it would refuse every merchant answer (review of #2453).
 */
function productPageHandle(product) {
  const host = productHost(product);
  if (!host) return null;
  const bare = (h) => String(h || '').toLowerCase().replace(/^www\./, '');
  for (const key of ['destination_url', 'external_redirect_url', 'source_url', 'merchant_canonical_url', 'canonical_url']) {
    const raw = str(product && product[key]);
    let urlHost = '';
    try {
      urlHost = new URL(raw).hostname;
    } catch {
      continue;
    }
    if (bare(urlHost) !== bare(host)) continue;
    const handle = productHandleFromUrl(raw);
    if (handle) return handle;
  }
  return null;
}

/** The product handle of the store page a FLAGGED offer points at (its seed's canonical/destination url). */
function flaggedOfferHandle(offer) {
  const src = (offer && offer.source) || {};
  for (const raw of [src.canonical_url, src.destination_url, offer && offer.url]) {
    const handle = productHandleFromUrl(raw);
    if (handle) return handle;
  }
  return null;
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;
const LOCALE_COUNTRY_PREFIX_RE = /^\/([a-z]{2})(?:-([a-z]{2}|[a-z]{4}))?(?:\/|$)/i;

function bareHost(raw) {
  if (typeof raw !== 'string') return null;
  const h = raw.trim().toLowerCase();
  if (!HOST_LABEL_RE.test(h)) return null;
  const stripped = h.replace(/^www\./, '');
  return HOST_LABEL_RE.test(stripped) ? stripped : null;
}

function localeCountryFromPath(pathname) {
  const m = LOCALE_COUNTRY_PREFIX_RE.exec(str(pathname));
  if (!m) return null;
  if (m[2] && m[2].length === 2) return m[2].toUpperCase();
  if (!m[2]) {
    const first = m[1].toUpperCase();
    if (FOREIGN_BARE_COUNTRY_PREFIXES.has(first)) return first;
  }
  return null;
}

function validReferralEndpoint(endpoint, expectedBare) {
  if (typeof endpoint !== 'string') return false;
  const text = endpoint.trim();
  if (!text || CONTROL_CHAR_RE.test(text) || hasUnsafeRawUrlPath(text)) return false;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port
    && bareHost(parsed.hostname) === expectedBare;
}

function cleanSkuToken(value) {
  if (value == null) return { valid: true, token: null };
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return { valid: false, token: null };
  const token = String(value).trim();
  if (!token) return { valid: true, token: null };
  if (token.length > 512 || Array.from(token).length > 256 || /[\ud800-\udfff]/u.test(token)
      || CONTROL_CHAR_RE.test(token) || /[/?:]/.test(token) || hasSelectorFragment(token)) {
    return { valid: false, token: null };
  }
  return { valid: true, token };
}

function looksUrlLike(raw, gid) {
  return Boolean(raw && raw !== gid && /[/?:]/.test(raw));
}

function rawUrlMentionsVariant(raw, id) {
  if (typeof raw !== 'string' || !/[/?#]/.test(raw)) return false;
  try {
    const parsed = new URL(raw.trim(), 'https://variant.invalid');
    for (const blob of [parsed.search.slice(1), parsed.hash.slice(1)]) {
      if (!blob) continue;
      for (const form of decodeUrlVariants(blob)) {
        const sp = new URLSearchParams(form.replace(/;/g, '&'));
        for (const [key, value] of sp) {
          if (normFieldKey(key).includes('variant') && value.trim() === id) return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function validReferralUrl(raw, { bare, handle, id, country, currency, baseUrl, allowRelative = false, checkVariantMatch = true }) {
  if (typeof raw !== 'string') return false;
  const text = raw.trim();
  if (!text || CONTROL_CHAR_RE.test(text) || hasUnsafeRawUrlPath(text)) return false;
  let page;
  try {
    page = allowRelative ? new URL(text, baseUrl) : new URL(text);
  } catch {
    return false;
  }
  const selectors = { country, market: country, currency };
  const pathCountry = localeCountryFromPath(page.pathname);
  if (page.protocol !== 'https:' || page.username || page.password || page.port
      || bareHost(page.hostname) !== bare || productHandleFromUrl(page.href) !== handle
      || (pathCountry && (!country || pathCountry !== country))
      || hasSelectorFragment(page.hash || '', selectors)) return false;
  if (!checkVariantMatch) return true;
  const { ok } = inspectUrlQuery(page.search.slice(1), { expectedVariant: id, selectors });
  return ok;
}

function skuDigest(sku) {
  return createHash('sha256').update(sku).digest('hex');
}

function collectObjectSkus(obj, skus, { skipPrimarySku = false, skipContainers = false, depth = 0 } = {}) {
  if (!isPlainObject(obj)) return true;
  if (depth > 3) return false;
  for (const [k, val] of Object.entries(obj)) {
    if (val == null) continue;
    const nk = normFieldKey(k);
    if (skipPrimarySku && nk === 'sku') continue;
    if (skipContainers && (nk === 'variants' || nk === 'source' || nk === 'executionspec' || nk === 'liveread' || nk === 'products')) continue;
    if (isSkuKey(k)) {
      const { valid, token } = cleanSkuToken(val);
      if (!valid) return false;
      if (token) skus.add(token);
      continue;
    }
    if (isSkuListKey(k)) {
      const items = (typeof val === 'string' || Number.isSafeInteger(val)) ? [val] : val;
      if (!Array.isArray(items)) return false;
      for (const item of items) {
        const { valid, token } = cleanSkuToken(item);
        if (!valid) return false;
        if (token) skus.add(token);
      }
      continue;
    }
    if (NESTED_EVIDENCE_KEYS.has(nk) && isPlainObject(val)) {
      if (!collectObjectSkus(val, skus, { skipPrimarySku: false, skipContainers: false, depth: depth + 1 })) return false;
    }
  }
  return true;
}

// Older resolvers silently omitted SKU evidence. Never mix their fields
// with a v2 observation, or fall through to a cart/flagged lookup on error.
function hasReferralBinding(source) {
  return source && typeof source === 'object' && (Object.hasOwn(source, 'live_lookup_variant_id')
    || Object.hasOwn(source, 'live_lookup_sku_sha256')
    || Object.keys(source).some(key => key.startsWith('referral_lookup_')));
}

function referralBinding(source) {
  const binding = source?.referral_lookup_v2;
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)
      || !Object.hasOwn(source, 'referral_lookup_v2') || !Object.hasOwn(binding, 'variant_id')
      || !Object.hasOwn(binding, 'sku_state') || Object.hasOwn(source, 'live_lookup_variant_id')
      || Object.hasOwn(source, 'live_lookup_sku_sha256')
      || Object.keys(source).some(key => key.startsWith('referral_lookup_') && key !== 'referral_lookup_v2')) return null;
  const fields = Object.keys(binding).length;
  if (binding.sku_state === 'absent' && fields === 2) return binding;
  if (binding.sku_state === 'sha256' && fields === 3 && Object.hasOwn(binding, 'sku_sha256')
      && typeof binding.sku_sha256 === 'string' && /^[a-f0-9]{64}$/.test(binding.sku_sha256)) return binding;
  return null;
}

function referralSkuAgrees(offer, id, binding) {
  const source = (offer && offer.source) || {};
  const spec = (offer && offer.execution_spec) || {};
  const variants = Array.isArray(offer && offer.variants) ? offer.variants : [];
  const matched = variants.filter((v) => isPlainObject(v)
    && [v.variant_id, v.variantId, v.id, v.shopify_variant_id, v.source_variant_id, v.selected_variant_id, v.url]
      .some((x) => numericVariantId(x) === id || rawUrlMentionsVariant(x, id)));
  const skus = new Set();
  if (!collectObjectSkus(offer, skus, { skipContainers: true })) return false;
  if (!collectObjectSkus(source, skus, { skipContainers: true })) return false;
  if (!collectObjectSkus(spec, skus, { skipContainers: true })) return false;
  if (matched.length === 1 && !collectObjectSkus(matched[0], skus, { skipContainers: false })) return false;
  if (skus.size > 1) return false;
  if (binding.sku_state === 'absent') return skus.size === 0;
  return [...skus].every(sku => skuDigest(sku) === binding.sku_sha256);
}

// Verify the raw, selected merchant option before accepting the shared
// parser's string projection. A one-element array stringifies like a SKU.
// Aliases can contradict the merchant SKU, but never supply a missing one.
function merchantSkuAgrees(payload, id, digest) {
  let observed;
  const payloadSkus = new Set();
  if (!collectObjectSkus(payload, payloadSkus, { skipContainers: true })) return false;
  if (payloadSkus.size > 1) return false;
  if (payloadSkus.size === 1) observed = [...payloadSkus][0];
  for (const product of payload.products || []) {
    if (!Array.isArray(product?.variants)) continue;
    const matched = product.variants.filter((v) => (typeof v?.id === 'string' || Number.isSafeInteger(v?.id))
      && numericVariantId(v.id) === id);
    if (!matched.length) continue;
    const prodSkus = new Set();
    if (!collectObjectSkus(product, prodSkus, { skipContainers: true })) return false;
    for (const token of prodSkus) {
      if (observed && token !== observed) return false;
      observed = token;
    }
    for (const variant of matched) {
      const sku = cleanSkuToken(variant.sku);
      if (!sku.valid || (digest != null && (!sku.token || skuDigest(sku.token) !== digest))) return false;
      const aliasSkus = new Set();
      if (sku.token) aliasSkus.add(sku.token);
      if (!collectObjectSkus(variant, aliasSkus, { skipPrimarySku: true })) return false;
      for (const token of aliasSkus) {
        if (observed && token !== observed) return false;
        if (digest != null && skuDigest(token) !== digest) return false;
        observed = token;
      }
    }
  }
  return digest == null || Boolean(observed);
}

// Inspect raw returned merchant payload, product, and variant seller/selection/link
// evidence before certifying price or stock.
function merchantLinksAndIdentityAgree(payload, id, urlCtx, observedCurrency = null) {
  if (!isPlainObject(payload)) return false;
  const gid = variantGid(id);
  const gtins = new Set();
  const checkReturnedVariantClaim = (raw) => {
    if (raw == null) return true;
    if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return false;
    const text = String(raw).trim();
    if (!text) return true;
    if (CONTROL_CHAR_RE.test(text) || numericVariantId(text) !== id) return false;
    if (looksUrlLike(text, gid) && !validReferralUrl(text, { ...urlCtx, allowRelative: true })) return false;
    return true;
  };
  const inspectMerchantObj = (obj, { isOption, allowRelativeUrls, allowDefault, depth = 0 }) => {
    if (!isPlainObject(obj) || depth > 3) return false;
    for (const [k, val] of Object.entries(obj)) {
      if (val == null) continue;
      const nk = normFieldKey(k);
      if (!isOption && (nk === 'variants' || nk === 'products' || nk === 'messages' || nk === 'ucp')) continue;
      if (isOption && (nk === 'selected' || nk === 'isselected') && val === false) return false;
      if (FORBIDDEN_PLAN_OPTION_KEYS.has(nk)) {
        if (isNonEmptyValue(val)) return false;
        continue;
      }
      if (nk === 'carturl' || nk === 'checkouturl') {
        if (typeof val !== 'string') return false;
        if (val.trim()) {
          let parsed;
          try { parsed = new URL(val.trim(), urlCtx.baseUrl); } catch { return false; }
          if (parsed.protocol !== 'https:' || bareHost(parsed.hostname) !== urlCtx.bare) return false;
          const m = /^\/cart\/(\d{6,20}):\d+\/?$/.exec(parsed.pathname);
          if (m && m[1] !== id) return false;
        }
        continue;
      }
      if (GTIN_KEYS.has(nk)) {
        const { valid, token } = cleanGtinToken(val);
        if (!valid) return false;
        if (token) gtins.add(token);
        continue;
      }
      if (HANDLE_KEYS.has(nk)) {
        if (typeof val !== 'string') return false;
        if (val.trim() && normalizeProductHandle(val) !== urlCtx.handle) return false;
        continue;
      }
      if (isHostKey(k, { includeMerchantId: true })) {
        if (typeof val !== 'string') return false;
        if (val.trim() && bareHost(val) !== urlCtx.bare) return false;
        continue;
      }
      if (SELLER_META_KEYS.has(nk)) {
        if (isPlainObject(val)) {
          if (!inspectMerchantObj(val, { isOption: false, allowRelativeUrls: false, allowDefault: false, depth: depth + 1 })) return false;
        } else if (typeof val === 'string' && val.trim()) {
          const sVal = val.trim();
          if (/^https?:\/\//i.test(sVal)) {
            try {
              if (bareHost(new URL(sVal).hostname) !== urlCtx.bare) return false;
            } catch {
              return false;
            }
          } else {
            const asHost = bareHost(sVal);
            if (asHost && asHost !== urlCtx.bare) return false;
          }
        }
        continue;
      }
      if (MARKET_KEYS.has(nk)) {
        if (typeof val !== 'string') return false;
        if (val.trim() && val.trim().toUpperCase() !== urlCtx.country) return false;
        continue;
      }
      if (CURRENCY_KEYS.has(nk) && observedCurrency) {
        if (typeof val !== 'string') return false;
        if (val.trim() && val.trim().toUpperCase() !== observedCurrency) return false;
        continue;
      }
      if (isProductUrlKey(k)) {
        if (typeof val !== 'string') return false;
        if (val.trim() && !validReferralUrl(val, { ...urlCtx, allowRelative: allowRelativeUrls })) return false;
        continue;
      }
      if (isProductUrlListKey(k)) {
        const items = typeof val === 'string' ? [val] : val;
        if (!Array.isArray(items)) return false;
        for (const item of items) {
          if (item == null) continue;
          if (typeof item !== 'string') return false;
          if (item.trim() && !validReferralUrl(item, { ...urlCtx, allowRelative: allowRelativeUrls })) return false;
        }
        continue;
      }
      if (isVariantSelectorListKey(k, { allowDefault, isOption })) {
        const items = (typeof val === 'string' || Number.isSafeInteger(val)) ? [val] : val;
        if (!Array.isArray(items)) return false;
        for (const item of items) {
          if (!checkReturnedVariantClaim(item)) return false;
        }
        continue;
      }
      if (isVariantSelectorKey(k, { allowDefault, isOption })) {
        if (isPlainObject(val)) {
          if (!inspectMerchantObj(val, { isOption: true, allowRelativeUrls: true, allowDefault: true, depth: depth + 1 })) return false;
          continue;
        }
        if (!checkReturnedVariantClaim(val)) return false;
        continue;
      }
      if (NESTED_EVIDENCE_KEYS.has(nk) && isPlainObject(val)) {
        const nestedIsOpt = isOption || nk === 'variantattributes' || nk === 'attributes' || nk === 'selectedvariant' || nk === 'offer';
        if (!inspectMerchantObj(val, {
          isOption: nestedIsOpt,
          allowRelativeUrls: allowRelativeUrls || nestedIsOpt,
          allowDefault: allowDefault || nestedIsOpt,
          depth: depth + 1,
        })) return false;
      }
    }
    return true;
  };

  if (!inspectMerchantObj(payload, { isOption: false, allowRelativeUrls: false, allowDefault: true })) return false;

  let matchedProductId;
  let matchedCount = 0;
  for (const product of payload.products || []) {
    if (!isPlainObject(product) || !Array.isArray(product.variants)) continue;
    const matched = [];
    for (const v of product.variants) {
      if (!isPlainObject(v)) return false;
      const validIdType = typeof v.id === 'string' || Number.isSafeInteger(v.id);
      if (validIdType && numericVariantId(v.id) === id) {
        matched.push(v);
        continue;
      }
      // Reject any other variant in the response that is marked selected or claims `id` under an alias or URL.
      if (v.selected === true || v.is_selected === true || v.isSelected === true) return false;
      for (const [k, val] of Object.entries(v)) {
        if (val == null) continue;
        if (isVariantSelectorKey(k, { allowDefault: false, isOption: true })) {
          if ((typeof val === 'string' || Number.isSafeInteger(val)) && (numericVariantId(val) === id || rawUrlMentionsVariant(val, id))) {
            return false;
          }
        } else if (isProductUrlKey(k) && typeof val === 'string' && (urlNamedVariantId(val) === id || rawUrlMentionsVariant(val, id))) {
          return false;
        }
      }
    }
    if (!matched.length) continue;
    matchedCount += matched.length;
    if (typeof product.handle !== 'string' || normalizeProductHandle(product.handle) !== urlCtx.handle) return false;
    if (product.id != null) {
      if (typeof product.id !== 'string' && !Number.isSafeInteger(product.id)) return false;
      const pid = String(product.id).trim();
      if (pid) {
        if (matchedProductId && matchedProductId !== pid) return false;
        matchedProductId = pid;
      }
    }
    const prodAllowDefault = product.variants.length <= 1;
    if (!inspectMerchantObj(product, { isOption: false, allowRelativeUrls: false, allowDefault: prodAllowDefault })) return false;
    for (const variant of matched) {
      if (variant.price && variant.price.currency != null && typeof variant.price.currency !== 'string') return false;
      const avail = variant.availability && typeof variant.availability.available === 'boolean' ? variant.availability.available : null;
      if (avail !== null) {
        if (typeof variant.available === 'boolean' && variant.available !== avail) return false;
        if (typeof variant.in_stock === 'boolean' && variant.in_stock !== avail) return false;
      }
      if (!inspectMerchantObj(variant, { isOption: true, allowRelativeUrls: true, allowDefault: true })) return false;
    }
  }
  return matchedCount > 0 && gtins.size <= 1;
}

// A fresh external referral can have an exact storefront option but no cart.
// The resolver must explicitly attest the option. Neither a caller's selector
// nor an arbitrary source.variant_id (possibly a barcode) authorizes this read.
function referralLookupId(offer, country, currency) {
  if (!isPlainObject(offer)) return null;
  const source = offer.source;
  const spec = isPlainObject(offer.execution_spec) ? offer.execution_spec : {};
  const binding = referralBinding(source);
  if (!binding) return null;
  const id = binding.variant_id;
  if (source.type !== 'external_seed' || offer.purchase_route !== 'affiliate_outbound'
      || offer.requires_live_verification || spec.cart_url || spec.variant_id
      || (offer.cart_prefilled != null && offer.cart_prefilled !== false)
      || spec.rail === 'shopify_cart' || spec.tracking?.join_mode === 'cart_permalink'
      || (Array.isArray(offer.internal_checkout_items) && offer.internal_checkout_items.length > 0)
      || (source.variant_match != null && source.variant_match !== 'exact')
      || (offer.variants != null && !Array.isArray(offer.variants))
      || (source.variant_match == null && (Number(offer.variant_count) > 1 || offer.variants?.length > 1))
      || typeof id !== 'string' || !/^[0-9]{6,20}$/.test(id)
      || (typeof source.variant_id !== 'string' && !Number.isSafeInteger(source.variant_id))
      || numericVariantId(source.variant_id) !== id || isRestatedProductId(id, source.external_product_id)) return null;

  if (typeof offer.offer_id === 'string') {
    const om = /^of:external_seed:([^:]+):(.+)$/.exec(offer.offer_id.trim());
    if (om) {
      if (typeof source.seed_id === 'string' && source.seed_id.trim() && om[1] !== source.seed_id.trim()) return null;
      if (numericVariantId(om[2]) !== id) return null;
    }
  }

  if (typeof spec.merchant_domain !== 'string' || typeof offer.merchant_id !== 'string'
      || typeof spec.pdp_url !== 'string') return null;
  const host = hostOf(offer);
  const bare = bareHost(host);
  const handle = productHandleFromUrl(spec.pdp_url);
  if (!host || !bare || !handle || bare !== bareHost(spec.merchant_domain)
      || bare !== bareHost(offer.merchant_id)) return null;

  const gid = variantGid(id);
  const urlCtx = { bare, handle, id, country, currency, baseUrl: spec.pdp_url };
  const allowDefault = source.variant_match == null;
  const offerGtins = new Set();

  const checkVariantClaim = (raw) => {
    if (raw == null) return true;
    if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return false;
    const text = String(raw).trim();
    if (!text) return true;
    if (CONTROL_CHAR_RE.test(text) || numericVariantId(text) !== id) return false;
    if (looksUrlLike(text, gid) && !validReferralUrl(text, { ...urlCtx, allowRelative: true })) return false;
    return true;
  };

  const inspectOfferObj = (obj, { isOption, allowRelativeUrls, depth = 0 }) => {
    if (!isPlainObject(obj) || depth > 3) return false;
    for (const [k, val] of Object.entries(obj)) {
      if (val == null) continue;
      const nk = normFieldKey(k);
      if (!isOption && (nk === 'variants' || nk === 'source' || nk === 'executionspec' || nk === 'liveread' || nk === 'referrallookupv2')) continue;
      if (isOption && (nk === 'selected' || nk === 'isselected') && val === false) return false;
      if (FORBIDDEN_PLAN_OPTION_KEYS.has(nk)) {
        if (isNonEmptyValue(val)) return false;
        continue;
      }
      if (nk === 'carturl' || nk === 'checkouturl') {
        if (isNonEmptyValue(val)) return false;
        continue;
      }
      if (PRODUCT_ID_KEYS.has(nk)) {
        if (isRestatedProductId(id, val)) return false;
        continue;
      }
      if (GTIN_KEYS.has(nk)) {
        const { valid, token } = cleanGtinToken(val);
        if (!valid) return false;
        if (token) offerGtins.add(token);
        continue;
      }
      if (HANDLE_KEYS.has(nk)) {
        if (typeof val !== 'string') return false;
        if (val.trim() && normalizeProductHandle(val) !== handle) return false;
        continue;
      }
      if (isHostKey(k, { includeMerchantId: true })) {
        if (typeof val !== 'string') return false;
        if (val.trim() && bareHost(val) !== bare) return false;
        continue;
      }
      if (SELLER_META_KEYS.has(nk)) {
        if (isPlainObject(val)) {
          if (!inspectOfferObj(val, { isOption: false, allowRelativeUrls: false, depth: depth + 1 })) return false;
        } else if (typeof val === 'string' && val.trim()) {
          const sVal = val.trim();
          if (/^https?:\/\//i.test(sVal)) {
            try {
              if (bareHost(new URL(sVal).hostname) !== bare) return false;
            } catch {
              return false;
            }
          } else {
            const asHost = bareHost(sVal);
            if (asHost && asHost !== bare) return false;
          }
        }
        continue;
      }
      if (MARKET_KEYS.has(nk) && country) {
        if (typeof val !== 'string') return false;
        if (val.trim() && val.trim().toUpperCase() !== country) return false;
        continue;
      }
      if (isProductUrlKey(k)) {
        if (!validReferralUrl(val, { ...urlCtx, allowRelative: allowRelativeUrls })) return false;
        continue;
      }
      if (isProductUrlListKey(k)) {
        const items = typeof val === 'string' ? [val] : val;
        if (!Array.isArray(items)) return false;
        for (const item of items) {
          if (item == null) continue;
          if (!validReferralUrl(item, { ...urlCtx, allowRelative: allowRelativeUrls })) return false;
        }
        continue;
      }
      if (isVariantSelectorListKey(k, { allowDefault, isOption })) {
        const items = (typeof val === 'string' || Number.isSafeInteger(val)) ? [val] : val;
        if (!Array.isArray(items)) return false;
        for (const item of items) {
          if (!checkVariantClaim(item)) return false;
        }
        continue;
      }
      if (isVariantSelectorKey(k, { allowDefault, isOption })) {
        if (isPlainObject(val)) {
          if (!inspectOfferObj(val, { isOption: true, allowRelativeUrls: true, depth: depth + 1 })) return false;
          continue;
        }
        if (!checkVariantClaim(val)) return false;
        continue;
      }
      if (NESTED_EVIDENCE_KEYS.has(nk) && isPlainObject(val)) {
        const nestedIsOpt = isOption || nk === 'variantattributes' || nk === 'attributes' || nk === 'selectedvariant' || nk === 'offer';
        if (!inspectOfferObj(val, {
          isOption: nestedIsOpt,
          allowRelativeUrls: allowRelativeUrls || nestedIsOpt,
          depth: depth + 1,
        })) return false;
      }
    }
    return true;
  };

  if (!inspectOfferObj(offer, { isOption: false, allowRelativeUrls: false })) return null;
  if (!inspectOfferObj(source, { isOption: false, allowRelativeUrls: false })) return null;
  if (!inspectOfferObj(spec, { isOption: false, allowRelativeUrls: false })) return null;

  // When option entries are listed on the offer, they must corroborate `id` without contradicting it.
  if (Array.isArray(offer.variants) && offer.variants.length > 0) {
    if (offer.variants.some((v) => !isPlainObject(v))) return null;
    const keys = ['variant_id', 'variantId', 'id', 'shopify_variant_id', 'source_variant_id', 'selected_variant_id'];
    const matching = offer.variants.filter((v) => [...keys.map((k) => v[k]), v.url]
      .some((x) => numericVariantId(x) === id || rawUrlMentionsVariant(x, id)));
    if (source.variant_match == null) {
      if (offer.variants.length !== 1 || matching.length !== 1) return null;
    } else if (matching.length !== 1) {
      return null;
    }
    const chosen = matching[0];
    // Extra spellings can contradict an already identified option, never select one.
    if (!inspectOfferObj(chosen, { isOption: true, allowRelativeUrls: true })) return null;
    for (const sib of offer.variants) {
      if (sib === chosen) continue;
      if (sib.selected === true || sib.is_selected === true || sib.isSelected === true) return null;
      for (const [k, val] of Object.entries(sib)) {
        if (val == null) continue;
        const nk = normFieldKey(k);
        if (isVariantSelectorKey(k, { allowDefault: false, isOption: true })) {
          if ((typeof val === 'string' || Number.isSafeInteger(val)) && (numericVariantId(val) === id || rawUrlMentionsVariant(val, id))) {
            return null;
          }
        } else if (isProductUrlKey(k)) {
          if (typeof val !== 'string') return null;
          if (urlNamedVariantId(val) === id || rawUrlMentionsVariant(val, id)) return null;
          if (val.trim() && !validReferralUrl(val, { ...urlCtx, allowRelative: true, checkVariantMatch: false })) return null;
        } else if (HANDLE_KEYS.has(nk)) {
          if (typeof val !== 'string' || (val.trim() && normalizeProductHandle(val) !== handle)) return null;
        } else if (isHostKey(k, { includeMerchantId: true })) {
          if (typeof val !== 'string' || (val.trim() && bareHost(val) !== bare)) return null;
        }
      }
    }
  }
  if (offerGtins.size > 1) return null;

  // SKU fields on offer, source, spec, and matched option must be well-formed and mutually consistent.
  if (!referralSkuAgrees(offer, id, binding)) return null;

  // All mandatory listing pages must be absolute HTTPS URLs for this exact storefront product.
  for (const raw of [spec.pdp_url, source.canonical_url, source.destination_url]) {
    if (!validReferralUrl(raw, { ...urlCtx, allowRelative: false })) return null;
  }
  return id;
}

function lookupIdsFor(offer, country, currency) {
  if (hasReferralBinding(offer?.source)) {
    const id = referralLookupId(offer, country, currency);
    return id ? [id] : [];
  }
  const spec = (offer && offer.execution_spec) || {};
  // An offer returned FLAGGED `requires_live_verification` (pivota-backend #2629) has no cart, so no
  // `execution_spec.variant_id`; the backend names the variant its stored entry is instead.
  const flag = offer && offer.requires_live_verification;
  const own = numericVariantId(spec.variant_id)
    || (flag && typeof flag === 'object' ? numericVariantId(flag.lookup_variant_id) : null);
  if (!own) return [];
  const ids = [];
  const add = (v) => {
    const n = numericVariantId(v);
    if (n && !ids.includes(n) && ids.length < MAX_IDS_PER_LOOKUP) ids.push(n);
  };
  add(own);
  for (const v of Array.isArray(offer && offer.variants) ? offer.variants : []) add(v && v.variant_id);
  return ids;
}

/**
 * A lookup_catalog answer: { error, variants: Map<id, {amount, currency, available}>, notFound: Set<id> }.
 *
 * `notFound` is what the merchant SAYS it does not have: Shopify answers a missing id with
 * `messages: [{ type: 'info', code: 'not_found', content: 'gid://shopify/ProductVariant/<n>' }]` (live,
 * rarebeauty.com 2026-10-14). Only that is evidence a variant is gone. Any other answer that lacks a variant
 * -- a rate limit or error carried in a 200 (`ucp.status: 'error'`, an `error` message) -- is `error`.
 */
function parseLookup(payload) {
  const out = { error: false, variants: new Map(), notFound: new Set() };
  if (!payload || typeof payload !== 'object') {
    out.error = true;
    return out;
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if ((payload.ucp && payload.ucp.status === 'error') || messages.some((m) => m && m.type === 'error')) out.error = true;
  for (const m of messages) {
    if (!m || m.code !== 'not_found') continue;
    for (const match of String(m.content || '').matchAll(/ProductVariant\/(\d{6,20})/g)) out.notFound.add(match[1]);
  }
  const conflicts = new Set();
  out.variants = liveVariantsFrom(payload, conflicts);
  if (conflicts.size || [...out.notFound].some(id => out.variants.has(id))) out.error = true;
  return out;
}

/** variant numeric id -> { amount, currency, available } from a lookup_catalog payload. */
function liveVariantsFrom(payload, conflicts = new Set()) {
  const out = new Map();
  for (const product of Array.isArray(payload && payload.products) ? payload.products : []) {
    const handle = normalizeProductHandle(product && product.handle); // the form the page URL's handle is read in
    const productId = product && typeof product.id === 'string' ? product.id.trim() || null : null;
    const productUrl = str(product && product.url) || null;
    for (const v of Array.isArray(product && product.variants) ? product.variants : []) {
      const id = numericVariantId(v && v.id);
      if (!id) continue;
      const money = majorUnitsOf(v.price);
      const available = v.availability && typeof v.availability.available === 'boolean' ? v.availability.available : null;
      const quote = {
        amount: money ? money.amount : null,
        currency: str(v.price && v.price.currency).toUpperCase() || null,
        available,
        handle,
        productId,
        productUrl,
        variantUrl: str(v && v.url) || null,
        sku: str(v && v.sku) || null,
      };
      // Conflicting copies must never turn response order into a price or stock decision.
      if (conflicts.has(id)) continue;
      const prior = out.get(id);
      if (prior && (prior.amount !== quote.amount || prior.currency !== quote.currency
          || prior.available !== quote.available || prior.handle !== quote.handle
          || prior.productId !== quote.productId
          || prior.productUrl !== quote.productUrl || prior.variantUrl !== quote.variantUrl
          || prior.sku !== quote.sku)) {
        conflicts.add(id);
        out.delete(id);
        continue;
      }
      out.set(id, quote);
    }
  }
  return out;
}

/** True when a cart permalink pins its checkout to `country` (`country=<CC>`, pivota-backend #2622). */
function cartPinnedTo(cartUrl, country) {
  const url = str(cartUrl);
  if (!url || !/^[A-Z]{2}$/.test(str(country))) return false;
  try {
    return new URL(url).searchParams.get('country') === country;
  } catch {
    return false;
  }
}

function roundTo(amount, currency) {
  const exp = currencyExponent(currency);
  if (exp === null) return amount;
  const f = 10 ** exp;
  return Math.round(amount * f) / f;
}

/**
 * Discovery + lookup shared by the offer and product readers: one endpoint memo per host (an hour; a host
 * with no UCP endpoint, 10 minutes) and a lookup memo that only coalesces (seconds).
 */
// At most this many merchant lookups in flight per process, across every reader and request; the rest
// wait their turn (each still bounded by its caller's deadline).
const MAX_CONCURRENT_LOOKUPS = 16;

// A discovery that failed to get an ANSWER (429, 5xx, unanswered, a thrown network error or timeout) is not
// cached as `not_ucp`; it is remembered for this long so a struggling store's /.well-known is not asked again
// by every page meanwhile. It surfaces as the same error it was.
const DISCOVERY_FAILURE_TTL_MS = 60 * 1000;

function createLookupCore({
  ucpClient, now, endpointTtlMs, memoTtlMs, maxConcurrent = MAX_CONCURRENT_LOOKUPS, endpointCache, discoveryInFlight, maxPerHost,
  discoveryFailures, discoveryFailureTtlMs = DISCOVERY_FAILURE_TTL_MS, log, hostGate, readClass,
}) {
  const logLine = typeof log === 'function' ? (event, fields) => { try { log(event, fields); } catch { /* never costs a read */ } } : () => {};
  // THE MERCHANT POLITENESS GATE (optional; services/priceHostBudget.js, PRICE_HOST_BUDGET): asked before a lookup
  // is SENT (a memoized one sends nothing and is not asked), and told of every 429 / 430 / 5xx a discovery or a
  // lookup drew, so the fleet's shared backoff (services/priceCache.js) hears of it. `readClass` names whose read
  // this core makes (offers reads may spend the reserved quarter). Absent or admitting, nothing changes.
  const admitRead = (host) => {
    try {
      return hostGate && typeof hostGate.admit === 'function' ? hostGate.admit(host, readClass) : null;
    } catch {
      return null;
    }
  };
  const noteRefusal = (host, status) => {
    const s = Number(status);
    if (!(s === 429 || s === 430 || (s >= 500 && s <= 599))) return;
    try {
      if (hostGate && typeof hostGate.noteRefusal === 'function') hostGate.noteRefusal(host, s);
    } catch {
      /* the backoff is a courtesy; the read's own outcome stands */
    }
  };
  // PER-STORE cap (optional): at most `maxPerHost` lookups to one merchant host in flight from this core.
  // One over it is REFUSED at once (code `host_busy`), never queued: a burst of pages for one store
  // (a bot sweeping its catalogue) must not stack on it, and a read that does not happen is only
  // "not checked".
  const perHostCap = Number.isInteger(maxPerHost) && maxPerHost > 0 ? maxPerHost : null;
  const hostInFlight = new Map(); // host -> count
  const negativeEndpointTtlMs = 10 * 60 * 1000;
  let inFlight = 0;
  const waiting = []; // { resolve, reject, at }
  // A waiter older than any caller's budget has already given up: it is refused, never run (it would take
  // a slot for an answer nobody reads). A full queue refuses at once (review round 3 of #2438).
  const MAX_WAIT_MS = 3000;
  const MAX_QUEUE = 200;
  function release() {
    inFlight -= 1;
    while (waiting.length) {
      const next = waiting.shift();
      if (now() - next.at <= MAX_WAIT_MS) {
        inFlight += 1;
        next.resolve();
        return;
      }
      next.reject(Object.assign(new Error('timeout'), { code: 'timeout' }));
    }
  }
  async function withSlot(run, deadline) {
    if (inFlight >= maxConcurrent) {
      if (waiting.length >= MAX_QUEUE) throw Object.assign(new Error('lookup_queue_full'), { code: 'timeout' });
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject, at: now() };
        waiting.push(entry);
        // A caller with its own deadline gives up its place at that deadline, not at MAX_WAIT_MS.
        if (Number.isFinite(deadline)) {
          const t = setTimeout(() => {
            const i = waiting.indexOf(entry);
            if (i >= 0) {
              waiting.splice(i, 1);
              reject(Object.assign(new Error('timeout'), { code: 'timeout' }));
            }
          }, Math.max(1, deadline - now()));
          if (typeof t.unref === 'function') t.unref();
          const settle = entry.resolve;
          entry.resolve = () => { clearTimeout(t); settle(); };
        }
      });
    } else {
      inFlight += 1;
    }
    try {
      return await run();
    } finally {
      release();
    }
  }
  // Cores may share discovery (the endpoint memo and the in-flight discoveries) while each keeps its own
  // lookup pool: get_offers, get_product and search each have one (review round 2 of #2439).
  const endpoints = endpointCache instanceof Map ? endpointCache : new Map(); // host -> { endpoint|null, until }
  const memo = new Map(); // `${host}|${country}|${ids}` -> { promise, until }

  // host -> in-flight discovery promise (concurrent callers share it, across cores when shared)
  const discovering = discoveryInFlight instanceof Map ? discoveryInFlight : new Map();

  // host -> { code, message, status, until }: the last transient discovery failure (shared when given)
  const failures = discoveryFailures instanceof Map ? discoveryFailures : new Map();

  function failureError(f) {
    return Object.assign(new Error(f.message), { code: f.code, ...(f.status !== undefined ? { status: f.status } : {}), cached: true });
  }

  function endpointFor(host) {
    const hit = endpoints.get(host);
    if (hit && hit.until > now()) return Promise.resolve(hit.endpoint);
    if (discovering.has(host)) return discovering.get(host);
    const failed = failures.get(host);
    if (failed && failed.until > now()) {
      // Counted on the shared entry: the reads this failure withheld, across every core sharing it.
      failed.hits = (failed.hits || 0) + 1;
      return Promise.reject(failureError(failed));
    }
    if (failed) {
      failures.delete(host);
      // One line per remembered failure, when it lapses: how many reads it withheld from this store.
      logLine('ucp_live_discovery_failure_lapsed', { host, code: failed.code, status: failed.status ?? null, reads_withheld: failed.hits || 0 });
    }
    const p = discover(host)
      .catch((e) => {
        if (discoveryFailureTtlMs > 0) {
          failures.delete(host);
          failures.set(host, {
            code: (e && e.code) || 'discovery_error',
            message: String((e && e.message) || 'discovery_error').slice(0, 80),
            status: e && Number.isFinite(Number(e.status)) ? Number(e.status) : undefined,
            until: now() + discoveryFailureTtlMs,
          });
          if (failures.size > 5000) failures.delete(failures.keys().next().value);
          logLine('ucp_live_discovery_failure_cached', {
            host,
            code: (e && e.code) || 'discovery_error',
            status: e && Number.isFinite(Number(e.status)) ? Number(e.status) : null,
            ttl_s: Math.round(discoveryFailureTtlMs / 1000),
          });
        }
        throw e;
      })
      .finally(() => discovering.delete(host));
    discovering.set(host, p);
    return p;
  }

  async function discover(host) {
    // A failure to ASK is not an answer: a timeout, a network error, a 429 or a 5xx is not cached (it would
    // report a UCP store as `not_ucp` for 10 minutes) and surfaces as `error`. Only a store that answered
    // without a UCP endpoint (404, a profile with no MCP service) is remembered as one.
    const d = await ucpClient.discoverEndpoint(`https://${host}`);
    const status = Number(d && d.status);
    const endpoint = (d && d.mcpEndpoint) || null;
    if (!endpoint) noteRefusal(host, status);
    if (!endpoint && (status === 429 || status >= 500 || !Number.isFinite(status))) {
      throw Object.assign(new Error(`discovery_${Number.isFinite(status) ? status : 'unanswered'}`), {
        code: 'discovery_transient',
        ...(Number.isFinite(status) ? { status } : {}),
      });
    }
    endpoints.set(host, { endpoint, until: now() + (endpoint ? endpointTtlMs : negativeEndpointTtlMs) });
    if (endpoints.size > 5000) endpoints.delete(endpoints.keys().next().value);
    return endpoint;
  }

  /** One lookup per (host, country, ids) at a time: concurrent callers share the in-flight promise. */
  function lookup(host, endpoint, ids, country, { deadline, retried = false, freshMerchantRead = false, requestOnly = false, canRead } = {}) {
    const key = `${host}|${country}|${ids.join(',')}`;
    // The listed recall shortlist requires a lookup of its own, even during a concurrent search.
    const hit = requestOnly ? null : memo.get(key);
    if (hit && hit.until > now() && (!freshMerchantRead || hit.pending)) {
      if (retried || !Number.isFinite(deadline)) return hit.promise;
      // The shared promise may still be QUEUED for a slot under another caller's earlier deadline. When it
      // gives up on that deadline, this caller, whose own has not passed, asks once more on its own
      // (review round 2 of #2439). The memo entry is gone by then: its own catch runs first.
      return hit.promise.catch((e) => {
        if (e && e.code === 'timeout' && deadline > now()) return lookup(host, endpoint, ids, country, { deadline, retried: true, freshMerchantRead });
        throw e;
      });
    }
    if (perHostCap !== null && (hostInFlight.get(host) || 0) >= perHostCap) {
      return Promise.reject(Object.assign(new Error('host_busy'), { code: 'host_busy' }));
    }
    // Over this store's budget, or the fleet has it backed off: not sent, and refused like a full store.
    const refused = admitRead(host);
    if (refused) return Promise.reject(Object.assign(new Error(refused), { code: 'host_busy' }));
    if (perHostCap !== null) hostInFlight.set(host, (hostInFlight.get(host) || 0) + 1);
    const promise = withSlot(async () => {
      // Admission may have been withdrawn while this call waited for a slot.
      if (canRead && !canRead()) throw new Error('read_cancelled');
      const res = await ucpClient.lookupCatalog(endpoint, {
        ids: ids.map(variantGid),
        context: { address_country: country },
      });
      if (!res || res.error || !res.ok) {
        const err = new Error('lookup_failed');
        err.status = res && res.status;
        noteRefusal(host, err.status);
        throw err;
      }
      const payload = unwrapToolPayload(res);
      // WHEN THE MERCHANT ANSWERED, on the answer itself (a symbol: never serialized, and invisible to every
      // reader that does not ask). A memoized answer handed to a later caller keeps the time it was read, so
      // that caller can tell its read from another request's (the list price tiers' `live` vs `cache`).
      if (payload && typeof payload === 'object') {
        recallProjection.current()?.answers.add(payload);
        try { payload[UCP_ANSWERED_AT] = now(); } catch { /* a frozen payload is simply undated */ }
      }
      return payload;
    }, deadline);
    if (perHostCap !== null) {
      const done = () => {
        const n = (hostInFlight.get(host) || 1) - 1;
        if (n > 0) hostInFlight.set(host, n);
        else hostInFlight.delete(host);
      };
      promise.then(done, done);
    }
    if (requestOnly) return promise;
    // Checkout revalidation can share work still in flight, never a prior completed lookup.
    const entry = { promise, until: now() + memoTtlMs, pending: true };
    memo.set(key, entry);
    promise.then(() => { entry.pending = false; }, () => { entry.pending = false; });
    promise.catch(() => {
      if (memo.get(key) && memo.get(key).promise === promise) memo.delete(key);
    });
    if (memo.size > 2000) memo.delete(memo.keys().next().value);
    return promise;
  }

  /** True when a lookup for exactly these ids is memoized and live: asking again sends nothing. */
  function isInFlight(host, ids, country, freshMerchantRead = false) {
    const hit = memo.get(`${host}|${country}|${ids.join(',')}`);
    return Boolean(hit && hit.until > now() && (!freshMerchantRead || hit.pending));
  }

  /** Room for `n` more lookups to `host` under the per-store cap (always, when uncapped). */
  function hostHasRoom(host, n = 1) {
    return perHostCap === null || (hostInFlight.get(host) || 0) + n <= perHostCap;
  }

  return { endpointFor, lookup, hostHasRoom, isInFlight, endpoints, memo, discoveryFailures: failures, stats: () => ({ inFlight, waiting: waiting.length, hostsInFlight: hostInFlight.size }) };
}

/*
 * THE SHARED VERIFIED-PRICE CACHE (services/priceCache.js; PRICE_CACHE_STORE / PRICE_CACHE_MODE, default off): a
 * reader hands it each variant a VERIFIED read answered (the merchant's own currency, for the declared market)
 * and each variant the merchant said it does not have (a 10-minute tombstone). The cache applies the currency
 * rule itself and does nothing while its flags are off. Optional (`deps.priceCache`); never costs a read.
 */
function cacheRecorder(deps, writer) {
  const cache = deps && deps.priceCache;
  if (!cache || typeof cache.recordVerifiedPrice !== 'function') return null;
  return {
    verified(host, market, id, live, readAt) {
      try {
        if (!live || live.amount === null) return;
        cache.recordVerifiedPrice({
          host, market, variant_id: id, currency: live.currency, amount: live.amount,
          available: live.available, handle: live.handle, source: 'merchant_ucp', writer,
          ...(readAt != null ? { read_at: new Date(readAt) } : {}),
        });
      } catch {
        /* the record is optional */
      }
    },
    gone(host, market, id) {
      try {
        if (typeof cache.recordVariantGone === 'function') {
          cache.recordVariantGone({ host, market, variant_id: id, source: 'merchant_ucp', writer });
        }
      } catch {
        /* the record is optional */
      }
    },
  };
}

function withDeadline(promise, deadline, now) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(
      () => reject(Object.assign(new Error('timeout'), { code: 'timeout' })),
      Math.max(1, deadline - now()),
    );
    if (typeof t.unref === 'function') t.unref();
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * @param {{
 *   ucpClient: { discoverEndpoint: Function, lookupCatalog: Function },
 *   mode?: string,               // off | shadow | enforce (default: env UCP_LIVE_OFFER_READ)
 *   maxOffers?: number,          // offers read per answer (default 3)
 *   budgetMs?: number,           // whole-answer budget (default 3000)
 *   endpointTtlMs?: number,      // discovery memo (default 1h); a host with no UCP endpoint: 10 min
 *   memoTtlMs?: number,          // lookup memo, request coalescing only (default 30s)
 *   expectedTotalTtlMs?: number, // how long expected_item_total is offered as valid (default 10 min)
 *   now?: () => number,
 *   log?: (event: string, fields: object) => void,
 * }} deps
 */
function createUcpLiveOfferReader(deps = {}) {
  const { ucpClient } = deps;
  if (!ucpClient || typeof ucpClient.discoverEndpoint !== 'function' || typeof ucpClient.lookupCatalog !== 'function') {
    throw new Error('createUcpLiveOfferReader requires a ucp client with discoverEndpoint() and lookupCatalog()');
  }
  const mode = deps.mode || readMode();
  const maxOffers = Number.isInteger(deps.maxOffers) ? deps.maxOffers : 3;
  // 3s: a cold host (discovery + lookup) measured 0.8-2.6s from a laptop, 2026-10-14; warm ~0.8s.
  const budgetMs = Number.isFinite(deps.budgetMs) ? deps.budgetMs : 3000;
  const endpointTtlMs = Number.isFinite(deps.endpointTtlMs) ? deps.endpointTtlMs : 60 * 60 * 1000;
  const memoTtlMs = Number.isFinite(deps.memoTtlMs) ? deps.memoTtlMs : 30 * 1000;
  const expectedTotalTtlMs = Number.isFinite(deps.expectedTotalTtlMs) ? deps.expectedTotalTtlMs : 10 * 60 * 1000;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  const core = deps.core || createLookupCore({ ucpClient, now, endpointTtlMs, memoTtlMs });
  const { endpointFor, lookup } = core;
  const record = cacheRecorder(deps, 'offers');

  /** The live read of one offer: { status, live?, liveVariants? }. Never throws. */
  async function readOne(offer, { country, currency, deadline, freshMerchantRead, catalogGuard }) {
    const host = hostOf(offer);
    const referral = hasReferralBinding(offer?.source);
    const ids = lookupIdsFor(offer, country, currency);
    if (!host) return { status: STATUS.SKIPPED, reason: 'no_host' };
    if (!ids.length) return {
      status: STATUS.SKIPPED,
      reason: referral ? 'invalid_referral_identity' : 'no_variant_id',
    };
    const remaining = () => deadline - now();
    const race = (p) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), Math.max(1, remaining()));
        if (typeof t.unref === 'function') t.unref();
        p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
      });
    try {
      if (remaining() <= 0) return { status: STATUS.TIMEOUT };
      // Keep the admitted option and SKU binding across asynchronous discovery,
      // queueing and reply. A replaced or withdrawn binding cannot verify.
      const digest = referral ? offer.source.referral_lookup_v2.sku_sha256 : undefined;
      const stillBound = () => hostOf(offer) === host && referralLookupId(offer, country, currency) === ids[0]
        && offer.source.referral_lookup_v2.sku_sha256 === digest;
      const canRead = (catalogGuard || referral) && (() => remaining() > 0
        && (!catalogGuard || catalogGuard.allowed(offer, host, ids[0])) && (!referral || stillBound()));
      if (canRead && !canRead()) return { status: STATUS.SKIPPED };
      const endpoint = await race(endpointFor(host));
      if (!endpoint) return { status: STATUS.NOT_UCP, host };
      if (referral && !validReferralEndpoint(endpoint, bareHost(host))) {
        return { status: STATUS.ERROR, host, reason: 'other_seller' };
      }
      // A guarded lookup checks only the bound option. It cannot inherit a
      // pending lookup's permission, or make another caller inherit its own.
      if (canRead && !canRead()) return { status: STATUS.SKIPPED };
      const rawPayload = await race(lookup(host, endpoint, catalogGuard ? [ids[0]] : ids, country,
        catalogGuard ? { freshMerchantRead, requestOnly: true, deadline, canRead } : { freshMerchantRead, canRead }));
      if (canRead && (!canRead() || (catalogGuard && !catalogGuard.accepts(offer, rawPayload)))) {
        return { status: STATUS.ERROR, host, reason: 'catalog_identity_mismatch' };
      }
      const observedAt = rawPayload && typeof rawPayload === 'object' && Number.isFinite(rawPayload[UCP_ANSWERED_AT])
        ? rawPayload[UCP_ANSWERED_AT]
        : now();
      const parsed = parseLookup(rawPayload);
      // An answer that says it failed is not believed, whatever variants it also carries.
      if (parsed.error) return { status: STATUS.ERROR, host, reason: 'merchant_error' };
      const liveVariants = parsed.variants;
      const own = liveVariants.get(ids[0]);
      if (!own) {
        if (parsed.notFound.has(ids[0])) {
          return { status: STATUS.VARIANT_GONE, host, variantId: ids[0], observedAt, liveVariants };
        }
        return { status: STATUS.ERROR, host, reason: 'variant_not_answered' };
      }
      if (referral || offer?.requires_live_verification) {
        // Both read-only referrals and freshness-gated offers require a matching merchant page.
        const want = offer.requires_live_verification
          ? flaggedOfferHandle(offer) : productHandleFromUrl(offer.execution_spec?.pdp_url);
        if (!want || !own.handle) return { status: STATUS.ERROR, host, reason: 'handle_unknown' };
        if (own.handle !== want) return { status: STATUS.ERROR, host, reason: 'other_product' };
        if (referral) {
          const bare = bareHost(host);
          const urlCtx = { bare, handle: want, id: ids[0], country, currency, baseUrl: offer.execution_spec?.pdp_url };
          if ((own.productUrl && !validReferralUrl(own.productUrl, { ...urlCtx, allowRelative: false }))
              || (own.variantUrl && !validReferralUrl(own.variantUrl, { ...urlCtx, allowRelative: true }))
              || !merchantLinksAndIdentityAgree(rawPayload, ids[0], urlCtx, own.currency)) {
            return { status: STATUS.ERROR, host, reason: 'other_product' };
          }
          if (!stillBound() || !merchantSkuAgrees(rawPayload, ids[0], digest)) {
            return { status: STATUS.ERROR, host, reason: 'sku_mismatch' };
          }
        }
      }
      if (own.currency && own.currency !== currency) {
        return { status: STATUS.CURRENCY_MISMATCH, host, variantId: ids[0], observedAt, live: own, liveVariants };
      }
      if (own.amount === null || own.available === null || !own.currency) return { status: STATUS.ERROR, host, reason: 'unreadable_variant' };
      return { status: STATUS.VERIFIED, host, variantId: ids[0], observedAt, live: own, liveVariants };
    } catch (e) {
      return withHttpStatus({ status: e && e.code === 'timeout' ? STATUS.TIMEOUT : STATUS.ERROR, host, reason: str(e && e.message).slice(0, 80) }, e);
    }
  }

  /** The offer as enforce serves it, from the stored offer and one read. Pure. */
  function applyRead(offer, read, { currency, country }) {
    const checkedAtMs = Number.isFinite(read.observedAt) ? read.observedAt : now();
    const out = {
      ...offer,
      live_read: {
        status: read.status,
        source: 'merchant_ucp_lookup_catalog',
        checked_at: new Date(checkedAtMs).toISOString(),
      },
    };
    const spec = { ...(offer.execution_spec || {}) };
    const clearExpected = () => {
      for (const k of ['expected_item_total', 'expected_currency', 'expected_quantity', 'expected_total_expires_at']) delete spec[k];
      out.execution_spec = spec;
    };
    if (read.status === STATUS.VERIFIED) {
      const { amount, available } = read.live;
      const price = roundTo(amount, currency);
      if (Number.isFinite(Number(offer.price)) && Number(offer.price) !== price) {
        out.live_read.stored_price = Number(offer.price);
      }
      out.price = price;
      out.currency = currency;
      out.in_stock = available;
      delete out.availability;
      out.stock_verified = true;
      out.merchant_price_verified = true;
      out.price_source = 'merchant_live';
      // WHAT THE MERCHANT ANSWERED, kept beside the annotation (the agent's signal never shows these:
      // offerToSignal.toLiveRead projects only status/checked_at/...). get_offers signs exactly these when
      // it asks offers.resolve to mint a flagged offer's cart (services/offerLiveVerification).
      Object.assign(out.live_read, {
        amount: price,
        currency,
        available,
        variant_id: read.variantId || null,
        host: read.host || null,
        handle: (read.live && read.live.handle) || null,
      });
      // THE TOTAL A CHECKOUT MUST SHOW, offered only when the cart the buyer follows is PINNED to this
      // market (`country=<CC>`, pivota-backend #2622). An unpinned cart prices by the session's geolocation,
      // and the get_offers contract tells the agent to abort a handoff whose total differs -- so a total in
      // the market's currency beside an unpinned cart would abort or mislead.
      if (cartPinnedTo(spec.cart_url, country)) {
        Object.assign(spec, {
          expected_item_total: price,
          expected_currency: currency,
          expected_quantity: 1,
          expected_total_expires_at: new Date(checkedAtMs + expectedTotalTtlMs).toISOString(),
        });
        out.execution_spec = spec;
      } else {
        clearExpected();
        out.live_read.expected_total_withheld = spec.cart_url ? 'cart_not_pinned_to_market' : 'no_cart';
      }
    } else if (read.status === STATUS.CURRENCY_MISMATCH) {
      out.merchant_price_verified = false;
      out.live_read.merchant_currency = read.live && read.live.currency;
      clearExpected();
    } else if (read.status === STATUS.VARIANT_GONE) {
      // We asked, and the merchant said it does not have it: a CHECKED out-of-stock.
      out.stock_verified = true;
      out.in_stock = false;
      out.live_read.variant_id = read.variantId || null;
      out.live_read.available = false;
      delete out.availability;
      clearExpected();
    }
    if (read.liveVariants && Array.isArray(offer.variants) && read.status !== STATUS.CURRENCY_MISMATCH) {
      // An option is priced only from an answer on the product page the offer's own variant was answered on.
      const ownHandle = read.live && read.live.handle ? read.live.handle : null;
      out.variants = offer.variants.map((v) => {
        const live = read.liveVariants.get(numericVariantId(v && v.variant_id));
        if (!live || live.currency !== currency || live.amount === null || live.available === null) return v;
        if (!liveAnswerIsSameProduct(live, v && v.variant_id, ownHandle)) return v;
        return { ...v, price: roundTo(live.amount, currency), currency, in_stock: live.available, live_verified: true };
      });
    }
    if (offer.requires_live_verification && Array.isArray(out.variants)) {
      // A flagged offer's options are the stale read: only what the merchant just answered keeps a price.
      out.variants = out.variants.map((v) => (v && v.live_verified ? v : { ...v, price: null, currency: null, in_stock: null }));
    }
    return out;
  }

  /**
   * @param {object[]} offers  the offers this answer returns (backend offers.resolve shape)
   * @param {{ market?: string, currency?: string }} ctx  the buyer's DECLARED market and its currency
   * @returns {Promise<{ offers: object[], stats: object|null }>}
   */
  async function readOffers(offers, ctx = {}) {
    const list = Array.isArray(offers) ? offers : [];
    const country = str(ctx.market).toUpperCase();
    const currency = str(ctx.currency).toUpperCase();
    if (mode === MODES.OFF || !list.length || !/^[A-Z]{2}$/.test(country) || !/^[A-Z]{3}$/.test(currency)) {
      return { offers: list, stats: null };
    }
    if (ctx.catalogGuard && mode !== MODES.ENFORCE) return { offers: list, stats: null };
    if (mode === MODES.SHADOW) {
      // Shadow never touches the answer: not its latency (the read runs after the answer is returned) and
      // not its content (no stats in it). The comparison exists only in the log.
      readAndLog(list, { country, currency }).catch(() => {});
      return { offers: list, stats: null };
    }
    const { reads, stats } = await readAndLog(list, { country, currency, freshMerchantRead: ctx.freshMerchantRead === true, catalogGuard: ctx.catalogGuard });
    const applied = list.map((o, i) => (i < reads.length ? applyRead(o, reads[i], { currency, country }) : o));
    return { offers: applied, stats };
  }

  async function readAndLog(list, { country, currency, freshMerchantRead, catalogGuard }) {
    const deadline = now() + budgetMs;
    const targets = list.slice(0, Math.max(0, maxOffers));
    const reads = await Promise.all(targets.map((o) => readOne(o, { country, currency, deadline, freshMerchantRead, catalogGuard })));
    if (record) {
      reads.forEach((r, i) => {
        if (r.status === STATUS.VERIFIED && r.liveVariants) for (const [id, v] of r.liveVariants) record.verified(r.host, country, id, v);
        else if (r.status === STATUS.VARIANT_GONE) record.gone(r.host, country, lookupIdsFor(targets[i], country, currency)[0]);
      });
    }
    const stats = { mode, market: country, currency, read: reads.length, by_status: {}, price_changed: 0, stock_changed: 0 };
    reads.forEach((r, i) => {
      stats.by_status[r.status] = (stats.by_status[r.status] || 0) + 1;
      if (r.status === STATUS.VERIFIED) {
        const o = targets[i];
        if (Number(o.price) !== roundTo(r.live.amount, currency)) stats.price_changed += 1;
        const storedStock = o.in_stock === true ? true : o.in_stock === false ? false : null;
        if (storedStock !== r.live.available) stats.stock_changed += 1;
      }
    });
    log('get_offers_ucp_live_read', {
      ...stats,
      hosts: reads.map((r, i) => ({ host: r.host || hostOf(targets[i]), status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...httpStatusLogField(r) })),
    });
    return { reads, stats };
  }

  return { mode, readOffers, applyRead, _caches: { endpoints: core.endpoints, memo: core.memo } };
}

/*
 * LIVE PRODUCT READ (get_product, the PDP's variants). Same source and rules as the offer read: the
 * merchant's own `lookup_catalog`, trusted only in the market's currency, nothing stored.
 *
 * WHY. A product page's variant prices and stock come from our stored rows through the gateway's own-money
 * read, and it can say the opposite of the merchant: us.laneige.com Lip Sleeping Mask served all 15 flavours
 * `current_own_offer_status: unavailable` with no price (2026-10-14), while the merchant's lookup answered
 * Berry in stock at $24.
 *
 * MARKET. Only the market the caller declares (ADR-026: a market is data, never inferred from a listing's
 * currency). No declared market, no live read (`no_market`).
 *
 * PER VARIANT (`variant.live_read.status`):
 *   verified   price.current and availability.in_stock replaced by the merchant's; the gateway's own-money
 *              verdict (`current_own_offer_status`) is dropped, being a statement about our stored row
 *              that the merchant's answer supersedes.
 *   gone       looked up, and the merchant's answer for the same request lists other variants but not
 *              this one: availability.in_stock false.
 * PRODUCT (`product.live_read`): { status, market, checked, verified, gone, checked_at }; the product
 * price/currency/availability follow the default variant's live answer when it has one.
 * currency_mismatch, not_ucp, timeout and error change nothing.
 */
const MAX_PRODUCT_VARIANT_IDS = 30;

/** An availability object with the merchant's live flag, and no stored quantity left to contradict it. */
function withLiveStock(availability, inStock) {
  const { available_quantity: _staleQuantity, ...rest } = availability && typeof availability === 'object' ? availability : {};
  return { ...rest, in_stock: inStock };
}

/**
 * A result whose commerce the PDP DELIBERATELY blocked: pdpBuilder's `commerceSuppressed` (non-merch, a dead
 * page's `source_unavailable_v1` hold, `transaction_ready: false`) ships no actions and
 * `availability: { in_stock: false, available_quantity: 0 }`. A live answer must never un-block it.
 */
function commerceBlocked(result, product) {
  // pdpBuilder's own verdict, carried on the product (the get_product detail normalizer keeps `product`
  // only): the one marker the real path delivers (review round 3 of #2438).
  if (product && product.commerce_suppressed === true) return true;
  if (result && Array.isArray(result.actions) && result.actions.length === 0) return true;
  if (product && product.transaction_ready === false) return true;
  if (product && product.source_unavailable_v1) return true;
  return false;
}

/** Caller-supplied log fields (scalars only, short keys): never objects, URLs or free text. */
function logFieldsOf(ctx) {
  const fields = ctx && ctx.logFields && typeof ctx.logFields === 'object' ? ctx.logFields : {};
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!/^[a-z_]{1,40}$/.test(k)) continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else if (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v)) out[k] = v;
  }
  return out;
}

function productTarget(result) {
  if (!result || typeof result !== 'object') return null;
  return result.product && typeof result.product === 'object' ? result.product : result;
}

function productHost(product) {
  for (const key of ['destination_url', 'external_redirect_url', 'source_url', 'merchant_canonical_url']) {
    const raw = str(product && product[key]);
    if (!/^https?:\/\//i.test(raw)) continue;
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) && !/(^|\.)pivota\.cc$/.test(host)) return host;
    } catch {
      /* not a url */
    }
  }
  return null;
}

function productVariantIds(product) {
  const ids = [];
  const add = (v) => {
    const n = numericVariantId(v);
    if (n && !ids.includes(n) && ids.length < MAX_PRODUCT_VARIANT_IDS) ids.push(n);
  };
  add(product && product.default_variant_id);
  for (const v of Array.isArray(product && product.variants) ? product.variants : []) add(v && v.variant_id);
  return ids;
}

function productCurrency(product) {
  const direct = str(product && product.currency).toUpperCase();
  if (direct) return direct;
  for (const v of Array.isArray(product && product.variants) ? product.variants : []) {
    const c = str(v && v.price && v.price.current && v.price.current.currency).toUpperCase();
    if (c) return c;
  }
  return '';
}

/**
 * @param {{ ucpClient, mode?, budgetMs?, endpointTtlMs?, memoTtlMs?, now?, log? }} deps
 *   mode defaults to env UCP_LIVE_PRODUCT_READ (off | shadow | enforce).
 */
function createUcpLiveProductReader(deps = {}) {
  const { ucpClient } = deps;
  if (!ucpClient || typeof ucpClient.discoverEndpoint !== 'function' || typeof ucpClient.lookupCatalog !== 'function') {
    throw new Error('createUcpLiveProductReader requires a ucp client with discoverEndpoint() and lookupCatalog()');
  }
  const mode = deps.mode || readMode(process.env, 'UCP_LIVE_PRODUCT_READ');
  // The log line's name: the agent get_product read by default; the frontend PDP shadow names its own.
  const event = typeof deps.event === 'string' && deps.event ? deps.event : 'get_product_ucp_live_read';
  const budgetMs = Number.isFinite(deps.budgetMs) ? deps.budgetMs : 3000;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const core = deps.core || createLookupCore({
    ucpClient,
    now,
    endpointTtlMs: Number.isFinite(deps.endpointTtlMs) ? deps.endpointTtlMs : 60 * 60 * 1000,
    memoTtlMs: Number.isFinite(deps.memoTtlMs) ? deps.memoTtlMs : 30 * 1000,
  });

  const record = cacheRecorder(deps, typeof deps.priceCacheWriter === 'string' ? deps.priceCacheWriter : 'product');

  /** { status, country, currency, host, live: Map, askedIds } — never throws. Every read path comes through here. */
  async function readLive(product, ctx) {
    const read = await readLiveUncached(product, ctx);
    if (record && (read.status === STATUS.VERIFIED || read.status === STATUS.VARIANT_GONE)) {
      if (read.status === STATUS.VERIFIED) for (const [id, v] of read.live) record.verified(read.host, read.country, id, v);
      for (const id of read.notFound || []) record.gone(read.host, read.country, id);
    }
    return read;
  }

  async function readLiveUncached(product, ctx) {
    // Two ASCII letters are upcased; anything else (a lookalike such as 'uſ' or 'ﬁ' included, which case mapping
    // would fold into a real code) is kept as sent, so it fails the shape test below and is skipped by name.
    const sentMarket = str(ctx && ctx.market);
    const declared = /^[A-Za-z]{2}$/.test(sentMarket) ? sentMarket.toUpperCase() : sentMarket;
    const homeCurrency = productCurrency(product);
    if (declared && !(/^[A-Z]{2}$/.test(declared) && currencyForBuyerRegion(declared))) {
      // A market the caller named and Pivota does not price is not quietly swapped for another one
      // (get_offers answers the same input `market_not_priced`).
      return { status: STATUS.SKIPPED, reason: 'market_not_priced', basis: 'declared' };
    }
    // ADR-026: a market is data the buyer states, never inferred from a listing's currency (a USD price may
    // only mean the crawl's US vantage). No declared market, no live read.
    if (!declared) return { status: STATUS.SKIPPED, reason: 'no_market' };
    const basis = 'declared';
    const country = declared;
    const currency = currencyForBuyerRegion(declared);
    const host = productHost(product);
    const ids = productVariantIds(product);
    if (!host || !ids.length) return { status: STATUS.SKIPPED, reason: !host ? 'no_host' : 'no_variant_id', country, currency, basis };
    const allVariants = Array.isArray(product.variants) ? product.variants : [];
    const allVariantIds = allVariants.map((v) => numericVariantId(v && v.variant_id));
    if (currency !== homeCurrency && homeCurrency && (allVariants.length > ids.length || allVariantIds.some((id) => !id))) {
      // Re-pricing in another currency must cover EVERY variant, or the page would mix currencies.
      return { status: STATUS.SKIPPED, reason: 'too_many_variants_to_reprice', country, currency, basis };
    }
    const deadline = now() + budgetMs;
    try {
      const endpoint = await withDeadline(core.endpointFor(host), deadline, now);
      if (!endpoint) return { status: STATUS.NOT_UCP, host, country, currency, basis };
      const chunks = [];
      for (let i = 0; i < ids.length; i += MAX_IDS_PER_LOOKUP) chunks.push(ids.slice(i, i + MAX_IDS_PER_LOOKUP));
      // A capped core: the whole product's NEW sends fit, or none is sent (half a read is a wasted
      // request). A chunk already in flight (a second viewer of the same product) shares that lookup
      // and sends nothing, so it does not count (review round 2 of #2446).
      const sends = typeof core.isInFlight === 'function'
        ? chunks.filter((chunk) => !core.isInFlight(host, chunk, country, ctx.freshMerchantRead === true)).length
        : chunks.length;
      if (sends > 0 && typeof core.hostHasRoom === 'function' && !core.hostHasRoom(host, sends)) {
        return { status: STATUS.SKIPPED, reason: 'host_busy', host, country, currency, basis };
      }
      const payloads = await withDeadline(
        Promise.all(chunks.map((chunk) => core.lookup(host, endpoint, chunk, country, { freshMerchantRead: ctx.freshMerchantRead === true }))),
        deadline,
        now,
      );
      const live = new Map();
      const notFound = new Set();
      for (const payload of payloads) {
        const parsed = parseLookup(payload);
        if (parsed.error) return { status: STATUS.ERROR, host, country, currency, basis, reason: 'merchant_error' };
        for (const [id, v] of parsed.variants) live.set(id, v);
        for (const id of parsed.notFound) notFound.add(id);
      }
      if (live.size === 0) {
        if (notFound.size) return { status: STATUS.VARIANT_GONE, host, country, currency, basis, live, notFound, askedIds: ids };
        return { status: STATUS.ERROR, host, country, currency, basis, reason: 'nothing_answered' };
      }
      if (currency !== homeCurrency && homeCurrency) {
        // Re-pricing into ANOTHER currency needs a priced, stocked answer for EVERY variant; one variant left
        // at its stored price would make a mixed-currency page (review round 3 of #2438).
        const complete = allVariantIds.every((id) => {
          const v = live.get(id);
          return v && v.currency === currency && v.amount !== null && v.available !== null;
        });
        if (!complete) return { status: STATUS.SKIPPED, reason: 'incomplete_reprice', host, country, currency, basis };
      }
      const answeredCurrencies = new Set([...live.values()].map((v) => v.currency).filter(Boolean));
      if (answeredCurrencies.size !== 1 || !answeredCurrencies.has(currency)) {
        return { status: STATUS.CURRENCY_MISMATCH, host, country, currency, basis, merchantCurrency: [...answeredCurrencies].join(',') };
      }
      return { status: STATUS.VERIFIED, host, country, currency, basis, live, notFound, askedIds: ids };
    } catch (e) {
      if (e && e.code === 'host_busy') return { status: STATUS.SKIPPED, reason: 'host_busy', host, country, currency, basis };
      return withHttpStatus({ status: e && e.code === 'timeout' ? STATUS.TIMEOUT : STATUS.ERROR, host, country, currency, basis, reason: str(e && e.message).slice(0, 80) }, e);
    }
  }

  /** The product as enforce serves it, from the stored product and one read. Pure: returns a copy. */
  function applyProductRead(product, read) {
    const checkedAt = new Date(now()).toISOString();
    const out = { ...product };
    const summary = {
      status: read.status,
      market: read.country || null,
      market_basis: read.basis || null,
      ...(read.reason ? { reason: read.reason } : {}),
      source: 'merchant_ucp_lookup_catalog',
      checked_at: checkedAt,
    };
    if (read.status === STATUS.CURRENCY_MISMATCH) summary.merchant_currency = read.merchantCurrency;
    if (read.status !== STATUS.VERIFIED && read.status !== STATUS.VARIANT_GONE) {
      out.live_read = summary;
      return out;
    }
    if (!Array.isArray(product.variants)) {
      out.live_read = summary;
      return out;
    }
    const asked = new Set(read.askedIds || []);
    // THE PRODUCT'S OWN PAGE: an answer the merchant gave under another product's handle prices nothing here
    // (the same binding the PDP overlay and the search read apply; controller review of #2453).
    const pageHandle = productPageHandle(product);
    const sameProduct = (v, live) => liveAnswerIsSameProduct(live, v && v.variant_id, pageHandle);
    let verified = 0;
    let gone = 0;
    out.variants = product.variants.map((v) => {
      const id = numericVariantId(v && v.variant_id);
      if (!id || !asked.has(id)) return v;
      const live = read.live.get(id);
      if (live && !sameProduct(v, live)) return v;
      if (!live) {
        // Gone only when the merchant SAID so (a `not_found` naming this id); silence is not evidence.
        if (!read.notFound || !read.notFound.has(id)) return v;
        gone += 1;
        return { ...v, availability: withLiveStock(v.availability, false), live_read: { status: STATUS.VARIANT_GONE } };
      }
      if (live.amount === null || live.available === null) return v;
      verified += 1;
      const amount = roundTo(live.amount, read.currency);
      const next = {
        ...v,
        availability: withLiveStock(v.availability, live.available),
        live_read: { status: STATUS.VERIFIED },
      };
      if (v.price == null || typeof v.price === 'object') {
        // The stored compare-at is a different read's number (and maybe currency): not shown beside a live one.
        const { compare_at: _staleCompareAt, ...priceRest } = v.price || {};
        next.price = { ...priceRest, current: { amount, currency: read.currency } };
      } else {
        next.price = amount; // a scalar price stays a scalar
        next.currency = read.currency;
      }
      delete next.current_own_offer_status;
      delete next.inventory_quantity; // a stored count beside a live in/out-of-stock flag would contradict it
      return next;
    });
    const defaultId = numericVariantId(product.default_variant_id) || (out.variants[0] && numericVariantId(out.variants[0].variant_id));
    const defaultLive = defaultId ? read.live.get(defaultId) : null;
    const defaultVariant = (out.variants || []).find((v) => numericVariantId(v && v.variant_id) === defaultId);
    // The headline is re-priced on exactly the terms its variant is (above: a price AND a stock answer), so the
    // headline and the default variant never disagree about whether the merchant answered them.
    if (defaultLive && defaultLive.amount !== null && defaultLive.available !== null
      && sameProduct(defaultVariant || { variant_id: defaultId }, defaultLive)) {
      out.price = roundTo(defaultLive.amount, read.currency);
      out.currency = read.currency;
      out.price_source = 'merchant_live';
      // When the HEADLINE price was read: only here, so a verified read that left it stored never dates it.
      out.price_as_of = checkedAt;
    }
    const allAsked = (Array.isArray(product.variants) ? product.variants : []).every((v) => asked.has(numericVariantId(v && v.variant_id)));
    const anyInStock = out.variants.some((v) => v && v.availability && v.availability.in_stock === true && v.live_read);
    // The top-level `in_stock` (the detail normalizer's flag, which the public and UCP doors read) moves with
    // `availability`: a stored `in_stock: true` beside a live sold-out answer would sell a sold-out product.
    let liveStock = null;
    if (anyInStock) liveStock = true;
    else if (verified + gone > 0 && allAsked) liveStock = false;
    if (liveStock !== null) {
      out.availability = withLiveStock(product.availability, liveStock);
      out.in_stock = liveStock;
      // When the product's STOCK was read: whenever a live answer set it, re-priced headline or not (a non-default
      // variant's answer, or the merchant saying every variant is gone, moves it while the price stays stored).
      // The door caches' freshness cap reads it beside price_as_of (priceVerificationFacts), since the published
      // limit covers availability as well as price. price_as_of itself still dates only a re-priced headline.
      out.availability_as_of = checkedAt;
    }
    out.live_read = { ...summary, checked: asked.size, verified, gone };
    return out;
  }

  /**
   * @param {object} result  the get_product result ({ product } or the product itself)
   * @param {{ market?: string }} ctx
   * @returns {Promise<object|null>} the result to serve (enforce), or null (unchanged)
   */
  async function readProduct(result, ctx = {}) {
    if (mode === MODES.OFF) return null;
    const product = productTarget(result);
    if (!product) return null;
    if (commerceBlocked(result, product)) {
      log(event, { mode, ...logFieldsOf(ctx), product_id: product.product_id || null, status: STATUS.SKIPPED, reason: 'commerce_blocked' });
      return null;
    }
    if (mode === MODES.SHADOW) {
      // Shadow never touches the answer, its latency included: the read runs after it is served.
      readAndLog(result, product, ctx).catch(() => {});
      return null;
    }
    // Enforce: whatever fails here, the agent still gets the stored product, with `live_read` saying it was not
    // verified (the executor's own catch would serve it with no explanation at all).
    try {
      return await readAndLog(result, product, ctx);
    } catch {
      const annotated = applyProductRead(product, { status: STATUS.ERROR, reason: 'reader_error' });
      return result.product && typeof result.product === 'object' ? { ...result, product: annotated } : annotated;
    }
  }

  async function readAndLog(result, product, ctx) {
    const read = await readLive(product, ctx);
    // The caller's own record of the merchant's answer (the frontend PDP's cache): the raw read, never
    // the page. A throwing recorder costs the record, not the read.
    if (typeof ctx.onRead === 'function') {
      try {
        ctx.onRead(read);
      } catch {
        /* the record is optional */
      }
    }
    const stats = {
      mode,
      ...logFieldsOf(ctx),
      product_id: product.product_id || null,
      host: read.host || null,
      market: read.country || null,
      status: read.status,
      reason: read.reason || null,
      market_basis: read.basis || null,
      ...httpStatusLogField(read),
    };
    if (read.status === STATUS.VERIFIED || read.status === STATUS.VARIANT_GONE) {
      const preview = applyProductRead(product, read);
      const byId = new Map((Array.isArray(product.variants) ? product.variants : []).map((v) => [numericVariantId(v && v.variant_id), v]));
      stats.verified = preview.live_read.verified;
      stats.gone = preview.live_read.gone;
      stats.stock_changed = (preview.variants || []).filter((v) => {
        const before = byId.get(numericVariantId(v && v.variant_id));
        return v && v.live_read && before && (before.availability || {}).in_stock !== (v.availability || {}).in_stock;
      }).length;
      stats.price_changed = (preview.variants || []).filter((v) => {
        const before = byId.get(numericVariantId(v && v.variant_id));
        const b = before && before.price && before.price.current && before.price.current.amount;
        const a = v && v.live_read && v.price && v.price.current && v.price.current.amount;
        return a != null && Number(b) !== Number(a);
      }).length;
      // THE PAGE SAYS UNAVAILABLE, THE MERCHANT SAYS IN STOCK: a variant our own-money verdict or stored
      // stock marks unavailable that the merchant answered available (the Laneige 15-flavour case).
      stats.own_unavailable_live_in_stock = (preview.variants || []).filter((v) => {
        const before = byId.get(numericVariantId(v && v.variant_id));
        const shownUnavailable = before && (ctx.pageShowsAllUnavailable === true
          || before.current_own_offer_status === 'unavailable'
          || (before.availability || {}).in_stock === false);
        return shownUnavailable && v && v.live_read && (v.availability || {}).in_stock === true;
      }).length;
      log(event, stats);
      return result.product && typeof result.product === 'object' ? { ...result, product: preview } : preview;
    }
    log(event, stats);
    const annotated = applyProductRead(product, read);
    return result.product && typeof result.product === 'object' ? { ...result, product: annotated } : annotated;
  }

  return { mode, readProduct, applyProductRead, readLive };
}

/*
 * LIVE SEARCH-CARD READ (search_catalog). Same source as the offer and product reads, with the narrower
 * claim a search card can carry (review of #2439):
 *
 *   - A card stands for the PRODUCT; it names one variant (its cheapest stored offer). So the read CONFIRMS
 *     or CORRECTS that variant's price in the card's own currency, and may RAISE the card to in stock when
 *     the merchant says that variant is available -- it never lowers a card to out of stock and never drops
 *     one: one sold-out shade is not a sold-out product, and `in_stock_only` pages were filtered on stock
 *     before this runs. A gone page stays the `.json` overlay's to judge (storefrontProductPage).
 *   - Only a REAL variant: `source_variant_id` that restates the product (the same filter as the `.json`
 *     overlay's targetOf), else the URL's `?variant=`. And the merchant's answer must be for the SAME product
 *     page (its `handle`), or it is not this card's.
 *   - The card's currency never changes: a declared market whose currency is not the card's is not read.
 *
 * `plan(cards, ctx)` says, synchronously, which cards this read will try, so the overlay can start the
 * `.json` reads for the rest at once instead of after it.
 */
function searchCardVariantId(card) {
  let own = str(card && card.source_variant_id);
  const productKey = str(card && (card.product_key || card.catalog_product_key));
  const sourceProductId = str(card && card.source_product_id);
  if (own && (isRestatedProductId(own, productKey) || isRestatedProductId(own, sourceProductId)
    || own === 'default' || own.endsWith('-default'))) own = '';
  if (!own) {
    try {
      own = new URL(str(card && card.destination_url)).searchParams.get('variant') || '';
    } catch {
      own = '';
    }
  }
  return numericVariantId(own);
}

function searchCardHandle(card) {
  for (const key of ['destination_url', 'merchant_canonical_url', 'source_url']) {
    // Markets subfolders and collection paths carry the same handle: /en-us/products/x, /collections/c/products/x.
    const handle = productHandleFromUrl(card && card[key]);
    if (handle) return handle;
  }
  return null;
}

/**
 * A card search serves as NOT buyable: a transaction hold, a dead-source hold, a suppressed PDP, a citation.
 * The live read never touches one (it would raise a held card back to buyable; review round 2 of #2439).
 */
function searchCardHeld(card) {
  if (!card || typeof card !== 'object') return true;
  return card.commerce_suppressed === true
    || card.transaction_ready === false
    || card.buyable === false
    || Boolean(card.non_merch_terminal_hold_v1)
    || Boolean(card.transaction_readiness_blocker_v1)
    || Boolean(card.source_unavailable_v1)
    || str(card.catalog_track).toLowerCase() === 'citation';
}

function cardHost(card) {
  return productHost({
    destination_url: card && card.destination_url,
    source_url: card && card.source_url,
    merchant_canonical_url: card && card.merchant_canonical_url,
  });
}

/**
 * @param {{ ucpClient, mode?, budgetMs?, maxCards?, now?, log?, core? }} deps
 *   mode defaults to env UCP_LIVE_SEARCH_READ (off | shadow | enforce).
 */
// Log-only: the per-read diagnostics (`readAll`'s host / HTTP status) for `summarize`, keyed by the reads Map.
const diagnostics = new WeakMap();
const MAX_LOGGED_HOSTS = 8;

/** A reason as a log label: a short code only (an exception message could carry a URL). */
function logReason(reason) {
  const r = str(reason).toLowerCase();
  if (!r) return null;
  return /^[a-z0-9_]{1,40}$/.test(r) ? r : 'exception';
}

function createUcpLiveSearchReader(deps = {}) {
  const { ucpClient } = deps;
  if (!ucpClient || typeof ucpClient.discoverEndpoint !== 'function' || typeof ucpClient.lookupCatalog !== 'function') {
    throw new Error('createUcpLiveSearchReader requires a ucp client with discoverEndpoint() and lookupCatalog()');
  }
  const mode = deps.mode || readMode(process.env, 'UCP_LIVE_SEARCH_READ');
  // Inside search's own 2.5s page deadline (liveMerchantSearchPrice PAGE_DEADLINE_MS), leaving a planned card
  // UCP does not settle ~1.3s for its `.json` read. A warm lookup answers in ~0.8s (probe 2026-10-14).
  const budgetMs = Number.isFinite(deps.budgetMs) ? deps.budgetMs : 1200;
  const maxCards = Number.isInteger(deps.maxCards) ? deps.maxCards : 20;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  // Search fans out per page: its own, smaller lookup pool, so it cannot starve the offer/product reads.
  const core = deps.core || createLookupCore({ ucpClient, now, endpointTtlMs: 60 * 60 * 1000, memoTtlMs: 30 * 1000, maxConcurrent: 8 });
  const record = cacheRecorder(deps, 'search');
  // A store whose discovery failed to ANSWER (timeout, 5xx; never cached by the core) is not planned for a
  // minute, so one hanging well-known does not cost every search page the whole budget.
  const DISCOVERY_BACKOFF_MS = 60 * 1000;
  const backoff = new Map(); // host -> until
  const backedOff = (host) => {
    const until = backoff.get(host);
    if (until === undefined) return false;
    // A slow but healthy discovery that outran this read's budget has since cached its endpoint: no backoff.
    const known = core.endpoints && core.endpoints.get(host);
    if (known && known.until > now()) {
      backoff.delete(host);
      return false;
    }
    if (until > now()) return true;
    backoff.delete(host);
    return false;
  };

  /** index -> { host, country, currency, basis, id, handle } for the cards this read will try. Sync, pure. */
  function plan(cards, ctx = {}) {
    const planned = new Map();
    if (mode === MODES.OFF || !Array.isArray(cards)) return planned;
    const declared = str(ctx.market).toUpperCase();
    // ADR-026: only a market the request states is read, never one inferred from a card's currency.
    if (!declared || !(/^[A-Z]{2}$/.test(declared) && currencyForBuyerRegion(declared))) return planned;
    cards.slice(0, maxCards).forEach((card, index) => {
      if (!card || typeof card !== 'object' || searchCardHeld(card)) return;
      // The recall path starts with unpriced links, with the same merchant, variant and market checks.
      if (!ctx.recallLive && !(Number(card.price) > 0)) return;
      const id = searchCardVariantId(card);
      const host = cardHost(card);
      const handle = searchCardHandle(card); // no handle, no "same product" check: not read
      const cardCurrency = str(card.currency || card.price_currency).toUpperCase();
      if (!id || !host || !handle || !cardCurrency || backedOff(host)) return;
      if (currencyForBuyerRegion(declared) !== cardCurrency) return; // the card's currency never changes
      planned.set(index, { host, country: declared, currency: cardCurrency, basis: 'declared', id, handle });
    });
    return planned;
  }

  /** @returns {Promise<Map<number, object>>} index -> read, for planned cards. Never throws. */
  async function readAll(planned, ctx = {}) {
    const reads = new Map();
    // LOG-ONLY diagnostics, beside `reads` and never in them: what builds an answer is unchanged.
    const meta = new Map(); // index -> { host, httpStatus }
    diagnostics.set(reads, meta);
    const groups = new Map();
    for (const [index, p] of planned) {
      meta.set(index, { host: p.host, httpStatus: null });
      const key = `${p.host}|${p.country}`;
      if (!groups.has(key)) groups.set(key, { host: p.host, country: p.country, items: [] });
      groups.get(key).items.push({ index, ...p });
    }
    const deadline = ctx.recallLive ? Math.min(ctx.deadline, now() + budgetMs) : now() + budgetMs;
    await Promise.all([...groups.values()].map(async (g) => {
      try {
        let endpoint;
        try {
          endpoint = await withDeadline(core.endpointFor(g.host), deadline, now);
        } catch (e) {
          backoff.set(g.host, now() + DISCOVERY_BACKOFF_MS);
          if (backoff.size > 2000) backoff.delete(backoff.keys().next().value);
          throw e;
        }
        if (!endpoint) {
          for (const it of g.items) reads.set(it.index, { status: STATUS.NOT_UCP });
          return;
        }
        const ids = [...new Set(g.items.map((it) => it.id))];
        const chunks = [];
        for (let i = 0; i < ids.length; i += MAX_IDS_PER_LOOKUP) chunks.push(ids.slice(i, i + MAX_IDS_PER_LOOKUP));
        // A memo hit can have the same timestamp as a fresh lookup. Only certify answers
        // from this loopback's own merchant calls, including when two requests overlap.
        let recall = recallProjection.current();
        let answeredAtMs = null;
        const parsed = await withDeadline(
          Promise.all(chunks.map((chunk) => core.lookup(g.host, endpoint, chunk, g.country, {
            deadline, requestOnly: ctx.recallLive === true,
          }).then((payload) => {
            const at = payload && typeof payload === 'object' ? Number(payload[UCP_ANSWERED_AT]) : NaN;
            // The group is as old as its OLDEST chunk answer.
            if (Number.isFinite(at)) answeredAtMs = answeredAtMs === null ? at : Math.min(answeredAtMs, at);
            if (recall && !recall.answers.has(payload)) recall = null;
            return parseLookup(payload);
          }))),
          deadline,
          now,
        );
        if (parsed.some((p) => p.error)) {
          for (const it of g.items) reads.set(it.index, { status: STATUS.ERROR, reason: 'merchant_error' });
          return;
        }
        const live = new Map();
        const notFound = new Set();
        for (const p of parsed) {
          for (const [id, v] of p.variants) live.set(id, v);
          for (const id of p.notFound) notFound.add(id);
        }
        for (const it of g.items) {
          const v = live.get(it.id);
          if (record && v && v.handle && v.handle === it.handle && v.available !== null) {
            record.verified(g.host, g.country, it.id, v, ctx.recallLive ? answeredAtMs : undefined);
          } else if (record && !v && notFound.has(it.id)) record.gone(g.host, g.country, it.id);
          const base = { market: it.country, market_basis: it.basis };
          if (!v) reads.set(it.index, { status: STATUS.ERROR, ...base, reason: 'variant_not_answered' });
          else if (!it.handle || !v.handle) reads.set(it.index, { status: STATUS.ERROR, ...base, reason: 'handle_unknown' });
          else if (v.handle !== it.handle) reads.set(it.index, { status: STATUS.ERROR, ...base, reason: 'other_product' });
          else if (v.currency !== it.currency) reads.set(it.index, { status: STATUS.CURRENCY_MISMATCH, ...base });
          else if (v.amount === null || v.available === null) reads.set(it.index, { status: STATUS.ERROR, ...base, reason: 'unreadable_variant' });
          else {
            reads.set(it.index, {
              status: STATUS.VERIFIED, ...base, amount: roundTo(v.amount, it.currency), currency: it.currency, available: v.available,
              ...(ctx.recallLive ? { variant_id: it.id, host: it.host, handle: it.handle } : {}),
              // When the merchant answered (a memo hit: the earlier request's read). Read only by the list tiers.
              // (a symbol key: the read's string keys, which build answers, are unchanged).
              ...(answeredAtMs !== null ? { [UCP_ANSWERED_AT]: answeredAtMs } : {}),
            });
            if (recall && answeredAtMs !== null) recall.reads.set(reads.get(it.index), it.id);
          }
        }
      } catch (e) {
        const status = e && e.code === 'timeout' ? STATUS.TIMEOUT : STATUS.ERROR;
        const httpStatus = e && Number.isFinite(Number(e.status)) && Number(e.status) > 0 ? Number(e.status) : null;
        for (const it of g.items) {
          reads.set(it.index, { status, reason: str(e && e.message).slice(0, 80) });
          const m = meta.get(it.index);
          if (httpStatus !== null && m) m.httpStatus = httpStatus;
        }
      }
    }));
    return reads;
  }

  /**
   * The `search_ucp_live_read` line. Besides the totals: `by_reason` (why reads were not verified) and,
   * per merchant HOST (a hostname, never a URL), its status counts and the HTTP status of failed lookups
   * -- so 429s can be read per store. At most MAX_LOGGED_HOSTS hosts by volume; the rest are summed
   * into `other_hosts`, so one page cannot blow up the line.
   */
  function summarize(cards, reads) {
    const stats = { mode, read: reads.size, by_status: {}, by_reason: {}, price_changed: 0, stock_raised: 0 };
    const meta = diagnostics.get(reads) || new Map();
    const perHost = new Map();
    for (const [index, r] of reads) {
      stats.by_status[r.status] = (stats.by_status[r.status] || 0) + 1;
      const reason = logReason(r.reason);
      if (reason) stats.by_reason[reason] = (stats.by_reason[reason] || 0) + 1;
      const m = meta.get(index) || {};
      const host = str(m.host) || 'unknown';
      if (!perHost.has(host)) perHost.set(host, { host, read: 0, by_status: {}, http_status: {} });
      const h = perHost.get(host);
      h.read += 1;
      h.by_status[r.status] = (h.by_status[r.status] || 0) + 1;
      if (m.httpStatus) h.http_status[m.httpStatus] = (h.http_status[m.httpStatus] || 0) + 1;
      if (r.status !== STATUS.VERIFIED) continue;
      const card = cards[index] || {};
      if (Math.abs(Number(card.price) - r.amount) > 0.01) stats.price_changed += 1;
      if (r.available === true && card.in_stock !== true) stats.stock_raised += 1;
    }
    const ranked = [...perHost.values()].sort((a, b) => b.read - a.read || a.host.localeCompare(b.host));
    stats.hosts = ranked.slice(0, MAX_LOGGED_HOSTS);
    const rest = ranked.slice(MAX_LOGGED_HOSTS);
    if (rest.length) {
      const other = { hosts: rest.length, read: 0, by_status: {}, http_status: {} };
      for (const h of rest) {
        other.read += h.read;
        for (const [k, v] of Object.entries(h.by_status)) other.by_status[k] = (other.by_status[k] || 0) + v;
        for (const [k, v] of Object.entries(h.http_status)) other.http_status[k] = (other.http_status[k] || 0) + v;
      }
      stats.other_hosts = other;
    }
    return stats;
  }

  /**
   * @returns {Promise<Map<number, object>|null>} enforce: index -> read for planned cards; shadow/off: null
   *   at once (shadow logs the comparison after the page is served).
   */
  async function readCards(cards, ctx = {}, planned = plan(cards, ctx)) {
    if (mode === MODES.OFF || !planned.size) return null;
    if (mode === MODES.SHADOW) {
      const before = cards.slice(); // the caller rewrites its cards while this read is in flight
      readAll(planned).then((reads) => log('search_ucp_live_read', summarize(before, reads))).catch(() => {});
      return null;
    }
    const before = cards.slice();
    const reads = await readAll(planned, ctx);
    try {
      log('search_ucp_live_read', summarize(before, reads));
    } catch {
      /* the log line never costs the answer */
    }
    return reads;
  }

  return { mode, plan, readCards };
}

/**
 * The country a live PDP read is KEYED under (its per-product x market claim, budget and cache record): the code
 * upper-cased when `raw` is two ASCII letters (tested BEFORE upcasing: case mapping folds lookalikes such as 'uſ' or
 * the ligature 'ﬁ' into 'US' / 'FI'), else null (never keyed).
 */
function livePdpReadCountryKey(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return /^[A-Za-z]{2}$/.test(text) ? text.toUpperCase() : null;
}

module.exports = {
  MAX_IDS_PER_LOOKUP,
  livePdpReadCountryKey,
  UCP_ANSWERED_AT,
  normalizeProductHandle,
  productHandleFromUrl,
  createUcpLiveSearchReader,
  searchCardVariantId,
  searchCardHandle,
  searchCardHeld,
  MAX_CONCURRENT_LOOKUPS,
  commerceBlocked,
  parseLookup,
  cartPinnedTo,
  createUcpLiveOfferReader,
  createUcpLiveProductReader,
  createLookupCore,
  productHost,
  productVariantIds,
  readMode,
  lookupIdsFor,
  flaggedOfferHandle,
  liveVariantsFrom,
  numericVariantId,
  urlNamedVariantId,
  hostOf,
  productCurrency,
  roundTo,
  withLiveStock,
  MODES,
  STATUS,
};
