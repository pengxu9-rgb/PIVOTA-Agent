#!/usr/bin/env node
'use strict';

// Offline only. Score one connector run against a fixed, private target set.
// Never echo search text, merchant URLs, raw error messages or purchase data.
const fs = require('node:fs');
const { seedTimedOut } = require('../src/services/catalogDiscovery');

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.trim() !== '';
const minor = x => Number.isSafeInteger(x) && x > 0 && x <= 9999999999;
const utc = x => text(x) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(x)
  && Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0, 19) === x.slice(0, 19);
const sources = new Set(['structured_page', 'rendered_page', 'ucp', 'woocommerce', 'shopify']);
const stageNames = ['preparation', 'authorization'];

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function domainOf(url) {
  if (!text(url) || /[?#]/.test(url)) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.href === url && !u.username && !u.password && !u.port
      ? u.hostname : null;
  } catch {
    return null;
  }
}

function targetsById(rows) {
  const map = new Map();
  check(rows.length, 'No targets');
  for (const t of rows) {
    check(object(t) && typeof t.id === 'string' && /^[a-z0-9_-]{1,48}$/i.test(t.id)
      && !map.has(t.id) && text(t.platform) && /^[a-z0-9 ._-]{1,64}$/i.test(t.platform)
      && text(t.market) && /^[A-Z]{2}$/.test(t.market) && text(t.currency) && /^[A-Z]{3}$/.test(t.currency)
      && text(t.query) && t.query.length <= 200 && !/:\/\//.test(t.query)
      && text(t.merchant_domain) && domainOf(t.product_url) === t.merchant_domain
      && text(t.variant_id) && (t.reference_minor == null || minor(t.reference_minor))
      && (t.reference_available == null || typeof t.reference_available === 'boolean'),
    'Invalid or duplicate target');
    map.set(t.id, t);
  }
  return map;
}

// Agent search can return success:true and an empty list after an upstream error.
// Inspect both fallback envelopes before considering any rows, even with HTTP 200.
function failure(stage) {
  if (!object(stage)) return 'invalid_response';
  const inner = stage.ok === true ? stage.data : null;
  const meta = [stage, stage.metadata, stage.meta, inner, inner?.metadata, inner?.meta].filter(object);
  const layers = [...meta, ...meta.map(m => m.proxy_search_fallback).filter(object)];
  const codes = layers.flatMap(m => [m.upstream_status, m.upstream_error_code, m.upstream_error_message]);
  const errors = [stage.error, stage.error?.code, stage.error?.status, stage.error_code, stage.code, stage.reason,
    stage.toolError, stage.toolError?.code, stage.toolError?.error?.code, inner?.error, inner?.error?.code,
    stage.detail?.code, inner?.detail?.code];
  // This is a server-side refusal, including when transported in a 2xx
  // tool response. Do not label it a buyer sign-in failure.
  if ([...errors, ...codes].includes('CATALOG_ACCESS_DENIED')) return 'catalog_access_denied';
  if ([...errors, ...codes].includes('CATALOG_AUTH_UNAVAILABLE')) return 'catalog_auth_unavailable';
  const auth = x => /(?:^|[^A-Z0-9])(?:401|403|UNAUTHORI[ZS]ED|UNAUTHENTICATED|FORBIDDEN|AUTH(?:ENTICATION)?[ _-](?:FAILED|INVALID|REQUIRED)|(?:INVALID|MISSING)[ _-]API[ _-]KEY|API[ _-]KEY[ _-]REQUIRED|CREDENTIALS[ _-]REJECTED)(?:$|[^A-Z0-9])/i.test(String(x));
  const invalid = x => x != null && !/^2\d\d$/.test(String(x));
  if (codes.some(auth)) return 'upstream_auth';
  if ([stage.http_status, stage.status, ...errors].some(auth)) return 'auth';
  if (codes.includes(429) || codes.includes('429') || stage.http_status === 429) return 'rate_limited';
  if ([...errors, ...codes].includes('CATALOG_BUSY')) return 'catalog_busy';
  if ([...errors, ...codes].includes('CATALOG_SEARCH_TIMEOUT') ||
      (!(stage.results?.length || stage.products?.length || inner?.products?.length) &&
       meta.some(m => seedTimedOut(m)))) return 'catalog_timeout';
  if (layers.some(m => invalid(m.upstream_status) || m.upstream_error_code || m.upstream_error_message)) return 'upstream_error';
  if (errors.includes('tool_unavailable')) return 'tool_unavailable';
  if (invalid(stage.http_status) || stage.toolError || inner?.error || stage.error || stage.error_code || stage.success === false || stage.isError ||
      stage.ok === false || (stage.status != null && !['ok', 'success'].includes(stage.status) && invalid(stage.status))) {
    return 'error';
  }
  return null;
}

function seller(t, p) {
  return object(p) && p.merchant_domain === t.merchant_domain && domainOf(p.product_url) === t.merchant_domain;
}

function listing(t, p) {
  return seller(t, p) && p.product_url === t.product_url && (p.market == null || p.market === t.market);
}

function evaluate(t, o) {
  const row = { id: t.id };
  const stop = reason => ({ ...row, reason });
  if (!o) return stop('missing');
  row.recorded = true;
  if (o.query !== t.query || o.market !== t.market) return stop('input_mismatch');
  if (!utc(o.checked_utc)) {
    return stop('missing_timestamp');
  }
  const searchError = failure(o.search);
  if (searchError) {
    if (['catalog_access_denied', 'catalog_auth_unavailable', 'upstream_auth'].includes(searchError) &&
        (o.search.success === true || o.search.status === 'success' || o.search.ok === true)) {
      row.masked_search_denial = true;
    }
    return stop('search_' + searchError);
  }
  if (!Array.isArray(o.search.results)) return stop('search_invalid_response');
  const top = o.search.results.slice(0, 5);
  row.search_ok = true;
  row.seller_at_5 = top.some(p => seller(t, p));
  const pos = top.findIndex(p => listing(t, p));
  if (pos === -1) return stop(!top.length ? 'empty' : row.seller_at_5 ? 'wrong_product' : 'seller_unbound');
  row.rank = pos + 1;
  row.hit_at_5 = true;
  if (!Number.isInteger(o.selected_rank) || o.selected_rank < 1 || o.selected_rank > top.length) {
    return stop('no_valid_selection');
  }
  const selected = top[o.selected_rank - 1];
  if (!listing(t, selected)) return stop('wrong_selection');
  row.selected_product = true;
  if (o.read === undefined && o.clarification === 'variant_required') {
    row.clarified = true;
    return stop('clarification');
  }
  if (o.read === undefined) return stop('read_missing');
  const readError = failure(o.read);
  if (readError) return stop('read_' + readError);
  // An ID can be omitted on a single-item read. Never use the answer key to
  // fill a missing ID or to substitute a different variant for a returned one.
  if (o.requested_variant_id !== null && (!text(o.requested_variant_id) ||
      o.requested_variant_id !== selected.variant_id)) return stop('unproven_variant_request');
  if (o.read.readable !== true) {
    if (o.read.readable === false && o.clarification === 'variant_required' &&
        ['product_ambiguous', 'variant_required'].includes(o.read.reason)) {
      row.clarified = true;
      return stop('clarification');
    }
    const reason = ['product_ambiguous', 'product_metadata_invalid', 'product_url_mismatch',
      'price_unverified', 'store_response_invalid', 'store_response_stale', 'store_response_too_large',
      'seller_identity_unverified', 'variant_required'].includes(o.read.reason) ? o.read.reason : 'refused';
    return stop('read_' + reason);
  }
  const p = o.read.product;
  if (!listing(t, p) || p.market !== t.market) return stop('read_binding_mismatch');
  if (p.variant_id !== t.variant_id || (selected.variant_id != null && selected.variant_id !== p.variant_id)
      || o.clarification != null) return stop('variant_mismatch');
  row.exact_variant = true;
  row.explicit_price = minor(p.observed_price_minor) && p.currency === t.currency;
  row.explicit_stock = typeof p.available === 'boolean';
  if (!row.explicit_price) return stop('price_or_currency_unverified');
  if (!row.explicit_stock) return stop('stock_unverified');
  if (!sources.has(p.source)) return stop('source_unverified');
  if (Object.hasOwn(p, 'observation_age_seconds') || Object.hasOwn(o.read, 'cached_observation')) {
    if (o.read.cached_observation !== true || !Number.isSafeInteger(p.observation_age_seconds) ||
        p.observation_age_seconds < 1 || p.observation_age_seconds > 3600 || p.source !== 'structured_page') {
      return stop('invalid_cache_evidence');
    }
    row.cached = true;
  }
  row.readable = true;
  if (t.reference_minor != null) row[t.reference_minor === p.observed_price_minor ? 'price_match' : 'price_changed'] = true;
  if (t.reference_available != null) row[t.reference_available === p.available ? 'stock_match' : 'stock_changed'] = true;
  if (row.cached) return stop('cached');
  // Same definition as the signed connector's read benchmark. The absence
  // of a cache marker cannot establish the origin server's data age.
  row.fresh_unmarked = true;
  row[p.available ? 'fresh_in_stock' : 'fresh_sold_out'] = true;
  return row;
}

// Score separately supplied, redacted, independently reviewed evidence only.
// A read, preparation, consent prompt or readiness flag never implies authorization.
function stageEvidence(t, e, stage) {
  if (e === undefined) return 'not_recorded';
  const error = failure(e);
  if (error) return error;
  const [source, positive, negative] = stage === 'preparation'
    ? ['prepare_purchase', 'prepared', 'refused'] : ['provider', 'authorized', 'declined'];
  if (e.source !== source || !utc(e.checked_utc) || !listing(t, e) || e.variant_id !== t.variant_id ||
      e.market !== t.market || e.currency !== t.currency || !minor(e.amount_minor) ||
      ![positive, negative].includes(e.outcome)) return 'invalid_evidence';
  return e.outcome;
}

const metrics = ['recorded', 'masked_search_denial', 'search_ok', 'seller_at_5', 'hit_at_5', 'selected_product',
  'exact_variant', 'clarified', 'explicit_price', 'explicit_stock', 'readable', 'cached',
  'fresh_unmarked', 'fresh_in_stock', 'fresh_sold_out', 'price_match', 'price_changed', 'stock_match', 'stock_changed'];

function counts(rows, key) {
  const out = {};
  for (const row of rows) if (row[key]) out[row[key]] = (out[row[key]] || 0) + 1;
  return out;
}

function summarize(rows) {
  const totals = { total: rows.length };
  for (const name of metrics) totals[name] = rows.filter(row => row[name]).length;
  // Do not turn a partial run into a full-roster estimate, or drop refusals
  // and tool errors from the attempted denominator.
  const complete = totals.recorded === totals.total;
  return {
    ...totals,
    missing: totals.total - totals.recorded,
    exact_or_clarified: totals.exact_variant + totals.clarified,
    recall_at_5: complete ? totals.hit_at_5 / totals.total : null,
    recorded_recall_at_5: totals.recorded ? totals.hit_at_5 / totals.recorded : null,
    fresh_rate: complete ? totals.fresh_unmarked / totals.total : null,
    recorded_fresh_rate: totals.recorded ? totals.fresh_unmarked / totals.recorded : null,
    reasons: counts(rows, 'reason'),
    preparation: counts(rows, 'preparation'),
    authorization: counts(rows, 'authorization'),
  };
}

function score(targets, observations) {
  const byId = targetsById(targets);
  const attempts = new Map();
  for (const o of observations) {
    check(object(o) && byId.has(o.id) && !attempts.has(o.id), 'Unknown or duplicate observation');
    attempts.set(o.id, o);
  }
  const byPlatform = new Map();
  const cases = targets.map(t => {
    const o = attempts.get(t.id);
    const row = evaluate(t, o);
    for (const stage of stageNames) row[stage] = stageEvidence(t, o?.[stage], stage);
    if (!byPlatform.has(t.platform)) byPlatform.set(t.platform, []);
    byPlatform.get(t.platform).push(row);
    return row;
  });
  return {
    overall: summarize(cases),
    platforms: Object.fromEntries(Array.from(byPlatform, ([k, rows]) => [k, summarize(rows)])),
    cases,
  };
}

function readLines(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  return lines.filter(line => line.trim()).map(line => {
    try { return JSON.parse(line); } catch { throw new Error('Invalid JSONL'); }
  });
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    check(args.length === 2, 'Usage: score-storefront-discovery.cjs TARGETS.jsonl [--queries | OBSERVATIONS.jsonl]');
    const targets = readLines(args[0]);
    if (args[1] === '--queries') {
      for (const { id, query, market } of targetsById(targets).values()) console.log(JSON.stringify({ id, query, market }));
    } else {
      console.log(JSON.stringify(score(targets, readLines(args[1])), null, 2));
    }
  } catch (error) {
    console.error(error.code ? 'Cannot read input file' : error.message);
    process.exitCode = 1;
  }
}

module.exports = { score };
