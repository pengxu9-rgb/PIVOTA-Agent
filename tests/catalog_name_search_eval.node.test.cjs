'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  DEFAULT_STEP6_BASELINE,
  createInMemoryQueryWithBudget,
  createReadOnlyQueryWrapper,
  countConnectedStoreOrderingViolations,
  countDuplicatePageViolations,
  countMarketCurrencyViolations,
  evaluateStep6ReplacementRule,
  runCatalogNameSearchEval,
} = require('../src/services/catalogNameSearchEval');
const { searchCatalogByName, parseNameSearchQuery } = require('../src/services/catalogNameSearch');

const REPO_ROOT = path.join(__dirname, '..');
const FIXTURE_PATH = path.join(REPO_ROOT, 'tests/fixtures/catalog_name_search_eval_v1.json');
const CLI_PATH = path.join(REPO_ROOT, 'scripts/eval_catalog_name_search.cjs');
const FIXTURE = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

test('fixture matches §E.5 suite counts, vertical balance, seed-only minimum, and ADR-009 hygiene', () => {
  assert.equal(FIXTURE.schema_version, 'catalog_name_search_eval_v1');
  assert.equal(FIXTURE.suites.unseen_100.length, 100);
  assert.equal(FIXTURE.suites.unseen_100.filter((q) => q.vertical === 'beauty').length, 50);
  assert.equal(FIXTURE.suites.unseen_100.filter((q) => q.vertical === 'non_beauty').length, 50);

  assert.equal(FIXTURE.suites.exact_beauty_64.length, 64);
  const beautySeedOnly = FIXTURE.suites.exact_beauty_64.filter((q) => q.seed_only === true);
  assert.ok(beautySeedOnly.length >= 8, `expected >= 8 seed-only beauty exact queries, got ${beautySeedOnly.length}`);

  // Every seed-only exact query must genuinely exist ONLY in unlinked external_product_seeds.
  const catalogSourceIds = new Set(FIXTURE.corpus.catalog_products.map((p) => p.source_product_id));
  const catalogKeys = new Set(FIXTURE.corpus.catalog_products.map((p) => p.product_key));
  const seedsById = new Map(FIXTURE.corpus.external_product_seeds.map((s) => [s.external_product_id, s]));
  for (const q of beautySeedOnly) {
    const id = q.expected_exact_ids[0];
    const seed = seedsById.get(id);
    assert.ok(seed, `seed-only query ${q.id} missing seed row ${id}`);
    assert.equal(seed.attached_product_key, null);
    assert.equal(catalogSourceIds.has(id), false);
    assert.equal(catalogKeys.has(id), false);
  }

  assert.equal(FIXTURE.suites.exact_non_beauty_45.length, 45);

  // Confirm no fixture row mints the legacy sentinel merchant bucket.
  const sentinel = ['external', 'seed'].join('_');
  for (const p of FIXTURE.corpus.catalog_products) {
    assert.notEqual(p.merchant_id, sentinel, `catalog row ${p.product_key} must not use sentinel merchant_id`);
  }
  for (const s of FIXTURE.corpus.external_product_seeds) {
    assert.notEqual(s.merchant_id, sentinel, `seed row ${s.external_product_id} must not use sentinel merchant_id`);
  }
});

test('full offline evaluation clears all suites with 0 trap/retinoid leaks and 0 ordering/dedup/currency violations', async () => {
  const report = await runCatalogNameSearchEval({ fixture: FIXTURE, suite: 'all' });
  assert.equal(report.mode, 'offline_fixture');
  assert.equal(report.thresholds.passed, true);

  const unseen = report.suites.unseen_100;
  assert.equal(unseen.searches_total, 100);
  assert.equal(unseen.searches_with_3plus_right, 100);
  assert.equal(unseen.empty_pages, 0);
  assert.ok(unseen.wrong_share <= 0.05, `expected unseen_100 wrong_share <= 0.05, got ${unseen.wrong_share}`);
  assert.equal(unseen.by_vertical.beauty.searches_total, 50);
  assert.equal(unseen.by_vertical.non_beauty.searches_total, 50);
  assert.equal(unseen.by_vertical.non_beauty.wrong_share, 0);
  assert.equal(unseen.trap_leak_count, 0);
  assert.equal(unseen.description_trap_leaks, 0);
  assert.equal(unseen.retinoid_exclusion_leaks, 0);
  assert.equal(unseen.accessory_trap_leaks, 0);
  assert.equal(unseen.negated_title_trap_leaks, 0);
  assert.equal(unseen.connected_store_ordering_violations, 0);
  assert.equal(unseen.duplicate_page_violations, 0);
  assert.equal(unseen.market_currency_violations, 0);
  assert.equal(unseen.degraded_queries, 0);
  assert.equal(report.thresholds.suites.unseen_100.step6.passed, true);

  const exactBeauty = report.suites.exact_beauty_64;
  assert.equal(exactBeauty.searches_total, 64);
  assert.equal(exactBeauty.exact_top1_hits, 64);
  assert.equal(exactBeauty.exact_top3_hits, 64);
  assert.equal(exactBeauty.wrong_share, 0);
  assert.ok(exactBeauty.seed_only_exact_total >= 8);
  assert.equal(exactBeauty.seed_only_exact_top1_hits, exactBeauty.seed_only_exact_total);
  assert.equal(exactBeauty.seed_only_exact_top3_hits, exactBeauty.seed_only_exact_total);
  assert.equal(exactBeauty.connected_store_ordering_violations, 0);
  assert.equal(exactBeauty.duplicate_page_violations, 0);
  assert.equal(exactBeauty.market_currency_violations, 0);

  const exactNonBeauty = report.suites.exact_non_beauty_45;
  assert.equal(exactNonBeauty.searches_total, 45);
  assert.equal(exactNonBeauty.exact_top1_hits, 45);
  assert.equal(exactNonBeauty.exact_top3_hits, 45);
  assert.equal(exactNonBeauty.wrong_share, 0);
  assert.equal(exactNonBeauty.connected_store_ordering_violations, 0);
  assert.equal(exactNonBeauty.duplicate_page_violations, 0);
  assert.equal(exactNonBeauty.market_currency_violations, 0);
});

test('in-memory SQL simulator genuinely exercises traps, dedup, SG partition isolation, and negative controls', async () => {
  const qfn = createInMemoryQueryWithBudget(FIXTURE.corpus);

  const sunscreen = await searchCatalogByName({ query: 'sunscreen without white cast', market: 'US' }, { queryWithBudget: qfn });
  assert.ok(sunscreen.metadata.name_search.excluded_count >= 3);
  assert.ok(sunscreen.metadata.name_search.deduped_count >= 1);
  assert.equal(sunscreen.products.some((p) => p.product_id.startsWith('pk_ctrl_')), false);
  assert.equal(sunscreen.products.some((p) => p.product_id.startsWith('ep_ctrl_')), false);

  const noRetinol = await searchCatalogByName({ query: 'moisturizer without retinol', market: 'US' }, { queryWithBudget: qfn });
  assert.ok(noRetinol.metadata.name_search.excluded_count >= 1);
  assert.ok(noRetinol.metadata.name_search.excluded_ingredient_count >= 3);
  assert.ok(noRetinol.products.some((p) => p.title === 'Retinol-Free Daily Moisturizer'));
  assert.ok(noRetinol.products.some((p) => p.title === 'Bakuchiol Retinol Alternative Moisturizer'));

  const shampoo = await searchCatalogByName({ query: 'repair shampoo', market: 'US' }, { queryWithBudget: qfn });
  assert.equal(shampoo.products.some((p) => p.product_id === 'pk_ctrl_demo_rig'), false);

  const ceramide = await searchCatalogByName({ query: 'ceramide moisturizer', market: 'US' }, { queryWithBudget: qfn });
  assert.equal(ceramide.products.some((p) => p.title.includes('Suppressed')), false);

  const sgSun = await searchCatalogByName({ query: 'hydrating sunscreen', market: 'SG' }, { queryWithBudget: qfn });
  assert.ok(sgSun.products.length >= 3);
  assert.ok(sgSun.products.every((p) => p.currency === 'SGD'));
  // Includes the SGD unlinked seed filed under the US serving partition.
  assert.ok(sgSun.products.some((p) => p.source === 'external_seed' && p.source_table === 'external_product_seeds' && p.currency === 'SGD'));
});

test('connected-store ordering violation detector catches inverted ties (guard-of-the-guard)', async () => {
  const miniFixture = {
    schema_version: 'mini',
    corpus: {},
    suites: {
      unseen_100: [
        {
          id: 'inv_1',
          vertical: 'beauty',
          query: 'repair shampoo',
          market: 'US',
          relevant_ids: ['pk_conn', 'pk_ext'],
        },
      ],
    },
  };
  const invertedQueryFn = async (sql) => {
    if (sql.includes('FROM external_product_seeds eps')) return { rows: [] };
    return {
      rows: [
        {
          product_key: 'pk_conn',
          source_product_id: 'sp_conn',
          merchant_id: 'merch_conn_1',
          platform: 'shopify',
          catalog_track: 'internal_merchant',
          title: 'Bond Repair Shampoo',
          name_norm: 'bond repair shampoo',
          currency: 'USD',
          price: 20,
          availability: 'in_stock',
          canonical_url: 'https://conn.example/products/bond-repair-shampoo',
          source_table: 'catalog_products',
        },
        {
          product_key: 'pk_ext',
          source_product_id: 'sp_ext',
          merchant_id: 'merch_ext_1',
          platform: 'external_seed',
          catalog_track: 'external_referral',
          title: 'Damage Repair Shampoo',
          name_norm: 'damage repair shampoo',
          currency: 'USD',
          price: 22,
          availability: 'in_stock',
          canonical_url: 'https://ext.example/products/damage-repair-shampoo',
          source_table: 'catalog_products',
        },
      ],
    };
  };

  // Sanity: real searchCatalogByName sorts pk_ext before pk_conn -> 0 violations.
  const realReport = await runCatalogNameSearchEval({
    fixture: miniFixture,
    suite: 'unseen_100',
    queryWithBudget: invertedQueryFn,
  });
  assert.equal(realReport.suites.unseen_100.connected_store_ordering_violations, 0);

  // Guard-of-the-guard: directly pass an inverted tie, duplicate page, and mismatched currency.
  const parsed = parseNameSearchQuery('repair shampoo');
  const invertedCards = [
    {
      product_id: 'pk_conn',
      source_table: 'catalog_products',
      title: 'Bond Repair Shampoo',
      brand: 'A',
      catalog_track: 'internal_merchant',
      is_connected_store: true,
      product_url: 'https://www.dup.example/collections/all/products/shampoo?variant=1',
      currency: 'USD',
    },
    {
      product_id: 'pk_ext',
      source_table: 'catalog_products',
      title: 'Damage Repair Shampoo',
      brand: 'B',
      catalog_track: 'external_referral',
      is_connected_store: false,
      product_url: 'https://dup.example/products/shampoo',
      currency: 'SGD',
    },
  ];
  assert.equal(countConnectedStoreOrderingViolations(invertedCards, parsed), 1);
  assert.equal(countConnectedStoreOrderingViolations([...invertedCards].reverse(), parsed), 0);
  assert.equal(countDuplicatePageViolations(invertedCards), 1);
  assert.equal(countMarketCurrencyViolations(invertedCards, 'USD'), 1);

  // Confirm threshold catches Step 6 failures on tiny sub-suite.
  assert.equal(realReport.thresholds.passed, false);
});

test('evaluateStep6ReplacementRule enforces both standard (+0/+3pp) and high-recall (+10/+10pp) boundary math', () => {
  assert.deepEqual(DEFAULT_STEP6_BASELINE, {
    searchesTotal: 100,
    searchesWith3PlusRight: 49,
    wrongShare: 0.46,
  });

  // Exact standard arm boundary: 49 good, 0.49 wrong (0.46 + 0.03 IEEE-754 edge) -> PASS
  const stdEdgePass = evaluateStep6ReplacementRule({
    candidate: { searchesWith3PlusRight: 49, wrongShare: 0.49 },
  });
  assert.equal(stdEdgePass.passed, true);
  assert.equal(stdEdgePass.matched_arm, 'standard');

  // Just over standard wrong share: 49 good, 0.4901 wrong -> FAIL
  const stdWrongFail = evaluateStep6ReplacementRule({
    candidate: { searchesWith3PlusRight: 49, wrongShare: 0.4901 },
  });
  assert.equal(stdWrongFail.passed, false);
  assert.equal(stdWrongFail.matched_arm, null);

  // One short of baseline good: 48 good, 0.20 wrong -> FAIL
  const stdGoodFail = evaluateStep6ReplacementRule({
    candidate: { searchesWith3PlusRight: 48, wrongShare: 0.2 },
  });
  assert.equal(stdGoodFail.passed, false);

  // High-recall arm exact boundary: 59 good (49+10), 0.56 wrong (0.46+0.10) -> PASS
  const hrEdgePass = evaluateStep6ReplacementRule({
    candidate: { searchesWith3PlusRight: 59, wrongShare: 0.56 },
  });
  assert.equal(hrEdgePass.passed, true);
  assert.equal(hrEdgePass.matched_arm, 'high_recall');

  // High-recall arm missing 1 good search: 58 good, 0.55 wrong -> FAIL
  const hrGoodFail = evaluateStep6ReplacementRule({
    candidate: { searchesWith3PlusRight: 58, wrongShare: 0.55 },
  });
  assert.equal(hrGoodFail.passed, false);

  // High-recall arm over wrong cap: 65 good, 0.5601 wrong -> FAIL
  const hrWrongFail = evaluateStep6ReplacementRule({
    candidate: { searchesWith3PlusRight: 65, wrongShare: 0.5601 },
  });
  assert.equal(hrWrongFail.passed, false);

  // Real README historical candidates B, C, D all fail against A (49, 0.46).
  assert.equal(evaluateStep6ReplacementRule({ candidate: { searchesWith3PlusRight: 25, wrongShare: 0.67 } }).passed, false);
  assert.equal(evaluateStep6ReplacementRule({ candidate: { searchesWith3PlusRight: 41, wrongShare: 0.52 } }).passed, false);
  assert.equal(evaluateStep6ReplacementRule({ candidate: { searchesWith3PlusRight: 45, wrongShare: 0.63 } }).passed, false);

  // Snake_case inputs also supported; out-of-range wrongShare throws.
  const snakePass = evaluateStep6ReplacementRule({
    candidate: { searches_with_3plus_right: 52, wrong_share: 0.40 },
    baseline: { searches_with_3plus_right: 49, wrong_share: 0.46 },
  });
  assert.equal(snakePass.passed, true);
  assert.equal(snakePass.matched_arm, 'standard');
  assert.throws(() => evaluateStep6ReplacementRule({ candidate: { searchesWith3PlusRight: 50, wrongShare: 1.2 } }), RangeError);
});

test('createReadOnlyQueryWrapper refuses non-SELECT and mutating SQL', async () => {
  let called = 0;
  const wrapped = createReadOnlyQueryWrapper(async () => { called += 1; return { rows: [] }; });
  await wrapped('SELECT 1');
  await wrapped('WITH x AS (SELECT 1) SELECT * FROM x');
  assert.equal(called, 2);

  await assert.rejects(() => wrapped('DELETE FROM catalog_products'), /non-SELECT/);
  await assert.rejects(() => wrapped('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x'), /mutating keyword/);
  assert.equal(called, 2);
});

test('CLI --json output is byte-identical across runs and supports --suite filtering', () => {
  const raw1 = execFileSync(process.execPath, [CLI_PATH, '--json', '--assert-thresholds'], { encoding: 'utf8' });
  const raw2 = execFileSync(process.execPath, [CLI_PATH, '--json', '--assert-thresholds'], { encoding: 'utf8' });
  assert.equal(raw1, raw2);

  const parsed = JSON.parse(raw1);
  assert.equal(parsed.mode, 'offline_fixture');
  assert.equal(parsed.thresholds.passed, true);
  assert.equal(parsed.suites.unseen_100.searches_total, 100);
  assert.equal(parsed.suites.exact_beauty_64.searches_total, 64);
  assert.equal(parsed.suites.exact_non_beauty_45.searches_total, 45);

  const singleRaw = execFileSync(process.execPath, [CLI_PATH, '--json', '--suite', 'exact_beauty_64'], { encoding: 'utf8' });
  const single = JSON.parse(singleRaw);
  assert.deepEqual(Object.keys(single.suites), ['exact_beauty_64']);
  assert.equal(single.suites.exact_beauty_64.exact_top1_hits, 64);
});

test('seed simulation requires an actual currency predicate after the link checks', async () => {
  const run = createInMemoryQueryWithBudget(FIXTURE.corpus);
  const { seedCurrencySql } = require('../src/services/seedSearchOfferScope');
  const expr = seedCurrencySql('eps');
  let seed;
  await searchCatalogByName({ query: 'sunscreen', market: 'US', price_max: 60 }, {
    env: {}, queryWithBudget: async (sql, params) => {
      if (sql.includes('FROM external_product_seeds eps')) seed = { sql, params };
      return { rows: [] };
    },
  });
  const { sql, params } = seed;
  assert.ok((await run(sql, params)).rows.length > 0);
  const pos = sql.lastIndexOf(expr);
  assert.ok(pos > 0);
  const missing = sql.slice(0, pos) + 'NULL' + sql.slice(pos + expr.length);
  await assert.rejects(async () => run(missing, params), /missing required external_product_seeds SQL binds/);
});
