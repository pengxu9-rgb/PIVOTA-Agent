import discovery from "../../src/services/catalogDiscovery.js";

// A projection must never turn a constrained, failed or locked primary
// decision into permission to consult an additional source. Preserve just a
// private denial on fresh UCP projections, without copying source metadata.
const restricted = new WeakSet();

export function primaryAllowsSupplement(value) {
  return !restricted.has(value) && discovery.eligibleCatalogResponse(value);
}

export function carryPrimaryDecision(primary, projected) {
  if (projected && typeof projected === "object" && !primaryAllowsSupplement(primary)) {
    restricted.add(projected);
  }
  return projected;
}
