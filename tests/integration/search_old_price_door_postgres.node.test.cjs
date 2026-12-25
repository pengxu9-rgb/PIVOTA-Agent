'use strict';

// SEARCH_OLD_PRICE_WITHHOLD (src/services/searchOldPrice.js): a product no store answered for does not show an old stored price as
// current. Real doors (/mcp, /ucp/mcp, /public/mcp), real route, real beauty search, real catalog SQL on real PostgreSQL, real row
// builders, real live price read. Only the stores' answers and the seed table's rows are stand-ins. Every name is a placeholder. On
// node:test because the doors import ES modules. Dedicated disposable DB only: skipped without the explicit test URL.

const test = require('node:test');
const assert = require('node:assert/strict');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const FLAG = 'SEARCH_OLD_PRICE_WITHHOLD';
const daysAgo = (days) => new Date(Date.now() - days * 86400000);

// `read`: when the offer's price was last read. `copied`: the date inside the listing's copied seed, which must count for nothing.
const CATALOG = [
  { id: 'fresh', read: daysAgo(2), copied: daysAgo(90) },
  { id: 'old', read: daysAgo(30), copied: daysAgo(1) },
  { id: 'undated', read: null, copied: daysAgo(1) },
  { id: 'old-answered', read: daysAgo(30) },
  { id: 'undated-answered', read: null },
];
const SEEDS = [{ id: 'seed-fresh', read: daysAgo(2) }, { id: 'seed-old', read: daysAgo(30) }, { id: 'seed-undated', read: null }];
const LOSE = ['old', 'undated', 'seed-old', 'seed-undated'];
const KEEP = ['fresh', 'old-answered', 'undated-answered', 'seed-fresh'];
const ALL = [...KEEP, ...LOSE].sort();
const WORDS = ['Amber', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fern', 'Grove', 'Heath'];
const item = ({ id }, i) => ({ id, brand: `Quillora ${WORDS[i]}`, title: `${WORDS[i]} Serum`, category: 'beauty/skincare/treat/serum', type: 'Serum' });

test('an old stored price at every search door', { skip: !url && 'needs CANONICAL_MAINLINE_TEST_DATABASE_URL', timeout: 180000 }, async (t) => {
  const priorEnv = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: url, PIVOTA_API_BASE: 'http://127.0.0.1:9', PIVOTA_API_KEY: 'test', API_MODE: 'REAL',
    INDEX_ELIGIBLE_RECALL: 'false', PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', SEARCH_QUALITY_CONTRACT_V1_ENABLED: 'true',
    SEARCH_QUALITY_CONTRACT_V1_MODE: 'enforce', PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED: 'false',
    CANONICAL_CATALOG_RECALL_DOC_MATCH: 'off', CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION: 'off',
    AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: 'false',
    AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1',
    CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789', PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789',
    PUBLIC_READ_MCP_ENABLED: '1', PUBLIC_READ_MCP_HOSTS: 'public.example', PUBLIC_READ_MCP_RPM: '6000',
    PUBLIC_READ_CACHE_ENABLED: '0', COMMERCE_READ_CACHE_ENABLED: '0',
    SELF_INVOKE_TIMEOUT_MS: '20000', GATEWAY_RATE_LIMIT_ENABLED: 'false', SERVE_LIVE_MERCHANT_PRICE: 'on',
    RESOLVE_CATALOG_SIGNATURE_CACHE_ENABLED: 'false',
  });
  for (const name of [FLAG, 'CANONICAL_CATALOG_SERVED_PRICE_AS_OF', 'LIST_ROW_PRICE_AS_OF', 'PRICE_STALENESS_DEMOTE', 'PIVOTA_ENV']) delete process.env[name];
  for (const prefix of ['COMMERCE_MCP', 'PUBLIC_READ_MCP']) {
    for (const suffix of ['ENABLED', 'DELAY_MS', 'INTERVAL_MS']) delete process.env[`${prefix}_HEARTBEAT_${suffix}`];
  }

  const { Client } = require('pg');
  const supertest = require('supertest');
  const fixture = require('../_support/brandSiblingSpellingsFixture.cjs');
  const db = new Client({ connectionString: url });
  await db.connect();
  let schema = null;
  let server = null;
  try {
    const items = [...CATALOG, ...SEEDS].map(item);
    const idOf = Object.fromEntries(items.map(({ id }) => [fixture.sigOf(id), id]));
    const seedRows = SEEDS.map(({ id, read }) => {
      const { title, brand } = items.find((one) => one.id === id);
      const page = `https://seller.example/products/${id}`;
      return {
        id: `eps_${id}`, external_product_id: `ext_${id}`, market: 'US', tool: '*', destination_url: page, canonical_url: page, domain: 'seller.example',
        title, image_url: `https://cdn.example/${id}.jpg`, price_amount: 20, price_currency: 'USD', availability: 'in_stock',
        seed_data: { title, brand, category: 'Serum', price_amount: 20, price_currency: 'USD', availability: 'in_stock',
          snapshot: { title, brand, category: 'Serum', price_amount: 20, price_currency: 'USD', availability: 'in_stock', canonical_url: page,
            ...(read ? { extracted_at: read.toISOString() } : {}),
            variants: [{ variant_id: `v-${id}`, title: '30 ml', price: 20, currency: 'USD', availability: 'in_stock' }] } },
        updated_at: new Date(), created_at: new Date(), catalog_product_key: id, pivota_signature_id: fixture.sigOf(id),
        pivota_canonical_url: `https://agent.pivota.cc/products/${fixture.sigOf(id)}`, catalog_category_path: 'beauty/skincare/treat/serum',
        catalog_merchant_id: 'retailer', catalog_source_system: 'external_seed',
      };
    });
    const state = { sqlCalls: [], coldDictionary: true };
    const rest = fixture.fixtureDbQuery(db, state);
    const query = async (sql, params) => {
      if (/catalog_pdp_lifecycle_stage/.test(sql)) {
        const id = idOf[(params || []).find((value) => idOf[value])];
        return { rows: id ? [{ merchant_id: 'retailer', platform: 'shopify', source_product_id: id, product_key: id, source_system: 'shopify', pivota_signature_id: fixture.sigOf(id) }] : [] };
      }
      if (/FROM external_product_seeds/.test(sql) && /catalog_source_system/.test(sql)) return { rows: (params || []).includes('*') ? seedRows : [] };
      return rest(sql, params);
    };
    const dbPath = require.resolve('../../src/db');
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { query } };
    const { fetchCanonicalChainRows, __internal } = require('../../src/services/canonicalCatalogSearch');
    const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
    schema = await fixture.createFixture(db, { fetchCanonicalChainRows, buildSearchQualityContract });
    await db.query('DELETE FROM catalog_products');
    await fixture.insertItems(db, items.slice(0, CATALOG.length));
    const addDates = async () => {
      await db.query('ALTER TABLE catalog_offers ADD COLUMN price_checked_at timestamptz');
      for (const { id, read } of CATALOG) await db.query('UPDATE catalog_offers SET price_checked_at = $2 WHERE offer_id = $1', [id, read]);
    };
    await addDates();
    for (const { id, copied } of CATALOG.filter((one) => one.copied)) {
      await db.query('UPDATE catalog_products SET product_payload = $2 WHERE product_key = $1',
        [id, { seed_data: { price_amount: 20, price_currency: 'USD', snapshot: { price_amount: 20, price_currency: 'USD', extracted_at: copied.toISOString() } } }]);
    }

    const app = require('../../src/server');
    const logger = require('../../src/logger');
    const lines = [];
    const info = logger.info;
    logger.info = function record(fields, ...more) {
      if (fields?.event === 'search_old_price') lines.push(fields);
      return info.call(this, fields, ...more);
    };
    server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    process.env.SELF_INVOKE_BASE = origin;
    // The stores: they answer for two products, with a price that is not the stored one, and refuse the rest.
    app._debug.useSearchOverlayFetchForTest(async (address) => {
      const id = String(address).match(/products\/(.+)\.json$/)?.[1];
      if (!/answered$/.test(id)) return { ok: false, status: 503, headers: new Map(), json: async () => ({}), text: async () => '' };
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ product: { handle: id, variants: [{ id: `variant_${id}`, price: '23.00', price_currency: 'USD' }] } }) };
    });

    const call = async (path, args) => {
      const res = await supertest(origin).post(path).send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: args } });
      assert.equal(res.status, 200, res.text.slice(0, 300));
      assert.notEqual(res.body.result?.isError, true, res.text.slice(0, 300));
      return res.body.result.structuredContent ?? JSON.parse(res.body.result.content[0].text);
    };
    const invoke = async (search, source = 'public_api') => {
      const res = await supertest(origin).post('/agent/shop/v1/invoke')
        .send({ operation: 'find_products_multi', payload: { search: { market: 'US', query: 'serum', ...search } }, metadata: { source, market: 'US' } });
      assert.equal(res.status, 200, res.text.slice(0, 300));
      return res.body;
    };
    const DOORS = {
      '/mcp': (search = {}) => call('/mcp', { query: 'serum', market: 'US', page: 1, page_size: 20, ...search }),
      '/public/mcp': (search = {}) => call('/public/mcp', { query: 'serum', market: 'US', page: 1, page_size: 20, ...search }),
      '/ucp/mcp': () => call('/ucp/mcp', { meta: { 'ucp-agent': { profile: 'https://agent.example/.well-known/ucp-agent' } },
        catalog: { query: 'serum', context: { address_country: 'US' }, pagination: { limit: 20 } } }),
      'the route': invoke,
    };
    const rowsOf = (body) => Object.fromEntries(body.products.map((product) => {
      const id = idOf[product.product_id] || idOf[product.id];
      assert.ok(id, `a product this fixture does not hold: ${JSON.stringify(product).slice(0, 200)}`);
      return [id, product];
    }));
    const inMode = async (mode, work) => {
      if (mode === undefined) delete process.env[FLAG]; else process.env[FLAG] = mode;
      lines.length = 0;
      try { return await work(); } finally { delete process.env[FLAG]; }
    };
    const COUNTS = { rows: 8, answered: 2, fresh: 2, old: 2, undated: 2, unasked: 0, unpriced: 0 };
    const line = (more) => ({ event: 'search_old_price', lane: 'agent_products_beauty_external_seed_mainline', skipped: null, ...COUNTS, ...more });
    // A read time is the moment of the read: it may differ between two calls once the store's answer is no longer kept.
    const productsOf = (body) => JSON.stringify(body.products);
    const today = {};

    await t.test('off, and any other word: every product with its price, no line, and the catalog is not asked for a date', async () => {
      for (const [door, search] of Object.entries(DOORS)) {
        today[door] = await search();
        const rows = rowsOf(today[door]);
        assert.deepEqual(Object.keys(rows).sort(), ALL, door);
        if (door !== '/ucp/mcp') {
          for (const id of ALL) assert.equal(Number(rows[id].price?.amount ?? rows[id].price), id.endsWith('answered') ? 23 : 20, `${door} ${id}`);
        }
        for (const word of ['true', 'all', 'off']) assert.equal(productsOf(await inMode(word, search)), productsOf(today[door]), `${door} ${word}`);
      }
      assert.deepEqual(lines, []);
      assert.ok(state.sqlCalls.length > 0 && state.sqlCalls.every(({ sql }) => !/price_checked_at/.test(sql)));
    });

    await t.test('shadow: the same answers, and one line of counts per search', async () => {
      for (const [door, search] of Object.entries(DOORS)) {
        await inMode('shadow', async () => {
          assert.equal(productsOf(await search()), productsOf(today[door]), door);
          assert.deepEqual(lines, [line({ mode: 'shadow', lose_price: 4 })], door);
        });
      }
    });

    await t.test('on, /mcp and the route: the four stay, without price or stock, and say that the store must be asked', async () => {
      for (const door of ['/mcp', 'the route']) {
        await inMode('on', async () => {
          const body = await DOORS[door]();
          const rows = rowsOf(body);
          assert.deepEqual(Object.keys(rows), Object.keys(rowsOf(today[door])), `${door}: the same products in the same order`);
          assert.equal(body.total, today[door].total);
          for (const id of KEEP) assert.deepEqual(rows[id], rowsOf(today[door])[id], `${door} ${id}`);
          for (const id of LOSE) {
            assert.deepEqual(rows[id].commerce_verification,
              { required: true, status: 'live_quote_required', reasons: ['stale_snapshot'], price_trusted: false, availability_trusted: false }, `${door} ${id}`);
            // The stored price is 20 and the stock "in_stock", wherever a card may carry them.
            const { product_id: _id, id: _own, ...said } = rows[id];
            for (const field of ['price', 'currency', 'in_stock', 'availability']) assert.equal(said[field], undefined, `${door} ${id} ${field}`);
            assert.doesNotMatch(JSON.stringify(said), /:\s*(20(\.0+)?|"20(\.0+)?"|"USD"|"in_stock")\s*[,}\]]/, `${door} ${id}`);
            assert.equal(said.title, items.find((one) => one.id === id).title);
          }
          assert.deepEqual(lines, [line({ mode: 'on', lose_price: 4 })], door);
        });
      }
    });

    await t.test('on, /public/mcp: the four stay, without a price and with stock unknown', async () => {
      await inMode('on', async () => {
        const rows = rowsOf(await DOORS['/public/mcp']());
        assert.deepEqual(Object.keys(rows).sort(), ALL);
        for (const id of KEEP) assert.deepEqual(rows[id], rowsOf(today['/public/mcp'])[id], id);
        for (const id of LOSE) assert.deepEqual([rows[id].price ?? null, rows[id].availability], [null, 'unknown'], id);
      });
    });

    await t.test('on, /ucp/mcp: the four are left out, and the answer says why', async () => {
      await inMode('on', async () => {
        const body = await DOORS['/ucp/mcp']();
        assert.deepEqual(Object.keys(rowsOf(body)).sort(), [...KEEP].sort());
        assert.match(JSON.stringify(body.messages.find((message) => message.code === 'products.deferred_live_quote_required')), /^\{.*"4 matching products deferred/);
      });
    });

    await t.test('on, a caller that takes priced products only (shopping agent): none of the four comes back with its old price', async () => {
      await inMode('on', async () => {
        const rows = rowsOf(await invoke({}, 'shopping_agent'));
        for (const id of KEEP) assert.ok(rows[id].price > 0, id);
        // Its rule keeps an unpriced product of the seed lane that says the store must be asked, and drops any other.
        assert.deepEqual(Object.keys(rows).sort(), [...KEEP, 'seed-old', 'seed-undated'].sort());
        for (const id of ['seed-old', 'seed-undated']) assert.equal(rows[id].price, undefined, id);
      });
    });

    await t.test('on, a price limit: the products keep the stored price the limit was judged on; counted, not withheld', async () => {
      const limited = { price_max: 40, currency: 'USD' };
      const before = await invoke(limited);
      assert.equal(before.products.length, 8);
      await inMode('on', async () => {
        assert.equal(productsOf(await invoke(limited)), productsOf(before));
        assert.deepEqual(lines, [line({ mode: 'on', skipped: 'budget_constraint', answered: 0, fresh: 2, old: 3, undated: 3, lose_price: 0 })]);
      });
    });

    await t.test('on, where no store is asked: a later page is counted only, and without the live read nothing runs', async () => {
      const second = { page: 2, page_size: 4 };
      const before = await invoke(second);
      assert.equal(before.products.length, 4);
      await inMode('on', async () => {
        assert.equal(productsOf(await invoke(second)), productsOf(before));
        assert.deepEqual(lines.map(({ rows, skipped, lose_price }) => [rows, skipped, lose_price]), [[4, 'page_gt_1', 0]]);
        lines.length = 0;
        process.env.SERVE_LIVE_MERCHANT_PRICE = 'off';
        try {
          assert.ok((await invoke({})).products.every((product) => product.price === 20));
          assert.deepEqual(lines, []);
        } finally {
          process.env.SERVE_LIVE_MERCHANT_PRICE = 'on';
        }
      });
    });

    await t.test('on, a page cut from more rows than it shows: the line counts the page', async () => {
      await inMode('on', async () => {
        const body = await invoke({ page: 1, page_size: 4 });
        const lost = body.products.filter((product) => product.commerce_verification?.required).length;
        assert.equal(body.products.length, 4);
        assert.deepEqual(lines.map(({ rows, lose_price }) => [rows, lose_price]), [[4, lost]]);
      });
    });

    await t.test('on, a database without the date: catalog products keep their price and are counted apart', async () => {
      await db.query('ALTER TABLE catalog_offers DROP COLUMN price_checked_at');
      try {
        await inMode('on', async () => {
          state.sqlCalls.length = 0;
          for (let search = 0; search < 2; search += 1) {
            lines.length = 0;
            const rows = rowsOf(await invoke({}));
            for (const { id } of CATALOG) assert.ok(rows[id].price > 0, id);
            assert.equal(rows['seed-old'].price, undefined);
            assert.deepEqual(lines, [line({ mode: 'on', fresh: 1, old: 1, undated: 1, unasked: 3, lose_price: 2 })]);
          }
          assert.deepEqual(state.sqlCalls.map(({ sql }) => /price_checked_at/.test(sql)), [true, false, false], 'asked once, then not again for a while');
        });
      } finally {
        __internal.servedPriceAsOfState.unavailableUntil = 0;
        await addDates();
      }
    });
    logger.info = info;
    app._debug.useSearchOverlayFetchForTest(null);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (schema) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
    process.env = priorEnv;
  }
});
