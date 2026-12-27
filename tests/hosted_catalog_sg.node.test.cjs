'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
let door, client, PivotaCommerceError;
before(async () => {
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  client = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  ({ PivotaCommerceError } = await import('../safety-kernel/src/errors.js'));
});
const id = 'agent_0123456789abcdef';
const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_ALTERNATIVES_AGENT_ID';
const field = 'shopify_sg_alternatives';
const ordinary = { query: 'garden tray', market: 'SG' };
const opt = Object.freeze({ ...ordinary, [field]: true });
const hosted = { auth_mode: 'mcp_oauth', hostedAgentId: () => id };
const variant = (n, currency, amount = 1499, available = true) => ({
  id: 'gid://shopify/ProductVariant/' + n, seller: { domain: 'shop.example' },
  url: 'https://shop.example/products/tray?variant=' + n + '&shclid=click',
  title: 'Size ' + n, price: { amount, currency }, availability: { available },
});
const product = (...variants) => ({ id: 'gid://shopify/Product/10', title: 'Garden tray', variants });
const standard = [product(variant(1, 'SGD'))];

function harness({ search, primary = () => ({ products: [] }), auth = hosted, settings, dialect, ...options } = {}) {
  const env = { [flag]: id, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', [door.HOSTED_AGENTS_FLAG]: id, ...settings };
  const calls = [], inner = [], lines = [];
  const serve = door.createGlobalCatalogServe({ env, shadowOff: () => true, ...options, log: { info: f => lines.push(f) },
    search(args) { calls.push(args); return search ? search(args, env) : standard; } });
  const surface = { tools: [{ name: 'search_catalog', inputSchema: { properties: {} } }],
    callTool(_, args) { inner.push(args); return primary(args); } };
  const view = door.globalCatalogServeSurface(surface, { serve, dialect, invokeContext: () => auth });
  const ask = (args = opt, rest) => view.callTool('search_catalog', args, {}, rest);
  return { ask, serve, view, surface, calls, inner, lines, env };
}

test('SG follow-up makes one filtered search and retains only exact SGD variant prices after observing all options', async () => {
  const sent = [];
  const raw = product(variant(1, 'USD'), variant(2, 'SGD'), variant(3, 'SGD', 0), variant(4, 'SGD', 5.5),
    { ...variant(5, 'USD'), price: undefined, list_price: { amount: 600, currency: 'SGD' } });
  const transport = client.createHostShopifyCatalogClient({ env: {}, profileUrl: 'https://ucp.example/profile',
    fetchImpl: async (_, o) => {
      sent.push(JSON.parse(o.body).params.arguments.catalog);
      return { status: 200, json: async () => ({ result: { structuredContent: { ucp: { status: 'success' }, products: [raw] } } }) };
    } });
  const base = Object.freeze({ products: Object.freeze([{ title: 'Own result' }]) });
  const h = harness({ search: args => transport.search(args), primary: () => base });
  assert.equal(h.view.tools[0].inputSchema.properties[field].type, 'boolean');
  assert.equal(h.surface.tools[0].inputSchema.properties[field], undefined);
  const v = await h.ask();
  assert.deepEqual(h.inner, [ordinary]);
  assert.equal(v.products, base.products);
  assert.deepEqual(sent, [{ query: ordinary.query, pagination: { limit: 10 },
    filters: { ships_to: { country: 'SG' }, ships_from: [{ country: 'SG' }] },
    context: { address_country: 'SG', currency: 'SGD' } }]);
  const [item] = v.shopify_catalog_results;
  assert.equal(item.catalog_list_price, null);
  assert.equal(item.matched_shopify_variant_id, undefined);
  assert.equal(item.catalog_variants.length, 1);
  const [option] = item.catalog_variants;
  assert.equal(option.product_url, raw.variants[1].url);
  assert.equal(option.shopify_variant_id, raw.variants[1].id);
  assert.deepEqual(option.catalog_list_price, { amount_minor: 1499, currency: 'SGD' });
  assert.doesNotMatch(v.shopify_catalog_note, /prepare_purchase/);
  assert.match(v.shopify_catalog_note, /Never default.*substitute/);
  assert.equal(h.lines[0].sg_alternatives, true);
  assert.doesNotMatch(JSON.stringify(h.lines), /1499|shop\.example|Size |tray|USD|gid:|click/i);
  const original = await h.ask(ordinary);
  assert.deepEqual(sent[1].filters, { ships_to: { country: 'SG' } });
  assert.equal(original.shopify_catalog_results[0].catalog_variants.length, 5);
  assert.equal(h.lines[1].sg_alternatives, undefined);
  for (const bad of [{ market: 'US' }, { currency: 'USD' }, { strictDiscovery: true }, { sellerHost: 'shop.example' }, { price: { min: 1 } }]) {
    await assert.rejects(transport.search({ ...ordinary, currency: 'SGD', sgAlternatives: true, ...bad }), { code: 'INVALID_ARGUMENTS' });
  }
  assert.equal(sent.length, 2);
});

test('a smaller requested page bounds both the provider request and the SG supplement', async () => {
  const second = { ...product({ ...variant(2, 'SGD'), url: 'https://shop.example/products/second' }),
    id: 'gid://shopify/Product/20' };
  const h = harness({ search: () => [...standard, second] });
  const out = await h.ask({ ...opt, page_size: 1 });
  assert.equal(h.calls[0].limit, 1);
  assert.equal(out.shopify_catalog_results.length, 1);
});

test('unauthorized or competing routes cannot discover or invoke Singapore follow-up', async () => {
  for (const config of [{ shadowOff: undefined }, { shadowOff: () => false }, { dialect: 'ucp' }, { queryWithheld: () => true }, { auth: { auth_mode: 'api_key', agent_id: id },
    settings: { [door.SERVE_AGENTS_FLAG]: id } }, ...['synthetic', 'auth_degraded', 'auth_replayed', 'ambiguous_credentials']
      .map(k => ({ auth: { ...hosted, [k]: true } })),
    ...[{ [flag]: '' }, { [flag]: '1' }, { [flag]: id + ',' + id }, { MCP_CATALOG_OAUTH_TESTERS_ONLY: '0' },
      { [door.HOSTED_AGENTS_FLAG]: '' }, { RECALL_SERVE_AGENT_IDS: id }, { MCP_FEDERATED_DISCOVERY_AGENT_IDS: id }].map(settings => ({ settings }))]) {
    const h = harness(config);
    assert.equal(h.view.tools[0].inputSchema.properties[field], undefined);
    await assert.rejects(h.ask(), { code: 'INVALID_ARGUMENTS' });
    assert.deepEqual([h.calls.length, h.inner.length], [0, 0]);
  }
});

test('reject invalid, scoped, deferred or sensitive requests without broadening them or sending them to either source', async () => {
  const h = harness({ settings: { [door.SEARCH_LIMITS_FLAG]: '1', [door.CATEGORY_WORDS_FLAG]: '1' } });
  for (const args of [{ market: 'ſg' }, { market: '' }, { market: 'US' }, { market: ['SG'] }, { page: 0 }, { page: '1' },
    { page: 2 }, { page_size: 51 }, { page_size: 1.1 }, { price_max: 25 }, { currency: 'USD' }, { in_stock_only: true },
    { query: 'cup pwd:example' }, { query: '保温杯 密码 abcdef' }, { query: 'cup 地址:示例' }, { query: 'garden tray '.repeat(20) },
    { merchant_id: 'store' }, { query: 'garden tray for pat@example.com' }, { category: 'Trays' }, { query: 'trays under $40' }]) {
    await assert.rejects(h.ask({ ...opt, ...args }), { code: 'INVALID_ARGUMENTS' });
  }
  await assert.rejects(h.ask(opt, { searchRows: new WeakMap() }), { code: 'INVALID_ARGUMENTS' });
  assert.deepEqual([h.calls.length, h.inner.length], [0, 0]);
});

test('withdrawal, veto, timeout or thrown failure cannot turn alternatives into a primary answer', async () => {
  const value = { products: [] };
  for (const key of [flag, door.HOSTED_AGENTS_FLAG, 'MCP_CATALOG_OAUTH_TESTERS_ONLY']) {
    const h = harness({ primary: () => value, search(_, env) { delete env[key]; return standard; } });
    assert.equal(await h.ask(), value);
  }
  let valid = true;
  const h = harness({ auth: { ...hosted, hostedAgentId: () => valid ? id : null },
    primary: () => value, search() { valid = false; return standard; } });
  assert.equal(await h.ask(), value);
  const settings = { [door.BESIDE_FAILED_FLAG]: '1' };
  for (const page of [{ ...value, error_code: 'CATALOG_ACCESS_DENIED' }, { ...value, error_code: 'CATALOG_SEARCH_TIMEOUT' },
    { ...value, metadata: { external_seed_skip_reason: 'overloaded' } }, { ...value, metadata: { external_seed_incomplete: true } },
    { ...value, metadata: { route_health: { external_seed_skip_reason: 'query_timeout' } } },
    { ...value, metadata: { partial: true } }, { ...value, metadata: { primary_recall_degraded: true } },
    { ...value, metadata: { strict_empty: true } }, { ...value, clarification: { question: 'Which?' } }]) {
    assert.equal(await harness({ settings, primary: () => page }).ask(), page);
  }
  const failure = new PivotaCommerceError('CATALOG_SEARCH_TIMEOUT');
  await assert.rejects(harness({ settings, primary: async () => { await Promise.resolve(); throw failure; } }).ask(), e => e === failure);
});

test('an explicit incomplete or failed primary read anywhere in the decision preserves the original SG response', async () => {
  const { primaryAllowsSupplement } = await import('../mcp-server/src/catalogPrimaryDecision.js');
  const fields = [status => status, status => ({ metadata: status }),
    ...['route_health', 'proxy_search_fallback', 'search_decision'].map(key => status => ({ metadata: { [key]: status } }))];
  for (const wrap of fields) {
    for (const failure of [{ degraded: true }, { code: 'BEAUTY_PRIMARY_RECALL_FAILED' },
      { code: 'CATALOG_RECALL_FAILED' }, { incomplete: true }, { partial: true }, { primary_recall_degraded: true },
      { success: false }, { ok: false }, { isError: true }, { status: 'partial' }, { status: 'incomplete' },
      { status: 'failed' }, { status: 'degraded' }, { status: 'error' }]) {
      const page = Object.freeze({ success: true, products: [], ...wrap(failure) });
      const h = harness({ primary: () => page });
      const out = await h.ask();
      assert.equal(out, page, JSON.stringify(page));
      assert.equal(out.shopify_catalog_results, undefined);
      assert.equal(out.shopify_catalog_note, undefined);
    }
  }
  // The more conservative read policy is opt-in. Ordinary supplementation stays unchanged.
  const partial = { success: true, products: [], metadata: { incomplete: true } };
  assert.equal(primaryAllowsSupplement(partial), true);
  assert.equal(primaryAllowsSupplement(partial, { requireCompleteRead: true }), false);
  assert.equal((await harness({ primary: () => partial }).ask(ordinary)).shopify_catalog_results.length, 1);
});

test('distinguish empty, sold-out, duplicate-only and incomplete alternatives without losing the primary response', async () => {
  for (const v of [variant(1, 'USD'), variant(1, 'SGD', 100, false), variant(1, 'SGD')]) {
    const products = v.price.currency === 'SGD' && v.availability.available ? [{ product_url: v.url }] : [];
    const h = harness({ search: () => [product(v)], primary: () => ({ products }) });
    const out = await h.ask();
    assert.equal(out.products, products);
    assert.equal(out.shopify_catalog_results, undefined);
    assert.match(out.shopify_catalog_note, /no additional/);
    assert.equal(h.lines[0].reason, products.length ? 'all_duplicates' : 'no_results');
  }
  let signal;
  const slow = harness({ deadlineMs: 8, search: args => { signal = args.signal; return new Promise(() => {}); } });
  assert.match((await slow.ask()).shopify_catalog_note, /could not finish/);
  assert.equal(signal.aborted, true);
  assert.equal(slow.lines[0].reason, 'timeout');
});

test('the Shopify client distinguishes an incomplete SG result from a complete miss after price filtering and dedupe', async () => {
  const priced = variant(1, 'SGD');
  priced.url += '&shcgid=catalog';
  const unpriced = variant(2, 'USD');
  unpriced.url += '&shcgid=catalog';
  const paged = (...variants) => ({ ...product(...variants), variants_page_info: { has_next_page: true } });
  const duplicate = [{ product_url: priced.url }];
  for (const [products, own, reason, incomplete] of [
    [[{ ...product(), variants: null }], [], 'incomplete', 1],
    [[paged(unpriced)], [], 'incomplete', 1],
    [[paged(priced)], duplicate, 'incomplete', 1],
    [[], [], 'no_results', 0],
    [[product(priced)], duplicate, 'all_duplicates', 0],
    [[paged(unpriced, priced)], [], 'ok', 1],
  ]) {
    const transport = client.createHostShopifyCatalogClient({ env: {}, profileUrl: 'https://ucp.example/profile',
      fetchImpl: async () => ({ status: 200, json: async () => ({ result: { structuredContent: {
        ucp: { status: 'success' }, products,
      } } }) }) });
    const base = Object.freeze({ success: true, products: own });
    const h = harness({ search: args => transport.search(args), primary: () => base });
    const out = await h.ask();
    assert.equal(out.products, own);
    assert.equal(h.calls.length, 1);
    assert.equal(h.lines.length, 1);
    assert.equal(h.lines[0].reason, reason);
    assert.equal(h.lines[0].incomplete_responses, incomplete);
    assert.equal(h.lines[0].duplicates, own.length);
    if (reason === 'ok') {
      const [item] = out.shopify_catalog_results;
      assert.deepEqual(item.catalog_variants.map(v => v.shopify_variant_id), [priced.id]);
      assert.deepEqual(item.catalog_variants[0].catalog_list_price, { amount_minor: 1499, currency: 'SGD' });
      assert.equal(item.catalog_list_price, null);
      assert.match(out.shopify_catalog_note, /Only Shopify options with an SGD price/);
    } else {
      assert.equal(out.shopify_catalog_results, undefined);
      assert.match(out.shopify_catalog_note, incomplete ? /Availability is unknown/ : /no additional/);
      assert.doesNotMatch(out.shopify_catalog_note, incomplete ? /no additional/ : /Availability is unknown/);
    }
  }
});

test('filter failures have an independent breaker while rate limits and concurrency remain shared', async () => {
  const h = harness({ search: args => { if (args.sgAlternatives) throw Error('provider rejects filter'); return standard; } });
  for (let i = 0; i < 4; i++) await h.ask();
  assert.equal(h.calls.length, 3);
  assert.equal(h.lines.at(-1).reason, 'breaker_open');
  assert.equal((await h.ask(ordinary)).shopify_catalog_results.length, 1);
  const r = harness({ search: () => { throw Object.assign(Error(), { code: 'SHOPIFY_CATALOG_RATE_LIMITED' }); } });
  await r.ask();
  await r.ask(ordinary);
  assert.equal(r.calls.length, 1);
  assert.equal(r.lines.at(-1).reason, 'breaker_open');
  let resolve;
  const c = harness({ maxInFlight: 1, search: () => new Promise(done => { resolve = done; }) });
  const pending = c.ask();
  await c.ask(ordinary);
  assert.equal(c.lines.at(-1).reason, 'in_flight_cap');
  resolve(standard);
  assert.equal((await pending).shopify_catalog_results.length, 1);
});

test('SG alternatives preserve the active budget parser for quantity and model numbers', async t => {
  const general = 'MCP_GENERAL_CATALOG_SEARCH_ENABLED';
  const marker = 'SEARCH_BUDGET_REQUIRE_MARKER';
  for (const key of [general, marker]) {
    const saved = process.env[key];
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  const queries = ['jigsaw puzzle 1000 pieces', 'Sony WH-CH520 wireless headphones',
    'Logitech MX Master 3S mouse', 'Shure SM58 vocal microphone', 'Brother P-touch PT-D210 label maker'];
  for (const [catalog, budget] of [['0', '0'], ['0', '1'], ['1', '0'], ['1', '1']]) {
    process.env[general] = catalog;
    process.env[marker] = budget;
    const h = harness();
    const eligible = catalog === '1' || budget === '1';
    await assert.rejects(h.ask({ ...opt, query: 'garden tray under $50' }), { code: 'INVALID_ARGUMENTS' });
    for (const query of queries) {
      const result = h.ask({ ...opt, query });
      if (eligible) await result;
      else await assert.rejects(result, { code: 'INVALID_ARGUMENTS' });
    }
    assert.deepEqual(h.calls.map(a => a.query), eligible ? queries : []);
  }
});

test('withdrawing SG access after planning prevents the outbound request', async () => {
  const h = harness();
  const p = h.serve.plan({ toolName: 'search_catalog', toolArgs: ordinary, agentId: () => id,
    hostedAgentId: () => id, dialect: 'mcp', sgAlternatives: true });
  assert.equal(p.sgAlternatives, true);
  delete h.env[flag];
  assert.equal((await h.serve.start(p)).reason, 'query_withheld');
  assert.equal(h.calls.length, 0);
});
