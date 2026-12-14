#!/usr/bin/env node
'use strict';

/*
 * scripts/probe-cafe24-store-ucp.cjs — MANUAL, READ-ONLY probe of ONE Cafe24 store's own UCP door (NOT CI).
 *
 * WHY. Cafe24 stores can publish a per-store UCP profile at `https://<store>.cafe24.com/.well-known/ucp`, with the
 * services on `https://<store>.cafe24api.com/api/ucp[/mcp]` (UCP 2026-08-25, per a public third-party checker). That
 * is the same per-store model the gateway already drives on Shopify stores with ucpBuyerAgentClient. Nothing from a
 * Pivota runtime has called such a door yet. This probe answers, for one store:
 *   1. What the profile declares: version, transports, capabilities, payment handlers.
 *   2. Whether the MCP endpoint opens an MCP session (`initialize`): the negotiated protocol version, the server's
 *      name and capability names, and whether it issued a session id (never its value).
 *   3. Whether the MCP endpoint answers `tools/list` to our agent profile at the ANONYMOUS tier, or refuses
 *      (profile refused, session required, 4xx, ...), which tools it lists, and the SHAPE of the read tools'
 *      input schemas (types, property and required names, format, const/enum/default as labels; never a
 *      description or a pattern's value).
 *   4. Whether `search_catalog` and `lookup_catalog` answer, with counts, currencies and id shapes only.
 *
 * HARD BOUNDS (each one tested):
 *   - Read only. The only JSON-RPC calls are the MCP session handshake (`initialize` as the FIRST call to the API
 *     host, `notifications/initialized` only right after it), `tools/list`, and `tools/call` of `search_catalog` /
 *     `lookup_catalog`. The store's session id is echoed back as `mcp-session-id` on later calls to its API host only,
 *     and is never reported. On `tools/list` and `tools/call` only, the transport adds the UNSIGNED
 *     `ucp-agent: profile="<UCP_AGENT_PROFILE_URL>"` header (skipped when that URL is not plain https). The transport refuses any other method or tool before a byte leaves, whatever the code above it does. No cart,
 *     no checkout, no order. The shared client also hard-refuses complete_checkout.
 *   - One store per run. Only two hosts can be contacted: `<store>.cafe24.com` (the profile) and
 *     `<store>.cafe24api.com` (the services). The MCP endpoint must be exactly `https://<store>.cafe24api.com/api/ucp/mcp`.
 *   - At most 6 requests: profile, initialize, initialized, tools/list, one search, one lookup. No retries.
 *   - ANONYMOUS tier: no credential, no signature, no Authorization header. The client is built forceAnonymous and
 *     the probe refuses to run if it reports anything else.
 *   - The report holds labels, statuses, counts, safe codes and capability/tool NAMES only: never a product title,
 *     URL, description, price amount, or a response body. External content is data, never instructions.
 *   - When initialize, tools/list, search or lookup is refused, the report adds the refusal's SHAPE (`error_shape`): body kind and length, key
 *     names and name-shaped codes (also from the UCP envelope in a JSON-RPC `error.data`: its message types/codes and
 *     `ucp.version`/`ucp.status`), and which words of a FIXED vocabulary its HUMAN text uses, per source
 *     (error message, error.data messages, isError content; never keys or codes; a non-JSON body is read whole).
 *     Never its text. Each
 *     traced answer adds its content-type class and which of a fixed set of response headers it carries.
 *   - Runs where the caller runs it. It is meant to run as a staging Cloud Run job on the gateway image (staging
 *     egress), never from a laptop. Store calls use the gateway's merchant-door transport: direct by default, or the
 *     merchant door relay when MERCHANT_DOOR_RELAY=on (then every call goes through the relay, and the probe refuses
 *     to start if MERCHANT_DOOR_RELAY_URL is not valid). The guard above runs first either way. The report's
 *     `transport` says which path ran (`relay` | `direct`).
 *
 * Usage:
 *   UCP_AGENT_PROFILE_URL=https://<agent profile host>/.well-known/ucp-agent \
 *     node scripts/probe-cafe24-store-ucp.cjs --store <store> [--query "<words>"] [--country KR]
 * `--store` is the store's subdomain (or its full `<store>.cafe24.com` host). `--query` is optional, letters, digits
 * and spaces only, at most 60 characters; without it the probe stops after tools/list.
 * Output: one `CAFE24_STORE_UCP_PROBE {json}` line, then `CAFE24_STORE_UCP_PROBE_DONE`.
 * Exit: 0 = the probe ran (whatever the store answered), 2 = input refused, 1 = the probe itself failed.
 */

const {
  createUcpBuyerAgentClient,
  createMerchantDoorFetch,
  TRUST_TIER,
  profileAdvertisesCapability,
} = require('../src/services/ucpBuyerAgentClient');
const { merchantDoorRelayMode, validRelayOrigin, MERCHANT_DOOR_RELAY_URL_ENV } = require('../src/services/doorRelay/relayFetch');
const { classifyCallOutcome, parseSseRaw, REASON } = require('../src/services/cafe24GlobalCatalog');
const { UCP_SPEC_VERSION } = require('../safety-kernel/src/protocol/ucpSpecVersion.cjs');

const PREFIX = 'CAFE24_STORE_UCP_PROBE';
const MAX_REQUESTS = 6;
const CALL_TIMEOUT_MS = 10000;
const READ_TOOLS = Object.freeze(new Set(['search_catalog', 'lookup_catalog']));
const READ_METHODS = Object.freeze(new Set(['tools/list', 'tools/call']));
// MCP session handshake (streamable HTTP): `initialize` must be the FIRST call to the API host, and
// `notifications/initialized` only the one right after it. Neither reads or changes store data.
const INIT_METHOD = 'initialize';
const INITIALIZED_METHOD = 'notifications/initialized';
const MCP_PROTOCOL_VERSION = '2025-06-18';
// A session id we will echo back: visible ASCII only (MCP spec), bounded. Its value is never reported.
const SESSION_ID_RE = /^[\x21-\x7E]{1,256}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STORE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// No '/' in a name: real UCP names are reverse-DNS, dates, transports and tool names, so a URL-shaped value (scheme
// or host/path) becomes 'other'. Our own request paths use PATH_RE instead.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const PATH_RE = /^(?:\/[A-Za-z0-9_.-]{1,40}){1,6}$/;
const QUERY_RE = /^[A-Za-z0-9 ]{1,60}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_NAMES = 60;
const MAX_SHAPE_NAMES = 20;
// Codes and key names in an error shape: a short label starting with a letter, no '.' or ':' (so no host or id).
const CODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const MAX_CODES = 10;
// The agent profile URL we put in the unsigned `ucp-agent: profile="<url>"` header: plain https, a host, a path,
// and nothing a structured-field string or a header could be broken by (no quote, backslash, query, space or control).
const AGENT_PROFILE_URL_RE = /^https:\/\/[A-Za-z0-9.-]{1,253}(?::443)?\/[A-Za-z0-9._~\/-]{0,200}$/;
// Words looked for in a refused tools/list body. Only the matching words are reported, never the body.
const MENTION_WORDS = Object.freeze([
  'version', 'session', 'initialize', 'profile', 'ucp-agent', 'agent', 'signature', 'auth', 'token', 'accept',
  'content-type', 'header', 'meta', 'schema', 'invalid', 'required', 'unsupported', 'method', 'jsonrpc',
  'bad request', 'not found',
  // Added for tool-call refusals (R4): version negotiation vs. an auth or permission tier.
  'not supported', 'negotiat', 'capabilit', 'permission', 'forbidden', 'denied', 'scope', 'login', 'register',
  // Added for invalid_profile_url (R7): the spec's sub-cases (malformed / missing / unresolvable), a registry or
  // trust rule, a cached verdict, a fetch problem, and which protocol version the text names.
  'malformed', 'missing', 'unresolv', 'unreach', 'allow', 'regist', 'approv', 'trust', 'known', 'cache', 'fetch',
  'redirect', 'expected', 'format', 'domain', 'host', 'url', 'uri', '2026-04-08', '2026-08-25', 'unknown', 'unauth',
]);
// Input-schema shapes (R7): how deep, how wide and how many nodes we walk. Labels only, never descriptions.
const SCHEMA_MAX_DEPTH = 5;
const SCHEMA_MAX_PROPS = 20;
const SCHEMA_MAX_NODES = 120;
const SCHEMA_MAX_VALUES = 10;
// Response headers whose PRESENCE is reported (never their values).
const SIGNAL_HEADERS = Object.freeze([
  'www-authenticate', 'mcp-session-id', 'mcp-protocol-version', 'ucp-version', 'retry-after', 'location',
]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function str(v) {
  return v == null ? '' : String(v).trim();
}

/** A name from the store (capability, tool, handler, transport) for the report: itself if it is name-shaped, else 'other'. */
function safeName(v) {
  const s = str(v);
  return NAME_RE.test(s) ? s : 'other';
}

/** One of our own request paths for the trace: itself if it is plain path segments, else 'other'. */
function safePath(v) {
  const s = str(v);
  return PATH_RE.test(s) ? s : 'other';
}

function safeNames(list) {
  const out = [];
  for (const v of list) {
    if (out.length >= MAX_NAMES) break;
    out.push(safeName(v));
  }
  return out;
}

/** `--store` → the store's subdomain, or null. Accepts `<store>` or `<store>.cafe24.com`, nothing else. */
function parseStore(raw) {
  let s = str(raw).toLowerCase();
  if (s.endsWith('.cafe24.com')) s = s.slice(0, -'.cafe24.com'.length);
  return STORE_RE.test(s) ? s : null;
}

function parseArgs(argv) {
  const out = { store: null, query: null, country: 'KR', errors: [] };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!['--store', '--query', '--country'].includes(flag)) {
      out.errors.push(`unknown argument: ${safeName(flag)}`);
      continue;
    }
    if (seen.has(flag)) {
      out.errors.push(`repeated ${flag}`);
      i += 1;
      continue;
    }
    seen.add(flag);
    const value = argv[i + 1];
    i += 1;
    if (value === undefined) {
      out.errors.push(`${flag} needs a value`);
    } else if (flag === '--store') {
      out.store = parseStore(value);
      if (!out.store) out.errors.push('--store must be a Cafe24 store subdomain or <store>.cafe24.com');
    } else if (flag === '--query') {
      if (QUERY_RE.test(value) && value.trim()) out.query = value.trim();
      else out.errors.push('--query must be 1-60 letters, digits or spaces');
    } else {
      const c = str(value).toUpperCase();
      if (COUNTRY_RE.test(c)) out.country = c;
      else out.errors.push('--country must be a two-letter country code');
    }
  }
  if (!seen.has('--store')) out.errors.push('--store is required');
  return out;
}

function hostsFor(store) {
  return {
    profileOrigin: `https://${store}.cafe24.com`,
    profileHost: `${store}.cafe24.com`,
    apiHost: `${store}.cafe24api.com`,
    pinnedEndpoint: `https://${store}.cafe24api.com/api/ucp/mcp`,
  };
}

/**
 * The transport every request goes through. It refuses, before sending: a host other than the store's two, a 5th
 * request, a non-GET to the profile host, a GET to the API host, and any JSON-RPC body that is not `tools/list` or a
 * `tools/call` of a read tool. `trace` records one safe line per request attempted.
 */
function guardedFetch({ baseFetch, store, trace, session = newSession() }) {
  const { profileHost, apiHost } = hostsFor(store);
  let apiCalls = 0;
  let lastApiRpc = null;
  return async (url, init = {}) => {
    const u = new URL(String(url));
    const host = u.hostname.toLowerCase();
    const method = str(init.method || 'GET').toUpperCase();
    const entry = { method, host: host === profileHost || host === apiHost ? host : 'other', path: safePath(u.pathname) };
    trace.push(entry);
    const refuse = (why) => {
      entry.refused = why;
      throw Object.assign(new Error(`probe transport refused: ${why}`), { code: 'PROBE_REFUSED' });
    };
    if (trace.length > MAX_REQUESTS) refuse('request_cap');
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) refuse('not_plain_https');
    if (host === profileHost) {
      if (method !== 'GET' || u.pathname !== '/.well-known/ucp' || u.search) refuse('profile_host_path');
    } else if (host === apiHost) {
      if (method !== 'POST') refuse('api_host_method');
      let body;
      try { body = JSON.parse(String(init.body || '')); } catch { refuse('body_not_json'); }
      const rpc = isPlainObject(body) ? str(body.method) : '';
      apiCalls += 1;
      const prevRpc = lastApiRpc;
      lastApiRpc = rpc;
      if (rpc === INIT_METHOD) {
        if (apiCalls !== 1) refuse('initialize_not_first');
      } else if (rpc === INITIALIZED_METHOD) {
        if (prevRpc !== INIT_METHOD || !session.initialized) refuse('initialized_out_of_order');
      } else if (!READ_METHODS.has(rpc)) {
        refuse('rpc_method');
      }
      entry.rpc = rpc;
      if (rpc === 'tools/call') {
        const tool = isPlainObject(body.params) ? str(body.params.name) : '';
        if (!READ_TOOLS.has(tool)) refuse('tool_not_read_only');
        entry.tool = tool;
      }
    } else {
      refuse('host_not_store');
    }
    let sendInit = init;
    if (host === apiHost && entry.rpc !== INIT_METHOD && session.id) {
      // Echo the store's own session id (and the negotiated protocol version) on every later call to its API host.
      const headers = { ...(isPlainObject(init.headers) ? init.headers : {}), 'mcp-session-id': session.id };
      if (session.protocolVersion) headers['mcp-protocol-version'] = session.protocolVersion;
      sendInit = { ...init, headers };
      entry.session_sent = true;
    }
    if (host === apiHost && READ_METHODS.has(entry.rpc) && session.agentHeader) {
      // The unsigned UCP agent header, on tools/list and tools/call only: never the handshake, never the profile host.
      // It names our public profile URL; it carries no credential and no signature. A header the caller set wins.
      const base = isPlainObject(sendInit.headers) ? sendInit.headers : {};
      if (!Object.keys(base).some((k) => k.toLowerCase() === 'ucp-agent')) {
        sendInit = { ...sendInit, headers: { ...base, 'ucp-agent': session.agentHeader } };
        entry.ucp_agent_sent = true;
      }
    }
    const res = await baseFetch(url, sendInit);
    entry.status = Number(res && res.status) || 0;
    const headers = res && res.headers && typeof res.headers.get === 'function' ? res.headers : null;
    entry.content_type = contentTypeClass(headers ? headers.get('content-type') : '');
    entry.signal_headers = headers ? SIGNAL_HEADERS.filter((h) => headers.get(h) != null) : [];
    if (entry.rpc === INIT_METHOD) {
      const sid = headers ? str(headers.get('mcp-session-id')) : '';
      if (!sid) session.issued = 'none';
      else if (SESSION_ID_RE.test(sid)) { session.issued = 'issued'; session.id = sid; }
      else session.issued = 'invalid';
    }
    return res;
  };
}

function newSession() {
  return { id: null, protocolVersion: null, issued: null, initialized: false, agentHeader: null };
}

async function readJsonRpc(res) {
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  return { status: Number(res && res.status) || 0, response: parsed };
}

function mcpHeaders() {
  return { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'pivota-ucp-probe/1' };
}

/**
 * The MCP session handshake: `initialize`, then `notifications/initialized`. The store's session id is kept in
 * `session` (for guardedFetch to echo) and never reported. Returns { initialize, initialized, ok }.
 */
async function openSession({ fetchImpl, endpoint, session }) {
  let init;
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: mcpHeaders(),
      redirect: 'error',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: INIT_METHOD,
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'pivota-ucp-probe', version: '1' } },
      }),
    });
    init = await readJsonRpc(res);
  } catch (e) {
    return { initialize: classifyThrown(e), ok: false };
  }
  const msg = rpcMessageOf(init);
  if (init.status !== 200 || !msg || !isPlainObject(msg.result)) {
    const c = classifyCallOutcome({ callResult: init });
    return { initialize: { reason: c.reason, http_status: c.http_status, mcp_error_code: c.mcp_error_code, error_shape: errorShape(init) }, ok: false };
  }
  const r = msg.result;
  const pv = str(r.protocolVersion);
  session.protocolVersion = DATE_RE.test(pv) ? pv : null;
  session.initialized = true;
  const step = {
    reason: REASON.OK,
    http_status: init.status,
    protocol_version: pv ? (DATE_RE.test(pv) ? pv : 'other') : 'none',
    server_name: isPlainObject(r.serverInfo) ? safeCode(r.serverInfo.name) : 'none',
    server_capabilities: isPlainObject(r.capabilities) ? safeCodes(Object.keys(r.capabilities)) : [],
    session: session.issued || 'none',
  };
  let initialized;
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: mcpHeaders(),
      redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', method: INITIALIZED_METHOD }),
    });
    initialized = { http_status: Number(res && res.status) || 0 };
    try { await res.text(); } catch { /* drained */ }
  } catch (e) {
    initialized = classifyThrown(e);
  }
  return { initialize: step, initialized, ok: true };
}

/** A response content-type as one of a few classes, never the raw value. */
function contentTypeClass(v) {
  const s = str(v).toLowerCase().split(';')[0].trim();
  if (!s) return 'none';
  if (s === 'application/json' || s.endsWith('+json')) return 'json';
  if (s === 'text/event-stream') return 'event-stream';
  if (s === 'text/html') return 'html';
  if (s === 'text/plain') return 'text';
  return 'other';
}

/** True for a label that looks like a token or id: a long letters+digits run, or many digits. */
function tokenShaped(s) {
  if ((s.match(/[0-9]/g) || []).length >= 6) return true;
  return (s.match(/[A-Za-z0-9]{16,}/g) || []).some((run) => /[A-Za-z]/.test(run) && /[0-9]/.test(run));
}

/** An error code or key for the shape: itself if label-shaped and not token-shaped, else 'other'. */
function safeCode(v) {
  const s = str(v);
  return CODE_RE.test(s) && !tokenShaped(s) ? s : 'other';
}

function safeCodes(list) {
  return list.slice(0, MAX_SHAPE_NAMES).map(safeCode);
}

/** The `ucp-agent` header value for a profile URL, or null when the URL is not plain enough to put in a header. */
function agentHeaderFor(profileUrl) {
  const u = str(profileUrl);
  return AGENT_PROFILE_URL_RE.test(u) ? `profile="${u}"` : null;
}

/**
 * Which vocabulary words a piece of HUMAN text uses. A word matches only at the start of a word ('format' is not found
 * in 'information', 'known' not in 'unknown'), so callers must pass message text only, never a body's keys or codes.
 */
function wordsIn(text) {
  const lower = typeof text === 'string' ? text.toLowerCase() : '';
  if (!lower) return [];
  return MENTION_WORDS.filter((w) => {
    let i = lower.indexOf(w);
    while (i !== -1) {
      if (i === 0 || !/[a-z0-9]/.test(lower[i - 1])) return true;
      i = lower.indexOf(w, i + 1);
    }
    return false;
  });
}

/** The human-text fields of a UCP envelope or error object: message / content strings, and messages[].content/message. */
function messageTextsOf(o) {
  const out = [];
  if (!isPlainObject(o)) return out;
  for (const k of ['message', 'content', 'detail']) if (typeof o[k] === 'string') out.push(o[k]);
  if (Array.isArray(o.messages)) {
    for (const m of o.messages.slice(0, 5)) {
      if (!isPlainObject(m)) continue;
      for (const k of ['content', 'message']) if (typeof m[k] === 'string') out.push(m[k]);
    }
  }
  return out;
}

function mentionsOf(texts) {
  const found = new Set();
  for (const t of texts) for (const w of wordsIn(t)) found.add(w);
  return MENTION_WORDS.filter((w) => found.has(w));
}

/** Name-shaped codes from the places an error answer carries them (JSON-RPC, UCP messages, flat). Never text. */
function codesOf(r) {
  const out = [];
  const add = (v) => {
    if (out.length >= MAX_CODES) return;
    if (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 1e6) { out.push(v); return; }
    if (typeof v !== 'string') return;
    const n = safeCode(v);
    if (n !== 'other') out.push(n);
  };
  const err = isPlainObject(r.error) ? r.error : null;
  add(r.code); add(r.type); add(r.status);
  if (err) {
    add(err.code); add(err.type);
    if (isPlainObject(err.data)) { add(err.data.code); add(err.data.type); }
  } else if (typeof r.error === 'string') {
    add(r.error);
  }
  if (Array.isArray(r.messages)) {
    for (const m of r.messages.slice(0, 5)) if (isPlainObject(m)) { add(m.type); add(m.code); }
  }
  return out;
}

/** The shape of a refused answer: kind, length, key names, codes and fixed-vocabulary mentions. Never its text. */
function errorShape(listed, { profileUrl } = {}) {
  const r = listed ? listed.response : null;
  let kind;
  let text;
  // The JSON message to read keys and codes from: the body itself, or the JSON-RPC message inside an event stream.
  let msg = null;
  if (r == null) {
    kind = 'empty';
    text = '';
  } else if (isPlainObject(r) && typeof r.raw === 'string' && Object.keys(r).length === 1) {
    text = r.raw;
    kind = /^\s*(<!doctype|<html)/i.test(text) ? 'html' : (/^\s*(event|data):/m.test(text) ? 'event-stream' : 'text');
    if (kind === 'event-stream') msg = parseSseRaw(text);
  } else {
    kind = 'json';
    try { text = JSON.stringify(r); } catch { text = ''; }
    msg = isPlainObject(r) ? r : null;
  }
  const shape = { body_kind: kind, body_length: text.length };
  // Mentions come from HUMAN text only, never from a body's keys or codes (those are reported as keys/codes).
  // A body with no JSON structure (text, html, an unparsed stream) is all text, so it is read whole.
  if (!isPlainObject(msg)) shape.mentions = wordsIn(text);
  // Whether the BODY (anywhere: text, keys or values) contains our own agent profile URL. A yes/no, never the
  // text around it.
  if (profileUrl) shape.body_echoes_profile_url = text.includes(profileUrl);
  if (isPlainObject(msg)) {
    // Per source: the JSON-RPC / flat error message, the UCP envelope's messages in error.data, and isError content.
    const errorTexts = [];
    if (isPlainObject(msg.error) && typeof msg.error.message === 'string') errorTexts.push(msg.error.message);
    if (typeof msg.error === 'string') errorTexts.push(msg.error);
    errorTexts.push(...messageTextsOf(msg));
    if (errorTexts.length) shape.message_mentions = mentionsOf(errorTexts);
    if (isPlainObject(msg.error) && isPlainObject(msg.error.data)) {
      const dataTexts = messageTextsOf(msg.error.data);
      if (dataTexts.length) shape.data_message_mentions = mentionsOf(dataTexts);
    }
    shape.keys = safeCodes(Object.keys(msg));
    if (isPlainObject(msg.error)) {
      shape.error_keys = safeCodes(Object.keys(msg.error));
      const data = msg.error.data;
      if (isPlainObject(data)) {
        shape.data_keys = safeCodes(Object.keys(data));
        // The UCP error envelope inside the JSON-RPC error: messages[].type/code and ucp.version/status. Labels only.
        shape.data_codes = codesOf(data);
        if (isPlainObject(data.ucp)) {
          shape.data_ucp_version = DATE_RE.test(str(data.ucp.version)) ? str(data.ucp.version) : 'other';
          shape.data_ucp_status = safeCode(data.ucp.status);
        }
      }
    }
    shape.codes = codesOf(msg);
    const content = isPlainObject(msg.result) && Array.isArray(msg.result.content) ? msg.result.content : [];
    const contentCodes = [];
    const contentTexts = [];
    for (const item of content.slice(0, 3)) {
      if (!isPlainObject(item) || typeof item.text !== 'string') continue;
      let inner;
      try { inner = JSON.parse(item.text); } catch { contentTexts.push(item.text); continue; }
      if (isPlainObject(inner)) { contentCodes.push(...codesOf(inner)); contentTexts.push(...messageTextsOf(inner)); }
    }
    if (contentCodes.length) shape.content_codes = contentCodes.slice(0, MAX_CODES);
    if (contentTexts.length) shape.content_mentions = mentionsOf(contentTexts);
  }
  return shape;
}

/** Capability names from a profile: `capabilities` as an object keyed by name, or an array of { name }. */
function capabilitiesOf(ucp) {
  const caps = ucp && ucp.capabilities;
  const out = [];
  if (Array.isArray(caps)) {
    for (const c of caps) {
      if (isPlainObject(c)) out.push({ name: safeName(c.name), version: safeName(c.version) });
    }
  } else if (isPlainObject(caps)) {
    for (const [name, entries] of Object.entries(caps)) {
      const list = Array.isArray(entries) ? entries : [entries];
      const versions = list.filter(isPlainObject).map((e) => safeName(e.version));
      out.push({ name: safeName(name), versions: versions.length ? versions : ['other'] });
    }
  }
  return out.slice(0, MAX_NAMES);
}

/** Payment handler names: `payment_handlers` keyed by name (2026-08-25), or `payment.handlers` as [{ id|name }]. */
function paymentHandlersOf(bp, ucp) {
  const keyed = isPlainObject(ucp && ucp.payment_handlers) ? ucp.payment_handlers
    : (isPlainObject(bp && bp.payment_handlers) ? bp.payment_handlers : null);
  if (keyed) return safeNames(Object.keys(keyed));
  const listed = bp && isPlainObject(bp.payment) && Array.isArray(bp.payment.handlers) ? bp.payment.handlers : null;
  if (listed) return safeNames(listed.filter(isPlainObject).map((h) => h.id || h.name));
  return [];
}

/** Service bindings: name, transport, and whether its endpoint is on the store's API host. Never the URL itself. */
function servicesOf(ucp, apiHost) {
  const services = ucp && ucp.services;
  const out = [];
  const push = (name, b) => {
    if (!isPlainObject(b)) return;
    let onApiHost = null;
    const ep = str(b.endpoint || b.url);
    if (ep) {
      try { onApiHost = new URL(ep).hostname.toLowerCase() === apiHost; } catch { onApiHost = false; }
    }
    out.push({ service: safeName(name), transport: safeName(b.transport), version: safeName(b.version), endpoint_on_api_host: onApiHost });
  };
  if (Array.isArray(services)) services.forEach((b) => push(b && b.name, b));
  else if (isPlainObject(services)) {
    for (const [name, v] of Object.entries(services)) (Array.isArray(v) ? v : [v]).forEach((b) => push(name, b));
  }
  return out.slice(0, MAX_NAMES);
}

function summarizeProfile(bp, apiHost) {
  const ucp = isPlainObject(bp.ucp) ? bp.ucp : bp;
  const versions = [ucp.version, ...(Array.isArray(ucp.supported_versions) ? ucp.supported_versions : [])]
    .map(safeName).filter((v) => v !== 'other');
  const handlers = paymentHandlersOf(bp, ucp);
  const keys = Array.isArray(bp.signing_keys) ? bp.signing_keys : (Array.isArray(ucp.signing_keys) ? ucp.signing_keys : []);
  return {
    versions,
    our_version: UCP_SPEC_VERSION,
    version_overlap: versions.length ? versions.includes(UCP_SPEC_VERSION) : null,
    services: servicesOf(ucp, apiHost),
    capabilities: capabilitiesOf(ucp),
    advertises: {
      checkout: profileAdvertisesCapability(bp, 'dev.ucp.shopping.checkout'),
      cart: profileAdvertisesCapability(bp, 'dev.ucp.shopping.cart'),
      order: profileAdvertisesCapability(bp, 'dev.ucp.shopping.order'),
      catalog_search: profileAdvertisesCapability(bp, 'dev.ucp.shopping.catalog.search'),
      catalog_lookup: profileAdvertisesCapability(bp, 'dev.ucp.shopping.catalog.lookup'),
    },
    payment_handler_count: handlers.length,
    payment_handlers: handlers,
    signing_key_count: keys.length,
  };
}

function rpcMessageOf(callResult) {
  const r = callResult && callResult.response;
  if (isPlainObject(r) && typeof r.raw === 'string') return parseSseRaw(r.raw);
  return isPlainObject(r) ? r : null;
}

/** tools/list → { reason, tools? }. An answer with a tools array is ok; anything else is classified as a call is. */
/** A schema value as a label: a date, a safe code, a small number or a boolean; anything else is 'other'. */
function safeLabel(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) < 1e6 ? v : 'other';
  if (typeof v === 'string' && DATE_RE.test(v)) return v;
  return safeCode(v);
}

/**
 * The SHAPE of a JSON Schema: types, property names, required names, format, const/enum/default as labels, and
 * whether a pattern / $ref is present (never their values). No title, description or example ever.
 */
function schemaShape(schema, budget = { nodes: SCHEMA_MAX_NODES }, depth = 0) {
  if (!isPlainObject(schema)) return 'absent';
  if (budget.nodes <= 0 || depth > SCHEMA_MAX_DEPTH) return 'truncated';
  budget.nodes -= 1;
  const out = {};
  if (typeof schema.type === 'string') out.type = safeCode(schema.type);
  else if (Array.isArray(schema.type)) out.type = schema.type.slice(0, 5).map(safeCode);
  if (schema.format !== undefined) out.format = safeLabel(schema.format);
  if (schema.const !== undefined) out.const = safeLabel(schema.const);
  if (Array.isArray(schema.enum)) out.enum = schema.enum.slice(0, SCHEMA_MAX_VALUES).map(safeLabel);
  if (schema.default !== undefined && (typeof schema.default !== 'object' || schema.default === null)) out.default = safeLabel(schema.default);
  if (schema.pattern !== undefined) out.pattern = true;
  if (schema.$ref !== undefined) {
    // A local definition reference names its definition (a safe code); any other reference is just `true`.
    const m = typeof schema.$ref === 'string' ? /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(schema.$ref) : null;
    const name = m ? safeCode(m[1]) : 'other';
    out.ref = name !== 'other' ? name : true;
  }
  if (Array.isArray(schema.required)) out.required = schema.required.slice(0, SCHEMA_MAX_PROPS).map(safeCode);
  if (isPlainObject(schema.properties)) {
    const keys = Object.keys(schema.properties);
    out.properties = keys.slice(0, SCHEMA_MAX_PROPS)
      .map((k) => [safeCode(k), schemaShape(schema.properties[k], budget, depth + 1)]);
    if (keys.length > SCHEMA_MAX_PROPS) out.properties_more = keys.length - SCHEMA_MAX_PROPS;
  }
  if (schema.additionalProperties !== undefined) {
    out.additional = typeof schema.additionalProperties === 'boolean' ? schema.additionalProperties : 'schema';
  }
  if (isPlainObject(schema.items)) out.items = schemaShape(schema.items, budget, depth + 1);
  for (const k of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[k])) out[k] = schema[k].slice(0, 5).map((sub) => schemaShape(sub, budget, depth + 1));
  }
  // Definitions a $ref can point at, walked under the same budget so a referenced meta shows its members.
  for (const k of ['$defs', 'definitions']) {
    if (!isPlainObject(schema[k])) continue;
    const names = Object.keys(schema[k]);
    out.defs = [...(out.defs || []), ...names.slice(0, SCHEMA_MAX_PROPS)
      .map((n) => [safeCode(n), schemaShape(schema[k][n], budget, depth + 1)])];
  }
  return out;
}

function classifyToolsList(listed) {
  const msg = rpcMessageOf(listed);
  const status = Number(listed && listed.status) || 0;
  if (status === 200 && msg && isPlainObject(msg.result) && Array.isArray(msg.result.tools)) {
    const tools = msg.result.tools.filter(isPlainObject);
    const names = tools.map((t) => t.name);
    // The input-schema shape of the read tools only: where the store expects meta / ucp-agent, and in what form.
    const inputSchemas = {};
    for (const name of READ_TOOLS) {
      const tool = tools.find((t) => t.name === name);
      if (tool) inputSchemas[name] = schemaShape(tool.inputSchema);
    }
    return { reason: REASON.OK, http_status: status, tool_count: names.length, tools: safeNames(names), input_schemas: inputSchemas };
  }
  const c = classifyCallOutcome({ callResult: listed });
  return { reason: c.reason, http_status: c.http_status, mcp_error_code: c.mcp_error_code, error_shape: errorShape(listed) };
}

function idShape(id) {
  const s = str(id);
  if (!s) return 'none';
  if (/^gid:\/\/[a-z0-9]+\/[A-Za-z]+\/[A-Za-z0-9_-]+$/i.test(s)) return 'gid';
  if (/^\d+$/.test(s)) return 'numeric';
  return 'other';
}

function currenciesIn(node, out = new Set(), depth = 0) {
  if (depth > 6 || out.size >= 5 || node == null) return out;
  if (Array.isArray(node)) { node.slice(0, 50).forEach((n) => currenciesIn(n, out, depth + 1)); return out; }
  if (!isPlainObject(node)) return out;
  for (const [k, v] of Object.entries(node)) {
    if (k === 'currency' && typeof v === 'string' && CURRENCY_RE.test(v)) out.add(v);
    else if (v && typeof v === 'object') currenciesIn(v, out, depth + 1);
  }
  return out;
}

function hasNumericAmount(node, depth = 0) {
  if (depth > 6 || node == null) return false;
  if (Array.isArray(node)) return node.slice(0, 50).some((n) => hasNumericAmount(n, depth + 1));
  if (!isPlainObject(node)) return false;
  for (const [k, v] of Object.entries(node)) {
    if (k === 'amount' && (typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)))) return true;
    if (v && typeof v === 'object' && hasNumericAmount(v, depth + 1)) return true;
  }
  return false;
}

/** A search/lookup answer → counts and shapes. The first product's id is returned separately, never reported. */
function summarizeProducts(outcome) {
  const products = outcome.payload && Array.isArray(outcome.payload.products) ? outcome.payload.products : [];
  const first = products.find(isPlainObject) || null;
  const variants = first && Array.isArray(first.variants) ? first.variants : [];
  return {
    summary: {
      products: products.length,
      first_product_id_shape: first ? idShape(first.id) : 'none',
      first_product_variants: variants.length,
      first_variant_id_shape: variants[0] && isPlainObject(variants[0]) ? idShape(variants[0].id) : 'none',
      currencies: [...currenciesIn(products)].sort(),
      priced: hasNumericAmount(products),
    },
    firstId: first && typeof first.id === 'string' && first.id.length <= 512 ? first.id : null,
  };
}

function classifyThrown(e) {
  if (e && e.code === 'PROBE_REFUSED') return { reason: 'probe_refused' };
  return classifyCallOutcome({ thrown: e });
}

async function runProbe({ store, query, country, profileUrl, baseFetch, createClient = createUcpBuyerAgentClient }) {
  const hosts = hostsFor(store);
  const trace = [];
  const session = newSession();
  const report = { store_host: hosts.profileHost, country, query_given: Boolean(query), steps: {} };
  const fetchThroughGuard = guardedFetch({ baseFetch, store, trace, session });
  const client = createClient({
    forceAnonymous: true,
    allowTokenTier: false,
    retryAttempts: 0,
    timeoutMs: CALL_TIMEOUT_MS,
    profileUrl,
    merchantFetchImpl: fetchThroughGuard,
  });
  const tier = client.describeTier();
  session.agentHeader = agentHeaderFor(tier.profile_url);
  report.ucp_agent_header = session.agentHeader ? 'sent' : 'skipped';
  report.tier = { tier: tier.tier, signs_requests: Boolean(tier.signs_requests), has_credential: Boolean(tier.has_credential),
    profile_url_set: Boolean(tier.profile_url) };
  report.trace = trace;
  if (tier.tier !== TRUST_TIER.ANONYMOUS || tier.signs_requests || tier.has_credential || tier.has_client_credentials) {
    report.stopped_at = 'tier';
    report.steps.tier = { reason: REASON.CREDENTIAL_TIER_REFUSED };
    return report;
  }
  if (!tier.profile_url) {
    report.stopped_at = 'tier';
    report.steps.tier = { reason: REASON.NO_PROFILE_URL };
    return report;
  }

  // 1. Profile.
  let found;
  try {
    found = await client.discoverEndpoint(hosts.profileOrigin);
  } catch (e) {
    report.steps.profile = classifyThrown(e);
    report.stopped_at = 'profile';
    return report;
  }
  if (!found || !isPlainObject(found.businessProfile)) {
    report.steps.profile = { reason: REASON.DISCOVERY_FAILED, http_status: found && found.status };
    report.stopped_at = 'profile';
    return report;
  }
  report.steps.profile = { reason: REASON.OK, http_status: found.status, ...summarizeProfile(found.businessProfile, hosts.apiHost) };
  if (str(found.mcpEndpoint) !== hosts.pinnedEndpoint) {
    report.steps.profile.mcp_endpoint = found.mcpEndpoint ? 'not_pinned' : 'absent';
    report.stopped_at = 'profile';
    return report;
  }
  report.steps.profile.mcp_endpoint = 'pinned';

  // 2. MCP session: initialize, then notifications/initialized.
  const opened = await openSession({ fetchImpl: fetchThroughGuard, endpoint: hosts.pinnedEndpoint, session });
  report.steps.initialize = opened.initialize;
  if (opened.initialized) report.steps.initialized = opened.initialized;
  if (!opened.ok) { report.stopped_at = 'initialize'; return report; }

  // 3. tools/list.
  let listOutcome;
  try {
    listOutcome = classifyToolsList(await client.listTools(hosts.pinnedEndpoint));
  } catch (e) {
    listOutcome = classifyThrown(e);
  }
  report.steps.tools_list = listOutcome;
  if (listOutcome.reason !== REASON.OK) { report.stopped_at = 'tools_list'; return report; }
  if (!query) { report.stopped_at = 'no_query'; return report; }

  // 4. search_catalog, then 5. lookup_catalog on the first id.
  const listedTools = new Set(listOutcome.tools);
  if (!listedTools.has('search_catalog')) { report.steps.search = { reason: REASON.TOOL_NOT_LISTED }; report.stopped_at = 'search'; return report; }
  let firstId = null;
  try {
    const res = await client.callTool(hosts.pinnedEndpoint, 'search_catalog', {
      catalog: { query, context: { address_country: country }, pagination: { limit: 1 } },
    });
    const c = classifyCallOutcome({ callResult: res });
    const step = { reason: c.reason, http_status: c.http_status, mcp_error_code: c.mcp_error_code, ucp_error_code: c.ucp_error_code };
    if (c.reason !== REASON.OK) step.error_shape = errorShape(res, { profileUrl: tier.profile_url });
    if (c.reason === REASON.OK) {
      const s = summarizeProducts(c);
      Object.assign(step, s.summary);
      firstId = s.firstId;
    }
    report.steps.search = step;
  } catch (e) {
    report.steps.search = classifyThrown(e);
  }
  if (!firstId) { report.stopped_at = 'search'; return report; }
  if (!listedTools.has('lookup_catalog')) { report.steps.lookup = { reason: REASON.TOOL_NOT_LISTED }; report.stopped_at = 'lookup'; return report; }
  try {
    const res = await client.lookupCatalog(hosts.pinnedEndpoint, { ids: [firstId], context: { address_country: country } });
    const c = classifyCallOutcome({ callResult: res });
    const step = { reason: c.reason, http_status: c.http_status, mcp_error_code: c.mcp_error_code, ucp_error_code: c.ucp_error_code };
    if (c.reason !== REASON.OK) step.error_shape = errorShape(res, { profileUrl: tier.profile_url });
    if (c.reason === REASON.OK) Object.assign(step, summarizeProducts(c).summary);
    report.steps.lookup = step;
  } catch (e) {
    report.steps.lookup = classifyThrown(e);
  }
  report.stopped_at = 'done';
  return report;
}

function emit(stdout, report) {
  stdout.write(`${PREFIX} ${JSON.stringify(report)}\n`);
  stdout.write(`${PREFIX}_DONE\n`);
}

/** Which path store calls take: 'direct', 'relay', or 'relay_unconfigured' (on, but no valid URL: refused). */
function transportFromEnv(env) {
  if (merchantDoorRelayMode(env) !== 'on') return 'direct';
  return validRelayOrigin(env && env[MERCHANT_DOOR_RELAY_URL_ENV]) ? 'relay' : 'relay_unconfigured';
}

async function main(argv = process.argv.slice(2), { env = process.env, stdout = process.stdout, fetchImpl, createClient } = {}) {
  const args = parseArgs(argv);
  const profileUrl = str(env.UCP_AGENT_PROFILE_URL);
  let profileOk = false;
  try { profileOk = new URL(profileUrl).protocol === 'https:'; } catch { profileOk = false; }
  if (!profileOk) args.errors.push('UCP_AGENT_PROFILE_URL must be an https URL');
  // The transport the merchant-door fetch will take, read from the same process env it reads per call.
  const transport = transportFromEnv(process.env);
  if (typeof fetchImpl !== 'function' && transport === 'relay_unconfigured') {
    args.errors.push('MERCHANT_DOOR_RELAY is on but MERCHANT_DOOR_RELAY_URL is not a valid relay origin');
  }
  if (args.errors.length) {
    emit(stdout, { verdict: 'INPUT_REFUSED', errors: args.errors });
    return 2;
  }
  try {
    const report = await runProbe({
      store: args.store,
      query: args.query,
      country: args.country,
      profileUrl,
      baseFetch: typeof fetchImpl === 'function' ? fetchImpl : createMerchantDoorFetch(undefined, { timeoutMs: CALL_TIMEOUT_MS }),
      ...(typeof createClient === 'function' ? { createClient } : {}),
    });
    report.transport = typeof fetchImpl === 'function' ? 'injected' : transport;
    report.verdict = 'RAN';
    emit(stdout, report);
    return 0;
  } catch (e) {
    emit(stdout, { verdict: 'PROBE_FAILED', error: safeName(e && e.name) });
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = {
  main,
  runProbe,
  parseArgs,
  parseStore,
  guardedFetch,
  summarizeProfile,
  errorShape,
  agentHeaderFor,
  transportFromEnv,
  openSession,
  SESSION_ID_RE,
  safeCode,
  schemaShape,
  contentTypeClass,
  MENTION_WORDS,
  classifyToolsList,
  summarizeProducts,
  idShape,
  READ_TOOLS,
  MAX_REQUESTS,
};
