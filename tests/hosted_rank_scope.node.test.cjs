'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scopeFor } = require('./_support/hostedRankScope.cjs');

const start = 1900000000;
const end = start + 7 * 86400;
const grant = (from = start, to = end, tester = 'b'.repeat(64)) => JSON.stringify([[tester, from, to, true]]);
const pair = (search = grant()) => ({
  SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: '1',
  MCP_CATALOG_TESTERS_JSON: search,
  SHOPIFY_HOSTED_TRIAL_SCOPE_JSON: scopeFor(search),
});

test('only the separately approved singleton, exact time window and request may use ranking', async () => {
  const { beginHostedRank } = await import('../mcp-server/src/hostedRankScope.js');
  let now = start * 1000 - 1;
  let env = pair();
  const begin = () => beginHostedRank(() => env, () => now);
  assert.equal(begin(), null);
  now++;
  const current = begin();
  assert.equal(current(), true);
  now += 2000;
  for (const fresh of [grant(start + 1), grant(start, end - 1), grant(start, end, 'c'.repeat(64))]) {
    env = { ...pair(), MCP_CATALOG_TESTERS_JSON: fresh };
    assert.equal(begin(), null);
    assert.equal(current(), false);
    env = pair(fresh);
    assert.equal(begin()(), true);
    assert.equal(current(), false);
  }
  env = pair();
  now = end * 1000 - 1;
  assert.equal(current(), true);
  now++;
  assert.equal(current(), false);
  assert.equal(begin(), null);
  env = pair(grant(start, end + 1));
  assert.equal(begin(), null);
});

test('malformed or copied approval data never authorizes ranking', async () => {
  const { beginHostedRank } = await import('../mcp-server/src/hostedRankScope.js');
  const begin = env => beginHostedRank(() => env, () => start * 1000);
  const original = pair();
  for (const key of ['SHOPIFY_HOSTED_TRIAL_SCOPE_JSON', 'MCP_CATALOG_TESTERS_JSON']) {
    const raw = original[key];
    const [row] = JSON.parse(raw);
    const [digest] = row;
    const valid = JSON.stringify([row], null, 2);
    assert.equal(begin({ ...original, [key]: valid })(), true);
    for (const bad of [
      undefined, '', '{', '[]', 'null', '{}', ' '.repeat(513) + raw, grant(start, end, 'invalid'),
      raw.replace('1900000000', '1.9e9'), raw.replace('1900000000', '1900000000.0'),
      raw.replace('1900000000', '1900000000.00000001'), raw.replace(String(end), String(end) + '.0'),
      JSON.stringify(row), JSON.stringify([row, row]), JSON.stringify([[...row, true]]),
      JSON.stringify([[digest, start, end, 1]]), JSON.stringify([[digest, start, end, false]]),
      JSON.stringify([[digest, String(start), end, true]]), JSON.stringify([[digest, start, start, true]]),
    ]) assert.equal(begin({ ...original, [key]: bad }), null);
  }
  assert.equal(begin({ ...original, SHOPIFY_HOSTED_TRIAL_SCOPE_JSON: grant() }), null);
  assert.equal(begin({ ...original, SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: 'true' }), null);
});
