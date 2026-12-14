'use strict';

/*
 * THE FIVE-STAGE SHADOW OF THE GET_OFFERS LIVE LANE. Serves nothing, changes no answer, writes nothing.
 *
 * WHAT IT MEASURES. How long each stage of a live answer takes, and what each stage would refuse: search, door,
 * pointers, judge, admission, run AFTER the answer, in that order, each under its own timer, all under one wall-clock
 * bound (TOTAL_BOUND_MS). A brand search at the store (up to three pages) is NOT part of it, so its time is not in any
 * number here: every line says so first (`brand_search_time: not_measured`).
 *
 * SWITCH. LIVE_LANE_SERVE=shadow and LIVE_LANE_SHADOW_STAGES=full, both read per call. Any other value of the second,
 * unset included, is P1's shadow (search + judge) and this module does nothing. It is reached only through
 * ./getOffersLiveLane.js, so P1's door scope, sampling, one run per door call and declared market hold here too.
 *
 * NOTHING IS SPENT WHEN A SWITCH IS MISSING. Before the catalog is asked, a store visited or a model called: the anchor
 * is a stored product of ours with a brand, a link and a key, or a partner's own line with a brand and a title;
 * MERCHANT_DOOR_RELAY is on with a usable URL; the catalog lane would send the search now (its switch, its query switch,
 * its breaker, its slot and its buckets, read without taking anything); and the backend says its lane-pointers are `on` (a call with no candidate;
 * not asked for a partner line) and its judge is not off (an EMPTY body: the judge answers 404 when off, and refuses the
 * body with a 400 otherwise, before any model is called).
 *
 * A PARTNER'S OWN LINE (owner 2026-12-02: "Partner's three fields", and "Yes, allow the search"). A line we store nothing
 * for runs on its brand, title and variant title and nothing else of it (never its gtin or its link): they are the catalog
 * search's words (the lane's own scrub) and the judge's anchor (source `partner_input`, no link). lane-pointers is
 * skipped, and counted (`pointers_skipped`): there is no product of ours to key it by. No store is sent any of it, and
 * neither is the seller admission: the partner's brand spelling is outside the grant, so the admission stage is skipped
 * (`admission_skipped_partner_anchor`). A link, an email, a member id or a GTIN typed inside a field is dropped first (THE
 * PARTNER SCRUB, counted as `partner_tokens_dropped`). The backend judge takes an anchor with no link only from its own
 * change (partner_input without host or url); before it, such a call is refused 400 and counted as `judge_failed`.
 *
 * THE STAGES.
 *   search     one Shopify Global Catalog search through the catalog lane's searchForLiveLane (its scrub, bucket,
 *              breaker and whole call budget; SHOPIFY_GLOBAL_CATALOG_LANE off refuses it). DISCOVERY ONLY: the seller, the link to start from and the variant ids.
 *   door       at most MAX_STORES stores, one after another, each through the merchant door relay and nothing else:
 *              readSellerDoorListing (discovery at the link's host, ONE lookup_catalog). From here on every price,
 *              currency, stock, id, link, title, brand and option is the DOOR's. A visit is taken from the gate below
 *              BEFORE it is made.
 *   pointers   the backend's lane-pointers for the door's own ids: a blocked pair goes no further. It is after the door
 *              because the store's product id is only known there; the catalog's product id is never a key.
 *   judge      the door's listing (source `shopify_door`), its link and image without any query but `variant`.
 *   admission  for a store with a matched candidate, the backend's live admission in `report`: the stored brand, the
 *              market and the door's facts, for each seller key. `brand_listed` is always null. An answer from any mode
 *              but `report` ends the stage.
 *
 * WHAT IT WOULD REFUSE is a count, never a value (`refused`): see doorRefusal.
 *
 * THE GATE (createDoorGate), one per process: LIVE_LANE_DOOR_PER_HOST_MIN visits a minute for one store (default 2,
 * clamped 1..30) and LIVE_LANE_DOOR_PER_MIN for all of them (default 10, clamped 1..60); a store that answered 429, 430
 * or 403 once, or a 5xx twice within STOPPED_MS, is not visited again for STOPPED_MS. It holds hashes of store domains,
 * never a name.
 *
 * THE JUDGE'S DEADLINE. LIVE_LANE_SHADOW_JUDGE_MS (default 2500, clamped 500..12000), read per run, is what the backend
 * is told; the client waits it + 300 and the stage it + 500 (judgeTimes). The backend caps it at its own setting.
 *
 * THE STOP DIAL. LIVE_LANE_STOP, read before a run starts and before EVERY outbound call (the preflight, the search, each
 * store visit, lane-pointers, the judge, the mode read, each admission call): any value but unset or empty stops it. A run
 * that meets it makes no further call and ends (`stopped`, `stop_dial`), so a pass can be ended mid-run.
 *
 * AT MOST MAX_RUNS_IN_FLIGHT runs at once per process; one past it starts nothing (`skipped`, `runs_in_flight_cap`).
 *
 * THE ADMISSION MODE. Before the admission stage the backend's mode is read (GET /internal/sellers/v1/mode). Only
 * exactly `report` with live_check_fail_action `refuse` lets the stage run; anything else, unreadable or off included,
 * skips it. Each call then requires `report` (require_mode), so a switch moved between the read and the call is answered
 * 409 and ends the stage.
 *
 * THE RECALL TEST (./evalExpect.js, ./evalExpectScope.js; staging only, LIVE_LANE_EVAL_EXPECT). A run the /mcp door
 * handed a set of expected sellers adds `eval` to its line: how far the furthest of them got, as one code, and counts.
 * The set changes no call, body or header. Such a run ends after lane-pointers (`measured`, `eval_judge_off`) unless
 * LIVE_LANE_EVAL_JUDGE is exactly `on`: every judge pass is its own go.
 *
 * THE PAGE-LINK RULE (LIVE_LANE_PAGE_LINK_RULE, read per run; owner 2026-12-10, "go build the page-link rule"). The
 * door is read at the link's host, and a link the buyer could be handed must be on that host (sameHost). Recall run 3
 * (2026-12-10) refused four brands' own stores on every listing (26) because the door's PAGE link sat on another host of
 * the same registrable domain. Exactly `same_domain` lets a page link pass when ALL of: (a) its host is on the door's
 * registrable domain by both rules AND one of the two hosts IS that domain (liveListingRules.pageOnDoorDomain: shop.<d>
 * with <d>; a myshopify name, Shopify's own hosts, two subdomains, or two tenants of a shared host such as pages.dev
 * never are), (b) the door's pair is `proven` or `same`, (c) every other link check passes as before. The checkout
 * link stays sameHost. Each page that passed only so is counted (`door_link_host_passed.page_same_domain`), and the line
 * names the rule it ran under (`page_link_rule`). Anything else, unset included, is `same_host`: today's rule.
 *
 * ONE LINE per run, counts and codes only: no query, title, URL, host, seller, id, price or brand.
 */

const crypto = require('node:crypto');

const { createHostReadBudget } = require('../hostReadBudget');
const { currencyForBuyerRegion } = require('../../auroraBff/buyerRegion');
const { catalogResultSnapshot } = require('./catalogResultMark');
const { capText, capUrl } = require('./getOffersAnchor');
const { parseLink, judgeUrl, sameHost, storeId, sellerDomainKey, linkHostRelation, pageOnDoorDomain, HOST_RE } = require('./liveListingRules');
const { readSellerDoorListing, listingAdmissionReads, doorReadsReady, SKIP } = require('./sellerDoorFacts');
const { keyOf } = require('./identityLaneClient');
const { createEvalTracker } = require('./evalExpect');

const FULL = 'full'; // LIVE_LANE_SHADOW_STAGES's one value, read by ./getOffersLiveLane.js shadowStages
const DOOR_PER_HOST_FLAG = 'LIVE_LANE_DOOR_PER_HOST_MIN';
const DOOR_PER_MIN_FLAG = 'LIVE_LANE_DOOR_PER_MIN';
const STOP_FLAG = 'LIVE_LANE_STOP';
/** A recall-test (eval) run reaches the judge only when this is exactly `on` (default: it ends before the judge). */
const EVAL_JUDGE_FLAG = 'LIVE_LANE_EVAL_JUDGE';
/** The judge's deadline (what the backend is told), ms: default JUDGE_BACKEND_MS, clamped 500..JUDGE_MS_CEILING. */
const JUDGE_MS_FLAG = 'LIVE_LANE_SHADOW_JUDGE_MS';
const PAGE_LINK_RULE_FLAG = 'LIVE_LANE_PAGE_LINK_RULE';
const SAME_HOST = 'same_host';
const SAME_DOMAIN = 'same_domain';
// The door pairs a page link on the door's registrable domain may pass under `same_domain` (sellerDoorFacts pairStated).
const PAIRS_FOR_DOMAIN = Object.freeze(new Set(['proven', 'same']));
/** Two 5xx answers from one store within STOPPED_MS stop it. */
const SERVER_ERRORS_TO_STOP = 2;
const EVENT = 'get_offers_live_lane_shadow_full';
const NOT_MEASURED = 'not_measured';
const LINE_MESSAGE = `brand_search_time: ${NOT_MEASURED}; get_offers live lane shadow, all stages`;

/** The whole run, from its first step; no stage starts past it and none outlives it. */
const TOTAL_BOUND_MS = 20_000;
const CAP_MS = Object.freeze({
  sanitizer: 1000,
  preflight: 1500,
  search: 1750, // the catalog lane's own 1500 ms, and room for its timeout to be the one that is counted
  door_store: 2500,
  pointers: 1500,
  judge: 3000,
  admission_call: 1600,
});
const PREFLIGHT_CALL_MS = 700;
const POINTERS_CALL_MS = 1300;
/** The judge client's timer, and what the backend is told (its own cap), by default. LIVE_LANE_SHADOW_JUDGE_MS sets
 * what the backend is told; the client's timer is it + JUDGE_CLIENT_SLACK_MS and the stage's bound it +
 * JUDGE_STAGE_SLACK_MS (by default 2800 and CAP_MS.judge, 3000). The ceiling keeps the judge inside TOTAL_BOUND_MS
 * after the stages before it; a run without that much time left ends `budget_spent` at the judge, as before. */
const JUDGE_BACKEND_MS = 2500;
const JUDGE_CLIENT_SLACK_MS = 300;
const JUDGE_STAGE_SLACK_MS = 500;
const JUDGE_CLIENT_MS = JUDGE_BACKEND_MS + JUDGE_CLIENT_SLACK_MS;
const JUDGE_MS_FLOOR = 500;
const JUDGE_MS_CEILING = 12_000;
/** The admission client is built with this timeout (src/server.js): over the backend's 500 ms lock wait. */
const ADMISSION_CLIENT_MS = 1500;
const MIN_DOOR_MS = 500;
const DOOR_SLACK_MS = 100;
const MAX_STORES = 3;
const STOPPED_MS = 60 * 60 * 1000;
const MAX_STOPPED = 5000;

const STAGES = Object.freeze(['search', 'door', 'pointers', 'judge', 'admission']);
const VERDICTS = Object.freeze(['confirmed', 'likely', 'not_shown']);
const MATCHED = Object.freeze(['confirmed', 'likely']);
const MAX_REASON_KINDS = 30;
const MAX_BRAND_LENGTH = 200;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
// The product's signature, and only it. Lane-pointers also takes `prod::` and `ext:` keys, but a blocked pair is found
// only under the key it was kept under: a product named by whichever spelling the caller used would have several.
const PRODUCT_KEY_RE = /^sig_[0-9a-f]{32}$/;
// The admission reasons that may be in a line; anything else is `other`.
const ADMISSION_REASONS = Object.freeze(new Set([
  'live_checks_passed', 'live_check_failed', 'live_check_unreadable', 'served_tier', 'marketplace_host', 'excluded', 'held',
  'withdrawn', 'no_seller_key', 'empty_brand_key', 'invalid_market', 'unknown_decision', 'unknown_market',
  'international_domain', 'invalid_host', 'shared_platform_host', 'unregistrable_domain', 'wildcard_brand',
  'key_mismatch_database', 'report_only',
]));
/** What refuses a seller whichever of its keys it is recorded under. */
const ADMISSION_STOPS = Object.freeze(new Set(['excluded', 'held', 'withdrawn']));
// The judge's reason tokens; a reason in any other shape could carry text and is `other`.
// `veto:conflict:<word>`: a conflict word (refill, tester, mini, edp...) in one title only; the backend's words are a
// closed set of [a-z0-9_] tokens (staging pass 3, 2026-12-08: 64 of them were counted as `other`).
// `partner_text_truncated`: a partner field passed the backend's cap, so the model read it cut.
// `rules:gtin` / `rules:text` / `rules:unclear`: the backend's RULES FIRST (identity_rules_first) settled the pair with
// no model call, or (mode only) found it unclear and did not show it.
// `floor:ungrounded` / `floor:would_drop`: the backend's GROUNDING FLOOR (IDENTITY_REQUEST_JUDGE_GROUNDING_FLOOR) turned
// an agent likely whose line is not grounded into not_shown (on), or says it would have (shadow; the verdict stands).
const JUDGE_REASON_RES = Object.freeze([
  /^(?:source_terms|deadline|budget|prompt_too_long|error|partner_text_truncated)$/,
  /^rules:(?:gtin|text|unclear)$/,
  /^floor:(?:ungrounded|would_drop)$/,
  /^(?:veto|unknown):[a-z0-9_]{1,48}$/,
  /^veto:conflict:[a-z0-9_]{1,48}$/,
  /^(?:matcher|sceptic):(?:dropped|different|no_answer)$/,
  /^(?:matcher|sceptic):differ:[a-z_]{1,16}$/,
  /^(?:matcher|sceptic):error:[A-Za-z][A-Za-z0-9_]{0,63}$/,
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v == null ? '' : String(v).trim());
const code = (v) => (typeof v === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(v) ? v : 'other');
function bump(counts, key, by = 1) { counts[key] = (counts[key] || 0) + by; }

// --- the switches -------------------------------------------------------------------------------------------------

/** An integer setting: not an integer is the default, out of range is clamped. */
function clampedInt(raw, fallback, low, high) {
  const s = str(raw);
  if (!/^[0-9]{1,9}$/.test(s)) return fallback;
  return Math.min(high, Math.max(low, Number(s)));
}
const doorPerHostMin = (env = process.env) => clampedInt(env && env[DOOR_PER_HOST_FLAG], 2, 1, 30);
const doorPerMin = (env = process.env) => clampedInt(env && env[DOOR_PER_MIN_FLAG], 10, 1, 60);
/** The stop dial: any value but unset or empty stops (a typo stops too). */
const stopDialOn = (env = process.env) => str(env && env[STOP_FLAG]) !== '';
/** May an eval run call the judge? Only `on` (case-insensitive): anything else, unset included, ends it before. */
const evalJudgeOn = (env = process.env) => str(env && env[EVAL_JUDGE_FLAG]).toLowerCase() === 'on';
/** The page-link rule a run checks under: `same_domain` (case-insensitive) only; anything else, unset included, is `same_host`. */
const pageLinkRule = (env = process.env) => (str(env && env[PAGE_LINK_RULE_FLAG]).toLowerCase() === SAME_DOMAIN ? SAME_DOMAIN : SAME_HOST);
/** { backend, client, stage } ms for one judge call, from LIVE_LANE_SHADOW_JUDGE_MS (read per run). */
function judgeTimes(env = process.env) {
  const backend = clampedInt(env && env[JUDGE_MS_FLAG], JUDGE_BACKEND_MS, JUDGE_MS_FLOOR, JUDGE_MS_CEILING);
  return { backend, client: backend + JUDGE_CLIENT_SLACK_MS, stage: backend + JUDGE_STAGE_SLACK_MS };
}

// --- the gate -----------------------------------------------------------------------------------------------------

/**
 * The store-visit gate. `take(domains)` is asked BEFORE a visit, with every domain the visit may reach, and counts it:
 * 'ok' | 'stopped' | 'host_cap' | 'minute_cap'. Synchronous, so concurrent runs cannot pass it together.
 */
function createDoorGate({ env = () => process.env, now = Date.now } = {}) {
  const perHost = createHostReadBudget({ limit: () => doorPerHostMin(env()), now });
  const overall = createHostReadBudget({ limit: () => doorPerMin(env()), now });
  const stopped = new Map(); // hash of a domain -> until
  const hashOf = (domain) => crypto.createHash('sha256').update(domain).digest('hex');
  const hashesOf = (domains) => [...new Set((Array.isArray(domains) ? domains : []).filter(Boolean))].map(hashOf);

  function forgetOld() {
    const t = now();
    for (const [k, until] of stopped) if (until <= t) stopped.delete(k);
  }
  function isStopped(hashes) {
    forgetOld();
    // Too many to remember one more: nothing is visited until some lapse (at 60 visits a minute this is never reached).
    return stopped.size >= MAX_STOPPED || hashes.some((h) => stopped.has(h));
  }
  function take(domains) {
    const hashes = hashesOf(domains);
    if (!hashes.length) return 'host_cap'; // no name, no visit (the budget below lets an empty key through)
    if (isStopped(hashes)) return 'stopped';
    for (const h of hashes) if (!perHost.take(h)) return 'host_cap';
    return overall.take('all') ? 'ok' : 'minute_cap';
  }
  function stop(domains) {
    for (const h of hashesOf(domains)) stopped.set(h, now() + STOPPED_MS);
  }
  const serverErrors = new Map(); // hash of a domain -> { n, until }
  /** A 5xx from a store, counted per domain: true when this one stops it (the second within STOPPED_MS). */
  function serverError(domains) {
    const t = now();
    for (const [k, e] of serverErrors) if (e.until <= t) serverErrors.delete(k);
    const hashes = hashesOf(domains);
    let stops = false;
    for (const h of hashes) {
      const e = serverErrors.get(h);
      const n = e ? e.n + 1 : 1;
      if (serverErrors.size < MAX_STOPPED || e) serverErrors.set(h, { n, until: t + STOPPED_MS });
      if (n >= SERVER_ERRORS_TO_STOP) stops = true;
    }
    if (stops) {
      stop(domains);
      for (const h of hashes) serverErrors.delete(h);
    }
    return stops;
  }
  return { take, stop, serverError, stats: () => ({ stopped: stopped.size, server_errors: serverErrors.size }) };
}

let processGate = null;
/** The process's gate: the caps are per process, whoever builds a lane. */
function processDoorGate() {
  if (!processGate) processGate = createDoorGate();
  return processGate;
}

// --- one run --------------------------------------------------------------------------------------------------------

/** `fn` bounded by `ms`: { value } | { timeout } | { error }, with its ms. Never rejects; a late settle is swallowed. */
async function bounded(now, ms, fn) {
  const t0 = now();
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timeout: true }), Math.max(1, Math.floor(ms)));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const work = Promise.resolve().then(fn).then((value) => ({ value }), () => ({ error: true }));
  const out = await Promise.race([work, late]);
  clearTimeout(timer);
  return { ...out, ms: Math.max(0, now() - t0) };
}

function newFields(input) {
  return {
    brand_search_time: NOT_MEASURED, // FIRST in every line
    event: EVENT,
    request_id: typeof input.requestId === 'string' && REQUEST_ID_RE.test(input.requestId) ? input.requestId : null,
    market: /^[A-Z]{2}$/.test(str(input.market)) ? str(input.market) : null,
    mode: 'shadow',
    stages: FULL,
    // `stored`: a product of ours; `partner`: a partner's own line, read as its brand, title and variant title only.
    anchor_kind: input.partnerAnchor === true ? 'partner' : 'stored',
    outcome: null,
    reason: null,
    started_after_call_ms: null,
    preflight_ms: null,
    preflight_pointers: null,
    preflight_judge: null,
    search_ms: null,
    search_done_from_call_ms: null,
    search_reason: null,
    search_http_status: null,
    search_error_code: null,
    query_redactions: 0,
    door_ms: null,
    door_done_from_call_ms: null,
    door_store_max_ms: null,
    door_visits: 0,
    door_requests: 0,
    door_ok: 0,
    door_stopped_429_403: 0, // a 429, a 430 or a 403 (the name is kept for the log's readers)
    door_stopped_5xx: 0,
    door_not_visited: {},
    door_skips: {},
    door_http: {},
    door_pairs: {},
    pointers_ms: null,
    pointers_done_from_call_ms: null,
    pointers_reason: null,
    pointers_http_status: null,
    pointers_mode: null,
    pointers_calls: 0,
    pointers_keys: 0,
    pointers_skipped: null,
    partner_tokens_dropped: 0,
    pointers_blocked: 0,
    judge_ms: null,
    judge_backend_ms: null,
    judge_done_from_call_ms: null,
    judge_reason: null,
    judge_http_status: null,
    judge_error_code: null,
    judge_mode: null,
    judge_deadline_hit: null,
    judge_sent: 0,
    verdict_confirmed: 0,
    verdict_likely: 0,
    verdict_not_shown: 0,
    verdict_invalid: 0,
    verdict_missing: 0,
    verdict_reasons: {},
    rules_first: null, // the backend's RULES FIRST counts, when its switch is not off (rulesFirstOf)
    grounding_floor: null, // the backend's GROUNDING FLOOR counts, when its switch is not off (groundingFloorOf)
    admission_ms: null,
    admission_done_from_call_ms: null,
    admission_sellers: 0,
    admission_calls: 0,
    admission_outcomes: {},
    admission_http: {},
    admission_modes: {},
    admission_reasons: {},
    admission_sellers_stopped: 0,
    admission_mode_read: null,
    admission_sellers_would_show: 0,
    candidates_found: 0,
    candidates_accepted: 0,
    // Accepted candidates whose door product names no brand, and the judge's verdict for each of them that was sent
    // (confirmed / likely / not_shown, or missing when it gave none): how brand-less listings fared.
    door_brand_absent_passed: 0,
    verdicts_brand_absent: {},
    refused: {},
    // Each `link_host` refusal again, by WHICH door link was on another host (the page, or the checkout link when the
    // page's was not) and what that host is to the door's (liveListingRules.linkHostRelation): page_same_domain,
    // checkout_myshopify, ... Codes only, never a host. Sums to refused.link_host.
    door_link_host: {},
    // Page links that passed ONLY under LIVE_LANE_PAGE_LINK_RULE=same_domain (on the door's registrable domain, pair
    // proven or same), by the same code: `page_same_domain`. A later check may still refuse the listing (counted in
    // `refused`). Empty under `same_host`.
    door_link_host_passed: {},
    // The page-link rule this run checked under: `same_host` (today's, the default) or `same_domain`. Null until the
    // door stage.
    page_link_rule: null,
    catalog_product_id_shapes: {},
    catalog_variant_id_shapes: {},
    door_product_id_shapes: {},
    would_add_ms: null,
    would_add_parallel_ms: null,
    total_ms: null,
    // The recall test (./evalExpect.js): null on every run without an eval set. Codes and counts only.
    eval: null,
  };
}

/** The run's clock, bound and line. */
function newRun(ctx, input) {
  const { now } = ctx;
  const t0 = now();
  const start = Number.isFinite(input.startedAtMs) ? input.startedAtMs : t0;
  const fields = newFields(input);
  fields.started_after_call_ms = Math.max(0, t0 - start);
  const left = () => t0 + TOTAL_BOUND_MS - now();
  const stageDone = (stage, ms) => {
    fields[`${stage}_ms`] = ms;
    fields[`${stage}_done_from_call_ms`] = Math.max(0, now() - start);
  };
  const refuse = (reason) => bump(fields.refused, reason);
  const tracker = createEvalTracker(input.evalExpect, { shade: typeof input.evalShade === 'string' ? input.evalShade : null });
  const end = (outcome, reason = null) => {
    fields.outcome = outcome;
    fields.reason = reason;
    fields.eval = tracker ? tracker.fields() : null;
    // What the stages that ran would have added, one after another: no stage is credited for running beside another.
    const ran = STAGES.map((s) => fields[`${s}_ms`]).filter((ms) => ms !== null);
    fields.would_add_ms = ran.length ? ran.reduce((a, b) => a + b, 0) : null;
    // The same with the stores read in parallel: the door stage counted as its slowest store, beside the serial sum.
    fields.would_add_parallel_ms = fields.would_add_ms === null ? null
      : fields.would_add_ms - (fields.door_ms || 0) + (fields.door_ms === null ? 0 : (fields.door_store_max_ms || 0));
    fields.total_ms = Math.max(0, now() - t0);
    return null; // a stage that ended the run answers this
  };
  return { fields, now, left, stageDone, refuse, end, eval: tracker, bounded: (ms, fn) => bounded(now, Math.min(ms, left()), fn) };
}

// --- before anything is spent -----------------------------------------------------------------------------------------

/** The stored product's key as lane-pointers takes one, or null. */
function anchorKeyOf(input) {
  const ids = [input.productKey, isObj(input.anchor) ? input.anchor.product_id : null];
  const key = ids.find((v) => typeof v === 'string' && PRODUCT_KEY_RE.test(v));
  return key ? { product_key: key } : null;
}

/**
 * A partner's own line as the judge and the catalog search take it: its brand, title and variant title, each capped, and
 * nothing else (owner 2026-12-02: "Partner's three fields", and "Yes, allow the search" for the catalog search's words).
 * No link, no image, no gtin, no price: none of them is in `partnerText`, and none is added here. Null without a title.
 */
function partnerListing(text) {
  if (!isObj(text)) return null;
  const title = capText(scrubPartnerText(text.title).text);
  if (!title) return null;
  return {
    source: 'partner_input', title, brand: capText(scrubPartnerText(text.brand).text), variant_title: capText(scrubPartnerText(text.variant_title).text),
  };
}

// THE PARTNER SCRUB. A partner types its three fields; a link, an email, a member id or a GTIN typed INSIDE one of them is
// not product text and goes nowhere: neither into the catalog search's words nor to the judge. Whole tokens are dropped
// (counted, never logged): a host (one of these endings) or a host with a path, a token with a scheme, '@', '?' or '=',
// one that starts with '/', a run of 7 or more digits, and a long token of letters and digits mixed like an id. Product
// words such as `30ml/1oz`, `#21`, `1.7oz` and `No.5` stay.
const PARTNER_HOST_END = /\.(com|net|org|io|co|shop|store|us|uk|ca|au|nz|de|fr|it|es|nl|jp|kr|cn|tw|hk|sg|my|in|info|biz|app|dev|me|ai|ly|site|online|invalid|test|example|local)$/i;
const HOST_LIKE = /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
function partnerTokenDropped(token) {
  const t = token.replace(/^[("'[<]+/u, '').replace(/[)"'\]>,.;:!]+$/u, '');
  if (!t) return false;
  if (/[@\\?=]/.test(t) || /:\/\//.test(t) || (t.startsWith('/') && t.length > 1)) return true; // a lone '/' is no path
  const head = t.split('/')[0];
  if (HOST_LIKE.test(head) && PARTNER_HOST_END.test(head)) return true;
  if (/\d{7,}/.test(t)) return true;
  const digits = (t.match(/\d/g) || []).length;
  const letters = (t.match(/[A-Za-z]/g) || []).length;
  return t.length >= 12 && /^[A-Za-z0-9_-]+$/.test(t) && digits >= 3 && letters >= 3;
}
/** A partner field with those tokens dropped: { text, dropped }. */
function scrubPartnerText(value) {
  if (typeof value !== 'string') return { text: null, dropped: 0 };
  const tokens = value.split(/\s+/u).filter(Boolean);
  const kept = tokens.filter((tok) => !partnerTokenDropped(tok));
  return { text: kept.join(' ') || null, dropped: tokens.length - kept.length };
}
const partnerDropped = (text) => (isObj(text)
  ? ['brand', 'title', 'variant_title'].reduce((n, k) => n + scrubPartnerText(text[k]).dropped, 0) : 0);

/** Why this run starts nothing, from what is known here, or null. */
function localSkip(ctx, input, run) {
  const partner = input.partnerAnchor === true;
  if (stopDialOn(ctx.env())) return 'stop_dial';
  if (!run.fields.market) return 'no_market';
  if (partner) {
    const text = partnerListing(input.partnerText);
    if (!text) return 'partner_no_text';
    if (!ctx.buildAnchorQuery(text)) return 'anchor_no_title';
    if (!text.brand || text.brand.length > MAX_BRAND_LENGTH) return 'anchor_no_brand';
  } else {
    if (!isObj(input.anchor)) return 'no_anchor';
    if (!ctx.buildAnchorQuery(input.anchor)) return 'anchor_no_title';
    const anchor = ctx.boundedAnchor(input.anchor);
    if (!anchor.host || !judgeUrl(anchor.url)) return 'anchor_no_link'; // the judge takes none without
    if (!anchor.brand || anchor.brand.length > MAX_BRAND_LENGTH) return 'anchor_no_brand';
    if (!anchorKeyOf(input)) return 'no_anchor_key';
  }
  if (!ctx.marketCurrency(run.fields.market)) return 'no_market_currency';
  if (!ctx.doorReadsReady(ctx.env())) return 'relay_off';
  const lane = ctx.catalogLane();
  if (!isObj(lane) || typeof lane.searchForLiveLane !== 'function') return 'no_catalog_lane';
  // The catalog search would be refused anyway (lane off, query withheld, breaker, slot, rate cap): spend nothing.
  const searchRefusal = typeof lane.liveSearchRefusal === 'function' ? lane.liveSearchRefusal() : 'no_catalog_lane';
  if (searchRefusal) return `search_${code(searchRefusal)}`;
  if (!isObj(ctx.judge) || ctx.judge.configured() !== true) return 'judge_not_configured';
  // A partner line has no product of ours to key lane-pointers by: it skips that stage, so it needs no client.
  if (!partner && (!isObj(ctx.pointers) || ctx.pointers.configured() !== true)) return 'pointers_not_configured';
  if (!isObj(ctx.admission) || typeof ctx.admission.liveAdmission !== 'function' || typeof ctx.admission.readMode !== 'function') {
    return 'admission_not_configured';
  }
  return null;
}

/** Are the backend's switches there? One call to each, with nothing in it. A reason, or null. */
async function preflight(ctx, run, anchorKey) {
  const { fields } = run;
  const asked = await run.bounded(CAP_MS.preflight, async () => {
    if (anchorKey) {
      const p = await ctx.pointers.ready({ market: fields.market, anchor: anchorKey }, { timeoutMs: PREFLIGHT_CALL_MS });
      fields.preflight_pointers = isObj(p) && p.ok === true ? 'ok' : code(p && p.reason);
      if (fields.preflight_pointers !== 'ok') return;
    } else {
      fields.preflight_pointers = 'not_asked'; // a partner line: no lane-pointers stage
    }
    const j = await ctx.judge.judge({}, { deadlineMs: PREFLIGHT_CALL_MS });
    // An empty body is refused (400) by a judge that is on; a judge that is off answers 404 before it reads one.
    const on = isObj(j) && j.reason === 'judge_bad_request' && j.http_status === 400;
    // A 200 to an empty body is NOT a judge that is on (its meaning could change): it is counted, and nothing runs.
    fields.preflight_judge = on ? 'ok' : (isObj(j) && j.reason === 'ok' ? 'answered_empty' : code(j && j.reason));
  });
  fields.preflight_ms = asked.ms;
  if (asked.timeout || asked.error) return 'preflight_failed';
  if (fields.preflight_pointers !== 'ok' && fields.preflight_pointers !== 'not_asked') return 'pointers_not_ready';
  return fields.preflight_judge === 'ok' ? null : 'judge_not_ready';
}

// --- search -----------------------------------------------------------------------------------------------------------

/** The catalog's marked results of sellers the answer did not serve, at most MAX_STORES sellers. Null: the run ended. */
async function searchStage(ctx, input, run, queryFrom) {
  const { fields } = run;
  if (run.left() < CAP_MS.search) return run.end('budget_spent', 'search');
  const query = ctx.buildAnchorQuery(queryFrom);
  const s = await run.bounded(CAP_MS.search, () => ctx.catalogLane().searchForLiveLane({
    query, country: fields.market, budgetMs: ctx.searchBudgetMs, markResults: true,
  }));
  run.stageDone('search', s.ms);
  const found = isObj(s.value) ? s.value : {};
  fields.search_reason = s.timeout ? 'timeout' : code(found.reason);
  fields.search_http_status = Number.isInteger(found.http_status) ? found.http_status : null;
  fields.search_error_code = Number.isInteger(found.error_code) ? found.error_code : (typeof found.error_code === 'string' ? code(found.error_code) : null);
  fields.query_redactions = Number.isInteger(found.query_redactions) ? found.query_redactions : 0;
  if (fields.search_reason !== 'ok' || !(found.resultOf instanceof Map)) {
    return run.end(s.timeout || found.sent === true ? 'search_failed' : 'search_not_sent', fields.search_reason);
  }
  const { counts, results } = ctx.selectCandidates(found.products, ctx.servedHosts(input), {
    storeCap: Math.min(MAX_STORES, ctx.maxStores(ctx.env())), resultOf: found.resultOf,
  });
  Object.assign(fields, counts);
  fields.candidates_found = results.length;
  if (run.eval) run.eval.search(found.products, ctx.servedHosts(input), results);
  return results;
}

/** One candidate as the door stage asks for it, or null (counted) when its ids, link or domains cannot be used. */
function foundCandidate(result, run, seenVariants) {
  const { fields } = run;
  const refuse = (reason) => { run.refuse(reason); if (run.eval) run.eval.candidateRefused(result, reason); return null; };
  const snap = catalogResultSnapshot(result);
  if (!snap) return refuse('not_a_catalog_result');
  bump(fields.catalog_product_id_shapes, storeId(snap.product_id, 'Product').shape); // counted; never a key
  const variant = storeId(snap.variant_id, 'ProductVariant');
  bump(fields.catalog_variant_id_shapes, variant.shape);
  if (!variant.id) return refuse('variant_id_shape');
  const link = parseLink(snap.url);
  if (link.problem) return refuse(link.problem);
  if (!HOST_RE.test(snap.host)) return refuse('no_seller_host');
  const linkDomain = sellerDomainKey(link.host);
  const sellerDomain = sellerDomainKey(snap.host);
  if (!linkDomain || !sellerDomain) return refuse('domain_not_canonical');
  if (seenVariants.has(variant.id)) return refuse('duplicate_variant');
  seenVariants.add(variant.id);
  return { result, variantId: variant.id, linkDomain, sellerDomain, sellerHost: snap.host };
}

/** The candidates by store (one link domain of one seller), at most MAX_STORES; the rest are counted. */
function storesOf(results, run) {
  const seenVariants = new Set();
  const stores = new Map();
  for (const result of results) {
    const c = foundCandidate(result, run, seenVariants);
    if (!c) continue;
    const key = `${c.linkDomain}\u0000${c.sellerHost}`;
    if (!stores.has(key) && stores.size >= MAX_STORES) {
      run.refuse('store_cap');
      if (run.eval) run.eval.storeCapped(c.result);
      continue;
    }
    if (!stores.has(key)) stores.set(key, { domains: [...new Set([c.linkDomain, c.sellerDomain])], candidates: [], read: null });
    stores.get(key).candidates.push(c);
  }
  return [...stores.values()];
}

// --- door -------------------------------------------------------------------------------------------------------------

const MARKS_RE = /[®™]|\((?:r|tm)\)/giu;
/** A brand as two spellings of it are compared here. Never sent: the backend computes the brand key. */
const normalBrand = (v) => str(v).replace(MARKS_RE, '').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

/**
 * A link rule's verdict on one of the door's links: { refused } (a code, or null), and `byDomain` when it passed only
 * because `domainOk` let a link on the door's registrable domain through (see THE PAGE-LINK RULE).
 */
function linkCheck(link, host, sanitize, domainOk) {
  const parsed = parseLink(link);
  if (parsed.problem) return { refused: parsed.problem, byDomain: false };
  let byDomain = false;
  if (!sameHost(parsed.host, host)) {
    if (!(domainOk && pageOnDoorDomain(parsed.host, host))) return { refused: 'link_host', byDomain: false };
    byDomain = true;
  }
  let same = false;
  try { same = sanitize({ url: link }).url === link; } catch { same = false; }
  return same ? { refused: null, byDomain } : { refused: 'link_sanitized', byDomain: false };
}

/**
 * For a listing refused `link_host`: which link (the first that refused, in doorRefusal's order) and what its host is
 * to the door's, as `<page|checkout>_<relation>`. Null when no link is on another host. `pagePassed`: the page passed
 * under the page-link rule, so the refusal is the checkout link's.
 */
function linkHostDetail(listed, host, pagePassed = false) {
  const links = listed.checkout_url ? [['page', listed.url], ['checkout', listed.checkout_url]] : [['page', listed.url]];
  for (const [which, link] of pagePassed ? links.slice(1) : links) {
    const parsed = parseLink(link);
    if (parsed.problem) return null;
    if (!sameHost(parsed.host, host)) return `${which}_${linkHostRelation(parsed.host, host)}`;
  }
  return null;
}

/** What `on` would refuse one listed variant for, or null. Codes only. */
function doorRefusal(listed, opts) {
  return doorCheck(listed, opts).refused;
}

/**
 * doorRefusal's verdict, { refused, pageByDomain }: `pageByDomain` when the page link passed only under the page-link
 * rule (`pageRule` same_domain and `pair` proven or same). `pageRule` defaults to same_host, today's rule.
 */
function doorCheck(listed, { host, currency, brand, sanitize, pageRule = SAME_HOST, pair = null }) {
  const refusal = (refused, pageByDomain = false) => ({ refused, pageByDomain });
  if (listed.state === 'not_found') return refusal('variant_not_found');
  if (listed.state !== 'listed') return refusal('variant_ambiguous');
  if (!listed.product_id) return refusal('product_id_shape');
  if (!capText(listed.title)) return refusal('title_missing');
  // The page, and the checkout link too when the door gives one: either could be the one a buyer is handed. Only the
  // page may pass on the door's registrable domain (THE PAGE-LINK RULE); the checkout link is always sameHost.
  const domainOk = pageRule === SAME_DOMAIN && PAIRS_FOR_DOMAIN.has(pair);
  let pageByDomain = false;
  for (const [which, link] of listed.checkout_url ? [['page', listed.url], ['checkout', listed.checkout_url]] : [['page', listed.url]]) {
    const r = linkCheck(link, host, sanitize, which === 'page' && domainOk);
    if (r.refused) return refusal(r.refused, pageByDomain);
    if (which === 'page') pageByDomain = r.byDomain;
  }
  return refusal(afterLinks(listed, { currency, brand }), pageByDomain);
}

/** doorCheck's checks after the links, in order: a code or null. */
function afterLinks(listed, { currency, brand }) {
  if (!capUrl(judgeUrl(listed.url))) return 'link_too_long';
  // A Shopify store's UCP product names no brand at all (read on staging 2026-12-08: no vendor, brand, brand_name or
  // manufacturer on a brand's own store, search or lookup). Such a listing is NOT refused here: it goes to the judge
  // with brand null (judgeListing; the anchor's brand is never copied into it), where a missing brand reads as unknown,
  // caps the verdict at likely and vetoes nothing (owner 2026-12-08: "(d) Judge decides"). It is counted
  // (door_brand_absent_passed, verdicts_brand_absent). A brand the door DOES state must be ours.
  if (listed.brand && normalBrand(listed.brand) !== normalBrand(brand)) return 'brand_mismatch';
  if (listed.price === null) return 'price_missing';
  if (listed.currency !== currency) return 'currency_wrong';
  if (listed.in_stock === false) return 'not_in_stock';
  return listed.in_stock === true ? null : 'stock_unknown';
}

/** The door's listing as the judge is sent it. */
function judgeListing(listed, host) {
  return {
    source: 'shopify_door',
    host,
    url: capUrl(judgeUrl(listed.url)),
    title: capText(listed.title),
    variant_title: capText(listed.variant_title),
    brand: capText(listed.brand),
    price: listed.price,
    currency: listed.currency,
    image_url: capUrl(judgeUrl(listed.image_url)),
    gtin: null,
    product_id: listed.product_id,
    variant_id: listed.variant_id,
  };
}

/** The read of one store: the door's answer, or null (counted). The visit is taken before it is made. */
async function visitStore(ctx, run, store) {
  const { fields } = run;
  if (stopDialOn(ctx.env())) { bump(fields.door_not_visited, 'stop_dial'); return 'stop_dial'; } // read per visit
  const budget = Math.floor(Math.min(CAP_MS.door_store, run.left() - DOOR_SLACK_MS));
  if (budget < MIN_DOOR_MS) { bump(fields.door_not_visited, 'budget'); return 'budget'; }
  const taken = ctx.doorGate.take(store.domains);
  if (taken !== 'ok') { bump(fields.door_not_visited, taken); return taken; }
  fields.door_visits += 1;
  store.visited = true;
  const r = await run.bounded(budget + DOOR_SLACK_MS, () => ctx.readDoorListing({
    results: store.candidates.map((c) => c.result), market: fields.market, budgetMs: budget,
  }));
  fields.door_store_max_ms = Math.max(fields.door_store_max_ms || 0, r.ms);
  const read = isObj(r.value) ? r.value : null;
  if (read) {
    fields.door_requests += Number.isInteger(read.hops) ? read.hops : 0;
    for (const hop of ['profile', 'lookup']) {
      if (isObj(read.http) && Number.isInteger(read.http[hop])) bump(fields.door_http, `${hop}_${read.http[hop]}`);
    }
  }
  if (read && read.ok === true) { fields.door_ok += 1; bump(fields.door_pairs, code(read.pair)); store.read = read; return 'ok'; }
  const skip = read ? code(read.skip) : (r.timeout ? 'timeout' : 'error');
  bump(fields.door_skips, skip);
  if (skip === SKIP.STOPPED) { ctx.doorGate.stop(store.domains); fields.door_stopped_429_403 += 1; }
  else if (read && serverErrorIn(read.http) && typeof ctx.doorGate.serverError === 'function' && ctx.doorGate.serverError(store.domains)) {
    fields.door_stopped_5xx += 1;
  }
  return skip;
}

/** Did any hop of a store's read answer a 5xx? */
const serverErrorIn = (http) => isObj(http) && ['profile', 'lookup'].some((hop) => Number.isInteger(http[hop]) && http[hop] >= 500 && http[hop] <= 599);

/** Why the candidates of a store that was not read are refused. */
const notReadRefusal = (outcome) => (outcome === SKIP.PAIR_UNKNOWN ? 'pair_unknown' : 'door_not_read');

/** The candidates whose door listing `on` would not refuse. Null: the run ended. */
async function doorStage(ctx, run, results, { brand, sanitize }) {
  const { fields, now } = run;
  const t0 = now();
  const accepted = [];
  const pageRule = pageLinkRule(ctx.env()); // read once per run
  fields.page_link_rule = pageRule;
  for (const store of storesOf(results, run)) {
    const outcome = await visitStore(ctx, run, store);
    if (run.eval) run.eval.store(store.domains, outcome, store.visited === true);
    if (outcome === 'stop_dial') {
      run.stageDone('door', Math.max(0, now() - t0));
      return run.end('stopped', 'stop_dial');
    }
    if (!store.read) {
      for (const _c of store.candidates) run.refuse(notReadRefusal(outcome));
      continue;
    }
    store.candidates.forEach((c, i) => {
      const listed = isObj(store.read.variants[i]) ? store.read.variants[i] : { state: 'not_found' };
      if (listed.state === 'listed') bump(fields.door_product_id_shapes, code(listed.product_id_shape));
      const check = listed.variant_id === c.variantId
        ? doorCheck(listed, { host: store.read.host, currency: ctx.marketCurrency(fields.market), brand, sanitize, pageRule, pair: store.read.pair })
        : { refused: 'variant_not_found', pageByDomain: false };
      const { refused } = check;
      if (check.pageByDomain) bump(fields.door_link_host_passed, 'page_same_domain');
      const linkHost = refused === 'link_host' ? linkHostDetail(listed, store.read.host, check.pageByDomain) : null;
      if (linkHost) bump(fields.door_link_host, linkHost);
      if (run.eval) run.eval.listing(store.domains, refused, linkHost, listed.variant_title);
      if (refused) run.refuse(refused);
      else {
        if (!listed.brand) fields.door_brand_absent_passed += 1;
        accepted.push({ store, candidate: c, listed });
      }
    });
  }
  run.stageDone('door', Math.max(0, now() - t0));
  fields.candidates_accepted = accepted.length;
  return accepted.length ? accepted : run.end('none_accepted');
}

// --- pointers -----------------------------------------------------------------------------------------------------------

/** One accepted candidate's keys: the link's domain, and the seller.domain too when the profile proved the pair. */
function pointerKeysOf({ store, candidate, listed }) {
  const domains = store.read.pair === 'proven' ? [candidate.linkDomain, candidate.sellerDomain] : [candidate.linkDomain];
  return domains.map((d) => ({ seller_domain: d, store_product_id: listed.product_id, store_variant_id: listed.variant_id }));
}

/** The accepted candidates no key of which is blocked. Null: the run ended (anything but a full answer judges nothing). */
async function pointersStage(ctx, run, accepted, anchorKey) {
  const { fields } = run;
  if (run.left() < CAP_MS.pointers) return run.end('budget_spent', 'pointers');
  const keys = accepted.flatMap(pointerKeysOf);
  fields.pointers_keys = keys.length;
  const r = await run.bounded(CAP_MS.pointers, () => ctx.pointers.pointers(
    { market: fields.market, anchor: anchorKey, candidates: keys }, { timeoutMs: POINTERS_CALL_MS }));
  run.stageDone('pointers', r.ms);
  const p = isObj(r.value) ? r.value : {};
  fields.pointers_calls = Number.isInteger(p.chunks) ? p.chunks : 0;
  fields.pointers_http_status = Number.isInteger(p.http_status) ? p.http_status : null;
  fields.pointers_mode = p.mode === 'on' || p.mode === 'shadow' ? p.mode : null;
  fields.pointers_reason = r.timeout ? 'pointers_timeout' : (p.ok === true ? 'ok' : code(p.reason));
  if (p.ok !== true || !(p.blocked instanceof Set)) return run.end('pointers_failed', fields.pointers_reason);
  const open = accepted.filter((a) => !pointerKeysOf(a).some((k) => p.blocked.has(keyOf(k))));
  if (run.eval) for (const a of accepted) if (!open.includes(a)) run.eval.blocked(a.store.domains);
  fields.pointers_blocked = accepted.length - open.length;
  return open.length ? open : run.end('all_blocked');
}

// --- judge --------------------------------------------------------------------------------------------------------------

const judgeReason = (v) => (typeof v === 'string' && JUDGE_REASON_RES.some((re) => re.test(v)) ? v : 'other');

/** index -> result, for `n` sent. An index answered twice has NO verdict (neither answer is believed). */
function verdictsOf(payload, n, fields) {
  const seen = new Set();
  const verdicts = new Map();
  for (const r of Array.isArray(payload.results) ? payload.results : []) {
    const known = isObj(r) && Number.isInteger(r.index) && r.index >= 0 && r.index < n && VERDICTS.includes(r.verdict);
    if (!known) { fields.verdict_invalid += 1; continue; }
    if (seen.has(r.index)) { verdicts.delete(r.index); fields.verdict_invalid += 1; continue; }
    seen.add(r.index);
    verdicts.set(r.index, r);
  }
  for (const r of verdicts.values()) {
    fields[`verdict_${r.verdict}`] += 1;
    for (const reason of Array.isArray(r.reasons) ? r.reasons : []) {
      const token = judgeReason(reason);
      if (token in fields.verdict_reasons || Object.keys(fields.verdict_reasons).length < MAX_REASON_KINDS) bump(fields.verdict_reasons, token);
    }
  }
  fields.verdict_missing = n - verdicts.size;
  return verdicts;
}

const RULES_FIRST_MODES = Object.freeze(['shadow', 'on', 'only']);
// settled_text_own_domain / _stated_brand: which reading settled a text pair; settled_gtin_cores_differ: barcode
// settles whose title cores differ (a mistyped barcode would show there).
const RULES_FIRST_COUNTS = Object.freeze(['settled_gtin', 'settled_text', 'unclear', 'settled_text_own_domain',
  'settled_text_stated_brand', 'settled_gtin_cores_differ']);
const RULES_FIRST_SAID = Object.freeze(['confirmed', 'likely', 'not_shown', 'missing']);
const countOf = (v) => (Number.isInteger(v) && v >= 0 && v <= 1000 ? v : null);

/** The backend's rules-first counts as they may be logged: a known mode and bounded counts, else null. */
function rulesFirstOf(rf) {
  if (!isObj(rf) || !RULES_FIRST_MODES.includes(rf.mode)) return null;
  const out = { mode: rf.mode };
  for (const k of RULES_FIRST_COUNTS) out[k] = countOf(rf[k]);
  if (isObj(rf.agents_on_settled)) {
    out.agents_on_settled = {};
    for (const k of RULES_FIRST_SAID) out.agents_on_settled[k] = countOf(rf.agents_on_settled[k]) ?? 0;
  }
  return out;
}

const GROUNDING_FLOOR_MODES = Object.freeze(['shadow', 'on']);
// checked: agent likely verdicts the floor looked at; would_drop (shadow) / dropped (on): those whose line is not
// grounded; cause_text: the title cores share under half their words; cause_agent: the text grounds it, an agent did not.
const GROUNDING_FLOOR_COUNTS = Object.freeze(['checked', 'would_drop', 'dropped', 'cause_text', 'cause_agent']);

/** The backend's grounding-floor counts as they may be logged: a known mode and bounded counts, else null. */
function groundingFloorOf(gf) {
  if (!isObj(gf) || !GROUNDING_FLOOR_MODES.includes(gf.mode)) return null;
  const out = { mode: gf.mode };
  for (const k of GROUNDING_FLOOR_COUNTS) out[k] = countOf(gf[k]);
  return out;
}

/** The candidates the judge matched. Null: the run ended. */
async function judgeStage(ctx, run, open, anchor) {
  const { fields } = run;
  const times = judgeTimes(ctx.env());
  fields.judge_backend_ms = times.backend;
  if (run.left() < times.stage) return run.end('budget_spent', 'judge');
  fields.judge_sent = open.length;
  const r = await run.bounded(times.stage, () => ctx.judge.judge({
    request_id: fields.request_id || ctx.randomId(),
    market: fields.market,
    deadline_ms: times.backend,
    anchor: anchor.source === 'partner_input'
      ? partnerListing(anchor) // brand, title and variant title: nothing else of the line goes to the judge
      : { ...anchor, url: capUrl(judgeUrl(anchor.url)), image_url: capUrl(judgeUrl(anchor.image_url)) },
    candidates: open.map((o) => judgeListing(o.listed, o.store.read.host)),
  }, { deadlineMs: times.client }));
  run.stageDone('judge', r.ms);
  const j = isObj(r.value) ? r.value : {};
  fields.judge_reason = r.timeout ? 'judge_timeout' : (r.error ? 'judge_network' : code(j.reason));
  fields.judge_http_status = Number.isInteger(j.http_status) ? j.http_status : null;
  fields.judge_error_code = typeof j.error_code === 'string' ? code(j.error_code) : null;
  if (fields.judge_reason !== 'ok' || !isObj(j.payload)) return run.end('judge_failed', fields.judge_reason);
  fields.judge_mode = j.payload.mode === 'on' || j.payload.mode === 'shadow' ? j.payload.mode : 'other';
  fields.judge_deadline_hit = j.payload.deadline_hit === true;
  fields.rules_first = rulesFirstOf(j.payload.rules_first);
  fields.grounding_floor = groundingFloorOf(j.payload.grounding_floor);
  const verdicts = verdictsOf(j.payload, open.length, fields);
  if (run.eval) run.eval.judged(open.map((o) => ({ domains: o.store.domains })), verdicts);
  open.forEach((o, i) => {
    if (!o.listed.brand) bump(fields.verdicts_brand_absent, verdicts.has(i) ? verdicts.get(i).verdict : 'missing');
  });
  const matched = open.filter((_o, i) => verdicts.has(i) && MATCHED.includes(verdicts.get(i).verdict));
  return matched.length ? matched : run.end('no_match');
}

// --- admission ------------------------------------------------------------------------------------------------------------

/** One admission call, counted: { reason, show } as `on` would answer, or null. Ends the stage on a mode but `report`. */
async function admitOnce(ctx, run, requestId, doorRead) {
  const { fields } = run;
  if (run.left() < CAP_MS.admission_call) { bump(fields.admission_outcomes, 'budget'); return null; }
  if (stopDialOn(ctx.env())) return { stop: true, dial: true }; // read before every call
  fields.admission_calls += 1;
  const r = await run.bounded(CAP_MS.admission_call, () => ctx.admission.liveAdmission({ requestId, doorRead, requireMode: 'report' }));
  const d = isObj(r.value) ? r.value : {};
  const outcome = r.timeout ? 'timeout' : (r.error ? 'error' : code(d.kind === 'no_decision' ? d.code : d.kind));
  // The switch moved after the mode read: the backend refused before using the body (409). The stage ends.
  if (d.kind === 'no_decision' && d.code === 'mode_mismatch') { bump(fields.admission_outcomes, outcome); return { stop: true }; }
  bump(fields.admission_outcomes, outcome);
  if (Number.isInteger(d.http_status)) bump(fields.admission_http, String(d.http_status));
  else if (d.kind === 'decision') bump(fields.admission_http, '200');
  else if (d.kind === 'off') bump(fields.admission_http, '404');
  if (d.kind !== 'decision') return null;
  const mode = d.mode === 'report' || d.mode === 'on' ? d.mode : 'other';
  bump(fields.admission_modes, mode);
  if (mode !== 'report' || d.written === true) return { stop: true };
  const would = isObj(d.would) ? d.would : { reason: d.reason, show: false };
  const reason = ADMISSION_REASONS.has(would.reason) ? would.reason : 'other';
  bump(fields.admission_reasons, reason);
  return { reason, show: would.show === true };
}

/** Every key of one matched store asked, one after another. True when the stage must stop. */
async function admitSeller(ctx, run, requestId, reads) {
  const { fields } = run;
  const answers = [];
  for (const doorRead of reads) {
    const a = await admitOnce(ctx, run, requestId, doorRead);
    if (a && a.stop) return a.dial ? 'stop_dial' : 'admission_mode_not_report';
    answers.push(a);
  }
  if (answers.some((a) => a && ADMISSION_STOPS.has(a.reason))) fields.admission_sellers_stopped += 1;
  else if (answers.length && answers.every((a) => a && a.show)) fields.admission_sellers_would_show += 1;
  return null;
}

/** The backend's admission mode, read once before the stage: 'report' (and fail action refuse) runs it. Else a reason. */
async function admissionModeRefusal(ctx, run) {
  const { fields } = run;
  if (run.left() < CAP_MS.admission_call) return 'budget';
  const r = await run.bounded(CAP_MS.admission_call, () => ctx.admission.readMode());
  const m = isObj(r.value) ? r.value : {};
  if (r.timeout || r.error || m.kind !== 'mode') {
    fields.admission_mode_read = r.timeout ? 'timeout' : (r.error ? 'error' : code(m.kind === 'no_decision' ? m.code : m.kind));
    return 'mode_unreadable';
  }
  fields.admission_mode_read = m.mode === 'report' || m.mode === 'on' ? m.mode : 'other';
  if (m.mode !== 'report') return 'mode_not_report';
  return m.live_check_fail_action === 'refuse' ? null : 'fail_action_not_refuse';
}

/** The matched stores, admitted in `report`. Ends the run. */
async function admissionStage(ctx, run, matched, brand) {
  const { fields, now } = run;
  const t0 = now();
  if (dialed(ctx, run)) return null;
  const refusal = await admissionModeRefusal(ctx, run);
  if (refusal) {
    run.stageDone('admission', Math.max(0, now() - t0));
    return run.end('measured', `admission_skipped_${refusal}`);
  }
  const requestId = fields.request_id || ctx.randomId();
  let stopped = null;
  for (const store of new Set(matched.map((m) => m.store))) {
    const variantIds = matched.filter((m) => m.store === store).map((m) => m.listed.variant_id);
    const reads = ctx.listingAdmissionReads(store.read, { brand, variantIds });
    if (!reads.length) { bump(fields.admission_outcomes, 'no_input'); continue; }
    fields.admission_sellers += 1;
    stopped = await admitSeller(ctx, run, requestId, reads);
    if (stopped) break;
  }
  run.stageDone('admission', Math.max(0, now() - t0));
  if (stopped === 'stop_dial') return run.end('stopped', 'stop_dial');
  return run.end('measured', stopped);
}

// --- the run ----------------------------------------------------------------------------------------------------------------

/** The stop dial, read before every outbound call: true (and the run ended) when it is set. */
function dialed(ctx, run) {
  if (!stopDialOn(ctx.env())) return false;
  run.end('stopped', 'stop_dial');
  return true;
}

async function allStages(ctx, input, run) {
  const skip = localSkip(ctx, input, run);
  if (skip) return run.end('skipped', skip);
  const partner = input.partnerAnchor === true;
  const anchor = partner ? partnerListing(input.partnerText) : ctx.boundedAnchor(input.anchor);
  if (partner) run.fields.partner_tokens_dropped = partnerDropped(input.partnerText);
  const anchorKey = partner ? null : anchorKeyOf(input);
  const sanitizer = await run.bounded(CAP_MS.sanitizer, () => ctx.loadSanitizer());
  if (typeof sanitizer.value !== 'function') return run.end('skipped', 'sanitizer_unavailable');
  if (dialed(ctx, run)) return null;
  const notReady = await preflight(ctx, run, anchorKey);
  if (notReady) return run.end('skipped', notReady);

  if (dialed(ctx, run)) return null;
  const results = await searchStage(ctx, input, run, partner ? anchor : input.anchor);
  if (!results) return null;
  if (!results.length) return run.end('no_candidates');
  const accepted = await doorStage(ctx, run, results, { brand: anchor.brand, sanitize: sanitizer.value });
  if (!accepted) return null;
  let open = accepted;
  if (partner) run.fields.pointers_skipped = 'partner_anchor'; // no product of ours to key it by; counted, never asked
  else {
    if (dialed(ctx, run)) return null;
    open = await pointersStage(ctx, run, accepted, anchorKey);
  }
  if (!open) return null;
  // A recall-test run sends nothing to the judge unless LIVE_LANE_EVAL_JUDGE=on (every judge pass is its own go).
  if (run.eval && !evalJudgeOn(ctx.env())) return run.end('measured', 'eval_judge_off');
  if (dialed(ctx, run)) return null;
  const matched = await judgeStage(ctx, run, open, anchor);
  if (!matched) return null;
  // A partner line's brand is the partner's own spelling: it goes to the judge and the search only (the owner's grant),
  // never to the seller admission. Its admission stage is skipped, and counted.
  if (partner) return run.end('measured', 'admission_skipped_partner_anchor');
  return admissionStage(ctx, run, matched, anchor.brand);
}

/** Five-stage runs in flight in this process, at most MAX_RUNS_IN_FLIGHT: a run past it starts nothing (one line). */
const MAX_RUNS_IN_FLIGHT = 2;
let runsInFlight = 0;

async function loadSanitizer() {
  const { sanitizeResult } = await import('../../../safety-kernel/src/protocol/resultSanitizer.js');
  return (value) => sanitizeResult(value);
}

/**
 * The five stages for one answered call. Resolves to the line's fields (counts and codes). Never rejects.
 *
 * @param {object} deps  from ./getOffersLiveLane.js: now, env, catalogLane (() => lane), judge, pointers, admission,
 *   searchBudgetMs, buildAnchorQuery, boundedAnchor, selectCandidates, maxStores, servedHosts, randomId. Tests also give
 *   readDoorListing, doorGate, loadSanitizer.
 * @param {{ anchor?: object, productKey?: string, partnerAnchor?: boolean, market?: string, servedOffers?: object[],
 *           startedAtMs?: number, requestId?: string }} input
 */
async function runShadowStages(deps, input = {}) {
  const ctx = {
    readDoorListing: (request) => readSellerDoorListing(request, { env: deps.env() }),
    listingAdmissionReads,
    doorReadsReady,
    marketCurrency: currencyForBuyerRegion,
    loadSanitizer,
    ...deps,
    doorGate: deps.doorGate || processDoorGate(),
  };
  const run = newRun(ctx, isObj(input) ? input : {});
  // The cap is MAX_RUNS_IN_FLIGHT; only a caller in code (a test of the door gate under a burst) may raise it.
  const cap = Number.isInteger(deps.maxRunsInFlight) && deps.maxRunsInFlight > 0 ? deps.maxRunsInFlight : MAX_RUNS_IN_FLIGHT;
  if (runsInFlight >= cap) {
    run.end('skipped', 'runs_in_flight_cap');
    return run.fields;
  }
  runsInFlight += 1;
  try {
    await allStages(ctx, isObj(input) ? input : {}, run);
  } catch {
    run.end('error', 'error');
  } finally {
    runsInFlight -= 1;
  }
  return run.fields;
}

module.exports = {
  runShadowStages,
  doorPerHostMin,
  doorPerMin,
  stopDialOn,
  STOP_FLAG,
  EVAL_JUDGE_FLAG,
  evalJudgeOn,
  PAGE_LINK_RULE_FLAG,
  pageLinkRule,
  createDoorGate,
  processDoorGate,
  bounded,
  doorRefusal,
  doorCheck,
  judgeListing,
  verdictsOf,
  anchorKeyOf,
  partnerListing,
  scrubPartnerText,
  newRun,
  MAX_RUNS_IN_FLIGHT,
  newFields,
  loadSanitizer,
  DOOR_PER_HOST_FLAG,
  DOOR_PER_MIN_FLAG,
  EVENT,
  LINE_MESSAGE,
  STAGES,
  TOTAL_BOUND_MS,
  CAP_MS,
  JUDGE_CLIENT_MS,
  JUDGE_BACKEND_MS,
  JUDGE_MS_FLAG,
  JUDGE_MS_CEILING,
  judgeTimes,
  ADMISSION_CLIENT_MS,
  MAX_STORES,
  STOPPED_MS,
};
