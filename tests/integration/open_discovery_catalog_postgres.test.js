'use strict';

const { Client } = require('pg');
const { createOpenDiscoveryCatalog } = require('../../src/services/openDiscoveryCatalog');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const id = n => 'sig_' + String(n).padStart(32, '0');
const detail = { tool: 'get_product', product_id: id(1) };
const byUrl = { tool: 'read_storefront_product', product_url: 'https://merilune.example/products/serum' };
const search = { tool: 'search_catalog', query: 'Merilune Tint Serum #01' };
const alternatives = { tool: 'get_alternatives', product_id: id(1) };
const expected = {
  product_id: id(1), title: 'Tint Serum #01', brand: 'Merilune', product_url: byUrl.product_url,
  price: 12.5, currency: 'USD', availability: 'in_stock',
};

suite('open discovery only returns public first-party catalog snapshots', () => {
  let db;
  const run = (sql, binds) => db.query(sql.replaceAll('public.seller_exclusion_', 'pg_temp.seller_exclusion_'), binds);
  const read = createOpenDiscoveryCatalog({ queryWithBudget: run });

  beforeAll(async () => {
    if (!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)) throw new Error('local tests only');
    db = new Client({ connectionString: url });
    await db.connect();
    await run(`SET search_path=pg_temp;
      CREATE TEMP TABLE exclusions(reason text);
      CREATE FUNCTION pg_temp.seller_exclusion_for_product(text,text,text) RETURNS bigint LANGUAGE sql AS
        $$ SELECT 1::bigint FROM pg_temp.exclusions WHERE reason='product' $$;
      CREATE FUNCTION pg_temp.seller_exclusion_for_row(text,text,text,text) RETURNS bigint LANGUAGE sql AS
        $$ SELECT 1::bigint FROM pg_temp.exclusions WHERE reason=CASE WHEN $1 IS NULL THEN 'merchant' ELSE 'market' END $$;
      CREATE FUNCTION pg_temp.seller_exclusion_for_offer(text,jsonb,text,text,text) RETURNS bigint LANGUAGE sql AS
        $$ SELECT 1::bigint FROM pg_temp.exclusions WHERE reason='offer' $$;
      CREATE TEMP TABLE catalog_products(
        product_key text PRIMARY KEY, title text, category text, canonical_url text, pivota_signature_id text UNIQUE,
        source_product_id text, content_key text, merchant_id text DEFAULT 'm', platform text DEFAULT 'shopify',
        brand text DEFAULT 'Merilune', source_ref text DEFAULT 'ref', source_system text DEFAULT 'products_cache',
        source_domain text DEFAULT 'merilune.example', catalog_track text DEFAULT 'internal_merchant',
        truth_tier text DEFAULT 'primary', pdp_scope text DEFAULT 'merchant_owned', sync_status text DEFAULT 'live',
        last_seen_in_sync_at timestamptz DEFAULT now(), product_payload jsonb DEFAULT '{"market":"US","private":"secret"}',
        suppressed_at timestamptz, suppression_reason text, excluded_by_admission_id bigint);
      CREATE TEMP TABLE catalog_offers(
        product_key text, sku_key text, merchant_id text DEFAULT 'm', market varchar(8) DEFAULT 'US',
        currency text DEFAULT 'USD', merchant_effective_price numeric DEFAULT 12.50, list_price numeric DEFAULT 19,
        availability text DEFAULT 'available', inventory_quantity int DEFAULT 2, offer_mode text DEFAULT 'merchant_checkout',
        source_domain text DEFAULT 'merilune.example', source_system text DEFAULT 'products_cache', source_ref text DEFAULT 'ref',
        is_first_party boolean DEFAULT true, offer_type text, truth_tier text DEFAULT 'primary',
        catalog_track text DEFAULT 'internal_merchant', offer_payload jsonb DEFAULT '{"market":"US","private":"secret"}',
        suppressed_at timestamptz, suppression_reason text, excluded_by_admission_id bigint);
      CREATE TEMP TABLE catalog_skus(
        product_key text, sku_key text, source_product_id text, merchant_id text DEFAULT 'm', platform text DEFAULT 'shopify',
        source_domain text DEFAULT 'merilune.example', suppressed_at timestamptz, suppression_reason text);
      CREATE TEMP TABLE catalog_row_trust(subject_key text, source_listing_ref text, subject_type text, serving_decision text,
        product_key text, content_key text, source_domain text, matched_sellable_item_group_id text, source_id text);
      CREATE TEMP TABLE pdp_identity_listing(source_listing_ref text, product_id text, sellable_item_group_id text,
        merchant_id text DEFAULT 'm', identity_status text DEFAULT 'approved', identity_confidence numeric DEFAULT 1,
        live_read_enabled boolean DEFAULT true, review_required boolean DEFAULT false);
      CREATE TEMP TABLE pdp_identity_override(source_listing_ref text, active boolean);
      CREATE TEMP TABLE catalog_merchants(merchant_id text,status text);
      CREATE TEMP TABLE merchant_stores(merchant_id text, platform text, domain text, status text, store_id text DEFAULT 'store_a');
      CREATE TEMP TABLE index_pipeline_state(content_key text,serving_eligible boolean);
      CREATE TEMP TABLE content_canonical_election(content_key text,canonical_sig_id text);
      CREATE TEMP TABLE catalog_source_quarantine(match_type text,match_value text,state text,expires_at timestamptz);
      CREATE TEMP TABLE commerce_index_sources(merchant_id text,provider text,integration_layer text,status text,
        source_kind text,consent_ref text,capabilities_json jsonb,source_config_json jsonb,source_id text DEFAULT 'approved');

      INSERT INTO catalog_merchants VALUES ('m','active');
      INSERT INTO merchant_stores VALUES ('m','shopify','merilune.example','active');
      INSERT INTO commerce_index_sources VALUES ('m','shopify','catalog','active','storefront','consented','{"catalog_pull":true}');
      INSERT INTO catalog_products(product_key,title,category,canonical_url,pivota_signature_id,source_product_id,content_key)
        VALUES ('p','Tint Serum #01','skin','https://merilune.example/products/serum','${id(1)}','1','c1'),
               ('q','Tint Serum #02','skin','https://merilune.example/products/tint','${id(2)}','2','c2'),
               ('r','Body Wash','bath','https://merilune.example/products/wash','${id(3)}','3','c3');
      INSERT INTO catalog_row_trust SELECT product_key,'m:'||source_product_id,'product','public',
        product_key,content_key,source_domain,'g'||product_key,NULL FROM catalog_products;
      INSERT INTO index_pipeline_state SELECT content_key,true FROM catalog_products;
      INSERT INTO pdp_identity_listing(source_listing_ref,product_id,sellable_item_group_id)
        SELECT 'm:'||source_product_id,source_product_id,'g'||product_key FROM catalog_products;
      INSERT INTO catalog_offers(product_key,sku_key) SELECT product_key,'s'||product_key FROM catalog_products;
      INSERT INTO catalog_skus(product_key,sku_key,source_product_id)
        SELECT product_key,'s'||product_key,source_product_id FROM catalog_products;`);
  });
  afterAll(async () => { if (db) await db.end(); });
  beforeEach(async () => { await run('BEGIN'); });
  afterEach(async () => { await run('ROLLBACK'); });

  test('literal search preserves coded shade, direct lookup agrees, only category siblings qualify', async () => {
    for (const args of [search, detail, byUrl]) expect(await read(args)).toEqual([expected]);
    expect(await read({ ...byUrl, product_url:'https://merilune.example/products/SERUM' })).toEqual([]);
    expect(await read({ ...search, query:'tint', page_size:1 })).toHaveLength(1);
    expect(await read(alternatives)).toEqual([{ ...expected, product_id:id(2), title:'Tint Serum #02',
      product_url:'https://merilune.example/products/tint' }]);
    await run("UPDATE catalog_products SET suppressed_at=now() WHERE product_key='q'");
    expect(await read(alternatives)).toEqual([]);
    expect(await read(detail)).toEqual([expected]);
  });

  test('a requested shade code and name must agree on the same title', async () => {
    await run("UPDATE catalog_products SET title='Tint Serum #01 Plum, #02 Fig' WHERE product_key='p'");
    expect(await read({ ...search, query:'Tint Serum #01 Fig' })).toEqual([]);
    expect(await read({ ...search, query:'Tint Serum #02 Fig' })).toEqual([
      { ...expected, title:'Tint Serum #01 Plum, #02 Fig' },
    ]);
  });

  test.each([
    "INSERT INTO exclusions VALUES ('product')",
    "INSERT INTO exclusions VALUES ('offer')",
    "INSERT INTO exclusions VALUES ('merchant')",
    "INSERT INTO exclusions VALUES ('market')",
    "UPDATE commerce_index_sources SET status='disabled'",
    "UPDATE commerce_index_sources SET provider='unknown'",
    "UPDATE commerce_index_sources SET source_kind='catalog_feed'",
    "UPDATE commerce_index_sources SET integration_layer='payments'",
    "UPDATE commerce_index_sources SET consent_ref=NULL",
    "UPDATE commerce_index_sources SET capabilities_json='{}'",
    "UPDATE commerce_index_sources SET source_config_json='{\"allow_discovery\": false}'",
    "UPDATE commerce_index_sources SET source_config_json='{\"store_id\": \"store_b\"}'",
    "UPDATE commerce_index_sources SET source_config_json='{\"unrecognized_term\": true}'",
    "UPDATE commerce_index_sources SET source_config_json='{\"expires_at\": \"2000-01-01\"}'",
    "UPDATE commerce_index_sources SET provider='magento', source_config_json='{}'; UPDATE merchant_stores SET platform='magento'; UPDATE catalog_products SET platform='magento'; UPDATE catalog_skus SET platform='magento'",
    "INSERT INTO commerce_index_sources SELECT * FROM commerce_index_sources",
    "UPDATE catalog_row_trust SET serving_decision='shadow' WHERE subject_key='p'",
    "UPDATE catalog_row_trust SET subject_type='offer'",
    "UPDATE catalog_row_trust SET product_key='other'",
    "UPDATE catalog_row_trust SET content_key='other'",
    "UPDATE catalog_row_trust SET source_domain='other.example'",
    "UPDATE catalog_row_trust SET matched_sellable_item_group_id='other'",
    "UPDATE catalog_row_trust SET source_id='wrong-grant'",
    "UPDATE index_pipeline_state SET serving_eligible=false WHERE content_key='c1'",
    "UPDATE catalog_merchants SET status='observed'",
    "UPDATE merchant_stores SET status='disabled'",
    "UPDATE merchant_stores SET domain='another.example'",
    "UPDATE pdp_identity_listing SET review_required=true",
    "UPDATE pdp_identity_listing SET live_read_enabled=false",
    "INSERT INTO pdp_identity_override VALUES ('m:1', true)",
    "INSERT INTO content_canonical_election VALUES ('c1','other')",
    "INSERT INTO catalog_source_quarantine VALUES ('domain','www.merilune.example','active',NULL)",
    "UPDATE catalog_products SET suppressed_at=now() WHERE product_key='p'",
    "UPDATE catalog_products SET excluded_by_admission_id=1",
    "UPDATE catalog_products SET last_seen_in_sync_at=now()-interval '45 days'",
    "UPDATE catalog_products SET sync_status='stale'",
    "UPDATE catalog_products SET catalog_track='external_seed'",
    "UPDATE catalog_products SET source_system='external_product_seeds_mirror_v1'",
    "UPDATE catalog_products SET pdp_scope='external'",
    "UPDATE catalog_products SET canonical_url='https://unbound.example/products/serum'",
    "UPDATE catalog_products SET title='<private>'",
    "UPDATE catalog_products SET product_payload='{\"market\":\"JP\"}'",
    "UPDATE catalog_offers SET suppressed_at=now()",
    "UPDATE catalog_offers SET is_first_party=false",
    "UPDATE catalog_offers SET offer_type='retailer'",
    "UPDATE catalog_offers SET offer_mode='affiliate'",
    "UPDATE catalog_offers SET source_domain='unknown.example'",
    "UPDATE catalog_offers SET excluded_by_admission_id=2",
    "UPDATE catalog_offers SET currency='HKD'",
    "UPDATE catalog_offers SET offer_payload='{\"validated_at\":\"affiliate_feed:grant\"}'",
    "UPDATE catalog_skus SET suppressed_at=now()",
    "UPDATE catalog_skus SET source_product_id='other'",
    "UPDATE catalog_skus SET merchant_id='other'",
  ])('fresh denial applies to every lookup after %s', async mutation => {
    expect(await read(detail)).toEqual([expected]);
    await run(mutation);
    for (const args of [detail, search, alternatives, byUrl]) expect(await read(args)).toEqual([]);
  });

  test('only a matching store grant is usable', async () => {
    await run(`UPDATE commerce_index_sources SET source_config_json='{"store_id":"store_a","allow_discovery":true}'`);
    expect(await read(detail)).toEqual([expected]);
  });

  test('no inferred market price for unknown default, no cross-market fallback', async () => {
    await run("UPDATE catalog_offers SET offer_payload='{}'");
    expect(await read(detail)).toEqual([{
      product_id: expected.product_id, title: expected.title, product_url: expected.product_url, brand: expected.brand,
    }]);
    await run(`UPDATE catalog_products SET product_payload='{}';
      UPDATE catalog_offers SET offer_payload='{"market_provenance":"platform_default_unknown"}'`);
    const { price, currency, availability, ...identity } = expected;
    expect(await read(detail)).toEqual([identity]);
    expect(await read({ ...detail, market:'CA' })).toEqual([]);
    await run(`UPDATE catalog_offers SET market='CA', currency='CAD', offer_mode='merchant_view_only',
              offer_payload='{"market_provenance":"merchant_store_view"}'`);
    expect(await read({ ...detail, market:'CA' })).toEqual([{ ...expected, currency:'CAD' }]);
    expect(await read(detail)).toEqual([]);
  });

  test('multiple options never create a selected price or ambiguous stock claim', async () => {
    await run(`INSERT INTO catalog_skus(product_key,sku_key,source_product_id) VALUES ('p','second','1');
      INSERT INTO catalog_offers(product_key,sku_key,merchant_effective_price,availability,inventory_quantity)
        VALUES ('p','second',18,'sold_out',0);`);
    const { price, currency, availability, ...identity } = expected;
    expect(await read(detail)).toEqual([identity]);
    await run("UPDATE catalog_offers SET is_first_party=false WHERE sku_key='second'");
    expect(await read(detail)).toEqual([]);
  });
});
