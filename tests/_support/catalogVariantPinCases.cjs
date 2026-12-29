'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

// The database may return a product-level offer during the SKU compatibility retry.
module.exports = function catalogVariantPinCases(read) {
  const url = 'https://skin.example/products/serum';
  const selected = url + '?variant=407';
  const sample = url + '?variant=416';
  const full = { id: '407', price: 199, currency: 'USD', available: true };
  const row = {
    product_key: 'pk_scope', title: 'Barrier Serum', currency: 'USD', price: 5,
    availability: 'in_stock', inventory_quantity: 3, canonical_url: url,
    pivota_canonical_url: selected, source_variant_id: 'default',
  };
  for (const key of ['variant', 'Variant', '%76ariant']) {
    test('no product price for a selected option via ' + key, async () => {
      const link = url + '?' + key + '=407';
      for (const id of ['default', null, '416']) {
        const result = await read({ ...row, pivota_canonical_url: link, source_variant_id: id });
        assert.deepEqual(result.products, [], String(id));
      }
    });
  }
  for (const field of ['canonical_url', 'destination_url']) {
    for (const nested of [false, true]) {
      test('reject conflicting ' + (nested ? 'seed ' : 'payload ') + field + ' even with matching SKU', async () => {
        const carrier = { [field]: selected };
        const product_payload = nested ? { seed_data: carrier } : carrier;
        const result = await read({ ...row, pivota_canonical_url: sample, source_variant_id: '416', product_payload });
        assert.deepEqual(result.products, []);
      });
    }
  }
  test('require exact price and stock without a matched SKU', async () => {
    const cases = [
      { variants: [] }, { seed_data: { variants: [] } }, { variants: [null] },
      { variants: [{ id: '407', price: 199 }] }, { variants: [{ id: '407', available: true }] },
      { variants: [{ ...full, id: '416' }] }, { variants: [{ ...full, available: false }] },
    ];
    for (const product_payload of cases) {
      const result = await read({ ...row, source_variant_id: null, product_payload });
      assert.deepEqual(result.products, [], JSON.stringify(product_payload));
    }
  });
  test('only use the selected option price and stock when SKU data is absent', async () => {
    const result = await read({ ...row, source_variant_id: null, product_payload: { variants: [full] } });
    assert.deepEqual(result.products.map(p => [p.source_variant_id, p.price, p.in_stock]), [['407', 199, true]]);
  });
  test('exact SKU remains eligible without a variants array', async () => {
    const result = await read({ ...row, pivota_canonical_url: sample, source_variant_id: '416' });
    assert.deepEqual(result.products.map(p => [p.source_variant_id, p.price, p.in_stock]), [['416', 5, true]]);
  });
};
