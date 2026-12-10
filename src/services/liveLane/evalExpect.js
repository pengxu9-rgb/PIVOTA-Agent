'use strict';

/*
 * THE RECALL TEST'S EXPECTED SELLERS (Phase A, owner 2026-12-09: "Yes, two phases"). STAGING EVAL ONLY.
 *
 * WHAT IT ANSWERS. For a line whose correct sellers we already know (our own label checks), how far the furthest of
 * them got through the five-stage shadow: found by the catalog search, kept for the door, read at its door, accepted,
 * not blocked, judged. ONE code per run (`stage`) and four counts, on the shadow's one line as `eval`. No host, domain,
 * id, title or price is in it: the comparison is made here, in memory, and dropped with the run.
 *
 * WHERE THE SET COMES FROM. Only the eval scope (./evalExpectScope.js), which the /mcp door opens for an eval caller
 * behind its gate. This module never reads a request; it is handed the set, already canonical, or nothing.
 *
 * WHAT A SELLER IS HERE. A domain as the lane keys stores: sellerDomainKey of the store host and of the link host.
 * The job sends every domain a correct seller is known by (its brand domain and its myshopify host, say); a candidate
 * matches when any of its keys is in the set.
 *
 * THE CODES, by how far they are (a later code wins):
 *   search_miss                      the search answered and named no expected seller
 *   already_served                   an expected seller was found, but the answer already named it (dropped)
 *   cut_before_door                  found, not served, but not kept (store or candidate cap, unmapped)
 *   selected_not_read                kept for the door; the run ended before its store was looked at
 *   candidate_refused:<code>         its candidate was refused before the door (link, ids, duplicate)
 *   store_cap                        its store was past MAX_STORES
 *   door_not_visited:<code>          its store was not visited (budget, gate caps, stopped)
 *   door_unread:<code>               its store was visited and not read
 *   door_refused:<code>              read; every listing of it refused (stock, currency, price, brand, link ...)
 *   accepted_not_judged              accepted at the door; the run ended before a verdict (judge off, budget, failure)
 *   pointers_blocked                 accepted, then blocked by lane-pointers
 *   judge_missing                    sent to the judge; no verdict for it
 *   not_shown:<first reason>         judged not shown
 *   likely | confirmed               judged a match
 * With no set, or a run that ended before the search answered, `stage` is null and the line's own outcome says why.
 *
 * THE SHADE (owner 2026-12-10: the developer Playground's demo must resolve one lipstick to its EXACT shade). The job may
 * name, beside the sellers, the shade the line asks for (canonicalShade: at most 64 characters, letters, digits and
 * a few marks). Then, and only then, the line gains three fields, each a code or a count:
 *   shade                    for the expected sellers' door listings the door ACCEPTED (never another seller's, never a
 *                            refused one), the best of: exact (a part of the variant title, split at ` / `, `|`, `,` or
 *                            ` - `, IS the shade) | in_title (the shade's words stand in it) | other (a variant title,
 *                            without the shade) | variant_title_missing; null when none was accepted
 *   shade_read               the same over every expected-seller listing READ, refused ones too (why a line with no
 *                            accepted exact listing missed: the shade there but refused, or not there at all)
 *   accepted_sellers         stores, any seller, with a listing the door accepted
 *   accepted_sellers_shade   of those, the stores whose accepted listing is exact or in_title
 * The shade and the titles are compared here, in memory; neither is kept, logged or sent. Three counts make the line
 * "this lipstick, this shade, here": the expected store's accepted listing is `exact`, at two or more stores.
 */

const { catalogResultSnapshot } = require('./catalogResultMark');
const { parseLink, sellerDomainKey } = require('./liveListingRules');

const MAX_EXPECTED = 10;
const MAX_SHADE_LENGTH = 64;
// Letters and digits of any script, spaces and the marks shade names use (No. 5, Rose & Gold, 01-Cherry, Hot#2).
const SHADE_RE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} &'.#+/-]*$/u;
const SHADE_ORDER = Object.freeze(['variant_title_missing', 'other', 'in_title', 'exact']);
const MAX_DOMAIN_LENGTH = 253;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const RANK = Object.freeze({
  search_miss: 1,
  already_served: 2,
  cut_before_door: 3,
  selected_not_read: 4,
  candidate_refused: 5,
  store_cap: 5,
  door_not_visited: 6,
  door_unread: 6,
  door_refused: 7,
  accepted_not_judged: 8,
  pointers_blocked: 9,
  judge_missing: 10,
  not_shown: 10,
  likely: 11,
  confirmed: 12,
});
const MATCHED = Object.freeze(['likely', 'confirmed']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v == null ? '' : String(v).trim());
const code = (v) => (typeof v === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(v) ? v : 'other');

/** A host from a domain or a URL, lower case, or null. */
function hostOf(value) {
  const s = str(value).toLowerCase();
  if (!s) return null;
  if (s.includes('://')) {
    try { return new URL(s).hostname.replace(/\.+$/, '') || null; } catch { return null; }
  }
  return s.replace(/\.+$/, '');
}

/** The lane's store key for a host or URL, or null. */
const keyOf = (value) => {
  const host = hostOf(value);
  return host && host.length <= MAX_DOMAIN_LENGTH && DOMAIN_RE.test(host) ? sellerDomainKey(host) : null;
};

/**
 * The expected sellers as the lane keys them. `{ set, invalid }`: `set` is null when nothing usable was given (or more
 * than MAX_EXPECTED were: the whole list is refused, never cut); `invalid` counts the entries dropped.
 */
function canonicalExpect(list) {
  if (!Array.isArray(list) || list.length === 0) return { set: null, invalid: 0 };
  if (list.length > MAX_EXPECTED) return { set: null, invalid: list.length };
  const set = new Set();
  let invalid = 0;
  for (const raw of list) {
    const key = typeof raw === 'string' ? keyOf(raw) : null;
    if (key) set.add(key);
    else invalid += 1;
  }
  return { set: set.size ? set : null, invalid };
}

/** Every store key a catalog product's variant is named by (the hosts selectCandidates reads). */
function variantKeys(product, variant) {
  const seller = isObj(variant.seller) ? variant.seller : (isObj(product.seller) ? product.seller : null);
  return [seller && seller.domain, variant.url, variant.checkout_url, product.url].map(keyOf).filter(Boolean);
}

/** The store keys of one marked catalog result: its seller host and its link's host. */
function resultKeys(result) {
  const snap = catalogResultSnapshot(result);
  if (!snap) return [];
  const link = parseLink(snap.url);
  return [keyOf(snap.host), link && !link.problem ? keyOf(link.host) : null].filter(Boolean);
}

/** Text as a shade is compared: NFKC, lower case, marks off, every run of other characters one space. */
const shadeText = (v) => (typeof v === 'string'
  ? v.replace(/[®™]/gu, ' ').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  : '');

/** The shade a job named, as compared here, or null when it is missing or not that shape. */
function canonicalShade(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[®™]/gu, ' ').normalize('NFKC').trim();
  if (!s || s.length > MAX_SHADE_LENGTH || !SHADE_RE.test(s)) return null;
  return shadeText(s) || null;
}

/** What a door listing's variant title is to the shade: exact | in_title | other | variant_title_missing. */
function shadeRelation(variantTitle, shade) {
  const whole = shadeText(variantTitle);
  if (!whole) return 'variant_title_missing';
  const parts = String(variantTitle).split(/\s+\/\s+|\||,|\s+-\s+/u).map(shadeText);
  if (whole === shade || parts.includes(shade)) return 'exact';
  return ` ${whole} `.includes(` ${shade} `) ? 'in_title' : 'other';
}

/**
 * A tracker for one run, or null without a set. `shade`: canonicalShade's answer, or null. Every method is total: it
 * never throws into the run.
 */
function createEvalTracker(expect, { shade = null } = {}) {
  if (!(expect instanceof Set) || expect.size === 0) return null;
  const hits = (keys) => Array.isArray(keys) && keys.some((k) => expect.has(k));
  const state = { rank: 0, stage: null, inSearch: 0, matchedExpected: 0, matchedUnexpected: 0, linkHost: null,
    shade: null, shadeRead: null, accepted: new Set(), acceptedShade: new Set() };
  const storeKey = (domains) => (Array.isArray(domains) ? [...domains].map(String).sort().join(' ') : '');
  const note = (kind, sub) => {
    const rank = RANK[kind];
    if (!rank || rank < state.rank) return;
    if (rank === state.rank && state.stage !== null) return; // the first of equals stands
    state.rank = rank;
    state.stage = sub === undefined ? kind : `${kind}:${code(sub)}`;
  };
  const safe = (fn) => (...args) => { try { fn(...args); } catch { /* a tracker never reaches the run */ } };

  return {
    /** The search answered: `products` as the catalog gave them, the answer's served hosts, the kept results. */
    search: safe((products, servedHosts, results) => {
      const seen = new Set();
      for (const product of Array.isArray(products) ? products : []) {
        if (!isObj(product)) continue;
        for (const variant of (Array.isArray(product.variants) ? product.variants : []).filter(isObj)) {
          for (const k of variantKeys(product, variant)) if (expect.has(k)) seen.add(k);
        }
      }
      state.inSearch = seen.size;
      if (!seen.size) return note('search_miss');
      if ((Array.isArray(results) ? results : []).some((r) => hits(resultKeys(r)))) return note('selected_not_read');
      const served = [...(servedHosts instanceof Set ? servedHosts : [])].map(keyOf).some((k) => k && seen.has(k));
      return note(served ? 'already_served' : 'cut_before_door');
    }),
    candidateRefused: safe((result, reason) => { if (hits(resultKeys(result))) note('candidate_refused', reason); }),
    storeCapped: safe((result) => { if (hits(resultKeys(result))) note('store_cap'); }),
    /** A store's visit: 'ok', or why it was not visited (visited false) or not read (visited true). */
    store: safe((domains, outcome, visited) => {
      if (!hits(domains) || outcome === 'ok') return;
      note(visited ? 'door_unread' : 'door_not_visited', outcome);
    }),
    /**
     * One listing of a store: its refusal or null, for `link_host` which link and what host (linkHostDetail), and its
     * variant title (read for the shade only, when the job named one).
     */
    listing: safe((domains, refused, linkHost, variantTitle) => {
      const relation = typeof shade === 'string' ? shadeRelation(variantTitle, shade) : null;
      if (relation && !refused) {
        const key = storeKey(domains);
        state.accepted.add(key);
        if (relation === 'exact' || relation === 'in_title') state.acceptedShade.add(key);
      }
      if (!hits(domains)) return;
      // Only the expected sellers' listings set the shade fields; only an ACCEPTED one sets `shade`.
      const better = (current) => SHADE_ORDER.indexOf(relation) > SHADE_ORDER.indexOf(current);
      if (relation && better(state.shadeRead)) state.shadeRead = relation;
      if (relation && !refused && better(state.shade)) state.shade = relation;
      if (refused === 'link_host' && state.linkHost === null && linkHost) state.linkHost = code(linkHost);
      if (refused) note('door_refused', refused);
      else note('accepted_not_judged');
    }),
    blocked: safe((domains) => { if (hits(domains)) note('pointers_blocked'); }),
    /** The judge's answer: `sent` as [{ domains }], `verdicts` index -> { verdict, reasons }. */
    judged: safe((sent, verdicts) => {
      (Array.isArray(sent) ? sent : []).forEach((s, i) => {
        const expected = hits(s && s.domains);
        const v = verdicts instanceof Map ? verdicts.get(i) : null;
        const matched = Boolean(v && MATCHED.includes(v.verdict));
        if (matched) { if (expected) state.matchedExpected += 1; else state.matchedUnexpected += 1; }
        if (!expected) return;
        if (!v) note('judge_missing');
        else if (matched) note(v.verdict);
        else note('not_shown', Array.isArray(v.reasons) && typeof v.reasons[0] === 'string'
          ? v.reasons[0].split(':')[0] : 'none');
      });
    }),
    fields: () => ({
      expected: expect.size,
      expected_in_search: state.inSearch,
      stage: state.stage,
      matched_expected: state.matchedExpected,
      matched_unexpected: state.matchedUnexpected,
      // When the stage is door_refused:link_host: the first such detail of an expected seller's listing
      // (page_same_domain, checkout_myshopify, ...). Null on every other stage.
      link_host: state.stage === 'door_refused:link_host' ? state.linkHost : null,
      // Only when the job named a shade (see THE SHADE above): a line without one is as it was.
      ...(typeof shade === 'string' ? {
        shade: state.shade,
        shade_read: state.shadeRead,
        accepted_sellers: state.accepted.size,
        accepted_sellers_shade: state.acceptedShade.size,
      } : {}),
    }),
  };
}

module.exports = { canonicalExpect, canonicalShade, shadeRelation, createEvalTracker, MAX_EXPECTED, MAX_SHADE_LENGTH, RANK };
