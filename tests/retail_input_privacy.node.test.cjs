'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { privateRetailArgs, projectRetailConstraints } = require('../src/services/retailInputPrivacy');
const { prepareShopifyQuery } = require('../src/services/catalogSearchQuery');
const { createShopifyGlobalCatalogLane } = require('../src/services/shopifyGlobalCatalogLane');

// Never emit the synthetic contact in the test title. Verify at the real
// shared cache key builder as well as the requests that could reach it.
const privateInputs = [
  ...[',', '、', ' / ', '／', '·', '：', '. ', ' ', '\n', '-', ''].flatMap(sep =>
    ['tavi relmont', 'Tavi Relmont'].map(name => ['行李箱', name, '24寸'].join(sep))),
  'socks for zed example', 'ticket holder zed example', 'ticket holder for zed example',
  'socks for tavi relmont', 'shirt, tavi relmont', '行李箱 for tavi relmont',
  '行李箱 李明', '24寸行李箱李明', '李明行李箱', '28英寸行李箱 张小明',
  ...['contact on booking', 'booked under', 'name on reservation', 'reservation under',
    'pickup person', 'card owner', 'billing person', 'passenger one', 'name on ticket',
    'collector', '乗客名', '搭乗客名', '승객명', '탑승객명', '투숙객명', 'pass holder', 'voucher holder',
    'name printed on ticket', 'name on airline ticket', 'booking made under', 'name associated with reservation',
    'booking holder', 'ticket holder', 'reservation holder', 'passenger details', 'name for pickup',
    'person picking up', 'name on order', 'ticket issued to']
    .map(label => 'socks, ' + label + ': zed example'),
  // Preserve the assignment punctuation and free-form wording of each field.
  ...[
    'booking holder is zed example', 'ticket holder is zed example', 'reservation holder is zed example',
    'booking holder - zed example', 'ticket holder=zed example', 'ticket holder, zed example',
    'this ticket belongs to zed example', 'hotel booked in the name of zed example',
    'order placed in the name of zed example', 'order holder: zed example', 'booked for zed example',
    'name on the order: zed example', 'recipient of goods: zed example', 'travelling under the name zed example',
    'boarding pass in the name of zed example', 'ticket in the name of zed example', 'pick up by zed example',
    'to be picked up by zed example', 'pick-up by zed example', 'collecting on behalf of zed example',
    'signed for by zed example', 'delivery accepted by zed example', 'delivered by zed example',
    'addressed to zed example', 'guest of record: zed example', 'child passenger: zed example', '乘客姓名：zed example',
    '预订人：zed example', '取件人：zed example', '予約者名：zed example', '搭乗者氏名：zed example', '受取人：zed example',
    '예약자명: zed example', '탑승자명: zed example', '수령인: zed example',
  ].map(field => 'socks, ' + field),
  'G. Sullivan shirt', 'socks Frederic B.', 'Yvette Leroux', 'Chloe Dubois socks', 'socks flight code QX1',
  'socks Rachel Adams', 'Rachel Adams socks', 'Avery Example yoga mat', 'yoga mat Avery Example',
  '王小明 瑜伽垫', 'リップ 黒川雅子', '黒川雅子 リップ', '김민수 요가 매트',
  'socks AC12', 'socks 6E33', 'socks ai123', 'socks XUEYAI pink', 'XUEYAI socks',
  'yoga mat Jane Doe', 'alex smith shampoo', 'yoga mat, Valtia Forre', 'yoga mat Maria Garcia',
  'yoga mat A\u200blice Smith', 'tint Jane', 'YOGA MAT JOHN SMITH',
  '瑜伽垫 王小明', '瑜伽墊 張小明', 'ヨガマット 山田太郎', 'ヨガマット 佐藤花子',
  '요가 매트 김민수', '매트 홍길동'.normalize('NFD'), '매트 박지민',
  'mat a.person＠example.test', 'mat marie (at) example (dot) com',
  'mat +1 415 555 0100', 'mat ０１０-１２３４-５６７８', 'mat x%40example.org',
  'mat UA 521', 'mat JL-734', 'mat ＡＡ１０５', 'mat DL12', 'mat SQ900',
  'mat PNR 1234', 'mat QWERTY', 'mat P9ESZ2', 'mat zx2m7p',
  '28in suitcase + JFK T4 pickup', 'mat JFK_T4', 'mat 2027-01-11T19:31:00-05:00',
  'mat '.repeat(49) + 'John Smith', 'mat '.repeat(49) + 'PNR ABC123',
];
for (const [i, query] of privateInputs.entries()) {
  test('retail privacy before cache and supplier work ' + i, async () => {
    const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
    const { createCommerceToolSurface, commerceToolParamsKey } = await import('../mcp-server/src/commerceToolSurface.js');
    const { createPublicReadToolSurface } = await import('../mcp-server/src/publicReadToolSurface.js');
    const calls = [];
    const logs = [];
    const log = { info(...a) { logs.push(a); }, warn(...a) { logs.push(a); } };
    const execute = async (...a) => { calls.push(a); return { products: [] }; };
    const remote = createRemoteMcpAdapter({ tools: [], callTool: execute }, { allowUnauthenticated: true });
    for (const [name, args] of [
      ['search_catalog', { query }],
      ['search_catalog', { catalog: { query } }],
      ['recommend_products', { need: query }],
      ['recommend_products', { need: 'serum', constraints: { avoid: [query] } }],
    ]) {
      const out = await remote.handleJsonRpc({ body: {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
      } });
      assert.equal(out.headers['cache-control'], 'private, no-store');
      assert.equal(out.body.result.isError, true);
      assert.ok(!JSON.stringify(out.body).includes(query));
    }
    assert.throws(() => commerceToolParamsKey('search_catalog', { query }), /product details/i);
    for (const make of [createCommerceToolSurface, createPublicReadToolSurface]) {
      await assert.rejects(make({ execute }, { log }).callTool('search_catalog', { query }), /product details/i);
    }
    assert.equal(calls.length, 0);
    assert.equal(logs.length, 0);
  });
}

test('synthetic name and itinerary cases never schedule a shadow search or reserve a live budget', async () => {
  let scheduled = 0;
  const env = { SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1' };
  const lane = createShopifyGlobalCatalogLane({ env, schedule() { scheduled++; } });
  for (const query of privateInputs) {
    const safe = prepareShopifyQuery(query);
    // The legacy shadow interface may strip an entire phone or email token.
    // These transports must only ever see the remaining product request.
    if (safe?.redactions) {
      assert.equal(safe.text, 'mat');
      continue;
    }
    assert.equal(safe, null);
    assert.equal(lane.observe({ tool: 'search_catalog', query }).reason, 'query_sensitive');
    assert.equal((await lane.searchForLiveLane({ query, country: 'US' })).sent, false);
  }
  assert.equal(scheduled, 0);
});

test('retail adapters project product-only fields and reject unsupported travel constraints', async () => {
  const { createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  const trip = { pickup_local_datetime: '2027-05-01T10:00', passenger_count: 4, luggage_count: 3 };
  for (const args of [{ ...trip, query: 'case' }, { catalog: { query: 'case', context: { trip } } },
    { query: 'mat', filters: { luggageCount: 3 } }, { query: 'mat', price_min: { hidden: trip } }]) {
    assert.equal(privateRetailArgs('search_catalog', args), true);
  }
  for (const args of [{ ...trip, need: 'serum' }, { need: 'serum', constraints: { trip } },
    { need: 'serum', constraints: { avoid: [trip] } }, { need: 'serum', constraints: { itinerary: 'other' } }]) {
    assert.equal(privateRetailArgs('recommend_products', args), true);
  }
  const source = { price_max: 40, avoid: ['fragrance'], skin_type: 'sensitive' };
  const projected = projectRetailConstraints(source);
  assert.deepEqual(projected, source);
  assert.notEqual(projected.avoid, source.avoid);
  const bodies = [];
  const shop = createHostShopifyCatalogClient({ env: {}, profileUrl: 'https://agent.example/profile',
    fetchImpl: async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return Response.json({ result: { structuredContent: { ucp: { status: 'success' }, products: [] } } });
    },
  });
  const request = { ...trip, market: 'US', currency: 'USD', price: { ...trip, max: 4000 } };
  await shop.search({ ...request, query: 'case' });
  assert.deepEqual(bodies[0].params.arguments.catalog, {
    query: 'case', pagination: { limit: 5 },
    filters: { price: { max: 4000 }, ships_to: { country: 'US' } },
    context: { address_country: 'US', currency: 'USD' },
  });
  for (const query of privateInputs) assert.throws(() => shop.search({ ...request, query }), /valid Shopify/);
  assert.equal(bodies.length, 1);
});

test('retail words and model numbers remain usable', () => {
  for (const query of ['credit card holder', 'carry on 22 inch', 'nylon XL 120 denier', 'Anker 737 power bank 24000mAh',
    'Logitech MX Master 3S mouse', 'Canon EOS R50', 'Sony WH-1000XM5', 'Shure SM58 vocal microphone',
    'e.l.f. Power Grip Primer', 'Merilune Serum', 'Supergoop! Unseen Sunscreen SPF 50 1.7 fl oz',
    '2m HDMI高清线', '帶蓋陶瓷咖啡杯', '軟式キャリーケース', '돼지코', '손상모 복구 샴푸']) {
    assert.equal(privateRetailArgs('search_catalog', { query }), false, query);
    assert.equal(prepareShopifyQuery(query).text, query);
  }
});

const privateRoutes = [
  { market: 'alex@test.example' }, { market: 'JFK_T4' }, { merchant_id: '415-555-0100' },
  { market: { address: '42 Example Avenue' } }, { currency: 'JFK_T4' }, { category: ['socks', 'Rachel Adams'] },
  { context: { address: '42 Example Avenue' } }, { filters: { categories: ['socks', 'Rachel Adams'] } },
  { catalog: { context: { address_country: 'JFK_T4' } } }, { catalog: { context: { currency: 'alex@test.example' } } },
  { catalog: { filters: { price: { min: '415-555-0100' } } } },
  { catalog: { filters: { categories: ['socks Rachel Adams'] } } },
  { catalog: { filters: { hidden: { passenger_count: 3 } } } },
];
for (const [i, fields] of privateRoutes.entries()) {
  test('routing and filter inputs cannot enter cache keys, logs or a shared budget ' + i, async () => {
    const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
    const { createCommerceToolSurface, commerceToolParamsKey } = await import('../mcp-server/src/commerceToolSurface.js');
    const { createPublicReadToolSurface } = await import('../mcp-server/src/publicReadToolSurface.js');
    const args = fields.catalog ? { catalog: { query: 'socks', ...fields.catalog } } : { query: 'socks', ...fields };
    const logs = [];
    const log = { info(...a) { logs.push(a); }, warn(...a) { logs.push(a); } };
    let reads = 0;
    const execute = async () => { reads++; return { products: [] }; };
    const remote = createRemoteMcpAdapter({ tools: [], callTool: execute }, { allowUnauthenticated: true });
    const out = await remote.handleJsonRpc({ body: {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: args },
    } });
    assert.equal(out.headers['cache-control'], 'private, no-store');
    assert.equal(out.body.result.isError, true);
    assert.doesNotMatch(JSON.stringify(out.body), /Rachel|415-|alex@|JFK_|Example Avenue/);
    assert.throws(() => commerceToolParamsKey('search_catalog', args), /product details/i);
    for (const make of [createCommerceToolSurface, createPublicReadToolSurface]) {
      await assert.rejects(make({ execute }, { log }).callTool('search_catalog', args), /product details|country/i);
    }
    assert.equal(reads, 0);
    assert.deepEqual(logs, []);
  });
}

test('real remote wrapper vetoes private fields before either supplier or shared budget, with positive control', async () => {
  const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
  const { createGlobalCatalogServe, globalCatalogServeSurface } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const id = 'agent_0123456789abcdef';
  const seen = { budget: 0, supplier: 0, primary: 0, logs: [] };
  const serve = createGlobalCatalogServe({
    env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: id, SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED: '1' },
    log: { info(fields) { seen.logs.push(fields); }, warn(fields) { seen.logs.push(fields); } },
    sharedBudget: { async reserve() { seen.budget++; return true; }, isOpen: () => false, recordSuccess() {} },
    async search() { seen.supplier++; return []; },
  });
  const surface = globalCatalogServeSurface({
    tools: [], async callTool() { seen.primary++; return { success: true, status: 'success', products: [] }; },
  }, { serve, dialect: 'mcp', invokeContext: () => ({ auth_mode: 'api_key', agent_id: id }), isSynthetic: () => false });
  const remote = createRemoteMcpAdapter(surface, { allowUnauthenticated: true });
  const run = args => remote.handleJsonRpc({ body: {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: args },
  } });
  for (const query of privateInputs) await run({ query, market: 'US' });
  for (const fields of privateRoutes) await run({ query: 'socks', ...fields });
  assert.deepEqual(seen, { budget: 0, supplier: 0, primary: 0, logs: [] });
  const products = [
    'cotton socks', 'credit card holder', 'ticket holder', 'boarding pass holder', 'leather ticket holder',
    'custom name necklace', 'passenger side mirror', 'pickup truck floor mats', 'name tag holder',
    'business card holder',
    '行李箱', '24寸行李箱', '28英寸行李箱', 'ticket holder for car dashboard', 'sunscreen for oily skin',
  ];
  for (const [i, query] of products.entries()) {
    await run({ query, market: 'US' });
    assert.equal(seen.budget, i + 1, query);
    assert.equal(seen.supplier, i + 1, query);
    assert.equal(seen.primary, i + 1, query);
  }
});

test('UCP removes optional context and nested extension fields before discovery wrappers', async () => {
  const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
  const calls = [];
  const remote = createRemoteMcpAdapter({ tools: [], async callTool(name, args) { calls.push(args); return { products: [] }; } },
    { allowUnauthenticated: true });
  const catalog = {
    query: 'socks', context: { currency: 'USD', address_country: 'US', address_region: 'NY', postal_code: '10282' },
    signals: { other: 'extension' }, pagination: { limit: 4, extra: 'ignore' },
    filters: { categories: ['clothing'], available: true, price: { min: 2, max: 5, unknown: 'ignore' } },
  };
  await remote.handleJsonRpc({ body: {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { catalog } },
  } });
  assert.deepEqual(calls, [{ catalog: {
    query: 'socks', context: { currency: 'USD', address_country: 'US' }, pagination: { limit: 4 },
    filters: { categories: ['clothing'], available: true, price: { min: 2, max: 5 } },
  } }]);
});

test('ambiguous title casing keeps the HTTP response private even on a valid product search', async () => {
  const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
  let reads = 0;
  const adapter = createRemoteMcpAdapter({ tools: [], async callTool() {
    reads++;
    return { products: [] };
  } }, { allowUnauthenticated: true });
  const out = await adapter.handleJsonRpc({ body: {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'search_catalog', arguments: { query: 'Repair Shampoo' } },
  } });
  assert.equal(reads, 1);
  assert.equal(out.headers['cache-control'], 'private, no-store');
});

test('malformed market replies stay local and a mixed private query still gets a refusal', async () => {
  const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
  let reads = 0;
  const remote = createRemoteMcpAdapter({ tools: [], async callTool() { reads++; return {}; } },
    { allowUnauthenticated: true });
  for (const [args, expected] of [
    [{ query: 'socks', market: 'US, DE' }, 'buyer_market_has_no_pricing_currency'],
    [{ query: 'socks, name on ticket: zed example', market: 'SG,USA' }, 'INVALID_ARGUMENTS'],
    [{ catalog: { query: 'socks', context: { address_country: ['private'] } } }, 'ucp_country_string_required'],
    [{ catalog: { query: 'socks', context: { address_country: 'private@example.org' } } }, 'ucp_market_invalid'],
  ]) {
    const response = await remote.handleJsonRpc({ body: { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'search_catalog', arguments: args } } });
    assert.equal(response.headers['cache-control'], 'private, no-store');
    const result = JSON.stringify(response.body.result);
    assert.match(result, new RegExp(expected));
    assert.doesNotMatch(result, /zed|private@example|SG,USA|US, DE/);
  }
  assert.equal(reads, 0);
});
