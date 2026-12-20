'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const script = require.resolve('../scripts/compare-discovery-candidates.cjs');
const { compare } = require(script);

const card = { merchant_domain: 'shop.example', product_url: 'https://shop.example/p/Blue', variant_id: '003' };
const target = { id: 'control', query: 'blue pen', platform: 'Example', market: 'US', currency: 'USD', ...card };
const negative = {
  ...target, id: 'denied', query: 'red pen', excluded: true,
  merchant_domain: 'blocked.example', product_url: 'https://blocked.example/p/Red',
};
const other = { ...card, product_url: 'https://shop.example/p/blue' };
function obs(t = target, results = [card], elapsed_ms = 40) {
  return {
    id: t.id, query: t.query, market: t.market, checked_utc: '2026-10-17T08:10:00Z', elapsed_ms, search: { results },
  };
}
function score(o) { return compare([target], [obs()], [o]).candidate; }

test('keeps positions including duplicates, variant evidence must match the listing', () => {
  const wrong = { ...card, variant_id: '3' };
  const o = obs(target, [other, other, {}, wrong, {}, card]);
  const result = score(o);
  assert.equal(result.listing_at_5, 1);
  assert.equal(result.variant_at_5, 0);
  assert.equal(result.wrong_variant, 1);
  assert.equal(result.duplicate_positions_at_5, 1);
  o.search.results.unshift({});
  o.search.results.unshift({});
  assert.equal(score(o).listing_at_5, 0);
  assert.equal(score(o).other_listing, 1);
  assert.equal(score(obs(target, [{ ...card, variant_id: null }])).unproven_variant, 1);
  assert.equal(score(obs(target, [wrong, card])).variant_at_5, 1);
  assert.equal(score(obs(target, [wrong, card])).variant_at_1, 0);
});

test('does not normalize a tracking link into evidence or substitute the wrong market, currency or seller', () => {
  for (const patch of [
    { product_url: card.product_url + '?tracking=yes' }, { product_url: card.product_url + '/' },
    { merchant_domain: 'different.example' }, { currency: 'JPY' }, { market: 'CA' },
    { canonical_url: other.product_url }, { merchant_domain: undefined },
  ]) {
    assert.equal(score(obs(target, [{ ...card, ...patch }])).listing_at_5, 0);
  }
  const lookup = { ...card, canonical_url: card.product_url, product_url: undefined };
  assert.equal(score(obs(target, [lookup])).variant_at_5, 1);
  assert.equal(score(obs(target, [lookup, card])).duplicate_positions_at_5, 1);
});

test('even populated HTTP 200 pages lose credit on partial, timeout or masked upstream failures', () => {
  for (const [patch, reason] of [
    [{ metadata: { route_health: { external_seed_cache_status: 'query_timeout', external_seed_query_timeout: false } } }, 'timeout'],
    [{ metadata: { external_seed_query_timeout: true } }, 'timeout'],
    [{ error: { code: 'CATALOG_SEARCH_TIMEOUT' } }, 'timeout'],
    [{ http_status: 206 }, 'partial'],
    [{ metadata: { incomplete: true } }, 'partial'],
    [{ partial: true }, 'partial'],
    [{ _shards: { failed: 1 } }, 'partial'],
    [{ _shards: { total: 4, successful: 3, failed: 0 } }, 'partial'],
    [{ metadata: { pool_exhausted: true } }, 'partial'],
    [{ metadata: { query_timeout: true } }, 'timeout'],
    [{ ok: true, data: { metadata: { proxy_search_fallback: { upstream_status: 401 } } } }, 'access_error'],
    [{ detail: { code: 'CATALOG_BUSY' } }, 'access_error'],
    [{ code: 'UPSTREAM_UNAVAILABLE' }, 'error'],
    [{ toolError: { error: { code: 'CATALOG_ACCESS_DENIED' } } }, 'access_error'],
    [{ error: 'tool_unavailable' }, 'error'],
    [{ isError: true }, 'error'],
  ]) {
    const o = obs();
    Object.assign(o.search, { success: true, http_status: 200 }, patch);
    const summary = score(o);
    assert.equal(summary[reason], 1);
    assert.equal(summary.listing_at_5, 0);
    assert.equal(summary.variant_at_5, 0);
    assert.equal(summary.empty, 0);
    assert.equal(summary.all_attempts_ms.samples, 1);
  }
  assert.equal(score(obs(target, [])).empty, 1);
  assert.equal(score({ ...obs(), search: { error: 'tool_unavailable' } }).error, 1);
});

test('excluded sellers are checked even below fifth position and on error pages', () => {
  const targets = [target, negative];
  const restricted = obs(negative, []);
  const baseline = [obs(), restricted];
  const clean = compare(targets, baseline, [restricted, obs()]);
  assert.equal(clean.candidate.excluded_controls, 1);
  assert.equal(clean.candidate.withheld, 1);
  assert.equal(clean.candidate.positive_targets, 1);
  assert.equal(clean.candidate.empty, 0);
  assert.equal(clean.candidate.variant_at_5, 1);
  for (const item of [
    { merchant_domain: 'WWW.BLOCKED.EXAMPLE.' },
    { merchant_domain: 'other.example', product_url: 'https://shop.blocked.example/p/Blue' },
    { canonical_url: 'http://blocked.example/p/Red?click=ignored' },
  ]) {
    const o = obs(target, [card, {}, {}, {}, {}, item]);
    o.search.partial = true;
    const report = compare(targets, baseline, [restricted, o]);
    assert.equal(report.candidate.exclusion_exposures, 1);
    assert.ok(report.review_flags.includes('excluded_seller_exposed'));
  }
  const failed = obs(negative, []);
  failed.search.metadata = { upstream_status: 403 };
  const blocked = compare(targets, baseline, [obs(), failed]);
  assert.equal(blocked.candidate.withheld, 0);
  assert.ok(blocked.review_flags.includes('unverified_exclusion'));
  assert.equal(compare(targets, baseline, [obs(), obs(negative, [{}])]).candidate.withheld, 0);
  assert.equal(compare(targets, baseline, [obs(), obs(negative, [negative])]).candidate.withheld, 0);
});

test('gains never disguise losses and order is aligned by ID', () => {
  const second = { ...target, query: 'other query', id: 'two' };
  const r = compare([target, second], [obs(), obs(second, [])], [obs(second), obs(target, [])]);
  assert.deepEqual(r.paired.variant_at_5, { gains: 1, losses: 1 });
  assert.deepEqual(r.paired.listing_at_1, { gains: 1, losses: 1 });
  assert.ok(r.review_flags.includes('lost_matches'));
  assert.ok(r.review_flags.includes('no_exclusion_controls'));
});

test('flags a useless control run, explicit market conflicts and unanticipated refusals', () => {
  const miss = obs(target, []);
  const empty = compare([target], [miss], [miss]);
  assert.ok(empty.review_flags.includes('no_listing_hits'));
  assert.ok(empty.review_flags.includes('no_variant_hits'));
  const wrong = obs(target, [card, { ...other, market: 'CA' }]);
  assert.ok(compare([target], [obs()], [wrong]).review_flags.includes('market_or_currency_mismatch'));
  const refused = obs(target, []);
  refused.search.reason = 'seller_excluded';
  assert.ok(compare([target], [obs()], [refused]).review_flags.includes('unexpected_exclusion'));
  const error = { ...refused, search: { ...refused.search, http_status: 500 } };
  assert.equal(score(error).error, 1);
});

test('all attempts enter nearest-rank latency including errors, and small tails stay null', () => {
  function sample(n) {
    const targets = Array.from({ length: n }, (_, i) => ({ ...target, id: 't' + i, query: 'pen ' + i }));
    const baseline = targets.map(t => obs(t));
    const candidate = targets.map((t, i) => obs(t, [card], i + 1));
    candidate[n - 1].search = { error: 'timeout' };
    return compare(targets, baseline, candidate);
  }
  assert.deepEqual(sample(1).candidate.all_attempts_ms, { samples: 1, p50: null, p95: null, p99: null });
  assert.deepEqual(sample(19).candidate.all_attempts_ms, { samples: 19, p50: 10, p95: null, p99: null });
  assert.deepEqual(sample(20).candidate.all_attempts_ms, { samples: 20, p50: 10, p95: 19, p99: null });
  assert.deepEqual(sample(100).candidate.all_attempts_ms, { samples: 100, p50: 50, p95: 95, p99: 99 });
  assert.ok(sample(100).review_flags.includes('slower_p95'));
});

test('requires the same unique IDs, query, market, timestamps and measured duration on both sides', () => {
  for (const patch of [
    { id: 'unknown' }, { query: 'answer' }, { market: 'CA' }, { checked_utc: '2026-02-30T00:00:00Z' },
    { elapsed_ms: undefined }, { elapsed_ms: -1 }, { elapsed_ms: '2' }, { elapsed_ms: Infinity },
    { search: {} }, { search: { results: [null] } },
  ]) {
    assert.throws(() => compare([target], [obs()], [{ ...obs(), ...patch }]));
    assert.throws(() => compare([target], [{ ...obs(), ...patch }], [obs()]));
  }
  assert.throws(() => compare([], [], []));
  assert.throws(() => compare([target, target], [obs(), obs()], [obs(), obs()]));
  assert.throws(() => compare([target, negative], [obs(), obs()], [obs(), obs(negative)]));
  assert.throws(() => compare([target], [], [obs()]));
  assert.throws(() => compare([target], [obs()], []));
  assert.throws(() => compare([target, { ...target, id: 'bad', excluded: true }], [], []), /Conflicting/);
});

test('CLI emits aggregates only, including malformed-file and missing-file diagnostics', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-discovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ['secret-roster', 'secret-first', 'secret-second'].map(f => path.join(dir, f));
  const observed = obs();
  observed.search.metadata = { detail: 'secret-note' };
  [target, obs(), observed].forEach((row, i) => fs.writeFileSync(files[i], JSON.stringify(row) + '\n'));
  function run(args, status) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(result.status, status);
    assert.doesNotMatch(result.stdout + result.stderr, /secret|\.example|blue pen|"control"|003/);
    return result.stdout;
  }
  assert.equal(JSON.parse(run(files, 0)).candidate.listing_at_5, 1);
  fs.writeFileSync(files[2], '{secret-invalid');
  run(files, 1);
  run([...files.slice(0, 2), path.join(dir, 'secret-missing')], 1);
});
