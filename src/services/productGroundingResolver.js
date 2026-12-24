const fs = require('fs');
const path = require('path');
const axios = require('axios');
const db = require('../db');

const { withClient } = db;

// RESET failed: the session may still carry this lookup's short timeout, so the connection must be
// destroyed on release, not returned to the pool (src/db withClient honours the mark).
function destroyOnRelease(client) {
  if (typeof db.markClientForDestroy === 'function') db.markClientForDestroy(client);
}
const {
  EXTERNAL_SEED_RECALL_SQL_FIELDS,
  resolveExternalSeedRecallDoc,
} = require('./externalSeedRecall');
const { activeProductsCacheSourceWhere } = require('./activeCatalogSourceSql');
const { isExternalSeedLaneProduct } = require('./externalSeedLane');

// Retained as the STAMP value for synthesized seed-resolver products (see
// buildExternalSeedResolverProduct) — not as a read discriminator. Reads go
// through isExternalSeedLaneProduct so they survive the ADR-009 phase-3 re-key.
const EXTERNAL_SEED_MERCHANT_ID = 'external_seed';
const PRODUCT_GROUNDING_BASE_URL_ENVS = ['PIVOTA_BACKEND_BASE_URL', 'PIVOTA_API_BASE'];
const PRODUCT_GROUNDING_API_KEY_ENVS = [
  'PIVOTA_BACKEND_AGENT_API_KEY',
  'PIVOTA_API_KEY',
  'SHOP_GATEWAY_AGENT_API_KEY',
  'PIVOTA_AGENT_API_KEY',
  'AGENT_API_KEY',
];
const EXTERNAL_SEED_BRAND_FASTPATH_SQL =
  "lower(COALESCE(seed_data->>'brand', seed_data->'snapshot'->>'brand', seed_data->>'merchant_display_name', seed_data->'snapshot'->>'merchant_display_name', seed_data->>'vendor', seed_data->'snapshot'->>'vendor', ''))";
// lower() wraps the COALESCE, not the regexp_replace: the other order runs '[^a-z0-9]' against
// the raw mixed-case brand and deletes every capital ('Fenty Beauty' -> 'entyeauty'), so this arm
// matched only brands stored in lower case. It is ORed with the exact-brand arm above, so
// correcting it can only add matches.
const EXTERNAL_SEED_BRAND_NORM_SQL =
  "regexp_replace(lower(COALESCE(seed_data->>'brand', seed_data->'snapshot'->>'brand', split_part(domain, '.', 1), '')), '[^a-z0-9]+', '', 'g')";
const LATIN_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'have',
  'i',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'please',
  'should',
  'the',
  'this',
  'to',
  'want',
  'with',
  'would',
  'you',
  'your',
  // High-frequency commerce wrappers that are not useful for product identity.
  'any',
  'available',
  'buy',
  'find',
  'in-stock',
  'instock',
  'need',
  'product',
  'products',
  'percent',
  'plus',
  'sell',
  'selling',
  'stock',
]);
const CJK_GENERIC_QUERY_TOKENS_RE =
  /(?:有没有|有无|有沒|有没|有什么|有什麼|有啥|是否有|请问|能不能|可以|想买|想要|哪里买|怎么买|有吗|吗|呢|呀|吧|嘛|相关|推薦|推荐|有货|库存|的?(?:产品|商品))/g;
const HAS_HAN_RE = /[\u4E00-\u9FFF]/;
const CJK_QUERY_PREFIX_RE = /^(?:有没有|有无|有沒|有没|有什么|有什麼|有啥|是否有|请问|能不能|可以|想买|想要|哪里买|怎么买)/;
const CJK_QUERY_SUFFIX_RE = /(?:吗|呢|呀|吧|嘛)$/;
const BUILTIN_STABLE_PRODUCT_REFS = [];

function loadStableProductRegistry() {
  const overridePath = String(process.env.AURORA_PRODUCT_GROUNDING_STABLE_ALIAS_PATH || '').trim();
  const defaultPath = path.join(__dirname, 'data', 'productGroundingStableAliases.json');
  const targetPath = overridePath || defaultPath;
  try {
    if (!fs.existsSync(targetPath)) return BUILTIN_STABLE_PRODUCT_REFS;
    const raw = fs.readFileSync(targetPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch (_) {
    // Fall through to empty registry. Production aliases must be configured explicitly.
  }
  return BUILTIN_STABLE_PRODUCT_REFS;
}

const KNOWN_STABLE_PRODUCT_REFS = loadStableProductRegistry();

function compactNoSpaces(s) {
  return String(s || '').replace(/\s+/g, '');
}

function normalizeBrandFastpathText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[™®!.,]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeBrandIndexKey(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

function stripCommonCjkQueryAffixes(compact) {
  const s = String(compact || '');
  if (!s) return '';
  return s.replace(CJK_QUERY_PREFIX_RE, '').replace(CJK_QUERY_SUFFIX_RE, '');
}

function stripGenericCjkQueryTokens(value) {
  const s = String(value || '');
  if (!s) return '';
  return s.replace(CJK_GENERIC_QUERY_TOKENS_RE, '').trim();
}

function sleep(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function clampInt(value, { min, max, fallback }) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const v = Math.trunc(n);
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function firstNonEmptyString(...values) {
  for (const raw of values) {
    const s = String(raw || '').trim();
    if (s) return s;
  }
  return '';
}

function readFirstConfiguredEnv(names = []) {
  for (const name of Array.isArray(names) ? names : []) {
    const raw = process.env?.[String(name || '').trim()];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value || value === 'undefined' || value === 'null') continue;
    return value;
  }
  return '';
}

function isUuidLike(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.trim());
}

function buildKnownStableAliasEntries() {
  const out = [];
  for (const item of KNOWN_STABLE_PRODUCT_REFS) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    const title = String(item.title || '').trim();
    const productRef =
      item.product_ref && typeof item.product_ref === 'object'
        ? {
            product_id: String(item.product_ref.product_id || '').trim(),
            merchant_id: String(item.product_ref.merchant_id || '').trim(),
          }
        : null;
    if (!id || !productRef?.product_id || !productRef?.merchant_id) continue;
    const brand = firstNonEmptyString(item.brand);
    const name = firstNonEmptyString(item.name, title);
    const displayName = firstNonEmptyString(item.display_name, title, [brand, name].filter(Boolean).join(' ').trim());
    const anchorProduct = {
      product_id: productRef.product_id,
      merchant_id: productRef.merchant_id,
      canonical_product_ref: productRef,
      ...(brand ? { brand } : {}),
      ...(name ? { name } : {}),
      ...(displayName ? { display_name: displayName } : {}),
      ...(firstNonEmptyString(item.url) ? { url: firstNonEmptyString(item.url) } : {}),
      ...(firstNonEmptyString(item.canonical_url) ? { canonical_url: firstNonEmptyString(item.canonical_url) } : {}),
      ...(firstNonEmptyString(item.destination_url) ? { destination_url: firstNonEmptyString(item.destination_url) } : {}),
      ...(firstNonEmptyString(item.source_url) ? { source_url: firstNonEmptyString(item.source_url) } : {}),
      ...(firstNonEmptyString(item.source_page_type) ? { source_page_type: firstNonEmptyString(item.source_page_type) } : {}),
      ...(firstNonEmptyString(item.image_url) ? { image_url: firstNonEmptyString(item.image_url) } : {}),
      ...(Array.isArray(item.image_urls) && item.image_urls.length ? { image_urls: item.image_urls } : {}),
      ...(item.price != null ? { price: item.price } : {}),
      ...(firstNonEmptyString(item.currency) ? { currency: firstNonEmptyString(item.currency) } : {}),
      ...(firstNonEmptyString(item.content_quality) ? { content_quality: firstNonEmptyString(item.content_quality) } : {}),
      ...(firstNonEmptyString(item.category) ? { category: firstNonEmptyString(item.category) } : {}),
      ...(typeof item.raw_ingredient_text_clean === 'string' && item.raw_ingredient_text_clean.trim()
        ? { raw_ingredient_text_clean: item.raw_ingredient_text_clean.trim() }
        : {}),
      ...(Array.isArray(item.inci_list) && item.inci_list.length ? { inci_list: item.inci_list } : {}),
      ...(Array.isArray(item.active_ingredients) && item.active_ingredients.length ? { active_ingredients: item.active_ingredients } : {}),
      ...(Array.isArray(item.key_ingredients) && item.key_ingredients.length ? { key_ingredients: item.key_ingredients } : {}),
    };
    const aliases = Array.isArray(item.aliases) ? item.aliases : [];
    for (const alias of aliases) {
      const normalized = normalizeTextForResolver(alias);
      if (!normalized) continue;
      const tokens = tokenizeNormalizedResolverQuery(normalized);
      if (!tokens.length) continue;
      out.push({
        id,
        alias: String(alias || '').trim(),
        title: title || String(alias || '').trim(),
        product_ref: productRef,
        anchor_product: anchorProduct,
        normalized,
        compact: compactNoSpaces(normalized),
        token_set: new Set(tokens),
        token_count: tokens.length,
      });
    }
  }
  return out;
}

const KNOWN_STABLE_ALIAS_ENTRIES = buildKnownStableAliasEntries();

function resolveKnownStableProductRef({ query, normalizedQuery, queryTokens }) {
  const normalized = String(normalizedQuery || '').trim();
  if (!normalized || !Array.isArray(queryTokens) || queryTokens.length === 0) return null;

  const compactQuery = compactNoSpaces(normalized);
  const compactQueryStripped = stripGenericCjkQueryTokens(stripCommonCjkQueryAffixes(compactQuery));
  let best = null;

  for (const entry of KNOWN_STABLE_ALIAS_ENTRIES) {
    let score = 0;
    let reason = '';

    if (normalized === entry.normalized || compactQuery === entry.compact) {
      score = 1;
      reason = 'alias_exact';
    } else if (normalized.includes(entry.normalized) || entry.normalized.includes(normalized)) {
      const a = normalized.length;
      const b = entry.normalized.length;
      const ratio = Math.min(a, b) / Math.max(a, b);
      if (ratio >= 0.72) {
        score = 0.97;
        reason = 'alias_contains';
      }
    }

    if (!score && compactQueryStripped) {
      if (compactQueryStripped === entry.compact) {
        score = 0.985;
        reason = 'alias_compact_stripped_exact';
      } else if (
        compactQueryStripped.includes(entry.compact) ||
        entry.compact.includes(compactQueryStripped)
      ) {
        const a = compactQueryStripped.length;
        const b = entry.compact.length;
        const ratio = Math.min(a, b) / Math.max(a, b);
        if (ratio >= 0.66) {
          score = 0.95;
          reason = 'alias_compact_stripped_contains';
        }
      }
    }

    if (!score) {
      const overlap = computeTokenOverlapScoreFromTokenSet(queryTokens, entry.token_set);
      if (overlap >= 0.88) {
        score = Number(Math.min(overlap, 0.95).toFixed(4));
        reason = 'alias_token_overlap';
      }
    }

    if (!score) continue;

    if (reason === 'alias_token_overlap') {
      let common = 0;
      for (const t of queryTokens) {
        if (entry.token_set.has(t)) common += 1;
      }
      if (common < Math.min(3, entry.token_count)) continue;
    }

    if (!best || score > best.score) {
      best = { ...entry, score, reason };
    }
  }

  if (!best) return null;
  return {
    id: best.id,
    title: best.title,
    matched_alias: best.alias,
    product_ref: {
      product_id: best.product_ref.product_id,
      merchant_id: best.product_ref.merchant_id,
    },
    ...(best.anchor_product && typeof best.anchor_product === 'object'
      ? { anchor_product: { ...best.anchor_product } }
      : {}),
    score: best.score,
    reason: best.reason,
  };
}

function extractResolverHints(hints) {
  if (!hints || typeof hints !== 'object' || Array.isArray(hints)) {
    return {
      product_ref: null,
      aliases: [],
      brand: null,
    };
  }

  const hintObj = hints;
  const hintRefRaw =
    (hintObj.product_ref && typeof hintObj.product_ref === 'object' ? hintObj.product_ref : null) ||
    (hintObj.productRef && typeof hintObj.productRef === 'object' ? hintObj.productRef : null) ||
    (hintObj.target && typeof hintObj.target === 'object' ? hintObj.target : null);

  const hintProductId = firstNonEmptyString(
    hintRefRaw?.product_id,
    hintRefRaw?.productId,
    hintObj.product_id,
    hintObj.productId,
    hintObj.id,
  );
  const hintMerchantId = firstNonEmptyString(
    hintRefRaw?.merchant_id,
    hintRefRaw?.merchantId,
    hintObj.merchant_id,
    hintObj.merchantId,
    hintObj.merchant && typeof hintObj.merchant === 'object' ? hintObj.merchant.merchant_id : null,
  );
  const productRef = hintProductId
    ? {
        product_id: hintProductId,
        ...(hintMerchantId ? { merchant_id: hintMerchantId } : {}),
      }
    : null;

  const brand = firstNonEmptyString(hintObj.brand, hintObj.vendor) || null;
  const name = firstNonEmptyString(
    hintObj.name,
    hintObj.title,
    hintObj.display_name,
    hintObj.displayName,
    hintObj.product_name,
    hintObj.productName,
  );
  const explicitQuery = firstNonEmptyString(hintObj.query);

  const aliases = [];
  const seen = new Set();
  const pushAlias = (value) => {
    const s = String(value || '').trim();
    if (!s) return;
    const key = s.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push(s);
  };

  pushAlias(name);
  if (brand && name) pushAlias(`${brand} ${name}`);
  pushAlias(explicitQuery);

  if (Array.isArray(hintObj.aliases)) {
    for (const alias of hintObj.aliases) {
      pushAlias(alias);
      if (aliases.length >= 12) break;
    }
  }
  const searchAliases = []
    .concat(Array.isArray(hintObj.search_aliases) ? hintObj.search_aliases : [])
    .concat(Array.isArray(hintObj.searchAliases) ? hintObj.searchAliases : [])
    .concat(Array.isArray(hintObj.target?.search_aliases) ? hintObj.target.search_aliases : [])
    .concat(Array.isArray(hintObj.target?.searchAliases) ? hintObj.target.searchAliases : []);
  for (const alias of searchAliases) {
    pushAlias(alias);
    if (aliases.length >= 12) break;
  }

  return {
    product_ref: productRef,
    aliases: aliases.slice(0, 12),
    brand,
  };
}

function normalizeTextForResolver(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';

  // Normalizations:
  // - NFKC collapses full-width variants (e.g. Chinese punctuation, full-width digits).
  // - Map common symbols to lexical tokens so "+" and "%" can match across variants.
  // - Keep unicode letters/numbers (including CJK), drop other punctuation.
  const normalized = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[＋+]/g, ' plus ')
    .replace(/[%％]/g, ' percent ')
    .replace(/&/g, ' and ')
    .replace(/([a-z0-9])([\u4E00-\u9FFF])/g, '$1 $2')
    .replace(/([\u4E00-\u9FFF])([a-z0-9])/g, '$1 $2')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\bspf\s+(\d{1,3})\b/g, 'spf$1')
    .replace(/\s+/g, ' ')
    .trim();

  return normalized;
}

function tokenizeNormalizedResolverQuery(normalized) {
  const s = String(normalized || '').trim();
  if (!s) return [];
  const parts = s.split(/\s+/g).filter(Boolean);
  if (!parts.length) return [];

  const out = [];
  const seen = new Set();
  for (const tok of parts) {
    let t = String(tok || '').trim();
    if (!t) continue;

    if (HAS_HAN_RE.test(t)) {
      t = stripGenericCjkQueryTokens(t);
      if (!t) continue;
    }

    const isNumeric = /^[0-9]+$/.test(t);
    const isLatin = /^[a-z0-9]+$/.test(t);
    if (isLatin && !isNumeric) {
      if (LATIN_STOPWORDS.has(t)) continue;
      if (t.length < 2) continue;
    }

    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 12) break;
  }

  return out;
}

function isStrongStandaloneResolverToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return false;

  const normalized = normalizeTextForResolver(raw);
  if (!normalized) return false;
  const queryTokens = tokenizeNormalizedResolverQuery(normalized);
  if (queryTokens.length !== 1) return false;

  const [queryToken] = queryTokens;
  if (!queryToken) return false;
  if (LATIN_STOPWORDS.has(queryToken)) return false;
  if (/^(plus|percent|and)$/i.test(queryToken)) return false;
  if (/^(spf\d+|pa\+{0,4}|sunscreen|serum|essence|toner|lotion|moisturizer|moisturiser|cleanser|cream|foundation|cushion|lipstick|makeup|beauty|skincare|cosmetics?)$/i.test(queryToken)) {
    return false;
  }

  if (resolveKnownStableProductRef({ query: raw, normalizedQuery: normalized, queryTokens })) {
    return true;
  }

  if (HAS_HAN_RE.test(queryToken)) {
    const stripped = stripGenericCjkQueryTokens(stripCommonCjkQueryAffixes(queryToken));
    if (!stripped || stripped.length < 2) return false;
    if (/^(护肤|護膚|化妆|化妝|防晒|防曬|精华|精華|乳液|面霜|洁面|潔面|香水|刷子|工具|スキンケア|化粧|日焼け止め|美容液)$/.test(stripped)) {
      return false;
    }
    return stripped.length >= 3;
  }

  if (/^[a-z0-9-]{12,}$/i.test(queryToken) && /[a-z]/i.test(queryToken) && /\d/.test(queryToken)) {
    return true;
  }

  return false;
}

function isExternalProduct(product) {
  // Seed-lane membership: merchant_id OR platform OR source_system OR id
  // prefix. The merchant_id leg still matches the ~8,974 rows that have not
  // been re-keyed yet; the platform/source_system legs are what make the 1,365
  // rows ADR-009 phase 3 already moved to `merch_obs_…` answer identically.
  // Before this, a re-keyed row fell through to the `ext_` prefix leg or was
  // read as internal — which is how a seed product ended up bypassing
  // allow_external_seed=false at the caller below.
  //
  // DISCLOSED WIDENING: the shared adapter also reads the nested `merchant.id`
  // shape, which this function did not (RecommendationEngine's getMerchantId
  // always did). So `{merchant:{id:'external_seed'}}` now reads external here
  // where it read internal before. Correct direction — the old answer let a
  // seed product slip past allow_external_seed=false — and it removes a silent
  // disagreement between the two isExternalProduct implementations.
  if (isExternalSeedLaneProduct(product)) return true;
  // Legacy non-seed-lane legs, unchanged: these describe rows the external-seed
  // writer did not produce, so they are ORed alongside rather than folded into
  // the shared predicate.
  const platform = String(product?.platform || '').trim().toLowerCase();
  if (platform === 'external') return true;
  const source = String(product?.source || product?.source_type || '').trim().toLowerCase();
  return source === 'external_seed' || source === 'external';
}

function getCandidateTitle(product) {
  return (
    product?.title ||
    product?.name ||
    product?.display_name ||
    product?.displayName ||
    product?.product_title ||
    product?.productTitle ||
    ''
  );
}

function getCandidateBrand(product) {
  return (
    (product?.brand && typeof product.brand === 'object' ? product.brand.name : null) ||
    product?.brand ||
    product?.vendor ||
    product?.vendor_name ||
    product?.manufacturer ||
    ''
  );
}

function extractProductRef(product) {
  const productId = String(product?.product_id || product?.productId || product?.id || '').trim();
  const merchantId = String(product?.merchant_id || product?.merchantId || '').trim();
  if (!productId) return null;
  return {
    product_id: productId,
    ...(merchantId ? { merchant_id: merchantId } : {}),
  };
}

function computeTokenOverlapScore(queryTokens, candidateText) {
  if (!Array.isArray(queryTokens) || queryTokens.length === 0) return 0;
  const blob = normalizeTextForResolver(candidateText);
  if (!blob) return 0;

  const tokens = tokenizeNormalizedResolverQuery(blob);
  if (tokens.length === 0) return 0;
  return computeTokenOverlapScoreFromTokenSet(queryTokens, new Set(tokens));
}

function computeTokenOverlapScoreFromTokenSet(queryTokens, tokenSet) {
  if (!Array.isArray(queryTokens) || queryTokens.length === 0) return 0;
  if (!tokenSet || typeof tokenSet.size !== 'number' || tokenSet.size <= 0) return 0;

  let common = 0;
  for (const t of queryTokens) {
    if (tokenSet.has(t)) common += 1;
  }

  const recall = common / queryTokens.length;
  const precision = common / tokenSet.size;
  const denom = recall + precision;
  const f1 = denom > 0 ? (2 * recall * precision) / denom : 0;

  // F1 is stable for "name-heavy" queries; also preserve recall as a fallback.
  return Math.max(f1, recall * 0.9);
}

function computeCandidateTextScore({ normalizedQuery, queryTokens, product }) {
  if (!normalizedQuery) return { score: 0, reason: 'empty_query' };

  const title = getCandidateTitle(product);
  const normTitle = normalizeTextForResolver(title);
  if (normTitle && normTitle === normalizedQuery) return { score: 1, reason: 'exact_title' };
  if (normTitle && normTitle.includes(normalizedQuery)) return { score: 0.95, reason: 'title_contains_query' };

  const brand = getCandidateBrand(product);
  const combined = `${brand} ${title}`.trim();
  const normCombined = normalizeTextForResolver(combined);
  if (normCombined && normCombined.includes(normalizedQuery)) return { score: 0.9, reason: 'brand_title_contains_query' };

  // CJK queries often come without whitespace tokenization (e.g. "有没有薇诺娜修护乳").
  // If we have Han characters, fall back to compact containment (strip common question affixes).
  if (normCombined && (HAS_HAN_RE.test(normalizedQuery) || HAS_HAN_RE.test(normCombined))) {
    const compactQuery = stripCommonCjkQueryAffixes(compactNoSpaces(normalizedQuery));
    if (compactQuery && compactQuery.length >= 2) {
      const compactCandidate = compactNoSpaces(normCombined);
      if (compactCandidate && compactCandidate.includes(compactQuery)) {
        return { score: 0.9, reason: 'cjk_compact_contains_query' };
      }
    }
  }

  const tokens = tokenizeNormalizedResolverQuery(normCombined);
  const score = computeTokenOverlapScoreFromTokenSet(queryTokens, new Set(tokens));
  return { score, reason: 'token_overlap' };
}

function computeInventoryBoost(product) {
  const inStock =
    typeof product?.in_stock === 'boolean'
      ? product.in_stock
      : typeof product?.inStock === 'boolean'
        ? product.inStock
        : null;
  if (inStock === true) return 0.05;

  const invRaw =
    product?.inventory_quantity ??
    product?.inventoryQuantity ??
    (product?.inventory && product.inventory.quantity) ??
    null;
  if (invRaw == null) return 0;
  const inv = Number(invRaw);
  if (Number.isFinite(inv) && inv > 0) return 0.05;
  return 0;
}

function computeOrderablePenalty(product) {
  const raw = product?.orderable ?? product?.is_orderable ?? product?.isOrderable ?? null;
  if (raw == null) return 0;
  const v = typeof raw === 'boolean' ? raw : String(raw).trim().toLowerCase() === 'true';
  return v ? 0 : -0.25;
}

function scoreAndRankCandidates({ query, lang, products, options }) {
  const opt = options && typeof options === 'object' ? options : {};
  const normalizedQuery =
    typeof opt.normalized_query === 'string' && opt.normalized_query.trim()
      ? String(opt.normalized_query).trim()
      : normalizeTextForResolver(query);
  const queryTokens =
    Array.isArray(opt.query_tokens) && opt.query_tokens.length
      ? opt.query_tokens
      : tokenizeNormalizedResolverQuery(normalizedQuery);

  const preferMerchantsRaw = Array.isArray(opt.prefer_merchants) ? opt.prefer_merchants : [];
  const preferMerchantsSet = new Set(preferMerchantsRaw.map((m) => String(m || '').trim()).filter(Boolean));
  const allowExternalSeed = options?.allow_external_seed === true;

  const scored = [];
  for (const p of products || []) {
    if (!p || typeof p !== 'object') continue;
    if (!allowExternalSeed && isExternalProduct(p)) continue;
    const ref = extractProductRef(p);
    if (!ref) continue;

    const base = computeCandidateTextScore({ normalizedQuery, queryTokens, product: p });
    const isPreferredMerchant = Boolean(ref.merchant_id && preferMerchantsSet.has(ref.merchant_id));
    const merchantBoost = isPreferredMerchant ? 0.18 : 0;
    const invBoost = computeInventoryBoost(p);
    const orderablePenalty = computeOrderablePenalty(p);

    const rankScore = base.score + merchantBoost + invBoost + orderablePenalty;
    let final = rankScore;
    if (final < 0) final = 0;
    if (final > 1) final = 1;

    scored.push({
      product_ref: ref,
      title: String(getCandidateTitle(p) || '').trim() || null,
      brand: String(getCandidateBrand(p) || '').trim() || null,
      merchant_name: String(p?.merchant_name || p?.merchantName || p?.store_name || p?.storeName || '').trim() || null,
      score: Number(final.toFixed(4)),
      _rank_score: Number(rankScore.toFixed(6)),
      _preferred_merchant: isPreferredMerchant,
      score_reason: base.reason,
      _raw: p,
    });
  }

  scored.sort((a, b) => {
    const ds = (b._rank_score || 0) - (a._rank_score || 0);
    if (ds) return ds;
    const dp = (b._preferred_merchant ? 1 : 0) - (a._preferred_merchant ? 1 : 0);
    if (dp) return dp;
    return (b.score || 0) - (a.score || 0);
  });
  return {
    normalized_query: normalizedQuery,
    query_tokens: queryTokens,
    scored,
  };
}

function resolveFromRankedCandidates({ ranked, options }) {
  const threshold = typeof options?.min_confidence === 'number' ? options.min_confidence : 0.72;
  const top = Array.isArray(ranked) ? ranked[0] : null;
  if (!top) {
    return {
      resolved: false,
      product_ref: null,
      confidence: 0,
      reason: 'no_candidates',
    };
  }

  if (top.score < threshold) {
    return {
      resolved: false,
      product_ref: null,
      confidence: top.score,
      reason: 'low_confidence',
    };
  }

  return {
    resolved: true,
    product_ref: top.product_ref,
    confidence: top.score,
    reason: top.score_reason || 'matched',
  };
}

function extractProductsFromAgentSearchResponse(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.products)) return raw.products;
    if (raw.data && typeof raw.data === 'object' && Array.isArray(raw.data.products)) return raw.data.products;
    if (Array.isArray(raw.items)) return raw.items;
    if (raw.data && typeof raw.data === 'object' && Array.isArray(raw.data.items)) return raw.data.items;
    if (Array.isArray(raw.results)) return raw.results;
    if (raw.data && typeof raw.data === 'object' && Array.isArray(raw.data.results)) return raw.data.results;
  }
  return [];
}

function buildUpstreamHeaders({ pivotaApiKey, checkoutToken }) {
  const token = String(checkoutToken || '').trim();
  if (token) return { 'X-Checkout-Token': token };
  const key = String(pivotaApiKey || '').trim();
  if (!key) return {};
  return {
    'X-API-Key': key,
    Authorization: `Bearer ${key}`,
  };
}

async function fetchCandidatesViaAgentSearch({
  pivotaApiBase,
  pivotaApiKey,
  checkoutToken,
  query,
  merchantIds,
  searchAllMerchants,
  limit,
  timeoutMs,
  maxRetries,
  retryBackoffMs,
  allowExternalSeed = false,
  externalSeedStrategy = '',
  fastMode,
}) {
  const baseUrl = String(pivotaApiBase || '').replace(/\/$/, '');
  if (!baseUrl) return { ok: false, products: [], reason: 'pivota_api_base_missing' };

  const q = String(query || '').trim();
  if (!q) return { ok: false, products: [], reason: 'query_missing' };

  const safeLimit = clampInt(limit, { min: 1, max: 50, fallback: 20 });
  const safeTimeout = clampInt(timeoutMs, { min: 50, max: 15000, fallback: 1500 });
  const safeMaxRetries = clampInt(maxRetries, { min: 0, max: 3, fallback: 1 });
  const safeRetryBackoff = clampInt(retryBackoffMs, { min: 25, max: 1000, fallback: 90 });
  const seedStrategyRaw = String(externalSeedStrategy || '').trim().toLowerCase();
  const normalizedSeedStrategy =
    seedStrategyRaw === 'legacy' || seedStrategyRaw === 'supplement_internal_first'
      ? seedStrategyRaw
      : '';

  const params = {
    query: q,
    in_stock_only: false,
    limit: safeLimit,
    offset: 0,
    ...(searchAllMerchants ? { search_all_merchants: true } : {}),
    ...(Array.isArray(merchantIds) && merchantIds.length > 0 ? { merchant_ids: merchantIds } : {}),
    ...(allowExternalSeed ? { allow_external_seed: true } : {}),
    ...(allowExternalSeed && normalizedSeedStrategy
      ? { external_seed_strategy: normalizedSeedStrategy }
      : {}),
    ...(typeof fastMode === 'boolean' ? { fast_mode: fastMode } : {}),
  };

  let attempts = 0;
  while (attempts <= safeMaxRetries) {
    attempts += 1;
    try {
      const resp = await axios.get(`${baseUrl}/agent/v1/products/search`, {
        params,
        headers: { ...buildUpstreamHeaders({ pivotaApiKey, checkoutToken }), 'X-Internal-Search-Timeout-Ms': String(safeTimeout) },
        timeout: safeTimeout,
        validateStatus: () => true,
      });

      if (resp.status === 200) {
        const products = extractProductsFromAgentSearchResponse(resp.data);
        return { ok: true, products, attempts };
      }

      const reason = `upstream_status_${resp.status}`;
      const retryable = resp.status === 429 || resp.status >= 500;
      if (retryable && attempts <= safeMaxRetries) {
        await sleep(safeRetryBackoff * attempts);
        continue;
      }
      return { ok: false, products: [], reason, status: resp.status, attempts };
    } catch (err) {
      const msg = String(err?.message || err || '');
      const isTimeout = /timeout|aborted|ECONNABORTED/i.test(msg);
      const reason = isTimeout ? 'upstream_timeout' : 'upstream_error';
      if (attempts <= safeMaxRetries) {
        await sleep(safeRetryBackoff * attempts);
        continue;
      }
      return { ok: false, products: [], reason, attempts };
    }
  }

  return { ok: false, products: [], reason: 'upstream_error', attempts };
}

async function fetchCandidatesViaProductsCache({
  merchantIds,
  query,
  limit,
  timeoutMs,
  searchAllMerchants = false,
}) {
  const mids = Array.isArray(merchantIds)
    ? merchantIds.map((m) => String(m || '').trim()).filter(Boolean)
    : [];
  const useMerchantScope = !searchAllMerchants;
  if (useMerchantScope && mids.length === 0) return { ok: false, products: [], reason: 'merchant_ids_missing' };
  if (!process.env.DATABASE_URL) return { ok: false, products: [], reason: 'db_not_configured' };

  const normalizedQuery = normalizeTextForResolver(query);
  const tokens = tokenizeNormalizedResolverQuery(normalizedQuery);
  if (tokens.length === 0) return { ok: true, products: [] };

  const safeLimit = clampInt(limit, { min: 1, max: 100, fallback: 40 });
  const fetchLimit = Math.min(350, Math.max(safeLimit * 8, 120));
  const safeTimeout = clampInt(timeoutMs, { min: 50, max: 15000, fallback: 1500 });

  const matchFields = [
    "lower(coalesce(product_data->>'title',''))",
    "lower(coalesce(product_data->>'name',''))",
    "lower(coalesce(product_data->>'description',''))",
    "lower(coalesce(product_data->>'product_type',''))",
    "lower(coalesce(product_data->>'sku',''))",
    "lower(coalesce(product_data->>'vendor',''))",
    "lower(coalesce(product_data->>'brand',''))",
  ];

  const whereParts = [];
  const params = [];
  let idx = 1;

  for (const t of tokens.slice(0, 10)) {
    params.push(`%${t}%`);
    const ors = matchFields.map((f) => `${f} LIKE $${idx}`).join(' OR ');
    whereParts.push(`(${ors})`);
    idx += 1;
  }

  const tokenWhere = whereParts.length ? `(${whereParts.join(' OR ')})` : 'TRUE';
  const merchantScopeWhere = useMerchantScope ? `merchant_id = ANY($${idx})` : 'TRUE';
  if (useMerchantScope) {
    params.push(mids);
    idx += 1;
  }
  const limitParam = idx;
  params.push(fetchLimit);

  const sql = `
    WITH latest AS (
      SELECT DISTINCT ON (merchant_id, cache_product_id)
        merchant_id,
        cache_product_id,
        product_data,
        cached_at
      FROM (
        SELECT
          merchant_id,
          COALESCE(
            NULLIF(platform_product_id, ''),
            NULLIF(product_data->>'id', ''),
            NULLIF(product_data->>'product_id', ''),
            NULLIF(product_data->>'productId', '')
          ) AS cache_product_id,
          product_data,
          cached_at
        FROM products_cache
        WHERE ${merchantScopeWhere}
          AND (expires_at IS NULL OR expires_at > now())
          AND COALESCE(lower(product_data->>'status'), 'active') = 'active'
          AND ${activeProductsCacheSourceWhere('products_cache')}
          AND COALESCE(lower(product_data->>'orderable'), 'true') <> 'false'
          AND ${tokenWhere}
      ) t
      WHERE cache_product_id IS NOT NULL
      ORDER BY merchant_id, cache_product_id, cached_at DESC
    )
    SELECT merchant_id, cache_product_id, product_data
    FROM latest
    ORDER BY cached_at DESC
    LIMIT $${limitParam}
  `;

  try {
    const res = await withClient(async (client) => {
      const ms = Math.max(25, safeTimeout);
      // Note: Postgres does not reliably accept bind params in `SET statement_timeout`.
      // `ms` is clamped to a small integer range, so string interpolation is safe here.
      await client.query(`SET statement_timeout = ${Math.trunc(ms)}`);
      try {
        return await client.query(sql, params);
      } finally {
        // RESET, not `= 0` (no limit): the connection goes back to the shared
        // pool and must keep the pool's statement_timeout backstop.
        await client.query('RESET statement_timeout').catch(() => destroyOnRelease(client));
      }
    });

    const rows = Array.isArray(res?.rows) ? res.rows : [];
    const products = rows
      .map((r) => {
        const productData = r?.product_data;
        if (!productData || typeof productData !== 'object') return null;
        const merchantId = String(r?.merchant_id || '').trim();
        const productId = String(r?.cache_product_id || '').trim() ||
          String(productData.product_id || productData.id || '').trim();
        if (!merchantId || !productId) return null;
        return {
          ...productData,
          merchant_id: merchantId,
          product_id: productId,
          source_type: productData.source_type || productData.source || 'products_cache',
        };
      })
      .filter(Boolean);

    return { ok: true, products: products.slice(0, fetchLimit), reason: null };
  } catch (err) {
    const code = String(err?.code || '').toUpperCase();
    const msg = String(err?.message || err || '').toLowerCase();
    // 42P01: undefined_table
    if (code === '42P01') return { ok: false, products: [], reason: 'products_cache_missing', error_code: code };
    // 57014: query_canceled (often statement_timeout)
    if (code === '57014' || /statement timeout|canceling statement due to statement timeout|query canceled/.test(msg)) {
      return { ok: false, products: [], reason: 'db_query_timeout', error_code: code || '57014' };
    }
    // 42703: undefined_column
    if (code === '42703') return { ok: false, products: [], reason: 'db_schema_mismatch', error_code: code };
    // 28P01: invalid_password
    if (code === '28P01') return { ok: false, products: [], reason: 'db_auth_failed', error_code: code };
    // 08xxx: connection exceptions
    if (code.startsWith('08')) return { ok: false, products: [], reason: 'db_unreachable', error_code: code };
    return { ok: false, products: [], reason: 'db_error', error_code: code || null };
  }
}

function dedupeByProductRef(candidates) {
  const out = [];
  const seen = new Set();
  for (const item of candidates || []) {
    const ref = item && item.product_ref ? item.product_ref : null;
    const merchantKey = ref?.merchant_id ? String(ref.merchant_id).trim() : '_';
    const productKey = ref?.product_id ? String(ref.product_id).trim() : '';
    const key = productKey ? `${merchantKey}::${productKey}` : null;
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function buildExternalSeedResolverPatterns({ query = '', aliases = [] } = {}) {
  return buildExternalSeedResolverSearchTerms({ query, aliases }).map((normalized) => `%${normalized}%`);
}

function buildExternalSeedResolverSearchTerms({ query = '', aliases = [] } = {}) {
  const surfaces = [];
  const push = (value) => {
    const trimmed = String(value || '').trim();
    if (trimmed) surfaces.push(trimmed);
    const normalized = normalizeTextForResolver(trimmed);
    if (normalized && normalized !== trimmed) surfaces.push(normalized);
  };

  push(query);
  for (const alias of Array.isArray(aliases) ? aliases : []) {
    push(alias);
  }

  const queryTokens = tokenizeNormalizedResolverQuery(normalizeTextForResolver(query));
  if (queryTokens.length > 1) {
    surfaces.push(queryTokens.join(' '));
    for (let index = 0; index < queryTokens.length - 1; index += 1) {
      const phrase = `${queryTokens[index]} ${queryTokens[index + 1]}`.trim();
      if (phrase) surfaces.push(phrase);
    }
  }

  const patterns = [];
  const seen = new Set();
  for (const surface of surfaces) {
    const normalized = String(surface || '')
      .trim()
      .toLowerCase()
      .replace(/[%_]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!normalized || normalized.length < 3 || seen.has(normalized)) continue;
    seen.add(normalized);
    patterns.push(normalized);
    if (patterns.length >= 18) break;
  }
  return patterns;
}

function buildExternalSeedResolverProduct(row) {
  const seedData = row?.seed_data && typeof row.seed_data === 'object' ? row.seed_data : {};
  const snapshot = seedData?.snapshot && typeof seedData.snapshot === 'object' ? seedData.snapshot : {};
  const recall = resolveExternalSeedRecallDoc({ row, seedData, snapshot });
  const brand = firstNonEmptyString(recall?.brand, seedData?.brand, snapshot?.brand, row?.brand);
  const title = firstNonEmptyString(recall?.retrieval_title, row?.title);
  const category = firstNonEmptyString(
    recall?.category,
    seedData?.category,
    seedData?.product_type,
    snapshot?.category,
    snapshot?.product_type,
  );
  const productId = firstNonEmptyString(row?.external_product_id, row?.id);
  if (!productId || !title) return null;
  return {
    product_id: productId,
    // DELIBERATELY still the sentinel, and NOT migrated with the readers.
    //
    // This object is synthesized from an external_product_seeds row that has no
    // catalog_products row and therefore no seller of record. ADR-009 D2 bans
    // inventing one ("no fallback / unknown-seller merchant"), and
    // ensure_observed_seller cannot mint here anyway — it keys on
    // (normalized_brand, etld1) and raises on an empty brand, which this path
    // routinely has. The sentinel is the honest answer: "produced by the
    // external-seed writer, seller not established."
    //
    // Safe because the readers no longer key on it: `source`/`source_type`
    // below already put this object in the seed lane via isExternalProduct, so
    // the value here is a provenance label, not a routing key. If the sentinel
    // is ever fully retired, this becomes a null merchant_id — not a mint.
    merchant_id: EXTERNAL_SEED_MERCHANT_ID,
    title,
    name: title,
    display_name: title,
    ...(brand ? { brand, vendor: brand } : {}),
    ...(category ? { category, product_type: category } : {}),
    ...(firstNonEmptyString(row?.canonical_url, snapshot?.canonical_url) ? { canonical_url: firstNonEmptyString(row?.canonical_url, snapshot?.canonical_url) } : {}),
    ...(firstNonEmptyString(row?.destination_url, snapshot?.destination_url, row?.canonical_url) ? { destination_url: firstNonEmptyString(row?.destination_url, snapshot?.destination_url, row?.canonical_url) } : {}),
    ...(firstNonEmptyString(row?.destination_url, snapshot?.destination_url, row?.canonical_url, snapshot?.canonical_url)
      ? { url: firstNonEmptyString(row?.destination_url, snapshot?.destination_url, row?.canonical_url, snapshot?.canonical_url) }
      : {}),
    ...(firstNonEmptyString(row?.domain) ? { domain: firstNonEmptyString(row?.domain) } : {}),
    source: 'external_seed',
    source_type: 'external_seed',
  };
}

async function fetchCandidatesViaExternalSeedRecall({
  query,
  hintAliases = [],
  hintBrand = '',
  limit,
  timeoutMs,
}) {
  if (!process.env.DATABASE_URL) return { ok: false, products: [], reason: 'db_not_configured' };
  const exactTerms = buildExternalSeedResolverSearchTerms({ query, aliases: hintAliases });
  const patterns = exactTerms.map((value) => `%${value}%`);
  if (!patterns.length) return { ok: true, products: [], reason: 'empty' };
  const normalizedBrand = normalizeBrandFastpathText(hintBrand);
  const normalizedBrandIndex = normalizeBrandIndexKey(hintBrand);
  if (!normalizedBrand || !normalizedBrandIndex) {
    return { ok: false, products: [], reason: 'brand_missing' };
  }

  const safeLimit = clampInt(limit, { min: 1, max: 100, fallback: 40 });
  const fetchLimit = Math.min(48, Math.max(safeLimit * 4, 12));
  const safeTimeout = clampInt(timeoutMs, { min: 50, max: 15000, fallback: 900 });
  const market = firstNonEmptyString(process.env.CREATOR_CATEGORIES_EXTERNAL_SEED_MARKET, 'US').toUpperCase();
  const tool = 'creator_agents';
  const baseWhereSql = `
    status = 'active'
      AND attached_product_key IS NULL
      AND market = $1
      AND (tool = '*' OR tool = $2)
      AND COALESCE((seed_data#>>'{derived,recall,suppression_flags,exclude_from_recall}')::boolean, false) = false
      AND (${EXTERNAL_SEED_BRAND_FASTPATH_SQL} = $3 OR ${EXTERNAL_SEED_BRAND_NORM_SQL} = $4)
  `;
  const stageDefinitions = [
    {
      source: 'external_seed_local_title',
      whereSql: "lower(coalesce(title, '')) LIKE ANY($5::text[])",
      matchScoreSql: '120::int',
    },
    {
      source: 'external_seed_local_recall_title',
      whereSql: `${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalTitle} LIKE ANY($5::text[])`,
      matchScoreSql: '110::int',
    },
    {
      source: 'external_seed_local_alias_tokens',
      whereSql: `${EXTERNAL_SEED_RECALL_SQL_FIELDS.aliasTokens} LIKE ANY($5::text[])`,
      matchScoreSql: '90::int',
    },
  ];

  try {
    const res = await withClient(async (client) => {
      const ms = Math.max(25, safeTimeout);
      await client.query(`SET statement_timeout = ${Math.trunc(ms)}`);
      try {
        const rows = [];
        const seenIds = new Set();
        for (const stage of stageDefinitions) {
          if (rows.length >= fetchLimit) break;
          // eslint-disable-next-line no-await-in-loop
          const stageRes = await client.query(
            `
              SELECT
                id::text AS id,
                external_product_id,
                title,
                canonical_url,
                destination_url,
                domain,
                seed_data,
                updated_at,
                created_at,
                ${stage.matchScoreSql} AS match_score,
                '${stage.source}'::text AS match_source
              FROM external_product_seeds
              WHERE ${baseWhereSql}
                AND ${stage.whereSql}
              ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
              LIMIT $6
            `,
            [market, tool, normalizedBrand, normalizedBrandIndex, patterns, fetchLimit],
          );
          for (const row of Array.isArray(stageRes?.rows) ? stageRes.rows : []) {
            const rowId = firstNonEmptyString(row?.id, row?.external_product_id);
            if (!rowId || seenIds.has(rowId)) continue;
            seenIds.add(rowId);
            rows.push(row);
            if (rows.length >= fetchLimit) break;
          }
        }
        return { rows };
      } finally {
        // RESET, not `= 0`: see the note on the first lookup above.
        await client.query('RESET statement_timeout').catch(() => destroyOnRelease(client));
      }
    });
    const rows = Array.isArray(res?.rows) ? res.rows : [];
    const products = rows
      .map((row) => buildExternalSeedResolverProduct(row))
      .filter(Boolean);
    return { ok: true, products: products.slice(0, fetchLimit), reason: null };
  } catch (err) {
    const code = String(err?.code || '').toUpperCase();
    const msg = String(err?.message || err || '').toLowerCase();
    if (code === '42P01') return { ok: false, products: [], reason: 'external_product_seeds_missing', error_code: code };
    if (code === '57014' || /statement timeout|canceling statement due to statement timeout|query canceled/.test(msg)) {
      return { ok: false, products: [], reason: 'db_query_timeout', error_code: code || '57014' };
    }
    if (code === '42703') return { ok: false, products: [], reason: 'db_schema_mismatch', error_code: code };
    if (code.startsWith('08')) return { ok: false, products: [], reason: 'db_unreachable', error_code: code };
    return { ok: false, products: [], reason: 'db_error', error_code: code || null };
  }
}

function createProductGroundingResolver(deps = {}) {
  const fetchProductsCache =
    typeof deps.fetchCandidatesViaProductsCache === 'function'
      ? deps.fetchCandidatesViaProductsCache
      : fetchCandidatesViaProductsCache;
  const fetchExternalSeedRecall =
    typeof deps.fetchCandidatesViaExternalSeedRecall === 'function'
      ? deps.fetchCandidatesViaExternalSeedRecall
      : fetchCandidatesViaExternalSeedRecall;
  const fetchAgentSearch =
    typeof deps.fetchCandidatesViaAgentSearch === 'function'
      ? deps.fetchCandidatesViaAgentSearch
      : fetchCandidatesViaAgentSearch;
  const rankCandidates =
    typeof deps.scoreAndRankCandidates === 'function' ? deps.scoreAndRankCandidates : scoreAndRankCandidates;
  const decide =
    typeof deps.resolveFromRankedCandidates === 'function'
      ? deps.resolveFromRankedCandidates
      : resolveFromRankedCandidates;

  return async function resolveProductRef({
    query,
    lang,
    hints,
    options,
    pivotaApiBase,
    pivotaApiKey,
    checkoutToken,
  }) {
  const startMs = Date.now();
  const timeoutMs = clampInt(options?.timeout_ms, { min: 100, max: 15000, fallback: 1600 });
  const deadlineMs = startMs + timeoutMs;

  const rawQuery = String(query || '').trim();
  const hintData = extractResolverHints(hints);
  const hintedQuery = hintData.aliases[0] || '';
  const q =
    isUuidLike(rawQuery) && hintedQuery
      ? hintedQuery
      : rawQuery;
  const normalizedQuery = normalizeTextForResolver(q);
  const queryTokens = tokenizeNormalizedResolverQuery(normalizedQuery);
  if (!normalizedQuery || queryTokens.length === 0) {
    return {
      resolved: false,
      product_ref: null,
      confidence: 0,
      reason: 'empty_query',
      candidates: [],
      normalized_query: normalizedQuery,
    };
  }

  const preferMerchantsRaw =
    options?.prefer_merchants ||
    options?.preferMerchants ||
    options?.prefer_merchant_ids ||
    options?.preferMerchantIds ||
    [];
  const preferMerchantsList = Array.isArray(preferMerchantsRaw)
    ? preferMerchantsRaw
    : typeof preferMerchantsRaw === 'string' && preferMerchantsRaw.trim()
      ? [preferMerchantsRaw.trim()]
      : [];
  const preferMerchants = Array.from(
    new Set(preferMerchantsList.map((m) => String(m || '').trim()).filter(Boolean)),
  ).slice(0, 20);
  const allowExternalSeed = options?.allow_external_seed === true || options?.allowExternalSeed === true;
  const externalSeedStrategyRaw = firstNonEmptyString(
    options?.external_seed_strategy,
    options?.externalSeedStrategy,
  ).toLowerCase();
  const externalSeedStrategy =
    externalSeedStrategyRaw === 'supplement_internal_first' ? externalSeedStrategyRaw : 'legacy';
  const searchAllMerchants =
    options?.search_all_merchants === true || options?.searchAllMerchants === true || (!preferMerchants.length && options?.search_all_merchants !== false);
  const limit = clampInt(options?.limit, { min: 1, max: 50, fallback: 20 });
  const upstreamRetries = clampInt(options?.upstream_retries, { min: 0, max: 3, fallback: 1 });
  const upstreamRetryBackoffMs = clampInt(options?.upstream_retry_backoff_ms, { min: 25, max: 1000, fallback: 90 });
  const resolvedPivotaApiBase = firstNonEmptyString(pivotaApiBase, readFirstConfiguredEnv(PRODUCT_GROUNDING_BASE_URL_ENVS));
  const resolvedPivotaApiKey = firstNonEmptyString(pivotaApiKey, readFirstConfiguredEnv(PRODUCT_GROUNDING_API_KEY_ENVS));
  const exactAuthorityLookupMode = allowExternalSeed && Boolean(firstNonEmptyString(hintData.brand));

  const products = [];
  const sources = [];
  const hintedRefProductId = String(hintData.product_ref?.product_id || '').trim();
  const hintedRefMerchantId = String(hintData.product_ref?.merchant_id || '').trim();
  const opaqueHintProductId = Boolean(hintedRefProductId) && isUuidLike(hintedRefProductId);
  const canUseHintProductRef = Boolean(hintedRefProductId) && !opaqueHintProductId;

  if (canUseHintProductRef && (hintedQuery || isUuidLike(rawQuery))) {
    const resolvedHintRef = {
      product_id: hintData.product_ref.product_id,
      ...(hintedRefMerchantId ? { merchant_id: hintedRefMerchantId } : {}),
    };
    products.push({
      product_id: resolvedHintRef.product_id,
      ...(resolvedHintRef.merchant_id ? { merchant_id: resolvedHintRef.merchant_id } : {}),
      title: hintedQuery || rawQuery,
      ...(hintData.brand ? { brand: hintData.brand } : {}),
      source: 'hint_product_ref',
    });
    sources.push({
      source: 'hints_product_ref',
      ok: true,
      count: 1,
    });
    const latencyMs = Date.now() - startMs;
    return {
      resolved: true,
      product_ref: resolvedHintRef,
      confidence: 1,
      reason: 'hint_product_ref',
      candidates: [
        {
          product_ref: resolvedHintRef,
          title: hintedQuery || rawQuery,
          score: 1,
        },
      ],
      normalized_query: normalizedQuery,
      metadata: {
        lang: String(lang || '').toLowerCase() === 'cn' ? 'cn' : 'en',
        timeout_ms: timeoutMs,
        latency_ms: latencyMs,
        sources,
        ...(q !== rawQuery ? { query_from_hints: true, effective_query: q, original_query: rawQuery } : {}),
        ...(preferMerchants.length ? { prefer_merchants: preferMerchants } : {}),
        hint_short_circuit: true,
      },
    };
  }
  if (opaqueHintProductId) {
    sources.push({ source: 'hints_product_ref', ok: false, reason: 'opaque_hint_requires_lookup' });
  }

  const enableStableAliasShortCircuit =
    options?.stable_alias_short_circuit === true || options?.stableAliasShortCircuit === true;
  if (enableStableAliasShortCircuit) {
    // Fast path: known stable aliases should not depend on cache/upstream availability.
    const stableAliasEarly = resolveKnownStableProductRef({
      query: q,
      normalizedQuery,
      queryTokens,
    });
    if (stableAliasEarly) {
      const latencyMs = Date.now() - startMs;
      const resolvedRef = {
        product_id: stableAliasEarly.product_ref.product_id,
        merchant_id: stableAliasEarly.product_ref.merchant_id,
      };
      sources.push({
        source: 'stable_alias_ref',
        ok: true,
        count: 1,
        reason: stableAliasEarly.reason || 'stable_alias_match',
      });
      return {
        resolved: true,
        product_ref: resolvedRef,
        confidence: Number(stableAliasEarly.score || 0.95),
        reason: 'stable_alias_match',
        reason_code: 'stable_alias_match',
        candidates: [
          {
            product_ref: resolvedRef,
            title: stableAliasEarly.title || q,
            score: Number(stableAliasEarly.score || 0.95),
            reason: stableAliasEarly.reason || 'stable_alias_match',
          },
        ],
        normalized_query: normalizedQuery,
        metadata: {
          lang: String(lang || '').toLowerCase() === 'cn' ? 'cn' : 'en',
          timeout_ms: timeoutMs,
          latency_ms: latencyMs,
          sources,
          stable_alias_short_circuit: true,
          ...(preferMerchants.length ? { prefer_merchants: preferMerchants } : {}),
          ...(q !== rawQuery ? { query_from_hints: true, effective_query: q, original_query: rawQuery } : {}),
        },
      };
    }
  }

  function remainingMs() {
    return Math.max(0, deadlineMs - Date.now());
  }

  function stageTimeout({ capMs, reserveMs = 0, floorMs = 50 }) {
    const remaining = remainingMs();
    if (remaining <= floorMs) return 0;
    const keep = Math.max(0, Number(reserveMs) || 0);
    const cap = Math.max(floorMs, Number(capMs) || floorMs);
    const budgeted = Math.max(floorMs, remaining - keep);
    return Math.max(floorMs, Math.min(cap, budgeted));
  }

  // 1) Prefer: products_cache (merchant inventory) for prefer_merchants.
  const scopedCacheTimeout = stageTimeout({ capMs: 650, reserveMs: 900, floorMs: 60 });
  if (preferMerchants.length > 0 && scopedCacheTimeout >= 60) {
    const cacheResp = await fetchProductsCache({
      merchantIds: preferMerchants,
      query: q,
      limit,
      timeoutMs: scopedCacheTimeout,
      searchAllMerchants: false,
    });
    if (cacheResp.ok && Array.isArray(cacheResp.products) && cacheResp.products.length) {
      products.push(...cacheResp.products);
      sources.push({ source: 'products_cache', ok: true, count: cacheResp.products.length });
    } else {
      sources.push({
        source: 'products_cache',
        ok: false,
        reason: cacheResp.reason || 'no_results',
        ...(cacheResp.error_code ? { error_code: cacheResp.error_code } : {}),
      });
    }
  }

  // 2) Fallback: agent search scoped to prefer_merchants (fast).
  const scopedUpstreamTimeout = stageTimeout({ capMs: 900, reserveMs: 850, floorMs: 80 });
  if (products.length === 0 && preferMerchants.length > 0 && scopedUpstreamTimeout >= 80) {
    const scopedRetries = scopedUpstreamTimeout >= 700 ? upstreamRetries : 0;
    const upstreamScoped = await fetchAgentSearch({
      pivotaApiBase: resolvedPivotaApiBase,
      pivotaApiKey: resolvedPivotaApiKey,
      checkoutToken,
      query: q,
      merchantIds: preferMerchants,
      searchAllMerchants: false,
      limit,
      timeoutMs: scopedUpstreamTimeout,
      maxRetries: scopedRetries,
      retryBackoffMs: upstreamRetryBackoffMs,
    });
    if (upstreamScoped.ok && Array.isArray(upstreamScoped.products) && upstreamScoped.products.length) {
      products.push(...upstreamScoped.products);
      sources.push({
        source: 'agent_search_scoped',
        ok: true,
        count: upstreamScoped.products.length,
        attempts: upstreamScoped.attempts || 1,
      });
    } else {
      sources.push({
        source: 'agent_search_scoped',
        ok: false,
        reason: upstreamScoped.reason || 'no_results',
        ...(upstreamScoped.status ? { status: upstreamScoped.status } : {}),
        attempts: upstreamScoped.attempts || 1,
      });
    }
  }

  // 3) Exact external-seed recall for authority rows. This should not depend on upstream base availability.
  const externalSeedLocalTimeout = stageTimeout({ capMs: 700, reserveMs: 650, floorMs: 60 });
  const shouldTryExternalSeedLocal =
    allowExternalSeed &&
    externalSeedLocalTimeout >= 60 &&
    (searchAllMerchants === true || (!preferMerchants.length && searchAllMerchants !== false)) &&
    products.length < Math.max(2, Math.min(6, limit));
  let hasExternalSeedLocalCandidates = false;
  if (shouldTryExternalSeedLocal) {
    const externalSeedLocal = await fetchExternalSeedRecall({
      query: q,
      hintAliases: hintData.aliases,
      hintBrand: hintData.brand,
      limit: Math.max(limit, 18),
      timeoutMs: externalSeedLocalTimeout,
    });
    if (externalSeedLocal.ok && Array.isArray(externalSeedLocal.products) && externalSeedLocal.products.length) {
      hasExternalSeedLocalCandidates = true;
      products.push(...externalSeedLocal.products);
      sources.push({
        source: 'external_seed_local_recall',
        ok: true,
        count: externalSeedLocal.products.length,
      });
    } else {
      sources.push({
        source: 'external_seed_local_recall',
        ok: false,
        reason: externalSeedLocal.reason || 'no_results',
        ...(externalSeedLocal.error_code ? { error_code: externalSeedLocal.error_code } : {}),
      });
    }
  }

  // 4) Optional: global products_cache fallback (avoids network timeouts).
  const globalCacheTimeout = stageTimeout({ capMs: 1500, reserveMs: 300, floorMs: 80 });
  const shouldTryGlobalCache =
    globalCacheTimeout >= 60 &&
    !hasExternalSeedLocalCandidates &&
    !exactAuthorityLookupMode &&
    (searchAllMerchants === true || (!preferMerchants.length && searchAllMerchants !== false)) &&
    products.length < Math.max(6, Math.min(14, limit));
  if (shouldTryGlobalCache) {
    const cacheGlobal = await fetchProductsCache({
      query: q,
      limit: Math.max(limit, 24),
      timeoutMs: globalCacheTimeout,
      searchAllMerchants: true,
    });
    if (cacheGlobal.ok && Array.isArray(cacheGlobal.products) && cacheGlobal.products.length) {
      products.push(...cacheGlobal.products);
      sources.push({ source: 'products_cache_global', ok: true, count: cacheGlobal.products.length });
    } else {
      sources.push({
        source: 'products_cache_global',
        ok: false,
        reason: cacheGlobal.reason || 'no_results',
        ...(cacheGlobal.error_code ? { error_code: cacheGlobal.error_code } : {}),
      });
    }
  }

  // 5) Optional: global agent search (no external_seed by default).
  const globalUpstreamTimeout = stageTimeout({ capMs: 1400, reserveMs: 0, floorMs: 120 });
  const shouldTryGlobal =
    globalUpstreamTimeout >= 120 &&
    !hasExternalSeedLocalCandidates &&
    !exactAuthorityLookupMode &&
    (searchAllMerchants === true || (!preferMerchants.length && searchAllMerchants !== false)) &&
    // Avoid a second network call when we already have plenty of candidates.
    products.length < Math.max(6, Math.min(14, limit));
  if (shouldTryGlobal) {
    const globalRetries = globalUpstreamTimeout >= 900 ? upstreamRetries : 0;
    const upstreamGlobal = await fetchAgentSearch({
      pivotaApiBase: resolvedPivotaApiBase,
      pivotaApiKey: resolvedPivotaApiKey,
      checkoutToken,
      query: q,
      merchantIds: undefined,
      searchAllMerchants: true,
      limit: Math.max(limit, 18),
      timeoutMs: globalUpstreamTimeout,
      maxRetries: globalRetries,
      retryBackoffMs: upstreamRetryBackoffMs,
    });
    if (upstreamGlobal.ok && Array.isArray(upstreamGlobal.products) && upstreamGlobal.products.length) {
      products.push(...upstreamGlobal.products);
      sources.push({
        source: 'agent_search_global',
        ok: true,
        count: upstreamGlobal.products.length,
        attempts: upstreamGlobal.attempts || 1,
      });
    } else {
      sources.push({
        source: 'agent_search_global',
        ok: false,
        reason: upstreamGlobal.reason || 'no_results',
        ...(upstreamGlobal.status ? { status: upstreamGlobal.status } : {}),
        attempts: upstreamGlobal.attempts || 1,
      });
    }
  }

  // 6) View-details / deep-resolution only: budgeted external-seed supplement.
  const externalSeedTimeout = stageTimeout({ capMs: 1200, reserveMs: 0, floorMs: 120 });
  const shouldTryExternalSeed =
    allowExternalSeed &&
    externalSeedTimeout >= 120 &&
    !hasExternalSeedLocalCandidates &&
    !exactAuthorityLookupMode &&
    (searchAllMerchants === true || (!preferMerchants.length && searchAllMerchants !== false)) &&
    products.length < Math.max(4, Math.min(10, limit));
  if (shouldTryExternalSeed) {
    const externalRetries = externalSeedTimeout >= 900 ? Math.min(1, upstreamRetries) : 0;
    const upstreamExternal = await fetchAgentSearch({
      pivotaApiBase: resolvedPivotaApiBase,
      pivotaApiKey: resolvedPivotaApiKey,
      checkoutToken,
      query: q,
      merchantIds: undefined,
      searchAllMerchants: true,
      limit: Math.max(limit, 18),
      timeoutMs: externalSeedTimeout,
      maxRetries: externalRetries,
      retryBackoffMs: upstreamRetryBackoffMs,
      allowExternalSeed: true,
      externalSeedStrategy,
      fastMode: true,
    });
    if (upstreamExternal.ok && Array.isArray(upstreamExternal.products) && upstreamExternal.products.length) {
      products.push(...upstreamExternal.products);
      sources.push({
        source: 'agent_search_external_seed',
        ok: true,
        count: upstreamExternal.products.length,
        attempts: upstreamExternal.attempts || 1,
      });
    } else {
      sources.push({
        source: 'agent_search_external_seed',
        ok: false,
        reason: upstreamExternal.reason || 'no_results',
        ...(upstreamExternal.status ? { status: upstreamExternal.status } : {}),
        attempts: upstreamExternal.attempts || 1,
      });
    }
  }

  const { scored, normalized_query } = rankCandidates({
    query: q,
    lang,
    products,
    options: {
      ...options,
      prefer_merchants: preferMerchants,
      allow_external_seed: allowExternalSeed,
      normalized_query: normalizedQuery,
      query_tokens: queryTokens,
    },
  });

  const unique = dedupeByProductRef(scored);
  const topN = unique.slice(0, clampInt(options?.candidates_limit, { min: 1, max: 12, fallback: 6 }));

  const decision = decide({
    ranked: unique,
    options,
  });

  const allowStableAliasForUuid =
    options?.allow_stable_alias_for_uuid === true || options?.allowStableAliasForUuid === true;
  const allowStableAliasFallback =
    !isUuidLike(rawQuery) || Boolean(hintedRefProductId) || allowStableAliasForUuid;
  const shouldTryStableAliasFallback = !decision.resolved && allowStableAliasFallback;
  const stableAliasMatch = shouldTryStableAliasFallback
    ? resolveKnownStableProductRef({
        query: q,
        normalizedQuery,
        queryTokens,
      })
    : null;
  if (stableAliasMatch) {
    sources.push({
      source: 'stable_alias_ref',
      ok: true,
      match_id: stableAliasMatch.id,
      score: stableAliasMatch.score,
      match_reason: stableAliasMatch.reason,
    });
    const latencyMs = Date.now() - startMs;
    return {
      resolved: true,
      product_ref: stableAliasMatch.product_ref,
      confidence: stableAliasMatch.score,
      reason: 'stable_alias_ref',
      candidates: [
        {
          product_ref: stableAliasMatch.product_ref,
          title: stableAliasMatch.title || q,
          score: stableAliasMatch.score,
        },
      ],
      normalized_query: normalizedQuery,
      metadata: {
        lang: String(lang || '').toLowerCase() === 'cn' ? 'cn' : 'en',
        timeout_ms: timeoutMs,
        latency_ms: latencyMs,
        sources,
        stable_alias_match_id: stableAliasMatch.id,
        stable_alias_match_query: stableAliasMatch.matched_alias,
        ...(q !== rawQuery ? { query_from_hints: true, effective_query: q, original_query: rawQuery } : {}),
        ...(preferMerchants.length ? { prefer_merchants: preferMerchants } : {}),
      },
    };
  }

  const latencyMs = Date.now() - startMs;

  return {
    resolved: decision.resolved,
    product_ref: decision.product_ref,
    confidence: decision.confidence,
    reason: decision.reason,
    candidates: topN.map((c) => ({
      product_ref: c.product_ref,
      title: c.title,
      score: c.score,
      ...(c.merchant_name ? { merchant_name: c.merchant_name } : {}),
    })),
    normalized_query,
    metadata: {
      lang: String(lang || '').toLowerCase() === 'cn' ? 'cn' : 'en',
      timeout_ms: timeoutMs,
      latency_ms: latencyMs,
      sources,
        ...(q !== rawQuery ? { query_from_hints: true, effective_query: q, original_query: rawQuery } : {}),
        ...(preferMerchants.length ? { prefer_merchants: preferMerchants } : {}),
        ...(allowExternalSeed ? { allow_external_seed: true } : {}),
        ...(allowExternalSeed ? { external_seed_strategy: externalSeedStrategy } : {}),
        ...(resolvedPivotaApiBase ? { pivota_api_base_configured: true } : {}),
      },
    };
  };
}

const resolveProductRef = createProductGroundingResolver();

module.exports = {
  resolveProductRef,
  createProductGroundingResolver,
  _internals: {
    normalizeTextForResolver,
    tokenizeNormalizedResolverQuery,
    isStrongStandaloneResolverToken,
    resolveKnownStableProductRef,
    extractResolverHints,
    buildExternalSeedResolverPatterns,
    scoreAndRankCandidates,
    resolveFromRankedCandidates,
    isExternalProduct,
    isUuidLike,
    fetchCandidatesViaProductsCache,
    fetchCandidatesViaExternalSeedRecall,
    fetchCandidatesViaAgentSearch,
    computeTokenOverlapScoreFromTokenSet,
  },
};
