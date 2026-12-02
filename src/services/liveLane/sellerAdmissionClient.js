'use strict';

/*
 * The client for the backend's agent admission of a seller found live (pivota-backend
 * routes/internal_seller_admission.py, ADR-033 Amendment 1 and 2):
 *
 *   POST {PIVOTA_API_BASE}/internal/sellers/v1/live-admission   {request_id, market, seller_host, brand, door_facts}
 *   POST {PIVOTA_API_BASE}/internal/sellers/v1/full-checks      {request_id, market, seller_host, brand, full_checks,
 *                                                                decision_token}
 *   GET  {PIVOTA_API_BASE}/internal/sellers/v1/mode             -> {mode, live_check_fail_action}
 *
 * liveAdmission may require a mode (`requireMode: 'report'`, sent as require_mode): the backend then refuses any other
 * mode with a 409 before it uses the body, which this client answers as { kind: 'no_decision', code: 'mode_mismatch' }.
 *
 * Both are service-caller only: the backend takes the gateway's OWN key (get_agent_context, then
 * routes.agent_auth._is_service_caller). This module is handed that key's headers (`authHeaders`), the same way the
 * storefront hand-off record client is (src/server.js getStorefrontHandoffClient: PIVOTA_API_KEY through
 * buildInvokeUpstreamAuthHeaders({ forceInternalFallback: true, forwardAgentUserJwt: false, forwardBuyerRef: false }),
 * over privateBackendHop.wrapFetch). Called by the get_offers live lane's five-stage shadow only
 * (./getOffersLiveShadow.js, the live admission in `report`); full checks are called by nothing yet.
 *
 * ONLY WHAT THE DOOR READ COLLECTED IS SENT. liveAdmission takes the answer object ./sellerDoorFacts.js returned (and
 * marked), never a host string, and sends that read's frozen host, brand, market and facts. A copy, a look-alike or a
 * skip is not sent. fullChecks takes the decision object liveAdmission returned for an ADMISSION (marked the same way,
 * carrying the backend's decision token) and sends its host, brand, market and token: the backend refuses full checks
 * without the token its admission answered.
 *
 * WHAT AN ANSWER MEANS, read from the HTTP STATUS (the backend wraps an error body as {status, error, detail}, so a
 * body is read only on a 200):
 *   200 with a well-formed decision   { kind: 'decision', show, tier, reason, checks_stage, mode, written[, would] }
 *                                     (`would`, in `report` only: what `on` would have answered)
 *   404                               { kind: 'off' }: SELLER_ADMISSION_AGENT is off on the backend
 *   409 to a call that required a mode (the switch is not in it)
 *                                     { kind: 'no_decision', code: 'mode_mismatch', http_status: 409 }
 *                                     (a 409 to any other call is the line below: http_status)
 *   anything else, a timeout, a malformed 200, no key, no base URL
 *                                     { kind: 'no_decision', code, http_status? }
 * readMode answers { kind: 'mode', mode: 'report' | 'on', live_check_fail_action: 'refuse' | 'hold' }, { kind: 'off' }
 * on a 404, or { kind: 'no_decision', code, http_status? }.
 * A caller shows a seller only on { kind: 'decision', show: true }, and `show` is true only when the backend's mode is
 * `on` (in `report` the backend answers show=false; this client also refuses a `show: true` from any other mode).
 *
 * The gateway computes no brand key and no selling-domain key. Never throws. Logs carry an op, an outcome, a code and
 * a status only: never a host, a brand, a token, a body or a header.
 */

const { doorReadSnapshot } = require('./sellerDoorFacts');

const LIVE_PATH = '/internal/sellers/v1/live-admission';
const FULL_PATH = '/internal/sellers/v1/full-checks';
const MODE_PATH = '/internal/sellers/v1/mode';
const DEFAULT_TIMEOUT_MS = 1500;
const MAX_TIMEOUT_MS = 2000;
const MIN_TIMEOUT_MS = 50;

const KIND = Object.freeze({ DECISION: 'decision', OFF: 'off', NO_DECISION: 'no_decision', MODE: 'mode' });
const FAIL_ACTIONS = new Set(['refuse', 'hold']);
const TOKEN_RE = /^[a-z][a-z0-9_:,]{0,95}$/;
const DECISION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const TIERS = new Set(['brand_own', 'authorised', 'verified_retailer', 'established', 'unverified', 'excluded']);
const STAGES = new Set(['live', 'full']);
const MODES = new Set(['on', 'report']);
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Decisions this client returned for an admission: the frozen {host, brand, market, token} the full checks send.
const admissions = new WeakMap();

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

/** `report`'s `would` (what `on` would have answered), well formed, or null. It shows nobody anything. */
function wouldOf(body) {
  const w = isPlainObject(body.would) ? body.would : null;
  if (!w || body.mode !== 'report' || typeof w.show !== 'boolean') return null;
  if (typeof w.reason !== 'string' || !TOKEN_RE.test(w.reason) || typeof w.tier !== 'string' || !TIERS.has(w.tier)) return null;
  return { show: w.show, tier: w.tier, reason: w.reason };
}

/** The mode read's 200 body, or null when it is not one: exactly {mode, live_check_fail_action}, both known values. */
function modeOf(body) {
  if (!isPlainObject(body) || Object.keys(body).sort().join(',') !== 'live_check_fail_action,mode') return null;
  if (!MODES.has(body.mode) || !FAIL_ACTIONS.has(body.live_check_fail_action)) return null;
  return { kind: KIND.MODE, mode: body.mode, live_check_fail_action: body.live_check_fail_action };
}

/** A 200's body as a decision, or null when it is not one. The decision token is never on the returned object. */
function decisionOf(body) {
  if (!isPlainObject(body)) return null;
  const { show, tier, reason, mode } = body;
  const stage = body.checks_stage === undefined ? null : body.checks_stage;
  if (typeof show !== 'boolean' || typeof tier !== 'string' || !TIERS.has(tier)) return null;
  if (typeof reason !== 'string' || !TOKEN_RE.test(reason) || typeof mode !== 'string' || !MODES.has(mode)) return null;
  if (stage !== null && !STAGES.has(stage)) return null;
  if (body.decision_token !== undefined && (typeof body.decision_token !== 'string' || !DECISION_TOKEN_RE.test(body.decision_token))) {
    return null;
  }
  return {
    kind: KIND.DECISION,
    show: show === true && mode === 'on',
    tier,
    reason,
    checks_stage: stage,
    mode,
    written: body.written === true,
    ...(wouldOf(body) ? { would: wouldOf(body) } : {}),
  };
}

/** The admission a decision object stands for ({host, brand, market, token}), or null. */
function admissionSnapshot(value) {
  return isPlainObject(value) ? (admissions.get(value) || null) : null;
}

/**
 * @param {{
 *   baseUrl: string,                      // the backend origin (PIVOTA_API_BASE)
 *   authHeaders: () => (object|null),     // the gateway's own key; null when it has none (nothing is sent)
 *   fetchImpl?: Function,
 *   timeoutMs?: number,
 *   logger?: { info?: Function, warn?: Function },
 * }} deps
 */
function createSellerAdmissionClient(deps = {}) {
  const baseUrl = String(deps.baseUrl || '').trim().replace(/\/+$/, '');
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : null;
  const authHeaders = typeof deps.authHeaders === 'function' ? deps.authHeaders : () => null;
  const timeoutMs = clampTimeout(deps.timeoutMs);
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;

  function log(level, fields) {
    if (!logger) return;
    const fn = typeof logger[level] === 'function' ? logger[level] : logger.warn;
    try { fn.call(logger, { event: 'seller_live_admission_call', ...fields }, 'seller live admission'); } catch { /* never */ }
  }

  async function post(op, path, body, { method = 'POST', parse = decisionOf, modeRequired = false } = {}) {
    if (!baseUrl || !fetchImpl || !/^https?:\/\//.test(baseUrl)) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: 'unconfigured' });
      return { result: { kind: KIND.NO_DECISION, code: 'unconfigured' } };
    }
    let headers;
    try { headers = authHeaders(); } catch { headers = null; }
    if (!isPlainObject(headers)) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: 'no_service_key' });
      return { result: { kind: KIND.NO_DECISION, code: 'no_service_key' } };
    }
    const controller = new AbortController();
    // NOT unref()'d: an unref'd timer behind an awaited fetch lets the loop drain and the deadline never fires.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status;
    let text = '';
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, method === 'GET'
        ? { method, headers: { ...headers, Accept: 'application/json' }, signal: controller.signal, redirect: 'error' }
        : {
          method,
          headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: 'error',
        });
      status = Number(res && res.status);
      if (status === 200) {
        try { text = typeof res.text === 'function' ? await res.text() : ''; } catch { text = ''; }
      }
    } catch (err) {
      const code = controller.signal.aborted || (err && err.name === 'AbortError') ? 'timeout' : 'transport';
      log('warn', { op, outcome: KIND.NO_DECISION, code });
      return { result: { kind: KIND.NO_DECISION, code } };
    } finally {
      clearTimeout(timer);
    }
    if (status === 404) {
      log('info', { op, outcome: KIND.OFF, http_status: status });
      return { result: { kind: KIND.OFF } };
    }
    if (status === 409 && modeRequired) { // only a call that required a mode reads a 409 as the mode's
      log('info', { op, outcome: KIND.NO_DECISION, code: 'mode_mismatch', http_status: status });
      return { result: { kind: KIND.NO_DECISION, code: 'mode_mismatch', http_status: status } };
    }
    if (status !== 200) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: `http_${Number.isFinite(status) ? status : 'unknown'}`, http_status: status });
      return { result: { kind: KIND.NO_DECISION, code: 'http_status', http_status: Number.isFinite(status) ? status : null } };
    }
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    const decision = parse(parsed);
    if (!decision) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: 'malformed', http_status: status });
      return { result: { kind: KIND.NO_DECISION, code: 'malformed', http_status: status } };
    }
    if (decision.kind === KIND.MODE) {
      log('info', { op, outcome: KIND.MODE, mode: decision.mode, http_status: status });
      return { result: decision, token: null };
    }
    log('info', { op, outcome: KIND.DECISION, reason: decision.reason, show: decision.show, http_status: status });
    return { result: decision, token: typeof parsed.decision_token === 'string' ? parsed.decision_token : null };
  }

  /** The live checks of one request: `doorRead` is the object readSellerDoorFacts returned (ok: true). */
  async function liveAdmission({ requestId, doorRead, requireMode } = {}) {
    const read = doorReadSnapshot(doorRead);
    if (!read || typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
      return { kind: KIND.NO_DECISION, code: 'bad_input' };
    }
    const f = read.door_facts;
    const { result, token } = await post('live_admission', LIVE_PATH, {
      request_id: requestId,
      market: read.market,
      seller_host: read.host,
      brand: read.brand,
      door_facts: {
        store_answered: f.store_answered,
        currency: f.currency,
        brand_listed: f.brand_listed,
        brand_in_stock: f.brand_in_stock,
        read_at: f.read_at,
      },
      ...(requireMode === 'report' ? { require_mode: 'report' } : {}),
    }, { modeRequired: requireMode === 'report' });
    if (result.kind === KIND.DECISION && token && result.mode === 'on') {
      admissions.set(result, Object.freeze({ host: read.host, brand: read.brand, market: read.market, token }));
    }
    return result;
  }

  /** The full checks after the answer: `admission` is the decision liveAdmission returned for an admission. */
  async function fullChecks({ requestId, admission, fullChecks: checks } = {}) {
    const adm = admissionSnapshot(admission);
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId) || !isPlainObject(checks) || !isPlainObject(admission)) {
      return { kind: KIND.NO_DECISION, code: 'bad_input' };
    }
    if (!adm) return { kind: KIND.NO_DECISION, code: 'no_admission_token' };
    const sent = {};
    for (const name of ['legal_identity', 'contact', 'shipping_policy', 'returns_policy']) {
      const c = checks[name];
      if (!isPlainObject(c)) return { kind: KIND.NO_DECISION, code: 'bad_input' };
      sent[name] = { found: c.found, source: c.source, read_at: c.read_at };
    }
    const { result } = await post('full_checks', FULL_PATH, {
      request_id: requestId, market: adm.market, seller_host: adm.host, brand: adm.brand,
      full_checks: sent, decision_token: adm.token,
    });
    return result;
  }

  /** The backend's admission mode and live-check fail action: read before any live admission is asked. */
  async function readMode() {
    const { result } = await post('mode', MODE_PATH, null, { method: 'GET', parse: modeOf });
    return result;
  }

  return { liveAdmission, fullChecks, readMode };
}

module.exports = { createSellerAdmissionClient, decisionOf, modeOf, admissionSnapshot, KIND, LIVE_PATH, FULL_PATH, MODE_PATH, MAX_TIMEOUT_MS };
