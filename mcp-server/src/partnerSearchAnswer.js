// WHAT A PARTNER READS FROM `search_catalog` ON THE NATIVE `/mcp` DOOR.
//
// The search lane's own envelope is written for this gateway: lane names, stage counts, route health, the build that
// answered, a second copy of the ranked products. Until this view the door returned it whole. Measured in production
// on 2026-12-22: 3 products, about 12 KB of rows inside about 150 KB of answer.
//
// ALLOWLIST, not denylist, as publicReadProjection.js is for the public tier: a field the lane adds later is absent
// here until someone lists it. The product rows are the exception, and are returned as they are (same array): their
// fields are the door's existing contract and other views already shape them.
//
// This must be the OUTERMOST view of the door. The views inside it (federatedDiscovery, recallServeDoor,
// commerceToolSurface) and the completion log line (toolCallOutcome describeUpstreamEnvelope) decide from the full
// envelope. The full envelope is still what `/agent/shop/v1/invoke` answers, which is where to look when debugging.
// `/ucp/mcp` and the public tier build their answers from allowlists of their own; `/commerce/mcp` builds cards.
import discovery from "../../src/services/catalogDiscovery.js";
import zeroResult from "../../src/findProductsMulti/zeroResultFallthrough.js";
import { emptySearchReason, isDegradedSearch } from "./emptySearchReason.js";

const SEARCH_TOOL = "search_catalog";

export const PARTNER_SEARCH_FIELDS = Object.freeze([
  // outcome
  "status", "success", "ok", "error", "error_code", "code", "message", "retriable",
  // the rows and how to page through them
  "products", "results", "total", "page", "page_size", "has_more", "next_cursor", "pagination", "counts",
  // how well the rows answer the request
  "has_good_match", "match_tier", "match_confidence", "filters_applied",
  // which contract and market the answer is for
  "contract", "trace_id", "market", "market_assumed",
  // text and questions for the buyer
  "reply", "assistant_text", "assistant_message", "clarification", "reason_codes", "follow_up_questions",
  "messages", "note", "safety",
  // rows other sources supplied, with their notes
  "shopify_catalog_results", "shopify_catalog_note", "affiliate_catalog_results", "affiliate_catalog_note",
]);

// Each one changes how a partner should read the answer: is it complete, may it be retried, how old are the prices,
// and were rows withheld because their currency is not the market's.
export const PARTNER_SEARCH_METADATA_FIELDS = Object.freeze([
  "discovery", "partial", "primary_recall_degraded", "degraded_reason", "failure_class", "request_id",
  "price_staleness", "serving_currency_guard",
]);

// Of the lane's decision record: whether a row is the product that was named, and whether to ask the buyer.
export const PARTNER_SEARCH_DECISION_FIELDS = Object.freeze(["catalog_match", "clarify_triggered"]);

// The one lock reason that is documented for partners (docs/agent-checkout/safety-kernel-contract.md, "The buyer
// market"). Every other value of `decision_lock_reason` names an internal lane or contract and is not sent.
export const UNPRICED_MARKET_REASON = "buyer_market_has_no_pricing_currency";

const SEED_SKIP_REASONS = Object.freeze({ timeout: "query_timeout", overloaded: "overloaded", unavailable: "source_unavailable" });

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function pick(source, fields) {
  const out = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field) && source[field] !== undefined && source[field] !== null) {
      out[field] = source[field];
    }
  }
  return out;
}

const { EMPTY_CLASSES, EMPTY_REASONS } = zeroResult;

// The lane's token, or its page when the beauty contract wrapped it: that wrapper writes its own name over the token
// (applyPivotBeautyContractToInvokeSearchResponse), and leaves `query_source`, which classifyEmptyResponse reads.
function isUnpricedMarket(value) {
  return value.metadata?.search_decision?.decision_lock_reason === UNPRICED_MARKET_REASON ||
    zeroResult.classifyEmptyResponse(value) === EMPTY_REASONS.MARKET_UNPRICED;
}

// The public tier's closed set (emptySearchReason.js), from what this door can see. Two of its inputs differ:
//   * The lane marks an ordinary empty beauty page `status: "failed"`, `failure_class: "beauty_mainline_empty"`. Taken
//     as a failure, every honest miss would tell a partner to retry.
//   * The lane also answers `status: "success"` after a timeout or an exception, and says so only in fields that are
//     dropped here. classifyEmptyResponse, the lane's own reader of them, decides.
// No reason (undefined) for a page that asks the buyer a question, or that answers a request naming nothing to search
// for: `clarification` or `reply` is the answer, and any of the three would claim something about the catalog. A
// failure is still said.
function partnerEmptyReason(value) {
  const metadata = isObj(value.metadata) ? value.metadata : {};
  const cause = zeroResult.classifyEmptyResponse(value);
  const ordinaryMiss = metadata.failure_class === "beauty_mainline_empty" && !value.error;
  const degraded = !isUnpricedMarket(value) && (
    (ordinaryMiss ? Boolean(discovery.seedStatus(metadata)) : isDegradedSearch(value)) ||
    metadata.primary_recall_degraded === true || metadata.partial === true || Boolean(metadata.degraded_reason) ||
    zeroResult.classifyEmptyReason(cause) === EMPTY_CLASSES.DEGRADED);
  // `no_match` is said by plainEmptyPage.js: the search named something and there is none.
  if (!degraded && metadata.search_decision?.final_decision !== "no_match" && (value.clarification || metadata.search_decision?.clarify_triggered === true ||
      [EMPTY_REASONS.CLARIFY, EMPTY_REASONS.POLICY_SAFE_EMPTY].includes(cause))) return undefined;
  const withheld = metadata.rows_withheld === true || metadata.serving_currency_guard?.dropped_count > 0 ||
    [EMPTY_REASONS.MARKET_UNPRICED, EMPTY_REASONS.SAFETY_FILTERED, EMPTY_REASONS.SERVING_REJECTED].includes(cause);
  return emptySearchReason({ degraded, withheld });
}

function partnerMetadata(metadata, unpricedMarket) {
  const out = pick(metadata, PARTNER_SEARCH_METADATA_FIELDS);
  const decision = isObj(metadata.search_decision) ? pick(metadata.search_decision, PARTNER_SEARCH_DECISION_FIELDS) : {};
  if (unpricedMarket) decision.decision_lock_reason = UNPRICED_MARKET_REASON;
  if (Object.keys(decision).length) out.search_decision = decision;
  // A partial index read may be recorded only in route_health, which is dropped. Say it in the words the UCP door uses.
  const seed = discovery.seedStatus(metadata);
  if (seed) {
    out.external_seed_incomplete = true;
    out.external_seed_skip_reason = SEED_SKIP_REASONS[seed];
  }
  return out;
}

/** The partner's copy of a native search answer. Never writes `value`, which may be shared. */
export function partnerSearchAnswer(value) {
  if (!isObj(value)) return value;
  const out = {};
  for (const field of PARTNER_SEARCH_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(value, field)) out[field] = value[field];
  }
  // The lane answers its rows twice, as `products` and as `results`. `results` alone (pivota.search_results.v1) stays.
  if (Array.isArray(out.products)) delete out.results;
  // Only when nothing at all was found: beside another source's rows, a reason would read as "no results".
  if (Array.isArray(out.products) && !out.products.length &&
      !out.shopify_catalog_results?.length && !out.affiliate_catalog_results?.length) {
    const reason = partnerEmptyReason(value);
    if (reason) out.empty_reason = reason;
  }
  // Present, if only empty, whenever the lane sent one: a caller that reads through it must not start throwing.
  if (isObj(value.metadata)) out.metadata = partnerMetadata(value.metadata, isUnpricedMarket(value));
  // A backend answer that nests its envelope keeps its rows, under the same rule.
  if (isObj(value.data)) out.data = partnerSearchAnswer(value.data);
  return out;
}

/** `surface` with every `search_catalog` answer reduced to the partner's fields. Other tools and errors pass through. */
export function partnerSearchAnswerSurface(surface) {
  return {
    get tools() {
      return surface.tools;
    },
    async callTool(toolName, ...rest) {
      const value = await surface.callTool(toolName, ...rest);
      return toolName === SEARCH_TOOL ? partnerSearchAnswer(value) : value;
    },
  };
}
