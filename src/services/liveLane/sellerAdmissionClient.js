'use strict';

/*
 * The client for the backend's agent admission of a seller found live (pivota-backend
 * routes/internal_seller_admission.py, ADR-033 Amendment 1 and 2):
 *
 *   POST {PIVOTA_API_BASE}/internal/sellers/v1/live-admission   {request_id, market, seller_host, brand, door_facts}
 *   POST {PIVOTA_API_BASE}/internal/sellers/v1/full-checks      {request_id, market, seller_host, brand, full_checks}
 *
 * Both are service-caller only: the backend takes the gateway's OWN key (get_agent_context, then
 * routes.agent_auth._is_service_caller). This module is handed that key's headers (`authHeaders`), the same way the
 * storefront hand-off record client is (src/server.js getStorefrontHandoffClient: PIVOTA_API_KEY through
 * buildInvokeUpstreamAuthHeaders({ forceInternalFallback: true, forwardAgentUserJwt: false, forwardBuyerRef: false }),
 * over privateBackendHop.wrapFetch). Wiring it into get_offers is a later PR (P6); nothing calls this yet.
 *
 * WHAT AN ANSWER MEANS, read from the HTTP STATUS (the backend wraps an error body as {status, error, detail}, so a
 * body is read only on a 200):
 *   200 with a well-formed decision   { kind: 'decision', show, tier, reason, checks_stage, mode, written }
 *   404                               { kind: 'off' }: SELLER_ADMISSION_AGENT is off on the backend
 *   anything else, a timeout, a malformed 200, no key, no base URL
 *                                     { kind: 'no_decision', code, http_status? }
 * A caller shows a seller only on { kind: 'decision', show: true }, and `show` is true only when the backend's mode is
 * `on` (in `report` the backend answers show=false; this client also refuses a `show: true` from any other mode).
 *
 * The gateway computes no brand key and no registrable domain: it sends the seller host and the brand as the catalog
 * result and the request named them. Never throws. Logs carry an op, an outcome, a code and a status only: never a
 * host, a brand, a body or a header.
 */

const LIVE_PATH = '/internal/sellers/v1/live-admission';
const FULL_PATH = '/internal/sellers/v1/full-checks';
const DEFAULT_TIMEOUT_MS = 1500;
const MAX_TIMEOUT_MS = 2000;
const MIN_TIMEOUT_MS = 50;

const KIND = Object.freeze({ DECISION: 'decision', OFF: 'off', NO_DECISION: 'no_decision' });
const TOKEN_RE = /^[a-z][a-z0-9_:,]{0,95}$/;
const TIERS = new Set(['brand_own', 'authorised', 'verified_retailer', 'established', 'unverified', 'excluded']);
const STAGES = new Set(['live', 'full']);
const MODES = new Set(['on', 'report']);
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

/** A 200's body as a decision, or null when it is not one. */
function decisionOf(body) {
  if (!isPlainObject(body)) return null;
  const { show, tier, reason, mode } = body;
  const stage = body.checks_stage === undefined ? null : body.checks_stage;
  if (typeof show !== 'boolean' || typeof tier !== 'string' || !TIERS.has(tier)) return null;
  if (typeof reason !== 'string' || !TOKEN_RE.test(reason) || typeof mode !== 'string' || !MODES.has(mode)) return null;
  if (stage !== null && !STAGES.has(stage)) return null;
  return {
    kind: KIND.DECISION,
    show: show === true && mode === 'on',
    tier,
    reason,
    checks_stage: stage,
    mode,
    written: body.written === true,
  };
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

  async function post(op, path, body) {
    if (!baseUrl || !fetchImpl || !/^https?:\/\//.test(baseUrl)) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: 'unconfigured' });
      return { kind: KIND.NO_DECISION, code: 'unconfigured' };
    }
    let headers;
    try { headers = authHeaders(); } catch { headers = null; }
    if (!isPlainObject(headers)) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: 'no_service_key' });
      return { kind: KIND.NO_DECISION, code: 'no_service_key' };
    }
    const controller = new AbortController();
    // NOT unref()'d: an unref'd timer behind an awaited fetch lets the loop drain and the deadline never fires.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status;
    let text = '';
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST',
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
      return { kind: KIND.NO_DECISION, code };
    } finally {
      clearTimeout(timer);
    }
    if (status === 404) {
      log('info', { op, outcome: KIND.OFF, http_status: status });
      return { kind: KIND.OFF };
    }
    if (status !== 200) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: `http_${Number.isFinite(status) ? status : 'unknown'}`, http_status: status });
      return { kind: KIND.NO_DECISION, code: 'http_status', http_status: Number.isFinite(status) ? status : null };
    }
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    const decision = decisionOf(parsed);
    if (!decision) {
      log('warn', { op, outcome: KIND.NO_DECISION, code: 'malformed', http_status: status });
      return { kind: KIND.NO_DECISION, code: 'malformed', http_status: status };
    }
    log('info', { op, outcome: KIND.DECISION, reason: decision.reason, show: decision.show, http_status: status });
    return decision;
  }

  function common(fields) {
    const { requestId, market, sellerHost, brand } = isPlainObject(fields) ? fields : {};
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) return null;
    if (typeof market !== 'string' || !/^[A-Z]{2}$/.test(market)) return null;
    if (typeof sellerHost !== 'string' || !sellerHost || sellerHost.length > 253) return null;
    if (typeof brand !== 'string' || !brand.trim() || brand.length > 200) return null;
    return { request_id: requestId, market, seller_host: sellerHost, brand };
  }

  /** The live checks of one request. `doorFacts` is sellerDoorFacts' `door_facts`. */
  async function liveAdmission(fields = {}) {
    const base = common(fields);
    if (!base || !isPlainObject(fields.doorFacts)) return { kind: KIND.NO_DECISION, code: 'bad_input' };
    const f = fields.doorFacts;
    return post('live_admission', LIVE_PATH, {
      ...base,
      door_facts: {
        store_answered: f.store_answered,
        currency: f.currency,
        brand_listed: f.brand_listed,
        brand_in_stock: f.brand_in_stock,
        read_at: f.read_at,
      },
    });
  }

  /** The full checks after the answer. `fullChecks` is sellerFullChecks' output. */
  async function fullChecks(fields = {}) {
    const base = common(fields);
    if (!base || !isPlainObject(fields.fullChecks)) return { kind: KIND.NO_DECISION, code: 'bad_input' };
    const checks = {};
    for (const name of ['legal_identity', 'contact', 'shipping_policy', 'returns_policy']) {
      const c = fields.fullChecks[name];
      if (!isPlainObject(c)) return { kind: KIND.NO_DECISION, code: 'bad_input' };
      checks[name] = { found: c.found, source: c.source, read_at: c.read_at };
    }
    return post('full_checks', FULL_PATH, { ...base, full_checks: checks });
  }

  return { liveAdmission, fullChecks };
}

module.exports = { createSellerAdmissionClient, decisionOf, KIND, LIVE_PATH, FULL_PATH, MAX_TIMEOUT_MS };
