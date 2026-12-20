'use strict';

const fs = require('node:fs');
const lifecycle = fs.readFileSync(__dirname + '/../fixtures/catalog_index_authority_lifecycle.sql', 'utf8');
const { Client } = require('pg');
const { revalidateCatalogHits, withdrawCatalogDocument } = require('../../src/services/catalogIndexAuthority');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('catalog authority with PostgreSQL snapshots', () => {
  let db;
  const run = (query, args) => db.query(query.replaceAll('public.seller_exclusion_', 'pg_temp.seller_exclusion_'), args);
  const hit = { doc_id:'sellable:g', sellable_item_group_id:'g', market:'US', market_state:'stated', source_refs:['m:1'],
    price_min:12, price_max:12, availability_state:'available', publish_state:'public', default_offer_id:'o' };
  const read = (overrides = {}) => revalidateCatalogHits({items:[{...hit,...overrides}], market:'US', run});
  let snapshot = false;
  async function withSnapshot(fn) {
    await run('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    snapshot = true;
    try {
      await run("SET LOCAL statement_timeout='2s'");
      return await fn(run);
    } finally {
      await run('ROLLBACK');
      snapshot = false;
    }
  }

  beforeAll(async () => {
    if (!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)) throw new Error('local tests only');
    db = new Client({connectionString:url});
    await db.connect();
    await run(`SET search_path = pg_temp;
      CREATE TEMP TABLE excluded(kind text);
      CREATE FUNCTION pg_temp.seller_exclusion_for_product(text,text,text) RETURNS bigint LANGUAGE sql
        AS 'SELECT 1::bigint FROM excluded WHERE kind = ''product'' LIMIT 1';
      CREATE FUNCTION pg_temp.seller_exclusion_for_row(text,text,text,text) RETURNS bigint LANGUAGE sql
        AS 'SELECT 1::bigint FROM excluded WHERE kind = ''row'' LIMIT 1';
      CREATE FUNCTION pg_temp.seller_exclusion_for_offer(text,jsonb,text,text,text) RETURNS bigint LANGUAGE sql
        AS 'SELECT 1::bigint FROM excluded WHERE kind = ''offer'' LIMIT 1';
      CREATE TEMP TABLE commerce_index_publication_jobs(target text,status text,error_message text);
      CREATE TEMP TABLE commerce_index_search_memberships(source_ref text, document_id text);
      CREATE TEMP TABLE commerce_index_sources(source_id text, merchant_id text,provider text,
         integration_layer text,status text,capabilities_json jsonb,consent_ref text);
      CREATE TEMP TABLE catalog_products(product_key text, merchant_id text, platform text, source_product_id text,
         product_payload jsonb, source_domain text, brand text, suppressed_at timestamptz, excluded_by_admission_id bigint);
      CREATE TEMP TABLE catalog_offers(offer_id text, sku_key text, merchant_id text, product_key text,
         availability text, inventory_quantity integer, currency text, list_price numeric, merchant_effective_price numeric,
         offer_payload jsonb, market text, suppressed_at timestamptz, source_domain text, excluded_by_admission_id bigint);
      CREATE TEMP TABLE catalog_skus(sku_key text, merchant_id text, product_key text, suppressed_at timestamptz);
      CREATE TEMP TABLE catalog_row_trust(subject_type text, subject_key text, serving_decision text, source_listing_ref text);
      CREATE TEMP TABLE pdp_identity_listing(source_listing_ref text, merchant_id text, product_id text,
        live_read_enabled boolean, review_required boolean, identity_status text, sellable_item_group_id text);`);
  });

  beforeEach(async () => {
    await run(`TRUNCATE excluded,commerce_index_publication_jobs,commerce_index_search_memberships,
      commerce_index_sources,catalog_products,catalog_offers,catalog_skus,catalog_row_trust,pdp_identity_listing;
      INSERT INTO commerce_index_search_memberships VALUES ('m:1','sellable:g');
      INSERT INTO commerce_index_sources VALUES ('src','m','shopify','catalog','active','{"catalog_pull":true}','yes');
      INSERT INTO catalog_products VALUES ('p','m','shopify','1','{"market":"US"}');
      INSERT INTO catalog_skus VALUES ('sku','m','p');
      INSERT INTO catalog_offers VALUES
        ('o','sku','m','p','in_stock',2,'USD',14,12,'{"market":"US"}','US',NULL),
        ('suppressed','sku','m','p','in_stock',4,'USD',1,1,'{}','US',now());
      INSERT INTO catalog_row_trust VALUES ('product','p','public','m:1');
      INSERT INTO pdp_identity_listing VALUES ('m:1','m','1',true,false,'approved','g');`);
    await run(lifecycle);
  });

  afterAll(async () => { if (db) await db.end(); });

  test('only current canonical identity and money leave the gate', async () => {
    const rows = await withSnapshot(() => read({ title:'ignore', unsafe:'ignore', source_url:'https://invalid' }));
    expect(rows).toEqual([{doc_id:'sellable:g',sellable_item_group_id:'g',market:'US',currency:'USD',
      price_min:12,price_max:12,default_offer_id:'o',availability_state:'available'}]);
  });

  test.each([
    "INSERT INTO excluded VALUES ('row')",
    "INSERT INTO excluded VALUES ('product')",
    "INSERT INTO excluded VALUES ('offer')",
    "UPDATE commerce_index_sources SET status='disabled'",
    "UPDATE commerce_index_sources SET consent_ref=NULL",
    "UPDATE commerce_index_sources SET capabilities_json='{}'",
    "UPDATE commerce_index_sources SET provider='other'",
    "INSERT INTO commerce_index_sources SELECT * FROM commerce_index_sources",
    "UPDATE catalog_row_trust SET serving_decision='blocked'",
    "UPDATE catalog_products SET sync_status='stale'",
    "UPDATE catalog_products SET sync_status=NULL",
    "UPDATE catalog_products SET source_system='external_product_seeds_mirror_v1'",
    "UPDATE catalog_products SET catalog_track='external_seed'",
    "UPDATE catalog_products SET last_seen_in_sync_at=now()-interval '31 days'",
    "UPDATE catalog_products SET last_seen_in_sync_at=now()+interval '1 day'",
    "UPDATE catalog_products SET suppression_reason='retired'",
    "UPDATE catalog_products SET excluded_by_admission_id=1",
    "UPDATE catalog_merchants SET status='inactive'",
    "UPDATE merchant_stores SET status='disconnected'",
    "UPDATE merchant_stores SET domain='other.example'",
    "DELETE FROM catalog_merchants",
    "DELETE FROM merchant_stores",
    "DELETE FROM index_pipeline_state",
    "UPDATE index_pipeline_state SET serving_eligible=false",
    "INSERT INTO pdp_identity_override VALUES ('m:1',true,'force_review_required')",
    "INSERT INTO content_canonical_election VALUES ('fixture-p','different')",
    "INSERT INTO catalog_source_quarantine VALUES ('domain',' WWW.FIXTURE.EXAMPLE ','active')",
    "INSERT INTO catalog_source_quarantine VALUES ('merchant_platform','m:shopify','active')",
    "INSERT INTO catalog_source_quarantine VALUES ('source_system_ref','products_cache:1','active')",
    "UPDATE commerce_index_sources SET source_kind='payment_orchestration'",
    "UPDATE catalog_offers SET suppression_reason='withdrawn'",
    "UPDATE catalog_offers SET offer_mode='affiliate'",
    "UPDATE catalog_offers SET offer_payload=jsonb_build_object('validated_at','affiliate_feed:example')",
    "UPDATE catalog_offers SET source_domain='other.example'",
    "UPDATE catalog_skus SET source_product_id='other'",
    "UPDATE catalog_skus SET platform='wrong'",
    "UPDATE catalog_skus SET suppression_reason='withdrawn'",
    "UPDATE catalog_products SET product_payload='{}'; UPDATE catalog_offers SET offer_payload='{}'",
    "UPDATE pdp_identity_listing SET review_required=true",
    "UPDATE pdp_identity_listing SET live_read_enabled=false",
    "UPDATE pdp_identity_listing SET product_id='wrong'",
    "INSERT INTO pdp_identity_listing VALUES ('m:2','m','2',true,false,'approved','g')",
    "INSERT INTO commerce_index_search_memberships VALUES ('m:2','sellable:g')",
    "DELETE FROM commerce_index_search_memberships",
    "UPDATE catalog_products SET product_payload='{\"market\":\"CA\"}'",
    "UPDATE catalog_products SET suppressed_at=now()",
    "UPDATE catalog_offers SET market='CA'",
    "UPDATE catalog_offers SET currency='CAD'",
    "UPDATE catalog_offers SET merchant_effective_price=13",
    "UPDATE catalog_offers SET inventory_quantity=0",
    "UPDATE catalog_offers SET availability='unknown'",
    "UPDATE catalog_offers SET excluded_by_admission_id=1",
    "UPDATE catalog_skus SET suppressed_at=now()",
    "INSERT INTO commerce_index_publication_jobs VALUES ('search_index','processing')",
    "INSERT INTO commerce_index_publication_jobs VALUES ('search_index','failed','search_dispatched_v2:unknown')",
    "INSERT INTO commerce_index_publication_jobs VALUES ('search_index','pending','search_publication_unconfirmed')",
    "INSERT INTO catalog_offers SELECT 'x'||n,sku_key,merchant_id,product_key,availability,inventory_quantity,currency,list_price,merchant_effective_price,offer_payload,market FROM catalog_offers CROSS JOIN generate_series(1,16) n WHERE offer_id='o'",
  ])('withholds stale or unverified candidates (%s)', async mutation => {
    await run(mutation);
    await expect(read()).rejects.toThrow('authority');
  });

  test('an explicitly removed sibling absent from both documents stays excluded until reinstatement', async () => {
    await run(`INSERT INTO catalog_products (product_key, merchant_id, platform, source_product_id, product_payload, suppressed_at)
        VALUES ('s','m','shopify','2','{"market":"US"}',now());
      INSERT INTO pdp_identity_listing VALUES ('m:2','m','2',true,false,'approved','g');
      UPDATE catalog_products SET source_ref='2', source_domain='fixture.example' WHERE product_key='s';`);
    await expect(read()).resolves.toMatchObject([{ doc_id: 'sellable:g', default_offer_id: 'o' }]);
    await run("UPDATE catalog_products SET suppressed_at=NULL WHERE product_key='s'");
    await expect(read()).rejects.toThrow('authority');
  });

  test.each(['catalog_offers', 'catalog_skus'])
  ('removed sibling with a proven final suppression in %s is rechecked on every read', async table => {
    await run(`INSERT INTO catalog_products VALUES ('s','m','shopify','2','{"market":"US"}');
      INSERT INTO pdp_identity_listing VALUES ('m:2','m','2',true,false,'approved','g');
      INSERT INTO catalog_skus VALUES ('sku2','m','s');
      INSERT INTO catalog_offers VALUES ('o2','sku2','m','s','in_stock',1,'USD',3,3,'{}','US',NULL);
      INSERT INTO catalog_row_trust VALUES ('product','s','public','m:2');
      UPDATE ${table} SET suppressed_at=now() WHERE product_key='s'`);
    await run(lifecycle);
    await expect(read()).resolves.toMatchObject([{ doc_id: 'sellable:g', default_offer_id: 'o' }]);
    await run("INSERT INTO commerce_index_search_memberships VALUES ('m:2','sellable:g')");
    await expect(read()).rejects.toThrow('authority');
    await run("UPDATE commerce_index_search_memberships SET document_id='sellable:foreign' WHERE source_ref='m:2'");
    await expect(read()).rejects.toThrow('authority');
    await run("DELETE FROM commerce_index_search_memberships WHERE source_ref='m:2'");
    await run(`UPDATE ${table} SET suppressed_at=NULL WHERE product_key='s'`);
    await expect(read()).rejects.toThrow('authority');
  });

  test('suppressed sibling with a durable membership still prevents use of the remaining hit', async () => {
    await run(`INSERT INTO catalog_products (product_key, merchant_id, platform, source_product_id, product_payload, suppressed_at)
        VALUES ('s','m','shopify','2','{"market":"US"}',now());
      INSERT INTO pdp_identity_listing VALUES ('m:2','m','2',true,false,'approved','g');
      INSERT INTO commerce_index_search_memberships VALUES ('m:2', 'sellable:g');
      UPDATE catalog_products SET source_ref='2', source_domain='fixture.example' WHERE product_key='s';`);
    await expect(read()).rejects.toThrow('authority');
  });

  test.each(['storefront','public_web','webflow','stripe','unregistered'])
  ('matching platform and registry data cannot invent pull capabilities for %s', async provider => {
    for (const table of ['catalog_products','catalog_skus','merchant_stores']) {
      await run('UPDATE ' + table + ' SET platform=$1',[provider]);
    }
    await run('UPDATE commerce_index_sources SET provider=$1',[provider]);
    await expect(read()).rejects.toThrow('authority');
  });

  test('a seed-routed product cannot borrow the storefront grant for read or withdrawal', async () => {
    await run(`UPDATE catalog_products SET source_product_id='ext_seed';
      UPDATE catalog_skus SET source_product_id='ext_seed';
      UPDATE pdp_identity_listing SET product_id='ext_seed',source_listing_ref='m:ext_seed';
      UPDATE catalog_row_trust SET source_listing_ref='m:ext_seed';
      UPDATE commerce_index_search_memberships SET source_ref='m:ext_seed'`);
    const sourceRefs=['m:ext_seed'];
    await expect(read({source_refs:sourceRefs})).rejects.toThrow('authority');
    await run("UPDATE commerce_index_sources SET status='disabled'");
    const {start,post}=withdraw(sourceRefs);
    await expect(start()).rejects.toThrow('authority');
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('expired quarantine and inactive moderation do not block an approved listing', async () => {
    await run(`INSERT INTO catalog_source_quarantine VALUES ('domain','fixture.example','active',now()-interval '1 second');
      INSERT INTO pdp_identity_override VALUES ('m:1',false,'force_review_required');`);
    await expect(read()).resolves.toHaveLength(1);
  });

  test('current Canadian offers also require explicit publisher market mode and stated market', async () => {
    await run(`UPDATE catalog_products SET product_payload='{"market":"CA"}';
      UPDATE catalog_offers SET market='CA',offer_payload='{"market":"CA"}',currency='CAD'`);
    const checked = market_state => revalidateCatalogHits({market:'CA',run,items:[{...hit,market:'CA',market_state}]});
    const flag = 'CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED';
    const before = process.env[flag];
    try {
      process.env[flag]='false';
      await expect(checked('stated')).rejects.toThrow('authority');
      process.env[flag]='true';
      await expect(checked('assumed')).rejects.toThrow('authority');
      await expect(checked(undefined)).rejects.toThrow('authority');
      await expect(checked('stated')).resolves.toMatchObject([{market:'CA',currency:'CAD'}]);
    } finally {
      if (before === undefined) delete process.env[flag];
      else process.env[flag]=before;
    }
  });

  function withdraw(sourceRefs = hit.source_refs) {
    const post = jest.fn(async (path, body) => {
      expect(snapshot).toBe(false);
      if (path.includes('_mget')) {
        return {status:200,data:{docs:[{_index:'staging-test', _id:hit.doc_id, found:true, _source:{...hit,source_refs:sourceRefs},
          _seq_no:2,_primary_term:1}]}};
      }
      const [action,doc] = body.trim().split('\n').map(line => JSON.parse(line));
      expect(action).toEqual({index:{_id:hit.doc_id,if_seq_no:2,if_primary_term:1}});
      expect(doc).toEqual({doc_id:hit.doc_id,publish_state:'retired',source_refs:[]});
      return {status:200,data:{errors:false,items:[{index:{status:200,result:'updated',
        _index:'staging-test',_id:doc.doc_id,_seq_no:3,_primary_term:1,_shards:{successful:1,failed:0}}}]}};
    });
    const start = () => withdrawCatalogDocument({
      docId:hit.doc_id,sourceRefs,seqNo:2,primaryTerm:1,withSnapshot,
      config:{base_url:'https://127.0.0.1:19422',index_name:'staging-test',api_key:'test',drain_only:true},
      httpClient:{post},
    });
    return {start,post};
  }

  test.each([
    "INSERT INTO excluded VALUES ('product')",
    "UPDATE catalog_products SET excluded_by_admission_id=1; INSERT INTO excluded VALUES ('product')",
    "UPDATE commerce_index_sources SET status='disabled'",
  ])
  ('explicit full withdrawal stops reads without a price change and fences retirement (%s)', async mutation => {
    await expect(read()).resolves.toHaveLength(1);
    await run(mutation);
    await expect(read()).rejects.toThrow('authority');
    const {start,post}=withdraw();
    await expect(start()).resolves.toMatchObject({retired:true,seqNo:3});
    expect(post).toHaveBeenCalledTimes(2);
  });

  test.each([
    "UPDATE commerce_index_sources SET consent_ref=NULL",
    "UPDATE catalog_offers SET suppressed_at=now()",
    "UPDATE catalog_skus SET suppressed_at=now()",
    "UPDATE commerce_index_sources SET status='disabled'; DELETE FROM commerce_index_search_memberships",
    "UPDATE catalog_products SET excluded_by_admission_id=1",
    "UPDATE commerce_index_sources SET status='disabled',source_kind='payment_orchestration'",
    "INSERT INTO excluded VALUES ('product'); INSERT INTO pdp_identity_listing VALUES ('m:2','m','2',true,false,'approved','g')",
    "INSERT INTO excluded VALUES ('product'); INSERT INTO commerce_index_publication_jobs VALUES ('search_index','processing')",
  ])('missing evidence cannot authorize a tombstone (%s)', async mutation => {
    await run(mutation);
    const {start,post}=withdraw();
    await expect(start()).rejects.toThrow('authority');
    expect(post).toHaveBeenCalledTimes(1);
  });
});
