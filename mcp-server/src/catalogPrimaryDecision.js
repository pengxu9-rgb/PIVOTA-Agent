import discovery from "../../src/services/catalogDiscovery.js";

// UCP drops the original envelope. Retain only the scoped decision and
// constraints privately. A projection never grants general supplementation.
const projectedVetoes = new WeakMap();

function primaryFields(value) {
  const m = value?.metadata;
  return [value, m, m?.route_health, m?.proxy_search_fallback, m?.search_decision];
}

const misses = new Set(["NOT_FOUND", "PRODUCT_NOT_FOUND", "CATALOG_NOT_FOUND"]);
const failures = new Set(["CATALOG_ACCESS_DENIED", "CATALOG_AUTH_UNAVAILABLE", "CATALOG_SEARCH_TIMEOUT",
  "CATALOG_BUSY", "MARKET_NOT_SUPPORTED", "market_not_supported", ...misses]);

export function primaryAllowsSupplement(value) {
  return !projectedVetoes.has(value) && discovery.eligibleCatalogResponse(value) &&
    !primaryFields(value).some(f => f?.error_code || f?.error || failures.has(f?.code) ||
      f?.status === "degraded" || [f?.status, f?.http_status].some(s => /^[45]\d\d$/.test(String(s))));
}

function storeOnlyPage(value, fields, empty) {
  const m = value?.metadata;
  const decision = m?.search_decision;
  const safety = value?.safety;
  if (!discovery.generalCatalogEnabled() || decision?.literal_beauty_page !== true ||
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
  if (seed || !value || fields.some(f => f?.status === "degraded" || f?.degraded_reason)) return "CATALOG_INCOMPLETE";
  if (statuses.includes("404") || codes.some(c => misses.has(c))) {
    return "not_found";
  }
  if (fields.some(f => f?.error || f?.error_code) || value.isError || value.ok === false ||
      value.status === "error" || value.ucp?.status === "error") return "CATALOG_INCOMPLETE";

  const empty = (value.metadata?.failure_class ?? value.failure_class) === "beauty_mainline_empty" &&
    Array.isArray(value.products) && !value.products.length && !value.results?.length;
  if (storeOnlyPage(value, fields, empty)) return empty ? "store_empty" : "store_rows";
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

export function carryPrimaryDecision(primary, projected) {
  if (projected && typeof projected === "object" && !primaryAllowsSupplement(primary)) {
    projectedVetoes.set(projected, scopedVetoOutcome(primary));
  }
  return projected;
}
