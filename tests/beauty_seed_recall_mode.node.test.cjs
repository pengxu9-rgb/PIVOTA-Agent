'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  MODES,
  readBeautySeedRecallMode,
  executeBeautyPrimaryAndSeedRecall,
} = require('../src/services/beautySeedRecallMode');

test('readBeautySeedRecallMode defaults to parallel on unset or unknown values', () => {
  assert.equal(readBeautySeedRecallMode({}), MODES.PARALLEL);
  assert.equal(readBeautySeedRecallMode({ FPM_BEAUTY_SEED_RECALL_MODE: '' }), MODES.PARALLEL);
  assert.equal(readBeautySeedRecallMode({ FPM_BEAUTY_SEED_RECALL_MODE: 'bogus' }), MODES.PARALLEL);
  assert.equal(readBeautySeedRecallMode({ FPM_BEAUTY_SEED_RECALL_MODE: 'FALLBACK_ONLY' }), MODES.FALLBACK_ONLY);
  assert.equal(readBeautySeedRecallMode({ FPM_BEAUTY_SEED_RECALL_MODE: 'fallback' }), MODES.FALLBACK_ONLY);
  assert.equal(readBeautySeedRecallMode({ FPM_BEAUTY_SEED_RECALL_MODE: 'OFF' }), MODES.OFF);
});

test('parallel mode launches seed read immediately alongside canonical read', async () => {
  const order = [];
  let t = 1000;
  const now = () => t;

  const canonicalRowsPromise = new Promise((resolve) => {
    order.push('canonical_started');
    setTimeout(() => {
      t = 1040;
      order.push('canonical_done');
      resolve({ rows: [{ id: 'c1' }], duration_ms: 40, error: null });
    }, 5);
  });

  const result = await executeBeautyPrimaryAndSeedRecall({
    mode: MODES.PARALLEL,
    canonicalRowsPromise,
    now,
    runSeedRead: async () => {
      order.push('seed_started');
      t = 1095;
      return { rawProducts: [{ id: 's1' }], timedOutToolScopes: ['*'] };
    },
  });

  assert.equal(order[0], 'canonical_started');
  assert.equal(order[1], 'seed_started');
  assert.equal(result.seedSkipped, null);
  assert.equal(result.creatorScopedRows.rawProducts.length, 1);
  assert.deepEqual(result.creatorScopedRows.timedOutToolScopes, ['*']);
  assert.equal(result.seedElapsed, 95);
});

test('fallback_only mode skips seed read completely when canonical returns enough rows without timeout', async () => {
  let seedCalls = 0;
  const result = await executeBeautyPrimaryAndSeedRecall({
    mode: MODES.FALLBACK_ONLY,
    minCanonicalRows: 2,
    canonicalRowsPromise: Promise.resolve({
      rows: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }],
      duration_ms: 25,
      error: null,
    }),
    runSeedRead: async () => {
      seedCalls += 1;
      return { rawProducts: [{ id: 's1' }], timedOutToolScopes: ['*'] };
    },
  });

  assert.equal(seedCalls, 0);
  assert.equal(result.seedSkipped, 'canonical_sufficient');
  assert.equal(result.seedElapsed, 0);
  assert.deepEqual(result.creatorScopedRows, { rawProducts: [], timedOutToolScopes: [] });
});

test('fallback_only mode runs seed read sequentially when canonical times out or underfills minCanonicalRows', async () => {
  let seedCalls = 0;
  let clock = 500;
  const underfilled = await executeBeautyPrimaryAndSeedRecall({
    mode: MODES.FALLBACK_ONLY,
    minCanonicalRows: 5,
    now: () => clock,
    canonicalRowsPromise: Promise.resolve({ rows: [{ id: 'c1' }], duration_ms: 20, error: null }),
    runSeedRead: async () => {
      seedCalls += 1;
      clock = 570;
      return { rawProducts: [{ id: 's1' }], timedOutToolScopes: [] };
    },
  });

  assert.equal(seedCalls, 1);
  assert.equal(underfilled.seedSkipped, null);
  assert.equal(underfilled.seedElapsed, 70);
  assert.equal(underfilled.creatorScopedRows.rawProducts.length, 1);

  const timedOutCanonical = await executeBeautyPrimaryAndSeedRecall({
    mode: MODES.FALLBACK_ONLY,
    minCanonicalRows: 1,
    canonicalRowsPromise: Promise.resolve({ rows: [{ id: 'c1' }], timeout: true, duration_ms: 1200 }),
    runSeedRead: async () => {
      seedCalls += 1;
      return { rawProducts: [{ id: 's2' }], timedOutToolScopes: [] };
    },
  });

  assert.equal(seedCalls, 2);
  assert.equal(timedOutCanonical.creatorScopedRows.rawProducts[0].id, 's2');
});

test('off mode never invokes seed read even when canonical returns zero rows', async () => {
  let seedCalls = 0;
  const result = await executeBeautyPrimaryAndSeedRecall({
    mode: MODES.OFF,
    canonicalRowsPromise: Promise.resolve({ rows: [], duration_ms: 12, error: null }),
    runSeedRead: async () => {
      seedCalls += 1;
      return { rawProducts: [{ id: 's1' }], timedOutToolScopes: [] };
    },
  });

  assert.equal(seedCalls, 0);
  assert.equal(result.seedSkipped, 'mode_off');
  assert.equal(result.seedElapsed, 0);
  assert.deepEqual(result.creatorScopedRows, { rawProducts: [], timedOutToolScopes: [] });
});
