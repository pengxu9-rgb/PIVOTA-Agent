'use strict';

const { Client } = require('pg');
const request = require('supertest');
const nock = require('nock');
const { fetchCanonicalChainRows } = require('../../src/services/canonicalCatalogSearch');
const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
const { insertItems, createFixture, fixtureDbQuery } = require('../_support/brandSiblingSpellingsFixture.cjs');

// NAME WORDS FIRST (src/services/searchNameWordsFirst.js, SEARCH_NAME_WORDS_FIRST, default off). A brand and one to three
// other words is read as a browse of the brand, and the item named could be anywhere in it. Real route, real statement,
// real PostgreSQL. Every brand and product name is a placeholder.

// Dedicated disposable DB only. CI/operators opt in with this explicit test URL.
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
jest.setTimeout(50000);

const item = (id, title, category, type, brand = 'Quillora') => ({ id, brand, title, category, type });
const EYE = 'beauty/makeup/eye';
const ITEMS = [
  ...['Amber', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fern', 'Grove', 'Heath', 'Iris', 'Juniper', 'Kelp', 'Linden']
    .map((name, i) => item(`q_shadow_${i}`, `${name} Eyeshadow`, `${EYE}/eyeshadow`, 'Eyeshadow')),
  // No category and no kind in the name, like many real items.
  item('q_lacquer', 'Weighty Lid Lacquer', null, null),
  item('q_wall', 'Plumwood Veil', null, null),
  item('q_other_shop', 'Marbled Lid Jar', 'home/kitchen/jars', 'Jar'),
  item('q_primer', 'Velvet Lid Primer', `${EYE}/primer`, 'Eye Primer'),
  item('q_moss', 'Pillow Moss Cream', 'beauty/skincare/moisturize/cream', 'Cream'),
  item('q_moss_set', 'Pillow Moss Cream and Tidal Moss Serum Gift Set', 'beauty/sets/gift-set', 'Gift Set'),
  item('q_duo', 'Harbour Light Duo', 'beauty/sets/gift-set', 'Gift Set'),
  item('q_serum', 'Tidal Moss Serum', 'beauty/skincare/treat/serum', 'Serum'),
  item('q_serum_2', 'Barrier Serum', 'beauty/skincare/treat/serum', 'Serum'),
  item('q_retinol', 'Midnight Retinol Veil', null, null),
  item('q_retinol_2', 'Harbour Retinol Serum', 'beauty/skincare/treat/serum', 'Serum'),
  item('q_dry_shampoo', 'Dry Shampoo', 'beauty/haircare/shampoo', 'Shampoo'),
  item('q_dry_skin', 'Dry Skin Veil', null, null),
  item('o_lacquer', 'Weighty Lid Lacquer', null, null, 'Ravenna Dew'),
];

suite('name words first: a brand and a few words of a product, on real PostgreSQL', () => {
  let db, schema, priorEnv, origin, server;
  beforeAll(async () => {
    db = new Client({ connectionString: url }); await db.connect();
    schema = await createFixture(db, { fetchCanonicalChainRows, buildSearchQualityContract });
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
    if (flag) process.env.SEARCH_NAME_WORDS_FIRST = flag; else delete process.env.SEARCH_NAME_WORDS_FIRST;
    jest.doMock('../../src/db', () => ({ query: fixtureDbQuery(db, { sqlCalls: [], coldDictionary: false }) }));
    const app = require('../../src/server');
    server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    origin = `http://127.0.0.1:${server.address().port}`;
    await require('../../src/findProductsMulti/brandDictionaryCache').refresh();
  }
  beforeEach(() => {
    priorEnv = { ...process.env };
    nock.disableNetConnect(); nock.enableNetConnect((host) => host.includes('127.0.0.1'));
  });
  afterEach(async () => {
    await stopServer();
    process.env = priorEnv; jest.dontMock('../../src/db'); jest.resetModules(); nock.cleanAll(); nock.enableNetConnect();
  });
  const search = async (query, limit = 5, page = 1) => {
    const res = await request(origin).post('/agent/shop/v1/invoke').send({ operation: 'find_products_multi',
      payload: { search: { query, domain: 'beauty', market: 'US', page, limit } }, metadata: { source: 'public_api', market: 'US' } });
    expect(res.status).toBe(200);
    return (res.body.products || []).map((p) => p.product_key || p.product_ref?.product_id || p.id);
  };

  test('an item with no category: off, it is on no page; on, it is first, and every other item keeps its place', async () => {
    await boot(null);
    const off = await search('quillora lid lacquer', 50);
    expect(off).toContain('q_primer');
    expect(off).not.toContain('q_lacquer');
    await boot('1');
    const on = await search('quillora lid lacquer', 50);
    expect(on).toEqual(['q_lacquer', ...off]);
    // Not this item of another brand, not an item that carries no typed word, not one filed outside beauty.
    for (const id of ['o_lacquer', 'q_wall', 'q_other_shop']) expect(on).not.toContain(id);
    expect(await search('quillora marbled lid', 50)).not.toContain('q_other_shop');
  });

  test('a set: on, it answers when its name is typed, and not when a single item carries the words too', async () => {
    await boot(null);
    expect(await search('quillora harbour light', 50)).not.toContain('q_duo');
    await boot('1');
    expect((await search('quillora harbour light', 50))[0]).toBe('q_duo');
    const single = await search('quillora pillow moss', 50);
    expect(single[0]).toBe('q_moss');
    expect(single).not.toContain('q_moss_set');
  });

  test('what is to be left out: on, the page is the same as off; a type of skin finds only what is named for it', async () => {
    const queries = ['quillora without retinol', 'quillora no retinol', 'quillora not retinol', 'quillora retinol scares me', 'quillora skip the retinol'];
    await boot(null);
    const off = []; for (const query of queries) off.push(await search(query, 50));
    expect(await search('quillora for dry skin', 50)).not.toContain('q_dry_skin');
    await boot('1');
    const on = []; for (const query of queries) on.push(await search(query, 50));
    expect(on).toEqual(off);
    expect(on.map((ids, i) => [queries[i], ids.length > 5, ids.includes('q_retinol')])).toEqual(queries.map((query) => [query, true, false]));
    const dry = await search('quillora for dry skin', 50);
    expect(dry[0]).toBe('q_dry_skin');
    expect(dry[1]).not.toBe('q_dry_shampoo');
  });

  test('on: a kind and a name word, and pages that follow one another', async () => {
    await boot('1');
    expect((await search('quillora tidal serum'))[0]).toBe('q_serum');
    const all = await search('quillora lid lacquer', 50);
    expect([...(await search('quillora lid lacquer', 5, 1)), ...(await search('quillora lid lacquer', 5, 2))]).toEqual(all.slice(0, 10));
  });

  test('on: the brand alone, or with a kind, answers as before', async () => {
    const queries = ['quillora', 'quillora eyeshadow', 'quillora serum'];
    await boot(null);
    const off = []; for (const query of queries) off.push(await search(query, 50));
    await boot('1');
    const on = []; for (const query of queries) on.push(await search(query, 50));
    expect(on).toEqual(off);
    expect(off.every((ids) => ids.length > 0)).toBe(true);
  });
});
