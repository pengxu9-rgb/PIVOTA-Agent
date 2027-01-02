'use strict';
const { currentListingSql } = require('./catalogExpirySql');

// Internal SQL aliases only. Use the same copy as the winning listing, including
// the fallback when the product column or the direct payload value is blank.
function currentCatalogListingSql(alias) {
  const feed = alias === 'ranked';
  const payload = `${alias}.product_payload`;
  return currentListingSql(feed ? 'ranked.product_name' : 'p.title',
    `coalesce(nullif(trim(${feed ? 'ranked.product_description' : 'p.description'}), ''),
      nullif(trim(${payload}->>'description'), ''), ${payload}#>>'{snapshot,description}')`);
}

// A quote expiring must never change the selected variant under the same
// permalink. Apply the identical check at candidate admission and offer pick.
function matchesListingSkuSql(product, sku) {
  const id = `regexp_replace(coalesce(${sku}.source_variant_id, ''), '^gid://shopify/ProductVariant/', '')`;
  const matches = ['canonical_url', 'pivota_canonical_url'].map(col => {
    const url = `coalesce(${product}.${col}, '')`;
    return `(CASE
      WHEN ${url} ~* '[?&](selling_plan=|variant=([&#]|$)|variant=.*[?&]variant=)' THEN FALSE
      WHEN ${url} ~* '[?&]variant=' THEN
        ${id} <> '' AND ${id} = substring(${url} FROM '(?i)[?&]variant=([^&#]+)')
      ELSE TRUE END)`;
  });
  return `((o.product_key IS NULL OR o.product_key = ${product}.product_key)
    AND (o.sku_key IS NULL OR (${sku}.product_key = ${product}.product_key AND ${sku}.suppressed_at IS NULL))
    AND ${matches.join('\n    AND ')})`;
}

module.exports = { currentCatalogListingSql, matchesListingSkuSql };
