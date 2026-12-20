'use strict';

const { createOpenDiscoveryCatalog } = require('../../src/services/openDiscoveryCatalog');

const id = 'sig_' + '0'.repeat(32);
const page = 'https://merilune.example/products/serum';
const search = { tool: 'search_catalog', query: 'Merilune Serum' };

describe('request boundary of the public catalog reader', () => {
  test.each([
    { tool: 'prepare_purchase' }, { tool: 'start_purchase' }, { tool: 'get_order' },
    { tool: 'unknown' }, { tool: 'read_storefront_product' },
    { ...search, query: '💡 ??' }, { ...search, query: '123' }, { ...search, query: 'aa bb' },
    { ...search, query: '% _' }, { ...search, query: 'abc\n' }, { ...search, query: 'many'.repeat(1000) },
    { ...search, market: 'ZZ' }, { ...search, market: 'us' }, { ...search, page_size: 11 },
    { ...search, page_size: 0 }, { ...search, page_size: 1.5 },
    { tool: 'get_product', product_id: 'ext_123' }, { tool: 'get_alternatives', product_id: id + '1' },
    { tool: 'get_product', product_id: 'private' },
  ])('no DB work for unsupported request %j', async args => {
    const run = jest.fn();
    expect(await createOpenDiscoveryCatalog({ queryWithBudget: run })(args)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  test.each([
    'http://merilune.example/products/serum', 'https://user:secret@merilune.example/products/serum',
    'https://merilune.example:8080/products/serum', 'https://merilune.example/a/../products/serum',
    'https://merilune.example/account/orders', 'https://merilune.example/products/foo/checkout',
    'https://127.0.0.1/products/serum', 'https://a.internal/products/serum',
    page + '?token=x', page + '#secret',
  ])('an untrusted URL cannot trigger any lookup', async product_url => {
    const queryWithBudget = jest.fn();
    const read = createOpenDiscoveryCatalog({ queryWithBudget });
    expect(await read({ tool:'read_storefront_product', product_url })).toEqual([]);
    expect(queryWithBudget).not.toHaveBeenCalled();
  });

  test('an explicitly excluded retailer subdomain is refused before lookup', async () => {
    const prior = process.env.PUBLIC_READ_RESELLER_HOSTS;
    try {
      process.env.PUBLIC_READ_RESELLER_HOSTS = 'retailer.example';
      const run = jest.fn();
      const read = createOpenDiscoveryCatalog({ queryWithBudget: run });
      expect(await read({ tool: 'read_storefront_product', product_url: 'https://shop.retailer.example/products/serum' })).toEqual([]);
      expect(run).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.PUBLIC_READ_RESELLER_HOSTS;
      else process.env.PUBLIC_READ_RESELLER_HOSTS = prior;
    }
  });

  test.each([
    [{ ...search, query: "merilune' % _ serum" }, '%merilune%'],
    [{ tool:'read_storefront_product', product_url:page }, page],
    [{ tool:'get_alternatives', product_id:id }, id],
    [{ tool:'get_product', product_id:id }, id],
  ])('a single bounded read, no interpolated values or premium source', async (args, expectedBind) => {
    const run = jest.fn().mockResolvedValue({ rows:[] });
    expect(await createOpenDiscoveryCatalog({ queryWithBudget:run })(args)).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    const [sql, argsSent, options] = run.mock.calls[0];
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(options.timeoutMs).toBeLessThanOrEqual(1000);
    expect(argsSent[0]).toBe('US');
    expect(argsSent[2]).toBe(expectedBind);
    expect(sql).not.toContain(expectedBind);
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|external_product_seeds|affiliate_offers)\b/i);
    expect(sql).toContain("crt.serving_decision='public'");
    expect(sql).toContain('ips.serving_eligible');
    expect(sql).toContain('public.seller_exclusion_for_row');
  });

  test('timeout and unknown responses never become confirmed misses or unbounded retries', async () => {
    const run = jest.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
    const read = createOpenDiscoveryCatalog({ queryWithBudget:run });
    await expect(read(search)).rejects.toThrow('timeout');
    await expect(read(search)).rejects.toThrow('unavailable');
    expect(run).toHaveBeenCalledTimes(2);
  });
});
