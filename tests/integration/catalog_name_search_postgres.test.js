'use strict';

const { Client } = require('pg');
const { searchCatalogByName } = require('../../src/services/catalogNameSearch');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

// Mocked rows cannot reveal PostgreSQL rejecting an unused $1 when the
// first predicate actually starts at $3. Run both reads with real binds.
suite('catalog name search on PostgreSQL', () => {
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
      CREATE TEMP TABLE catalog_offers(
        offer_id text, product_key text, currency text, market text, merchant_effective_price numeric,
        list_price numeric, availability text, inventory_quantity int, suppressed_at timestamptz, source_system text);
      CREATE TEMP TABLE external_product_seeds(
        id text, external_product_id text, title text, domain text, canonical_url text, destination_url text,
        image_url text, price_amount numeric, price_currency text, availability text, market text,
        attached_product_key text, seed_data jsonb, search_text text, status text);

      INSERT INTO index_pipeline_state VALUES ('visible', true), ('held', false);
      INSERT INTO catalog_products(product_key, merchant_id, platform, source_product_id, title, name_norm, content_key)
        SELECT id, seller, 'shopify', id, title, lower(title), gate FROM (VALUES
          ('a', 'north', 'Yoga Mat', 'visible'), ('b', 'south', 'Premium Yoga Mat', 'visible'),
          ('c', 'north', 'Yoga Towel', 'visible'), ('d', 'north', 'Held Yoga Mat', 'held'),
          ('e', 'north', 'Sunblock', 'visible'), ('f', 'north', 'Eau de Parfum', 'visible')
        ) AS products(id, seller, title, gate);
      INSERT INTO catalog_offers(offer_id, product_key, currency, market, list_price, availability)
        SELECT product_key, product_key, 'USD', 'US', 20, 'available' FROM catalog_products;
      INSERT INTO external_product_seeds(id, external_product_id, title, search_text, price_amount,
        price_currency, availability, market, status)
        SELECT id, id, title, lower(title), price, currency, availability, market, 'active' FROM (VALUES
          ('s1', 'Blue Yoga Mat', 15, 'USD', 'available', 'US'),
          ('s2', 'Green Yoga Mat', 35, 'USD', 'available', 'US'),
          ('s3', 'Red Yoga Mat', 19, 'USD', 'sold out', 'US'),
          ('s4', 'Black Yoga Mat', 14, 'USD', 'available', 'CA'),
          ('s5', 'Bath Mat', 16, 'USD', 'available', 'US'),
          ('s6', 'Sun Cream', 18, 'USD', 'available', 'US'),
          ('s7', 'Rose Eau de Parfum', 10, 'USD', 'available', 'US'),
          ('s8', 'White Yoga Mat', 18, 'CAD', 'available', 'US'),
          ('s9', 'Tiny Yoga Mat', 9, 'USD', 'available', 'US')
        ) AS seeds(id, title, price, currency, availability, market);
    `);
  });
  afterAll(async () => { await db?.end(); });

  async function read(query, filters = {}) {
    const errors = [];
    const result = await searchCatalogByName({ query, market: 'US', ...filters }, {
      env: {},
      queryWithBudget: async (sql, params) => {
        try { return await db.query(sql, params); }
        catch (error) { errors.push(error); throw error; }
      },
    });
    // The service converts SQL exceptions to a degraded response.
    if (errors.length) throw errors[0];
    return result;
  }

  test('both words must match, with stock and price limits on both sources', async () => {
    const result = await read('yoga mat', { price_min: 14, price_max: 25, in_stock_only: true });
    expect(result.metadata.name_search).toMatchObject({ reason: 'ok', catalog_rows_scanned: 2, seed_rows_scanned: 1 });
    expect(result.products.map(row => row.title).sort()).toEqual(['Blue Yoga Mat', 'Premium Yoga Mat', 'Yoga Mat']);
  });

  test('a merchant restriction still skips the unlinked seed read', async () => {
    const result = await read('yoga mat', { merchant_id: 'north', price_min: 10, price_max: 20 });
    expect(result.metadata.name_search).toMatchObject({ reason: 'ok', catalog_rows_scanned: 1, seed_rows_scanned: 0 });
    expect(result.products.map(row => row.title)).toEqual(['Yoga Mat']);
  });

  test.each([
    ['eau de parfum', ['Eau de Parfum', 'Rose Eau de Parfum']],
    ['sunscreen', ['Sun Cream', 'Sunblock']],
  ])('retains multiword and synonym recall for %s', async (query, titles) => {
    const result = await read(query);
    expect(result.metadata.name_search).toMatchObject({ reason: 'ok', catalog_rows_scanned: 1, seed_rows_scanned: 1 });
    expect(result.products.map(row => row.title).sort()).toEqual(titles);
  });

  test('an absent compound is a complete clean miss', async () => {
    const result = await read('clear lip gloss');
    expect(result.metadata.name_search.reason).toBe('no_match');
    expect(result.empty_reason).toBe('no_match');
  });
});
