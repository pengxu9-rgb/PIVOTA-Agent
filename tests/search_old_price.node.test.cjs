'use strict';

// The parts of SEARCH_OLD_PRICE_WITHHOLD (src/services/searchOldPrice.js) that the door test does not reach
// (tests/integration/search_old_price_door_postgres.node.test.cjs): the 7-day line, what is cleared from a row that carries more
// than a beauty search's own rows do, and the rows of the public discovery bridge. Every name is a placeholder.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
const { PRICE_READ_AT, oldPriceMode, priceStanding, withheldRow, withholdOldPrices } = require('../src/services/searchOldPrice');
const { resolveCanonicalSearchProductPrice } = require('../src/services/searchProductPrice');
const { CLOSEST_NAME } = require('../src/services/searchClosestName');
const { overdue } = require('./fixtures/search_live_lookup_rows.json');

const NOW = Date.parse('2027-01-20T12:00:00.000Z');
const DAY = 86400000;
const at = (ms) => new Date(ms).toISOString();
const dated = (read, more = {}) => ({ product_id: 'p', price: 20, currency: 'USD', price_source: 'catalog_offer', [PRICE_READ_AT]: read, ...more });

test('the switch: `shadow` and `on` only, and never in the partner sandbox', () => {
  const mode = (value, more = {}) => oldPriceMode({ ...(value === undefined ? {} : { SEARCH_OLD_PRICE_WITHHOLD: value }), ...more });
  assert.deepEqual([undefined, '', 'off', 'true', '1', 'all', 'yes'].map((value) => mode(value)), Array(7).fill('off'));
  assert.deepEqual([mode('on'), mode(' ON '), mode('shadow')], ['on', 'on', 'shadow']);
  assert.equal(mode('on', { PIVOTA_ENV: 'sandbox' }), 'off');
});

test('old after exactly 7 days; no date on record is undated; a date nobody asked for is unasked', () => {
  const standing = (row) => priceStanding(row, NOW);
  assert.equal(standing(dated(at(NOW - 7 * DAY))), 'fresh');
  assert.equal(standing(dated(at(NOW - 7 * DAY - 1))), 'old');
  assert.equal(standing(dated(null)), 'undated');
  assert.equal(standing(dated(at(NOW + DAY))), 'undated', 'a date ahead of the clock is no date');
  // The kept date decides, not another one on the row.
  assert.equal(standing(dated(null, { seed_data: { snapshot: { extracted_at: at(NOW - DAY) } }, price_as_of: at(NOW - DAY) })), 'undated');
  const { [PRICE_READ_AT]: _none, ...bare } = dated(null);
  assert.equal(standing(bare), 'unasked');
  assert.equal(standing({ ...bare, price_as_of: at(NOW - 8 * DAY) }), 'old');
  assert.equal(standing({ ...bare, seed_data: { snapshot: { extracted_at: at(NOW - DAY) } } }), 'fresh');
  // The store's own answer, whatever we had stored.
  for (const price_source of ['merchant_live', 'merchant_cache']) assert.equal(standing(dated(null, { price_source, price_as_of: at(NOW) })), 'answered');
  for (const price of [0, null, undefined, '']) assert.equal(standing(dated(null, { price })), 'unpriced');
});

test('a withheld row states no price and no stock anywhere, and keeps all the rest', () => {
  const money = { price: 20, price_amount: 20, currency: 'USD', compare_at_price: 30, availability: 'in_stock', in_stock: true, inventory_quantity: 5 };
  const row = {
    ...dated(null, money), title: 'Amber Serum', value: 20, quantity: 5, pricing: { current: { amount: 20, currency: 'USD' } },
    best_deal: { price: 18 }, commerce_facts_v1: { regional_price: { amount: 20 } }, agent_safe_commerce_facts: { price: { amount: 20 } },
    ingredient_intel: { niacinamide: { value: 4, min: 2, amount: '4%' } },
    market_availability: { available_markets: ['US'], availability_status: 'in_stock' },
    variants: [{ variant_id: 'v1', title: '30 ml', ...money }],
    offers: [{ offer_id: 'o1', variant_id: 'v1', merchant_id: 'm', freshness_ts: at(NOW), ...money }],
    seed_data: { ...money, brand: 'Quillora', snapshot: { ...money, amount: 20, variants: [{ variant_id: 'v1', ...money }], pdp_ingredients_raw: 'Water' } },
    external_seed: { ...money }, [CLOSEST_NAME]: { missed: 1 },
  };
  const before = JSON.stringify(row);
  const out = withheldRow(row);
  assert.equal(JSON.stringify(row), before, 'the row itself is not changed');
  assert.deepEqual(out, {
    product_id: 'p', title: 'Amber Serum', ingredient_intel: row.ingredient_intel, market_availability: { available_markets: ['US'] },
    variants: [{ variant_id: 'v1', title: '30 ml' }],
    offers: [{ offer_id: 'o1', variant_id: 'v1', merchant_id: 'm', price: null, availability: { in_stock: null, inventory_quantity: null }, freshness_ts: null }],
    seed_data: { brand: 'Quillora', snapshot: { variants: [{ variant_id: 'v1' }], pdp_ingredients_raw: 'Water' } },
    external_seed: {}, [CLOSEST_NAME]: { missed: 1 },
    commerce_verification: { required: true, status: 'live_quote_required', reasons: ['stale_snapshot'], price_trusted: false, availability_trusted: false },
  });
  // The reader the later steps fill a missing price with finds none.
  assert.ok(resolveCanonicalSearchProductPrice(row));
  assert.equal(resolveCanonicalSearchProductPrice(out), null);
  // The same marks as the backend's own overdue listing.
  const { reasons, ...marks } = out.commerce_verification;
  const { reasons: theirs, ...known } = overdue.commerce_verification;
  assert.deepEqual(marks, known);
  assert.ok(reasons.every((reason) => theirs.includes(reason)));
  for (const field of ['price', 'availability', 'freshness_ts']) assert.deepEqual(out.offers[0][field], overdue.offers[0][field], field);
});

test('the list itself comes back unless a row lost its price', () => {
  const rows = [dated(at(NOW - DAY)), dated(at(NOW - 30 * DAY)), dated(null)];
  const run = (options) => withholdOldPrices(rows, { nowMs: NOW, ...options });
  assert.equal(run({ mode: 'shadow' }).rows, rows);
  assert.equal(run({ mode: 'on', skipped: 'budget_constraint' }).rows, rows);
  assert.equal(withholdOldPrices(rows.slice(0, 1), { mode: 'on', nowMs: NOW }).rows.length, 1);
  const on = run({ mode: 'on', page: { start: 1, size: 1 } });
  assert.deepEqual(on.rows.map((row) => row.price), [20, undefined, undefined], 'every row handed on, not only the page');
  assert.equal(on.rows[0], rows[0]);
  assert.deepEqual(on.counts, { rows: 1, answered: 0, fresh: 0, old: 1, undated: 0, unasked: 0, unpriced: 0, lose_price: 1 });
});

test('the discovery bridge carries no date: its rows keep their price and are counted as unasked', async () => {
  const { _internals } = require('../src/services/discoveryFeed');
  const row = (i) => _internals.mapCanonicalIndexRowToProduct({
    content_key: `ck_${i}`, pivota_signature_id: `sig_${i}`, external_product_id: `ext_${i}`, external_product_key: `k_${i}`, external_brand: 'Quillora',
    external_seed_id: `eps_${i}`, external_destination_url: `https://seller.example/buy/${i}`, brand: 'Quillora', title: `Serum ${i}`,
    currency: 'USD', price_min: 24, price_max: 24, offer_count: 1, offers: [{ merchant_id: 'external_seed', price: 24 }], category_path: ['Beauty', 'Skincare'],
  });
  const products = [row(1), row(2)];
  assert.ok(products.every((product) => Number(product.price) === 24));
  const { rows, counts } = withholdOldPrices(products, { mode: 'on', nowMs: NOW });
  assert.equal(rows, products);
  assert.deepEqual([counts.unasked, counts.lose_price], [2, 0]);
});
