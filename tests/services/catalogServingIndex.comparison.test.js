'use strict';

const {
  buildCatalogServingSearchBody,
  encodeCatalogServingCursor,
  searchCatalogServingIndex,
} = require('../../src/services/catalogServingIndex');

const options = { requireAllProductTerms: true };
const clauses = query_text => buildCatalogServingSearchBody({ query_text }, options).query.bool.must;
const expectedTerms = query => ({
  multi_match: { query, type: 'cross_fields', fields: ['title', 'facet_tokens'], operator: 'and' },
});

describe('remote catalog comparison query', () => {
  test.each([
    ['Nimbrelle Mitt please', 'Nimbrelle Mitt'],
    ['Nimbrelle Mitt, PLEASE!', 'Nimbrelle Mitt'],
    ['Please find me Nimbrelle Mitt', 'Nimbrelle Mitt'],
    ['Could you please show me Nimbrelle Mitt?', 'Nimbrelle Mitt?'],
    ['Can you search for Nimbrelle Mitt, please?', 'Nimbrelle Mitt'],
    ['Would you find Frostveil Tint Fig', 'Frostveil Tint Fig'],
    ['Please find Asteridge Lantern', 'Asteridge Lantern'],
    ['Zephyrica Sling', 'Zephyrica Sling'],
  ])('requires all product terms for %s', (text, product) => {
    expect(clauses(text)).toEqual([expectedTerms(product)]);
  });

  test.each([
    'Zorvella Please',
    'Please Please Quiltra',
    'Nimbrelle Please Mitt',
    'Nimbrelle Mitt unknown-value',
    'Nimbrelle Mitt size XL 2-pack',
    'Frostveil Tint “Fig Please”',
    '口红 01 无花果',
    'SPF 50+ Face Stick 0.45 oz',
    'Silk Lantern QZ07 39-r284zy',
  ])('keeps literal or unknown terms verbatim for %s', text => {
    expect(clauses(text)).toEqual([expectedTerms(text)]);
  });

  test('an editorial summary, a tag or a stray number cannot supply a coded shade or scale', () => {
    expect(clauses('Please show me Frostveil Tint #01 Fig')).toEqual([
      expectedTerms('Frostveil Tint #01 Fig'),
      { match_phrase: { title: '#01 Fig' } },
    ]);
    expect(clauses('Model 1/32 limited edition please')).toEqual([
      expectedTerms('Model 1/32 limited edition'),
      { match_phrase: { title: '1/32' } },
    ]);
    expect(clauses('Hardware #6 x 5/8')).toEqual([
      expectedTerms('Hardware #6 x 5/8'),
      { match_phrase: { title: '#6 x' } },
      { match_phrase: { title: '5/8' } },
    ]);
  });

  test('keeps both the scale and finish code on the same model title', () => {
    const title = 'Asteridge Racer 1/32 #07 Plum';
    expect(clauses('Please find ' + title)).toEqual([
      expectedTerms(title),
      { match_phrase: { title: '1/32' } },
      { match_phrase: { title: '#07 Plum' } },
    ]);
  });

  test('preserves a literal compatibility title without broadening to alternatives', () => {
    const title = 'Case for Alpha or Beta Large Version';
    expect(clauses(title + ' please')).toEqual([expectedTerms(title), { match_phrase: { title } }]);
  });

  test.each([
    'please', '??', 'Frostveil Tint not Crimson', 'Nimbrelle Mitt -red',
    'Nimbrelle Mitt under 20', 'Nimbrelle Mitt ≤30', 'Nimbrelle Mitt $20',
    'Nimbrelle Mitt without seams', null, 0, false,
    'Tint #1 #2 #3 #4 #5', 'Tint ' + 'x'.repeat(508),
  ])('refuses unsupported intent or an over-budget query without broadening it (%s)', text => {
    expect(clauses(text)).toEqual([{ match_none: {} }]);
  });

  test('only a blank query can browse and client parameters cannot turn the comparison on', () => {
    expect(clauses('   ')).toEqual([{ match_all: {} }]);
    const params = { query_text: 'Nimbrelle Mitt please', requireAllProductTerms: true };
    const defaultBody = buildCatalogServingSearchBody(params);
    expect(defaultBody.query.bool.must[0].multi_match).toMatchObject({
      type: 'best_fields', query: params.query_text,
    });
    expect(buildCatalogServingSearchBody(params, { requireAllProductTerms: 'true' })).toEqual(defaultBody);
  });

  test.each(['popular', 'price_asc', 'price_desc'])('one request keeps filters, cursor and %s sort even on no match', async sort => {
    const env = { CATALOG_SERVING_INDEX_BASE_URL: 'https://search.invalid' };
    const httpClient = { post: jest.fn().mockResolvedValue({ status: 200, data: {
      timed_out: false, _shards: { total: 1, successful: 1, failed: 0 }, hits: { hits: [] },
    } }) };
    const params = {
      query_text: 'Please find Frostveil Tint #01 Fig', market: 'CA',
      brand_names: ['Frostveil'], categories: ['Tint'], limit: 5,
      cursor: encodeCatalogServingCursor([4, 1788000000000, 'item-1']), sort,
    };
    const response = await searchCatalogServingIndex(params, { ...options, env, httpClient });
    expect(response.items).toEqual([]);
    expect(response.cursor_info.next_cursor).toBeNull();
    expect(httpClient.post).toHaveBeenCalledTimes(1);
    const [, body, config] = httpClient.post.mock.calls[0];
    const original = buildCatalogServingSearchBody(params);
    expect(body.query.bool.must).toEqual(clauses(params.query_text));
    expect(body.query.bool.filter).toEqual(original.query.bool.filter);
    expect(body.search_after).toEqual(original.search_after);
    expect(body.sort).toEqual(original.sort);
    expect(body.size).toBe(5);
    expect(config.params.allow_partial_search_results).toBe(false);
  });
});
