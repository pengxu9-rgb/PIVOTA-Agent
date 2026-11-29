'use strict';

// WHICH get_offers CALLS ARE A PARTNER DOOR'S (the get_offers live lane's door scope).
//
// The get_offers live lane (getOffersLiveLane.js, LIVE_LANE_SERVE=shadow) runs only beside a get_offers call that a
// partner made through one of the two AUTHENTICATED partner MCP doors (`/mcp`, `/ucp/mcp`): the same door scope as
// the Shopify Global Catalog shadow. The scope is opened by that shadow's door view
// (mcp-server/src/globalCatalogShadowDoor.js), which src/server.js applies to exactly those two adapters, around the
// inner get_offers call. Every other caller of get_offers (the public read door, the strict invoke route, pages,
// internal reads) never opens it, and the lane never runs for them.
//
// ONE DOOR CALL, ONE LANE RUN. The scope also holds when the door call started (`startedAtMs`: the live lane's 5 s
// budget is measured from it, not from a retried get_offers inside it) and a per-door-call `memo` the lane keeps its
// sampling draw and its one run in, so a get_offers the door retries (PARTNER_DOOR_ONE_PRODUCT_ID) is sampled once
// and runs the lane at most once. The memo lives and dies with the door call.
//
// The scope holds two facts and nothing of the request: which door (`mcp` | `ucp`) and whether the call is
// synthetic (our own eval traffic), as the door's `isSynthetic` (isSyntheticCall) said; a verdict that throws is
// synthetic. That verdict is FALSE outside an invoke auth context, so it alone cannot vouch for a call: the live
// lane also requires that context (its `hasInvokeContext`) and treats a call without one as synthetic.

const { AsyncLocalStorage } = require('node:async_hooks');

const scope = new AsyncLocalStorage();
const DOORS = Object.freeze(new Set(['mcp', 'ucp']));

/** Run `fn` as a get_offers call of a partner door. Returns what `fn` returns (its promise, untouched). */
function runOnPartnerDoor({ door, synthetic, startedAtMs } = {}, fn) {
  return scope.run(Object.freeze({
    door: DOORS.has(door) ? door : null,
    synthetic: synthetic !== false,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now(),
    memo: new Map(),
  }), fn);
}

/** The partner door this call came through, `{ door, synthetic }`, or null outside every partner door. */
function partnerDoorCall() {
  try {
    const s = scope.getStore();
    return s && DOORS.has(s.door) ? s : null;
  } catch {
    return null;
  }
}

module.exports = { runOnPartnerDoor, partnerDoorCall };
