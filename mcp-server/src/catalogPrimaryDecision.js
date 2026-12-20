import discovery from "../../src/services/catalogDiscovery.js";

// A projection keeps only a private outcome. Never copy primary rows or
// private policy metadata into a scoped clarification.
const projectedVetoes = new WeakMap();

function primaryFields(value) {
  const m = value?.metadata;
  return [value, m, m?.route_health, m?.proxy_search_fallback, m?.search_decision];
}

export function primaryAllowsSupplement(value) {
  return !projectedVetoes.has(value) && discovery.eligibleCatalogResponse(value) &&
    !primaryFields(value).some(f => f?.error_code || f?.error);
}

// Called only after a primary veto. A quality rule or a decision lock
// alone says nothing about the buyer's or agent's access.
export function scopedVetoOutcome(value) {
  if (projectedVetoes.has(value)) return projectedVetoes.get(value);
  const fields = primaryFields(value);
  const codes = fields.flatMap(f => [f?.error?.code, f?.error, f?.error_code]);
  const statuses = fields.map(f => f?.upstream_status);
  if (codes.includes("CATALOG_ACCESS_DENIED") ||
      statuses.some(s => [401, 403, "401", "403"].includes(s))) return "CATALOG_ACCESS_DENIED";
  for (const code of ["CATALOG_AUTH_UNAVAILABLE", "CATALOG_SEARCH_TIMEOUT", "CATALOG_BUSY"]) {
    if (codes.includes(code)) return code;
  }
  if (statuses.some(s => (typeof s === "number" || typeof s === "string") && /^(429|5\d\d)$/.test(s))) {
    return "CATALOG_BUSY";
  }
  const seed = discovery.seedStatus(value?.metadata);
  if (seed === "timeout") return "CATALOG_SEARCH_TIMEOUT";
  if (seed || !value || value.success === false || value.ok === false ||
      value.error || value.error_code || value.isError || value.status === "error" ||
      value.ucp?.status === "error") return "CATALOG_BUSY";
  return "clarify";
}

export function carryPrimaryDecision(primary, projected) {
  if (projected && typeof projected === "object" && !primaryAllowsSupplement(primary)) {
    projectedVetoes.set(projected, scopedVetoOutcome(primary));
  }
  return projected;
}
