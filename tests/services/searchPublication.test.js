'use strict';

const { publishDocuments } = require('../../src/services/searchPublication');
const { main, verifyClaim, writerConfig } = require('../../scripts/drain-commerce-index-search-index');

const config = { base_url: 'https://fixture.invalid', index_name: 'catalog', api_key: 'never-logged' };
const docs = [{ doc_id: 'sellable:one', publish_state: 'public', source_refs: ['shop:one'] },
  { doc_id: 'sellable:two', publish_state: 'public', source_refs: ['shop:two'] }];
const sourceRefs = docs.flatMap(doc => doc.source_refs);
const retired = 'sellable:old';

function fixture({ changeRead, changeReceipt } = {}) {
  const writes = [];
  const verifyOwner = jest.fn(async () => {});
  const httpClient = { post: jest.fn(async (url, payload, opts) => {
    expect(opts.maxRedirects).toBe(0);
    if (url.includes('/_mget')) {
      const records = payload.ids.map((_id, i) => ({
        _id, _index: 'catalog', found: i !== 1, _seq_no: 41, _primary_term: 2,
        _source: { doc_id: _id, source_refs: [sourceRefs[0]] },
      }));
      if (changeRead) changeRead(records);
      return { status: 200, data: { docs: records } };
    }
    const lines = payload.trim().split('\n').map(line => JSON.parse(line));
    writes.push(lines);
    const data = { errors: false, items: [] };
    for (let i = 0; i < lines.length; i += 2) {
      const key = Object.keys(lines[i])[0];
      data.items.push({ [key]: { ...lines[i][key], _index: 'catalog', _seq_no: 42, _primary_term: 2,
        _shards: { failed: 0, successful: 1 }, status: key === 'create' ? 201 : 200,
        result: key === 'create' ? 'created' : 'updated' } });
    }
    if (changeReceipt) changeReceipt(data, writes.length);
    return { status: 200, data };
  }) };
  const run = () => publishDocuments({ docs, sourceRefs, priorDocumentIds: [retired], config, httpClient, verifyOwner });
  return { run, writes, verifyOwner, httpClient };
}

test('a new document is create-only and each replacement and retirement is version-fenced', async () => {
  const { run, writes, verifyOwner } = fixture();
  await expect(run()).resolves.toMatchObject({ indexed: 2, retired: 1 });
  expect(verifyOwner).toHaveBeenCalledTimes(2);
  expect(writes[0][0]).toEqual({ index: { _id: docs[0].doc_id, if_seq_no: 41, if_primary_term: 2 } });
  expect(writes[0][2]).toEqual({ create: { _id: docs[1].doc_id } });
  expect(writes[1]).toEqual([{ index: { _id: retired, if_seq_no: 41, if_primary_term: 2 } },
    { doc_id: retired, publish_state: 'retired', source_refs: [] }]);
});

test.each([
  rows => rows.pop(), rows => rows.reverse(), rows => { rows[0].error = {}; },
  rows => { rows[0]._primary_term = 0; }, rows => { rows[0]._seq_no = null; },
  rows => { rows[0]._source.source_refs = ['other:unknown']; },
  rows => { rows[0]._index = 'different'; },
  rows => { rows[0]._source.source_refs = ['shop:one', 'shop:one']; },
  rows => { rows[0]._source.publish_state = 'retired'; },
])('uncertain or out-of-scope prior state refuses the entire write', async changeRead => {
  const { run, writes } = fixture({ changeRead });
  await expect(run()).rejects.toThrow(/incomplete/);
  expect(writes).toHaveLength(0);
});

test.each([
  body => { body.errors = true; }, body => body.items.pop(), body => body.items.reverse(),
  body => { body.items[0].index.status = 409; }, body => { body.items[1].create._shards.failed = 1; },
  body => { body.items[0].index._id = 'other'; },
  body => { body.items[0].index._primary_term = 1; },
  body => { body.items[0].index._seq_no = 41; },
  body => { body.items[0].index._shards.successful = '1'; },
  body => { body.error = {}; },
])('no prior document is retired on ambiguous or partial success', async changeReceipt => {
  const { run, writes } = fixture({ changeReceipt });
  await expect(run()).rejects.toThrow(/incomplete/);
  expect(writes).toHaveLength(1);
});

test('an expired owner cannot retire a document after earlier writes', async () => {
  const { run, verifyOwner, writes } = fixture();
  verifyOwner.mockResolvedValueOnce().mockRejectedValueOnce(new Error('lease expired'));
  await expect(run()).rejects.toThrow('lease expired');
  expect(writes).toHaveLength(1);
});

test('transport errors never leak a URL, payload or credential', async () => {
  const { run, httpClient } = fixture();
  httpClient.post.mockRejectedValueOnce(new Error('never-logged'));
  await expect(run()).rejects.toThrow(/^Search publication transport failed$/);
});

test.each([false, true])('check exact claim identity, not just the count, finish=%s', async finish => {
  const run = jest.fn(async () => ({ rows: [{ job_id: 'x' }, { job_id: 'x' }] }));
  await expect(verifyClaim({ jobIds: ['x', 'y'], workerId: 'caller' }, run, finish)).rejects.toThrow(/claim/);
  expect(run.mock.calls[0][0]).toMatch(/lease_until > clock_timestamp\(\)/);
});

test('disabled drain does no database work', async () => {
  const saved = process.env.COMMERCE_INDEX_SEARCH_PUBLICATION_APPLY;
  const acquire = jest.fn();
  try {
    delete process.env.COMMERCE_INDEX_SEARCH_PUBLICATION_APPLY;
    await expect(main([], { acquire })).rejects.toThrow(/APPLY/);
    expect(acquire).not.toHaveBeenCalled();
  } finally {
    if (saved !== undefined) process.env.COMMERCE_INDEX_SEARCH_PUBLICATION_APPLY = saved;
  }
});

describe('dedicated publication transport and credential', () => {
  const valid = {
    CATALOG_SERVING_INDEX_DRAIN_ONLY: '1',
    CATALOG_SERVING_INDEX_NAME: 'private_catalog_4',
    CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'https://writer.invalid:9443',
    CATALOG_SERVING_INDEX_WRITER_API_KEY: 'writer-fixture-key',
  };

  test('only the dedicated configuration is selected', () => {
    const read = { CATALOG_SERVING_INDEX_BASE_URL: 'https://reader.invalid', CATALOG_SERVING_API_KEY: 'reader-fixture' };
    expect(writerConfig({ ...valid, ...read })).toEqual({
      base_url: valid.CATALOG_SERVING_INDEX_WRITER_BASE_URL, api_key: valid.CATALOG_SERVING_INDEX_WRITER_API_KEY,
      index_name: valid.CATALOG_SERVING_INDEX_NAME,
    });
    expect(() => writerConfig({ ...read, CATALOG_SERVING_INDEX_DRAIN_ONLY: '1', CATALOG_SERVING_INDEX_NAME: 'test' }))
      .toThrow(/exclusive HTTPS/);
  });

  test.each([
    { CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'http://writer.invalid' },
    { CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'https://foo:pass@writer.invalid' },
    { CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'https://writer.invalid/nested' },
    { CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'https://writer.invalid?secret=q' },
    { CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'https://writer.invalid#path' },
    { CATALOG_SERVING_INDEX_WRITER_BASE_URL: 'not-a-url' },
    { CATALOG_SERVING_INDEX_DRAIN_ONLY: 'true' },
    { CATALOG_SERVING_INDEX_NAME: 'alias,*' },
    { CATALOG_SERVING_INDEX_NAME: 'catalog/default' },
    { CATALOG_SERVING_INDEX_API_KEY: valid.CATALOG_SERVING_INDEX_WRITER_API_KEY },
    { CATALOG_SERVING_API_KEY: valid.CATALOG_SERVING_INDEX_WRITER_API_KEY },
    { CATALOG_SERVING_BASE_URL: valid.CATALOG_SERVING_INDEX_WRITER_BASE_URL + '/read' },
    { CATALOG_SERVING_INDEX_BASE_URL: valid.CATALOG_SERVING_INDEX_WRITER_BASE_URL },
    { CATALOG_SERVING_INDEX_WRITER_API_KEY: '' },
    { CATALOG_SERVING_INDEX_WRITER_API_KEY: 'credential\nextra' },
  ])('invalid or shared destination or key fails before a claim %#', overrides => {
    expect(() => writerConfig({ ...valid, ...overrides })).toThrow(/exclusive HTTPS/);
  });
});
