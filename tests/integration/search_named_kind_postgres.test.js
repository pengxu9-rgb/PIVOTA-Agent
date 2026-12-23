'use strict';

const { Client } = require('pg');
const request = require('supertest');
const nock = require('nock');
const { fetchCanonicalChainRows } = require('../../src/services/canonicalCatalogSearch');
const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
const { identitySql, CARRIER_NAME_INPUTS_SQL, OWN_NAME_INPUTS_SQL } = require('../../src/services/canonicalSearchQualitySql');
const { insertItems, createFixture, fixtureDbQuery } = require('../_support/brandSiblingSpellingsFixture.cjs');

// THE KIND OF PRODUCT, BY NAME (src/services/searchNamedKind.js, SEARCH_NAMED_KIND, default off). "Hand cream" was looked for
// among face creams and "makeup brush" was refused. Real route, real statements, real PostgreSQL. Every brand and product name is
// a placeholder.

// Dedicated disposable DB only. CI/operators opt in with this explicit test URL.
const url = process.env.CANONICAL_MAINLINE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
jest.setTimeout(50000);

const NAMES = ['Amber', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fern', 'Grove', 'Heath', 'Inlet', 'Jade', 'Kestrel', 'Larch'];
const item = (id, title, category, type, brand = 'Quillora') => ({ id, brand, title, category, type });
const each = (key, kind, category, type, count = 6) => NAMES.slice(0, count).map((name, i) => item(`${key}_${i}`, `${name} ${kind}`, category, type));
const CREAM = 'beauty/skincare/moisturize/cream';
const ITEMS = [
  ...each('face', 'Cream', CREAM, 'Moisturizer'),
  // More than ten: up to that many, name evidence (searchNameEvidence.js) finds them today.
  ...each('hand', 'Hand Cream', 'beauty/body/care', 'Body Care', 12),
  item('hand_unfiled', 'Gale Hand Cream 30 ml', null, null),
  item('hand_elsewhere', 'Hazel Hand Cream', CREAM, 'Moisturizer'),
  item('hand_set', 'Iris Hand Cream Gift Set', 'beauty/sets/gift-set', 'Gift Set'),
  ...each('brush', 'Makeup Brush', 'beauty/tools/brush', 'Makeup Brush', 4),
  item('brush_cleaner', 'Juniper Makeup Brush Cleaner', 'beauty/tools/cleaner', 'Brush Cleaner'),
  item('cuticle', 'Kelp Cuticle Oil', 'beauty/body/care', 'Body Care'),
  ...each('butter', 'Body Butter', null, null, 4),
  ...each('mask', 'Clay Mask', 'beauty/skincare/treat/mask', 'Mask', 4),
  ...each('day', 'Day Cream', CREAM, 'Moisturizer', 4),
  ...each('sun', 'Sunscreen SPF 50', 'beauty/skincare/sun/sunscreen', 'Sunscreen', 4),
  item('day_spf', 'Lunar Day Cream SPF 30', CREAM, 'Moisturizer'),
  ...each('serum', 'Serum', 'beauty/skincare/treat/serum', 'Serum'),
  ...each('mug', 'Travel Mug', 'home/kitchen/mug', 'Mug', 4),
  item('moss_perfume', 'Moss Hand Cream Perfume', 'beauty/body/care', 'Body Care'),
  item('stone_0', 'Amber Pumice Stone', 'beauty/body/care', null),
  ...['Birch', 'Cedar', 'Dune'].map((name, i) => item(`stone_${i + 1}`, `${name} Pumice Stone`, null, null)),
  ...each('hidden', 'Brow Soap', 'beauty/makeup/eye/brow', 'Brow', 4),
  ...each('hidden_salt', 'Foot Soak', 'beauty/body/care', 'Body Care', 4),
];
const FLAG = 'SEARCH_NAMED_KIND';
const STORED = 'CANONICAL_CATALOG_STORED_NAME_NORM';

suite('the kind of product, by name, on real PostgreSQL', () => {
  let db, schema, priorEnv, origin, server, calls, depths, fail, slow, useLimits;
  const held = [];
  beforeAll(async () => {
    db = new Client({ connectionString: url }); await db.connect();
    schema = await createFixture(db, { fetchCanonicalChainRows, buildSearchQualityContract });
    await db.query(`CREATE FUNCTION catalog_products_identity_fold(raw text) RETURNS text LANGUAGE sql IMMUTABLE AS $fold$ SELECT ${identitySql('raw')} $fold$`);
    await db.query('ALTER TABLE catalog_products ADD COLUMN IF NOT EXISTS recall_doc text, ADD COLUMN IF NOT EXISTS recall_market text, ADD COLUMN IF NOT EXISTS name_norm text, ADD COLUMN IF NOT EXISTS own_name_norm text');
    await insertItems(db, ITEMS);
    await db.query("UPDATE index_pipeline_state SET serving_eligible = false WHERE content_key LIKE 'hidden%'");
    await db.query(`UPDATE catalog_products p SET name_norm = ${identitySql(CARRIER_NAME_INPUTS_SQL)}, own_name_norm = ${identitySql(OWN_NAME_INPUTS_SQL)}`);
  });
  afterAll(async () => { if (db) { await db.query(`DROP SCHEMA ${schema} CASCADE`); await db.end(); } });

  beforeEach(async () => {
    priorEnv = { ...process.env };
    calls = []; depths = []; fail = null; slow = null;
    nock.disableNetConnect(); nock.enableNetConnect((host) => host.includes('127.0.0.1'));
    jest.resetModules();
    Object.assign(process.env, { DATABASE_URL: url, PIVOTA_API_BASE: 'http://upstream-disabled.test', PIVOTA_API_KEY: 'test', API_MODE: 'REAL',
      INDEX_ELIGIBLE_RECALL: 'false', PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', SEARCH_QUALITY_CONTRACT_V1_ENABLED: 'true',
      SEARCH_QUALITY_CONTRACT_V1_MODE: 'enforce', PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED: 'true', SEARCH_BUDGET_REQUIRE_MARKER: '1',
      CANONICAL_CATALOG_RECALL_DOC_MATCH: 'off', CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION: 'off',
      AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED: 'false', SEARCH_NAME_EVIDENCE_ADMISSION: 'on',
      PIVOT_BEAUTY_TOKEN_RELEVANCE_RANK_ENABLED: 'true', GATEWAY_DYNAMIC_BRAND_DETECT: '1', GATEWAY_CATALOG_BEAUTY_BRAND_CONTRACT: '1' });
    const rest = fixtureDbQuery(db, { sqlCalls: [], coldDictionary: false });
    const kindOf = (sql) => (sql.includes('catalog_products_identity_fold') ? 'probe' : /AS whole/.test(sql) ? 'lookup' : sql.includes('candidate_products AS') ? 'read' : null);
    jest.doMock('../../src/db', () => ({
      query: async (sql, params) => {
        const kind = kindOf(sql);
        if (kind) calls.push(kind);
        if (kind === 'read') depths.push(params[2]);
        if (kind && fail?.(kind, calls)) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        if (kind && slow?.(kind, calls)) await new Promise((resolve) => {
          const timer = setTimeout(resolve, 15000);
          held.push(() => { clearTimeout(timer); resolve(); });
        });
        return kind === 'probe' || kind === 'lookup' ? db.query(sql, params) : rest(sql, params);
      },
    }));
    const app = require('../../src/server');
    // Without the real limits, 200 and 300 ms: a busy machine would answer as without the switch. The test of the limits sets them back.
    useLimits = app._debug.useNamedKindLimitsForTest;
    useLimits({ lookupMs: 30000, extraMs: 30000 });
    server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    origin = `http://127.0.0.1:${server.address().port}`;
    await require('../../src/findProductsMulti/brandDictionaryCache').refresh();
  });
  afterEach(async () => {
    for (const release of held.splice(0)) release();
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
    process.env = priorEnv; jest.dontMock('../../src/db'); jest.resetModules(); nock.cleanAll(); nock.enableNetConnect();
  });
  // The switch is read per call.
  const answer = async (on, query, { limit = 50, page = 1, domain = 'beauty', stored = 'on' } = {}) => {
    if (on) process.env[FLAG] = '1'; else delete process.env[FLAG];
    process.env[STORED] = stored;
    calls.length = 0; depths.length = 0;
    const res = await request(origin).post('/agent/shop/v1/invoke').send({ operation: 'find_products_multi',
      payload: { search: { query, ...(domain ? { domain } : {}), market: 'US', page, limit } }, metadata: { source: 'public_api', market: 'US' } });
    return res;
  };
  const ids = (body) => (body.products || []).map((p) => p.product_key || p.product_ref?.product_id || p.id);
  const search = async (...args) => { const res = await answer(...args); expect(res.status).toBe(200); return ids(res.body); };
  const strip = (body) => JSON.stringify(body, (key, value) => (/(_at|_ms|duration|latency|request_id|trace|as_of)/i.test(key) ? undefined : value));

  test('a kind filed elsewhere: its products come first, and what today shows is all still there', async () => {
    const off = await search(false, 'hand cream');
    expect(off).not.toContain('hand_0');
    const todaysDepths = [...depths];
    expect(todaysDepths).toHaveLength(1);
    const on = await search(true, 'hand cream');
    // Today's read, and up to 60 products more.
    expect(depths).toEqual([...todaysDepths, 60]);
    expect(on.slice(0, 12).sort()).toEqual(NAMES.map((name, i) => `hand_${i}`).sort());
    expect(on[12]).toBe('hand_unfiled');
    // Named so, but filed where most are not: below them, above what is not named so at all, which keeps its order.
    expect(on.slice(13)).toEqual(off);
    expect(off[0]).toBe('hand_elsewhere');
    expect(new Set(on).size).toBe(on.length);
    // A set nobody asked for is not shown, as today; asked for, it is first.
    expect(on).not.toContain('hand_set');
    expect((await search(true, 'hand cream gift set'))[0]).toBe('hand_set');
  });

  test('pages follow one another', async () => {
    const all = await search(true, 'hand cream');
    const pages = []; for (const page of [1, 2, 3, 4]) pages.push(...(await search(true, 'hand cream', { limit: 5, page })));
    expect(pages).toEqual(all.slice(0, 20));
  });

  test('a kind the search does not know: a normal answer in place of the refusal', async () => {
    const off = (await answer(false, 'makeup brush')).body;
    expect([ids(off), off.reply]).toEqual([[], 'Please search for a product, brand, category, or skin concern.']);
    const on = (await answer(true, 'makeup brush')).body;
    expect(ids(on).slice(0, 4).sort()).toEqual(['brush_0', 'brush_1', 'brush_2', 'brush_3']);
    expect(ids(on).at(-1)).toBe('brush_cleaner');
    expect(on.reply).toBe(null);
    expect(on.metadata.search_decision.final_decision).toBe('products_returned');
    expect(on.metadata.search_quality_contract).toMatchObject({ target_domain: 'beauty', query_class: 'category_browse', clarification_allowed: false });
    expect(on.metadata.canonical_named_kind_count).toBe(5);
    // Asked for by its whole name, the cleaner is first.
    expect((await search(true, 'makeup brush cleaner'))[0]).toBe('brush_cleaner');
  });

  test('products filed nowhere, and one product alone, are enough', async () => {
    expect((await search(true, 'body butter')).slice(0, 4).sort()).toEqual(['butter_0', 'butter_1', 'butter_2', 'butter_3']);
    for (const domain of ['beauty', null]) expect((await search(true, 'cuticle oil', { domain }))[0]).toBe('cuticle');
    // Nothing in the name or the category says beauty. The products filed under it that are named so do.
    expect((await search(true, 'pumice stone')).sort()).toEqual(['stone_0', 'stone_1', 'stone_2', 'stone_3']);
  });

  test('the word left out does not choose the category', async () => {
    const off = await search(false, 'day cream without spf');
    expect(off[0]).toMatch(/^sun_/);
    const on = await search(true, 'day cream without spf');
    expect(on.slice(0, 5).sort()).toEqual(['day_0', 'day_1', 'day_2', 'day_3', 'day_spf']);
    expect(off.filter((id) => !on.includes(id))).toEqual([]);
    // With the rule for what is left out (searchLeftOut.js), the one with it is below the ones without.
    process.env.SEARCH_LEFT_OUT_LAST = '1';
    const both = await search(true, 'day cream without spf');
    expect(both.slice(0, 4).sort()).toEqual(['day_0', 'day_1', 'day_2', 'day_3']);
    expect([...both].sort()).toEqual([...on].sort());
    // "No perfume" is looked for among perfumes today. The names say hand cream, so perfume is what is left out.
    const noPerfume = await search(true, 'hand cream no perfume');
    expect(noPerfume.slice(0, 12).sort()).toEqual(NAMES.map((name, i) => `hand_${i}`).sort());
    expect(noPerfume.at(-1)).toBe('moss_perfume');
  });

  test('what is no kind of beauty product, or is looked for in the right place already, is answered as today', async () => {
    for (const query of ['snorkel mask', 'clay mask', 'serum', 'hello', 'travel mug', 'quillora hand cream', 'gift card']) {
      const off = await answer(false, query);
      const on = await answer(true, query);
      expect([query, on.status, calls.filter((call) => call === 'read').length < 2, strip(on.body)]).toEqual([query, off.status, true, strip(off.body)]);
    }
  });

  test('products named so that cannot be shown are none: the refusal stays, and so does the rest of the door', async () => {
    for (const query of ['brow soap', 'foot soak']) {
      for (const domain of ['beauty', null]) {
        const off = await answer(false, query, { domain });
        const on = await answer(true, query, { domain });
        expect([query, domain, calls.includes('lookup'), on.status, strip(on.body)]).toEqual([query, domain, true, off.status, strip(off.body)]);
        expect([query, domain, ids(on.body)]).toEqual([query, domain, []]);
      }
    }
  });

  test('a lookup or a second read that fails leaves the answer of today; so does a database without stored names', async () => {
    const off = await search(false, 'hand cream');
    fail = (kind) => kind === 'lookup';
    expect(await search(true, 'hand cream')).toEqual(off);
    // The second of the two reads that start together.
    fail = (kind, all) => kind === 'read' && all.filter((call) => call === 'read').length === 2;
    const once = await search(true, 'hand cream');
    expect(calls.filter((call) => call === 'read')).toHaveLength(2);
    expect(once).toEqual(off);
    fail = null;
    expect(await search(true, 'hand cream', { stored: 'off' })).toEqual(await search(false, 'hand cream', { stored: 'off' }));
    expect(calls).not.toContain('lookup');
  });

  test('a lookup or a second read that is slow is not waited for', async () => {
    const off = await search(false, 'hand cream');
    // A slow statement takes 15 seconds.
    const inTime = async (run) => {
      const startedAt = Date.now();
      const out = await run();
      expect(Date.now() - startedAt).toBeLessThan(10000);
      return out;
    };
    expect(useLimits(null)).toEqual({ lookupMs: 200, extraMs: 300 });
    slow = (kind) => kind === 'lookup';
    expect(await inTime(() => search(true, 'hand cream'))).toEqual(off);
    expect(calls).toContain('lookup');
    expect((await inTime(() => answer(true, 'makeup brush'))).body.reply).toBe('Please search for a product, brand, category, or skin concern.');
    // The second read starts only once the lookup is through, so here the lookup may take its time. The 300 ms for both stay.
    useLimits({ lookupMs: 30000 });
    slow = (kind, all) => kind === 'read' && all.filter((call) => call === 'read').length === 2;
    expect(await inTime(() => search(true, 'hand cream'))).toEqual(off);
    expect(calls.filter((call) => call === 'read')).toHaveLength(2);
  });

  test('the limits cannot be changed outside a test', () => {
    process.env.NODE_ENV = 'production';
    expect(() => useLimits({ lookupMs: 30000 })).toThrow('for tests only');
  });

  test('an answer says nothing of the phrase, the category or the mark', async () => {
    const body = JSON.stringify((await answer(true, 'hand cream')).body);
    expect(body).not.toMatch(/namedKind|NAMED_KIND|named_kind_phrase/);
    expect(JSON.parse(body).metadata.search_quality_contract.hard_constraints.category_path_prefix).toBe('beauty/skincare/moisturize/');
    expect(JSON.stringify((await answer(false, 'hand cream')).body)).not.toMatch(/named_kind/);
  });
});
