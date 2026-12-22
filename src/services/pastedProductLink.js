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
const { NATIVE_ID, SHOPIFY_PATH, isStorefrontPath, isStorefrontSelection } = require('./storefrontProduct');

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const hostKey = host => host.replace(/^www\./, '');
// Set by ad networks, mail tools and analytics on any site. Matched exactly: an encoded or upper-case key is refused.
const AD_KEYS = new Set(['gclid', 'gclsrc', 'gbraid', 'wbraid', 'dclid', 'gad_source', 'gad_campaignid', 'fbclid', 'srsltid',
  'msclkid', 'ttclid', 'twclid', 'yclid', 'li_fat_id', 'igshid', 'igsh', 'epik', 'irclickid', 'irgwc', 'mc_cid', 'mc_eid',
  '_gl', '_ga', '_kx']);
const isAdKey = key => /^(?:utm|hsa)_[a-z0-9_]{1,32}$/.test(key) || AD_KEYS.has(key);
// Page sections. Any other fragment may be a page's own option selector.
const SECTIONS = new Set(['', 'top', 'main', 'content', 'maincontent', 'reviews', 'description', 'details']);
// A two-letter prefix is a language only where it is not also in common use as a country folder (`/ca/`, `/uk/`).
const LANGUAGES = new Set(['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'da', 'sv', 'nb', 'no', 'fi', 'pl', 'cs', 'hu', 'ro',
  'el', 'tr', 'ja', 'ko', 'zh', 'he', 'th', 'vi', 'id']);

const MESSAGES = Object.freeze({
  link_invalid_url: 'Use the full https address of one product page, without a login, port or special characters.',
  link_unsupported_path: "This address is not one product's own page. Use the product's own page, not a search, collection, cart or checkout page.",
  link_unknown_parameter: "Part of this link after '?' or '#' may choose an option, so it was not ignored. Use the plain product page address, then confirm the exact option with the buyer.",
  link_market_conflict: "This link is for another country or currency. Use the store's page for the buyer's market.",
  link_variant_conflict: 'This link names a different option than variant_id. Ask the buyer which one they want.',
});
const linkMessage = reason => (Object.hasOwn(MESSAGES, reason) ? MESSAGES[reason] : null);
const refuse = reason => ({ ok: false, reason });

/**
 * @param {unknown} raw  the link as pasted
 * @param {{ variantId?: unknown, market?: unknown }} [opts]  the variant and market the caller names beside it
 * @returns {{ ok: true, host: string, product_url: string, variant_id: string|null, moved: boolean }
 *          | { ok: false, reason: string }}
 *   `variant_id` is the one the LINK states, never a guess. `moved`: a market or collection prefix was dropped. Both
 *   addresses are one product on Shopify only, so the caller must not use the result for a store proven otherwise.
 */
function pastedProductLink(raw, { variantId, market = 'US' } = {}) {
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
    const country = region || (language && !LANGUAGES.has(language) ? language : null);
    if (country && country.toUpperCase() !== market) return refuse('link_market_conflict');
    path = '/' + product;
  }

  let stated = null;
  const fragment = (m[4] || '').split(':~:')[0];
  const sections = [m[3], SECTIONS.has(fragment.toLowerCase()) ? '' : fragment];
  for (const field of sections.flatMap(s => (s || '').split('&'))) {
    if (field === '') continue;
    const at = field.indexOf('=');
    const key = at < 0 ? field : field.slice(0, at), value = at < 0 ? '' : field.slice(at + 1);
    if (isAdKey(key) || (shopify && TRACKING_KEYS.has(key))) continue;
    if (key === 'variant' && (shopify ? NATIVE_ID.test(value) : value === variantId)) {
      if (stated !== null && stated !== value) return refuse('link_variant_conflict');
      stated = value;
    } else if (shopify && (key === 'country' || key === 'currency')) {
      if (value !== (key === 'country' ? market : Object.hasOwn(linkCurrencies, market) && linkCurrencies[market])) return refuse('link_market_conflict');
    } else return refuse('link_unknown_parameter');
  }
  if (stated !== null && variantId !== undefined && variantId !== stated) return refuse('link_variant_conflict');
  return { ok: true, host, product_url: 'https://' + host + path, variant_id: stated, moved };
}

module.exports = { pastedProductLink, linkMessage };
