'use strict';

/**
 * Controls how `searchBeautyExternalSeedProductsMainline` schedules the secondary
 * `external_product_seeds` SQL read alongside `canonical_chain` (`fetchCanonicalChainRows`).
 *
 * Production gateway instances run with `DB_POOL_MAX=6` (bounded by Cloud SQL max_connections=300),
 * while `parallel` (the historical default) opens 3-5 concurrent Postgres clients per beauty search
 * (`canonical_chain` + optional `named_kind` + 2-3 `external_product_seeds` tool-scope queries).
 * Because every attached servable seed is already mirrored into `catalog_products`, the parallel
 * seed branch timed out on ~42% of searches while contributing <1% of rows.
 *
 * Modes (`FPM_BEAUTY_SEED_RECALL_MODE`):
 *   - `parallel` (default): byte-identical overlap with `Promise.all([seedRead, canonicalRowsPromise])`.
 *   - `fallback_only`: awaits `canonicalRowsPromise` first (1 client instead of 3-5) and only runs
 *     `seedRead` when `canonicalResult.timeout === true` or canonical returned fewer than
 *     `minCanonicalRows` rows.
 *   - `off`: skips `queryBeautyExternalSeedRowsFast` completely (0 extra DB connections, 0 ms wait).
 */

const FLAG = 'FPM_BEAUTY_SEED_RECALL_MODE';

const MODES = Object.freeze({
  PARALLEL: 'parallel',
  FALLBACK_ONLY: 'fallback_only',
  OFF: 'off',
});

function emptySeedResult() {
  return { rawProducts: [], timedOutToolScopes: [] };
}

function readBeautySeedRecallMode(env = process.env) {
  const raw = String(env?.[FLAG] ?? '').trim().toLowerCase();
  if (raw === MODES.FALLBACK_ONLY || raw === 'fallback') return MODES.FALLBACK_ONLY;
  if (raw === MODES.OFF) return MODES.OFF;
  return MODES.PARALLEL;
}

async function executeBeautyPrimaryAndSeedRecall({
  mode = MODES.PARALLEL,
  canonicalRowsPromise,
  runSeedRead,
  minCanonicalRows = 1,
  now = Date.now,
} = {}) {
  if (mode === MODES.OFF) {
    const canonicalResult = await canonicalRowsPromise;
    return {
      canonicalResult,
      creatorScopedRows: emptySeedResult(),
      seedElapsed: 0,
      seedSkipped: 'mode_off',
    };
  }

  if (mode === MODES.FALLBACK_ONLY) {
    const canonicalResult = await canonicalRowsPromise;
    const canonicalCount = Array.isArray(canonicalResult?.rows) ? canonicalResult.rows.length : 0;
    const threshold = Math.max(1, Number(minCanonicalRows) || 1);
    if (canonicalResult?.timeout !== true && canonicalCount >= threshold) {
      return {
        canonicalResult,
        creatorScopedRows: emptySeedResult(),
        seedElapsed: 0,
        seedSkipped: 'canonical_sufficient',
      };
    }
    const seedStartedAt = now();
    let seedElapsed = 0;
    const creatorScopedRows = await Promise.resolve()
      .then(() => runSeedRead())
      .finally(() => {
        seedElapsed = Math.max(0, now() - seedStartedAt);
      });
    return {
      canonicalResult,
      creatorScopedRows,
      seedElapsed,
      seedSkipped: null,
    };
  }

  // Default: PARALLEL — exact overlap and timing behavior as before.
  const seedStartedAt = now();
  let seedElapsed = 0;
  const [creatorScopedRows, canonicalResult] = await Promise.all([
    Promise.resolve()
      .then(() => runSeedRead())
      .finally(() => {
        seedElapsed = Math.max(0, now() - seedStartedAt);
      }),
    canonicalRowsPromise,
  ]);
  return {
    canonicalResult,
    creatorScopedRows,
    seedElapsed,
    seedSkipped: null,
  };
}

module.exports = {
  FLAG,
  MODES,
  emptySeedResult,
  readBeautySeedRecallMode,
  executeBeautyPrimaryAndSeedRecall,
};
