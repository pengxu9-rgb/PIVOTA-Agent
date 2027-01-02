'use strict';

const { currentListingSql, currentPhysicalLotSql } = require('./catalogExpirySql');

// A listing can render cached seller copy even when the canonical columns
// are populated. Inspect only the listing's public copy, never unrelated
// nested items, promotion windows or other variants.
function listingCopySql(payload) {
  return `concat_ws(' ', ${payload}->>'title', ${payload}->>'description',
    ${payload}#>>'{snapshot,title}', ${payload}#>>'{snapshot,description}',
    ${payload}#>>'{seed_data,title}', ${payload}#>>'{seed_data,description}',
    ${payload}#>>'{seed_data,snapshot,title}', ${payload}#>>'{seed_data,snapshot,description}',
    ${payload}#>>'{derived,recall,retrieval_title}', ${payload}#>>'{derived,recall,retrieval_summary}')`;
}

// Physical lot dates follow this product through its seed projection.
// Do not inspect other SKUs, nested promotions or credential expiry fields.
function currentListingLotSql(payload) {
  return `NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY[${payload}, ${payload}->'snapshot',
      ${payload}->'seed_data', ${payload}#>'{seed_data,snapshot}']) AS lot(doc)
    WHERE NOT ${currentPhysicalLotSql('lot.doc')}
  )`;
}

function currentCatalogListingSql(alias) {
  const feed = alias === 'ranked';
  const copy = currentListingSql(feed ? 'ranked.product_name' : 'p.title',
    `concat_ws(' ', ${feed ? 'ranked.product_description' : 'p.description'},
      ${listingCopySql(alias + '.product_payload')})`);
  return `(${copy} AND ${currentListingLotSql(alias + '.product_payload')})`;
}

// Internal aliases only. If a quote expires or leaves the buyer's market,
// another SKU is never a substitute under the original item's permalink.
// Treat ambiguous keys as unprovable. Encoded values on tracking parameters
// do not change the selected option and need no interpretation here.
function matchesListingSkuSql(product, sku) {
  const payload = product + '.product_payload';
  const urls = [
    product + '.canonical_url', product + '.pivota_canonical_url',
    ...['canonical_url', 'destination_url'].flatMap(key => [
      `${payload}->>'${key}'`, `${payload}#>>'{snapshot,${key}}'`,
      `${payload}#>>'{seed_data,${key}}'`, `${payload}#>>'{seed_data,snapshot,${key}}'`,
    ]),
  ];
  const selector = '(?:variant|sku)(?:_?id)?';
  return `((o.product_key IS NULL OR o.product_key = ${product}.product_key)
    AND (o.sku_key IS NULL OR (${sku}.product_key = ${product}.product_key AND ${sku}.suppressed_at IS NULL))
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY[${urls.join(', ')}]) AS links(url)
      WHERE strpos(url, '?') > 0 AND CASE
        WHEN url ~* '[?&]([^=&#?]*[%+[:space:]]|selling_?plan(_?id)?([=&#]|$)|${selector}([&#]|$|=([&#]|$))|${selector}=.*[?&]${selector}=)' THEN TRUE
        WHEN url ~* '[?&]${selector}=' THEN
          nullif(regexp_replace(${sku}.source_variant_id, '^gid://shopify/ProductVariant/', ''), '')
            IS DISTINCT FROM substring(url FROM '(?i)[?&]${selector}=([^&#]+)')
        ELSE FALSE END
    ))`;
}

module.exports = { currentCatalogListingSql, currentListingLotSql, listingCopySql, matchesListingSkuSql };
