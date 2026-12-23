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

  describe('an answer that says itself where its page begins', () => {
    const answer = (count, start, metadata = {}) => {
      const { PAGE_CUT } = require('../src/server')._debug;
      return { products: buildProducts(count), page_size: count, metadata: { kept: 1, ...metadata, [PAGE_CUT]: { start, size: 10 } } };
    };
    const shown = (body) => body.products.map((product) => product.product_id);
    const rows = (from, to) => buildProducts(to).slice(from).map((product) => product.product_id);
    const carries = (body) => Object.getOwnPropertySymbols(body.metadata).length > 0;

    test('is cut by that, whatever the request says and its contract is', () => {
      const strict = { contract_bridge: { resolved_contract: 'shop_invoke_strict' } };
      for (const searchParams of [{ page_size: 10 }, {}, undefined, { page_size: 'ten' }, { page_size: 0 }, { page_size: 3 }, { limit: 50 }]) {
        for (const metadata of [{}, strict]) {
          for (const start of [0, 10]) {
            const out = enforceFindProductsMultiRequestedPageSize({ responseBody: answer(20, start, metadata), searchParams });
            expect([shown(out), out.page_size, out.metadata.kept, carries(out)]).toEqual([rows(start, start + 10), 10, 1, false]);
          }
          // Fewer rows than were asked for: the rest of them, or none.
          expect(shown(enforceFindProductsMultiRequestedPageSize({ responseBody: answer(13, 10, metadata), searchParams }))).toEqual(rows(10, 13));
          expect(shown(enforceFindProductsMultiRequestedPageSize({ responseBody: answer(8, 10, metadata), searchParams }))).toEqual([]);
        }
      }
    });

    test('never tells a caller, not even when there is nothing to cut', () => {
      const noList = { ...answer(20, 10), products: null };
      for (const body of [answer(20, 10), answer(8, 0), noList]) {
        const out = enforceFindProductsMultiRequestedPageSize({ responseBody: body, searchParams: {} });
        expect(Object.keys(JSON.parse(JSON.stringify(out)).metadata).filter((key) => !['kept', 'page_size_enforcement'].includes(key))).toEqual([]);
      }
    });

    test('is still cut when the brand guard cannot run', () => {
      const { cutToPage } = require('../src/server')._debug;
      const out = cutToPage(answer(20, 10));
      expect([shown(out), out.page_size, out.metadata, carries(out)]).toEqual([rows(10, 20), 10, { kept: 1 }, false]);
      for (const body of [null, {}, { products: buildProducts(3) }, { products: null, metadata: {} }]) expect(cutToPage(body)).toBe(body);
    });
  });

  describe('which rows a page is cut from', () => {
    const rowsOf = (search, { env, cutLater = true } = {}) => {
      const prior = process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE;
      if (env) process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE = env;
      try {
        jest.resetModules();
        const { PAGE_CUT, readSearchPage } = require('../src/server')._debug;
        const { pageSize, safeLimit, rowsStart, rowsEnd, pageCut } = readSearchPage(search, cutLater);
        return { pageSize, orderedBy: safeLimit, rows: [rowsStart, rowsEnd], start: pageCut[PAGE_CUT] ? pageCut[PAGE_CUT].start : null };
      } finally {
        if (prior === undefined) delete process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE; else process.env.FPM_ENFORCE_REQUESTED_PAGE_SIZE = prior;
      }
    };

    test('pages of ten share twenty rows, and the size never reaches the rules that order them', () => {
      expect(rowsOf({ page_size: 10 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [0, 20], start: 0 });
      expect(rowsOf({ page_size: 10, page: 2 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [0, 20], start: 10 });
      expect(rowsOf({ page_size: 10, page: 3 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [20, 40], start: 0 });
      expect(rowsOf({ page_size: 40, page: 2 })).toEqual({ pageSize: 40, orderedBy: 20, rows: [40, 80], start: null });
      expect(rowsOf({ limit: 10, page: 2 })).toEqual({ pageSize: 10, orderedBy: 10, rows: [10, 20], start: null });
      expect(rowsOf({ page_size: 10, offset: 5 })).toEqual({ pageSize: 10, orderedBy: 20, rows: [5, 15], start: null });
    });

    test('a caller whose answer is not cut later gets the page itself', () => {
      for (const page of [1, 2, 3]) {
        expect(rowsOf({ page_size: 10, page }, { cutLater: false })).toEqual({ pageSize: 10, orderedBy: 20, rows: [page * 10 - 10, page * 10], start: null });
      }
    });

    test('what is no size is none', () => {
      for (const size of ['ten', -5, 0, 0.5, '', null]) {
        expect(rowsOf({ page_size: size, page: 2 })).toEqual({ pageSize: 20, orderedBy: 20, rows: [20, 40], start: null });
      }
      expect(rowsOf({ page_size: -5, limit: 10, page: 2 })).toEqual({ pageSize: 10, orderedBy: 10, rows: [10, 20], start: null });
    });

    test('where answers are not cut to page_size, the pages are of limit', () => {
      expect(rowsOf({ page_size: 10, page: 2 }, { env: 'false' })).toEqual({ pageSize: 20, orderedBy: 20, rows: [20, 40], start: null });
      expect(rowsOf({ page_size: 10, limit: 30, page: 2 }, { env: 'false' })).toEqual({ pageSize: 30, orderedBy: 30, rows: [30, 60], start: null });
    });
  });
});
