'use strict';

/*
 * THE RECALL TEST'S DOOR INPUT (Phase A, owner 2026-12-09: "Yes, two phases"). STAGING EVAL ONLY. Default OFF.
 *
 * The staging recall job names, per get_offers call, the sellers it already knows are correct (our own label checks),
 * in ONE request header, X-Pivota-Live-Eval: base64url of {"v":1,"sellers":[<at most 10 domains>]}, or of
 * {"v":2,"sellers":[...],"shade":"<the shade the line asks for>"} (./evalExpect.js, THE SHADE; 2026-12-10). The live lane's
 * five-stage shadow compares its candidates with them in memory (./evalExpect.js) and logs one code. Nothing else
 * reads the set: it is held in its OWN store here (never the invoke context, never the tool's arguments) and the
 * lane reads it through the getter src/server.js injects.
 *
 * THE HEADER IS ALWAYS TAKEN OFF THE REQUEST (takeEvalHeader), on both MCP doors, honoured or not, at the very start
 * of the MCP handler: from req.headers and from req.rawHeaders. So nothing after it (the auth channel, the invoke
 * context, the loopback, a backend or store call) can see or forward it.
 *
 * IT IS HONOURED ONLY WHEN EVERY LEG HOLDS (evalExpectFor), each read per call:
 *   1. LIVE_LANE_EVAL_EXPECT is exactly `on` (trimmed, case-insensitive);
 *   2. GOOGLE_CLOUD_PROJECT is exactly `pivota-staging`;
 *   3. PIVOTA_ENV is exactly `staging`;
 *   4. the call came through the `/mcp` door (not `/ucp/mcp`);
 *   5. the authenticated agent id is listed in LIVE_LANE_EVAL_AGENT_IDS (comma-separated).
 * Anything else, and a header that is oversized, undecodable or not that shape, is IGNORED and counted (a reason code,
 * never a value). Counts are logged at most once a minute.
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const { canonicalExpect, canonicalShade } = require('./evalExpect');

const HEADER = 'x-pivota-live-eval';
const SWITCH_FLAG = 'LIVE_LANE_EVAL_EXPECT';
const AGENTS_FLAG = 'LIVE_LANE_EVAL_AGENT_IDS';
const STAGING_PROJECT = 'pivota-staging';
const STAGING_ENV = 'staging';
const EVAL_DOOR = 'mcp';
const MAX_HEADER_LENGTH = 2048;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const SUMMARY_EVERY_MS = 60 * 1000;
const EVENT = 'get_offers_live_lane_eval_refusals';

const scope = new AsyncLocalStorage();
const str = (v) => (v == null ? '' : String(v).trim());
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Read and REMOVE the header from the request (every copy). The raw value, or null when absent. Never throws. */
function takeEvalHeader(req) {
  let value = null;
  try {
    if (req && isObj(req.headers) && HEADER in req.headers) {
      const v = req.headers[HEADER];
      value = Array.isArray(v) ? v.join(',') : (v == null ? null : String(v));
      delete req.headers[HEADER];
    }
    if (req && Array.isArray(req.rawHeaders)) {
      for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
        if (String(req.rawHeaders[i]).toLowerCase() === HEADER) {
          if (value === null) value = String(req.rawHeaders[i + 1]);
          req.rawHeaders.splice(i, 2);
        }
      }
    }
  } catch { /* the request is never refused for this */ }
  return value;
}

/** Why the header is ignored on this call, or null when every leg holds. */
function gateRefusal({ env, door, agentId }) {
  const e = env || {};
  if (str(e[SWITCH_FLAG]).toLowerCase() !== 'on') return 'switch_off';
  if (str(e.GOOGLE_CLOUD_PROJECT) !== STAGING_PROJECT) return 'not_staging_project';
  if (str(e.PIVOTA_ENV) !== STAGING_ENV) return 'not_staging_env';
  if (door !== EVAL_DOOR) return 'not_mcp_door';
  const agents = new Set(str(e[AGENTS_FLAG]).split(',').map((s) => s.trim()).filter(Boolean));
  if (!str(agentId) || !agents.has(str(agentId))) return 'agent_not_listed';
  return null;
}

/** The decoded seller list, or a refusal code. */
function decode(raw) {
  const s = str(raw);
  if (!s) return { refusal: 'empty' };
  if (s.length > MAX_HEADER_LENGTH) return { refusal: 'too_long' };
  if (!B64URL_RE.test(s)) return { refusal: 'not_base64url' };
  let doc;
  try { doc = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { return { refusal: 'not_json' }; }
  if (!isObj(doc) || !Array.isArray(doc.sellers)) return { refusal: 'bad_shape' };
  if (doc.v === 1) return 'shade' in doc ? { refusal: 'bad_shape' } : { sellers: doc.sellers, shade: null };
  if (doc.v !== 2) return { refusal: 'bad_shape' };
  // v2 names a shade; one that is not that shape refuses the whole header (never a run with half its input).
  const shade = canonicalShade(doc.shade);
  return shade ? { sellers: doc.sellers, shade } : { refusal: 'bad_shade' };
}

/** Refusal counts, summarised at most once a minute through `log.info`. */
function createRefusalCounter({ now = Date.now } = {}) {
  let counts = {};
  let last = null;
  return function noteRefusal(reason, log) {
    counts[reason] = (counts[reason] || 0) + 1;
    const t = now();
    if (last !== null && t - last < SUMMARY_EVERY_MS) return;
    try {
      if (log && typeof log.info === 'function') {
        log.info({ event: EVENT, since_ms: last === null ? null : t - last, ...counts }, 'get_offers live lane eval: headers ignored');
      }
    } catch { /* never reaches a caller */ }
    counts = {};
    last = t;
  };
}
const processRefusals = createRefusalCounter();

const NO_INPUT = Object.freeze({ set: null, shade: null });

/**
 * The eval input for one call: `{ set, shade }`, the expected sellers (a Set, or null) and the shade (a string, or
 * null; never without a set). `raw` is takeEvalHeader's value. A call with no header is never counted. Never throws.
 */
function evalInputFor(raw, { env = process.env, door, agentId, log, noteRefusal = processRefusals } = {}) {
  try {
    if (raw === null || raw === undefined) return NO_INPUT;
    const refused = gateRefusal({ env, door, agentId });
    if (refused) { noteRefusal(refused, log); return NO_INPUT; }
    const d = decode(raw);
    if (d.refusal) { noteRefusal(d.refusal, log); return NO_INPUT; }
    const { set, invalid } = canonicalExpect(d.sellers);
    if (!set) { noteRefusal(invalid ? 'no_usable_seller' : 'empty', log); return NO_INPUT; }
    if (invalid) noteRefusal('seller_dropped', log);
    return { set, shade: d.shade };
  } catch {
    try { noteRefusal('error', log); } catch { /* nothing */ }
    return NO_INPUT;
  }
}

/** The expected sellers for one call: a Set, or null (evalInputFor's set). Never throws. */
function evalExpectFor(raw, options = {}) {
  return evalInputFor(raw, options).set;
}

/** Run `fn` with this call's set (or none) and shade (or none: a shade never stands without a set). */
function runWithEvalExpect(set, fn, shade = null) {
  const s = set instanceof Set && set.size ? new Set(set) : null;
  return scope.run(Object.freeze({ set: s, shade: s && typeof shade === 'string' && shade ? shade : null }), fn);
}

/** The shade of the call being served, or null. */
function currentEvalShade() {
  try {
    const s = scope.getStore();
    return s && typeof s.shade === 'string' ? s.shade : null;
  } catch {
    return null;
  }
}

/** The set of the call being served, or null. A copy: no reader can change it for another. */
function currentEvalExpect() {
  try {
    const s = scope.getStore();
    return s && s.set instanceof Set ? new Set(s.set) : null;
  } catch {
    return null;
  }
}

module.exports = {
  takeEvalHeader,
  evalExpectFor,
  evalInputFor,
  runWithEvalExpect,
  currentEvalExpect,
  currentEvalShade,
  createRefusalCounter,
  gateRefusal,
  HEADER,
  SWITCH_FLAG,
  AGENTS_FLAG,
};
