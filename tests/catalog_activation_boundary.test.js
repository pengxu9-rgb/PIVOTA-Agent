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
