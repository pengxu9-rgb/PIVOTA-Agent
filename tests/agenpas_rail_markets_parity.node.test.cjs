'use strict';

// PARITY: the gateway's copies of the A2A rail's market table equal the backend's, `MARKETS` in
// services/payment_orchestration/a2a_markets.py, read into tests/fixtures/agenpas_backend_final_codes.backend.json
// (`a2a_markets`) by scripts/agenpas/extract_backend_final_codes.py at the pinned commit. A market the backend adds
// fails here once the fixture is regenerated: until a copy knows it, the start_purchase country refusal names no
// country (a list with an unknown code is dropped whole) and the address form cannot offer it. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { RAIL_MARKETS } = require('../src/services/agentPurchaseCreateClient');
const { COUNTRIES } = require('../src/agenpas/shippingAddress');

const MIRROR = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'agenpas_backend_final_codes.backend.json'), 'utf8'));

// The page's own table (a browser script, not a module): the keys of `var MARKETS = { ... };`.
function pageMarkets() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agenpas', 'assets', 'app.js'), 'utf8');
  const blocks = src.match(/var MARKETS = \{([\s\S]*?)\n\s*\};/g) || [];
  assert.equal(blocks.length, 1, 'exactly one `var MARKETS = {...};` in app.js');
  return [...blocks[0].matchAll(/^\s*([A-Z]{2}): \{/gm)].map((m) => m[1]);
}

test('the fixture carries the backend market table, two-letter codes, no repeats', () => {
  const markets = MIRROR.a2a_markets;
  assert.ok(Array.isArray(markets) && markets.length > 0);
  assert.ok(markets.every((code) => /^[A-Z]{2}$/.test(code)));
  assert.equal(new Set(markets).size, markets.length);
});

// The Visa review page's table (a browser script): the pairs of `const marketOf = new Map([ ... ]);`.
function reviewPairs() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agenpas', 'assets', 'visa-review.js'), 'utf8');
  const blocks = src.match(/const marketOf = new Map\(\[([\s\S]*?)\]\);/g) || [];
  assert.equal(blocks.length, 1, 'exactly one `const marketOf = new Map([...]);` in visa-review.js');
  const body = blocks[0].replace(/^const marketOf = new Map\(\[/, '').replace(/\]\);$/, '');
  const pairs = [...body.matchAll(/\['([A-Z]{3})', '([A-Z]{2})'\]/g)].map((m) => [m[1], m[2]]);
  // Nothing in the table but those pairs: an entry written another way is not silently skipped.
  assert.equal(body.replace(/\['[A-Z]{3}', '[A-Z]{2}'\]/g, '').replace(/[\s,]/g, ''), '');
  return pairs;
}

test("visa-review.js marketOf names each market's own currency, exactly", () => {
  // Each market's currency (pivota-backend services.market_registry.currency_for); one currency per market, no FX.
  assert.deepEqual(reviewPairs(), [
    ['USD', 'US'], ['CAD', 'CA'], ['AUD', 'AU'], ['NZD', 'NZ'], ['SGD', 'SG'], ['JPY', 'JP'], ['KRW', 'KR'],
    ['TWD', 'TW'], ['HKD', 'HK'],
  ]);
});

for (const [name, copy] of [
  ['agentPurchaseCreateClient.RAIL_MARKETS', () => [...RAIL_MARKETS]],
  ['shippingAddress.COUNTRIES', () => [...COUNTRIES]],
  ['app.js MARKETS', pageMarkets],
  ['visa-review.js marketOf', () => reviewPairs().map(([, market]) => market)],
]) {
  test(`${name} is the backend's market table, in its order`, () => {
    assert.deepEqual(copy(), MIRROR.a2a_markets);
  });
}
