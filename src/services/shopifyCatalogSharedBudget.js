'use strict';

// Unified fleet-wide Shopify Global Catalog RPS governor and soft circuit-breaker.
// Usable by both shoppingAgentDiscovery.js and partner MCP Shopify Global Catalog readers
// so all callers sharing one Shopify account count against a single atomic budget.
//
// Only a fixed namespace/key, integer count, and expiry are persisted in PostgresKvStore.
// No query text, user identifier, URL, or credential ever touches the store or state snapshots.

const SHARED_BUDGET_ENABLED_FLAG = 'SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED';
const SHARED_BUDGET_NAMESPACE = 'shopify_global_catalog_budget';
const SHARED_RPS_KEY = 'shopify_rps';

const RPS_WINDOW_MS = 1000;
const LOCAL_BURST_SHED_MS = 200;

const DEFAULT_RPS_LIMIT = 1;
const MIN_RPS_LIMIT = 1;
const MAX_RPS_LIMIT = 100;

const DEFAULT_BREAKER_FAILURES = 3;
const MIN_BREAKER_FAILURES = 1;
const MAX_BREAKER_FAILURES = 20;

const DEFAULT_BREAKER_OPEN_MS = 15000;
const MIN_BREAKER_OPEN_MS = 1000;
const MAX_BREAKER_OPEN_MS = 60000;

const DEFAULT_MAX_RETRY_AFTER_MS = 60000;
const MIN_MAX_RETRY_AFTER_MS = 1000;
const MAX_RETRY_AFTER_MS_CEILING = 300000;

function sharedBudgetEnabled(env = process.env) {
  return env?.[SHARED_BUDGET_ENABLED_FLAG] === '1';
}

function boundedInt(raw, { fallback, min, max }) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return fallback;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function resolveSharedBudgetConfig(env = process.env, overrides = {}) {
  return {
    rpsLimit: boundedInt(overrides.rpsLimit ?? env?.SHOPIFY_CATALOG_SHARED_RPS_LIMIT, {
      fallback: DEFAULT_RPS_LIMIT,
      min: MIN_RPS_LIMIT,
      max: MAX_RPS_LIMIT,
    }),
    breakerFailures: boundedInt(overrides.breakerFailures ?? env?.SHOPIFY_CATALOG_BREAKER_FAILURES, {
      fallback: DEFAULT_BREAKER_FAILURES,
      min: MIN_BREAKER_FAILURES,
      max: MAX_BREAKER_FAILURES,
    }),
    breakerOpenMs: boundedInt(overrides.breakerOpenMs ?? env?.SHOPIFY_CATALOG_BREAKER_OPEN_MS, {
      fallback: DEFAULT_BREAKER_OPEN_MS,
      min: MIN_BREAKER_OPEN_MS,
      max: MAX_BREAKER_OPEN_MS,
    }),
    maxRetryAfterMs: boundedInt(overrides.maxRetryAfterMs ?? env?.SHOPIFY_CATALOG_MAX_RETRY_AFTER_MS, {
      fallback: DEFAULT_MAX_RETRY_AFTER_MS,
      min: MIN_MAX_RETRY_AFTER_MS,
      max: MAX_RETRY_AFTER_MS_CEILING,
    }),
  };
}

function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  }
  // Never pass bare signed/decimal numbers to Date.parse (V8 parses "-4" as a calendar date).
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return undefined;
  return targetMs - nowMs;
}

function createShopifyCatalogSharedBudget({
  env = process.env,
  getDb,
  store: injectedStore,
  now = () => Date.now(),
  namespace = SHARED_BUDGET_NAMESPACE,
  key = SHARED_RPS_KEY,
  windowMs = RPS_WINDOW_MS,
  burstShedMs = LOCAL_BURST_SHED_MS,
  rpsLimit,
  breakerFailures,
  breakerOpenMs,
  maxRetryAfterMs,
} = {}) {
  const config = resolveSharedBudgetConfig(env, {
    rpsLimit,
    breakerFailures,
    breakerOpenMs,
    maxRetryAfterMs,
  });

  let store = injectedStore || null;
  let nextCheck = 0;
  let inFlightReserve = 0;
  let consecutiveFailures = 0;
  let openUntilMs = 0;

  async function ensureStore() {
    if (store) return store;
    const db = typeof getDb === 'function' ? getDb() : null;
    if (!db) throw new Error('quota_unavailable');
    const { PostgresKvStore } = await import('../../safety-kernel/src/stores/postgresKvStore.js');
    store = new PostgresKvStore({ db, namespace, now });
    return store;
  }

  function isOpen() {
    if (openUntilMs === 0) return false;
    if (now() < openUntilMs) return true;
    openUntilMs = 0;
    return false;
  }

  function recordSuccess() {
    consecutiveFailures = 0;
    openUntilMs = 0;
  }

  function recordFailure({ status, retryAfterMs } = {}) {
    const ts = now();
    if (status === 429) {
      const delayMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(Math.max(Math.trunc(retryAfterMs), MIN_BREAKER_OPEN_MS), config.maxRetryAfterMs)
        : config.breakerOpenMs;
      openUntilMs = Math.max(openUntilMs, ts + delayMs);
      consecutiveFailures = 0;
      return { opened: true, openUntilMs, delayMs, consecutiveFailures: 0 };
    }
    consecutiveFailures += 1;
    if (consecutiveFailures >= config.breakerFailures) {
      openUntilMs = Math.max(openUntilMs, ts + config.breakerOpenMs);
      consecutiveFailures = 0;
      return { opened: true, openUntilMs, delayMs: config.breakerOpenMs, consecutiveFailures: 0 };
    }
    return { opened: false, openUntilMs, delayMs: 0, consecutiveFailures };
  }

  async function reserve() {
    if (isOpen()) return false;
    const ts = now();
    if (ts < nextCheck) return false;
    // Shed concurrent bursts locally before issuing Postgres writes.
    if (inFlightReserve >= config.rpsLimit) return false;

    inFlightReserve += 1;
    try {
      const kv = await ensureStore();
      const count = await kv.incrementCounterBelow(key, config.rpsLimit, { ttlMs: windowMs });
      const after = now();
      if (count === null || !Number.isSafeInteger(count) || count < 1 || count > config.rpsLimit) {
        nextCheck = Math.max(nextCheck, after + burstShedMs);
        return false;
      }
      if (count >= config.rpsLimit) {
        nextCheck = Math.max(nextCheck, after + windowMs);
      }
      return true;
    } finally {
      inFlightReserve -= 1;
    }
  }

  function getState() {
    return {
      open: isOpen(),
      openUntilMs,
      consecutiveFailures,
      inFlightReserve,
      nextCheckMs: nextCheck,
      config: { ...config },
    };
  }

  return {
    isOpen,
    recordSuccess,
    recordFailure,
    reserve,
    getState,
  };
}

module.exports = {
  SHARED_BUDGET_ENABLED_FLAG,
  SHARED_BUDGET_NAMESPACE,
  SHARED_RPS_KEY,
  RPS_WINDOW_MS,
  LOCAL_BURST_SHED_MS,
  DEFAULT_RPS_LIMIT,
  MIN_RPS_LIMIT,
  MAX_RPS_LIMIT,
  DEFAULT_BREAKER_FAILURES,
  MIN_BREAKER_FAILURES,
  MAX_BREAKER_FAILURES,
  DEFAULT_BREAKER_OPEN_MS,
  MIN_BREAKER_OPEN_MS,
  MAX_BREAKER_OPEN_MS,
  DEFAULT_MAX_RETRY_AFTER_MS,
  MIN_MAX_RETRY_AFTER_MS,
  MAX_RETRY_AFTER_MS_CEILING,
  sharedBudgetEnabled,
  resolveSharedBudgetConfig,
  parseRetryAfterMs,
  createShopifyCatalogSharedBudget,
};
