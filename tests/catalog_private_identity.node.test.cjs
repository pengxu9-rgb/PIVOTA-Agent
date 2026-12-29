'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prepareShopifyQuery, hasSensitiveCatalogText, prepareCategoryQuery } = require('../src/services/catalogSearchQuery');
const { privateRetailArgs } = require('../src/services/retailInputPrivacy');

// Keep the synthetic contact deliberately lowercase and out of test names.
// Identifying a label must not depend on recognizing a particular name.
const labels = [
  'name printed on ticket', 'name on boarding pass', 'name on airline ticket', 'booking made under',
  'name associated with reservation', 'booking holder', 'ticket holder', 'reservation holder',
  'billed to', 'passenger contact', 'primary guest', 'passenger details', 'rider name',
  'name for pickup', 'person picking up', 'name on order', 'customer full name',
  'guest full name', 'shipping recipient', 'ticket issued to', 'delivery to', 'receiver name',
  'traveler full name', 'bookingMadeUnder', 'reservation_holder', 'TICKET_HOLDER',
  'name shown on the mobile boarding pass', 'contact registered for collection',
  'airline ticket assigned to', 'traveller alternative details', 'passenger details at check-in',
  'name on the confirmation for the outgoing train', 'guest on the account',
  'name listed on the hotel booking', 'person authorized to collect', 'boarding pass holder',
  'traveler name', 'passenger', 'passenger 1', 'guest 2', 'name of passenger',
  'contact on booking', 'booked under', 'name on reservation', 'lead guest',
  'reservation under', 'pickup person', 'emergency contact', 'card owner',
  'sender full name', 'driver name', 'consignee name', 'passenger_1_name',
  'billing person', 'name for delivery', 'passenger no. 1', 'passenger one',
  'name on ticket', 'contact_on_the_booking', 'reservedUnder', 'pick-up person',
  'cardOwner', 'billing\u200b_person', 'ｐａｓｓｅｎｇｅｒ　ｔｗｏ',
];
const privateInputs = [
  // Keep the values unrecognizable as names without the surrounding
  // relationship. Exercise descriptions, mixed scripts and machine keys.
  ...[
    'booking holder is', 'ticket holder,', 'reservationHolderIs', 'boarding_pass_holder_is',
    'ticket holder for', 'booking holder', 'these tickets belong to', 'boarding pass issued to',
    'passes assigned to', 'travelling under the name', 'boarding pass in the name of',
    'to be picked up by', 'pick-up by', 'collection by', 'collecting on behalf of',
    'signed for by', 'delivery accepted by', 'delivered by', 'will collect',
    '预订人', '預訂人', '取件人', '取貨人', '簽收人', '订票人', '预约人', '乘客姓名',
    '予約者名', '予約名義', '引き取り人', '宿泊者名', '申込者', '搭乗者氏名',
    '예약자명', '탑승자명', '예매자 성명', '탑승객 이름', '인수인', '예\u200b약 자 명',
  ].map(field => 'socks, ' + field + ' zed example'),
  'socks, zed example will pick up', 'socks, zed example is the booking holder',
  'socks '.repeat(39) + '예약자명 zed example',
  ...labels.map(label => 'socks, ' + label + ': zed example'),
  'socks, bookingHolder=zed example', 'socks, ＴＩＣＫＥＴ　ＨＯＬＤＥＲ：zed example',
  'socks, booking holder — zed example', 'socks; "pickup contact person" = zed example',
  'socks, person picking up zed example', 'socks, ticket issued to zed example',
  'socks, reservation was made under zed example', 'socks, name on order zed example',
  'socks, name associated with reservation zed example', 'socks, name for pickup zed example',
  'socks, passenger details zed example', 'socks, contact linked with my ticket zed example',
  'socks, order was registered under zed example', 'socks, person collecting zed example',
  'socks '.repeat(39) + 'boarding pass holder: zed example',
  'socks, reservation under zed example', 'socks, contact number: 555 123 4567',
  'socks, pickup at airport for zed example', 'socks, flight: qx123',
  'socks '.repeat(39) + 'name on ticket: zed example',
  'shirt, bags #2', 'shirt, luggage: 2', 'shirt, bag = 2',
];

for (const [i, query] of privateInputs.entries()) {
  test('withhold personal fields before retail admission ' + i, () => {
    assert.equal(privateRetailArgs('search_catalog', { query }), true);
    assert.equal(privateRetailArgs('search_catalog', { catalog: { query } }), true);
    assert.equal(privateRetailArgs('recommend_products', { need: query }), true);
    assert.equal(hasSensitiveCatalogText(query), true);
    assert.equal(prepareShopifyQuery(query), null);
  });
}

test('check original category text before dropping parent labels or joining words', () => {
  for (const [query, category] of [
    ['socks zed example', 'Pickup Person > Socks'],
    ['socks zed example contact on', 'Booking / Socks'],
    ['socks zed example', 'Card Owner | Accessories'],
    ['socks zed example passenger', 'One'],
    ['socks zed example booking made', 'Under'],
    ['socks zed example name on', 'Order'],
    ['socks zed example name for', 'Pickup'],
  ]) {
    assert.equal(prepareCategoryQuery(query, category).prepared, null);
  }
});

const titles = [
  '登机牌保护套', '登機證收納夾', '取货码标签打印机', '預訂版模型',
  '搭乗券ホルダー', '予約限定フィギュア', '受け取りボックス', '航空券ケース',
  '픽업 트럭 매트', '예약 판매 피규어', '탑승권 지갑', '배송 박스',
  'ticket holder', 'ticket holder for car dashboard', 'boarding pass holder for travel',
  'name tag holder', 'business card holder',
  'Mojawa Purra Swim: IP68 Waterproof Swimming Headphones with 32GB MP3',
  'Tarte Amazonian clay baked blush',
  'MISSHA Time Revolution Night Repair Ampoule Mask 30g 10ea',
  'HOVERAir X1 PROMAX 8K Self-Flying Camera Drone',
  'INTELLIGENT CHANGE Best Year Journal - Black',
  'Lattafa Ana Abiyedh Unisex Fragrance',
  'OBJET BY KUNDAL Silky & Buttery Hand Cream 1.69fl. oz. - Crushed Cherry',
  'FLORAL FILTER Face Mask',
  'Adult Paul Mitchell Iconic Hoodie',
  'Northwind Tote Bag #02', 'Seaside Canvas Bag #115',
  'Rare Beauty Puffy Traveler Tote – Black', 'leather ticket holder', 'passenger side mirror',
  'pickup truck floor mats', 'phone holder - black', 'boarding pass holder', 'custom name necklace',
  'IP67 Dust-Resistant Lantern', 'Meridian Nova Coastal Cotton Towel', 'cotton socks', 'credit card holder',
];
for (const title of titles) {
  test('retain ordinary product text without skipping privacy checks — ' + title, () => {
    assert.equal(privateRetailArgs('search_catalog', { query: title }), false);
    assert.equal(hasSensitiveCatalogText(title), false);
    assert.deepEqual(prepareShopifyQuery(title), { text: title, redactions: 0 });
    for (const suffix of [', contact on booking: zed example', ', PNR: QWERTY', ' UA1234', ', Jane Doe']) {
      assert.equal(prepareShopifyQuery(title + suffix), null);
    }
  });
}

for (const hosted of [false, true]) {
  test('supplier plans reject marked contacts before quota, hosted = ' + hosted, async () => {
    const { createGlobalCatalogServe } = await import('../mcp-server/src/globalCatalogServeDoor.js');
    const id = 'agent_0123456789abcdef';
    const logs = [];
    let reservations = 0;
    let searches = 0;
    const serve = createGlobalCatalogServe({
      env: { MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED: '1',
        [hosted ? 'SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS' : 'SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS']: id },
      log: { info(fields) { logs.push(fields); }, warn(fields) { logs.push(fields); } },
      sharedBudget: { async reserve() { reservations++; return true; }, isOpen: () => false, recordSuccess() {} },
      async search() { searches++; return []; },
    });
    const plan = query => serve.plan({ toolName: 'search_catalog', toolArgs: { query, market: 'US' },
      dialect: 'mcp', agentId: () => id, hostedAgentId: hosted ? () => id : undefined, synthetic: () => false });
    for (const query of privateInputs) assert.equal(plan(query), null);
    assert.equal(reservations + searches, 0);
    assert.doesNotMatch(JSON.stringify(logs), /zed|555|qx123/i);
    const allowed = plan('cotton socks');
    assert.equal(allowed.query, 'cotton socks');
    await serve.start(allowed);
    assert.equal(reservations, 1);
    assert.equal(searches, 1);
  });
}
