'use strict';

// Option discovery for the product-selection step: read a Shopify product's public `.js` projection and turn it into
// the choices a buyer picks from. Display only. A storefront price read here is never an approval: the backend
// quote decides what the buyer is offered, and buyer credentials are never forwarded to a store.
//
// Ported from the selector prototype (integrations/product-selection/options.mjs) with three fixes:
//   - the URL goes through src/selection/productUrl.js, so locale and collection paths, tracking keys and
//     upper-case handles canonicalize instead of refusing (review B6) or failing the handle check later;
//   - allowed hosts compare by host key (`www.` stripped), as the gateway's product-link lane does;
//   - the default store reader is required lazily from CommonJS. The prototype router called `require` in an ES
//     module that never defined it, so the default wiring threw a ReferenceError and had never run.

const { DECLARED_USER_AGENT } = require('../services/declaredUserAgent');
const { describeOptions } = require('./optionModel');
const { canonicalProductUrl, hostKey } = require('./productUrl');
const { shownCurrency } = require('./shownCurrency');

const MAX_VARIANTS = 250;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const READ_TIMEOUT_MS = 12000;

class SelectionUnavailable extends Error {
  constructor(reason) {
    super('Unavailable selection');
    this.name = 'SelectionUnavailable';
    this.reason = reason;
  }
}
// The store said nothing about the product: a bot wall or sign-in in front of its catalog (401, 403), a timeout (408),
// a rate limit (429) or its own failure (5xx). An OUTAGE, never a refusal: a caller retries, nothing is cancelled
// (staging 12-16: judydoll.com answered the relay's egress 403 and a good link was cancelled).
class StoreUnavailable extends Error {
  constructor(status) {
    super('Store unavailable');
    this.name = 'StoreUnavailable';
    this.status = status;
  }
}
const OUTAGE_STATUS = new Set([401, 403, 408, 429]);
const isOutage = (status) => OUTAGE_STATUS.has(status) || (Number.isInteger(status) && status >= 500 && status <= 599);
const invalid = (reason = 'product_unreadable') => {
  throw new SelectionUnavailable(reason);
};
const numeric = (n) => Number.isSafeInteger(n) && n > 0;
function label(s) {
  if (typeof s !== 'string' || !s.trim() || s.length > 256 || /[\p{Cc}\p{Cf}]/u.test(s)) invalid();
  return s.trim();
}

/** Canonicalize `raw` and require its host to be one of `hosts` (compared by host key). */
function productLink(raw, hosts) {
  const parsed = canonicalProductUrl(raw);
  if (!parsed.ok) invalid(parsed.reason);
  const allowed = new Set((hosts || []).map((h) => hostKey(String(h).toLowerCase())));
  if (!allowed.has(parsed.host_key)) invalid('host_not_allowed');
  return { product_url: parsed.product_url, handle: parsed.handle, variant_id: parsed.variant_id };
}

function optionsFromProduct(link, product) {
  const handle = new URL(link.product_url).pathname.slice('/products/'.length);
  if (
    (product?.currency != null && product.currency !== 'USD') ||
    product?.handle !== handle ||
    !numeric(product.id) ||
    !Array.isArray(product.variants) ||
    !product.variants.length ||
    product.variants.length > MAX_VARIANTS
  )
    invalid();
  const seen = new Set();
  const titles = new Set();
  const choices = product.variants.map((v) => {
    const title = label(v.title);
    const key = title.normalize('NFKC').toLowerCase();
    if (!numeric(v.id) || seen.has(v.id) || titles.has(key) || typeof v.available !== 'boolean') invalid();
    seen.add(v.id);
    titles.add(key);
    return {
      id: String(v.id),
      title,
      available:
        v.available &&
        numeric(v.price) &&
        v.requires_selling_plan !== true &&
        product.requires_selling_plan !== true,
      amount: numeric(v.price) ? v.price : null,
    };
  });
  if (link.variant_id && !choices.some((c) => c.id === link.variant_id)) invalid('variant_not_found');
  const host = new URL(link.product_url).hostname;
  const model = describeOptions(product, choices, host);
  // Media is never a purchase key. Don't send raw CDN URLs to buyers.
  const photos = {};
  const addPhoto = (id, value) => {
    const src = typeof value === 'string' ? value : value?.src;
    if (!src || typeof src !== 'string' || src.length > 2048) return;
    try {
      const url = new URL(src, link.product_url);
      if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return;
      if (
        (url.hostname === host && url.pathname.startsWith('/cdn/shop/')) ||
        (url.hostname === 'cdn.shopify.com' && url.pathname.startsWith('/s/files/'))
      )
        photos[id] = url.href;
    } catch {
      /* a missing photograph must not prevent a purchase */
    }
  };
  addPhoto('product', product.featured_image ?? product.images?.[0]);
  for (const v of product.variants) addPhoto(v.id, v.featured_image);
  return {
    productId: String(product.id),
    name: label(product.title),
    choices,
    model,
    photos,
    // A localized number without an explicit currency is not a USD price.
    currency: product.currency === 'USD' ? 'USD' : null,
  };
}

function defaultStoreFetch() {
  // Lazy: loading the SSRF-guarded merchant reader pulls in the UCP client, which a pure-parsing caller never needs.
  return require('../services/ucpBuyerAgentClient').createMerchantDoorFetch();
}

/**
 * Build a reader for one product's options.
 * @param {{ hosts: string[], beforeRead: (host: string) => Promise<boolean>, fetchStore?: Function, currencies?: object,
 *   askCurrency?: boolean }} deps
 *   beforeRead is the host's own admission check (rate limit, store allowlist). It is required: a reader with no
 *   gate would read any listed host for any caller.
 *   currencies (shownCurrency.js createCurrencyMemo) lets the reader ask the store once more which currency its prices
 *   are in, when the answer itself does not say. Without it, such a price stays unnamed. `askCurrency: false` never asks
 *   (the read right before a check or an approval): only the answer itself and what is remembered.
 */
function shopifyOptions({ hosts, fetchStore, beforeRead, currencies, askCurrency = true } = {}) {
  if (typeof beforeRead !== 'function') throw new TypeError('shopifyOptions requires a beforeRead gate');
  const get = fetchStore ?? defaultStoreFetch();
  return async (link) => {
    const parsed = productLink(link.product_url, hosts);
    if (parsed.product_url !== link.product_url || parsed.variant_id) invalid();
    const url = new URL(parsed.product_url);
    if ((await beforeRead(url.hostname)) !== true) invalid('read_refused');
    const ask = (target, timeoutMs) => get(target, {
      method: 'GET',
      // A declared User-Agent: Cloudflare-fronted stores answer a read with none 403 (staging 12-16, judydoll.com).
      headers: { accept: 'application/json', 'cache-control': 'no-cache', 'user-agent': DECLARED_USER_AGENT },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const res = await ask(parsed.product_url + '.js', READ_TIMEOUT_MS);
    if (!res.redirected && isOutage(res.status)) throw new StoreUnavailable(res.status);
    if (
      res.redirected ||
      res.status !== 200 ||
      !/^(?:application\/json|text\/javascript)\b/i.test(res.headers.get('content-type') || '')
    )
      invalid();
    const raw = await res.text();
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) invalid();
    let product;
    try {
      product = JSON.parse(raw);
    } catch {
      invalid();
    }
    const options = optionsFromProduct(link, product);
    if (options.currency !== null) return options;
    const currency = await shownCurrency({
      res, url: parsed.product_url, product, choices: options.choices, memo: currencies,
      read: askCurrency
        ? async (target, timeoutMs) => ((await beforeRead(url.hostname)) === true ? ask(target, timeoutMs) : null)
        : undefined,
    });
    return { ...options, currency };
  };
}

module.exports = { defaultStoreFetch, productLink, optionsFromProduct, shopifyOptions, SelectionUnavailable, StoreUnavailable, MAX_VARIANTS };
