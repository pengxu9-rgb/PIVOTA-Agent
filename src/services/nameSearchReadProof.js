'use strict';

// Inspect before normalization. A title-only nonmatch is distinguishable
// from a suppressed row only while the raw flags are still available.
const clearMessages = value => value == null || (Array.isArray(value) && !value.length);
const positiveStock = value => typeof value === 'string' && /^(?:in[_ -]?stock|available|active|true)$/i.test(value.trim());

// Read every money carrier used by searchProductPrice, including subsidiary
// offers and displayed catalog prices. A valid outer price cannot mask a veto.
const moneyKeys = ['price', 'pricing', 'current', 'sale', 'min', 'offer_price', 'offerPrice',
  'catalog_list_price', 'catalogListPrice'];
const amounts = ['amount', 'value', 'price_amount', 'priceAmount', 'current_price', 'currentPrice',
  'sale_price', 'salePrice', 'min_price', 'minPrice', 'amount_minor', 'amountMinor'];
const positiveAmount = value => (typeof value === 'string' || typeof value === 'number') &&
  Number.isFinite(Number(value)) && Number(value) > 0;
const evidenceKeys = [...moneyKeys, 'product_payload', 'productPayload', 'availability', 'seller',
  'offer', 'metadata', 'inventory', 'variant', 'commerce_facts_v1', 'commerceFactsV1',
  'commerce_verification', 'commerceVerification', 'suppression_flags', 'suppressionFlags',
  'external_seed_suppression_flags', 'seed_data', 'seedData', 'external_seed', 'externalSeed',
  'snapshot', 'derived', 'recall', 'route_health', 'live_read'];
const optionGroups = [
  ['offers', 'offer_count', 'offerCount'], ['variants', 'variant_count', 'variantCount'],
  ['catalog_variants', 'catalog_variant_count', 'catalogVariantCount'],
];

function clearRecord(value, statuses, market, currency) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      value.error || value.error_code || value.code || value.isError || value.success === false ||
      value.ok === false || value.partial || value.incomplete || value.degraded || value.rows_withheld ||
      value.safety || value.suppressed || value.statusCode || value.status_code || value.http_status ||
      value.upstream_status || (value.status && !statuses.includes(value.status)) ||
      !clearMessages(value.messages) || !clearMessages(value.errors)) return false;

  // A normalized price or stock flag must never override inconsistent raw
  // evidence. These aliases also occur on nested variants, prices and sellers.
  if ((market && [value.market, value.market_country, value.marketCountry]
        .some(country => country != null && country !== market)) ||
      (currency && [value.currency, value.price_currency, value.priceCurrency, value.currency_code, value.currencyCode]
        .some(code => code != null && code !== currency)) ||
      amounts.some(key => value[key] != null && !positiveAmount(value[key])) ||
      [value.catalog_track, value.catalogTrack, value.offer_catalog_track, value.offerCatalogTrack]
        .some(track => track != null &&
          (typeof track !== 'string' || /^citation(?:[_-]only)?$/i.test(track.trim()))) ||
      value.citation_only || value.citationOnly || value.store_check || value.storeCheck ||
      value.suppressedAt || value.commerceSuppressed || value.excludedByAdmissionId || value.suppressionReason ||
      value.commerceVerification?.required || value.currentOwnOfferStatus === 'unavailable' ||
      value.withdrawn || value.withdrawn_at || value.withdrawnAt || value.commerce_suppressed || value.suppressed_at ||
      value.suppression_reason || value.excluded_by_admission_id || value.exclude_from_recall || value.excludeFromRecall ||
      value.non_merch_terminal_hold_v1 || value.transaction_readiness_blocker_v1 || value.source_unavailable_v1 ||
      value.commerce_verification?.required || value.current_own_offer_status === 'unavailable') return false;

  // Recovery is permitted only on a complete read. Both count aliases, when
  // present, must describe exactly the listed options before any projection.
  for (const [list, count, alias] of optionGroups) {
    const options = value[list] ?? (list === 'catalog_variants' ? value.catalogVariants : null);
    for (const n of [value[count], value[alias]]) {
      if (n != null && (!Number.isSafeInteger(n) || n !== (options?.length ?? 0))) return false;
    }
  }
  // A positive projection cannot override contradictory raw stock. Match the
  // catalog option proof's quantity aliases without coercing booleans or text.
  for (const key of ['quantityAvailable', 'quantity_available', 'stockQuantity']) {
    if (Object.hasOwn(value, key) && !(Number.isSafeInteger(value[key]) && value[key] > 0)) return false;
  }
  for (const key of ['inventory_quantity', 'inventoryQuantity', 'available_quantity', 'availableQuantity',
    'stock_quantity', 'quantity']) {
    if (value[key] != null && !(Number.isFinite(value[key]) && value[key] > 0)) return false;
  }
  for (const key of ['stock_status', 'stockStatus', 'availability_status', 'availabilityStatus']) {
    if (value[key] != null && !positiveStock(value[key])) return false;
  }
  for (const key of ['currentlyNotInStock', 'currently_not_in_stock', 'is_on_backorder', 'isOnBackorder',
    'on_backorder', 'onBackorder', 'backordered', 'is_backordered', 'isBackordered',
    'variants_incomplete', 'variantsIncomplete', 'offers_incomplete', 'offersIncomplete',
    'has_more_variants', 'hasMoreVariants', 'has_more_offers', 'hasMoreOffers']) {
    if (Object.hasOwn(value, key) && value[key] !== false) return false;
  }
  return !['serving_eligible', 'buyable', 'transaction_ready', 'available', 'available_for_sale', 'in_stock',
    'inStock', 'availableForSale', 'catalog_available', 'catalogAvailable', 'variant_in_stock',
    'is_in_stock', 'isInStock', 'variantInStock', 'price_trusted', 'priceTrusted',
    'availability_trusted', 'availabilityTrusted', 'servingEligible', 'transactionReady',
    'requested_option_confirmed', 'requestedOptionConfirmed', 'variants_complete', 'variantsComplete',
    'offers_complete', 'offersComplete']
    .some(k => k in value && value[k] !== true);
}

// Follow only this record's evidence. The caller checks the page's rows or
// products separately so a sold-out sibling cannot invalidate a clean result.
function clearRead(record, statuses = ['success'], market, currency) {
  const records = [record];
  for (const value of records) {
    if (!clearRecord(value, statuses, market, currency)) return false;
    for (const key of ['offers', 'variants', 'catalog_variants', 'catalogVariants', 'sellers']) {
      if (value[key] == null) continue;
      if (!Array.isArray(value[key]) || records.length + value[key].length > 32) return false;
      records.push(...value[key]);
    }
    for (const key of evidenceKeys) {
      const child = value[key];
      if (child == null) continue;
      if (typeof child !== 'object') {
        if (key === 'availability' && positiveStock(child)) continue;
        if (moneyKeys.includes(key) && positiveAmount(child)) continue;
        return false;
      }
      if (records.length >= 32) return false;
      records.push(child);
    }
  }
  return true;
}

function eligibleRawRow(row, market, currency) {
  return typeof row?.title === 'string' && !!row.title.trim() &&
    clearRead(row, ['success', 'available', 'active', 'in_stock'], market, currency);
}

// Only the DB read itself may attest to these two technical failures. An
// authorization failure, arbitrary cancellation, pool failure or mixed error
// cannot authorize a call to a different supplier.
function recoverableReadError(error) {
  if (!(error instanceof Error) || !['42P18', 'DB_BUDGET_QUERY_TIMEOUT'].includes(error.code)) return false;
  const fields = ['name', 'stack', 'message', 'code', 'budget_ms', 'waited_ms', 'timer_lag_ms',
    'severity', 'length', 'detail', 'hint', 'position', 'internalPosition', 'internalQuery',
    'where', 'schema', 'table', 'column', 'dataType', 'constraint', 'file', 'line', 'routine'];
  return Object.getOwnPropertyNames(error).every(key => fields.includes(key) &&
    (error[key] == null || ['string', 'number'].includes(typeof error[key])));
}

module.exports = { clearRead, eligibleRawRow, recoverableReadError };
