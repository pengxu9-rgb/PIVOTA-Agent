'use strict';

const { createMerchantDoorFetch } = require('./ucpBuyerAgentClient');

// Magento Open Source / PaaS. Guest requests carry no catalog or payment credential.
const VARIANT_OPTIONS = `query PivotaCartVariants($parents: [String!]) {
  products(filter: {sku: {in: $parents}}, pageSize: 20) { items {
    sku ... on ConfigurableProduct { variants { product { sku stock_status } attributes { uid } } }
  } }
}`;

const CART_FIELDS = `id prices { grand_total { currency value } } itemsV2(pageSize: 20) { total_count items {
  __typename quantity product { sku }
  ... on ConfigurableCartItem { configured_variant { sku } }
} }`;
const ADD_PRODUCTS = `mutation PivotaGuestCart($id: String!, $items: [CartItemInput!]!) {
  addProductsToCart(cartId: $id, cartItems: $items) {
    user_errors { code }
    cart { ${CART_FIELDS} }
  }
}`;
const READ_CART = `query PivotaPreparedCart($id: String!) { cart(cart_id: $id) { ${CART_FIELDS} } }`;

const APPLY_COUPON = `mutation PivotaGuestCoupon($input: ApplyCouponToCartInput!) {
  applyCouponToCart(input: $input) { cart { id applied_coupons { code } } }
}`;

class CartError extends Error {
  constructor(code, status = 422, merchantMessage) {
    super(code);
    this.status = status;
    if (merchantMessage) this.merchantMessage = merchantMessage;
  }
}

function requireValue(condition, code, status) {
  if (!condition) throw new CartError(code, status);
}

function nonempty(value, limit = 255) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
}

// Plain text only: a field may not smuggle structure or control characters.
function addressText(value) {
  return typeof value === 'string' && value.length <= 255 && !/[\x00-\x1f\x7f]/.test(value);
}

// The store decides which address fields a country needs (no postcode, phone,
// email or region rule of ours). We keep only the market match and pass the
// buyer's fields through; Magento's own rejection is what the buyer sees.
function addressForCountry(address, country) {
  requireValue(address && address.country_id === country, 'address_market_mismatch');
  const safe = { country_id: country };
  for (const key of ['firstname', 'lastname', 'company', 'city', 'postcode', 'telephone', 'email', 'region', 'region_code']) {
    if (address[key] === undefined) continue;
    requireValue(addressText(address[key]), 'invalid_address');
    safe[key] = address[key];
  }
  if (address.street !== undefined) {
    requireValue(Array.isArray(address.street) && address.street.length <= 4 &&
      address.street.every(line => addressText(line)), 'invalid_address');
    safe.street = address.street;
  }
  if (address.region_id !== undefined) {
    requireValue(Number.isSafeInteger(address.region_id), 'invalid_address');
    safe.region_id = address.region_id;
  }
  return safe;
}

// Magento REST errors are templates: {"message": "\"%fieldName\" is required.", "parameters": {...}}.
function storeMessage(body) {
  if (!body || typeof body.message !== 'string') return undefined;
  const params = body.parameters;
  const text = body.message.replace(/%(\w+)/g, (match, name) => {
    const value = Array.isArray(params) ? params[Number(name) - 1] : params?.[name];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : match;
  });
  return text.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300) || undefined;
}

function cartItems(items) {
  requireValue(Array.isArray(items) && items.length >= 1 && items.length <= 20, 'invalid_cart_items');
  const seen = new Set();
  return items.map(line => {
    requireValue(line && typeof line === 'object', 'invalid_cart_item');
    const { sku, parent_sku, quantity } = line;
    requireValue(nonempty(sku, 64) && !seen.has(sku) &&
      Number.isSafeInteger(quantity) && quantity > 0 && quantity <= 1000, 'invalid_cart_item');
    seen.add(sku);
    if (parent_sku === undefined) return { sku, quantity };
    requireValue(nonempty(parent_sku, 64) && sku !== parent_sku, 'invalid_parent_sku');
    return { sku, parent_sku, quantity };
  });
}

function verifyItems(page, expected) {
  requireValue(page?.total_count === expected.length && page.items?.length === expected.length,
    'cart_line_count_mismatch', 409);
  const exact = expected.every(({ sku, parent_sku, quantity }) => page.items.some(line => {
    if (line?.quantity !== quantity) return false;
    if (parent_sku) return line.__typename === 'ConfigurableCartItem' &&
      line.product?.sku === parent_sku && line.configured_variant?.sku === sku;
    return line.__typename === 'SimpleCartItem' && line.product?.sku === sku;
  }));
  requireValue(exact, 'cart_variant_mismatch', 409);
}

function money(value, signed = false) {
  requireValue((typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value))) &&
    Number.isFinite(Number(value)) && (signed || Number(value) >= 0), 'invalid_merchant_amount', 502);
  return String(value);
}

// The connected path uses its enrollment. The shopper path supplies a verified storefront
// and option UIDs from a fresh same-origin route read. Never accept UIDs from a request body.
// The sandbox uses a fixed synthetic HTTPS origin mapped to loopback by its test transport.
function createMagentoGuestCart(binding, fetchImpl = createMerchantDoorFetch(), routeOptions) {
  const { store_url, store_view, country, currency } = binding;
  let base;
  try {
    base = new URL(store_url);
  } catch {
    throw new CartError('invalid_magento_binding', 503);
  }
  requireValue(base.protocol === 'https:' && !base.username && !base.password &&
    !base.search && !base.hash && /^[A-Za-z0-9_]+$/.test(store_view) &&
    typeof store_view === 'string' && /^[A-Z]{2}$/.test(country) && /^[A-Z]{3}$/.test(currency),
    'invalid_magento_binding', 503);
  const originPath = base.href.replace(/\/$/, '');
  const rest = '/rest/' + store_view + '/V1/guest-carts';

  async function call(method, path, body, { addressStep = false } = {}) {
    try {
      const response = await fetchImpl(originPath + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json', accept: 'application/json', Store: store_view },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (addressStep && response.status >= 400 && response.status < 500) {
        const rejection = await response.json().catch(() => undefined);
        throw new CartError('address_rejected_by_store', 422, storeMessage(rejection));
      }
      if (!response.ok) throw new CartError('magento_request_declined', 502);
      return await response.json();
    } catch (error) {
      if (error instanceof CartError) throw error;
      throw new CartError('magento_unavailable', 502);
    }
  }

  async function prepare(input) {
    requireValue(input?.country === country && input.currency === currency, 'market_not_authorized', 403);
    const items = cartItems(input.items);
    const shipping = addressForCountry(input.shipping_address, country);
    // Billing may be in a different country; this pilot supports same-market physical orders only.
    const billing = addressForCountry(input.billing_address || shipping, country);
    const method = input.shipping_method;
    if (method !== undefined) requireValue(nonempty(method?.method_code) && nonempty(method?.carrier_code),
      'invalid_shipping_method');
    const coupon = input.coupon;
    if (coupon !== undefined) requireValue(nonempty(coupon, 128), 'invalid_coupon');

    // On Open Source 2.4.8-p5 an add with parent_sku + sku can become a
    // standalone SimpleCartItem. Resolve Magento's own selected_options UIDs
    // and then check the resulting configurable line and child SKU.
    const parents = [...new Set(items.map(item => item.parent_sku).filter(Boolean))];
    let products;
    if (parents.length && !routeOptions) {
      const catalog = await call('POST', '/graphql', { query: VARIANT_OPTIONS, variables: { parents } });
      products = catalog?.data?.products?.items;
      requireValue(!catalog?.errors?.length && Array.isArray(products), 'magento_variant_query_failed', 502);
    }
    const selections = items.map(item => {
      if (!item.parent_sku) return item;
      let selected;
      if (routeOptions) {
        selected = routeOptions.get(item.sku);
      } else {
        const product = products.find(p => p?.sku === item.parent_sku);
        const matches = product?.variants?.filter(v => v?.product?.sku === item.sku);
        requireValue(matches?.length === 1 && matches[0].product.stock_status === 'IN_STOCK',
          'magento_item_rejected', 409);
        selected = matches[0].attributes?.map(attr => attr?.uid);
      }
      requireValue(selected?.length && selected.every(uid => nonempty(uid)) &&
        new Set(selected).size === selected.length, 'invalid_variant_options', 409);
      return { sku: item.parent_sku, quantity: item.quantity, selected_options: selected };
    });
    const id = await call('POST', rest);
    requireValue(typeof id === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(id), 'invalid_cart_id', 502);
    const quote = rest + '/' + id;
    const added = await call('POST', '/graphql', { query: ADD_PRODUCTS, variables: { id, items: selections } });
    const result = added?.data?.addProductsToCart;
    requireValue(!added?.errors?.length && Array.isArray(result?.user_errors) && !result.user_errors.length &&
      result.cart?.id === id, 'magento_item_rejected', 409);
    requireValue(result.cart.prices?.grand_total?.currency === currency, 'quote_currency_mismatch', 409);
    verifyItems(result.cart.itemsV2, items);
    if (coupon) {
      const applied = await call('POST', '/graphql', { query: APPLY_COUPON,
        variables: { input: { cart_id: id, coupon_code: coupon } } });
      const updated = applied?.data?.applyCouponToCart?.cart;
      requireValue(!applied?.errors?.length && updated?.id === id &&
        updated.applied_coupons?.some(entry => entry?.code === coupon), 'coupon_rejected', 409);
    }
    const estimates = await call('POST', quote + '/estimate-shipping-methods', { address: shipping }, { addressStep: true });
    requireValue(Array.isArray(estimates), 'invalid_shipping_methods', 502);
    const methods = estimates.filter(m => m?.available === true && nonempty(m.carrier_code) && nonempty(m.method_code))
      .map(m => ({ carrier_code: m.carrier_code, method_code: m.method_code, amount: money(m.amount) }));
    if (!method) return { state: 'shipping_selection_required', country, currency, shipping_methods: methods };
    requireValue(methods.some(m => m.carrier_code === method.carrier_code && m.method_code === method.method_code),
      'shipping_method_unavailable', 409);
    const priced = await call('POST', quote + '/shipping-information', { addressInformation: {
      shipping_address: shipping, billing_address: billing,
      shipping_carrier_code: method.carrier_code, shipping_method_code: method.method_code,
    } }, { addressStep: true });
    const totals = priced?.totals;
    requireValue(totals?.quote_currency_code === currency, 'quote_currency_mismatch', 409);
    if (coupon) requireValue(totals.coupon_code === coupon, 'coupon_not_applied', 409);
    // Sales rules and shipping selection can modify a quote after the add.
    // Verify Magento still holds exactly the selected lines and total.
    const current = await call('POST', '/graphql', { query: READ_CART, variables: { id } });
    const confirmed = current?.data?.cart;
    requireValue(!current?.errors?.length && confirmed?.id === id, 'cart_readback_failed', 409);
    verifyItems(confirmed.itemsV2, items);
    const grandTotal = money(totals.grand_total);
    const grand = confirmed.prices?.grand_total;
    requireValue(grand?.currency === currency && Number(money(grand.value)) === Number(grandTotal),
      'quote_total_changed', 409);
    return {
      state: 'prepared', cart_id: id, country, currency, items, shipping_methods: methods,
      payment_methods: (priced.payment_methods || []).map(m => m?.code).filter(code => nonempty(code)),
      totals: {
        subtotal: money(totals.subtotal), shipping: money(totals.shipping_amount),
        tax: money(totals.tax_amount), discount: money(totals.discount_amount, true),
        grand_total: grandTotal,
      },
    };
  }
  return { prepare };
}

module.exports = { CartError, createMagentoGuestCart };
