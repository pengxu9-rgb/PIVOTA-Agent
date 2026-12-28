'use strict';

// Real policy + hosted serve + partner projection. All products, accounts,
// pages and links are synthetic. No database, model or store request.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const original = process.env;
process.env = { NODE_ENV: 'test', SEARCH_BUDGET_REQUIRE_MARKER: '1', SEARCH_ONLY_REQUESTED_PRODUCT: 'strict' };
nock.disableNetConnect();
const policy = require('../src/findProductsMulti/policy');
let door, partner, incomplete;
before(async () => {
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  partner = await import('../mcp-server/src/partnerSearchAnswer.js');
  incomplete = (await import('../mcp-server/src/catalogOptionProof.js')).incompleteCatalog;
});
after(() => { process.env = original; nock.enableNetConnect(); });

const agent = 'agent_0123456789abcdef';
const pilot = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID';
const guard = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_MODEL_GUARD';
const canon = 'Canon EOS R50 微单相机单机身';
const sony = 'Sony WH-1000XM5 交換用イヤーパッド';
const seed = (title, fields = {}) => ({ title, source: 'external_seed', platform: 'external',
  price: 15, currency: 'USD', in_stock: true, ...fields });
const unrelated = [
  seed('Dasique Multi Quad Shadow', { brand: 'Dasique' }),
  seed('Pink Himalayan Salt Scrub', { brand: 'Eco By Sonya', destination_url: 'https://ecobysonya.example/products/scrub' }),
];
const source = [{ id: 'gid://shopify/p/example', title: 'Test item', variants: [{
  id: 'gid://shopify/ProductVariant/42?shcgid=fixture&shclid=click', url: 'https://store.example/products/one',
  seller: { domain: 'store.example' }, title: 'A', price: { amount: 1000, currency: 'USD' }, availability: { available: true },
}] }];
const page = (products = unrelated) => ({ status: 'success', success: true,
  products, results: products, page: 1, page_size: 5, total: products.length, has_good_match: true,
  match_confidence: 1, match_tier: 'medium', reply: 'Old lead', reason_codes: ['NEEDS_CLARIFICATION'],
  metadata: { request_id: 'req', search_decision: { clarify_triggered: false, final_decision: 'products_returned' } },
  pagination: { total_count: products.length, limit: 5, offset: 0, page: 1, total_pages: 1, has_more: false } });

async function run({ query = canon, primary = page(), config, auth, args, result = source, change, broker } = {}) {
  const env = { MCP_CATALOG_TESTERS_JSON: '[["fixture",1,2,true]]', MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, [pilot]: agent, [guard]: '1', ...config };
  const calls = [], log = [];
  const serve = door.createGlobalCatalogServe({ env, search: payload => {
    calls.push(payload);
    return result;
  }, log: { info: entry => log.push(entry) } });
  const context = { auth_mode: 'mcp_oauth', hostedAgentId: () => agent, activeCatalogTesterId: () => agent, ...auth };
  const view = door.globalCatalogServeSurface({ tools: [], callTool: () => { change?.(env); return primary; } },
    { serve, invokeContext: () => context });
  const raw = await view.callTool('search_catalog', { query, market: 'US', page_size: 5, page: 1, ...args }, {}, broker);
  return { raw, out: partner.partnerSearchAnswer(raw), calls, log };
}

test('the primary policy can score unrelated seeds at 1, but the single hosted tester no longer sees them', async () => {
  for (const query of [canon, 'Canon EOS R50 ミラーレスカメラ ボディのみ', 'Canon EOS R50 미러리스 카메라 바디 단품',
    'Sony WH-1000XM5 替換耳墊', sony, 'Sony WH-1000XM5 교체용 이어패드']) {
    const isSony = query.startsWith('Sony');
    const titles = isSony ? ['Pink Himalayan Salt Scrub', 'Exfoliating Glove', 'Lemongrass Natural Deodorant', 'Body Milk']
      : ['Shadow Palette', 'Multi Quad Shadow', 'Blending Mood Cheek', 'Silky Veil Blush', 'Souffle Color Pot'];
    const products = titles.map((title, i) => seed(title, { brand: isSony ? 'Eco By Sonya' : 'Dasique', product_id: 'item' + i,
      merchant_id: 'm', category: 'external', product_url: 'https://example.test/products/item' + i }));
    const { intent, adjustedPayload } = await policy.buildFindProductsMultiContext({
      payload: { search: { query, market: 'US', limit: 5 } }, metadata: {} });
    const primary = policy.applyFindProductsMultiPolicy({ intent, rawUserQuery: query, requestPayload: adjustedPayload,
      metadata: { brand_query_detected: isSony }, response: page(products) });
    assert.equal(primary.products.length, products.length, query);
    assert.equal(primary.has_good_match, true);
    assert.equal(primary.match_confidence, 1);
    if (isSony) assert.ok(primary.reason_codes.includes('BRAND_QUERY_BYPASS_AMBIGUITY'));
    const cached = structuredClone(primary);
    const baseline = await run({ query, primary, config: { [guard]: undefined } });
    assert.equal(baseline.raw.products, primary.products);
    const { out, raw, calls, log } = await run({ query, primary });
    assert.deepEqual(out.products, []);
    assert.deepEqual(raw.results, []);
    assert.equal(out.has_good_match, false);
    assert.equal(out.match_confidence, 0);
    assert.equal(out.metadata.request_id, 'req');
    assert.equal(out.metadata.search_decision.clarify_triggered, false);
    assert.equal(out.metadata.partial, undefined);
    assert.equal(raw.metadata.search_decision.final_decision, 'no_candidates');
    assert.equal(out.empty_reason, undefined);
    assert.equal(out.reply, undefined);
    assert.equal(out.match_tier, undefined);
    assert.match(out.note, /withheld/);
    assert.equal(out.total, 0);
    assert.equal(out.pagination.total_count, 0);
    assert.equal(out.shopify_catalog_results.length, 1);
    const listings = answer => answer.shopify_catalog_results.map(({ observed_at, ...item }) => item);
    assert.deepEqual(listings(out), listings(baseline.out));
    assert.equal(out.shopify_catalog_note, baseline.out.shopify_catalog_note);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].query, query);
    assert.equal(log[0].own_left_out, products.length);
    assert.doesNotMatch(JSON.stringify([out.note, log]), /Canon|Sony|Dasique|Scrub|fixture|store\.example/);
    assert.deepEqual(primary, cached);
  }
});

test('empty supplier results do not validate an empty primary or invalidate the next page', async () => {
  const primary = page();
  Object.assign(primary.pagination, { has_more: true, total_pages: 4, next_cursor: 'next' });
  const { raw, out } = await run({ primary, result: [] });
  assert.equal(out.empty_reason, 'filtered_out');
  assert.equal(raw.metadata.rows_withheld, true);
  assert.equal(out.total, undefined);
  assert.deepEqual(out.pagination, { limit: 5, offset: 0, page: 1, has_more: true, total_pages: 4, next_cursor: 'next' });
  assert.equal(out.reply, undefined);
  assert.equal(out.shopify_catalog_note, undefined);
  assert.deepEqual((await run({ primary, result: Object.assign([...source], { [incomplete]: true }) })).out.products, []);
});

test('preserve local offers, model evidence across fields, variants, and the winner of deduplication in order', async () => {
  const kept = [
    { ...seed('Local offer'), source: 'merchant' }, seed('Sony Replacement Pads'), seed('WH 1000 XM5 cushion'),
    seed('Cushion', { variants: [{ sku: 'wh1000xm5' }] }), seed('Cushions', { model: '1000XM5' }),
    seed('Blue', { description: 'Fits WH-1000XM5' }), seed('ソニー イヤーパッド'), seed('Pads', { brand: 'Sony' }),
    seed('Generic', { offers: [{ selected_options: [{ value: 'WH-1000XM5' }] }] }),
    seed('A cushion', { product_url: 'https://store.example/products/one' }),
    seed('Uncertain', { description: 'x'.repeat(40000) }),
  ];
  const primary = page([unrelated[1], ...kept]);
  const { out, raw } = await run({ query: sony, primary });
  assert.deepEqual(out.products, kept);
  assert.deepEqual(raw.results, kept);
  assert.equal(out.total, kept.length);
  assert.equal(out.pagination.total_count, kept.length);
  assert.equal(out.shopify_catalog_results, undefined, 'do not present a duplicate as a second listing');
  assert.equal(out.reply, undefined);
  assert.equal(out.has_good_match, false);
  for (const query of ['Canon EOS R50 mirrorless camera body only', canon]) {
    const match = seed('Exact R-50', { variants: [{ title: 'Black' }] });
    assert.deepEqual((await run({ query, primary: page([unrelated[0], match]) })).out.products, [match]);
  }
});

test('descriptor overlap and internal query echoes are not product evidence', async () => {
  const primary = page([seed('Body Milk'), seed('Reusable Cotton Pads'), seed('Hair Conditioner 500 ml'),
    seed('Skin Moisturizer 50ml'), seed('Daily Cleanser 50g'),
    seed('Palette', { attributes: { pivota: { relevance: { matched_query: sony } } } })]);
  for (const query of ['Canon EOS R50 mirrorless camera body only', 'Sony WH-1000XM5 replacement ear pads', sony]) {
    assert.deepEqual((await run({ query, primary })).out.products, []);
  }
});

test('protect compatibility and partial options, preserve continuation and remove contradictory totals', async () => {
  const keep = [seed('Cushions', { attributes: { pivota: { compat: { models: ['WH-1000XM5'] } } } }),
    seed('Replacement Earpads', { attributes: { pivota: { visible_option_labels: ['WH-1000XM5'] } } }),
    seed('Replacement Earpads', { platform_product_id: 'sku-WH-1000XM5' }),
    seed('Travel pads', { listed_options: ['1000XM5'] }), seed('Soft pads', { external_product_id: 'WH1000XM5' }),
    seed('Ear pads', { variants_incomplete: true }), seed('Ear pads', { variants_count: 4, variants: [] })];
  const primary = page([...keep, ...unrelated]);
  Object.assign(primary.pagination, { next_page: 2, hasMore: true, total: primary.total });
  const { raw } = await run({ query: sony, primary });
  assert.deepEqual(raw.products, keep);
  assert.equal(raw.pagination.total, undefined);
  assert.equal(raw.pagination.total_count, undefined);
  assert.equal(raw.pagination.next_page, 2);
  assert.equal(raw.pagination.hasMore, true);
});

test('the requested model can follow a description in any of the four languages', async () => {
  const canonical = { source: 'canonical_chain', platform: 'external_seed' };
  const title = 'Zenon AB-1200XY5';
  const deep = { a: { b: { c: { d: { e: { f: { label: title } } } } } } };
  const noise = [
    seed('Hand soap for dry skin', { offers: [{ payment_offer_evidence: deep }] }),
    seed('Body lotion', { offers: [{ promotions: [{ label: title }] }] }),
    seed('An unrelated product', canonical),
    seed('Zenon AB-1200XY4', { offers: [{ price: '5' }] }), seed('Zenon AB-1200XY50'),
  ];
  const kept = [
    seed('AB 1200 XY 5'), seed('Pads', { ...canonical, electronics_meta: { model: 'AB1200XY5' } }),
    seed('Zenon AB-1200XY4/5'), seed('Zenon AB-1200XY4/XY5'), seed('Zenon AB-1200XY4 and XY5'),
    seed('Zenon AB-1200XY4', { listed_options: ['XY5'] }),
    seed('Zenon AB-1200XY4 pads', { variants: [{ sku: 'AB‑1200XY5' }] }),
    seed('Zenon AB-1200XY4 pads', { offers: [{ selected_options: [{ value: '1200XY5' }] }] }),
    seed('Zenon AB-1200XY4', { brand: 'Zenon', variant_count: 3, variants: [] }),
    seed('Spare pads', { visible_option_labels: ['AB-1200XY5'] }),
    seed('An unknown title', { offers: [{ specifications: deep }] }),
    seed('Other local product', { source: 'canonical_chain', platform: 'shopify' }),
  ];
  const primary = page([...noise, ...kept]);
  const cached = structuredClone(primary);
  for (const query of ['Replacement pads for ' + title, '替换耳垫' + title, '交換用イヤーパッド ' + title, '교체용 이어패드 ' + title]) {
    const { raw, out, calls, log } = await run({ query, primary });
    assert.deepEqual(out.products, kept, query);
    assert.equal(raw.results, raw.products);
    assert.equal(out.has_good_match, false);
    assert.equal(out.reply, undefined);
    assert.equal(out.total, kept.length);
    assert.deepEqual(calls.map(call => call.query), [query]);
    assert.equal(log[0].own_left_out, noise.length);
    assert.doesNotMatch(JSON.stringify([out.note, log]), /Zenon|1200XY|Hand soap|Body lotion/);
    assert.deepEqual(primary, cached);
  }
});

test('one conflicting number only defeats a name when no compatible option could remain', async () => {
  const wrong = seed('Zenon AXC R10 camera', { brand: 'Zenon' });
  const kept = [seed('AXC R-20'), seed('Zenon camera'), seed('Zenon AXC R10/20 camera'),
    { ...wrong, offers_count: 2, offers: [] },
    { ...wrong, compatibility: { models: ['R20'] } },
    { ...wrong, model_number: 'R20' },
    { ...wrong, product_url: 'https://store.example/products/one' }];
  const primary = page([wrong, ...kept]);
  primary.pagination.next_cursor = 'keep';
  for (const query of ['camera body Zenon AXC R20', '相机机身 Zenon AXC R20', 'カメラ本体Zenon AXC R20', '카메라 바디 Zenon AXC R20']) {
    const { out } = await run({ query, primary });
    assert.deepEqual(out.products, kept, query);
    assert.equal(out.total, undefined);
    assert.equal(out.pagination.next_cursor, 'keep');
    assert.equal(out.shopify_catalog_results, undefined);
  }
});

test('a model in an exclusion or comparison cannot hide its alternatives or rewrite the page', async () => {
  const camera = 'Zenon AXC R20', phones = 'Zenon AB-1200XY5';
  const primary = page([seed('Other mirrorless camera'), seed(camera), seed('Other headphones'), seed(phones)]);
  primary.pagination.next_cursor = 'preserve';
  const original = structuredClone(primary);
  for (const query of [
    'Camera other than ' + camera, 'Anything but ' + camera, 'alternatives to ' + phones,
    'camera apart from ' + camera, camera + ' excluded', 'lens OTHER   THAN ' + camera,
    '除了' + camera, '相机 除了 ' + camera, '耳机 除了 ' + phones, '别买' + camera, camera + ' 和 Other',
    'カメラ ' + camera + ' を除いて', camera + 'を除いたカメラ', '避けたい ' + camera,
    camera + 'じゃないカメラ', camera + ' と Other', '카메라 ' + camera + ' 빼고',
    '헤드폰 ' + phones + ' 대신', '헤드폰 ' + phones + ' 빼고', camera + '아닌 카메라',
    camera + '와 Other', 'Other Z30; ' + camera, 'Other Z 30 ' + camera, camera + ' (R10)',
    camera + ' R-10.', camera + '　R10。', phones + ' (XY4)', '기타 ' + phones + ' 제 외',
    'Other vs ' + camera, 'Other versus ' + camera, 'compare Other with ' + camera,
    'similar to ' + camera, 'camera like ' + camera, 'better than ' + camera, 'no ' + camera,
    '另一台相机 对比 ' + camera, '类似' + camera, camera + ' 跟另一台比较',
    '別のカメラ ' + camera + ' と比較', camera + 'に似たカメラ', camera + 'より安いカメラ',
    '카메라 ' + camera + ' 비교', '카메라 ' + camera + ' 보다 좋은', camera + ' 싫어요',
    '비슷한 ' + camera, '대안 ' + camera + ' 비 교', camera + '와 비슷한 것',
  ]) {
    const { raw, out, log } = await run({ query, primary });
    assert.equal(raw.products, primary.products, query);
    assert.equal(raw.pagination, primary.pagination, query);
    assert.equal(raw.match_confidence, primary.match_confidence, query);
    assert.equal(raw.reply, primary.reply, query);
    assert.deepEqual(out.products, primary.products, query);
    assert.ok(!log.some(e => e.own_left_out > 0), query);
    assert.deepEqual(primary, original, query);
  }
});

test('a model in a refusal cannot erase an alternative, even if it is the only result', async () => {
  for (const [model, alternative, queries] of [
    ['Canon EOS R50', 'Nikon Mirrorless Camera', [
      '相机 不考虑 Canon EOS R50', '相机 Canon EOS R50 不需要', '相机 Canon EOS R50 不考虑',
      'カメラ Canon EOS R50 はいらない', 'カメラ Canon EOS R50 は不要',
      '카메라 Canon EOS R50 원하지 않아요', '카메라 Canon EOS R50 안 사고 싶어요',
      'Mirrorless camera anything except Canon EOS R50', 'Mirrorless camera excluding Canon EOS R50',
    ]],
    ['Sony WH-1000XM5', 'Bose Wireless Headphones', [
      '헤드폰 Sony WH-1000XM5 원하지 않아요', '헤드폰 Sony WH-1000XM5 빼고',
    ]],
    ['Zenon AXC R20', 'Other camera', [
      '不考慮Zenon AXC R20', 'Zenon AXC R20不需要', '相机不接受Zenon AXC R20',
      'Zenon AXC R20はいらない', '要らないZenon AXC R20', 'Zenon AXC R20 필요하지않습니다',
      '안 살래요 Zenon AXC R20', 'Zenon AXC R20 원하지 않음',
      '相機 Zenon AXC R20 暫時保留', '카메라 Zenon AXC R20 고민 중',
      'camera Zenon AXC R20 undecided', 'カメラ Zenon AXC R20 検討中',
      '相機 不 選 Zenon AXC R20', 'カメラ Zenon AXC R20 は要りません',
      '카메라 Zenon AXC R20 안사고싶어요',
    ]],
  ]) {
    for (const query of queries) {
      for (const rows of [[seed(alternative)], [seed(model), seed(alternative)]]) {
        const primary = page(rows);
        const snapshot = structuredClone(primary);
        const { raw, out, log, calls } = await run({ query, primary });
        assert.equal(raw.products, rows, query);
        assert.equal(raw.results, rows, query);
        assert.equal(raw.pagination, primary.pagination, query);
        assert.equal(raw.metadata, primary.metadata, query);
        assert.equal(raw.match_confidence, primary.match_confidence, query);
        assert.equal(raw.reply, primary.reply, query);
        assert.deepEqual(out.products, rows, query);
        assert.ok(!log.some(e => e.own_left_out > 0), query);
        assert.deepEqual(calls.map(c => c.query), [query], query);
        assert.deepEqual(primary, snapshot, query);
      }
    }
  }
});

test('a model between modifiers and the product name can rule out unrelated referrals', async () => {
  for (const [query, model] of [
    ['new Canon EOS R50 camera body', 'R50'],
    ['黑色 Canon EOS R50 机身', 'R50'],
    ['ブラック Canon EOS R50 本体', 'R50'],
    ['검은색 Canon EOS R50 바디', 'R50'],
    ['black Sony WH-1000XM5 headphones', 'WH-1000XM5'],
    ['不銹鋼 Zenon AXC R20 錶帶', 'R20'],
  ]) {
    const other = seed('Nikon mirrorless camera');
    const match = seed('Black', { model });
    for (const keep of [[], [match]]) {
      const primary = page([other, ...keep]);
      const snapshot = structuredClone(primary);
      const { raw, out, calls, log } = await run({ query, primary });
      assert.deepEqual(out.products, keep, query);
      assert.equal(raw.results, raw.products, query);
      assert.equal(out.has_good_match, false, query);
      assert.equal(out.match_confidence, 0, query);
      assert.equal(out.reply, undefined, query);
      assert.equal(log[0].own_left_out, 1, query);
      assert.deepEqual(calls.map(c => c.query), [query], query);
      assert.deepEqual(primary, snapshot, query);
    }
  }
});

test('a model at either edge of a product label still filters unrelated referrals', async () => {
  const model = 'Zenon AXC R20';
  for (const description of ['camera body', '相机机身', 'カメラ本体', '카메라 바디']) {
    for (const query of [description + ' ' + model, model + ' ' + description]) {
      const matching = seed('Camera', { model: 'R20' });
      const primary = page([seed('Body lotion'), matching]);
      const { out } = await run({ query, primary });
      assert.deepEqual(out.products, [matching], query);
      assert.equal((await run({ query, primary, config: { [guard]: undefined } })).raw.products,
        primary.products, query);
    }
  }
});

test('keep both sides of a choice in both orders even when the reference model is missing', async () => {
  const model = 'Zenon AXC R20';
  const other = seed('Another mirrorless camera');
  for (const [first, connector] of [
    ['another camera', ' or '], ['另一台相机', '还是'], ['另一台相機', '還是'],
    ['別のカメラ', 'か'], ['カメラ', 'それとも'], ['카메라', '나'], ['제품', '이나'],
  ]) {
    for (const q of [first + connector + ' ' + model, model + connector + first,
      first + connector + model, model + ' ' + connector + ' ' + first]) {
      for (const rows of [[other], [other, seed(model)], [seed(model), other]]) {
        const primary = page(rows);
        const { raw } = await run({ query: q, primary });
        assert.equal(raw.products, primary.products, q);
        assert.equal(raw.pagination, primary.pagination, q);
      }
    }
  }
});

test('a fully named reference after unparsed prose cannot become the sole winner', async () => {
  for (const [q, match] of [
    ['more choices near Zenon AXC R20', seed('New Zenon AXC R-20 camera')],
    ['other ideas around Zenon AB-1200XY5', seed('ZENON AB 1200 XY5')],
    ['제품 후보 Zenon AXC R20', seed('Compact', { canonical_title: 'Zenon AXC R20' })],
  ]) {
    const primary = page([seed('Another candidate'), match]);
    assert.equal((await run({ query: q, primary })).raw.products, primary.products, q);
  }
});

test('a missing primary row never discards the Shopify answer during reference checks', async () => {
  const ref = seed('Zenon AXC R20');
  for (const query of ['camera body', '相机机身', 'カメラ本体', '카메라 바디']) {
    for (const rows of [[null, ref], [ref, null], [undefined, ref], [null], [ref]]) {
      const primary = page(rows);
      const { raw, calls } = await run({ query: query + ' Zenon AXC R20', primary });
      assert.equal(primary.products, rows);
      assert.deepEqual(raw.products, rows, query);
      assert.equal(calls.length, 1);
      assert.equal(raw.shopify_catalog_results?.length, 1, query);
    }
  }
});

test('abstain on multiple models, exclusions, ambiguous measurements or undeclared access', async () => {
  const primary = page();
  const model = 'Zenon AB-1200XY5';
  for (const query of [model + ' or AB-1200XY4', 'Zenon AXC R20 R10', 'without ' + model,
    model + ' or XY4', model + ' or Otra', model + ' 或 Otra', model + ' または Otra', model + ' 또는 Otra',
    model + ' 和AB-1200XY4', model + ' とAB-1200XY4', model + '와XY4',
    '不要' + model, model + '以外', model + ' 제외', 'pads for Vitamin B-12', 'blue cotton shirt M12',
    '750ml bottle 2 pack', 'body cream B12', 'daily vitamin B12', 'sunscreen with SPF50',
    'wireless earbuds IP67', 'satin dress UK10', 'USB charger PD65W', 'tshirt size US10',
    'shoe size US W10', 'Shirt US M10', 'engine oil SAE10W30']) {
    assert.equal((await run({ query, primary })).raw.products, primary.products, query);
  }
  const query = '交換用イヤーパッド ' + model;
  for (const options of [{ auth: { activeCatalogTesterId: () => null } }, { auth: { auth_replayed: true } },
    { config: { [guard]: undefined } }, { args: { page: 2 } }, { args: { market: 'JP' } },
    { change: env => { delete env[guard]; } }]) {
    assert.equal((await run({ query, primary, ...options })).raw.products, primary.products);
  }
});

test('no change for ordinary products, sizes, price, scope, controls, locked or degraded pages', async () => {
  const primary = page();
  const same = async options => assert.equal((await run({ primary, ...options })).raw.products, primary.products);
  for (const query of ['shampoo 250ml', 'Vitamin B12', 'Vitamin B-12', 'red 750ml stainless steel water bottle',
    '12 volt charger', 'R50', 'Canon EOS R50 without a battery', 'Sony headphones', '블랙 커피 머그']) await same({ query });
  for (const extra of [{ safety: {} }, { metadata: { partial: true } }, { metadata: { external_seed_incomplete: true } },
    { market: 'SG' }, { page: 2 }, { metadata: { market: 'JP' } }, { metadata: { pagination: { offset: 5 } } },
    { metadata: { route_health: { rows_withheld: true } } },
    { metadata: { proxy_search_fallback: { applied: true } } }, { metadata: { route_health: { fallback_triggered: true } } },
    { metadata: { search_decision: { decision_locked: true } } }, { metadata: { search_decision: { catalog_match: 'named' } } },
    { metadata: { search_decision: { clarify_triggered: true } } }, { clarification: 'Which size?' },
    { metadata: { serving_currency_guard: { dropped_count: 2 } } }, { messages: [{ type: 'info', content: 'Check safety' }] },
    { success: false }, { status: 'failed' }, { metadata: { rows_withheld: true } }]) await same({ primary: { ...primary, ...extra } });
  for (const options of [{ config: { [guard]: 'true' } }, { config: { [pilot]: '' } },
    { config: { MCP_CATALOG_TESTERS_JSON: '[[],[]]' } }, { auth: { activeCatalogTesterId: () => null } },
    { auth: { auth_mode: 'api_key', agent_id: agent }, config: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent } },
    { args: { market: 'JP' } }, { args: { page: 2 } }, { broker: { searchRows: new WeakMap() } },
    { args: { price_max: 50 }, config: { SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS: '1' } },
    { config: { [guard]: undefined }, change: env => { env[guard] = '1'; } },
    { change: env => { delete env[guard]; } }, { change: env => { delete env[pilot]; } }]) await same(options);
  assert.ok(require('../src/config/sandbox').LIVE_READ_FLAGS.some(item => item.name === guard));
});

test('brand overlap and a sole deduplication winner preserve rows without endorsing an unconfirmed model', async () => {
  for (const query of [canon, 'Canon EOS R50 camera body', 'Canon EOS R50 ミラーレスカメラ ボディのみ',
    'Canon EOS R50 미러리스 카메라 바디 단품']) {
    for (const rows of [
      [seed('Ink cartridge', { brand: 'Canon' }), seed('Palette', { merchant_name: 'Canon Store' })],
      [seed('Camera bag', { product_url: 'https://store.example/products/one' })],
    ]) {
      const primary = page(rows);
      const cached = structuredClone(primary);
      const { raw, out, log, calls } = await run({ query, primary });
      assert.equal(raw.products, rows);
      assert.equal(raw.results, rows);
      assert.equal(raw.pagination, primary.pagination);
      assert.equal(raw.metadata, primary.metadata);
      assert.equal(out.total, rows.length);
      assert.equal(out.has_good_match, undefined);
      assert.equal(out.match_confidence, undefined);
      assert.equal(out.match_tier, undefined);
      assert.equal(out.reply, undefined);
      assert.match(out.note, /model.*unconfirmed/i);
      assert.doesNotMatch(JSON.stringify([out.note, log]), /Canon|R50|Palette|store.example|fixture/);
      assert.ok(!log.some(e => e.own_left_out > 0));
      assert.equal(out.shopify_catalog_results?.length, rows.length === 1 ? undefined : 1);
      assert.equal(calls.length, 1);
      assert.deepEqual(primary, cached);
    }
  }
});

test('a model mentioned in a denial or as a prefix preserves listings without a confidence claim', async () => {
  for (const query of [canon, 'Canon EOS R50 camera body', 'Canon EOS R50 ミラーレスカメラ ボディのみ',
    'Canon EOS R50 미러리스 카메라 바디 단품', 'Camera body Canon EOS R50']) {
    const exact = seed('Canon EOS R50 Mirrorless Camera Body Only');
    const denial = seed('Not compatible with Canon EOS R50', { model: 'R50', canonical_title: 'Canon EOS R50' });
    const sibling = seed('Canon EOS R50V', { description: 'Compare with Canon EOS R50' });
    for (const rows of [[denial], [sibling], [denial, sibling], [seed('Canon EOS R50 V')],
      [seed('R50V')], [seed('Canon EOS R50 不兼容')], [seed('Canon EOS R50 非対応')],
      [seed('Canon EOS R50 호환 불가')], [seed('Canon EOS R50 not supported')],
      [seed('Canon EOS R50-V')], [seed('Camera', { brand: 'Canon', variants: [{ model: 'R50V' }] })],
      [seed('Camera bag', { brand: 'Canon', description: 'Not compatible with Canon EOS R50' })]]) {
      const primary = page(rows);
      const cached = structuredClone(primary);
      const { raw, out, log, calls } = await run({ query, primary });
      assert.equal(raw.products, rows);
      assert.equal(raw.results, rows);
      assert.equal(raw.pagination, primary.pagination);
      assert.equal(raw.metadata, primary.metadata);
      assert.equal(out.has_good_match, undefined, rows[0].title);
      assert.equal(out.match_tier, undefined);
      assert.equal(out.match_confidence, undefined);
      assert.equal(out.reply, undefined);
      assert.match(out.note, /model.*unconfirmed/i);
      assert.equal(out.shopify_catalog_results?.length, 1);
      assert.equal(calls.length, 1);
      assert.doesNotMatch(JSON.stringify([out.note, log]), /Canon|R50|compatible|fixture/);
      assert.deepEqual(primary, cached);
    }
    for (const rows of [[exact], [sibling, exact], [seed('Canon EOS R-50')], [seed('Body', { model: 'R50' })],
      [seed(query)]]) {
      const { raw } = await run({ query, primary: page(rows) });
      assert.equal(raw.products, rows);
      assert.equal(raw.has_good_match, true);
      assert.equal(raw.match_confidence, 1);
      assert.equal(raw.reply, 'Old lead');
      assert.equal(raw.note, undefined);
    }
  }
});

test('contradictory seller evidence overrides exact title, model, or offer evidence on that row', async () => {
  const description = 'Not compatible with Canon EOS R50';
  const title = 'Canon EOS R50 camera body';
  const conflicts = [
    seed('Canon EOS R50 incompatible lens'),
    seed(title, { description }),
    seed('Camera', { model: 'R50', description }),
    seed('Camera', { model: 'R50', offers: [{ description }] }),
    seed(title, { compatibility: { supported: false } }),
    seed(title, { variants: [{ model: 'R50', description }] }),
    seed(title, { summary: 'Not for the R50' }),
    seed(title, { description: '不兼容 Canon EOS R50' }),
    seed(title, { description: 'Canon EOS R50 非対応' }),
    seed(title, { description: 'Canon EOS R50 호환 불가' }),
    seed(title, { compatibility: { supported: false }, variants_count: 2, variants: [] }),
    seed(title, { model: 'R50V' }),
    seed(title, { description, offers_incomplete: true }),
    seed(title, { model_number: 'R51' }),
    seed(title, { variants_incomplete: true, variants: [{ model: 'R50V' }] }),
    seed('相机机身', { model: 'R50', compatibility: { supported: false } }),
    seed('카메라 바디', { model: 'R50', description }),
    seed('カメラ本体', { model: 'R50', description: 'Canon EOS R50 非対応' }),
    seed('Camera body', { model: 'R50', compatibility: { supported: false } }),
    seed('Camera body', { model: 'R50', description: 'Canon EOS R50 非対応' }),
  ];
  for (const query of [canon, title, 'Canon EOS R50 ミラーレスカメラ ボディのみ',
    'Canon EOS R50 미러리스 카메라 바디 단품']) {
    for (const row of conflicts) {
      const primary = page([row]);
      const cached = structuredClone(primary);
      const { raw, out, calls } = await run({ query, primary });
      assert.equal(raw.products, primary.products);
      assert.equal(out.has_good_match, undefined, row.title);
      assert.equal(out.match_confidence, undefined);
      assert.equal(out.reply, undefined);
      assert.match(out.note, /unconfirmed/i);
      assert.equal(calls.length, 1);
      assert.deepEqual(primary, cached);
    }
    const positive = seed(title, { description: 'Canon EOS R50 with charger' });
    const { raw } = await run({ query, primary: page([...conflicts, positive]) });
    assert.equal(raw.has_good_match, true);
    assert.equal(raw.match_confidence, 1);
  }
});

test('a model shared with a different product or part cannot justify the primary endorsement', async () => {
  for (const query of ['Canon EOS R50 camera body', 'Canon EOS R50 mirrorless camera body only',
    'Camera body Canon EOS R50']) {
    const matched = seed('Canon EOS R50 camera body');
    const conflicts = [
      seed('Canon EOS R50 camera case'), seed('Canon EOS R50 Screen Protector'),
      seed('Canon EOS R50 charger black'), seed('Camera straps', { model: 'R50' }),
      seed('Canon EOS R50', { product_type: 'Camera cases' }),
      seed('Canon EOS R50', { canonical_title: 'Canon EOS R50 accessory' }),
      seed('Canon EOS R50', { name: 'Camera replacement cover' }),
    ];
    for (const row of conflicts) {
      const primary = page([row]);
      const cached = structuredClone(primary);
      const { raw, out, calls, log } = await run({ query, primary });
      assert.equal(raw.products, primary.products);
      assert.equal(raw.results, primary.results);
      assert.equal(raw.pagination, primary.pagination);
      assert.equal(out.has_good_match, undefined, row.title);
      assert.equal(out.match_confidence, undefined, row.title);
      assert.equal(out.reply, undefined);
      assert.match(out.note, /unconfirmed/i);
      assert.equal(out.shopify_catalog_results.length, 1);
      assert.equal(calls.length, 1);
      assert.ok(!log.some(e => e.own_left_out > 0));
      assert.deepEqual(primary, cached);
    }
    const { raw } = await run({ query, primary: page([...conflicts, matched]) });
    assert.equal(raw.match_confidence, 1);
    assert.equal(raw.reply, 'Old lead');
  }
});

test('product and accessory checks work in both directions without rejecting requested or bundled parts', async () => {
  const headphones = 'Zenon AB-1200XY4 Headphones';
  const pads = 'Zenon AB-1200XY4 Replacement Ear Pads';
  for (const [query, title] of [[pads, headphones], [headphones, pads],
    ['replacement pads for Zenon AB-1200XY4', headphones], ['Zenon AB-1200XY4 pads', 'Zenon AB-1200XY4']]) {
    const { raw } = await run({ query, primary: page([seed(title)]) });
    assert.equal(raw.products.length, 1);
    assert.equal(raw.match_confidence, undefined, query);
  }
  for (const [query, title] of [[pads, pads], [headphones, headphones + ' with case'],
    ['Zenon AB-1200XY4 covers', 'Zenon AB-1200XY4 Cover'],
    ['Canon EOS R50 camera body', 'Canon EOS R50 camera body with charger'],
    ['Sony WH-1000XM5 替換耳墊', 'Sony WH-1000XM5 Replacement Ear Pads'],
    [sony, 'Sony WH-1000XM5 Replacement Ear Pads'],
    ['Sony WH-1000XM5 교체용 이어패드', 'Sony WH-1000XM5 Replacement Ear Pads'],
    [canon, canon], [sony, sony]]) {
    const { raw } = await run({ query, primary: page([seed(title)]) });
    assert.equal(raw.match_confidence, 1, title);
    assert.equal(raw.note, undefined);
  }
});

test('an exact product remains supported under a broad category or with bundled extras', async () => {
  const body = 'Canon EOS R50 camera body';
  const pads = 'Sony WH-1000XM5 Replacement Ear Pads';
  for (const [query, row, supported] of [
    [body, seed(body, { product_type: 'Cameras and accessories' }), true],
    [pads, seed(pads, { product_type: 'Headphone accessories' }), true],
    [body, seed(body + ' with USB charger'), true],
    [body, seed(body + ' with neck strap'), true],
    [body, seed(body + ' case with neck strap'), false],
    [body, seed(body + ' with USB charger', { compatibility: { supported: false } }), false],
    [body, seed(body, { product_type: 'Camera cases and accessories' }), false],
    [body, seed('Canon EOS R50', { product_type: 'Camera accessories' }), false],
    [body, seed(body + ' with USB charger', { model_number: 'R50V' }), false],
  ]) {
    const { raw } = await run({ query, primary: page([row]) });
    assert.equal(raw.products.length, 1);
    assert.equal(raw.match_confidence, supported ? 1 : undefined, row.product_type || row.title);
  }
});

test('retain model evidence, uncertain reads, and all existing hosted scope controls', async () => {
  const brand = seed('Camera body', { brand: 'Canon' });
  const primary = page([brand]);
  const unchanged = async changes => {
    const { raw } = await run({ primary, ...changes });
    assert.equal(raw.has_good_match, true);
    assert.equal(raw.match_confidence, 1);
    assert.equal(raw.reply, primary.reply);
    assert.equal(raw.note, undefined);
  };
  for (const candidate of [seed('Canon EOS R50', { live_read: { status: 'verified' } }),
    seed('Body', { variants: [{ model: 'R50' }] }), seed('Body', { description: 'x'.repeat(40000) }),
    { ...brand, variants_count: 2, variants: [] }, { ...brand, offers_incomplete: true },
    seed('Other', { source: 'merchant' }), seed('カメラ本体')]) await unchanged({ primary: page([brand, candidate]) });
  for (const changes of [{ config: { [guard]: undefined } }, { change: env => { delete env[guard]; } },
    { config: { MCP_CATALOG_TESTERS_JSON: '[[],[]]' } }, { auth: { activeCatalogTesterId: () => null } },
    { args: { market: 'SG' } }, { args: { page: 2 } }, { primary: { ...primary, safety: {} } },
    { primary: { ...primary, metadata: { primary_recall_degraded: true } } }]) await unchanged(changes);
});
