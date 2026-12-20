'use strict';

// Correlated to the caller's catalog_products cp. Read raw rows, including
// unavailable, unpriced and blocked alternatives. Empty filtered offers are
// never proof. Bound both sets with an overflow row and check both directions
// because the product and SKU keys on an offer are independent.
function lastOfferSuppressedSql({ lock = false } = {}) {
  const share = lock ? 'FOR SHARE' : '';
  return `(
    WITH skus AS MATERIALIZED (
      SELECT sku_key, merchant_id, platform, source_product_id, suppressed_at
      FROM catalog_skus WHERE product_key = cp.product_key LIMIT 2 ${share}
    ), offers AS MATERIALIZED (
      SELECT offer_id, sku_key, merchant_id, offer_mode, suppressed_at
      FROM catalog_offers WHERE product_key = cp.product_key LIMIT 17 ${share}
    )
    SELECT (SELECT count(*) FROM skus) = 1
       AND count(*) BETWEEN 1 AND 16 AND count(DISTINCT o.offer_id) = count(*)
       AND bool_and((
         s.merchant_id = cp.merchant_id AND s.platform = cp.platform
         AND s.source_product_id = cp.source_product_id
         AND s.sku_key = o.sku_key AND nullif(btrim(s.sku_key), '') IS NOT NULL
         AND o.merchant_id = cp.merchant_id AND o.offer_mode = 'merchant_checkout'
         AND nullif(btrim(o.offer_id), '') IS NOT NULL
         AND ((isfinite(s.suppressed_at) AND s.suppressed_at <= statement_timestamp())
           OR (isfinite(o.suppressed_at) AND o.suppressed_at <= statement_timestamp()))
       ) IS TRUE)
       AND NOT EXISTS (
         SELECT 1 FROM skus owned JOIN catalog_offers other ON other.sku_key = owned.sku_key
         WHERE other.product_key IS DISTINCT FROM cp.product_key
       )
    FROM skus s CROSS JOIN offers o
  )`;
}

module.exports = { lastOfferSuppressedSql };
