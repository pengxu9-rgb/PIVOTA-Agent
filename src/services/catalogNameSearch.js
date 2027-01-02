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

const { approvedStore, approvedListing } = require('./catalogSkuPipeline');
const { boundProductEvidence } = require('./catalogProductEvidence');
const { verifyVariantEvidence } = require('./catalogVariantEvidence');
const { semanticCandidates, semanticScore, bestSemantic, exactProjection } = require('./catalogSemanticCandidates');
const { englishProjection, normalizeDimensions } = require('./catalogLanguageBridge');
const { compoundIndex, productConcepts } = require('./catalogProductConcepts');
const { titleConcepts, titleConceptAlternatives, titleConceptHits } = require('./catalogTitleConcepts');
const { possibleOptionSuffix, isColorRole } = require('./catalogDiscovery');
const { supportsRemainingOption } = require('./catalogInventoryEvidence');
const { coverage, listingAgrees, listingConflict, optionsOf } = require('./catalogOptionEvidence');
const { structuredIntent, missingCompatibility } = require('./catalogQueryIntent');
const { catalogListingVariant } = require('./catalogListingVariant');
const { queryWithBudget: defaultQueryWithBudget, isDbUnavailableError } = require('../db');
const { scrubQuery, hasProductWords, hasSensitiveCatalogText, localCatalogQuery, localReviewedCatalogQuery } = require('./catalogSearchQuery');
const { IDENTITY_ACCENTED, IDENTITY_FOLDED, identitySql } = require('./canonicalSearchQualitySql');
const { activeCatalogProductSourceWhere, externalSeedUnavailableWhere } = require('./activeCatalogSourceSql');
const { OFFER_AVAILABILITY_TIER_SQL, isUnavailableAvailabilityText } = require('./offerAvailabilitySql');
const { currentCatalogListingSql, currentListingLotSql, listingCopySql, matchesListingSkuSql } = require('./catalogListingScopeSql');
const { currentOfferSql, currentListingSql } = require('./catalogExpirySql');
const { seedCurrencySql, seedProjectedOfferCurrencyGuardSql } = require('./seedSearchOfferScope');
const { resolveServingCurrency } = require('./buyerMarket');
const { observeNameReads } = require('./nameSearchReadProof');
const { servedMarkets } = require('./servedMarkets');
const { extractExcludedStrictIngredientIds, excludeProductsNamingIngredients } = require('../findProductsMulti/strictIngredientQuery');
const { PRICE_READ_AT, oldPriceMode, withholdOldPrices } = require('./searchOldPrice');
const {
  OFFER_BINDING,
  buildOfferBinding,
  conflictsWithOffer,
  negativeStock,
  attachOfferBinding,
  getOfferBinding,
  reconcileOfferBindingAfterVerification,
  evaluateOfferForAgenPazPreview,
} = require('./catalogOfferBinding');
const { isoOrNull } = require('./listPriceTiers');
const { namesSandbox } = require('../config/platform');

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const DEFAULT_BUDGET_MS = 1500;
const MIN_REMAINING_BUDGET_MS = 50;
const CANDIDATE_LIMIT_MULTIPLIER = 4;
const CANDIDATE_LIMIT_MIN = 40;
const CANDIDATE_LIMIT_MAX = 160;
const MAX_QUERY_WORDS = 24;
const UNPRICED_MARKET_REASON = 'buyer_market_has_no_pricing_currency';
const LIVE_PRICE_FLAG = 'NAME_SEARCH_LIVE_PRICE_ENABLED';
const LIVE_PRICE_BUDGET_FLAG = 'NAME_SEARCH_LIVE_PRICE_BUDGET_MS';
const DEFAULT_LIVE_PRICE_BUDGET_MS = 1200;
const MIN_LIVE_PRICE_BUDGET_MS = 100;
const MAX_LIVE_PRICE_BUDGET_MS = 2500;
const MIN_OVERLAY_REMAINING_MS = 50;
const OVERLAY_BATCH_SIZE = 20;
const MAX_BACKFILL_ROUNDS = 3;
const PRICE_CHECKED_AT_RETRY_MS = 10 * 60 * 1000;
const OVERLAY_CONFLICT = Symbol('offer evidence conflict');
const OVERLAY_CARD_INDEX = Symbol('pivota.catalogNameSearch.overlayIndex');
const CONNECTED_FIRST_PARTY = Symbol('pivota.catalogNameSearch.connectedFirstParty');

let priceCheckedAtUnavailableUntil = 0;

function isLivePriceEnabled(env = process.env) {
  if (namesSandbox(env)) return false;
  return String((env && env[LIVE_PRICE_FLAG]) ?? '').trim() === '1';
}

function isMissingPriceCheckedAtColumn(err) {
  return String(err?.code || '') === '42703' && /price_checked_at/.test(String(err?.message || ''));
}

function resetPriceCheckedAtStateForTest() {
  priceCheckedAtUnavailableUntil = 0;
}

async function defaultOverlayLivePrices(payload, options) {
  // Lazy require so default-off searches never load storefront HTTP/cache modules.
  // eslint-disable-next-line global-require
  const { overlayLiveMerchantSearchPrices } = require('./liveMerchantSearchPrice');
  return overlayLiveMerchantSearchPrices(payload, options);
}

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
  'cream blush', 'cream cleanser', 'skin tint',
  'eau de parfum', 'eau de toilette', 'water bottle', 'phone case', 'yoga mat', 'coffee maker', 'trash can',
  'baseball cap', 'laptop sleeve', 'jump rope', 'dog bed', 'cat bed', 'pet bed', 'dog collar', 'cat collar',
  'cat toy', 'dog toy', 'pet bowl', 'cutting board', 'french press', 'foam roller', 'resistance band',
  'camping tent', 'hiking backpack', 'bath towel', 'bed pillow', 'storage basket', 'throw blanket',
  'desk lamp', 'smart watch', 'canvas tote', 'crossbody bag',
]);

const COMPOUND_SPELLINGS = compoundIndex(COMPOUND_HEADS);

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

// Concrete product nouns that, when appearing AFTER a matched head word in the main noun phrase
// (before any prepositional/negation clause), indicate the matched word is only a modifier of a
// different product type (e.g. "Radiant Serum Concealer", "Catnip Plush Mouse Cat Toy", "Short Sleeve Shirt").
const TRAILING_PRODUCT_HEAD_NOUNS = Object.freeze([
  'concealer', 'foundation', 'blush', 'bronzer', 'highlighter', 'primer', 'powder',
  'mascara', 'eyeliner', 'eyeshadow', 'lipstick', 'liner', 'gloss', 'stain', 'pomade',
  'cleanser', 'toner', 'essence', 'ampoule', 'mist', 'spray', 'lotion', 'wash', 'scrub',
  'soap', 'shampoo', 'conditioner', 'balm', 'mask', 'pad', 'patch', 'peel', 'butter',
  'parfum', 'perfume', 'cologne',
  'shirt', 'jacket', 'coat', 'sweater', 'hoodie', 'legging', 'pant', 'jean', 'dress', 'skirt', 'shorts',
  'shoe', 'sneaker', 'boot', 'sandal', 'slipper', 'sock', 'belt', 'hat',
  'toy', 'collar', 'leash', 'harness', 'bowl', 'feeder',
  'flask', 'bottle', 'mug', 'tumbler', 'cup', 'kettle', 'skillet', 'pan', 'pot', 'board', 'knife',
  'basket', 'bin', 'can', 'pillow', 'blanket', 'towel', 'sheet', 'rug', 'mat', 'candle', 'lamp',
  'watch', 'keyboard', 'speaker', 'earbud', 'headphone', 'charger', 'cable', 'adapter', 'monitor',
  'tent', 'backpack', 'tote', 'umbrella', 'notebook', 'roller', 'dumbbell', 'shaver', 'razor',
]);

// Prose accepts inflections as before. A standalone option value must be
// an actual noun form, since stemming a plural-only noun can yield an adjective.
const TRAILING_PRODUCT_HEAD_STEMS = TRAILING_PRODUCT_HEAD_NOUNS.map(singularize);
const TRAILING_PRODUCT_HEAD_FORMS = new Set(TRAILING_PRODUCT_HEAD_NOUNS);

// Known retail product head nouns permitted as a SQL LIKE anchor for local-only
// English shopping-command queries ("Show me purchase options for ..."). Kept
// separate from TRAILING_PRODUCT_HEAD_NOUNS so modifier-collision rules stay unchanged.
const LOCAL_SHOPPING_HEAD_NOUNS = new Set([
  ...TRAILING_PRODUCT_HEAD_STEMS,
  'hose', 'runner', 'tube', 'pole', 'fabric', 'jar', 'clip', 'hook', 'vinegar', 'bag', 'box',
  'yarn', 'plate', 'lock', 'lead', 'rope', 'pitcher', 'hamper', 'bead', 'water', 'sponge',
  'strip', 'tape', 'carton', 'suitcase', 'oil', 'colander', 'card', 'hub', 'nozzle', 'cube',
  'pasta', 'rice', 'tea', 'salt', 'zipper', 'filter', 'canvas', 'rack', 'tray', 'mirror',
  'strainer', 'ruler', 'punch', 'teapot', 'diffuser', 'weight', 'band', 'cup', 'lid', 'brush',
  'pen', 'marker', 'paint', 'needle', 'scissor', 'glove', 'apron', 'curtain', 'hanger', 'scale',
  'timer', 'grater', 'peeler', 'whisk', 'spatula', 'opener', 'thermos', 'cooler', 'lantern',
  'compass', 'hammock', 'stool', 'chair', 'stand', 'mount', 'drive', 'mouse', 'stylus', 'tripod',
  'strap', 'pouch', 'wallet', 'sleeve', 'cover', 'protector', 'tag', 'label', 'folder', 'binder',
  'stapler', 'clock', 'fan', 'heater', 'humidifier', 'purifier', 'vacuum', 'iron', 'steamer',
  'dryer', 'blender', 'toaster', 'grinder', 'press', 'brewer', 'infuser', 'milk', 'sauce',
  'spice', 'coffee', 'noodle', 'flour', 'sugar', 'honey', 'syrup', 'bean', 'oat', 'nut', 'seed',
]);

// Format words that remain valid after functional heads like "sunscreen" ("Sunscreen Spray SPF 50").
const ALLOWED_TRAILING_FORMATS_BY_HEAD = Object.freeze({
  sunscreen: new Set(['spray', 'mist', 'lotion', 'gel', 'stick', 'fluid', 'milk', 'oil']),
});

// Specialized compound sub-types that should not match a bare single-word parent head unless asked for
// (e.g. "Dry Shampoo" is not a match for "repair shampoo"; "Hand Cream" / "Curl Cream" are not "night cream").
const INCOMPATIBLE_SUBCATEGORY_PREFIXES = Object.freeze({
  shampoo: ['dry', 'pet', 'dog', 'cat', 'carpet'],
  serum: ['scalp', 'hair', 'lash', 'brow', 'nail', 'eye', 'beard'],
  cream: ['eye', 'hand', 'foot', 'curl', 'hair', 'shave', 'shaving', 'body', 'diaper', 'cuticle'],
  balm: ['lip', 'cleansing', 'beard', 'shave', 'hair', 'heel', 'foot'],
  mask: ['hair', 'lip', 'eye', 'foot', 'hand'],
  mist: ['hair', 'body', 'pillow', 'room'],
  tint: ['lip', 'brow', 'hair'],
  towel: ['scalp', 'hair', 'face', 'makeup', 'dish', 'paper', 'yoga'],
});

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

// Reuse the existing product vocabulary. No shade, model or brand list.
const PRODUCT_ANCHORS = new Set([
  ...TRAILING_PRODUCT_HEAD_STEMS,
  ...Object.keys(HEAD_SYNONYMS),
  ...Object.keys(INCOMPATIBLE_SUBCATEGORY_PREFIXES),
  ...Array.from(COMPOUND_HEADS, phrase => phrase.split(' ').at(-1)),
]);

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
function parseNameSearchQuery(scrubbedText, forceStructured = false) {
  const raw = String(scrubbedText || '').trim();
  if (!raw) return null;
  const excludedIngredientIds = extractExcludedStrictIngredientIds(raw);
  const intent = structuredIntent(raw, foldNameText, forceStructured);
  if (intent?.invalid) return null;
  const { cleaned, excludedPhrases } = extractExcludedPhrases(intent?.content || raw);
  const rawTokens = foldNameText(cleaned).split(' ').filter(Boolean).slice(0, MAX_QUERY_WORDS);
  if (!rawTokens.length) return null;

  // Split at the first clause word ("electric shaver for men", "serum with niacinamide")
  // so the product head comes from the left side while the right side only orders results.
  const splitIdx = rawTokens.findIndex((tok, i) => i > 0 && CLAUSE_SPLIT_WORDS.has(tok));
  const coreRaw = splitIdx > 0 ? rawTokens.slice(0, splitIdx) : rawTokens;
  const tailRaw = splitIdx > 0 ? rawTokens.slice(splitIdx + 1) : [];

  const isMeaningful = (tok, i, arr) => {
    if (tok === 'in' && arr[i - 1] === 'leave') return true;
    if (SMALL_WORDS.has(tok) || CLAUSE_SPLIT_WORDS.has(tok)) return false;
    // Keep "vitamin c" / "vitamin e" / "no 5" letters when attached to vitamin/no.
    if (tok.length === 1) return /^(?:vitamin|vit|no)$/.test(arr[i - 1] || '');
    return true;
  };

  const coreTokens = (intent?.core || coreRaw).filter(isMeaningful);
  const tailTokens = intent
    ? rawTokens.filter((t, i, a) => isMeaningful(t, i, a) && !coreTokens.includes(t))
    : tailRaw.filter(isMeaningful);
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

  // A trailing option must not replace a known product noun as the SQL
  // anchor. Keep full structured intent, accessory heads and measurements
  // intact. Unrecognized suffixes need positive evidence at match time.
  const suffix = [];
  if (!intent && !peeledModifiers.length && working.length > 1) {
    const stems = working.map(singularize);
    const noun = stems.findLastIndex(t => PRODUCT_ANCHORS.has(t));
    if (noun >= 0 && possibleOptionSuffix(stems.slice(0, noun + 1), stems.slice(noun + 1)) &&
        stems.slice(noun + 1).every(t =>
          !LOCAL_SHOPPING_HEAD_NOUNS.has(t) && !CONFLICTING_NOUNS.includes(t) && !/\d/u.test(t))) {
      suffix.push(...working.splice(noun + 1).map(singularize));
    }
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
  const coreModifierTerms = [...new Set(working.slice(0, working.length - headCount).map(singularize))];
  const modifierTerms = [...new Set([
    ...coreModifierTerms,
    ...peeledModifiers,
    ...suffix,
    ...tailTokens,
  ].map(singularize))];
  const positiveTokens = [...new Set([...headTerms, ...modifierTerms])];
  const normalizedPositive = [...workingSingular, ...suffix].join(' ');

  // Build synonym alternatives for single-word heads (e.g. sunscreen -> sunblock / sun cream).
  const headAlternatives = headTerms.length === 1 && HEAD_SYNONYMS[headTerms[0]]
    ? HEAD_SYNONYMS[headTerms[0]]
    : [headPhrase];

  // Keep non-ingredient excluded phrases for title-level exclusion checks too.
  const allAskedTokens = new Set([...rawTokens.map(singularize), ...headTerms, ...modifierTerms]);
  // In "product name - option name", the option's last word alone cannot
  // identify the product. Keep ordinary prose and hyphenated words unchanged.
  const segments = raw.split(/\s+[-–—]\s+/u);
  let productTerms = [];
  if (segments.length === 2) {
    const name = foldNameText(segments[0]).split(' ').filter(isMeaningful);
    const option = foldNameText(segments[1]).split(' ').filter(isMeaningful);
    // Structured intent anchors the head on the product before the dash.
    // Its full option, model and measurement checks remain mandatory.
    const anchor = intent ? name : option;
    if (option.length >= 2 && name.length > option.length
        && anchor.some(t => headTerms.includes(singularize(t)))) {
      const optionTerms = new Set(option.map(singularize));
      const candidates = intent ? [...coreModifierTerms, ...headTerms] : coreModifierTerms;
      productTerms = candidates.filter(t => !optionTerms.has(t) && !MEASURE_TOKEN_RE.test(t));
    }
  }
  return {
    intent,
    normalizedFull: foldNameText(intent ? raw.normalize('NFKC') : raw),
    productTerms,
    titleConcepts: intent || excludedIngredientIds.length || excludedPhrases.length
      ? [] : titleConcepts(foldNameText(raw), modifierTerms),
    suffix,
    tail: tailTokens.map(singularize),
    shortNameIsComplete: !tailTokens.length && !peeledModifiers.length,
    normalizedPositive,
    headTerms,
    headPhrase,
    headAlternatives,
    coreModifierTerms,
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

function lastMatchEndInNormalized(normText, phrase) {
  const words = String(phrase || '').split(' ').filter(Boolean).map((w) => `${escapeRegExp(singularize(w))}(?:e?s)?`);
  const re = new RegExp(`(?:^| )(${words.join(' ')})(?= |$)`, 'g');
  let end = -1;
  let match;
  while ((match = re.exec(normText)) !== null) {
    const start = match.index + (match[0].startsWith(' ') ? 1 : 0);
    end = start + match[1].length;
  }
  return end;
}

function hasTrailingConflictingProductNoun(normTitle, headMatched, parsed, checkTerminal = false) {
  let rightmostEnd = -1;
  if (parsed.headTerms.length === 1) {
    rightmostEnd = lastMatchEndInNormalized(normTitle, headMatched);
  } else {
    for (const term of parsed.headTerms) {
      rightmostEnd = Math.max(rightmostEnd, lastMatchEndInNormalized(normTitle, term));
    }
  }
  if (rightmostEnd < 0 || rightmostEnd >= normTitle.length) return false;

  const afterRaw = normTitle.slice(rightmostEnd).trim();
  if (!afterRaw) return false;

  // Truncate at prepositional or negation clauses ("wash with oat oil", "sunscreen no white cast",
  // "shaver for men"), preserving "leave in" compounds so "Mist Leave-In Conditioner" still sees "conditioner".
  const tokens = afterRaw.split(' ');
  const mainNounTokens = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === 'in' && tokens[i - 1] === 'leave') {
      mainNounTokens.push(tok);
      continue;
    }
    if (/^(?:for|with|without|no|non|free|in|on|at|by|from|under|over|plus|featuring|infused|enriched)$/.test(tok)) {
      break;
    }
    mainNounTokens.push(tok);
  }
  if (mainNounTokens.length === 0) return false;
  const afterMain = mainNounTokens.join(' ');
  const allowedFormats = parsed.headTerms.length === 1 ? ALLOWED_TRAILING_FORMATS_BY_HEAD[parsed.headTerms[0]] : null;

  // Without corroborating terms, a final product noun is stronger evidence
  // than an incidental word. Do not treat descriptive uses like "water
  // resistant" as a competing product.
  const terminal = checkTerminal && mainNounTokens.findLast(t => !MEASURE_TOKEN_RE.test(t));
  if (checkTerminal && (!terminal || !PRODUCT_ANCHORS.has(singularize(terminal)))) return false;
  for (const noun of checkTerminal ? [singularize(terminal)] : TRAILING_PRODUCT_HEAD_STEMS) {
    if (parsed.allowsConflictingNoun(noun)) continue;
    if (allowedFormats && allowedFormats.has(noun)) continue;
    if (parsed.headAlternatives.some((alt) => alt === noun || alt.split(' ').includes(noun))) continue;
    if (hasPhraseInNormalized(afterMain, noun)) return true;
  }
  return false;
}

function hasIncompatibleSubcategoryPrefix(normTitle, headMatched, parsed) {
  if (parsed.headTerms.length !== 1) return false;
  const prefixes = INCOMPATIBLE_SUBCATEGORY_PREFIXES[parsed.headTerms[0]];
  if (!prefixes) return false;
  for (const prefix of prefixes) {
    if (parsed.allowsConflictingNoun(prefix)) continue;
    if (hasPhraseInNormalized(normTitle, `${prefix} ${headMatched}`)) return true;
  }
  return false;
}

function hasConflictingHeadNoun(normTitle, parsed) {
  for (const noun of CONFLICTING_NOUNS) {
    if (parsed.allowsConflictingNoun(noun)) continue;
    // "Brush-On" is an application style and "Mirror Shine/Glaze/Gloss/Finish" is a surface finish, not a tool.
    let check = normTitle;
    if (noun === 'brush') check = check.replace(/(?:^| )brush on(?: |$)/g, ' ');
    else if (noun === 'mirror') check = check.replace(/(?:^| )mirror (?:shine|glaze|gloss|finish|glass|chrome|tint)(?: |$)/g, ' ');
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

// A seller may append individual option values after an exact branded name.
// Check every value independently. A plural-only garment noun is a conflict
// in its literal form, but its stem alone can be a length adjective.
function hasProductTypeConflict(row, title, normTitle, normBrand, head, parsed) {
  const ordinary = () => hasTrailingConflictingProductNoun(normTitle, head, parsed);
  if (!row.source_variant_id || !parsed.productTerms?.length || !normBrand || !title.includes('|')) return ordinary();
  const parts = title.split('|');
  if (parts.length !== 2 || foldNameText(parts[0]) !== parsed.normalizedFull
      || !` ${parsed.normalizedFull} `.includes(` ${normBrand} `)) return ordinary();
  const fields = parts[1].split(',').map(field => foldNameText(field));
  if (fields.length < 3 || fields.some(field => !field || field.includes(' '))) return ordinary();
  if (hasTrailingConflictingProductNoun(parsed.normalizedFull, head, parsed)) return true;
  return fields.some(field => {
    const stem = singularize(field);
    return (TRAILING_PRODUCT_HEAD_FORMS.has(field) || TRAILING_PRODUCT_HEAD_FORMS.has(stem))
      && !parsed.allowsConflictingNoun(stem);
  });
}

function computeNameMatch(row, parsed) {
  const titleText = String(row.title || '').trim();
  const isCatalog = row.source_table === 'catalog_products';
  // External seeds are strictly post-verified against `title` ONLY so `search_text` / descriptions never match.
  const matchSource = titleText || (isCatalog ? String(row.name_norm || '') : '');
  const normTitle = parsed.intent ? parsed.intent.normalizeTitle(matchSource) : foldNameText(matchSource);
  if (!normTitle) return null;

  if (parsed.intent && !parsed.intent.matches(titleText, row.brand)) return null;
  const headMatched = matchesProductHead(normTitle, parsed);
  if (!headMatched) return null;
  if (hasConflictingHeadNoun(normTitle, parsed)) return null;
  const normBrand = foldNameText(row.brand || '');
  if (parsed.productTerms?.length) {
    const name = foldNameText(matchSource.split('|', 1)[0]);
    const identifiesProduct = parsed.productTerms.some(term =>
      hasPhraseInNormalized(name, term) && !hasPhraseInNormalized(normBrand, term));
    if (!identifiesProduct) return null;
  }
  if (hasProductTypeConflict(row, titleText, normTitle, normBrand, headMatched, parsed)) return null;
  if (hasIncompatibleSubcategoryPrefix(normTitle, headMatched, parsed)) return null;

  // Reject any row whose title positively names a negated phrase ("white cast", "fragrance", "sulfate").
  for (const phrase of parsed.excludedPhrases) {
    if (hasPositiveExcludedPhrase(normTitle, phrase)) return null;
  }

  const normWithBrand = normBrand ? `${normBrand} ${normTitle}` : normTitle;
  const concepts = titleConceptHits(parsed.titleConcepts, titleText, normTitle);
  if (concepts === null) return null;
  // Neither a brand nor an option label can fill an ingredient missing
  // from the title, even when brand + title spells the entire request.
  const supported = !concepts || ![...concepts.values()].includes(false);
  // A bare name is not exact when the buyer asks for further attributes.
  const exact = supported && (normTitle === parsed.normalizedFull || normWithBrand === parsed.normalizedFull
    || (parsed.shortNameIsComplete &&
      (normTitle === parsed.normalizedPositive || normWithBrand === parsed.normalizedPositive)));
  let optionHit = false;
  if (!parsed.intent && parsed.modifierTerms.length) {
    // The product word can be incidental to a different item, for example
    // an ingredient after "with" or the color after a variant separator.
    const main = foldNameText(titleText.split(/\s+(?:[-–—|]|with|for|from)\s+/iu, 1)[0]);
    if (!exact && main && !matchesProductHead(main, parsed) &&
        main.split(' ').some(t => PRODUCT_ANCHORS.has(singularize(t)))) return null;
    for (const term of parsed.modifierTerms) {
      if (hasPhraseInNormalized(normTitle, term) && !hasPositiveExcludedPhrase(normTitle, term) &&
          hasPositiveExcludedPhrase(parsed.normalizedFull, term)) return null;
    }
    const options = selectedOptionEvidence(row, parsed, normTitle);
    if (options.conflict) return null;
    optionHit = supported && options.match;
    if (parsed.suffix?.length && !optionHit) {
      const label = parsed.suffix.length === 1 && isColorRole(parsed.suffix[0]);
      const required = label && parsed.tail.length ? parsed.tail : parsed.suffix;
      if (!required.every(t => hasPhraseInNormalized(normTitle, t))) return null;
    }
  }

  const modifierPresent = mod => concepts?.get(mod) ??
    (hasPhraseInNormalized(normTitle, mod) || (normBrand && hasPhraseInNormalized(normBrand, mod)));
  let modifierHits = 0;
  for (const mod of parsed.modifierTerms) {
    if (modifierPresent(mod)) {
      modifierHits += 1;
    } else if (parsed.requestedContainer && CONTAINER_WORDS.has(mod) && [...CONTAINER_WORDS].some((c) => hasPhraseInNormalized(normTitle, c))) {
      modifierHits += 1;
    }
  }
  let coreModifierHits = 0;
  for (const mod of (parsed.coreModifierTerms || [])) {
    if (modifierPresent(mod)) {
      coreModifierHits += 1;
    }
  }
  if (optionHit) {
    modifierHits = parsed.modifierTerms.length;
    coreModifierHits = parsed.coreModifierTerms.length;
  }
  // A weak single-word fallback can be a slogan or ingredient before a
  // different product. Use the same product vocabulary as the parser here,
  // while preserving genuine compounds, full matches and accepted formats.
  if (!parsed.intent && parsed.headTerms.length === 1 && !exact &&
      modifierHits < parsed.modifierTerms.length &&
      hasTrailingConflictingProductNoun(normTitle, headMatched, parsed, true)) return null;
  const hasFullPhrase = supported && parsed.shortNameIsComplete && parsed.positiveTokens.length > 1 &&
    hasPhraseInNormalized(normWithBrand, parsed.normalizedPositive);
  const modifierScore = modifierHits * 10 + (hasFullPhrase ? 5 : 0);
  const tier = exact ? 3 : (modifierHits === parsed.modifierTerms.length && parsed.modifierTerms.length > 0 ? 2 : 1);
  return {
    tier,
    exact,
    head_matched: headMatched,
    modifier_hits: modifierHits,
    modifier_total: parsed.modifierTerms.length,
    core_modifier_hits: coreModifierHits,
    core_modifier_total: (parsed.coreModifierTerms || []).length,
    modifier_score: modifierScore,
    // Distinguish an intact noun phrase from scattered matches on all
    // the same words. This is a tie breaker only, never admission evidence.
    intact_phrase: tier === 2 && !parsed.intent && !parsed.suffix.length &&
      parsed.coreModifierTerms.length >= 2 &&
      hasPhraseInNormalized(normTitle, parsed.coreModifierTerms.at(-1) + ' ' + parsed.headPhrase),
  };
}

// Require the whole equivalent title, never a hit on name_norm, brand
// or product type. Re-run the literal verifier. A translated label may
// not fill in a missing SKU choice or reverse a conflicting one.
function productConceptMatch(row, parsed, concepts) {
  const title = foldNameText(row.title);
  if (!concepts.titles.has(title) || row._variant_conflict) return null;
  const seed = row.seed_data || row.product_payload?.seed_data;
  const sources = [row.product_payload, seed, seed?.snapshot].filter(isPlainObject);
  const optionData = sources.some(s => s.variants != null || s.variant_count != null ||
    s.variants_incomplete || s.listed_options != null || s.selected_options != null ||
    s.options != null || s.selected_variant_id != null || s.selectedVariantId != null ||
    s.attached_variant_id != null || s.variant_id != null);
  const options = selectedOptionEvidence(row, parsed, title);
  if (options.conflict || (optionData && !options.match)) return null;
  const spelling = parseNameSearchQuery(title);
  const proof = spelling && computeNameMatch(row, spelling);
  if (!proof?.exact) return null;
  const n = parsed.modifierTerms.length;
  return { ...proof, exact: false, tier: 2, modifier_total: n, modifier_hits: n,
    core_modifier_total: n, core_modifier_hits: n, modifier_score: n * 10 };
}

// Retrieve ordinary intent by product and attribute lexemes together. This
// adds candidates only. The title matcher still has to prove the identity,
// options and exclusions. Never search brand, type, description or payload
// for an attribute. Use full phrases for reviewed concept alternatives.
function literalEvidenceSql(parsed, bind) {
  if (parsed.intent || parsed.excludedPhrases.length || parsed.excludedIngredientIds.length ||
      !parsed.modifierTerms.length || parsed.positiveTokens.length > 7 ||
      !parsed.positiveTokens.every(t => /^[a-z]+$/.test(t))) return '';
  const groups = titleConceptAlternatives(parsed);
  const replaced = new Set(groups.flatMap(group => group[0].split(' ')));
  const attributes = parsed.modifierTerms.filter(t => !replaced.has(t));
  const phrasePredicates = groups.map(group => {
    const patterns = group.map(phrase => '% ' + escapeLike(phrase) + ' %');
    return `(' ' || ${identitySql('e.title')} || ' ') LIKE ANY(${bind(patterns)}::text[])`;
  });
  const literal = [...parsed.headTerms, ...attributes].join(' ');
  return [
    `to_tsvector('pg_catalog.english', e.title) @@ plainto_tsquery('pg_catalog.english', ${bind(literal)}::text)`,
    ...phrasePredicates,
  ].join(' AND ');
}

// A spelling variant cannot take an exact slot. Reuse only the bounded
// title-evidence reservation, with the same eligibility and offer checks.
function titleEvidenceSql(parsed, bind) {
  const ordinary = literalEvidenceSql(parsed, bind);
  if (!parsed.productConcepts) return ordinary;
  const alternatives = bind([...parsed.productConcepts.titles]);
  const spelling = `(${identitySql('e.title')} = ANY(${alternatives}::text[]))`;
  return ordinary ? `((${ordinary}) OR ${spelling})` : spelling;
}

function prioritizeExactCatalogNames(eligible, parsed, limitBind, bind) {
  const normalized = parsed.exactCatalogName;
  const words = normalized ? normalized.split(' ') : [];
  if (!words.length || words.length > MAX_QUERY_WORDS) return eligible + ` LIMIT ${limitBind}`;
  // name_norm also contains the product type, and brand words can lead
  // the request. Use indexed suffix prefixes, then check title equality.
  const prefixesBind = bind(words.map((_, i) => escapeLike(words.slice(i).join(' ')) + '%'));
  const exactBind = bind(normalized);
  const exact = `(${identitySql('e.title')} = ${exactBind}
          OR ${identitySql("concat_ws(' ', e.brand, e.title)")} = ${exactBind})`;
  // Keep this guard mandatory for both kinds of reservation. PostgreSQL
  // can reorder AND terms, fetching large out-of-line payloads before the
  // title check. Only inspect payloads after a lexical match in title_hits.
  const unpinnedPayload = `NOT EXISTS (
          SELECT 1 FROM (VALUES (e.product_payload), (e.product_payload->'seed_data'),
            (e.product_payload#>'{seed_data,snapshot}')) AS payload(data)
          WHERE data ?| ARRAY['selected_variant_id', 'selectedVariantId', 'variant_id', 'attached_variant_id', 'selling_plan']
             OR data #> '{variants,1}' IS NOT NULL
             OR data->>'variants_incomplete' = 'true'
             OR data->>'variant_count' NOT IN ('0', '1')
             OR concat_ws(' ', data->>'canonical_url', data->>'destination_url', data->>'product_url') ~ '[?#]'
        )`;
  const evidence = titleEvidenceSql(parsed, bind);
  // Skip the extra pass entirely for exact requests and unsaturated pools.
  // No global sort over lateral offer lookups. Keep at least three quarters
  // of the ordinary window and use the very same reservation safety checks.
  const reserve = evidence ? `, title_hits AS MATERIALIZED (
      SELECT e.* FROM reservable e
      WHERE (SELECT count(*) FROM ordinary) = ${limitBind}
        AND NOT EXISTS (SELECT 1 FROM exact_names)
        -- Protect even an ordinary exact match (e.g. a pinned URL that
        -- needs post-read verification) from eviction by weaker matches.
        AND NOT EXISTS (SELECT 1 FROM ordinary e WHERE ${exact})
        AND CASE WHEN ${evidence} THEN ${unpinnedPayload} ELSE FALSE END
      LIMIT (${limitBind} / 4)
    ), reserved AS MATERIALIZED (
      SELECT * FROM exact_names UNION ALL SELECT * FROM title_hits
    )` : '';
  const priority = evidence ? 'reserved' : 'exact_names';
  return `
    WITH eligible AS NOT MATERIALIZED (
      ${eligible}
    ), reservable AS NOT MATERIALIZED (
      SELECT e.*
      FROM eligible e
      WHERE nullif(trim(e.title), '') IS NOT NULL
        -- Only reserve slots for positive stock and unambiguous offers.
        -- This product-level read cannot prove a pinned SKU or plan.
        AND (e.inventory_quantity IS NULL OR e.inventory_quantity > 0)
        AND (lower(trim(e.availability)) IN ('in_stock', 'in stock', 'in-stock', 'instock', 'available', 'true')
          OR (e.inventory_quantity > 0 AND lower(trim(coalesce(e.availability, ''))) IN ('', 'unknown')))
        AND coalesce(e.canonical_url, '') !~ '[?#]'
        AND coalesce(e.pivota_canonical_url, '') !~ '[?#]'
    ), exact_names AS MATERIALIZED (
      SELECT e.*
      FROM reservable e
      WHERE e.name_norm LIKE ANY(${prefixesBind}::text[])
        AND ${exact}
        AND ${unpinnedPayload}
      ORDER BY e.product_key
      LIMIT ${limitBind}
    ), ordinary AS MATERIALIZED (
      -- Keep the original bounded head pool. Sorting the complete eligible
      -- relation forces an offer lookup for every product sharing the head.
      SELECT * FROM eligible LIMIT ${limitBind}
    )${reserve}
    SELECT * FROM ${priority}
    UNION ALL
    (SELECT o.*
     FROM ordinary o
     WHERE NOT EXISTS (SELECT 1 FROM ${priority} x WHERE x.product_key = o.product_key)
     ORDER BY o.product_key
     LIMIT (${limitBind} - (SELECT count(*) FROM ${priority})))
    LIMIT ${limitBind}
  `;
}

function buildCatalogProductsQuery(parsed, { markets, currency, merchantId, priceMin, priceMax, inStockOnly, candidateLimit, includePriceReadAt = false, includePriceCheckedAt = false }) {
  const params = [];
  const bind = (v) => { params.push(v); return `$${params.length}`; };
  const predicate = (request) => request.headTerms.length > 1
    ? `(${request.headTerms.map((t) => `p.name_norm LIKE ${bind(`%${escapeLike(singularize(t))}%`)}`).join(' AND ')})`
    : `(${request.headAlternatives.map((alt) => {
        const words = alt.split(' ').filter(Boolean);
        if (words.length === 1) return `p.name_norm LIKE ${bind(`%${escapeLike(singularize(words[0]))}%`)}`;
        return `(${words.map((w) => `p.name_norm LIKE ${bind(`%${escapeLike(singularize(w))}%`)}`).join(' AND ')})`;
      }).join(' OR ')})`;

  const reviewedKeyOnly = parsed._reviewedKeyOnly === true;
  // Share one candidate cap, eligibility filter and timeout. Do not rewrite
  // the original head or let a second query retry a failed first read.
  const nativeHead = reviewedKeyOnly ? '' : predicate(parsed);
  const headSql = reviewedKeyOnly
    ? ''
    : (parsed.english ? `(${nativeHead} OR ${predicate(parsed.english)})` : nativeHead);
  // A match only on English metadata cannot satisfy the alternate path
  // for a non-English title. Reject it before the shared window fills.
  const languageSql = !reviewedKeyOnly && parsed.english
    ? `AND (${nativeHead} OR p.title COLLATE "C" !~ '[㐀-䶿一-鿿ぁ-ゖァ-ヺ가-힣]')`
    : '';

  const marketsBind = bind(markets);
  const currencyBind = bind(currency);
  const limitBind = bind(candidateLimit);
  // Avoid filling the window with unrelated sizes. NFKC matches the
  // title verifier. The exact unit and value are still checked there.
  const measure = reviewedKeyOnly ? null : parsed.intent?.requiredMeasure;
  const measureSql = measure ? `AND strpos(normalize(p.title, NFKC), ${bind(measure)}::text) > 0` : '';

  const offerFilters = [
    'o.suppressed_at IS NULL',
    currentOfferSql('o.offer_payload'),
    'o.suppression_reason IS NULL',
    'COALESCE(o.merchant_effective_price, o.list_price) > 0',
    `upper(trim(coalesce(o.currency, ''))) = ${currencyBind}`,
    markets.length === 1 && markets[0] === 'US'
      ? `upper(trim(o.market)) = ANY(${marketsBind}::text[])`
      : `(nullif(upper(trim(coalesce(o.market, ''))), '') IS NULL OR upper(trim(o.market)) = ANY(${marketsBind}::text[]))`,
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
  const offerOuterExtraSql = `${includePriceCheckedAt ? '\n      offer.price_checked_at,' : ''}${includePriceReadAt ? '\n      offer.is_first_party,' : ''}`;
  const offerInnerExtraSql = `${includePriceCheckedAt ? '\n             o.price_checked_at,' : ''}${includePriceReadAt ? '\n             o.is_first_party,' : ''}`;
  const canonPinSql = "substring(coalesce(p.canonical_url, '') FROM '[?&]variant=([^&#]+)')";
  const pivotaPinSql = "substring(coalesce(p.pivota_canonical_url, '') FROM '[?&]variant=([^&#]+)')";
  const pinnedUrlVariantSql = `coalesce(nullif(${canonPinSql}, ''), nullif(${pivotaPinSql}, ''))`;
  const normSkuVariantSql = "regexp_replace(coalesce(s.source_variant_id, ''), '^gid://shopify/ProductVariant/', '')";
  const urlHasVariantSql = "(coalesce(p.canonical_url, '') ~ '[?&]variant=' OR coalesce(p.pivota_canonical_url, '') ~ '[?&]variant=')";
  const singleUrlConflictSql = (col) => `(coalesce(${col}, '') ~ '[?&]selling_plan=' OR coalesce(${col}, '') ~ '[?&]variant=([&#]|$)' OR coalesce(${col}, '') ~ '[?&]variant=[^&#]+.*[?&]variant=')`;
  const urlHasConflictSql = `(${singleUrlConflictSql('p.canonical_url')} OR ${singleUrlConflictSql('p.pivota_canonical_url')} OR (coalesce(p.canonical_url, '') ~ '[?&]variant=' AND coalesce(p.pivota_canonical_url, '') ~ '[?&]variant=' AND ${canonPinSql} <> ${pivotaPinSql}))`;

  // The neighbor set may not displace a single literal candidate. Both
  // arms use the same eligibility predicates, offer checks and SQL budget.
  // Project stronger provenance proof for semantic-only display.
  const supplemental = parsed.semantic || parsed.productEvidence;
  const storeHost = parsed.productEvidence && approvedStore(parsed.productEvidence);
  const storeBind = storeHost && bind(storeHost);
  const storeProof = storeHost ? `(lower(p.source_domain) = ${storeBind} AND EXISTS (
    SELECT 1 FROM merchant_stores bound_store
    WHERE bound_store.merchant_id = p.merchant_id AND bound_store.status = 'active'
      AND bound_store.platform = 'shopify' AND lower(bound_store.domain) = ${storeBind}
  )) AS store_bound,` : '';
  const semanticOffer = supplemental ? `,
             upper(trim(o.market)) AS evidence_market,
             (s.sku_key NOT LIKE '%::canonical' AND s.product_key = p.product_key
              AND s.merchant_id = p.merchant_id AND o.merchant_id = p.merchant_id
              AND s.platform = p.platform AND s.source_product_id = p.source_product_id
              AND s.currency = o.currency AND o.merchant_effective_price > 0
              AND o.inventory_quantity > 0 AND o.availability = 'in_stock'
              AND o.suppression_reason IS NULL AND s.suppression_reason IS NULL
              AND ${normSkuVariantSql} = ${pinnedUrlVariantSql}
              AND ${normSkuVariantSql} <> p.product_key
              AND ${normSkuVariantSql} NOT LIKE '%-default'
              AND ${normSkuVariantSql} <> 'default') AS semantic_sku` : '';
  const select = (where, vectorOnly) => `
    SELECT
      COALESCE(m.merchant_id, p.merchant_id) AS merchant_id,
      m.merchant_name,
      p.product_key,
      p.platform,
      p.source_product_id,
      p.source_domain,
      p.title,
      p.brand,
      p.product_type,
      p.category,
      p.category_path,
      p.canonical_url,
      p.pivota_canonical_url,
      p.pivota_signature_id,
      p.content_key,
      p.image_url,
      p.catalog_track,
      p.source_system,
      p.name_norm,
      p.product_payload,
      offer.offer_id,
      offer.sku_key,
      offer.offer_market,
      offer.source_variant_id,
      offer.currency,
      COALESCE(offer.merchant_effective_price, offer.list_price) AS price,
      offer.availability,
      offer.inventory_quantity,
      offer.availability_tier,${offerOuterExtraSql}
      ${storeProof}
      ${supplemental ? `offer.evidence_market, (offer.semantic_sku AND p.suppression_reason IS NULL
        AND m.status = 'active' AND m.indexable IS TRUE AND p.sync_status = 'live'
        AND p.platform <> 'external_seed' AND p.catalog_track = 'internal_merchant') AS semantic_bound,
        ${vectorOnly ? 'TRUE' : 'FALSE'} AS vector_only,` : ''}
      'catalog_products'::text AS source_table
    FROM catalog_products p
    INNER JOIN index_pipeline_state ips
      ON ips.content_key = p.content_key
     AND ips.serving_eligible = TRUE
    LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id
    CROSS JOIN LATERAL (
      SELECT o.offer_id, coalesce(s.sku_key, o.sku_key) AS sku_key,
             upper(trim(coalesce(o.market, ''))) AS offer_market,
             s.source_variant_id, o.currency, o.list_price, o.merchant_effective_price, o.availability,
             o.inventory_quantity,${offerInnerExtraSql} ${OFFER_AVAILABILITY_TIER_SQL} AS availability_tier${semanticOffer}
      FROM catalog_offers o
      LEFT JOIN catalog_skus s
        ON s.sku_key = o.sku_key
      WHERE o.product_key = p.product_key
        AND ${matchesListingSkuSql('p', 's')}
        AND s.suppression_reason IS NULL
        AND (p.platform IS DISTINCT FROM 'shopify' OR (
          p.sync_status = 'live' AND o.merchant_id = p.merchant_id
          AND s.sku_key IS NOT NULL AND s.product_key = p.product_key
          AND s.merchant_id = p.merchant_id AND s.platform = p.platform
          AND s.source_product_id = p.source_product_id
        ))
        AND NOT ${urlHasConflictSql}
        AND (NOT (${urlHasVariantSql}) OR (${normSkuVariantSql} <> '' AND ${normSkuVariantSql} = ${pinnedUrlVariantSql}))
        AND ${offerWhereSql}
      ORDER BY ${OFFER_AVAILABILITY_TIER_SQL},
               COALESCE(o.merchant_effective_price, o.list_price) ASC,
               CASE WHEN s.sku_key LIKE '%::canonical' OR s.source_variant_id IS NULL OR s.source_variant_id = p.product_key
                      OR s.source_variant_id = 'default' OR s.source_variant_id LIKE '%-default'
                 THEN 1 ELSE 0 END ASC,
               o.offer_id ASC
      LIMIT 1
    ) offer
    WHERE ${where}
      ${measureSql}
      AND p.suppressed_at IS NULL
      AND ${currentCatalogListingSql('p')}
      AND p.suppression_reason IS NULL
      ${vectorOnly ? '' : languageSql}
      AND coalesce(p.sync_status, 'live') = 'live'
      AND ${activeCatalogProductSourceWhere('p', 'm')}
      ${externalSeedUnavailableWhere}
      ${merchantClause}
      ${marketWhere}
  `;
  if (reviewedKeyOnly) {
    // Soft-flagged local CJK query verified in-memory against the reviewed SKU index:
    // ONLY the opaque catalog product_key reaches SQL; zero raw user text enters SQL.
    const keyBind = bind([parsed.productEvidence.product_key]);
    return { sql: `${select(`p.product_key = ANY(${keyBind}::text[])`, true)} LIMIT ${limitBind}`, params };
  }
  const lexical = prioritizeExactCatalogNames(select(headSql, false), parsed, limitBind, bind);
  if (!supplemental) return { sql: lexical, params };
  // Only opaque catalog keys reach SQL. Reserve the first free position
  // for a seller-linked candidate without evicting any literal result.
  const keys = new Set();
  if (parsed.productEvidence) keys.add(parsed.productEvidence.product_key);
  if (parsed.semantic) for (const key of parsed.semantic.scores.keys()) keys.add(key);
  const keyBind = bind([...keys]);
  const neighbors = select(`p.product_key = ANY(${keyBind}::text[])`, true);
  const sql = `WITH lexical AS MATERIALIZED (${lexical}),
    neighbors AS (
      ${neighbors}
      AND NOT EXISTS (SELECT 1 FROM lexical l WHERE l.product_key = p.product_key)
      ORDER BY array_position(${keyBind}::text[], p.product_key::text)
      LIMIT greatest(0, ${limitBind}::bigint - (SELECT count(*) FROM lexical))
    )
    SELECT * FROM lexical UNION ALL SELECT * FROM neighbors
    LIMIT ${limitBind}`;
  return { sql, params };
}

function buildExternalSeedsQuery(parsed, { markets, currency, priceMin, priceMax, inStockOnly, candidateLimit, includePriceReadAt = false, includeEnglishProjection = false }) {
  const params = [];
  const bind = (v) => { params.push(v); return `$${params.length}`; };
  const seedPredicate = (req) => req.headTerms.length > 1
    ? `(${req.headTerms.map((t) => `eps.search_text LIKE ${bind(`%${escapeLike(singularize(t))}%`)}`).join(' AND ')})`
    : `(${req.headAlternatives.map((alt) => {
        const words = alt.split(' ').filter(Boolean);
        if (words.length === 1) return `eps.search_text LIKE ${bind(`%${escapeLike(singularize(words[0]))}%`)}`;
        return `(${words.map((w) => `eps.search_text LIKE ${bind(`%${escapeLike(singularize(w))}%`)}`).join(' AND ')})`;
      }).join(' OR ')})`;
  const nativeHead = seedPredicate(parsed);
  const useEnglish = Boolean(includeEnglishProjection && parsed.english);
  const headSql = useEnglish
    ? `(${nativeHead} OR ${seedPredicate(parsed.english)})`
    : nativeHead;
  const languageSql = useEnglish
    ? `AND (${nativeHead} OR eps.title COLLATE "C" !~ '[㐀-䶿一-鿿ぁ-ゖァ-ヺ가-힣]')`
    : '';
  const marketsBind = bind(markets);
  const currencyBind = bind(currency);
  const limitBind = bind(candidateLimit);

  // The native title must carry this NFKC number. Do not assume a
  // translated projection uses the same spelling or dimensional units.
  const measure = !useEnglish && parsed.intent?.requiredMeasure;
  const measureSql = measure ? `AND strpos(normalize(eps.title, NFKC), ${bind(measure)}::text) > 0` : '';
  const rawPrice = "coalesce(nullif(trim(eps.price_amount::text), ''), nullif(trim(eps.seed_data->>'price_amount'), ''), nullif(trim(eps.seed_data#>>'{snapshot,price_amount}'), ''), '')";
  const numericPrice = `(CASE WHEN ${rawPrice} ~ '^[ ]*[0-9]+([.][0-9]+)?[ ]*$' THEN (${rawPrice})::numeric END)`;
  const extraClauses = [`${numericPrice} > 0`];
  if (priceMin != null) extraClauses.push(`${numericPrice} >= ${bind(priceMin)}`);
  if (priceMax != null) extraClauses.push(`${numericPrice} <= ${bind(priceMax)}`);
  if (inStockOnly) {
    const avail = "coalesce(nullif(trim(eps.availability), ''), nullif(trim(eps.seed_data->>'availability'), ''), nullif(trim(eps.seed_data#>>'{snapshot,availability}'), ''), '')";
    extraClauses.push(`regexp_replace(lower(${avail}), '[^a-z0-9]', '', 'g') IN ('instock', 'available', 'true')`);
  }
  const seedExtractedAtSql = includePriceReadAt ? "\n      eps.seed_data->'snapshot'->>'extracted_at' AS extracted_at," : '';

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
      to_jsonb(eps)->>'attached_variant_id' AS attached_variant_id,
      eps.seed_data,${seedExtractedAtSql}
      ${numericPrice} AS price,
      ${seedCurrencySql('eps')} AS currency,
      'external_product_seeds'::text AS source_table
    FROM (
      SELECT eps.*
      FROM external_product_seeds eps
      WHERE eps.status = 'active'
        AND ${headSql}
        ${languageSql}
        AND upper(trim(coalesce(eps.market, ''))) = ANY(${marketsBind}::text[])
        ${measureSql}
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
      -- Filter out both kinds of live links before reading JSON. This boundary
      -- preserves index access on search_text without capping eligible rows.
      OFFSET 0
    ) eps
    WHERE ${seedCurrencySql('eps')} = ${currencyBind}
      AND ${currentOfferSql('eps.seed_data')}
      AND ${currentListingLotSql('eps.seed_data')}
      AND ${currentListingSql('eps.title', listingCopySql('eps.seed_data'))}
      AND ${extraClauses.join('\n      AND ')}
      AND coalesce(lower(eps.seed_data#>>'{suppression_flags,exclude_from_recall}'), 'false') <> 'true'
      AND coalesce(lower(eps.seed_data#>>'{derived,recall,suppression_flags,exclude_from_recall}'), 'false') <> 'true'
      AND lower(coalesce(eps.seed_data#>>'{source_unavailable_v1,status}', '')) <> 'source_unavailable'
      AND coalesce(eps.seed_data#>>'{source_unavailable_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'
      AND lower(coalesce(eps.seed_data#>>'{transaction_readiness_blocker_v1,status}', '')) <> 'source_unavailable'
      AND coalesce(eps.seed_data#>>'{transaction_readiness_blocker_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'
      AND lower(coalesce(eps.seed_data#>>'{snapshot,source_unavailable_v1,status}', '')) <> 'source_unavailable'
      AND coalesce(eps.seed_data#>>'{snapshot,source_unavailable_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'
      AND lower(coalesce(eps.seed_data#>>'{snapshot,transaction_readiness_blocker_v1,status}', '')) <> 'source_unavailable'
      AND coalesce(eps.seed_data#>>'{snapshot,transaction_readiness_blocker_v1,contract_version}', '') <> 'external_seed.source_unavailable.v1'
    LIMIT ${limitBind}
  `;
  return { sql, params };
}

function isConnectedFirstPartyRow(row) {
  if (!isConnectedStoreRow(row)) return false;
  const track = String(row.catalog_track || '').trim().toLowerCase();
  return row.is_first_party === true && track === 'internal_merchant';
}

function canonicalCardVariantToken(raw, restateIds = []) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) return null;
  const s = String(raw).trim();
  if (!s || s.length > 256 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  const low = s.toLowerCase();
  if (low === 'default' || low === 'null' || low === 'none' || low.endsWith('-default') || low.endsWith('::canonical')) return null;
  const gid = /^gid:\/\/shopify\/ProductVariant\/(\d{1,24})$/.exec(s);
  let tok = gid ? gid[1] : s;
  if (!gid && (s.includes('://') || s.startsWith('/') || low.includes('variant='))) {
    const parsed = parseUrlVariantSelector(s);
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

function parseUrlVariantSelector(rawUrl, restateIds = [], boundVariant = null) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { variantId: null, conflict: false };
  const text = rawUrl.trim();
  if (/[\u0000-\u001f\u007f]/.test(text)) return { variantId: null, conflict: true };
  let u;
  try {
    u = new URL(text, 'https://variant.invalid');
  } catch {
    return { variantId: null, conflict: false };
  }
  const tokens = [];
  let sawParam = false;
  for (const [k, v] of u.searchParams.entries()) {
    const param = k.trim().toLowerCase();
    // Match the scoped SQL. Option values require an independent mapping.
    if (/^(?:selling_?plan(?:_?id)?|option_?values(?:\[\])?|(?:product|selected)_?(?:variant|sku)(?:_?id)?)$/.test(param)) {
      return { variantId: null, conflict: true };
    }
    // The catalog SKU must independently corroborate id aliases. Never use
    // one to promote the product-level price of an unlinked seed.
    if (/^(?:variant|sku)_?id$/.test(param)) {
      if (!boundVariant || v !== boundVariant) return { variantId: null, conflict: true };
    } else if (param !== 'variant' && param !== 'sku') continue;
    sawParam = true;
    const tok = canonicalCardVariantToken(v, restateIds);
    if (!tok) return { variantId: null, conflict: true };
    tokens.push(tok);
  }
  if (!sawParam) return { variantId: null, conflict: false };
  const uniq = [...new Set(tokens)];
  if (uniq.length !== 1) return { variantId: null, conflict: true };
  return { variantId: uniq[0], conflict: false };
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isUnavailableSeedBlocker(obj) {
  if (!isPlainObject(obj)) return false;
  const sourceUnavail = isPlainObject(obj.source_unavailable_v1) ? obj.source_unavailable_v1 : null;
  const blocker = isPlainObject(obj.transaction_readiness_blocker_v1) ? obj.transaction_readiness_blocker_v1 : null;
  if (
    sourceUnavail
    && (String(sourceUnavail.status || '').trim().toLowerCase() === 'source_unavailable'
      || String(sourceUnavail.contract_version || '').trim() === 'external_seed.source_unavailable.v1')
  ) {
    return true;
  }
  if (
    blocker
    && (String(blocker.status || '').trim().toLowerCase() === 'source_unavailable'
      || String(blocker.contract_version || '').trim() === 'external_seed.source_unavailable.v1')
  ) {
    return true;
  }
  return false;
}

function isSeedRowBlockedOrSuppressed(seedData, snapshot) {
  const topFlag = seedData?.suppression_flags?.exclude_from_recall;
  const recallFlag = seedData?.derived?.recall?.suppression_flags?.exclude_from_recall;
  if (String(topFlag ?? '').trim().toLowerCase() === 'true' || topFlag === true) return true;
  if (String(recallFlag ?? '').trim().toLowerCase() === 'true' || recallFlag === true) return true;
  if (isUnavailableSeedBlocker(seedData) || isUnavailableSeedBlocker(snapshot)) return true;
  return false;
}

function hasConflictingStorefrontUrls(urls = []) {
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

function parseVariantEntryPrice(v, fallbackCurrency) {
  if (!isPlainObject(v)) return { ok: false, conflict: false };
  const priceObj = isPlainObject(v.price) ? v.price : null;
  const currentObj = priceObj && isPlainObject(priceObj.current) ? priceObj.current : null;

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
    const num = Number(rawAmt);
    if (!Number.isFinite(num) || num <= 0) return { ok: false, conflict: true };
    amounts.push(num);
  }
  if (amounts.length === 0) return { ok: false, conflict: false };
  for (let i = 1; i < amounts.length; i += 1) {
    if (Math.abs(amounts[i] - amounts[0]) > 0.001) return { ok: false, conflict: true };
  }

  const fbCur = typeof fallbackCurrency === 'string' && fallbackCurrency.trim()
    ? fallbackCurrency.trim().toUpperCase()
    : null;
  const cur = currencies.size === 1 ? [...currencies][0] : fbCur;
  return { ok: true, conflict: false, price: amounts[0], currency: cur };
}

function parseVariantEntryAvailability(v) {
  if (!isPlainObject(v)) return { availability: null, inventoryQuantity: null, isUnavailable: false };
  const invObj = isPlainObject(v.inventory) ? v.inventory : null;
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
  } else if (isPlainObject(v.availability)) {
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
      availability: 'out_of_stock',
      inventoryQuantity: zeroOrNegQty ? (parsedInv !== null && parsedInv <= 0 ? parsedInv : 0) : parsedInv,
      isUnavailable: true,
    };
  }
  if (stringAvail) {
    return { availability: stringAvail, inventoryQuantity: parsedInv, isUnavailable: false };
  }
  if (
    v.available === true
    || v.in_stock === true
    || v.inStock === true
    || v.availableForSale === true
    || v.available_for_sale === true
    || posQty
  ) {
    return { availability: 'in_stock', inventoryQuantity: parsedInv, isUnavailable: false };
  }
  return { availability: null, inventoryQuantity: parsedInv, isUnavailable: false };
}

function extractVariantEntryIdentity(v, restateIds = []) {
  if (!isPlainObject(v)) return { token: null, conflict: false };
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
    const tok = canonicalCardVariantToken(cand, restateIds);
    if (!tok) return { token: null, conflict: true };
    tokens.add(tok);
  }
  if (typeof v.url === 'string' && v.url.trim()) {
    const u = parseUrlVariantSelector(v.url, restateIds);
    if (u.conflict) return { token: null, conflict: true };
    if (u.variantId) tokens.add(u.variantId);
  }
  if (tokens.size > 1) return { token: null, conflict: true };
  return { token: tokens.size === 1 ? [...tokens][0] : null, conflict: false };
}

// A complete match on options may improve ordering of an already-matched
// product. Never use siblings, descriptions, or a parent price as evidence.
// The caller already enforced name, eligibility and exact offer binding.
function selectedOptionEvidence(row, parsed, normTitle) {
  const id = row.source_variant_id;
  if (!id || row._variant_conflict) return {};
  const payload = row.product_payload;
  const seed = row.seed_data || payload?.seed_data;
  const sources = [payload, seed, seed?.snapshot].filter(isPlainObject);
  const lists = sources.filter(v => v.variants != null);
  if (lists.length !== 1 || coverage(lists[0]) !== 'complete') return {};
  const restate = [row.product_key, row.source_product_id, row.product_id];
  const siblings = lists[0].variants;
  const ids = siblings.map(v => extractVariantEntryIdentity(v, restate).token);
  if (ids.some(token => !token) || new Set(ids).size !== ids.length || !ids.includes(id)) return {};
  const option = siblings[ids.indexOf(id)];
  if (option.suppressed_at || option.suppression_reason || option.held) return { conflict: true };
  // Check every restatement independently in its own namespace, including
  // the selected option. Vendor and brand are not merchant identities.
  const contradicts = (canonical, ...values) => values.some(v => v != null && v !== canonical);
  for (const source of [...sources, option]) {
    if (contradicts(row.merchant_id, source.merchant_id, source.merchantId) ||
        contradicts(row.source_product_id, source.product_id, source.productId, source.source_product_id, source.sourceProductId) ||
        contradicts(row.product_key, source.product_key, source.productKey) ||
        contradicts(row.sku_key, source.sku_key, source.skuKey)) return { conflict: true };
    if (source !== option && (source.selected_options != null || source.selectedOptions != null ||
        (source !== lists[0] && source.listed_options != null))) return { conflict: true };
    for (const pin of [source.selected_variant_id, source.selectedVariantId, source.attached_variant_id,
      source.variant_id, source.source_variant_id, source.variantId, source.sourceVariantId,
      source.attachedVariantId, source.shopify_variant_id, source.shopifyVariantId]) {
      if (pin != null && canonicalCardVariantToken(pin, restate) !== id) return { conflict: true };
    }
  }
  if (sources.some(source => source.variants_incomplete || source.coherent === false || source.complete === false ||
      (source.variant_count != null && source.variant_count !== siblings.length))) return {};
  const selections = [option.variant_attributes?.selected_options, option.selected_options,
    option.options, option.selectedOptions, option.choices, option.variant_options, option.variantOptions,
    option.selections, option.option_name ?? option.option_value, option.option1 ?? option.option2 ?? option.option3,
    lists[0].listed_options];
  if (selections.filter(value => value != null).length > 1) return { conflict: true };
  const axes = optionsOf(option).map(({ name }) => name === 'shade' ? 'color' : name === 'fabric' ? 'material' : name);
  if (new Set(axes).size !== axes.length) return { conflict: true };
  const urls = [row, ...sources, option].flatMap(v => [
    v.url, v.canonical_url, v.destination_url, v.product_url, v.pivota_canonical_url,
    v.onlineStoreUrl, v.online_store_url, v.checkout_url,
  ]);
  if (hasConflictingStorefrontUrls(urls) || urls.some(url => {
    const pin = parseUrlVariantSelector(url, restate, row.sku_key ? id : null);
    return pin.conflict || (pin.variantId && pin.variantId !== id);
  })) return {};
  const product = { title: parsed.headPhrase };
  const request = parsed.headPhrase + ' ' + parsed.modifierTerms.join(' ');
  if (listingConflict(request, product, option)) return { conflict: true };
  const money = parseVariantEntryPrice(option, null);
  const stock = parseVariantEntryAvailability(option);
  if (!money.ok || money.currency !== row.currency || money.price !== row.price ||
      availabilityTierOf(row) || stock.isUnavailable || !(stock.inventoryQuantity > 0 ||
        /^(?:in[_ -]?stock|available|true)$/i.test(stock.availability || ''))) return {};
  if (listingAgrees(request, product, option)) return { match: true };
  const missing = parsed.modifierTerms.filter(term => !hasPositiveExcludedPhrase(normTitle, term));
  return { match: supportsRemainingOption(lists[0], option, parsed, normTitle, missing) };
}

function resolveVariantScopedPricing({
  urls = [],
  boundVariant = null,
  explicitPins = [],
  variants = [],
  secondaryVariants = null,
  requireOptionFacts = false,
  incompleteVariants = false,
  declaredVariantCount = 0,
  restateIds = [],
  title = '',
  fallbackPrice = null,
  fallbackCurrency = null,
  fallbackAvailability = null,
  fallbackInventoryQuantity = null,
}) {
  if (hasConflictingStorefrontUrls(urls)) return { conflict: true };
  if (Array.isArray(secondaryVariants) && secondaryVariants.length > 0 && Array.isArray(variants) && variants.length > 0) {
    const primaryRes = resolveVariantScopedPricing({
      urls,
      boundVariant,
      explicitPins,
      variants,
      secondaryVariants: null,
      requireOptionFacts,
      incompleteVariants,
      declaredVariantCount,
      restateIds,
      title,
      fallbackPrice,
      fallbackCurrency,
      fallbackAvailability,
      fallbackInventoryQuantity,
    });
    const secondaryRes = resolveVariantScopedPricing({
      urls,
      boundVariant,
      explicitPins,
      variants: secondaryVariants,
      secondaryVariants: null,
      requireOptionFacts,
      incompleteVariants,
      declaredVariantCount,
      restateIds,
      title,
      fallbackPrice,
      fallbackCurrency,
      fallbackAvailability,
      fallbackInventoryQuantity,
    });
    if (primaryRes.conflict || secondaryRes.conflict) return { conflict: true };
    const pUnavailable = (typeof primaryRes.availability === 'string' && isUnavailableAvailabilityText(primaryRes.availability))
      || (primaryRes.inventoryQuantity != null && Number(primaryRes.inventoryQuantity) <= 0);
    const sUnavailable = (typeof secondaryRes.availability === 'string' && isUnavailableAvailabilityText(secondaryRes.availability))
      || (secondaryRes.inventoryQuantity != null && Number(secondaryRes.inventoryQuantity) <= 0);
    if (
      primaryRes.sourceVariantId !== secondaryRes.sourceVariantId
      || Math.abs(Number(primaryRes.price || 0) - Number(secondaryRes.price || 0)) > 0.001
      || String(primaryRes.currency || '').toUpperCase() !== String(secondaryRes.currency || '').toUpperCase()
      || pUnavailable !== sUnavailable
    ) {
      return { conflict: true };
    }
    return primaryRes;
  }

  const pins = new Set();
  for (const u of urls) {
    const parsed = parseUrlVariantSelector(u, restateIds, boundVariant);
    if (parsed.conflict) return { conflict: true };
    if (parsed.variantId) pins.add(parsed.variantId);
  }
  for (const p of explicitPins) {
    if (p === null || p === undefined || (typeof p === 'string' && !p.trim())) continue;
    const tok = canonicalCardVariantToken(p, restateIds);
    if (!tok) return { conflict: true };
    pins.add(tok);
  }
  if (pins.size > 1) return { conflict: true };
  let pinnedId = pins.size === 1 ? [...pins][0] : null;

  const cleanVariants = Array.isArray(variants) ? variants.filter(isPlainObject) : [];
  const normFallbackCur = typeof fallbackCurrency === 'string' && fallbackCurrency.trim()
    ? fallbackCurrency.trim().toUpperCase()
    : null;
  const byToken = new Map();
  for (const v of cleanVariants) {
    const ident = extractVariantEntryIdentity(v, restateIds);
    if (ident.conflict) return { conflict: true };
    const money = parseVariantEntryPrice(v, fallbackCurrency);
    if (money.conflict) return { conflict: true };
    const av = parseVariantEntryAvailability(v);
    if (ident.token) {
      const prev = byToken.get(ident.token);
      if (prev) {
        if (prev.money.ok !== money.ok || prev.av.isUnavailable !== av.isUnavailable) return { conflict: true };
        if (
          money.ok
          && (Math.abs(prev.money.price - money.price) > 0.001
            || String(prev.money.currency || '') !== String(money.currency || ''))
        ) {
          return { conflict: true };
        }
      } else {
        byToken.set(ident.token, { money, av });
      }
    }
  }
  // Check if the listing title explicitly suffixes a single variant's option title (e.g. "Pro Dryer - Full Size").
  if (!pinnedId && cleanVariants.length > 1 && typeof title === 'string' && title.trim()) {
    const suffixMatch = /\s+[-–—|]\s+([^-–—|]+)$/.exec(title.trim());
    if (suffixMatch) {
      const suffixFold = foldNameText(suffixMatch[1]);
      if (suffixFold && !/^default(?:\s+title)?$/.test(suffixFold)) {
        const titleMatches = cleanVariants.filter((v) => foldNameText(v.title || v.name || '') === suffixFold);
        if (titleMatches.length === 1) {
          const ident = extractVariantEntryIdentity(titleMatches[0], restateIds);
          if (ident.token) pinnedId = ident.token;
        }
      }
    }
  }

  if (pinnedId) {
    if (cleanVariants.length > 0) {
      const matches = cleanVariants.filter((v) => extractVariantEntryIdentity(v, restateIds).token === pinnedId);
      if (matches.length === 0) return { conflict: true }; // pinned variant missing from variants[] -> never take sibling price
      const parsedPrices = matches.map((m) => parseVariantEntryPrice(m, fallbackCurrency));
      if (parsedPrices.some((p) => !p.ok)) return { conflict: true };
      const p0 = parsedPrices[0];
      if (normFallbackCur && p0.currency && p0.currency !== normFallbackCur) return { conflict: true };
      if (parsedPrices.some((p) => Math.abs(p.price - p0.price) > 0.001 || p.currency !== p0.currency)) {
        return { conflict: true };
      }
      const parsedAvails = matches.map(parseVariantEntryAvailability);
      // A product-level inventory count cannot establish stock for this option.
      if (requireOptionFacts && parsedAvails.some(a => !a.isUnavailable &&
          !(a.inventoryQuantity > 0) && !/^(?:in[_\s-]?stock|available|true)$/i.test((a.availability || '').trim()))) {
        return { conflict: true };
      }
      const av0 = parsedAvails[0];
      if (parsedAvails.some((a) => a.isUnavailable !== av0.isUnavailable)) {
        return { conflict: true };
      }
      return {
        conflict: false,
        sourceVariantId: pinnedId,
        price: p0.price,
        currency: p0.currency || fallbackCurrency,
        availability: av0.availability ?? (requireOptionFacts ? null : fallbackAvailability),
        inventoryQuantity: av0.inventoryQuantity ?? (requireOptionFacts ? null : fallbackInventoryQuantity),
      };
    }
    if (requireOptionFacts || incompleteVariants || Number(declaredVariantCount) > 1) {
      return { conflict: true };
    }
    return {
      conflict: false,
      sourceVariantId: pinnedId,
      price: fallbackPrice,
      currency: fallbackCurrency,
      availability: fallbackAvailability,
      inventoryQuantity: fallbackInventoryQuantity,
    };
  }

  // Unpinned row with explicit variants[]: bind price, availability, and source_variant_id from ONE coherent variant.
  if (cleanVariants.length > 0) {
    const candidates = [];
    for (const v of cleanVariants) {
      const money = parseVariantEntryPrice(v, fallbackCurrency);
      if (!money.ok || (normFallbackCur && money.currency && money.currency !== normFallbackCur)) continue;
      const av = parseVariantEntryAvailability(v);
      const ident = extractVariantEntryIdentity(v, restateIds);
      candidates.push({
        price: money.price,
        currency: money.currency || fallbackCurrency,
        availability: av.availability,
        inventoryQuantity: av.inventoryQuantity,
        tier: av.isUnavailable ? 1 : 0,
        sourceVariantId: ident.token || null,
      });
    }
    if (candidates.length === 0) return { conflict: true };
    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.price !== b.price) return a.price - b.price;
      return (a.sourceVariantId ? 0 : 1) - (b.sourceVariantId ? 0 : 1);
    });
    const chosen = candidates[0];
    return {
      conflict: false,
      sourceVariantId: chosen.sourceVariantId,
      price: chosen.price,
      currency: chosen.currency,
      availability: chosen.availability ?? (chosen.tier === 1 ? 'out_of_stock' : fallbackAvailability),
      inventoryQuantity: chosen.inventoryQuantity ?? fallbackInventoryQuantity,
    };
  }

  return {
    conflict: false,
    sourceVariantId: null,
    price: fallbackPrice,
    currency: fallbackCurrency,
    availability: fallbackAvailability,
    inventoryQuantity: fallbackInventoryQuantity,
  };
}

function normalizeCandidateRow(row, sourceTable, { trackPriceReadAt = false, nowMs = Date.now() } = {}) {
  const table = row.source_table || sourceTable;
  if (table === 'external_product_seeds') {
    const seedData = isPlainObject(row.seed_data) ? row.seed_data : {};
    const snapshot = isPlainObject(seedData.snapshot) ? seedData.snapshot : {};
    const seedBlocked = isSeedRowBlockedOrSuppressed(seedData, snapshot);
    const url = row.canonical_url || row.destination_url || null;
    const rawPrice = row.price != null ? row.price : row.price_amount;
    const numPrice = rawPrice != null && Number.isFinite(Number(rawPrice)) && Number(rawPrice) > 0 ? Number(rawPrice) : null;
    const baseCurrency = row.currency || row.price_currency || null;
    const restateIds = [row.external_product_id, row.id, row.attached_product_key].filter(Boolean);
    const hasPrimarySeedVariants = Array.isArray(seedData.variants) && seedData.variants.length > 0;
    const hasSnapshotVariants = Array.isArray(snapshot.variants) && snapshot.variants.length > 0;
    const seedVariants = hasPrimarySeedVariants
      ? seedData.variants
      : (hasSnapshotVariants ? snapshot.variants : []);
    const secondarySeedVariants = hasPrimarySeedVariants && hasSnapshotVariants ? snapshot.variants : null;
    const resolvedVariant = seedBlocked
      ? { conflict: true }
      : resolveVariantScopedPricing({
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
          title: row.title || seedData.title || snapshot.title || '',
          fallbackPrice: numPrice,
          fallbackCurrency: baseCurrency,
          fallbackAvailability: row.availability || null,
          fallbackInventoryQuantity: null,
        });
    // ADR-009: unlinked external_product_seeds rows have no mirrored catalog seller of record;
    // carry an explicit row seller when present and never mint the sentinel merchant bucket.
    const seedSellerId = typeof row.merchant_id === 'string' && row.merchant_id.trim() ? row.merchant_id.trim() : null;
    const normalized = {
      source_table: 'external_product_seeds',
      product_id: row.external_product_id || row.id || null,
      product_key: null,
      source_product_id: row.external_product_id || null,
      ...(resolvedVariant.sourceVariantId ? { source_variant_id: resolvedVariant.sourceVariantId } : {}),
      merchant_id: seedSellerId,
      merchant_name: row.domain || seedData.merchant_display_name || snapshot.merchant_display_name || null,
      source_domain: typeof row.domain === 'string' && row.domain.trim() ? row.domain.trim() : null,
      offer_market: typeof row.market === 'string' && row.market.trim() ? row.market.trim().toUpperCase() : null,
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
      currency: resolvedVariant.conflict ? null : resolvedVariant.currency,
      price: resolvedVariant.conflict ? null : resolvedVariant.price,
      availability: resolvedVariant.conflict ? 'out_of_stock' : resolvedVariant.availability,
      inventory_quantity: resolvedVariant.conflict ? 0 : resolvedVariant.inventoryQuantity,
      seed_data: seedData,
      is_first_party: false,
      _variant_conflict: resolvedVariant.conflict === true,
    };
    if (trackPriceReadAt) {
      // Unlinked seed price-read date comes from snapshot.extracted_at (refresh timestamp), never catalog import copy.
      const rawExtractedAt = Object.prototype.hasOwnProperty.call(row, 'extracted_at')
        ? row.extracted_at
        : snapshot.extracted_at;
      normalized[PRICE_READ_AT] = isoOrNull(rawExtractedAt, nowMs);
    }
    return normalized;
  }
  const numPrice = row.price != null && Number.isFinite(Number(row.price)) && Number(row.price) > 0 ? Number(row.price) : null;
  const payload = row.product_payload && typeof row.product_payload === 'object' ? row.product_payload : {};
  const payloadSeed = payload.seed_data && typeof payload.seed_data === 'object' ? payload.seed_data : {};
  const restateIds = [row.product_key, row.source_product_id].filter(Boolean);
  const rawSkuVariant = row.source_variant_id != null ? canonicalCardVariantToken(row.source_variant_id, restateIds) : null;
  const effectiveCatalogUrl = (typeof row.canonical_url === 'string' && row.canonical_url.trim())
    ? row.canonical_url.trim()
    : ((typeof row.pivota_canonical_url === 'string' && row.pivota_canonical_url.trim())
        ? row.pivota_canonical_url.trim()
        : null);
  const hasPayloadVariants = Array.isArray(payload.variants) && payload.variants.length > 0;
  const hasPayloadSeedVariants = Array.isArray(payloadSeed.variants) && payloadSeed.variants.length > 0;
  const boundVariant = row.sku_key ? rawSkuVariant : null;
  const selection = catalogListingVariant(row, payload, payloadSeed,
    (url, ids) => parseUrlVariantSelector(url, ids, boundVariant), restateIds);
  const anyPinnedUrlVariant = selection.variantId;
  const urlPinCheck = resolveVariantScopedPricing({
    urls: selection.urls,
    boundVariant,
    requireOptionFacts: Boolean(anyPinnedUrlVariant && !rawSkuVariant),
    explicitPins: [],
    variants: hasPayloadVariants
      ? payload.variants
      : (hasPayloadSeedVariants ? payloadSeed.variants : []),
    secondaryVariants: hasPayloadVariants && hasPayloadSeedVariants ? payloadSeed.variants : null,
    incompleteVariants: payload.variants_incomplete === true || payloadSeed.variants_incomplete === true,
    declaredVariantCount: Number(payload.variant_count || payloadSeed.variant_count || 0),
    restateIds,
    title: '',
    fallbackPrice: numPrice,
    fallbackCurrency: row.currency || null,
    fallbackAvailability: row.availability || null,
    fallbackInventoryQuantity: row.inventory_quantity ?? null,
  });
  const skuConflictsWithPinnedUrl = Boolean(
    selection.conflict
    || urlPinCheck.conflict
    || (anyPinnedUrlVariant && rawSkuVariant && rawSkuVariant !== anyPinnedUrlVariant),
  );
  // If any listing URL pins a specific variant and the SQL row did not bind that exact SKU (e.g. an unscoped mock or
  // product-grain row), use the pinned variant's own payload facts rather than a sibling offer's price/stock.
  const usePayloadPinnedFacts = Boolean(!skuConflictsWithPinnedUrl && anyPinnedUrlVariant && !rawSkuVariant);
  const effectiveSourceVariantId = skuConflictsWithPinnedUrl
    ? null
    : (rawSkuVariant || anyPinnedUrlVariant || null);
  // Size/pack qualifier guard: prevent family-grain content_key collapse from merging distinct sizes
  // (e.g. TIRTIR 100 mL vs 15 mL) or refills/multi-packs when rows lack explicit variant IDs.
  const titleStr = String(row.title || '').toLowerCase();
  const sizeMatches = [...titleStr.matchAll(/\b(\d+(?:\.\d+)?)\s*(fl\.?\s*oz|ml|l|kg|g|oz)\b/gi)]
    .map((m) => `${Number(m[1])}${m[2].toLowerCase().replace(/[^a-z]/g, '')}`);
  const packTokens = [];
  if (/\brefills?\b/i.test(titleStr)) packTokens.push('refill');
  const packM = /\b(?:(\d+)\s*[- ]?pack|pack\s+of\s+(\d+)|(\d+)\s*\+\s*(\d+))\b/i.exec(titleStr);
  if (packM) packTokens.push(`pack:${packM[1] || packM[2] || `${packM[3]}+${packM[4]}`}`);
  else if (/\bduo\b/i.test(titleStr)) packTokens.push('pack:2');
  else if (/\btrio\b/i.test(titleStr)) packTokens.push('pack:3');
  const shade = /\b(?:(\d+)\s*[- ]?shades?|shade\s*#?\s*(\d+[a-z]?))\b/i.exec(titleStr);
  if (shade) packTokens.push(shade[1] ? `shades:${shade[1]}` : `shade:${shade[2]}`);
  const familyQualifier = [...new Set([...sizeMatches, ...packTokens])].sort().join('|');
  const payloadVariantIds = [
    ...(hasPayloadVariants ? payload.variants : []),
    ...(hasPayloadSeedVariants ? payloadSeed.variants : []),
  ]
    .map((v) => String((v && (v.variant_id || v.id || v.sku_id)) || '').trim())
    .filter(Boolean);
  const variantScopeKey = effectiveSourceVariantId
    ? `v:${effectiveSourceVariantId}`
    : payloadVariantIds.length > 0
      ? `vs:${[...new Set(payloadVariantIds)].sort().join(',')}`
      : familyQualifier;
  const normalized = {
    source_table: 'catalog_products',
    product_id: row.product_key || row.source_product_id || null,
    product_key: row.product_key || null,
    // Internal only. Do not change the public product ID or mix seller fields.
    resolvedFamily: !effectiveSourceVariantId && !hasPayloadVariants && !hasPayloadSeedVariants
      && !skuConflictsWithPinnedUrl && row.content_key
      ? (familyQualifier ? `${row.content_key}::${familyQualifier}` : row.content_key)
      : null,
    ...(variantScopeKey ? { resolvedVariantScope: variantScopeKey } : {}),
    source_product_id: row.source_product_id || null,
    ...(effectiveSourceVariantId ? { source_variant_id: effectiveSourceVariantId } : {}),
    merchant_id: row.merchant_id || null,
    merchant_name: row.merchant_name || null,
    platform: row.platform || null,
    title: row.title || null,
    brand: row.brand || null,
    product_type: row.product_type || null,
    category: row.category || null,
    category_path: row.category_path || null,
    product_url: effectiveCatalogUrl,
    canonical_url: row.canonical_url || null,
    pivota_canonical_url: row.pivota_canonical_url || null,
    pivota_signature_id: row.pivota_signature_id || null,
    image_url: row.image_url || null,
    catalog_track: row.catalog_track || null,
    source_system: row.source_system || null,
    name_norm: row.name_norm || null,
    currency: skuConflictsWithPinnedUrl ? null : (usePayloadPinnedFacts ? urlPinCheck.currency : (row.currency || null)),
    price: skuConflictsWithPinnedUrl ? null : (usePayloadPinnedFacts ? urlPinCheck.price : numPrice),
    availability: skuConflictsWithPinnedUrl ? 'out_of_stock' : (usePayloadPinnedFacts ? urlPinCheck.availability : (row.availability || null)),
    inventory_quantity: skuConflictsWithPinnedUrl ? 0 : (usePayloadPinnedFacts ? urlPinCheck.inventoryQuantity : (row.inventory_quantity ?? null)),
    product_payload: row.product_payload || null,
    is_first_party: row.is_first_party === true,
    _variant_conflict: skuConflictsWithPinnedUrl,
    _semantic_bound: row.semantic_bound === true && !!rawSkuVariant && rawSkuVariant === anyPinnedUrlVariant,
    offer_id: typeof row.offer_id === 'string' && row.offer_id.trim() ? row.offer_id.trim() : null,
    sku_key: row.sku_key || null,
    source_domain: typeof row.source_domain === 'string' && row.source_domain.trim() ? row.source_domain.trim() : null,
    offer_market: typeof row.offer_market === 'string' && row.offer_market.trim() ? row.offer_market.trim().toUpperCase() : null,
    price_checked_at: row.price_checked_at || null,
    store_bound: row.store_bound === true,
    _evidence_market: row.evidence_market || null,
    _vector_only: row.vector_only === true,
  };
  if (trackPriceReadAt && Object.prototype.hasOwnProperty.call(row, 'price_checked_at')) {
    // Only catalog_offers.price_checked_at dates a catalog row (NEVER product_payload.seed_data.snapshot.extracted_at).
    // When absent on the row object (e.g. column-missing fallback or undated mock), leave PRICE_READ_AT undefined (`unasked`).
    normalized[PRICE_READ_AT] = isoOrNull(row.price_checked_at, nowMs);
  }
  return normalized;
}

function availabilityTierOf(row) {
  if (typeof row.availability === 'string' && isUnavailableAvailabilityText(row.availability)) return 1;
  if (row.inventory_quantity !== null && row.inventory_quantity !== undefined && Number(row.inventory_quantity) <= 0) return 1;
  return 0;
}

function toServedCard(entry, { servingMarket = null, servingCurrency = null } = {}) {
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
  const matchMethod = entry.localized
    ? 'localized_sku'
    : (entry.semantic ? 'semantic' : (entry.translated ? 'translated' : 'literal'));
  const card = {
    product_id: row.product_id,
    ...(row.product_key ? { product_key: row.product_key } : {}),
    ...(row.source_product_id ? { source_product_id: row.source_product_id } : {}),
    ...(row.source_variant_id ? { source_variant_id: row.source_variant_id } : {}),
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
    ...(entry.semantic ? { informational_only: true, match_method: 'semantic' } : {}),
    ...(entry.localized ? { informational_only: true, match_method: 'localized_sku' } : {}),
    name_match: {
      tier: match.tier,
      exact: match.exact,
      head_matched: match.head_matched,
      modifier_hits: match.modifier_hits,
      modifier_total: match.modifier_total,
    },
  };
  if (Object.prototype.hasOwnProperty.call(row, PRICE_READ_AT) || row[PRICE_READ_AT] !== undefined) {
    card[PRICE_READ_AT] = row[PRICE_READ_AT];
  }
  if (isConnectedFirstPartyRow(row)) {
    card[CONNECTED_FIRST_PARTY] = true;
  }
  attachOfferBinding(
    card,
    buildOfferBinding(row, { servingMarket, servingCurrency, matchMethod }),
  );
  return card;
}

function isWithheldCard(card) {
  return Boolean(
    card
    && card.commerce_verification
    && typeof card.commerce_verification === 'object'
    && card.commerce_verification.required === true,
  );
}

function cardViolatesConstraints(card, { priceMin, priceMax, inStockOnly, servingCurrency }) {
  if (!card || typeof card !== 'object') return 'dropped';
  if (card[OVERLAY_CONFLICT]) return card[OVERLAY_CONFLICT];
  if (priceMin != null || priceMax != null) {
    if (isWithheldCard(card) && card.commerce_verification.price_trusted === false) return 'withheld_constraint';
    const cardCurrency = typeof card.currency === 'string' ? card.currency.trim().toUpperCase() : '';
    if (servingCurrency && cardCurrency && cardCurrency !== servingCurrency) return 'currency';
    const rawPrice = card.price;
    const price = rawPrice !== null && rawPrice !== undefined && rawPrice !== '' ? Number(rawPrice) : NaN;
    if (!Number.isFinite(price) || price <= 0) return 'price';
    if (priceMin != null && price < priceMin) return 'price';
    if (priceMax != null && price > priceMax) return 'price';
  }
  if (inStockOnly) {
    if (isWithheldCard(card) && card.commerce_verification.availability_trusted === false) return 'withheld_constraint';
    if (card.in_stock === false || card.available === false) return 'stock';
    if (typeof card.availability === 'string' && isUnavailableAvailabilityText(card.availability)) return 'stock';
    if (card.inventory_quantity !== null && card.inventory_quantity !== undefined && Number(card.inventory_quantity) <= 0) return 'stock';
    if (card.in_stock !== true && card.available !== true) return 'stock';
  }
  return null;
}

function runWithholdOnBatch(batchCards, { mode, nowMs }) {
  const counts = {
    rows: batchCards.length,
    answered: 0,
    fresh: 0,
    old: 0,
    undated: 0,
    unasked: 0,
    unpriced: 0,
    connected_first_party_exempt: 0,
    lose_price: 0,
    withheld_count: 0,
  };
  if (mode === 'off' || batchCards.length === 0) return { rows: batchCards, counts };

  const checkIndexes = [];
  const checkCards = [];
  for (let i = 0; i < batchCards.length; i += 1) {
    const card = batchCards[i];
    const answeredLive = card && (card.price_source === 'merchant_live' || card.price_source === 'merchant_cache');
    // Connected first-party internal_merchant rows keep their stored price/stock unless unpriced.
    if (card && card[CONNECTED_FIRST_PARTY] === true && !answeredLive) {
      const numPrice = card.price != null && card.price !== '' ? Number(card.price) : NaN;
      if (Number.isFinite(numPrice) && numPrice > 0) {
        counts.connected_first_party_exempt += 1;
      } else {
        counts.unpriced += 1;
      }
      continue;
    }
    checkIndexes.push(i);
    checkCards.push(card);
  }
  if (checkCards.length === 0) return { rows: batchCards, counts };

  const { rows: checkedRows, counts: sub } = withholdOldPrices(checkCards, { mode, nowMs });
  for (const key of ['answered', 'fresh', 'old', 'undated', 'unasked', 'unpriced', 'lose_price']) {
    counts[key] += Number(sub[key] || 0);
  }
  if (mode !== 'on' || checkedRows === checkCards) return { rows: batchCards, counts };

  const out = [...batchCards];
  for (let j = 0; j < checkIndexes.length; j += 1) {
    const nextCard = checkedRows[j];
    const origCard = checkCards[j];
    if (nextCard !== origCard && isWithheldCard(nextCard)) {
      counts.withheld_count += 1;
      const origBinding = getOfferBinding(origCard);
      if (origBinding) {
        attachOfferBinding(
          nextCard,
          reconcileOfferBindingAfterVerification(origBinding, nextCard, { nowMs, withheld: true }),
        );
      }
    }
    out[checkIndexes[j]] = nextCard;
  }
  return { rows: out, counts };
}

function addOldPriceCounts(target, delta) {
  for (const key of Object.keys(target)) {
    if (key === 'mode') continue;
    target[key] += Number(delta[key] || 0);
  }
}

async function runOverlayBatchWithBudget(overlayFn, inputCards, options, budgetMs) {
  const prepared = [];
  const originalByIndex = new Map();
  const originalById = new Map();
  const addedCanonicalHint = new Set();

  for (let i = 0; i < inputCards.length; i += 1) {
    const orig = inputCards[i];
    const hasStorefrontUrl = Boolean(orig.destination_url || orig.merchant_canonical_url || orig.source_url);
    const hintUrl = !hasStorefrontUrl ? (orig.canonical_url || orig.product_url || null) : null;
    const clone = { ...orig, [OVERLAY_CARD_INDEX]: i };
    if (hintUrl) {
      clone.merchant_canonical_url = hintUrl;
      addedCanonicalHint.add(i);
    }
    prepared.push(clone);
    originalByIndex.set(i, orig);
    if (orig.product_id && !originalById.has(orig.product_id)) originalById.set(orig.product_id, orig);
  }

  let timer = null;
  let timedOut = false;
  try {
    const overlayPromise = Promise.resolve().then(() => overlayFn({ products: prepared }, options));
    overlayPromise.catch(() => {});
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve(null); }, budgetMs);
    });
    const res = await Promise.race([overlayPromise, timeoutPromise]);
    if (timedOut) return { ok: false, reason: 'overlay_timeout', cards: inputCards, stats: null };
    if (!res || !Array.isArray(res.products)) return { ok: false, reason: 'overlay_error', cards: inputCards, stats: null };

    const outCards = [];
    for (const returned of res.products) {
      if (!returned || typeof returned !== 'object') continue;
      const idx = returned[OVERLAY_CARD_INDEX];
      const orig = idx !== undefined ? originalByIndex.get(idx) : (returned.product_id ? originalById.get(returned.product_id) : undefined);
      let next = { ...returned };
      delete next[OVERLAY_CARD_INDEX];
      if (idx !== undefined && addedCanonicalHint.has(idx)) delete next.merchant_canonical_url;
      if (orig) {
        const restateIds = [orig.product_key, orig.source_product_id, orig.product_id].filter(Boolean);
        const origVariant = canonicalCardVariantToken(orig.source_variant_id, restateIds)
          || parseUrlVariantSelector(orig.canonical_url || orig.product_url || orig.destination_url, restateIds).variantId;
        const retVariant = canonicalCardVariantToken(
          next.source_variant_id || next.variant_id || (next.live_read && next.live_read.variant_id),
          restateIds,
        );
        // Never adopt a live price mutation that answered for a different sibling variant ID than the card's bound variant.
        if ((origVariant && retVariant && origVariant !== retVariant)
            || conflictsWithOffer(getOfferBinding(orig), next)) {
          // Keep the original informational card only on unfiltered searches.
          const currencyChanged = next.currency !== orig.currency;
          next = { ...orig, [OVERLAY_CONFLICT]: currencyChanged ? 'currency' : 'dropped' };
          if (getOfferBinding(orig)) attachOfferBinding(next, getOfferBinding(orig));
        } else {
          if (orig.source_variant_id && !next.source_variant_id) next.source_variant_id = orig.source_variant_id;
          if (negativeStock(next)) {
            next.in_stock = false;
            next.availability = 'out_of_stock';
          }
          const origBinding = getOfferBinding(orig);
          if (origBinding) {
            attachOfferBinding(
              next,
              reconcileOfferBindingAfterVerification(origBinding, next, {
                nowMs: typeof options.nowMs === 'number' ? options.nowMs : Date.now(),
              }),
            );
          }
        }
        if (next[PRICE_READ_AT] === undefined && (Object.prototype.hasOwnProperty.call(orig, PRICE_READ_AT) || orig[PRICE_READ_AT] !== undefined)) {
          next[PRICE_READ_AT] = orig[PRICE_READ_AT];
        }
        if (orig[CONNECTED_FIRST_PARTY] === true && next[CONNECTED_FIRST_PARTY] === undefined) {
          next[CONNECTED_FIRST_PARTY] = true;
        }
      }
      if (orig) outCards.push(next);
    }
    const meta = res.metadata && res.metadata.live_merchant_price && typeof res.metadata.live_merchant_price === 'object'
      ? res.metadata.live_merchant_price
      : null;
    const missingCount = Math.max(0, prepared.length - outCards.length);
    const reportedDroppedGone = Number(meta?.dropped_gone_count || 0);
    return {
      ok: true,
      reason: null,
      cards: outCards,
      stats: {
        verified_count: Number(meta?.verified_count || 0),
        cache_hit_count: Number(meta?.cache_hit_count || 0) + Number(meta?.shared_cache_hit_count || 0),
        drift_count: Number(meta?.drift_count || 0),
        gone_count: Math.max(Number(meta?.gone_count || 0), missingCount),
        dropped_gone_count: Math.max(reportedDroppedGone, missingCount),
        deadline_exceeded: Boolean(meta?.deadline_exceeded),
      },
    };
  } catch {
    return { ok: false, reason: 'overlay_error', cards: inputCards, stats: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  const execute = typeof deps.queryWithBudget === 'function' ? deps.queryWithBudget : defaultQueryWithBudget;
  const ticket = deps.nameReadTicket;
  const observed = ticket ? observeNameReads(execute) : null;
  const queryFn = observed ? observed.query : execute;
  let plainTitleMisses = 0;
  const env = deps.env || process.env;
  const livePriceOn = isLivePriceEnabled(env);
  const priceFreshnessMode = oldPriceMode(env);
  const trackPriceReadAt = priceFreshnessMode !== 'off';
  const overlayFn = typeof deps.overlayLivePrices === 'function' ? deps.overlayLivePrices : defaultOverlayLivePrices;
  const startedAt = now();
  const page = clampInt(input.page, 1, 1, 100);
  const pageSize = clampInt(input.page_size ?? input.pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const budgetMs = clampInt(input.budgetMs ?? deps.budgetMs, DEFAULT_BUDGET_MS, 50, 10_000);
  const configuredLiveBudgetMs = clampInt(
    deps.livePriceBudgetMs ?? env[LIVE_PRICE_BUDGET_FLAG],
    DEFAULT_LIVE_PRICE_BUDGET_MS,
    MIN_LIVE_PRICE_BUDGET_MS,
    MAX_LIVE_PRICE_BUDGET_MS,
  );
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
  const original = scrubQuery(rawQuery);
  const withheld = hasSensitiveCatalogText(rawQuery) || hasSensitiveCatalogText(original.text);
  // No external overlay, seed fallback, recovery ticket or generic read.
  // The SQL parser receives only a separately screened product phrase.
  const localModel = withheld && !livePriceOn && !ticket ? localCatalogQuery(rawQuery) : null;
  const reviewedLocal = withheld && !localModel && !livePriceOn && !ticket && !marketAssumed &&
    typeof deps.catalogProductEvidence === 'function'
    ? localReviewedCatalogQuery(rawQuery)
    : null;
  const scrubbed = localModel ? scrubQuery(localModel.query) : original;
  if (withheld && !localModel && !reviewedLocal) {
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

  const clarification = missingCompatibility(scrubbed.text);
  if (clarification) {
    return {
      status: 'success', success: true, products: [], total: 0, page, page_size: 0, has_more: false,
      market: resolvedMarket, market_assumed: marketAssumed, clarification,
      reason_codes: [clarification.reason_code],
      metadata: {
        search_decision: { final_decision: 'clarify', clarify_triggered: true },
        name_search: { engine: 'catalog_name_search_v1', reason: 'clarify', latency_ms: Math.max(0, now() - startedAt),
          catalog_rows_scanned: 0, seed_rows_scanned: 0 },
      },
    };
  }

  const parsed = parseNameSearchQuery(scrubbed.text);
  if (!parsed) {
    return emptyResult({ reason: 'no_product_head', emptyReason: 'no_match', market: resolvedMarket, marketAssumed, page, startedAt, now });
  }

  // Candidate generation is decoupled from downstream live verification and
  // commerce filters. Recovery tickets and reviewed-key-only local queries
  // never invoke query translation.
  if (!reviewedLocal && parsed.intent && !ticket && !parsed.excludedPhrases.length &&
      !parsed.excludedIngredientIds.length) {
    const projection = englishProjection(scrubbed.text, parsed.intent.content, deps.translateCatalogIntent);
    if (projection) {
      const english = parseNameSearchQuery(projection, true);
      if (english && !english.excludedIngredientIds.length && !english.excludedPhrases.length) {
        parsed.english = english;
      }
    }
  }

  const baseServed = servedMarkets(env);
  // SGD inventory may live in the US partition. US buyers require both US and USD.
  const markets = resolvedMarket === 'US' ? ['US']
    : baseServed.includes(resolvedMarket) ? baseServed : [...baseServed, resolvedMarket];
  // Stored bounds must not prevent a live answer from bringing an offer
  // into range. Market, currency, identity and candidate limits still apply.
  const priceMin = finiteNonNegative(input.price_min ?? input.priceMin);
  const priceMax = finiteNonNegative(input.price_max ?? input.priceMax);
  const inStockOnly = input.in_stock_only === true || input.inStockOnly === true;
  const candidateFilters = livePriceOn ? {} : { priceMin, priceMax, inStockOnly };
  const merchantId = typeof input.merchant_id === 'string' && input.merchant_id.trim()
    ? input.merchant_id.trim()
    : (typeof input.merchantId === 'string' && input.merchantId.trim() ? input.merchantId.trim() : null);
  const candidateLimit = clampInt(page * pageSize * CANDIDATE_LIMIT_MULTIPLIER, CANDIDATE_LIMIT_MIN, CANDIDATE_LIMIT_MIN, CANDIDATE_LIMIT_MAX);

  // Sequential execution (max 2 queries) to stay friendly to DB_POOL_MAX=6.
  const rawRows = [];
  let catalogRowsScanned = 0;
  let seedRowsScanned = 0;
  let degradedReason = null;

  // The priority scan needs a full normalized title. Never bind private,
  // redacted, reviewed-key-only or recovery text, even as title prefixes.
  if (!withheld && !ticket && !original.redactions && !scrubbed.redactions) {
    parsed.exactCatalogName = parsed.normalizedFull;
  }
  // Only the public, unredacted path above can construct an alternate.
  // Split compounds already match joined forms in the LIKE prefilter.
  const concepts = productConcepts(parsed, COMPOUND_SPELLINGS,
    PRODUCT_ANCHORS.has(parsed.headPhrase) || LOCAL_SHOPPING_HEAD_NOUNS.has(parsed.headPhrase));
  const publicRead = concepts ? {
    ...parsed,
    productConcepts: concepts,
    headAlternatives: concepts.alternate && parsed.headTerms.length === 1
      ? [...new Set([...parsed.headAlternatives, concepts.alternate])] : parsed.headAlternatives,
  } : parsed;
  let catalogParsed = publicRead;
  // Only the recognized product noun and measurement of a private
  // shopping clause may be sent to SQL. Verify remaining words locally.
  if (localModel?.requiresProductHead) {
    const head = parsed.headTerms.at(-1);
    const normHead = head ? singularize(head) : '';
    if (!parsed.intent?.requiredMeasure || (!LOCAL_SHOPPING_HEAD_NOUNS.has(head) && !LOCAL_SHOPPING_HEAD_NOUNS.has(normHead))) {
      return emptyResult({ reason: 'query_sensitive', emptyReason: 'filtered_out', market: resolvedMarket, marketAssumed, page, startedAt, now });
    }
    catalogParsed = { ...parsed, headTerms: [head], headAlternatives: [head] };
  }
  if (reviewedLocal) {
    let hit = null;
    if (parsed.intent && !parsed.excludedPhrases.length && !parsed.excludedIngredientIds.length) {
      try {
        const hits = deps.catalogProductEvidence(parsed, {
          market: resolvedMarket, currency: servingCurrency,
        });
        const candidate = Array.isArray(hits) && hits.length === 1 ? hits[0] : null;
        const modelMatches = !reviewedLocal.modelCode || (
          typeof candidate?.native_title === 'string' && typeof candidate?.title === 'string' &&
          new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(reviewedLocal.modelCode)}(?![A-Za-z0-9])`, 'u').test(candidate.native_title) &&
          new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(reviewedLocal.modelCode)}(?![A-Za-z0-9])`, 'u').test(candidate.title)
        );
        if (candidate && modelMatches && approvedStore(candidate) &&
            typeof candidate.product_key === 'string' && /^[a-z0-9][a-z0-9:_.-]{0,254}$/iu.test(candidate.product_key) &&
            (!merchantId || candidate.merchant_id === merchantId) &&
            candidate.market === resolvedMarket && candidate.currency === servingCurrency &&
            typeof candidate.native_title === 'string' && candidate.native_title.length <= 512 &&
            parsed.intent.matches(candidate.native_title, candidate.brand)) {
          hit = candidate;
        }
      } catch { /* An invalid snapshot contributes no evidence. */ }
    }
    if (!hit) {
      return emptyResult({ reason: 'query_sensitive', emptyReason: 'filtered_out', market: resolvedMarket, marketAssumed, page, startedAt, now });
    }
    parsed.productEvidence = hit;
    catalogParsed = { ...parsed, productEvidence: hit, _reviewedKeyOnly: true };
  }
  // Decouple multilingual candidate generation from commercial filters and
  // downstream verification modes (priceMin, priceMax, inStockOnly, livePriceOn,
  // priceFreshnessMode). Every requested constraint is enforced on the exact
  // resolved offer in SQL, post-normalization, and after live/freshness checks.
  const canGenerateSupplemental = Boolean(
    !reviewedLocal &&
    parsed.intent && !original.redactions && !scrubbed.redactions && !localModel?.requiresProductHead &&
    !ticket && !marketAssumed &&
    !parsed.excludedPhrases.length && !parsed.excludedIngredientIds.length,
  );
  if (canGenerateSupplemental) {
    if (!merchantId) {
      parsed.semantic = semanticCandidates(parsed.intent.content, deps.semanticCatalogCandidates, resolvedMarket, servingCurrency);
    }
    // An in-process catalog dependency, never a tool argument or supplier.
    // Use the redacted product parse only. Local model proof stays in memory.
    if (typeof deps.catalogProductEvidence === 'function' &&
        /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(parsed.intent.content) &&
        !hasSensitiveCatalogText(parsed.intent.content)) {
      try {
        const hits = deps.catalogProductEvidence(parsed, {
          market: resolvedMarket, currency: servingCurrency,
          ...(localModel ? { matchesModel: localModel.matches } : {}),
        });
        const hit = Array.isArray(hits) && hits.length === 1 ? hits[0] : null;
        if (hit && approvedStore(hit) && typeof hit.product_key === 'string' && /^[a-z0-9][a-z0-9:_.-]{0,254}$/iu.test(hit.product_key)
            && (!merchantId || hit.merchant_id === merchantId)
            && hit.market === resolvedMarket && hit.currency === servingCurrency &&
            typeof hit.native_title === 'string' && hit.native_title.length <= 512 &&
            parsed.intent.matches(hit.native_title, hit.brand)) parsed.productEvidence = hit;
      } catch { /* An invalid snapshot contributes no evidence. */ }
    }
  }
  const remainingForCatalog = deadlineAt - now();
  if (remainingForCatalog < MIN_REMAINING_BUDGET_MS) {
    degradedReason = 'db_timeout';
  } else {
    const wantsPriceCheckedAt = trackPriceReadAt && now() >= priceCheckedAtUnavailableUntil;
    try {
      const catQuery = buildCatalogProductsQuery(catalogParsed, {
        markets,
        currency: servingCurrency,
        merchantId,
        ...candidateFilters,
        candidateLimit,
        includePriceReadAt: trackPriceReadAt,
        includePriceCheckedAt: wantsPriceCheckedAt,
      });
      let res;
      try {
        res = await queryFn(catQuery.sql, catQuery.params, { timeoutMs: remainingForCatalog });
      } catch (err) {
        if (!wantsPriceCheckedAt || !isMissingPriceCheckedAtColumn(err)) throw err;
        priceCheckedAtUnavailableUntil = now() + PRICE_CHECKED_AT_RETRY_MS;
        const retryBudget = deadlineAt - now();
        if (retryBudget < MIN_REMAINING_BUDGET_MS) throw err;
        const fallbackQuery = buildCatalogProductsQuery(catalogParsed, {
          markets,
          currency: servingCurrency,
          merchantId,
          ...candidateFilters,
          candidateLimit,
          includePriceReadAt: trackPriceReadAt,
          includePriceCheckedAt: false,
        });
        res = await queryFn(fallbackQuery.sql, fallbackQuery.params, { timeoutMs: retryBudget });
      }
      const rows = Array.isArray(res?.rows) ? res.rows : [];
      catalogRowsScanned = rows.length;
      const readNowMs = now();
      for (const r of rows) rawRows.push(normalizeCandidateRow(r, 'catalog_products', { trackPriceReadAt, nowMs: readNowMs }));
    } catch (err) {
      degradedReason = isTimeoutErr(err) ? 'db_timeout' : (isDbUnavailableError(err) ? 'db_unavailable' : 'db_error');
    }
  }

  const seedTranslationOn = input.include_seed_translation === true
    || String((env && env.NAME_SEARCH_SEED_TRANSLATION_ENABLED) ?? '').trim() === '1';
  if (!localModel && !reviewedLocal && !degradedReason && !merchantId) {
    const remainingForSeeds = deadlineAt - now();
    if (remainingForSeeds >= MIN_REMAINING_BUDGET_MS) {
      try {
        const seedQuery = buildExternalSeedsQuery(publicRead, {
          markets,
          currency: servingCurrency,
          ...candidateFilters,
          candidateLimit,
          includePriceReadAt: trackPriceReadAt,
          includeEnglishProjection: seedTranslationOn,
        });
        const res = await queryFn(seedQuery.sql, seedQuery.params, { timeoutMs: remainingForSeeds });
        const rows = Array.isArray(res?.rows) ? res.rows : [];
        seedRowsScanned = rows.length;
        const readNowMs = now();
        for (const r of rows) rawRows.push(normalizeCandidateRow(r, 'external_product_seeds', { trackPriceReadAt, nowMs: readNowMs }));
      } catch (err) {
        degradedReason = isTimeoutErr(err) ? 'db_timeout' : (isDbUnavailableError(err) ? 'db_unavailable' : 'db_error');
      }
    } else if (rawRows.length === 0) {
      degradedReason = 'db_timeout';
    }
  }

  // Strict post-normalization variant/price/currency/stock & name-only verification (descriptions never decide).
  const matchedEntries = [];
  const neighbors = [];
  const localized = [];
  let excludedCount = 0;
  for (const row of rawRows) {
    if (row._variant_conflict) {
      excludedCount += 1;
      continue;
    }
    const evidence = parsed.productEvidence;
    const nativeModel = !localModel || localModel.matches(row);
    const sameItem = evidence && row.source_table === 'catalog_products' && row.product_key === evidence.product_key;
    if (!nativeModel && !sameItem) {
      excludedCount += 1;
      continue;
    }
    const rowCurrency = typeof row.currency === 'string' ? row.currency.trim().toUpperCase() : '';
    if (!Number.isFinite(Number(row.price)) || Number(row.price) <= 0 || !rowCurrency || rowCurrency !== servingCurrency) {
      excludedCount += 1;
      continue;
    }
    if (!livePriceOn && priceMin != null && Number(row.price) < priceMin) {
      excludedCount += 1;
      continue;
    }
    if (!livePriceOn && priceMax != null && Number(row.price) > priceMax) {
      excludedCount += 1;
      continue;
    }
    const availTier = availabilityTierOf(row);
    if (!livePriceOn && inStockOnly) {
      const explicitInStock = availTier === 0 && (
        (row.inventory_quantity !== null && row.inventory_quantity !== undefined && Number(row.inventory_quantity) > 0)
        || (typeof row.availability === 'string' && /^(?:in[_\s-]?stock|available|true)$/i.test(row.availability.trim()))
      );
      if (!explicitInStock) {
        excludedCount += 1;
        continue;
      }
    }
    let match = row._vector_only || !nativeModel ? null : computeNameMatch(row, parsed);
    if (concepts && nativeModel && !row._vector_only && !match?.exact) {
      match = productConceptMatch(row, parsed, concepts) || match;
    }
    let translated = false;
    if (!match && nativeModel && !row._vector_only && parsed.english &&
        (row.source_table === 'catalog_products' || (seedTranslationOn && row.source_table === 'external_product_seeds')) &&
        !/\b(?:without|no|not|excluding|free of|does not include)\b/i.test(row.title || '') &&
        typeof row.title === 'string' && !/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(row.title)) {
      // The alternate head is candidate evidence only. Require the entire
      // translated specification in the title and preserve the original card.
      match = computeNameMatch({ ...row, title: normalizeDimensions(row.title) }, parsed.english);
      translated = !!match;
    }
    if (!match) {
      if (sameItem) {
        // Verify the unmodified SQL row before consulting its alternate title.
        // A localized brand may differ from the English spelling. The model
        // must still match the original query and be identical across titles.
        const scope = { market: resolvedMarket, currency: servingCurrency };
        const alias = { ...row, title: evidence.native_title };
        // The conventional reader can span multiple served markets. Evidence
        // for a single market may never borrow an offer from another one.
        if (row._semantic_bound && row._evidence_market === resolvedMarket &&
            row.platform === 'shopify' && availTier === 0 &&
            Number(row.inventory_quantity) > 0 && row.availability === 'in_stock' &&
            approvedListing(evidence, row) && boundProductEvidence(evidence, row, scope) &&
            (!localModel || localModel.matches(alias)) &&
            verifyVariantEvidence({ query: parsed.intent.content, row, evidence, modelVerified: !!localModel, ...scope })) {
          const nativeMatch = computeNameMatch(alias, parsed);
          if (nativeMatch) localized.push({ row, match: { ...nativeMatch, exact: false, head_matched: null },
            localized: true, isConnected: isConnectedStoreRow(row), availTier });
        }
        excludedCount += 1;
        continue;
      }
      const score = semanticScore(parsed.semantic, row);
      if (score !== null) {
        // A vector never supplies product identity. Require an independent
        // English projection, hard title proof, and no unaccounted options.
        const proof = Boolean(parsed.english?.intent &&
          exactProjection(parsed.english.intent.content, row, parsed.semantic.q) &&
          computeNameMatch({ ...row, title: normalizeDimensions(row.title) }, parsed.english));
        neighbors.push({ row, score, proof, semantic: true, isConnected: isConnectedStoreRow(row), availTier,
          match: { tier: 0, exact: false, head_matched: null, modifier_hits: 0, modifier_total: 0, modifier_score: 0 } });
        continue;
      }
      // Count only candidates that reached the title check. A row
      // removed earlier by offer or variant guards is a binding veto.
      if (observed) plainTitleMisses += 1;
      excludedCount += 1;
      continue;
    }
    matchedEntries.push({ row, match, translated, isConnected: isConnectedStoreRow(row), availTier });
  }

  // The alternative lane cannot change an existing first recommendation
  // or silently take over when any upstream evidence is incomplete.
  if (!degradedReason && catalogRowsScanned < candidateLimit && !matchedEntries.length &&
      localized.length === 1) {
    matchedEntries.push(localized[0]);
    excludedCount -= 1;
  }
  if (!degradedReason && catalogRowsScanned < candidateLimit && !matchedEntries.length && neighbors.length && !parsed.productEvidence) {
    const candidate = bestSemantic(neighbors);
    if (candidate) matchedEntries.push(candidate);
  }
  excludedCount += neighbors.length - matchedEntries.filter(e => e.semantic).length;
  if (parsed.semantic && typeof deps.observeSemanticCandidates === 'function') {
    try {
      const ordered = neighbors.slice().sort((a,b) => b.score - a.score);
      deps.observeSemanticCandidates({
        eligible: ordered.map(e => e.row.product_key),
        proven: ordered.filter(e => e.proof).map(e => e.row.product_key),
        selected: matchedEntries.find(e => e.semantic)?.row.product_key || null,
      });
    } catch { /* Optional local diagnostics never change the response. */ }
  }

  // If a translation fits mutually different titles, it may have lost
  // the distinguishing option. Never break that tie by ID or price.
  const projected = matchedEntries.filter(entry => entry.translated);
  const variants = new Set(projected.map(({row}) => foldNameText(normalizeDimensions(row.title))));
  let survivingEntries = matchedEntries;
  if (variants.size > 1) {
    survivingEntries = matchedEntries.filter(entry => !entry.translated);
    excludedCount += projected.length;
  }

  // Retinoid / strict ingredient exclusions across title and structured ingredient fields.
  let excludedIngredientCount = 0;
  if (parsed.excludedIngredientIds.length > 0 && survivingEntries.length > 0) {
    const res = excludeProductsNamingIngredients(
      survivingEntries.map((e) => e.row),
      { ingredientIds: parsed.excludedIngredientIds },
    );
    const keptSet = new Set(res.products);
    excludedIngredientCount = res.dropped_count;
    survivingEntries = survivingEntries.filter((e) => keptSet.has(e.row));
  }

  // Target §3 ordering:
  //   1. full/exact name match first
  //   2. modifier match score next
  //   3. connected first-party stores last
  //   4. known-unavailable last, catalog_products before unlinked seeds, deterministic key tie-break
  survivingEntries.sort((a, b) => {
    if (a.translated !== b.translated) return a.translated ? 1 : -1;
    if (a.match.exact !== b.match.exact) return a.match.exact ? -1 : 1;
    if (a.match.modifier_score !== b.match.modifier_score) return b.match.modifier_score - a.match.modifier_score;
    if (a.isConnected !== b.isConnected) return a.isConnected ? 1 : -1;
    if (a.availTier !== b.availTier) return a.availTier - b.availTier;
    if (Boolean(a.match.intact_phrase) !== Boolean(b.match.intact_phrase)) return a.match.intact_phrase ? -1 : 1;
    const aTable = a.row.source_table === 'catalog_products' ? 0 : 1;
    const bTable = b.row.source_table === 'catalog_products' ? 0 : 1;
    if (aTable !== bTable) return aTable - bTable;
    return String(a.row.product_id || a.row.title || '').localeCompare(String(b.row.product_id || b.row.title || ''));
  });

  // Same-page deduplication ("the same page only once"), preserving distinct
  // pinned variants or differing multi-variant option scopes on the same page
  // (e.g. a 1-shade listing vs a 10-shade listing on the same storefront URL).
  const seenKeys = new Set();
  const seenPages = new Set();
  const seenFamilies = new Set();
  const uniqueEntries = [];
  let dedupedCount = 0;
  for (const entry of survivingEntries) {
    const idKey = entry.row.product_key || entry.row.source_product_id || null;
    const rawPageKey = pageKeyOf(entry.row.product_url) || pageKeyOf(entry.row.canonical_url);
    const pageKey = rawPageKey && entry.row.resolvedVariantScope
      ? `${rawPageKey}#${entry.row.resolvedVariantScope}`
      : rawPageKey;
    const family = entry.row.resolvedFamily;
    if ((family && seenFamilies.has(family)) || (idKey && seenKeys.has(idKey)) || (pageKey && seenPages.has(pageKey))) {
      dedupedCount += 1;
      continue;
    }
    if (family) seenFamilies.add(family);
    if (idKey) seenKeys.add(idKey);
    if (pageKey) seenPages.add(pageKey);
    uniqueEntries.push(entry);
  }

  // Prune zero/weak-modifier head-only tail padding once strong modifier matches exist,
  // while preserving head-only fallback when a sparse catalog has zero modifier hits.
  const corePhraseLen = parsed.coreModifierTerms.length + parsed.headTerms.length;
  const deduped = (() => {
    // Modifier counts from different languages cannot be compared.
    if (uniqueEntries.some(e => e.translated)) return uniqueEntries;
    if (parsed.modifierTerms.length === 0 || uniqueEntries.length <= 1) return uniqueEntries;
    if (corePhraseLen >= 3 && uniqueEntries.some((e) => e.match.exact)) {
      const exactOrFull = uniqueEntries.filter((e) => e.match.tier >= 2);
      if (exactOrFull.length > 0) return exactOrFull;
    }
    const fullTier = uniqueEntries.filter((e) => e.match.tier >= 2);
    if (fullTier.length >= 3) return fullTier;
    const coreLen = parsed.coreModifierTerms.length;
    if (coreLen > 0) {
      const allCore = uniqueEntries.filter((e) => e.match.core_modifier_hits === coreLen);
      if (allCore.length > 0) return allCore;
      const anyCore = uniqueEntries.filter((e) => e.match.core_modifier_hits > 0);
      if (anyCore.length > 0) return anyCore;
    }
    if (parsed.requestedContainer && coreLen === 0) return uniqueEntries;
    const anyMod = uniqueEntries.filter((e) => e.match.modifier_hits > 0);
    return anyMod.length > 0 ? anyMod : uniqueEntries;
  })();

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
    if (observed && isDegraded &&
        !marketAssumed && page === 1 && !merchantId && priceMin == null && priceMax == null && !inStockOnly &&
        !scrubbed.redactions && scrubbed.text === rawQuery && !parsed.excludedPhrases.length &&
        !parsed.excludedIngredientIds.length && plainTitleMisses === rawRows.length &&
        observed.permitsRecovery(rawRows.length, resolvedMarket, servingCurrency, env, now()) &&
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

  const cardContext = { servingMarket: resolvedMarket, servingCurrency };
  const projectEntryCard = (entry) => toServedCard(entry, cardContext);
  const offset = (page - 1) * pageSize;
  if (!livePriceOn && priceFreshnessMode === 'off') {
    const pagedProducts = deduped.slice(offset, offset + pageSize).map(projectEntryCard);
    if (pagedProducts.some(card => card.match_method === 'localized_sku') &&
        !approvedStore(parsed.productEvidence)) {
      return emptyResult({ reason: 'filtered_out', emptyReason: 'filtered_out', market: resolvedMarket,
        marketAssumed, page, startedAt, now });
    }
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

  const hasExplicitFilter = priceMin != null || priceMax != null || inStockOnly;
  // When live merchant price overlay is off, freshness withholding and constraint filtering are pure
  // in-memory evaluations. Evaluate across the full deduped candidate list before slicing pages so
  // withheld items dropped on page 1 never shift page 2's offset, repeat items, or change `total`.
  if (!livePriceOn && hasExplicitFilter) {
    const allCards = deduped.map(projectEntryCard);
    const withheldAll = runWithholdOnBatch(allCards, { mode: priceFreshnessMode, nowMs: now() });
    const survivingCards = [];
    let droppedForConstraint = 0;
    for (const card of withheldAll.rows) {
      const violation = cardViolatesConstraints(card, { priceMin, priceMax, inStockOnly, servingCurrency });
      if (violation) {
        if (violation === 'withheld_constraint') droppedForConstraint += 1;
        continue;
      }
      survivingCards.push(card);
    }
    const pagedAccepted = survivingCards.slice(offset, offset + pageSize);
    if (pagedAccepted.some(card => card.match_method === 'localized_sku') &&
        !approvedStore(parsed.productEvidence)) {
      return emptyResult({ reason: 'filtered_out', emptyReason: 'filtered_out', market: resolvedMarket,
        marketAssumed, page, startedAt, now });
    }
    for (const card of pagedAccepted) {
      if (card && card[CONNECTED_FIRST_PARTY] !== undefined) delete card[CONNECTED_FIRST_PARTY];
    }
    const pageEmptyReason = pagedAccepted.length === 0
      ? (survivingCards.length < allCards.length ? 'filtered_out' : 'no_match')
      : undefined;
    const oldPriceSummary = {
      mode: priceFreshnessMode,
      ...withheldAll.counts,
      rows: pagedAccepted.length,
      dropped_for_constraint_count: droppedForConstraint,
    };
    return {
      status: 'success',
      success: true,
      products: pagedAccepted,
      total: survivingCards.length,
      page,
      page_size: pagedAccepted.length,
      has_more: offset + pagedAccepted.length < survivingCards.length,
      market: resolvedMarket,
      ...(marketAssumed ? { market_assumed: true } : {}),
      ...(pageEmptyReason ? { empty_reason: pageEmptyReason } : {}),
      metadata: {
        ...(degradedReason ? { partial: true, primary_recall_degraded: true, degraded_reason: degradedReason } : {}),
        search_decision: {
          final_decision: pagedAccepted.length > 0 ? 'products_returned' : pageEmptyReason,
        },
        name_search: {
          engine: 'catalog_name_search_v1',
          reason: degradedReason ? 'partial_ok' : 'ok',
          latency_ms: Math.max(0, now() - startedAt),
          ...metaCounts,
          old_price: oldPriceSummary,
        },
      },
    };
  }

  const overlayDeadlineAt = livePriceOn
    ? Math.min(deadlineAt, now() + configuredLiveBudgetMs)
    : now();
  const liveStats = livePriceOn
    ? {
        enabled: true,
        attempted: false,
        budget_ms: Math.max(0, overlayDeadlineAt - now()),
        rounds: 0,
        checked_count: 0,
        verified_count: 0,
        cache_hit_count: 0,
        drift_count: 0,
        gone_count: 0,
        dropped_gone_count: 0,
        dropped_price_count: 0,
        dropped_stock_count: 0,
        dropped_currency_count: 0,
        backfilled_count: 0,
        deadline_exceeded: false,
        error_reason: null,
      }
    : null;
  const oldPriceStats = priceFreshnessMode !== 'off'
    ? {
        mode: priceFreshnessMode,
        rows: 0,
        answered: 0,
        fresh: 0,
        old: 0,
        undated: 0,
        unasked: 0,
        unpriced: 0,
        connected_first_party_exempt: 0,
        lose_price: 0,
        withheld_count: 0,
        dropped_for_constraint_count: 0,
      }
    : null;

  const scanFromStartForLiveFilter = livePriceOn && hasExplicitFilter;
  const surviving = [];
  let cursor = scanFromStartForLiveFilter ? 0 : offset;
  const targetAcceptedCount = scanFromStartForLiveFilter ? offset + pageSize : pageSize;
  let droppedTotal = 0;
  let overlayHalted = false;
  let roundsUsed = 0;
  const maxChunks = Math.ceil(targetAcceptedCount / OVERLAY_BATCH_SIZE) + MAX_BACKFILL_ROUNDS;

  while (surviving.length < targetAcceptedCount && cursor < deduped.length) {
    const needed = targetAcceptedCount - surviving.length;
    const isBackfill = roundsUsed > 0 && (scanFromStartForLiveFilter ? cursor > targetAcceptedCount : cursor > offset);
    const batchSize = livePriceOn ? Math.min(needed, OVERLAY_BATCH_SIZE) : needed;
    const batchEntries = deduped.slice(cursor, cursor + batchSize);
    cursor += batchEntries.length;
    let batchCards = batchEntries.map(projectEntryCard);

    if (livePriceOn && !overlayHalted) {
      if (roundsUsed >= maxChunks) {
        overlayHalted = true;
      } else {
        const remainingOverlayMs = overlayDeadlineAt - now();
        if (remainingOverlayMs < MIN_OVERLAY_REMAINING_MS) {
          liveStats.deadline_exceeded = true;
          if (!liveStats.error_reason) liveStats.error_reason = 'budget_exhausted';
          overlayHalted = true;
        } else {
          roundsUsed += 1;
          liveStats.attempted = true;
          liveStats.rounds += 1;
          liveStats.checked_count += batchCards.length;
          const overlayRes = await runOverlayBatchWithBudget(
            overlayFn,
            batchCards,
            {
              env,
              market: resolvedMarket,
              nowMs: now(),
              requireExactVariant: true,
              pageDeadlineMs: remainingOverlayMs,
              liveBudgetMs: remainingOverlayMs,
              timeoutMs: Math.min(remainingOverlayMs, 1800),
            },
            remainingOverlayMs,
          );
          if (overlayRes.ok) {
            batchCards = overlayRes.cards;
            liveStats.verified_count += overlayRes.stats.verified_count;
            liveStats.cache_hit_count += overlayRes.stats.cache_hit_count;
            liveStats.drift_count += overlayRes.stats.drift_count;
            liveStats.gone_count += overlayRes.stats.gone_count;
            liveStats.dropped_gone_count += overlayRes.stats.dropped_gone_count;
            droppedTotal += overlayRes.stats.dropped_gone_count;
            if (overlayRes.stats.deadline_exceeded) liveStats.deadline_exceeded = true;
          } else {
            // Fail open to stored rows and stop retrying the overlay for the remainder of this page.
            liveStats.error_reason = overlayRes.reason;
            if (overlayRes.reason === 'overlay_timeout') liveStats.deadline_exceeded = true;
            overlayHalted = true;
          }
        }
      }
    }

    if (priceFreshnessMode !== 'off' && batchCards.length > 0) {
      const withheld = runWithholdOnBatch(batchCards, { mode: priceFreshnessMode, nowMs: now() });
      batchCards = withheld.rows;
      addOldPriceCounts(oldPriceStats, withheld.counts);
    }

    let keptFromBatch = 0;
    for (const card of batchCards) {
      if (surviving.length >= targetAcceptedCount) break;
      const violation = hasExplicitFilter
        ? cardViolatesConstraints(card, { priceMin, priceMax, inStockOnly, servingCurrency })
        : null;
      if (violation) {
        droppedTotal += 1;
        if (violation === 'withheld_constraint' && oldPriceStats) oldPriceStats.dropped_for_constraint_count += 1;
        else if (violation === 'price' && liveStats) liveStats.dropped_price_count += 1;
        else if (violation === 'stock' && liveStats) liveStats.dropped_stock_count += 1;
        else if (violation === 'currency' && liveStats) liveStats.dropped_currency_count += 1;
        continue;
      }
      surviving.push(card);
      keptFromBatch += 1;
    }
    if (isBackfill && keptFromBatch > 0 && liveStats) {
      liveStats.backfilled_count += keptFromBatch;
    }

    if (!hasExplicitFilter && (!livePriceOn || overlayHalted)) break;
  }

  const accepted = scanFromStartForLiveFilter
    ? surviving.slice(offset, offset + pageSize)
    : surviving;

  // Recheck at the last synchronous boundary after all asynchronous reads.
  if (accepted.some(card => card.match_method === 'localized_sku') &&
      !approvedStore(parsed.productEvidence)) {
    return emptyResult({ reason:'filtered_out', emptyReason:'filtered_out', market:resolvedMarket,
      marketAssumed, page, startedAt, now });
  }

  // Recompute final page row count on served rows when constraint drops or filtered paging sliced rows.
  if (oldPriceStats && (scanFromStartForLiveFilter || oldPriceStats.dropped_for_constraint_count > 0)) {
    oldPriceStats.rows = accepted.length;
  }

  // Never leave internal tracking symbols on served cards after freshness checks finish.
  for (const card of accepted) {
    if (card && card[CONNECTED_FIRST_PARTY] !== undefined) delete card[CONNECTED_FIRST_PARTY];
  }

  const adjustedTotal = scanFromStartForLiveFilter
    ? (cursor >= deduped.length ? surviving.length : Math.max(offset + accepted.length, deduped.length - droppedTotal))
    : (offset >= deduped.length ? deduped.length : Math.max(offset + accepted.length, deduped.length - droppedTotal));
  const hasMore = scanFromStartForLiveFilter
    ? (surviving.length > offset + accepted.length || cursor < deduped.length)
    : (cursor < deduped.length);
  const pageEmptyReason = accepted.length === 0
    ? ((scanFromStartForLiveFilter ? (surviving.length === 0 && droppedTotal > 0) : (droppedTotal > 0)) ? 'filtered_out' : 'no_match')
    : undefined;
  return {
    status: 'success',
    success: true,
    products: accepted,
    total: adjustedTotal,
    page,
    page_size: accepted.length,
    has_more: hasMore,
    market: resolvedMarket,
    ...(marketAssumed ? { market_assumed: true } : {}),
    ...(pageEmptyReason ? { empty_reason: pageEmptyReason } : {}),
    metadata: {
      ...(degradedReason ? { partial: true, primary_recall_degraded: true, degraded_reason: degradedReason } : {}),
      search_decision: {
        final_decision: accepted.length > 0 ? 'products_returned' : pageEmptyReason,
      },
      name_search: {
        engine: 'catalog_name_search_v1',
        reason: degradedReason ? 'partial_ok' : 'ok',
        latency_ms: Math.max(0, now() - startedAt),
        ...metaCounts,
        ...(liveStats ? { live_price: liveStats } : {}),
        ...(oldPriceStats ? { old_price: oldPriceStats } : {}),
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
  isConnectedFirstPartyRow,
  isLivePriceEnabled,
  pageKeyOf,
  foldNameText,
  DEFAULT_BUDGET_MS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  UNPRICED_MARKET_REASON,
  LIVE_PRICE_FLAG,
  LIVE_PRICE_BUDGET_FLAG,
  DEFAULT_LIVE_PRICE_BUDGET_MS,
  OFFER_BINDING,
  getOfferBinding,
  evaluateOfferForAgenPazPreview,
  _resetPriceCheckedAtStateForTest: resetPriceCheckedAtStateForTest,
};
