'use strict';

/*
 * WHICH OBJECTS ARE GLOBAL CATALOG RESULTS, AND WHAT THEY NAMED. ADR-033 Amendment 1 item 3 admits a seller a platform
 * catalog returns only through its own door, and the live checks (./sellerDoorFacts.js) read a door only for a seller
 * a real catalog ANSWER named: they take the result object, never a host string.
 *
 * The catalog lane marks each result where it PARSES a catalog response (the lane's
 * catalogResultsFromAnswer), never in its exported pure mapper. At that moment a frozen SNAPSHOT of what the result
 * names (the seller host, the product and variant ids, the product url) is stored beside it, and readers read only
 * the snapshot: changing the result object afterwards (its seller, its domain) cannot redirect a door read. The
 * result's own `seller` object is frozen too.
 *
 * Only ONE module may mark: the marker is handed to the first module that claims it (claimCatalogResultMarker, given
 * that module's own `module`), and the catalog lane claims it when it loads. A claim from any other file throws, so no
 * other module can mark a look-alike as a result. (The same file may claim again: a test that reloads the lane.) This
 * stops a mistake, not an attacker in the process, who could always hand the lane a fake answer.
 *
 * A WeakMap: membership cannot be forged by copying fields, and nothing is kept once the result is dropped. This
 * module stores nothing else and reads nothing.
 */

const snapshots = new WeakMap();
let claimedBy = null;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** The seller host a result names, lower case, no trailing dot; '' when none. */
function hostOf(result) {
  const seller = isObject(result.seller) ? result.seller : null;
  return seller ? str(seller.domain).toLowerCase().replace(/\.+$/, '') : '';
}

function mark(result) {
  if (!isObject(result)) return result;
  if (isObject(result.seller)) Object.freeze(result.seller);
  snapshots.set(result, Object.freeze({
    host: hostOf(result),
    product_id: str(result.product_id),
    variant_id: str(result.variant_id),
    url: str(result.url),
  }));
  return result;
}

/** The marker, for the first file that claims it (the catalog lane, at load). A claim from another file throws. */
function claimCatalogResultMarker(callerModule) {
  const file = callerModule && typeof callerModule.filename === 'string' ? callerModule.filename : '';
  if (!file) throw new Error('claimCatalogResultMarker needs the claiming module');
  if (claimedBy !== null && claimedBy !== file) throw new Error('the catalog result marker is the catalog lane\'s alone');
  claimedBy = file;
  return mark;
}

/** The frozen snapshot of what a marked result named, or null for anything else (a copy, a look-alike). */
function catalogResultSnapshot(value) {
  return isObject(value) ? (snapshots.get(value) || null) : null;
}

function isGlobalCatalogResult(value) {
  return catalogResultSnapshot(value) !== null;
}

module.exports = { claimCatalogResultMarker, catalogResultSnapshot, isGlobalCatalogResult };
