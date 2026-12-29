const { buildCanonicalOwnOfferSellerSql } = require('./canonicalOwnOfferSellerSql');
const axios = require('axios');
const logger = require('../logger');
const crypto = require('crypto');
const { query } = require('../db');
// THE BUYER'S MARKET, AND THE CURRENCY ITS PAGE MUST BE IN (applyBuyerMarketFallback below).
const { parseRequestMarketList } = require('./servedMarkets');
const { resolveServingCurrency } = require('./buyerMarket');
const { filterProductsToServingCurrency, isPricedInServingCurrency } = require('./servingCurrencyGuard');
const { resolveCanonicalSearchProductPrice } = require('./searchProductPrice');
const { seedHasColumnPriceCurrencySql, seedHasPriceCurrencySql } = require('./seedSearchOfferScope');
const {
  applyMarketPricesToIndexRow,
  isMarketPricesColumnKnownMissing,
  isMissingMarketPricesColumnError,
  markMarketPricesColumnMissing,
  marketPricesFreshSql,
  resolveBuyerMarketOfferScope,
} = require('./buyerMarketOfferScope');
const { PRICE_READ_AT, priceStanding } = require('./searchOldPrice');
const {
  observeDiscoveryCandidateCount,
  observeDiscoveryFeedLatency,
  recordDiscoveryRecallStep,
  recordDiscoveryFeedRequest,
  setLastDiscoverySnapshot,
} = require('../observability/discoveryMetrics');
const recommendationEngine = require('./RecommendationEngine');
const {
  recommend,
  _internals: {
    normalizeText,
    tokenize,
    jaccard,
    getBrandName,
    getLeafCategory,
    getParentCategory,
  },
} = recommendationEngine;
const {
  EXTERNAL_SEED_MERCHANT_ID,
  buildExternalSeedProduct,
  buildExternalSeedBrandSearchProduct,
} = require('./externalSeedProducts');
const { isExternalSeedSupplyMerchantId } = require('./externalSeedLane');
const { EXTERNAL_SEED_RECALL_SQL_FIELDS } = require('./externalSeedRecall');
const { classifyBeautyBucketFromText } = require('../findProductsMulti/beautyQueryProfile');
const {
  buildBrandQueryVariants,
  detectBrandEntities,
  hasExplicitCategoryHint,
  normalizeBrandText,
} = require('../findProductsMulti/brandLexicon');
const {
  isStrictLipstickQuery,
} = require('../findProductsMulti/queryUnderstanding');
const {
  buildDisplayableProofBadge,
  filterDisplayableMarketSignalBadges,
  normalizeMarketSignalBadges,
  normalizeReviewSummary: normalizeEvidenceReviewSummary,
  pickSurfaceableExternalHighlightSignal,
  normalizeSurfaceText,
} = require('./pivotaEvidenceSignals');
const {
  buildSourceListingRef,
  listLivePdpIdentityRowsForRefs,
  listLiveShadeLineMembers,
} = require('./pdpIdentityGraph');
const { collapseDiscoveryCandidatesByShadeLine } = require('./shadeLineCardCollapse');
const {
  buildCatalogServingDoc,
  getCatalogServingIndexConfig,
  isCatalogServingIndexEnabled,
  searchCatalogServingIndex,
} = require('./catalogServingIndex');
const {
  normalizeCardIntroCandidate,
  resolveDisplayableCompactHighlight,
} = require('./pivotaShoppingCard');
const {
  _internals: productGroundingResolverInternals = {},
} = require('./productGroundingResolver');
const { activeProductsCacheSourceWhere } = require('./activeCatalogSourceSql');
const { brandIdentityKey } = require('./canonicalSearchQualitySql');
const {
  brandSeedScanPredicateSql,
  identityPrefixRangeSql,
  identityPrefixUpperBound,
  likePrefixPattern,
  seedBrandIdentitySql,
  seedDomainIdentitySql,
  seedTitleSql,
  uncoveredPrefixKeys,
} = require('./brandSeedScanSql');
const { transactionCapableMerchantWhere } = require('./merchantTransactionCapabilitySql');
const { canonicalBrandMatchSql } = require('./canonicalBrandMatchSql');
const {
  isDiscoveryFeedDirectReadEnabled,
  isDiscoveryFeedSkipServingIndexEnabled,
  shouldSkipDiscoveryServingIndex,
  readDiscoveryFeedDirectCandidates,
} = require('./discoveryFeedDirectRead');
const {
  fetchRelationshipGraphRecallForAnchors,
  isRelationshipGraphSurfaceEnabled,
  mapRelationshipGraphItemToDiscoveryProduct,
} = require('./relationshipGraphRecall');
const {
  recordRelationshipGraphPostFilter,
} = require('../observability/relationshipGraphMetrics');
let productIntelKbStore = null;

const SCORING_VERSION = 'discovery_v2';
const MAX_RECENT_VIEWS = 50;
const MAX_RECENT_QUERIES = 8;
const MAX_ANCHORS = 5;
const DISCOVERY_RELATIONSHIP_GRAPH_MAX_ANCHORS = Math.max(
  1,
  Math.min(5, Number(process.env.DISCOVERY_RELATIONSHIP_GRAPH_MAX_ANCHORS || 2) || 2),
);
const DISCOVERY_RELATIONSHIP_GRAPH_LIMIT = Math.max(
  1,
  Math.min(60, Number(process.env.DISCOVERY_RELATIONSHIP_GRAPH_LIMIT || 24) || 24),
);
const MAX_CANDIDATE_FETCH = 120;
const DEFAULT_MAX_BROWSE_CANDIDATE_FETCH = 720;
const DEFAULT_DEBUG_TOP_CANDIDATES = 10;
const PRODUCTS_SEARCH_PAGE_SIZE = 60;
const MAX_PRODUCTS_SEARCH_CALLS = 2;
const DISCOVERY_CURSOR_VERSION = 'pivota.discovery.cursor.v1';
const DISCOVERY_SERVING_CONTRACT_VERSION = 'pivota.discovery.serving.v1';
const DISCOVERY_CURATED_HEAD_LIMIT = 120;
const DEFAULT_DISCOVERY_SERVING_SHADOW_TIMEOUT_MS = 600;
const DISCOVERY_PRODUCTS_SEARCH_PRIMARY_BASE_URL_ENV = 'DISCOVERY_PRODUCTS_SEARCH_BASE_URL';
const DISCOVERY_PRODUCTS_SEARCH_PRIMARY_API_KEY_ENV = 'DISCOVERY_PRODUCTS_SEARCH_API_KEY';
const DISCOVERY_PRODUCTS_SEARCH_FALLBACK_BASE_URL_ENVS = ['PIVOTA_BACKEND_BASE_URL', 'PIVOTA_API_BASE'];
const DISCOVERY_PRODUCTS_SEARCH_FALLBACK_API_KEY_ENVS = [
  'PIVOTA_BACKEND_AGENT_API_KEY',
  'PIVOTA_API_KEY',
  'SHOP_GATEWAY_AGENT_API_KEY',
  'PIVOTA_AGENT_API_KEY',
  'AGENT_API_KEY',
];
const DEFAULT_DISCOVERY_EXTERNAL_SEED_MARKET = 'US';
const DISCOVERY_STEP_TIMEOUT_RESERVE_MS = 150;
const DISCOVERY_STEP_TIMEOUT_MIN_MS = 250;
const DISCOVERY_SCHEMA_PROBE_TTL_MS = 30000;
const DISCOVERY_EXTERNAL_SEED_REQUIRED_INDEXES = [
  'idx_external_product_seeds_recall_title_trgm',
  'idx_external_product_seeds_recall_summary_trgm',
  'idx_external_product_seeds_recall_category_vertical_recency',
  'idx_external_product_seeds_recall_vertical_recency',
  'idx_external_product_seeds_recall_ingredient_tokens_trgm',
  'idx_external_product_seeds_recall_alias_tokens_trgm',
];
const DISCOVERY_EXTERNAL_SEED_INDEXED_RECALL_CATEGORY_SQL =
  "lower(coalesce(seed_data->'derived'->'recall'->>'category', ''))";
const DISCOVERY_GENERIC_BROWSE_EXTERNAL_SEED_VERTICALS = Object.freeze([
  'skincare',
  'makeup',
  'haircare',
  'fragrance',
  'beauty_tools',
  'bodycare',
]);
const DISCOVERY_GENERIC_BROWSE_EXTERNAL_SEED_CATEGORIES = Object.freeze([
  'skincare',
  'serum',
  'essence',
  'ampoule',
  'toner',
  'cleanser',
  'sunscreen',
  'moisturizer',
  'moisturiser',
  'treatment',
  'mask',
  'makeup',
  'foundation',
  'concealer',
  'powder',
  'mascara',
  'blush',
  'bronzer',
  'highlighter',
  'eyeshadow',
  'lipstick',
  'lip gloss',
  'lip oil',
  'haircare',
  'shampoo',
  'conditioner',
  'hair mask',
  'hair oil',
  'fragrance',
  'perfume',
  'body wash',
  'body oil',
  'deodorant',
]);
const DISCOVERY_GENERIC_BROWSE_EXTERNAL_SEED_VERTICAL_MIX = Object.freeze([
  { value: 'skincare', share: 0.4 },
  { value: 'makeup', share: 0.25 },
  { value: 'haircare', share: 0.16 },
  { value: 'fragrance', share: 0.1 },
  { value: 'bodycare', share: 0.06 },
  { value: 'beauty_tools', share: 0.03 },
]);
// buildProviderBreakdown maps over this list, so a provider missing from it is
// dropped from the breakdown entirely — which also drops it from the
// "successful providers" count that finalizeProviderResult requires, turning a
// healthy recall into DiscoveryCatalogUnavailableError. Register every provider
// that can serve a request.
const DISCOVERY_PROVIDER_ORDER = [
  'canonical_sig',
  'beauty_interest_mainline',
  'products_search',
  'internal_catalog',
  'external_seeds',
];
const VALID_SURFACES = new Set(['home_hot_deals', 'browse_products']);
const VALID_DISCOVERY_RESPONSE_DETAILS = new Set(['full', 'card']);
const VALID_DISCOVERY_SERVING_MODES = new Set(['curated_head', 'exhaustive']);
const VALID_AUTH_STATES = new Set(['authenticated', 'anonymous']);
const VALID_DISCOVERY_SORTS = new Set(['popular', 'price_desc', 'price_asc']);
const SELLABLE_PRODUCT_STATUS_VALUES = ['active', 'published', 'online', 'live', 'enabled', 'available'];
const HOME_INTEREST_RECALL_LIMIT = 24;
const HOME_BROWSE_FILL_LIMIT = 24;
const HOME_MIN_BROWSE_FILL_LIMIT = 16;
const COLD_START_PRIMARY_RECALL_LIMIT = 24;
const COLD_START_FILL_RECALL_LIMIT = 24;
const BROWSE_PRIMARY_RECALL_LIMIT = 24;
const BROWSE_FILL_RECALL_LIMIT = 24;
const MIN_COLD_START_NON_DEFERRED_RESULTS = 2;
const COLD_START_DEFERRED_DOMAINS = new Set(['pet', 'sleepwear', 'apparel']);
const COLD_START_DEFERRED_BEAUTY_BUCKETS = new Set(['tools']);
const DEFAULT_COLD_START_QUERY_BASKET = [
  'beauty skincare serum',
  'niacinamide serum',
  'vitamin c serum',
  'barrier moisturizer',
  'gentle cleanser sunscreen',
];
const normalizeResolverLookupText =
  typeof productGroundingResolverInternals.normalizeTextForResolver === 'function'
    ? productGroundingResolverInternals.normalizeTextForResolver
    : (value) => String(value || '').trim().toLowerCase();
const tokenizeResolverLookupQuery =
  typeof productGroundingResolverInternals.tokenizeNormalizedResolverQuery === 'function'
    ? productGroundingResolverInternals.tokenizeNormalizedResolverQuery
    : (value) =>
        String(value || '')
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean);
const DISCOVERY_EXACT_TITLE_FORM_FACTOR_TOKENS = new Set([
  'serum',
  'essence',
  'ampoule',
  'toner',
  'tonic',
  'lotion',
  'cleanser',
  'cleanse',
  'wash',
  'cream',
  'moisturizer',
  'moisturiser',
  'mask',
  'balm',
  'oil',
  'sunscreen',
  'sunblock',
  'gel',
  'mist',
  'treatment',
]);
const DISCOVERY_EXACT_TITLE_GENERIC_TOKENS = new Set([
  'face',
  'facial',
  'skin',
  'skincare',
  'care',
  'body',
  'eye',
  'hand',
  'travel',
  'size',
  'jumbo',
  'mini',
  'daily',
  'gentle',
  'repair',
  'hydrating',
  'hydration',
  'barrier',
  'foam',
  'foaming',
  'with',
  'and',
  'plus',
  'default',
  'title',
  ...DISCOVERY_EXACT_TITLE_FORM_FACTOR_TOKENS,
]);
const BEAUTY_INTEREST_SKINCARE_HINT_TOKENS = new Set([
  'skincare',
  'skin',
  'serum',
  'toner',
  'cleanser',
  'moisturizer',
  'moisturiser',
  'cream',
  'lotion',
  'essence',
  'ampoule',
  'treatment',
  'sunscreen',
  'spf',
  'niacinamide',
  'vitamin',
  'barrier',
  'repair',
  'retinol',
  'peptide',
  'peptides',
  'ceramide',
  'ceramides',
  'salicylic',
  'glycolic',
  'lactic',
  'aha',
  'bha',
  'exfoliant',
  'exfoliating',
  'exfoliator',
  'resurfacing',
  'hyaluronic',
  'hydrating',
  'hydration',
  'brightening',
]);
const BEAUTY_INTEREST_CATEGORY_BY_TOKEN = Object.freeze({
  serum: ['serum', 'skincare'],
  essence: ['essence', 'serum', 'skincare'],
  ampoule: ['ampoule', 'serum', 'skincare'],
  toner: ['toner', 'skincare'],
  mist: ['toner', 'skincare'],
  cleanser: ['cleanser', 'skincare'],
  cleansing: ['cleanser', 'skincare'],
  wash: ['cleanser', 'skincare'],
  moisturizer: ['moisturizer', 'cream', 'skincare'],
  moisturiser: ['moisturizer', 'cream', 'skincare'],
  cream: ['cream', 'moisturizer', 'skincare'],
  lotion: ['lotion', 'moisturizer', 'skincare'],
  treatment: ['treatment', 'skincare'],
  sunscreen: ['sunscreen', 'skincare'],
  spf: ['sunscreen', 'skincare'],
  niacinamide: ['serum', 'treatment', 'skincare'],
  retinol: ['serum', 'treatment', 'skincare'],
  peptide: ['serum', 'treatment', 'skincare'],
  peptides: ['serum', 'treatment', 'skincare'],
  ceramide: ['cream', 'moisturizer', 'skincare'],
  ceramides: ['cream', 'moisturizer', 'skincare'],
  barrier: ['cream', 'moisturizer', 'treatment', 'skincare'],
  repair: ['treatment', 'serum', 'skincare'],
  salicylic: ['treatment', 'serum', 'skincare'],
  glycolic: ['exfoliant', 'treatment', 'skincare'],
  lactic: ['exfoliant', 'treatment', 'skincare'],
  aha: ['exfoliant', 'treatment', 'skincare'],
  bha: ['exfoliant', 'treatment', 'skincare'],
  exfoliant: ['exfoliant', 'treatment', 'skincare'],
  exfoliating: ['exfoliant', 'treatment', 'skincare'],
  exfoliator: ['exfoliant', 'treatment', 'skincare'],
  resurfacing: ['exfoliant', 'treatment', 'skincare'],
  hyaluronic: ['serum', 'skincare'],
  vitamin: ['serum', 'treatment', 'skincare'],
  brightening: ['serum', 'treatment', 'skincare'],
  hydrating: ['serum', 'moisturizer', 'skincare'],
  hydration: ['serum', 'moisturizer', 'skincare'],
  lip: ['lip balm', 'lipstick', 'makeup'],
  lipstick: ['lipstick', 'makeup'],
  gloss: ['lipstick', 'makeup'],
  mascara: ['mascara', 'makeup'],
  concealer: ['concealer', 'makeup'],
  foundation: ['foundation', 'makeup'],
  powder: ['powder', 'makeup'],
  blush: ['blush', 'makeup'],
  blusher: ['blush', 'makeup'],
  bronzer: ['bronzer', 'makeup'],
  contour: ['contour', 'bronzer', 'makeup'],
  highlighter: ['highlighter', 'makeup'],
  illuminator: ['highlighter', 'makeup'],
  luminizer: ['highlighter', 'makeup'],
  luminiser: ['highlighter', 'makeup'],
  fragrance: ['fragrance'],
  perfume: ['fragrance'],
  brow: ['makeup'],
  brows: ['makeup'],
  shampoo: ['shampoo', 'hair care'],
  conditioner: ['conditioner', 'hair care'],
  scalp: ['hair care'],
  hair: ['hair care'],
});
const BEAUTY_INTEREST_CATEGORY_BY_PHRASE = Object.freeze({
  'face wash': {
    categories: ['face wash', 'cleanser'],
    verticals: ['skincare'],
  },
  essence: {
    categories: ['essence', 'water essence'],
    verticals: ['skincare'],
  },
  exfoliant: {
    categories: ['exfoliant'],
    textQueryTerms: ['exfoliant', 'exfoliating', 'exfoliator', 'resurfacing', 'peel'],
    textQueryFields: ['title', 'ingredient_tokens', 'alias_tokens'],
    verticals: ['skincare'],
  },
  exfoliator: {
    categories: ['exfoliant'],
    textQueryTerms: ['exfoliant', 'exfoliating', 'exfoliator', 'resurfacing', 'peel'],
    textQueryFields: ['title', 'ingredient_tokens', 'alias_tokens'],
    verticals: ['skincare'],
  },
  'glycolic acid': {
    categories: ['exfoliant'],
    textQueryTerms: ['glycolic acid', 'glycolic', 'exfoliant', 'exfoliating', 'peel', 'peeling'],
    textQueryFields: ['title', 'ingredient_tokens', 'alias_tokens'],
    verticals: ['skincare'],
  },
  'lactic acid': {
    categories: ['exfoliant'],
    textQueryTerms: ['lactic acid', 'lactic', 'exfoliant', 'exfoliating', 'peel', 'peeling'],
    textQueryFields: ['title', 'ingredient_tokens', 'alias_tokens'],
    verticals: ['skincare'],
  },
  aha: {
    categories: ['exfoliant'],
    textQueryTerms: ['glycolic acid', 'glycolic', 'lactic acid', 'lactic', 'exfoliant', 'exfoliating', 'peel', 'peeling'],
    textQueryFields: ['title', 'ingredient_tokens', 'alias_tokens'],
    includeNormalizedTextQueryTerm: false,
    verticals: ['skincare'],
  },
  bha: {
    categories: ['exfoliant'],
    textQueryTerms: ['salicylic acid', 'salicylic', 'exfoliant', 'exfoliating', 'peel', 'peeling'],
    textQueryFields: ['title', 'ingredient_tokens', 'alias_tokens'],
    includeNormalizedTextQueryTerm: false,
    verticals: ['skincare'],
  },
  sunscreen: {
    categories: ['sunscreen'],
    verticals: ['skincare'],
  },
  shampoo: {
    categories: ['shampoo'],
    textQueryFields: ['title', 'summary'],
    skipIndexedCategoryHead: true,
    verticals: ['haircare'],
  },
  conditioner: {
    categories: ['conditioner', 'leave in conditioner', 'deep conditioner'],
    textQueryFields: ['title', 'summary'],
    skipIndexedCategoryHead: true,
    verticals: ['haircare'],
  },
  'leave in conditioner': {
    categories: ['leave in conditioner', 'conditioner', 'deep conditioner'],
    verticals: ['haircare'],
  },
  'deep conditioner': {
    categories: ['deep conditioner', 'conditioner', 'leave in conditioner'],
    verticals: ['haircare'],
  },
  'hair oil': {
    categories: ['hair oil', 'hair treatment', 'hair care', 'haircare'],
    verticals: ['haircare'],
  },
  'hair mask': {
    categories: ['hair mask', 'hair treatment', 'hair care', 'haircare'],
    verticals: ['haircare'],
  },
  'haircare': {
    categories: ['hair care', 'haircare'],
    verticals: ['haircare'],
  },
  'hair care': {
    categories: ['hair care', 'haircare'],
    verticals: ['haircare'],
  },
  'scalp treatment': {
    categories: ['scalp treatment', 'scalp care', 'scalp tonic'],
    textQueryTerms: ['scalp treatment', 'scalp tonic', 'scalp oil', 'for scalp'],
    verticals: ['haircare'],
  },
  'heat protectant': {
    categories: ['heat protectant', 'hair styling', 'hair treatment'],
    textQueryTerms: ['heat protectant', 'heat protection', 'heat-protectant'],
    verticals: ['haircare'],
  },
  'curl cream': {
    categories: ['curl cream', 'curl-defining cream', 'hair styling'],
    textQueryTerms: ['curl cream', 'curl-defining cream', 'curl defining cream'],
    verticals: ['haircare'],
  },
  'hair spray': {
    categories: ['hair spray', 'hairspray', 'hair styling'],
    textQueryTerms: ['hair spray', 'hairspray'],
    verticals: ['haircare'],
  },
  'hair gel': {
    categories: ['hair gel', 'edge control gel', 'styling gel'],
    textQueryTerms: ['hair gel', 'edge control gel', 'hair-thickening edge control gel', 'styling gel'],
    negativeTextTerms: ['shower gel', 'body gel', 'beard'],
    verticals: ['haircare'],
  },
  'dry shampoo': {
    categories: ['dry shampoo', 'shampoo', 'hair care', 'haircare'],
    verticals: ['haircare'],
  },
  'scalp serum': {
    categories: ['scalp serum', 'scalp treatment', 'hair care', 'haircare'],
    verticals: ['haircare'],
  },
  'lip balm': {
    categories: ['lip balm', 'lip treatment', 'lip care', 'lip oil'],
    verticals: ['makeup'],
  },
  'lip oil': {
    categories: ['lip oil', 'lip balm', 'lip treatment'],
    verticals: ['makeup'],
  },
  'body wash': {
    categories: ['body wash', 'body cleanser'],
    verticals: ['skincare'],
  },
  'body oil': {
    categories: ['body oil'],
    verticals: ['skincare'],
  },
  deodorant: {
    categories: ['deodorant', 'body deodorant'],
    textQueryTerms: ['deodorant', 'body deodorant', 'deodorant cream', 'deodorant stick', 'fresh-feel deodorant'],
    verticals: ['skincare', 'fragrance'],
  },
  'hydrating mask': {
    categories: ['hydrating mask', 'hydration mask', 'face mask'],
    textQueryTerms: ['hydrating mask', 'hydration mask', 'hydrating face mask', 'hydration face mask'],
    negativeTextTerms: ['pad', 'pads', 'ampoule', 'serum'],
    verticals: ['skincare'],
  },
  'clay mask': {
    categories: ['clay mask', 'clay stick mask', 'face mask'],
    textQueryTerms: ['clay mask', 'clay stick mask'],
    verticals: ['skincare'],
  },
  'brow gel': {
    categories: ['brow gel'],
    verticals: ['makeup'],
  },
  highlighter: {
    categories: ['highlighter'],
    verticals: ['makeup'],
  },
  blush: {
    categories: ['blush'],
    verticals: ['makeup'],
  },
  bronzer: {
    categories: ['bronzer'],
    verticals: ['makeup'],
  },
  contour: {
    categories: ['contour', 'bronzer'],
    verticals: ['makeup'],
  },
  'setting spray': {
    categories: ['setting spray', 'makeup setting spray', 'fixing mist', 'makeup fixing mist'],
    textQueryTerms: [
      'setting spray',
      'makeup setting spray',
      'fixing mist',
      'makeup fixing mist',
      'makeup-extending setting spray',
    ],
    verticals: ['makeup'],
  },
  'makeup bag': {
    categories: ['makeup bag', 'cosmetic bag'],
    verticals: ['makeup'],
  },
  'makeup remover': {
    categories: ['makeup remover', 'make-up remover', 'micellar water'],
    textQueryTerms: ['makeup remover', 'make-up remover', 'makeup removing', 'makeup-melting', 'makeup melting', 'micellar'],
    verticals: ['skincare', 'makeup'],
  },
  'makeup sponge': {
    categories: ['makeup sponge', 'blending sponge', 'beauty sponge', 'powder puff'],
    textQueryTerms: ['makeup sponge', 'blending sponge', 'beauty sponge', 'powder puff'],
    negativeTextTerms: ['brush', 'brushes'],
    verticals: ['makeup'],
  },
  'face oil': {
    categories: ['face oil', 'facial oil'],
    verticals: ['skincare'],
  },
  'body lotion': {
    categories: ['body lotion'],
    verticals: ['skincare'],
  },
  'hand cream': {
    categories: ['hand cream', 'hand lotion'],
    textQueryTerms: ['hand cream', 'hand lotion'],
    verticals: ['skincare'],
  },
  perfume: {
    categories: ['perfume', 'eau de parfum', 'fragrance'],
    structuredQueryTerms: ['perfume', 'eau de parfum', 'fragrance'],
    verticals: ['fragrance'],
  },
  'eau de parfum': {
    categories: ['eau de parfum', 'perfume', 'fragrance'],
    structuredQueryTerms: ['eau de parfum', 'perfume', 'fragrance'],
    verticals: ['fragrance'],
  },
  'acne treatment': {
    categories: ['acne treatment', 'spot treatment', 'blemish treatment'],
    verticals: ['skincare'],
  },
});
const EXACT_ACID_TEXT_QUERY_MATCH_TERMS = Object.freeze({
  'glycolic acid': ['glycolic acid', 'glycolic'],
  'lactic acid': ['lactic acid', 'lactic'],
  aha: ['aha', 'glycolic acid', 'glycolic', 'lactic acid', 'lactic'],
  bha: ['bha', 'salicylic acid', 'salicylic'],
});
const EXACT_ACID_PRODUCT_INTENT_TERMS = Object.freeze([
  'exfoliant',
  'exfoliants',
  'exfoliator',
  'exfoliators',
  'exfoliating',
  'peel',
  'peels',
  'peeling',
  'peelfoliant',
  'toner',
  'toners',
  'tonic',
  'tonics',
  'resurfacing',
  'treatment',
  'treatments',
  'serum',
  'serums',
  'cleanser',
  'cleansers',
  'body wash',
  'acne',
  'blemish',
  'clarity',
]);
const EXPLICIT_BEAUTY_EXACT_PHRASE_STRUCTURED_RULES = Object.freeze({
  perfume: Object.freeze({
    positiveTitleTokens: ['perfume', 'parfum', 'eau de parfum'],
    negativeTitleTokens: ['mist', 'balm'],
  }),
  'eau de parfum': Object.freeze({
    positiveTitleTokens: ['eau de parfum', 'perfume', 'parfum'],
    negativeTitleTokens: ['mist', 'balm'],
  }),
});
const STRICT_LIPSTICK_TITLE_POSITIVE_TERMS = Object.freeze([
  'lipstick',
  'lipsticks',
  'lip stick',
  'lip sticks',
  'liquid lip',
  'liquid lips',
  'lip color',
  'lip colors',
  'lip colour',
  'lip colours',
  'lip paint',
  'lip paints',
  'rouge',
]);
const STRICT_LIPSTICK_TITLE_NEGATIVE_TERMS = Object.freeze([
  'lip gloss',
  'lip glosses',
  'gloss bomb',
  'lip luminizer',
  'lip luminiser',
  'luminizer',
  'luminiser',
  'plumper',
  'lip plumper',
  'lip oil',
  'lip balm',
  'lip liner',
  'lip pencil',
  'lip treatment',
  'lip mask',
  'liner',
  'pencil',
  'bronzer',
  'highlighter',
  'body luminizer',
  'body luminiser',
  'foundation',
  'concealer',
  'mascara',
  'blush',
  'powder',
  'eyeshadow',
  'eye shadow',
  'perfume',
  'fragrance',
  'brush',
  'gift set',
  'set',
  'kit',
  'bundle',
]);
const EXPLICIT_BEAUTY_COMPOUND_INTENT_RULES = Object.freeze({
  face_wash: Object.freeze({
    id: 'face_wash',
    label: 'face wash',
    phrases: ['face wash'],
    primaryPositive: ['face wash'],
    weakPositive: ['cleanser', 'gel cleanser', 'foaming cleanser', 'cream cleanser', 'cleansing gel', 'cleansing foam'],
    verticals: ['skincare'],
    conjunctionTokens: ['face', 'wash'],
    positiveTitleTokens: ['wash', 'cleanser'],
    suppressedTokenCategories: ['face', 'wash'],
    negativeClasses: [
      'body wash',
      'hand wash',
      'brush',
      'brushes',
      'tool',
      'tools',
      'sponge',
      'sponges',
      'applicator',
      'applicators',
      'cloth',
      'cloths',
      'wipe',
      'wipes',
      'set',
      'sets',
      'kit',
      'kits',
      'bundle',
      'bundles',
      'duo',
      'trio',
      'bag',
      'pouch',
      'shampoo',
      'conditioner',
    ],
  }),
  hair_oil: Object.freeze({
    id: 'hair_oil',
    label: 'hair oil',
    phrases: ['hair oil'],
    primaryPositive: ['hair oil'],
    weakPositive: ['hair treatment', 'hair care', 'haircare'],
    verticals: ['haircare'],
    conjunctionTokens: ['hair', 'oil'],
    positiveTitleTokens: ['oil', 'huile'],
    suppressedTokenCategories: ['hair', 'oil'],
    negativeClasses: [
      'shampoo',
      'conditioner',
      'moisturizer',
      'moisturiser',
      'cream',
      'toner',
      'mist',
      'fragrance',
      'fragrance mist',
      'hair styling',
      'styling',
      'mask',
      'masks',
      'hair mask',
      'milk',
      'hair milk',
      'leave-in',
      'leave in',
      'detangling',
      'set',
      'sets',
      'kit',
      'kits',
      'duo',
      'bundle',
      'bundles',
      'clip',
      'clips',
      'pin',
      'pins',
      'scrunchie',
      'scrunchies',
      'brush',
      'comb',
      'accessory',
      'accessories',
    ],
  }),
  hair_mask: Object.freeze({
    id: 'hair_mask',
    label: 'hair mask',
    phrases: ['hair mask'],
    primaryPositive: ['hair mask'],
    weakPositive: ['hair treatment', 'hair care', 'haircare'],
    verticals: ['haircare'],
    conjunctionTokens: ['hair', 'mask'],
    positiveTitleTokens: ['mask', 'masque'],
    suppressedTokenCategories: ['hair', 'mask'],
    negativeClasses: [
      'shampoo',
      'conditioner',
      'brush',
      'brushes',
      'tool',
      'tools',
      'clip',
      'clips',
      'pin',
      'pins',
      'set',
      'sets',
      'kit',
      'kits',
      'bundle',
      'bundles',
      'duo',
      'trio',
      'leave in',
      'leave-in',
      'milk',
      'hair milk',
    ],
  }),
  dry_shampoo: Object.freeze({
    id: 'dry_shampoo',
    label: 'dry shampoo',
    phrases: ['dry shampoo'],
    primaryPositive: ['dry shampoo'],
    weakPositive: ['shampoo', 'hair care', 'haircare'],
    verticals: ['haircare'],
    conjunctionTokens: ['dry', 'shampoo'],
    positiveTitleTokens: ['dry shampoo'],
    suppressedTokenCategories: ['dry', 'shampoo'],
    negativeClasses: [
      'conditioner',
      'mask',
      'masks',
      'pre shampoo',
      'pre-shampoo',
      'brush',
      'brushes',
      'tool',
      'tools',
      'set',
      'sets',
      'kit',
      'kits',
      'bundle',
      'bundles',
      'duo',
      'trio',
    ],
  }),
  leave_in_conditioner: Object.freeze({
    id: 'leave_in_conditioner',
    label: 'leave in conditioner',
    phrases: ['leave in conditioner', 'leave-in conditioner', 'leave in', 'leave-in', 'hair milk'],
    primaryPositive: ['leave in conditioner', 'leave-in conditioner', 'hair milk'],
    weakPositive: ['conditioner', 'hair treatment', 'haircare', 'hair care'],
    verticals: ['haircare'],
    conjunctionTokens: ['leave', 'conditioner'],
    positiveTitleTokens: ['leave in', 'leave-in', 'hair milk', 'detangling'],
    suppressedTokenCategories: ['leave', 'in', 'conditioner'],
    negativeClasses: [
      'shampoo',
      'deep conditioner',
      'hair oil',
      'oil',
      'mask',
      'masks',
      'brush',
      'brushes',
      'tool',
      'tools',
      'clip',
      'clips',
      'pin',
      'pins',
    ],
  }),
  scalp_serum: Object.freeze({
    id: 'scalp_serum',
    label: 'scalp serum',
    phrases: ['scalp serum'],
    primaryPositive: ['scalp serum'],
    weakPositive: ['scalp treatment', 'scalp care', 'hair care', 'haircare'],
    verticals: ['haircare'],
    conjunctionTokens: ['scalp', 'serum'],
    positiveTitleTokens: ['serum'],
    suppressedTokenCategories: ['scalp', 'serum'],
    negativeClasses: [
      'shampoo',
      'conditioner',
      'mask',
      'masks',
      'oil',
      'oils',
      'brush',
      'brushes',
      'tool',
      'tools',
      'set',
      'sets',
      'kit',
      'kits',
      'bundle',
      'bundles',
      'duo',
      'trio',
    ],
  }),
  lip_balm: Object.freeze({
    id: 'lip_balm',
    label: 'lip balm',
    phrases: ['lip balm'],
    primaryPositive: ['lip balm'],
    weakPositive: ['lip treatment', 'lip care'],
    verticals: ['makeup'],
    conjunctionTokens: ['lip', 'balm'],
    positiveTitleTokens: ['balm'],
    suppressedTokenCategories: ['lip', 'balm'],
    negativeClasses: [
      'lipstick',
      'mascara',
      'foundation',
      'fragrance',
      'brush',
      'clip',
      'pins',
      'giftset',
      'gift set',
      'set',
      'kit',
      'bundle',
      'duo',
      'trio',
      'routine',
      'essentials',
      'pr box',
      'box',
      'bag',
      'pouch',
      'keychain',
    ],
  }),
  lip_oil: Object.freeze({
    id: 'lip_oil',
    label: 'lip oil',
    phrases: ['lip oil'],
    primaryPositive: ['lip oil'],
    weakPositive: ['lip treatment', 'lip care'],
    verticals: ['makeup'],
    conjunctionTokens: ['lip', 'oil'],
    positiveTitleTokens: ['oil'],
    suppressedTokenCategories: ['lip', 'oil'],
    negativeClasses: [
      'lipstick',
      'mascara',
      'foundation',
      'fragrance',
      'brush',
      'clip',
      'pins',
      'giftset',
      'gift set',
      'set',
      'kit',
      'bundle',
      'duo',
      'trio',
      'routine',
      'essentials',
      'pr box',
      'box',
      'bag',
      'pouch',
      'keychain',
    ],
  }),
  brow_gel: Object.freeze({
    id: 'brow_gel',
    label: 'brow gel',
    phrases: ['brow gel', 'eyebrow gel'],
    primaryPositive: ['brow gel', 'eyebrow gel'],
    weakPositive: ['brow', 'eyebrow'],
    verticals: ['makeup'],
    conjunctionTokens: ['brow', 'gel'],
    positiveTitleTokens: ['gel'],
    suppressedTokenCategories: ['brow', 'gel'],
    negativeClasses: [
      'pencil',
      'pomade',
      'wax',
      'serum',
      'mascara',
      'lash',
      'lashes',
      'false lash',
      'false lashes',
      'brush',
      'brushes',
      'tool',
      'tools',
      'set',
      'sets',
      'kit',
      'kits',
      'bundle',
      'bundles',
      'duo',
      'trio',
    ],
  }),
});
const EXPLICIT_BEAUTY_BROWSE_GENERIC_NOISE_CLASSES = Object.freeze([
  'gift card',
  'gift cards',
  'e gift card',
  'e gift cards',
  'egift card',
  'egift cards',
  'giftset',
  'gift set',
  'sample card',
  'sample cards',
  'sample',
  'samples',
  'sampler',
  'starter set',
  'set',
  'sets',
  'kit',
  'kits',
  'bundle',
  'bundles',
  'duo',
  'duos',
  'trio',
  'trios',
  'routine',
  'essentials',
  'bag',
  'bags',
  'pouch',
  'pouches',
  'tote',
  'totes',
  'sticker',
  'stickers',
  'keychain',
  'merch',
  'merchandise',
  'mirror',
  'mirrors',
  'tray',
  'trays',
  'apparel',
  'clothing',
  'sweatpant',
  'sweatpants',
  'hoodie',
  'hoodies',
  'shirt',
  'shirts',
]);
const EXPLICIT_BEAUTY_BROWSE_FORMAT_NOISE_CLASSES = Object.freeze([
  'starter set',
  'set',
  'sets',
  'kit',
  'kits',
  'bundle',
  'bundles',
  'duo',
  'duos',
  'trio',
  'trios',
  'routine',
  'essentials',
]);
const EXPLICIT_BEAUTY_BROWSE_TOOL_CLASSES = Object.freeze([
  'tool',
  'tools',
  'brush',
  'brushes',
  'sponge',
  'sponges',
  'applicator',
  'applicators',
  'comb',
  'combs',
  'puff',
  'puffs',
]);
const EXPLICIT_BEAUTY_VERTICAL_STAGE_BROAD_QUERY_ALLOWLIST = new Set([
  'beauty',
  'skincare',
  'makeup',
  'hair care',
  'haircare',
  'fragrance',
]);
const GENERIC_DISCOVERY_QUERY_TOKENS = new Set([
  'beauty',
  'skincare',
  'makeup',
  'serum',
  'toner',
  'cream',
  'cleanser',
  'moisturizer',
  'moisturiser',
  'lotion',
  'essence',
  'ampoule',
  'treatment',
  'products',
  'product',
]);
const DISCOVERY_DESCRIPTOR_STOP_TOKENS = new Set([
  ...GENERIC_DISCOVERY_QUERY_TOKENS,
  'skin',
  'care',
  'daily',
  'routine',
  'recommended',
  'recommendation',
  'best',
]);
const DISCOVERY_BEAUTY_QUERY_FALLBACKS = {
  serum: ['barrier repair serum', 'niacinamide serum', 'vitamin c serum'],
  toner: ['hydrating toner', 'barrier toner', 'gentle toner'],
  moisturizer: ['barrier moisturizer', 'ceramide moisturizer', 'repair cream'],
  cleanser: ['gentle cleanser', 'hydrating cleanser', 'cream cleanser'],
  sunscreen: ['daily sunscreen', 'mineral sunscreen', 'spf 50 sunscreen'],
  lip: ['lip treatment', 'lip balm', 'lip oil'],
  beauty: ['barrier repair skincare', 'niacinamide skincare', 'hydrating skincare'],
};
const DOMAIN_KEYWORDS = {
  beauty: [
    'beauty',
    'skincare',
    'makeup',
    'serum',
    'toner',
    'cream',
    'cleanser',
    'moisturizer',
    'moisturiser',
    'lotion',
    'essence',
    'ampoule',
    'sunscreen',
    'spf',
    'retinol',
    'hyaluronic',
    'salicylic',
    'peptide',
    'vitamin c',
    'lip oil',
    'lip balm',
    'lipstick',
    'gloss',
  ],
  pet: ['pet', 'dog', 'cat', 'leash', 'harness', 'collar', 'pet toy', 'litter'],
  sleepwear: ['sleepwear', 'nightwear', 'nightgown', 'pajama', 'pyjama', 'robe', 'loungewear'],
  apparel: [
    'apparel',
    'clothing',
    'dress',
    'shirt',
    'blouse',
    'pants',
    'jeans',
    'sweater',
    'hoodie',
    'jacket',
    'coat',
    'vest',
    'skirt',
    'legging',
    'lingerie',
    'bra',
    'bralette',
    'underwear',
    'panty',
    'panties',
    'shapewear',
    'bodysuit',
    'shoe',
    'sneaker',
    'bag',
    'tote',
  ],
};
const WEAK_CATEGORY_LABELS = new Set(['', 'all', 'catalog', 'external', 'misc', 'other', 'product', 'products', 'unknown']);
const browsePoolCache = new Map();
// Brand-direct pool results, keyed on the inputs that decide them (never on the viewer). See
// loadBrandScopedDirectCandidates.
// 200, not the ~22 brands of the incident: the key is brand x candidate limit x order-by-recency,
// and page-dependent limits give ~11 live keys per brand (~240 across 22 brands). A 50-entry cap
// was simulated to cut cache avoidance from 0.93 to 0.78 at 5 brand-page rps/instance (3.1x the
// DB loads). Worst-case heap at 200 full entries measured 0.6-0.8 GB against a 4Gi limit.
const BRAND_DIRECT_POOL_CACHE_MAX_ENTRIES = 200;
const brandDirectPoolCache = new Map();
const brandDirectPoolInflight = new Map();
const browseCatalogCountCache = new Map();
const discoveryDbDependencyProbeCache = {
  value: null,
  expiresAt: 0,
  pending: null,
};

class DiscoveryValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DiscoveryValidationError';
    this.statusCode = 400;
    this.code = 'INVALID_DISCOVERY_REQUEST';
  }
}

class DiscoveryCatalogUnavailableError extends Error {
  constructor(message = 'Discovery catalog is unavailable', details = null) {
    super(message);
    this.name = 'DiscoveryCatalogUnavailableError';
    this.statusCode = 503;
    this.code = 'DISCOVERY_CATALOG_UNAVAILABLE';
    this.details =
      details && typeof details === 'object' && !Array.isArray(details)
        ? details
        : {};
  }
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function getDiscoveryCandidateFetchCap(request) {
  if (request?.surface !== 'browse_products') return MAX_CANDIDATE_FETCH;
  return clampInt(
    process.env.DISCOVERY_BROWSE_MAX_CANDIDATE_FETCH,
    DEFAULT_MAX_BROWSE_CANDIDATE_FETCH,
    MAX_CANDIDATE_FETCH,
    2400,
  );
}

// Anonymous cold-start browse traffic skips the internal_catalog provider by
// default so we don't pay a `products_cache JOIN merchant_onboarding` hit on
// every Browse page view (skip reason: anonymous_cold_start_internal_disabled).
// The side-effect is real-merchant products (status=approved, psp_connected,
// fresh products_cache) never reach surfaces like editorial Browse.
//
// This flag lets us opt back in — runs internal_catalog in parallel with the
// external_seed fastpath so the merge sees both. Default off so prod behavior
// is unchanged until staging load-tested (cf. PR #278 lesson on perf
// regressions from "small" defaults).
function shouldIncludeInternalOnNoSignalFastpath() {
  const raw = String(process.env.DISCOVERY_INCLUDE_INTERNAL_ON_NO_SIGNAL || '')
    .trim()
    .toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function uniqStrings(values, limit) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const normalized = String(value || '').trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (limit && out.length >= limit) break;
  }
  return out;
}

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function normalizeDiscoverySort(raw) {
  const value = String(raw || '').trim().toLowerCase();
  return VALID_DISCOVERY_SORTS.has(value) ? value : 'popular';
}

function normalizeDiscoveryQuery(raw) {
  if (typeof raw === 'string') {
    return { text: String(raw).trim() };
  }
  if (!raw || typeof raw !== 'object') {
    return { text: '' };
  }
  return {
    text: String(raw.text || raw.query || '').trim(),
  };
}

function normalizeDiscoveryCategories(values, limit = 12) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const normalized = normalizeText(value || '');
    if (!normalized || isWeakCategoryLabel(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (limit && out.length >= limit) break;
  }
  return out;
}

function normalizeDiscoveryScope(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const brandNames = uniqStrings(
    [
      ...(Array.isArray(source.brand_names) ? source.brand_names : []),
      ...(Array.isArray(source.brandNames) ? source.brandNames : []),
      source.brand_name,
      source.brandName,
    ],
    4,
  );
  const categories = normalizeDiscoveryCategories(
    [
      ...(Array.isArray(source.categories) ? source.categories : []),
      ...(Array.isArray(source.category_names) ? source.category_names : []),
      ...(Array.isArray(source.product_types) ? source.product_types : []),
      source.category,
      source.category_name,
      source.product_type,
      source.productType,
    ],
    12,
  );
  return {
    brand_names: brandNames,
    categories,
  };
}

function normalizeAuthState(raw) {
  const value = String(raw || '').trim().toLowerCase();
  return VALID_AUTH_STATES.has(value) ? value : 'anonymous';
}

function parseViewedAt(raw) {
  if (!raw) return null;
  const ts = Date.parse(String(raw));
  return Number.isFinite(ts) ? ts : null;
}

function roundMetric(value, digits = 4) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Number(numeric.toFixed(digits));
}

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function pickConfiguredEnvValue(primaryEnv, fallbackEnvs = [], normalize = (value) => String(value || '').trim()) {
  const primaryValue = normalize(process.env[primaryEnv]);
  if (primaryValue) {
    return {
      value: primaryValue,
      source: primaryEnv,
      usesLegacyFallback: false,
      configured: true,
    };
  }
  for (const envName of Array.isArray(fallbackEnvs) ? fallbackEnvs : []) {
    const fallbackValue = normalize(process.env[envName]);
    if (!fallbackValue) continue;
    return {
      value: fallbackValue,
      source: envName,
      usesLegacyFallback: true,
      configured: true,
    };
  }
  return {
    value: normalize(''),
    source: null,
    usesLegacyFallback: false,
    configured: false,
  };
}

function resolveDiscoveryProductsSearchBaseUrlConfig() {
  return pickConfiguredEnvValue(
    DISCOVERY_PRODUCTS_SEARCH_PRIMARY_BASE_URL_ENV,
    DISCOVERY_PRODUCTS_SEARCH_FALLBACK_BASE_URL_ENVS,
    normalizeBaseUrl,
  );
}

function getDiscoveryProductsSearchBaseUrl() {
  return resolveDiscoveryProductsSearchBaseUrlConfig().value;
}

function resolveDiscoveryProductsSearchApiKeyConfig() {
  return pickConfiguredEnvValue(
    DISCOVERY_PRODUCTS_SEARCH_PRIMARY_API_KEY_ENV,
    DISCOVERY_PRODUCTS_SEARCH_FALLBACK_API_KEY_ENVS,
    (value) => String(value || '').trim(),
  );
}

function getDiscoveryProductsSearchApiKey() {
  return resolveDiscoveryProductsSearchApiKeyConfig().value;
}

function getDiscoveryProductsSearchTimeoutMs() {
  return clampInt(process.env.DISCOVERY_PRODUCTS_SEARCH_TIMEOUT_MS, 6500, 1000, 20000);
}

function getDiscoveryRecallBudgetMs() {
  return clampInt(process.env.DISCOVERY_RECALL_BUDGET_MS, 1800, 500, 10000);
}

function resolveDiscoveryExternalSeedMarketConfig() {
  const configured = String(process.env.CREATOR_CATEGORIES_EXTERNAL_SEED_MARKET || '')
    .trim()
    .toUpperCase();
  if (configured) {
    return {
      market: configured,
      source: 'CREATOR_CATEGORIES_EXTERNAL_SEED_MARKET',
      isDefault: false,
    };
  }
  return {
    market: DEFAULT_DISCOVERY_EXTERNAL_SEED_MARKET,
    source: 'default',
    isDefault: true,
  };
}

function computeDiscoveryStepTimeoutMs(remainingBudgetMs, providerTimeoutMs = getDiscoveryProductsSearchTimeoutMs()) {
  const configuredTimeout = clampInt(providerTimeoutMs, getDiscoveryProductsSearchTimeoutMs(), 250, 20000);
  const numericRemaining = Number(remainingBudgetMs);
  if (!Number.isFinite(numericRemaining)) return configuredTimeout;
  const cappedBudget = Math.max(0, Math.floor(numericRemaining) - DISCOVERY_STEP_TIMEOUT_RESERVE_MS);
  if (cappedBudget <= 0) return 0;
  return Math.min(configuredTimeout, Math.max(DISCOVERY_STEP_TIMEOUT_MIN_MS, cappedBudget));
}

function classifyDiscoveryHttpFailure(status) {
  const numericStatus = Number(status || 0);
  if (numericStatus === 401) return 'http_401';
  if (numericStatus === 403) return 'http_403';
  if (numericStatus >= 500) return 'http_5xx';
  if (numericStatus >= 400) return 'http_4xx';
  return 'provider_error';
}

function classifyDiscoveryQueryError(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  if (code === 'NO_DATABASE') return 'missing_database';
  if (code === '42P01' || code === '42703') return 'schema_missing';
  return 'query_error';
}

function hasRequiredColumns(columnsMap, tableName, requiredColumns = []) {
  const present = columnsMap.get(String(tableName || '').trim()) || new Set();
  const missingColumns = requiredColumns.filter((column) => !present.has(String(column || '').trim()));
  return {
    ready: missingColumns.length === 0,
    missingColumns,
  };
}

async function probeDiscoveryDatabaseDependencies({ force = false, queryFn = query } = {}) {
  const now = Date.now();
  if (!force && discoveryDbDependencyProbeCache.value && discoveryDbDependencyProbeCache.expiresAt > now) {
    return discoveryDbDependencyProbeCache.value;
  }
  if (!force && discoveryDbDependencyProbeCache.pending) {
    return discoveryDbDependencyProbeCache.pending;
  }

  const databaseConfigured = Boolean(process.env.DATABASE_URL);
  if (!databaseConfigured) {
    const snapshot = {
      database_configured: false,
      ok: false,
      code: 'missing_database',
      internal_catalog: {
        ready: false,
        code: 'missing_database',
        missing_tables: ['products_cache'],
        missing_columns: [],
      },
      external_seeds: {
        ready: false,
        code: 'missing_database',
        missing_tables: ['external_product_seeds'],
        missing_columns: [],
        missing_indexes: [],
        warnings: [],
      },
      beauty_interest_mainline: {
        ready: false,
        code: 'missing_database',
        missing_tables: ['external_product_seeds'],
        missing_columns: [],
        missing_indexes: [],
        warnings: [],
      },
    };
    discoveryDbDependencyProbeCache.value = snapshot;
    discoveryDbDependencyProbeCache.expiresAt = now + DISCOVERY_SCHEMA_PROBE_TTL_MS;
    return snapshot;
  }

  discoveryDbDependencyProbeCache.pending = (async () => {
    try {
      const [columnsResult, indexesResult] = await Promise.all([
        queryFn(
          `
            SELECT table_name, column_name
            FROM information_schema.columns
            WHERE table_schema = ANY(current_schemas(false))
              AND table_name = ANY($1::text[])
          `,
          [['products_cache', 'external_product_seeds']],
        ),
        queryFn(
          `
            SELECT tablename, indexname
            FROM pg_indexes
            WHERE schemaname = ANY(current_schemas(false))
              AND tablename = ANY($1::text[])
          `,
          [['external_product_seeds']],
        ),
      ]);

      const columnsMap = new Map();
      for (const row of Array.isArray(columnsResult?.rows) ? columnsResult.rows : []) {
        const tableName = String(row?.table_name || '').trim();
        const columnName = String(row?.column_name || '').trim();
        if (!tableName || !columnName) continue;
        if (!columnsMap.has(tableName)) columnsMap.set(tableName, new Set());
        columnsMap.get(tableName).add(columnName);
      }

      const indexNames = new Set(
        (Array.isArray(indexesResult?.rows) ? indexesResult.rows : [])
          .map((row) => String(row?.indexname || '').trim())
          .filter(Boolean),
      );

      const internalColumns = hasRequiredColumns(columnsMap, 'products_cache', [
        'id',
        'merchant_id',
        'product_data',
        'expires_at',
        'cached_at',
      ]);
      const externalColumns = hasRequiredColumns(columnsMap, 'external_product_seeds', [
        'id',
        'external_product_id',
        'destination_url',
        'canonical_url',
        'title',
        'seed_data',
        'market',
        'tool',
        'status',
        'attached_product_key',
        'updated_at',
        'created_at',
      ]);
      const missingIndexes = DISCOVERY_EXTERNAL_SEED_REQUIRED_INDEXES.filter(
        (indexName) => !indexNames.has(indexName),
      );
      const externalWarnings = missingIndexes.length > 0 ? ['missing_recall_indexes'] : [];

      const snapshot = {
        database_configured: true,
        ok: internalColumns.ready && externalColumns.ready,
        code: internalColumns.ready && externalColumns.ready ? null : 'schema_missing',
        internal_catalog: {
          ready: internalColumns.ready,
          code: internalColumns.ready ? null : 'schema_missing',
          missing_tables: columnsMap.has('products_cache') ? [] : ['products_cache'],
          missing_columns: internalColumns.missingColumns,
        },
        external_seeds: {
          ready: externalColumns.ready,
          code: externalColumns.ready ? null : 'schema_missing',
          missing_tables: columnsMap.has('external_product_seeds') ? [] : ['external_product_seeds'],
          missing_columns: externalColumns.missingColumns,
          missing_indexes: missingIndexes,
          warnings: externalWarnings,
        },
        beauty_interest_mainline: {
          ready: externalColumns.ready,
          code: externalColumns.ready ? null : 'schema_missing',
          missing_tables: columnsMap.has('external_product_seeds') ? [] : ['external_product_seeds'],
          missing_columns: externalColumns.missingColumns,
          missing_indexes: missingIndexes,
          warnings: externalWarnings,
        },
      };
      discoveryDbDependencyProbeCache.value = snapshot;
      discoveryDbDependencyProbeCache.expiresAt = Date.now() + DISCOVERY_SCHEMA_PROBE_TTL_MS;
      return snapshot;
    } catch (err) {
      const code = classifyDiscoveryQueryError(err);
      const snapshot = {
        database_configured: true,
        ok: false,
        code,
        internal_catalog: {
          ready: false,
          code,
          missing_tables: [],
          missing_columns: [],
          error: err?.message || String(err),
        },
        external_seeds: {
          ready: false,
          code,
          missing_tables: [],
          missing_columns: [],
          missing_indexes: [],
          warnings: [],
          error: err?.message || String(err),
        },
        beauty_interest_mainline: {
          ready: false,
          code,
          missing_tables: [],
          missing_columns: [],
          missing_indexes: [],
          warnings: [],
          error: err?.message || String(err),
        },
      };
      discoveryDbDependencyProbeCache.value = snapshot;
      discoveryDbDependencyProbeCache.expiresAt = Date.now() + DISCOVERY_SCHEMA_PROBE_TTL_MS;
      return snapshot;
    } finally {
      discoveryDbDependencyProbeCache.pending = null;
    }
  })();

  return discoveryDbDependencyProbeCache.pending;
}

async function getDiscoveryProviderDatabaseState(providerName, options = {}) {
  const snapshot = await probeDiscoveryDatabaseDependencies(options);
  const provider = String(providerName || '').trim();
  if (provider === 'internal_catalog') return snapshot.internal_catalog;
  if (provider === 'external_seeds') return snapshot.external_seeds;
  if (provider === 'beauty_interest_mainline') return snapshot.beauty_interest_mainline;
  return null;
}

async function getDiscoveryHealthSnapshot(options = {}) {
  const baseUrlConfig = resolveDiscoveryProductsSearchBaseUrlConfig();
  const apiKeyConfig = resolveDiscoveryProductsSearchApiKeyConfig();
  const marketConfig = resolveDiscoveryExternalSeedMarketConfig();
  const databaseSnapshot = await probeDiscoveryDatabaseDependencies(options);
  const productsSearchReady = Boolean(baseUrlConfig.configured && apiKeyConfig.configured);
  const dbBackedProvidersReady = Boolean(
    databaseSnapshot?.internal_catalog?.ready && databaseSnapshot?.external_seeds?.ready,
  );
  const singleProviderMode = productsSearchReady && !dbBackedProvidersReady;

  return {
    products_search_ready: productsSearchReady,
    db_backed_providers_ready: dbBackedProvidersReady,
    single_provider_mode: singleProviderMode,
    discovery_ready: productsSearchReady && dbBackedProvidersReady,
    products_search: {
      base_url_configured: baseUrlConfig.configured,
      api_key_configured: apiKeyConfig.configured,
      base_url_source: baseUrlConfig.source,
      api_key_source: apiKeyConfig.source,
      legacy_base_url_fallback: baseUrlConfig.usesLegacyFallback,
      legacy_api_key_fallback: apiKeyConfig.usesLegacyFallback,
      timeout_ms: getDiscoveryProductsSearchTimeoutMs(),
      recall_budget_ms: getDiscoveryRecallBudgetMs(),
      degraded: baseUrlConfig.usesLegacyFallback || apiKeyConfig.usesLegacyFallback,
    },
    db_backed_providers: {
      database_configured: Boolean(databaseSnapshot?.database_configured),
      code: databaseSnapshot?.code || null,
      internal_catalog: databaseSnapshot?.internal_catalog || null,
      external_seeds: databaseSnapshot?.external_seeds || null,
      beauty_interest_mainline: databaseSnapshot?.beauty_interest_mainline || null,
    },
    market: {
      value: marketConfig.market,
      source: marketConfig.source,
      is_default: marketConfig.isDefault,
    },
  };
}

function getDiscoveryColdStartQuery() {
  const configured = String(process.env.DISCOVERY_COLD_START_QUERY || '').trim();
  return configured || 'beauty skincare serum';
}

function getDiscoveryColdStartQueries() {
  const configured = String(process.env.DISCOVERY_COLD_START_QUERY_BASKET || '')
    .split(/[|\n]+/)
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const queries = uniqStrings(configured.length > 0 ? configured : DEFAULT_COLD_START_QUERY_BASKET, 8);
  return queries.length > 0 ? queries : [getDiscoveryColdStartQuery()];
}

function getDiscoveryPoolCacheTtlMs() {
  return clampInt(process.env.DISCOVERY_POOL_CACHE_TTL_MS, 45000, 1000, 300000);
}

// Minutes, not seconds: the cache is per gateway instance (no shared store), so a short TTL spread
// over 4-6 instances would rarely hit. 0 disables it.
function getBrandDirectPoolCacheTtlMs() {
  const raw = process.env.DISCOVERY_BRAND_DIRECT_CACHE_TTL_MS;
  if (raw === undefined || String(raw).trim() === '') return 300000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 300000;
  return Math.min(900000, Math.max(0, Math.trunc(parsed)));
}

function buildProductKey(merchantId, productId) {
  const mid = String(merchantId || '').trim();
  const pid = String(productId || '').trim();
  return mid && pid ? `${mid}::${pid}` : '';
}

function normalizeProductUrlForDedupe(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    parsed.search = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return raw.replace(/[?#].*$/, '').replace(/\/+$/, '');
  }
}

function buildExternalSemanticProductKey(product) {
  const canonicalUrl = normalizeProductUrlForDedupe(
    product?.canonical_url || product?.url || product?.destination_url,
  );
  if (canonicalUrl) return `external_url::${canonicalUrl}`;

  const brand = normalizeBrandText(
    product?.brand ||
      product?.brand_name ||
      product?.vendor ||
      product?.vendor_name ||
      product?.manufacturer ||
      '',
  );
  const title = normalizeText(product?.title || product?.name || '');
  if (brand && title) return `external_title::${brand}::${title}`;
  if (title) return `external_title::${title}`;
  return '';
}

function buildDiscoverySemanticProductKey(product) {
  const canonicalUrl = normalizeProductUrlForDedupe(
    product?.canonical_url || product?.url || product?.destination_url,
  );
  if (canonicalUrl) return `semantic_url::${canonicalUrl}`;

  const brand = normalizeBrandText(
    product?.brand ||
      product?.brand_name ||
      product?.vendor ||
      product?.vendor_name ||
      product?.manufacturer ||
      '',
  );
  const title = normalizeText(product?.title || product?.name || '');
  const category = normalizeText(
    product?.product_type || product?.productType || product?.category || product?.parent_category || '',
  );
  if (brand && title) return `semantic_brand_title::${brand}::${title}`;
  if (title && category) return `semantic_title_category::${title}::${category}`;
  if (title) return `semantic_title::${title}`;
  return '';
}

function buildDiscoveryDedupKey(product, { brandScoped = false } = {}) {
  const merchantId = String(product?.merchant_id || product?.merchantId || '').trim();
  const productId = String(product?.product_id || product?.productId || product?.id || '').trim();
  const baseKey = buildProductKey(merchantId, productId);
  // ADR-009: the semantic key exists to collapse crawl-sourced duplicates of one
  // product in a brand-scoped feed. The test named only the retired sentinel, so
  // after the re-key moved that supply onto per-brand observed sellers those rows
  // fell back to the plain product key and could surface as duplicate cards.
  if (!brandScoped || !isExternalSeedSupplyMerchantId(merchantId)) return baseKey;
  return buildExternalSemanticProductKey(product) || baseKey;
}

function normalizeCacheText(value) {
  return normalizeText(value || '').slice(0, 120);
}

function tokenizeDiscoverySearchText(value) {
  return uniqStrings(
    tokenize(String(value || ''))
      .map((token) => String(token || '').trim().toLowerCase())
      .filter((token) => token.length >= 3),
    24,
  );
}

function buildDiscoverySearchPhraseSet(values = [], limit = 6) {
  return uniqStrings(
    (Array.isArray(values) ? values : [values])
      .map((value) => String(value || '').trim().replace(/\s+/g, ' '))
      .filter(Boolean),
    limit,
  );
}

function buildDiscoverySearchTerms(values = []) {
  const phrases = buildDiscoverySearchPhraseSet(values, 8);
  const tokens = uniqStrings(
    phrases.flatMap((phrase) => tokenizeDiscoverySearchText(phrase)),
    24,
  );
  return {
    phrases,
    tokens,
  };
}

function buildDiscoveryDatabaseSearchTerms(values = [], options = {}) {
  const maxPhrases = clampInt(options.maxPhrases, 4, 1, 8);
  const maxTokens = clampInt(options.maxTokens, 24, 4, 24);
  const phrases = buildDiscoverySearchPhraseSet(values, 8);
  const specificPhrases = phrases.filter((phrase) => isSpecificDiscoveryQueryText(phrase));
  const effectivePhrases = uniqStrings(
    (specificPhrases.length > 0 ? specificPhrases : phrases).slice(0, maxPhrases),
    maxPhrases,
  );
  const tokens = uniqStrings(
    effectivePhrases
      .flatMap((phrase) => tokenizeDiscoverySearchText(phrase))
      .filter((token) => !GENERIC_DISCOVERY_QUERY_TOKENS.has(token)),
    maxTokens,
  );
  return {
    phrases: effectivePhrases,
    tokens,
  };
}

function buildDiscoveryLikePatternsFromTerms(phrases = [], tokens = [], { phraseOnlyForMultiword = false } = {}) {
  const phrasePatterns = [];
  const tokenPatterns = [];
  let hasMultiwordPhrase = false;

  for (const phrase of Array.isArray(phrases) ? phrases : []) {
    const normalized = normalizeText(phrase || '');
    if (!normalized || normalized.length < 3) continue;
    const words = normalized.split(/\s+/).filter(Boolean);
    if (words.length > 1) hasMultiwordPhrase = true;
    phrasePatterns.push(`%${normalized}%`);
    if (words.length > 1) {
      phrasePatterns.push(`%${words.join('%')}%`);
    }
  }

  for (const token of Array.isArray(tokens) ? tokens : []) {
    const normalized = normalizeText(token || '');
    if (!normalized || normalized.length < 3) continue;
    tokenPatterns.push(`%${normalized}%`);
  }

  return uniqStrings(
    phraseOnlyForMultiword && hasMultiwordPhrase
      ? phrasePatterns
      : phrasePatterns.concat(tokenPatterns),
    16,
  );
}

function resolveBeautyInterestPhraseHint(phrase) {
  const normalized = normalizeText(phrase || '');
  if (!normalized) return { categories: [], verticals: [] };
  const compoundIntent = resolveExplicitBeautyCompoundIntent(normalized);
  const compoundRule = compoundIntent ? EXPLICIT_BEAUTY_COMPOUND_INTENT_RULES[compoundIntent] : null;
  if (compoundRule) {
    return {
      categories: [...compoundRule.primaryPositive, ...compoundRule.weakPositive],
      primaryCategories: compoundRule.primaryPositive,
      weakCategories: compoundRule.weakPositive,
      verticals: compoundRule.verticals,
      compoundIntent,
    };
  }
  const exactHint = BEAUTY_INTEREST_CATEGORY_BY_PHRASE[normalized];
  if (exactHint) return exactHint;

  const tokens = new Set(tokenizeDiscoverySearchText(normalized));
  if (tokens.has('hair') && tokens.has('oil')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['hair oil'];
  }
  if (tokens.has('face') && tokens.has('wash')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['face wash'];
  }
  if (tokens.has('hair') && tokens.has('mask')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['hair mask'];
  }
  if (tokens.has('dry') && tokens.has('shampoo')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['dry shampoo'];
  }
  if (tokens.has('leave') && tokens.has('conditioner')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['leave in conditioner'];
  }
  if (tokens.has('scalp') && tokens.has('serum')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['scalp serum'];
  }
  if (tokens.has('lip') && tokens.has('balm')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['lip balm'];
  }
  if (tokens.has('lip') && tokens.has('oil')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['lip oil'];
  }
  if ((tokens.has('brow') || tokens.has('eyebrow')) && tokens.has('gel')) {
    return BEAUTY_INTEREST_CATEGORY_BY_PHRASE['brow gel'];
  }
  return { categories: [], verticals: [] };
}

function resolveExplicitBeautyCompoundIntent(queryText) {
  const normalized = normalizeText(queryText || '');
  if (!normalized) return null;
  const tokens = new Set(tokenizeDiscoverySearchText(normalized));
  if (normalized === 'face wash' || (tokens.has('face') && tokens.has('wash'))) return 'face_wash';
  if (normalized === 'hair oil' || (tokens.has('hair') && tokens.has('oil'))) return 'hair_oil';
  if (normalized === 'hair mask' || (tokens.has('hair') && tokens.has('mask'))) return 'hair_mask';
  if (normalized === 'dry shampoo' || (tokens.has('dry') && tokens.has('shampoo'))) return 'dry_shampoo';
  if (
    normalized === 'leave in conditioner' ||
    normalized === 'leave-in conditioner' ||
    (tokens.has('leave') && tokens.has('conditioner'))
  ) {
    return 'leave_in_conditioner';
  }
  if (normalized === 'scalp serum' || (tokens.has('scalp') && tokens.has('serum'))) return 'scalp_serum';
  if (normalized === 'lip balm' || (tokens.has('lip') && tokens.has('balm'))) return 'lip_balm';
  if (normalized === 'lip oil' || (tokens.has('lip') && tokens.has('oil'))) return 'lip_oil';
  if (normalized === 'brow gel' || normalized === 'eyebrow gel') return 'brow_gel';
  if ((tokens.has('brow') || tokens.has('eyebrow')) && tokens.has('gel')) return 'brow_gel';
  return null;
}

function compactBrandToken(value) {
  return normalizeBrandText(value).replace(/\s+/g, '');
}

// Every brand-scope alias, as BOTH the normalized form every consumer matches on and the
// spelling the caller actually sent. The brand-page seed scan needs the second one: it keys
// the indexed brand identity through brandIdentityKey, whose SQL twin folds ONLY the Latin-1
// accent table, while normalizeBrandText folds every combining mark (NFKD). A brand page for
// "Señora Skin" therefore bound 'senoraskin' against an indexed 'señoraskin' and returned
// nothing — measured on prod 2026-09-16: 1 of 11,817 attached seed rows, brand "Aetās".
//
// The spelling has to be carried rather than recovered: buildBrandQueryVariants returns
// variants that have ALREADY been through normalizeBrandText, so by the time a variant is
// seen here the caller's spelling is gone. It is restored for the one variant that is the
// brand name's own normalization; the derived variants (a dropped suffix token, the compacted
// form) are built out of normalized tokens and have no original spelling to restore.
function buildBrandScopeAliasEntries(brandNames = []) {
  const entries = [];
  const byNormalized = new Map();
  for (const rawBrand of Array.isArray(brandNames) ? brandNames : []) {
    const brandName = String(rawBrand || '').trim();
    if (!brandName) continue;
    const brandNameNormalized = normalizeBrandText(brandName);
    const detected = detectBrandEntities(brandName, { candidateProducts: [] });
    const variants = buildBrandQueryVariants(
      brandName,
      Array.isArray(detected?.brands) && detected.brands.length ? detected.brands : [brandName],
    );
    variants.forEach((variant) => {
      const normalized = normalizeBrandText(variant);
      if (!normalized) return;
      let entry = byNormalized.get(normalized);
      if (!entry) {
        entry = { normalized, spellings: [] };
        byNormalized.set(normalized, entry);
        entries.push(entry);
      }
      // EVERY brand name in the scope that folds to this alias contributes its spelling, not
      // just the first one to reach it. A scope of ["Aetas", "Aetās"] folds to the single alias
      // 'aetas', and keeping only the first spelling made the brand page NON-MONOTONIC in its
      // own scope: ["Aetas","Aetās"] returned strictly fewer rows than ["Aetās"] alone, and
      // swapping the order of an array the client controls changed the result.
      if (normalized === brandNameNormalized && !entry.spellings.includes(brandName)) {
        entry.spellings.push(brandName);
      }
    });
  }
  // A derived variant (a dropped suffix token, the compacted form) is built out of normalized
  // tokens and has no original spelling to restore, so it stands for itself.
  for (const entry of entries) {
    if (!entry.spellings.length) entry.spellings.push(entry.normalized);
  }
  return entries;
}

// The normalized aliases, unchanged: this is what every brand consumer other than the seed
// scan matches on (cache keys, the browse count query, matchesBrandScopeCandidate). Defined
// through the entries above so the two lists cannot drift in content or in order.
function buildBrandScopeAliases(brandNames = []) {
  return buildBrandScopeAliasEntries(brandNames).map((entry) => entry.normalized);
}

function buildSellableStatusPredicate(statusExpr) {
  const expr = `lower(coalesce(${statusExpr}, ''))`;
  const allowed = SELLABLE_PRODUCT_STATUS_VALUES.map((value) => `'${value}'`).join(', ');
  return `(${expr} = '' OR ${expr} IN (${allowed}))`;
}

function getDiscoveryBrowseCatalogCountCacheTtlMs() {
  return clampInt(process.env.DISCOVERY_BROWSE_COUNT_CACHE_TTL_MS, 60000, 1000, 300000);
}

// How long a count past its freshness TTL may still be SERVED while a refresh runs in the background.
// The count is the catalog-wide product total for unfiltered browse: identical for every visitor, moving
// slowly, and not used for pagination (browse `hasMore` reads the cursor's has_next_page). The
// per-instance cache it lives in expired after 60s, but unfiltered landing-page traffic is a handful of
// requests an hour spread over 4+ instances - so in production the entry had always expired before the
// next visitor, and every one of them waited ~0.9-1.7s on a query that "scans broad JSON text". 0 turns
// stale serving off and restores the old behaviour exactly.
function getDiscoveryBrowseCatalogCountMaxStaleMs() {
  return clampInt(process.env.DISCOVERY_BROWSE_COUNT_MAX_STALE_MS, 6 * 60 * 60 * 1000, 0, 24 * 60 * 60 * 1000);
}

// One refresh per key at a time: a burst of stale reads must not fan out into a burst of full scans.
const browseCatalogCountInflight = new Map();

function buildDiscoveryBrowseCatalogCountCacheKey(request, { market = '' } = {}) {
  return JSON.stringify({
    surface: request?.surface || 'unknown',
    market: String(market || '').trim().toUpperCase(),
    scope: {
      brand_aliases: buildBrandScopeAliases(request?.scope?.brand_names || []),
      categories: normalizeDiscoveryCategories(request?.scope?.categories, 12),
    },
    query: {
      text: String(request?.query?.text || '').trim().toLowerCase().replace(/\s+/g, ' '),
    },
  });
}

function readBrowseCatalogCountCache(cacheKey) {
  const entry = browseCatalogCountCache.get(cacheKey);
  if (!entry || !entry.value) return null;
  const now = Date.now();
  if (entry.expiresAt > now) return { value: entry.value, state: 'fresh' };
  if (entry.expiresAt + getDiscoveryBrowseCatalogCountMaxStaleMs() > now) {
    return { value: entry.value, state: 'stale' };
  }
  browseCatalogCountCache.delete(cacheKey);
  return null;
}

function writeBrowseCatalogCountCache(cacheKey, value) {
  browseCatalogCountCache.set(cacheKey, {
    value,
    storedAt: Date.now(),
    expiresAt: Date.now() + getDiscoveryBrowseCatalogCountCacheTtlMs(),
  });
  if (browseCatalogCountCache.size > 100) {
    const oldestKey = Array.from(browseCatalogCountCache.entries()).sort((a, b) => a[1].storedAt - b[1].storedAt)[0]?.[0];
    if (oldestKey) browseCatalogCountCache.delete(oldestKey);
  }
}

function buildStableBrowseCatalogCountQuery(request, { includeIdentityJoin = true } = {}) {
  const marketConfig = resolveDiscoveryExternalSeedMarketConfig();
  const market = marketConfig.market;
  const tool = 'creator_agents';
  const params = [];
  const bind = (value) => {
    params.push(value);
    return `$${params.length}`;
  };

  const marketBind = bind(market);
  const toolBind = bind(tool);
  const normalizedCategories = normalizeDiscoveryCategories(request?.scope?.categories, 12);
  const brandAliases = buildBrandScopeAliases(request?.scope?.brand_names || []);
  const brandCompacts = uniqStrings(
    brandAliases.map((value) => compactBrandToken(value)).filter(Boolean),
    12,
  );
  const brandPatterns = uniqStrings(
    brandAliases
      .map((value) => String(value || '').trim().toLowerCase())
      .filter(Boolean)
      .map((value) => `%${value}%`),
    12,
  );
  const rawQueryText = String(request?.query?.text || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const queryTerms = buildDiscoveryDatabaseSearchTerms(rawQueryText ? [rawQueryText] : [], {
    maxPhrases: 4,
    maxTokens: 8,
  });

  const filteredClauses = ['TRUE'];

  if (brandCompacts.length > 0 || brandPatterns.length > 0) {
    const brandClauses = [];
    if (brandCompacts.length > 0) {
      brandClauses.push(`brand_compact = ANY(${bind(brandCompacts)}::text[])`);
    }
    if (brandPatterns.length > 0) {
      brandClauses.push(`search_text LIKE ANY(${bind(brandPatterns)}::text[])`);
    }
    filteredClauses.push(`(${brandClauses.join(' OR ')})`);
  }

  if (normalizedCategories.length > 0) {
    filteredClauses.push(`category_text = ANY(${bind(normalizedCategories)}::text[])`);
  }

  if (rawQueryText) {
    const queryClauses = [`search_text LIKE ${bind(`%${rawQueryText}%`)}`];
    if (queryTerms.phrases.length > 0) {
      const phrasesBind = bind(queryTerms.phrases);
      queryClauses.push(
        `(SELECT count(*)::int FROM unnest(${phrasesBind}::text[]) phrase WHERE phrase <> '' AND search_text LIKE '%' || phrase || '%') > 0`,
      );
    }
    if (queryTerms.tokens.length > 0) {
      const tokensBind = bind(queryTerms.tokens);
      const minTokenHitsBind = bind(Math.max(1, Math.ceil(queryTerms.tokens.length * 0.6)));
      queryClauses.push(
        `(SELECT count(*)::int FROM unnest(${tokensBind}::text[]) token WHERE token <> '' AND search_text LIKE '%' || token || '%') >= ${minTokenHitsBind}`,
      );
    }
    filteredClauses.push(`(${queryClauses.join(' OR ')})`);
  }

  // Project ONLY the columns a filter clause actually reads.
  //
  // This is a COUNT. Its output is one integer, so any column computed in the
  // source CTEs that no WHERE clause consumes is pure wasted work — and the
  // waste is not small. `search_text` is lower(concat_ws(...)) over ~15
  // seed_data JSON paths per row, which forces a full JSONB detoast of every
  // qualifying seed. That cost is linear in the servable corpus: measured at
  // 1.1s when 49 seeds cleared the serving gate and 8.9s once 3,681 did, on
  // exactly the same plan.
  //
  // Which shapes reach this count is decided by shouldUseStableBrowseCatalogTotal:
  // generic browse, category-only, and query+category. Query-only and anything
  // brand-scoped never get here. Of the three that do, generic and category-only
  // read no `search_text` at all, and that is where the 8.9s -> 1.0s comes from.
  // query+category still reads it and still pays the detoast; that shape is
  // correct, just not faster.
  //
  // The gates are DERIVED from the built clauses rather than restating their
  // conditions, so a future clause that reads one of these columns cannot be
  // forgotten by the gate — that failure is a silently WRONG COUNT (comparing
  // against ''), not an error. The columns stay in the CTE shape as constants
  // so the clause text under every scope is byte-for-byte unchanged.
  const filteredClauseSql = filteredClauses.join('\n');
  const needsSearchText = filteredClauseSql.includes('search_text');
  const needsBrandCompact = filteredClauseSql.includes('brand_compact');
  const needsCategoryText = filteredClauseSql.includes('category_text');

  const internalListingIdExpr = `
    coalesce(
      nullif(pc.product_data->>'product_id', ''),
      nullif(pc.product_data->>'id', ''),
      nullif(pc.platform_product_id, '')
    )
  `;
  const internalBrandTextExpr = `
    lower(trim(coalesce(
      pc.product_data #>> '{brand,name}',
      pc.product_data->>'brand',
      pc.product_data->>'brand_name',
      pc.product_data->>'vendor',
      pc.product_data->>'vendor_name',
      pc.product_data->>'manufacturer',
      ''
    )))
  `;
  const internalCategoryExpr = `
    lower(trim(coalesce(
      pc.product_data->>'product_type',
      pc.product_data->>'productType',
      pc.product_data->>'category',
      pc.product_data->>'category_name',
      ''
    )))
  `;
  const internalSearchTextExpr = `
    lower(concat_ws(' ',
      coalesce(pc.product_data->>'title', ''),
      coalesce(pc.product_data->>'name', ''),
      coalesce(pc.product_data->>'description', ''),
      coalesce(pc.product_data #>> '{brand,name}', ''),
      coalesce(pc.product_data->>'brand', ''),
      coalesce(pc.product_data->>'brand_name', ''),
      coalesce(pc.product_data->>'vendor', ''),
      coalesce(pc.product_data->>'vendor_name', ''),
      coalesce(pc.product_data->>'manufacturer', ''),
      coalesce(pc.product_data->>'category', ''),
      coalesce(pc.product_data->>'product_type', '')
    ))
  `;
  const externalListingIdExpr = `
    coalesce(
      nullif(eps.external_product_id, ''),
      nullif(eps.seed_data->>'external_product_id', ''),
      nullif(eps.seed_data->>'product_id', ''),
      nullif(eps.canonical_url, ''),
      nullif(eps.destination_url, ''),
      concat('row:', eps.id::text)
    )
  `;
  const externalSearchTextExpr = `
    lower(concat_ws(' ',
      coalesce(eps.seed_data->'derived'->'recall'->>'retrieval_title', ''),
      coalesce(eps.seed_data->'derived'->'recall'->>'retrieval_summary', ''),
      ${EXTERNAL_SEED_RECALL_SQL_FIELDS.ingredientTokens},
      ${EXTERNAL_SEED_RECALL_SQL_FIELDS.aliasTokens},
      coalesce(eps.title, ''),
      coalesce(eps.seed_data->>'title', ''),
      coalesce(eps.seed_data->>'description', ''),
      coalesce(eps.seed_data->'snapshot'->>'description', ''),
      coalesce(eps.seed_data->>'brand', ''),
      coalesce(eps.seed_data->>'brand_name', ''),
      coalesce(eps.seed_data->>'vendor', ''),
      coalesce(eps.seed_data->>'vendor_name', ''),
      coalesce(eps.seed_data->>'category', ''),
      coalesce(eps.seed_data->'snapshot'->>'category', ''),
      coalesce(eps.seed_data->>'product_type', ''),
      coalesce(eps.seed_data->'snapshot'->>'product_type', '')
    ))
  `;

  const dedupeExpr = includeIdentityJoin
    ? `coalesce('sellable:' || pil.sellable_item_group_id, 'source:' || filtered.source_listing_ref)`
    : `'source:' || filtered.source_listing_ref`;
  const identityJoinSql = includeIdentityJoin
    ? `
      LEFT JOIN pdp_identity_listing pil
        ON pil.source_listing_ref = filtered.source_listing_ref
       AND pil.identity_status = 'approved'
       AND pil.live_read_enabled = true
    `
    : '';

  return {
    market,
    params,
    sql: `
      WITH internal_source AS (
        SELECT DISTINCT ON (pc.merchant_id, ${internalListingIdExpr})
          pc.merchant_id,
          ${internalListingIdExpr} AS product_id,
          pc.merchant_id || ':' || ${internalListingIdExpr} AS source_listing_ref,
          ${needsBrandCompact ? `regexp_replace(${internalBrandTextExpr}, '[^a-z0-9]+', '', 'g')` : "''::text"} AS brand_compact,
          ${needsCategoryText ? internalCategoryExpr : "''::text"} AS category_text,
          ${needsSearchText ? internalSearchTextExpr : "''::text"} AS search_text
        FROM products_cache pc
        JOIN merchant_onboarding mo
          ON mo.merchant_id = pc.merchant_id
        WHERE (pc.expires_at IS NULL OR pc.expires_at > now())
          AND ${activeProductsCacheSourceWhere('pc')}
          AND ${buildSellableStatusPredicate("pc.product_data->>'status'")}
          AND COALESCE(lower(pc.product_data->>'orderable'), 'true') <> 'false'
          AND mo.status NOT IN ('deleted', 'rejected')
          AND ${transactionCapableMerchantWhere('mo')}
          AND ${internalListingIdExpr} IS NOT NULL
        ORDER BY
          pc.merchant_id,
          ${internalListingIdExpr},
          pc.cached_at DESC NULLS LAST,
          pc.id DESC
      ),
      external_source AS (
        SELECT DISTINCT ON (${externalListingIdExpr})
          '${EXTERNAL_SEED_MERCHANT_ID}'::text AS merchant_id,
          ${externalListingIdExpr} AS product_id,
          '${EXTERNAL_SEED_MERCHANT_ID}'::text || ':' || ${externalListingIdExpr} AS source_listing_ref,
          ${needsBrandCompact ? `regexp_replace(${EXTERNAL_SEED_RECALL_SQL_FIELDS.brand}, '[^a-z0-9]+', '', 'g')` : "''::text"} AS brand_compact,
          ${needsCategoryText ? `trim(${EXTERNAL_SEED_RECALL_SQL_FIELDS.category})` : "''::text"} AS category_text,
          ${needsSearchText ? externalSearchTextExpr : "''::text"} AS search_text
        FROM external_product_seeds eps
        WHERE eps.status = 'active'
          AND ${buildDiscoveryAttachedSeedServingExistsSql('eps')}
          AND eps.market = ${marketBind}
          AND (eps.tool = '*' OR eps.tool = ${toolBind})
          AND coalesce(lower(eps.seed_data#>>'{suppression_flags,exclude_from_recall}'), 'false') <> 'true'
          AND coalesce(lower(eps.seed_data#>>'{derived,recall,suppression_flags,exclude_from_recall}'), 'false') <> 'true'
          AND ${externalListingIdExpr} IS NOT NULL
        ORDER BY
          ${externalListingIdExpr},
          eps.updated_at DESC NULLS LAST,
          eps.created_at DESC NULLS LAST,
          eps.id DESC
      ),
      corpus_source AS (
        SELECT * FROM internal_source
        UNION ALL
        SELECT * FROM external_source
      ),
      filtered AS (
        SELECT *
        FROM corpus_source
        WHERE ${filteredClauses.join('\n          AND ')}
      )
      SELECT COUNT(DISTINCT ${dedupeExpr})::int AS total
      FROM filtered
      ${identityJoinSql}
    `,
  };
}

async function runStableBrowseCatalogCount(request, { queryFn, cacheKey, cacheEnabled }) {
  const attempts = [true, false];
  let lastError = null;
  for (const includeIdentityJoin of attempts) {
    const statement = buildStableBrowseCatalogCountQuery(request, { includeIdentityJoin });
    try {
      const result = await queryFn(statement.sql, statement.params);
      const total = Math.max(0, Number(result?.rows?.[0]?.total || 0) || 0);
      const output = {
        total,
        source: includeIdentityJoin ? 'stable_catalog_identity_grouped' : 'stable_catalog_source_listing',
      };
      if (cacheEnabled) writeBrowseCatalogCountCache(cacheKey, output);
      return output;
    } catch (err) {
      lastError = err;
      const failureReason = classifyDiscoveryQueryError(err);
      if (includeIdentityJoin && failureReason === 'schema_missing') {
        continue;
      }
      break;
    }
  }

  logger.warn(
    {
      err: lastError?.message || String(lastError),
      surface: request?.surface,
      scope: request?.scope || null,
      query_text: request?.query?.text || '',
    },
    'stable browse catalog count failed; falling back to runtime corpus size',
  );
  return null;
}

// Shares one in-flight count per key. A failed refresh leaves any stale entry in place, so the next
// reader keeps getting the last good total rather than falling back to the runtime corpus size.
function loadStableBrowseCatalogCountOnce(request, { queryFn, cacheKey, cacheEnabled }) {
  if (!cacheEnabled) return runStableBrowseCatalogCount(request, { queryFn, cacheKey, cacheEnabled });
  const inflight = browseCatalogCountInflight.get(cacheKey);
  if (inflight) return inflight;
  const pending = runStableBrowseCatalogCount(request, { queryFn, cacheKey, cacheEnabled }).finally(() => {
    browseCatalogCountInflight.delete(cacheKey);
  });
  browseCatalogCountInflight.set(cacheKey, pending);
  return pending;
}

async function countStableBrowseCatalogTotal(request, { queryFn = query, useCache = true } = {}) {
  if (!request || request.surface !== 'browse_products' || typeof queryFn !== 'function' || !process.env.DATABASE_URL) {
    return null;
  }

  const { market } = resolveDiscoveryExternalSeedMarketConfig();
  const cacheEnabled = useCache !== false && queryFn === query;
  const cacheKey = buildDiscoveryBrowseCatalogCountCacheKey(request, { market });
  if (cacheEnabled) {
    const cached = readBrowseCatalogCountCache(cacheKey);
    if (cached?.state === 'fresh') return cached.value;
    if (cached?.state === 'stale') {
      // Serve the last good total NOW and refresh behind it. The refresh is deliberately not awaited:
      // awaiting it would reinstate the ~1s wait this exists to remove. Its rejection is already handled
      // inside runStableBrowseCatalogCount, which returns null rather than throwing.
      loadStableBrowseCatalogCountOnce(request, { queryFn, cacheKey, cacheEnabled });
      return cached.value;
    }
  }
  return loadStableBrowseCatalogCountOnce(request, { queryFn, cacheKey, cacheEnabled });
}

function shouldUseStableBrowseCatalogTotal(request) {
  if (!request || request.surface !== 'browse_products') return false;
  // Public /products?q= already has a bounded recall pool and cursor. The
  // stable total query scans broad JSON text and can dominate live latency.
  if (isExplicitQueryScopedBrowseRequest(request)) return false;
  if (hasBrandScope(request)) return false;
  return true;
}

function resolveBrandDirectCandidateLimit(request, limit) {
  const safeLimit = clampInt(
    limit,
    resolveDiscoveryCandidateLimit(request),
    24,
    getDiscoveryCandidateFetchCap(request),
  );
  if (isBrandScopeOnlyQuery(request)) {
    const requestedPage = clampInt(request?.page, 1, 1, 1000);
    const requestedLimit = clampInt(request?.limit, safeLimit, 1, 120);
    const pageNeed =
      requestedPage <= 1
        ? requestedLimit * 3
        : (requestedPage * requestedLimit + requestedLimit) * 2;
    const brandOnlyFloor = Math.max(72, requestedLimit * 3);
    return clampInt(Math.max(pageNeed, safeLimit, brandOnlyFloor), brandOnlyFloor, 48, 360);
  }
  const pageNeed = Math.max(
    request?.page * request?.limit + request?.limit * 3,
    safeLimit * 3,
    120,
  );
  return clampInt(pageNeed, 120, 48, 360);
}

function getBrandDirectPrefetchDelayMs() {
  return clampInt(process.env.DISCOVERY_BRAND_DIRECT_PREFETCH_DELAY_MS, 75, 0, 1000);
}

// A candidate's brand aliases come from two sources with very different costs. The direct fields
// (brand, vendor, ...) are a handful of short strings. The detected aliases run detectBrandEntities -
// a brand-lexicon scan - over the title, name AND FULL DESCRIPTION.
//
// Measured 2026-09-17: matchesBrandScopeCandidate cost ~3ms PER CANDIDATE, almost all of it the
// detection scan (356ms for 120 candidates, 1,074ms for 360, 2,321ms for 784, linear), while
// normalizing the same candidates took ~0.04ms each. It is synchronous, so it also blocks every other
// request on the instance, and phase timings put it at ~491ms of a brand page's p50.
function buildCandidateDirectBrandAliases(candidate) {
  const aliases = new Set();
  [
    candidate?.brand,
    candidate?.raw?.brand,
    candidate?.raw?.brand_name,
    candidate?.raw?.vendor,
    candidate?.raw?.vendor_name,
    candidate?.raw?.manufacturer,
  ].forEach((value) => {
    const normalized = normalizeBrandText(value);
    if (normalized) aliases.add(normalized);
  });
  return Array.from(aliases);
}

function buildCandidateDetectedBrandAliases(candidate) {
  const aliases = new Set();
  const detectionText = [
    candidate?.raw?.title,
    candidate?.raw?.name,
    candidate?.raw?.description,
  ]
    .filter(Boolean)
    .join(' ')
    .trim();

  if (detectionText) {
    const detected = detectBrandEntities(detectionText, { candidateProducts: [] });
    const detectedBrands = Array.isArray(detected?.brands) ? detected.brands : [];
    detectedBrands.forEach((brandName) => {
      buildBrandQueryVariants(brandName, [brandName]).forEach((variant) => {
        const normalized = normalizeBrandText(variant);
        if (normalized) aliases.add(normalized);
      });
    });
  }
  return Array.from(aliases);
}

function matchesNormalizedBrandAlias(candidateBrand, normalizedAlias) {
  if (!candidateBrand || !normalizedAlias) return false;
  if (
    candidateBrand === normalizedAlias ||
    candidateBrand.startsWith(`${normalizedAlias} `) ||
    candidateBrand.endsWith(` ${normalizedAlias}`) ||
    normalizedAlias.startsWith(`${candidateBrand} `) ||
    normalizedAlias.endsWith(` ${candidateBrand}`)
  ) {
    return true;
  }

  const candidateCompact = compactBrandToken(candidateBrand);
  const aliasCompact = compactBrandToken(normalizedAlias);
  if (!candidateCompact || !aliasCompact) return false;
  if (candidateCompact === aliasCompact) return true;
  if (candidateCompact.startsWith(aliasCompact)) return true;
  if (aliasCompact.startsWith(candidateCompact) && candidateCompact.length >= 8) return true;
  return false;
}

function matchesBrandScopeCandidate(candidate, aliases = []) {
  if (!Array.isArray(aliases) || aliases.length === 0) return true;
  // Normalized once per call rather than once per candidate alias pair.
  const normalizedAliases = aliases.map((alias) => normalizeBrandText(alias)).filter(Boolean);
  if (normalizedAliases.length === 0) return false;
  const anyAliasMatches = (candidateAliases) =>
    normalizedAliases.some((normalizedAlias) =>
      candidateAliases.some((candidateBrand) => matchesNormalizedBrandAlias(candidateBrand, normalizedAlias)),
    );
  // The detection scan only runs when the direct fields do not already answer the question. This is
  // the same boolean as matching against the union: `some` over (direct ∪ detected) is exactly
  // `some` over direct OR `some` over detected. It is not an approximation - it is short-circuit
  // evaluation of the identical predicate. On the brand-direct lane every candidate was fetched BY
  // brand, so the direct fields match and the scan never runs.
  if (anyAliasMatches(buildCandidateDirectBrandAliases(candidate))) return true;
  return anyAliasMatches(buildCandidateDetectedBrandAliases(candidate));
}

function parseCandidatePriceAmount(rawPrice) {
  const amount =
    rawPrice?.amount ??
    rawPrice?.current?.amount ??
    rawPrice?.price ??
    rawPrice;
  const numeric = Number(amount);
  return Number.isFinite(numeric) ? numeric : null;
}

function getTopMapKeys(map, limit = 5) {
  return Array.from(map instanceof Map ? map.entries() : [])
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key]) => key);
}

function isWeakCategoryLabel(value) {
  return WEAK_CATEGORY_LABELS.has(normalizeText(value || ''));
}

function scoreDomainHints(text, weight = 1) {
  const normalized = normalizeText(text || '');
  if (!normalized) return new Map();
  const scores = new Map();
  Object.entries(DOMAIN_KEYWORDS).forEach(([domain, keywords]) => {
    let score = 0;
    for (const keyword of keywords) {
      if (normalized.includes(normalizeText(keyword))) score += 1;
    }
    if (score > 0) {
      scores.set(domain, roundMetric(score * weight));
    }
  });
  return scores;
}

function mergeDomainScores(target, source) {
  if (!(target instanceof Map) || !(source instanceof Map)) return target;
  for (const [domain, score] of source.entries()) {
    target.set(domain, roundMetric((target.get(domain) || 0) + Number(score || 0)));
  }
  return target;
}

function normalizeBeautyBucket(value) {
  const bucket = String(value || '').trim().toLowerCase();
  return bucket || null;
}

function scoreBeautyBucketHints(text, weight = 1) {
  const bucket = normalizeBeautyBucket(classifyBeautyBucketFromText(text));
  if (!bucket || bucket === 'general' || bucket === 'other') return new Map();
  return new Map([[bucket, roundMetric(weight)]]);
}

function mergeBeautyBucketScores(target, source) {
  if (!(target instanceof Map) || !(source instanceof Map)) return target;
  for (const [bucket, score] of source.entries()) {
    target.set(bucket, roundMetric((target.get(bucket) || 0) + Number(score || 0)));
  }
  return target;
}

function inferDominantDomain(domainScores) {
  const entries = Array.from(domainScores instanceof Map ? domainScores.entries() : []).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  if (entries.length === 0) return { domain: null, score: 0 };
  const [topDomain, topScore] = entries[0];
  const runnerUp = Number(entries[1]?.[1] || 0);
  if (!(topScore >= 2)) return { domain: null, score: topScore };
  if (topScore < runnerUp * 1.2 && topScore - runnerUp < 1) {
    return { domain: null, score: topScore };
  }
  return { domain: topDomain, score: topScore };
}

function inferPreferredBeautyBucket(beautyBucketScores) {
  const entries = Array.from(beautyBucketScores instanceof Map ? beautyBucketScores.entries() : []).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  if (entries.length === 0) return { bucket: null, score: 0 };
  const [topBucket, topScore] = entries[0];
  const runnerUp = Number(entries[1]?.[1] || 0);
  if (!(topScore >= 1.5)) return { bucket: null, score: topScore };
  if (topScore < runnerUp * 1.15 && topScore - runnerUp < 0.75) {
    return { bucket: null, score: topScore };
  }
  return { bucket: topBucket, score: topScore };
}

function inferBeautyCategory(text) {
  const normalized = normalizeText(text || '');
  if (!normalized) return null;
  if (normalized.includes('serum') || normalized.includes('ampoule') || normalized.includes('essence')) {
    return 'serum';
  }
  if (normalized.includes('toner')) return 'toner';
  if (normalized.includes('cleanser')) return 'cleanser';
  if (normalized.includes('sunscreen') || normalized.includes('spf')) return 'sunscreen';
  if (normalized.includes('lip')) return 'lip';
  if (
    normalized.includes('cream') ||
    normalized.includes('moisturizer') ||
    normalized.includes('moisturiser') ||
    normalized.includes('lotion')
  ) {
    return 'moisturizer';
  }
  return 'beauty';
}

function inferPetCategory(text) {
  const normalized = normalizeText(text || '');
  if (!normalized) return null;
  if (normalized.includes('leash')) return 'leash';
  if (normalized.includes('harness')) return 'harness';
  if (normalized.includes('collar')) return 'collar';
  return 'pet';
}

function inferApparelCategory(text) {
  const normalized = normalizeText(text || '');
  if (!normalized) return null;
  if (DOMAIN_KEYWORDS.sleepwear.some((keyword) => normalized.includes(normalizeText(keyword)))) {
    return 'sleepwear';
  }
  if (/\b(lingerie|underwear|bralette|panty|panties|shapewear|bodysuit)\b/.test(normalized)) {
    return 'lingerie';
  }
  if (normalized.includes('sweater')) return 'sweater';
  if (normalized.includes('dress')) return 'dress';
  if (normalized.includes('jacket') || normalized.includes('coat') || normalized.includes('vest')) {
    return 'outerwear';
  }
  return 'apparel';
}

function inferExplicitDomainFromLabels(values = []) {
  const normalized = normalizeText((Array.isArray(values) ? values : [values]).filter(Boolean).join(' '));
  if (!normalized) return null;
  if (DOMAIN_KEYWORDS.sleepwear.some((keyword) => normalized.includes(normalizeText(keyword)))) {
    return 'sleepwear';
  }
  if (DOMAIN_KEYWORDS.pet.some((keyword) => normalized.includes(normalizeText(keyword)))) {
    return 'pet';
  }
  if (DOMAIN_KEYWORDS.beauty.some((keyword) => normalized.includes(normalizeText(keyword)))) {
    return 'beauty';
  }
  if (DOMAIN_KEYWORDS.apparel.some((keyword) => normalized.includes(normalizeText(keyword)))) {
    return 'apparel';
  }
  return null;
}

function inferCandidateTaxonomy({ merchantId, title, description, rawCategory, rawProductType }) {
  const signalText = [rawProductType, rawCategory, title, description].filter(Boolean).join(' ');
  const domainScores = scoreDomainHints(signalText, 1);
  const { domain } = inferDominantDomain(domainScores);
  const explicitDomain = inferExplicitDomainFromLabels([rawProductType, rawCategory]);
  const resolvedDomain = domain || explicitDomain;
  const normalizedCategory = normalizeText(rawProductType || rawCategory || '');
  const normalizedParent = normalizeText(rawCategory || '');
  const needsInference =
    isExternalSeedSupplyMerchantId(merchantId) ||
    isWeakCategoryLabel(normalizedCategory) ||
    isWeakCategoryLabel(normalizedParent);

  let category = !isWeakCategoryLabel(normalizedCategory) ? normalizedCategory : '';
  let parentCategory = !isWeakCategoryLabel(normalizedParent) ? normalizedParent : '';

  if (needsInference) {
    if (resolvedDomain === 'beauty') {
      category = inferBeautyCategory(signalText) || category;
      parentCategory = 'skincare';
    } else if (resolvedDomain === 'pet') {
      category = inferPetCategory(signalText) || category;
      parentCategory = 'pet';
    } else if (resolvedDomain === 'sleepwear') {
      category = 'sleepwear';
      parentCategory = 'apparel';
    } else if (resolvedDomain === 'apparel') {
      category = inferApparelCategory(signalText) || category;
      parentCategory = 'apparel';
    }
  }

  if (!parentCategory && category) {
    if (resolvedDomain === 'beauty') parentCategory = 'skincare';
    if (resolvedDomain === 'pet') parentCategory = 'pet';
    if (resolvedDomain === 'sleepwear' || resolvedDomain === 'apparel') parentCategory = 'apparel';
  }

  return {
    category: category || '',
    parentCategory: parentCategory || '',
    domain: resolvedDomain || 'unknown',
  };
}

function normalizeRecentView(raw, idx) {
  if (!raw || typeof raw !== 'object') return null;
  const merchantId = String(raw.merchant_id || raw.merchantId || '').trim();
  const productId = String(raw.product_id || raw.productId || raw.id || '').trim();
  const externalProductId = String(raw.external_product_id || raw.externalProductId || '').trim();
  const sourceProductId = String(raw.source_product_id || raw.sourceProductId || externalProductId).trim();
  const title = String(raw.title || raw.name || '').trim();
  const description = String(raw.description || '').trim();
  const brand = String(raw.brand || raw.vendor || '').trim();
  const category = String(raw.category || '').trim();
  const productType = String(raw.product_type || raw.productType || '').trim();
  const source = String(raw.history_source || raw.source || '').trim().toLowerCase();
  const viewedAtMs = parseViewedAt(raw.viewed_at || raw.viewedAt);
  if (!productId && !title && !brand && !category && !productType) return null;
  return {
    merchant_id: merchantId || null,
    product_id: productId || null,
    external_product_id: externalProductId || null,
    source_product_id: sourceProductId || null,
    title,
    description,
    brand,
    category,
    product_type: productType,
    viewed_at: viewedAtMs != null ? new Date(viewedAtMs).toISOString() : null,
    viewed_at_ms: viewedAtMs,
    history_source: source || null,
    original_index: idx,
  };
}

function normalizeDiscoveryDebug(raw) {
  if (raw === true) {
    return {
      enabled: true,
      top_candidates: DEFAULT_DEBUG_TOP_CANDIDATES,
    };
  }
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      top_candidates: DEFAULT_DEBUG_TOP_CANDIDATES,
    };
  }
  return {
    enabled: raw.enabled !== false,
    top_candidates: clampInt(
      raw.top_candidates ?? raw.topCandidates ?? raw.limit,
      DEFAULT_DEBUG_TOP_CANDIDATES,
      1,
      25,
    ),
  };
}

function normalizeDiscoveryResponseDetail(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (VALID_DISCOVERY_RESPONSE_DETAILS.has(normalized)) return normalized;
  return 'full';
}

function encodeDiscoveryCursorPayload(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodeDiscoveryCursorPayload(raw) {
  const normalized = String(raw || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!normalized) return null;
  const padded = normalized + '='.repeat((4 - (normalized.length % 4 || 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

function buildDiscoveryCursorContextSignature(request = {}) {
  return JSON.stringify({
    surface: String(request?.surface || '').trim() || 'unknown',
    sort: normalizeDiscoverySort(request?.sort),
    query_text: normalizeCacheText(request?.query?.text),
    scope: {
      brand_names: uniqStrings(request?.scope?.brand_names, 8).map((value) => normalizeCacheText(value)),
      categories: normalizeDiscoveryCategories(request?.scope?.categories, 12).map((value) => normalizeCacheText(value)),
    },
    source_product_ref: {
      merchant_id: String(request?.source_product_ref?.merchant_id || '').trim(),
      product_id: String(request?.source_product_ref?.product_id || '').trim(),
    },
  });
}

function getDiscoveryCursorAbsoluteOffset(cursor, limit) {
  if (!cursor) return 0;
  const safeLimit = clampInt(limit, 20, 1, 100);
  const baseOffset = clampInt(cursor.offset, 0, 0, 500000);
  if (cursor.mode === 'exhaustive' && cursor.absolute_offset == null) {
    return Math.max(DISCOVERY_CURATED_HEAD_LIMIT, safeLimit) + baseOffset;
  }
  return clampInt(cursor.absolute_offset, baseOffset, 0, 500000);
}

function normalizeDiscoveryCursor(rawCursor, { signature, limit } = {}) {
  const raw = String(rawCursor || '').trim();
  if (!raw) return null;
  let decoded = null;
  try {
    decoded = decodeDiscoveryCursorPayload(raw);
  } catch (err) {
    throw new DiscoveryValidationError('cursor is invalid');
  }
  const version = String(decoded?.v || '').trim();
  const mode = String(decoded?.mode || '').trim();
  const offset = Number(decoded?.offset);
  const absoluteOffset = Number(decoded?.absolute_offset);
  const cursorSignature = String(decoded?.sig || '').trim();
  if (version !== DISCOVERY_CURSOR_VERSION) {
    throw new DiscoveryValidationError('cursor version is not supported');
  }
  if (!VALID_DISCOVERY_SERVING_MODES.has(mode)) {
    throw new DiscoveryValidationError('cursor mode is invalid');
  }
  if (!Number.isFinite(offset) || offset < 0) {
    throw new DiscoveryValidationError('cursor offset is invalid');
  }
  if (signature && cursorSignature !== signature) {
    throw new DiscoveryValidationError('cursor does not match the current discovery scope');
  }
  const safeLimit = clampInt(limit, 20, 1, 100);
  const resolvedAbsoluteOffset =
    Number.isFinite(absoluteOffset) && absoluteOffset >= 0
      ? Math.floor(absoluteOffset)
      : mode === 'exhaustive'
        ? Math.max(DISCOVERY_CURATED_HEAD_LIMIT, safeLimit) + Math.floor(offset)
        : Math.floor(offset);
  return {
    raw,
    mode,
    offset: Math.floor(offset),
    absolute_offset: resolvedAbsoluteOffset,
    signature: cursorSignature,
    derived_page: Math.max(1, Math.floor(resolvedAbsoluteOffset / safeLimit) + 1),
  };
}

function buildDiscoveryCursor(request, mode, offset, absoluteOffset) {
  return encodeDiscoveryCursorPayload({
    v: DISCOVERY_CURSOR_VERSION,
    mode,
    offset: Math.max(0, Math.floor(Number(offset || 0) || 0)),
    absolute_offset: Math.max(0, Math.floor(Number(absoluteOffset || 0) || 0)),
    sig: buildDiscoveryCursorContextSignature(request),
  });
}

function buildDiscoveryCursorInfo({ request, servingMode, nextOffset, nextAbsoluteOffset, hasNextPage }) {
  const nextCursor =
    hasNextPage && VALID_DISCOVERY_SERVING_MODES.has(String(servingMode || '').trim())
      ? buildDiscoveryCursor(request, servingMode, nextOffset, nextAbsoluteOffset)
      : null;
  return {
    next_cursor: nextCursor,
    has_next_page: Boolean(nextCursor),
    serving_mode: VALID_DISCOVERY_SERVING_MODES.has(String(servingMode || '').trim())
      ? servingMode
      : 'exhaustive',
  };
}

function getDiscoveryServingShadowTimeoutMs() {
  return clampInt(
    process.env.DISCOVERY_SERVING_SHADOW_TIMEOUT_MS,
    DEFAULT_DISCOVERY_SERVING_SHADOW_TIMEOUT_MS,
    100,
    5000,
  );
}

function canRunCatalogServingShadowRead(request) {
  if (shouldSkipDiscoveryServingIndex()) return false;
  const config = getCatalogServingIndexConfig();
  return Boolean(
      request?.surface === 'browse_products' &&
      request?.debug?.enabled &&
      isCatalogServingIndexEnabled() &&
      config.shadow_read_enabled &&
      !request?.cursor &&
      Number(request?.page || 1) === 1,
  );
}

function buildDiscoveryRuntimeServingDocIds(selectedEntries = []) {
  return uniqStrings(
    (Array.isArray(selectedEntries) ? selectedEntries : []).map((entry) =>
      buildCatalogServingDoc(entry?.candidate?.raw || entry?.candidate || {}).doc_id,
    ),
    64,
  );
}

async function maybeReadCatalogServingShadow(request, selectedEntries = []) {
  if (!canRunCatalogServingShadowRead(request)) return null;
  const market = resolveDiscoveryExternalSeedMarketConfig().market;

  try {
    const shadowResponse = await searchCatalogServingIndex({
      query_text: request?.query?.text,
      brand_names: request?.scope?.brand_names,
      categories: request?.scope?.categories,
      market,
      limit: request?.limit,
      sort: request?.sort,
      timeout_ms: getDiscoveryServingShadowTimeoutMs(),
    });

    const runtimeDocIds = buildDiscoveryRuntimeServingDocIds(selectedEntries);
    const shadowDocIds = uniqStrings(
      (Array.isArray(shadowResponse?.items) ? shadowResponse.items : []).map((item) => item?.doc_id),
      64,
    );
    const shadowDocIdSet = new Set(shadowDocIds);
    const overlapCount = runtimeDocIds.filter((docId) => shadowDocIdSet.has(docId)).length;
    return {
      mode: 'shadow',
      status: 'ok',
      source: shadowResponse?.source || 'opensearch_compatible',
      market,
      runtime_returned: selectedEntries.length,
      shadow_returned: shadowDocIds.length,
      overlap_count: overlapCount,
      overlap_ratio:
        runtimeDocIds.length > 0 ? Number((overlapCount / runtimeDocIds.length).toFixed(4)) : null,
      runtime_sample_doc_ids: runtimeDocIds.slice(0, 5),
      shadow_sample_doc_ids: shadowDocIds.slice(0, 5),
      cursor_info: shadowResponse?.cursor_info || null,
    };
  } catch (err) {
    const httpStatus = Number(err?.response?.status || 0) || null;
    return {
      mode: 'shadow',
      status: 'error',
      market,
      error_code:
        err?.code === 'ECONNABORTED'
          ? 'timeout'
          : httpStatus
            ? classifyDiscoveryHttpFailure(httpStatus)
            : 'request_failed',
      http_status: httpStatus,
      message: err?.message || String(err),
    };
  }
}

function normalizeDiscoveryRequest(input = {}) {
  const source = input && typeof input.discovery === 'object' ? { ...input.discovery, ...input } : input;
  const surface = String(source.surface || '').trim();
  if (!VALID_SURFACES.has(surface)) {
    throw new DiscoveryValidationError('surface must be home_hot_deals or browse_products');
  }
  const limit = clampInt(source.limit, 20, 1, 100);
  const context = source.context && typeof source.context === 'object' ? source.context : {};

  const recentViewsRaw = Array.isArray(context.recent_views) ? context.recent_views : [];
  const sortedRecentViews = recentViewsRaw
    .map((view, idx) => normalizeRecentView(view, idx))
    .filter(Boolean)
    .sort((a, b) => {
      const aTs = a.viewed_at_ms;
      const bTs = b.viewed_at_ms;
      if (aTs != null && bTs != null && aTs !== bTs) return bTs - aTs;
      if (aTs != null && bTs == null) return -1;
      if (aTs == null && bTs != null) return 1;
      return a.original_index - b.original_index;
    });

  const dedupedRecentViews = [];
  const seenKeys = new Set();
  for (const view of sortedRecentViews) {
    const key = buildProductKey(view.merchant_id, view.product_id);
    if (key) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    dedupedRecentViews.push(view);
    if (dedupedRecentViews.length >= MAX_RECENT_VIEWS) break;
  }

  const recentQueries = uniqStrings(context.recent_queries, MAX_RECENT_QUERIES);
  const authState = normalizeAuthState(context.auth_state);
  const locale = String(context.locale || 'en-US').trim() || 'en-US';
  const debug = normalizeDiscoveryDebug(source.debug);
  const responseDetail = normalizeDiscoveryResponseDetail(
    source.response_detail ?? source.responseDetail ?? source.detail_level ?? source.detailLevel,
  );
  const scope = normalizeDiscoveryScope(source.scope);
  const query = normalizeDiscoveryQuery(source.query ?? source.query_text ?? source.queryText);
  const sort = normalizeDiscoverySort(source.sort);
  const requestId =
    String(source.request_id || source.requestId || source.trace_id || source.traceId || '').trim() || null;
  const sourceProductRef =
    source.source_product_ref && typeof source.source_product_ref === 'object'
      ? {
          product_id: String(source.source_product_ref.product_id || source.source_product_ref.id || '').trim() || null,
          merchant_id: String(source.source_product_ref.merchant_id || '').trim() || null,
        }
      : {
          product_id: null,
          merchant_id: null,
        };
  const cursorSignature = buildDiscoveryCursorContextSignature({
    surface,
    sort,
    scope,
    query,
    source_product_ref: sourceProductRef,
  });
  const cursor = normalizeDiscoveryCursor(
    source.cursor ?? source.next_cursor ?? source.nextCursor,
    { signature: cursorSignature, limit },
  );
  const page = cursor?.derived_page || clampInt(source.page, 1, 1, 1000);

  return {
    surface,
    page,
    limit,
    sort,
    scope,
    query,
    request_id: requestId,
    context: {
      recent_views: dedupedRecentViews,
      recent_queries: recentQueries,
      auth_state: authState,
      locale,
    },
    source_product_ref: sourceProductRef,
    cursor,
    debug,
    response_detail: responseDetail,
    // The buyer's market, when the door named one (`buyer_market`, stamped by the invoke door from
    // the same reader the serving-currency guard uses). Null = silent = the deployment's own market.
    buyer_market: resolveDiscoveryBuyerMarket(source),
  };
}

/** ONE ISO-2 market the request names, else null. A list or a locale is not a market. */
function resolveDiscoveryBuyerMarket(source) {
  const raw = source && typeof source === 'object' ? (source.buyer_market ?? source.buyerMarket) : null;
  // A REQUEST market: any unreadable entry makes it unreadable (null), never the readable rest.
  const named = parseRequestMarketList(raw);
  return named && named.length === 1 ? named[0] : null;
}

function buildAnchorFeatures(view) {
  const brand = normalizeText(view.brand || '');
  const category = normalizeText(view.product_type || view.category || '');
  const parentCategory = normalizeText(view.category || '');
  const tokens = tokenize(
    [
      view.title,
      view.description,
      view.brand,
      view.category,
      view.product_type,
    ]
      .filter(Boolean)
      .join(' '),
  );
  return {
    key: buildProductKey(view.merchant_id, view.product_id),
    merchant_id: view.merchant_id,
    product_id: view.product_id,
    brand,
    category,
    parent_category: parentCategory,
    tokens,
  };
}

function mapScore(map, key) {
  if (!map.size || !key) return 0;
  const max = Math.max(...map.values());
  if (!(max > 0)) return 0;
  return (map.get(key) || 0) / max;
}

function inferPersonalizationSource(recentViews, recentQueries, authState) {
  const queryCount = Array.isArray(recentQueries) ? recentQueries.length : 0;
  if ((!Array.isArray(recentViews) || recentViews.length === 0) && queryCount <= 0) return 'none';
  const sources = new Set(
    recentViews
      .map((view) => String(view.history_source || '').trim().toLowerCase())
      .filter(Boolean),
  );
  if (sources.has('account') && (sources.has('session') || sources.has('local'))) {
    return 'merged';
  }
  if (sources.has('session') || sources.has('local')) return 'session_history';
  if (sources.has('account')) return 'account_history';
  if (queryCount > 0) return authState === 'authenticated' ? 'account_history' : 'session_history';
  return authState === 'authenticated' ? 'account_history' : 'session_history';
}

function buildDiscoveryQueryTerms(values, maxTerms = 4) {
  const terms = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const normalized = String(value || '').trim().replace(/\s+/g, ' ');
    const key = normalizeText(normalized);
    if (!normalized || !key || seen.has(key)) continue;
    seen.add(key);
    terms.push(normalized);
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

function pickFirstNonEmptyString(values = []) {
  for (const value of Array.isArray(values) ? values : []) {
    const normalized = String(value || '').trim();
    if (normalized) return normalized;
  }
  return '';
}

function isSpecificDiscoveryQueryText(value) {
  const tokens = tokenize(String(value || ''));
  if (!tokens.length) return false;
  return tokens.some((token) => !GENERIC_DISCOVERY_QUERY_TOKENS.has(String(token || '').trim().toLowerCase()));
}

function buildDiscoveryBucketLabel(bucket) {
  const normalized = normalizeBeautyBucket(bucket);
  if (!normalized) return null;
  if (normalized === 'skincare') return 'skincare';
  if (normalized === 'tools') return 'beauty tools';
  if (normalized === 'fragrance') return 'fragrance';
  return normalized.replace(/_/g, ' ');
}

function buildBeautyDiscoveryDescriptorTokens(request, profile, maxTokens = 4) {
  const topBrands = new Set(
    buildDiscoveryQueryTerms(
      [
        ...getTopMapKeys(profile?.brandAffinity, 2),
        ...(Array.isArray(profile?.anchors) ? profile.anchors.map((anchor) => anchor.brand) : []),
      ],
      6,
    ).flatMap((value) => tokenizeDiscoverySearchText(value)),
  );
  const orderedTokens = [];
  const seen = new Set();
  const pushTokens = (values = []) => {
    for (const value of Array.isArray(values) ? values : []) {
      for (const token of tokenizeDiscoverySearchText(value)) {
        if (
          !token ||
          DISCOVERY_DESCRIPTOR_STOP_TOKENS.has(token) ||
          topBrands.has(token) ||
          seen.has(token)
        ) {
          continue;
        }
        seen.add(token);
        orderedTokens.push(token);
        if (orderedTokens.length >= maxTokens) return;
      }
    }
  };

  const recentQueries = uniqStrings(request?.context?.recent_queries, 3);
  pushTokens(recentQueries.filter((queryText) => isSpecificDiscoveryQueryText(queryText)));
  pushTokens(
    (Array.isArray(profile?.anchors) ? profile.anchors : []).map((anchor) =>
      [anchor?.category, anchor?.parent_category].filter(Boolean).join(' '),
    ),
  );
  pushTokens(
    (Array.isArray(profile?.anchors) ? profile.anchors : []).map((anchor) =>
      Array.isArray(anchor?.tokens) ? anchor.tokens.join(' ') : '',
    ),
  );
  return orderedTokens.slice(0, maxTokens);
}

function getPreferredBeautyDiscoveryCategory(profile) {
  const candidates = [
    ...(Array.isArray(profile?.anchors)
      ? profile.anchors.flatMap((anchor) => [anchor.category, anchor.parent_category])
      : []),
    ...getTopMapKeys(profile?.categoryAffinity, 4),
  ]
    .map((value) => normalizeText(value || ''))
    .filter((value) => value && !isWeakCategoryLabel(value));

  const prioritized = candidates.find((value) => value !== 'skincare');
  return prioritized || candidates[0] || 'beauty';
}

function buildBeautyPersonalizedQueries(request, profile) {
  const preferredCategory = getPreferredBeautyDiscoveryCategory(profile);
  const topBrand = getTopMapKeys(profile?.brandAffinity, 1)[0] || '';
  const recentQueries = uniqStrings(request?.context?.recent_queries, 2);
  const specificRecentQuery = recentQueries.find((queryText) => isSpecificDiscoveryQueryText(queryText)) || '';
  const descriptorTokens = buildBeautyDiscoveryDescriptorTokens(request, profile, 4);
  const descriptorPhrase = buildDiscoveryQueryTerms(
    [...descriptorTokens.slice(0, 2), preferredCategory],
    3,
  ).join(' ');
  const brandPhrase = buildDiscoveryQueryTerms([topBrand, preferredCategory], 2).join(' ');
  const fallbackQueries = buildDiscoverySearchPhraseSet(
    DISCOVERY_BEAUTY_QUERY_FALLBACKS[preferredCategory] || DISCOVERY_BEAUTY_QUERY_FALLBACKS.beauty,
    3,
  );

  const primary = pickFirstNonEmptyString([
    specificRecentQuery,
    descriptorPhrase,
    brandPhrase,
    fallbackQueries[0],
  ]);
  const expansion = pickFirstNonEmptyString([
    fallbackQueries.find((queryText) => queryText !== primary),
    descriptorPhrase !== primary ? descriptorPhrase : '',
    brandPhrase !== primary ? brandPhrase : '',
  ]);
  const browse = pickFirstNonEmptyString([
    descriptorPhrase,
    brandPhrase,
    fallbackQueries.find((queryText) => queryText !== primary && queryText !== expansion),
    fallbackQueries[1],
    fallbackQueries[0],
  ]);

  return {
    primary,
    expansion,
    browse,
    providerQueries: buildDiscoverySearchPhraseSet(
      [primary, expansion, browse, brandPhrase, ...fallbackQueries],
      5,
    ),
    preferredCategory,
    descriptorTokens,
  };
}

function buildDiscoveryProfile(context = {}) {
  const recentViews = Array.isArray(context.recent_views) ? context.recent_views : [];
  const recentQueries = uniqStrings(context.recent_queries, MAX_RECENT_QUERIES);
  const brandAffinity = new Map();
  const categoryAffinity = new Map();
  const queryTokens = new Set();
  const domainScores = new Map();
  const beautyBucketScores = new Map();

  recentQueries.forEach((queryText) => {
    tokenize(queryText).forEach((token) => queryTokens.add(token));
    mergeDomainScores(domainScores, scoreDomainHints(queryText, 1.5));
    mergeBeautyBucketScores(beautyBucketScores, scoreBeautyBucketHints(queryText, 1.5));
  });

  recentViews.forEach((view, idx) => {
    const weight = Math.exp(-idx / 8);
    const brandKey = normalizeText(view.brand || '');
    const categoryKeys = uniqStrings(
      [view.product_type, view.category].map((value) => normalizeText(value)),
      2,
    );
    if (brandKey) brandAffinity.set(brandKey, (brandAffinity.get(brandKey) || 0) + weight);
    categoryKeys.forEach((key) => {
      if (!key) return;
      categoryAffinity.set(key, (categoryAffinity.get(key) || 0) + weight);
    });
    const signalText = [view.title, view.description, view.brand, view.category, view.product_type]
      .filter(Boolean)
      .join(' ');
    mergeDomainScores(domainScores, scoreDomainHints(signalText, weight));
    mergeBeautyBucketScores(beautyBucketScores, scoreBeautyBucketHints(signalText, weight));
  });

  const anchors = [];
  const usedBrands = new Set();
  const usedCategories = new Set();
  for (const view of recentViews) {
    const anchor = buildAnchorFeatures(view);
    if (!anchor.product_id && !anchor.tokens.length) continue;
    const brandConflict = anchor.brand && usedBrands.has(anchor.brand);
    const categoryConflict = anchor.category && usedCategories.has(anchor.category);
    if (anchors.length > 0 && brandConflict && categoryConflict) continue;
    anchors.push(anchor);
    if (anchor.brand) usedBrands.add(anchor.brand);
    if (anchor.category) usedCategories.add(anchor.category);
    if (anchors.length >= MAX_ANCHORS) break;
  }

  const historyItemsUsed = recentViews.length;
  const queryHistoryItemsUsed = recentQueries.length;
  const personalizationSource = inferPersonalizationSource(recentViews, recentQueries, context.auth_state);
  const hasViewInterestSignals =
    historyItemsUsed > 0 && (brandAffinity.size > 0 || categoryAffinity.size > 0 || anchors.length > 0);
  const hasQueryInterestSignals =
    queryHistoryItemsUsed > 0 && (queryTokens.size > 0 || domainScores.size > 0 || beautyBucketScores.size > 0);
  const hasInterestSignals = hasViewInterestSignals || hasQueryInterestSignals;
  const dominantDomain = inferDominantDomain(domainScores);
  const preferredBeautyBucket = inferPreferredBeautyBucket(beautyBucketScores);

  return {
    brandAffinity,
    categoryAffinity,
    beautyBucketScores,
    domainScores,
    dominantDomain: dominantDomain.domain || (preferredBeautyBucket.bucket ? 'beauty' : null),
    dominantDomainScore: dominantDomain.score,
    preferredBeautyBucket: preferredBeautyBucket.bucket,
    preferredBeautyBucketScore: preferredBeautyBucket.score,
    anchors,
    historyItemsUsed,
    queryHistoryItemsUsed,
    queryItemsUsed: queryHistoryItemsUsed,
    personalizationSource,
    queryTokens,
    hasInterestSignals,
  };
}

function buildRelationshipGraphDiscoveryAnchorFromView(view = {}) {
  if (!view || typeof view !== 'object') return null;
  const productId = String(view.product_id || view.productId || view.id || '').trim();
  const externalProductId = String(view.external_product_id || view.externalProductId || '').trim();
  const sourceProductId = String(view.source_product_id || view.sourceProductId || externalProductId).trim();
  const anchorProductId = productId || sourceProductId || externalProductId;
  if (!anchorProductId && !view.title && !view.brand && !view.category && !view.product_type) return null;
  return {
    product_id: anchorProductId || null,
    ...(externalProductId ? { external_product_id: externalProductId } : {}),
    ...(sourceProductId ? { source_product_id: sourceProductId } : {}),
    merchant_id: String(view.merchant_id || view.merchantId || '').trim() || null,
    title: String(view.title || view.name || '').trim(),
    name: String(view.title || view.name || '').trim(),
    brand: String(view.brand || view.vendor || '').trim(),
    category: String(view.category || '').trim(),
    product_type: String(view.product_type || view.productType || '').trim(),
  };
}

function buildRelationshipGraphDiscoveryAnchors(request = {}) {
  const out = [];
  const seen = new Set();
  const push = (anchor) => {
    if (!anchor || typeof anchor !== 'object') return;
    const key = [
      anchor.merchant_id || '',
      anchor.product_id || '',
      anchor.external_product_id || '',
      anchor.source_product_id || '',
      anchor.brand || '',
      anchor.title || anchor.name || '',
    ]
      .map((value) => String(value || '').trim().toLowerCase())
      .filter(Boolean)
      .join('|');
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(anchor);
  };

  for (const view of Array.isArray(request?.context?.recent_views) ? request.context.recent_views : []) {
    push(buildRelationshipGraphDiscoveryAnchorFromView(view));
    if (out.length >= DISCOVERY_RELATIONSHIP_GRAPH_MAX_ANCHORS) return out;
  }

  const sourceProductRef = request?.source_product_ref && typeof request.source_product_ref === 'object'
    ? request.source_product_ref
    : null;
  if (sourceProductRef?.product_id) {
    push({
      product_id: String(sourceProductRef.product_id || '').trim(),
      merchant_id: String(sourceProductRef.merchant_id || '').trim() || null,
    });
  }

  return out.slice(0, DISCOVERY_RELATIONSHIP_GRAPH_MAX_ANCHORS);
}

function buildRelationshipGraphDiscoveryStats(overrides = {}) {
  return {
    enabled: Boolean(overrides.enabled),
    attempted: Boolean(overrides.attempted),
    anchor_count: Number(overrides.anchor_count || 0),
    anchor_ref_count: Number(overrides.anchor_ref_count || 0),
    edge_count: Number(overrides.edge_count || 0),
    candidate_count: Number(overrides.candidate_count || 0),
    selected_count: Number(overrides.selected_count || 0),
    ...(overrides.error ? { error: String(overrides.error) } : {}),
  };
}

async function loadRelationshipGraphDiscoveryCandidates({
  request,
  limit,
  enabled,
  recallFn = fetchRelationshipGraphRecallForAnchors,
  logger: log = logger,
} = {}) {
  const surfaceEnabled = enabled == null
    ? isRelationshipGraphSurfaceEnabled('discovery_feed')
    : enabled === true;
  if (!surfaceEnabled) {
    return {
      products: [],
      recallSummary: [],
      stats: buildRelationshipGraphDiscoveryStats({ enabled: false }),
    };
  }

  const anchors = buildRelationshipGraphDiscoveryAnchors(request);
  if (!anchors.length) {
    return {
      products: [],
      recallSummary: [],
      stats: buildRelationshipGraphDiscoveryStats({ enabled: true, attempted: false }),
    };
  }

  const startedAt = Date.now();
  const recallLimit = Math.max(
    1,
    Math.min(
      DISCOVERY_RELATIONSHIP_GRAPH_LIMIT,
      Number(limit) || DISCOVERY_RELATIONSHIP_GRAPH_LIMIT,
    ),
  );
  let result;
  try {
    result = await recallFn({
      anchorProducts: anchors,
      surface: 'discovery_feed',
      market: DEFAULT_DISCOVERY_EXTERNAL_SEED_MARKET,
      limit: recallLimit,
      enabled: true,
      logger: log,
    });
  } catch (err) {
    log?.warn?.(
      {
        err: err?.message || String(err),
      },
      'discovery relationship graph recall failed',
    );
    return {
      products: [],
      recallSummary: [
        {
          provider: 'relationship_graph',
          label: 'relationship_graph_recent_view',
          query: anchors
            .map((anchor) => anchor.product_id || anchor.external_product_id || anchor.title || anchor.brand)
            .filter(Boolean)
            .join(' | '),
          offset: 0,
          limit: recallLimit,
          status: null,
          returned: 0,
          latency_ms: Date.now() - startedAt,
          cache_hit: false,
          failure_reason: err?.code || err?.message || 'fetch_failed',
        },
      ],
      stats: buildRelationshipGraphDiscoveryStats({
        enabled: true,
        attempted: true,
        anchor_count: anchors.length,
        error: err?.code || err?.message || 'fetch_failed',
      }),
    };
  }
  const products = (Array.isArray(result?.items) ? result.items : [])
    .map((item, index) => mapRelationshipGraphItemToDiscoveryProduct(item, { rank: index }))
    .filter(Boolean);
  const metadata = result?.metadata && typeof result.metadata === 'object' ? result.metadata : {};
  const stats = buildRelationshipGraphDiscoveryStats({
    enabled: true,
    attempted: true,
    anchor_count: anchors.length,
    anchor_ref_count: metadata.anchor_ref_count,
    edge_count: metadata.edge_count,
    candidate_count: products.length,
    error: metadata.error,
  });

  return {
    products,
    recallSummary: [
      {
        provider: 'relationship_graph',
        label: 'relationship_graph_recent_view',
        query: anchors
          .map((anchor) => anchor.product_id || anchor.external_product_id || anchor.title || anchor.brand)
          .filter(Boolean)
          .join(' | '),
        offset: 0,
        limit: recallLimit,
        status: metadata.error ? null : 200,
        returned: products.length,
        latency_ms: Date.now() - startedAt,
        cache_hit: false,
        ...(metadata.error ? { failure_reason: metadata.error } : {}),
      },
    ],
    stats,
  };
}

function shouldUseBeautyInterestMainline(request, profile) {
  return (
    profile?.hasInterestSignals === true &&
    profile?.dominantDomain === 'beauty' &&
    (!Array.isArray(request?.scope?.brand_names) || request.scope.brand_names.length === 0)
  );
}

function isCandidateSellable(product) {
  if (!product || typeof product !== 'object') return false;
  const status = String(product.status || 'active').trim().toLowerCase();
  if (status && status !== 'active') return false;
  if (product.in_stock === false) return false;
  const inventoryQuantity =
    product.inventory_quantity ??
    product.inventoryQuantity ??
    product.available_quantity ??
    product.availableQuantity;
  if (inventoryQuantity != null) {
    const quantity = Number(inventoryQuantity);
    if (Number.isFinite(quantity) && quantity <= 0) return false;
  }
  return true;
}

function normalizeCandidateProduct(product, browseRank = 0) {
  if (!product || typeof product !== 'object') return null;
  const merchantId = String(product.merchant_id || product.merchantId || '').trim();
  const productId = String(product.product_id || product.productId || product.id || '').trim();
  if (!merchantId || !productId) return null;
  if (!isCandidateSellable(product)) return null;
  const brand = getBrandName(product);
  const title = String(product.title || product.name || '').trim();
  const description = String(product.description || '').trim();
  const rawCategory = String(product.category || '').trim();
  const rawProductType = String(product.product_type || product.productType || '').trim();
  const inferredTaxonomy = inferCandidateTaxonomy({
    merchantId,
    title,
    description,
    rawCategory: getParentCategory(product) || rawCategory,
    rawProductType: getLeafCategory(product) || rawProductType,
  });
  const beautyBucket = normalizeBeautyBucket(
    classifyBeautyBucketFromText(
      [title, description, brand, rawCategory, rawProductType, inferredTaxonomy.category, inferredTaxonomy.parentCategory]
        .filter(Boolean)
        .join(' '),
    ),
  );
  const category = inferredTaxonomy.category || normalizeText(rawProductType || rawCategory || '');
  const parentCategory = inferredTaxonomy.parentCategory || normalizeText(rawCategory || '');
  const tokens = tokenize([title, description, brand, category, parentCategory].filter(Boolean).join(' '));
  const normalizedDomain =
    inferredTaxonomy.domain && inferredTaxonomy.domain !== 'unknown'
      ? inferredTaxonomy.domain
      : beautyBucket && beautyBucket !== 'other'
        ? 'beauty'
        : 'unknown';
  const priceAmount = parseCandidatePriceAmount(product.price);
  return {
    raw: {
      ...product,
      id: product.id || productId,
      product_id: product.product_id || productId,
      merchant_id: product.merchant_id || merchantId,
      ...(product.product_type || product.productType || !product.category
        ? {}
        : { product_type: product.category }),
    },
    key: buildProductKey(merchantId, productId),
    merchantId,
    productId,
    provider: String(product.__discovery_provider || '').trim() || 'unknown',
    brand,
    category,
    parentCategory,
    domain: normalizedDomain,
    beautyBucket: beautyBucket && beautyBucket !== 'other' ? beautyBucket : null,
    tokens,
    priceAmount,
    browseRank,
  };
}

function buildDiscoveryBrandScopedQuery(request) {
  const brandNames = Array.isArray(request?.scope?.brand_names) ? request.scope.brand_names : [];
  const primaryBrand = brandNames[0] || '';
  const queryText = String(request?.query?.text || '').trim();
  return buildDiscoveryQueryTerms([primaryBrand, queryText], 2).join(' ').trim();
}

function getExplicitDiscoveryQueryText(request) {
  return buildDiscoverySearchPhraseSet([request?.query?.text], 1)[0] || '';
}

function isExplicitQueryScopedBrowseRequest(request) {
  return (
    request?.surface === 'browse_products' &&
    Boolean(getExplicitDiscoveryQueryText(request)) &&
    !hasBrandScope(request) &&
    !hasDiscoveryCategoryScope(request)
  );
}

function resolveDiscoveryExternalSeedToolScopes(request, defaultTool = 'creator_agents') {
  const normalizedTool = String(defaultTool || '').trim();
  if (!normalizedTool || normalizedTool === '*') return ['*'];
  return uniqStrings(['*', normalizedTool], 2);
}

function buildDiscoveryInterestQuery(request, profile) {
  if (profile?.dominantDomain === 'beauty') {
    return buildBeautyPersonalizedQueries(request, profile).primary;
  }
  const recentQueries = uniqStrings(request?.context?.recent_queries, 2);
  const specificRecentQueries = recentQueries.filter((queryText) => isSpecificDiscoveryQueryText(queryText));
  const genericRecentQueries = recentQueries.filter((queryText) => !isSpecificDiscoveryQueryText(queryText));
  const topCategories = getTopMapKeys(profile?.categoryAffinity, 3).filter((key) => !isWeakCategoryLabel(key));
  const topBrands = getTopMapKeys(profile?.brandAffinity, 2);
  const anchorCategories = (Array.isArray(profile?.anchors) ? profile.anchors : [])
    .map((anchor) => anchor.category || anchor.parent_category)
    .filter((key) => !isWeakCategoryLabel(key))
    .slice(0, 2);
  const bucketLabel = buildDiscoveryBucketLabel(profile?.preferredBeautyBucket);
  const terms = buildDiscoveryQueryTerms(
    profile?.dominantDomain === 'beauty'
      ? [
          specificRecentQueries[0],
          bucketLabel,
          topCategories[0],
          anchorCategories[0],
          genericRecentQueries[0],
          topBrands[0],
        ]
      : [
          recentQueries[0],
          topCategories[0],
          anchorCategories[0],
          topBrands[0],
          bucketLabel,
        ],
    3,
  );

  if (terms.length < 2 && profile?.dominantDomain === 'beauty') {
    return buildDiscoveryQueryTerms([bucketLabel, topCategories[0], 'skincare'], 3).join(' ').trim();
  }
  return terms.join(' ').trim();
}

function buildDiscoveryExpansionQuery(request, profile) {
  if (profile?.dominantDomain === 'beauty') {
    return buildBeautyPersonalizedQueries(request, profile).expansion;
  }
  const topCategories = getTopMapKeys(profile?.categoryAffinity, 3).filter((key) => !isWeakCategoryLabel(key));
  const anchorCategories = (Array.isArray(profile?.anchors) ? profile.anchors : [])
    .map((anchor) => anchor.category || anchor.parent_category)
    .filter(Boolean);
  const recentQueries = uniqStrings(request?.context?.recent_queries, 2);
  const bucketLabel = buildDiscoveryBucketLabel(profile?.preferredBeautyBucket);
  const topBrands = getTopMapKeys(profile?.brandAffinity, 1);
  const terms = buildDiscoveryQueryTerms(
    profile?.dominantDomain === 'beauty'
      ? [
          bucketLabel,
          topCategories[0],
          anchorCategories[0],
          'beauty skincare',
          recentQueries[0],
        ]
      : [
          topCategories[0],
          anchorCategories[0],
          recentQueries[0],
          topBrands[0],
          bucketLabel,
        ],
    3,
  );

  return terms.join(' ').trim();
}

function buildDiscoverySeededBrowseQuery(request, profile) {
  if (profile?.dominantDomain === 'beauty') {
    return buildBeautyPersonalizedQueries(request, profile).browse;
  }
  const recentQueries = uniqStrings(request?.context?.recent_queries, 2);
  const topCategories = getTopMapKeys(profile?.categoryAffinity, 3).filter((key) => !isWeakCategoryLabel(key));
  const bucketLabel = buildDiscoveryBucketLabel(profile?.preferredBeautyBucket);
  const topBrands = getTopMapKeys(profile?.brandAffinity, 1);
  const terms = buildDiscoveryQueryTerms(
    profile?.dominantDomain === 'beauty'
      ? [
          bucketLabel,
          topCategories[0],
          'beauty skincare',
          recentQueries[0],
          topBrands[0],
        ]
      : [
          topCategories[0],
          recentQueries[0],
          topBrands[0],
          bucketLabel,
        ],
    3,
  );

  return terms.join(' ').trim();
}

function buildDiscoveryProviderQueries(request, profile) {
  const brandQuery = buildDiscoveryBrandScopedQuery(request);
  const explicitQuery = getExplicitDiscoveryQueryText(request);
  const withExplicitQuery = (queries = [], limit = 4) =>
    explicitQuery
      ? buildDiscoverySearchPhraseSet([explicitQuery, ...(Array.isArray(queries) ? queries : [queries])], limit)
      : buildDiscoverySearchPhraseSet(queries, limit);

  if (Array.isArray(request?.scope?.brand_names) && request.scope.brand_names.length > 0) {
    return withExplicitQuery([brandQuery], 3);
  }

  if (isExplicitQueryScopedBrowseRequest(request)) {
    return [explicitQuery];
  }

  if (!profile?.hasInterestSignals) {
    return explicitQuery ? withExplicitQuery(getDiscoveryColdStartQueries(), 4) : getDiscoveryColdStartQueries();
  }

  if (profile?.dominantDomain === 'beauty') {
    return withExplicitQuery(buildBeautyPersonalizedQueries(request, profile).providerQueries, 4);
  }

  if (request?.surface === 'browse_products') {
    return withExplicitQuery(
      [
        buildDiscoverySeededBrowseQuery(request, profile),
        buildDiscoveryExpansionQuery(request, profile),
        buildDiscoveryInterestQuery(request, profile),
      ],
      4,
    );
  }

  return withExplicitQuery(
    [
      buildDiscoveryInterestQuery(request, profile),
      buildDiscoveryExpansionQuery(request, profile),
      buildDiscoverySeededBrowseQuery(request, profile),
    ],
    4,
  );
}

function prioritizeDiscoveryRecallQueries(queries = []) {
  const normalized = buildDiscoverySearchPhraseSet(queries, 8);
  const specific = normalized.filter((queryText) => isSpecificDiscoveryQueryText(queryText));
  const broad = normalized.filter((queryText) => !isSpecificDiscoveryQueryText(queryText));
  return [...specific, ...broad];
}

function resolveDiscoveryCandidateLimit(request) {
  const fetchCap = getDiscoveryCandidateFetchCap(request);
  if (request?.surface === 'browse_products') {
    const pageNeed = request.page * request.limit + Math.max(request.limit, 24);
    const genericBrowsePrefetchFloor = resolveGenericBrowsePrefetchFloor(request);
    const explicitBrowseCursorPrefetch = resolveExplicitBrowseCursorPrefetchNeed(request);
    if (hasBrandScope(request)) {
      return clampInt(Math.max(pageNeed, 48), 72, 48, fetchCap);
    }
    return clampInt(
      Math.max(pageNeed, genericBrowsePrefetchFloor, explicitBrowseCursorPrefetch),
      72,
      24,
      fetchCap,
    );
  }
  const homeNeed = Math.max(request?.limit * 4, 48);
  return clampInt(homeNeed, 48, 24, fetchCap);
}

function resolveExplicitBrowseCursorPrefetchNeed(request, multiplier = 4) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return 0;
  if (!request?.cursor) return 0;
  const fetchCap = getDiscoveryCandidateFetchCap(request);
  const safeLimit = clampInt(request?.limit, 24, 1, 120);
  const safeMultiplier = clampInt(multiplier, 4, 1, 8);
  const absoluteOffset = getDiscoveryCursorAbsoluteOffset(request.cursor, safeLimit);
  return Math.min(fetchCap, absoluteOffset + safeLimit * safeMultiplier);
}

function resolveExplicitBrowseCursorQualifiedTarget(request, safeLimit) {
  const target = resolveExplicitBrowseCursorPrefetchNeed(request, 2);
  if (!target) return 0;
  return Math.min(Math.max(0, Number(safeLimit || 0) || 0), target);
}

function isBehaviorlessGenericBrowseRequest(request) {
  if (request?.surface !== 'browse_products') return false;
  if (hasBrandScope(request) || hasDiscoveryQueryText(request) || hasDiscoveryCategoryScope(request)) {
    return false;
  }
  const recentViews = Array.isArray(request?.context?.recent_views) ? request.context.recent_views : [];
  const recentQueries = Array.isArray(request?.context?.recent_queries) ? request.context.recent_queries : [];
  return recentViews.length <= 0 && recentQueries.length <= 0;
}

function resolveGenericBrowsePrefetchFloor(request) {
  if (!isBehaviorlessGenericBrowseRequest(request)) return 0;
  const fetchCap = getDiscoveryCandidateFetchCap(request);
  const defaultFloor = DISCOVERY_CURATED_HEAD_LIMIT;
  return clampInt(
    process.env.DISCOVERY_GENERIC_BROWSE_PREFETCH_FLOOR,
    defaultFloor,
    120,
    fetchCap,
  );
}

// A buyer-market offer scope (buyerMarketOfferScope) changes which prices and offers the canonical
// readers serve, so a scoped pool must never be handed to another buyer: the scope's market joins
// the key. Only when there IS a scope, so every unscoped key (flag off, US, silent) is unchanged.
function buyerOfferScopeCacheKeyPart(request) {
  const marketScope = resolveBuyerMarketOfferScope(request?.buyer_market);
  return marketScope ? { buyer_offer_scope: marketScope.market } : {};
}

function buildDiscoveryContextCacheKey(request, directReadOn = isDiscoveryFeedDirectReadEnabled()) {
  const explicitBuyerMarket = String(request?.buyer_market || '').trim().toUpperCase();
  const categories = uniqStrings(request?.scope?.categories, 4).map((value) => normalizeCacheText(value));
  return JSON.stringify({
    ...buyerOfferScopeCacheKeyPart(request),
    // Ordinary HTTP browse has no serving_market. Keep the historical key
    // unless the offer scope above or the direct reader actually prices it.
    ...(directReadOn && explicitBuyerMarket
      ? {
          buyer_market: explicitBuyerMarket,
          serving_currency: resolveServingCurrency(explicitBuyerMarket) || null,
        }
      : {}),
    ...(directReadOn ? { direct_read: true } : {}),
    surface: request?.surface || 'unknown',
    sort: request?.sort || 'popular',
    locale: String(request?.context?.locale || '').trim(),
    auth_state: String(request?.context?.auth_state || '').trim(),
    scope: {
      brand_names: uniqStrings(request?.scope?.brand_names, 4).map((value) => normalizeCacheText(value)),
      ...(categories.length > 0 ? { categories } : {}),
    },
    query: {
      text: normalizeCacheText(request?.query?.text),
    },
    recent_queries: uniqStrings(request?.context?.recent_queries, 6).map(normalizeCacheText),
    recent_views: (Array.isArray(request?.context?.recent_views) ? request.context.recent_views : [])
      .slice(0, 12)
      .map((view) => ({
        merchant_id: String(view?.merchant_id || '').trim(),
        product_id: String(view?.product_id || '').trim(),
        brand: normalizeCacheText(view?.brand),
        category: normalizeCacheText(view?.product_type || view?.category),
      })),
  });
}

function getBrowsePoolCache(request, requiredLimit, key = buildDiscoveryContextCacheKey(request)) {
  const entry = browsePoolCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > getDiscoveryPoolCacheTtlMs()) {
    browsePoolCache.delete(key);
    return null;
  }
  const minimumPagePool = Math.max((request?.page || 1) * (request?.limit || 0), request?.limit || 0);
  const minimumRequired = Math.min(requiredLimit, Math.max(minimumPagePool, request?.limit || 0));
  if (!Array.isArray(entry.products) || entry.products.length < minimumRequired) {
    return null;
  }
  return {
    key,
    products: entry.products.slice(0, requiredLimit),
    recallSummary: Array.isArray(entry.recallSummary) ? entry.recallSummary : [],
    storedAt: entry.storedAt,
  };
}

function setBrowsePoolCache(keyOrRequest, products, recallSummary) {
  const key = typeof keyOrRequest === 'string' ? keyOrRequest : buildDiscoveryContextCacheKey(keyOrRequest);
  browsePoolCache.set(key, {
    storedAt: Date.now(),
    products: Array.isArray(products) ? [...products] : [],
    recallSummary: Array.isArray(recallSummary) ? [...recallSummary] : [],
  });
  if (browsePoolCache.size > 50) {
    const oldestKey = Array.from(browsePoolCache.entries()).sort((a, b) => a[1].storedAt - b[1].storedAt)[0]?.[0];
    if (oldestKey) browsePoolCache.delete(oldestKey);
  }
}

function buildDiscoveryRecallPlan(request, profile, limit) {
  const safeLimit = clampInt(
    limit,
    resolveDiscoveryCandidateLimit(request),
    24,
    getDiscoveryCandidateFetchCap(request),
  );
  const hasBrandScope = Array.isArray(request?.scope?.brand_names) && request.scope.brand_names.length > 0;
  if (hasBrandScope) {
    const brandQuery = buildDiscoveryBrandScopedQuery(request);
    const firstLimit = Math.min(PRODUCTS_SEARCH_PAGE_SIZE, safeLimit);
    const remaining = Math.max(0, safeLimit - firstLimit);
    return [
      {
        label: 'brand_pool',
        query: brandQuery,
        offset: 0,
        limit: firstLimit,
        allow_early_exit: remaining <= 0,
      },
      ...(remaining > 0
        ? [
            {
              label: 'brand_pool',
              query: brandQuery,
              offset: firstLimit,
              limit: Math.min(PRODUCTS_SEARCH_PAGE_SIZE, remaining),
              allow_early_exit: true,
            },
          ]
        : []),
    ];
  }
  const providerQueries = buildDiscoveryProviderQueries(request, profile);
  if (request?.surface === 'browse_products' && !profile?.hasInterestSignals) {
    const coldStartQueries = prioritizeDiscoveryRecallQueries(providerQueries).slice(0, 2);
    const firstLimit = Math.min(BROWSE_PRIMARY_RECALL_LIMIT, safeLimit);
    const remaining = Math.max(0, safeLimit - firstLimit);
    return [
      {
        label: 'browse_pool',
        query: coldStartQueries[0] || getDiscoveryColdStartQuery(),
        offset: 0,
        limit: firstLimit,
        allow_early_exit: remaining <= 0,
      },
      ...(remaining > 0 && coldStartQueries[1]
        ? [
            {
              label: 'expansion_pool',
              query: coldStartQueries[1],
              offset: 0,
              limit: Math.min(BROWSE_FILL_RECALL_LIMIT, remaining),
              allow_early_exit: true,
            },
          ]
        : []),
    ].slice(0, clampInt(process.env.DISCOVERY_PRODUCTS_SEARCH_MAX_CALLS, MAX_PRODUCTS_SEARCH_CALLS, 1, 4));
  }

  if (request?.surface === 'browse_products') {
    const seededBrowseQuery = providerQueries[0] || buildDiscoverySeededBrowseQuery(request, profile);
    const expansionQuery = providerQueries[1] || buildDiscoveryExpansionQuery(request, profile);
    const firstLimit = Math.min(BROWSE_PRIMARY_RECALL_LIMIT, safeLimit);
    const remaining = Math.max(0, safeLimit - firstLimit);
    return [
      {
        label: 'browse_pool',
        query: seededBrowseQuery,
        offset: 0,
        limit: firstLimit,
        allow_early_exit: remaining <= 0,
      },
      ...(remaining > 0
        ? [
            {
              label: 'expansion_pool',
              query: expansionQuery,
              offset: 0,
              limit: Math.min(BROWSE_FILL_RECALL_LIMIT, remaining),
              allow_early_exit: true,
            },
          ]
        : []),
    ];
  }

  if (!profile?.hasInterestSignals) {
    const coldStartQueries = prioritizeDiscoveryRecallQueries(providerQueries).slice(0, 2);
    const firstLimit = Math.min(COLD_START_PRIMARY_RECALL_LIMIT, safeLimit);
    if (request?.surface === 'home_hot_deals') {
      return [
        {
          label: 'cold_start_curated',
          query: coldStartQueries[0] || getDiscoveryColdStartQuery(),
          offset: 0,
          limit: firstLimit,
          allow_early_exit: true,
        },
      ];
    }
    const remaining = Math.max(0, safeLimit - firstLimit);
    return [
      {
        label: 'cold_start_curated',
        query: coldStartQueries[0] || getDiscoveryColdStartQuery(),
        offset: 0,
        limit: firstLimit,
        allow_early_exit: remaining <= 0,
      },
      ...(remaining > 0 && coldStartQueries[1]
        ? [
            {
              label: 'cold_start_fill',
              query: coldStartQueries[1],
              offset: 0,
              limit: Math.min(COLD_START_FILL_RECALL_LIMIT, remaining),
              allow_early_exit: true,
            },
          ]
        : []),
    ].slice(0, clampInt(process.env.DISCOVERY_PRODUCTS_SEARCH_MAX_CALLS, MAX_PRODUCTS_SEARCH_CALLS, 1, 4));
  }

  const interestQuery = providerQueries[0] || buildDiscoveryInterestQuery(request, profile);
  const fillQuery = providerQueries[1] || buildDiscoveryExpansionQuery(request, profile);
  const interestLimit = Math.min(HOME_INTEREST_RECALL_LIMIT, safeLimit);
  const remaining = Math.max(0, safeLimit - interestLimit);
  return [
    {
      label: 'interest_pool',
      query: interestQuery,
      offset: 0,
      limit: interestLimit,
      allow_early_exit: remaining <= 0,
    },
    ...(remaining > 0
      ? [
          {
            label: 'expansion_pool',
            query: fillQuery,
            offset: 0,
            limit: Math.min(Math.max(HOME_MIN_BROWSE_FILL_LIMIT, remaining), HOME_BROWSE_FILL_LIMIT),
            allow_early_exit: true,
          },
        ]
      : []),
  ].slice(0, clampInt(process.env.DISCOVERY_PRODUCTS_SEARCH_MAX_CALLS, MAX_PRODUCTS_SEARCH_CALLS, 1, 4));
}

function getRecallEnoughThreshold(request, safeLimit) {
  if (request?.surface === 'browse_products') {
    return Math.min(safeLimit, request.page * request.limit + Math.max(request.limit, 12));
  }
  return Math.min(safeLimit, Math.max(request.limit * 2, 24));
}

function hasBrandScope(request) {
  return Array.isArray(request?.scope?.brand_names) && request.scope.brand_names.length > 0;
}

function isBrandScopeOnlyQuery(request) {
  if (request?.surface !== 'browse_products' || !hasBrandScope(request)) return false;
  const queryText = String(request?.query?.text || '').trim();
  if (!queryText || hasDiscoveryCategoryScope(request)) return false;
  if (hasExplicitCategoryHint(queryText, null)) return false;
  const normalizedQuery = normalizeBrandText(queryText);
  if (!normalizedQuery) return false;
  const brandAliases = buildBrandScopeAliases(request?.scope?.brand_names || []);
  return brandAliases.some((alias) => matchesNormalizedBrandAlias(alias, normalizedQuery));
}

function shouldSkipBrandScopedProviderExpansion(products = [], { request, profile, enoughThreshold, qualityThreshold } = {}) {
  if (request?.surface !== 'browse_products' || !hasBrandScope(request)) return false;
  return hasSufficientProviderCandidates(products, { request, profile, enoughThreshold, qualityThreshold });
}

function shouldUseBrandDirectPoolInsteadOfGenericBrandExpansion(request) {
  return request?.surface === 'browse_products' && hasBrandScope(request);
}

// products_search is an HTTP hop to the backend. On a brand-only page the brand direct pool (canonical index
// plus attached seeds) is the source of truth for the brand, and when it completes cleanly with nothing
// the brand simply has no products. products_search was still called then, and across 2026-09-15..17 the
// 499 brand-scoped builds that reached it served 0 products in 498 cases while waiting ~1.65s on it. It is
// now skipped in exactly that case: a brand-only page whose primary brand pool finished without an error or
// a swallowed fetcher failure and returned nothing. Brand + query text, brand + category, and a failed
// brand pool still call it. DISCOVERY_PRODUCTS_SEARCH_BRAND_SCOPED_ENABLED=true always calls it.
function isBrandScopedProductsSearchEnabled() {
  return String(process.env.DISCOVERY_PRODUCTS_SEARCH_BRAND_SCOPED_ENABLED || '').trim().toLowerCase() === 'true';
}

function isCleanEmptyBrandDirectResult(result) {
  if (!result || !Array.isArray(result.products) || result.products.length > 0) return false;
  const steps = Array.isArray(result.recallSummary) ? result.recallSummary : [];
  const poolSteps = steps.filter((step) => step && step.label === 'brand_direct_pool');
  if (poolSteps.length === 0) return false;
  return !steps.some((step) => step && (step.error || step.degraded === true));
}

function shouldUseBrandDirectPoolAsPrimary(request) {
  return (
    request?.surface === 'browse_products' &&
    hasBrandScope(request) &&
    (!hasDiscoveryQueryText(request) || isBrandScopeOnlyQuery(request)) &&
    !hasDiscoveryCategoryScope(request) &&
    (isBrandScopeOnlyQuery(request) || Boolean(String(request?.source_product_ref?.product_id || '').trim()))
  );
}

function shouldSkipBrandDirectPool(scopedCandidates = [], { request, limit } = {}) {
  if (request?.surface !== 'browse_products' || !hasBrandScope(request)) return false;
  const safeLimit = clampInt(
    limit,
    resolveDiscoveryCandidateLimit(request),
    24,
    getDiscoveryCandidateFetchCap(request),
  );
  const enoughThreshold = getRecallEnoughThreshold(request, safeLimit);
  return Array.isArray(scopedCandidates) && scopedCandidates.length >= enoughThreshold;
}

function hasDiscoveryQueryText(request) {
  return Boolean(String(request?.query?.text || '').trim());
}

function hasDiscoveryCategoryScope(request) {
  return normalizeDiscoveryCategories(request?.scope?.categories, 12).length > 0;
}

function isGenericNoSignalDiscoveryRequest(request, profile) {
  if (profile?.hasInterestSignals) return false;
  if (hasBrandScope(request) || hasDiscoveryQueryText(request) || hasDiscoveryCategoryScope(request)) {
    return false;
  }
  if (request?.surface === 'browse_products') {
    return isGenericAnonymousBrowseColdStart(profile, {
      sort: request?.sort,
      brandScoped: false,
      queryText: request?.query?.text,
      categoryScope: request?.scope?.categories,
    });
  }
  return request?.surface === 'home_hot_deals';
}

function getNoSignalPrimaryProviderThreshold(request) {
  const requestedLimit = clampInt(request?.limit, 12, 1, 48);
  if (request?.surface === 'browse_products') {
    const page = Math.max(1, Number(request?.page || 1));
    return Math.max(Math.min(page * requestedLimit, 24), 8);
  }
  return Math.max(Math.min(requestedLimit, 6), 4);
}

function hasNoSignalRequestedPageCoverage(highQualityCount, request) {
  if (request?.surface !== 'browse_products') return false;
  const page = Math.max(1, Number(request?.page || 1));
  if (page <= 1) return false;
  const requestedLimit = clampInt(request?.limit, 12, 1, 48);
  const pageOffset = (page - 1) * requestedLimit;
  return Number(highQualityCount || 0) > pageOffset;
}

function shouldSkipNoSignalProviderExpansion(products = [], { request, profile } = {}) {
  if (!isGenericNoSignalDiscoveryRequest(request, profile)) return false;
  const highQualityCount = countHighQualityProviderCandidates(products, { request, profile });
  if (hasNoSignalRequestedPageCoverage(highQualityCount, request)) return true;
  const threshold = getNoSignalPrimaryProviderThreshold(request);
  return highQualityCount >= threshold;
}

function getNoSignalMinimumFastpathCoverageThreshold(request) {
  const requestedLimit = clampInt(request?.limit, 12, 1, 48);
  if (request?.surface === 'home_hot_deals') {
    return Math.min(requestedLimit, 3);
  }
  if (request?.surface === 'browse_products') {
    const page = Math.max(1, Number(request?.page || 1));
    return Math.min(getDiscoveryCandidateFetchCap(request), page * requestedLimit);
  }
  return requestedLimit;
}

function countNoSignalMinimumFastpathCandidates(products = [], { request, profile } = {}) {
  if (!isGenericNoSignalDiscoveryRequest(request, profile)) return 0;
  let count = 0;
  for (let idx = 0; idx < (Array.isArray(products) ? products : []).length; idx += 1) {
    const candidate = normalizeCandidateProduct(products[idx], idx);
    if (!candidate) continue;
    const domain = String(candidate.domain || 'unknown').trim();
    if (COLD_START_DEFERRED_DOMAINS.has(domain)) continue;
    if (candidate.beautyBucket === 'tools') continue;
    if (request?.surface === 'home_hot_deals' && candidate.domain !== 'beauty' && !candidate.beautyBucket) {
      continue;
    }
    count += 1;
  }
  return count;
}

function resolveNoSignalProductsSearchSkipReason(products = [], { request, profile } = {}) {
  if (shouldSkipNoSignalProviderExpansion(products, { request, profile })) {
    return 'anonymous_cold_start_fastpath_sufficient';
  }
  if (!isGenericNoSignalDiscoveryRequest(request, profile)) return null;
  const minimumCoverage = countNoSignalMinimumFastpathCandidates(products, { request, profile });
  const minimumThreshold = getNoSignalMinimumFastpathCoverageThreshold(request);
  return minimumCoverage >= minimumThreshold
    ? 'anonymous_cold_start_fastpath_minimum_coverage'
    : null;
}

function isQueryOnlyPersonalizedDiscoveryRequest(request, profile) {
  if (!profile?.hasInterestSignals) return false;
  if (Number(profile?.historyItemsUsed || 0) > 0) return false;
  if (Number(profile?.queryHistoryItemsUsed || 0) <= 0) return false;
  if (hasBrandScope(request) || hasDiscoveryQueryText(request) || hasDiscoveryCategoryScope(request)) {
    return false;
  }
  return request?.surface === 'browse_products' || request?.surface === 'home_hot_deals';
}

function isGenericPersonalizedDiscoveryRequest(request, profile) {
  if (!profile?.hasInterestSignals) return false;
  if (hasBrandScope(request) || hasDiscoveryQueryText(request) || hasDiscoveryCategoryScope(request)) {
    return false;
  }
  return request?.surface === 'browse_products' || request?.surface === 'home_hot_deals';
}

function getPersonalizedPrimaryProviderThreshold(request) {
  const requestedLimit = clampInt(request?.limit, 12, 1, 48);
  if (request?.surface === 'browse_products') {
    const page = Math.max(1, Number(request?.page || 1));
    return page * requestedLimit;
  }
  return requestedLimit;
}

function shouldSkipPersonalizedProviderExpansion(products = [], { request, profile } = {}) {
  if (!isGenericPersonalizedDiscoveryRequest(request, profile)) return false;
  const highQualityCount = countHighQualityProviderCandidates(products, { request, profile });
  if (
    profile?.dominantDomain === 'beauty' &&
    request?.surface === 'home_hot_deals' &&
    highQualityCount >= Math.max(4, Math.min(Number(request?.limit || 0) || 0, 6))
  ) {
    return true;
  }
  if (isQueryOnlyPersonalizedDiscoveryRequest(request, profile)) {
    return highQualityCount >= getPersonalizedPrimaryProviderThreshold(request);
  }
  return request?.surface === 'browse_products'
    ? highQualityCount >= Math.max(Number(request?.limit || 0) || 0, 6)
    : false;
}

function buildDiscoveryTransportErrorDetail({ err, response, timeoutMs, elapsedMs } = {}) {
  const resp = response || err?.response || null;
  return {
    code: err?.code || null,
    name: err?.name || null,
    message: err?.message || null,
    cause: err?.cause ? String(err.cause).slice(0, 200) : null,
    response_status: resp?.status ?? null,
    response_has_data: Boolean(resp?.data),
    timeout_ms: timeoutMs,
    elapsed_ms: elapsedMs,
  };
}

function firstRecallErrorDetail(recallSummary = []) {
  const summary = (Array.isArray(recallSummary) ? recallSummary : []).find(
    (row) => row && typeof row === 'object' && row.error_detail,
  );
  return summary?.error_detail || null;
}

async function fetchDiscoveryRecallStep({
  baseUrl,
  request,
  step,
  requestHeaders,
  provider = 'products_search',
  timeoutMs = getDiscoveryProductsSearchTimeoutMs(),
} = {}) {
  const stepStartedAt = Date.now();
  let capturedReqStartMs = stepStartedAt;
  try {
    const reqStartMs = Date.now();
    capturedReqStartMs = reqStartMs;
    const resp = await axios.get(`${baseUrl}/agent/v1/products/search`, {
      params: {
        ...(step?.query ? { query: step.query } : {}),
        // The buyer's SERVING market, for the buyer-market fallback only. NOT `market`: on the backend
        // `market` is the storage PARTITION, and every SGD seed is filed under the US partition (the
        // SG partition holds zero rows), so `market=SG` bound an empty partition and the fallback got
        // nothing, live, 2026-10-09. `serving_market` is the buyer's market: the backend reads its
        // served partitions and keeps only rows priced in that market's currency (pivota-backend GET
        // /agent/v1/products/search, `serving_market`). An older backend ignores it: rows stay empty.
        ...(step?.market ? { serving_market: step.market } : {}),
        in_stock_only: false,
        limit: step?.limit,
        offset: step?.offset,
      },
      headers: requestHeaders,
      timeout: timeoutMs,
      validateStatus: () => true,
    });

    const products = Array.isArray(resp.data?.products)
      ? resp.data.products
      : Array.isArray(resp.data?.results)
        ? resp.data.results
        : [];
    const stepLatencyMs = Date.now() - stepStartedAt;
    const responseErrorDetail =
      resp.status >= 200 && resp.status < 300
        ? null
        : buildDiscoveryTransportErrorDetail({
            response: resp,
            timeoutMs,
            elapsedMs: Date.now() - reqStartMs,
          });
    const summary = {
      provider,
      ...(request?.request_id ? { request_id: request.request_id } : {}),
      label: step?.label || 'unknown',
      query: step?.query || null,
      offset: Number(step?.offset || 0),
      limit: Number(step?.limit || 0),
      status: Number(resp.status || 0) || null,
      returned: products.length,
      latency_ms: stepLatencyMs,
      cache_hit: false,
      ...(resp.status >= 200 && resp.status < 300 ? {} : { failure_reason: classifyDiscoveryHttpFailure(resp.status) }),
      ...(responseErrorDetail ? { error_detail: responseErrorDetail } : {}),
    };

    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: step?.label,
      status: resp.status >= 200 && resp.status < 300 ? 'success' : `http_${resp.status}`,
      latencyMs: stepLatencyMs,
      cacheHit: false,
    });

    return {
      success: resp.status >= 200 && resp.status < 300,
      products,
      summary,
    };
  } catch (err) {
    const stepLatencyMs = Date.now() - stepStartedAt;
    const errFields = buildDiscoveryTransportErrorDetail({
      err,
      timeoutMs,
      elapsedMs: Date.now() - capturedReqStartMs,
    });
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: step?.label,
      status: 'error',
      latencyMs: stepLatencyMs,
      cacheHit: false,
    });
    return {
      success: false,
      products: [],
      summary: {
        provider,
        ...(request?.request_id ? { request_id: request.request_id } : {}),
        label: step?.label || 'unknown',
        query: step?.query || null,
        offset: Number(step?.offset || 0),
        limit: Number(step?.limit || 0),
        status: null,
        returned: 0,
        latency_ms: stepLatencyMs,
        cache_hit: false,
        failure_reason:
          err?.code === 'ECONNABORTED' || /timeout/i.test(String(err?.message || ''))
            ? 'timeout'
            : `request_error:${err?.code || 'unknown'}`,
        error_detail: errFields,
        error: err?.message || String(err),
      },
    };
  }
}

// products_search is an HTTP hop to the backend, and nothing bounds how long the backend holds a request
// after the gateway gives up on it. In prod on 2026-09-16 every call timed out at the ~1.65s step budget
// (the backend went on to answer 504 after 300s) and none returned a product, so every visitor that
// reached this provider waited out the budget for nothing. After enough consecutive failures, stop
// calling it for a cooldown and serve the request without it; once the cooldown ends, one background
// probe per process decides whether to close the circuit, so no visitor waits on the probe either.
// DISCOVERY_PRODUCTS_SEARCH_BREAKER_FAILURES=0 turns the breaker off.
function getProductsSearchBreakerFailureThreshold() {
  return clampInt(process.env.DISCOVERY_PRODUCTS_SEARCH_BREAKER_FAILURES, 3, 0, 100);
}

function getProductsSearchBreakerCooldownMs() {
  return clampInt(process.env.DISCOVERY_PRODUCTS_SEARCH_BREAKER_COOLDOWN_MS, 60 * 1000, 1000, 60 * 60 * 1000);
}

function getProductsSearchBreakerMaxCooldownMs() {
  return clampInt(
    process.env.DISCOVERY_PRODUCTS_SEARCH_BREAKER_MAX_COOLDOWN_MS,
    30 * 60 * 1000,
    1000,
    6 * 60 * 60 * 1000,
  );
}

// One breaker per LANE. The main products_search lane has this one; the discovery buyer-market
// fallback has one per market (buyerMarketBreakerFor): its hops run to the lane's full timeout and
// up to four of them time out per round, so feeding them here would open THIS breaker -- and switch
// off the US lane's products_search for 60 s and more -- because of non-US traffic.
function createProductsSearchBreakerState(lane = 'products_search') {
  return { lane, consecutiveFailures: 0, openUntil: 0, cooldownMs: 0, probe: null };
}
const productsSearchBreaker = createProductsSearchBreakerState();

function resetProductsSearchBreaker(breaker = productsSearchBreaker) {
  breaker.consecutiveFailures = 0;
  breaker.openUntil = 0;
  breaker.cooldownMs = 0;
  breaker.probe = null;
}

function isProductsSearchBreakerOpen(breaker = productsSearchBreaker) {
  return getProductsSearchBreakerFailureThreshold() > 0 && breaker.cooldownMs > 0;
}

// Only answers that say the upstream is down or unusable count against it: a timeout, a transport error,
// a 5xx, or a 401/403 (misconfigured key). A 400/404/422 is about the query, so it neither counts nor
// clears the count, except on the probe, where any answer inside the budget proves the upstream is back.
const PRODUCTS_SEARCH_BREAKER_FAILURE_REASONS = new Set(['timeout', 'http_5xx', 'http_401', 'http_403']);

function classifyProductsSearchOutcome(result) {
  if (result?.success === true) return 'success';
  const reason = String(result?.summary?.failure_reason || '');
  if (PRODUCTS_SEARCH_BREAKER_FAILURE_REASONS.has(reason) || reason.startsWith('request_error:')) {
    return 'failure';
  }
  return 'neutral';
}

function recordProductsSearchOutcome(outcome, { probe = false, failureReason = null, breaker = productsSearchBreaker } = {}) {
  const wasOpen = breaker.cooldownMs > 0;
  if (outcome === 'success' || (probe && outcome === 'neutral')) {
    resetProductsSearchBreaker(breaker);
    if (wasOpen) logger.info({ probe, lane: breaker.lane }, 'discovery products_search circuit closed');
    return;
  }
  if (outcome !== 'failure') return;
  const threshold = getProductsSearchBreakerFailureThreshold();
  if (threshold <= 0) return;
  // A call that was already in flight when the circuit opened must not stretch the cooldown; only the
  // probe's verdict does.
  if (wasOpen && !probe) return;
  breaker.consecutiveFailures += 1;
  if (wasOpen) {
    breaker.cooldownMs = Math.min(
      breaker.cooldownMs * 2,
      Math.max(getProductsSearchBreakerMaxCooldownMs(), getProductsSearchBreakerCooldownMs()),
    );
  } else if (breaker.consecutiveFailures >= threshold) {
    breaker.cooldownMs = getProductsSearchBreakerCooldownMs();
  } else {
    return;
  }
  breaker.openUntil = Date.now() + breaker.cooldownMs;
  logger.warn(
    {
      probe,
      lane: breaker.lane,
      failure_reason: failureReason,
      consecutive_failures: breaker.consecutiveFailures,
      cooldown_ms: breaker.cooldownMs,
    },
    'discovery products_search circuit open',
  );
}

function recordProductsSearchResult(result, { probe = false, breaker = productsSearchBreaker } = {}) {
  recordProductsSearchOutcome(classifyProductsSearchOutcome(result), {
    probe,
    breaker,
    failureReason: result?.summary?.failure_reason || null,
  });
}

function maybeStartProductsSearchProbe({ baseUrl, request, step, requestHeaders, breaker = productsSearchBreaker }) {
  if (breaker.probe || Date.now() < breaker.openUntil) return;
  // The probe gets the same step timeout a visitor would: an upstream that only answers after a visitor
  // has given up is still down.
  const timeoutMs = computeDiscoveryStepTimeoutMs(getDiscoveryRecallBudgetMs(), getDiscoveryProductsSearchTimeoutMs());
  const probe = fetchDiscoveryRecallStep({ baseUrl, request, step, requestHeaders, timeoutMs })
    .catch((err) => ({ success: false, summary: { failure_reason: `request_error:${err?.code || 'unknown'}` } }))
    .then((result) => {
      // A real success may have closed the circuit, and a new probe replaced this one, while it was out.
      if (breaker.probe !== probe) return;
      breaker.probe = null;
      recordProductsSearchResult(result, { probe: true, breaker });
    });
  breaker.probe = probe;
}

async function loadProductsSearchCandidates({
  request,
  profile,
  limit = MAX_CANDIDATE_FETCH,
  directReadFn = readDiscoveryFeedDirectCandidates,
} = {}) {
  const safeLimit = clampInt(
    limit,
    resolveDiscoveryCandidateLimit(request),
    24,
    getDiscoveryCandidateFetchCap(request),
  );
  const provider = 'products_search';
  // The reader and its cache partition must agree even if the rollout
  // changes while awaiting SQL or HTTP.
  const directReadOn = isDiscoveryFeedDirectReadEnabled();
  const browseKey = request?.surface === 'browse_products' ? buildDiscoveryContextCacheKey(request, directReadOn) : null;
  if (browseKey) {
    const cacheEntry = getBrowsePoolCache(request, safeLimit, browseKey);
    if (cacheEntry) {
      const cacheAgeMs = Date.now() - cacheEntry.storedAt;
      recordDiscoveryRecallStep({
        surface: request.surface,
        step: 'browse_pool_cache',
        status: 'cache_hit',
        latencyMs: 0,
        cacheHit: true,
      });
      return {
        products: cacheEntry.products,
        recallSummary: [
          {
            provider,
            label: 'browse_pool_cache',
            query: null,
            offset: 0,
            limit: safeLimit,
            status: 200,
            returned: cacheEntry.products.length,
            latency_ms: 0,
            cache_hit: true,
            cache_age_ms: cacheAgeMs,
          },
          ...cacheEntry.recallSummary.map((step) => ({ ...step, cache_hit: true })),
        ],
      };
    }
  }

  if (directReadOn) {
    const recallPlan = buildDiscoveryRecallPlan(request, profile, safeLimit);
    const market =
      resolveDiscoveryBuyerMarket(request) || resolveDiscoveryExternalSeedMarketConfig().market;
    const servingCurrency = resolveServingCurrency(market);
    const queries = recallPlan.map((step) => step?.query).filter(Boolean);
    const directResult = await directReadFn({
      request,
      queries,
      market,
      servingCurrency,
      limit: safeLimit,
    });
    const mergedProducts = [];
    const seenKeys = new Set();
    const brandScoped = Array.isArray(request?.scope?.brand_names) && request.scope.brand_names.length > 0;
    for (const product of Array.isArray(directResult?.products) ? directResult.products : []) {
      const key = buildDiscoveryDedupKey(product, { brandScoped });
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      mergedProducts.push(product);
      if (mergedProducts.length >= safeLimit) break;
    }
    const recallSummary = Array.isArray(directResult?.recallSummary)
      ? directResult.recallSummary.map((step) => ({ provider, ...step }))
      : [];
    if (browseKey && mergedProducts.length > 0 && directResult?.complete !== false) {
      setBrowsePoolCache(browseKey, mergedProducts, recallSummary);
    }
    return {
      products: mergedProducts,
      recallSummary,
    };
  }

  const baseUrlConfig = resolveDiscoveryProductsSearchBaseUrlConfig();
  const apiKeyConfig = resolveDiscoveryProductsSearchApiKeyConfig();
  const baseUrl = baseUrlConfig.value;
  if (!baseUrl) {
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'products_search_pool',
          query: null,
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: 0,
          failureReason: 'missing_base_url',
          configSource: baseUrlConfig.source,
          legacyConfigFallback: baseUrlConfig.usesLegacyFallback,
          error:
            'DISCOVERY_PRODUCTS_SEARCH_BASE_URL is not configured for discovery feed',
        }),
      ],
    };
  }
  if (!apiKeyConfig.value) {
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'products_search_pool',
          query: null,
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: 0,
          failureReason: 'missing_api_key',
          configSource: apiKeyConfig.source,
          legacyConfigFallback: apiKeyConfig.usesLegacyFallback,
          error: 'DISCOVERY_PRODUCTS_SEARCH_API_KEY is not configured for discovery feed',
        }),
      ],
    };
  }

  const requestHeaders = {};
  const apiKey = apiKeyConfig.value;
  requestHeaders['X-Agent-API-Key'] = apiKey;
  requestHeaders['X-API-Key'] = apiKey;
  requestHeaders.Authorization = `Bearer ${apiKey}`;

  const recallPlan = buildDiscoveryRecallPlan(request, profile, safeLimit);
  if (isProductsSearchBreakerOpen()) {
    if (recallPlan[0]) {
      maybeStartProductsSearchProbe({ baseUrl, request, step: recallPlan[0], requestHeaders });
    }
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'products_search_pool',
      status: 'circuit_open',
      latencyMs: 0,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'products_search_pool',
          query: recallPlan[0]?.query || null,
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: 0,
          skipped: true,
          skipReason: 'circuit_open',
        }),
      ],
    };
  }
  const mergedProducts = [];
  const seenKeys = new Set();
  const brandScoped = Array.isArray(request?.scope?.brand_names) && request.scope.brand_names.length > 0;
  const recallSummary = [];
  let successCount = 0;
  const recallStartedAt = Date.now();
  const recallBudgetMs = getDiscoveryRecallBudgetMs();
  const enoughThreshold = getRecallEnoughThreshold(request, safeLimit);
  let truncatedByBudget = false;

  const mergeProducts = (products) => {
    for (const product of Array.isArray(products) ? products : []) {
      const key = buildDiscoveryDedupKey(product, { brandScoped });
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      mergedProducts.push(product);
      if (mergedProducts.length >= safeLimit) break;
    }
  };

  if (
    request?.surface === 'home_hot_deals' &&
    recallPlan.length > 1 &&
    !isQueryOnlyPersonalizedDiscoveryRequest(request, profile)
  ) {
    const parallelTimeoutMs = computeDiscoveryStepTimeoutMs(recallBudgetMs, getDiscoveryProductsSearchTimeoutMs());
    if (!(parallelTimeoutMs > 0)) {
      return {
        products: [],
        recallSummary: [
          buildDiscoveryProviderStepSummary({
            provider,
            label: 'products_search_pool',
            query: provider,
            limit: safeLimit,
            returned: 0,
            status: null,
            latencyMs: 0,
            failureReason: 'budget_truncated',
            error: 'discovery recall budget exhausted before products_search execution',
          }),
        ],
      };
    }
    const plannedRequests = new Map();
    const stepResults = await Promise.all(recallPlan.map((step) => {
      const key = JSON.stringify({ baseUrl, headers: requestHeaders, requestId: request?.request_id || null,
        surface: request?.surface, context: request?.context, scope: request?.scope, query: step.query || null, offset: step.offset, limit: step.limit,
        in_stock_only: false, timeoutMs: parallelTimeoutMs });
      if (plannedRequests.has(key)) {
        return plannedRequests.get(key).then(() => ({ success: false, products: [], summary: {
          provider, label: step.label, query: step.query || null, offset: step.offset, limit: step.limit,
          status: null, returned: 0, latency_ms: 0, cache_hit: false, skipped: true,
          skip_reason: 'identical_primary_request_coalesced',
        } }));
      }
      const promise = fetchDiscoveryRecallStep({ baseUrl, request, step, requestHeaders, timeoutMs: parallelTimeoutMs });
      plannedRequests.set(key, promise);
      return promise;
    }));

    for (const result of stepResults) {
      recallSummary.push(result.summary);
      if (!result.summary.skipped) recordProductsSearchResult(result);
      if (!result.success) continue;
      successCount += 1;
      mergeProducts(result.products);
    }

    if (successCount <= 0) {
      const errorDetail = firstRecallErrorDetail(recallSummary);
      logger.warn(
        {
          base_url: baseUrl,
          surface: request?.surface || 'unknown',
          recall_summary: recallSummary,
          ...(errorDetail ? { error_detail: errorDetail } : {}),
        },
        'discovery feed products/search recall failed',
      );
    }

    return {
      products: mergedProducts,
      recallSummary,
    };
  }

  for (const step of recallPlan) {
    const remainingBudgetMs = recallBudgetMs - (Date.now() - recallStartedAt);
    if (remainingBudgetMs <= 0) {
      truncatedByBudget = true;
      break;
    }
    const stepTimeoutMs = computeDiscoveryStepTimeoutMs(
      remainingBudgetMs,
      getDiscoveryProductsSearchTimeoutMs(),
    );
    if (!(stepTimeoutMs > 0)) {
      truncatedByBudget = true;
      break;
    }
    const result = await fetchDiscoveryRecallStep({
      baseUrl,
      request,
      step,
      requestHeaders,
      timeoutMs: stepTimeoutMs,
    });
    recallSummary.push(result.summary);
    recordProductsSearchResult(result);

    if (!result.success) continue;

    successCount += 1;
    mergeProducts(result.products);
    if (shouldSkipPersonalizedProviderExpansion(mergedProducts, { request, profile })) break;
    if (mergedProducts.length >= safeLimit) break;
    if (step.allow_early_exit !== false && mergedProducts.length >= enoughThreshold) break;
    if (Date.now() - recallStartedAt >= recallBudgetMs) {
      truncatedByBudget = true;
      break;
    }
  }

  if (successCount <= 0) {
    const errorDetail = firstRecallErrorDetail(recallSummary);
    logger.warn(
      {
        base_url: baseUrl,
        surface: request?.surface || 'unknown',
        recall_summary: recallSummary,
        ...(errorDetail ? { error_detail: errorDetail } : {}),
      },
      'discovery feed products/search recall failed',
    );
  }

  if (truncatedByBudget && recallSummary.length > 0) {
    recallSummary[recallSummary.length - 1] = {
      ...recallSummary[recallSummary.length - 1],
      truncated_by_budget: true,
    };
  }

  if (browseKey && mergedProducts.length > 0) {
    setBrowsePoolCache(browseKey, mergedProducts, recallSummary);
  }

  return {
    products: mergedProducts,
    recallSummary,
  };
}

function buildDiscoveryProviderStepSummary({
  provider,
  label,
  query,
  limit,
  returned,
  status,
  latencyMs,
  error,
  skipped,
  skipReason,
  failureReason,
  configSource,
  legacyConfigFallback,
  market,
  marketSource,
  warningCodes,
  compoundIntent,
  externalSeedToolScopes,
  externalSeedStageCounts,
  externalSeedRawCount,
  externalSeedQualifiedCount,
  externalSeedFilteredCompoundCount,
  externalSeedFilteredQueryTextCount,
} = {}) {
  return {
    provider,
    label,
    query,
    offset: 0,
    limit: Number(limit || 0),
    status: status == null ? null : Number(status),
    returned: Number(returned || 0),
    latency_ms: Number(latencyMs || 0),
    cache_hit: false,
    ...(skipped ? { skipped: true } : {}),
    ...(skipReason ? { skip_reason: skipReason } : {}),
    ...(failureReason ? { failure_reason: String(failureReason) } : {}),
    ...(configSource ? { config_source: String(configSource) } : {}),
    ...(legacyConfigFallback ? { legacy_config_fallback: true } : {}),
    ...(market ? { market: String(market) } : {}),
    ...(marketSource ? { market_source: String(marketSource) } : {}),
    ...(Array.isArray(warningCodes) && warningCodes.length > 0
      ? { warning_codes: uniqStrings(warningCodes, 12) }
      : {}),
    ...(compoundIntent ? { compound_intent: String(compoundIntent) } : {}),
    ...(Array.isArray(externalSeedToolScopes) && externalSeedToolScopes.length > 0
      ? { external_seed_tool_scopes: externalSeedToolScopes.map((scope) => String(scope || '').trim()).filter(Boolean) }
      : {}),
    ...(Array.isArray(externalSeedStageCounts) && externalSeedStageCounts.length > 0
      ? { external_seed_stage_counts: externalSeedStageCounts }
      : {}),
    ...(externalSeedRawCount != null
      ? { external_seed_raw_count: Number(externalSeedRawCount || 0) }
      : {}),
    ...(externalSeedQualifiedCount != null
      ? { external_seed_qualified_count: Number(externalSeedQualifiedCount || 0) }
      : {}),
    ...(externalSeedFilteredCompoundCount != null
      ? { external_seed_filtered_compound_count: Number(externalSeedFilteredCompoundCount || 0) }
      : {}),
    ...(externalSeedFilteredQueryTextCount != null
      ? { external_seed_filtered_query_text_count: Number(externalSeedFilteredQueryTextCount || 0) }
      : {}),
    ...(error ? { error: String(error) } : {}),
  };
}

function annotateProviderProducts(provider, products = []) {
  return (Array.isArray(products) ? products : []).map((product) => ({
    ...product,
    __discovery_provider: provider,
  }));
}

function buildDiscoveryProviderMergeKey(product) {
  if (!product || typeof product !== 'object') return '';
  return (
    buildDiscoverySemanticProductKey(product) ||
    buildProductKey(
      product?.merchant_id || product?.merchantId,
      product?.product_id || product?.productId || product?.id,
    )
  );
}

function buildSkippedProviderResult(provider, { label, query, limit, skipReason } = {}) {
  return {
    provider,
    products: [],
    recallSummary: [
      buildDiscoveryProviderStepSummary({
        provider,
        label,
        query,
        limit,
        returned: 0,
        status: null,
        latencyMs: 0,
        skipped: true,
        skipReason,
      }),
    ],
  };
}

async function fetchInternalCatalogCandidates({
  request,
  profile,
  queries = [],
  limit = MAX_CANDIDATE_FETCH,
  fetchFn = null,
} = {}) {
  const provider = 'internal_catalog';
  const stepStartedAt = Date.now();
  const safeLimit = clampInt(limit, Math.max(limit, 24), 12, 240);
  const searchTerms = buildDiscoveryDatabaseSearchTerms(queries, { maxPhrases: 4 });
  const phrases = searchTerms.phrases;

  if (typeof fetchFn === 'function') {
    try {
      const products = annotateProviderProducts(
        provider,
        await fetchFn({ request, profile, queries: phrases, limit: safeLimit }),
      );
      recordDiscoveryRecallStep({
        surface: request?.surface,
        step: 'internal_catalog_pool',
        status: 'success',
        latencyMs: Date.now() - stepStartedAt,
        cacheHit: false,
      });
      return {
        products,
        recallSummary: [
          buildDiscoveryProviderStepSummary({
            provider,
            label: 'internal_catalog_pool',
            query: phrases.join(' | '),
            limit: safeLimit,
            returned: products.length,
            status: 200,
            latencyMs: Date.now() - stepStartedAt,
          }),
        ],
      };
    } catch (err) {
      recordDiscoveryRecallStep({
        surface: request?.surface,
        step: 'internal_catalog_pool',
        status: 'error',
        latencyMs: Date.now() - stepStartedAt,
        cacheHit: false,
      });
      return {
        products: [],
        recallSummary: [
          buildDiscoveryProviderStepSummary({
            provider,
            label: 'internal_catalog_pool',
            query: phrases.join(' | '),
            limit: safeLimit,
            returned: 0,
            status: null,
            latencyMs: Date.now() - stepStartedAt,
            error: err?.message || String(err),
          }),
        ],
      };
    }
  }

  if (!process.env.DATABASE_URL) {
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'internal_catalog_pool',
      status: 'skipped',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'internal_catalog_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          skipped: true,
          skipReason: 'missing_database',
        }),
      ],
    };
  }

  const providerDatabaseState = await getDiscoveryProviderDatabaseState(provider);
  if (providerDatabaseState && providerDatabaseState.ready !== true) {
    const failureReason = providerDatabaseState.code || 'schema_missing';
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'internal_catalog_pool',
      status: failureReason === 'schema_missing' ? 'schema_missing' : 'error',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'internal_catalog_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          skipped: failureReason === 'schema_missing',
          skipReason: failureReason === 'schema_missing' ? 'schema_missing' : undefined,
          failureReason,
          warningCodes: providerDatabaseState?.warnings,
          error: providerDatabaseState?.error,
        }),
      ],
    };
  }

  // Pre-build LIKE patterns so the planner can use the trigram GIN indexes on
  // individual fields (title, description, vendor, product_type, sku). The
  // previous query computed `lower(concat_ws(...))` over 10 JSON fields and
  // matched against the synthetic search_text - which forced a full seq scan
  // because no index covers the concat'd expression. Pre-filtering on indexed
  // fields lets a bitmap-OR scan eliminate ~95% of rows before scoring.
  const hasSearchTerms =
    searchTerms.phrases.length > 0 || searchTerms.tokens.length > 0;
  const likePatterns = hasSearchTerms
    ? Array.from(
        new Set(
          [...searchTerms.phrases, ...searchTerms.tokens]
            .map((s) => String(s || '').trim().toLowerCase())
            .filter((s) => s.length > 0)
            .map((s) => `%${s}%`),
        ),
      )
    : [];

  try {
    const res = await query(
      `
        WITH source AS (
          SELECT
            id,
            merchant_id,
            product_data,
            cached_at,
            lower(
              concat_ws(
                ' ',
                coalesce(product_data->>'title', ''),
                coalesce(product_data->>'name', ''),
                coalesce(product_data->>'description', ''),
                coalesce(product_data->>'brand', ''),
                coalesce(product_data->>'brand_name', ''),
                coalesce(product_data->>'vendor', ''),
                coalesce(product_data->>'vendor_name', ''),
                coalesce(product_data->>'manufacturer', ''),
                coalesce(product_data->>'category', ''),
                coalesce(product_data->>'product_type', '')
              )
            ) AS search_text
          FROM products_cache
          WHERE (expires_at IS NULL OR expires_at > now())
            AND ${activeProductsCacheSourceWhere('products_cache')}
            AND EXISTS (
              SELECT 1
              FROM catalog_products cp
              INNER JOIN index_pipeline_state ips
                ON ips.content_key = cp.content_key
               AND ips.serving_eligible = TRUE
              WHERE cp.merchant_id = products_cache.merchant_id
                AND cp.source_product_id = coalesce(
                  nullif(products_cache.product_data->>'product_id', ''),
                  nullif(products_cache.product_data->>'id', ''),
                  nullif(products_cache.platform_product_id, '')
                )
            )
            AND COALESCE(lower(product_data->>'status'), 'active') = 'active'
            AND merchant_id <> $1
            AND (
              $6::boolean = false
              OR lower(coalesce(product_data->>'title', '')) LIKE ANY($7::text[])
              OR lower(coalesce(product_data->>'description', '')) LIKE ANY($7::text[])
              OR lower(coalesce(product_data->>'vendor', '')) LIKE ANY($7::text[])
              OR lower(coalesce(product_data->>'product_type', '')) LIKE ANY($7::text[])
              OR lower(coalesce(product_data->>'sku', '')) LIKE ANY($7::text[])
            )
        )
        SELECT merchant_id, product_data
        FROM (
          SELECT
            merchant_id,
            product_data,
            cached_at,
            id,
            (
              (SELECT count(*)::int FROM unnest($2::text[]) phrase WHERE phrase <> '' AND search_text LIKE '%' || phrase || '%') * 6
              +
              (SELECT count(*)::int FROM unnest($3::text[]) token WHERE token <> '' AND search_text LIKE '%' || token || '%')
            ) AS match_score
          FROM source
        ) ranked
        WHERE ($4::boolean = false OR match_score > 0)
        ORDER BY match_score DESC, cached_at DESC NULLS LAST, id DESC
        LIMIT $5
      `,
      [
        EXTERNAL_SEED_MERCHANT_ID,
        searchTerms.phrases,
        searchTerms.tokens,
        hasSearchTerms,
        safeLimit,
        hasSearchTerms,
        likePatterns,
      ],
    );
    const products = annotateProviderProducts(
      provider,
      (res.rows || [])
        .map((row) =>
          row?.product_data && row?.merchant_id
            ? {
                ...row.product_data,
                merchant_id: String(row.merchant_id).trim(),
              }
            : null,
        )
        .filter(Boolean),
    );
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'internal_catalog_pool',
      status: 'success',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products,
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'internal_catalog_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: products.length,
          status: 200,
          latencyMs: Date.now() - stepStartedAt,
        }),
      ],
    };
  } catch (err) {
    const failureReason = classifyDiscoveryQueryError(err);
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'internal_catalog_pool',
      status: failureReason,
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'internal_catalog_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          failureReason,
          error: err?.message || String(err),
        }),
      ],
    };
  }
}

async function fetchExternalSeedCandidates({
  request,
  profile,
  queries = [],
  limit = MAX_CANDIDATE_FETCH,
  fetchFn = null,
} = {}) {
  const provider = 'external_seeds';
  const stepStartedAt = Date.now();
  const safeLimit = clampInt(limit, Math.max(limit, 24), 12, 240);
  const effectiveQueries = buildExternalSeedProviderQueries(request, profile, queries);
  const searchTerms = buildDiscoveryDatabaseSearchTerms(effectiveQueries, {
    maxPhrases: request?.surface === 'home_hot_deals' ? 2 : 3,
    maxTokens: profile?.dominantDomain === 'beauty' ? 10 : 12,
  });
  const phrases = searchTerms.phrases;
  const marketConfig = resolveDiscoveryExternalSeedMarketConfig();
  const market = marketConfig.market;
  const tool = 'creator_agents';

  if (typeof fetchFn === 'function') {
    try {
      const products = annotateProviderProducts(
        provider,
        await fetchFn({ request, profile, queries: phrases, limit: safeLimit }),
      );
      recordDiscoveryRecallStep({
        surface: request?.surface,
        step: 'external_seed_pool',
        status: 'success',
        latencyMs: Date.now() - stepStartedAt,
        cacheHit: false,
      });
      return {
        products,
        recallSummary: [
          buildDiscoveryProviderStepSummary({
            provider,
            label: 'external_seed_pool',
            query: phrases.join(' | '),
	            limit: safeLimit,
	            returned: products.length,
	            status: 200,
	            latencyMs: Date.now() - stepStartedAt,
	            market,
	            marketSource: marketConfig.source,
	            compoundIntent: isExplicitQueryScopedBrowseRequest(request)
	              ? resolveExplicitBeautyCompoundIntent(request?.query?.text)
	              : null,
	          }),
	        ],
	      };
    } catch (err) {
      const failureReason = classifyDiscoveryQueryError(err);
      recordDiscoveryRecallStep({
        surface: request?.surface,
        step: 'external_seed_pool',
        status: failureReason,
        latencyMs: Date.now() - stepStartedAt,
        cacheHit: false,
      });
      return {
        products: [],
        recallSummary: [
          buildDiscoveryProviderStepSummary({
            provider,
            label: 'external_seed_pool',
            query: phrases.join(' | '),
            limit: safeLimit,
            returned: 0,
            status: null,
            latencyMs: Date.now() - stepStartedAt,
            failureReason,
            market,
            marketSource: marketConfig.source,
            error: err?.message || String(err),
          }),
        ],
      };
    }
  }

  if (!process.env.DATABASE_URL) {
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'external_seed_pool',
      status: 'skipped',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'external_seed_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          market,
          marketSource: marketConfig.source,
          skipped: true,
          skipReason: 'missing_database',
        }),
      ],
    };
  }

  const exactTitleFastpathResult = await fetchExternalSeedExactTitleCandidates({
    request,
    profile,
    limit: safeLimit,
  });
  if (exactTitleFastpathResult?.products?.length) {
    return exactTitleFastpathResult;
  }

  const providerDatabaseState = await getDiscoveryProviderDatabaseState(provider);
  if (providerDatabaseState && providerDatabaseState.ready !== true) {
    const failureReason = providerDatabaseState.code || 'schema_missing';
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'external_seed_pool',
      status: failureReason === 'schema_missing' ? 'schema_missing' : 'error',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'external_seed_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          skipped: failureReason === 'schema_missing',
          skipReason: failureReason === 'schema_missing' ? 'schema_missing' : undefined,
          failureReason,
          market,
          marketSource: marketConfig.source,
          warningCodes: providerDatabaseState?.warnings,
          error: providerDatabaseState?.error,
        }),
      ],
    };
  }

  // Pre-filter via the per-field trigram GIN indexes on external_product_seeds
  // (title, recall.retrieval_title, recall.alias_tokens, recall.summary,
  // recall.ingredient_tokens, etc.) before computing match_score over the
  // 17-field concat'd search_text. Same response shape; planner gets to
  // bitmap-OR the per-field LIKEs instead of a full seq scan + per-row
  // concat across ~6600 rows.
  const hasSearchTermsES =
    searchTerms.phrases.length > 0 || searchTerms.tokens.length > 0;
  const likePatternsES = hasSearchTermsES
    ? Array.from(
        new Set(
          [...searchTerms.phrases, ...searchTerms.tokens]
            .map((s) => String(s || '').trim().toLowerCase())
            .filter((s) => s.length > 0)
            .map((s) => `%${s}%`),
        ),
      )
    : [];

  try {
    const res = await query(
      `
        WITH source AS (
          SELECT
            id,
            external_product_id,
            destination_url,
            canonical_url,
            domain,
            title,
            image_url,
            price_amount,
            price_currency,
            availability,
            seed_data,
            updated_at,
            created_at,
            lower(
              concat_ws(
                ' ',
                coalesce(seed_data->'derived'->'recall'->>'retrieval_title', ''),
                coalesce(seed_data->'derived'->'recall'->>'retrieval_summary', ''),
                ${EXTERNAL_SEED_RECALL_SQL_FIELDS.ingredientTokens},
                ${EXTERNAL_SEED_RECALL_SQL_FIELDS.aliasTokens},
                coalesce(seed_data->>'title', ''),
                coalesce(seed_data->'snapshot'->>'title', ''),
                coalesce(title, ''),
                coalesce(seed_data->>'description', ''),
                coalesce(seed_data->'snapshot'->>'description', ''),
                coalesce(seed_data->>'brand', ''),
                coalesce(seed_data->>'brand_name', ''),
                coalesce(seed_data->>'vendor', ''),
                coalesce(seed_data->>'vendor_name', ''),
                coalesce(seed_data->'snapshot'->>'brand', ''),
                coalesce(seed_data->'snapshot'->>'brand_name', ''),
                coalesce(seed_data->'snapshot'->>'vendor', ''),
                coalesce(seed_data->'snapshot'->>'vendor_name', ''),
                coalesce(seed_data->>'category', ''),
                coalesce(seed_data->>'product_type', ''),
                coalesce(seed_data->'snapshot'->>'category', ''),
                coalesce(seed_data->'snapshot'->>'product_type', '')
              )
            ) AS search_text
          FROM external_product_seeds
          WHERE status = 'active'
            AND ${buildDiscoveryAttachedSeedServingExistsSql('external_product_seeds')}
            AND market = $1
            AND (tool = '*' OR tool = $2)
            AND (
              $7::boolean = false
              OR lower(title) LIKE ANY($8::text[])
              OR lower(coalesce(seed_data->>'title', '')) LIKE ANY($8::text[])
              OR lower(coalesce(seed_data->'snapshot'->>'title', '')) LIKE ANY($8::text[])
              OR lower(coalesce(((seed_data -> 'derived' -> 'recall') ->> 'retrieval_title'), '')) LIKE ANY($8::text[])
              OR lower(coalesce(((seed_data -> 'derived' -> 'recall') ->> 'alias_tokens'), '')) LIKE ANY($8::text[])
              OR lower(coalesce(((seed_data -> 'derived' -> 'recall') ->> 'ingredient_tokens'), '')) LIKE ANY($8::text[])
            )
        )
        SELECT
          id,
          external_product_id,
          destination_url,
          canonical_url,
          domain,
          title,
          image_url,
          price_amount,
          price_currency,
          availability,
          seed_data,
          updated_at,
          created_at
        FROM (
          SELECT
            *,
            (
              (SELECT count(*)::int FROM unnest($3::text[]) phrase WHERE phrase <> '' AND search_text LIKE '%' || phrase || '%') * 6
              +
              (SELECT count(*)::int FROM unnest($4::text[]) token WHERE token <> '' AND search_text LIKE '%' || token || '%')
            ) AS match_score
          FROM source
        ) ranked
        WHERE ($5::boolean = false OR match_score > 0)
        ORDER BY match_score DESC, updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
        LIMIT $6
      `,
      [
        market,
        tool,
        searchTerms.phrases,
        searchTerms.tokens,
        hasSearchTermsES,
        safeLimit,
        hasSearchTermsES,
        likePatternsES,
      ],
    );
    const products = annotateProviderProducts(
      provider,
      (res.rows || [])
        .map((row) => buildExternalSeedProduct(row))
        .filter(Boolean),
    );
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'external_seed_pool',
      status: 'success',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products,
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'external_seed_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: products.length,
          status: 200,
          latencyMs: Date.now() - stepStartedAt,
          market,
          marketSource: marketConfig.source,
        }),
      ],
    };
  } catch (err) {
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'external_seed_pool',
      status: 'error',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'external_seed_pool',
          query: phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          market,
          marketSource: marketConfig.source,
          error: err?.message || String(err),
        }),
      ],
    };
  }
}

function buildBeautyInterestRecallTerms(request, profile, queries = []) {
  const effectiveQueries = buildExternalSeedProviderQueries(request, profile, queries);
  const searchTerms = buildDiscoveryDatabaseSearchTerms(effectiveQueries, {
    maxPhrases: request?.surface === 'home_hot_deals' ? 2 : 3,
    maxTokens: 10,
  });
  const tokens = uniqStrings(
    [
      ...searchTerms.tokens,
      ...searchTerms.phrases.flatMap((phrase) => tokenizeDiscoverySearchText(phrase)),
      normalizeBeautyBucket(profile?.preferredBeautyBucket),
    ],
    24,
  ).map((token) => String(token || '').trim().toLowerCase()).filter(Boolean);
  const tokenSet = new Set(tokens);
  const categoryTerms = new Set();
  const verticalTerms = new Set();
  const primaryCategoryTerms = new Set();
  const weakCategoryTerms = new Set();
  const compoundIntent = isExplicitQueryScopedBrowseRequest(request)
    ? resolveExplicitBeautyCompoundIntent(request?.query?.text)
    : null;
  const compoundRule = compoundIntent ? EXPLICIT_BEAUTY_COMPOUND_INTENT_RULES[compoundIntent] : null;

  const addCategoryTerms = (items = []) => {
    for (const item of Array.isArray(items) ? items : []) {
      const normalized = normalizeText(item || '');
      if (normalized) categoryTerms.add(normalized);
    }
  };

  const addVerticalTerms = (items = []) => {
    for (const item of Array.isArray(items) ? items : []) {
      const normalized = normalizeText(item || '');
      if (normalized) verticalTerms.add(normalized);
    }
  };

  const addCompoundCategoryTerms = (items = [], targetSet) => {
    for (const item of Array.isArray(items) ? items : []) {
      const normalized = normalizeText(item || '');
      if (!normalized) continue;
      categoryTerms.add(normalized);
      targetSet.add(normalized);
    }
  };

  for (const phrase of uniqStrings([...effectiveQueries, ...searchTerms.phrases], 12)) {
    const hint = resolveBeautyInterestPhraseHint(phrase);
    if (hint.compoundIntent && hint.compoundIntent === compoundIntent) {
      addCompoundCategoryTerms(hint.primaryCategories, primaryCategoryTerms);
      addCompoundCategoryTerms(hint.weakCategories, weakCategoryTerms);
      addVerticalTerms(hint.verticals);
      continue;
    }
    addCategoryTerms(hint.categories);
    addVerticalTerms(hint.verticals);
  }

  for (const token of tokenSet) {
    if (
      compoundRule &&
      Array.isArray(compoundRule.suppressedTokenCategories) &&
      compoundRule.suppressedTokenCategories.includes(token)
    ) {
      continue;
    }
    addCategoryTerms(BEAUTY_INTEREST_CATEGORY_BY_TOKEN[token] || []);
  }

  if (tokens.some((token) => BEAUTY_INTEREST_SKINCARE_HINT_TOKENS.has(token))) {
    verticalTerms.add('skincare');
    categoryTerms.add('skincare');
  }

  const preferredBucket = normalizeBeautyBucket(profile?.preferredBeautyBucket);
  if (preferredBucket && preferredBucket !== 'general' && preferredBucket !== 'other') {
    if (preferredBucket === 'makeup') verticalTerms.add('makeup');
    else if (preferredBucket === 'fragrance') verticalTerms.add('fragrance');
    else if (preferredBucket === 'haircare' || preferredBucket === 'hair') verticalTerms.add('haircare');
    else if (preferredBucket !== 'tools') verticalTerms.add(preferredBucket);
  }

  if (verticalTerms.size === 0 && profile?.dominantDomain === 'beauty') {
    verticalTerms.add('skincare');
  }
  if (categoryTerms.size === 0 && verticalTerms.has('skincare')) {
    categoryTerms.add('skincare');
    categoryTerms.add('serum');
  }

  const patternTerms = buildDiscoveryLikePatternsFromTerms(searchTerms.phrases, searchTerms.tokens, {
    phraseOnlyForMultiword: isExplicitQueryScopedBrowseRequest(request),
  });

  return {
    queries: effectiveQueries,
    phrases: searchTerms.phrases,
    tokens: searchTerms.tokens,
    patterns: patternTerms,
    categoryTerms: Array.from(categoryTerms).slice(0, 12),
    primaryCategoryTerms: Array.from(primaryCategoryTerms).slice(0, 8),
    weakCategoryTerms: Array.from(weakCategoryTerms).slice(0, 8),
    verticalTerms: Array.from(verticalTerms).slice(0, 6),
    compoundIntent,
    compoundPhrases: compoundRule ? compoundRule.phrases.slice() : [],
    compoundConjunctionTokens: compoundRule ? compoundRule.conjunctionTokens.slice() : [],
    compoundPositiveTitleTokens: compoundRule ? compoundRule.positiveTitleTokens.slice() : [],
    compoundNegativeClasses: compoundRule ? compoundRule.negativeClasses.slice() : [],
  };
}

const EXPLICIT_QUERY_BROAD_STAGE_STOPWORDS = new Set([
  'and',
  'for',
  'with',
  'the',
  'a',
  'an',
  'of',
  'to',
]);
function shouldSkipBroadStructuredSeedStagesForExplicitQuery(request, recallTerms = {}) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return false;
  if (recallTerms?.compoundIntent) return false;
  const normalizedQuery = normalizeText(request?.query?.text || '');
  if (!normalizedQuery) return false;
  const queryTokens = tokenizeDiscoverySearchText(normalizedQuery).filter(
    (token) => !EXPLICIT_QUERY_BROAD_STAGE_STOPWORDS.has(token),
  );
  return queryTokens.length >= 3;
}

function resolveExplicitExactBeautyPhraseHint(request, recallTerms = {}) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return null;
  if (recallTerms?.compoundIntent) return null;
  const normalizedQuery = normalizeText(request?.query?.text || '');
  if (!normalizedQuery) return null;
  if (EXPLICIT_BEAUTY_VERTICAL_STAGE_BROAD_QUERY_ALLOWLIST.has(normalizedQuery)) return null;
  const exactHint = BEAUTY_INTEREST_CATEGORY_BY_PHRASE[normalizedQuery];
  if (!exactHint || !Array.isArray(exactHint.categories) || exactHint.categories.length <= 0) return null;
  return {
    normalizedQuery,
    categories: uniqStrings(
      [normalizedQuery].concat(exactHint.categories).map((term) => normalizeText(term || '')).filter(Boolean),
      8,
    ),
    structuredQueryTerms: uniqStrings(
      [normalizedQuery]
        .concat(Array.isArray(exactHint.structuredQueryTerms) ? exactHint.structuredQueryTerms : [])
        .map((term) => normalizeText(term || ''))
        .filter(Boolean),
      8,
    ),
    textQueryTerms: uniqStrings(
      (exactHint.includeNormalizedTextQueryTerm === false ? [] : [normalizedQuery])
        .concat(Array.isArray(exactHint.textQueryTerms) ? exactHint.textQueryTerms : [])
        .map((term) => normalizeText(term || ''))
        .filter(Boolean),
      10,
    ),
    textQueryFields: Array.isArray(exactHint.textQueryFields) ? exactHint.textQueryFields.slice() : [],
    skipIndexedCategoryHead: exactHint.skipIndexedCategoryHead === true,
    negativeTextTerms: uniqStrings(
      (Array.isArray(exactHint.negativeTextTerms) ? exactHint.negativeTextTerms : [])
        .map((term) => normalizeText(term || ''))
        .filter(Boolean),
      10,
    ),
  };
}

function shouldSkipExplicitVerticalSeedStage(request, recallTerms = {}) {
  return Boolean(resolveExplicitExactBeautyPhraseHint(request, recallTerms));
}

function shouldSkipExplicitCategorySeedStage(request, recallTerms = {}) {
  return Boolean(resolveExplicitExactBeautyPhraseHint(request, recallTerms));
}

function resolveExplicitIndexedCategoryHeadTerms(request, recallTerms = {}) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return [];
  if (recallTerms?.compoundIntent) return [];
  if (shouldSkipBroadStructuredSeedStagesForExplicitQuery(request, recallTerms)) return [];

  const exactPhraseHint = resolveExplicitExactBeautyPhraseHint(request, recallTerms);
  if (exactPhraseHint) {
    return exactPhraseHint.skipIndexedCategoryHead ? [] : exactPhraseHint.categories;
  }

  const normalizedQuery = normalizeText(request?.query?.text || '');
  if (!normalizedQuery) return [];

  const exactTerms = new Set(
    [
      ...(Array.isArray(recallTerms?.primaryCategoryTerms) ? recallTerms.primaryCategoryTerms : []),
      ...(Array.isArray(recallTerms?.categoryTerms) ? recallTerms.categoryTerms : []),
    ]
      .map((term) => normalizeText(term || ''))
      .filter(Boolean),
  );

  // Keep this stage exact-only. Broad expansions like "skincare" and "hair care"
  // are useful later, but they should not preempt the title/summary mainline.
  return exactTerms.has(normalizedQuery) ? [normalizedQuery] : [];
}

function shouldUseExactPhraseTextUnionSeedStage(request, recallTerms = {}) {
  return Boolean(resolveExplicitExactBeautyPhraseHint(request, recallTerms));
}

function resolveExactPhraseTextUnionPatterns(request, recallTerms = {}) {
  const exactPhraseHint = resolveExplicitExactBeautyPhraseHint(request, recallTerms);
  if (!exactPhraseHint || !Array.isArray(exactPhraseHint.textQueryTerms)) {
    return recallTerms.patterns || [];
  }
  const exactPatterns = buildDiscoveryLikePatternsFromTerms(
    exactPhraseHint.textQueryTerms,
    [],
    { phraseOnlyForMultiword: true },
  );
  return exactPatterns.length > 0 ? exactPatterns : recallTerms.patterns || [];
}

function resolveExactPhraseTextUnionFieldLabels(request, recallTerms = {}) {
  const exactPhraseHint = resolveExplicitExactBeautyPhraseHint(request, recallTerms);
  const labels = Array.isArray(exactPhraseHint?.textQueryFields) ? exactPhraseHint.textQueryFields : [];
  return uniqStrings(
    labels
      .map((label) => String(label || '').trim())
      .filter((label) => ['title', 'summary', 'ingredient_tokens', 'alias_tokens'].includes(label)),
    4,
  );
}

function buildExactPhraseTextFieldStageDefinitions({
  patterns = [],
  fieldLabels = [],
  cap = 24,
} = {}) {
  const normalizedPatterns = uniqStrings(Array.isArray(patterns) ? patterns : [], 8);
  const allowedFieldLabels = new Set(Array.isArray(fieldLabels) ? fieldLabels : []);
  if (normalizedPatterns.length <= 0 || allowedFieldLabels.size <= 0) return [];

  const fieldDefinitions = [
    [48, EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalTitle, 'title'],
    [42, EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalSummary, 'summary'],
    [40, EXTERNAL_SEED_RECALL_SQL_FIELDS.ingredientTokens, 'ingredient_tokens'],
    [38, EXTERNAL_SEED_RECALL_SQL_FIELDS.aliasTokens, 'alias_tokens'],
  ].filter(([, , label]) => allowedFieldLabels.has(label));

  return fieldDefinitions.map(([score, fieldSql, label]) => ({
    score,
    stage: `recall_exact_text_${label}`,
    cap,
    buildWhereSql: (stageBind) =>
      `${fieldSql} LIKE ANY(${stageBind(normalizedPatterns)}::text[])`,
  }));
}

function shouldUseExplicitExactIntentExternalSeedMainline(request, recallTerms = {}) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return false;
  if (recallTerms?.compoundIntent) return true;
  if (shouldSkipBroadStructuredSeedStagesForExplicitQuery(request, recallTerms)) return true;
  return Boolean(resolveExplicitExactBeautyPhraseHint(request, recallTerms));
}

function resolveExplicitExactIntentBufferedTarget(request) {
  const requestedLimit = clampInt(request?.limit, 12, 1, 120);
  return requestedLimit + Math.ceil(requestedLimit * 0.5);
}

function resolveExplicitExactIntentHeadStopThreshold(request, recallTerms = {}) {
  if (!shouldUseExplicitExactIntentExternalSeedMainline(request, recallTerms)) {
    return Number.POSITIVE_INFINITY;
  }
  if (recallTerms?.compoundIntent) return Number.POSITIVE_INFINITY;
  if (request?.cursor) return Number.POSITIVE_INFINITY;
  const page = Math.max(1, Number(request?.page || 0) || 1);
  if (page !== 1) return Number.POSITIVE_INFINITY;
  return resolveExplicitExactIntentBufferedTarget(request);
}

function buildExactPhraseTextUnionSeedStageSql({
  stageBind,
  selectSql,
  baseWhereSql,
  stage = 'recall_exact_text_union',
  patterns = [],
  cap = 24,
  excludedIds = [],
  fieldLabels = [],
} = {}) {
  if (typeof stageBind !== 'function') return '';
  const normalizedPatterns = uniqStrings(Array.isArray(patterns) ? patterns : [], 8);
  if (normalizedPatterns.length <= 0) return '';

  const patternBind = stageBind(normalizedPatterns);
  const subqueryLimitBind = stageBind(Math.max(12, Number(cap || 0) || 12));
  const finalLimitBind = stageBind(Math.max(12, Number(cap || 0) || 12) * 4);
  const excludedIdsClause =
    Array.isArray(excludedIds) && excludedIds.length > 0
      ? `AND id <> ALL(${stageBind(excludedIds)}::bigint[])`
      : '';
  const allowedFieldLabels = new Set(Array.isArray(fieldLabels) ? fieldLabels : []);
  const fieldDefinitions = [
    [48, EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalTitle, 'title'],
    [42, EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalSummary, 'summary'],
    [40, EXTERNAL_SEED_RECALL_SQL_FIELDS.ingredientTokens, 'ingredient_tokens'],
    [38, EXTERNAL_SEED_RECALL_SQL_FIELDS.aliasTokens, 'alias_tokens'],
  ];
  const activeFieldDefinitions =
    allowedFieldLabels.size > 0
      ? fieldDefinitions.filter(([, , label]) => allowedFieldLabels.has(label))
      : fieldDefinitions;
  if (activeFieldDefinitions.length <= 0) return '';
  const unionParts = activeFieldDefinitions
    .map(
      ([score, fieldSql, label]) => `
        SELECT * FROM (
          SELECT
            ${selectSql},
            ${Number(score || 0)}::int AS match_score,
            '${stage}'::text AS match_stage
          FROM external_product_seeds
          WHERE ${baseWhereSql}
            AND ${fieldSql} LIKE ANY(${patternBind}::text[])
            ${excludedIdsClause}
          ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
          LIMIT ${subqueryLimitBind}
        ) AS ${label}_stage
      `,
    )
    .join('\nUNION ALL\n');

  return `
    SELECT *
    FROM (
      ${unionParts}
    ) AS exact_phrase_union_stage
    ORDER BY match_score DESC, updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
    LIMIT ${finalLimitBind}
  `;
}

function buildBeautyInterestSeedSelect() {
  return `
    id,
    external_product_id,
    destination_url,
    canonical_url,
    domain,
    title,
    image_url,
    price_amount,
    price_currency,
    availability,
    updated_at,
    created_at,
    seed_data->'derived'->'recall' AS seed_recall,
    coalesce(
      seed_data->'derived'->'recall'->>'brand',
      seed_data->>'brand',
      seed_data->'snapshot'->>'brand',
      seed_data->>'merchant_display_name',
      seed_data->'snapshot'->>'merchant_display_name',
      seed_data->>'vendor',
      seed_data->'snapshot'->>'vendor',
      ''
    ) AS seed_brand,
    coalesce(
      seed_data->>'merchant_display_name',
      seed_data->'snapshot'->>'merchant_display_name',
      ''
    ) AS seed_merchant_display_name,
    coalesce(
      seed_data->>'vendor',
      seed_data->'snapshot'->>'vendor',
      ''
    ) AS seed_vendor,
    coalesce(
      seed_data->'derived'->'recall'->>'category',
      seed_data->>'category',
      seed_data->'snapshot'->>'category',
      seed_data->>'product_type',
      seed_data->'snapshot'->>'product_type',
      ''
    ) AS seed_category,
    coalesce(
      seed_data->>'product_type',
      seed_data->'snapshot'->>'product_type',
      seed_data->'derived'->'recall'->>'category',
      ''
    ) AS seed_product_type,
    left(coalesce(
      seed_data->'derived'->'recall'->>'retrieval_summary',
      seed_data->>'description',
      seed_data->'snapshot'->>'description',
      ''
    ), 1200) AS seed_description,
    (SELECT cp.pivota_signature_id
       FROM catalog_products cp
      ${buildDiscoveryCatalogServingGateJoinSql('cp')}
      WHERE cp.product_key = external_product_seeds.attached_product_key
      LIMIT 1) AS pivota_signature_id,
    (SELECT cp.pivota_canonical_url
       FROM catalog_products cp
      ${buildDiscoveryCatalogServingGateJoinSql('cp')}
      WHERE cp.product_key = external_product_seeds.attached_product_key
      LIMIT 1) AS pivota_canonical_url
  `;
}

function buildExternalSeedCompoundLikePatterns(values = []) {
  return uniqStrings(
    (Array.isArray(values) ? values : [])
      .map((value) => normalizeText(value || ''))
      .filter(Boolean)
      .flatMap((value) => {
        const words = value.split(/\s+/).filter(Boolean);
        return words.length > 1 ? [`%${value}%`, `%${words.join('%')}%`] : [`%${value}%`];
      }),
    12,
  );
}

function buildExternalSeedTitlePositiveSql(stageBind, recallTerms, options = {}) {
  const positivePatterns = buildExternalSeedCompoundLikePatterns(recallTerms.compoundPositiveTitleTokens);
  if (positivePatterns.length <= 0) return '';
  const patternBind = stageBind(positivePatterns);
  const includeSummary = options?.includeSummary === true;
  return `(
    ${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalTitle} LIKE ANY(${patternBind}::text[])
    ${includeSummary ? `OR ${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalSummary} LIKE ANY(${patternBind}::text[])` : ''}
  )`;
}

function buildExternalSeedConjunctionSql(stageBind, recallTerms) {
  const tokens = uniqStrings(recallTerms.compoundConjunctionTokens, 4);
  if (tokens.length <= 0) return '';
  return tokens
    .map((token) => {
      const bind = stageBind(`%${normalizeText(token)}%`);
      return `(
        ${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalTitle} LIKE ${bind}
        OR ${DISCOVERY_EXTERNAL_SEED_INDEXED_RECALL_CATEGORY_SQL} LIKE ${bind}
      )`;
    })
    .join(' AND ');
}

function resolveExplicitBrowseStageQueryCap(request, safeLimit, options = {}) {
  const numericSafeLimit = Math.max(1, Number(safeLimit || 0) || 1);
  const defaultCap = Math.max(numericSafeLimit, Math.min(numericSafeLimit * 2, 48));
  if (!isExplicitQueryScopedBrowseRequest(request)) return defaultCap;

  const compoundIntent = String(options?.compoundIntent || '').trim();
  if (compoundIntent === 'hair_oil') {
    return Math.max(numericSafeLimit, Math.min(numericSafeLimit * 2, 120));
  }

  const requestedLimit = clampInt(request?.limit, 12, 1, 120);
  const cursorOffset = request?.cursor
    ? getDiscoveryCursorAbsoluteOffset(request.cursor, requestedLimit)
    : null;
  const page = Math.max(1, Number(request?.page || 0) || 1);
  const pageOffset =
    cursorOffset != null && Number.isFinite(cursorOffset)
      ? Math.max(0, cursorOffset)
      : (page - 1) * requestedLimit;
  const pageBufferedNeed = pageOffset + requestedLimit * 3;
  const floor = Math.max(requestedLimit * 2, 24);
  const maxCap = Math.max(numericSafeLimit, Math.min(getDiscoveryCandidateFetchCap(request), 120));
  return Math.min(maxCap, Math.max(floor, pageBufferedNeed));
}

function buildCompoundBeautySeedStageDefinitions(recallTerms, safeLimit, options = {}) {
  const stageCap = resolveExplicitBrowseStageQueryCap(options?.request, safeLimit, {
    compoundIntent: recallTerms?.compoundIntent,
  });
  const definitions = [];
  const exactPatterns = buildExternalSeedCompoundLikePatterns(
    recallTerms.compoundPhrases && recallTerms.compoundPhrases.length > 0
      ? recallTerms.compoundPhrases
      : recallTerms.phrases,
  );
  const primaryCategoryTerms = uniqStrings(recallTerms.primaryCategoryTerms, 8);
  const weakCategoryTerms = uniqStrings(recallTerms.weakCategoryTerms, 8);
  const verticalTerms = uniqStrings(recallTerms.verticalTerms, 6);
  const includeSummaryPositive = recallTerms.compoundIntent === 'hair_oil';

  if (recallTerms.compoundIntent === 'hair_oil') {
    const hairCategoryTerms = uniqStrings([...primaryCategoryTerms, ...weakCategoryTerms], 12);
    const positivePatterns = buildExternalSeedCompoundLikePatterns(recallTerms.compoundPositiveTitleTokens);
    if ((hairCategoryTerms.length > 0 || verticalTerms.length > 0) && positivePatterns.length > 0) {
      definitions.push({
        score: 70,
        stage: 'recall_compound_hair_oil_main',
        cap: stageCap,
        buildWhereSql: (stageBind) => {
          const positiveWhereSql = buildExternalSeedTitlePositiveSql(stageBind, recallTerms, {
            includeSummary: true,
          });
          if (!positiveWhereSql) return '';
          const categoryClauses = [];
          if (hairCategoryTerms.length > 0) {
            categoryClauses.push(
              `${DISCOVERY_EXTERNAL_SEED_INDEXED_RECALL_CATEGORY_SQL} = ANY(${stageBind(hairCategoryTerms)}::text[])`,
            );
          }
          if (verticalTerms.length > 0) {
            categoryClauses.push(
              `${EXTERNAL_SEED_RECALL_SQL_FIELDS.vertical} = ANY(${stageBind(verticalTerms)}::text[])`,
            );
          }
          if (categoryClauses.length <= 0) return '';
          return `(
            (${categoryClauses.join(' OR ')})
            AND ${positiveWhereSql}
          )`;
        },
      });
    }
    return definitions;
  }

  if (primaryCategoryTerms.length > 0) {
    definitions.push({
      score: 92,
      stage: 'recall_compound_primary_category',
      cap: stageCap,
      buildWhereSql: (stageBind) =>
        `${DISCOVERY_EXTERNAL_SEED_INDEXED_RECALL_CATEGORY_SQL} = ANY(${stageBind(primaryCategoryTerms)}::text[])`,
    });
  }

  if (exactPatterns.length > 0) {
    definitions.push({
      score: 90,
      stage: 'recall_compound_exact_title',
      cap: stageCap,
      buildWhereSql: (stageBind) => {
        const patternBind = stageBind(exactPatterns);
        return `(
          ${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalTitle} LIKE ANY(${patternBind}::text[])
        )`;
      },
    });
  }

  if (weakCategoryTerms.length > 0) {
    definitions.push({
      score: 70,
      stage: 'recall_compound_weak_category',
      cap: stageCap,
      buildWhereSql: (stageBind) => {
        const positiveSql = buildExternalSeedTitlePositiveSql(stageBind, recallTerms, {
          includeSummary: includeSummaryPositive,
        });
        if (!positiveSql) return '';
        return `(
          ${DISCOVERY_EXTERNAL_SEED_INDEXED_RECALL_CATEGORY_SQL} = ANY(${stageBind(weakCategoryTerms)}::text[])
          AND ${positiveSql}
        )`;
      },
    });
  }

  if (verticalTerms.length > 0) {
    definitions.push({
      score: 60,
      stage: 'recall_compound_weak_vertical',
      cap: stageCap,
      buildWhereSql: (stageBind) => {
        const positiveSql = buildExternalSeedTitlePositiveSql(stageBind, recallTerms, {
          includeSummary: includeSummaryPositive,
        });
        if (!positiveSql) return '';
        return `(
          ${EXTERNAL_SEED_RECALL_SQL_FIELDS.vertical} = ANY(${stageBind(verticalTerms)}::text[])
          AND ${positiveSql}
        )`;
      },
    });
  }

  definitions.push({
    score: 50,
    stage: 'recall_compound_title_conjunction',
    cap: stageCap,
    buildWhereSql: (stageBind) => buildExternalSeedConjunctionSql(stageBind, recallTerms),
  });

  if (recallTerms.compoundIntent === 'hair_oil' && exactPatterns.length > 0) {
    definitions.push({
      score: 30,
      stage: 'recall_compound_summary',
      cap: stageCap,
      buildWhereSql: (stageBind) =>
        `${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalSummary} LIKE ANY(${stageBind(exactPatterns)}::text[])`,
    });
  }

  return definitions;
}

function buildDiscoverySeedStageRowKey(row) {
  const id = String(row?.id ?? '').trim();
  if (id) return `id:${id}`;
  const externalProductId = String(row?.external_product_id || '').trim();
  if (externalProductId) return `external:${externalProductId}`;
  const canonicalUrl = String(row?.canonical_url || row?.destination_url || '').trim().toLowerCase();
  if (canonicalUrl) return `url:${canonicalUrl}`;
  const title = normalizeText(row?.title || row?.seed_title || row?.seed_data?.title || row?.seed_data?.snapshot?.title || '');
  if (title) return `title:${title}`;
  return '';
}

function buildDiscoverySeedStageSqlId(row) {
  const id = String(row?.id ?? '').trim();
  return /^\d+$/.test(id) ? id : null;
}

function shouldUseGenericBrowseExternalSeedServingPath(request, profile) {
  return (
    (request?.surface === 'browse_products' || request?.surface === 'home_hot_deals') &&
    isGenericNoSignalDiscoveryRequest(request, profile)
  );
}

async function fetchGenericBrowseExternalSeedServingCandidates({
  request,
  profile,
  provider,
  productProvider,
  stepName,
  label,
  recallTerms,
  safeLimit,
  marketConfig,
  toolScopes,
  selectSql,
  stepStartedAt,
} = {}) {
  if (!shouldUseGenericBrowseExternalSeedServingPath(request, profile)) return null;

  const market = marketConfig?.market || DEFAULT_DISCOVERY_EXTERNAL_SEED_MARKET;
  const stage = 'generic_browse_curated_head';
  const toolScopeValues = uniqStrings(toolScopes, 4);
  const rows = [];
  const seenRowKeys = new Set();
  const seenSqlIds = new Set();
  const externalSeedStageCounts = [];
  let externalSeedRawCount = 0;
  const appendRows = (rawRows = [], axis, value, toolScope, stageQuota = null) => {
    const metrics = {
      stage,
      tool_scope: String(toolScope || '').trim() || '*',
      match_axis: axis,
      match_value: value,
      ...(Number.isFinite(stageQuota) && stageQuota > 0 ? { stage_quota: stageQuota } : {}),
      raw_rows: Array.isArray(rawRows) ? rawRows.length : 0,
      compound_qualified_rows: 0,
      query_qualified_rows: 0,
      deduped_rows: 0,
      final_eligible_rows: rows.length,
    };
    externalSeedRawCount += metrics.raw_rows;
    for (const row of Array.isArray(rawRows) ? rawRows : []) {
      metrics.compound_qualified_rows += 1;
      metrics.query_qualified_rows += 1;
      const rowKey = buildDiscoverySeedStageRowKey(row);
      if (!rowKey || seenRowKeys.has(rowKey)) continue;
      seenRowKeys.add(rowKey);
      const sqlId = buildDiscoverySeedStageSqlId(row);
      if (sqlId) seenSqlIds.add(sqlId);
      rows.push(row);
      metrics.deduped_rows += 1;
      if (rows.length >= safeLimit) break;
    }
    metrics.final_eligible_rows = rows.length;
    externalSeedStageCounts.push(metrics);
  };
  const minimumRowsForServing = Math.min(
    safeLimit,
    Math.max(Math.ceil(safeLimit * 0.75), Number(request?.limit) || 0),
  );
  const runBalancedVerticalMixStage = async () => {
    if (rows.length >= safeLimit) return;
    const mixRows = DISCOVERY_GENERIC_BROWSE_EXTERNAL_SEED_VERTICAL_MIX.map((rail, index) => ({
      value: String(rail.value || '').trim().toLowerCase(),
      quota: Math.max(1, Math.round(safeLimit * Number(rail.share || 0))),
      score: 64,
      rank: index + 1,
    })).filter((rail) => rail.value);
    if (mixRows.length <= 0) return;

    const scopedTools = toolScopeValues.length > 0 ? toolScopeValues : ['*', 'creator_agents'];
    const primaryToolScope = scopedTools[0] || '*';
    const stageResults = await Promise.all(
      mixRows.map(async (rail) => {
        const stageParams = [market, primaryToolScope, rail.value, rail.quota];
        const sql = `
          SELECT
            ${selectSql},
            ${Number(rail.score || 0)}::int AS match_score,
            '${stage}'::text AS match_stage
          FROM external_product_seeds
          WHERE status = 'active'
            AND ${buildDiscoveryAttachedSeedServingExistsSql('external_product_seeds')}
            AND market = $1
            AND tool = $2
            AND coalesce(lower(seed_data#>>'{suppression_flags,exclude_from_recall}'), 'false') <> 'true'
            AND coalesce(lower(seed_data#>>'{derived,recall,suppression_flags,exclude_from_recall}'), 'false') <> 'true'
            AND ${EXTERNAL_SEED_RECALL_SQL_FIELDS.vertical} = $3
          ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
          LIMIT $4
        `;
        const res = await query(sql, stageParams);
        return { rail, rawRows: Array.isArray(res?.rows) ? res.rows : [] };
      }),
    );

    for (const { rail, rawRows } of stageResults) {
      appendRows(rawRows, 'vertical', rail.value, primaryToolScope, rail.quota);
      if (rows.length >= safeLimit) break;
    }
  };
  // One query per axis, not one per (value × tool_scope).
  //
  // 2026-08-17: this ladder used to await a separate statement for every
  // (value, tool_scope) pair — 6 verticals + 33 categories against 2 tool
  // scopes. Each statement costs ~700ms (the serving-gate EXISTS join plus a
  // JSON category extraction, neither of which is indexable here), and the
  // ladder only advances while `rows.length < minimumRowsForServing`. On the
  // real corpus that floor is never reached, so EVERY browse request ran the
  // full 84-statement sweep and took ~56s to return 9 products. The public
  // /products grid aborts at 15s, so the whole page rendered "No products
  // found" while the feed was in fact healthy.
  //
  // The batched form issues the identical predicate once with `= ANY(...)` and
  // reproduces the loop's priority order in SQL: `array_position` over the
  // value array is the outer loop, over the tool-scope array the inner one, and
  // the per-row tiebreak is unchanged. The old inner LIMIT was always
  // `safeLimit - rows.length` (these callers pass no `maxRows`, so the stage
  // quota degenerated to `safeLimit`), which is exactly the batched LIMIT.
  const runIndexedLadder = async ({ axis, values, sqlField, score }) => {
    const normalizedValues = uniqStrings(
      (Array.isArray(values) ? values : [])
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean),
      64,
    );
    if (normalizedValues.length <= 0 || rows.length >= safeLimit) return;
    const scopedTools = toolScopeValues.length > 0 ? toolScopeValues : ['*', 'creator_agents'];
    const stageParams = [market, scopedTools, normalizedValues];
    let sql = `
      SELECT
        ${selectSql},
        ${Number(score || 0)}::int AS match_score,
        '${stage}'::text AS match_stage,
        ${sqlField} AS ladder_match_value,
        tool AS ladder_tool_scope
      FROM external_product_seeds
      WHERE status = 'active'
        AND ${buildDiscoveryAttachedSeedServingExistsSql('external_product_seeds')}
        AND market = $1
        AND tool = ANY($2::text[])
        AND coalesce(lower(seed_data#>>'{suppression_flags,exclude_from_recall}'), 'false') <> 'true'
        AND coalesce(lower(seed_data#>>'{derived,recall,suppression_flags,exclude_from_recall}'), 'false') <> 'true'
        AND ${sqlField} = ANY($3::text[])
    `;
    if (seenSqlIds.size > 0) {
      stageParams.push(Array.from(seenSqlIds));
      sql += `
        AND id <> ALL($${stageParams.length}::bigint[])
      `;
    }
    stageParams.push(Math.max(1, safeLimit - rows.length));
    sql += `
      ORDER BY
        array_position($3::text[], ${sqlField}) ASC,
        array_position($2::text[], tool) ASC,
        updated_at DESC NULLS LAST,
        created_at DESC NULLS LAST,
        id DESC
      LIMIT $${stageParams.length}
    `;
    const res = await query(sql, stageParams);
    const fetchedRows = Array.isArray(res?.rows) ? res.rows : [];

    // Preserve the per-(value, tool_scope) stage metrics the sequential ladder
    // emitted. Groups the batch returned nothing for are simply absent rather
    // than reported as an attempted zero-row stage.
    const groups = new Map();
    for (const row of fetchedRows) {
      const groupValue = String(row?.ladder_match_value || '').trim().toLowerCase();
      const groupToolScope = String(row?.ladder_tool_scope || '').trim() || '*';
      const groupKey = `${groupValue}\u0000${groupToolScope}`;
      if (!groups.has(groupKey)) {
        groups.set(groupKey, { value: groupValue, toolScope: groupToolScope, rows: [] });
      }
      groups.get(groupKey).rows.push(row);
    }
    for (const group of groups.values()) {
      if (rows.length >= safeLimit) break;
      appendRows(group.rows, axis, group.value, group.toolScope, safeLimit);
    }
  };

  await runBalancedVerticalMixStage();
  if (rows.length < minimumRowsForServing) {
    await runIndexedLadder({
      axis: 'vertical',
      values: DISCOVERY_GENERIC_BROWSE_EXTERNAL_SEED_VERTICALS,
      sqlField: EXTERNAL_SEED_RECALL_SQL_FIELDS.vertical,
      score: 58,
    });
  }
  if (rows.length < minimumRowsForServing) {
    await runIndexedLadder({
      axis: 'category',
      values: DISCOVERY_GENERIC_BROWSE_EXTERNAL_SEED_CATEGORIES,
      sqlField: DISCOVERY_EXTERNAL_SEED_INDEXED_RECALL_CATEGORY_SQL,
      score: 52,
    });
  }

  const products = annotateProviderProducts(
    productProvider,
    rows.map((row) => buildExternalSeedBrandSearchProduct(row)).filter(Boolean),
  );
  recordDiscoveryRecallStep({
    surface: request?.surface,
    step: stepName,
    status: 'success',
    latencyMs: Date.now() - stepStartedAt,
    cacheHit: false,
  });
  return {
    products,
    recallSummary: [
      buildDiscoveryProviderStepSummary({
        provider,
        label,
        query: recallTerms?.phrases?.join(' | ') || stage,
        limit: safeLimit,
        returned: products.length,
        status: 200,
        latencyMs: Date.now() - stepStartedAt,
        market,
        marketSource: marketConfig?.source,
        externalSeedToolScopes: toolScopeValues,
        externalSeedStageCounts,
        externalSeedRawCount,
        externalSeedQualifiedCount: rows.length,
        externalSeedFilteredCompoundCount: 0,
        externalSeedFilteredQueryTextCount: 0,
      }),
    ],
  };
}

function normalizeDiscoveryExactTitleSqlText(value) {
  return normalizeResolverLookupText(value);
}

function buildDiscoveryExactTitleSqlNormalizationExpr(sourceExpr) {
  const expr = String(sourceExpr || '').trim();
  if (!expr) {
    return "''";
  }
  return [
    'lower(trim(',
    "regexp_replace(",
    "regexp_replace(",
    "regexp_replace(",
    "regexp_replace(",
    `regexp_replace(coalesce(${expr}, ''), E'[＋+]', ' plus ', 'g'),`,
    "E'[%％]', ' percent ', 'g'),",
    "E'&', ' and ', 'g'),",
    "E'[^[:alnum:]]+', ' ', 'g'),",
    "E'\\\\s+', ' ', 'g')",
    '))',
  ].join(' ');
}

function buildDiscoveryExactTitleLookupVariants(queryText) {
  const rawQuery = String(queryText || '').trim();
  const rawNormalizedQuery = normalizeDiscoveryExactTitleSqlText(queryText);
  const normalizedQuery = normalizeResolverLookupText(queryText);
  const brandDetection = detectBrandEntities(rawQuery, { candidateProducts: [] });
  const brandVariants = buildBrandQueryVariants(rawQuery, brandDetection?.brands || []);
  const rawVariants = [];
  const normalizedVariants = [];
  const seenRaw = new Set();
  const seenNormalized = new Set();

  const pushVariant = (rawValue, normalizedValue) => {
    const rawNormalizedValue = normalizeDiscoveryExactTitleSqlText(rawValue);
    const resolverNormalizedValue = normalizeResolverLookupText(normalizedValue || rawValue);
    if (rawNormalizedValue && !seenRaw.has(rawNormalizedValue)) {
      seenRaw.add(rawNormalizedValue);
      rawVariants.push(rawNormalizedValue);
    }
    if (resolverNormalizedValue && !seenNormalized.has(resolverNormalizedValue)) {
      seenNormalized.add(resolverNormalizedValue);
      normalizedVariants.push(resolverNormalizedValue);
    }
  };

  pushVariant(rawQuery, queryText);

  for (const brandVariant of brandVariants) {
    const rawBrandVariant = normalizeDiscoveryExactTitleSqlText(brandVariant);
    const normalizedBrandVariant = normalizeResolverLookupText(brandVariant);

    if (rawNormalizedQuery && rawBrandVariant && rawNormalizedQuery.startsWith(`${rawBrandVariant} `)) {
      pushVariant(rawNormalizedQuery.slice(rawBrandVariant.length).trim());
    }
    if (
      normalizedQuery &&
      normalizedBrandVariant &&
      normalizedQuery.startsWith(`${normalizedBrandVariant} `)
    ) {
      pushVariant(
        normalizedQuery.slice(normalizedBrandVariant.length).trim(),
        normalizedQuery.slice(normalizedBrandVariant.length).trim(),
      );
    }
  }

  const rawQueryTokens = rawNormalizedQuery.split(/\s+/).filter(Boolean);
  for (const prefixLength of [1, 2]) {
    if (rawQueryTokens.length - prefixLength < 3) continue;
    const candidateTokens = rawQueryTokens.slice(prefixLength);
    const hasFormFactor = candidateTokens.some((token) =>
      DISCOVERY_EXACT_TITLE_FORM_FACTOR_TOKENS.has(String(token || '').toLowerCase()),
    );
    if (!hasFormFactor) continue;
    const informativeTokens = candidateTokens.filter((token) => {
      const normalizedToken = String(token || '').trim().toLowerCase();
      return (
        normalizedToken &&
        !DISCOVERY_EXACT_TITLE_GENERIC_TOKENS.has(normalizedToken) &&
        normalizedToken.length >= 3
      );
    });
    if (informativeTokens.length < 2) continue;
    pushVariant(candidateTokens.join(' '), candidateTokens.join(' '));
  }

  return {
    rawVariants,
    normalizedVariants,
    rawPrefixPatterns: rawVariants.map((value) => `${value} %`),
  };
}

function shouldUseDiscoveryExternalSeedExactTitleFastpath(request, profile) {
  void profile;
  if (request?.surface !== 'browse_products') return false;
  const rawQuery = String(request?.query?.text || '').trim();
  if (!rawQuery || rawQuery.length > 96) return false;
  if (/[?？]/.test(rawQuery)) return false;

  const loweredQuery = rawQuery.toLowerCase();
  if (
    /推荐|best|for\s|适合|怎么|如何|教程|guide|tips|budget|under\s|above\s|at least|gift|礼物|清单|what to buy|need to buy|checklist/i.test(
      loweredQuery,
    )
  ) {
    return false;
  }

  const normalizedQuery = normalizeResolverLookupText(rawQuery);
  const queryTokens = tokenizeResolverLookupQuery(normalizedQuery);
  if (queryTokens.length < 3 || queryTokens.length > 8) return false;

  const hasFormFactor = queryTokens.some((token) =>
    DISCOVERY_EXACT_TITLE_FORM_FACTOR_TOKENS.has(String(token || '').toLowerCase()),
  );
  if (!hasFormFactor) return false;

  const informativeTokens = queryTokens.filter((token) => {
    const normalizedToken = String(token || '').trim().toLowerCase();
    return (
      normalizedToken &&
      !DISCOVERY_EXACT_TITLE_GENERIC_TOKENS.has(normalizedToken) &&
      normalizedToken.length >= 3
    );
  });
  if (!informativeTokens.length) return false;

  const hasStrongTitleSignal =
    /[-/+]/.test(rawQuery) ||
    /\d/.test(rawQuery) ||
    ((rawQuery.match(/\b[A-Z][A-Za-z0-9'’+-]*\b/g) || []).length >= 2);
  return hasStrongTitleSignal ? informativeTokens.length >= 1 : informativeTokens.length >= 2;
}

function getDiscoveryExternalSeedExactTitleMatchRank(product, normalizedVariants = []) {
  const variants = (Array.isArray(normalizedVariants) ? normalizedVariants : []).filter(Boolean);
  if (!variants.length || !product || typeof product !== 'object') return Number.POSITIVE_INFINITY;

  const candidateTitles = [
    product?.title,
    product?.name,
    product?.title && product?.brand ? `${product.brand} ${product.title}` : '',
    product?.name && product?.brand ? `${product.brand} ${product.name}` : '',
  ]
    .map((value) => normalizeResolverLookupText(value))
    .filter(Boolean);
  if (!candidateTitles.length) return Number.POSITIVE_INFINITY;

  let bestRank = Number.POSITIVE_INFINITY;
  for (const candidateTitle of candidateTitles) {
    for (const variant of variants) {
      if (candidateTitle === variant) bestRank = Math.min(bestRank, 0);
      else if (candidateTitle.startsWith(`${variant} `)) bestRank = Math.min(bestRank, 1);
      else if (candidateTitle.includes(variant)) bestRank = Math.min(bestRank, 2);
    }
  }
  return bestRank;
}

async function fetchExternalSeedExactTitleCandidates({
  request,
  profile,
  limit = MAX_CANDIDATE_FETCH,
} = {}) {
  void profile;
  const provider = 'external_seeds';
  const stepStartedAt = Date.now();
  const safeLimit = clampInt(limit, Math.max(limit, 24), 12, MAX_CANDIDATE_FETCH);
  const queryText = String(request?.query?.text || '').trim();
  const marketConfig = resolveDiscoveryExternalSeedMarketConfig();
  const market = marketConfig.market;
  const tool = 'creator_agents';

  if (!process.env.DATABASE_URL) {
    return null;
  }
  if (!shouldUseDiscoveryExternalSeedExactTitleFastpath(request, profile)) {
    return null;
  }

  const lookupVariants = buildDiscoveryExactTitleLookupVariants(queryText);
  if (!lookupVariants.rawVariants.length || !lookupVariants.normalizedVariants.length) {
    return null;
  }

  const titleExpr = buildDiscoveryExactTitleSqlNormalizationExpr('title');
  const snapshotTitleExpr = buildDiscoveryExactTitleSqlNormalizationExpr(
    "seed_data->'snapshot'->>'title'",
  );
  const retrievalTitleExpr = buildDiscoveryExactTitleSqlNormalizationExpr(
    "seed_data->'derived'->'recall'->>'retrieval_title'",
  );

  try {
    const res = await query(
      `
        SELECT
          id,
          external_product_id,
          destination_url,
          canonical_url,
          domain,
          title,
          image_url,
          price_amount,
          price_currency,
          availability,
          seed_data,
          updated_at,
          created_at,
          CASE
            WHEN ${titleExpr} = ANY($3::text[])
              OR ${snapshotTitleExpr} = ANY($3::text[])
              OR ${retrievalTitleExpr} = ANY($3::text[])
            THEN 0
            WHEN ${titleExpr} LIKE ANY($4::text[])
              OR ${snapshotTitleExpr} LIKE ANY($4::text[])
              OR ${retrievalTitleExpr} LIKE ANY($4::text[])
            THEN 1
            ELSE 2
          END AS exact_match_rank
        FROM external_product_seeds
        WHERE status = 'active'
          AND ${buildDiscoveryAttachedSeedServingExistsSql('external_product_seeds')}
          AND market = $1
          AND (tool = '*' OR tool = $2)
          AND (
            ${titleExpr} = ANY($3::text[])
            OR ${snapshotTitleExpr} = ANY($3::text[])
            OR ${retrievalTitleExpr} = ANY($3::text[])
            OR ${titleExpr} LIKE ANY($4::text[])
            OR ${snapshotTitleExpr} LIKE ANY($4::text[])
            OR ${retrievalTitleExpr} LIKE ANY($4::text[])
          )
        ORDER BY exact_match_rank ASC, updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
        LIMIT $5
      `,
      [market, tool, lookupVariants.rawVariants, lookupVariants.rawPrefixPatterns, safeLimit],
    );

    const products = annotateProviderProducts(
      provider,
      (res.rows || [])
        .map((row) => buildExternalSeedProduct(row, { matchSource: 'exact_title' }))
        .filter(Boolean),
    )
      .map((product) => ({
        product,
        matchRank: getDiscoveryExternalSeedExactTitleMatchRank(
          product,
          lookupVariants.normalizedVariants,
        ),
      }))
      .filter((entry) => Number.isFinite(entry.matchRank))
      .sort((a, b) => {
        if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
        const aTitle = String(a.product?.title || '').trim();
        const bTitle = String(b.product?.title || '').trim();
        return aTitle.localeCompare(bTitle);
      })
      .map((entry) => entry.product);

    if (products.length <= 0) return null;

    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: 'external_seed_exact_title_pool',
      status: 'success',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products,
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label: 'external_seed_exact_title_pool',
          query: lookupVariants.rawVariants.join(' | '),
          limit: safeLimit,
          returned: products.length,
          status: 200,
          latencyMs: Date.now() - stepStartedAt,
          market,
          marketSource: marketConfig.source,
        }),
      ],
    };
  } catch (err) {
    return null;
  }
}

async function fetchBeautyInterestExternalSeedFastpathCandidates({
  request,
  profile,
  queries = [],
  limit = MAX_CANDIDATE_FETCH,
  fetchFn = null,
  providerName = 'external_seeds',
  productProvider = 'beauty_interest_mainline',
  stepName = 'beauty_interest_mainline',
  label = 'beauty_interest_mainline',
} = {}) {
  const provider = String(providerName || 'external_seeds').trim() || 'external_seeds';
  const stepStartedAt = Date.now();
  const safeLimit = clampInt(limit, Math.max(limit, 24), 12, getDiscoveryCandidateFetchCap(request));
  const recallTerms = buildBeautyInterestRecallTerms(request, profile, queries);
  const marketConfig = resolveDiscoveryExternalSeedMarketConfig();
  const market = marketConfig.market;
  const tool = 'creator_agents';
  const toolScopes = resolveDiscoveryExternalSeedToolScopes(request, tool);

  if (typeof fetchFn === 'function') {
    try {
      const products = annotateProviderProducts(
        productProvider,
        await fetchFn({ request, profile, queries: recallTerms.phrases, limit: safeLimit }),
      );
      recordDiscoveryRecallStep({
        surface: request?.surface,
        step: stepName,
        status: 'success',
        latencyMs: Date.now() - stepStartedAt,
        cacheHit: false,
      });
      return {
        products,
        recallSummary: [
          buildDiscoveryProviderStepSummary({
            provider,
            label,
            query: recallTerms.phrases.join(' | '),
            limit: safeLimit,
            returned: products.length,
            status: 200,
            latencyMs: Date.now() - stepStartedAt,
            market,
            marketSource: marketConfig.source,
          }),
        ],
      };
    } catch (err) {
      const failureReason = classifyDiscoveryQueryError(err);
      recordDiscoveryRecallStep({
        surface: request?.surface,
        step: stepName,
        status: failureReason,
        latencyMs: Date.now() - stepStartedAt,
        cacheHit: false,
      });
      return {
        products: [],
        recallSummary: [
          buildDiscoveryProviderStepSummary({
            provider,
            label,
            query: recallTerms.phrases.join(' | '),
            limit: safeLimit,
            returned: 0,
            status: null,
            latencyMs: Date.now() - stepStartedAt,
            failureReason,
            market,
            marketSource: marketConfig.source,
            error: err?.message || String(err),
          }),
        ],
      };
    }
  }

  if (!process.env.DATABASE_URL) {
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: stepName,
      status: 'skipped',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label,
          query: recallTerms.phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          market,
          marketSource: marketConfig.source,
          skipped: true,
          skipReason: 'missing_database',
        }),
      ],
    };
  }

  const providerDatabaseState = await getDiscoveryProviderDatabaseState(productProvider);
  if (providerDatabaseState && providerDatabaseState.ready !== true) {
    const failureReason = providerDatabaseState.code || 'schema_missing';
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: stepName,
      status: failureReason === 'schema_missing' ? 'schema_missing' : 'error',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label,
          query: recallTerms.phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          skipped: failureReason === 'schema_missing',
          skipReason: failureReason === 'schema_missing' ? 'schema_missing' : undefined,
          failureReason,
          market,
          marketSource: marketConfig.source,
          warningCodes: providerDatabaseState?.warnings,
          error: providerDatabaseState?.error,
        }),
      ],
    };
  }

  const selectSql = buildBeautyInterestSeedSelect();
  const genericBrowseServingResult = await fetchGenericBrowseExternalSeedServingCandidates({
    request,
    profile,
    provider,
    productProvider,
    stepName,
    label,
    recallTerms,
    safeLimit,
    marketConfig,
    toolScopes,
    selectSql,
    stepStartedAt,
  });
  if (genericBrowseServingResult) return genericBrowseServingResult;

  const baseWhereSql = `
    status = 'active'
      AND ${buildDiscoveryAttachedSeedServingExistsSql('external_product_seeds')}
      AND market = $1
      AND tool = $2
  `;
  const explicitQueryScopedRecall = isExplicitQueryScopedBrowseRequest(request);
  const compoundIntent = explicitQueryScopedRecall ? recallTerms.compoundIntent : null;
  const explicitStageQueryCap = resolveExplicitBrowseStageQueryCap(request, safeLimit, {
    compoundIntent,
  });
  const stageDefinitions = compoundIntent
    ? buildCompoundBeautySeedStageDefinitions(recallTerms, safeLimit, { request })
    : [];
  const skipBroadStructuredStages = shouldSkipBroadStructuredSeedStagesForExplicitQuery(
    request,
    recallTerms,
  );
  const skipExplicitCategoryStage = shouldSkipExplicitCategorySeedStage(request, recallTerms);
  const skipExplicitVerticalStage = shouldSkipExplicitVerticalSeedStage(request, recallTerms);
  const useExactPhraseTextUnionStage = shouldUseExactPhraseTextUnionSeedStage(request, recallTerms);
  const exactPhraseTextUnionPatterns = useExactPhraseTextUnionStage
    ? resolveExactPhraseTextUnionPatterns(request, recallTerms)
    : [];
  const exactPhraseTextUnionFieldLabels = useExactPhraseTextUnionStage
    ? resolveExactPhraseTextUnionFieldLabels(request, recallTerms)
    : [];
  const indexedCategoryHeadTerms = resolveExplicitIndexedCategoryHeadTerms(request, recallTerms);
  if (!compoundIntent) {
    if (indexedCategoryHeadTerms.length > 0) {
      stageDefinitions.push({
        score: 56,
        stage: 'recall_indexed_category_head',
        cap: explicitStageQueryCap,
        buildWhereSql: (stageBind) =>
          `${DISCOVERY_EXTERNAL_SEED_INDEXED_RECALL_CATEGORY_SQL} = ANY(${stageBind(indexedCategoryHeadTerms)}::text[])`,
      });
    }

    if (recallTerms.patterns.length > 0) {
      if (useExactPhraseTextUnionStage) {
        const exactPhraseFieldStages = buildExactPhraseTextFieldStageDefinitions({
          patterns: exactPhraseTextUnionPatterns,
          fieldLabels: exactPhraseTextUnionFieldLabels,
          cap: explicitStageQueryCap,
        });
        if (exactPhraseFieldStages.length > 0) {
          stageDefinitions.push(...exactPhraseFieldStages);
        } else {
          stageDefinitions.push({
            score: 46,
            stage: 'recall_exact_text_union',
            cap: explicitStageQueryCap,
            buildSql: ({ stageBind, cap, seenSqlIds }) =>
              buildExactPhraseTextUnionSeedStageSql({
                stageBind,
                selectSql,
                baseWhereSql,
                stage: 'recall_exact_text_union',
                patterns: exactPhraseTextUnionPatterns,
                cap,
                excludedIds: Array.from(seenSqlIds || []),
                fieldLabels: exactPhraseTextUnionFieldLabels,
              }),
          });
        }
      } else {
        stageDefinitions.push({
          score: 48,
          stage: 'recall_title',
          cap: explicitStageQueryCap,
          buildWhereSql: (stageBind) =>
            `${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalTitle} LIKE ANY(${stageBind(recallTerms.patterns)}::text[])`,
        });
        if (explicitQueryScopedRecall) {
          stageDefinitions.push({
            score: 42,
            stage: 'recall_summary',
            cap: explicitStageQueryCap,
            buildWhereSql: (stageBind) =>
              `${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalSummary} LIKE ANY(${stageBind(recallTerms.patterns)}::text[])`,
          });
        }
        stageDefinitions.push({
          score: 40,
          stage: 'recall_tokens',
          cap: explicitStageQueryCap,
          buildWhereSql: (stageBind) => {
            const patternBind = stageBind(recallTerms.patterns);
            return `(
              ${EXTERNAL_SEED_RECALL_SQL_FIELDS.ingredientTokens} LIKE ANY(${patternBind}::text[])
              OR ${EXTERNAL_SEED_RECALL_SQL_FIELDS.aliasTokens} LIKE ANY(${patternBind}::text[])
            )`;
          },
        });
      }
    }

    if (recallTerms.categoryTerms.length > 0 && !skipBroadStructuredStages && !skipExplicitCategoryStage) {
      stageDefinitions.push({
        score: 36,
        stage: 'recall_category',
        cap: explicitStageQueryCap,
        buildWhereSql: (stageBind) =>
          `${EXTERNAL_SEED_RECALL_SQL_FIELDS.category} = ANY(${stageBind(recallTerms.categoryTerms)}::text[])`,
      });
    }

    if (recallTerms.verticalTerms.length > 0 && !skipBroadStructuredStages && !skipExplicitVerticalStage) {
      stageDefinitions.push({
        score: 18,
        stage: 'recall_vertical',
        cap: Math.min(explicitStageQueryCap, Math.max(safeLimit, 36)),
        buildWhereSql: (stageBind) =>
          `${EXTERNAL_SEED_RECALL_SQL_FIELDS.vertical} = ANY(${stageBind(recallTerms.verticalTerms)}::text[])`,
      });
    }
  }

  const shouldRunSummaryFallback =
    recallTerms.patterns.length > 0 && !explicitQueryScopedRecall && !isGenericNoSignalDiscoveryRequest(request, profile);
  if (stageDefinitions.length === 0 && !shouldRunSummaryFallback) {
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: stepName,
      status: 'skipped',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label,
          query: recallTerms.phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          failureReason: 'empty_recall_terms',
          market,
          marketSource: marketConfig.source,
          skipped: true,
          skipReason: 'empty_recall_terms',
        }),
      ],
    };
  }

  try {
    const stagedRows = [];
    const seenRowKeys = new Set();
    const seenSqlIds = new Set();
    const externalSeedStageCounts = [];
    let externalSeedRawCount = 0;
    let externalSeedFilteredCompoundCount = 0;
    let externalSeedFilteredQueryTextCount = 0;
    const baseSummaryThreshold =
      request?.surface === 'browse_products' && isGenericNoSignalDiscoveryRequest(request, profile)
        ? safeLimit
        : Math.min(safeLimit, Math.max(4, getPrimaryPathEnoughThreshold(request)));
    const requestedLimit = Math.max(1, Number(request?.limit || 0) || 12);
    const cursorQualifiedTarget = resolveExplicitBrowseCursorQualifiedTarget(request, safeLimit);
    const explicitQueryMainlineThreshold =
      explicitQueryScopedRecall && !compoundIntent
        ? resolveExplicitQueryExternalSeedMainlineAcceptThreshold(request, safeLimit)
        : baseSummaryThreshold;
    const explicitQueryStageStopThreshold =
      explicitQueryScopedRecall && !compoundIntent
        ? Math.max(baseSummaryThreshold, explicitQueryMainlineThreshold)
        : explicitQueryMainlineThreshold;
    const summaryThreshold = Math.min(
      safeLimit,
      Math.max(explicitQueryStageStopThreshold, cursorQualifiedTarget),
    );
    const qualifiedTarget = compoundIntent
      ? Math.min(safeLimit, Math.max(requestedLimit * 2, 24, cursorQualifiedTarget))
      : summaryThreshold;
    let explicitNarrowTitleStageSatisfied = false;
    let explicitExactIntentHeadStageSatisfied = false;
    const explicitExactIntentHeadStopThreshold = resolveExplicitExactIntentHeadStopThreshold(
      request,
      recallTerms,
    );
    const shouldStopStages = () =>
      explicitNarrowTitleStageSatisfied ||
      explicitExactIntentHeadStageSatisfied ||
      stagedRows.length >= (compoundIntent ? qualifiedTarget : summaryThreshold);
    const appendRows = (rows = [], stage = 'unknown', toolScope = '*') => {
      const metrics = {
        stage,
        tool_scope: String(toolScope || '').trim() || '*',
        raw_rows: Array.isArray(rows) ? rows.length : 0,
        compound_qualified_rows: 0,
        query_qualified_rows: 0,
        deduped_rows: 0,
        final_eligible_rows: stagedRows.length,
      };
      externalSeedRawCount += metrics.raw_rows;
      for (const row of Array.isArray(rows) ? rows : []) {
        if (compoundIntent || explicitQueryScopedRecall) {
          const product = buildExternalSeedBrandSearchProduct(row);
          const normalized = product
            ? normalizeCandidateProduct(
                {
                  ...product,
                  __discovery_provider: productProvider,
                },
                stagedRows.length,
              )
            : null;
          if (!normalized) {
            externalSeedFilteredQueryTextCount += 1;
            continue;
          }
          if (compoundIntent && !matchesBeautyCompoundQueryIntent(normalized, compoundIntent)) {
            externalSeedFilteredCompoundCount += 1;
            externalSeedFilteredQueryTextCount += 1;
            continue;
          }
          const exactPhraseStructuredMatch =
            !compoundIntent &&
            stage === 'recall_indexed_category_head' &&
            matchesExplicitExactPhraseStructuredCandidate(normalized, request, recallTerms);
          const exactPhraseTextQueryMatch =
            !compoundIntent &&
            matchesExplicitExactPhraseTextQueryCandidate(normalized, request, recallTerms);
          if (
            !compoundIntent &&
            !exactPhraseStructuredMatch &&
            !exactPhraseTextQueryMatch &&
            !matchesQueryTextCandidate(normalized, request?.query?.text)
          ) {
            externalSeedFilteredQueryTextCount += 1;
            continue;
          }
          metrics.compound_qualified_rows += 1;
          metrics.query_qualified_rows += 1;
        } else {
          metrics.compound_qualified_rows += 1;
          metrics.query_qualified_rows += 1;
        }
        const rowKey = buildDiscoverySeedStageRowKey(row);
        if (!rowKey || seenRowKeys.has(rowKey)) continue;
        seenRowKeys.add(rowKey);
        const sqlId = buildDiscoverySeedStageSqlId(row);
        if (sqlId) seenSqlIds.add(sqlId);
        stagedRows.push(row);
        metrics.deduped_rows += 1;
        if (stagedRows.length >= safeLimit) break;
      }
      metrics.final_eligible_rows = stagedRows.length;
      externalSeedStageCounts.push(metrics);
      if (!compoundIntent && skipBroadStructuredStages && stage === 'recall_title' && stagedRows.length > 0) {
        explicitNarrowTitleStageSatisfied = true;
      }
      if (
        !compoundIntent &&
        stage === 'recall_indexed_category_head' &&
        Number.isFinite(explicitExactIntentHeadStopThreshold) &&
        stagedRows.length >= explicitExactIntentHeadStopThreshold
      ) {
        explicitExactIntentHeadStageSatisfied = true;
      }
    };
    const runStage = async ({ buildWhereSql, buildSql, score, stage, cap }) => {
      if (
        typeof buildWhereSql !== 'function' &&
        typeof buildSql !== 'function'
      ) {
        return;
      }
      if (stagedRows.length >= safeLimit || shouldStopStages()) return;
      for (const toolScope of toolScopes) {
        if (stagedRows.length >= safeLimit || shouldStopStages()) break;
        const stageParams = [market, toolScope];
        const stageBind = (value) => {
          stageParams.push(value);
          return `$${stageParams.length}`;
        };
        const resolvedCap = clampInt(cap, safeLimit, 12, Math.max(safeLimit, cap));
        let sql = '';
        if (typeof buildSql === 'function') {
          sql = buildSql({
            stageBind,
            stage,
            score,
            cap: resolvedCap,
            seenSqlIds,
            selectSql,
            baseWhereSql,
          });
          if (!sql) return;
        } else {
          const stageWhereSql = buildWhereSql(stageBind);
          if (!stageWhereSql) return;
          sql = `
            SELECT
              ${selectSql},
              ${Number(score || 0)}::int AS match_score,
              '${stage}'::text AS match_stage
            FROM external_product_seeds
            WHERE ${baseWhereSql}
              AND ${stageWhereSql}
          `;
          if (seenSqlIds.size > 0) {
            const excludedIdsBind = stageBind(Array.from(seenSqlIds));
            sql += `
              AND id <> ALL(${excludedIdsBind}::bigint[])
            `;
          }
          const limitBind = stageBind(resolvedCap);
          sql += `
            ORDER BY match_score DESC, updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
            LIMIT ${limitBind}
          `;
        }
        const res = await query(sql, stageParams);
        appendRows(Array.isArray(res?.rows) ? res.rows : [], stage, toolScope);
      }
    };

    for (const stageDefinition of stageDefinitions) {
      await runStage(stageDefinition);
      if (shouldStopStages()) break;
    }

    if (shouldRunSummaryFallback && stagedRows.length < summaryThreshold) {
      await runStage({
        score: 30,
        stage: 'recall_summary',
        cap: explicitStageQueryCap,
        buildWhereSql: (stageBind) =>
          `${EXTERNAL_SEED_RECALL_SQL_FIELDS.retrievalSummary} LIKE ANY(${stageBind(recallTerms.patterns)}::text[])`,
      });
    }

    const rows = stagedRows.slice(0, safeLimit);
    const products = annotateProviderProducts(
      productProvider,
      rows.map((row) => buildExternalSeedBrandSearchProduct(row)).filter(Boolean),
    );
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: stepName,
      status: 'success',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products,
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label,
          query: recallTerms.phrases.join(' | '),
          limit: safeLimit,
          returned: products.length,
          status: 200,
          latencyMs: Date.now() - stepStartedAt,
          market,
          marketSource: marketConfig.source,
          compoundIntent,
          externalSeedToolScopes: toolScopes,
          externalSeedStageCounts,
          externalSeedRawCount,
          externalSeedQualifiedCount: stagedRows.length,
          externalSeedFilteredCompoundCount,
          externalSeedFilteredQueryTextCount,
        }),
      ],
    };
  } catch (err) {
    recordDiscoveryRecallStep({
      surface: request?.surface,
      step: stepName,
      status: 'error',
      latencyMs: Date.now() - stepStartedAt,
      cacheHit: false,
    });
    return {
      products: [],
      recallSummary: [
        buildDiscoveryProviderStepSummary({
          provider,
          label,
          query: recallTerms.phrases.join(' | '),
          limit: safeLimit,
          returned: 0,
          status: null,
          latencyMs: Date.now() - stepStartedAt,
          market,
          marketSource: marketConfig.source,
          error: err?.message || String(err),
        }),
      ],
    };
  }
}

async function fetchBeautyInterestMainlineCandidates({
  request,
  profile,
  queries = [],
  limit = MAX_CANDIDATE_FETCH,
  fetchFn = null,
} = {}) {
  if (typeof fetchFn !== 'function') {
    return fetchBeautyInterestExternalSeedFastpathCandidates({
      request,
      profile,
      queries,
      limit,
    });
  }

  const result = await fetchExternalSeedCandidates({
    request,
    profile,
    queries,
    limit,
    fetchFn,
  });
  return {
    products: annotateProviderProducts('beauty_interest_mainline', result?.products || []),
    recallSummary: (Array.isArray(result?.recallSummary) ? result.recallSummary : []).map((step) => ({
      ...step,
      label: 'beauty_interest_mainline',
    })),
  };
}

function buildProviderBreakdown(results = []) {
  return DISCOVERY_PROVIDER_ORDER.map((provider) => {
    const result = (Array.isArray(results) ? results : []).find((entry) => entry?.provider === provider) || null;
    const recallSummary = Array.isArray(result?.recallSummary) ? result.recallSummary : [];
    const attempted = recallSummary.length > 0;
    const successfulSteps = recallSummary.filter((step) => Number(step?.status || 0) >= 200 && Number(step?.status || 0) < 300);
    const skipped = attempted && recallSummary.every((step) => step?.skipped === true);
    const latencyMs = recallSummary.reduce((sum, step) => sum + Math.max(0, Number(step?.latency_ms || 0)), 0);
    const skipReason = recallSummary.find((step) => typeof step?.skip_reason === 'string')?.skip_reason || null;
    // A step-level failure_reason should only surface as a provider-level
    // failure_reason when the provider actually failed - i.e. no step
    // succeeded. Otherwise the provider can be reported as `successful:
    // true, returned: N, failure_reason: timeout` simultaneously, which is
    // self-contradictory and trips the discovery smoke validator's
    // disallowed-failure-reason check on what is functionally a healthy
    // provider that just had one slow recall step.
    const stepFailureReason =
      recallSummary.find((step) => typeof step?.failure_reason === 'string')?.failure_reason || null;
    const skipReasonAsFailure =
      ['missing_database', 'schema_missing', 'query_error', 'budget_truncated', 'circuit_open'].includes(skipReason)
        ? skipReason
        : null;
    const failureReason = successfulSteps.length > 0
      ? skipReasonAsFailure
      : (stepFailureReason || skipReasonAsFailure);
    const eligibilityReason = recallSummary.find((step) =>
      step?.eligibility_reason === 'canonical_history_item_unavailable')?.eligibility_reason || null;
    let zeroRecallReason = null;
    if (attempted && !skipped && (Array.isArray(result?.products) ? result.products.length : 0) === 0) {
      if (recallSummary.some((step) => step?.truncated_by_budget === true)) {
        zeroRecallReason = 'budget_truncated';
      } else if (failureReason) {
        zeroRecallReason = failureReason;
      } else if (recallSummary.some((step) => step?.error)) {
        zeroRecallReason = 'provider_error';
      } else if (successfulSteps.length > 0) {
        zeroRecallReason = eligibilityReason || 'zero_products';
      } else {
        zeroRecallReason = 'unavailable';
      }
    }
    return {
      provider,
      attempted,
      successful: successfulSteps.length > 0,
      returned: Array.isArray(result?.products) ? result.products.length : 0,
      steps: recallSummary.length,
      skipped,
      latency_ms: latencyMs,
      ...(skipReason ? { skip_reason: skipReason } : {}),
      ...(failureReason ? { failure_reason: failureReason } : {}),
      ...(zeroRecallReason ? { zero_recall_reason: zeroRecallReason } : {}),
      ...(eligibilityReason ? { eligibility_reason: eligibilityReason } : {}),
    };
  });
}

function isHighQualityProviderCandidate(candidate, request, profile) {
  if (!candidate) return false;
  if (
    isExplicitQueryScopedBrowseRequest(request) &&
    resolveExplicitBeautyCompoundIntent(request?.query?.text) &&
    !matchesBeautyCompoundQueryIntent(candidate, resolveExplicitBeautyCompoundIntent(request?.query?.text))
  ) {
    return false;
  }

  if (request?.surface === 'home_hot_deals' && !profile?.hasInterestSignals) {
    return candidate.domain === 'beauty' && candidate.beautyBucket !== 'tools';
  }

  if (profile?.dominantDomain === 'beauty') {
    if (candidate.domain !== 'beauty') return false;
    if (profile?.preferredBeautyBucket && profile.preferredBeautyBucket !== 'tools') {
      return candidate.beautyBucket !== 'tools';
    }
    return true;
  }

  if (profile?.dominantDomain && profile.dominantDomain !== 'unknown') {
    return candidate.domain === profile.dominantDomain || candidate.domain === 'unknown';
  }

  return candidate.domain !== 'pet' && candidate.domain !== 'sleepwear';
}

function buildRecentViewKeySet(request) {
  return new Set(
    (Array.isArray(request?.context?.recent_views) ? request.context.recent_views : [])
      .map((view) => buildProductKey(view?.merchant_id, view?.product_id))
      .filter(Boolean),
  );
}

function countHighQualityProviderCandidates(products = [], { request, profile } = {}) {
  const viewedKeys = buildRecentViewKeySet(request);
  let count = 0;
  for (let idx = 0; idx < products.length; idx += 1) {
    const candidate = normalizeCandidateProduct(products[idx], idx);
    if (!candidate) continue;
    if (viewedKeys.has(candidate.key)) continue;
    if (isHighQualityProviderCandidate(candidate, request, profile)) count += 1;
  }
  return count;
}

function getProviderQualityThreshold(request) {
  if (request?.surface === 'browse_products') {
    return Math.min(Math.max((request?.page || 1) * (request?.limit || 0), request?.limit || 0), 12);
  }
  return Math.max(1, Math.min(request?.limit || 0, 6));
}

function getPrimaryPathEnoughThreshold(request) {
  const limit = Math.max(1, Number(request?.limit || 0) || 0);
  if (request?.surface === 'browse_products') {
    const page = Math.max(1, Number(request?.page || 0) || 1);
    return Math.max(limit, page * limit);
  }
  return limit;
}

function hasSufficientProviderCandidates(products = [], { request, profile, enoughThreshold, qualityThreshold } = {}) {
  return (
    Array.isArray(products) &&
    products.length >= Number(enoughThreshold || 0) &&
    countHighQualityProviderCandidates(products, { request, profile }) >= Number(qualityThreshold || 0)
  );
}

function resolveExplicitQueryInternalSkipEnoughThreshold(request, enoughThreshold) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return enoughThreshold;
  const requestedLimit = Math.max(1, Number(request?.limit || 0) || 12);
  const requestedPage = Math.max(1, Number(request?.page || 0) || 1);
  const currentPageNeed = requestedPage * requestedLimit;
  const bufferedNeed = currentPageNeed + Math.ceil(requestedLimit * 0.5);
  return Math.min(
    Number(enoughThreshold || bufferedNeed) || bufferedNeed,
    Math.max(requestedLimit, bufferedNeed),
  );
}

function resolveExplicitQueryExternalSeedMainlineAcceptThreshold(request, safeLimit) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return Number.POSITIVE_INFINITY;
  const fetchCap = Math.max(1, Number(safeLimit || 0) || getDiscoveryCandidateFetchCap(request));
  const requestedLimit = clampInt(request?.limit, 12, 1, 48);
  const exactIntentMainline = shouldUseExplicitExactIntentExternalSeedMainline(request, {
    compoundIntent: resolveExplicitBeautyCompoundIntent(request?.query?.text),
  });
  const minAcceptCount = exactIntentMainline
    ? resolveExplicitExactIntentBufferedTarget(request)
    : requestedLimit >= 8
      ? 8
      : requestedLimit;
  const cursorOffset = request?.cursor
    ? getDiscoveryCursorAbsoluteOffset(request.cursor, requestedLimit)
    : null;
  const page = Math.max(1, Number(request?.page || 0) || 1);
  const pageOffset =
    cursorOffset != null && Number.isFinite(cursorOffset)
      ? Math.max(0, cursorOffset)
      : (page - 1) * requestedLimit;
  return Math.min(fetchCap, Math.max(minAcceptCount, pageOffset + minAcceptCount));
}

function hasSufficientExplicitQueryExternalSeedMainline(products = [], { request, safeLimit } = {}) {
  if (!isExplicitQueryScopedBrowseRequest(request)) return false;
  const threshold = resolveExplicitQueryExternalSeedMainlineAcceptThreshold(request, safeLimit);
  return Array.isArray(products) && products.length >= threshold;
}

function resolvePublicBrowseUnderfilledReason(request, selectedCount = 0) {
  if (request?.surface !== 'browse_products') return null;
  if (!isExplicitQueryScopedBrowseRequest(request)) return null;
  const resolvedCount = Math.max(0, Number(selectedCount || 0) || 0);
  if (resolvedCount <= 0) return null;
  const requestedLimit = Math.max(1, Number(request?.limit || 0) || 12);
  if (resolvedCount >= requestedLimit) return null;
  return shouldUseExplicitExactIntentExternalSeedMainline(request, {
    compoundIntent: resolveExplicitBeautyCompoundIntent(request?.query?.text),
  })
    ? 'public_search_underfilled_exact_intent'
    : 'public_search_underfilled_unified_relevance';
}

function resolvePublicBrowseStrictEmptyReason(request, selectedCount = 0) {
  if (request?.surface !== 'browse_products') return null;
  if (!isExplicitQueryScopedBrowseRequest(request)) return null;
  const resolvedCount = Math.max(0, Number(selectedCount || 0) || 0);
  if (resolvedCount > 0) return null;
  return shouldUseExplicitExactIntentExternalSeedMainline(request, {
    compoundIntent: resolveExplicitBeautyCompoundIntent(request?.query?.text),
  })
    ? 'public_search_empty_exact_intent'
    : 'public_search_empty_unified_relevance';
}

function resolveExternalSeedProviderLimit(request, safeLimit) {
  const fetchCap = getDiscoveryCandidateFetchCap(request);
  const cappedSafeLimit = clampInt(safeLimit, fetchCap, 12, fetchCap);
  const compoundIntent = isExplicitQueryScopedBrowseRequest(request)
    ? resolveExplicitBeautyCompoundIntent(request?.query?.text)
    : null;
  if (compoundIntent) {
    const requestedLimit = Math.max(1, Number(request?.limit || 0) || 12);
    const page = Math.max(1, Number(request?.page || 0) || 1);
    const providerLimit = Math.max(
      page * requestedLimit + requestedLimit * 2,
      resolveExplicitBrowseCursorPrefetchNeed(request),
      120,
    );
    return Math.min(fetchCap, providerLimit);
  }
  if (request?.surface === 'browse_products') {
    const prefetchFloor = Math.min(resolveGenericBrowsePrefetchFloor(request), cappedSafeLimit);
    const explicitBrowseCursorPrefetch = resolveExplicitBrowseCursorPrefetchNeed(request);
    const browseNeed = Math.max(
      (request?.page || 1) * (request?.limit || 0) + (request?.limit || 0),
      prefetchFloor,
      explicitBrowseCursorPrefetch,
      18,
    );
    return clampInt(browseNeed, Math.min(cappedSafeLimit, 48), 12, cappedSafeLimit);
  }
  const homeNeed = Math.max((request?.limit || 0) * 3, 18);
  return clampInt(homeNeed, Math.min(cappedSafeLimit, 24), 12, Math.min(cappedSafeLimit, 30));
}

function buildExternalSeedProviderQueries(request, profile, queries = []) {
  const explicitQuery = getExplicitDiscoveryQueryText(request);
  if (explicitQuery && isExplicitQueryScopedBrowseRequest(request)) {
    return [explicitQuery];
  }
  const prioritized = prioritizeDiscoveryRecallQueries(queries);
  if (!prioritized.length) return [];
  if (!profile?.hasInterestSignals) return prioritized.slice(0, 2);
  if (profile?.dominantDomain === 'beauty') return prioritized.slice(0, 3);
  if (request?.surface === 'browse_products') return prioritized.slice(0, 3);
  return prioritized.slice(0, 2);
}

function shouldDeferInternalCatalogCandidate(candidate, profile) {
  return (
    profile?.hasInterestSignals === true &&
    profile?.dominantDomain === 'beauty' &&
    String(candidate?.provider || '').trim() === 'internal_catalog'
  );
}

async function loadCatalogCandidates({
  request = null,
  profile = null,
  limit = MAX_CANDIDATE_FETCH,
  providerOverrides = null,
  identityGraphRowsResolverFn = listLivePdpIdentityRowsForRefs,
  brandDirectPoolEmpty = false,
} = {}) {
  const safeLimit = clampInt(
    limit,
    resolveDiscoveryCandidateLimit(request),
    24,
    getDiscoveryCandidateFetchCap(request),
  );
  const providerQueries = buildDiscoveryProviderQueries(request, profile);
  const enoughThreshold = getRecallEnoughThreshold(request, safeLimit);
  const qualityThreshold = getProviderQualityThreshold(request);
  const primaryPathEnoughThreshold = getPrimaryPathEnoughThreshold(request);
  const providerResults = [];
  const mergedProducts = [];
  const seenKeys = new Set();
  const useBeautyInterestMainline = shouldUseBeautyInterestMainline(request, profile);
  const internalProviderLimit = Math.min(safeLimit, 72);
  const externalProviderLimit = resolveExternalSeedProviderLimit(request, safeLimit);
  const externalProviderQueries = buildExternalSeedProviderQueries(request, profile, providerQueries);
  let candidateSource = useBeautyInterestMainline ? 'beauty_interest_mainline' : 'multi_provider';
  let primaryPathUsed = useBeautyInterestMainline ? 'beauty_interest_mainline' : 'multi_provider';
  let fallbackTriggered = false;
  let fallbackReason = null;
  let externalSeedsProviderLoaded = false;
  const explicitQueryScoped = isExplicitQueryScopedBrowseRequest(request);
  const compoundIntent = explicitQueryScoped
    ? resolveExplicitBeautyCompoundIntent(request?.query?.text)
    : null;
  const explicitNarrowQueryMainline = shouldSkipBroadStructuredSeedStagesForExplicitQuery(request, {
    compoundIntent,
  });
  const explicitExactPhraseQueryMainline = Boolean(
    resolveExplicitExactBeautyPhraseHint(request, {
      compoundIntent,
    }),
  );

  const mergeProducts = (products = [], mergeLimit = safeLimit) => {
    for (const product of Array.isArray(products) ? products : []) {
      if (compoundIntent) {
        const normalized = normalizeCandidateProduct(product, mergedProducts.length);
        if (!normalized || !matchesBeautyCompoundQueryIntent(normalized, compoundIntent)) continue;
      }
      const key = buildDiscoveryProviderMergeKey(product);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      mergedProducts.push(product);
      if (mergedProducts.length >= mergeLimit) break;
    }
  };

  const getProviderLabel = (provider) => {
    if (provider === 'canonical_sig') return 'canonical_sig_browse';
    if (provider === 'beauty_interest_mainline') return 'beauty_interest_mainline';
    if (provider === 'products_search') return 'products_search_pool';
    if (provider === 'internal_catalog') return 'internal_catalog_pool';
    return 'external_seed_pool';
  };

  const buildProviderErrorResult = (provider, err) => ({
    provider,
    products: [],
    recallSummary: [
      buildDiscoveryProviderStepSummary({
        provider,
        label: getProviderLabel(provider),
        query: providerQueries.join(' | '),
        limit: safeLimit,
        returned: 0,
        status: null,
        latencyMs: 0,
        failureReason: classifyDiscoveryQueryError(err),
        error: err?.message || String(err),
      }),
    ],
  });

  const appendProviderResult = (result) => {
    if (!result || typeof result !== 'object') return;
    providerResults.push(result);
    mergeProducts(result.products);
  };

  const resolveIdentityAwareSufficiencyProducts = async (products = []) => {
    const normalized = [];
    for (let idx = 0; idx < (Array.isArray(products) ? products : []).length; idx += 1) {
      const candidate = normalizeCandidateProduct(products[idx], idx);
      if (candidate) normalized.push(candidate);
    }
    if (normalized.length < 1) return [];
    const deduped = await applyIdentityGraphDiscoveryDedupe(normalized, {
      request,
      identityGraphRowsResolverFn,
    });
    if (deduped?.stats?.error) return products;
    return (Array.isArray(deduped?.candidates) ? deduped.candidates : normalized)
      .map((candidate) => candidate?.raw)
      .filter(Boolean);
  };

  const fetchProductsSearchProviderResult = async () => {
    try {
      const searchResult = await loadProductsSearchCandidates({
        request,
        profile,
        limit: safeLimit,
      });
      return {
        provider: 'products_search',
        products: annotateProviderProducts('products_search', searchResult?.products || []),
        recallSummary: Array.isArray(searchResult?.recallSummary)
          ? searchResult.recallSummary.map((step) => ({ provider: 'products_search', ...step }))
          : [],
      };
    } catch (err) {
      return buildProviderErrorResult('products_search', err);
    }
  };

  async function loadExternalSeedProviderResult() {
    try {
      const externalResult = explicitQueryScoped
        ? await fetchBeautyInterestExternalSeedFastpathCandidates({
            request,
            profile,
            queries: externalProviderQueries,
            limit: externalProviderLimit,
            fetchFn: providerOverrides?.external_seeds || null,
            providerName: 'external_seeds',
            productProvider: 'external_seeds',
            stepName: 'external_seed_pool',
            label: 'external_seed_pool',
          })
        : await fetchExternalSeedCandidates({
            request,
            profile,
            queries: externalProviderQueries,
            limit: externalProviderLimit,
            fetchFn: providerOverrides?.external_seeds || null,
          });
      return {
        provider: 'external_seeds',
        products: externalResult.products,
        recallSummary: externalResult.recallSummary,
      };
    } catch (err) {
      return buildProviderErrorResult('external_seeds', err);
    }
  }

  async function fetchExternalSeedProviderResult() {
    appendProviderResult(await loadExternalSeedProviderResult());
    externalSeedsProviderLoaded = true;
  }

  const finalizeProviderResult = () => {
    const recallSummary = providerResults.flatMap((result) =>
      (Array.isArray(result?.recallSummary) ? result.recallSummary : []).map((step) => ({
        provider: result.provider,
        ...step,
      })),
    );
    const providerBreakdown = buildProviderBreakdown(providerResults);
    const successfulProviders = providerBreakdown.filter((entry) => entry.successful);
    const unavailableError = new DiscoveryCatalogUnavailableError(
      'Failed to load discovery candidates from discovery providers',
      {
        providerBreakdown,
        recallSummary,
        candidateSource,
        primaryPathUsed,
        fallbackTriggered,
        fallbackReason,
      },
    );

    if (successfulProviders.length <= 0) {
      if (shouldUseBrandDirectPoolInsteadOfGenericBrandExpansion(request)) {
        return {
          products: mergedProducts,
          recallSummary,
          providerBreakdown,
          candidateSource,
          primaryPathUsed,
          fallbackTriggered,
          fallbackReason,
          catalogUnavailableError: unavailableError,
        };
      }
      throw unavailableError;
    }

    return {
      products: mergedProducts,
      recallSummary,
      providerBreakdown,
      candidateSource,
      primaryPathUsed,
      fallbackTriggered,
      fallbackReason,
      catalogUnavailableError: null,
    };
  };

  const canonicalBrandQuery = await loadCanonicalBrandQueryPrimary({ request, profile });
  if (canonicalBrandQuery) {
    candidateSource = 'canonical_sig_explicit_brand';
    primaryPathUsed = 'canonical_sig_explicit_brand';
    providerResults.push(canonicalBrandQuery);
    mergeProducts(canonicalBrandQuery.products, 400);
    for (const provider of ['products_search', 'internal_catalog', 'external_seeds']) {
      providerResults.push(buildSkippedProviderResult(provider, {
        label: getProviderLabel(provider),
        query: providerQueries.join(' | '),
        limit: safeLimit,
        skipReason: 'canonical_sig_explicit_brand_primary_selected',
      }));
    }
    return finalizeProviderResult();
  }

  const canonicalHistory = await loadCanonicalHistoryPrimary({ request, profile, limit: safeLimit });
  const canonicalHistoryFailureReason = resolveCanonicalHistoryFailureReason(canonicalHistory);
  if (canonicalHistory && canonicalHistoryFailureReason && !canonicalHistory.recallSummary?.[0]?.database_stress) {
    // Personalization fails soft. When the history cannot personalize this page
    // (conflict, not public, ambiguous, unavailable, query error, item
    // unavailable, exhausted stored scope), the request is loaded by the SAME
    // code path as the identical request without history: canonical_sig, and
    // whatever that request itself falls back to when canonical_sig is empty or
    // below its threshold. The reason stays on the provider breakdown, the
    // recall summary and fallback_reason. A database stress failure (statement
    // timeout, pool exhaustion) is excluded above: it keeps the unavailable
    // outcome rather than adding a second heavy read to a struggling primary.
    return loadCanonicalHistoryColdFallback({
      request, providerOverrides, identityGraphRowsResolverFn, brandDirectPoolEmpty,
      historyResult: canonicalHistory, reason: canonicalHistoryFailureReason,
    });
  }
  if (canonicalHistory) {
    candidateSource = 'canonical_sig_personalized';
    primaryPathUsed = 'canonical_sig_personalized';
    providerResults.push(canonicalHistory);
    mergeProducts(canonicalHistory.products, request.surface === 'browse_products' ? 400 : safeLimit);
    for (const provider of ['products_search', 'internal_catalog', 'external_seeds']) {
      providerResults.push(buildSkippedProviderResult(provider, {
        label: getProviderLabel(provider), query: providerQueries.join(' | '), limit: safeLimit,
        skipReason: 'canonical_sig_personalized_primary_selected',
      }));
    }
    return finalizeProviderResult();
  }

  const exactTitlePrimaryResult = await fetchExternalSeedExactTitleCandidates({
    request,
    profile,
    limit: externalProviderLimit,
  });
  if (exactTitlePrimaryResult?.products?.length) {
    candidateSource = 'exact_title_primary';
    primaryPathUsed = 'exact_title_primary';
    providerResults.push({
      provider: 'external_seeds',
      products: exactTitlePrimaryResult.products,
      recallSummary: exactTitlePrimaryResult.recallSummary,
    });
    mergeProducts(exactTitlePrimaryResult.products);
    providerResults.push(
      buildSkippedProviderResult('products_search', {
        label: getProviderLabel('products_search'),
        query: providerQueries.join(' | '),
        limit: safeLimit,
        skipReason: 'exact_title_primary_used',
      }),
    );
    providerResults.push(
      buildSkippedProviderResult('internal_catalog', {
        label: getProviderLabel('internal_catalog'),
        query: providerQueries.join(' | '),
        limit: internalProviderLimit,
        skipReason: 'exact_title_primary_used',
      }),
    );
    return finalizeProviderResult();
  }

  if (useBeautyInterestMainline) {
    try {
      const beautyMainlineResult = await fetchBeautyInterestMainlineCandidates({
        request,
        profile,
        queries: externalProviderQueries,
        limit: externalProviderLimit,
        fetchFn: providerOverrides?.beauty_interest_mainline || providerOverrides?.external_seeds || null,
      });
      const normalizedBeautyMainlineResult = {
        provider: 'beauty_interest_mainline',
        products: beautyMainlineResult.products,
        recallSummary: beautyMainlineResult.recallSummary,
      };
      providerResults.push(normalizedBeautyMainlineResult);
      mergeProducts(normalizedBeautyMainlineResult.products);
    } catch (err) {
      providerResults.push(buildProviderErrorResult('beauty_interest_mainline', err));
    }

    const beautyMainlineSufficiencyProducts = await resolveIdentityAwareSufficiencyProducts(mergedProducts);
    const beautyMainlineEnough = hasSufficientProviderCandidates(beautyMainlineSufficiencyProducts, {
      request,
      profile,
      enoughThreshold: primaryPathEnoughThreshold,
      qualityThreshold,
    });
    if (beautyMainlineEnough) {
      providerResults.push(
        buildSkippedProviderResult('products_search', {
          label: getProviderLabel('products_search'),
          query: providerQueries.join(' | '),
          limit: safeLimit,
          skipReason: 'beauty_interest_mainline_sufficient',
        }),
      );
      providerResults.push(
        buildSkippedProviderResult('internal_catalog', {
          label: getProviderLabel('internal_catalog'),
          query: providerQueries.join(' | '),
          limit: internalProviderLimit,
          skipReason: 'beauty_interest_mainline_sufficient',
        }),
      );
      providerResults.push(
        buildSkippedProviderResult('external_seeds', {
          label: getProviderLabel('external_seeds'),
          query: externalProviderQueries.join(' | '),
          limit: externalProviderLimit,
          skipReason: 'beauty_interest_mainline_primary_used',
        }),
      );
      return finalizeProviderResult();
    }
    candidateSource = 'beauty_interest_mainline+multi_provider';
    fallbackTriggered = true;
    fallbackReason =
      mergedProducts.length > 0
        ? 'beauty_interest_mainline_insufficient'
        : 'beauty_interest_mainline_zero_recall';
  }

  const shouldUseNoSignalExternalSeedFastpath = isGenericNoSignalDiscoveryRequest(request, profile);
  if (shouldUseNoSignalExternalSeedFastpath) {
    // Main route: the canonical sig index. The external-seed lane below is the
    // fallback and is skipped entirely when the index already covers the page,
    // so a healthy catalog never pays for the seed ladder.
    if (browseUsesCanonicalSig()) {
      const canonicalSigStartedAt = Date.now();
      // null == index not readable yet (no DATABASE_URL / migrations pending).
      // A thrown error is a REAL failure and is recorded as one, so it can never
      // masquerade as a successful provider returning zero rows.
      let canonicalSigProducts = null;
      let canonicalSigFailed = false;
      try {
        canonicalSigProducts = await fetchCanonicalSigBrowseCandidates({
          limit: safeLimit,
          marketScope: resolveBuyerMarketOfferScope(request.buyer_market),
        });
      } catch (err) {
        canonicalSigFailed = true;
        providerResults.push(buildProviderErrorResult('canonical_sig', err));
      }

      if (!canonicalSigFailed && Array.isArray(canonicalSigProducts)) {
        // Recorded even at zero recall: a main route that was consulted and came
        // back empty is a different operational fact from one that never ran,
        // and the breakdown is how the cutover is watched.
        const annotated = annotateProviderProducts('canonical_sig', canonicalSigProducts);
        providerResults.push({
          provider: 'canonical_sig',
          products: annotated,
          recallSummary: [
            buildDiscoveryProviderStepSummary({
              provider: 'canonical_sig',
              label: getProviderLabel('canonical_sig'),
              query: 'canonical_sig_browse',
              limit: safeLimit,
              returned: annotated.length,
              status: 200,
              latencyMs: Date.now() - canonicalSigStartedAt,
            }),
          ],
        });
        if (annotated.length > 0) mergeProducts(annotated);
      }

      // Volume AND composition.
      //
      // `enoughThreshold` is the right VOLUME bar — measured, it is 48 at
      // browse p1/l24 where the beauty mainline's `primaryPathEnoughThreshold`
      // is 24, so copying that gate here (tried, reverted) halved it. But volume
      // alone is domain-BLIND, and this reader selects everything public in
      // agent_pdp_view with no domain filter, so `mergedProducts.length` happily
      // counts rows the cold-start curator is about to bury:
      // COLD_START_DEFERRED_DOMAINS is {pet, sleepwear, apparel} plus
      // beautyBucket 'tools', which scoreColdStartCandidateQuality penalises by
      // -0.85 to -1.7. 48 sig rows of which 40 are apparel would pass a count
      // gate and render a page of deferred rows.
      //
      // This lane skips `external_seeds`, which the seed lane's own gate never
      // does, so it has to clear the bars the seed lane itself would need to
      // stop — on BOTH surfaces, since neither subsumes the other:
      //   - countNoSignalMinimumFastpathCandidates is stricter on browse
      //     (excludes apparel + tools; 24 at p1/l24, 120 at p5/l24)
      //   - shouldSkipNoSignalProviderExpansion is stricter on home_hot_deals
      //     (6 strictly-beauty-non-tools against the coverage arm's 3), where
      //     external_seeds IS the beauty supply for cold start
      //
      // Deliberately NOT a filtered count at the same value: at p1/l60 and
      // p5/l24 `enoughThreshold === safeLimit`, so a filtered-only bar would
      // demand a 100%-clean fetch and the lane could never fire.
      const canonicalSigCoversPage =
        mergedProducts.length >= enoughThreshold &&
        countNoSignalMinimumFastpathCandidates(mergedProducts, { request, profile }) >=
          getNoSignalMinimumFastpathCoverageThreshold(request) &&
        shouldSkipNoSignalProviderExpansion(mergedProducts, { request, profile });

      if (canonicalSigCoversPage) {
        candidateSource = 'canonical_sig';
        primaryPathUsed = 'canonical_sig';
        providerResults.push(
          buildSkippedProviderResult('products_search', {
            label: getProviderLabel('products_search'),
            query: providerQueries.join(' | '),
            limit: safeLimit,
            skipReason: 'canonical_sig_sufficient',
          }),
        );
        providerResults.push(
          buildSkippedProviderResult('internal_catalog', {
            label: getProviderLabel('internal_catalog'),
            query: providerQueries.join(' | '),
            limit: internalProviderLimit,
            skipReason: 'canonical_sig_sufficient',
          }),
        );
        providerResults.push(
          buildSkippedProviderResult('external_seeds', {
            label: getProviderLabel('external_seeds'),
            query: externalProviderQueries.join(' | '),
            limit: externalProviderLimit,
            skipReason: 'canonical_sig_primary_used',
          }),
        );
        return finalizeProviderResult();
      }

      fallbackTriggered = true;
      fallbackReason = canonicalSigFailed
        ? 'canonical_sig_query_failed'
        : !Array.isArray(canonicalSigProducts)
          ? 'canonical_sig_unavailable'
          : canonicalSigProducts.length > 0
            ? 'canonical_sig_insufficient'
            : 'canonical_sig_zero_recall';
    }

    // Opt-in: run internal_catalog in parallel with the external_seed fastpath so
    // real-merchant products (status=approved, psp_connected, fresh products_cache)
    // surface on anonymous Browse. Default off — flip per-env after staging
    // load-test confirms the extra DB hit is acceptable.
    const includeInternal = shouldIncludeInternalOnNoSignalFastpath();

    const externalFetchPromise = fetchBeautyInterestExternalSeedFastpathCandidates({
      request,
      profile,
      queries: externalProviderQueries,
      limit: externalProviderLimit,
      fetchFn: providerOverrides?.external_seeds || null,
      providerName: 'external_seeds',
      productProvider: 'external_seeds',
      stepName: 'external_seed_pool_fastpath',
      label: 'external_seed_pool_fastpath',
    }).then(
      (res) => ({ kind: 'ok', res }),
      (err) => ({ kind: 'err', err }),
    );

    const internalFetchPromise = includeInternal
      ? fetchInternalCatalogCandidates({
          request,
          profile,
          queries: providerQueries,
          limit: internalProviderLimit,
          fetchFn: providerOverrides?.internal_catalog || null,
        }).then(
          (res) => ({ kind: 'ok', res }),
          (err) => ({ kind: 'err', err }),
        )
      : null;

    const externalOutcome = await externalFetchPromise;
    if (externalOutcome.kind === 'ok') {
      providerResults.push({
        provider: 'external_seeds',
        products: externalOutcome.res.products,
        recallSummary: externalOutcome.res.recallSummary,
      });
      mergeProducts(externalOutcome.res.products);
    } else {
      providerResults.push(buildProviderErrorResult('external_seeds', externalOutcome.err));
    }

    if (internalFetchPromise) {
      const internalOutcome = await internalFetchPromise;
      if (internalOutcome.kind === 'ok') {
        providerResults.push({
          provider: 'internal_catalog',
          products: internalOutcome.res.products,
          recallSummary: internalOutcome.res.recallSummary,
        });
        mergeProducts(internalOutcome.res.products);
      } else {
        providerResults.push(buildProviderErrorResult('internal_catalog', internalOutcome.err));
      }
    }

    const productsSearchSkipReason = resolveNoSignalProductsSearchSkipReason(mergedProducts, {
      request,
      profile,
    });
    if (productsSearchSkipReason) {
      candidateSource = includeInternal
        ? 'external_seed_fastpath+internal_catalog'
        : 'external_seed_fastpath';
      primaryPathUsed = 'external_seed_fastpath';
      providerResults.push(
        buildSkippedProviderResult('products_search', {
          label: getProviderLabel('products_search'),
          query: providerQueries.join(' | '),
          limit: safeLimit,
          skipReason: productsSearchSkipReason,
        }),
      );
      if (!includeInternal) {
        providerResults.push(
          buildSkippedProviderResult('internal_catalog', {
            label: getProviderLabel('internal_catalog'),
            query: providerQueries.join(' | '),
            limit: internalProviderLimit,
            skipReason: 'anonymous_cold_start_internal_disabled',
          }),
        );
      }
      return finalizeProviderResult();
    }

    candidateSource = includeInternal
      ? 'external_seed_fastpath+internal_catalog+products_search'
      : 'external_seed_fastpath+products_search';
    primaryPathUsed = 'external_seed_fastpath';
    fallbackTriggered = true;
    fallbackReason =
      mergedProducts.length > 0
        ? 'anonymous_cold_start_fastpath_insufficient'
        : 'anonymous_cold_start_fastpath_zero_recall';

    try {
      const searchResult = await loadProductsSearchCandidates({
        request,
        profile,
        limit: safeLimit,
      });
      const productsSearchResult = {
        provider: 'products_search',
        products: annotateProviderProducts('products_search', searchResult?.products || []),
        recallSummary: Array.isArray(searchResult?.recallSummary)
          ? searchResult.recallSummary.map((step) => ({ provider: 'products_search', ...step }))
          : [],
      };
      providerResults.push(productsSearchResult);
      mergeProducts(productsSearchResult.products);
    } catch (err) {
      providerResults.push(buildProviderErrorResult('products_search', err));
    }

    if (!includeInternal) {
      providerResults.push(
        buildSkippedProviderResult('internal_catalog', {
          label: getProviderLabel('internal_catalog'),
          query: providerQueries.join(' | '),
          limit: internalProviderLimit,
          skipReason: 'anonymous_cold_start_internal_disabled',
        }),
      );
    }

    return finalizeProviderResult();
  }

  const shouldTryBeautyInterestExternalSeedExpansionFirst =
    useBeautyInterestMainline &&
    !explicitQueryScoped &&
    isGenericPersonalizedDiscoveryRequest(request, profile) &&
    mergedProducts.length >= primaryPathEnoughThreshold;
  if (shouldTryBeautyInterestExternalSeedExpansionFirst) {
    await fetchExternalSeedProviderResult();
    const externalExpandedSufficiencyProducts = await resolveIdentityAwareSufficiencyProducts(mergedProducts);
    if (
      hasSufficientProviderCandidates(externalExpandedSufficiencyProducts, {
        request,
        profile,
        enoughThreshold: primaryPathEnoughThreshold,
        qualityThreshold,
      })
    ) {
      providerResults.push(
        buildSkippedProviderResult('products_search', {
          label: getProviderLabel('products_search'),
          query: providerQueries.join(' | '),
          limit: safeLimit,
          skipReason: 'beauty_interest_external_seed_expansion_sufficient',
        }),
      );
      providerResults.push(
        buildSkippedProviderResult('internal_catalog', {
          label: getProviderLabel('internal_catalog'),
          query: providerQueries.join(' | '),
          limit: internalProviderLimit,
          skipReason: 'beauty_interest_external_seed_expansion_sufficient',
        }),
      );
      return finalizeProviderResult();
    }
  }

  if (compoundIntent) {
    providerResults.push(
      buildSkippedProviderResult('products_search', {
        label: getProviderLabel('products_search'),
        query: providerQueries.join(' | '),
        limit: safeLimit,
        skipReason: 'explicit_compound_external_seed_mainline',
      }),
    );
  } else if (!explicitQueryScoped) {
    if (brandDirectPoolEmpty === true && !isBrandScopedProductsSearchEnabled()) {
      providerResults.push(
        buildSkippedProviderResult('products_search', {
          label: getProviderLabel('products_search'),
          query: providerQueries.join(' | '),
          limit: safeLimit,
          skipReason: 'brand_direct_pool_empty',
        }),
      );
    } else {
      appendProviderResult(await fetchProductsSearchProviderResult());
    }
  }

  const shouldSkipBrandScopedExpansion = shouldSkipBrandScopedProviderExpansion(mergedProducts, {
    request,
    profile,
    enoughThreshold,
    qualityThreshold,
  });
  const shouldBypassGenericBrandExpansion = shouldUseBrandDirectPoolInsteadOfGenericBrandExpansion(request);
  if (shouldSkipBrandScopedExpansion || shouldBypassGenericBrandExpansion) {
    const skipReason = shouldSkipBrandScopedExpansion
      ? 'sufficient_brand_primary_candidates'
      : 'brand_direct_pool_supersedes_brand_expansion';
    providerResults.push(
      buildSkippedProviderResult('internal_catalog', {
        label: 'internal_catalog_pool',
        query: providerQueries.join(' | '),
        limit: internalProviderLimit,
        skipReason,
      }),
    );
    providerResults.push(
      buildSkippedProviderResult('external_seeds', {
        label: 'external_seed_pool',
        query: externalProviderQueries.join(' | '),
        limit: externalProviderLimit,
        skipReason,
      }),
    );
    return finalizeProviderResult();
  }

  const shouldSkipAnonymousExpansion = shouldSkipNoSignalProviderExpansion(mergedProducts, {
    request,
    profile,
  });
  if (shouldSkipAnonymousExpansion) {
    providerResults.push(
      buildSkippedProviderResult('internal_catalog', {
        label: 'internal_catalog_pool',
        query: providerQueries.join(' | '),
        limit: internalProviderLimit,
        skipReason: 'sufficient_no_signal_primary_candidates',
      }),
    );
    providerResults.push(
      buildSkippedProviderResult('external_seeds', {
        label: 'external_seed_pool',
        query: externalProviderQueries.join(' | '),
        limit: externalProviderLimit,
        skipReason: 'sufficient_no_signal_primary_candidates',
      }),
    );
    return finalizeProviderResult();
  }

  const shouldSkipPersonalizedExpansion = shouldSkipPersonalizedProviderExpansion(mergedProducts, {
    request,
    profile,
  });
  if (shouldSkipPersonalizedExpansion) {
    providerResults.push(
      buildSkippedProviderResult('internal_catalog', {
        label: 'internal_catalog_pool',
        query: providerQueries.join(' | '),
        limit: internalProviderLimit,
        skipReason: 'sufficient_personalized_primary_candidates',
      }),
    );
    providerResults.push(
      buildSkippedProviderResult('external_seeds', {
        label: 'external_seed_pool',
        query: externalProviderQueries.join(' | '),
        limit: externalProviderLimit,
        skipReason: 'sufficient_personalized_primary_candidates',
      }),
    );
    return finalizeProviderResult();
  }

  const hasEnoughMergedProviderCandidates = hasSufficientProviderCandidates(mergedProducts, {
    request,
    profile,
    enoughThreshold,
    qualityThreshold,
  });
  const shouldSkipInternal = useBeautyInterestMainline && hasEnoughMergedProviderCandidates;
  const shouldSkipExternalSeeds = hasEnoughMergedProviderCandidates;

  const pushSkippedInternalProviderResult = (skipReason) => {
    providerResults.push(
      buildSkippedProviderResult('internal_catalog', {
        label: getProviderLabel('internal_catalog'),
        query: providerQueries.join(' | '),
        limit: internalProviderLimit,
        skipReason,
      }),
    );
  };

  const pushSkippedExternalSeedProviderResult = (skipReason) => {
    providerResults.push(
      buildSkippedProviderResult('external_seeds', {
        label: getProviderLabel('external_seeds'),
        query: externalProviderQueries.join(' | '),
        limit: externalProviderLimit,
        skipReason,
      }),
    );
  };

  const fetchInternalProviderResult = async () => {
    try {
      const internalResult = await fetchInternalCatalogCandidates({
        request,
        profile,
        queries: providerQueries,
        limit: internalProviderLimit,
        fetchFn: providerOverrides?.internal_catalog || null,
      });
      const normalizedInternalResult = {
        provider: 'internal_catalog',
        products: internalResult.products,
        recallSummary: internalResult.recallSummary,
      };
      providerResults.push(normalizedInternalResult);
      mergeProducts(normalizedInternalResult.products);
    } catch (err) {
      providerResults.push(buildProviderErrorResult('internal_catalog', err));
    }
  };

  const externalSkipReason = useBeautyInterestMainline
    ? 'beauty_interest_mainline_primary_used'
    : 'sufficient_primary_candidates';

  if (explicitQueryScoped) {
    if (compoundIntent) {
      await fetchExternalSeedProviderResult();
    } else if (explicitNarrowQueryMainline || explicitExactPhraseQueryMainline) {
      await fetchExternalSeedProviderResult();
    } else {
      await fetchExternalSeedProviderResult();
      if (
        hasSufficientExplicitQueryExternalSeedMainline(mergedProducts, {
          request,
          safeLimit,
        })
      ) {
        candidateSource = 'external_seed_query_mainline';
        primaryPathUsed = 'external_seed_query_mainline';
        providerResults.push(
          buildSkippedProviderResult('products_search', {
            label: getProviderLabel('products_search'),
            query: providerQueries.join(' | '),
            limit: safeLimit,
            skipReason: 'sufficient_explicit_query_external_seed_mainline',
          }),
        );
        pushSkippedInternalProviderResult('sufficient_explicit_query_external_seed_mainline');
        return finalizeProviderResult();
      }
      appendProviderResult(await fetchProductsSearchProviderResult());
    }

    if (compoundIntent) {
      candidateSource = 'external_seed_compound_intent';
      primaryPathUsed = 'external_seed_compound_intent';
      pushSkippedInternalProviderResult('explicit_compound_external_seed_mainline');
      return finalizeProviderResult();
    }

    if (explicitNarrowQueryMainline) {
      candidateSource = 'external_seed_narrow_query';
      primaryPathUsed = 'external_seed_narrow_query';
      providerResults.push(
        buildSkippedProviderResult('products_search', {
          label: getProviderLabel('products_search'),
          query: providerQueries.join(' | '),
          limit: safeLimit,
          skipReason: 'explicit_narrow_external_seed_mainline',
        }),
      );
      pushSkippedInternalProviderResult('explicit_narrow_external_seed_mainline');
      return finalizeProviderResult();
    }

    if (explicitExactPhraseQueryMainline) {
      candidateSource = 'external_seed_exact_intent';
      primaryPathUsed = 'external_seed_exact_intent';
      providerResults.push(
        buildSkippedProviderResult('products_search', {
          label: getProviderLabel('products_search'),
          query: providerQueries.join(' | '),
          limit: safeLimit,
          skipReason: 'explicit_exact_intent_external_seed_mainline',
        }),
      );
      pushSkippedInternalProviderResult('explicit_exact_intent_external_seed_mainline');
      return finalizeProviderResult();
    }

    const internalSkipEnoughThreshold = resolveExplicitQueryInternalSkipEnoughThreshold(
      request,
      enoughThreshold,
    );
    const shouldSkipInternalAfterExternal =
      shouldSkipInternal ||
      hasSufficientProviderCandidates(mergedProducts, {
        request,
        profile,
        enoughThreshold: internalSkipEnoughThreshold,
        qualityThreshold,
      });
    if (shouldSkipInternalAfterExternal) {
      pushSkippedInternalProviderResult(
        shouldSkipInternal ? 'sufficient_primary_candidates' : 'sufficient_explicit_query_external_candidates',
      );
    } else {
      await fetchInternalProviderResult();
    }
    return finalizeProviderResult();
  }

  if (shouldSkipInternal) {
    pushSkippedInternalProviderResult('sufficient_primary_candidates');
  } else {
    await fetchInternalProviderResult();
  }

  if (externalSeedsProviderLoaded) {
    // External seeds were already loaded as the first expansion path for an
    // underfilled beauty-interest mainline. Avoid adding a duplicate provider
    // result because provider breakdown uses the first provider entry.
  } else if (shouldSkipExternalSeeds) {
    pushSkippedExternalSeedProviderResult(externalSkipReason);
  } else {
    await fetchExternalSeedProviderResult();
  }

  return finalizeProviderResult();
}

function buildBrandDirectPrimaryCandidateResult({
  request,
  profile,
  limit = MAX_CANDIDATE_FETCH,
  directLoadResult = null,
} = {}) {
  const safeLimit = clampInt(
    limit,
    resolveDiscoveryCandidateLimit(request),
    24,
    getDiscoveryCandidateFetchCap(request),
  );
  const providerQueries = buildDiscoveryProviderQueries(request, profile);
  const externalProviderQueries = buildExternalSeedProviderQueries(request, profile, providerQueries);
  const internalProviderLimit = Math.min(safeLimit, 72);
  const externalProviderLimit = resolveExternalSeedProviderLimit(request, safeLimit);
  const brandQuery = buildDiscoveryBrandScopedQuery(request);
  const skippedProviderResults = [
    buildSkippedProviderResult('products_search', {
      label: 'brand_pool',
      query: brandQuery,
      limit: safeLimit,
      skipReason: 'brand_direct_pool_primary_used',
    }),
    buildSkippedProviderResult('internal_catalog', {
      label: 'internal_catalog_pool',
      query: providerQueries.join(' | '),
      limit: internalProviderLimit,
      skipReason: 'brand_direct_pool_primary_used',
    }),
    buildSkippedProviderResult('external_seeds', {
      label: 'external_seed_pool',
      query: externalProviderQueries.join(' | '),
      limit: externalProviderLimit,
      skipReason: 'brand_direct_pool_primary_used',
    }),
  ];

  return {
    products: annotateProviderProducts('brand_direct_pool', directLoadResult?.products || []),
    recallSummary: [
      ...((Array.isArray(directLoadResult?.recallSummary) ? directLoadResult.recallSummary : []).map((step) => ({
        provider: null,
        ...step,
      }))),
      ...skippedProviderResults.flatMap((result) =>
        (Array.isArray(result?.recallSummary) ? result.recallSummary : []).map((step) => ({
          provider: result.provider,
          ...step,
        })),
      ),
    ],
    providerBreakdown: buildProviderBreakdown(skippedProviderResults),
    candidateSource: 'brand_direct_primary',
    primaryPathUsed: 'brand_direct_pool',
    fallbackTriggered: false,
    fallbackReason: null,
    catalogUnavailableError: null,
  };
}

function scoreAnchorSimilarity(candidate, anchors) {
  let best = 0;
  for (const anchor of anchors) {
    const tokenOverlap = jaccard(anchor.tokens || [], candidate.tokens || []);
    const score =
      (anchor.brand && candidate.brand && anchor.brand === candidate.brand ? 0.5 : 0) +
      (anchor.category && candidate.category && anchor.category === candidate.category ? 0.35 : 0) +
      (anchor.parent_category && candidate.parentCategory && anchor.parent_category === candidate.parentCategory ? 0.1 : 0) +
      tokenOverlap * 0.35;
    if (score > best) best = score;
  }
  return Math.min(1, best);
}

function scoreRecentQueryOverlap(candidate, queryTokens) {
  if (!(queryTokens instanceof Set) || queryTokens.size === 0) return 0;
  const candidateTokens = new Set(candidate.tokens || []);
  let overlap = 0;
  for (const token of queryTokens) {
    if (candidateTokens.has(token)) overlap += 1;
  }
  return overlap / queryTokens.size;
}

function resolveExplicitExactBeautyStructuredQueryTerms(queryText) {
  const normalizedQuery = normalizeText(queryText || '');
  if (!normalizedQuery) return [];
  const exactHint = BEAUTY_INTEREST_CATEGORY_BY_PHRASE[normalizedQuery];
  if (!exactHint) return [];
  return uniqStrings(
    [normalizedQuery]
      .concat(Array.isArray(exactHint.structuredQueryTerms) ? exactHint.structuredQueryTerms : [])
      .map((term) => normalizeText(term || ''))
      .filter(Boolean),
    8,
  );
}

function buildDiscoveryCandidateStructuredFilterText(candidate) {
  const raw = candidate?.raw || {};
  return normalizeText(
    [
      candidate?.category,
      candidate?.parentCategory,
      raw.category,
      raw.product_type,
      raw.productType,
      raw.external_seed_recall?.category,
      raw.external_seed_recall?.vertical,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function matchesExplicitExactBeautyStructuredQueryText(candidate, queryText) {
  const normalizedQuery = normalizeText(queryText || '');
  const structuredTerms = resolveExplicitExactBeautyStructuredQueryTerms(queryText);
  if (structuredTerms.length <= 0) return false;
  const structuredText = buildDiscoveryCandidateStructuredFilterText(candidate);
  if (!structuredText) return false;
  if (!hasAnyNormalizedClassToken(structuredText, structuredTerms)) return false;

  const exactRule = EXPLICIT_BEAUTY_EXACT_PHRASE_STRUCTURED_RULES[normalizedQuery] || null;
  if (!exactRule) return true;

  const raw = candidate?.raw || {};
  const titleText = normalizeText(
    [raw.title, raw.name, raw.external_seed_recall?.retrieval_title].filter(Boolean).join(' '),
  );
  if (!titleText) return false;
  if (hasAnyNormalizedClassToken(titleText, exactRule.negativeTitleTokens || [])) return false;
  return hasAnyNormalizedClassToken(titleText, exactRule.positiveTitleTokens || []);
}

function shouldRejectExplicitExactBeautyStructuredQueryText(candidate, queryText) {
  const normalizedQuery = normalizeText(queryText || '');
  const exactRule = EXPLICIT_BEAUTY_EXACT_PHRASE_STRUCTURED_RULES[normalizedQuery] || null;
  if (!exactRule) return false;

  const structuredTerms = resolveExplicitExactBeautyStructuredQueryTerms(normalizedQuery);
  if (structuredTerms.length <= 0) return false;
  const structuredText = buildDiscoveryCandidateStructuredFilterText(candidate);
  if (!structuredText || !hasAnyNormalizedClassToken(structuredText, structuredTerms)) return false;

  const raw = candidate?.raw || {};
  const titleText = normalizeText(
    [raw.title, raw.name, raw.external_seed_recall?.retrieval_title].filter(Boolean).join(' '),
  );
  if (!titleText) return false;
  return hasAnyNormalizedClassToken(titleText, exactRule.negativeTitleTokens || []);
}

function buildDiscoveryCandidateTitleFilterText(candidate) {
  const raw = candidate?.raw || {};
  return normalizeText(
    [
      raw.title,
      raw.name,
      raw.external_seed_recall?.retrieval_title,
      candidate?.title,
      candidate?.name,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function matchesStrictLipstickQueryCandidate(candidate, queryText) {
  if (!isStrictLipstickQuery(queryText)) return true;
  if (candidate?.domain !== 'beauty' && !candidate?.beautyBucket) return true;

  const titleText = buildDiscoveryCandidateTitleFilterText(candidate);
  const structuredText = buildDiscoveryCandidateStructuredFilterText(candidate);
  const combinedText = normalizeText([titleText, structuredText].filter(Boolean).join(' '));
  if (!combinedText) return false;

  if (titleText && hasAnyNormalizedClassToken(titleText, STRICT_LIPSTICK_TITLE_NEGATIVE_TERMS)) {
    return false;
  }
  if (titleText && hasAnyNormalizedClassToken(titleText, STRICT_LIPSTICK_TITLE_POSITIVE_TERMS)) {
    return true;
  }
  if (!structuredText || !hasAnyNormalizedClassToken(structuredText, ['lipstick', 'lip stick'])) {
    return false;
  }
  return !hasAnyNormalizedClassToken(combinedText, STRICT_LIPSTICK_TITLE_NEGATIVE_TERMS);
}

function shouldRejectExplicitExactBeautyTextQueryCandidate(candidate, request, recallTerms = {}) {
  const exactPhraseHint = resolveExplicitExactBeautyPhraseHint(request, recallTerms);
  if (!exactPhraseHint || !Array.isArray(exactPhraseHint.negativeTextTerms)) return false;
  if (exactPhraseHint.negativeTextTerms.length <= 0) return false;
  const candidateText = buildDiscoveryCandidateQueryFilterText(candidate);
  if (!candidateText) return false;
  return hasAnyNormalizedClassToken(candidateText, exactPhraseHint.negativeTextTerms);
}

function matchesExplicitBeautyStructuredCategoryCandidate(candidate, queryText) {
  const normalizedQuery = normalizeText(queryText || '');
  if (!normalizedQuery) return false;
  const structuredTerms = resolveExplicitExactBeautyStructuredQueryTerms(normalizedQuery);
  if (structuredTerms.length <= 0) return false;
  const structuredText = buildDiscoveryCandidateStructuredFilterText(candidate);
  return Boolean(
    structuredText &&
      hasAnyNormalizedClassToken(structuredText, structuredTerms),
  );
}

function matchesQueryTextCandidate(candidate, queryText) {
  const normalizedQuery = normalizeText(queryText || '');
  if (!normalizedQuery) return true;

  if (shouldFilterExplicitBeautyBrowseNoiseCandidate(candidate, normalizedQuery)) return false;
  if (
    shouldRejectExplicitExactBeautyTextQueryCandidate(
      candidate,
      { surface: 'browse_products', query: { text: normalizedQuery } },
      {},
    )
  ) {
    return false;
  }
  if (shouldRejectExplicitExactBeautyStructuredQueryText(candidate, normalizedQuery)) return false;

  const candidateText = normalizeText(
    [
      buildDiscoveryCandidateQueryFilterText(candidate),
      candidate?.raw?.external_seed_recall?.ingredient_tokens,
      candidate?.raw?.external_seed_recall?.alias_tokens,
    ]
      .filter(Boolean)
      .join(' '),
  );
  if (!candidateText) return false;
  const exactAcidMatch = matchesExactAcidBeautyCandidate(candidate, normalizedQuery);
  if (exactAcidMatch !== null) return exactAcidMatch;
  const queryTokens = tokenize(normalizedQuery).filter((token) => token.length >= 2);
  const isSingleShortTokenQuery = queryTokens.length === 1 && queryTokens[0].length <= 3;
  if (!isSingleShortTokenQuery && candidateText.includes(normalizedQuery)) return true;
  if (isSingleShortTokenQuery && textHasNormalizedToken(candidateText, queryTokens[0])) return true;
  if (matchesExplicitExactBeautyStructuredQueryText(candidate, normalizedQuery)) return true;

  if (!queryTokens.length) return candidateText.includes(normalizedQuery);
  const candidateTokens = new Set(candidate?.tokens || tokenize(candidateText));
  const tokenHits = queryTokens.filter((token) => {
    if (candidateTokens.has(token)) return true;
    if (token.length <= 3) return textHasNormalizedToken(candidateText, token);
    return candidateText.includes(token);
  }).length;
  return tokenHits >= Math.max(1, Math.ceil(queryTokens.length * 0.6));
}

function textHasNormalizedToken(text, token) {
  const normalized = normalizeText(text || '');
  const normalizedToken = normalizeText(token || '');
  if (!normalized || !normalizedToken) return false;
  return new RegExp(`(?:^|\\s)${normalizedToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`).test(normalized);
}

function hasAnyNormalizedClassToken(text, items = []) {
  const normalized = normalizeText(text || '');
  if (!normalized) return false;
  return (Array.isArray(items) ? items : []).some((item) => {
    const value = normalizeText(item || '');
    if (!value) return false;
    if (value.includes(' ')) return normalized.includes(value);
    return textHasNormalizedToken(normalized, value);
  });
}

function hasOilIntentToken(text) {
  return (
    textHasNormalizedToken(text, 'oil') ||
    textHasNormalizedToken(text, 'oils') ||
    textHasNormalizedToken(text, 'huile')
  );
}

function buildDiscoveryCandidateQueryFilterText(candidate) {
  return normalizeText(
    [
      candidate?.raw?.title,
      candidate?.raw?.name,
      candidate?.raw?.description,
      candidate?.raw?.brand,
      candidate?.raw?.category,
      candidate?.raw?.product_type,
      candidate?.raw?.productType,
      candidate?.raw?.external_seed_recall?.retrieval_title,
      candidate?.raw?.external_seed_recall?.retrieval_summary,
      candidate?.raw?.external_seed_recall?.retrieval_body,
      candidate?.raw?.external_seed_recall?.category,
      candidate?.raw?.external_seed_recall?.vertical,
      candidate?.brand,
      candidate?.category,
      candidate?.parentCategory,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function shouldAllowExplicitConditionerFormatCandidate(candidate, normalizedQuery) {
  if (normalizedQuery !== 'conditioner') return false;
  const candidateText = buildDiscoveryCandidateQueryFilterText(candidate);
  if (!candidateText || !textHasNormalizedToken(candidateText, 'conditioner')) return false;
  if (hasAnyNormalizedClassToken(candidateText, EXPLICIT_BEAUTY_BROWSE_TOOL_CLASSES)) return false;
  return (
    candidateText.includes('haircare') ||
    candidateText.includes('hair care') ||
    textHasNormalizedToken(candidateText, 'hair')
  );
}

function shouldFilterExplicitBeautyBrowseNoiseCandidate(candidate, queryText) {
  const normalizedQuery = normalizeText(queryText || '');
  if (!normalizedQuery) return false;
  if (candidate?.domain !== 'beauty' && !candidate?.beautyBucket) return false;

  const candidateText = buildDiscoveryCandidateQueryFilterText(candidate);
  if (!candidateText) return false;
  const raw = candidate?.raw || {};
  const candidateFormatNoiseText = normalizeText(
    [
      raw.title,
      raw.name,
      raw.category,
      raw.product_type,
      raw.productType,
      raw.external_seed_recall?.retrieval_title,
      raw.external_seed_recall?.category,
      candidate?.brand,
      candidate?.category,
      candidate?.parentCategory,
    ]
      .filter(Boolean)
      .join(' '),
  );

  const queryAllowsTools = hasAnyNormalizedClassToken(normalizedQuery, EXPLICIT_BEAUTY_BROWSE_TOOL_CLASSES);
  if (
    !queryAllowsTools &&
    (candidate?.beautyBucket === 'tools' ||
      hasAnyNormalizedClassToken(candidateText, EXPLICIT_BEAUTY_BROWSE_TOOL_CLASSES))
  ) {
    return true;
  }

  const structuredCategoryMatch = matchesExplicitBeautyStructuredCategoryCandidate(
    candidate,
    normalizedQuery,
  );

  return EXPLICIT_BEAUTY_BROWSE_GENERIC_NOISE_CLASSES.some((noiseClass) => {
    const isFormatNoise = hasAnyNormalizedClassToken(noiseClass, EXPLICIT_BEAUTY_BROWSE_FORMAT_NOISE_CLASSES);
    const noiseScanText = isFormatNoise ? candidateFormatNoiseText : candidateText;
    if (!hasAnyNormalizedClassToken(noiseScanText, [noiseClass])) return false;
    if (isFormatNoise && shouldAllowExplicitConditionerFormatCandidate(candidate, normalizedQuery)) {
      return false;
    }
    if (
      structuredCategoryMatch &&
      isFormatNoise
    ) {
      return false;
    }
    return !hasAnyNormalizedClassToken(normalizedQuery, [noiseClass]);
  });
}

function matchesBeautyCompoundQueryIntent(candidate, intent) {
  if (!intent) return true;
  const rule = EXPLICIT_BEAUTY_COMPOUND_INTENT_RULES[intent] || null;
  const raw = candidate?.raw || {};
  const titleText = normalizeText([raw.title, raw.name, raw.external_seed_recall?.retrieval_title].filter(Boolean).join(' '));
  const summaryText = normalizeText(
    [
      raw.description,
      raw.external_seed_recall?.retrieval_summary,
      raw.external_seed_recall?.retrieval_body,
    ]
      .filter(Boolean)
      .join(' '),
  );
  const categoryText = normalizeText(
    [
      candidate?.category,
      candidate?.parentCategory,
      raw.category,
      raw.product_type,
      raw.productType,
      raw.external_seed_recall?.category,
    ]
      .filter(Boolean)
      .join(' '),
  );
  const verticalText = normalizeText(raw.external_seed_recall?.vertical || '');
  const combinedCategoryText = normalizeText([categoryText, verticalText].filter(Boolean).join(' '));
  const negativeClasses = rule?.negativeClasses || [];

  if (intent === 'face_wash') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('face wash')) return true;
    const categoryLooksCleanser =
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.primaryPositive || []) ||
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.weakPositive || []) ||
      textHasNormalizedToken(combinedCategoryText, 'cleanser');
    return categoryLooksCleanser && hasAnyNormalizedClassToken(titleText, rule?.positiveTitleTokens || []);
  }

  if (intent === 'hair_oil') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('hair oil')) return true;
    if (hasAnyNormalizedClassToken(combinedCategoryText, rule?.primaryPositive || [])) return true;
    const structuredCategoryLooksHair =
      categoryText.includes('haircare') ||
      categoryText.includes('hair care') ||
      textHasNormalizedToken(categoryText, 'hair');
    const verticalLooksHair =
      verticalText.includes('haircare') ||
      verticalText.includes('hair care') ||
      textHasNormalizedToken(verticalText, 'hair');
    const titleOrSummaryMentionsHair =
      textHasNormalizedToken(titleText, 'hair') || textHasNormalizedToken(summaryText, 'hair');
    const titleHasOilSignal =
      hasOilIntentToken(titleText) || hasAnyNormalizedClassToken(titleText, rule?.positiveTitleTokens || []);
    return Boolean(
      titleHasOilSignal &&
        (structuredCategoryLooksHair || (verticalLooksHair && titleOrSummaryMentionsHair)),
    );
  }

  if (intent === 'hair_mask') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('hair mask')) return true;
    const categoryLooksHair =
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.primaryPositive || []) ||
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.weakPositive || []) ||
      textHasNormalizedToken(combinedCategoryText, 'hair');
    return categoryLooksHair && hasAnyNormalizedClassToken(titleText, rule?.positiveTitleTokens || []);
  }

  if (intent === 'dry_shampoo') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('dry shampoo')) return true;
    const categoryLooksHair =
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.primaryPositive || []) ||
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.weakPositive || []) ||
      textHasNormalizedToken(combinedCategoryText, 'shampoo');
    return categoryLooksHair && hasAnyNormalizedClassToken(titleText, rule?.positiveTitleTokens || []);
  }

  if (intent === 'leave_in_conditioner') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    const titleOrSummaryHasLeaveIn =
      titleText.includes('leave in') ||
      titleText.includes('leave-in') ||
      summaryText.includes('leave in') ||
      summaryText.includes('leave-in');
    const titleOrSummaryHasConditioner =
      textHasNormalizedToken(titleText, 'conditioner') ||
      textHasNormalizedToken(summaryText, 'conditioner');
    const titleOrSummaryHasHairMilk =
      titleText.includes('hair milk') ||
      summaryText.includes('hair milk');
    return Boolean(titleOrSummaryHasLeaveIn && (titleOrSummaryHasConditioner || titleOrSummaryHasHairMilk));
  }

  if (intent === 'scalp_serum') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('scalp serum')) return true;
    const categoryLooksScalp =
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.primaryPositive || []) ||
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.weakPositive || []) ||
      textHasNormalizedToken(combinedCategoryText, 'scalp');
    const categoryLooksSerum = textHasNormalizedToken(combinedCategoryText, 'serum');
    const titleOrSummaryHasScalp =
      textHasNormalizedToken(titleText, 'scalp') || textHasNormalizedToken(summaryText, 'scalp');
    const titleOrSummaryHasSerum =
      textHasNormalizedToken(titleText, 'serum') || textHasNormalizedToken(summaryText, 'serum');
    return (
      titleOrSummaryHasScalp &&
      titleOrSummaryHasSerum &&
      (categoryLooksScalp || categoryLooksSerum)
    );
  }

  if (intent === 'lip_balm') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('lip balm')) return true;
    const categoryLooksLip =
      textHasNormalizedToken(combinedCategoryText, 'lip') ||
      combinedCategoryText.includes('lip care') ||
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.primaryPositive || []);
    return categoryLooksLip && textHasNormalizedToken(titleText, 'balm');
  }

  if (intent === 'lip_oil') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('lip oil')) return true;
    const categoryLooksLip =
      textHasNormalizedToken(combinedCategoryText, 'lip') ||
      combinedCategoryText.includes('lip care') ||
      hasAnyNormalizedClassToken(combinedCategoryText, rule?.primaryPositive || []);
    return categoryLooksLip && hasOilIntentToken(titleText);
  }

  if (intent === 'brow_gel') {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (titleText.includes('brow gel') || titleText.includes('eyebrow gel')) return true;
    const titleOrSummaryHasBrow =
      titleText.includes('brow') ||
      summaryText.includes('brow') ||
      textHasNormalizedToken(titleText, 'eyebrow') ||
      textHasNormalizedToken(summaryText, 'eyebrow');
    const titleHasGel =
      textHasNormalizedToken(titleText, 'gel') ||
      titleText.includes(' gel') ||
      titleText.endsWith('gel');
    return titleOrSummaryHasBrow && titleHasGel;
  }

  if (rule) {
    if (hasAnyNormalizedClassToken([combinedCategoryText, titleText].join(' '), negativeClasses)) return false;
    if (hasAnyNormalizedClassToken(titleText, rule.primaryPositive || [])) return true;
    const categoryLooksRelevant =
      hasAnyNormalizedClassToken(combinedCategoryText, rule.primaryPositive || []) ||
      hasAnyNormalizedClassToken(combinedCategoryText, rule.weakPositive || []) ||
      hasAnyNormalizedClassToken(verticalText, rule.verticals || []);
    const titleLooksRelevant =
      hasAnyNormalizedClassToken(titleText, rule.positiveTitleTokens || []) ||
      (Array.isArray(rule.conjunctionTokens) &&
        rule.conjunctionTokens.length > 0 &&
        rule.conjunctionTokens.every((token) => titleText.includes(normalizeText(token))));
    return categoryLooksRelevant && titleLooksRelevant;
  }

  return true;
}

function matchesExternalSeedCompoundQueryIntent(candidate, intent) {
  return matchesBeautyCompoundQueryIntent(candidate, intent);
}

function matchesExplicitExactPhraseStructuredCandidate(candidate, request, recallTerms = {}) {
  const exactPhraseHint = resolveExplicitExactBeautyPhraseHint(request, recallTerms);
  if (!exactPhraseHint || !Array.isArray(exactPhraseHint.structuredQueryTerms)) return false;
  if (exactPhraseHint.structuredQueryTerms.length <= 0) return false;

  const structuredText = buildDiscoveryCandidateStructuredFilterText(candidate);
  if (!structuredText) return false;

  return hasAnyNormalizedClassToken(structuredText, exactPhraseHint.structuredQueryTerms);
}

function buildDiscoveryCandidateAcidIntentText(candidate) {
  const raw = candidate?.raw || {};
  return normalizeText(
    [
      raw.title,
      raw.name,
      raw.category,
      raw.product_type,
      raw.productType,
      raw.external_seed_recall?.retrieval_title,
      raw.external_seed_recall?.category,
      raw.external_seed_recall?.vertical,
      candidate?.title,
      candidate?.name,
      candidate?.category,
      candidate?.parentCategory,
      candidate?.beautyBucket,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function buildDiscoveryCandidateAcidContextText(candidate) {
  const raw = candidate?.raw || {};
  return normalizeText(
    [
      raw.description,
      raw.external_seed_recall?.retrieval_summary,
      raw.external_seed_recall?.retrieval_body,
      candidate?.description,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function buildDiscoveryCandidateAcidTokenText(candidate) {
  const raw = candidate?.raw || {};
  return normalizeText(
    [
      raw.external_seed_recall?.ingredient_tokens,
      raw.external_seed_recall?.alias_tokens,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function matchesExactAcidBeautyCandidate(candidate, normalizedQuery) {
  const matchTerms = EXACT_ACID_TEXT_QUERY_MATCH_TERMS[normalizedQuery];
  if (!Array.isArray(matchTerms)) return null;
  const intentText = buildDiscoveryCandidateAcidIntentText(candidate);
  const contextText = buildDiscoveryCandidateAcidContextText(candidate);
  const tokenText = buildDiscoveryCandidateAcidTokenText(candidate);
  const productText = normalizeText([intentText, contextText].filter(Boolean).join(' '));
  if (hasAnyNormalizedClassToken(intentText, matchTerms)) return true;
  if (!hasAnyNormalizedClassToken(productText, EXACT_ACID_PRODUCT_INTENT_TERMS)) return false;
  return (
    hasAnyNormalizedClassToken(contextText, matchTerms) ||
    hasAnyNormalizedClassToken(tokenText, matchTerms)
  );
}

function matchesExplicitExactPhraseTextQueryCandidate(candidate, request, recallTerms = {}) {
  const exactPhraseHint = resolveExplicitExactBeautyPhraseHint(request, recallTerms);
  if (!exactPhraseHint || !Array.isArray(exactPhraseHint.textQueryTerms)) return false;
  if (exactPhraseHint.textQueryTerms.length <= 0) return false;

  const normalizedQuery = normalizeText(request?.query?.text || exactPhraseHint.normalizedQuery || '');
  if (shouldFilterExplicitBeautyBrowseNoiseCandidate(candidate, normalizedQuery)) return false;
  if (shouldRejectExplicitExactBeautyTextQueryCandidate(candidate, request, recallTerms)) return false;
  if (shouldRejectExplicitExactBeautyStructuredQueryText(candidate, normalizedQuery)) return false;

  const candidateText = normalizeText(
    [
      buildDiscoveryCandidateQueryFilterText(candidate),
      candidate?.raw?.external_seed_recall?.ingredient_tokens,
      candidate?.raw?.external_seed_recall?.alias_tokens,
    ]
      .filter(Boolean)
      .join(' '),
  );
  if (!candidateText) return false;
  const exactAcidMatch = matchesExactAcidBeautyCandidate(candidate, normalizedQuery);
  if (exactAcidMatch !== null) return exactAcidMatch;
  return hasAnyNormalizedClassToken(candidateText, exactPhraseHint.textQueryTerms);
}

function shouldFilterBrowseCandidateByQueryText(candidate, queryText, options = {}) {
  if (!String(queryText || '').trim()) return false;
  if (!matchesStrictLipstickQueryCandidate(candidate, queryText)) return true;
  const exactPhraseTextQueryMatch = matchesExplicitExactPhraseTextQueryCandidate(
    candidate,
    { surface: 'browse_products', query: { text: queryText } },
    {},
  );
  if (options?.explicitQueryScoped === true) {
    const domain = String(candidate?.domain || 'unknown').trim();
    if (!COLD_START_DEFERRED_DOMAINS.has(domain) && candidate?.beautyBucket !== 'tools') {
      const compoundIntent = resolveExplicitBeautyCompoundIntent(queryText);
      return compoundIntent
        ? !matchesBeautyCompoundQueryIntent(candidate, compoundIntent)
        : !(exactPhraseTextQueryMatch || matchesQueryTextCandidate(candidate, queryText));
    }
  }
  return !(exactPhraseTextQueryMatch || matchesQueryTextCandidate(candidate, queryText));
}

function getDiscoveryCategoryFacetKey(candidate) {
  const normalized = normalizeText(
    candidate?.raw?.product_type ||
      candidate?.raw?.productType ||
      candidate?.category ||
      candidate?.raw?.category ||
      candidate?.parentCategory ||
      '',
  );
  return !normalized || isWeakCategoryLabel(normalized) ? '' : normalized;
}

function buildDiscoveryCategoryLabel(value) {
  return normalizeText(value || '').replace(/\b\w/g, (match) => match.toUpperCase());
}

function matchesCategoryScopeCandidate(candidate, categories = []) {
  const allowed = normalizeDiscoveryCategories(categories, 12);
  if (!allowed.length) return true;
  const candidateCategory = getDiscoveryCategoryFacetKey(candidate);
  return candidateCategory ? allowed.includes(candidateCategory) : false;
}

function buildDiscoveryCategoryFacets(entries = []) {
  const counts = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const candidate = entry?.candidate || entry;
    const key = getDiscoveryCategoryFacetKey(candidate);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([value, count]) => ({
      value,
      label: buildDiscoveryCategoryLabel(value),
      count,
    }));
}

// The market the brand-scoped external seed query binds. One read, shared with the brand-direct pool
// cache key, so a cached pool can never be keyed on a different market than the query that built it.
function brandScopedExternalSeedMarket() {
  return String(process.env.CREATOR_CATEGORIES_EXTERNAL_SEED_MARKET || 'US').trim().toUpperCase() || 'US';
}

async function fetchBrandScopedExternalSeedCandidates({
  brandAliases = [],
  // The spelling each alias arrived with, aligned index for index with brandAliases. Optional:
  // a caller that omits it gets exactly the aliases it passed, folded as before.
  brandAliasSpellings = [],
  limit = 120,
  orderByRecency = true,
  // When false, skip the attached-seed JOIN query — attached seeds are already
  // represented in the canonical agent_pdp_view path (commerce-index brand flow).
  // Default true preserves T2a behaviour.
  includeAttached = true,
  failures = null,
} = {}) {
  if (!process.env.DATABASE_URL) return [];
  // ONE capped pass over the caller's aliases feeds both lanes: the title lane matches
  // the spaced normalization, the brand lanes the identity key. Capping the two lists
  // separately let the lanes probe different alias sets past the cap. Every spelling of an
  // alias is carried, because the identity key must be computed from each — see below.
  const keptAliases = [];
  const seenSpaced = new Set();
  const spellingsByAlias = Array.isArray(brandAliasSpellings) ? brandAliasSpellings : [];
  for (let at = 0; at < brandAliases.length; at += 1) {
    const alias = brandAliases[at];
    const spaced = normalizeBrandText(alias);
    if (!spaced || seenSpaced.has(spaced)) continue;
    seenSpaced.add(spaced);
    // A LIST, because two brand names in one scope can fold to this one alias. A caller that
    // passes no spellings (every injected fetcher, every non-brand-page caller) gets the alias
    // itself, which is exactly what it passed.
    const spellings = Array.isArray(spellingsByAlias[at]) && spellingsByAlias[at].length
      ? spellingsByAlias[at]
      : [alias];
    keptAliases.push({ spellings, spaced });
    if (keptAliases.length >= 16) break;
  }
  const normalizedAliases = keptAliases.map((entry) => entry.spaced);
  if (!normalizedAliases.length) return [];
  // Brand identity keys (accent-folded, alphanumerics only) — the SAME value the
  // brand-identity indexes store, so equality and prefix are both index lookups.
  // A key is derived from EVERY spelling the alias is known by, never from one of them:
  // normalizeBrandText folds EVERY combining diacritic (NFKD), while the SQL identity's
  // translate() folds only the Latin-1 table. Keying off the folded spelling alone bound
  // 'senoraskin' against an indexed 'señoraskin' and those brand pages returned nothing;
  // keying off the unfolded spelling alone loses the rows whose brand is stored unaccented.
  // brandIdentityKey is the twin of the SQL expression, so it must be fed what the SQL is fed.
  // The >= 4 floor reads the SPACED normalization: "e.l.f." is "e l f" (5) and keeps
  // its prefix arm, where the compacted identity "elf" (3) would silently lose it.
  // Aliases that collide on one identity key are OR'd, never first-wins: ["elf",
  // "e.l.f."] both key to 'elf', and taking `prefixable` from whichever came first
  // dropped the prefix arm and with it every row the old predicate matched by prefix.
  // A brand whose diacritic is outside the SQL identity's Latin-1 translate table (Señora,
  // Škoda, Māori) USED to be unreachable here: every layer above this function runs
  // normalizeBrandText, whose NFKD pass folds every combining mark, so the alias arrived
  // spelled 'senora' while the row indexes as 'señora'. The request's own spelling is now
  // carried alongside the alias (see resolveBrandAliasSpellings) and keyed below, so those
  // rows are reachable. What is still NOT reachable is the other direction: folding runs one
  // way, so a plain 'senoraskin' alias cannot reach a row indexed 'señoraskin' — that needs
  // the ROW side folded, i.e. the diacritic added to identitySql's translate() table and the
  // three brand identity indexes rebuilt. The scan's real reach is pinned by the
  // production-path test rather than described here.
  const prefixableByKey = new Map();
  for (const { spellings, spaced } of keptAliases) {
    // EVERY spelling this alias is known by, not one of them. For any brand the SQL fold table
    // covers they are the same string and collapse into one key here, so the common brand page
    // gains no branch. Where they differ, both must be probed, because each reaches rows the
    // other cannot:
    //   - the spelling the request sent reaches a row whose own brand carries a diacritic
    //     outside translate()'s Latin-1 table ("Senora Skin" with n-tilde indexes with the
    //     n-tilde), which no folded key can ever equal;
    //   - the folded spelling reaches a row whose brand is stored unaccented ('senoraskin'),
    //     which the accented key can never equal.
    // Binding only one of them does not fix the brand page, it moves which half of it is empty.
    // `spaced` is the folded spelling. brandIdentityKey(alias) is NOT listed separately: in
    // production the alias IS its own folded form, so it duplicated this key, and for a caller
    // that passes no spellings the alias is already in `spellings` above.
    for (const key of [...spellings.map((value) => brandIdentityKey(value)), brandIdentityKey(spaced)]) {
      if (!key) continue;
      prefixableByKey.set(key, (prefixableByKey.get(key) || false) || spaced.length >= 4);
    }
  }
  const identityAliases = [...prefixableByKey.keys()];
  const identityPrefixAliases = identityAliases.filter((key) => prefixableByKey.get(key));

  const safeLimit = clampInt(limit, Math.max(limit, 120), 24, 500);
  const market = brandScopedExternalSeedMarket();
  const tool = 'creator_agents';

  try {
    const epsBrandFieldSql = EXTERNAL_SEED_RECALL_SQL_FIELDS.brand.replace(/seed_data/g, 'eps.seed_data');
    const epsCategoryFieldSql = EXTERNAL_SEED_RECALL_SQL_FIELDS.category.replace(/seed_data/g, 'eps.seed_data');
    // `*Display` mirrors the same coalesce chain WITHOUT lower() so the builder
    // can render the brand/category in its original case (e.g. "Fenty Beauty"
    // not "fenty beauty"). The lower()'d projections stay for search matching.
    const epsBrandDisplayFieldSql = EXTERNAL_SEED_RECALL_SQL_FIELDS.brandDisplay.replace(/seed_data/g, 'eps.seed_data');
    const epsCategoryDisplayFieldSql = EXTERNAL_SEED_RECALL_SQL_FIELDS.categoryDisplay.replace(/seed_data/g, 'eps.seed_data');
    const baseSelectColumns = `
      eps.id,
      eps.external_product_id,
      eps.destination_url,
      eps.canonical_url,
      eps.domain,
      eps.title,
      eps.image_url,
      eps.price_amount,
      eps.price_currency,
      eps.availability,
      eps.updated_at,
      eps.created_at,
      eps.attached_product_key,
      coalesce(eps.seed_data->'derived'->'recall', '{}'::jsonb) AS seed_recall,
      ${epsBrandFieldSql} AS seed_brand,
      ${epsBrandDisplayFieldSql} AS seed_brand_display,
      ${epsCategoryFieldSql} AS seed_category,
      ${epsCategoryDisplayFieldSql} AS seed_category_display
    `;
    const attachedSelectColumns = `
      ${baseSelectColumns},
      cp.pivota_signature_id  AS pivota_signature_id,
      cp.content_key          AS catalog_content_key,
      cp.canonical_url        AS pivota_canonical_url,
      cp.title                AS catalog_title
    `;
    // Brand-scoped public cards must point at a PDP that the serving contract
    // accepts, so external seeds are resolved through attached_product_key.
    const orderClause = orderByRecency
      ? 'ORDER BY eps.updated_at DESC NULLS LAST, eps.created_at DESC NULLS LAST'
      : '';
    if (!includeAttached) return [];
    // Every bind is pushed at the moment its text is added, so a clause that is
    // skipped can never leave an unreferenced parameter behind (42P18 kills the
    // whole statement, see #2207).
    const headParams = [market, tool];
    const headBind = (value) => {
      headParams.push(value);
      return `$${headParams.length}`;
    };
    // `tool = ANY(ARRAY['*', $2])`, not `(tool = '*' OR tool = $2)`: the OR split every branch into two
    // bitmap arms, and whenever the planner served one arm from an index without the identity condition it
    // kept the identity as a Filter for the whole heap scan, re-extracting the brand from seed_data per row.
    // The array form is the same rows and one index scan whose condition carries market, tool and identity.
    const scanScopeSql = `${brandSeedScanPredicateSql('eps')}
            AND eps.market = $1
            AND eps.tool = ANY(ARRAY['*', $2]::text[])`;
    // Each alias probe is its OWN branch of a UNION, not another OR'd filter on
    // one scan. An OR chain makes PostgreSQL re-evaluate the 10-path JSONB
    // identity once per clause per row, so cost grows with alias count and the
    // planner abandons the index entirely past ~6 clauses — measured at 5.4-11.7x
    // SLOWER than the predicate this replaces. As UNION branches each probe is a
    // single comparison the index answers on its own, and the outer query then
    // touches only the ids that matched.
    const branch = (identitySql, clause) => `
          SELECT eps.id
          FROM external_product_seeds eps
          WHERE ${scanScopeSql}
            AND ${identitySql} ${clause}`;
    // An alias with a prefix arm needs no equality arm: `alias%` already matches
    // `alias` exactly, so binding both doubled the branch work for nothing.
    const equalityOnlyAliases = identityAliases.filter((alias) => !identityPrefixAliases.includes(alias));
    const brandBranches = [];
    if (identityAliases.length && equalityOnlyAliases.length) {
      brandBranches.push(branch(seedBrandIdentitySql('eps'), `= ANY(${headBind(equalityOnlyAliases)}::text[])`));
    }
    for (const alias of uncoveredPrefixKeys(identityPrefixAliases)) {
      const identity = seedBrandIdentitySql('eps');
      brandBranches.push(`
          SELECT eps.id
          FROM external_product_seeds eps
          WHERE ${scanScopeSql}
            AND ${identityPrefixRangeSql(identity, headBind(alias), headBind(identityPrefixUpperBound(alias)))}`);
    }
    // The domain chain is EQUALITY ONLY. The predicate this replaces compared it with
    // `= ANY($6)` and never prefix-matched it, and a prefix over a domain-derived brand
    // pulls in unrelated merchants: "mixsoon" would reach mixsoonish-teashop.com, "rare"
    // would reach rareearthminerals.com. Widening brand pages is not this PR's business.
    if (identityAliases.length) {
      brandBranches.push(branch(seedDomainIdentitySql('eps'), `= ANY(${headBind(identityAliases)}::text[])`));
    }
    // Candidate ids are resolved in their OWN statement, then the rows are fetched
    // by primary key. Keeping the union as a CTE of the fetch made the outer query
    // seq-scan the table again from 8 branches on: PostgreSQL estimates a
    // parameterized LIKE / `= ANY` over an expression index at ~16% of the table
    // (3,192 of 20,320 rows measured) where it returns ~17, so it hash-joined
    // against a full scan instead of probing the key. An id list takes that
    // estimate out of the decision — every row fetch is a pkey lookup.
    //
    // The old unattached partial-index path could expose ext_* or stale sig_*
    // routes that PDP rejects, so public brand recall still requires the serving
    // catalog join — and that join still runs AFTER the probe, so LIMIT applies to
    // rows that passed the trust gate, exactly as before, not to candidates.
    //
    // The fetch picks its rows BEFORE it reads them. The single-statement form joined every candidate,
    // sorted them all, and then read seed_data for the kept rows through ~33 separate `seed_data->...`
    // expressions, each of which detoasts the row's whole seed_data (~56KB on average) again. In prod on
    // 2026-09-17, Fenty Beauty's 784 candidates took 193.8ms that way. Now:
    //   1. `picked` joins and orders ids only, and applies the LIMIT, so the gate still runs before the
    //      LIMIT exactly as before;
    //   2. the wide columns are read for the picked rows only, from a seed_data detoasted ONCE per row by
    //      a lateral that cannot be inlined (OFFSET 0). `seed_data || '{}'` returns a new in-memory value;
    //      it only differs from seed_data when seed_data is not an object, and every read below is a
    //      text-key path, which yields NULL on an array or scalar either way.
    // Same rows, same order: 48.7ms for Fenty. Without an ORDER BY (brand-only pages) the kept rows were
    // an arbitrary subset before and still are.
    const detoastedSelectColumns = attachedSelectColumns.replace(/\beps\.seed_data\b/g, 'sd.seed_data');
    const fetchByIdSql = `
        WITH picked AS MATERIALIZED (
          SELECT eps.id
          FROM external_product_seeds eps
          JOIN catalog_products cp ON cp.product_key = eps.attached_product_key
          ${buildDiscoveryCatalogServingGateJoinSql('cp')}
          WHERE eps.id = ANY($1::text[])
            -- A seed with no currency is not servable; here, not in the index-driven id probes,
            -- so their plans are untouched (see buildDiscoveryAttachedSeedServingExistsSql). The
            -- column alone: this CTE must not detoast seed_data (see the note above).
            AND ${seedHasColumnPriceCurrencySql('eps')}
          ${orderClause}
          LIMIT $2
        )
        SELECT ${detoastedSelectColumns}
        FROM picked
        JOIN external_product_seeds eps ON eps.id = picked.id
        JOIN catalog_products cp ON cp.product_key = eps.attached_product_key
        CROSS JOIN LATERAL (SELECT eps.seed_data || '{}'::jsonb AS seed_data OFFSET 0) sd
        ${orderClause}
      `;
    // The candidate list is deliberately UNBOUNDED. Binding it back as an id array is what makes the
    // fetch a key probe instead of a re-planned semi-join, and that array is also what puts a cliff at
    // the far end: the measured crossover where this shape stops beating the predicate it replaces is
    // ~13,000 candidates, with the array cost dominating from ~25,000. Prod's ENTIRE attached-seed
    // population is 11,817 rows and the largest brand page probes 784, so neither is reachable.
    // Do not add a cap here: a cap truncates BEFORE the fetch's ORDER BY, so it would drop the newest
    // rows rather than the ones the ranking would have dropped.
    const idsOf = (res) => uniqStrings(
      (Array.isArray(res?.rows) ? res.rows : []).map((row) => String(row?.id || '').trim()).filter(Boolean),
      Number.MAX_SAFE_INTEGER,
    );
    let rows = [];
    if (identityAliases.length) {
      const brandIdsSql = `
        WITH brand_seed_ids AS (
          ${brandBranches.join('\n          UNION')}
        )
        SELECT id FROM brand_seed_ids
      `;
      const brandIds = idsOf(await query(brandIdsSql, headParams));
      if (brandIds.length) {
        const headRes = await query(fetchByIdSql, [brandIds, safeLimit]);
        rows = Array.isArray(headRes?.rows) ? [...headRes.rows] : [];
      }
    }
    if (rows.length < safeLimit) {
      // Same match as the EXISTS/unnest form this replaces — a title that starts
      // with an alias followed by a space — but each alias is its own UNION branch,
      // so idx_external_seeds_attached_title_prefix_v1 answers each one instead of
      // the title expression being evaluated for every attached seed.
      // likePrefixPattern escapes % and _: "100% PURE" is a real brand, and an
      // unescaped % matched everything AND defeated the index's prefix scan.
      const titleParams = [market, tool];
      const titleBind = (value) => {
        titleParams.push(value);
        return `$${titleParams.length}`;
      };
      const titleSql = seedTitleSql('eps');
      const titleBranches = normalizedAliases.map((alias) => `
            SELECT eps.id
            FROM external_product_seeds eps
            WHERE ${brandSeedScanPredicateSql('eps')}
              AND eps.market = $1
              AND (eps.tool = '*' OR eps.tool = $2)
              AND ${titleSql} LIKE ${titleBind(likePrefixPattern(alias, ' '))}`);
      // Two statements for the same reason as the brand lane: an id probe cannot be
      // mis-planned, a semi-join against an estimated CTE can.
      const titleIdsSql = `
          WITH title_seed_ids AS (
            ${titleBranches.join('\n            UNION')}
          )
          SELECT id FROM title_seed_ids
        `;
      const titleIds = idsOf(await query(titleIdsSql, titleParams));
      const titleRes = titleIds.length
        ? await query(fetchByIdSql, [titleIds, Math.max(0, safeLimit - rows.length)])
        : null;
      const seenIds = new Set(rows.map((row) => String(row?.id || '').trim()).filter(Boolean));
      for (const row of Array.isArray(titleRes?.rows) ? titleRes.rows : []) {
        const id = String(row?.id || '').trim();
        if (id && seenIds.has(id)) continue;
        if (id) seenIds.add(id);
        rows.push(row);
        if (rows.length >= safeLimit) break;
      }
    }
    return rows
      .map((row) => buildExternalSeedBrandSearchProduct(row))
      .filter(Boolean);
  } catch (err) {
    logger.warn(
      {
        err: err?.message || String(err),
        brand_aliases: normalizedAliases,
      },
      'brand scoped discovery external query failed',
    );
    if (Array.isArray(failures)) failures.push('external_seed');
    return [];
  }
}

async function fetchBrandScopedInternalCatalogCandidates({ brandAliases = [], limit = 120, failures = null } = {}) {
  if (!process.env.DATABASE_URL) return [];
  const normalizedAliases = uniqStrings(
    brandAliases.map((alias) => normalizeBrandText(alias)).filter(Boolean),
    16,
  );
  if (!normalizedAliases.length) return [];
  const compactAliases = uniqStrings(
    normalizedAliases.map((alias) => compactBrandToken(alias)).filter(Boolean),
    16,
  );

  const safeLimit = clampInt(limit, Math.max(limit, 120), 24, 400);

  try {
    const normalizedProductJsonTextSql = (key) =>
      `trim(regexp_replace(lower(coalesce(product_data->>'${key}', '')), '[^a-z0-9]+', ' ', 'g'))`;
    const compactProductJsonTextSql = (key) =>
      `regexp_replace(lower(coalesce(product_data->>'${key}', '')), '[^a-z0-9]+', '', 'g')`;
    const res = await query(
      `
        SELECT merchant_id, product_data
        FROM products_cache
        WHERE (expires_at IS NULL OR expires_at > now())
          AND ${activeProductsCacheSourceWhere('products_cache')}
          AND COALESCE(lower(product_data->>'status'), 'active') = 'active'
          AND merchant_id <> $1
          AND (
            lower(coalesce(product_data->>'brand', '')) = ANY($2::text[])
            OR lower(coalesce(product_data->>'brand_name', '')) = ANY($2::text[])
            OR lower(coalesce(product_data->>'vendor', '')) = ANY($2::text[])
            OR lower(coalesce(product_data->>'vendor_name', '')) = ANY($2::text[])
            OR lower(coalesce(product_data->>'manufacturer', '')) = ANY($2::text[])
            OR ${normalizedProductJsonTextSql('brand')} = ANY($2::text[])
            OR ${normalizedProductJsonTextSql('brand_name')} = ANY($2::text[])
            OR ${normalizedProductJsonTextSql('vendor')} = ANY($2::text[])
            OR ${normalizedProductJsonTextSql('vendor_name')} = ANY($2::text[])
            OR ${normalizedProductJsonTextSql('manufacturer')} = ANY($2::text[])
            OR ${compactProductJsonTextSql('brand')} = ANY($4::text[])
            OR ${compactProductJsonTextSql('brand_name')} = ANY($4::text[])
            OR ${compactProductJsonTextSql('vendor')} = ANY($4::text[])
            OR ${compactProductJsonTextSql('vendor_name')} = ANY($4::text[])
            OR ${compactProductJsonTextSql('manufacturer')} = ANY($4::text[])
            OR EXISTS (
              SELECT 1
              FROM unnest($2::text[]) AS alias
              WHERE lower(coalesce(product_data->>'title', product_data->>'name', '')) LIKE alias || ' %'
            )
          )
        ORDER BY cached_at DESC NULLS LAST, id DESC
        LIMIT $3
      `,
      [EXTERNAL_SEED_MERCHANT_ID, normalizedAliases, safeLimit, compactAliases],
    );
    return (res.rows || [])
      .map((row) => {
        if (!row?.product_data || !row?.merchant_id) return null;
        return {
          ...row.product_data,
          merchant_id: String(row.merchant_id).trim(),
        };
      })
      .filter(Boolean);
  } catch (err) {
    logger.warn(
      {
        err: err?.message || String(err),
        brand_aliases: normalizedAliases,
      },
      'brand scoped discovery internal query failed',
    );
    if (Array.isArray(failures)) failures.push('internal_catalog');
    return [];
  }
}

// Commerce-index canonical brand-page reader.
// Queries `agent_pdp_view` (one row per canonical product, aggregated offers across
// merchants) joined to `catalog_products` for canonical identity. Returns products
// with `pivota_signature_id` so the frontend builds /products/sig_* URLs that route
// to the Pivota canonical PDP — not a single-merchant product cache view.
//
// Gated by env var BRAND_PAGE_USES_COMMERCE_INDEX (handled by the caller). This
// function does not check the flag itself; it's just the canonical reader.
//
// `catalog_row_trust.serving_decision='public'` is enforced via inner JOIN so we
// only surface products the trust contract has marked ready for serving. The query
// fails open (logged warn + returns []) if the trust table isn't present yet.
function buildDiscoveryCatalogServingGateJoinSql(catalogAlias = 'cp') {
  const alias = String(catalogAlias || 'cp').trim() || 'cp';
  return `JOIN catalog_row_trust crt
        ON crt.subject_type = 'product'
       AND crt.subject_key = ${alias}.product_key
       AND crt.serving_decision = 'public'`;
}

// A producer-owned official listing keeps its offer seller namespace when apply
// adopts the CP/SKU seller of record. Admit that exact persisted listing, not an
// arbitrary merchant sharing a product key or a source-system label alone.

function buildDiscoveryAttachedSeedServingExistsSql(seedAlias = 'external_product_seeds') {
  const alias = String(seedAlias || 'external_product_seeds').trim() || 'external_product_seeds';
  // A seed with no currency is not servable (Peng 2026-09-26): the card formatter stamps 'USD' on
  // it, so after recall it would read as a US price. The invoke door's servingCurrencyGuard then
  // enforces WHICH currency -- this feed receives no buyer market.
  return `
    ${alias}.attached_product_key IS NOT NULL
    AND ${seedHasPriceCurrencySql(alias)}
    AND EXISTS (
      SELECT 1
      FROM catalog_products cp_serving
      ${buildDiscoveryCatalogServingGateJoinSql('cp_serving')}
      WHERE cp_serving.product_key = ${alias}.attached_product_key
    )
  `;
}

// Product identity first, merchant identity second.
//
// The row is keyed by `pivota_signature_id` — the canonical product — and the
// merchant is resolved off it: a connected first-party catalog row when one
// exists, otherwise the external-seed mirror. Shared by the brand-page reader
// and the generic browse reader so both spell identity the same way.
function canonicalCategoryPath(value) {
  const parts = Array.isArray(value) ? value : typeof value === 'string' ? value.split('/') : [];
  return parts.filter((part) => typeof part === 'string' && part.trim()).map((part) => part.trim());
}

// The stored category path expressed in the SAME domain vocabulary the profile's
// dominantDomain uses (DOMAIN_KEYWORDS keys). agent_pdp_view stores a bare leaf
// for most rows ('Serum', 'Face Cream', 'Beauty Product', 'gift-set') or NULL,
// so its first segment is not a domain; comparing it raw to 'beauty' refused
// every such history as a domain conflict. A taxonomy root is used as-is, a leaf
// is classified by the stored labels only (never the brand or caller text), and
// an unclassifiable single leaf is unknown (null).
function canonicalStoredDomain(value) {
  const path = canonicalCategoryPath(value);
  if (!path.length) return null;
  const root = normalizeText(path[0]);
  if (root === 'fashion') return 'apparel';
  if (Object.prototype.hasOwnProperty.call(DOMAIN_KEYWORDS, root)) return root;
  const labelled = inferExplicitDomainFromLabels(path);
  if (labelled) return labelled;
  return path.length > 1 ? root : null;
}

// History domain of a canonical product: the listing's own taxonomy (the path
// the public PDP serves) first, then the view's stored path. Both are stored
// catalog data; neither brand nor caller text is consulted.
function canonicalHistoryProductDomain(product) {
  return canonicalStoredDomain(product?.stored_listing_category_path) || canonicalStoredDomain(product?.category_path);
}

function mapCanonicalIndexRowToProduct(row) {
  const categoryPath = canonicalCategoryPath(row.category_path);
  const productId = String(row.pivota_signature_id || '').trim();
  if (!productId) return null;
  const offers = Array.isArray(row.offers) ? row.offers : null;
  const imageUrls = Array.isArray(row.image_urls) ? row.image_urls : [];
  const priceMin = Number(row.price_min);
  // Prefer the first-party catalog row when one exists. The legacy mapper
  // hardcoded merchant_id='external_seed', which works for Pivota-seeded
  // brands like Fenty but mangles every first-party brand (MOYU, GR,
  // PawStyle, etc.) — they ship without the real merchant/platform that
  // downstream hydration needs.
  const firstPartyMerchantId = row.first_party_merchant_id
    ? String(row.first_party_merchant_id)
    : null;
  const isFirstParty = !!firstPartyMerchantId;
  const merchantId = isFirstParty ? firstPartyMerchantId : 'external_seed';
  const platform = isFirstParty
    ? (row.first_party_platform ? String(row.first_party_platform) : 'shopify')
    : 'external_seed';
  const sourceProductId = isFirstParty
    ? (row.first_party_source_product_id != null ? String(row.first_party_source_product_id) : null)
    : (row.external_product_id != null ? String(row.external_product_id) : null);
  const productKey = isFirstParty
    ? (row.first_party_product_key ? String(row.first_party_product_key) : null)
    : (row.external_product_key ? String(row.external_product_key) : null);
  const product = {
    id: productId,
    product_id: productId,
    merchant_id: merchantId,
    platform,
    pivota_signature_id: productId,
    ...(sourceProductId ? { source_product_id: sourceProductId } : {}),
    ...(productKey ? (isFirstParty ? { product_key: productKey } : { external_product_key: productKey }) : {}),
    ...(!isFirstParty && row.external_product_id ? { external_product_id: String(row.external_product_id) } : {}),
    ...(row.content_key ? { content_key: String(row.content_key) } : {}),
    // The external identity every other lane already serves. `merchant_id`
    // stays the 'external_seed' convention both lanes share; the real seller is
    // carried in merchant_name, and the seed id / merchant canonical URL /
    // destination URL are what the PDP purchase flow, the JSON-LD, and the
    // consumer's servability check read. Without them this reader emitted a
    // product the UI dropped as unservable — 24 in, 0 rendered — while the
    // seed lane's identical products rendered, because only the seed lane
    // carried these fields.
    ...(!isFirstParty && row.external_seed_id ? { external_seed_id: String(row.external_seed_id) } : {}),
    // From the catalog row's brand, not from seed_data — see the lateral above
    // for why reading seed_data here cost 6x. Verified against the live seed
    // lane over its 24 served products: 22 identical, 2 differing only in case.
    ...(!isFirstParty && (row.external_brand || row.brand)
      ? { merchant_name: String(row.external_brand || row.brand) }
      : {}),
    ...(!isFirstParty && row.external_canonical_url
      ? { merchant_canonical_url: String(row.external_canonical_url) }
      : {}),
    ...(!isFirstParty && (row.external_destination_url || row.external_canonical_url)
      ? { destination_url: String(row.external_destination_url || row.external_canonical_url) }
      : {}),
    ...(!isFirstParty && sourceProductId ? { platform_product_id: sourceProductId } : {}),
    // pivota_canonical_url is deliberately NOT emitted.
    //
    // The mapper's old `row.canonical_url` was a dead read (neither reader
    // selected it), so this field has never been populated here. Sourcing it
    // from catalog_products.pivota_canonical_url was tried and REVERTED: that
    // column is minted from its OWN row's sig, and the ext_seed lateral resolves
    // a row by content_key, so for 49 servable rows the URL named a DIFFERENT
    // product than the one being served. agent-ui's resolveProductRouteId reads
    // pivota_canonical_url BEFORE pivota_signature_id, so the card would have
    // rendered product A and linked to product B's PDP. 385 of those rows also
    // hold an off-site retailer URL in that column, which would publish a
    // competitor link under a field named "the Pivota canonical".
    //
    // Omitting it is both correct and the status quo: agent-ui falls back to
    // pivota_signature_id, which is always this product.
    title: String(row.title || '').trim() || productId,
    ...(row.description ? { description: String(row.description) } : {}),
    ...(row.brand ? { brand: String(row.brand), vendor: String(row.brand) } : {}),
    ...(row.image_url ? { image_url: String(row.image_url) } : {}),
    ...(imageUrls.length ? { image_urls: imageUrls, images: imageUrls } : {}),
    price: Number.isFinite(priceMin) ? priceMin : null,
    currency: String(row.currency || 'USD').trim() || 'USD',
    ...(offers ? { offers, offers_count: Number(row.offer_count) || offers.length } : {}),
    ...(categoryPath.length
      ? { category_path: categoryPath, category: categoryPath[categoryPath.length - 1] }
      : {}),
    source: 'commerce_index',
  };
  if (Object.prototype.hasOwnProperty.call(row, 'price_checked_at')) {
    const checked = row.price_checked_at;
    product[PRICE_READ_AT] = checked instanceof Date
      ? checked.toISOString()
      : (typeof checked === 'string' && checked.trim() ? checked.trim() : null);
  }
  return product;
}

// The own offers the strict-public readers price a card from. Unscoped: market 'US' and currency
// 'USD', exactly as before (the statement stays byte-identical). Scoped (buyerMarketOfferScope,
// flag BUYER_MARKET_OFFER_SCOPE): the buyer's CURRENCY alone, like canonical search and the
// agent_pdp_view summary -- catalog_offers.market is a DEFAULT 'US' most writers never set, and
// older SGD rows are stored market 'US'. The currency is a validated ISO code there.
function strictOwnOfferMarket(marketScope) {
  return marketScope
    ? { market: null, currency: marketScope.currency, marketSql: '' }
    : { market: 'US', currency: 'USD', marketSql: "co.market = 'US' AND " };
}

// Scoped strict readers only: keep a row BEFORE the page LIMIT only when some public, live own
// listing of its content_key has an in-stock own offer in the buyer's currency -- the own_offers
// lateral's test, minus its one chosen listing (the lateral still decides the served offers).
// Without it the reader took the newest N rows and filtered afterwards, so an SG page held the
// few SGD rows that happened to be among the newest. Relies on catalog_products(content_key),
// catalog_row_trust(subject_type, subject_key) and catalog_offers(product_key), the lateral's own
// lookups.
const DISCOVERY_OLD_PRICE_WITHHOLD_FLAG = 'DISCOVERY_FEED_OLD_PRICE_WITHHOLD';
const DISCOVERY_PRICE_CHECKED_AT_MISSING_RETRY_MS = 10 * 60 * 1000;
let discoveryPriceCheckedAtMissingUntil = 0;

function getDiscoveryOldPriceWithholdMode(env = process.env) {
  // Partner sandbox: copied catalog prices are fresh there (src/config/sandbox.js).
  // eslint-disable-next-line global-require
  if (require('../config/sandbox').copiedPricesAreFresh(env)) return 'off';
  const value = String(env?.[DISCOVERY_OLD_PRICE_WITHHOLD_FLAG] ?? '').trim().toLowerCase();
  return value === 'shadow' || value === 'on' ? value : 'off';
}

function isDiscoveryPriceCheckedAtColumnKnownMissing(now = Date.now()) {
  return now < discoveryPriceCheckedAtMissingUntil;
}

function isMissingDiscoveryPriceCheckedAtColumnError(err) {
  const message = String(err?.message || err || '');
  return String(err?.code || '') === '42703' && message.includes('price_checked_at');
}

function markDiscoveryPriceCheckedAtColumnMissing(now = Date.now()) {
  discoveryPriceCheckedAtMissingUntil = now + DISCOVERY_PRICE_CHECKED_AT_MISSING_RETRY_MS;
}

function resetDiscoveryPriceCheckedAtColumnMissingForTest() {
  discoveryPriceCheckedAtMissingUntil = 0;
}

/**
 * Standing of one discovery/pool row's price: 'unpriced' | 'answered' | 'fresh' | 'old' | 'undated'.
 * Reuses searchOldPrice.priceStanding (7-day window + merchant_live/merchant_cache). Unlike
 * searchOldPrice (which leaves unasked rows priced on the public search bridge), discovery feed
 * and buyer-market pool rows with no price check date classify as 'undated' so shadow counts
 * them and on leaves them out.
 */
function discoveryPriceStanding(row, nowMs = Date.now()) {
  const standing = priceStanding(row, nowMs);
  return standing === 'unasked' ? 'undated' : standing;
}

function evaluateDiscoveryOldPrices(
  rows,
  {
    mode = getDiscoveryOldPriceWithholdMode(),
    nowMs = Date.now(),
    lane = 'browse_feed',
    surface = null,
    market = null,
    candidateSource = null,
    log = logger,
  } = {},
) {
  const list = Array.isArray(rows) ? rows : [];
  if (mode === 'off') return { rows: list, mode, counts: null };
  const standings = list.map((row) => discoveryPriceStanding(row?.raw || row, nowMs));
  const loses = (standing) => standing === 'old' || standing === 'undated';
  const counts = { rows: list.length, answered: 0, fresh: 0, old: 0, undated: 0, unpriced: 0, lose_price: 0 };
  for (const standing of standings) {
    if (Object.prototype.hasOwnProperty.call(counts, standing)) counts[standing] += 1;
    if (loses(standing)) counts.lose_price += 1;
  }
  if (log && typeof log.info === 'function') {
    try {
      log.info(
        {
          mode,
          lane,
          ...(surface ? { surface } : {}),
          ...(market ? { market } : {}),
          ...(candidateSource ? { candidate_source: candidateSource } : {}),
          ...counts,
        },
        'discovery_feed_old_price',
      );
    } catch (_) {
      // Telemetry never breaks serving.
    }
  }
  const filtered = mode === 'on' && counts.lose_price > 0
    ? list.filter((_row, index) => !loses(standings[index]))
    : list;
  return { rows: filtered, mode, counts };
}

function freshOfferPriceSql(enabled) {
  if (!enabled) return '';
  return `
              AND co.price_checked_at IS NOT NULL
              AND co.price_checked_at >= NOW() - INTERVAL '7 days'`;
}

function scopedOwnOfferExistsSql(marketScope, { requireFreshPrice = false } = {}) {
  if (!marketScope) return '';
  return `AND EXISTS (
            SELECT 1
            FROM catalog_products own_cp
            JOIN catalog_row_trust own_trust ON own_trust.subject_type = 'product'
              AND own_trust.subject_key = own_cp.product_key AND own_trust.serving_decision = 'public'
            JOIN catalog_offers co ON co.product_key = own_cp.product_key
            WHERE own_cp.content_key = apv.content_key
              AND own_cp.sync_status = 'live' AND own_cp.suppression_reason IS NULL
              AND ${buildCanonicalOwnOfferSellerSql({ currency: marketScope.currency })}
              AND co.currency = '${marketScope.currency}' AND co.availability = 'in_stock'
              AND co.suppressed_at IS NULL AND co.suppression_reason IS NULL
              AND coalesce(co.merchant_effective_price, co.list_price) > 0${freshOfferPriceSql(requireFreshPrice)}
          )`;
}

async function fetchBrandScopedCanonicalCandidates({
  brandAliases = [],
  limit = 120,
  failures = null,
  strictPublicSource = false,
  exactBrandQuery = false,
  withListingCategory = false,
  marketScope = null,
  marketPricesColumn = true,
  oldPriceMode = getDiscoveryOldPriceWithholdMode(),
  priceCheckedAtColumn = true,
} = {}) {
  if (!process.env.DATABASE_URL) return [];
  const own = strictOwnOfferMarket(marketScope);
  // The non-strict reader prices a card from agent_pdp_view; for a scoped buyer it also reads the
  // per-market summary (pivota-backend migration 263) -- unless that column is known to be absent.
  const readMarketPrices = Boolean(marketScope) && !strictPublicSource && marketPricesColumn &&
    !isMarketPricesColumnKnownMissing();
  const readPriceCheckedAt = strictPublicSource && oldPriceMode !== 'off' && priceCheckedAtColumn &&
    !isDiscoveryPriceCheckedAtColumnKnownMissing();
  const requireFreshOfferPrice = readPriceCheckedAt && oldPriceMode === 'on';
  const normalizedAliases = uniqStrings(
    brandAliases.map((alias) => exactBrandQuery
      ? String(alias || '').trim().toLowerCase()
      : normalizeBrandText(alias)).filter(Boolean),
    16,
  );
  if (!normalizedAliases.length) return [];
  const compactAliases = uniqStrings(
    normalizedAliases.map((alias) => compactBrandToken(alias)).filter(Boolean),
    16,
  );

  const safeLimit = clampInt(limit, Math.max(limit, 120), 24, 400);
  const gateJoinSql = '';
  const gateWhereSql = `AND EXISTS (
            SELECT 1 FROM catalog_products cp_trust
            JOIN catalog_row_trust crt
              ON crt.subject_type = 'product' AND crt.subject_key = cp_trust.product_key
            WHERE cp_trust.content_key = apv.content_key
              AND crt.serving_decision = 'public'
              ${exactBrandQuery ? 'AND lower(cp_trust.brand) = ANY($1::text[])' : ''}
              ${strictPublicSource ? "AND cp_trust.sync_status = 'live' AND cp_trust.suppression_reason IS NULL" : ''}
          )`;
  try {
    const res = await query(
      `
        WITH brand_match AS (${canonicalBrandMatchSql({ alias: 'cp', lowerAliasesParam: '$1', compactAliasesParam: '$2' })}
        ),
        -- The page is picked BEFORE the two identity laterals run. Every filter and the ordering that decide
        -- which rows are served live here, so the laterals run for the kept rows only instead of for every
        -- brand match (Fenty Beauty: 754 matches for 120 served; 103ms -> 50ms in prod on 2026-09-17, same
        -- rows in the same order).
        picked AS MATERIALIZED (
          SELECT apv.content_key, apv.refreshed_at
          FROM agent_pdp_view apv
          JOIN brand_match bm ON bm.content_key = apv.content_key
          ${gateJoinSql}
          WHERE apv.pivota_signature_id IS NOT NULL
            ${gateWhereSql}${strictPublicSource && marketScope ? `
            ${scopedOwnOfferExistsSql(marketScope, { requireFreshPrice: requireFreshOfferPrice })}` : ''}
            ${exactBrandQuery ? 'AND lower(apv.brand) = ANY($1::text[])' : ''}
          ORDER BY apv.refreshed_at DESC NULLS LAST${strictPublicSource ? ', apv.pivota_signature_id ASC' : ''}
          LIMIT $3
        )
        SELECT
          apv.content_key,
          apv.pivota_signature_id,
          first_party.merchant_id AS first_party_merchant_id,
          first_party.platform AS first_party_platform,
          first_party.source_product_id AS first_party_source_product_id,
          first_party.product_key AS first_party_product_key,
          ext_seed.source_product_id AS external_product_id,
          ext_seed.product_key AS external_product_key,
          ext_seed.brand AS external_brand,
          ext_seed.canonical_url AS external_canonical_url,
          ext_seed.seed_id AS external_seed_id,
          ext_seed.destination_url AS external_destination_url,
          apv.brand,
          apv.title,
          apv.description,
          apv.image_url,
          apv.image_urls,
          ${strictPublicSource ? `'${own.currency}'` : 'apv.currency'} AS currency,
          ${strictPublicSource ? 'own_offers.price_min' : 'apv.price_min'} AS price_min,
          ${strictPublicSource ? 'own_offers.price_max' : 'apv.price_max'} AS price_max,
          ${strictPublicSource ? 'own_offers.offer_count' : 'apv.offer_count'} AS offer_count,
          ${strictPublicSource ? 'own_offers.offers' : 'apv.offers'} AS offers,${readPriceCheckedAt ? `
          own_offers.price_checked_at AS price_checked_at,` : ''}${readMarketPrices ? `
          ${marketPricesFreshSql('apv')} AS market_prices,` : ''}
          apv.category_path${withListingCategory ? `,
          -- The listing's own taxonomy (catalog_products.category_path): the
          -- slash path the public PDP serves as product.category_path. Read
          -- only for history domain checks; never served from here.
          (SELECT listing_path.category_path FROM catalog_products listing_path
            WHERE listing_path.product_key = coalesce(first_party.product_key, ext_seed.product_key)) AS listing_category_path` : ''}
        FROM picked
        JOIN agent_pdp_view apv ON apv.content_key = picked.content_key
        LEFT JOIN LATERAL (
          SELECT cp.merchant_id, cp.platform, cp.source_product_id, cp.product_key
          FROM catalog_products cp
          WHERE cp.content_key = apv.content_key
            -- ADR-009: a connected-merchant (first-party) row is identified by
            -- platform, not merchant_id <> 'external_seed'. External seeds now
            -- mirror under per-brand observed sellers (merch_obs_…), which a
            -- merchant_id check mis-claimed as first-party (then dropped their
            -- external identity in the ext_seed lateral below).
            AND cp.platform <> 'external_seed'
            ${exactBrandQuery ? 'AND lower(cp.brand) = ANY($1::text[])' : ''}
            ${strictPublicSource ? "AND EXISTS (SELECT 1 FROM catalog_row_trust own_trust WHERE own_trust.subject_type = 'product' AND own_trust.subject_key = cp.product_key AND own_trust.serving_decision = 'public')" : ''}
            AND cp.sync_status = 'live'
            AND cp.suppression_reason IS NULL
          ORDER BY cp.updated_at DESC NULLS LAST
          LIMIT 1
        ) first_party ON TRUE
        LEFT JOIN LATERAL (
          -- The full external identity, not just the two ids. Every other lane
          -- serves the merchant name, the merchant canonical URL, the Pivota
          -- canonical URL and the seed id alongside the product; a reader that
          -- omits them emits a product the rest of the system treats as
          -- half-identified. Measured on prod 2026-08-18: 6,939/6,939 servable
          -- external_seed rows carry canonical_url here, 6,936 an active seed.
          SELECT
            cp.source_product_id,
            cp.product_key,
            cp.brand,
            cp.canonical_url,
            seed.id AS seed_id,
            seed.destination_url
          FROM catalog_products cp
          LEFT JOIN LATERAL (
            -- Only the two untoasted scalars. Reading ANY seed_data path here
            -- detoasts the row: external_product_seeds is 460MB against a 25MB
            -- heap, so a merchant-name coalesce cost 0.534ms x 406 loops and
            -- took this query 36ms -> 257ms (+614%) with the lateral and its
            -- index otherwise free. That is a 6x regression on the exact path
            -- the blank-page incident was a latency failure of, bought for a
            -- field CatalogProductCard -- the browse AND brand card -- does not
            -- render; the PDP resolves its own merchant from offers. Four of
            -- the six coalesce arms also matched ZERO rows across all 11,343
            -- active attached seeds. merchant_name now comes from cp.brand,
            -- already selected for free, which matched the live seed lane on
            -- 22 of its 24 served products (the other 2 differed only in case).
            SELECT eps.id, eps.destination_url
            FROM external_product_seeds eps
            WHERE eps.attached_product_key = cp.product_key
              AND eps.status = 'active'
            -- Prefer the seed that sells the SAME storefront the card's
            -- merchant_canonical_url names. 151 product_keys carry more than one
            -- active seed with a distinct destination, and this leg supplies the
            -- buyer's redirect while merchant_canonical_url comes from
            -- cp.canonical_url — so ordering by recency alone let one card show
            -- beautyofjoseon.com as the merchant and link the buy button to
            -- ohlolly.com. Both are real sellers, so this is a disagreement
            -- between two fields on one card, not a wrong destination; measured
            -- on all 10,222 live seeded rows it drops host mismatches 13 -> 0.
            --
            -- IS NOT DISTINCT FROM, and the IS NOT NULL guard, keep this
            -- expression non-NULL: ORDER BY bool DESC sorts NULLs FIRST, so
            -- a seed with no destination would otherwise win the pick.
            ORDER BY (
                       eps.destination_url IS NOT NULL
                       -- Require a PARSEABLE canonical host too. Without this,
                       -- two unparseable sides compare equal: a NULL or
                       -- uppercase-scheme cp.canonical_url yields a NULL host,
                       -- and a seed whose destination_url is relative or
                       -- malformed also yields NULL, so IS NOT DISTINCT FROM
                       -- scored them TRUE and PROMOTED the malformed seed above
                       -- a well-formed absolute one — a wrong buy link, not
                       -- merely a mismatched card. No such row exists today
                       -- (0 NULL/unparseable across 11,352 active seeds and
                       -- 12,514 external_seed catalog rows), so this closes a
                       -- latent inversion rather than a live one.
                       AND substring(cp.canonical_url from '^https?://([^/]+)') IS NOT NULL
                       -- Hosts are case-insensitive; lower() on both sides so a
                       -- scheme/host casing difference cannot demote the right
                       -- seed. IS NOT DISTINCT FROM keeps the whole expression
                       -- non-NULL, which matters because ORDER BY bool DESC
                       -- sorts NULLs FIRST.
                       AND lower(substring(eps.destination_url from '^https?://([^/]+)'))
                           IS NOT DISTINCT FROM lower(substring(cp.canonical_url from '^https?://([^/]+)'))
                     ) DESC,
                     eps.updated_at DESC NULLS LAST,
                     eps.id DESC
            LIMIT 1
          ) seed ON TRUE
          WHERE cp.content_key = apv.content_key
            -- ADR-009: match external-seed content by platform + accept both the
            -- legacy 'ext_%' id scheme AND observed sellers (merch_obs_…, whose
            -- crawl ids look like '<brand>_<market>_<id>'), so a merch_obs_ seed
            -- keeps its external_product_id/key for the redirect path.
            AND cp.platform = 'external_seed'
            AND (cp.source_product_id LIKE 'ext_%' OR cp.merchant_id LIKE 'merch_obs_%')
            AND cp.suppression_reason IS NULL
            ${exactBrandQuery ? 'AND lower(cp.brand) = ANY($1::text[])' : ''}
            ${strictPublicSource ? "AND EXISTS (SELECT 1 FROM catalog_row_trust own_trust WHERE own_trust.subject_type = 'product' AND own_trust.subject_key = cp.product_key AND own_trust.serving_decision = 'public')" : ''}
            AND cp.sync_status = 'live'
          -- 185 content_keys have more than one servable external_seed row, and
          -- this leg now supplies the BUYER'S REDIRECT (destination_url), not
          -- just ids. Picking by recency alone made that a coin flip across
          -- co-identified rows; prefer the row that is this very identity.
          --
          -- IS NOT DISTINCT FROM, not a plain equals. 211 live external_seed
          -- rows have a NULL pivota_signature_id, and NULL = sig is NULL, which
          -- ORDER BY DESC sorts FIRST (verified on the prod server:
          -- bool DESC yields NULL, true, false). A plain equals therefore handed
          -- the pick to an unidentified row ahead of the correctly matching
          -- one — worse than the recency-only ordering it replaced. This form
          -- is never NULL, so true sorts first and false last.
          ORDER BY (cp.pivota_signature_id IS NOT DISTINCT FROM apv.pivota_signature_id) DESC,
                   cp.updated_at DESC NULLS LAST,
                   cp.product_key ASC
          LIMIT 1
        ) ext_seed ON TRUE
        ${strictPublicSource ? `LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('offer_id', co.offer_id, 'product_key', co.product_key,
            'merchant_id', co.merchant_id, 'market', co.market, 'currency', co.currency,
            'price', coalesce(co.merchant_effective_price, co.list_price), 'availability', co.availability)
            ORDER BY co.offer_id) AS offers,
            min(coalesce(co.merchant_effective_price, co.list_price)) AS price_min,
            max(coalesce(co.merchant_effective_price, co.list_price)) AS price_max,
            count(*) AS offer_count${readPriceCheckedAt ? `,
            (array_agg(co.price_checked_at ORDER BY coalesce(co.merchant_effective_price, co.list_price) ASC, co.offer_id ASC))[1] AS price_checked_at` : ''}
          FROM catalog_offers co
          JOIN catalog_products own_cp ON own_cp.product_key = co.product_key
          JOIN catalog_row_trust own_trust ON own_trust.subject_type = 'product'
            AND own_trust.subject_key = own_cp.product_key AND own_trust.serving_decision = 'public'
          WHERE co.product_key = coalesce(first_party.product_key, ext_seed.product_key)
            AND own_cp.content_key = apv.content_key AND own_cp.sync_status = 'live' AND own_cp.suppression_reason IS NULL
            AND ${buildCanonicalOwnOfferSellerSql({ currency: own.currency })}
            AND ${own.marketSql}co.currency = '${own.currency}' AND co.availability = 'in_stock'
            AND co.suppressed_at IS NULL AND co.suppression_reason IS NULL
            AND coalesce(co.merchant_effective_price, co.list_price) > 0${freshOfferPriceSql(requireFreshOfferPrice)}
        ) own_offers ON TRUE` : ''}

        ORDER BY picked.refreshed_at DESC NULLS LAST${strictPublicSource ? ', apv.pivota_signature_id ASC' : ''}
      `,
      [normalizedAliases, compactAliases, safeLimit],
    );
    return (res.rows || []).filter((row) => !strictPublicSource || ((row.first_party_product_key || row.external_product_key) && Array.isArray(row.offers) && row.offers.length))
      .map((row) => {
        const product = mapCanonicalIndexRowToProduct(readMarketPrices ? applyMarketPricesToIndexRow(row, marketScope) : row);
        if (product && withListingCategory) product.stored_listing_category_path = row.listing_category_path ?? null;
        return product;
      })
      .filter(Boolean);
  } catch (err) {
    if (readMarketPrices && isMissingMarketPricesColumnError(err)) {
      // Migration 263 not applied here yet: remember it, and serve this request exactly as the
      // flag-off reader would.
      markMarketPricesColumnMissing();
      return fetchBrandScopedCanonicalCandidates({
        brandAliases, limit, failures, strictPublicSource, exactBrandQuery, withListingCategory,
        marketScope, marketPricesColumn: false, oldPriceMode, priceCheckedAtColumn,
      });
    }
    if (readPriceCheckedAt && isMissingDiscoveryPriceCheckedAtColumnError(err)) {
      markDiscoveryPriceCheckedAtColumnMissing();
      return fetchBrandScopedCanonicalCandidates({
        brandAliases, limit, failures, strictPublicSource, exactBrandQuery, withListingCategory,
        marketScope, marketPricesColumn, oldPriceMode, priceCheckedAtColumn: false,
      });
    }
    const message = String(err?.message || err || '');
    if (
      err?.code === 'NO_DATABASE' ||
      (message.includes('agent_pdp_view') && message.includes('does not exist')) ||
      (message.includes('index_pipeline_state') && message.includes('does not exist')) ||
      (message.includes('catalog_row_trust') && message.includes('does not exist'))
    ) {
      // Migrations not applied yet — fail open, caller falls back to legacy path.
      if (Array.isArray(failures)) failures.push('canonical_relation_missing');
      return [];
    }
    logger.warn(
      {
        err: message,
        brand_aliases: normalizedAliases,
      },
      'brand scoped commerce-index query failed',
    );
    if (Array.isArray(failures)) {
      failures.push('canonical');
      // Callers that must not add load to a stressed primary read this marker.
      if (isDiscoveryDatabaseStressError(err)) failures.push('canonical_database_stress');
    }
    return [];
  }
}

// Generic browse recalled from the canonical sig index rather than the legacy
// external-seed lane.
//
// The seed lane recalls by facets the servable corpus does not carry: measured
// 2026-08-17, the two cohorts that actually clear the serving gate
// (external_brand_crawl 1,135 rows, catalog_enrichment_agent_v1 1,637) have ZERO
// `derived.recall.category` and ZERO `derived.recall.vertical` between them, so
// the curated head and the indexed ladder can never match them and browse fell
// through to a 78-statement sweep that returned 9 products. The canonical index
// is keyed the way the catalog is now keyed — one row per `pivota_signature_id`,
// merchant resolved off the identity — and 2,467 of its 2,471 servable rows
// carry a category.
//
// Default off. Flip DISCOVERY_BROWSE_USES_CANONICAL_SIG per environment once the
// corpus backfill has run, so the cutover is observable rather than implicit.
function browseUsesCanonicalSig() {
  const raw = String(process.env.DISCOVERY_BROWSE_USES_CANONICAL_SIG || '')
    .trim()
    .toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

// Returns `null` when the index is unreadable in a way the caller should treat
// as "not available yet" (no DATABASE_URL, migrations not applied) and an array
// otherwise. A REAL failure — timeout, dropped connection, schema drift — is
// rethrown, never flattened to an empty array.
//
// Flattening every error to [] is what made an outage indistinguishable from an
// empty catalog: the caller then recorded the provider as a 200 with zero rows,
// which counts as a successful provider, which suppresses
// DiscoveryCatalogUnavailableError and lets a dead database render as a healthy
// empty page — and makes the discovery smoke gate pass on it.
//
// The request carries no category scope in practice: the only call site is
// gated on isGenericNoSignalDiscoveryRequest, which is false whenever a category
// scope is set. No category branch is built here for that reason.
async function fetchCanonicalSigBrowseCandidates({
  limit = 120,
  signatureIds = null,
  marketScope = null,
  oldPriceMode = getDiscoveryOldPriceWithholdMode(),
  priceCheckedAtColumn = true,
} = {}) {
  if (!process.env.DATABASE_URL) return null;
  const own = strictOwnOfferMarket(marketScope);
  const readPriceCheckedAt = !signatureIds && oldPriceMode !== 'off' && priceCheckedAtColumn &&
    !isDiscoveryPriceCheckedAtColumnKnownMissing();
  const requireFreshOfferPrice = readPriceCheckedAt && oldPriceMode === 'on';
  const safeLimit = clampInt(limit, Math.max(limit, 120), 24, 400);
  const params = signatureIds ? [safeLimit, signatureIds] : [safeLimit];
  if (signatureIds && (!Array.isArray(signatureIds) || !signatureIds.length || signatureIds.some((id) => !/^sig_[a-f0-9]{32}$/.test(id)))) throw new DiscoveryValidationError('Invalid canonical history signature');

  try {
    const res = await query(
      `
        SELECT
          apv.content_key,
          apv.pivota_signature_id,
          first_party.merchant_id AS first_party_merchant_id,
          first_party.platform AS first_party_platform,
          first_party.source_product_id AS first_party_source_product_id,
          first_party.product_key AS first_party_product_key,
          ext_seed.source_product_id AS external_product_id,
          ext_seed.product_key AS external_product_key,
          ext_seed.brand AS external_brand,
          ext_seed.canonical_url AS external_canonical_url,
          ext_seed.seed_id AS external_seed_id,
          ext_seed.destination_url AS external_destination_url,
          apv.brand,
          apv.title,
          apv.description,
          apv.image_url,
          apv.image_urls,
          '${own.currency}' AS currency,
          own_offers.price_min,
          own_offers.price_max,
          own_offers.offer_count,
          own_offers.offers,${readPriceCheckedAt ? `
          own_offers.price_checked_at AS price_checked_at,` : ''}
          apv.category_path
          ${signatureIds ? `,
          -- History subject identity: every merchant whose PUBLIC, live,
          -- unsuppressed listing belongs to this canonical product. These are
          -- the merchants a public PDP of this sig can show (its listing
          -- merchant), which is what the storefront records in browse history.
          -- The mapped product's merchant_id is the external-seed sentinel for
          -- mirror rows, so it alone can never match a recorded mirror view.
          ARRAY(
            SELECT DISTINCT listing.merchant_id
            FROM catalog_products listing
            JOIN catalog_row_trust listing_trust ON listing_trust.subject_type = 'product'
              AND listing_trust.subject_key = listing.product_key
              AND listing_trust.serving_decision = 'public'
            WHERE listing.content_key = apv.content_key
              AND listing.merchant_id IS NOT NULL
              AND listing.sync_status = 'live'
              AND listing.suppression_reason IS NULL
            ORDER BY listing.merchant_id
          ) AS public_listing_merchant_ids,
          -- The listing's own taxonomy (catalog_products.category_path): the
          -- slash path the public PDP serves as product.category_path. Read
          -- only for history domain checks; never served from here.
          (SELECT listing_path.category_path FROM catalog_products listing_path
            WHERE listing_path.product_key = coalesce(first_party.product_key, ext_seed.product_key)) AS listing_category_path` : ''}
        FROM agent_pdp_view apv
        LEFT JOIN LATERAL (
          SELECT cp.merchant_id, cp.platform, cp.source_product_id, cp.product_key
          FROM catalog_products cp
          WHERE cp.content_key = apv.content_key
            AND cp.platform <> 'external_seed'
            AND EXISTS (SELECT 1 FROM catalog_row_trust own_trust WHERE own_trust.subject_type = 'product' AND own_trust.subject_key = cp.product_key AND own_trust.serving_decision = 'public')
            AND cp.sync_status = 'live'
            AND cp.suppression_reason IS NULL
          ORDER BY cp.updated_at DESC NULLS LAST
          LIMIT 1
        ) first_party ON TRUE
        LEFT JOIN LATERAL (
          -- The full external identity, not just the two ids. Every other lane
          -- serves the merchant name, the merchant canonical URL, the Pivota
          -- canonical URL and the seed id alongside the product; a reader that
          -- omits them emits a product the rest of the system treats as
          -- half-identified. Measured on prod 2026-08-18: 6,939/6,939 servable
          -- external_seed rows carry canonical_url here, 6,936 an active seed.
          SELECT
            cp.source_product_id,
            cp.product_key,
            cp.brand,
            cp.canonical_url,
            seed.id AS seed_id,
            seed.destination_url
          FROM catalog_products cp
          LEFT JOIN LATERAL (
            -- Only the two untoasted scalars. Reading ANY seed_data path here
            -- detoasts the row: external_product_seeds is 460MB against a 25MB
            -- heap, so a merchant-name coalesce cost 0.534ms x 406 loops and
            -- took this query 36ms -> 257ms (+614%) with the lateral and its
            -- index otherwise free. That is a 6x regression on the exact path
            -- the blank-page incident was a latency failure of, bought for a
            -- field CatalogProductCard -- the browse AND brand card -- does not
            -- render; the PDP resolves its own merchant from offers. Four of
            -- the six coalesce arms also matched ZERO rows across all 11,343
            -- active attached seeds. merchant_name now comes from cp.brand,
            -- already selected for free, which matched the live seed lane on
            -- 22 of its 24 served products (the other 2 differed only in case).
            SELECT eps.id, eps.destination_url
            FROM external_product_seeds eps
            WHERE eps.attached_product_key = cp.product_key
              AND eps.status = 'active'
            -- Prefer the seed that sells the SAME storefront the card's
            -- merchant_canonical_url names. 151 product_keys carry more than one
            -- active seed with a distinct destination, and this leg supplies the
            -- buyer's redirect while merchant_canonical_url comes from
            -- cp.canonical_url — so ordering by recency alone let one card show
            -- beautyofjoseon.com as the merchant and link the buy button to
            -- ohlolly.com. Both are real sellers, so this is a disagreement
            -- between two fields on one card, not a wrong destination; measured
            -- on all 10,222 live seeded rows it drops host mismatches 13 -> 0.
            --
            -- IS NOT DISTINCT FROM, and the IS NOT NULL guard, keep this
            -- expression non-NULL: ORDER BY bool DESC sorts NULLs FIRST, so
            -- a seed with no destination would otherwise win the pick.
            ORDER BY (
                       eps.destination_url IS NOT NULL
                       -- Require a PARSEABLE canonical host too. Without this,
                       -- two unparseable sides compare equal: a NULL or
                       -- uppercase-scheme cp.canonical_url yields a NULL host,
                       -- and a seed whose destination_url is relative or
                       -- malformed also yields NULL, so IS NOT DISTINCT FROM
                       -- scored them TRUE and PROMOTED the malformed seed above
                       -- a well-formed absolute one — a wrong buy link, not
                       -- merely a mismatched card. No such row exists today
                       -- (0 NULL/unparseable across 11,352 active seeds and
                       -- 12,514 external_seed catalog rows), so this closes a
                       -- latent inversion rather than a live one.
                       AND substring(cp.canonical_url from '^https?://([^/]+)') IS NOT NULL
                       -- Hosts are case-insensitive; lower() on both sides so a
                       -- scheme/host casing difference cannot demote the right
                       -- seed. IS NOT DISTINCT FROM keeps the whole expression
                       -- non-NULL, which matters because ORDER BY bool DESC
                       -- sorts NULLs FIRST.
                       AND lower(substring(eps.destination_url from '^https?://([^/]+)'))
                           IS NOT DISTINCT FROM lower(substring(cp.canonical_url from '^https?://([^/]+)'))
                     ) DESC,
                     eps.updated_at DESC NULLS LAST,
                     eps.id DESC
            LIMIT 1
          ) seed ON TRUE
          WHERE cp.content_key = apv.content_key
            -- ADR-009: this leg exists to keep the row EXTERNAL identity
            -- (external_product_id / external_product_key) so the redirect path
            -- still resolves. The platform check below is already a complete leg
            -- of the canonical seed-lane predicate, so an id-prefix filter on top
            -- can only narrow it. The brand reader LIKE ext_% matched the live
            -- ext: prefix only because the unescaped underscore acted as a
            -- wildcard; spelling it as a literal underscore silently dropped
            -- every ext: row. Dropped entirely rather than re-spelled.
            AND cp.platform = 'external_seed'
            AND cp.suppression_reason IS NULL
            AND EXISTS (SELECT 1 FROM catalog_row_trust own_trust WHERE own_trust.subject_type = 'product' AND own_trust.subject_key = cp.product_key AND own_trust.serving_decision = 'public')
            AND cp.sync_status = 'live'
          -- 185 content_keys have more than one servable external_seed row, and
          -- this leg now supplies the BUYER'S REDIRECT (destination_url), not
          -- just ids. Picking by recency alone made that a coin flip across
          -- co-identified rows; prefer the row that is this very identity.
          --
          -- IS NOT DISTINCT FROM, not a plain equals. 211 live external_seed
          -- rows have a NULL pivota_signature_id, and NULL = sig is NULL, which
          -- ORDER BY DESC sorts FIRST (verified on the prod server:
          -- bool DESC yields NULL, true, false). A plain equals therefore handed
          -- the pick to an unidentified row ahead of the correctly matching
          -- one — worse than the recency-only ordering it replaced. This form
          -- is never NULL, so true sorts first and false last.
          ORDER BY (cp.pivota_signature_id IS NOT DISTINCT FROM apv.pivota_signature_id) DESC,
                   cp.updated_at DESC NULLS LAST,
                   cp.product_key ASC
          LIMIT 1
        ) ext_seed ON TRUE
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('offer_id', co.offer_id, 'product_key', co.product_key,
            'merchant_id', co.merchant_id, 'market', co.market, 'currency', co.currency,
            'price', coalesce(co.merchant_effective_price, co.list_price), 'availability', co.availability)
            ORDER BY co.offer_id) AS offers,
            min(coalesce(co.merchant_effective_price, co.list_price)) AS price_min,
            max(coalesce(co.merchant_effective_price, co.list_price)) AS price_max,
            count(*) AS offer_count${readPriceCheckedAt ? `,
            (array_agg(co.price_checked_at ORDER BY coalesce(co.merchant_effective_price, co.list_price) ASC, co.offer_id ASC))[1] AS price_checked_at` : ''}
          FROM catalog_offers co
          JOIN catalog_products own_cp ON own_cp.product_key = co.product_key
          JOIN catalog_row_trust own_trust ON own_trust.subject_type = 'product'
            AND own_trust.subject_key = own_cp.product_key AND own_trust.serving_decision = 'public'
          WHERE co.product_key = coalesce(first_party.product_key, ext_seed.product_key)
            AND own_cp.content_key = apv.content_key AND own_cp.sync_status = 'live' AND own_cp.suppression_reason IS NULL
            AND ${buildCanonicalOwnOfferSellerSql({ currency: own.currency })}
            AND ${own.marketSql}co.currency = '${own.currency}' AND co.availability = 'in_stock'
            AND co.suppressed_at IS NULL AND co.suppression_reason IS NULL
            AND coalesce(co.merchant_effective_price, co.list_price) > 0${freshOfferPriceSql(requireFreshOfferPrice)}
         ) own_offers ON TRUE

        WHERE apv.pivota_signature_id IS NOT NULL
          ${signatureIds ? 'AND apv.pivota_signature_id = ANY($2::text[])' : ''}${marketScope && !signatureIds ? `
          ${scopedOwnOfferExistsSql(marketScope, { requireFreshPrice: requireFreshOfferPrice })}` : ''}
          AND EXISTS (
            SELECT 1
            FROM catalog_products cp_trust
            JOIN catalog_row_trust crt
              ON crt.subject_type = 'product'
             AND crt.subject_key = cp_trust.product_key
            WHERE cp_trust.content_key = apv.content_key
              AND crt.serving_decision = 'public'
              AND cp_trust.sync_status = 'live' AND cp_trust.suppression_reason IS NULL
          )
        -- pivota_signature_id makes refreshed_at TIES deterministic. It does not
        -- make paging stable: browse re-runs this query with a larger LIMIT and
        -- slices rather than keyset-paging, so a refreshed_at bump between page
        -- requests still reorders the prefix. Same exposure as the seed lane.
        ORDER BY apv.refreshed_at DESC NULLS LAST, apv.pivota_signature_id ASC
        LIMIT $1
      `,
      params,
    );
    return (res.rows || []).filter((row) => (row.first_party_product_key || row.external_product_key) && (signatureIds || (Array.isArray(row.offers) && row.offers.length)))
      .map((row) => {
        const product = mapCanonicalIndexRowToProduct(row);
        // History anchors are never served; only they carry the subject identity set.
        if (product && signatureIds) {
          product.history_subject_merchant_ids = canonicalHistorySubjectMerchantIds(product, row);
          product.stored_listing_category_path = row.listing_category_path ?? null;
        }
        return product;
      })
      .filter(Boolean);
  } catch (err) {
    if (readPriceCheckedAt && isMissingDiscoveryPriceCheckedAtColumnError(err)) {
      markDiscoveryPriceCheckedAtColumnMissing();
      return fetchCanonicalSigBrowseCandidates({
        limit, signatureIds, marketScope, oldPriceMode, priceCheckedAtColumn: false,
      });
    }
    const message = String(err?.message || err || '');
    if (
      err?.code === 'NO_DATABASE' ||
      (message.includes('agent_pdp_view') && message.includes('does not exist')) ||
      (message.includes('catalog_row_trust') && message.includes('does not exist'))
    ) {
      // Migrations not applied yet — genuinely "no index to read", fail open.
      return null;
    }
    // Everything else is a real failure and must stay one.
    throw err;
  }
}

// The merchants a recorded view of this canonical sig may legitimately carry:
// the merchant the canonical card shows (first-party merchant, or the shared
// external-seed convention for mirror rows), every public live listing merchant
// of the same canonical product (what a public PDP shows as product.merchant_id
// and canonical_product_ref.merchant_id), and the own offer sellers the card
// carries. A merchant outside this set never had a public listing of the sig,
// so a pairing with it stays refused.
function canonicalHistorySubjectMerchantIds(product, row = {}) {
  const listingMerchants = Array.isArray(row.public_listing_merchant_ids) ? row.public_listing_merchant_ids : [];
  const offerMerchants = (Array.isArray(product?.offers) ? product.offers : []).map((offer) => offer?.merchant_id);
  return uniqStrings([product?.merchant_id, ...listingMerchants, ...offerMerchants]
    .map((value) => String(value || '').trim()).filter(Boolean), 64);
}

// A cold explicit query can select the same owned canonical brand index only
// after exact server-owned public brand admission. No substring/lexicon/client
// claim grants authority, and admission errors never dispatch another reader.
function isPotentialCanonicalBrandQueryPrimary(request) {
  const text = String(request?.query?.text || '').trim();
  return browseUsesCanonicalSig() && Boolean(process.env.DATABASE_URL) &&
    request?.surface === 'browse_products' && text.length > 0 && text.length <= 255 &&
    !hasBrandScope(request) && !hasDiscoveryCategoryScope(request) &&
    !request?.source_product_ref?.product_id &&
    !(request?.context?.recent_views || []).length &&
    !(request?.context?.recent_queries || []).length &&
    String(request?.context?.locale || 'en-US') === 'en-US' &&
    resolveDiscoveryExternalSeedMarketConfig().market === 'US';
}

async function loadCanonicalBrandQueryPrimary({ request, profile } = {}) {
  if (!isPotentialCanonicalBrandQueryPrimary(request)) return null;
  const text = String(request.query.text).trim();
  const startedAt = Date.now();
  const summary = (products, status, error = null) => ({
    provider: 'canonical_sig',
    products,
    recallSummary: [buildDiscoveryProviderStepSummary({
      provider: 'canonical_sig',
      label: 'canonical_sig_explicit_brand',
      query: text,
      limit: 400,
      returned: products.length,
      status,
      latencyMs: Date.now() - startedAt,
      ...(error ? { failureReason: error, error } : {}),
    })],
  });
  try {
    const admission = await query(`/* canonical_exact_brand_admission */
      SELECT min(cp.brand) AS brand
      FROM catalog_products cp
      JOIN catalog_row_trust own_trust ON own_trust.subject_type = 'product'
        AND own_trust.subject_key = cp.product_key AND own_trust.serving_decision = 'public'
      JOIN agent_pdp_view apv ON apv.content_key = cp.content_key
      WHERE cp.content_key IS NOT NULL AND cp.brand IS NOT NULL
        AND lower(cp.brand) = $1 AND lower(apv.brand) = $1
        AND cp.sync_status = 'live' AND cp.suppression_reason IS NULL
        AND apv.pivota_signature_id IS NOT NULL
      GROUP BY lower(cp.brand) LIMIT 2`, [text.toLowerCase()]);
    if (!Array.isArray(admission.rows)) return summary([], null, 'canonical_brand_query_ambiguous');
    // Unknown/free-text chooses its existing route before any reader dispatch.
    // Known public brands stay selected even when all own offers are unavailable.
    if (!admission.rows.length) return null;
    if (admission.rows.length !== 1 ||
        String(admission.rows[0].brand || '').trim().toLowerCase() !== text.toLowerCase()) {
      return summary([], null, 'canonical_brand_query_ambiguous');
    }
    const failures = [];
    const marketScope = resolveBuyerMarketOfferScope(request.buyer_market);
    const products = await fetchBrandScopedCanonicalCandidates({
      brandAliases: [text],
      limit: 400,
      failures,
      strictPublicSource: true,
      exactBrandQuery: true,
      marketScope,
    });
    if (failures.length) return summary([], null, 'canonical_brand_query_failed');
    const scoped = products
      .filter((product) => String(product.brand || '').trim().toLowerCase() === text.toLowerCase())
      .filter((product) => {
        const path = canonicalCategoryPath(product.category_path);
        const domain = path[0] === 'fashion' ? 'apparel' : path[0];
        return !profile?.dominantDomain || domain === profile.dominantDomain;
      })
      .map((product) => scopeCanonicalHistoryProduct(product, marketScope)).filter(Boolean);
    return summary(scoped, 200);
  } catch (err) {
    return summary([], null, classifyDiscoveryQueryError(err));
  }
}

function scopeCanonicalHistoryProduct(product, marketScope = null) {
  const own = strictOwnOfferMarket(marketScope);
  if (product?.currency !== own.currency) return null;
  const offers = (Array.isArray(product?.offers) ? product.offers : []).filter((offer) =>
    (own.market === null || offer?.market === own.market) && offer?.currency === own.currency && offer.availability === 'in_stock' &&
    Number.isFinite(Number(offer.price)) && Number(offer.price) > 0);
  if (!offers.length) return null;
  const { stored_listing_category_path: _storedListingCategoryPath, ...served } = product;
  return { ...served, offers, offers_count: offers.length,
    price: Math.min(...offers.map((offer) => Number(offer.price))), currency: own.currency };
}

// Canonical history is a stored subject, not permission to trust a caller's brand
// or to infer that an unknown product is beauty. Resolve it before selecting a
// primary reader; a selected canonical reader never dispatches the legacy SDK.
function isPotentialCanonicalHistoryPrimary(request) {
  const views = request?.context?.recent_views || [];
  if (!browseUsesCanonicalSig() || !['home_hot_deals', 'browse_products'].includes(request?.surface) || !views.length ||
      views.length > MAX_ANCHORS || hasBrandScope(request) || hasDiscoveryQueryText(request) ||
      hasDiscoveryCategoryScope(request) || request?.source_product_ref?.product_id ||
      String(request?.context?.locale || 'en-US') !== 'en-US' ||
      resolveDiscoveryExternalSeedMarketConfig().market !== 'US' ||
      views.some((view) => !/^sig_[a-f0-9]{32}$/.test(view.product_id || '') || !view.merchant_id)) return false;
  return true;
}

// The primary database (or our pool to it) is saturated or unreachable, so a
// history failure of this kind must not trigger a second (cold) catalog read.
// Deliberately narrow:
// - statement_timeout only. SQLSTATE 57014 alone also covers lock_timeout,
//   idle_in_transaction_session_timeout and a user cancel, which are not load;
//   those still get the cold feed.
// - pg client query_timeout (our read deadline) and pool-acquire timeout.
// - too many connections (53300) and the server refusing / dropping the
//   connection (57P03 cannot connect now, connection terminated, ECONNRESET,
//   ECONNREFUSED).
// - out of memory (53200) IS treated as stress: a server out of memory is
//   saturated and a second full-catalog read is the wrong response to it.
// A bare "timeout" is not matched.
const DISCOVERY_DATABASE_STRESS_CODES = new Set(['53300', '53200', '57P03', 'ECONNRESET', 'ECONNREFUSED']);
const DISCOVERY_DATABASE_STRESS_MESSAGES = [
  /canceling statement due to statement timeout/i,
  /^Query read timeout$/i,
  /timeout exceeded when trying to connect/i,
  /too many clients already|remaining connection slots are reserved/i,
  /Connection terminated( unexpectedly| due to connection timeout)?/i,
];
function isDiscoveryDatabaseStressError(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  if (DISCOVERY_DATABASE_STRESS_CODES.has(code)) return true;
  const message = String(err?.message || err || '').trim();
  return DISCOVERY_DATABASE_STRESS_MESSAGES.some((pattern) => pattern.test(message));
}

// The cold fallback is the identical request without history, loaded by the
// same loader. Only the history step and the reason are added.
async function loadCanonicalHistoryColdFallback({ request, providerOverrides, identityGraphRowsResolverFn,
  brandDirectPoolEmpty, historyResult, reason } = {}) {
  const coldRequest = { ...request, context: { ...(request?.context || {}), recent_views: [], recent_queries: [] } };
  const historyStep = historyResult?.recallSummary?.[0] || {};
  const unresolvedHistoryStep = {
    provider: 'canonical_sig',
    label: 'canonical_sig_personalized_unresolved',
    query: historyStep.query || null,
    offset: 0,
    limit: Number(historyStep.limit || 0),
    status: null,
    returned: 0,
    latency_ms: Number(historyStep.latency_ms || 0),
    cache_hit: false,
    history_failure_reason: reason,
    history_fallback: 'cold_request',
  };
  const annotate = (result) => {
    const coldFallbackReason = result?.fallbackReason || null;
    return {
      ...result,
      recallSummary: [unresolvedHistoryStep, ...(Array.isArray(result?.recallSummary) ? result.recallSummary : [])],
      providerBreakdown: (Array.isArray(result?.providerBreakdown) ? result.providerBreakdown : []).map((entry) =>
        entry?.provider === 'canonical_sig'
          ? { ...entry, history_failure_reason: reason, history_fallback: 'cold_request' }
          : entry),
      fallbackTriggered: true,
      fallbackReason: reason,
      ...(coldFallbackReason ? { coldRouteFallbackReason: coldFallbackReason } : {}),
      canonicalHistoryFallbackReason: reason,
    };
  };
  try {
    const result = await loadCatalogCandidates({
      request: coldRequest,
      profile: buildDiscoveryProfile(coldRequest.context),
      // The candidate limit the no-history request computes (history requests
      // compute a smaller, page-dependent one), so the pool and its paging match.
      limit: resolveDiscoveryCandidateLimit(coldRequest),
      providerOverrides,
      identityGraphRowsResolverFn,
      brandDirectPoolEmpty,
    });
    const annotated = annotate(result);
    if (annotated.catalogUnavailableError instanceof DiscoveryCatalogUnavailableError) {
      Object.assign(annotated.catalogUnavailableError.details, {
        providerBreakdown: annotated.providerBreakdown, recallSummary: annotated.recallSummary,
        historyFallbackReason: reason,
      });
    }
    return annotated;
  } catch (err) {
    if (err instanceof DiscoveryCatalogUnavailableError) {
      const details = err.details || {};
      const annotated = annotate({ providerBreakdown: details.providerBreakdown, recallSummary: details.recallSummary });
      Object.assign(err.details, {
        providerBreakdown: annotated.providerBreakdown,
        recallSummary: annotated.recallSummary,
        fallbackTriggered: true,
        fallbackReason: reason,
        historyFallbackReason: reason,
      });
    }
    throw err;
  }
}

// Why a canonical history primary cannot personalize this page, or null when it
// can: a failure (conflict, not public, ambiguous, unavailable, query error) or
// a typed eligibility outcome (the viewed item is unavailable, or its stored
// scope holds nothing beyond the suppressed views).
const CANONICAL_HISTORY_FALLBACK_ELIGIBILITY = new Set([
  'canonical_history_item_unavailable',
  'canonical_history_pool_empty',
]);
function resolveCanonicalHistoryFailureReason(result) {
  const step = Array.isArray(result?.recallSummary) ? result.recallSummary[0] : null;
  if (!step) return null;
  if (typeof step.failure_reason === 'string' && step.failure_reason) return step.failure_reason;
  if (CANONICAL_HISTORY_FALLBACK_ELIGIBILITY.has(step.eligibility_reason)) return step.eligibility_reason;
  return null;
}

async function loadCanonicalHistoryPrimary({ request, profile, limit } = {}) {
  if (!isPotentialCanonicalHistoryPrimary(request)) return null;
  const views = request.context.recent_views;
  // A page-independent bounded universe prevents price sorting from moving
  // offsets as page/limit/cursor change. This is the reader's existing maximum.
  const poolLimit = request.surface === 'browse_products' ? 400 : limit;
  const startedAt = Date.now();
  const summary = (products, status, error = null) => ({
    provider: 'canonical_sig', products,
    recallSummary: [buildDiscoveryProviderStepSummary({ provider: 'canonical_sig',
      label: 'canonical_sig_personalized', query: views.map((view) => view.product_id).join(' | '),
      limit: poolLimit, returned: products.length, status, latencyMs: Date.now() - startedAt,
      ...(error ? { failureReason: error, error } : {}) })],
  });
  const marketScope = resolveBuyerMarketOfferScope(request.buyer_market);
  const ownCurrency = strictOwnOfferMarket(marketScope).currency;
  try {
    const anchors = await fetchCanonicalSigBrowseCandidates({ limit: views.length, signatureIds: views.map((view) => view.product_id), marketScope });
    if (!Array.isArray(anchors)) return summary([], null, 'canonical_history_unavailable');
    if (anchors.length !== views.length) return summary([], null, 'canonical_history_subject_not_public');
    const byId = new Map(anchors.map((anchor) => [anchor.product_id, anchor]));
    if (byId.size !== views.length) return summary([], null, 'canonical_history_ambiguous_subject');
    const brands = [];
    const domains = new Set();
    const allowedHistoryTerms = new Set();
    for (const view of views) {
      const anchor = byId.get(view.product_id);
      // The storefront records the merchant its public PDP showed for the sig
      // (the listing merchant), not the canonical card's merchant convention, so
      // the stored subject accepts any merchant that has a public listing of
      // this canonical product. A merchant the sig never had stays refused.
      const subjectMerchants = Array.isArray(anchor?.history_subject_merchant_ids)
        ? anchor.history_subject_merchant_ids : [anchor?.merchant_id];
      if (!anchor || !subjectMerchants.includes(String(view.merchant_id || '').trim()) || !anchor.brand ||
          (view.brand && normalizeBrandText(view.brand) !== normalizeBrandText(anchor.brand)))
        return summary([], null, 'canonical_history_subject_conflict');
      const path = canonicalCategoryPath(anchor.category_path);
      // Compared in the profile's own domain vocabulary. The view's stored path
      // is often a bare leaf ('Serum', 'Beauty Product') or NULL, so the
      // listing's own taxonomy (what the PDP shows) is read first.
      const domain = canonicalHistoryProductDomain(anchor);
      if (profile?.dominantDomain && profile.dominantDomain !== domain)
        return summary([], null, 'canonical_history_domain_conflict');
      if (anchor.currency !== ownCurrency) return summary([], null, 'canonical_history_currency_mismatch');
      if (!scopeCanonicalHistoryProduct(anchor, marketScope)) {
        const unavailable = summary([], 200);
        unavailable.recallSummary[0].eligibility_reason = 'canonical_history_item_unavailable';
        return unavailable;
      }
      if (domain) domains.add(domain);
      brands.push(anchor.brand);
      [anchor.brand, ...path].forEach((value) => allowedHistoryTerms.add(normalizeBrandText(value)));
    }
    // A different explicit history query keeps its existing query route. It may
    // not widen this stored-brand request or be silently replaced by it.
    if ((request.context.recent_queries || []).some((value) => !allowedHistoryTerms.has(normalizeBrandText(value)))) return null;
    const failures = [];
    const products = await fetchBrandScopedCanonicalCandidates({ brandAliases: brands, limit: poolLimit, failures, strictPublicSource: true, withListingCategory: true, marketScope });
    if (failures.length) {
      const failed = summary([], null, 'canonical_history_query_failed');
      if (failures.includes('canonical_database_stress')) failed.recallSummary[0].database_stress = true;
      return failed;
    }
    const allowedBrands = new Set(brands.map(normalizeBrandText));
    const scoped = products.filter((product) => {
      const domain = canonicalHistoryProductDomain(product);
      return allowedBrands.has(normalizeBrandText(product.brand)) &&
        (!domains.size || domains.has(domain)) && (!profile?.dominantDomain || domain === profile.dominantDomain);
    })
      .map((product) => scopeCanonicalHistoryProduct(product, marketScope)).filter(Boolean);
    // Recorded views are always suppressed from the page. A resolved subject
    // whose stored scope holds nothing else would render "No picks yet", so it
    // is typed (not a failure) and the caller serves the cold canonical feed.
    const viewedIds = new Set(views.map((view) => view.product_id));
    if (!scoped.some((product) => !viewedIds.has(product.product_id))) {
      const exhausted = summary([], 200);
      exhausted.recallSummary[0].eligibility_reason = 'canonical_history_pool_empty';
      return exhausted;
    }
    return summary(scoped, 200);
  } catch (err) {
    const failed = summary([], null, classifyDiscoveryQueryError(err));
    if (isDiscoveryDatabaseStressError(err)) failed.recallSummary[0].database_stress = true;
    return failed;
  }
}

function brandPageUsesCommerceIndex() {
  const flag = String(process.env.BRAND_PAGE_USES_COMMERCE_INDEX || '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on';
}

// The spelling of each alias as the request sent it, aligned index for index with
// `normalizedAliases`. The aliases reaching this lane have been folded by normalizeBrandText
// on the way in, and the seed scan needs the unfolded spelling to key the indexed brand
// identity (see buildBrandScopeAliasEntries and fetchBrandScopedExternalSeedCandidates).
//
// It is rebuilt from the request's own brand names rather than threaded through another
// parameter, so a call site cannot pass the aliases and forget the spellings. It is used ONLY
// when it reproduces the caller's alias list exactly, element for element: a caller that
// passed some other alias set (every test that injects one, and every non-brand-page caller)
// keeps today's behaviour, and this can never change WHICH brands are probed.
function resolveBrandAliasSpellings(request, normalizedAliases) {
  const entries = buildBrandScopeAliasEntries(request?.scope?.brand_names || []);
  const normalized = uniqStrings(entries.map((entry) => entry.normalized), 16);
  const reproduces =
    normalized.length === normalizedAliases.length &&
    normalized.every((value, at) => value === normalizedAliases[at]);
  // One LIST per alias, never one spelling: two brand names in one scope can fold to the same
  // alias and both must be probed.
  if (!reproduces) return normalizedAliases.map((alias) => [alias]);
  return entries.slice(0, normalized.length).map((entry) => entry.spellings);
}

async function computeBrandScopedDirectCandidates({
  request,
  brandAliases = [],
  limit = 120,
  fetchExternalCandidatesFn = null,
  fetchInternalCandidatesFn = null,
  failures = null,
} = {}) {
  const normalizedAliases = uniqStrings(
    brandAliases.map((alias) => normalizeBrandText(alias)).filter(Boolean),
    16,
  );
  const aliasSpellings = resolveBrandAliasSpellings(request, normalizedAliases);
  if (!normalizedAliases.length) {
    return {
      products: [],
      recallSummary: [],
    };
  }

  const safeLimit = clampInt(limit, Math.max(limit, 120), 24, 360);
  const stepStartedAt = Date.now();
  // The brand fetchers swallow their own errors and return [], recording them here. Keep a sink even
  // when the caller passes none, so an empty pool can be told apart from a failed one.
  const failureSink = Array.isArray(failures) ? failures : [];

  // When BRAND_PAGE_USES_COMMERCE_INDEX is enabled, swap the legacy products_cache
  // read for the commerce-index canonical view (agent_pdp_view + catalog_products).
  // Attached external seeds stay enabled as fallback when canonical coverage misses.
  const useCommerceIndex = brandPageUsesCommerceIndex();
  const includeAttachedSeeds = true;

  try {
    const [internalCandidates, externalCandidates] = await Promise.all([
      typeof fetchInternalCandidatesFn === 'function'
        ? fetchInternalCandidatesFn({
            brandAliases: normalizedAliases,
            limit: safeLimit,
            request,
            failures: failureSink,
          })
        : useCommerceIndex
          ? fetchBrandScopedCanonicalCandidates({
              brandAliases: normalizedAliases,
              limit: safeLimit,
              failures: failureSink,
              marketScope: resolveBuyerMarketOfferScope(request?.buyer_market),
            })
          : fetchBrandScopedInternalCatalogCandidates({
              brandAliases: normalizedAliases,
              limit: safeLimit,
              failures: failureSink,
            }),
      typeof fetchExternalCandidatesFn === 'function'
        ? fetchExternalCandidatesFn({
            brandAliases: normalizedAliases,
            limit: safeLimit,
            request,
            includeAttached: includeAttachedSeeds,
            failures: failureSink,
          })
        : fetchBrandScopedExternalSeedCandidates({
            brandAliases: normalizedAliases,
            brandAliasSpellings: aliasSpellings,
            limit: safeLimit,
            orderByRecency: !isBrandScopeOnlyQuery(request),
            includeAttached: includeAttachedSeeds,
            failures: failureSink,
          }),
    ]);

    const merged = [...(Array.isArray(internalCandidates) ? internalCandidates : []), ...(Array.isArray(externalCandidates) ? externalCandidates : [])];
    const deduped = [];
    const seen = new Set();
    for (const item of merged) {
      const key = buildProductKey(
        item?.merchant_id || item?.merchantId,
        item?.product_id || item?.productId || item?.id,
      );
      if (!key || seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }

    return {
      products: deduped,
      recallSummary: [
        {
          label: 'brand_direct_pool',
          query: normalizedAliases.join(' | '),
          offset: 0,
          limit: safeLimit,
          status: 200,
          returned: deduped.length,
          latency_ms: Date.now() - stepStartedAt,
          cache_hit: false,
          ...(failureSink.length > 0 ? { degraded: true } : {}),
        },
      ],
    };
  } catch (err) {
    return {
      products: [],
      recallSummary: [
        {
          label: 'brand_direct_pool',
          query: normalizedAliases.join(' | '),
          offset: 0,
          limit: safeLimit,
          status: null,
          returned: 0,
          latency_ms: Date.now() - stepStartedAt,
          cache_hit: false,
          error: err?.message || String(err),
        },
      ],
    };
  }
}

// Brand pages are the hottest repeated read on this surface: the 2026-09-15 pivota-pg CPU incident
// was ~22 K-beauty brand pages opened over and over, and ~90% of discovery builds were this pool
// (brand_direct_primary), each running two CPU-heavy brand queries (~5s mean in pg_stat_statements).
// browsePoolCache never covered it (and is keyed per viewer). The pool depends only on the inputs in
// the key below, so it is cached per gateway instance for DISCOVERY_BRAND_DIRECT_CACHE_TTL_MS.
//
// - Concurrent misses for one key share one load (a 5s query is exactly where a stampede costs most).
// - A result is NEVER cached when any brand fetcher swallowed an error: they return [] on failure, so
//   caching would pin an empty brand page for minutes after a transient pool timeout.
// - Callers get a deep copy, so downstream scoring that mutates products cannot leak across requests.
// - Injected fetch functions (tests) bypass the cache; production never injects them.
function cloneBrandDirectResult(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

function markBrandDirectCacheHit(value, ageMs, startedAt) {
  const copy = cloneBrandDirectResult(value);
  copy.recallSummary = (Array.isArray(copy.recallSummary) ? copy.recallSummary : []).map((step) => ({
    ...step,
    cache_hit: true,
    cache_age_ms: Math.max(0, Math.round(ageMs)),
    latency_ms: Math.max(0, Date.now() - startedAt),
  }));
  return copy;
}

// Every input the pool's contents depend on, and nothing else.
function buildBrandDirectPoolCacheKey({ request, normalizedAliases, safeLimit }) {
  return JSON.stringify({
    ...buyerOfferScopeCacheKeyPart(request),
    aliases: normalizedAliases,
    // Two brand names that fold to the same aliases ("Señora Skin" and "Senora Skin") produce
    // DIFFERENT scans, because the seed lane keys the indexed brand identity off the unfolded
    // spelling too. Without this they would share one entry and one of those names would be
    // served the other's brand page.
    //
    // The discriminator is brandIdentityKey, the SAME function the scan keys on, so this splits
    // the cache exactly where the scan differs and nowhere else. A weaker fold (trim +
    // lowercase) splits it far more often than the scan does: "Dr. Jart+" / "Dr Jart+",
    // "L'Oreal" with a straight vs a curly apostrophe, a doubled space, NFD vs NFC — all scan
    // identically and would each take a second entry. Every extra entry is another run of the
    // statement that was #1 in prod pg_stat_statements and the subject of the 2026-09-15
    // brand-page stampede, so over-splitting this key is not a cosmetic cost.
    //
    // It is NOT resolveBrandAliasSpellings: that re-runs the whole brand lexicon (~0.3ms
    // measured) on every cache HIT, the one path meant to be free. brandIdentityKey is 0.34us
    // and the spellings are a pure function of these names anyway.
    // Sorted, because the scan is order-insensitive: the keys it probes are a SET, so two
    // scopes listing the same brands in a different order run the same scan and must share one
    // entry. This does not make the field a perfect discriminator — ['Aetās'] and
    // ['Aetas','Aetās'] also scan alike yet key apart, since one is a superset of the other —
    // it just removes the split that ordering alone caused.
    brand_names: uniqStrings(
      (Array.isArray(request?.scope?.brand_names) ? request.scope.brand_names : [])
        .map((name) => brandIdentityKey(name)),
      16,
    ).sort(),
    limit: safeLimit,
    commerce_index: brandPageUsesCommerceIndex(),
    order_by_recency: !isBrandScopeOnlyQuery(request),
    market: brandScopedExternalSeedMarket(),
  });
}

async function loadBrandScopedDirectCandidates(args = {}) {
  const {
    request,
    brandAliases = [],
    limit = 120,
    fetchExternalCandidatesFn = null,
    fetchInternalCandidatesFn = null,
  } = args;
  const ttlMs = getBrandDirectPoolCacheTtlMs();
  const injected = typeof fetchExternalCandidatesFn === 'function' || typeof fetchInternalCandidatesFn === 'function';
  const normalizedAliases = uniqStrings(
    (Array.isArray(brandAliases) ? brandAliases : []).map((alias) => normalizeBrandText(alias)).filter(Boolean),
    16,
  );
  if (ttlMs <= 0 || injected || !normalizedAliases.length) {
    return computeBrandScopedDirectCandidates(args);
  }
  const safeLimit = clampInt(limit, Math.max(limit, 120), 24, 360);
  const key = buildBrandDirectPoolCacheKey({ request, normalizedAliases, safeLimit });
  const startedAt = Date.now();
  const cached = brandDirectPoolCache.get(key);
  if (cached) {
    if (startedAt - cached.storedAt <= ttlMs) {
      return markBrandDirectCacheHit(cached.value, startedAt - cached.storedAt, startedAt);
    }
    brandDirectPoolCache.delete(key);
  }
  const inflight = brandDirectPoolInflight.get(key);
  if (inflight) {
    const shared = await inflight;
    return shared.cacheable ? markBrandDirectCacheHit(shared.value, 0, startedAt) : cloneBrandDirectResult(shared.value);
  }
  const load = (async () => {
    const failures = [];
    const value = await computeBrandScopedDirectCandidates({ ...args, failures });
    const errored =
      failures.length > 0 ||
      (Array.isArray(value?.recallSummary) ? value.recallSummary : []).some((step) => step && step.error);
    const cacheable = !errored && Array.isArray(value?.products);
    if (cacheable) {
      brandDirectPoolCache.set(key, { storedAt: Date.now(), value: cloneBrandDirectResult(value) });
      if (brandDirectPoolCache.size > BRAND_DIRECT_POOL_CACHE_MAX_ENTRIES) {
        const oldestKey = Array.from(brandDirectPoolCache.entries()).sort((a, b) => a[1].storedAt - b[1].storedAt)[0]?.[0];
        if (oldestKey) brandDirectPoolCache.delete(oldestKey);
      }
    }
    return { value, cacheable };
  })();
  brandDirectPoolInflight.set(key, load);
  try {
    const { value } = await load;
    return value;
  } finally {
    brandDirectPoolInflight.delete(key);
  }
}

function scheduleBrandScopedDirectCandidatesLoad(args = {}, delayMs = getBrandDirectPrefetchDelayMs()) {
  let timer = null;
  let started = false;
  let resolved = false;
  let resolveScheduled;
  const startLoad = () => {
    if (started || resolved) return;
    started = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    loadBrandScopedDirectCandidates(args)
      .then((result) => resolveScheduled(result))
      .catch((err) =>
        resolveScheduled({
          products: [],
          recallSummary: [
            {
              label: 'brand_direct_pool',
              query: Array.isArray(args.brandAliases) ? args.brandAliases.join(' | ') : null,
              offset: 0,
              limit: Number(args.limit || 0),
              status: null,
              returned: 0,
              latency_ms: 0,
              cache_hit: false,
              error: err?.message || String(err),
            },
          ],
        }),
      );
  };

  const promise = new Promise((resolve) => {
    resolveScheduled = (value) => {
      if (resolved) return;
      resolved = true;
      resolve(value);
    };
    timer = setTimeout(startLoad, Math.max(0, Number(delayMs || 0)));
  });

  return {
    promise,
    startNow: () => {
      startLoad();
      return promise;
    },
    cancel: () => {
      if (started || resolved) return false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolveScheduled(null);
      return true;
    },
  };
}

function scoreBeautyBucketAlignment(candidate, profile) {
  if (!profile?.preferredBeautyBucket || profile?.dominantDomain !== 'beauty') return 0;
  if (candidate.domain !== 'beauty') return -0.2;
  if (!candidate.beautyBucket) return 0.1;
  if (candidate.beautyBucket === profile.preferredBeautyBucket) return 1;
  if (profile.preferredBeautyBucket !== 'tools' && candidate.beautyBucket === 'tools') return -1.2;
  return -0.65;
}

function isExternalSeedMerchantCandidate(candidate) {
  return isExternalSeedSupplyMerchantId(candidate?.merchantId);
}

function scoreColdStartCandidateQuality(candidate, surface) {
  if (!candidate) return 0;
  if (candidate.domain === 'beauty') {
    if (candidate.beautyBucket === 'tools') {
      return surface === 'browse_products' ? -1.7 : -1.35;
    }
    return candidate.beautyBucket === 'skincare' ? 1.15 : 0.92;
  }
  if (candidate.domain === 'unknown') {
    return surface === 'home_hot_deals' ? 0.18 : 0.04;
  }
  if (candidate.domain === 'apparel') return -0.85;
  if (candidate.domain === 'sleepwear' || candidate.domain === 'pet') return -1.4;
  return -0.2;
}

function scoreColdStartSourceBias(candidate) {
  if (!candidate) return 0;
  if (isExternalSeedMerchantCandidate(candidate)) return 0.42;
  if (candidate.provider === 'internal_catalog') return -0.16;
  if (candidate.provider === 'products_search') return -0.08;
  return 0;
}

function scoreCandidate(candidate, profile, surface, options = {}) {
  const brandScore = mapScore(profile.brandAffinity, candidate.brand);
  const categoryScore = Math.max(
    mapScore(profile.categoryAffinity, candidate.category),
    mapScore(profile.categoryAffinity, candidate.parentCategory),
  );
  const anchorScore = scoreAnchorSimilarity(candidate, profile.anchors);
  const recentQueryScore = scoreRecentQueryOverlap(candidate, profile.queryTokens);
  const bucketScore = scoreBeautyBucketAlignment(candidate, profile);
  const interestScore =
    brandScore * 0.46 +
    categoryScore * 0.31 +
    anchorScore * 0.18 +
    recentQueryScore * 0.05;
  const browseBase = Math.max(0, 1 - candidate.browseRank / MAX_CANDIDATE_FETCH);
  const domainScore =
    profile?.dominantDomain && candidate.domain
      ? profile.dominantDomain === candidate.domain
        ? 1
        : candidate.domain === 'unknown'
          ? 0.2
          : 0
      : 0;
  const coldStartGenericSurface =
    !profile?.hasInterestSignals &&
    options?.brandScoped !== true &&
    !String(options?.queryText || '').trim() &&
    normalizeDiscoveryCategories(options?.categories, 12).length === 0;
  const coldStartQualityScore = coldStartGenericSurface
    ? scoreColdStartCandidateQuality(candidate, surface)
    : 0;
  const coldStartSourceScore = coldStartGenericSurface
    ? scoreColdStartSourceBias(candidate)
    : 0;
  const finalScore =
    coldStartGenericSurface
      ? surface === 'home_hot_deals'
        ? browseBase * 0.14 + coldStartQualityScore * 0.76 + coldStartSourceScore * 0.42
        : browseBase * 0.32 + coldStartQualityScore * 0.86 + coldStartSourceScore * 0.46
      : surface === 'home_hot_deals'
        ? interestScore * 0.84 + browseBase * 0.08 + domainScore * 0.16 + bucketScore * 0.2
        : browseBase * 0.68 + interestScore * 0.34 + domainScore * 0.12 + bucketScore * 0.22;
  return {
    brandScore,
    categoryScore,
    anchorScore,
    recentQueryScore,
    bucketScore,
    interestScore,
    browseBase,
    domainScore,
    coldStartQualityScore,
    coldStartSourceScore,
    finalScore,
  };
}

function getDiscoveryRejectReason(entry, profile, surface) {
  if (!entry || !profile?.dominantDomain) return null;
  const strongBeautySignal =
    entry.scores.categoryScore >= 0.35 ||
    entry.scores.anchorScore >= 0.22 ||
    entry.scores.recentQueryScore >= 0.34 ||
    entry.scores.interestScore >= 0.28;

  if (profile.dominantDomain !== 'beauty') return null;
  if (entry.candidate.domain === 'beauty') return null;

  if (entry.candidate.domain === 'pet' || entry.candidate.domain === 'sleepwear') {
    return 'filtered_dominant_domain';
  }
  if (entry.candidate.domain === 'apparel') {
    return strongBeautySignal ? null : 'filtered_dominant_domain';
  }
  if (entry.candidate.domain === 'unknown') {
    return strongBeautySignal ? null : 'filtered_relevance_floor';
  }
  return strongBeautySignal ? null : 'filtered_relevance_floor';
}

function compareHomeEntries(a, b) {
  if (b.scores.finalScore !== a.scores.finalScore) return b.scores.finalScore - a.scores.finalScore;
  if (b.scores.interestScore !== a.scores.interestScore) return b.scores.interestScore - a.scores.interestScore;
  if (a.candidate.browseRank !== b.candidate.browseRank) return a.candidate.browseRank - b.candidate.browseRank;
  return a.candidate.key.localeCompare(b.candidate.key);
}

function shouldDeferColdStartCandidate(candidate) {
  if (!candidate) return false;
  if (COLD_START_DEFERRED_DOMAINS.has(candidate.domain)) return true;
  return (
    candidate.domain === 'beauty' &&
    candidate.beautyBucket &&
    COLD_START_DEFERRED_BEAUTY_BUCKETS.has(candidate.beautyBucket)
  );
}

function shouldDeferColdStartInternalSourceCandidate(candidate) {
  if (!candidate || candidate.domain !== 'beauty') return false;
  if (candidate.beautyBucket === 'tools') return false;
  return !isExternalSeedMerchantCandidate(candidate);
}

function isGenericAnonymousBrowseColdStart(profile, options = {}) {
  const brandScoped = options.brandScoped === true;
  const sort = normalizeDiscoverySort(options.sort);
  const queryText = String(options.queryText || '').trim();
  const categoryScope = Array.isArray(options.categoryScope) ? options.categoryScope : [];
  return !profile?.hasInterestSignals && sort === 'popular' && !brandScoped && !queryText && categoryScope.length === 0;
}

function getColdStartHomeDomainPriority(candidate) {
  if (candidate?.domain === 'beauty' && candidate?.beautyBucket === 'tools') return 1;
  switch (candidate?.domain) {
    case 'beauty':
      return 4;
    case 'unknown':
      return 3;
    case 'apparel':
      return 1;
    case 'sleepwear':
    case 'pet':
      return 0;
    default:
      return 2;
  }
}

function compareColdStartHomeEntries(a, b) {
  const priorityDiff =
    getColdStartHomeDomainPriority(b?.candidate) - getColdStartHomeDomainPriority(a?.candidate);
  if (priorityDiff !== 0) return priorityDiff;
  return compareHomeEntries(a, b);
}

function getColdStartHomeBrandCap(candidate) {
  return isExternalSeedMerchantCandidate(candidate) && candidate?.domain === 'beauty' ? 8 : 2;
}

function getHomeRecentViewBackfillFloor(limit) {
  return Math.min(Math.max(1, Number(limit || 0) || 1), 4);
}

function compareBrowseEntries(a, b) {
  if (b.scores.finalScore !== a.scores.finalScore) return b.scores.finalScore - a.scores.finalScore;
  if (b.scores.browseBase !== a.scores.browseBase) return b.scores.browseBase - a.scores.browseBase;
  if (a.candidate.browseRank !== b.candidate.browseRank) return a.candidate.browseRank - b.candidate.browseRank;
  return a.candidate.key.localeCompare(b.candidate.key);
}

function compareBrowseEntriesBySort(sort = 'popular') {
  if (sort === 'price_desc') {
    return (a, b) => {
      const aPrice = Number.isFinite(a?.candidate?.priceAmount) ? a.candidate.priceAmount : Number.NEGATIVE_INFINITY;
      const bPrice = Number.isFinite(b?.candidate?.priceAmount) ? b.candidate.priceAmount : Number.NEGATIVE_INFINITY;
      if (bPrice !== aPrice) return bPrice - aPrice;
      return compareBrowseEntries(a, b);
    };
  }
  if (sort === 'price_asc') {
    return (a, b) => {
      const aPrice = Number.isFinite(a?.candidate?.priceAmount) ? a.candidate.priceAmount : Number.POSITIVE_INFINITY;
      const bPrice = Number.isFinite(b?.candidate?.priceAmount) ? b.candidate.priceAmount : Number.POSITIVE_INFINITY;
      if (aPrice !== bPrice) return aPrice - bPrice;
      return compareBrowseEntries(a, b);
    };
  }
  return compareBrowseEntries;
}

function selectHomeProducts(scoredCandidates, viewedKeys, limit, options = {}) {
  const collectDebug = options.collectDebug === true;
  const profile = options.profile || null;
  const coldStartCuration = !profile?.hasInterestSignals;
  const ranked = [...scoredCandidates].sort(
    coldStartCuration ? compareColdStartHomeEntries : compareHomeEntries,
  );
  const externalSeedBeautyCandidateCount = coldStartCuration
    ? ranked.filter(
        (entry) =>
          isExternalSeedMerchantCandidate(entry.candidate) &&
          entry.candidate?.domain === 'beauty' &&
          entry.candidate?.beautyBucket !== 'tools',
      ).length
    : 0;
  const hasExternalSeedBeautyCandidate =
    coldStartCuration &&
    externalSeedBeautyCandidateCount >= Math.max(MIN_COLD_START_NON_DEFERRED_RESULTS, limit - 1);

  const selected = [];
  const decisions = collectDebug ? new Map() : null;
  const brandCounts = new Map();
  const rankedEligible = [];
  const internalDeferred = [];
  const coldStartDeferred = [];
  const recentViewDeferred = [];
  for (const entry of ranked) {
    const rejectReason = getDiscoveryRejectReason(entry, profile, 'home_hot_deals');
    if (rejectReason) {
      if (decisions) decisions.set(entry.candidate.key, rejectReason);
      continue;
    }
    if (viewedKeys.has(entry.candidate.key)) {
      recentViewDeferred.push(entry);
      if (decisions) decisions.set(entry.candidate.key, 'filtered_recent_view');
      continue;
    }
    if (coldStartCuration && shouldDeferColdStartCandidate(entry.candidate)) {
      coldStartDeferred.push(entry);
      if (decisions) decisions.set(entry.candidate.key, 'filtered_cold_start_domain');
      continue;
    }
    if (hasExternalSeedBeautyCandidate && shouldDeferColdStartInternalSourceCandidate(entry.candidate)) {
      coldStartDeferred.push(entry);
      if (decisions) decisions.set(entry.candidate.key, 'filtered_cold_start_internal_source');
      continue;
    }
    if (shouldDeferInternalCatalogCandidate(entry.candidate, profile)) {
      internalDeferred.push(entry);
      if (decisions) decisions.set(entry.candidate.key, 'deferred_internal_catalog');
      continue;
    }
    rankedEligible.push(entry);
    if (selected.length >= limit) continue;
    const brandKey = entry.candidate.brand;
    const nextBrandCount = brandKey ? (brandCounts.get(brandKey) || 0) + 1 : 0;
    const brandCap = coldStartCuration ? getColdStartHomeBrandCap(entry.candidate) : 2;
    if (brandKey && nextBrandCount > brandCap) {
      if (decisions) decisions.set(entry.candidate.key, 'filtered_brand_cap');
      continue;
    }
    selected.push(entry);
    if (decisions) decisions.set(entry.candidate.key, 'selected');
    if (brandKey) brandCounts.set(brandKey, nextBrandCount);
  }

  for (const entry of rankedEligible) {
    if (selected.length >= limit) break;
    if (selected.some((picked) => picked.candidate.key === entry.candidate.key)) continue;
    selected.push(entry);
    if (decisions) decisions.set(entry.candidate.key, 'selected_fill');
  }

  for (const entry of coldStartDeferred) {
    if (selected.length >= limit) break;
    if (selected.some((picked) => picked.candidate.key === entry.candidate.key)) continue;
    if (hasExternalSeedBeautyCandidate && shouldDeferColdStartInternalSourceCandidate(entry.candidate)) {
      if (decisions) decisions.set(entry.candidate.key, 'not_selected_cold_start_internal_source');
      continue;
    }
    if (entry.candidate.domain !== 'beauty') {
      if (decisions) decisions.set(entry.candidate.key, 'not_selected_cold_start_deferred');
      continue;
    }
    if (coldStartCuration && selected.length >= Math.min(limit, MIN_COLD_START_NON_DEFERRED_RESULTS)) {
      if (decisions) decisions.set(entry.candidate.key, 'not_selected_cold_start_deferred');
      continue;
    }
    selected.push(entry);
    if (decisions) decisions.set(entry.candidate.key, 'selected_cold_start_backfill');
  }

  const recentViewBackfillFloor = getHomeRecentViewBackfillFloor(limit);
  for (const entry of recentViewDeferred) {
    if (selected.length >= limit) break;
    if (selected.length >= recentViewBackfillFloor) break;
    if (selected.some((picked) => picked.candidate.key === entry.candidate.key)) continue;
    selected.push(entry);
    if (decisions) decisions.set(entry.candidate.key, 'selected_recent_view_backfill');
  }

  for (const entry of internalDeferred) {
    if (selected.length >= limit) break;
    if (selected.some((picked) => picked.candidate.key === entry.candidate.key)) continue;
    selected.push(entry);
    if (decisions) decisions.set(entry.candidate.key, 'selected_internal_catalog_backfill');
  }

  const selectedItems = selected.slice(0, limit);
  if (!collectDebug) return selectedItems;

  for (const entry of rankedEligible) {
    if (!decisions.has(entry.candidate.key)) {
      decisions.set(entry.candidate.key, 'not_selected_limit');
    }
  }

  return {
    ranked,
    selected: selectedItems,
    eligiblePool: rankedEligible.concat(internalDeferred),
    decisions,
  };
}

function selectBrowseProducts(scoredCandidates, viewedKeys, page, limit, options = {}) {
  const collectDebug = options.collectDebug === true;
  const suppressRecentViewsOnAllPages = options.suppressRecentViewsOnAllPages === true;
  const profile = options.profile || null;
  const sort = normalizeDiscoverySort(options.sort);
  const brandScoped = options.brandScoped === true;
  const explicitQueryScoped = options.explicitQueryScoped === true;
  const queryText = String(options.queryText || '').trim();
  const categoryScope = normalizeDiscoveryCategories(options.categories, 12);
  const coldStartCuration = isGenericAnonymousBrowseColdStart(profile, {
    sort,
    brandScoped,
    queryText,
    categoryScope,
  });
  const ranked = [...scoredCandidates].sort(compareBrowseEntriesBySort(sort));
  const decisions = collectDebug ? new Map() : null;

  const preCategoryPool = [];
  const internalDeferred = [];
  const recentViewDeferred = [];
  for (const entry of ranked) {
    const rejectReason = getDiscoveryRejectReason(entry, profile, 'browse_products');
    if (rejectReason) {
      if (decisions) decisions.set(entry.candidate.key, rejectReason);
      continue;
    }
    if ((page <= 1 || suppressRecentViewsOnAllPages) && viewedKeys.has(entry.candidate.key) && !brandScoped) {
      if (!suppressRecentViewsOnAllPages) recentViewDeferred.push(entry);
      if (decisions) decisions.set(entry.candidate.key, 'filtered_recent_view');
      continue;
    }
    if (shouldFilterBrowseCandidateByQueryText(entry.candidate, queryText, { explicitQueryScoped })) {
      if (decisions) decisions.set(entry.candidate.key, 'filtered_query_text');
      continue;
    }
    if (shouldDeferInternalCatalogCandidate(entry.candidate, profile)) {
      internalDeferred.push(entry);
      if (decisions) decisions.set(entry.candidate.key, 'deferred_internal_catalog');
      continue;
    }
    preCategoryPool.push(entry);
  }

  const preferredPool = [];
  const coldStartDeferredPool = [];
  const coldStartDeferredReasons = collectDebug ? new Map() : null;
  const hasExternalSeedBeautyCandidate =
    coldStartCuration &&
    preCategoryPool.some(
      (entry) =>
        isExternalSeedMerchantCandidate(entry.candidate) &&
        entry.candidate?.domain === 'beauty' &&
        entry.candidate?.beautyBucket !== 'tools',
    );
  const orderedInternalDeferred = [];
  for (const entry of preCategoryPool) {
    if (categoryScope.length > 0 && !matchesCategoryScopeCandidate(entry.candidate, categoryScope)) {
      if (decisions) decisions.set(entry.candidate.key, 'filtered_category_scope');
      continue;
    }
    if (coldStartCuration && shouldDeferColdStartCandidate(entry.candidate)) {
      coldStartDeferredPool.push(entry);
      if (coldStartDeferredReasons) {
        coldStartDeferredReasons.set(entry.candidate.key, 'filtered_cold_start_domain');
      }
      continue;
    }
    if (hasExternalSeedBeautyCandidate && shouldDeferColdStartInternalSourceCandidate(entry.candidate)) {
      coldStartDeferredPool.push(entry);
      if (coldStartDeferredReasons) {
        coldStartDeferredReasons.set(entry.candidate.key, 'filtered_cold_start_internal_source');
      }
      continue;
    }
    preferredPool.push(entry);
  }
  const orderedPool =
    coldStartCuration && preferredPool.length > 0
      ? preferredPool
      : preferredPool.concat(coldStartDeferredPool);

  if (coldStartCuration && preferredPool.length > 0 && decisions) {
    for (const entry of coldStartDeferredPool) {
      decisions.set(
        entry.candidate.key,
        coldStartDeferredReasons?.get(entry.candidate.key) || 'filtered_cold_start_domain',
      );
    }
  }
  for (const entry of internalDeferred) {
    if (categoryScope.length > 0 && !matchesCategoryScopeCandidate(entry.candidate, categoryScope)) {
      if (decisions) decisions.set(entry.candidate.key, 'filtered_category_scope');
      continue;
    }
    orderedInternalDeferred.push(entry);
  }
  const rankedOrderedPool = orderedPool.concat(orderedInternalDeferred);
  const corpusPreferredPool = [...preferredPool];
  const corpusColdStartDeferredPool = [...coldStartDeferredPool];
  const corpusOrderedInternalDeferred = [...orderedInternalDeferred];

  for (const entry of recentViewDeferred) {
    if (shouldFilterBrowseCandidateByQueryText(entry.candidate, queryText, { explicitQueryScoped })) {
      continue;
    }
    if (shouldDeferInternalCatalogCandidate(entry.candidate, profile)) {
      if (categoryScope.length > 0 && !matchesCategoryScopeCandidate(entry.candidate, categoryScope)) {
        continue;
      }
      corpusOrderedInternalDeferred.push(entry);
      continue;
    }
    if (categoryScope.length > 0 && !matchesCategoryScopeCandidate(entry.candidate, categoryScope)) {
      continue;
    }
    if (coldStartCuration && shouldDeferColdStartCandidate(entry.candidate)) {
      corpusColdStartDeferredPool.push(entry);
      continue;
    }
    if (hasExternalSeedBeautyCandidate && shouldDeferColdStartInternalSourceCandidate(entry.candidate)) {
      corpusColdStartDeferredPool.push(entry);
      continue;
    }
    corpusPreferredPool.push(entry);
  }

  const corpusOrderedPool =
    (
      coldStartCuration && corpusPreferredPool.length > 0
        ? corpusPreferredPool
        : corpusPreferredPool.concat(corpusColdStartDeferredPool)
    ).concat(corpusOrderedInternalDeferred);

  const start = (page - 1) * limit;
  const pageItems = rankedOrderedPool.slice(start, start + limit);
  if (!suppressRecentViewsOnAllPages && page <= 1 && pageItems.length < limit) {
    for (const entry of recentViewDeferred) {
      if (pageItems.length >= limit) break;
      if (pageItems.some((picked) => picked.candidate.key === entry.candidate.key)) continue;
      pageItems.push(entry);
      if (decisions) decisions.set(entry.candidate.key, 'selected_recent_view_backfill');
    }
  }
  if (!collectDebug) {
    return {
      corpusPool: corpusOrderedPool,
      preCategoryPool,
      orderedPool,
      pageItems,
    };
  }

  const selectedKeys = new Set(pageItems.map((entry) => entry.candidate.key));
  for (const entry of rankedOrderedPool) {
    if (decisions.has(entry.candidate.key)) continue;
    decisions.set(
      entry.candidate.key,
      selectedKeys.has(entry.candidate.key)
        ? 'selected'
        : coldStartCuration && shouldDeferColdStartCandidate(entry.candidate)
          ? 'page_window_excluded_cold_start_domain'
          : 'page_window_excluded',
    );
  }

  return {
    corpusPool: corpusOrderedPool,
    ranked,
    preCategoryPool,
    orderedPool: rankedOrderedPool,
    pageItems,
    decisions,
  };
}

function selectBrowseServingWindow(browseSelection, request, options = {}) {
  const limit = clampInt(request?.limit, 20, 1, 100);
  const brandScoped = options.brandScoped === true;
  const queryText = String(options.queryText || '').trim();
  const categoryScope = normalizeDiscoveryCategories(options.categories, 12);
  const explicitIntent = brandScoped || Boolean(queryText) || categoryScope.length > 0;
  const genericCurated = isGenericAnonymousBrowseColdStart(options.profile, {
    sort: request?.sort,
    brandScoped,
    queryText,
    categoryScope,
  });
  const orderedPool = Array.isArray(browseSelection?.orderedPool) ? browseSelection.orderedPool : [];
  const corpusPool = Array.isArray(browseSelection?.corpusPool) ? browseSelection.corpusPool : [];
  const defaultExhaustivePool = genericCurated ? corpusPool : orderedPool;
  const curatedHeadPool = genericCurated ? orderedPool.slice(0, DISCOVERY_CURATED_HEAD_LIMIT) : [];
  const curatedHeadKeys = new Set(
    curatedHeadPool.map((entry) => String(entry?.candidate?.key || '').trim()).filter(Boolean),
  );
  const exhaustivePool =
    genericCurated && curatedHeadKeys.size > 0
      ? defaultExhaustivePool.filter((entry) => !curatedHeadKeys.has(String(entry?.candidate?.key || '').trim()))
      : defaultExhaustivePool;
  const legacyPageMode = !request?.cursor && Number(request?.page || 1) > 1;

  if (legacyPageMode) {
    const currentOffset = Math.max(0, (Number(request.page || 1) - 1) * limit);
    const activeMode = genericCurated ? 'curated_head' : 'exhaustive';
    const activePool = genericCurated ? curatedHeadPool : defaultExhaustivePool;
    const hasNextPage = currentOffset + limit < activePool.length;
    return {
      selectedEntries: Array.isArray(browseSelection?.pageItems) ? browseSelection.pageItems : [],
      servingMode: activeMode,
      cursorInfo: buildDiscoveryCursorInfo({
        request,
        servingMode: activeMode,
        nextOffset: currentOffset + limit,
        nextAbsoluteOffset: currentOffset + limit,
        hasNextPage,
      }),
      hasMore: hasNextPage,
      eligiblePoolCount: orderedPool.length,
      runtimeCorpusCount: corpusPool.length,
    };
  }

  if (!request?.cursor && genericCurated) {
    const selectedEntries = curatedHeadPool.slice(0, limit);
    const hasMoreInHead = limit < curatedHeadPool.length;
    const cursorInfo = hasMoreInHead
      ? buildDiscoveryCursorInfo({
          request,
          servingMode: 'curated_head',
          nextOffset: limit,
          nextAbsoluteOffset: limit,
          hasNextPage: true,
        })
      : buildDiscoveryCursorInfo({
          request,
          servingMode: 'exhaustive',
          nextOffset: 0,
          nextAbsoluteOffset: DISCOVERY_CURATED_HEAD_LIMIT,
          hasNextPage: exhaustivePool.length > 0,
        });
    return {
      selectedEntries,
      servingMode: 'curated_head',
      cursorInfo,
      hasMore: cursorInfo.has_next_page,
      eligiblePoolCount: curatedHeadPool.length,
      runtimeCorpusCount: corpusPool.length,
    };
  }

  const cursorMode =
    request?.cursor?.mode === 'curated_head' && genericCurated ? 'curated_head' : 'exhaustive';
  const selectedPool = cursorMode === 'curated_head' ? curatedHeadPool : exhaustivePool;
  const selectedOffset = request?.cursor?.mode === cursorMode ? request.cursor.offset : 0;
  const slice = selectedPool.slice(selectedOffset, selectedOffset + limit);
  const nextOffset = selectedOffset + limit;
  let cursorInfo = null;

  if (cursorMode === 'curated_head') {
    const hasMoreInHead = nextOffset < curatedHeadPool.length;
    cursorInfo = hasMoreInHead
      ? buildDiscoveryCursorInfo({
          request,
          servingMode: 'curated_head',
          nextOffset,
          nextAbsoluteOffset: nextOffset,
          hasNextPage: true,
        })
      : buildDiscoveryCursorInfo({
          request,
          servingMode: 'exhaustive',
          nextOffset: 0,
          nextAbsoluteOffset: DISCOVERY_CURATED_HEAD_LIMIT,
          hasNextPage: exhaustivePool.length > 0,
        });
  } else {
    cursorInfo = buildDiscoveryCursorInfo({
      request,
      servingMode: 'exhaustive',
      nextOffset,
      nextAbsoluteOffset: getDiscoveryCursorAbsoluteOffset(request?.cursor, limit) + limit,
      hasNextPage: nextOffset < exhaustivePool.length,
    });
  }

  return {
    selectedEntries: slice,
    servingMode: cursorMode,
    cursorInfo,
    hasMore: cursorInfo.has_next_page,
    eligiblePoolCount: selectedPool.length,
    runtimeCorpusCount: corpusPool.length,
  };
}

const SHOPPING_CARD_CONTRACT_VERSION = 'pivota.shopping_card.v1';

function discoveryCardString(value) {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  return String(value).trim();
}

function firstDiscoveryCardString(...values) {
  for (const value of values) {
    const text = discoveryCardString(value);
    if (text) return text;
  }
  return '';
}

function discoveryCardArray(value) {
  return Array.isArray(value) ? value : [];
}

function formatDiscoveryCompactCount(count) {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1000000) return `${(count / 1000000).toFixed(count >= 10000000 ? 0 : 1)}m`;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
  return String(Math.round(count));
}

function formatDiscoveryTitleCase(value) {
  return discoveryCardString(value)
    .split(/\s+/)
    .map((token) => {
      if (!token) return token;
      return token.charAt(0).toUpperCase() + token.slice(1);
    })
    .join(' ');
}

function formatDiscoveryCategoryLabel(value) {
  return discoveryCardString(value)
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

function normalizeDiscoveryReviewSummary(value) {
  const source = value && typeof value === 'object' ? value : {};
  const scale = Number(source.scale || source.rating_scale || 5) || 5;
  const rawRating =
    Number(source.rating || source.average_rating || source.avg_rating || source.value || 0) || 0;
  const normalizedRating =
    rawRating > 0 ? Math.min(5, scale === 5 ? rawRating : (rawRating / scale) * 5) : null;
  const reviewCount =
    Number(source.review_count || source.reviewCount || source.count || source.total_reviews || 0) || 0;
  if (!normalizedRating && !reviewCount) return null;
  return {
    rating: normalizedRating,
    review_count: reviewCount,
  };
}

function buildDiscoveryReviewBadge(reviewSummary) {
  return buildDisplayableProofBadge(
    {
      review_summary: normalizeDiscoveryReviewSummary(reviewSummary),
    },
    { formatCompactCount: formatDiscoveryCompactCount },
  );
}

function normalizeDiscoveryBadgeLabel(value) {
  return discoveryCardString(value)
    .split(/\s+/)
    .map((token) => {
      if (!token) return token;
      if (/^[A-Z0-9]+$/.test(token)) return token;
      return token.charAt(0).toUpperCase() + token.slice(1);
    })
    .join(' ');
}

function normalizeDiscoveryMarketSignalBadges(value) {
  const seen = new Set();
  const out = [];
  for (const item of normalizeMarketSignalBadges(discoveryCardArray(value))) {
    const row = item && typeof item === 'object' ? item : null;
    const label = firstDiscoveryCardString(row?.badge_label, row?.label);
    if (!label) continue;
    const badge = {
      badge_type: discoveryCardString(row?.badge_type || row?.type),
      badge_label: label,
    };
    const key = `${badge.badge_type}::${badge.badge_label}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(badge);
  }
  return out;
}

function getProductIntelKbStore() {
  if (productIntelKbStore !== null) return productIntelKbStore;
  try {
    // Lazy-load so tests can stub the store without depending on discoveryFeed module init order.
    // eslint-disable-next-line global-require
    productIntelKbStore = require('../auroraBff/productIntelKbStore');
  } catch {
    productIntelKbStore = {};
  }
  return productIntelKbStore;
}

function extractDiscoveryProductIntelBundle(entry) {
  const analysis = asPlainObject(entry?.analysis);
  if (!analysis) return null;
  return (
    asPlainObject(analysis.product_intel_v1) ||
    asPlainObject(analysis.product_intel) ||
    asPlainObject(analysis.bundle) ||
    null
  );
}

function applyDiscoveryProductIntelBundle(candidate, bundle) {
  if (!candidate || typeof candidate !== 'object') return candidate;
  const raw = asPlainObject(candidate.raw);
  if (!raw || !bundle || typeof bundle !== 'object') return candidate;

  const shoppingCard = asPlainObject(bundle.shopping_card);
  const searchCard = asPlainObject(bundle.search_card);
  const marketSignalBadges = Array.isArray(bundle.market_signal_badges)
    ? bundle.market_signal_badges
    : undefined;
  const reviewSummary =
    bundle.review_summary && typeof bundle.review_summary === 'object' ? bundle.review_summary : undefined;
  const communitySignals =
    bundle.community_signals && typeof bundle.community_signals === 'object'
      ? bundle.community_signals
      : undefined;

  return {
    ...candidate,
    raw: {
      ...raw,
      product_intel: bundle,
      ...(shoppingCard ? { shopping_card: shoppingCard } : {}),
      ...(searchCard ? { search_card: searchCard } : {}),
      ...(marketSignalBadges ? { market_signal_badges: marketSignalBadges } : {}),
      ...(reviewSummary ? { review_summary: reviewSummary } : {}),
      ...(communitySignals ? { community_signals: communitySignals } : {}),
      ...(discoveryCardString(bundle.evidence_profile)
        ? { evidence_profile: discoveryCardString(bundle.evidence_profile) }
        : {}),
      ...(discoveryCardString(shoppingCard?.title) ? { card_title: discoveryCardString(shoppingCard.title) } : {}),
      ...(discoveryCardString(shoppingCard?.subtitle)
        ? { card_subtitle: discoveryCardString(shoppingCard.subtitle) }
        : {}),
      ...(discoveryCardString(shoppingCard?.proof_badge)
        ? { card_badge: discoveryCardString(shoppingCard.proof_badge) }
        : {}),
      ...(discoveryCardString(shoppingCard?.highlight)
        ? { card_highlight: discoveryCardString(shoppingCard.highlight) }
        : {}),
      ...(discoveryCardString(shoppingCard?.intro) ? { card_intro: discoveryCardString(shoppingCard.intro) } : {}),
    },
  };
}

async function hydrateDiscoveryCandidateProductIntel(candidate) {
  if (!candidate || typeof candidate !== 'object') return candidate;
  const kbKeys = buildDiscoveryProductIntelKbKeys(candidate);
  if (!kbKeys.length) return candidate;

  const { getProductIntelKbEntry } = getProductIntelKbStore();
  if (typeof getProductIntelKbEntry !== 'function') return candidate;

  let kbEntry = null;
  for (const kbKey of kbKeys) {
    try {
      kbEntry = await getProductIntelKbEntry(kbKey);
    } catch {
      kbEntry = null;
    }
    if (extractDiscoveryProductIntelBundle(kbEntry)) break;
  }

  const bundle = extractDiscoveryProductIntelBundle(kbEntry);
  if (!bundle) return candidate;
  return applyDiscoveryProductIntelBundle(candidate, bundle);
}

function buildDiscoveryProductIntelKbKeys(candidate) {
  const raw = asPlainObject(candidate?.raw);
  const keys = [];
  const add = (value) => {
    const productId = String(value || '').trim();
    if (!productId) return;
    const key = `product:${productId}`;
    if (!keys.includes(key)) keys.push(key);
  };
  add(raw?.product_id);
  add(candidate?.productId);
  add(raw?.external_product_id);
  add(candidate?.external_product_id);
  add(raw?.source_product_id);
  add(candidate?.source_product_id);
  add(raw?.external_seed_product_id);
  add(candidate?.external_seed_product_id);
  add(raw?.pivota_signature_id);
  add(candidate?.pivota_signature_id);
  add(raw?.signature_id);
  add(candidate?.signature_id);
  add(raw?.parent_external_product_id);
  add(candidate?.parent_external_product_id);
  return keys;
}

function buildDiscoveryProductIntelKbKey(candidate) {
  return buildDiscoveryProductIntelKbKeys(candidate)[0] || '';
}

async function hydrateDiscoveryCandidatesProductIntel(candidates, request) {
  if (!Array.isArray(candidates) || !candidates.length) return candidates;
  const responseDetail = String(request?.response_detail || '').trim().toLowerCase();
  if (responseDetail && responseDetail !== 'card' && responseDetail !== 'full') return candidates;
  const { getProductIntelKbEntries } = getProductIntelKbStore();
  if (typeof getProductIntelKbEntries === 'function') {
    let kbEntriesByKey = null;
    try {
      kbEntriesByKey = await getProductIntelKbEntries(
        Array.from(new Set(candidates.flatMap((candidate) => buildDiscoveryProductIntelKbKeys(candidate)))),
      );
    } catch {
      kbEntriesByKey = null;
    }
    if (kbEntriesByKey && typeof kbEntriesByKey.get === 'function') {
      return candidates.map((candidate) => {
        for (const kbKey of buildDiscoveryProductIntelKbKeys(candidate)) {
          const kbEntry = kbEntriesByKey.get(kbKey);
          const bundle = extractDiscoveryProductIntelBundle(kbEntry);
          if (bundle) return applyDiscoveryProductIntelBundle(candidate, bundle);
        }
        return candidate;
      });
    }
  }
  return Promise.all(candidates.map((candidate) => hydrateDiscoveryCandidateProductIntel(candidate)));
}

function readDiscoveryConfiguredBadge(raw) {
  const attributes = raw?.attributes && typeof raw.attributes === 'object' ? raw.attributes : null;
  const merchandising =
    raw?.raw_detail?.merchandising && typeof raw.raw_detail.merchandising === 'object'
      ? raw.raw_detail.merchandising
      : null;
  const label = firstDiscoveryCardString(
    raw?.card_badge,
    raw?.badge,
    raw?.editorial_badge,
    attributes?.card_badge,
    attributes?.card_label,
    attributes?.badge,
    attributes?.editorial_badge,
    merchandising?.card_badge,
    merchandising?.card_label,
    merchandising?.badge,
    merchandising?.editorial_badge,
  );
  if (!label) return null;
  return {
    badge_type: 'configured_badge',
    badge_label: label,
  };
}

function readDiscoveryBadgeFromTags(tags) {
  for (const rawTag of discoveryCardArray(tags)) {
    const tag = discoveryCardString(rawTag);
    if (!tag) continue;
    const match = tag.match(/^(editorial|media|award|creator)\s*:\s*(.+)$/i);
    if (!match) continue;
    const type = `${String(match[1]).toLowerCase()}_signal`;
    const label = normalizeDiscoveryBadgeLabel(match[2] || '');
    if (!label) continue;
    return {
      badge_type: type,
      badge_label: label,
    };
  }
  return null;
}

function buildDiscoveryMarketSignalBadges(raw, candidate) {
  const reviewSummary = normalizeEvidenceReviewSummary(raw?.review_summary || candidate?.raw?.review_summary);
  const communitySignals =
    raw?.community_signals ||
    raw?.communitySignals ||
    raw?.shopping_card?.community_signals ||
    raw?.shoppingCard?.community_signals ||
    candidate?.raw?.community_signals;
  const explicit = normalizeDiscoveryMarketSignalBadges(
    filterDisplayableMarketSignalBadges(
      raw?.market_signal_badges ||
        raw?.marketSignalBadges ||
        raw?.shopping_card?.market_signal_badges ||
        raw?.shoppingCard?.marketSignalBadges,
      {
        review_summary: reviewSummary,
        community_signals: communitySignals,
      },
    ),
  );
  if (explicit.length) return explicit;

  const synthetic = [];
  const reviewBadge = buildDiscoveryReviewBadge(reviewSummary);
  if (reviewBadge) synthetic.push(reviewBadge);
  return normalizeDiscoveryMarketSignalBadges(synthetic);
}

function buildDiscoveryCardSubtitle(raw, candidate) {
  const explicit = firstDiscoveryCardString(
    raw?.card_subtitle,
    raw?.search_card?.compact_candidate,
    raw?.searchCard?.compact_candidate,
    raw?.search_card_compact_candidate,
    raw?.shopping_card?.subtitle,
    raw?.shoppingCard?.subtitle,
  );
  if (explicit) return explicit;

  const category = firstDiscoveryCardString(
    raw?.product_type,
    raw?.productType,
    raw?.category,
    raw?.department,
    candidate?.category,
    candidate?.parentCategory,
  );
  if (!category) return '';
  const formatted = formatDiscoveryCategoryLabel(category);
  if (!formatted || /^(General|External)$/i.test(formatted)) return '';
  return formatted.slice(0, 48);
}

function buildDiscoveryCardHighlight(raw) {
  const bundle = raw?.product_intel || raw?.productIntel || null;
  const title = firstDiscoveryCardString(
    raw?.card_title,
    raw?.search_card?.title_candidate,
    raw?.searchCard?.title_candidate,
    raw?.shopping_card?.title,
    raw?.shoppingCard?.title,
    raw?.title,
    raw?.name,
  );
  const subtitle = firstDiscoveryCardString(
    raw?.card_subtitle,
    raw?.search_card?.compact_candidate,
    raw?.searchCard?.compact_candidate,
    raw?.shopping_card?.subtitle,
    raw?.shoppingCard?.subtitle,
  );
  const explicit = normalizeSurfaceText(
    firstDiscoveryCardString(
      raw?.card_highlight,
      raw?.search_card?.highlight_candidate,
      raw?.searchCard?.highlight_candidate,
      raw?.search_card_highlight_candidate,
      raw?.shopping_card?.highlight,
      raw?.shoppingCard?.highlight,
    ),
  );
  const resolvedExplicit = resolveDisplayableCompactHighlight(explicit, {
    bundle,
    title,
    subtitle,
  });
  if (resolvedExplicit) return resolvedExplicit;

  const signal = pickSurfaceableExternalHighlightSignal(
    bundle?.external_highlight_signals ||
      raw?.shopping_card?.external_highlight_signals ||
      raw?.shoppingCard?.external_highlight_signals,
    {
      surfaceTarget: 'shopping_card_highlight',
    },
  );

  return resolveDisplayableCompactHighlight(
    normalizeSurfaceText(signal?.surface_text) || normalizeSurfaceText(signal?.claim_text),
    {
      bundle,
      title,
      subtitle,
    },
  );
}

function buildDiscoveryCardPayload(raw, candidate) {
  const marketSignalBadges = buildDiscoveryMarketSignalBadges(raw, candidate);
  const title = firstDiscoveryCardString(
    raw?.card_title,
    raw?.search_card?.title_candidate,
    raw?.searchCard?.title_candidate,
    raw?.search_card_title_candidate,
    raw?.shopping_card?.title,
    raw?.shoppingCard?.title,
    raw?.title,
    raw?.name,
    candidate?.productId,
  );
  const subtitle = buildDiscoveryCardSubtitle(raw, candidate);
  const highlight = buildDiscoveryCardHighlight(raw);
  const proofBadge = firstDiscoveryCardString(marketSignalBadges[0]?.badge_label);
  const intro = normalizeCardIntroCandidate(
    firstDiscoveryCardString(
      raw?.search_card?.intro_candidate,
      raw?.searchCard?.intro_candidate,
      raw?.search_card_intro_candidate,
      raw?.card_intro,
      raw?.shopping_card?.intro,
      raw?.shoppingCard?.intro,
    ),
    {
      fallback: firstDiscoveryCardString(
        raw?.product_intel?.product_intel_core?.what_it_is?.body,
        raw?.productIntel?.product_intel_core?.what_it_is?.body,
        raw?.description,
        raw?.summary,
      ),
    },
  );
  const evidenceProfile = firstDiscoveryCardString(
    raw?.evidence_profile,
    raw?.product_intel?.evidence_profile,
    raw?.productIntel?.evidence_profile,
  );

  return {
    contract_version: SHOPPING_CARD_CONTRACT_VERSION,
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(highlight ? { highlight } : {}),
    ...(proofBadge ? { proof_badge: proofBadge } : {}),
    ...(intro ? { intro } : {}),
    ...(marketSignalBadges.length ? { market_signal_badges: marketSignalBadges } : {}),
    ...(evidenceProfile ? { evidence_profile: evidenceProfile } : {}),
  };
}

function isDiscoveryPivotaSignatureProductId(value) {
  return /^sig[_:]/i.test(String(value || '').trim());
}

function isDiscoveryExternalSeedProductId(value) {
  return /^ext[_:]/i.test(String(value || '').trim());
}

function firstDiscoveryExternalSeedProductId(...values) {
  for (const value of values) {
    const candidate = String(value || '').trim();
    if (isDiscoveryExternalSeedProductId(candidate)) return candidate;
  }
  return '';
}

function resolveDiscoveryVisibleProductId(raw = {}, candidate = {}) {
  const sigId = String(raw.pivota_signature_id || raw.signature_id || '').trim();
  if (isDiscoveryPivotaSignatureProductId(sigId)) return sigId;
  return String(raw.product_id || raw.id || candidate.productId || '').trim();
}

/** The currency a card is priced in: resolved from the row like the guard does; 'USD' only when the row says nothing. */
function resolveDiscoveryCardCurrency(raw) {
  const priced = resolveCanonicalSearchProductPrice(raw);
  if (priced && priced.currency) return priced.currency;
  const nested = raw && raw.price && typeof raw.price === 'object' && !Array.isArray(raw.price) ? raw.price.currency : null;
  const written = [raw && raw.currency, raw && raw.currency_code, raw && raw.price_currency, raw && raw.priceCurrency, nested]
    .find((value) => value !== null && value !== undefined && String(value).trim() !== '');
  return written ? String(written).trim().toUpperCase() : 'USD';
}

function formatDiscoveryResponseProduct(candidate, request = null) {
  const { __discovery_provider, ...raw } = candidate.raw || {};
  const visibleProductId = resolveDiscoveryVisibleProductId(raw, candidate);
  const sourceProductId = firstDiscoveryExternalSeedProductId(
    raw.source_product_id,
    raw.external_product_id,
    raw.external_seed_product_id,
    raw.platform_product_id,
    raw.product_id,
    raw.id,
    candidate.productId,
  );
  if (request?.response_detail === 'card') {
    const imageUrl = String(raw.image_url || raw.imageUrl || '').trim();
    const title = String(raw.title || raw.name || '').trim();
    const category = raw.category || candidate.parentCategory || candidate.category || undefined;
    const productType = raw.product_type || raw.productType || candidate.category || undefined;
    const brand = raw.brand || candidate.brand || undefined;
    const price =
      raw.price != null
        ? raw.price
        : Number.isFinite(candidate?.priceAmount)
          ? candidate.priceAmount
          : undefined;
    const inStock = isCandidateSellable(raw);
    const shoppingCard = buildDiscoveryCardPayload(raw, candidate);
    const marketSignalBadges = normalizeDiscoveryMarketSignalBadges(shoppingCard.market_signal_badges);
    const searchCard = {
      title_candidate: shoppingCard.title,
      ...(shoppingCard.subtitle ? { compact_candidate: shoppingCard.subtitle } : {}),
      ...(shoppingCard.highlight ? { highlight_candidate: shoppingCard.highlight } : {}),
      ...(shoppingCard.proof_badge ? { proof_badge_candidate: shoppingCard.proof_badge } : {}),
      ...(shoppingCard.intro ? { intro_candidate: shoppingCard.intro } : {}),
    };

    return {
      id: visibleProductId || candidate.productId,
      product_id: visibleProductId || candidate.productId,
      merchant_id: raw.merchant_id || candidate.merchantId,
      ...(raw.merchant_name ? { merchant_name: raw.merchant_name } : {}),
      ...(raw.external_redirect_url ? { external_redirect_url: raw.external_redirect_url } : {}),
      ...(raw.external_seed_id ? { external_seed_id: raw.external_seed_id } : {}),
      ...(raw.source ? { source: raw.source } : {}),
      ...(raw.disclosure_text ? { disclosure_text: raw.disclosure_text } : {}),
      ...(raw.platform ? { platform: raw.platform } : {}),
      ...(raw.platform_product_id ? { platform_product_id: raw.platform_product_id } : {}),
      ...(sourceProductId ? { source_product_id: raw.source_product_id || sourceProductId } : {}),
      ...(sourceProductId ? { external_product_id: raw.external_product_id || sourceProductId } : {}),
      ...(sourceProductId ? { external_seed_product_id: raw.external_seed_product_id || sourceProductId } : {}),
      ...(raw.pivota_signature_id ? { pivota_signature_id: raw.pivota_signature_id } : {}),
      ...(raw.pivota_canonical_url ? { pivota_canonical_url: raw.pivota_canonical_url } : {}),
      ...(raw.merchant_canonical_url ? { merchant_canonical_url: raw.merchant_canonical_url } : {}),
      ...(raw.destination_url ? { destination_url: raw.destination_url } : {}),
      ...(raw.variant_id ? { variant_id: raw.variant_id } : {}),
      ...(raw.sku_id ? { sku_id: raw.sku_id } : {}),
      ...(raw.sku ? { sku: raw.sku } : {}),
      ...(raw.sellable_item_group_id ? { sellable_item_group_id: raw.sellable_item_group_id } : {}),
      ...(raw.product_line_id ? { product_line_id: raw.product_line_id } : {}),
      ...(raw.review_family_id ? { review_family_id: raw.review_family_id } : {}),
      // Set only by the shade-line card collapse (SHADE_LINE_CARD_COLLAPSE_ENABLED).
      ...(raw.shade_line && typeof raw.shade_line === 'object' ? { shade_line: raw.shade_line, shade_count: raw.shade_count } : {}),
      ...(raw.identity_confidence != null ? { identity_confidence: raw.identity_confidence } : {}),
      ...(Array.isArray(raw.match_basis) ? { match_basis: raw.match_basis } : {}),
      ...(raw.canonical_scope ? { canonical_scope: raw.canonical_scope } : {}),
      ...(raw.identity_graph && typeof raw.identity_graph === 'object'
        ? { identity_graph: raw.identity_graph }
        : {}),
      ...(Array.isArray(raw.group_members) ? { group_members: raw.group_members } : {}),
      title: title || candidate.productId,
      price,
      // The row's RESOLVED currency (the same reader the serving-currency guard and the shopping-agent
      // price contract use: currency / currency_code / price_currency, a nested price object, offers,
      // variants). `raw.currency || 'USD'` labelled a row carrying only price_currency:'SGD' as USD -- the
      // guard then dropped it -- and an SGD price object as "USD" on the card.
      currency: resolveDiscoveryCardCurrency(raw),
      ...(imageUrl ? { image_url: imageUrl } : {}),
      ...(brand ? { brand } : {}),
      ...(category ? { category } : {}),
      ...(productType ? { product_type: productType } : {}),
      in_stock: inStock,
      ...(Array.isArray(raw.tags) && raw.tags.length ? { tags: raw.tags } : {}),
      ...(raw.department ? { department: raw.department } : {}),
      ...(raw.review_summary && typeof raw.review_summary === 'object'
        ? { review_summary: raw.review_summary }
        : {}),
      ...(raw.attributes && typeof raw.attributes === 'object' ? { attributes: raw.attributes } : {}),
      ...(raw.seller_feedback_summary && typeof raw.seller_feedback_summary === 'object'
        ? { seller_feedback_summary: raw.seller_feedback_summary }
        : {}),
      card_title: shoppingCard.title,
      ...(shoppingCard.subtitle ? { card_subtitle: shoppingCard.subtitle } : {}),
      ...(shoppingCard.highlight ? { card_highlight: shoppingCard.highlight } : {}),
      ...(shoppingCard.proof_badge ? { card_badge: shoppingCard.proof_badge } : {}),
      ...(shoppingCard.intro ? { card_intro: shoppingCard.intro } : {}),
      search_card: searchCard,
      shopping_card: shoppingCard,
      ...(marketSignalBadges.length ? { market_signal_badges: marketSignalBadges } : {}),
    };
  }

  const shoppingCard = buildDiscoveryCardPayload(raw, candidate);
  const marketSignalBadges = normalizeDiscoveryMarketSignalBadges(shoppingCard.market_signal_badges);
  const searchCard = {
    title_candidate: shoppingCard.title,
    ...(shoppingCard.subtitle ? { compact_candidate: shoppingCard.subtitle } : {}),
    ...(shoppingCard.highlight ? { highlight_candidate: shoppingCard.highlight } : {}),
    ...(shoppingCard.proof_badge ? { proof_badge_candidate: shoppingCard.proof_badge } : {}),
    ...(shoppingCard.intro ? { intro_candidate: shoppingCard.intro } : {}),
  };
  const hasNormalizedCardFields =
    Boolean(shoppingCard.title) ||
    Boolean(shoppingCard.subtitle) ||
    Boolean(shoppingCard.highlight) ||
    Boolean(shoppingCard.proof_badge) ||
    Boolean(shoppingCard.intro);

  return {
    ...raw,
    id: visibleProductId || candidate.productId,
    product_id: visibleProductId || candidate.productId,
    ...(sourceProductId ? { source_product_id: raw.source_product_id || sourceProductId } : {}),
    ...(sourceProductId ? { external_product_id: raw.external_product_id || sourceProductId } : {}),
    ...(sourceProductId ? { external_seed_product_id: raw.external_seed_product_id || sourceProductId } : {}),
    merchant_id: raw.merchant_id || candidate.merchantId,
    ...(raw.brand ? {} : candidate.brand ? { brand: candidate.brand } : {}),
    ...(raw.category ? {} : candidate.category ? { category: candidate.category } : {}),
    ...(raw.product_type || !candidate.category ? {} : { product_type: candidate.category }),
    ...(hasNormalizedCardFields ? { card_title: shoppingCard.title } : {}),
    ...(shoppingCard.subtitle ? { card_subtitle: shoppingCard.subtitle } : {}),
    ...(shoppingCard.proof_badge ? { card_badge: shoppingCard.proof_badge } : {}),
    ...(shoppingCard.highlight ? { card_highlight: shoppingCard.highlight } : {}),
    ...(shoppingCard.intro ? { card_intro: shoppingCard.intro } : {}),
    ...(hasNormalizedCardFields ? { search_card: searchCard } : {}),
    ...(hasNormalizedCardFields ? { shopping_card: shoppingCard } : {}),
    ...(marketSignalBadges.length ? { market_signal_badges: marketSignalBadges } : {}),
  };
}

function buildNormalizedCandidateKey(candidate, { brandScoped = false } = {}) {
  if (!candidate || typeof candidate !== 'object') return '';
  return buildDiscoveryDedupKey(
    {
      merchant_id: candidate.raw?.merchant_id || candidate.merchantId,
      product_id: candidate.raw?.product_id || candidate.productId,
      id: candidate.raw?.id || candidate.productId,
      canonical_url: candidate.raw?.canonical_url,
      destination_url: candidate.raw?.destination_url,
      url: candidate.raw?.url,
      brand: candidate.raw?.brand || candidate.brand,
      brand_name: candidate.raw?.brand_name,
      vendor: candidate.raw?.vendor,
      vendor_name: candidate.raw?.vendor_name,
      manufacturer: candidate.raw?.manufacturer,
      title: candidate.raw?.title || candidate.raw?.name,
      name: candidate.raw?.name,
    },
    { brandScoped },
  );
}

function buildNormalizedCandidateSemanticKey(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  return buildDiscoverySemanticProductKey({
    canonical_url: candidate.raw?.canonical_url,
    destination_url: candidate.raw?.destination_url,
    url: candidate.raw?.url,
    brand: candidate.raw?.brand || candidate.brand,
    brand_name: candidate.raw?.brand_name,
    vendor: candidate.raw?.vendor,
    vendor_name: candidate.raw?.vendor_name,
    manufacturer: candidate.raw?.manufacturer,
    title: candidate.raw?.title || candidate.raw?.name,
    name: candidate.raw?.name,
    product_type: candidate.raw?.product_type || candidate.category,
    category: candidate.raw?.category || candidate.parentCategory,
    parent_category: candidate.parentCategory,
  });
}

function buildCandidateSourceListingRef(candidate) {
  return buildSourceListingRef({
    merchantId: candidate?.raw?.merchant_id || candidate?.merchantId,
    productId: candidate?.raw?.product_id || candidate?.productId,
  });
}

function normalizeIdentityGraphRowForDiscovery(row) {
  if (!row || typeof row !== 'object') return null;
  const sourceListingRef = String(row.source_listing_ref || '').trim();
  const sellableItemGroupId = String(row.sellable_item_group_id || '').trim();
  if (!sourceListingRef || !sellableItemGroupId) return null;
  return {
    ...row,
    source_listing_ref: sourceListingRef,
    sellable_item_group_id: sellableItemGroupId,
    product_line_id: String(row.product_line_id || '').trim() || null,
    review_family_id: String(row.review_family_id || '').trim() || null,
    merchant_id: String(row.merchant_id || '').trim(),
    product_id: String(row.product_id || '').trim(),
    source_kind: String(row.source_kind || '').trim(),
    source_tier: String(row.source_tier || '').trim(),
    identity_confidence: Number(row.identity_confidence || 0) || 0,
    match_basis: Array.isArray(row.match_basis) ? row.match_basis : [],
  };
}

function scoreIdentityDiscoveryCanonicalCandidate(candidate, row, { requestedSourceRef = '', index = 0 } = {}) {
  let score = 0;
  if (row?.source_tier === 'brand') score += 100;
  if (row?.source_kind === 'external_seed') score += 25;
  if (row?.source_listing_ref && requestedSourceRef && row.source_listing_ref === requestedSourceRef) score += 5;
  if (candidate?.raw?.external_redirect_url || candidate?.raw?.canonical_url || candidate?.raw?.destination_url) {
    score += 4;
  }
  if (candidate?.raw?.image_url || candidate?.raw?.imageUrl) score += 2;
  if (Number.isFinite(Number(candidate?.priceAmount)) && Number(candidate.priceAmount) > 0) score += 1;
  score += Math.min(10, Number(row?.identity_confidence || 0) * 10);
  score -= index / 1000;
  return score;
}

function annotateIdentityDiscoveryCandidate(candidate, row, groupMembers) {
  if (!candidate || !row) return candidate;
  const safeGroupMembers = Array.isArray(groupMembers) ? groupMembers : [];
  return {
    ...candidate,
    // The row's shade-line decision (soft_identity.shade_line) rides OUTSIDE raw, so no card ever
    // projects it; only the shade-line card collapse reads it.
    ...(row.shade_line ? { identityShadeLine: row.shade_line } : {}),
    raw: {
      ...(candidate.raw || {}),
      pivota_signature_id: row.sellable_item_group_id,
      sellable_item_group_id: row.sellable_item_group_id,
      product_line_id: row.product_line_id,
      review_family_id: row.review_family_id,
      identity_confidence: row.identity_confidence,
      match_basis: row.match_basis,
      canonical_scope: 'synthetic',
      identity_graph: {
        source_listing_ref: row.source_listing_ref,
        sellable_item_group_id: row.sellable_item_group_id,
        product_line_id: row.product_line_id,
        review_family_id: row.review_family_id,
        grouped_candidate_count: safeGroupMembers.length,
      },
      group_members: safeGroupMembers,
    },
  };
}

async function applyIdentityGraphDiscoveryDedupe(candidates, {
  request = null,
  identityGraphRowsResolverFn = listLivePdpIdentityRowsForRefs,
} = {}) {
  if (!Array.isArray(candidates) || candidates.length < 1 || typeof identityGraphRowsResolverFn !== 'function') {
    return {
      candidates,
      stats: {
        applied: false,
        matched_candidates: 0,
        groups_collapsed: 0,
        duplicate_candidates_dropped: 0,
      },
    };
  }

  const sourceRefs = candidates.map((candidate) => buildCandidateSourceListingRef(candidate)).filter(Boolean);
  const uniqueSourceRefs = uniqStrings(sourceRefs, 500);
  if (!uniqueSourceRefs.length) {
    return {
      candidates,
      stats: {
        applied: false,
        matched_candidates: 0,
        groups_collapsed: 0,
        duplicate_candidates_dropped: 0,
      },
    };
  }

  let rows = [];
  try {
    rows = await identityGraphRowsResolverFn({ sourceListingRefs: uniqueSourceRefs });
  } catch (err) {
    logger.warn(
      {
        err: err?.message || String(err),
        refs_count: uniqueSourceRefs.length,
      },
      'PDP identity graph discovery dedupe skipped after resolver failure',
    );
    return {
      candidates,
      stats: {
        applied: false,
        matched_candidates: 0,
        groups_collapsed: 0,
        duplicate_candidates_dropped: 0,
        error: err?.code || err?.name || 'IDENTITY_GRAPH_DISCOVERY_RESOLVER_FAILED',
      },
    };
  }

  const rowsByRef = new Map();
  for (const rawRow of rows || []) {
    const row = normalizeIdentityGraphRowForDiscovery(rawRow);
    if (!row) continue;
    rowsByRef.set(row.source_listing_ref, row);
  }
  if (!rowsByRef.size) {
    return {
      candidates,
      stats: {
        applied: false,
        matched_candidates: 0,
        groups_collapsed: 0,
        duplicate_candidates_dropped: 0,
      },
    };
  }

  const requestedSourceRef = buildSourceListingRef({
    merchantId: request?.source_product_ref?.merchant_id,
    productId: request?.source_product_ref?.product_id,
  });
  const buckets = [];
  const groupedBuckets = new Map();
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const sourceRef = buildCandidateSourceListingRef(candidate);
    const row = rowsByRef.get(sourceRef) || null;
    if (!row?.sellable_item_group_id) {
      buckets.push({ key: `candidate:${index}`, entries: [{ candidate, row: null, index }] });
      continue;
    }
    const key = `sellable:${row.sellable_item_group_id}`;
    let bucket = groupedBuckets.get(key);
    if (!bucket) {
      bucket = { key, entries: [] };
      groupedBuckets.set(key, bucket);
      buckets.push(bucket);
    }
    bucket.entries.push({ candidate, row, index });
  }

  let matchedCandidates = 0;
  let groupsCollapsed = 0;
  let duplicateCandidatesDropped = 0;
  const deduped = [];
  for (const bucket of buckets) {
    const entries = Array.isArray(bucket.entries) ? bucket.entries : [];
    const identityEntries = entries.filter((entry) => entry.row?.sellable_item_group_id);
    matchedCandidates += identityEntries.length;
    if (!identityEntries.length) {
      deduped.push(entries[0]?.candidate);
      continue;
    }

    const groupMembers = identityEntries.map(({ row }) => ({
      merchant_id: row.merchant_id,
      product_id: row.product_id,
      source_kind: row.source_kind,
      source_tier: row.source_tier,
      source_listing_ref: row.source_listing_ref,
    }));
    let best = identityEntries[0];
    let bestScore = scoreIdentityDiscoveryCanonicalCandidate(best.candidate, best.row, {
      requestedSourceRef,
      index: best.index,
    });
    for (const entry of identityEntries.slice(1)) {
      const score = scoreIdentityDiscoveryCanonicalCandidate(entry.candidate, entry.row, {
        requestedSourceRef,
        index: entry.index,
      });
      if (score > bestScore) {
        best = entry;
        bestScore = score;
      }
    }

    if (identityEntries.length > 1) {
      groupsCollapsed += 1;
      duplicateCandidatesDropped += identityEntries.length - 1;
    }
    deduped.push(annotateIdentityDiscoveryCandidate(best.candidate, best.row, groupMembers));
  }

  return {
    candidates: deduped.filter(Boolean),
    stats: {
      applied: true,
      matched_candidates: matchedCandidates,
      groups_collapsed: groupsCollapsed,
      duplicate_candidates_dropped: duplicateCandidatesDropped,
    },
  };
}

function buildCandidateCounts({
  raw,
  normalized,
  scored,
  eligiblePool,
  returned,
  sameDomain,
  semanticDeduped,
  identityGraphDeduped,
} = {}) {
  return {
    raw: Number(raw || 0),
    normalized: Number(normalized || 0),
    scored: Number(scored || 0),
    eligible_pool: Number(eligiblePool || 0),
    returned: Number(returned || 0),
    ...(sameDomain != null ? { same_domain: Number(sameDomain || 0) } : {}),
    ...(semanticDeduped != null ? { semantic_deduped: Number(semanticDeduped || 0) } : {}),
    ...(identityGraphDeduped != null ? { identity_graph_deduped: Number(identityGraphDeduped || 0) } : {}),
  };
}

function getCandidateSource(options = {}) {
  if (Array.isArray(options.candidateProducts)) return 'override';
  return 'multi_provider';
}

function countSameDomainCandidates(candidates = [], profile = null) {
  if (!Array.isArray(candidates) || candidates.length === 0) return 0;
  const dominantDomain = String(profile?.dominantDomain || '').trim();
  if (dominantDomain) {
    return candidates.filter((candidate) => candidate?.domain === dominantDomain).length;
  }
  return candidates.filter((candidate) => candidate?.domain === 'beauty').length;
}

function buildFilterCounts(decisions = new Map()) {
  const counts = {};
  for (const decision of decisions instanceof Map ? decisions.values() : []) {
    const key = String(decision || '').trim();
    if (!key) continue;
    counts[key] = Number(counts[key] || 0) + 1;
  }
  return counts;
}

function topMapEntries(map, limit = 5) {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, score]) => ({
      key,
      score: roundMetric(score),
    }));
}

function buildRankDebug({
  ranked,
  orderedPool,
  decisions,
  profile,
  topCandidates,
  recallSummary,
  providerBreakdown,
  filterCounts,
} = {}) {
  const decisionMap = decisions instanceof Map ? decisions : new Map();
  const poolRanks = new Map(
    Array.isArray(orderedPool)
      ? orderedPool.map((entry, idx) => [entry.candidate.key, idx + 1])
      : [],
  );

  return {
    top_candidates: (Array.isArray(ranked) ? ranked : []).slice(0, topCandidates).map((entry, idx) => ({
      rank: idx + 1,
      pool_rank: poolRanks.get(entry.candidate.key) || null,
      decision: decisionMap.get(entry.candidate.key) || 'not_selected',
      merchant_id: entry.candidate.merchantId,
      product_id: entry.candidate.productId,
      provider: entry.candidate.provider || null,
      title: entry.candidate.raw.title || '',
      brand: entry.candidate.raw.brand || entry.candidate.brand || null,
      category: entry.candidate.raw.category || entry.candidate.parentCategory || null,
      product_type: entry.candidate.raw.product_type || entry.candidate.category || null,
      domain: entry.candidate.domain || 'unknown',
      beauty_bucket: entry.candidate.beautyBucket || null,
      scores: {
        final_score: roundMetric(entry.scores.finalScore),
        interest_score: roundMetric(entry.scores.interestScore),
        browse_base: roundMetric(entry.scores.browseBase),
        brand_score: roundMetric(entry.scores.brandScore),
        category_score: roundMetric(entry.scores.categoryScore),
        anchor_score: roundMetric(entry.scores.anchorScore),
        recent_query_score: roundMetric(entry.scores.recentQueryScore),
        domain_score: roundMetric(entry.scores.domainScore),
        bucket_score: roundMetric(entry.scores.bucketScore),
        cold_start_quality_score: roundMetric(entry.scores.coldStartQualityScore),
        cold_start_source_score: roundMetric(entry.scores.coldStartSourceScore),
      },
    })),
    profile_summary: {
      top_brands: topMapEntries(profile.brandAffinity, 5),
      top_categories: topMapEntries(profile.categoryAffinity, 5),
      dominant_domain: profile.dominantDomain || null,
      dominant_domain_score: roundMetric(profile.dominantDomainScore || 0),
      preferred_beauty_bucket: profile.preferredBeautyBucket || null,
      preferred_beauty_bucket_score: roundMetric(profile.preferredBeautyBucketScore || 0),
      beauty_bucket_scores: topMapEntries(profile.beautyBucketScores || new Map(), 4),
      domain_scores: topMapEntries(profile.domainScores || new Map(), 4),
      anchors: (profile.anchors || []).slice(0, MAX_ANCHORS).map((anchor) => ({
        merchant_id: anchor.merchant_id || null,
        product_id: anchor.product_id || null,
        brand: anchor.brand || null,
        category: anchor.category || anchor.parent_category || null,
      })),
      recent_query_tokens: Array.from(profile.queryTokens || []).sort((a, b) => a.localeCompare(b)),
    },
    recall_summary: (Array.isArray(recallSummary) ? recallSummary : []).map((step) => ({
      provider: String(step?.provider || '').trim() || null,
      label: String(step?.label || '').trim() || 'unknown',
      query: step?.query ? String(step.query) : null,
      offset: Number(step?.offset || 0),
      limit: Number(step?.limit || 0),
      status: step?.status == null ? null : Number(step.status),
      returned: Number(step?.returned || 0),
      latency_ms: Number(step?.latency_ms || 0),
      cache_hit: step?.cache_hit === true,
      ...(step?.cache_age_ms != null ? { cache_age_ms: Number(step.cache_age_ms || 0) } : {}),
      ...(step?.truncated_by_budget ? { truncated_by_budget: true } : {}),
      ...(step?.skipped ? { skipped: true } : {}),
      ...(step?.skip_reason ? { skip_reason: String(step.skip_reason) } : {}),
      ...(step?.failure_reason ? { failure_reason: String(step.failure_reason) } : {}),
      ...(step?.eligibility_reason === 'canonical_history_item_unavailable'
        ? { eligibility_reason: step.eligibility_reason } : {}),
      ...(step?.history_failure_reason
        ? { history_failure_reason: String(step.history_failure_reason), history_fallback: String(step.history_fallback || '') } : {}),
      ...(step?.config_source ? { config_source: String(step.config_source) } : {}),
      ...(step?.legacy_config_fallback ? { legacy_config_fallback: true } : {}),
      ...(step?.market ? { market: String(step.market) } : {}),
      ...(step?.market_source ? { market_source: String(step.market_source) } : {}),
      ...(Array.isArray(step?.warning_codes) && step.warning_codes.length > 0
        ? { warning_codes: uniqStrings(step.warning_codes, 12) }
        : {}),
      ...(step?.compound_intent ? { compound_intent: String(step.compound_intent) } : {}),
      ...(Array.isArray(step?.external_seed_tool_scopes) && step.external_seed_tool_scopes.length > 0
        ? { external_seed_tool_scopes: uniqStrings(step.external_seed_tool_scopes, 6) }
        : {}),
      ...(Array.isArray(step?.external_seed_stage_counts) && step.external_seed_stage_counts.length > 0
        ? { external_seed_stage_counts: step.external_seed_stage_counts }
        : {}),
      ...(step?.external_seed_raw_count != null
        ? { external_seed_raw_count: Number(step.external_seed_raw_count || 0) }
        : {}),
      ...(step?.external_seed_qualified_count != null
        ? { external_seed_qualified_count: Number(step.external_seed_qualified_count || 0) }
        : {}),
      ...(step?.external_seed_filtered_compound_count != null
        ? { external_seed_filtered_compound_count: Number(step.external_seed_filtered_compound_count || 0) }
        : {}),
      ...(step?.external_seed_filtered_query_text_count != null
        ? { external_seed_filtered_query_text_count: Number(step.external_seed_filtered_query_text_count || 0) }
        : {}),
      ...(step?.error ? { error: String(step.error) } : {}),
    })),
    provider_breakdown: Array.isArray(providerBreakdown) ? providerBreakdown : [],
    filter_counts: filterCounts && typeof filterCounts === 'object' ? filterCounts : {},
  };
}

function summarizeExternalSeedRecallTelemetry(recallSummary = []) {
  const summary = {
    compound_intent: null,
    external_seed_tool_scopes: [],
    external_seed_stage_counts: [],
    external_seed_raw_count: 0,
    external_seed_qualified_count: 0,
    external_seed_filtered_compound_count: 0,
    external_seed_filtered_query_text_count: 0,
  };
  for (const step of Array.isArray(recallSummary) ? recallSummary : []) {
    if (!step || typeof step !== 'object') continue;
    if (!summary.compound_intent && step.compound_intent) {
      summary.compound_intent = String(step.compound_intent);
    }
    if (Array.isArray(step.external_seed_tool_scopes)) {
      summary.external_seed_tool_scopes = uniqStrings(
        summary.external_seed_tool_scopes.concat(step.external_seed_tool_scopes),
        6,
      );
    }
    if (Array.isArray(step.external_seed_stage_counts)) {
      summary.external_seed_stage_counts.push(...step.external_seed_stage_counts);
    }
    summary.external_seed_raw_count += Math.max(0, Number(step.external_seed_raw_count || 0) || 0);
    summary.external_seed_qualified_count += Math.max(0, Number(step.external_seed_qualified_count || 0) || 0);
    summary.external_seed_filtered_compound_count += Math.max(
      0,
      Number(step.external_seed_filtered_compound_count || 0) || 0,
    );
    summary.external_seed_filtered_query_text_count += Math.max(
      0,
      Number(step.external_seed_filtered_query_text_count || 0) || 0,
    );
  }
  return summary;
}

// Phase timings for getDiscoveryFeed. The build reported ONE latency_ms and two
// unlogged sub-timers, so a p50 of 1.6s could not be attributed: the provider
// breakdown accounted for ~0ms of it and the database, measured live, for under
// 500ms. Marks are cumulative-since-the-previous-mark, so the phases PARTITION the
// wall clock rather than sampling it, and whatever the marks do not cover is
// reported as `unattributed` instead of vanishing — an instrument that hides the
// time it cannot explain is worse than none.
function createDiscoveryPhaseTimer(now = Date.now) {
  const startedAt = now();
  let last = startedAt;
  const phases = {};
  return {
    mark(name) {
      const at = now();
      phases[name] = Number(phases[name] || 0) + Math.max(0, at - last);
      last = at;
    },
    summary(totalMs) {
      const attributed = Object.values(phases).reduce((sum, value) => sum + value, 0);
      const total = Number.isFinite(totalMs) ? totalMs : Math.max(0, now() - startedAt);
      return { ...phases, unattributed: Math.max(0, total - attributed) };
    },
  };
}

async function buildDiscoveryFeedOnce(payload = {}, options = {}) {
  const startedAt = Date.now();
  const phaseTimer = createDiscoveryPhaseTimer();
  let request = null;
  let profile = null;
  let strategy = 'unknown';
  let personalizationSource = 'unknown';
  const candidateSource = getCandidateSource(options);
  let effectiveCandidateSource = candidateSource;
  let candidateCounts = buildCandidateCounts();
  let recallSummary = [];
  let providerBreakdown = [];
  let relationshipGraphDiscoveryStats = buildRelationshipGraphDiscoveryStats({ enabled: false });

  try {
    request = normalizeDiscoveryRequest(payload);
    profile = buildDiscoveryProfile(request.context);
    phaseTimer.mark('setup');
    strategy = profile.hasInterestSignals ? 'personalized_interest' : 'cold_start_curated';
    personalizationSource =
      strategy === 'personalized_interest' ? profile.personalizationSource : 'none';
    const candidateLimit = options.candidateLimit || resolveDiscoveryCandidateLimit(request);
    const brandScopeAliases = buildBrandScopeAliases(request.scope?.brand_names || []);
    const useStableBrowseCatalogCount = shouldUseStableBrowseCatalogTotal(request);
    const deferStableBrowseCatalogCount = !Array.isArray(options.candidateProducts) &&
      isPotentialCanonicalHistoryPrimary(request);
    const stableBrowseCatalogCountPromise =
      useStableBrowseCatalogCount && !deferStableBrowseCatalogCount
        ? countStableBrowseCatalogTotal(request)
        : Promise.resolve(null);
    const shouldUseBrandDirectPrimary =
      !Array.isArray(options.candidateProducts) &&
      brandScopeAliases.length > 0 &&
      shouldUseBrandDirectPoolAsPrimary(request);
    const brandDirectLimit = resolveBrandDirectCandidateLimit(request, candidateLimit);
    const scheduledBrandDirectLoad =
      !Array.isArray(options.candidateProducts) &&
      brandScopeAliases.length > 0 &&
      shouldUseBrandDirectPrimary
        ? scheduleBrandScopedDirectCandidatesLoad({
            request,
            brandAliases: brandScopeAliases,
            limit: brandDirectLimit,
            fetchExternalCandidatesFn: options.brandFallbackFetchExternalCandidatesFn,
            fetchInternalCandidatesFn: options.brandFallbackFetchInternalCandidatesFn,
          })
        : null;
    let prefetchedBrandDirectLoadResult = null;
    // #2219 put 1,009ms of a 1,114ms p50 inside `recall`, and showed that no entry in
    // provider_breakdown claims it - the loads below are not in that breakdown at all. These
    // marks split the window into its four awaits so the second can be attributed to one.
    phaseTimer.mark('recall_setup');
    if (shouldUseBrandDirectPrimary) {
      prefetchedBrandDirectLoadResult = scheduledBrandDirectLoad
        ? await scheduledBrandDirectLoad.startNow()
        : await loadBrandScopedDirectCandidates({
            request,
            brandAliases: brandScopeAliases,
            limit: brandDirectLimit,
            fetchExternalCandidatesFn: options.brandFallbackFetchExternalCandidatesFn,
            fetchInternalCandidatesFn: options.brandFallbackFetchInternalCandidatesFn,
          });
    }
    phaseTimer.mark('recall_brand_direct');
    const brandDirectAppliedPrimary =
      shouldUseBrandDirectPrimary &&
      Array.isArray(prefetchedBrandDirectLoadResult?.products) &&
      prefetchedBrandDirectLoadResult.products.length > 0;
    const brandDirectPoolEmpty =
      shouldUseBrandDirectPrimary && isCleanEmptyBrandDirectResult(prefetchedBrandDirectLoadResult);

    const candidateLoadResult = Array.isArray(options.candidateProducts)
      ? {
          products: options.candidateProducts,
          recallSummary: [],
          catalogUnavailableError: null,
        }
      : brandDirectAppliedPrimary
        ? buildBrandDirectPrimaryCandidateResult({
            request,
            profile,
            limit: candidateLimit,
            directLoadResult: prefetchedBrandDirectLoadResult,
          })
      : await loadCatalogCandidates({
          request,
          profile,
          limit: candidateLimit,
          providerOverrides: options.providerOverrides || null,
          identityGraphRowsResolverFn: options.identityGraphRowsResolverFn,
          brandDirectPoolEmpty,
        });
    const rawCandidates = Array.isArray(candidateLoadResult?.products)
      ? candidateLoadResult.products
      : [];
    recallSummary = Array.isArray(candidateLoadResult?.recallSummary)
      ? candidateLoadResult.recallSummary
      : [];
    providerBreakdown = Array.isArray(candidateLoadResult?.providerBreakdown)
      ? candidateLoadResult.providerBreakdown
      : [];
    if (typeof candidateLoadResult?.candidateSource === 'string' && candidateLoadResult.candidateSource.trim()) {
      effectiveCandidateSource = candidateLoadResult.candidateSource.trim();
    }
    const primaryPathUsed =
      typeof candidateLoadResult?.primaryPathUsed === 'string' && candidateLoadResult.primaryPathUsed.trim()
        ? candidateLoadResult.primaryPathUsed.trim()
        : 'multi_provider';
    const fallbackTriggered = candidateLoadResult?.fallbackTriggered === true;
    const fallbackReason =
      typeof candidateLoadResult?.fallbackReason === 'string' && candidateLoadResult.fallbackReason.trim()
        ? candidateLoadResult.fallbackReason.trim()
        : null;
    const catalogUnavailableError =
      candidateLoadResult?.catalogUnavailableError instanceof DiscoveryCatalogUnavailableError
        ? candidateLoadResult.catalogUnavailableError
        : null;
    phaseTimer.mark('recall_catalog');
    const canonicalHistoryFallbackReason =
      typeof candidateLoadResult?.canonicalHistoryFallbackReason === 'string'
        ? candidateLoadResult.canonicalHistoryFallbackReason
        : null;
    if (canonicalHistoryFallbackReason) {
      // The served candidates are the cold canonical feed, so rank and select
      // them exactly as the same request without history would. The recorded
      // views still drive suppression (viewedKeys reads request.context).
      profile = buildDiscoveryProfile({ ...request.context, recent_views: [], recent_queries: [] });
      strategy = 'cold_start_curated';
      personalizationSource = 'none';
    }
    const relationshipGraphDiscovery =
      (Array.isArray(options.candidateProducts) || canonicalHistoryFallbackReason ||
        ['canonical_sig_personalized', 'canonical_sig_explicit_brand'].includes(candidateLoadResult?.primaryPathUsed))
        ? {
            products: [],
            recallSummary: [],
            stats: buildRelationshipGraphDiscoveryStats({ enabled: false }),
          }
        : await loadRelationshipGraphDiscoveryCandidates({
            request,
            limit: Math.min(candidateLimit, DISCOVERY_RELATIONSHIP_GRAPH_LIMIT),
            enabled: options.relationshipGraphEnabled,
            recallFn: options.relationshipGraphRecallFn,
            logger,
          });
    relationshipGraphDiscoveryStats = relationshipGraphDiscovery.stats || relationshipGraphDiscoveryStats;
    phaseTimer.mark('recall_graph');
    let effectiveRawCandidates =
      Array.isArray(relationshipGraphDiscovery.products) && relationshipGraphDiscovery.products.length > 0
        ? relationshipGraphDiscovery.products.concat(rawCandidates)
        : rawCandidates;
    if (Array.isArray(relationshipGraphDiscovery.products) && relationshipGraphDiscovery.products.length > 0) {
      effectiveCandidateSource = `${effectiveCandidateSource}+relationship_graph`;
    }
    if (Array.isArray(relationshipGraphDiscovery.recallSummary) && relationshipGraphDiscovery.recallSummary.length > 0) {
      recallSummary = recallSummary.concat(relationshipGraphDiscovery.recallSummary);
    }
    observeDiscoveryCandidateCount({
      surface: request.surface,
      stage: 'raw',
      count: effectiveRawCandidates.length,
    });

    let normalizedCandidates = [];
    const seenKeys = new Set();
    const seenSemanticKeys = new Set();
    const brandScoped = brandScopeAliases.length > 0;
    let semanticDeduped = 0;
    let identityGraphDedupeStats = {
      applied: false,
      matched_candidates: 0,
      groups_collapsed: 0,
      duplicate_candidates_dropped: 0,
    };
    let shadeLineCollapseStats = { applied: false };
    for (let idx = 0; idx < effectiveRawCandidates.length; idx += 1) {
      const normalized = normalizeCandidateProduct(effectiveRawCandidates[idx], idx);
      if (!normalized) continue;
      const dedupKey = buildNormalizedCandidateKey(normalized, { brandScoped });
      if (!dedupKey || seenKeys.has(dedupKey)) continue;
      const semanticKey = buildNormalizedCandidateSemanticKey(normalized);
      if (semanticKey && seenSemanticKeys.has(semanticKey)) {
        semanticDeduped += 1;
        continue;
      }
      seenKeys.add(dedupKey);
      if (semanticKey) seenSemanticKeys.add(semanticKey);
      normalizedCandidates.push(normalized);
    }
    let scopedCandidates =
      brandScopeAliases.length > 0
        ? normalizedCandidates.filter((candidate) => matchesBrandScopeCandidate(candidate, brandScopeAliases))
        : normalizedCandidates;
    let brandEmptyReason = null;
    const skipBrandDirectPool = shouldSkipBrandDirectPool(scopedCandidates, {
      request,
      limit: candidateLimit,
    });

    if (brandScopeAliases.length > 0 && !skipBrandDirectPool && !brandDirectAppliedPrimary) {
      const directBrandLoadResult =
        prefetchedBrandDirectLoadResult ||
        (scheduledBrandDirectLoad
          ? await scheduledBrandDirectLoad.startNow()
          : await loadBrandScopedDirectCandidates({
              request,
              brandAliases: brandScopeAliases,
              limit: brandDirectLimit,
              fetchExternalCandidatesFn: options.brandFallbackFetchExternalCandidatesFn,
              fetchInternalCandidatesFn: options.brandFallbackFetchInternalCandidatesFn,
            }));
      if (Array.isArray(directBrandLoadResult?.products) && directBrandLoadResult.products.length > 0) {
        effectiveCandidateSource = `${effectiveCandidateSource}+brand_direct`;
        effectiveRawCandidates = effectiveRawCandidates.concat(directBrandLoadResult.products);
        normalizedCandidates = [];
        seenKeys.clear();
        seenSemanticKeys.clear();
        semanticDeduped = 0;
        for (let idx = 0; idx < effectiveRawCandidates.length; idx += 1) {
          const normalized = normalizeCandidateProduct(effectiveRawCandidates[idx], idx);
          if (!normalized) continue;
          const dedupKey = buildNormalizedCandidateKey(normalized, { brandScoped });
          if (!dedupKey || seenKeys.has(dedupKey)) continue;
          const semanticKey = buildNormalizedCandidateSemanticKey(normalized);
          if (semanticKey && seenSemanticKeys.has(semanticKey)) {
            semanticDeduped += 1;
            continue;
          }
          seenKeys.add(dedupKey);
          if (semanticKey) seenSemanticKeys.add(semanticKey);
          normalizedCandidates.push(normalized);
        }
        scopedCandidates =
          brandScopeAliases.length > 0
            ? normalizedCandidates.filter((candidate) => matchesBrandScopeCandidate(candidate, brandScopeAliases))
            : normalizedCandidates;
      }
      if (Array.isArray(directBrandLoadResult?.recallSummary) && directBrandLoadResult.recallSummary.length > 0) {
        recallSummary = recallSummary.concat(directBrandLoadResult.recallSummary);
      }
    }
    if (brandScopeAliases.length > 0 && skipBrandDirectPool) {
      scheduledBrandDirectLoad?.cancel();
      recallSummary = recallSummary.concat([
        {
          provider: null,
          label: 'brand_direct_pool',
          query: brandScopeAliases.join(' | '),
          offset: 0,
          limit: brandDirectLimit,
          status: null,
          returned: 0,
          latency_ms: 0,
          cache_hit: false,
          skipped: true,
          skip_reason: 'sufficient_brand_primary_candidates',
        },
      ]);
    }

    if (brandScopeAliases.length > 0 && scopedCandidates.length === 0) {
      // A brand pool that completed cleanly with nothing is an answer, not an outage, even when the other
      // providers were skipped because of it.
      brandEmptyReason = catalogUnavailableError && !brandDirectPoolEmpty
        ? 'brand_catalog_providers_unavailable'
        : 'no_matching_brand_candidates';
      recallSummary = recallSummary.concat([
        {
          provider: null,
          label: 'brand_catalog',
          query: brandScopeAliases.join(' | '),
          offset: 0,
          limit: request.limit,
          status: null,
          returned: 0,
          latency_ms: 0,
          cache_hit: false,
          skipped: true,
          skip_reason: 'brand_recommendation_fallback_disabled',
        },
      ]);
    }
    phaseTimer.mark('recall');
    // The scoped SG sequence cache must judge this build's recall health on EVERY request:
    // metadata.recall_summary is emitted by buildRankDebug alone (debug requests). Reported HERE, once
    // every recall step is in (relationship graph, brand-direct pool, brand catalog are concatenated
    // after the first load -- review of #2411), and only to a caller that passes an observer, so every
    // other response is byte-identical.
    if (typeof options.observeRecall === 'function') {
      try {
        options.observeRecall({ recallSummary, providerBreakdown });
      } catch (_) {
        // observation only: it can never fail the build
      }
    }
    const oldPriceMode = getDiscoveryOldPriceWithholdMode();
    const oldPriceEval = oldPriceMode === 'off'
      ? null
      : evaluateDiscoveryOldPrices(scopedCandidates, {
          mode: oldPriceMode,
          nowMs: Number.isFinite(options.nowMs) ? options.nowMs : Date.now(),
          lane: 'browse_feed',
          surface: request.surface,
          market: request.buyer_market || null,
          candidateSource: effectiveCandidateSource,
        });
    if (oldPriceEval && oldPriceEval.mode === 'on') {
      scopedCandidates = oldPriceEval.rows;
    }
    const identityGraphDedupe = await applyIdentityGraphDiscoveryDedupe(scopedCandidates, {
      request,
      identityGraphRowsResolverFn: options.identityGraphRowsResolverFn,
    });
    scopedCandidates = identityGraphDedupe.candidates;
    identityGraphDedupeStats = identityGraphDedupe.stats;
    // One card per shade line (shadeLineCardCollapse.js; SHADE_LINE_CARD_COLLAPSE_ENABLED, default
    // off: then this returns the same array and reads nothing). After the same-item dedupe, so
    // members are distinct sellable items; in the buyer's currency only.
    const shadeLineCollapse = await collapseDiscoveryCandidatesByShadeLine(scopedCandidates, {
      servingCurrency: resolveServingCurrency(request.buyer_market || undefined),
      lineMembersResolverFn: options.shadeLineMembersResolverFn || listLiveShadeLineMembers,
    });
    scopedCandidates = shadeLineCollapse.candidates;
    shadeLineCollapseStats = shadeLineCollapse.stats;
    phaseTimer.mark('identity_dedupe');
    observeDiscoveryCandidateCount({
      surface: request.surface,
      stage: 'normalized',
      count: scopedCandidates.length,
    });

    const viewedKeys = new Set(
      (request.context.recent_views || [])
        .map((view) => buildProductKey(view.merchant_id, view.product_id))
        .filter(Boolean),
    );
    if (primaryPathUsed === 'canonical_sig_personalized' || canonicalHistoryFallbackReason) {
      // A canonical sig names one product whichever merchant recorded it. The
      // storefront records the PDP listing merchant while the canonical card
      // carries its own merchant convention, so suppress the viewed sig by id.
      const viewedSignatures = new Set((request.context.recent_views || [])
        .map((view) => String(view?.product_id || '').trim())
        .filter((id) => /^sig_[a-f0-9]{32}$/.test(id)));
      for (const candidate of scopedCandidates) {
        if (candidate?.key && viewedSignatures.has(String(candidate.productId || '').trim())) viewedKeys.add(candidate.key);
      }
    }

    const scoredCandidates = scopedCandidates.map((candidate) => ({
      candidate,
      scores: scoreCandidate(candidate, profile, request.surface, {
        brandScoped: brandScopeAliases.length > 0,
        queryText: request.query.text,
        categories: request.scope.categories,
      }),
    }));
    observeDiscoveryCandidateCount({
      surface: request.surface,
      stage: 'scored',
      count: scoredCandidates.length,
    });

    let selectedEntries;
    let total;
    let eligiblePoolCount = 0;
    let corpusTotalCount = 0;
    let runtimeCorpusCount = 0;
    let countSource = null;
    let shadowServingSummary = null;
    let cursorInfo = buildDiscoveryCursorInfo({
      request,
      servingMode: 'exhaustive',
      nextOffset: 0,
      nextAbsoluteOffset: 0,
      hasNextPage: false,
    });
    let servingMode = 'exhaustive';
    let ranked = [];
    let orderedPool = [];
    let categoryFacets = [];
    let decisions = new Map();
    let filterCounts = {};

    if (request.surface === 'home_hot_deals') {
      const homeSelection = selectHomeProducts(
        scoredCandidates,
        viewedKeys,
        request.limit,
        { collectDebug: true, profile },
      );
      selectedEntries = homeSelection.selected;
      total = homeSelection.eligiblePool.length;
      eligiblePoolCount = homeSelection.eligiblePool.length;
      ranked = homeSelection.ranked;
      orderedPool = homeSelection.eligiblePool;
      decisions = homeSelection.decisions;
      filterCounts = buildFilterCounts(decisions);
    } else {
      const browseSelection = selectBrowseProducts(
        scoredCandidates,
        viewedKeys,
        request.page,
        request.limit,
        {
          collectDebug: true,
          // The fallback keeps the same rule as the personalized reader: a viewed
          // item suppressed on page 1 only would shift offsets and repeat a card.
          suppressRecentViewsOnAllPages: candidateLoadResult?.primaryPathUsed === 'canonical_sig_personalized' ||
            Boolean(canonicalHistoryFallbackReason),
          profile,
          sort: request.sort,
          brandScoped: brandScopeAliases.length > 0,
          explicitQueryScoped: isExplicitQueryScopedBrowseRequest(request),
          queryText: request.query.text,
          categories: request.scope.categories,
        },
      );
      const browseServingWindow = selectBrowseServingWindow(browseSelection, request, {
        profile,
        sort: request.sort,
        brandScoped: brandScopeAliases.length > 0,
        queryText: request.query.text,
        categories: request.scope.categories,
      });
      selectedEntries = browseServingWindow.selectedEntries;
      runtimeCorpusCount = browseServingWindow.runtimeCorpusCount;
      eligiblePoolCount = browseServingWindow.eligiblePoolCount;
      cursorInfo = browseServingWindow.cursorInfo;
      servingMode = browseServingWindow.servingMode;
      categoryFacets =
        brandScopeAliases.length > 0
          ? buildDiscoveryCategoryFacets(browseSelection.preCategoryPool)
          : [];
      ranked = browseSelection.ranked;
      orderedPool = browseSelection.orderedPool;
      decisions = browseSelection.decisions;
      filterCounts = buildFilterCounts(decisions);
      // The stable browse count is STARTED back in the recall window and awaited here, and its
      // own comment says it "scans broad JSON text and can dominate live latency" on exactly this
      // surface. Charging that wait to `select` would send whoever chases the number to the
      // ranker instead of to the count query, so it gets its own phase. `select` is marked on
      // both sides of the await and accumulates.
      phaseTimer.mark('select');
      const canonicalHistorySelected = candidateLoadResult?.primaryPathUsed === 'canonical_sig_personalized';
      const canonicalBrandQuerySelected = candidateLoadResult?.primaryPathUsed === 'canonical_sig_explicit_brand';
      const stableBrowseCatalogCount = (canonicalHistorySelected || canonicalBrandQuerySelected) ? null : await (
        useStableBrowseCatalogCount && deferStableBrowseCatalogCount
          ? countStableBrowseCatalogTotal(request)
          : stableBrowseCatalogCountPromise
      );
      phaseTimer.mark('stable_count_wait');
      const oldPriceWithheldCount = oldPriceEval?.mode === 'on' ? Number(oldPriceEval.counts?.lose_price || 0) : 0;
      total = oldPriceWithheldCount > 0
        ? runtimeCorpusCount
        : (stableBrowseCatalogCount?.total ?? runtimeCorpusCount);
      corpusTotalCount = total;
      countSource = canonicalHistorySelected ? 'runtime_canonical_history_pool' :
        canonicalBrandQuerySelected ? 'runtime_canonical_brand_query_pool' :
        stableBrowseCatalogCount?.source ||
        (!useStableBrowseCatalogCount && isExplicitQueryScopedBrowseRequest(request)
          ? 'runtime_corpus_query_scoped'
          : 'runtime_corpus_fallback');
      shadowServingSummary = await maybeReadCatalogServingShadow(request, selectedEntries);
    }

    candidateCounts = buildCandidateCounts({
      raw: effectiveRawCandidates.length,
      normalized: normalizedCandidates.length,
      scored: scoredCandidates.length,
      eligiblePool: eligiblePoolCount,
      returned: selectedEntries.length,
      sameDomain: countSameDomainCandidates(scopedCandidates, profile),
      semanticDeduped,
      identityGraphDeduped: identityGraphDedupeStats?.duplicate_candidates_dropped,
    });
    if (relationshipGraphDiscoveryStats?.enabled || relationshipGraphDiscoveryStats?.attempted) {
      const selectedRelationshipGraphCount = selectedEntries.filter(
        (entry) => String(entry?.candidate?.provider || '').trim() === 'relationship_graph',
      ).length;
      relationshipGraphDiscoveryStats = buildRelationshipGraphDiscoveryStats({
        ...relationshipGraphDiscoveryStats,
        selected_count: selectedRelationshipGraphCount,
      });
      recordRelationshipGraphPostFilter({
        surface: 'discovery_feed',
        status: selectedRelationshipGraphCount > 0 ? 'selected' : 'not_selected',
        rawServedCount: relationshipGraphDiscoveryStats.candidate_count,
        servedCount: selectedRelationshipGraphCount,
        filteredCount: Math.max(
          0,
          Number(relationshipGraphDiscoveryStats.candidate_count || 0) - selectedRelationshipGraphCount,
        ),
      });
    }

    observeDiscoveryCandidateCount({
      surface: request.surface,
      stage: 'eligible_pool',
      count: eligiblePoolCount,
    });
    observeDiscoveryCandidateCount({
      surface: request.surface,
      stage: 'returned',
      count: selectedEntries.length,
    });

	    phaseTimer.mark('select');
	    const selectionLatencyMs = Date.now() - startedAt;
	    const hasMore =
	      request.surface === 'browse_products'
	        ? cursorInfo.has_next_page
	        : eligiblePoolCount > request.page * request.limit;
	    const selectedSourceBreakdown = selectedEntries.reduce(
	      (acc, entry) => {
	        const provider = String(entry?.candidate?.provider || '').trim() || 'unknown';
	        acc[provider] = Number(acc[provider] || 0) + 1;
	        return acc;
	      },
	      {},
	    );
	    const externalSeedRecallTelemetry = summarizeExternalSeedRecallTelemetry(recallSummary);
	    const compoundIntent = isExplicitQueryScopedBrowseRequest(request)
	      ? resolveExplicitBeautyCompoundIntent(request?.query?.text)
	      : null;
	    const underfilledReason = resolvePublicBrowseUnderfilledReason(request, selectedEntries.length);
	    const strictEmptyReason = resolvePublicBrowseStrictEmptyReason(request, selectedEntries.length);
	    const metadata = {
	      discovery_strategy: strategy,
      personalization_source: personalizationSource,
      ...(canonicalHistoryFallbackReason ? { history_fallback_reason: canonicalHistoryFallbackReason } : {}),
      ...(canonicalHistoryFallbackReason && candidateLoadResult?.coldRouteFallbackReason
        ? { cold_route_fallback_reason: candidateLoadResult.coldRouteFallbackReason } : {}),
      history_items_used: profile.historyItemsUsed,
      query_items_used: Number(profile.queryItemsUsed || 0),
      anchor_count: profile.anchors.length,
      scoring_version: SCORING_VERSION,
      serving_contract_version: DISCOVERY_SERVING_CONTRACT_VERSION,
      serving_engine: !shouldSkipDiscoveryServingIndex() && isCatalogServingIndexEnabled()
        ? 'opensearch_compatible_shadow'
        : 'runtime_discovery',
      surface: request.surface,
      locale: request.context.locale,
      candidate_source: effectiveCandidateSource,
      primary_path_used: primaryPathUsed,
      fallback_triggered: fallbackTriggered,
      ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
      provider_breakdown: providerBreakdown,
      candidate_counts: candidateCounts,
      eligible_pool_count: eligiblePoolCount,
      corpus_total_count: corpusTotalCount || total,
      ...(request.surface === 'browse_products' ? { runtime_corpus_count: runtimeCorpusCount } : {}),
      ...(countSource ? { count_source: countSource } : {}),
      ...(request.surface === 'browse_products'
        ? {
            serving_mode: servingMode,
            cursor_info: cursorInfo,
            ...(shadowServingSummary ? { shadow_serving_summary: shadowServingSummary } : {}),
          }
        : {}),
      selected_source_breakdown: selectedSourceBreakdown,
      sort_applied: request.sort,
      brand_scope_applied: request.scope.brand_names,
      category_scope_applied: request.scope.categories,
      ...(brandEmptyReason ? { brand_empty_reason: brandEmptyReason } : {}),
      query_text: request.query.text,
      has_more: hasMore,
      facets: {
        categories: categoryFacets,
      },
      filter_counts: filterCounts,
      ...(compoundIntent || externalSeedRecallTelemetry.compound_intent
        ? { compound_intent: compoundIntent || externalSeedRecallTelemetry.compound_intent }
        : {}),
      ...(externalSeedRecallTelemetry.external_seed_tool_scopes.length > 0
        ? { external_seed_tool_scopes: externalSeedRecallTelemetry.external_seed_tool_scopes }
        : {}),
      ...(externalSeedRecallTelemetry.external_seed_stage_counts.length > 0
        ? { external_seed_stage_counts: externalSeedRecallTelemetry.external_seed_stage_counts }
        : {}),
      ...(externalSeedRecallTelemetry.external_seed_raw_count > 0
        ? { external_seed_raw_count: externalSeedRecallTelemetry.external_seed_raw_count }
        : {}),
      ...(externalSeedRecallTelemetry.external_seed_qualified_count > 0
        ? { external_seed_qualified_count: externalSeedRecallTelemetry.external_seed_qualified_count }
        : {}),
      ...(externalSeedRecallTelemetry.external_seed_filtered_compound_count > 0
        ? {
            external_seed_filtered_compound_count:
              externalSeedRecallTelemetry.external_seed_filtered_compound_count,
          }
        : {}),
      ...(externalSeedRecallTelemetry.external_seed_filtered_query_text_count > 0
        ? {
            external_seed_filtered_query_text_count:
              externalSeedRecallTelemetry.external_seed_filtered_query_text_count,
          }
        : {}),
      ...(underfilledReason ? { underfilled_reason: underfilledReason } : {}),
      ...(strictEmptyReason ? { strict_empty_reason: strictEmptyReason } : {}),
      route_health: {
        primary_path_used: primaryPathUsed,
        fallback_triggered: fallbackTriggered,
        fallback_reason: fallbackReason,
        primary_quality_gate_passed:
          selectedEntries.length > 0 && !underfilledReason && !strictEmptyReason,
        ...(compoundIntent ? { compound_intent: compoundIntent } : {}),
        ...(underfilledReason ? { underfilled_reason: underfilledReason } : {}),
        ...(strictEmptyReason ? { strict_empty_reason: strictEmptyReason } : {}),
        ...(brandEmptyReason ? { brand_empty_reason: brandEmptyReason } : {}),
      },
      search_decision: {
        primary_path_used: primaryPathUsed,
        fallback_triggered: fallbackTriggered,
        final_decision: strictEmptyReason
          ? 'strict_empty'
          : selectedEntries.length > 0
            ? 'products_returned'
            : 'empty',
        ...(strictEmptyReason ? { strict_empty_reason: strictEmptyReason } : {}),
      },
      selection_latency_ms: selectionLatencyMs,
      ...(profile.dominantDomain ? { dominant_domain: profile.dominantDomain } : {}),
      ...(identityGraphDedupeStats?.applied
        ? {
            identity_graph: identityGraphDedupeStats,
          }
        : {}),
      ...(shadeLineCollapseStats?.applied
        ? {
            shade_line_collapse: shadeLineCollapseStats,
          }
        : {}),
      ...(relationshipGraphDiscoveryStats?.enabled || relationshipGraphDiscoveryStats?.attempted
        ? {
            relationship_graph: relationshipGraphDiscoveryStats,
          }
        : {}),
    };

    if (request.debug.enabled) {
      metadata.rank_debug = buildRankDebug({
        ranked,
        orderedPool,
        decisions,
        profile,
        topCandidates: request.debug.top_candidates,
        recallSummary,
        providerBreakdown,
        filterCounts,
      });
    }

    phaseTimer.mark('assemble');
    const hydrationStartedAt = Date.now();
    const hydratedSelectedCandidates = await hydrateDiscoveryCandidatesProductIntel(
      selectedEntries.map((entry) => entry.candidate),
      request,
    );
    const hydrateLatencyMs = Math.max(0, Date.now() - hydrationStartedAt);
    phaseTimer.mark('hydrate');
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const phaseMs = phaseTimer.summary(latencyMs);
    metadata.hydrate_latency_ms = hydrateLatencyMs;
    metadata.request_latency_ms = latencyMs;

    const response = {
      status: 'success',
      success: true,
      products: hydratedSelectedCandidates.map((candidate) => formatDiscoveryResponseProduct(candidate, request)),
      total,
      page: request.page,
      page_size: selectedEntries.length,
      metadata,
      ...(request.surface === 'browse_products' ? { cursor_info: cursorInfo } : {}),
    };

    recordDiscoveryFeedRequest({
      surface: request.surface,
      status: 'success',
      strategy,
      personalizationSource,
      candidateSource: effectiveCandidateSource,
      reason: 'none',
    });
    observeDiscoveryFeedLatency({
      surface: request.surface,
      status: 'success',
      latencyMs,
    });
    setLastDiscoverySnapshot({
      surface: request.surface,
      status: 'success',
      strategy,
      personalization_source: personalizationSource,
      candidate_source: effectiveCandidateSource,
      candidate_counts: candidateCounts,
      provider_breakdown: providerBreakdown,
      history_items_used: profile.historyItemsUsed,
      anchor_count: profile.anchors.length,
      total,
      page: request.page,
      limit: request.limit,
      returned_count: selectedEntries.length,
      latency_ms: latencyMs,
      selection_latency_ms: selectionLatencyMs,
      hydrate_latency_ms: hydrateLatencyMs,
      phase_ms: phaseMs,
      dominant_domain: profile.dominantDomain || null,
    });
    logger.info(
      {
        surface: request.surface,
        page: request.page,
        limit: request.limit,
        strategy,
        personalization_source: personalizationSource,
        candidate_source: effectiveCandidateSource,
        candidate_counts: candidateCounts,
        provider_breakdown: providerBreakdown,
        ...(canonicalHistoryFallbackReason ? { history_fallback_reason: canonicalHistoryFallbackReason } : {}),
        latency_ms: latencyMs,
        phase_ms: phaseMs,
      },
      'discovery feed built',
    );

    return response;
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const status =
      err instanceof DiscoveryValidationError || Number(err?.statusCode) === 400
        ? 'validation_error'
        : err instanceof DiscoveryCatalogUnavailableError || Number(err?.statusCode) === 503
          ? 'catalog_unavailable'
          : 'error';
    const surface =
      request?.surface || String(payload?.surface || payload?.discovery?.surface || '').trim() || 'unknown';

    recordDiscoveryFeedRequest({
      surface,
      status,
      strategy,
      personalizationSource,
      candidateSource: effectiveCandidateSource,
      reason: err?.code || err?.name || 'unknown_error',
    });
    observeDiscoveryFeedLatency({
      surface,
      status,
      latencyMs,
    });
    setLastDiscoverySnapshot({
      surface,
      status,
      strategy,
      personalization_source: personalizationSource,
      candidate_source: effectiveCandidateSource,
      candidate_counts: candidateCounts,
      provider_breakdown: providerBreakdown,
      latency_ms: latencyMs,
      dominant_domain: profile?.dominantDomain || null,
      error_code: err?.code || err?.name || 'UNKNOWN_ERROR',
      error_message: err?.message || 'Unknown discovery error',
    });
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// THE BUYER-MARKET FALLBACK (Peng, 2026-10-09; "(c)").
//
// The curated feed (canonical_sig / curated_head) is the DEPLOYMENT's market: every row is USD.
// The hour agent-ui #415 keyed Singapore-located buyers to SG, the invoke door's serving-currency
// guard dropped all 24 rows of every page (correctly: an SGD buyer must not see USD prices) and
// agent.pivota.cc/products read "No products found" for every buyer outside the US. The same for
// all 11 non-US priceable markets, measured through the real door.
//
// THE RULE. When a request names a market whose currency is not the deployment's, and the page the
// feed built has NO row in that currency, the feed is rebuilt from THAT market's own products_search
// rows (`GET /agent/v1/products/search?serving_market=SG`), kept only when sellable and priced in
// the market's currency before they enter ranking -- never USD rows across markets, never an
// unpriced row, never one that is out of stock. The door's guard still runs on what leaves; this makes it a
// no-op rather than the thing that empties the page. A silent request, the deployment's own market,
// or a market the gateway cannot price (null currency: the guard serves nothing, by design) leave
// the feed byte-identical. A market joins agent-ui's SERVED_MARKETS only once this fallback is
// measured to fill its feed.
// ---------------------------------------------------------------------------------------------
const BUYER_MARKET_FALLBACK_REASON = 'buyer_market_currency_empty';
const BUYER_MARKET_FALLBACK_MAX_QUERIES = 4;
// ONE HOP IS ONE PAGE OF THE BACKEND'S SEARCH, AT MOST. The backend's SDK route, under its gateway
// search proxy (AGENT_BEAUTY_SEARCH_VIA_GATEWAY, on in prod), refuses `limit > 100` or an offset that
// is not a multiple of the limit with HTTP 422 `gateway_pagination_unsupported` -- before any search
// runs. The first cut sent the browse candidate limit (120) and every hop was 422, read as "0 rows"
// (live 2026-10-09, 12:22Z onwards). The main products_search lane never asks for more than a page
// (PRODUCTS_SEARCH_PAGE_SIZE) per step; the fallback asks for the same, at offset 0.
const BUYER_MARKET_HOP_LIMIT = PRODUCTS_SEARCH_PAGE_SIZE;
// ... and ALWAYS that page, whatever the page's own candidate limit (24-120 by page shape and buyer
// history): the pool is the market's, not the page's, so one pool per market x query text serves
// every page shape, and the warm at boot (below) fills the key every first page reads.
const BUYER_MARKET_POOL_CACHE_MAX_ENTRIES = 64;

/**
 * How long ONE PAGE waits for the round of hops. It is NOT the hops' timeout: the two broad
 * cold-start queries ('beauty skincare serum', 'barrier moisturizer') take 2.6-7.3 s at the REST door
 * (Cloud Run, 2026-10-09 14:16-14:21Z, every market) and they are the ones that hold the market's
 * pool (SG: 108 and 56 SGD rows). Clamping the hop to this budget timed both out on every page,
 * served SG the 4 rows the narrow queries found, and fed the breaker two 'timeout's per page.
 * Now the hops run under the lane's own timeout, the page takes what has answered when this
 * elapses, and the round finishes in the background into the pool cache.
 */
function getBuyerMarketFallbackBudgetMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_FALLBACK_BUDGET_MS, 1800, 300, 5000);
}
/**
 * A market's pool is re-read this often (positive) -- served STALE meanwhile and refreshed in the
 * background, so no page after the first pays a cold round. Minutes: a round costs the primary
 * ~15 s of query time, per instance.
 */
function getBuyerMarketPoolCacheTtlMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_POOL_CACHE_TTL_MS, 600000, 1000, 3600000);
}
/** ... and an EMPTY pool this often (negative): GB with no rows must not pay the round on every page. */
function getBuyerMarketPoolNegativeCacheTtlMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_POOL_NEGATIVE_TTL_MS, 600000, 1000, 3600000);
}
/**
 * A PARTIAL round (a hop failed, others answered with rows) is re-tried this soon: 13% of REST-door
 * calls exceed the 6.5 s hop timeout (controller, 2026-10-09), and a round that lost a broad hop
 * must not pin the narrow queries' rows on an instance for the full positive TTL.
 */
function getBuyerMarketPoolPartialCacheTtlMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_POOL_PARTIAL_TTL_MS, 120000, 1000, 3600000);
}
/**
 * The timeout of ONE HOP of a fallback round. No page waits on a round beyond its 1.8 s budget (the
 * round completes in the background, or at boot), so this is not the live lane's 6.5 s: the broad
 * category_browse queries take 2.5-7.3 s alone and longer when four instances warm at once (live
 * 2026-10-10, gateway-00250: 5 of 6 warmed instances held only the narrow hops' 4 rows). A hop
 * that needs 12 s is a slow hop, not a failed one; a down upstream still fails every hop and feeds
 * the market's breaker, only later.
 */
function getBuyerMarketHopTimeoutMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_HOP_TIMEOUT_MS, 15000, 1000, 60000);
}
/** Past this age an entry is not served even stale: a breaker-open hour must not serve hours-old prices and stock. */
function getBuyerMarketPoolMaxStaleMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_POOL_MAX_STALE_MS, 3600000, 1000, 86400000);
}

// market x query text x limit -> { products, recallSummary, storedAt, ttlMs }. Bounded; oldest evicted.
// Paging within a market reads this: page 2 of SG is the same pool, not four more hops.
const buyerMarketPoolCache = new Map();
function buyerMarketPoolCacheKey({ market, queryText, servingCurrency = null, brandNames = null, categories = null, directRead = false }) {
  const brands = Array.isArray(brandNames)
    ? uniqStrings(brandNames, 8).map((v) => normalizeCacheText(v)).filter(Boolean)
    : [];
  const cats = Array.isArray(categories)
    ? uniqStrings(categories, 8).map((v) => normalizeCacheText(v)).filter(Boolean)
    : [];
  return JSON.stringify({
    market,
    q: String(queryText || '').trim().toLowerCase(),
    ...(servingCurrency ? { currency: String(servingCurrency).trim().toUpperCase() } : {}),
    ...(brands.length > 0 ? { brands } : {}),
    ...(cats.length > 0 ? { categories: cats } : {}),
    ...(directRead ? { direct_read: true } : {}),
  });
}
// An entry past its TTL is still returned, marked stale: the page is served from it while a fresh
// round runs in the background (one per key at a time; `buyerMarketRoundsInFlight`).
function readBuyerMarketPoolCache(key, now = Date.now()) {
  const entry = buyerMarketPoolCache.get(key);
  if (!entry) return null;
  const ageMs = now - entry.storedAt;
  if (ageMs > getBuyerMarketPoolMaxStaleMs()) { buyerMarketPoolCache.delete(key); return null; }
  return { ...entry, stale: ageMs > entry.ttlMs };
}
// key -> the Promise of the round that is filling or refreshing that pool.
const buyerMarketRoundsInFlight = new Map();
// market -> the fallback's own breaker (see createProductsSearchBreakerState: never the main lane's).
const buyerMarketBreakers = new Map();
function buyerMarketBreakerFor(market) {
  const key = String(market || '').trim().toUpperCase();
  if (!buyerMarketBreakers.has(key)) buyerMarketBreakers.set(key, createProductsSearchBreakerState(`buyer_market:${key}`));
  return buyerMarketBreakers.get(key);
}
/** Test seam. */
function isBuyerMarketBreakerOpen(market) {
  return isProductsSearchBreakerOpen(buyerMarketBreakerFor(market));
}

// ---------------------------------------------------------------------------------------------
// WARM AT BOOT (Peng 2026-10-10, "(c)"). The pool cache is per instance, so a cold instance's first
// non-US page holds only the narrow hops' rows for a few seconds (SG live after #2397: 4 cards, then
// 20 from a 97-row pool). For the markets in DISCOVERY_BUYER_MARKET_WARM_MARKETS (ISO-2, empty by
// default; set SG when SG is a served candidate) one round runs at instance start, ONE MARKET AT A
// TIME (a round costs the primary ~15 s of query time; the next market's starts when this one's
// round has completed), with the storefront's cold-start browse shape -- the same key its first
// page reads. A market the gateway cannot price, or the deployment's own, has nothing to warm.
// Never throws, never blocks boot (server.js schedules it after listen).
// ---------------------------------------------------------------------------------------------
const DISCOVERY_BOOT_WARMUP_MODE_FLAG = 'DISCOVERY_FEED_BOOT_WARMUP_MODE';
const DISCOVERY_BOOT_WARMUP_MODES = new Set(['eager', 'lazy', 'off']);

function getDiscoveryBootWarmupMode(env = process.env) {
  const raw = String(env?.[DISCOVERY_BOOT_WARMUP_MODE_FLAG] ?? '').trim().toLowerCase();
  return DISCOVERY_BOOT_WARMUP_MODES.has(raw) ? raw : 'eager';
}

function getBuyerMarketWarmMarkets(env = process.env) {
  const mode = getDiscoveryBootWarmupMode(env);
  if (mode === 'lazy' || mode === 'off') return [];
  const seen = new Set();
  for (const raw of String(env.DISCOVERY_BUYER_MARKET_WARM_MARKETS || '').split(/[|,\s]+/)) {
    const code = String(raw || '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) seen.add(code);
  }
  return [...seen];
}
function getBuyerMarketWarmDelayMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_WARM_DELAY_MS, 3000, 0, 600000);
}
/** Instances start together after a deploy; a random share of this keeps their broad hops off the primary at the same instant. */
function getBuyerMarketWarmJitterMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_WARM_JITTER_MS, 10000, 0, 600000);
}
function resolveBuyerMarketWarmStartDelayMs({ random = Math.random } = {}) {
  const r = Number(random());
  const share = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0;
  return getBuyerMarketWarmDelayMs() + Math.floor(share * getBuyerMarketWarmJitterMs());
}
/** A PARTIAL warm (a hop timed out) is tried again, this many rounds in all ... */
function getBuyerMarketWarmAttempts() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_WARM_ATTEMPTS, 4, 1, 20);
}
/** ... this long after the partial one, doubling each time. */
function getBuyerMarketWarmRetryMs() {
  return clampInt(process.env.DISCOVERY_BUYER_MARKET_WARM_RETRY_MS, 20000, 100, 600000);
}
const BUYER_MARKET_WARM_PAYLOAD = Object.freeze({
  surface: 'browse_products', page: 1, page_size: 24, limit: 24,
  context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
});
async function warmBuyerMarketPools({ markets = getBuyerMarketWarmMarkets(), now = Date.now, fetchRows = fetchBuyerMarketSearchRows, log = logger, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), env = process.env } = {}) {
  const warmupMode = getDiscoveryBootWarmupMode(env);
  if (warmupMode === 'lazy' || warmupMode === 'off') {
    if (log && typeof log.info === 'function') {
      log.info({ mode: warmupMode, markets_count: Array.isArray(markets) ? markets.length : 0 }, 'discovery buyer-market pool warm skipped');
    }
    return (Array.isArray(markets) ? markets : []).map((market) => ({
      market,
      skipped: `boot_warmup_${warmupMode}`,
    }));
  }
  const deploymentCurrency = resolveServingCurrency('');
  const request = normalizeDiscoveryRequest(BUYER_MARKET_WARM_PAYLOAD);
  const outcomes = [];
  for (const market of markets) {
    const servingCurrency = resolveServingCurrency(market);
    if (!servingCurrency || servingCurrency === deploymentCurrency) {
      outcomes.push({ market, skipped: !servingCurrency ? 'unpriceable' : 'deployment_market' });
      continue;
    }
    const startedAt = now();
    try {
      // A warm is FULL only when every hop answered. A partial round (a broad hop timed out: live
      // 2026-10-10, 5 of 6 instances) is cached for the short partial TTL and tried again after a
      // backoff, up to the attempt cap, so the instance does not serve the narrow hops' 4 rows as
      // "the pool" for its first minutes.
      const attempts = getBuyerMarketWarmAttempts();
      let rows = null;
      let entry = null;
      let attempt = 0;
      let waitMs = getBuyerMarketWarmRetryMs();
      for (attempt = 1; attempt <= attempts; attempt += 1) {
        if (attempt > 1) { await sleep(waitMs); waitMs *= 2; }
        rows = await fetchRows({ request, market, servingCurrency, now, refresh: attempt > 1 });
        // The page-budget return can leave hops running: wait for the round, so the next round or
        // the next market's does not overlap it on the primary.
        await Promise.all([...buyerMarketRoundsInFlight.values()]);
        entry = readBuyerMarketPoolCache(buyerMarketPoolCacheKey({ market, queryText: '' }), now());
        if (rows?.skipped || (entry && entry.complete !== false)) break;
      }
      const outcome = {
        market,
        rows: entry ? entry.products.length : (Array.isArray(rows?.products) ? rows.products.length : 0),
        cached: Boolean(entry),
        complete: Boolean(entry && entry.complete !== false),
        attempts: Math.min(attempt, attempts),
        ...(rows?.skipped ? { skipped: rows.skipped } : {}),
        latency_ms: Math.max(0, now() - startedAt),
      };
      outcomes.push(outcome);
      log.info(outcome, 'discovery buyer-market pool warmed');
    } catch (err) {
      const outcome = { market, error: err?.message || String(err) };
      outcomes.push(outcome);
      log.warn(outcome, 'discovery buyer-market pool warm failed');
    }
  }
  return outcomes;
}
/** Test seam: every round still running (a page returned before its slow hops answered). */
function awaitBuyerMarketRoundsForTest() {
  return Promise.all([...buyerMarketRoundsInFlight.values()]).then(() => undefined);
}
function writeBuyerMarketPoolCache(key, value, now = Date.now()) {
  if (buyerMarketPoolCache.size >= BUYER_MARKET_POOL_CACHE_MAX_ENTRIES) {
    const oldest = buyerMarketPoolCache.keys().next().value;
    if (oldest !== undefined) buyerMarketPoolCache.delete(oldest);
  }
  buyerMarketPoolCache.set(key, { ...value, storedAt: now });
}
function resetBuyerMarketPoolCacheForTest() {
  buyerMarketPoolCache.clear();
  buyerMarketRoundsInFlight.clear();
  buyerMarketBreakers.clear();
}

/**
 * What the pool admits: a row the normaliser would keep (sellable: active, not out of stock) AND
 * priced in the market's currency. The hop asks `in_stock_only=false` like the main lane and the
 * normaliser drops out-of-stock rows later; counting them as `rows` stamped applied:true on a page
 * that then served nothing (GB, SG 'niacinamide serum', live 2026-10-09). An unpriced row is a card
 * with no price on a page whose every price is foreign (JP: 3 of 9 cards).
 */
function isBuyerMarketPoolRow(
  product,
  servingCurrency,
  { oldPriceMode = getDiscoveryOldPriceWithholdMode(), nowMs = Date.now() } = {},
) {
  if (!product || typeof product !== 'object') return false;
  if (!isCandidateSellable(product)) return false;
  // THE PRICE THE CARD SHOWS, not a price the row cites. The card reads `price` (the row's served
  // price); the currency resolver also reads the seed citation (`external_seed.price_amount`), which
  // is a source snapshot, not an offer. JP live after #2397: three Arencia rows with no `price`,
  // `price_absent_reason: 'no_offer_derived_price'`, and a JPY amount only in the citation passed
  // the currency rule and were served as JPY cards with no price.
  if (product.price_absent_reason) return false;
  const servedAmount = product.price == null ? null : parseCandidatePriceAmount(product.price);
  if (!Number.isFinite(servedAmount)) return false; // > 0 is the resolver's rule, checked next
  if (!isPricedInServingCurrency(product, servingCurrency)) return false;
  if (oldPriceMode === 'on') {
    const standing = discoveryPriceStanding(product, nowMs);
    if (standing === 'old' || standing === 'undated') return false;
  }
  return true;
}
function filterBuyerMarketPoolRows(
  products,
  servingCurrency,
  { oldPriceMode = getDiscoveryOldPriceWithholdMode(), nowMs = Date.now(), market = null, log = logger } = {},
) {
  const currencyMatched = (Array.isArray(products) ? products : []).filter((product) =>
    isBuyerMarketPoolRow(product, servingCurrency, { oldPriceMode: 'off', nowMs }),
  );
  if (oldPriceMode === 'off') return currencyMatched;
  return evaluateDiscoveryOldPrices(currencyMatched, {
    mode: oldPriceMode,
    nowMs,
    lane: 'buyer_market_pool',
    market,
    log,
  }).rows;
}

/** The page has at least one row the buyer's currency allows (the guard's own rule for this surface). */
function hasRowsInServingCurrency(products, servingCurrency) {
  return filterProductsToServingCurrency(products, servingCurrency).length > 0;
}

/**
 * That market's own rows: one products_search hop per cold-start query (or the page's own query
 * text), keyed on the market, merged, and KEPT ONLY WHEN PRICED IN THE MARKET'S CURRENCY.
 */
async function fetchBuyerMarketSearchRows({
  request,
  market,
  servingCurrency,
  fetchStepFn = fetchDiscoveryRecallStep,
  directReadFn = readDiscoveryFeedDirectCandidates,
  now = Date.now,
  refresh = false,
} = {}) {
  const queryText = String(request?.query?.text || '').trim();
  const safeLimit = BUYER_MARKET_HOP_LIMIT;
  const directReadOn = isDiscoveryFeedDirectReadEnabled();
  const cacheKey = buyerMarketPoolCacheKey({
    market,
    queryText,
    servingCurrency: directReadOn ? servingCurrency : null,
    brandNames: request?.scope?.brand_names,
    categories: request?.scope?.categories,
    directRead: directReadOn,
  });
  // `refresh`: the warm's retry of a PARTIAL pool. A fresh entry is not an answer then; a round runs
  // (or the one in flight is joined) and the page-shaped return below reports it.
  const cached = readBuyerMarketPoolCache(cacheKey, now());
  const cacheAnswer = (entry) => {
    const mode = getDiscoveryOldPriceWithholdMode();
    const products = mode === 'off'
      ? entry.products
      : evaluateDiscoveryOldPrices(entry.products, {
          mode,
          nowMs: now(),
          lane: 'buyer_market_pool_cache',
          market,
          log: logger,
        }).rows;
    return {
      products,
      recallSummary: [
        { provider: 'products_search', label: 'buyer_market_pool_cache', market, status: 200, returned: products.length, latency_ms: 0, cache_hit: true, cache_age_ms: Math.max(0, now() - entry.storedAt), ...(entry.stale ? { stale: true } : {}) },
      ],
      skipped: null,
      cached: true,
      complete: entry.complete !== false,
      ...(entry.stale ? { stale: true } : {}),
    };
  };
  if (cached && !cached.stale && !refresh) return cacheAnswer(cached);
  if (directReadOn) {
    const queries = (queryText ? [queryText] : getDiscoveryColdStartQueries()).slice(0, BUYER_MARKET_FALLBACK_MAX_QUERIES);
    const directResult = await directReadFn({
      request,
      queries,
      market,
      servingCurrency,
      limit: safeLimit,
    });
    const rawProducts = Array.isArray(directResult?.products) ? directResult.products : [];
    const directSummaries = Array.isArray(directResult?.recallSummary) ? directResult.recallSummary : [];
    const poolRows = filterBuyerMarketPoolRows(rawProducts, servingCurrency, {
      oldPriceMode: getDiscoveryOldPriceWithholdMode(),
      nowMs: now(),
      market,
      log: logger,
    });
    const merged = new Map();
    for (const product of poolRows) {
      const key = buildDiscoveryProviderMergeKey(product) || `${merged.size}:${Math.random()}`;
      if (!merged.has(key)) merged.set(key, product);
    }
    const products = [...merged.values()];
    const recallSummary = directSummaries.map((summary) => ({ provider: 'products_search', ...summary, market }));
    const complete = directResult?.complete === true;
    const degraded = directResult?.degraded === true;
    if (complete) {
      writeBuyerMarketPoolCache(
        cacheKey,
        {
          products,
          recallSummary,
          complete: true,
          ttlMs: products.length > 0 ? getBuyerMarketPoolCacheTtlMs() : getBuyerMarketPoolNegativeCacheTtlMs(),
        },
        now(),
      );
    } else if (!degraded && products.length > 0) {
      writeBuyerMarketPoolCache(
        cacheKey,
        {
          products,
          recallSummary,
          complete: false,
          ttlMs: getBuyerMarketPoolPartialCacheTtlMs(),
        },
        now(),
      );
    }
    return { products, recallSummary, complete, skipped: null, cached: false };
  }
  const baseUrlConfig = resolveDiscoveryProductsSearchBaseUrlConfig();
  const apiKeyConfig = resolveDiscoveryProductsSearchApiKeyConfig();
  const baseUrl = baseUrlConfig.value;
  const apiKey = apiKeyConfig.value;
  if (!baseUrl || !apiKey) {
    if (cached) return cacheAnswer(cached);
    return { products: [], recallSummary: [], skipped: !baseUrl ? 'products_search_base_url_unset' : 'products_search_api_key_unset' };
  }
  const requestHeaders = { 'X-Agent-API-Key': apiKey, 'X-API-Key': apiKey, Authorization: `Bearer ${apiKey}` };
  const queries = (queryText ? [queryText] : getDiscoveryColdStartQueries()).slice(0, BUYER_MARKET_FALLBACK_MAX_QUERIES);
  const steps = queries.map((text, index) => ({ label: `buyer_market_pool_${index + 1}`, query: text, limit: safeLimit, offset: 0, market }));
  // THIS MARKET'S OWN BREAKER (the same rule as the main lane's, never its state): open means the
  // upstream is down for these hops, so none is paid (the probe decides when it is back); every
  // completed round below feeds it. Four 6.5 s timeouts here must never switch off the US lane.
  const breaker = buyerMarketBreakerFor(market);
  if (isProductsSearchBreakerOpen(breaker)) {
    if (steps[0]) maybeStartProductsSearchProbe({ baseUrl, request, step: steps[0], requestHeaders, breaker });
    if (cached) return cacheAnswer(cached);
    return { products: [], recallSummary: [], skipped: 'products_search_circuit_open' };
  }

  // THE ROUND: the hops in parallel, each under the lane's own products_search timeout (6.5 s by
  // default) -- not the page budget. It runs to completion whether or not the page waited for it,
  // feeds the breaker with what the hops really did, and writes the pool cache. One round per key.
  let round = buyerMarketRoundsInFlight.get(cacheKey);
  let settled = round ? round.settled : null;
  if (!round) {
    settled = new Array(steps.length).fill(null);
    const timeoutMs = getBuyerMarketHopTimeoutMs();
    const hops = steps.map((step, index) =>
      Promise.resolve()
        .then(() => fetchStepFn({ baseUrl, request, step, requestHeaders, provider: 'products_search', timeoutMs }))
        .catch((err) => ({ success: false, products: [], summary: { provider: 'products_search', label: step.label, query: step.query, returned: 0, failure_reason: `request_error:${err?.code || 'unknown'}`, error: err?.message || String(err) } }))
        .then((result) => { settled[index] = result; return result; }),
    );
    round = Promise.all(hops).then((results) => {
      for (const result of results) recordProductsSearchResult(result, { breaker });
      const pool = mergeBuyerMarketPool(results, { market, servingCurrency, nowMs: now() });
      // What a round may claim. Every hop answered: the pool is the market's (positive TTL), or the
      // market is empty (negative TTL). A hop failed: rows from the others are served but re-tried
      // soon (partial TTL), and NO rows is not "the market is empty" -- not cached. All failed: not
      // an answer, not cached.
      const succeeded = results.filter((result) => result && result.success === true).length;
      pool.complete = succeeded === results.length;
      if (pool.complete) {
        writeBuyerMarketPoolCache(cacheKey, { ...pool, ttlMs: pool.products.length > 0 ? getBuyerMarketPoolCacheTtlMs() : getBuyerMarketPoolNegativeCacheTtlMs() }, now());
      } else if (succeeded > 0 && pool.products.length > 0) {
        writeBuyerMarketPoolCache(cacheKey, { ...pool, ttlMs: getBuyerMarketPoolPartialCacheTtlMs() }, now());
      }
      return pool;
    }).catch((err) => {
      // The round is unobserved when the page did not wait for it (budget, stale refresh); a throw
      // here would be an unhandled rejection, and the process has no handler for those.
      logger.warn({ err: err?.message || String(err), market }, 'discovery buyer-market pool round failed');
      return { products: [], recallSummary: [], complete: false };
    }).finally(() => {
      if (buyerMarketRoundsInFlight.get(cacheKey) === round) buyerMarketRoundsInFlight.delete(cacheKey);
    });
    round.settled = settled;
    buyerMarketRoundsInFlight.set(cacheKey, round);
  }
  // A stale pool is served NOW; the round above refreshes it for the next page. (A `refresh` caller
  // wants the round's own answer and waits below.)
  if (cached && !refresh) return cacheAnswer(cached);

  // THE PAGE waits the budget, then takes what has answered. A hop still running is stamped pending
  // (status null, no rows); it lands in the cache when it answers, for the next page.
  let budgetTimer = null;
  const budget = new Promise((resolve) => { budgetTimer = setTimeout(() => resolve('budget'), getBuyerMarketFallbackBudgetMs()); });
  const outcome = await Promise.race([round.then(() => 'done', () => 'done'), budget]);
  if (budgetTimer) clearTimeout(budgetTimer);
  if (outcome === 'done') {
    const pool = await round;
    return { ...pool, skipped: null, cached: false };
  }
  const budgetMs = getBuyerMarketFallbackBudgetMs();
  const partial = mergeBuyerMarketPool(settled.map((result, index) => result || {
    success: false,
    products: [],
    summary: { provider: 'products_search', label: steps[index].label, query: steps[index].query, offset: 0, limit: safeLimit, status: null, returned: 0, latency_ms: budgetMs, cache_hit: false, failure_reason: 'pending', pending: true },
  }), { market, servingCurrency, nowMs: now() });
  return { ...partial, complete: false, skipped: null, cached: false, hops_pending: settled.filter((result) => !result).length };
}

/** The round's rows, merged across hops, KEPT ONLY WHEN SELLABLE AND PRICED IN THE MARKET'S CURRENCY. */
function mergeBuyerMarketPool(
  results,
  {
    market,
    servingCurrency,
    oldPriceMode = getDiscoveryOldPriceWithholdMode(),
    nowMs = Date.now(),
    log = logger,
  } = {},
) {
  const merged = new Map();
  const recallSummary = [];
  for (const result of results) {
    recallSummary.push({ ...result.summary, market });
    for (const product of filterBuyerMarketPoolRows(result.products, servingCurrency, { oldPriceMode: 'off', nowMs })) {
      const key = buildDiscoveryProviderMergeKey(product) || `${merged.size}:${Math.random()}`;
      if (!merged.has(key)) merged.set(key, product);
    }
  }
  const poolRows = [...merged.values()];
  if (oldPriceMode === 'off') return { products: poolRows, recallSummary };
  const evaluated = evaluateDiscoveryOldPrices(poolRows, {
    mode: oldPriceMode,
    nowMs,
    lane: 'buyer_market_pool',
    market,
    log,
  });
  return { products: evaluated.rows, recallSummary };
}

/**
 * The feed as built, or -- for a keyed market with no row in its currency -- the feed rebuilt from
 * that market's own rows. `buildOnce` and `fetchRows` are injectable so the rule can be tested
 * without a database or a transport.
 */
async function applyBuyerMarketFallback({
  response,
  payload,
  options = {},
  buildOnce = buildDiscoveryFeedOnce,
  buildCurated = buildDiscoveryFeedOnce,
  fetchRows = fetchBuyerMarketSearchRows,
} = {}) {
  const source = payload && typeof payload.discovery === 'object' ? { ...payload.discovery, ...payload } : payload;
  const market = resolveDiscoveryBuyerMarket(source);
  if (!market) return response;
  const servingCurrency = resolveServingCurrency(market);
  const deploymentCurrency = resolveServingCurrency('');
  // The deployment's own market (the curated feed IS that market's), or one nothing is priced for
  // (null: the door serves nothing, by design): unchanged.
  if (!servingCurrency || servingCurrency === deploymentCurrency) return response;
  // BUYER_MARKET_OFFER_SCOPE: the curated readers return this buyer's own-currency rows, often only
  // a few. The page is then built from ONE sequence -- see applyScopedBuyerMarketSequence. Without
  // the scope: today's rule, unchanged.
  let scopedSequenceError = null;
  if (resolveBuyerMarketOfferScope(market)) {
    try {
      return await applyScopedBuyerMarketSequence({ payload, options, market, servingCurrency, buildOnce, buildCurated, fetchRows });
    } catch (err) {
      // A failed window build must not fail the request: serve today's unscoped behaviour instead,
      // building the page now if the caller skipped it for the scoped path.
      scopedSequenceError = classifyDiscoveryQueryError(err) || 'scoped_sequence_failed';
      logger.warn({ err: err?.message || String(err), market, reason: scopedSequenceError }, 'buyer-market scoped sequence failed; serving the unscoped fallback');
      if (!response) response = await buildCurated(payload, options);
    }
  }
  const products = Array.isArray(response?.products) ? response.products : [];
  if (hasRowsInServingCurrency(products, servingCurrency)) {
    return scopedSequenceError
      ? { ...response, metadata: { ...(response?.metadata || {}), buyer_market_scoped_sequence_error: scopedSequenceError } }
      : response;
  }

  const request = normalizeDiscoveryRequest(payload);
  const rows = await fetchRows({ request, market, servingCurrency });
  const stamp = {
    ...buildBuyerMarketFallbackStamp({ market, servingCurrency, rows, curatedRowsDropped: products.length }),
    ...(scopedSequenceError ? { scoped_sequence_error: scopedSequenceError } : {}),
  };
  if (rows.products.length === 0) {
    // Nothing in that market either: the page stays as built (the door's guard empties it) and says why,
    // hop by hop (status, returned, latency, cache), so a live diagnosis needs no API key.
    return { ...response, metadata: { ...(response?.metadata || {}), buyer_market_fallback: { ...stamp, applied: false, recall_summary: rows.recallSummary || [] } } };
  }
  const rebuilt = await buildOnce(payload, {
    ...options,
    candidateProducts: annotateProviderProducts('products_search', rows.products),
  });
  const rebuiltMetadata = rebuilt?.metadata || {};
  const eligible = Number.isFinite(Number(rebuiltMetadata.eligible_pool_count))
    ? Number(rebuiltMetadata.eligible_pool_count)
    : (Array.isArray(rebuilt?.products) ? rebuilt.products.length : 0);
  return {
    ...rebuilt,
    // The page is now this market's pool, so the totals are that pool, not the USD corpus count.
    total: eligible,
    metadata: {
      ...rebuiltMetadata,
      corpus_total_count: eligible,
      ...(Object.prototype.hasOwnProperty.call(rebuiltMetadata, 'runtime_corpus_count') ? { runtime_corpus_count: eligible } : {}),
      candidate_source: 'buyer_market_products_search',
      fallback_triggered: true,
      fallback_reason: BUYER_MARKET_FALLBACK_REASON,
      route_health: { ...(rebuiltMetadata.route_health || {}), fallback_triggered: true, fallback_reason: BUYER_MARKET_FALLBACK_REASON },
      search_decision: { ...(rebuiltMetadata.search_decision || {}), fallback_triggered: true },
      // `served`: what the rebuilt page shows. `rows` is the pool; the ranker and a page's own
      // query filter can leave fewer, and a reader must not take applied:true for "cards shown".
      buyer_market_fallback: { ...stamp, applied: true, served: Array.isArray(rebuilt?.products) ? rebuilt.products.length : 0, recall_summary: rows.recallSummary },
    },
  };
}

function buildBuyerMarketFallbackStamp({ market, servingCurrency, rows, curatedRowsDropped }) {
  return {
    market,
    serving_currency: servingCurrency,
    reason: BUYER_MARKET_FALLBACK_REASON,
    curated_rows_dropped: curatedRowsDropped,
    rows: Number.isFinite(rows.count) ? rows.count : rows.products.length,
    ...(rows.skipped ? { skipped: rows.skipped } : {}),
    // Truthful cache fields on the stamp itself (a reader should not have to find the cache hop).
    cache_hit: rows.cached === true,
    ...(rows.cached === true && Number.isFinite(Number(rows.recallSummary?.[0]?.cache_age_ms)) ? { pool_age_ms: Number(rows.recallSummary[0].cache_age_ms) } : {}),
    ...(rows.stale ? { stale: true } : {}),
    ...(Number(rows.hops_pending) > 0 ? { hops_pending: Number(rows.hops_pending) } : {}),
  };
}

// The window each half of the scoped sequence is built over: page 1 at the largest page the
// request normaliser allows, no cursor (an empty string, so a cursor nested under `discovery`
// cannot leak through the merge). Page-independent, so every page slices the same sequence.
const SCOPED_SEQUENCE_WINDOW = 100;
function scopedSequenceWindowPayload(payload) {
  return { ...payload, page: 1, limit: SCOPED_SEQUENCE_WINDOW, cursor: '', next_cursor: '', nextCursor: '' };
}

// Every identity one product can carry across the two builders: the merchant:product key, the
// signature, the external product id and the content key. Two cards sharing any one of them are
// the same product, whichever id scheme each lane minted.
function scopedSequenceDedupKeys(product) {
  return [
    `mp:${buildDiscoveryDedupKey(product)}`,
    `sig:${String(product?.pivota_signature_id || '').trim()}`,
    `ext:${String(product?.external_product_id || '').trim()}`,
    `ck:${String(product?.content_key || '').trim()}`,
  ].filter((key) => !key.endsWith(':'));
}

/**
 * A scoped (BUYER_MARKET_OFFER_SCOPE) buyer's page, from ONE ordered sequence:
 *
 *   [every curated row priced in the buyer's currency, in curated order]
 *   ++ [the market's fallback pool, in its builder's order, minus any product already kept]
 *
 * and page N is that sequence's slice ((N-1)*limit, N*limit]. Both halves are built over a
 * page-independent window (scopedSequenceWindowPayload), so every pool row lands on exactly one
 * page and no kept row repeats on a later page. `total` and `has_more` are the SEQUENCE's: at most
 * SCOPED_SEQUENCE_WINDOW rows of each half can be shown, so that is what is counted (the pool's
 * own eligible size is reported apart, as pool_eligible_total). The page is labelled by what it
 * holds: the fallback is stamped as applied only when pool rows are on it.
 *
 * The sequence is assembled once per scope + request context (scopedSequenceCacheKey) and kept
 * for SCOPED_SEQUENCE_TTL_MS, with concurrent requests sharing one in-flight assembly, so page 2+
 * and parallel SG requests slice it without rebuilding.
 */
const SCOPED_SEQUENCE_CACHE_MAX = 200;
const scopedSequenceCache = new Map();
const scopedSequenceInflight = new Map();

function getScopedSequenceTtlMs() {
  return clampInt(process.env.DISCOVERY_SCOPED_SEQUENCE_TTL_MS, 60_000, 0, 600_000);
}

function resetScopedSequenceCacheForTest() {
  scopedSequenceCache.clear();
  scopedSequenceInflight.clear();
}

// The sequence cache key: the FULL normalized request -- every input any reader or ranker consults
// (source_product_ref, query, scope, context, sort, surface, response_detail, debug, buyer_market,
// ...) -- minus only what selects a page of the same sequence (page, limit, cursor) and the
// per-request identity (request_id), plus the scoped market. Built by EXCLUSION, so an input added
// to the request later changes the key without anyone remembering this function. Full values,
// never the truncated context key, hashed to bound the key's size.
const SCOPED_SEQUENCE_KEY_EXCLUDED = new Set(['page', 'limit', 'cursor', 'request_id']);
function scopedSequenceCacheKey(request, market) {
  const inputs = {};
  for (const [field, value] of Object.entries(request || {})) {
    if (!SCOPED_SEQUENCE_KEY_EXCLUDED.has(field)) inputs[field] = value;
  }
  const digest = crypto.createHash('sha256').update(JSON.stringify({ market, inputs })).digest('hex');
  return `scoped_sequence:${market}:${digest}`;
}

// A window built over a failed or partial read must not be cached: loadCatalogCandidates records a
// reader failure as a provider error and still returns, so the build "succeeds" with 0 kept rows,
// and caching that would hide the market's own-currency rows for the whole TTL. The brand-direct
// cache's `errored` rule, on the provider breakdown and recall steps the window reports.
// A provider that is ABSENT in this deployment (no database, no schema) reports a failure reason
// on every build; that is configuration, not a transient read failure, and must not make every
// SG sequence uncacheable.
const SCOPED_WINDOW_FAILED_RECALL = new Set(['provider_error', 'budget_truncated', 'unavailable']);
// A SKIPPED step is a failure only when it was skipped because something failed -- the same reasons
// the provider summary already promotes to failures (query_error, budget_truncated, circuit_open);
// every other skip ("sufficient_*", "empty_recall_terms", "*_primary_used") asked nothing and failed
// nothing (review of #2411).
const SCOPED_WINDOW_FAILED_SKIPS = new Set(['query_error', 'budget_truncated', 'circuit_open']);
function scopedStepFailed(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.degraded === true) return true; // a swallowed reader error: status 200, returned 0, degraded
  if (step.skipped) {
    return SCOPED_WINDOW_FAILED_SKIPS.has(step.skip_reason) || SCOPED_WINDOW_FAILED_SKIPS.has(step.failure_reason);
  }
  return false;
}
const SCOPED_WINDOW_STANDING_REASONS = new Set([
  'schema_missing', 'missing_database',
  // configuration, or nothing to ask: never a transient read failure (review of #2411)
  'missing_base_url', 'missing_api_key', 'empty_recall_terms',
]);
function scopedWindowErrored(metadata, observed = null) {
  const md = metadata && typeof metadata === 'object' ? metadata : {};
  const seen = observed && typeof observed === 'object' ? observed : {};
  const transient = (reason) => Boolean(reason) && !SCOPED_WINDOW_STANDING_REASONS.has(reason);
  const breakdown = [
    ...(Array.isArray(md.provider_breakdown) ? md.provider_breakdown : []),
    ...(Array.isArray(seen.providerBreakdown) ? seen.providerBreakdown : []),
  ];
  if (breakdown.some((entry) => entry && (scopedStepFailed(entry) || (!entry.skipped &&
    (transient(entry.failure_reason) || SCOPED_WINDOW_FAILED_RECALL.has(entry.zero_recall_reason)))))) {
    return true;
  }
  // The recall STEPS: a provider that returned some rows can still have had a failed or budget-truncated
  // step, which its breakdown entry does not show. On non-debug requests they arrive only through the
  // build's observeRecall (metadata.recall_summary exists on debug requests alone).
  const steps = [
    ...(Array.isArray(md.recall_summary) ? md.recall_summary : []),
    ...(Array.isArray(seen.recallSummary) ? seen.recallSummary : []),
  ];
  return steps.some((step) => step && (scopedStepFailed(step) || (!step.skipped &&
    (transient(step.failure_reason) || step.error || step.truncated_by_budget))));
}

// A cached card is handed out many times: copy it whole (nested offers, variants, images), so no
// caller's in-place change -- at any depth -- reaches the cache (review of #2408: a one-level spread
// let a mutated `offers` array leak to the next hit).
function cloneScopedCard(product) {
  return typeof structuredClone === 'function' ? structuredClone(product) : JSON.parse(JSON.stringify(product));
}

function scopedPoolPartial(rows) {
  return !rows || rows.products.length === 0 || Boolean(rows.skipped) || rows.complete === false ||
    rows.stale === true || Number(rows.hops_pending) > 0;
}

// What a cached entry holds: the ordered cards, the counts, the two windows' metadata (the page's
// metadata is built from it) and the pool fetch's summary -- not the window objects or raw pool rows.
async function assembleScopedBuyerMarketSequence({ payload, options, request, market, servingCurrency, buildOnce, buildCurated, fetchRows }) {
  const windowPayload = scopedSequenceWindowPayload(payload);
  const curatedRecall = {};
  const curatedWindow = await buildCurated(windowPayload, {
    ...options,
    observeRecall: (observed) => Object.assign(curatedRecall, observed),
  });
  const curatedRows = Array.isArray(curatedWindow?.products) ? curatedWindow.products : [];
  const kept = curatedRows.filter((product) => isPricedInServingCurrency(product, servingCurrency));
  const seen = new Set(kept.flatMap(scopedSequenceDedupKeys));

  const rows = await fetchRows({ request, market, servingCurrency });
  let poolWindow = null;
  const pool = [];
  let poolDuplicates = 0;
  const poolRecall = {};
  if (rows.products.length) {
    poolWindow = await buildOnce(windowPayload, {
      ...options,
      candidateProducts: annotateProviderProducts('products_search', rows.products),
      observeRecall: (observed) => Object.assign(poolRecall, observed),
    });
    for (const product of (Array.isArray(poolWindow?.products) ? poolWindow.products : [])) {
      const keys = scopedSequenceDedupKeys(product);
      if (keys.some((key) => seen.has(key))) {
        poolDuplicates += 1;
        continue;
      }
      keys.forEach((key) => seen.add(key));
      pool.push(product);
    }
  }
  const poolMetadata = poolWindow?.metadata || {};
  return {
    // Own copies: nothing the windows' builders keep, or a caller mutates, can reach the cache.
    sequence: [...kept, ...pool].map(cloneScopedCard),
    keptCount: kept.length,
    curatedRowsDropped: curatedRows.length - kept.length,
    poolDuplicates,
    poolEligibleTotal: Number.isFinite(Number(poolMetadata.eligible_pool_count))
      ? Math.max(pool.length, Number(poolMetadata.eligible_pool_count) - poolDuplicates)
      : pool.length,
    curatedMetadata: curatedWindow?.metadata || {},
    poolMetadata,
    hasPoolWindow: Boolean(poolWindow),
    rows: {
      count: rows.products.length,
      skipped: rows.skipped || null,
      cached: rows.cached === true,
      stale: rows.stale === true,
      complete: rows.complete,
      hops_pending: rows.hops_pending,
      recallSummary: rows.recallSummary || [],
    },
    cacheable: !scopedPoolPartial(rows) &&
      !scopedWindowErrored(curatedWindow?.metadata, curatedRecall) &&
      !scopedWindowErrored(poolMetadata, poolRecall) &&
      !scopedWindowErrored(null, { recallSummary: rows.recallSummary }),
  };
}

async function loadScopedBuyerMarketSequence(args) {
  const key = scopedSequenceCacheKey(args.request, args.market);
  const ttlMs = getScopedSequenceTtlMs();
  const cached = scopedSequenceCache.get(key);
  if (cached && Date.now() - cached.storedAt <= ttlMs) return { ...cached.value, cacheHit: true };
  if (cached) scopedSequenceCache.delete(key);
  if (scopedSequenceInflight.has(key)) return { ...(await scopedSequenceInflight.get(key)), cacheHit: true };
  const pending = assembleScopedBuyerMarketSequence(args);
  scopedSequenceInflight.set(key, pending);
  try {
    const value = await pending;
    // A failed read, or a cold / partial / empty pool, is served but not kept: the next request
    // rebuilds instead of inheriting it for the whole TTL.
    if (ttlMs > 0 && value.cacheable) {
      if (scopedSequenceCache.size >= SCOPED_SEQUENCE_CACHE_MAX) {
        scopedSequenceCache.delete(scopedSequenceCache.keys().next().value);
      }
      scopedSequenceCache.set(key, { storedAt: Date.now(), value });
    }
    return { ...value, cacheHit: false };
  } finally {
    scopedSequenceInflight.delete(key);
  }
}

async function applyScopedBuyerMarketSequence({ payload, options, market, servingCurrency, buildOnce, buildCurated, fetchRows }) {
  const request = normalizeDiscoveryRequest(payload);
  const pageSize = Math.max(1, Number(request.limit) || 1);
  const pageIndex = Math.max(1, Number(request.page) || 1);
  const assembled = await loadScopedBuyerMarketSequence({
    payload, options, request, market, servingCurrency, buildOnce, buildCurated, fetchRows,
  });
  const { sequence, keptCount, rows } = assembled;

  const total = sequence.length;
  const offset = (pageIndex - 1) * pageSize;
  // Copies on the way out: no downstream in-place change can reach a cached card.
  const pageProducts = sequence.slice(offset, offset + pageSize).map(cloneScopedCard);
  const keptOnPage = Math.max(0, Math.min(keptCount - offset, pageProducts.length));
  const poolOnPage = pageProducts.length - keptOnPage;
  const nextOffset = offset + pageProducts.length;
  const hasMore = nextOffset < total;

  const base = poolOnPage > 0 ? assembled.poolMetadata : assembled.curatedMetadata;
  const stamp = {
    ...buildBuyerMarketFallbackStamp({ market, servingCurrency, rows, curatedRowsDropped: assembled.curatedRowsDropped }),
    applied: poolOnPage > 0,
    served: pageProducts.length,
    curated_rows_kept: keptCount,
    curated_rows_on_page: keptOnPage,
    pool_rows_on_page: poolOnPage,
    pool_rows_duplicating_kept: assembled.poolDuplicates,
    pool_eligible_total: assembled.poolEligibleTotal,
    sequence_cache_hit: assembled.cacheHit === true,
    sequence_cacheable: assembled.cacheable === true,
    recall_summary: rows.recallSummary || [],
  };
  const fallbackLabels = poolOnPage > 0
    ? {
        candidate_source: keptOnPage > 0 ? 'buyer_market_curated+products_search' : 'buyer_market_products_search',
        fallback_triggered: true,
        fallback_reason: BUYER_MARKET_FALLBACK_REASON,
        route_health: { ...(base.route_health || {}), fallback_triggered: true, fallback_reason: BUYER_MARKET_FALLBACK_REASON },
        search_decision: { ...(base.search_decision || {}), fallback_triggered: true },
      }
    : {};
  // The windows were built at page 1 / SCOPED_SEQUENCE_WINDOW; the page fields describe THIS page,
  // and the next cursor points at the first row this page did not show.
  const cursorInfo = request.surface === 'browse_products'
    ? buildDiscoveryCursorInfo({
        request,
        servingMode: base.serving_mode || 'exhaustive',
        nextOffset,
        nextAbsoluteOffset: nextOffset,
        hasNextPage: hasMore,
      })
    : null;
  return {
    status: 'success',
    success: true,
    products: pageProducts,
    total,
    page: request.page,
    page_size: pageProducts.length,
    ...(cursorInfo ? { cursor_info: cursorInfo } : {}),
    metadata: {
      ...base,
      corpus_total_count: total,
      ...(Object.prototype.hasOwnProperty.call(base, 'runtime_corpus_count') ? { runtime_corpus_count: total } : {}),
      has_more: hasMore,
      ...(cursorInfo ? { cursor_info: cursorInfo } : {}),
      ...fallbackLabels,
      buyer_market_fallback: stamp,
    },
  };
}

// The request is served by the scoped sequence (applyBuyerMarketFallback would take that path), so
// getDiscoveryFeed need not build the request's own page first: the sequence builds its windows.
function isScopedBuyerMarketRequest(payload) {
  const source = payload && typeof payload.discovery === 'object' ? { ...payload.discovery, ...payload } : payload;
  const market = resolveDiscoveryBuyerMarket(source);
  if (!market) return false;
  const servingCurrency = resolveServingCurrency(market);
  if (!servingCurrency || servingCurrency === resolveServingCurrency('')) return false;
  return Boolean(resolveBuyerMarketOfferScope(market));
}

async function getDiscoveryFeed(payload = {}, options = {}) {
  if (isScopedBuyerMarketRequest(payload)) {
    return applyBuyerMarketFallback({ response: null, payload, options });
  }
  const response = await buildDiscoveryFeedOnce(payload, options);
  return applyBuyerMarketFallback({ response, payload, options });
}

module.exports = {
  DiscoveryCatalogUnavailableError,
  DiscoveryValidationError,
  buildDiscoveryProfile,
  getDiscoveryHealthSnapshot,
  getDiscoveryFeed,
  getDiscoveryBootWarmupMode,
  getDiscoveryOldPriceWithholdMode,
  getBuyerMarketWarmMarkets,
  getBuyerMarketWarmDelayMs,
  resolveBuyerMarketWarmStartDelayMs,
  warmBuyerMarketPools,
  _internals: {
    // The buyer-market fallback, with its collaborators injectable (no database, no transport).
    applyBuyerMarketFallback,
    fetchBuyerMarketSearchRows,
    canRunCatalogServingShadowRead,
    isDiscoveryFeedDirectReadEnabled,
    isDiscoveryFeedSkipServingIndexEnabled,
    shouldSkipDiscoveryServingIndex,
    resolveDiscoveryBuyerMarket,
    resolveDiscoveryCardCurrency,
    buildDiscoveryFeedOnce,
    resetBuyerMarketPoolCacheForTest,
    resetScopedSequenceCacheForTest,
    isScopedBuyerMarketRequest,
    scopedSequenceCacheKey,
    scopedWindowErrored,
    awaitBuyerMarketRoundsForTest,
    discoveryPriceStanding,
    evaluateDiscoveryOldPrices,
    filterBuyerMarketPoolRows,
    resetDiscoveryPriceCheckedAtColumnMissingForTest,
    isBuyerMarketPoolRow,
    isBuyerMarketBreakerOpen,
    isProductsSearchBreakerOpen,
    BUYER_MARKET_FALLBACK_REASON,
    // The phase timer is exported so a test can drive it with a fake clock: the
    // property that matters is that the phases PARTITION the total, which cannot
    // be asserted against a real clock without flaking.
    createDiscoveryPhaseTimer,
    // ADR-009: exported for test. These three read "is this seller seed
    // supply?" and each silently flipped when the re-key moved that supply onto
    // observed sellers — the brand cap in particular is a 4x change on the live
    // home feed, so it does not ship unasserted again.
    isExternalSeedMerchantCandidate,
    getColdStartHomeBrandCap,
    buildDiscoveryDedupKey,
    buildBrandScopeAliases,
    buildBrandScopeAliasEntries,
    resolveBrandAliasSpellings,
    buildBrandDirectPoolCacheKey,
    buildBeautyPersonalizedQueries,
    computeDiscoveryStepTimeoutMs,
    fetchExternalSeedCandidates,
    fetchBrandScopedExternalSeedCandidates,
    fetchBrandScopedCanonicalCandidates,
    fetchInternalCatalogCandidates,
    loadBrandScopedDirectCandidates,
    fetchExternalSeedExactTitleCandidates,
    fetchBeautyInterestExternalSeedFastpathCandidates,
    buildBeautyInterestSeedSelect,
    buildDiscoveryAttachedSeedServingExistsSql,
    buildDiscoveryExactTitleLookupVariants,
    buildDiscoveryContextCacheKey,
    buildDiscoveryDatabaseSearchTerms,
    buildBeautyInterestRecallTerms,
    buildCompoundBeautySeedStageDefinitions,
    shouldSkipBroadStructuredSeedStagesForExplicitQuery,
    shouldSkipExplicitCategorySeedStage,
    shouldSkipExplicitVerticalSeedStage,
    resolveExplicitIndexedCategoryHeadTerms,
    resolveExactPhraseTextUnionPatterns,
    resolveExactPhraseTextUnionFieldLabels,
    buildExactPhraseTextFieldStageDefinitions,
    resolveDiscoveryExternalSeedToolScopes,
    buildDiscoveryInterestQuery,
    buildDiscoveryRecallPlan,
    buildDiscoveryProviderMergeKey,
    buildDiscoverySeededBrowseQuery,
    buildDiscoveryExpansionQuery,
    getDiscoveryHealthSnapshot,
    getDiscoveryProductsSearchApiKey,
    getDiscoveryProductsSearchBaseUrl,
    getDiscoveryPoolCacheTtlMs,
    probeDiscoveryDatabaseDependencies,
    resolveDiscoveryExternalSeedMarketConfig,
    resolveDiscoveryProductsSearchApiKeyConfig,
    resolveDiscoveryProductsSearchBaseUrlConfig,
    loadCatalogCandidates,
    hydrateDiscoveryCandidateProductIntel,
    buildDiscoveryProductIntelKbKey,
    buildDiscoveryProductIntelKbKeys,
    matchesQueryTextCandidate,
    matchesStrictLipstickQueryCandidate,
    matchesBeautyCompoundQueryIntent,
    resolveExplicitBeautyCompoundIntent,
    resolveExplicitBrowseStageQueryCap,
    resolveExplicitQueryExternalSeedMainlineAcceptThreshold,
    resolvePublicBrowseUnderfilledReason,
    resolveExternalSeedProviderLimit,
    shouldFilterBrowseCandidateByQueryText,
    matchesBrandScopeCandidate,
    buildCandidateDirectBrandAliases,
    buildCandidateDetectedBrandAliases,
    matchesNormalizedBrandAlias,
    shouldUseDiscoveryExternalSeedExactTitleFastpath,
    normalizeDiscoveryRequest,
    normalizeDiscoveryCursor,
    normalizeCandidateProduct,
    buildRelationshipGraphDiscoveryAnchors,
    loadRelationshipGraphDiscoveryCandidates,
    applyIdentityGraphDiscoveryDedupe,
    resolveDiscoveryCandidateLimit,
    buildStableBrowseCatalogCountQuery,
    browseUsesCanonicalSig,
    fetchCanonicalSigBrowseCandidates,
    loadCanonicalHistoryPrimary,
    resolveCanonicalHistoryFailureReason,
    canonicalStoredDomain,
    canonicalHistoryProductDomain,
    canonicalHistorySubjectMerchantIds,
    isDiscoveryDatabaseStressError,
    loadCanonicalBrandQueryPrimary,
    isPotentialCanonicalBrandQueryPrimary,
    canonicalCategoryPath,
    scopeCanonicalHistoryProduct,
    mapCanonicalIndexRowToProduct,
    getRecallEnoughThreshold,
    getPrimaryPathEnoughThreshold,
    buildDiscoveryCursor,
    buildDiscoveryCursorContextSignature,
    countStableBrowseCatalogTotal,
    scoreCandidate,
    selectBrowseProducts,
    selectBrowseServingWindow,
    selectHomeProducts,
    buildProductKey,
    resetDiscoveryDependencyProbeCache: () => {
      discoveryDbDependencyProbeCache.value = null;
      discoveryDbDependencyProbeCache.expiresAt = 0;
      discoveryDbDependencyProbeCache.pending = null;
    },
    resetProductIntelKbStoreCache: () => {
      productIntelKbStore = null;
    },
    resetBrowsePoolCache: () => browsePoolCache.clear(),
    resetBrandDirectPoolCache: () => {
      brandDirectPoolCache.clear();
      brandDirectPoolInflight.clear();
    },
    getBrandDirectPoolCacheTtlMs,
    BRAND_DIRECT_POOL_CACHE_MAX_ENTRIES,
    computeBrandScopedDirectCandidates,
    loadProductsSearchCandidates,
    resetProductsSearchBreaker,
    getProductsSearchBreakerState: () => ({
      consecutive_failures: productsSearchBreaker.consecutiveFailures,
      open: isProductsSearchBreakerOpen(),
      open_until: productsSearchBreaker.openUntil,
      cooldown_ms: productsSearchBreaker.cooldownMs,
      probe_inflight: Boolean(productsSearchBreaker.probe),
    }),
    resetBrowseCatalogCountCache: () => {
      browseCatalogCountCache.clear();
      browseCatalogCountInflight.clear();
    },
  },
};
