'use strict';

// What the search policy hands to the comparison, and that handing it over
// does not depend on, or change, what the policy does with the page.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFindProductsMultiContext, applyFindProductsMultiPolicy } = require('../src/findProductsMulti/policy');
const { catalogDecision } = require('../src/services/catalogDiscovery');

const ROUTING = 'MCP_GENERAL_CATALOG_SEARCH_ENABLED';
// Outside the general catalog hop the policy reads "#02" as a price limit of 2, so
// every row here costs less.
const query = 'Unseen Garment #02 Large';
const row = (id, title, label, extra = {}) => ({ product_id: id, title, brand: 'Harbor', source: 'external_seed', price: 1.5, currency: 'USD',
  in_stock: true, snapshot_id: 'r', variant_count: 1, variants: [{ variant_id: id + 'v', title: label, snapshot_id: 'r' }], ...extra });
const wrong = row('wrong', query, 'Black / Petite L'), right = row('right', query, 'Large');
const ids = rows => rows.map(p => p.product_id);

async function policy(t, { general = true, hop = true, products = [wrong, right], queryClass, compare = true } = {}) {
  const before = process.env[ROUTING];
  t.after(() => { if (before == null) delete process.env[ROUTING]; else process.env[ROUTING] = before; });
  // One prepared request, so that only the policy's own rule differs.
  process.env[ROUTING] = '1';
  const { intent, adjustedPayload } = await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true, kernelCatalogHop: true });
  if (!general) delete process.env[ROUTING];
  const seen = [];
  const out = applyFindProductsMultiPolicy({ intent, rawUserQuery: query, requestPayload: adjustedPayload, generalCatalogHop: hop,
    metadata: queryClass ? { query_class: queryClass } : {}, response: { status: 'success', success: true, products, total: products.length, has_more: false },
    ...(compare ? { compareMatches: read => seen.push(read()) } : {}) });
  assert.equal(seen.length, compare ? 1 : 0);
  return { out, given: seen[0] };
}

test('only the general catalog hop narrows a page, and the comparison says so', async t => {
  const on = await policy(t);
  assert.deepEqual(ids(on.out.products), ['right']);
  assert.equal(on.given.action, 'named_only');
  // The setting is on, but this search came another way. Its page is not ours to narrow.
  for (const other of [{ hop: false }, { general: false }]) {
    const { out, given } = await policy(t, other);
    assert.equal(given.action, 'not_applied', JSON.stringify(other));
    assert.deepEqual(ids(given.rows), ['wrong', 'right']);
    assert.equal(given.decisions.size, 0);
    assert.notEqual(out.metadata.search_decision.catalog_match, 'named');
    assert.notDeepEqual(ids(out.products), ['right']);
  }
  assert.equal((await policy(t, { products: [wrong] })).given.action, 'miss');
});

test('the policy hands over its own decision for every row it judged', async t => {
  const { given } = await policy(t);
  assert.deepEqual(given.rows.map(p => given.decisions.get(p)), ['other', 'named']);
  assert.deepEqual(given.rows.map(p => given.decisions.get(p)), given.rows.map(p => catalogDecision(query, p)));
});

test('only rows the policy could have judged are handed over', async t => {
  const foreign = { ...right, product_id: 'cad', currency: 'CAD' }, gone = { ...right, product_id: 'gone', in_stock: false };
  const products = [wrong, foreign, gone, right];
  assert.deepEqual(ids((await policy(t, { products })).given.rows), ['wrong', 'right']);
  // Without a decision there is no serving currency to judge by yet.
  assert.deepEqual(ids((await policy(t, { products, general: false })).given.rows), ['wrong', 'cad', 'right']);
});

test('a gift, mission or scenario search is not compared, as the policy does not judge it row by row', async t => {
  for (const queryClass of ['gift', 'mission', 'scenario']) for (const general of [true, false]) {
    assert.equal((await policy(t, { queryClass, general })).given, null, queryClass + ' ' + general);
  }
  assert.ok((await policy(t, { queryClass: 'lookup' })).given);
});

test('asking for a comparison leaves the answer alone', async t => {
  for (const options of [{}, { products: [wrong] }, { general: false }]) {
    const stable = ({ out }) => JSON.parse(JSON.stringify(out, (k, v) => /(?:_ms|_at|timestamp|latency)$/.test(k) ? undefined : v));
    assert.deepEqual(stable(await policy(t, options)), stable(await policy(t, { ...options, compare: false })));
  }
});
