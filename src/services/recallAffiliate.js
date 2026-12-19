'use strict';

const { activeCatalogProductSourceWhere, externalSeedUnavailableWhere } = require('./activeCatalogSourceSql');
const { deriveTrust } = require('./catalogTrustPolicy');
const { LINK_TRUST_JOIN_SQL, QUARANTINE_SQL, rowToPolicyInputs } = require('./catalogRowTrustUpserter');
const { storedSource } = require('./recallStoredSource');

// The backend's retailer_ingest/affiliate_feed.py writes the same catalog as
// other retailer jobs. Only the offer's validated_at stamp identifies a feed
// row. Its canonical_url is the seller page and dedupe key. destination_url
// is a network redirect, never the seller identity or a product page.
// A feed stamp is not a live read, so it cannot supply public price evidence
// to catalog_row_trust. Keep pipeline eligibility and seller checks for links.
const SQL = `
WITH matches AS MATERIALIZED (
  SELECT p.product_key, p.title, p.source_product_id, p.brand, o.merchant_id, o.market,
         o.source_domain AS merchant_domain,
         o.offer_payload->>'canonical_url' AS product_url
  FROM catalog_products p
  JOIN index_pipeline_state ips ON ips.content_key = p.content_key AND ips.serving_eligible
  LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id
  JOIN catalog_skus s ON s.product_key = p.product_key AND s.suppressed_at IS NULL
  JOIN catalog_offers o ON o.sku_key = s.sku_key AND o.product_key = p.product_key
    AND o.source_domain = p.source_domain AND o.suppressed_at IS NULL
  WHERE lower(coalesce(p.title, '')) LIKE lower($1)
    AND p.suppressed_at IS NULL AND coalesce(p.sync_status, 'live') = 'live'
    AND ${activeCatalogProductSourceWhere('p', 'm')}
    ${externalSeedUnavailableWhere}
    AND o.offer_type = 'retailer' AND o.offer_mode = 'redirect'
    AND starts_with(o.offer_payload->>'validated_at', 'affiliate_feed:')
    AND o.market = $2 AND o.currency = $3
    AND p.excluded_by_admission_id IS NULL AND o.excluded_by_admission_id IS NULL
), sellers AS MATERIALIZED (
  -- This stable check is identical for offers with the same four admission inputs.
  SELECT DISTINCT merchant_domain, brand, market, merchant_id FROM matches
), candidates AS (
  SELECT DISTINCT p.product_key, p.source_product_id, p.title, p.merchant_domain, p.product_url,
         similarity(lower(p.title), lower($4)) AS relevance
  FROM matches p
  -- Hash the admitted tuples once. Arrays preserve NULL brands and merchant ids
  -- without equating them to empty strings or exposing a partial seller match.
  WHERE (ARRAY[p.merchant_domain, p.brand, p.market, p.merchant_id]::text[] IN (
    SELECT ARRAY[merchant_domain, brand, market, merchant_id]::text[] FROM sellers
    WHERE public.seller_exclusion_for_row(merchant_domain, brand, market, merchant_id) IS NULL
  )) IS TRUE
  ORDER BY relevance DESC, p.title, p.merchant_domain, p.product_url, p.product_key
  LIMIT 20
), external_product_seeds AS MATERIALIZED (
  -- Scope the shared trust join to every seed for the shortlist. Include both
  -- identity routes before picking a winner, including all minted siblings.
  SELECT id, external_product_id, status, domain, attached_product_key, updated_at, created_at, seed_kind
  FROM external_product_seeds
  WHERE external_product_id = ANY(ARRAY(SELECT source_product_id FROM candidates))
     OR attached_product_key = ANY(ARRAY(SELECT product_key FROM candidates))
), policy_inputs AS MATERIALIZED (
  ${LINK_TRUST_JOIN_SQL}
  WHERE cp.product_key IN (SELECT product_key FROM candidates)
)
SELECT c.title, c.merchant_domain, c.product_url, t.*,
       (SELECT COALESCE(json_agg(q), '[]'::json) FROM (${QUARANTINE_SQL}) q) AS active_quarantines
FROM candidates c JOIN policy_inputs t USING (product_key)
ORDER BY c.relevance DESC, c.title, c.merchant_domain, c.product_url, c.product_key`;

// A stored decision can stop at OFFER_PRICE_MISSING before checking moderation,
// test merchants or identity coverage. Re-evaluate with the same non-price inputs.
function eligibleLink(row) {
  if (!row.product_key || !Array.isArray(row.active_quarantines)) return false;
  const inputs = rowToPolicyInputs(row, row.active_quarantines, new Date());
  return deriveTrust(inputs).serving_decision === 'public';
}

function createAffiliateSource(queryWithBudget, env = process.env) {
  return storedSource({
    name: 'affiliate', sql: SQL, env,
    async queryWithBudget(...args) {
      const { rows } = await queryWithBudget(...args);
      return { rows: rows.filter(eligibleLink) };
    },
  });
}

module.exports = { createAffiliateSource };
