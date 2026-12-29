'use strict';

// Single name-only catalog search (merchpaz_architecture_review_2026_12_25.md §Step 4 & §E.1).
//
// Reads:
//   1. `catalog_products` via its stored, trigram-indexed `name_norm` column
//   2. Unlinked `external_product_seeds` via indexed `search_text`, strictly post-verified
//      against the seed's actual `title`
//
// Core invariant:
//   The product head/thing asked for MUST appear in the product name/title. Other words
//   only affect ordering. Descriptions, `search_text`, and cross-sell copy NEVER decide
//   a match (e.g. "sunscreen without white cast" never matches a moisturizer whose
//   description says "wear under sunscreen without white cast").
//
// Sequential bounded DB reads (at most 2 queries, never wide parallel fan-out) respect
// `DB_POOL_MAX=6` and enforce wall-clock deadlines via `queryWithBudget`.

const { clearRead, eligibleRawRow, recoverableReadError } = require('./nameSearchReadProof');
const { queryWithBudget: defaultQueryWithBudget, isDbUnavailableError } = require('../db');
const { scrubQuery, hasProductWords, hasSensitiveCatalogText } = require('./catalogSearchQuery');
const { IDENTITY_ACCENTED, IDENTITY_FOLDED } = require('./canonicalSearchQualitySql');
const { activeCatalogProductSourceWhere, externalSeedUnavailableWhere } = require('./activeCatalogSourceSql');
const { OFFER_AVAILABILITY_TIER_SQL, isUnavailableAvailabilityText } = require('./offerAvailabilitySql');
const { seedCurrencySql, seedProjectedOfferCurrencyGuardSql } = require('./seedSearchOfferScope');
const { resolveServingCurrency } = require('./buyerMarket');
const { servedMarkets } = require('./servedMarkets');
const { extractExcludedStrictIngredientIds, excludeProductsNamingIngredients } = require('../findProductsMulti/strictIngredientQuery');

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const DEFAULT_BUDGET_MS = 1500;
const MIN_REMAINING_BUDGET_MS = 50;
const CANDIDATE_LIMIT_MULTIPLIER = 4;
const CANDIDATE_LIMIT_MIN = 40;
const CANDIDATE_LIMIT_MAX = 160;
const MAX_QUERY_WORDS = 24;
const UNPRICED_MARKET_REASON = 'buyer_market_has_no_pricing_currency';

const SMALL_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'is', 'are', 'be',
  'me', 'my', 'our', 'your', 'i', 'we', 'you', 'some', 'any', 'very', 'really', 'just',
  'please', 'pls', 'good', 'great', 'best', 'nice', 'top', 'popular', 'affordable', 'cheap',
  'find', 'show', 'give', 'get', 'buy', 'shop', 'search', 'looking', 'need', 'want',
  'recommend', 'suggest', 'products', 'product', 'items', 'item', 'something',
]);

const CLAUSE_SPLIT_WORDS = new Set(['for', 'with', 'under', 'below', 'over', 'around', 'from']);
const CONTAINER_WORDS = new Set(['set', 'sets', 'kit', 'kits', 'bundle', 'bundles', 'duo', 'trio', 'pack', 'packs', 'collection']);
const FREE_NOT_ABSENCE_RE = /^(?:shipping|delivery|returns?|gifts?|samples?|trials?|radicals?|sizes?)$/;
const CONFLICTING_NOUNS = Object.freeze([
  'remover', 'brush', 'sponge', 'puff', 'applicator', 'sharpener', 'curler', 'mirror',
  'pouch', 'bag', 'case', 'holder', 'stand', 'refill', 'tool', 'accessory',
]);

// Multi-word product heads where all words must appear in the product title
// (prevents "hand cream" from matching "Face Cream", or "nail polish set" from matching "Cuticle Oil Set").
const COMPOUND_HEADS = new Set([
  'lip gloss', 'lip balm', 'lip oil', 'lip liner', 'lip tint', 'lip stain', 'lip mask', 'lip scrub',
  'eye cream', 'eye serum', 'eye mask', 'eye shadow', 'eye liner', 'eye gel', 'eye patch',
  'hand cream', 'hand soap', 'hand wash', 'hand lotion', 'bar soap',
  'body wash', 'body lotion', 'body oil', 'body cream', 'body scrub', 'body mist', 'body butter', 'body bar',
  'face wash', 'face mask', 'face oil', 'face cream', 'face mist', 'face scrub', 'face primer',
  'hair mask', 'hair oil', 'hair spray', 'hair brush', 'hair gel', 'hair serum', 'hair milk', 'hair mist',
  'nail polish', 'nail oil', 'nail file', 'nail clipper', 'nail glue', 'nail serum',
  'sheet mask', 'clay mask', 'sleep mask', 'sleeping mask', 'peel pad', 'toner pad',
  'dry shampoo', 'leave in conditioner', 'curl cream', 'scalp serum', 'scalp scrub', 'scalp oil',
  'sun stick', 'sun cream', 'sun milk', 'sun fluid', 'sun gel', 'sun spray',
  'brow gel', 'brow pencil', 'brow pomade', 'setting spray', 'setting powder', 'pressed powder', 'loose powder',
  'cleansing balm', 'cleansing oil', 'cleansing gel', 'cleansing foam', 'cleansing water', 'micellar water',
  'makeup brush', 'makeup sponge', 'makeup remover', 'lash serum', 'lash glue', 'gloss bomb',
  'bath bomb', 'bath salt', 'bath oil', 'shave cream', 'shave oil', 'beard oil', 'beard balm',
  'eau de parfum', 'eau de toilette', 'water bottle', 'phone case', 'yoga mat', 'coffee maker', 'trash can',
]);

// Narrow spelling/surface synonyms used strictly for head verification (never loose category expansion).
const HEAD_SYNONYMS = Object.freeze({
  sunscreen: ['sunscreen', 'sunblock', 'sun screen', 'sun cream', 'sun stick', 'sun milk', 'sun fluid'],
  moisturizer: ['moisturizer', 'moisturiser'],
  cream: ['cream', 'creme'],
  eyeshadow: ['eyeshadow', 'eye shadow'],
  eyeliner: ['eyeliner', 'eye liner'],
  hairbrush: ['hairbrush', 'hair brush'],
  hairspray: ['hairspray', 'hair spray'],
  lipgloss: ['lipgloss', 'lip gloss'],
  shampoo: ['shampoo'],
});

const SPELLING_FOLD = Object.freeze({
  moisturiser: 'moisturizer',
  moisturisers: 'moisturizer',
  colour: 'color',
  colours: 'color',
  odour: 'odor',
  flavour: 'flavor',
  travelling: 'traveling',
  creme: 'cream',
});

const NEGATED_TITLE_BEFORE_RE = /(?:^| )(?:no|non|zero|0|without|anti|free of|free from)(?: added)?$/;
const NEGATED_TITLE_AFTER_RE = /^ (?:free|less|proof|resistant|control|remover|alternatives?|substitutes?|replacements?)(?: |$)/;
const MEASURE_TOKEN_RE = /^(?:\d+(?:\.\d+)?(?:ml|l|g|kg|mg|oz|floz|cm|mm|in|inch|ft|pcs?|pk|ct)?|spf\d*|pa\+*)$/;
const PRODUCTS_SEGMENT_RE = /\/products\/([^/]+)\/?$/i;

function foldNameText(raw) {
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

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function finiteNonNegative(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function pageKeyOf(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  let u;
  try { u = new URL(value); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
  if (!host) return null;
  const nonDefaultPort = u.port && !((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80'))
    ? `:${u.port}`
    : '';
  let path = u.pathname.toLowerCase();
  const match = PRODUCTS_SEGMENT_RE.exec(path);
  path = match ? `/products/${match[1]}` : path.replace(/\/+$/, '');
  return `${host}${nonDefaultPort}${path}`;
}

function extractExcludedPhrases(rawQuery) {
  let text = ` ${String(rawQuery || '').normalize('NFKC').toLowerCase().replace(/[’']/g, '')} `;
  const excludedPhrases = [];
  const pushPhrase = (phrase) => {
    const norm = foldNameText(phrase);
    if (!norm || norm.length < 2) return;
    if (!excludedPhrases.includes(norm)) excludedPhrases.push(norm);
  };
  const takeWords = (raw) => {
    const words = foldNameText(raw).split(' ').filter(Boolean);
    if (!words.length) return null;
    // Stop at clause joiners or a trailing product noun after a single qualifier.
    const taken = [];
    for (let i = 0; i < Math.min(words.length, 3); i += 1) {
      const w = words[i];
      if (CLAUSE_SPLIT_WORDS.has(w) || SMALL_WORDS.has(w)) break;
      taken.push(w);
    }
    return taken.length ? taken.join(' ') : null;
  };

  // "<x>-free" / "<x> free" (ignoring "free shipping", "free gift", "free radical", etc.).
  text = text.replace(/\b([a-z][a-z0-9]{1,24})(?:\s*[-]\s*|\s+)free\b(?:\s+([a-z]+))?/gu, (full, term, next) => {
    if (next && FREE_NOT_ABSENCE_RE.test(next)) return full;
    if (SMALL_WORDS.has(term) || term === 'free') return full;
    pushPhrase(term);
    return next ? ` ${next} ` : ' ';
  });

  // "without <x>", "free of/from <x>", "no <x>" (never "no. 5" / "no 5" fragrance numbers).
  text = text.replace(/\b(?:without(?:\s+any)?|free\s+(?:of|from)|no(?:\s+added)?)\s+([a-z][a-z0-9]*(?:\s+[a-z][a-z0-9]*){0,2})/giu, (full, rest, offset) => {
    // Keep "no 5" / "no. 5" untouched — already blocked by [a-z] start, double-guard clause words.
    const phrase = takeWords(rest);
    if (!phrase || phrase === 'more' || phrase === 'added') return full;
    const before = text.slice(Math.max(0, offset - 6), offset);
    if (/\bwhy\s+$/.test(before)) return full;
    pushPhrase(phrase);
    const consumedWords = phrase.split(' ').length;
    const restWords = rest.trim().split(/\s+/);
    const leftover = restWords.slice(consumedWords).join(' ');
    return leftover ? ` ${leftover} ` : ' ';
  });

  // Strip stray conjunction/punctuation around removed clauses.
  const cleaned = text.replace(/[.,;:!?()[\]|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return { cleaned, excludedPhrases };
}

/**
 * Parse a scrubbed query into required product head terms, ordering modifiers, and exclusions.
 */
function parseNameSearchQuery(scrubbedText) {
  const raw = String(scrubbedText || '').trim();
  if (!raw) return null;
  const excludedIngredientIds = extractExcludedStrictIngredientIds(raw);
  const { cleaned, excludedPhrases } = extractExcludedPhrases(raw);
  const rawTokens = foldNameText(cleaned).split(' ').filter(Boolean).slice(0, MAX_QUERY_WORDS);
  if (!rawTokens.length) return null;

  // Split at the first clause word ("electric shaver for men", "serum with niacinamide")
  // so the product head comes from the left side while the right side only orders results.
  const splitIdx = rawTokens.findIndex((tok, i) => i > 0 && CLAUSE_SPLIT_WORDS.has(tok));
  const coreRaw = splitIdx > 0 ? rawTokens.slice(0, splitIdx) : rawTokens;
  const tailRaw = splitIdx > 0 ? rawTokens.slice(splitIdx + 1) : [];

  const isMeaningful = (tok, i, arr) => {
    if (SMALL_WORDS.has(tok) || CLAUSE_SPLIT_WORDS.has(tok)) return false;
    // Keep "vitamin c" / "vitamin e" / "no 5" letters when attached to vitamin/no.
    if (tok.length === 1) return /^(?:vitamin|vit|no)$/.test(arr[i - 1] || '');
    return true;
  };

  const coreTokens = coreRaw.filter(isMeaningful);
  const tailTokens = tailRaw.filter(isMeaningful);
  if (!coreTokens.length) return null;

  // Peel trailing measurement tokens ("sunscreen spf 50" -> head "sunscreen", modifiers ["spf", "50"]).
  const working = [...coreTokens];
  const peeledModifiers = [];
  while (working.length > 1) {
    const last = working[working.length - 1];
    const prev = working[working.length - 2];
    if (MEASURE_TOKEN_RE.test(last) || (prev === 'spf' && /^\d+$/.test(last))) {
      peeledModifiers.unshift(working.pop());
      continue;
    }
    break;
  }

  // Peel trailing container nouns ("nail polish set" -> head "nail polish", modifier "set").
  let requestedContainer = false;
  if (working.length > 1 && CONTAINER_WORDS.has(working[working.length - 1])) {
    peeledModifiers.unshift(working.pop());
    requestedContainer = true;
  }

  // Determine required head phrase (2-word compound when recognized, else single head noun).
  const workingSingular = working.map(singularize);
  let headCount = 1;
  if (workingSingular.length >= 3 && COMPOUND_HEADS.has(workingSingular.slice(-3).join(' '))) {
    headCount = 3;
  } else if (workingSingular.length >= 2 && COMPOUND_HEADS.has(workingSingular.slice(-2).join(' '))) {
    headCount = 2;
  }

  const headTerms = workingSingular.slice(-headCount);
  const headPhrase = headTerms.join(' ');
  const modifierTerms = [...new Set([
    ...working.slice(0, working.length - headCount),
    ...peeledModifiers,
    ...tailTokens,
  ].map(singularize))];
  const positiveTokens = [...new Set([...headTerms, ...modifierTerms])];
  const normalizedPositive = workingSingular.join(' ');

  // Build synonym alternatives for single-word heads (e.g. sunscreen -> sunblock / sun cream).
  const headAlternatives = headTerms.length === 1 && HEAD_SYNONYMS[headTerms[0]]
    ? HEAD_SYNONYMS[headTerms[0]]
    : [headPhrase];

  // Keep non-ingredient excluded phrases for title-level exclusion checks too.
  const allAskedTokens = new Set([...rawTokens.map(singularize), ...headTerms, ...modifierTerms]);
  return {
    normalizedFull: foldNameText(raw),
    normalizedPositive,
    headTerms,
    headPhrase,
    headAlternatives,
    modifierTerms,
    positiveTokens,
    requestedContainer,
    excludedPhrases,
    excludedIngredientIds,
    allowsConflictingNoun: (noun) => allAskedTokens.has(noun),
  };
}

function phrasePattern(phrase) {
  const words = String(phrase || '').split(' ').filter(Boolean).map((w) => {
    const base = escapeRegExp(singularize(w));
    return `${base}(?:e?s)?`;
  });
  return new RegExp(`(?:^| )${words.join(' ')}(?: |$)`);
}

function hasPhraseInNormalized(normText, phrase) {
  if (!normText || !phrase) return false;
  return phrasePattern(phrase).test(normText);
}

function hasPositiveExcludedPhrase(normTitle, excludedPhrase) {
  if (!normTitle || !excludedPhrase) return false;
  const words = excludedPhrase.split(' ').filter(Boolean).map((w) => `${escapeRegExp(singularize(w))}(?:e?s)?`);
  const re = new RegExp(`(?:^| )(${words.join(' ')})(?: |$)`, 'g');
  let match;
  while ((match = re.exec(normTitle)) !== null) {
    const innerStart = match.index + (match[0].startsWith(' ') ? 1 : 0);
    const innerEnd = innerStart + match[1].length;
    const before = normTitle.slice(0, innerStart).trimEnd();
    const after = normTitle.slice(innerEnd);
    if (!NEGATED_TITLE_BEFORE_RE.test(before) && !NEGATED_TITLE_AFTER_RE.test(after)) {
      return true;
    }
  }
  return false;
}

function matchesProductHead(normTitle, parsed) {
  if (!normTitle || !parsed) return null;
  if (parsed.headTerms.length === 1) {
    for (const alt of parsed.headAlternatives) {
      if (hasPhraseInNormalized(normTitle, alt)) return alt;
    }
    return null;
  }
  // Multi-word compound head: require EVERY word of the compound in the title
  // (e.g. "Gel Nail Polish Set" matches "nail polish"; "Cuticle Oil Set" does not).
  const ok = parsed.headTerms.every((term) => hasPhraseInNormalized(normTitle, term));
  return ok ? parsed.headPhrase : null;
}

function hasConflictingHeadNoun(normTitle, parsed) {
  for (const noun of CONFLICTING_NOUNS) {
    if (parsed.allowsConflictingNoun(noun)) continue;
    // "Brush-On" is an application style, not a brush tool.
    const check = noun === 'brush' ? normTitle.replace(/(?:^| )brush on(?: |$)/g, ' ') : normTitle;
    if (hasPhraseInNormalized(check, noun)) return true;
  }
  return false;
}

function isConnectedStoreRow(row) {
  if (!row || row.source_table === 'external_product_seeds') return false;
  const track = String(row.catalog_track || '').trim().toLowerCase();
  if (track === 'internal_merchant') return true;
  if (track) return false;
  if (String(row.platform || '').trim().toLowerCase() === 'external_seed') return false;
  if (String(row.source_system || '').trim().toLowerCase() === 'external_product_seeds_mirror_v1') return false;
  return Boolean(row.merchant_id);
}

function computeNameMatch(row, parsed) {
  const titleText = String(row.title || '').trim();
  const isCatalog = row.source_table === 'catalog_products';
  // External seeds are strictly post-verified against `title` ONLY so `search_text` / descriptions never match.
  const matchSource = titleText || (isCatalog ? String(row.name_norm || '') : '');
  const normTitle = foldNameText(matchSource);
  if (!normTitle) return null;

  const headMatched = matchesProductHead(normTitle, parsed);
  if (!headMatched) return null;
  if (hasConflictingHeadNoun(normTitle, parsed)) return null;

  // Reject any row whose title positively names a negated phrase ("white cast", "fragrance", "sulfate").
  for (const phrase of parsed.excludedPhrases) {
    if (hasPositiveExcludedPhrase(normTitle, phrase)) return null;
  }

  const normBrand = foldNameText(row.brand || '');
  const normWithBrand = normBrand ? `${normBrand} ${normTitle}` : normTitle;
  const exact = normTitle === parsed.normalizedPositive
    || normTitle === parsed.normalizedFull
    || normWithBrand === parsed.normalizedPositive
    || normWithBrand === parsed.normalizedFull;

  let modifierHits = 0;
  for (const mod of parsed.modifierTerms) {
    if (hasPhraseInNormalized(normTitle, mod) || (normBrand && hasPhraseInNormalized(normBrand, mod))) {
      modifierHits += 1;
    } else if (parsed.requestedContainer && CONTAINER_WORDS.has(mod) && [...CONTAINER_WORDS].some((c) => hasPhraseInNormalized(normTitle, c))) {
      modifierHits += 1;
    }
  }
  const hasFullPhrase = parsed.positiveTokens.length > 1 && hasPhraseInNormalized(normWithBrand, parsed.normalizedPositive);
  const modifierScore = modifierHits * 10 + (hasFullPhrase ? 5 : 0);
  const tier = exact ? 3 : (modifierHits === parsed.modifierTerms.length && parsed.modifierTerms.length > 0 ? 2 : 1);
  return {
    tier,
    exact,
    head_matched: headMatched,
    modifier_hits: modifierHits,
    modifier_total: parsed.modifierTerms.length,
    modifier_score: modifierScore,
  };
}

function buildCatalogProductsQuery(parsed, { markets, currency, merchantId, priceMin, priceMax, inStockOnly, candidateLimit }) {
  const params = [];
  const bind = (v) => { params.push(v); return `$${params.length}`; };
  const headClauses = parsed.headAlternatives.map((alt) => {
    const words = alt.split(' ').filter(Boolean);
    if (words.length === 1) return `p.name_norm LIKE ${bind(`%${escapeLike(singularize(words[0]))}%`)}`;
    return `(${words.map((w) => `p.name_norm LIKE ${bind(`%${escapeLike(singularize(w))}%`)}`).join(' AND ')})`;
  });
  const headSql = parsed.headTerms.length > 1
    ? `(${parsed.headTerms.map((t) => `p.name_norm LIKE ${bind(`%${escapeLike(singularize(t))}%`)}`).join(' AND ')})`
    : `(${headClauses.join(' OR ')})`;

  const marketsBind = bind(markets);
  const currencyBind = bind(currency);
  const limitBind = bind(candidateLimit);

  const offerFilters = [
    'o.suppressed_at IS NULL',
    'COALESCE(o.merchant_effective_price, o.list_price) > 0',
    `upper(trim(coalesce(o.currency, ''))) = ${currencyBind}`,
    `(nullif(upper(trim(coalesce(o.market, ''))), '') IS NULL OR upper(trim(o.market)) = ANY(${marketsBind}::text[]))`,
  ];
  if (priceMin != null) offerFilters.push(`COALESCE(o.merchant_effective_price, o.list_price) >= ${bind(priceMin)}`);
  if (priceMax != null) offerFilters.push(`COALESCE(o.merchant_effective_price, o.list_price) <= ${bind(priceMax)}`);
  if (inStockOnly) {
    const normAvail = "regexp_replace(lower(coalesce(o.availability, '')), '[^a-z0-9]', '', 'g')";
    offerFilters.push(`(CASE
      WHEN ${normAvail} IN ('outofstock', 'oos', 'soldout', 'unavailable', 'false', 'discontinued') THEN FALSE
      WHEN o.inventory_quantity IS NOT NULL THEN o.inventory_quantity > 0
      WHEN ${normAvail} IN ('instock', 'available', 'true') THEN TRUE
      ELSE NULL
    END) IS TRUE`);
  }
  const seedCurrencyGuard = seedProjectedOfferCurrencyGuardSql('o', 'p.product_key', { onlyCurrency: currencyBind });
  const offerWhereSql = `${offerFilters.join('\n          AND ')}${seedCurrencyGuard}`;
  const merchantClause = merchantId ? `AND p.merchant_id = ${bind(String(merchantId))}` : '';
  const marketWhere = `AND (
      COALESCE(p.platform, '') <> 'external_seed'
      OR (p.recall_market IS NULL OR upper(p.recall_market) = ANY(${marketsBind}::text[]))
      OR EXISTS (
        SELECT 1 FROM external_product_seeds eps_m
        WHERE eps_m.external_product_id = p.source_product_id
          AND upper(eps_m.market) = ANY(${marketsBind}::text[])
      )
    )`;

  const sql = `
    SELECT
      COALESCE(m.merchant_id, p.merchant_id) AS merchant_id,
      m.merchant_name,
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
        AND ${offerWhereSql}
      ORDER BY ${OFFER_AVAILABILITY_TIER_SQL},
               COALESCE(o.merchant_effective_price, o.list_price) ASC,
               o.offer_id ASC
      LIMIT 1
    ) offer
    WHERE ${headSql}
      AND p.suppressed_at IS NULL
      AND coalesce(p.sync_status, 'live') = 'live'
      AND ${activeCatalogProductSourceWhere('p', 'm')}
      ${externalSeedUnavailableWhere}
      ${merchantClause}
      ${marketWhere}
    LIMIT ${limitBind}
  `;
  return { sql, params };
}

function buildExternalSeedsQuery(parsed, { markets, currency, priceMin, priceMax, inStockOnly, candidateLimit }) {
  const params = [];
  const bind = (v) => { params.push(v); return `$${params.length}`; };
  const headClauses = parsed.headAlternatives.map((alt) => {
    const words = alt.split(' ').filter(Boolean);
    if (words.length === 1) return `eps.search_text LIKE ${bind(`%${escapeLike(singularize(words[0]))}%`)}`;
    return `(${words.map((w) => `eps.search_text LIKE ${bind(`%${escapeLike(singularize(w))}%`)}`).join(' AND ')})`;
  });
  const headSql = parsed.headTerms.length > 1
    ? `(${parsed.headTerms.map((t) => `eps.search_text LIKE ${bind(`%${escapeLike(singularize(t))}%`)}`).join(' AND ')})`
    : `(${headClauses.join(' OR ')})`;
  const marketsBind = bind(markets);
  const currencyBind = bind(currency);
  const limitBind = bind(candidateLimit);

  const rawPrice = "coalesce(nullif(trim(eps.price_amount::text), ''), nullif(trim(eps.seed_data->>'price_amount'), ''), nullif(trim(eps.seed_data#>>'{snapshot,price_amount}'), ''), '')";
  const numericPrice = `(CASE WHEN ${rawPrice} ~ '^[ ]*[0-9]+([.][0-9]+)?[ ]*$' THEN (${rawPrice})::numeric END)`;
  const extraClauses = [`${numericPrice} > 0`];
  if (priceMin != null) extraClauses.push(`${numericPrice} >= ${bind(priceMin)}`);
  if (priceMax != null) extraClauses.push(`${numericPrice} <= ${bind(priceMax)}`);
  if (inStockOnly) {
    const avail = "coalesce(nullif(trim(eps.availability), ''), nullif(trim(eps.seed_data->>'availability'), ''), nullif(trim(eps.seed_data#>>'{snapshot,availability}'), ''), '')";
    extraClauses.push(`regexp_replace(lower(${avail}), '[^a-z0-9]', '', 'g') IN ('instock', 'available', 'true')`);
  }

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
      eps.seed_data,
      ${numericPrice} AS price,
      ${seedCurrencySql('eps')} AS currency,
      'external_product_seeds'::text AS source_table
    FROM external_product_seeds eps
    WHERE eps.status = 'active'
      AND ${headSql}
      AND upper(trim(coalesce(eps.market, ''))) = ANY(${marketsBind}::text[])
      AND ${seedCurrencySql('eps')} = ${currencyBind}
      AND ${extraClauses.join('\n      AND ')}
      AND coalesce(lower(eps.seed_data#>>'{suppression_flags,exclude_from_recall}'), 'false') <> 'true'
      AND coalesce(lower(eps.seed_data#>>'{derived,recall,suppression_flags,exclude_from_recall}'), 'false') <> 'true'
      AND lower(coalesce(eps.seed_data#>>'{source_unavailable_v1,status}', '')) <> 'source_unavailable'
      AND coalesce(eps.seed_data#>>'{source_unavailable_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'
      AND lower(coalesce(eps.seed_data#>>'{transaction_readiness_blocker_v1,status}', '')) <> 'source_unavailable'
      AND (
        eps.attached_product_key IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM catalog_products cp_link
          WHERE cp_link.product_key = eps.attached_product_key
            AND cp_link.suppressed_at IS NULL
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM catalog_products cp_src
        WHERE cp_src.source_product_id = eps.external_product_id
          AND cp_src.suppressed_at IS NULL
      )
    LIMIT ${limitBind}
  `;
  return { sql, params };
}

function normalizeCandidateRow(row, sourceTable) {
  const table = row.source_table || sourceTable;
  if (table === 'external_product_seeds') {
    const seedData = row.seed_data && typeof row.seed_data === 'object' ? row.seed_data : {};
    const snapshot = seedData.snapshot && typeof seedData.snapshot === 'object' ? seedData.snapshot : {};
    const url = row.canonical_url || row.destination_url || null;
    const rawPrice = row.price != null ? row.price : row.price_amount;
    const numPrice = rawPrice != null && Number.isFinite(Number(rawPrice)) && Number(rawPrice) > 0 ? Number(rawPrice) : null;
    // ADR-009: unlinked external_product_seeds rows have no mirrored catalog seller of record;
    // carry an explicit row seller when present and never mint the sentinel merchant bucket.
    const seedSellerId = typeof row.merchant_id === 'string' && row.merchant_id.trim() ? row.merchant_id.trim() : null;
    return {
      source_table: 'external_product_seeds',
      product_id: row.external_product_id || row.id || null,
      product_key: null,
      source_product_id: row.external_product_id || null,
      merchant_id: seedSellerId,
      merchant_name: row.domain || seedData.merchant_display_name || snapshot.merchant_display_name || null,
      platform: 'external_seed',
      title: row.title || null,
      brand: row.brand || seedData.brand || snapshot.brand || seedData.vendor || snapshot.vendor || null,
      product_type: seedData.product_type || snapshot.product_type || null,
      category: seedData.category || snapshot.category || null,
      category_path: null,
      product_url: url,
      canonical_url: row.canonical_url || null,
      destination_url: row.destination_url || null,
      image_url: row.image_url || null,
      catalog_track: 'external_referral',
      source_system: 'external_product_seeds',
      currency: row.currency || row.price_currency || null,
      price: numPrice,
      availability: row.availability || null,
      inventory_quantity: null,
      seed_data: seedData,
    };
  }
  const numPrice = row.price != null && Number.isFinite(Number(row.price)) && Number(row.price) > 0 ? Number(row.price) : null;
  return {
    source_table: 'catalog_products',
    product_id: row.product_key || row.source_product_id || null,
    product_key: row.product_key || null,
    source_product_id: row.source_product_id || null,
    merchant_id: row.merchant_id || null,
    merchant_name: row.merchant_name || null,
    platform: row.platform || null,
    title: row.title || null,
    brand: row.brand || null,
    product_type: row.product_type || null,
    category: row.category || null,
    category_path: row.category_path || null,
    product_url: row.canonical_url || row.pivota_canonical_url || null,
    canonical_url: row.canonical_url || null,
    pivota_canonical_url: row.pivota_canonical_url || null,
    pivota_signature_id: row.pivota_signature_id || null,
    image_url: row.image_url || null,
    catalog_track: row.catalog_track || null,
    source_system: row.source_system || null,
    name_norm: row.name_norm || null,
    currency: row.currency || null,
    price: numPrice,
    availability: row.availability || null,
    inventory_quantity: row.inventory_quantity ?? null,
    product_payload: row.product_payload || null,
  };
}

function availabilityTierOf(row) {
  if (typeof row.availability === 'string' && isUnavailableAvailabilityText(row.availability)) return 1;
  if (row.inventory_quantity !== null && row.inventory_quantity !== undefined && Number(row.inventory_quantity) <= 0) return 1;
  return 0;
}

function toServedCard(entry) {
  const { row, match, isConnected } = entry;
  const inStock = availabilityTierOf(row) === 1
    ? false
    : (Number.isFinite(Number(row.inventory_quantity)) && row.inventory_quantity !== null
        ? Number(row.inventory_quantity) > 0
        : (typeof row.availability === 'string' && /^(?:in[_\s-]?stock|available|true)$/i.test(row.availability.trim()) ? true : null));
  const source = isConnected
    ? 'connected_store'
    : (row.source_table === 'external_product_seeds' || String(row.platform || '').toLowerCase() === 'external_seed'
        ? 'external_seed'
        : 'catalog');
  return {
    product_id: row.product_id,
    ...(row.product_key ? { product_key: row.product_key } : {}),
    ...(row.source_product_id ? { source_product_id: row.source_product_id } : {}),
    source,
    source_table: row.source_table,
    ...(row.merchant_id ? { merchant_id: row.merchant_id } : {}),
    ...(row.merchant_name ? { merchant_name: row.merchant_name } : {}),
    title: row.title,
    ...(row.brand ? { brand: row.brand } : {}),
    ...(row.product_type ? { product_type: row.product_type } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.category_path ? { category_path: row.category_path } : {}),
    ...(row.product_url ? { product_url: row.product_url } : {}),
    ...(row.canonical_url ? { canonical_url: row.canonical_url } : {}),
    ...(row.destination_url ? { destination_url: row.destination_url } : {}),
    ...(row.pivota_canonical_url ? { pivota_canonical_url: row.pivota_canonical_url } : {}),
    ...(row.pivota_signature_id ? { pivota_signature_id: row.pivota_signature_id } : {}),
    ...(row.image_url ? { image_url: row.image_url } : {}),
    ...(row.price != null ? { price: row.price } : {}),
    ...(row.currency ? { currency: String(row.currency).trim().toUpperCase() } : {}),
    availability: row.availability,
    in_stock: inStock,
    ...(row.catalog_track ? { catalog_track: row.catalog_track } : {}),
    is_connected_store: isConnected,
    name_match: {
      tier: match.tier,
      exact: match.exact,
      head_matched: match.head_matched,
      modifier_hits: match.modifier_hits,
      modifier_total: match.modifier_total,
    },
  };
}

function emptyResult({ reason, emptyReason, market, marketAssumed, page, startedAt, now, degraded = false, decisionLockReason = null, extraMeta = {} }) {
  const metadata = {
    ...(degraded ? { primary_recall_degraded: true, degraded_reason: reason } : {}),
    ...(decisionLockReason
      ? { search_decision: { decision_lock_reason: decisionLockReason, final_decision: 'filtered_out' } }
      : (emptyReason === 'no_match' ? { search_decision: { final_decision: 'no_match' } } : {})),
    name_search: {
      engine: 'catalog_name_search_v1',
      reason,
      latency_ms: Math.max(0, now() - startedAt),
      catalog_rows_scanned: 0,
      seed_rows_scanned: 0,
      excluded_count: 0,
      excluded_ingredient_count: 0,
      deduped_count: 0,
      ...extraMeta,
    },
  };
  return {
    status: degraded ? 'error' : 'success',
    success: !degraded,
    products: [],
    total: 0,
    page,
    page_size: 0,
    has_more: false,
    ...(market ? { market } : {}),
    ...(marketAssumed ? { market_assumed: true } : {}),
    empty_reason: emptyReason,
    metadata,
  };
}

// Private, one-request evidence. Never derive permission to contact another
// source from a public error envelope, including a replay of a real one.
const readFailures = new WeakMap();

function takeNameReadFailure(ticket, input, answer) {
  const proof = readFailures.get(ticket);
  readFailures.delete(ticket);
  if (!proof || proof.input !== input || proof.answer !== answer ||
      proof.snapshot !== JSON.stringify([input, answer])) return null;
  return proof.parsed;
}

function isTimeoutErr(err) {
  const code = String(err?.code || '').toUpperCase();
  return code === 'DB_BUDGET_QUERY_TIMEOUT' || code === 'DB_BUDGET_ACQUIRE_TIMEOUT' || code === '57014';
}

/**
 * Search `catalog_products` (by indexed `name_norm`) and unlinked `external_product_seeds`
 * (pre-filtered by indexed `search_text`, post-verified strictly on `title`).
 * Never throws; returns an honest empty or `upstream_degraded` envelope.
 */
async function searchCatalogByName(input = {}, deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const queryFn = typeof deps.queryWithBudget === 'function' ? deps.queryWithBudget : defaultQueryWithBudget;
  const env = deps.env || process.env;
  const startedAt = now();
  const page = clampInt(input.page, 1, 1, 100);
  const pageSize = clampInt(input.page_size ?? input.pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const budgetMs = clampInt(input.budgetMs ?? deps.budgetMs, DEFAULT_BUDGET_MS, 50, 10_000);
  const deadlineAt = startedAt + budgetMs;

  const rawMarket = typeof input.market === 'string' ? input.market.trim().toUpperCase() : '';
  const marketAssumed = !rawMarket;
  const servingCurrency = resolveServingCurrency(input.market, env);
  const resolvedMarket = marketAssumed ? servedMarkets(env)[0] : rawMarket;
  if (!servingCurrency) {
    return emptyResult({
      reason: 'market_unpriced',
      emptyReason: 'filtered_out',
      market: rawMarket || undefined,
      marketAssumed: false,
      page,
      startedAt,
      now,
      decisionLockReason: UNPRICED_MARKET_REASON,
    });
  }

  const rawQuery = typeof input.query === 'string' ? input.query : '';
  if (!rawQuery.trim()) {
    return emptyResult({ reason: 'query_empty', emptyReason: 'no_match', market: resolvedMarket, marketAssumed, page, startedAt, now });
  }
  const scrubbed = scrubQuery(rawQuery);
  if (hasSensitiveCatalogText(rawQuery) || hasSensitiveCatalogText(scrubbed.text)) {
    return emptyResult({ reason: 'query_sensitive', emptyReason: 'filtered_out', market: resolvedMarket, marketAssumed, page, startedAt, now });
  }
  if (!hasProductWords(scrubbed.text)) {
    return emptyResult({
      reason: scrubbed.redactions > 0 ? 'query_scrubbed_empty' : 'query_empty',
      emptyReason: scrubbed.redactions > 0 ? 'filtered_out' : 'no_match',
      market: resolvedMarket,
      marketAssumed,
      page,
      startedAt,
      now,
    });
  }

  const parsed = parseNameSearchQuery(scrubbed.text);
  if (!parsed) {
    return emptyResult({ reason: 'no_product_head', emptyReason: 'no_match', market: resolvedMarket, marketAssumed, page, startedAt, now });
  }

  const baseServed = servedMarkets(env);
  const markets = baseServed.includes(resolvedMarket) ? baseServed : [...baseServed, resolvedMarket];
  const priceMin = finiteNonNegative(input.price_min ?? input.priceMin);
  const priceMax = finiteNonNegative(input.price_max ?? input.priceMax);
  const inStockOnly = input.in_stock_only === true || input.inStockOnly === true;
  const merchantId = typeof input.merchant_id === 'string' && input.merchant_id.trim()
    ? input.merchant_id.trim()
    : (typeof input.merchantId === 'string' && input.merchantId.trim() ? input.merchantId.trim() : null);
  const candidateLimit = clampInt(page * pageSize * CANDIDATE_LIMIT_MULTIPLIER, CANDIDATE_LIMIT_MIN, CANDIDATE_LIMIT_MIN, CANDIDATE_LIMIT_MAX);

  // Sequential execution (max 2 queries) to stay friendly to DB_POOL_MAX=6.
  const rawRows = [];
  let catalogRowsScanned = 0;
  let seedRowsScanned = 0;
  let degradedReason = null;

  const ticket = deps.nameReadTicket;
  let precedingRead = null;
  let technicalFailure = false;
  const read = !ticket ? queryFn : async (...args) => {
    let res;
    try {
      res = await queryFn(...args);
    } catch (err) {
      technicalFailure = recoverableReadError(err);
      throw err;
    }
    // Defer inspection of the preceding read until a subsequent query fails.
    precedingRead = res ?? false;
    return res;
  };

  const remainingForCatalog = deadlineAt - now();
  if (remainingForCatalog < MIN_REMAINING_BUDGET_MS) {
    degradedReason = 'db_timeout';
  } else {
    try {
      const catQuery = buildCatalogProductsQuery(parsed, {
        markets, currency: servingCurrency, merchantId, priceMin, priceMax, inStockOnly, candidateLimit,
      });
      const res = await read(catQuery.sql, catQuery.params, { timeoutMs: remainingForCatalog });
      const rows = Array.isArray(res?.rows) ? res.rows : [];
      catalogRowsScanned = rows.length;
      for (const r of rows) rawRows.push(normalizeCandidateRow(r, 'catalog_products'));
    } catch (err) {
      degradedReason = isTimeoutErr(err) ? 'db_timeout' : (isDbUnavailableError(err) ? 'db_unavailable' : 'db_error');
    }
  }

  if (!degradedReason && !merchantId) {
    const remainingForSeeds = deadlineAt - now();
    if (remainingForSeeds >= MIN_REMAINING_BUDGET_MS) {
      try {
        const seedQuery = buildExternalSeedsQuery(parsed, {
          markets, currency: servingCurrency, priceMin, priceMax, inStockOnly, candidateLimit,
        });
        const res = await read(seedQuery.sql, seedQuery.params, { timeoutMs: remainingForSeeds });
        const rows = Array.isArray(res?.rows) ? res.rows : [];
        seedRowsScanned = rows.length;
        for (const r of rows) rawRows.push(normalizeCandidateRow(r, 'external_product_seeds'));
      } catch (err) {
        degradedReason = isTimeoutErr(err) ? 'db_timeout' : (isDbUnavailableError(err) ? 'db_unavailable' : 'db_error');
      }
    } else if (rawRows.length === 0) {
      degradedReason = 'db_timeout';
    }
  }

  // Strict name-only verification and negative phrase checks (descriptions never decide).
  const matchedEntries = [];
  let excludedCount = 0;
  for (const row of rawRows) {
    const match = computeNameMatch(row, parsed);
    if (!match) {
      excludedCount += 1;
      continue;
    }
    matchedEntries.push({ row, match, isConnected: isConnectedStoreRow(row), availTier: availabilityTierOf(row) });
  }

  // Retinoid / strict ingredient exclusions across title and structured ingredient fields.
  let survivingEntries = matchedEntries;
  let excludedIngredientCount = 0;
  if (parsed.excludedIngredientIds.length > 0 && matchedEntries.length > 0) {
    const res = excludeProductsNamingIngredients(
      matchedEntries.map((e) => e.row),
      { ingredientIds: parsed.excludedIngredientIds },
    );
    const keptSet = new Set(res.products);
    excludedIngredientCount = res.dropped_count;
    survivingEntries = matchedEntries.filter((e) => keptSet.has(e.row));
  }

  // Target §3 ordering:
  //   1. full/exact name match first
  //   2. modifier match score next
  //   3. connected first-party stores last
  //   4. known-unavailable last, catalog_products before unlinked seeds, deterministic key tie-break
  survivingEntries.sort((a, b) => {
    if (a.match.exact !== b.match.exact) return a.match.exact ? -1 : 1;
    if (a.match.modifier_score !== b.match.modifier_score) return b.match.modifier_score - a.match.modifier_score;
    if (a.isConnected !== b.isConnected) return a.isConnected ? 1 : -1;
    if (a.availTier !== b.availTier) return a.availTier - b.availTier;
    const aTable = a.row.source_table === 'catalog_products' ? 0 : 1;
    const bTable = b.row.source_table === 'catalog_products' ? 0 : 1;
    if (aTable !== bTable) return aTable - bTable;
    return String(a.row.product_id || a.row.title || '').localeCompare(String(b.row.product_id || b.row.title || ''));
  });

  // Same-page deduplication ("the same page only once").
  const seenKeys = new Set();
  const seenPages = new Set();
  const deduped = [];
  let dedupedCount = 0;
  for (const entry of survivingEntries) {
    const idKey = entry.row.product_key || entry.row.source_product_id || null;
    const pageKey = pageKeyOf(entry.row.product_url) || pageKeyOf(entry.row.canonical_url);
    if ((idKey && seenKeys.has(idKey)) || (pageKey && seenPages.has(pageKey))) {
      dedupedCount += 1;
      continue;
    }
    if (idKey) seenKeys.add(idKey);
    if (pageKey) seenPages.add(pageKey);
    deduped.push(entry);
  }

  const metaCounts = {
    catalog_rows_scanned: catalogRowsScanned,
    seed_rows_scanned: seedRowsScanned,
    head_term_count: parsed.headTerms.length,
    modifier_term_count: parsed.modifierTerms.length,
    excluded_term_count: parsed.excludedPhrases.length,
    excluded_count: excludedCount,
    excluded_ingredient_count: excludedIngredientCount,
    deduped_count: dedupedCount,
  };

  if (deduped.length === 0) {
    const isDegraded = Boolean(degradedReason);
    const answer = emptyResult({
      reason: isDegraded ? degradedReason : 'no_match',
      emptyReason: isDegraded ? 'upstream_degraded' : 'no_match',
      market: resolvedMarket,
      marketAssumed,
      page,
      startedAt,
      now,
      degraded: isDegraded,
      extraMeta: metaCounts,
    });
    if (ticket && technicalFailure && isDegraded &&
        !marketAssumed && page === 1 && !merchantId && priceMin == null && priceMax == null && !inStockOnly &&
        !scrubbed.redactions && scrubbed.text === rawQuery && !parsed.excludedPhrases.length &&
        !parsed.excludedIngredientIds.length && excludedCount === rawRows.length &&
        (precedingRead === null || (clearRead(precedingRead, undefined, resolvedMarket, servingCurrency) && !precedingRead.metadata &&
          Array.isArray(precedingRead.rows) && precedingRead.rows.length === rawRows.length &&
          precedingRead.rows.every(row => eligibleRawRow(row, resolvedMarket, servingCurrency) &&
            ((!Object.hasOwn(row, 'price') && !Object.hasOwn(row, 'currency')) ||
              (['number', 'string'].includes(typeof row.price) && Number.isFinite(Number(row.price)) &&
                Number(row.price) > 0 && row.currency === servingCurrency))))) &&
        rawRows.every(row => {
          // A withheld accessory with the right head is not a plain title miss.
          const title = foldNameText(row.title);
          return title && !matchesProductHead(title, parsed) && !availabilityTierOf(row) &&
            (typeof row.availability === 'string' && /^(?:in[_ -]?stock|available|true)$/i.test(row.availability.trim())
              || (row.availability == null && Number(row.inventory_quantity) > 0));
        })) {
      readFailures.set(ticket, { input, answer, parsed, snapshot: JSON.stringify([input, answer]) });
    }
    return answer;
  }

  const offset = (page - 1) * pageSize;
  const pagedProducts = deduped.slice(offset, offset + pageSize).map(toServedCard);
  return {
    status: 'success',
    success: true,
    products: pagedProducts,
    total: deduped.length,
    page,
    page_size: pagedProducts.length,
    has_more: offset + pagedProducts.length < deduped.length,
    market: resolvedMarket,
    ...(marketAssumed ? { market_assumed: true } : {}),
    ...(pagedProducts.length === 0 ? { empty_reason: 'no_match' } : {}),
    metadata: {
      ...(degradedReason ? { partial: true, primary_recall_degraded: true, degraded_reason: degradedReason } : {}),
      search_decision: { final_decision: pagedProducts.length > 0 ? 'products_returned' : 'no_match' },
      name_search: {
        engine: 'catalog_name_search_v1',
        reason: degradedReason ? 'partial_ok' : 'ok',
        latency_ms: Math.max(0, now() - startedAt),
        ...metaCounts,
      },
    },
  };
}

module.exports = {
  searchCatalogByName,
  takeNameReadFailure,
  parseNameSearchQuery,
  computeNameMatch,
  isConnectedStoreRow,
  pageKeyOf,
  foldNameText,
  DEFAULT_BUDGET_MS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  UNPRICED_MARKET_REASON,
};
