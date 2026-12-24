'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { exactProductRank, generalCatalogSearch, seedTimedOut, rankCatalogPage, seedLookupPage } = require('../src/services/catalogDiscovery');
const { buildFindProductsMultiContext, applyFindProductsMultiPolicy } = require('../src/findProductsMulti/policy');

const ROUTING = 'MCP_GENERAL_CATALOG_SEARCH_ENABLED';
const LOOKUP = 'AGENT_V2_PUBLIC_SEED_LOOKUP_ENABLED';
function setFlag(t, key, value) {
  const original = process.env[key];
  const set = v => { if (v == null) delete process.env[key]; else process.env[key] = v; };
  t.after(() => set(original));
  set(value);
}

test('only operation-level timeout signals count, across old and new gateway projections', () => {
  assert.equal(seedTimedOut({ external_seed_query_timeout: false, route_health: { external_seed_cache_status: 'query_timeout' } }), true);
  assert.equal(seedTimedOut({ external_seed_query_timeout: true }, { external_seed_query_timeout: false }), true);
  assert.equal(seedTimedOut({ message: 'query_timeout', external_seed_skip_reason: 'cache_hit' }), false);
});

test('the two settings are independent, default off, and only 1 enables either', async t => {
  const { byRelevance } = await import('../mcp-server/src/recallLive.js');
  const card = { title: 'Water Bottle', canonical_url: 'https://store.example/product/bottle',
    merchant_domain: 'store.example', source: 'external_seed', platform: 'external', source_position: 1 };
  const query = 'water bottle';
  const order = [{ title: 'Jug', source_position: 0 }, card];
  setFlag(t, ROUTING);
  setFlag(t, LOOKUP);
  function check(route, lookup) {
    assert.equal(generalCatalogSearch({ query, generalCatalogHop: true, [ROUTING]: '1' }, false), route);
    assert.equal(generalCatalogSearch({ query: 'Liquid Blush Serum' }, true), route);
    const first = route ? card : order[0];
    assert.equal(rankCatalogPage(query, order)[0], first);
    assert.equal(byRelevance(order.map(item => ({ item })), query)[0].item, first);
    assert.equal(seedLookupPage(card), lookup ? card.canonical_url : null);
    assert.equal(seedLookupPage({ ...card, merchant_domain: 'other.example' }), null);
    assert.equal(seedLookupPage({ ...card, canonical_url: card.canonical_url + '?tracking=1' }), null);
    for (const url of ['https://localhost/product/bottle', 'https://127.0.0.1/product/bottle',
      'https://store.example/account/product/bottle', 'https://store.example/%61dmin/product/bottle']) {
      assert.equal(seedLookupPage({ ...card, canonical_url: url, merchant_domain: new URL(url).host }), null);
    }
  }
  check(false, false);
  for (const value of ['0', 'on', 'true', ' 1', '']) {
    process.env[ROUTING] = process.env[LOOKUP] = value;
    check(false, false);
  }
  process.env[ROUTING] = '1';
  check(true, false);
  process.env[LOOKUP] = '1';
  check(true, true);
  delete process.env[ROUTING];
  check(false, true);
});

test('search cache keys isolate both rollouts for native and UCP calls while other operations stay stable', async t => {
  const { commerceToolParamsKey } = await import('../mcp-server/src/commerceToolSurface.js');
  const args = { query: 'bottle', market: 'US' };
  const ucp = { meta: {}, catalog: { query: 'bottle', context: { address_country: 'US' } } };
  setFlag(t, ROUTING);
  setFlag(t, LOOKUP);
  const search = () => commerceToolParamsKey('search_catalog', args);
  const detail = () => commerceToolParamsKey('get_product', { product_id: 'p1' });
  const original = search();
  const productKey = detail();
  assert.match(original, /^search_catalog:\{/);
  const keys = new Set();
  for (const route of ['0', '1']) {
    process.env[ROUTING] = route;
    for (const lookup of ['0', '1']) {
      process.env[LOOKUP] = lookup;
      if (route === '0' && lookup === '0') assert.equal(search(), original);
      keys.add(search());
      assert.equal(search(), commerceToolParamsKey('search_catalog', ucp, { dialect: 'ucp' }));
      assert.equal(detail(), productKey);
    }
  }
  assert.equal(keys.size, 4);
});

test('partial pages remain visible and uncached across authenticated and public tool surfaces', async t => {
  const { createCommerceToolSurface } = await import('../mcp-server/src/commerceToolSurface.js');
  const { createPublicReadToolSurface } = await import('../mcp-server/src/publicReadToolSurface.js');
  setFlag(t, 'COMMERCE_READ_CACHE_ENABLED', '1');
  setFlag(t, 'PUBLIC_READ_CACHE_ENABLED', '1');
  for (const surface of [createCommerceToolSurface, createPublicReadToolSurface]) {
    let calls = 0;
    const door = surface({ execute: async () => ({
      status: 'success', success: true,
      products: [{ title: 'Bottle', pivota_signature_id: 'sig_bottle', price: 12, currency: 'USD', in_stock: true }],
      metadata: ++calls === 1 ? { external_seed_query_timeout: false, route_health: { external_seed_skip_reason: 'query_timeout' } } : {},
    }) });
    for (const expected of [1, 2, 2]) {
      const page = await door.callTool('search_catalog', { query: 'bottle', market: 'US' }, {});
      assert.equal(page.products[0]?.title, 'Bottle');
      assert.equal(calls, expected);
    }
  }
});

test('defaults preserve budget caps and clarifications, opt-in is restricted to kernel requests', async t => {
  const { queryOnlySourcesAllowed } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  setFlag(t, ROUTING);
  setFlag(t, 'SEARCH_BUDGET_REQUIRE_MARKER');
  const context = (query, kernel = true) => buildFindProductsMultiContext({
    payload: { search: { query } }, metadata: {}, generalCatalogHop: true, kernelCatalogHop: kernel,
  });
  for (const enabled of [false, true]) {
    if (enabled) process.env[ROUTING] = '1';
    for (const kernel of [true, false]) {
      const { adjustedPayload, intent } = await context('water bottle 20', kernel);
      const optedIn = enabled && kernel;
      assert.equal(adjustedPayload.search.price_max, optedIn ? undefined : 20);
      assert.equal(intent.hard_constraints.price.max, optedIn ? null : 20);
      assert.equal(adjustedPayload.search.catalog_surface, optedIn ? 'all' : undefined);
    }
    const query = 'water bottle';
    const { adjustedPayload, intent } = await context(query);
    const out = applyFindProductsMultiPolicy({ intent, rawUserQuery: query, requestPayload: adjustedPayload,
      generalCatalogHop: true, metadata: {}, response: { products: [{ title: query, price: 12, currency: 'USD' }] } });
    assert.equal(out.metadata.search_decision.final_decision,
      enabled ? 'products_returned' : 'products_returned_with_clarification');
    assert.equal(Boolean(out.clarification?.question), !enabled);
    assert.equal(out.products.length, 1);
    for (const dialect of ['mcp', 'ucp']) {
      const allowed = q => queryOnlySourcesAllowed(dialect === 'ucp' ? { catalog: { query: q } } : { query: q }, dialect);
      assert.equal(allowed('water bottle 20'), enabled);
      assert.equal(allowed('water bottle under $20'), false);
    }
  }
});

test('named beauty products, general merchandise and existing dedicated lanes stay distinct', t => {
  setFlag(t, ROUTING, '1');
  assert.equal(generalCatalogSearch({ query: 'water bottle' }, false), true);
  assert.equal(generalCatalogSearch({ query: 'Liquid blush serum • #01 Fig' }, true), true);
  for (const query of ['best liquid serum', 'serum for dry skin', 'sensitive skin treatment', 'lip balm']) {
    assert.equal(generalCatalogSearch({ query }, true), false);
  }
  for (const attrs of [{ merchant_id: 'm' }, { price_min: 0 }, { category: 'toys' }, { in_stock_only: true },
    { catalog_surface: 'beauty' }, { semantic_contract: {} }]) {
    assert.equal(generalCatalogSearch({ query: 'model car', ...attrs }, false), false);
  }
});

test('whole title and brand rank before loose or partial hits without creating evidence', t => {
  setFlag(t, ROUTING, '1');
  const other = { title: 'Liquid Blush Serum', brand: 'Dollhouse' };
  const matching = { title: other.title, brand: 'Doll' };
  const order = [other, matching];
  assert.deepEqual(rankCatalogPage('doll liquid blush serum', order), [matching, other]);
  assert.equal(order[0], other);
  assert.equal(exactProductRank('Doll liquid blush serum', other), 0);
  assert.equal(exactProductRank('Model 1/32', { title: 'Model 1/320' }), 0);
  assert.equal(exactProductRank('Stanley socket 1/2 inch', { title: 'Stanley socket 1.2 inch' }), 0);
  const row = { title: other.title, variants: [{ title: '#01 Pear' }, { title: '#02 Fig' }] };
  assert.equal(exactProductRank('Liquid Blush Serum • #01 Fig', row), 0);
  assert.equal(exactProductRank('Liquid Blush Serum • #02 Fig', row), 3);
  assert.equal(row.variant_id, undefined);
});

test('models and shades never invent dollar limits, even in scoped lookups, while explicit budgets still filter', async t => {
  setFlag(t, ROUTING, '1');
  for (const [query, fields, max, price] of [
    ['McLaren Senna Jada 1/32', { category: 'toys' }, null, 28],
    ['K18 hair mask', { price_max: 40 }, 40, 50],
    ['Water bottle #01 under $20', {}, 20, 30],
    ['Liquid Blush Serum • #01 Fig', { price_min: 5 }, null, 2],
  ]) {
    const ctx = await buildFindProductsMultiContext({ payload: { search: { query, ...fields } },
      metadata: {}, kernelCatalogHop: true, generalCatalogHop: !Object.keys(fields).length });
    assert.equal(ctx.intent.hard_constraints.price.max, max, query);
    assert.equal(ctx.adjustedPayload.search.price_max ?? null, max, query);
    if (max != null || fields.price_min != null) {
      const out = applyFindProductsMultiPolicy({ response: { products: [{ title: query, price, currency: 'USD' }] },
        intent: ctx.intent, requestPayload: ctx.adjustedPayload, rawUserQuery: query, metadata: {}, generalCatalogHop: true });
      assert.deepEqual(out.products, [], query);
    }
  }
});

test('literal intent excludes context, sensitive information, filters and subsequent pages', t => {
  const { productSearchText } = require('../src/services/catalogDiscovery');
  setFlag(t, ROUTING, '1');
  for (const query of [
    'serum for dry skin', 'is face cream safe', 'daily cream during pregnancy', 'allergic to fragrance',
    'face serum？', 'my medical prescription', 'bottle without straw', 'sun lotion -scented',
    'skin serum under $20', 'bottle below 25 dollars', 'ローション おすすめ', '敏感肌面霜', '임산부 크림',
    'phone 555-012-3456 case', 'bottle jane@example.org', 'https://shop.example/serum', 'phone case token abc',
  ]) {
    assert.equal(productSearchText(query), false, query);
    assert.equal(generalCatalogSearch({ query }, false), false, query);
  }
  for (const query of ['Racing Model 1/32', 'Blush Serum • #03 Plum', 'Rolling pin with contoured handles']) {
    assert.equal(productSearchText(query), true, query);
  }
  for (const fields of [{ page: 2 }, { offset: 1 }, { cursor: 'x' }, { page_token: 'next' },
    { merchantId: 'm' }, { filters: {} }, { store_domain: 'shop.example' }, { targetStepFamily: 'serum' },
    { semanticContract: {} }, { searchQualityContract: {} }]) {
    assert.equal(generalCatalogSearch({ query: 'Racing Model 1/32', ...fields }, false), false);
  }
});

test('only a whole product or one consistent option can qualify a precise lookup', () => {
  const { strongCatalogMatch } = require('../src/services/catalogDiscovery');
  const query = 'Frostvale Face Serum • #03 Plum';
  const title = 'Frostvale Face Serum';
  const option = (...values) => ({ title: '#03 Plum', selected_options: values.map(value => ({ value })) });
  assert.equal(strongCatalogMatch(query, { title, variants: [option('#03 Plum')] }), false);
  assert.equal(strongCatalogMatch(query, { title, product_id: 'serum', variant_count: 1, snapshot_id: 'one',
    variants: [{ ...option('#03 Plum'), id: 'v1', snapshot_id: 'one', selected_options: [{ name: 'Shade', value: '#03 Plum' }] }] }), true);
  for (const variants of [
    [option('#03 Peach'), option('#04 Plum')], [option('#03', 'Plum')], [option('#3 Plum')],
    [option('#03 Peach')], [{ title: '#03 Plum', selected_options: [{}] }],
    [{ ...option('#03 Plum'), available: false }],
  ]) {
    assert.equal(strongCatalogMatch(query, { title, variants }), false);
    assert.equal(strongCatalogMatch(query, { title: query, variants }), false);
  }
  for (const row of [
    { title: 'Cobalt Racer 1/320' }, { title: 'Replacement wheels for Cobalt Racer 1/32' },
    { title: 'Cobalt parts 1/32 Racer' }, { title: 'Cobalt Racer 1/32', in_stock: false },
    { title: 'Cobalt Racer 1/32 carry case' },
    { title: 'Cobalt Racer 1/32', serving_eligible: false }, { title: 'Cobalt Racer 1/32', suppressed_at: 1 },
  ]) assert.equal(strongCatalogMatch('Cobalt Racer 1/32', row), false, row.title);
  assert.equal(strongCatalogMatch('Cobalt Racer 1/32', { title: '1/32 Racer Cobalt' }), true);
  assert.equal(strongCatalogMatch('steel vessel', { title: 'Replacement lid for steel vessel' }), false);
});

test('locked, constrained, incomplete or malformed primary responses never establish a specific miss', async t => {
  setFlag(t, ROUTING, '1');
  const query = 'Cobalt Racer 1/32';
  const { intent, adjustedPayload } = await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
  });
  const policy = (override, opts = {}) => applyFindProductsMultiPolicy({
    response: { products: [], status: 'success', success: true, ...override }, requestPayload: adjustedPayload,
    intent, metadata: {}, rawUserQuery: query, generalCatalogHop: true, ...opts,
  }).metadata.search_decision;
  const lock = { decision_locked: true, final_decision: 'strict_empty' };
  assert.deepEqual(policy({ metadata: { search_decision: lock } }), lock);
  const clarify = { final_decision: 'clarify', clarify_triggered: true };
  assert.deepEqual(policy({ metadata: { search_decision: clarify } }), clarify);
  assert.equal(policy({ total: 0 }).catalog_match, 'specific_miss');
  const other = { title: 'Cobalt Racer 1/320', price: 10, currency: 'USD' };
  for (const evidence of [
    { total: 2 }, { total: 1, has_more: true }, { pagination: { total_count: 1, total_pages: 8, has_more: true } },
    { total: 1, metadata: { next_cursor: 'next' } }, { total: 1, truncated: true }, { has_more: 'false' }, {},
  ]) assert.equal(policy({ products: [other], ...evidence }).catalog_match, undefined);
  assert.equal(policy({ total: 0, pagination: { total_count: 0, total_pages: 8, has_more: true } }).catalog_match, undefined);
  assert.equal(policy({ total: 0 }, { exhaustedCatalogPage: false }).catalog_match, undefined);
  assert.equal(policy({}).catalog_match, undefined);
  assert.equal(policy({ total: 0 }, { confirmedCatalogPage: false }).catalog_match, undefined);
  assert.equal(policy({ total: 0 }, { generalCatalogHop: false, metadata: { generalCatalogHop: true } }).catalog_match, undefined);
  for (const override of [
    { status: 'error' }, { success: false }, { total: 3 }, { safety: { rules_applied: ['constraint'] } },
    { metadata: { route_health: { external_seed_query_timeout: true } } },
    { metadata: { external_seed_skip_reason: 'overloaded' } }, { metadata: { external_seed_incomplete: true } },
    { metadata: { strict_empty: true } }, { metadata: { strict_empty_reason: 'no_candidates' } },
    { metadata: { search_quality_contract_applied: true } }, { metadata: { upstream_status: 503 } },
    { metadata: { search_decision: { final_decision: 'clarify' } } }, { metadata: { failure_class: 'denied' } },
    { products: [{ title: query, price: 10, currency: 'CAD' }] }, { products: [{ title: query, price: null }] },
  ]) assert.equal(policy({ total: 0, ...override }).catalog_match, undefined, JSON.stringify(override));
  process.env[ROUTING] = '0';
  assert.equal(policy({}).catalog_match, undefined);
});

test('implicit beauty classification is suppressed only for literal titles on an authorized general request', async t => {
  setFlag(t, ROUTING, '1');
  const quality = async (query, opts = {}) => (await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true, ...opts,
  })).expansion_meta.search_quality_contract_applied;
  const title = 'Frostvale Liquid Blush Serum';
  assert.equal(await quality(title), false);
  assert.equal(await quality(title, { kernelCatalogHop: false }), true);
  assert.equal(await quality('Liquid Blush Serum'), true);
  assert.equal(await quality('sensitive skin face serum'), true);
  assert.equal(await quality(title, { metadata: { search_quality_contract: {} } }), true);
  process.env[ROUTING] = '0';
  assert.equal(await quality(title), true);
});

test('a code before or after the title matches one option and never selects a variant', () => {
  const { strongCatalogMatch } = require('../src/services/catalogDiscovery');
  const row = { title: 'Lipstick', brand: 'Frostvale', variants: [{ title: '#02 Fig' }] };
  for (const q of ['#02 Lipstick', 'Frostvale #02 Lipstick', 'Lipstick #02', 'Lipstick #02 Fig']) {
    assert.equal(strongCatalogMatch(q, row), false, q);
    assert.equal(strongCatalogMatch(q, { ...row, product_id: 'lip', variant_count: 1, snapshot_id: 'one',
      variants: [{ ...row.variants[0], id: 'v1', snapshot_id: 'one' }] }), true, q);
  }
  for (const q of ['Lipstick #02 Plum', '#2 Lipstick', 'Frostvale #03 Lipstick']) {
    assert.equal(strongCatalogMatch(q, row), false, q);
  }
  assert.equal(row.variant_id, undefined);
  for (const q of ['Frostvale Daily Face Serum', 'Cobalt Racer 1/32']) {
    assert.equal(strongCatalogMatch(q, { title: q + ' limited edition' }), false);
  }
});

test('title routing preserves every inferred hard constraint and upstream decision', async t => {
  setFlag(t, ROUTING, '1');
  const { buildSearchQualityContract } = require('../src/findProductsMulti/queryUnderstanding');
  for (const query of ['Frostvale Liquid Blush Serum', 'Frostvale #02 Lipstick', 'Frostvale Face Serum #03 Plum']) {
    const { adjustedPayload, expansion_meta, intent } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    const expected = buildSearchQualityContract({ rawQuery: query, market: 'US' }).hard_constraints;
    assert.deepEqual(expansion_meta.search_quality_contract.hard_constraints, expected);
    assert.deepEqual(adjustedPayload.search.search_quality_contract.hard_constraints, expected);
    for (const reason of ['clarify', 'strict_empty']) {
      const decision = { final_decision: reason, decision_locked: true };
      const reply = applyFindProductsMultiPolicy({
        response: { products: [{ title: query, price: 9, currency: 'USD' }], total: 1,
          metadata: { search_decision: decision }, ...(reason === 'clarify' ? { clarification: { question: 'Which one?' } } : {}) },
        requestPayload: adjustedPayload, intent, metadata: {}, rawUserQuery: query, generalCatalogHop: true,
      });
      assert.deepEqual(reply.products, []);
      assert.equal(reply.total, 0);
      assert.deepEqual(reply.metadata.search_decision, decision);
      assert.equal(reply.clarification?.question, reason === 'clarify' ? 'Which one?' : undefined);
      assert.equal(reply.reply, undefined);
    }
  }
});

test('an exact title shade survives neutral variants but not conflicting or unavailable options', () => {
  const base = { title: 'Lipstick #02', brand: 'Frostvale' };
  const q = 'Frostvale Lipstick #02';
  for (const variant of [
    { title: 'Default Title' }, { title: '10 ml' }, { title: 'XL' }, { title: 'Small' },
    { title: 'Shade 02' }, { title: 'No. 02' }, { title: '#02 Fig' },
    { selected_options: [{ name: 'Size', value: '12' }] },
    { selected_options: [{ name: 'Color', value: 'Shade 02' }, { name: 'Size', value: 'Mini' }] },
  ]) {
    assert.equal(exactProductRank(q, { ...base, variants: [variant] }), 3, JSON.stringify(variant));
    assert.equal(variant.variant_id, undefined);
  }
  for (const variant of [
    { title: '#2' }, { title: 'No. 03' }, { title: 'Default Title', available: false },
    { title: '#02', selected_options: [{ name: 'Shade', value: '#03' }] },
    { selected_options: [{ name: 'Shade' }] }, { title: '#02 / #04' },
    { selected_options: [{ name: 'Size', value: '#04' }] },
  ]) assert.equal(exactProductRank(q, { ...base, variants: [variant] }), 0, JSON.stringify(variant));
  assert.equal(exactProductRank('Frostvale Lipstick #02 Fig',
    { ...base, title: 'Lipstick #02 Fig', variants: [{ title: '#02 Peach' }] }), 0);
});

test('brand with descriptive terms cannot empty a relevant page or discard a second finish', async t => {
  setFlag(t, ROUTING, '1');
  for (const query of ['Frostvale Lipstick Red', 'Frostvale Liquid Blush Serum']) {
    const { intent, adjustedPayload } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    for (const first of ['Matte ', '']) {
      const products = [first, 'Satin '].map((prefix, i) => ({
        title: prefix + query.slice('Frostvale '.length), brand: 'Frostvale', product_id: 'item' + i,
        price: 18, currency: 'USD', in_stock: true,
      }));
      const result = applyFindProductsMultiPolicy({
        intent, requestPayload: adjustedPayload, generalCatalogHop: true, rawUserQuery: query,
        metadata: { brand_entities: ['Frostvale'], brand_query_detected: true },
        response: { success: true, total: 2, products },
      });
      assert.notEqual(result.metadata.search_decision.catalog_match, 'specific_miss');
      assert.deepEqual(result.products.map(p => p.product_id).sort(), ['item0', 'item1'], query);
    }
  }
});

test('whole coded listings survive partial labels and sizes in the actual first-page decision', async t => {
  setFlag(t, ROUTING, '1');
  for (const title of ['Lipstick #02 Fig', 'Lipstick #02']) {
    const query = 'Frostvale ' + title;
    const { intent, adjustedPayload } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    for (const variant of [
      {}, { variant_attributes: { selected_options: [] } },
      ...['#02', '02', 'Shade 02', 'Matte', 'Full Size', 'Travel Size',
        '3.5g / 0.12oz', '1.7 fl oz', '1.7 fl. oz.', '50ml/1.7oz', 'US 9', 'EU 42',
        'S', 'M', 'L', 'Value Size',
        '#02 / Travel Size', title.endsWith('Fig') ? 'Fig' : '#02 Red'].map(title => ({ title })),
      { selected_options: [{ name: 'Shade', value: '02' }, { name: 'Finish', value: 'Satin' }] },
      { variant_attributes: { selected_options: [{ name: 'Size', value: 'S' }] } },
      ...['Size', 'Volume'].flatMap(name => ['1.7 fl oz', '1.7 fl. oz.', '50ml/1.7oz', 'US 9', 'EU 42']
        .map(value => ({ variant_attributes: { selected_options: [{ name, value }] } }))),
    ]) {
      const item = { title, brand: 'Frostvale', product_id: 'item', price: 18, currency: 'USD', variants: [variant] };
      assert.equal(exactProductRank(query, item), 3, JSON.stringify(variant));
      const result = applyFindProductsMultiPolicy({
        intent, requestPayload: adjustedPayload, generalCatalogHop: true, rawUserQuery: query, metadata: {},
        response: { success: true, total: 1, products: [item] },
      });
      assert.deepEqual(result.products.map(p => p.product_id), ['item'], JSON.stringify(variant));
      assert.notEqual(result.metadata.search_decision.catalog_match, 'specific_miss');
      assert.equal(result.products[0].variant_id, undefined);
    }
  }
});

test('an absent label is different from invalid data or a conflicting code, shade or size', () => {
  const title = 'Lipstick #02 Fig';
  for (const variant of [
    null, [], 'Fig', { title: 2 }, { selected_options: {} }, { selected_options: [{}] },
    { title: 'Peach' }, { title: '02 Peach' }, { title: '03 Fig' }, { title: 'Fig #04' },
    { title: 'B' }, { title: '05' }, { available_for_sale: false }, { title: 'Shade 03 ml' },
    { variant_attributes: { available: false } },
    { selected_options: [{ name: 'Size', value: '05' }] },
    { selected_options: [{ name: 'Size', value: 'B' }] },
    { selected_options: [{ name: 'Shade', value: 'Matte' }] },
    { selected_options: [{ value: '#02' }, { value: 'Fig' }] },
  ]) assert.equal(exactProductRank(title, { title, variants: [variant] }), 0, JSON.stringify(variant));
  assert.equal(exactProductRank(title, { title: 'Lipstick', variants: [{ title: '02' }] }), 0);
});


test('whole title evidence survives supporting options without inventing shade agreement', () => {
  const named = (name, value) => ({ name, value });
  const options = (...entries) => ({ selected_options: entries });
  const rank = (title, v) => exactProductRank(title, { title, variants: [v] });
  const title = 'Bloom Lipstick #02 Fig Velvet';
  for (const variant of [
    { title: 'Fig #02 1.7 fl oz' }, { title: '#02 Fig 50ml' },
    { title: 'Fig #02' }, { title: '#02 Fig / 50ml/1.7oz' }, { title: 'Fig #02 - 1.7 fl. oz.' },
    options(named('Color', 'Fig'), named('Number', '02')),
    options(named('Shade Number', '#02'), named('Colour', 'Fig')),
  ]) assert.equal(rank(title, variant), 3, JSON.stringify(variant));
  for (const variant of [
    { title: 'Fig #03 50ml' }, { title: '#02 Plum 50ml' },
    { title: '#02 Figment' }, { title: '#02 Plum / 1.7oz' }, { title: 'Fig #03' },
    { title: '#02 Fig / #04' }, { title: '05 / 1.7oz' }, { title: 'US 9 / #04' },
    options(named('Color', 'Fig'), named('Number', '03')),
    options(named('Color', 'Plum'), named('Number', '02')),
    options(named('Finish', 'Plum')), options(named('Shade', 'S')),
  ]) assert.equal(rank(title, variant), 0, JSON.stringify(variant));
  assert.equal(rank('Bloom Lipstick #02', options(named('Color', 'Plum'))), 0);
  assert.equal(rank('Bloom Lipstick #02', options(named('Color', '#02 Plum'))), 3);
});

test('complete first pages keep exact product codes across measurement, finish, clothing and model conventions', async t => {
  setFlag(t, ROUTING, '1');
  const option = (name, value) => ({ name, value });
  const measures = ['0.12 oz (3.5 g)', '50 ml | 1.7 oz', '3.5g 0.12oz', '50mL / 1.7 fl. oz.', '2 kg (4.4 lb)'];
  for (const [title, options] of [
    ...measures.flatMap(m => ['Volume', 'Weight', 'Size'].map(k => ['Eau de Parfum #02', [option(k, m)]])),
    ...['Soft Matte', 'Velvet Matte', 'High Shine'].map(f => ['Lipstick #02 Rose Gold', [option('Finish', f)]]),
    ['Graphic Tee #02', [option('Color', 'Black'), option('Size', 'M')]],
    ['Trail Runner Shoe #02', [option('Colour', 'Sun Yellow'), option('Shoe Size', 'US 9')]],
    ['Fig Lipstick #02', [option('Color', 'Fig')]],
    ['Rose Gold Lipstick #02', [option('Color', 'Rose Gold')]],
    ['Studio Chair #02', [option('Color', 'Oak')]],
    ['Cobalt Headphones #02', [option('Color', 'Navy')]],
    ['Model Car #02', [option('Color', 'Cobalt')]],
    ['Tea Blend #02', [option('Weight', '250 g (8.8 oz)')]],
    ['Lipstick #02 Fig', [option('Shade', 'Fig'), option('Finish', 'Soft Matte')]],
  ]) {
    const query = 'Frostvale ' + title;
    const item = { product_id: 'positive', title, brand: 'Frostvale', price: 20, currency: 'USD',
      variants: [{ selected_options: options }] };
    assert.equal(exactProductRank(query, item), 3, JSON.stringify(item));
    const { intent, adjustedPayload } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    const result = applyFindProductsMultiPolicy({ intent, requestPayload: adjustedPayload,
      generalCatalogHop: true, rawUserQuery: query, metadata: {},
      response: { success: true, products: [item], total: 1 } });
    assert.deepEqual(result.products.map(p => p.product_id), ['positive'], query);
    assert.notEqual(result.metadata.search_decision.catalog_match, 'specific_miss');
  }
});

test('partial shade words, incompatible finishes and hidden conflicting codes cannot qualify', () => {
  for (const [title, name, value] of [
    ['Lipstick #02 Rose Gold', 'Color', 'Rose'], ['Lipstick #02 Rose Gold', 'Shade', '#02 Rose'],
    ['Fig Lipstick #02', 'Color', 'Plum'], ['Rose Gold Lipstick #02', 'Color', 'Rose'],
    ['Lipstick #02', '', 'Plum'], ['Lipstick #02 Fig', 'Finish', 'Soft Plum'],
    ['Lipstick #02 Fig', 'Weight', '0.12 oz (#03)'], ['Lipstick #02 Fig', 'Size', '50ml | 03'],
    ['Graphic Tee #02', 'Color', '#03 Black'], ['Graphic Tee #02', 'Shade', 'Black'],
  ]) {
    const v = name ? { selected_options: [{ name, value }] } : { title: value };
    assert.equal(exactProductRank(title, { title, variants: [v] }), 0, JSON.stringify(v));
  }
});

test('a sample, refill or multipack is only a candidate unless the requested title specifies that format', () => {
  const { strongCatalogMatch } = require('../src/services/catalogDiscovery');
  for (const label of ['Deluxe Sample', 'Refill', 'Set of 3', 'Pack of 2', '2-Pack', '4 pack']) {
    for (const name of ['', 'Pack', 'Quantity', 'Style', 'Type']) {
      const variant = name ? { selected_options: [{ name, value: label }] } : { title: label };
      const row = { title: 'Lipstick #02 Fig', variants: [variant] };
      assert.equal(exactProductRank(row.title, row), 1, label + name);
      assert.equal(strongCatalogMatch(row.title, row), false);
      assert.equal(strongCatalogMatch('Daily Cleanser', { ...row, title: 'Daily Cleanser' }), false);
      const title = row.title + ' ' + label;
      assert.equal(strongCatalogMatch(title, { title, variants: [variant] }), true);
      assert.equal(strongCatalogMatch(row.title, { ...row, variants: [variant, { title: 'Full Size' }] }), true);
    }
  }
});

test('a same-title sample does not prove absence, while an unrelated sample cannot prevent a specific miss', async t => {
  setFlag(t, ROUTING, '1');
  const query = 'Frostvale Lipstick #02 Fig';
  const { intent, adjustedPayload } = await buildFindProductsMultiContext({
    payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
  });
  for (const title of ['Lipstick #02 Fig', 'Lipstick #04 Rose']) {
    const row = { title, brand: 'Frostvale', product_id: 'sample', price: 20, currency: 'USD', variants: [{ title: 'Deluxe Sample' }] };
    const result = applyFindProductsMultiPolicy({ intent, requestPayload: adjustedPayload,
      generalCatalogHop: true, rawUserQuery: query, metadata: {},
      response: { success: true, products: [row], total: 1 } });
    const decision = result.metadata.search_decision.catalog_match;
    assert.notEqual(decision, 'named');
    assert.equal(decision === 'specific_miss', title.endsWith('Rose'));
  }
});

test('shade names and model colors survive variant formatting without dropping the exact first page', async t => {
  setFlag(t, ROUTING, '1');
  const option = (name, value) => ({ selected_options: [{ name, value }] });
  const examples = [
    ...['3.5g', 'Mini', '30 ml', 'Soft Matte', '3.5g (0.12 oz)', 'Travel Size'].map(s =>
      ['Lipstick #02 Fig ' + s, option('Color', 'Fig')]),
    ['Serum #02 Fig 30 ml', { title: '#02 Fig' }],
    ['Foundation #02 Light Medium', { title: 'Light Medium' }],
    ['Foundation #02 Light Medium 30 ml', { title: 'Light Medium' }],
    ['Graphic Tee #02', { title: 'Black / M' }],
    ['Graphic Tee #02', option('Title', 'Black / M')],
    ['Lamp #02', option('Title', 'Default Title')],
    ['Runner #02', { title: 'US 9.5 / Wide' }],
    ['Runner #02', option('Width', 'Wide')],
    ...['Runner', 'Mug', 'Tote', 'Lamp', 'Travel Duffel', 'Record Player'].map(kind => [kind + ' #02', option('Color', 'Black')]),
    ...['1 pack', '1-Pack', 'Pack of 1', 'Set of 1'].flatMap(value => [
      ['Foundation #02 Fig', { title: value }], ['Foundation #02 Fig', option('Pack', value)],
    ]),
    ['Lipstick #02 Fig Refill', { title: '#02 Fig (Refill)' }],
  ];
  for (const [title, variant] of examples) {
    const query = 'Frostvale ' + title;
    const item = { product_id: 'exact', title, brand: 'Frostvale', price: 18, currency: 'USD', variants: [variant] };
    assert.equal(exactProductRank(query, item), 3, JSON.stringify(item));
    const { intent, adjustedPayload } = await buildFindProductsMultiContext({
      payload: { search: { query, market: 'US' } }, metadata: {}, generalCatalogHop: true,
    });
    const result = applyFindProductsMultiPolicy({ intent, requestPayload: adjustedPayload,
      generalCatalogHop: true, rawUserQuery: query, metadata: {},
      response: { success: true, products: [item], total: 1 } });
    assert.deepEqual(result.products.map(p => p.product_id), ['exact'], query);
    // Travel is an existing scenario intent. It keeps the product through
    // its own policy and must not be reclassified by the title matcher.
    if (intent.query_class === 'scenario') assert.equal(result.metadata.search_decision.final_decision, 'products_returned');
    else if (/#02$/.test(title) && variant.selected_options?.some(o => o.name === 'Color')) {
      // The product stays visible. No proof that a bare code denotes a
      // model instead of a shade, so do not stop further discovery.
      assert.equal(result.metadata.search_decision.catalog_match, undefined, query);
    } else assert.equal(result.metadata.search_decision.catalog_match, 'named', query);
  }
});

test('a complete shade takes precedence over words that can also denote apparel size', () => {
  for (const [title, label] of [
    ['Foundation #02 Light Medium', 'Light'], ['Foundation #02 Light Medium', '#02 Light'],
    ['Lipstick #02 Rose Gold Mini', 'Rose'], ['Lipstick #02 Fig 3.5g', '#03 Fig'],
    ['Lipstick #02 Fig', '#02 Plum (Refill)'], ['Lipstick #02', 'Black / M'],
    ['Graphic Tee #02', '#03 Black / M'], ['Runner #02', 'US 9.5 / #03'],
  ]) assert.equal(exactProductRank(title, { title, variants: [{ title: label }] }), 0, title + ' | ' + label);
  const title = 'Lipstick #02 Fig';
  assert.equal(exactProductRank(title, { title, variants: [{ title: '#02 Fig (Refill)' }] }), 1);
});

test('visible product relevance and stale confidence are reconciled without lifting any veto', t => {
  setFlag(t, ROUTING, '1');
  const { finalizeCatalogPage } = require('../src/services/catalogDiscovery');
  function check(query, titles, metadata = {}) {
    const input = { products: titles.map(title => ({ title })), has_good_match: true, match_confidence: 0.8,
      total: titles.length, pagination: { total_count:5, has_more:true, total_pages:5 },
      metadata:{primary_lane:'general_catalog', search_decision:{ final_decision:'products_returned' }, ...metadata} };
    return finalizeCatalogPage(input, { query });
  }
  for (const [q, titles] of [['running shoes',['Magic Foot Peeling Shoes','Run Bone Conduction Headphones']],
    ['cotton t-shirt',[]],['ceramic coffee mug',['Camping Stove']],['backpack',['Pillow']]]) {
    const answer = check(q, titles);
    assert.deepEqual(answer.products, [], q);
    assert.equal(answer.has_good_match,false);
    assert.equal(answer.match_confidence,0);
    assert.equal(answer.pagination.total_count,0);
    assert.equal(answer.pagination.has_more,false);
    assert.equal(answer.metadata.search_decision.final_decision,'no_candidates');
    // Rows this step removed make the page partial. A page that came in empty was emptied by our own filters earlier:
    // that search completed, and must not be reported as one that did not.
    assert.deepEqual([answer.metadata.partial, answer.metadata.rows_withheld], titles.length ? [true, undefined] : [undefined, true]);
  }
  const rows = ['LED Vanity Mirror','Bluetooth Headphone','Wireless Headphones'];
  assert.deepEqual(check('wireless headphones',rows).products.map(p=>p.title), [rows[2],rows[1]]);
  assert.equal(check('running shoes',['Red Running Shoes']).products.length,1);
  const foundation = { title: 'Long Lasting Foundation', product_type: 'foundation' };
  const other = { title:'Chair Cover',category:'furniture' };
  const page = finalizeCatalogPage({products:[other,foundation],total:18,pagination:{next_cursor:'next',has_more:true},
    metadata:{primary_lane:'general_catalog'}},{query:'foundation makeup'});
  assert.deepEqual(page.products,[foundation]);
  assert.equal(page.pagination.next_cursor,'next');
  assert.equal(page.pagination.has_more,true);
  assert.equal(page.total,undefined);
  const locked = {decision_locked:true,final_decision:'strict_empty'};
  assert.equal(check('wireless headphones',rows,{search_decision:locked}).metadata.search_decision,locked);
  process.env[ROUTING]='0';
  assert.equal(check('wireless headphones',rows).products.length,3);
});

test('general subject matches are weak and preserve original policy and literal ranking', t => {
  setFlag(t, ROUTING, '1');
  const { finalizeCatalogPage, strongCatalogMatch } = require('../src/services/catalogDiscovery');
  const page = (query, row, search = {}, meta = {}) => {
    const body = { products:[row], has_good_match:true, match_confidence:0.98,
      metadata:{primary_lane:'general_catalog', ...meta} };
    return finalizeCatalogPage(body, {query,...search});
  };
  for (const [query,title] of [
    ['running shoes','Trail Sneakers'], ['sneaker','Running Shoes'], ['couch','Modern Sofas'],
    ['sofas','Couch'], ['dress','Dresses'], ['dresses','Silk Dress'], ['watch','Watches'],
    ['batteries','Battery'], ['box','Boxes'], ['mug','Mugs'], ['brush','Brushes'],
    ['knife','Kitchen Knives'], ['shelves','Shelf'], ['t-shirts','Cotton Tee'], ['rucksack','Backpacks'],
  ]) {
    const row = {title};
    const result = page(query,row);
    assert.deepEqual(result.products,[row],query);
    assert.equal(result.has_good_match,false,query);
    assert.equal(result.match_confidence,0,query);
    assert.equal(strongCatalogMatch(query,row),false,query);
    assert.notEqual(exactProductRank(query,row),3,query);
  }
  for (const [query,title] of [
    ['couch','Sofa Covers'], ['running shoes','Sneaker Cleaner'], ['running shoes','Sneaker Cleaner Kit'], ['dress','Dress Shoes'],
    ['shoe','Shoe Laces'], ['dress','Headdress'], ['dress','Dresser'], ['glass','Glasses'],
    ['headphones','Case for Headphone'], ['sneakers','Foot Peeling Shoes'], ['couch','Sofabed'],
  ]) assert.equal(page(query,{title}).products.length,0,title);
  assert.equal(page('couch',{title:'Mirror',description:'Sofa',brand:'Sofa'}).products.length,0);
  assert.equal(page('couch',{title:'Oslo',product_type:'Sofas'}).products.length,1);
  for (const [query,title] of [
    ['face moisturizer','Calming Cream for Face and Neck Daily Face Moisturizer'],
    ['hydrating toner','For Men Neofeel Hydrating Toner'], ['shampoo','The Pre-Shampoo Nourishing Mask'],
    ['running shoes','Sneakers with Case'], ['t-shirt','Long Sleeve Tee'],
  ]) assert.equal(page(query,{title}).products.length,1,title);
  for (const scope of [{store_domain:'x.example'}, {brand:'Other'}, {page:2}, {filters:{}}]) {
    assert.equal(page('couch',{title:'Sofa'},scope).has_good_match,true);
  }
  assert.equal(page('couch',{title:'Sofa'}, {}, {partial:true}).has_good_match,true);
  process.env[ROUTING]='0';
  assert.equal(page('couch',{title:'Sofa'}).has_good_match,true);
});
