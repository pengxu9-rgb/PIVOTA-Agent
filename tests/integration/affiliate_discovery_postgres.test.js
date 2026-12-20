'use strict';

// Exercise real PG casts, joins and JSON operators in an isolated transaction.
// Every fixture, including the policy function, is local to this connection.
const { Client } = require('pg');
const { searchApprovedAffiliate } = require('../../src/services/recallAffiliate');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const agentId = 'agent_1234567890abcdef';
const program = 'afp_aaaaaaaaaaaaaaaaaaaaaaaa';
const domain = 'shop.example';
const env = {
  RECALL_SOURCE_AFFILIATE: 'on',
  MCP_FEDERATED_DISCOVERY_AGENT_IDS: agentId,
  RECALL_AFFILIATE_GRANTS_JSON: JSON.stringify([[agentId, program, 'impact', '007', domain, 'US']]),
};

const fixture = `
  SET LOCAL search_path = pg_temp;
  SET LOCAL statement_timeout = '3s';
  CREATE TEMP TABLE affiliate_programs(id varchar(40), network varchar(32), advertiser_id varchar(64),
    merchant_domains text, status varchar(16), software_publishers_allowed varchar(16),
    revenue_share_allowed varchar(16), publisher_id_links_live boolean, live_at timestamptz);
  CREATE TEMP TABLE catalog_products(product_key text, content_key text, merchant_id text, platform text,
    source_system text, source_ref text, source_product_id text, source_domain text, sync_status text,
    suppression_reason text, last_seen_in_sync_at timestamptz, product_payload jsonb, title text,
    brand text, canonical_url text, excluded_by_admission_id bigint, suppressed_at timestamptz, pivota_signature_id text);
  CREATE TEMP TABLE catalog_skus(sku_key text, product_key text, merchant_id text, source_domain text,
    suppression_reason text, suppressed_at timestamptz);
  CREATE TEMP TABLE catalog_offers(sku_key text, product_key text, merchant_id text, source_domain text,
    suppression_reason text, suppressed_at timestamptz, source_system text, offer_payload jsonb,
    market varchar(8), currency varchar(8), offer_type text, offer_mode text, excluded_by_admission_id bigint);
  CREATE TEMP TABLE catalog_merchants(merchant_id text, status text);
  CREATE TEMP TABLE index_pipeline_state(content_key text, serving_eligible boolean, pipeline_stage text,
    blocker_code text, content_quality_score numeric, quality_scored_at timestamptz, last_extracted_at timestamptz);
  CREATE TEMP TABLE external_product_seeds(id text, external_product_id text, status text, domain text,
    attached_product_key text, updated_at timestamptz, created_at timestamptz, seed_kind text, seed_data jsonb);
  CREATE TEMP TABLE pdp_identity_listing(merchant_id text, product_id text, source_listing_ref text,
    identity_status text, identity_confidence numeric, live_read_enabled bool, review_required bool,
    sellable_item_group_id text, product_line_id text, review_family_id text);
  CREATE TEMP TABLE merchant_stores(merchant_id text, platform text, domain text, status text,
    last_sync timestamptz, is_primary bool, created_at timestamptz, store_id text);
  CREATE TEMP TABLE pdp_identity_override(id text, source_listing_ref text, action_type text,
    active bool, updated_at timestamptz, created_at timestamptz);
  CREATE TEMP TABLE content_canonical_election(content_key text, canonical_sig_id text);
  CREATE TEMP TABLE catalog_source_quarantine(quarantine_id text, match_type text, match_value text,
    state text, expires_at timestamptz);
  CREATE TEMP TABLE exclusions(key text);
  CREATE FUNCTION pg_temp.seller_exclusion_for_row(text,text,text,text) RETURNS bigint
    LANGUAGE sql AS $$ SELECT 1::bigint FROM exclusions WHERE key = $1 OR key = $4 LIMIT 1 $$;

  INSERT INTO affiliate_programs VALUES ('${program}','impact','007','["shop.example"]','approved',
    'allowed','allowed',true,now());
  INSERT INTO catalog_merchants VALUES ('merch_obs_23269ae9153a5402','observed'),
    ('agent_seed::retailer::shop.example','active');
  INSERT INTO catalog_products VALUES ('ext:retailer:sku','content1','merch_obs_23269ae9153a5402',
    'external_seed','catalog_enrichment_agent_v1','seed1','retailer:sku','shop.example','live',null,now(),
    '{}','Berry Balm','Fruit','https://shop.example/products/berry',null,null,null);
  INSERT INTO catalog_skus VALUES ('sku','ext:retailer:sku','merch_obs_23269ae9153a5402','shop.example');
  INSERT INTO catalog_offers VALUES ('sku','ext:retailer:sku','agent_seed::retailer::shop.example',
    'shop.example',null,null,'catalog_enrichment_agent_v1',
    '{"domain":"shop.example","validated_at":"affiliate_feed:impact",
      "canonical_url":"https://shop.example/products/berry","destination_url":"https://track.example/secret",
      "affiliate_binding":{"network":"impact","program_id":"${program}","advertiser_id":"007","market":"US"}}',
    'US','USD','retailer','redirect');
  INSERT INTO index_pipeline_state VALUES ('content1',true,'serving',null,0.95,now(),now());
  INSERT INTO external_product_seeds VALUES ('1','seed1','active','shop.example','ext:retailer:sku',
    now(),now(),'cross','{}');
  INSERT INTO pdp_identity_listing VALUES ('merch_obs_23269ae9153a5402','seed1','listing1','approved',
    0.95,true,false,'group1','line1','family1');
`;

(url ? describe : describe.skip)('approved affiliate discovery on PostgreSQL', () => {
  let db;
  const queryWithBudget = (sql, params, { timeoutMs }) => {
    expect(timeoutMs).toBe(400);
    return db.query(sql.replaceAll('public.seller_exclusion_for_row', 'pg_temp.seller_exclusion_for_row')
      .replace('similarity(lower(', 'public.similarity(lower('), params);
  };
  const read = () => searchApprovedAffiliate(
    { query: 'berry', market: 'US', currency: 'USD', agentId }, { env, queryWithBudget },
  );
  beforeAll(async () => {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw Error('Requires local test database');
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query('BEGIN');
    await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await db.query(fixture);
  });
  afterAll(async () => {
    if (db) {
      try { await db.query('ROLLBACK'); } finally { await db.end(); }
    }
  });
  beforeEach(async () => { await db.query('SAVEPOINT clean'); });
  afterEach(async () => { await db.query('ROLLBACK TO SAVEPOINT clean'); });

  test('one clean link with a minted seller and separately bound offer merchant', async () => {
    await expect(read()).resolves.toEqual([{
      title: 'Berry Balm', brand: 'Fruit', product_url: 'https://shop.example/products/berry',
      merchant_domain: domain, source: 'affiliate',
    }]);
  });

  test.each([
    "UPDATE affiliate_programs SET status='paused'",
    "UPDATE affiliate_programs SET network='other'",
    "UPDATE affiliate_programs SET advertiser_id='7'",
    "UPDATE affiliate_programs SET id='afp_bbbbbbbbbbbbbbbbbbbbbbbb'",
    "UPDATE affiliate_programs SET merchant_domains='[\"shop.example.evil\"]'",
    "UPDATE affiliate_programs SET live_at=now()+interval '1 hour'",
    "UPDATE affiliate_programs SET software_publishers_allowed='unknown'",
    "UPDATE affiliate_programs SET revenue_share_allowed='denied'",
    "UPDATE affiliate_programs SET publisher_id_links_live=false",
    "UPDATE catalog_offers SET offer_payload=offer_payload-'affiliate_binding'",
    "UPDATE catalog_offers SET offer_payload=jsonb_set(offer_payload,'{affiliate_binding,market}','\"GB\"')",
    "UPDATE catalog_offers SET offer_payload=jsonb_set(offer_payload,'{affiliate_binding,advertiser_id}','7')",
    "UPDATE catalog_offers SET currency='CAD'",
    "UPDATE catalog_offers SET market='CA'",
    "UPDATE catalog_offers SET excluded_by_admission_id=1",
    "UPDATE catalog_products SET excluded_by_admission_id=1",
    "UPDATE catalog_products SET canonical_url='https://shop.example/products/other'",
    "UPDATE catalog_skus SET suppressed_at=now()",
    "UPDATE catalog_merchants SET status='suspended' WHERE status='active'",
    "UPDATE catalog_merchants SET status='suspended' WHERE status='observed'",
    "UPDATE index_pipeline_state SET serving_eligible=false",
    "UPDATE pdp_identity_listing SET review_required=true",
    `UPDATE external_product_seeds SET seed_data='{"snapshot":{"source_unavailable_v1":{"status":"source_unavailable"}}}'`,
    "INSERT INTO catalog_source_quarantine VALUES ('id','domain','shop.example','active',null)",
    "UPDATE external_product_seeds SET status='inactive'",
    "INSERT INTO exclusions VALUES ('shop.example')",
    "INSERT INTO exclusions VALUES ('merch_obs_23269ae9153a5402')",
    "INSERT INTO exclusions VALUES ('agent_seed::retailer::shop.example')",
  ])('revocation stops distribution immediately, %s', async (statement) => {
    await db.query(statement);
    await expect(read()).resolves.toEqual([]);
  });
});
