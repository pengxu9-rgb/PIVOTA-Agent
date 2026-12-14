'use strict';

const { isIP } = require('node:net');
const { createMerchantDoorFetch, forbiddenHostName } = require('./ucpBuyerAgentClient');
const { CartError, createMagentoGuestCart } = require('./magentoGuestCart');

// URL lookup also works when a Search-only product is missing from products(filter: {sku}).
// The product path is a GraphQL variable. Only the origin ever selects a network destination.
const PRODUCT = 'sku name stock_status price_range { minimum_price { final_price { value currency } } }';
const QUERY = `query ShopperProduct($path:String!) {
  storeConfig { store_code default_display_currency_code }
  route(url:$path) {
    __typename relative_url redirect_code
    ... on ProductInterface { ${PRODUCT} }
    ... on ConfigurableProduct {
      variants { attributes { uid code label } product { ${PRODUCT} } }
    }
  }
}`;

function check(ok, code, status = 422) {
  if (!ok) throw new CartError(code, status);
}

function text(value, max = 255) {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function productUrl(raw) {
  check(text(raw, 2048) && /^https:\/\//i.test(raw) && !raw.includes('\\'), 'invalid_product_url');
  let url;
  try { url = new URL(raw); } catch { throw new CartError('invalid_product_url'); }
  check(!url.username && !url.password && !url.port && url.hostname.includes('.') &&
    !url.hostname.endsWith('.') && !isIP(url.hostname) && !forbiddenHostName(url.hostname) &&
    url.pathname.length > 1 && !url.pathname.includes('//') && !/%(2f|5c|00)/i.test(url.pathname),
    'invalid_product_url');
  // Never forward analytics parameters, fragment choices, or other URL state to the merchant.
  return { origin: url.origin, path: url.pathname.slice(1) };
}

function inStock(row) {
  check(['IN_STOCK', 'OUT_OF_STOCK'].includes(row?.stock_status), 'unverified_availability', 409);
  return row.stock_status === 'IN_STOCK';
}

function verifiedProduct(data, target) {
  const { store_code: view, default_display_currency_code: currency } = data?.storeConfig || {};
  const parent = data?.route;
  // Magento may preserve trailing spaces on merchant-entered display names. Keep identifiers exact.
  const name = typeof parent?.name === 'string' ? parent.name.trim() : '';
  check(text(view, 64) && /^[A-Za-z0-9_]+$/.test(view) && text(currency, 3) && /^[A-Z]{3}$/.test(currency),
    'storefront_unconfirmed', 409);
  check(parent?.redirect_code === 0 && parent.relative_url === target.path &&
    ['SimpleProduct', 'ConfigurableProduct'].includes(parent.__typename) &&
    text(parent.sku, 64) && text(name), 'product_unconfirmed', 409);
  const configurable = parent.__typename === 'ConfigurableProduct';
  const rows = configurable ? parent.variants : [{ product: parent }];
  check(Array.isArray(rows) && rows.length && rows.length <= 500, 'variants_unconfirmed', 409);
  const parentAvailable = inStock(parent);
  const seen = new Set();
  const choices = rows.map(row => {
    const sku = row?.product?.sku;
    check(text(sku, 64) && !seen.has(sku) && (!configurable || sku !== parent.sku), 'ambiguous_variant', 409);
    seen.add(sku);
    const price = row.product.price_range?.minimum_price?.final_price;
    check(price?.currency === currency && Number.isFinite(price.value) && price.value > 0, 'unverified_price', 409);
    const attrs = configurable ? row.attributes : [];
    check(Array.isArray(attrs) && (!configurable || attrs.length) && attrs.length <= 32 &&
      attrs.every(a => text(a?.uid) && text(a.code) && text(a.label)) &&
      new Set(attrs.map(a => a.code)).size === attrs.length &&
      new Set(attrs.map(a => a.uid)).size === attrs.length, 'invalid_variant_options', 409);
    return {
      variant: { sku, amount: price.value, available: inStock(row.product) && parentAvailable,
        options: attrs.map(({ code, label }) => ({ code, label })) },
      uids: attrs.map(a => a.uid),
    };
  });
  return {
    product: { origin: target.origin, store_view: view, product_url: target.origin + '/' + target.path,
      name, parent_sku: parent.sku, currency, variants: choices.map(c => c.variant) },
    choices,
  };
}

function createMagentoShopper({ fetchImpl = createMerchantDoorFetch() } = {}) {
  const send = (url, init) => fetchImpl(url, {
    ...init, headers: { ...init.headers, 'user-agent': 'Pivota-Shopping-Agent/1.0' },
  });

  async function read(target) {
    let data;
    try {
      const response = await send(target.origin + '/graphql', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ query: QUERY, variables: { path: target.path } }),
      });
      check(response.ok, 'storefront_unavailable', 502);
      const result = await response.json();
      check(!result?.errors?.length, 'storefront_unconfirmed', 409);
      data = result?.data;
    } catch (err) {
      if (err instanceof CartError) throw err;
      throw new CartError('storefront_unavailable', 502);
    }
    return verifiedProduct(data, target);
  }

  async function resolve(url) {
    return (await read(productUrl(url))).product;
  }

  // The trusted caller establishes buyer intent for one origin before disclosing an address.
  // Never accept option UIDs, an endpoint, or the previous price as evidence from the caller.
  async function quote(input) {
    const { approved_origin, country, currency, store_view, items } = input || {};
    check(input?.buyer_requested_quote === true && text(approved_origin, 300), 'quote_not_authorized', 403);
    check(text(country, 2) && /^[A-Z]{2}$/.test(country) && input.shipping_address?.country_id === country &&
      text(currency, 3) && text(store_view, 64), 'market_not_authorized', 403);
    check(Array.isArray(items) && items.length > 0 && items.length <= 20, 'invalid_cart_items');
    const targets = items.map(line => {
      const target = productUrl(line?.product_url);
      check(target.origin === approved_origin, 'origin_mismatch', 403);
      check(text(line.parent_sku, 64) && text(line.sku, 64) && Number.isSafeInteger(line.quantity) &&
        line.quantity > 0 && line.quantity <= 1000 && Number.isFinite(line.amount) && line.amount > 0,
        'invalid_selection');
      return target;
    });
    check(new Set(items.map(line => line.sku)).size === items.length, 'duplicate_selection');
    const lines = [];
    const options = new Map();
    const pages = new Map();
    for (const [i, target] of targets.entries()) {
      if (!pages.has(target.path)) pages.set(target.path, await read(target));
      const { product, choices } = pages.get(target.path);
      const line = items[i];
      check(product.store_view === store_view && product.currency === currency &&
        product.parent_sku === line.parent_sku, 'selection_changed', 409);
      const chosen = choices.find(c => c.variant.sku === line.sku);
      check(chosen?.variant.available && chosen.variant.amount === line.amount, 'selection_changed', 409);
      if (chosen.uids.length) options.set(line.sku, chosen.uids);
      lines.push({ sku: line.sku, quantity: line.quantity,
        ...(chosen.uids.length ? { parent_sku: product.parent_sku } : {}) });
    }
    const cart = createMagentoGuestCart({ store_url: approved_origin, store_view, country, currency }, send, options);
    const result = await cart.prepare({ country, currency, items: lines, shipping_address: input.shipping_address,
      billing_address: input.billing_address, coupon: input.coupon, shipping_method: input.shipping_method });
    return { ...result, origin: approved_origin, store_view, order_available: false };
  }

  return { resolve, quote };
}

module.exports = { createMagentoShopper };
