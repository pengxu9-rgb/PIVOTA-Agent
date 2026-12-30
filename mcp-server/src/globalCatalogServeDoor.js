// THE SHOPIFY GLOBAL CATALOG, SERVED TO LISTED PARTNER AGENTS (SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS, default empty).
//
// Owner decision (2026-12-17): a partner agent the owner names may receive Shopify Global Catalog search results through
// our MCP, on these conditions: our Shopify credentials are never shared; nothing is kept beyond the request (details at
// most 24 h, price and availability at most 10 min: this module keeps NOTHING, so both hold trivially); Shopify's
// shcgid / shclid and the variant ids travel exactly as returned; no standing index of Shopify ids; and buying goes
// through our existing live purchase path, where the store's own page decides price and variant and exclusions, blocks
// and the buyer passkey apply.
//
// WHO. Only an agent whose AUTHENTICATED id is listed in SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS (comma-separated, read
// per call). The id is read from the door's own invoke auth context (src/server.js INVOKE_AUTH_CONTEXT, built from
// req.invokeAuth after the API key was verified), never from a header, an argument or the session context a caller
// sends. Direct agents need a verified API key. Hosted clients need an independent, explicitly enabled
// OAuth registration bound to this agent. Degraded identities never qualify. Only entries of the backend's agent id shape (`agent_` + lower-case hex:
// pivota-backend mints `agent_` + secrets.token_hex(8)) count; any other entry is ignored with ONE warning per
// distinct setting value, naming only how many entries were ignored. A synthetic call (our own eval traffic) is never
// served. Unset or empty: this view calls the inner surface and returns its answer as it is (the same object).
//
// WHERE AND WHAT. The two authenticated partner MCP doors (/mcp and /ucp/mcp), OUTERMOST on each (src/server.js), so
// every view inside, the shadow included, sees the door's own answer. `search_catalog` ONLY, first page only.
// get_offers, recommend_products, get_product and every other tool pass straight through. For a served call:
//   - ONE Global Catalog search for the same query (scrubbed by src/services/catalogSearchQuery.js, as every catalog
//     search is; the query kill switch the server injects as `queryWithheld` sends none) and market (none named: US,
//     the doors' own assumed market), in the market's currency, started BESIDE the door's own search;
//   - a hard deadline of SERVE_DEADLINE_MS from the call's start: a timeout, an error, an open breaker or a full
//     in-flight cap means no catalog rows and the answer exactly as the inner surface gave it;
//   - with SHOPIFY_GLOBAL_CATALOG_EMPTY_PAGE_WAIT_MS set (default unset: the line above is the whole rule), the search
//     may run up to that long, and how long the buyer waits depends on our own page. Empty: up to the setting, from the
//     call's start. With products: SERVE_DEADLINE_MS as before, except that a catalog answer already in when our own
//     search ends is used, however late it came. SHOPIFY_GLOBAL_CATALOG_PAGE_WAIT_MS (default unset) is the same for a
//     page with products: every such page may then wait that long for the catalog;
//   - a search that names a price limit or "in stock only" is not sent (reason `scoped_search`), unless
//     SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS=1 (default unset). Then the price limit goes to the catalog as its own price
//     filter, and both limits are checked again on every option of its answer. An option outside them, or without a price to
//     compare, is not offered: the item names it with the reason (`options_outside_limits`), and an item with none left
//     is dropped. A store, a category, another currency or a price written in the query still keeps the search here;
//   - SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS=1 (default unset): a search in ONE category is sent with the category's own
//     words beside the buyer's ("hydrating" in "Skincare > Serums" asks for "hydrating Serums"). It is a wish, not a
//     filter: nothing checks the answer against it. An option is still chosen by the buyer's words alone;
//   - a search of ours that ends in an error gives that error, and the catalog's answer is dropped, unless
//     SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH=1 (default unset). Then, when our search ran out of time
//     (timedOut) and the catalog's answer is ALREADY in, its items are the answer, marked as incomplete (failedPage).
//     No item, or not in yet: the original error, at the same moment. Every other error is untouched;
//   - the catalog items go in a NEW top-level array, `shopify_catalog_results` (CATALOG_RESULTS_FIELD), with ONE
//     top-level `shopify_catalog_note` (HOW_TO_BUY; with SHOPIFY_GLOBAL_CATALOG_BOTH_LISTS_NOTE=1, default unset, and
//     products of ours beside them, BOTH_LISTS stands before it). `products` (and a `results` alias) stay EXACTLY the inner
//     answer's (the same array): a partner's product parser, and a strict UCP schema check of `products[]`, see
//     nothing new. A product page our own rows already name is dropped (host and path, see pageKeyOf); at most
//     SERVE_MAX_ITEMS, or SHOPIFY_GLOBAL_CATALOG_MAX_PRODUCTS (default unset); an answer that is not a successful
//     product list gets nothing;
//   - SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS (default unset) names served agents whose app shows
//     `shopify_catalog_results`. For them our own list is only the fallback: once REPLACES_MIN_ITEMS catalog items are
//     in, `products` keeps nothing but a listing whose whole name the buyer typed, and nothing our search said about
//     its own list stays: no question, reason, safety note or lead (ownListLeftOut). With fewer items, or none in time,
//     the answer is as above;
//   - SHOPIFY_GLOBAL_CATALOG_HOSTED_MODEL_GUARD=1 (default off) lets only the hosted accuracy tester see a
//     page with unsupported external-seed listings withheld for a named model. No change to the supplier rows;
//   - SHOPIFY_GLOBAL_CATALOG_HOSTED_PRIMARY_TITLE=1 (default off) permits the active accuracy tester alone
//     to reorder a copy of a freshly verified primary beauty page after the shared cache. No page cut changes.
//   - the answer is a NEW object: the inner answer (which may be a shared read-cache entry) is never written. The doors
//     serialize the whole answer into the MCP text content, so the new field reaches an LLM agent there too.
//
// THE ITEM (catalogItemsOf): one per catalog product and seller, marked `source: "shopify_global_catalog"`, with the
// original option URLs, a shared parent or requested option when available (`product_url`), its host (`merchant_domain`),
// `shcgid` / `shclid` as returned, and the variants with `shopify_variant_id` exactly as returned. `brand` and `image_url`
// come along when the catalog sends them: shown with this listing in this answer, and never stored. It carries NONE of
// the fields our purchase path reads as known or priced: no product_id, merchant_id, variant_id, offer or variant ref,
// id, price, currency, unit price or expected price, and no checkout link. Price and availability are information only
// (`catalog_list_price`, `catalog_available`, `price_is_informational: true`): the live read at purchase decides.
//
// THE CLIENT. The /commerce/mcp host connector's Shopify catalog client (./hostShopifyCatalogClient.js: its fixed
// endpoint, token, profile, variant validation and shcgid/shclid check), a SEPARATE instance the server builds on the
// first served call, so this lane's 429 back-off never changes /commerce/mcp. The credentials stay inside that client.
//
// BOUNDS (per process): SERVE_MAX_IN_FLIGHT catalog calls at a time; a breaker that skips the catalog for
// SERVE_BREAKER_OPEN_MS after SERVE_BREAKER_FAILURES failures in a row (at once on a 429); the client's own Retry-After.
// With the empty-page wait set, a search a page with products did not wait for runs on to the setting: the breaker counts
// whether the catalog answered by then, not whether one buyer's page could wait. Its slot stays taken until it ends.
//
// LOGGING. One `shopify_global_catalog_serve` info line per call of a LISTED agent: the agent id, the dialect, a
// reason code, counts and a latency, and for a search with limits the NAMES of the inputs that narrow it
// (`narrowed_by`). Never the query, a title, a URL, a host, an id or a price.

import malay from "../../src/services/sgMalayQuery.js";
import { commonParent, confirmsOption, incompleteCatalog, incompleteCatalogCounts, observedCoverage, optionNumber, optionProof, optionReads, observedListing, soleListing, requestedOption, unconfirmedRequest } from "./catalogOptionProof.js";
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { canonicalReapMerchantDomain } from "./ucpExpectedSeller.js";
import { ACCURACY_GUIDANCE, TRANSLATION_OFFER, accuracyEnabled, accuracyNote,
  describeHostedQuery, languageOffer, koreanPrivateFields, privateRetrievalFields } from "./hostedSearchAccuracy.js";
import { canDiversifyRead, crossSourceNote, observeRankOptions, transactionNote, transactionPriority } from "./hostedCrossSourceRank.js";
import { checkHostedOptions, STORE_NOTE } from "./hostedStoreCheck.js";
import { beginHostedRank } from "./hostedRankScope.js";
import { withHostedSearchWording } from "./hostedSearchWording.js";
import { beginAnswerComparison, canLeadPrimary } from "./hostedAnswerRank.js";
import { discoveryMatches } from "./hostedDiscoveryRank.js";
import { guardHostedModels } from "./hostedPrimaryModel.js";
import catalogIntent from "../../src/findProductsMulti/intent.js";
import queryLengthLimit from "../../src/findProductsMulti/queryLengthLimit.js";
import catalogSearchQuery from "../../src/services/catalogSearchQuery.js";
import { isoMinorUnitExponent } from "../../safety-kernel/src/money.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { primaryAllowsSupplement, ranOutOfTime, scopedVetoOutcome } from "./catalogPrimaryDecision.js";
import { ToolValidationError } from "./toolValidationError.js";
import { UCP_RESPONSE_VERSION } from "./ucpResponseShaper.js";
import { deniesCompatibility, relevanceShadow } from "./hostedCatalogRelevance.js";

const { hasProductWords, hasSensitiveCatalogText, prepareShopifyQuery } = catalogSearchQuery;

export const SERVE_AGENTS_FLAG = "SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS";
// Supplemental native OAuth trials never add a direct API-key entitlement.
export const HOSTED_AGENTS_FLAG = "SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS";
// A local comparison on the final suggestions for an already enrolled tester.
// No extra outbound request. No value of this flag changes a served list.
export const RELEVANCE_SHADOW_FLAG = "SHOPIFY_GLOBAL_CATALOG_HOSTED_RELEVANCE_SHADOW";
export const SERVE_SOURCE = "shopify_global_catalog";
export const SERVED_TOOL = "search_catalog";
export const SERVE_DEADLINE_MS = 1500;
export const EMPTY_PAGE_WAIT_FLAG = "SHOPIFY_GLOBAL_CATALOG_EMPTY_PAGE_WAIT_MS";
export const PAGE_WAIT_FLAG = "SHOPIFY_GLOBAL_CATALOG_PAGE_WAIT_MS";
// Under the merged search's 5 s budget (recallServeDoor.js BUDGET_MS), which waits for this view's answer.
export const EMPTY_PAGE_WAIT_MAX_MS = 4000;
export const SEARCH_LIMITS_FLAG = "SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS";
export const CATEGORY_WORDS_FLAG = "SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS";
export const BESIDE_FAILED_FLAG = "SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH";
export const REPLACES_OWN_FLAG = "SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS";
export const SHARED_BUDGET_FLAG = "SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED";
export const REPLACES_MIN_ITEMS = 3;
export const SERVE_MAX_ITEMS = 10;
export const MAX_ITEMS_FLAG = "SHOPIFY_GLOBAL_CATALOG_MAX_PRODUCTS";
// Two pages of ours. Each item can carry SERVE_MAX_VARIANTS options, so an answer grows with it.
export const MAX_ITEMS_CEILING = 20;
export const SERVE_MAX_VARIANTS = 20;
export const SERVE_MAX_IN_FLIGHT = 4;
export const SERVE_BREAKER_FAILURES = 3;
export const SERVE_BREAKER_OPEN_MS = 60 * 1000;
// The backend's agent id: `agent_` + secrets.token_hex(8) (16 lower-case hex). Older ids of the same form with a
// longer or shorter hex part are accepted; nothing else is.
export const AGENT_ID_RE = /^agent_[0-9a-f]{8,64}$/;
export const CATALOG_RESULTS_FIELD = "shopify_catalog_results";
export const CATALOG_NOTE_FIELD = "shopify_catalog_note";
export const OPTION_FIELDS = "For prepare_purchase, send the chosen option's product_url and, as variant_id, the number in its shopify_variant_id.";
export const HOW_TO_BUY = "Shopify Global Catalog results are informational. This is not a quote. Use the buyer's chosen option in catalog_variants "
  + "with its original link and attribution. Never default to the first option. Use prepare_purchase to confirm the exact variant, price and stock with the store before purchase. "
  + OPTION_FIELDS;
export const LEFT_OUT = "options_outside_limits names options that do not fit the price or stock asked for, with the reason. "
  + "Tell the buyer when one of them is what they asked for. Do not present another option as it.";
export const BOTH_LISTS_FLAG = "SHOPIFY_GLOBAL_CATALOG_BOTH_LISTS_NOTE";
export const BOTH_LISTS = `products and ${CATALOG_RESULTS_FIELD} answer the same search. Choose by how well a product fits the buyer's words, `
  + "not by the list it comes from.";
export const OWN_PAGE_EMPTY = `This search shows no products from our own catalog. The products in ${CATALOG_RESULTS_FIELD} come from Shopify's catalog.`;
export const OWN_SEARCH_UNFINISHED = `Our own catalog could not finish this search, so its products are missing here. That does not mean it has none. `
  + `Try the same search again shortly. The products in ${CATALOG_RESULTS_FIELD} come from Shopify's catalog.`;
// A separate buyer-requested search, never a retry, extra read or change to the default selection.
const SG_FLAG = "SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_ALTERNATIVES_AGENT_ID";
const SG_INPUT = "shopify_sg_alternatives";
const SG_SCOPE = "Only Shopify alternatives use a Singapore merchant-origin filter. Shipping origin is unverified.";
const SG_NOTE = SG_SCOPE + " Only Shopify options with an SGD price are shown. Other options may exist. "
  + "Use only catalog_variants prices for those exact options. Never default to the first option or substitute one for a missing option. "
  + "Check the exact option, price, stock and delivery with the store. This is for discovery only. Keep the original link and attribution.";
const SG_GUIDANCE = "Use true only for a separate search when the buyer asks for Singapore merchant alternatives with SGD prices. "
  + "Send the product query and market SG, first page only, without filters. Keep any model and quantity terms. "
  + "If unsupported, keep the original search. Results can repeat.";
const DEFAULT_MARKET = "US";
const SEARCH_GUIDANCE = " Put product words in query. Use price_min, price_max, currency and in_stock_only for buyer limits. "
  + "Only set category or merchant_id when the buyer requests that restriction. Check shopify_catalog_results when present, "
  + "even if products is empty. Confirm the chosen option, price and stock with the store before purchase.";
const EVENT = "shopify_global_catalog_serve";
const WARN_EVENT = "shopify_global_catalog_serve_agent_ids_ignored";
const MALAY_FLAG = "SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_MALAY_AGENT_ID";
const MALAY_NOTE = "Shopify was searched using an English translation of the Malay description. Check the product and size against the buyer's original request.";

const EMPTY = Object.freeze(new Set());
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v, max = 220) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

// --- who is served -----------------------------------------------------------------------------------------------

let parsedRaw = null;
let parsedIds = EMPTY;
const warnedRaw = new Set();

/**
 * The listed agent ids, read from the setting (per call; parsed once per distinct value). Entries not of the agent id
 * shape are ignored with ONE warning per distinct value, naming only how many. Never throws.
 */
export function serveAgentIds(env = process.env, { warn } = {}) {
  const raw = env && typeof env[SERVE_AGENTS_FLAG] === "string" ? env[SERVE_AGENTS_FLAG] : "";
  if (!raw.trim()) return EMPTY;
  if (raw === parsedRaw) return parsedIds;
  const entries = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const ids = new Set(entries.filter((s) => AGENT_ID_RE.test(s)));
  const ignored = entries.filter((s) => !AGENT_ID_RE.test(s)).length;
  if (ignored > 0 && !warnedRaw.has(raw)) {
    if (warnedRaw.size > 64) warnedRaw.clear();
    warnedRaw.add(raw);
    try {
      if (typeof warn === "function") {
        warn({ event: WARN_EVENT, flag: SERVE_AGENTS_FLAG, ignored, kept: ids.size },
          `${SERVE_AGENTS_FLAG}: ${ignored} entr${ignored === 1 ? "y is" : "ies are"} not an agent id and ignored`);
      }
    } catch { /* a log failure changes nothing */ }
  }
  parsedRaw = raw;
  parsedIds = Object.freeze(ids);
  return parsedIds;
}

/** Tests only: forget the parsed setting and the warnings already given. */
export function resetServeAgentIdsForTest() {
  parsedRaw = null;
  parsedIds = EMPTY;
  warnedRaw.clear();
}

/**
 * The authenticated direct identity or the explicitly enrolled hosted client, never a caller-supplied id.
 * A hosted id is resolved by a private request-local callback. It is not an API-key identity.
 */
export function servedAgentIdOf(context) {
  if (!isObj(context) || context.auth_degraded === true) return null;
  if (context.auth_mode === "mcp_oauth" && !context.agent_id &&
      Object.hasOwn(context, "hostedAgentId") && typeof context.hostedAgentId === "function") {
    const bound = context.hostedAgentId();
    return typeof bound === "string" && AGENT_ID_RE.test(bound) ? bound : null;
  }
  if (context.auth_mode !== "api_key") return null;
  const id = typeof context.agent_id === "string" ? context.agent_id : "";
  return AGENT_ID_RE.test(id) ? id : null;
}

// This is only the source list. hostedAgentId() separately verifies the enrolled
// native client, account, scope and current search grant. No other dialect or
// API key can use this list, even for the very same agent.
export function hostedTesterListed(env, id) {
  const raw = env?.[HOSTED_AGENTS_FLAG];
  return env?.MCP_CATALOG_OAUTH_TESTERS_ONLY === "1" && typeof raw === "string" && raw.length <= 8192
    && typeof id === "string" && AGENT_ID_RE.test(id) && raw.split(",").some(s => s.trim() === id);
}

// Our beauty search marks a page that simply found nothing as failed.
export function isOrdinaryMiss(value) {
  return isObj(value) && Array.isArray(value.products) && !value.products.length && !value.error && !value.error_code
    && value.metadata?.failure_class === "beauty_mainline_empty";
}

// Supplemental sources receive only text and market. Keep scoped requests
// on the primary path, including filters not translated by the UCP adapter.
export function queryOnlySourcesAllowed(args, dialect) {
  if (!isObj(args)) return false;
  const query = dialect === "ucp" ? args.catalog?.query : args.query;
  // Match the primary's parsing mode. If a bare number is a cap on that path,
  // a source that receives only text and market cannot enforce the cap.
  if (typeof query !== "string" ||
      catalogIntent.parseBudgetToPriceConstraint(query, { requireMarker: catalogIntent.generalCatalogEnabled() })) return false;
  if (dialect !== "ucp") return Object.keys(args).every(k =>
    ["query", "market", "page", "page_size"].includes(k));
  const catalog = args.catalog;
  return isObj(catalog) && Object.keys(catalog).every(k => ["query", "context", "pagination"].includes(k))
    && (!catalog.context || Object.keys(catalog.context).every(k => k === "address_country"))
    && (!catalog.pagination || Object.keys(catalog.pagination).every(k => ["limit", "cursor"].includes(k)));
}

// The inputs a log line may name. Anything else a caller sends is counted as `other`.
const NARROWING_INPUTS = new Set(["price_min", "price_max", "price", "currency", "in_stock_only", "available",
  "merchant_id", "category", "categories", "language", "intent", "signals", "pagination", "query"]);

const blank = (v) => v === undefined || v === null || v === "";

/**
 * The limits a search names that the catalog's own answer can be held to: { currency, min, max, inStock }. Prices are as
 * the caller sent them (`minor`: already in minor units, as UCP sends them). `inStock` is undefined when not stated. A
 * blank input counts as not sent. Null when anything else narrows the search, or when a limit cannot be read.
 */
export function searchLimitsOf(args, dialect) {
  if (!isObj(args)) return null;
  let rest, min, max, inStock, currency;
  if (dialect === "ucp") {
    if (!isObj(args.catalog)) return null;
    const { filters = {}, context, ...catalog } = args.catalog;
    if (!isObj(filters) || Object.keys(filters).some(k => !["price", "available"].includes(k))) return null;
    const { price = {}, available } = filters;
    if (!isObj(price) || Object.keys(price).some(k => !["min", "max"].includes(k))) return null;
    if (![price.min, price.max].every(v => v === undefined || Number.isSafeInteger(v))) return null;
    [min, max, inStock] = [price.min, price.max, available];
    if (isObj(context)) {
      let others;
      ({ currency, ...others } = context);
      catalog.context = others;
    } else if (context !== undefined) return null;
    rest = { ...args, catalog };
  } else {
    const sent = Object.fromEntries(Object.entries(args).filter(([, v]) => !blank(v)));
    ({ price_min: min, price_max: max, in_stock_only: inStock, currency, ...rest } = sent);
  }
  if (!queryOnlySourcesAllowed(rest, dialect)) return null;
  if (![min, max].every(v => v === undefined || (Number.isFinite(v) && v >= 0))) return null;
  if (![undefined, true, false].includes(inStock)) return null;
  if (blank(currency)) currency = undefined;
  else if (typeof currency !== "string") return null;
  return { currency: currency?.trim().toUpperCase(), min, max, inStock, minor: dialect === "ucp" };
}

// Hosted only. Disambiguate product nouns and measured quantities for the check,
// never for the outgoing query. Names and streets without a number can still pass.
function sensitiveHostedText(text) {
  // Supplier privacy still runs first. Only standalone merchandise
  // requests resolve the ambiguity in these payment and shipping terms.
  if (/^(?:credit card holder(?: wallet)?|ship to shore (?:radio|toy)s?)$/iu.test(text)) return false;
  const check = text
    .replace(/^(?:address (?=books?\b)|password (?=notebooks?\b)|token (?=rings?\b))/i, "")
    .replace(/\b(\d+) (?=(?:ml|oz|mg|kg|mm|cm|inch(?:es)?|packs?|pieces?|pcs|gb|tb)\b)/gi, "$1-");
  return hasSensitiveCatalogText(check);
}

function hostedQuery(raw) {
  // Hosted calls must pass the supplier policy too, including before a
  // length cut. A redaction that is acceptable on a direct call vetoes here.
  const prepared = prepareShopifyQuery(raw);
  if (!prepared || prepared.redactions) return null;
  const full = raw.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/\s+/gu, " ").trim();
  return sensitiveHostedText(full) || sensitiveHostedText(prepared.text) ? null : prepared;
}

/**
 * The same call without its category, and its query with the category's words that it does not have yet:
 * { args, query, prepared }. Null when it names no category, several, or one that is no few words (a code, a link).
 */
export function categoryAsWords(args, dialect, prepare) {
  const [from, name] = dialect === "ucp" ? [args?.catalog?.filters, "categories"] : [args, "category"];
  if (!isObj(from) || !(name in from)) return null;
  const { [name]: sent, ...others } = from;
  const category = catalogSearchQuery.prepareCategoryQuery(searchRequestOf(args, dialect).query, sent, prepare);
  if (!category) return null;
  let rest = others;
  if (dialect === "ucp") {
    const { filters: _, ...catalog } = args.catalog;
    rest = { ...args, catalog: { ...catalog, ...(Object.keys(others).length ? { filters: others } : {}) } };
  }
  return { args: rest, ...category };
}

/**
 * Those limits for one market's currency: { price, inStock }, the price in minor units. Null when they are stated in
 * another currency, or leave nothing between them. A price without a currency is in the market's own, as our own search
 * reads it. UCP's is then sent in hundredths, so a market whose currency has no hundredths is left alone.
 */
export function limitsIn({ min, max, minor, inStock, currency: stated }, currency) {
  if (stated && stated !== currency) return null;
  if (min === undefined && max === undefined) return { inStock };
  const digits = isoMinorUnitExponent(currency);
  if (minor && !stated && digits !== 2) return null;
  const unit = minor ? 1 : 10 ** digits;
  // 19.99 * 100 is 1998.9999999999998. Rounded to a millionth of a unit before taking the whole units inside the limit.
  const units = v => Math.round(v * unit * 1e6) / 1e6;
  const price = { ...(min !== undefined ? { min: Math.ceil(units(min)) } : {}), ...(max !== undefined ? { max: Math.floor(units(max)) } : {}) };
  if (Object.values(price).some(v => !Number.isSafeInteger(v)) || price.max === 0 || price.min > price.max) return null;
  return { price, inStock };
}

// The catalog's own filter takes integers. One past 32 bits may be refused, and three refusals pause the catalog for
// everybody, so it is not sent. Every option is checked here all the same.
const FILTER_MAX = 2 ** 31 - 1;
function priceFilterOf(price) {
  const sent = Object.fromEntries(Object.entries(price || {}).filter(([, v]) => v <= FILTER_MAX));
  return Object.keys(sent).length ? { price: sent } : {};
}

/** Why a catalog option is outside the limits, or null. A price limit needs a price to compare. */
function outsideLimits(v, limits, currency) {
  if (limits?.inStock && availableOf(v) === false) return "sold_out";
  if (!limits?.price) return null;
  const { min = 0, max = Infinity } = limits.price;
  const price = listPriceOf(v);
  if (price?.currency !== currency) return "price_unknown";
  return price.amount_minor > max ? "above_price_max" : price.amount_minor < min ? "below_price_min" : null;
}

/** Whether a product lists an option value that none of its returned options has. */
function listsMore(product, variants) {
  return (Array.isArray(product.options) ? product.options : []).some(o => (Array.isArray(o?.values) ? o.values : [])
    .some(value => !variants.some(v => v.options?.some(x => x.name === o.name && x.label === value))));
}

/**
 * The names of the inputs that narrow a search, for the log line. `query`: a price written in the words. Known names
 * only: anything else is `other`.
 */
function narrowedBy(args, dialect) {
  const { query, filters, context, pagination, ...others } = (dialect === "ucp" ? args?.catalog : args) || {};
  const names = Object.keys(others).filter(k => dialect === "ucp" || !["market", "page", "page_size"].includes(k));
  if (dialect === "ucp") {
    names.push(...Object.keys(filters || {}), ...Object.keys(context || {}).filter(k => k !== "address_country"));
    if (Object.keys(pagination || {}).some(k => !["limit", "cursor"].includes(k))) names.push("pagination");
  }
  if (!queryOnlySourcesAllowed({ query }, "mcp")) names.push("query");
  return [...new Set(names.map(k => (NARROWING_INPUTS.has(k) ? k : "other")))].sort().join("+");
}

/** The search a `search_catalog` call names, per dialect: query, market, first page. Read only. */
export function searchRequestOf(toolArgs, dialect) {
  const args = isObj(toolArgs) ? toolArgs : {};
  if (dialect === "ucp") {
    const catalog = isObj(args.catalog) ? args.catalog : {};
    const context = isObj(catalog.context) ? catalog.context : {};
    const pagination = isObj(catalog.pagination) ? catalog.pagination : {};
    return {
      query: typeof catalog.query === "string" ? catalog.query : "",
      market: typeof context.address_country === "string" ? context.address_country : "",
      firstPage: !(typeof pagination.cursor === "string" && pagination.cursor !== ""),
    };
  }
  const page = Number(args.page || 1);
  return {
    query: typeof args.query === "string" ? args.query : "",
    market: typeof args.market === "string" ? args.market : "",
    firstPage: !(page > 1),
  };
}

// --- the items -----------------------------------------------------------------------------------------------------

const ATTRIBUTION_VALUE_RE = /^[A-Za-z0-9._~%-]{1,200}$/;

/** `shcgid` / `shclid` as they appear in a URL or id query: the raw substrings, never decoded. */
export function attributionOf(value) {
  if (typeof value !== "string") return {};
  const q = value.indexOf("?");
  if (q < 0) return {};
  const hash = value.indexOf("#", q);
  const out = {};
  for (const part of value.slice(q + 1, hash < 0 ? undefined : hash).split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const raw = part.slice(eq + 1);
    if ((key === "shcgid" || key === "shclid") && !(key in out) && ATTRIBUTION_VALUE_RE.test(raw)) out[key] = raw;
  }
  return out;
}

function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

/** The store page a catalog variant names, as returned, when it is on that variant's seller; else null. */
function pageUrlOf(v) {
  const u = httpsUrl(v && v.url);
  if (!u) return null;
  const host = canonicalReapMerchantDomain(u.hostname);
  const sellerHosts = [canonicalReapMerchantDomain(v.seller && v.seller.domain), canonicalReapMerchantDomain(httpsUrl(v.seller && v.seller.url)?.hostname)];
  const ids = u.searchParams.getAll("variant");
  if (ids.length && (ids.length !== 1 || ids[0] !== optionNumber(v))) return null;
  return host && sellerHosts.includes(host) ? v.url : null;
}

const listPriceOf = (v) => (isObj(v && v.price) && Number.isSafeInteger(v.price.amount) && v.price.amount >= 0
  && typeof v.price.currency === "string" && /^[A-Z]{3}$/.test(v.price.currency)
  ? { amount_minor: v.price.amount, currency: v.price.currency } : null);
const availableOf = (v) => (isObj(v && v.availability) && typeof v.availability.available === "boolean" ? v.availability.available : null);
const variantLabelOf = (v) => text(v && v.title)
  || text((Array.isArray(v && v.options) ? v.options : []).map((o) => (isObj(o) ? text(o.label) : null)).filter(Boolean).join(" / "));

function sellerKeyOf(v) {
  return canonicalReapMerchantDomain(v && v.seller && v.seller.domain)
    || canonicalReapMerchantDomain(httpsUrl(v && v.seller && v.seller.url)?.hostname)
    || null;
}

/**
 * The catalog client's products -> the served items, in the catalog's order: one per product and seller that names
 * a store page. PURE. See THE ITEM above for what an item carries and never carries.
 */
export function catalogItemsOf(products, { observedAt = null, query, market, currency, limits, compare = false, discovery } = {}) {
  if (!Array.isArray(products)) return [];
  const items = [];
  // A split product or repeated variant across rows cannot prove uniqueness.
  const ids = new Set(), repeated = new Set();
  for (const product of products) {
    if (!Array.isArray(product?.variants)) continue;
    for (const id of [product.id, ...product.variants.map(v => v?.id)]) {
      if (ids.has(id)) repeated.add(id);
      ids.add(id);
    }
  }
  for (const product of products) {
    if (!isObj(product) || !Array.isArray(product.variants)) continue;
    const coverage = observedCoverage(product, SERVE_SOURCE, market, currency);
    const bySeller = new Map();
    for (const v of product.variants) {
      if (!isObj(v)) continue;
      const key = sellerKeyOf(v);
      if (!key) continue;
      if (!bySeller.has(key)) bySeller.set(key, []);
      bySeller.get(key).push(v);
    }
    const complete = typeof product.id === "string" && /^gid:\/\/shopify\/(?:Product\/[1-9]\d{0,19}|p\/[\w-]+)$/.test(product.id)
      && !repeated.has(product.id)
      && product.variants.every(v => isObj(v) && sellerKeyOf(v) && !repeated.has(v.id)
        && (!v.seller_product_id || !product.id.startsWith("gid://shopify/Product/") || v.seller_product_id === product.id)
        && (v.source_id == null || (typeof v.source_id === "string" && v.source_id.split("?")[0] === v.id)));
    for (const variants of bySeller.values()) {
      const pages = variants.map(pageUrlOf);
      const hosts = new Set(pages.filter(Boolean).map(page => new URL(page).hostname.toLowerCase()));
      if (!hosts.size) continue;
      const merchant_domain = hosts.size === 1 ? [...hosts][0] : sellerKeyOf(variants[0]);
      const owners = new Set(variants.map(v => JSON.stringify([v.seller?.id, v.seller_product_id])));
      const paths = new Set(pages.filter(Boolean).map(page => new URL(page).pathname));
      const coherent = coverage !== "partial" && !product[incompleteCatalog] &&
        complete && owners.size === 1 && pages.every(Boolean)
        && hosts.size === 1 && paths.size === 1 && variants.every(v => !v.price || !currency || v.price.currency === currency);
      let candidate = coherent && observedListing(product) && currency
        ? requestedOption(query, product.title, product.brand, variants, product.options) : null;
      // An option outside the limits is no listing to lead with. It is named among the ones left out.
      if (candidate && outsideLimits(candidate, limits, currency)) candidate = null;
      const choice = confirmsOption(coverage, product) ? candidate : null;
      // Partner compatibility for an intact single-option product. Its
      // informational fields never establish buyer intent.
      // With a price filter, one option can also be all that the filter left of several.
      const trimmed = Boolean(limits?.price) && listsMore(product, variants);
      const lead = candidate || (coherent && !trimmed && variants.length === 1 && optionNumber(variants[0]) &&
        soleListing(query, product, variants) ? variants[0] : null);
      const productUrl = lead ? pageUrlOf(lead) : commonParent(pages);
      // Cap after resolution. Keep a proven match even when it was beyond the cap.
      const visible = lead ? [lead, ...variants.filter(v => v !== lead)] : variants;
      const leftOut = visible.map(v => ({ title: variantLabelOf(v), reason: outsideLimits(v, limits, currency) }))
        .filter(o => o.reason).slice(0, SERVE_MAX_VARIANTS);
      const shownVariants = visible.filter(v => !outsideLimits(v, limits, currency)).filter(pageUrlOf).slice(0, SERVE_MAX_VARIANTS);
      const shown = shownVariants.map(v => {
        const id = typeof v.source_id === "string" ? v.source_id : v.id;
        return {
          shopify_variant_id: id, title: variantLabelOf(v), product_url: v.url,
          ...attributionOf(v.url), ...attributionOf(id),
          catalog_list_price: listPriceOf(v), catalog_available: availableOf(v),
        };
      });
      const title = text(product.title) || shown.find(v => v.title)?.title;
      if (!shown.length || !title) continue;
      // Sold out beside options in stock is information. Alone, because the others cost too much, it is no answer.
      if (limits?.price && limits.inStock !== false && shown.every(v => v.catalog_available === false)) continue;
      const row = {
        source: SERVE_SOURCE,
        title,
        // Only when the catalog sends them: which fields it sends depends on the profile that asks.
        ...(text(product.brand) ? { brand: text(product.brand) } : {}),
        ...(product.image_url ? { image_url: product.image_url } : {}),
        merchant_domain,
        ...(productUrl ? { product_url: productUrl } : {}),
        ...(candidate && !choice ? { observed_shopify_variant_id: candidate.source_id ?? candidate.id,
          variant_coverage: "unknown" } : trimmed ? { variant_coverage: "unknown" } : {}),
        // Shown for its own option. The buyer asked for something it does not confirm.
        ...(lead && !candidate && unconfirmedRequest(query, product, lead) ? { requested_option_confirmed: false } : {}),
        ...(choice ? {
          [optionProof]: Object.freeze({ number: optionNumber(choice), url: productUrl,
            tracked: choice.source_id ?? choice.id, host: merchant_domain }),
          matched_shopify_variant_id: choice.source_id ?? choice.id,
        } : {}),
        ...(lead ? { ...attributionOf(lead.url),
          ...attributionOf(lead.source_id ?? lead.id) } : {}),
        ...(coherent && observedListing(product) ? { [optionReads]: Object.freeze({
          sole: product.variants.length === 1 && confirmsOption(coverage, product),
          options: Object.freeze(shown.map(v => Object.freeze({
            number: optionNumber({ id: v.shopify_variant_id?.split("?")[0] }), url: v.product_url, tracked: v.shopify_variant_id }))),
        }) } : {}),
        catalog_list_price: listPriceOf(lead),
        catalog_available: availableOf(lead),
        catalog_variants: shown,
        ...(leftOut.length ? { options_outside_limits: leftOut } : {}),
        observed_at: observedAt,
        price_is_informational: true,
      };
      if (compare && coherent && observedListing(product)) {
        try { discovery?.observe(row, product, shownVariants); } catch { /* keep provider order */ }
        try { observeRankOptions(row, shownVariants, query, product, coverage === "complete"); } catch { /* keep the original listing */ }
      }
      items.push(row);
    }
  }
  return items;
}

// --- dedupe and attach ---------------------------------------------------------------------------------------------

// Fields of our own rows that name a page. Images, media and tracking links do not.
const PAGE_KEY_RE = /(?:^|_)(?:url|link)$/i;
const NOT_A_PAGE_KEY_RE = /image|media|img|thumb|logo|icon|affiliate|tracking|redirect|profile/i;
const PRODUCTS_SEGMENT_RE = /\/products\/([^/]+)\/?$/i;

/**
 * A product page's identity for the dedupe: the host (lower case, www. folded) and the path (lower case, no trailing
 * slash; a Shopify `/products/<handle>` path reduced to that, so a collection or locale prefix still matches). Null
 * when it is not an http(s) URL.
 */
export function pageKeyOf(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return null;
  let u;
  try { u = new URL(value); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  if (!host) return null;
  let path = u.pathname.toLowerCase();
  const m = PRODUCTS_SEGMENT_RE.exec(path);
  path = m ? `/products/${m[1]}` : path.replace(/\/+$/, "");
  return `${host}${path}`;
}

/** The page keys our own rows name (bounded walk, read only). */
export function ownPageKeys(rows) {
  const out = new Set();
  const seen = new Set();
  const walk = (x, depth) => {
    if (depth > 6 || x === null || typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    if (Array.isArray(x)) { for (const v of x.slice(0, 200)) walk(v, depth + 1); return; }
    for (const [k, v] of Object.entries(x)) {
      if (typeof v === "string") {
        if (PAGE_KEY_RE.test(k) && !NOT_A_PAGE_KEY_RE.test(k)) {
          const key = pageKeyOf(v);
          if (key) out.add(key);
        }
      } else if (v && typeof v === "object") {
        walk(v, depth + 1);
      }
    }
  };
  try { walk(rows, 0); } catch { /* a partial set is still a set */ }
  return out;
}

/** An answer catalog items may stand beside: a product list (an empty one included), not a failure. */
const ACCESS_FAILURES = new Set(["CATALOG_ACCESS_DENIED", "CATALOG_AUTH_UNAVAILABLE", "CATALOG_BUSY"]);
function takesCatalogItems(value) {
  return isObj(value) && Array.isArray(value.products)
    && ((value.success !== false && value.status !== "error") || isOrdinaryMiss(value))
    && !(isObj(value.ucp) && value.ucp.status === "error") && !(CATALOG_RESULTS_FIELD in value) && !(CATALOG_NOTE_FIELD in value);
}

/** What an empty page of ours says once catalog items stand beside it. A page with products keeps its own words. */
function besideItems(value) {
  if (value.products.length) return {};
  const said = REPLIES.filter((k) => text(value[k]));
  const message = isObj(value.assistant_message) && text(value.assistant_message.content); // { role, content }
  return { ...(isOrdinaryMiss(value) ? { status: "success", success: true } : {}),
    ...Object.fromEntries(said.map((k) => [k, OWN_PAGE_EMPTY])),
    ...(message ? { assistant_message: { ...value.assistant_message, content: OWN_PAGE_EMPTY } } : {}) };
}

/**
 * The answer with the catalog items in their OWN top-level array (CATALOG_RESULTS_FIELD) and one note
 * (CATALOG_NOTE_FIELD), as a NEW object whose `products` (and every other member) is the inner answer's own: never
 * written, never copied. A page our rows already name, or one an earlier item named, is dropped; at most
 * `max` are kept. An answer that is not a product list is returned as it is.
 * When our own page is empty its message ("I couldn't find enough ...") would deny the items beside it, so it says where
 * they are instead, and our beauty search's plain miss is no longer marked failed. Its question to the buyer stays.
 * @returns {{ value: any, appended: number, duplicates: number, listed: boolean }}
 */
export function withCatalogItems(value, items, { deferDedupe = false, max = SERVE_MAX_ITEMS, bothLists = false, translated = false } = {}) {
  const listed = takesCatalogItems(value);
  if (!listed || !Array.isArray(items) || items.length === 0) return { value, appended: 0, duplicates: 0, listed };
  // On the listed recall path the broker sees both arrays, including variant ids and catalog attribution.
  if (deferDedupe) {
    const selected = items.slice(0, max);
    return { value: { ...value, [CATALOG_RESULTS_FIELD]: selected, [CATALOG_NOTE_FIELD]: HOW_TO_BUY },
      appended: selected.length, duplicates: 0, listed };
  }
  const seen = ownPageKeys(value.products);
  const kept = [];
  let duplicates = 0;
  for (const item of items) {
    if (kept.length >= max) break;
    // A variant-only group still has a page identity for dedupe, never a default link.
    const key = pageKeyOf(item?.product_url ?? item?.catalog_variants?.[0]?.product_url);
    if (!key || seen.has(key)) { duplicates += 1; continue; }
    seen.add(key);
    kept.push(item);
  }
  if (kept.length === 0) return { value, appended: 0, duplicates, listed };
  const note = [translated ? MALAY_NOTE : "", bothLists && value.products.length ? BOTH_LISTS : "", HOW_TO_BUY, kept.some(item => item?.options_outside_limits) ? LEFT_OUT : ""]
    .filter(Boolean).join(" ");
  return { value: { ...value, ...besideItems(value), [CATALOG_RESULTS_FIELD]: kept, [CATALOG_NOTE_FIELD]: note },
    appended: kept.length, duplicates, listed };
}

// --- the catalog instead of our own list ---------------------------------------------------------------------------

const nameWords = (v) => String(v ?? "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

/** Did the buyer type the whole name of this listing, with or without its brand, and nothing else? */
function isNamedBy(query, row) {
  const asked = nameWords(query);
  const brand = nameWords(row?.brand ?? row?.vendor);
  const title = nameWords(row?.title ?? row?.name);
  return title.length > 1 && title.every((w) => asked.includes(w) || brand.includes(w))
    && asked.every((w) => title.includes(w) || brand.includes(w)) && title.some((w) => asked.includes(w) && !brand.includes(w));
}

// All that stays of an answer whose list is left out: who answered, for which market, which page. An allowlist, because
// every other member (a question, a reason, a safety note, "X is the current lead") is about that list.
const WITHOUT_OWN_LIST = ["contract", "trace_id", "market", "market_assumed", "request_context", "page", "page_size", "ucp"];
const METADATA_WITHOUT_OWN_LIST = ["market", "request_id"];
const REPLIES = ["reply", "assistant_text", "assistant_message"];
const only = (value, keys) => Object.fromEntries(keys.filter((k) => k in value).map((k) => [k, value[k]]));

/** Our answer without its own list and what was said about it, but for a listing the buyer named. A new object. */
export function ownListLeftOut(value, query) {
  const products = value.products.filter((row) => isNamedBy(query, row));
  return {
    ...only(value, WITHOUT_OWN_LIST), products,
    ...("status" in value ? { status: "success" } : {}), ...("success" in value ? { success: true } : {}),
    ...(Array.isArray(value.results) ? { results: products } : {}),
    ...("total" in value ? { total: products.length } : {}), ...("has_more" in value ? { has_more: false } : {}),
    // An empty page says where the products are (besideItems).
    ...(products.length ? {} : only(value, REPLIES)),
    ...(Array.isArray(value.messages) ? { messages: value.messages.filter((m) => !String(m?.path || "").startsWith("$.products")) } : {}),
    ...(isObj(value.metadata) ? { metadata: only(value.metadata, METADATA_WITHOUT_OWN_LIST) } : {}),
  };
}

// --- our own search did not finish -----------------------------------------------------------------------------------

const unfinished = new WeakMap(); // an answer that stands in for a failed search of ours -> that failure

/** The failure an answer of this view stands in for (the original error, or the original answer); undefined otherwise. */
export const failureBehind = (value) => (isObj(value) ? unfinished.get(value) : undefined);

/**
 * Did our own search fail because the product lookup ran out of time? Only CATALOG_SEARCH_TIMEOUT says so. Not
 * CATALOG_BUSY: the backend answers it when it could not look up the caller's access, the gateway when a source is
 * overloaded, and here the two look the same. Not MERCHANT_UNAVAILABLE, also when our request ran into its deadline:
 * the backend said nothing, so access is not confirmed. No other source answers for either
 * (docs/catalog-access-and-hosted-search.md, "Failure diagnosis").
 */
export function timedOut(failure) {
  return failure instanceof PivotaCommerceError ? failure.code === "CATALOG_SEARCH_TIMEOUT"
    : !(failure instanceof Error) && ranOutOfTime(failure);
}

/** The page that stands in for our own when it could not be read: no rows, no total, no page count, and says why. */
function failedPage(dialect) {
  if (dialect === "ucp") return {
    ucp: { version: UCP_RESPONSE_VERSION, status: "success" }, products: [],
    messages: [{ type: "warning", code: "products.search_incomplete", path: "$.products", content: OWN_SEARCH_UNFINISHED, content_type: "plain" }],
  };
  return { status: "success", success: true, products: [], message: OWN_SEARCH_UNFINISHED, retriable: true,
    metadata: { partial: true, external_seed_incomplete: true, external_seed_skip_reason: "query_timeout" } };
}

// --- the serve step ------------------------------------------------------------------------------------------------

const ERROR_REASONS = Object.freeze({
  SHOPIFY_CATALOG_RATE_LIMITED: "rate_limited",
  SHOPIFY_CATALOG_UNAUTHORIZED: "unauthorized",
  SHOPIFY_CATALOG_UNAVAILABLE: "unavailable",
  INVALID_ARGUMENTS: "invalid_arguments",
});
const BREAKER_REASONS = Object.freeze(new Set(["timeout", "rate_limited", "unauthorized", "unavailable", "error"]));

/**
 * How long a page of ours without products may wait for the catalog, in ms from the call's start. 0 (unset, not a whole
 * number, not longer than the usual deadline, or past EMPTY_PAGE_WAIT_MAX_MS): every page keeps the usual deadline.
 */
export function emptyPageWaitMs(env, deadlineMs = SERVE_DEADLINE_MS, flag = EMPTY_PAGE_WAIT_FLAG) {
  const raw = String(env?.[flag] ?? "").trim();
  const ms = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  return ms > deadlineMs && ms <= EMPTY_PAGE_WAIT_MAX_MS ? ms : 0;
}

/** The same for a page of ours with products (PAGE_WAIT_FLAG). An empty page waits as long at least. */
const pageWaitMs = (env, deadlineMs) => emptyPageWaitMs(env, deadlineMs, PAGE_WAIT_FLAG);

/** How many catalog products one answer asks for and carries. SERVE_MAX_ITEMS unless the setting is a whole number from 1 to 20. */
export function maxItemsOf(env) {
  const raw = String(env?.[MAX_ITEMS_FLAG] ?? "").trim();
  const max = /^\d{1,2}$/.test(raw) ? Number(raw) : 0;
  return max >= 1 && max <= MAX_ITEMS_CEILING ? max : SERVE_MAX_ITEMS;
}

// The trial may change words on the existing Shopify read only. It cannot make
// an ineligible request eligible, remove a restriction or supply option proof.
function malayLookup(p, args, envOf, activeCatalogTesterId) {
  if (!p.hostedAgentId || !activeCatalogTesterId || envOf()[MALAY_FLAG] !== p.agentId ||
      p.dialect !== "mcp" || p.market !== "SG" || p.currency !== "SGD" || p.limits || p.narrowedBy || p.sgAlternatives ||
      !/^[Ss][Gg]$/.test(args.market) || (args.page !== undefined && args.page !== 1) ||
      (args.page_size !== undefined && (!Number.isInteger(args.page_size) || args.page_size < 1 || args.page_size > 50)) ||
      args.query !== p.query || p.query !== p.choiceQuery || !queryOnlySourcesAllowed(args, "mcp")) return null;
  const id = p.agentId;
  const active = () => {
    try {
      const env = envOf();
      return env[MALAY_FLAG] === id && hostedTesterListed(env, id) && activeCatalogTesterId() === id &&
        [SERVE_AGENTS_FLAG, REPLACES_OWN_FLAG, "MCP_FEDERATED_DISCOVERY_AGENT_IDS", "RECALL_SERVE_AGENT_IDS"]
          .every(key => !String(env[key] || "").split(",").some(v => v.trim() === id));
    } catch { return false; }
  };
  const clean = text => {
    const checked = prepareShopifyQuery(text);
    return checked?.text === text && !checked.redactions && hostedQuery(text)?.text === text;
  };
  if (!active() || !clean(p.query)) return null;
  const query = malay.renderSgMalayQuery(p.query);
  if (!query || query.length > queryLengthLimit.resolveSearchQueryMaxChars() ||
      !clean(query) || !hasProductWords(query) || !queryOnlySourcesAllowed({ query }, "mcp")) return null;
  return { query, active };
}

/**
 * One process's serve step. `search` is the catalog client's search ({ query, market, currency, limit, signal } ->
 * products). `env`, `now`, `deadlineMs` and `maxInFlight` are injectable for tests.
 */
export function createGlobalCatalogServe({
  search, env, now = Date.now, log, deadlineMs = SERVE_DEADLINE_MS, maxInFlight = SERVE_MAX_IN_FLIGHT, queryWithheld, getHostedReader, shadowOff,
  sharedBudget: injectedSharedBudget,
} = {}) {
  const envOf = () => (typeof env === "function" ? env() : env) || process.env;
  const sharedBudgetOn = (currentEnv) => currentEnv?.[SHARED_BUDGET_FLAG] === "1";
  const resolveSharedBudget = () =>
    (typeof injectedSharedBudget === "function" ? injectedSharedBudget() : injectedSharedBudget) || null;
  const storeEnabled = () => envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ === "1" && typeof getHostedReader === "function";
  const koreanEnabled = () => envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_KOREAN === "1";
  const languages = () => ({ korean: koreanEnabled(),
    chinese: envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_CHINESE === "1",
    japanese: envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_JAPANESE === "1" });
  const transactionEnabled = () => envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_TRANSACTION === "1";
  // Keep the stricter privacy screen whenever rank is configured. The
  // separate per-call scope is required for any actual ranking behavior.
  const beginRank = () => beginHostedRank(envOf, now);
  // Separate experiments. Neither flag grants search access, extends the
  // original approval, or enables a merchant read or second supplier request.
  const wordingEnabled = () => envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_QUERY_GUIDE === "1" &&
    Object.values(languages()).every(Boolean);
  const answerEnabled = () => envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_ANSWER_RANK === "1" && Object.values(languages()).every(Boolean) &&
    envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_DISCOVERY_RANK === "1" &&
    envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ !== "1" && !transactionEnabled();
  const rankEnabled = () => envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK === "1";
  const primaryEnabled = () => rankEnabled() && envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_PRIMARY_TITLE === "1" &&
    envOf().SEARCH_PRIMARY_TITLE_EVIDENCE !== "1" && envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ !== "1" &&
    !transactionEnabled();
  let inFlight = 0;
  // A rejected filter must never open the standard breaker. Keep one concurrency cap and respect provider-wide 429s.
  const standard = { failures: 0, openUntilMs: 0 };
  const alternatives = { failures: 0, openUntilMs: 0 };

  const warn = (fields, msg) => { try { if (log && typeof log.warn === "function") log.warn(fields, msg); } catch { /* nothing */ } };
  const info = (fields, msg) => { try { if (log && typeof log.info === "function") log.info(fields, msg); } catch { /* nothing */ } };
  const line = (plan, fields) => info({
    event: EVENT, agent_id: plan.agentId, dialect: plan.dialect, catalog_items: 0, appended: 0, duplicates: 0,
    ...(plan.sgAlternatives ? { sg_alternatives: true } : {}),
    latency_ms: null, ...(plan.narrowedBy ? { narrowed_by: plan.narrowedBy } : {}),
    ...(plan.malay ? { sg_malay_rendered: true } : {}), ...fields,
  }, "shopify global catalog serve");

  function noteOutcome(reason, breaker) {
    if (reason === "ok") { breaker.failures = 0; return; }
    if (!BREAKER_REASONS.has(reason)) return;
    breaker.failures += 1;
    if (reason === "rate_limited" || breaker.failures >= SERVE_BREAKER_FAILURES) {
      breaker.openUntilMs = now() + SERVE_BREAKER_OPEN_MS;
      breaker.failures = 0;
    }
  }

  function listedAgent({ agentId, hostedAgentId, synthetic, dialect }) {
    const env = envOf();
    const ids = serveAgentIds(env, { warn });
    if (!ids.size && !env[HOSTED_AGENTS_FLAG]) return null;
    const id = agentId?.();
    if (!id || synthetic?.() === true) return null;
    if (dialect === "mcp" && hostedTesterListed(env, id) && hostedAgentId?.() === id) {
      return { id, hostedAgentId };
    }
    return ids.has(id) ? { id } : null;
  }

  function guidanceAllowed(value) {
    return primaryAllowsSupplement(value, { requireCompleteRead: true }) && !value.safety && cleanSearch(value);
  }

  function cleanSearch(value) {
    const m = value.metadata;
    return !value.empty_reason && !value.retriable && !value.degraded &&
      !m?.rows_withheld && !m?.serving_currency_guard?.dropped_count && !m?.proxy_search_fallback?.applied &&
      ![value, value.pagination, m, m?.pagination, m?.route_health, m?.proxy_search_fallback, m?.search_decision]
        .some(f => f?.rows_withheld || f?.market_assumed || f?.serving_currency_guard?.dropped_count ||
          [f?.market, f?.market_country, f?.address_country].some(country =>
            country != null && (typeof country !== "string" || !/^us$/i.test(country))) ||
          (f?.page != null && f.page !== 1) || (f?.offset != null && f.offset !== 0) ||
          f?.fallback_triggered || f?.fallback_attempted || f?.fallback_adopted ||
          f?.upstream_error_code || f?.upstream_timeout || f?.upstream_degraded);
  }

  function canGuide(identity, { accuracy = false, expectedId } = {}) {
    if (accuracy && !envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID) return false;
    const listed = listedAgent(identity);
    if (!listed?.hostedAgentId || queryWithheld?.()) return false;
    if (!accuracy) return true;
    return (!expectedId || listed.id === expectedId) && identity.activeTester?.() === listed.id &&
      accuracyEnabled(envOf(), listed.id);
  }

  function sgEnabled(id) {
    const env = envOf();
    const listed = raw => typeof raw === "string" && raw.split(",").some(s => s.trim() === id);
    return env[SG_FLAG] === id && hostedTesterListed(env, id)
      && !listed(env.MCP_FEDERATED_DISCOVERY_AGENT_IDS) && !listed(env.RECALL_SERVE_AGENT_IDS)
      && shadowOff?.() === true;
  }

  function canOfferSG(identity) {
    if (!envOf()[SG_FLAG]) return false;
    const listed = listedAgent(identity);
    return Boolean(listed?.hostedAgentId && sgEnabled(listed.id) && !queryWithheld?.());
  }

  function plan({ toolName, toolArgs, dialect, agentId, hostedAgentId, synthetic, sgAlternatives = false, activeCatalogTesterId }) {
    if (toolName !== SERVED_TOOL) return null;
    const listed = listedAgent({ agentId, hostedAgentId, synthetic, dialect });
    if (!listed) return null;
    const { id } = listed;
    if (sgAlternatives && (!listed.hostedAgentId || !sgEnabled(id) ||
        typeof toolArgs.market !== "string" || !/^[Ss][Gg]$/.test(toolArgs.market.trim()) ||
        (toolArgs.page !== undefined && toolArgs.page !== 1) ||
        (toolArgs.page_size !== undefined && (!Number.isInteger(toolArgs.page_size) || toolArgs.page_size < 1 || toolArgs.page_size > 50)) ||
        !queryOnlySourcesAllowed(toolArgs, "mcp"))) return null;
    const door = dialect === "ucp" ? "ucp" : "mcp";
    const skip = (reason, fields) => { line({ agentId: id, dialect: door }, { reason, ...fields }); return null; };
    const scoped = () => skip("scoped_search", { narrowed_by: narrowedBy(toolArgs, door) });
    const prepare = listed.hostedAgentId ? hostedQuery : prepareShopifyQuery;
    const category = envOf()[CATEGORY_WORDS_FLAG] === "1" ? categoryAsWords(toolArgs, door, prepare) : null;
    const args = category ? category.args : toolArgs;
    const request = searchRequestOf(args, door);
    if (!request.firstPage) return skip("not_first_page");
    if (typeof queryWithheld === "function" && queryWithheld() === true) return skip("query_withheld");
    // The primary validates length after this parallel read would have started.
    if (listed.hostedAgentId && envOf()[MALAY_FLAG] === id && /^[Ss][Gg]$/.test(request.market) &&
        request.query.trim().length > queryLengthLimit.resolveSearchQueryMaxChars()) return skip("query_too_long");
    // Keep the hosted tester's stricter policy, including its redaction veto.
    const raw = category ? category.query : request.query;
    const own = prepare(request.query);
    const prepared = category ? category.prepared : own;
    if (!own || !prepared) return skip("query_sensitive");
    // The narrower path must pass both hosted redaction and the provider privacy screen.
    if (sgAlternatives && (!prepareShopifyQuery(raw) || raw.normalize("NFKC").length > catalogSearchQuery.MAX_QUERY_LENGTH)) {
      return skip("query_sensitive");
    }
    if (listed.hostedAgentId) {
      const { chinese, japanese } = languages();
      if (chinese || japanese || transactionEnabled()) {
        if (privateRetrievalFields(raw)) return skip("query_sensitive");
      } else if ((koreanEnabled() || rankEnabled()) && koreanPrivateFields(raw)) return skip("query_sensitive");
    }
    if (!hasProductWords(prepared.text)) return skip("query_scrubbed_empty");
    let limits; // undefined: nothing but the query and the market
    if (!queryOnlySourcesAllowed(args, door)) {
      limits = envOf()[SEARCH_LIMITS_FLAG] === "1" ? searchLimitsOf(args, door) : null;
      if (!limits) return scoped();
    }
    const asked = String(request.market || "").trim().toUpperCase();
    const market = asked || DEFAULT_MARKET;
    const currency = /^[A-Z]{2}$/.test(market) ? marketCurrencyOf(market) : null;
    if (!currency || (sgAlternatives && (market !== "SG" || currency !== "SGD"))) return skip("market_unpriced");
    if (limits && !(limits = limitsIn(limits, currency))) return scoped();
    // An option is chosen by the buyer's own words, and only when nothing had to be taken out of them.
    const p = { agentId: id, dialect: door, ...(listed.hostedAgentId ? { hostedAgentId: listed.hostedAgentId } : {}),
      ...(sgAlternatives ? { sgAlternatives: true } : {}),
      query: prepared.text, asked: request.query, market, currency, limits,
      ...(limits || category ? { narrowedBy: narrowedBy(toolArgs, door) } : {}),
      ...(listed.hostedAgentId && envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_MODEL_GUARD === "1" ? { guardModel: true } : {}),
      choiceQuery: !own.redactions && own.text === request.query.trim().replace(/\s+/gu, " ") ? own.text : undefined,
      max: sgAlternatives ? Math.min(maxItemsOf(envOf()), toolArgs.page_size ?? SERVE_MAX_ITEMS) : maxItemsOf(envOf()),
      waitMs: Math.max(emptyPageWaitMs(envOf(), deadlineMs), pageWaitMs(envOf(), deadlineMs)),
      pageMs: pageWaitMs(envOf(), deadlineMs) || deadlineMs, startedAtMs: now() };
    const lookup = malayLookup(p, toolArgs, envOf, activeCatalogTesterId);
    if (lookup) p.malay = lookup;
    return p;
  }

  /** ONE catalog search using the opt-in fleet-wide shared RPS budget and soft circuit-breaker. Never rejects. */
  function startShared(p, breaker) {
    if (p.sgAlternatives && now() < breaker.openUntilMs) return Promise.resolve({ reason: "breaker_open", latencyMs: 0 });
    let budget = null;
    try { budget = resolveSharedBudget(); } catch { return Promise.resolve({ reason: "quota_unavailable", latencyMs: 0 }); }
    if (!budget || typeof budget.reserve !== "function") {
      return Promise.resolve({ reason: "quota_unavailable", latencyMs: 0 });
    }
    let open = false;
    try { open = Boolean(budget.isOpen?.()); } catch { return Promise.resolve({ reason: "quota_unavailable", latencyMs: 0 }); }
    if (open) return Promise.resolve({ reason: "breaker_open", latencyMs: 0 });
    if (inFlight >= maxInFlight) return Promise.resolve({ reason: "in_flight_cap", latencyMs: 0 });
    if (typeof search !== "function") return Promise.resolve({ reason: "no_client", latencyMs: 0 });
    if (p.malay && !mayServe(p)) return Promise.resolve({ reason: "query_withheld", latencyMs: 0 });
    inFlight += 1;
    const controller = new AbortController();
    let settled = false;
    let reserved = false;
    let timer;
    const remaining = () => (p.waitMs || deadlineMs) - (now() - p.startedAtMs);
    const authorized = () => {
      try { return sharedBudgetOn(envOf()) && mayServe(p) && (!p.nameRecovery || p.nameRecovery.allowed()); } catch { return false; }
    };
    const run = (async () => {
      let allowed = false;
      try {
        allowed = await budget.reserve();
      } catch {
        return { reason: "quota_unavailable" };
      }
      // A quota slot is not permission to send. The store lookup can outlast
      // the buyer's grant, the search deadline or a switch to a different route.
      if (settled || remaining() <= 0) return { reason: "timeout" };
      try {
        if (budget.isOpen?.() || (p.sgAlternatives && now() < breaker.openUntilMs)) return { reason: "breaker_open" };
      } catch {
        return { reason: "quota_unavailable" };
      }
      if (allowed !== true) return { reason: "rate_limited" };
      if (!authorized()) return { reason: "query_withheld" };
      reserved = true;
      let call;
      try {
        call = Promise.resolve(search({
          query: p.malay?.query ?? p.query, market: p.market, currency: p.currency, includeBrand: true, includePicture: true, limit: p.max, signal: controller.signal,
          ...(p.sgAlternatives ? { sgAlternatives: true } : {}),
          ...(p.nameRecovery ? { strictDiscovery: true, nameRecovery: p.nameRecovery } : {}),
          ...priceFilterOf(p.limits?.price),
        }));
      } catch (error) {
        call = Promise.reject(error);
      }
      return call.then(
        (products) => {
          // A resolved promise can run before an overdue timer on a busy event loop.
          if (remaining() <= 0) return { reason: "timeout" };
          return authorized() ? { reason: "ok", products } : { reason: "query_withheld" };
        },
        (error) => {
          const status = error && (error.status ?? error.statusCode);
          const reason = ERROR_REASONS[error && error.code] || (status === 429 ? "rate_limited" : "error");
          return { reason, error };
        },
      );
    })();
    run.then(() => { inFlight -= 1; }, () => { inFlight -= 1; });
    const late = new Promise((resolve) => {
      // Not unref'd: a caller is waiting on it (it is cleared as soon as the search answers).
      timer = setTimeout(() => resolve({ reason: "timeout" }), Math.max(0, remaining()));
    });
    return Promise.race([run, late]).then((r) => {
      settled = true;
      clearTimeout(timer);
      if (r.reason === "timeout") { try { controller.abort(); } catch { /* nothing */ } }
      if (reserved && budget) {
        const is429 = r.reason === "rate_limited";
        const retryAfterMs = Number.isFinite(r.error?.retryAfterMs) && r.error.retryAfterMs > 0
          ? r.error.retryAfterMs
          : undefined;
        if (r.reason === "ok") {
          if (p.sgAlternatives) noteOutcome("ok", breaker);
          // An older request may finish after another caller received a 429.
          try { if (!budget.isOpen?.()) budget.recordSuccess(); } catch { /* keep inner answer */ }
        } else if (BREAKER_REASONS.has(r.reason)) {
          if (p.sgAlternatives && !is429) {
            noteOutcome(r.reason, breaker);
          } else {
            try { budget.recordFailure({ status: is429 ? 429 : 503, retryAfterMs }); } catch { /* keep inner answer */ }
          }
        }
      }
      const { error: _error, ...outcome } = r;
      return { ...outcome, latencyMs: Math.max(0, now() - p.startedAtMs) };
    });
  }

  /** ONE catalog search for the plan, bounded by the deadline, or by the empty-page wait when set. Never rejects. */
  function start(p) {
    if (p.sgAlternatives && !mayServe(p)) return Promise.resolve({ reason: "query_withheld", latencyMs: 0 });
    const breaker = p.sgAlternatives ? alternatives : standard;
    if (sharedBudgetOn(envOf())) return startShared(p, breaker);
    if (p.nameRecovery) return Promise.resolve({ reason: "quota_unavailable", latencyMs: 0 });
    if (now() < Math.max(standard.openUntilMs, breaker.openUntilMs)) return Promise.resolve({ reason: "breaker_open", latencyMs: 0 });
    if (inFlight >= maxInFlight) return Promise.resolve({ reason: "in_flight_cap", latencyMs: 0 });
    if (typeof search !== "function") return Promise.resolve({ reason: "no_client", latencyMs: 0 });
    if (p.malay && !mayServe(p)) return Promise.resolve({ reason: "query_withheld", latencyMs: 0 });
    inFlight += 1;
    const controller = new AbortController();
    let call;
    try {
      call = Promise.resolve(search({
        query: p.malay?.query ?? p.query, market: p.market, currency: p.currency, includeBrand: true, includePicture: true, limit: p.max, signal: controller.signal,
        ...(p.sgAlternatives ? { sgAlternatives: true } : {}),
        ...priceFilterOf(p.limits?.price),
      }));
    } catch (error) {
      call = Promise.reject(error);
    }
    const answered = call.then(
      (products) => ({ reason: "ok", products }),
      (error) => ({ reason: ERROR_REASONS[error && error.code] || "error" }),
    );
    answered.then(() => { inFlight -= 1; });
    let timer;
    const late = new Promise((resolve) => {
      // Not unref'd: a caller is waiting on it (it is cleared as soon as the search answers).
      timer = setTimeout(() => resolve({ reason: "timeout" }), Math.max(0, (p.waitMs || deadlineMs) - (now() - p.startedAtMs)));
    });
    return Promise.race([answered, late]).then((r) => {
      clearTimeout(timer);
      if (r.reason === "timeout") { try { controller.abort(); } catch { /* nothing */ } }
      noteOutcome(r.reason, r.reason === "rate_limited" ? standard : breaker);
      return { ...r, latencyMs: Math.max(0, now() - p.startedAtMs) };
    });
  }

  /** The catalog's outcome, as long as THIS page may wait for it. Our own search has ended when this is asked. */
  function outcomeFor(value, p, pending) {
    // An empty page waits as long as the search may run. An answer that takes no items waits no longer than ever.
    const mayWaitMs = !takesCatalogItems(value) ? deadlineMs : value.products.length ? p.pageMs : p.waitMs;
    if (!p.waitMs || mayWaitMs >= p.waitMs) return pending;
    let timer;
    // An outcome already in wins over a timer of 0 ms. The search itself runs on (see BOUNDS).
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ reason: "timeout", latencyMs: Math.max(0, now() - p.startedAtMs) }),
        Math.max(0, mayWaitMs - (now() - p.startedAtMs)));
    });
    return Promise.race([pending, late]).finally(() => clearTimeout(timer));
  }

  const itemsOf = (r, p, compare = false, discovery) => catalogItemsOf(r.products, { discovery, query: p.choiceQuery, market: p.market, compare,
    currency: p.currency, limits: p.limits, observedAt: new Date(now()).toISOString() });
  const mayServe = (p) => !queryWithheld?.() && (!p.malay || p.malay.active()) &&
    (!p.sgAlternatives || (p.hostedAgentId && sgEnabled(p.agentId))) && (p.hostedAgentId
    ? hostedTesterListed(envOf(), p.agentId) && p.hostedAgentId() === p.agentId
    : serveAgentIds(envOf()).has(p.agentId));
  const replacesOwn = (p) => !p.hostedAgentId && String(envOf()[REPLACES_OWN_FLAG] || "").split(",").some((id) => id.trim() === p.agentId);
  const mayStandIn = (failure) => envOf()[BESIDE_FAILED_FLAG] === "1" && timedOut(failure);

  // Apply the price requirement locally, after observing all siblings. Never infer a parent price from a surviving
  // option. The provider's price filter can convert currencies and would change the population under evaluation.
  function finishSG(value, r, p, options) {
    if (!mayServe(p) || options?.deferDedupe || !takesCatalogItems(value)) return value;
    // Even a successful-looking list can have a failed or partial seed read.
    if (!primaryAllowsSupplement(value, { requireCompleteRead: true }) ||
        ACCESS_FAILURES.has(scopedVetoOutcome(value).reason)) return value;
    const items = r.reason === "ok" ? itemsOf(r, { ...p, limits: { price: { min: 1 } } }) : [];
    const merged = withCatalogItems(value, items, { max: p.max });
    // An intact option can still be shown when the client could not read every sibling.
    // With no surviving option the same marker prevents claiming a complete miss.
    const incomplete = Boolean(r.products?.[incompleteCatalog]);
    const reason = r.reason !== "ok" || merged.appended ? r.reason
      : incomplete ? "incomplete" : items.length ? "all_duplicates" : "no_results";
    line(p, { reason, catalog_items: items.length, appended: merged.appended, duplicates: merged.duplicates,
      incomplete_responses: Number(incomplete), latency_ms: r.latencyMs });
    const note = merged.appended ? SG_NOTE : r.reason === "ok" && !incomplete
      ? "The Singapore merchant search returned no additional Shopify alternatives with an SGD price. Other sellers may be available."
      : "The search for Singapore Shopify alternatives could not finish. Availability is unknown.";
    return mayServe(p) ? { ...merged.value, [CATALOG_NOTE_FIELD]: note } : value;
  }

  /** The catalog's items as the answer to a search of ours that failed (failedPage), or null: the failure stands. */
  function standIn(failure, r, p, options) {
    const items = r.reason === "ok" && mayServe(p) ? itemsOf(r, p) : [];
    const merged = withCatalogItems(failedPage(p.dialect), items, { ...options, max: p.max, translated: !!p.malay });
    line(p, { reason: "own_search_failed", catalog_items: items.length, appended: merged.appended,
      duplicates: merged.duplicates, latency_ms: r.latencyMs });
    if (!merged.appended || (p.malay && !mayServe(p))) return null;
    unfinished.set(merged.value, failure);
    return merged.value;
  }

  /** The same for a failure that was thrown. It waits for nothing: the catalog's answer is in already, or it is not used. */
  async function besideError(error, p, pending, options) {
    try {
      if (p.sgAlternatives || (p.hostedAgentId && ACCESS_FAILURES.has(scopedVetoOutcome(error).reason))) return null;
      if (!mayStandIn(error)) return null;
      return standIn(error, await Promise.race([pending, Promise.resolve({ reason: "not_in_yet", latencyMs: null })]), p, options);
    } catch {
      return null;
    }
  }

  /** The inner answer with the catalog items beside its products (a new object), or the inner answer itself. Never throws. */
  async function finish(value, p, pending, options) {
    const primaryReady = p.hostedAgentId ? now() : null;
    let r;
    try { r = await outcomeFor(value, p, pending); } catch { r = { reason: "error", latencyMs: null }; }
    try {
      if (p.sgAlternatives) return finishSG(value, r, p, options);
      // A superficially successful page can still contain a credential failure.
      if (p.hostedAgentId && ACCESS_FAILURES.has(scopedVetoOutcome(value).reason)) return value;
      if (mayStandIn(value)) return standIn(value, r, p, options) || value;
      const joined = p.hostedAgentId ? now() : null;
      const timing = p.hostedAgentId ? {
        primary_ready_ms: Math.max(0, primaryReady - p.startedAtMs),
        extra_wait_ms: Math.max(0, joined - primaryReady),
      } : {};
      if (r.reason !== "ok") { line(p, { reason: r.reason, latency_ms: r.latencyMs, ...timing }); return value; }
      if (!mayServe(p)) return value;
      const guided = () => Boolean(options?.accuracyIdentity && guidanceAllowed(value) &&
        canGuide(options.accuracyIdentity, { accuracy: true, expectedId: p.agentId }));
      const clean = !p.narrowedBy && p.choiceQuery === p.query &&
        value?.success === true && value.status === "success";
      const plainPage = !p.narrowedBy && value?.success === true && value.status === "success" &&
        !value.data && !value.affiliate_catalog_results?.length &&
        !value.metadata?.search_decision?.catalog_match && !value.metadata?.discovery &&
        !value.messages?.length && !value.follow_up_questions?.length;
      const ordinary = clean && plainPage;
      const ranked = () => options?.rank?.() === true;
      const compare = ordinary && ranked() && guided();
      const transaction = compare && options.transaction && transactionEnabled() && options.storeRead && storeEnabled();
      const verified = transaction ? new WeakSet() : null;
      const allowDiscovery = () => compare && ranked() && !options.storeRead && !options.transaction && !options.deferDedupe &&
        !p.limits && !replacesOwn(p) && envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_DISCOVERY_RANK === "1";
      const discovery = allowDiscovery() && !value.metadata?.partial && !value.metadata?.incomplete
        ? discoveryMatches(p.query) : null;
      let wording = "";
      // Both comparisons reuse the supplier evidence on the exact observed
      // product and options. The evidence stays off the wire.
      const allowAnswer = () => options?.answerRank && plainPage && ranked() && guided() && answerEnabled() &&
        !options.storeRead && !options.transaction && !options.deferDedupe && !p.limits && !replacesOwn(p) &&
        cleanSearch(value) &&
        !r.products?.[incompleteCatalog] && !value.partial && !value.incomplete &&
        !value.metadata?.partial && !value.metadata?.incomplete;
      const guarding = () => options?.answerRank && answerEnabled();
      const observer = allowAnswer() ? {
        observe(row, product, variants) {
          options.answerRank.observe(row, product, variants);
          if (options.answerRank.canLead(row, true, p.query)) discovery?.observe(row, product, variants);
        },
      } : discovery;
      const items = itemsOf(r, p, compare || Boolean(observer), observer);
      const beside = { ...options, max: p.max, bothLists: envOf()[BOTH_LISTS_FLAG] === "1", translated: !!p.malay };
      let merged = null;
      if (takesCatalogItems(value) && !beside.deferDedupe && replacesOwn(p)) {
        merged = withCatalogItems(ownListLeftOut(value, p.asked), items, beside);
        if (merged.appended < REPLACES_MIN_ITEMS) merged = null;
      }
      merged ??= withCatalogItems(value, items, beside);
      // Keep an unranked response only when a ranking decision actually
      // changes the output. The original shared page is never mutated.
      let unranked = null;
      let primaryChanged = false;
      let discoveryChanged = false;
      let beforeAnswer = null;
      // A cached tools/list may lack host guidance. Offer a buyer-led translation
      // on a clean US page only. Never start a second search or edit a cache hit.
      if (merged.listed && guided()) {
        const incomplete = Boolean(r.products?.[incompleteCatalog]);
        const offer = !incomplete && clean;
        const translation = rows => ordinary && languageOffer(p.query, options, languages(), rows);
        if (merged.appended) {
          // Reorder only after dedupe, before numbered warnings are built.
          // Exact comparisons and any live read take precedence.
          if (discovery && allowDiscovery() && (!guarding() || (allowAnswer() && !merged.duplicates))) try {
            const rows = merged.value[CATALOG_RESULTS_FIELD];
            const primary = merged.value.products;
            if (!crossSourceNote(p.query, primary, rows)) {
              const result = discovery.compare(primary, rows);
              if (result) {
                unranked = { ...merged.value };
                discoveryChanged = true;
                merged.value[CATALOG_RESULTS_FIELD] = result.ordered;
                wording = result.note;
              }
            }
          } catch { /* optional comparison must preserve the original lists */ }
          merged.value[CATALOG_NOTE_FIELD] = accuracyNote(merged.value[CATALOG_RESULTS_FIELD],
            incomplete, merged.value[CATALOG_NOTE_FIELD], offer && !translation());
          // A partial provider page may contain other intact products. Only
          // those with private observation evidence can reach the reader.
          if (clean && options.storeRead && storeEnabled()) {
            // Spend only the remaining catalog wait. A merchant failure must not
            // erase either list. Re-check the buyer grant after any await.
            const deadline = p.startedAtMs + (value.products.length ? p.pageMs : p.waitMs || deadlineMs);
            const authorized = () => mayServe(p) && canGuide(options.accuracyIdentity, { accuracy: true, expectedId: p.agentId });
            let checked;
            try {
              if (now() < deadline) checked = await checkHostedOptions(merged.value[CATALOG_RESULTS_FIELD],
                { now, deadline, reader: getHostedReader(), allowed: () => storeEnabled() && authorized() &&
                  (!transaction || (ranked() && transactionEnabled())),
                  ...(transaction && transactionEnabled() && ranked()
                    ? { priority: transactionPriority, readTie: canDiversifyRead, verified } : {}) });
            } catch { /* keep the informational answer */ }
            if (!authorized()) return value;
            if (checked && storeEnabled() && (!transaction || ranked()) && now() <= deadline) {
              if (transaction) unranked = { ...merged.value };
              merged.value[CATALOG_RESULTS_FIELD] = checked;
              merged.value[CATALOG_NOTE_FIELD] += " " + STORE_NOTE;
            }
          }
          const advice = translation(merged.value[CATALOG_RESULTS_FIELD]);
          if (advice) merged.value[CATALOG_NOTE_FIELD] += " " + advice;
        } else if (offer && !value.products.length && !r.products.length && !value.results?.length &&
            !value.affiliate_catalog_results?.length && !value.reply && !value.data) {
          merged.value = { ...value, [CATALOG_NOTE_FIELD]: translation() || TRANSLATION_OFFER };
        }
      }
      if (p.guardModel && options?.accuracyIdentity && merged.listed && !p.narrowedBy && p.choiceQuery === p.query &&
          envOf().SHOPIFY_GLOBAL_CATALOG_HOSTED_MODEL_GUARD === "1" && guidanceAllowed(value) &&
          canGuide(options.accuracyIdentity, { accuracy: true, expectedId: p.agentId })) {
        // A local row which won deduplication is the buyer's only copy.
        const pages = merged.duplicates ? ownPageKeys(items) : null;
        merged.value = guardHostedModels(merged.value, p.query,
          row => pages && [...ownPageKeys([row])].some(key => pages.has(key)), deniesCompatibility);
      }
      if (options?.primaryTitle && ordinary && merged.listed && !merged.duplicates &&
          !r.products?.[incompleteCatalog] && !replacesOwn(p) && cleanSearch(value) &&
          ranked() && primaryEnabled() && canGuide(options.accuracyIdentity, { accuracy: true, expectedId: p.agentId })) {
        const ordered = options.primaryTitle.reorder(merged.value);
        if (ordered !== merged.value && canLeadPrimary(ordered.products?.[0], p.query)) {
          unranked ??= merged.value;
          primaryChanged = true;
          merged.value = ordered;
        }
      }
      const ownLeftOut = merged.listed ? value.products.length - merged.value.products.length : 0;
      const reason = !merged.listed ? "answer_not_a_list" : merged.appended > 0 ? "ok" : items.length ? "all_duplicates" : "no_results";
      const appended = merged.appended ? merged.value[CATALOG_RESULTS_FIELD] : [];
      // Positions belong to these final lists. Price observations and primary
      // omissions are complete, and the optional discovery order is final.
      if ((compare || allowAnswer()) && merged.listed && ranked() && guided()) {
        try {
          const hint = !compare ? null : transaction
            ? (storeEnabled() && transactionEnabled() && transactionNote(p.query, merged.value.products, appended, verified))
            : crossSourceNote(p.query, merged.value.products, appended) || wording;
          // Never replace a verified comparison. Preserve an earlier title
          // hint unless a supplier hold or uncertainty could invalidate it.
          const add = note => note ? { ...merged.value,
            [CATALOG_NOTE_FIELD]: [merged.value[CATALOG_NOTE_FIELD], note].filter(Boolean).join(" ") } : merged.value;
          const review = !transaction && appended.length && !merged.duplicates && allowAnswer()
            ? options.answerRank.note(p.query, merged.value.products, appended, { existingHint: Boolean(hint) }) : null;
          // A partial page or a held option must not fall through to an
          // older exact-title instruction when comparison cannot run.
          const veto = !transaction && guarding() && (!allowAnswer() || merged.duplicates ||
            appended.some(row => !options.answerRank.canLead(row, true, p.query)) ||
            merged.value.products.some(row => !options.answerRank.canLead(row, false, p.query)));
          if (review || (hint && !veto)) {
            unranked ??= merged.value;
            // A late opt-out may remove the review but cannot restore a vetoed instruction.
            if (review) beforeAnswer = veto ? merged.value : add(hint);
            merged.value = add(review || hint);
          }
        } catch { /* optional guidance must not cost the search */ }
      }
      if (p.hostedAgentId) timing.projection_ms = Math.max(0, now() - joined);
      // A broker that defers dedupe will still change the list. Only compare a finished projection.
      if (p.hostedAgentId && appended.length && !beside.deferDedupe && envOf()[RELEVANCE_SHADOW_FLAG] === "1") {
        const started = now();
        timing.relevance_shadow = relevanceShadow(p.query, appended);
        timing.relevance_shadow_ms = Math.max(0, now() - started);
      }
      line(p, { reason, catalog_items: items.length, appended: merged.appended, duplicates: merged.duplicates,
        ...timing,
        ...(ownLeftOut ? { own_left_out: ownLeftOut } : {}), bound_leads: appended.filter(item => item[optionProof]).length,
        observed_leads: appended.filter(item => item.observed_shopify_variant_id && item.variant_coverage === "unknown").length,
        incomplete_responses: Number(Boolean(r.products?.[incompleteCatalog])),
        incomplete_causes: incompleteCatalogCounts(r.products), latency_ms: r.latencyMs });
      // Projection and telemetry can cross the deadline too. Recheck
      // search access separately from the narrower ranking approval.
      if (unranked) {
        if (!mayServe(p) || !canGuide(options.accuracyIdentity, { accuracy: true, expectedId: p.agentId })) return value;
        if (!ranked() || (primaryChanged && !primaryEnabled()) || (discoveryChanged && !allowDiscovery()) ||
            (transaction && (!transactionEnabled() || !storeEnabled()))) return unranked;
        if (beforeAnswer && !allowAnswer()) return beforeAnswer;
      }
      return p.malay && !mayServe(p) ? value : merged.value;
    } catch {
      return value;
    }
  }

  function stateForTest() { return { inFlight, ...standard }; }

  return { plan, start, finish, besideError, canGuide, canOfferSG, storeEnabled, koreanEnabled, languages,
    transactionEnabled, beginRank, primaryEnabled, wordingEnabled, answerEnabled, stateForTest };
}

let defaultServe = null;
/** The process's serve step (one in-flight cap and breaker for both doors), built on first use. */
export function defaultGlobalCatalogServe(options = {}) {
  if (!defaultServe) defaultServe = createGlobalCatalogServe(options);
  return defaultServe;
}
/** Tests only: forget the process's serve step. */
export function resetDefaultGlobalCatalogServe() { defaultServe = null; }

/**
 * The door view: a view of a door's tool surface that serves the catalog to listed agents (see the header). For
 * every other call it calls the inner surface and returns its answer as it is; an inner failure is rethrown untouched,
 * except as BESIDE_FAILED_FLAG allows.
 *
 * @param {object} surface  a door's tool surface ({ tools, callTool, ... })
 * @param {{ dialect?: "mcp"|"ucp", serve?: object, search?: Function, log?: object, invokeContext?: () => object,
 *           isSynthetic?: () => boolean, queryWithheld?: () => boolean, shadowOff?: () => boolean, activeCatalogTesterId?: () => string|null,
 *           sharedBudget?: object|Function, beginPrimaryTitle?: (query: string) => object }} options
 */
export function globalCatalogServeSurface(surface, { dialect = "mcp", serve, search, log, invokeContext, isSynthetic, queryWithheld, getHostedReader, shadowOff, activeCatalogTesterId, sharedBudget, beginPrimaryTitle } = {}) {
  if (!surface || typeof surface.callTool !== "function") {
    throw new Error("globalCatalogServeSurface requires a surface with callTool");
  }
  const door = dialect === "ucp" ? "ucp" : "mcp";
  const serveOf = () => serve || defaultGlobalCatalogServe({ search, log, queryWithheld, getHostedReader, shadowOff, sharedBudget });
  const identity = {
    dialect: door,
    agentId: () => servedAgentIdOf(invokeContext?.()),
    activeTester: () => invokeContext?.()?.activeCatalogTesterId?.(),
    hostedAgentId: () => {
      const ctx = invokeContext?.();
      if (door !== "mcp" || ctx?.auth_mode !== "mcp_oauth" || ctx.synthetic || ctx.auth_replayed ||
          ctx.ambiguous_credentials || isSynthetic?.()) return null;
      return servedAgentIdOf(ctx);
    },
    synthetic: () => isSynthetic?.() === true,
  };
  const view = {};
  const descriptors = Object.getOwnPropertyDescriptors(surface);
  delete descriptors.callTool;
  delete descriptors.tools;
  Object.defineProperties(view, descriptors);
  Object.defineProperty(view, "tools", { enumerable: true, get() {
    let tools = surface.tools;
    try {
      if (door === "mcp" && serveOf().canGuide(identity, { accuracy: true })) {
        tools = tools.map(t => {
          if (t.name !== SERVED_TOOL) return t;
          const description = (t.description || "") + ACCURACY_GUIDANCE;
          if (description.length + SEARCH_GUIDANCE.length > 1024) return t;
          const selected = serveOf().languages?.() || {};
          // Some clients keep the tool description but drop field-level
          // instructions. Repeat the first-call guidance only if it fits.
          const korean = " For Korean with known US delivery, set market=US. Search once in English. Put the full model last for parts.";
          const include = selected.korean && description.length + korean.length + SEARCH_GUIDANCE.length <= 1024;
          const guided = { ...t, description: include ? description + korean : description };
          const step = serveOf();
          const approved = step.wordingEnabled?.() && step.beginRank?.();
          if (approved && approved()) {
            const revised = withHostedSearchWording(guided);
            if (revised !== guided && step.wordingEnabled() && approved() &&
                step.canGuide(identity, { accuracy: true })) return revised;
          }
          return describeHostedQuery(guided, selected);
        });
      }
      if (door !== "mcp" || !serveOf().canGuide(identity)) return tools;
      const offerSG = serveOf().canOfferSG?.(identity);
      return tools.map(t => {
        if (t.name !== SERVED_TOOL) return t;
        const guided = { ...t, description: (t.description || "") + SEARCH_GUIDANCE };
        if (!offerSG || !t.inputSchema?.properties) return guided;
        return { ...guided, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties,
          [SG_INPUT]: { type: "boolean", enum: [true], description: SG_GUIDANCE },
        } } };
      });
    } catch { return tools; }
  } });
  Object.defineProperty(view, "callTool", {
    enumerable: true,
    value: async function callTool(toolName, toolArgs, ...rest) {
      let p = null;
      let step = null;
      const sgAlternatives = toolName === SERVED_TOOL && isObj(toolArgs) && Object.hasOwn(toolArgs, SG_INPUT);
      const invalid = () => new ToolValidationError("Singapore alternatives require an eligible first-page SG product search without filters.");
      if (sgAlternatives) {
        if (toolArgs[SG_INPUT] !== true || rest[1]?.searchRows instanceof WeakMap) throw invalid();
        toolArgs = { ...toolArgs };
        delete toolArgs[SG_INPUT];
      }
      try {
        step = serveOf();
        p = step.plan({ toolName, toolArgs, ...identity, sgAlternatives,
          activeCatalogTesterId: rest[1]?.searchRows instanceof WeakMap ? undefined : activeCatalogTesterId });
      } catch {
        p = null;
      }
      if (sgAlternatives && !p?.sgAlternatives) throw invalid();
      if (!p) return surface.callTool(toolName, toolArgs, ...rest);
      const options = { deferDedupe: rest[1]?.searchRows instanceof WeakMap };
      if (p.hostedAgentId && p.market === "US" && typeof toolArgs?.market === "string" &&
          /^us$/i.test(toolArgs.market) && !options.deferDedupe && step.canGuide?.(identity, { accuracy: true, expectedId: p.agentId })) {
        options.accuracyIdentity = identity;
        options.storeRead = step.storeEnabled?.();
        Object.assign(options, step.languages?.());
        options.transaction = step.transactionEnabled?.();
        options.rank = step.beginRank?.();
        // Snapshot eligibility before either provider starts. A late opt-in
        // cannot attach a comparison to an existing request.
        if (options.rank && !p.limits && !p.narrowedBy && (toolArgs.page === undefined || toolArgs.page === 1)) {
          // A full-width comma can change the supplier spelling. It must
          // not hide a hold, or authorize a title, model or option match.
          if (step.answerEnabled?.() && !options.storeRead && !options.transaction &&
              typeof toolArgs.query === "string" && toolArgs.query.replace(/\p{P}/gu, c => c.normalize("NFKC")) === p.query) {
            options.answerRank = beginAnswerComparison();
          }
          if (p.choiceQuery === p.query && toolArgs.query === p.query && step.primaryEnabled?.()) {
            options.primaryTitle = beginPrimaryTitle?.(p.query);
          }
        }
      }
      const pending = step.start(p);
      let value;
      try {
        const read = () => surface.callTool(toolName, toolArgs, ...rest);
        value = await (options.primaryTitle ? options.primaryTitle.read(read) : read());
      } catch (error) {
        const instead = typeof step.besideError === "function" ? await step.besideError(error, p, pending, options) : null;
        if (!instead) throw error;
        return instead;
      }
      return step.finish(value, p, pending, options);
    },
  });
  return Object.freeze(view);
}
