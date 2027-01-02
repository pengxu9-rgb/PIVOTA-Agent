'use strict';

const { Client } = require('pg');
const { searchCatalogByName } = require('../../src/services/catalogNameSearch');
const { identitySql } = require('../../src/services/canonicalSearchQualitySql');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('name search before the catalog candidate cap', () => {
  let db;
  beforeAll(async () => {
    const client = new Client({ connectionString: url });
    if (!['localhost', '127.0.0.1', '::1'].includes(client.host)) throw new Error('local tests only');
    await client.connect();
    db = client;
    await db.query(`
      SET search_path = pg_temp;
      CREATE TEMP TABLE catalog_merchants(merchant_id text, merchant_name text, status text, indexable boolean);
      CREATE TEMP TABLE merchant_stores(merchant_id text, status text, domain text, platform text);
      CREATE TEMP TABLE index_pipeline_state(content_key text, serving_eligible boolean);
      CREATE TEMP TABLE catalog_products(
        product_key text PRIMARY KEY, merchant_id text, platform text, source_product_id text,
        title text, description text, brand text, product_type text, category text, category_path text,
        canonical_url text, pivota_canonical_url text, pivota_signature_id text, image_url text,
        catalog_track text, source_system text, source_domain text, name_norm text,
        product_payload jsonb, content_key text, suppression_reason text, suppressed_at timestamptz, sync_status text, recall_market text);
      CREATE TEMP TABLE catalog_skus(
        sku_key text, source_variant_id text, product_key text, merchant_id text, platform text,
        source_product_id text, currency text, suppression_reason text, suppressed_at timestamptz);
      CREATE TEMP TABLE catalog_offers(
        sku_key text, merchant_id text, suppression_reason text, is_first_party boolean, price_checked_at timestamptz,
        offer_id text, offer_payload jsonb, product_key text, currency text, market text, merchant_effective_price numeric,
        list_price numeric, availability text, inventory_quantity int, suppressed_at timestamptz, source_system text);
      CREATE TEMP TABLE external_product_seeds(
        id text, external_product_id text, title text, domain text, canonical_url text, destination_url text,
        image_url text, price_amount numeric, price_currency text, availability text, market text,
        attached_product_key text, seed_data jsonb, search_text text, status text);

      INSERT INTO index_pipeline_state VALUES ('visible', true), ('held', false);
      -- Make the old unordered LIMIT encounter the distractors first.
      SET enable_indexscan = off;
      SET enable_bitmapscan = off;
      SET enable_hashjoin = off;
      SET enable_mergejoin = off;
      INSERT INTO catalog_products(product_key, merchant_id, title, content_key)
        SELECT 'item-' || i, 'north', 'Other ' || i || ' Mist', 'visible' FROM generate_series(1, 200) i;
      INSERT INTO catalog_products(product_key, merchant_id, title, brand, content_key)
        SELECT 'zz-' || id, CASE WHEN id = 'south' THEN 'south' ELSE 'north' END,
          CASE WHEN id = 'type' THEN 'Rose Glow' ELSE 'Rose Glow Mist' END, 'PIXI BEAUTY',
          CASE WHEN id = 'held' THEN 'held' ELSE 'visible' END
        FROM unnest(ARRAY['rose', 'held', 'south', 'price', 'market', 'currency', 'empty', 'sold', 'unknown',
          'pin', 'options', 'snapshot', 'type', 'wrong-owner', 'held-sku', 'held-offer', 'held-product', 'stale']) id;
      INSERT INTO catalog_products(product_key, merchant_id, title, brand, content_key)
        VALUES ('zz-accent', 'north', 'Crème • Glow — Mist', 'Velvé Lumière', 'visible');
      UPDATE catalog_products SET
        platform = 'shopify', source_product_id = product_key,
        sync_status = CASE WHEN product_key = 'zz-stale' THEN 'stale' ELSE 'live' END,
        suppression_reason = CASE WHEN product_key = 'zz-held-product' THEN 'held' END,
        canonical_url = 'https://shop.example/products/' || product_key ||
          CASE WHEN product_key = 'zz-pin' THEN '?variant=101' ELSE '' END,
        product_payload = CASE product_key
          WHEN 'zz-options' THEN '{"variants":[{"id":"101"},{"id":"102"}]}'::jsonb
          WHEN 'zz-snapshot' THEN '{"seed_data":{"snapshot":{"selected_variant_id":"101"}}}'::jsonb END,
        product_type = CASE WHEN product_key = 'zz-type' THEN 'Mist' ELSE 'Skincare' END;
      -- Migration 260 stores title + product type, without the brand.
      UPDATE catalog_products SET name_norm = ${identitySql("concat_ws(' ', title, product_type)")};
      INSERT INTO catalog_skus(sku_key, source_variant_id, product_key, merchant_id, platform,
        source_product_id, currency, suppression_reason)
        SELECT product_key || '-sku', '102', product_key,
          CASE WHEN product_key = 'zz-wrong-owner' THEN 'other' ELSE merchant_id END,
          platform, source_product_id, 'USD', CASE WHEN product_key = 'zz-held-sku' THEN 'held' END
        FROM catalog_products;
      INSERT INTO catalog_offers(offer_id, product_key, sku_key, merchant_id, suppression_reason,
        currency, market, list_price, availability, inventory_quantity)
        SELECT product_key, product_key, product_key || '-sku', merchant_id,
          CASE WHEN product_key = 'zz-held-offer' THEN 'held' END,
          CASE WHEN product_key = 'zz-currency' THEN 'EUR' ELSE 'USD' END,
          CASE WHEN product_key = 'zz-market' THEN 'JP' ELSE 'US' END,
          CASE WHEN product_key = 'zz-price' THEN 500 ELSE 20 END,
          CASE product_key WHEN 'zz-sold' THEN 'sold-out' WHEN 'zz-unknown' THEN 'unknown' ELSE 'available' END,
          CASE product_key WHEN 'zz-empty' THEN 0 WHEN 'zz-unknown' THEN NULL ELSE 3 END
        FROM catalog_products;
      INSERT INTO external_product_seeds(id, external_product_id, title, search_text, price_amount,
        price_currency, availability, market, status)
        VALUES ('seed', 'seed', 'Spring Mist', 'spring mist', 12, 'USD', 'available', 'US', 'active');
      ANALYZE catalog_products;
    `);
  });
  afterAll(async () => { await db?.end(); });

  async function read(query, filters = {}) {
    const calls = [];
    let failure;
    const result = await searchCatalogByName({ query, market: 'US', page_size: 10, ...filters }, {
      env: {},
      queryWithBudget: async (sql, params) => {
        try {
          const response = await db.query(sql, params);
          calls.push(response.rows);
          return response;
        } catch (err) {
          failure = err;
          throw err;
        }
      },
    });
    if (failure) throw failure;
    const keys = calls[0].map(row => row.product_key);
    expect(keys).toHaveLength(40);
    expect(new Set(keys).size).toBe(40);
    return { result, calls, keys };
  }

  test.each([
    ['Rose Glow Mist', 'zz-rose'],
    ['PIXI BEAUTY Rose Glow Mist', 'zz-rose'],
    ['Velve Lumiere Creme Glow Mist', 'zz-accent'],
  ])('reserves only eligible, in-stock exact names for %s', async (query, expected) => {
    const { result, calls, keys } = await read(query, { merchant_id: 'north', price_max: 30 });
    expect(calls).toHaveLength(1);
    expect(keys.filter(key => key.startsWith('zz-'))).toEqual([expected]);
    expect(result.products[0]).toMatchObject({ product_key: expected, in_stock: true, name_match: { exact: true } });
  });

  test('expired copy on a catalog product blocks its exact name even without a description column value', async () => {
    const cases = [
      { description: 'EXP 2000-01-01' },
      { snapshot: { description: 'EXP 2000-01-01' } },
      { description: 'EXP 2099-01-01' },
    ];
    const actual = [];
    try {
      for (const payload of cases) {
        await db.query("UPDATE catalog_products SET product_payload = $1::jsonb WHERE product_key = 'zz-rose'", [JSON.stringify(payload)]);
        const { result } = await read('Rose Glow Mist', { merchant_id: 'north', price_max: 30 });
        actual.push(result.products.some(row => row.product_key === 'zz-rose'));
      }
    } finally {
      await db.query("UPDATE catalog_products SET product_payload = NULL WHERE product_key = 'zz-rose'");
    }
    expect(actual).toEqual([false, false, true]);
  });

  test('keeps the entire bounded ordinary pool when no exact name exists', async () => {
    const { result, calls, keys } = await read('Spring Mist');
    expect(calls).toHaveLength(2);
    expect(keys.every(key => key.startsWith('item-'))).toBe(true);
    expect(result.products[0]).toMatchObject({ source_table: 'external_product_seeds', title: 'Spring Mist' });
  });

  test('a catalog offer retains its own matching URL aliases and refuses conflicting ones', async () => {
    const root = 'https://shop.example/products/zz-south';
    const prices = [];
    try {
      for (const key of ['variant_id', 'variantId', 'sku_id', 'skuId']) {
        for (const id of ['102', '999']) {
          await db.query("UPDATE catalog_products SET canonical_url=$1 WHERE product_key='zz-south'",
            [root + '?' + key + '=' + id]);
          const result = await searchCatalogByName({
            query: 'Rose Glow Mist', market: 'US', merchant_id: 'south', price_max: 30, page_size: 10,
          }, { env: {}, queryWithBudget: (sql, params) => db.query(sql, params) });
          prices.push(result.products.find(row => row.product_key === 'zz-south')?.price);
        }
      }
    } finally {
      await db.query("UPDATE catalog_products SET canonical_url=$1 WHERE product_key='zz-south'", [root]);
    }
    expect(prices).toEqual([20, undefined, 20, undefined, 20, undefined, 20, undefined]);
  });

  test('a matching alias cannot bypass the unpinned priority reservation in a saturated pool', async () => {
    const root = 'https://shop.example/products/zz-rose';
    try {
      await db.query("UPDATE catalog_products SET canonical_url=$1 WHERE product_key='zz-rose'",
        [root + '?variant_id=102']);
      const { keys } = await read('Rose Glow Mist', { merchant_id: 'north', price_max: 30 });
      expect(keys).not.toContain('zz-rose');
    } finally {
      await db.query("UPDATE catalog_products SET canonical_url=$1 WHERE product_key='zz-rose'", [root]);
    }
  });

  test('unlinked seed quotes also reject unresolved option values and preserve tracking', async () => {
    const root = 'https://shop.example/products/spring?';
    const probes = [
      { canonical: 'option_values=111,222' },
      { canonical: 'variant=102&option_values=111,222' },
      { canonical: 'utm_source=web&Option%5FValues=111%2C222' },
      { canonical: 'variant=102', destination: 'option_values=111,222' },
      { snapshot: 'option_values=111,222' },
      { canonical: 'selectedVariantId=105' },
      { canonical: 'selected_sku_id=105' },
      { canonical: 'variantId=105' },
      { destination: 'sku_id=105' },
      { canonical: 'variant=102&sellingPlanId=9' },
      { canonical: 'optionValues=999' },
      { canonical: 'variant=102&utm_content=option_values%3D111%2C222' },
      { canonical: 'utm_campaign=New%20Year' },
    ];
    const prices = [];
    try {
      for (const { canonical, destination, snapshot } of probes) {
        await db.query(`UPDATE external_product_seeds SET canonical_url=$1, destination_url=$2,
                        seed_data=$3::jsonb WHERE id='seed'`, [
          canonical ? root + canonical : null, destination ? root + destination : null,
          snapshot ? JSON.stringify({ snapshot: { destination_url: root + snapshot } }) : null,
        ]);
        const { result } = await read('Spring Mist');
        prices.push(result.products.find(row => row.source_table === 'external_product_seeds')?.price);
      }
    } finally {
      await db.query(`UPDATE external_product_seeds SET canonical_url=NULL, destination_url=NULL,
                      seed_data=NULL WHERE id='seed'`);
    }
    expect(prices).toEqual([...Array(11).fill(undefined), 12, 12]);
  });

  test('supplemental keys share the cap with exact and ordinary multilingual candidates', async () => {
    const reads = [];
    let failure;
    await searchCatalogByName({ query: '保温杯 350毫升', market: 'US', page_size: 10 }, {
      env: {},
      translateCatalogIntent: () => 'thermal mug 350 ml',
      semanticCatalogCandidates: () => [{ product_key: 'zz-rose', score: 0.91 }],
      queryWithBudget: async (sql, params) => {
        reads.push(sql);
        try {
          return await db.query(sql, params);
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    });
    if (failure) throw failure;
    expect(reads[0]).toMatch(/WITH lexical AS MATERIALIZED/);
    expect(reads[0]).toMatch(/exact_names AS MATERIALIZED/);
    expect(reads[0]).toMatch(/FROM lexical UNION ALL SELECT \* FROM neighbors/);
  });

  test('counts overlap once, with stable ordering and room for different sellers', async () => {
    const { keys } = await read('Other 1 Mist');
    expect(keys.filter(key => key === 'item-1')).toHaveLength(1);
    const result = await read('Rose Glow Mist', { price_max: 30 });
    expect(result.keys.slice(0, 2)).toEqual(['zz-rose', 'zz-south']);
    expect((await read('Rose Glow Mist', { price_max: 30 })).keys).toEqual(result.keys);
  });

  test('a saturated head with no title evidence skips the variant payload scan', async () => {
    // Check work performed instead of elapsed time. The 200 distractors
    // match the broad head, but none support the requested modifier.
    let plan;
    await searchCatalogByName({ query: 'Hydrating Mist', market: 'US', page_size: 10 }, {
      env: {},
      queryWithBudget: async (sql, params) => {
        if (sql.includes('title_hits AS MATERIALIZED')) {
          const result = await db.query('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + sql, params);
          plan = result.rows[0]['QUERY PLAN'][0].Plan;
        }
        return { rows: [] };
      },
    });
    expect(plan['Actual Rows']).toBe(40);
    const nodes = node => [node, ...(node.Plans || []).flatMap(nodes)];
    const titlePass = nodes(plan).find(node => node['Subplan Name'] === 'CTE title_hits');
    expect(titlePass['Actual Loops']).toBe(1);
    const checks = nodes(titlePass).filter(node =>
      node['Node Type'] === 'Values Scan' && node.Filter?.includes('selected_variant_id'));
    expect(checks.length).toBeGreaterThan(0);
    for (const check of checks) expect(check['Actual Loops']).toBe(0);
  });

  test('inflected title attributes can reach the bounded pool past the broad head cap', async () => {
    await db.query('BEGIN');
    try {
      // The early listings contain the product type alone. Brand, type and
      // arbitrary seller descriptions cannot satisfy the requested attribute.
      await db.query(`
        UPDATE catalog_products SET brand = 'Hydration', product_type = 'Hydration',
          product_payload = '{"description":"hydrating mist"}' WHERE product_key = 'item-196';
        UPDATE catalog_products SET title = 'Hydrating Mist Deluxe', name_norm = 'hydrating mist deluxe'
          WHERE product_key = 'item-198' OR product_key LIKE 'zz-%' AND product_key NOT IN ('zz-south','zz-accent','zz-rose','zz-type');
      `);
      const { keys, calls } = await read('hydration mist', { merchant_id:'north', price_max:30 });
      expect(calls).toHaveLength(1);
      expect(keys).toContain('item-198');
      expect(keys).not.toContain('item-196');
      expect(keys.filter(k => k.startsWith('zz-'))).toEqual([]);
    } finally { await db.query('ROLLBACK'); }
  });

  test('whole ingredient concepts recover beyond the cap, without accepting related acids or partial phrases', async () => {
    await db.query('BEGIN');
    try {
      await db.query(`
        UPDATE catalog_products SET title = CASE product_key
          WHEN 'item-195' THEN 'Ascorbic Acid Mist'
          WHEN 'item-196' THEN '维生素C Mist'
          WHEN 'item-197' THEN 'ビタミンC Mist'
          WHEN 'item-198' THEN '비타민C Mist'
          WHEN 'item-199' THEN 'Azelaic Acid Mist'
          ELSE 'Vitamin E Mist' END
        WHERE product_key LIKE 'item-%' AND substring(product_key, 6)::int >= 195;
        UPDATE catalog_products SET name_norm = lower(title)
        WHERE product_key LIKE 'item-%' AND substring(product_key, 6)::int >= 195;
      `);
      const { keys, result } = await read('vitamin c mist');
      for (const n of [195,196,197,198]) expect(keys).toContain('item-' + n);
      for (const n of [199,200]) expect(keys).not.toContain('item-' + n);
      expect(result.products[0].name_match.modifier_hits).toBe(2);
    } finally { await db.query('ROLLBACK'); }
  });

  test.each([
    ['black smartwatch', 'Black Smart Watch', 'Blue Smartwatch'],
    ['black smart watch', 'Black Smartwatch', 'Blue Smart Watch'],
    ['stainless steel water bottle', '不鏽鋼 Water Bottle', 'Glass Water Bottle'],
    ['black shirt', 'ブラック Shirt', 'White Shirt'],
    ['red jacket', '빨간색 Jacket', 'Blue Jacket'],
  ])('reserves a full equivalent title beyond 40 without borrowing description or stock: %s', async (query, title, other) => {
    await db.query('BEGIN');
    try {
      await db.query(`
        UPDATE catalog_products SET title = CASE WHEN product_key IN ('item-198','item-199')
          THEN $1::text ELSE $2::text END WHERE product_key LIKE 'item-%'`, [title, other]);
      await db.query(`
        UPDATE catalog_products SET name_norm = lower(title) WHERE product_key LIKE 'item-%';
        UPDATE catalog_offers SET inventory_quantity = 0 WHERE product_key = 'item-199';
      `);
      const { keys, result } = await read(query, { in_stock_only:true, price_max:30 });
      expect(keys).toContain('item-198');
      expect(keys).not.toContain('item-199');
      expect(result.products[0]).toMatchObject({ product_key:'item-198', title,
        name_match:{exact:false,tier:2} });
    } finally { await db.query('ROLLBACK'); }
  });

  test('evidence slots stay bounded and preserve an exact match and the ordinary pool', async () => {
    await db.query('BEGIN');
    try {
      await db.query(`
        UPDATE catalog_products SET title = 'Fresh Hydrating Mist', name_norm = 'fresh hydrating mist'
          WHERE product_key LIKE 'item-%' AND substring(product_key, 6)::int > 120;
      `);
      const first = await read('hydration mist');
      expect(first.calls[0].filter(r=>r.title==='Fresh Hydrating Mist')).toHaveLength(10);
      await db.query("UPDATE catalog_products SET title='Hydration Mist',name_norm='hydration mist' WHERE product_key='zz-rose'");
      const exact = await read('hydration mist');
      expect(exact.keys[0]).toBe('zz-rose');
      expect(exact.result.products[0].product_key).toBe('zz-rose');
    } finally { await db.query('ROLLBACK'); }
  });

  test('an explicit measure screens seeds before the cap and the final matcher still enforces unit and pack', async () => {
    await db.query('BEGIN');
    try {
      await db.query(`
        INSERT INTO external_product_seeds(id,external_product_id,title,search_text,price_amount,price_currency,availability,market,status,seed_data)
        SELECT 'size-'||i,'size-'||i,'North Mask '||
          CASE WHEN i<=50 THEN '15ml 1ea' WHEN i=51 THEN '22ml 5ea' WHEN i=52 THEN '22oz 1ea' ELSE '２２ml 1ea' END,
          'north mask',10,'USD','in_stock','US','active','{}'::jsonb FROM generate_series(1,53) i`);
      const scanned = [];
      const result = await searchCatalogByName({query:'North Mask 22ml 1ea',market:'US',page_size:10}, {
        env:{}, queryWithBudget:async(sql, params)=>{
          const response = await db.query(sql, params);
          scanned.push(response.rows.length);
          return response;
        },
      });
      expect(scanned).toEqual([0,3]);
      expect(result.products.map(r=>r.product_id)).toEqual(['size-53']);
    } finally { await db.query('ROLLBACK'); }
  });

  test('excludes live mirrors and unsafe payloads before applying the seed cap', async () => {
    await db.query('BEGIN');
    try {
      await db.query(`
        INSERT INTO catalog_products(product_key,source_product_id,suppressed_at)
          VALUES ('removed','gone',now());
        INSERT INTO external_product_seeds(id,external_product_id,title,search_text,price_amount,price_currency,availability,market,status,attached_product_key,seed_data)
        SELECT 'probe-'||i, CASE WHEN i=53 THEN 'item-1' ELSE 'other-'||i END, 'Spring Mist','spring mist',10,'USD','in_stock','US','active',
          CASE WHEN i<=50 THEN 'item-1' WHEN i=51 THEN 'removed' END,
          CASE WHEN i=52 THEN '{"snapshot":{"price_currency":"EUR"}}'::jsonb
               WHEN i=54 THEN '{"suppression_flags":{"exclude_from_recall":true}}'::jsonb
               WHEN i=55 THEN '{"source_unavailable_v1":{"status":"source_unavailable"}}'::jsonb
               WHEN i=57 THEN '{"transaction_readiness_blocker_v1":{"contract_version":"external_seed.source_unavailable.v1"}}'::jsonb
               WHEN i=58 THEN '{"snapshot":{"source_unavailable_v1":{"status":"source_unavailable"}}}'::jsonb
               WHEN i=59 THEN '{"snapshot":{"source_unavailable_v1":{"contract_version":"external_seed.source_unavailable.v1"}}}'::jsonb
               WHEN i=60 THEN '{"snapshot":{"transaction_readiness_blocker_v1":{"status":"source_unavailable"}}}'::jsonb
               WHEN i=61 THEN '{"snapshot":{"transaction_readiness_blocker_v1":{"contract_version":"external_seed.source_unavailable.v1"}}}'::jsonb
               WHEN i=62 THEN '{"derived":{"recall":{"suppression_flags":{"exclude_from_recall":true}}}}'::jsonb
               WHEN i=63 THEN '{"source_unavailable_v1":{"contract_version":"external_seed.source_unavailable.v1"}}'::jsonb
               WHEN i=64 THEN '{"transaction_readiness_blocker_v1":{"status":"source_unavailable"}}'::jsonb
               -- More than a full window of unlinked, withheld seeds before the last eligible row.
               WHEN i BETWEEN 65 AND 112 THEN '{"suppression_flags":{"exclude_from_recall":true}}'::jsonb
               ELSE '{}'::jsonb END
         FROM generate_series(1,113) i;`);
      const { calls } = await read('Spring Mist', { in_stock_only: true });
      expect(calls[1].map(row => row.id).sort()).toEqual(['probe-113', 'probe-51', 'probe-56', 'seed']);
    } finally { await db.query('ROLLBACK'); }
  });
});
