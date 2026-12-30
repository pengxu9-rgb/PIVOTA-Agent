'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { observeNameReads } = require('../src/services/nameSearchReadProof');
const error = code => Object.assign(new Error('synthetic read error'), { code });
const now = Date.UTC(2026, 11, 29);
const permits = (observer, count = 0, env = {}) => observer.permitsRecovery(count, 'US', 'USD', env, now);

for (const failedStep of ['retry', 'seed']) {
  test('a missing offer date column then a ' + failedStep + ' timeout never grants recovery', async () => {
    const calls = [];
    const observer = observeNameReads(async (query, params, options) => {
      calls.push([query, params, options]);
      if (query === 'original') throw error('42703');
      if (query === failedStep) throw error('DB_BUDGET_QUERY_TIMEOUT');
      return { rows: [] };
    });
    const { query } = observer;
    const original = ['original', [1], { timeoutMs: 950 }];
    const retry = ['retry', [2], { timeoutMs: 610 }];
    const seed = ['seed', [3], { timeoutMs: 150 }];
    await assert.rejects(query(...original), { code: '42703' });
    assert.equal(permits(observer), false);
    if (failedStep === 'seed') {
      assert.deepEqual(await query(...retry), { rows: [] });
      assert.equal(permits(observer), false);
      await assert.rejects(query(...seed), { code: 'DB_BUDGET_QUERY_TIMEOUT' });
    } else {
      await assert.rejects(query(...retry), { code: 'DB_BUDGET_QUERY_TIMEOUT' });
    }
    assert.deepEqual(calls, failedStep === 'seed' ? [original, retry, seed] : [original, retry]);
    assert.equal(permits(observer), false);
  });
}

test('only one qualifying failure can authorize recovery and only in its own request', async () => {
  const failed = observeNameReads(async () => { throw error('42P18'); });
  const denied = observeNameReads(async () => { throw error('42501'); });
  await assert.rejects(failed.query(), { code: '42P18' });
  await assert.rejects(denied.query(), { code: '42501' });
  assert.equal(permits(failed), true);
  assert.equal(permits(denied), false);
  assert.equal(permits(failed, 1), false);
  await assert.rejects(failed.query(), { code: '42P18' });
  assert.equal(permits(failed), false);
});

test('the preceding read must have usable prices and consistent selections', async () => {
  const fresh = new Date(now - 60_000).toISOString();
  const allowed = async (overrides, env = { SEARCH_OLD_PRICE_WITHHOLD: 'on' }) => {
    const row = { title: 'Soap', currency: 'USD', price: '12.50', price_checked_at: fresh,
      source_variant_id: '34', availability: 'in_stock', inventory_quantity: 2, ...overrides };
    const observer = observeNameReads(async seed => {
      if (seed) throw error('DB_BUDGET_QUERY_TIMEOUT');
      return { rows: [row] };
    });
    await observer.query(false);
    await assert.rejects(observer.query(true), { code: 'DB_BUDGET_QUERY_TIMEOUT' });
    return permits(observer, 1, env);
  };
  assert.equal(await allowed({}), true);
  assert.equal(await allowed({ price_checked_at: null }, {}), true);
  for (const change of [
    { price: undefined, currency: undefined }, { price: 0 }, { price: true }, { currency: 'SGD' },
    { inventory_quantity: 0 }, { price_checked_at: '2000-01-01T00:00:00Z' },
    { price_checked_at: null, product_payload: { seed_data: { snapshot: { extracted_at: fresh } } } },
    { pivota_canonical_url: 'https://store.example/products/soap?variant=777' },
  ]) assert.equal(await allowed(change), false);
});
