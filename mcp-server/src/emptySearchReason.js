// WHY A SEARCH PAGE IS EMPTY, for every door that says so in `empty_reason`. One closed set; no lane name or lane
// token is ever sent. The tokens and what each one licenses a caller to say are described at EMPTY_SEARCH_NOTES
// (publicReadProjection.js):
//   no_match           the search ran and matched nothing
//   filtered_out       rows are withheld, so an empty page is not evidence that no such product exists
//   upstream_degraded  the search did not complete, so nothing was learned
import discovery from "../../src/services/catalogDiscovery.js";

/** Did the envelope itself say the lane failed? See the note at its use in publicReadToolSurface.js. */
export function isDegradedUpstream(raw) {
  if (!raw || typeof raw !== "object") return false;
  if (typeof raw.status === "string" && !["success", "ok"].includes(raw.status.trim().toLowerCase())) return true;
  if (raw.success === false) return true;
  if (raw.ok === false) return true;
  if (raw.error) return true;
  return false;
}

/** The same, for a search: a partial index read counts too. */
export function isDegradedSearch(raw) {
  return isDegradedUpstream(raw) || Boolean(discovery.seedStatus(raw?.metadata));
}

/** Degradation outranks withholding: if the lane never answered, no verdict about the rows is meaningful. */
export function emptySearchReason({ degraded, withheld }) {
  return degraded ? "upstream_degraded" : withheld ? "filtered_out" : "no_match";
}
