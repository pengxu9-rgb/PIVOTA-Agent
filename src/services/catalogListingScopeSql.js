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
  // Extract eight scalar text fields instead of building and scanning
  // an array of four complete (often very large) JSON documents.
  return currentPhysicalLotSql(payload, ['', 'snapshot,', 'seed_data,', 'seed_data,snapshot,']);
}

function currentCatalogListingSql(alias, payload = alias + '.product_payload') {
  const feed = alias === 'ranked' || alias === 'cp';
  if (feed) {
    // The text guard requires "exp" under lower(... COLLATE "C"). If
    // neither ASCII x is present, skip folding the whole seller copy.
    // Structured lot dates still apply regardless of the text.
    return `((SELECT CASE WHEN strpos(body.listing_text COLLATE "C", 'x') = 0
                           AND strpos(body.listing_text COLLATE "C", 'X') = 0 THEN TRUE
                      ELSE ${currentListingSql("''", 'body.listing_text')} END
        FROM (SELECT concat_ws(' ', ${alias === 'cp' ? 'cp.title, cp.description' : 'ranked.product_name, ranked.product_description'},
                    ${listingCopySql(payload)}) AS listing_text OFFSET 0) body)
      AND ${currentListingLotSql(payload)})`;
  }
  const copy = currentListingSql('p.title',
    `concat_ws(' ', p.description,
      ${listingCopySql(payload)})`);
  return `(${copy} AND ${currentListingLotSql(payload)})`;
}

// Internal aliases only. If a quote expires or leaves the buyer's market,
// another SKU is never a substitute under the original item's permalink.
// Treat ambiguous keys as unprovable. Encoded values on tracking parameters
// do not change the selected option and need no interpretation here.
function selectorInputs(product, payload) {
  const urls = [
    product + '.canonical_url', product + '.pivota_canonical_url',
    ...['canonical_url', 'destination_url'].flatMap(key => [
      `${payload}->>'${key}'`, `${payload}#>>'{snapshot,${key}}'`,
      `${payload}#>>'{seed_data,${key}}'`, `${payload}#>>'{seed_data,snapshot,${key}}'`,
    ]),
  ];
  const selector = '(?:variant|sku)(?:_?id)?';
  // Option value IDs do not identify a variant without a verified mapping.
  // Even a matching variant parameter cannot prove the two selectors agree.
  const unsupported = '(?:selling_?plan(?:_?id)?|option_?values(?:\\[\\])?|(?:selected|product)_?(?:variant|sku)(?:_?id)?)';
  const invalid = `url ~* '[?&]([^=&#?]*[%+[:space:]]|${unsupported}([=&#]|$)|${selector}([&#]|$|=([&#]|$))|${selector}=.*[?&]${selector}=)'`;
  return { urls, selector, invalid };
}

// NULL means no pin anywhere. A malformed key or contradictory pair is
// represented by the empty string, which no normalised SKU can equal.
function listingPinSql(product, payload) {
  const { urls, selector, invalid } = selectorInputs(product, payload);
  return `(SELECT CASE WHEN min(pin) IS DISTINCT FROM max(pin) THEN '' ELSE min(pin) END
    FROM (
      SELECT CASE
        WHEN ${invalid} THEN ''
        WHEN url ~* '[?&]${selector}=' THEN substring(url FROM '(?i)[?&]${selector}=([^&#]+)')
        ELSE NULL END AS pin
      FROM unnest(ARRAY[${urls.join(', ')}]) AS links(url)
      WHERE strpos(url, '?') > 0
      OFFSET 0
    ) parsed)`;
}

function matchesProductSkuSql(product, sku) {
  return `(o.product_key IS NULL OR o.product_key = ${product}.product_key)
    AND (o.sku_key IS NULL OR (${sku}.product_key = ${product}.product_key AND ${sku}.suppressed_at IS NULL))`;
}

function matchesProjectedSkuSql(product, sku) {
  return `(${matchesProductSkuSql(product, sku)}
    AND (${product}.listing_pin IS NULL OR ${product}.listing_pin =
      nullif(regexp_replace(${sku}.source_variant_id, '^gid://shopify/ProductVariant/', ''), '')))`;
}

function matchesListingSkuSql(product, sku, payload = product + '.product_payload') {
  const { urls, selector, invalid } = selectorInputs(product, payload);
  return `(${matchesProductSkuSql(product, sku)}
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY[${urls.join(', ')}]) AS links(url)
      WHERE strpos(url, '?') > 0 AND CASE
        WHEN ${invalid} THEN TRUE
        WHEN url ~* '[?&]${selector}=' THEN
          nullif(regexp_replace(${sku}.source_variant_id, '^gid://shopify/ProductVariant/', ''), '')
            IS DISTINCT FROM substring(url FROM '(?i)[?&]${selector}=([^&#]+)')
        ELSE FALSE END
    ))`;
}

module.exports = { listingPinSql, matchesProjectedSkuSql, currentCatalogListingSql, currentListingLotSql, listingCopySql, matchesListingSkuSql };
