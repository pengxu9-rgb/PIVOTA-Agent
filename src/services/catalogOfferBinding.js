'use strict';

// Server-side canonical offer binding carried privately on served search cards via a
// non-enumerable Symbol (never serialized into JSON partner/MCP responses).
//
// Purpose:
//   - Preserve the exact seller, store, product, SKU, variant, offer, market and currency
//     resolved in SQL through normalization, live verification, freshness withholding, and
//     AgenPaz preview handoff.
//   - Separate displayed catalog facts (informational) from merchant-verified price/stock
//     and positive-stock proof (required before any non-charging AgenPaz preview).

const OFFER_BINDING = Symbol.for('pivota.search.offerBinding');

const { isStorefrontSelection, NATIVE_ID } = require('./storefrontProduct');

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const PLATFORM_DIRECT_PLATFORMS = Object.freeze(new Set([
  'shopify_global_catalog',
  'external_seed',
  'shopline',
  'shoplazza',
  'dhgate',
]));
const SHOPLINE_SKU_RE = /^[1-9][0-9]{20,31}$/;
const SHOPLAZZA_UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function nonEmptyStr(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function upperStr(value) {
  const s = nonEmptyStr(value);
  return s ? s.toUpperCase() : null;
}

function hostFromUrl(rawUrl) {
  const s = nonEmptyStr(rawUrl);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function normalizeVariantToken(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) return null;
  const s = String(value).trim();
  if (!s || s.length > 256 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  const low = s.toLowerCase();
  if (low === 'default' || low === 'null' || low === 'none' || low.endsWith('-default') || low.endsWith('::canonical')) {
    return null;
  }
  const gid = /^gid:\/\/shopify\/ProductVariant\/(\d{1,24})$/.exec(s);
  return gid ? gid[1] : s;
}

function hostKey(host) {
  const s = nonEmptyStr(host);
  return s ? s.toLowerCase().replace(/^www\./, '') : null;
}

function urlPinnedVariant(rawUrl) {
  const s = nonEmptyStr(rawUrl);
  if (!s) return { variantId: null, selectorParam: null, conflict: false };
  try {
    const u = new URL(s, 'https://variant.invalid');
    const seen = [];
    let selectorParam = null;
    for (const [k, v] of u.searchParams.entries()) {
      const key = k.trim().toLowerCase();
      if (key === 'selling_plan') return { variantId: null, selectorParam: null, conflict: true };
      if (key !== 'variant' && key !== 'sku') continue;
      const tok = normalizeVariantToken(v);
      if (!tok) return { variantId: null, selectorParam: null, conflict: true };
      if (key === 'sku' && !SHOPLINE_SKU_RE.test(tok) && !/^[A-Za-z0-9_-]{1,64}$/.test(tok)) {
        return { variantId: null, selectorParam: null, conflict: true };
      }
      selectorParam = selectorParam || key;
      seen.push(tok);
    }
    if (!seen.length) return { variantId: null, selectorParam: null, conflict: false };
    const uniq = [...new Set(seen)];
    if (uniq.length !== 1) return { variantId: null, selectorParam: null, conflict: true };
    return { variantId: uniq[0], selectorParam, conflict: false };
  } catch {
    return { variantId: null, selectorParam: null, conflict: true };
  }
}

function parseIsoMs(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function validPositivePrice(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function finiteQuantity(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function defaultVerificationState({ priceCheckedAt = null, stockCheckedAt = null, freshUntil = null } = {}) {
  return Object.freeze({
    status: 'unverified_catalog',
    merchant_price_verified: false,
    stock_verified: false,
    positive_stock_verified: false,
    price_variant_id: null,
    stock_variant_id: null,
    price_checked_at: parseIsoMs(priceCheckedAt) !== null ? priceCheckedAt.trim() : null,
    stock_checked_at: parseIsoMs(stockCheckedAt) !== null ? stockCheckedAt.trim() : null,
    fresh_until: parseIsoMs(freshUntil) !== null ? freshUntil.trim() : null,
    price_source: 'catalog_offer',
  });
}

function buildOfferBinding(row, { servingMarket = null, servingCurrency = null, matchMethod = 'literal' } = {}) {
  if (!row || typeof row !== 'object') return null;
  const canonicalUrl = nonEmptyStr(row.canonical_url);
  const productUrl = nonEmptyStr(row.product_url) || nonEmptyStr(row.destination_url) || canonicalUrl;
  const storeDomain = (nonEmptyStr(row.source_domain) || nonEmptyStr(row.merchant_domain) || nonEmptyStr(row.domain)
    || hostFromUrl(canonicalUrl) || hostFromUrl(productUrl) || null);
  const sourceVariantId = normalizeVariantToken(row.source_variant_id ?? row.variant_id);
  const offerMarket = upperStr(row.offer_market || row._evidence_market || row.market);
  const currency = upperStr(row.currency);
  const priceCheckedAt = row.price_checked_at instanceof Date
    ? row.price_checked_at.toISOString()
    : nonEmptyStr(row.price_checked_at);
  const platform = nonEmptyStr(row.platform)
    || (row.source_table === 'external_product_seeds' ? 'external_seed' : null);
  const bindingMode = (
    PLATFORM_DIRECT_PLATFORMS.has(String(platform || '').toLowerCase())
    || row.source_table === 'external_product_seeds'
    || (!nonEmptyStr(row.merchant_id) && !nonEmptyStr(row.offer_id))
  ) ? 'platform_direct' : 'catalog_offer';

  return Object.freeze({
    binding_mode: bindingMode,
    merchant_id: nonEmptyStr(row.merchant_id),
    store_domain: storeDomain ? storeDomain.toLowerCase() : null,
    platform,
    catalog_track: nonEmptyStr(row.catalog_track),
    source_system: nonEmptyStr(row.source_system),
    source_table: nonEmptyStr(row.source_table),
    product_key: nonEmptyStr(row.product_key),
    source_product_id: nonEmptyStr(row.source_product_id),
    sku_key: nonEmptyStr(row.sku_key),
    source_variant_id: sourceVariantId,
    offer_id: nonEmptyStr(row.offer_id),
    canonical_url: canonicalUrl,
    product_url: productUrl,
    market: offerMarket,
    serving_market: upperStr(servingMarket),
    currency,
    serving_currency: upperStr(servingCurrency),
    price: validPositivePrice(row.price),
    availability: nonEmptyStr(row.availability),
    inventory_quantity: finiteQuantity(row.inventory_quantity),
    store_bound: row.store_bound === true,
    match_method: nonEmptyStr(matchMethod) || 'literal',
    shcgid: nonEmptyStr(row.shcgid),
    shclid: nonEmptyStr(row.shclid),
    verification: defaultVerificationState({ priceCheckedAt }),
  });
}

function buildOfferBindingFromGlobalCatalogItem(
  item,
  variant = null,
  { servingMarket = null, servingCurrency = null } = {},
) {
  if (!item || typeof item !== 'object') return null;
  const chosen = variant && typeof variant === 'object' ? variant : null;
  const productUrl = nonEmptyStr(chosen?.product_url) || nonEmptyStr(item.product_url);
  const storeDomain = nonEmptyStr(item.merchant_domain) || hostFromUrl(productUrl);
  const variantId = normalizeVariantToken(
    chosen?.shopify_variant_id ?? chosen?.variant_id ?? item.matched_shopify_variant_id ?? item.observed_shopify_variant_id,
  );
  const listPrice = chosen?.catalog_list_price && typeof chosen.catalog_list_price === 'object'
    ? chosen.catalog_list_price
    : (item.catalog_list_price && typeof item.catalog_list_price === 'object' ? item.catalog_list_price : null);
  const available = typeof chosen?.catalog_available === 'boolean'
    ? chosen.catalog_available
    : (typeof item.catalog_available === 'boolean' ? item.catalog_available : null);
  return Object.freeze({
    binding_mode: 'platform_direct',
    merchant_id: null,
    store_domain: storeDomain ? storeDomain.toLowerCase() : null,
    platform: 'shopify_global_catalog',
    catalog_track: 'platform_direct',
    source_system: 'shopify_global_catalog',
    source_table: 'shopify_global_catalog',
    product_key: null,
    source_product_id: nonEmptyStr(item.shopify_product_id),
    sku_key: null,
    source_variant_id: variantId,
    offer_id: null,
    canonical_url: productUrl,
    product_url: productUrl,
    market: upperStr(item.market || servingMarket),
    serving_market: upperStr(servingMarket),
    currency: upperStr(listPrice?.currency || servingCurrency),
    serving_currency: upperStr(servingCurrency),
    price: validPositivePrice(listPrice?.amount),
    availability: available === true ? 'in_stock' : (available === false ? 'out_of_stock' : null),
    inventory_quantity: null,
    store_bound: false,
    match_method: 'platform_direct',
    shcgid: nonEmptyStr(chosen?.shcgid || item.shcgid),
    shclid: nonEmptyStr(chosen?.shclid || item.shclid),
    verification: defaultVerificationState(),
  });
}

function buildOfferBindingFromUcpFeedRecord(
  record,
  { platform = null, servingMarket = null, servingCurrency = null } = {},
) {
  if (!record || typeof record !== 'object') return null;
  const normalizedPlatform = nonEmptyStr(platform || record.platform || record.source)?.toLowerCase() || null;
  const productUrl = nonEmptyStr(record.product_url) || nonEmptyStr(record.url);
  const storeDomain = nonEmptyStr(record.merchant_domain) || nonEmptyStr(record.seller_domain) || hostFromUrl(productUrl);
  const pinned = urlPinnedVariant(productUrl);
  const variantId = normalizeVariantToken(record.source_variant_id ?? record.variant_id ?? record.sku_id)
    || (!pinned.conflict ? pinned.variantId : null);
  return Object.freeze({
    binding_mode: 'platform_direct',
    merchant_id: nonEmptyStr(record.merchant_id),
    store_domain: storeDomain ? storeDomain.toLowerCase() : null,
    platform: normalizedPlatform,
    catalog_track: 'platform_ucp_feed',
    source_system: normalizedPlatform ? `ucp_feed_${normalizedPlatform}` : 'ucp_feed',
    source_table: 'ucp_feed_records',
    product_key: nonEmptyStr(record.product_key),
    source_product_id: nonEmptyStr(record.product_id),
    sku_key: nonEmptyStr(record.sku_key),
    source_variant_id: variantId,
    offer_id: nonEmptyStr(record.offer_id),
    canonical_url: productUrl,
    product_url: productUrl,
    market: upperStr(record.market || servingMarket),
    serving_market: upperStr(servingMarket),
    currency: upperStr(record.currency || servingCurrency),
    serving_currency: upperStr(servingCurrency),
    price: validPositivePrice(record.price),
    availability: nonEmptyStr(record.availability),
    inventory_quantity: finiteQuantity(record.inventory_quantity),
    store_bound: false,
    match_method: 'platform_ucp_feed',
    shcgid: null,
    shclid: null,
    verification: defaultVerificationState(),
  });
}

function attachOfferBinding(card, binding) {
  if (!card || typeof card !== 'object' || !binding) return card;
  card[OFFER_BINDING] = binding;
  return card;
}

function getOfferBinding(card) {
  if (!card || typeof card !== 'object') return null;
  const binding = card[OFFER_BINDING];
  return binding && typeof binding === 'object' ? binding : null;
}

// A catalog identifier copied into an overlay is not independent merchant
// evidence. Check every supplied carrier before adopting any part of a reply.
function conflictsWithOffer(binding, card) {
  if (!binding || !card) return true;
  for (const evidence of [card, card.live_read]) {
    if (!evidence) continue;
    for (const field of ['merchant_id', 'offer_id', 'product_key', 'sku_key', 'source_product_id']) {
      if (evidence[field] != null && String(evidence[field]) !== binding[field]) return true;
    }
    for (const field of ['source_variant_id', 'variant_id', 'price_variant_id', 'stock_variant_id']) {
      if (evidence[field] != null && normalizeVariantToken(evidence[field]) !== binding.source_variant_id) return true;
    }
    for (const field of ['market', 'market_country', 'offer_market']) {
      if (evidence[field] != null && upperStr(evidence[field]) !== binding.market) return true;
    }
    for (const field of ['currency', 'price_currency']) {
      if (evidence[field] != null && upperStr(evidence[field]) !== binding.currency) return true;
    }
    for (const field of ['host', 'store_domain', 'merchant_domain', 'source_domain']) {
      if (evidence[field] != null && hostKey(evidence[field]) !== hostKey(binding.store_domain)) return true;
    }
    for (const field of ['canonical_url', 'product_url', 'destination_url', 'merchant_canonical_url']) {
      const url = evidence[field];
      if (url == null) continue;
      const pin = urlPinnedVariant(url);
      if (pin.conflict || (pin.variantId && pin.variantId !== binding.source_variant_id)) return true;
      if (url !== binding.canonical_url && url !== binding.product_url) return true;
    }
  }
  return false;
}

function negativeStock(card) {
  const read = card.live_read;
  return read?.status === 'variant_gone' || read?.available === false || read?.variant_in_stock === false
    || card.in_stock === false || card.available === false
    || (card.inventory_quantity != null && !(Number(card.inventory_quantity) > 0))
    || /^(?:out[ _-]of[ _-]stock|unavailable|sold[ _-]out)$/i.test(String(card.availability || '').trim());
}

function reconcileOfferBindingAfterVerification(
  binding,
  card,
  { nowMs = Date.now(), withheld = false } = {},
) {
  if (!binding || typeof binding !== 'object') return null;
  if (withheld) {
    return Object.freeze({
      ...binding,
      price: null,
      availability: null,
      inventory_quantity: null,
      verification: Object.freeze({
        ...binding.verification,
        status: 'stale_withheld',
        merchant_price_verified: false,
        stock_verified: false,
        positive_stock_verified: false,
        fresh_until: null,
      }),
    });
  }
  if (!card || typeof card !== 'object') return binding;

  const liveRead = card.live_read && typeof card.live_read === 'object' ? card.live_read : null;
  const answeredLive = card.price_source === 'merchant_live' || card.price_source === 'merchant_cache';
  const expectedVariant = binding.source_variant_id;
  const liveVariant = normalizeVariantToken(
    liveRead?.variant_id,
  );
  const variantMatches = Boolean(expectedVariant && liveVariant && expectedVariant === liveVariant
    && !conflictsWithOffer(binding, card));

  const nextPrice = validPositivePrice(card.price);
  const nextCurrency = upperStr(card.currency) || binding.currency;
  const currencyMatches = Boolean(nextCurrency && (!binding.serving_currency || nextCurrency === binding.serving_currency));

  const rawPriceAt = nonEmptyStr(card.price_checked_at) || nonEmptyStr(liveRead?.checked_at) || nonEmptyStr(card.price_as_of);
  const priceAtMs = parseIsoMs(rawPriceAt);
  const priceTimestampValid = priceAtMs !== null && priceAtMs <= nowMs;

  const rawStockAt = nonEmptyStr(card.stock_checked_at) || nonEmptyStr(liveRead?.checked_at);
  const stockAtMs = parseIsoMs(rawStockAt);
  const stockTimestampValid = stockAtMs !== null && stockAtMs <= nowMs;

  const rawFreshUntil = nonEmptyStr(card.fresh_until)
    || nonEmptyStr(liveRead?.fresh_until)
    || nonEmptyStr(card.execution_spec?.expected_total_expires_at);
  const freshUntilMs = parseIsoMs(rawFreshUntil);

  const liveStatus = nonEmptyStr(liveRead?.status);
  const isVariantGone = liveStatus === 'variant_gone';
  const explicitPriceVerified = Boolean(
    !isVariantGone
    && variantMatches
    && currencyMatches
    && nextPrice !== null
    && priceTimestampValid
    && (card.merchant_price_verified === true || (answeredLive && liveStatus === 'verified')),
  );

  const liveAvailable = typeof liveRead?.available === 'boolean'
    ? liveRead.available
    : (typeof liveRead?.variant_in_stock === 'boolean'
        ? liveRead.variant_in_stock
        : null);
  const nextQty = finiteQuantity(card.inventory_quantity);

  const explicitStockChecked = Boolean(
    variantMatches
    && stockTimestampValid
    && (
      isVariantGone
      || card.stock_verified === true
      || (liveStatus === 'verified' && typeof liveAvailable === 'boolean')
    ),
  );
  const positiveStockVerified = Boolean(
    explicitStockChecked
    && !isVariantGone
    && liveAvailable === true
    && !negativeStock(card)
    && (nextQty === null || nextQty > 0),
  );

  let status = binding.verification.status;
  if (isVariantGone || (explicitStockChecked && !positiveStockVerified)) {
    status = 'live_unavailable';
  } else if (explicitPriceVerified && positiveStockVerified && freshUntilMs !== null && freshUntilMs > nowMs) {
    status = 'live_verified';
  } else if (explicitPriceVerified || explicitStockChecked) {
    status = 'partially_verified';
  }

  return Object.freeze({
    ...binding,
    price: nextPrice ?? binding.price,
    currency: nextCurrency,
    availability: card.in_stock === false ? 'out_of_stock' : (nonEmptyStr(card.availability) || binding.availability),
    inventory_quantity: card.in_stock === false ? 0 : (nextQty !== null ? nextQty : binding.inventory_quantity),
    verification: Object.freeze({
      status,
      merchant_price_verified: explicitPriceVerified,
      stock_verified: explicitStockChecked,
      positive_stock_verified: positiveStockVerified,
      price_variant_id: explicitPriceVerified ? liveVariant : null,
      stock_variant_id: explicitStockChecked ? liveVariant : null,
      price_checked_at: priceTimestampValid ? rawPriceAt : binding.verification.price_checked_at,
      stock_checked_at: stockTimestampValid ? rawStockAt : binding.verification.stock_checked_at,
      fresh_until: freshUntilMs !== null ? rawFreshUntil : null,
      price_source: nonEmptyStr(card.price_source) || binding.verification.price_source,
    }),
  });
}

function evaluateOfferForAgenPazPreview(
  cardOrBinding,
  { mode = 'auto', quantity = 1, nowMs = Date.now(), requireStoreBound = false } = {},
) {
  const binding = getOfferBinding(cardOrBinding)
    || (cardOrBinding && typeof cardOrBinding === 'object' && cardOrBinding.verification ? cardOrBinding : null);
  const blockers = [];
  if (!binding) {
    return { eligible: false, preview_request: null, blockers: ['missing_offer_binding'] };
  }
  const resolvedMode = mode === 'auto'
    ? (binding.binding_mode === 'platform_direct' ? 'platform_direct' : 'catalog_offer')
    : mode;

  if (!Number.isInteger(quantity) || quantity < 1) blockers.push('invalid_quantity');
  if (!binding.store_domain) blockers.push('missing_store_domain');
  if (resolvedMode === 'catalog_offer') {
    if (!binding.merchant_id) blockers.push('missing_merchant_id');
    if (requireStoreBound && binding.store_bound !== true) blockers.push('store_not_bound');
    if (!binding.product_key) blockers.push('missing_product_key');
    if (!binding.sku_key) blockers.push('missing_sku_key');
    if (!binding.offer_id) blockers.push('missing_offer_id');
  }
  if (!binding.source_variant_id) blockers.push('missing_variant_id');
  if (!binding.market || (binding.serving_market && binding.market !== binding.serving_market)) {
    blockers.push('market_unproven_or_mismatch');
  }
  if (!binding.currency || (binding.serving_currency && binding.currency !== binding.serving_currency)) {
    blockers.push('currency_unproven_or_mismatch');
  }
  if (binding.price === null || binding.price <= 0) blockers.push('no_positive_price');

  const url = binding.product_url || binding.canonical_url;
  const pin = urlPinnedVariant(url);
  let parsedUrl = null;
  if (url) {
    try { parsedUrl = new URL(url); } catch { parsedUrl = null; }
  }
  const httpsHostOk = Boolean(
    parsedUrl && parsedUrl.protocol === 'https:'
    && binding.store_domain && hostKey(parsedUrl.hostname) === hostKey(binding.store_domain),
  );
  if (!httpsHostOk || pin.conflict) {
    blockers.push('url_variant_mismatch');
  } else if (pin.variantId) {
    if (pin.variantId !== binding.source_variant_id) blockers.push('url_variant_mismatch');
  } else if (resolvedMode === 'catalog_offer') {
    blockers.push('url_variant_mismatch');
  } else if (
    !binding.source_variant_id
    || (!isStorefrontSelection(parsedUrl.pathname, binding.source_variant_id)
      && !NATIVE_ID.test(binding.source_variant_id)
      && !SHOPLINE_SKU_RE.test(binding.source_variant_id)
      && !SHOPLAZZA_UUID_RE.test(binding.source_variant_id))
  ) {
    blockers.push('url_variant_mismatch');
  }

  const v = binding.verification || {};
  if (v.merchant_price_verified !== true) blockers.push('merchant_price_unverified');
  if (v.price_variant_id !== binding.source_variant_id) blockers.push('price_variant_unproven');
  const priceAtMs = parseIsoMs(v.price_checked_at);
  if (priceAtMs === null || priceAtMs > nowMs) blockers.push('price_timestamp_unknown');

  if (v.stock_verified !== true) blockers.push('stock_unverified');
  if (v.positive_stock_verified !== true) blockers.push('stock_unavailable_or_unproven');
  if (v.stock_variant_id !== binding.source_variant_id) blockers.push('stock_variant_unproven');
  if (binding.inventory_quantity !== null && binding.inventory_quantity < quantity) {
    blockers.push('insufficient_stock_quantity');
  }
  const stockAtMs = parseIsoMs(v.stock_checked_at);
  if (stockAtMs === null || stockAtMs > nowMs) blockers.push('stock_timestamp_unknown');

  const freshUntilMs = parseIsoMs(v.fresh_until);
  if (freshUntilMs === null || freshUntilMs <= nowMs) blockers.push('stale_or_missing_expiry');

  if (blockers.length > 0) {
    return { eligible: false, preview_request: null, blockers };
  }

  return {
    eligible: true,
    blockers: [],
    preview_request: Object.freeze({
      item_source: resolvedMode === 'platform_direct' ? 'cart_link' : 'catalog_offer',
      ...(binding.platform ? { platform: binding.platform } : {}),
      ...(binding.merchant_id ? { merchant_id: binding.merchant_id } : {}),
      merchant_domain: binding.store_domain,
      ...(binding.product_key ? { product_key: binding.product_key } : {}),
      ...(binding.sku_key ? { sku_key: binding.sku_key } : {}),
      ...(binding.offer_id ? { offer_id: binding.offer_id } : {}),
      product_url: url,
      variant_id: binding.source_variant_id,
      market_country: binding.market,
      expected_currency: binding.currency,
      expected_unit_price: binding.price,
      quantity,
      price_checked_at: v.price_checked_at,
      stock_checked_at: v.stock_checked_at,
      fresh_until: v.fresh_until,
      ...(binding.shcgid ? { shcgid: binding.shcgid } : {}),
      ...(binding.shclid ? { shclid: binding.shclid } : {}),
    }),
  };
}

module.exports = {
  conflictsWithOffer,
  negativeStock,
  OFFER_BINDING,
  PLATFORM_DIRECT_PLATFORMS,
  buildOfferBinding,
  buildOfferBindingFromGlobalCatalogItem,
  buildOfferBindingFromUcpFeedRecord,
  attachOfferBinding,
  getOfferBinding,
  reconcileOfferBindingAfterVerification,
  evaluateOfferForAgenPazPreview,
  normalizeVariantToken,
  urlPinnedVariant,
};
