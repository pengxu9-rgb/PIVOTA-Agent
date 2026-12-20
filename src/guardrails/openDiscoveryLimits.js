'use strict';

const { randomUUID, createHmac } = require('node:crypto');
const { isIP } = require('node:net');
const { performance } = require('node:perf_hooks');
const { createTokenBucketLimiter } = require('../services/publicReadRateLimit');
const { anonymousIdForIp, logNetworkForIp, createPostgresCallerLimitStore, utcDay } = require('./mcpCallerLimits');

const ADMIT = 'SELECT public.gateway_open_discovery_admit_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS decision';
const RELEASE = 'UPDATE public.gateway_open_discovery_calls SET running=false WHERE lease_id=$1 AND running';
const DEADLINE_MS = 250;
const DAY_MS = 86_400_000;

function reject(reason) {
  const limited = ['caller_rate', 'caller_concurrency', 'tier_rate', 'tier_concurrency'].includes(reason);
  return { ok: false, reason, status: limited ? 429 : 503, retryAfterSec: reason.endsWith('_rate') ? 60 : 2 };
}

function cap(env, suffix, ceiling) {
  const raw = env['MCP_OPEN_DISCOVERY_' + suffix];
  if (raw === undefined) return ceiling;
  return /^[1-9]\d{0,2}$/.test(raw) && Number(raw) <= ceiling ? Number(raw) : 0;
}

function caps(env, authenticated) {
  return [
    cap(env, 'GLOBAL_RPM', 600), cap(env, 'GLOBAL_CONCURRENCY', 20),
    cap(env, authenticated ? 'CLIENT_RPM' : 'ANON_TIER_RPM', 300),
    cap(env, authenticated ? 'CLIENT_CONCURRENCY' : 'ANON_TIER_CONCURRENCY', 10),
    cap(env, authenticated ? 'BUYER_RPM' : 'ANON_RPM', authenticated ? 60 : 20),
    cap(env, authenticated ? 'BUYER_CONCURRENCY' : 'ANON_CONCURRENCY', 3),
  ];
}

// The route supplies the edge-resolved address, never a forwarded chain or
// request argument. Canonicalize hex and dotted IPv4-mapped IPv6 alike.
function ipKey(ip) {
  if (typeof ip !== 'string' || !isIP(ip) || ip.includes('%')) return null;
  if (isIP(ip) === 6) {
    const mapped = new URL('http://[' + ip + ']').hostname.match(/^\[::ffff:([\da-f]+):([\da-f]+)\]$/);
    if (mapped) ip = mapped.slice(1).flatMap(s => [parseInt(s, 16) >> 8, parseInt(s, 16) & 255]).join('.');
  }
  return isIP(ip) === 6 ? 'prefix:' + logNetworkForIp(ip) : anonymousIdForIp(ip);
}

function poolBusy(db) {
  const p = db.peekPool?.();
  if (!p) return false;
  // pg-pool includes checkouts that already have idle connections available
  // until the next tick. Count those connections once. Leave a spare for
  // ordinary work, and let releases use the final free connection.
  const waiting = p.waitingCount || 0;
  const free = p.idleCount + p.options?.max - p.totalCount;
  return waiting > (p.idleCount || 0) || free - waiting <= 1;
}

// Share the gateway's daily salt (migration 065), with a dedicated domain
// label. The previous key counts active leases and RPM across UTC midnight.
// No process-local salt fallback: a rotated secret cannot multiply a budget.
function sharedSalts(db) {
  const store = createPostgresCallerLimitStore({ db, acquireTimeoutMs: DEADLINE_MS });
  return {
    async getOrCreateSalt(args) {
      // A badly skewed replica must never prune the current fleet salt.
      // This check is cold-path only. The admission function checks the day
      // again on each call, including when both keys were cached.
      const result = await db.queryWithBudget(
        "SELECT $1::date = (clock_timestamp() AT TIME ZONE 'UTC')::date - 2 AS current",
        [args.deleteBefore], { timeoutMs: DEADLINE_MS },
      );
      if (result.rows[0]?.current !== true) throw new Error('invalid day');
      return store.getOrCreateSalt(args);
    },
  };
}

function dailyKeys(store) {
  const cache = new Map();
  function salt(day, deleteBefore) {
    if (!cache.has(day)) {
      const pending = store.getOrCreateSalt({ day, deleteBefore, timeoutMs: DEADLINE_MS }).then(value => {
        if (!Buffer.isBuffer(value) || value.length !== 32) throw new Error('invalid salt');
        return value;
      }).catch(err => {
        cache.delete(day);
        throw err;
      });
      cache.set(day, pending);
    }
    return cache.get(day);
  }
  return async now => {
    const day = utcDay(now);
    const prior = utcDay(now - DAY_MS);
    for (const key of cache.keys()) if (key !== day && key !== prior) cache.delete(key);
    const prune = utcDay(now - 2 * DAY_MS);
    const today = await salt(day, prune);
    const yesterday = await salt(prior, prune);
    return {
      day,
      digest: id => [today, yesterday].map(key =>
        createHmac('sha256', key).update('pivota-open-discovery-v1:' + id).digest()),
    };
  };
}

// Construct once per process. All tools and protocol messages draw from the
// same budgets. The local guard bounds attempts, including denied traffic,
// before checkout. Only a confirmed PostgreSQL admission can start work.
function createOpenDiscoveryLimits({
  env = process.env,
  db = require('../db'),
  salts = sharedSalts(db),
  now = Date.now,
  monotonic = () => performance.now(),
} = {}) {
  const getKeys = dailyKeys(salts);
  // Isolate repeated refusals before spending a replica-wide attempt.
  const attempts = createTokenBucketLimiter({ capacity: 20, refillPerSecond: 10, now: monotonic });
  let pending = 0;
  let tokens = 40;
  let last = monotonic();

  async function admit({ ip, clientId, subject } = {}) {
    const authenticated = clientId != null || subject != null;
    if (authenticated && (typeof clientId !== 'string' || !/^mcpd_[a-f0-9]{32}$/.test(clientId) ||
        typeof subject !== 'string' || !subject || subject.length > 512 || subject !== subject.trim() ||
        /^(mcpguest_|guest:)/i.test(subject) || /\p{C}/u.test(subject))) return reject('identity');
    const caller = authenticated ? 'buyer:' + subject : ipKey(ip);
    if (!caller) return reject('identity');
    const budgets = caps(env, authenticated);
    if (budgets.includes(0)) return reject('configuration');

    if (!attempts.allow(caller)) return reject('local_pressure');
    const tick = monotonic();
    tokens = Math.min(40, tokens + Math.max(0, tick - last) * 0.04);
    last = tick;
    if (tokens < 1 || pending >= 2) return reject('local_pressure');
    tokens--;
    pending++;
    try {
      if (poolBusy(db)) return reject('pool_pressure');
      const { day, digest } = await getKeys(now());
      const lease = randomUUID();
      if (poolBusy(db)) return reject('pool_pressure');
      const { rows } = await db.queryWithBudget(ADMIT, [
        lease, day, digest(caller), authenticated ? digest('client:' + clientId) : null, ...budgets,
      ], { timeoutMs: DEADLINE_MS });
      const reason = rows.length === 1 && rows[0].decision;
      if (reason !== 'admitted') {
        return reject(['caller_rate', 'caller_concurrency', 'tier_rate', 'tier_concurrency', 'global_rate',
          'global_concurrency', 'clock', 'configuration'].includes(reason) ? reason : 'store');
      }

      // A dropped connection cannot free work still running. The dispatcher
      // calls this in its finally. Ambiguous updates never release other slots.
      let result;
      const finish = async () => {
        try {
          // Unlike new work, a release must be allowed to wait for a
          // connection. queryWithBudget bounds both acquisition and SQL.
          const res = await db.queryWithBudget(RELEASE, [lease], { timeoutMs: DEADLINE_MS });
          return res.rowCount === 1;
        } catch {
          return false;
        }
      };
      return { ok: true, release: () => (result ??= finish()) };
    } catch {
      return reject('store');
    } finally {
      pending--;
    }
  }
  return { admit };
}

module.exports = { createOpenDiscoveryLimits, ipKey };
