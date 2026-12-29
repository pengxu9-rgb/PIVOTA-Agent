'use strict';

// Default-off direct catalog + unlinked external seed reader for discoveryFeed.js
// (merchpaz_architecture_review_2026_12_25.md §B & §C).
//
// Reads directly from local Postgres (`catalog_products` + `catalog_offers` + unlinked
// `external_product_seeds`) with bounded sequential `queryWithBudget` calls so
// discovery feed browse queries (including Singapore browse and warm-up queries)
// do NOT loop over HTTP through `/agent/v1/products/search`, `/agent/shop/v1/invoke`,
// or the legacy search handler, and do NOT depend on `catalogServingIndex`.
//
// Invariants:
//   - Default-off behind `DISCOVERY_FEED_DIRECT_READ_ENABLED=1` (read per call from env).
//   - Optional serving-index bypass behind `DISCOVERY_FEED_SKIP_SERVING_INDEX=1`.
//   - Strict market/currency scoping via `servedMarkets.js` + `buyerMarket.js` +
//     `seedSearchOfferScope.js` (unpriceable/ambiguous markets fail closed; mismatched
//     currencies are rejected in both SQL and JS).
//   - Active seller & suppression gates via `activeCatalogSourceSql.js` and explicit
//     suppression/unavailability exclusions (in both SQL and JS).
//   - Never mints the sentinel external-seed merchant bucket (ADR-009 ratchet stays at 0).
//   - Never throws on DB timeouts/errors; returns degraded empty results with `complete: false`.

const { queryWithBudget: defaultQueryWithBudget } = require('../db');
const { activeCatalogProductSourceWhere, externalSeedUnavailableWhere } = require('./activeCatalogSourceSql');
const { OFFER_AVAILABILITY_TIER_SQL, isUnavailableAvailabilityText } = require('./offerAvailabilitySql');
const { seedCurrencySql, seedProjectedOfferCurrencyGuardSql } = require('./seedSearchOfferScope');
const { resolveServingCurrency } = require('./buyerMarket');
const { servedMarkets } = require('./servedMarkets');
const { IDENTITY_ACCENTED, IDENTITY_FOLDED } = require('./canonicalSearchQualitySql');
const { isTestMerchantId, TEST_STORE_DOMAIN_PREFIXES } = require('./testMerchantPolicy');
const { PRICE_READ_AT } = require('./searchOldPrice');
const { isoOrNull } = require('./listPriceTiers');

const DIRECT_READ_ENABLED_FLAG = 'DISCOVERY_FEED_DIRECT_READ_ENABLED';
const SKIP_SERVING_INDEX_FLAG = 'DISCOVERY_FEED_SKIP_SERVING_INDEX';
const DIRECT_READ_BUDGET_MS_FLAG = 'DISCOVERY_FEED_DIRECT_READ_BUDGET_MS';
const DIRECT_READ_ENGINE = 'discovery_feed_direct_read_v1';

const DEFAULT_BUDGET_MS = 1500;
const MIN_BUDGET_MS = 100;
const MAX_BUDGET_MS = 10000;
const MIN_REMAINING_BUDGET_MS = 50;
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 120;
const CANDIDATE_MULTIPLIER = 3;
const CANDIDATE_MIN = 40;
const CANDIDATE_MAX = 180;
const MAX_QUERY_STRINGS = 4;
const MAX_TOKENS_PER_QUERY = 12;

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

// Generic browse/warm-up words that should not prevent matching real titles
// (e.g., "beauty skincare serum" must match "Hydrating Niacinamide Serum").
const BROWSE_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'is', 'are', 'for', 'with',
  'beauty', 'skincare', 'skin', 'care', 'cosmetic', 'cosmetics', 'product', 'products', 'item', 'items',
  'daily', 'gentle', 'best', 'good', 'top', 'popular', 'new', 'face', 'facial',
]);

const SPELLING_FOLD = Object.freeze({
  moisturiser: 'moisturizer',
  moisturisers: 'moisturizer',
  colour: 'color',
  colours: 'color',
  odour: 'odor',
  flavour: 'flavor',
  creme: 'cream',
});

function isTrueFlag(raw) {
  return TRUE_FLAG_VALUES.has(String(raw ?? '').trim().toLowerCase());
}

function isDiscoveryFeedDirectReadEnabled(env = process.env) {
  return isTrueFlag(env?.[DIRECT_READ_ENABLED_FLAG]);
}

function isDiscoveryFeedSkipServingIndexEnabled(env = process.env) {
  return isTrueFlag(env?.[SKIP_SERVING_INDEX_FLAG]);
}

function shouldSkipDiscoveryServingIndex(env = process.env) {
  return isDiscoveryFeedSkipServingIndexEnabled(env) || isDiscoveryFeedDirectReadEnabled(env);
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function getDiscoveryFeedDirectReadBudgetMs(env = process.env) {
  return clampInt(env?.[DIRECT_READ_BUDGET_MS_FLAG], DEFAULT_BUDGET_MS, MIN_BUDGET_MS, MAX_BUDGET_MS);
}

function foldText(raw) {
  const folded = Array.from(String(raw || '').normalize('NFC').replace(/[·•]/g, ''))
    .map((ch) => {
      const at = IDENTITY_ACCENTED.indexOf(ch);
      return at === -1 ? ch : IDENTITY_FOLDED[at];
    })
    .join('');
  return folded.toLowerCase().replace(/[^\p{L}\p{Nd}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function singularize(word) {
  const w = SPELLING_FOLD[word] || word;
  if (w.length <= 3) return w;
  if (/(?:sh|ch|ss|x|z)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function extractQuerySpec(queriesInput = []) {
  const rawList = (Array.isArray(queriesInput) ? queriesInput : [queriesInput])
    .map((q) => String(q || '').trim())
    .filter(Boolean)
    .slice(0, MAX_QUERY_STRINGS);

  const normalizedPhrases = [];
  const tokenSet = new Set();
  for (const raw of rawList) {
    const folded = foldText(raw);
    if (!folded) continue;
    if (!normalizedPhrases.includes(folded)) normalizedPhrases.push(folded);
    const words = folded.split(' ').filter(Boolean).slice(0, MAX_TOKENS_PER_QUERY);
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i];
      if (BROWSE_STOP_WORDS.has(word)) continue;
      if (word.length === 1) {
        if (/^(?:vitamin|vit)$/.test(words[i - 1] || '')) tokenSet.add(`vitamin ${word}`);
        continue;
      }
      tokenSet.add(singularize(word));
    }
  }
  const tokens = [...tokenSet].slice(0, MAX_TOKENS_PER_QUERY);
  return {
    rawQueries: rawList,
    phrases: normalizedPhrases,
    tokens,
    hasFilterTokens: tokens.length > 0,
  };
}

function normalizeScopeList(values, maxItems = 12) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const value of values) {
    const folded = foldText(value);
    if (!folded || out.includes(folded)) continue;
    out.push(folded);
    if (out.length >= maxItems) break;
  }
  return out;
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isUnavailableBlocker(obj) {
  if (!isObject(obj)) return false;
  const sourceUnavail = isObject(obj.source_unavailable_v1) ? obj.source_unavailable_v1 : null;
  const blocker = isObject(obj.transaction_readiness_blocker_v1) ? obj.transaction_readiness_blocker_v1 : null;
  if (
    sourceUnavail &&
    (String(sourceUnavail.status || '').trim().toLowerCase() === 'source_unavailable' ||
      String(sourceUnavail.contract_version || '').trim() === 'external_seed.source_unavailable.v1')
  ) {
    return true;
  }
  if (
    blocker &&
    (String(blocker.status || '').trim().toLowerCase() === 'source_unavailable' ||
      String(blocker.contract_version || '').trim() === 'external_seed.source_unavailable.v1')
  ) {
    return true;
  }
  return false;
}

function isAllowedSeedTool(rawTool) {
  if (rawTool === undefined || rawTool === null) return true;
  const t = String(rawTool).trim().toLowerCase();
  return t === '' || t === '*' || t === 'discovery_feed' || t === 'creator_agents' || t === 'shopping_agent';
}

function hasDemoDomainPrefix(rawHostOrUrl) {
  const s = String(rawHostOrUrl ?? '').trim().toLowerCase();
  if (!s) return false;
  const stripped = s.replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '');
  return TEST_STORE_DOMAIN_PREFIXES.some((prefix) => stripped.startsWith(String(prefix).toLowerCase()));
}

function isSeedSuppressed(row, seedData, snapshot) {
  if (!isAllowedSeedTool(row?.tool ?? seedData?.tool ?? snapshot?.tool)) return true;
  if (row?.status !== undefined && row?.status !== null) {
    const status = String(row.status).trim().toLowerCase();
    if (status && status !== 'active') return true;
  }
  if (row?.suppressed_at) return true;
  const topFlag = seedData?.suppression_flags?.exclude_from_recall;
  const recallFlag = seedData?.derived?.recall?.suppression_flags?.exclude_from_recall;
  if (String(topFlag ?? '').trim().toLowerCase() === 'true' || topFlag === true) return true;
  if (String(recallFlag ?? '').trim().toLowerCase() === 'true' || recallFlag === true) return true;
  if (isUnavailableBlocker(seedData) || isUnavailableBlocker(snapshot)) return true;
  return false;
}

function isCatalogRowSuppressedOrInactive(row) {
  if (!row || typeof row !== 'object') return true;
  if (row.suppressed_at) return true;
  if (row.sync_status !== undefined && row.sync_status !== null) {
    const syncStatus = String(row.sync_status).trim().toLowerCase();
    if (syncStatus && syncStatus !== 'live') return true;
  }
  if (row.merchant_status !== undefined && row.merchant_status !== null) {
    const merchantStatus = String(row.merchant_status).trim().toLowerCase();
    if (merchantStatus && merchantStatus !== 'active' && merchantStatus !== 'observed') return true;
  }
  if (row.serving_eligible === false) return true;
  const payload = isObject(row.product_payload) ? row.product_payload : null;
  if (payload && String(row.platform || '').trim().toLowerCase() === 'external_seed' && isUnavailableBlocker(payload)) {
    return true;
  }
  return false;
}

function resolveSeedAgreedCurrency(row, seedData, snapshot) {
  const column = String(row?.price_currency ?? '').trim().toUpperCase();
  const page = String(snapshot?.price_currency ?? '').trim().toUpperCase();
  if (column && page) {
    return column === page ? column : '';
  }
  if (page) return page;
  if (column) {
    if (row?.seed_data != null && !isObject(row.seed_data)) return '';
    if (seedData?.snapshot != null && !isObject(seedData.snapshot)) return '';
    return column;
  }
  // If row already carries SQL-computed `currency` (e.g. from seedCurrencySql), trust it only when
  // column/snapshot didn't contradict above.
  const precomputed = String(row?.currency ?? '').trim().toUpperCase();
  return precomputed;
}

function parsePositivePrice(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function resolveInStockFlag(availability, inventoryQuantity) {
  if (typeof availability === 'string' && isUnavailableAvailabilityText(availability)) {
    return false;
  }
  if (inventoryQuantity !== null && inventoryQuantity !== undefined && String(inventoryQuantity).trim() !== '') {
    const qty = Number(inventoryQuantity);
    if (Number.isFinite(qty)) return qty > 0;
  }
  if (typeof availability === 'string') {
    const norm = availability.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm === 'instock' || norm === 'available' || norm === 'true') return true;
  }
  return null;
}

function isTimeoutError(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  return (
    code === 'DB_BUDGET_QUERY_TIMEOUT' ||
    code === 'DB_BUDGET_ACQUIRE_TIMEOUT' ||
    code === '57014' ||
    code === 'ETIMEDOUT' ||
    /timeout/i.test(String(err?.message || ''))
  );
}

function classifyDbFailureReason(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  if (code === 'NO_DATABASE') return 'missing_database';
  if (isTimeoutError(err)) return 'timeout';
  return 'query_error';
}

function buildCatalogDirectQuery({
  querySpec,
  markets,
  currency,
  brandScope,
  categoryScope,
  candidateLimit,
  includePriceCheckedAt = true,
  includeCatalogSkus = true,
  env,
}) {
  const params = [];
  const bind = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  const marketsBind = bind(markets);
  const currencyBind = bind(currency);
  const seedCurrencyGuard = seedProjectedOfferCurrencyGuardSql('o', 'p.product_key', {
    onlyCurrency: currencyBind,
    env,
  });

  const whereClauses = [
    'p.suppressed_at IS NULL',
    "coalesce(p.sync_status, 'live') = 'live'",
    activeCatalogProductSourceWhere('p', 'm'),
    `NOT EXISTS (
      SELECT 1 FROM external_product_seeds eps_att
      WHERE (eps_att.attached_product_key = p.product_key OR eps_att.external_product_id = p.source_product_id)
        AND (
          lower(coalesce(eps_att.seed_data#>>'{source_unavailable_v1,status}', '')) = 'source_unavailable'
          OR coalesce(eps_att.seed_data#>>'{source_unavailable_v1,contract_version}', '') = 'external_seed.source_unavailable.v1'
          OR lower(coalesce(eps_att.seed_data#>>'{transaction_readiness_blocker_v1,status}', '')) = 'source_unavailable'
          OR coalesce(eps_att.seed_data#>>'{transaction_readiness_blocker_v1,contract_version}', '') = 'external_seed.source_unavailable.v1'
          OR lower(coalesce(eps_att.seed_data#>>'{snapshot,source_unavailable_v1,status}', '')) = 'source_unavailable'
          OR coalesce(eps_att.seed_data#>>'{snapshot,source_unavailable_v1,contract_version}', '') = 'external_seed.source_unavailable.v1'
          OR lower(coalesce(eps_att.seed_data#>>'{snapshot,transaction_readiness_blocker_v1,status}', '')) = 'source_unavailable'
          OR coalesce(eps_att.seed_data#>>'{snapshot,transaction_readiness_blocker_v1,contract_version}', '') = 'external_seed.source_unavailable.v1'
        )
    )`,
    `(
      COALESCE(p.platform, '') <> 'external_seed'
      OR (p.recall_market IS NULL OR upper(p.recall_market) = ANY(${marketsBind}::text[]))
      OR EXISTS (
        SELECT 1 FROM external_product_seeds eps_m
        WHERE eps_m.external_product_id = p.source_product_id
          AND upper(eps_m.market) = ANY(${marketsBind}::text[])
      )
    )`,
  ];

  if (querySpec.hasFilterTokens) {
    const tokenClauses = querySpec.tokens.map((token) => {
      const patternBind = bind(`%${escapeLike(token)}%`);
      return `(p.name_norm LIKE ${patternBind}
        OR lower(coalesce(p.category, '')) LIKE ${patternBind}
        OR lower(coalesce(p.product_type, '')) LIKE ${patternBind}
        OR lower(coalesce(p.brand, '')) LIKE ${patternBind})`;
    });
    whereClauses.push(`(${tokenClauses.join(' OR ')})`);
  }

  if (brandScope.length > 0) {
    const brandClauses = brandScope.map((brand) => {
      const patternBind = bind(`%${escapeLike(brand)}%`);
      return `(lower(coalesce(p.brand, '')) LIKE ${patternBind} OR p.name_norm LIKE ${patternBind})`;
    });
    whereClauses.push(`(${brandClauses.join(' OR ')})`);
  }

  if (categoryScope.length > 0) {
    const categoryClauses = categoryScope.map((cat) => {
      const patternBind = bind(`%${escapeLike(cat)}%`);
      return `(lower(coalesce(p.category, '')) LIKE ${patternBind}
        OR lower(coalesce(p.product_type, '')) LIKE ${patternBind}
        OR p.name_norm LIKE ${patternBind})`;
    });
    whereClauses.push(`(${categoryClauses.join(' OR ')})`);
  }

  const limitBind = bind(candidateLimit);
  const canonPinSql = "substring(coalesce(p.canonical_url, '') FROM '[?&]variant=([^&#]+)')";
  const pivotaPinSql = "substring(coalesce(p.pivota_canonical_url, '') FROM '[?&]variant=([^&#]+)')";
  const pinnedUrlVariantSql = `coalesce(nullif(${canonPinSql}, ''), nullif(${pivotaPinSql}, ''))`;
  const normSkuVariantSql = "regexp_replace(coalesce(s.source_variant_id, ''), '^gid://shopify/ProductVariant/', '')";
  const urlHasVariantSql = "(coalesce(p.canonical_url, '') ~ '[?&]variant=' OR coalesce(p.pivota_canonical_url, '') ~ '[?&]variant=')";
  const singleUrlConflictSql = (col) => `(coalesce(${col}, '') ~ '[?&]selling_plan=' OR coalesce(${col}, '') ~ '[?&]variant=([&#]|$)' OR coalesce(${col}, '') ~ '[?&]variant=[^&#]+.*[?&]variant=')`;
  const urlHasConflictSql = `(${singleUrlConflictSql('p.canonical_url')} OR ${singleUrlConflictSql('p.pivota_canonical_url')} OR (coalesce(p.canonical_url, '') ~ '[?&]variant=' AND coalesce(p.pivota_canonical_url, '') ~ '[?&]variant=' AND ${canonPinSql} <> ${pivotaPinSql}))`;
  const offerOuterPriceCheckedSql = includePriceCheckedAt ? '\n      offer.price_checked_at,' : '';
  const offerInnerPriceCheckedSql = includePriceCheckedAt ? '\n             o.price_checked_at,' : '';
  const skuSelectSql = includeCatalogSkus ? 's.source_variant_id' : 'NULL::text AS source_variant_id';
  const skuJoinSql = includeCatalogSkus
    ? `\n      LEFT JOIN catalog_skus s\n        ON s.sku_key = o.sku_key`
    : '';
  const skuWhereSql = includeCatalogSkus
    ? `AND (s.sku_key IS NULL OR s.suppressed_at IS NULL)
        AND NOT ${urlHasConflictSql}
        AND (NOT (${urlHasVariantSql}) OR (${normSkuVariantSql} <> '' AND ${normSkuVariantSql} = ${pinnedUrlVariantSql}))`
    : `AND NOT ${urlHasConflictSql}
        AND (NOT (${urlHasVariantSql}) OR jsonb_typeof(p.product_payload->'variants') = 'array' OR jsonb_typeof(p.product_payload#>'{seed_data,variants}') = 'array')`;
  const skuOrderTieSql = includeCatalogSkus
    ? `\n               CASE WHEN s.sku_key LIKE '%::canonical' OR s.source_variant_id IS NULL OR s.source_variant_id = p.product_key
                      OR s.source_variant_id = 'default' OR s.source_variant_id LIKE '%-default'
                 THEN 1 ELSE 0 END ASC,`
    : '';
  const sql = `
    SELECT
      COALESCE(m.merchant_id, p.merchant_id) AS merchant_id,
      m.merchant_name,
      m.status AS merchant_status,
      p.product_key,
      p.platform,
      p.source_product_id,
      p.title,
      p.brand,
      p.product_type,
      p.category,
      p.category_path,
      p.canonical_url,
      p.pivota_canonical_url,
      p.pivota_signature_id,
      p.image_url,
      p.catalog_track,
      p.source_system,
      p.name_norm,
      p.product_payload,
      p.suppressed_at,
      p.sync_status,
      offer.source_variant_id,
      offer.currency,
      COALESCE(offer.merchant_effective_price, offer.list_price) AS price,
      offer.availability,
      offer.inventory_quantity,
      offer.availability_tier,${offerOuterPriceCheckedSql}
      'catalog_products'::text AS source_table
    FROM catalog_products p
    INNER JOIN index_pipeline_state ips
      ON ips.content_key = p.content_key
     AND ips.serving_eligible = TRUE
    LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id
    CROSS JOIN LATERAL (
      SELECT ${skuSelectSql}, o.currency, o.list_price, o.merchant_effective_price, o.availability,
             o.inventory_quantity,${offerInnerPriceCheckedSql} ${OFFER_AVAILABILITY_TIER_SQL} AS availability_tier
      FROM catalog_offers o${skuJoinSql}
      WHERE o.product_key = p.product_key
        AND o.merchant_id = p.merchant_id
        ${skuWhereSql}
        AND o.suppressed_at IS NULL
        AND COALESCE(o.merchant_effective_price, o.list_price) > 0
        AND upper(trim(coalesce(o.currency, ''))) = ${currencyBind}
        AND (nullif(upper(trim(coalesce(o.market, ''))), '') IS NULL OR upper(trim(o.market)) = ANY(${marketsBind}::text[]))${seedCurrencyGuard}
      ORDER BY ${OFFER_AVAILABILITY_TIER_SQL},
               COALESCE(o.merchant_effective_price, o.list_price) ASC,${skuOrderTieSql}
               o.offer_id ASC
      LIMIT 1
    ) offer
    WHERE ${whereClauses.join('\n      AND ')}
      ${externalSeedUnavailableWhere}
    ORDER BY offer.availability_tier ASC, p.product_key ASC
    LIMIT ${limitBind}
  `;
  return { sql, params };
}

function buildSeedsDirectQuery({ querySpec, markets, currency, brandScope, categoryScope, candidateLimit, includeAttachedVariantId = true, includeTool = true }) {
  const params = [];
  const bind = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  const marketsBind = bind(markets);
  const currencyBind = bind(currency);
  const rawPrice =
    "coalesce(nullif(trim(eps.price_amount::text), ''), nullif(trim(eps.seed_data->>'price_amount'), ''), nullif(trim(eps.seed_data#>>'{snapshot,price_amount}'), ''), '')";
  const numericPrice = `(CASE WHEN ${rawPrice} ~ '^[ ]*[0-9]+([.][0-9]+)?[ ]*$' THEN (${rawPrice})::numeric END)`;
  const seedMerchantIdSql =
    "coalesce(nullif(trim(eps.seed_data->>'merchant_id'), ''), nullif(trim(eps.seed_data->>'catalog_merchant_id'), ''), nullif(trim(eps.seed_data#>>'{snapshot,merchant_id}'), ''))";

  const whereClauses = [
    "eps.status = 'active'",
    `upper(trim(coalesce(eps.market, ''))) = ANY(${marketsBind}::text[])`,
    `${seedCurrencySql('eps')} = ${currencyBind}`,
    `${numericPrice} > 0`,
    ...(includeTool
      ? ["(eps.tool IS NULL OR trim(eps.tool) = '' OR trim(eps.tool) = '*' OR lower(trim(eps.tool)) IN ('discovery_feed', 'creator_agents', 'shopping_agent'))"]
      : []),
    `(${seedMerchantIdSql} IS NULL OR NOT EXISTS (
      SELECT 1 FROM catalog_merchants cm_seed
      WHERE cm_seed.merchant_id = ${seedMerchantIdSql}
        AND lower(trim(coalesce(cm_seed.status, ''))) NOT IN ('active', 'observed')
    ))`,
    "coalesce(lower(eps.seed_data#>>'{suppression_flags,exclude_from_recall}'), 'false') <> 'true'",
    "coalesce(lower(eps.seed_data#>>'{derived,recall,suppression_flags,exclude_from_recall}'), 'false') <> 'true'",
    "lower(coalesce(eps.seed_data#>>'{source_unavailable_v1,status}', '')) <> 'source_unavailable'",
    "coalesce(eps.seed_data#>>'{source_unavailable_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'",
    "lower(coalesce(eps.seed_data#>>'{transaction_readiness_blocker_v1,status}', '')) <> 'source_unavailable'",
    "coalesce(eps.seed_data#>>'{transaction_readiness_blocker_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'",
    "lower(coalesce(eps.seed_data#>>'{snapshot,source_unavailable_v1,status}', '')) <> 'source_unavailable'",
    "coalesce(eps.seed_data#>>'{snapshot,source_unavailable_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'",
    "lower(coalesce(eps.seed_data#>>'{snapshot,transaction_readiness_blocker_v1,status}', '')) <> 'source_unavailable'",
    "coalesce(eps.seed_data#>>'{snapshot,transaction_readiness_blocker_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'",
    `(
      eps.attached_product_key IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM catalog_products cp_link
        WHERE cp_link.product_key = eps.attached_product_key
      )
    )`,
    `NOT EXISTS (
      SELECT 1 FROM catalog_products cp_src
      WHERE cp_src.source_product_id = eps.external_product_id
    )`,
  ];

  if (querySpec.hasFilterTokens) {
    const tokenClauses = querySpec.tokens.map((token) => `eps.search_text LIKE ${bind(`%${escapeLike(token)}%`)}`);
    whereClauses.push(`(${tokenClauses.join(' OR ')})`);
  }

  if (brandScope.length > 0) {
    const brandClauses = brandScope.map((brand) => `eps.search_text LIKE ${bind(`%${escapeLike(brand)}%`)}`);
    whereClauses.push(`(${brandClauses.join(' OR ')})`);
  }

  if (categoryScope.length > 0) {
    const categoryClauses = categoryScope.map((cat) => `eps.search_text LIKE ${bind(`%${escapeLike(cat)}%`)}`);
    whereClauses.push(`(${categoryClauses.join(' OR ')})`);
  }

  const attachedVariantSelectSql = includeAttachedVariantId ? '\n      eps.attached_variant_id,' : '';
  const toolSelectSql = includeTool ? '\n      eps.tool,' : '';
  const limitBind = bind(candidateLimit);
  const sql = `
    SELECT
      eps.id::text AS id,
      eps.external_product_id,
      eps.title,
      eps.domain,
      eps.canonical_url,
      eps.destination_url,
      eps.image_url,
      eps.price_amount,
      eps.price_currency,
      eps.availability,
      eps.attached_product_key,${attachedVariantSelectSql}${toolSelectSql}
      eps.status,
      eps.seed_data,
      eps.seed_data->'snapshot'->>'extracted_at' AS extracted_at,
      ${numericPrice} AS price,
      ${seedCurrencySql('eps')} AS currency,
      'external_product_seeds'::text AS source_table
    FROM external_product_seeds eps
    WHERE ${whereClauses.join('\n      AND ')}
    ORDER BY eps.external_product_id ASC
    LIMIT ${limitBind}
  `;
  return { sql, params };
}

function canonicalDirectVariantToken(raw, restateIds = []) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) return null;
  const s = String(raw).trim();
  if (!s || s.length > 256 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  const low = s.toLowerCase();
  if (low === 'default' || low === 'null' || low === 'none' || low.endsWith('-default') || low.endsWith('::canonical')) return null;
  const gid = /^gid:\/\/shopify\/ProductVariant\/(\d{1,24})$/.exec(s);
  let tok = gid ? gid[1] : s;
  if (!gid && (s.includes('://') || s.startsWith('/') || low.includes('variant='))) {
    const parsed = parseDirectUrlVariant(s);
    if (parsed.conflict || !parsed.variantId) return null;
    tok = parsed.variantId;
  }
  for (const pid of restateIds) {
    const p = typeof pid === 'string' ? pid.trim() : '';
    if (!p) continue;
    if (tok === p) return null;
    if (tok.startsWith(p) && tok.length > p.length && /[^A-Za-z0-9]/.test(tok.charAt(p.length))) return null;
  }
  return tok;
}

function parseDirectUrlVariant(rawUrl, restateIds = []) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { variantId: null, conflict: false };
  const text = rawUrl.trim();
  if (/[\u0000-\u001f\u007f]/.test(text)) return { variantId: null, conflict: true };
  let u;
  try {
    u = new URL(text, 'https://variant.invalid');
  } catch {
    return { variantId: null, conflict: false };
  }
  for (const [k] of u.searchParams.entries()) {
    if (k.trim().toLowerCase() === 'selling_plan') return { variantId: null, conflict: true };
  }
  const tokens = [];
  let sawParam = false;
  for (const [k, v] of u.searchParams.entries()) {
    if (k.trim().toLowerCase() !== 'variant') continue;
    sawParam = true;
    const tok = canonicalDirectVariantToken(v, restateIds);
    if (!tok) return { variantId: null, conflict: true };
    tokens.push(tok);
  }
  if (!sawParam) return { variantId: null, conflict: false };
  const uniq = [...new Set(tokens)];
  if (uniq.length !== 1) return { variantId: null, conflict: true };
  return { variantId: uniq[0], conflict: false };
}

function extractDirectVariantIdentity(v, restateIds = []) {
  if (!isObject(v)) return { token: null, conflict: false };
  const tokens = new Set();
  for (const cand of [
    v.variant_id,
    v.variantId,
    v.id,
    v.shopify_variant_id,
    v.shopifyVariantId,
    v.source_variant_id,
    v.sourceVariantId,
    v.admin_graphql_api_id,
    v.adminGraphqlApiId,
  ]) {
    if (cand === null || cand === undefined || (typeof cand === 'string' && !cand.trim())) continue;
    const tok = canonicalDirectVariantToken(cand, restateIds);
    if (!tok) return { token: null, conflict: true };
    tokens.add(tok);
  }
  if (typeof v.url === 'string' && v.url.trim()) {
    const parsed = parseDirectUrlVariant(v.url, restateIds);
    if (parsed.conflict) return { token: null, conflict: true };
    if (parsed.variantId) tokens.add(parsed.variantId);
  }
  if (tokens.size > 1) return { token: null, conflict: true };
  return { token: tokens.size === 1 ? [...tokens][0] : null, conflict: false };
}

function hasConflictingDirectProductUrls(urls = []) {
  const hosts = new Set();
  const handles = new Set();
  for (const raw of urls) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    if (/[\u0000-\u001f\u007f]/.test(raw)) return true;
    let u;
    try {
      u = new URL(raw.trim());
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
    if (host === 'pivota.cc' || host.endsWith('.pivota.cc')) continue;
    if (u.username || u.password) return true;
    hosts.add(`${host}:${u.port || ''}`);
    const m = u.pathname.match(/^\/products\/([a-z0-9][a-z0-9-]*)\/?$/i);
    if (m) handles.add(`${host}:${u.port || ''}/products/${m[1].toLowerCase()}`);
  }
  return hosts.size > 1 || handles.size > 1;
}

function parseDirectVariantMoneyAndStock(v, servingCurrency) {
  if (!isObject(v)) return { ok: false, conflict: false };
  const priceObj = isObject(v.price) ? v.price : null;
  const currentObj = priceObj && isObject(priceObj.current) ? priceObj.current : null;

  const currencies = new Set();
  for (const rawCur of [
    v.price_currency,
    v.currency,
    v.currency_code,
    v.currencyCode,
    priceObj && priceObj.currency,
    priceObj && priceObj.currencyCode,
    priceObj && priceObj.currency_code,
    priceObj && priceObj.price_currency,
    currentObj && currentObj.currency,
    currentObj && currentObj.currencyCode,
    currentObj && currentObj.currency_code,
    currentObj && currentObj.price_currency,
  ]) {
    if (rawCur === null || rawCur === undefined) continue;
    if (typeof rawCur !== 'string') return { ok: false, conflict: true };
    const trimmed = rawCur.trim().toUpperCase();
    if (!trimmed) continue;
    if (!/^[A-Z]{3}$/.test(trimmed)) return { ok: false, conflict: true };
    currencies.add(trimmed);
  }
  if (currencies.size > 1) return { ok: false, conflict: true };
  const cur = currencies.size === 1 ? [...currencies][0] : String(servingCurrency || '').trim().toUpperCase();
  if (!cur || cur !== servingCurrency) return { ok: false, conflict: false };

  const amounts = [];
  for (const rawAmt of [
    v.price_amount,
    !priceObj ? v.price : null,
    priceObj ? priceObj.amount : null,
    currentObj ? currentObj.amount : null,
    v.amount,
  ]) {
    if (rawAmt === null || rawAmt === undefined || rawAmt === '') continue;
    if (typeof rawAmt === 'boolean' || typeof rawAmt === 'object') return { ok: false, conflict: true };
    const p = parsePositivePrice(rawAmt);
    if (p === null) return { ok: false, conflict: true };
    amounts.push(p);
  }
  if (amounts.length === 0) return { ok: false, conflict: false };
  for (let i = 1; i < amounts.length; i += 1) {
    if (Math.abs(amounts[i] - amounts[0]) > 0.001) return { ok: false, conflict: true };
  }

  // Denials-first stock evaluation across boolean, text, nested object, and inventory aliases.
  const invObj = isObject(v.inventory) ? v.inventory : null;
  let parsedInv = null;
  let zeroOrNegQty = false;
  let posQty = false;
  for (const rawQty of [
    v.inventory_quantity,
    v.inventoryQuantity,
    v.quantityAvailable,
    v.quantity_available,
    v.available_quantity,
    v.stock_quantity,
    invObj && invObj.quantityAvailable,
    invObj && invObj.quantity_available,
    invObj && invObj.inventory_quantity,
    invObj && invObj.available,
  ]) {
    if (rawQty === null || rawQty === undefined || typeof rawQty === 'boolean') continue;
    if (typeof rawQty === 'string' && !rawQty.trim()) continue;
    const qty = Number(rawQty);
    if (!Number.isFinite(qty)) continue;
    if (parsedInv === null) parsedInv = qty;
    if (qty <= 0) zeroOrNegQty = true;
    else posQty = true;
  }

  let denied = zeroOrNegQty;
  if (
    v.available === false
    || v.in_stock === false
    || v.inStock === false
    || v.availableForSale === false
    || v.available_for_sale === false
    || v.purchasable === false
    || v.is_available === false
    || v.currentlyNotInStock === true
    || v.currently_not_in_stock === true
    || v.out_of_stock === true
    || v.outOfStock === true
    || v.sold_out === true
    || v.soldOut === true
  ) {
    denied = true;
  }

  let stringAvail = null;
  if (typeof v.availability === 'string' && v.availability.trim()) {
    stringAvail = v.availability.trim();
    if (isUnavailableAvailabilityText(stringAvail)) denied = true;
  } else if (isObject(v.availability)) {
    if (
      v.availability.available === false
      || v.availability.in_stock === false
      || v.availability.inStock === false
      || v.availability.availableForSale === false
      || v.availability.available_for_sale === false
    ) {
      denied = true;
    }
    if (typeof v.availability.status === 'string' && v.availability.status.trim()) {
      stringAvail = v.availability.status.trim();
      if (isUnavailableAvailabilityText(stringAvail)) denied = true;
    }
  }

  if (denied) {
    return {
      ok: true,
      conflict: false,
      price: amounts[0],
      availability: 'out_of_stock',
      inventoryQuantity: zeroOrNegQty ? (parsedInv !== null && parsedInv <= 0 ? parsedInv : 0) : parsedInv,
      inStock: false,
    };
  }

  let avail = stringAvail;
  if (
    !avail
    && (
      v.available === true
      || v.in_stock === true
      || v.inStock === true
      || v.availableForSale === true
      || v.available_for_sale === true
      || posQty
    )
  ) {
    avail = 'in_stock';
  }
  const inStock = resolveInStockFlag(avail, parsedInv);
  return {
    ok: true,
    conflict: false,
    price: amounts[0],
    availability: avail,
    inventoryQuantity: parsedInv,
    inStock,
  };
}

function resolveDirectVariantFacts({
  urls = [],
  explicitPins = [],
  variants = [],
  secondaryVariants = null,
  incompleteVariants = false,
  declaredVariantCount = 0,
  restateIds = [],
  title = '',
  servingCurrency,
  fallbackPrice,
  fallbackAvailability,
  fallbackInventoryQuantity = null,
}) {
  if (hasConflictingDirectProductUrls(urls)) return null;
  if (Array.isArray(secondaryVariants) && secondaryVariants.length > 0 && Array.isArray(variants) && variants.length > 0) {
    const primaryRes = resolveDirectVariantFacts({
      urls,
      explicitPins,
      variants,
      secondaryVariants: null,
      incompleteVariants,
      declaredVariantCount,
      restateIds,
      title,
      servingCurrency,
      fallbackPrice,
      fallbackAvailability,
      fallbackInventoryQuantity,
    });
    const secondaryRes = resolveDirectVariantFacts({
      urls,
      explicitPins,
      variants: secondaryVariants,
      secondaryVariants: null,
      incompleteVariants,
      declaredVariantCount,
      restateIds,
      title,
      servingCurrency,
      fallbackPrice,
      fallbackAvailability,
      fallbackInventoryQuantity,
    });
    if (!primaryRes || !secondaryRes) return null;
    if (
      primaryRes.sourceVariantId !== secondaryRes.sourceVariantId
      || Math.abs(primaryRes.price - secondaryRes.price) > 0.001
      || primaryRes.inStock !== secondaryRes.inStock
    ) {
      return null;
    }
    return primaryRes;
  }

  const pins = new Set();
  for (const u of urls) {
    const parsed = parseDirectUrlVariant(u, restateIds);
    if (parsed.conflict) return null;
    if (parsed.variantId) pins.add(parsed.variantId);
  }
  for (const p of explicitPins) {
    if (p === null || p === undefined || (typeof p === 'string' && !p.trim())) continue;
    const tok = canonicalDirectVariantToken(p, restateIds);
    if (!tok) return null;
    pins.add(tok);
  }
  if (pins.size > 1) return null;
  let pinnedId = pins.size === 1 ? [...pins][0] : null;

  const cleanVariants = Array.isArray(variants) ? variants.filter(isObject) : [];
  const byToken = new Map();
  for (const v of cleanVariants) {
    const ident = extractDirectVariantIdentity(v, restateIds);
    if (ident.conflict) return null;
    const parsed = parseDirectVariantMoneyAndStock(v, servingCurrency);
    if (parsed.conflict) return null;
    if (ident.token) {
      const prev = byToken.get(ident.token);
      if (prev) {
        if (prev.ok !== parsed.ok) return null;
        if (parsed.ok && (Math.abs(prev.price - parsed.price) > 0.001 || prev.inStock !== parsed.inStock)) {
          return null;
        }
      } else {
        byToken.set(ident.token, parsed);
      }
    }
  }
  if (!pinnedId && cleanVariants.length > 1 && typeof title === 'string' && title.trim()) {
    const suffixMatch = /\s+[-–—|]\s+([^-–—|]+)$/.exec(title.trim());
    if (suffixMatch) {
      const suffixFold = foldText(suffixMatch[1]);
      if (suffixFold && !/^default(?:\s+title)?$/.test(suffixFold)) {
        const titleMatches = cleanVariants.filter((v) => foldText(v.title || v.name || '') === suffixFold);
        if (titleMatches.length === 1) {
          const ident = extractDirectVariantIdentity(titleMatches[0], restateIds);
          if (ident.token) pinnedId = ident.token;
        }
      }
    }
  }

  if (pinnedId) {
    if (cleanVariants.length > 0) {
      const matches = cleanVariants.filter((v) => extractDirectVariantIdentity(v, restateIds).token === pinnedId);
      if (matches.length === 0) return null;
      const parsed = matches.map((m) => parseDirectVariantMoneyAndStock(m, servingCurrency));
      if (parsed.some((x) => !x.ok)) return null;
      if (parsed.some((x) => Math.abs(x.price - parsed[0].price) > 0.001)) return null;
      if (parsed.some((x) => x.inStock !== parsed[0].inStock)) return null;
      if (parsed[0].inStock === false) return null;
      return {
        sourceVariantId: pinnedId,
        price: parsed[0].price,
        availability: parsed[0].availability,
        inventoryQuantity: parsed[0].inventoryQuantity,
        inStock: parsed[0].inStock,
      };
    }
    if (incompleteVariants || Number(declaredVariantCount) > 1) return null;
    const inStock = resolveInStockFlag(fallbackAvailability, fallbackInventoryQuantity);
    if (fallbackPrice === null || inStock === false) return null;
    return {
      sourceVariantId: pinnedId,
      price: fallbackPrice,
      availability: typeof fallbackAvailability === 'string' ? fallbackAvailability : null,
      inventoryQuantity: fallbackInventoryQuantity,
      inStock,
    };
  }

  if (cleanVariants.length > 0) {
    const sellable = [];
    for (const v of cleanVariants) {
      const parsed = parseDirectVariantMoneyAndStock(v, servingCurrency);
      if (!parsed.ok || parsed.inStock === false) continue;
      const ident = extractDirectVariantIdentity(v, restateIds);
      sellable.push({
        sourceVariantId: ident.token || null,
        price: parsed.price,
        availability: parsed.availability,
        inventoryQuantity: parsed.inventoryQuantity,
        inStock: parsed.inStock,
      });
    }
    if (sellable.length === 0) return null;
    sellable.sort((a, b) => a.price - b.price);
    return sellable[0];
  }

  const inStock = resolveInStockFlag(fallbackAvailability, fallbackInventoryQuantity);
  if (fallbackPrice === null || inStock === false) return null;
  return {
    sourceVariantId: null,
    price: fallbackPrice,
    availability: typeof fallbackAvailability === 'string' ? fallbackAvailability : null,
    inventoryQuantity: fallbackInventoryQuantity,
    inStock,
  };
}

function normalizeDirectRow(row, sourceTable, servingCurrency, { env = process.env, nowMs = Date.now() } = {}) {
  if (!row || typeof row !== 'object') return null;
  const table = row.source_table || sourceTable;

  if (table === 'external_product_seeds') {
    const seedData = isObject(row.seed_data) ? row.seed_data : {};
    const snapshot = isObject(seedData.snapshot) ? seedData.snapshot : {};
    if (isSeedSuppressed(row, seedData, snapshot)) return null;

    const currency = resolveSeedAgreedCurrency(row, seedData, snapshot);
    if (!currency || currency !== servingCurrency) return null;

    const basePrice = parsePositivePrice(row.price ?? row.price_amount ?? seedData.price_amount ?? snapshot.price_amount);
    const baseAvailability = row.availability ?? seedData.availability ?? snapshot.availability ?? null;
    const restateIds = [row.external_product_id, row.id, row.attached_product_key].filter(Boolean);
    const hasPrimarySeedVariants = Array.isArray(seedData.variants) && seedData.variants.length > 0;
    const hasSnapshotVariants = Array.isArray(snapshot.variants) && snapshot.variants.length > 0;
    const seedVariants = hasPrimarySeedVariants
      ? seedData.variants
      : (hasSnapshotVariants ? snapshot.variants : []);
    const secondarySeedVariants = hasPrimarySeedVariants && hasSnapshotVariants ? snapshot.variants : null;
    const resolved = resolveDirectVariantFacts({
      urls: [row.canonical_url, row.destination_url, seedData.canonical_url, seedData.destination_url, snapshot.canonical_url, snapshot.destination_url],
      explicitPins: [
        row.attached_variant_id,
        seedData.attached_variant_id,
        snapshot.attached_variant_id,
        seedData.selected_variant_id,
        snapshot.selected_variant_id,
      ],
      variants: seedVariants,
      secondaryVariants: secondarySeedVariants,
      incompleteVariants: seedData.variants_incomplete === true || snapshot.variants_incomplete === true,
      declaredVariantCount: Number(seedData.variant_count || snapshot.variant_count || 0),
      restateIds,
      title: String(row.title || seedData.title || snapshot.title || ''),
      servingCurrency,
      fallbackPrice: basePrice,
      fallbackAvailability: baseAvailability,
    });
    if (!resolved) return null;

    const productId = String(row.external_product_id || row.id || '').trim();
    if (!productId) return null;

    // ADR-009: carry explicit seller from row/seed data when present; never mint the sentinel seller.
    const rawSellerId = [
      row.merchant_id,
      row.catalog_merchant_id,
      seedData.merchant_id,
      seedData.catalog_merchant_id,
      snapshot.merchant_id,
    ].find((value) => typeof value === 'string' && value.trim());
    const merchantId = rawSellerId ? rawSellerId.trim() : null;
    if (merchantId && isTestMerchantId(merchantId, env)) return null;
    const url = row.canonical_url || row.destination_url || snapshot.canonical_url || snapshot.destination_url || null;
    if (hasDemoDomainPrefix(row.domain) || hasDemoDomainPrefix(url)) return null;
    const rawExtractedAt = Object.prototype.hasOwnProperty.call(row, 'extracted_at')
      ? row.extracted_at
      : snapshot.extracted_at;
    const readIso = isoOrNull(rawExtractedAt, nowMs);

    const card = {
      source_table: 'external_product_seeds',
      source: 'external_seed',
      platform: 'external_seed',
      status: 'active',
      product_id: productId,
      external_product_id: row.external_product_id || productId,
      source_product_id: row.external_product_id || null,
      ...(resolved.sourceVariantId ? { source_variant_id: resolved.sourceVariantId } : {}),
      ...(merchantId ? { merchant_id: merchantId } : {}),
      ...(row.domain || seedData.merchant_display_name || snapshot.merchant_display_name
        ? { merchant_name: row.domain || seedData.merchant_display_name || snapshot.merchant_display_name }
        : {}),
      title: String(row.title || seedData.title || snapshot.title || '').trim(),
      brand: String(row.brand || seedData.brand || snapshot.brand || seedData.vendor || snapshot.vendor || '').trim() || undefined,
      product_type: String(seedData.product_type || snapshot.product_type || '').trim() || undefined,
      category: String(seedData.category || snapshot.category || '').trim() || undefined,
      ...(url ? { product_url: url } : {}),
      ...(row.canonical_url ? { canonical_url: row.canonical_url } : {}),
      ...(row.destination_url ? { destination_url: row.destination_url } : {}),
      ...(row.image_url || snapshot.image_url ? { image_url: row.image_url || snapshot.image_url } : {}),
      catalog_track: 'external_referral',
      source_system: 'external_product_seeds',
      price: resolved.price,
      currency,
      ...(readIso ? { price_as_of: readIso } : {}),
      availability: resolved.availability || undefined,
      in_stock: resolved.inStock,
    };
    if (rawExtractedAt !== undefined) card[PRICE_READ_AT] = readIso;
    return card;
  }

  if (isCatalogRowSuppressedOrInactive(row)) return null;
  const currency = String(row.currency || '').trim().toUpperCase();
  if (!currency || currency !== servingCurrency) return null;

  const basePrice = parsePositivePrice(row.price ?? row.merchant_effective_price ?? row.list_price);
  if (basePrice === null) return null;

  const inventoryQuantity =
    row.inventory_quantity !== null && row.inventory_quantity !== undefined && String(row.inventory_quantity).trim() !== ''
      ? Number(row.inventory_quantity)
      : null;
  const effectiveCatalogUrl = (typeof row.canonical_url === 'string' && row.canonical_url.trim())
    ? row.canonical_url.trim()
    : ((typeof row.pivota_canonical_url === 'string' && row.pivota_canonical_url.trim())
        ? row.pivota_canonical_url.trim()
        : null);
  const restateIds = [row.product_key, row.source_product_id].filter(Boolean);
  const rawSkuVariant = row.source_variant_id != null ? canonicalDirectVariantToken(row.source_variant_id, restateIds) : null;
  const canonPinnedUrl = parseDirectUrlVariant(row.canonical_url, restateIds);
  const fallbackPinnedUrl = parseDirectUrlVariant(row.pivota_canonical_url, restateIds);
  if (canonPinnedUrl.conflict || fallbackPinnedUrl.conflict) return null;
  if (canonPinnedUrl.variantId && fallbackPinnedUrl.variantId && canonPinnedUrl.variantId !== fallbackPinnedUrl.variantId) return null;
  const anyPinnedVariantId = canonPinnedUrl.variantId || fallbackPinnedUrl.variantId || null;
  if (anyPinnedVariantId && rawSkuVariant && anyPinnedVariantId !== rawSkuVariant) return null;
  const payload = isObject(row.product_payload) ? row.product_payload : {};
  const payloadSeed = isObject(payload.seed_data) ? payload.seed_data : {};
  if (hasConflictingDirectProductUrls([row.canonical_url, row.pivota_canonical_url, payload.canonical_url, payload.destination_url, payloadSeed.canonical_url, payloadSeed.destination_url])) {
    return null;
  }
  if (anyPinnedVariantId && !rawSkuVariant) {
    const hasPayloadVariants = Array.isArray(payload.variants) && payload.variants.length > 0;
    const hasPayloadSeedVariants = Array.isArray(payloadSeed.variants) && payloadSeed.variants.length > 0;
    const pinnedCheck = resolveDirectVariantFacts({
      urls: [row.canonical_url, row.pivota_canonical_url, payload.canonical_url, payload.destination_url],
      explicitPins: [],
      variants: hasPayloadVariants
        ? payload.variants
        : (hasPayloadSeedVariants ? payloadSeed.variants : []),
      secondaryVariants: hasPayloadVariants && hasPayloadSeedVariants ? payloadSeed.variants : null,
      incompleteVariants: payload.variants_incomplete === true || payloadSeed.variants_incomplete === true,
      declaredVariantCount: Number(payload.variant_count || payloadSeed.variant_count || 0),
      restateIds,
      title: '',
      servingCurrency,
      fallbackPrice: basePrice,
      fallbackAvailability: row.availability,
      fallbackInventoryQuantity: inventoryQuantity,
    });
    if (!pinnedCheck) return null;
    var price = pinnedCheck.price;
    var inStock = pinnedCheck.inStock;
    var finalAvailability = pinnedCheck.availability;
    var finalInventory = pinnedCheck.inventoryQuantity;
  } else {
    var price = basePrice;
    var inStock = resolveInStockFlag(row.availability, inventoryQuantity);
    var finalAvailability = typeof row.availability === 'string' ? row.availability : null;
    var finalInventory = inventoryQuantity;
    if (inStock === false) return null;
  }

  const merchantId = String(row.merchant_id || '').trim();
  const productId = String(row.product_key || row.source_product_id || '').trim();
  if (!merchantId || !productId || isTestMerchantId(merchantId, env)) return null;

  const url = effectiveCatalogUrl;
  if (hasDemoDomainPrefix(row.source_domain) || hasDemoDomainPrefix(url)) return null;
  const source = String(row.platform || '').trim().toLowerCase() === 'external_seed' ? 'external_seed' : 'catalog';
  const sourceVariantId = rawSkuVariant || anyPinnedVariantId || null;
  const hasPriceCheckedAt = Object.prototype.hasOwnProperty.call(row, 'price_checked_at');
  const priceCheckedIso = hasPriceCheckedAt ? isoOrNull(row.price_checked_at, nowMs) : null;

  const card = {
    source_table: 'catalog_products',
    source,
    platform: row.platform || null,
    status: 'active',
    product_id: productId,
    product_key: row.product_key || null,
    source_product_id: row.source_product_id || null,
    ...(sourceVariantId ? { source_variant_id: sourceVariantId } : {}),
    merchant_id: merchantId,
    ...(row.merchant_name ? { merchant_name: row.merchant_name } : {}),
    title: String(row.title || '').trim(),
    ...(row.brand ? { brand: row.brand } : {}),
    ...(row.product_type ? { product_type: row.product_type } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.category_path ? { category_path: row.category_path } : {}),
    ...(url ? { product_url: url } : {}),
    ...(row.canonical_url ? { canonical_url: row.canonical_url } : {}),
    ...(row.pivota_canonical_url ? { pivota_canonical_url: row.pivota_canonical_url } : {}),
    ...(row.pivota_signature_id ? { pivota_signature_id: row.pivota_signature_id } : {}),
    ...(row.image_url ? { image_url: row.image_url } : {}),
    ...(row.catalog_track ? { catalog_track: row.catalog_track } : {}),
    ...(row.source_system ? { source_system: row.source_system } : {}),
    price,
    currency,
    ...(priceCheckedIso ? { price_checked_at: priceCheckedIso } : {}),
    ...(finalAvailability ? { availability: finalAvailability } : {}),
    ...(Number.isFinite(finalInventory) ? { inventory_quantity: finalInventory } : {}),
    in_stock: inStock,
  };
  if (hasPriceCheckedAt) card[PRICE_READ_AT] = priceCheckedIso;
  return card;
}

function scoreNormalizedCard(card, { querySpec, brandScope, categoryScope }) {
  const haystack = foldText([card.title, card.brand, card.category, card.product_type].filter(Boolean).join(' '));
  if (!haystack) return null;

  if (brandScope.length > 0) {
    const brandText = foldText([card.brand, card.title].filter(Boolean).join(' '));
    if (!brandScope.some((b) => brandText.includes(b))) return null;
  }
  if (categoryScope.length > 0) {
    const catText = foldText([card.category, card.product_type, card.title].filter(Boolean).join(' '));
    if (!categoryScope.some((c) => catText.includes(c))) return null;
  }

  let tokenHits = 0;
  let phraseBonus = 0;
  if (querySpec.hasFilterTokens) {
    for (const token of querySpec.tokens) {
      if (haystack.includes(token)) tokenHits += 1;
    }
    if (tokenHits === 0) return null;
    for (const phrase of querySpec.phrases) {
      if (phrase && haystack.includes(phrase)) {
        phraseBonus = 5;
        break;
      }
    }
  }
  const titleText = foldText(card.title);
  const titleHits = querySpec.hasFilterTokens
    ? querySpec.tokens.filter((token) => titleText.includes(token)).length
    : 0;
  return tokenHits * 10 + titleHits * 4 + phraseBonus;
}

function dedupeKeyOf(card) {
  return [
    card.product_key ? `pk:${card.product_key}` : '',
    card.source_product_id ? `src:${card.source_product_id}` : '',
    card.merchant_id && card.product_id ? `mp:${card.merchant_id}:${card.product_id}` : '',
    card.canonical_url ? `url:${String(card.canonical_url).trim().toLowerCase()}` : '',
  ].filter(Boolean);
}

/**
 * Directly read active catalog + unlinked external seed rows for `discoveryFeed.js`.
 * Never throws; returns `{ products, recallSummary, complete, degraded }`.
 */
async function readDiscoveryFeedDirectCandidates(input = {}, deps = {}) {
  const env = deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const queryFn = typeof deps.queryWithBudget === 'function' ? deps.queryWithBudget : defaultQueryWithBudget;
  const startedAt = now();
  const budgetMs = clampInt(
    input.budgetMs ?? deps.budgetMs,
    getDiscoveryFeedDirectReadBudgetMs(env),
    MIN_BUDGET_MS,
    MAX_BUDGET_MS,
  );
  const deadlineAt = startedAt + budgetMs;
  const limit = clampInt(input.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
  const candidateLimit = clampInt(limit * CANDIDATE_MULTIPLIER, CANDIDATE_MIN, CANDIDATE_MIN, CANDIDATE_MAX);

  const rawMarket = typeof input.market === 'string' ? input.market.trim().toUpperCase() : '';
  const marketAssumed = !rawMarket;
  const baseServed = servedMarkets(env);
  const resolvedMarket = marketAssumed ? baseServed[0] : rawMarket;
  const marketExpectedCurrency = marketAssumed
    ? resolveServingCurrency(resolvedMarket, env)
    : resolveServingCurrency(rawMarket, env);
  const explicitServingCurrency = input.servingCurrency
    ? String(input.servingCurrency).trim().toUpperCase()
    : '';
  const resolvedCurrency = explicitServingCurrency || marketExpectedCurrency;

  if (
    !resolvedCurrency ||
    (!marketAssumed && !marketExpectedCurrency) ||
    (explicitServingCurrency && marketExpectedCurrency && explicitServingCurrency !== marketExpectedCurrency)
  ) {
    return {
      products: [],
      complete: false,
      degraded: false,
      recallSummary: [
        {
          provider: 'products_search',
          label: 'direct_catalog_read',
          engine: DIRECT_READ_ENGINE,
          direct_read: true,
          market: rawMarket || resolvedMarket,
          query: null,
          limit,
          status: null,
          returned: 0,
          latency_ms: Math.max(0, now() - startedAt),
          cache_hit: false,
          failure_reason: 'buyer_market_has_no_pricing_currency',
        },
      ],
    };
  }

  const markets = baseServed.includes(resolvedMarket) ? baseServed : [...baseServed, resolvedMarket];
  const request = input.request && typeof input.request === 'object' ? input.request : null;
  const queryInput = input.queries !== undefined
    ? input.queries
    : (request?.query?.text ? [request.query.text] : []);
  const querySpec = extractQuerySpec(queryInput);
  const brandScope = normalizeScopeList(input.brandNames ?? request?.scope?.brand_names);
  const categoryScope = normalizeScopeList(input.categories ?? request?.scope?.categories);

  const rawCatalogRows = [];
  const rawSeedRows = [];
  const recallSummary = [];
  let hadError = false;
  let truncatedByBudget = false;
  let catalogSucceeded = false;
  let seedsSucceeded = false;

  // Step 1: sequential read from catalog_products + catalog_offers.
  const catalogQueryStartedAt = now();
  const catalogRemainingMs = deadlineAt - catalogQueryStartedAt;
  if (catalogRemainingMs >= MIN_REMAINING_BUDGET_MS) {
    try {
      const built = buildCatalogDirectQuery({
        querySpec,
        markets,
        currency: resolvedCurrency,
        brandScope,
        categoryScope,
        candidateLimit,
        includePriceCheckedAt: true,
        env,
      });
      let res;
      let wantPriceChecked = true;
      let wantCatalogSkus = true;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const tryBuilt = attempt === 0
          ? built
          : buildCatalogDirectQuery({
              querySpec,
              markets,
              currency: resolvedCurrency,
              brandScope,
              categoryScope,
              candidateLimit,
              includePriceCheckedAt: wantPriceChecked,
              includeCatalogSkus: wantCatalogSkus,
              env,
            });
        try {
          res = await queryFn(tryBuilt.sql, tryBuilt.params, {
            timeoutMs: attempt === 0 ? catalogRemainingMs : Math.max(1, deadlineAt - now()),
          });
          break;
        } catch (colErr) {
          const code = String(colErr?.code || '');
          const msg = String(colErr?.message || '');
          if (wantCatalogSkus && ((code === '42P01' && /catalog_skus/.test(msg)) || (code === '42703' && /\b(?:sku_key|source_variant_id)\b/.test(msg)))) {
            wantCatalogSkus = false;
            continue;
          }
          if (wantPriceChecked && code === '42703' && /price_checked_at/.test(msg)) {
            wantPriceChecked = false;
            continue;
          }
          throw colErr;
        }
      }
      const rows = Array.isArray(res?.rows) ? res.rows : [];
      rawCatalogRows.push(...rows);
      catalogSucceeded = true;
      recallSummary.push({
        provider: 'products_search',
        label: 'direct_catalog_read',
        engine: DIRECT_READ_ENGINE,
        direct_read: true,
        source_table: 'catalog_products',
        market: resolvedMarket,
        currency: resolvedCurrency,
        query: querySpec.rawQueries.join(' | ') || null,
        offset: 0,
        limit: candidateLimit,
        status: 200,
        returned: rows.length,
        latency_ms: Math.max(0, now() - catalogQueryStartedAt),
        cache_hit: false,
      });
    } catch (err) {
      hadError = true;
      const failureReason = classifyDbFailureReason(err);
      recallSummary.push({
        provider: 'products_search',
        label: 'direct_catalog_read',
        engine: DIRECT_READ_ENGINE,
        direct_read: true,
        source_table: 'catalog_products',
        market: resolvedMarket,
        currency: resolvedCurrency,
        query: querySpec.rawQueries.join(' | ') || null,
        offset: 0,
        limit: candidateLimit,
        status: null,
        returned: 0,
        latency_ms: Math.max(0, now() - catalogQueryStartedAt),
        cache_hit: false,
        degraded: true,
        failure_reason: failureReason,
        error: failureReason,
      });
    }
  } else {
    truncatedByBudget = true;
    recallSummary.push({
      provider: 'products_search',
      label: 'direct_catalog_read',
      engine: DIRECT_READ_ENGINE,
      direct_read: true,
      source_table: 'catalog_products',
      market: resolvedMarket,
      currency: resolvedCurrency,
      query: querySpec.rawQueries.join(' | ') || null,
      offset: 0,
      limit: candidateLimit,
      status: null,
      returned: 0,
      latency_ms: 0,
      cache_hit: false,
      skipped: true,
      skip_reason: 'budget_truncated',
      truncated_by_budget: true,
    });
  }

  // Step 2: sequential read from unlinked active external_product_seeds.
  const seedQueryStartedAt = now();
  const seedRemainingMs = deadlineAt - seedQueryStartedAt;
  if (seedRemainingMs >= MIN_REMAINING_BUDGET_MS && !hadError) {
    try {
      const built = buildSeedsDirectQuery({
        querySpec,
        markets,
        currency: resolvedCurrency,
        brandScope,
        categoryScope,
        candidateLimit,
        includeAttachedVariantId: true,
        includeTool: true,
      });
      let res;
      try {
        res = await queryFn(built.sql, built.params, { timeoutMs: seedRemainingMs });
      } catch (seedColErr) {
        const msg = String(seedColErr?.message || '');
        if (String(seedColErr?.code || '') === '42703' && (/attached_variant_id/.test(msg) || /\btool\b/.test(msg))) {
          const fallbackBuilt = buildSeedsDirectQuery({
            querySpec,
            markets,
            currency: resolvedCurrency,
            brandScope,
            categoryScope,
            candidateLimit,
            includeAttachedVariantId: !/attached_variant_id/.test(msg),
            includeTool: !/\btool\b/.test(msg),
          });
          res = await queryFn(fallbackBuilt.sql, fallbackBuilt.params, { timeoutMs: Math.max(1, deadlineAt - now()) });
        } else {
          throw seedColErr;
        }
      }
      const rows = Array.isArray(res?.rows) ? res.rows : [];
      rawSeedRows.push(...rows);
      seedsSucceeded = true;
      recallSummary.push({
        provider: 'products_search',
        label: 'direct_external_seed_read',
        engine: DIRECT_READ_ENGINE,
        direct_read: true,
        source_table: 'external_product_seeds',
        market: resolvedMarket,
        currency: resolvedCurrency,
        query: querySpec.rawQueries.join(' | ') || null,
        offset: 0,
        limit: candidateLimit,
        status: 200,
        returned: rows.length,
        latency_ms: Math.max(0, now() - seedQueryStartedAt),
        cache_hit: false,
      });
    } catch (err) {
      hadError = true;
      const failureReason = classifyDbFailureReason(err);
      recallSummary.push({
        provider: 'products_search',
        label: 'direct_external_seed_read',
        engine: DIRECT_READ_ENGINE,
        direct_read: true,
        source_table: 'external_product_seeds',
        market: resolvedMarket,
        currency: resolvedCurrency,
        query: querySpec.rawQueries.join(' | ') || null,
        offset: 0,
        limit: candidateLimit,
        status: null,
        returned: 0,
        latency_ms: Math.max(0, now() - seedQueryStartedAt),
        cache_hit: false,
        degraded: true,
        failure_reason: failureReason,
        error: failureReason,
      });
    }
  } else if (!hadError) {
    truncatedByBudget = true;
    recallSummary.push({
      provider: 'products_search',
      label: 'direct_external_seed_read',
      engine: DIRECT_READ_ENGINE,
      direct_read: true,
      source_table: 'external_product_seeds',
      market: resolvedMarket,
      currency: resolvedCurrency,
      query: querySpec.rawQueries.join(' | ') || null,
      offset: 0,
      limit: candidateLimit,
      status: null,
      returned: 0,
      latency_ms: 0,
      cache_hit: false,
      skipped: true,
      skip_reason: 'budget_truncated',
      truncated_by_budget: true,
    });
  }

  const scored = [];
  const seenKeys = new Set();
  const normalizeNowMs = now();
  const ingestRows = (rows, sourceTable) => {
    for (const row of rows) {
      const card = normalizeDirectRow(row, sourceTable, resolvedCurrency, { env, nowMs: normalizeNowMs });
      if (!card) continue;
      const score = scoreNormalizedCard(card, { querySpec, brandScope, categoryScope });
      if (score === null) continue;
      const keys = dedupeKeyOf(card);
      if (keys.length > 0 && keys.some((k) => seenKeys.has(k))) continue;
      keys.forEach((k) => seenKeys.add(k));
      scored.push({
        card,
        score,
        tableOrder: card.source_table === 'catalog_products' ? 0 : 1,
        tieKey: card.product_key || card.source_product_id || card.product_id,
      });
    }
  };
  ingestRows(rawCatalogRows, 'catalog_products');
  ingestRows(rawSeedRows, 'external_product_seeds');

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.tableOrder !== b.tableOrder) return a.tableOrder - b.tableOrder;
    return String(a.tieKey || '').localeCompare(String(b.tieKey || ''));
  });

  const products = scored.slice(0, limit).map((entry) => entry.card);
  const complete = !hadError && !truncatedByBudget && catalogSucceeded && seedsSucceeded;

  return {
    products,
    recallSummary,
    complete,
    degraded: hadError,
    market: resolvedMarket,
    currency: resolvedCurrency,
  };
}

module.exports = {
  DIRECT_READ_ENABLED_FLAG,
  SKIP_SERVING_INDEX_FLAG,
  DIRECT_READ_BUDGET_MS_FLAG,
  DIRECT_READ_ENGINE,
  isDiscoveryFeedDirectReadEnabled,
  isDiscoveryFeedSkipServingIndexEnabled,
  shouldSkipDiscoveryServingIndex,
  getDiscoveryFeedDirectReadBudgetMs,
  readDiscoveryFeedDirectCandidates,
  _internals: {
    extractQuerySpec,
    buildCatalogDirectQuery,
    buildSeedsDirectQuery,
    normalizeDirectRow,
    scoreNormalizedCard,
    isSeedSuppressed,
    isCatalogRowSuppressedOrInactive,
    resolveSeedAgreedCurrency,
  },
};
