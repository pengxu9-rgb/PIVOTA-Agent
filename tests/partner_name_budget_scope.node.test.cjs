'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const agent = 'agent_1a1a1a1a';
const mod = import('../mcp-server/src/partnerNameSearchSurface.js');
const queryArgs = query => ({ query, market: 'US', currency: 'USD' });

const measurements = [
  'K18 Hair Mask 50 ml', 'powder no. 32', 'camera ZQX-523', '21 inch suitcase',
  'coffee pods 12-pack', '2 x 1 TB SSD', '2-in-1 shampoo', '15% vitamin C 30ml',
  'set of 4 bowls', '3CE lip tint', 'socks for 6-8 years', '5-10 minute mask',
  '保温杯 450毫升', '4支装中性笔', '22吋登機箱', '３件組壓縮袋',
  'タオル ４枚入り', 'アダプター 65W', '12個セット', '円形ミラー 30cm',
  '돼지코 3개입', '기내용 캐리어 20인치', '원형 거울 15cm', '12 원예용 도구', '50 원단 샘플',
  '기내용 가방 20kg 미만', '컵 3개 이하', '28인치 이상 캐리어', '보조 배터리 5000mAh 이하', '보조 배터리 10000mAh',
];
const budgets = [
  'camera under $50', 'phone 1TB under 400', 'between 20 and 30', 'SPF 50 max 30', '32 oz $10',
  'battery 5000mAh price cap 40', 'gel 12 pack, priced at 25', 'backpack 45 USD',
  '3cm spool under $0.50', 'camera below 4', 'mouse max 3', 'USB cables < 2', 'shoe < $5',
  '100元以内', '預算 450 的手袋', '３件組 ２０塊錢', '耳机 3 个 价格 150', '1000台幣以下',
  'タオル4枚入り 予算５０００', 'スーツケース 2万円まで', 'カメラ 3000円以下',
  '보조 배터리 10000mAh 2만 원 이하', '노트북 ₩850,000', '우산 KRW 30000',
  '보습제 3만 원짜리', '가방 예산 20000', '화장품 30000원', '화장품 3만원이하',
  '우산 3만 이하', '가방 2만5천 미만', '헤드폰 30000이내', '20인치 가방 4만이상', '화장품 ５만 초과', 'case under €20', 'tool 50 CAD',
];
for (const marker of [false, true]) {
  for (const general of [false, true]) {
    test(`numeric and monetary routing when marker=${marker}, general=${general}`, async (t) => {
      const { isUnscopedSearchArgs } = await mod;
      for (const [key, flag] of Object.entries({
        SEARCH_BUDGET_REQUIRE_MARKER: marker, MCP_GENERAL_CATALOG_SEARCH_ENABLED: general,
      })) {
        const original = process.env[key];
        t.after(() => {
          if (original === undefined) delete process.env[key]; else process.env[key] = original;
        });
        process.env[key] = flag ? '1' : '0';
      }
      for (const text of measurements) assert.equal(isUnscopedSearchArgs(queryArgs(text)), true, text);
      for (const text of budgets) assert.equal(isUnscopedSearchArgs(queryArgs(text)), false, text);
    });
  }
}

function mount(wrap, mode, ctx = { auth_mode: 'api_key', agent_id: agent }) {
  const calls = [];
  const inner = { tools: [], async callTool(_name, args) {
    calls.push(['inner', args]); return { status: 'success', products: [], empty_reason: 'no_match' };
  } };
  const surface = wrap(inner, {
    env: { [`NAME_SEARCH_${mode}_AGENT_IDS`]: agent }, invokeContext: () => ctx,
    async searchByName(args) {
      calls.push(['name', args]); return { status: 'success', products: [{ product_id: 'example' }] };
    },
  });
  return { run: args => surface.callTool('search_catalog', args), calls };
}

for (const mode of ['PRIMARY', 'EMPTY_FALLBACK']) {
  test(`${mode} preserves explicit budget, typed scope and privacy before local reads`, async () => {
    const { partnerNameSearchSurface } = await mod;
    for (const args of [
      queryArgs('camera under $45'), queryArgs('brushes 2개입 15000원'),
      { ...queryArgs('camera 24MP'), store_domain: 'demo.example' },
      { ...queryArgs('camera 24MP'), currency: 'EUR' },
      { ...queryArgs('camera 24MP'), brand: 'Demo' },
    ]) {
      const { run, calls } = mount(partnerNameSearchSurface, mode);
      await run(args);
      assert.deepEqual(calls, [['inner', args]], args.query);
    }
    const { run, calls } = mount(partnerNameSearchSurface, mode);
    const invalid = await run({ ...queryArgs('camera 24MP'), price_max: '40' });
    assert.equal(invalid.success, false);
    const denied = await run(queryArgs('charger, passenger: Alice Example'));
    assert.equal(denied.success, false);
    assert.equal(calls.length, 0);
  });

  test(`${mode} preserves typed price bounds and sends the original measurement`, async () => {
    const { partnerNameSearchSurface } = await mod;
    const { run, calls } = mount(partnerNameSearchSurface, mode);
    const args = { ...queryArgs('camera 24MP'), price_min: 12, price_max: 150 };
    await run(args);
    assert.deepEqual(calls.map(([lane]) => lane), mode === 'PRIMARY' ? ['name'] : ['inner','name']);
    assert.equal(calls.at(-1)[1].query, args.query);
    assert.equal(calls.at(-1)[1].price_min, 12);
    assert.equal(calls.at(-1)[1].price_max, 150);
  });
}

test('unenrolled or degraded callers still delegate untouched', async () => {
  const { partnerNameSearchSurface } = await mod;
  for (const ctx of [{ auth_mode: 'api_key', agent_id: 'agent_22222222' },
    { auth_mode: 'api_key', agent_id: agent, auth_degraded: true }]) {
    const { run, calls } = mount(partnerNameSearchSurface, 'PRIMARY', ctx);
    const args = queryArgs('camera 24MP');
    await run(args);
    assert.deepEqual(calls, [['inner', args]]);
  }
});
