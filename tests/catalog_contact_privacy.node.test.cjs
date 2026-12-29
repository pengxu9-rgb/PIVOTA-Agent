'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createShopifyGlobalCatalogLane } = require('../src/services/shopifyGlobalCatalogLane');
const { hasSensitiveCatalogText, prepareShopifyQuery } = require('../src/services/catalogSearchQuery');
const { rankFixture } = require('./_support/hostedRankScope.cjs');

const privateInputs = [
  'yoga mat Shipping Contact: Jane Doe', 'yoga mat recipient name Jane Doe',
  'yoga mat billing name Jane Doe', 'yoga mat cardholder Jane Doe',
  'yoga mat recipient Jane Doe', 'yoga mat contact details Jane Doe', 'yoga mat name on card Jane Doe',
  'yoga mat card holder: Jane Doe', 'yoga mat card holder name Jane Doe', 'yoga mat card_holder Jane Doe',
  'yoga mat card_holder_name=Jane Doe', 'yoga mat customerName Jane Doe', 'yoga mat contact: Jane Doe',
  'yoga mat ＳＨＩＰＰＩＮＧ＿ＣＯＮＴＡＣＴ： Jane Doe', 'yoga mat bill\u200bing-name Jane Doe',
  '瑜伽垫 收件人张三', '瑜伽墊 收 貨 人：小王', '瑜伽垫 持卡人姓名王五', '瑜伽垫 联系人 李四',
  '瑜伽墊 聯絡人：小張', '瑜伽垫 联系方式 赵', '瑜伽垫 姓名：王五',
  'ヨガマット 受取人 田中', 'ヨガマット お届け先氏名 山田', 'ヨガマット 連 絡 先 山田',
  'ヨガマット カード名義人 田中', 'ヨガマット ご請求先のお名前 山田',
  '요가 매트 수취인 김가상', '요가 매트 받는 분 이름 홍가상', '요가 매트 카드 명의자 김가상',
  '요가 매트 배송 연락처 김가상', '요가 매트 수령인 김가상'.normalize('NFD'),
  'mat '.repeat(48) + 'Jane Doe Shipping contact', // Label starts beyond the outbound cap.
  'mat '.repeat(47) + 'Jane Doe 收件人姓名', 'mat '.repeat(48) + '山田 カード名義人',
  'mat '.repeat(48) + '김가상 카드 명의자',
];

const safeInputs = [
  'contact lens case', 'leather card holder with zip', 'card holder wallet',
  'yoga mat', 'contact lens solution', 'leather cardholder', 'RFID card holder', 'custom name necklace',
  '瑜伽垫', '隐形眼镜护理液', 'ヨガマット', 'カードケース', '요가 매트', '카드 지갑',
];

async function door(kind, enabled) {
  const { globalCatalogServeSurface, createGlobalCatalogServe } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const dialect = kind === 'ucp' ? 'ucp' : 'mcp';
  const id = 'agent_0123456789abcdef';
  const hosted = kind === 'hosted';
  const env = {
    ...rankFixture(), MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    SHOPIFY_GLOBAL_CATALOG_CATEGORY_WORDS: '1', SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED: '1',
    [hosted ? 'SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS' : 'SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS']: id,
  };
  for (const key of ['RANK', 'DISCOVERY_RANK', 'ANSWER_RANK', 'QUERY_GUIDE', 'CHINESE', 'KOREAN', 'JAPANESE']) {
    env['SHOPIFY_GLOBAL_CATALOG_HOSTED_' + key] = enabled;
  }
  const invokeContext = () => hosted
    ? { auth_mode: 'mcp_oauth', hostedAgentId: () => id, activeCatalogTesterId: () => id }
    : { auth_mode: 'api_key', agent_id: id };
  const calls = { quota: 0, primary: 0, sent: [], logs: [] };
  const serve = createGlobalCatalogServe({
    env,
    log: { info(fields) { calls.logs.push(fields); }, warn(fields) { calls.logs.push(fields); } },
    sharedBudget: { async reserve() { calls.quota++; return true; }, isOpen: () => false, recordSuccess() {} },
    async search({ query }) { calls.sent.push(query); return []; },
  });
  const primary = { products: [], success: true, status: 'success' };
  const surface = { tools: [], async callTool() { calls.primary++; return primary; } };
  const view = globalCatalogServeSurface(surface, { serve, dialect, invokeContext, isSynthetic: () => false });
  const ask = (query, category) => view.callTool('search_catalog', dialect === 'ucp'
    ? { catalog: { query, context: { address_country: 'US' }, ...(category && { filters: { categories: [category] } }) } }
    : { query, market: 'US', ...(category && { category }) });
  return { calls, ask, primary };
}

for (const [kind, enabled] of [['hosted', '0'], ['hosted', '1'], ['direct', '0'], ['ucp', '0']]) {
  test(kind + ' keeps labeled identities out of supplier calls and logs, hosted flags ' + enabled, async () => {
    const { calls, ask, primary } = await door(kind, enabled);
    for (const query of privateInputs) assert.equal(await ask(query), primary);
    assert.equal(await ask('mat Jane Doe shipping', 'contact'), primary);
    assert.equal(await ask('mat Jane Doe', 'Billing name > Mats'), primary);
    assert.equal(calls.primary, privateInputs.length + 2);
    assert.deepEqual(calls.sent, []);
    assert.equal(calls.quota, 0);
    assert.doesNotMatch(JSON.stringify(calls.logs), /Jane|Doe|山田|小王|김가상/);
    // The hosted route already withholds any "credit card" query.
    const controls = kind === 'hosted' ? safeInputs : [...safeInputs, 'credit card holder wallet'];
    for (const query of controls) await ask(query);
    assert.deepEqual(calls.sent, controls);
  });
}

test('shadow and live supplier reads veto labeled identity before admission or scheduling', async () => {
  const env = { SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow', SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1' };
  let scheduled = 0;
  const lane = createShopifyGlobalCatalogLane({ env, startJitter: () => 0, schedule() { scheduled++; } });
  for (const query of privateInputs) {
    assert.equal(hasSensitiveCatalogText(query), true);
    assert.equal(prepareShopifyQuery(query), null);
    assert.deepEqual(lane.observe({ tool: 'search_catalog', query }), { reason: 'query_sensitive' });
    assert.deepEqual(await lane.searchForLiveLane({ query, country: 'US' }), { reason: 'query_sensitive', sent: false });
  }
  assert.equal(scheduled, 0);
});
