'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { rankFixture } = require('./_support/hostedRankScope.cjs');
const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_DISCOVERY_RANK';
const agent = 'agent_0123456789abcdef';
let client, door;
before(async () => {
  client = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
});

function product(n, title, labels = ['Default Title']) {
  return {
    id: 'gid://shopify/Product/' + n, title,
    variants: labels.map((label, i) => {
      const id = 100 * n + i;
      return { id: 'gid://shopify/ProductVariant/' + id, title: label,
        url: 'https://store.example/products/item-' + n + '?variant=' + id, seller: { domain: 'store.example' },
        price: { amount: 2100, currency: 'USD' }, availability: { available: true } };
    }),
  };
}

async function search(query, products, { flags, primary = [], active = true, metadata = {}, now = Date.now, log } = {}) {
  const env = { [flag]: '1', SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: '1',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: agent, SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent,
    ...rankFixture(now()), MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', ...flags };
  const auth = { auth_mode: 'mcp_oauth', hostedAgentId: () => agent, activeCatalogTesterId: () => active ? agent : null };
  let calls = 0;
  const supplier = client.createHostShopifyCatalogClient({
    env: {}, profileUrl: 'https://agent.example/profile',
    fetchImpl: async () => {
      calls++;
      return { status: 200, json: async () => ({ result: { structuredContent: { ucp: { status: 'success' }, products } } }) };
    },
  });
  const serve = door.createGlobalCatalogServe({ env, now, log, getHostedReader: () => null, search: a => supplier.search(a) });
  const inner = Object.freeze({ success: true, status: 'success', products: primary, metadata });
  const surface = door.globalCatalogServeSurface({ tools: [], callTool: () => inner }, { serve, invokeContext: () => auth });
  const response = await surface.callTool('search_catalog', { query, market: 'US', page: 1 });
  assert.equal(calls, 1, query);
  assert.equal(response.products, primary);
  assert.equal(inner.shopify_catalog_note, undefined);
  return response;
}
const lead = /Compare shopify_catalog_results row 1 first/;
const titles = x => x.shopify_catalog_results.map(row => row.title);

test('the final deduplicated page promotes one literal listing, keeping options and all other rows unchanged', async () => {
  const q = 'white sneakers';
  const rows = [product(1, 'White Sneaker Cleaner'), product(2, 'Black Sneakers'), product(3, 'Classic Sneakers', ['White', 'Blue']), product(4, 'White Sneakers')];
  const primary = Object.freeze([{title:'Unrelated shoe'}]);
  const result = await search(q, rows, { primary });
  assert.deepEqual(titles(result), [rows[2].title, rows[0].title, rows[1].title, rows[3].title]);
  assert.match(result.shopify_catalog_note, lead);
  assert.doesNotMatch(result.shopify_catalog_note, /Inspect /);
  assert.match(result.shopify_catalog_note, /need option, price or stock checks/);
  assert.equal(result.shopify_catalog_results[0].matched_shopify_variant_id, undefined);
  assert.equal(result.shopify_catalog_results[0].price_is_informational, true);
  const off = await search(q, rows, { flags: { [flag]: undefined } });
  assert.deepEqual(titles(off), rows.map(r => r.title));
  assert.deepEqual(result.shopify_catalog_results[0].catalog_variants, off.shopify_catalog_results[2].catalog_variants);
  assert.doesNotMatch(off.shopify_catalog_note, lead);
});

test('do not combine attributes across options or use the target of an accessory as the product', async () => {
  for (const [q, p] of [
    ['red wool scarf', product(1, 'Scarf', ['Red cotton','Blue wool'])],
    ['red lipstick', product(1, 'Brush for red lipstick')],
    ['white sneakers', product(1, 'White sneaker laces')],
    ['leather bag', product(1, 'Faux leather bag')],
    ['red lipstick', product(1, 'Red lipstick', ['Blue'])],
    ['red lipstick', product(1, 'Red lipstick remover')],
    ['mug', product(1, 'Mug holder')],
    ['moisturizer for sensitive skin', product(1, 'Moisturizer unsuitable for sensitive skin')],
    ['travel camera', product(1, 'Incompatible travel camera')],
    ['travel camera', product(1, 'Unsuitable travel camera')],
    ['camera', product(1, 'Camera', ['Incompatible'])],
    ['red dress', product(1, 'Red dress', ['For dogs'])],
    ['coffee mug', product(1, 'Coffee mug', ['Miniature for dolls'])],
    ['serum', product(1, 'Serum-free cream')],
    ['shoe', product(1, 'Shoe replacement sole')],
    ['red or blue shoes', product(1, 'Red or Blue Shoes')],
  ]) assert.doesNotMatch((await search(q,[p])).shopify_catalog_note, lead, q);
});

test('conflicting seller facts cannot be turned into recommendations by the projection', async () => {
  for (const bad of [
    p => { p.in_stock = false; }, p => { p.variants[0].stock_quantity = 0; },
    p => { p.variants[0].availability.available = false; }, p => { p.variants[0].price.amount = 0; },
    p => { p.variants[0].options = [{name:'Color',label:'Blue'}]; },
    p => { p.variant_count = 5; }, p => { p.variants_page_info = { has_next_page: true }; },
  ]) {
    const row = product(1, 'Red Summer Dress');
    bad(row);
    assert.doesNotMatch((await search('red dress',[row])).shopify_catalog_note, lead);
  }
});

test('respects primary matches, current tester, exact rank and store mode', async () => {
  const rows = [product(1,'Shoes'), product(2,'Cotton Summer Dress')];
  for (const options of [
    { primary:[{title:'Summer dresses'}] }, { active:false },
    { flags:{SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK:'0'} },
    { flags:{SHOPIFY_GLOBAL_CATALOG_HOSTED_TRANSACTION:'1'} },
    { flags:{SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ:'1'} },
    { metadata:{partial:true} },
  ]) {
    const response = await search('summer dress',rows,options);
    assert.doesNotMatch(response.shopify_catalog_note || '',lead, JSON.stringify(options));
    if (response.shopify_catalog_results) assert.deepEqual(titles(response),rows.map(r=>r.title));
  }
});

test('ambiguous searches, models and numeric sizes keep their specialized ranking', async () => {
  const { discoveryMatches } = await import('../mcp-server/src/hostedDiscoveryRank.js');
  for (const q of ['shoe Z456','8 oz lipstick','size 42 shoe','X1 Pro','shirt -red','serum without fragrance','A or B']) {
    assert.equal(discoveryMatches(q), null, q);
  }
});

test('native descriptions require the whole title and keep the price, option and purchase contract', async () => {
  for (const [query, part, item] of [
    ['白色陶瓷茶壶', '白色陶瓷茶壶盖', '白色 陶瓷 茶壶'],
    ['純棉浴巾', '純棉浴巾架', '純棉 浴巾'],
    ['ガラス製の花瓶', 'ガラス製の花瓶用スタンド', 'ガラス製の 花瓶'],
    ['파란색 유리 물병', '파란색 유리 물병 뚜껑', '파란색 유리 물병 600ml'],
    ['유리 물병', '유리 물병용 가방', '유리 물병'],
  ]) {
    const rows = [product(1, part), product(2, item)];
    const off = await search(query, rows, {flags:{[flag]:'0'}});
    const answer = await search(query, rows);
    assert.deepEqual(titles(off), [part, item]);
    assert.deepEqual(titles(answer), [item, part], query);
    assert.match(answer.shopify_catalog_note, lead);
    assert.equal(answer.shopify_catalog_results[0].matched_shopify_variant_id, undefined);
    assert.equal(answer.shopify_catalog_results[0].price_is_informational, true);
    assert.deepEqual(answer.shopify_catalog_results[0].catalog_variants, off.shopify_catalog_results[1].catalog_variants);
  }
});

test('one printed measurement can match the same observed size, without joining digits or dropping constraints', async () => {
  const query = '保温水壶 350ml';
  function sized(title, label, axis = 'Capacity') {
    const p = product(2, title, [label]);
    p.variants[0].options = [{name:axis, label}];
    return p;
  }
  const part = product(1, '保温水壶盖 350ml');
  const right = sized('保温水壶３５０ mL', '350 mL');
  const answer = await search(query, [part, right]);
  assert.deepEqual(titles(answer), [right.title, part.title]);
  assert.match(answer.shopify_catalog_note, lead);
  for (const wrong of [
    sized('保温水壶1350ml', '350ml'), sized('保温水壶3.50ml', '350ml'),
    sized('保温水壶350g', '350ml'), sized('保温水壶350ml', '3 50ml'),
    sized('保温水壶350ml', '350ml', 'Model'), sized('保温水壶350ml', '500ml'),
    sized('保温水壶350ml两件套', '350ml'), sized('350ml保温水壶', '350ml'),
    sized('保温水壶', '350ml'), sized('保温水壶350ml', '壶盖'),
  ]) {
    const result = await search(query, [part, wrong]);
    assert.doesNotMatch(result.shopify_catalog_note, lead, JSON.stringify(wrong));
    assert.deepEqual(titles(result), [part.title, wrong.title]);
  }
});

test('native names never use substring, translation, accessory or independent option evidence', async () => {
  for (const [query, title, label = 'Default Title'] of [
    ['真空保温杯', '真空保温杯清洁刷'], ['真空保温杯', '仿真空保温杯'],
    ['真空保温杯', '保温杯', '真空'], ['真空保温杯', '真空保温杯', '杯盖'],
    ['真空保温杯', '真空保温杯 350ml 2件'], ['赤い傘', '赤い傘の袋'],
    ['赤い傘', '赤い傘', '袋のみ'], ['青い財布', '青い財布ではない'],
    ['흰색 운동화', '흰색 운동화 끈'], ['흰색 운동화', '흰색 운동화', '검은색'],
    ['흰색 운동화', '검은색 운동화'], ['흰색 운동화', 'White sneakers'],
    ['손 수건', '손수건'], ['유리 물병', '물병 유리'],
  ]) {
    const result = await search(query, [product(1, title, [label])]);
    assert.doesNotMatch(result.shopify_catalog_note, lead, title);
  }
});

test('native privacy, comparison, exclusion, model and unsupported numeric expressions abstain', async () => {
  const { discoveryMatches } = await import('../mcp-server/src/hostedDiscoveryRank.js');
  for (const q of ['黑色或白色雨伞', '不带盖的水杯', '紅色以外的包', '青い傘ではない', 'かばん以外',
    '뚜껑 없는 물병', '물병 말고 컵', '컵 또는 접시', '유리 물병 3 50ml', '保温水壶 350ml 2个',
    '水筒 0ml', '水筒２m²', '水筒 10-20cm', '携帯 X300', '물병\u200b뚜껑',
    '杯子郵遞區號', '電話番号水筒', '물병 배송지']) {
    assert.equal(discoveryMatches(q), null, q);
  }
});

test('native promotion abstains for a plausible primary, scope changes and conflicting seller evidence', async () => {
  const query = '노란색 유리병';
  const rows = [product(1, '노란색 유리병 덮개'), product(2, '노란색 유리병 400ml')];
  for (const options of [
    { primary:[{title:'유리병 노란색 대형'}] }, { active:false }, { metadata:{incomplete:true} },
    { flags:{SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK:'0'} },
    { flags:{SHOPIFY_GLOBAL_CATALOG_HOSTED_TRANSACTION:'1'} },
    { flags:{SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ:'1'} },
  ]) {
    const result = await search(query, rows, options);
    assert.doesNotMatch(result.shopify_catalog_note || '', lead);
    if (result.shopify_catalog_results) assert.deepEqual(titles(result), rows.map(p => p.title));
  }
  for (const conflict of [
    p => { p.variants[0].availability.available = false; }, p => { p.variants[0].price.amount = 0; },
    p => { p.variants[0].options = [{name:'색상', label:'검은색'}]; },
    p => { p.variant_count = 2; }, p => { p.in_stock = false; },
  ]) {
    const bad = structuredClone(rows[1]);
    conflict(bad);
    const result = await search(query, [rows[0], bad]);
    assert.doesNotMatch(result.shopify_catalog_note, lead);
  }
});

test('checks one simultaneous shade and all visible constraints, leaving the actual choice to the buyer', async () => {
  const q = 'concealer medium warm';
  const row = product(3, 'Cream Concealer', ['Medium Cool', 'Deep Warm']);
  const both = product(4, 'Fluid Concealer', ['Light Cool', 'Medium Warm']);
  const response = await search(q, [row, both]);
  assert.match(response.shopify_catalog_note, lead);
  assert.deepEqual(titles(response), [both.title, row.title]);
  assert.equal(response.shopify_catalog_results[0].matched_shopify_variant_id, undefined);
  assert.deepEqual(response.shopify_catalog_results[0].catalog_variants.map(v => v.title), ['Light Cool', 'Medium Warm']);
});

test('keeps compound product types and rejects misleading mentions', async () => {
  for (const [query, wrong, right] of [
    ['protein powder', 'Protein hair styling powder', 'Chocolate protein powder'],
    ['blue shirt', 'Red shirt', 'Blue cotton shirts'],
    ['cream blush', 'Cream blush brush', 'Long wear cream blush'],
    ['water bottle', 'Water bottle holder', 'Water bottles for hiking'],
    ['green tea', 'Green tea face mask', 'Green tea bags'],
    ['bicycle helmet', 'Helmet mount for bicycle', 'Light bicycle helmets'],
  ]) {
    const response = await search(query,[product(1, wrong),product(2, right)]);
    assert.deepEqual(titles(response), [right, wrong], query);
    assert.match(response.shopify_catalog_note, lead);
  }
});

test('the sold item must match even when an earlier listing repeats the entire query', async () => {
  for (const [query, mention, item] of [
    ['red dress', 'Red dress sewing pattern', 'Red dress'],
    ['water bottle', 'Water bottle lid', 'Water bottle'],
    ['camera', 'Camera battery', 'Travel camera'],
    ['wireless charger', 'Wireless charger cable', 'Wireless charger'],
    ['coffee mug', 'Coffee mug lid', 'Coffee mug'],
    ['running shoes', 'Running shoes repair glue', 'Blue running shoes'],
    ['black jacket', 'Black jacket zipper', 'Black jacket'],
    ['sunscreen', 'Sunscreen display tray', 'Everyday sunscreen'],
    ['red lipstick', 'Red lipstick swatch card', 'Red lipstick'],
    ['green tea', 'Green tea scented candle', 'Fresh green tea'],
    ['leather bag', 'Leather bag repair patch', 'Leather bag'],
    ['cotton shirt', 'Cotton shirt sewing pattern', 'Cotton shirt'],
    ['red dress', 'Red dress sewing pattern for beginners', 'Summer dress – red'],
    ['red dress for summer', 'Red dress sewing pattern with instructions', 'Red dress for summer'],
    ['camera', 'Camera battery for camera', 'Compact cameras'],
    ['coffee mug for travel', 'Coffee mug lid – black', 'Coffee mug for travel'],
  ]) {
    const rows = [product(1, 'Unrelated'), product(2, mention), product(3, item)];
    const original = rows.map(p => p.title);
    const on = await search(query, rows);
    assert.deepEqual(titles(on), [item, 'Unrelated', mention], query);
    assert.match(on.shopify_catalog_note, lead);
    const off = await search(query, rows, {flags: {[flag]: '0'}});
    assert.deepEqual(titles(off), original);
    assert.doesNotMatch(off.shopify_catalog_note, lead);
  }
});

test('an unrequested recipient or feature cannot establish a supplemental lead', async () => {
  for (const [query, restricted, ordinary] of [
    ['red dress', 'Red dress for dogs', 'Red dress with pockets'],
    ['coffee mug', 'Coffee mug for dolls', 'Coffee mug with lid'],
    ['red dress', 'Red dress for girls', 'Red Dress size M'],
    ['coffee mug', 'Coffee mug for doll houses', 'Stoneware coffee mug 12 oz'],
    ['water bottle', 'Water bottle for hiking dolls', 'Water bottle 500ml'],
    ['camera', 'Camera for birds', 'Camera with zoom'],
    ['red dress', 'Red dress with unknown features', 'Summer red dress – small'],
  ]) {
    const rows = [product(1, 'Unrelated'), product(2, restricted)];
    for (const primary of [[], [{ title: ordinary }]]) {
      const result = await search(query, rows, { primary });
      assert.deepEqual(titles(result), ['Unrelated', restricted], restricted);
      assert.doesNotMatch(result.shopify_catalog_note, lead, restricted);
    }
    const good = [product(1, 'Unrelated'), product(2, 'Classic ' + query)];
    const veto = await search(query, good, {primary: [{ title: ordinary }]});
    assert.deepEqual(titles(veto), good.map(r => r.title), ordinary);
    assert.doesNotMatch(veto.shopify_catalog_note, lead, ordinary);
    const ok = await search(query, good);
    assert.match(ok.shopify_catalog_note, lead, query);
  }
});

test('qualified listings can lead for the same request, with the stated relationship intact', async () => {
  for (const [query, other, item] of [
    ['red dress for dogs', 'Red dress for dolls', 'Summer red dress for dogs'],
    ['coffee mug for dolls', 'Coffee mug with dolls', 'Ceramic coffee mug for dolls'],
    ['red dress with pockets', 'Red dress for pockets', 'Red summer dress with pockets'],
    ['water bottle for cycling', 'Water bottle for hiking', 'Water bottles for cycling'],
    ['lid for water bottle', 'Lid for water bottle holders', 'Lids for water bottles'],
  ]) {
    const result = await search(query, [product(1, other), product(2, item)]);
    assert.deepEqual(titles(result), [item, other], query);
    assert.match(result.shopify_catalog_note, lead);
  }
});

test('an option cannot supply the product type and an accessory in primary cannot suppress the item', async () => {
  const query = 'red dress';
  const pattern = product(2, 'Dress pattern', ['Red Dress']);
  const rows = [product(1, 'Unrelated'), pattern];
  const abstain = await search(query, rows);
  assert.deepEqual(titles(abstain), rows.map(r => r.title));
  assert.doesNotMatch(abstain.shopify_catalog_note, lead);
  const promoted = await search(query, [...rows, product(3, 'Summer dresses', ['Red'])],
    {primary:[{title: 'Red dress pattern'}]});
  assert.deepEqual(titles(promoted), ['Summer dresses', 'Unrelated', 'Dress pattern']);
  assert.match(promoted.shopify_catalog_note, lead);
  const guarded = await search('moisturizer for sensitive skin', [
    product(1, 'Unrelated'), product(2, 'Moisturizer unsuitable for sensitive skin'),
    product(3, 'Moisturizer for sensitive skin'),
  ]);
  assert.doesNotMatch(guarded.shopify_catalog_note, lead);
});

test('parts, supplies and patterns remain eligible when they are themselves the requested item', async () => {
  for (const [query, other, item] of [
    ['bottle lid', 'Water bottle', 'Water bottle lids'],
    ['lid for coffee mug', 'Coffee mug', 'Lid for coffee mug'],
    ['red dress pattern', 'Red dress', 'Red dress sewing pattern'],
    ['pattern for cotton shirt', 'Cotton shirt', 'Sewing pattern for cotton shirts'],
    ['camera battery', 'Camera battery box', 'Camera batteries'],
  ]) {
    const response = await search(query, [product(1, other), product(2, item)]);
    assert.deepEqual(titles(response), [item, other], query);
    assert.match(response.shopify_catalog_note, lead);
  }
});

test('packaging and trailing features cannot hide an unrequested product type', async () => {
  for (const [query, mention] of [
    ['red dress', 'Red dress bag'], ['red dress', 'Red dress bags'],
    ['coffee', 'Coffee bags'], ['coffee', 'Coffee bag'],
    ['green tea', 'Green tea bag'], ['green tea', 'Empty green tea bags'],
    ['green tea', 'Green tea bags with labels'], ['green tea', 'Green tea bags for gifts'],
    ['water bottle', 'Water bottle with straw lid'],
    ['red dress with pockets', 'Red dress with pockets sewing pattern'],
    ['red dress', 'Red dress with pockets sewing pattern'],
  ]) {
    const result = await search(query, [product(1, 'Unrelated'), product(2, mention)]);
    assert.deepEqual(titles(result), ['Unrelated', mention], mention);
    assert.doesNotMatch(result.shopify_catalog_note, lead, mention);
  }
  const ask = await search('red dress with pockets', [
    product(1, 'Red dress with pockets sewing pattern'), product(2, 'Red summer dress with pockets')
  ]);
  assert.equal(titles(ask)[0], 'Red summer dress with pockets');
  assert.match(ask.shopify_catalog_note, lead);
});

test('no reordering or descriptive advice for an explicit brand or an exact verified option', async () => {
  const q = 'Alpine hiking shoes';
  const a = product(1,'Casual shoes');
  const b = { ...product(2,'Alpine Hiking Shoes Plus'), brand:'Alpine' };
  const branded = await search(q, [a,b]);
  assert.doesNotMatch(branded.shopify_catalog_note, lead);
  assert.deepEqual(titles(branded), [a.title,b.title]);
  const exact = { ...product(3, 'Hiking shoes'), variant_count:1 };
  const checked = await search('hiking shoes', [a,exact]);
  assert.match(checked.shopify_catalog_note, /Inspect shopify_catalog_results row 2 first/);
  assert.deepEqual(titles(checked), [a.title,exact.title]);
});

test('unseen siblings can never provide a requested attribute or confer exact authority', async () => {
  const coat = product(4,'Rain coat',['Red']);
  coat.options = [{name:'Color', values:[{label:'Red'},{label:'Blue'}]}];
  coat.variants[0].options = [{name:'Color',label:'Red'}];
  const red = await search('red rain coat',[coat]);
  assert.doesNotMatch(red.shopify_catalog_note,/Inspect /);
  assert.equal(red.shopify_catalog_results[0].matched_shopify_variant_id,undefined);
  const blue = await search('blue rain coat',[coat]);
  assert.doesNotMatch(blue.shopify_catalog_note,lead);
  coat.options[0].values = [{label:'Blue'}];
  assert.doesNotMatch((await search('red rain coat',[coat])).shopify_catalog_note,lead);
});

test('a longer name without a supplied brand still belongs to exact comparison', async () => {
  const rows = [product(1, 'Loose powder'), product(2, 'Juniper Mineral Color Powder Compact')];
  for (const query of ['Juniper Mineral Color Powder', 'juniper mineral color powder']) {
    const answer = await search(query, rows);
    assert.doesNotMatch(answer.shopify_catalog_note, lead);
    assert.deepEqual(titles(answer), rows.map(p => p.title));
  }
});

test('an incomplete neighbor retains the warning and cannot provide a discovery suggestion', async () => {
  const incomplete = product(1, 'White Sneakers');
  incomplete.variant_count = 2;
  const clean = product(2, 'Canvas Sneakers', ['White']);
  const result = await search('white sneakers', [incomplete, clean]);
  assert.match(result.shopify_catalog_note, /some Shopify data is incomplete/i);
  assert.match(result.shopify_catalog_note, lead);
  assert.match(result.shopify_catalog_note, /option coverage may be incomplete/i);
  assert.deepEqual(titles(result), [clean.title, incomplete.title]);
  assert.equal(result.shopify_catalog_results[0].matched_shopify_variant_id, undefined);
  const noMatch = await search('white sneakers', [incomplete, product(3, 'Black Sneakers')]);
  assert.doesNotMatch(noMatch.shopify_catalog_note, lead);
  assert.match(noMatch.shopify_catalog_note, /some Shopify data is incomplete/i);
});

test('bounded product details can follow the noun without changing the requested item', async () => {
  for (const [query, wrong, right] of [
    ['long lasting liquid lipstick nude', 'Long lasting liquid lipstick nude swatch card', 'Long lasting liquid lipstick – Nude Potion'],
    ['minimalist watch', 'Minimalist watch stainless steel bracelet', 'Minimalist dial watch with silver stainless steel bracelet'],
    ['ceramic coffee mug', 'Ceramic coffee mug 200ml lid', 'Ceramic coffee mug 200ml (flecked)'],
    ['sheet mask for dull skin', 'Sheet mask collagen for dry skin', 'Sheet mask exosome – for dull skin'],
    ['board game for adults', 'Board game for kids', 'Party board game for family and adults | 2-6 players | age 12+ | Example Games'],
    ['red lipstick', 'Red lipstick refills', 'Velvet lipstick Red Glow'],
    ['coffee mug', 'Coffee mug 12oz filter', 'Coffee mug 12 oz speckled'],
    ['watch', 'Watch with steel bracelet clasp', 'Analog watch with titanium bracelet'],
    ['sheet mask for hydration', 'Sheet mask case for hydration', 'Sheet mask collagen for hydration'],
    ['board game for adults', 'Board game for families', 'Board game for adults and families'],
  ]) {
    const rows = [product(1, wrong), product(2, right, [right])];
    const response = await search(query, rows);
    assert.deepEqual(titles(response), [right, wrong], query);
    assert.match(response.shopify_catalog_note, lead);
    assert.equal(response.shopify_catalog_results[0].matched_shopify_variant_id, undefined);
    assert.deepEqual(titles(await search(query, rows, {flags: {[flag]: '0'}})), [wrong, right]);
    assert.doesNotMatch((await search(query, rows, {primary:[{title:right}]})).shopify_catalog_note, lead);
  }
});

test('unrequested products and conflicting qualifiers cannot borrow a recognized ending', async () => {
  for (const [query, title, option = 'Default Title'] of [
    ['minimalist watch', 'Minimalist watch with stainless steel bracelet links'],
    ['minimalist watch', 'Minimalist watch with steel bracelet', 'For dolls'],
    ['minimalist watch', 'Minimalist watch with steel bracelet', 'Bracelet only'],
    ['ceramic coffee mug', 'Ceramic coffee mug 12 oz speckled saucer'],
    ['coffee mug', 'Coffee mug 12 oz for dolls'],
    ['sheet mask for dull skin', 'Sheet mask exosome for dull skin applicator'],
    ['sheet mask for dull skin', 'Sheet mask exosome for dry skin', 'For dull skin'],
    ['red lipstick', 'Lipstick red glow', 'Blue'],
    ['red lipstick', 'Red lipstick color chart'],
    ['board game for adults', 'Board game for family and adults expansion'],
    ['board game for adults', 'Board game for adults and families', 'For children'],
    ['board game for adults', 'Board game for family and adults 2-6 players age 12+ score pads'],
    ['board game for adults', 'Board game for family or adults'],
  ]) {
    const response = await search(query, [product(1, 'Other'), product(2, title, [option])]);
    assert.doesNotMatch(response.shopify_catalog_note, lead, title);
    assert.deepEqual(titles(response), ['Other', title]);
  }
});

test('a bundled mug lid needs capacity evidence on the same eligible option', async () => {
  const query = 'ceramic coffee mug';
  const row = product(2, 'Glazed ceramic coffee mug with straw lid | office drinkware VG24');
  const other = product(1, 'Tea strainer');
  const volume = { name: 'Size', label: '17.6 oz' };
  const check = async (p, ok) => {
    const result = await search(query, [other, p]);
    assert.equal(lead.test(result.shopify_catalog_note), ok, p.title);
    assert.equal(titles(result)[0], ok ? p.title : other.title);
    assert.equal(result.shopify_catalog_results[0].matched_shopify_variant_id, undefined);
  };
  await check(row, false);
  row.variants[0].options = [volume];
  await check(row, true);
  for (const [title, ok] of [
    ['Ceramic coffee mug with lid', true],
    ['Ceramic coffee mug with straw lid – home & office drinkware VB4', true],
    ['Ceramic coffee mug straw lid', false],
    ['Lid for ceramic coffee mug', false],
    ['Ceramic coffee mug with lid gasket', false],
    ['Replacement ceramic coffee mug with straw lid', false],
    ['Ceramic coffee mug with lid for dolls', false],
    ['Ceramic coffee mug with lid cleaning tool', false],
  ]) await check({ ...row, title }, ok);
  for (const option of [
    {name:'Color', label:'350 ml'}, {name:'Size', label:'17 oz lid'},
    {name:'Size', label:'fits 12 oz mugs'}, {name:'Volume', label:'0ml'},
  ]) {
    row.variants[0].options = [option];
    await check(row, false);
  }
  const lid = product(4, 'Ceramic coffee mug with lid', ['Lid only']);
  lid.variants[0].options = [volume];
  await check(lid, false);
  lid.variants[0].title = lid.title;
  lid.variants[0].options = [volume, {name:'Style', label:'Straw only'}];
  await check(lid, false);
  const split = product(3, 'Ceramic coffee mug with lid', ['Small', 'Large']);
  split.variants[0].options = [volume];
  split.variants[0].availability.available = false;
  split.variants[1].options = [{name:'Size', label:'Large'}];
  await check(split, false);
});

test('independent option labels must support the sold item even without a with clause', async () => {
  for (const [query, title, part] of [
    ['coffee mug', 'Ceramic coffee mug 12 oz', 'Lid only'],
    ['coffee mug', 'Ceramic coffee mug 12 oz', 'Gasket'],
    ['coffee mug', 'Ceramic coffee mug', 'Lid only'],
    ['minimalist watch', 'Minimalist watch with steel bracelet', 'Band'],
    ['watch', 'Running watch', 'Band'],
    ['watch', 'Running watch', 'Steel bracelet'],
    ['coffee mug', 'Ceramic coffee mug', 'Gasket'],
    ['board game', 'Family board game', 'Expansion'],
    ['board game for adults', 'Board game for family and adults', 'Expansion only'],
    ['board game for adults', 'Board game for family and adults', 'Expansion'],
  ]) {
    const seller = product(2, title);
    const rows = [product(1, 'Other'), seller, product(3, query)];
    const option = seller.variants[0];
    const size = query === 'coffee mug' ? [{name:'Volume', label:'12 oz'}] : [];
    option.options = size;
    assert.equal(titles(await search(query, rows))[0], title);
    option.title = part;
    assert.equal(titles(await search(query, rows))[0], query, part);
    option.title = title;
    option.options = [...size, {name:'Style', label:part}];
    assert.equal(titles(await search(query, rows))[0], query, part);
  }
  const mug = product(2, 'Ceramic coffee mug 12 oz', ['Mug only']);
  assert.equal(titles(await search('coffee mug', [product(1, 'Other'), mug]))[0], mug.title);
});

test('an explicitly different primary capacity cannot displace a complete same-size listing', async () => {
  for (const [name, accessory] of [
    ['保温水壶', '保温水壶盖'], ['保温ボトル', '保温ボトル用カバー'], ['보온 물병', '보온 물병 뚜껑'],
  ]) {
    const query = name + ' 350ml';
    const rows = [product(1, accessory + ' 350ml'), product(2, query)];
    const check = async (sizes, promote) => {
      const primary = sizes.map(size => ({ title: name + size }));
      const answer = await search(query, rows, { primary });
      assert.equal(lead.test(answer.shopify_catalog_note), promote, query + JSON.stringify(sizes));
      assert.equal(titles(answer)[0], rows[Number(promote)].title);
    };
    await check([' ７５０ mL'], true);
    for (const sameOrUnknown of ['', ' 350.0ml', ' 0.35L', ' 350ml / 750ml']) {
      await check([' 750ml', sameOrUnknown], false);
    }
  }
});

test('a longer primary compound may describe packaging, so order Shopify alone without cross-source advice', async () => {
  for (const [query, part, longer] of [
    ['ガラス製の花瓶', 'ガラス製の花瓶用台座', 'ガラス製の花瓶用包装箱'],
    ['白色陶瓷茶壶', '白色陶瓷茶壶盖', '白色陶瓷茶壶收纳箱'],
    ['유리 물병', '유리 물병 뚜껑', '유리 물병 포장용 상자'],
  ]) {
    const rows = [product(1, part), product(2, query)];
    const primary = Object.freeze([{ title: longer }]);
    const response = await search(query, rows, { primary });
    assert.deepEqual(titles(response), [query, part]);
    assert.doesNotMatch(response.shopify_catalog_note, lead);
    for (const title of [query, query + ' 500ml']) {
      const tied = await search(query, rows, { primary: [...primary, { title }] });
      assert.deepEqual(titles(tied), [part, query]);
      assert.doesNotMatch(tied.shopify_catalog_note, lead);
    }
  }
});

test('expiry during final telemetry drops ranking while independent search access preserves ordinary order', async () => {
  const name = '白色陶瓷茶壶';
  const rows = [product(1, name + '盖'), product(2, name)];
  let now = 1900000000000;
  const normal = await search(name, rows, { now: () => now });
  assert.deepEqual(titles(normal), [name, name + '盖']);
  const response = await search(name, rows, {
    now: () => now, log: { info() { now += 3600000; } },
  });
  assert.equal(now, 1900003600000);
  assert.deepEqual(titles(response), [name + '盖', name]);
  assert.doesNotMatch(response.shopify_catalog_note, lead);
});
