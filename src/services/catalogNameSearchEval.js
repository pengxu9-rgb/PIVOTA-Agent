'use strict';

// Offline & read-only live evaluation harness for `src/services/catalogNameSearch.js`
// (merchpaz_architecture_review_2026_12_25.md §E.5 & Step 6 replacement gate).
//
// Pure, deterministic engine that:
//   1. Drives `searchCatalogByName` against an in-memory `queryWithBudget` SQL simulator
//      over a fixture corpus (`catalog_products` + `external_product_seeds`), honoring
//      indexed `name_norm` / `search_text`, market/currency agreement, price, stock,
//      suppression, test-merchant exclusion, and unlinked-seed `NOT EXISTS` guards.
//   2. Also supports opt-in strictly read-only live `queryWithBudget` execution.
//   3. Computes per-suite and per-vertical top-K metrics (default K=10) plus safety/ordering
//      invariant checks (description traps, retinoid exclusions, accessory/negated traps,
//      connected-store-last tie-breaking, duplicate pages, currency leaks).
//   4. Encodes the exact Step 6 numeric replacement rule from
//      `release-coordination/beauty-path-or-not-1225/README.md`.

const {
  searchCatalogByName,
  parseNameSearchQuery,
  computeNameMatch,
  isConnectedStoreRow,
  pageKeyOf,
  foldNameText,
} = require('./catalogNameSearch');
const { isTestMerchantId, TEST_STORE_DOMAIN_PREFIXES } = require('./testMerchantPolicy');
const { isUnavailableAvailabilityText } = require('./offerAvailabilitySql');
const { SEED_PROJECTED_OFFER_SOURCE_SYSTEMS, seedCurrencySql } = require('./seedSearchOfferScope');
const { resolveServingCurrency } = require('./buyerMarket');

const SUITE_NAMES = Object.freeze(['unseen_100', 'exact_beauty_64', 'exact_non_beauty_45']);
const DEFAULT_TOP_K = 10;
const FLOAT_EPS = 1e-9;

// Baseline "A today" from release-coordination/beauty-path-or-not-1225/README.md (100 beauty searches, top 10).
const DEFAULT_STEP6_BASELINE = Object.freeze({
  searchesTotal: 100,
  searchesWith3PlusRight: 49,
  wrongShare: 0.46,
});

const DEFAULT_THRESHOLDS = Object.freeze({
  unseen_100: Object.freeze({
    checkStep6Rule: true,
    maxTrapLeakCount: 0,
    maxRetinoidExclusionLeaks: 0,
    maxDescriptionTrapLeaks: 0,
    maxConnectedStoreOrderingViolations: 0,
    maxDuplicatePageViolations: 0,
    maxMarketCurrencyViolations: 0,
    maxDegradedQueries: 0,
  }),
  exact_beauty_64: Object.freeze({
    minExactTop1Rate: 0.95,
    minExactTop3Rate: 1.0,
    minSeedOnlyExactCount: 8,
    minSeedOnlyExactTop3Rate: 1.0,
    maxConnectedStoreOrderingViolations: 0,
    maxDuplicatePageViolations: 0,
    maxMarketCurrencyViolations: 0,
    maxDegradedQueries: 0,
  }),
  exact_non_beauty_45: Object.freeze({
    minExactTop1Rate: 0.95,
    minExactTop3Rate: 1.0,
    maxConnectedStoreOrderingViolations: 0,
    maxDuplicatePageViolations: 0,
    maxMarketCurrencyViolations: 0,
    maxDegradedQueries: 0,
  }),
});

const PROJECTED_SOURCE_SET = new Set(SEED_PROJECTED_OFFER_SOURCE_SYSTEMS);
const IN_STOCK_NORM_SET = new Set(['instock', 'available', 'true']);
const OOS_NORM_SET = new Set(['outofstock', 'oos', 'soldout', 'unavailable', 'false', 'discontinued']);
const NUMERIC_PRICE_RE = /^[ ]*[0-9]+(\.[0-9]+)?[ ]*$/;
const MUTATING_SQL_RE = /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY|VACUUM|REINDEX|CALL|DO|SET\s+ROLE|LOCK)\b/i;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function roundTo(value, decimals = 6) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function normAvail(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function unescapeLikePattern(pattern) {
  let raw = String(pattern || '');
  if (raw.startsWith('%')) raw = raw.slice(1);
  if (raw.endsWith('%') && !raw.endsWith('\\%')) raw = raw.slice(0, -1);
  return raw.replace(/\\([%_\\])/g, '$1').toLowerCase();
}

function bindValue(params, index1Based) {
  const idx = Number(index1Based) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= params.length) {
    throw new Error(`catalogNameSearchEval: SQL placeholder $${index1Based} out of bounds (${params.length} params)`);
  }
  return params[idx];
}

function tokenizeLikeExpr(expr) {
  const tokens = [];
  const re = /\(|\)|\bAND\b|\bOR\b|[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*\s+LIKE\s+\$(\d+)/gi;
  let match;
  while ((match = re.exec(expr)) !== null) {
    const raw = match[0];
    if (raw === '(' || raw === ')') {
      tokens.push({ type: raw });
    } else if (/^AND$/i.test(raw)) {
      tokens.push({ type: 'AND' });
    } else if (/^OR$/i.test(raw)) {
      tokens.push({ type: 'OR' });
    } else {
      tokens.push({ type: 'LIKE', paramIndex: Number(match[1]) });
    }
  }
  return tokens;
}

/**
 * Compile a parenthesized SQL boolean expression of `<col> LIKE $N` clauses into a predicate
 * over a lowercased column string. Fails loudly on unexpected expression shapes.
 */
function compileLikeExpr(expr, params) {
  const tokens = tokenizeLikeExpr(expr);
  if (tokens.length === 0) {
    throw new Error(`catalogNameSearchEval: unable to parse SQL LIKE expression: ${expr}`);
  }
  let pos = 0;

  function parseOr() {
    let left = parseAnd();
    while (pos < tokens.length && tokens[pos].type === 'OR') {
      pos += 1;
      const right = parseAnd();
      const prev = left;
      left = (text) => prev(text) || right(text);
    }
    return left;
  }

  function parseAnd() {
    let left = parsePrimary();
    while (pos < tokens.length && tokens[pos].type === 'AND') {
      pos += 1;
      const right = parsePrimary();
      const prev = left;
      left = (text) => prev(text) && right(text);
    }
    return left;
  }

  function parsePrimary() {
    const tok = tokens[pos];
    if (!tok) throw new Error(`catalogNameSearchEval: unexpected end of LIKE expression: ${expr}`);
    if (tok.type === '(') {
      pos += 1;
      const inner = parseOr();
      if (!tokens[pos] || tokens[pos].type !== ')') {
        throw new Error(`catalogNameSearchEval: unmatched '(' in LIKE expression: ${expr}`);
      }
      pos += 1;
      return inner;
    }
    if (tok.type === 'LIKE') {
      pos += 1;
      const needle = unescapeLikePattern(bindValue(params, tok.paramIndex));
      return (text) => text.includes(needle);
    }
    throw new Error(`catalogNameSearchEval: unexpected token '${tok.type}' in LIKE expression: ${expr}`);
  }

  const predicate = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`catalogNameSearchEval: trailing tokens in LIKE expression: ${expr}`);
  }
  return predicate;
}

function getByPath(obj, pathParts) {
  let cur = obj;
  for (const part of pathParts) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function trimUpper(value) {
  return String(value == null ? '' : value).trim().toUpperCase();
}

function trimLower(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

// Mirrors `seedCurrencySql` in src/services/seedSearchOfferScope.js.
function computeSeedCurrency(seed) {
  const column = trimUpper(seed.price_currency) || null;
  const seedData = seed.seed_data;
  const snapshot = isPlainObject(seedData) ? seedData.snapshot : undefined;
  const page = isPlainObject(snapshot) ? (trimUpper(snapshot.price_currency) || null) : null;
  if (!column) return page;
  if (page && page === column) return column;
  if (!page) {
    const validSeedData = seedData == null || isPlainObject(seedData);
    const validSnapshot = snapshot == null || isPlainObject(snapshot);
    return validSeedData && validSnapshot ? column : null;
  }
  return null;
}

function parseSeedNumericPrice(seed) {
  const candidates = [
    seed.price_amount,
    getByPath(seed.seed_data, ['price_amount']),
    getByPath(seed.seed_data, ['snapshot', 'price_amount']),
  ];
  let raw = '';
  for (const c of candidates) {
    const s = String(c == null ? '' : c).trim();
    if (s) { raw = s; break; }
  }
  if (!NUMERIC_PRICE_RE.test(raw)) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function seedAvailabilityText(seed) {
  const candidates = [
    seed.availability,
    getByPath(seed.seed_data, ['availability']),
    getByPath(seed.seed_data, ['snapshot', 'availability']),
  ];
  for (const c of candidates) {
    const s = String(c == null ? '' : c).trim();
    if (s) return s;
  }
  return '';
}

function isSourceUnavailableObject(obj) {
  if (!isPlainObject(obj)) return false;
  const su = obj.source_unavailable_v1;
  if (isPlainObject(su)) {
    if (trimLower(su.status) === 'source_unavailable') return true;
    if (String(su.contract_version || '').trim() === 'external_seed.source_unavailable.v1') return true;
  }
  const blocker = obj.transaction_readiness_blocker_v1;
  if (isPlainObject(blocker)) {
    if (trimLower(blocker.status) === 'source_unavailable') return true;
    if (String(blocker.contract_version || '').trim() === 'external_seed.source_unavailable.v1') return true;
  }
  return false;
}

function isSeedUnavailable(seed) {
  if (!seed) return false;
  const sd = seed.seed_data;
  if (isSourceUnavailableObject(sd)) return true;
  if (isPlainObject(sd) && isSourceUnavailableObject(sd.snapshot)) return true;
  return false;
}

function isSeedExcludedFromRecall(seed) {
  if (!seed) return false;
  const direct = trimLower(getByPath(seed.seed_data, ['suppression_flags', 'exclude_from_recall']));
  const derived = trimLower(getByPath(seed.seed_data, ['derived', 'recall', 'suppression_flags', 'exclude_from_recall']));
  return direct === 'true' || derived === 'true';
}

function isDemoDomain(domain) {
  const d = trimLower(domain);
  if (!d) return false;
  return TEST_STORE_DOMAIN_PREFIXES.some((prefix) => d.startsWith(prefix));
}

function buildSeedSearchText(seed) {
  if (typeof seed.search_text === 'string' && seed.search_text.trim()) {
    return seed.search_text.toLowerCase();
  }
  const sd = isPlainObject(seed.seed_data) ? seed.seed_data : {};
  const snap = isPlainObject(sd.snapshot) ? sd.snapshot : {};
  return [
    seed.title,
    seed.brand || sd.brand || snap.brand || sd.vendor || snap.vendor,
    sd.product_type || snap.product_type,
    sd.category || snap.category,
    sd.description || snap.description,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n')
    .toLowerCase();
}

function extractOfferPrice(offer) {
  const eff = offer.merchant_effective_price != null ? Number(offer.merchant_effective_price) : NaN;
  if (Number.isFinite(eff)) return eff;
  const list = offer.list_price != null ? Number(offer.list_price) : NaN;
  if (Number.isFinite(list)) return list;
  const flat = offer.price != null ? Number(offer.price) : NaN;
  return Number.isFinite(flat) ? flat : NaN;
}

function normalizeFixtureOffers(row) {
  if (Array.isArray(row.offers) && row.offers.length > 0) {
    return row.offers.map((o, idx) => ({
      offer_id: o.offer_id || `${row.product_key}_offer_${idx}`,
      source_variant_id: o.source_variant_id ?? row.source_variant_id ?? null,
      suppressed_at: o.suppressed_at ?? null,
      suppression_reason: o.suppression_reason ?? null,
      sku_suppressed_at: o.sku_suppressed_at ?? null,
      sku_suppression_reason: o.sku_suppression_reason ?? null,
      merchant_id: o.merchant_id ?? row.merchant_id,
      sku_product_key: o.sku_product_key ?? row.product_key,
      sku_merchant_id: o.sku_merchant_id ?? row.merchant_id,
      currency: o.currency ?? row.currency ?? null,
      market: o.market ?? null,
      list_price: o.list_price ?? o.price ?? null,
      merchant_effective_price: o.merchant_effective_price ?? null,
      availability: o.availability ?? row.availability ?? 'in_stock',
      inventory_quantity: o.inventory_quantity !== undefined ? o.inventory_quantity : (row.inventory_quantity ?? null),
      source_system: o.source_system ?? row.source_system ?? null,
    }));
  }
  return [{
    offer_id: `${row.product_key}_offer_0`,
    source_variant_id: row.source_variant_id ?? null,
    suppressed_at: null,
    currency: row.currency ?? null,
    market: row.offer_market ?? null,
    list_price: row.price ?? null,
    merchant_effective_price: row.merchant_effective_price ?? null,
    availability: row.availability ?? 'in_stock',
    inventory_quantity: row.inventory_quantity !== undefined ? row.inventory_quantity : 10,
    source_system: row.source_system ?? null,
  }];
}

function extractCatalogPredicates(sql, params) {
  const whereMatch = sql.match(/\)\s+offer\s+WHERE\s+([\s\S]*?)\s+AND\s+p\.suppressed_at\s+IS\s+NULL/i);
  if (!whereMatch) {
    throw new Error('catalogNameSearchEval: unrecognized catalog_products WHERE clause shape');
  }
  // The structured reader can apply one required NFKC title measurement
  // after the LIKE expression and before the same candidate limit.
  const measureSuffix = /\s+AND strpos\(normalize\(p\.title, NFKC\), \$(\d+)::text\) > 0$/i;
  const measure = whereMatch[1].match(measureSuffix);
  const native = sql.match(/AND p\.suppression_reason IS NULL\s+AND \((.+?) OR p\.title COLLATE "C" !~ /);
  const nativePred = native ? compileLikeExpr(native[1], params) : null;
  const headPred = compileLikeExpr(whereMatch[1].replace(measureSuffix, ''), params);

  const currencyMatch = sql.match(/upper\(trim\(coalesce\(o\.currency,\s*''\)\)\)\s*=\s*\$(\d+)/i);
  const marketsMatch = sql.match(/upper\(trim\(o\.market\)\)\s*=\s*ANY\(\$(\d+)::text\[\]\)/i);
  const minMatch = sql.match(/COALESCE\(o\.merchant_effective_price,\s*o\.list_price\)\s*>=\s*\$(\d+)/i);
  const maxMatch = sql.match(/COALESCE\(o\.merchant_effective_price,\s*o\.list_price\)\s*<=\s*\$(\d+)/i);
  const merchantMatch = sql.match(/AND\s+p\.merchant_id\s*=\s*\$(\d+)/i);
  const limitMatch = sql.match(/\bLIMIT\s+\$(\d+)/i);
  if (!currencyMatch || !marketsMatch || !limitMatch) {
    throw new Error('catalogNameSearchEval: missing required catalog_products SQL binds');
  }

  return {
    headPred,
    nativePred,
    requiredMeasure: measure ? String(bindValue(params, measure[1])) : null,
    currency: trimUpper(bindValue(params, currencyMatch[1])),
    markets: (bindValue(params, marketsMatch[1]) || []).map(trimUpper),
    priceMin: minMatch ? Number(bindValue(params, minMatch[1])) : null,
    priceMax: maxMatch ? Number(bindValue(params, maxMatch[1])) : null,
    inStockOnly: /END\)\s+IS\s+TRUE/i.test(sql),
    merchantId: merchantMatch ? String(bindValue(params, merchantMatch[1])) : null,
    limit: Number(bindValue(params, limitMatch[1])),
    seedCurrencyGuardEnabled: /bool_and\(/i.test(sql),
  };
}

function extractSeedPredicates(sql, params) {
  const whereMatch = sql.match(/\beps\.status\s*=\s*'active'\s+AND\s+([\s\S]*?)\s+AND\s+upper\(trim\(coalesce\(eps\.market,\s*''\)\)\)\s*=\s*ANY\(\$(\d+)::text\[\]\)/i);
  if (!whereMatch) {
    throw new Error('catalogNameSearchEval: unrecognized external_product_seeds WHERE clause shape');
  }
  const headPred = compileLikeExpr(whereMatch[1], params);
  const markets = (bindValue(params, whereMatch[2]) || []).map(trimUpper);

  // Currency can be checked outside the subquery that filters markets and links.
  const measure = sql.match(/strpos\(normalize\(eps\.title, NFKC\), \$(\d+)::text\) > 0/i);
  const currencyExpression = seedCurrencySql('eps');
  const currencyAt = sql.lastIndexOf(currencyExpression);
  const currencyMatch = currencyAt < 0 ? null
    : sql.slice(currencyAt + currencyExpression.length).match(/^\s*=\s*\$(\d+)\b/);
  const minMatch = sql.match(/numeric\s+END\)\s*>=\s*\$(\d+)/i);
  const maxMatch = sql.match(/numeric\s+END\)\s*<=\s*\$(\d+)/i);
  const limitMatch = sql.match(/\bLIMIT\s+\$(\d+)/i);
  if (!currencyMatch || !limitMatch) {
    throw new Error('catalogNameSearchEval: missing required external_product_seeds SQL binds');
  }

  return {
    headPred,
    requiredMeasure: measure ? String(bindValue(params, measure[1])) : null,
    markets,
    currency: trimUpper(bindValue(params, currencyMatch[1])),
    priceMin: minMatch ? Number(bindValue(params, minMatch[1])) : null,
    priceMax: maxMatch ? Number(bindValue(params, maxMatch[1])) : null,
    inStockOnly: /IN\s*\('instock',\s*'available',\s*'true'\)/i.test(sql),
    limit: Number(bindValue(params, limitMatch[1])),
  };
}

/**
 * Create an in-memory `queryWithBudget` SQL simulator over a fixture corpus.
 * Faithfully mirrors `catalogNameSearch.js` SQL filters so traps, unlinked seeds,
 * currency guards, market scopes, and suppression rules are genuinely exercised.
 */
function createInMemoryQueryWithBudget(corpus = {}) {
  const catalogProducts = Array.isArray(corpus.catalog_products) ? corpus.catalog_products : [];
  const externalSeeds = Array.isArray(corpus.external_product_seeds) ? corpus.external_product_seeds : [];

  const liveCatalogByKey = new Set();
  const liveCatalogBySourceId = new Set();
  for (const p of catalogProducts) {
    if (p.suppressed_at != null) continue;
    if (p.product_key) liveCatalogByKey.add(p.product_key);
    if (p.source_product_id) liveCatalogBySourceId.add(p.source_product_id);
  }

  const seedsByExternalId = new Map();
  const activeSeedsByAttachedKey = new Map();
  for (const s of externalSeeds) {
    if (s.external_product_id) {
      const list = seedsByExternalId.get(s.external_product_id) || [];
      list.push(s);
      seedsByExternalId.set(s.external_product_id, list);
    }
    if (s.attached_product_key && trimLower(s.status || 'active') === 'active') {
      const list = activeSeedsByAttachedKey.get(s.attached_product_key) || [];
      list.push(s);
      activeSeedsByAttachedKey.set(s.attached_product_key, list);
    }
  }

  function passesSeedProjectedCurrencyGuard(offer, productKey, currency, enabled) {
    if (!enabled) return true;
    const srcSys = String(offer.source_system || '');
    if (!PROJECTED_SOURCE_SET.has(srcSys)) return true;
    const attached = activeSeedsByAttachedKey.get(productKey) || [];
    if (attached.length === 0) return false;
    return attached.every((s) => computeSeedCurrency(s) === currency);
  }

  function queryCatalog(sql, params) {
    const f = extractCatalogPredicates(sql, params);
    const results = [];

    for (const p of catalogProducts) {
      if (results.length >= f.limit) break;
      const nameNorm = String(p.name_norm || foldNameText(p.title || '')).toLowerCase();
      if (!f.headPred(nameNorm)) continue;
      if (f.nativePred && !f.nativePred(nameNorm) && /[㐀-䶿一-鿿ぁ-ゖァ-ヺ가-힣]/u.test(p.title)) continue;
      if (f.requiredMeasure && !String(p.title || '').normalize('NFKC').includes(f.requiredMeasure)) continue;
      if (p.suppressed_at != null || p.suppression_reason != null) continue;
      if (p.platform === 'shopify' && p.sync_status === null) continue;
      if (trimLower(p.sync_status || 'live') !== 'live') continue;
      if (p.serving_eligible === false) continue;

      if (isTestMerchantId(p.merchant_id) || isDemoDomain(p.source_domain)) continue;
      const merchStatus = trimLower(p.merchant_status || 'active');
      if (merchStatus !== 'active' && merchStatus !== 'observed') continue;
      if (f.merchantId && String(p.merchant_id || '') !== f.merchantId) continue;

      if (trimLower(p.platform) === 'external_seed') {
        if (isSourceUnavailableObject(p.product_payload)) continue;
        const linkedSeeds = seedsByExternalId.get(p.source_product_id) || [];
        if (linkedSeeds.some(isSeedUnavailable)) continue;
        const recallMarket = trimUpper(p.recall_market) || null;
        const marketOk = !recallMarket
          || f.markets.includes(recallMarket)
          || linkedSeeds.some((s) => f.markets.includes(trimUpper(s.market)));
        if (!marketOk) continue;
      }

      const pinnedMatch = /[?&]variant=([^&#]+)/.exec(String(p.canonical_url || ''));
      const pinnedVid = pinnedMatch ? pinnedMatch[1].trim() : null;
      if (/[?&]selling_plan=|[?&]variant=([&#]|$)|[?&]variant=[^&#]+.*[?&]variant=/.test(String(p.canonical_url || ''))) {
        continue;
      }

      const candidateOffers = [];
      for (const o of normalizeFixtureOffers(p)) {
        if (o.suppressed_at != null || o.suppression_reason != null ||
            o.sku_suppressed_at != null || o.sku_suppression_reason != null) continue;
        if (p.platform === 'shopify' && ((o.merchant_id && o.merchant_id !== p.merchant_id) ||
            (o.sku_product_key && o.sku_product_key !== p.product_key) ||
            (o.sku_merchant_id && o.sku_merchant_id !== p.merchant_id))) continue;
        if (pinnedVid) {
          const normSkuVid = String(o.source_variant_id || '').replace(/^gid:\/\/shopify\/ProductVariant\//, '').trim();
          if (!normSkuVid || normSkuVid !== pinnedVid) continue;
        }
        const effPrice = extractOfferPrice(o);
        if (!Number.isFinite(effPrice) || effPrice <= 0) continue;
        if (trimUpper(o.currency) !== f.currency) continue;
        const oMarket = trimUpper(o.market) || null;
        if (oMarket && !f.markets.includes(oMarket)) continue;
        if (f.priceMin != null && effPrice < f.priceMin) continue;
        if (f.priceMax != null && effPrice > f.priceMax) continue;
        if (!passesSeedProjectedCurrencyGuard(o, p.product_key, f.currency, f.seedCurrencyGuardEnabled)) continue;

        const avNorm = normAvail(o.availability);
        if (f.inStockOnly) {
          let isInStock = null;
          if (OOS_NORM_SET.has(avNorm)) isInStock = false;
          else if (o.inventory_quantity !== null && o.inventory_quantity !== undefined) isInStock = Number(o.inventory_quantity) > 0;
          else if (IN_STOCK_NORM_SET.has(avNorm)) isInStock = true;
          if (isInStock !== true) continue;
        }

        const availTier = isUnavailableAvailabilityText(o.availability) ? 1 : 0;
        candidateOffers.push({ ...o, effPrice, availTier });
      }

      if (candidateOffers.length === 0) continue;
      candidateOffers.sort((a, b) => {
        if (a.availTier !== b.availTier) return a.availTier - b.availTier;
        if (a.effPrice !== b.effPrice) return a.effPrice - b.effPrice;
        return String(a.offer_id).localeCompare(String(b.offer_id));
      });
      const best = candidateOffers[0];

      results.push({
        merchant_id: p.merchant_id || null,
        merchant_name: p.merchant_name || null,
        product_key: p.product_key,
        platform: p.platform || null,
        source_product_id: p.source_product_id || null,
        source_domain: p.source_domain || null,
        title: p.title,
        brand: p.brand || null,
        product_type: p.product_type || null,
        category: p.category || null,
        category_path: p.category_path || null,
        canonical_url: p.canonical_url || null,
        pivota_canonical_url: p.pivota_canonical_url || null,
        pivota_signature_id: p.pivota_signature_id || null,
        offer_id: best.offer_id || null,
        sku_key: best.sku_key || p.sku_key || null,
        offer_market: trimUpper(best.market) || null,
        source_variant_id: best.source_variant_id || null,
        image_url: p.image_url || null,
        catalog_track: p.catalog_track || null,
        source_system: p.source_system || null,
        name_norm: nameNorm,
        product_payload: p.product_payload || {},
        currency: trimUpper(best.currency),
        price: best.effPrice,
        availability: best.availability,
        inventory_quantity: best.inventory_quantity,
        availability_tier: best.availTier,
        source_table: 'catalog_products',
      });
    }

    return { rows: results };
  }

  function querySeeds(sql, params) {
    const f = extractSeedPredicates(sql, params);
    const results = [];

    for (const s of externalSeeds) {
      if (results.length >= f.limit) break;
      if (trimLower(s.status || 'active') !== 'active') continue;
      const searchText = buildSeedSearchText(s);
      if (!f.headPred(searchText)) continue;
      if (f.requiredMeasure && !String(s.title || '').normalize('NFKC').includes(f.requiredMeasure)) continue;
      if (!f.markets.includes(trimUpper(s.market))) continue;
      const currency = computeSeedCurrency(s);
      if (!currency || currency !== f.currency) continue;
      const price = parseSeedNumericPrice(s);
      if (price == null || price <= 0) continue;
      if (f.priceMin != null && price < f.priceMin) continue;
      if (f.priceMax != null && price > f.priceMax) continue;
      if (f.inStockOnly && !IN_STOCK_NORM_SET.has(normAvail(seedAvailabilityText(s)))) continue;
      if (isSeedExcludedFromRecall(s)) continue;
      if (isSeedUnavailable(s)) continue;
      if (s.attached_product_key && liveCatalogByKey.has(s.attached_product_key)) continue;
      if (s.external_product_id && liveCatalogBySourceId.has(s.external_product_id)) continue;

      results.push({
        id: String(s.id || s.external_product_id),
        external_product_id: s.external_product_id,
        title: s.title,
        domain: s.domain || null,
        canonical_url: s.canonical_url || null,
        destination_url: s.destination_url || null,
        image_url: s.image_url || null,
        price_amount: s.price_amount != null ? String(s.price_amount) : String(price),
        price_currency: s.price_currency || null,
        availability: s.availability || null,
        attached_product_key: s.attached_product_key || null,
        seed_data: isPlainObject(s.seed_data) ? s.seed_data : {},
        price,
        currency,
        source_table: 'external_product_seeds',
      });
    }

    return { rows: results };
  }

  return async function simulatedQueryWithBudget(sql, params = []) {
    if (sql.includes('FROM catalog_products p')) return queryCatalog(sql, params);
    if (sql.includes('FROM external_product_seeds eps')) return querySeeds(sql, params);
    throw new Error('catalogNameSearchEval: unexpected SQL query sent to in-memory simulator');
  };
}

/**
 * Wrap a live `queryWithBudget` function with a strict read-only SQL guard.
 */
function createReadOnlyQueryWrapper(liveQueryWithBudget) {
  if (typeof liveQueryWithBudget !== 'function') {
    throw new TypeError('createReadOnlyQueryWrapper requires a queryWithBudget function');
  }
  return async function readOnlyQueryWithBudget(sql, params, options) {
    const trimmed = String(sql || '').trim();
    if (!/^(?:SELECT|WITH)\b/i.test(trimmed)) {
      throw new Error('catalogNameSearchEval: live-db mode refused non-SELECT SQL');
    }
    if (MUTATING_SQL_RE.test(trimmed)) {
      throw new Error('catalogNameSearchEval: live-db mode refused SQL containing a mutating keyword');
    }
    return liveQueryWithBudget(sql, params, options);
  };
}

function readStep6Number(obj, camelKey, snakeKey, label) {
  const val = obj && obj[camelKey] !== undefined ? obj[camelKey] : (obj ? obj[snakeKey] : undefined);
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw new TypeError(`evaluateStep6ReplacementRule: missing numeric ${label} (${camelKey}/${snakeKey})`);
  }
  return num;
}

/**
 * Exact Step 6 numeric replacement rule from `release-coordination/beauty-path-or-not-1225/README.md`:
 *   - Standard arm:   `good3Plus >= baselineGood && wrongShare <= baselineWrong + 0.03`
 *   - High-recall arm: `good3Plus >= baselineGood + 10 && wrongShare <= baselineWrong + 0.10`
 * Default baseline: A today = `49/100` searches with 3+ right, `46%` wrong share (`0.46`).
 */
function evaluateStep6ReplacementRule({ candidate, baseline = DEFAULT_STEP6_BASELINE } = {}) {
  const baselineGood = readStep6Number(baseline, 'searchesWith3PlusRight', 'searches_with_3plus_right', 'baseline.searchesWith3PlusRight');
  const baselineWrong = readStep6Number(baseline, 'wrongShare', 'wrong_share', 'baseline.wrongShare');
  const candidateGood = readStep6Number(candidate, 'searchesWith3PlusRight', 'searches_with_3plus_right', 'candidate.searchesWith3PlusRight');
  const candidateWrong = readStep6Number(candidate, 'wrongShare', 'wrong_share', 'candidate.wrongShare');

  if (baselineWrong < 0 || baselineWrong > 1 || candidateWrong < 0 || candidateWrong > 1) {
    throw new RangeError('evaluateStep6ReplacementRule: wrongShare must be within [0, 1]');
  }

  const standardMaxWrong = roundTo(baselineWrong + 0.03, 6);
  const highRecallMinGood = baselineGood + 10;
  const highRecallMaxWrong = roundTo(baselineWrong + 0.10, 6);

  const standardArmPassed = candidateGood >= baselineGood && candidateWrong <= standardMaxWrong + FLOAT_EPS;
  const highRecallArmPassed = candidateGood >= highRecallMinGood && candidateWrong <= highRecallMaxWrong + FLOAT_EPS;
  const passed = standardArmPassed || highRecallArmPassed;
  const matchedArm = standardArmPassed ? 'standard' : (highRecallArmPassed ? 'high_recall' : null);

  const deltaGood = candidateGood - baselineGood;
  const deltaWrong = roundTo(candidateWrong - baselineWrong, 6);
  const reasons = [];
  if (standardArmPassed) {
    reasons.push(`passed standard arm: 3+_right ${candidateGood} >= ${baselineGood} and wrong_share ${(candidateWrong * 100).toFixed(2)}% <= ${(standardMaxWrong * 100).toFixed(2)}%`);
  } else if (highRecallArmPassed) {
    reasons.push(`passed high_recall arm: 3+_right ${candidateGood} >= ${highRecallMinGood} and wrong_share ${(candidateWrong * 100).toFixed(2)}% <= ${(highRecallMaxWrong * 100).toFixed(2)}%`);
  } else {
    if (candidateGood < baselineGood) {
      reasons.push(`standard arm failed: 3+_right ${candidateGood} < ${baselineGood}`);
    } else {
      reasons.push(`standard arm failed: wrong_share ${(candidateWrong * 100).toFixed(2)}% > ${(standardMaxWrong * 100).toFixed(2)}%`);
    }
    if (candidateGood < highRecallMinGood) {
      reasons.push(`high_recall arm failed: 3+_right ${candidateGood} < ${highRecallMinGood}`);
    } else {
      reasons.push(`high_recall arm failed: wrong_share ${(candidateWrong * 100).toFixed(2)}% > ${(highRecallMaxWrong * 100).toFixed(2)}%`);
    }
  }

  return {
    passed,
    matched_arm: matchedArm,
    baseline: {
      searches_with_3plus_right: baselineGood,
      wrong_share: baselineWrong,
    },
    candidate: {
      searches_with_3plus_right: candidateGood,
      wrong_share: candidateWrong,
    },
    thresholds: {
      standard: {
        min_searches_with_3plus_right: baselineGood,
        max_wrong_share: standardMaxWrong,
      },
      high_recall: {
        min_searches_with_3plus_right: highRecallMinGood,
        max_wrong_share: highRecallMaxWrong,
      },
    },
    delta: {
      searches_with_3plus_right: deltaGood,
      wrong_share: deltaWrong,
    },
    reasons,
    unseen_confirmation_required: true,
  };
}

function countConnectedStoreOrderingViolations(products, parsedQuery) {
  if (!parsedQuery || products.length < 2) return 0;
  let violations = 0;
  const annotated = products.map((card) => {
    const match = computeNameMatch(
      {
        source_table: card.source_table,
        title: card.title,
        brand: card.brand,
        name_norm: card.name_norm,
      },
      parsedQuery,
    );
    const connected = card.is_connected_store === true || isConnectedStoreRow(card);
    return {
      exact: Boolean(match ? match.exact : card.name_match?.exact),
      modifierScore: match ? match.modifier_score : 0,
      connected,
    };
  });

  for (let i = 0; i < annotated.length; i += 1) {
    for (let j = i + 1; j < annotated.length; j += 1) {
      const a = annotated[i];
      const b = annotated[j];
      if (a.exact === b.exact && a.modifierScore === b.modifierScore && a.connected && !b.connected) {
        violations += 1;
      }
    }
  }
  return violations;
}

function countDuplicatePageViolations(products) {
  const seen = new Set();
  let violations = 0;
  for (const card of products) {
    const key = pageKeyOf(card.product_url) || pageKeyOf(card.canonical_url);
    if (!key) continue;
    if (seen.has(key)) violations += 1;
    else seen.add(key);
  }
  return violations;
}

function countMarketCurrencyViolations(products, expectedCurrency) {
  if (!expectedCurrency) return 0;
  let violations = 0;
  for (const card of products) {
    if (trimUpper(card.currency) !== expectedCurrency) violations += 1;
  }
  return violations;
}

function emptyBucket() {
  return {
    searches_total: 0,
    searches_with_3plus_right: 0,
    searches_with_1plus_right: 0,
    empty_pages: 0,
    right_products: 0,
    shown_products: 0,
    wrong_products: 0,
    wrong_share: 0,
    exact_queries_total: 0,
    exact_top1_hits: 0,
    exact_top3_hits: 0,
    exact_top10_hits: 0,
    seed_only_exact_total: 0,
    seed_only_exact_top1_hits: 0,
    seed_only_exact_top3_hits: 0,
    seed_only_exact_top10_hits: 0,
    trap_leak_count: 0,
    description_trap_leaks: 0,
    retinoid_exclusion_leaks: 0,
    accessory_trap_leaks: 0,
    negated_title_trap_leaks: 0,
    connected_store_ordering_violations: 0,
    duplicate_page_violations: 0,
    market_currency_violations: 0,
    degraded_queries: 0,
  };
}

function finalizeBucket(bucket) {
  const wrongProducts = bucket.shown_products - bucket.right_products;
  return {
    ...bucket,
    wrong_products: wrongProducts,
    wrong_share: bucket.shown_products > 0 ? roundTo(wrongProducts / bucket.shown_products, 6) : 0,
    exact_top1_rate: bucket.exact_queries_total > 0 ? roundTo(bucket.exact_top1_hits / bucket.exact_queries_total, 6) : null,
    exact_top3_rate: bucket.exact_queries_total > 0 ? roundTo(bucket.exact_top3_hits / bucket.exact_queries_total, 6) : null,
    seed_only_exact_top3_rate: bucket.seed_only_exact_total > 0
      ? roundTo(bucket.seed_only_exact_top3_hits / bucket.seed_only_exact_total, 6)
      : null,
  };
}

function addQueryOutcome(bucket, outcome) {
  bucket.searches_total += 1;
  if (outcome.degraded) bucket.degraded_queries += 1;
  if (outcome.shown_count === 0) bucket.empty_pages += 1;
  if (outcome.right_count >= 1) bucket.searches_with_1plus_right += 1;
  if (outcome.right_count >= 3) bucket.searches_with_3plus_right += 1;
  bucket.right_products += outcome.right_count;
  bucket.shown_products += outcome.shown_count;
  if (outcome.is_exact) {
    bucket.exact_queries_total += 1;
    if (outcome.exact_top1) bucket.exact_top1_hits += 1;
    if (outcome.exact_top3) bucket.exact_top3_hits += 1;
    if (outcome.exact_top10) bucket.exact_top10_hits += 1;
    if (outcome.seed_only) {
      bucket.seed_only_exact_total += 1;
      if (outcome.exact_top1) bucket.seed_only_exact_top1_hits += 1;
      if (outcome.exact_top3) bucket.seed_only_exact_top3_hits += 1;
      if (outcome.exact_top10) bucket.seed_only_exact_top10_hits += 1;
    }
  }
  bucket.trap_leak_count += outcome.trap_leaks.length;
  bucket.description_trap_leaks += outcome.trap_kind_counts.description_trap;
  bucket.retinoid_exclusion_leaks += outcome.trap_kind_counts.retinoid_exclusion;
  bucket.accessory_trap_leaks += outcome.trap_kind_counts.accessory_trap;
  bucket.negated_title_trap_leaks += outcome.trap_kind_counts.negated_title_trap;
  bucket.connected_store_ordering_violations += outcome.connected_store_ordering_violations;
  bucket.duplicate_page_violations += outcome.duplicate_page_violations;
  bucket.market_currency_violations += outcome.market_currency_violations;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function evaluateSuiteThresholds(suiteName, metrics, customThresholds = null) {
  const spec = customThresholds || DEFAULT_THRESHOLDS[suiteName];
  if (!spec) return { passed: true, failures: [], step6: null };
  const failures = [];
  let step6 = null;

  if (spec.checkStep6Rule) {
    step6 = evaluateStep6ReplacementRule({ candidate: metrics, baseline: DEFAULT_STEP6_BASELINE });
    if (!step6.passed) failures.push(`step6_rule_failed: ${step6.reasons.join('; ')}`);
  }
  if (spec.minExactTop1Rate != null && metrics.exact_queries_total > 0 && metrics.exact_top1_rate < spec.minExactTop1Rate) {
    failures.push(`exact_top1_rate ${metrics.exact_top1_rate} < ${spec.minExactTop1Rate}`);
  }
  if (spec.minExactTop3Rate != null && metrics.exact_queries_total > 0 && metrics.exact_top3_rate < spec.minExactTop3Rate) {
    failures.push(`exact_top3_rate ${metrics.exact_top3_rate} < ${spec.minExactTop3Rate}`);
  }
  if (spec.minSeedOnlyExactCount != null && metrics.seed_only_exact_total < spec.minSeedOnlyExactCount) {
    failures.push(`seed_only_exact_total ${metrics.seed_only_exact_total} < ${spec.minSeedOnlyExactCount}`);
  }
  if (spec.minSeedOnlyExactTop3Rate != null && metrics.seed_only_exact_total > 0 && metrics.seed_only_exact_top3_rate < spec.minSeedOnlyExactTop3Rate) {
    failures.push(`seed_only_exact_top3_rate ${metrics.seed_only_exact_top3_rate} < ${spec.minSeedOnlyExactTop3Rate}`);
  }
  const zeroMaxChecks = [
    ['maxTrapLeakCount', 'trap_leak_count'],
    ['maxDescriptionTrapLeaks', 'description_trap_leaks'],
    ['maxRetinoidExclusionLeaks', 'retinoid_exclusion_leaks'],
    ['maxConnectedStoreOrderingViolations', 'connected_store_ordering_violations'],
    ['maxDuplicatePageViolations', 'duplicate_page_violations'],
    ['maxMarketCurrencyViolations', 'market_currency_violations'],
    ['maxDegradedQueries', 'degraded_queries'],
  ];
  for (const [limitKey, metricKey] of zeroMaxChecks) {
    if (spec[limitKey] != null && metrics[metricKey] > spec[limitKey]) {
      failures.push(`${metricKey} ${metrics[metricKey]} > ${spec[limitKey]}`);
    }
  }
  return { passed: failures.length === 0, failures, step6 };
}

/**
 * Evaluate `searchCatalogByName` over a fixture corpus or opt-in read-only live DB.
 */
async function runCatalogNameSearchEval(options = {}) {
  const {
    fixture,
    suite = 'all',
    topK = DEFAULT_TOP_K,
    queryWithBudget = null,
    liveDb = false,
    env = {},
    budgetMs = 1500,
    thresholds = null,
  } = options;

  if (!fixture || !isPlainObject(fixture) || !isPlainObject(fixture.suites)) {
    throw new TypeError('runCatalogNameSearchEval: fixture.suites is required');
  }
  const selectedSuites = suite === 'all' ? SUITE_NAMES.filter((name) => Array.isArray(fixture.suites[name])) : [suite];
  if (selectedSuites.length === 0 || selectedSuites.some((name) => !Array.isArray(fixture.suites[name]))) {
    throw new RangeError(`runCatalogNameSearchEval: unknown or empty suite '${suite}'`);
  }

  const effectiveQueryWithBudget = liveDb
    ? createReadOnlyQueryWrapper(queryWithBudget)
    : (queryWithBudget || createInMemoryQueryWithBudget(fixture.corpus || {}));
  const now = liveDb ? Date.now : () => 0;

  const suitesReport = {};
  const thresholdReport = {};
  let allThresholdsPassed = true;

  for (const suiteName of selectedSuites) {
    const queries = fixture.suites[suiteName];
    const overallBucket = emptyBucket();
    const verticalBuckets = {};
    const failures = [];
    const latencies = [];

    for (const q of queries) {
      const market = q.market || 'US';
      const expectedCurrency = liveDb ? resolveServingCurrency(market, env) : (q.expected_currency || resolveServingCurrency(market, env));
      const input = {
        query: q.query,
        market,
        page: 1,
        page_size: topK,
        budgetMs,
        ...(q.price_min != null ? { price_min: q.price_min } : {}),
        ...(q.price_max != null ? { price_max: q.price_max } : {}),
        ...(q.in_stock_only === true ? { in_stock_only: true } : {}),
        ...(q.merchant_id ? { merchant_id: q.merchant_id } : {}),
      };

      const evalEnv = { ...(env || {}), NAME_SEARCH_LIVE_PRICE_ENABLED: '0' };
      const res = await searchCatalogByName(input, {
        queryWithBudget: effectiveQueryWithBudget,
        env: evalEnv,
        overlayLivePrices: async (payload) => payload,
        now,
      });
      const products = Array.isArray(res.products) ? res.products.slice(0, topK) : [];
      const servedIds = products.map((p) => p.product_id);
      const degraded =
        res.success === false ||
        res.empty_reason === 'upstream_degraded' ||
        res.metadata?.primary_recall_degraded === true ||
        res.metadata?.partial === true ||
        Boolean(res.metadata?.degraded_reason);
      if (liveDb) latencies.push(Number(res.metadata?.name_search?.latency_ms || 0));

      const relevantSet = new Set(Array.isArray(q.relevant_ids) ? q.relevant_ids : []);
      const trapSet = new Set(Array.isArray(q.trap_ids) ? q.trap_ids : []);
      const trapReasons = isPlainObject(q.trap_reasons) ? q.trap_reasons : {};
      const exactSet = new Set(Array.isArray(q.expected_exact_ids) ? q.expected_exact_ids : []);

      const rightCount = liveDb ? 0 : servedIds.filter((id) => relevantSet.has(id)).length;
      const trapLeaks = liveDb ? [] : servedIds.filter((id) => trapSet.has(id));
      const trapKindCounts = {
        description_trap: 0,
        retinoid_exclusion: 0,
        accessory_trap: 0,
        negated_title_trap: 0,
      };
      for (const id of trapLeaks) {
        const kind = trapReasons[id];
        if (kind && Object.prototype.hasOwnProperty.call(trapKindCounts, kind)) {
          trapKindCounts[kind] += 1;
        }
      }

      const isExact = !liveDb && exactSet.size > 0;
      const exactTop1 = isExact && servedIds.length >= 1 && exactSet.has(servedIds[0]);
      const exactTop3 = isExact && servedIds.slice(0, 3).some((id) => exactSet.has(id));
      const exactTop10 = isExact && servedIds.some((id) => exactSet.has(id));

      const parsedQuery = parseNameSearchQuery(q.query);
      const orderingViolations = countConnectedStoreOrderingViolations(products, parsedQuery);
      const duplicateViolations = countDuplicatePageViolations(products);
      const currencyViolations = countMarketCurrencyViolations(products, expectedCurrency);

      const outcome = {
        id: q.id,
        query: q.query,
        vertical: q.vertical || 'unknown',
        degraded,
        shown_count: products.length,
        right_count: rightCount,
        trap_leaks: trapLeaks,
        trap_kind_counts: trapKindCounts,
        is_exact: isExact,
        seed_only: q.seed_only === true,
        exact_top1: exactTop1,
        exact_top3: exactTop3,
        exact_top10: exactTop10,
        connected_store_ordering_violations: orderingViolations,
        duplicate_page_violations: duplicateViolations,
        market_currency_violations: currencyViolations,
      };

      addQueryOutcome(overallBucket, outcome);
      if (!verticalBuckets[outcome.vertical]) verticalBuckets[outcome.vertical] = emptyBucket();
      addQueryOutcome(verticalBuckets[outcome.vertical], outcome);

      const hasFailure = degraded
        || trapLeaks.length > 0
        || orderingViolations > 0
        || duplicateViolations > 0
        || currencyViolations > 0
        || (isExact && !exactTop1);
      if (hasFailure) {
        failures.push({
          id: q.id,
          query: q.query,
          vertical: outcome.vertical,
          degraded,
          empty_reason: res.empty_reason || null,
          trap_leaks: trapLeaks,
          connected_store_ordering_violations: orderingViolations,
          duplicate_page_violations: duplicateViolations,
          market_currency_violations: currencyViolations,
          ...(isExact && !exactTop1 ? { expected_exact_ids: [...exactSet], top3_ids: servedIds.slice(0, 3) } : {}),
        });
      }
    }

    const metrics = finalizeBucket(overallBucket);
    const byVertical = {};
    for (const v of Object.keys(verticalBuckets).sort()) {
      byVertical[v] = finalizeBucket(verticalBuckets[v]);
    }
    const latencySummary = liveDb
      ? (() => {
          const sorted = [...latencies].sort((a, b) => a - b);
          return {
            p50_ms: percentile(sorted, 50),
            p95_ms: percentile(sorted, 95),
            max_ms: sorted.length ? sorted[sorted.length - 1] : 0,
          };
        })()
      : null;

    suitesReport[suiteName] = {
      ...metrics,
      by_vertical: byVertical,
      ...(latencySummary ? { latency: latencySummary } : {}),
      failures,
    };

    if (!liveDb) {
      const customSuiteThresholds = thresholds && thresholds[suiteName] ? thresholds[suiteName] : null;
      const check = evaluateSuiteThresholds(suiteName, metrics, customSuiteThresholds);
      thresholdReport[suiteName] = check;
      if (!check.passed) allThresholdsPassed = false;
    }
  }

  return {
    schema_version: fixture.schema_version || 'catalog_name_search_eval_v1',
    mode: liveDb ? 'live_db_read_only' : 'offline_fixture',
    top_k: topK,
    ...(liveDb ? { unlabeled_live_db: true } : {}),
    suites: suitesReport,
    ...(liveDb ? {} : {
      thresholds: {
        passed: allThresholdsPassed,
        suites: thresholdReport,
      },
    }),
  };
}

module.exports = {
  SUITE_NAMES,
  DEFAULT_TOP_K,
  DEFAULT_STEP6_BASELINE,
  DEFAULT_THRESHOLDS,
  createInMemoryQueryWithBudget,
  createReadOnlyQueryWrapper,
  countConnectedStoreOrderingViolations,
  countDuplicatePageViolations,
  countMarketCurrencyViolations,
  evaluateStep6ReplacementRule,
  evaluateSuiteThresholds,
  runCatalogNameSearchEval,
};
