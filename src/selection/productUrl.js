'use strict';

// Product-URL canonicalization for the product-selection step (Chance US pilot). Parsing only: nothing here
// fetches the URL, and a refused URL is never echoed back.
//
// The output is one canonical key per product page, https://<host>/products/<handle>. The ways buyers and agents
// share a Shopify product link (a locale subfolder, a collection path, tracking parameters, an upper-case handle,
// a trailing slash) all collapse onto it. The rules match the gateway's product-link lane (mcp-server/src/
// purchaseLink.js linkSelector) and extend it in two deliberate ways:
//   - a locale subfolder is read, not ignored: only a US one (or none) is accepted, because a market subfolder can
//     change the price and currency the store serves;
//   - tracking keys come from a NAMED list. Any other query key is refused, never silently dropped: an unknown key
//     can select a different product or variant, and dropping it would show the buyer the wrong item. Extend the
//     list from observed partner URLs only.

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Path: optional locale subfolder (`/en`, `/en-us`), optional `/collections/<handle>`, then `/products/<handle>`.
const PATH = /^\/(?:([a-z]{2})(?:-([a-z]{2}))?\/)?(?:collections\/[a-z0-9_-]{1,255}\/)?products\/([a-z0-9_-]{1,255})\/?$/;
const VARIANT_ID = /^[1-9][0-9]{0,19}$/;
// Values of tracking keys are opaque; bound their alphabet and length so nothing structured rides along.
const TRACKING_VALUE = /^[a-z0-9._~%+-]{0,512}$/i;
const SHOPIFY_SEARCH_KEYS = Object.freeze(['_gsid', 'shcgid', 'shclid']);
const TRACKING_KEYS = Object.freeze(new Set([
  'gclid', 'fbclid', 'srsltid', 'msclkid', 'ttclid',
  '_pos', '_sid', '_ss', '_psq', '_fid',
  'ref',
  'pr_prod_strat', 'pr_rec_id', 'pr_rec_pid', 'pr_ref_pid', 'pr_seq',
  // Shopify's catalog search puts these on every product link it returns: the search, and the catalog and click that a
  // commission is paid on. The item is the path and `variant`.
  ...SHOPIFY_SEARCH_KEYS,
]));
const isTrackingKey = (key) => key.startsWith('utm_') ? /^utm_[a-z0-9_]{1,32}$/.test(key) : TRACKING_KEYS.has(key);

const REASON = Object.freeze({
  INVALID_URL: 'invalid_url',
  UNSUPPORTED_PATH: 'unsupported_path',
  UNSUPPORTED_LOCALE: 'unsupported_locale',
  UNKNOWN_PARAMETER: 'unknown_parameter',
  VARIANT_CONFLICT: 'variant_conflict',
});

const MAX_URL = 2048;
const MAX_CANONICAL = 512;

/** A `key=value` that Shopify's catalog search adds to a product link. Meaningful on a Shopify product path only. */
function isShopifySearchField(field) {
  const eq = field.indexOf('=');
  return eq > 0 && SHOPIFY_SEARCH_KEYS.includes(field.slice(0, eq)) && TRACKING_VALUE.test(field.slice(eq + 1));
}

const hostKey = (host) => host.replace(/^www\./, '');
const refuse = (reason) => ({ ok: false, reason });

/**
 * Canonicalize a shared Shopify product URL.
 *
 * @param {unknown} raw            the URL as shared (agent or buyer supplied)
 * @param {{ variantId?: string }} [opts]  a variant the caller already holds; must agree with the URL's `variant`
 * @returns {{ ok: true, product_url: string, host: string, host_key: string, handle: string,
 *             variant_id: string|null, locale: string|null }
 *          | { ok: false, reason: string }}
 */
function canonicalProductUrl(raw, opts = {}) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL || /[^!-~]/.test(raw)) {
    return refuse(REASON.INVALID_URL);
  }
  // Split by hand so URL() cannot normalize away what we must refuse (userinfo, ports, dot segments, IDN).
  const m = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/i.exec(raw);
  if (!m) return refuse(REASON.INVALID_URL);
  const host = m[1].toLowerCase();
  if (host.length > 253 || !HOST.test(host) || /^www\.www\./.test(host) || !HOST.test(hostKey(host))) {
    return refuse(REASON.INVALID_URL);
  }
  // Percent-encoded or non-ASCII handles are out of scope for the US first release.
  const path = PATH.exec((m[2] || '').toLowerCase());
  if (!path) return refuse(REASON.UNSUPPORTED_PATH);
  const [, language, country, handle] = path;
  if (language && country !== 'us') return refuse(REASON.UNSUPPORTED_LOCALE);
  const locale = language ? `${language}-${country}` : null;

  let variant = null;
  for (const section of [m[3], m[4]]) {
    if (!section) continue;
    for (const field of section.split('&')) {
      if (field === '') continue;
      const eq = field.indexOf('=');
      const key = (eq === -1 ? field : field.slice(0, eq));
      const value = eq === -1 ? '' : field.slice(eq + 1);
      if (key === 'variant') {
        // One variant only. Two, even equal, means the link was assembled by something we do not understand.
        if (variant !== null || !VARIANT_ID.test(value)) return refuse(REASON.VARIANT_CONFLICT);
        variant = value;
        continue;
      }
      // Keys are matched exactly: an encoded or upper-case key is not the tracking key it resembles.
      if (isTrackingKey(key) && TRACKING_VALUE.test(value)) continue;
      return refuse(REASON.UNKNOWN_PARAMETER);
    }
  }
  const held = opts.variantId;
  if (held !== undefined && held !== null) {
    if (typeof held !== 'string' || !VARIANT_ID.test(held) || (variant !== null && variant !== held)) {
      return refuse(REASON.VARIANT_CONFLICT);
    }
    variant = held;
  }

  const productUrl = `https://${host}/products/${handle}`;
  if (productUrl.length > MAX_CANONICAL) return refuse(REASON.INVALID_URL);
  return { ok: true, product_url: productUrl, host, host_key: hostKey(host), handle, variant_id: variant, locale };
}

module.exports = { canonicalProductUrl, hostKey, isShopifySearchField, REASON, TRACKING_KEYS };
