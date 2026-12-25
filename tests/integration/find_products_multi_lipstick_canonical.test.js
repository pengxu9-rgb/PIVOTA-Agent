const nock = require('nock');
const request = require('supertest');

function canonicalLipstickRows(count = 18) {
  return Array.from({ length: count }, (_, index) => ({
    merchant_id: 'external_seed',
    product_key: `prod::external_seed::external_seed::ext_lipstick_${index}`,
    platform: 'external_seed',
    source_product_id: `ext_lipstick_${index}`,
    pivota_signature_id: `sig_lipstick_${index}`,
    pivota_canonical_url: `https://agent.pivota.cc/products/sig_lipstick_${index}`,
    product_title: `Fenty Icon Lipstick Shade ${index}`,
    product_description: 'A canonical lipstick row from catalog_products.',
    brand: index % 2 ? 'Fenty Beauty' : 'MAC',
    product_type: 'Lipstick',
    category: 'Lipstick',
    category_path: 'beauty/makeup/lip/lipstick',
    canonical_url: `https://brand.example/products/lipstick-${index}`,
    product_image_url: `https://cdn.example.com/lipstick-${index}.jpg`,
    catalog_track: 'external_referral',
    truth_tier: 'observed',
    readiness_tier: 'referral_only',
    pdp_scope: 'unverified',
    // Offer-row columns from the catalog_offers join. These are the ONLY price
    // source the canonical-chain mapper reads: amount and currency must come
    // from the same offer row or the product ships no price and the serving
    // gate drops it. This fixture previously carried price only in
    // seed_data.price_amount and relied on the payload fallback that has since
    // been deleted; on prod 2026-08-05, 9,276 of 9,289 serving-eligible
    // products carry these columns, so this shape is the representative one.
    merchant_effective_price: '24.00',
    currency: 'USD',
    product_payload: {
      seed_data: {
        price_amount: '24.00',
        price_currency: 'USD',
        availability: 'in stock',
      },
    },
    rank_score: 90,
  }));
}

function canonicalElectronicsRows(count = 10) {
  const products = [
    ['AirPods Pro', 'Apple', 'electronics/audio/earbuds_wireless'],
    ['QuietComfort Earbuds II', 'Bose', 'electronics/audio/earbuds_wireless'],
    ['WF-1000XM5', 'Sony', 'electronics/audio/earbuds_wireless'],
    ['Galaxy Buds3 Pro', 'Samsung', 'electronics/audio/earbuds_wireless'],
    ['Studio Buds +', 'Beats', 'electronics/audio/earbuds_wireless'],
    ['WH-1000XM5', 'Sony', 'electronics/audio/headphones_noise_cancelling'],
    ['QuietComfort Headphones', 'Bose', 'electronics/audio/headphones_noise_cancelling'],
    ['MOMENTUM 4 Wireless', 'Sennheiser', 'electronics/audio/headphones_noise_cancelling'],
    ['Live 770NC', 'JBL', 'electronics/audio/headphones_noise_cancelling'],
    ['AirPods Max', 'Apple', 'electronics/audio/headphones_wireless'],
  ];
  return products.slice(0, count).map(([title, brand, categoryPath], index) => ({
    merchant_id: 'catalog_enrichment_agent',
    merchant_name: brand,
    product_key: `prod::catalog::electronics::${index}`,
    platform: 'catalog_enrichment',
    source_product_id: `electronics_${index}`,
    pivota_signature_id: `sig_electronics_${index}`,
    pivota_canonical_url: `https://agent.pivota.cc/products/sig_electronics_${index}`,
    product_title: title,
    product_description: `${title} canonical electronics row.`,
    brand,
    product_type: categoryPath.includes('earbuds') ? 'Wireless Earbuds' : 'Headphones',
    category: 'Electronics',
    category_path: categoryPath,
    canonical_url: `https://merchant.example/products/electronics-${index}`,
    product_image_url: `https://cdn.example.com/electronics-${index}.jpg`,
    catalog_track: 'external_referral',
    truth_tier: 'observed',
    readiness_tier: 'referral_only',
    pdp_scope: 'unverified',
    product_payload: {
      seed_data: {
        price_amount: index < 5 ? '199.99' : '299.99',
        price_currency: 'USD',
        availability: 'in stock',
      },
    },
    rank_score: 90,
  }));
}

describe('find_products_multi canonical lipstick recall', () => {
  let prevEnv;

  beforeEach(() => {
    jest.resetModules();
    nock.cleanAll();
    nock.disableNetConnect();
    nock.enableNetConnect((host) => String(host || '').includes('127.0.0.1') || String(host || '').includes('localhost'));
    prevEnv = { ...process.env };
    process.env.PIVOTA_API_BASE = 'http://pivota.test';
    process.env.PIVOTA_API_KEY = 'test_key';
    process.env.API_MODE = 'REAL';
    process.env.DATABASE_URL = 'postgres://canonical-test';
    process.env.FIND_PRODUCTS_MULTI_ROUTE_DEBUG = '1';
    process.env.AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED = 'false';
  });

  afterEach(() => {
    process.env = prevEnv;
    jest.dontMock('../../src/db');
    jest.resetModules();
    nock.cleanAll();
    nock.enableNetConnect();
  });

  test('lipstick query returns canonical-chain catalog rows with telemetry', async () => {
    const observedSql = [];
    jest.doMock('../../src/db', () => ({
      query: async (sql) => {
        const text = String(sql || '');
        observedSql.push(text);
        if (text.includes('FROM catalog_products')) return { rows: canonicalLipstickRows(18) };
        if (text.includes('FROM external_product_seeds')) return { rows: [] };
        return { rows: [] };
      },
    }));

    const app = require('../../src/server');
    const resp = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: { search: { query: 'lipstick', page: 1, limit: 20, market: 'US' } },
        metadata: { source: 'shopping_agent', market: 'US' },
      });

    expect(resp.status).toBe(200);
    expect(resp.body.products.length).toBeGreaterThanOrEqual(15);
    expect(resp.body.products.every((item) => item.source === 'canonical_chain')).toBe(true);
    expect(resp.body.metadata).toEqual(expect.objectContaining({
      canonical_path_executed: true,
      canonical_raw_count: 18,
      canonical_dedupe_count: 0,
      query_understanding_executed: true,
    }));
    expect(resp.body.metadata?.route_health).toEqual(expect.objectContaining({
      canonical_path_executed: true,
      canonical_raw_count: 18,
      canonical_dedupe_count: 0,
    }));
    expect(observedSql.some((sql) => sql.includes('FROM catalog_products'))).toBe(true);
  });

  test('electronics query can return canonical-chain catalog rows before slow upstream search', async () => {
    const observedSql = [];
    jest.doMock('../../src/db', () => ({
      query: async (sql) => {
        const text = String(sql || '');
        observedSql.push(text);
        if (text.includes('FROM catalog_products')) return { rows: canonicalElectronicsRows(10) };
        return { rows: [] };
      },
    }));

    const upstreamSearch = nock('http://pivota.test')
      .post('/agent/v2/products/search')
      .query(true)
      .delay(250)
      .reply(200, {
        status: 'success',
        success: true,
        products: [{ product_id: 'upstream_should_not_win', merchant_id: 'slow_merchant' }],
        total: 1,
      });

    const app = require('../../src/server');
    const resp = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: { search: { query: 'bluetooth earbuds', page: 1, limit: 20, market: 'US' } },
        metadata: { source: 'shopping_agent', market: 'US' },
      });

    expect(resp.status).toBe(200);
    expect(resp.body.products.length).toBeGreaterThanOrEqual(6);
    expect(resp.body.products.every((item) => item.source === 'canonical_chain')).toBe(true);
    expect(resp.body.metadata).toEqual(expect.objectContaining({
      query_source: 'canonical_chain_catalog_direct',
      canonical_path_executed: true,
      canonical_raw_count: 10,
      canonical_returned_count: 10,
      canonical_category_path_prefix: 'electronics/audio/',
    }));
    expect(resp.body.metadata?.search_decision).toEqual(expect.objectContaining({
      final_decision: 'products_returned',
      decision_authority: 'canonical_chain_catalog_direct',
    }));
    expect(resp.body.metadata?.route_health).toEqual(expect.objectContaining({
      canonical_path_executed: true,
      canonical_raw_count: 10,
      canonical_returned_count: 10,
      fallback_triggered: false,
    }));
    expect(upstreamSearch.isDone()).toBe(false);
    expect(observedSql.some((sql) => sql.includes('FROM catalog_products'))).toBe(true);
  });

  // SEARCH_ONLY_REQUESTED_PRODUCT=strict: these rows come by category and skip the policy, which judges all others.
  test.each([['', 7], ['1', 7], ['strict', 5]])('rows found by category for "bluetooth earbuds", setting "%s": %i stay', async (mode, count) => {
    const names = ['Wireless Earbuds', 'Bluetooth Earbuds with Case', 'Sport Earbuds', 'Mini Earbuds', 'Earbuds for Running', 'Vanity Mirror with Bluetooth Speaker', 'Earbuds Cleaning Brush'];
    const rows = canonicalElectronicsRows(names.length).map((row, index) => ({ ...row, brand: 'Quillora', merchant_name: 'Quillora',
      product_title: names[index], product_description: '', product_type: '', category_path: 'electronics/audio/', merchant_effective_price: '20.00', currency: 'USD' }));
    jest.doMock('../../src/db', () => ({
      query: async (sql) => ({ rows: String(sql || '').includes('FROM catalog_products') ? rows : [] }),
    }));
    nock('http://pivota.test').post('/agent/v2/products/search').query(true).reply(200, { status: 'success', success: true, products: [], total: 0 });
    process.env.SEARCH_ONLY_REQUESTED_PRODUCT = mode;
    const resp = await request(require('../../src/server'))
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: { search: { query: 'bluetooth earbuds', page: 1, limit: 20, market: 'US' } },
        metadata: { source: 'shopping_agent', market: 'US' },
      });
    expect(resp.status).toBe(200);
    expect(resp.body.products.map((item) => item.title)).toEqual(names.slice(0, count));
  });

  // SEARCH_ONLY_REQUESTED_PRODUCT=strict: a beauty word that means something else here does not take the search down the beauty path,
  // and the catalog is not asked which kind of beauty product it names.
  test.each(['', '1', 'strict'])('"primer for dark walls" and the beauty path, setting "%s"', async (mode) => {
    const asked = [];
    jest.doMock('../../src/db', () => ({ query: async (sql) => { asked.push(String(sql || '')); return { rows: [] }; } }));
    nock('http://pivota.test').persist().post('/agent/v2/products/search').query(true).reply(200, { status: 'success', success: true, products: [], total: 0 });
    Object.assign(process.env, { SEARCH_ONLY_REQUESTED_PRODUCT: mode, SEARCH_NAMED_KIND: '1', CANONICAL_CATALOG_STORED_NAME_NORM: 'on' });
    const sourceOf = async (query) => {
      const { body } = await request(require('../../src/server'))
        .post('/agent/shop/v1/invoke')
        .send({ operation: 'find_products_multi', payload: { search: { query, page: 1, limit: 20, market: 'US' } }, metadata: { source: 'shopping_agent', market: 'US' } });
      return body.metadata.query_source;
    };
    const beautyPath = 'agent_products_beauty_external_seed_mainline';
    expect(await sourceOf('primer for dark walls')).toBe(mode === 'strict' ? 'agent_products_search' : beautyPath);
    // The first question about a kind checks the stored names.
    expect(asked.some((sql) => sql.includes('catalog_products_identity_fold'))).toBe(mode !== 'strict');
    expect(await sourceOf('primer for oily skin')).toBe(beautyPath);
  });

  test('shopping query keeps upstream result while exposing canonical telemetry', async () => {
    const observedSql = [];
    jest.doMock('../../src/db', () => ({
      query: async (sql) => {
        observedSql.push(String(sql || ''));
        return { rows: [] };
      },
    }));
    nock('http://pivota.test')
      .post('/agent/v2/products/search')
      .query(true)
      .reply(200, {
        status: 'success',
        success: true,
        products: [{
          product_id: 'prod_airpods',
          merchant_id: 'merch_audio',
          platform: 'shopify',
          title: 'Apple AirPods Pro',
          brand: 'Apple',
          product_type: 'Electronics',
          category: 'Electronics',
          image_url: 'https://cdn.example.com/airpods.jpg',
          price: 199,
          currency: 'USD',
        }],
        total: 1,
      });
    nock('http://pivota.test')
      .post('/agent/shop/v1/invoke')
      .reply(200, {
        status: 'success',
        product: {},
      });

    const app = require('../../src/server');
    const resp = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: { search: { query: 'Apple AirPods', page: 1, limit: 12, market: 'US' } },
        metadata: { source: 'shopping_agent', market: 'US' },
      });

    expect(resp.status).toBe(200);
    expect((resp.body.products || []).map((item) => item.product_id)).toContain('prod_airpods');
    expect(resp.body.metadata).toEqual(expect.objectContaining({
      canonical_path_executed: true,
      canonical_raw_count: 0,
      canonical_dedupe_count: 0,
    }));
    expect(resp.body.metadata?.route_health).toEqual(expect.objectContaining({
      canonical_path_executed: true,
      canonical_raw_count: 0,
      canonical_dedupe_count: 0,
    }));
    expect(observedSql.some((sql) => sql.includes('FROM catalog_products'))).toBe(true);
  });

  test('brand lipstick plural query selects brand/category text as its primary query and canonicalizes mirrored seed URLs to sig PDPs', async () => {
    const observed = [];
    jest.doMock('../../src/db', () => ({
      query: async (sql, params = []) => {
        const text = String(sql || '');
        observed.push({ sql: text, params });
        // NOTE: check external_product_seeds BEFORE catalog_products — the seed
        // recall SQL embeds `FROM catalog_products cp` subselects for the
        // catalog-mirror projection (src/server.js queryBeautyExternalSeedRowsFast),
        // so a catalog_products-first match would swallow the seed query.
        if (text.includes('FROM external_product_seeds') && !text.includes('FROM external_product_seeds eps')) {
          // Only the selected primary brand/category text shape has this data.
          // An exact-category or generic retry query cannot make the test pass.
          if (!params.includes('%lipstick%') || !params.some(value => Array.isArray(value) && value.includes('fentybeauty'))) return { rows: [] };
          return {
            rows: [{
              id: 'eps_fenty_lipstick',
              external_product_id: 'ext_fenty_lipstick',
              market: 'US',
              tool: 'shopping_agents',
              destination_url: 'https://fentybeauty.com/products/fenty-icon-lipstick',
              canonical_url: 'https://fentybeauty.com/products/fenty-icon-lipstick',
              domain: 'fentybeauty.com',
              title: 'Fenty Icon Velvet Liquid Lipstick',
              image_url: 'https://cdn.example.com/fenty-lipstick.jpg',
              price_amount: '29.00',
              price_currency: 'USD',
              availability: 'in stock',
              catalog_product_key: 'prod::external_seed::external_seed::ext_fenty_lipstick',
              pivota_signature_id: 'sig_0123456789abcdef0123456789abcdef',
              pivota_canonical_url: 'https://agent.pivota.cc/products/sig_0123456789abcdef0123456789abcdef',
              catalog_category_path: 'beauty/makeup/lip/lipstick',
              seed_data: {
                brand: 'Fenty Beauty',
                category: 'lipstick',
                price_amount: '29.00',
                price_currency: 'USD',
                availability: 'in stock',
                derived: {
                  recall: {
                    brand: 'Fenty Beauty',
                    category: 'lipstick',
                    retrieval_title: 'Fenty Icon Velvet Liquid Lipstick',
                    retrieval_summary: 'A soft-matte lipstick with rich color.',
                  },
                },
                snapshot: {
                  title: 'Fenty Icon Velvet Liquid Lipstick',
                  brand: 'Fenty Beauty',
                  category: 'lipstick',
                  canonical_url: 'https://fentybeauty.com/products/fenty-icon-lipstick',
                  destination_url: 'https://fentybeauty.com/products/fenty-icon-lipstick',
                  image_url: 'https://cdn.example.com/fenty-lipstick.jpg',
                },
              },
              updated_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
            }],
          };
        }
        return { rows: [] };
      },
    }));

    const app = require('../../src/server');
    const resp = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: { search: { query: 'fenty beauty lipsticks', page: 1, limit: 12, market: 'US' } },
        metadata: { source: 'shopping_agent', market: 'US' },
      });

    expect(resp.status).toBe(200);
    expect(resp.body.status).toBe('success');
    expect(resp.body.products).toHaveLength(1);
    expect(resp.body.products[0]).toEqual(expect.objectContaining({
      product_id: 'sig_0123456789abcdef0123456789abcdef',
      pivota_signature_id: 'sig_0123456789abcdef0123456789abcdef',
      external_product_id: 'ext_fenty_lipstick',
      canonical_url: 'https://agent.pivota.cc/products/sig_0123456789abcdef0123456789abcdef',
      url: 'https://agent.pivota.cc/products/sig_0123456789abcdef0123456789abcdef',
      destination_url: 'https://fentybeauty.com/products/fenty-icon-lipstick',
    }));
    expect(resp.body.products[0].title).toMatch(/Lipstick/i);
    expect(resp.body.metadata?.query_understanding).toEqual(
      expect.objectContaining({
        category_path_prefix: 'beauty/makeup/lip/',
        decision: 'apply_raw',
      }),
    );
    const seedCalls = observed.filter(({ sql }) => sql.includes('FROM external_product_seeds') && !sql.includes('FROM external_product_seeds eps'));
    expect(seedCalls).toHaveLength(3);
    expect(seedCalls.every(({ params }) => params.includes('%lipstick%') && params.some(value => Array.isArray(value) && value.includes('fentybeauty')))).toBe(true);
    expect(seedCalls.some(({ params }) => params.includes('lipstick'))).toBe(false);
    expect(resp.body.metadata?.retrieval_query_debug.every(entry => entry.primary_text_query === true)).toBe(true);
  });

  test('strict lipstick query does not keep lip oil or balm rows from broad lip category paths', async () => {
    jest.doMock('../../src/db', () => ({
      query: async (sql) => {
        const text = String(sql || '');
        if (text.includes('FROM catalog_products')) {
          return {
            rows: [
              {
                ...canonicalLipstickRows(1)[0],
                product_key: 'prod::external_seed::external_seed::ext_fenty_true_lipstick',
                source_product_id: 'ext_fenty_true_lipstick',
                pivota_signature_id: 'sig_fenty_true_lipstick',
                pivota_canonical_url: 'https://agent.pivota.cc/products/sig_fenty_true_lipstick',
                product_title: 'Fenty Icon Velvet Liquid Lipstick — The MVP',
                brand: 'Fenty Beauty',
              },
              {
                ...canonicalLipstickRows(1)[0],
                product_key: 'prod::external_seed::external_seed::ext_fenty_lip_oil',
                source_product_id: 'ext_fenty_lip_oil',
                pivota_signature_id: 'sig_fenty_lip_oil',
                pivota_canonical_url: 'https://agent.pivota.cc/products/sig_fenty_lip_oil',
                product_title: 'Fenty Treatz Hydrating Lip Oil — Barbados Cherry',
                brand: 'Fenty Beauty',
                category_path: 'beauty/makeup/lip/lipstick',
              },
            ],
          };
        }
        if (text.includes('FROM external_product_seeds')) return { rows: [] };
        return { rows: [] };
      },
    }));

    const app = require('../../src/server');
    const resp = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: { search: { query: 'fenty beauty lipsticks', page: 1, limit: 12, market: 'US' } },
        metadata: { source: 'shopping_agent', market: 'US' },
      });

    expect(resp.status).toBe(200);
    const titles = (resp.body.products || []).map((item) => item.title);
    expect(titles).toEqual(expect.arrayContaining(['Fenty Icon Velvet Liquid Lipstick — The MVP']));
    expect(titles.some((title) => /lip oil/i.test(title))).toBe(false);
  });
});
