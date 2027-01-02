const { Client } = require('pg');
const request = require('supertest');
const nock = require('nock');
const { fetchCanonicalChainRows } = require('../../src/services/canonicalCatalogSearch');
const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
const { CLOSEST_NAME_NOTE } = require('../../src/services/searchClosestName');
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
  { id: 'q_scrub', brand: 'Quillora', title: 'Soft Morning Body Scrub', category: 'beauty/body-care/scrub', type: 'Body Scrub' },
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

  const search = async (query, limit = 50, page = 1) => {
    const res = await request(origin).post('/agent/shop/v1/invoke').send({ operation: 'find_products_multi',
      payload: { search: { query, domain: 'beauty', market: 'US', page, limit } }, metadata: { source: 'public_api', market: 'US' } });
    expect(res.status).toBe(200);
    return { ids: (res.body.products || []).map((p) => p.product_key || p.product_ref?.product_id || p.id), body: res.body };
  };
  // The statement the last search sent, and what it answers before any later rule.
  const statement = () => sqlCalls.filter((call) => /closest_name_rank/.test(call.sql)).slice(-1)[0];
  const statementKeys = async () => (await db.query(statement().sql, statement().params)).rows.map((row) => row.product_key);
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
    expect(sqlCalls.filter((call) => /closest_name|title_words|LATERAL \(SELECT \(SELECT/.test(call.sql))).toEqual([]);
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
      expect(body.note).toBe(CLOSEST_NAME_NOTE);
      // The name of a row is worked out once, whatever reads the count.
      const [statement] = sqlCalls.filter((call) => /closest_name_rank/.test(call.sql)).slice(-1);
      expect(statement.sql.split('AS title_words').length - 1).toBe(1);
      expect(body.metadata.search_quality_contract.query_class).toBe('exact_product');
      expect(JSON.stringify(body)).not.toMatch(/closest_name_rank|closest_name_kind_held|kindHeld/);
    }
  });

  test('on: an item whose name carries every word answers alone, exactly as off', async () => {
    const exact = 'Ravenna Dew Stretch Feather Skin Concealer';
    await boot(null); const off = await search(exact);
    await boot('on'); const on = await search(exact);
    expect(off.ids).toEqual(['o_concealer']);
    expect(on.ids).toEqual(off.ids);
    expect(on.body.metadata).not.toHaveProperty('closest_name_returned_count');
    expect(on.body).not.toHaveProperty('note');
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

  test('on: an unrelated item that shares two ordinary words does not answer for another kind of product', async () => {
    // The scrub is a beauty product by its stored category, so what is measured here is only the guessed kind.
    await boot('on', { BEAUTY_RANKER_CATALOG_LEAF_SIGNAL_ENABLED: 'true' });
    // "Nail polish" is not a kind the statement knows, and "soft", "morning" are two words of a body scrub's name.
    expect((await search('Quillora nail polish in a soft morning pink')).ids).toEqual([]);
    // The same two words answer when the search says what the item is.
    expect((await search('Quillora soft morning scrub, something with a clean scent')).ids).toEqual(['q_scrub']);
  });

  test('on: every page of a search makes the same choice, with and without a full match', async () => {
    const line = (n, title, prefix) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}_${String(i).padStart(2, '0')}`, brand: 'Quillora', title: `${title} ${i}`, category: `${FACE}/concealer`, type: 'Concealer' }));
    const full = line(13, 'Harbor Light Linen Concealer Shade', 'full'); const near = line(9, 'Harbor Concealer Mini', 'near');
    await insertItems(db, [...full, ...near]);
    try {
      await boot('on');
      const pages = async (query) => { const out = []; for (const page of [1, 2, 3]) out.push(await search(query, 10, page)); return out; };
      // Every word is in the thirteen names: page 2 holds the last three of them, page 3 nothing, and none is a closest one.
      const exact = await pages('Quillora harbor light linen concealer shade');
      expect(exact.map((p) => p.ids.length)).toEqual([10, 3, 0]);
      expect(exact.flatMap((p) => p.ids).sort()).toEqual(full.map((item) => item.id));
      expect(exact.map((p) => p.body.note)).toEqual([undefined, undefined, undefined]);
      // One word is in no name: closest items on every page, no repeats, and every page with rows says so.
      const closest = await pages('Quillora harbor light linen concealer shade tomorrow');
      const ids = closest.flatMap((p) => p.ids);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.slice(0, 13).sort()).toEqual(full.map((item) => item.id));
      expect(closest.filter((p) => p.ids.length).map((p) => p.body.note)).toEqual(closest.filter((p) => p.ids.length).map(() => CLOSEST_NAME_NOTE));
    } finally { await removeItems(db, [...full, ...near]); }
  });

  test('on: a full match is never cut by the limit, whatever else the other rows score', async () => {
    // 260 rows with eleven of the twelve words in the title and a merchant-wide canonical page. One row has all twelve, in
    // the canonical name its store gave and not in the title, so the title words the ranking counts are not its own.
    const name = (word) => `Saffron Tide Velour Amber Willow Harbor Meadow Linen Cedar ${word} Copper Concealer`;
    const many = Array.from({ length: 260 }, (_, i) => ({ id: `a_loud_${String(i).padStart(3, '0')}`, brand: 'Quillora', title: `${name('Birch')} ${i}`, category: `${FACE}/concealer`, type: 'Concealer' }));
    const quiet = { id: 'z_quiet', brand: 'Quillora', title: 'Raven', category: `${FACE}/concealer`, type: 'Concealer' };
    await insertItems(db, [...many, quiet]);
    try {
      await db.query("UPDATE catalog_products SET pdp_scope = 'multi_merchant_canonical' WHERE product_key LIKE 'a_loud_%'");
      await db.query("UPDATE catalog_products SET product_payload = COALESCE(product_payload, '{}')::jsonb || jsonb_build_object('canonical_title', $1::text) WHERE product_key = 'z_quiet'", [name('Raven')]);
      for (const rankV2 of ['enabled', 'off']) {
        await boot('on', { CANONICAL_CATALOG_RANK_V2: rankV2 });
        expect([rankV2, (await search(`Quillora ${name('Raven')}`, 10)).ids]).toEqual([rankV2, ['z_quiet']]);
      }
    } finally { await removeItems(db, [...many, quiet]); }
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

  test('on: an outside item whose store no longer sells it stays hidden, however that was recorded', async () => {
    const mark = (key, value) => JSON.stringify({ [key]: value });
    const GONE = { status: 'source_unavailable' }, V1 = { contract_version: 'external_seed.source_unavailable.v1' };
    const payloads = { gone_a: mark('source_unavailable_v1', GONE), gone_b: mark('source_unavailable_v1', V1),
      gone_c: mark('transaction_readiness_blocker_v1', GONE), gone_d: mark('transaction_readiness_blocker_v1', V1),
      gone_listing: '{}', here: mark('source_unavailable_v1', { status: 'available' }), no_details: null };
    const items = Object.keys(payloads).map((id) => ({ id: `x_${id}`, brand: 'Quillora', title: 'Stretch Feather Concealer', category: `${FACE}/concealer`, type: 'Concealer' }));
    await insertItems(db, items);
    try {
      for (const [id, payload] of Object.entries(payloads)) {
        await db.query("UPDATE catalog_products SET platform = 'external_seed', product_payload = $2::jsonb WHERE product_key = $1", [`x_${id}`, payload]);
        // An outside item is recalled in a market through its store listing there.
        await db.query("INSERT INTO external_product_seeds(external_product_id, market, seed_data) VALUES ($1, 'US', $2::jsonb)",
          [`x_${id}`, id === 'gone_listing' ? mark('source_unavailable_v1', GONE) : '{}']);
      }
      await boot('on');
      await search(EXTRA[0]);
      expect((await statementKeys()).filter((id) => id.startsWith('x_')).sort()).toEqual(['x_here', 'x_no_details']);
    } finally {
      await db.query("DELETE FROM external_product_seeds WHERE external_product_id LIKE 'x_%'");
      await removeItems(db, items);
    }
  });

  // One brand's details are 29 KB an item. Opening them for each of its items, to see whether a store still sells it,
  // took most of a second before one name was looked at.
  test.each([['wide', {}], ['narrow', { CANONICAL_CATALOG_NARROW_RANK: 'enabled', CANONICAL_CATALOG_FORM_AGREEMENT: 'enabled' }]])('on: details and store listings are read only for items whose name answers (%s rank)', async (_name, extra) => {
    await boot('on', extra);
    await search(EXTRA[0]);
    const plan = (await db.query(`EXPLAIN (VERBOSE, FORMAT JSON) ${statement().sql}`, statement().params)).rows[0]['QUERY PLAN'][0].Plan;
    const under = (node) => [node, ...(node.Plans || []).flatMap(under)];
    const scans = (node) => under(node).filter((n) => n['Relation Name'] === 'catalog_products');
    const named = (alias) => under(plan).filter((n) => n.Alias === alias);
    // The smallest step that has both the brand's items and their names: nothing in it asks whether a store still sells one.
    const items = under(plan).filter((n) => under(n).some((x) => x.Alias === 'cn') && scans(n).length).pop();
    expect(items).toBeTruthy();
    expect(JSON.stringify(items)).not.toMatch(/source_unavailable/);
    expect(named('cn')[0].Filter).toMatch(/closest_name_rank IS NOT NULL/);
    // The details are unpacked once, for a name that answers, and the store question is asked of that copy.
    expect(named('pp').length).toBe(1);
    expect(JSON.stringify(named('pp')[0].Plans)).toMatch(/CASE WHEN \(cn\.closest_name_rank IS NOT NULL\) THEN jsonb_path_query_first\(p\w*\.product_payload/);
    expect(named('pp')[0].Filter).toMatch(/source_unavailable/);
    // The gift-set mark, and the points for the kind of product named, read that copy too.
    expect(statement().sql.match(/\w+\.product_payload->>'product_family'/g)).toEqual(Array(extra.CANONICAL_CATALOG_FORM_AGREEMENT ? 2 : 1).fill("pp.product_payload->>'product_family'"));
  });

  // Another brand's store listings are 25 KB each. Asking every item of the brand what currency its listing states, before
  // looking at a name, opened 692 of them to answer with nothing.
  test.each([['wide', {}], ['narrow', { CANONICAL_CATALOG_NARROW_RANK: 'enabled' }]])('on: a store listing is opened once for an item that answers, however many offers it has, and never for another (%s rank)', async (_name, extra) => {
    const item = (id, title) => ({ id: `m_${id}`, brand: 'Quillora', title, category: `${FACE}/concealer`, type: 'Concealer' });
    const items = [item('one', 'Stretch Feather Concealer'), ...Array.from({ length: 30 }, (_, i) => ({ ...item(`other_${i}`, `Plain Item ${i}`), type: 'Mist' }))];
    await insertItems(db, items);
    try {
      await db.query(`INSERT INTO external_product_seeds(external_product_id, attached_product_key, market, status, price_currency, seed_data)
        SELECT product_key, product_key, 'US', 'active', 'USD', '{"snapshot": {"price_currency": "USD"}}' FROM catalog_products WHERE product_key LIKE 'm\\_%'`);
      await db.query("UPDATE catalog_offers SET source_system = 'external_product_seeds_mirror_v1' WHERE offer_id LIKE 'm\\_%'");
      await db.query(`INSERT INTO catalog_offers(offer_id, sku_key, merchant_effective_price, currency, availability, source_system, market)
        SELECT o.offer_id || '~' || n, o.sku_key, 20 + n, 'USD', 'in_stock', o.source_system, o.market FROM catalog_offers o, generate_series(1, 5) n WHERE o.offer_id LIKE 'm\\_%'`);
      await db.query('ANALYZE');
      await boot('on', extra);
      await search(EXTRA[0]);
      const answered = await statementKeys();
      expect(answered).toContain('m_one');
      expect(answered.length).toBeLessThan(6); // fewer than the offers of one item, and far fewer than the brand's items
      const plan = (await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement().sql}`, statement().params)).rows[0]['QUERY PLAN'][0].Plan;
      const under = (node) => [node, ...(node.Plans || []).flatMap(under)];
      const asked = under(plan).filter((n) => /^eps_own/.test(n.Alias || '')).map((n) => n['Actual Loops']).filter(Boolean);
      expect(asked.length).toBe(2); // to answer, and to pick the offer shown
      for (const times of asked) expect(times).toBeLessThanOrEqual(answered.length);
    } finally {
      await db.query("DELETE FROM external_product_seeds WHERE external_product_id LIKE 'm\\_%'");
      await db.query("DELETE FROM catalog_offers WHERE offer_id LIKE 'm\\_%'");
      await removeItems(db, items);
    }
  });

  test('on: an offer copied from a store listing still counts only in the currency that listing states', async () => {
    const seed = (column, page, status = 'active') => ({ column, page, status });
    const listings = { both: [seed('USD', 'USD')], lower: [seed(' usd ', 'usd')], page_only: [seed(null, 'USD')], column_only: [seed('USD', null)],
      two: [seed('USD', 'USD'), seed('USD', 'USD')],
      other: [seed('EUR', 'EUR')], disagree: [seed('USD', 'EUR')], none_stated: [seed(null, null)], retired: [seed('USD', 'USD', 'retired')], no_listing: [],
      one_of_two: [seed('USD', 'USD'), seed('EUR', 'EUR')] };
    const items = Object.keys(listings).map((id) => ({ id: `s_${id}`, brand: 'Quillora', title: 'Stretch Feather Concealer', category: `${FACE}/concealer`, type: 'Concealer' }));
    await insertItems(db, items);
    try {
      await db.query("UPDATE catalog_offers SET source_system = 'variant_offer_projection_v1' WHERE offer_id LIKE 's\\_%'");
      for (const [id, seeds] of Object.entries(listings)) for (const { column, page, status } of seeds) {
        await db.query(`INSERT INTO external_product_seeds(external_product_id, attached_product_key, market, status, price_currency, seed_data)
          VALUES ($1, $1, 'US', $2, $3, $4::jsonb)`, [`s_${id}`, status, column, JSON.stringify({ snapshot: page ? { price_currency: page } : {} })]);
      }
      await boot('on');
      await search(EXTRA[0]);
      const shown = ['s_both', 's_column_only', 's_lower', 's_page_only', 's_two'];
      expect((await statementKeys()).filter((id) => id.startsWith('s_')).sort()).toEqual(shown);
      // The offer shown obeys the same rule: a dearer one of our own is taken over a cheaper one whose listing says EUR.
      await db.query(`INSERT INTO catalog_offers(offer_id, sku_key, merchant_effective_price, currency, availability, source_system, market) VALUES ('s_own', 's_other', 90, 'USD', 'in_stock', 'store', 'US')`);
      const rows = (await db.query(statement().sql, statement().params)).rows.filter((row) => row.product_key === 's_other');
      expect(rows.map((row) => row.offer_id)).toEqual(['s_own']);
    } finally {
      await db.query("DELETE FROM external_product_seeds WHERE external_product_id LIKE 's\\_%'");
      await db.query("DELETE FROM catalog_offers WHERE offer_id LIKE 's\\_%'");
      await removeItems(db, items);
    }
  });

  test('on: a gift set known only from its details still leaves room for the item it ties with', async () => {
    const title = 'Aurelia Velvet Concealer';
    const sets = Array.from({ length: 260 }, (_, i) => ({ id: `a_set_${String(i).padStart(3, '0')}`, brand: 'Quillora', title, category: `${FACE}/concealer`, type: 'Concealer' }));
    const single = { id: 'z_single', brand: 'Quillora', title, category: `${FACE}/concealer`, type: 'Concealer' };
    await insertItems(db, [...sets, single]);
    try {
      const found = async () => {
        await boot('on');
        await search('Quillora aurelia velvet concealer that will not crease', 10);
        return (await statementKeys()).includes('z_single');
      };
      expect(await found()).toBe(false); // 260 equal items, and a limit that cuts the last
      await db.query(`UPDATE catalog_products SET product_payload = '{"product_family": "set_or_collection"}' WHERE product_key LIKE 'a_set_%'`);
      expect(await found()).toBe(true);
    } finally { await removeItems(db, [...sets, single]); }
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
