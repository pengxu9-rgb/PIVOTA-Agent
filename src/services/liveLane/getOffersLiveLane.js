'use strict';

/*
 * THE GET_OFFERS LIVE LANE: SHADOW ONLY. Serves nothing.
 *
 * WHAT IT MEASURES. ADR-031 Amendments 1 and 2: a live search of Shopify's Global Catalog for the product a
 * get_offers call is about may one day add sellers to that same answer, once each candidate's match is judged in
 * the request (ADR-032) and its seller admitted at its own door (ADR-033). This module is that lane's SHADOW step:
 * after a partner's get_offers answer has been handed back, it runs ONE catalog search for the answer's anchor
 * product in the declared market, keeps the candidates from sellers the answer did not already name, asks the
 * backend's judge whether each is the same item, and logs ONE line of COUNTS. The partner's answer is never
 * changed, delayed or added to; nothing here returns a candidate, a verdict or a catalog field to any caller.
 *
 * SWITCH: LIVE_LANE_SERVE = off (default) | shadow, trimmed and case-insensitive, read per call. Any other value,
 * `on` included, is off with ONE warning naming it: serving waits for the door read (P3) and seller admission.
 *
 * WHERE. makeGetOffers (src/agentSignals/intelligenceReads.js) fires it only when the switch is shadow, the call
 * DECLARED a market (never an assumed one), and the call came through one of the two authenticated partner MCP
 * doors and is not synthetic (the door scope, partnerDoorScope.js). Every lane call comes from that one buyer
 * request; no catalog is swept.
 *
 * THE STEPS, each bounded:
 *   1. The query: the anchor's brand + title core + variant words (buildAnchorQuery). No title -> skipped
 *      (`anchor_no_title`). The text is scrubbed by THE SCRUB of the catalog lane (inside searchForLiveLane), and
 *      SHOPIFY_GLOBAL_CATALOG_LANE_QUERY=none withholds it, exactly as for the search shadow.
 *   2. The search: the catalog lane INSTANCE the door view uses (its bucket, in-flight cap, 1.5 s budget and
 *      breaker: Shopify's per-client limit is one limit, so there is never a second bucket), for `country = market`.
 *   3. The candidates: each variant mapped by catalogVariantToOffer; a variant whose seller (by any host it is named
 *      by) the answer already served is dropped; at most LIVE_LANE_MAX_STORES distinct seller hosts (default 3) and
 *      at most MAX_CANDIDATES (8) candidates.
 *   4. The judge: POST {LIVE_LANE_JUDGE_BASE_URL}/internal/identity/v1/judge with the gateway's own service-caller
 *      authentication, when configured. Its deadline is what remains of the 5 s get_offers budget measured from the
 *      call's start, less a 300 ms margin; under 200 ms, the judge is skipped. Any error, timeout or 404 judge_off
 *      is a reason on the log line, never an exception.
 *   5. One `get_offers_live_lane_shadow` line: the request id, the market, counts, verdict counts and reason codes,
 *      per-stage elapsed ms, and skip/failure reasons. NEVER the query, a title, a URL, a host or a price.
 *
 * NOTHING IS KEPT (ADR-031 Am1 item 3, open dependency 1): no DB, cache, file or memo; the catalog's answer is
 * reduced to counts inside the call and dropped. The candidates reach the backend judge only, inside the request.
 */

const catalogLane = require('../shopifyGlobalCatalogLane');
const { hostOf } = require('./getOffersAnchor');

const { catalogVariantToOffer, normalOfferDomains, normalHost, CALL_BUDGET_MS, REASON } = catalogLane;

const MODE_FLAG = 'LIVE_LANE_SERVE';
const MAX_STORES_FLAG = 'LIVE_LANE_MAX_STORES';
const JUDGE_BASE_FLAG = 'LIVE_LANE_JUDGE_BASE_URL';
const MODES = Object.freeze({ OFF: 'off', SHADOW: 'shadow' });
const ON_REFUSAL = 'serving waits for the seller door read and seller admission';

const CALL_BUDGET_TOTAL_MS = 5000; // the whole get_offers call (ADR-031 Am1 item 2)
const JUDGE_MARGIN_MS = 300;
const MIN_STAGE_MS = 200;
const DEFAULT_MAX_STORES = 3;
const MAX_MAX_STORES = 8;
const MAX_CANDIDATES = 8;
const JUDGE_PATH = '/internal/identity/v1/judge';
const VERDICTS = Object.freeze(['confirmed', 'likely', 'not_shown']);
const MAX_REASON_KINDS = 20;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v == null ? '' : String(v).trim());

// --- the switch -------------------------------------------------------------------------------------------------

const warnedValues = new Set();

/** LIVE_LANE_SERVE, read per call: `shadow` is the only on-word; any other value but off is off with ONE warning. */
function readMode(env = process.env, { warn } = {}) {
  const raw = str(env && env[MODE_FLAG]);
  const v = raw.toLowerCase();
  if (v === MODES.SHADOW) return MODES.SHADOW;
  if (v && v !== MODES.OFF && !warnedValues.has(v)) {
    warnedValues.add(v);
    const printable = raw.slice(0, 32).replace(/[^A-Za-z0-9_.-]/g, '?');
    try {
      if (typeof warn === 'function') {
        warn({ event: 'get_offers_live_lane_mode_refused', flag: MODE_FLAG, value: printable },
          `${MODE_FLAG}=${printable} is not a mode and is read as off: ${ON_REFUSAL}`);
      }
    } catch { /* a log failure changes nothing */ }
  }
  return MODES.OFF;
}

/** Tests only. */
function resetModeWarningsForTest() { warnedValues.clear(); }

/** LIVE_LANE_MAX_STORES: an integer 1..8, read per call; anything else is the default (3). */
function maxStores(env = process.env) {
  const raw = str(env && env[MAX_STORES_FLAG]);
  if (!/^\d+$/.test(raw)) return DEFAULT_MAX_STORES;
  const n = Number(raw);
  return n >= 1 && n <= MAX_MAX_STORES ? n : DEFAULT_MAX_STORES;
}

// --- the query --------------------------------------------------------------------------------------------------

const words = (s) => str(s).replace(/[|]+/g, ' ').split(/\s+/u).filter(Boolean);

/**
 * The raw search text for an anchor: brand + title core + variant words. The title core drops bracketed asides,
 * anything after a ` - ` / ` | ` / ` – ` separator, and a leading brand (it is already first). At most 12 title
 * words and 6 variant words; a variant word already in the title, and Shopify's "Default Title", are dropped.
 * The text is NOT scrubbed here: the catalog lane scrubs it (one scrub, never a copy).
 * Returns null when the anchor has no title.
 */
function buildAnchorQuery(anchor) {
  if (!isObj(anchor)) return null;
  const title = str(anchor.title);
  if (!title) return null;
  const brand = str(anchor.brand);
  let core = title.replace(/[([{][^)\]}]*[)\]}]/gu, ' ').split(/\s+[-|–—]\s+/u)[0];
  if (brand && core.toLowerCase().startsWith(brand.toLowerCase())) core = core.slice(brand.length);
  const coreWords = words(core).slice(0, 12);
  const seen = new Set([...words(brand), ...coreWords].map((w) => w.toLowerCase()));
  const variant = str(anchor.variant_title);
  const variantWords = /^default\s+title$/i.test(variant)
    ? []
    : words(variant.replace(/[/,]+/g, ' ')).filter((w) => !seen.has(w.toLowerCase())).slice(0, 6);
  const text = [...words(brand), ...coreWords, ...variantWords].join(' ').trim();
  return text || null;
}

// --- candidates ---------------------------------------------------------------------------------------------------

function sellerOf(product, variant) {
  return isObj(variant.seller) ? variant.seller : (isObj(product.seller) ? product.seller : null);
}

function firstString(...values) {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

function imageOf(product, variant) {
  for (const holder of [variant, product]) {
    if (typeof holder.image_url === 'string') return holder.image_url;
    for (const key of ['image', 'featured_image']) {
      if (isObj(holder[key]) && typeof holder[key].url === 'string') return holder[key].url;
    }
    for (const key of ['images', 'media']) {
      const first = Array.isArray(holder[key]) ? holder[key].find(isObj) : null;
      if (first && typeof first.url === 'string') return first.url;
    }
  }
  return null;
}

/** One candidate Listing (the judge contract's shape) from a mapped catalog offer. */
function candidateListing(offer, product, variant, host) {
  return {
    source: catalogLane.SOURCE,
    host,
    url: offer.url,
    title: offer.title,
    variant_title: offer.variant_title,
    brand: firstString(product.brand, product.vendor),
    price: offer.price,
    currency: offer.currency,
    image_url: firstString(imageOf(product, variant)),
    gtin: firstString(variant.barcode, variant.gtin),
    product_id: offer.product_id,
    variant_id: offer.variant_id,
  };
}

/**
 * The catalog's products -> at most MAX_CANDIDATES candidate Listings from at most `storeCap` distinct sellers the
 * answer did not serve, and counts. Read only; nothing here leaves but the Listings (for the judge) and numbers.
 */
function selectCandidates(products, servedHosts, { storeCap = DEFAULT_MAX_STORES } = {}) {
  const counts = {
    result_count: 0,
    variant_count: 0,
    seller_count: 0,
    new_seller_count: 0,
    variants_dropped_served: 0,
    variants_dropped_unmapped: 0,
    variants_dropped_no_seller: 0,
    variants_dropped_store_cap: 0,
    variants_dropped_candidate_cap: 0,
    stores_kept: 0,
  };
  const sellers = new Map(); // seller key -> served?
  const kept = new Set();
  const listings = [];
  for (const product of Array.isArray(products) ? products : []) {
    if (!isObj(product)) continue;
    counts.result_count += 1;
    const variants = (Array.isArray(product.variants) ? product.variants : []).filter(isObj);
    for (const variant of variants) {
      counts.variant_count += 1;
      const seller = sellerOf(product, variant);
      const sellerHost = normalHost(seller && seller.domain);
      const hosts = [sellerHost, normalHost(variant.url), normalHost(variant.checkout_url), normalHost(product.url)].filter(Boolean);
      const served = hosts.some((h) => servedHosts.has(h));
      const key = sellerHost || hosts[0] || null;
      if (key) sellers.set(key, sellers.get(key) === true || served);
      if (served) { counts.variants_dropped_served += 1; continue; }
      if (!key) { counts.variants_dropped_no_seller += 1; continue; }
      const offer = catalogVariantToOffer(product, variant);
      if (!offer) { counts.variants_dropped_unmapped += 1; continue; }
      if (!kept.has(key) && kept.size >= storeCap) { counts.variants_dropped_store_cap += 1; continue; }
      if (listings.length >= MAX_CANDIDATES) { counts.variants_dropped_candidate_cap += 1; continue; }
      kept.add(key);
      listings.push(candidateListing(offer, product, variant, key));
    }
  }
  counts.seller_count = sellers.size;
  for (const served of sellers.values()) if (!served) counts.new_seller_count += 1;
  counts.stores_kept = kept.size;
  return { listings, counts };
}

// --- the judge client ---------------------------------------------------------------------------------------------

/** A code from the backend, as it may appear in a log line: lower-case word characters only, else 'other'. */
function safeCode(v) {
  if (typeof v !== 'string') return 'other';
  const c = v.trim().toLowerCase();
  return /^[a-z][a-z0-9_]{0,63}$/.test(c) ? c : 'other';
}

// THE JUDGE'S REASON TOKENS (contract): `veto:<rule>`, `source_terms`, `deadline`, `<role>:dropped`,
// `<role>:error:<Class>`, `<role>:different`. A reason in exactly one of these shapes is logged as it is; anything
// else is `other` (a free-text reason could echo a title or a URL back).
const REASON_TOKEN_RES = Object.freeze([
  /^(?:source_terms|deadline)$/,
  /^veto:[a-z0-9_]{1,48}$/,
  /^[a-z0-9_]{1,32}:(?:dropped|different)$/,
  /^[a-z0-9_]{1,32}:error:[A-Za-z][A-Za-z0-9_]{0,63}$/,
]);

/** A judge reason as it may appear in a log line: a contract token, else 'other'. */
function safeReasonToken(v) {
  if (typeof v !== 'string') return 'other';
  const t = v.trim();
  return REASON_TOKEN_RES.some((re) => re.test(t)) ? t : 'other';
}

/** A version label from the backend: plain characters, clipped; else null. */
function safeLabel(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return /^[A-Za-z0-9._:-]{1,64}$/.test(t) ? t : null;
}

/** The judge's base URL: https, no credentials, query or fragment; trailing slashes dropped. Else null. */
function judgeEndpoint(raw) {
  const s = str(raw);
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}${JUDGE_PATH}`;
}

/**
 * The backend judge, over the gateway's own service-caller authentication (`authHeaders`: the gateway's own key;
 * `fetchImpl`: the private backend hop's fetch). Never throws: every outcome is `{ reason, ... }`.
 *
 * @param {{ fetchImpl?: Function, authHeaders?: () => object|null, env?: object }} options
 */
function createLiveLaneJudgeClient({ fetchImpl, authHeaders, env } = {}) {
  const envOf = () => env || process.env;
  const endpoint = () => judgeEndpoint(envOf()[JUDGE_BASE_FLAG]);
  function configured() {
    return Boolean(endpoint()) && typeof fetchImpl === 'function' && typeof authHeaders === 'function';
  }
  async function judge(body, { deadlineMs } = {}) {
    const url = endpoint();
    if (!url || typeof fetchImpl !== 'function' || typeof authHeaders !== 'function') return { reason: 'judge_not_configured' };
    let headers;
    try { headers = authHeaders(); } catch { headers = null; }
    if (!isObj(headers)) return { reason: 'judge_auth_unavailable' };
    const controller = new AbortController();
    let timedOut = false;
    const ms = Math.max(1, Math.floor(Number(deadlineMs) || 0));
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; controller.abort(); resolve({ reason: 'judge_timeout' }); }, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    const call = (async () => {
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          headers: { ...headers, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (e) {
        if (timedOut) return { reason: 'judge_timeout' };
        const code = e && typeof e.code === 'string' && /^backend_iam_[a-z_]+$/.test(e.code) ? e.code : null;
        return { reason: code ? 'judge_auth_refused' : 'judge_network', error_code: code };
      }
      const status = Number(response && response.status) || 0;
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (timedOut) return { reason: 'judge_timeout' };
      if (status !== 200) {
        // EVERY non-200 is no verdicts. The HTTP status decides (the backend's error middleware wraps every 4xx/5xx
        // body as {status, error: {...}, detail: {error}}); the backend's own code, `detail.error`, is read only as a
        // fallback label for a status the contract does not name.
        const detail = isObj(payload) && isObj(payload.detail) ? payload.detail : null;
        const fallback = detail && typeof detail.error === 'string' ? safeCode(detail.error) : null;
        const out = (reason) => ({ reason, http_status: status || null, error_code: fallback });
        if (status === 404) return out('judge_off');
        if (status === 503) return out('judge_misconfigured');
        if (status === 400 || status === 413) return out('judge_bad_request'); // our request was refused: our bug
        if (status === 401 || status === 403) return out('judge_auth_refused');
        if (fallback === 'judge_off') return out('judge_off');
        return out(status >= 500 ? 'judge_http_5xx' : 'judge_http_4xx');
      }
      if (!isObj(payload) || !Array.isArray(payload.results)) return { reason: 'judge_unparseable', http_status: 200 };
      return { reason: 'ok', http_status: 200, payload };
    })();
    try {
      return await Promise.race([call, deadline]);
    } catch {
      return { reason: 'judge_network' };
    } finally {
      clearTimeout(timer);
    }
  }
  return { configured, judge };
}

/** Verdict counts and reason counts from a judge answer, for `n` candidates sent. Numbers and codes only. */
function summarizeVerdicts(payload, n) {
  const out = { verdict_confirmed: 0, verdict_likely: 0, verdict_not_shown: 0, verdict_invalid: 0, verdict_missing: 0 };
  const reasons = {};
  const seen = new Set();
  for (const r of Array.isArray(payload && payload.results) ? payload.results : []) {
    if (!isObj(r) || !Number.isInteger(r.index) || r.index < 0 || r.index >= n || seen.has(r.index)) {
      out.verdict_invalid += 1;
      continue;
    }
    seen.add(r.index);
    if (VERDICTS.includes(r.verdict)) out[`verdict_${r.verdict}`] += 1;
    else out.verdict_invalid += 1;
    for (const reason of Array.isArray(r.reasons) ? r.reasons : []) {
      const code = safeReasonToken(reason);
      if (!(code in reasons) && Object.keys(reasons).length >= MAX_REASON_KINDS) continue;
      reasons[code] = (reasons[code] || 0) + 1;
    }
  }
  out.verdict_missing = Math.max(0, n - seen.size);
  return {
    ...out,
    verdict_reasons: reasons,
    judge_version: safeLabel(payload && payload.judge_version),
    judge_mode: payload && typeof payload.mode === 'string' ? safeCode(payload.mode) : null,
    judge_deadline_hit: payload && payload.deadline_hit === true,
  };
}

// --- the lane -------------------------------------------------------------------------------------------------------

/**
 * @param {{
 *   catalogLane: object | (() => object),   // the catalog lane INSTANCE the door view uses (its searchForLiveLane)
 *   judge?: { configured: () => boolean, judge: Function } | null,
 *   doorCall?: () => ({ door: string, synthetic: boolean } | null),
 *   requestId?: () => string|null,
 *   env?: object, now?: () => number, logger?: object, schedule?: (fn: Function) => void, randomId?: () => string,
 * }} options
 */
function createGetOffersLiveLane(options = {}) {
  const envOf = () => options.env || process.env;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const logger = options.logger || null;
  const laneOf = typeof options.catalogLane === 'function' ? options.catalogLane : () => options.catalogLane;
  const judge = options.judge || null;
  const doorCallOf = typeof options.doorCall === 'function' ? options.doorCall : () => null;
  const requestIdOf = typeof options.requestId === 'function' ? options.requestId : () => null;
  const randomId = typeof options.randomId === 'function' ? options.randomId : () => require('node:crypto').randomUUID();
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (fn) => { const t = setImmediate(fn); if (t && typeof t.unref === 'function') t.unref(); };

  const warn = (fields, msg) => {
    try { if (logger && typeof logger.warn === 'function') logger.warn(fields, msg); } catch { /* never reaches a caller */ }
  };
  const info = (fields, msg) => {
    try { if (logger && typeof logger.info === 'function') logger.info(fields, msg); } catch { /* never reaches a caller */ }
  };

  function mode() { return readMode(envOf(), { warn }); }
  function doorCall() {
    try { return doorCallOf() || null; } catch { return null; }
  }
  function requestId() {
    let rid = null;
    try { rid = requestIdOf(); } catch { rid = null; }
    return typeof rid === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : randomId();
  }

  /** The lane, for one answered call. Resolves to the log line's fields. Never rejects. */
  async function run({ anchor, market, servedOffers, startedAtMs, requestId: rid } = {}) {
    const t0 = now();
    const start = Number.isFinite(startedAtMs) ? startedAtMs : t0;
    const remaining = () => CALL_BUDGET_TOTAL_MS - (now() - start);
    const fields = {
      event: 'get_offers_live_lane_shadow',
      request_id: typeof rid === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : null,
      market: /^[A-Z]{2}$/.test(str(market)) ? str(market) : null,
      mode: MODES.SHADOW,
      outcome: null,
      skip_reason: null,
      search_reason: null,
      search_http_status: null,
      search_error_code: null,
      query_redactions: 0,
      judge_reason: null,
      judge_http_status: null,
      judge_error_code: null,
      judge_deadline_ms: null,
      anchor_has_brand: false,
      anchor_has_variant: false,
      served_host_count: 0,
      candidates_sent: 0,
      started_after_call_ms: Math.max(0, t0 - start),
      search_ms: null,
      judge_ms: null,
      total_ms: null,
    };
    const finish = (outcome) => {
      fields.outcome = outcome;
      fields.total_ms = Math.max(0, now() - t0);
      info(fields, 'get_offers live lane shadow');
      return fields;
    };
    try {
      if (!fields.market) { fields.skip_reason = 'no_market'; return finish('skipped'); }
      if (!isObj(anchor)) { fields.skip_reason = 'no_anchor'; return finish('skipped'); }
      fields.anchor_has_brand = Boolean(str(anchor.brand));
      fields.anchor_has_variant = Boolean(str(anchor.variant_title));
      const query = buildAnchorQuery(anchor);
      if (!query) { fields.skip_reason = 'anchor_no_title'; return finish('skipped'); }
      const lane = laneOf();
      if (!lane || typeof lane.searchForLiveLane !== 'function') { fields.skip_reason = 'no_catalog_lane'; return finish('skipped'); }
      const searchBudget = Math.min(CALL_BUDGET_MS, remaining() - JUDGE_MARGIN_MS);
      if (searchBudget < MIN_STAGE_MS) { fields.skip_reason = 'budget_spent'; return finish('skipped'); }

      const served = normalOfferDomains(servedOffers);
      const anchorHost = hostOf(anchor.host);
      if (anchorHost) served.add(anchorHost);
      fields.served_host_count = served.size;

      const s0 = now();
      const found = await lane.searchForLiveLane({ query, country: fields.market, budgetMs: searchBudget });
      fields.search_ms = Math.max(0, now() - s0);
      fields.search_reason = found && typeof found.reason === 'string' ? found.reason : 'error';
      fields.search_http_status = found && Number.isInteger(found.http_status) ? found.http_status : null;
      fields.search_error_code = found && (Number.isInteger(found.error_code) || typeof found.error_code === 'string') ? found.error_code : null;
      fields.query_redactions = found && Number.isInteger(found.query_redactions) ? found.query_redactions : 0;
      if (fields.search_reason !== REASON.OK) return finish(found && found.sent === true ? 'search_failed' : 'search_not_sent');

      const { listings, counts } = selectCandidates(found.products, served, { storeCap: maxStores(envOf()) });
      Object.assign(fields, counts);
      if (!listings.length) { fields.judge_reason = 'no_candidates'; return finish('no_candidates'); }
      if (!judge || typeof judge.judge !== 'function' || (typeof judge.configured === 'function' && !judge.configured())) {
        fields.judge_reason = 'judge_not_configured';
        return finish('not_judged');
      }
      const deadlineMs = Math.floor(remaining() - JUDGE_MARGIN_MS);
      fields.judge_deadline_ms = deadlineMs;
      if (deadlineMs < MIN_STAGE_MS) { fields.judge_reason = 'judge_skipped_deadline'; return finish('not_judged'); }

      fields.candidates_sent = listings.length;
      const j0 = now();
      let verdict;
      try {
        verdict = await judge.judge({
          request_id: fields.request_id || randomId(),
          market: fields.market,
          deadline_ms: deadlineMs,
          anchor,
          candidates: listings,
        }, { deadlineMs });
      } catch {
        verdict = { reason: 'judge_network' };
      }
      fields.judge_ms = Math.max(0, now() - j0);
      fields.judge_reason = verdict && typeof verdict.reason === 'string' ? safeCode(verdict.reason) : 'judge_network';
      fields.judge_http_status = verdict && Number.isInteger(verdict.http_status) ? verdict.http_status : null;
      fields.judge_error_code = verdict && typeof verdict.error_code === 'string' ? safeCode(verdict.error_code) : null;
      if (fields.judge_reason === 'judge_bad_request') {
        // The judge refused what we sent (400/413): a defect on our side, said loudly, still without the request.
        warn({ event: 'get_offers_live_lane_judge_refused_request', request_id: fields.request_id, http_status: fields.judge_http_status,
          error_code: fields.judge_error_code, candidates_sent: fields.candidates_sent }, 'get_offers live lane: the judge refused our request');
      }
      if (fields.judge_reason !== 'ok') return finish('not_judged');
      Object.assign(fields, summarizeVerdicts(verdict.payload, listings.length));
      return finish('judged');
    } catch {
      fields.skip_reason = fields.skip_reason || 'error';
      return finish('error');
    }
  }

  /**
   * Fire the lane for one answered call, DETACHED: synchronous and cheap, it schedules `run` for after the current
   * tick and returns. Never throws. Returns { reason, done? } (`done` resolves to the log fields; callers discard it).
   */
  function observe(input = {}) {
    try {
      const done = new Promise((resolve) => {
        const go = () => run({ ...input, requestId: input.requestId || requestId() }).then(resolve, () => resolve(null));
        try { schedule(go); } catch { go(); }
      });
      return { reason: 'scheduled', done };
    } catch {
      return { reason: 'error' };
    }
  }

  return { mode, doorCall, now: () => now(), observe, run };
}

module.exports = {
  createGetOffersLiveLane,
  createLiveLaneJudgeClient,
  buildAnchorQuery,
  selectCandidates,
  summarizeVerdicts,
  safeReasonToken,
  judgeEndpoint,
  readMode,
  maxStores,
  resetModeWarningsForTest,
  MODES,
  MODE_FLAG,
  MAX_STORES_FLAG,
  JUDGE_BASE_FLAG,
  JUDGE_PATH,
  CALL_BUDGET_TOTAL_MS,
  JUDGE_MARGIN_MS,
  MIN_STAGE_MS,
  DEFAULT_MAX_STORES,
  MAX_CANDIDATES,
};
