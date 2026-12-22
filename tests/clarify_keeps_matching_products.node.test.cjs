'use strict';

// A broad non-beauty request is both searched and questioned. A short page, or one with mixed
// categories, must not cost the buyer the products that name what they asked for.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const base = 'https://clarify-keeps.example';
const { server, port } = holdLoopbackPort();

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', COMMERCE_READ_CACHE_ENABLED: '1', AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'catalog-service-fixture',
  SELF_INVOKE_BASE: 'http://127.0.0.1:' + port,
});
for (const name of ['MCP_GENERAL_CATALOG_SEARCH_ENABLED', 'FPM_CLARIFY_NEVER_EMPTY', 'FPM_CLARIFY_KEEPS_MATCHES', 'PUBLIC_READ_MCP_ENABLED',
  'DATABASE_URL']) delete process.env[name];
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);

const policyPath = require.resolve('../src/findProductsMulti/policy');
const { applyFindProductsMultiPolicy, buildFindProductsMultiContext } = require(policyPath);
const { namesRequestedProduct } = require('../src/services/requestedProduct');
server.on('request', require('../src/server'));
const lane = require('./_support/laneAnswers.cjs').recordLaneAnswers(server);
test.afterEach(() => nock.cleanAll());
test.after(() => {
  nock.enableNetConnect();
  server.close();
  server.closeAllConnections();
});

const row = (title, i = 0, extra = {}) => ({ product_id: 'p' + i, merchant_id: 'm1', title, price: 20, currency: 'USD',
  in_stock: true, ...extra });
const titles = out => out.products.map(p => p.title);

async function decide(query, products, apply = applyFindProductsMultiPolicy) {
  const { intent, adjustedPayload } = await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US', limit: products.length } }, metadata: {} });
  return { intent, out: apply({ intent, rawUserQuery: query, requestPayload: adjustedPayload, metadata: {},
    response: { status: 'success', success: true, products } }) };
}

function assertAsked(out, products) {
  assert.deepEqual(titles(out), products);
  assert.ok(out.clarification?.question);
  assert.equal(out.metadata.search_decision.final_decision,
    products.length ? 'products_returned_with_clarification' : 'clarify');
}

test('a page of fewer than six keeps the matching products and asks', async () => {
  for (const [query, title] of [['stainless steel water bottle', 'Stainless Steel Water Bottle 24 oz'],
    ['garden trowel', 'Garden Trowel, Wood Handle']]) {
    for (const n of [1, 5]) {
      const page = Array.from({ length: n }, (_, i) => row(`${title} ${i}`, i));
      const { intent, out } = await decide(query, page);
      assert.equal(intent.query_class, 'exploratory');
      assert.equal(intent.ambiguity.needs_clarification, true);
      assertAsked(out, page.map(p => p.title));
    }
  }
});

test('a page of mixed categories keeps only the matching products, at any size', async () => {
  const noise = ['Doll House Toy Set', 'Down Jacket', 'Vitamin C Serum 30ml', 'Lipstick Set', 'Dog Leash',
    'Hiking Backpack', 'Toddler Potty Trainer', 'Necklace'];
  for (const n of [4, noise.length]) {
    const { out } = await decide('yoga mat', [...noise.slice(0, n), 'Premium Yoga Mat 6mm'].map((t, i) => row(t, i)));
    assertAsked(out, ['Premium Yoga Mat 6mm']);
  }
});

test('no matching product, or no product named, still gets the question alone', async () => {
  const page = ['Doll House Toy Set', 'Down Jacket', 'Vitamin C Serum 30ml', 'Garden Hose 50 ft'].map((t, i) => row(t, i));
  for (const query of ['desk lamp', 'surprise me', 'any recommendations', 'show me best sellers', '推荐点东西']) {
    const { out } = await decide(query, page);
    assertAsked(out, []);
  }
});

test('a color, a size or a place in the request is not the product', async () => {
  const other = ['Phone Case Black', 'Black Dress', 'Office Chair Mat', 'Coffee Table Book', 'Travel Pillow Large',
    'Kitchen Knife', 'Doll House Toy Set', 'Down Jacket'];
  for (const [query, wanted] of [['yoga mat black', 'Premium Yoga Mat 6mm, Black'], ['desk lamp in black', 'LED Desk Lamp - Black'],
    ['picture frame in black', 'Wood Picture Frame 8x10 Black'], ['lamp for office', 'LED Office Lamp'],
    ['storage box large', 'Storage Box Set, Large'], ['timer for kitchen', 'Digital Kitchen Timer'],
    ['headphones wireless', 'Bluetooth Headphones'], ['table', 'Oak Dining Table'], ['phone', 'Android Phone 128GB']]) {
    const { out } = await decide(query, [...other, wanted].map((t, i) => row(t, i)));
    assertAsked(out, [wanted]);
  }
  for (const [query, ...wrong] of [['phone case black', 'Black Hoodie'], ['yoga mat for beginners', 'Beginners Guitar Kit'],
    ['something good', 'Good Vibes Mug'], ['tote bag large', 'Dog Bed Large'], ['mat black', 'Black Hoodie'],
    ['stuff for the kitchen', 'Kids Water Bottle', 'Good Vibes Mug'], ['red', 'Red Lipstick', 'Red Midi Dress']]) {
    const { out } = await decide(query, wrong.map((t, i) => row(t, i)));
    assert.deepEqual(titles(out), [], query);
  }
  for (const query of ['something black', 'black', 'something for the office', 'recommend something good']) {
    const { out } = await decide(query, [...other, 'Good Genes Serum'].map((t, i) => row(t, i)));
    assertAsked(out, []);
  }
});

test('a listing is kept only when it is that kind of product', () => {
  for (const [query, title, brand] of [['sofa', 'Leather Couch, 3 Seater'], ['plates', 'Set of 4 Dinner Plates'],
    ['water bottles', 'Insulated Water Bottle 24 oz'], ['harbor shoes', 'Trail Shoes', 'Harbor'], ['desk lamp', 'Harbor | Desk Lamp', 'Harbor'],
    ['wireless headphones', 'Bluetooth Headphones'], ['瑜伽垫 黑色', '加厚 瑜伽垫 黑色'], ['ring light', 'LED Ring Light, 10 inch'],
    ['battery pack', 'USB Battery Pack'], ['usb charging cable', 'USB-C charging cable'], ['toaster', '2-Slice Toaster Stainless Steel'], ['tv stand', 'TV Stand for 65 Inch TVs'],
    ['plug in night light', 'Plug In Night Light'], ['desk', 'Standing Desk, Adjustable Height'],
    ['vase', 'Glass Vase in Blue'], ['knife set', 'Chef Knife Set'], ['orange juice', 'Orange Juice 1L'],
    ['i need a tent please', '2-Person Tent']]) {
    assert.equal(namesRequestedProduct(query, { title, brand }), true, `${query} => ${title}`);
  }
  for (const [query, title] of [['coffee table', 'Coffee Table Book'], ['yoga mat', 'Yoga Mat Bag'],
    ['yoga mat', 'Office Chair Mat'], ['yoga mat indigo', 'Phone Case Indigo'], ['harbor watch', 'Harbor Watch Band'],
    ['picture frame', 'Bike Frame'], ['harbor shoes', 'Running Shoes'], ['瑜伽垫 黑色', '雨伞 黑色'], ['手机 黑色', '手机壳 黑色'],
    ['ring light', 'Wedding Ring'], ['battery pack', 'AA Battery'], ['leather sofa', 'Fabric Couch'], ['sofa', 'Sofa Cover'], ['desk lamp', 'Bulb for Desk Lamp'], ['laptop', 'Laptop Stand Aluminum'],
    ['knife set', 'Doll House Toy Set'], ['knife set', 'Bread Knife'], ['rug 5x7', '5x7 Picture Frame'],
    ['gift for him', 'Birthday Gift'], ['cell phone', 'Cell Phone Stand Black'], ['new products', 'New Harbor Shoes'], ['', 'Desk Lamp']]) {
    assert.equal(namesRequestedProduct(query, { title }), false, `${query} => ${title}`);
  }
  // Every describing word counts, beside the product and before any "for" or "with".
  for (const [query, title] of [['yoga mat', 'Door Mat for Yoga Studio'], ['wall clock', 'Alarm Clock with Wall Adapter'],
    ['coffee maker', 'Portable Ice Maker for Iced Coffee'], ['office chair', 'Dining Chair for Home Office'],
    ['hot water bottle', 'Kids Water Bottle'], ['gas water heater', 'Electric Water Heater'],
    ['car phone holder', 'Shower Phone Holder'], ['baby monitor', 'Computer Monitor'], ['projector', 'Screen, Stand, Projector'],
    ['case for tablet', 'Pencil Case'], ['yoga mat black', 'Yoga Mat Purple'], ['piano', 'Toy Piano']]) {
    assert.equal(namesRequestedProduct(query, { title }), false, `${query} => ${title}`);
  }
  for (const [query, title] of [['hot water bottle', 'Rubber Hot Water Bottle with Cover'], ['black yoga mat', 'Yoga Mat 6mm, Black'],
    ['stainless steel water bottle', 'Water Bottle Stainless Steel'], ['case for tablet', 'Tablet Case'],
    ['toy piano', 'Toy Piano'], ['headphones bluetooth', 'Wireless Headphones']]) {
    assert.equal(namesRequestedProduct(query, { title }), true, `${query} => ${title}`);
  }
  // What follows "for" is compared whatever the product is. These are in no word list.
  for (const product of ['band', 'cartridge', 'ink', 'blade', 'belt', 'hose', 'skin', 'dock', 'stylus', 'lens', 'tires',
    'gasket', 'nozzle', 'controller', 'saddle', 'collar', 'earpads', 'wiper blades', 'spark plug', 'power supply',
    'memory card', 'brush head', 'key fob', 'widget', 'case', 'charger', 'filter']) {
    const keeps = title => namesRequestedProduct(`${product} for zentro`, { title });
    for (const title of [`${product} for Zentro`, `Zentro ${product}`, `Black ${product} compatible with Zentro`]) assert.equal(keeps(title), true, title);
    for (const title of [`${product} for Mirado`, `Mirado ${product}`, product]) assert.equal(keeps(title), false, `${product} for zentro => ${title}`);
  }
  for (const [query, title] of [['case for zentro 15', 'Case for Zentro 14'], ['band compatible with zentro', 'Band for Mirado'], ['zentro 15 case', 'Zentro 14 Case'],
    ['mat for bathroom', 'Yoga Mat'], ['lamp for office', 'Lamp for Bedroom'], ['lamp for office', 'Bedroom Lamp'], ['timer for kitchen', 'Timer for Swimming'], ['table for kitchen', 'Pool Table'],
    ['curtains for bedroom', 'Shower Curtain'], ['mirror for bathroom', 'Car Mirror'], ['pump for garden', 'Breast Pump'],
    ['lamp for office', 'Desk Lamp'], ['shoes for women', 'Trail Shoes'], ['motorcycle', 'Die Cast Motorcycle'],
    ['leather sofa', 'Leather Look Sofa'],
    ['shoes for women', "Men's Shoes"], ['stroller', 'Pet Stroller'], ['tent', 'Pet Tent'], ['iron', 'Pan, Cast Iron'],
    ['iron', 'Cast Iron'], ['2 person tent', '6 Person Tent'], ['55 inch tv stand', 'TV Stand 32 Inches'],
    ['water bottle 32oz', 'Water Bottle 64 oz'], ['9v battery', 'AA Battery'], ['silver toaster', 'Copper Toaster'],
    ['white rug', 'Charcoal Rug']]) {
    assert.equal(namesRequestedProduct(query, { title }), false, `${query} => ${title}`);
  }
  for (const [query, title] of [['case for zentro 15 under 30', 'Zentro 15 Case'], ['shoes for women', "Men's & Women's Shoes"],
    ['shoes for women', "Women's Trail Shoes"], ['dog stroller', 'Dog Stroller'], ['cast iron skillet', 'Cast-Iron Skillet'],
    ['2 person tent', '2-Person Tent'], ['tent', 'Camping Tent 4 Person'], ['55 inch tv stand', 'TV Stand'],
    ['9v battery', '9V Battery'], ['2 packs of socks', 'Wool Socks'], ['running shoes size 9', 'Running Shoes']]) {
    assert.equal(namesRequestedProduct(query, { title }), true, `${query} => ${title}`);
  }
  // Every word after any linking word counts, in any order.
  for (const product of ['case', 'band', 'lid', 'widget']) {
    for (const details of ['in black for zentro', 'for zentro in black', 'with cable for zentro', 'for zentro with cable', 'by acme for zentro',
      'for zentro by acme', 'without logo for zentro', 'for zentro without logo', 'under 30 for zentro', 'for zentro under 30 dollars']) {
      const query = `${product} ${details}`;
      const extra = [/black/.test(details) && 'Black', /cable/.test(details) && 'with Cable', /acme/.test(details) && 'by Acme', /logo/.test(details) && 'without Logo'].filter(Boolean).join(' ');
      assert.equal(namesRequestedProduct(query, { title: `${product} for Zentro ${extra}` }), true, query);
      assert.equal(namesRequestedProduct(query, { title: `${product} for Mirado ${extra}` }), false, query);
      if (extra) assert.equal(namesRequestedProduct(query, { title: `${product} for Zentro` }), false, query);
    }
  }
  for (const [query, title, brand] of [['suitcase without wheels', 'Suitcase with Wheels'], ['suitcase with wheels', 'Suitcase without Wheels'],
    ['drill without battery', 'Drill with Battery'], ['desk with drawers', 'Writing Desk'], ['mug by harbor', 'Coffee Mug', 'Acme'],
    ['mountain tent', 'Beach Tent', 'Mountain Gear']]) {
    assert.equal(namesRequestedProduct(query, { title, brand }), false, `${query} => ${title}`);
  }
  for (const [query, title, brand] of [['suitcase without wheels', 'Suitcase without Wheels'], ['desk with drawers', 'Writing Desk with 3 Drawers'],
    ['mug by harbor', 'Coffee Mug', 'Harbor'], ['lamp', 'Lamp without Bulb'], ['vase in blue', 'Glass Vase, Blue']]) {
    assert.equal(namesRequestedProduct(query, { title, brand }), true, `${query} => ${title}`);
  }
  // Words that only phrase a request are dropped at its ends, never inside it.
  for (const [query, title] of [['can opener', 'Bottle Opener'], ['tank top', 'Fish Tank'], ['shop vac', 'Robot Vac'],
    ['budget planner', 'Meal Planner'], ['usb a cable', 'USB C Cable'], ['lid for can', 'Lid for Pot'],
    ['green tea', 'Chamomile Tea'], ['red wine', 'Sparkling Wine']]) {
    assert.equal(namesRequestedProduct(query, { title }), false, `${query} => ${title}`);
  }
  for (const [query, title] of [['can opener', 'Electric Can Opener'], ['can you find me a tent', 'Camping Tent'],
    ["i'm looking for a desk lamp please", 'LED Desk Lamp'], ['shop for tents', 'Camping Tent'], ['show me the best laptop', 'Gaming Laptop'],
    ['i would like to buy a sofa', 'Leather Sofa'], ['case for my zentro', 'Zentro Case'], ['green tea', 'Organic Green Tea'],
    ['toaster cheap', '2-Slice Toaster'], ['usb a cable', 'USB A Cable']]) {
    assert.equal(namesRequestedProduct(query, { title }), true, `${query} => ${title}`);
  }
  // "US" is a country, a leading "over" or "in" says which one, and sizes are compared when both name one.
  for (const [query, title] of [['us plug adapter', 'UK Plug Adapter'], ['adapter for us', 'Adapter for UK'],
    ['charger for us plug', 'Charger for UK Plug'], ['us flag', 'Pirate Flag'], ['over ear headphones', 'In-Ear Headphones'],
    ['in ear headphones', 'Over Ear Headphones'], ['in ear headphones', 'Over Ear Headphones in Black'],
    ['over the sink rack', 'Under Sink Rack'], ['rack over the sink', 'Under Sink Rack'], ['small backpack', 'Large Backpack'],
    ['large dog bed', 'Small Dog Bed'], ['size s shirt', 'Shirt Size XL'], ['shoes size 9', 'Shoes Size 7'],
    ["men's shirt large", "Men's Shirt Small"], ['black light', 'Night Light'], ['white board', 'Cutting Board'],
    ['white noise machine', 'Pink Noise Machine'], ['white noise machine', 'Noise Machine']]) {
    assert.equal(namesRequestedProduct(query, { title }), false, `${query} => ${title}`);
  }
  for (const [query, title] of [['us plug adapter', 'US Plug Adapter'], ['adapter for us', 'Adapter for US'], ['show us desk lamps', 'LED Desk Lamp'],
    ['give us a tent', 'Camping Tent'], ['over ear headphones', 'Over-Ear Headphones'], ['in ear headphones', 'In-Ear Headphones'],
    ['over the sink rack', 'Over-the-Sink Dish Rack'], ['for zentro case', 'Zentro Case'], ['lamp under 50', 'Desk Lamp'],
    ['small backpack', 'Small Backpack'], ['big dog bed', 'XL Dog Bed'],
    ['size s shirt', 'Linen Shirt S/M/L'], ['white noise machine', 'White Noise Machine']]) {
    assert.equal(namesRequestedProduct(query, { title }), true, `${query} => ${title}`);
  }
  // A color or size in the request must be in the title: it can name the kind, not only an option.
  for (const [query, title] of [['medium roast coffee', 'Dark Roast Coffee'], ['medium firm mattress', 'Extra Firm Mattress'],
    ['black ink cartridge', 'Color Ink Cartridge'], ['white gold ring', 'Yellow Gold Ring'], ['red wine vinegar', 'Rice Wine Vinegar'],
    ['medium grain rice', 'Long Grain Rice'], ['medium point pens', 'Fine Point Pens'], ['large print book', 'Print Book'],
    ['silver polish', 'Nail Polish'], ['green screen', 'Projector Screen'], ['small l shaped desk', 'Large L-Shaped Desk'],
    ['s hook', 'J Hook'], ['s hook', 'Small J Hook'], ['large tote bag', 'Mini Tote Bag'], ['color ink cartridge', 'Black Ink Cartridge'],
    ['black cutting board', 'Cutting Board'], ['large jacket', "Men's Jacket"], ['black yoga mat', 'Yoga Mat 6mm'],
    ['case with black strap', 'Case with Strap'], ['large dog bed', 'Extra Large Dog Bed'], ['large bottle', 'Bottle 1 L'],
    ['get us plug adapter', 'UK Plug Adapter'], ['wireless over ear headphones', 'Wireless In-Ear Headphones']]) {
    assert.equal(namesRequestedProduct(query, { title }), false, `${query} => ${title}`);
  }
  for (const [query, title] of [['medium roast coffee', 'Medium Roast Coffee'], ['white gold ring', 'White Gold Ring'],
    ['black cutting board', 'Cutting Board, Black'], ['small l shaped desk', 'Small L-Shaped Desk'], ['s hook', 'Steel S Hook'],
    ['size l jacket', 'Large Jacket'], ['lamp black color', 'Desk Lamp Black'], ['case with black strap', 'Case with Black Strap'],
    ['xl dog bed', 'Extra Large Dog Bed'], ['extra-large dog bed', 'Dog Bed XL'], ['xxl hoodie', 'Hoodie 2XL'],
    ['wireless over ear headphones', 'Wireless Over Ear Headphones'], ['wireless over ear headphones', 'Over-Ear Headphones Wireless'],
    ['buy us a tent', 'Camping Tent'], ['get us a tent', 'Camping Tent'], ['find us a tent', 'Camping Tent']]) {
    assert.equal(namesRequestedProduct(query, { title }), true, `${query} => ${title}`);
  }
  // Only the first 512 characters of a request or a title are read.
  assert.equal(namesRequestedProduct('lamp', { title: `${' '.repeat(508)}Lamp` }), true);
  assert.equal(namesRequestedProduct('lamp', { title: `${' '.repeat(509)}Lamp` }), false);
  assert.equal(namesRequestedProduct(`lamp${' '.repeat(508)}desk`, { title: 'Oak Lamp' }), true);
  // Some characters grow when normalized ('ﷺ' to 18), so the text is cut again after that.
  assert.equal(namesRequestedProduct('lamp', { title: 'ﷺ Lamp' }), true);
  assert.equal(namesRequestedProduct('lamp', { title: `${'ﷺ'.repeat(100)} Lamp` }), false);
  for (const listing of [null, {}, { title: 7 }]) assert.equal(namesRequestedProduct('desk lamp', listing), false);
});

test('a material or a set is read where titles put it', () => {
  const check = (expected, pairs) => {
    for (const [query, title, brand] of pairs) {
      assert.equal(namesRequestedProduct(query, { title, brand }), expected, `${query} => ${title}`);
    }
  };
  // A title part that only describes belongs to the product.
  check(true, [['stainless steel water bottle', 'Water Bottle - Stainless Steel'],
    ['stainless steel water bottle', 'Water Bottle, Stainless Steel, 24oz'], ['stainless steel water bottle', 'Water Bottle (Stainless Steel)'],
    ['stainless steel water bottle', 'Water Bottle in Stainless Steel with Straw'], ['leather sofa', 'Three Seat Sofa | Leather'],
    ['kids backpack', 'School Backpack - Kids'], ['wood desk', 'Writing Desk, Wood, Brown'], ['wireless mouse', 'Silent Mouse - Wireless'],
    ['reusable cup', 'Coffee Cup, Reusable'], ['foldable chair', 'Camping Chair - Foldable, Lightweight'],
    ['wireless kids headphones', 'Headphones, Wireless, Kids']]);
  // One that names something else does not.
  check(false, [['stainless steel water bottle', 'Water Bottle, Stainless Steel Lid'], ['stainless steel water bottle', 'Water Bottle Brush - Stainless Steel'],
    ['leather sofa', 'Three Seat Sofa, Leather Straps'], ['wireless charger', 'Wall Charger, Wireless Mouse'],
    ['yoga mat', 'Door Mat - Yoga Studio'], ['office chair', 'Lounge Chair | Office Store'], ['stainless steel water bottle', 'Water Bottle for Stainless Steel'],
    ['zentro 15 case', 'Zentro Case, 15'], ['matte vase', 'Vase - Matte']]);
  // Nor does one the rest of the title is against.
  check(false, [['stainless steel water bottle', 'Glass Water Bottle with Lid, Stainless Steel'], ['stainless steel water bottle', 'Water Bottle with Bamboo Lid - Stainless Steel'],
    ['wireless mouse', 'Wired Mouse - Wireless'], ['wood table', 'Table, Metal, Wood'], ['leather sofa', 'Fabric Sofa - Leather'],
    ['kids backpack', "Men's Backpack - Kids"], ['reusable cup', 'Disposable Cup, Reusable'], ['foldable chair', 'Non Folding Chair - Foldable'],
    ['waterproof jacket', 'Jacket, Not Tested, Waterproof'],
    ['stainless steel pan', 'Frying Pan without Lid, Stainless Steel']]);
  check(false, [['leather sofa', 'PU Sofa, Leather'], ['wood desk', 'MDF Desk, Wood'], ['stainless steel mug', 'Pewter Mug, Stainless Steel'],
    ['mens watch', 'Ladies Watch - Mens'], ['womens watch', 'Gents Watch - Womens'], ['reusable cup', 'Single-Use Cup, Reusable']]);
  check(true, [['reusable cup', 'Single Wall Cup, Reusable'], ['reusable cup', 'Everyday Use Cup, Reusable']]);
  // A material can be the name of a color.
  check(false, [['wood shelf', 'Wall Shelf, Wood Color'], ['wood shelf', 'Wall Shelf, Colour: Wood'], ['wood shelf', 'Wall Shelf in Wood Color'],
    ['wood shelf', 'Wall Shelf, Color Wood'], ['stainless steel fridge', 'Mini Fridge (Stainless Steel Colour)'],
    ['stainless fridge', 'Mini Fridge, Stainless Steel Color']]);
  check(true, [['leather sofa', 'Sofa - Leather Brown Color'], ['leather sofa', 'Sofa, Brown Color, Leather'], ['wood shelf', 'Wall Shelf, Wood, Color: White'],
    ['foldable chair', 'Camping Chair, Foldable Wood Color']]);
  // A set that has the product in it, but not when its last word can belong to both.
  check(true, [['garden trowel', 'Garden Trowel and Fork Set'], ['garden trowel', '2 Piece Garden Trowel and Fork Set'], ['garden trowel', 'Garden Fork and Trowel Set']]);
  check(false, [['sea salt', 'Sea Salt and Pepper Grinder Set'], ['salt', 'Table Salt and Pepper Set'],
    ['garden trowel', 'Hose and Garden Trowel Rack Hook Set'], ['garden trowel', 'Garden Hose and Fork Set'], ['garden trowel', 'Garden Trowel and Fork']]);
  // A color or size can be in the brand, if the request names the whole brand.
  check(true, [['red zentro lamp', 'Desk Lamp', 'Red Zentro'], ['big zentro mug', 'Travel Mug', 'Big Zentro'],
    ['desk lamp red colour', 'Desk Lamp Red'], ['grey sofa', 'Sofa, Grey Colour']]);
  check(false, [['red lamp', 'Desk Lamp', 'Red Zentro'], ['big mug', 'Travel Mug', 'Big Zentro'], ['colour printer', 'Laser Printer']]);
});

test('a model after "for" counts only when the title is for exactly that model', () => {
  const check = (expected, query, titles) => {
    for (const title of titles) assert.equal(namesRequestedProduct(query, { title }), expected, `${query} => ${title}`);
  };
  check(true, 'zentro 15 case', ['Clear Case for Zentro 15', 'Slim Case for Acme Zentro 15, Black', 'Slim Case Compatible with Zentro 15',
    'Leather Case - Fits Zentro 15', 'Case for Zentro 15 Matte Black', 'Case for Zentro 15 with Stand', 'Case for Zentro 15 2 Pack',
    'Case for Zentro 15 (2023)', 'Case for Zentro 15 (6 Inch)', 'Case for Zentro 15 (Clear)', 'Case for Zentro 14 and Zentro 15',
    'Case for Zentro 13, Zentro 15 and Zentro 14 Pro', 'Case for Zentro 15 & 15 Pro', 'Case for Zentro 15, Shockproof']);
  // Another variant, however it is written.
  check(false, 'zentro 15 case', ['Case for Zentro 15 Pro', 'Case for Zentro 15 ProMax', 'Case for Zentro 15+', 'Case for Zentro 15e', 'Case for Zentro 15.5',
    'Case for Zentro 15 Quux', 'Case for Zentro 15-Pro', 'Case for Zentro 15 (Pro)', 'Case for Zentro 15 (15 Pro)', 'Case for Zentro 15, Pro',
    'Case for Zentro 15 Mini Black', 'Case for Zentro 15 2 Pack Pro', 'Case for Quux 15', 'Zentro Case for Quux 15', 'Case for Zentro Pro 15']);
  // Something for it, or not the case.
  check(false, 'zentro 15 case', ['Case for Zentro 15 Charger', 'Case for Zentro 15 White Charger', 'Case for Zentro 15 (2023) Charger', 'Case for Zentro 14 and Zentro 15 Charger',
    'Case for Zentro 15 and Zentro 14 Chargers', 'Case for Zentro 15, Zentro 14 Charger', 'Cable for Zentro 15', 'Phone Case, Cable for Zentro 15',
    'Phone Stand, Case for Zentro 15']);
  // One it does not fit.
  check(false, 'zentro 15 case', ['Case for Zentro 14 (Not Compatible with Zentro 15)', "Case for Zentro 14, Won't Fit Zentro 15",
    'Case for Zentro 14, Wont Fit Zentro 15', 'Case for All Phones Except Zentro 15', 'Case for Zentro 14, Cannot Fit Zentro 15',
    'Case for Zentro 14 (Not Zentro 15)', 'Case for Old Zentro 15', 'Case for Zentro 14, No Zentro 15',
    'Case for Zentro 14 Not Zentro 13, Zentro 15']);
  // The longer name, when it is the one asked for.
  check(true, 'zentro 15 pro case', ['Case for Zentro 15 Pro', 'Zentro 15 Pro Case']);
  check(true, 'zentro 9 quux case', ['Case for Zentro 9 Quux']);
  check(false, 'zentro 15 pro case', ['Case for Zentro 15', 'Case for Zentro 15 Pro Max', 'Case for Zentro 14, 15 Pro']);
  check(true, 'z5 stand', ['Cooling Stand for Z5', 'Stand for Z5 and Z4']);
  check(false, 'z5 stand', ['Stand for Z5 Controller', 'Stand for Z5+', 'Stand for Z5 and Z4 Controllers', 'Stand for Z5 and Z4 and Z3 Controllers']);
  check(false, 'z5+ stand', ['Stand for Z5']);
  check(true, 'zentro 24 screen protector', ['Glass Screen Protector for Zentro 24']);
  check(false, 'zentro 24 screen protector', ['Lens Protector for Zentro 24']);
  // The same with the model in the product's name, where other words may stand beside it.
  check(true, 'zentro 15 case', ['Zentro 15 Case', 'Zentro 15 Magnetic Case', 'Zentro 15 Air Cushion Case', 'Zentro 15 Pro and Zentro 15 Case']);
  check(false, 'zentro 15 case', ['Zentro 15 Pro Case', 'Zentro 15 Plus Clear Case', 'Zentro Air 15 Case']);
  check(false, 'z5 case', ['Z5+ Case']);
  check(true, 'case for zentro 15', ['Clear Case for Zentro 15', 'Zentro 15 Case', 'Non-Slip Case for Zentro 15', 'Case for Zentro 15, Not Bulky', 'Case, Not Bulky, for Zentro 15']);
  check(false, 'case for zentro 15', ['Case for Zentro 15 Pro', 'Case for Zentro 14, Not for Zentro 15', 'Case for Zentro 14, Doesn’t Fit Zentro 15', 'Case for Zentro 14, Wont Fit Zentro 15']);
  check(true, 'vitamin d3 gummies', ['Vitamin D3 Plus K2 Gummies']);
});

test('a model after "for" can have its series, its kind of device, a generation or other models beside it', () => {
  const check = (expected, query, titles) => {
    for (const title of titles) assert.equal(namesRequestedProduct(query, { title }), expected, `${query} => ${title}`);
  };
  // The maker and the series, but not an accessory with its own model.
  check(true, 'z5 stand', ['Stand for Acme Z5', 'Stand for Acme Quux Z5', 'Stand for Console Z5']);
  check(true, 'acme z5 stand', ['Stand for Acme Quux Z5']);
  check(true, 'zentro air 13 sleeve', ['Sleeve for M4 Zentro Air 13']);
  check(false, 'acme z5 stand', ['Stand for Quux Z5']);
  check(false, 'z5 stand', ['Stand for Headset Z5', 'Stand for Controller Z5', 'Stand for Acme Headset Z5', 'Stand for Headset Acme Z5',
    'Stand for Acme Quux Zentro Z5', 'Stand for Old Acme Z5', 'Stand for Acme Mini Z5', 'Stand for Acme with Z5', 'Stand for Acme and Quux with Z5',
    'Stand for Acme X3 Z5', 'Stand for Tables - Z5', 'Stand for Racing Wheel Z5', 'Stand for Quux Glasses Z5', 'Stand for Quux Goggles Z5', 'Stand for Acme Ring Z5']);
  // The device that has the model.
  check(true, 'zentro v8 filter', ['Filter for Zentro V8 Vacuum', 'Filter for Zentro V8 Cordless Vacuum Cleaner, White', 'Filter for Zentro V7 and V8 Vacuums']);
  check(true, 'zentro v8 vacuum filter', ['Filter for Zentro V8 Vacuum']);
  check(true, 'z5 stand', ['Stand for Z5 Console', 'Stand for Z5 and Z4 Consoles']);
  check(false, 'zentro v8 filter', ['Filter for Zentro V8 Vacuum Charger', 'Filter for Zentro V8 Quux Vacuum']);
  // A generation.
  check(true, 'zentro 10 case', ['Case for Zentro 10 10th Generation', 'Case for Zentro 10 (10th Gen)', 'Case for Zentro 10 (10th Gen 2022), Black']);
  check(false, 'zentro 10 case', ['Case for Zentro 10 10th Generation Keyboard', 'Case for Zentro 10 (10th Generation) Stylus', 'Case for Zentro 10 (10th Gen Pro)',
    'Case for Zentro 10 Gen 2', 'Case for Zentro 10 10th Anniversary']);
  // Models of one series need no comma.
  check(true, 'v7 filter', ['Filter for Zentro V7 V8', 'Filter for V7 V8 V10, 2 Pack']);
  check(true, 'zentro v10 filter', ['Filter for Zentro V7 V8 V10', 'Filter for Zentro V7/V8/V10', 'Filter for Zentro V7, V8 and V10']);
  check(false, 'zentro v10 filter', ['Filter for Zentro V7 and Quux V10']);
  check(false, 'v10 max filter', ['Filter for V7 Max and V10', 'Filter for Acme Max V7, V10']);
  check(false, 'z5 stand', ['Stand for Z5 Z4 Controllers', 'Stand for Z5 G9', 'Stand for Z5 5G Ultra', 'Stand for Z5 Black Z4 Quux']);
  // Other platforms after the models.
  check(true, 'z5 headset', ['Quux Headset for Z5 Z4 PC', 'Quux Headset with Mic for Z5 Z4 PC', 'Headset for Z5 PC', 'Headset for Z5 Z4 Switch', 'Headset for Z5 Z4 PC Switch, Black',
    'Headset for Z5 PC Z4', 'Headset for PC Z5 Z4']);
  check(true, 'z4 controller', ['Cordless Controller for Z4 Z3 PC']);
  check(true, 'z5 racing wheel', ['Racing Wheel for Z5 Z4 PC']);
  check(false, 'z5 stand', ['Stand for Z5 PC Controllers', 'Stand for Z5 Switch Games', 'Stand for Z5 Z4 PC Quux', 'Stand for Z4 PC']);
  // A list can end in a name without a number.
  check(true, 'z5 headset', ['Headset for Z5/Z4/Quux', 'Headset for Z5 and Quux', 'Headset for Z5/Quux/Z4, Black']);
  check(false, 'z5 stand', ['Stand for Z5/Controller', 'Stand for Z5/Z4/Chargers', 'Stand for Z5 and Quux Controllers', 'Stand for Z5/Pro', 'Stand for Z4/Quux']);
  // The size can be the number of the model.
  check(true, 'zentro air 13 sleeve', ['Sleeve for Zentro Air 13 inch', 'Sleeve for Zentro Air 13-inch Laptop']);
  check(true, 'zentro air 13 inch sleeve', ['Sleeve for Zentro Air 13 inch', 'Sleeve for Zentro Air 13', 'Sleeve for Zentro Air 13-inch, Gray']);
  check(false, 'zentro air 13 inch sleeve', ['Sleeve for Zentro Air 15 inch', 'Sleeve for Zentro Pro 13 inch', 'Sleeve for Zentro Air']);
  check(false, 'zentro air 13 sleeve', ['Sleeve for Zentro Air 13 inch Charger', 'Sleeve for Zentro Air 13 cm']);
  check(false, 's25 case', ['Case for S25 inch']);
});

test('a replacement is the product when the request says what it is for', () => {
  const check = (expected, query, titles) => {
    for (const title of titles) assert.equal(namesRequestedProduct(query, { title }), expected, `${query} => ${title}`);
  };
  check(true, 'zentro v8 filter', ['Replacement Filter for Zentro V8', 'Fine Replacement Filter for Zentro V8, 2 Pack', 'Filter Replacement for Zentro V8',
    'Zentro V8 Replacement Filter', 'Spare Filter for Zentro V8 Vacuum']);
  check(true, 'filter for coffee maker', ['Replacement Filter for Coffee Maker']);
  check(true, 'zentro v8 replacement filter', ['Replacement Filter for Zentro V8', 'Zentro V8 Replacement Filter']);
  check(false, 'zentro v8 replacement filter', ['Filter for Zentro V8']);
  check(false, 'zentro v8 filter', ['Replacement Filter for Zentro V8 Charger', 'Replacement Filter Cover for Zentro V8', 'Filter, Replacement Battery for Zentro V8',
    'Replacement Toy Filter for Zentro V8', 'Replacement for Zentro V8 Filter']);
  // A part of the thing asked for.
  check(false, 'zentro v8 vacuum', ['Zentro V8 Vacuum - Replacement Filter', 'Zentro V8 Vacuum Replacement', 'Replacement Filter for Zentro V8 Vacuum', 'Zentro V8 Vacuum Replacement Head']);
  // Nothing says what it is for: a cup of a blender is not a travel mug.
  check(false, 'travel mug', ['Replacement Travel Mug for Blender']);
  check(false, 'mug with handle', ['Replacement Mug with Handle']);
  check(false, '12 cup carafe', ['Replacement 12 Cup Carafe for Coffee Maker']);
});

test('a length by width is compared when both give one', () => {
  const check = (expected, query, titles) => {
    for (const title of titles) assert.equal(namesRequestedProduct(query, { title }), expected, `${query} => ${title}`);
  };
  check(true, '8x10 picture frame', ['Picture Frame 8x10', 'Picture Frame, 10" x 8"', 'Picture Frame 8 × 10 Inch', 'Black Picture Frame', 'Picture Frame 5x7, 8x10',
    'Picture Frame 8x10x1', 'Picture Frame 8x10 Set of 2', 'Picture Frame 8x10, 4 Pack']);
  check(false, '8x10 picture frame', ['Picture Frame 5x7', 'Picture Frame, 11 x 14', 'Picture Frame 8.5x11', 'Picture Frame 20 x 25 cm', 'Picture Frame 5x7 Set of 4',
    'Picture Frame 8x8', 'Picture Hooks 8x10']);
  check(true, '8 x 10 picture frame', ['Picture Frame 8x10']);
  check(true, '8.5x11 picture frame', ['Picture Frame 8 1/2 x 11']);
  // Rugs: feet and inches, near a whole foot.
  check(true, '8x10 rug', ['Area Rug 7\'10" x 10\'', 'Area Rug 7\'6" x 9\'6"', 'Area Rug 8 ft x 10 ft', 'Area Rug 96 x 120 Inches', 'Area Rug, 0.5 Inch Thick']);
  check(false, '8x10 rug', ['Area Rug 5\'3" x 7\'', 'Area Rug 6\'7" x 9\'', 'Area Rug 7\'4" x 9\'4"', 'Area Rug 8\'6" x 10\'6"', 'Area Rug 5 x 8 ft', 'Area Rug 9x12']);
  check(true, '8 ft x 10 ft rug', ['Area Rug 8x10']);
  check(false, '8 ft x 10 ft rug', ['Area Rug 8 inch x 10 inch']);
  // One length asked for: a side must be that long.
  check(true, '20 inch throw pillow', ['Throw Pillow 20 x 20', '20 inch x 20 inch Throw Pillow', 'Throw Pillow 20", 19.5x19.5', 'Throw Pillow 20 Inch, 19.5x19.5']);
  check(false, '20 inch throw pillow', ['18 inch x 18 inch Throw Pillow', 'Throw Pillow 18x18', 'Throw Pillow 18x18 (Set of 20)']);
  check(true, '5 ft table', ['Folding Table 60 x 30 Inches', 'Folding Table, 5 ft']);
  check(false, '5 ft table', ['Folding Table 48 x 24 Inches']);
  check(true, '100 cm shelf', ['Wall Shelf 100 x 20 cm', 'Wall Shelf 1000 x 200 mm']);
  check(false, '18 inch x 18 inch pillow', ['Pillow 20 Inch']);
  // Not a length by width.
  check(true, '24 inch monitor', ['Monitor 1920 x 1080']);
  check(false, '10 ft cable', ['Cable, 6 ft x 2 Pack', 'Cable 6 ft x 2 Pack']);
  check(false, '2 ft cable', ['Cable, 6 ft x 2 Pack']);
  check(false, '8x10 photo paper', ['Photo Paper 5x7 Pack of 50']);
  check(true, '8x10x2 picture frame', ['Picture Frame 8x10']);
  check(false, '8x8 picture frame', ['Picture Frame 8x10']);
  // A size is not part of the name.
  check(true, 'throw pillow', ['Throw Pillow 18 x 18', 'Throw Pillow 18" x 18", Gray']);
});

test('removed rows are logged with their titles, and never with the search', async t => {
  const logged = [];
  t.mock.method(require('../src/logger'), 'info', (...args) => logged.push(args));
  const events = () => logged.splice(0).filter(([fields]) => fields?.event === 'clarify_rows_rejected');
  const long = 'Garden Hose '.repeat(30);
  const noise = ['Vitamin C Serum 30ml', 'Lipstick Set', 'Dog Leash', 'Down Jacket', 'Hiking Backpack'];
  await decide('garden trowel', ['Garden Trowel', long, ...noise].map((x, i) => row(x, i)));
  const [[fields], ...more] = events();
  assert.deepEqual(more, []);
  assert.deepEqual(fields, { event: 'clarify_rows_rejected', rejected: 6, kept: 1, titles: [long.slice(0, 120), ...noise.slice(0, 4)] });
  await decide('zentro garden trowel', [row('Yoga Mat')]);
  const text = JSON.stringify(events());
  assert.match(text, /Yoga Mat/);
  assert.doesNotMatch(text, /zentro|trowel/i);
  await decide('garden trowel', [row('Garden Trowel')]);
  process.env.FPM_CLARIFY_KEEPS_MATCHES = 'false';
  t.after(() => delete process.env.FPM_CLARIFY_KEEPS_MATCHES);
  await decide('garden trowel', [row('Yoga Mat')]);
  assert.deepEqual(events(), []);
});

test('gift, mission and scenario requests are unchanged', async () => {
  for (const query of ['best gift', 'gift ideas', 'what should i buy', 'water bottle for travel']) {
    const { intent, out } = await decide(query, [row('Gift Card'), row('Steel Water Bottle', 1)]);
    assert.ok(['gift', 'mission', 'scenario'].includes(intent.query_class));
    assert.deepEqual(out.products, []);
  }
});

const CLARIFY_PAGE = ['Garden Trowel, Wood Handle', 'Garden Trowel Set', 'Doll House Toy Set', 'Down Jacket', 'Lipstick Set'];
const withSwitchOff = async run => {
  process.env.FPM_CLARIFY_KEEPS_MATCHES = 'false';
  try { return await run(); } finally { delete process.env.FPM_CLARIFY_KEEPS_MATCHES; }
};

test('FPM_CLARIFY_KEEPS_MATCHES=false restores the question alone, and changes nothing else', async () => {
  const page = CLARIFY_PAGE.map((t, i) => row(t, i));
  await withSwitchOff(async () => assertAsked((await decide('garden trowel', page)).out, []));
  // FPM_CLARIFY_NEVER_EMPTY=false would also change pages like these.
  for (const query of ['running shoes', 'black dress', 'wool sweater']) {
    const rows = [row('Running Shoe'), row('Black Dress', 1), row('Wool Sweater', 2)];
    const on = (await decide(query, rows)).out;
    const off = await withSwitchOff(async () => (await decide(query, rows)).out);
    assert.ok(on.products.length, query);
    assert.deepEqual([titles(off), off.has_good_match, off.match_tier, off.clarification],
      [titles(on), on.has_good_match, on.match_tier, on.clarification]);
  }
});

test('the older FPM_CLARIFY_NEVER_EMPTY=false still means an empty page', async t => {
  const cached = require.cache[policyPath];
  t.after(() => { delete process.env.FPM_CLARIFY_NEVER_EMPTY; require.cache[policyPath] = cached; });
  process.env.FPM_CLARIFY_NEVER_EMPTY = 'false';
  delete require.cache[policyPath];
  const { out } = await decide('yoga mat', [row('Premium Yoga Mat 6mm')], require(policyPath).applyFindProductsMultiPolicy);
  assertAsked(out, []);
});

test('the match fields describe the kept rows, as they do for the same rows on a full page', async () => {
  const signals = out => [out.has_good_match, out.match_tier];
  const trowels = n => Array.from({ length: n }, (_, i) => row(`Garden Trowel ${i}`, i));
  const short = (await decide('garden trowel', trowels(3))).out;
  const full = (await decide('garden trowel', trowels(8))).out;
  assert.ok(short.clarification);
  assert.equal(full.clarification, undefined);
  assert.deepEqual(signals(short), signals(full));
  assert.deepEqual(signals((await decide('garden trowel', trowels(1))).out), [false, 'weak']);
});

test('a chat agent repeats the search for a scenario only when it got the question alone', async () => {
  const { uiChatBuildLoopBreakRetryArgs } = require('../src/server')._debug;
  const args = { operation: 'find_products_multi', payload: { search: { query: 'garden trowel' } } };
  const messages = [{ role: 'user', content: 'I want to buy a garden trowel' },
    { role: 'assistant', content: 'Which scenario?' }, { role: 'user', content: 'date' }];
  const page = CLARIFY_PAGE.map((t, i) => row(t, i));
  const alone = await withSwitchOff(async () => (await decide('garden trowel', page)).out);
  assert.ok(uiChatBuildLoopBreakRetryArgs(args, messages, alone));
  assert.equal(uiChatBuildLoopBreakRetryArgs(args, messages, (await decide('garden trowel', page)).out), null);
});

// One backend answer per test: a second search that is not served from the read cache fails.
const serveOnce = () => nock(base).post('/agent/v2/products/search').query(true).reply(200, { status: 'success',
  success: true, total: 5, has_more: false, products: CLARIFY_PAGE.map((t, i) => row(t, i, { source: 'external_seed',
    product_url: `https://shop.example/products/t${i}` })) });
async function search(path, args) {
  const { body } = await requestTo(server).post(path).send({ jsonrpc: '2.0', method: 'tools/call', id: 1,
    params: { name: 'search_catalog', arguments: args } }).expect(200);
  return body.result.structuredContent || JSON.parse(body.result.content[0].text);
}

test('the /mcp search returns the matching products with a page of five, and again from the cache', async () => {
  serveOnce();
  for (let i = 0; i < 2; i++) {
    const page = await search('/mcp', { query: 'garden trowel', market: 'US', page_size: 5 });
    assert.deepEqual(titles(page), CLARIFY_PAGE.slice(0, 2));
    assert.ok(page.clarification?.question);
    assertAsked(lane.last, CLARIFY_PAGE.slice(0, 2));
    assert.equal(page.total, 2);
  }
});

test('the /ucp/mcp search returns the matching products', async () => {
  serveOnce();
  const page = await search('/ucp/mcp', { meta: { 'ucp-agent': { profile: 'https://agent.example/.well-known/ucp-agent' } },
    catalog: { query: 'garden trowel', context: { address_country: 'US' }, pagination: { limit: 5 } } });
  assert.deepEqual(titles(page), CLARIFY_PAGE.slice(0, 2));
});
