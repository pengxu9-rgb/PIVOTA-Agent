'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createShopifyGlobalCatalogLane } = require('../src/services/shopifyGlobalCatalogLane');
const { hasSensitiveCatalogText, prepareShopifyQuery } = require('../src/services/catalogSearchQuery');
const { rankFixture } = require('./_support/hostedRankScope.cjs');

const privateInputs = [
  'mat senderName: Jane Doe', 'mat shipper: Jane Doe', 'mat traveller name Jane Doe',
  'mat sender is Jane Doe', 'mat shipper’s name Jane Doe',
  'mat "ＳＥＮＤＥＲ＿ＣＯＮＴＡＣＴ"="Jane Doe"', 'mat traveller: Jane Doe',
  'mat delivery instructions: Leave with Jane Doe', 'mat deliveryNotes=Jane Doe',
  'mat please hand the package to Jane Doe', 'mat leave with Jane Doe',
  'mat '.repeat(48) + 'Jane Doe sender_name',
  '瑜伽垫 寄件人：小王', '瑜伽垫 发件人：小王', '瑜伽墊 發 件 人：小王',
  '瑜伽垫 下单人：小王', '瑜伽墊 配送備註：小王',
  'ヨガマット 送り主：山田', 'ヨガマット ご依頼主：山田', 'ヨガマット 注文者：山田',
  'ヨガマット 配達指示：山田', '요가 매트 보내는 분: 김가상', '요가 매트 발송인: 김가상',
  '요가 매트 주문하신 분: 김가상', '요가 매트 배송 요청: 김가상'.normalize('NFD'),
  'mat attention Jane Doe', 'mat Sold To: Jane Doe', 'mat Account Holder: Jane Doe', 'mat Ordered By: Jane Doe',
  'mat ship this order to Jane Doe', 'mat deliver my order to Jane Doe',
  'mat send the whole package to Jane Doe', 'mat purchased_by: Jane Doe',
  'mat invoice to Jane Doe', 'mat Sent By Jane Doe', 'mat "traveler": "Jane Doe"',
  'ship to shore radio Sold To: Jane Doe', 'credit card holder, attention: Jane Doe',
  'mat '.repeat(48) + 'Jane Doe purchased by',
  'mat Attention: Jane Doe', 'mat shipping: Jane Doe', 'mat Billed To: Jane Doe',
  'mat c/o Jane Doe', 'mat, "account_name": "Jane Doe"', 'mat, buyer_name=Jane Doe',
  'mat, order for: Jane Doe', 'mat customer: Jane Doe', 'mat consignee: Jane Doe',
  'mat name — Jane Doe', 'mat delivery to Jane Doe', 'mat please ship these to Jane Doe',
  'mat send them to Jane Doe', 'mat shipping for Jane Doe',
  'mat '.repeat(45) + 'Jane Doe ' + 'mat '.repeat(4) + 'Delivery To',
  '瑜伽垫 收件方：小王', '瑜伽垫 請寄給小王', 'ヨガマット 宛名：山田',
  '요가 매트 받으시는 분: 김가상', '요가 매트 받는이 김가상',
  'cardholder wallet for women buyer_name: Jane Doe', 'cardholder wallet Jane Doe',

  'mat Bill To: Jane Doe', 'mat Ship-To: Jane Doe', 'mat Attn: Jane Doe',
  'mat, "name": "Jane Doe"', 'mat ‘contact’ = Jane Doe', 'mat, contact is Jane Doe',
  'mat, card holder is Jane Doe', 'mat: please ship this to Jane Doe',
  'mat please send this to Jane Doe', 'mat ＢＩＬＬ＿ＴＯ＝Jane Doe', 'mat ship\u200b-to Jane Doe',
  '瑜伽垫 收件者：小王', 'ヨガマット 受取者：山田', '요가 매트 수취자: 김가상',
  'mat '.repeat(48) + 'Jane Doe Bill To', 'mat '.repeat(47) + 'Jane Doe please ship this to',
  'cardholder wallet, contact is Jane Doe', 'cardholder with zipper Attn: Jane Doe',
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
  'name tag', 'gift cards', 'insulated shipper boxes', 'traveller backpack',
  'wireless sender receiver', 'delivery bags', 'shipping tape', 'leave in conditioner',
  'left to right reading cards',
  'credit card holder', 'credit card holder wallet', 'attention training cards', 'ship to shore radio',
  'leather cardholder for women', 'slim cardholder RFID', 'cardholder for men',
  'leather cardholder wallet for women', 'leather cardholder black', 'leather cardholder slim wallet',
  'Bill Thompson hat', 'custom name tag', 'shipping labels',
  'cardholder wallet', 'leather cardholder with zipper', 'contact lens case', 'leather card holder with zip', 'card holder wallet',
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
    const split = [
      ['mat Jane Doe', 'Shipper > Mats'], ['mat Jane Doe', 'Traveller > Mats'],
      ['mat Jane Doe sender', 'name / Mats'], ['mat Jane Doe', 'Delivery Instructions | Mats'],
      ['mat Jane Doe', '寄件人 > Mats'], ['mat Jane Doe', '注文者 > Mats'],
      ['mat Jane Doe', '보내는 분 > Mats'],
      ['mat Jane Doe', 'Sold To > Mats'], ['mat Jane Doe', 'Account Holder > Mats'],
      ['mat Jane Doe Ordered', 'By > Mats'], ['mat Jane Doe', 'Delivered To > Mats'],
      ['mat Jane Doe', 'Contact > Mats'], ['mat Jane Doe', 'Attention > Mats'],
      ['mat Jane Doe', 'c/o | Mats'], ['mat Jane Doe', 'Ｃｏｎｔａｃｔ / Mats'],
      ['mat Jane Doe', '收件方 > Mats'], ['mat Jane Doe', '宛名 / Mats'],
      ['mat Jane Doe', '받으시는 분 > Mats'],
      ['mat Jane Doe shipping', 'contact'], ['mat Jane Doe', 'Billing name > Mats'],
      ['mat Jane Doe', 'Ship To > Mats'], ['mat Jane Doe', 'Attn / Mats'],
      ['mat Jane Doe Bill', 'To > Mats'], ['mat Jane Doe', '收件者 | Mats'],
      ['mat Jane Doe', '受取者 > Mats'], ['mat Jane Doe', '수취자 > Mats'],
      // A parent that only the stricter hosted screen vetoes.
      ...(kind === 'hosted' ? [['mat Jane Doe', 'my name > Mats']] : []),
    ];
    for (const [query, category] of split) assert.equal(await ask(query, category), primary);
    assert.equal(calls.primary, privateInputs.length + split.length);
    assert.deepEqual(calls.sent, []);
    assert.equal(calls.quota, 0);
    assert.doesNotMatch(JSON.stringify(calls.logs), /Jane|Doe|山田|小王|김가상/);
    for (const query of safeInputs) await ask(query);
    assert.deepEqual(calls.sent, safeInputs);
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
  for (const category of ['Ship To > Mats', 'Bill To / Mats', '수취자 | Mats', 'Contact > Mats', 'Attention > Mats']) {
    assert.deepEqual(lane.observe({ tool: 'search_catalog', query: 'mat Jane Doe', category }), { reason: 'query_sensitive' });
  }
  assert.equal(scheduled, 0);
});
