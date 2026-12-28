'use strict';
const { before, test } = require('node:test');
const assert = require('node:assert/strict');

let door, proof, rank, store;
before(async () => {
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  proof = await import('../mcp-server/src/catalogOptionProof.js');
  rank = await import('../mcp-server/src/hostedCrossSourceRank.js');
  store = await import('../mcp-server/src/hostedStoreCheck.js');
});

const stamp = '2026-12-25T12:00:00.000Z';
const now = () => Date.parse(stamp);
const a = 'first.example', b = 'other.example', c = 'backup.example';

async function run(query, rows, { topK = 3, update, allowed = () => true } = {}) {
  const products = rows.map(([domain, title, variant = {}, fields = {}], i) => {
    const n = 860001 + i;
    const product = { title, id: 'gid://shopify/Product/' + n, variant_count: 1, ...fields,
      variants: [{ id: 'gid://shopify/ProductVariant/' + n, title: 'Default Title',
        seller: { domain }, url: 'https://' + domain + '/products/item-' + n + '?variant=' + n,
        availability: { available: true }, price: { amount: 2300, currency: 'USD' }, ...variant }] };
    proof.observeProduct(product, product, { source: door.SERVE_SOURCE, market: 'US', currency: 'USD' });
    return product;
  });
  const items = door.catalogItemsOf(products, { query, market: 'US', currency: 'USD', observedAt: stamp, compare: true });
  update?.(items);
  const before = JSON.stringify(items);
  const reads = [], verified = new WeakSet();
  const result = await store.checkHostedOptions(items, {
    now, deadline: now() + 500, allowed, verified,
    priority: rank.transactionPriority, readTie: rank.canDiversifyRead,
    reader: { topK, liveBudgetMs: 600, read(cards, market, ms) {
      assert.ok(ms > 0 && ms <= 490);
      reads.push(...cards.map(card => Number(card.source_variant_id) - 860000));
      return cards.map(card => ({ ...card, price: 17, price_source: 'merchant_live', price_as_of: stamp,
        live_read: { status: 'verified', variant_id: card.source_variant_id, variant_in_stock: true,
          currency: 'USD', market, checked_at: stamp } }));
    } },
  });
  assert.equal(JSON.stringify(items), before);
  assert.ok(reads.length <= Math.min(topK, 3));
  assert.equal(Boolean(result), reads.length > 0);
  if (result) {
    assert.deepEqual(result.map(r => r.title), items.map(r => r.title));
    for (const [i, row] of result.entries()) {
      const [option] = row.catalog_variants;
      assert.equal(option.store_check?.amount_minor, reads.includes(i + 1) ? 1700 : undefined);
      assert.equal(option.catalog_list_price?.amount_minor, items[i].catalog_variants[0].catalog_list_price?.amount_minor);
      assert.equal(row.matched_shopify_variant_id, undefined);
      assert.equal(row.buy_status, undefined);
    }
    assert.equal(rank.transactionNote(query, [], result, verified), '');
  }
  return reads;
}

const tool = 'Walnut Pastry Roller';
const first = [[a, tool], ['www.' + a, tool], [b, tool]];

test('an intact seller tie can use the spare read without a translation or a match hint', async () => {
  for (const query of ['木制擀面杖', '木製のめん棒', '나무 반죽 밀대']) {
    const rows = [...first, [c, tool]];
    assert.deepEqual(await run(query, rows), [1, 3, 4]);
    assert.deepEqual(await run(query, rows, { topK: 2 }), [1, 3]);
    assert.deepEqual(await run(query, rows, { topK: 1 }), [1]);
    assert.deepEqual(await run(query, rows, { allowed: () => false }), []);
  }
});

test('native title fragments, accessories and conflicting descriptions cannot establish a tie', async () => {
  const query = '軽量折りたたみテーブル';
  const rows = [[a, 'Compact Table'], [b, 'Dining Table'], [a, 'Event Table']];
  for (const other of ['軽量折りたたみ 椅子', '折りたたみテーブルカバー', '折りたたみテーブル カバー',
    '折りたたみテーブル 専用ケース', 'テーブル', 'Patio Chairs', 'Event Table Holder']) {
    assert.deepEqual(await run(query, [...rows, [c, other]]), [1, 3, 2]);
  }
  assert.deepEqual(await run('ブルーのステンレスボトル', [...first, [c, 'レッド ステンレスボトル']]), [1, 2, 3]);
  for (const text of [query + ' 90cm', 'Delta ' + query, 'X12 ' + query, 'knife']) {
    assert.deepEqual(await run(text, [...rows, [c, 'Event Table']]), [1, 3, 2]);
  }
});

test('the private tie requires intact, still-identifiable observations', async () => {
  const query = '木製のめん棒';
  for (const fields of [
    [{ currentlyNotInStock: true }], [{ title: 'Large' }], [{ color: 'Brown' }],
    [{ availability: null }], [{ price: null }], [{}, { brand: 'Another' }],
    [{}, { variant_count: undefined }], [{}, { commerce_suppressed: true }],
    [{}, { options: [{ name: 'Size', values: ['Large', 'Small'] }] }],
  ]) {
    assert.deepEqual(await run(query, [...first, [c, tool, ...fields]]), [1, 2, 3]);
  }
  for (const update of [
    items => { items[3].title = 'Modified'; },
    items => { items[3].catalog_variants[0].title = 'Modified'; },
    items => { items[3] = { ...items[3] }; },
  ]) {
    assert.deepEqual(await run(query, [...first, [c, tool]], { update }), [1, 2, 3]);
  }
});

test('a path the hosted reader refuses cannot displace another eligible seller', async () => {
  for (const path of ['products/item.js', 'products/item.JSON', 'PRODUCTS/item', 'en/collections/new/products/item.json']) {
    const blocked = { url: 'https://' + c + '/' + path + '?variant=860004' };
    const rows = [...first, [c, tool, blocked], ['fourth.example', tool]];
    assert.deepEqual(await run('木製のめん棒', rows), [1, 3, 5], path);
  }
});

test('a repeated wrong quantity with no model can give way to a distinct exact model read only', async () => {
  const query = 'North 812 travel flask 32oz';
  const title = 'North 812 Travel Flask, 900ml stainless steel';
  const rows = [[a, 'North Small Flask'], [b, 'Other Flask'], [a, 'North Travel Flask (16oz, black)']];
  assert.deepEqual(await run(query, [...rows, [c, title]]), [1, 2, 4]);
  for (const alt of [
    'North 812 Travel Flask, 12oz', 'North 812 Travel Flask, 900ml 10 oz', 'North 812 Travel Flask, 900ml 10-oz',
    'North 812 Travel Flask Sleeve, 900ml', 'North 812 Travel Flask Pro, 900ml',
    'North 812 Travel Flask, 1/2oz', 'North 8120 Travel Flask, 900ml',
  ]) assert.deepEqual(await run(query, [...rows, [c, alt]]), [1, 3, 2], alt);
  for (const old of ['North Travel Flask', 'North 812 Travel Flask 16oz', 'North Travel Flask 32oz',
    'North Travel Flask 22oz 32oz', 'North Travel Flask 500ml', 'North Travel Flask 1/2oz',
    'North Flask 1,000oz', 'North Flask 032oz', 'North Flask 1 - 3oz', 'North Flask 32 oz or 2oz',
    'North Flask 12oz, 32-oz', 'North Flask 1.25oz']) {
    assert.deepEqual(await run(query, [rows[0], rows[1], [a, old], [c, title]]), [1, 3, 2], old);
  }
  assert.deepEqual(await run(query, [...rows, [c, title, { quantityAvailable: 0 }]]), [1, 3, 2]);
  assert.deepEqual(await run(query, [...rows, [c, title]], { allowed: () => false }), []);
});
