'use strict';

/*
 * The Shop Pay rail's four calls from the AgenPas page to the backend (pivota-backend ADR-036, S1 PR 5), server to
 * server, each with a key DEDICATED to its pair of routes (never the read or consent key):
 *
 *   POST {PIVOTA_API_BASE}/agent/internal/commerce/purchases/{id}/shop-pay/login        AGENPAS_SHOP_PAY_LOGIN_KEY
 *     X-Agenpas-Agent-Id (the verified link's), no body
 *     200 {authorize_url, binding, expires_at}   409 {error}: login_closed | consent_required   404   503
 *   POST {PIVOTA_API_BASE}/agent/internal/commerce/shop-pay/login/callback              AGENPAS_SHOP_PAY_LOGIN_KEY
 *     {state, binding, code} or {state, binding, error}: the purchase and the agent come from the SIGNED state
 *     200 {purchase_id, signed_in: true}         4xx/5xx {error}: shop_pay_login.REFUSAL_STATUS
 *   GET  {PIVOTA_API_BASE}/agent/internal/commerce/purchases/{id}/shop-pay/review       AGENPAS_SHOP_PAY_CHECKOUT_KEY
 *     200 {total_minor, ..., ship_to, pay_with, checkout_fingerprint, terms_version, pay_by}
 *     409 review_closed | checkout_changed   503 review_unavailable   404
 *   POST {PIVOTA_API_BASE}/agent/internal/commerce/purchases/{id}/shop-pay/pay          AGENPAS_SHOP_PAY_CHECKOUT_KEY
 *     exactly {total_minor, currency, instrument_label, checkout_fingerprint, terms_version}
 *     202 {accepted: true}   409 pay_closed   400 pay_invalid   404   503
 *
 * THE BUYER'S CONSENT TO PAY. The backend's review and pay routes are scoped by the agent id only: they ignore the
 * agent-user ref (as every AgenPas route does). The buyer binding is the LINK TOKEN: router.js calls these only for a
 * request carrying a valid, unexpired link signed for THIS purchase (and, for the Pay tap, only while the page's own
 * fresh read offers the review). Nothing here is reachable another way.
 *
 * Outcomes: { kind: 'ok', body } | { kind: 'refused', code, status } | { kind: 'not_found' } | { kind: 'unavailable',
 * code }. Never throws. Logs carry an op, an outcome, a code and an HTTP status: never an id, a key, a token, a code
 * from Shop, a binding, an address or a body.
 */

const PURCHASE_ID_RE = /^(?:pp|sp)_[0-9a-f]{24}$/;
const INTERNAL_BASE = '/agent/internal/commerce';
const CODE_RE = /^[a-z_]{1,48}$/;
const MAX_BODY_CHARS = 16 * 1024;
// The sign-in start may read Shop's metadata; the callback exchanges the code with Shop, then the store: the longest.
// The review reads the store's checkout live. All well inside the edge's ~13 s first-byte limit.
const TIMEOUT_MS = Object.freeze({ login: 6000, callback: 9000, review: 6000, pay: 3000 });

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function reasonOf(body) {
  if (!isPlainObject(body)) return null;
  const raw = isPlainObject(body.detail) && typeof body.detail.error === 'string' ? body.detail.error : body.error;
  return typeof raw === 'string' && CODE_RE.test(raw) ? raw : null;
}

/**
 * @param {{ baseUrl: string, loginKey: () => string, checkoutKey: () => string, fetchImpl?: Function,
 *           logger?: object, timeoutMs?: object }} deps
 */
function createBackendShopPayClient(deps = {}) {
  const baseUrl = String(deps.baseUrl || '').trim().replace(/\/+$/, '');
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch;
  const keyOf = (fn) => {
    try {
      return typeof fn === 'function' ? String(fn() || '').trim() : '';
    } catch {
      return '';
    }
  };
  const timeouts = { ...TIMEOUT_MS, ...(isPlainObject(deps.timeoutMs) ? deps.timeoutMs : {}) };
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;

  function log(level, fields) {
    if (!logger) return;
    const fn = typeof logger[level] === 'function' ? logger[level] : logger.warn;
    try {
      fn.call(logger, { event: 'agenpas_shop_pay', ...fields }, 'agenpas shop pay');
    } catch {
      // A logger fault never changes the answer.
    }
  }

  /** One call. `op` names it in logs; `key` is the route pair's own. Resolves { status, body } or an outcome. */
  async function call(op, { method, path, key, agentId, body }) {
    if (!baseUrl || !key || typeof fetchImpl !== 'function') {
      log('warn', { op, outcome: 'unavailable', code: 'unconfigured' });
      return { outcome: { kind: 'unavailable', code: 'unconfigured' } };
    }
    const headers = { 'X-Internal-Key': key, Accept: 'application/json' };
    if (agentId !== undefined) headers['X-Agenpas-Agent-Id'] = agentId;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    // NOT unref()'d: an unref'd timer behind an awaited fetch lets the loop drain and the deadline never fires.
    const timer = setTimeout(() => controller.abort(), Math.max(50, Math.min(Number(timeouts[op]) || 3000, 10000)));
    try {
      const res = await fetchImpl(`${baseUrl}${INTERNAL_BASE}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
        redirect: 'error',
      });
      const status = Number(res && res.status);
      let text = '';
      try {
        text = typeof res.text === 'function' ? await res.text() : '';
      } catch {
        text = '';
      }
      return { status, body: text.length > MAX_BODY_CHARS ? undefined : parseJson(text) };
    } catch (err) {
      const code = controller.signal.aborted || (err && err.name === 'AbortError') ? 'timeout' : 'transport';
      log('warn', { op, outcome: 'unavailable', code });
      return { outcome: { kind: 'unavailable', code } };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A refusal the backend named at a 4xx, not_found, or unavailable. */
  function refusalOf(op, status, body) {
    if (status === 404) {
      log('info', { op, outcome: 'not_found', http_status: status });
      return { kind: 'not_found' };
    }
    const code = reasonOf(body);
    if (status >= 400 && status < 500 && code) {
      log('info', { op, outcome: 'refused', code, http_status: status });
      return { kind: 'refused', code, status };
    }
    const unavailable = status >= 200 && status < 300 ? 'malformed' : `http_${Number.isFinite(status) ? status : 'unknown'}`;
    log('warn', { op, outcome: 'unavailable', code: unavailable, http_status: status });
    return { kind: 'unavailable', code: unavailable };
  }

  function claimsOk(claims) {
    return Boolean(claims && typeof claims.purchaseId === 'string' && PURCHASE_ID_RE.test(claims.purchaseId)
      && typeof claims.agentId === 'string' && claims.agentId !== '');
  }

  /** Start the buyer's Shop sign-in: { kind: 'ok', body: {authorize_url, binding, expires_at} } or a refusal. */
  async function startLogin(claims) {
    if (!claimsOk(claims)) return { kind: 'not_found' };
    const r = await call('login', {
      method: 'POST', path: `/purchases/${claims.purchaseId}/shop-pay/login`, key: keyOf(deps.loginKey),
      agentId: claims.agentId,
    });
    if (r.outcome) return r.outcome;
    const b = r.body;
    if (r.status === 200 && isPlainObject(b) && typeof b.authorize_url === 'string' && typeof b.binding === 'string'
      && typeof b.expires_at === 'string') {
      log('info', { op: 'login', outcome: 'ok', http_status: r.status });
      return { kind: 'ok', body: { authorize_url: b.authorize_url, binding: b.binding, expires_at: b.expires_at } };
    }
    return refusalOf('login', r.status, b);
  }

  /** What Shop sent back, with the browser's binding: { kind: 'ok' } once the token is sealed, or a refusal. */
  async function finishLogin({ state, binding, code, error } = {}) {
    const body = code !== undefined ? { state, binding, code } : { state, binding, error };
    const r = await call('callback', {
      method: 'POST', path: '/shop-pay/login/callback', key: keyOf(deps.loginKey), body,
    });
    if (r.outcome) return r.outcome;
    if (r.status === 200 && isPlainObject(r.body) && r.body.signed_in === true) {
      log('info', { op: 'callback', outcome: 'ok', http_status: r.status });
      return { kind: 'ok', body: { signed_in: true } };
    }
    // A 404 here is the backend's purchase_not_found: the page says the same as any other refusal.
    if (r.status === 404) return { kind: 'refused', code: 'purchase_not_found', status: 404 };
    return refusalOf('callback', r.status, r.body);
  }

  /** The store's checkout as the buyer will pay it: { kind: 'ok', body } or a refusal. */
  async function review(claims) {
    if (!claimsOk(claims)) return { kind: 'not_found' };
    const r = await call('review', {
      method: 'GET', path: `/purchases/${claims.purchaseId}/shop-pay/review`, key: keyOf(deps.checkoutKey),
      agentId: claims.agentId,
    });
    if (r.outcome) return r.outcome;
    if (r.status === 200 && isPlainObject(r.body)) {
      log('info', { op: 'review', outcome: 'ok', http_status: r.status });
      return { kind: 'ok', body: r.body };
    }
    return refusalOf('review', r.status, r.body);
  }

  /** The buyer's Pay tap, exactly as the page showed it: { kind: 'ok' } once recorded, or a refusal. */
  async function pay(claims, tap) {
    if (!claimsOk(claims)) return { kind: 'not_found' };
    const r = await call('pay', {
      method: 'POST', path: `/purchases/${claims.purchaseId}/shop-pay/pay`, key: keyOf(deps.checkoutKey),
      agentId: claims.agentId, body: tap,
    });
    if (r.outcome) return r.outcome;
    if (r.status === 202 && isPlainObject(r.body) && r.body.accepted === true) {
      log('info', { op: 'pay', outcome: 'ok', http_status: r.status });
      return { kind: 'ok', body: { accepted: true } };
    }
    return refusalOf('pay', r.status, r.body);
  }

  return Object.freeze({ startLogin, finishLogin, review, pay });
}

module.exports = { INTERNAL_BASE, createBackendShopPayClient };
