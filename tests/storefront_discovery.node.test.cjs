'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { score } = require('../scripts/score-storefront-discovery.cjs');

const identity = {
  merchant_domain: 'shop.example', product_url: 'https://shop.example/p/Blue',
  variant_id: '0003', market: 'US', currency: 'USD',
};
const target = {
  id: 't1', query: 'Blue notebook', platform: 'Example A', ...identity,
  reference_minor: 725, reference_available: true,
};
const time = '2026-12-20T00:00:00Z';
function example() {
  return {
    id: 't1', query: target.query, market: 'US', checked_utc: time,
    search: { http_status: 200, success: true, results: [{ ...identity }] },
    selected_rank: 1, requested_variant_id: '0003',
    read: {
      readable: true, can_start_purchase: false, checkout_readiness: 'not_checked', payment_readiness: 'not_checked',
      product: { ...identity, source: 'structured_page', observed_price_minor: 725, available: true },
    },
  };
}
function run(o) { return score([target], [o]).overall; }

test('five ranked positions include unbound rows and exact listing is distinct from a chosen item', () => {
  const o = example();
  o.search.results.unshift({}, {}, {}, {});
  assert.equal(run(o).recall_at_5, 1);
  assert.equal(run(o).reasons.wrong_selection, 1);
  o.selected_rank = 5;
  assert.equal(run(o).fresh_rate, 1);
  o.search.results.unshift({});
  o.selected_rank = 6;
  assert.equal(run(o).hit_at_5, 0);
  assert.equal(run(o).fresh_rate, 0);
});

test('canonical path case, seller and market must match without guessed aliases', () => {
  for (const change of [
    { merchant_domain: 'other.example' }, { product_url: 'https://shop.example/p/blue' },
    { product_url: identity.product_url + '?variant=0003' }, { product_url: 'https://other.example/p/Blue' },
    { product_url: 'http://shop.example/p/Blue' }, { product_url: undefined },
  ]) {
    const o = example();
    Object.assign(o.search.results[0], change);
    assert.equal(run(o).hit_at_5, 0);
    assert.equal(run(o).fresh_rate, 0);
    const p = example();
    Object.assign(p.read.product, change);
    assert.equal(run(p).reasons.read_binding_mismatch, 1);
  }
  const o = example();
  o.read.product.market = 'CA';
  assert.equal(run(o).reasons.read_binding_mismatch, 1);
});

test('an explicitly conflicting query, date or market receives no credit', () => {
  for (const change of [{ query: identity.product_url }, { market: 'CA' }, { checked_utc: '2026-02-30T00:00:00Z' }]) {
    assert.equal(run({ ...example(), ...change }).hit_at_5, 0);
  }
});

test('an unrequested variant may be resolved by the store, never supplied from the hidden target', () => {
  const o = example();
  delete o.search.results[0].variant_id;
  assert.equal(run(o).reasons.unproven_variant_request, 1);
  delete o.requested_variant_id;
  assert.equal(run(o).reasons.unproven_variant_request, 1);
  o.requested_variant_id = null;
  assert.equal(run(o).fresh_rate, 1);
  o.read.product.variant_id = '3';
  assert.equal(run(o).reasons.variant_mismatch, 1);
  o.read.product.variant_id = '0003';
  o.search.results[0].variant_id = '0004';
  assert.equal(run(o).reasons.variant_mismatch, 1);
});

test('a clarification after an ambiguous selection earns no price, stock or checkout credit', () => {
  const o = example();
  o.read = { readable: false, reason: 'product_ambiguous' };
  assert.equal(run(o).clarified, 0);
  o.clarification = 'variant_required';
  assert.equal(run(o).exact_or_clarified, 1);
  assert.equal(run(o).exact_variant, 0);
  assert.equal(run(o).readable, 0);
  o.read = { readable: false, reason: 'seller_identity_unverified' };
  assert.equal(run(o).clarified, 0);
  delete o.read;
  assert.equal(run(o).clarified, 1);
  o.selected_rank = 0;
  assert.equal(run(o).clarified, 0);
});

test('explicit money, stock and storefront source are independent requirements', () => {
  for (const change of [
    { observed_price_minor: 0 }, { observed_price_minor: 7.25 }, { observed_price_minor: '725' },
    { currency: undefined }, { currency: null }, { currency: 'CAD' },
    { available: undefined }, { available: 1 }, { available: 'false' }, { source: 'indexed_catalog' },
  ]) {
    const o = example();
    Object.assign(o.read.product, change);
    assert.equal(run(o).readable, 0);
  }
  const o = example();
  Object.assign(o.read.product, { available: false, observed_price_minor: 730 });
  assert.equal(run(o).fresh_sold_out, 1);
  assert.equal(run(o).fresh_in_stock, 0);
  assert.equal(run(o).price_changed, 1);
  assert.equal(run(o).stock_changed, 1);
});

test('age-marked or malformed cache evidence never contributes to fresh reads', () => {
  const o = example();
  o.read.cached_observation = true;
  for (const age of [null, 0, -1, 3601, '120', 0.25, undefined]) {
    o.read.product.observation_age_seconds = age;
    assert.equal(run(o).reasons.invalid_cache_evidence, 1);
  }
  o.read.product.observation_age_seconds = 120;
  assert.equal(run(o).fresh_unmarked, 0);
  assert.equal(run(o).cached, 1);
  assert.equal(run(o).readable, 1);
  delete o.read.cached_observation;
  assert.equal(run(o).fresh_unmarked, 0);
});

test('upstream auth and fallback failures override apparent success, including empty search results', () => {
  for (const metadata of [
    { upstream_status: 401 }, { upstream_error_code: 'MISSING_API_KEY' },
    { upstream_error_message: 'Authentication required' },
    { proxy_search_fallback: { upstream_status: '403' } },
    { proxy_search_fallback: { upstream_error_code: 'UPSTREAM_UNAUTHORIZED' } },
  ]) {
    for (const results of [[], [identity]]) {
      const o = example();
      o.search = { http_status: 200, status: 'success', success: true, results, metadata };
      const s = run(o);
      assert.equal(s.reasons.search_upstream_auth, 1);
      assert.equal(s.masked_search_denial, 1);
      assert.equal(s.search_ok, 0);
      assert.equal(s.hit_at_5, 0);
    }
  }
  const o = example();
  o.read.upstream_status = 403;
  assert.equal(run(o).reasons.read_upstream_auth, 1);
  assert.equal(run(o).hit_at_5, 1);
  assert.equal(run(o).fresh_unmarked, 0);
});

test('empty, disabled, access, throttling and transport errors remain distinct by platform', () => {
  const reasons = [
    [{ results: [] }, 'empty'], [{ error: 'tool_unavailable' }, 'search_tool_unavailable'],
    [{ error: { code: 'AUTH_REQUIRED' } }, 'search_auth'], [{ upstream_status: 429 }, 'search_rate_limited'],
    [{ upstream_status: 503 }, 'search_upstream_error'], [{ http_status: 504 }, 'search_error'],
  ];
  const targets = reasons.map((_, i) => ({ ...target, id: 't' + i, platform: 'Platform ' + i }));
  const report = score(targets, reasons.map(([search], i) => ({ ...example(), id: 't' + i, search })));
  for (const [i, [, reason]] of reasons.entries()) {
    assert.deepEqual(report.platforms['Platform ' + i].reasons, { [reason]: 1 });
  }
  assert.equal(report.overall.recall_at_5, 0);
});

test('a partial run leaves full-roster rates null and rejects cherry-picked duplicates', () => {
  const o = example();
  const report = score([target, { ...target, id: 't2' }], [o]);
  assert.equal(report.overall.recall_at_5, null);
  assert.equal(report.overall.recorded_recall_at_5, 1);
  assert.equal(report.overall.fresh_rate, null);
  assert.equal(report.overall.missing, 1);
  assert.equal(score([target], []).overall.recorded_recall_at_5, null);
  assert.throws(() => score([target], [o, o]), /duplicate/);
  assert.throws(() => score([target, target], []), /duplicate/);
  assert.throws(() => score([target], [{ ...o, id: 'unknown' }]), /Unknown/);
  for (const value of [null, 3]) assert.throws(() => score([{ ...target, variant_id: value }], []));
});

test('purchase readiness flags and preparation cannot establish provider authorization', () => {
  const o = example();
  o.read.can_start_purchase = true;
  o.read.payment_readiness = 'ready';
  assert.equal(run(o).preparation.not_recorded, 1);
  assert.equal(run(o).authorization.not_recorded, 1);
  o.preparation = { ...identity, amount_minor: 725, source: 'prepare_purchase', checked_utc: time, outcome: 'prepared' };
  assert.equal(run(o).preparation.prepared, 1);
  assert.equal(run(o).authorization.not_recorded, 1);
  o.authorization = { ...o.preparation, outcome: 'authorized' };
  assert.equal(run(o).authorization.invalid_evidence, 1);
  o.authorization.source = 'provider';
  assert.equal(run(o).authorization.authorized, 1);
  o.authorization.variant_id = 'other';
  assert.equal(run(o).authorization.invalid_evidence, 1);
  o.authorization.upstream_status = 401;
  assert.equal(run(o).authorization.upstream_auth, 1);
});

test('raw metadata, queries, URLs and error messages stay out of the output', () => {
  const o = example();
  o.search.error = 'private operator diagnostic';
  const report = JSON.stringify(score([target], [o]));
  assert.doesNotMatch(report, /private operator|shop\.example|Blue notebook/);
});

test('catalog policy denials are service failures distinct from buyer authentication', () => {
  const error = { code: 'CATALOG_ACCESS_DENIED', retriable: false };
  for (const search of [
    { http_status: 401, error: error.code }, { http_status: 403, error },
    { http_status: 200, toolError: error }, { isError: true, toolError: { error } },
  ]) {
    const s = run({ ...example(), search });
    assert.deepEqual(s.reasons, { search_catalog_access_denied: 1 });
    assert.equal(s.masked_search_denial, 0);
    assert.equal(s.hit_at_5, 0);
  }
  const search = { ok: true, data: { metadata: { proxy_search_fallback: { upstream_status: 401 } } }, results: [] };
  const s = run({ ...example(), search });
  assert.deepEqual(s.reasons, { search_upstream_auth: 1 });
  assert.equal(s.masked_search_denial, 1);
});

test('non-retriable catalog lookup outages are separate from denied credentials', () => {
  const error = { code: 'CATALOG_AUTH_UNAVAILABLE', retriable: false };
  for (const search of [
    { http_status: 503, detail: error }, { http_status: 200, toolError: error },
    { http_status: 200, error: error.code }, { success: true, metadata: { upstream_error_code: error.code } },
  ]) {
    const s = run({ ...example(), search });
    assert.deepEqual(s.reasons, { search_catalog_auth_unavailable: 1 });
    assert.equal(s.hit_at_5, 0);
  }
});

test('a timeout or busy lookup is never counted as a verified empty search', () => {
  for (const search of [
    { error: { code: 'CATALOG_SEARCH_TIMEOUT' } },
    { success: true, results: [], metadata: { external_seed_skip_reason: 'query_timeout', external_seed_query_timeout: false } },
    { ok: true, data: { metadata: { route_health: { external_seed_query_timeout: true } } } },
  ]) assert.deepEqual(run({ ...example(), search }).reasons, { search_catalog_timeout: 1 });
  assert.deepEqual(run({ ...example(), search: { error: 'CATALOG_BUSY' } }).reasons, { search_catalog_busy: 1 });
});
