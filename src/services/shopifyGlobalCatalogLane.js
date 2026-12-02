'use strict';

/*
 * SHOPIFY GLOBAL CATALOG LANE: SHADOW ONLY. Serves nothing.
 *
 * WHAT IT IS. Shopify's Global Catalog (its UCP catalog MCP server: search_catalog / lookup_catalog / get_product)
 * covers every Shopify merchant, far more than we store. Tier 2 adds a request-time lane over it for partner agents.
 * This module is that lane's SHADOW step: beside a sampled share of partner-door `search_catalog` / `get_offers`
 * answers it runs ONE catalog search for the same query and market, after the answer has been handed back, and logs
 * COUNTS. The partner's answer is never changed, delayed or added to.
 *
 * WHY NOT MORE. Serving ("on") needs an in-request match judge (is the catalog's product the one asked for?) and
 * seller admission (ADR-033) at the seller's own door. Neither exists yet, so `on` is NOT a mode here: any value but
 * `shadow` is off, and `on` itself is refused with one warning. No function in this module hands a catalog product,
 * URL, id or price to a caller that serves it. ONE caller receives products: the get_offers live lane's shadow
 * (src/services/liveLane/getOffersLiveLane.js, LIVE_LANE_SERVE=shadow, and its five-stage form
 * src/services/liveLane/getOffersLiveShadow.js, LIVE_LANE_SHADOW_STAGES=full), through `searchForLiveLane` below, which
 * judges them through the backend and logs counts; it serves nothing either. catalogVariantToOffer (below) is the
 * mapping both that shadow and the future "on" step use; it is pure and tested.
 *
 * WHERE. Only the two AUTHENTICATED partner MCP doors (/mcp and /ucp/mcp), through the door view in
 * mcp-server/src/globalCatalogShadowDoor.js. Never the public read door, the invoke route, portal, SEO pages,
 * sitemaps, exports, feeds or recommendations (tests/shopify_global_catalog_lane.node.test.cjs reads the wiring).
 * A synthetic call (our own eval traffic) is never observed.
 *
 * NOTHING IS KEPT. ADR-031 Am1's open dependency 1 (may anything from the Global Catalog be stored?) is unanswered,
 * and the catalog's terms are read as forbidding it. So: no DB write, no cache, no file, no memo across requests.
 * The answer is reduced to counts inside the call and dropped. The log line carries counts and allowlisted codes
 * only: never the query, a seller domain, an id, a URL, a checkout_url or a price.
 *
 * TRANSPORT. The catalog client in mcp-server/src/shopifyCatalogAttribution.js (searchCatalog): its client
 * credentials, draft profile, catalog endpoint and fetch (which follows the merchant door relay switch), and a minted
 * token shared with the attribution lookups. A failed token exchange backs off this lane alone, and this lane's
 * breaker is its own: a shadow failure never makes an attribution lookup fail or opens its breaker. This module never
 * opens a connection itself; the door view injects that client's searchCatalog.
 *
 * BOUNDS (all per process, and SHARED: the get_offers live lane's searches go through the same bucket, budget and
 * breaker as this shadow's, by `searchForLiveLane` on the same lane instance, because Shopify's per-client limit is
 * one limit; see THE LIVE LANE'S SHARE below for what it may take of them).
 *   - Sampling: one in SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE eligible requests (an integer 1..1000000, default 20).
 *   - Rate cap: a token bucket. Shopify allows CLIENT_WIDE_LIMIT_RPS (5/s) per API client across ALL our gateway
 *     instances, and the attribution lookups use the same client. This lane takes at most LANE_SHARE_OF_CLIENT of
 *     it: the per-instance rate is 5 * 0.5 / the gateway's max instances. That count is
 *     SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES (an integer 1..1000, read per call), default
 *     GATEWAY_MAX_INSTANCES = 20, the prod `MAX=20` of the backend repo's infra/gcp/deploy_gateway.sh (read
 *     2026-11-28; set this when a deploy widens --max-instances). Default: 0.125/s, one call per 8 s per instance,
 *     bucket capacity 1. rate x max instances <= the client-wide limit is pinned by a test.
 *     The bucket starts EMPTY and its first token arrives at a random point within one refill period, so a fleet
 *     that starts together spreads its first calls over that period instead of sending them all in one second.
 *   - At most MAX_IN_FLIGHT call at a time, no retry, a hard CALL_BUDGET_MS (token wait included; also handed to the
 *     transport, so the relay caps its own call there).
 *   - A breaker: BREAKER_FAILURES failed calls in a row (timeout, network, 401/403, 429, 5xx, no token,
 *     `unauthorized`) skip the lane for BREAKER_OPEN_MS; a 429 opens it at once (the limit it hit is shared with
 *     the attribution lookups). After the window ONE call probes; a failure reopens it at once.
 *
 * THE LIVE LANE'S SHARE (searchForLiveLane; the get_offers live lane, LIVE_LANE_SERVE=shadow). Inside the same
 * LANE_SHARE_OF_CLIENT:
 *   - a live call takes a token from the SAME bucket AND from a live sub-bucket at LIVE_LANE_SHARE_OF_CLIENT (0.2) of
 *     the client-wide limit over the same max instances; so the search shadow always keeps
 *     SEARCH_SHADOW_FLOOR_SHARE (0.3) of the limit, however many get_offers calls arrive, and uses all 0.5 when the
 *     live lane is idle;
 *   - a live call has its own in-flight slot (MAX_IN_FLIGHT_LIVE), so it never holds the shadow's;
 *   - the get_offers live lane's shadow always asks with the whole CALL_BUDGET_MS, so its timeouts count toward the
 *     breaker like this shadow's own. A caller that asks with a SHORTER budget does not count on a timeout (a late
 *     call is not Shopify failing), as the attribution lookups do for their own shortened budget; and a live call is
 *     NEVER the half-open probe: while the breaker is half-open, live calls are refused and the shadow probes;
 *   - SHOPIFY_GLOBAL_CATALOG_LANE off refuses live calls too: turning this lane off stops every catalog search.
 *
 * THE QUERY SENT (owner decision: scrub, then send). SHOPIFY_GLOBAL_CATALOG_LANE_QUERY (read per call): `none`
 * sends no search (`query_withheld`, the kill switch); anything else, unset included, is `scrub`. There is no mode
 * that sends the buyer's text unscrubbed. Scrub (THE SCRUB, below) removes email addresses, phone numbers and 7+
 * digit runs, collapses whitespace, and THEN caps at 200 characters; if fewer than two letters or digits are left,
 * nothing is sent (`query_scrubbed_empty`).
 *
 * SWITCH: SHOPIFY_GLOBAL_CATALOG_LANE = off (default) | shadow, trimmed and case-insensitive, read per call.
 */

const { majorUnitsOf } = require('./merchantVariantSource');
// The catalog-result marker is handed out once; this lane claims it here, at load (./liveLane/catalogResultMark.js).
const markCatalogResult = require('./liveLane/catalogResultMark').claimCatalogResultMarker(module);

const SOURCE = 'shopify_global_catalog';
const MODE_FLAG = 'SHOPIFY_GLOBAL_CATALOG_LANE';
const SAMPLE_FLAG = 'SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE';
const MAX_INSTANCES_FLAG = 'SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES';
const QUERY_FLAG = 'SHOPIFY_GLOBAL_CATALOG_LANE_QUERY';
const QUERY_MODES = Object.freeze({ SCRUB: 'scrub', NONE: 'none' });
const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow' });
const ON_REFUSAL = 'on is not available until the request judge and seller admission ship';

const DEFAULT_SAMPLE_ONE_IN = 20;
const MAX_SAMPLE_ONE_IN = 1000000;
const CALL_BUDGET_MS = 1500;
const SEARCH_LIMIT = 10;
const MAX_QUERY_LENGTH = 200;
const DEFAULT_COUNTRY = 'US'; // the doors' own assumed market when a request names none (decision D-10)

// THE RATE CAP. See BOUNDS above; tests pin the product against the client-wide limit.
const CLIENT_WIDE_LIMIT_RPS = 5;
const GATEWAY_MAX_INSTANCES = 20; // the default; SHOPIFY_GLOBAL_CATALOG_LANE_MAX_INSTANCES overrides it
const MAX_MAX_INSTANCES = 1000;
const LANE_SHARE_OF_CLIENT = 0.5;
const PER_INSTANCE_RATE_RPS = (CLIENT_WIDE_LIMIT_RPS * LANE_SHARE_OF_CLIENT) / GATEWAY_MAX_INSTANCES; // the default rate
const BUCKET_CAPACITY = 1;
const MAX_IN_FLIGHT = 1;
// THE LIVE LANE'S SHARE (see above): its sub-share of the client-wide limit, inside LANE_SHARE_OF_CLIENT.
const LIVE_LANE_SHARE_OF_CLIENT = 0.2;
const SEARCH_SHADOW_FLOOR_SHARE = LANE_SHARE_OF_CLIENT - LIVE_LANE_SHARE_OF_CLIENT;
const MAX_IN_FLIGHT_LIVE = 1;

const BREAKER_FAILURES = 3;
const BREAKER_OPEN_MS = 60 * 1000;

const OBSERVED_TOOLS = Object.freeze(new Set(['search_catalog', 'get_offers']));

// A server-supplied STRING code is logged only when it is one of these; any other string is 'other' (a one-word code
// can still be the query echoed back). Integer JSON-RPC codes are logged as they are.
const KNOWN_CODES = Object.freeze(new Set([
  'invalid_request', 'invalid_params', 'invalid_argument', 'not_found', 'unauthorized', 'forbidden',
  'rate_limited', 'too_many_requests', 'internal_error', 'unavailable', 'timeout',
  'unsupported_country', 'unsupported_currency', 'unsupported_version', 'version_unsupported',
  'capability_unsupported', 'profile_unreachable', 'profile_invalid', 'invalid_profile',
]));

const REASON = Object.freeze({
  OK: 'ok',
  NOT_CONFIGURED: 'not_configured',
  NO_BUDGET: 'no_budget',
  NO_TOKEN: 'no_token',
  NO_TRANSPORT: 'no_transport',
  TIMEOUT: 'timeout',
  NETWORK: 'network',
  RATE_LIMITED: 'rate_limited',
  TOKEN_REFUSED: 'token_refused',
  HTTP_5XX: 'http_5xx',
  HTTP_4XX: 'http_4xx',
  UNPARSEABLE: 'unparseable',
  MCP_ERROR: 'mcp_error',
  TOOL_ERROR: 'tool_error',
  UNAUTHORIZED: 'unauthorized',
  SCHEMA_MISMATCH: 'schema_mismatch',
});

// Outcomes that say the catalog (or our access to it) is failing: they feed the breaker.
const BREAKER_REASONS = Object.freeze(new Set([
  REASON.NO_TOKEN, REASON.TIMEOUT, REASON.NETWORK, REASON.RATE_LIMITED, REASON.TOKEN_REFUSED,
  REASON.HTTP_5XX, REASON.UNAUTHORIZED,
]));

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v == null ? '' : String(v).trim());

// One warning per distinct unknown value, per process.
const warnedValues = new Set();

/** The value as it may appear in a log line: our own config, clipped, and only plain characters. */
function printableModeValue(raw) {
  return String(raw).slice(0, 32).replace(/[^A-Za-z0-9_.-]/g, '?');
}

/**
 * The switch, read per call. `shadow` is the only on-word; unset, blank and `off` are off silently; any other value
 * (`on` included) is off with ONE warning naming it.
 */
function readMode(env = process.env, { warn } = {}) {
  const raw = str(env && env[MODE_FLAG]);
  const v = raw.toLowerCase();
  if (v === MODES.SHADOW) return MODES.SHADOW;
  if (v && v !== MODES.OFF && !warnedValues.has(v)) {
    warnedValues.add(v);
    try {
      if (typeof warn === 'function') {
        warn({ event: 'shopify_global_catalog_lane_mode_refused', flag: MODE_FLAG, value: printableModeValue(raw) },
          `${MODE_FLAG}=${printableModeValue(raw)} is not a mode and is read as off: ${ON_REFUSAL}`);
      }
    } catch { /* a log failure changes nothing */ }
  }
  return MODES.OFF;
}

/** Tests only: forget which unknown values were warned about. */
function resetModeWarningsForTest() { warnedValues.clear(); }

/** One in N: an integer 1..MAX_SAMPLE_ONE_IN; anything else is the default. */
function sampleOneIn(env = process.env) {
  const raw = str(env && env[SAMPLE_FLAG]);
  if (!/^\d+$/.test(raw)) return DEFAULT_SAMPLE_ONE_IN;
  const n = Number(raw);
  return n >= 1 && n <= MAX_SAMPLE_ONE_IN ? n : DEFAULT_SAMPLE_ONE_IN;
}

/** The gateway's max instances the rate is shared across: an integer 1..1000; anything else is the default (20). */
function gatewayMaxInstances(env = process.env) {
  const raw = str(env && env[MAX_INSTANCES_FLAG]);
  if (!/^\d+$/.test(raw)) return GATEWAY_MAX_INSTANCES;
  const n = Number(raw);
  return n >= 1 && n <= MAX_MAX_INSTANCES ? n : GATEWAY_MAX_INSTANCES;
}

/** This instance's share of the client-wide limit, in calls per second. */
function perInstanceRateRps(env = process.env) {
  return (CLIENT_WIDE_LIMIT_RPS * LANE_SHARE_OF_CLIENT) / gatewayMaxInstances(env);
}

/** The live lane's sub-share of the client-wide limit, per instance, in calls per second. */
function liveLaneRateRps(env = process.env) {
  return (CLIENT_WIDE_LIMIT_RPS * LIVE_LANE_SHARE_OF_CLIENT) / gatewayMaxInstances(env);
}

/** What is sent as the query: `none` sends nothing (the kill switch); anything else, unset included, is `scrub`.
 *  There is deliberately no mode that sends the buyer's text unscrubbed. */
function readQueryMode(env = process.env) {
  const v = str(env && env[QUERY_FLAG]).toLowerCase();
  return v === QUERY_MODES.NONE ? QUERY_MODES.NONE : QUERY_MODES.SCRUB;
}

// THE SCRUB. What it does, in order, on a string of at most SCRUB_INPUT_MAX characters (so every step is bounded):
//   1. NFKC: full-width forms (＠, ４１５) become their plain forms.
//   2. Email addresses, written plainly or obfuscated: spaces around `@` ("jane @ example.com"), `(at)` / `[at]` /
//      `{at}` / `<at>` and `(dot)` / `[dot]`, and the word form "jane at example dot com" / "jane at example.com".
//      Any whitespace-free token that then holds `@` next to a letter or digit goes.
//   3. Phone numbers and long digit runs: digit groups (any script: \p{Nd}) joined by short separators (spaces, dots,
//      commas, underscores, dashes, slashes, parentheses, brackets, `+`) form a run; a run of 7 OR MORE digits goes.
//      Kept, as product words:
//        - a number with a unit glued to it (120hz, 128gb, 30ml, 4k): it never joins a run (on its own it still goes
//          when it has 7+ digits);
//        - a year range (2023-2024, 1999/2000).
//      Nothing else is excepted (owner decision: strict): "270 2024" is a 7-digit run and goes, like "555 2024".
//      A lone group of 3-4 digits is never removed unless it is part of a 7+ digit run.
//   OUT OF SCOPE: numbers spelled out in words ("four one five ..."), and personal data with no digits or `@` (a
//   name, a street): nothing here can tell those from product words.
const SCRUB_INPUT_MAX = 500; // the gateway's own search-query limit (findProductsMulti/queryLengthLimit DEFAULT_MAX_CHARS)
const PRE_NORMALIZE_MAX = 2000;
const RUN_MIN_DIGITS = 7;
const RUN_SEPARATOR_RE = /^[\s().,_\/\-+\[\]\u2010-\u2015\u2212]{1,3}$/u;
const YEAR_RE = /^(?:19|20)\d\d$/;
const UNIT_AFTER_RE = /^(?:hz|khz|mhz|ghz|gb|tb|mb|kb|ml|cl|dl|l|oz|floz|fl|g|kg|mg|lb|lbs|mm|cm|m|km|in|inch|inches|ft|k|p|w|kw|v|mah|wh|mp|x|pcs|pc|pk|pack|ct|count|s|th|st|nd|rd|yr|yrs|gen|fps|%|")(?![\p{L}\p{N}])/iu;

/** At most `max` characters, never ending inside a token: a token the cut would split is dropped whole. */
function boundAtToken(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return /\s/u.test(s[max]) ? cut : cut.replace(/\S+$/u, '');
}

function scrubEmails(s, note) {
  let out = s.replace(/\s*@\s*/gu, '@');
  out = out.replace(/\s*[(\[{<]\s*at\s*[)\]}>]\s*/giu, '@');
  out = out.replace(/\s*[(\[{<]\s*dot\s*[)\]}>]\s*/giu, '.');
  // "jane at example dot com", "jane.doe at example.co.uk"
  out = out.replace(
    /[\p{L}\p{N}._%+-]+\s+at\s+[\p{L}\p{N}-]+(?:(?:\s*\.\s*|\s+dot\s+)[\p{L}\p{N}-]+)+/giu,
    () => { note(); return ' '; },
  );
  return out.split(/(\s+)/u).map((tok) => {
    if (/[\p{L}\p{N}]@|@[\p{L}\p{N}]/u.test(tok)) { note(); return ' '; }
    return tok;
  }).join('');
}

function scrubDigitRuns(s, note) {
  const groups = [];
  for (const m of s.matchAll(/\p{Nd}+/gu)) {
    const end = m.index + m[0].length;
    groups.push({ start: m.index, end, digits: m[0].length, text: m[0], unit: UNIT_AFTER_RE.test(s.slice(end, end + 8)) });
  }
  const runs = [];
  let run = null;
  for (const g of groups) {
    const between = run ? s.slice(run.groups[run.groups.length - 1].end, g.start) : '';
    const prev = run && run.groups[run.groups.length - 1];
    if (run && !prev.unit && !g.unit && RUN_SEPARATOR_RE.test(between)) {
      run.groups.push(g);
      run.seps.push(between);
    } else {
      if (run) runs.push(run);
      run = { groups: [g], seps: [] };
    }
  }
  if (run) runs.push(run);
  const cuts = [];
  for (const r of runs) {
    const digits = r.groups.reduce((n, g) => n + g.digits, 0);
    if (digits < RUN_MIN_DIGITS) continue;
    const texts = r.groups.map((g) => g.text);
    const yearRange = texts.length === 2 && texts.every((t) => YEAR_RE.test(t)) && /^\s*[-\/\u2010-\u2015]\s*$/u.test(r.seps[0]);
    if (yearRange) continue;
    let start = r.groups[0].start;
    // A leading `+` or `(` belongs to the number.
    while (start > 0 && /[+(\[]/u.test(s[start - 1])) start -= 1;
    cuts.push([start, r.groups[r.groups.length - 1].end]);
  }
  if (!cuts.length) return s;
  let out = '';
  let at = 0;
  for (const [a, b] of cuts) { out += `${s.slice(at, a)} `; at = b; note(); }
  return out + s.slice(at);
}

/**
 * The query, scrubbed (see THE SCRUB above), whitespace collapsed, THEN capped at MAX_QUERY_LENGTH.
 * Returns { text, redactions }.
 */
function scrubQuery(raw) {
  let redactions = 0;
  const note = () => { redactions += 1; };
  let s = typeof raw === 'string' ? raw : String(raw == null ? '' : raw);
  s = boundAtToken(s, PRE_NORMALIZE_MAX).normalize('NFKC');
  s = boundAtToken(s, SCRUB_INPUT_MAX);
  s = scrubEmails(s, note);
  s = scrubDigitRuns(s, note);
  s = s.replace(/\s+/gu, ' ').trim();
  return { text: s.slice(0, MAX_QUERY_LENGTH).trim(), redactions };
}

/** At least two letters or digits: anything less is not a product query. */
function hasProductWords(text) {
  return (String(text).match(/[\p{L}\p{N}]/gu) || []).length >= 2;
}

/** A server-supplied code for a log line: an integer as is, a known code as is, any other string 'other', else null. */
function safeCode(v) {
  if (Number.isInteger(v)) return v;
  if (typeof v !== 'string' || !v.trim()) return null;
  const c = v.trim().toLowerCase();
  return KNOWN_CODES.has(c) ? c : 'other';
}

function normalHost(value) {
  const s = str(value);
  if (!s) return null;
  let host = null;
  if (s.includes('://')) {
    try { host = new URL(s).hostname; } catch { return null; }
  } else if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(s)) {
    host = s;
  }
  if (!host) return null;
  return host.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '') || null;
}

// Our own hosts (redirect and page links on an offer) are not a seller's.
const OWN_HOST_RE = /(^|\.)pivota\.cc$/;
// Fields of a normal answer that name where a seller sells. Images, media and tracking links do not.
const DOMAIN_KEY_RE = /(?:^|_)(?:url|domain|link|host)$/i;
const NOT_A_SELLER_KEY_RE = /image|media|img|thumb|logo|icon|affiliate|tracking|redirect|profile/i;

/**
 * The seller hosts the NORMAL path's answer names (search rows or get_offers signals), lower-cased, www. stripped.
 * Read only: the answer is walked, never written. Bounded depth and breadth.
 */
function normalOfferDomains(value) {
  const out = new Set();
  const seen = new Set();
  const walk = (x, depth) => {
    if (depth > 8 || x === null || typeof x !== 'object' || seen.has(x)) return;
    seen.add(x);
    if (Array.isArray(x)) { for (const v of x.slice(0, 200)) walk(v, depth + 1); return; }
    for (const [k, v] of Object.entries(x)) {
      if (typeof v === 'string') {
        if (DOMAIN_KEY_RE.test(k) && !NOT_A_SELLER_KEY_RE.test(k)) {
          const h = normalHost(v);
          if (h && !OWN_HOST_RE.test(h)) out.add(h);
        }
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  };
  try { walk(value, 0); } catch { /* a partial set is still a set */ }
  return out;
}

/** The tool payload of a JSON-RPC answer: structuredContent, else the first JSON text content. */
function toolPayloadOf(result) {
  if (!isPlainObject(result)) return null;
  if (isPlainObject(result.structuredContent)) return result.structuredContent;
  for (const c of Array.isArray(result.content) ? result.content : []) {
    if (!isPlainObject(c) || typeof c.text !== 'string') continue;
    try {
      const parsed = JSON.parse(c.text);
      if (isPlainObject(parsed)) return parsed;
    } catch { /* not JSON */ }
  }
  return null;
}

function productsOf(payload) {
  if (!isPlainObject(payload)) return null;
  for (const holder of [payload, payload.catalog, payload.data, payload.result]) {
    if (isPlainObject(holder) && Array.isArray(holder.products)) return holder.products;
  }
  return null;
}

function messagesOf(payload) {
  if (!isPlainObject(payload)) return [];
  const list = [payload, payload.ucp, payload.catalog].filter(isPlainObject).flatMap((h) => (Array.isArray(h.messages) ? h.messages : []));
  return list.filter(isPlainObject);
}

/**
 * Classify ONE transport answer. Returns { reason, sent, http_status?, error_code?, products? }. Only `ok` carries
 * products, and they never leave this module.
 */
function classifySearchAnswer(answer) {
  if (!answer || typeof answer !== 'object') return { reason: REASON.UNPARSEABLE, sent: false };
  if (answer.sent === false) {
    const known = [REASON.NOT_CONFIGURED, REASON.NO_BUDGET, REASON.NO_TOKEN];
    return { reason: known.includes(answer.reason) ? answer.reason : REASON.NOT_CONFIGURED, sent: false };
  }
  if (answer.timedOut) return { reason: REASON.TIMEOUT, sent: true };
  if (answer.error) return { reason: REASON.NETWORK, sent: true };
  const status = Number(answer.status) || 0;
  const base = { sent: true, http_status: status || undefined };
  if (status === 429) return { ...base, reason: REASON.RATE_LIMITED };
  if (status === 401 || status === 403) return { ...base, reason: REASON.TOKEN_REFUSED };
  if (status >= 500) return { ...base, reason: REASON.HTTP_5XX };
  if (status !== 200) return { ...base, reason: REASON.HTTP_4XX };
  const body = answer.body;
  if (!isPlainObject(body)) return { ...base, reason: REASON.UNPARSEABLE };
  if (isPlainObject(body.error)) return { ...base, reason: REASON.MCP_ERROR, error_code: safeCode(body.error.code) };
  const result = isPlainObject(body.result) ? body.result : null;
  if (!result) return { ...base, reason: REASON.SCHEMA_MISMATCH };
  const payload = toolPayloadOf(result);
  const messages = messagesOf(payload);
  const errorMessage = messages.find((m) => str(m.type).toLowerCase() === 'error' || str(m.code).toLowerCase() === 'unauthorized');
  if (messages.some((m) => str(m.code).toLowerCase() === 'unauthorized')) {
    return { ...base, reason: REASON.UNAUTHORIZED, error_code: 'unauthorized' };
  }
  if (result.isError === true) {
    return { ...base, reason: REASON.TOOL_ERROR, error_code: errorMessage ? safeCode(errorMessage.code) : null };
  }
  const products = productsOf(payload);
  if (!products) {
    return { ...base, reason: REASON.SCHEMA_MISMATCH, error_code: errorMessage ? safeCode(errorMessage.code) : null };
  }
  return { ...base, reason: REASON.OK, products };
}

function sellerKeyOf(seller) {
  if (!isPlainObject(seller)) return null;
  const d = normalHost(seller.domain);
  if (d) return `d:${d}`;
  const gid = str(seller.gid || seller.id);
  return gid ? `g:${gid}` : null;
}

/**
 * Counts for the shadow log line, from the catalog's products and the normal answer's seller hosts. Counts only.
 * A seller is "known" when ANY host it is named by (its domain, a variant's url or checkout_url, the product's url)
 * is one the normal answer named: the catalog can name a shop by its myshopify domain while our rows name its
 * storefront's own.
 */
function summarizeCatalogAnswer(products, normalDomains = new Set()) {
  const sellers = new Map(); // key -> known
  const out = {
    result_count: 0,
    variant_count: 0,
    seller_count: 0,
    sellers_not_in_normal: 0,
    native_checkout_variants: 0,
    available_variants: 0,
    normal_domain_count: normalDomains.size,
  };
  for (const p of Array.isArray(products) ? products : []) {
    if (!isPlainObject(p)) continue;
    out.result_count += 1;
    const variants = (Array.isArray(p.variants) ? p.variants : []).filter(isPlainObject);
    out.variant_count += variants.length;
    for (const v of variants) {
      if (isPlainObject(v.eligible) && v.eligible.native_checkout === true) out.native_checkout_variants += 1;
      if (isPlainObject(v.availability) && v.availability.available === true) out.available_variants += 1;
    }
    // A product with no variant still names its seller.
    for (const v of variants.length ? variants : [{}]) {
      const seller = isPlainObject(v.seller) ? v.seller : (isPlainObject(p.seller) ? p.seller : null);
      const key = sellerKeyOf(seller);
      if (!key) continue;
      const hosts = [seller && seller.domain, v.url, v.checkout_url, p.url].map(normalHost).filter(Boolean);
      const known = hosts.some((h) => normalDomains.has(h));
      sellers.set(key, sellers.get(key) === true || known);
    }
  }
  out.seller_count = sellers.size;
  for (const known of sellers.values()) if (!known) out.sellers_not_in_normal += 1;
  return out;
}

/**
 * The lane. One per process by default (the door view's); tests build their own with a fake transport and clock.
 *
 * @param {{
 *   search?: (args: {query: string, country: string, limit: number}, opts: {budgetMs: number}) => Promise<object>,
 *   env?: object, now?: () => number, random?: () => number, logger?: object, schedule?: (fn: Function) => void,
 * }} options
 */
function createShopifyGlobalCatalogLane(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const envOf = () => options.env || process.env;
  const logger = options.logger || null;
  const search = typeof options.search === 'function' ? options.search : null;
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (fn) => { const t = setImmediate(fn); if (t && typeof t.unref === 'function') t.unref(); };

  // The bucket starts EMPTY. Its first token arrives at a random point within one refill period (startJitter in
  // [0, 1), injectable), so instances that start together do not all call in their first second. The spread is even
  // only on average (independent random draws can bunch); that is enough for a shadow lane, whose 429s open its own
  // breaker and nothing else.
  const startJitter = typeof options.startJitter === 'function' ? options.startJitter : Math.random;
  let jitter = 0;
  try { jitter = Number(startJitter()); } catch { jitter = 0; }
  if (!(jitter >= 0 && jitter < 1)) jitter = 0;
  const firstTokenAtMs = now() + jitter * (1000 / perInstanceRateRps(envOf()));
  let tokens = 0;
  let refilledAtMs = null;
  let inFlight = 0;
  // The live lane's sub-bucket: the same shape (empty at start, its first token at the same jitter x its own period).
  const liveFirstTokenAtMs = now() + jitter * (1000 / liveLaneRateRps(envOf()));
  let liveTokens = 0;
  let liveRefilledAtMs = null;
  let liveInFlight = 0;
  let consecutiveFailures = 0;
  let breakerOpenUntilMs = 0;
  let halfOpen = false;
  let probing = false;
  const outcomes = new Map();
  const count = (k) => outcomes.set(k, (outcomes.get(k) || 0) + 1);

  const warn = (fields, msg) => {
    if (logger && typeof logger.warn === 'function') logger.warn(fields, msg);
  };
  const info = (fields, msg) => {
    try { if (logger && typeof logger.info === 'function') logger.info(fields, msg); } catch { /* never reaches a caller */ }
  };

  /** Whether the shared bucket holds a whole token (refilled to now, as the next take would). Takes nothing. */
  function sharedTokenReady() {
    const t = now();
    if (refilledAtMs === null) return t >= firstTokenAtMs;
    const elapsed = Math.max(0, t - refilledAtMs);
    return Math.min(BUCKET_CAPACITY, tokens + (elapsed / 1000) * perInstanceRateRps(envOf())) >= 1 - 1e-9;
  }

  function takeToken() {
    const t = now();
    if (refilledAtMs === null) {
      if (t < firstTokenAtMs) return false;
      tokens = 1;
      refilledAtMs = t;
    }
    const elapsed = Math.max(0, t - refilledAtMs);
    tokens = Math.min(BUCKET_CAPACITY, tokens + (elapsed / 1000) * perInstanceRateRps(envOf()));
    refilledAtMs = t;
    // The refill is summed in small floating-point steps: a whole token that is 1e-9 short is still a token.
    if (tokens < 1 - 1e-9) return false;
    tokens -= 1;
    return true;
  }

  /** Whether the live sub-bucket holds a whole token (refilled to now). Takes nothing. */
  function liveTokenReady() {
    const t = now();
    if (liveRefilledAtMs === null) {
      if (t < liveFirstTokenAtMs) return false;
      liveTokens = 1;
      liveRefilledAtMs = t;
    }
    const elapsed = Math.max(0, t - liveRefilledAtMs);
    liveTokens = Math.min(BUCKET_CAPACITY, liveTokens + (elapsed / 1000) * liveLaneRateRps(envOf()));
    liveRefilledAtMs = t;
    return liveTokens >= 1 - 1e-9;
  }

  function breakerRefuses() {
    if (now() < breakerOpenUntilMs) return true;
    return halfOpen && probing;
  }

  function noteOutcome(reason, { live = false, budgetMs = CALL_BUDGET_MS } = {}) {
    // A live call is never the probe, so its outcome never ends one.
    if (!live) probing = false;
    if (!BREAKER_REASONS.has(reason)) {
      if (reason === REASON.OK || reason === REASON.HTTP_4XX || reason === REASON.MCP_ERROR
        || reason === REASON.TOOL_ERROR || reason === REASON.SCHEMA_MISMATCH || reason === REASON.UNPARSEABLE) {
        // The catalog answered. The breaker closes, unless a probe is pending (a live answer does not close it).
        consecutiveFailures = 0;
        if (!live) halfOpen = false;
      }
      return;
    }
    // A live call's timeout on a SHORTENED budget says the get_offers call ran late, not that Shopify is failing.
    if (live && reason === REASON.TIMEOUT && budgetMs < CALL_BUDGET_MS) { count('live:timeout_not_counted'); return; }
    consecutiveFailures += 1;
    if (reason === REASON.RATE_LIMITED || halfOpen || consecutiveFailures >= BREAKER_FAILURES) {
      breakerOpenUntilMs = now() + BREAKER_OPEN_MS;
      halfOpen = true;
      consecutiveFailures = 0;
      count('breaker:opened');
    }
  }

  /**
   * The bounds every catalog call passes, in order: the breaker, the in-flight cap, the bucket. Null when the call
   * may go (it is then counted in flight, and a half-open breaker marks it the probe); else the refusal reason.
   */
  function admit(prefix) {
    if (breakerRefuses()) { count(`${prefix}refused:breaker`); return 'breaker_open'; }
    if (inFlight >= MAX_IN_FLIGHT) { count(`${prefix}refused:in_flight`); return 'in_flight_cap'; }
    if (!takeToken()) { count(`${prefix}refused:rate_cap`); return 'rate_cap'; }
    inFlight += 1;
    if (halfOpen) probing = true;
    return null;
  }

  /**
   * The live lane's admission: the breaker (and NEVER the half-open probe), its own in-flight slot, then a token from
   * its sub-bucket AND the shared bucket, both or neither.
   */
  function admitLive(prefix) {
    if (breakerRefuses()) { count(`${prefix}refused:breaker`); return 'breaker_open'; }
    if (halfOpen) { count(`${prefix}refused:breaker_half_open`); return 'breaker_half_open'; }
    if (liveInFlight >= MAX_IN_FLIGHT_LIVE) { count(`${prefix}refused:in_flight`); return 'in_flight_cap'; }
    if (!liveTokenReady()) { count(`${prefix}refused:live_share`); return 'rate_cap'; }
    if (!takeToken()) { count(`${prefix}refused:rate_cap`); return 'rate_cap'; }
    liveTokens -= 1;
    liveInFlight += 1;
    return null;
  }

  /** ONE admitted catalog call: no retry, the budget handed to the transport. Frees its in-flight slot. */
  async function callCatalog({ query, country, budgetMs, prefix, live = false }) {
    const started = now();
    let classified;
    try {
      const answer = search
        ? await search({ query, country, limit: SEARCH_LIMIT }, { budgetMs })
        : { sent: false, reason: REASON.NO_TRANSPORT };
      classified = answer && answer.reason === REASON.NO_TRANSPORT
        ? { reason: REASON.NO_TRANSPORT, sent: false }
        : classifySearchAnswer(answer);
    } catch {
      classified = { reason: REASON.NETWORK, sent: true };
    } finally {
      if (live) liveInFlight -= 1;
      else inFlight -= 1;
    }
    noteOutcome(classified.reason, { live, budgetMs });
    count(`${prefix}${classified.sent ? 'sent' : 'not_sent'}:${classified.reason}`);
    return { classified, latencyMs: Math.max(0, now() - started) };
  }

  async function runOne({ query, country, tool, dialect, oneIn, normalDomains, queryMode, queryRedactions }) {
    const { classified, latencyMs } = await callCatalog({ query, country, budgetMs: CALL_BUDGET_MS, prefix: '' });
    const fields = {
      event: 'shopify_global_catalog_shadow',
      tool,
      dialect,
      sampled: true,
      sample_one_in: oneIn,
      market: country,
      query_mode: queryMode,
      query_redactions: queryRedactions,
      reason: classified.reason,
      sent: classified.sent === true,
      latency_ms: latencyMs,
      http_status: classified.http_status,
      error_code: classified.error_code === undefined ? null : classified.error_code,
      ...summarizeCatalogAnswer(classified.reason === REASON.OK ? classified.products : [], normalDomains),
    };
    info(fields, 'shopify global catalog shadow search');
    return fields;
  }

  /**
   * SHADOW, beside one partner-door answer. Synchronous and cheap: it decides, and if it runs, it schedules the one
   * catalog call for after the current tick. Never throws. Returns { reason, done? } where `done` (only when a call
   * was scheduled) resolves to the log line's fields: counts and codes, nothing from the catalog. The door view
   * discards it.
   *
   * @param {{ tool: string, dialect?: string, query?: string, market?: string, firstPage?: boolean,
   *           normalValue?: any, synthetic?: boolean }} request
   */
  function observe(request = {}) {
    try {
      if (readMode(envOf(), { warn }) !== MODES.SHADOW) return { reason: 'off' };
      const tool = OBSERVED_TOOLS.has(request.tool) ? request.tool : null;
      if (!tool) return { reason: 'not_observed' };
      if (request.synthetic === true) { count('skipped:synthetic'); return { reason: 'synthetic' }; }
      const oneIn = sampleOneIn(envOf());
      if (!(Math.floor(random() * oneIn) === 0)) { count('skipped:not_sampled'); return { reason: 'not_sampled' }; }
      const rawQuery = typeof request.query === 'string' ? request.query : '';
      if (!rawQuery.trim()) { count(`refused:no_query:${tool}`); return { reason: 'no_query' }; }
      const queryMode = readQueryMode(envOf());
      if (queryMode === QUERY_MODES.NONE) { count('refused:query_withheld'); return { reason: 'query_withheld' }; }
      const prepared = scrubQuery(rawQuery);
      const query = prepared.text;
      if (!hasProductWords(query)) { count('refused:query_scrubbed_empty'); return { reason: 'query_scrubbed_empty' }; }
      if (request.firstPage === false) { count('skipped:not_first_page'); return { reason: 'not_first_page' }; }
      const refused = admit('');
      if (refused) return { reason: refused };
      const market = str(request.market).toUpperCase();
      const country = /^[A-Z]{2}$/.test(market) ? market : DEFAULT_COUNTRY;
      const normalDomains = normalOfferDomains(request.normalValue);
      const dialect = request.dialect === 'ucp' ? 'ucp' : 'mcp';
      const done = new Promise((resolve) => {
        const go = () => runOne({
          query, country, tool, dialect, oneIn, normalDomains, queryMode, queryRedactions: prepared.redactions,
        }).then(resolve, () => resolve(null));
        try { schedule(go); } catch { go(); }
      });
      return { reason: 'scheduled', done };
    } catch {
      return { reason: 'error' };
    }
  }

  /**
   * THE GET_OFFERS LIVE LANE'S SEARCH (src/services/liveLane/getOffersLiveLane.js; LIVE_LANE_SERVE=shadow). The same
   * call as the shadow's, through the SAME bounds: this instance's bucket, in-flight cap and breaker, a budget of at
   * most CALL_BUDGET_MS, no retry. The caller passes the raw query it built; it is scrubbed HERE (THE SCRUB), and
   * SHOPIFY_GLOBAL_CATALOG_LANE_QUERY=none withholds it, so nothing unscrubbed can leave through this door either.
   * The market must be an ISO-2 code (the caller's declared market; never defaulted here). Never throws.
   *
   * Returns { reason, sent, latency_ms, query_redactions, http_status?, error_code?, products? }. `products` (only on
   * `ok`) is the catalog's answer for the caller to judge and count within the request; nothing here keeps it.
   *
   * @param {{ query: string, country: string, budgetMs?: number }} request
   */
  async function searchForLiveLane(request = {}) {
    const prefix = 'live:';
    try {
      // The catalog lane's own switch is the kill switch for EVERY catalog search, this one included.
      if (readMode(envOf(), { warn }) !== MODES.SHADOW) { count(`${prefix}refused:catalog_lane_off`); return { reason: 'catalog_lane_off', sent: false }; }
      const country = str(request.country).toUpperCase();
      if (!/^[A-Z]{2}$/.test(country)) { count(`${prefix}refused:no_market`); return { reason: 'no_market', sent: false }; }
      if (readQueryMode(envOf()) === QUERY_MODES.NONE) { count(`${prefix}refused:query_withheld`); return { reason: 'query_withheld', sent: false }; }
      const prepared = scrubQuery(typeof request.query === 'string' ? request.query : '');
      if (!hasProductWords(prepared.text)) {
        count(`${prefix}refused:query_scrubbed_empty`);
        return { reason: 'query_scrubbed_empty', sent: false, query_redactions: prepared.redactions };
      }
      const asked = Number(request.budgetMs);
      const budgetMs = Number.isFinite(asked) && asked > 0 ? Math.min(CALL_BUDGET_MS, Math.floor(asked)) : CALL_BUDGET_MS;
      const refused = admitLive(prefix);
      if (refused) return { reason: refused, sent: false, query_redactions: prepared.redactions };
      const { classified, latencyMs } = await callCatalog({ query: prepared.text, country, budgetMs, prefix, live: true });
      return {
        reason: classified.reason,
        sent: classified.sent === true,
        latency_ms: latencyMs,
        query_redactions: prepared.redactions,
        http_status: classified.http_status,
        error_code: classified.error_code === undefined ? null : classified.error_code,
        ...(classified.reason === REASON.OK ? { products: classified.products } : {}),
        // `markResults` (the five-stage shadow, LIVE_LANE_SHADOW_STAGES=full, only): each variant's mapped offer,
        // MARKED as a catalog result (./liveLane/catalogResultMark.js) here, where the answer was parsed, keyed by the
        // variant object of `products`. A seller's door is read only for an object in this map.
        ...(classified.reason === REASON.OK && request.markResults === true
          ? { resultOf: markedResultsOf(classified.products) }
          : {}),
      };
    } catch {
      return { reason: 'error', sent: false };
    }
  }

  function laneOutcomes() { return Object.fromEntries(outcomes); }
  function stateForTest() {
    return {
      tokens, inFlight, consecutiveFailures, breakerOpenUntilMs, halfOpen, probing, firstTokenAtMs,
      liveTokens, liveInFlight, liveFirstTokenAtMs,
    };
  }

  /**
   * Why searchForLiveLane would refuse NOW, before a query is built, or null: the lane's switch, the query switch, the
   * breaker, the in-flight slot and both buckets. A read: it takes no token and no slot and counts nothing. The
   * five-stage shadow asks it before it spends anything on the backend.
   */
  function liveSearchRefusal() {
    try {
      if (readMode(envOf(), { warn }) !== MODES.SHADOW) return 'catalog_lane_off';
      if (readQueryMode(envOf()) === QUERY_MODES.NONE) return 'query_withheld';
      if (breakerRefuses()) return 'breaker_open';
      if (halfOpen) return 'breaker_half_open';
      if (liveInFlight >= MAX_IN_FLIGHT_LIVE) return 'in_flight_cap';
      if (!liveTokenReady() || !sharedTokenReady()) return 'rate_cap';
      return null;
    } catch {
      return 'error';
    }
  }

  return { observe, searchForLiveLane, liveSearchRefusal, laneOutcomes, stateForTest };
}

// --- THE "ON" STEP'S MAPPING (wired to nothing) ------------------------------------------------------------------

const MAX_URL_LENGTH = 4096;
// No whitespace or control character: a URL that would need cleaning is refused, never cleaned.
const UNSAFE_URL_CHAR_RE = /[\s\u0000-\u001f\u007f]/;

/** An https URL string exactly as given, or null. Never parsed into a new string, never trimmed, never re-encoded. */
function passThroughUrl(v) {
  if (typeof v !== 'string' || v.length > MAX_URL_LENGTH || UNSAFE_URL_CHAR_RE.test(v)) return null;
  if (!/^https:\/\//i.test(v)) return null;
  try { new URL(v); } catch { return null; } // readable, but the string returned is still `v` itself
  return v;
}

/** An opaque id exactly as given (a variant id can itself carry `?shcgid=..&shclid=..`), or null. */
function passThroughId(v) {
  if (typeof v !== 'string' || !v || v.length > 1024) return null;
  return v;
}

/**
 * Shopify's attribution parameters (shcgid, shclid, utm_*) as they appear in a URL's query: the raw substrings,
 * never decoded. A copy for the admission and judge steps to read; the URL itself is what travels.
 */
function rawAttributionParams(url) {
  if (typeof url !== 'string') return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const hash = url.indexOf('#', q);
  const query = url.slice(q + 1, hash < 0 ? undefined : hash);
  const out = {};
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    const key = eq < 0 ? part : part.slice(0, eq);
    if (key === 'shcgid' || key === 'shclid' || /^utm_[a-z_]+$/.test(key)) {
      if (!(key in out)) out[key] = eq < 0 ? '' : part.slice(eq + 1);
    }
  }
  return Object.keys(out).length ? out : null;
}

/**
 * One Global Catalog variant -> our offer shape. PURE. Its one runtime caller is the get_offers live lane's shadow
 * (src/services/liveLane/getOffersLiveLane.js), which reads it to build judge candidates and counts, and serves
 * nothing (a test reads the tree); the future "on" step serves from it. `url`, `checkout_url` and the variant id travel BYTE FOR BYTE (Shopify's
 * shcgid / shclid / UTM parameters ride inside them and must reach the buyer untouched); a value that is not a
 * clean https string is null, never repaired. The seller's domain is kept as given, for admission at its own door.
 * The offer is never buyable here: the match is unjudged and the seller unadmitted.
 */
function catalogVariantToOffer(product, variant) {
  if (!isPlainObject(product) || !isPlainObject(variant)) return null;
  const variantId = passThroughId(variant.id);
  if (!variantId) return null;
  const seller = isPlainObject(variant.seller) ? variant.seller : (isPlainObject(product.seller) ? product.seller : null);
  const money = majorUnitsOf(variant.price);
  const url = passThroughUrl(variant.url !== undefined ? variant.url : product.url);
  const checkoutUrl = passThroughUrl(variant.checkout_url);
  const blockers = ['match_unjudged', 'seller_not_admitted'];
  if (!seller || typeof seller.domain !== 'string' || !seller.domain) blockers.push('seller_unresolved');
  if (!checkoutUrl) blockers.push('checkout_url_missing');
  return {
    source: SOURCE,
    platform: 'shopify',
    product_id: passThroughId(product.id),
    variant_id: variantId,
    title: typeof product.title === 'string' ? product.title : null,
    variant_title: typeof variant.title === 'string' ? variant.title : null,
    url,
    checkout_url: checkoutUrl,
    attribution: {
      checkout_url: rawAttributionParams(checkoutUrl),
      url: rawAttributionParams(url),
      variant_id: rawAttributionParams(variantId),
    },
    price: money ? money.amount : null,
    currency: money ? money.currency : null,
    price_kind: 'catalog_list',
    in_stock: isPlainObject(variant.availability) && typeof variant.availability.available === 'boolean'
      ? variant.availability.available : null,
    native_checkout: isPlainObject(variant.eligible) && typeof variant.eligible.native_checkout === 'boolean'
      ? variant.eligible.native_checkout : null,
    seller: seller
      ? {
        domain: typeof seller.domain === 'string' && seller.domain ? seller.domain : null,
        gid: typeof seller.gid === 'string' && seller.gid ? seller.gid : null,
      }
      : null,
    buyable: false,
    served: false,
    execution: { eligible: false, blockers },
    provenance: { source: SOURCE, stored: false },
  };
}

/**
 * THE RESULTS OF ONE CATALOG ANSWER, MARKED. Parses one transport answer the way the lane reads it (classifySearchAnswer)
 * and maps each variant of each product with the pure catalogVariantToOffer, then marks each offer object as a catalog
 * result with a frozen snapshot of what it names (./liveLane/catalogResultMark.js). Only objects that came out of
 * here are results: ADR-033 Amendment 1 item 3 reads a seller's own door only for a seller a catalog answer named.
 * Nothing is kept. The five-stage shadow gets the same marked objects from searchForLiveLane (`markResults`).
 */
function catalogResultsFromAnswer(answer) {
  const classified = classifySearchAnswer(answer);
  if (classified.reason !== REASON.OK) return [];
  return [...markedResultsOf(classified.products).values()];
}

/** Each variant of parsed catalog products -> its mapped offer, MARKED; keyed by the variant object, in order. */
function markedResultsOf(products) {
  const out = new Map();
  for (const product of products) {
    if (!isPlainObject(product)) continue;
    for (const variant of (Array.isArray(product.variants) ? product.variants : []).filter(isPlainObject)) {
      const offer = catalogVariantToOffer(product, variant);
      if (offer) out.set(variant, markCatalogResult(offer));
    }
  }
  return out;
}

module.exports = {
  createShopifyGlobalCatalogLane,
  catalogResultsFromAnswer,
  readMode,
  sampleOneIn,
  gatewayMaxInstances,
  perInstanceRateRps,
  liveLaneRateRps,
  readQueryMode,
  scrubQuery,
  hasProductWords,
  safeCode,
  classifySearchAnswer,
  summarizeCatalogAnswer,
  normalOfferDomains,
  normalHost,
  catalogVariantToOffer,
  rawAttributionParams,
  resetModeWarningsForTest,
  MODES,
  MODE_FLAG,
  SAMPLE_FLAG,
  MAX_INSTANCES_FLAG,
  QUERY_FLAG,
  QUERY_MODES,
  MAX_QUERY_LENGTH,
  SCRUB_INPUT_MAX,
  REASON,
  SOURCE,
  ON_REFUSAL,
  OBSERVED_TOOLS,
  DEFAULT_SAMPLE_ONE_IN,
  MAX_SAMPLE_ONE_IN,
  CALL_BUDGET_MS,
  SEARCH_LIMIT,
  CLIENT_WIDE_LIMIT_RPS,
  GATEWAY_MAX_INSTANCES,
  LANE_SHARE_OF_CLIENT,
  PER_INSTANCE_RATE_RPS,
  BUCKET_CAPACITY,
  MAX_IN_FLIGHT,
  MAX_IN_FLIGHT_LIVE,
  LIVE_LANE_SHARE_OF_CLIENT,
  SEARCH_SHADOW_FLOOR_SHARE,
  BREAKER_FAILURES,
  BREAKER_OPEN_MS,
};
