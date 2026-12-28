'use strict';

/**
 * Cross-replica TTL lease for gateway periodic background sweeps (`runCreatorCatalogAutoSync`,
 * `runPdpIdentityAutoResolve`), backed by `commerce_kv` without holding a Postgres pool connection
 * open while HTTP or batch work executes.
 *
 * Why `commerce_kv` instead of a session `pg_try_advisory_lock`:
 *   1. Production gateway containers run with `DB_POOL_MAX=6`; pinning a session connection across
 *      a multi-merchant HTTP sync loop would consume 1/6th of an instance's interactive DB pool.
 *   2. A mutex released immediately after a 5-second run still lets 19 staggered replicas re-run
 *      the exact same 6-hour interval sweep seconds apart. Holding an expiring cooldown lease in
 *      `commerce_kv` (`ttlMs = clamp(floor(intervalMs * 0.85), 30s, 12h)`) ensures at most one
 *      replica across the fleet runs each interval window, while releasing early on failure so
 *      another replica can retry.
 *
 * Default OFF (`GATEWAY_BACKGROUND_JOB_LEASE_ENABLED` unset/false -> executes `run()` directly).
 */

const FLAG = 'GATEWAY_BACKGROUND_JOB_LEASE_ENABLED';
const NAMESPACE = 'gateway_bg_job_leases';
const MIN_LEASE_TTL_MS = 30 * 1000;
const MAX_LEASE_TTL_MS = 12 * 60 * 60 * 1000;

const CLAIM_SQL = `
  INSERT INTO commerce_kv (ns, k, v, expires_at)
  VALUES ($1, $2, $3::jsonb, to_timestamp($4))
  ON CONFLICT (ns, k) DO UPDATE
    SET v = EXCLUDED.v,
        expires_at = EXCLUDED.expires_at,
        created_at = now()
  WHERE commerce_kv.expires_at IS NOT NULL
    AND commerce_kv.expires_at <= to_timestamp($5)
  RETURNING k
`;

const RELEASE_OWNED_SQL = `
  DELETE FROM commerce_kv
   WHERE ns = $1
     AND k = $2
     AND (v ->> 'owner') = $3
`;

function isBackgroundJobLeaseEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env?.[FLAG] ?? '').trim());
}

function computeLeaseTtlMs(intervalMs) {
  const numeric = Number(intervalMs);
  if (!Number.isFinite(numeric) || numeric <= 0) return MIN_LEASE_TTL_MS;
  const scaled = Math.floor(numeric * 0.85);
  return Math.min(MAX_LEASE_TTL_MS, Math.max(MIN_LEASE_TTL_MS, scaled));
}

function createBackgroundJobLeaseRunner({
  instanceId = `gw-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
} = {}) {
  const inFlight = new Set();
  let seq = 0;

  async function runWithBackgroundJobLease({
    jobKey,
    intervalMs,
    run,
    db = null,
    peekPool = null,
    env = process.env,
    now = Date.now,
    logger = null,
  } = {}) {
    if (typeof run !== 'function') throw new Error('runWithBackgroundJobLease requires run()');
    if (!isBackgroundJobLeaseEnabled(env)) {
      await run();
      return { ran: true, leased: false };
    }
    const key = String(jobKey || '').trim();
    if (!key) throw new Error('runWithBackgroundJobLease requires jobKey');

    if (inFlight.has(key)) {
      return { ran: false, skipped: 'in_flight' };
    }

    const pool = typeof peekPool === 'function' ? peekPool() : null;
    if (pool && Number(pool.waitingCount) > 0) {
      logger?.info?.(
        { event: 'gateway_bg_job_skipped', job: key, reason: 'pool_busy', waiting: pool.waitingCount },
        'gateway background job skipped while DB pool has queued waiters',
      );
      return { ran: false, skipped: 'pool_busy' };
    }

    if (!db || typeof db.query !== 'function') {
      logger?.warn?.(
        { event: 'gateway_bg_job_skipped', job: key, reason: 'no_db' },
        'gateway background job lease enabled without DATABASE_URL; skipping tick',
      );
      return { ran: false, skipped: 'no_db' };
    }

    inFlight.add(key);
    seq += 1;
    const owner = `${instanceId}:${seq}`;
    const nowMs = now();
    const ttlMs = computeLeaseTtlMs(intervalMs);
    const expiresEpochSec = (nowMs + ttlMs) / 1000;
    const nowEpochSec = nowMs / 1000;

    try {
      let claimed = false;
      try {
        const payload = JSON.stringify({ owner, job: key, acquired_at_ms: nowMs, ttl_ms: ttlMs });
        const res = await db.query(CLAIM_SQL, [NAMESPACE, key, payload, expiresEpochSec, nowEpochSec]);
        claimed = Array.isArray(res?.rows) && res.rows.length > 0;
      } catch (claimErr) {
        logger?.warn?.(
          { event: 'gateway_bg_job_skipped', job: key, reason: 'lease_error', err: claimErr?.message || String(claimErr) },
          'gateway background job lease claim failed; skipping tick',
        );
        return { ran: false, skipped: 'lease_error' };
      }

      if (!claimed) {
        return { ran: false, skipped: 'lease_held' };
      }

      try {
        await run();
        return { ran: true, leased: true, owner, ttlMs };
      } catch (runErr) {
        try {
          await db.query(RELEASE_OWNED_SQL, [NAMESPACE, key, owner]);
        } catch {
          // Best-effort early release on failure; TTL still bounds stale ownership.
        }
        throw runErr;
      }
    } finally {
      inFlight.delete(key);
    }
  }

  return {
    instanceId,
    runWithBackgroundJobLease,
  };
}

const defaultRunner = createBackgroundJobLeaseRunner();

module.exports = {
  FLAG,
  NAMESPACE,
  CLAIM_SQL,
  RELEASE_OWNED_SQL,
  isBackgroundJobLeaseEnabled,
  computeLeaseTtlMs,
  createBackgroundJobLeaseRunner,
  runWithBackgroundJobLease: defaultRunner.runWithBackgroundJobLease,
};
