const { reviewAvailability } = require('./pdpPublicEvidence');
const { createHash, randomUUID } = require('crypto');
const logger = require('../logger');
const dbModule = require('../db');
const { sharedCacheWritesAllowed } = require('../guardrails/syntheticContext');

const { getPool, query, withClient } = dbModule;

// Read off the module object: suites that mock ../db without it keep today's behaviour.
function isDbUnavailable(err) {
  return typeof dbModule.isDbUnavailableError === 'function' ? dbModule.isDbUnavailableError(err) : false;
}
const {
  EXTERNAL_SEED_MERCHANT_ID,
  buildExternalSeedProduct,
  collectCachedSeedImageUrls,
  normalizeExternalSeedPrice,
} = require('./externalSeedProducts');
const { pickElectronicsMeta } = require('../pdpBuilder');
const {
  _internals: productGroundingResolverInternals = {},
} = require('./productGroundingResolver');
const {
  normalizePdpImageUrl,
  buildPdpImageDedupeKey,
} = require('../utils/pdpImageUrls');
const {
  resolveCanonicalCatalogEntityGroup,
} = require('./catalogEntityResolution');
const { activeProductsCacheSourceWhere } = require('./activeCatalogSourceSql');
const { isExternalSeedLaneProduct } = require('./externalSeedLane');
const { isKnownRetailer } = require('./offerSellerIdentity');
const {
  summarizePdpPayloadContract,
} = require('./pdpIdentityPayloadDrift');
const {
  upsertCatalogRowTrustForSourceListingRefs,
} = require('./catalogRowTrustUpserter');
const { isShadeLineCardCollapseEnabled } = require('./shadeLineCardCollapse');
const {
  applyShadeLineGrouping,
  buildStoreKey: buildShadeLineStoreKey,
  collectAdoptableV1LineIds,
  extractShadeLineCandidate,
  isShadeLineRuleEnabled,
  SHADE_LINE_REFUSALS,
} = require('./shadeLineRule');

const normalizeResolverText =
  typeof productGroundingResolverInternals.normalizeTextForResolver === 'function'
    ? productGroundingResolverInternals.normalizeTextForResolver
    : (value) => String(value || '').trim().toLowerCase();

const tokenizeResolverQuery =
  typeof productGroundingResolverInternals.tokenizeNormalizedResolverQuery === 'function'
    ? productGroundingResolverInternals.tokenizeNormalizedResolverQuery
    : (value) =>
        String(value || '')
          .trim()
          .toLowerCase()
          .split(/\s+/g)
          .filter(Boolean);

const PDP_IDENTITY_GRAPH_ENABLED =
  String(process.env.PDP_IDENTITY_GRAPH_ENABLED || '').trim().toLowerCase() === 'true';
const PDP_IDENTITY_GRAPH_AUTO_ENABLE_LIVE =
  String(process.env.PDP_IDENTITY_GRAPH_AUTO_ENABLE_LIVE || '').trim().toLowerCase() === 'true';
const PDP_IDENTITY_GRAPH_CONFIGURED_BRAND_ALLOWLIST = String(
  process.env.PDP_IDENTITY_GRAPH_BRAND_ALLOWLIST || '',
)
  .split(',')
  .map((item) => normalizeResolverText(item))
  .filter(Boolean);
const PDP_IDENTITY_GRAPH_CURATED_BRAND_ALLOWLIST_ADDITIONS = Object.freeze([
  'beauty of joseon',
  'fenty beauty',
  'tom ford beauty',
]);
const PDP_IDENTITY_GRAPH_BRAND_ALLOWLIST = new Set([
  ...PDP_IDENTITY_GRAPH_CONFIGURED_BRAND_ALLOWLIST,
  ...(PDP_IDENTITY_GRAPH_CONFIGURED_BRAND_ALLOWLIST.length
    ? PDP_IDENTITY_GRAPH_CURATED_BRAND_ALLOWLIST_ADDITIONS
    : []),
]);
const PDP_IDENTITY_GRAPH_REVIEW_QUEUE_LIMIT = Math.max(
  1,
  Math.min(1000, Number(process.env.PDP_IDENTITY_GRAPH_REVIEW_QUEUE_LIMIT || 250) || 250),
);
const PDP_IDENTITY_COVERAGE_DEFAULT_BEAUTY_VERTICALS = Object.freeze([
  'beauty',
  'bodycare',
  'fragrance',
  'haircare',
  'makeup',
  'skincare',
]);
const PDP_IDENTITY_GRAPH_LIVE_CACHE_TTL_MS = Math.max(
  0,
  Math.min(10 * 60 * 1000, Number(process.env.PDP_IDENTITY_GRAPH_LIVE_CACHE_TTL_MS || 10 * 60 * 1000) || 0),
);
const liveSyntheticPdpCache = new Map();
const liveSyntheticPdpInflight = new Map();
// Budget for a live synthetic-PDP read.
//
// The in-flight map hands its stored promise to every concurrent caller for the
// same key and evicts it only when that promise settles. A read that never
// settles is therefore never evicted, and the key stays poisoned for the life
// of the process — the failure mode that made three sitemap PDPs return zero
// bytes indefinitely (see resolveCatalogProductRefFromPivotaSignature in
// src/server.js). Bounding the promise BEFORE it is stored is what makes the
// map self-healing.
//
// Resolves to null on timeout rather than rejecting: every other failure in
// this path already degrades to null (see the .catch at the call site), and a
// live-read miss is meant to fall back, not to fail the PDP.
const LIVE_SYNTHETIC_PDP_BUDGET_MS = readTimeoutMsEnv(
  'PDP_IDENTITY_GRAPH_LIVE_READ_BUDGET_MS',
  15000,
  { min: 250, max: 120000 },
);
// Defense in depth: even with a budget, cap the map so a burst of distinct keys
// cannot grow it without bound.
const LIVE_SYNTHETIC_PDP_INFLIGHT_MAX_ENTRIES = Math.max(
  50,
  Number(process.env.PDP_IDENTITY_GRAPH_LIVE_INFLIGHT_MAX_ENTRIES || 300) || 300,
);

function withLiveSyntheticPdpBudget(promise, cacheKey) {
  const ms = LIVE_SYNTHETIC_PDP_BUDGET_MS;
  if (!ms) return promise;
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => {
        logger.warn(
          { cache_key: cacheKey, budget_ms: ms },
          'PDP identity graph live read exceeded budget; degrading to null',
        );
        resolve(null);
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function trimLiveSyntheticPdpInflight() {
  while (liveSyntheticPdpInflight.size >= LIVE_SYNTHETIC_PDP_INFLIGHT_MAX_ENTRIES) {
    const firstKey = liveSyntheticPdpInflight.keys().next().value;
    if (firstKey === undefined) break;
    liveSyntheticPdpInflight.delete(firstKey);
  }
}

const SAVINGS_PRESENTATION_FIELDS = Object.freeze([
  'payment_offer_evidence',
  'payment_offer_summary',
  'payment_offer_badges',
  'payment_pricing',
  'store_discount_evidence',
  'store_discount_summary',
  'store_discount_badges',
  'discount_evidence',
  'promotion_lines',
]);

function asString(value) {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  return String(value).trim();
}

function readTimeoutMsEnv(name, fallback, { min = 0, max = 300000 } = {}) {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

async function setIdentityWriteTransactionTimeouts(client) {
  if (!client || typeof client.query !== 'function') return;
  const lockTimeoutMs = readTimeoutMsEnv('PDP_IDENTITY_WRITE_LOCK_TIMEOUT_MS', 10000, {
    min: 0,
    max: 120000,
  });
  const statementTimeoutMs = readTimeoutMsEnv('PDP_IDENTITY_WRITE_STATEMENT_TIMEOUT_MS', 60000, {
    min: 0,
    max: 300000,
  });
  if (lockTimeoutMs > 0) {
    await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
  }
  if (statementTimeoutMs > 0) {
    await client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
  }
}

function stripNullBytesFromString(value) {
  return String(value || '').replace(/\u0000/g, '').replace(/\\u0000/gi, '');
}

function stripNullBytesFromUtf8String(value) {
  const cleaned = stripNullBytesFromString(value);
  const bytes = Buffer.from(cleaned, 'utf8');
  if (!bytes.includes(0)) return cleaned;
  return Buffer.from(bytes.filter((byte) => byte !== 0)).toString('utf8');
}

function sanitizeTextForPostgres(value) {
  if (value === null || value === undefined) return value;
  return stripNullBytesFromUtf8String(value);
}

// PostgreSQL JSONB rejects lone UTF-16 surrogates even though JSON.stringify
// legally emits them as escapes. Under /u a valid pair is a single code point.
// Normalize before encoding. Editing the serialized bytes can turn a literal
// backslash into a dangling escape and invalidate the entire batch.
function postgresJsonString(value) {
  return String(value).replace(/\u0000/g, '').replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
}

function sanitizeJsonForPostgres(value) {
  if (typeof value === 'string' || value instanceof String) return postgresJsonString(value);
  if (Array.isArray(value)) return value.map(sanitizeJsonForPostgres);
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value);
  const result = Object.fromEntries(entries.map(([key, candidate]) => [
    postgresJsonString(key), sanitizeJsonForPostgres(candidate),
  ]));
  // Never overwrite another option's evidence when two keys normalize alike.
  if (Object.keys(result).length !== entries.length) {
    const error = new Error('Identity JSON key collision after normalization');
    error.code = 'PDP_IDENTITY_JSON_KEY_COLLISION';
    throw error;
  }
  return result;
}

function stringifyPostgresJsonb(value) {
  return JSON.stringify(sanitizeJsonForPostgres(value || {}));
}

function cloneJsonSafe(value) {
  if (value == null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function pickSavingsPresentationFields(source) {
  if (!source || typeof source !== 'object') return {};
  return SAVINGS_PRESENTATION_FIELDS.reduce((out, field) => {
    if (Object.prototype.hasOwnProperty.call(source, field) && source[field] !== undefined) {
      out[field] = source[field];
    }
    return out;
  }, {});
}

function buildLiveSyntheticPdpCacheKey({ merchantId, productId } = {}) {
  const merchant = asString(merchantId);
  const product = asString(productId);
  if (!merchant || !product || PDP_IDENTITY_GRAPH_LIVE_CACHE_TTL_MS <= 0) return '';
  return `${merchant}::${product}`;
}

function readLiveSyntheticPdpCache(cacheKey) {
  if (!cacheKey) return undefined;
  const cached = liveSyntheticPdpCache.get(cacheKey);
  if (!cached) return undefined;
  if (Date.now() - cached.cachedAt > PDP_IDENTITY_GRAPH_LIVE_CACHE_TTL_MS) {
    liveSyntheticPdpCache.delete(cacheKey);
    return undefined;
  }
  return cloneJsonSafe(cached.value);
}

// Registers `promise` as the in-flight read every concurrent caller for `cacheKey` joins, and evicts it when it
// settles. A synthetic call (src/guardrails/syntheticContext.js) never LEADS: it awaits its own read unregistered,
// so no real caller is handed a page built for it. It may still have joined a real leader.
async function leadLiveSyntheticPdpJoin(cacheKey, promise) {
  if (!sharedCacheWritesAllowed()) return promise;
  trimLiveSyntheticPdpInflight();
  liveSyntheticPdpInflight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    if (liveSyntheticPdpInflight.get(cacheKey) === promise) {
      liveSyntheticPdpInflight.delete(cacheKey);
    }
  }
}

function writeLiveSyntheticPdpCache(cacheKey, value) {
  if (!cacheKey) return value;
  // Read-through only for a synthetic call (our own eval traffic, src/guardrails/syntheticContext.js): the
  // composed page can carry a product detail the backend built for it, and the key is shared with real callers.
  if (!sharedCacheWritesAllowed()) return value;
  liveSyntheticPdpCache.set(cacheKey, {
    cachedAt: Date.now(),
    value: cloneJsonSafe(value),
  });
  return value;
}

function buildActiveExternalSeedIdentityPredicate(alias = 'pdp_identity_listing') {
  const tableAlias = asString(alias) || 'pdp_identity_listing';
  return `(
    ${tableAlias}.source_kind <> 'external_seed'
    OR EXISTS (
      SELECT 1
      FROM external_product_seeds eps
      JOIN catalog_products cp
        -- ADR-009: match the external-seed mirror row by platform +
        -- source_system + source_product_id, NOT the legacy shared seller
        -- bucket (the retired sentinel merchant). External seeds now mirror
        -- under per-brand observed sellers (merch_obs_…), so the old seller
        -- conjunct excluded every served merch_obs_ seed from its own identity
        -- listing regardless of serving_eligible. Mirrors the #1772 inline fix
        -- in server.js; this shared helper (used by ~7 serving/PDP identity
        -- queries) was missed by it.
        ON cp.platform = 'external_seed'
       AND cp.source_system = 'external_product_seeds_mirror_v1'
       AND cp.source_product_id = eps.external_product_id
       AND cp.sync_status = 'live'
      JOIN index_pipeline_state ips
        ON ips.content_key = cp.content_key
       AND ips.serving_eligible = TRUE
      WHERE eps.external_product_id = ${tableAlias}.product_id
        AND eps.status = 'active'
    )
    -- Path-C minted canonicals (catalog_enrichment_agent_v1): same shape as
    -- the mirror arm above, but the seed links to its catalog row by
    -- attached_product_key — a minted row's source_product_id is a canonical
    -- name slug, never a seed id, so the mirror arm can't match it. Without
    -- this arm every minted canonical was invisible to the ~7 identity/serving
    -- queries on this predicate (live-read promotion scanned 0 candidates on
    -- the Jul-16 cohort). Same lane-omission class as the #1772 fix.
    OR EXISTS (
      SELECT 1
      FROM external_product_seeds eps
      JOIN catalog_products cp
        ON cp.source_system = 'catalog_enrichment_agent_v1'
       AND cp.product_key = eps.attached_product_key
       AND cp.sync_status = 'live'
      JOIN index_pipeline_state ips
        ON ips.content_key = cp.content_key
       AND ips.serving_eligible = TRUE
      WHERE eps.external_product_id = ${tableAlias}.product_id
        AND eps.status = 'active'
    )
  )`;
}

// ADR-009: the ONLY external-supply rows without a real seller of record are the
// legacy anonymous 'external_seed' bucket — its catalog_merchants row is a
// placeholder (merchant_name='External Seed'), not a seller. Per-brand observed
// sellers (merch_obs_…, catalog_merchants.status='observed') and connected
// merchants each own a real merchant_name, and #1770 re-keyed their identity
// listing onto that seller. So the group-member serving path must gate seller-name
// / merchant-join resolution on the legacy lump ONLY — never on merch_obs_.
// Extracted from the inline `merchant_id <> 'external_seed'` pins in server.js
// (flagged by the #1770 review as the same legacy-bucket bug shape as the
// EXISTS predicate above) so the concept lives in one place. NULL-safe by
// construction: for a NULL merchant_id the equality is UNKNOWN, so both the
// suppress branch and its NOT() negation fall through to "not the lump".
function buildLegacyExternalSeedLumpPredicate(alias = 'pdp_identity_listing') {
  const tableAlias = asString(alias) || 'pdp_identity_listing';
  return `${tableAlias}.merchant_id = '${EXTERNAL_SEED_MERCHANT_ID}'`;
}

function asPlainObject(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    const text = asString(value);
    if (text) return text;
  }
  return '';
}

function normalizeHexColor(value) {
  const text = asString(value).replace(/^#/, '').trim();
  if (/^[0-9a-f]{3}$/i.test(text)) {
    return `#${text
      .split('')
      .map((part) => `${part}${part}`)
      .join('')}`.toLowerCase();
  }
  if (/^[0-9a-f]{6}$/i.test(text)) return `#${text}`.toLowerCase();
  return '';
}

function clampColorChannel(value) {
  return Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
}

function rgbToHex([r, g, b]) {
  return `#${[r, g, b].map((value) => clampColorChannel(value).toString(16).padStart(2, '0')).join('')}`;
}

function inferShadeCodeSwatchHex(value) {
  const code = normalizeShadeCodeToken(value).toUpperCase();
  const match = /^([LMD])([NPY]?)(\d{2,3})$/.exec(code);
  if (!match) return '';
  const depth = match[1];
  const undertone = match[2] || 'N';
  const shadeNumber = Number(match[3]);
  const baseByDepth = {
    L: [226, 207, 185],
    M: [195, 155, 122],
    D: [142, 100, 76],
  };
  const referenceByDepth = { L: 110, M: 220, D: 330 };
  const base = baseByDepth[depth] || baseByDepth.M;
  const depthShift = Math.max(-0.8, Math.min(0.8, (shadeNumber - referenceByDepth[depth]) / 100));
  const undertoneShift = {
    N: [0, 0, 0],
    P: [8, -2, 4],
    Y: [10, 5, -10],
  }[undertone] || [0, 0, 0];
  const shadeShift = depthShift * -18;
  return rgbToHex([
    base[0] + shadeShift + undertoneShift[0],
    base[1] + shadeShift + undertoneShift[1],
    base[2] + shadeShift + undertoneShift[2],
  ]);
}

function uniqueStrings(values, limit = 100) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const text = asString(value);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function asFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function roundRatio(value, digits = 4) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  const power = Math.pow(10, Math.max(0, digits));
  return Math.round(numeric * power) / power;
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(asString(value));
}

function normalizeComparableUrl(value) {
  const raw = asString(value);
  if (!isHttpUrl(raw)) return '';
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    parsed.search = '';
    parsed.hostname = normalizeComparableHost(parsed.hostname);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname.toLowerCase()}`;
  } catch {
    return '';
  }
}

function normalizeComparableHost(value) {
  const host = asString(value).toLowerCase().replace(/\.+$/, '');
  return host.startsWith('www.') ? host.slice(4) : host;
}

function normalizeComparableDomain(value) {
  const raw = asString(value);
  if (!raw) return '';
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(raw)) return normalizeComparableHost(raw);
  try {
    const parsed = new URL(raw);
    return normalizeComparableHost(parsed.hostname);
  } catch {
    return '';
  }
}

function normalizeCompactComparableToken(value) {
  return normalizeResolverText(value).replace(/[^a-z0-9]+/g, '');
}

function collectUniqueDomains(values, limit = 24) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const domain = normalizeComparableDomain(value);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    out.push(domain);
    if (out.length >= limit) break;
  }
  return out;
}

function compactDomainCandidates(domain) {
  const normalized = normalizeComparableDomain(domain);
  if (!normalized) return [];
  const parts = normalized.split('.').filter(Boolean);
  const registered =
    parts.length >= 2
      ? parts[parts.length - 2]
      : parts[0] || '';
  const withoutCountrySubdomain =
    parts.length >= 3 && ['us', 'usa', 'uk', 'eu', 'global'].includes(parts[0])
      ? parts.slice(1).join('')
      : '';
  return uniqueStrings(
    [
      normalizeCompactComparableToken(normalized),
      normalizeCompactComparableToken(registered),
      normalizeCompactComparableToken(withoutCountrySubdomain),
      ...parts.map((part) => normalizeCompactComparableToken(part)),
    ],
    16,
  ).filter((item) => item.length >= 3 && !['com', 'net', 'org', 'shop', 'store'].includes(item));
}

function compactBrandCandidates(value) {
  const normalized = normalizeBrandToken(value);
  if (!normalized) return [];
  const compact = normalizeCompactComparableToken(normalized);
  const words = normalized
    .split(/\s+/g)
    .map((word) => normalizeCompactComparableToken(word))
    .filter(Boolean);
  const withoutDecorators = words.filter(
    (word) =>
      ![
        'by',
        'the',
        'us',
        'usa',
        'global',
        'official',
        'shop',
        'store',
        'beauty',
        'skincare',
      ].includes(word),
  );
  return uniqueStrings(
    [
      compact,
      withoutDecorators.join(''),
      ...withoutDecorators,
    ],
    16,
  ).filter((item) => item.length >= 4);
}

function looksLikeRelationMissing(err) {
  const message = String(err?.message || err || '').toLowerCase();
  return (
    message.includes('does not exist') &&
    (message.includes('pdp_identity_listing') ||
      message.includes('pdp_identity_review_queue') ||
      message.includes('pdp_identity_override') ||
      message.includes('catalog_row_trust'))
  );
}

function stableHash(prefix, parts) {
  const payload = JSON.stringify(parts || []);
  return `${prefix}_${createHash('sha1').update(payload).digest('hex').slice(0, 24)}`;
}

function buildSourceListingRef({ merchantId, productId }) {
  const mid = asString(merchantId);
  const pid = asString(productId);
  if (!mid || !pid) return '';
  return `${mid}:${pid}`;
}

function buildGroupMember(row) {
  const payload = asPlainObject(row?.source_payload) || {};
  const variantAxes = asPlainObject(row?.variant_axes) || {};
  const merchantName = firstNonEmptyString(
    row?.merchant_name,
    row?.merchantName,
    payload.merchant_name,
    payload.merchantName,
    payload.store_name,
    payload.storeName,
    payload.seller_name,
    payload.sellerName,
    payload.seller_of_record,
    payload.sellerOfRecord,
  );
  return {
    source_listing_ref: asString(row?.source_listing_ref),
    merchant_id: asString(row?.merchant_id),
    product_id: asString(row?.product_id),
    source_kind: asString(row?.source_kind),
    source_tier: asString(row?.source_tier),
    ...(Object.keys(payload).length ? { source_payload: payload } : {}),
    ...(merchantName ? { merchant_name: merchantName } : {}),
    ...(Object.keys(variantAxes).length ? { variant_axes: variantAxes } : {}),
    is_primary: row?.is_primary === true,
  };
}

function normalizeBrandToken(value) {
  return normalizeResolverText(value).replace(/\s+/g, ' ').trim();
}

function normalizeCompactBrandToken(value) {
  return normalizeBrandToken(value).replace(/\s+/g, '');
}

function buildBrandFilterTokens(value) {
  const normalized = normalizeBrandToken(value);
  const normalizedVariants = new Set();
  if (normalized) normalizedVariants.add(normalized);
  const connectorStripped = normalizeBrandToken(normalized.replace(/\b(?:and|plus)\b/g, ' '));
  if (connectorStripped) normalizedVariants.add(connectorStripped);
  const compactVariants = Array.from(normalizedVariants)
    .map((item) => item.replace(/\s+/g, ''))
    .filter(Boolean);
  return {
    normalized,
    normalizedVariants: Array.from(normalizedVariants),
    compactVariants: Array.from(new Set(compactVariants)),
    titlePatterns: Array.from(new Set(compactVariants.filter((item) => item.length >= 4).map((item) => `%${item}%`))),
  };
}

function normalizeExternalProductIdList(value) {
  const rawValues = Array.isArray(value) ? value : [value];
  return Array.from(
    new Set(
      rawValues
        .flatMap((item) => asString(item).split(','))
        .map((item) => asString(item))
        .filter(Boolean),
    ),
  );
}

function buildNormalizedBrandSqlExpression(expression) {
  return `trim(regexp_replace(regexp_replace(regexp_replace(lower(trim(${expression})), '[''’\`]+', '', 'g'), '[^[:alnum:]]+', ' ', 'g'), '\\s+', ' ', 'g'))`;
}

function normalizeTitleToken(value) {
  return normalizeResolverText(value).replace(/\s+/g, ' ').trim();
}

function normalizeAxisValue(value) {
  return normalizeResolverText(value)
    .replace(/[^\p{L}\p{N}.]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectDeepStrings(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string' || typeof value === 'number') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectDeepStrings(item, out));
    return out;
  }
  if (typeof value === 'object') {
    Object.values(value).forEach((item) => collectDeepStrings(item, out));
  }
  return out;
}

function parseQuantityToken(text, units) {
  const raw = normalizeResolverText(text);
  if (!raw) return '';
  const unitPattern = units.join('|').replace(/\s+/g, '\\s*');
  const match = raw.match(new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*(${unitPattern})\\b`, 'i'));
  if (!match) return '';
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return '';
  const unit = asString(match[2]).toLowerCase().replace(/\s+/g, '');
  return `${amount}${unit}`;
}

function parsePackToken(text) {
  const raw = normalizeResolverText(text);
  if (!raw) return '';
  const explicit = raw.match(/\b(pack of|set of)\s*(\d+)\b/i);
  if (explicit) return `${Number(explicit[2]) || 0}pack`;
  const short = raw.match(/\b(\d+)\s*(pack|ct|count|pcs|pieces)\b/i);
  if (short) return `${Number(short[1]) || 0}pack`;
  if (/\bduo\b/i.test(raw)) return '2pack';
  if (/\btrio\b/i.test(raw)) return '3pack';
  return '';
}

const SHADE_FAMILY_CONTEXT_TOKENS = Object.freeze([
  'base',
  'bb cream',
  'blush',
  'bronzer',
  'brightener',
  'brow',
  'brow pencil',
  'complexion',
  'concealer',
  'contour',
  'corrector',
  'diamond veil',
  'eyeliner',
  'eye brightener',
  'coverage',
  'eye shadow',
  'eyeshadow',
  'foundation',
  'glow tint',
  'highlighter',
  'lash line',
  'lip',
  'lipstick',
  'luminizer',
  'mascara',
  'makeup',
  'powder',
  'shade',
  'skin stick',
  'skinstick',
  'skin tint',
  'tint',
  'tinted',
  'tone',
]);

const LOCALE_LIKE_AXIS_VALUES = new Set([
  'us',
  'usa',
  'uk',
  'eu',
  'fr',
  'de',
  'es',
  'it',
  'ca',
  'au',
  'jp',
  'kr',
  'cn',
]);

function normalizeShadeCodeToken(value) {
  const compact = normalizeAxisValue(value).replace(/[^a-z0-9]+/gi, '').toLowerCase();
  if (!compact) return '';
  if (/^(?:spf|pa|uv|upf)\d+/i.test(compact)) return '';
  if (/^(?:[a-z]{2,3}\d{2,4}[a-z]?|\d{2,4}[a-z]{1,2})$/i.test(compact)) return compact;
  return '';
}

function extractTrailingShadeCodeToken(value) {
  const normalized = normalizeAxisValue(value);
  if (!normalized) return '';
  const tokens = normalized.split(/\s+/g).filter(Boolean);
  for (let idx = tokens.length - 1; idx >= Math.max(0, tokens.length - 4); idx -= 1) {
    const token = asString(tokens[idx]);
    const previousToken = asString(tokens[idx - 1]).toLowerCase();
    if (/^\d{1,4}[a-z]{0,2}$/i.test(token) && !/^(?:spf|pa|uv|upf)$/.test(previousToken)) {
      return token.toLowerCase();
    }
    const code = normalizeShadeCodeToken(tokens[idx]);
    if (code) return code;
  }
  return '';
}

function extractTrailingShadeDescriptor(value) {
  const raw = asString(value);
  const match = raw.match(/\s+[—–-]\s+(.{1,80})$/);
  if (!match) return '';
  const candidate = normalizeAxisValue(match[1]);
  if (!candidate) return '';
  const tokens = candidate.split(/\s+/g).filter(Boolean);
  if (tokens.length > 6) return '';
  if (/^(?:refill|mini|jumbo|travel size|full size|standard|regular|set|bundle)$/i.test(candidate)) return '';
  return candidate;
}

function stripTrailingShadeDescriptorFromTitle(title, descriptor) {
  const raw = asString(title);
  const normalizedDescriptor = normalizeAxisValue(descriptor);
  if (!raw || !normalizedDescriptor) return title;
  const match = raw.match(/\s+[—–-]\s+(.{1,80})$/);
  if (!match) return title;
  if (normalizeAxisValue(match[1]) !== normalizedDescriptor) return title;
  return raw.slice(0, match.index).trim();
}

function hasShadeFamilyContext(product) {
  const haystack = normalizeTitleToken(
    collectDeepStrings([
      product?.title,
      product?.name,
      product?.display_name,
      product?.subtitle,
      product?.product_type,
      product?.category,
      product?.category_path,
      product?.department,
      product?.tags,
    ]).join(' '),
  );
  if (!haystack) return false;
  return SHADE_FAMILY_CONTEXT_TOKENS.some((token) => {
    const normalizedToken = normalizeTitleToken(token);
    if (!normalizedToken) return false;
    const escaped = normalizedToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(haystack);
  });
}

function collectVariantCategoryContext(product) {
  return normalizeTitleToken(
    collectDeepStrings([
      product?.title,
      product?.name,
      product?.display_name,
      product?.subtitle,
      product?.description,
      product?.product_type,
      product?.category,
      product?.category_path,
      product?.department,
      product?.tags,
      product?.variants?.map((variant) => [
        variant?.option_name,
        variant?.optionName,
        variant?.axis_kind,
        variant?.axisKind,
        variant?.display_label,
        variant?.displayLabel,
        variant?.options,
      ]),
    ]).join(' '),
  );
}

function allowsColorAxisForProduct(product) {
  const haystack = collectVariantCategoryContext(product);
  if (!haystack) return false;
  return /\b(tinted?|skin tint|shade|undertones?|skin undertones?|color correct|colour correct|tone up|tone correct|lip tint|lipstick|lip gloss|lip oil|lip balm|lip liner|lip pencil|foundation|concealer|bronzer|blush|highlighter|diamond veil|powder|eyeshadow|eyeliner|brow|mascara|makeup|cosmetic)\b/i.test(
    haystack,
  );
}

function isSkincareLikeProduct(product) {
  const haystack = collectVariantCategoryContext(product);
  if (!haystack) return false;
  return /\b(serum|essence|ampoule|moisturi[sz]er|cream|cleanser|toner|lotion|balm|mask|treatment|sunscreen|spf|sun protection|skin care|skincare|barrier|retinol|niacinamide|vitamin c|acid)\b/i.test(
    haystack,
  );
}

function shouldSuppressColorAxisValue(product, value) {
  const normalized = normalizeAxisValue(value).toLowerCase();
  if (!normalized) return true;
  if (!allowsColorAxisForProduct(product)) return true;
  if (/^(?:default|default title|title|option|standard default|single item|one piece|single piece|1\s*pieces?|1\s*pcs?)$/i.test(normalized)) return true;
  if (isLikelyVariantIdentityToken(normalized)) return true;
  if (LOCALE_LIKE_AXIS_VALUES.has(normalized)) return true;
  return false;
}

function extractMultiPageShadeFamilyCandidate(product) {
  if (!allowsColorAxisForProduct(product)) return null;
  if (!hasShadeFamilyContext(product)) return null;
  const title = firstNonEmptyString(product?.title, product?.name, product?.display_name);
  const titleCode = extractTrailingShadeCodeToken(title);
  const titleDescriptor = titleCode || extractTrailingShadeDescriptor(title);
  if (!titleDescriptor) return null;

  const officialUrl = extractOfficialUrl(product);
  const officialHandle = extractOfficialHandle(product, officialUrl);
  const handleCode = extractTrailingShadeCodeToken(officialHandle);
  if (titleCode && handleCode && handleCode !== titleCode) return null;

  const titleWithoutDescriptor = stripTrailingShadeDescriptorFromTitle(title, titleDescriptor);
  const strippedTitleCore = stripAxisTokensFromTitle(titleWithoutDescriptor, { shade: titleDescriptor });
  const titleCore = normalizeTitleToken(strippedTitleCore);
  if (!titleCore || titleCore === normalizeTitleToken(title)) return null;

  return {
    axis: 'shade',
    value: titleDescriptor,
    title_core_norm: titleCore,
    ...(officialHandle ? { official_handle: officialHandle } : {}),
  };
}

function pickIdentityVariant(product) {
  const defaultVariantId = firstNonEmptyString(
    product?.default_variant_id,
    product?.defaultVariantId,
    product?.selected_variant_id,
    product?.selectedVariantId,
  );
  const variants = asArray(product?.variants);
  return (
    variants.find((item) => firstNonEmptyString(item?.variant_id, item?.id) === defaultVariantId) ||
    variants[0] ||
    null
  );
}

function collectVariantOptionEntries(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => ({
        name: firstNonEmptyString(item?.name, item?.label, item?.key),
        value: firstNonEmptyString(item?.value, item?.text, item?.option, item?.name),
      }))
      .filter((item) => item.name || item.value);
  }
  const objectValue = asPlainObject(value);
  if (!objectValue) return [];
  return Object.entries(objectValue)
    .map(([name, optionValue]) => ({
      name,
      value: firstNonEmptyString(optionValue?.value, optionValue?.text, optionValue),
    }))
    .filter((item) => item.name || item.value);
}

function collectIdentityVariantOptionEntries(variant) {
  if (!variant) return [];
  return uniqueStrings(
    [
      ...collectVariantOptionEntries(variant?.options).map((item) =>
        JSON.stringify({ name: item.name, value: item.value }),
      ),
      ...collectVariantOptionEntries(variant?.selected_options).map((item) =>
        JSON.stringify({ name: item.name, value: item.value }),
      ),
      ...collectVariantOptionEntries(variant?.selectedOptions).map((item) =>
        JSON.stringify({ name: item.name, value: item.value }),
      ),
      JSON.stringify({
        name: firstNonEmptyString(variant?.option_name, variant?.optionName),
        value: firstNonEmptyString(
          variant?.option_value,
          variant?.optionValue,
          variant?.option1,
          variant?.option2,
          variant?.option3,
        ),
      }),
    ]
      .map((item) => {
        try {
          return JSON.parse(item);
        } catch {
          return null;
        }
      })
      .filter((item) => item && (item.name || item.value))
      .map((item) => `${item.name}:::${item.value}`),
    24,
  ).map((item) => {
    const [name, value] = String(item || '').split(':::');
    return {
      name: asString(name),
      value: asString(value),
    };
  });
}

function collectVariantOptionTexts(variant) {
  if (!variant) return [];
  return uniqueStrings(
    [
      variant?.title,
      variant?.option1,
      variant?.option2,
      variant?.option3,
      ...collectIdentityVariantOptionEntries(variant).map((item) => item.value),
    ],
    16,
  );
}

function hasExplicitIdentityVariantSelection(product) {
  const selectedVariantId = firstNonEmptyString(
    product?.default_variant_id,
    product?.defaultVariantId,
    product?.selected_variant_id,
    product?.selectedVariantId,
  );
  if (selectedVariantId) return true;
  const variantTitle = normalizeAxisValue(
    firstNonEmptyString(product?.variant_title, product?.variantTitle),
  );
  const baseTitle = normalizeAxisValue(
    firstNonEmptyString(product?.title, product?.name, product?.display_name),
  );
  if (variantTitle && variantTitle !== baseTitle) return true;
  const selectedEntries = [
    ...collectVariantOptionEntries(product?.selected_options),
    ...collectVariantOptionEntries(product?.selectedOptions),
  ];
  return selectedEntries.some((item) => normalizeAxisValue(item?.value));
}

function parseGenericSizeToken(text) {
  const raw = normalizeAxisValue(text);
  if (!raw) return '';
  if (/\bfull size\b/i.test(raw)) return 'full size';
  if (/\brefill\b/i.test(raw)) return 'refill';
  if (/\btravel size\b/i.test(raw)) return 'travel size';
  if (/\bone size\b/i.test(raw)) return 'one size';
  if (/\bjumbo\b/i.test(raw)) return 'jumbo';
  if (/\bmini\b/i.test(raw)) return 'mini';
  if (/\bstandard\b/i.test(raw)) return 'standard';
  if (/\bregular\b/i.test(raw)) return 'regular';
  return '';
}

function isLikelyVariantIdentityToken(value) {
  const normalized = normalizeAxisValue(value);
  if (!normalized) return false;
  const compact = normalized.replace(/[\s-]+/g, '');
  if (/^\d{8,14}$/.test(compact)) return true;
  return /^[a-z]{0,4}\d{6,}[a-z0-9-]*$/i.test(normalized) && normalized.length >= 8 && !/\s/.test(normalized);
}

function inferAxisFromGenericOptionValue(value) {
  const normalized = normalizeAxisValue(value);
  if (!normalized) return null;
  if (/^(?:default|default title|title|option|standard default|single item|one piece|single piece|1\s*pieces?|1\s*pcs?)$/i.test(normalized)) return null;
  if (isLikelyVariantIdentityToken(normalized)) return null;
  const volume = parseQuantityToken(normalized, ['ml', 'm l', 'g', 'kg', 'oz', 'fl oz']);
  if (volume) return { volume };
  const pack = parsePackToken(normalized);
  if (pack) return { pack };
  const size = parseGenericSizeToken(normalized);
  if (size) return { size };
  if (normalized.split(/\s+/g).length <= 8) {
    return { shade: normalized };
  }
  return null;
}

function inferAxisFromExplicitVariant(product) {
  if (!hasExplicitIdentityVariantSelection(product)) return {};
  const variant = pickIdentityVariant(product);
  const optionEntries = collectIdentityVariantOptionEntries(variant);
  for (const option of optionEntries) {
    const name = normalizeResolverText(option?.name);
    if (!name) continue;
    if (!['variant', 'option', 'style', 'type', 'finish', 'selection'].some((token) => name.includes(token))) {
      continue;
    }
    const inferred = inferAxisFromGenericOptionValue(option?.value);
    if (inferred) return inferred;
  }
  const fallbackTexts = [
    firstNonEmptyString(product?.variant_title, product?.variantTitle),
    firstNonEmptyString(variant?.title),
  ];
  for (const text of fallbackTexts) {
    const inferred = inferAxisFromGenericOptionValue(text);
    if (inferred) return inferred;
  }
  return {};
}

function parseCompoundNamedAxisValue(optionName, optionValue, names) {
  const rawName = asString(optionName);
  const rawValue = asString(optionValue);
  if (!rawName || !rawValue || !Array.isArray(names) || !names.length) return '';
  if (!/[\/|]/.test(rawName) || !/[\/|]/.test(rawValue)) return '';
  const nameParts = rawName
    .split(/[\/|]/g)
    .map((part) => normalizeResolverText(part))
    .filter(Boolean);
  const valueParts = rawValue
    .split(/[\/|]/g)
    .map((part) => normalizeAxisValue(part))
    .filter(Boolean);
  if (nameParts.length < 2 || nameParts.length !== valueParts.length) return '';
  const targetIdx = nameParts.findIndex((part) => names.some((candidate) => part.includes(candidate)));
  return targetIdx >= 0 ? valueParts[targetIdx] || '' : '';
}

function parseNamedAxisFromOptions(product, names) {
  const variant = pickIdentityVariant(product);
  const optionEntries = [
    ...collectIdentityVariantOptionEntries(variant),
    ...collectVariantOptionEntries(product?.selected_options),
    ...collectVariantOptionEntries(product?.selectedOptions),
  ];
  for (const option of optionEntries) {
    const name = normalizeResolverText(option?.name);
    if (!name) continue;
    if (!names.some((candidate) => name.includes(candidate))) continue;
    const value =
      parseCompoundNamedAxisValue(option?.name, option?.value, names) ||
      normalizeAxisValue(option?.value);
    if (/^(?:default|default title|title|option|standard default|single item|one piece|single piece|1\s*pieces?|1\s*pcs?)$/i.test(value)) continue;
    if (isLikelyVariantIdentityToken(value)) continue;
    if (value) return value;
  }
  const flatCandidates = [
    product?.color,
    product?.colour,
    product?.shade,
    variant?.color,
    variant?.colour,
    variant?.shade,
    variant?.option1,
    variant?.option2,
    variant?.option3,
  ];
  for (const candidate of flatCandidates) {
    const value = normalizeAxisValue(candidate);
    if (!value) continue;
    if (/^(?:default|default title|title|option|standard default|single item|one piece|single piece|1\s*pieces?|1\s*pcs?)$/i.test(value)) continue;
    if (isLikelyVariantIdentityToken(value)) continue;
    return value;
  }
  return '';
}

function isValidSizeAxisValue(value) {
  const normalized = normalizeAxisValue(value);
  if (!normalized) return false;
  if (parseGenericSizeToken(normalized)) return true;
  if (parseQuantityToken(normalized, ['ml', 'm l', 'g', 'kg', 'oz', 'fl oz'])) return true;
  return false;
}

function extractVariantAxes(product) {
  const variants = asArray(product?.variants);
  const identityVariant = pickIdentityVariant(product);
  const inferredGenericAxis = inferAxisFromExplicitVariant(product);
  const texts = uniqueStrings(
    collectDeepStrings([
      product?.title,
      product?.name,
      product?.display_name,
      product?.subtitle,
      product?.variant_title,
      product?.product_type,
      collectVariantOptionTexts(identityVariant),
    ]),
    32,
  );
  const joined = texts.join(' ');
  const namedSize = parseNamedAxisFromOptions(product, ['size']);
  const normalizedNamedSize = isValidSizeAxisValue(namedSize) ? namedSize : '';
  const titleOrContextSize =
    inferredGenericAxis.size ||
    (/\btravel size\b/i.test(joined)
      ? 'travel size'
      : /\bjumbo\b/i.test(joined)
        ? 'jumbo'
        : /\bmini\b/i.test(joined)
          ? 'mini'
          : '');
  const namedGenericSize = parseGenericSizeToken(normalizedNamedSize);
  const namedVolume = parseQuantityToken(normalizedNamedSize, ['ml', 'm l', 'g', 'kg', 'oz', 'fl oz']);
  const size =
    (variants.length > 1 && normalizedNamedSize ? normalizedNamedSize : '') ||
    titleOrContextSize ||
    (namedGenericSize && namedVolume ? normalizedNamedSize : '') ||
    namedGenericSize;
  const volume =
    inferredGenericAxis.volume ||
    namedVolume ||
    parseQuantityToken(joined, ['ml', 'm l', 'g', 'kg', 'oz', 'fl oz']);
  const pack = inferredGenericAxis.pack || parsePackToken(joined);
  const shadeFamily = extractMultiPageShadeFamilyCandidate(product);
  const rawColor = parseNamedAxisFromOptions(product, ['color', 'colour']) || inferredGenericAxis.color;
  const rawShade =
    parseNamedAxisFromOptions(product, ['shade', 'tone', 'hue']) ||
    inferredGenericAxis.shade ||
    (!rawColor ? shadeFamily?.value : '');
  const scent =
    parseNamedAxisFromOptions(product, ['scent', 'scents', 'fragrance', 'fragrances']) ||
    inferredGenericAxis.scent;
  const formula =
    parseNamedAxisFromOptions(product, ['formula', 'formula variant', 'formula type', 'variant formula']) ||
    inferredGenericAxis.formula;
  const color = shouldSuppressColorAxisValue(product, rawColor) ? '' : rawColor;
  const shade = shouldSuppressColorAxisValue(product, rawShade) ? '' : rawShade;
  const normalized = {
    ...(size ? { size } : {}),
    ...(volume ? { volume } : {}),
    ...(pack ? { pack } : {}),
    ...(shade ? { shade } : {}),
    ...(color ? { color } : {}),
    ...(scent ? { scent } : {}),
    ...(formula ? { formula } : {}),
    multi_variant: variants.length > 1,
  };
  return normalized;
}

function serializeVariantAxes(axes) {
  const source = asPlainObject(axes) || {};
  const pairs = ['size', 'volume', 'pack', 'shade', 'color', 'scent', 'formula']
    .map((key) => [key, normalizeAxisValue(source[key])])
    .filter(([, value]) => Boolean(value));
  if (!pairs.length) return '';
  return pairs.map(([key, value]) => `${key}:${value}`).join('|');
}

function buildAxisValuePattern(value) {
  const normalized = normalizeResolverText(value);
  if (!normalized) return '';
  return normalized
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/floz/g, 'fl\\s*oz')
    .replace(/([0-9])([a-z])/gi, '$1\\s*$2')
    .replace(/([a-z])([0-9])/gi, '$1\\s*$2')
    .replace(/\s+/g, '\\s+');
}

function stripAxisTokensFromTitle(title, axes) {
  let normalized = normalizeTitleToken(title);
  const values = ['size', 'volume', 'pack', 'shade', 'color', 'scent', 'formula']
    .map((key) => normalizeResolverText(axes?.[key]))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const value of values) {
    if (!value) continue;
    const pattern = buildAxisValuePattern(value);
    if (!pattern) continue;
    normalized = normalized.replace(new RegExp(`\\b${pattern}\\b`, 'g'), ' ');
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

function extractOfficialHandle(product, officialUrl) {
  const explicit = firstNonEmptyString(
    product?.handle,
    product?.product_handle,
    product?.platform_metadata?.handle,
    product?.platformMetadata?.handle,
    product?.seed_data?.handle,
    product?.raw?.handle,
  );
  if (explicit) return normalizeTitleToken(explicit);
  const normalizedUrl = normalizeComparableUrl(officialUrl);
  if (!normalizedUrl) return '';
  try {
    const parsed = new URL(normalizedUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const productsIdx = parts.findIndex((part) => part === 'products');
    const handle =
      productsIdx >= 0 && parts[productsIdx + 1]
        ? parts[productsIdx + 1]
        : parts[parts.length - 1] || '';
    return normalizeTitleToken(handle);
  } catch {
    return '';
  }
}

function extractOfficialUrl(product) {
  const candidates = [
    product?.canonical_url,
    product?.canonicalUrl,
    product?.destination_url,
    product?.destinationUrl,
    product?.url,
    product?.product_url,
    product?.productUrl,
    product?.online_store_url,
    product?.onlineStoreUrl,
    product?.source_url,
    product?.sourceUrl,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeComparableUrl(candidate);
    if (!normalized) continue;
    // A listing URL on a known third-party retailer host (ulta.com, dermstore.com, …)
    // is where the seed was OBSERVED, not the brand's official page. Treating it as
    // official poisons official_domain/official_url for every downstream consumer
    // (canonical URL minting, brand verification, first-party gating) — see #1784.
    if (isKnownRetailer(normalizeComparableDomain(normalized))) continue;
    return normalized;
  }
  return '';
}

function extractStrongIdentity(product, axes) {
  const gtins = uniqueStrings(
    collectDeepStrings([
      product?.gtin,
      product?.gtin12,
      product?.gtin13,
      product?.gtin14,
      product?.barcode,
      product?.barcodes,
      product?.upc,
      product?.ean,
      product?.isbn,
      product?.variants?.map((item) => [item?.gtin, item?.barcode, item?.upc, item?.ean]),
    ])
      .map((item) => asString(item).replace(/[^0-9]/g, ''))
      .filter((item) => item.length >= 8),
    6,
  );
  const officialUrl = extractOfficialUrl(product);
  const officialDomain = normalizeComparableDomain(officialUrl);
  const officialHandle = extractOfficialHandle(product, officialUrl);
  const mpn = firstNonEmptyString(
    product?.mpn,
    product?.manufacturer_part_number,
    product?.manufacturerPartNumber,
    product?.variants?.[0]?.mpn,
  );
  const stableVariantId =
    asArray(product?.variants).length <= 1
      ? firstNonEmptyString(
          product?.default_variant_id,
          product?.defaultVariantId,
          product?.variants?.[0]?.variant_id,
          product?.variants?.[0]?.sku_id,
          product?.variants?.[0]?.sku,
        )
      : '';
  return {
    ...(gtins.length ? { gtins } : {}),
    ...(mpn ? { mpn: normalizeTitleToken(mpn) } : {}),
    ...(officialUrl ? { official_url: officialUrl } : {}),
    ...(officialDomain ? { official_domain: officialDomain } : {}),
    ...(officialHandle ? { official_handle: officialHandle } : {}),
    ...(stableVariantId ? { stable_variant_id: normalizeTitleToken(stableVariantId) } : {}),
    ...(serializeVariantAxes(axes) ? { variant_axes_signature: serializeVariantAxes(axes) } : {}),
  };
}

// The title with the brand prefix and the variant-axis tokens removed, and nothing else.
// normalizeTitleCore goes further and drops qualifier words (refill, travel, size, …) and the
// tokenizer's stopwords. That is what lets two sellers' spellings of one product meet in one
// soft-exact key, and also what makes "Travel-Size X" and "X" identical there.
function normalizeTitleWithoutBrandOrAxes(title, brand, axes) {
  let normalized = normalizeTitleToken(title);
  const brandToken = normalizeBrandToken(brand);
  if (brandToken && normalized.startsWith(`${brandToken} `)) {
    normalized = normalized.slice(brandToken.length).trim();
  }
  return stripAxisTokensFromTitle(normalized, axes);
}

function normalizeTitleCore(title, brand, axes) {
  const normalized = normalizeTitleWithoutBrandOrAxes(title, brand, axes);
  const tokens = tokenizeResolverQuery(normalized).filter(
    (token) => !['refill', 'tester', 'sample', 'travel', 'size', 'jumbo'].includes(token),
  );
  return tokens.join(' ').trim() || normalized;
}

// A title that is word-for-word one of the product's own variant option values ("50 ml | 1.7
// fl. oz.", a scent name) names a variant, not the product. The seed refresh stamped exactly
// that into snapshot.title on tatcha.com (2026-09-28), after which every tatcha product sold in
// 50 ml shared one brand|title_core|axes key. Compared as a sorted token list because the seed
// builder re-spells the option ("50 ml | 1.7 fl. oz." is served as "1.7 fl oz / 50 mL").
function toSortedTitleTokens(value) {
  return normalizeTitleToken(value).split(' ').filter(Boolean).sort().join(' ');
}

function isVariantOptionLabelTitle(product, title) {
  const titleTokens = toSortedTitleTokens(title);
  if (!titleTokens) return false;
  return asArray(product?.variants).some((variant) =>
    [
      variant?.option1,
      variant?.option2,
      variant?.option3,
      ...collectIdentityVariantOptionEntries(variant).map((item) => item.value),
    ].some((value) => toSortedTitleTokens(value) === titleTokens),
  );
}

function extractSoftIdentity(product, axes) {
  const brand = firstNonEmptyString(
    product?.brand?.name,
    product?.brand,
    product?.brand_name,
    product?.vendor,
    product?.vendor_name,
  );
  const titleCandidates = [
    product?.title,
    product?.name,
    product?.display_name,
    product?.seed_data?.product_name,
    product?.seed_data?.title,
  ];
  const productTitle = firstNonEmptyString(
    ...titleCandidates.filter((candidate) => !isVariantOptionLabelTitle(product, candidate)),
  );
  // With no candidate that names the product, keep the label as title_norm but give it no
  // title core: a variant label must key neither soft_brand_title_axes nor a soft-exact cluster.
  const title = productTitle || firstNonEmptyString(...titleCandidates);
  const officialUrl = extractOfficialUrl(product);
  const officialDomain = normalizeComparableDomain(officialUrl);
  const titleCore = productTitle ? normalizeTitleCore(productTitle, brand, axes) : '';
  return {
    ...(brand ? { brand_norm: normalizeBrandToken(brand) } : {}),
    ...(title ? { title_norm: normalizeTitleToken(title) } : {}),
    ...(titleCore ? { title_core_norm: titleCore } : {}),
    ...(officialDomain ? { official_domain: officialDomain } : {}),
    ...(serializeVariantAxes(axes) ? { variant_axes_signature: serializeVariantAxes(axes) } : {}),
  };
}

function extractCanonicalCatalogIdentity(product, sourceMeta = {}) {
  const contentKey = firstNonEmptyString(
    product?.content_key,
    product?.contentKey,
    product?.catalog_content_key,
    product?.catalogContentKey,
    product?.source_payload?.content_key,
    sourceMeta?.content_key,
  );
  const canonicalSigId = firstNonEmptyString(
    product?.canonical_sig_id,
    product?.canonicalSigId,
    product?.canonical_pivota_signature_id,
    product?.canonicalPivotaSignatureId,
    sourceMeta?.canonical_sig_id,
    sourceMeta?.canonical_pivota_signature_id,
  );
  const pivotaSignatureId = firstNonEmptyString(
    product?.pivota_signature_id,
    product?.pivotaSignatureId,
    sourceMeta?.pivota_signature_id,
  );
  const productGroupId = firstNonEmptyString(
    product?.product_group_id,
    product?.productGroupId,
    sourceMeta?.product_group_id,
  );
  const internalProductGroupId = firstNonEmptyString(
    product?.internal_product_group_id,
    product?.internalProductGroupId,
    sourceMeta?.internal_product_group_id,
  );
  const productGroupSigId = /^sig_[a-z0-9]+$/i.test(productGroupId) ? productGroupId : '';
  const primaryPivotaSigId =
    sourceMeta?.canonical_primary === true || sourceMeta?.is_primary === true ? pivotaSignatureId : '';
  const publicSigId = firstNonEmptyString(canonicalSigId, productGroupSigId, primaryPivotaSigId);
  return {
    ...(contentKey ? { content_key: contentKey } : {}),
    ...(canonicalSigId ? { canonical_sig_id: canonicalSigId } : {}),
    ...(pivotaSignatureId ? { pivota_signature_id: pivotaSignatureId } : {}),
    ...(productGroupId ? { product_group_id: productGroupId } : {}),
    ...(internalProductGroupId ? { internal_product_group_id: internalProductGroupId } : {}),
    ...(publicSigId && /^sig_[a-z0-9]+$/i.test(publicSigId) ? { public_sig_id: publicSigId } : {}),
  };
}

function buildProductLineKey({
  strongIdentity,
  softIdentity,
  sourceListingRef,
  variantFamily,
  axes,
} = {}) {
  if (variantFamily?.title_core_norm && softIdentity?.brand_norm) {
    return `variant_family:${softIdentity.brand_norm}:${variantFamily.title_core_norm}`;
  }
  const hasColorAxis = Boolean(
    normalizeAxisValue(axes?.shade) || normalizeAxisValue(axes?.color),
  );
  if (softIdentity?.brand_norm && softIdentity?.title_core_norm && !hasColorAxis) {
    return `soft_line:${softIdentity.brand_norm}:${softIdentity.title_core_norm}`;
  }
  return (
    (strongIdentity?.official_domain && strongIdentity?.official_handle
      ? `${strongIdentity.official_domain}:${strongIdentity.official_handle}`
      : '') ||
    (softIdentity?.brand_norm && softIdentity?.title_core_norm
      ? `${softIdentity.brand_norm}:${softIdentity.title_core_norm}`
      : '') ||
    sourceListingRef
  );
}

function computeIdentityConfidence({ sourceTier, strongIdentity, softIdentity, axes }) {
  let score = sourceTier === 'brand' ? 0.6 : 0.42;
  if (Array.isArray(strongIdentity?.gtins) && strongIdentity.gtins.length > 0) score += 0.2;
  if (strongIdentity?.official_url) score += 0.12;
  if (strongIdentity?.official_handle) score += 0.08;
  if (softIdentity?.brand_norm) score += 0.06;
  if (softIdentity?.title_core_norm) score += 0.06;
  if (serializeVariantAxes(axes)) score += 0.06;
  if (axes?.multi_variant === true) score -= 0.12;
  return Math.max(0.05, Math.min(0.99, Number(score.toFixed(4))));
}

function collectProductSourceDomains(product) {
  const seedData = asPlainObject(product?.seed_data) || {};
  const snapshot = asPlainObject(seedData?.snapshot) || {};
  const authoritySource = asPlainObject(seedData?.authority_source) || {};
  return collectUniqueDomains([
    product?.canonical_url,
    product?.canonicalUrl,
    product?.destination_url,
    product?.destinationUrl,
    product?.url,
    product?.product_url,
    product?.productUrl,
    product?.online_store_url,
    product?.onlineStoreUrl,
    product?.source_url,
    product?.sourceUrl,
    seedData?.canonical_url,
    seedData?.destination_url,
    seedData?.source_url,
    snapshot?.canonical_url,
    snapshot?.destination_url,
    snapshot?.source_url,
    authoritySource?.source_url,
    authoritySource?.url,
  ]);
}

function collectProductBrandCandidates(product) {
  const seedData = asPlainObject(product?.seed_data) || {};
  const snapshot = asPlainObject(seedData?.snapshot) || {};
  return uniqueStrings(
    [
      product?.brand?.name,
      product?.brand,
      product?.brand_name,
      product?.vendor,
      product?.vendor_name,
      seedData?.brand?.name,
      seedData?.brand,
      seedData?.brand_name,
      seedData?.vendor,
      seedData?.vendor_name,
      snapshot?.brand?.name,
      snapshot?.brand,
      snapshot?.brand_name,
      snapshot?.vendor,
      snapshot?.vendor_name,
    ],
    12,
  ).flatMap((item) => compactBrandCandidates(item));
}

function collectExternalSeedSourceRoles(product) {
  const seedData = asPlainObject(product?.seed_data) || {};
  const snapshot = asPlainObject(seedData?.snapshot) || {};
  const authoritySource = asPlainObject(seedData?.authority_source) || {};
  return uniqueStrings(
    [
      product?.source_role,
      product?.sourceRole,
      product?.source_kind,
      product?.sourceKind,
      product?.source_listing_scope,
      product?.sourceListingScope,
      seedData?.source_role,
      seedData?.sourceRole,
      seedData?.source_kind,
      seedData?.sourceKind,
      seedData?.source_listing_scope,
      seedData?.sourceListingScope,
      snapshot?.source_role,
      snapshot?.sourceRole,
      authoritySource?.source_role,
      authoritySource?.sourceRole,
      authoritySource?.role,
    ].map((item) => normalizeResolverText(item)),
    12,
  );
}

function isExternalSeedBrandOwnedSource(product) {
  const roles = collectExternalSeedSourceRoles(product);
  if (
    roles.some((role) =>
      /\b(retailer|channel|marketplace|market place|reseller|affiliate|aggregator|multi brand|multibrand)\b/i.test(role),
    )
  ) {
    return false;
  }
  if (roles.some((role) => /\b(official|brand|dtc|direct to consumer|owned)\b/i.test(role))) {
    return true;
  }
  const brandCandidates = collectProductBrandCandidates(product);
  if (!brandCandidates.length) return false;
  const domainCandidates = collectProductSourceDomains(product).flatMap((domain) =>
    compactDomainCandidates(domain),
  );
  return brandCandidates.some((brand) =>
    domainCandidates.some((domain) => domain === brand || domain.includes(brand)),
  );
}

function chooseSourceTier(product, sourceKind) {
  if (sourceKind === 'external_seed') {
    return isExternalSeedBrandOwnedSource(product) ? 'brand' : 'merchant';
  }
  const domain = normalizeComparableDomain(extractOfficialUrl(product));
  const brand = compactBrandCandidates(
    firstNonEmptyString(product?.brand?.name, product?.brand, product?.vendor),
  );
  const domains = compactDomainCandidates(domain);
  if (
    domains.length &&
    brand.some((candidate) =>
      domains.some((domainCandidate) => domainCandidate === candidate || domainCandidate.includes(candidate)),
    )
  ) {
    return 'brand';
  }
  return 'merchant';
}

function resolveLiveReadEligibilityForIdentitySource(sourceKind, sourceMeta = {}) {
  if (sourceKind !== 'external_seed') {
    return { eligible: true, reason: null };
  }
  const meta = asPlainObject(sourceMeta) || {};
  const indexState = asPlainObject(meta.index_pipeline_state) || {};
  if (!asString(meta.catalog_product_key) || !asString(meta.catalog_content_key)) {
    return { eligible: false, reason: 'missing_catalog_mirror' };
  }
  if (indexState.serving_eligible !== true && meta.serving_eligible !== true) {
    return { eligible: false, reason: 'missing_serving_index' };
  }
  return { eligible: true, reason: null };
}

function buildIdentityListingFromProduct({
  merchantId,
  productId,
  product,
  sourceKind,
  sourceMeta = {},
} = {}) {
  const normalizedProduct = asPlainObject(product);
  const mid = asString(merchantId || normalizedProduct?.merchant_id || normalizedProduct?.merchantId);
  const pid = asString(productId || normalizedProduct?.product_id || normalizedProduct?.id);
  if (!mid || !pid || !normalizedProduct) return null;
  const sourceListingRef = buildSourceListingRef({ merchantId: mid, productId: pid });
  const axes = extractVariantAxes(normalizedProduct);
  const strongIdentity = extractStrongIdentity(normalizedProduct, axes);
  const softIdentity = extractSoftIdentity(normalizedProduct, axes);
  const canonicalCatalogIdentity = extractCanonicalCatalogIdentity(normalizedProduct, sourceMeta);
  if (canonicalCatalogIdentity.content_key) {
    strongIdentity.content_key = canonicalCatalogIdentity.content_key;
  }
  if (canonicalCatalogIdentity.public_sig_id) {
    strongIdentity.canonical_sig_id = canonicalCatalogIdentity.public_sig_id;
  }
  if (canonicalCatalogIdentity.internal_product_group_id) {
    strongIdentity.internal_product_group_id = canonicalCatalogIdentity.internal_product_group_id;
  }
  const variantFamily = extractMultiPageShadeFamilyCandidate(normalizedProduct);
  // Rule shade_line_v2 (shadeLineRule.js), behind SHADE_LINE_RULE_V2_ENABLED (default off: no
  // candidate, so the listing is exactly what it was before the rule). Parsed here, decided per
  // batch by applyShadeLineGrouping; nothing about this listing's own keys changes here.
  const shadeLineCandidate = isShadeLineRuleEnabled() ? extractShadeLineCandidate({
    product: normalizedProduct,
    sourceMeta,
    axes,
    merchantId: mid,
    storeDomain: collectProductSourceDomains(normalizedProduct)[0] || '',
    brandNorm: softIdentity.brand_norm || '',
    // Lazy: this builder also runs at request time (serving index, live identity match), and
    // most titles never parse as a shade line, so these are read only when one does.
    makeupContext: () => allowsColorAxisForProduct(normalizedProduct) && hasShadeFamilyContext(normalizedProduct),
    price: () => readListingPrice({ source_payload: normalizedProduct }),
    v1Family: variantFamily,
  }) : null;
  const sourceTier = chooseSourceTier(normalizedProduct, sourceKind);
  const identityConfidence = computeIdentityConfidence({
    sourceTier,
    strongIdentity,
    softIdentity,
    axes,
  });
  const lineKey = buildProductLineKey({
    strongIdentity,
    softIdentity,
    sourceListingRef,
    variantFamily,
    axes,
  });
  let matchedByRule = 'singleton_source_ref';
  let matchBasis = [];
  let reviewRequired = false;
  let reviewReasonCodes = [];
  let sellableItemKey = '';
  const axisSignature = serializeVariantAxes(axes);
  if (axes.multi_variant === true && !axisSignature) {
    reviewRequired = true;
    reviewReasonCodes.push('multi_variant_exact_item_unresolved');
  }

  if (canonicalCatalogIdentity.public_sig_id && canonicalCatalogIdentity.content_key && !reviewRequired) {
    matchedByRule = 'canonical_content_key';
    matchBasis = [
      `content_key:${canonicalCatalogIdentity.content_key}`,
      `canonical_sig:${canonicalCatalogIdentity.public_sig_id}`,
      ...(canonicalCatalogIdentity.internal_product_group_id
        ? [`product_group:${canonicalCatalogIdentity.internal_product_group_id}`]
        : []),
    ];
    sellableItemKey = canonicalCatalogIdentity.public_sig_id;
  } else if (canonicalCatalogIdentity.content_key && !reviewRequired) {
    matchedByRule = 'canonical_content_key';
    matchBasis = [
      `content_key:${canonicalCatalogIdentity.content_key}`,
      ...(axisSignature ? [`variant_axes:${axisSignature}`] : []),
    ];
    sellableItemKey = `content_key:${canonicalCatalogIdentity.content_key}`;
  } else if (Array.isArray(strongIdentity.gtins) && strongIdentity.gtins.length > 0) {
    matchedByRule = 'strong_gtin';
    matchBasis = strongIdentity.gtins.map((item) => `gtin:${item}`);
    sellableItemKey = `gtin:${strongIdentity.gtins.slice().sort().join('|')}`;
  } else if (strongIdentity.official_url && !reviewRequired) {
    matchedByRule = axisSignature ? 'official_url_axes' : 'official_url_route';
    matchBasis = [
      `official_url:${strongIdentity.official_url}`,
      ...(axisSignature ? [`variant_axes:${axisSignature}`] : []),
    ];
    sellableItemKey = `${strongIdentity.official_url}|${axisSignature || 'route'}`;
  } else if (
    softIdentity.brand_norm &&
    softIdentity.title_core_norm &&
    axisSignature &&
    !reviewRequired
  ) {
    matchedByRule = 'soft_brand_title_axes';
    matchBasis = [
      `brand:${softIdentity.brand_norm}`,
      `title_core:${softIdentity.title_core_norm}`,
      `variant_axes:${axisSignature}`,
    ];
    sellableItemKey = `${softIdentity.brand_norm}|${softIdentity.title_core_norm}|${axisSignature}`;
  } else {
    reviewRequired = true;
    reviewReasonCodes.push('insufficient_exact_item_evidence');
    matchBasis = [`source_listing_ref:${sourceListingRef}`];
    sellableItemKey = sourceListingRef;
  }

  const sellableItemGroupId =
    matchedByRule === 'canonical_content_key' && /^sig_[a-z0-9]+$/i.test(sellableItemKey)
      ? sellableItemKey
      : stableHash('sig', [sellableItemKey]);
  const productLineId = stableHash('pl', [lineKey]);
  const reviewFamilyId = stableHash('rf', [lineKey]);
  const reviewSummary =
    asPlainObject(normalizedProduct.review_summary) ||
    asPlainObject(normalizedProduct.reviews_summary) ||
    asPlainObject(normalizedProduct.reviews?.summary) ||
    {};
  const liveReadEligibility = resolveLiveReadEligibilityForIdentitySource(sourceKind, sourceMeta);
  const liveReadEnabled =
    PDP_IDENTITY_GRAPH_AUTO_ENABLE_LIVE &&
    !reviewRequired &&
    liveReadEligibility.eligible === true;

  return {
    source_listing_ref: sourceListingRef,
    merchant_id: mid,
    product_id: pid,
    source_kind: asString(sourceKind || 'internal') || 'internal',
    source_tier: sourceTier,
    live_read_enabled: liveReadEnabled,
    sellable_item_group_id: sellableItemGroupId,
    product_line_id: productLineId,
    review_family_id: reviewFamilyId,
    identity_status: reviewRequired ? 'review_required' : 'approved',
    identity_confidence: identityConfidence,
    matched_by_rule: matchedByRule,
    match_basis: matchBasis,
    strong_identity: strongIdentity,
    soft_identity: softIdentity,
    variant_axes: axes,
    official_url: strongIdentity.official_url || null,
    official_domain: strongIdentity.official_domain || softIdentity.official_domain || null,
    brand_norm: softIdentity.brand_norm || null,
    title_norm: softIdentity.title_norm || null,
    title_core_norm: softIdentity.title_core_norm || null,
    review_required: reviewRequired,
    review_reason_codes: reviewReasonCodes,
    source_payload: normalizedProduct,
    review_summary: reviewSummary,
    // In-memory only (writeIdentityRows does not persist it): the batch pass reads it.
    ...(shadeLineCandidate ? { shade_line_candidate: shadeLineCandidate } : {}),
    source_meta: {
      ...(asPlainObject(sourceMeta) || {}),
      ...(liveReadEligibility.eligible === false
        ? { live_read_blocker: liveReadEligibility.reason }
        : {}),
      ...(variantFamily
        ? {
            variant_family: {
              axis: variantFamily.axis,
              value: variantFamily.value,
              title_core_norm: variantFamily.title_core_norm,
            },
          }
        : {}),
    },
  };
}

function buildSoftExactClusterKey(listing) {
  const brand = asString(listing?.soft_identity?.brand_norm || listing?.brand_norm);
  const titleCore = asString(listing?.soft_identity?.title_core_norm || listing?.title_core_norm);
  const axisSignature = serializeVariantAxes(listing?.variant_axes);
  if (!brand || !titleCore || !axisSignature) return '';
  return `${brand}|${titleCore}|${axisSignature}`;
}

function findStrongIdentityConflict(listings) {
  const gtins = new Set();
  for (const listing of listings || []) {
    const strong = asPlainObject(listing?.strong_identity) || {};
    asArray(strong.gtins).forEach((item) => {
      const gtin = asString(item).replace(/[^0-9]/g, '');
      if (gtin) gtins.add(gtin);
    });
  }
  if (gtins.size > 1) return 'conflicting_gtin';
  return '';
}

// Two listings on DIFFERENT official product pages whose titles differ are two products, however
// alike their title cores are. The core drops "travel", "size", "refill", so tarte's travel-size
// and full-size concealer pages (and tower28's refill, MAC's refill, …) met in one key and were
// served as one sellable item. The titles compared here keep those words; only the brand prefix
// and the variant-axis tokens come off (plus a bare "the": cosrx.com's "The Alpha Arbutin …" is
// sokoglam.com's "Alpha Arbutin …"), so one product spelled with and without its brand on two
// sellers still clusters, as do a brand's regional (-us/-eu/-uk) and duplicate (-copy) pages.
// Deliberately NOT the resolver tokenizer: it also drops "plus" and single letters, which is how
// "Toner" / "Toner Plus" and cushion "Type B" / "Type G" share a title core.
function findOfficialUrlTitleConflict(listings) {
  const pages = [];
  for (const listing of listings || []) {
    const officialUrl = asString(listing?.official_url || listing?.strong_identity?.official_url);
    if (!officialUrl) continue;
    pages.push({
      officialUrl,
      title: normalizeTitleWithoutBrandOrAxes(
        listing?.soft_identity?.title_norm || listing?.title_norm,
        listing?.soft_identity?.brand_norm || listing?.brand_norm,
        listing?.variant_axes,
      )
        .replace(/\bthe\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    });
  }
  for (let i = 0; i < pages.length; i += 1) {
    for (let j = i + 1; j < pages.length; j += 1) {
      if (pages[i].officialUrl !== pages[j].officialUrl && pages[i].title !== pages[j].title) {
        return 'distinct_official_urls_different_titles';
      }
    }
  }
  return '';
}

function clusterIdentityListings(listings) {
  const safeListings = Array.isArray(listings) ? listings : [];
  const groups = new Map();
  for (const listing of safeListings) {
    const key = buildSoftExactClusterKey(listing);
    if (!key || listing?.identity_status === 'review_required') continue;
    const current = groups.get(key) || [];
    current.push(listing);
    groups.set(key, current);
  }

  const decisions = new Map();
  for (const [key, group] of groups.entries()) {
    if (group.length < 2) continue;
    const conflict = findStrongIdentityConflict(group);
    if (conflict) {
      decisions.set(key, { conflict });
      continue;
    }
    // Not a review case: each listing keeps the identity its own official page earned; only the
    // merge is refused, and the refusal is recorded so a census can find it.
    const refused = findOfficialUrlTitleConflict(group);
    if (refused) {
      decisions.set(key, { refused });
      continue;
    }
    const [brand, titleCore] = key.split('|');
    const lineKey = `${brand}|${titleCore}`;
    decisions.set(key, {
      sellable_item_group_id: stableHash('sig', [`soft_exact_cluster:${key}`]),
      product_line_id: stableHash('pl', [`soft_line_cluster:${lineKey}`]),
      review_family_id: stableHash('rf', [`soft_line_cluster:${lineKey}`]),
    });
  }

  if (!decisions.size) return safeListings;
  return safeListings.map((listing) => {
    const key = buildSoftExactClusterKey(listing);
    const decision = decisions.get(key);
    if (!decision) return listing;
    if (decision.refused) {
      return {
        ...listing,
        match_basis: uniqueStrings([
          ...asArray(listing.match_basis),
          `soft_exact_cluster_refused:${decision.refused}`,
        ]),
      };
    }
    if (decision.conflict) {
      return {
        ...listing,
        identity_status: 'review_required',
        live_read_enabled: false,
        review_required: true,
        review_reason_codes: uniqueStrings([
          ...asArray(listing.review_reason_codes),
          decision.conflict,
        ]),
      };
    }
    return {
      ...listing,
      sellable_item_group_id: decision.sellable_item_group_id,
      product_line_id: decision.product_line_id || listing.product_line_id,
      review_family_id: decision.review_family_id || listing.review_family_id,
      matched_by_rule:
        listing.matched_by_rule === 'official_url_axes'
          ? 'official_url_soft_exact_cluster'
          : listing.matched_by_rule === 'soft_brand_title_axes'
            ? 'soft_exact_cluster'
            : listing.matched_by_rule,
      match_basis: uniqueStrings([
        ...asArray(listing.match_basis),
        `soft_exact_cluster:${key}`,
      ]),
    };
  });
}

function normalizeReviewedMergeCandidateStatus(value) {
  const status = asString(value).toLowerCase();
  return ['approved', 'matched', 'pass'].includes(status) ? status : '';
}

function readReviewedMultiOfferMergeCandidate(product) {
  const payload = asPlainObject(product) || {};
  const seedData = asPlainObject(payload.seed_data) || {};
  const snapshot = asPlainObject(seedData.snapshot) || {};
  const candidates = [
    seedData.multi_offer_merge_candidate,
    seedData.multi_offer_merge_validation,
    snapshot.multi_offer_merge_candidate,
    snapshot.multi_offer_merge_validation,
  ];
  for (const rawCandidate of candidates) {
    const candidate = asPlainObject(rawCandidate) || {};
    const status = normalizeReviewedMergeCandidateStatus(candidate.status);
    if (!status) continue;
    const targetExternalProductId = asString(
      candidate.target_external_product_id ||
        candidate.targetExternalProductId ||
        candidate.canonical_external_product_id,
    );
    const targetSourceListingRef =
      asString(
        candidate.target_source_listing_ref ||
          candidate.targetSourceListingRef ||
          candidate.target_listing_ref ||
          candidate.canonical_source_listing_ref,
      ) || (targetExternalProductId ? `${EXTERNAL_SEED_MERCHANT_ID}:${targetExternalProductId}` : '');
    const targetSellableItemGroupId = asString(
      candidate.target_sellable_item_group_id ||
        candidate.targetSellableItemGroupId ||
        candidate.sellable_item_group_id,
    );
    if (!targetSourceListingRef && !targetSellableItemGroupId) continue;
    return {
      ...candidate,
      status,
      target_source_listing_ref: targetSourceListingRef || null,
      target_sellable_item_group_id: targetSellableItemGroupId || null,
      target_product_line_id: asString(candidate.target_product_line_id || candidate.targetProductLineId) || null,
      target_review_family_id: asString(candidate.target_review_family_id || candidate.targetReviewFamilyId) || null,
      match_basis: uniqueStrings(asArray(candidate.match_basis || candidate.matchBasis), 20),
    };
  }
  return null;
}

function applyReviewedMultiOfferMergeCandidates(listings) {
  const safeListings = Array.isArray(listings) ? listings.filter(Boolean) : [];
  if (!safeListings.length) return [];
  const bySourceRef = new Map();
  for (const listing of safeListings) {
    const sourceRef = asString(listing?.source_listing_ref);
    if (sourceRef) bySourceRef.set(sourceRef, listing);
  }

  return safeListings.map((listing) => {
    if (asString(listing?.source_tier).toLowerCase() === 'brand') return listing;
    const candidate = readReviewedMultiOfferMergeCandidate(listing?.source_payload);
    if (!candidate) return listing;

    const targetListing = candidate.target_source_listing_ref
      ? bySourceRef.get(candidate.target_source_listing_ref)
      : null;
    const targetGroupId = candidate.target_sellable_item_group_id || asString(targetListing?.sellable_item_group_id);
    const targetMissing = Boolean(candidate.target_source_listing_ref && !targetListing);
    const targetIsBrandSource =
      !targetMissing && (!targetListing || asString(targetListing?.source_tier).toLowerCase() === 'brand');
    const targetApproved =
      !targetMissing &&
      (!targetListing ||
        (asString(targetListing?.identity_status) === 'approved' && targetListing?.review_required !== true));
    const targetTrustedByManualReview =
      normalizeReviewedMergeCandidateStatus(candidate.status) === 'approved' && targetIsBrandSource && Boolean(targetGroupId);
    const blockerReasons = [];
    if (targetMissing || !targetGroupId) blockerReasons.push('reviewed_multi_offer_target_missing');
    if (!targetIsBrandSource) blockerReasons.push('reviewed_multi_offer_target_not_brand_source');
    if (!targetApproved && !targetTrustedByManualReview) {
      blockerReasons.push('reviewed_multi_offer_target_not_approved');
    }
    const pass = blockerReasons.length === 0;

    return {
      ...listing,
      ...(targetGroupId ? { sellable_item_group_id: targetGroupId } : {}),
      product_line_id:
        candidate.target_product_line_id ||
        asString(targetListing?.product_line_id) ||
        listing.product_line_id,
      review_family_id:
        candidate.target_review_family_id ||
        asString(targetListing?.review_family_id) ||
        listing.review_family_id,
      identity_status: pass ? 'approved' : 'review_required',
      review_required: !pass,
      live_read_enabled: false,
      review_reason_codes: pass
        ? []
        : uniqueStrings([...asArray(listing.review_reason_codes), ...blockerReasons], 20),
      matched_by_rule: pass ? 'reviewed_multi_offer_merge' : listing.matched_by_rule,
      match_basis: uniqueStrings(
        [
          ...asArray(listing.match_basis),
          ...(candidate.target_source_listing_ref
            ? [`reviewed_multi_offer_target:${candidate.target_source_listing_ref}`]
            : []),
          ...(candidate.target_sellable_item_group_id
            ? [`reviewed_multi_offer_group:${candidate.target_sellable_item_group_id}`]
            : []),
          ...candidate.match_basis.map((item) => `reviewed:${item}`),
        ],
        30,
      ),
    };
  });
}

function parseIdentityRow(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    ...row,
    identity_confidence:
      row.identity_confidence == null ? null : Number(row.identity_confidence),
    live_read_enabled: row.live_read_enabled === true,
    review_required: row.review_required === true,
    match_basis: Array.isArray(row.match_basis) ? row.match_basis : [],
    review_reason_codes: Array.isArray(row.review_reason_codes) ? row.review_reason_codes : [],
    strong_identity: asPlainObject(row.strong_identity) || {},
    soft_identity: asPlainObject(row.soft_identity) || {},
    variant_axes: asPlainObject(row.variant_axes) || {},
    source_payload: asPlainObject(row.source_payload) || {},
    review_summary: asPlainObject(row.review_summary) || {},
  };
}

function buildImageEntriesForListing(listing, kind = 'exact_item') {
  const payload = asPlainObject(listing?.source_payload) || {};
  return buildImageEntriesForPayload(payload, listing, kind);
}

function buildImageEntriesForPayload(payload, listing, kind = 'exact_item') {
  const normalizedPayload = asPlainObject(payload) || {};
  const payloadSeedData = asPlainObject(normalizedPayload.seed_data) || {};
  const payloadSnapshot = asPlainObject(payloadSeedData.snapshot) || {};
  const externalSeed = asPlainObject(normalizedPayload.external_seed) || {};
  const externalSnapshot = asPlainObject(externalSeed.snapshot) || {};
  const payloadSources = [normalizedPayload, payloadSeedData, payloadSnapshot, externalSeed, externalSnapshot];
  const candidates = [];
  const push = (value, overrides = {}) => {
    const url = normalizePdpImageUrl(
      typeof value === 'string' ? value : value?.url || value?.image_url || value?.src,
    );
    if (!url) return;
    candidates.push({
      type: 'image',
      url,
      alt_text: firstNonEmptyString(value?.alt_text, normalizedPayload.title, normalizedPayload.name),
      source: kind,
      source_scope: kind,
      source_tier: asString(listing?.source_tier) || undefined,
      source_kind: asString(listing?.source_kind) || undefined,
      merchant_id: asString(listing?.merchant_id) || undefined,
      product_id: asString(listing?.product_id) || undefined,
      ...overrides,
    });
  };
  const cachedImageUrls = collectCachedSeedImageUrls(payloadSeedData);
  if (cachedImageUrls.length > 0) {
    cachedImageUrls.forEach((url) => {
      push(url, { source_contract: 'image_asset_cache_v1' });
    });
  } else {
    for (const source of payloadSources) {
      push(source.image_url);
      asArray(source.images).forEach((item) => push(item));
      asArray(source.image_urls).forEach((item) => push(item));
    }
  }
  const seen = new Set();
  return candidates.filter((item) => {
    const key = buildPdpImageDedupeKey(item.url) || item.url;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readSwatchImageUrlFromObject(value) {
  const obj = asPlainObject(value) || {};
  return normalizePdpImageUrl(
    firstNonEmptyString(
      obj.swatch_image_url,
      obj.swatchImageUrl,
      obj.label_image_url,
      obj.labelImageUrl,
      obj.swatch?.image_url,
      obj.swatch?.imageUrl,
      obj.swatch?.url,
    ),
  );
}

function readSwatchHexFromObject(value) {
  const obj = asPlainObject(value) || {};
  return normalizeHexColor(
    firstNonEmptyString(
      obj.swatch_color,
      obj.swatchColor,
      obj.color_hex,
      obj.colorHex,
      obj.shade_hex,
      obj.shadeHex,
      obj.hex,
      obj.swatch?.hex,
      obj.beauty_meta?.shade_hex,
      obj.beautyMeta?.shadeHex,
    ),
  );
}

function readListingSwatchData(listing, axis = '', value = '') {
  const payload = asPlainObject(listing?.source_payload) || {};
  const variantCandidates = asArray(payload.variants);
  let swatchImageUrl = readSwatchImageUrlFromObject(payload);
  let swatchColor = readSwatchHexFromObject(payload);
  let sourceQualityStatus = swatchImageUrl || swatchColor ? 'captured' : '';

  for (const variant of variantCandidates) {
    if (!swatchImageUrl) swatchImageUrl = readSwatchImageUrlFromObject(variant);
    if (!swatchColor) swatchColor = readSwatchHexFromObject(variant);
    if ((swatchImageUrl || swatchColor) && !sourceQualityStatus) sourceQualityStatus = 'captured';
    if (swatchImageUrl && swatchColor) break;
  }

  if (!swatchColor && ['shade', 'color'].includes(axis)) {
    swatchColor = inferShadeCodeSwatchHex(value);
    if (swatchColor && !sourceQualityStatus) sourceQualityStatus = 'inferred';
  }

  return {
    swatchImageUrl,
    swatchColor,
    sourceQualityStatus: sourceQualityStatus || 'blocked',
  };
}

const PRODUCT_LINE_OPTION_AXIS_KEYS = Object.freeze(['shade', 'color', 'size', 'volume', 'pack', 'scent']);
const PRODUCT_LINE_OPTION_AXIS_LABELS = Object.freeze({
  shade: 'Shade',
  color: 'Color',
  size: 'Size',
  volume: 'Size',
  pack: 'Pack',
  scent: 'Scent',
});

const IMPLICIT_FULL_SIZE_TRIGGER_VALUES = new Set(['mini', 'travel size', 'sample']);
const IMPLICIT_STANDARD_SIZE_TRIGGER_VALUES = new Set(['jumbo', 'refill']);

function readListingVariantAxes(listing) {
  const direct = asPlainObject(listing?.variant_axes) || {};
  if (PRODUCT_LINE_OPTION_AXIS_KEYS.some((key) => normalizeAxisValue(direct[key]))) {
    return direct;
  }
  const payload = asPlainObject(listing?.source_payload) || {};
  return extractVariantAxes(payload);
}

function inferImplicitProductLineSizeValue(listing, explicitValues = []) {
  const payload = asPlainObject(listing?.source_payload) || {};
  const explicitTextCandidates = [
    payload.title,
    payload.name,
    payload.variant_title,
    payload.variantTitle,
    listing?.title_norm,
  ];
  for (const candidate of explicitTextCandidates) {
    const parsed = parseGenericSizeToken(candidate);
    if (parsed) return parsed;
  }

  const title = firstNonEmptyString(payload.title, payload.name, listing?.title_norm);
  const titleCoreNorm = firstNonEmptyString(
    listing?.title_core_norm,
    asPlainObject(listing?.soft_identity)?.title_core_norm,
  );
  const looksLikeBaselineListing = Boolean(title && titleCoreNorm && normalizeTitleCore(title) === titleCoreNorm);
  if (!looksLikeBaselineListing) return '';

  const normalizedExplicit = new Set(
    asArray(explicitValues)
      .map((value) => normalizeAxisValue(value).toLowerCase())
      .filter(Boolean),
  );
  if (!normalizedExplicit.size) return '';
  if ([...normalizedExplicit].some((value) => IMPLICIT_FULL_SIZE_TRIGGER_VALUES.has(value))) {
    return 'full size';
  }
  if ([...normalizedExplicit].some((value) => IMPLICIT_STANDARD_SIZE_TRIGGER_VALUES.has(value))) {
    return 'standard';
  }
  return 'standard';
}

function readResolvedProductLineAxisValue(listing, axis, context = {}) {
  const axes = readListingVariantAxes(listing);
  const directValue = normalizeAxisValue(axes?.[axis]);
  if (directValue) return directValue;
  if (axis === 'size') {
    return inferImplicitProductLineSizeValue(listing, context.explicitSizeValues);
  }
  return '';
}

function resolveProductLineOptionAxis(listings) {
  const valuesByAxis = new Map(PRODUCT_LINE_OPTION_AXIS_KEYS.map((key) => [key, new Set()]));
  for (const listing of Array.isArray(listings) ? listings : []) {
    const axes = readListingVariantAxes(listing);
    for (const key of PRODUCT_LINE_OPTION_AXIS_KEYS) {
      const value = normalizeAxisValue(axes?.[key]);
      if (value) valuesByAxis.get(key)?.add(value);
    }
  }
  const explicitSizeValues = Array.from(valuesByAxis.get('size') || []);
  if (
    explicitSizeValues.length >= 1 &&
    (Array.isArray(listings) ? listings : []).some(
      (listing) => !normalizeAxisValue(readListingVariantAxes(listing)?.size),
    )
  ) {
    const hasImplicitBaselineSize = (Array.isArray(listings) ? listings : []).some((listing) =>
      Boolean(inferImplicitProductLineSizeValue(listing, explicitSizeValues)),
    );
    if (hasImplicitBaselineSize) return 'size';
  }
  for (const key of ['shade', 'color', 'size', 'volume', 'pack']) {
    if ((valuesByAxis.get(key)?.size || 0) > 1) return key;
  }
  return '';
}

function formatProductLineOptionLabel(value, axis = '') {
  const normalized = normalizeAxisValue(value);
  if (!normalized) return '';
  if (['shade', 'color'].includes(axis)) {
    const compactCode = normalizeShadeCodeToken(normalized);
    if (compactCode) return compactCode.toUpperCase();
  }
  return normalized
    .split(/\s+/g)
    .map((part) =>
      /[a-z]/i.test(part)
        ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
        : part,
    )
    .join(' ');
}

function formatProductLineSizeDetailValue(value) {
  const raw = normalizeResolverText(value);
  if (!raw) return '';
  const match = raw.match(/\b(\d+(?:\.\d+)?)\s*(ml|m l|g|kg|oz|fl\.?\s*oz\.?|fluid\s*ounces?|l|lb|lbs|mm|cm)\b/i);
  if (!match) return '';
  const amount = asString(match[1]);
  const normalizedUnit = asString(match[2])
    .toLowerCase()
    .replace(/fluid\s*ounces?/g, 'fl oz')
    .replace(/fl\.?\s*oz\.?/g, 'fl oz')
    .replace(/m\s*l/g, 'mL')
    .replace(/\s+/g, ' ')
    .trim();
  if (!amount || !normalizedUnit) return '';
  const displayUnit =
    normalizedUnit === 'ml'
      ? 'mL'
      : normalizedUnit === 'l'
        ? 'L'
        : normalizedUnit;
  return `${amount} ${displayUnit}`.trim();
}

function getProductLineSizeDetailPriority(value) {
  const normalized = normalizeResolverText(value).toLowerCase();
  if (!normalized) return 99;
  if (/\b(?:fl\.?\s*oz|oz|lb|lbs)\b/.test(normalized)) return 1;
  if (/\b(?:ml|m l|g|kg|l|mm|cm)\b/.test(normalized)) return 2;
  return 3;
}

function readListingSizeDetailLabel(listing, axis, value) {
  if (!['size', 'volume'].includes(axis)) return '';
  const payload = asPlainObject(listing?.source_payload) || {};
  const explicit = firstNonEmptyString(payload.size_detail_label, payload.sizeDetailLabel);
  if (explicit) return explicit;
  const variant = pickIdentityVariant(payload);
  const variantOptionValues = collectIdentityVariantOptionEntries(variant)
    .filter((option) => /(?:size|volume|capacity|amount|net weight|net wt)/i.test(asString(option?.name)))
    .map((option) => option?.value);
  const detailValues = uniqueStrings(
    [
      payload.product_volume,
      payload.productVolume,
      payload.volume,
      payload.net_content,
      payload.netContent,
      payload.net_size,
      payload.netSize,
      readListingVariantAxes(listing)?.volume,
      ...variantOptionValues,
    ]
      .map((candidate) => formatProductLineSizeDetailValue(candidate))
      .filter(Boolean),
    4,
  )
    .filter((candidate) => normalizeAxisValue(candidate) !== normalizeAxisValue(value))
    .sort((left, right) => getProductLineSizeDetailPriority(left) - getProductLineSizeDetailPriority(right));
  return detailValues.slice(0, 2).join(' / ');
}

function isSameListingIdentity(left, right) {
  const leftSig = asString(left?.sellable_item_group_id);
  const rightSig = asString(right?.sellable_item_group_id);
  if (leftSig && rightSig && leftSig === rightSig) return true;
  const leftMerchant = asString(left?.merchant_id);
  const rightMerchant = asString(right?.merchant_id);
  const leftProduct = asString(left?.product_id);
  const rightProduct = asString(right?.product_id);
  return Boolean(leftProduct && rightProduct && leftProduct === rightProduct && leftMerchant === rightMerchant);
}

function buildProductLineOptions({ lineListings, baseListing } = {}) {
  const sortedLine = sortListingsForAuthority(lineListings);
  if (sortedLine.length < 2) return [];
  const axis = resolveProductLineOptionAxis(sortedLine);
  if (!axis) return [];
  const optionName = PRODUCT_LINE_OPTION_AXIS_LABELS[axis] || 'Option';
  const byValue = new Map();
  const explicitSizeValues = sortedLine
    .map((listing) => normalizeAxisValue(readListingVariantAxes(listing)?.size))
    .filter(Boolean);

  for (const listing of sortedLine) {
    const value = readResolvedProductLineAxisValue(listing, axis, { explicitSizeValues });
    if (!value) continue;
    const merchantId = asString(listing?.merchant_id);
    const productId = asString(listing?.product_id);
    if (!productId) continue;
    const payload = asPlainObject(listing?.source_payload) || {};
    const firstImage = buildImageEntriesForListing(listing, 'product_line_option')[0];
    const { swatchImageUrl, swatchColor, sourceQualityStatus } = readListingSwatchData(listing, axis, value);
    const secondaryLabel = readListingSizeDetailLabel(listing, axis, value);
    const selected = isSameListingIdentity(listing, baseListing);
    const hasVisualEvidence = Boolean(swatchImageUrl || swatchColor || firstImage?.url);
    if (['shade', 'color'].includes(axis) && !hasVisualEvidence) continue;
    const option = {
      option_id: asString(listing?.source_listing_ref) || buildSourceListingRef({ merchantId, productId }),
      option_name: optionName,
      axis,
      value,
      label: formatProductLineOptionLabel(value, axis),
      merchant_id: merchantId || undefined,
      product_id: productId,
      title: firstNonEmptyString(payload.title, payload.name, listing?.title) || undefined,
      image_url: firstImage?.url,
      source_quality_status: sourceQualityStatus,
      ...(secondaryLabel ? { secondary_label: secondaryLabel } : {}),
      ...(swatchImageUrl ? { swatch_image_url: swatchImageUrl, label_image_url: swatchImageUrl } : {}),
      ...(swatchColor ? { swatch_color: swatchColor, color_hex: swatchColor, swatch: { hex: swatchColor } } : {}),
      selected,
    };
    const existing = byValue.get(value);
    if (!existing || selected) {
      byValue.set(value, option);
    }
  }

  return Array.from(byValue.values()).sort((a, b) =>
    String(a.label || a.value).localeCompare(String(b.label || b.value), undefined, {
      numeric: true,
      sensitivity: 'base',
    }),
  );
}

function scoreListingCompleteness(listing) {
  const payload = asPlainObject(listing?.source_payload) || {};
  const summary = summarizePdpPayloadContract(payload, payload.title || listing?.title);
  let score = listing?.source_tier === 'brand' ? 8 : 4;
  if (firstNonEmptyString(payload.title, payload.name)) score += 2;
  if (firstNonEmptyString(payload.description, payload.pdp_description_raw)) score += 2;
  if (
    firstNonEmptyString(payload.raw_ingredient_text_clean) ||
    asArray(payload.inci_list).length > 0
  ) {
    score += 2;
  }
  if (buildImageEntriesForListing(listing).length > 0) score += 2;
  if (Number(payload.review_summary?.review_count || payload.reviews_summary?.review_count || 0) > 0) {
    score += 1;
  }
  if (summary.active_evidence) score += 3;
  if (summary.ingredients_raw_len > 0 || summary.ingredients_inci_count > 0) score += 2;
  if (summary.how_to_len > 0) score += 2;
  if (summary.details_count > 0) score += Math.min(3, summary.details_count);
  if (summary.content_image_count > 0) score += 1;
  if (summary.has_contract) score += 2;
  score += Math.min(3, Number(summary.high_quality_field_count || 0));
  score += Number(listing?.identity_confidence || 0);
  return score;
}

function sortListingsForAuthority(listings) {
  return [...(Array.isArray(listings) ? listings : [])].sort((a, b) => {
    const tierDelta =
      (a?.source_tier === 'brand' ? 1 : 0) - (b?.source_tier === 'brand' ? 1 : 0);
    if (tierDelta !== 0) return tierDelta > 0 ? -1 : 1;
    return scoreListingCompleteness(b) - scoreListingCompleteness(a);
  });
}

function mergeStarDistributions(summaries) {
  const counts = new Map();
  for (const summary of summaries) {
    const rows = Array.isArray(summary?.star_distribution)
      ? summary.star_distribution
      : Array.isArray(summary?.rating_distribution)
        ? summary.rating_distribution
        : [];
    for (const row of rows) {
      const stars = Number(row?.stars || 0);
      if (!Number.isFinite(stars) || stars < 1 || stars > 5) continue;
      const existing = Number(counts.get(stars) || 0);
      let count = Number(row?.count);
      if (!Number.isFinite(count)) {
        const percent = Number(row?.percent);
        const reviewCount = Number(summary?.review_count || 0);
        if (Number.isFinite(percent) && reviewCount > 0) {
          count = percent > 1 ? Math.round((percent / 100) * reviewCount) : Math.round(percent * reviewCount);
        }
      }
      if (!Number.isFinite(count) || count <= 0) continue;
      counts.set(stars, existing + count);
    }
  }
  if (!counts.size) return undefined;
  return Array.from({ length: 5 }, (_, idx) => {
    const stars = 5 - idx;
    return {
      stars,
      count: Number(counts.get(stars) || 0),
    };
  });
}

function buildReviewSummaryAggregateKey(listing, summary) {
  const src = asPlainObject(summary) || {};
  const previewItems = Array.isArray(src.preview_items)
    ? src.preview_items
    : Array.isArray(src.snippets)
      ? src.snippets
      : [];
  const previewIds = previewItems
    .map((item) => firstNonEmptyString(item?.review_id, item?.id))
    .filter(Boolean)
    .sort();
  if (previewIds.length > 0) return `preview:${previewIds.slice(0, 6).join('|')}`;

  const sourceUrl = normalizeComparableUrl(firstNonEmptyString(src.source_url, src.url));
  if (sourceUrl) return `source_url:${sourceUrl}`;

  const sourceOrigin = asString(src.source_origin || src.source || src.source_kind);
  const count = Number(src.review_count || src.count || src.total || 0) || 0;
  const rating = Number(src.rating || src.average_rating || src.avg_rating || 0) || 0;
  if (sourceOrigin && count > 0 && rating > 0) {
    const familyId = asString(listing?.review_family_id || listing?.product_line_id);
    return `origin_count_rating:${familyId}:${sourceOrigin}:${count}:${rating}`;
  }
  return '';
}

function aggregateReviewSummary(listings, fallbackSummary = null) {
  const summaries = [];
  const seenSummaryKeys = new Set();
  const inputSummaries = (Array.isArray(listings) ? listings : []).map(listing => asPlainObject(listing?.review_summary)).filter(Boolean);
  const fallbackInput = asPlainObject(fallbackSummary);
  const states = [...inputSummaries, ...(fallbackInput ? [fallbackInput] : [])].map(summary => reviewAvailability(summary));
  const explicitStates = [...inputSummaries, ...(fallbackInput ? [fallbackInput] : [])].filter(summary => Object.keys(summary).length > 0).map(summary => reviewAvailability(summary));
  const denied = ['blocked', 'withheld', 'error', 'loading', 'unavailable', 'not_fetched', 'absent'].find(state => explicitStates.includes(state));
  if (['blocked', 'withheld'].includes(denied)) return { scale: 5, rating: 0, review_count: 0, preview_items: [], availability_state: denied };
  for (const listing of listings) {
    const summary = asPlainObject(listing?.review_summary) || {};
    if (reviewAvailability(summary) !== 'ready') continue;
    if (Number(summary.review_count || summary.count || summary.total || 0) <= 0) continue;
    const summaryKey = buildReviewSummaryAggregateKey(listing, summary);
    if (summaryKey && seenSummaryKeys.has(summaryKey)) continue;
    if (summaryKey) seenSummaryKeys.add(summaryKey);
    summaries.push(summary);
  }
  const fallback = asPlainObject(fallbackSummary);
  if (!summaries.length && denied) return { scale: 5, rating: 0, review_count: 0, preview_items: [], availability_state: denied };
  if (!summaries.length && fallback) {
    return {
      ...fallback,
      review_count: Number(fallback.review_count || fallback.count || fallback.total || 0) || 0,
      rating: Number(fallback.rating || fallback.average_rating || fallback.avg_rating || 0) || 0,
      scale: Number(fallback.scale || fallback.rating_scale || 5) || 5,
    };
  }
  if (!summaries.length) return states.length && states.every(state => state === 'empty')
    ? { scale: 5, rating: 0, review_count: 0, preview_items: [], availability_state: 'empty', review_scope: 'linked_review_store' }
    : null;
  let totalCount = 0;
  let weightedRating = 0;
  const previewItems = [];
  const seenPreviewIds = new Set();
  for (const summary of summaries) {
    const count = Number(summary.review_count || summary.count || summary.total || 0) || 0;
    const rating = Number(summary.rating || summary.average_rating || summary.avg_rating || 0) || 0;
    totalCount += count;
    weightedRating += rating * count;
    const items = Array.isArray(summary.preview_items)
      ? summary.preview_items
      : Array.isArray(summary.snippets)
        ? summary.snippets
        : [];
    for (const item of items) {
      const id = firstNonEmptyString(item?.review_id, item?.id);
      if (!id || seenPreviewIds.has(id)) continue;
      seenPreviewIds.add(id);
      previewItems.push(item);
      if (previewItems.length >= 6) break;
    }
  }
  const starDistribution = mergeStarDistributions(summaries);
  const top = summaries[0] || {};
  return {
    scale: Number(top.scale || top.rating_scale || 5) || 5,
    rating: totalCount > 0 ? Number((weightedRating / totalCount).toFixed(2)) : 0,
    review_count: totalCount,
    availability_state: totalCount > 0 ? 'ready' : 'empty',
    ...(denied ? { partial_sources: true } : {}),
    ...(starDistribution ? { star_distribution: starDistribution, rating_distribution: starDistribution } : {}),
    ...(previewItems.length ? { preview_items: previewItems } : {}),
    ...(asPlainObject(top.brand_card) ? { brand_card: top.brand_card } : {}),
  };
}

function buildReviewScopeMetadata(exactSummary, lineSummary) {
  const exactCount = Number(exactSummary?.review_count || 0) || 0;
  const lineCount = Number(lineSummary?.review_count || 0) || 0;
  const aggregationScope = lineCount > exactCount ? 'product_line' : 'exact_item';
  const fallbackScale =
    Number(lineSummary?.scale || exactSummary?.scale || lineSummary?.rating_scale || exactSummary?.rating_scale || 5) ||
    5;
  const buildScopedSummary = (scope, summary, count) => {
    const src = asPlainObject(summary) || {};
    const reviewCount = Number.isFinite(Number(count))
      ? Math.max(0, Number(count))
      : Number(src.review_count || src.count || src.total || 0) || 0;
    const previewItems = Array.isArray(src.preview_items)
      ? src.preview_items
      : Array.isArray(src.snippets)
        ? src.snippets
        : [];
    const distribution = Array.isArray(src.star_distribution)
      ? src.star_distribution
      : Array.isArray(src.rating_distribution)
        ? src.rating_distribution
        : undefined;
    return {
      scale: Number(src.scale || src.rating_scale || fallbackScale) || fallbackScale,
      rating: Number(src.rating || src.average_rating || src.avg_rating || 0) || 0,
      review_count: reviewCount,
      availability_state: reviewAvailability(summary),
      ...(src.partial_sources === true ? { partial_sources: true } : {}),
      ...(src.review_scope ? { review_scope: src.review_scope } : {}),
      ...(distribution ? { star_distribution: distribution, rating_distribution: distribution } : {}),
      ...(previewItems.length ? { preview_items: previewItems } : { preview_items: [] }),
      ...(asPlainObject(src.brand_card) ? { brand_card: src.brand_card } : {}),
      scope_label:
        scope === 'product_line'
          ? `Based on product-line reviews (${reviewCount})`
          : `Based on exact-item reviews (${reviewCount})`,
    };
  };
  const scopedSummaries = {
    product_line: buildScopedSummary('product_line', lineSummary || exactSummary, lineCount || exactCount),
    exact_item: buildScopedSummary('exact_item', exactSummary, exactCount),
  };
  const active =
    aggregationScope === 'product_line'
      ? scopedSummaries.product_line || scopedSummaries.exact_item
      : scopedSummaries.exact_item || scopedSummaries.product_line;
  if (!active) return null;
  return {
    ...active,
    aggregation_scope: aggregationScope,
    exact_item_review_count: exactCount,
    product_line_review_count: lineCount || exactCount,
    scoped_summaries: scopedSummaries,
    scope_label: active.scope_label,
    filters: [
      { id: 'product_line', label: 'Product line', count: lineCount || exactCount },
      { id: 'exact_item', label: 'Exact item', count: exactCount || 0 },
    ],
    tabs: [
      { id: 'product_line', label: 'Product line', count: lineCount || exactCount, default: aggregationScope === 'product_line' },
      { id: 'exact_item', label: 'Exact item', count: exactCount || 0, default: aggregationScope === 'exact_item' },
    ],
  };
}

function fillMissingString(target, source, keys) {
  const next = { ...(target || {}) };
  const src = asPlainObject(source) || {};
  for (const key of keys) {
    if (asString(next[key])) continue;
    const candidate = src[key];
    if (asString(candidate)) next[key] = candidate;
  }
  return next;
}

function readPdpFieldQualityRow(source, fieldKey) {
  const summary = asPlainObject(source?.pdp_field_quality_summary) || {};
  return asPlainObject(summary[fieldKey]) || null;
}

function normalizePdpQualityStatus(value) {
  return asString(value).toLowerCase().replace(/[\s-]+/g, '_');
}

function rankPdpQualityStatus(value) {
  const status = normalizePdpQualityStatus(value);
  if (!status) return 0;
  if (/blocked|quarantined|unsafe/.test(status)) return -2;
  if (/source_unavailable|non_merch|not_applicable/.test(status)) return -1;
  if (/low|missing|unknown/.test(status)) return 1;
  if (/force_filled_pending_source/.test(status)) return 1.5;
  if (/force_filled_reviewed_pattern/.test(status)) return 2.5;
  if (/partial/.test(status)) return 3;
  if (/medium|ready|captured|source_backed/.test(status)) return 4;
  if (/high|authoritative|approved|reviewed/.test(status)) return 5;
  return 2;
}

function isSourceBackedPdpQuality(row) {
  if (!row) return false;
  const status = normalizePdpQualityStatus(row.source_quality_status || row.sourceQualityStatus);
  const origin = normalizePdpQualityStatus(row.source_origin || row.sourceOrigin);
  if (/force_fill|pivota_force_fill|unknown/.test(origin)) return false;
  return rankPdpQualityStatus(status) >= 4;
}

function pickBestPdpFieldQualityRow(sources, fieldKey) {
  let best = null;
  let bestRank = -Infinity;
  for (const source of Array.isArray(sources) ? sources : []) {
    const row = readPdpFieldQualityRow(source, fieldKey);
    if (!row) continue;
    const rank = rankPdpQualityStatus(row.source_quality_status || row.sourceQualityStatus);
    if (rank <= bestRank) continue;
    best = row;
    bestRank = rank;
  }
  return best ? { row: { ...best }, rank: bestRank } : null;
}

function mergeBetterPdpFieldQuality(next, sources, fieldKey) {
  const currentSummary = asPlainObject(next?.pdp_field_quality_summary) || {};
  const currentRow = readPdpFieldQualityRow(next, fieldKey);
  const currentRank = rankPdpQualityStatus(currentRow?.source_quality_status || currentRow?.sourceQualityStatus);
  const best = pickBestPdpFieldQualityRow(sources, fieldKey);
  if (!best || best.rank <= currentRank) return next;
  return {
    ...next,
    pdp_field_quality_summary: {
      ...currentSummary,
      [fieldKey]: best.row,
    },
  };
}

function pickBestSourceBackedString(sources, fieldKey, valueKeys) {
  let best = null;
  let bestRank = -Infinity;
  for (const source of Array.isArray(sources) ? sources : []) {
    const src = asPlainObject(source) || {};
    const value = firstNonEmptyString(...valueKeys.map((key) => src[key]));
    if (!value) continue;
    const qualityRow = readPdpFieldQualityRow(src, fieldKey);
    if (!isSourceBackedPdpQuality(qualityRow)) continue;
    const rank = rankPdpQualityStatus(qualityRow.source_quality_status || qualityRow.sourceQualityStatus);
    if (rank <= bestRank) continue;
    best = { value, qualityRow: { ...qualityRow }, rank };
    bestRank = rank;
  }
  return best;
}

function replaceLowerQualityPdpString(next, sources, fieldKey, valueKeys) {
  const currentValue = firstNonEmptyString(...valueKeys.map((key) => next?.[key]));
  const currentRow = readPdpFieldQualityRow(next, fieldKey);
  const currentStatus = normalizePdpQualityStatus(currentRow?.source_quality_status || currentRow?.sourceQualityStatus);
  const currentRank = rankPdpQualityStatus(currentStatus);
  const hasKnownWeakStatus =
    Boolean(currentStatus) &&
    (/low|missing|unknown|force_filled/.test(currentStatus) || currentRank < 3);
  const shouldReplaceCurrent =
    !currentValue ||
    hasKnownWeakStatus;
  if (!shouldReplaceCurrent) return next;

  const best = pickBestSourceBackedString(sources, fieldKey, valueKeys);
  if (!best || best.rank <= currentRank) return next;
  const currentSummary = asPlainObject(next?.pdp_field_quality_summary) || {};
  return {
    ...next,
    [valueKeys[0]]: best.value,
    pdp_field_quality_summary: {
      ...currentSummary,
      [fieldKey]: best.qualityRow,
    },
  };
}

function mergeMissingPdpContentFromPayload(product, payload) {
  const payloadObject = asPlainObject(payload) || {};
  const payloadSeedData = asPlainObject(payloadObject.seed_data) || {};
  const payloadSnapshot = asPlainObject(payloadSeedData.snapshot) || {};
  const externalSeed = asPlainObject(payloadObject.external_seed) || {};
  const externalSnapshot = asPlainObject(externalSeed.snapshot) || {};
  const contentSources = [payloadObject, payloadSeedData, payloadSnapshot, externalSeed, externalSnapshot];
  let next = product || {};

  for (const source of contentSources) {
    next = fillMissingString(next, source, [
      'title',
      'name',
      'subtitle',
      'brand',
      'brand_name',
      'vendor',
      'description',
      'pdp_description_raw',
      'raw_ingredient_text_clean',
      'pdp_ingredients_raw',
      'pdp_active_ingredients_raw',
      'pdp_how_to_use_raw',
      'source_url',
      'canonical_url',
      'destination_url',
      'url',
      'product_url',
      'handle',
    ]);
  }

  if (!asString(next.description)) {
    const nextDescription = firstNonEmptyString(
      payloadObject.description_text,
      payloadObject.pdp_description,
      payloadObject.pdp_description_raw,
      payloadObject.overview,
      payloadObject.summary,
      payloadSeedData.description,
      payloadSeedData.description_text,
      payloadSeedData.pdp_description,
      payloadSeedData.pdp_description_raw,
      payloadSeedData.overview,
      payloadSeedData.summary,
      payloadSnapshot.description,
      payloadSnapshot.description_text,
      payloadSnapshot.pdp_description,
      payloadSnapshot.pdp_description_raw,
      payloadSnapshot.overview,
      payloadSnapshot.summary,
      externalSeed.description,
      externalSeed.description_text,
      externalSeed.pdp_description,
      externalSeed.pdp_description_raw,
      externalSeed.overview,
      externalSeed.summary,
      externalSnapshot.description,
      externalSnapshot.description_text,
      externalSnapshot.pdp_description,
      externalSnapshot.pdp_description_raw,
      externalSnapshot.overview,
      externalSnapshot.summary,
    );
    if (nextDescription) next = { ...next, description: nextDescription };
  }

  if (!asString(next.how_to_use)) {
    const nextHowToUse = firstNonEmptyString(
      payloadObject.how_to_use,
      payloadObject.howToUse,
      payloadSeedData.how_to_use,
      payloadSeedData.howToUse,
      payloadSnapshot.how_to_use,
      payloadSnapshot.howToUse,
    );
    if (nextHowToUse) next = { ...next, how_to_use: nextHowToUse };
  }

  if (!Array.isArray(next.inci_list) || next.inci_list.length === 0) {
    const nextInci = [
      payloadObject.inci_list,
      payloadSeedData.inci_list,
      payloadSnapshot.inci_list,
      externalSeed.inci_list,
      externalSnapshot.inci_list,
    ]
      .map((value) => asArray(value))
      .find((items) => items.length > 0);
    if (nextInci?.length > 0) next = { ...next, inci_list: nextInci };
  }

  if (!Array.isArray(next.ingredients_inci) || next.ingredients_inci.length === 0) {
    const nextIngredientsInci = [
      payloadObject.ingredients_inci,
      payloadObject.ingredientsInci,
      payloadObject.inci_ingredients,
      payloadObject.inciIngredients,
      payloadObject.ingredients,
      payloadSeedData.ingredients_inci,
      payloadSeedData.ingredientsInci,
      payloadSnapshot.ingredients_inci,
      payloadSnapshot.ingredientsInci,
      externalSeed.ingredients_inci,
      externalSeed.ingredientsInci,
      externalSnapshot.ingredients_inci,
      externalSnapshot.ingredientsInci,
    ]
      .map((value) => asArray(value))
      .find((items) => items.length > 0);
    if (nextIngredientsInci?.length > 0) next = { ...next, ingredients_inci: nextIngredientsInci };
  }

  if (!Array.isArray(next.content_image_urls) || next.content_image_urls.length === 0) {
    const nextContentImageUrls = [
      payloadObject.content_image_urls,
      payloadSeedData.content_image_urls,
      payloadSnapshot.content_image_urls,
      externalSeed.content_image_urls,
      externalSnapshot.content_image_urls,
    ]
      .map((value) =>
        asArray(value)
          .map((item) => normalizePdpImageUrl(typeof item === 'string' ? item : item?.url || item?.image_url))
          .filter(Boolean),
      )
      .find((items) => items.length > 0);
    if (nextContentImageUrls?.length > 0) next = { ...next, content_image_urls: nextContentImageUrls };
  }

  if (!Array.isArray(next.active_ingredients) || next.active_ingredients.length === 0) {
    const nextActive = [
      payloadObject.active_ingredients,
      payloadSeedData.active_ingredients,
      payloadSnapshot.active_ingredients,
      externalSeed.active_ingredients,
      externalSnapshot.active_ingredients,
    ]
      .map((value) => asArray(value))
      .find((items) => items.length > 0);
    if (nextActive?.length > 0) next = { ...next, active_ingredients: nextActive };
  }

  if (!Array.isArray(next.pdp_details_sections) || next.pdp_details_sections.length === 0) {
    const nextSections = [
      payloadObject.pdp_details_sections,
      payloadObject.details_sections,
      payloadSeedData.pdp_details_sections,
      payloadSeedData.details_sections,
      payloadSnapshot.pdp_details_sections,
      payloadSnapshot.details_sections,
      externalSeed.pdp_details_sections,
      externalSeed.details_sections,
      externalSnapshot.pdp_details_sections,
      externalSnapshot.details_sections,
    ]
      .map((value) => asArray(value))
      .find((items) => items.length > 0);
    if (nextSections?.length > 0) {
      next = { ...next, pdp_details_sections: nextSections };
      next = mergeBetterPdpFieldQuality(next, contentSources, 'details_sections');
    }
  }

  next = replaceLowerQualityPdpString(next, contentSources, 'how_to_use_raw', [
    'pdp_how_to_use_raw',
    'how_to_use',
    'howToUse',
  ]);

  if (!Array.isArray(next.bundle_component_refs) || next.bundle_component_refs.length === 0) {
    const nextComponentRefs = [
      payloadObject.bundle_component_refs,
      payloadSeedData.bundle_component_refs,
      payloadSnapshot.bundle_component_refs,
      externalSeed.bundle_component_refs,
      externalSnapshot.bundle_component_refs,
    ]
      .map((value) => asArray(value))
      .find((items) => items.length > 0);
    if (nextComponentRefs?.length > 0) next = { ...next, bundle_component_refs: nextComponentRefs };
  }

  if (!Array.isArray(next.bundle_components) || next.bundle_components.length === 0) {
    const nextComponents = [
      payloadObject.bundle_components,
      payloadSeedData.bundle_components,
      payloadSnapshot.bundle_components,
      externalSeed.bundle_components,
      externalSnapshot.bundle_components,
    ]
      .map((value) => asArray(value))
      .find((items) => items.length > 0);
    if (nextComponents?.length > 0) next = { ...next, bundle_components: nextComponents };
  }

  return next;
}

function buildListingProductRef(listing) {
  if (!listing) return null;
  const merchantId = asString(listing?.merchant_id);
  const productId = asString(listing?.product_id);
  if (!merchantId || !productId) return null;
  return { merchant_id: merchantId, product_id: productId };
}

function sameListingRef(left, right) {
  return (
    asString(left?.merchant_id) === asString(right?.merchant_id) &&
    asString(left?.product_id) === asString(right?.product_id)
  );
}

// ADR-009: gate on external-seed SUPPLY, not on the retired sentinel seller.
// The stored payload of a seed listing goes stale between backfills, so the
// freshly-built seed product is the better variant source — and that is true of
// every seed listing, including the ~all of them the #1770 re-key moved onto
// per-brand observed sellers. Asking only about the legacy bucket served those
// rows their stale stored variants.
function shouldPreserveFreshExternalSeedVariantFields(selectedListing, selectedPayload, fallbackProduct) {
  const selectedProductId = asString(selectedListing?.product_id || selectedPayload?.product_id || selectedPayload?.id);
  // Same precedence the sentinel comparison used: the listing names the seller
  // when it has one, otherwise the payload does.
  const selectedIsSeedSupply = isExternalSeedIdentityRow({
    merchant_id: asString(selectedListing?.merchant_id || selectedPayload?.merchant_id),
    source_kind: selectedListing?.source_kind,
    product_id: selectedProductId,
  });
  if (!selectedIsSeedSupply) return false;
  const fallbackProductId = asString(fallbackProduct?.product_id || fallbackProduct?.id);
  if (selectedProductId && fallbackProductId && selectedProductId !== fallbackProductId) return false;
  return asArray(fallbackProduct?.variants).length > 0;
}

function overlaySelectedCommerceFields(product, selectedListing, fallbackProduct = null) {
  const selectedPayload =
    asPlainObject(selectedListing?.source_payload) || asPlainObject(fallbackProduct) || {};
  if (!Object.keys(selectedPayload).length) return product;

  const next = { ...(product || {}) };
  const selectedMerchantId = asString(selectedListing?.merchant_id || selectedPayload.merchant_id);
  // ADR-009: savings presentation ("was $X", store-discount badges) is only
  // overlaid for a seller we transact with. Crawl-sourced seed payloads carry
  // unverified compare-at claims, so external-seed supply is suppressed — and
  // after the #1770 re-key that supply is mostly keyed on per-brand observed
  // sellers, which a bare comparison against the retired sentinel seller reads
  // as "real merchant" and lets the unverified claims through.
  const selectedIsSeedSupply = isExternalSeedIdentityRow({
    merchant_id: selectedMerchantId,
    source_kind: selectedListing?.source_kind,
    product_id: asString(selectedListing?.product_id || selectedPayload.product_id || selectedPayload.id),
  });
  const savingsFields =
    selectedMerchantId && !selectedIsSeedSupply ? SAVINGS_PRESENTATION_FIELDS : [];
  const directFields = [
    'price',
    'currency',
    'variants',
    'variant',
    'default_variant_id',
    'defaultVariantId',
    'sku',
    'sku_id',
    'platform',
    'platform_product_id',
    'platformProductId',
    'shopify_id',
    'shipping',
    'shipping_cost',
    'returns',
    'promotions',
    'inventory',
    'availability',
    'in_stock',
    'commerce_facts',
    'commerce_facts_v1',
    'agent_safe_commerce_facts',
    'fulfillment_type',
    'purchase_route',
    'commerce_mode',
    'checkout_handoff',
    'checkout_url',
    'merchant_checkout_url',
    'external_redirect_url',
    'destination_url',
    'canonical_url',
    'url',
    'product_url',
    'source_url',
    'sourceUrl',
    // Who sells it. The offer built from this product names its seller from these fields.
    'seller_of_record',
    'sellerOfRecord',
    'seller_name',
    'sellerName',
    'store_name',
    'storeName',
    'merchant_name',
    'merchantName',
    ...savingsFields,
  ];
  // The product above carries the CONTENT listing's payload. When the selected seller is a different
  // listing, every commerce field that listing's payload does not restate must go, not stay behind
  // under the selected seller's ids. On the two-seller Arencia group (JP 2400 JPY, US 15 USD;
  // tests/integration/get_pdp_v2_card_seller_matches_price) opening the US listing labelled its $15
  // offer with the JP store's name, because the JP listing supplied the content.
  const selectedRef = {
    merchant_id: selectedMerchantId,
    product_id: asString(selectedListing?.product_id || selectedPayload.product_id || selectedPayload.id),
  };
  if (!sameListingRef(next, selectedRef)) {
    for (const key of [...directFields, ...SAVINGS_PRESENTATION_FIELDS]) delete next[key];
  }
  for (const key of directFields) {
    if (selectedPayload[key] !== undefined) next[key] = selectedPayload[key];
  }

  if (shouldPreserveFreshExternalSeedVariantFields(selectedListing, selectedPayload, fallbackProduct)) {
    for (const key of [
      'variants',
      'variant',
      'default_variant_id',
      'defaultVariantId',
      'selected_variant_id',
      'selectedVariantId',
    ]) {
      if (fallbackProduct?.[key] !== undefined) next[key] = fallbackProduct[key];
    }
  }

  next.merchant_id = asString(selectedListing?.merchant_id || selectedPayload.merchant_id) || next.merchant_id;
  next.product_id = selectedRef.product_id || next.product_id;
  return next;
}

function isTruthyStrictSourceFlag(value) {
  return value === true || asString(value).toLowerCase() === 'true';
}

function readStrictPdpSourceBlockerMarker(payload) {
  const source = asPlainObject(payload) || {};
  const seedData = asPlainObject(source.seed_data) || {};
  const snapshot = asPlainObject(seedData.snapshot) || {};
  return (
    asPlainObject(source.strict_pdp_source_blocker_v1) ||
    asPlainObject(seedData.strict_pdp_source_blocker_v1) ||
    asPlainObject(snapshot.strict_pdp_source_blocker_v1) ||
    null
  );
}

function isStrictUnsafePdpSourceListing(listing) {
  const marker = readStrictPdpSourceBlockerMarker(asPlainObject(listing?.source_payload));
  return isTruthyStrictSourceFlag(marker?.unsafe_source);
}

function stripStrictUnsafePdpContentFields(product) {
  const next = {
    ...(product && typeof product === 'object' ? product : {}),
  };
  for (const key of [
    'description',
    'pdp_description_raw',
    'raw_ingredient_text_clean',
    'pdp_ingredients_raw',
    'pdp_active_ingredients_raw',
    'pdp_how_to_use_raw',
    'how_to_use',
    'howToUse',
    'usage',
    'directions',
    'ingredients_inci',
    'ingredientsInci',
    'inci_list',
    'inci_normalized',
    'active_ingredients',
    'key_ingredients',
    'hero_ingredients',
    'ingredient_intel',
    'ingredient_tokens',
    'ingredient_names',
    'ingredientNames',
    'pdp_details_sections',
    'details_sections',
    'pdp_faq_items',
    'content_image_urls',
  ]) {
    delete next[key];
  }
  return next;
}

function composeSyntheticCanonicalProduct({
  requestedListing,
  exactListings,
  lineListings,
  fallbackProduct = null,
} = {}) {
  const sortedExact = sortListingsForAuthority(exactListings);
  const sortedLine = sortListingsForAuthority(lineListings);
  const isInternalListing = (listing) =>
    asString(listing?.source_kind).toLowerCase() === 'internal';
  const requestedListingIsStrictUnsafe = isStrictUnsafePdpSourceListing(requestedListing);
  const canUseListingAsContent = (listing) => {
    if (!listing || typeof listing !== 'object') return false;
    if (isInternalListing(listing)) return false;
    if (isStrictUnsafePdpSourceListing(listing)) return false;
    if (requestedListingIsStrictUnsafe && !sameListingRef(listing, requestedListing)) return false;
    return true;
  };
  const contentExact = sortListingsForAuthority(sortedExact.filter(canUseListingAsContent));
  const contentLine = requestedListingIsStrictUnsafe
    ? []
    : sortListingsForAuthority(sortedLine.filter(canUseListingAsContent));
  const contentListing =
    contentExact[0] ||
    contentLine[0] ||
    (requestedListingIsStrictUnsafe ? requestedListing : null) ||
    sortedExact[0] ||
    sortedLine[0] ||
    requestedListing ||
    null;
  const commerceListing = requestedListing || contentListing;
  const basePayload =
    asPlainObject(contentListing?.source_payload) ||
    asPlainObject(commerceListing?.source_payload) ||
    asPlainObject(fallbackProduct) ||
    {};
  if (!contentListing && !commerceListing && !Object.keys(basePayload).length) return null;

  let product = {
    ...basePayload,
    merchant_id: asString(contentListing?.merchant_id || basePayload.merchant_id) || undefined,
    product_id: asString(contentListing?.product_id || basePayload.product_id || basePayload.id) || undefined,
    source: 'synthetic_canonical',
    canonical_scope: 'synthetic',
  };

  const contentMergeListings = [];
  const seenContentListingKeys = new Set();
  const mergeListingCandidates = requestedListingIsStrictUnsafe
    ? [requestedListing]
    : [...contentExact, ...contentLine, ...sortedExact, ...sortedLine];
  for (const listing of mergeListingCandidates) {
    if (!listing || typeof listing !== 'object') continue;
    const listingKey = [
      asString(listing?.merchant_id),
      asString(listing?.product_id),
      asString(listing?.source_kind),
    ]
      .filter(Boolean)
      .join('::');
    if (listingKey && seenContentListingKeys.has(listingKey)) continue;
    if (listingKey) seenContentListingKeys.add(listingKey);
    contentMergeListings.push(listing);
  }

  for (const listing of contentMergeListings) {
    const payload = asPlainObject(listing?.source_payload) || {};
    product = mergeMissingPdpContentFromPayload(product, payload);
  }
  if (fallbackProduct && sameListingRef(commerceListing, fallbackProduct)) {
    product = mergeMissingPdpContentFromPayload(product, fallbackProduct);
  }

  if (requestedListingIsStrictUnsafe) {
    product = stripStrictUnsafePdpContentFields(product);
    product.strict_pdp_source_inheritance_blocked = true;
  }

  const exactImages = [];
  const previewImages = [];
  const exactSeen = new Set();
  const previewSeen = new Set();
  const fallbackHasCachedImageContract =
    fallbackProduct && collectCachedSeedImageUrls(fallbackProduct.seed_data).length > 0;
  const appendExactImage = (item) => {
    const key = buildPdpImageDedupeKey(item?.url) || item?.url;
    if (!key || exactSeen.has(key)) return;
    exactSeen.add(key);
    exactImages.push(item);
  };
  const productLineOptions = buildProductLineOptions({ lineListings: sortedLine, baseListing: commerceListing });
  const productLineOptionName = firstNonEmptyString(
    productLineOptions.find((item) => item?.selected)?.option_name,
    productLineOptions[0]?.option_name,
  );
  if (fallbackHasCachedImageContract && sameListingRef(commerceListing || contentListing, fallbackProduct)) {
    buildImageEntriesForPayload(fallbackProduct, commerceListing || contentListing, 'exact_item').forEach(appendExactImage);
  }
  for (const listing of sortedExact) {
    if (fallbackHasCachedImageContract && sameListingRef(listing, fallbackProduct)) continue;
    for (const item of buildImageEntriesForListing(listing, 'exact_item')) {
      appendExactImage(item);
    }
  }
  for (const listing of sortedLine) {
    if (
      asString(listing?.sellable_item_group_id) &&
      asString(listing?.sellable_item_group_id) === asString(contentListing?.sellable_item_group_id)
    ) {
      continue;
    }
    const firstImage = buildImageEntriesForListing(listing, 'product_line_preview')[0];
    if (!firstImage) continue;
    const key = buildPdpImageDedupeKey(firstImage.url) || firstImage.url;
    if (!key || previewSeen.has(key) || exactSeen.has(key)) continue;
    previewSeen.add(key);
    previewImages.push(firstImage);
  }

  const fallbackSummary =
    asPlainObject(fallbackProduct?.review_summary) ||
    asPlainObject(fallbackProduct?.reviews_summary) ||
    null;
  const exactSummary = aggregateReviewSummary(sortedExact, fallbackSummary);
  const lineSummary = aggregateReviewSummary(sortedLine, exactSummary || fallbackSummary);
  const scopedReviewSummary = buildReviewScopeMetadata(exactSummary, lineSummary);

  product = {
    ...overlaySelectedCommerceFields(product, commerceListing, fallbackProduct),
    ...(exactImages[0] ? { image_url: exactImages[0].url } : {}),
    ...(exactImages.length ? { images: exactImages, image_urls: exactImages } : {}),
    ...(previewImages.length ? { line_preview_images: previewImages } : {}),
    ...(productLineOptions.length > 1
      ? {
          product_line_options: productLineOptions,
          product_line_option_name: productLineOptionName || 'Option',
        }
      : {}),
    ...(scopedReviewSummary ? { review_summary: scopedReviewSummary } : {}),
    pdp_content_source:
      contentListing && commerceListing && !sameListingRef(contentListing, commerceListing)
        ? 'canonical_inherited'
        : 'self',
    commerce_source: 'selected_seller_store',
    canonical_content_ref: buildListingProductRef(contentListing),
    selected_commerce_ref: buildListingProductRef(commerceListing),
    gallery_scope: 'exact_item',
    preview_scope: 'product_line',
  };

  // Electronics spec surface is FIRST-CLASS on the composed product (main route
  // — founder decision: no render-time fallback digging into seed_data). The
  // synthetic/product_group lane composes its product from the selected listing
  // source_payloads (and the fallback canonical product), any of which may carry
  // the whitelisted electronics_meta a per-brand seller (merch_obs_) route needs.
  // Promote it here — otherwise the {...basePayload} spread that starts this
  // product would silently drop it whenever the winning content payload lacked a
  // first-class copy while a sibling listing / the fallback product had one.
  // Strict-unsafe listings block content inheritance, so promote only from the
  // requested listing's own payload in that case.
  {
    const electronicsMetaCandidates = requestedListingIsStrictUnsafe
      ? [asPlainObject(requestedListing?.source_payload)]
      : [
          product,
          basePayload,
          asPlainObject(contentListing?.source_payload),
          asPlainObject(commerceListing?.source_payload),
          asPlainObject(fallbackProduct),
        ];
    let promotedElectronicsMeta = null;
    for (const candidate of electronicsMetaCandidates) {
      const source = asPlainObject(candidate);
      promotedElectronicsMeta =
        pickElectronicsMeta(source?.electronics_meta) ||
        pickElectronicsMeta(asPlainObject(source?.seed_data)?.electronics_meta);
      if (promotedElectronicsMeta) break;
    }
    if (promotedElectronicsMeta) product.electronics_meta = promotedElectronicsMeta;
    else if ('electronics_meta' in product) delete product.electronics_meta;
  }

  return {
    product,
    canonical_product_ref: buildListingProductRef(contentListing),
    selected_commerce_ref: buildListingProductRef(commerceListing),
  };
}

function normalizeIdentityRows(rows) {
  const out = [];
  for (const row of rows || []) {
    const parsed = parseIdentityRow(row);
    if (!parsed) continue;
    out.push(parsed);
  }
  return out;
}

// ADR-009 — the ONE listing-side answer to "is this row external-seed SUPPLY?"
// (crawl-sourced, no upstream merchant checkout/API, PDP served straight from
// the seed payload). It is deliberately NOT the same question as "is this the
// legacy anonymous placeholder seller?" — see buildLegacyExternalSeedLumpPredicate
// and the seller-name fallback in buildIdentitySearchOffer, which keep asking
// that narrower one.
//
// Two durable discriminators, in the order server.js's memberIsExternalSeedSupply
// uses them:
//   1. `source_kind`, written by this file's own external-seed writer and
//      untouched by the #1770 re-key;
//   2. the canonical seed-lane predicate (pdpRenderability.isSeedRoutedLane,
//      reached through the loose-object adapter in externalSeedLane).
//
// The lane predicate's FIRST arm is the equality against the retired sentinel
// merchant that used to live here, so this is a strict widening: the legacy
// bucket keeps every verdict it had.
//
// WHAT THE WIDENING ACTUALLY REACHES — measured, because the honest answer is
// narrower than "the canonical 4-arm lane". `parseIdentityRow` (~569) returns
// only {source_listing_ref, merchant_id, product_id, source_kind, source_tier,
// source_payload, merchant_name, variant_axes, is_primary}. The lane adapter
// reads platform / source_system / product_data — NONE of which a parsed
// listing carries (its payload key is source_payload). So the lane's platform
// and source_system arms are structurally unreachable here, and the effective
// predicate is:
//     sentinel merchant  OR  source_kind='external_seed'  OR  ext_/ext: id
// That is real coverage — source_kind is written by this file's own seed
// writer and survives the re-key — but a per-brand observed seller
// (merch_obs_…) carrying NEITHER source_kind NOR an ext_ id is NOT reached.
// isSeedRoutedLane has no merch_obs_ arm. Widening further means carrying
// platform/source_system through parseIdentityRow, which is its own change.
function isExternalSeedIdentityRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (asString(row.source_kind).toLowerCase() === 'external_seed') return true;
  return isExternalSeedLaneProduct(row);
}

function hydrateIdentityRowSourcePayloadFromSeed(row, seedRow) {
  if (!row || !seedRow) return row;
  const freshProduct = buildExternalSeedProduct(seedRow);
  if (!freshProduct || !asString(freshProduct.product_id || freshProduct.id)) return row;
  return {
    ...row,
    source_payload: freshProduct,
    runtime_source_payload_hydrated: true,
    runtime_source_payload_hydrated_at: new Date().toISOString(),
  };
}

async function hydrateIdentityRowsFromCurrentExternalSeeds(rows, queryFn = query) {
  const normalizedRows = normalizeIdentityRows(rows);
  const productIds = uniqueStrings(
    normalizedRows
      .filter(isExternalSeedIdentityRow)
      .map((row) => asString(row.product_id)),
    500,
  );
  if (!productIds.length || !process.env.DATABASE_URL || typeof queryFn !== 'function') {
    return normalizedRows;
  }

  try {
    const result = await queryFn(
      `
        SELECT *
        FROM external_product_seeds
        WHERE external_product_id = ANY($1::text[])
          AND status = 'active'
      `,
      [productIds],
    );
    const seedByExternalProductId = new Map(
      (result?.rows || []).map((row) => [asString(row.external_product_id), row]),
    );
    return normalizedRows.map((row) => {
      const seedRow = seedByExternalProductId.get(asString(row.product_id));
      if (!seedRow) return row;
      return parseIdentityRow(hydrateIdentityRowSourcePayloadFromSeed(row, seedRow)) || row;
    });
  } catch (err) {
    if (looksLikeRelationMissing(err)) return normalizedRows;
    logger.warn(
      {
        err: err?.message || String(err),
        product_count: productIds.length,
      },
      'pdp identity runtime source payload hydration failed',
    );
    return normalizedRows;
  }
}

function normalizeListingMoney(value, fallbackCurrency = 'USD', context = {}) {
  const currency = firstNonEmptyString(
    value?.currency,
    value?.currencyCode,
    value?.current?.currency,
    value?.current?.currencyCode,
    fallbackCurrency,
    'USD',
  ).toUpperCase();
  const rawAmount =
    value && typeof value === 'object'
      ? value.amount ?? value.value ?? value.current?.amount ?? value.price_amount
      : value;
  const numeric =
    typeof rawAmount === 'number'
      ? rawAmount
      : Number(String(rawAmount ?? '').replace(/[^0-9.-]+/g, ''));
  if (!Number.isFinite(numeric)) return null;
  const normalizedAmount = normalizeExternalSeedPrice(rawAmount, {
    ...context,
    currency,
  });
  return {
    amount: Number.isFinite(Number(normalizedAmount)) ? Number(normalizedAmount) : numeric,
    currency,
  };
}

function readListingPrice(listing) {
  const payload = asPlainObject(listing?.source_payload) || {};
  const payloadSeedData = asPlainObject(payload.seed_data) || {};
  const payloadSnapshot = asPlainObject(payloadSeedData.snapshot) || {};
  return normalizeListingMoney(
    payload.price ?? payload.pricing?.price ?? payload.current_price ?? payload.amount,
    payload.currency || payload.price_currency || payload.pricing?.currency || 'USD',
    {
      title: firstNonEmptyString(payload.title, payload.name, payloadSeedData.title, payloadSnapshot.title),
      description: firstNonEmptyString(payload.description, payloadSeedData.description, payloadSnapshot.description),
      category: firstNonEmptyString(
        payload.category,
        payload.product_type,
        payloadSeedData.category,
        payloadSeedData.product_type,
        payloadSnapshot.category,
        payloadSnapshot.product_type,
      ),
      canonicalUrl: firstNonEmptyString(
        payload.canonical_url,
        payload.canonicalUrl,
        payloadSeedData.canonical_url,
        payloadSnapshot.canonical_url,
        payload.url,
      ),
      destinationUrl: firstNonEmptyString(
        payload.destination_url,
        payload.destinationUrl,
        payload.external_redirect_url,
        payloadSeedData.destination_url,
        payloadSnapshot.destination_url,
      ),
    },
  );
}

function listingInStock(listing) {
  const payload = asPlainObject(listing?.source_payload) || {};
  const availability = firstNonEmptyString(payload.availability, payload.inventory?.availability);
  if (/out[_\s-]?of[_\s-]?stock|sold[_\s-]?out|unavailable/i.test(availability)) return false;
  if (payload.in_stock === false || payload.inventory?.in_stock === false) return false;
  return true;
}

function pickDefaultCommerceListing(listings) {
  const candidates = normalizeIdentityRows(listings);
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const aInternal = asString(a.source_kind).toLowerCase() === 'internal' ? 1 : 0;
    const bInternal = asString(b.source_kind).toLowerCase() === 'internal' ? 1 : 0;
    if (aInternal !== bInternal) return bInternal - aInternal;
    const aStock = listingInStock(a) ? 1 : 0;
    const bStock = listingInStock(b) ? 1 : 0;
    if (aStock !== bStock) return bStock - aStock;
    const aPrice = readListingPrice(a);
    const bPrice = readListingPrice(b);
    if (aPrice && bPrice && aPrice.currency === bPrice.currency && aPrice.amount !== bPrice.amount) {
      return aPrice.amount - bPrice.amount;
    }
    if (aPrice && !bPrice) return -1;
    if (!aPrice && bPrice) return 1;
    return scoreListingCompleteness(b) - scoreListingCompleteness(a);
  })[0];
}

function buildIdentitySearchOffer(listing, groupId) {
  const merchantId = asString(listing?.merchant_id);
  const productId = asString(listing?.product_id);
  if (!merchantId || !productId) return null;
  const payload = asPlainObject(listing?.source_payload) || {};
  const price = readListingPrice(listing);
  const merchantName = firstNonEmptyString(
    payload.merchant_name,
    payload.store_name,
    payload.vendor,
    payload.brand?.name,
    payload.brand,
    // ADR-009 — KEPT ON PURPOSE, and it is the one comparison in this file that
    // must stay narrow. This is a LABEL of last resort, and it asks the
    // OWNERSHIP question buildLegacyExternalSeedLumpPredicate asks, not the
    // supply question: the legacy anonymous bucket has a placeholder
    // catalog_merchants row and genuinely has no seller to name. A per-brand
    // observed seller (merch_obs_…) DOES have one — this function names it from
    // the payload's vendor/brand, which the seed writer requires (~5041), not
    // from catalog_merchants — so widening this to the seed lane would
    // overwrite a real seller of record with a generic placeholder —
    // the opposite of what the re-key was for. Left as an equality against the
    // retired sentinel seller so it retires with the bucket itself.
    merchantId === EXTERNAL_SEED_MERCHANT_ID ? 'External reference' : '',
  );
  // ADR-009: suppress unverified crawl-sourced savings claims for ALL
  // external-seed supply — the listing row carries the durable source_kind, so
  // observed-seller seeds are covered here, not just the legacy bucket.
  const savingsFields =
    merchantId && !isExternalSeedIdentityRow(listing)
      ? pickSavingsPresentationFields(payload)
      : {};
  const commerceFacts = asPlainObject(payload.commerce_facts_v1) || asPlainObject(payload.commerce_facts);
  const agentSafeCommerceFacts = asPlainObject(payload.agent_safe_commerce_facts);
  return {
    offer_id: stableHash('of_identity', [groupId, merchantId, productId]),
    product_group_id: groupId,
    merchant_id: merchantId,
    product_id: productId,
    product_ref: { merchant_id: merchantId, product_id: productId },
    ...(merchantName ? { merchant_name: merchantName } : {}),
    ...(price ? { price } : {}),
    ...(payload.inventory ? { inventory: payload.inventory } : {}),
    ...(payload.availability ? { availability: payload.availability } : {}),
    ...(payload.shipping ? { shipping: payload.shipping } : {}),
    ...(payload.returns ? { returns: payload.returns } : {}),
    ...(Array.isArray(payload.promotions) && payload.promotions.length ? { promotions: payload.promotions } : {}),
    ...(commerceFacts ? { commerce_facts_v1: commerceFacts, commerce_facts: commerceFacts } : {}),
    ...(agentSafeCommerceFacts ? { agent_safe_commerce_facts: agentSafeCommerceFacts } : {}),
    ...(payload.purchase_route ? { purchase_route: payload.purchase_route } : {}),
    ...(payload.commerce_mode ? { commerce_mode: payload.commerce_mode } : {}),
    ...(payload.checkout_handoff ? { checkout_handoff: payload.checkout_handoff } : {}),
    ...(payload.merchant_checkout_url ? { merchant_checkout_url: payload.merchant_checkout_url } : {}),
    ...(payload.external_redirect_url ? { external_redirect_url: payload.external_redirect_url } : {}),
    ...(payload.destination_url ? { destination_url: payload.destination_url } : {}),
    ...(payload.url ? { url: payload.url } : {}),
    ...savingsFields,
    offer_source: 'group_fused',
    commerce_source: 'selected_seller_store',
  };
}

function buildIdentitySearchProduct(groupId, rows) {
  const groupRows = normalizeIdentityRows(rows);
  if (!groupId || !groupRows.length) return null;
  const commerceListing = pickDefaultCommerceListing(groupRows) || groupRows[0];
  const contentListings = groupRows.filter(
    (row) => asString(row?.source_kind).toLowerCase() !== 'internal',
  );
  const composed = composeSyntheticCanonicalProduct({
    requestedListing: commerceListing,
    exactListings: contentListings.length ? contentListings : groupRows,
    lineListings: groupRows,
  });
  if (!composed?.product) return null;
  const offers = groupRows
    .map((row) => buildIdentitySearchOffer(row, groupId))
    .filter(Boolean);
  const selectedRef = composed.selected_commerce_ref || buildListingProductRef(commerceListing);
  const canonicalRef = composed.canonical_product_ref || buildListingProductRef(groupRows[0]);
  const prices = offers
    .map((offer) => normalizeListingMoney(offer.price))
    .filter(Boolean);
  const firstCurrency = prices[0]?.currency || null;
  const sameCurrencyPrices = firstCurrency
    ? prices.filter((price) => price.currency === firstCurrency)
    : [];
  const fromPrice = sameCurrencyPrices.length
    ? sameCurrencyPrices.reduce((best, price) => (price.amount < best.amount ? price : best), sameCurrencyPrices[0])
    : null;
  const confidence = Math.max(
    ...groupRows.map((row) => Number(row.identity_confidence || 0)).filter(Number.isFinite),
    0,
  );
  const product = {
    ...composed.product,
    merchant_id: selectedRef?.merchant_id || composed.product.merchant_id,
    product_id: selectedRef?.product_id || composed.product.product_id,
    id: selectedRef?.product_id || composed.product.product_id,
    product_ref: selectedRef || composed.product.product_ref,
    canonical_product_ref: canonicalRef || null,
    selected_commerce_ref: selectedRef || null,
    product_group_id: groupId,
    sellable_item_group_id: groupId,
    offer_source: 'group_fused',
    commerce_source: 'selected_seller_store',
    content_review_state:
      canonicalRef && selectedRef && !sameListingRef(canonicalRef, selectedRef) ? 'pending' : 'not_needed',
    offers,
    offers_count: offers.length,
    offer_count: offers.length,
    has_multiple_offers: offers.length > 1,
    grouped: offers.length > 1,
    ...(fromPrice ? { from_price: fromPrice, price_range: { min: fromPrice } } : {}),
    identity_confidence: confidence || null,
    match_basis: uniqueStrings(groupRows.flatMap((row) => asArray(row.match_basis)), 20),
    search_recall_source: 'pdp_identity_graph',
  };
  return product;
}

function scoreIdentitySearchProductForQuery(product, normalizedQuery) {
  if (!product || typeof product !== 'object') return -Infinity;
  let score = 0;
  const title = normalizeTitleToken(firstNonEmptyString(product.title, product.name, product.display_name));
  const queryText = normalizeTitleToken(normalizedQuery);
  if (title && queryText) {
    if (title === queryText) score += 40;
    else if (queryText.includes(title)) score += 24;
    else if (title.includes(queryText)) score += 10;
  }
  // ADR-009: the bonus is for a group that resolved onto a seller we transact
  // with, over one that only has crawl supply behind it. Comparing against the
  // retired sentinel seller alone stopped discriminating once the re-key moved
  // that same crawl supply onto per-brand observed sellers — every seed group
  // then scored as if it were a connected merchant and tied with one.
  //
  // The composed product carries no source_kind (it is a fused view, not a
  // listing row), so the lane verdict here rests on the ref's seller plus the
  // seed id prefix. That covers the mirror corpus; a seed whose external id is
  // neither sentinel-keyed nor `ext_`-prefixed still scores as a merchant.
  const selectedRef = product.selected_commerce_ref || product;
  const selectedMerchant = asString(selectedRef?.merchant_id || product.merchant_id);
  const selectedIsSeedSupply = isExternalSeedIdentityRow({
    merchant_id: selectedMerchant,
    product_id: asString(selectedRef?.product_id || product.product_id || product.id),
  });
  if (selectedMerchant && !selectedIsSeedSupply) score += 24;
  if (product.has_multiple_offers === true || Number(product.offers_count || 0) > 1) score += 20;
  if (asString(product.pdp_content_source) === 'canonical_inherited') score += 10;
  if (asString(product.offer_source) === 'group_fused') score += 5;
  score += Math.min(10, Math.max(0, Number(product.identity_confidence || 0) * 10));

  const variantPenaltyTokens = ['jumbo', 'mini', 'refill', 'travel', 'sample', '100 ml', '100ml'];
  for (const token of variantPenaltyTokens) {
    if (title.includes(token) && !queryText.includes(token)) score -= 18;
  }
  return score;
}

async function searchPdpIdentityGroupsForQuery({
  queryText,
  limit = 5,
  queryFn = query,
} = {}) {
  const normalizedQuery = normalizeTitleToken(queryText);
  const compactQuery = normalizedQuery.replace(/\s+/g, '');
  const normalizedLimit = Math.max(1, Math.min(20, Number(limit) || 5));
  if (!normalizedQuery || normalizedQuery.length < 4 || !process.env.DATABASE_URL) {
    return {
      products: [],
      metadata: {
        attempted: Boolean(normalizedQuery),
        applied: false,
        reason: !normalizedQuery ? 'empty_query' : !process.env.DATABASE_URL ? 'db_not_configured' : 'query_too_short',
      },
    };
  }
  try {
    const candidateRes = await queryFn(
      `
        SELECT *
        FROM pdp_identity_listing
        WHERE identity_status = 'approved'
          AND review_required = false
          AND sellable_item_group_id IS NOT NULL
          AND (
            title_norm = $1
            OR title_core_norm = $1
            OR (
              length(coalesce(title_core_norm, '')) >= 5
              AND $1 LIKE ('%' || title_core_norm || '%')
              AND length(replace(coalesce(brand_norm, ''), ' ', '')) >= 4
              AND $2 LIKE ('%' || replace(brand_norm, ' ', '') || '%')
            )
          )
        ORDER BY
          CASE WHEN source_tier = 'brand' THEN 0 ELSE 1 END,
          identity_confidence DESC NULLS LAST,
          updated_at DESC NULLS LAST,
          created_at DESC NULLS LAST
        LIMIT $3
      `,
      [normalizedQuery, compactQuery, normalizedLimit * 10],
    );
    const candidateRows = normalizeIdentityRows(candidateRes?.rows).filter((row) =>
      asString(row.sellable_item_group_id),
    );
    const groupIds = uniqueStrings(
      candidateRows.map((row) => asString(row.sellable_item_group_id)),
      normalizedLimit,
    );
    if (!groupIds.length) {
      return {
        products: [],
        metadata: {
          attempted: true,
          applied: false,
          reason: 'no_identity_group_match',
          normalized_query: normalizedQuery,
        },
      };
    }
    const groupRowsRes = await queryFn(
      `
        SELECT *
        FROM pdp_identity_listing
        WHERE sellable_item_group_id = ANY($1::text[])
          AND identity_status = 'approved'
          AND review_required = false
        ORDER BY
          CASE WHEN source_kind = 'internal' THEN 0 ELSE 1 END,
          CASE WHEN source_tier = 'brand' THEN 0 ELSE 1 END,
          identity_confidence DESC NULLS LAST,
          updated_at DESC NULLS LAST,
          created_at DESC NULLS LAST
      `,
      [groupIds],
    );
    const rowsByGroup = new Map();
    for (const row of normalizeIdentityRows(groupRowsRes?.rows)) {
      const groupId = asString(row.sellable_item_group_id);
      if (!groupId) continue;
      const rows = rowsByGroup.get(groupId) || [];
      rows.push(row);
      rowsByGroup.set(groupId, rows);
    }
    const products = groupIds
      .map((groupId) => buildIdentitySearchProduct(groupId, rowsByGroup.get(groupId) || []))
      .filter(Boolean)
      .sort(
        (a, b) =>
          scoreIdentitySearchProductForQuery(b, normalizedQuery) -
          scoreIdentitySearchProductForQuery(a, normalizedQuery),
      )
      .slice(0, normalizedLimit);
    return {
      products,
      metadata: {
        attempted: true,
        applied: products.length > 0,
        reason: products.length > 0 ? 'identity_group_match' : 'identity_group_build_empty',
        normalized_query: normalizedQuery,
        matched_group_count: groupIds.length,
        returned_count: products.length,
      },
    };
  } catch (err) {
    if (looksLikeRelationMissing(err)) {
      return {
        products: [],
        metadata: {
          attempted: true,
          applied: false,
          reason: 'identity_tables_not_ready',
        },
      };
    }
    logger.warn(
      { err: err?.message || String(err), query: normalizedQuery },
      'PDP identity graph search recall failed',
    );
    return {
      products: [],
      metadata: {
        attempted: true,
        applied: false,
        reason: 'identity_search_error',
      },
    };
  }
}

function dedupeIdentityRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const parsed = parseIdentityRow(row);
    if (!parsed) continue;
    const key =
      asString(parsed.source_listing_ref) ||
      `${asString(parsed.merchant_id)}:${asString(parsed.product_id)}`;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

function hasSameStrongIdentity(left, right) {
  const leftStrong = asPlainObject(left?.strong_identity) || {};
  const rightStrong = asPlainObject(right?.strong_identity) || {};
  const leftUrl = asString(leftStrong.official_url);
  const rightUrl = asString(rightStrong.official_url);
  if (leftUrl && rightUrl && normalizeComparableUrl(leftUrl) === normalizeComparableUrl(rightUrl)) {
    return true;
  }
  const leftGtins = new Set(asArray(leftStrong.gtins).map((item) => asString(item)).filter(Boolean));
  if (leftGtins.size) {
    for (const gtin of asArray(rightStrong.gtins)) {
      if (leftGtins.has(asString(gtin))) return true;
    }
  }
  return false;
}

function scoreLiveIdentityCandidate(sourceListing, candidate) {
  if (!sourceListing || !candidate) return 0;
  const sourceBrand = asString(sourceListing.brand_norm || sourceListing.soft_identity?.brand_norm);
  const candidateBrand = asString(candidate.brand_norm || candidate.soft_identity?.brand_norm);
  const sourceTitleCore = asString(
    sourceListing.title_core_norm || sourceListing.soft_identity?.title_core_norm,
  );
  const candidateTitleCore = asString(
    candidate.title_core_norm || candidate.soft_identity?.title_core_norm,
  );
  if (!sourceBrand || !candidateBrand || sourceBrand !== candidateBrand) return 0;
  if (!sourceTitleCore || !candidateTitleCore || sourceTitleCore !== candidateTitleCore) return 0;

  let score = 0.82;
  if (hasSameStrongIdentity(sourceListing, candidate)) score += 0.12;

  const sourceAxes = serializeVariantAxes(sourceListing.variant_axes);
  const candidateAxes = serializeVariantAxes(candidate.variant_axes);
  if (sourceAxes && candidateAxes && sourceAxes === candidateAxes) score += 0.08;
  else if (sourceAxes && candidateAxes && sourceAxes !== candidateAxes) score -= 0.18;
  else if (sourceListing.variant_axes?.multi_variant === true || candidate.variant_axes?.multi_variant === true) {
    score -= 0.08;
  }

  if (asString(candidate.source_tier).toLowerCase() === 'brand') score += 0.04;
  return roundRatio(Math.max(0, Math.min(0.99, score)));
}

async function findApprovedIdentityMatchForLiveProduct({
  merchantId,
  productId,
  product,
  queryFn = query,
} = {}) {
  const draft = buildIdentityListingFromProduct({
    merchantId,
    productId,
    product,
    sourceKind: 'internal',
    sourceMeta: {
      source: 'live_product_identity_match',
    },
  });
  if (!draft?.brand_norm || !draft?.title_core_norm) return null;

  try {
    const result = await queryFn(
      `
        SELECT *
        FROM pdp_identity_listing
        WHERE brand_norm = $1
          AND title_core_norm = $2
          AND identity_status = 'approved'
          AND review_required = false
          AND ${buildActiveExternalSeedIdentityPredicate('pdp_identity_listing')}
        ORDER BY
          CASE WHEN source_tier = 'brand' THEN 0 ELSE 1 END,
          identity_confidence DESC NULLS LAST,
          updated_at DESC NULLS LAST,
          created_at DESC NULLS LAST
        LIMIT 50
      `,
      [draft.brand_norm, draft.title_core_norm],
    );
    const candidates = normalizeIdentityRows(result?.rows).filter(
      (row) => !sameListingRef(row, draft) && asString(row.sellable_item_group_id),
    );
    if (!candidates.length) return null;

    const groups = new Map();
    for (const row of candidates) {
      const groupId = asString(row.sellable_item_group_id);
      const current = groups.get(groupId) || { group_id: groupId, rows: [], score: 0 };
      const candidateScore = scoreLiveIdentityCandidate(draft, row);
      current.score = Math.max(current.score, candidateScore);
      current.rows.push(row);
      groups.set(groupId, current);
    }
    const ranked = Array.from(groups.values())
      .filter((group) => group.score >= 0.86)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.rows.length - a.rows.length;
      });
    if (!ranked.length) return null;

    const best = ranked[0];
    const second = ranked[1];
    if (second && best.score - second.score < 0.04) return null;
    const authority = sortListingsForAuthority(best.rows)[0] || best.rows[0];
    return {
      ...draft,
      sellable_item_group_id: asString(authority.sellable_item_group_id) || best.group_id,
      product_line_id: asString(authority.product_line_id) || draft.product_line_id,
      review_family_id: asString(authority.review_family_id) || draft.review_family_id,
      identity_status: 'approved',
      live_read_enabled: true,
      review_required: false,
      review_reason_codes: [],
      identity_confidence: Math.max(Number(draft.identity_confidence || 0), best.score),
      matched_by_rule: 'live_brand_title_identity_match',
      match_basis: uniqueStrings([
        ...asArray(draft.match_basis),
        ...asArray(authority.match_basis),
        `live_identity_match:${best.group_id}`,
      ]),
      source_meta: {
        ...(asPlainObject(draft.source_meta) || {}),
        live_identity_match: true,
        matched_sellable_item_group_id: best.group_id,
        matched_rows: best.rows.length,
        score: best.score,
      },
    };
  } catch (err) {
    if (looksLikeRelationMissing(err)) return null;
    logger.warn(
      {
        err: err?.message || String(err),
        merchant_id: merchantId,
        product_id: productId,
      },
      'PDP identity graph live product identity match failed',
    );
    return null;
  }
}

function isBrandAllowedForLive(product, identityRow = null) {
  if (!PDP_IDENTITY_GRAPH_BRAND_ALLOWLIST.size) return true;
  const brand = normalizeBrandToken(
    firstNonEmptyString(
      product?.brand?.name,
      product?.brand,
      product?.vendor,
      product?.brand_name,
      identityRow?.brand_norm,
      identityRow?.source_payload?.brand?.name,
      identityRow?.source_payload?.brand,
      identityRow?.source_payload?.vendor,
      identityRow?.source_payload?.brand_name,
    ),
  );
  return brand ? PDP_IDENTITY_GRAPH_BRAND_ALLOWLIST.has(brand) : false;
}

function isTrustedExactLiveIdentityRow(row) {
  if (!row || typeof row !== 'object') return false;
  return (
    asString(row.identity_status).toLowerCase() === 'approved' &&
    row.live_read_enabled === true &&
    row.review_required !== true &&
    Boolean(asString(row.sellable_item_group_id) || asString(row.product_line_id))
  );
}

async function maybeBuildLiveSyntheticPdp({
  merchantId,
  productId,
  canonicalProduct = null,
  queryFn = query,
  bypassCache = false,
  hydrateLineMemberPayloads = true,
} = {}) {
  if (!PDP_IDENTITY_GRAPH_ENABLED || !process.env.DATABASE_URL || typeof queryFn !== 'function') {
    return null;
  }

  const cacheKey = queryFn === query && !bypassCache ? buildLiveSyntheticPdpCacheKey({ merchantId, productId }) : '';
  const cached = readLiveSyntheticPdpCache(cacheKey);
  if (cached !== undefined) return cached;

  const loadLiveSyntheticPdp = async () => {
    const sourceRowRes = await queryFn(
      `
        SELECT *
        FROM pdp_identity_listing
        WHERE merchant_id = $1
          AND product_id = $2
          AND identity_status = 'approved'
          AND live_read_enabled = true
          AND review_required = false
          AND ${buildActiveExternalSeedIdentityPredicate('pdp_identity_listing')}
        LIMIT 1
      `,
      [merchantId, productId],
    );
    const exactSourceRow = parseIdentityRow(sourceRowRes?.rows?.[0]);
    let sourceRow =
      exactSourceRow ||
      (await findApprovedIdentityMatchForLiveProduct({
        merchantId,
        productId,
        product: canonicalProduct,
        queryFn,
      }));
    if (!sourceRow) {
      const catalogGroup = await resolveCanonicalCatalogEntityGroup({
        merchantId,
        productId,
        queryFn,
      }).catch(() => null);
      if (catalogGroup?.canonical_product_ref && Array.isArray(catalogGroup.group_members) && canonicalProduct) {
        const product = {
          ...canonicalProduct,
          product_group_id: catalogGroup.product_group_id,
          sellable_item_group_id: catalogGroup.sellable_item_group_id || catalogGroup.product_group_id,
          canonical_sig_id: catalogGroup.canonical_sig_id || catalogGroup.product_group_id,
          // Stable pg_*-first canonical product identity (sig_* fallback).
          canonical_entity_id: catalogGroup.canonical_entity_id || catalogGroup.product_group_id,
          content_key: catalogGroup.content_key || canonicalProduct.content_key || null,
          offer_source: 'group_fused',
          search_recall_source: 'canonical_catalog',
          offers_count: catalogGroup.offer_count || catalogGroup.group_members.length,
          offer_count: catalogGroup.offer_count || catalogGroup.group_members.length,
          has_multiple_offers: catalogGroup.has_multiple_offers === true || catalogGroup.group_members.length > 1,
          grouped: catalogGroup.group_members.length > 1,
        };
        // Electronics spec surface is FIRST-CLASS on the composed product (main
        // route — founder decision: no render-time fallback digging into
        // seed_data). This branch replaces the canonical product wholesale for
        // per-brand observed sellers (merch_obs_) resolved through the catalog
        // entity group — the LIVE product_group lane for minted Path-C
        // canonicals. When the fetched detail product lacks the meta (e.g. the
        // slug-keyed seed lookup resolved a lesser row), promote it from the
        // group members' source_payload — built off the LIVE
        // catalog_products.product_payload — primary member first. Guarded so a
        // valid upstream value is never clobbered; whitelisted so only the
        // recognized spec shape is admitted.
        if (!pickElectronicsMeta(product.electronics_meta)) {
          let promotedElectronicsMeta =
            pickElectronicsMeta(asPlainObject(canonicalProduct.seed_data)?.electronics_meta) || null;
          if (!promotedElectronicsMeta) {
            const orderedMembers = [...catalogGroup.group_members].sort(
              (a, b) => (a?.is_primary === true ? 0 : 1) - (b?.is_primary === true ? 0 : 1),
            );
            for (const member of orderedMembers) {
              const memberPayload = asPlainObject(member?.source_payload) || {};
              promotedElectronicsMeta =
                pickElectronicsMeta(memberPayload.electronics_meta) ||
                pickElectronicsMeta(asPlainObject(memberPayload.seed_data)?.electronics_meta);
              if (promotedElectronicsMeta) break;
            }
          }
          if (promotedElectronicsMeta) product.electronics_meta = promotedElectronicsMeta;
          else delete product.electronics_meta;
        }
        return writeLiveSyntheticPdpCache(cacheKey, {
          synthetic_product: product,
          canonical_product_ref: catalogGroup.canonical_product_ref,
          sellable_item_group_id: catalogGroup.sellable_item_group_id || catalogGroup.product_group_id || null,
          product_line_id: null,
          review_family_id: null,
          identity_confidence: 0.96,
          match_basis: [
            ...(catalogGroup.content_key ? [`content_key:${catalogGroup.content_key}`] : []),
            ...(catalogGroup.canonical_sig_id ? [`canonical_sig:${catalogGroup.canonical_sig_id}`] : []),
          ],
          canonical_scope: 'canonical_catalog',
          content_review_state: 'not_needed',
          group_members: catalogGroup.group_members,
          line_members: catalogGroup.group_members,
          content_key: catalogGroup.content_key || null,
          canonical_sig_id: catalogGroup.canonical_sig_id || catalogGroup.product_group_id || null,
        });
      }
      return writeLiveSyntheticPdpCache(cacheKey, null);
    }
    [sourceRow] = await hydrateIdentityRowsFromCurrentExternalSeeds([sourceRow], queryFn);
    if (!isTrustedExactLiveIdentityRow(exactSourceRow) && !isBrandAllowedForLive(canonicalProduct, sourceRow)) {
      return writeLiveSyntheticPdpCache(cacheKey, null);
    }
    const allowApprovedWithoutLiveRead =
      asPlainObject(sourceRow.source_meta)?.live_identity_match === true;

    const [exactRowsRes, lineRowsRes] = await Promise.all([
      queryFn(
        `
          SELECT *
          FROM pdp_identity_listing
          WHERE sellable_item_group_id = $1
            AND identity_status = 'approved'
            AND ($2::boolean = true OR live_read_enabled = true)
            AND review_required = false
            AND ${buildActiveExternalSeedIdentityPredicate('pdp_identity_listing')}
          ORDER BY
            CASE WHEN source_tier = 'brand' THEN 0 ELSE 1 END,
            identity_confidence DESC NULLS LAST,
            updated_at DESC NULLS LAST,
            created_at DESC NULLS LAST
        `,
        [sourceRow.sellable_item_group_id, allowApprovedWithoutLiveRead],
      ),
      queryFn(
        `
          SELECT *
          FROM pdp_identity_listing
          WHERE product_line_id = $1
            AND identity_status = 'approved'
            AND ($2::boolean = true OR live_read_enabled = true)
            AND review_required = false
            AND ${buildActiveExternalSeedIdentityPredicate('pdp_identity_listing')}
          ORDER BY
            CASE WHEN source_tier = 'brand' THEN 0 ELSE 1 END,
            identity_confidence DESC NULLS LAST,
            updated_at DESC NULLS LAST,
            created_at DESC NULLS LAST
        `,
        [sourceRow.product_line_id, allowApprovedWithoutLiveRead],
      ),
    ]);
    const exactListings = await hydrateIdentityRowsFromCurrentExternalSeeds(
      dedupeIdentityRows([sourceRow, ...(exactRowsRes?.rows || [])]),
      queryFn,
    );
    const rawLineListings = normalizeIdentityRows(lineRowsRes?.rows);
    const lineListings = hydrateLineMemberPayloads
      ? await hydrateIdentityRowsFromCurrentExternalSeeds(rawLineListings, queryFn)
      : rawLineListings;
    const composed = composeSyntheticCanonicalProduct({
      requestedListing: sourceRow,
      exactListings,
      lineListings,
      fallbackProduct: canonicalProduct,
    });
    if (!composed?.product) return writeLiveSyntheticPdpCache(cacheKey, null);
    return writeLiveSyntheticPdpCache(cacheKey, {
      synthetic_product: composed.product,
      canonical_product_ref: composed.canonical_product_ref,
      sellable_item_group_id: asString(sourceRow.sellable_item_group_id) || null,
      product_line_id: asString(sourceRow.product_line_id) || null,
      review_family_id: asString(sourceRow.review_family_id) || null,
      identity_confidence: Number(sourceRow.identity_confidence || 0) || 0,
      match_basis: Array.isArray(sourceRow.match_basis) ? sourceRow.match_basis : [],
      canonical_scope: 'synthetic',
      content_review_state:
        composed.selected_commerce_ref &&
        composed.canonical_product_ref &&
        (composed.selected_commerce_ref.merchant_id !== composed.canonical_product_ref.merchant_id ||
          composed.selected_commerce_ref.product_id !== composed.canonical_product_ref.product_id)
          ? 'pending'
          : 'not_needed',
      group_members: exactListings.map((item) => ({
        ...buildGroupMember(item),
        is_primary: sameListingRef(item, composed.canonical_product_ref),
      })),
      line_members: lineListings.map((item) => buildGroupMember(item)),
    });
  };

  if (cacheKey) {
    const inflight = liveSyntheticPdpInflight.get(cacheKey);
    if (inflight) return cloneJsonSafe(await inflight);
    // Bound BEFORE storing. The stored promise is what every concurrent caller
    // awaits, so an unbounded one here poisons this cacheKey permanently: the
    // finally below never runs, the entry is never evicted, and each later
    // caller is handed the same promise that will never settle.
    const promise = withLiveSyntheticPdpBudget(
      loadLiveSyntheticPdp().catch((err) => {
        if (looksLikeRelationMissing(err)) return null;
        logger.warn(
          {
            err: err?.message || String(err),
            merchant_id: merchantId,
            product_id: productId,
          },
          'PDP identity graph live read failed',
        );
        return null;
      }),
      cacheKey,
    );
    return leadLiveSyntheticPdpJoin(cacheKey, promise);
  }

  try {
    return await loadLiveSyntheticPdp();
  } catch (err) {
    if (looksLikeRelationMissing(err)) return null;
    logger.warn(
      {
        err: err?.message || String(err),
        merchant_id: merchantId,
        product_id: productId,
      },
      'PDP identity graph live read failed',
    );
    return null;
  }
}

async function resolveLivePdpIdentityGroupForPdp({
  productGroupId,
  queryFn = query,
} = {}) {
  const groupId = asString(productGroupId);
  if (!groupId || !PDP_IDENTITY_GRAPH_ENABLED || !process.env.DATABASE_URL || typeof queryFn !== 'function') {
    return null;
  }

  try {
    const rowsRes = await queryFn(
      `
        SELECT *
        FROM pdp_identity_listing
        WHERE sellable_item_group_id = $1
          AND identity_status = 'approved'
          AND live_read_enabled = true
          AND review_required = false
          AND ${buildActiveExternalSeedIdentityPredicate('pdp_identity_listing')}
        ORDER BY
          CASE WHEN source_tier = 'brand' THEN 0 ELSE 1 END,
          identity_confidence DESC NULLS LAST,
          updated_at DESC NULLS LAST,
          created_at DESC NULLS LAST
        LIMIT 200
      `,
      [groupId],
    );
    const rows = normalizeIdentityRows(rowsRes?.rows);
    if (!rows.length) {
      const catalogGroup = await resolveCanonicalCatalogEntityGroup({
        productId: groupId,
        productGroupId: groupId,
        queryFn,
      }).catch((err) => {
        // A database that could not answer is not "no catalog group". Rethrow it so the caller can serve
        // a degraded ref WITHOUT memoizing it, instead of caching a members-less group for its TTL.
        if (isDbUnavailable(err)) throw err;
        return null;
      });
      if (catalogGroup?.canonical_product_ref && Array.isArray(catalogGroup.group_members)) {
        return {
          product_group_id: catalogGroup.product_group_id || groupId,
          sellable_item_group_id: catalogGroup.sellable_item_group_id || catalogGroup.product_group_id || groupId,
          canonical_product_ref: catalogGroup.canonical_product_ref,
          selected_commerce_ref: catalogGroup.canonical_product_ref,
          group_members: catalogGroup.group_members,
          content_key: catalogGroup.content_key || null,
          canonical_sig_id: catalogGroup.canonical_sig_id || catalogGroup.product_group_id || groupId,
          canonical_entity_id: catalogGroup.canonical_entity_id || catalogGroup.product_group_id || groupId,
          source: 'canonical_catalog',
        };
      }
      return null;
    }

    const commerceListing = pickDefaultCommerceListing(rows) || rows[0];
    const composed = composeSyntheticCanonicalProduct({
      requestedListing: commerceListing,
      exactListings: rows,
      lineListings: rows,
    });
    const canonicalProductRef =
      composed?.canonical_product_ref ||
      buildListingProductRef(rows.find((row) => asString(row.source_tier).toLowerCase() === 'brand')) ||
      buildListingProductRef(rows[0]);
    const selectedCommerceRef =
      composed?.selected_commerce_ref ||
      buildListingProductRef(commerceListing) ||
      canonicalProductRef;
    if (!canonicalProductRef?.merchant_id || !canonicalProductRef?.product_id) return null;

    return {
      product_group_id: groupId,
      sellable_item_group_id: groupId,
      canonical_product_ref: canonicalProductRef,
      selected_commerce_ref: selectedCommerceRef || null,
      group_members: rows.map((row) => ({
        ...buildGroupMember(row),
        is_primary: sameListingRef(row, canonicalProductRef),
      })),
    };
  } catch (err) {
    if (looksLikeRelationMissing(err)) return null;
    throw err;
  }
}

async function listLivePdpIdentityRowsForRefs({
  sourceListingRefs = [],
  queryFn = query,
} = {}) {
  if (!process.env.DATABASE_URL || typeof queryFn !== 'function') {
    return [];
  }
  const refs = uniqueStrings(sourceListingRefs, 500);
  if (!refs.length) return [];

  // Gate identity rows on catalog_row_trust.serving_decision='public' (via
  // EXISTS on source_listing_ref). The trust gate composes identity_status /
  // live_read / active-external-seed plus quarantine, tombstone, IPS,
  // sync_status, and the c1.v0.3 first-party carve-out in one place — matching
  // the contract semantics for both serving (catalogServingIndex doc builds)
  // and dedup (discoveryFeed identity-graph candidate merging) callers.
  const sql = `
        SELECT
          pil.source_listing_ref,
          pil.merchant_id,
          pil.product_id,
          pil.source_kind,
          pil.source_tier,
          pil.live_read_enabled,
          pil.sellable_item_group_id,
          pil.product_line_id,
          pil.review_family_id,
          pil.identity_status,
          pil.identity_confidence,
          pil.match_basis${
            // The shade-line decision is read only for the card collapse (default off): off, this
            // hot-path read is exactly what it was before the rule.
            isShadeLineCardCollapseEnabled() ? `,
          pil.soft_identity->'shade_line' AS shade_line` : ''
          }
        FROM pdp_identity_listing pil
        WHERE pil.source_listing_ref = ANY($1::text[])
          AND EXISTS (
            SELECT 1
            FROM catalog_row_trust crt
            WHERE crt.subject_type = 'product'
              AND crt.source_listing_ref = pil.source_listing_ref
              AND crt.serving_decision = 'public'
          )
      `;

  try {
    const result = await queryFn(sql, [refs]);
    return normalizeIdentityRows(result?.rows);
  } catch (err) {
    if (looksLikeRelationMissing(err)) return [];
    logger.warn(
      {
        err: err?.message || String(err),
        refs_count: refs.length,
      },
      'PDP identity graph discovery listing read failed',
    );
    return [];
  }
}

// The ACCEPTED members of the given shade lines (each row's own decision approves its stored
// line), for a line card's shade counts. Stock and currency come from the CURRENT seed columns
// (external_product_seeds.price_amount / price_currency / availability, as
// hydrateIdentityRowsFromCurrentExternalSeeds reads them), never from the stored source_payload. The
// per-line cap is applied FIRST, on the identity index alone; the seed join and the public-trust
// check then run on at most `perLineLimit` rows per line (so a count is a lower bound for a line
// larger than the cap). Deterministic order. Callers pass only lines a card is an accepted member of.
async function listLiveShadeLineMembers({
  productLineIds = [],
  perLineLimit = 400,
  queryFn = query,
} = {}) {
  if (!process.env.DATABASE_URL || typeof queryFn !== 'function') return [];
  const ids = uniqueStrings(productLineIds, 200);
  if (!ids.length) return [];
  const sql = `
        WITH capped AS (
          SELECT *
          FROM (
            SELECT
              pil.source_listing_ref,
              pil.merchant_id,
              pil.product_id,
              pil.source_kind,
              pil.sellable_item_group_id,
              pil.product_line_id,
              pil.soft_identity->'shade_line' AS shade_line,
              row_number() OVER (
                PARTITION BY pil.product_line_id
                ORDER BY pil.source_listing_ref
              ) AS line_rank
            FROM pdp_identity_listing pil
            WHERE pil.product_line_id = ANY($1::text[])
              AND pil.identity_status = 'approved'
              AND pil.soft_identity->'shade_line'->>'status' = 'approved'
              AND pil.soft_identity->'shade_line'->>'product_line_id' = pil.product_line_id
          ) ranked
          WHERE ranked.line_rank <= $2
        )
        SELECT
          capped.source_listing_ref,
          capped.merchant_id,
          capped.product_id,
          capped.sellable_item_group_id,
          capped.product_line_id,
          capped.shade_line,
          seed.price_amount,
          seed.price_currency,
          seed.availability
        FROM capped
        LEFT JOIN LATERAL (
          SELECT e.price_amount, e.price_currency, e.availability
          FROM external_product_seeds e
          WHERE capped.source_kind = 'external_seed'
            AND e.external_product_id = capped.product_id
            AND e.status = 'active'
          ORDER BY e.updated_at DESC NULLS LAST, e.id DESC
          LIMIT 1
        ) seed ON true
        WHERE EXISTS (
          SELECT 1
          FROM catalog_row_trust crt
          WHERE crt.subject_type = 'product'
            AND crt.source_listing_ref = capped.source_listing_ref
            AND crt.serving_decision = 'public'
        )
        ORDER BY capped.product_line_id, capped.source_listing_ref
      `;
  try {
    const result = await queryFn(sql, [ids, Math.max(1, Math.min(2000, Number(perLineLimit) || 400))]);
    return (result?.rows || []).map((row) => {
      const amount = Number(row?.price_amount);
      const currency = asString(row?.price_currency).toUpperCase();
      return {
        source_listing_ref: asString(row?.source_listing_ref),
        merchant_id: asString(row?.merchant_id),
        product_id: asString(row?.product_id),
        sellable_item_group_id: asString(row?.sellable_item_group_id),
        product_line_id: asString(row?.product_line_id),
        shade_line: asPlainObject(row?.shade_line) || null,
        card_facts: {
          ...(Number.isFinite(amount) && amount > 0 && currency ? { price: amount, currency } : {}),
          ...(asString(row?.availability) ? { availability: asString(row.availability) } : {}),
        },
      };
    });
  } catch (err) {
    if (looksLikeRelationMissing(err)) return [];
    logger.warn(
      { err: err?.message || String(err), lines_count: ids.length },
      'PDP identity graph shade line member read failed',
    );
    return [];
  }
}

async function promotePdpIdentityLiveRead({
  brand = null,
  sourceListingRefs = [],
  limit = 500,
  dryRun = false,
  requireBrandSource = true,
  createdBy = 'admin',
  queryFn = query,
  withClientFn = withClient,
} = {}) {
  if (!process.env.DATABASE_URL || typeof queryFn !== 'function') {
    return {
      dry_run: dryRun === true,
      candidate_rows_scanned: 0,
      groups_considered: 0,
      groups_eligible: 0,
      rows_to_enable: 0,
      overrides_to_write: 0,
      updated_rows: 0,
      brand_filter: normalizeBrandToken(brand) || null,
      require_brand_source: requireBrandSource === true,
      sample_refs: [],
      reason: 'db_not_configured',
    };
  }

  const refs = uniqueStrings(sourceListingRefs, 500);
  const normalizedBrand = normalizeBrandToken(brand);
  const normalizedLimit = Math.max(1, Math.min(5000, Number(limit) || 500));

  try {
    const params = [];
    const where = [
      `identity_status = 'approved'`,
      `review_required = false`,
      `live_read_enabled = false`,
      buildActiveExternalSeedIdentityPredicate('pdp_identity_listing'),
    ];
    if (refs.length) {
      params.push(refs);
      where.push(`source_listing_ref = ANY($${params.length}::text[])`);
    } else if (normalizedBrand) {
      params.push(normalizedBrand);
      where.push(`brand_norm = $${params.length}`);
    }
    params.push(normalizedLimit);
    const candidatesRes = await queryFn(
      `
        SELECT *
        FROM pdp_identity_listing
        WHERE ${where.join(' AND ')}
        ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
        LIMIT $${params.length}
      `,
      params,
    );
    const candidateRows = normalizeIdentityRows(candidatesRes?.rows);
    const candidateGroupIds = uniqueStrings(
      candidateRows.map((row) => asString(row?.sellable_item_group_id)),
      normalizedLimit,
    );
    if (!candidateGroupIds.length) {
      return {
        dry_run: dryRun === true,
        candidate_rows_scanned: candidateRows.length,
        groups_considered: 0,
        groups_eligible: 0,
        rows_to_enable: 0,
        overrides_to_write: 0,
        updated_rows: 0,
        brand_filter: normalizedBrand || null,
        require_brand_source: requireBrandSource === true,
        sample_refs: [],
      };
    }

    const groupRowsRes = await queryFn(
      `
        SELECT *
        FROM pdp_identity_listing
        WHERE sellable_item_group_id = ANY($1::text[])
          AND ${buildActiveExternalSeedIdentityPredicate('pdp_identity_listing')}
        ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
      `,
      [candidateGroupIds],
    );
    const groupRows = normalizeIdentityRows(groupRowsRes?.rows);
    const groups = new Map();
    for (const row of groupRows) {
      const groupId = asString(row?.sellable_item_group_id);
      if (!groupId) continue;
      const current = groups.get(groupId) || [];
      current.push(row);
      groups.set(groupId, current);
    }

    const eligibleGroups = [];
    for (const [groupId, rows] of groups.entries()) {
      const safeRows = Array.isArray(rows) ? rows : [];
      if (!safeRows.length) continue;
      if (
        !safeRows.every(
          (row) =>
            asString(row?.identity_status) === 'approved' &&
            row?.review_required !== true,
        )
      ) {
        continue;
      }
      if (
        requireBrandSource === true &&
        !safeRows.some((row) => asString(row?.source_tier).toLowerCase() === 'brand')
      ) {
        continue;
      }
      const rowsToEnable = safeRows.filter((row) => row?.live_read_enabled !== true);
      if (!rowsToEnable.length) continue;
      eligibleGroups.push({
        sellable_item_group_id: groupId,
        brand_norm: asString(safeRows[0]?.brand_norm) || null,
        rows: safeRows,
        rows_to_enable: rowsToEnable,
      });
    }

    const rowsToEnable = eligibleGroups.flatMap((group) => group.rows_to_enable);
    const sourceRefsToEnable = uniqueStrings(
      rowsToEnable.map((row) => asString(row?.source_listing_ref)),
      5000,
    );
    const sampleRefs = sourceRefsToEnable.slice(0, 20);

    if (dryRun === true || !sourceRefsToEnable.length) {
      return {
        dry_run: true,
        candidate_rows_scanned: candidateRows.length,
        groups_considered: groups.size,
        groups_eligible: eligibleGroups.length,
        rows_to_enable: sourceRefsToEnable.length,
        overrides_to_write: sourceRefsToEnable.length,
        updated_rows: 0,
        brand_filter: normalizedBrand || null,
        require_brand_source: requireBrandSource === true,
        sample_refs: sampleRefs,
      };
    }

    const written = await withClientFn(async (client) => {
      await client.query('BEGIN');
      try {
        await setIdentityWriteTransactionTimeouts(client);
        for (const row of rowsToEnable) {
          const sourceRef = asString(row?.source_listing_ref);
          const payload = {
            source_listing_ref: sourceRef,
            reason: 'eligible_exact_item_group_batch',
            sellable_item_group_id: asString(row?.sellable_item_group_id) || null,
            product_line_id: asString(row?.product_line_id) || null,
            review_family_id: asString(row?.review_family_id) || null,
            brand_norm: asString(row?.brand_norm) || null,
          };
          const overrideId = stableHash('ovr', ['approve_live_read', sourceRef, payload.reason]);
          await client.query(
            `
              INSERT INTO pdp_identity_override (
                id,
                source_listing_ref,
                action_type,
                payload,
                created_by,
                active,
                updated_at
              ) VALUES ($1,$2,'approve_live_read',$3::jsonb,$4,true, now())
              ON CONFLICT (id) DO UPDATE SET
                payload = EXCLUDED.payload,
                created_by = EXCLUDED.created_by,
                active = EXCLUDED.active,
                updated_at = now()
            `,
            [
              sanitizeTextForPostgres(overrideId),
              sanitizeTextForPostgres(sourceRef),
              stringifyPostgresJsonb(payload),
              sanitizeTextForPostgres(asString(createdBy) || 'admin'),
            ],
          );
        }

        const updateRes = await client.query(
          `
            UPDATE pdp_identity_listing
            SET
              live_read_enabled = true,
              identity_status = 'approved',
              review_required = false,
              updated_at = now()
            WHERE source_listing_ref = ANY($1::text[])
          `,
          [sourceRefsToEnable],
        );
        await client.query('COMMIT');
        return {
          updated_rows: Number(updateRes?.rowCount || 0),
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });

    // C1 Phase 2: recompute trust for all promoted rows.
    // Fire-and-forget — trust failure must not break the promotion result.
    if (sourceRefsToEnable.length) {
      upsertCatalogRowTrustForSourceListingRefs(getPool(), sourceRefsToEnable).catch(() => {});
    }

    return {
      dry_run: false,
      candidate_rows_scanned: candidateRows.length,
      groups_considered: groups.size,
      groups_eligible: eligibleGroups.length,
      rows_to_enable: sourceRefsToEnable.length,
      overrides_to_write: sourceRefsToEnable.length,
      updated_rows: written.updated_rows,
      brand_filter: normalizedBrand || null,
      require_brand_source: requireBrandSource === true,
      sample_refs: sampleRefs,
    };
  } catch (err) {
    if (looksLikeRelationMissing(err)) {
      return {
        dry_run: dryRun === true,
        candidate_rows_scanned: 0,
        groups_considered: 0,
        groups_eligible: 0,
        rows_to_enable: 0,
        overrides_to_write: 0,
        updated_rows: 0,
        brand_filter: normalizedBrand || null,
        require_brand_source: requireBrandSource === true,
        sample_refs: [],
        reason: 'identity_tables_not_ready',
      };
    }
    throw err;
  }
}

async function summarizePdpIdentityCoverageByBrand({
  limit = 20,
  brand = null,
  minSourceRows = 1,
  beautyOnly = true,
  queryFn = query,
} = {}) {
  if (!process.env.DATABASE_URL || typeof queryFn !== 'function') {
    return [];
  }

  const normalizedLimit = Math.max(1, Math.min(500, Number(limit) || 20));
  const normalizedBrand = normalizeBrandToken(brand);
  const normalizedMinSourceRows = Math.max(0, Math.min(500000, Number(minSourceRows) || 0));
  const identityBrandExpr = buildNormalizedBrandSqlExpression('brand_norm');
  const externalBrandExpr = buildNormalizedBrandSqlExpression(`coalesce(
              seed_data #>> '{brand,name}',
              seed_data->>'brand',
              seed_data->>'brand_name',
              seed_data->>'vendor',
              seed_data->>'vendor_name',
              ''
            )`);
  const internalBrandExpr = buildNormalizedBrandSqlExpression(`coalesce(
              product_data #>> '{brand,name}',
              product_data->>'brand',
              product_data->>'brand_name',
              product_data->>'vendor',
              product_data->>'vendor_name',
              ''
            )`);
  const params = [EXTERNAL_SEED_MERCHANT_ID, PDP_IDENTITY_COVERAGE_DEFAULT_BEAUTY_VERTICALS];
  const where = [`coalesce(i.brand_norm, e.brand_norm, s.brand_norm) <> ''`];
  if (normalizedBrand) {
    params.push(normalizedBrand);
    where.push(`coalesce(i.brand_norm, e.brand_norm, s.brand_norm) = $${params.length}`);
  } else if (beautyOnly === true) {
    where.push(`coalesce(e.beauty_external_rows, 0) > 0`);
  }
  params.push(normalizedMinSourceRows);
  where.push(
    `(coalesce(s.internal_rows, 0) + coalesce(e.external_rows, 0)) >= $${params.length}`,
  );
  params.push(normalizedLimit);

  try {
    const result = await queryFn(
      `
        WITH identity_rows AS (
          SELECT
            ${identityBrandExpr} AS brand_norm,
            count(*)::int AS identity_rows,
            count(*) FILTER (WHERE live_read_enabled = true)::int AS live_rows,
            count(*) FILTER (WHERE identity_status = 'approved')::int AS approved_rows,
            count(*) FILTER (WHERE review_required = true)::int AS review_rows
          FROM pdp_identity_listing
          GROUP BY 1
        ),
        external_source_rows AS (
          SELECT
            ${externalBrandExpr} AS brand_norm,
            count(*)::int AS external_rows,
            count(*) FILTER (
              WHERE lower(trim(coalesce(
                seed_data #>> '{derived,recall,vertical}',
                seed_data->>'vertical',
                ''
              ))) = ANY($2::text[])
            )::int AS beauty_external_rows
          FROM external_product_seeds
          WHERE status = 'active'
          GROUP BY 1
        ),
        internal_source_rows AS (
          SELECT
            ${internalBrandExpr} AS brand_norm,
            count(*)::int AS internal_rows
          FROM products_cache
          WHERE merchant_id <> $1
            AND ${activeProductsCacheSourceWhere('products_cache')}
          GROUP BY 1
        )
        SELECT
          coalesce(i.brand_norm, e.brand_norm, s.brand_norm) AS brand_norm,
          coalesce(s.internal_rows, 0)::int AS internal_rows,
          coalesce(e.external_rows, 0)::int AS external_rows,
          coalesce(e.beauty_external_rows, 0)::int AS beauty_external_rows,
          (coalesce(s.internal_rows, 0) + coalesce(e.external_rows, 0))::int AS source_rows,
          coalesce(i.identity_rows, 0)::int AS identity_rows,
          coalesce(i.live_rows, 0)::int AS live_rows,
          coalesce(i.approved_rows, 0)::int AS approved_rows,
          coalesce(i.review_rows, 0)::int AS review_rows
        FROM identity_rows i
        FULL OUTER JOIN external_source_rows e
          ON e.brand_norm = i.brand_norm
        FULL OUTER JOIN internal_source_rows s
          ON s.brand_norm = coalesce(i.brand_norm, e.brand_norm)
        WHERE ${where.join(' AND ')}
        ORDER BY
          GREATEST((coalesce(s.internal_rows, 0) + coalesce(e.external_rows, 0)) - coalesce(i.identity_rows, 0), 0) DESC,
          (coalesce(s.internal_rows, 0) + coalesce(e.external_rows, 0)) DESC,
          coalesce(i.brand_norm, e.brand_norm, s.brand_norm) ASC
        LIMIT $${params.length}
      `,
      params,
    );
    return (result?.rows || []).map((row) => {
      const sourceRows = asFiniteNumber(row?.source_rows, 0);
      const identityRows = asFiniteNumber(row?.identity_rows, 0);
      const liveRows = asFiniteNumber(row?.live_rows, 0);
      const approvedRows = asFiniteNumber(row?.approved_rows, 0);
      const reviewRows = asFiniteNumber(row?.review_rows, 0);
      return {
        brand_norm: asString(row?.brand_norm) || null,
        internal_rows: asFiniteNumber(row?.internal_rows, 0),
        external_rows: asFiniteNumber(row?.external_rows, 0),
        beauty_external_rows: asFiniteNumber(row?.beauty_external_rows, 0),
        source_rows: sourceRows,
        identity_rows: identityRows,
        live_rows: liveRows,
        approved_rows: approvedRows,
        review_rows: reviewRows,
        missing_identity_rows: Math.max(sourceRows - identityRows, 0),
        pending_live_rows: Math.max(approvedRows - liveRows, 0),
        identity_coverage_ratio: sourceRows > 0 ? roundRatio(identityRows / sourceRows) : 0,
        live_coverage_ratio: approvedRows > 0 ? roundRatio(liveRows / approvedRows) : 0,
        review_ratio: identityRows > 0 ? roundRatio(reviewRows / identityRows) : 0,
      };
    });
  } catch (err) {
    if (looksLikeRelationMissing(err)) return [];
    throw err;
  }
}

async function runPdpIdentityCoverageLift({
  brand = null,
  topBrands = 5,
  sourceLimitPerBrand = 100,
  dryRun = true,
  promoteLiveRead = true,
  requireBrandSource = true,
  minSourceRows = 10,
  beautyOnly = true,
  maxReviewRatio = 0.65,
  createdBy = 'coverage_lift',
  queryFn = query,
  withClientFn = withClient,
  summarizeFn = summarizePdpIdentityCoverageByBrand,
  summaryFn = null,
  backfillFn = backfillPdpIdentityGraph,
  promoteFn = promotePdpIdentityLiveRead,
} = {}) {
  const normalizedBrand = normalizeBrandToken(brand);
  const normalizedTopBrands = Math.max(1, Math.min(50, Number(topBrands) || 5));
  const normalizedSourceLimit = Math.max(1, Math.min(5000, Number(sourceLimitPerBrand) || 100));
  const normalizedMinSourceRows = Math.max(0, Math.min(500000, Number(minSourceRows) || 0));
  const normalizedMaxReviewRatio = Math.max(0, Math.min(1, Number(maxReviewRatio) || 0));
  const promoteLimit = Math.max(normalizedSourceLimit * 4, 200);

  const effectiveSummarizeFn = typeof summaryFn === 'function' ? summaryFn : summarizeFn;
  const summaryBefore = await effectiveSummarizeFn({
    limit: normalizedBrand ? 1 : normalizedTopBrands,
    brand: normalizedBrand || null,
    minSourceRows: normalizedBrand ? 0 : normalizedMinSourceRows,
    beautyOnly: normalizedBrand ? false : beautyOnly === true,
    queryFn,
  });
  const targetBrands = normalizedBrand
    ? [normalizedBrand]
    : uniqueStrings(summaryBefore.map((row) => row?.brand_norm), normalizedTopBrands);

  const results = [];
  for (const brandNorm of targetBrands) {
    const coverageBefore =
      summaryBefore.find((row) => asString(row?.brand_norm) === brandNorm) ||
      (
        await effectiveSummarizeFn({
          limit: 1,
          brand: brandNorm,
          minSourceRows: 0,
          beautyOnly: false,
          queryFn,
        })
      )[0] ||
      null;
    const previewBackfill = await backfillFn({
      brand: brandNorm,
      limit: normalizedSourceLimit,
      dryRun: true,
      queryFn,
      withClientFn,
    });
    const reviewRatio =
      (asFiniteNumber(previewBackfill?.identity_rows_built, 0) || 0) > 0
        ? roundRatio(
            asFiniteNumber(previewBackfill?.review_queue_rows_built, 0) /
              asFiniteNumber(previewBackfill?.identity_rows_built, 1),
          )
        : 0;
    const skipReason =
      reviewRatio > normalizedMaxReviewRatio ? 'review_ratio_exceeds_threshold' : null;
    const shouldWrite = dryRun !== true && !skipReason;

    let backfillResult = previewBackfill;
    if (shouldWrite) {
      backfillResult = await backfillFn({
        brand: brandNorm,
        limit: normalizedSourceLimit,
        dryRun: false,
        queryFn,
        withClientFn,
      });
    } else if (dryRun !== true && skipReason) {
      backfillResult = {
        ...previewBackfill,
        dry_run: false,
        skipped_reason: skipReason,
        written_rows: 0,
        review_queue_rows: 0,
      };
    }

    let promoteResult = null;
    if (promoteLiveRead === true) {
      if (shouldWrite) {
        promoteResult = await promoteFn({
          brand: brandNorm,
          limit: promoteLimit,
          dryRun: false,
          requireBrandSource,
          createdBy,
          queryFn,
          withClientFn,
        });
      } else if (dryRun === true) {
        promoteResult = await promoteFn({
          brand: brandNorm,
          limit: promoteLimit,
          dryRun: true,
          requireBrandSource,
          createdBy,
          queryFn,
          withClientFn,
        });
      } else {
        promoteResult = {
          dry_run: false,
          candidate_rows_scanned: 0,
          groups_considered: 0,
          groups_eligible: 0,
          rows_to_enable: 0,
          overrides_to_write: 0,
          updated_rows: 0,
          brand_filter: brandNorm,
          require_brand_source: requireBrandSource === true,
          sample_refs: [],
          skipped_reason: skipReason,
        };
      }
    }

    const coverageAfter =
      (
        await effectiveSummarizeFn({
          limit: 1,
          brand: brandNorm,
          minSourceRows: 0,
          beautyOnly: false,
          queryFn,
        })
      )[0] || null;
    results.push({
      brand_norm: brandNorm,
      skip_reason: skipReason,
      write_applied: shouldWrite,
      review_ratio: reviewRatio,
      coverage_before: coverageBefore,
      preview_backfill: previewBackfill,
      backfill: backfillResult,
      promote: promoteResult,
      coverage_after: coverageAfter,
    });
  }

  return {
    dry_run: dryRun === true,
    requested: {
      brand: normalizedBrand || null,
      top_brands: normalizedBrand ? 1 : normalizedTopBrands,
      source_limit_per_brand: normalizedSourceLimit,
      min_source_rows: normalizedMinSourceRows,
      beauty_only: normalizedBrand ? false : beautyOnly === true,
      promote_live_read: promoteLiveRead === true,
      require_brand_source: requireBrandSource === true,
      max_review_ratio: normalizedMaxReviewRatio,
    },
    brands_selected: targetBrands,
    summary_before: summaryBefore,
    results,
    totals: {
      brands_processed: results.length,
      brands_written: results.filter((item) => item.write_applied === true).length,
      skipped_brands: results.filter((item) => item.skip_reason).length,
      identity_rows_built: results.reduce(
        (sum, item) => sum + asFiniteNumber(item?.preview_backfill?.identity_rows_built, 0),
        0,
      ),
      review_queue_rows_built: results.reduce(
        (sum, item) => sum + asFiniteNumber(item?.preview_backfill?.review_queue_rows_built, 0),
        0,
      ),
      promote_rows_targeted: results.reduce(
        (sum, item) => sum + asFiniteNumber(item?.promote?.rows_to_enable, 0),
        0,
      ),
      promote_rows_updated: results.reduce(
        (sum, item) => sum + asFiniteNumber(item?.promote?.updated_rows, 0),
        0,
      ),
    },
  };
}

async function fetchBackfillProducts({
  limit = 500,
  brandFilter = null,
  externalProductIds = [],
  onlyUncovered = false,
  queryFn = query,
} = {}) {
  const normalizedLimit = Math.max(1, Math.min(5000, Number(limit) || 500));
  const shadeLineRuleEnabled = isShadeLineRuleEnabled();
  const exactExternalProductIds = normalizeExternalProductIdList(externalProductIds);
  const sourceLimit = exactExternalProductIds.length
    ? Math.max(normalizedLimit, exactExternalProductIds.length)
    : normalizedLimit;
  const brandFilterTokens = buildBrandFilterTokens(brandFilter);
  const normalizedBrandFilter = brandFilterTokens.normalized;
  const normalizedBrandVariants = new Set(brandFilterTokens.normalizedVariants);
  const compactBrandVariants = brandFilterTokens.compactVariants;
  const internalRows = [];
  const externalRows = [];
  const titleBrandPatterns = brandFilterTokens.titlePatterns;

  // The internal (products_cache) lane is OUT OF SCOPE for catch-up mode, and
  // deliberately so rather than by oversight. An internal listing's key is
  // `product_data->>'product_id' || .id || platform_product_id`, resolved in
  // JS below — no SQL predicate reproduces it faithfully, and an APPROXIMATE
  // one re-opens exactly the hazard this mode exists to close (a row whose
  // listing is keyed on a JSON id would look uncovered and re-enter ON
  // CONFLICT). Skipping the lane keeps the guarantee absolute: in catch-up
  // mode this function touches nothing that already has a listing. Internal
  // rows are minted by dispatching without --only-uncovered.
  if (!exactExternalProductIds.length && !onlyUncovered) {
    const internalParams = [EXTERNAL_SEED_MERCHANT_ID];
    const internalWhere = ['merchant_id <> $1'];
    if (compactBrandVariants.length) {
      internalParams.push(compactBrandVariants);
      const brandParam = `$${internalParams.length}`;
      internalParams.push(titleBrandPatterns);
      const titleParam = `$${internalParams.length}`;
      internalWhere.push(`
        (
          regexp_replace(lower(trim(coalesce(
            product_data #>> '{brand,name}',
            product_data->>'brand',
            product_data->>'brand_name',
            product_data->>'vendor',
            product_data->>'vendor_name',
            ''
          ))), '[^[:alnum:]]+', '', 'g') = ANY(${brandParam}::text[])
          OR regexp_replace(lower(coalesce(product_data->>'title', product_data->>'name', '')), '[^[:alnum:]]+', '', 'g') LIKE ANY(${titleParam}::text[])
        )
      `);
    }
    internalParams.push(sourceLimit);
    const internalLimitParam = `$${internalParams.length}`;

    const internalRes = await queryFn(
      `
        SELECT merchant_id, platform_product_id, product_data, cached_at,
          (
            SELECT ms.domain
            FROM merchant_stores ms
            WHERE ms.merchant_id = products_cache.merchant_id
              AND lower(coalesce(ms.status, '')) = 'active'
              AND coalesce(nullif(trim(ms.domain), ''), '') <> ''
              AND lower(coalesce(ms.platform, '')) = lower(coalesce(
                nullif(trim(products_cache.platform), ''),
                nullif(trim(products_cache.product_data->>'platform'), ''),
                nullif(trim(products_cache.product_data #>> '{platform_metadata,platform}'), '')
              ))
            LIMIT 1
          ) AS storefront_domain
        FROM products_cache
        WHERE ${internalWhere.join(' AND ')}
          AND ${activeProductsCacheSourceWhere('products_cache')}
        ORDER BY cached_at DESC NULLS LAST
        LIMIT ${internalLimitParam}
      `,
      internalParams,
    );
    const seenInternal = new Set();
    for (const row of internalRes?.rows || []) {
      const product = asPlainObject(row?.product_data) || {};
      const merchantId = asString(row?.merchant_id || product.merchant_id || product.merchantId);
      const productId = asString(product.product_id || product.id || row?.platform_product_id);
      const sourceListingRef = buildSourceListingRef({ merchantId, productId });
      if (!sourceListingRef || seenInternal.has(sourceListingRef)) continue;
      const brand = normalizeBrandToken(firstNonEmptyString(product.brand?.name, product.brand, product.vendor));
      const compactBrand = normalizeCompactBrandToken(brand);
      if (
        normalizedBrandFilter &&
        !normalizedBrandVariants.has(brand) &&
        !compactBrandVariants.includes(compactBrand)
      ) {
        continue;
      }
      seenInternal.add(sourceListingRef);
      // D2C unlock: connected products' normalized payload leaves
      // online_store_url/canonical_url blank, so extractOfficialUrl finds nothing
      // and the listing maxes at ~0.68 (below the 0.85 deposit gate). Backfill the
      // official_url from the merchant's VERIFIED active storefront domain (matched
      // on platform in the query above), product-specific so it doesn't collide in
      // sellableItemKey. Safe by construction: chooseSourceTier only grants
      // brand-tier (0.6) when the domain matches the vendor, so a true D2C brand
      // earns official_url + brand-tier (~0.90) while a multi-brand retailer
      // (domain != vendor) stays merchant-tier (~0.80) and is NOT inflated.
      const storefrontDomain = asString(row?.storefront_domain)
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '')
        .trim();
      if (storefrontDomain && productId && !extractOfficialUrl(product)) {
        product.online_store_url = `https://${storefrontDomain}/products/${productId}`;
      }
      internalRows.push({
        merchant_id: merchantId,
        product_id: productId,
        source_kind: 'internal',
        product,
        source_meta: {
          cached_at: row?.cached_at || null,
        },
      });
    }
  }

  const externalParams = [EXTERNAL_SEED_MERCHANT_ID];
  const externalWhere = [`e.status = 'active'`];
  if (onlyUncovered) {
    // CATCH-UP MODE — select ONLY seeds that have no identity listing yet, so
    // the run cannot reach the ON CONFLICT branch below and therefore cannot
    // rewrite live_read_enabled / review_summary / source_payload on a row
    // some other job or operator wrote. liveReadEnabled computes to FALSE
    // whenever PDP_IDENTITY_GRAPH_AUTO_ENABLE_LIVE is unset (it is unset in
    // prod), so a blanket re-run would demote the entire live public surface
    // to shadow. This predicate is what makes an unattended apply safe.
    //
    // 🚨 CORRELATE ON product_id ALONE, NEVER ALSO ON merchant_id. Since #1770
    // an external-seed listing is keyed to the per-brand observed seller
    // (`merch_obs_…`, from catalog_merchant_id below), not the legacy shared
    // `external_seed` bucket. A `pil.merchant_id = $1` conjunct therefore
    // cannot see the very rows THIS job mints: run 1 would mint them under
    // merch_obs_, run 2 would re-select them as "uncovered" and re-enter ON
    // CONFLICT — weekly, unattended, forever. Same trap #1772 fixed in
    // buildActiveExternalSeedIdentityPredicate; `source_kind` carries the
    // lane, so merchant_id buys nothing here.
    externalWhere.push(`NOT EXISTS (
      SELECT 1 FROM pdp_identity_listing pil
      WHERE pil.source_kind = 'external_seed'
        AND pil.product_id = e.external_product_id
    )`);
  }
  if (exactExternalProductIds.length) {
    externalParams.push(exactExternalProductIds);
    externalWhere.push(`e.external_product_id = ANY($${externalParams.length}::text[])`);
  }
  if (compactBrandVariants.length) {
    externalParams.push(compactBrandVariants);
    const brandParam = `$${externalParams.length}`;
    externalParams.push(titleBrandPatterns);
    const titleParam = `$${externalParams.length}`;
    externalWhere.push(`
      (
        regexp_replace(lower(trim(coalesce(
          e.seed_data #>> '{brand,name}',
          e.seed_data->>'brand',
          e.seed_data->>'brand_name',
          e.seed_data->>'vendor',
          e.seed_data->>'vendor_name',
          ''
        ))), '[^[:alnum:]]+', '', 'g') = ANY(${brandParam}::text[])
        OR regexp_replace(lower(coalesce(e.title, e.seed_data->>'title', e.seed_data->>'name', '')), '[^[:alnum:]]+', '', 'g') LIKE ANY(${titleParam}::text[])
        OR regexp_replace(lower(coalesce(e.domain, '')), '[^[:alnum:]]+', '', 'g') LIKE ANY(${titleParam}::text[])
      )
    `);
  }
  externalParams.push(sourceLimit);
  const externalLimitParam = `$${externalParams.length}`;

  const externalRes = await queryFn(
    `
      SELECT
        e.id,
        e.external_product_id,
        e.market,
        e.tool,
        e.destination_url,
        e.canonical_url,
        e.domain,
        e.title,
        e.image_url,
        e.price_amount,
        e.price_currency,
        e.availability,
        e.seed_data,
        e.created_at,
        e.updated_at,
        e.attached_product_key,
        cp.content_key AS catalog_content_key,
        cp.product_key AS catalog_product_key,
        cp.merchant_id AS catalog_merchant_id,
        cp.pivota_signature_id AS catalog_pivota_signature_id,
        cp.sync_status AS catalog_sync_status,
        cp.pdp_lifecycle_stage AS catalog_pdp_lifecycle_stage,${shadeLineRuleEnabled ? `
        cp.category_path AS catalog_category_path,
        cp.product_type AS catalog_product_type,` : ''}
        ips.serving_eligible AS index_serving_eligible,
        ips.pipeline_stage AS index_pipeline_stage,
        ips.blocker_code AS index_blocker_code,
        ips.blocker_detail AS index_blocker_detail,
        ips.content_quality_score AS index_content_quality_score
      FROM external_product_seeds e
      LEFT JOIN catalog_products cp
        ON cp.product_key = e.attached_product_key
       AND cp.platform = $1
      LEFT JOIN index_pipeline_state ips
        ON ips.content_key = cp.content_key
      WHERE ${externalWhere.join(' AND ')}
      ORDER BY e.updated_at DESC NULLS LAST, e.created_at DESC NULLS LAST
      LIMIT ${externalLimitParam}
    `,
    externalParams,
  );
  const seenExternal = new Set();
  for (const row of externalRes?.rows || []) {
    const product = buildExternalSeedProduct(row);
    // ADR-009 D2: key the identity listing on the product's real seller-of-record
    // (the per-brand observed `merch_obs_` merchant the mirror wrote to
    // catalog_products), not the legacy shared `external_seed` bucket. Without
    // this, pdp_identity_listing stays keyed 'external_seed' while catalog_products
    // is keyed 'merch_obs_…', so the catalog_row_trust join
    // (pil.merchant_id = cp.merchant_id) never matches → observed-seller external
    // seeds get no identity_confidence and stay un-trusted + un-served. Legacy
    // seeds whose catalog row is still the 'external_seed' bucket (or unmirrored
    // seeds with no catalog row) fall back to EXTERNAL_SEED_MERCHANT_ID unchanged.
    const merchantId = asString(row?.catalog_merchant_id) || EXTERNAL_SEED_MERCHANT_ID;
    const productId = asString(product?.product_id || row?.external_product_id || row?.id);
    const sourceListingRef = buildSourceListingRef({ merchantId, productId });
    if (!product || !sourceListingRef || seenExternal.has(sourceListingRef)) continue;
    const brand = normalizeBrandToken(firstNonEmptyString(product.brand?.name, product.brand, product.vendor));
    const compactBrand = normalizeCompactBrandToken(brand);
    const compactDomain = normalizeCompactBrandToken(row?.domain);
    const domainMatchesBrand = compactBrandVariants.some((variant) => compactDomain.includes(variant));
    if (
      normalizedBrandFilter &&
      !normalizedBrandVariants.has(brand) &&
      !compactBrandVariants.includes(compactBrand) &&
      !domainMatchesBrand
    ) {
      continue;
    }
    seenExternal.add(sourceListingRef);
    externalRows.push({
      merchant_id: merchantId,
      product_id: productId,
      source_kind: 'external_seed',
      product,
      serving_eligible: row?.index_serving_eligible === true,
      index_pipeline_state: {
        serving_eligible: row?.index_serving_eligible === true,
        pipeline_stage: row?.index_pipeline_stage || null,
        blocker_code: row?.index_blocker_code || null,
        blocker_detail: row?.index_blocker_detail || null,
        content_quality_score: row?.index_content_quality_score ?? null,
        content_key: row?.catalog_content_key || null,
      },
      source_meta: {
        external_seed_id: row?.id || null,
        market: row?.market || null,
        tool: row?.tool || null,
        updated_at: row?.updated_at || null,
        serving_eligible: row?.index_serving_eligible === true,
        index_pipeline_state: {
          serving_eligible: row?.index_serving_eligible === true,
          pipeline_stage: row?.index_pipeline_stage || null,
          blocker_code: row?.index_blocker_code || null,
          blocker_detail: row?.index_blocker_detail || null,
          content_quality_score: row?.index_content_quality_score ?? null,
          content_key: row?.catalog_content_key || null,
        },
        attached_product_key: row?.attached_product_key || null,
        catalog_product_key: row?.catalog_product_key || null,
        catalog_content_key: row?.catalog_content_key || null,
        catalog_pivota_signature_id: row?.catalog_pivota_signature_id || null,
        catalog_sync_status: row?.catalog_sync_status || null,
        catalog_pdp_lifecycle_stage: row?.catalog_pdp_lifecycle_stage || null,
        // Shade-line rule only (flag on): the seed payload's product_type is the placeholder
        // 'external' and it carries no category, so the rule reads the catalog's own. Kept OUT
        // of the payload so no other rule's input changes.
        ...(shadeLineRuleEnabled
          ? {
              catalog_category_path: row?.catalog_category_path || null,
              catalog_product_type: row?.catalog_product_type || null,
            }
          : {}),
      },
    });
  }

  return [...internalRows, ...externalRows];
}

async function loadIdentityOverrides({ queryFn = query } = {}) {
  try {
    const result = await queryFn(
      `
        SELECT *
        FROM pdp_identity_override
        WHERE active = true
        ORDER BY created_at DESC NULLS LAST
      `,
      [],
    );
    return result?.rows || [];
  } catch (err) {
    if (looksLikeRelationMissing(err)) return [];
    throw err;
  }
}

function applyIdentityOverrides(listing, overrides = []) {
  const sourceRef = asString(listing?.source_listing_ref);
  const next = { ...listing };
  for (const row of overrides) {
    const payload = asPlainObject(row?.payload) || {};
    const actionType = asString(row?.action_type);
    const appliesToSource =
      sourceRef &&
      (sourceRef === asString(row?.source_listing_ref) ||
        sourceRef === asString(payload.source_listing_ref));
    if (!appliesToSource) continue;
    if (actionType === 'force_exact_group' && asString(payload.target_sellable_item_group_id)) {
      next.sellable_item_group_id = asString(payload.target_sellable_item_group_id);
    }
    if (actionType === 'force_product_line' && asString(payload.target_product_line_id)) {
      next.product_line_id = asString(payload.target_product_line_id);
      next.review_family_id =
        asString(payload.target_review_family_id) || asString(payload.target_product_line_id);
    }
    if (actionType === 'force_review_family' && asString(payload.target_review_family_id)) {
      next.review_family_id = asString(payload.target_review_family_id);
    }
    if (actionType === 'approve_live_read') {
      next.identity_status = 'approved';
      next.live_read_enabled = true;
      next.review_required = false;
      next.review_reason_codes = [];
    }
    if (actionType === 'approve_first_party_canonical') {
      // First-party brand authority (CREATE): the merchant owns this brand, so
      // their own-store listing IS the canonical. Mark approved + brand tier.
      // (Confidence is set authoritatively by the Python trust policy; this keeps
      // the listing label consistent. A full re-resolution would also recompute
      // confidence from brand-tier signals — see the from-signals follow-up.)
      next.identity_status = 'approved';
      next.live_read_enabled = true;
      next.review_required = false;
      next.review_reason_codes = [];
      next.source_tier = 'brand';
    }
    if (actionType === 'deny_live_read') {
      next.live_read_enabled = false;
    }
    if (actionType === 'force_review_required') {
      next.identity_status = 'review_required';
      next.review_required = true;
      next.live_read_enabled = false;
      next.review_reason_codes = uniqueStrings([
        ...asArray(next.review_reason_codes),
        ...asArray(payload.reason_codes),
      ]);
    }
    if (actionType === 'prefer_source_tier' && asString(payload.source_tier)) {
      next.source_tier = asString(payload.source_tier);
    }
  }
  return next;
}

function buildReviewQueueEntries(listings) {
  const entries = [];
  for (const listing of listings || []) {
    if (listing?.identity_status !== 'review_required') continue;
    const sourceRef = asString(listing?.source_listing_ref);
    if (!sourceRef) continue;
    entries.push({
      id: stableHash('rq', [sourceRef, listing.review_reason_codes || []]),
      source_listing_ref: sourceRef,
      candidate_listing_ref: null,
      queue_type: 'exact_item_identity_review',
      status: 'pending',
      reason_codes: asArray(listing.review_reason_codes),
      evidence: {
        strong_identity: listing.strong_identity || {},
        soft_identity: listing.soft_identity || {},
        variant_axes: listing.variant_axes || {},
        match_basis: listing.match_basis || [],
      },
      proposed_sellable_item_group_id: asString(listing?.sellable_item_group_id) || null,
      proposed_product_line_id: asString(listing?.product_line_id) || null,
    });
    if (entries.length >= PDP_IDENTITY_GRAPH_REVIEW_QUEUE_LIMIT) break;
  }
  return entries;
}

async function writeIdentityRows({ listings, reviewQueueEntries, dryRun = false, withClientFn = withClient } = {}) {
  const safeListings = Array.isArray(listings) ? listings : [];
  const safeQueue = Array.isArray(reviewQueueEntries) ? reviewQueueEntries : [];
  if (dryRun || safeListings.length === 0) {
    return {
      written_rows: 0,
      review_queue_rows: 0,
    };
  }

  return withClientFn(async (client) => {
    await client.query('BEGIN');
    let stage = 'setup';
    let row = 0;
    try {
      await setIdentityWriteTransactionTimeouts(client);
      stage = 'listing';
      for (const listing of safeListings) {
        row += 1;
        await client.query(
          `
            INSERT INTO pdp_identity_listing (
              source_listing_ref,
              merchant_id,
              product_id,
              source_kind,
              source_tier,
              live_read_enabled,
              sellable_item_group_id,
              product_line_id,
              review_family_id,
              identity_status,
              identity_confidence,
              matched_by_rule,
              match_basis,
              strong_identity,
              soft_identity,
              variant_axes,
              source_payload,
              review_summary,
              official_url,
              official_domain,
              brand_norm,
              title_norm,
              title_core_norm,
              review_required,
              review_reason_codes,
              updated_at
            ) VALUES (
              $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,
              $17::jsonb,$18::jsonb,$19,$20,$21,$22,$23,$24,$25::jsonb, now()
            )
            ON CONFLICT (source_listing_ref) DO UPDATE SET
              merchant_id = EXCLUDED.merchant_id,
              product_id = EXCLUDED.product_id,
              source_kind = EXCLUDED.source_kind,
              source_tier = EXCLUDED.source_tier,
              -- PRESERVED, not overwritten. Enabling/disabling live read is an
              -- OPERATOR decision made elsewhere (the gated live-read runbook,
              -- and the 2026-07 currency remediation that deliberately disabled
              -- it on defective rows). EXCLUDED.live_read_enabled is a
              -- recomputed default -- false whenever
              -- PDP_IDENTITY_GRAPH_AUTO_ENABLE_LIVE is unset, as it is in prod
              -- -- so taking it here would silently revert those decisions and
              -- demote the live public surface. Same failure class as the
              -- relationship-graph upsert that reverted 203 human labels.
              -- CONSEQUENCE, stated so it is not rediscovered as a mystery:
              -- applyIdentityOverrides' approve_first_party_canonical action
              -- sets live_read_enabled=true in the built listing and — unlike
              -- approve_live_read / deny_live_read / force_review_required —
              -- has no synchronous UPDATE of its own, so this upsert was its
              -- only route to the column for an EXISTING row. No creator for
              -- that action exists in the repo today; if one is added it needs
              -- its own write path.
              live_read_enabled = pdp_identity_listing.live_read_enabled,
              sellable_item_group_id = CASE
                WHEN EXCLUDED.matched_by_rule = 'reviewed_multi_offer_merge'
                  THEN EXCLUDED.sellable_item_group_id
                WHEN NULLIF(pdp_identity_listing.sellable_item_group_id, '') IS NOT NULL
                  THEN pdp_identity_listing.sellable_item_group_id
                ELSE EXCLUDED.sellable_item_group_id
              END,
              product_line_id = CASE
                WHEN EXCLUDED.matched_by_rule = 'reviewed_multi_offer_merge'
                  THEN EXCLUDED.product_line_id
                WHEN NULLIF(pdp_identity_listing.product_line_id, '') IS NOT NULL
                  THEN pdp_identity_listing.product_line_id
                ELSE EXCLUDED.product_line_id
              END,
              review_family_id = CASE
                WHEN EXCLUDED.matched_by_rule = 'reviewed_multi_offer_merge'
                  THEN EXCLUDED.review_family_id
                WHEN NULLIF(pdp_identity_listing.review_family_id, '') IS NOT NULL
                  THEN pdp_identity_listing.review_family_id
                ELSE EXCLUDED.review_family_id
              END,
              identity_status = EXCLUDED.identity_status,
              identity_confidence = EXCLUDED.identity_confidence,
              matched_by_rule = EXCLUDED.matched_by_rule,
              match_basis = EXCLUDED.match_basis,
              strong_identity = EXCLUDED.strong_identity,
              soft_identity = EXCLUDED.soft_identity,
              variant_axes = EXCLUDED.variant_axes,
              source_payload = EXCLUDED.source_payload,
              review_summary = EXCLUDED.review_summary,
              official_url = EXCLUDED.official_url,
              official_domain = EXCLUDED.official_domain,
              brand_norm = EXCLUDED.brand_norm,
              title_norm = EXCLUDED.title_norm,
              title_core_norm = EXCLUDED.title_core_norm,
              review_required = EXCLUDED.review_required,
              review_reason_codes = EXCLUDED.review_reason_codes,
              updated_at = now()
          `,
          [
            sanitizeTextForPostgres(listing.source_listing_ref),
            sanitizeTextForPostgres(listing.merchant_id),
            sanitizeTextForPostgres(listing.product_id),
            sanitizeTextForPostgres(listing.source_kind),
            sanitizeTextForPostgres(listing.source_tier),
            listing.live_read_enabled === true,
            sanitizeTextForPostgres(listing.sellable_item_group_id),
            sanitizeTextForPostgres(listing.product_line_id),
            sanitizeTextForPostgres(listing.review_family_id),
            sanitizeTextForPostgres(listing.identity_status),
            listing.identity_confidence,
            sanitizeTextForPostgres(listing.matched_by_rule),
            stringifyPostgresJsonb(asArray(listing.match_basis)),
            stringifyPostgresJsonb(asPlainObject(listing.strong_identity) || {}),
            stringifyPostgresJsonb(asPlainObject(listing.soft_identity) || {}),
            stringifyPostgresJsonb(asPlainObject(listing.variant_axes) || {}),
            stringifyPostgresJsonb(asPlainObject(listing.source_payload) || {}),
            stringifyPostgresJsonb(asPlainObject(listing.review_summary) || {}),
            sanitizeTextForPostgres(listing.official_url),
            sanitizeTextForPostgres(listing.official_domain),
            sanitizeTextForPostgres(listing.brand_norm),
            sanitizeTextForPostgres(listing.title_norm),
            sanitizeTextForPostgres(listing.title_core_norm),
            listing.review_required === true,
            stringifyPostgresJsonb(asArray(listing.review_reason_codes)),
          ],
        );
      }

      stage = 'review_queue';
      row = 0;
      for (const entry of safeQueue) {
        row += 1;
        await client.query(
          `
            INSERT INTO pdp_identity_review_queue (
              id,
              source_listing_ref,
              candidate_listing_ref,
              queue_type,
              status,
              reason_codes,
              evidence,
              proposed_sellable_item_group_id,
              proposed_product_line_id,
              updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9, now())
            ON CONFLICT (id) DO UPDATE SET
              status = EXCLUDED.status,
              reason_codes = EXCLUDED.reason_codes,
              evidence = EXCLUDED.evidence,
              proposed_sellable_item_group_id = EXCLUDED.proposed_sellable_item_group_id,
              proposed_product_line_id = EXCLUDED.proposed_product_line_id,
              updated_at = now()
          `,
          [
            sanitizeTextForPostgres(entry.id),
            sanitizeTextForPostgres(entry.source_listing_ref),
            sanitizeTextForPostgres(entry.candidate_listing_ref),
            sanitizeTextForPostgres(entry.queue_type),
            sanitizeTextForPostgres(entry.status),
            stringifyPostgresJsonb(asArray(entry.reason_codes)),
            stringifyPostgresJsonb(asPlainObject(entry.evidence) || {}),
            sanitizeTextForPostgres(entry.proposed_sellable_item_group_id),
            sanitizeTextForPostgres(entry.proposed_product_line_id),
          ],
        );
      }

      stage = 'commit';
      await client.query('COMMIT');
      return {
        written_rows: safeListings.length,
        review_queue_rows: safeQueue.length,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      if (['listing', 'review_queue'].includes(stage) && ['22P02', '22P05', 'PDP_IDENTITY_JSON_KEY_COLLISION'].includes(err?.code)) {
        // The CLI prints the message. Never include the customer payload or pg detail.
        const failure = new Error(`Identity write rejected (${err.code}, ${stage} row ${row}); batch rolled back`);
        failure.code = err.code;
        throw failure;
      }
      throw err;
    }
  });
}

async function backfillPdpIdentityGraph({
  limit = 500,
  brand = null,
  externalProductIds = [],
  onlyUncovered = false,
  dryRun = false,
  queryFn = query,
  withClientFn = withClient,
} = {}) {
  const sourceRows = await fetchBackfillProducts({
    limit,
    brandFilter: brand,
    externalProductIds,
    onlyUncovered,
    queryFn,
  });
  const overrides = await loadIdentityOverrides({ queryFn }).catch((err) => {
    if (looksLikeRelationMissing(err)) return [];
    throw err;
  });
  const builtListings = sourceRows
    .map((row) =>
      buildIdentityListingFromProduct({
        merchantId: row.merchant_id,
        productId: row.product_id,
        product: row.product,
        sourceKind: row.source_kind,
        sourceMeta: row.source_meta,
      }),
    )
    .filter(Boolean);
  const clusteredListings = clusterIdentityListings(applyReviewedMultiOfferMergeCandidates(builtListings));
  // SHADE_LINE_RULE_V2_ENABLED off (the default): no shade-line pass, no extra read, and the
  // written rows are byte-identical to the code before the rule.
  const shadeLines = isShadeLineRuleEnabled()
    ? await groupShadeLinesForBatch(clusteredListings, { queryFn })
    : null;
  const listings = (shadeLines ? shadeLines.listings : clusteredListings).map((listing) =>
    applyIdentityOverrides(listing, overrides),
  );

  const reviewQueueEntries = buildReviewQueueEntries(listings);
  const writeResult = await writeIdentityRows({
    listings,
    reviewQueueEntries,
    dryRun,
    withClientFn,
  });

  return {
    dry_run: dryRun === true,
    source_rows_scanned: sourceRows.length,
    identity_rows_built: listings.length,
    review_queue_rows_built: reviewQueueEntries.length,
    ...(shadeLines ? { shade_lines: shadeLines.stats } : {}),
    ...writeResult,
  };
}

// How many listings OUTSIDE this batch already hold each proposed shade-line id, so a line minted
// by an earlier batch still admits a single new shade (the minimum line size counts them). A read;
// on any failure the batch is decided on its own members alone.
async function countExistingShadeLineMembers({ productLineIds = [], excludeRefs = [], queryFn = query } = {}) {
  const ids = uniqueStrings(productLineIds, 5000);
  if (!ids.length || typeof queryFn !== 'function') return new Map();
  try {
    const result = await queryFn(
      `
        SELECT product_line_id, count(*)::int AS member_count
        FROM pdp_identity_listing
        WHERE product_line_id = ANY($1::text[])
          AND NOT (source_listing_ref = ANY($2::text[]))
          AND identity_status = 'approved'
        GROUP BY product_line_id
      `,
      [ids, uniqueRefs(excludeRefs)],
    );
    const counts = new Map();
    for (const row of result?.rows || []) {
      const id = asString(row?.product_line_id);
      if (id) counts.set(id, Number(row?.member_count) || 0);
    }
    return counts;
  } catch (err) {
    if (!looksLikeRelationMissing(err)) {
      logger.warn({ err: err?.message || String(err) }, 'shade line existing-member count failed; batch decides alone');
    }
    return new Map();
  }
}

function uniqueRefs(values) {
  return Array.from(new Set((values || []).map((value) => asString(value)).filter(Boolean)));
}

// The batch's listings that already exist, with their stored (sticky) line: a stored member is
// never moved, re-axed or re-familied by the shade-line rule. FAILS CLOSED: on a read failure
// this throws and the caller skips the whole shade-line pass for the batch. Treating "unknown"
// as "not stored" would mark existing rows approved and give them a shade axis, and the upsert
// writes variant_axes from the rebuilt row (EXCLUDED.variant_axes).
async function loadStoredProductLines({ sourceListingRefs = [], queryFn = query } = {}) {
  const refs = uniqueRefs(sourceListingRefs);
  if (!refs.length || typeof queryFn !== 'function') return new Map();
  try {
    const result = await queryFn(
      `
        SELECT source_listing_ref, product_line_id, review_family_id
        FROM pdp_identity_listing
        WHERE source_listing_ref = ANY($1::text[])
          AND NULLIF(product_line_id, '') IS NOT NULL
      `,
      [refs],
    );
    const stored = new Map();
    for (const row of result?.rows || []) {
      const ref = asString(row?.source_listing_ref);
      if (!ref) continue;
      stored.set(ref, {
        product_line_id: asString(row?.product_line_id),
        review_family_id: asString(row?.review_family_id),
      });
    }
    return stored;
  } catch (err) {
    // No identity table yet means no stored rows at all; anything else is unknown.
    if (looksLikeRelationMissing(err)) return new Map();
    throw err;
  }
}

// Every store (merchant@domain) holding each given line OUTSIDE the batch, so a v2 shade adopts a
// v1 line only when that line is one store's. On failure: null (unknown), which allows no adoption.
async function loadLineStores({ productLineIds = [], excludeRefs = [], queryFn = query } = {}) {
  const ids = uniqueStrings(productLineIds, 5000);
  if (!ids.length) return new Map();
  if (typeof queryFn !== 'function') return null;
  try {
    const result = await queryFn(
      `
        SELECT DISTINCT product_line_id, merchant_id, official_domain
        FROM pdp_identity_listing
        WHERE product_line_id = ANY($1::text[])
          AND NOT (source_listing_ref = ANY($2::text[]))
      `,
      [ids, uniqueRefs(excludeRefs)],
    );
    const stores = new Map();
    for (const row of result?.rows || []) {
      const id = asString(row?.product_line_id);
      if (!id) continue;
      const list = stores.get(id) || [];
      list.push(buildShadeLineStoreKey(row?.merchant_id, row?.official_domain));
      stores.set(id, list);
    }
    return stores;
  } catch (err) {
    if (looksLikeRelationMissing(err)) return new Map();
    logger.warn({ err: err?.message || String(err) }, 'shade line line-store read failed; no v1 adoption this batch');
    return null;
  }
}

async function groupShadeLinesForBatch(listings, { queryFn = query } = {}) {
  const refs = uniqueRefs((listings || []).map((listing) => listing?.source_listing_ref));
  let storedLines;
  try {
    storedLines = await loadStoredProductLines({ sourceListingRefs: refs, queryFn });
  } catch (err) {
    // Fail closed: without the stored lines the pass cannot tell new rows from existing ones, so
    // it writes NO decision for this batch; the listings go out exactly as built (flag-off shape).
    logger.warn({ err: err?.message || String(err) }, 'shade line stored-line read failed; shade-line pass skipped for this batch');
    return { listings, stats: { skipped: 'stored_lines_unavailable' } };
  }
  const lineStores = await loadLineStores({
    productLineIds: collectAdoptableV1LineIds(listings, { storedLines }),
    excludeRefs: refs,
    queryFn,
  });
  const first = applyShadeLineGrouping(listings, { storedLines, lineStores });
  const tooSmallIds = uniqueStrings(
    first.listings
      .map((listing) => asPlainObject(asPlainObject(listing?.soft_identity)?.shade_line))
      .filter((decision) => decision?.status === 'refused' && decision?.reason === SHADE_LINE_REFUSALS.LINE_TOO_SMALL)
      .map((decision) => decision.proposed_product_line_id),
    5000,
  );
  if (!tooSmallIds.length) return first;
  const existingMemberCounts = await countExistingShadeLineMembers({
    productLineIds: tooSmallIds,
    excludeRefs: refs,
    queryFn,
  });
  if (![...existingMemberCounts.values()].some((count) => count > 0)) return first;
  return applyShadeLineGrouping(listings, { existingMemberCounts, storedLines, lineStores });
}

async function listPdpIdentityShadowRows({
  limit = 100,
  status = null,
  brand = null,
  queryFn = query,
} = {}) {
  try {
    const params = [];
    const where = [];
    if (status) {
      params.push(asString(status));
      where.push(`identity_status = $${params.length}`);
    }
    if (brand) {
      params.push(normalizeBrandToken(brand));
      where.push(`brand_norm = $${params.length}`);
    }
    params.push(Math.max(1, Math.min(500, Number(limit) || 100)));
    const sql = `
      SELECT *
      FROM pdp_identity_listing
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
      LIMIT $${params.length}
    `;
    const result = await queryFn(sql, params);
    return normalizeIdentityRows(result?.rows);
  } catch (err) {
    if (looksLikeRelationMissing(err)) return [];
    throw err;
  }
}

async function listPdpIdentityReviewQueue({
  limit = 100,
  status = null,
  queryFn = query,
} = {}) {
  try {
    const params = [];
    const where = [];
    if (status) {
      params.push(asString(status));
      where.push(`status = $${params.length}`);
    }
    params.push(Math.max(1, Math.min(500, Number(limit) || 100)));
    const sql = `
      SELECT *
      FROM pdp_identity_review_queue
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
      LIMIT $${params.length}
    `;
    const result = await queryFn(sql, params);
    return result?.rows || [];
  } catch (err) {
    if (looksLikeRelationMissing(err)) return [];
    throw err;
  }
}

async function listPdpIdentityOverrides({
  limit = 100,
  queryFn = query,
} = {}) {
  try {
    const result = await queryFn(
      `
        SELECT *
        FROM pdp_identity_override
        ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
        LIMIT $1
      `,
      [Math.max(1, Math.min(500, Number(limit) || 100))],
    );
    return result?.rows || [];
  } catch (err) {
    if (looksLikeRelationMissing(err)) return [];
    throw err;
  }
}

async function applyPdpIdentityOverride({
  actionType,
  sourceListingRef,
  payload = {},
  createdBy = 'admin',
  active = true,
  queryFn = query,
} = {}) {
  const action = asString(actionType);
  const sourceRef = asString(sourceListingRef || payload?.source_listing_ref);
  if (!action || !sourceRef) {
    throw new Error('MISSING_OVERRIDE_INPUT');
  }
  const overridePayload = {
    ...payload,
    source_listing_ref: sourceRef,
  };
  try {
    const overrideId =
      asString(payload?.id) || stableHash('ovr', [action, sourceRef, overridePayload]);
    const result = await queryFn(
      `
        INSERT INTO pdp_identity_override (
          id,
          source_listing_ref,
          action_type,
          payload,
          created_by,
          active,
          updated_at
        ) VALUES ($1,$2,$3,$4::jsonb,$5,$6, now())
        ON CONFLICT (id) DO UPDATE SET
          payload = EXCLUDED.payload,
          created_by = EXCLUDED.created_by,
          active = EXCLUDED.active,
          updated_at = now()
        RETURNING *
      `,
      [
        sanitizeTextForPostgres(overrideId),
        sanitizeTextForPostgres(sourceRef),
        sanitizeTextForPostgres(action),
        stringifyPostgresJsonb(overridePayload),
        sanitizeTextForPostgres(asString(createdBy) || 'admin'),
        active !== false,
      ],
    );

    if (action === 'approve_live_read' || action === 'deny_live_read' || action === 'force_review_required') {
      const liveReadEnabled = action === 'approve_live_read';
      const identityStatus =
        action === 'force_review_required'
          ? 'review_required'
          : 'approved';
      await queryFn(
        `
          UPDATE pdp_identity_listing
          SET
            live_read_enabled = $2,
            identity_status = $3,
            review_required = $4,
            updated_at = now()
          WHERE source_listing_ref = $1
        `,
        [sourceRef, liveReadEnabled, identityStatus, action === 'force_review_required'],
      );
    }

    const overrideRow = result?.rows?.[0] || null;

    // C1 Phase 2: recompute trust for catalog rows linked to this identity
    // listing. Fire-and-forget — trust failure must never break override ops.
    if (sourceRef) {
      upsertCatalogRowTrustForSourceListingRefs(getPool(), [sourceRef]).catch(() => {});
    }

    return overrideRow;
  } catch (err) {
    if (looksLikeRelationMissing(err)) {
      const missing = new Error('PDP_IDENTITY_TABLES_NOT_READY');
      missing.code = 'PDP_IDENTITY_TABLES_NOT_READY';
      throw missing;
    }
    throw err;
  }
}

module.exports = {
  // Tests only: the request-path cache and in-flight join the synthetic gates cover.
  __liveSyntheticPdpForTests: {
    read: readLiveSyntheticPdpCache,
    write: writeLiveSyntheticPdpCache,
    lead: leadLiveSyntheticPdpJoin,
    inflight: (key) => liveSyntheticPdpInflight.get(key),
  },
  buildSourceListingRef,
  buildIdentityListingFromProduct,
  composeSyntheticCanonicalProduct,
  maybeBuildLiveSyntheticPdp,
  resolveLivePdpIdentityGroupForPdp,
  searchPdpIdentityGroupsForQuery,
  listLivePdpIdentityRowsForRefs,
  listLiveShadeLineMembers,
  promotePdpIdentityLiveRead,
  summarizePdpIdentityCoverageByBrand,
  runPdpIdentityCoverageLift,
  backfillPdpIdentityGraph,
  listPdpIdentityShadowRows,
  listPdpIdentityReviewQueue,
  listPdpIdentityOverrides,
  applyPdpIdentityOverride,
  buildActiveExternalSeedIdentityPredicate,
  buildLegacyExternalSeedLumpPredicate,
  _internals: {
    buildActiveExternalSeedIdentityPredicate,
    buildLegacyExternalSeedLumpPredicate,
    extractVariantAxes,
    extractStrongIdentity,
    extractSoftIdentity,
    normalizeTitleCore,
    buildBrandFilterTokens,
    extractMultiPageShadeFamilyCandidate,
    buildReviewScopeMetadata,
    aggregateReviewSummary,
    applyIdentityOverrides,
    applyReviewedMultiOfferMergeCandidates,
    readReviewedMultiOfferMergeCandidate,
    buildIdentitySearchOffer,
    buildIdentitySearchProduct,
    scoreListingCompleteness,
    hydrateIdentityRowsFromCurrentExternalSeeds,
    pickDefaultCommerceListing,
    clusterIdentityListings,
    countExistingShadeLineMembers,
    groupShadeLinesForBatch,
    loadLineStores,
    loadStoredProductLines,
    fetchBackfillProducts,
    sanitizeJsonForPostgres,
    stringifyPostgresJsonb,
    liveSyntheticPdpInflight,
    withLiveSyntheticPdpBudget,
  },
};
