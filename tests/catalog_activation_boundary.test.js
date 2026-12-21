jest.mock('../src/db', () => ({
  query: jest.fn(), withClient: jest.fn(), queryWithBudget: jest.fn(), remainingDbDeadlineMs: jest.fn(),
}));
const db = require('../src/db');
const { projectSearchTransportProduct, queryBeautyExternalSeedRowsWithTimeout } = require('../src/server')._debug;

const key = 'MCP_GENERAL_CATALOG_SEARCH_ENABLED';
const prior = process.env[key];
afterEach(() => {
  if (prior === undefined) delete process.env[key];
  else process.env[key] = prior;
  jest.clearAllMocks();
});

test('the search transport preserves only intact seller evidence on the enabled route', () => {
  const snapshot_id = 'b'.repeat(64);
  const row = { product_id:'product', title:'Top', snapshot_id, variant_count:1,
    variants:[{ variant_id:'v', snapshot_id, variant_attributes:{selected_options:[{name:'Size',value:'L'}]} }] };
  process.env[key]='0';
  expect(projectSearchTransportProduct(row).snapshot_id).toBeUndefined();
  process.env[key]='1';
  const out = projectSearchTransportProduct(row);
  expect(out.variant_count).toBe(1);
  expect(out.variants[0].snapshot_id).toBe(snapshot_id);
  expect(out.variants[0].selected_options).toEqual([{name:'Size',value:'L'}]);
  expect(projectSearchTransportProduct({...row,variant_count:2}).snapshot_id).toBeUndefined();
});

test('the shop option list reaches a served row only on the enabled route, and never as the raw block', () => {
  const { every_combination: product } = require('./fixtures/search_listed_options_v2.json');
  const { listed_options: listed, ...plain } = product;
  process.env[key]='0';
  expect(projectSearchTransportProduct(product)).toEqual(projectSearchTransportProduct(plain));
  process.env[key]='1';
  const out = projectSearchTransportProduct(product);
  expect(out.variants[1].selected_options).toEqual([{name:'Color',value:'Black'},{name:'Size',value:'M'}]);
  expect(JSON.stringify(out)).not.toContain('listed_options');
  expect(out.variant_count).toBeUndefined();
  expect(out.snapshot_id).toBeUndefined();
});

test('a capped card keeps the variant the buyer named, and its price, in the last place', () => {
  const { over_the_display_cap: product } = require('./fixtures/search_listed_options_v2.json');
  const query = 'Harbor Tee Shade 13 M', named = '41000000000026';
  const ids = out => out.variants.map(v => v.variant_id);
  const offerIds = out => out.offers.map(o => o.variant_id);
  const first = product.variants.slice(0, 8).map(v => v.variant_id);
  process.env[key]='0';
  expect(ids(projectSearchTransportProduct(product, null, query))).toEqual(first);
  process.env[key]='1';
  const out = projectSearchTransportProduct(product, null, query);
  expect(ids(out)).toEqual([...first.slice(0, 7), named]);
  expect(out.variants[7].selected_options).toEqual([{name:'Color',value:'Shade 13'},{name:'Size',value:'M'}]);
  expect(offerIds(out)).toEqual([...product.offers.slice(0, 2).map(o => o.variant_id), named]);
  expect(out.offers[2].price).toBe('24.0');
  expect(out.variants_count).toBe(30);
  // No query, no named variant, or one already on the card: the first 8, as before.
  for (const q of ['', 'Harbor Tee', 'Harbor Tee Shade 13', 'Harbor Tee Shade 02 M']) {
    expect(ids(projectSearchTransportProduct(product, null, q))).toEqual(first);
  }
  // A complete set of rows names one too, and the card still says rows are missing.
  const snapshot_id = 'c'.repeat(64);
  const rows = Array.from({ length: 10 }, (_, i) => ({ variant_id: 'v' + i, snapshot_id,
    variant_attributes: { selected_options: [{ name: 'Size', value: String(30 + i) }] } }));
  const counted = projectSearchTransportProduct({ product_id: 'p', title: 'Jeans', snapshot_id, variant_count: 10,
    variants: rows }, null, 'Jeans 39');
  expect(ids(counted)).toEqual(['v0','v1','v2','v3','v4','v5','v6','v9']);
  expect(counted.variants_incomplete).toBe(true);
  expect(counted.snapshot_id).toBeUndefined();
  // Without a complete set or the shop's list, nothing is named, whatever one row says.
  const uncounted = { product_id: 'p', title: 'Jeans', variants: rows.map(({ snapshot_id, ...v }) => v) };
  expect(ids(projectSearchTransportProduct(uncounted, null, 'Jeans 39'))).toEqual(ids({ variants: rows.slice(0, 8) }));
});

test('under a live deadline the seed read bounds pool acquisition and query together', async () => {
  db.remainingDbDeadlineMs.mockReturnValue(800);
  db.queryWithBudget.mockResolvedValue({rows:[]});
  db.withClient.mockResolvedValue({rows:[]});
  process.env[key]='1';
  await queryBeautyExternalSeedRowsWithTimeout('SELECT 1', [], 1200);
  expect(db.queryWithBudget).toHaveBeenCalledWith('SELECT 1',[],{timeoutMs:1200});
  expect(db.withClient).not.toHaveBeenCalled();
  db.remainingDbDeadlineMs.mockReturnValue(null);
  await queryBeautyExternalSeedRowsWithTimeout('SELECT 1', [], 1200);
  db.remainingDbDeadlineMs.mockReturnValue(500);
  process.env[key]='0';
  await queryBeautyExternalSeedRowsWithTimeout('SELECT 1', [], 1200);
  expect(db.withClient).toHaveBeenCalledTimes(2);
  expect(db.queryWithBudget).toHaveBeenCalledTimes(1);
});
