'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const flag = 'SHOPIFY_GLOBAL_CATALOG_HOSTED_SG_MALAY_AGENT_ID';
const id = 'agent_0123456789abcdef';
const query = 'beg galas kalis air';
const english = 'waterproof backpack';
const input = Object.freeze({ query, market: 'SG', page: 1, page_size: 5 });
const v = { id: 'gid://shopify/ProductVariant/11', title: 'Regular',
  seller: { domain: 'example.shop' }, url: 'https://example.shop/products/travel',
  price: { amount: 1050, currency: 'SGD' }, availability: { available: true } };
const rows = [{ id: 'gid://shopify/Product/1', title: 'Travel bag', variants: [v] }];
const own = Object.freeze({ products: Object.freeze([{ title: 'Original item' }]) });
let door;
before(async () => { door = await import('../mcp-server/src/globalCatalogServeDoor.js'); });

function harness({ settings, primary, search, active = () => id, dialect = 'mcp', auth, atProjection, ...opts } = {}) {
  const env = { [flag]: id, [door.HOSTED_AGENTS_FLAG]: id, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', ...settings };
  const calls = [], inner = [], logs = [];
  const scope = { hostedAgentId: () => id, auth_mode: 'mcp_oauth', ...auth };
  const serve = door.createGlobalCatalogServe({ env, ...opts, log: {
    info(f) { logs.push(f); atProjection?.(); }, warn: f => logs.push(f) },
    search(args) { calls.push(args); return search ? search(args, env) : rows; } });
  const view = door.globalCatalogServeSurface({ tools: [], callTool(_, args) {
    inner.push(args);
    return primary ? primary(env) : own;
  } }, { serve, dialect, invokeContext: () => scope, activeCatalogTesterId: active });
  const ask = (args = input, rest) => view.callTool('search_catalog', args, {}, rest);
  const plan = (args = input) => serve.plan({ toolName: 'search_catalog', dialect, toolArgs: args,
    agentId: () => id, hostedAgentId: () => id, activeCatalogTesterId: active });
  return { env, serve, ask, plan, inner, calls, logs };
}

test('only Shopify sees the translation, never primary, variant selection, logs or the buyer note', async () => {
  const { createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  const sent = [];
  const client = createHostShopifyCatalogClient({ env: {}, profileUrl: 'https://ucp.example/profile',
    fetchImpl: async (_, request) => {
      sent.push(JSON.parse(request.body).params.arguments.catalog);
      return { status: 200, json: async () => ({ result: { structuredContent: { ucp: { status: 'success' }, products: rows } } }) };
    } });
  const h = harness({ search: args => client.search(args) });
  const p = h.plan();
  assert.deepEqual([p.asked, p.query, p.choiceQuery], [query, query, query]);
  const result = await h.ask();
  assert.deepEqual(sent, [{ query: english, pagination: { limit: 10 }, filters: { ships_to: { country: 'SG' } },
    context: { address_country: 'SG', currency: 'SGD' } }]);
  assert.equal(h.inner[0], input);
  assert.equal(result.products, own.products);
  assert.equal(result.shopify_catalog_results.length, 1);
  assert.match(result.shopify_catalog_note, /English translation.*original request/);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].sg_malay_rendered, true);
  assert.doesNotMatch(JSON.stringify([h.logs, result.shopify_catalog_note]), /backpack|beg galas|Travel bag|example.shop|1050/);
  assert.ok(require('../src/config/sandbox').LIVE_READ_FLAGS.some(f => f.name === flag));
});

test('with no isolated active trial, keep existing wording and never enable a new source', async () => {
  for (const settings of [{ [flag]: '' }, { [flag]: '1' }, { [flag]: id + ',' + id }, { [flag]: 'agent_12345678' },
    { [door.SERVE_AGENTS_FLAG]: id }, { [door.REPLACES_OWN_FLAG]: id }, { SHOPIFY_GLOBAL_CATALOG_LANE: 'shadow' },
    { RECALL_SERVE_AGENT_IDS: id }, { MCP_FEDERATED_DISCOVERY_AGENT_IDS: id }]) {
    const h = harness({ settings });
    assert.doesNotMatch((await h.ask()).shopify_catalog_note, /English translation/);
    assert.deepEqual(h.calls.map(c => c.query), [query]);
    assert.equal(h.logs[0].sg_malay_rendered, undefined);
  }
  for (const active of [null, () => null, () => 'agent_12345678', () => { throw Error(); }]) {
    const h = harness({ active });
    await h.ask();
    assert.deepEqual(h.calls.map(c => c.query), [query]);
  }
  for (const opts of [{ queryWithheld: () => true }, { dialect: 'ucp' }, { settings: { [door.HOSTED_AGENTS_FLAG]: '' } },
    { settings: { MCP_CATALOG_OAUTH_TESTERS_ONLY: '0' } }, ...['synthetic','auth_degraded','auth_replayed','ambiguous_credentials']
      .map(k => ({ auth: { [k]: true } }))]) {
    const h = harness(opts);
    assert.equal(await h.ask(), own);
    assert.equal(h.calls.length, 0);
  }
});

test('trial abstains on scoped requests, ambiguous wording, changed text and deferred matching', async () => {
  for (const extra of [{ market: 'US' }, { market: 'ſg' }, { page: 0 }, { page: '1' }, { page_size: 51 },
    { currency: 'SGD' }, { category: 'bags' }, { merchant_id: 'seller' }, { in_stock_only: true }, { price_max: 40 },
    { query: query + '  ' }, { query: 'beg\u200b galas' }, { query: 'beg galas ２５ L' },
    { query: 'beg galas tanpa zip' }, { query: 'beg galas XYZ23' }, { query: 'beg galas waterproof' }]) {
    const args = { ...input, ...extra };
    const options = { [door.SEARCH_LIMITS_FLAG]: '1', [door.CATEGORY_WORDS_FLAG]: '1' };
    const a = harness({ settings: options }), b = harness({ settings: { ...options, [flag]: '' } });
    await a.ask(args);
    await b.ask(args);
    assert.deepEqual(a.calls.map(c => c.query), b.calls.map(c => c.query));
    assert.ok(!a.plan(args)?.malay);
  }
  const h = harness();
  await h.ask(input, { searchRows: new WeakMap() });
  assert.deepEqual(h.calls.map(c => c.query), [query]);
  for (const term of ['buyer@example.test', 'https://example.shop', 'password: secret']) {
    assert.equal(h.plan({ ...input, query: query + ' ' + term }), null);
  }
});

test('preserve current budget interpretation on both sides of an explicit quantity', async t => {
  const old = process.env;
  process.env = { ...old, MCP_GENERAL_CATALOG_SEARCH_ENABLED: '0', SEARCH_BUDGET_REQUIRE_MARKER: '1' };
  t.after(() => { process.env = old; });
  const args = { ...input, query: query + ' 25 L' };
  const h = harness();
  await h.ask(args);
  assert.deepEqual(h.calls.map(c => c.query), ['25 L waterproof backpack']);
  assert.equal(h.plan({ ...args, query: args.query + ' under $50' }), null);
  process.env.SEARCH_BUDGET_REQUIRE_MARKER = '0';
  for (const raw of ['beg galas 20', 'beg galas 20 L', 'beg galas 20L']) {
    const a = { ...input, query: raw };
    const p = h.plan(a);
    if (!door.queryOnlySourcesAllowed(a, 'mcp')) assert.equal(p, null);
    if (p?.malay) assert.equal(door.queryOnlySourcesAllowed({ query: p.malay.query }, 'mcp'), true);
  }
});

test('use the primary length cap before dispatch and keep a valid original if its translation is longer', async t => {
  const old = process.env;
  process.env = { ...old, SEARCH_BUDGET_REQUIRE_MARKER: '1', SEARCH_QUERY_MAX_CHARS: '50' };
  t.after(() => { process.env = old; });
  const h = harness({ settings: { SEARCH_QUERY_MAX_CHARS: '50' } });
  const long = 'bekas makanan segi empat tepat keluli tahan karat dengan penutup 750 ml';
  await h.ask({ ...input, query: long });
  assert.equal(h.calls.length, 0);
  const shorter = 'gulungan pita pelekat dua muka kalis air 100 mm';
  await h.ask({ ...input, query: shorter });
  assert.deepEqual(h.calls.map(c => c.query), [shorter]);
});

test('recheck the grant, source controls and trial at dispatch and delivery, including timeout fallback', async () => {
  const timeout = Object.freeze({ status: 'error', error_code: 'CATALOG_SEARCH_TIMEOUT', products: [] });
  const settings = { [door.BESIDE_FAILED_FLAG]: '1' };
  for (const primary of [own, timeout]) {
    let eligible = true;
    const ending = harness({ settings, primary: () => primary, active: () => eligible ? id : null,
      atProjection: () => { eligible = false; } });
    assert.equal(await ending.ask(), primary);
    for (const change of ['tester', 'grant', 'shadow', 'flag', 'kill']) {
      let current = true;
      const h = harness({ settings, active: () => current ? id : null, queryWithheld: () => change === 'kill' && !current });
      const p = h.plan();
      assert.ok(p.malay);
      const pending = h.serve.start(p);
      if (change === 'shadow') h.env.SHOPIFY_GLOBAL_CATALOG_LANE = 'shadow';
      else if (change === 'tester') h.env.MCP_CATALOG_OAUTH_TESTERS_ONLY = '0';
      else if (change === 'flag') delete h.env[flag];
      else current = false;
      assert.equal((await h.serve.start(p)).reason, 'query_withheld');
      assert.equal(await h.serve.finish(primary, p, pending, {}), primary);
      assert.equal(h.calls.length, 1);
    }
  }
  const fallback = await harness({ settings, primary: () => timeout }).ask();
  assert.match(fallback.shopify_catalog_note, /English translation/);
  assert.equal(fallback.metadata.partial, true);
  const denied = { products: [], error: { code: 'CATALOG_ACCESS_DENIED' } };
  assert.equal(await harness({ settings, primary: () => denied }).ask(), denied);
});

test('no second call, retry or false result on provider failure, empty, duplicate or deadline', async () => {
  for (const search of [() => [], () => { throw Error('provider fixture'); }, () => new Promise(() => {})]) {
    const h = harness({ deadlineMs: 12, search });
    assert.equal(await h.ask(), own);
    assert.equal(h.calls.length, 1);
    if (h.logs.at(-1).reason === 'timeout') assert.ok(h.calls[0].signal.aborted);
  }
  const duplicate = { products: [{ product_url: v.url }] };
  const h = harness({ primary: () => duplicate });
  assert.equal(await h.ask(), duplicate);
  assert.equal(h.logs.at(-1).reason, 'all_duplicates');
});
