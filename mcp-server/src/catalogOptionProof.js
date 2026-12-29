import evidence from "../../src/services/catalogOptionEvidence.js";
// A projection guard, independent of retrieval rank. Only a literal option
// request can supply a lead. More complicated requests remain a choice list.
// Symbols stay on internal rows and cannot be asserted by JSON input.
export const optionProof = Symbol("catalog option evidence");
export const incompleteCatalog = Symbol("incomplete provider response");
// The options shown from one intact response, for reading all of them at the store. It names none as the buyer's.
// `sole`: the product is confirmed to come one way only, so there is none to choose.
export const optionReads = Symbol("catalog options to read");

// Serve-log diagnostics only. The response array owns no extra properties, and
// a provider cannot supply counters through JSON. Causes can overlap. Count
// affected product rows, except dropped_variants counts the actual lost rows.
const incompleteCounts = new WeakMap();
const noCauses = Object.freeze({
  dropped_products: 0, invalid_product_ids: 0, duplicate_product_ids: 0, missing_variants: 0,
  variant_limit: 0, variant_validation: 0, dropped_variants: 0, variant_pagination: 0,
  variant_count_mismatch: 0, partial_evidence: 0,
});
const MAX_CAUSE_COUNT = 5000; // 50 requested products × 100 siblings, even for oversized responses.

export function countIncompleteCatalog(products, cause, amount = 1) {
  if (typeof cause !== "string" || !Object.hasOwn(noCauses, cause) || !Number.isSafeInteger(amount) || amount <= 0) return;
  let counts = incompleteCounts.get(products);
  if (!counts) {
    counts = { ...noCauses };
    incompleteCounts.set(products, counts);
  }
  counts[cause] = Math.min(MAX_CAUSE_COUNT, counts[cause] + amount);
}

export function incompleteCatalogCounts(products) {
  return { ...(incompleteCounts.get(products) || noCauses) };
}

const variant = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,19})$/;

export function optionNumber(v) {
  return typeof v?.id === "string" ? variant.exec(v.id)?.[1] ?? null : null;
}

// Checked again after the broker copies a row. Wire data cannot create
// this proof, and changing the page or the tracked option invalidates it.
export function provenId(item) {
  const proof = item?.[optionProof];
  if (!proof || proof.url !== item.product_url || proof.tracked !== item.matched_shopify_variant_id ||
      proof.host !== item.merchant_domain || !Array.isArray(item.catalog_variants)) return null;
  const rows = item.catalog_variants.filter(v => v?.shopify_variant_id === proof.tracked);
  return rows.length === 1 && rows[0].product_url === proof.url ? proof.number : null;
}

// The options observed in the response. A row with a proven option is read for that option or not at all.
export function readableOptions(item) {
  const reads = item?.[optionReads];
  return reads && !item[optionProof] ? reads.options : [];
}

// A supplier may return the same parent URL on every sibling. A deep link
// is usable only on its own option. Never truncate a query to create a URL.
export function commonParent(urls) {
  const page = urls[0];
  return page && !/[?#]/.test(page) && urls.every(url => url === page) ? page : null;
}

// Ranking is advisory only. Check facts that the public catalog projection
// omits before they disappear. Keep no raw response, buyer text or extra
// wire fields. One sold-out sibling must not veto a different proven choice.
export function stockConflict(row, { liveRead = false } = {}) {
  // Only the root status of a verified live read describes the lookup.
  // Every nested status still describes inventory.
  if (liveRead && (!row || typeof row !== "object" || !Object.hasOwn(row, "status") ||
      row.status !== "verified")) return true;
  // Explicit negatives on any visible projection override a positive
  // snapshot elsewhere. Never turn an unfamiliar stock status into a lead.
  // Follow only this item's stock records. A fixed total bounds cycles and
  // oversized graphs, and an unread tail cannot supply ranking evidence.
  const records = [row];
  for (const state of records) {
    if (state == null) continue;
    if (Array.isArray(state) || (liveRead && state.live_read != null) ||
        [state.transaction_ready, state.in_stock, state.inStock, state.available, state.available_for_sale,
          state.catalog_available, state.live_read?.variant_in_stock].some(value => value != null && value !== true)) return true;
    if ((Object.hasOwn(state, "availableForSale") && state.availableForSale !== true) ||
        (Object.hasOwn(state, "currentlyNotInStock") && state.currentlyNotInStock !== false) ||
        (Object.hasOwn(state, "currently_not_in_stock") && state.currently_not_in_stock !== false)) return true;
    for (const key of ["quantityAvailable", "quantity_available", "stockQuantity"]) {
      if (Object.hasOwn(state, key) && !(Number.isSafeInteger(state[key]) && state[key] > 0)) return true;
    }
    if ([state.inventory_quantity, state.inventoryQuantity, state.available_quantity, state.availableQuantity,
      state.stock_quantity, state.quantity]
      .some(n => n != null && !(Number.isFinite(n) && n > 0))) return true;
    if ([state.stock_status, state.stockStatus, state.availability_status, state.availabilityStatus,
      liveRead && state === row ? null : state.status,
      typeof state !== "object" ? state : null, state === row.inventory ? state.availability : null]
      .some(s => s != null && (typeof s !== "string" || !/^(?:in[_ -]?stock|available|active)$/i.test(s)))) return true;
    for (const key of ["inventory", "availability", "commerce_facts_v1", "commerceFactsV1"]) {
      if (state[key] == null) continue;
      if (records.length >= 32) return true;
      records.push(state[key]);
    }
  }
  return false;
}

const validText = s => typeof s === "string" && s.length <= 200 && s.trim() !== "";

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
  return holdKeys.some(key => value[key]) ||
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

// A projected title cannot clear a supplier hold. Check only facts bound to
// this offer before normalization drops them. Never borrow a sibling's facts.
// This veto changes recommendation evidence only, never option or payment proof.
export function rankingHold(row, market, currency, groups = [], { allowVerifiedRead = false } = {}) {
  if (!row || typeof row !== "object" || Array.isArray(row) || stockConflict(row)) return true;
  const records = [row];
  for (const value of records) {
    for (const key of ["offers", "variants", "catalog_variants", "catalogVariants", "sellers"]) {
      if (value[key] == null || (value === row && groups.includes(key))) continue;
      if (!Array.isArray(value[key]) || value[key].length) return true;
    }
    if (contraryEvidence(value, market, currency) || value.liveRead != null ||
        (value.live_read != null && (!allowVerifiedRead || value !== row))) return true;
    for (const key of evidenceKeys) {
      const child = value[key];
      if (child == null) continue;
      if (typeof child !== "object") {
        if (moneyKeys.includes(key) && positiveAmount(child)) continue;
        if (key === "availability" && /^(?:in[_ -]?stock|available|active)$/i.test(child)) continue;
        if ((key === "seller" || key === "variant") && validText(child) && !/^(?:\{|\[)/.test(child.trim())) continue;
        return true;
      }
      // Only the title comparator accepts an already verified, positive primary read.
      const liveRead = allowVerifiedRead && value === row && key === "live_read";
      if (records.length >= 32 || stockConflict(child, { liveRead })) return true;
      records.push(child);
    }
  }
  return false;
}

function lostEvidence(row, market, currency, groups) {
  return rankingHold(row, market, currency, groups) || row.catalog_track != null || row.catalogTrack != null ||
    row.selected_options != null || row.variant_attributes != null || row.listed_options != null ||
    row.model != null || row.store_check != null || row.visible_option_labels != null ||
    row.attributes?.pivota?.visible_option_labels != null ||
    [row.color, row.colour, row.size, row.material, row.shade, row.variant_title].some(v => v != null);
}

// Require both directions of coverage. Every declared value must occur
// in the response and every returned option must belong to its axis.
const axisKey = name => name.normalize("NFKC").trim().toLowerCase();

// Unknown sibling counts can only inform discovery. Still check every
// advertised axis and every visible value, but allow unobserved siblings.
function intactAxes(raw, visibleOnly = false) {
  const axes = raw.options === undefined ? [] : raw.options;
  if (!Array.isArray(axes) || axes.length > 8 || raw.variants.length > 20) return false;
  const declared = new Map();
  for (const axis of axes) {
    if (!validText(axis?.name) || declared.has(axisKey(axis.name)) || !Array.isArray(axis.values) ||
        !axis.values.length || axis.values.length > (visibleOnly ? 250 : raw.variants.length)) return false;
    const labels = new Set();
    for (const field of axis.values) {
      const label = typeof field === "string" ? field : field?.label;
      if (!validText(label) || labels.has(label) || (field.value != null && field.value !== label)) return false;
      labels.add(label);
    }
    declared.set(axisKey(axis.name), labels);
  }
  const seen = new Map();
  for (const variant of raw.variants) {
    const options = variant.options === undefined ? [] : variant.options;
    if (!Array.isArray(options) || options.length > 8 || (axes.length && options.length !== axes.length)) return false;
    const names = new Set();
    for (const o of options) {
      if (!validText(o?.name) || !validText(o.label) || (o.value != null && o.value !== o.label)) return false;
      const key = axisKey(o.name);
      if (names.has(key) || (axes.length && !declared.get(key)?.has(o.label))) return false;
      names.add(key);
      if (!seen.has(key)) seen.set(key, new Set());
      seen.get(key).add(o.label);
    }
  }
  return visibleOnly || axes.every(o => seen.get(axisKey(o.name))?.size === o.values.length);
}

// Descriptive sorting can compare a visible option when the supplier
// omitted sibling totals. It cannot establish uniqueness or an exact match.
export function discoveryEvidence(product, variant) {
  return observations.get(product)?.descriptive?.includes(variant) === true;
}

export function rankEvidenceIntact(product, variant) {
  return observations.get(product)?.rankable?.includes(variant) === true;
}

// Only adapters that received a single response can attest its boundaries.
// Never infer completeness from the number of surviving matches. Nothing
// here is serialized or retained after the normalized product is released.
const observations = new WeakMap();

export function observeProduct(product, raw, { source, market, currency, firstPageEnded = false }) {
  const status = evidence.coverage(raw, { firstPageEnded });
  const intact = raw.id === product.id && raw.variants.length === product.variants.length &&
    raw.variants.every((v, i) => v?.id && v.id === (product.variants[i].source_id ?? product.variants[i].id));
  const state = intact ? status : "partial";
  if (state === "partial") return state;
  const descriptive = source === "shopify_global_catalog" &&
    !lostEvidence(raw, market, currency, ["variants"]) && intactAxes(raw, state === "unknown") ? product.variants.filter((option, i) => {
      const v = raw.variants[i];
      return !lostEvidence(v, market, currency) && v.title === option.title &&
        (v.options?.length ?? 0) === (option.options?.length ?? 0) &&
        (v.options ?? []).every((o, j) => o.name === option.options[j]?.name && o.label === option.options[j]?.label);
    }) : null;
  const rankable = state === "complete" ? descriptive : null;
  observations.set(product, { source, market, currency, state, descriptive, rankable, data: JSON.stringify(product),
    siblings: product.variants.slice() });
  return state;
}

export function observedCoverage(product, source, market, currency) {
  const observation = observations.get(product);
  if (!observation) return evidence.coverage(product) === "partial" ? "partial" : "unknown";
  if (source !== observation.source || currency !== observation.currency || market !== observation.market ||
      observation.siblings.length !== product.variants.length ||
      observation.siblings.some((v, i) => v !== product.variants[i]) ||
      JSON.stringify(product) !== observation.data) return "partial";
  return observation.state;
}

// A direct, intact observation can carry a best listing even if the
// provider omits sibling totals. It cannot grant live price authority.
export function observedListing(product) {
  return observations.has(product);
}

export function soleListing(query, product, variants) {
  // Unattested raw survivors cannot stand in for an observed option.
  if (!observations.has(product) && evidence.assess(query, { ...product, variants })?.status === "supported") return false;
  return !evidence.listingConflict(query, product, variants[0]);
}

// Identity is provider-specific. The shared comparison never mints IDs.
export function requestedOption(query, title, brand, variants, options) {
  const ids = new Set();
  for (const v of variants) {
    const id = optionNumber(v);
    if (!id || ids.has(id)) return null;
    ids.add(id);
  }
  const result = evidence.assess(query, { title, brand, variants, options });
  return result?.choice ?? null;
}

// Complete siblings alone do not confirm a choice. See confirmable().
export function confirmsOption(coverage, product) {
  return coverage === "complete" && evidence.confirmable(product);
}

// The buyer named something this sole listing does not itself confirm.
export function unconfirmedRequest(query, product, variant) {
  return evidence.hasOptionRequest(query, product) && !evidence.listingAgrees(query, product, variant);
}
