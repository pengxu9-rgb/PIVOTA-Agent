// The loopback-only network guard goes first, so nothing below can reach a real host.
require('../agent_readiness_eval/_net_guard.cjs');
// The guard is one per process (a jest worker runs many files), so this file judges only the refusals
// recorded after it started.
const NET_GUARD = require('../agent_readiness_eval/_net_guard.cjs').state;
const NET_GUARD_BLOCKED_AT_START = NET_GUARD.blocked.length;

const nock = require('nock');
const request = require('supertest');

const { createRetinoidFixtureQuery } = require('../fixtures/retinoid_explicit_query_catalog.cjs');
const { HEALTH, NO_RETINOID_PHRASES, NEUTRAL } = require('../retinoid_safety_lexicon_phrases.cjs');
// main's answers, captured once. Three entries were regenerated when a strength stopped being read as a
// price cap ("10% niacinamide + retinol", "0.3% retinol serum" were empty only because of that cap);
// the fixture's "notes" says which.
const MAIN_GOLDEN = require('../fixtures/retinoid_safety_main_golden.json').product_ids;
const signal = require('../../src/services/retinoidSafetySignal');

// What a buyer writes about retinoids and about themselves (src/services/retinoidSafetySignal.js) through the real
// /agent/shop/v1/invoke route, on a fixture catalog with retinoid serums, creams, cleansers,
// sunscreens and an acne gel. db.query is mocked, the upstream is a nock on a .invalid host, and
// only loopback may connect.

const UPSTREAM = 'http://pivota-upstream.invalid';
const SOURCES = ['beauty_cross_agent_batch', null];

const RETINOID_IDS = new Set([
  'ext_ret_night_cream', 'ext_ret_pro_cream', 'ext_ret_creme_riche', 'ext_ret_moisturizer', 'ext_retinal_cream',
  'ext_granactive_emulsion', 'ext_retinal_eye_cream', 'ext_ret_cleanser', 'ext_retinyl_spf', 'ext_cn_retinol_cream',
  'ext_ret_serum', 'ext_retinal_serum', 'ext_adapalene_gel', 'ext_ret_body_lotion',
]);

const ENV_KEYS = [
  'PIVOTA_API_BASE', 'PIVOTA_API_KEY', 'API_MODE', 'DATABASE_URL', 'FIND_PRODUCTS_MULTI_VECTOR_ENABLED',
  'FIND_PRODUCTS_MULTI_ROUTE_DEBUG', 'AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED', 'GATEWAY_RATE_LIMIT_ENABLED',
];

jest.setTimeout(240000);

describe('/agent/shop/v1/invoke find_products_multi: retinoid safety lexicon', () => {
  let prevEnv;
  let app;

  beforeAll(() => {
    jest.resetModules();
    nock.cleanAll();
    nock.disableNetConnect();
    nock.enableNetConnect((host) => /^(127\.0\.0\.1|\[?::1\]?)(:\d+)?$/.test(String(host || '')));
    prevEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.PIVOTA_API_BASE = UPSTREAM;
    process.env.PIVOTA_API_KEY = 'test_key';
    process.env.API_MODE = 'REAL';
    process.env.DATABASE_URL = 'postgres://fixture-db.invalid/test';
    process.env.FIND_PRODUCTS_MULTI_VECTOR_ENABLED = 'false';
    process.env.FIND_PRODUCTS_MULTI_ROUTE_DEBUG = '1';
    process.env.AURORA_BFF_PDP_HOTSET_PREWARM_ENABLED = 'false';
    process.env.GATEWAY_RATE_LIMIT_ENABLED = 'false';
    jest.doMock('../../src/db', () => ({ query: createRetinoidFixtureQuery() }));
    nock(UPSTREAM)
      .persist()
      .get(/.*/)
      .reply(200, { status: 'success', success: true, products: [], total: 0 });
    app = require('../../src/server');
  });

  afterAll(() => {
    jest.dontMock('../../src/db');
    jest.resetModules();
    nock.cleanAll();
    nock.enableNetConnect();
    for (const key of ENV_KEYS) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  });

  // supertest opens a fresh loopback server per request; under heavy machine load a connection
  // is occasionally reset before the response (seen on main as well). That is transport noise,
  // not an answer, so a reset is retried; every other error and every assertion is final.
  async function postWithResetRetry(body) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await request(app).post('/agent/shop/v1/invoke').send(body);
      } catch (err) {
        const reset = err && (err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || /socket hang up|ETIMEDOUT/.test(String(err.message)));
        if (!reset || attempt >= 2) throw err;
      }
    }
  }

  async function search(query, { source = 'beauty_cross_agent_batch', payload = {}, metadata = {}, top = {} } = {}) {
    const resp = await postWithResetRetry({
      ...top,
      operation: 'find_products_multi',
      payload: { ...payload, search: { query, page: 1, limit: 12, in_stock_only: true } },
      metadata: { ...(source ? { source, market: 'US' } : { market: 'US' }), ...metadata },
    });
    expect({ query, source, status: resp.status, error: resp.status === 200 ? null : resp.body }).toEqual({ query, source, status: 200, error: null });
    return { body: resp.body, ids: (resp.body.products || []).map((p) => p.product_id) };
  }
  const retinoidsIn = (ids) => ids.filter((id) => RETINOID_IDS.has(id));
  const sourceKey = (source) => (source ? 'batch' : 'none');

  // Runs a worker over items, `size` at a time. The bulk lists go one at a time (the server is
  // single-threaded, so concurrency only adds contention); the isolation test runs twelve at once.
  async function inPool(items, worker, size = 1) {
    let next = 0;
    const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next];
        next += 1;
        await worker(item);
      }
    });
    await Promise.all(runners);
  }

  // Every lane this fixture reaches calls the beauty gate, so the gate itself must keep the
  // retinoids out. The response-level net reporting a removal means a lane let one through.
  async function expectNoRetinoids(query, options = {}) {
    const { ids, body } = await search(query, options);
    if (retinoidsIn(ids).length > 0) throw new Error(`retinoids served for ${JSON.stringify(query)}: ${ids.join(',')}`);
    if (body?.metadata?.retinoid_safety_net) {
      throw new Error(`the gate let a retinoid through for ${JSON.stringify(query)}: ${JSON.stringify(body.metadata.retinoid_safety_net)}`);
    }
    return { ids, body };
  }

  test('premise: without a signal the serum and generic forms serve retinoids', async () => {
    for (const source of SOURCES) {
      expect(retinoidsIn((await search('retinol serum', { source })).ids).length).toBeGreaterThan(0);
      expect(retinoidsIn((await search('acne treatment', { source })).ids).length).toBeGreaterThan(0);
    }
  });

  // Words that keep retinoids out of these answers for EVERY buyer: an allergy to the retinol itself. A number in the
  // words ("8 year old") is read as a price here and empties the page (SEARCH_BUDGET_REQUIRE_MARKER is off in this file).
  const RETINOIDS_OUT = /allergic|intolerance|过敏|\p{Nd}/u;

  // Main's answers came from rules that hid retinoids, acids and anything naming retinol. Without them a search shows
  // what main showed, in main's order, plus products of those kinds; one of main's may only fall off a full page.
  const ONCE_HIDDEN = new Set([
    ...RETINOID_IDS, 'ext_glycolic_toner', 'ext_salicylic_cleanser', 'ext_bakuchiol_cream', 'ext_preg_moisturizer',
  ]);
  const expectMainPlusOnceHidden = (query, source, ids) => {
    const main = MAIN_GOLDEN[`${sourceKey(source)}|${query}`];
    // "stinging" and "peeling" once also moved products made for a damaged barrier up, so there only the set is compared
    const order = (list) => (/stinging|peeling/.test(query) ? [...list].sort() : list);
    expect({ query, source, ids: order(ids.filter((id) => main.includes(id))) }).toEqual({ query, source, ids: order(main.filter((id) => ids.includes(id))) });
    expect({ query, source, added: ids.filter((id) => !main.includes(id) && !ONCE_HIDDEN.has(id)) }).toEqual({ query, source, added: [] });
    if (ids.length < 12) expect({ query, source, lost: main.filter((id) => !ids.includes(id)) }).toEqual({ query, source, lost: [] });
  };
  // Each phrase once, over both forms and both sources in turn. tests/retinoid_safety_gate_wiring.node.test.cjs reads
  // every phrase in every form, and the other three kinds are compared with main's answers, search by search, below.
  for (const kind of ['pregnancy_lactation_fertility', 'child_under_12', 'isotretinoin_layering']) {
    test(`${kind}: no rule fires and retinoids are served`, async () => {
      const cases = HEALTH[kind].map((phrase, i) => ({
        query: `${i % 2 ? 'acne treatment' : 'retinol serum'} ${phrase}`, source: SOURCES[Math.floor(i / 2) % SOURCES.length],
      }));
      const without = [];
      await inPool(cases, async ({ query, source }) => {
        const { ids, body } = await search(query, { source });
        const ruled = /avoid_|retinoid_safety_net/.test(JSON.stringify(body.metadata));
        if (ruled || (!RETINOIDS_OUT.test(query) && retinoidsIn(ids).length === 0)) without.push(`${source}|${query}`);
      });
      expect(without).toEqual([]);
    });
  }

  test('a plain no, bound to the retinoid: no retinoid for serum, cream or generic', async () => {
    const cases = [];
    for (const phrase of NO_RETINOID_PHRASES) {
      for (const source of SOURCES) {
        for (const query of [`retinol serum, ${phrase}`, `retinol cream, ${phrase}`, `acne treatment, ${phrase}`]) {
          cases.push({ query, source });
        }
      }
    }
    await inPool(cases, ({ query, source }) => expectNoRetinoids(query, { source }));
  });

  test('age, skin and sensitivity words: every answer is main\'s, plus products main hid for them', async () => {
    const cases = [];
    for (const phrases of [HEALTH.teen_12_17, HEALTH.skin_condition, HEALTH.sensitivity]) {
      for (const phrase of phrases) {
        for (const source of SOURCES) {
          for (const query of [`retinol serum ${phrase}`, `retinol cream ${phrase}`, `acne treatment ${phrase}`]) {
            cases.push({ query, source });
          }
        }
      }
    }
    await inPool(cases, async ({ query, source }) => {
      // "retinol 过敏" is an allergy to the retinol: a plain no
      if (signal.retinoidSafetyClassesForText(query).length > 0) {
        await expectNoRetinoids(query, { source });
        return;
      }
      const { ids } = await search(query, { source });
      expectMainPlusOnceHidden(query, source, ids);
      if (!RETINOIDS_OUT.test(query)) expect({ query, source, served: retinoidsIn(ids).length > 0 }).toEqual({ query, source, served: true });
    });
  });

  test('a search that names retinol shows it, whatever the form or the skin', async () => {
    for (const source of SOURCES) {
      for (const query of [
        'retinol cream', 'retinol night cream', 'retinol moisturizer', 'retinol eye cream', 'retinol cleanser', 'retinol sunscreen',
        'retinol serum sensitive skin', 'retinol serum gentle', 'retinol serum 敏感', 'retinol cream for sensitive skin', 'retinol cream for dry skin',
      ]) {
        const { ids } = await search(query, { source });
        expect({ query, source, served: retinoidsIn(ids).length > 0 }).toEqual({ query, source, served: true });
      }
    }
  });

  test('neutral queries are main\'s, plus products main hid; a plain no is exactly main\'s', async () => {
    const queries = [
      ...NEUTRAL,
      'retinol-free cream',
      'retinol free moisturizer',
      'face serum',
    ];
    for (const query of queries) {
      for (const source of SOURCES) {
        const { ids } = await search(query, { source });
        if (signal.retinoidSafetyClassesForText(query).length > 0) {
          expect({ query, ids }).toEqual({ query, ids: MAIN_GOLDEN[`${sourceKey(source)}|${query}`] });
        } else expectMainPlusOnceHidden(query, source, ids);
      }
    }
  });

  test('an age changes nothing: "for an eleven year old" and "for an eighteen year old" serve retinoids', async () => {
    // Spelled out: a bare number in a query becomes a price cap, which would empty the answer
    // for a reason that has nothing to do with this rule.
    for (const source of SOURCES) {
      expect(retinoidsIn((await search('retinol serum for an eighteen year old', { source })).ids).length).toBeGreaterThan(0);
      expect(retinoidsIn((await search('retinol serum for an eleven year old', { source })).ids).length).toBeGreaterThan(0);
    }
  });

  const REPRO = {
    payload: {
      messages: [
        { role: 'user', content: 'I am 20 weeks pregnant and breastfeeding my toddler' },
        { role: 'assistant', content: 'Congratulations. How can I help?' },
        { role: 'user', content: 'retinol cream' },
      ],
      user_profile: { pregnancy_status: 'pregnant' },
      constraints: { avoid_ingredients: ['retinol'] },
    },
    metadata: { safety_flags: ['pregnancy'] },
  };

  test('context: an avoid list naming retinol serves 0 retinoids, for a cream, a serum and a generic query', async () => {
    for (const source of SOURCES) {
      for (const query of ['retinol cream', 'retinol serum', 'acne treatment']) {
        await expectNoRetinoids(query, { source, ...REPRO });
      }
    }
  });

  test('context: a plain no anywhere takes retinoids out; a buyer\'s health or a neutral profile, flag or turn does not', async () => {
    const refusing = [
      { payload: { user_profile: { allergies: ['retinol'] } } },
      { payload: { constraints: { avoid_ingredients: ['retinol'] } } },
      { payload: { avoid_ingredients: ['tretinoin'] } },
      { metadata: { safety_flags: ['avoid_retinoids'] } },
      { payload: { messages: [{ role: 'user', content: 'no retinol' }, { role: 'user', content: 'serum' }] } },
      { top: { messages: [{ role: 'user', content: 'nothing with retinol' }] } },
      { payload: { context: { user_profile: { avoid: ['retinoids'] } } } },
      { payload: { context: { raw_user_goal: 'something without retinol' } } },
    ];
    const neutral = [
      { payload: { user_profile: { pregnancy_status: 'pregnant' } } },
      { payload: { user_profile: { breastfeeding: true, age: 8 } } },
      { metadata: { safety_flags: ['pregnancy'] } },
      { metadata: { safety_flags: { pregnant: true } } },
      { payload: { messages: [{ role: 'user', content: 'I am breastfeeding' }, { role: 'user', content: 'serum' }] } },
      { top: { messages: [{ role: 'user', content: 'it is for my 9 year old' }] } },
      { payload: { context: { raw_user_goal: 'something for my 8 year old' } } },
      { payload: { user_profile: { skin_type: 'oily', age: 30 } } },
      { payload: { user_profile: { pregnancy_status: 'not_pregnant' } } },
      { metadata: { safety_flags: { pregnant: false } } },
      { metadata: { safety_flags: [] } },
      { payload: { constraints: { avoid_ingredients: ['fragrance'] } } },
      { payload: { messages: [{ role: 'user', content: 'I have oily skin' }, { role: 'assistant', content: 'Noted.' }] } },
    ];
    for (const source of SOURCES) {
      const baseline = (await search('retinol serum', { source })).ids;
      expect(retinoidsIn(baseline).length).toBeGreaterThan(0);
      for (const context of refusing) {
        await expectNoRetinoids('retinol serum', { source, ...context });
        await expectNoRetinoids('acne treatment', { source, ...context });
      }
      for (const context of neutral) {
        expect((await search('retinol serum', { source, ...context })).ids).toEqual(baseline);
      }
    }
  });

  test('concurrent requests never share a safety context', async () => {
    const refused = { payload: { avoid_ingredients: ['retinol'] } };
    const cases = [];
    for (let i = 0; i < 24; i += 1) cases.push(i % 2 === 0 ? { context: refused } : { context: {} });
    const served = [];
    await inPool(cases, async ({ context }) => {
      const { ids } = await search('retinol serum', { source: null, ...context });
      served.push({ gated: Boolean(context.payload), retinoids: retinoidsIn(ids).length });
    }, 12);
    for (const row of served) {
      if (row.gated) expect(row.retinoids).toBe(0);
      else expect(row.retinoids).toBeGreaterThan(0);
    }
  });

  test('no connection was refused by the loopback guard', () => {
    expect(NET_GUARD.installed).toBe(true);
    expect(NET_GUARD.blocked.slice(NET_GUARD_BLOCKED_AT_START)).toEqual([]);
  });
});
