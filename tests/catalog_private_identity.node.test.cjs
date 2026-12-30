'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prepareShopifyQuery, hasSensitiveCatalogText, prepareCategoryQuery } = require('../src/services/catalogSearchQuery');
const { privateRetailArgs } = require('../src/services/retailInputPrivacy');

// Keep the synthetic contact deliberately lowercase and out of test names.
// Identifying a label must not depend on recognizing a particular name.
const labels = [
  'collector', '乗客名', '搭乗客名', '승객명', '탑승객명', '투숙객명', 'pass holder', 'voucher holder',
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
  ...[',', '、', ' / ', '／', '·', '：', '. ', ' ', '\n', '-', ''].flatMap(sep =>
    ['tavi relmont', 'Tavi Relmont'].map(name => ['行李箱', name, '24寸'].join(sep))),
  '行李箱 tavi relmont ２４ 寸', '旅行箱·tavi relmont·24英寸', '行李箱/ta\u200bvi relmont/24寸',
  '２０寸行李箱, tavi relmont, 24寸', '２０寸行李箱，Tavi Relmont，24寸',
  '行李箱、tavi relmont、２４寸', '24寸, 行李箱, tavi relmont', 'tavi relmont, 行李箱, 24寸',
  'socks, tavi relmont, size 2', 'USB-C travel adapter for tavi relmont',
  'USB-C travel adapter for South Korea, tavi relmont',
  'adapter for United States, rina telden', 'adapter for United States rina telden',
  'adapter for South Korea, zed example, 24寸', 'adapter for South Korea for luma norven',
  'adapter for United States, zed example, 24寸', 'socks for tavi states',
  'adapter for tavi relmont', 'adapter for South Relmont', 'adapter for Faren Korea',
  'adapter for South Korea, zed example', 'tavi relmont adapter for South Korea',
  'adapter for South Korea, 乗客名: luma', 'adapter for South Korea, collector: faren',
  'socks for South Korea', 'ticket holder for South Korea', 'adapter for South, Korea',
  'socks, collector zed example', 'socks, collector is faren', 'travel mug, collector = luma', 'socks, designated collector: norven',
  'wallet, collection was arranged for rina telden', 'socks, pickup collector faren',
  'socks, pass holder: rina', 'socks, voucher holder = faren', 'socks, 乗客名は luma',
  'travel mug, 搭乗客名＝rina', 'socks, 宿泊客名：faren', 'socks, 乗客の名前は luma',
  'socks, ゲスト名：rina', 'socks, お客様名: faren', 'socks, 승객명은 rina',
  'socks, 탑승객 명: faren', 'travel mug, 투숙객명=luma', 'socks, 승객 이름은 faren',
  'socks, 숙박객명: luma', 'socks, 게스트 이름: norven', 'socks, 旅客名：luma', 'socks, 入住客人姓名是 faren',
  'socks, additional field: zed example', 'ticket holder, leather, pickup by tavi relmont',
  'socks, pickup by tomorrow, collector: zed example', 'socks, pickup by tomorrow tavi relmont',
  // Neither word in these synthetic pairs has to be in a name dictionary.
  'socks for zed example', 'ticket holder zed example', 'ticket holder for zed example',
  'thermal socks for tess morgan', 'new socks for émilie o’neill', 'shirt for cléo de la cruz',
  'hat for R. Velasquez', 'socks FOR MILO SHAW', 'socks for noa-han mertens',
  'backpack for rafi khan in black', 'socks for \u200bnoa klein, size 7',
  'sandals for jules quill and friends', 'shirt for yuki.sorano', 'coat for tess_wells',
  'ｔｉｃｋｅｔ ｈｏｌｄｅｒ ｍａｘ ｄｕｎｎ', 'boarding pass holder carla torres',
  'socks, zed example', 'zed example, socks', 'pencil; nadine fournier', 'élodie devaux: gloves',
  'socks for marta guerra 2 pack', 'for marta guerra socks', 'milo shaw’s thermal socks',
  'socks '.repeat(39) + 'for tess morgan',
  'socks for spencer mercer', 'socks for tavi king', 'socks for emery brown', 'ticket holder tavi black',
  'tavi king socks', 'socks luma norven', 'sneakers tavi relmont', 'noa klein jacket',
  'yoga mat rina telden', 'rina telden yoga mat', 'face cream tavi relmont', 'socks — marta guerra',
  'cotton socks (rina telden)', '行李箱 rina telden', '紅色行李箱, luma norven', '行李箱 for luma norven',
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
  'hoodie for tavi grey', 'socks for maren brown', 'jacket tavi white',
  'socks for joan holder', 'socks for nicole walls', 'shirt, Tavi relmont', 'socks tavi Relmont',
  'socks tavi relmont, size L', 'running socks tavi relmont', '行李箱tavi relmont',
  '金色行李箱李明', '铝合金行李箱 张小明', '行李箱 黄色，李明', '行李箱价格低于300元 赵明',
  // Do not erase a separate surname, including a name abutting the noun.
  '李箱', '行，李箱', '行李箱李明', '李明行李箱', '王小明行李箱', '行李箱張小明',
  '李·小·明，行李箱', '24寸行李箱，李 明', '行李箱，李\u200b明，行李箱',
  '王小明两件套行李箱', '李·明，两件套行李箱', '行李箱，李明两件套',
  '行李箱、收件人：小王', '28英寸行李箱，预订人：zed example', '行李箱 UA1234',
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
    ['socks for', 'tess morgan'],
    ['ticket holder', 'noa klein'],
    ['socks zed example', 'Pickup Person > Socks'],
    ['socks zed example contact on', 'Booking / Socks'],
    ['socks zed example', 'Card Owner | Accessories'],
    ['socks zed example passenger', 'One'],
    ['socks zed example booking made', 'Under'],
    ['socks zed example name on', 'Order'],
    ['socks zed example name for', 'Pickup'],
    ['行李箱', '李明 > 旅行用品'],
    ['李小明', '行李箱'],
  ]) {
    assert.equal(prepareCategoryQuery(query, category).prepared, null);
  }
});

test('keep suitcase measurements through normal width folding and category composition', () => {
  assert.deepEqual(prepareShopifyQuery('行李箱，２８英寸'), { text: '行李箱,28英寸', redactions: 0 });
  assert.deepEqual(prepareCategoryQuery('24寸', '旅行用品 > 行李箱').prepared, { text: '24寸 行李箱', redactions: 0 });
});

const titles = [
  '松风 P-55C 陶瓷替换滤芯 不含水壶', '行李箱 AB-120C 24寸',
  '行李箱 / 黑色 / 24寸', '行李箱·黑色·24寸', '行李箱 黑色 24寸', '行李箱 ABS 24寸',
  'adapter for New Zealand', 'adapter for Saudi Arabia', 'adapter for South Africa',
  'USB-C travel adapter for South Korea', '行李箱,黑色,24寸',
  'adapter for South Korea', 'travel adapter for south korea', 'power plug for United Kingdom',
  'travel plug adapter for United States', 'adaptor for Hong Kong',
  'ticket holder, leather', 'ticket holder, canvas', 'pickup by tomorrow', 'stamp collector album', 'dust collector bags',
  'pass holder', 'voucher holder', '乗客用ネックピロー', '搭乗券ケース', '게스트북',
  'ticket holders with lanyard', 'ticket holder gift box', 'ticket holder display frame',
  'ticket holder wallet black', 'ticket holder for children', 'ticket holder for car dashboard use',
  'cotton socks for men', 'cotton socks for wide feet', 'moisturizer for dry skin',
  'shoes for trail running', 'primer for dark walls', 'foundation shade for olive skin',
  'pink case for iPhone 15 Pro', 'headphones for kids ages 2-5',
  'shampoo for hair loss', 'moisturizer for very dry skin', 'replacement pads for Zenon AB-1200XY4',
  'socks for long walks', 'ticket holder for luggage tag', 'running socks women',
  'Hoodie grey heather', 'hoodie sand moss', 'hoodie pro max',
  'cotton crew socks', 'thermal hiking socks', 'yoga mat non slip', 'lid for water bottle',
  '登机牌保护套', '登機證收納夾', '取货码标签打印机', '預訂版模型',
  '搭乗券ホルダー', '予約限定フィギュア', '受け取りボックス', '航空券ケース',
  '픽업 트럭 매트', '예약 판매 피규어', '탑승권 지갑', '배송 박스',
  'ticket holder', 'ticket holder for car dashboard', 'boarding pass holder for travel',
  'name tag holder', 'business card holder',
  '行李箱', '24寸行李箱', '28英寸行李箱', '20吋行李箱', '行李箱 2个',
  '金色行李箱', '铝合金行李箱', '行李箱 黄色', '行李箱价格低于300元',
  '黑色行李箱', '行李箱,28英寸', '两件套行李箱', '行李箱×2',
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

test('structured avoid lists preserve the original shape without exempting free text', () => {
  const { projectRetailConstraints } = require('../src/services/retailInputPrivacy');
  for (const avoid of ['fragrance, snail mucin', 'snail mucin, fragrance', 'fragrance、snail mucin',
    'hyaluronic acid; retinol', 'fragrance，snail mucin', 'fragrance, alcohol', '',
    ['fragrance', 'snail mucin'], ['fragrance', 'alcohol']]) {
    assert.deepEqual(projectRetailConstraints({ avoid }), { avoid });
    assert.equal(privateRetailArgs('recommend_products', { need: 'serum', constraints: { avoid } }), false);
  }
  for (const text of ['fragrance, snail mucin', 'fragrance, zed example']) {
    assert.equal(privateRetailArgs('search_catalog', { query: text }), true);
    assert.equal(privateRetailArgs('recommend_products', { need: text }), true);
    assert.equal(projectRetailConstraints({ preferences: text }), null);
  }
});

test('avoid never hides a detached contact in a string or an array', () => {
  const { projectRetailConstraints } = require('../src/services/retailInputPrivacy');
  for (const avoid of ['fragrance, zed example', 'zed example, fragrance',
    'fragrance, snail mucin, zed example', 'fragrance, zed example, snail mucin',
    'fragrance, snail mucin, collector: norven', 'fragrance, snail mucin, 승객명: zed example',
    'fragrance、zed example', 'fragrance; zed example', 'fragrance，zed example',
    'fragrance, tavi, relmont', ['fragrance', 'zed example'], ['fragrance', 'snail mucin', 'zed example'],
    'fragrance, snail mucin, zed middle example', ['fragrance', 'ta\u200bvi relmont'],
    ['zed example'], ['fragrance, snail mucin, zed example'], 'fragrance, snail@mucin',
    'fragrance, snail mucin, QX123', 'fragrance, snail mucin, PNR: QWERTY',
    'fragrance, snail mucin, 415 555 0123', 'fragrance,'.repeat(8) + 'retinol',
    'fragrance,' + ' '.repeat(500) + 'snail mucin']) {
    assert.equal(projectRetailConstraints({ avoid }), null);
    assert.equal(privateRetailArgs('recommend_products', { need: 'serum', constraints: { avoid } }), true);
  }
});

test('two-word avoid hints stay typed without authorizing extra exclusions or free text', () => {
  const { projectRetailConstraints } = require('../src/services/retailInputPrivacy');
  const { readIngredientExclusions } = require('../src/agentSignals/recommendIngredientExclusions');
  for (const term of ['mineral oil', 'coconut oil', 'peanut oil', 'tree nuts', 'essential oils']) {
    for (const avoid of [term, [term]]) {
      assert.deepEqual(projectRetailConstraints({ avoid }), { avoid });
      assert.equal(readIngredientExclusions({ avoid }).unsupported, true);
    }
    assert.equal(projectRetailConstraints({ avoid: [term, 'zed example'] }), null);
    assert.equal(projectRetailConstraints({ avoid: term + ', collector: zed example' }), null);
  }
});
