'use strict';

const { createHash, randomUUID } = require('node:crypto');

// One query, no transparent retries. CALL explicitly commits before returning
// its receipt. queryWithBudget's stopOnServer option wraps SQL in a transaction
// whose COMMIT is asynchronous, so it must stay off here.
const SQL = 'CALL public.gateway_url_pilot_reserve_v1($1::text,$2::uuid,$3::bytea,$4::int,$5::int,NULL,NULL)';
const SQL_V2 = 'CALL public.gateway_url_pilot_reserve_v2($1::text,$2::uuid,$3::bytea,$4::int,$5::int,$6::text,$7::int,NULL,NULL,NULL)';
const SQL_INSPECT_STALE = `SELECT reservation_id, encode(agent_key, 'hex') AS agent_key_hex, admitted_at,
  floor(extract(epoch FROM (clock_timestamp() - admitted_at)))::bigint AS age_seconds,
  rpm, concurrency, operation_kind
  FROM public.gateway_url_pilot_reservations
 WHERE released_at IS NULL
   AND admitted_at <= clock_timestamp() - make_interval(secs => $1::int)
 ORDER BY admitted_at ASC
 LIMIT $2::int`;
const TIMEOUT_MS = 500;
const OPERATOR_TIMEOUT_MS = 5000;
// Strictly above 2x the gateway's 300 s Cloud Run HTTP request timeout
// (matching mcpCallerLimitsConfig.DEFAULTS.inflightMaxAgeMs).
const MIN_READ_LEASE_TTL_SECONDS = 600;
const MAX_READ_LEASE_TTL_SECONDS = 86400;
const OPERATION_KINDS = new Set(['read_only', 'write', 'unknown']);
const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const HEX64_RE = /^[a-f0-9]{64}$/;
const unavailable = () => ({ allowed: false, reason: 'unavailable', retryAfterSec: 5 });

function readReadLeaseTtlSeconds(env = process.env) {
  const raw = env?.MCP_URL_PILOT_READ_LEASE_TTL_SECONDS;
  if (raw === undefined || raw === '') return { ok: true, seconds: null };
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return { ok: false, seconds: null };
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds) ||
      seconds < MIN_READ_LEASE_TTL_SECONDS ||
      seconds > MAX_READ_LEASE_TTL_SECONDS) {
    return { ok: false, seconds: null };
  }
  return { ok: true, seconds };
}

function normalizeAgentKey(agentKey) {
  if (Buffer.isBuffer(agentKey) && agentKey.length === 32) return agentKey;
  if (typeof agentKey === 'string' && HEX64_RE.test(agentKey)) return Buffer.from(agentKey, 'hex');
  return null;
}

function isValidStaleSeconds(value) {
  return Number.isSafeInteger(value) &&
    value >= MIN_READ_LEASE_TTL_SECONDS &&
    value <= MAX_READ_LEASE_TTL_SECONDS;
}

function spareCapacity(db) {
  const pool = db.peekPool() || db.getPool?.();
  if (!pool) return true;
  // Leave one checkout for completions and normal traffic. pg-pool includes
  // checkouts waiting for idle connections until the next tick.
  const free = pool.idleCount + pool.options.max - pool.totalCount;
  return pool.waitingCount <= pool.idleCount && free - pool.waitingCount > 1;
}

function createUrlPilotReservations({ db = require('../db'), log = require('../logger'), env = process.env } = {}) {
  // The random reference is private incident correlation, never a bearer
  // credential. No agent, buyer, query, database exception or request data.
  function fault(stage, id) {
    try {
      log.warn({ event: 'url_pilot_reservation_fault', stage, reservation_id: id },
        'URL pilot quota unavailable');
    } catch { /* Logging must not influence admission. */ }
  }

  function emitExpired(expiredIds, ttlSeconds) {
    if (!Array.isArray(expiredIds)) return;
    for (const expiredId of expiredIds) {
      if (typeof expiredId !== 'string' || !UUID_RE.test(expiredId)) continue;
      try {
        log.warn({
          event: 'url_pilot_reservation_expired',
          reason: 'read_ttl_expired',
          operation_kind: 'read_only',
          ttl_seconds: ttlSeconds,
          reservation_id: expiredId,
        }, 'Expired stale read-only URL pilot reservation');
      } catch { /* Logging must not influence admission. */ }
    }
  }

  async function reserve(input) {
    let id;
    try {
      const { agent, rpm, concurrency } = input || {};
      if (typeof agent !== 'string' || !/^agent_url_[odg]_[0-9a-f]{16}$/.test(agent) ||
          !Number.isSafeInteger(rpm) || rpm < 1 || rpm > 600 ||
          !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 20 ||
          (agent.startsWith('agent_url_g_') && (rpm > 60 || concurrency > 2)) ||
          !spareCapacity(db)) return unavailable();

      const key = createHash('sha256').update('gateway-url-pilot-v1:').update(agent).digest();
      const ttl = readReadLeaseTtlSeconds(env);
      if (!ttl.ok) {
        fault('invalid_read_ttl', id);
        return unavailable();
      }
      const operationKind = input.operationKind === undefined ? 'unknown' : input.operationKind;
      if (!OPERATION_KINDS.has(operationKind)) {
        fault('invalid_operation_kind', id);
        return unavailable();
      }
      const useV2 = ttl.seconds !== null;
      id = randomUUID();
      async function call(action) {
        if (!useV2) {
          const { rows } = await db.queryWithBudget(SQL, [action, id, key, rpm, concurrency], { timeoutMs: TIMEOUT_MS });
          return Array.isArray(rows) && rows.length === 1 && rows[0]?.receipt === id ? rows[0] : null;
        }
        const args = action === 'reserve'
          ? [action, id, key, rpm, concurrency, operationKind, ttl.seconds]
          : [action, id, key, rpm, concurrency, null, null];
        const { rows } = await db.queryWithBudget(SQL_V2, args, { timeoutMs: TIMEOUT_MS });
        return Array.isArray(rows) && rows.length === 1 && rows[0]?.receipt === id ? rows[0] : null;
      }
      const receipt = await call('reserve');
      const decision = receipt?.decision ?? null;
      if (useV2 && receipt && ['admitted', 'concurrency', 'rate'].includes(decision)) {
        emitExpired(receipt.expired_ids, ttl.seconds);
      }
      if (decision === 'rate' || decision === 'concurrency') {
        return { allowed: false, reason: decision, retryAfterSec: decision === 'rate' ? 60 : 2 };
      }
      if (decision !== 'admitted') {
        fault(decision === 'limits_changed' ? 'limits_changed' : 'reserve', id);
        return unavailable();
      }

      // The caller releases only when work is known to have stopped. A
      // timeout, disconnect or unknown outcome cannot imply completion.
      let completion;
      async function finish() {
        try {
          if ((await call('release'))?.decision === 'released') return true;
        } catch { /* The completion may have committed. Never guess. */ }
        fault('release', id);
        return false;
      }
      return { allowed: true, reservationId: id, release: () => (completion ??= finish()) };
    } catch {
      fault('reserve', id);
      return unavailable();
    }
  }

  async function inspectStale({ staleAfterSeconds = MIN_READ_LEASE_TTL_SECONDS, limit = 100 } = {}) {
    if (!isValidStaleSeconds(staleAfterSeconds) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return { ok: false, reason: 'invalid_input' };
    }
    try {
      const { rows } = await db.queryWithBudget(
        SQL_INSPECT_STALE,
        [staleAfterSeconds, limit],
        { timeoutMs: OPERATOR_TIMEOUT_MS },
      );
      return { ok: true, rows: Array.isArray(rows) ? rows : [] };
    } catch {
      fault('inspect_stale');
      return { ok: false, reason: 'unavailable' };
    }
  }

  async function sweepReadExpired({ agentKey, staleAfterSeconds = MIN_READ_LEASE_TTL_SECONDS } = {}) {
    const key = normalizeAgentKey(agentKey);
    if (!key || !isValidStaleSeconds(staleAfterSeconds)) {
      return { ok: false, reason: 'invalid_input' };
    }
    const sweepId = randomUUID();
    try {
      const { rows } = await db.queryWithBudget(
        SQL_V2,
        ['sweep_read_expired', sweepId, key, null, null, null, staleAfterSeconds],
        { timeoutMs: OPERATOR_TIMEOUT_MS },
      );
      const row = Array.isArray(rows) && rows.length === 1 && rows[0]?.receipt === sweepId ? rows[0] : null;
      if (!row || (row.decision !== 'swept' && row.decision !== 'none')) {
        fault('sweep_read_expired', sweepId);
        return { ok: false, reason: 'unavailable' };
      }
      const expiredIds = Array.isArray(row.expired_ids)
        ? row.expired_ids.filter(v => typeof v === 'string' && UUID_RE.test(v))
        : [];
      emitExpired(expiredIds, staleAfterSeconds);
      return { ok: true, decision: row.decision, receipt: sweepId, expiredIds };
    } catch {
      fault('sweep_read_expired', sweepId);
      return { ok: false, reason: 'unavailable' };
    }
  }

  async function operatorRelease({ reservationId, agentKey, rpm, concurrency, evidenceConfirmed } = {}) {
    const key = normalizeAgentKey(agentKey);
    if (evidenceConfirmed !== true ||
        typeof reservationId !== 'string' || !UUID_RE.test(reservationId) ||
        !key ||
        !Number.isSafeInteger(rpm) || rpm < 1 || rpm > 600 ||
        !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 20) {
      return { ok: false, reason: 'invalid_input' };
    }
    try {
      const { rows } = await db.queryWithBudget(
        SQL_V2,
        ['operator_release', reservationId, key, rpm, concurrency, null, null],
        { timeoutMs: OPERATOR_TIMEOUT_MS },
      );
      const row = Array.isArray(rows) && rows.length === 1 && rows[0]?.receipt === reservationId ? rows[0] : null;
      if (!row || (row.decision !== 'released' && row.decision !== 'unconfirmed')) {
        fault('operator_release', reservationId);
        return { ok: false, reason: 'unavailable' };
      }
      try {
        log.warn({
          event: 'url_pilot_reservation_recovered',
          reason: 'operator_recovered',
          decision: row.decision,
          reservation_id: reservationId,
        }, 'Operator recovered URL pilot reservation');
      } catch { /* Logging must not influence recovery result. */ }
      return { ok: row.decision === 'released', decision: row.decision, receipt: reservationId };
    } catch {
      fault('operator_release', reservationId);
      return { ok: false, reason: 'unavailable' };
    }
  }

  return { reserve, inspectStale, sweepReadExpired, operatorRelease };
}

let shared;
async function reserve(input) {
  try {
    shared ??= createUrlPilotReservations();
    return await shared.reserve(input);
  } catch {
    return unavailable();
  }
}

module.exports = {
  createUrlPilotReservations,
  reserve,
  readReadLeaseTtlSeconds,
  MIN_READ_LEASE_TTL_SECONDS,
  MAX_READ_LEASE_TTL_SECONDS,
};
