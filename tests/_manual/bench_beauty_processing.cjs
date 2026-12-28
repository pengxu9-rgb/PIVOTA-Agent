'use strict';

// Run with node tests/_manual/bench_beauty_processing.cjs. No searches,
// database or merchant calls. Wall times are indicative, never a CI gate.
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

function syntheticCandidates(count, descriptionLength) {
  return Array.from({ length: count }, (_, i) => ({
    product_id: 'item_' + i, merchant_id: 'store_' + i,
    title: 'Repair Shampoo ' + i, brand: 'Example' + i,
    category_path: 'beauty/haircare/', category: 'Shampoo', product_type: 'Shampoo',
    source: 'canonical_chain', image_url: 'https://example.test/' + i + '.jpg',
    url: 'https://example.test/products/' + i, price: 22, currency: 'USD',
    description: 'Hair care for damaged hair. '.repeat(Math.ceil(descriptionLength / 28)).slice(0, descriptionLength),
  }));
}

function inputs(debug, recallProducts, rawQuery = 'repair shampoo') {
  const { buildSearchQualityContract } = require('../../src/findProductsMulti/queryUnderstanding');
  const contract = buildSearchQualityContract({ rawQuery, market: 'US', allowContextBinding: false });
  const applied = debug.isBeautySearchQualityContractApplied(contract);
  const queryText = (applied && contract.effective_query) || rawQuery;
  const beautyIntent = debug.inferBeautyMainlineIntent(queryText);
  return {
    recallProducts, queryText, beautyIntent, normalizedQuery: beautyIntent.normalized,
    queryTokens: Array.from(new Set(debug.tokenizeSearchTextForMatch(beautyIntent.normalized))),
    searchQualityContractApplied: applied, searchQualityEnforced: applied,
    effectiveSearchQualityContract: debug.relaxSearchQualityContractForMultiFamilyBeautyIntent(contract, beautyIntent),
    safeLimit: 5,
  };
}

// The same two production helpers in their original order outside the pass.
function withoutReuse(debug, options) {
  const searchQualityTierCounts = debug.buildSearchQualityTierCounts(
    options.recallProducts,
    options.searchQualityContractApplied ? options.effectiveSearchQualityContract : null,
    options.queryText,
  );
  return { searchQualityTierCounts, ...debug.rankAndServeBeautyRecallProducts(options) };
}

if (require.main === module) {
  process.env.NODE_ENV = 'test';
  process.env.AURORA_BFF_USE_MOCK = 'true';
  process.env.SEARCH_BEAUTY_FEWER_LIMITS = '1';
  delete process.env.DATABASE_URL;
  require('../_support/netGuard.cjs');
  const d = require('../../src/server')._debug;
  const median = sample => Math.round(sample.sort((a, b) => a - b)[Math.floor(sample.length / 2)]);
  for (const descriptionLength of [128, 7000]) {
    const baseline = [], optimized = [];
    const options = inputs(d, syntheticCandidates(200, descriptionLength));
    let stats;
    for (let i = 0; i < 6; i += 1) {
      const answers = [];
      for (const reuse of i % 2 ? [true, false] : [false, true]) {
        const stages = [];
        const start = performance.now();
        const result = d.INVOKE_FPM_STAGE_CONTEXT.run(stages, () =>
          reuse ? d.processBeautyCandidates(options) : withoutReuse(d, options));
        if (i) (reuse ? optimized : baseline).push(performance.now() - start);
        assert.equal(result.servingEligibilityGate.products.length, 200);
        answers.push(JSON.stringify(result));
        if (reuse) stats = stages.beauty_processing;
      }
      assert.ok(answers[0] === answers[1], 'serialized ranking and counts changed');
    }
    console.log(JSON.stringify({
      candidates: 200, descriptionLength, pairedTrials: optimized.length,
      baselineMedianMs: median(baseline), optimizedMedianMs: median(optimized),
      textEntries: stats.text_entries, textHits: stats.text_hits, identical: true,
    }));
  }
}

module.exports = { syntheticCandidates, inputs, withoutReuse };
