-- Extend only the disposable search publisher fixtures, after inserting the listings.
DO $$
BEGIN
  IF current_setting('search_path') NOT IN ('pg_temp', 'pg_temp,lock_test', 'pg_temp, lock_test')
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'commerce_index_sources'::regclass
                     AND relnamespace = pg_my_temp_schema())
  THEN RAISE EXCEPTION 'requires isolated temporary catalog fixture'; END IF;
END $$;
ALTER TABLE commerce_index_sources ADD COLUMN IF NOT EXISTS source_kind text DEFAULT 'storefront';
ALTER TABLE catalog_products
  ADD COLUMN IF NOT EXISTS content_key text,
  ADD COLUMN IF NOT EXISTS pivota_signature_id text,
  ADD COLUMN IF NOT EXISTS source_system text DEFAULT 'products_cache',
  ADD COLUMN IF NOT EXISTS source_ref text,
  ADD COLUMN IF NOT EXISTS catalog_track text DEFAULT 'internal_merchant',
  ADD COLUMN IF NOT EXISTS sync_status text DEFAULT 'live',
  ADD COLUMN IF NOT EXISTS last_seen_in_sync_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS suppression_reason text;
ALTER TABLE catalog_skus ADD COLUMN IF NOT EXISTS suppression_reason text, ADD COLUMN IF NOT EXISTS platform text, ADD COLUMN IF NOT EXISTS source_product_id text;
ALTER TABLE catalog_offers ADD COLUMN IF NOT EXISTS suppression_reason text, ADD COLUMN IF NOT EXISTS offer_mode text DEFAULT 'merchant_checkout';
ALTER TABLE pdp_identity_listing ADD COLUMN IF NOT EXISTS identity_confidence numeric DEFAULT 1;
CREATE TEMP TABLE IF NOT EXISTS catalog_merchants(merchant_id text, status text);
CREATE TEMP TABLE IF NOT EXISTS merchant_stores(merchant_id text, platform text, domain text, status text);
CREATE TEMP TABLE IF NOT EXISTS index_pipeline_state(content_key text, serving_eligible boolean);
CREATE TEMP TABLE IF NOT EXISTS content_canonical_election(content_key text, canonical_sig_id text);
CREATE TEMP TABLE IF NOT EXISTS catalog_source_quarantine(match_type text, match_value text,state text,expires_at timestamptz);
CREATE TEMP TABLE IF NOT EXISTS pdp_identity_override(source_listing_ref text,active boolean,action_type text);
TRUNCATE catalog_merchants,merchant_stores,index_pipeline_state,content_canonical_election,
         catalog_source_quarantine,pdp_identity_override;
UPDATE catalog_products SET content_key='fixture-'||product_key,pivota_signature_id='sig-'||product_key,
  source_ref=source_product_id, source_domain='fixture.example';
UPDATE catalog_skus sk SET platform=cp.platform,source_product_id=cp.source_product_id
  FROM catalog_products cp WHERE sk.product_key=cp.product_key;
UPDATE catalog_offers SET source_domain='fixture.example';
INSERT INTO catalog_merchants SELECT DISTINCT merchant_id,'active' FROM catalog_products;
INSERT INTO merchant_stores SELECT DISTINCT merchant_id,platform,source_domain,'active' FROM catalog_products;
INSERT INTO index_pipeline_state SELECT content_key,true FROM catalog_products;
