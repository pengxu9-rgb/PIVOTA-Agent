'use strict';

/*
 * The picker's server-to-server client for the backend's internal selection routes (pivota-backend
 * routes/agent_product_selections.py), modelled on src/agenpas/purchaseReader.js:
 *
 *   GET  {base}/agent/internal/commerce/product-selections/{id}               the row for the page
 *   POST {base}/agent/internal/commerce/product-selections/{id}/state         {version, action: draft|cancel, data?}
 *   POST {base}/agent/internal/commerce/product-selections/{id}/quote         {version, variant_id, door_read?}
 *   POST {base}/agent/internal/commerce/product-selections/{id}/eligibility   {variant_ids, door_reads?}
 *   POST {base}/agent/internal/commerce/product-selections/{id}/approve       {version, variant_id, unit_minor,
 *                                                                              display_hash, consent_version,
 *                                                                              door_read?}
 *     door_read / door_reads: the store's live UCP door answer (./router.js DOOR READ), only while its dial is on.
 *     X-Internal-Key: AGENPAS_INTERNAL_SELECTION_KEY    X-Agenpas-Agent-Id: the agent id the VERIFIED token names
 *
 * Outcomes: {kind: 'ok', status, body} (2xx with a JSON object) | {kind: 'refused', status, code} (a 4xx naming an
 * error: the backend's definite answer) | {kind: 'unavailable', code} (anything else: transport, timeout, 5xx,
 * malformed). Never throws. Logs: event, outcome, code, status; never an id, a header or a body.
 */

const { SELECTION_ID_RE } = require('./token');

const BASE_PATH = '/agent/internal/commerce/product-selections';
const ACTIONS = new Set(['state', 'quote', 'eligibility', 'approve']);
// The approve runs the backend's purchase create (catalog, click, one transaction): the create client's own budget.
const TIMEOUT_MS = Object.freeze({ read: 2000, state: 2000, quote: 5000, eligibility: 5000, approve: 5000 });
const MAX_BODY_CHARS = 128 * 1024;

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function errorOf(body) {
  if (!isPlainObject(body)) return null;
  if (isPlainObject(body.detail) && typeof body.detail.error === 'string') return body.detail.error;
  return typeof body.error === 'string' ? body.error : null;
}

/** @param {{ baseUrl: string, internalKey: () => string, fetchImpl?: Function, logger?: object }} deps */
function createSelectionBackend(deps = {}) {
  const baseUrl = String(deps.baseUrl || '').trim().replace(/\/+$/, '');
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch;
  const internalKey = typeof deps.internalKey === 'function' ? deps.internalKey : () => '';
  const logger = deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : null;

  function log(fields) {
    if (!logger) return;
    try {
      logger.warn({ event: 'product_selection_backend', ...fields }, 'product selection backend');
    } catch {
      // A logger fault never changes the answer.
    }
  }

  async function call(op, selectionId, agentId, body) {
    if (typeof selectionId !== 'string' || !SELECTION_ID_RE.test(selectionId)) return { kind: 'refused', status: 404, code: 'selection_not_found' };
    let key = '';
    try {
      key = String(internalKey() || '').trim();
    } catch {
      key = '';
    }
    if (!baseUrl || !key || typeof fetchImpl !== 'function') return { kind: 'unavailable', code: 'unconfigured' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS[op]);
    const url = `${baseUrl}${BASE_PATH}/${selectionId}${op === 'read' ? '' : `/${op}`}`;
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
    if (status >= 400 && status < 500 && code && /^[a-z_]{1,64}$/.test(code)) {
      return { kind: 'refused', status, code };
    }
    log({ op, outcome: 'unavailable', code: status >= 500 ? 'http_5xx' : `http_${status}`, http_status: status });
    return { kind: 'unavailable', code: status >= 500 ? 'http_5xx' : 'malformed', http_status: status };
  }

  return Object.freeze({
    read: (id, agentId) => call('read', id, agentId),
    ...Object.fromEntries([...ACTIONS].map((op) => [op, (id, agentId, body) => call(op, id, agentId, body)])),
  });
}

module.exports = { BASE_PATH, createSelectionBackend };
