import evidence from "../../src/services/catalogOptionEvidence.js";
// A projection guard, independent of retrieval rank. Only a literal option
// request can supply a lead. More complicated requests remain a choice list.
// Symbols stay on internal rows and cannot be asserted by JSON input.
export const optionProof = Symbol("catalog option evidence");
export const incompleteCatalog = Symbol("incomplete provider response");
// The options shown from one intact response, for reading all of them at the store. It names none as the buyer's.
// `sole`: the product is confirmed to come one way only, so there is none to choose.
export const optionReads = Symbol("catalog options to read");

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

// Only adapters that received a single response can attest its boundaries.
// Never infer completeness from the number of surviving matches. Nothing
// here is serialized or retained after the normalized product is released.
const observations = new WeakMap();

// Supplier normalization intentionally projects only a few safe fields.
// A dropped constraint or a conflicting stock signal must not silently
// turn into ranking evidence. Keep only booleans, never raw payloads.
function conflictingState(raw) {
  if (!raw || typeof raw !== "object") return true;
  for (const state of [raw, raw.availability, raw.inventory, raw.commerce_facts_v1?.availability,
    raw.commerceFactsV1?.availability]) {
    if (state == null) continue;
    if (typeof state !== "object" || Array.isArray(state) ||
        [state.available, state.available_for_sale, state.in_stock, state.inStock, state.catalog_available,
          state.transaction_ready, state.live_read?.variant_in_stock].some(b => b != null && b !== true) ||
        [state.available_quantity, state.availableQuantity, state.inventory_quantity, state.inventoryQuantity,
          state.stock_quantity, state.quantity].some(n => n != null && !(Number.isFinite(n) && n > 0)) ||
        [state.status, state.stock_status, state.availability_status, state.availabilityStatus,
          state === raw.inventory ? state.availability : null]
          .some(s => s != null && (typeof s !== "string" || !/^(?:in[_ -]?stock|available|active)$/i.test(s)))) return true;
  }
  return [raw.variant_attributes, raw.selected_options, raw.visible_option_labels, raw.attributes?.pivota?.visible_option_labels,
    raw.model, raw.variant_title, raw.store_check].some(value => value != null && (!Array.isArray(value) || value.length));
}

const label = value => typeof value === "string" && value.length <= 200
  ? value.normalize("NFKC").trim().toLowerCase() : "";
function conflictingValues(raw, normalized) {
  if (raw.options == null) return false;
  if (!Array.isArray(raw.options) || raw.options.length > 8 || raw.options.length !== normalized.options?.length) return true;
  const names = new Set();
  return raw.options.some((o, i) => {
    const key = label(o?.name), value = label(o?.label);
    if (!key || !value || names.has(key) || key !== label(normalized.options[i]?.name) ||
        value !== label(normalized.options[i]?.label) || (o.value != null && value !== label(o.value))) return true;
    names.add(key);
    return false;
  });
}

// Every declared value must appear on a returned sibling and vice versa.
// A default title cannot discharge a missing color or size axis.
function conflictingAxes(product) {
  if (product.options == null) return false;
  if (!Array.isArray(product.options) || product.options.length > 8 || product.variants.length > 100) return true;
  const names = new Set();
  for (const axis of product.options) {
    const key = label(axis?.name);
    if (!key || names.has(key) || !Array.isArray(axis.values) || !axis.values.length || axis.values.length > 250) return true;
    names.add(key);
    const declared = new Set();
    for (const v of axis.values) {
      const value = label(v?.label ?? v);
      if (!value || (v?.value != null && label(v.value) !== value)) return true;
      declared.add(value);
    }
    const seen = new Set();
    for (const v of product.variants) {
      if (!Array.isArray(v?.options) || v.options.length > 8) return true;
      const value = label(v.options.find(o => label(o?.name) === key)?.label);
      if (!declared.has(value)) return true;
      seen.add(value);
    }
    if (seen.size !== declared.size) return true;
  }
  return false;
}

export function observeProduct(product, raw, { source, market, currency, firstPageEnded = false }) {
  const status = evidence.coverage(raw, { firstPageEnded });
  const intact = raw.id === product.id && raw.variants.length === product.variants.length &&
    raw.variants.every((v, i) => v?.id && v.id === (product.variants[i].source_id ?? product.variants[i].id));
  const state = intact ? status : "partial";
  if (state === "partial") return state;
  const conflict = conflictingState(raw) || conflictingAxes(raw);
  const variants = raw.variants.map((v, i) => conflictingState(v) || conflictingValues(v, product.variants[i]));
  observations.set(product, { source, market, currency, state, data: JSON.stringify(product),
    siblings: product.variants.slice(), conflict, variants });
  return state;
}

export function rankingAllowed(product, variant) {
  const record = observations.get(product);
  return !!record && !record.conflict && record.variants[record.siblings.indexOf(variant)] === false;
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
