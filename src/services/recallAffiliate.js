'use strict';

const { activeCatalogProductSourceWhere, externalSeedUnavailableWhere } = require('./activeCatalogSourceSql');
const { storedSource } = require('./recallStoredSource');

// The backend's retailer_ingest/affiliate_feed.py writes the same catalog as
// other retailer jobs. Only the offer's validated_at stamp identifies a feed
// row. Its canonical_url is the seller page and dedupe key. destination_url
// is a network redirect, never the seller identity or a product page.
// A feed stamp is not a live read, so it cannot supply public price evidence
// to catalog_row_trust. Keep pipeline eligibility and seller checks for links.
const SQL = `
  SELECT DISTINCT p.title, o.source_domain AS merchant_domain,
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
    AND public.seller_exclusion_for_row(o.source_domain, p.brand, o.market, o.merchant_id) IS NULL
  ORDER BY p.title, merchant_domain, product_url
  LIMIT 20`;

function createAffiliateSource(queryWithBudget, env = process.env) {
  return storedSource({ name: 'affiliate', sql: SQL, queryWithBudget, env });
}

module.exports = { createAffiliateSource };
