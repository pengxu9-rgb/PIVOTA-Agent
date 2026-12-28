'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const requests = new AsyncLocalStorage();

// Keep the dispatch boundary independent of the purchase and search
// credential store. An owner's lookup needs proof but can never send a POST.
function isolatedPilot() {
  return requests.getStore() !== undefined;
}

const ownerLookup = Object.freeze({
  run: fn => requests.run(Object.freeze({ closed: true }), fn),
});

// The reservation belongs to the execution, never the HTTP socket. A late
// continuation cannot open a merchant request after its reservation closed.
function beginPost() {
  const state = requests.getStore();
  if (!state || state.closed || state.sent) return null;
  state.sent = true;
  state.pending = true;
  return () => { state.pending = false; };
}

function classifyOperationKind(toolName) {
  if (toolName === 'read_storefront_product' || toolName === 'prepare_purchase') return 'read_only';
  if (toolName === 'start_purchase') return 'write';
  return 'unknown';
}

async function acquire(quota, logger, options) {
  let reservation;
  if (quota) {
    const request = options && Object.hasOwn(options, 'toolName')
      ? { ...quota, operationKind: classifyOperationKind(options.toolName) }
      : quota;
    try { reservation = await require('../guardrails/urlPilotReservations').reserve(request); }
    catch { /* unavailable */ }
  }
  if (reservation?.allowed !== true || typeof reservation.release !== 'function') {
    const limited = reservation?.allowed === false && ['concurrency', 'rate'].includes(reservation.reason);
    return { violation: limited
      ? { reason: reservation.reason, retryAfterSec: reservation.retryAfterSec }
      : { reason: 'limit_unavailable', retryAfterSec: 5, status: 503 } };
  }
  const state = { closed: false, pending: false, sent: false };
  return {
    run: fn => requests.run(state, fn),
    async finish() {
      if (state.closed) return;
      state.closed = true;
      if (!state.pending) {
        try { if (await reservation.release() === true) return; }
        catch { /* The client may already have the result. Do not retry. */ }
      }
      try {
        logger.warn({ event: 'url_pilot_reservation_held', reservation_id: reservation.reservationId,
          stage: state.pending ? 'unconfirmed_dispatch' : 'unconfirmed_release' }, 'Check URL pilot reservation');
      } catch { /* Diagnostics must not replace a purchase response. */ }
    },
  };
}

module.exports = { acquire, beginPost, classifyOperationKind, isolatedPilot, ownerLookup };
