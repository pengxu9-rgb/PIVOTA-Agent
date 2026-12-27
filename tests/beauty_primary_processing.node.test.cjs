'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { syntheticCandidates, inputs, withoutReuse } = require('./_manual/bench_beauty_processing.cjs');

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', SERVE_LIVE_MERCHANT_PRICE: 'false',
  PIVOT_BEAUTY_DIRECT_INDEXED_RECALL_ENABLED: 'true', PIVOT_BEAUTY_LEGACY_TOOL_SCOPE_RECALL_ENABLED: 'false',
  PIVOT_BEAUTY_PARALLEL_SCOPE_RECALL_ENABLED: 'true', SEARCH_NAMED_KIND: '0', SEARCH_BEAUTY_FEWER_LIMITS: '1',
});
delete process.env.DATABASE_URL;
const failures = [];
const query = async () => {
  const code = failures.shift();
  if (code) throw Object.assign(new Error('fixture-private-text'), { code });
  return { rows: [] };
};
Object.assign(require('../src/db'), { query, queryWithBudget: query, withClient: undefined });
let emptyCanonical = false;
require('../src/services/canonicalCatalogSearch').fetchCanonicalChainRows = async () => emptyCanonical ? [] : [{
  product_title: 'Repair Shampoo', source_product_id: 'fixture-private-product',
  product_key: 'fixture-private-key', merchant_id: 'fixture-private-store',
  category_path: 'beauty/haircare/shampoo', currency: 'USD', price: 22,
}];
const d = require('../src/server')._debug;
const context = d.INVOKE_FPM_STAGE_CONTEXT;

test('per-pass text reuse preserves serialized scores, rejections, serving order and quality counts', () => {
  const sample = require('./acceptance/fixtures/serving_rows_2026_09_16.json').rows;
  for (const q of ['repair shampoo', 'gel cleanser', 'spf 50', 'MAC lipstick', '保湿面霜']) {
    const rows = [...sample.slice(0, 80), ...syntheticCandidates(12, 4000)];
    const options = inputs(d, rows, q);
    const stages = [];
    const expected = withoutReuse(d, structuredClone(options));
    const actual = context.run(stages, () => d.processBeautyCandidates(options));
    assert.ok(JSON.stringify(actual) === JSON.stringify(expected), 'ranking or quality counts changed');
    assert.ok(stages.beauty_processing.text_hits > 0);
    assert.equal(stages.beauty_processing.ranked, actual.rankedScored.length);
    assert.equal(stages.beauty_processing.eligible, actual.servingEligibilityGate.products.length);
    assert.equal(stages.length, 0, 'nested timings must not inflate additive stages');
  }
});

test('text reuse checks all inputs, is bounded, and cannot leak across passes', () => {
  const first = [], second = [];
  const product = { title: 'Example', description: 'OLD' };
  const build = d.buildFallbackCandidateText;
  context.run(first, () => d.withBeautyPassText(() => {
    assert.equal(build(product), 'example old');
    assert.equal(build(product), 'example old');
    product.description = 'New';
    assert.equal(build(product), 'example new');
    product.title = 'Edited';
    assert.equal(build(product), 'edited new');
    for (let i = 0; i < 1100; i++) build({ title: String(i) });
    assert.equal(build({ description: 'X'.repeat(40000) }), 'x'.repeat(40000));
  }));
  assert.deepEqual(first.beauty_processing, { text_entries: 1024, text_hits: 1 });
  context.run(second, () => d.withBeautyPassText(() => assert.equal(build(product), 'edited new')));
  assert.deepEqual(second.beauty_processing, { text_entries: 1, text_hits: 0 });
  const large = [];
  context.run(large, () => d.withBeautyPassText(() => {
    for (let i = 0; i < 50; i++) build({ title: String(i).padEnd(32768, 'X') });
  }));
  assert.deepEqual(large.beauty_processing, { text_entries: 32, text_hits: 0 });
});

test('beauty processing records bounded numbers only and leaves partial and failed reads distinct', async t => {
  process.env.DATABASE_URL = 'postgres://fixture.invalid';
  t.after(() => { delete process.env.DATABASE_URL; });
  const search = { query: 'repair shampoo', market: 'US', page_size: 5 };
  const stages = [];
  failures.push('DB_BUDGET_ACQUIRE_TIMEOUT', 'DB_BUDGET_QUERY_TIMEOUT', null);
  const response = await context.run(stages, () => d.searchBeautyExternalSeedProductsMainline({ search }));
  const costs = stages.beauty_processing;
  assert.equal(response.metadata.primary_recall_degraded, true);
  assert.equal(stages.recall.seed_partial, true);
  assert.equal(stages.recall.canonical_timeout, false);
  assert.equal(costs.seed_scopes, 3);
  assert.equal(costs.seed_timeouts, 2);
  assert.equal(costs.seed_acquire_timeouts, 1);
  assert.equal(costs.seed_query_timeouts, 1);
  assert.equal(costs.passes, 1);
  assert.equal(costs.candidates, 1);
  assert.equal(stages.length, 0);
  for (const stage of ['prepare', 'reads', 'map', 'merge', 'quality', 'score', 'display', 'page', 'price']) {
    assert.ok(Object.hasOwn(costs, stage + '_ms'), stage);
  }
  assert.ok(Object.values(costs).every(v => Number.isInteger(v) && v >= 0 && v <= 60000));
  assert.doesNotMatch(JSON.stringify(costs), /fixture|shampoo|repair|shopping_agents/i);
  assert.equal(JSON.stringify(response).includes('beauty_processing'), false);
  const failed = [];
  failures.push('57014', '57014', '57014');
  await assert.rejects(context.run(failed, () => d.searchBeautyExternalSeedProductsMainline({ search })), { code: '57014' });
  assert.equal(failed.beauty_processing.seed_cancellations, 3);
  assert.equal(failed.beauty_processing.seed_timeouts, 3);
  assert.equal(failed.beauty_processing.read_failures, 1);
  assert.ok(Number.isInteger(failed.beauty_processing.reads_ms));
});

test('a partial seed timeout and zero candidates preserve the primary error and identify the timed out operation', async t => {
  process.env.DATABASE_URL = 'postgres://fixture.invalid';
  emptyCanonical = true;
  t.after(() => {
    delete process.env.DATABASE_URL;
    emptyCanonical = false;
    failures.length = 0;
  });
  const search = { query: 'unscented deodorant stick', in_stock_only: true, market: 'US', page_size: 5 };
  for (const [code, expected] of [
    ['DB_BUDGET_ACQUIRE_TIMEOUT', [1, 0, 0]],
    ['DB_BUDGET_QUERY_TIMEOUT', [0, 1, 0]],
    ['57014', [0, 0, 1]],
  ]) {
    const stages = [];
    failures.push(code, null, null);
    await assert.rejects(context.run(stages, () => d.searchBeautyExternalSeedProductsMainline({ search })),
      { code: '57014', message: 'beauty_primary_recall_timed_out_with_no_rows' });
    assert.equal(stages.recall.seed_partial, true);
    assert.equal(stages.recall.canonical_timeout, false);
    const costs = stages.beauty_processing;
    assert.equal(costs.candidates, 0);
    assert.equal(costs.seed_scopes, 3);
    assert.equal(costs.seed_timeouts, 1);
    assert.deepEqual([costs.seed_acquire_timeouts, costs.seed_query_timeouts, costs.seed_cancellations], expected);
    assert.doesNotMatch(JSON.stringify(costs), /fixture|deodorant|unscented/i);
  }
});
