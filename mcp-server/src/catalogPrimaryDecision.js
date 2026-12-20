import discovery from "../../src/services/catalogDiscovery.js";

// A projection must never turn a constrained, failed or locked primary
// decision into permission to consult an additional source. Preserve just a
// private denial on fresh UCP projections, without copying source metadata.
const restricted = new WeakSet();
const contractOutcomes = new WeakMap();

// An applied search contract is a source veto, not an authentication
// failure. Preserve that distinction across a metadata-free UCP projection.
export function scopedContractOutcome(value) {
  if (contractOutcomes.has(value)) return contractOutcomes.get(value);
  const m = value?.metadata;
  const fields = [value, m, m?.route_health, m?.proxy_search_fallback, m?.search_decision];
  if (!fields.some(f => f?.search_quality_contract_applied === true)) return null;
  const codes = [value?.error?.code, value?.error, value?.error_code];
  if (codes.includes("CATALOG_ACCESS_DENIED") ||
      fields.some(f => [401, 403, "401", "403"].includes(f?.upstream_status))) return "CATALOG_ACCESS_DENIED";
  for (const code of ["CATALOG_AUTH_UNAVAILABLE", "CATALOG_SEARCH_TIMEOUT", "CATALOG_BUSY"]) {
    if (codes.includes(code)) return code;
  }
  if (fields.some(f => [429, 503, "429", "503"].includes(f?.upstream_status))) return "CATALOG_BUSY";
  // A constrained empty result alone proves neither a permission failure
  // nor a service outage. Keep the scope closed and ask for a product name.
  return "clarify";
}

export function primaryAllowsSupplement(value) {
  return !restricted.has(value) && discovery.eligibleCatalogResponse(value);
}

export function carryPrimaryDecision(primary, projected) {
  if (projected && typeof projected === "object" && !primaryAllowsSupplement(primary)) {
    restricted.add(projected);
    const outcome = scopedContractOutcome(primary);
    if (outcome) contractOutcomes.set(projected, outcome);
  }
  return projected;
}
