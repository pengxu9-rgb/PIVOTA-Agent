describe('enforceFindProductsMultiRequestedPageSize', () => {
  let enforceFindProductsMultiRequestedPageSize;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../src/auroraBff/routes', () => ({
      mountAuroraBffRoutes: () => {},
      __internal: {},
    }));
    const app = require('../src/server');
    enforceFindProductsMultiRequestedPageSize =
      app._debug.enforceFindProductsMultiRequestedPageSize;
  });

  const buildProducts = (count) =>
    Array.from({ length: count }, (_, i) => ({ product_id: `p${i + 1}`, title: `Product ${i + 1}` }));

  test('trims products to explicit page_size and stamps enforcement metadata', () => {
    const responseBody = {
      status: 'success',
      products: buildProducts(52),
      total: 52,
      page_size: 52,
      metadata: { query_source: 'agent_products_search' },
    };
    const out = enforceFindProductsMultiRequestedPageSize({
      responseBody,
      searchParams: { query: 'lipstick', page_size: 10 },
    });
    expect(out.products).toHaveLength(10);
    expect(out.products[0].product_id).toBe('p1');
    expect(out.page_size).toBe(10);
    // total reflects the recall pool, not the trimmed page
    expect(out.total).toBe(52);
    expect(out.metadata.page_size_enforcement).toEqual({
      applied: true,
      requested_page_size: 10,
      pre_trim_count: 52,
    });
  });

  test('honors explicit limit when page_size is absent', () => {
    const out = enforceFindProductsMultiRequestedPageSize({
      responseBody: { products: buildProducts(30) },
      searchParams: { query: 'lipstick', limit: 5 },
    });
    expect(out.products).toHaveLength(5);
  });

  test('no-op when the client did not send an explicit page_size/limit', () => {
    const responseBody = { products: buildProducts(52), total: 52 };
    const out = enforceFindProductsMultiRequestedPageSize({
      responseBody,
      searchParams: { query: 'lipstick' },
    });
    expect(out).toBe(responseBody);
    expect(out.products).toHaveLength(52);
    expect(out.metadata).toBeUndefined();
  });

  test('no-op when the pool is already within the requested page_size', () => {
    const responseBody = { products: buildProducts(8), total: 8 };
    const out = enforceFindProductsMultiRequestedPageSize({
      responseBody,
      searchParams: { page_size: 20 },
    });
    expect(out).toBe(responseBody);
  });

  test('leaves strict-contract responses untouched (parity-locked shape)', () => {
    const responseBody = {
      products: buildProducts(52),
      metadata: { contract_bridge: { resolved_contract: 'shop_invoke_strict' } },
    };
    const out = enforceFindProductsMultiRequestedPageSize({
      responseBody,
      searchParams: { page_size: 10 },
    });
    expect(out).toBe(responseBody);
    expect(out.products).toHaveLength(52);
  });

  test('ignores non-numeric and non-positive explicit values (treated as not requested)', () => {
    const responseBody = { products: buildProducts(30) };
    for (const bad of ['abc', 0, -5, NaN]) {
      const out = enforceFindProductsMultiRequestedPageSize({
        responseBody,
        searchParams: { page_size: bad },
      });
      expect(out).toBe(responseBody);
      expect(out.products).toHaveLength(30);
    }
  });

  test('passes through non-object and productless bodies', () => {
    expect(enforceFindProductsMultiRequestedPageSize({ responseBody: null, searchParams: { page_size: 5 } })).toBeNull();
    const clarify = { status: 'success', clarify: { question: 'which shade?' } };
    expect(
      enforceFindProductsMultiRequestedPageSize({ responseBody: clarify, searchParams: { page_size: 5 } }),
    ).toBe(clarify);
  });

  test('a page handed on with the rows of the pages before it is cut from its own place, whatever the contract', () => {
    const page = (count, metadata) => enforceFindProductsMultiRequestedPageSize({
      responseBody: { products: buildProducts(count), metadata: { page_rows_before: 10, ...metadata } },
      searchParams: { query: 'lipstick', page_size: 10, page: 2 },
    });
    for (const metadata of [{}, { contract_bridge: { resolved_contract: 'shop_invoke_strict' } }]) {
      const out = page(20, metadata);
      expect(out.products.map((p) => p.product_id)).toEqual(buildProducts(20).slice(10).map((p) => p.product_id));
      expect(out.metadata).not.toHaveProperty('page_rows_before');
      expect(page(8, metadata).products).toEqual([]);
    }
  });

  describe('which rows a page is cut from', () => {
    const rowsOf = (search, env) => {
      const prior = process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE;
      if (env) process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE = env;
      try {
        jest.resetModules();
        const { pageSize, safeLimit, rowsStart, rowsEnd, rowsBefore } = require('../src/server')._debug.readSearchPage(search);
        return { pageSize, orderedBy: safeLimit, rows: [rowsStart, rowsEnd], before: rowsBefore };
      } finally {
        if (prior === undefined) delete process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE; else process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE = prior;
      }
    };

    test('pages of ten share twenty rows, and the size never reaches the rules that order them', () => {
      expect(rowsOf({ page_size: 10 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [0, 20], before: 0 });
      expect(rowsOf({ page_size: 10, page: 2 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [0, 20], before: 10 });
      expect(rowsOf({ page_size: 10, page: 3 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [20, 40], before: 0 });
      expect(rowsOf({ page_size: 40, page: 2 })).toEqual({ pageSize: 40, orderedBy: 20, rows: [40, 80], before: 0 });
      expect(rowsOf({ limit: 10, page: 2 })).toEqual({ pageSize: 10, orderedBy: 10, rows: [10, 20], before: 0 });
      expect(rowsOf({ page_size: 10, offset: 5 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [5, 15], before: 0 });
    });

    test('where answers are not cut to page_size, the pages are of limit', () => {
      expect(rowsOf({ page_size: 10, page: 2 }, 'false')).toEqual({ pageSize: 20, orderedBy: 20, rows: [20, 40], before: 0 });
      expect(rowsOf({ page_size: 10, limit: 30, page: 2 }, 'false')).toEqual({ pageSize: 30, orderedBy: 30, rows: [30, 60], before: 0 });
    });
  });
});
