const brandDictionaryCache = require('./brandDictionaryCache');
// Meitu roster and catalog spellings: reviewed aliases, not guessed short brand tokens.
const MEITU_BRAND_ALIASES = require('../../data/beauty/meitu_brand_aliases.json');

const STATIC_BRAND_ALIASES = Object.freeze({
  ...MEITU_BRAND_ALIASES,
  tom_ford: ['tom ford', 'tomford', 'tf'],
  jo_malone: ['jo malone london', 'jo malone', 'jomalone', 'jomalonelondon'],
  byredo: ['byredo'],
  dior: ['dior', 'christian dior'],
  chanel: ['chanel'],
  ysl: ['yves saint laurent', 'ysl', 'ysl beauty', 'yves saint laurent beauty'],
  armani: ['armani beauty', 'giorgio armani beauty', 'giorgio armani', 'armani'],
  gucci: ['gucci beauty', 'gucci'],
  prada: ['prada beauty', 'prada'],
  valentino: ['valentino beauty', 'valentino'],
  givenchy: ['givenchy beauty', 'givenchy'],
  fenty_beauty: ['fenty beauty', 'fentybeauty', 'fenty'],
  rare_beauty: ['rare beauty', 'rarebeauty'],
  charlotte_tilbury: ['charlotte tilbury', 'charlottetilbury'],
  nars: ['nars'],
  clinique: ['clinique'],
  shiseido: ['shiseido'],
  laneige: ['laneige'],
  innisfree: ['innisfree'],
  the_ordinary: ['the ordinary', 'theordinary'],
  cerave: ['cerave', 'cera ve'],
  la_roche_posay: ['la roche posay', 'larocheposay', 'la roche-posay'],
  kiehls: ["kiehl's", 'kiehls', 'kiehl s'],
  tatcha: ['tatcha'],
  drunk_elephant: ['drunk elephant', 'drunkelephant'],
  la_mer: ['la mer', 'lamer'],
  diptyque: ['diptyque'],
  le_labo: ['le labo', 'lelabo'],
  mac_cosmetics: ['mac cosmetics', 'm a c cosmetics', 'm a c', 'mac'],
  estee_lauder: ['estee lauder', 'esteelauder'],
  lancome: ['lancome'],
  glossier: ['glossier'],
  milk_makeup: ['milk makeup', 'milkmakeup'],
  tower_28: ['tower 28 beauty', 'tower 28', 'tower28'],
  supergoop: ['supergoop'],
  make_up_for_ever: ['make up for ever', 'makeup forever', 'make up forever'],
  urban_decay: ['urban decay', 'urbandecay'],
  too_faced: ['too faced', 'toofaced'],
  bobbi_brown: ['bobbi brown', 'bobbibrown'],
  laura_mercier: ['laura mercier', 'lauramercier'],
  hourglass: ['hourglass'],
  huda_beauty: ['huda beauty', 'hudabeauty'],
  pat_mcgrath: ['pat mcgrath labs', 'pat mcgrath', 'patmcgrath'],
  westman_atelier: ['westman atelier', 'westmanatelier'],
  patrick_ta: ['patrick ta', 'patrickta'],
  summer_fridays: ['summer fridays', 'summerfridays'],
  sol_de_janeiro: ['sol de janeiro', 'soldejaneiro'],
  rhode: ['rhode'],
  merit: ['merit beauty', 'merit'],
  saie: ['saie'],
  haus_labs: ['haus labs', 'hauslabs'],
  glow_recipe: ['glow recipe', 'glowrecipe'],
  paulas_choice: ["paula's choice", 'paulas choice', 'paulaschoice'],
  youth_to_the_people: ['youth to the people', 'youthtothepeople'],
  sunday_riley: ['sunday riley', 'sundayriley'],
  ole_henriksen: ['ole henriksen', 'olehenriksen'],
  dermalogica: ['dermalogica'],
  naturium: ['naturium'],
  biossance: ['biossance'],
  first_aid_beauty: ['first aid beauty', 'firstaidbeauty'],
  pixi_beauty: ['pixi beauty', 'pixibeauty', 'pixi'],
  moroccanoil: ['moroccanoil', 'moroccan oil'],
  gisou: ['gisou'],
  biologique_recherche: ['biologique recherche', 'biologiquerecherche'],
  nuxe: ['nuxe'],
  jurlique: ['jurlique'],
  pattern_beauty: ['pattern beauty', 'patternbeauty'],
  jvn: ['jvn'],
  fable_and_mane: ['fable and mane', 'fable & mane', 'fableandmane'],
  living_proof: ['living proof', 'livingproof'],
  r_and_co: ['r+co', 'r co', 'randco'],
  dae: ['dae'],
  ilia: ['ilia'],
  kosas: ['kosas'],
  kylie_cosmetics: ['kylie cosmetics', 'kyliecosmetics', 'kylie'],
  sigma_beauty: ['sigma beauty', 'sigmabeauty', 'sigma'],
  zara: ['zara'],
  uniqlo: ['uniqlo'],
  lululemon: ['lululemon', 'lulu lemon'],
  alo_yoga: ['alo yoga', 'aloyoga', 'alo'],
  free_people: ['free people', 'freepeople'],
  skims: ['skims'],
  arcteryx: ['arc teryx', "arc'teryx", 'arcteryx'],
  new_balance: ['new balance', 'newbalance'],
  adidas: ['adidas'],
  nike: ['nike'],
  hm: ['h&m', 'hm'],
  mango: ['mango'],
});

const BEAUTY_BRAND_ALIAS_KEYS = new Set([
  ...Object.keys(MEITU_BRAND_ALIASES),
  'tom_ford',
  'jo_malone',
  'byredo',
  'dior',
  'chanel',
  'ysl',
  'armani',
  'gucci',
  'prada',
  'valentino',
  'givenchy',
  'fenty_beauty',
  'rare_beauty',
  'charlotte_tilbury',
  'nars',
  'clinique',
  'shiseido',
  'laneige',
  'innisfree',
  'the_ordinary',
  'cerave',
  'la_roche_posay',
  'kiehls',
  'tatcha',
  'drunk_elephant',
  'la_mer',
  'diptyque',
  'le_labo',
  'mac_cosmetics',
  'estee_lauder',
  'lancome',
  'glossier',
  'milk_makeup',
  'tower_28',
  'supergoop',
  'make_up_for_ever',
  'urban_decay',
  'too_faced',
  'bobbi_brown',
  'laura_mercier',
  'hourglass',
  'huda_beauty',
  'pat_mcgrath',
  'westman_atelier',
  'patrick_ta',
  'summer_fridays',
  'sol_de_janeiro',
  'rhode',
  'merit',
  'saie',
  'haus_labs',
  'glow_recipe',
  'paulas_choice',
  'youth_to_the_people',
  'sunday_riley',
  'ole_henriksen',
  'dermalogica',
  'naturium',
  'biossance',
  'first_aid_beauty',
  'pixi_beauty',
  'moroccanoil',
  'gisou',
  'biologique_recherche',
  'nuxe',
  'jurlique',
  'pattern_beauty',
  'jvn',
  'fable_and_mane',
  'living_proof',
  'r_and_co',
  'dae',
  'ilia',
  'kosas',
  'kylie_cosmetics',
  'sigma_beauty',
]);

const BRAND_SUFFIX_TOKENS = new Set([
  'beauty',
  'cosmetic',
  'cosmetics',
  'fragrance',
  'perfume',
  'parfum',
  'makeup',
]);

// Generic category/product nouns that legitimately appear INSIDE vendor names
// ("Briogeo Hair Care", "Soap & Glory") but must never stand alone as a
// dynamic brand alias: a bare "hair" alias brand-matches every "hair …" query.
// They stay usable inside multi-token phrases; a phrase made only of them is
// no alias at all.
const GENERIC_CATEGORY_TOKENS = new Set([
  'hair',
  'skin',
  'skincare',
  'face',
  'facial',
  'body',
  'care',
  'lip',
  'lips',
  'eye',
  'eyes',
  'nail',
  'nails',
  'lash',
  'lashes',
  'brow',
  'brows',
  'scalp',
  'bath',
  'hand',
  'hands',
  'foot',
  'feet',
  'tooth',
  'teeth',
  'oral',
  'serum',
  'serums',
  'cream',
  'creams',
  'lotion',
  'lotions',
  'cleanser',
  'cleansers',
  'toner',
  'toners',
  'shampoo',
  'conditioner',
  'mask',
  'masks',
  'balm',
  'balms',
  'scrub',
  'scrubs',
  'soap',
  'soaps',
  'mist',
  'mists',
  'oil',
  'oils',
  'gel',
  'gels',
  'wash',
  'spray',
  'sunscreen',
  'moisturizer',
  'moisturizers',
  'treatment',
  'treatments',
  'wellness',
  'health',
]);

const BRAND_STOP_TOKENS = new Set([
  'the',
  'for',
  'with',
  'from',
  'and',
  'shop',
  'store',
  'official',
  'products',
  'product',
  'best',
  'buy',
  'gift',
  'gifts',
  'set',
  'kits',
  'kit',
]);

function normalizeBrandText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[`’'".·•,!？?()[\]{}|/\\:+_*#~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeBrandText(value) {
  return normalizeBrandText(value)
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function toCanonicalBrandLabel(raw) {
  return tokenizeBrandText(raw).join(' ');
}

function isSingleShortBrandAlias(normalizedAlias) {
  const tokens = tokenizeBrandText(normalizedAlias);
  return tokens.length === 1 && tokens[0].length <= 3;
}

function isInitialismBrandAlias(normalizedAlias) {
  const tokens = tokenizeBrandText(normalizedAlias);
  return tokens.length > 1 && tokens.every((token) => token.length === 1);
}

function matchesBrandAliasInNormalizedText(normalizedText, normalizedAlias) {
  const text = normalizeBrandText(normalizedText);
  const alias = normalizeBrandText(normalizedAlias);
  if (!text || !alias) return false;

  if (isSingleShortBrandAlias(alias)) {
    return tokenizeBrandText(text).includes(alias);
  }

  if (isInitialismBrandAlias(alias)) {
    return (
      text === alias ||
      text.includes(` ${alias} `) ||
      text.startsWith(`${alias} `) ||
      text.endsWith(` ${alias}`)
    );
  }

  // Token-boundary matches only. A bare `text.includes(alias)` lets a
  // multi-word alias span the gap between OTHER words' characters: the
  // "r co" of r_and_co is a substring of "hai[r co]nditioner", so every
  // "<word ending in r> conditioner" query resolved the R+Co brand — and a
  // compacted `includes` ("rco" in "hairconditioner") has the same hole.
  if (
    text === alias ||
    text.includes(` ${alias} `) ||
    text.startsWith(`${alias} `) ||
    text.endsWith(` ${alias}`)
  ) {
    return true;
  }

  // Compact form ("tomford" for "tom ford", "randco" for "r and co"): a
  // contiguous run of whole text tokens, joined without spaces, must equal
  // the compacted alias — never a substring of the middle of a token run.
  const compactAlias = alias.replace(/\s+/g, '');
  if (!compactAlias) return false;
  const textTokens = tokenizeBrandText(text);
  for (let start = 0; start < textTokens.length; start += 1) {
    let joined = '';
    for (let end = start; end < textTokens.length; end += 1) {
      joined += textTokens[end];
      if (joined.length > compactAlias.length) break;
      if (joined === compactAlias) return true;
    }
  }
  return false;
}

function matchesExactArticleElidedBrandQuery(normalizedQuery, normalizedAlias) {
  const query = normalizeBrandText(normalizedQuery);
  const alias = normalizeBrandText(normalizedAlias);
  if (!query || !alias) return false;

  const articleElidedAlias = alias.replace(/^(?:the|a|an)\s+/, '').trim();
  return (
    articleElidedAlias !== alias &&
    articleElidedAlias.length >= 5 &&
    query === articleElidedAlias
  );
}

function collectDynamicBrandAliases(candidateProducts = []) {
  const out = new Set();
  for (const product of Array.isArray(candidateProducts) ? candidateProducts : []) {
    if (!product || typeof product !== 'object') continue;
    const rawCandidates = [
      product.brand,
      product.brand_name,
      product.vendor,
      product.manufacturer,
      product.seed_data?.brand,
    ];
    for (const raw of rawCandidates) {
      const normalized = normalizeBrandText(raw);
      if (!normalized) continue;
      const tokens = tokenizeBrandText(normalized).filter(
        (token) =>
          token.length >= 2 &&
          !BRAND_STOP_TOKENS.has(token) &&
          !BRAND_SUFFIX_TOKENS.has(token),
      );
      if (!tokens.length) continue;
      const phraseTokens = tokens.slice(0, 4);
      const phrase = phraseTokens.join(' ');
      if (
        phrase.length >= 3 &&
        phraseTokens.some((token) => !GENERIC_CATEGORY_TOKENS.has(token))
      ) {
        out.add(phrase);
      }
      for (const token of tokens) {
        if (token.length >= 4 && !GENERIC_CATEGORY_TOKENS.has(token)) out.add(token);
      }
    }
    if (out.size >= 256) break;
  }
  return Array.from(out);
}

function detectBrandByStaticAliases(normalizedQuery) {
  const matches = [];
  for (const aliases of Object.values(STATIC_BRAND_ALIASES)) {
    const sortedAliases = [...aliases].sort((a, b) => String(b || '').length - String(a || '').length);
    let matchedAlias = null;
    for (const alias of sortedAliases) {
      const normalizedAlias = normalizeBrandText(alias);
      if (!normalizedAlias) continue;
      if (
        matchesBrandAliasInNormalizedText(normalizedQuery, normalizedAlias) ||
        matchesExactArticleElidedBrandQuery(normalizedQuery, normalizedAlias)
      ) {
        matchedAlias = normalizedAlias;
        break;
      }
    }
    if (!matchedAlias) continue;
    const canonical = toCanonicalBrandLabel(aliases[0]);
    matches.push(canonical);
    if (matchedAlias !== canonical) {
      matches.push(toCanonicalBrandLabel(matchedAlias));
    }
  }
  return Array.from(new Set(matches));
}

// Single-word catalog beauty brands that are also ordinary English words. Read
// as a brand only when the query IS the brand ("Bubble"); "bubble bath",
// "whipped body butter", "benefits of niacinamide" keep their plain meaning.
// Reviewed 2026-09-25 against all 164 single-token keys that qualify as catalog
// beauty brands in prod; a new brand that collides with a word must be added here.
const AMBIGUOUS_SINGLE_WORD_CATALOG_BRANDS = new Set([
  'aida',
  'benefit',
  'boto',
  'bubble',
  'catkin',
  'hersteller',
  'inertia',
  // KISS (lashes/nails) is an onboarded US brand (2026-09-25) with no rows yet; once it has
  // 3, "kiss proof lipstick" would otherwise become a KISS brand filter.
  'kiss',
  'lagom',
  'merit',
  'organist',
  'rhode',
  'tsubaki',
  'whipped',
]);

// Suffix-stripped catalog brand names that are also ordinary words or phrases. The
// stripped name is only ever matched when the query IS the name, but a buyer typing
// "first aid", "self" or "flower" alone is not asking for First Aid Beauty, Self Beauty
// or Flower Beauty. Reviewed 2026-09-25 against all 55 stripped names prod's 335
// qualifying brands produce; a new collision must be added here.
const AMBIGUOUS_STRIPPED_CATALOG_BRAND_NAMES = new Set([
  'aya',
  'benefit',
  'first aid',
  'flower',
  'lime',
  'note',
  'rare',
  'self',
  'sigma',
  'terra',
]);

// Catalog spellings that END in a market / channel word and are a DIFFERENT brand from the name in
// front of it ("<name> store", a brand, beside "<name>", another): reviewed, pinned, and never
// bound as a sibling spelling (GATEWAY_CATALOG_BRAND_SIBLING_SPELLINGS). A listed spelling has no
// siblings and is nobody's sibling; listing the bare name instead keeps it apart from every
// suffixed spelling. A string rule cannot tell a brand named "<name> store" from <name>'s own
// store, so this list is where that knowledge goes.
//
// EMPTY: the owner read the real families (2026-11-12) and none is two brands.
//
// HOW AN ENTRY IS WRITTEN: as the dictionary writes the spelling -- lower case, accents folded,
// words separated by one space ("pallor usa"). A test refuses any other form, so the list stays
// readable. HOW IT IS COMPARED: on the spelling's identity (spaces and hyphens removed, the form
// the SQL binds), so "pal lor usa", "pallor-usa" and "pallorusa" are the same listed spelling;
// the entries are folded to that identity when the list is loaded, whatever form they are in.
const REVIEWED_NOT_SIBLING_SPELLINGS = Object.freeze([]);

function isCanonicalReviewedSpelling(entry) {
  return typeof entry === 'string' && entry !== '' && brandDictionaryCache.brandDictionaryKey(entry) === entry;
}

function loadReviewedSpellingIdentities(entries) {
  return new Set(entries.map((entry) => brandDictionaryCache.brandSpellingIdentity(entry)).filter(Boolean));
}
let reviewedNotSiblingIdentities = loadReviewedSpellingIdentities(REVIEWED_NOT_SIBLING_SPELLINGS);

function isReviewedNotSibling(spelling) {
  return reviewedNotSiblingIdentities.has(brandDictionaryCache.brandSpellingIdentity(spelling));
}

// Test seam: replace the list through the SAME loader the shipped list goes through. Returns a
// function that puts the shipped list back.
function __setReviewedNotSiblingSpellingsForTest(entries) {
  reviewedNotSiblingIdentities = loadReviewedSpellingIdentities(entries);
  return () => { reviewedNotSiblingIdentities = loadReviewedSpellingIdentities(REVIEWED_NOT_SIBLING_SPELLINGS); };
}

// The two ambiguous-word lists, on the same identity: a family is the family however it is spaced.
const AMBIGUOUS_FAMILY_IDENTITIES = new Set(
  [...AMBIGUOUS_STRIPPED_CATALOG_BRAND_NAMES, ...AMBIGUOUS_SINGLE_WORD_CATALOG_BRANDS]
    .map((name) => brandDictionaryCache.brandSpellingIdentity(name)),
);

// The query's own words, minus framing ("shop", "products") and brand suffixes
// ("beauty", "makeup"): what the buyer typed as the brand name, when the query is only that.
function coreBrandQueryTokens(normalizedQuery) {
  return tokenizeBrandText(normalizedQuery).filter(
    (token) => !BRAND_STOP_TOKENS.has(token) && !BRAND_SUFFIX_TOKENS.has(token),
  );
}

// "Danessa Myricks" for the catalog brand "Danessa Myricks Beauty"
// (GATEWAY_CATALOG_BRAND_LONG_TAIL, default OFF -> always null). Brand-only by
// construction: the WHOLE core query must equal the stripped name.
function matchStrippedCatalogBeautyBrand(normalizedQuery) {
  const coreTokens = coreBrandQueryTokens(normalizedQuery);
  const core = coreTokens.join(' ');
  if (!core) return null;
  // The name alone first; then (GATEWAY_CATALOG_BRAND_STRIPPED_CATEGORY) a multi-token
  // stripped name leading the query with more words after it ("Danessa Myricks blush").
  const hit =
    brandDictionaryCache.matchCatalogBeautyBrandByStrippedName(core) ||
    brandDictionaryCache.matchCatalogBeautyBrandByStrippedLeadingSpan(coreTokens);
  if (!hit) return null;
  const alias = normalizeBrandText(hit.alias);
  if (AMBIGUOUS_STRIPPED_CATALOG_BRAND_NAMES.has(alias) || AMBIGUOUS_SINGLE_WORD_CATALOG_BRANDS.has(alias)) {
    return null;
  }
  return hit;
}

// A brand the static lexicon does not list, recognised because the catalog
// stocks it as predominantly beauty (brandDictionaryCache.matchCatalogBeautyBrand;
// GATEWAY_CATALOG_BEAUTY_BRAND_CONTRACT, default OFF -> always null).
function resolveCatalogBeautyBrandQuery(normalizedQuery, queryText, options = {}) {
  const hit =
    brandDictionaryCache.matchCatalogBeautyBrand(normalizedQuery, {
      isWeakRegularKey: (key) => AMBIGUOUS_SINGLE_WORD_CATALOG_BRANDS.has(key),
    }) ||
    matchStrippedCatalogBeautyBrand(normalizedQuery);
  if (!hit) return null;
  const queryTokens = tokenizeBrandText(normalizedQuery);
  const aliasTokens = new Set(tokenizeBrandText(hit.alias));
  const brandTokens = new Set(tokenizeBrandText(hit.brand));
  const meaningfulRemainder = queryTokens.filter(
    (token) =>
      !aliasTokens.has(token) &&
      !brandTokens.has(token) &&
      !BRAND_STOP_TOKENS.has(token) &&
      !BRAND_SUFFIX_TOKENS.has(token),
  );
  const brandOnly = meaningfulRemainder.length === 0;
  const brandKeyTokens = tokenizeBrandText(hit.brand);
  if (!brandOnly && brandKeyTokens.length === 1 && AMBIGUOUS_SINGLE_WORD_CATALOG_BRANDS.has(brandKeyTokens[0])) {
    return null;
  }
  return {
    matched: true,
    brand_like: true,
    // One key per catalog brand whatever spelling matched ("roundlab" and
    // "round lab" both resolve to catalog:round lab), so two resolutions of the
    // same brand compare equal.
    brand_key: `catalog:${hit.brand}`,
    brand: toCanonicalBrandLabel(hit.brand),
    alias: normalizeBrandText(hit.alias),
    explicit_category: hasExplicitCategoryHint(queryText, options?.intent || null),
    brand_only: brandOnly,
    detection_mode: 'catalog_beauty',
    contract: 'brand_browse',
  };
}

// THE bound spellings of a contract brand, beyond the key it already carries
// (GATEWAY_CATALOG_BRAND_SIBLING_SPELLINGS, default OFF -> always []). Both recall lanes, the
// serving gate and the ranker read this ONE function, keyed on the contract's brand_key, so
// they cannot bind different families.
//   * Only a catalog-derived brand (`catalog:<key>`) has siblings. A static-lexicon brand keeps
//     its reviewed aliases, and with GATEWAY_REVIEWED_BRAND_STORED_NAMES the catalog's names for it.
//   * A family whose shared name is on either ambiguous list has none: "lime" beside
//     "lime uk" is a word first.
//   * A sibling the static lexicon names belongs to that reviewed brand, not to this family.
//   * A spelling on REVIEWED_NOT_SIBLING_SPELLINGS is another brand: it binds nothing and is
//     bound by nothing.
const STATIC_LEXICON_NAMES = new Map();
function staticLexiconNames(key) {
  if (!STATIC_LEXICON_NAMES.has(key)) {
    STATIC_LEXICON_NAMES.set(key, detectBrandByStaticAliases(normalizeBrandText(key)).length > 0);
  }
  return STATIC_LEXICON_NAMES.get(key);
}

// The reviewed brand a name is, when it is nothing else. Reading a name in full takes about 1 ms, and this is asked about every
// brand name in the catalog after each load: a name that is exactly a reviewed one is known, and one that holds none is not read.
let reviewedNames = null;
function loadReviewedNames() {
  const brands = new Map();
  for (const key of BEAUTY_BRAND_ALIAS_KEYS) {
    for (const alias of (STATIC_BRAND_ALIASES[key] || []).map(normalizeBrandText)) {
      brands.set(alias, brands.has(alias) && brands.get(alias) !== key ? null : key);
    }
  }
  return { brands, joined: [...new Set([...brands.keys()].map((alias) => alias.replace(/^(?:the|a|an)\s+/, '').replace(/\s+/g, '')))].filter(Boolean) };
}
function reviewedBrandOf(name) {
  reviewedNames ||= loadReviewedNames();
  const text = normalizeBrandText(name);
  if (reviewedNames.brands.get(text)) return reviewedNames.brands.get(text);
  const joined = text.replace(/\s+/g, '');
  if (!reviewedNames.joined.some((alias) => joined.includes(alias))) return null;
  const read = resolveBeautyBrandBrowseQuery(name);
  return read.brand_only && read.detection_mode === 'static_beauty' ? read.brand_key : null;
}

function resolveBoundBrandSiblingSpellings(brand) {
  const brandKey = String((brand && brand.brand_key) || '');
  const catalogKey = /^catalog:(.+)$/.exec(brandKey);
  if (!catalogKey) {
    return brandDictionaryCache.reviewedBrandStoredNames(brandKey, reviewedBrandOf)
      .filter((name) => !isReviewedNotSibling(name) && ![brand.canonical, brand.alias].includes(name));
  }
  const key = catalogKey[1];
  if (isReviewedNotSibling(key)) return [];
  const { siblings } = brandDictionaryCache.resolveBrandSiblingSpellings(key, brand.alias || key);
  if (!siblings.length) return [];
  if (AMBIGUOUS_FAMILY_IDENTITIES.has(brandDictionaryCache.brandSpellingIdentity(brandDictionaryCache.brandFamilyName(key)))) {
    return [];
  }
  return siblings.filter((sibling) => !isReviewedNotSibling(sibling) && !staticLexiconNames(sibling));
}

function resolveBeautyBrandBrowseQuery(queryText, options = {}) {
  const normalizedQuery = normalizeBrandText(queryText);
  if (!normalizedQuery) {
    return {
      matched: false,
      brand_like: false,
      brand: null,
      alias: null,
      explicit_category: false,
      brand_only: false,
      detection_mode: null,
      contract: null,
    };
  }

  const matches = [];
  for (const [brandKey, aliases] of Object.entries(STATIC_BRAND_ALIASES)) {
    if (!BEAUTY_BRAND_ALIAS_KEYS.has(brandKey)) continue;
    const sortedAliases = [...aliases].sort((a, b) => String(b || '').length - String(a || '').length);
    for (const alias of sortedAliases) {
      const normalizedAlias = normalizeBrandText(alias);
      if (!normalizedAlias) continue;
      if (
        !matchesBrandAliasInNormalizedText(normalizedQuery, normalizedAlias) &&
        !matchesExactArticleElidedBrandQuery(normalizedQuery, normalizedAlias)
      ) {
        continue;
      }
      matches.push({
        brand_key: brandKey,
        brand: toCanonicalBrandLabel(aliases[0]),
        alias: normalizedAlias,
      });
      break;
    }
  }

  if (!matches.length) {
    const catalogBeauty = resolveCatalogBeautyBrandQuery(normalizedQuery, queryText, options);
    if (catalogBeauty) return catalogBeauty;
    return {
      matched: false,
      brand_like: Boolean(detectBrandEntities(queryText, options).brand_like),
      brand: null,
      alias: null,
      explicit_category: hasExplicitCategoryHint(queryText, options?.intent || null),
      brand_only: false,
      detection_mode: null,
      contract: null,
    };
  }

  const best = matches.sort((left, right) => right.alias.length - left.alias.length)[0];
  const queryTokens = tokenizeBrandText(normalizedQuery);
  const aliasTokens = new Set(tokenizeBrandText(best.alias));
  const brandTokens = new Set(tokenizeBrandText(best.brand));
  const remainingTokens = queryTokens.filter((token) => !aliasTokens.has(token) && !brandTokens.has(token));
  const explicitCategory = hasExplicitCategoryHint(queryText, options?.intent || null);
  const meaningfulRemainder = remainingTokens.filter(
    (token) => !BRAND_STOP_TOKENS.has(token) && !BRAND_SUFFIX_TOKENS.has(token),
  );
  // A compact alias such as "jungsaemmool" consumes the whole query even when
  // the matched canonical alias is spaced ("jung saem mool"). The token-set
  // subtraction above cannot see that match and otherwise invents a remainder.
  const exactCompactedAlias =
    normalizedQuery.replace(/\s+/g, '') === best.alias.replace(/\s+/g, '');

  return {
    matched: true,
    brand_like: true,
    brand_key: best.brand_key,
    brand: best.brand,
    alias: best.alias,
    explicit_category: explicitCategory,
    brand_only: exactCompactedAlias || meaningfulRemainder.length === 0,
    detection_mode: 'static_beauty',
    contract: 'brand_browse',
  };
}

function detectBrandByDynamicAliases(normalizedQuery, candidateProducts = []) {
  const dynamicAliases = collectDynamicBrandAliases(candidateProducts);
  if (!dynamicAliases.length) return [];
  const matches = [];
  for (const alias of dynamicAliases) {
    if (matchesBrandAliasInNormalizedText(normalizedQuery, alias)) {
      matches.push(alias);
    }
  }
  return Array.from(new Set(matches));
}

function detectBrandByHeuristic(normalizedQuery) {
  const matches = [];
  const suffixPattern = /\b([a-z0-9][a-z0-9&\-\s]{0,48})\s+(beauty|cosmetics?|fragrance|perfume|parfum)\b/g;
  let hit = suffixPattern.exec(normalizedQuery);
  while (hit) {
    const left = tokenizeBrandText(hit[1]).filter((token) => !BRAND_STOP_TOKENS.has(token));
    if (left.length > 0) {
      matches.push(`${left.join(' ')} ${hit[2]}`);
    }
    hit = suffixPattern.exec(normalizedQuery);
  }
  return Array.from(new Set(matches.map((item) => toCanonicalBrandLabel(item))));
}

function detectBrandEntities(queryText, options = {}) {
  const normalizedQuery = normalizeBrandText(queryText);
  if (!normalizedQuery) {
    return {
      brand_like: false,
      brands: [],
      detection_mode: null,
    };
  }

  const staticMatches = detectBrandByStaticAliases(normalizedQuery);
  if (staticMatches.length) {
    return {
      brand_like: true,
      brands: staticMatches,
      detection_mode: 'static',
    };
  }

  // Catalog-wide brand dictionary (GATEWAY_DYNAMIC_BRAND_DETECT). Recognizes a
  // brand that EXISTS in the catalog even when the recalled candidates don't
  // include it — breaking the candidate-bootstrap chicken-and-egg that left
  // "The Ordinary"/"Skin1004"/"Anuko" undetected. No-op (returns null) when the
  // flag is off or the cache is empty, so detection stays byte-identical today.
  const catalogMatch = brandDictionaryCache.matchCatalogBrand(normalizedQuery);
  if (catalogMatch) {
    return {
      brand_like: true,
      brands: [catalogMatch],
      detection_mode: 'catalog',
    };
  }

  const dynamicMatches = detectBrandByDynamicAliases(
    normalizedQuery,
    Array.isArray(options?.candidateProducts) ? options.candidateProducts : [],
  );
  if (dynamicMatches.length) {
    return {
      brand_like: true,
      brands: dynamicMatches,
      detection_mode: 'dynamic',
    };
  }

  const heuristicMatches = detectBrandByHeuristic(normalizedQuery);
  if (heuristicMatches.length) {
    return {
      brand_like: true,
      brands: heuristicMatches,
      detection_mode: 'heuristic',
    };
  }

  return {
    brand_like: false,
    brands: [],
    detection_mode: null,
  };
}

function hasExplicitCategoryHint(queryText, intent = null) {
  const normalized = normalizeBrandText(queryText);
  if (!normalized) return false;
  if (
    /\b(perfume|fragrance|parfum|cologne|body mist|lingerie|underwear|bra|bralette|panties|sleepwear|loungewear|pajamas?|blazer|cardigan|dress|robe|shirt|tee|t shirt|tshirt|top|tank|sweater|hoodie|sweatshirt|jacket|coat|parka|windbreaker|leggings|jeans|trousers|pants|shorts|skirt|activewear|athleisure|sports bra|yoga set|matching set|sneakers?|shoes?|boots?|sandals?|heels?|skincare|serum|toner|lipstick|mascara|foundation|brush|tool|shampoo|conditioner)\b/.test(
      normalized,
    )
  ) {
    return true;
  }
  const categories = Array.isArray(intent?.category?.required) ? intent.category.required : [];
  return categories.length > 0;
}

function buildBrandQueryVariants(queryText, brands = []) {
  const normalizedQuery = normalizeBrandText(queryText);
  const variants = [];
  const seen = new Set();
  const push = (value) => {
    const normalized = normalizeBrandText(value);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    variants.push(normalized);
  };

  push(normalizedQuery);
  for (const brand of Array.isArray(brands) ? brands : []) {
    push(brand);
    const tokens = tokenizeBrandText(brand);
    if (!tokens.length) continue;
    if (BRAND_SUFFIX_TOKENS.has(tokens[tokens.length - 1]) && tokens.length > 1) {
      push(tokens.slice(0, -1).join(' '));
    }
    if (tokens.length >= 2) {
      push(tokens.join(''));
    }
  }

  return variants.slice(0, 8);
}


// Request-framing words that carry NO retrieval intent of their own.
//
// A brand query in a chat UI is almost never the bare token. Users type "show me Murad products",
// and until this list existed that phrasing was a different query class from "Murad": the bare form
// took the verbatim path below and returned 12 Murad products, while the natural form kept "show",
// "me" and "products" as content tokens and returned a LIZUSH bath bomb whose title happens to end
// "bath & body products". "Murad products" returned nothing at all. Measured live on agent.pivota.cc
// 2026-08-31 against gateway-00081-lay, with /internal/diag/brand-dict confirming the brand WAS
// detected on every one of those phrasings — the detection was never the problem.
//
// Membership rule, so this list stays safe to extend: a token belongs here only if dropping it can
// never change WHICH products answer. Request verbs ("show", "find"), function words ("me", "for",
// "a") and generic container nouns ("products", "items", "collection") qualify. Words that steer
// retrieval do NOT, however filler they sound: "new" (new arrivals), "best"/"top" (ranking),
// "cheap"/"sale" (price), and every category noun. When in doubt, leave it out — a token left here
// only preserves today's behaviour, while a wrong one silently deletes a constraint the user typed.
const BRAND_QUERY_FILLER_TOKENS = new Set([
  // articles, pronouns, copulas
  'a', 'an', 'the', 'i', 'im', 'me', 'my', 'we', 'us', 'our', 'you', 'your', 'it', 'is', 'am', 'are',
  // request verbs
  'show', 'find', 'get', 'give', 'see', 'want', 'need', 'looking', 'look', 'search', 'searching',
  'browse', 'buy', 'shop', 'shopping', 'list', 'display', 'have', 'has', 'got',
  // function words
  'for', 'of', 'from', 'by', 'at', 'in', 'on', 'to', 'with', 'and', 'some', 'any', 'all', 'please',
  // generic container nouns — "which products", not "which kind of product"
  'product', 'products', 'item', 'items', 'thing', 'things', 'stuff', 'range', 'lineup', 'catalog',
  'catalogue', 'selection', 'collection', 'option', 'options',
]);

// Unicode-aware, and deliberately identical to the token normalization the bare-brand guard in
// findProductsMulti/policy.js used before it delegated here, so the `bare` verdict is unchanged.
function normalizeBrandGuardToken(token) {
  return String(token || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Classify a query against the brands detected in it, and — when the only non-brand words are
 * filler — hand back the query with that filler removed.
 *
 * @param {string} queryText   the user's query, verbatim
 * @param {string[]} brands    detected brand spans (detectBrandEntities().brands)
 * @returns {null | { bare: boolean, fillerOnly: boolean, query: string }}
 *   `bare`       — the query is nothing but the brand (today's behaviour, unchanged)
 *   `fillerOnly` — every non-brand token is filler, so this IS a bare brand query in disguise
 *   `query`      — the brand tokens AS THE USER TYPED THEM, in their original order and case.
 *                  Never synthesised from the brand entity: the entity is a normalized catalog span,
 *                  and echoing a normalization back as the user's query is how a search starts
 *                  answering a question nobody asked.
 *   null when no brand token is present at all.
 */
function reduceBrandOnlyQuery(queryText, brands = []) {
  const brandTokenSet = new Set(
    (Array.isArray(brands) ? brands : [])
      .flatMap((brand) => String(brand || '').toLowerCase().split(/\s+/))
      .map(normalizeBrandGuardToken)
      .filter(Boolean),
  );
  if (!brandTokenSet.size) return null;

  const kept = [];
  const dropped = [];
  for (const token of String(queryText || '').split(/\s+/)) {
    const normalized = normalizeBrandGuardToken(token);
    if (!normalized) continue;
    if (brandTokenSet.has(normalized)) kept.push(token);
    else dropped.push(normalized);
  }
  if (!kept.length) return null;

  return {
    bare: dropped.length === 0,
    fillerOnly:
      dropped.length > 0 && dropped.every((token) => BRAND_QUERY_FILLER_TOKENS.has(token)),
    query: kept.join(' '),
  };
}


// Result-side brand scoping: when the user named a brand and that brand is IN the page, put it first.
//
// Retrieval carrying the brand (see reduceBrandOnlyQuery and the semantic-owner preservation) fixes
// the QUERY. It does not make the brand a constraint on the ANSWER: `brandQueryDetected` only ever
// relaxed gates — min-recall floor, ambiguity clarify — and `brand_query_variants` is computed in
// policy.js and read by nobody. The one real brand-scoped retrieval path,
// resolvePublicBrandScopeForDiscovery -> getDiscoveryFeed in server.js, returns [] for any caller
// that is not a public search rail, so the chat rail the agent UI uses has never had one.
//
// HOIST, NEVER TRUNCATE. This reorders and returns every product it was given. That is the whole
// safety argument, and it is deliberate rather than timid:
//   - A false-positive brand detection can cost ranking position. It can never empty a page. The
//     catalog dictionary is 338 entries built from live rows, and a single-token brand that collides
//     with an ordinary word is exactly the shape it is most likely to get wrong.
//   - "Murad cleanser" legitimately wants other cleansers BELOW the Murad ones — truncating would
//     delete the alternatives that make the answer useful.
//   - A page with zero on-brand rows is left completely alone. Returning nothing would be a more
//     honest answer to "show me Murad" than twelve competitors, but it is a product decision about
//     what an empty result means, not something a reordering pass should decide by itself.
//
// Matching is on the brand/vendor FIELDS, never the title: "CeraVe dupe" is a competitor's product,
// and a title is where that sentence gets written. A row carrying no brand data is therefore never
// hoisted — it keeps its position, which costs ranking rather than visibility. The matcher is the
// same matchesBrandAliasInNormalizedText the detector uses, so a brand that detection recognises in
// a query is recognised here in a row; a local twin of it is how this class of bug regressed before.
function productMatchesDetectedBrand(product, normalizedBrandAliases = []) {
  if (!product || typeof product !== 'object') return false;
  const brandText = normalizeBrandText(
    [product.brand, product.vendor, product.brand_name, product.brandName]
      .map((value) => String(value || '').trim())
      .find(Boolean) || '',
  );
  if (!brandText) return false;
  return normalizedBrandAliases.some((alias) => matchesBrandAliasInNormalizedText(brandText, alias));
}

/**
 * Stable partition that lifts the detected brand's products to the front of the page.
 *
 * @returns {{ products: any[], matched: number, applied: boolean }}
 *   `applied` is false whenever the order is unchanged — no brands, nothing matched, everything
 *   matched, or nothing to reorder — so a gate trace cannot claim work that did not happen.
 */
function hoistDetectedBrandProducts(products, brands = []) {
  const list = Array.isArray(products) ? products : [];
  const normalizedBrandAliases = (Array.isArray(brands) ? brands : [])
    .map((brand) => normalizeBrandText(brand))
    .filter(Boolean);
  // A pure short-circuit, deliberately behaviour-neutral: with no aliases nothing can match and the
  // partition below would return the list untouched anyway. A mutant that deletes this line stays
  // green on purpose — it is a cheap early return, not a correctness boundary, and no test should be
  // written to pin it.
  if (!normalizedBrandAliases.length || list.length < 2) {
    return { products: list, matched: 0, applied: false };
  }

  const onBrand = [];
  const rest = [];
  for (const product of list) {
    if (productMatchesDetectedBrand(product, normalizedBrandAliases)) onBrand.push(product);
    else rest.push(product);
  }

  // Nothing to say: the brand is absent from the page, or the page is already all of it.
  if (onBrand.length === 0 || rest.length === 0) {
    return { products: list, matched: onBrand.length, applied: false };
  }
  return { products: [...onBrand, ...rest], matched: onBrand.length, applied: true };
}

module.exports = {
  detectBrandEntities,
  hoistDetectedBrandProducts,
  productMatchesDetectedBrand,
  buildBrandQueryVariants,
  hasExplicitCategoryHint,
  normalizeBrandText,
  reduceBrandOnlyQuery,
  resolveBeautyBrandBrowseQuery,
  resolveBoundBrandSiblingSpellings,
  REVIEWED_NOT_SIBLING_SPELLINGS,
  isCanonicalReviewedSpelling,
  __setReviewedNotSiblingSpellingsForTest,
  BRAND_QUERY_FILLER_TOKENS,
};
