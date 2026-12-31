'use strict';

// Local, synchronous checks only. The input cannot be sent to a second
// recognizer to decide whether we are allowed to share it with a supplier.
const { readIngredientExclusions } = require('../agentSignals/recommendIngredientExclusions');
const { prepareShopifyQuery, localCatalogQuery, localReviewedCatalogQuery } = require('./catalogSearchQuery');

function isPrivateRetailText(raw) {
  if (typeof raw !== 'string') return true;
  const prepared = prepareShopifyQuery(raw);
  return !prepared || prepared.redactions !== 0 || /@|＠/u.test(raw);
}

// Only these product attributes can cross the recommendation adapter.
// A dynamic label or object could otherwise carry arbitrary travel data
// directly into the model prompt. Keep numbers and booleans typed.
const constraintKeys = Object.freeze([
  'avoid', 'ingredients', 'include', 'exclude', 'ingredients_to_avoid', 'allergies',
  'skin_type', 'skin_tone', 'skin_concerns', 'concern', 'concerns', 'texture',
  'category', 'product_type', 'brand', 'brands', 'shade', 'finish', 'color',
  'size', 'quantity', 'format', 'scent', 'fragrance_free', 'preferences',
  'price_min', 'min_price', 'currency', 'price_currency',
]);
// Preserve the structured ceiling forms understood by recommendProducts.
const ceiling = /^(?:pricemax|maxprice|budget|budgetmax|maxbudget|pricelimit|priceceiling)(?:currency|usd|eur|gbp|jpy|cny|cad|aud|krw|hkd|sgd|twd|chf|sek|nzd)?$/iu;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

// Only the typed avoid field has a reviewed list grammar. The recommendation
// parser normalizes punctuation, so also require literal words before treating
// a comma as a list separator instead of a potential contact boundary.
// These are ordinary recommendation hints only. This does not certify
// an exclusion or add a matcher for unsupported ingredients.
const AVOID_HINT = /^(?:mineral oil|coconut oil|peanut oil|tree nuts|essential oils)$/iu;
function privateAvoid(value) {
  const list = Array.isArray(value);
  if (!list && value.length > 500) return true;
  const terms = list ? value : value.split(/[,;、，]/u);
  if (terms.length > 8) return true;
  let unknown = 0;
  for (const term of terms) {
    if (typeof term !== 'string' || isPrivateRetailText(term)) return true;
    if (AVOID_HINT.test(term.trim())) continue;
    if (/^[a-zA-Z ]+$/u.test(term) && readIngredientExclusions({ avoid: [term] })?.unsupported === false) continue;
    // Keep a single unsupported hint (e.g. alcohol). Refuse a possible
    // name, including a pair split across two unrecognized entries.
    const hint = term.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').trim();
    if (++unknown > 1 || /[,;、]/u.test(hint) ||
        (terms.length > 1 && !/^[\p{L}\p{M}]+$/u.test(hint)) ||
        /^[\p{L}\p{M}'’-]+\s+[\p{L}\p{M}'’-]+$/u.test(hint)) return true;
  }
  if (unknown && !list && isPrivateRetailText(value)) return true;
  return isPrivateRetailText(terms.join(' '));
}

function projectRetailConstraints(raw) {
  if (raw === undefined) return undefined;
  if (!plain(raw) || Object.keys(raw).length > 8) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.length > 64 || (!constraintKeys.includes(key) && !ceiling.test(key.replace(/[-_ ]/gu, '')))) return null;
    if (key === 'avoid' && (typeof value === 'string' || Array.isArray(value))) {
      if (privateAvoid(value)) return null;
      out[key] = Array.isArray(value) ? value.slice() : value;
      continue;
    }
    const items = Array.isArray(value) ? value : [value];
    if (items.length > 8 || items.some(item => typeof item === 'string' ?
      isPrivateRetailText(item) : typeof item !== 'boolean' && (!Number.isFinite(item) || Math.abs(item) >= 1000000))) return null;
    if (Array.isArray(value) && isPrivateRetailText(items.join(' '))) return null;
    out[key] = Array.isArray(value) ? items.slice() : value;
  }
  return out;
}

// Nested UCP objects are deliberately permissive. Inspect before any
// narrowing or normalization, including ignored fields. Never log a path.
const tripKey = /^(?:pickup|dropoff|airport|flight|passenger|travell?er|luggage|baggage|itinerar|transfer|pnr|booking|reservation|servicetype|journey|trip|destination|rider|departure|arrival|transport|originairport)/i;
function carriesTrip(input, depth = 0, budget = { left: 128 }) {
  if (depth > 8 || --budget.left < 0) return true;
  if (input == null || typeof input !== 'object') return false;
  if (!Array.isArray(input) && !plain(input)) return true;
  for (const key of Object.keys(input)) {
    if (key.length > 128 || tripKey.test(key.normalize('NFKC').replace(/[^a-z]/gi, '')) ||
        carriesTrip(input[key], depth + 1, budget)) return true;
  }
  return false;
}

// Search fields are also part of the shared lookup key. Give routing,
// paging and monetary inputs their own grammars, never a free-text pass.
// Empty market and currency retain the mapper's existing default behavior.
const country = value => value == null || (typeof value === 'string' && /^(?:[A-Za-z]{2})?$/.test(value.trim()));
const currency = value => value == null || (typeof value === 'string' && /^(?:[A-Za-z]{3})?$/.test(value.trim()));
const count = n => n == null || (Number.isSafeInteger(n) && n >= 0 && n < 1e6);
const amount = n => n == null || (Number.isFinite(n) && n >= 0 && n < 1e7);
const bool = b => b == null || typeof b === 'boolean';

// UCP permits unknown extension fields, including buyer-specific
// signals. Allow only these explicit search members beyond the outer
// adapter. The UCP mapper retains its typed refusals for malformed leaves.
function projectCatalog(catalog) {
  const select = (value, keys) => plain(value)
    ? Object.fromEntries(keys.filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]])) : value;
  const out = select(catalog, ['query', 'filters', 'pagination', 'context']);
  if (!plain(out)) return out;
  if (out.context !== undefined) out.context = select(out.context, ['currency', 'address_country']);
  if (out.pagination !== undefined) out.pagination = select(out.pagination, ['limit', 'cursor']);
  if (out.filters !== undefined) out.filters = select(out.filters, ['available', 'categories', 'price']);
  if (out.filters?.price !== undefined) out.filters.price = select(out.filters.price, ['min', 'max']);
  if (Array.isArray(out.filters?.categories)) out.filters.categories = out.filters.categories.slice();
  return out;
}

function privateCatalog(catalog) {
  if (!plain(catalog)) return true;
  const { context, filters, pagination } = catalog;
  for (const obj of [context, filters, filters?.price, pagination]) {
    if (obj !== undefined && !plain(obj)) return true;
  }
  if (!country(context?.address_country) || !currency(context?.currency) ||
      !amount(filters?.price?.min) || !amount(filters?.price?.max) || !bool(filters?.available) ||
      !count(pagination?.limit) || (pagination?.cursor != null && typeof pagination.cursor !== 'string')) return true;
  const categories = filters?.categories;
  return (categories != null && (!Array.isArray(categories) || categories.some(isPrivateRetailText))) ||
    (catalog.query != null && isPrivateRetailText(catalog.query));
}

function privateRetailArgs(tool, args) {
  if (!['search_catalog', 'search_products', 'recommend_products'].includes(tool) || args == null) return false;
  if (!plain(args) || carriesTrip(args) || args.filters !== undefined || args.context !== undefined) return true;
  if (!country(args.market) || !currency(args.currency) || !amount(args.price_min) || !amount(args.price_max) ||
      !count(args.page) || !count(args.page_size) || !count(args.limit) || !bool(args.in_stock_only)) return true;
  if (args.merchant_id != null && (typeof args.merchant_id !== 'string' ||
      !/^[a-z0-9_.:-]{0,128}$/i.test(args.merchant_id) || isPrivateRetailText(args.merchant_id))) return true;
  if (args.language != null && (typeof args.language !== 'string' || !/^[a-z]{2}$/i.test(args.language))) return true;
  if (args.store_domain != null && args.store_domain !== '' && (typeof args.store_domain !== 'string' ||
      !/^[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}$/i.test(args.store_domain))) return true;
  if (tool === 'recommend_products') {
    return (args.need != null && isPrivateRetailText(args.need)) || projectRetailConstraints(args.constraints) === null;
  }
  if (args.catalog !== undefined && privateCatalog(args.catalog)) return true;
  const words = [args.query, args.brand, args.category, args.catalog?.query, ...(args.catalog?.filters?.categories ?? [])]
    .filter(x => x != null && x !== '');
  return words.some(isPrivateRetailText) || (words.length > 1 && isPrivateRetailText(words.join(' ')));
}

// A title-cased pair can also be a product name. Even when the
// identity screen has no positive indication, keep this HTTP response
// private. Confirmed and suspected identities are rejected before reads.
function ambiguousRetailTitle(tool, args) {
  if (!['search_catalog', 'search_products', 'recommend_products'].includes(tool) || !plain(args)) return false;
  const values = [args.query, args.brand, args.category, args.need, args.catalog?.query,
    ...(Array.isArray(args.catalog?.filters?.categories) ? args.catalog.filters.categories : []), ...(tool === 'recommend_products' ? Object.values(args.constraints ?? {}).flat() : [])];
  return values.some(v => typeof v === 'string' &&
    /(?:^|\s)\p{Lu}\p{Ll}+[ ]+\p{Lu}\p{Ll}+(?=\s|$)/u.test(v.normalize('NFKC')));
}

function privateRetailResponse(tool, args) {
  return privateRetailArgs(tool, args) || ambiguousRetailTitle(tool, args);
}

// An authenticated native name-primary surface can opt into the local
// model lookup. No generic, shared-cache, public or supplier path can.
const LOCAL_MODEL_SEARCH = Symbol('local model lookup');
module.exports = { LOCAL_MODEL_SEARCH, localCatalogQuery, localReviewedCatalogQuery, ambiguousRetailTitle, privateRetailResponse, isPrivateRetailText, privateRetailArgs, projectCatalog, projectRetailConstraints };
