import optionEvidence from "../../src/services/catalogOptionEvidence.js";
import discovery from "../../src/services/catalogDiscovery.js";
// WHAT A TOOL CALL ACTUALLY RETURNED, for the gateway's one-line `mcp tools/call complete` log.
//
// Measurement only: nothing here decides anything, and nothing reads these fields back. The MCP doors answer
// HTTP 200 for every tools/call (a tool failure rides inside the JSON-RPC body), so the platform's 5xx metrics
// cannot see a failing tool, and the completion line used to carry only the tool name, status and latency. These
// helpers turn the value a surface returned (or the error it threw) into a handful of bounded, argument-free
// fields: how many rows the caller saw, which lane answered, and whether the lane says it degraded.
//
// Every field is derived from the RESULT, never from the tool arguments, and every string is a short token
// checked against a strict pattern, so a free-text field (a query, a product title) can never reach the log.
//
// Callers hand fields to an `observe(fields)` sink. The sink is optional everywhere: a surface called without
// one (tests, the stdio server, the public tier's inner commerce call) behaves exactly as before.

import toolErrorReasons from "../../src/observability/mcpToolErrorReasons.js";

const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

// The list a caller sees, in the order the result shapes use them. The FIRST array present wins, so a result
// carrying both `products` and a nested list is counted by its primary list.
const LIST_KEYS = Object.freeze(["products", "offers", "alternatives", "items", "recommendations", "results", "orders"]);

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const p = Object.getPrototypeOf(value);
  return p === Object.prototype || p === null;
}

function token(value) {
  return typeof value === "string" && TOKEN.test(value.trim()) ? value.trim() : null;
}

/**
 * Call `observe(fields)` without ever letting it throw into the surface it measures. `fields` may be a function
 * returning the fields: it is then evaluated INSIDE the guard, and not at all when there is no sink — so a
 * derivation that throws on a strange value can never escape into the call, and costs nothing unobserved.
 * @param {((fields:object)=>void)|undefined|null} observe
 * @param {object|(()=>object)} fields
 */
export function noteToolCall(observe, fields) {
  if (typeof observe !== "function") return;
  try {
    const value = typeof fields === "function" ? fields() : fields;
    if (value && typeof value === "object") observe(value);
  } catch {
    // Measurement must never break the call it measures.
  }
}

/**
 * The number of rows in the result the CALLER receives — after the public tier's sourcing and chain filters
 * and after dialect shaping, because that is the value handed to this function. Omitted (not 0) for a result
 * that is not a list (a product detail, a checkout session), so a zero always means "an empty list".
 */
export function resultCountOf(value, toolName) {
  if (!isPlainObject(value)) return {};
  const counts = {};
  for (const key of LIST_KEYS) {
    if (Array.isArray(value[key])) {
      counts.result_count = value[key].length;
      break;
    }
  }
  // Only the separate array left after the final projection. Ranked results already count in
  // the primary list. Never inspect row contents, aliases, or the provider's original response.
  if (toolName === "search_catalog" && Object.hasOwn(value, "shopify_catalog_results") &&
      Array.isArray(value.shopify_catalog_results)) {
    counts.shopify_result_count = value.shopify_catalog_results.length;
  }
  return counts;
}

/**
 * Degradation and lane markers the SEARCH envelope carries, read before any projection strips them.
 *
 * `status`/`success` are the markers the search lane really sets (see isDegradedUpstream in
 * publicReadToolSurface.js for why `ok`/`error` are only defensive arms). A degraded envelope can still carry
 * rows — the lane has answered `status:"failed"` with a full product list — so this reports the marker and
 * leaves the row count to resultCountOf; neither one implies the other.
 */
export function describeUpstreamEnvelope(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  const status = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "";
  if (status && !["success", "ok"].includes(status)) {
    out.upstream_degraded = true;
    const statusToken = token(status);
    if (statusToken) out.upstream_status = statusToken;
  }
  if (raw.success === false || raw.ok === false || Boolean(raw.error)) out.upstream_degraded = true;

  if (Array.isArray(raw.products) && raw.products.length <= 200 &&
      raw.products.some(p => p?.source === "canonical_chain" || Array.isArray(p?.variants))) {
    out.catalog_variant_rows = raw.products.filter(p => Array.isArray(p?.variants) && p.variants.length).length;
    out.catalog_snapshot_rows = raw.products.filter(p => typeof p?.snapshot_id === "string" && p.snapshot_id).length;
    out.catalog_complete_rows = raw.products.filter(p =>
      optionEvidence.coverage(p, { native: true }) === "complete").length;
  }
  const meta = isPlainObject(raw.metadata) ? raw.metadata : null;
  if (meta) {
    if (meta.primary_recall_degraded === true || meta.partial === true) out.upstream_degraded = true;
    if (meta.canonical_timeout === true || (Array.isArray(meta.external_seed_timed_out_tool_scopes) &&
        meta.external_seed_timed_out_tool_scopes.length)) {
      out.upstream_timeout = true;
      out.upstream_degraded = true;
    }
    const lane = token(meta.primary_lane);
    if (lane) out.lane = lane;
    const laneSource = token(meta.query_source);
    if (laneSource) out.lane_source = laneSource;
    const routeHealth = isPlainObject(meta.route_health) ? meta.route_health : null;
    if (discovery.seedStatus(meta)) out.upstream_degraded = true;
    if (discovery.seedStatus(meta) === "timeout") {
      out.upstream_timeout = true;
      out.upstream_degraded = true;
    }
    const sourceBreakdown = isPlainObject(meta.source_breakdown) ? meta.source_breakdown : null;
    if (
      (routeHealth && routeHealth.fallback_triggered === true) ||
      meta.family_fallback_used === true ||
      (sourceBreakdown && sourceBreakdown.stale_cache_used === true)
    ) {
      out.fallback_used = true;
    }
  }
  return out;
}

/** Fields a thrown tool error carries beyond its code: today, whether the upstream call timed out. */
export function describeToolError(error) {
  const detail = error && typeof error === "object" && isPlainObject(error.detail) ? error.detail : null;
  // The upstream refusal a kernel unknown outcome was made from (errors.js kernelOutcomeUnknown `upstreamCode`): a
  // refused partner assertion still counts as the fault between our two services it is, whatever the caller was told.
  const refusal = error && typeof error === "object" && typeof error.upstreamRefusalCode === "string" ? { upstream_refusal_code: error.upstreamRefusalCode } : {};
  return { ...(detail && detail.upstream_timeout === true ? { upstream_timeout: true } : {}), ...refusal };
}

/**
 * WHY a thrown tool error refused, as `error_reason`: the error's own `detail.reason`, and only when it is one of
 * the listed labels (src/observability/mcpToolErrorReasons.js). The code alone cannot tell a key that is too short
 * from one with a bad character, a missing one or a reused one: all four are IDEMPOTENCY_CONFLICT. Read off the
 * error, not the wire body, because most refusals do not publish their reason to the caller. A reason that is not
 * listed (anything this repository did not write) yields nothing, so no caller text can reach the log here.
 */
export function describeToolErrorReason(error) {
  const detail = error && typeof error === "object" && isPlainObject(error.detail) ? error.detail : null;
  const reason = detail ? toolErrorReasons.loggedToolErrorReason(detail.reason) : undefined;
  return reason === undefined ? {} : { error_reason: reason };
}

/**
 * The error the CALLER saw, read back from the formatted MCP error result rather than recomputed, so the log can
 * never disagree with the wire: its code (anything that does not parse as an UPPER_SNAKE code is
 * UNEXPECTED_ERROR) and, when the error taxonomy declares it, whether it is retriable — the line between a
 * server-side fault (retry later) and a caller or policy refusal (will never succeed as sent).
 */
export function toolErrorFieldsOf(result) {
  try {
    const text = result && Array.isArray(result.content) && result.content[0] ? result.content[0].text : null;
    const error = typeof text === "string" ? JSON.parse(text)?.error : null;
    const code = error && typeof error.code === "string" && ERROR_CODE.test(error.code) ? error.code : "UNEXPECTED_ERROR";
    return typeof error?.retriable === "boolean" ? { error_code: code, error_retriable: error.retriable } : { error_code: code };
  } catch {
    return { error_code: "UNEXPECTED_ERROR" };
  }
}

/** Map a cache's own state word onto the log's `cache_hit` field: true | false | 'stale'. */
export function cacheHitField(state) {
  if (state === "hit") return { cache_hit: true };
  if (state === "stale") return { cache_hit: "stale" };
  if (state === "miss") return { cache_hit: false };
  return {};
}
