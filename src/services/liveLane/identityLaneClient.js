'use strict';

/*
 * THE CLIENT FOR THE BACKEND'S LANE POINTERS (pivota-backend routes/identity_lane_intake.py; ADR-032 Amendment 1 item 7).
 * Used by the get_offers live lane's five-stage shadow only (./getOffersLiveShadow.js). It READS:
 *
 *   POST {PIVOTA_API_BASE}/internal/identity/v1/lane-pointers  {market, anchor, candidates[<=8]}
 *        -> 200 {mode, pointers, blocked}
 *
 * The write-back half (lane-intake) is not here and nothing here writes.
 *
 * LANE-POINTERS FAILS CLOSED (the backend's contract). Candidates go in chunks of 8 (CHUNK); a non-200 from ANY chunk, a
 * timeout, a body that never ends, a malformed body, a `blocked` pair that was not asked about, or a mode other than
 * `on` (shadow answers no blocked pairs, so it cannot say which are cannot-linked) is `{ ok: false }`, and the caller
 * then judges nothing of that run. The backend refuses a whole chunk for ONE key it cannot read, so the caller sends
 * only keys that liveListingRules made.
 *
 * THE KEY GOES ONLY TO OUR BACKEND, as the judge client's (./getOffersLiveLane.js createLiveLaneJudgeClient): the URL
 * is built under `baseUrl` (PIVOTA_API_BASE) and its origin must be one `allowedOrigins` names, checked BEFORE the key
 * is read; otherwise nothing is sent. Never throws, never rejects. Nothing here logs: a reason is a fixed code, and no
 * domain, id or body is in it.
 */

const POINTERS_PATH = '/internal/identity/v1/lane-pointers';
const CHUNK = 8;
const MIN_TIMEOUT_MS = 20;
const MAX_TIMEOUT_MS = 5000;
const MODES = Object.freeze(['on', 'shadow']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function endpointUnder(raw, path) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) return null;
  return { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}${path}`, origin: u.origin };
}

function chunks(list, size = CHUNK) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const keyOf = (c) => `${c.seller_domain}\u0000${c.store_product_id}\u0000${c.store_variant_id}`;

function clampTimeout(ms) {
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(Number(ms) || 0)));
}

/** The failure a status that is not 200 stands for. */
function statusReason(status) {
  if (status === 404) return 'pointers_off';
  if (status === 503) return 'pointers_unavailable';
  if (status === 400 || status === 413) return 'pointers_bad_request';
  if (status === 401 || status === 403) return 'pointers_auth_refused';
  return 'pointers_http';
}

/**
 * One chunk's answer, read: { ok: true, blocked: string[], pointerCount } or { ok: false, reason, mode }.
 * `mode` is the backend's, when it is one of its words.
 */
function readAnswer(body, part) {
  const mode = isObj(body) && MODES.includes(body.mode) ? body.mode : null;
  if (!mode || !Array.isArray(body.blocked) || !Array.isArray(body.pointers)) return { ok: false, reason: 'pointers_unparseable', mode };
  if (mode !== 'on') return { ok: false, reason: 'pointers_not_on', mode };
  const sent = new Set(part.map(keyOf));
  const blocked = body.blocked.map((x) => (isObj(x) ? keyOf(x) : null));
  // `blocked` is a subset of what this chunk sent; anything else is not an answer to our question.
  if (blocked.some((k) => k === null || !sent.has(k))) return { ok: false, reason: 'pointers_unparseable', mode };
  return { ok: true, blocked, pointerCount: body.pointers.length, mode };
}

/**
 * @param {{ baseUrl?: string|(() => string), allowedOrigins?: () => string[], fetchImpl?: Function,
 *           authHeaders?: () => object|null }} options
 */
function createIdentityLaneClient({ baseUrl, allowedOrigins, fetchImpl, authHeaders } = {}) {
  const base = () => { try { return typeof baseUrl === 'function' ? baseUrl() : baseUrl; } catch { return null; } };
  const originAllowed = (origin) => {
    let list;
    try { list = typeof allowedOrigins === 'function' ? allowedOrigins() : []; } catch { list = []; }
    return Array.isArray(list) && list.some((o) => typeof o === 'string' && o === origin);
  };
  function configured() {
    const e = endpointUnder(base(), POINTERS_PATH);
    return Boolean(e) && originAllowed(e.origin) && typeof fetchImpl === 'function' && typeof authHeaders === 'function';
  }

  async function send(url, headers, body, signal) {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        headers: { ...headers, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      return { failure: signal.aborted ? 'timeout' : 'network' };
    }
    const status = Number(res && res.status) || 0;
    if (status !== 200) return { status };
    let parsed = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    return signal.aborted ? { failure: 'timeout' } : { status, body: parsed };
  }

  /** One POST: { status, body? } or { failure }. Settles within `timeoutMs` even if the body never ends. */
  async function post(body, timeoutMs) {
    const e = endpointUnder(base(), POINTERS_PATH);
    if (!e || typeof fetchImpl !== 'function' || typeof authHeaders !== 'function') return { failure: 'not_configured' };
    if (!originAllowed(e.origin)) return { failure: 'origin_refused' };
    let headers;
    try { headers = authHeaders(); } catch { headers = null; }
    if (!isObj(headers)) return { failure: 'auth_unavailable' };
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { controller.abort(); resolve({ failure: 'timeout' }); }, clampTimeout(timeoutMs));
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    const call = send(e.url, headers, body, controller.signal).catch(() => ({ failure: 'network' }));
    try {
      return await Promise.race([call, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One chunk asked and read: what readAnswer answers, plus http_status. */
  async function ask(market, anchor, part, timeoutMs) {
    const a = await post({ market, anchor, candidates: part }, timeoutMs);
    if (a.failure) return { ok: false, reason: `pointers_${a.failure}`, mode: null, http_status: null };
    if (a.status !== 200) return { ok: false, reason: statusReason(a.status), mode: null, http_status: a.status || null };
    return { ...readAnswer(a.body, part), http_status: 200 };
  }

  /**
   * Is lane-pointers there and `on`? One call with no candidate: nothing about any seller is sent.
   * @returns {Promise<{ ok: boolean, reason: string, mode: string|null, http_status: number|null }>}
   */
  async function ready({ market, anchor } = {}, { timeoutMs } = {}) {
    const a = await ask(market, anchor, [], timeoutMs);
    return { ok: a.ok, reason: a.ok ? 'ok' : a.reason, mode: a.mode, http_status: a.http_status };
  }

  /**
   * The blocked keys among `candidates` (canonical form), in chunks of CHUNK asked side by side, within `timeoutMs`.
   * @returns {Promise<{ ok: boolean, reason: string, blocked: Set<string>, pointer_count: number, chunks: number,
   *                     mode: string|null, http_status: number|null }>}
   */
  async function pointers({ market, anchor, candidates } = {}, { timeoutMs } = {}) {
    const parts = chunks(Array.isArray(candidates) ? candidates : []);
    const answers = await Promise.all(parts.map((part) => ask(market, anchor, part, timeoutMs)));
    const failed = answers.find((a) => !a.ok);
    if (failed) {
      return { ok: false, reason: failed.reason, blocked: new Set(), pointer_count: 0, chunks: parts.length, mode: failed.mode, http_status: failed.http_status };
    }
    return {
      ok: true,
      reason: 'ok',
      blocked: new Set(answers.flatMap((a) => a.blocked)),
      pointer_count: answers.reduce((n, a) => n + a.pointerCount, 0),
      chunks: parts.length,
      mode: answers.length ? 'on' : null,
      http_status: answers.length ? 200 : null,
    };
  }

  return { configured, ready, pointers };
}

module.exports = { createIdentityLaneClient, chunks, keyOf, POINTERS_PATH, CHUNK };
