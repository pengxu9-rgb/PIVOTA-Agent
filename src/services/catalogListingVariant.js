'use strict';

// SQL narrows candidates using literal URL keys. The card must also enforce
// decoded selectors, including when the query ran without catalog_skus.
function catalogListingVariant(row, payload, seed, parseSelector, restateIds) {
  const urls = [
    row.canonical_url, row.pivota_canonical_url,
    payload.canonical_url, payload.destination_url, seed.canonical_url, seed.destination_url,
  ];
  let variantId = null;
  for (const url of urls) {
    const pin = parseSelector(url, restateIds);
    if (pin.conflict || (pin.variantId && variantId && pin.variantId !== variantId)) {
      return { urls, conflict: true, variantId: null };
    }
    if (pin.variantId) variantId = pin.variantId;
  }
  return { urls, conflict: false, variantId };
}

module.exports = { catalogListingVariant };
