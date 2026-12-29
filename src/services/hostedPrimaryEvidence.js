'use strict';

// Compare names on already admitted rows only. A title can influence the
// display order, never admission, a search decision, a variant or checkout.
const { MAX_QUERY_LENGTH, prepareShopifyQuery, hasSensitiveCatalogText } = require('./catalogSearchQuery');
const { NEGATION_BEFORE_NAME_LATIN, NEGATION_BEFORE_ANY_WORD_LATIN } = require('./negationWords');
const { searchCardHeld } = require('./ucpLiveOfferRead');
const { isClosestOnly } = require('./searchClosestName');
const { productSearchText } = require('./catalogDiscovery');
const { packOf } = require('./beautyFewerLimits');

const negated = new RegExp('(?:^| )(?:' +
  [...NEGATION_BEFORE_NAME_LATIN, ...NEGATION_BEFORE_ANY_WORD_LATIN].join('|') + ')(?= |$)');

function ambiguous(text) {
  const words = text.replaceAll('-', ' ');
  // A choice, comparison or exclusion isn't one product's name. These
  // vetoes never generate queries or supply positive relevance.
  return negated.test(words) || /\b(?:or|and|nor|either|vs|versus|compare|instead|excluding)\b/u.test(words) ||
    /或|[还還]是|以外|除|不要|不含|比較|对比|または|もしくは|ではない|じゃない|아니면|아닌|빼고|제외|말고|또는|비교/u.test(words);
}

// Do not erase accents, move digits between terms, or treat an invisible
// separator as permission to join two fragments into a name.
function fold(value, limit = 512) {
  if (typeof value !== 'string' || value.length > limit ||
      /[\p{C}\p{Default_Ignorable_Code_Point}]/u.test(value)) return '';
  return value.normalize('NFC').trim().toLowerCase().replace(/\p{Zs}+/gu, ' ')
    .replace(/[\u2010\u2011]/g, '-');
}

// Only rotate a whole, explicitly separated label. "A B, C" can support
// "C A B". Never sort words, join fields or borrow a fragment of a variant.
function labelled(title, query) {
  if (/\p{N}/u.test(query)) return false;
  const parts = /^(.+) \(([^()]+)\)$/u.exec(title) || /^(.+?) ?（([^（）]+)）$/u.exec(title) ||
    /^(.+?)(?:[,，、] ?| [-–—] )(.+)$/u.exec(title);
  if (!parts) return false;
  return parts[2] + ' ' + parts[1] === query || parts[1] + ' ' + parts[2] === query;
}

// Null means no assessment. Zero means no complete literal title evidence,
// which is not a rejection (the listing could be in a different language).
// One means full phrase, two means the title itself repeats the request.
function preparePrimaryTitleSupport(query) {
  const text = fold(query, MAX_QUERY_LENGTH);
  if (!text || !/^[\p{L}\p{M}\p{Nd}]+(?:[ -][\p{L}\p{M}\p{Nd}]+)*$/u.test(text) ||
      (!text.includes(' ') && !/[\p{sc=Han}\p{sc=Hangul}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(text)) ||
      !/\p{L}.*\p{L}/u.test(text) || ambiguous(text)) return null;
  const prepared = prepareShopifyQuery(query);
  if (!prepared || prepared.redactions || hasSensitiveCatalogText(prepared.text)) return null;
  return row => {
    const title = fold(row?.title);
    if (!title || Array.isArray(row) || searchCardHeld(row) || row.suppressed_at || row.suppression_reason ||
        row.serving_eligible === false || row.in_stock === false || row.available === false ||
        row.available_for_sale === false || row.availability?.available === false ||
        row.requested_option_confirmed === false || row.variants_incomplete || row.offers_incomplete) return null;
    if (title === text) return 2;
    const brand = fold(row.brand, 100);
    const rest = brand && title.startsWith(brand + ' ') ? title.slice(brand.length + 1) : title;
    if (rest !== title && ambiguous(brand)) return 0;
    return rest === text || labelled(rest, text) ? 1 : 0;
  };
}

function primaryTitleSupport(query, row) {
  return preparePrimaryTitleSupport(query)?.(row) ?? null;
}

// A backorder can still be available for sale. Inspect only explicit stock
// records, as in the backend's exact-option check. Abstain on malformed or
// unusually deep evidence rather than following unbounded payloads.
const positiveFlags = ['in_stock', 'inStock', 'available', 'available_for_sale', 'availableForSale',
  'catalog_available', 'serving_eligible', 'transaction_ready', 'requested_option_confirmed'];
const quantities = ['inventory_quantity', 'inventoryQuantity', 'available_quantity', 'availableQuantity',
  'quantity_available', 'quantityAvailable', 'stock_quantity', 'stockQuantity', 'quantity'];
const statuses = ['stock_status', 'stockStatus', 'availability_status', 'availabilityStatus', 'status'];
function heldOrConflicting(root) {
  const pending = [root];
  let remaining = 16;
  while (pending.length) {
    const state = pending.pop();
    if (!remaining-- || !state || typeof state !== 'object' || Array.isArray(state) || searchCardHeld(state) ||
        state.suppressed_at || state.suppression_reason || state.variants_incomplete || state.offers_incomplete) return true;
    if (positiveFlags.some(k => Object.hasOwn(state, k) && state[k] !== true) ||
        ['currentlyNotInStock', 'currently_not_in_stock'].some(k => Object.hasOwn(state, k) && state[k] !== false) ||
        (state.live_read?.variant_in_stock !== undefined && state.live_read.variant_in_stock !== true) ||
        quantities.some(k => Object.hasOwn(state, k) && !(Number.isSafeInteger(state[k]) && state[k] > 0))) return true;
    if (statuses.some(k => Object.hasOwn(state, k) &&
        (typeof state[k] !== 'string' || !/^(?:in[_ -]?stock|available|active)$/i.test(state[k])))) return true;
    for (const key of ['inventory', 'availability', 'commerce_facts_v1', 'commerceFactsV1']) {
      if (!Object.hasOwn(state, key)) continue;
      if (key === 'availability' && typeof state[key] === 'string' && /^(?:in[_ -]?stock|available)$/i.test(state[key])) continue;
      pending.push(state[key]);
    }
  }
  return false;
}

function positiveOffer(row, product) {
  if (!row?.offer_id || !row.merchant_id || !product?.image_url ||
      typeof product.merchant_canonical_url !== 'string' || !product.merchant_canonical_url.startsWith('https://') ||
      typeof row.product_title !== 'string' ||
      !row.product_title.trim() || row.product_title.trim() !== product?.title ||
      typeof row.availability !== 'string' ||
      !/^(?:in[_ -]?stock|available)$/i.test(row.availability) ||
      row.offer_catalog_track !== 'external_referral' || row.offer_mode !== 'external_referral' ||
      row.offer_readiness_tier !== 'referral_only') return false;
  const payload = row.product_payload;
  return [row, row.offer_payload, payload, payload?.external_seed, payload?.external_seed?.snapshot,
    payload?.seed_data, payload?.seed_data?.snapshot].every(state => state == null || !heldOrConflicting(state));
}

// Lift one complete title, preserving relative order for every other result.
function primaryTitleFirst(rows, query, contract, titleCandidates) {
  const hard = contract?.hard_constraints;
  const context = contract?.query_understanding;
  if (!titleCandidates || !Array.isArray(rows) || rows.length < 2 || !hard || hard.exact_product_anchor ||
      hard.brand || hard.market !== 'US' || contract.target_domain !== 'beauty' ||
      contract.query_class !== 'category_browse' || contract.effective_query !== query ||
      !Array.isArray(hard.exclusions) || hard.exclusions.length || hard.fragrance_free_skincare ||
      context?.decision !== 'apply_raw' || context.raw_query !== query || context.context_binding ||
      context.risk_flags?.length || context.corrections?.length || contract.soft_preferences?.ingredient_tokens?.length ||
      !productSearchText(query)) return rows;
  const score = preparePrimaryTitleSupport(query);
  if (!score) return rows;
  let best = score(rows[0]) || 0;
  if (best === 2) return rows;
  let index = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    // Do not put a referral ahead of another purchase path or reorder a mixed window.
    if (!row || isClosestOnly(row) || row.catalog_track !== 'external_referral' ||
        row.readiness_tier !== 'referral_only' || row.source !== 'canonical_chain') return rows;
    const level = score(row);
    if (!(level > best)) continue;
    const original = titleCandidates.get(row.canonical_product_ref);
    if (!original || original.title !== row.title || original.merchant_id !== row.merchant_id ||
        original.price !== row.price || row.in_stock !== true || row.currency !== 'USD' ||
        original.brand !== row.brand || !Number.isFinite(row.price) || row.price <= 0 ||
        heldOrConflicting(row) || packOf(row).any || !productSearchText(row.title)) continue;
    best = level;
    index = i;
  }
  if (!index) return rows;
  return [rows[index], ...rows.slice(0, index), ...rows.slice(index + 1)];
}

// Snapshot only the already-admitted page and the winner of the same raw offer
// checks as the shared trial. A JSON field on a card cannot supply this proof.
const fields = ['merchant_id', 'product_id', 'product_key', 'platform', 'source', 'title', 'brand',
  'price', 'currency', 'in_stock', 'availability', 'image_url', 'canonical_url', 'destination_url'];
function rememberTitle(scope, rows, winner) {
  if (scope.recorded) scope.invalid = true;
  scope.recorded = true;
  const index = rows.indexOf(winner);
  if (scope.invalid || index <= 0 || rows.length > 50) return;
  scope.proof = { index, page: rows.map(row => fields.map(key => row[key])) };
}

// The locked beauty contract does not authorize another source or normal
// cross-source ranking. Only change display order on its intact, clean page.
function hostedTitlePage(value, scope) {
  const rows = value?.products;
  const m = value?.metadata;
  const decision = m?.search_decision;
  const safety = value?.safety;
  if (!scope?.received || scope.invalid || !scope.proof || !Array.isArray(rows) ||
      rows.length !== scope.proof.page.length || value.page !== 1 || value.reply || value.results ||
      value.assistant_message || value.clarification || value.ucp || value.pivot_contract_version !== 'pivot.agent.v1' ||
      m?.pivot_contract_version !== 'pivot.agent.v1' || m.query_source !== 'agent_products_beauty_external_seed_mainline' ||
      m.query_text !== scope.query || m.primary_recall_degraded !== false || m.source_breakdown?.stale_cache_used ||
      m.search_quality_contract_applied !== true || m.search_quality_contract_mode !== 'enforce' ||
      m.route_health?.final_returned_count !== rows.length || m.semantic_retry_applied ||
      decision?.final_decision !== 'products_returned' || decision.decision_locked !== true ||
      decision.decision_lock_reason !== 'pivot_beauty_contract_v1' || safety?.risk_level !== 'info' ||
      safety.rules_applied?.length !== 0 || safety.contraindications_blocked?.length !== 0 ||
      [value, m, m.route_health, m.proxy_search_fallback, decision].some(f => f &&
        (f.failure_class || f.error || f.error_code || f.degraded || f.degraded_reason || f.partial ||
          f.incomplete || f.strict_empty || f.clarify_triggered || f.low_quality_nonempty_detected ||
          f.primary_recall_degraded || f.success === false || f.ok === false || f.isError ||
          (f.status && f.status !== 'success') || (f.upstream_status && !/^2\d\d$/.test(f.upstream_status))))) return value;
  const { page, index } = scope.proof;
  if (rows.some((row, i) => !row?.product_id || !row.product_key || !row.merchant_id ||
      fields.some((key, j) => (row[key] ?? null) !== (page[i][j] ?? null)) ||
      heldOrConflicting(row) || isClosestOnly(row))) return value;
  return { ...value, products: [rows[index], ...rows.slice(0, index), ...rows.slice(index + 1)] };
}

module.exports = { preparePrimaryTitleSupport, primaryTitleSupport, primaryTitleFirst, positiveOffer,
  rememberTitle, hostedTitlePage };
