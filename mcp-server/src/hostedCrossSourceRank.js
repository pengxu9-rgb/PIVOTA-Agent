// This is a comparison of the two final, visible lists. It cannot select an
// option, suppress a result, mint a price, change a page or initiate a read.
import discovery from "../../src/services/catalogDiscovery.js";
import live from "../../src/services/ucpLiveOfferRead.js";
import { provenId, readableOptions } from "./catalogOptionProof.js";

// Keep order, multiplicity, decimal points and model suffixes. A prefix,
// a set of overlapping words or a translation guessed here cannot win.
function name(value) {
  if (typeof value !== "string" || value.length > 200 || /\p{C}/u.test(value)) return "";
  const text = value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ").replace(/\p{Pd}/gu, "-");
  if (!text || text.length > 200 || !/^[\p{L}\p{M}\p{N} .-]+$/u.test(text) ||
      /(?<!\d)\.|\.(?!\d)|(?:^| )-|-(?: |$)/u.test(text)) return "";
  return text.replace(/([a-z])-(?=\d)/g, "$1").replace(/(\d) (?=(?:mm|cm|m|ml|l|g|kg|oz)\b)/g, "$1");
}

function held(row) {
  if (!row || live.searchCardHeld(row)) return true;
  // Explicit negatives on any visible projection override a positive
  // snapshot elsewhere. Never turn an unfamiliar stock status into a lead.
  for (const state of [row, row.inventory, row.availability, row.commerce_facts_v1?.availability,
    row.commerceFactsV1?.availability]) {
    if (state == null) continue;
    if ([state.in_stock, state.inStock, state.available, state.available_for_sale, state.catalog_available,
      state.live_read?.variant_in_stock].some(value => value != null && value !== true)) return true;
    if ([state.inventory_quantity, state.inventoryQuantity, state.available_quantity, state.availableQuantity,
      state.stock_quantity, state === row.inventory ? state.quantity : null]
      .some(n => n != null && !(Number.isFinite(n) && n > 0))) return true;
    if ([state.stock_status, state.availability_status, state.availabilityStatus, state.status,
      typeof state !== "object" ? state : null, state === row.inventory ? state.availability : null]
      .some(s => s != null && (typeof s !== "string" || !/^(?:in[_ -]?stock|available|active)$/i.test(s)))) return true;
  }
  return false;
}

// A variant label may disprove a complete title. It never supplies missing
// product words. "Default Title" is Shopify's placeholder for no option.
function agrees(query, label) {
  if (label == null || label === "") return true;
  const text = name(label);
  return !!text && (text === "default title" || (" " + query + " ").includes(" " + text + " "));
}

// The public label may hide conflicting structured values. Record one
// boolean while both are visible, never the raw options or query. Only
// intact observations qualify. The symbol survives the store-check copy
// but cannot be supplied or recovered over JSON.
const observed = Symbol("hosted rank evidence");
export function observeRankOptions(row, visible, query, product) {
  const text = name(query);
  const options = row.catalog_variants;
  if (!text || !Array.isArray(options) || !Array.isArray(visible) || !options.length ||
      options.length !== visible.length || options.length > 20 ||
      !name(product?.title) || name(product.title) !== name(row.title)) return row;
  const matched = provenId(row);
  if (!matched && (options.length !== 1 || readableOptions(row).length !== 1)) return row;
  const index = matched ? options.findIndex(v => v.shopify_variant_id === row.matched_shopify_variant_id) : 0;
  const raw = visible[index], shown = options[index];
  if (!raw || !shown || (raw.source_id ?? raw.id) !== shown.shopify_variant_id || raw.url !== shown.product_url ||
      !agrees(text, raw.title) || held(raw)) return row;
  for (const fields of [raw.options, raw.selected_options, raw.variant_attributes?.selected_options]) {
    if (fields == null) continue;
    if (!Array.isArray(fields) || fields.length > 8 || fields.some(o => !name(o?.label ?? o?.value) ||
        !agrees(text, o.label) || !agrees(text, o.value))) return row;
  }
  row[observed] = true;
  return row;
}

function compatible(query, row) {
  if (row.variant_attributes || row.listed_options || !agrees(query, row.variant_title) || !agrees(query, row.model)) return false;
  if ([row.options, row.selected_options].some(fields => fields != null && (!Array.isArray(fields) || fields.length))) return false;
  return [row.visible_option_labels, row.attributes?.pivota?.visible_option_labels].every(labels =>
    labels == null || (Array.isArray(labels) && labels.length <= 8 && labels.every(label => agrees(query, label))));
}

function primaryScore(query, row) {
  if (!discovery.eligibleCatalogRow(row) || row.variants_incomplete || !compatible(query, row) ||
      row.catalog_variants || row.store_check) return 0;
  const variants = row.variants ?? [], offers = row.offers ?? [];
  if (!Array.isArray(variants) || !Array.isArray(offers) || variants.length > 1 || offers.length > 1 ||
      [row.variant_count, row.variants_count].some(n => n != null && n !== variants.length) ||
      (row.offers_count != null && row.offers_count !== offers.length)) return 0;
  for (const child of [...variants, ...offers]) {
    if (held(child) || !compatible(query, child) || !agrees(query, child.title) || !agrees(query, child.name)) return 0;
  }
  // No joins to offers or variants for price and inventory.
  return row.in_stock === true && row.currency === "USD" &&
    Number.isFinite(row.price) && row.price > 0 && !row.price_is_informational ? 2 : 1;
}

function shopifyScore(query, base, row) {
  const variants = row.catalog_variants;
  if (!row[observed] || row.source !== "shopify_global_catalog" || !Array.isArray(variants) || !variants.length ||
      variants.length > 20 || row.variant_coverage === "unknown" || row.observed_shopify_variant_id) return 0;
  const bound = provenId(row);
  let option;
  if (bound) {
    option = variants.find(v => v.shopify_variant_id === row.matched_shopify_variant_id);
    if (base !== query && base + " " + name(option.title) !== query) return 0;
  } else {
    // A lone observed option isn't a buyer selection. Only compare its
    // parent by the complete title, after checking that this listing is
    // still the one from the adapter's intact observation.
    const seen = readableOptions(row);
    if (row.matched_shopify_variant_id || variants.length !== 1 || seen.length !== 1 || base !== query) return 0;
    option = variants[0];
    if (!seen[0].number || seen[0].tracked !== option.shopify_variant_id || seen[0].url !== option.product_url) return 0;
  }
  if (held(option) || !agrees(query, option.title)) return 0;
  const check = option.store_check;
  if (check != null) {
    return check.in_stock === true && check.currency === "USD" && Number.isSafeInteger(check.amount_minor) &&
      check.amount_minor > 0 && Date.parse(check.checked_at) >= Date.parse(row.observed_at) ? 3 : 0;
  }
  const price = option.catalog_list_price;
  return option.catalog_available === true && price?.currency === "USD" &&
    Number.isSafeInteger(price.amount_minor) && price.amount_minor > 0 ? 2 : 1;
}

function best(query, rows, shopify) {
  let score = 0, position = 0;
  for (const [index, row] of rows.entries()) {
    if (held(row) || row.requested_option_confirmed === false) continue;
    const title = name(row.title);
    if (!title) continue;
    const brand = name(row.brand);
    const base = brand && query.startsWith(brand + " " + title) ? brand + " " + title : title;
    if (base !== query && !(shopify && query.startsWith(base + " "))) continue;
    const level = shopify ? shopifyScore(query, base, row) : primaryScore(query, row);
    if (level > score) { score = level; position = index + 1; }
  }
  return { score, position };
}

export function crossSourceNote(query, products, shopify) {
  if (!Array.isArray(products) || !Array.isArray(shopify) || products.length > 50 || shopify.length > 10) return "";
  const text = name(query);
  if (!text || !discovery.productSearchText(query) || !discovery.productSearchText(text) ||
      (!text.includes(" ") && !/[\p{sc=Han}\p{sc=Hangul}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(text))) return "";
  const a = best(text, products, false), b = best(text, shopify, true);
  if (!a.score && !b.score) return "";
  const candidates = [];
  if (a.score >= b.score) candidates.push("products row " + a.position);
  if (b.score >= a.score) candidates.push("shopify_catalog_results row " + b.position);
  return "Inspect " + candidates.join(" and ") + " first (counting from 1). "
    + "Check against the original request. No option is selected. Verify price and stock.";
}
