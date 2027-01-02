const { Client } = require('pg');
const { fetchCanonicalChainRows } = require('../../src/services/canonicalCatalogSearch');
const { getProductEntityIndexFeed } = require('../../src/services/productEntityIndexFeed');

// A disposable PostgreSQL database is opt-in, as in the other canonical SQL
// suites. Without the URL this suite skips; CI supplies its own test database.
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('representative offer availability on real PostgreSQL', () => {
  let db;
  let schema;
  let previousFlags;

  beforeAll(async () => {
    previousFlags = {
      CANONICAL_CATALOG_RANK_V2: process.env.CANONICAL_CATALOG_RANK_V2,
      CANONICAL_CATALOG_RECALL_DOC_MATCH: process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH,
      CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION: process.env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION,
      CANONICAL_CATALOG_SET_DIVERSITY: process.env.CANONICAL_CATALOG_SET_DIVERSITY,
      SEARCH_NAME_EVIDENCE_ADMISSION: process.env.SEARCH_NAME_EVIDENCE_ADMISSION,
      INDEX_FEED_ELECTED_CANONICAL: process.env.INDEX_FEED_ELECTED_CANONICAL,
    };
    for (const flag of Object.keys(previousFlags)) process.env[flag] = 'off';
    db = new Client({ connectionString: url });
    await db.connect();
    schema = `offer_availability_${process.pid}_${Date.now()}`;
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    // These are the actual production statements with only their fixture
    // tables reduced to the columns they read. No JavaScript sort substitutes
    // for either LATERAL or the feed's representative-offer selection.
    await db.query(`
      CREATE TABLE catalog_products(product_key text, content_key text, merchant_id text, platform text,
        source_product_id text, title text, description text, brand text, product_type text, category text,
        category_path text, canonical_url text, image_url text, catalog_track text, truth_tier text,
        readiness_tier text, pdp_scope text, source_system text, product_payload jsonb, freshness_json jsonb,
        pivota_signature_id text, pivota_canonical_url text, pivota_signature_minted_at timestamptz,
        pdp_lifecycle_stage text, material text, material_source text, material_confidence numeric,
        care text, care_source text, care_confidence numeric, size_guide text, size_guide_source text,
        size_guide_confidence numeric, updated_at timestamptz, recall_doc text, recall_market text,
        source_domain text, status text, suppressed_at timestamptz, sync_status text);
      CREATE TABLE index_pipeline_state(content_key text, serving_eligible boolean, index_eligible boolean);
      CREATE TABLE catalog_merchants(merchant_id text, merchant_name text, primary_platform text, status text);
      CREATE TABLE catalog_skus(sku_key text, product_key text, source_variant_id text, sku text, barcode text,
        title text, visible_attributes jsonb, visible_option_labels jsonb, ingredient_ids jsonb,
        image_url text, suppressed_at timestamptz);
      CREATE TABLE catalog_offers(offer_id text, sku_key text, product_key text, catalog_track text,
        truth_tier text, readiness_tier text, offer_mode text, availability text, inventory_quantity numeric,
        currency text, list_price numeric, merchant_effective_price numeric, estimated_best_price numeric,
        price_confidence numeric, source_system text, offer_payload jsonb, market text,
        suppressed_at timestamptz, updated_at timestamptz);
      CREATE TABLE external_product_seeds(id text, external_product_id text, market text, tool text,
        destination_url text, canonical_url text, domain text, title text, image_url text,
        price_amount numeric, price_currency text, availability text, seed_data jsonb,
        updated_at timestamptz, created_at timestamptz, status text, attached_product_key text);
      CREATE TABLE merchant_stores(merchant_id text, status text, domain text, platform text);
      CREATE TABLE product_group_members(merchant_id text, platform text, platform_product_id text,
        product_group_id text, is_primary boolean);
    `);
    await db.query(`INSERT INTO catalog_merchants(merchant_id, merchant_name, status)
      VALUES ('merchant_fixture', 'Fixture Seller', 'active')`);
    await db.query(`INSERT INTO catalog_products(product_key, content_key, merchant_id, platform,
      source_product_id, title, brand, category_path, canonical_url, image_url,
      pivota_signature_id, product_payload, updated_at)
      VALUES ('product_fixture', 'content_fixture', 'merchant_fixture', 'shopify',
      'fixture_lipstick', 'Fixture Lipstick', 'Fixture Brand', 'beauty/makeup/lip/lipstick',
      'https://retailer.example/products/fixture', 'https://cdn.example/fixture.jpg',
      'sig_fixture', '{}'::jsonb, now())`);
    await db.query(`INSERT INTO index_pipeline_state(content_key, serving_eligible)
      VALUES ('content_fixture', true)`);
    await db.query(`INSERT INTO catalog_skus(sku_key, product_key, source_variant_id)
      VALUES ('sku_fixture', 'product_fixture', 'variant_fixture')`);
  });

  afterAll(async () => {
    if (db) {
      if (schema) await db.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.end();
    }
    if (previousFlags) {
      for (const [flag, value] of Object.entries(previousFlags)) {
        if (value === undefined) delete process.env[flag];
        else process.env[flag] = value;
      }
    }
  });

  const setOffers = async (offers) => {
    await db.query('TRUNCATE catalog_offers');
    for (const offer of offers) {
      await db.query(`INSERT INTO catalog_offers(offer_id, sku_key, product_key, merchant_effective_price,
        currency, availability, market, suppressed_at, inventory_quantity)
        VALUES ($1, 'sku_fixture', 'product_fixture', $2, $3, $4, $5, $6, $7)`,
      [offer.id, offer.price, offer.currency === undefined ? 'USD' : offer.currency,
        offer.availability, offer.market === undefined ? 'US' : offer.market,
        offer.suppressed ? new Date() : null, offer.quantity === undefined ? null : offer.quantity]);
    }
  };

  const search = (includeSkuOffers, offerScope = null, marketId = 'US') => fetchCanonicalChainRows({
    query: 'Fixture Lipstick', merchantId: 'merchant_fixture', marketId,
    includeSkuOffers, offerScope, deps: { query: (sql, params) => db.query(sql, params) },
  });

  const feed = async () => {
    let rows;
    await getProductEntityIndexFeed({ market: 'US', priced_only: true, limit: 10 }, {
      query: async (sql, params) => {
        rows = (await db.query(sql, params)).rows;
        return { rows };
      },
    });
    return rows;
  };

  test('the feed admits live and legacy-null listings and never reopens an unavailable seed', async () => {
    await setOffers([{ id: 'listing', price: 10, availability: 'in_stock' }]);
    try {
      await db.query("UPDATE catalog_products SET platform = 'external_seed'");
      for (const [state, count] of [[null, 1], ['live', 1], ['paused', 0], ['', 0], ['live', 1]]) {
        await db.query('UPDATE catalog_products SET sync_status = $1', [state]);
        expect(await feed()).toHaveLength(count);
      }
      await db.query(`INSERT INTO external_product_seeds(external_product_id, seed_data)
                      VALUES ('fixture_lipstick', '{"snapshot":{"source_unavailable_v1":{"status":"source_unavailable"}}}')`);
      expect(await feed()).toHaveLength(0);
    } finally {
      await db.query("DELETE FROM external_product_seeds WHERE external_product_id = 'fixture_lipstick'");
      await db.query("UPDATE catalog_products SET sync_status = NULL, platform = 'shopify'");
    }
  });

  test('US scope rejects foreign, blank, mismatched and expired offers before picking the cheapest', async () => {
    await setOffers([
      { id: 'sgd', price: 1, currency: 'SGD' }, { id: 'foreign', market: 'CA', price: 2 },
      { id: 'blank', market: null, price: 3 }, { id: 'expired', price: 4 }, { id: 'valid', price: 9 },
    ]);
    await db.query(`UPDATE catalog_offers SET offer_payload = '{"expires_at":"2000-02-29T10:00:00-08:00"}'
                    WHERE offer_id = 'expired'`);
    const scope = { markets: ['US', 'CA'], currency: 'USD' };
    for (const sku of [true, false]) {
      const rows = await search(sku, scope);
      expect(Number(rows[0].merchant_effective_price)).toBe(9);
    }
    expect(Number((await feed())[0].price_amount)).toBe(9);
    await db.query("DELETE FROM catalog_offers WHERE offer_id = 'valid'");
    expect(await feed()).toHaveLength(0);
    expect(await search(true, scope)).toHaveLength(0);
    expect(await search(true, { ...scope, buyerMarket: 'US' }, null)).toHaveLength(0);
    const result = await getProductEntityIndexFeed({ market: 'US' }, { query: (sql, args) => db.query(sql, args) });
    expect(result.products).toHaveLength(0);
  });

  test('expired US quotes never reappear through nested snapshot or variant prices', async () => {
    await setOffers([{ id: 'stale', price: 20, availability: 'in_stock' }]);
    await db.query(`UPDATE catalog_offers SET offer_payload = '{"price_valid_until":"2000-01-01"}'`);
    try {
      for (const payload of [
        { snapshot: { price_amount: 27, price_currency: 'SGD', availability: 'in_stock' } },
        { variants: [{ id: '1234567', title: 'Single', price: 9, currency: 'USD', in_stock: true }] },
      ]) {
        await db.query('UPDATE catalog_products SET product_payload = $1::jsonb', [JSON.stringify(payload)]);
        const result = await getProductEntityIndexFeed({ market: 'US', priced_only: false },
          { query: (sql, args) => db.query(sql, args) });
        expect(result.products).toHaveLength(1);
        expect(result.products[0]).toMatchObject({
          product_entity_id: 'sig_fixture', price_amount: null, price_currency: null,
          price: null, currency: null, availability: null,
        });
        expect(await feed()).toHaveLength(0);
      }
    } finally {
      await db.query(`UPDATE catalog_products SET product_payload = '{}'::jsonb`);
    }
  });

  test('informational pages redact expired quotes without changing the selected seller copy', async () => {
    await setOffers([{ id: 'copy', price: 20, availability: 'in_stock' }]);
    try {
      await db.query(`UPDATE catalog_products SET product_payload =
          '{"title":"Seller body","price":12,"price_amount":12,"currency":"USD","price_currency":"USD","offers":[{"price":12}]}'`);
      await db.query(`UPDATE catalog_offers SET offer_payload = '{"expires_at":"2001-01-01"}'`);
      for (const [copy, count] of [
        ['Experience, exposure and expertise. 2001-01-01', 1],
        ['Experience, <b>EXP</b> 2001/1/1', 0],
        ['Expert. Expiry Date: 2001-01-01', 0],
      ]) {
        await db.query('UPDATE catalog_products SET description = $1', [copy]);
        const result = await getProductEntityIndexFeed({ market: 'US', priced_only: false }, {
          query: async (sql, args) => {
            const page = await db.query(sql, args);
            if (count) expect(page.rows[0].seed_data).toEqual({ title: 'Seller body' });
            return page;
          },
        });
        expect(result.products).toHaveLength(count);
        if (count) expect(result.products[0].price_amount).toBeNull();
      }
    } finally {
      await db.query("UPDATE catalog_products SET description = NULL, product_payload = '{}'::jsonb");
    }
  });

  test('explicit expiry labels include every lot, but unrelated dates do not expire the listing', async () => {
    await setOffers([{ id: 'lot', price: 10, availability: 'in_stock' }]);
    try {
      for (const [copy, count] of [
        ['Expiry Date: 17 November 2001', 0], ['Exp: Dec-2001', 0], ['Expires 08/30/2001', 0],
        ['EXP: 2099-11-12. Expiration Date: 17-Apr-2001', 0], ['Expiry: Jan 2099', 1],
        ['Introduced 2001-01-01, expires 12 months after opening', 1],
        ['[Expire date untill ] EXP 2025.03.14', 0], ['[Expire date untill ] EXP 2099.03.14', 1],
        ['EXP&nbsp;2001-01-01', 0], ['<b>EXP</b> 2001-01-01', 0],
        ['<b>EXP</b> 2099-01-01', 1], ['Expert 2001-01-01', 1],
        ['EXP 2001年1月1日', 0], ['EXP 2099年1月1日', 1], ['EXP 2099年2月29日', 0],
        ['Released 2001年1月1日', 1], ['EXP 2001.03.14', 0], ['EXP 2099.03.14', 1], ['EXP: 22/08/2099', 1], ['EXP: 22/08/2001', 0],
      ]) {
        await db.query('UPDATE catalog_products SET description = $1', [copy]);
        expect(await feed()).toHaveLength(count);
      }
      await db.query('UPDATE catalog_products SET description = NULL');
      for (const [deadline, count] of [['2000-01-01', 0], ['2099-01-01', 1], ['2030-02-30', 0], ['unknown', 0]]) {
        await db.query('UPDATE catalog_offers SET offer_payload = $1::jsonb', [JSON.stringify({ priceValidUntil: deadline })]);
        expect(await feed()).toHaveLength(count);
      }
      // Quote expiry (price_valid_until) hides the product from shopping feeds (priced_only: true / default)
      // while explicit informational discovery (priced_only: false) retains safe unpriced identity.
      await db.query(`UPDATE catalog_offers SET offer_payload = '{"price_valid_until":"2000-01-01"}'`);
      const infoQuoteExpired = await getProductEntityIndexFeed(
        { market: 'US', priced_only: false },
        { query: (sql, args) => db.query(sql, args) },
      );
      expect(infoQuoteExpired.products).toHaveLength(1);
      expect(infoQuoteExpired.products[0].price_amount).toBeNull();
      expect(infoQuoteExpired.products[0].price_currency).toBeNull();
      // Physical lot expiry (expiry_date or listing copy) stays excluded even on priced_only: false.
      await db.query(`UPDATE catalog_offers SET offer_payload = '{"expiry_date":"2000-01-01"}'`);
      const infoLotExpired = await getProductEntityIndexFeed(
        { market: 'US', priced_only: false },
        { query: (sql, args) => db.query(sql, args) },
      );
      expect(infoLotExpired.products).toHaveLength(0);
      await db.query("UPDATE catalog_offers SET offer_payload = jsonb_build_object('expiry_date', (now() AT TIME ZONE 'UTC')::date)");
      expect(await feed()).toHaveLength(1);
    } finally {
      await db.query('UPDATE catalog_products SET description = NULL');
    }
  });

  test.each([
    ['cheap unavailable loses to available', [
      { id: 'a', price: 1, availability: ' Out_Of_Stock ' },
      { id: 'b', price: 10, availability: 'in_stock' },
    ], 'in_stock', 10],
    ['JavaScript trim whitespace around unavailable loses to available', [
      { id: 'a', price: 1, availability: '\t\nOut_Of_Stock\u00a0' },
      { id: 'b', price: 10, availability: 'in_stock' },
    ], 'in_stock', 10],
    ['all five unavailable spellings lose', [
      ...['out_of_stock', 'outofstock', 'sold_out', 'soldout', 'unavailable']
        .map((availability, i) => ({ id: `a${i}`, price: i + 1, availability })),
      { id: 'b', price: 10, availability: 'in_stock' },
    ], 'in_stock', 10],
    ['unknown stock shares sellable tier and wins by price', [
      { id: 'a', price: 2, availability: null },
      { id: 'b', price: 5, availability: 'in_stock' },
    ], null, 2],
    ['all unavailable still returns the cheapest', [
      { id: 'a', price: 4, availability: 'sold_out' },
      { id: 'b', price: 3, availability: 'unavailable' },
    ], 'unavailable', 3],
    ['market preference stays ahead of stock tier', [
      { id: 'a', price: 1, availability: 'sold_out', market: 'US' },
      { id: 'b', price: 2, availability: 'in_stock', market: 'CA' },
    ], 'sold_out', 1],
    ['existing price, currency and suppression filters remain', [
      { id: 'a', price: 1, availability: 'in_stock', suppressed: true },
      { id: 'b', price: 2, availability: 'in_stock', currency: null },
      { id: 'c', price: 0, availability: 'in_stock' },
      { id: 'd', price: 4, availability: 'in_stock' },
    ], 'in_stock', 4],
  ])('%s', async (_name, offers, availability, price) => {
    await setOffers(offers);
    for (const includeSkuOffers of [true, false]) {
      const rows = await search(includeSkuOffers);
      expect(rows).toHaveLength(1);
      expect(rows[0].availability).toBe(availability);
      expect(Number(rows[0].merchant_effective_price)).toBe(price);
    }
    const rows = await feed();
    expect(rows).toHaveLength(1);
    expect(rows[0].availability).toBe(availability);
    expect(Number(rows[0].price_amount)).toBe(price);
    expect(rows[0].price_currency).toBe('USD');
  });

  test.each([
    ['the synthetic ::canonical sku (variant = product key)', 'product_fixture::canonical', 'product_fixture'],
    ['a NULL-variant sku', 'sku_null_variant', null],
    ['a derived placeholder variant', 'sku_default_variant', 'x-default'],
  ])('at equal price a real variant beats %s, whatever the offer_id order', async (_name, skuKey, variantId) => {
    // bluemercury.com 2026-09-25: the hashed offer_id picked the synthetic sku, and the card carried the
    // product key as its variant, so live price verification reported variant_missing.
    await db.query('INSERT INTO catalog_skus(sku_key, product_key, source_variant_id) VALUES ($1, $2, $3)',
      [skuKey, 'product_fixture', variantId]);
    try {
      await db.query('TRUNCATE catalog_offers');
      for (const [id, sku] of [['a_synthetic', skuKey], ['b_real', 'sku_fixture']]) {
        await db.query(`INSERT INTO catalog_offers(offer_id, sku_key, product_key, merchant_effective_price,
          currency, availability, market) VALUES ($1, $2, 'product_fixture', 46, 'USD', 'in_stock', 'US')`, [id, sku]);
      }
      const rows = await search(true);
      expect(rows).toHaveLength(1);
      expect(rows[0].source_variant_id).toBe('variant_fixture');
      // a tie-break only: a cheaper synthetic offer still wins on price
      await db.query("UPDATE catalog_offers SET merchant_effective_price = 40 WHERE offer_id = 'a_synthetic'");
      const cheaper = await search(true);
      expect(Number(cheaper[0].merchant_effective_price)).toBe(40);
    } finally {
      await db.query('DELETE FROM catalog_skus WHERE sku_key = $1', [skuKey]);
    }
  });

  test('inStockOnly keeps its broader exclusion vocabulary', async () => {
    await setOffers([
      { id: 'a', price: 1, availability: 'oos' },
      { id: 'b', price: 10, availability: 'in_stock' },
    ]);
    for (const includeSkuOffers of [true, false]) {
      const unscoped = await search(includeSkuOffers);
      expect(unscoped[0].availability).toBe('oos');
      const scoped = await search(includeSkuOffers, { inStockOnly: true });
      expect(scoped[0].availability).toBe('in_stock');
    }
  });
});

// THE CARD SHOWS THE PRODUCT'S BEST OFFER ACROSS ITS LISTINGS (content_key), not the
// best offer inside whichever listing recall happened to rank. Live defect 2026-09-22:
// "Purito Oat-in Calming Gel Cream" served ohlolly.com $21 out_of_stock at #1 while
// sokoglam.com's $19.50 in_stock listing of the same content_key sat at #144.
// These run the production statement on real PostgreSQL; no JS sort stands in for it.
suite('the served listing is the product\'s best offer across its listings', () => {
  let db;
  let schema;
  let previousFlags;

  beforeAll(async () => {
    previousFlags = {
      CANONICAL_CATALOG_RANK_V2: process.env.CANONICAL_CATALOG_RANK_V2,
      CANONICAL_CATALOG_RECALL_DOC_MATCH: process.env.CANONICAL_CATALOG_RECALL_DOC_MATCH,
      CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION: process.env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION,
      CANONICAL_CATALOG_SET_DIVERSITY: process.env.CANONICAL_CATALOG_SET_DIVERSITY,
      SEARCH_NAME_EVIDENCE_ADMISSION: process.env.SEARCH_NAME_EVIDENCE_ADMISSION,
      INDEX_FEED_ELECTED_CANONICAL: process.env.INDEX_FEED_ELECTED_CANONICAL,
      CANONICAL_CATALOG_DETERMINISTIC_TIEBREAK: process.env.CANONICAL_CATALOG_DETERMINISTIC_TIEBREAK,
    };
    for (const flag of Object.keys(previousFlags)) process.env[flag] = 'off';
    db = new Client({ connectionString: url });
    await db.connect();
    schema = `served_listing_${process.pid}_${Date.now()}`;
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    await db.query(`
      CREATE TABLE catalog_products(product_key text, content_key text, merchant_id text, platform text,
        source_product_id text, title text, description text, brand text, product_type text, category text,
        category_path text, canonical_url text, image_url text, catalog_track text, truth_tier text,
        readiness_tier text, pdp_scope text, source_system text, product_payload jsonb, freshness_json jsonb,
        pivota_signature_id text, pivota_canonical_url text, pivota_signature_minted_at timestamptz,
        pdp_lifecycle_stage text, material text, material_source text, material_confidence numeric,
        care text, care_source text, care_confidence numeric, size_guide text, size_guide_source text,
        size_guide_confidence numeric, updated_at timestamptz, recall_doc text, recall_market text,
        source_domain text, status text, suppressed_at timestamptz, sync_status text);
      CREATE TABLE index_pipeline_state(content_key text, serving_eligible boolean, index_eligible boolean);
      CREATE TABLE catalog_merchants(merchant_id text, merchant_name text, primary_platform text, status text);
      CREATE TABLE catalog_skus(sku_key text, product_key text, source_variant_id text, sku text, barcode text,
        title text, visible_attributes jsonb, visible_option_labels jsonb, ingredient_ids jsonb,
        image_url text, suppressed_at timestamptz);
      CREATE TABLE catalog_offers(offer_id text, sku_key text, product_key text, catalog_track text,
        truth_tier text, readiness_tier text, offer_mode text, availability text, inventory_quantity numeric,
        currency text, list_price numeric, merchant_effective_price numeric, estimated_best_price numeric,
        price_confidence numeric, source_system text, offer_payload jsonb, market text,
        suppressed_at timestamptz, updated_at timestamptz);
      CREATE TABLE external_product_seeds(id text, external_product_id text, market text, tool text,
        destination_url text, canonical_url text, domain text, title text, image_url text,
        price_amount numeric, price_currency text, availability text, seed_data jsonb,
        updated_at timestamptz, created_at timestamptz, status text, attached_product_key text);
      CREATE TABLE merchant_stores(merchant_id text, status text, domain text, platform text);
      CREATE TABLE product_group_members(merchant_id text, platform text, platform_product_id text,
        product_group_id text, is_primary boolean);
    `);
  });

  afterAll(async () => {
    if (db) {
      if (schema) await db.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.end();
    }
    if (previousFlags) {
      for (const [flag, value] of Object.entries(previousFlags)) {
        if (value === undefined) delete process.env[flag];
        else process.env[flag] = value;
      }
    }
  });

  // A listing = one catalog_products row + its merchant + one sku + its offers.
  // `age` orders updated_at (smaller = newer) so the feed's representative is fixed.
  const seed = async (listings) => {
    for (const table of ['catalog_products', 'index_pipeline_state', 'catalog_merchants', 'catalog_skus',
      'catalog_offers', 'external_product_seeds', 'merchant_stores']) {
      await db.query(`TRUNCATE ${table}`);
    }
    const merchants = new Map();
    const contentKeys = new Set();
    for (const [index, l] of listings.entries()) {
      const merchantId = l.merchant || `merch_${l.key}`;
      if (!merchants.has(merchantId)) {
        merchants.set(merchantId, true);
        await db.query(`INSERT INTO catalog_merchants(merchant_id, merchant_name, status) VALUES ($1, $2, $3)`,
          [merchantId, l.merchantName || `${l.key}.example`, l.merchantStatus || 'observed']);
      }
      const contentKey = l.contentKey === undefined ? 'ck_oat' : l.contentKey;
      if (contentKey) contentKeys.add(contentKey);
      await db.query(`INSERT INTO catalog_products(product_key, content_key, merchant_id, platform,
        source_product_id, title, brand, category_path, canonical_url, image_url, pivota_signature_id,
        pivota_canonical_url, product_payload, updated_at, suppressed_at, sync_status, pdp_scope)
        VALUES ($1, $2, $3, $4, $5, $6, 'Purito', 'beauty/skincare/moisturize/cream', $7, $8, $9, $10, $11,
          now() - make_interval(mins => $12::int), $13, $14, 'multi_merchant_canonical')`,
      [l.key, contentKey, merchantId, l.platform || 'external_seed', `src_${l.key}`, l.title,
        l.url === undefined ? `https://${l.key}.example/products/oat` : l.url, `https://cdn.example/${l.key}.jpg`,
        `sig_${l.key.replace(/_/g, '')}`, `https://agent.example/products/sig_${l.key.replace(/_/g, '')}`,
        JSON.stringify(l.payload || { seed_data: { destination_url: `https://${l.key}.example/seed`, availability: `seed_${l.key}` } }),
        l.age === undefined ? index : l.age, l.suppressed ? new Date() : null, l.syncStatus || 'live']);
      await db.query(`INSERT INTO catalog_skus(sku_key, product_key, source_variant_id) VALUES ($1, $2, $3)`,
        [`sku_${l.key}`, l.key, `variant_${l.key}`]);
      for (const [i, o] of (l.offers || []).entries()) {
        await db.query(`INSERT INTO catalog_offers(offer_id, sku_key, product_key, merchant_effective_price,
          currency, availability, market) VALUES ($1, $2, $3, $4, 'USD', $5, $6)`,
        [`offer_${l.key}_${i}`, `sku_${l.key}`, l.key, o.price, o.availability === undefined ? null : o.availability,
          o.market || 'US']);
      }
    }
    for (const contentKey of contentKeys) {
      await db.query(`INSERT INTO index_pipeline_state(content_key, serving_eligible, index_eligible)
        VALUES ($1, true, true)`, [contentKey]);
    }
  };

  const search = (includeSkuOffers, extra = {}) => fetchCanonicalChainRows({
    query: 'Oat Gel Cream', marketId: 'US', includeSkuOffers,
    deps: { query: (sql, params) => db.query(sql, params) }, ...extra,
  });

  const feed = async () => {
    let rows;
    await getProductEntityIndexFeed({ market: 'US', priced_only: true, limit: 10 }, {
      query: async (sql, params) => {
        rows = (await db.query(sql, params)).rows;
        return { rows };
      },
    });
    return rows;
  };

  // Every seller-identifying column of the row, and they must all name ONE listing.
  const expectServedListing = (row, key) => {
    expect(row.product_key).toBe(key);
    expect(row.merchant_id).toBe(`merch_${key}`);
    expect(row.merchant_name).toBe(`${key}.example`);
    expect(row.source_product_id).toBe(`src_${key}`);
    expect(row.pivota_signature_id).toBe(`sig_${key}`);
    expect(row.pivota_canonical_url).toBe(`https://agent.example/products/sig_${key}`);
    expect(row.canonical_url).toBe(`https://${key}.example/products/oat`);
    // The payload rides with the listing: the card builder falls back to it for URL/availability.
    expect(row.product_payload.seed_data.destination_url).toBe(`https://${key}.example/seed`);
  };
  const expectServedOffer = (row, key, includeSkuOffers) => {
    if (includeSkuOffers) {
      expect(row.offer_id).toMatch(new RegExp(`^offer_${key}_`));
      expect(row.sku_key).toBe(`sku_${key}`);
      expect(row.source_variant_id).toBe(`variant_${key}`);
    }
  };

  test('the quote limit follows all eligibility checks even after 128 cheaper candidates', async () => {
    const previous = process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD;
    process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD = 'on';
    try {
      await seed([{
        key: 'fallthrough', title: 'Oat Gel Cream', contentKey: 'ck_fallthrough',
        url: 'https://store.example/products/oat?variant=666666',
        offers: [{ price: 199, availability: 'in_stock' }],
      }]);
      await db.query(`
        UPDATE catalog_products SET description = 'Chosen seller', catalog_track = 'external_referral';
        UPDATE catalog_skus SET source_variant_id = '666666';
        INSERT INTO catalog_skus(sku_key, product_key, source_variant_id, suppressed_at)
          SELECT 'early_' || n, 'fallthrough', CASE WHEN n % 4 = 1 THEN '555555' ELSE '666666' END,
            CASE WHEN n % 4 = 2 THEN now() END FROM generate_series(1, 128) n;
        INSERT INTO catalog_offers(offer_id, sku_key, product_key, merchant_effective_price,
                                   currency, market, availability, source_system, offer_payload)
          SELECT 'bad_' || n, 'early_' || n, 'fallthrough', n, 'USD', 'US', 'in_stock',
            CASE WHEN n % 4 = 3 THEN 'variant_offer_projection_v1' END,
            CASE WHEN n % 4 = 0 THEN '{"price_valid_until":"2000-01-01"}'::jsonb END
          FROM generate_series(1, 128) n;
        INSERT INTO external_product_seeds(id, external_product_id, attached_product_key, price_currency, status, seed_data)
          VALUES ('currency', 'src_fallthrough', 'fallthrough', 'USD', 'active', '{"snapshot":{"price_currency":"CAD"}}');
      `);
      const [selected] = await feed();
      expect(Number(selected.price_amount)).toBe(199);
      expect(selected.quoted_variant_id).toBe('666666');
      expect(selected.product_description).toBe('Chosen seller');
      expect(selected.catalog_track).toBe('external_referral');
      await db.query(`UPDATE external_product_seeds SET seed_data = '{"snapshot":{"price_currency":"USD"}}'`);
      expect(Number((await feed())[0].price_amount)).toBe(3);
    } finally {
      if (previous === undefined) delete process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD;
      else process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD = previous;
    }
  });

  test('unscoped readers do not require the optional offer source column', async () => {
    const previous = process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD;
    await seed([{
      key: 'legacy', title: 'Oat Gel Cream', offers: [
        { price: 19, availability: 'in_stock' },
        { price: 17, availability: 'in_stock', market: 'SG' },
      ],
    }]);
    await db.query('ALTER TABLE catalog_offers RENAME COLUMN source_system TO saved_source_system');
    try {
      process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD = 'off';
      expect(Number((await feed())[0].price_amount)).toBe(19);
      process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD = 'on';
      let rows;
      await getProductEntityIndexFeed({ market: 'SG', priced_only: true, limit: 10 }, {
        query: async (sql, params) => {
          rows = (await db.query(sql, params)).rows;
          return { rows };
        },
      });
      expect(Number(rows[0].price_amount)).toBe(17);
    } finally {
      if (previous === undefined) delete process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD;
      else process.env.CANONICAL_SEED_PROJECTED_OFFER_CURRENCY_GUARD = previous;
      await db.query('ALTER TABLE catalog_offers RENAME COLUMN saved_source_system TO source_system');
    }
  });

  test('the quote gate checks sku, encoded selectors and bare selectors before choosing a sibling', async () => {
    const queries = [
      'sku=555555', 'variant=666666&sku=555555', '%76ariant=555555', 'variant=666666&varian%74=555555',
      '%20variant=555555', 'variant', 'selling_plan', '%73elling_plan=999', 'sku=666666', 'utm_source=web',
      'option_values=111,222', 'variant=666666&option_values=111,222',
      'selectedVariantId=555555', 'selected_sku_id=555555', 'optionValues=999',
      'option_values=111%2C222&sku=666666', 'utm_source=web&Option_Values=111,222',
      'option_values', 'option_values=', 'option_values=111&option_values=222',
      'option%5Fvalues=111,222', 'variant=666666&%6Fption_values=111,222',
      'utm_campaign=New%20Year&option_values=111,222&utm_medium=email',
    ];
    await seed(queries.map((query, i) => ({
      key: String(i), contentKey: 'ck_' + i, title: 'Oat Gel Cream',
      url: 'https://store.example/products/item?' + query, offers: [{ price: 4, availability: 'in_stock' }],
    })));
    await db.query(`
      UPDATE catalog_skus SET source_variant_id = '555555';
      UPDATE catalog_offers SET offer_payload = '{"price_valid_until":"2000-01-01"}';
      INSERT INTO catalog_skus (sku_key, product_key, source_variant_id)
        SELECT 'second_' || product_key, product_key, '666666' FROM catalog_products;
      INSERT INTO catalog_offers (offer_id, sku_key, product_key, merchant_effective_price, currency, availability, market)
        SELECT 'open_' || product_key, 'second_' || product_key, product_key, 199, 'USD', 'in_stock', 'US'
        FROM catalog_products;
    `);
    const observed = [(await feed()).map(row => row.content_key)];
    for (const sku of [true, false]) {
      const rows = await search(sku, { offerScope: { markets: ['US'], currency: 'USD', buyerMarket: 'US' } });
      observed.push(rows.map(row => row.product_key).sort());
    }
    expect(observed).toEqual([['ck_8', 'ck_9'], ['8', '9'], ['8', '9']]);
  });

  test('a payload permalink cannot replace or contradict the selected SKU', async () => {
    const root = 'https://store.example/products/cream?';
    const payloads = [
      { destination_url: root + 'variant=654321' },
      { canonical_url: root + 'sku=654321' },
      { snapshot: { destination_url: root + 'sku_id=654321' } },
      { snapshot: { canonical_url: root + 'variantId=654321' } },
      { snapshot: { destination_url: root + 'variant=123456&utm_campaign=New%20Year' } },
      { destination_url: root + 'sku=123456' },
      { seed_data: { snapshot: { canonical_url: root + 'variant=123456&option_values=111,222' } } },
      { snapshot: { destination_url: root + 'option_values=111,222' } },
      { destination_url: root + 'variant=123456&utm_content=option_values%3D111%2C222' },
    ];
    await seed(payloads.map((payload, i) => ({
      key: String(i), contentKey: 'ck_' + i, title: 'Oat Gel Cream', payload, offers: [{ price: 11 }],
    })));
    await db.query("UPDATE catalog_skus SET source_variant_id = '123456'");
    expect((await feed()).map(row => row.content_key)).toEqual(['ck_4', 'ck_5', 'ck_8']);
    for (const sku of [true, false]) {
      const rows = await search(sku, { offerScope: { markets: ['US'], currency: 'USD', buyerMarket: 'US' } });
      expect(rows.map(row => row.product_key).sort()).toEqual(['4', '5', '8']);
    }
  });

  test('product and seed lot dates veto a live quote, unrelated nested metadata does not', async () => {
    const cases = [
      { expiry_date: '2000-01-01' },
      { snapshot: { expiration_date: '2000-01-01' } },
      { seed_data: { description: 'EXP 2000-01-01' } },
      { seed_data: { snapshot: { expiry_date: '2000-01-01' } } },
      { seed_data: { snapshot: { title: 'Oat Gel Cream EXP 2000-01-01' } } },
      { expiry_date: '2099-01-01', promo: { expires_at: '2000-01-01' } },
    ];
    await seed(cases.map((payload, i) => ({
      key: String(i), contentKey: 'ck_' + i, title: 'Oat Gel Cream', payload, offers: [{ price: 11 }],
    })));
    expect((await feed()).map(row => row.content_key)).toEqual(['ck_5']);
    const info = await getProductEntityIndexFeed({ market: 'US', priced_only: false },
      { query: (sql, args) => db.query(sql, args) });
    expect(info.products.map(row => row.content_key)).toEqual(['ck_5']);
    const scoped = await search(true, { offerScope: { markets: ['US'], currency: 'USD', buyerMarket: 'US' } });
    expect(scoped.map(row => row.product_key)).toEqual(['5']);
  });

  test('the fast text path preserves every EXP casing and still applies structured lot dates', async () => {
    const markers = ['exp', 'exP', 'eXp', 'eXP', 'Exp', 'ExP', 'EXp', 'EXP'];
    const rows = [
      ...markers.map(label => ({ description: `保湿 ${label} 2000-01-01` })),
      { title: '크림', expiry_date: '2000-01-01' },
      { title: 'クリーム', expiration_date: '2099-01-01' },
      { description: 'daily skincare' },
    ];
    await seed(rows.map((snapshot, i) => ({
      key: String(i), contentKey: 'ck_' + i, title: 'Oat Gel Cream',
      payload: { seed_data: { snapshot } }, offers: [{ price: 11 }],
    })));
    expect((await feed()).map(row => row.content_key).sort()).toEqual(['ck_10', 'ck_9']);
  });

  test('the feed cannot display an expired snapshot title or hide dated copy behind a plain description', async () => {
    const variants = [
      { snapshot: { title: 'Oat Gel Cream EXP 2000-01-01' } },
      { description: 'EXP 2000-01-01' },
      { description: 'Oat Gel Cream', snapshot: { description: 'EXP 2000-01-01' } },
      { snapshot: { title: 'Oat Gel Cream EXP 2099-01-01' } },
    ];
    await seed(variants.map((payload, i) => ({
      key: String(i), contentKey: 'ck_' + i, title: 'Oat Gel Cream', payload, offers: [{ price: 11 }],
    })));
    await db.query("UPDATE catalog_products SET description = 'Oat Gel Cream'");
    const page = await getProductEntityIndexFeed({ market: 'US', limit: 10 },
      { query: (sql, args) => db.query(sql, args) });
    expect(page.products.map(row => row.content_key)).toEqual(['ck_3']);
  });

  test('US price and availability cannot fall back to a sibling after the pinned quote or lot expires', async () => {
    const listing = key => ({
      key, contentKey: 'ck_' + key, title: 'Oat Gel Cream',
      url: 'https://store.example/products/' + key + '?variant=555555',
      offers: [{ price: 4, availability: 'in_stock' }],
    });
    await seed(['active', 'lot', 'quote'].map(listing));
    await db.query(`
      UPDATE catalog_skus SET source_variant_id = '555555';
      UPDATE catalog_offers SET offer_payload = '{"price_valid_until":"2000-01-01"}' WHERE product_key = 'quote';
      UPDATE catalog_offers SET offer_payload = '{"expiry_date":"2000-01-01"}' WHERE product_key = 'lot';
      INSERT INTO catalog_skus (sku_key, product_key, source_variant_id)
        SELECT 'second_' || product_key, product_key, '666666' FROM catalog_products;
      INSERT INTO catalog_offers (offer_id, sku_key, product_key, merchant_effective_price, currency, availability, market)
        SELECT 'open_' || product_key, 'second_' || product_key, product_key, 199, 'USD', 'in_stock', 'US'
        FROM catalog_products;
    `);
    const scoped = await search(true, { offerScope: { markets: ['US'], currency: 'USD', buyerMarket: 'US' } });
    const info = await getProductEntityIndexFeed({ market: 'US', priced_only: false },
      { query: (sql, args) => db.query(sql, args) });
    expect({
      priced: (await feed()).map(row => [row.content_key, Number(row.price_amount)]),
      scoped: scoped.map(row => [row.product_key, row.source_variant_id, Number(row.merchant_effective_price)]),
      info: info.products.map(row => [row.content_key, row.price, row.currency, row.availability]),
    }).toEqual({
      priced: [['ck_active', 4]],
      scoped: [['active', '555555', 4]],
      info: [['ck_active', 4, 'USD', 'in_stock'], ['ck_quote', null, null, null]],
    });
  });

  test('scoped admission and selection require matching offer, product and active SKU in both branches', async () => {
    const keys = ['right', 'wrong', 'missing', 'hidden', 'duplicate', 'stale'];
    await seed(keys.map(key => ({
      key, title: 'Oat Gel Cream', contentKey: 'ck_' + key,
      offers: [{ price: key === 'wrong' ? 1 : 11, availability: 'in_stock' }],
    })));
    await db.query(`
      UPDATE catalog_offers SET sku_key = 'sku_right' WHERE product_key = 'wrong';
      DELETE FROM catalog_skus WHERE product_key = 'missing';
      UPDATE catalog_skus SET suppressed_at = now() WHERE product_key = 'hidden';
      UPDATE catalog_products SET canonical_url = canonical_url || '?variant=123456&variant=789123'
        WHERE product_key = 'duplicate';
      UPDATE catalog_products SET pivota_canonical_url = pivota_canonical_url || '?variant=123456'
        WHERE product_key = 'stale';
    `);
    expect((await feed()).map(row => row.content_key)).toEqual(['ck_right']);
    for (const sku of [true, false]) {
      const rows = await search(sku, { offerScope: { markets: ['US'], currency: 'USD', buyerMarket: 'US' } });
      expect(rows.map(row => [row.product_key, Number(row.merchant_effective_price)])).toEqual([['right', 11]]);
    }
  });

  test('US scoped search and feed agree on expiry copy in listing payload and snapshot', async () => {
    const listing = (key, payload) => ({
      key, contentKey: 'ck_' + key, title: 'Oat Gel Cream', payload,
      offers: [{ price: 11, availability: 'in_stock' }],
    });
    await seed([
      listing('good', { snapshot: { description: 'Expiry: 2099-01-01' } }),
      listing('body', { description: 'EXP 2000-01-01' }),
      listing('snapshot', { snapshot: { description: 'EXP 2000-01-01' } }),
    ]);
    const scoped = await search(true, { offerScope: { markets: ['US'], currency: 'USD', buyerMarket: 'US' } });
    expect((await feed()).map(row => row.content_key)).toEqual(['ck_good']);
    expect(scoped.map(row => row.product_key)).toEqual(['good']);
  });

  test('explicit expiry labels survive seller text spacing, bracketed EXP and unpadded dates', async () => {
    const labels = [
      'EXP:\u00a02000-01-01', 'EXP:\u202f2000-01-01', 'EXP&#160;2000-01-01', 'EXP&#xA0;2000-01-01',
      '[EXP] 2000-01-01', 'EXP 2000/1/1', '[EXP] 2099-01-01', 'Expert 2000-01-01',
    ];
    await seed(labels.map((_, i) => ({
      key: String(i), contentKey: 'ck_' + i, title: 'Oat Gel Cream', offers: [{ price: 11 }],
    })));
    await db.query('UPDATE catalog_products SET description = ($1::text[])[product_key::int + 1]', [labels]);
    expect((await feed()).map(row => row.content_key)).toEqual(['ck_6', 'ck_7']);
  });

  test('same all-SKU set and price do not collapse different quoted shades across cursor pages', async () => {
    const card = {
      merchant: 'shared', title: 'Oat Gel Cream', url: 'https://store.example/products/oat',
      offers: [{ price: 11, availability: 'in_stock' }],
    };
    await seed(['a', 'b', 'c'].map(key => ({ ...card, key, contentKey: 'ck_' + key })));
    await db.query(`
      UPDATE catalog_skus SET source_variant_id = CASE WHEN product_key = 'b' THEN '789123' ELSE '123456' END;
      INSERT INTO catalog_skus (sku_key, product_key, source_variant_id)
        VALUES ('other_a', 'a', '789123'), ('other_b', 'b', '123456'), ('other_c', 'c', '789123');
    `);
    // A and C quote the same shade and should deduplicate. B quotes only the other shade.
    expect((await feed()).map(row => row.content_key)).toEqual(['ck_a', 'ck_b']);
    const fetchPage = cursor => getProductEntityIndexFeed({ market: 'US', limit: 1, cursor },
      { query: (sql, args) => db.query(sql, args) });
    const first = await fetchPage();
    expect(first.products.map(row => row.content_key)).toEqual(['ck_a']);
    expect(first.cursor_info.has_next_page).toBe(true);
    const second = await fetchPage(first.cursor_info.next_cursor);
    expect(second.products.map(row => row.content_key)).toEqual(['ck_b']);
    expect(second.cursor_info.has_next_page).toBe(false);
  });

  test('page offer counts include all members but ignore suppressed SKUs and other pages', async () => {
    const card = { title: 'Oat Gel Cream', offers: [{ price: 21 }] };
    await seed([
      { ...card, key: 'a', contentKey: 'ck_a' },
      { ...card, key: 'b', contentKey: 'ck_a', offers: [{ price: 24 }, { price: 25 }] },
      { ...card, key: 'c', contentKey: 'ck_b' },
    ]);
    await db.query(`
      INSERT INTO catalog_skus(sku_key, product_key, source_variant_id, suppressed_at)
        VALUES ('retired', 'a', '111111', now()), ('unsold', 'b', '222222', NULL);
      INSERT INTO catalog_offers(offer_id, sku_key, product_key, merchant_effective_price, currency, market)
        VALUES ('ignore', 'retired', 'a', 1, 'USD', 'US');
    `);
    const page = cursor => getProductEntityIndexFeed({ market: 'US', limit: 1, cursor },
      { query: (sql, args) => db.query(sql, args) });
    const first = await page();
    expect(first.products[0]).toMatchObject({ content_key: 'ck_a', offer_count: 3 });
    expect(first.products[0].member_refs).toHaveLength(2);
    const next = await page(first.cursor_info.next_cursor);
    expect(next.products[0]).toMatchObject({ content_key: 'ck_b', offer_count: 1 });
    expect(next.cursor_info.has_next_page).toBe(false);
  });

  test('nested lot or copy expiry still vetoes a current outer date', async () => {
    const card = { title: 'Oat Gel Cream', offers: [{ price: 21 }] };
    const listing = (key, snapshot) => ({
      ...card, key, contentKey: 'ck_' + key,
      payload: { expiration_date: '2099-01-01', expiry_date: '', seed_data: { snapshot } },
    });
    await seed([
      listing('a', { expiry_date: '2020-01-01' }),
      listing('b', { description: 'eXp 2020年1月1日' }),
      listing('c', { expiration_date: '2099-03-01' }),
      listing('d', { description: 'Experience 2020年1月1日' }),
    ]);
    expect((await feed()).map(row => row.content_key)).toEqual(['ck_c', 'ck_d']);
  });

  test('a repeated quoted storefront card cannot reappear beyond a content cursor', async () => {
    const url = 'https://store.example/products/oat';
    const card = { title: 'Oat Cream', offers: [{ price: 21 }], url };
    await seed([
      { ...card, key: 'a', contentKey: 'ck_a' },
      { ...card, key: 'b', contentKey: 'ck_b' },
      { ...card, key: 'c', contentKey: 'ck_c', title: 'Oat Cream 100ml' },
      { ...card, key: 'd', contentKey: 'ck_d', url: url + '?variant=1' },
      { ...card, key: 'e', contentKey: 'ck_e', url: url + '?variant=2' },
      { ...card, key: 'f', contentKey: 'ck_f', offers: [{ price: 17 }] },
    ]);
    await db.query("UPDATE catalog_skus SET source_variant_id = CASE product_key WHEN 'd' THEN '1' WHEN 'e' THEN '2' ELSE '123456' END");
    const rows = await feed();
    expect(rows.map(r => r.content_key)).toEqual(['ck_a', 'ck_c', 'ck_d', 'ck_e', 'ck_f']);
    expect(Number(rows[0].total_rows)).toBe(5);
    const fetchPage = cursor => getProductEntityIndexFeed({ market: 'US', limit: 1, cursor },
      { query: (sql, args) => db.query(sql, args) });
    const first = await fetchPage();
    const next = await fetchPage(first.cursor_info.next_cursor);
    expect(next.products[0].content_key).toBe('ck_c');
  });

  test.each([
    ['suppressed', { suppressed: true }],
    ['stale', { syncStatus: 'stale' }],
    ['archived', { syncStatus: 'archived' }],
    ['source unavailable', { payload: { source_unavailable_v1: { contract_version: 'external_seed.source_unavailable.v1' } } }],
    ['invalid signature', {}],
  ])('an earlier %s alias cannot displace a servable card before pagination', async (defect, patch) => {
    const common = {
      merchant: 'shared', title: 'Oat Gel Cream', url: 'https://store.example/products/item',
      offers: [{ price: 11, availability: 'in_stock' }],
    };
    await seed([
      { ...common, key: 'a', contentKey: 'ck_a', ...patch },
      { ...common, key: 'b', contentKey: 'ck_b' },
    ]);
    await db.query("UPDATE catalog_skus SET source_variant_id = '123456'");
    if (defect === 'invalid signature') {
      await db.query("UPDATE catalog_products SET pivota_signature_id = 'sig_x-invalid' WHERE product_key = 'a'");
    }
    const first = await getProductEntityIndexFeed({ market: 'US', limit: 1 },
      { query: (sql, args) => db.query(sql, args) });
    expect(first.products.map(row => row.content_key)).toEqual(['ck_b']);
    expect(first.cursor_info.has_next_page).toBe(false);
  });

  test('same page and price keep a single shade, a broader range and unknown variants separate', async () => {
    const card = { title: 'Lip Color', offers: [{ price: 21 }], url: 'https://store.example/products/lip' };
    await seed(['a', 'b', 'c', 'd', 'e'].map(key => ({ ...card, key, contentKey: 'ck_' + key })));
    await db.query("UPDATE catalog_skus SET source_variant_id = '123456' WHERE product_key IN ('a','b','c')");
    await db.query("UPDATE catalog_skus SET source_variant_id = '789123' WHERE product_key = 'c'");
    await db.query("INSERT INTO catalog_skus(sku_key, product_key, source_variant_id) VALUES ('extra','b','789123')");
    await db.query("UPDATE catalog_skus SET source_variant_id = 'unknown' WHERE product_key IN ('d','e')");
    expect((await feed()).map(r => r.content_key)).toEqual(['ck_a', 'ck_b', 'ck_c', 'ck_d', 'ck_e']);
  });

  test('regression: CATKIN 1 shade vs 10 shades on same page stay separate with intact sig IDs and stable pagination', async () => {
    const catkinUrl = 'https://www.catkin.com/products/catkin-tinted-glossy-lip-balm';
    await seed([
      { key: 'catkin_one', contentKey: 'ck_catkin_one', title: 'CATKIN Tinted Glossy Lip Balm', url: catkinUrl, offers: [{ price: 15.99 }] },
      { key: 'catkin_ten', contentKey: 'ck_catkin_ten', title: 'CATKIN Tinted Glossy Lip Balm', url: catkinUrl, offers: [{ price: 15.99 }] },
    ]);
    await db.query("UPDATE catalog_products SET pivota_signature_id = 'sig_151b4e66473dd8e806db74c373ad8e0a', brand = 'Catkin' WHERE product_key = 'catkin_one'");
    await db.query("UPDATE catalog_products SET pivota_signature_id = 'sig_58f5fa61a1daf3544b1352ad', brand = 'Catkin' WHERE product_key = 'catkin_ten'");
    await db.query("UPDATE catalog_skus SET source_variant_id = '400005' WHERE product_key = 'catkin_one'");
    await db.query("UPDATE catalog_skus SET source_variant_id = '400001' WHERE product_key = 'catkin_ten'");
    for (let i = 2; i <= 10; i += 1) {
      await db.query(
        'INSERT INTO catalog_skus(sku_key, product_key, source_variant_id) VALUES ($1, $2, $3)',
        [`sku_catkin_ten_${i}`, 'catkin_ten', `40000${i}`],
      );
    }
    const rows = await feed();
    expect(rows.map((r) => r.product_entity_id).sort()).toEqual([
      'sig_151b4e66473dd8e806db74c373ad8e0a',
      'sig_58f5fa61a1daf3544b1352ad',
    ]);
    const page1 = await getProductEntityIndexFeed({ market: 'US', limit: 1 }, { query: (sql, args) => db.query(sql, args) });
    const page2 = await getProductEntityIndexFeed({ market: 'US', limit: 1, cursor: page1.cursor_info.next_cursor }, { query: (sql, args) => db.query(sql, args) });
    expect([page1.products[0].product_entity_id, page2.products[0].product_entity_id].sort()).toEqual([
      'sig_151b4e66473dd8e806db74c373ad8e0a',
      'sig_58f5fa61a1daf3544b1352ad',
    ]);
  });

  test('regression: TIRTIR 100 mL vs 15 mL keep distinct cards and public identities', async () => {
    await seed([
      { key: 'tirtir_100', contentKey: 'ck_tirtir_100', title: 'Collagen Lifting Eye Cream 100ml', url: 'https://tirtir.global/products/collagen-lifting-eye-cream', offers: [{ price: 28 }] },
      { key: 'tirtir_15', contentKey: 'ck_tirtir_15', title: 'TIRTIR Collagen Lifting Eye Cream (15ml)', url: 'https://eyurs.com/products/tirtir-collagen-lifting-eye-cream-15ml', offers: [{ price: 19 }] },
    ]);
    await db.query("UPDATE catalog_products SET pivota_signature_id = 'sig_94a72ce6f9981007a38ff78a15999197', brand = 'TIRTIR' WHERE product_key = 'tirtir_100'");
    await db.query("UPDATE catalog_products SET pivota_signature_id = 'sig_c47fc1df1cc1dbb8ea37443749c32df8', brand = 'TIRTIR' WHERE product_key = 'tirtir_15'");
    const rows = await feed();
    expect(rows.map((r) => r.product_entity_id).sort()).toEqual([
      'sig_94a72ce6f9981007a38ff78a15999197',
      'sig_c47fc1df1cc1dbb8ea37443749c32df8',
    ]);
  });

  test('regression: removed/suppressed variant does not pollute native_variant_ids while sibling remains available', async () => {
    const url = 'https://www.catkin.com/products/catkin-tinted-glossy-lip-balm';
    await seed([
      { key: 'active_one', contentKey: 'ck_a', title: 'Lip Balm', url, offers: [{ price: 15 }] },
      { key: 'had_removed_sibling', contentKey: 'ck_b', title: 'Lip Balm', url: 'http://catkin.com/products/catkin-tinted-glossy-lip-balm/', offers: [{ price: 15 }] },
    ]);
    await db.query("UPDATE catalog_skus SET source_variant_id = '500001' WHERE product_key IN ('active_one', 'had_removed_sibling')");
    // Removed sibling has a non-numeric ID and suppressed_at set; it must NOT poison active native_variant_ids.
    await db.query("INSERT INTO catalog_skus(sku_key, product_key, source_variant_id, suppressed_at) VALUES ('sku_removed', 'had_removed_sibling', 'removed_legacy', now())");
    await db.query("INSERT INTO catalog_offers(offer_id, sku_key, product_key, merchant_effective_price, currency, availability, market) VALUES ('offer_removed', 'sku_removed', 'had_removed_sibling', 5, 'USD', 'in_stock', 'US')");
    const rows = await feed();
    // Both cards now have identical active variant set ['500001'] and normalized URL -> collapsed cleanly to 1 card, serving the $15 active sibling (never the $5 suppressed variant).
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].price_amount)).toBe(15);
    expect(rows[0].native_variant_ids).toEqual(['500001']);
  });

  test('regression: Singapore expiry statement from losing seller never leaks title or description onto winning US seller', async () => {
    await seed([
      {
        key: 'cocomo_sg',
        contentKey: 'ck_cosrx_propolis',
        title: '[EXPIRATION IMMINENT] [COSRX] Full Fit Propolis Synergy Toner 150ml',
        url: 'https://cocomo.sg/products/cosrx-full-fit-propolis-synergy-toner',
        age: 0, // newest -> row_rank = 1
        offers: [{ price: 12, availability: 'in_stock', market: 'US' }],
      },
      {
        key: 'cosrx_us',
        contentKey: 'ck_cosrx_propolis',
        title: 'COSRX Full Fit Propolis Synergy Toner',
        url: 'https://www.cosrx.com/products/full-fit-propolis-synergy-toner',
        age: 5,
        offers: [{ price: 22, availability: 'in_stock', market: 'US' }],
      },
    ]);
    await db.query(`UPDATE catalog_products SET description =
      CASE WHEN product_key = 'cocomo_sg'
        THEN 'Ready stock in Singapore. Listed expiry: 19 June 2020. Please confirm batch with COCOMO.'
        ELSE 'Official US stock of Full Fit Propolis Synergy Toner 150ml.'
      END`);
    const rows = await feed();
    expect(rows).toHaveLength(1);
    expect(rows[0].merchant_id).toBe('merch_cosrx_us');
    expect(rows[0].product_name).toBe('COSRX Full Fit Propolis Synergy Toner');
    expect(rows[0].product_description).toBe('Official US stock of Full Fit Propolis Synergy Toner 150ml.');
    expect(rows[0].product_name).not.toContain('EXPIRATION');
    expect(rows[0].product_description).not.toContain('Singapore');
    expect(Number(rows[0].price_amount)).toBe(22);
    // Public identity stays intact on the representative.
    expect(rows[0].product_entity_id).toBe('sig_cocomosg');
  });

  const OHLOLLY = { key: 'ohlolly', title: 'Oat Gel Cream', offers: [
    { price: 21, availability: 'out_of_stock' }, { price: 21, availability: 'out_of_stock' }] };
  // Not recalled: its title does not carry the query. Same content_key.
  const SOKOGLAM = { key: 'sokoglam', title: 'Calming Cream', offers: [
    { price: 19.5, availability: 'in_stock' }, { price: 19.5, availability: 'in_stock' }] };

  test.each([true, false])('ACCEPT flagship: ohlolly $21 out_of_stock + sokoglam $19.50 in_stock -> one sokoglam card (sku offers: %s)', async (includeSkuOffers) => {
    await seed([OHLOLLY, SOKOGLAM]);
    const rows = await search(includeSkuOffers);
    expect(rows).toHaveLength(1);
    expectServedListing(rows[0], 'sokoglam');
    expectServedOffer(rows[0], 'sokoglam', includeSkuOffers);
    expect(Number(rows[0].merchant_effective_price)).toBe(19.5);
    expect(rows[0].availability).toBe('in_stock');
    // What the row EARNED stays: the recalled listing's content and rank.
    expect(rows[0].product_title).toBe('Oat Gel Cream');
    expect(rows[0].content_key).toBe('ck_oat');
    expect(rows[0].recalled_product_key).toBe('ohlolly');
  });

  test('ACCEPT flagship on the index feed: the entry sells from sokoglam', async () => {
    await seed([{ ...OHLOLLY, age: 0 }, { ...SOKOGLAM, age: 5 }]);
    await db.query(`UPDATE catalog_products SET description =
      CASE WHEN product_key = 'ohlolly' THEN 'Ready stock in Singapore' ELSE 'Ships from US' END`);
    const rows = await feed();
    expect(rows).toHaveLength(1);
    const [entry] = rows;
    expect(entry.product_description).toBe('Ships from US');
    // Identity stays with the representative (newest, ohlolly): the entity id and its Pivota PDP.
    expect(entry.product_entity_id).toBe('sig_ohlolly');
    expect(entry.canonical_url).toBe('https://agent.example/products/sig_ohlolly');
    // Every seller field names sokoglam.
    expect(entry.merchant_id).toBe('merch_sokoglam');
    expect(entry.merchant_name).toBe('sokoglam.example');
    expect(entry.source_product_id).toBe('src_sokoglam');
    expect(entry.external_product_id).toBe('src_sokoglam');
    expect(entry.destination_url).toBe('https://sokoglam.example/products/oat');
    expect(entry.domain).toBe('sokoglam.example');
    expect(entry.seed_data.seed_data.destination_url).toBe('https://sokoglam.example/seed');
    expect(Number(entry.price_amount)).toBe(19.5);
    expect(entry.availability).toBe('in_stock');
    expect(entry.seller_count).toBe(2);
  });

  test.each([
    ['cheapest listing out_of_stock loses to a pricier in-stock listing',
      [{ price: 13, availability: 'out_of_stock' }], [{ price: 30, availability: 'in_stock' }], 'sokoglam', 30],
    ['unknown availability is sellable and wins on price',
      [{ price: 10, availability: 'unknown' }], [{ price: 12, availability: 'in_stock' }], 'ohlolly', 10],
    ['NULL availability is sellable and wins on price',
      [{ price: 10, availability: null }], [{ price: 12, availability: 'in_stock' }], 'ohlolly', 10],
    ['every listing out_of_stock: still one card, the cheapest, marked out_of_stock',
      [{ price: 21, availability: 'out_of_stock' }], [{ price: 19.5, availability: 'sold_out' }], 'sokoglam', 19.5],
    ['market preference stays ahead of stock across listings',
      [{ price: 21, availability: 'out_of_stock', market: 'US' }], [{ price: 5, availability: 'in_stock', market: 'CA' }], 'ohlolly', 21],
    ['a listing with no priced offer never wins over a priced one',
      [{ price: 21, availability: 'out_of_stock' }], [{ price: 0, availability: 'in_stock' }], 'ohlolly', 21],
  ])('ACCEPT %s', async (_name, recalledOffers, siblingOffers, winner, price) => {
    await seed([{ ...OHLOLLY, offers: recalledOffers, age: 0 }, { ...SOKOGLAM, offers: siblingOffers, age: 5 }]);
    for (const includeSkuOffers of [true, false]) {
      const rows = await search(includeSkuOffers);
      expect(rows).toHaveLength(1);
      expectServedListing(rows[0], winner);
      expectServedOffer(rows[0], winner, includeSkuOffers);
      expect(Number(rows[0].merchant_effective_price)).toBe(price);
    }
    const entries = await feed();
    expect(entries).toHaveLength(1);
    expect(entries[0].merchant_id).toBe(`merch_${winner}`);
    expect(entries[0].destination_url).toBe(`https://${winner}.example/products/oat`);
    expect(Number(entries[0].price_amount)).toBe(price);
  });

  test('ACCEPT a single-listing product is served from its own listing, exactly as before', async () => {
    await seed([{ ...OHLOLLY, offers: [{ price: 21, availability: 'out_of_stock' }, { price: 18, availability: 'out_of_stock' }] }]);
    for (const includeSkuOffers of [true, false]) {
      const rows = await search(includeSkuOffers);
      expect(rows).toHaveLength(1);
      expectServedListing(rows[0], 'ohlolly');
      expect(rows[0].recalled_product_key).toBe('ohlolly');
      expect(Number(rows[0].merchant_effective_price)).toBe(18);
      expect(rows[0].availability).toBe('out_of_stock');
    }
  });

  test('ACCEPT a NULL content_key is a product of one', async () => {
    await seed([{ ...OHLOLLY, contentKey: null }, { ...SOKOGLAM, contentKey: null }]);
    await db.query(`INSERT INTO index_pipeline_state(content_key, serving_eligible) VALUES (NULL, true)`);
    // NULL never joins index_pipeline_state, so nothing is recalled — and nothing is invented.
    expect(await search(true)).toHaveLength(0);
  });

  test('REFUSE two cards for one product, lost products, or reordering: recalled siblings take distinct listings', async () => {
    // Both listings recalled (both titles carry the query), plus two unrelated products around them.
    await seed([
      { key: 'alpha', title: 'Oat Gel Cream Alpha Edition', contentKey: 'ck_alpha', offers: [{ price: 5, availability: 'in_stock' }] },
      { ...OHLOLLY, title: 'Oat Gel Cream' },
      { ...SOKOGLAM, title: 'Purito Oat Gel Cream Jar' },
      { key: 'omega', title: 'Big Oat Gel Cream Tub', contentKey: 'ck_omega', offers: [{ price: 9, availability: 'out_of_stock' }] },
    ]);
    for (const includeSkuOffers of [true, false]) {
      const rows = await search(includeSkuOffers);
      expect(rows).toHaveLength(4);
      // Order is the recalled rows' earned order: the exact title (+100) first.
      expect(rows.map((row) => row.recalled_product_key)).toEqual(
        [...rows].sort((a, b) => Number(b.rank_score) - Number(a.rank_score)).map((row) => row.recalled_product_key));
      expect(rows[0].recalled_product_key).toBe('ohlolly');
      expect(rows[0].product_title).toBe('Oat Gel Cream');
      // The product's first position sells from its best listing; its second shows the other one.
      expectServedListing(rows[0], 'sokoglam');
      expect(rows[0].availability).toBe('in_stock');
      const oatRows = rows.filter((row) => row.content_key === 'ck_oat');
      expect(oatRows).toHaveLength(2);
      expect(oatRows.map((row) => row.product_key).sort()).toEqual(['ohlolly', 'sokoglam']);
      expectServedListing(oatRows[1], 'ohlolly');
      // Unrelated products: untouched, one row each.
      for (const key of ['alpha', 'omega']) {
        const own = rows.filter((row) => row.content_key === `ck_${key}`);
        expect(own).toHaveLength(1);
        expectServedListing(own[0], key);
      }
    }
  });

  test('REFUSE losing a product: a RECALLED listing that fails a sibling-only filter still keeps its row', async () => {
    // Recall itself does not read sync_status, so a stale listing can be recalled today. It must
    // stay in its own product's pool, or the second slot would find no listing and the row would vanish.
    await seed([
      { ...OHLOLLY, title: 'Oat Gel Cream' },
      { ...SOKOGLAM, title: 'Purito Oat Gel Cream Jar', syncStatus: 'stale' },
    ]);
    for (const includeSkuOffers of [true, false]) {
      const rows = await search(includeSkuOffers);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.product_key).sort()).toEqual(['ohlolly', 'sokoglam']);
      expect(rows.map((row) => row.recalled_product_key).sort()).toEqual(['ohlolly', 'sokoglam']);
    }
  });

  test.each([
    ['a suppressed listing', { suppressed: true }],
    ['a non-live (stale) listing', { syncStatus: 'stale' }],
    ['an archived listing', { syncStatus: 'archived' }],
    ['a test/demo merchant', { merchant: 'merch_test_ownist_001' }],
    ['an inactive merchant', { merchantStatus: 'suspended' }],
    ['a source-unavailable external seed', { payload: { source_unavailable_v1: { status: 'source_unavailable' },
      seed_data: { destination_url: 'https://sokoglam.example/seed' } } }],
  ])('REFUSE an offer from %s — the recalled listing keeps the card', async (_name, overrides) => {
    await seed([OHLOLLY, { ...SOKOGLAM, ...overrides }]);
    for (const includeSkuOffers of [true, false]) {
      const rows = await search(includeSkuOffers);
      expect(rows).toHaveLength(1);
      expectServedListing(rows[0], 'ohlolly');
      expect(rows[0].availability).toBe('out_of_stock');
    }
  });

  test('REFUSE a sibling outside the request\'s merchant scope', async () => {
    await seed([{ ...OHLOLLY, merchant: 'merch_ohlolly' }, SOKOGLAM]);
    const rows = await search(true, { merchantId: 'merch_ohlolly' });
    expect(rows).toHaveLength(1);
    expectServedListing(rows[0], 'ohlolly');
  });

  test('REFUSE a sibling whose only offer is outside the request\'s offer scope (currency / market)', async () => {
    await seed([
      { ...OHLOLLY, offers: [{ price: 21, availability: 'out_of_stock', market: 'US' }] },
      { ...SOKOGLAM, offers: [{ price: 19.5, availability: 'in_stock', market: 'GB' }] },
    ]);
    // No market PREFERENCE here, so only the scope can keep the in-stock sibling out.
    const rows = await search(true, { marketId: null, offerScope: { markets: ['US'] } });
    expect(rows).toHaveLength(1);
    expectServedListing(rows[0], 'ohlolly');
    // Control: the same sibling IS eligible when the scope admits its market.
    const widened = await search(true, { marketId: null, offerScope: { markets: ['US', 'GB'] } });
    expectServedListing(widened[0], 'sokoglam');
  });

  test('REFUSE a sibling outside the request\'s market (external seed with no matching seed market)', async () => {
    await seed([OHLOLLY, SOKOGLAM]);
    // marketWhere exempts multi_merchant_canonical rows; make the sibling a plain external seed row
    // whose seed market is KR, so it fails the SAME market clause the recalled row passes.
    await db.query(`UPDATE catalog_products SET pdp_scope = NULL WHERE product_key = 'sokoglam'`);
    await db.query(`UPDATE catalog_products SET pdp_scope = NULL WHERE product_key = 'ohlolly'`);
    await db.query(`INSERT INTO external_product_seeds(external_product_id, market) VALUES ('src_ohlolly', 'US'), ('src_sokoglam', 'KR')`);
    const rows = await search(true);
    expect(rows).toHaveLength(1);
    expectServedListing(rows[0], 'ohlolly');
    await db.query(`UPDATE external_product_seeds SET market = 'US' WHERE external_product_id = 'src_sokoglam'`);
    expectServedListing((await search(true))[0], 'sokoglam');
  });
});
