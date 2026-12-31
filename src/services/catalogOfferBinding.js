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

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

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

function urlPinnedVariant(rawUrl) {
  const s = nonEmptyStr(rawUrl);
  if (!s) return { variantId: null, conflict: false };
  try {
    const u = new URL(s, 'https://variant.invalid');
    const seen = [];
    for (const [k, v] of u.searchParams.entries()) {
      const key = k.trim().toLowerCase();
      if (key === 'selling_plan') return { variantId: null, conflict: true };
      if (key !== 'variant') continue;
      const tok = normalizeVariantToken(v);
      if (!tok) return { variantId: null, conflict: true };
      seen.push(tok);
    }
    if (!seen.length) return { variantId: null, conflict: false };
    const uniq = [...new Set(seen)];
    if (uniq.length !== 1) return { variantId: null, conflict: true };
    return { variantId: uniq[0], conflict: false };
  } catch {
    return { variantId: null, conflict: true };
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
  const productUrl = nonEmptyStr(row.product_url) || canonicalUrl;
  const storeDomain = (nonEmptyStr(row.source_domain) || hostFromUrl(canonicalUrl) || hostFromUrl(productUrl) || null);
  const sourceVariantId = normalizeVariantToken(row.source_variant_id);
  const offerMarket = upperStr(row.offer_market || row._evidence_market || row.market);
  const currency = upperStr(row.currency);
  const priceCheckedAt = row.price_checked_at instanceof Date
    ? row.price_checked_at.toISOString()
    : nonEmptyStr(row.price_checked_at);

  return Object.freeze({
    merchant_id: nonEmptyStr(row.merchant_id),
    store_domain: storeDomain ? storeDomain.toLowerCase() : null,
    platform: nonEmptyStr(row.platform),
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
    verification: defaultVerificationState({ priceCheckedAt }),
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
    liveRead?.variant_id ?? card.price_variant_id ?? card.stock_variant_id ?? card.source_variant_id,
  );
  const variantMatches = Boolean(expectedVariant && liveVariant && expectedVariant === liveVariant);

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
        : (typeof card.in_stock === 'boolean' ? card.in_stock : null));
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
    && card.in_stock !== false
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
  card,
  { quantity = 1, nowMs = Date.now(), requireStoreBound = false } = {},
) {
  const binding = getOfferBinding(card);
  const blockers = [];
  if (!binding) {
    return { eligible: false, preview_request: null, blockers: ['missing_offer_binding'] };
  }
  if (!Number.isInteger(quantity) || quantity < 1) blockers.push('invalid_quantity');
  if (!binding.merchant_id) blockers.push('missing_merchant_id');
  if (!binding.store_domain) blockers.push('missing_store_domain');
  if (requireStoreBound && binding.store_bound !== true) blockers.push('store_not_bound');
  if (!binding.product_key) blockers.push('missing_product_key');
  if (!binding.sku_key) blockers.push('missing_sku_key');
  if (!binding.source_variant_id) blockers.push('missing_variant_id');
  if (!binding.offer_id) blockers.push('missing_offer_id');
  if (!binding.market || (binding.serving_market && binding.market !== binding.serving_market)) {
    blockers.push('market_unproven_or_mismatch');
  }
  if (!binding.currency || (binding.serving_currency && binding.currency !== binding.serving_currency)) {
    blockers.push('currency_unproven_or_mismatch');
  }
  if (binding.price === null || binding.price <= 0) blockers.push('no_positive_price');

  const url = binding.canonical_url || binding.product_url;
  const pin = urlPinnedVariant(url);
  if (!url || pin.conflict || !pin.variantId || pin.variantId !== binding.source_variant_id) {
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
      merchant_id: binding.merchant_id,
      merchant_domain: binding.store_domain,
      product_key: binding.product_key,
      sku_key: binding.sku_key,
      offer_id: binding.offer_id,
      product_url: url,
      variant_id: binding.source_variant_id,
      market_country: binding.market,
      expected_currency: binding.currency,
      expected_unit_price: binding.price,
      quantity,
      price_checked_at: v.price_checked_at,
      stock_checked_at: v.stock_checked_at,
      fresh_until: v.fresh_until,
    }),
  };
}

module.exports = {
  OFFER_BINDING,
  buildOfferBinding,
  attachOfferBinding,
  getOfferBinding,
  reconcileOfferBindingAfterVerification,
  evaluateOfferForAgenPazPreview,
  normalizeVariantToken,
};
