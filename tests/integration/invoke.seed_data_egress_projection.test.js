// The stored external-seed `seed_data` blob rides on every product buildExternalSeedProduct builds
// (`seed_data: runtimeSeedData`), and three /invoke exits serialize the product whole:
//   - get_discovery_feed, default response_detail 'full' (formatDiscoveryResponseProduct spreads raw);
//   - find_products_multi's public beauty discovery bridge (calls getDiscoveryFeed without a detail, so
//     it gets the 'full' shape, and returns before projectFindProductsMultiTransportResponse);
//   - find_products_multi's creator human-apparel direct lane (res.json before the transport projection).
// Each test drives the REAL route with products built by the REAL producer, and asserts that only the
// allowlisted seed_data fields reach the response.
const nock = require('nock');
const request = require('supertest');

const path = require('path');
const { spawn } = require('child_process');

// The backend's own list of internal working state it keeps in seed_data (pivota-backend
// services/seed_data_egress_projection.py INTERNAL_STATE_KEYS), plus state the gateway itself writes there.
// Every one of them reached get_discovery_feed's output before this change.
const BACKEND_INTERNAL_STATE_KEYS = [
  'price_read', 'price_read_source', 'price_currency_source', 'price_currency_proof', 'price_writeback',
  'variant_refresh', 'variant_refresh_status', 'variant_refresh_last_write', 'variant_census', 'canonical_reset',
  'read_provenance', 'read_source', 'refresh_status', 'refreshed_at', 'extracted_at', 'fetched_at',
  'description_source', 'description_refused_source', 'title_source', 'image_urls_source',
  'storefront_platform_source', 'review_summary', 'review_status', 'audit', 'audit_quarantine',
  'manual_overrides', 'utm_template', 'seller_ref', 'shopify_cart_proof', 'shopify_cart_variant_proofs',
  'variant_id_provenance', 'url_source', 'pdp_matcher',
];
const GATEWAY_INTERNAL_KEYS = [
  'authority_source', 'external_seed_snapshot_contract', 'pdp_field_quality_summary', 'pdp_field_capture_status',
  'provenance', 'review_required', 'identity_status', 'source_unavailable_v1', 'transaction_readiness_blocker_v1',
  'non_merch_terminal_hold_v1', 'reviewed_price_offer_patch_v1', 'commerce_facts_v1', 'locality_facts_v1',
  'seed_description_origin', 'source_page_type', 'content_quality',
];
const INTERNAL_SEED_KEYS = [...BACKEND_INTERNAL_STATE_KEYS, ...GATEWAY_INTERNAL_KEYS];
const plantInternal = (tag) =>
  Object.fromEntries(INTERNAL_SEED_KEYS.map((key) => [key, { planted: `${tag}:${key}` }]));

function seedRow(overrides = {}) {
  const now = new Date().toISOString();
  return {
    id: 'seed-row-1',
    external_product_id: 'ext_seed_egress_1',
    market: 'US',
    tool: 'creator_agents',
    destination_url: 'https://shop.example.com/products/plus-size-sleepwear-set',
    canonical_url: 'https://shop.example.com/products/plus-size-sleepwear-set',
    domain: 'shop.example.com',
    title: "Velvet Plus Size women's sleepwear set",
    image_url: 'https://cdn.example.com/sleepwear.jpg',
    price_amount: '39.90',
    price_currency: 'USD',
    availability: 'in stock',
    status: 'active',
    seed_data: {
      brand: 'Velvet',
      category: 'sleepwear',
      description: 'Plus size sleepwear lounge set with matching bottoms.',
      image_urls: ['https://cdn.example.com/sleepwear.jpg', 'https://cdn.example.com/sleepwear-2.jpg'],
      // Internal working state kept in seed_data. None of it is a partner field.
      ...plantInternal('top'),
      price_read: { source: 'refresh_job', read_at: '2026-11-01T00:00:00Z', outcome: 'stale_kept' },
      derived: {
        recall: {
          retrieval_summary: 'Plus size sleepwear set.',
          alias_tokens: 'velvet sleepwear lounge',
          quality_signals: { score: 0.71 },
        },
      },
      snapshot: {
        title: "Velvet Plus Size women's sleepwear set",
        brand: 'Velvet',
        category: 'sleepwear',
        description: 'Plus size sleepwear lounge set with matching bottoms.',
        destination_url: 'https://shop.example.com/products/plus-size-sleepwear-set',
        canonical_url: 'https://shop.example.com/products/plus-size-sleepwear-set',
        image_urls: ['https://cdn.example.com/sleepwear.jpg'],
        ...plantInternal('snapshot'),
        price_read: { source: 'crawl', read_at: '2026-10-30T00:00:00Z' },
        variants: [
          {
            variant_id: '4410001',
            option_name: 'Size',
            option_value: 'XL',
            price: '39.90',
            compare_at_price: '59.90',
            stock: 'in stock',
            cost_basis: '11.00',
          },
        ],
      },
    },
    updated_at: now,
    created_at: now,
    ...overrides,
  };
}

// The whole serialized response, not one product's seed_data: a planted value must not appear ANYWHERE,
// so an internal blob relocated to another key on the way out is caught too.
//
// ONE NAMED EXCEPTION: buildExternalSeedProduct deliberately hoists pdp_field_capture_status to a top-level
// product field (Aurora's evidence gate reads product.pdp_field_capture_status). That is a product field,
// not seed_data, so this change does not touch it; it is removed from each product's TOP LEVEL only before
// the scan, so a copy of it anywhere else still fails.
const HOISTED_TOP_LEVEL_PRODUCT_FIELDS = ['pdp_field_capture_status'];

function withoutHoistedFields(body) {
  const strip = (p) => {
    if (!p || typeof p !== 'object') return p;
    const out = { ...p };
    for (const field of HOISTED_TOP_LEVEL_PRODUCT_FIELDS) delete out[field];
    return out;
  };
  return { ...body, products: (body.products || []).map(strip) };
}

function expectNoPlantedInternalState(body) {
  const text = JSON.stringify(withoutHoistedFields(body));
  const leaked = INTERNAL_SEED_KEYS.filter((key) => text.includes(`top:${key}`) || text.includes(`snapshot:${key}`));
  expect(leaked).toEqual([]);
  expect(text).not.toContain('stale_kept');
}

function expectSeedDataProjected(product) {
  const seed = product.seed_data;
  if (seed === undefined) return;
  expect(seed && typeof seed === 'object').toBe(true);
  for (const key of INTERNAL_SEED_KEYS) {
    expect(seed).not.toHaveProperty(key);
    if (seed.snapshot) expect(seed.snapshot).not.toHaveProperty(key);
  }
  const allowedTop = ['image_url', 'imageUrl', 'image', 'images', 'image_urls', 'variants', 'snapshot', 'derived'];
  expect(Object.keys(seed).filter((key) => !allowedTop.includes(key))).toEqual([]);
  if (seed.derived) expect(Object.keys(seed.derived)).toEqual(['recall']);
  if (seed.derived?.recall) expect(Object.keys(seed.derived.recall)).toEqual(['retrieval_summary']);
  for (const variant of [...(seed.variants || []), ...(seed.snapshot?.variants || [])]) {
    for (const key of ['price', 'pricing', 'currency', 'compare_at_price', 'inventory_quantity', 'cost_basis']) {
      expect(variant).not.toHaveProperty(key);
    }
  }
}

// find_products_multi mints attributed links for external-seed cards on the way out; answer it so the
// route takes its normal path instead of logging a mint failure.
function stubAttributionMint() {
  nock('http://pivota.test')
    .post('/agent/shop/v1/attribution/external-seed-links')
    .reply(200, { links: [] })
    .persist();
}

describe('/agent/shop/v1/invoke never serializes internal seed_data fields', () => {
  let prevEnv;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../src/auroraBff/routes', () => ({
      mountAuroraBffRoutes: () => {},
      __internal: {},
    }));
    nock.cleanAll();
    nock.disableNetConnect();
    nock.enableNetConnect((host) => {
      const h = String(host || '');
      return h.includes('127.0.0.1') || h.includes('localhost') || h === '::1';
    });
    prevEnv = {
      PIVOTA_API_BASE: process.env.PIVOTA_API_BASE,
      PIVOTA_BACKEND_BASE_URL: process.env.PIVOTA_BACKEND_BASE_URL,
      PIVOTA_API_KEY: process.env.PIVOTA_API_KEY,
      API_MODE: process.env.API_MODE,
      DATABASE_URL: process.env.DATABASE_URL,
      FIND_PRODUCTS_MULTI_VECTOR_ENABLED: process.env.FIND_PRODUCTS_MULTI_VECTOR_ENABLED,
      PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: process.env.PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED,
      AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: process.env.AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED,
      DEFAULT_CREATOR_ID: process.env.DEFAULT_CREATOR_ID,
      CREATOR_CATALOG_MERCHANT_IDS: process.env.CREATOR_CATALOG_MERCHANT_IDS,
    };
    process.env.PIVOTA_API_BASE = 'http://pivota.test';
    process.env.PIVOTA_BACKEND_BASE_URL = 'http://pivota.test';
    process.env.PIVOTA_API_KEY = 'test_key';
    process.env.API_MODE = 'REAL';
    process.env.FIND_PRODUCTS_MULTI_VECTOR_ENABLED = 'false';
    process.env.PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED = 'false';
    process.env.AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED = 'false';
    delete process.env.DATABASE_URL;
    delete process.env.DEFAULT_CREATOR_ID;
    delete process.env.CREATOR_CATALOG_MERCHANT_IDS;
  });

  afterEach(() => {
    jest.dontMock('../../src/db');
    jest.dontMock('../../src/services/discoveryFeed');
    jest.dontMock('../../src/auroraBff/routes');
    jest.resetModules();
    nock.cleanAll();
    nock.enableNetConnect();
    for (const [key, value] of Object.entries(prevEnv || {})) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('the producer really does attach the internal keys (so the assertions below can fail)', () => {
    const { buildExternalSeedProduct } = require('../../src/services/externalSeedProducts');
    const product = buildExternalSeedProduct(seedRow());
    expect(product.seed_data).toEqual(expect.objectContaining({ price_read: expect.any(Object) }));
    expect(product.seed_data.snapshot).toEqual(expect.objectContaining({ price_read: expect.any(Object) }));
    // Every planted key survives the builder: the leak is the builder's denylist plus a whole-product exit.
    const survived = (o) => INTERNAL_SEED_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(o || {}, key));
    expect(survived(product.seed_data)).toEqual(INTERNAL_SEED_KEYS);
    expect(survived(product.seed_data.snapshot)).toEqual(INTERNAL_SEED_KEYS);
  });

  test('get_discovery_feed (default full detail) projects seed_data', async () => {
    const { buildExternalSeedProduct } = require('../../src/services/externalSeedProducts');
    const upstreamProduct = {
      ...buildExternalSeedProduct(seedRow()),
      merchant_id: 'm_seed_egress',
      inventory_quantity: 5,
      status: 'active',
    };
    nock('http://pivota.test')
      .get('/agent/v1/products/search')
      .query(true)
      .times(4)
      .reply(200, { products: [upstreamProduct] });

    const app = require('../../src/server');
    const res = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'get_discovery_feed',
        payload: {
          surface: 'browse_products',
          page: 1,
          limit: 4,
          query: { text: 'sleepwear' },
          context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
        },
      })
      .expect(200);

    const hit = (res.body.products || []).find((p) => p.product_id === 'ext_seed_egress_1');
    expect(hit).toBeDefined();
    expect(hit.seed_data).toBeDefined();
    expectSeedDataProjected(hit);
    expectNoPlantedInternalState(res.body);
    // Fields agent-ui still reads off seed_data survive.
    expect(hit.seed_data.image_urls).toEqual([
      'https://cdn.example.com/sleepwear.jpg',
      'https://cdn.example.com/sleepwear-2.jpg',
    ]);
    expect(hit.seed_data.derived.recall.retrieval_summary).toBe('Plus size sleepwear set.');
    // Variant ids, option name and stock wording survive (agent-ui's variant badge; the warm-handoff
    // lane's variant-id fallback); price, pricing, currency and inventory do not.
    const variant0 = hit.seed_data.snapshot.variants[0];
    expect(variant0).toEqual(expect.objectContaining({ variant_id: '4410001', option_name: 'Size' }));
    const { SEED_VARIANT_FIELDS } = require('../../src/services/seedDataEgressProjection');
    expect(Object.keys(variant0).filter((key) => !SEED_VARIANT_FIELDS.includes(key))).toEqual([]);
  });

  test('find_products_multi public beauty discovery bridge projects seed_data', async () => {
    const { buildExternalSeedProduct } = require('../../src/services/externalSeedProducts');
    const bridged = buildExternalSeedProduct(
      seedRow({
        external_product_id: 'ext_lip_balm_1',
        title: 'Barrier Repair Lip Balm',
        destination_url: 'https://shop.example.com/products/lip-balm',
        canonical_url: 'https://shop.example.com/products/lip-balm',
      }),
    );
    jest.doMock('../../src/services/discoveryFeed', () => {
      const actual = jest.requireActual('../../src/services/discoveryFeed');
      return {
        ...actual,
        getDiscoveryFeed: jest.fn(async () => ({
          products: [bridged],
          total: 1,
          metadata: { route_health: { primary_quality_gate_passed: true } },
        })),
      };
    });

    stubAttributionMint();
    const app = require('../../src/server');
    const resp = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: { search: { query: 'lip balm', limit: 1, in_stock_only: true } },
        metadata: { source: 'search' },
      });

    expect(resp.status).toBe(200);
    expect(resp.body.metadata?.public_search_discovery_bridge).toBe(true);
    expect(resp.body.products).toHaveLength(1);
    expect(resp.body.products[0].seed_data).toBeDefined();
    expectSeedDataProjected(resp.body.products[0]);
    expectNoPlantedInternalState(resp.body);
  });

  test('find_products_multi creator human-apparel direct lane projects seed_data', async () => {
    process.env.DATABASE_URL = 'postgres://test';
    jest.doMock('../../src/db', () => ({
      query: async (sql) => {
        const text = String(sql || '');
        if (text.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
        if (text.includes('FROM products_cache pc') && text.includes('JOIN merchant_onboarding mo')) {
          return { rows: [] };
        }
        if (text.includes('FROM external_product_seeds')) return { rows: [seedRow()] };
        return { rows: [] };
      },
    }));
    nock('http://pivota.test')
      .get('/agent/v1/products/search')
      .query(true)
      .reply(200, { status: 'success', success: true, products: [], total: 0 });

    stubAttributionMint();
    const app = require('../../src/server');
    const resp = await request(app)
      .post('/agent/shop/v1/invoke')
      .send({
        operation: 'find_products_multi',
        payload: {
          search: {
            query: 'plus size sleepwear',
            page: 1,
            limit: 10,
            in_stock_only: true,
            allow_external_seed: true,
            external_seed_strategy: 'unified_relevance',
            search_all_merchants: true,
          },
        },
        metadata: { source: 'creator-agent-ui' },
      });

    expect(resp.status).toBe(200);
    expect(resp.body.metadata?.query_source).toBe('agent_products_creator_external_seed_direct');
    const hit = resp.body.products.find((p) => p.product_id === 'ext_seed_egress_1');
    expect(hit).toBeDefined();
    expect(hit.seed_data).toBeDefined();
    expectSeedDataProjected(hit);
    expectNoPlantedInternalState(resp.body);
  });

  test('legacy MCP pivota_search (get_discovery_feed) carries no internal seed_data: the adapter over the real route', async () => {
    // The join, not the halves: the REAL legacy adapter (mcp-server secureInvoke -> invokeClient, ESM, run in a
    // child process) calls the REAL gateway app over loopback HTTP. The adapter relays the invoke body verbatim
    // (its tool result is JSON.stringify of it), so this is what an MCP client of pivota_search receives.
    const { buildExternalSeedProduct } = require('../../src/services/externalSeedProducts');
    const upstreamProduct = {
      ...buildExternalSeedProduct(seedRow()),
      merchant_id: 'm_seed_egress',
      inventory_quantity: 5,
      status: 'active',
    };
    nock('http://pivota.test')
      .get('/agent/v1/products/search')
      .query(true)
      .times(4)
      .reply(200, { products: [upstreamProduct] });

    const app = require('../../src/server');
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const gatewayUrl = `http://127.0.0.1:${server.address().port}`;
      const secureInvokeUrl = require('url').pathToFileURL(
        path.resolve(__dirname, '../../mcp-server/src/secureInvoke.js'),
      ).href;
      const script = `
        const { secureInvoke } = await import(${JSON.stringify(secureInvokeUrl)});
        const out = await secureInvoke('pivota_search', JSON.parse(process.env.TOOL_ARGS), {}, {
          gatewayUrl: process.env.GW_URL,
          agentKey: 'test_key',
        });
        process.stdout.write(JSON.stringify(out, null, 2));
      `;
      const toolArgs = {
        operation: 'get_discovery_feed',
        payload: {
          surface: 'browse_products',
          page: 1,
          limit: 4,
          query: { text: 'sleepwear' },
          context: { auth_state: 'anonymous', locale: 'en-US', recent_views: [], recent_queries: [] },
        },
      };
      const { code, stdout, stderr } = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          env: { ...process.env, GW_URL: gatewayUrl, TOOL_ARGS: JSON.stringify(toolArgs) },
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', (c) => resolve({ code: c, stdout: out, stderr: err }));
      });
      expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });

      const body = JSON.parse(stdout);
      const hit = (body.products || []).find((p) => p.product_id === 'ext_seed_egress_1');
      expect(hit).toBeDefined();
      expect(hit.seed_data).toBeDefined();
      expectSeedDataProjected(hit);
      expectNoPlantedInternalState(body);
      expect(hit.seed_data.image_urls).toEqual([
        'https://cdn.example.com/sleepwear.jpg',
        'https://cdn.example.com/sleepwear-2.jpg',
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 30000);
});
