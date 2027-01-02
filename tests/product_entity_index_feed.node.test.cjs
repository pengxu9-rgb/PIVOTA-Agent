const assert = require('node:assert/strict');
const test = require('node:test');
const { OperationEnum } = require('../src/schema');
const { getProductEntityIndexFeed } = require('../src/services/productEntityIndexFeed');

test('ProductEntity index feed operation is accepted by invoke schema', () => {
  assert.equal(OperationEnum.safeParse('get_product_entity_index_feed').success, true);
});

test('ProductEntity index feed pages approved canonical sig mappings only', async () => {
  const calls = [];
  const result = await getProductEntityIndexFeed(
    { limit: 2, page: 1, market: 'US', tool: 'creator_agents' },
    {
      query: async (sql, params) => {
        calls.push({ sql, params });
        assert.match(sql, /catalog_products/);
        assert.match(sql, /product_group_members/);
        return {
          rows: [
            {
              source_listing_ref: 'catalog_content_key:ck_alpha',
              product_entity_id: 'sig_alpha',
              source_product_id: 'ext_alpha',
              external_product_id: 'ext_alpha',
              merchant_id: 'merch_alpha',
              merchant_name: 'Alpha Merchant',
              product_name: 'Alpha Serum',
              title: 'Alpha Serum',
              brand: 'Alpha Brand',
              category: 'Serum',
              content_key: 'ck_alpha',
              seller_count: 2,
              member_count: 2,
              offer_count: 2,
              member_refs: [
                { merchant_id: 'merch_alpha', product_id: 'ext_alpha', pivota_signature_id: 'sig_alpha', is_primary: true },
                { merchant_id: 'merch_alt', product_id: 'ext_alpha_alt', pivota_signature_id: 'sig_alpha_alt', is_primary: false },
              ],
              seed_data: {
                title: 'Alpha Serum',
                brand: 'Alpha Brand',
                category: 'Serum',
                description: 'A real product description.',
              },
              price_amount: '18.50',
              price_currency: 'USD',
              availability: 'in_stock',
              source_updated_at: '2026-05-01T00:00:00.000Z',
              sort_updated_at: '2026-05-01T00:00:00.000Z',
              total_rows: 3,
            },
            {
              source_listing_ref: 'catalog_content_key:ck_beta',
              product_entity_id: 'sig_beta',
              source_product_id: 'ext_beta',
              external_product_id: 'ext_beta',
              merchant_id: 'merch_beta',
              product_name: 'Beta Cleanser',
              title: 'Beta Cleanser',
              brand: 'Beta Brand',
              category: 'Cleanser',
              seed_data: {
                title: 'Beta Cleanser',
                brand: 'Beta Brand',
                category: 'Cleanser',
                description: 'A real product description.',
              },
              source_updated_at: '2026-05-02T00:00:00.000Z',
              sort_updated_at: '2026-05-02T00:00:00.000Z',
              total_rows: 3,
            },
            {
              source_listing_ref: 'catalog_content_key:ck_gamma',
              product_entity_id: 'sig_gamma',
              source_product_id: 'ext_gamma',
              external_product_id: 'ext_gamma',
              merchant_id: 'merch_gamma',
              product_name: 'Gamma Toner',
              title: 'Gamma Toner',
              brand: 'Gamma Brand',
              category: 'Toner',
              seed_data: {
                title: 'Gamma Toner',
                brand: 'Gamma Brand',
                category: 'Toner',
                description: 'A real product description.',
              },
              source_updated_at: '2026-05-03T00:00:00.000Z',
              sort_updated_at: '2026-05-03T00:00:00.000Z',
              total_rows: 3,
            },
          ],
        };
      },
    },
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, ['US', 'USD', 3]);
  assert.equal(result.status, 'success');
  assert.equal(result.products.length, 2);
  assert.equal(result.products[0].product_entity_id, 'sig_alpha');
  assert.equal(result.products[0].sellable_item_group_id, 'sig_alpha');
  assert.equal(result.products[0].product_id, 'ext_alpha');
  assert.equal(result.products[0].merchant_id, 'merch_alpha');
  assert.equal(result.products[0].seller_count, 2);
  assert.equal(result.products[0].offer_count, 2);
  // Price contract: shopping ingesters reject price-null items; amount and
  // currency come from the same best-offer row, no currency default.
  assert.equal(result.products[0].price_amount, 18.5);
  assert.equal(result.products[0].price_currency, 'USD');
  assert.equal(result.products[0].price, 18.5);
  assert.equal(result.products[0].availability, 'in_stock');
  // A row with no priced offer and no seed price stays honestly null.
  assert.equal(result.products[1].price_amount, null);
  assert.equal(result.products[1].price_currency, null);
  assert.equal(result.cursor_info.has_next_page, true);
  assert.ok(result.cursor_info.next_cursor);
});

test('ProductEntity index feed cursor advances with source listing ref', async () => {
  const first = await getProductEntityIndexFeed(
    { limit: 1 },
    {
      query: async () => ({
        rows: [
          {
            source_listing_ref: 'catalog_content_key:ck_alpha',
            product_entity_id: 'sig_alpha',
            source_product_id: 'ext_alpha',
            title: 'Alpha Serum',
            seed_data: { title: 'Alpha Serum', brand: 'Alpha Brand' },
            sort_updated_at: '2026-05-01T00:00:00.000Z',
            total_rows: 2,
          },
          {
            source_listing_ref: 'catalog_content_key:ck_beta',
            product_entity_id: 'sig_beta',
            source_product_id: 'ext_beta',
            title: 'Beta Serum',
            seed_data: { title: 'Beta Serum', brand: 'Beta Brand' },
            sort_updated_at: '2026-05-02T00:00:00.000Z',
            total_rows: 2,
          },
        ],
      }),
    },
  );
  const keysetParams = [];
  await getProductEntityIndexFeed(
    { limit: 1, cursor: first.cursor_info.next_cursor },
    {
      query: async (_sql, params) => {
        keysetParams.push(params);
        return { rows: [] };
      },
    },
  );
  assert.deepEqual(keysetParams, [
    ['US', 'USD', 'catalog_content_key:ck_alpha', 2],
  ]);
});

test('US informational rows cannot recover rejected prices or stock from seed data', async () => {
  for (const seed_data of [
    { snapshot: { price_amount: 27, price_currency: 'SGD', availability: 'in_stock' } },
    { snapshot: { price_amount: 9, price_currency: 'USD', availability: 'in_stock' } },
    { variants: [{ id: '1234567', title: 'Single', currency: 'USD', price: 9, in_stock: true }] },
    { availability: 'in_stock', snapshot: { variants: [{ price: 9, currency: 'USD' }] } },
  ]) {
    const row = {
      product_entity_id: 'sig_abc', external_product_id: 'ext_abc', source_product_id: 'ext_abc',
      product_name: 'Cleanser', merchant_id: 'seller', source: 'canonical_catalog',
      price_amount: null, price_currency: null, availability: null, seed_data,
    };
    const read = async () => (await getProductEntityIndexFeed({ market: 'US', priced_only: false },
      { query: async () => ({ rows: [row] }) })).products[0];
    const item = await read();
    assert.equal(item.product_entity_id, 'sig_abc');
    for (const key of ['price_amount', 'price_currency', 'price', 'currency', 'availability']) {
      assert.equal(item[key], null, key);
    }
    Object.assign(row, { price_amount: 11, price_currency: 'USD' });
    const priced = await read();
    assert.equal(priced.price, 11);
    assert.equal(priced.currency, 'USD');
    assert.equal(priced.availability, null);
  }
});

test('catalog-wide work stays outside per-card loops in priced and informational feeds', async () => {
  for (const input of [{}, { priced_only: false }, { market: 'SG' }]) {
    let sql;
    await getProductEntityIndexFeed(input, {
      query: async (text) => { sql = text; return { rows: [] }; },
    });
    assert.match(sql, /COUNT\(\*\) OVER \(PARTITION BY cr\.content_key\)::int AS member_count/);
    assert.match(sql, /MAX\(updated_at\) OVER \(PARTITION BY cr\.content_key\) AS sort_updated_at/);
    assert.match(sql, /WHERE \(content_key IN \(SELECT content_key FROM page_rows\)\) IS TRUE/);
    assert.ok(sql.indexOf('jsonb_agg(') > sql.indexOf('page_rows AS MATERIALIZED'));
    assert.match(sql, /offer_stats AS MATERIALIZED/);
    assert.match(sql, /\bstats AS MATERIALIZED/);
    assert.match(sql, /best_listing AS MATERIALIZED/);
    assert.match(sql, /page_rows AS MATERIALIZED/);
    assert.equal(sql.match(/FROM regexp_matches\(/g)?.length, 1);
    assert.match(sql, /cp\.sync_status = 'live' OR cp\.sync_status IS NULL/);
    assert.equal(sql.match(/cp\.product_payload #> '\{\}' AS doc OFFSET 0/g)?.length, 1);
    assert.equal(sql.match(/AS listing_pin\b/g)?.length, 1);
    assert.match(sql, /ranked\.listing_current/);
    assert.match(sql, /ranked\.listing_pin IS NULL/);
    assert.doesNotMatch(sql, /ranked\.product_payload/);
  }
});
