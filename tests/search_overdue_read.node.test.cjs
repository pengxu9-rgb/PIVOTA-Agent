'use strict';

// Overdue listings in a search, priced by the store (src/services/searchOverdueRead.js), on the rows the backend really
// sends: tests/fixtures/search_live_lookup_rows.json is one listing out of pivota-backend's builder and agent_v2
// projection (tests/test_search_live_lookup.py `listing`), read 1 day ago (fresh) and 20 days ago (overdue).
const test = require('node:test');
const assert = require('node:assert/strict');
const { readOverdueRows, overdueReadEnabled } = require('../src/services/searchOverdueRead');
const rows = require('./fixtures/search_live_lookup_rows.json');

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => JSON.parse(JSON.stringify(v));

/** An overdue listing of its own store and options. */
function overdue(n = 0, { host = `shop${n}.example`, options = 2, ...changes } = {}) {
  const row = clone(rows.overdue);
  row.product_id = `p-${n}`;
  row.live_lookup.url = `https://${host}/products/tee-${n}`;
  row.live_lookup.options = Array.from({ length: options }, (_, k) => ({ lookup_variant_id: String(42000000000000 + n * 100 + k), title: `Size ${k}` }));
  return { ...row, ...changes };
}

/** A store reader in the overlay's shape. `say(card)` is what the store answered for one option, null for nothing. */
function reader(say = () => ({})) {
  const calls = [];
  return {
    calls,
    read: async (cards, ms) => {
      calls.push({ cards: clone(cards), ms });
      return cards.map((card) => {
        const a = say(card);
        if (!a) return { ...card, price_source: 'catalog_offer' };
        const { inStock = true, ...over } = a;
        return { ...card, price: 24, price_source: 'merchant_live', price_as_of: iso(NOW), live_read: inStock === null ? undefined : { variant_in_stock: inStock }, ...over };
      });
    },
  };
}
const run = (products, r = reader(), market = 'US') => readOverdueRows(products, { market, read: r.read, now: () => NOW });

test('a checked listing is served as the same listing is when fresh', async () => {
  const { products: [row], stats } = await run([clone(rows.overdue)]);
  const { live_lookup, ...fresh } = clone(rows.fresh);
  assert.deepEqual(row.offers.map((o) => o.offer_id), fresh.offers.map((o) => o.offer_id));
  assert.deepEqual(row.offers.map((o) => o.variant_id), fresh.offers.map((o) => o.variant_id));
  assert.deepEqual(row.variants.map(({ id, title, ...v }) => v), fresh.variants);
  // Only what the store said, and when, differs. A stored listing states a stock count of 999. The store states none.
  const known = (r) => {
    const { price, currency, in_stock, price_source, price_as_of, variants, commerce_verification, offers, ...rest } = clone(r);
    return { ...rest, offers: offers.map(({ freshness_ts, price: p, availability: { in_stock: s }, ...o }) => ({ ...o, price: Number(p), s })) };
  };
  assert.deepEqual(known(row), known(fresh));
  assert.equal(row.price, '24');
  assert.equal(row.in_stock, true);
  assert.equal(row.price_as_of, iso(NOW));
  assert.deepEqual(row.commerce_verification, { required: false, status: 'live_verified', reasons: [], price_trusted: true, availability_trusted: true });
  assert.deepEqual(stats, { overdue: 1, readable: 1, asked: 1, filled: 1, partly_answered: 0, unanswered: 0, ms: 0 });
});

test('the price is the first option in stock, dated by the oldest answer', async () => {
  const second = String(42000000000001);
  const listed = overdue();
  listed.offer_id = listed.offers[0].offer_id; // as the gateway's own row shape carries it
  const { products: [row] } = await run([listed], reader((c) => (c.source_variant_id === second
    ? { price: 31, price_as_of: iso(NOW + 5) } : { price: 30, inStock: false, price_as_of: iso(NOW + 9) })));
  assert.equal(row.price, '31');
  assert.equal(row.offer_id, `offer::external_seed::${second}`);
  assert.equal(row.in_stock, true);
  assert.equal(row.price_as_of, iso(NOW + 5));
  assert.deepEqual(row.offers.map((o) => [o.price, o.availability.in_stock]), [['30', false], ['31', true]]);
});

test('a listing with an offer id of its own keeps it, and a row without one gets none', async () => {
  const own = overdue();
  own.offer_id = own.offers[0].offer_id = 'of:listing:1';
  const { products: [row, bare] } = await run([own, overdue(1)]);
  assert.deepEqual([row.offer_id, ...row.offers.map((o) => o.offer_id)], ['of:listing:1', 'of:listing:1', 'of:listing:1']);
  assert.equal('offer_id' in bare, false);
});

test('sold out only when every option is, and unknown when the store gave prices only', async () => {
  const soldOut = (await run([overdue()], reader(() => ({ inStock: false })))).products[0];
  assert.equal(soldOut.in_stock, false);
  assert.equal(soldOut.commerce_verification.availability_trusted, true);
  const first = String(42000000000000);
  for (const say of [() => ({ inStock: null }), (c) => ({ inStock: c.source_variant_id === first ? false : null })]) {
    const row = (await run([overdue()], reader(say))).products[0];
    assert.equal('in_stock' in row, false);
    assert.equal(row.price, '24');
    assert.equal(row.commerce_verification.price_trusted, true);
    assert.equal(row.commerce_verification.availability_trusted, false);
  }
});

test('a buyer who wants items in stock loses only a row the store says is sold out', async () => {
  const page = [overdue(0), overdue(1), overdue(2), { ...clone(rows.fresh), in_stock: false }];
  const say = (c) => ({ inStock: { 0: false, 1: null, 2: true }[c.destination_url.match(/tee-(\d)/)[1]] });
  const { products, stats } = await readOverdueRows(page, { market: 'US', inStockOnly: true, read: reader(say).read, now: () => NOW });
  assert.deepEqual(products.map((p) => p.product_id), ['p-1', 'p-2', rows.fresh.product_id]);
  assert.equal(stats.filled, 3);
});

test('every option or none: any answer missing, old, for something else or in another currency leaves the row alone', async () => {
  const last = String(42000000000001);
  for (const bad of [null, { price: 0 }, { price: 'x' }, { price_as_of: iso(NOW - 1) }, { price_as_of: undefined }, { currency: 'CAD' },
    { price_source: 'merchant_cache' }, { price_source: 'catalog_offer' }, { source_variant_id: '42000000000009' },
    { destination_url: 'https://shop0.example/products/other' }]) {
    const row = overdue();
    const { products, stats } = await run([row], reader((c) => (c.source_variant_id === last ? bad : {})));
    assert.equal(products[0], row, JSON.stringify(bad));
    assert.equal(stats.partly_answered, 1);
  }
  for (const read of [async () => { throw new Error('x'); }, async () => undefined, async () => []]) {
    const row = overdue();
    const { products, stats } = await run([row], { read });
    assert.equal(products[0], row);
    assert.equal(stats.unanswered, 1);
  }
});

test('nothing is asked about a row that is not overdue or that the backend sent no usable lookup for', async () => {
  const change = (f) => { const r = overdue(); f(r); return r; };
  const r = reader();
  const page = [clone(rows.fresh), null, change((x) => { delete x.live_lookup; }), overdue(1, { options: 0 }), overdue(2, { options: 11 }),
    change((x) => { x.live_lookup.options[1].lookup_variant_id = x.live_lookup.options[0].lookup_variant_id; }),
    change((x) => { x.live_lookup.options[1].lookup_variant_id = 'SKU-1'; }),
    change((x) => { x.live_lookup.currency = 'CAD'; }),
    change((x) => { x.live_lookup.url = 'http://shop0.example/products/tee-0'; }),
    change((x) => { x.live_lookup.url = 'https://shop0.example/cart/1:1'; })];
  const { products, stats } = await run(page, r);
  assert.equal(r.calls.length, 0);
  products.forEach((p, i) => assert.equal(p, page[i]));
  assert.equal(stats.readable, 0);
  assert.equal(stats.overdue, 8);
  assert.equal((await run([overdue()], r, 'ZZ')).stats.readable, 0, 'a market with no known currency');
  assert.equal(r.calls.length, 0);
});

test('the store page is asked by its plain address', async () => {
  const r = reader();
  const row = overdue();
  row.live_lookup.url = 'https://www.shop0.example/en-us/collections/tees/products/tee-0?utm_source=x#top';
  await run([row], r);
  assert.deepEqual(r.calls[0].cards[0], { destination_url: 'https://www.shop0.example/products/tee-0', source_variant_id: '42000000000000', currency: 'USD' });
  assert.equal(r.calls[0].ms, 1500);
});

test('at most ten listings of the first twenty rows are read', async () => {
  const r = reader();
  const page = [...Array.from({ length: 12 }, (_, n) => overdue(n)), ...Array.from({ length: 12 }, () => clone(rows.fresh))];
  const { products, stats } = await run(page, r);
  assert.equal(stats.asked, 10);
  assert.deepEqual(products.map((p, i) => p !== page[i]).lastIndexOf(true), 9);
  const late = [...Array.from({ length: 20 }, () => clone(rows.fresh)), overdue()];
  assert.equal((await run(late, r)).stats.overdue, 0);
});

test('one store gets at most two lookups of ten options, and a listing is never split', async () => {
  const r = reader();
  const page = [6, 5, 4, 5, 1].map((options, n) => overdue(n, { host: n % 2 ? 'www.one.example' : 'one.example', options }));
  const { products, stats } = await run(page, r);
  assert.deepEqual(r.calls.map((c) => c.cards.length), [10, 10]);
  assert.deepEqual(products.map((p, i) => p !== page[i]), [true, true, true, true, false]);
  assert.equal(stats.asked, 4);
  assert.ok(products.slice(0, 4).every((p, n) => p.offers[0].variant_id === String(42000000000000 + n * 100)), 'each row has its own options');
});

test('one store that fails does not cost another its price', async () => {
  const good = reader();
  const read = async (cards, ms) => { if (cards[0].destination_url.includes('shop0')) throw new Error('down'); return good.read(cards, ms); };
  const { stats } = await run([overdue(0), overdue(1)], { read });
  assert.equal(stats.filled, 1);
  assert.equal(stats.unanswered, 1);
});

test('off unless it says on', () => {
  for (const v of [undefined, '', 'off', '1', 'true', 'shadow']) assert.equal(overdueReadEnabled({ SEARCH_OVERDUE_LIVE_READ: v }), false);
  assert.equal(overdueReadEnabled({ SEARCH_OVERDUE_LIVE_READ: ' ON ' }), true);
});
