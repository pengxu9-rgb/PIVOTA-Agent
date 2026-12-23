'use strict';

// A page of six or more rows from one area passes the quality gate whatever the rows are. With SEARCH_ONLY_REQUESTED_PRODUCT=1
// a non-beauty page keeps only the rows that could be the product asked for.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');
const base = 'https://only-requested.example';
const { server, port } = holdLoopbackPort();
const SWITCH = 'SEARCH_ONLY_REQUESTED_PRODUCT';

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', COMMERCE_READ_CACHE_ENABLED: '0', AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: base, PIVOTA_API_KEY: 'catalog-service-fixture',
  SELF_INVOKE_BASE: 'http://127.0.0.1:' + port,
});
for (const name of [SWITCH, 'MCP_GENERAL_CATALOG_SEARCH_ENABLED', 'FPM_CLARIFY_NEVER_EMPTY', 'FPM_CLARIFY_KEEPS_MATCHES',
  'PUBLIC_READ_MCP_ENABLED', 'DATABASE_URL']) delete process.env[name];
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);

const { applyFindProductsMultiPolicy, buildFindProductsMultiContext } = require('../src/findProductsMulti/policy');
const { namesRequestedProduct, couldBeRequestedProduct } = require('../src/services/requestedProduct');
server.on('request', require('../src/server'));
test.afterEach(() => { nock.cleanAll(); delete process.env[SWITCH]; });
test.after(() => {
  nock.enableNetConnect();
  server.close();
  server.closeAllConnections();
});

// The shared description is what makes a page look like one area to the gate.
const row = (title, i = 0) => ({ product_id: 'p' + i, merchant_id: 'm1', title, price: 20, currency: 'USD', in_stock: true,
  description: 'Everyday makeup and care.', source: 'external_seed', product_url: `https://shop.example/products/t${i}` });
const titles = out => out.products.map(p => p.title);
async function decide(query, products, on = '1', metadata = {}, context) {
  const { intent, adjustedPayload } = await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US', limit: products.length } }, metadata: {} });
  process.env[SWITCH] = on;
  const out = applyFindProductsMultiPolicy({ intent, rawUserQuery: query, requestPayload: { ...adjustedPayload, ...(context && { context }) }, metadata,
    response: { status: 'success', success: true, products: structuredClone(products) } });
  delete process.env[SWITCH];
  return { intent, out };
}
const SOAP = ['Mandarin Dish Soap 16 oz (Case of 12)', 'Fragrance Free Dish Soap (Case of 12)', 'Beard Oil 2 oz - Case of 49',
  'Queen Duvet Cover and Pillow Case', 'Bathroom Tumbler (Case of 12)', 'Lash Serum Travel Case', 'Pencil Case, Canvas'];
const page = list => list.map((title, i) => row(title, i));

test('a full page of other products is a miss, with the same answer as an empty page', async () => {
  assert.deepEqual(titles((await decide('phone case', page(SOAP), '')).out), SOAP);
  const { out } = await decide('phone case', page(SOAP));
  assert.deepEqual(titles(out), []);
  const empty = (await decide('phone case', [])).out;
  for (const field of ['total', 'reply', 'clarification', 'reason_codes', 'has_good_match', 'match_tier']) assert.deepEqual(out[field], empty[field], field);
  assert.equal(out.metadata.search_decision.final_decision, empty.metadata.search_decision.final_decision);
});

test('the right rows of a full page stay, in their order, without a question', async () => {
  const mixed = [SOAP[0], 'Clear Phone Case, Shockproof', ...SOAP.slice(1, 5), 'Leather Case for Phones', SOAP[5]];
  const { out } = await decide('phone case', page(mixed));
  assert.deepEqual(titles(out), ['Clear Phone Case, Shockproof', 'Leather Case for Phones']);
  assert.equal(out.clarification, undefined);
});

test('clothing and scenario searches are judged too', async () => {
  for (const [query, wanted, others] of [
    ['white sneakers', 'Low Top Sneaker - White', ['Whitening Toothpaste', 'Extreme White Emulsion', 'White Peel Pads', 'White Tea Soap', 'White Musk Mist', 'Snow White Mask']],
    ['camping tent', 'Four Person Tent for Camping', ['Best Year Journal', 'Setting Powder', 'Winter Glow Gift Set', 'Down Balm', 'Coat of Color Polish', 'Jacket Brush']]]) {
    const { out } = await decide(query, page([...others, wanted]));
    assert.deepEqual(titles((await decide(query, page([...others, wanted]), '')).out), [...others, wanted], query);
    assert.deepEqual(titles(out), [wanted], query);
    assert.deepEqual(titles((await decide(query, page(others))).out), [], query);
  }
});

test('other products are not put back for a known occasion, and nothing counts them', async () => {
  const context = { resolved_slots: { scenario: 'camping' } };
  const { out } = await decide('camping tent', page(SOAP), '1', { ambiguity_score_pre: 0.9 }, context);
  assert.equal(out.metadata.search_decision.post_quality.context_fail_open_applied, true);
  assert.deepEqual(titles(out), []);
  const empty = (await decide('camping tent', [], '1', { ambiguity_score_pre: 0.9 }, context)).out;
  for (const field of ['total', 'reply', 'clarification', 'reason_codes', 'has_good_match', 'match_tier']) assert.deepEqual(out[field], empty[field], field);
  const { domain_condenser: _, ...decision } = out.metadata.search_decision; // how many rows came in, before any check
  const { domain_condenser: __, ...emptyDecision } = empty.metadata.search_decision;
  assert.deepEqual(decision, emptyDecision);
});

test('hundreds of tags do not slow a page down, and the first ones are read', () => {
  const tags = ['Phone cases', ...Array.from({ length: 300 }, (_, i) => `tag number ${i}`)];
  assert.equal(couldBeRequestedProduct('phone case', { title: 'Clear, Shockproof', tags }), true);
  assert.equal(couldBeRequestedProduct('phone case', { title: 'Clear, Shockproof', tags: tags.reverse() }), false);
});

test('off, unset or any other value changes nothing', async () => {
  for (const query of ['phone case', 'white sneakers', 'camping tent', 'garden trowel', 'gift ideas']) {
    const rows = page([...SOAP, 'White Peel Pads', 'Best Year Journal']);
    const unset = (await decide(query, rows, '')).out;
    for (const value of ['0', 'true', 'on', '2']) assert.deepEqual((await decide(query, rows, value)).out, unset, `${query} ${value}`);
  }
});

test('beauty, pet, gift and mission searches, other languages and wide requests are not judged', async () => {
  // Each page says a word of its search, or today's gate would already empty it.
  for (const [query, word] of [['red lipstick', 'Red Lip'], ['dog bowl', 'Dog'], ['christmas gift watch', 'Gift'], ['gift watch case', 'Gift'],
    ['packing list for camping', 'Camping'], ['what to wear hiking', 'Hiking'], ['kitchen gadgets', 'Kitchen'], ['bowls and plates', 'Plates'],
    ['funda para telefono', 'Telefono'], ['schutz für telefon', 'Telefon'], ['手机壳', '手机壳']]) {
    const rows = page(['Hand Soap', 'Dish Soap', 'Bar Soap', 'Foam Soap', 'Face Soap', 'Body Soap', 'Mild Soap'].map(soap => `${word} ${soap}`));
    const off = titles((await decide(query, rows, '')).out);
    assert.ok(off.length, `${query}: nothing to compare`);
    assert.deepEqual(titles((await decide(query, rows)).out), off, query);
  }
});

test('a search planned by the beauty side is left to it, whatever its words are', async () => {
  const metadata = { semantic_contract: { owner: 'aurora_reco_planner', planner_mode: 'step_first', request_class: 'step_discovery',
    source_surface: 'aurora_beauty_strict' } };
  const rows = page(['Rich Day Cream', 'Gel Cream', 'Night Cream', 'Hand Cream', 'Face Cream', 'Body Cream']);
  const [planned, plannedOff] = [(await decide('dry patches overnight rescue', rows, '1', metadata)).out, (await decide('dry patches overnight rescue', rows, '', metadata)).out];
  assert.ok(planned.products.length);
  assert.deepEqual(titles(planned), titles(plannedOff));
  assert.deepEqual(titles((await decide('dry patches overnight rescue', rows)).out), []);
});

test('a listing is out only when its own product is something else', () => {
  const check = (expected, query, ...list) => list.forEach(item => {
    const listing = typeof item === 'string' ? { title: item } : item;
    assert.equal(couldBeRequestedProduct(query, listing), expected, `${query} => ${listing.title}`);
  });
  // Any order, plurals, joined or split words, one slip, accents, and the words of the category or the brand.
  check(true, 'phone case', 'Case for Phones', 'Phone-Case Clear', { title: 'Clear Case', product_type: 'Phone Cases' }, { title: 'Clear Case', tags: ['phone'] });
  check(true, 'nightstand', 'Oak Night Stand', 'Night Stand Oak'); check(true, 'night stand', 'Oak Nightstand');
  check(true, 'coffe table', 'Oak Coffee Table'); check(true, 'umbrela', 'Folding Umbrellas'); check(true, 'blnaket', 'Wool Blanket');
  check(true, 'cafetière', 'Glass Cafetiere'); check(true, 'pâté', 'Duck Pate'); check(true, 'zentro lamp', { title: 'Desk Lamp', brand: 'Zentro' }); check(true, 'zentro phone case', { title: 'Case for Phones', brand: 'Zentro' });
  // The same thing with other describing words, wherever the title says what it is.
  check(true, 'trash can', 'Slim Garbage Can with Lid - 10 Gal - Black'); check(true, 'throw blanket', 'Zentro | Fleece Blanket Oak | Grey');
  check(true, 'standing desk', 'Zentro Sit Stand Desk with Memory'); check(true, 'winter coat', 'Belted Raincoat'); check(true, 'black belt', 'Brown Belt');
  check(true, 'leather sofa', 'Fabric Couch'); check(true, 'scented candle', 'Soy Candle, 8 oz'); check(true, 'floor lamp', { title: 'Zentro Arc 3', category_path: 'Home > Lighting > Lamps' });
  check(true, 'running shoes', 'Trail Sneakers', 'Road Trainers, Blue'); check(true, 'crossbody bag', 'Mini Shoulder Purse');
  check(true, 'string lights outdoor', 'Globe Lights, 20 ft');
  // The product may come first, but the word beside the last one is only part of a name.
  check(true, 'sneakers arch support', 'White Canvas Sneakers'); check(false, 'sneakers arch support', 'Arch Balm');
  check(false, 'water bottle', 'Micellar Water'); check(false, 'insulated water bottle', 'Rose Water');
  // Its own product is something else.
  check(false, 'phone case', ...SOAP); check(false, 'desk lamp', 'Daily Desk Pad', 'Lamp Oil'); check(false, 'cutting board', 'Farm Board Book');
  check(false, 'scented candle', 'Scented Soap', 'Candle Holder'); check(false, 'laptop', 'Laptop Stand'); check(false, 'crossbody bag', 'Cross Stitch Journal');
  check(false, 'running shoes', 'Shoe Polish', 'Running Late Mascara');
  // The describing words are what makes a case or a stand the one asked for.
  check(false, 'laptop stand', 'Cake Stand'); check(false, 'throw pillow covers', 'Seat Cover');
  // An extra that comes with it is not the product, and a word that only describes is not either.
  check(true, 'camping chair', 'Folding Camping Chair with Cup Holder, Blue'); check(true, 'toilet brush', 'Toilet Brush and Holder, White');
  check(true, 'tablet case', 'Tablet Keyboard Case | Pencil Holder'); check(false, 'phone', 'Phone Holder Black'); check(false, 'sofa', 'Cover for Sofa');
  check(true, 'blender portable rechargeable', 'Mini Blender for Shakes'); check(true, 'raincoat hooded', 'Kids Rain Coat with Hood');
  check(false, 'raincoat hooded', 'Hooded Bath Towel'); check(false, 'side table', 'Side Serum'); check(true, 'spice grinder', 'Salt and Pepper Grinder');
  check(true, 'noise cancelling headphones', "Zentro Over-Ear Headphones"); check(true, 'sandals platform', 'Wedge Sandals, Cork');
  check(true, 'wireles charger', 'Wireless Charger, 15W'); check(true, 'zentro desk lamp price', 'Reading Lamp'); check(false, 'desk lamp reviews', 'Desk Pad');
  // Two slips, a short word or another first letter is another word.
  check(false, 'blanket', 'Bracket'); check(false, 'lamp', 'Lamb'); check(false, 'chair', 'Stair Rail'); check(false, 'table', 'Cable'); check(false, 'leather boots', 'Healthy Roots'); check(false, 'dress shirt', 'Summer Dress');
  // Nothing to judge by: a class of things, one occasion, only a color, a sentence, two products, another language, no title.
  check(true, 'kitchen gadgets', 'Garlic Press'); check(true, 'shoes', 'Suede Loafers', 'Zentro Runner 3'); check(true, 'beach', 'Sun Hat'); check(true, 'black', 'Red Dress');
  check(true, 'warm gloves that work with touch screens', 'Screen Wipes'); check(true, 'bowls and plates', 'Set of 4 Bowls');
  check(true, '手机壳', 'Dish Soap'); check(true, 'zapatos para mujer', 'Dish Soap'); check(true, 'phone case', { price: 1 });
  assert.equal(couldBeRequestedProduct('zentro vacuum', { title: 'Cordless Vacuum' }, ['Zentro']), true);
  assert.equal(couldBeRequestedProduct('zentro vacuum', { title: 'Zentro Mug' }, ['Zentro']), false);
  assert.equal(couldBeRequestedProduct('zentro', { title: 'Dish Soap' }, ['Zentro']), true);
});

test('every row the stricter rule keeps beside a question stays', () => {
  for (const [query, title] of [['desk', 'Standing Desk, Adjustable Height'], ['usb charging cable', 'USB-C charging cable'],
    ['zentro v8 filter', 'Fine Replacement Filter for Zentro V8, 2 Pack'], ['stainless steel water bottle', 'Water Bottle Stainless Steel'], ['toy piano', 'Toy Piano'], ['tv stand', 'TV Stand for 65 Inch TVs']]) {
    assert.equal(namesRequestedProduct(query, { title }), true);
    assert.equal(couldBeRequestedProduct(query, { title }), true);
  }
});

test('the removed titles are logged once, and never the search', async t => {
  const logged = [];
  t.mock.method(require('../src/logger'), 'info', (...args) => logged.push(args));
  const events = () => logged.splice(0).filter(([fields]) => fields?.event === 'other_products_removed').map(([fields]) => fields);
  await decide('zentro phone case', page(SOAP));
  assert.deepEqual(events(), [{ event: 'other_products_removed', rejected: 7, kept: 0, titles: SOAP.slice(0, 5) }]);
  await decide('phone case', page([...SOAP, 'Clear Phone Case']));
  assert.deepEqual(events(), [{ event: 'other_products_removed', rejected: 7, kept: 1, titles: SOAP.slice(0, 5) }]);
  await decide('phone case', page(['Clear Phone Case']));
  await decide('phone case', page(SOAP), '');
  assert.deepEqual(events(), []);
});

async function search(path, args) {
  const { body } = await requestTo(server).post(path).send({ jsonrpc: '2.0', method: 'tools/call', id: 1,
    params: { name: 'search_catalog', arguments: args } }).expect(200);
  return body.result.structuredContent || JSON.parse(body.result.content[0].text);
}
test('both partner doors leave the other products out, and only with the setting', async () => {
  const wanted = 'Clear Phone Case';
  for (const [path, args] of [['/mcp', { query: 'phone case', market: 'US', page_size: 10 }],
    ['/ucp/mcp', { meta: { 'ucp-agent': { profile: 'https://agent.example/.well-known/ucp-agent' } },
      catalog: { query: 'phone case', context: { address_country: 'US' }, pagination: { limit: 10 } } }]]) {
    for (const [on, expected] of [['1', [wanted]], ['', [...SOAP, wanted]]]) {
      nock(base).post('/agent/v2/products/search').query(true).reply(200, { status: 'success', success: true, total: 8, has_more: false,
        products: page([...SOAP, wanted]) });
      process.env[SWITCH] = on;
      const out = await search(path, args);
      assert.deepEqual(titles(out), expected, `${path} ${on}`);
      if (path === '/mcp') assert.equal(out.total, expected.length);
    }
  }
});
