'use strict';

// Shared by the private browser and the purchase-link gateway. Check the raw path before
// URL resolution can collapse dot segments, remove escapes or turn backslashes into slashes.
const STOREFRONT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NATIVE_ID = /^[1-9][0-9]{0,19}$/;
const SHOPIFY_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:collections\/[a-z0-9_-]+\/)?products\/[a-z0-9_-]+\/?$/i;
// Keep blocking action prefixes. On a verified Shopify path the extra route names must
// occupy a whole segment ("profile-sneaker" is a product handle), and a product or collection
// name that has a word of its own is no action: "basket-tote" is a product, "cart-add" and "order-1234" are not.
const ACTION = /\/(?:cart|basket|checkouts?|orders?|admin|api|account|login|logout|wp|payment|pay|internal|add[-_]?to[-_]?cart|remove-from-cart)(?:[-_./]|$)/;
const ROUTE = /\/(?:carts|payments|wishlist|password|auth|oauth|signin|signup|signout|register|session|users?|profile|graphql)/;
const RESERVED = new RegExp(ACTION.source + '|' + ROUTE.source + '(?:[-_./]|$)', 'i');
const SHOPIFY_RESERVED = new RegExp(ACTION.source + '|' + ROUTE.source + '(?:/|$)', 'i');
// Words that make a shop's own actions and pages. Mirror storefront_links._ACTION_WORDS.
const ACTION_WORDS = new Set(('account add addto addtocart admin api auth basket cancel cart carts change checkout checkouts clear complete confirm '
  + 'create delete edit from graphql history in internal json login logout my new now oauth order orders out password pay payment '
  + 'payments profile register remove reset session show sign signin signout signup start status submit success to tocart up update user '
  + 'users view wishlist wp your').split(' '));
const plainNames = path => path.replace(/\/(collections|products)\/([a-z0-9_-]+)/gi, (all, kind, name) => (
  name.toLowerCase().split(/[-_]+/).some(word => /[a-z]/.test(word) && !ACTION_WORDS.has(word)) ? '/' + kind + '/x' : all));

function isStorefrontId(value) {
  return typeof value === 'string' && STOREFRONT_ID.test(value) && /[A-Za-z1-9]/.test(value);
}

function isStorefrontPath(path) {
  if (typeof path !== 'string' || path.length > 200 || RESERVED.test(path)
    || !/^\/(?:[A-Za-z0-9_-]+\/){0,7}[A-Za-z0-9_-]+(?:\.(?:html?|phtml))?\/?$/.test(path)
    || (path.toLowerCase().includes('/products/') && !/^\/products\/[A-Za-z0-9_-]+\/?$/.test(path))) return false;
  // Preserve case through the canonical page check. A single descriptive
  // category may precede the product slug. Mirror storefront_links.product_page.
  if (/^\/(?:[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\/)?[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\/?$/.test(path)) {
    return !/\/(?:delete|update|remove|reset|unsubscribe|confirm|cancel|activate|sign-in|sign-out)(?:-|\/|$)/i.test(path);
  }
  return /\/(?:p|item|shop|store|products?|product-page|pd|dp|listing|buy|sku|product-detail|goods|catalog)\/[A-Za-z0-9_-]+/i.test(path)
    || /(?:\.(?:html?|phtml)|\/[^/]+\/p)\/?$/.test(path);
}

// Some non-Shopify sites use this route too. Only a literal, unmodified page
// can carry a non-native SKU. The backend still has to prove Shopify is absent.
function isSharedProductPage(path) {
  return isStorefrontPath(path) && /^\/products\/[a-z0-9](?:[a-z0-9-]{0,198}[a-z0-9])?$/.test(path);
}

function isStorefrontSelection(path, id) {
  if (!isStorefrontId(id)) return false;
  if (SHOPIFY_PATH.test(path)) return NATIVE_ID.test(id) ? !SHOPIFY_RESERVED.test(plainNames(path)) : isSharedProductPage(path);
  return isStorefrontPath(path);
}

// What a read may be asked for: a store page, or a product's own address that only a Shopify store can answer for.
function isReadablePath(path) {
  return isStorefrontPath(path)
    || (typeof path === 'string' && path.length <= 200 && /^\/products\/[a-z0-9_-]+\/?$/.test(path) && isStorefrontPath(plainNames(path)));
}

// Only an identifier for an exact US Shopify catalog lookup. Never a fetchable page,
// purchase selector, alias or redirect. Only Han characters may be escaped. The
// ASCII projection reuses our length and action checks without changing the URL.
function isEncodedCatalogPath(path, variant, market) {
  if (market !== 'US' || typeof variant !== 'string' || !NATIVE_ID.test(variant)
      || typeof path !== 'string' || !/^\/products\/[A-Za-z0-9%-]{1,512}$/.test(path)) return false;
  const handle = path.slice('/products/'.length);
  let decoded;
  try { decoded = decodeURIComponent(handle); } catch { return false; }
  return /[\u3400-\u4dbf\u4e00-\u9fff]/u.test(decoded)
    && /^[a-zA-Z0-9\u3400-\u4dbf\u4e00-\u9fff-]+$/u.test(decoded)
    && encodeURIComponent(decoded) === handle
    && isStorefrontPath('/products/' + decoded.replace(/[\u3400-\u4dbf\u4e00-\u9fff]/gu, 'x'));
}

module.exports = { STOREFRONT_ID, NATIVE_ID, SHOPIFY_PATH, RESERVED, isStorefrontId, isStorefrontPath, isStorefrontSelection, isSharedProductPage, isReadablePath, isEncodedCatalogPath };
