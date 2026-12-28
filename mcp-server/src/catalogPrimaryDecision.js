import literalBeautyEvidence from "../../src/services/literalBeautyEvidence.js";
import discovery from "../../src/services/catalogDiscovery.js";

// UCP drops the original envelope. Retain only the scoped decision and
// constraints privately. A projection never grants general supplementation.
const projectedVetoes = new WeakMap();
const admittedProjections = new WeakSet();

function primaryFields(value) {
  const m = value?.metadata;
  return [value, m, m?.route_health, m?.proxy_search_fallback, m?.search_decision];
}

const misses = new Set(["NOT_FOUND", "PRODUCT_NOT_FOUND", "CATALOG_NOT_FOUND", "not_found", "product_not_found"]);
const failures = new Set(["CATALOG_ACCESS_DENIED", "CATALOG_AUTH_UNAVAILABLE", "CATALOG_SEARCH_TIMEOUT",
  "CATALOG_BUSY", "MARKET_NOT_SUPPORTED", "market_not_supported", ...misses]);

export function primaryAllowsSupplement(value, { requireCompleteRead = false } = {}) {
  if (requireCompleteRead && (discovery.seedStatus(value?.metadata) ||
      scopedVetoOutcome(value).reason === "CATALOG_RECALL_FAILED" ||
      primaryFields(value).some(f => f?.partial === true || f?.incomplete === true || f?.primary_recall_degraded === true ||
        f?.success === false || f?.ok === false || f?.isError === true || f?.degraded === true ||
        f?.code === "CATALOG_RECALL_FAILED" || f?.code === "CATALOG_INCOMPLETE" ||
        ["partial", "incomplete", "failed", "degraded", "error"].includes(f?.status)))) return false;
  // A copied UCP envelope loses the private veto along with the original
  // policy inputs. Require a positive, request-local projection instead.
  if (value?.ucp && !admittedProjections.has(value)) return false;
  return !projectedVetoes.has(value) && discovery.eligibleCatalogResponse(value) &&
    !primaryFields(value).some(f => f?.error_code || f?.error || failures.has(f?.code) ||
      f?.status === "degraded" || [f?.status, f?.http_status].some(s => /^[45]\d\d$/.test(String(s))));
}

function scopedBeautyPage(value, fields, empty) {
  const m = value?.metadata;
  const decision = m?.search_decision;
  const safety = value?.safety;
  if (!discovery.generalCatalogEnabled() || !literalBeautyEvidence.has(value) ||
      value.pivot_contract_version !== "pivot.agent.v1" || m.pivot_contract_version !== "pivot.agent.v1" ||
      decision.decision_locked !== true || decision.decision_lock_reason !== "pivot_beauty_contract_v1" ||
      decision.final_decision !== (empty ? "beauty_mainline_empty" : "products_returned") ||
      value.status !== (empty ? "failed" : "success") || value.success !== !empty ||
      !Array.isArray(value.products) || (!empty && !value.products.length) ||
      value.market_assumed || value.clarification || value.ok === false || value.isError ||
      safety?.risk_level !== "info" || safety.contraindications_blocked?.length !== 0 ||
      !Array.isArray(safety.rules_applied) || safety.rules_applied.some(s => !/^product_class_gate:/.test(s))) return false;
  return !fields.some(f => f && (f.strict_empty || f.strict_empty_triggered || f.strict_empty_reason ||
    f.clarify_triggered || f.low_quality_nonempty_detected || f.fallback_attempted || f.fallback_adopted ||
    f.fallback_triggered || (f !== decision && f.decision_locked) ||
    (f.failure_class && !(empty && f === m && f.failure_class === "beauty_mainline_empty")) ||
    (f.upstream_status != null && !/^2\d\d$/.test(String(f.upstream_status)))));
}

// A missing route has not searched the catalog. Allow an independent
// scoped read only if removing the known transport failure leaves a clean
// primary. Any remaining veto closes the external path.
function cleanMiss(value, fields) {
  if ([value.products, value.results].some(rows => rows != null && (!Array.isArray(rows) || rows.length)) ||
      value.ucp?.status === "error" ||
      value.metadata?.query_understanding?.risk_flags?.length || value.metadata?.query_understanding?.context_binding ||
      fields.some(f => f && (f.partial || f.incomplete ||
        [f.status, f.http_status, f.upstream_status].some(s => /^\d{3}$/.test(String(s)) &&
          !/^(?:2\d\d|404)$/.test(String(s))) ||
        f.search_quality_contract || f.semantic_contract || f.fallback_attempted ||
        f.fallback_adopted || f.fallback_triggered || f.contraindicated_product_filtered_count ||
        f.decision_lock_reason || f.low_quality_nonempty_detected ||
        (f.error && !misses.has(f.error?.code ?? f.error)) ||
        (f.error_code && !misses.has(f.error_code)) || (f.code && !misses.has(f.code))))) return false;
  const clean = f => {
    if (!f || typeof f !== "object" || Array.isArray(f)) return f;
    const copy = { ...f };
    for (const key of ["upstream_status", "http_status", "status"]) {
      if (String(copy[key]) === "404") delete copy[key];
    }
    if (["failed", "error"].includes(copy.status)) delete copy.status;
    if (misses.has(copy.error?.code ?? copy.error)) delete copy.error;
    return copy;
  };
  const sanitized = clean(value);
  sanitized.success = true;
  if (sanitized.metadata) {
    sanitized.metadata = clean(value.metadata);
    if (typeof sanitized.metadata !== "object" || Array.isArray(sanitized.metadata)) return false;
    for (const key of ["route_health", "proxy_search_fallback", "search_decision"]) {
      sanitized.metadata[key] = clean(value.metadata[key]);
    }
  }
  return discovery.eligibleCatalogResponse(sanitized);
}

function classify(value) {
  const fields = primaryFields(value);
  const codes = fields.flatMap(f => [f?.error?.code, f?.error, f?.error_code, f?.code]);
  const statuses = fields.flatMap(f => [f?.upstream_status, f?.http_status, f?.status])
    .filter(s => typeof s === "number" || typeof s === "string").map(String);
  if (codes.includes("CATALOG_ACCESS_DENIED") || statuses.some(s => s === "401" || s === "403")) return "CATALOG_ACCESS_DENIED";
  for (const code of ["CATALOG_AUTH_UNAVAILABLE", "CATALOG_SEARCH_TIMEOUT", "CATALOG_BUSY"]) {
    if (codes.includes(code)) return code;
  }
  if (statuses.some(s => /^(429|5\d\d)$/.test(s))) return "CATALOG_BUSY";
  if (codes.includes("MARKET_NOT_SUPPORTED") || codes.includes("market_not_supported")) return "MARKET_NOT_SUPPORTED";
  if (statuses.some(s => s === "400" || s === "422")) return "INVALID_ARGUMENTS";
  const seed = discovery.seedStatus(value?.metadata);
  if (seed === "timeout") return "CATALOG_SEARCH_TIMEOUT";
  if (seed === "overloaded") return "CATALOG_BUSY";
  // The search window is a pagination limit, not a time budget.
  if (codes.includes("PRIMARY_SEARCH_WINDOW_EXCEEDED") ||
      fields.some(f => f?.failure_class === "primary_search_window_exceeded")) return "INVALID_ARGUMENTS";
  if (codes.includes("BEAUTY_PRIMARY_RECALL_FAILED") ||
      fields.some(f => f?.failure_class === "beauty_primary_recall_failed")) return "CATALOG_RECALL_FAILED";
  if (seed || !value || fields.some(f => f?.status === "degraded" || f?.degraded_reason)) return "CATALOG_INCOMPLETE";
  if (statuses.includes("404") || codes.some(c => misses.has(c))) {
    if (!cleanMiss(value, fields)) return "CATALOG_INCOMPLETE";
    return (codes.includes("PRODUCT_NOT_FOUND") || codes.includes("product_not_found")) ? "product_miss" : "route_missing";
  }
  if (fields.some(f => f?.error || f?.error_code) || value.isError || value.ok === false ||
      value.status === "error" || value.ucp?.status === "error") return "CATALOG_INCOMPLETE";

  const empty = (value.metadata?.failure_class ?? value.failure_class) === "beauty_mainline_empty" &&
    Array.isArray(value.products) && !value.products.length && !value.results?.length;
  if (scopedBeautyPage(value, fields, empty)) return empty ? "store_empty" : "store_rows";
  if (empty) {
    const blocked = value.clarification || value.safety?.contraindications_blocked?.length ||
      fields.some(f => f?.strict_empty || f?.strict_empty_triggered || f?.strict_empty_reason ||
        f?.clarify_triggered || f?.low_quality_nonempty_detected || f?.fallback_attempted ||
        f?.contraindicated_product_filtered_count > 0);
    return blocked ? "clarify" : "not_found";
  }
  if (value.success === false || value.status === "failed") return "CATALOG_INCOMPLETE";
  return "clarify";
}

export function scopedVetoOutcome(value) {
  if (projectedVetoes.has(value)) return projectedVetoes.get(value);
  const reason = classify(value);
  return { reason, contract: reason === "store_rows" || reason === "store_empty"
    ? value.metadata.search_quality_contract : undefined };
}

const RAN_OUT = "CATALOG_SEARCH_TIMEOUT";
const projectedRanOut = new WeakSet();

/**
 * Did our own search run out of time, and answer so as a VALUE: a failed answer without a row whose own error code is
 * RAN_OUT? Not a page with rows, a refusal, a busy catalog (its access may be unconfirmed), or a failure that only
 * looks like a timeout (a bare 5xx). The UCP door projects such an answer to an empty page: that page counts as it.
 */
export function ranOutOfTime(value) {
  if (!value || typeof value !== "object") return false;
  if (projectedRanOut.has(value)) return true;
  if (value.ucp || !(value.status === "error" || value.success === false)) return false;
  if ([value.products, value.results].some(rows => rows != null && (!Array.isArray(rows) || rows.length))) return false;
  const code = [value.error?.code, value.error, value.error_code, value.code].find(c => typeof c === "string");
  return code === RAN_OUT && scopedVetoOutcome(value).reason === RAN_OUT;
}

export function carryPrimaryDecision(primary, projected) {
  if (projected && typeof projected === "object") {
    if (ranOutOfTime(primary)) projectedRanOut.add(projected);
    if (primaryAllowsSupplement(primary)) admittedProjections.add(projected);
    else projectedVetoes.set(projected, scopedVetoOutcome(primary));
  }
  return projected;
}
