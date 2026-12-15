'use strict';

/*
 * The basket page's server-to-server client for the backend's internal basket routes (pivota-backend
 * routes/agent_product_baskets.py), in the picker client's shape (src/selection/backend.js):
 *
 *   GET  {base}/agent/internal/commerce/baskets/{id}            the basket for the page
 *   POST {base}/agent/internal/commerce/baskets/{id}/state      {version, action: draft|cancel|remove_store, ...}
 *   POST {base}/agent/internal/commerce/baskets/{id}/check      {version, store_no, variants}
 *   POST {base}/agent/internal/commerce/baskets/{id}/presence   {version, limits, line_set_digest, display_hash,
 *                                                                consent_version}: start the buyer's passkey
 *   POST {base}/agent/internal/commerce/baskets/{id}/approve    {version, limits, line_set_digest, display_hash,
 *                                                                consent_version, presence_ref}
 *   POST {base}/agent/internal/commerce/baskets/{id}/stores/{n}/presence    {store_version, limit_minor}
 *   POST {base}/agent/internal/commerce/baskets/{id}/stores/{n}/reapprove   {store_version, limit_minor, presence_ref}
 *   POST {base}/agent/internal/commerce/baskets/{id}/stores/{n}/skip        {store_version}
 *     X-Internal-Key: AGENPAS_INTERNAL_SELECTION_KEY    X-Agenpas-Agent-Id: the agent id the VERIFIED token names
 *
 * Outcomes: {kind: 'ok', status, body} | {kind: 'refused', status, code, line_no?} (a 4xx naming an error; a check
 * refusal names its line) | {kind: 'unavailable', code}. Never throws. Logs: op, outcome, code, status; never an id,
 * a header or a body.
 */

const { BASKET_ID_RE } = require('./token');

const BASE_PATH = '/agent/internal/commerce/baskets';
const OPS = new Set(['state', 'check', 'presence', 'approve']);
// A check prices every line of one store through the catalog: the picker quote's budget per line, at most 20 lines.
const TIMEOUT_MS = Object.freeze({ read: 2000, state: 2000, check: 15000, presence: 5000, approve: 5000, reapprove: 5000, skip: 2000 });
const MAX_BODY_CHARS = 256 * 1024;

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function errorOf(body) {
  if (!isPlainObject(body)) return null;
  if (isPlainObject(body.detail) && typeof body.detail.error === 'string') return body.detail.error;
  return typeof body.error === 'string' ? body.error : null;
}

/** @param {{ baseUrl: string, internalKey: () => string, fetchImpl?: Function, logger?: object }} deps */
function createBasketBackend(deps = {}) {
  const baseUrl = String(deps.baseUrl || '').trim().replace(/\/+$/, '');
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch;
  const internalKey = typeof deps.internalKey === 'function' ? deps.internalKey : () => '';
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;

  function log(fields) {
    if (!logger) return;
    try {
      logger.warn({ event: 'basket_backend', ...fields }, 'basket backend');
    } catch {
      // A logger fault never changes the answer.
    }
  }

  async function call(op, basketId, agentId, body, storeNo) {
    if (typeof basketId !== 'string' || !BASKET_ID_RE.test(basketId)) return { kind: 'refused', status: 404, code: 'basket_not_found' };
    let key = '';
    try {
      key = String(internalKey() || '').trim();
    } catch {
      key = '';
    }
    if (!baseUrl || !key || typeof fetchImpl !== 'function') return { kind: 'unavailable', code: 'unconfigured' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS[op]);
    if (storeNo !== undefined && !(Number.isSafeInteger(storeNo) && storeNo >= 1 && storeNo <= 5)) return { kind: 'refused', status: 404, code: 'basket_not_found' };
    const url = `${baseUrl}${BASE_PATH}/${basketId}${storeNo !== undefined ? `/stores/${storeNo}` : ''}${op === 'read' ? '' : `/${op}`}`;
    let status;
    let parsed;
    try {
      const res = await fetchImpl(url, {
        method: op === 'read' ? 'GET' : 'POST',
        headers: {
          'X-Internal-Key': key, 'X-Agenpas-Agent-Id': agentId, Accept: 'application/json',
          ...(op === 'read' ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(op === 'read' ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
        redirect: 'error',
      });
      status = Number(res && res.status);
      let text = '';
      try {
        text = typeof res.text === 'function' ? await res.text() : '';
      } catch {
        text = '';
      }
      try {
        parsed = text.length > MAX_BODY_CHARS ? undefined : JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    } catch (err) {
      const code = controller.signal.aborted || (err && err.name === 'AbortError') ? 'timeout' : 'transport';
      log({ op, outcome: 'unavailable', code });
      return { kind: 'unavailable', code };
    } finally {
      clearTimeout(timer);
    }
    if (status >= 200 && status < 300 && isPlainObject(parsed)) return { kind: 'ok', status, body: parsed };
    const code = errorOf(parsed);
    if (status >= 400 && status < 500 && code && /^[a-z0-9_]{1,64}$/.test(code)) {
      const lineNo = isPlainObject(parsed) && Number.isSafeInteger(parsed.line_no) ? parsed.line_no : null;
      return { kind: 'refused', status, code, ...(lineNo ? { line_no: lineNo } : {}) };
    }
    log({ op, outcome: 'unavailable', code: status >= 500 ? 'http_5xx' : `http_${status}`, http_status: status });
    return { kind: 'unavailable', code: status >= 500 ? 'http_5xx' : 'malformed', http_status: status };
  }

  return Object.freeze({
    read: (id, agentId) => call('read', id, agentId),
    ...Object.fromEntries([...OPS].map((op) => [op, (id, agentId, body) => call(op, id, agentId, body)])),
    storePresence: (id, agentId, storeNo, body) => call('presence', id, agentId, body, storeNo),
    reapproveStore: (id, agentId, storeNo, body) => call('reapprove', id, agentId, body, storeNo),
    skipStore: (id, agentId, storeNo, body) => call('skip', id, agentId, body, storeNo),
  });
}

module.exports = { BASE_PATH, createBasketBackend };
