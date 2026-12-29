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
      CREATE TEMP TABLE catalog_merchants(merchant_id text, merchant_name text, status text);
      CREATE TEMP TABLE merchant_stores(merchant_id text, status text, domain text, platform text);
      CREATE TEMP TABLE index_pipeline_state(content_key text, serving_eligible boolean);
      CREATE TEMP TABLE catalog_products(
        product_key text PRIMARY KEY, merchant_id text, platform text, source_product_id text,
        title text, brand text, product_type text, category text, category_path text,
        canonical_url text, pivota_canonical_url text, pivota_signature_id text, image_url text,
        catalog_track text, source_system text, source_domain text, name_norm text,
        product_payload jsonb, content_key text, suppressed_at timestamptz, sync_status text, recall_market text);
      CREATE TEMP TABLE catalog_skus(sku_key text, source_variant_id text, suppressed_at timestamptz);
      CREATE TEMP TABLE catalog_offers(
        sku_key text, is_first_party boolean, price_checked_at timestamptz,
        offer_id text, product_key text, currency text, market text, merchant_effective_price numeric,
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
          'pin', 'options', 'snapshot', 'type']) id;
      INSERT INTO catalog_products(product_key, merchant_id, title, brand, content_key)
        VALUES ('zz-accent', 'north', 'Crème • Glow — Mist', 'Velvé Lumière', 'visible');
      UPDATE catalog_products SET
        platform = 'shopify', source_product_id = product_key,
        canonical_url = 'https://shop.example/products/' || product_key ||
          CASE WHEN product_key = 'zz-pin' THEN '?variant=101' ELSE '' END,
        product_payload = CASE product_key
          WHEN 'zz-options' THEN '{"variants":[{"id":"101"},{"id":"102"}]}'::jsonb
          WHEN 'zz-snapshot' THEN '{"seed_data":{"snapshot":{"selected_variant_id":"101"}}}'::jsonb END,
        product_type = CASE WHEN product_key = 'zz-type' THEN 'Mist' ELSE 'Skincare' END;
      -- Migration 260 stores title + product type, without the brand.
      UPDATE catalog_products SET name_norm = ${identitySql("concat_ws(' ', title, product_type)")};
      INSERT INTO catalog_skus(sku_key, source_variant_id) VALUES ('sibling', '102');
      INSERT INTO catalog_offers(offer_id, product_key, sku_key, currency, market, list_price, availability, inventory_quantity)
        SELECT product_key, product_key, CASE WHEN product_key = 'zz-pin' THEN 'sibling' END,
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

  test('keeps the entire bounded ordinary pool when no exact name exists', async () => {
    const { result, calls, keys } = await read('Spring Mist');
    expect(calls).toHaveLength(2);
    expect(keys.every(key => key.startsWith('item-'))).toBe(true);
    expect(result.products[0]).toMatchObject({ source_table: 'external_product_seeds', title: 'Spring Mist' });
  });

  test('counts overlap once, with stable ordering and room for different sellers', async () => {
    const { keys } = await read('Other 1 Mist');
    expect(keys.filter(key => key === 'item-1')).toHaveLength(1);
    const result = await read('Rose Glow Mist', { price_max: 30 });
    expect(result.keys.slice(0, 2)).toEqual(['zz-rose', 'zz-south']);
    expect((await read('Rose Glow Mist', { price_max: 30 })).keys).toEqual(result.keys);
  });
});
