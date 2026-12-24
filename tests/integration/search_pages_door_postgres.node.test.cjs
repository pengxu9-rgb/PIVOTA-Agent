'use strict';

// PAGES FOLLOW ONE ANOTHER, through every door that asks for a page by its size: /mcp, the public read door under both its
// addresses, and /ucp/mcp. Page 2 of 10 began at row 21 (readSearchPage in src/server.js): rows 11 to 20 were on no page, and a
// list of 11 to 19 products had an empty page 2. The public door also fills its first page from the rows below it, so its next page
// begins after the last product shown, not at row 11. Real doors, real route, real PostgreSQL; every name is a placeholder. On
// node:test because the doors import ES modules. Dedicated disposable DB only: skipped without the explicit test URL.

const test = require('node:test');
const assert = require('node:assert/strict');

const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const FIRST = ['Amber', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fern', 'Grove', 'Heath'];
const SECOND = ['Dawn', 'Harbor', 'Meadow', 'River', 'Summit', 'Valley'];
const NAMES = SECOND.flatMap((second) => FIRST.map((first) => `${first} ${second}`));
const each = (key, kind, category, type, count) => NAMES.slice(0, count)
  .map((name, i) => ({ id: `${key}-${i}`, brand: 'Quillora', title: `${name} ${kind}`, category, type }));
const ITEMS = [
  ...each('serum', 'Serum', 'beauty/skincare/treat/serum', 'Serum', 47),
  ...each('toner', 'Toner', 'beauty/skincare/tone/toner', 'Toner', 14),
  // One brand under two names. Asked for by the longer one, whose products have no category and so come last in the list, page 1 puts those
  // among its first twenty first (enforceFindProductsMultiRequestedPageSize).
  ...each('other', 'Lip Balm', 'beauty/makeup/lip/balm', 'Lip Balm', 15).map((item) => ({ ...item, brand: 'Marlowe' })),
  ...each('asked', 'Velvet Lip Balm', 'beauty', 'Beauty', 7).map((item) => ({ ...item, brand: 'Marlowe US' })),
];

test('pages of a search follow one another at every door', { skip: !url && 'needs CANONICAL_MAINLINE_TEST_DATABASE_URL', timeout: 180000 }, async (t) => {
  const priorEnv = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: url, PIVOTA_API_BASE: 'http://upstream-disabled.test', PIVOTA_API_KEY: 'test', API_MODE: 'REAL',
    INDEX_ELIGIBLE_RECALL: 'false', PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', SEARCH_QUALITY_CONTRACT_V1_ENABLED: 'true',
    SEARCH_QUALITY_CONTRACT_V1_MODE: 'enforce', PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED: 'false',
    CANONICAL_CATALOG_RECALL_DOC_MATCH: 'off', CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION: 'off',
    AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: 'false', GATEWAY_CATALOG_BRAND_SIBLING_SPELLINGS: '1',
    GATEWAY_DYNAMIC_BRAND_DETECT: '1', GATEWAY_CATALOG_BEAUTY_BRAND_CONTRACT: '1',
    // The commerce doors are mounted behind the strict-checkout switch (test-only values).
    AGENT_CHECKOUT_STRICT: '1', AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1',
    CONFIRMATION_SECRET: 'strict-confirmation-secret-0123456789', PAYMENT_WEBHOOK_SECRET: 'strict-webhook-secret-0123456789',
    PUBLIC_READ_MCP_ENABLED: '1', PUBLIC_READ_MCP_HOSTS: 'public.example', PUBLIC_READ_MCP_RPM: '6000',
    PUBLIC_READ_CACHE_ENABLED: '0', COMMERCE_READ_CACHE_ENABLED: '0',
    SELF_INVOKE_TIMEOUT_MS: '20000', GATEWAY_RATE_LIMIT_ENABLED: 'false',
  });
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
    // Products whose own page cannot be opened. The public door leaves them out.
    const gone = new Set();
    const idOf = Object.fromEntries(ITEMS.map((item) => [fixture.sigOf(item.id), item.id]));
    const rest = fixture.fixtureDbQuery(db, { sqlCalls: [], coldDictionary: false });
    const query = async (sql, params) => {
      if (!/catalog_pdp_lifecycle_stage/.test(sql)) return rest(sql, params);
      const id = idOf[(params || []).find((value) => idOf[value])];
      return { rows: !id || gone.has(id) ? [] : [{ merchant_id: 'retailer', platform: 'shopify', source_product_id: id, product_key: id,
        source_system: 'shopify', pivota_signature_id: fixture.sigOf(id) }] };
    };
    const dbPath = require.resolve('../../src/db');
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { query } };
    process.env.RESOLVE_CATALOG_SIGNATURE_CACHE_ENABLED = 'false';
    const { fetchCanonicalChainRows } = require('../../src/services/canonicalCatalogSearch');
    const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
    schema = await fixture.createFixture(db, { fetchCanonicalChainRows, buildSearchQualityContract });
    await db.query('DELETE FROM catalog_products');
    await fixture.insertItems(db, ITEMS);

    const app = require('../../src/server');
    await require('../../src/findProductsMulti/brandDictionaryCache').refresh();
    server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    process.env.SELF_INVOKE_BASE = origin;

    const ids = (products) => (products || []).map((product) => {
      const id = idOf[product.product_id] || idOf[product.id];
      assert.ok(id, `a product this fixture does not hold: ${JSON.stringify(product).slice(0, 200)}`);
      return id;
    });
    const call = async (path, args, host) => {
      const req = supertest(origin).post(path);
      if (host) req.set('Host', host);
      const res = await req.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: args } });
      assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
      assert.notEqual(res.body.result?.isError, true, JSON.stringify(res.body.result).slice(0, 300));
      return res.body.result.structuredContent ?? JSON.parse(res.body.result.content[0].text);
    };
    const invoke = async (search) => {
      const res = await supertest(origin).post('/agent/shop/v1/invoke')
        .send({ operation: 'find_products_multi', payload: { search: { market: 'US', ...search } }, metadata: { source: 'public_api', market: 'US' } });
      assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
      return res.body;
    };
    const native = (path, host) => async (text, page, size) => {
      const body = await call(path, { query: text, market: 'US', page, page_size: size }, host);
      return { shown: ids(body.products), total: body.total };
    };
    const DOORS = {
      '/mcp': native('/mcp'),
      '/public/mcp': native('/public/mcp'),
      '/mcp under the public address': native('/mcp', 'public.example'),
    };
    const ucp = async (text, page, size) => {
      const body = await call('/ucp/mcp', { meta: { 'ucp-agent': { profile: 'https://agent.example/.well-known/ucp-agent' } },
        catalog: { query: text, context: { address_country: 'US' }, pagination: { limit: size, ...(page > 1 ? { cursor: ucp.next } : {}) } } });
      ucp.next = body.pagination.cursor;
      return { shown: ids(body.products) };
    };
    const PUBLIC = ['/public/mcp', '/mcp under the public address'];
    const upTo = async (search, text, pages, size) => {
      const out = [];
      for (let page = 1; page <= pages; page += 1) out.push((await search(text, page, size)).shown);
      return out;
    };
    const cut = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
    const whole = {};
    for (const text of ['serum', 'toner']) whole[text] = ids((await invoke({ query: text, limit: 50 })).products);

    await t.test('the lists the pages are cut from', () => {
      assert.deepEqual([whole.serum.length, whole.toner.length], [47, 14]);
      assert.equal(new Set(whole.serum).size, 47);
    });

    for (const [door, search] of Object.entries(DOORS)) {
      await t.test(`${door}: every product once, in the order of the list, and none left out`, async () => {
        assert.deepEqual(await upTo(search, 'serum', 5, 10), cut(whole.serum, 10));
        assert.deepEqual(await upTo(search, 'serum', 3, 20), cut(whole.serum, 20));
        // 14 products: the second page has four, the third none.
        assert.deepEqual(await upTo(search, 'toner', 3, 10), [...cut(whole.toner, 10), []]);
        // `total` is of the whole search, the same on every page.
        for (const page of [1, 2]) assert.equal((await search('toner', page, 10)).total, 14);
      });
    }

    for (const door of PUBLIC) {
      await t.test(`${door}: a page begins after the last product shown on the one before it`, async () => {
        gone.clear();
        for (const at of [0, 3, 4, 12, 25]) gone.add(whole.serum[at]);
        for (const at of [2, 11]) gone.add(whole.toner[at]);
        const left = { serum: whole.serum.filter((id) => !gone.has(id)), toner: whole.toner.filter((id) => !gone.has(id)) };
        assert.deepEqual(await upTo(DOORS[door], 'serum', 5, 10), cut(left.serum, 10));
        assert.deepEqual(await upTo(DOORS[door], 'toner', 2, 10), cut(left.toner, 10));
        // Past the last one it can show: empty, though the search's `total` counts the ones it leaves out.
        assert.deepEqual(await DOORS[door]('toner', 3, 10), { shown: [], total: 14 });
        gone.clear();
      });
    }

    await t.test('products of the brand asked for that page 1 puts first are on no other page, and push none out', async () => {
      const all = ids((await invoke({ query: 'Marlowe US', limit: 50 })).products);
      const [other, asked] = [all.slice(0, 15), all.slice(15)];
      assert.ok(other.every((id) => id.startsWith('other-')) && asked.every((id) => id.startsWith('asked-')) && asked.length === 7);
      // Places 16 to 20 come first on page 1. Page 2 has the rest of the first twenty, page 3 what comes after them.
      const pages = [[...asked.slice(0, 5), ...other.slice(0, 5)], other.slice(5), asked.slice(5), []];
      assert.deepEqual(await upTo(DOORS['/mcp'], 'Marlowe US', 4, 10), pages);
      assert.deepEqual(await upTo(ucp, 'Marlowe US', 3, 10), pages.slice(0, 3));
      for (const door of PUBLIC) assert.deepEqual(await upTo(DOORS[door], 'Marlowe US', 4, 10), [...cut(all, 10), []]);
      // Whatever the size, each once. 7 does not divide 20.
      for (const size of [4, 5, 7, 9, 20, 25]) {
        for (const door of ['/mcp', '/public/mcp']) {
          const shown = (await upTo(DOORS[door], 'Marlowe US', Math.ceil(22 / Math.min(size, door === '/mcp' ? 50 : 20)), size)).flat();
          assert.deepEqual([...shown].sort(), [...all].sort(), `${door}, pages of ${size}`);
        }
      }
      // A page that begins between two pages is the rows it asks for, in the order of the list.
      const from = await invoke({ query: 'Marlowe US', page_size: 10, offset: 5 });
      assert.deepEqual([...ids(from.products)].sort(), [...all.slice(5, 15)].sort());
    });

    await t.test('/public/mcp: without a size, pages of ten', async () => {
      const pages = [];
      for (const page of [undefined, 2, 3]) pages.push(ids((await call('/public/mcp', { query: 'serum', market: 'US', ...(page ? { page } : {}) })).products));
      assert.deepEqual(pages, cut(whole.serum, 10).slice(0, 3));
    });

    await t.test('/public/mcp: past the first hundred products a page is refused with what to do instead', async () => {
      const res = await supertest(origin).post('/public/mcp')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { query: 'serum', page: 11, page_size: 10 } } });
      assert.match(JSON.stringify(res.body), /first 100 products.*Narrow the search/);
      assert.deepEqual((await DOORS['/public/mcp']('serum', 10, 10)).shown, []);
    });

    await t.test('/ucp/mcp: the cursor walks the whole list and ends with it', async () => {
      for (const [text, size] of [['serum', 10], ['toner', 10], ['toner', 7]]) {
        const pages = [];
        let cursor;
        do {
          const body = await call('/ucp/mcp', { meta: { 'ucp-agent': { profile: 'https://agent.example/.well-known/ucp-agent' } },
            catalog: { query: text, context: { address_country: 'US' }, pagination: { limit: size, ...(cursor ? { cursor } : {}) } } });
          pages.push(ids(body.products));
          assert.equal(body.pagination.total_count, whole[text].length);
          assert.equal(body.pagination.has_next_page, pages.flat().length < whole[text].length, `${text}, page ${pages.length}`);
          cursor = body.pagination.cursor;
        } while (cursor && pages.length < 10);
        assert.deepEqual(pages, cut(whole[text], size));
      }
    });

    await t.test('the route: `limit`, `page_size` and `offset`', async () => {
      const shown = async (search) => ids((await invoke({ query: 'serum', ...search })).products);
      const at = (from, count) => whole.serum.slice(from, from + count);
      assert.deepEqual(await shown({ limit: 10, page: 2 }), at(10, 10));
      assert.deepEqual(await shown({ page_size: 10, page: 2 }), at(10, 10));
      assert.deepEqual(await shown({ pageSize: 10, page: 3 }), at(20, 10));
      // Both: the answer is cut to `page_size`, so the pages are of that size.
      assert.deepEqual(await shown({ limit: 20, page_size: 10, page: 2 }), at(10, 10));
      assert.deepEqual(await shown({ limit: 20, page_size: 10, page: 1 }), at(0, 10));
      assert.deepEqual(await shown({ page: 2 }), at(20, 20));
      assert.deepEqual(await shown({ page_size: 10, offset: 5 }), at(5, 10));
      assert.deepEqual(await shown({ page_size: 40 }), at(0, 40));
      // The last page inside the window of 200, and the first one past it.
      assert.deepEqual(await shown({ page_size: 10, page: 20 }), []);
      const past = await supertest(origin).post('/agent/shop/v1/invoke').send({ operation: 'find_products_multi',
        payload: { search: { query: 'serum', market: 'US', page_size: 10, page: 21 } }, metadata: { source: 'public_api', market: 'US' } });
      assert.deepEqual([past.status, past.body.error?.code], [400, 'PRIMARY_SEARCH_WINDOW_EXCEEDED']);
    });

    await t.test('the route: a page is cut to its size wherever the request says it, and no answer tells how', async () => {
      const post = (payload, metadata = { source: 'public_api', market: 'US' }) => supertest(origin).post('/agent/shop/v1/invoke')
        .send({ operation: 'find_products_multi', payload, ...(metadata ? { metadata } : {}) });
      const rest = (search) => supertest(origin).get('/agent/v1/products/search').query({ ...search, market: undefined, currency: 'USD' });
      const TENS = {
        'beside the search': (search) => post({ search, page_size: 10 }),
        'without a search member': (search) => post({ ...search, page_size: 10 }),
        'as text': (search) => post({ search: { ...search, page: String(search.page), page_size: '10' } }),
        'in both places': (search) => post({ search: { ...search, page_size: 10 }, page_size: 10 }),
        'no source': (search) => post({ search, page_size: 10 }, null),
        'shopping agent': (search) => post({ search, page_size: 10 }, { source: 'shopping_agent' }),
        'creator pages': (search) => post({ search, page_size: 10 }, { source: 'creator_agent', creator_id: 'creator-1' }),
        'said to be about beauty, answered by an earlier lane': (search) => post({ search: { ...search, domain: 'beauty', page_size: 10 } }),
        'REST, page_size': (search) => rest({ ...search, page_size: 10 }),
        'REST, limit': (search) => rest({ ...search, limit: 10 }),
      };
      const TWENTIES = {
        'no number': (search) => post({ search: { ...search, page_size: 'ten' } }),
        'below one': (search) => post({ search: { ...search, page_size: -5 } }),
        'a name that is read inside the search only': (search) => post({ search, pageSize: 10 }),
        // The earlier lane reads no size there.
        'beside a search that is said to be about beauty': (search) => post({ search: { ...search, domain: 'beauty' }, page_size: 10 }),
      };
      const pagesOf = async (ask, query, count) => {
        const pages = [];
        for (let page = 1; page <= count; page += 1) {
          const res = await ask({ query, market: 'US', page });
          assert.equal(res.status, 200, res.text.slice(0, 300));
          assert.doesNotMatch(res.text, /page_cut/i);
          pages.push(ids(res.body.products));
        }
        return pages;
      };
      for (const [shape, ask] of Object.entries(TENS)) assert.deepEqual(await pagesOf(ask, 'serum', 3), cut(whole.serum, 10).slice(0, 3), shape);
      for (const [shape, ask] of Object.entries(TWENTIES)) assert.deepEqual(await pagesOf(ask, 'serum', 3), cut(whole.serum, 20), shape);
      const marlowe = await upTo(DOORS['/mcp'], 'Marlowe US', 3, 10);
      const inOrder = ids((await invoke({ query: 'Marlowe US', limit: 50 })).products);
      for (const [shape, ask] of Object.entries(TENS)) {
        // REST hands its size on as `limit`: pages of the list as it is.
        assert.deepEqual(await pagesOf(ask, 'Marlowe US', 3), shape.startsWith('REST') ? cut(inOrder, 10) : marlowe, shape);
      }
    });

    await t.test('prices are read at the stores for a first page, and for no other', async () => {
      const asked = [];
      app._debug.useSearchOverlayFetchForTest(async (address) => { asked.push(String(address)); return { ok: false, status: 503, headers: new Map(), text: async () => '', json: async () => ({}) }; });
      process.env.SERVE_LIVE_MERCHANT_PRICE = 'true';
      try {
        for (const [door, search] of Object.entries(DOORS)) {
          for (const page of [3, 2]) assert.deepEqual((await search('serum', page, 10)).shown, cut(whole.serum, 10)[page - 1]);
          assert.deepEqual(asked, [], `${door}: a later page`);
        }
        assert.equal((await invoke({ query: 'serum', page_size: 10, offset: 5 })).products.length, 10);
        assert.deepEqual(asked, [], 'a page that begins further down');
        // The first page has as many read as before, 20: the ones it shows and the ones that may take their place.
        await DOORS['/mcp']('serum', 1, 10);
        assert.equal(new Set(asked).size, 20);
      } finally {
        delete process.env.SERVE_LIVE_MERCHANT_PRICE;
        app._debug.useSearchOverlayFetchForTest(null);
      }
    });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (schema) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
    process.env = priorEnv;
  }
});
