import retailPrivacy from "../../src/services/retailInputPrivacy.js";
// The PUBLIC read-only MCP tool surface — the auth:none tier an app directory (OpenAI Apps SDK) points at.
// A strict subset of the commerce surface: the four discovery/intelligence read tools, no money, nothing
// user-scoped. Anonymous by construction: the session context handed to the commerce surface is ALWAYS
// empty, so no header, token, or model-supplied field can ever bind a buyer identity on this surface, and
// every tool outside the allowlist is refused as unknown BEFORE dispatch — on this surface the commerce
// tools do not exist (they are absent from tools/list, not "forbidden").
//
// get_offers is deliberately NOT on the v1 surface: cross-merchant offers concentrate reseller-sourced
// listings, which the app-directory sourcing policy excludes (docs/openai_apps_v1_plan.md §1, §5).

import { emptySearchReason, isDegradedSearch, isDegradedUpstream } from "./emptySearchReason.js";
import { createCommerceToolSurface, UnknownToolError, ToolValidationError, commerceToolParamsKey, commerceToolMarketAssumed, marketAssumedMember } from "./commerceToolSurface.js";
import { projectPublicReadResult, productSummary, searchPageSize, MAX_SEARCH_RESULTS } from "./publicReadProjection.js";
import priceVerificationFacts from "../../src/observability/priceVerificationFacts.js";
import {
  filterFirstPartyRows,
  isResellerRow,
  resellerHostSet,
  isFirstPartyOnlyEnabled,
} from "./publicReadSourcing.js";
import { createPublicReadCache } from "./publicReadCache.js";
import { cacheHitField, describeUpstreamEnvelope, noteToolCall } from "./toolCallOutcome.js";

export const PUBLIC_READ_TOOL_NAMES = Object.freeze([
  "search_catalog",
  "get_product",
  "get_intel",
  "get_alternatives",
]);

// How many rows to ask upstream for on search, regardless of the caller's page_size, so the post-hoc filters
// have something to backfill from. The projector's own hard ceiling — never more than the public tier could
// already return, and the projector slices back to the caller's page_size.
const PUBLIC_READ_SEARCH_OVERFETCH = MAX_SEARCH_RESULTS;

// Ceiling on rows the chain filter may probe per search (see the truncation note at the call site). Twice the
// over-fetch size, so it is a safety valve rather than a limit reached in normal operation.
const PUBLIC_READ_CHAIN_FILTER_MAX_EXAMINED = MAX_SEARCH_RESULTS * 2;

// A search on this tier shows its first 100 products, on as many pages as the caller likes. A later page is asked for from the top and
// each of its rows is probed (computeTool), so it costs more the later it is: about four first pages at the 100th product. Anyone can
// ask here without signing in, so it ends there.
const PUBLIC_READ_SEARCH_DEPTH = 100;

// How many of the rows this tier can show belong to the pages before this one, in the size the projector shows. 0 for the first page,
// which absent, 1 and anything that is not a page number mean.
function shownBefore(toolArgs) {
  const page = Number.isInteger(toolArgs?.page) && toolArgs.page > 1 ? toolArgs.page : 1;
  return (page - 1) * searchPageSize(toolArgs?.page_size);
}

// QUERY-STRING HYGIENE AT THE TIER BOUNDARY.
//
// Measured on prod 2026-08-20 via this surface: `search_catalog {"query":"makeup remover"}` returned 0
// products while `"makeup remover "` and `"MAKEUP REMOVER"` returned 10 — the same ten. Nothing about the
// shopper's intent differs between those three; the divergence was structural. The result cache below keys
// on the tool arguments, so a trailing space or a capital letter bought a DIFFERENT cache entry, and any
// transient zero pinned to one of them was replayed for the rest of the TTL while its neighbours ran the
// real lane.
//
// Two separate normalizations, deliberately not the same one:
//
//   canonicalizeToolArgs — what is sent UPSTREAM. Trims and collapses runs of whitespace. Leading, trailing
//     and doubled spaces carry no shopper meaning, and the downstream lanes are string-sensitive in places
//     (buildSearchProductsV2Body forwards the query untrimmed), so canonicalizing here is what makes
//     whitespace variants take a byte-identical path. Case is PRESERVED: it reaches lanes this tier does not
//     own, and it is not this boundary's business to decide that "CeraVe" and "cerave" are the same token.
//
//   cacheKeyArgs — what the cache is KEYED on. Additionally lowercases the query, so case variants share one
//     entry instead of racing to populate several. Sharing an entry across case is safe precisely because
//     the measurement above shows the lane answers case-insensitively; the divergence was the cache, not the
//     search.
function canonicalizeQueryText(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

function canonicalizeToolArgs(toolArgs) {
  if (!toolArgs || typeof toolArgs !== "object" || typeof toolArgs.query !== "string") return toolArgs;
  const query = canonicalizeQueryText(toolArgs.query);
  return query === toolArgs.query ? toolArgs : { ...toolArgs, query };
}

// Fold query case for the KEY ONLY. This is NOT a claim that the lane is case-insensitive — the 2026-08-20
// measurement says the opposite: 4 of 8 zero-result queries were rescued ONLY by Title Case, which is
// exactly a case-sensitivity defect in the lane. Folding here masks that defect at the boundary so one
// shopper's capitalisation cannot decide another's results. The lane-side repair is the category-browse
// text union in src/services/canonicalCatalogSearch.js; once that is measured on prod this fold becomes
// belt-and-braces rather than the load-bearing fix.
//
// Everything else about the key comes from `commerceToolParamsKey`, which derives it from the SAME
// allowlist the executor runs on — see its comment for why keying on the caller's raw object was wrong.
function cacheKeyFor(toolName, toolArgs) {
  const src = toolArgs && typeof toolArgs === "object" ? toolArgs : {};
  const folded = typeof src.query === "string"
    ? { ...src, query: canonicalizeQueryText(src.query).toLowerCase() }
    : src;
  return commerceToolParamsKey(toolName, folded);
}

// DID THE LANE ACTUALLY ANSWER?
//
// WHAT THIS CAN AND CANNOT SEE — read before extending. The live capture in
// test/fixtures/live_search_raw.json is the only ground truth we have for this envelope, and its top-level
// keys are {status, success, products, total, page, page_size, reply, metadata, ...}: `status:"success"`,
// `success:true`, and NO `ok` and NO `error` key at all. So:
//
//   * `status` and `success` are the markers this lane really uses; they are checked first and are what
//     actually fires in production.
//   * `ok` / `error` are kept as defensive arms for the other doors that share this executor, which do use
//     them. `error` is checked for TRUTHINESS, not for presence: `error:""` / `error:false` / `error:{}` are
//     not degradation, and treating them as such silently switched caching off for a whole tool.
//
//   * External seed timeouts are marked on search metadata and checked before projection. A different
//     recall leg that times out INSIDE a `success:true` envelope without that signal
//     is invisible here — the lane reports that shape as an ordinary empty result, and its own degradation
//     marker (`canonical_error`) is nested per-lane under metadata.route_debug.<lane>, too fragile to key
//     on from this tier. Such an empty is therefore still labelled `no_match`. The short empty-page TTL
//     above bounds the damage to ~45s rather than an hour, but the NOTE will still read as a clean
//     negative. Closing this properly needs a top-level degradation marker on the search envelope; until
//     one exists, do not invent a deeper heuristic here — an unvalidated guess about metadata shape is how
//     a confident-sounding wrong answer gets built a second time.
// A COMPLETE answer from the lane, but assembled while part of the database could not answer (get_pdp_v2's
// `degraded_reads`, carried through normalizePdpV2ToProductDetail). It is served, never stored: replaying a
// partial product for the normal clock is exactly the cached-degraded failure the gateway marks it to prevent.
// Kept apart from isDegradedUpstream on purpose -- that one also decides the empty-page note, and a partial
// product is not an empty one.
function hasDegradedReads(raw) {
  return Boolean(raw && typeof raw === "object" && Array.isArray(raw.degraded_reads) && raw.degraded_reads.length > 0);
}

// The check itself is isDegradedUpstream in emptySearchReason.js, shared with the native /mcp door.

// HOW LONG AN ANSWER MAY BE PINNED — three tiers, not two.
//
// The cache originally had no store predicate at all, so a zero-product page was kept 10 minutes fresh and
// served stale for up to 60. This tier's own post-hoc filters (first-party sourcing, chain-resolvability)
// can empty a page the upstream filled, and a degraded-but-HTTP-200 envelope empties it without the catalog
// having been consulted. Every one of those rendered as "No products matched this search." — a confident
// factual claim an agent relays to the shopper.
//
// The first fix simply refused to store empties. Review measured the cost of that: with 27-33% of live
// queries currently returning nothing, it removes caching from roughly a third of traffic and hands an
// anonymous caller a free recompute of an 8-15s lane on every request, bounded only by a 60 rpm/IP,
// process-local token bucket. Refusal is the right answer for an answer that is WRONG; it is the wrong
// answer for one that is merely EXPENSIVE TO BE WRONG ABOUT. So:
//
//   degraded          -> never stored. The lane did not answer; there is nothing to keep.
//   empty search page -> stored on a SHORT clock (PUBLIC_READ_EMPTY_TTL_MS, default 45s) with NO stale
//                        window. A false negative now decays in under a minute instead of an hour, while a
//                        flood of identical zero-result queries still collapses onto one lane run. The
//                        stale window is deliberately zero: serving a STALE empty is precisely the
//                        confident-false-negative behaviour this whole change exists to end.
//   fail-open page    -> the SAME short clock as an empty page. The chain filter could not check some rows
//                        (database unavailable) and kept them; the page may advertise ids get_product cannot
//                        resolve, and must not be replayed for the normal clock once the database is back.
//   everything else   -> the normal clock, exactly as before.
function publicReadCachePolicy(computed, { ttlMs, staleMs, emptyTtlMs }) {
  if (!computed || typeof computed !== "object" || computed.cacheable !== true) return null;
  if (computed.emptySearchPage || computed.chainFilterFailedOpen) return { ttlMs: emptyTtlMs, staleMs: emptyTtlMs };
  // DOOR_CACHE_PRICE_FRESHNESS_CAP=on: an answer serving a merchant's price or stock answer is kept only until that
  // answer is 10 min old (priceVerificationFacts.capCachePolicyAtPriceAge). The public answer itself still carries no
  // timestamp; only its clock changes. Off (default): the clocks above exactly.
  if (priceVerificationFacts.doorCachePriceFreshnessCapEnabled() && Number.isFinite(computed.priceEarliestMs)) {
    return priceVerificationFacts.capCachePolicyAtPriceAge({ ttlMs, staleMs }, computed.priceEarliestMs);
  }
  return { ttlMs, staleMs };
}

// Public PDP base for citable URLs, overridable via env so a domain move needs no code change.
const PUBLIC_PDP_BASE =
  (typeof process !== "undefined" && process.env && process.env.PUBLIC_READ_PDP_BASE) ||
  "https://agent.pivota.cc";

// De-marketed, plain-language descriptions for the public app surface (docs/openai_apps_v1_plan.md §4).
// The commerce descriptions carry attribution/marketing tone ("why it stands out", "per Pivota Insights")
// and, for search, a broad-trigger phrasing the review bar prohibits. The public surface presents accurate,
// narrow descriptions instead; the only attribution that survives is a factual "cite the citation URLs".
const PUBLIC_DESCRIPTIONS = Object.freeze({
  search_catalog:
    "Search Pivota's normalized catalog of beauty and skincare products by query, category, or price " +
    "range. Returns product identity, price, availability, key active ingredients, and a canonical Pivota " +
    "URL for each result. Read-only.",
  get_product:
    "Get detail for one product by its Pivota product_id (the id returned by search_catalog): " +
    "description, ingredient list, images, price, availability, and a canonical Pivota URL. Pass " +
    "include:['decision'] to also attach an evidence-graded decision summary when reviewed intelligence " +
    "exists. Read-only.",
  get_intel:
    "Get Pivota's reviewed intelligence for a product: a plain-language summary, who it suits, and " +
    "evidence-graded claims, each with citation URLs (e.g. PubMed). Cite the provided citation URLs when " +
    "repeating these claims. Returns empty when no reviewed intelligence exists rather than guessing. " +
    "Read-only.",
  get_alternatives:
    "Find reviewed alternatives or related products for a given product, with price comparison, tradeoffs, " +
    "and cited evidence. Cheaper look-alikes ('dupes') are returned only when explicitly requested. " +
    "Read-only.",
});

// get_product's public description while the commerce schema declares `market` (it does exactly while the live
// product read is on, UCP_LIVE_PRODUCT_READ). get_offers is not on this tier, so the price rule names no tool. This
// tier replays an answer from its read cache, so a confirmed price is not claimed as current: the sentence states
// how old a replayed answer can be (publicReplayAgePhrase).
function publicGetProductMarketSentences(agePhrase) {
  return (
    " Send `market` (the buyer's country, ISO 3166-1 alpha-2) whenever you know it: Pivota may then confirm the " +
    "price with the merchant for that market, and when it has, `price_check.confirmed_with_merchant` is true (" +
    agePhrase + "). Without it the product is answered for a US buyer, and the answer says so in `market_assumed`. " +
    "A price here is for discovery only: never quote it to a buyer as the final price."
  );
}

const MINUTE_MS = 60 * 1000;
function minutesPhrase(ms) {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE_MS));
  if (minutes === 60) return "an hour";
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
}

// How old the merchant's answer in a confirmed price can be when this tier serves it. A confirmed price is the
// product reader's read of THIS computation (productPriceCheck: price_as_of === live_read.checked_at), give or
// take the reader's lookup memo (request coalescing, 30 s). This tier's cache then replays the whole answer: for
// at most its own clock (the longer of PUBLIC_READ_CACHE_TTL_MS / _STALE_MS) or, with
// DOOR_CACHE_PRICE_FRESHNESS_CAP on, only until that price answer is 10 min old (publicReadCachePolicy). So "about"
// covers the memo, and the bound is the cache's when the cap is off. With the cache disabled nothing is replayed,
// but the memo can still hand this request an answer read up to 30 s before it, so the bound is about a minute,
// never "this request". Read at construction, like the cache's own clocks: an env change reaches it with the
// restart that reaches them.
function publicReplayAgePhrase({ cacheEnabled, cacheTtlMs, cacheStaleMs }) {
  if (!cacheEnabled) return "the merchant answered within about the last minute";
  const replayMs = Math.max(cacheTtlMs, cacheStaleMs);
  const boundMs = priceVerificationFacts.doorCachePriceFreshnessCapEnabled()
    ? Math.min(replayMs, priceVerificationFacts.DOOR_CAP_WINDOW_MS)
    : replayMs;
  return `the merchant's answer may be up to about ${minutesPhrase(boundMs)} old`;
}

// Apply the public presentation to a read tool: the de-marketed description, and — for get_product only —
// relax the schema so it resolves by the single public sig id alone (the backend product cache matches by
// product_id when merchant_id is absent; routes/agent_shop_gateway.py _load_product_by_id). Annotations are
// inherited unchanged from the commerce definition (readOnlyHint:true, openWorldHint:false on all four).
function publicPresentation(tool, { agePhrase }) {
  const next = { ...tool };
  if (PUBLIC_DESCRIPTIONS[tool.name]) next.description = PUBLIC_DESCRIPTIONS[tool.name];
  if (tool.name === "get_product" && tool.inputSchema) {
    next.inputSchema = { ...tool.inputSchema, required: ["product_id"] };
    if (tool.inputSchema.properties && tool.inputSchema.properties.market) next.description += publicGetProductMarketSentences(agePhrase);
  }
  return next;
}

/**
 * Build the public read surface over an already-composed canonical executor (the SAME shared executor the
 * commerce /mcp door uses — one kernel, never a second).
 * @param {{ execute: (opId:string, params:object, ctx:object)=>Promise<any> }} executor
 * @param {{ log?: object }} [opts]
 * @returns {{ tools: Array<{name,description,inputSchema}>, callTool: Function, isPublicReadTool: Function }}
 */
export function createPublicReadToolSurface(executor, { log, filterChainResolvableRows } = {}) {
  // cache:false — this tier caches the PROJECTED result itself (below). Letting the commerce surface cache
  // underneath as well would put this tier's own documented kill switch (PUBLIC_READ_CACHE_ENABLED=0)
  // behind a second, differently-named one, stack two staleness windows, and hold the fat unprojected
  // payload in memory for no extra hit rate.
  const commerce = createCommerceToolSurface(executor, { log, cache: false });

  // Projected-result cache (TTL + stale-while-revalidate): the mainline multi-merchant search costs ~8–15s
  // per cold query (sequential recall legs — a search-perf workstream of its own); the public tier serves
  // deterministic, slowly-changing catalog reads, so cached/popular queries answer in <100ms while cold
  // queries keep the honest full cost. Caches ONLY successful projected values (≤ ~25KB each). Disable via
  // PUBLIC_READ_CACHE_ENABLED=0; tune PUBLIC_READ_CACHE_TTL_MS / PUBLIC_READ_CACHE_STALE_MS /
  // PUBLIC_READ_CACHE_MAX. (Read before the tools: get_product's description states the replay bound.)
  const env = (typeof process !== "undefined" && process.env) || {};
  const cacheEnabled = !["0", "false", "off", "no"].includes(String(env.PUBLIC_READ_CACHE_ENABLED ?? "").trim().toLowerCase() || "on");
  const cacheTtlMs = Number(env.PUBLIC_READ_CACHE_TTL_MS) > 0 ? Number(env.PUBLIC_READ_CACHE_TTL_MS) : 10 * 60 * 1000;
  const cacheStaleMs = Number(env.PUBLIC_READ_CACHE_STALE_MS) > 0 ? Number(env.PUBLIC_READ_CACHE_STALE_MS) : 60 * 60 * 1000;

  const agePhrase = publicReplayAgePhrase({ cacheEnabled, cacheTtlMs, cacheStaleMs });
  const tools = commerce.tools
    .filter((tool) => PUBLIC_READ_TOOL_NAMES.includes(tool.name))
    .map((tool) => publicPresentation({ ...tool }, { agePhrase }));
  if (tools.length !== PUBLIC_READ_TOOL_NAMES.length) {
    // Fail loud at construction: a missing read tool means the canonical contract changed under us and the
    // public app would silently lose capability.
    throw new Error("public read surface: expected read tools missing from the commerce surface");
  }

  const logger = log && typeof log.info === "function" ? log : null;
  const extraHostsCsv =
    (typeof process !== "undefined" && process.env && process.env.PUBLIC_READ_RESELLER_HOSTS) || "";
  // Short clock for empty search pages. Long enough to collapse a burst onto one lane run, short enough
  // that a false negative cannot outlive the shopper's session.
  const emptyTtlMs = Number(env.PUBLIC_READ_EMPTY_TTL_MS) > 0 ? Number(env.PUBLIC_READ_EMPTY_TTL_MS) : 45 * 1000;
  const cache = cacheEnabled
    ? createPublicReadCache({
        ttlMs: cacheTtlMs,
        staleMs: cacheStaleMs,
        maxEntries: Number(env.PUBLIC_READ_CACHE_MAX) > 0 ? Number(env.PUBLIC_READ_CACHE_MAX) : 300,
        cachePolicy: (computed) => publicReadCachePolicy(computed, { ttlMs: cacheTtlMs, staleMs: cacheStaleMs, emptyTtlMs }),
        onRevalidateError: () => {
          if (logger) logger.warn({}, "public_read cache revalidation failed (stale kept)");
        },
      })
    : null;

  // `options.observe` (optional) receives measurement fields for the gateway's tools/call completion line: the
  // cache branch that answered and the upstream envelope's lane/degradation markers. The markers are captured
  // at compute time and travel WITH the cached entry, so a cache hit reports the lane that produced the answer
  // it replays. The session context is ignored on this tier by construction (see computeTool).
  async function callTool(toolName, toolArgs = {}, _sessionContext = {}, options = {}) {
    if (!PUBLIC_READ_TOOL_NAMES.includes(toolName)) {
      throw new UnknownToolError(toolName);
    }
    const observe = options && typeof options.observe === "function" ? options.observe : null;
    if (retailPrivacy.privateRetailArgs(toolName, toolArgs)) {
      throw new ToolValidationError("Send only product details. Omit personal and itinerary information.");
    }
    const args = canonicalizeToolArgs(toolArgs);
    const computed = cache
      ? await cache.getOrCompute(cacheKeyFor(toolName, args), () => computeTool(toolName, args), {
          onState: (state) => noteToolCall(observe, () => cacheHitField(state)),
        })
      : await computeTool(toolName, args);
    noteToolCall(observe, () => computed.observed);
    // The price facts of what this tier served, computed with the answer and replayed with it from the cache
    // (gateway price_verification_served line; null unless PRICE_VERIFICATION_LOG). Not recomputed at replay:
    // that needs the raw upstream rows, which the cache does not keep. So an entry computed while the flag was
    // off replays with no line until it is recomputed (at most PUBLIC_READ_CACHE_STALE_MS after the flip).
    noteToolCall(observe, () => computed.priceFacts || null);
    // A read that named no market was answered as US (decision D-10) and says so. Added per call, AFTER this tier's
    // cache, never into it: the key is commerceToolParamsKey, under which a no-market and a declared-US get_product
    // are still one entry (a search is not: its assumed params carry `market_assumed`, so the keys differ).
    if (commerceToolMarketAssumed(toolName, args)) {
      noteToolCall(observe, { market_assumed: true });
      if (computed.value && typeof computed.value === "object" && !Array.isArray(computed.value)) {
        return { ...computed.value, market_assumed: marketAssumedMember() };
      }
    }
    return computed.value;
  }

  // The price facts of the rows THIS tier serves: after its filters, aligned to the projected page (the
  // projector keeps a row only when it summarizes, then slices), and a price the projection withholds
  // (commerce verification required, untrusted price) is not a served price. Log only; never throws.
  function publicPriceFacts(toolName, raw, value) {
    try {
      // Off: not even the alignment pass (productSummary per raw row) runs.
      if (!priceVerificationFacts.priceVerificationLogEnabled()) return null;
      if (toolName === "search_catalog") {
        const served = value && Array.isArray(value.products) ? value.products : [];
        const rows = (raw && Array.isArray(raw.products) ? raw.products : [])
          .filter((p) => productSummary(p, PUBLIC_PDP_BASE))
          .slice(0, served.length);
        const out = priceVerificationFacts.priceFactsOf(toolName, { ...raw, products: rows });
        if (out) out.price_facts.items = out.price_facts.items.map((f, i) => (served[i] && served[i].price != null ? f : { ...f, priced: false }));
        return out;
      }
      if (toolName === "get_product") {
        const out = priceVerificationFacts.priceFactsOf(toolName, raw);
        if (out && !(value && value.price != null)) out.price_facts.items = out.price_facts.items.map((f) => ({ ...f, priced: false }));
        return out;
      }
    } catch {
      // measurement only
    }
    return null;
  }

  async function computeTool(toolName, toolArgs) {
    // Empty verified-session context: read ops are requiresUserRef:false and run anonymously; identity
    // fields in toolArgs are already allowlist-stripped by the commerce surface.
    //
    // OVER-FETCH for search: both post-hoc filters below (sourcing, chain-resolvability) drop rows AFTER the
    // upstream has already trimmed to the requested page size, so filtering alone would shrink the page
    // instead of backfilling it — on prod, "serum" holds 9 dead rows in its top 10 but 11 resolvable ones in
    // its top 20. Asking upstream for the projector's hard ceiling and letting the projector slice back down
    // to the caller's page_size turns those drops into backfill. Bounded by MAX_SEARCH_RESULTS, so this can
    // never ask for more than the public tier was already allowed to return.
    //
    // EVERY PAGE FROM THE TOP. The first page is filled from the rows below it, by as many as the filters dropped, so where the next
    // one begins is known only by filtering from the top again. Asked by its number, page 2 of 10 would begin at row 11: a product
    // shown to fill page 1 would be shown twice. So a later page asks for the rows of the pages before it as well, and leaves out what
    // those pages showed. One upstream search per page, as before.
    const before = toolName === "search_catalog" ? shownBefore(toolArgs) : 0;
    if (before >= PUBLIC_READ_SEARCH_DEPTH) {
      throw new ToolValidationError(`search_catalog: \`page\` is past the first ${PUBLIC_READ_SEARCH_DEPTH} products, which is as far as a ` +
        "search goes here. Narrow the search instead: name a brand, a kind of product or a price range.");
    }
    const upstreamArgs =
      toolName === "search_catalog"
        ? {
            ...(toolArgs ?? {}),
            ...(before > 0 ? { page: 1 } : {}),
            page_size: before + PUBLIC_READ_SEARCH_OVERFETCH,
          }
        : toolArgs;
    // Said beside the arguments, so that the search treats it as the later page it is: only a first page has its prices read at the stores.
    let raw = await commerce.callTool(toolName, upstreamArgs, {}, before > 0 ? { shownBefore: before } : {});

    // Accounting for the empty-page note (see EMPTY_SEARCH_NOTES in publicReadProjection.js). Captured
    // BEFORE this tier's own filters run, because "the upstream matched rows and we removed them all" and
    // "the upstream matched nothing" are different facts and only the second one licenses the sentence
    // "No products matched this search."
    const upstreamMatchedCount =
      toolName === "search_catalog" && raw && Array.isArray(raw.products) ? raw.products.length : 0;
    const upstreamDegraded = toolName === "search_catalog" ? isDegradedSearch(raw) : isDegradedUpstream(raw);
    const upstreamPartial = hasDegradedReads(raw);
    // Lane + degradation markers for the completion log, read before the projector strips the metadata.
    const observed = describeUpstreamEnvelope(raw);

    // First-party / brand-official sourcing filter (docs/openai_apps_v1_plan.md §5): drop reseller-sourced
    // rows BEFORE projection (the projector strips the destination host the filter needs). ON by default
    // within the public tier; PUBLIC_READ_FIRST_PARTY_ONLY=0 disables. Runs on the raw list-bearing shape.
    if (isFirstPartyOnlyEnabled()) {
      if (toolName === "search_catalog" && raw && Array.isArray(raw.products)) {
        const { kept, droppedCount } = filterFirstPartyRows(raw.products, { extraHostsCsv });
        if (droppedCount > 0) {
          // No silent caps: record what the sourcing policy removed (§5).
          if (logger) logger.info({ tool: toolName, dropped_reseller_rows: droppedCount, kept: kept.length }, "public_read sourcing filter");
          raw = { ...raw, products: kept };
        }
      } else if (toolName === "get_product") {
        // A directly-requested reseller product is not surfaced either (consistent with search).
        const detail = raw && typeof raw === "object" && raw.product && typeof raw.product === "object" ? raw.product : raw;
        if (isResellerRow(detail, resellerHostSet(extraHostsCsv))) {
          if (logger) logger.info({ tool: toolName }, "public_read sourcing filter: reseller product withheld");
          // A withheld reseller product is a deterministic policy verdict, not a lane failure: cacheable.
          return { value: { note: "Product not found." }, cacheable: true, observed };
        }
      }
    }

    let chainFilterFailedOpen = false;
    // The chain contract: never advertise a product_id that get_product cannot resolve, and never mint a
    // pivota_url that renders a shell. Runs on the raw rows (the projector strips the identity the probe
    // needs) and BEFORE the slice, so survivors backfill the page. Fail-open lives in the injected filter.
    if (toolName === "search_catalog" && typeof filterChainResolvableRows === "function"
        && raw && Array.isArray(raw.products)) {
      // Hard cap on how many rows we probe. The recall pipeline carries a wide candidate pool and only trims
      // to the requested page_size when FPM_ENFORCE_REQUESTED_PAGE_SIZE is on — flip that off and an unauth
      // search would otherwise fan out one resolver probe per pooled row. Rows past the cap are TRUNCATED,
      // never passed through: an unexamined row must never reach the page, or the contract leaks right back
      // in. The cap sits well above the projector's own ceiling, so it does not bind in normal operation.
      const examined = raw.products.slice(0, before + PUBLIC_READ_CHAIN_FILTER_MAX_EXAMINED);
      const truncated = raw.products.length - examined.length;
      if (truncated > 0 && logger) {
        logger.info({ tool: toolName, truncated_unexamined_rows: truncated }, "public_read chain filter cap");
      }
      const { kept, droppedCount: dropped, failedOpenCount } = await filterChainResolvableRows(examined);
      chainFilterFailedOpen = Number(failedOpenCount) > 0;
      const droppedCount = dropped + truncated;
      if (droppedCount > 0) {
        // No silent caps: an id dropped here is a catalog-coverage gap, not a search-quality choice.
        if (logger) logger.info({ tool: toolName, dropped_unresolvable_rows: droppedCount, kept: kept.length }, "public_read chain filter");
        raw = { ...raw, products: kept };
      }
    }

    if (before > 0 && raw && Array.isArray(raw.products)) {
      raw = { ...raw, page: toolArgs.page, products: raw.products.filter((p) => productSummary(p, PUBLIC_PDP_BASE)).slice(before) };
    }

    // Slim the verbose internal result to the public allowlisted shape (docs/openai_apps_v1_plan.md §3):
    // strips diagnostics/telemetry/internal ids/timestamps, caps size. The search limit is threaded so the
    // projector honors the requested page size even though the upstream ignores it.
    const limit =
      toolName === "search_catalog" && toolArgs && typeof toolArgs.page_size === "number"
        ? toolArgs.page_size
        : undefined;
    // Degradation outranks filtering: if the lane never answered, nothing was learned about the catalog and
    // no filter verdict is meaningful. Otherwise, rows that arrived and were removed here are a coverage
    // limit of THIS tier, which the note must say rather than deny the products exist.
    // The gateway's own egress may have removed them before they got here (catalogDiscovery.finalizeCatalogPage).
    const emptyReason = emptySearchReason({ degraded: upstreamDegraded,
      withheld: upstreamMatchedCount > before || raw?.metadata?.rows_withheld === true });
    const value = projectPublicReadResult(toolName, raw, { base: PUBLIC_PDP_BASE, limit, emptyReason });
    const emptySearchPage =
      toolName === "search_catalog" && Array.isArray(value.products) && value.products.length === 0;
    return {
      value,
      cacheable: !upstreamDegraded && !upstreamPartial,
      emptySearchPage,
      chainFilterFailedOpen,
      observed,
      priceFacts: publicPriceFacts(toolName, raw, value),
      // Only for the cache's clock (never served), and only while the door cap is on.
      ...(priceVerificationFacts.doorCachePriceFreshnessCapEnabled()
        ? { priceEarliestMs: publicEarliestMerchantAnswerMs(toolName, raw, value) }
        : {}),
    };
  }

  // The earliest merchant-answer read time among the rows THIS tier serves with a price (aligned as
  // publicPriceFacts aligns them), or null. Never throws.
  function publicEarliestMerchantAnswerMs(toolName, raw, value) {
    try {
      if (toolName === "search_catalog") {
        // The invoke route's side channel (rows past the projection no longer name their merchant answers).
        const sideChannel = priceVerificationFacts.doorEarliestOf(raw);
        if (sideChannel !== null) return value && Array.isArray(value.products) && value.products.some((p) => p && p.price != null) ? sideChannel : null;
        const served = value && Array.isArray(value.products) ? value.products : [];
        const rows = (raw && Array.isArray(raw.products) ? raw.products : [])
          .filter((p) => productSummary(p, PUBLIC_PDP_BASE))
          .slice(0, served.length)
          .filter((_, i) => served[i] && served[i].price != null);
        return priceVerificationFacts.earliestMerchantAnswerMsOfItems(rows);
      }
      if (toolName === "get_product" && value) {
        // The served price dates by a live price answer, the served stock by a live stock answer (the product
        // reader moves stock on any variant's answer, also when the headline price stays stored).
        const price = value.price != null;
        const stock = value.availability === "in_stock" || value.availability === "out_of_stock";
        if (price || stock) return priceVerificationFacts.earliestMerchantAnswerMs(toolName, raw, { price, stock });
      }
    } catch {
      // the clock keeps its own TTL
    }
    return null;
  }

  function isPublicReadTool(name) {
    return PUBLIC_READ_TOOL_NAMES.includes(name);
  }

  return { tools, callTool, isPublicReadTool };
}

// ---- MCP tool-result formatting (structuredContent + human summary) ---------------------------------------
// docs/openai_apps_v1_plan.md §6 (v1): return the slim projected object as `structuredContent` (what the
// model/app consumes) ALONGSIDE a short human-readable `content` text block. No custom widget / resources
// in v1 — that's the fast-follow. The projected value is already slim + leak-free (PR-2), so it is safe to
// surface verbatim as structuredContent.

function pluralize(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// Build a concise, honest human summary from the already-projected value (never re-derives from raw).
function summarizePublicReadValue(value, toolName) {
  const v = value && typeof value === "object" ? value : {};
  switch (toolName) {
    case "search_catalog": {
      const products = Array.isArray(v.products) ? v.products : [];
      if (products.length === 0) return v.note || "No products matched this search.";
      const names = products
        .slice(0, 3)
        .map((p) => [p.brand, p.title].filter(Boolean).join(" ").trim())
        .filter(Boolean);
      const lead = `Found ${pluralize(products.length, "product", "products")}`;
      const tail = typeof v.total === "number" && v.total > products.length ? ` of ${v.total}` : "";
      const found = names.length ? `${lead}${tail}: ${names.join("; ")}.` : `${lead}${tail}.`;
      return v.note ? `${found} ${v.note}` : found;
    }
    case "get_product": {
      if (v.note && !v.product_id) return v.note;
      const name = [v.brand, v.title].filter(Boolean).join(" ").trim() || "Product";
      const price = v.price && typeof v.price.amount === "number"
        ? ` — ${v.price.amount}${v.price.currency ? " " + v.price.currency : ""}`
        : "";
      const intel = v.decision ? " (reviewed intelligence available)" : "";
      return `${name}${price}${intel}.`;
    }
    case "get_intel": {
      if (!v.intel) return v.note || "No reviewed intelligence for this product yet.";
      const grade = v.intel.grade ? `evidence grade ${v.intel.grade}` : "reviewed intelligence";
      const claims = Array.isArray(v.intel.claims) ? v.intel.claims.length : 0;
      return claims
        ? `Pivota ${grade} with ${pluralize(claims, "cited claim", "cited claims")}.`
        : `Pivota ${grade}.`;
    }
    case "get_alternatives": {
      const alts = Array.isArray(v.alternatives) ? v.alternatives : [];
      if (alts.length === 0) return v.note || "No reviewed alternatives for this product yet.";
      return `Found ${pluralize(alts.length, "alternative", "alternatives")}.`;
    }
    default:
      return "";
  }
}

/**
 * Format a public read tool's projected value as an MCP tool result: the projected object as
 * `structuredContent` for the app/model, plus a short human-readable text `content` block.
 */
export function formatPublicReadToolResult(value, toolName) {
  const summary = summarizePublicReadValue(value, toolName);
  return {
    content: [{ type: "text", text: summary || JSON.stringify(value) }],
    structuredContent: value,
  };
}
