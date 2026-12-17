'use strict';

// Shared by the private browser and the purchase-link gateway. Check the raw path before
// URL resolution can collapse dot segments, remove escapes or turn backslashes into slashes.
const STOREFRONT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NATIVE_ID = /^[1-9][0-9]{0,19}$/;
const SHOPIFY_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:collections\/[a-z0-9_-]+\/)?products\/[a-z0-9_-]+\/?$/i;
// Keep blocking action prefixes everywhere. On a verified Shopify path the extra
// route names must occupy a whole segment: "profile-sneaker" is a product handle.
const ACTION = /\/(?:cart|basket|checkouts?|orders?|admin|api|account|login|logout|wp|payment|pay|internal|add[-_]?to[-_]?cart|remove-from-cart)(?:[-_./]|$)/;
const ROUTE = /\/(?:carts|payments|wishlist|password|auth|oauth|signin|signup|signout|register|session|users?|profile|graphql)/;
const RESERVED = new RegExp(ACTION.source + '|' + ROUTE.source + '(?:[-_./]|$)', 'i');
const SHOPIFY_RESERVED = new RegExp(ACTION.source + '|' + ROUTE.source + '(?:/|$)', 'i');

function isStorefrontId(value) {
  return typeof value === 'string' && STOREFRONT_ID.test(value) && /[A-Za-z1-9]/.test(value);
}

function isStorefrontPath(path) {
  if (typeof path !== 'string' || path.length > 200 || RESERVED.test(path)
    || !/^\/(?:[A-Za-z0-9_-]+\/){0,7}[A-Za-z0-9_-]+(?:\.(?:html?|phtml))?\/?$/.test(path)
    || (path.includes('/products/') && !path.startsWith('/products/'))) return false;
  return /^\/[a-z0-9]+(?:-[a-z0-9]+)+\/?$/.test(path)
    || /\/(?:p|item|shop|store|products?|product-page|pd|dp|listing|buy|sku|product-detail|goods|catalog)\/[A-Za-z0-9_-]+/i.test(path)
    || /(?:\.(?:html?|phtml)|\/[^/]+\/p)\/?$/.test(path);
}

function isStorefrontSelection(path, id) {
  if (!isStorefrontId(id)) return false;
  if (SHOPIFY_PATH.test(path)) return NATIVE_ID.test(id) && !SHOPIFY_RESERVED.test(path);
  return isStorefrontPath(path) && (!path.toLowerCase().includes('/products/') || NATIVE_ID.test(id));
}

module.exports = { STOREFRONT_ID, NATIVE_ID, SHOPIFY_PATH, RESERVED, isStorefrontId, isStorefrontPath, isStorefrontSelection };
