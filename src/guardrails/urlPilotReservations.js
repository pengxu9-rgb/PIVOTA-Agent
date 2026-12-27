'use strict';

const { createHash, randomUUID } = require('node:crypto');

// One query, no transparent retries. CALL explicitly commits before returning
// its receipt. queryWithBudget's stopOnServer option wraps SQL in a transaction
// whose COMMIT is asynchronous, so it must stay off here.
const SQL = 'CALL public.gateway_url_pilot_reserve_v1($1::text,$2::uuid,$3::bytea,$4::int,$5::int,NULL,NULL)';
const TIMEOUT_MS = 500;
const unavailable = () => ({ allowed: false, reason: 'unavailable', retryAfterSec: 5 });

function spareCapacity(db) {
  const pool = db.peekPool() || db.getPool?.();
  if (!pool) return true;
  // Leave one checkout for completions and normal traffic. pg-pool includes
  // checkouts waiting for idle connections until the next tick.
  const free = pool.idleCount + pool.options.max - pool.totalCount;
  return pool.waitingCount <= pool.idleCount && free - pool.waitingCount > 1;
}

function createUrlPilotReservations({ db = require('../db'), log = require('../logger') } = {}) {
  // The random reference is private incident correlation, never a bearer
  // credential. No agent, buyer, query, database exception or request data.
  function fault(stage, id) {
    try {
      log.warn({ event: 'url_pilot_reservation_fault', stage, reservation_id: id },
        'URL pilot quota unavailable');
    } catch { /* Logging must not influence admission. */ }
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
      id = randomUUID();
      async function call(action) {
        const { rows } = await db.queryWithBudget(SQL, [action, id, key, rpm, concurrency], { timeoutMs: TIMEOUT_MS });
        return Array.isArray(rows) && rows.length === 1 && rows[0]?.receipt === id ? rows[0].decision : null;
      }
      const decision = await call('reserve');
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
          if (await call('release') === 'released') return true;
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
  return { reserve };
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

module.exports = { createUrlPilotReservations, reserve };
