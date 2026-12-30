'use strict';

// Shared by the hosted comparator and direct recovery. Test one record at a
// time. Callers own the bounded traversal of the records attached to a card.
// Raw partner JSON and normalized cards use both spellings. Check each
// independently so a positive alias cannot hide a negative one. Compile a
// fixed field list once, without enumerating or copying supplier records.
function spellings(...fields) {
  return [...new Set(fields.flatMap(key => [key, key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())]))];
}

// Follow searchProductPrice.js even past the first usable price.
const moneyKeys = spellings("price", "pricing", "current", "sale", "min", "offer_price", "catalog_list_price");
const amountKeys = spellings("amount", "value", "price_amount", "current_price", "sale_price", "min_price", "amount_minor");
const currencyKeys = spellings("currency", "price_currency", "currency_code", "serving_currency");
const marketKeys = spellings("market", "market_country", "buyer_market", "serving_market");
const evidenceKeys = [...moneyKeys, ...spellings("inventory", "availability", "commerce_facts_v1", "seller", "offer",
  "variant", "commerce_verification", "live_read", "seed_data", "external_seed", "snapshot", "product_payload",
  "suppression_flags", "external_seed_suppression_flags", "metadata", "derived", "recall", "route_health")];
const trackKeys = spellings("catalog_track", "offer_catalog_track");
const holdKeys = spellings("withdrawn", "withdrawn_at", "is_withdrawn", "suppressed", "suppressed_at",
  "suppression_reason", "commerce_suppressed", "excluded_by_admission_id", "exclude_from_recall", "citation_only",
  "non_merch_terminal_hold_v1", "transaction_readiness_blocker_v1", "source_unavailable_v1", "variants_incomplete",
  "offers_incomplete", "store_check", "error", "error_code", "is_error", "partial", "incomplete", "degraded",
  "rows_withheld", "safety");
const positiveFlags = spellings("is_in_stock", "in_stock", "variant_in_stock", "catalog_available", "available",
  "available_for_sale", "price_trusted", "availability_trusted", "serving_eligible", "buyable", "transaction_ready",
  "requested_option_confirmed");
const negativeFlags = spellings("currently_not_in_stock", "is_on_backorder", "on_backorder", "backordered",
  "is_backordered", "is_on_back_order", "on_back_order", "back_ordered", "is_back_ordered");

function positiveAmount(value) {
  return (typeof value === "string" || typeof value === "number") &&
    Number.isFinite(Number(value)) && Number(value) > 0;
}

function contraryEvidence(value, market, currency) {
  return incompleteCatalogOffers(value) || holdKeys.some(key => value[key]) ||
    positiveFlags.some(key => Object.hasOwn(value, key) && value[key] !== true) ||
    negativeFlags.some(key => Object.hasOwn(value, key) && value[key] !== false) ||
    trackKeys.some(key => value[key] != null &&
      (typeof value[key] !== "string" || /^citation(?:[ _-]?only)?$/i.test(value[key].trim()))) ||
    (market && marketKeys.some(key => value[key] != null && value[key] !== market)) ||
    (currency && currencyKeys.some(key => value[key] != null && value[key] !== currency)) ||
    amountKeys.some(key => value[key] != null && !positiveAmount(value[key])) ||
    value.commerce_verification?.required || value.commerceVerification?.required ||
    [value.current_own_offer_status, value.currentOwnOfferStatus].some(s => s != null &&
      (typeof s !== "string" || !/^(?:available|in[_ -]?stock|active)$/i.test(s))) ||
    value.success === false || value.ok === false ||
    (value.errors != null && (!Array.isArray(value.errors) || value.errors.length));
}

const groups = ['offer', 'variant', 'catalog_variant'].map(singular => {
  const plural = singular + 's';
  return {
    arrays: spellings(plural),
    counts: spellings(singular + '_count', plural + '_count'),
    complete: spellings(plural + '_complete', singular + '_complete'),
    partial: spellings('has_more_' + plural, plural + '_incomplete', singular + '_incomplete',
      plural + '_truncated', plural + '_partial'),
    pages: spellings(plural + '_page_info'),
  };
});

function partialPage(page) {
  if (!page || typeof page !== 'object' || Array.isArray(page)) return true;
  return ['has_next_page', 'hasNextPage', 'has_previous_page', 'hasPreviousPage']
    .some(k => Object.hasOwn(page, k) && page[k] !== false) ||
    ['next_cursor', 'nextCursor', 'previous_cursor', 'previousCursor'].some(k => page[k] != null);
}

// A missing total is not evidence of uniqueness. A declared total, including
// every alias present, must account for exactly the options the agent sees.
function incompleteCatalogOffers(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return true;
  for (const { arrays, counts, complete, partial, pages } of groups) {
    if (complete.some(k => Object.hasOwn(row, k) && row[k] !== true) ||
        partial.some(k => Object.hasOwn(row, k) && row[k] !== false) ||
        pages.some(k => row[k] !== undefined && partialPage(row[k]))) return true;
    let listed;
    for (const key of arrays) {
      const options = row[key];
      if (options === undefined) continue;
      // Two separate arrays can disagree about identity even at equal length.
      if (listed && listed !== options) return true;
      if (!Array.isArray(options) || options.length > 100) return true;
      for (const item of options) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      }
      listed = options;
    }
    if (counts.some(k => row[k] !== undefined && row[k] !== (listed?.length ?? 0))) return true;
  }
  return false;
}

module.exports = { incompleteCatalogOffers, contraryEvidence, evidenceKeys, moneyKeys, positiveAmount };
