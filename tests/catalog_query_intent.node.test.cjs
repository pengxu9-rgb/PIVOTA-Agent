'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseNameSearchQuery, computeNameMatch, searchCatalogByName } = require('../src/services/catalogNameSearch');
const { structuredIntent } = require('../src/services/catalogQueryIntent');
const { foldNameText } = require('../src/services/catalogNameSearch');

function matches(query, title, brand) {
  const parsed = parseNameSearchQuery(query);
  return parsed && computeNameMatch({ source_table: 'catalog_products', title, brand }, parsed);
}

for (const [request, correct, ...conflicts] of [
  ['Can you show me a blue planner (12 cm, dotted)?', 'Blue planner dotted 12cm', 'Blue planner dotted 120cm', 'Blue planner dotted 12in', 'Red planner dotted 12cm'],
  ['Please find a portable mixer, 750 ml, coral', 'Portable Mixer Coral 750ml', 'Portable Mixer Coral 750ml Replacement Case', 'Portable Mixer Coral 750g'],
  ['Where can I buy a pencil, 6-pack, soft?', 'Soft Pencil 6 pack', 'Soft Pencil 16 pack', 'Soft Pencil 6 pack and 3 pack'],
  ['USB-C cable, 2 m', 'Cable USB-C 2 m', 'USB-A cable C 2 m', 'USB-C cable 2 cm'],
  ['Find North Sea flash, 12 W', 'North Sea Flash 12 W', 'South Sea Flash 12 W'],
  ['幫我找摺疊水杯，紫色，350毫升', '摺疊水杯 紫色 350毫升', '摺疊水杯 藍色 350毫升', '摺疊水杯 紫色 35毫升'],
  ['請幫我看看旅行插頭，英規 G 型，3件組', '旅行插頭 英規 G 型 3件組', '旅行插頭 英規 A 型 3件組'],
  ['想买手电筒，黑色，2件装', '手电筒 黑色 2件装', '手电筒 黑色 12件装', '手电筒 红色 2件装'],
  ['哪里能买到折叠水壶（银色，1.5升）？', '折叠水壶 银色 1.5升', '折叠水壶 银色 15升'],
  ['緑の折り畳み傘（55cm）を探しています', '緑の折り畳み傘 55cm', '青の折り畳み傘 55cm', '緑の折り畳み傘 45cm'],
  ['トラベルケースの黒（３個入り）はどこで買えますか？', 'トラベルケース 黒 3個入り', 'トラベルケース 赤 3個入り', 'トラベルケース黒 5個入り'],
  ['充電器 65W 白を購入したいです', '充電器 白 65W', '充電器 白 165W'],
  ['기내용 여행 가방 20인치 검정 추천해 주세요', '기내용 여행 가방 검정 20인치', '기내용 여행 가방 빨강 20인치', '기내용 여행 가방 검정 28인치'],
  ['휴대용 돼지코 4개입 영국용 찾아줘', '휴대용 돼지코 영국용 4개입', '휴대용 돼지코 영국용 1개입', '휴대용 돼지코 미국용 4개입'],
  ['여행용 컵(투명, 300ml) 어디서 살 수 있나요?', '여행용 컵 투명 300ml', '여행용 컵 투명 3000ml'],
]) {
  test('structured title and option agreement: ' + request, () => {
    assert.ok(matches(request, correct));
    for (const title of conflicts) assert.equal(matches(request, title), null, title);
  });
}

test('explicit option and type pairs cannot swap values', () => {
  assert.equal(matches('Dining table, 6 pack, 12 cm', 'Dining table 6 cm 12 pack'), null);
  assert.equal(matches('Type C charger, 20 W', 'Type B charger C 20 W'), null);
});

test('a description, type or brand cannot supply the missing product title', () => {
  assert.equal(matches('Green scale, 6 kg', '', 'green scale 6 kg'), null);
  const p = parseNameSearchQuery('White basket, 10 L');
  assert.equal(computeNameMatch({ title: 'Box', source_table: 'external_product_seeds', search_text: 'White basket 10 L' }, p), null);
});

test('unstructured queries preserve established exclusion behavior', () => {
  assert.equal(structuredIntent('serum without perfume', foldNameText), null);
  assert.equal(matches('serum without perfume', 'Perfume Serum'), null);
  assert.equal(matches('lip oil', 'Lip Oil Brush'), null);
});

test('privacy screening precedes structured intent and every read', async () => {
  let calls = 0;
  const result = await searchCatalogByName({ query: 'lamp, 10 W, passenger: Ada Example', market:'US' }, {
    queryWithBudget: async () => { calls++; return {rows:[]}; },
  });
  assert.equal(calls, 0);
  assert.equal(result.metadata.name_search.reason, 'query_sensitive');
});

for (const query of [
  'Can you recommend a mounting clip that fits?',
  'I need a compatible measuring probe for me.',
  'Which size of desk liner works with mine?',
  'Which power connection works at my destination?',
  '哪款打孔器能配我现在用的？',
  '幫我選尺寸適合的錶帶',
  '手持ちのものに合うカバーはどれですか？',
  '제가 쓰는 제품에는 어떤 크기가 맞을까요?',
  '호환되는 기계 부품 찾아 주세요',
]) {
  test('missing fit gets a private clarification and no reads: ' + query, async () => {
    let calls = 0;
    const answer = await searchCatalogByName({ query, market: 'US' }, {
      queryWithBudget: async () => { calls++; return {rows:[]}; },
    });
    assert.equal(calls, 0);
    assert.equal(answer.clarification.slot, 'compatibility');
    assert.ok(answer.clarification.question);
    assert.ok(!answer.clarification.question.includes(query));
    assert.equal(answer.empty_reason, undefined);
    assert.deepEqual(answer.products, []);
    assert.equal(answer.metadata.search_decision.clarify_triggered, true);
  });
}

test('explicit model and size remain constraints and cannot be guessed', async () => {
  const { missingCompatibility } = require('../src/services/catalogQueryIntent');
  assert.equal(missingCompatibility('Dock compatible with XT100 Pro'), null);
  assert.equal(missingCompatibility('Band to fit my device 26mm'), null);
  assert.equal(matches('Dock compatible with XT100 Pro', 'Dock compatible with XT1000 Pro'), null);
  assert.ok(matches('Dock compatible with XT100 Pro', 'Dock compatible with XT100 Pro'));
});

test('a sensitive query takes precedence over a fit clarification', async () => {
  const answer = await searchCatalogByName({query: '호환되는 이어폰 찾아 주세요', market:'US'}, {
    queryWithBudget: async () => { throw Error('unexpected read'); },
  });
  assert.equal(answer.metadata.name_search.reason, 'query_sensitive');
  assert.equal(answer.clarification, undefined);
});

test('device-name compatibility stays mandatory even without a numeric model', () => {
  assert.equal(matches('Dock compatible with Rain Cloud', 'Dock compatible with Rain Storm'), null);
  assert.ok(matches('Dock compatible with Rain Cloud', 'Dock compatible with Rain Cloud'));
});

test('CJK measurement attached to a product retains the full search anchor and size', () => {
  for (const query of ['24寸行李箱', '２４英寸行李箱', '行李箱 ２８英寸', '３件装洗发水', '附濾網的茶壺，350毫升，玻璃']) {
    assert.ok(matches(query, query.normalize('NFKC'))?.exact, query);
  }
  assert.equal(matches('24寸行李箱', '28寸行李箱'), null);
  assert.equal(parseNameSearchQuery('24寸'), null);
});

test('connector adjacent to Japanese text must still match as a whole', () => {
  const query = 'USBハブ（4ポート・USB-A入力）';
  assert.ok(matches(query, query));
  assert.equal(matches(query, 'USBハブ（4ポート・USB-C入力）'), null);
});

test('only a required title measurement screens the capped catalog read', async () => {
  for (const [query, value] of [['Travel pouch, ２.５ L', '2.5'], ['기내용 캐리어(하드형, 20인치)', '20'], ['USB-C cable', null]]) {
    const reads = [];
    await searchCatalogByName({query, market:'US', page_size:10}, {env:{}, queryWithBudget: async (sql, params) => {
      reads.push({sql, params});
      return {rows: []};
    }});
    const {sql, params} = reads[0];
    const bind = sql.match(/strpos\(normalize\(p.title, NFKC\), \$(\d+)::text\)/);
    assert.equal(bind ? params[Number(bind[1])-1] : null, value, query);
    assert.equal(params[Number(sql.match(/LIMIT \$(\d+)\s*$/)[1])-1], 40);
  }
});

test('a required measure can recover an exact offer after forty incompatible products', async () => {
  const {createInMemoryQueryWithBudget} = require('../src/services/catalogNameSearchEval');
  const {corpus} = require('./fixtures/catalog_name_search_eval_v1.json');
  const target = corpus.catalog_products.find(p => p.product_key === 'pk_eval_0305');
  const others = Array.from({length:40}, (_,i) => ({
    ...target, product_key:'other'+i, source_product_id:'other'+i,
    title:target.title.replace('65W','30W'), name_norm:target.name_norm.replace('65w','30w'),
  }));
  const queryWithBudget = createInMemoryQueryWithBudget({
    catalog_products:[...others, {...target, title:target.title.replace('65W','６５W')}],
  });
  const value = await searchCatalogByName({query:target.title, market:'US', page_size:10}, {env:{}, queryWithBudget});
  assert.deepEqual(value.products.map(p => p.product_key), [target.product_key]);
});
