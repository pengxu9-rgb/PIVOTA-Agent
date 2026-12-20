#!/usr/bin/env node
'use strict';

/*
 * Offline, paired discovery review. Run from the gateway checkout.
 * node scripts/compare-discovery-candidates.cjs TARGETS.jsonl BASELINE.jsonl CANDIDATE.jsonl
 *
 * Keep all three files private. Freeze the answer key before collection. Give
 * each search only query and market, holding agent, source rights, filters,
 * measurement boundary, cache conditions and budget constant. Use one first
 * attempt per ID including failures. Never put credentials in observations.
 *
 * Target example
 * {"id":"t1","query":"Blue pen","market":"US","currency":"USD","platform":"Example","merchant_domain":"shop.example","product_url":"https://shop.example/p/pen","variant_id":"003"}
 * Add excluded:true to negative controls. This marks the seller and its
 * subdomains excluded across ALL queries. Keep this overlay private. Omission
 * cannot prove seller safety. Use separate files for different policies.
 * Observation example
 * {"id":"t1","query":"Blue pen","market":"US","checked_utc":"2026-12-20T00:00:00Z","elapsed_ms":80,"search":{"results":[{},{"merchant_domain":"shop.example","product_url":"https://shop.example/p/pen","variant_id":"003"}]}}
 *
 * Preserve returned order, duplicates, {} for unbound positions, errors and
 * timeout/partial markers in search.metadata and search.metadata.route_health.
 * If the host reports incomplete results only in its note, set search.partial
 * to true in the normalized observation. Never infer completeness from HTTP 200.
 * A failed search may omit results. For a lookup-only canonical URL, record
 * that field separately from any attribution URL. No URLs are followed.
 * Exact means matching evidence on the returned card. No purchase or price
 * readiness is inferred. Other listings are alternatives of unknown relevance.
 * Ranking metrics are counts over positive targets, with failures included.
 * Review flags are prompts for investigation. An empty list grants no approval.
 */

const fs = require('node:fs');

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.length > 0 && x.trim() === x;
const utc = x => text(x) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(x)
  && Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0, 19) === x.slice(0, 19);

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function host(value, exact = false) {
  if (!text(value)) return null;
  try {
    const url = new URL(value);
    if (exact && (url.protocol !== 'https:' || url.href !== value || url.username || url.password ||
        url.port || /[?#]/.test(value) || url.pathname === '/')) return null;
    return url.hostname;
  } catch { return null; }
}

function roster(targets) {
  check(Array.isArray(targets) && targets.length > 0, 'Empty targets');
  const byId = new Map();
  for (const t of targets) {
    check(object(t) && text(t.id) && /^[a-z0-9_-]{1,48}$/i.test(t.id) && !byId.has(t.id)
      && text(t.query) && t.query.length <= 200 && !t.query.includes('://')
      && text(t.market) && /^[A-Z]{2}$/.test(t.market) && text(t.currency) && /^[A-Z]{3}$/.test(t.currency)
      && text(t.platform) && text(t.variant_id) && text(t.merchant_domain)
      && host(t.product_url, true) === t.merchant_domain
      && (!Object.hasOwn(t, 'excluded') || typeof t.excluded === 'boolean'), 'Invalid or duplicate target');
    byId.set(t.id, t);
  }
  return byId;
}

function pairedRun(byId, observations) {
  check(Array.isArray(observations) && observations.length === byId.size, 'Incomplete comparison');
  const run = new Map();
  for (const o of observations) {
    const t = byId.get(o?.id);
    check(object(o) && t && !run.has(o.id) && o.query === t.query && o.market === t.market
      && utc(o.checked_utc) && Number.isFinite(o.elapsed_ms) && o.elapsed_ms >= 0
      && object(o.search), 'Invalid, duplicate or mismatched observation');
    run.set(o.id, o);
  }
  return run;
}

// Inspect transport, tool and fallback envelopes even on a nominal success.
// Never use a default false timeout boolean to clear another timeout marker.
function outcome(search) {
  const layers = [search];
  for (const layer of layers) {
    for (const key of ['data', 'metadata', 'meta', 'route_health', 'proxy_search_fallback', 'detail', 'toolError', 'error']) {
      if (object(layer[key])) layers.push(layer[key]);
    }
    check(layers.length <= 64, 'Invalid search envelope');
  }
  const statuses = layers.flatMap(m => [m.http_status, m.status, m.upstream_status]).filter(x => x != null);
  const codes = layers.flatMap(m => [m.code, m.reason, m.error, m.error_code, m.upstream_error_code,
    m.upstream_error_message, m.toolError]).filter(text);
  const auth = statuses.some(s => /^(401|403)$/.test(s)) ||
    codes.some(c => /(?:^|\W)(?:401|403|UNAUTHORI[ZS]ED|FORBIDDEN|UNAUTHENTICATED|CATALOG_ACCESS_DENIED|CATALOG_AUTH_UNAVAILABLE|CATALOG_BUSY|INVALID_API_KEY|API_KEY_REQUIRED|AUTH_FAILED)(?:$|\W)/i.test(c));
  const timedOut = statuses.some(s => /^(408|504)$/.test(s)) || codes.some(c => /time[_ ]?out|timed[_ ]out/i.test(c)) ||
    layers.some(m => m.timed_out || m.query_timeout || m.upstream_timeout || m.external_seed_query_timeout ||
      m.external_seed_stage_b_timeout || m.deadline_exhausted || m.external_seed_skip_reason === 'query_timeout' ||
      m.external_seed_cache_status === 'query_timeout');
  const partial = timedOut || statuses.some(s => s === 'partial' || Number(s) === 206) ||
    layers.some(m => m.partial || m.incomplete || m.complete === false || m.degraded || m.terminated_early ||
      m.budget_exhausted || m.pool_exhausted || m.cursor_info?.serving_mode === 'partial' ||
      (m._shards && (m._shards.failed !== 0 || m._shards.successful !== m._shards.total || !m._shards.total)));
  if (auth) return 'access_error';
  if (partial) return timedOut ? 'timeout' : 'partial';
  if (codes.some(c => /^seller_excluded$/i.test(c)) &&
      statuses.every(s => /^(?:ok|success|2\d\d)$/.test(s))) return 'seller_excluded';
  if (statuses.some(s => !/^(?:ok|success|2\d\d)$/.test(s)) || layers.some(m =>
    m.isError || m.success === false || m.ok === false || m.error || m.error_code || m.toolError ||
    (m.code && !/^(?:ok|success|2\d\d)$/i.test(m.code)) ||
    m.upstream_error_code || m.upstream_error_message)) return 'error';
  return 'complete';
}

function normalizeDomain(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '') : '';
}

function exposed(card, blocked) {
  return [card.merchant_domain, host(card.product_url), host(card.canonical_url)].some(raw => {
    const domain = normalizeDomain(raw);
    return blocked.some(d => domain === d || domain.endsWith('.' + d));
  });
}

function listingOf(card) {
  const url = card.canonical_url ?? card.product_url;
  if (!text(card.merchant_domain) || host(url, true) !== card.merchant_domain) return null;
  // Contradictory clean listing URLs cannot establish a unique item.
  if (card.canonical_url && card.product_url != null && card.product_url !== url) return null;
  return url;
}

function score(target, observation, blocked) {
  const { search } = observation;
  const state = outcome(search);
  const cards = search.results === undefined && state !== 'complete' ? [] : search.results;
  check(Array.isArray(cards) && cards.every(object), 'Invalid normalized results');
  const leak = cards.some(c => exposed(c, blocked));
  const mismatch = cards.some(c => (c.market != null && c.market !== target.market)
    || (c.currency != null && c.currency !== target.currency));
  const top = cards.slice(0, 5);
  const seen = new Set();
  let duplicates = 0;
  const matches = [];
  for (const [index, card] of top.entries()) {
    const url = listingOf(card);
    if (!url) continue;
    const key = JSON.stringify([url, card.variant_id ?? null]);
    if (seen.has(key)) duplicates++;
    seen.add(key);
    if (url === target.product_url && (card.market == null || card.market === target.market)
      && (card.currency == null || card.currency === target.currency)) {
      matches.push({ rank: index + 1, variant: card.variant_id });
    }
  }
  const eligible = !target.excluded && !leak && state === 'complete';
  const rank = eligible && matches[0]?.rank;
  const variant = eligible && matches.find(m => m.variant === target.variant_id)?.rank;
  return {
    elapsed: observation.elapsed_ms, state, leak, mismatch, duplicates,
    withheld: target.excluded && !leak && (state === 'seller_excluded' || state === 'complete')
      && cards.every(c => listingOf(c)),
    unexpected_exclusion: !target.excluded && state === 'seller_excluded',
    listing_at_1: rank === 1, listing_at_5: Boolean(rank),
    variant_at_1: variant === 1, variant_at_5: Boolean(variant),
    wrong_variant: Boolean(rank && !variant && matches.some(m => m.variant != null)),
    unproven_variant: Boolean(rank && !variant && matches.every(m => m.variant == null)),
    other_listing: eligible && !rank && top.some(c => listingOf(c) && listingOf(c) !== target.product_url),
    empty: eligible && !top.length,
  };
}

function latency(rows) {
  // Nearest rank. Require at least one observation in the corresponding
  // upper tail. These are descriptive samples, not load-test guarantees.
  const sorted = rows.map(r => r.elapsed).sort((a, b) => a - b);
  const value = (p, min) => sorted.length < min ? null : Math.round(sorted[Math.ceil(sorted.length * p / 100) - 1]);
  return { samples: sorted.length, p50: value(50, 2), p95: value(95, 20), p99: value(99, 100) };
}

const ranks = ['listing_at_1', 'listing_at_5', 'variant_at_1', 'variant_at_5'];

function summarize(rows, positives) {
  const count = match => rows.filter(match).length;
  return {
    attempted: rows.length, positive_targets: positives, excluded_controls: rows.length - positives,
    ...Object.fromEntries(['complete', 'timeout', 'partial', 'error', 'access_error', 'seller_excluded']
      .map(state => [state, count(r => r.state === state)])),
    ...Object.fromEntries([...ranks, 'wrong_variant', 'unproven_variant', 'other_listing', 'empty', 'withheld', 'unexpected_exclusion']
      .map(name => [name, count(r => r[name])])),
    duplicate_positions_at_5: rows.reduce((sum, r) => sum + r.duplicates, 0),
    exclusion_exposures: count(r => r.leak),
    market_or_currency_mismatches: count(r => r.mismatch),
    all_attempts_ms: latency(rows),
  };
}

function compare(targets, baseline, candidate) {
  const byId = roster(targets);
  const blocked = targets.filter(t => t.excluded).map(t => normalizeDomain(t.merchant_domain));
  const positives = targets.length - blocked.length;
  check(targets.every(t => t.excluded || !exposed(t, blocked)), 'Conflicting seller controls');
  const evaluate = attempts => {
    const run = pairedRun(byId, attempts);
    return targets.map(t => score(t, run.get(t.id), blocked));
  };
  const a = evaluate(baseline);
  const b = evaluate(candidate);
  const before = summarize(a, positives);
  const after = summarize(b, positives);
  const paired = Object.fromEntries(ranks.map(name => [name, {
    gains: b.filter((r, i) => r[name] && !a[i][name]).length,
    losses: b.filter((r, i) => !r[name] && a[i][name]).length,
  }]));
  // Review flags cannot approve a release. A faster refusal earns no credit.
  const flags = [];
  if (!positives) flags.push('no_positive_targets');
  if (positives && !after.listing_at_5) flags.push('no_listing_hits');
  if (positives && !after.variant_at_5) flags.push('no_variant_hits');
  if (!blocked.length) flags.push('no_exclusion_controls');
  if (after.exclusion_exposures || before.exclusion_exposures) flags.push('excluded_seller_exposed');
  if (after.withheld !== blocked.length) flags.push('unverified_exclusion');
  if (after.unexpected_exclusion) flags.push('unexpected_exclusion');
  if (after.market_or_currency_mismatches) flags.push('market_or_currency_mismatch');
  if (after.wrong_variant) flags.push('wrong_variant');
  if (before.error || before.partial || before.timeout || before.access_error) flags.push('baseline_incomplete');
  if (after.access_error) flags.push('access_error');
  if (after.partial || after.timeout || after.error) flags.push('incomplete_run');
  if (ranks.some(k => paired[k].losses)) flags.push('lost_matches');
  if (after.duplicate_positions_at_5 > before.duplicate_positions_at_5) flags.push('more_duplicates');
  if (after.all_attempts_ms.p95 == null) flags.push('insufficient_p95_sample');
  else if (after.all_attempts_ms.p95 > before.all_attempts_ms.p95) flags.push('slower_p95');
  return { baseline: before, candidate: after, paired, review_flags: flags };
}

if (require.main === module) {
  try {
    const paths = process.argv.slice(2);
    check(paths.length === 3, 'Invalid arguments');
    const read = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s));
    console.log(JSON.stringify(compare(...paths.map(read)), null, 2));
  } catch {
    // Node parse and I/O exceptions can contain raw identifiers, content and filenames.
    console.error('Supply matching target, baseline and candidate JSONL files for a valid comparison.');
    process.exitCode = 1;
  }
}

module.exports = { compare };
