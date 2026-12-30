'use strict';
const { before, test } = require('node:test');
const assert = require('node:assert/strict');
let rank, door, proof;
before(async () => {
  rank = await import('../mcp-server/src/hostedCrossSourceRank.js');
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  proof = await import('../mcp-server/src/catalogOptionProof.js');
});

const query = 'stainless steel garlic press';
const observedAt = '2026-12-27T10:00:00.000Z';
const primary = extra => ({ title: query, in_stock: true, price: 19, currency: 'USD', ...extra });
function shop(id, amount, { title = query, checked_at = observedAt, in_stock = true } = {}) {
  const domain = 'seller-' + id + '.example';
  const product = { title, id: 'gid://shopify/Product/' + id, variant_count: 1, variants: [{
    id: 'gid://shopify/ProductVariant/' + id, title: 'Default Title', seller: { domain },
    url: 'https://' + domain + '/products/press?variant=' + id,
    price: { amount: 1900, currency: 'USD' }, availability: { available: true },
  }] };
  const context = { market: 'US', currency: 'USD' };
  proof.observeProduct(product, product, { ...context, source: door.SERVE_SOURCE });
  const [row] = door.catalogItemsOf([product], { ...context, query, observedAt, compare: true });
  const [option] = row.catalog_variants;
  const store_check = { amount_minor: amount, checked_at, in_stock, currency: 'USD' };
  return { ...row, catalog_variants: [{ ...option, store_check }] };
}

const verified = rows => new WeakSet(rows.map(row => row.catalog_variants[0]));

test('among exact checked titles prefer agreement with the listed USD price, retaining warnings and order', () => {
  const rows = [shop(710001, 2300), shop(710002, 1900), shop(710003, 1900)];
  const before = JSON.stringify(rows);
  assert.match(rank.crossSourceNote(query, [], rows), /Inspect shopify_catalog_results row 2 first/);
  const note = rank.transactionNote(query, [], rows, verified(rows));
  assert.match(note, /Inspect shopify_catalog_results row 2, shopify_catalog_results row 3, shopify_catalog_results row 1 for the exact search name/);
  assert.match(note, /Price changed on Shopify rows 1.*reconfirm/);
  assert.doesNotMatch(note, /press|seller|710001|1900|2300/);
  assert.equal(JSON.stringify(rows), before);
});

test('a matching price cannot override relevance, stale evidence, missing verification or a sold-out check', () => {
  const first = shop(710001, 2100);
  for (const other of [shop(710002, 1900, { title: query + ' holder' }),
    shop(710002, 1900, { checked_at: '2026-12-27T09:59:59.000Z' }),
    shop(710002, 1900, { in_stock: false })]) {
    const rows = [first, other];
    assert.match(rank.crossSourceNote(query, [], rows), /Inspect shopify_catalog_results row 1 first/);
    assert.match(rank.transactionNote(query, [], rows, verified(rows)), /Inspect shopify_catalog_results row 1 for the exact search name/);
  }
  const note = rank.transactionNote(query, [], [first, shop(710002, 1900)], verified([first]));
  assert.doesNotMatch(note, /row 2/);
  assert.match(note, /Price changed on Shopify rows 1/);
});

test('a lower price is also a change, never evidence of a discount', () => {
  const rows = [shop(710001, 1700), shop(710002, 1900)];
  assert.match(rank.crossSourceNote(query, [], rows), /row 2 first/);
  const note = rank.transactionNote(query, [], rows, verified(rows));
  assert.match(note, /Inspect shopify_catalog_results row 2, shopify_catalog_results row 1/);
  assert.match(note, /Price changed on Shopify rows 1/);
  assert.doesNotMatch(note, /discount/i);
});

test('withheld or unavailable primary offers cannot lead by repeating a complete title', () => {
  for (const fields of [
    { commerce_verification: { required: true } },
    { commerce_verification: { price_trusted: false } },
    { commerce_verification: { availability_trusted: false } },
    { current_own_offer_status: 'unavailable' },
    { serving_eligible: false }, { suppressed_at: observedAt }, { excluded_by_admission_id: 'blocked' },
    { live_read: { status: 'variant_gone' } },
    { live_read: { status: 'sold_out' } },
    { live_read: { status: 'timeout' } },
    { live_read: { status: 'verified', in_stock: false } },
    { live_read: { status: 'verified', available: false } },
    { live_read: { status: 'verified', quantityAvailable: 0 } },
    { live_read: { status: 'verified', quantity_available: 0 } },
    { live_read: { status: 'verified', availableForSale: false } },
    { live_read: { status: 'verified', currentlyNotInStock: true } },
    { live_read: { status: 'verified', stock_status: 'sold_out' } },
    { live_read: { status: 'verified', availability: { available: false } } },
    { live_read: { status: 'verified', inventory: { status: 'verified' } } },
    { live_read: { status: 'verified', commerceFactsV1: { availability: { status: 'sold_out' } } } },
    { live_read: { status: 'verified', commerce_facts_v1: { inventory: { stockQuantity: 0 } } } },
  ]) {
    for (const conflict of [fields, { variants: [fields] }, { offers: [fields] }]) {
      const items = [primary(conflict), primary({ commerce_verification: { required: false, price_trusted: true, availability_trusted: true } })];
      assert.match(rank.crossSourceNote(query, items, []), /products row 2 first/);
      const rows = [shop(710002, 1900)];
      assert.match(rank.transactionNote(query, items, rows, verified(rows)), /Compare products row 2/);
    }
  }
});

test('a verified read must have well-formed stock evidence, including on frozen rows', () => {
  const cycle = {};
  cycle.inventory = cycle;
  for (const read of [null, false, 1, 'verified', [], {}, { status: null },
    { status: 'verified', live_read: { in_stock: false } },
    { status: 'verified', inventory: { live_read: { status: 'verified', quantityAvailable: 0 } } },
    { status: 'verified', currently_not_in_stock: null },
    { status: 'verified', inventory: cycle },
    { status: 'verified', availability: [] },
    { status: 'verified', quantityAvailable: '1' },
    { status: 'verified', availableForSale: null },
    { status: 'verified', variant_in_stock: false },
    { status: 'verified', get quantityAvailable() { throw new Error('unreadable'); } },
  ]) {
    assert.equal(rank.crossSourceNote(query, [primary({ live_read: Object.freeze(read) })], []), '');
  }
});

test('verified positive stock remains eligible without enumerating or changing the read', () => {
  const read = Object.freeze({ status: 'verified', available: true, quantityAvailable: 1,
    currentlyNotInStock: false, commerce_facts_v1: { inventory: { status: 'available' } } });
  const live_read = new Proxy(read, { ownKeys() { throw new Error('must not enumerate live read'); } });
  assert.equal(proof.stockConflict(live_read), true); // No status exception on ordinary inventory.
  const first = primary({ live_read });
  for (const row of [first, primary({ variants: [first] }), primary({ offers: [first] })]) {
    assert.match(rank.crossSourceNote(query, [row, primary()], []), /products row 1 first/);
  }
  assert.equal(live_read.status, 'verified');
});

test('a held primary cannot displace the next eligible offer in title or transaction guidance', () => {
  const rows = [shop(710002, 1900)];
  for (const fields of [
    { seller: { serving_eligible: false } }, { withdrawn_at: observedAt },
    { price_currency: 'JPY' }, { price: { current: { currency: 'USD', price_trusted: false } } },
    { live_read: { status: 'verified', seller: { serving_eligible: false } } },
  ]) {
    for (const conflict of [fields, { variants: [fields] }, { offers: [fields] }]) {
      const items = [primary(conflict), primary()];
      assert.match(rank.crossSourceNote(query, items, []), /products row 2 first/);
      assert.match(rank.transactionNote(query, items, rows, verified(rows)), /Compare products row 2/);
    }
  }
});
