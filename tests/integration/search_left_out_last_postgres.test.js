'use strict';

const { Client } = require('pg');
const request = require('supertest');
const nock = require('nock');
const { fetchCanonicalChainRows } = require('../../src/services/canonicalCatalogSearch');
const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
const { insertItems, createFixture, fixtureDbQuery } = require('../_support/brandSiblingSpellingsFixture.cjs');

// LEFT OUT LAST (src/services/searchLeftOut.js, SEARCH_LEFT_OUT_LAST, default off). A word a search asks to leave out is read
// as a word it wants, so its items came first. Real route, real statement, real PostgreSQL. Every brand and product name is a
// placeholder.

// Dedicated disposable DB only. CI/operators opt in with this explicit test URL.
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
jest.setTimeout(50000);

const item = (id, title, category, type, brand = 'Quillora') => ({ id, brand, title, category, type });
const SERUM = 'beauty/skincare/treat/serum';
const CREAM = 'beauty/skincare/moisturize/cream';
const SUN = 'beauty/skincare/sun/sunscreen';
const ITEMS = [
  ...['Amber', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fern'].map((name, i) => item(`q_serum_${i}`, `${name} Serum`, SERUM, 'Serum')),
  item('q_charcoal_serum', 'Charcoal Serum', SERUM, 'Serum'),
  item('q_charcoal_soap', 'Charcoal Cleanser', 'beauty/skincare/cleanse/cleanser', 'Cleanser'),
  item('q_charcoal_free', 'Charcoal-Free Cleanser', 'beauty/skincare/cleanse/cleanser', 'Cleanser'),
  item('q_mist', 'Meadow Toner', 'beauty/skincare/tone/toner', 'Toner'),
  item('q_pore', 'Zero Pore Toner', 'beauty/skincare/tone/toner', 'Toner'),
  item('q_pore_serum', 'Pore Serum', SERUM, 'Serum'),
  ...['Amber', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fern'].flatMap((name, i) => [['q', 'Quillora'], ['t', 'Tavenor']].map(([key, brand]) => (
    item(`${key}_peptide_${i}`, `${name} Peptide Serum`, SERUM, 'Serum', brand)))),
  item('q_ceramide', 'Ceramide Balm', CREAM, 'Moisturizer'),
  item('t_ceramide', 'Ceramide Balm', CREAM, 'Moisturizer', 'Tavenor'),
  item('q_cream', 'Meadow Cream', CREAM, 'Moisturizer'),
  item('q_sun', 'Dune Sunscreen SPF 30', SUN, 'Sunscreen'),
  item('q_sun_2', 'Fern Sunscreen SPF 50', SUN, 'Sunscreen'),
];
const FLAGS = ['SEARCH_LEFT_OUT_LAST', 'SEARCH_NAME_WORDS_FIRST'];

suite('left out last: a search that leaves something out, on real PostgreSQL', () => {
  let db, schema, priorEnv, origin, server;
  beforeAll(async () => {
    db = new Client({ connectionString: url }); await db.connect();
    schema = await createFixture(db, { fetchCanonicalChainRows, buildSearchQualityContract });
    await db.query('ALTER TABLE catalog_products ADD COLUMN IF NOT EXISTS recall_doc text, ADD COLUMN IF NOT EXISTS recall_market text');
    await insertItems(db, ITEMS);
  });
  afterAll(async () => { if (db) { await db.query(`DROP SCHEMA ${schema} CASCADE`); await db.end(); } });

  const stopServer = async () => { if (server) await new Promise((resolve) => server.close(resolve)); server = null; };
  beforeEach(async () => {
    priorEnv = { ...process.env };
    nock.disableNetConnect(); nock.enableNetConnect((host) => host.includes('127.0.0.1'));
    jest.resetModules();
    Object.assign(process.env, { DATABASE_URL: url, PIVOTA_API_BASE: 'http://upstream-disabled.test', PIVOTA_API_KEY: 'test', API_MODE: 'REAL',
      INDEX_ELIGIBLE_RECALL: 'false', PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', SEARCH_QUALITY_CONTRACT_V1_ENABLED: 'true',
      SEARCH_QUALITY_CONTRACT_V1_MODE: 'enforce', PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED: 'true', SEARCH_BUDGET_REQUIRE_MARKER: '1',
      CANONICAL_CATALOG_RECALL_DOC_MATCH: 'off', CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION: 'off',
      AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: 'false', SEARCH_NAME_EVIDENCE_ADMISSION: 'on',
      PIVOT_BEAUTY_TOKEN_RELEVANCE_RANK_ENABLED: 'true', GATEWAY_DYNAMIC_BRAND_DETECT: '1', GATEWAY_CATALOG_BEAUTY_BRAND_CONTRACT: '1' });
    jest.doMock('../../src/db', () => ({ query: fixtureDbQuery(db, { sqlCalls: [], coldDictionary: false }) }));
    const app = require('../../src/server');
    server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    origin = `http://127.0.0.1:${server.address().port}`;
    await require('../../src/findProductsMulti/brandDictionaryCache').refresh();
  });
  afterEach(async () => {
    await stopServer();
    process.env = priorEnv; jest.dontMock('../../src/db'); jest.resetModules(); nock.cleanAll(); nock.enableNetConnect();
  });
  // Both switches are read per call.
  const answer = async (flags, query, limit = 50, page = 1) => {
    for (const name of FLAGS) if (flags.includes(name)) process.env[name] = '1'; else delete process.env[name];
    const res = await request(origin).post('/agent/shop/v1/invoke').send({ operation: 'find_products_multi',
      payload: { search: { query, domain: 'beauty', market: 'US', page, limit } }, metadata: { source: 'public_api', market: 'US' } });
    expect(res.status).toBe(200);
    return res.body;
  };
  const ids = (body) => (body.products || []).map((p) => p.product_key || p.product_ref?.product_id || p.id);
  const search = async (...args) => ids(await answer(...args));
  const [LEFT_OUT, NAMES] = FLAGS;

  test('off, its items come first; on, they are last, nothing is lost, and pages follow one another', async () => {
    const query = 'quillora without charcoal';
    const off = await search([], query);
    expect(off[0]).toMatch(/^q_charcoal/);
    const named = off.filter((id) => ['q_charcoal_serum', 'q_charcoal_soap'].includes(id));
    expect(named).toHaveLength(2);
    const on = await search([LEFT_OUT], query);
    expect(on).toEqual([...off.filter((id) => !named.includes(id)), ...named]);
    const pages = []; for (const page of [1, 2, 3, 4, 5]) pages.push(...(await search([LEFT_OUT], query, 5, page)));
    expect(on.length).toBeGreaterThan(20);
    expect(pages).toEqual(on);
  });

  test('all four combinations of the two switches: an item that carries every word typed is not moved', async () => {
    for (const flags of [[LEFT_OUT], [LEFT_OUT, NAMES]]) {
      const on = await search(flags, 'quillora zero pore');
      expect([flags.length, on[0], on.at(-1)]).toEqual([flags.length, 'q_pore', 'q_pore_serum']);
      const charcoal = await search(flags, 'quillora no charcoal');
      expect(charcoal.slice(-2).sort()).toEqual(['q_charcoal_serum', 'q_charcoal_soap']);
      expect(charcoal.slice(0, -2)).toContain('q_charcoal_free');
    }
    const [none, names] = [await search([], 'quillora no charcoal'), await search([NAMES], 'quillora no charcoal')];
    expect(names).toEqual(none);
  });

  // This search names two kinds, and the balance lifts one of each to the page: "ceramide" is read as a wish for a moisturizer.
  test('the final page: the balance finds an item without the word if there is one, and does not bring back one with it', async () => {
    for (const [brand, clean] of [['quillora', ['q_cream']], ['tavenor', []]]) {
      const query = `${brand} peptide without ceramide`;
      const off = await search([], query, 4);
      expect([brand, off.some((id) => id.endsWith('_ceramide'))]).toEqual([brand, true]);
      const on = await search([LEFT_OUT], query, 4);
      expect([brand, on.length, on.filter((id) => !id.includes('_peptide'))]).toEqual([brand, 4, clean]);
      const all = await search([LEFT_OUT], query);
      expect([brand, all.at(-1), all.length]).toEqual([brand, brand === 'quillora' ? 'q_ceramide' : 't_ceramide', (await search([], query)).length]);
    }
  });

  test('a kind that is only named to be left out: its items are last, or they are all there is', async () => {
    const suns = await search([LEFT_OUT], 'quillora without spf');
    expect(suns).toEqual(await search([], 'quillora without spf'));
    expect(suns.length).toBeGreaterThan(0);
  });

  test('searches that leave nothing out answer as before, and an answer says nothing about what was left out', async () => {
    for (const query of ['quillora', 'quillora serum', 'quillora charcoal', 'quillora serum free shipping', 'quillora no more than 20 dollars', 'quillora not over 30']) {
      const off = await search([], query);
      expect([query, await search([LEFT_OUT], query)]).toEqual([query, off]);
    }
    const strip = (body) => JSON.stringify({ ...body, products: ids(body).sort() }, (key, value) => (/(_at|_ms|duration|latency|request_id|trace)/i.test(key) ? undefined : value));
    const query = 'quillora allergic to charcoal';
    expect(strip(await answer([LEFT_OUT], query))).toBe(strip(await answer([], query)));
  });
});
