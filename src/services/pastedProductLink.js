'use strict';

// A product link as a buyer pastes it: a market or collection prefix, tracking fields, the chosen variant, a text
// highlight. The purchase and read tools need the one address that names the product. Parsing only: nothing here
// contacts a store, and a refused link is never echoed back.
//
// The rule: drop only what is KNOWN not to choose an item, use a variant only where the link states it exactly, and
// refuse everything else with a reason the agent can act on. An unknown field is never dropped silently, because it can
// choose a colour or size (`?cid=...`). The caller's own link checks (purchaseLink.js) still run on the result.
const { TRACKING_KEYS } = require('../selection/productUrl');
const { linkCurrencies } = require('../config/agenpazGuestBrowserGateway');
const { NATIVE_ID, SHOPIFY_PATH, isStorefrontPath, isStorefrontSelection, isEncodedCatalogPath } = require('./storefrontProduct');

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const hostKey = host => host.replace(/^www\./, '');
// Set by ad networks, mail tools and analytics on any site, in any case. An encoded key is refused.
const AD_KEYS = new Set(['gclid', 'gclsrc', 'gbraid', 'wbraid', 'dclid', 'gad_source', 'gad_campaignid', 'fbclid', 'srsltid',
  'msclkid', 'ttclid', 'twclid', 'yclid', 'li_fat_id', 'igshid', 'igsh', 'epik', 'irclickid', 'irgwc', 'mc_cid', 'mc_eid',
  '_gl', '_ga', '_kx',
  // Affiliate networks and apps: who sent the visitor. A link found through another search mostly carries one of these.
  'awc', 'sv1', 'sv_campaign_id', 'cjevent', 'cjdata', 'ranmid', 'raneaid', 'ransiteid', 'sscid', 'irpid', 'afsrc', 'sca_ref', 'rfsn']);
// Our own click tag, on store links that we handed out in a search, an offer or a product answer. A purchase makes its own.
const OWN_KEYS = new Set(['pvt_click_id', 'pvt_rk']);
const isAdKey = key => /^(?:utm|hsa)_[a-z0-9_]+$/i.test(key) || AD_KEYS.has(key.toLowerCase());
/** Whether a link field only says where a visit came from, on any store. */
const isTrackingKey = key => isAdKey(key) || OWN_KEYS.has(key);
// A second separator inside a value can start another field (`utm_source=a;color=red`, `gclid=1?variant=8`).
const isOpaque = value => !/[;?]/.test(value);
// Page sections. Any other fragment may be a page's own option selector.
const SECTIONS = new Set(['', 'top', 'main', 'content', 'maincontent', 'reviews', 'description', 'details']);
// A two-letter prefix is a language only where it is not in common use as a country folder (`/ca/`, `/uk/`).
const LANGUAGES = new Set(['en', 'da', 'sv', 'nb', 'cs', 'el', 'ja', 'ko', 'zh', 'he', 'vi']);
// Both a language and a country (`/de/`). A language only once the caller names the buyer's market.
const EITHER = new Set(['es', 'fr', 'de', 'it', 'pt', 'nl', 'no', 'fi', 'pl', 'hu', 'ro', 'tr', 'th', 'id']);

const MESSAGES = Object.freeze({
  link_invalid_url: 'Use the full https address of one product page, without a login, port or special characters.',
  link_unsupported_path: "This address could not be matched to one product's own page. Open the product and use its own page address, not a search, collection, cart or checkout page.",
  link_unknown_parameter: "Part of this link after '?' or '#' may already choose an option, so it was not ignored. Send prepare_purchase the plain product page address without a variant_id to list the options, ask the buyer which one they want, then use its exact variant_id. Never drop that part and take the default.",
  link_market_conflict: "This link may be for another country or currency. Name the buyer's market and use the store's page for it.",
  link_shopline_sku_required: 'Ask for the exact SHOPLINE option. Send its long numeric SKU as a variant_id string with the US market link. Never choose a default.',
  link_variant_conflict: 'This link names a different option than variant_id. Ask the buyer which one they want.',
  link_not_prepared: 'Send the product_url that prepare_purchase returned for this item, not the pasted link.',
});
const linkMessage = reason => (Object.hasOwn(MESSAGES, reason) ? MESSAGES[reason] : null);
const refuse = reason => ({ ok: false, reason });

/**
 * @param {unknown} raw  the link as pasted
 * @param {{ variantId?: unknown, market?: unknown }} [opts]  the variant and market the caller names beside it. A
 *   market it did not name is left out, never defaulted by the caller: the link is then read for the US.
 * @returns {{ ok: true, host: string, product_url: string, variant_id: string|null, moved: boolean, shopify_only: boolean }
 *          | { ok: false, reason: string }}
 *   `variant_id` is the one the LINK states, never a guess. A numeric Shopify listing option on our tagged
 *   link is cleared so the buyer can choose. `moved`: a market or collection prefix was dropped.
 *   `shopify_only`: that, or a field was dropped because Shopify gives it no say in the item. Elsewhere the same part
 *   can name another item, so the caller must not use the result unless the store is proven to be Shopify, or (when
 *   nothing was moved) the caller named the exact variant itself.
 */
function pastedProductLink(raw, { variantId, market: named } = {}) {
  const market = named === undefined ? 'US' : named;
  if (typeof raw !== 'string' || raw.length > 2048 || /[^!-~]/.test(raw)) return refuse('link_invalid_url');
  // Split by hand: URL() would normalize away what must be refused (userinfo, ports, dot segments, backslashes).
  const m = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/i.exec(raw);
  const host = m && m[1].toLowerCase();
  if (!m || host.length > 253 || !HOST.test(host) || !HOST.test(hostKey(host)) || /^www\.www\./.test(host)) return refuse('link_invalid_url');

  let path = m[2] || '/';
  const shopify = SHOPIFY_PATH.test(path);
  // Reserved words are checked on the path as given, before a prefix is dropped.
  if (!isStorefrontPath(path) && !(shopify && isStorefrontSelection(path, '1'))) return refuse('link_unsupported_path');
  const prefixed = /^\/(?:([a-z]{2})(?:-([a-z]{2}))?\/)?(?:collections\/[a-z0-9_-]+\/)?(products\/[a-z0-9_-]+)\/?$/.exec(path.toLowerCase());
  const moved = shopify && !/^\/products\//i.test(path);
  if (moved) {
    if (variantId !== undefined && !NATIVE_ID.test(variantId)) return refuse('link_unsupported_path');
    const [, language, region, product] = prefixed;
    const spoken = LANGUAGES.has(language) || (named !== undefined && EITHER.has(language));
    const country = region || (language && !spoken ? language : null);
    if (country && country.toUpperCase() !== market) return refuse('link_market_conflict');
    path = '/' + product;
  }

  let stated = null, shopifyOnly = moved;
  const fragment = (m[4] || '').split(':~:')[0];
  const sections = [m[3], SECTIONS.has(fragment.toLowerCase()) ? '' : fragment];
  const fields = sections.flatMap(s => (s || '').split('&'));
  const ours = fields.some(field => OWN_KEYS.has(field.split('=')[0]));
  // `sharedid` could be a saved design or basket on some store. Beside this field it is the same network's.
  const impact = fields.some(field => /^irclickid=/i.test(field));
  for (const field of fields) {
    if (field === '') continue;
    const at = field.indexOf('=');
    const key = at < 0 ? field : field.slice(0, at), value = at < 0 ? '' : field.slice(at + 1);
    if ((isTrackingKey(key) || (impact && key.toLowerCase() === 'sharedid')) && isOpaque(value)) continue;
    // Shopify's own fields say nothing about the item there. No other platform's SKU travels with them.
    const native = shopify && (variantId === undefined || NATIVE_ID.test(variantId));
    if (native && TRACKING_KEYS.has(key) && isOpaque(value)) {
      shopifyOnly = true;
      continue;
    }
    // Shared product paths also serve Shoplazza. A click tag can only mark a
    // numeric Shopify listing option (including its explicit redaction).
    const listing = ours && native && value === '[REDACTED_PAN]';
    if (key === 'variant' && (shopify ? NATIVE_ID.test(value) || listing : value === variantId)) {
      if (stated !== null && stated !== value) return refuse('link_variant_conflict');
      stated = value;
    } else if (native && (key === 'country' || key === 'currency')) {
      shopifyOnly = true;
      if (value !== (key === 'country' ? market : Object.hasOwn(linkCurrencies, market) && linkCurrencies[market])) return refuse('link_market_conflict');
    } else return refuse('link_unknown_parameter');
  }
  // Without its option the page is the same product on Shopify only.
  if (ours && shopify && stated !== null) {
    if (variantId !== undefined && !NATIVE_ID.test(variantId)) return refuse('link_variant_conflict');
    [stated, shopifyOnly] = [null, true];
  }
  if (stated !== null && variantId !== undefined && variantId !== stated) return refuse('link_variant_conflict');
  return { ok: true, host, product_url: 'https://' + host + path, variant_id: stated, moved, shopify_only: shopifyOnly };
}

/**
 * The product's page at the address that a Shopify shop names as its own, as { merchant_domain, product_url }. A shop confirms itself
 * at its main address only. Asked elsewhere on its site ("www." added or left out, or a site that a brand builds itself beside
 * "checkout."), the backend refuses and says where (shopify_link_evidence.py AtAnotherAddress). Null: it named none, or nothing usable.
 */
function atMainHost(url, mainHost) {
  const [, host, path = ''] = /^https:\/\/([^/?#]+)(\/[^?#]*)$/.exec(url) ?? [];
  const page = SHOPIFY_PATH.test(path) && /\/products\/[^/]+(?=\/?$)/i.exec(path)[0];
  if (!page || typeof mainHost !== 'string' || mainHost.length > 253 || !HOST.test(mainHost) || mainHost === host) return null;
  return { merchant_domain: hostKey(mainHost), product_url: `https://${mainHost}${page}` };
}

// A narrower parser for catalog observations only. Reuse the raw URL and host
// checks above. No prefix, fragment, click tags, market overrides or ambiguous IDs.
function pastedReadLink(raw, opts = {}) {
  const link = pastedProductLink(raw, opts);
  if (link.ok || link.reason !== 'link_unsupported_path') return link;
  const parts = /^https:\/\/([^/?#]+)(\/products\/[A-Za-z0-9%-]+)(?:\?([^#]+))?$/.exec(raw);
  if (!parts || !parts[2].includes('%')) return link;
  const [, host, path, query] = parts;
  if (!HOST.test(host)) return link;
  let stated = null;
  const seen = new Set();
  for (const field of query ? query.split('&') : []) {
    const match = /^(variant|_gsid|utm_source|utm_medium)=([A-Za-z0-9._~-]{1,512})$/.exec(field);
    if (!match || seen.has(match[1])) return refuse('link_unknown_parameter');
    seen.add(match[1]);
    if (match[1] === 'variant') stated = match[2];
  }
  if (stated !== null && opts.variantId !== undefined && opts.variantId !== stated) return refuse('link_variant_conflict');
  if (!isEncodedCatalogPath(path, stated ?? opts.variantId, opts.market)) return link;
  return { ok: true, host, product_url: 'https://' + host + path, variant_id: stated,
    moved: false, shopify_only: true, catalog_only: true };
}

module.exports = { pastedProductLink, pastedReadLink, linkMessage, isTrackingKey, atMainHost };
