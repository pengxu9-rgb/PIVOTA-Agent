'use strict';

const {
  backfillCatalogServingIndex,
  bulkUpsertCatalogServingDocs,
  searchCatalogServingIndex,
} = require('../../src/services/catalogServingIndex');

const env = { CATALOG_SERVING_INDEX_BASE_URL: 'https://search.example' };
const client = (data) => ({ post: jest.fn().mockResolvedValue({ status: 200, data }) });
const hit = {
  _id: 'sellable:1',
  _source: { doc_id: 'sellable:1', title: 'one', market: 'US', publish_state: 'public' },
  sort: [1, 8, '1'],
};
const page = {
  timed_out: false,
  _shards: { total: 2, successful: 2, failed: 0, skipped: 1 },
  hits: { hits: [hit] },
};

describe('OpenSearch response integrity', () => {
  test.each([
    { timed_out: true },
    { timed_out: undefined },
    { terminated_early: true },
    { _shards: undefined },
    { _shards: { total: 2, successful: 1, failed: 0 } },
    { _shards: { total: 2, successful: 1, failed: 1 } },
    { _shards: { total: 2, successful: 2, failed: 0, failures: [{}] } },
    { hits: null },
    { hits: { hits: [null] } },
    { hits: { hits: [hit, hit] } },
    { hits: { hits: [{ ...hit, sort: null }] } },
    { hits: { hits: [{ ...hit, _id: 'another' }] } },
    { hits: { hits: [{ ...hit, _source: { ...hit._source, market: 'CA' } }] } },
    { hits: { hits: [{ ...hit, _source: { ...hit._source, publish_state: 'shadow' } }] } },
  ])('rejects partial or out-of-scope pages %j', async (change) => {
    const httpClient = client({ ...page, ...change });
    await expect(searchCatalogServingIndex({}, { env, httpClient })).rejects.toThrow('Catalog search');
  });

  test('a complete empty page is still a valid answer', async () => {
    const httpClient = client({ ...page, hits: { hits: [] } });
    await expect(searchCatalogServingIndex({}, { env, httpClient })).resolves.toMatchObject({
      items: [], cursor_info: { serving_mode: 'exhaustive', has_next_page: false },
    });
  });

  const docs = [{ doc_id: 'a' }, { doc_id: 'b' }];
  const receipt = { _index: 'catalog_2026', _shards: { successful: 1, failed: 0 } };
  const a = { index: { ...receipt, status: 200, _id: 'a', result: 'updated' } };
  const b = { index: { ...receipt, status: 201, _id: 'b', result: 'created' } };
  test('the drain-only switch rejects admin and CLI writes before any request', async () => {
    const httpClient = client({ errors: false, items: [a, b] });
    const options = (value) => ({ env: { ...env, CATALOG_SERVING_INDEX_DRAIN_ONLY: value }, httpClient });
    await expect(bulkUpsertCatalogServingDocs(docs, options('1'))).rejects.toThrow('drain-managed');
    expect(httpClient.post).not.toHaveBeenCalled();
    await expect(bulkUpsertCatalogServingDocs(docs, options('0'))).resolves.toMatchObject({ indexed: 2 });
    expect(httpClient.post).toHaveBeenCalledTimes(1);
  });
  test.each([
    { errors: true, items: [a, b] },
    { items: [a, b] },
    { errors: false },
    { errors: false, items: [a] },
    { errors: false, items: [a, b, b] },
    { errors: false, items: [a, a] },
    { errors: false, items: [b, a] },
    { errors: false, items: [a, { create: b.index }] },
    { errors: false, items: [a, { index: { ...b.index, status: 429 } }] },
    { errors: false, items: [a, { index: { ...b.index, _index: 'other' } }] },
    { errors: false, items: [a, { index: { ...b.index, result: 'noop' } }] },
    { errors: false, items: [a, { index: { ...b.index, _shards: undefined } }] },
    { errors: false, items: [a, { index: { ...b.index, error: { reason: 'private' } } }] },
    { errors: false, items: [a, { index: { ...b.index, _shards: { successful: 1, failed: 1 } } }] },
  ])('a 200 with unconfirmed bulk items fails the batch %j', async (data) => {
    await expect(bulkUpsertCatalogServingDocs(docs, { env, httpClient: client(data) }))
      .rejects.toThrow(/^Catalog bulk write returned (an incomplete response|an invalid item receipt)$/);
  });

  test('malformed and duplicate IDs fail before submission', async () => {
    const httpClient = client({});
    for (const doc of [null, {}, { doc_id: '  ' }, docs[0]]) {
      await expect(bulkUpsertCatalogServingDocs([docs[0], doc], { env, httpClient })).rejects.toThrow();
    }
    expect(httpClient.post).not.toHaveBeenCalled();
  });
});

const offer = (id, extra = {}) => ({
  offer_id: 'offer-' + id, price: 12, currency: 'USD', availability: 'in_stock', ...extra,
});
const row = (id, extra = {}) => ({
  merchant_id: 'm',
  product_id: id,
  source_meta: { product_key: id },
  product: {
    title: 'Item', market: 'US', price: 12, currency: 'USD', offers: [offer(id)],
    serving_eligible: true, ...extra,
  },
});
const identity = (id) => ({
  product_key: id, source_listing_ref: 'm:' + id, merchant_id: 'm', product_id: id,
  live_read_enabled: true, identity_status: 'approved', review_required: false,
  sellable_item_group_id: 'group',
});
const trusted = async (sql, [keys]) => ({ rows: keys.map(identity) });
const bulkUpsertFn = jest.fn(async (docs) => ({ indexed: docs.length, source: 'opensearch_compatible' }));
const publish = (rows, queryFn = trusted, market = 'US') => backfillCatalogServingIndex(
  { strictPublication: true, market, queryFn },
  { fetchBackfillProductsFn: async () => rows, bulkUpsertFn, env },
);

describe('strict publication', () => {
  const flag = 'CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED';
  const saved = process.env[flag];
  beforeEach(() => {
    bulkUpsertFn.mockClear();
    delete process.env[flag];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[flag];
    else process.env[flag] = saved;
  });

  test('trust lookup is scoped, batched and case-sensitive including grouped memberships', async () => {
    const rows = [row('A'), row('a'), ...Array.from({ length: 499 }, (_, i) => row(String(i)))];
    const queryFn = jest.fn(trusted);
    const result = await publish(rows, queryFn);
    expect(queryFn.mock.calls.map(([, [keys]]) => keys.length)).toEqual([500, 1]);
    const sql = queryFn.mock.calls[0][0];
    expect(sql).toContain("crt.serving_decision = 'public'");
    expect(sql).toContain('crt.subject_key = cp.product_key');
    expect(sql).toContain('cp.product_key = ANY($1::text[])');
    expect(result.document_memberships[0].source_refs).toHaveLength(501);
    expect(result.document_memberships[0].source_refs).toEqual(expect.arrayContaining(['m:A', 'm:a']));
    expect(result.indexed).toBe(1);
  });

  test.each([
    [],
    [identity('a'), identity('a')],
    [{ ...identity('a'), product_id: 'b' }],
    [{ ...identity('a'), merchant_id: 'another' }],
    [{ ...identity('a'), review_required: true }],
    [{ ...identity('a'), live_read_enabled: false }],
    [{ ...identity('a'), identity_status: 'blocked' }],
  ].map((rows) => [rows]))('payload eligibility cannot replace current trust %j', async (rows) => {
    await expect(publish([row('a')], async () => ({ rows }))).rejects.toThrow();
    expect(bulkUpsertFn).not.toHaveBeenCalled();
  });

  test('database failure stops before publication', async () => {
    await expect(publish([row('a')], async () => { throw new Error('lookup failed'); }))
      .rejects.toThrow('lookup failed');
    expect(bulkUpsertFn).not.toHaveBeenCalled();
  });

  test('numeric canonical offer prices retain their currency and value', async () => {
    await publish([row('a', { price: 0.01, offers: [offer('a', { price: 9.99 })] })]);
    expect(bulkUpsertFn.mock.calls[0][0][0]).toMatchObject({ market: 'US', price_min: 9.99 });
  });

  test.each([
    [{ availability: 'out_of_stock', inventory_quantity: 0 }, 'out_of_stock', null],
    [{ availability: 'out_of_stock', inventory_quantity: 5 }, 'out_of_stock', null],
    [{ availability: 'in_stock', inventory_quantity: 0 }, 'out_of_stock', null],
    [{ availability: 'unknown', inventory_quantity: 7 }, 'unknown', null],
    [{ availability: 'in_stock', inventory_quantity: 'invalid' }, 'unknown', null],
    [{ availability: 'in_stock', inventory_quantity: 7 }, 'available', 'offer-a'],
  ])('uses canonical stock and ignores the payload default %j', async (stock, state, expectedId) => {
    await publish([row('a', {
      in_stock: true, availability: 'available', default_offer_id: 'removed',
      offers: [offer('a', stock)],
    })]);
    expect(bulkUpsertFn.mock.calls[0][0][0]).toMatchObject({
      availability_state: state, default_offer_id: expectedId,
    });
  });

  test('the price range and default follow the in-stock group members', async () => {
    await publish([
      row('a', { offers: [offer('a', { price: 1, availability: 'sold out' })] }),
      row('b', { offers: [offer('b', { price: 2, availability: 'unknown' })] }),
      row('c', { offers: [offer('c', { price: 12 }), offer('d', { price: 6 })] }),
    ]);
    expect(bulkUpsertFn.mock.calls[0][0][0]).toMatchObject({
      availability_state: 'available', default_offer_id: 'offer-d',
      price_min: 6, price_max: 12, sort_keys: { price_min: 6, price_max: 12 },
    });
  });

  test('every member needs its own canonical offer even if a sibling is priced', async () => {
    for (const offers of [[], undefined, [{ price: 4, currency: 'USD' }], [offer('b')]]) {
      await expect(publish([row('a', { offers }), row('b')])).rejects.toThrow('canonical offer');
    }
    expect(bulkUpsertFn).not.toHaveBeenCalled();
  });

  test.each([
    { market: null },
    { market: null, offers: [offer('a', { column_market: 'US' })] },
    { market: 'SG', offers: [offer('a', { currency: 'SGD' })] },
    { offers: [offer('a', { currency: 'CAD' })] },
    { external_seed: { market: 'CA' } },
    ...['', false, 0, -1, null].map((price) => ({ offers: [offer('a', { price })] })),
    { offers: [offer('a', { currency: 'EUR' })] },
    { offers: [offer('a', { market: 'CA' })] },
  ])('ambiguous market or price stops before publication %j', async (change) => {
    await expect(publish([row('a', change)])).rejects.toThrow();
    expect(bulkUpsertFn).not.toHaveBeenCalled();
  });

  test('an all-market batch cannot silently omit a conflicted group', async () => {
    process.env[flag] = 'true';
    const ca = row('a', { market: 'CA', offers: [offer('a', { currency: 'CAD' })] });
    await expect(publish([ca, row('b')], trusted, '*')).rejects.toThrow('omitted a source');
    expect(bulkUpsertFn).not.toHaveBeenCalled();
    await publish([ca], trusted, '*');
    expect(bulkUpsertFn.mock.calls[0][0][0]).toMatchObject({ market: 'CA', price_min: 12 });
  });
});
