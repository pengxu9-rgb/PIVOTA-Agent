'use strict';
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { rankFixture } = require('./_support/hostedRankScope.cjs');
const { MAX_QUERY_LENGTH } = require('../src/services/catalogSearchQuery');
const original = process.env;
process.env = { ...original, SEARCH_BUDGET_REQUIRE_MARKER: '1' };
after(() => { process.env = original; });

let wording, door, client;
before(async () => {
  ({ withHostedSearchWording: wording } = await import('../mcp-server/src/hostedSearchWording.js'));
  door = await import('../mcp-server/src/globalCatalogServeDoor.js');
  ({ createHostShopifyCatalogClient: client } = await import('../mcp-server/src/hostShopifyCatalogClient.js'));
});

function tool(query) {
  return Object.freeze({ name: 'search_catalog', description: 'Existing guidance.',
    inputSchema: Object.freeze({ type: 'object', additionalProperties: false,
      properties: Object.freeze({ query: Object.freeze(query), market: Object.freeze({ type: 'string' }) }) }) });
}

test('change only the query description and preserve English and mixed-script requirements', () => {
  const input = tool({ type: 'string', maxLength: 500 });
  const guided = wording(input);
  const text = guided.inputSchema.properties.query.description;
  assert.ok(text.length <= 1024);
  assert.match(text, /known US delivery.*market=US.*Never infer destination from language/);
  assert.match(text, /one concise English noun phrase on the first call.*English product terms as written/);
  assert.match(text, /Chinese, Japanese, Korean or mixed-script.*only generic terms/);
  assert.match(text, /native brand and product names.*model codes, suffixes and punctuation exactly/);
  assert.match(text, /requested item.*part for model.*dimension roles.*pack count and quantity per pack/);
  assert.match(text, /without, only and all exclusions.*separate filters/);
  assert.match(text, /Never drop constraints.*listing text.*retry automatically.*private or blocked/);
  assert.deepEqual(guided, tool({ ...input.inputSchema.properties.query, description: text }));
  assert.equal(wording(guided), guided);
  assert.equal(input.inputSchema.properties.query.description, undefined);
});

test('honor either tighter length bound before issuing the call, leaving validation unchanged', () => {
  for (const limit of [80, MAX_QUERY_LENGTH, 500, undefined]) {
    const input = tool({ type: 'string', maxLength: limit });
    const query = wording(input).inputSchema.properties.query;
    assert.equal(query.maxLength, limit);
    const cap = Math.min(limit ?? MAX_QUERY_LENGTH, MAX_QUERY_LENGTH);
    assert.ok(query.description.includes('within ' + cap + ' characters'));
    assert.match(query.description, /Remove conversational filler first.*unclear or still too long, ask before searching/);
  }
  for (const entry of [null, {}, { name: 'search_catalog' },
    { ...tool({ type: 'string' }), name: 'get_offers' },
    tool({ type: 'array' }), tool({ type: 'string', description: '' }),
    tool({ type: 'string', description: 'Preserve the tool owner’s instruction.' }),
    ...[0, -1, NaN, Infinity, '80', 1.1].map(maxLength => tool({ type: 'string', maxLength }))]) {
    assert.equal(wording(entry), entry);
  }
});

// Separate shopper trials. The second column is a manually prepared rendering,
// never a lookup table, language model output, runtime retry or product fixture.
// These assertions measure exactly what reaches both consumers, not relevance.
const pairs = [
  ['Please show me a plum linen pillowcase only, 50cm by 70cm', 'plum linen pillowcase only 50cm by 70cm'],
  ['松风 P-55C 陶瓷替换滤芯 不含水壶', 'ceramic replacement filter without pitcher for 松风 P-55C'],
  ['あお WX-30B 専用替刃 2枚入り3パック', 'replacement blades 3 packs of 2 for あお WX-30B'],
  ['직경 35mm 유리병용 검정 실리콘 뚜껑만', 'black silicone lid only for 35mm diameter glass jar'],
];

function fixture(guide = true) {
  const agent = 'agent_0123456789abcdef';
  const env = { ...rankFixture(), MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_QUERY_GUIDE: guide ? '1' : '0',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: agent,
    SHOPIFY_GLOBAL_CATALOG_HOSTED_KOREAN: '1', SHOPIFY_GLOBAL_CATALOG_HOSTED_CHINESE: '1',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_JAPANESE: '1', SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: '1' };
  const context = { auth_mode: 'mcp_oauth', hostedAgentId: () => agent, activeCatalogTesterId: () => agent };
  const primary = [], sent = [], logs = [];
  const catalog = client({
    env: {}, profileUrl: 'https://host.example/.well-known/profile',
    async fetchImpl(_url, init) {
      sent.push(JSON.parse(init.body).params.arguments.catalog);
      return { status: 200, json: async () => ({ result: { structuredContent: {
        ucp: { status: 'success' }, products: [],
      } } }) };
    },
  });
  const serve = door.createGlobalCatalogServe({ env, search: args => catalog.search(args),
    log: { info: data => logs.push(data) } });
  const surface = door.globalCatalogServeSurface({ tools: [tool({ type: 'string', maxLength: 500 })],
    callTool(_, args) { primary.push(args); return { success: true, status: 'success', products: [] }; },
  }, { serve, invokeContext: () => context });
  return { primary, sent, logs, description: surface.tools[0].inputSchema.properties.query.description, ask: args => surface.callTool('search_catalog', args) };
}

test('independent native and English trials retain the supplied words through the actual Shopify serializer', async () => {
  for (const [i, pair] of pairs.entries()) {
    for (const query of i % 2 === 0 ? pair : [...pair].reverse()) {
      for (const guide of [false, true]) {
        const f = fixture(guide);
        assert.equal(f.description?.includes('mixed-script'), guide);
        assert.equal(f.sent.length, 0);
        const input = Object.freeze({ query, market: 'US', page: 1, page_size: 5 });
        await f.ask(input);
        assert.deepEqual(f.primary, [input]);
        assert.equal(f.sent.length, 1, query);
        const [wire] = f.sent;
        assert.equal(wire.query, query);
        assert.deepEqual(wire.context, { address_country: 'US', currency: 'USD' });
        assert.deepEqual(wire.filters, { ships_to: { country: 'US' } });
        assert.ok(!JSON.stringify(f.logs).includes(query));
      }
    }
  }
});

test('no broadening, automatic retry or alternate spelling after a supplier veto', async () => {
  for (const fields of [{ merchant_id: 'limited' }, { page: 2 },
    { query: 'ceramic plate email: hidden@example.org' }, { query: '松风 电话：' },
    { query: 'あお パスワード' }, { query: '병뚜껑 연락처' }]) {
    const f = fixture();
    const args = { query: 'ceramic plate', market: 'US', ...fields };
    await f.ask(args);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.primary, [args]);
  }
});
