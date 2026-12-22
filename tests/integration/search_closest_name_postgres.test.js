const { Client } = require('pg');
const request = require('supertest');
const nock = require('nock');
const { fetchCanonicalChainRows } = require('../../src/services/canonicalCatalogSearch');
const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
const { insertItems, removeItems, createFixture, fixtureDbQuery } = require('../_support/brandSiblingSpellingsFixture.cjs');

// CLOSEST NAME (src/services/searchClosestName.js, SEARCH_CLOSEST_NAME, default off). A brand plus four or more other
// words is read as an exact product name, and every word had to be in the item's name: "<brand> stretch concealer for
// dry skin" was an empty page with the concealer in the catalog. Real route, real statement, real PostgreSQL. Every
// brand and product name is a placeholder.

// Dedicated disposable DB only. CI/operators opt in with this explicit test URL.
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
jest.setTimeout(50000);

const FACE = 'beauty/makeup/face';
const ITEMS = [
  { id: 'q_concealer', brand: 'Quillora', title: 'Stretch Feather Concealer', category: `${FACE}/concealer`, type: 'Concealer' },
  { id: 'q_concealer_2', brand: 'Quillora', title: 'Porcelain Concealer', category: `${FACE}/concealer`, type: 'Concealer' },
  { id: 'q_blush', brand: 'Quillora', title: 'Meadow Cloud Blush', category: `${FACE}/blush`, type: 'Blush' },
  { id: 'q_set', brand: 'Quillora', title: 'Meadow Cloud Blush and Puff Gift Set', category: 'beauty/sets', type: 'Blush Set' },
  { id: 'q_balm', brand: 'Quillora', title: 'Pebble Dotty', category: 'beauty/skincare/lip-care', type: 'Lip Balm' },
  { id: 'q_no3', brand: 'Quillora', title: 'No. 3 Bond Mender', category: 'beauty/haircare/treatment', type: 'Hair Care' },
  { id: 'q_no4', brand: 'Quillora', title: 'No. 4 Bond Mender', category: 'beauty/haircare/treatment', type: 'Hair Care' },
  { id: 'q_booster', brand: 'Quillora', title: 'Morning Concentrate', category: 'beauty/skincare/treat/serum', type: 'Booster' },
  { id: 'o_concealer', brand: 'Ravenna Dew', title: 'Stretch Feather Skin Concealer', category: `${FACE}/concealer`, type: 'Concealer' },
  { id: 'o_blush', brand: 'Ravenna Dew', title: 'Silky Blush', category: `${FACE}/blush`, type: 'Blush' },
  { id: 'o_serum', brand: 'Ravenna Dew', title: 'Tidal Serum', category: 'beauty/skincare/treat/serum', type: 'Serum' },
];

suite('closest name: a brand search with extra words, on real PostgreSQL', () => {
  let db, schema, priorEnv, origin, server, sqlCalls;
  beforeAll(async () => {
    db = new Client({ connectionString: url }); await db.connect();
    schema = await createFixture(db, { fetchCanonicalChainRows, buildSearchQualityContract });
    // Read by the token arm that production runs with; the shared fixture's own tests leave that arm off.
    await db.query('ALTER TABLE catalog_products ADD COLUMN IF NOT EXISTS recall_doc text, ADD COLUMN IF NOT EXISTS recall_market text');
    await insertItems(db, ITEMS);
  });
  afterAll(async () => { if (db) { await db.query(`DROP SCHEMA ${schema} CASCADE`); await db.end(); } });

  const stopServer = async () => { if (server) await new Promise((resolve) => server.close(resolve)); server = null; };
  async function boot(flag, extra = {}) {
    await stopServer(); jest.resetModules();
    Object.assign(process.env, { DATABASE_URL: url, PIVOTA_API_BASE: 'http://upstream-disabled.test', PIVOTA_API_KEY: 'test', API_MODE: 'REAL',
      INDEX_ELIGIBLE_RECALL: 'false', PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', SEARCH_QUALITY_CONTRACT_V1_ENABLED: 'true',
      SEARCH_QUALITY_CONTRACT_V1_MODE: 'enforce', PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED: 'true', SEARCH_BUDGET_REQUIRE_MARKER: '1',
      CANONICAL_CATALOG_RECALL_DOC_MATCH: 'off', CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION: 'off',
      AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: 'false', SEARCH_NAME_EVIDENCE_ADMISSION: 'on',
      CANONICAL_CATALOG_RANK_V2: 'enabled', CANONICAL_CATALOG_SET_DIVERSITY: 'enabled', CANONICAL_CATALOG_DETERMINISTIC_TIEBREAK: 'enabled',
      GATEWAY_DYNAMIC_BRAND_DETECT: '1', GATEWAY_CATALOG_BEAUTY_BRAND_CONTRACT: '1', ...extra });
    if (flag) process.env.SEARCH_CLOSEST_NAME = flag; else delete process.env.SEARCH_CLOSEST_NAME;
    const state = { get sqlCalls() { return sqlCalls; }, coldDictionary: false };
    jest.doMock('../../src/db', () => ({ query: fixtureDbQuery(db, state) }));
    const app = require('../../src/server');
    server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    origin = `http://127.0.0.1:${server.address().port}`;
    await require('../../src/findProductsMulti/brandDictionaryCache').refresh();
  }
  beforeEach(() => {
    priorEnv = { ...process.env }; sqlCalls = [];
    nock.disableNetConnect(); nock.enableNetConnect((host) => host.includes('127.0.0.1'));
  });
  afterEach(async () => {
    await stopServer();
    process.env = priorEnv; jest.dontMock('../../src/db'); jest.resetModules(); nock.cleanAll(); nock.enableNetConnect();
  });

  const search = async (query, limit = 50) => {
    const res = await request(origin).post('/agent/shop/v1/invoke').send({ operation: 'find_products_multi',
      payload: { search: { query, domain: 'beauty', market: 'US', page: 1, limit } }, metadata: { source: 'public_api', market: 'US' } });
    expect(res.status).toBe(200);
    return { ids: (res.body.products || []).map((p) => p.product_key || p.product_ref?.product_id || p.id), body: res.body };
  };
  const EXTRA = [
    'Quillora stretch feather concealer for dry skin',
    'where can I buy the Quillora Stretch Feather Concealer, and do you have it available?',
    'is Quillora Stretch Feather Concealer worth it',
    'dewy medium coverage Quillora stretch concealer, crease proof',
    'my under eyes get cakey by noon, thinking of the stretch feather concealer from Quillora',
  ];

  test('off: the symptom, and the statement carries nothing of this', async () => {
    await boot(null);
    for (const query of EXTRA) expect([query, (await search(query)).ids]).toEqual([query, []]);
    expect(sqlCalls.length).toBeGreaterThan(0);
    expect(sqlCalls.filter((call) => /closest_name|title_words/.test(call.sql))).toEqual([]);
    // A value that is not an "on" is off.
    await boot('observe');
    expect((await search(EXTRA[0])).ids).toEqual([]);
  });

  test('on: the item comes first, only this brand and this kind follow, and the answer says it is the closest', async () => {
    await boot('on');
    for (const query of EXTRA) {
      const { ids, body } = await search(query);
      expect([query, ids]).toEqual([query, ['q_concealer', 'q_concealer_2']]);
      expect(body.metadata.closest_name_returned_count).toBe(2);
      expect(body.metadata.search_quality_contract.query_class).toBe('exact_product');
      expect(JSON.stringify(body)).not.toMatch(/closest_name_rank|closestNameHits/);
    }
  });

  test('on: an item whose name carries every word answers alone, exactly as off', async () => {
    const exact = 'Ravenna Dew Stretch Feather Skin Concealer';
    await boot(null); const off = await search(exact);
    await boot('on'); const on = await search(exact);
    expect(off.ids).toEqual(['o_concealer']);
    expect(on.ids).toEqual(off.ids);
    expect(on.body.metadata).not.toHaveProperty('closest_name_returned_count');
  });

  test('on: a kind the brand does not sell stays an honest empty page', async () => {
    await boot('on');
    // Quillora sells "Meadow Cloud Blush", not a moisturizer: two of its words are not that product.
    expect((await search('Quillora meadow cloud tinted moisturizer for oily skin')).ids).toEqual([]);
    expect((await search('Quillora night mascara for very short lashes please')).ids).toEqual([]);
    // "Ampoule" is a word for the kind Quillora's booster is, but nothing of its name was typed.
    expect((await search('Quillora night repair ampoule mask for dull evenings')).ids).toEqual([]);
    // Never another brand, although Ravenna Dew sells a serum.
    expect((await search('Quillora tidal serum that calms red skin')).ids).toEqual([]);
  });

  test('on: a title typed whole answers although the search also names another kind', async () => {
    await boot('on');
    const { ids } = await search('Quillora Pebble Dotty that I can wear under my concealer');
    expect([...ids].sort()).toEqual(['q_balm', 'q_concealer', 'q_concealer_2']);
  });

  test('on: with no kind named, one shared word is not a name and the best-named items answer', async () => {
    await boot('on');
    expect((await search('Quillora something with a meadow smell for spring')).ids).toEqual([]);
    expect((await search('Quillora bond mender number 3 since bleach wrecked mine')).ids).toEqual(['q_no3']);
    // "scent" reads as a fragrance to the later scorer; the item's own name decides.
    expect((await search('Quillora pebble dotty calming herbal scent and velvety feel')).ids).toEqual(['q_balm']);
  });

  test('on: the item stands above the set that contains it', async () => {
    await boot('on');
    const { ids } = await search('Quillora meadow cloud blush in a shade for olive skin');
    expect(ids[0]).toBe('q_blush');
  });

  test('on: an item that cannot be shown does not silence the ones that can', async () => {
    const hidden = { id: 'q_hidden', brand: 'Quillora', title: 'Stretch Feather Concealer Dry Skin For', category: `${FACE}/concealer`, type: 'Concealer' };
    await insertItems(db, [hidden]);
    try {
      await db.query("UPDATE index_pipeline_state SET serving_eligible = false WHERE content_key = 'q_hidden'");
      await boot('on');
      expect((await search(EXTRA[0])).ids).toEqual(['q_concealer', 'q_concealer_2']);
    } finally { await removeItems(db, [hidden]); }
  });

  test('on: in a brand with more items of the kind than the candidate limit, the named one is still first', async () => {
    const many = Array.from({ length: 260 }, (_, i) => ({ id: `a_many_${String(i).padStart(3, '0')}`, brand: 'Quillora', title: `Aurelia ${i} Velvet Concealer`, category: `${FACE}/concealer`, type: 'Concealer' }));
    const named = { id: 'z_named', brand: 'Quillora', title: 'Zephyr Whisper Concealer', category: `${FACE}/concealer`, type: 'Concealer' };
    await insertItems(db, [...many, named]);
    try {
      for (const tokenArm of ['true', 'false']) {
        await boot('on', { PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED: tokenArm });
        const { ids } = await search('Quillora zephyr whisper concealer that will not crease', 10);
        expect([tokenArm, ids[0]]).toEqual([tokenArm, 'z_named']);
      }
    } finally { await removeItems(db, [...many, named]); }
  });

  test.each([
    ['narrow rank', { CANONICAL_CATALOG_NARROW_RANK: 'enabled' }],
    ['no set diversity', { CANONICAL_CATALOG_SET_DIVERSITY: 'off' }],
    ['no name evidence', { SEARCH_NAME_EVIDENCE_ADMISSION: 'off' }],
  ])('on: same answer with %s', async (_name, extra) => {
    await boot('on', extra);
    expect((await search(EXTRA[0])).ids).toEqual(['q_concealer', 'q_concealer_2']);
    expect((await search('Quillora Porcelain Concealer that lasts all day long')).ids[0]).toBe('q_concealer_2');
  });
});
