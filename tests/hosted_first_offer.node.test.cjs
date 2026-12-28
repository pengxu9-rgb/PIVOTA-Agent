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
    { live_read: { status: 'verified', availability: { available: false } } },
  ]) {
    for (const conflict of [fields, { variants: [fields] }, { offers: [fields] }]) {
      const items = [primary(conflict), primary({ commerce_verification: { required: false, price_trusted: true, availability_trusted: true } })];
      assert.match(rank.crossSourceNote(query, items, []), /products row 2 first/);
      const rows = [shop(710002, 1900)];
      assert.match(rank.transactionNote(query, items, rows, verified(rows)), /Compare products row 2/);
    }
  }
});
