const axios = require('axios');
const logger = require('../logger');
const { query: defaultQuery } = require('../db');
const {
  buildIdentityListingFromProduct,
  buildSourceListingRef,
  listLivePdpIdentityRowsForRefs,
  _internals: { fetchBackfillProducts },
} = require('./pdpIdentityGraph');
const {
  classifyProductIntelKbRow,
  readProductIntelBundleFromKbRow,
} = require('./externalSeedPdpReadiness');
const {
  normalizePublishedProductIntelBundle,
} = require('../pdpProductIntel');
const { currencyForBuyerRegion } = require('../auroraBff/buyerRegion');
const {
  normalizeAvailability,
  IN_STOCK: AVAILABILITY_IN_STOCK,
  OUT_OF_STOCK: AVAILABILITY_OUT_OF_STOCK,
} = require('./availabilityVocabulary');

function asString(value) {
  const normalized = String(value || '').trim();
  return normalized || '';
}

function isTruthyEnvFlag(value) {
  const normalized = asString(value).toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

function catalogServingPublicDocRequiresEligibility(env = process.env) {
  return asString(env.CATALOG_SERVING_PUBLIC_DOC_REQUIRES_ELIGIBILITY).toLowerCase() !== 'false';
}

function catalogServingFailOpenOnIpsMiss(env = process.env) {
  return isTruthyEnvFlag(env.CATALOG_SERVING_FAIL_OPEN_ON_IPS_MISS);
}

async function fetchCatalogServingEligibleSourceSet(queryFn) {
  // Gate eligibility on catalog_row_trust.serving_decision='public', the single
  // source of truth. The trust gate composes identity + source lifecycle + IPS
  // + quarantine + tombstone + the c1.v0.3 first-party carve-out + c1.v0.4
  // no-IPS-external_seed block in one place — feeding through to is_public
  // (catalogServingIndex.js:709) and on to publish_state on the resulting
  // serving docs, which readers #4 and #5 already consume directly.
  const sql = `SELECT cp.merchant_id, cp.source_product_id
       FROM catalog_row_trust crt
       JOIN catalog_products cp ON cp.product_key = crt.subject_key
       WHERE crt.subject_type = 'product'
         AND crt.serving_decision = 'public'`;
  const eligibleRes = await queryFn(sql, []);
  return new Set(
    (eligibleRes.rows || []).map(
      (row) => `${asString(row?.merchant_id)}::${asString(row?.source_product_id)}`,
    ),
  );
}

function markCatalogServingSourceRowEligible(row = {}) {
  return {
    ...row,
    serving_eligible: true,
    pipeline_state: {
      ...asPlainObject(row?.pipeline_state),
      serving_eligible: true,
    },
    index_pipeline_state: {
      ...asPlainObject(row?.index_pipeline_state),
      serving_eligible: true,
    },
    product: {
      ...asPlainObject(row?.product),
      serving_eligible: true,
    },
  };
}

// Discovery can tolerate a missing identity lookup. A publication cannot: a
// guessed group could replace a live document and retire its old membership.
// Bind the trust decision to the exact canonical product and listing together.
// Never deduplicate case-sensitive IDs with the case-folding text helper.
async function publicationIdentities(rows, queryFn) {
  if (typeof queryFn !== 'function' || !Array.isArray(rows) || !rows.length) {
    throw new Error('Catalog publication requires scoped products and an authoritative query');
  }
  const products = new Map();
  const refs = new Set();
  for (const row of rows) {
    const key = asString(row?.source_meta?.product_key);
    const ref = buildSourceListingRef({ merchantId: row?.merchant_id, productId: row?.product_id });
    if (!key || key !== row?.source_meta?.product_key || !ref || products.has(key) || refs.has(ref)) {
      throw new Error('Catalog publication has missing or ambiguous product keys');
    }
    products.set(key, row);
    refs.add(ref);
  }
  const identities = [];
  for (const keys of chunkArray([...products.keys()], 500)) {
    // eslint-disable-next-line no-await-in-loop
    const result = await queryFn(
      `SELECT cp.product_key, pil.source_listing_ref, pil.merchant_id, pil.product_id,
              pil.live_read_enabled, pil.review_required, pil.identity_status,
              pil.sellable_item_group_id, pil.product_line_id, pil.review_family_id, pil.variant_axes
         FROM catalog_products cp
         JOIN catalog_row_trust crt
           ON crt.subject_key = cp.product_key AND crt.subject_type = 'product'
          AND crt.serving_decision = 'public'
         JOIN pdp_identity_listing pil
           ON pil.source_listing_ref = crt.source_listing_ref
          AND pil.merchant_id = cp.merchant_id AND pil.product_id = cp.source_product_id
        WHERE cp.product_key = ANY($1::text[])
          AND pil.identity_status = 'approved' AND pil.live_read_enabled AND NOT pil.review_required`,
      [keys],
    );
    const outstanding = new Set(keys);
    for (const identity of result?.rows || []) {
      const source = products.get(identity?.product_key);
      if (!source || !outstanding.delete(identity.product_key)
          || identity.merchant_id !== source.merchant_id || identity.product_id !== source.product_id
          || identity.source_listing_ref !== buildSourceListingRef({
            merchantId: source.merchant_id, productId: source.product_id,
          })
          || !asString(identity.sellable_item_group_id) || identity.identity_status !== 'approved'
          || identity.live_read_enabled !== true || identity.review_required !== false) {
        throw new Error('Catalog publication received an invalid listing identity');
      }
      identities.push(identity);
    }
    if (outstanding.size) throw new Error('Catalog publication lacks trusted identity coverage');
  }
  return identities;
}

// Validate before merging offers: after grouping, a currency or market from
// one merchant could otherwise appear to qualify a sibling merchant's price.
function publicationSource(row, scope, offerIds) {
  const product = row.product;
  if (!Array.isArray(product?.offers) || !product.offers.length) {
    throw new Error('Catalog publication requires a canonical offer per listing');
  }
  const info = resolveEntryMarket(row);
  const currency = currencyForBuyerRegion(info.market);
  const conflicts = (values, required) => values.some((value) =>
    value != null && (typeof value !== 'string' || value.trim().toUpperCase() !== required));
  if (info.state !== 'stated' || !currency || (!noDefaultMarket() && info.market !== 'US')
      || (scope !== '*' && asString(scope).toUpperCase() !== info.market)
      || conflicts([row.source_meta.market, product.market, product.region, product.locale_market,
        product.external_seed?.market], info.market)) {
    throw new Error('Catalog publication requires a consistent stated market');
  }
  const amount = (value, currencies) => {
    const price = value?.amount ?? value;
    if (!(typeof price === 'number' || (typeof price === 'string' && /^\d+(?:\.\d+)?$/.test(price)))
        || !Number.isFinite(Number(price)) || Number(price) <= 0
        || !currencies.some(Boolean) || conflicts(currencies, currency)) {
      throw new Error('Catalog publication requires a positive price in the market currency');
    }
    return Number(price);
  };
  // The drain supplies numeric amounts. The shared builder expects an amount
  // object. An old price or default offer on the product is never evidence.
  const offers = product.offers.map((offer) => {
    const id = offer?.offer_id;
    if (typeof id !== 'string' || !id.trim() || id.trim() !== id || offerIds.has(id)) {
      throw new Error('Catalog publication requires distinct canonical offer IDs');
    }
    offerIds.add(id);
    return {
      ...offer,
      price: { amount: amount(offer.price, [offer.currency, offer.price?.currency]), currency },
    };
  });
  return markCatalogServingSourceRowEligible({
    ...row,
    product: { ...product, market: info.market, price: null, default_offer_id: null, offers },
  });
}

// A group can span sellers. Use canonical stock and prices from the same
// offers. The product-level availability and default may describe a withdrawn
// sibling. Do not associate a sold-out sibling's low price with available stock.
function applyPublicationOffers(docs, rows) {
  const byRef = new Map(rows.map((row) => [
    buildSourceListingRef({ merchantId: row.merchant_id, productId: row.product_id }), row.product.offers,
  ]));
  for (const doc of docs) {
    const offers = doc.source_refs.flatMap((ref) => byRef.get(ref));
    const available = [];
    const unknown = [];
    for (const offer of offers) {
      const state = normalizeAvailability(offer.availability);
      const quantity = offer.inventory_quantity;
      if (state === AVAILABILITY_OUT_OF_STOCK || (Number.isInteger(quantity) && quantity <= 0)) continue;
      if (state === AVAILABILITY_IN_STOCK && (quantity == null || Number.isInteger(quantity))) {
        available.push(offer);
      } else {
        unknown.push(offer);
      }
    }
    const priced = available.length ? available : unknown.length ? unknown : offers;
    const cheapest = priced.reduce((a, b) => a.price.amount <= b.price.amount ? a : b);
    doc.availability_state = available.length ? 'available' : unknown.length ? 'unknown' : 'out_of_stock';
    doc.default_offer_id = available.length ? cheapest.offer_id : null;
    doc.price_min = cheapest.price.amount;
    doc.price_max = priced.reduce((max, offer) => Math.max(max, offer.price.amount), 0);
    doc.sort_keys.price_min = doc.price_min;
    doc.sort_keys.price_max = doc.price_max;
  }
}

function requirePublicationCoverage(docs, identities) {
  const remaining = new Map(identities.map((row) => [
    row.source_listing_ref, `sellable:${row.sellable_item_group_id}`,
  ]));
  const ids = new Set();
  for (const doc of docs) {
    if (!doc.doc_id || ids.has(doc.doc_id) || doc.publish_state !== 'public' || !doc.source_refs?.length) {
      throw new Error('Catalog publication built an invalid or incomplete document');
    }
    ids.add(doc.doc_id);
    for (const ref of doc.source_refs) {
      if (remaining.get(ref) !== doc.doc_id) throw new Error('Catalog publication membership mismatch');
      remaining.delete(ref);
    }
  }
  if (remaining.size) throw new Error('Catalog publication omitted a source listing');
}

function hydrateCatalogServingSourceRowsWithEligibility(sourceRows = [], eligibleSet, { filterToEligible = false } = {}) {
  const rows = [];
  for (const row of asArray(sourceRows)) {
    const key = `${asString(row?.merchant_id)}::${asString(row?.product_id)}`;
    const eligible = eligibleSet instanceof Set && eligibleSet.has(key);
    if (!eligible && filterToEligible) continue;
    rows.push(eligible ? markCatalogServingSourceRowEligible(row) : row);
  }
  return rows;
}

function asNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function asPositiveNumber(value) {
  const numeric = asNumber(value);
  return numeric != null && numeric > 0 ? numeric : null;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    const normalized = asString(value);
    if (normalized) return normalized;
  }
  return '';
}

function looksLikeMissingRelation(error) {
  const message = asString(error?.message || error).toLowerCase();
  return error?.code === '42P01' || message.includes('does not exist') || message.includes('relation');
}

function uniqStrings(values = [], limit = 64) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : [values]) {
    const normalized = asString(value);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= limit) break;
  }
  return out;
}

function chunkArray(values = [], size = 1000) {
  const chunkSize = Math.max(1, Math.trunc(Number(size) || 1000));
  const chunks = [];
  for (let index = 0; index < values.length; index += chunkSize) {
    chunks.push(values.slice(index, index + chunkSize));
  }
  return chunks;
}

function encodeBase64UrlJson(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodeBase64UrlJson(raw) {
  const normalized = asString(raw).replace(/-/g, '+').replace(/_/g, '/');
  if (!normalized) return null;
  const padded = normalized + '='.repeat((4 - (normalized.length % 4 || 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

function getCatalogServingIndexConfig(env = process.env) {
  const baseUrl = firstNonEmptyString(
    env.CATALOG_SERVING_INDEX_BASE_URL,
    env.CATALOG_SERVING_BASE_URL,
  ).replace(/\/+$/g, '');
  const indexName = asString(env.CATALOG_SERVING_INDEX_NAME) || 'catalog_public_v1';
  const apiKey = firstNonEmptyString(
    env.CATALOG_SERVING_INDEX_API_KEY,
    env.CATALOG_SERVING_API_KEY,
  );
  const shadowReadEnabled =
    asString(env.CATALOG_SERVING_INDEX_SHADOW_READ_ENABLED).toLowerCase() === 'true';
  return {
    base_url: baseUrl,
    index_name: indexName,
    api_key: apiKey || null,
    shadow_read_enabled: shadowReadEnabled,
    enabled: Boolean(baseUrl),
  };
}

function isCatalogServingIndexEnabled(env = process.env) {
  return getCatalogServingIndexConfig(env).enabled;
}

function canUseLocalCatalogServingSearch(env = process.env) {
  return Boolean(asString(env.DATABASE_URL));
}

function canSearchCatalogServingIndex(env = process.env, { allowLocalShadow = false } = {}) {
  return isCatalogServingIndexEnabled(env) || (allowLocalShadow === true && canUseLocalCatalogServingSearch(env));
}

function extractPriceAmount(source) {
  if (!source || typeof source !== 'object') return null;
  const amount = asPositiveNumber(source.amount);
  if (amount != null) return amount;
  const price = asPositiveNumber(source.price);
  if (price != null) return price;
  const currentAmount = asPositiveNumber(source.current?.amount);
  if (currentAmount != null) return currentAmount;
  return null;
}

function extractOfferAmounts(offers = []) {
  return (Array.isArray(offers) ? offers : [])
    .map((offer) => {
      if (!offer || typeof offer !== 'object') return null;
      return extractPriceAmount(offer.price || offer.current_price || offer);
    })
    .filter((amount) => Number.isFinite(amount));
}

const UNKNOWN_STOCK_STAYS_UNKNOWN_FLAG = 'OFFERS_UNKNOWN_STOCK_STAYS_UNKNOWN_ENABLED';

// Flip checklist for OFFERS_UNKNOWN_STOCK_STAYS_UNKNOWN_ENABLED (same name as the backend twin):
//   - serving-index docs are built in three places; set the flag on ALL of them together, or the
//     index mixes 'available' and 'unknown' docs for the same kind of input:
//       1. gateway web (admin backfill route + local DB-serving search),
//       2. the GitHub workflow runner that runs the backfill script,
//       3. the drain job.
//   - the value is parsed as trim + lowercase === 'true'; '1', 'yes' and 'on' stay OFF.
function unknownStockStaysUnknown() {
  // Default OFF. On: missing or unrecognised availability is 'unknown', never 'available'.
  return String(process.env[UNKNOWN_STOCK_STAYS_UNKNOWN_FLAG] || '').trim().toLowerCase() === 'true';
}

function resolveAvailabilityState(input = {}) {
  if (unknownStockStaysUnknown()) {
    // An offer's own boolean in_stock decides, as everywhere else in the codebase (backend
    // _offer_known_out_of_stock / best-price, gateway offerToSignal after live verification):
    // a live-verified sold-out with stale in-stock text stays out_of_stock. Exact
    // 'preorder'/'backorder' text keeps its own state under in_stock true, as before the flag.
    // Only with no boolean is the text read, through the vocabulary shared with the backend.
    const rawStated = input.availability || input.availability_state;
    const stated = asString(rawStated).trim().toLowerCase();
    if (input.in_stock === false) return 'out_of_stock';
    if (input.in_stock === true) return ['preorder', 'backorder'].includes(stated) ? stated : 'available';
    const verdict = normalizeAvailability(rawStated);
    if (verdict === AVAILABILITY_OUT_OF_STOCK) return 'out_of_stock';
    if (['preorder', 'backorder'].includes(stated)) return stated;
    if (verdict === AVAILABILITY_IN_STOCK) return 'available';
    return 'unknown';
  }
  if (input.in_stock === false) return 'out_of_stock';
  const normalized = asString(input.availability || input.availability_state).toLowerCase();
  if (!normalized) return input.in_stock === false ? 'out_of_stock' : 'available';
  if (['out_of_stock', 'sold_out', 'unavailable'].includes(normalized)) return 'out_of_stock';
  if (['preorder', 'backorder'].includes(normalized)) return normalized;
  return 'available';
}

function resolveCategoryPaths(input = {}) {
  return uniqStrings(
    [
      input.category,
      input.product_type,
      input.department,
      ...(Array.isArray(input.category_paths) ? input.category_paths : []),
    ],
    16,
  );
}

function resolveSourceRefs(input = {}) {
  const groupMembers = Array.isArray(input.group_members) ? input.group_members : [];
  const explicitRefs = groupMembers
    .map((member) => {
      const merchantId = asString(member?.merchant_id);
      const productId = asString(member?.product_id);
      if (!merchantId || !productId) return null;
      return `${merchantId}:${productId}`;
    })
    .filter(Boolean);
  if (explicitRefs.length) return explicitRefs;
  const merchantId = asString(input.merchant_id);
  const productId = asString(input.product_id || input.id);
  if (merchantId && productId) return [`${merchantId}:${productId}`];
  return [];
}

function resolvePublishState(input = {}, options = {}) {
  const explicit = asString(options.publish_state || input.publish_state).toLowerCase();
  if (['shadow', 'eligible', 'public', 'suppressed'].includes(explicit)) return explicit;
  return options.shadow === true ? 'shadow' : 'public';
}

function resolvePivotaInsightSummary(input = {}) {
  return (
    asString(input.pivota_insight_summary) ||
    asString(input.card_intro) ||
    asString(input.shopping_card?.intro) ||
    asString(input.product_intel?.product_intel_core?.what_it_is?.body)
  );
}

function normalizeCatalogServingKbRow(row = {}) {
  return {
    kb_key: asString(row.kb_key || row.kbKey),
    analysis: row.analysis || row.kb_analysis || null,
    source: asString(row.source || row.kb_source),
    source_meta: asPlainObject(row.source_meta || row.kb_source_meta),
    last_error: row.last_error || row.kb_last_error || null,
    last_success_at: row.last_success_at || row.kb_last_success_at || null,
    updated_at: row.updated_at || row.kb_updated_at || null,
  };
}

function buildCatalogServingPivotaInsightFromKbRow(row = {}) {
  const normalizedRow = normalizeCatalogServingKbRow(row);
  const classification = classifyProductIntelKbRow(
    {
      kb_key: normalizedRow.kb_key,
      kb_analysis: normalizedRow.analysis,
      kb_source: normalizedRow.source,
      kb_source_meta: normalizedRow.source_meta,
      kb_last_error: normalizedRow.last_error,
      kb_last_success_at: normalizedRow.last_success_at,
      kb_updated_at: normalizedRow.updated_at,
    },
    {},
  );
  if (classification.high_quality_ready !== true) return null;

  const bundle = readProductIntelBundleFromKbRow({
    kb_key: normalizedRow.kb_key,
    kb_analysis: normalizedRow.analysis,
    kb_source: normalizedRow.source,
    kb_source_meta: normalizedRow.source_meta,
  });
  if (!bundle) return null;

  const provenance = {
    ...(asPlainObject(bundle.provenance) || {}),
    ...(normalizedRow.source_meta || {}),
    ...(normalizedRow.kb_key ? { kb_key: normalizedRow.kb_key } : {}),
    source: normalizedRow.source || 'aurora_product_intel_kb',
  };
  const normalizedBundle = normalizePublishedProductIntelBundle(
    {
      ...bundle,
      provenance,
    },
    {
      requireReviewed: true,
      provenance,
    },
  );
  if (!normalizedBundle) return null;

  const summary = firstNonEmptyString(
    normalizedBundle.shopping_card?.intro,
    normalizedBundle.search_card?.intro_candidate,
    normalizedBundle.product_intel_core?.what_it_is?.body,
  );
  if (!summary) return null;

  return {
    product_id: classification.product_id,
    summary,
    quality_state: classification.quality_state || normalizedBundle.quality_state || null,
    evidence_profile: classification.evidence_profile || normalizedBundle.evidence_profile || null,
    source: 'aurora_product_intel_kb',
  };
}

async function fetchCatalogServingProductIntelSummaries(productIds = [], { queryFn = defaultQuery } = {}) {
  const ids = uniqStrings(productIds, Number.MAX_SAFE_INTEGER);
  const out = new Map();
  if (!ids.length || typeof queryFn !== 'function') return out;

  try {
    for (const batch of chunkArray(ids, 1000)) {
      // eslint-disable-next-line no-await-in-loop
      const result = await queryFn(
        `
          SELECT
            kb_key,
            analysis,
            source,
            source_meta,
            last_error,
            last_success_at,
            updated_at
          FROM aurora_product_intel_kb
          WHERE kb_key = ANY($1::text[])
        `,
        [batch.map((id) => `product:${id}`)],
      );
      for (const row of result?.rows || []) {
        const insight = buildCatalogServingPivotaInsightFromKbRow(row);
        if (!insight?.product_id || !insight.summary) continue;
        out.set(insight.product_id, insight);
      }
    }
  } catch (error) {
    if (!looksLikeMissingRelation(error)) throw error;
  }

  return out;
}

function resolveCatalogServingHydrationQueryFn({ queryFn, env } = {}) {
  if (typeof queryFn === 'function') return queryFn;
  if (canUseLocalCatalogServingSearch(env)) return defaultQuery;
  return null;
}

async function hydrateCatalogServingSourceRowsWithProductIntel(
  sourceRows = [],
  {
    queryFn,
    env = process.env,
    productIntelSummariesResolverFn = fetchCatalogServingProductIntelSummaries,
  } = {},
) {
  if (typeof productIntelSummariesResolverFn !== 'function') return sourceRows;
  const effectiveQueryFn = resolveCatalogServingHydrationQueryFn({ queryFn, env });
  if (typeof effectiveQueryFn !== 'function') return sourceRows;

  const productIds = uniqStrings(
    asArray(sourceRows).map((row) =>
      asString(row?.product_id || row?.product?.product_id || row?.product?.id),
    ),
    Number.MAX_SAFE_INTEGER,
  );
  if (!productIds.length) return sourceRows;

  const summaries = await productIntelSummariesResolverFn(productIds, { queryFn: effectiveQueryFn });
  if (!summaries || typeof summaries.get !== 'function' || summaries.size < 1) return sourceRows;

  return asArray(sourceRows).map((row) => {
    const product = asPlainObject(row?.product);
    if (!product) return row;
    if (resolvePivotaInsightSummary(product)) return row;

    const productId = asString(row?.product_id || product.product_id || product.id);
    const insight = summaries.get(productId);
    if (!insight?.summary) return row;

    return {
      ...row,
      product: {
        ...product,
        pivota_insight_summary: insight.summary,
        pivota_insight_status: 'available',
      },
      source_meta: {
        ...(asPlainObject(row?.source_meta) || {}),
        pivota_insight_hydrated_from: insight.source || 'aurora_product_intel_kb',
        pivota_insight_quality_state: insight.quality_state || null,
        pivota_insight_evidence_profile: insight.evidence_profile || null,
      },
    };
  });
}

function resolvePivotaInsightStatus(input = {}) {
  const explicit = asString(input.pivota_insight_status).toLowerCase();
  if (explicit) return explicit;
  return resolvePivotaInsightSummary(input) ? 'available' : 'missing';
}

function buildCatalogServingDoc(input = {}, options = {}) {
  const productId = asString(input.product_id || input.id);
  const merchantId = asString(input.merchant_id);
  const sellableItemGroupId = asString(input.sellable_item_group_id);
  const productLineId = asString(input.product_line_id);
  const reviewFamilyId = asString(input.review_family_id) || productLineId;
  const brandName = asString(input.brand || input.brand_name || input.vendor);
  const categoryPaths = resolveCategoryPaths(input);
  const offers = Array.isArray(input.offers) ? input.offers : [];
  const offerAmounts = extractOfferAmounts(offers);
  const productAmount = asPositiveNumber(input.price);
  const allAmounts = productAmount != null ? [productAmount, ...offerAmounts] : offerAmounts;
  const priceMin = allAmounts.length ? Math.min(...allAmounts) : null;
  const priceMax = allAmounts.length ? Math.max(...allAmounts) : null;
  const requestedPublishState = resolvePublishState(input, options);
  const publishState = requestedPublishState === 'public' && priceMin == null ? 'eligible' : requestedPublishState;
  const externalOfferExists =
    Boolean(asString(input.external_redirect_url || input.external_url || input.destination_url)) ||
    offers.some((offer) => Boolean(asString(offer?.external_redirect_url || offer?.redirect_url)));
  const internalOfferExists =
    Boolean(offers.some((offer) => !asString(offer?.external_redirect_url || offer?.redirect_url))) ||
    (Boolean(merchantId) && merchantId !== 'external_seed' && !externalOfferExists);
  const heroMediaUrl =
    asString(input.image_url) ||
    asString(Array.isArray(input.images) ? input.images[0]?.url || input.images[0] : '');
  const previewMedia = uniqStrings(
    Array.isArray(input.images)
      ? input.images.map((item) => (typeof item === 'string' ? item : item?.url))
      : [],
    8,
  );
  const updatedAt = indexTimestamp(input.updated_at || input.updatedAt || options.updated_at);
  const subtitle =
    asString(input.card_subtitle) ||
    asString(input.shopping_card?.subtitle) ||
    asString(input.description);

  return {
    doc_id:
      sellableItemGroupId
        ? `sellable:${sellableItemGroupId}`
        : merchantId && productId
          ? `source:${merchantId}:${productId}`
          : `product:${productId || 'unknown'}`,
    sellable_item_group_id: sellableItemGroupId || null,
    product_line_id: productLineId || null,
    review_family_id: reviewFamilyId || null,
    brand_name: brandName || null,
    category_paths: categoryPaths,
    ...(noDefaultMarket()
      ? (() => {
          // The source's own market wins ('stated'); a caller market only fills in when the source states
          // none, and is labelled 'scoped' (the caller's scope, not the source's word). '*' names no market.
          const stated = asString(input.market || input.region) || null;
          // A group input says how its market was reached ('assumed': a catalog_offers.market 'US' alone).
          if (stated && ['assumed', 'scoped'].includes(input.market_state)) {
            return { market: stated, market_state: input.market_state };
          }
          if (stated) return { market: stated, market_state: 'stated' };
          const scoped = asString(options.market);
          if (scoped && scoped !== '*') return { market: scoped, market_state: 'scoped' };
          return { market: null, market_state: 'unstated' };
        })()
      : { market: asString(options.market || input.market || input.region || 'US') || 'US' }),
    availability_state: resolveAvailabilityState(input),
    publish_state: publishState,
    title: asString(input.card_title || input.title || input.name || productId),
    subtitle: subtitle || null,
    variant_axes:
      input.variant_axes && typeof input.variant_axes === 'object' && !Array.isArray(input.variant_axes)
        ? input.variant_axes
        : {},
    size: asString(input.size) || null,
    shade: asString(input.shade) || null,
    pack: asString(input.pack) || null,
    hero_media: heroMediaUrl
      ? {
          url: heroMediaUrl,
          source_kind: asString(input.source || 'catalog'),
          source_tier: asString(input.source_tier || input.identity_graph?.source_tier || 'catalog'),
        }
      : null,
    preview_media: previewMedia,
    price_min: priceMin,
    price_max: priceMax,
    default_offer_id: asString(input.default_offer_id) || null,
    internal_offer_exists: internalOfferExists,
    external_offer_exists: externalOfferExists,
    pivota_insight_status: resolvePivotaInsightStatus(input),
    pivota_insight_summary: resolvePivotaInsightSummary(input) || null,
    quality_score: asNumber(input.quality_score),
    browse_score: asNumber(input.browse_score),
    facet_tokens: uniqStrings(
      [
        brandName,
        ...categoryPaths,
        ...(Array.isArray(input.tags) ? input.tags : []),
      ],
      32,
    ),
    sort_keys: {
      price_min: priceMin,
      price_max: priceMax,
      updated_at: updatedAt || null,
    },
    updated_at: updatedAt || null,
    source_refs: resolveSourceRefs(input),
  };
}

function normalizeImageUrls(values = [], limit = 8) {
  return uniqStrings(
    asArray(values)
      .map((item) => {
        if (typeof item === 'string') return item;
        if (!item || typeof item !== 'object') return '';
        return item.url || item.image_url || item.src || '';
      })
      .filter(Boolean),
    limit,
  );
}

function fillMissingStrings(target, source, keys = []) {
  const next = { ...(target || {}) };
  const src = asPlainObject(source);
  for (const key of keys) {
    if (asString(next[key])) continue;
    const candidate = asString(src[key]);
    if (candidate) next[key] = candidate;
  }
  return next;
}

function normalizeGroupMembers(entries = []) {
  const out = [];
  const seen = new Set();
  for (const entry of asArray(entries)) {
    const merchantId = asString(entry?.merchant_id);
    const productId = asString(entry?.product_id);
    if (!merchantId || !productId) continue;
    const key = `${merchantId}:${productId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ merchant_id: merchantId, product_id: productId });
  }
  return out;
}

function normalizeOfferKey(offer = {}) {
  const normalized = asPlainObject(offer);
  return (
    asString(normalized.offer_id || normalized.id) ||
    [
      asString(normalized.merchant_id),
      asString(normalized.product_id),
      asString(normalized.variant_id || normalized.sku_id || normalized.sku),
      asString(normalized.external_redirect_url || normalized.redirect_url),
      asString(extractPriceAmount(normalized.price || normalized.current_price || normalized)),
    ].join('|')
  );
}

function mergeOffers(entries = []) {
  const out = [];
  const seen = new Set();
  for (const entry of asArray(entries)) {
    for (const offer of asArray(entry?.product?.offers)) {
      const normalized = asPlainObject(offer);
      if (extractPriceAmount(normalized.price || normalized.current_price || normalized) == null) continue;
      const key = normalizeOfferKey(normalized);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(normalized);
    }
  }
  return out;
}

// pg returns native Dates. String(date) loses milliseconds and isn't a valid
// strict_date_optional_time value. Keep already serialized input unchanged.
function indexTimestamp(value) {
  if (value instanceof Date) return value.toISOString();
  return asString(value);
}

function maxTimestamp(values = []) {
  let bestRaw = '';
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const value of asArray(values)) {
    const normalized = indexTimestamp(value);
    if (!normalized) continue;
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestRaw = normalized;
      continue;
    }
    if (!bestRaw) bestRaw = normalized;
  }
  return bestRaw || null;
}

const NO_DEFAULT_MARKET_FLAG = 'CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED';

/*
 * FLIP CHECKLIST for CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED (before it is set anywhere):
 * with the flag on, a caller market is a SCOPE: a 'US' backfill skips every non-US group, so non-US docs go
 * stale. After the flip '*' is the only scheduled/default backfill mode. Fix first (all still default 'US'):
 *   - .github/workflows/catalog-serving-index-backfill.yml:11-14  `market` input: required, NO default "US"
 *   - scripts/backfill-catalog-serving-index.js:58                `argValue('market') || ... || 'US'`
 *   - src/server.js:43448-43449 (admin /api/admin/catalog-serving/backfill) `String(body.market || '').trim() || 'US'`
 *   - scripts/catalog_serving_shadow_acceptance.js:19              DEFAULT_MARKET = 'US'
 *   - src/services/catalogServingGateway.js:8                      DEFAULT_MARKET = 'US'
 *   - src/services/discoveryFeed.js:2957 shadow read market = resolveDiscoveryExternalSeedMarketConfig() (:1448, US default)
 *   - buildCatalogServingSearchBody (this file :1239 `market = 'US'`, :1247 term `market || 'US'`)
 *   - filterLocalCatalogServingDocs (this file :1375 `params.market || 'US'`)
 *   - local DB search scope (this file :1490 `market: asString(params.market || 'US') || 'US'`)
 *   - scripts/audit-kb-commerce-index-readiness.cjs:426 `market: row.market || 'US'` and :1034 `--market` default 'US'
 *   - catalog_offers.market writers (column NOT NULL DEFAULT 'US', backend migration 149:21; a 'US' alone is
 *     published 'assumed'): each must stamp provenance or also write offer_payload.market, so 'assumed' shrinks.
 *     Backend writers that set the column: services/external_offer_dual_write.py:255 (also offer_payload.market
 *     :503), services/retailer_ingest/shopify_markets.py:183, services/retailer_ingest/pipeline.py:349
 *     stamp_declared_market -> services/catalog_enrichment_agent/apply.py:544 (its base upsert :325 sets none),
 *     services/catalog_variant_offer_projection.py:88, scripts/attach_retailer_offer.py:173,
 *     scripts/backfill_variant_identity_skus.py:266, scripts/capture_us_market_offers.py:216,
 *     scripts/backfill_offer_market_currency.py:84, scripts/onboard_external_brand_from_crawl.py:658,
 *     scripts/restamp_offer_market.py:152, migration 149:27-30 (one-off SET market = 'US' for internal_merchant).
 *   - answer-level 'assumed': the gateway's market_assumed (decision D-10) labels a BUYER call that named no
 *     market; it is not mapped from a doc's market_state here. Today the serving index is read only by the admin
 *     search, the discoveryFeed shadow read (debug only) and the shadow acceptance script, none of which answer a
 *     buyer, so the per-doc market_state is enough. Before any buyer path reads these docs, map market_state
 *     'assumed' to market_assumed on that answer.
 *   - set the flag on the gateway web service, the backfill workflow runner and the drain job TOGETHER.
 * Until then the script and the admin route, flag on, pass an ABSENT market through, so the backfill refuses it
 * (catalog_serving_backfill_market_required) instead of silently running scoped to 'US'.
 */
function noDefaultMarket() {
  // Default OFF. On: a doc whose source states no market is published with market null and
  // market_state 'unstated' (never served under any market), instead of being stamped 'US'.
  return String(process.env[NO_DEFAULT_MARKET_FLAG] || '').trim().toLowerCase() === 'true';
}

// Flag on only. Where the backend writes a market, and how much each source is believed:
//   1. the seed / source market: entry.source_meta.market (the seed lane, pdpIdentityGraph.js fetchBackfillProducts
//      selects e.market), product.market/region/locale_market, or product_payload.external_seed.market (backend
//      scripts/mirror_external_seeds_to_catalog_products.py:1665-1668) -- 'stated';
//   2. else an offer's offer_payload.market (backend services/external_offer_dual_write.py:503; the drain's
//      buildOffer spreads offer_payload onto the offer) -- 'stated';
//   3. else the offer's catalog_offers.market column (the drain selects it as column_market, flag on only). The
//      column is NOT NULL DEFAULT 'US' (backend migration 149), so a non-'US' value is a real write ('stated'),
//      while 'US' may be the default: market 'US', market_state 'assumed' (a US query still serves it).
// Conflicts (the whole group is skipped and counted, never relabelled):
//   - payload_column: one offer's payload market and its NON-'US' column disagree (a column 'US' never conflicts);
//   - offer: within one listing, the seed and an offer, or two offers, state different markets;
//   - group: two listings of one group state different markets.
// 'assumed' never conflicts with anything stated: the stated market wins. So no stated market is ever relabelled;
// only an assumed 'US' can be published under the one market the rest of its group states.
function resolveOfferMarket(offer = {}) {
  const row = asPlainObject(offer);
  const payload = asString(row.market).toUpperCase();
  const column = asString(row.column_market).toUpperCase();
  const columnStated = Boolean(column) && column !== 'US';
  if (payload && columnStated && payload !== column) return { conflict: 'payload_column' };
  if (payload) return { market: payload, state: 'stated' };
  if (columnStated) return { market: column, state: 'stated' };
  if (column) return { market: 'US', state: 'assumed' };
  return { market: null, state: null };
}

function resolveEntryMarket(entry = {}) {
  const product = asPlainObject(entry?.product);
  const seed = asString(
    firstNonEmptyString(
      entry?.source_meta?.market,
      product.market,
      product.region,
      product.locale_market,
      asPlainObject(product.external_seed).market,
    ),
  ).toUpperCase();
  const offers = asArray(product.offers).map(resolveOfferMarket);
  if (offers.some((offer) => offer.conflict)) return { conflict: 'payload_column' };
  const stated = [...new Set([seed, ...offers.filter((o) => o.state === 'stated').map((o) => o.market)].filter(Boolean))];
  if (stated.length > 1) return { conflict: 'offer' };
  if (stated.length === 1) return { market: stated[0], state: 'stated' };
  if (offers.some((offer) => offer.state === 'assumed')) return { market: 'US', state: 'assumed' };
  return { market: null, state: null };
}

// Flag on only. Set-based, so the outcome never depends on the entries' order.
function resolveGroupMarketInfo(entries = []) {
  const infos = asArray(entries).map(resolveEntryMarket);
  for (const kind of ['payload_column', 'offer']) {
    if (infos.some((info) => info.conflict === kind)) return { conflict: kind };
  }
  const stated = [...new Set(infos.filter((i) => i.state === 'stated').map((i) => i.market))].sort();
  if (stated.length > 1) return { conflict: 'group' };
  if (stated.length === 1) return { market: stated[0], state: 'stated' };
  if (infos.some((info) => info.state === 'assumed')) return { market: 'US', state: 'assumed' };
  return { market: null, state: null };
}

function resolveGroupMarket(entries = [], fallbackMarket = noDefaultMarket() ? null : 'US') {
  if (noDefaultMarket()) {
    // A conflict labels nothing (a backfill skips such a group and counts it).
    const info = resolveGroupMarketInfo(entries);
    if (info.conflict) return null;
    return info.market || asString(fallbackMarket) || null;
  }
  for (const entry of asArray(entries)) {
    const product = asPlainObject(entry?.product);
    const market = firstNonEmptyString(
      entry?.source_meta?.market,
      product.market,
      product.region,
      product.locale_market,
      fallbackMarket,
    );
    if (market) return market;
  }
  return asString(fallbackMarket || 'US') || 'US';
}

function scoreCatalogServingEntry(entry = {}) {
  const product = asPlainObject(entry.product);
  let score = entry?.effective_identity?.source_tier === 'brand' ? 100 : 40;
  if (firstNonEmptyString(product.title, product.name, product.card_title)) score += 20;
  if (firstNonEmptyString(product.description, product.pdp_description_raw, product.card_subtitle)) score += 10;
  if (resolvePivotaInsightSummary(product)) score += 12;
  if (normalizeImageUrls([product.image_url, ...asArray(product.images), ...asArray(product.image_urls)], 8).length) {
    score += 10;
  }
  if (mergeOffers([entry]).length > 0) score += 8;
  if (Number(product.review_summary?.review_count || product.reviews_summary?.review_count || 0) > 0) {
    score += 4;
  }
  score += Number(entry?.effective_identity?.identity_confidence || 0);
  return score;
}

function sortCatalogServingEntries(entries = []) {
  return [...asArray(entries)].sort((a, b) => scoreCatalogServingEntry(b) - scoreCatalogServingEntry(a));
}

function resolveBackfillPublishState(entries = []) {
  if (
    asArray(entries).every(
      (entry) =>
        asString(entry?.effective_identity?.identity_status) === 'approved' &&
        entry?.effective_identity?.review_required !== true,
    )
  ) {
    return 'eligible';
  }
  return 'shadow';
}

function pickDefaultOfferId(offers = [], entries = []) {
  for (const entry of asArray(entries)) {
    const explicit = asString(entry?.product?.default_offer_id);
    if (explicit) return explicit;
  }
  const internalOffer = asArray(offers).find(
    (offer) => !asString(offer?.external_redirect_url || offer?.redirect_url),
  );
  return asString(internalOffer?.offer_id || internalOffer?.id || offers[0]?.offer_id || offers[0]?.id) || null;
}

function buildCatalogServingBackfillEntries(sourceRows = [], { identityRows = [] } = {}) {
  const identityMap = new Map();
  for (const row of asArray(identityRows)) {
    const sourceRef = asString(row?.source_listing_ref);
    if (!sourceRef) continue;
    identityMap.set(sourceRef, row);
  }

  return asArray(sourceRows)
    .map((row) => {
      const product = asPlainObject(row?.product);
      const merchantId = asString(row?.merchant_id || product.merchant_id || product.merchantId);
      const productId = asString(row?.product_id || product.product_id || product.id);
      if (!merchantId || !productId || !product) return null;
      const sourceListingRef = buildSourceListingRef({ merchantId, productId });
      if (!sourceListingRef) return null;
      const liveIdentity = identityMap.get(sourceListingRef) || null;
      const computedIdentity = buildIdentityListingFromProduct({
        merchantId,
        productId,
        product,
        sourceKind: asString(row?.source_kind) || 'internal',
        sourceMeta: asPlainObject(row?.source_meta),
      });
      const effectiveIdentity = liveIdentity || computedIdentity;
      if (!effectiveIdentity) return null;
      const servingEligible =
        row?.serving_eligible === true ||
        row?.pipeline_state?.serving_eligible === true ||
        row?.index_pipeline_state?.serving_eligible === true ||
        product?.serving_eligible === true;
      const isApprovedPublicIdentity =
        asString(liveIdentity?.identity_status) === 'approved' && liveIdentity?.live_read_enabled === true;
      return {
        merchant_id: merchantId,
        product_id: productId,
        source_kind: asString(row?.source_kind) || 'internal',
        source_meta: asPlainObject(row?.source_meta),
        product,
        source_listing_ref: sourceListingRef,
        live_identity: liveIdentity,
        computed_identity: computedIdentity,
        effective_identity: effectiveIdentity,
        serving_eligible: servingEligible,
        is_public:
          isApprovedPublicIdentity &&
          (catalogServingPublicDocRequiresEligibility() ? servingEligible === true : true),
      };
    })
    .filter(Boolean);
}

function buildCatalogServingGroupInput(entries = [], { publishState = 'shadow', market } = {}) {
  // A market the caller names is the caller's scope; an omitted one is 'US' only while the flag is off.
  if (market === undefined) market = noDefaultMarket() ? null : 'US';
  const sortedEntries = sortCatalogServingEntries(entries);
  const baseEntry = sortedEntries[0] || null;
  const baseProduct = asPlainObject(baseEntry?.product);
  if (!baseEntry || !baseProduct) return null;

  let composed = { ...baseProduct };
  for (const entry of sortedEntries) {
    composed = fillMissingStrings(composed, entry.product, [
      'title',
      'name',
      'card_title',
      'card_subtitle',
      'subtitle',
      'brand',
      'brand_name',
      'vendor',
      'description',
      'pdp_description_raw',
      'source_url',
      'canonical_url',
      'destination_url',
      'url',
      'product_url',
      'handle',
    ]);
  }

  const identity = asPlainObject(baseEntry.effective_identity);
  const mergedOffers = mergeOffers(sortedEntries);
  const mergedImages = normalizeImageUrls(
    sortedEntries.flatMap((entry) => [
      entry?.product?.image_url,
      ...asArray(entry?.product?.images),
      ...asArray(entry?.product?.image_urls),
    ]),
    8,
  );
  const mergedCategoryPaths = uniqStrings(
    sortedEntries.flatMap((entry) => resolveCategoryPaths(entry.product)),
    16,
  );
  const mergedTags = uniqStrings(
    sortedEntries.flatMap((entry) => asArray(entry?.product?.tags)),
    32,
  );
  const insightSummary =
    firstNonEmptyString(...sortedEntries.map((entry) => resolvePivotaInsightSummary(entry.product))) || null;
  const qualityScore = Math.max(
    ...sortedEntries
      .map((entry) => asNumber(entry?.product?.quality_score))
      .filter((value) => value != null),
    -1,
  );
  const browseScore = Math.max(
    ...sortedEntries
      .map((entry) => asNumber(entry?.product?.browse_score))
      .filter((value) => value != null),
    -1,
  );
  const updatedAt = maxTimestamp(
    sortedEntries.flatMap((entry) => [
      entry?.product?.updated_at,
      entry?.product?.updatedAt,
      entry?.source_meta?.updated_at,
      entry?.source_meta?.cached_at,
    ]),
  );
  const directPrices = sortedEntries
    .map((entry) => asPositiveNumber(entry?.product?.price))
    .filter((value) => value != null);

  return {
    ...composed,
    merchant_id: asString(baseEntry.merchant_id || composed.merchant_id || composed.merchantId) || undefined,
    product_id:
      asString(baseEntry.product_id || composed.product_id || composed.id || composed.platform_product_id) ||
      undefined,
    sellable_item_group_id: asString(identity.sellable_item_group_id) || null,
    product_line_id: asString(identity.product_line_id) || null,
    review_family_id: asString(identity.review_family_id || identity.product_line_id) || null,
    variant_axes: asPlainObject(identity.variant_axes),
    brand:
      firstNonEmptyString(
        composed.brand,
        composed.brand_name,
        composed.vendor,
        ...sortedEntries.map((entry) =>
          firstNonEmptyString(entry?.product?.brand, entry?.product?.brand_name, entry?.product?.vendor),
        ),
      ) || undefined,
    category_paths: mergedCategoryPaths,
    image_url: firstNonEmptyString(composed.image_url, mergedImages[0]) || undefined,
    images: mergedImages.length ? mergedImages : asArray(composed.images),
    image_urls: mergedImages.length ? mergedImages : asArray(composed.image_urls),
    price: directPrices.length ? Math.min(...directPrices) : composed.price,
    offers: mergedOffers,
    default_offer_id: pickDefaultOfferId(mergedOffers, sortedEntries),
    group_members: normalizeGroupMembers(sortedEntries),
    tags: mergedTags,
    pivota_insight_summary: insightSummary,
    quality_score: qualityScore >= 0 ? qualityScore : composed.quality_score,
    browse_score: browseScore >= 0 ? browseScore : composed.browse_score,
    publish_state: publishState,
    market: resolveGroupMarket(sortedEntries, market),
    ...(noDefaultMarket()
      ? (() => {
          const info = resolveGroupMarketInfo(sortedEntries);
          if (info.conflict) return { market_state: 'conflict' };
          if (info.state) return { market_state: info.state };
          return { market_state: asString(market) ? 'scoped' : 'unstated' };
        })()
      : {}),
    updated_at: updatedAt || composed.updated_at || composed.updatedAt || null,
  };
}

function buildCatalogServingBackfillDocs(
  sourceRows = [],
  { identityRows = [], includeNonPublic = true, market, stats = null } = {},
) {
  const strict = noDefaultMarket();
  if (market === undefined) market = strict ? null : 'US';
  // Flag on: the caller's market is a SCOPE, never a label. Entries keep the market their source states (or
  // none), and a group whose stated market differs from the scope is skipped and counted, never relabelled.
  // '*' (flag on) = every market: no scope filter, each doc keeps the market its source states (or none).
  const scope = strict && asString(market) === '*' ? null : asString(market).toUpperCase() || null;
  const groupMarket = strict ? null : market;
  const counts = stats && typeof stats === 'object' ? stats : {};
  counts.market_conflict_skipped = Number(counts.market_conflict_skipped || 0);
  const conflicts = (input) => {
    if (!strict || !scope) return false;
    const stated = asString(input.market).toUpperCase();
    if (!stated || stated === scope) return false;
    counts.market_conflict_skipped += 1;
    return true;
  };
  const conflictCounters = {
    payload_column: 'market_payload_column_conflict_skipped',
    offer: 'market_offer_conflict_skipped',
    group: 'market_group_conflict_skipped',
  };
  if (strict) {
    for (const key of Object.values(conflictCounters)) counts[key] = Number(counts[key] || 0);
    counts.market_currency_conflict_skipped = Number(counts.market_currency_conflict_skipped || 0);
    counts.market_currency_group_skipped = Number(counts.market_currency_group_skipped || 0);
  }
  // Flag on: serving docs carry no currency, so a doc's prices must be in its market's currency. With the doc's
  // market resolved (stated or assumed) and priced by this gateway (currencyForBuyerRegion, the buyer-region map
  // kept identical to the backend's region_pricing), every offer price and the product price whose currency is
  // states another one is dropped and counted (market_currency_conflict_skipped); a price that states no currency
  // cannot be compared and is kept (as before), so a US doc priced without a currency field is not emptied. A group left
  // with no price by that is skipped and counted (market_currency_group_skipped). A market this gateway does not
  // price (e.g. DE) or no market at all: nothing to compare, prices kept as before.
  const keepMarketCurrencyPrices = (input) => {
    const currency = currencyForBuyerRegion(asString(input.market));
    if (!currency) return input;
    const offerCurrency = (offer) =>
      asString(offer?.currency || offer?.price?.currency || offer?.current_price?.currency).toUpperCase();
    const offers = asArray(input.offers);
    const priced = (offer) => extractOfferAmounts([offer]).length > 0;
    const mismatched = (stated) => Boolean(stated) && stated !== currency;
    const keptOffers = offers.filter((offer) => !priced(offer) || !mismatched(offerCurrency(offer)));
    let dropped = offers.length - keptOffers.length;
    const productPriced = asPositiveNumber(input.price) != null;
    const productCurrency = asString(input.currency || input.price_currency).toUpperCase();
    const keepProductPrice = productPriced && !mismatched(productCurrency);
    if (productPriced && !keepProductPrice) dropped += 1;
    if (!dropped) return input;
    counts.market_currency_conflict_skipped += dropped;
    if (!keepProductPrice && !keptOffers.some(priced)) {
      counts.market_currency_group_skipped += 1;
      return null;
    }
    const keptIds = new Set(keptOffers.map((offer) => asString(offer?.offer_id || offer?.id)).filter(Boolean));
    const out = { ...input, offers: keptOffers };
    if (productPriced && !keepProductPrice) delete out.price;
    if (asString(out.default_offer_id) && !keptIds.has(asString(out.default_offer_id))) {
      out.default_offer_id = pickDefaultOfferId(keptOffers, []);
    }
    return out;
  };
  // Flag on: a group with a market conflict (see resolveEntryMarket) is skipped and counted under any scope
  // ('*' too), never labelled by whichever entry sorts first. Set-based, so input order never changes the outcome.
  const groupConflicts = (groupEntries) => {
    if (!strict) return false;
    const { conflict } = resolveGroupMarketInfo(groupEntries);
    if (!conflict) return false;
    counts[conflictCounters[conflict]] += 1;
    return true;
  };
  const entries = buildCatalogServingBackfillEntries(sourceRows, { identityRows });
  const groups = new Map();
  for (const entry of entries) {
    const groupKey =
      asString(entry?.effective_identity?.sellable_item_group_id) || asString(entry?.source_listing_ref);
    if (!groupKey) continue;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(entry);
  }

  const docs = [];
  for (const groupEntries of groups.values()) {
    if (groupConflicts(groupEntries)) continue;
    const publicEntries = groupEntries.filter((entry) => entry.is_public);
    if (publicEntries.length > 0) {
      const input = buildCatalogServingGroupInput(publicEntries, {
        publishState: 'public',
        market: groupMarket,
      });
      if (!input || conflicts(input)) continue;
      const pricedInput = strict ? keepMarketCurrencyPrices(input) : input;
      if (!pricedInput) continue;
      docs.push(
        buildCatalogServingDoc(pricedInput, {
          publish_state: 'public',
          market: strict ? input.market : input.market || market,
        }),
      );
      continue;
    }
    if (includeNonPublic !== true) continue;
    const publishState = resolveBackfillPublishState(groupEntries);
    const input = buildCatalogServingGroupInput(groupEntries, {
      publishState,
      market: groupMarket,
    });
    if (!input || conflicts(input)) continue;
    const pricedInput = strict ? keepMarketCurrencyPrices(input) : input;
    if (!pricedInput) continue;
    docs.push(
      buildCatalogServingDoc(pricedInput, {
        publish_state: publishState,
        shadow: publishState === 'shadow',
        market: strict ? input.market : input.market || market,
      }),
    );
  }

  return docs;
}

// Pure preparation with one scoped query. No side effects on the index or
// queue. Only the drain can turn this plan into acknowledged publication.
async function strictPublicationPlan({ sourceRows, queryFn, market, includeNonPublic = true, stats }) {
  const identities = await publicationIdentities(sourceRows, queryFn);
  const offerIds = new Set();
  const canonical = sourceRows.map(row => publicationSource(row, market, offerIds));
  const docs = buildCatalogServingBackfillDocs(canonical, {
    identityRows: identities, includeNonPublic, market, stats,
  });
  requirePublicationCoverage(docs, identities);
  applyPublicationOffers(docs, canonical);
  return { docs, identityRows: identities };
}

async function buildStrictPublicationDocs(options) {
  return (await strictPublicationPlan(options)).docs;
}

async function backfillCatalogServingIndex(
  {
    limit = 500,
    brand = null,
    market,
    dryRun = false,
    refresh = false,
    includeNonPublic = true,
    queryFn,
    strictPublication = false,
  } = {},
  {
    fetchBackfillProductsFn = fetchBackfillProducts,
    identityRowsResolverFn = listLivePdpIdentityRowsForRefs,
    productIntelSummariesResolverFn = fetchCatalogServingProductIntelSummaries,
    bulkUpsertFn = bulkUpsertCatalogServingDocs,
    httpClient = axios,
    env = process.env,
  } = {},
) {
  if (market === undefined || market === null || !asString(market)) {
    if (noDefaultMarket()) {
      const error = new Error('catalog serving backfill needs an explicit market');
      error.code = 'catalog_serving_backfill_market_required';  // name a market, or '*' for every market
      throw error;
    }
    market = 'US';
  }
  let rawSourceRows = await fetchBackfillProductsFn({
    limit,
    brandFilter: brand,
    ...(typeof queryFn === 'function' ? { queryFn } : {}),
  });
  const publishing = strictPublication === true;
  const backfillStats = {};
  let identityRows, docs;
  if (publishing) {
    // Optional KB results are scoped by product ID alone. Keep them outside
    // the strict writer so they cannot import a different seller's summary.
    ({ docs, identityRows } = await strictPublicationPlan({
      sourceRows: rawSourceRows, queryFn, market, includeNonPublic, stats: backfillStats,
    }));
  } else {
    if (typeof queryFn === 'function' && rawSourceRows.length > 0) {
      try {
        const eligibleSet = await fetchCatalogServingEligibleSourceSet(queryFn);
        rawSourceRows = hydrateCatalogServingSourceRowsWithEligibility(rawSourceRows, eligibleSet);
      } catch (err) {
        logger.error(
          {
            event: 'catalog_serving_index_pipeline_state_hydration_failed',
            error: err?.message || String(err),
          },
          'catalog serving index pipeline state hydration failed',
        );
      }
    }
    const sourceRows = await hydrateCatalogServingSourceRowsWithProductIntel(rawSourceRows, {
      queryFn, env, productIntelSummariesResolverFn,
    });
    identityRows = await identityRowsResolverFn({
      sourceListingRefs: uniqStrings(sourceRows.map((row) =>
        buildSourceListingRef({ merchantId: row?.merchant_id, productId: row?.product_id }),
      ), 5000),
      ...(typeof queryFn === 'function' ? { queryFn } : {}),
    });
    docs = buildCatalogServingBackfillDocs(sourceRows, { identityRows, includeNonPublic, market, stats: backfillStats });
  }
  const publishStateBreakdown = docs.reduce((acc, doc) => {
    const key = asString(doc?.publish_state) || 'unknown';
    acc[key] = Number(acc[key] || 0) + 1;
    return acc;
  }, {});

  const writeResult =
    dryRun === true
      ? {
          indexed: 0,
          source: 'dry_run',
        }
      : await bulkUpsertFn(docs, { httpClient, env, refresh });

  if (publishing && !dryRun &&
      (writeResult?.source !== 'opensearch_compatible' || writeResult.indexed !== docs.length)) {
    throw new Error('Catalog publication write count mismatch');
  }

  return {
    dry_run: dryRun === true,
    source_rows_scanned: rawSourceRows.length,
    live_identity_rows: identityRows.length,
    docs_built: docs.length,
    public_docs_built: Number(publishStateBreakdown.public || 0),
    non_public_docs_built:
      Number(publishStateBreakdown.shadow || 0) + Number(publishStateBreakdown.eligible || 0),
    publish_state_breakdown: publishStateBreakdown,
    ...(noDefaultMarket()
      ? {
          market_conflict_skipped: Number(backfillStats.market_conflict_skipped || 0),
          market_group_conflict_skipped: Number(backfillStats.market_group_conflict_skipped || 0),
          market_offer_conflict_skipped: Number(backfillStats.market_offer_conflict_skipped || 0),
          market_payload_column_conflict_skipped: Number(backfillStats.market_payload_column_conflict_skipped || 0),
          market_currency_conflict_skipped: Number(backfillStats.market_currency_conflict_skipped || 0),
          market_currency_group_skipped: Number(backfillStats.market_currency_group_skipped || 0),
        }
      : {}),
    // Publication workers retain only these stable membership pointers. They
    // are enough to repair an old grouped document when a source listing moves
    // to another sellable-item group, without persisting the full document.
    document_memberships: docs.map((doc) => ({
      doc_id: asString(doc?.doc_id),
      source_refs: publishing ? doc.source_refs : uniqStrings(doc?.source_refs || [], 5000),
    })).filter((entry) => entry.doc_id && entry.source_refs.length > 0),
    ...writeResult,
  };
}

// OpenSearch defaults to INT64_MIN for missing dates on descending sorts.
// JSON.parse rounds it beyond the signed 64-bit range, breaking search_after.
// Year 0001 in epoch milliseconds stays exact through the JS cursor round trip.
const MISSING_UPDATED_AT = -62135596800000;

function buildCatalogServingSearchSort(sort = 'popular') {
  if (sort === 'price_desc') {
    return [
      { price_max: 'desc' },
      { updated_at: { order: 'desc', missing: MISSING_UPDATED_AT } },
      { sellable_item_group_id: 'asc' },
    ];
  }
  if (sort === 'price_asc') {
    return [
      { price_min: 'asc' },
      { updated_at: { order: 'desc', missing: MISSING_UPDATED_AT } },
      { sellable_item_group_id: 'asc' },
    ];
  }
  return [
    { browse_score: 'desc' },
    { updated_at: { order: 'desc', missing: MISSING_UPDATED_AT } },
    { sellable_item_group_id: 'asc' },
  ];
}

function encodeCatalogServingCursor(searchAfterValues = []) {
  if (!Array.isArray(searchAfterValues) || searchAfterValues.length < 1) return null;
  return encodeBase64UrlJson({ search_after: searchAfterValues });
}

function decodeCatalogServingCursor(rawCursor) {
  if (!asString(rawCursor)) return null;
  const decoded = decodeBase64UrlJson(rawCursor);
  return Array.isArray(decoded?.search_after) ? decoded.search_after : null;
}

// Offline comparison only. Keep the qualifier and identifier text intact.
// A general stop-word list would remove product names and constraints alike.
function comparisonProductClauses(text) {
  const none = [{ match_none: {} }];
  if (text.length > 512 || !/[\p{L}\p{N}]/u.test(text)) return none;
  // AND retrieval cannot safely express negation or price bounds.
  if (/[<>≤≥$€£¥]|(?:^|\s)-[\p{L}\p{N}]|\b(?:not|without|except|exclude|excluding)\b|\b(?:under|over|below|above)\s*\d/iu.test(text)) {
    return none;
  }
  // Only trim request framing at the edges of a multiword product. Preserve
  // short or ambiguous literal names such as "Zorvella Please" and "Please Please Quiltra".
  const core = text
    .replace(/^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|please,?\s+)(?:find(?:\s+me)?|show\s+me|search\s+for)\s+/i, '')
    .replace(/(?:,\s*|\s+)please[.!?]*$/i, '')
    .trim();
  const words = core.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
  if (!words.length || /^please[.!?]*$/i.test(core)) return none;
  const query = words.length >= 2 && !/\bplease\b/i.test(core) ? core : text;

  // The publisher includes the brand and category in facet_tokens. These
  // fields must share an analyzer. Summaries cannot supply identity terms.
  const clauses = [{
    multi_match: { query, fields: ['title', 'facet_tokens'], type: 'cross_fields', operator: 'and' },
  }];
  // Keep explicit codes and ratios together in the title. Facets may carry
  // unrelated numbers, for example a 1/24 model in a 32-piece collection.
  const anchors = query.match(/#[\p{N}][\p{L}\p{N}-]*(?:\s+\p{L}[\p{L}\p{N}-]*)?|\d+\s*\/\s*\d+/gu) || [];
  if (anchors.length > 4) return none;
  // "Or" can be a literal part of a compatibility title. Require the whole
  // title phrase rather than searching either side independently.
  if (/\bor\b/i.test(query)) return [...clauses, { match_phrase: { title: query } }];
  for (const anchor of anchors) clauses.push({ match_phrase: { title: anchor } });
  return clauses;
}

function buildCatalogServingSearchBody({
  query_text = '',
  brand_names = [],
  categories = [],
  market = 'US',
  limit = 24,
  cursor = null,
  sort = 'popular',
} = {}, { requireAllProductTerms = false } = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit || 24) || 24, 100));
  const filter = [
    { term: { publish_state: 'public' } },
    { term: { market: asString(market || 'US') || 'US' } },
  ];
  const must = [];
  const brandTerms = uniqStrings(brand_names, 12);
  const categoryTerms = uniqStrings(categories, 12);
  const queryText = asString(query_text);

  if (brandTerms.length) {
    filter.push({ terms: { brand_name: brandTerms } });
  }
  if (categoryTerms.length) {
    filter.push({ terms: { category_paths: categoryTerms } });
  }
  if (requireAllProductTerms === true && typeof query_text !== 'string') {
    must.push({ match_none: {} });
  } else if (queryText && requireAllProductTerms === true) {
    must.push(...comparisonProductClauses(queryText));
  } else if (queryText) {
    must.push({
      multi_match: {
        query: queryText,
        fields: ['title^4', 'subtitle^2', 'brand_name^3', 'facet_tokens^2', 'pivota_insight_summary'],
        type: 'best_fields',
      },
    });
  }

  const body = {
    size: safeLimit,
    track_total_hits: false,
    query: {
      bool: {
        ...(must.length ? { must } : { must: [{ match_all: {} }] }),
        filter,
      },
    },
    sort: buildCatalogServingSearchSort(sort),
  };
  const searchAfter = decodeCatalogServingCursor(cursor);
  if (searchAfter) {
    // A cursor issued by an earlier reader may already contain rounded INT64_MIN.
    if (searchAfter[1] === -(2 ** 63)) searchAfter[1] = MISSING_UPDATED_AT;
    body.search_after = searchAfter;
  }
  return body;
}

function normalizeLocalCatalogSearchToken(value) {
  return asString(value)
    .toLowerCase()
    .normalize('NFKC')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildLocalCatalogSearchBlob(doc = {}) {
  return normalizeLocalCatalogSearchToken(
    [
      doc.title,
      doc.subtitle,
      doc.brand_name,
      ...(Array.isArray(doc.category_paths) ? doc.category_paths : []),
      ...(Array.isArray(doc.facet_tokens) ? doc.facet_tokens : []),
      doc.pivota_insight_summary,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function getCatalogServingLocalSortSpec(sort = 'popular') {
  if (sort === 'price_desc') {
    return [
      { key: 'price_max', direction: 'desc', type: 'number' },
      { key: 'updated_at', direction: 'desc', type: 'date' },
      { key: 'sellable_item_group_id', direction: 'asc', type: 'string' },
    ];
  }
  if (sort === 'price_asc') {
    return [
      { key: 'price_min', direction: 'asc', type: 'number' },
      { key: 'updated_at', direction: 'desc', type: 'date' },
      { key: 'sellable_item_group_id', direction: 'asc', type: 'string' },
    ];
  }
  return [
    { key: 'browse_score', direction: 'desc', type: 'number' },
    { key: 'updated_at', direction: 'desc', type: 'date' },
    { key: 'sellable_item_group_id', direction: 'asc', type: 'string' },
  ];
}

function getCatalogServingLocalSortTuple(doc = {}, sort = 'popular') {
  const sortSpec = getCatalogServingLocalSortSpec(sort);
  return sortSpec.map((item) => {
    const rawValue =
      item.key === 'sellable_item_group_id'
        ? asString(doc.sellable_item_group_id || doc.doc_id)
        : doc?.[item.key];
    if (item.type === 'number') {
      return Number.isFinite(Number(rawValue)) ? Number(rawValue) : Number.NEGATIVE_INFINITY;
    }
    if (item.type === 'date') {
      const ms = Date.parse(asString(rawValue));
      return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
    }
    return asString(rawValue);
  });
}

function compareCatalogServingLocalSortTuples(left = [], right = [], sort = 'popular') {
  const sortSpec = getCatalogServingLocalSortSpec(sort);
  for (let index = 0; index < sortSpec.length; index += 1) {
    const spec = sortSpec[index];
    const leftValue = left[index];
    const rightValue = right[index];
    if (leftValue === rightValue) continue;
    if (spec.direction === 'desc') {
      return leftValue > rightValue ? -1 : 1;
    }
    return leftValue < rightValue ? -1 : 1;
  }
  return 0;
}

function filterLocalCatalogServingDocs(docs = [], params = {}) {
  const market = asString(params.market || 'US') || 'US';
  const brandTerms = uniqStrings((Array.isArray(params.brand_names) ? params.brand_names : []).map(normalizeLocalCatalogSearchToken), 24);
  const categoryTerms = uniqStrings((Array.isArray(params.categories) ? params.categories : []).map(normalizeLocalCatalogSearchToken), 24);
  const queryTokens = uniqStrings(normalizeLocalCatalogSearchToken(params.query_text).split(/\s+/g).filter(Boolean), 16);

  return asArray(docs).filter((doc) => {
    if (asString(doc.publish_state).toLowerCase() !== 'public') return false;
    // A doc with no stated market matches no market query (flag on); off: it was read as US.
    const docMarket = noDefaultMarket() ? asString(doc.market) : asString(doc.market || 'US');
    if (!docMarket || docMarket.toUpperCase() !== market.toUpperCase()) return false;
    if (brandTerms.length) {
      const brandName = normalizeLocalCatalogSearchToken(doc.brand_name);
      if (!brandTerms.includes(brandName)) return false;
    }
    if (categoryTerms.length) {
      const categories = (Array.isArray(doc.category_paths) ? doc.category_paths : []).map(normalizeLocalCatalogSearchToken);
      if (!categoryTerms.some((term) => categories.includes(term))) return false;
    }
    if (!queryTokens.length) return true;
    const blob = buildLocalCatalogSearchBlob(doc);
    return queryTokens.every((token) => blob.includes(token));
  });
}

// Never issue a pagination cursor into an incomplete result. Even a successful
// HTTP response can contain a timeout, a failed shard or a malformed hit.
function completeSearchHits(data, body) {
  const shards = data?._shards;
  const hits = data?.hits?.hits;
  if (data?.timed_out !== false || data.error || data.terminated_early
      || !Number.isSafeInteger(shards?.total) || shards.total < 1
      || shards.failed !== 0 || shards.successful !== shards.total
      || (shards.failures != null && (!Array.isArray(shards.failures) || shards.failures.length))
      || !Array.isArray(hits) || hits.length > body.size) {
    throw new Error('Catalog search returned an incomplete response');
  }
  const market = body.query.bool.filter.find((entry) => entry.term?.market)?.term.market;
  const seen = new Set();
  for (const hit of hits) {
    const doc = hit?._source;
    if (!doc || typeof hit._id !== 'string' || !hit._id.trim() || hit._id !== doc.doc_id
        || doc.publish_state !== 'public' || doc.market !== market || seen.has(hit._id)
        || !Array.isArray(hit.sort) || hit.sort.length !== body.sort.length
        || !hit.sort.every((part) => part === null || typeof part === 'string' || Number.isFinite(part))) {
      throw new Error('Catalog search returned an invalid or out-of-scope hit');
    }
    seen.add(hit._id);
  }
  return hits;
}

async function searchCatalogServingIndex(params = {}, {
  httpClient = axios,
  env = process.env,
  queryFn,
  fetchBackfillProductsFn = fetchBackfillProducts,
  identityRowsResolverFn = listLivePdpIdentityRowsForRefs,
  productIntelSummariesResolverFn = fetchCatalogServingProductIntelSummaries,
  allowLocalShadow = false,
  requireAllProductTerms = false,
  // When true, filter local shadow results to only serving_eligible=TRUE products
  // (as determined by index_pipeline_state). Requires migrations 098+099 to be applied.
  servingEligibleOnly = false,
} = {}) {
  const config = getCatalogServingIndexConfig(env);
  if (!config.enabled) {
    if (!allowLocalShadow || !canUseLocalCatalogServingSearch(env)) {
      return {
        items: [],
        cursor_info: {
          next_cursor: null,
          has_next_page: false,
          serving_mode: 'exhaustive',
        },
        source: 'disabled',
      };
    }

    const localScanLimit = Math.max(
      50,
      Math.min(
        Number(params.local_scan_limit || env.CATALOG_SERVING_LOCAL_SCAN_LIMIT || 0) || 1000,
        5000,
      ),
    );
    const brandFilter =
      Array.isArray(params.brand_names) && params.brand_names.length === 1
        ? params.brand_names[0]
        : null;
    const sourceRows = await fetchBackfillProductsFn({
      limit: localScanLimit,
      brandFilter,
      ...(typeof queryFn === 'function' ? { queryFn } : {}),
    });

    // When serving_eligible_only is active, pre-filter sourceRows to products
    // that have serving_eligible=TRUE in index_pipeline_state. Uses a JOIN
    // through catalog_products to resolve content_key → (merchant_id, source_product_id).
    // Falls back to no filter if index_pipeline_state isn't available yet.
    if (servingEligibleOnly && typeof queryFn === 'function' && sourceRows.length > 0) {
      try {
        const eligibleSet = await fetchCatalogServingEligibleSourceSet(queryFn);
        const filtered = hydrateCatalogServingSourceRowsWithEligibility(sourceRows, eligibleSet, {
          filterToEligible: true,
        });
        sourceRows.length = 0;
        for (const row of filtered) sourceRows.push(row);
      } catch (err) {
        const failOpen = catalogServingFailOpenOnIpsMiss(env);
        logger.error(
          {
            event: 'catalog_serving_index_pipeline_state_query_failed',
            error: err?.message || String(err),
            fail_open: failOpen,
          },
          'catalog serving index pipeline state query failed',
        );
        if (!failOpen) {
          sourceRows.length = 0;
        }
      }
    }
    const effectiveSourceRows = await hydrateCatalogServingSourceRowsWithProductIntel(sourceRows, {
      queryFn,
      env,
      productIntelSummariesResolverFn,
    });
    const sourceListingRefs = uniqStrings(
      effectiveSourceRows.map((row) =>
        buildSourceListingRef({
          merchantId: row?.merchant_id,
          productId: row?.product_id,
        }),
      ),
      5000,
    );
    const identityRows = await identityRowsResolverFn({
      sourceListingRefs,
      ...(typeof queryFn === 'function' ? { queryFn } : {}),
    });
    const docs = buildCatalogServingBackfillDocs(effectiveSourceRows, {
      identityRows,
      includeNonPublic: false,
      market: asString(params.market || 'US') || 'US',
    });
    const filteredDocs = filterLocalCatalogServingDocs(docs, params);
    const sort = asString(params.sort || 'popular') || 'popular';
    const sortedDocs = [...filteredDocs].sort((left, right) =>
      compareCatalogServingLocalSortTuples(
        getCatalogServingLocalSortTuple(left, sort),
        getCatalogServingLocalSortTuple(right, sort),
        sort,
      ),
    );
    const searchAfter = decodeCatalogServingCursor(params.cursor);
    const slicedDocs = searchAfter
      ? sortedDocs.filter(
          (doc) =>
            compareCatalogServingLocalSortTuples(
              getCatalogServingLocalSortTuple(doc, sort),
              searchAfter,
              sort,
            ) > 0,
        )
      : sortedDocs;
    const size = Math.max(1, Math.min(Number(params.limit || 24) || 24, 100));
    const items = slicedDocs.slice(0, size);
    const hasNextPage = slicedDocs.length > items.length;
    const nextCursor =
      hasNextPage && items.length
        ? encodeCatalogServingCursor(getCatalogServingLocalSortTuple(items[items.length - 1], sort))
        : null;

    return {
      items,
      cursor_info: {
        next_cursor: nextCursor,
        has_next_page: Boolean(nextCursor),
        serving_mode: 'exhaustive',
      },
      source: 'local_shadow',
    };
  }

  const body = buildCatalogServingSearchBody(params, { requireAllProductTerms });
  const timeoutMs = Math.max(100, Math.min(Number(params.timeout_ms || 0) || 800, 5000));
  const response = await httpClient.post(
    `${config.base_url}/${encodeURIComponent(config.index_name)}/_search`,
    body,
    {
      timeout: timeoutMs,
      maxRedirects: 0,
      params: { allow_partial_search_results: false },
      headers: {
        'Content-Type': 'application/json',
        ...(config.api_key ? { Authorization: `ApiKey ${config.api_key}` } : {}),
      },
    },
  );
  if (response?.status !== 200) throw new Error('Catalog search returned an incomplete response');
  const hits = completeSearchHits(response?.data, body);
  const lastSort = Array.isArray(hits[hits.length - 1]?.sort) ? hits[hits.length - 1].sort : null;
  const nextCursor = hits.length >= Number(body.size || 0) && lastSort
    ? encodeCatalogServingCursor(lastSort)
    : null;

  return {
    items: hits.map((hit) => hit?._source).filter(Boolean),
    cursor_info: {
      next_cursor: nextCursor,
      has_next_page: Boolean(nextCursor),
      serving_mode: 'exhaustive',
    },
    source: 'opensearch_compatible',
    raw: response?.data || null,
  };
}

async function bulkUpsertCatalogServingDocs(docs = [], { httpClient = axios, env = process.env, refresh = false } = {}) {
  const config = getCatalogServingIndexConfig(env);
  // A drain-managed index must never accept an unconditional CLI or admin
  // overwrite. Dry runs never enter this writer.
  if (isTruthyEnvFlag(env.CATALOG_SERVING_INDEX_DRAIN_ONLY)) {
    throw new Error('Catalog direct writes are disabled for a drain-managed index');
  }
  if (!config.enabled) {
    return {
      indexed: 0,
      source: 'disabled',
    };
  }

  if (!Array.isArray(docs)) throw new Error('Catalog bulk write requires an array of documents');
  const ids = new Set();
  const normalizedDocs = docs.map((doc) => {
    const id = doc?.doc_id;
    if (typeof id !== 'string' || !id.trim() || id !== id.trim() || ids.has(id)) {
      throw new Error('Catalog bulk write requires distinct valid document IDs');
    }
    ids.add(id);
    return { ...doc };
  });

  if (!normalizedDocs.length) {
    return {
      indexed: 0,
      source: 'opensearch_compatible',
    };
  }

  const lines = [];
  for (const doc of normalizedDocs) {
    lines.push(JSON.stringify({ index: { _index: config.index_name, _id: doc.doc_id } }));
    lines.push(JSON.stringify(doc));
  }
  const body = `${lines.join('\n')}\n`;

  const response = await httpClient.post(
    `${config.base_url}/_bulk${refresh ? '?refresh=true' : ''}`,
    body,
    {
      timeout: 30000,
      maxRedirects: 0,
      headers: {
        'Content-Type': 'application/x-ndjson',
        ...(config.api_key ? { Authorization: `ApiKey ${config.api_key}` } : {}),
      },
    },
  );

  // Bulk returns receipts in submission order. The target can be a write
  // alias, so its concrete index name can differ from the configured name.
  const data = response?.data;
  if (response?.status !== 200 || data?.errors !== false || data.error || !Array.isArray(data.items)
      || data.items.length !== normalizedDocs.length) {
    throw new Error('Catalog bulk write returned an incomplete response');
  }
  const concreteIndex = data.items[0]?.index?._index;
  for (const [i, item] of data.items.entries()) {
    const receipt = item?.index;
    if (!receipt || Object.keys(item).length !== 1 || receipt.error
        || typeof concreteIndex !== 'string' || !concreteIndex.trim() || receipt._index !== concreteIndex
        || ![200, 201].includes(receipt.status) || receipt._id !== normalizedDocs[i].doc_id
        || receipt.result !== (receipt.status === 201 ? 'created' : 'updated')
        || receipt._shards?.failed !== 0
        || !Number.isSafeInteger(receipt._shards.successful) || receipt._shards.successful < 1) {
      throw new Error('Catalog bulk write returned an invalid item receipt');
    }
  }

  return {
    indexed: normalizedDocs.length,
    source: 'opensearch_compatible',
    raw: response?.data || null,
  };
}

module.exports = {
  buildStrictPublicationDocs,
  backfillCatalogServingIndex,
  buildCatalogServingBackfillDocs,
  buildCatalogServingDoc,
  buildCatalogServingSearchBody,
  bulkUpsertCatalogServingDocs,
  decodeCatalogServingCursor,
  encodeCatalogServingCursor,
  fetchCatalogServingProductIntelSummaries,
  getCatalogServingIndexConfig,
  canUseLocalCatalogServingSearch,
  canSearchCatalogServingIndex,
  isCatalogServingIndexEnabled,
  searchCatalogServingIndex,
  _internals: {
    buildLocalCatalogSearchBlob,
    buildCatalogServingBackfillEntries,
    buildCatalogServingGroupInput,
    buildCatalogServingPivotaInsightFromKbRow,
    chunkArray,
    compareCatalogServingLocalSortTuples,
    filterLocalCatalogServingDocs,
    getCatalogServingLocalSortTuple,
    fetchCatalogServingEligibleSourceSet,
    hydrateCatalogServingSourceRowsWithEligibility,
    hydrateCatalogServingSourceRowsWithProductIntel,
    markCatalogServingSourceRowEligible,
    catalogServingFailOpenOnIpsMiss,
    catalogServingPublicDocRequiresEligibility,
    resolveBackfillPublishState,
    sortCatalogServingEntries,
  },
};
