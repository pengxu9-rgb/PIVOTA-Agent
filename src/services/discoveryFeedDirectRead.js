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

function isSeedSuppressed(row, seedData, snapshot) {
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

function buildCatalogDirectQuery({ querySpec, markets, currency, brandScope, categoryScope, candidateLimit, env }) {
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
      offer.currency,
      COALESCE(offer.merchant_effective_price, offer.list_price) AS price,
      offer.availability,
      offer.inventory_quantity,
      offer.availability_tier,
      'catalog_products'::text AS source_table
    FROM catalog_products p
    INNER JOIN index_pipeline_state ips
      ON ips.content_key = p.content_key
     AND ips.serving_eligible = TRUE
    LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id
    CROSS JOIN LATERAL (
      SELECT o.currency, o.list_price, o.merchant_effective_price, o.availability,
             o.inventory_quantity, ${OFFER_AVAILABILITY_TIER_SQL} AS availability_tier
      FROM catalog_offers o
      WHERE o.product_key = p.product_key
        AND o.suppressed_at IS NULL
        AND COALESCE(o.merchant_effective_price, o.list_price) > 0
        AND upper(trim(coalesce(o.currency, ''))) = ${currencyBind}
        AND (nullif(upper(trim(coalesce(o.market, ''))), '') IS NULL OR upper(trim(o.market)) = ANY(${marketsBind}::text[]))${seedCurrencyGuard}
      ORDER BY ${OFFER_AVAILABILITY_TIER_SQL},
               COALESCE(o.merchant_effective_price, o.list_price) ASC,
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

function buildSeedsDirectQuery({ querySpec, markets, currency, brandScope, categoryScope, candidateLimit }) {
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

  const whereClauses = [
    "eps.status = 'active'",
    `upper(trim(coalesce(eps.market, ''))) = ANY(${marketsBind}::text[])`,
    `${seedCurrencySql('eps')} = ${currencyBind}`,
    `${numericPrice} > 0`,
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
          AND cp_link.suppressed_at IS NULL
      )
    )`,
    `NOT EXISTS (
      SELECT 1 FROM catalog_products cp_src
      WHERE cp_src.source_product_id = eps.external_product_id
        AND cp_src.suppressed_at IS NULL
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
      eps.attached_product_key,
      eps.status,
      eps.seed_data,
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

function normalizeDirectRow(row, sourceTable, servingCurrency) {
  if (!row || typeof row !== 'object') return null;
  const table = row.source_table || sourceTable;

  if (table === 'external_product_seeds') {
    const seedData = isObject(row.seed_data) ? row.seed_data : {};
    const snapshot = isObject(seedData.snapshot) ? seedData.snapshot : {};
    if (isSeedSuppressed(row, seedData, snapshot)) return null;

    const currency = resolveSeedAgreedCurrency(row, seedData, snapshot);
    if (!currency || currency !== servingCurrency) return null;

    const price = parsePositivePrice(row.price ?? row.price_amount ?? seedData.price_amount ?? snapshot.price_amount);
    if (price === null) return null;

    const availability = row.availability ?? seedData.availability ?? snapshot.availability ?? null;
    const inStock = resolveInStockFlag(availability, null);
    if (inStock === false) return null;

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
    const url = row.canonical_url || row.destination_url || snapshot.canonical_url || snapshot.destination_url || null;

    return {
      source_table: 'external_product_seeds',
      source: 'external_seed',
      platform: 'external_seed',
      status: 'active',
      product_id: productId,
      external_product_id: row.external_product_id || productId,
      source_product_id: row.external_product_id || null,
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
      price,
      currency,
      availability: availability || undefined,
      in_stock: inStock,
    };
  }

  if (isCatalogRowSuppressedOrInactive(row)) return null;
  const currency = String(row.currency || '').trim().toUpperCase();
  if (!currency || currency !== servingCurrency) return null;

  const price = parsePositivePrice(row.price ?? row.merchant_effective_price ?? row.list_price);
  if (price === null) return null;

  const inventoryQuantity =
    row.inventory_quantity !== null && row.inventory_quantity !== undefined && String(row.inventory_quantity).trim() !== ''
      ? Number(row.inventory_quantity)
      : null;
  const inStock = resolveInStockFlag(row.availability, inventoryQuantity);
  if (inStock === false) return null;

  const merchantId = String(row.merchant_id || '').trim();
  const productId = String(row.product_key || row.source_product_id || '').trim();
  if (!merchantId || !productId) return null;

  const url = row.canonical_url || row.pivota_canonical_url || null;
  const source = String(row.platform || '').trim().toLowerCase() === 'external_seed' ? 'external_seed' : 'catalog';

  return {
    source_table: 'catalog_products',
    source,
    platform: row.platform || null,
    status: 'active',
    product_id: productId,
    product_key: row.product_key || null,
    source_product_id: row.source_product_id || null,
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
    ...(row.availability ? { availability: row.availability } : {}),
    ...(Number.isFinite(inventoryQuantity) ? { inventory_quantity: inventoryQuantity } : {}),
    in_stock: inStock,
  };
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
  const resolvedCurrency = input.servingCurrency
    ? String(input.servingCurrency).trim().toUpperCase()
    : resolveServingCurrency(input.market, env);
  const baseServed = servedMarkets(env);
  const resolvedMarket = marketAssumed ? baseServed[0] : rawMarket;

  if (!resolvedCurrency || (!marketAssumed && !resolveServingCurrency(rawMarket, env))) {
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
        env,
      });
      const res = await queryFn(built.sql, built.params, { timeoutMs: catalogRemainingMs });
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
        error: err?.message || String(err),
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
      });
      const res = await queryFn(built.sql, built.params, { timeoutMs: seedRemainingMs });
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
        error: err?.message || String(err),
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
  const ingestRows = (rows, sourceTable) => {
    for (const row of rows) {
      const card = normalizeDirectRow(row, sourceTable, resolvedCurrency);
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
