'use strict';

/*
 * WHICH OBJECTS ARE GLOBAL CATALOG RESULTS. ADR-033 Amendment 1 item 3 admits a seller a platform catalog returns only
 * through its own door, and the live checks (./sellerDoorFacts.js) read a door only for a seller a catalog RESULT named:
 * they take the result object, never a host string. The catalog lane's own mapping marks each offer object it builds
 * here; anything else (a copy, a look-alike built from free text) is not a result.
 *
 * A WeakSet: membership cannot be forged by copying fields, and nothing is kept once the result is dropped. This
 * module stores nothing else and reads nothing.
 */

const results = new WeakSet();

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Mark an object the catalog lane's mapping built. Returns it. */
function markCatalogResult(value) {
  if (isObject(value)) results.add(value);
  return value;
}

/** True only for an object the catalog lane's mapping marked. */
function isGlobalCatalogResult(value) {
  return isObject(value) && results.has(value);
}

module.exports = { markCatalogResult, isGlobalCatalogResult };
