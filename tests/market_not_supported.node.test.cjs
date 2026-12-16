'use strict';
// MARKET_NOT_SUPPORTED: a product-link purchase (prepare_purchase, create_product_selection, start_purchase's URL
// branch) that names a well-formed country, market or currency the lane does not serve, and the A2A door's country
// refusal on a catalog-ID start. The full native surface over the real purchase
// clients, synthetic input, no network. The backend half replays the backend's own recorded answers
// (tests/fixtures/market-not-supported-backend-wire, written by the backend's route test).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const request = require('supertest');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');

const flags = {
  ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1',
  AGENT_PURCHASE_LINK_ENABLED: '1', AGENPAS_ENABLED: '1', AGENPAS_CONSENT_ENABLED: '1',
  AGENPAS_RAILS: 'a2a', AGENPAS_PUBLIC_BASE_URL: 'https://buyer.example',
  AGENPAS_LINK_SECRET: 'local-purchase-link-test-secret-123456789',
  AGENPAS_INTERNAL_READ_KEY: 'r'.repeat(32), AGENPAS_INTERNAL_CONSENT_KEY: 'w'.repeat(32),
  AGENPAS_HOSTED_HOSTS: 'pay.example', AGENPAS_LEGAL_HOSTS: 'legal.example',
  AGENT_PURCHASE_LINK_HOSTED_SHIPPING_ENABLED: '1',
  AGENT_PRODUCT_SELECTION_ENABLED: '1', AGENT_SELECTION_LINK_SECRET: 'selection-link-secret-for-tests-0123456789',
  AGENPAS_INTERNAL_SELECTION_KEY: 'k'.repeat(40),
};
const session = { user_ref: 'user_a', acp_session_id: 'session_a', agent_id: 'partner_a' };
// The picker's buyer ref is the gateway's own (`usr_...`, src/selection/token.js USER_REF_RE).
const selSession = { ...session, user_ref: 'usr_fixtureBuyerRef01' };
const selection = { product_url: 'https://shop.example/products/glow-serum', client_reference: 'msg-0001', market_country: 'US' };
const auth = { 'X-API-Key': 'fixture', 'X-Agent-User-JWT': 'test-buyer' };
const ap = 'ap_' + '1'.repeat(24);
const baseUrl = 'https://backend.example', create = baseUrl + '/agent/v2/commerce/purchases';
const pdp = 'https://shop.example/products/item';
const link = { merchant_domain: 'shop.example', product_url: pdp + '?variant=111', variant_id: '111', quantity: 1 };
const prepare = { ...link, market_country: 'US' };
const address = { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' };
const start = {
  ...link, idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1234, expected_currency: 'USD',
  customer_email: 'buyer@example.test', consent_version: 'fixture-1', shipping_address: address,
};
const shipTo = (country) => ({ shipping_address: { ...address, country } });
const { shipping_address: _a, customer_email: _e, ...withoutContact } = start;
const hostedStart = { ...withoutContact, collect_shipping: true };

const WIRE = path.join(__dirname, 'fixtures', 'market-not-supported-backend-wire');
// Every recorded file a test reads: the last test fails on any file in WIRE that none read.
const READ = new Set();
const wire = (name) => { READ.add(name + '.json'); return JSON.parse(fs.readFileSync(path.join(WIRE, name + '.json'), 'utf8')); };

async function fixture(t) {
  const old = { ...process.env };
  Object.assign(process.env, flags);
  t.after(() => {
    for (const k of Object.keys(flags)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  });
  const m = await import('../mcp-server/src/commerceToolSurface.js');
  const purchaseLink = await import('../mcp-server/src/purchaseLink.js');
  const state = {
    calls: [], prepare: [200, {}], create: [202, { purchase_id: ap, rail: 'a2a', rail_state: 'opened' }],
    selection: [500, {}],
  };
  const deps = {
    authHeaders: () => auth, baseUrl, logger: { warn() {}, info() {} },
    fetchImpl: async (url, init) => {
      const route = url === create + '/prepare' ? 'prepare' : url === create ? 'create'
        : url === baseUrl + '/agent/v2/commerce/product-selections' ? 'selection' : 'unexpected';
      state.calls.push({ route, body: init.body && JSON.parse(init.body) });
      const [status, result] = state[route] || [500, {}];
      return { status, text: async () => JSON.stringify(result) };
    },
  };
  const surface = m.createCommerceToolSurface({
    async execute() { throw new Error('unexpected catalog read'); },
  }, {
    cache: false, orchestratedPurchase: {
      createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps),
      agenpasLink: createAgenpasLinkMinter(), doorReader: { async readVariant() {} },
    },
  });
  async function error(name, args, ctx = session) {
    try { await surface.callTool(name, args, ctx); } catch (e) { return JSON.parse(m.toToolError(e).content[0].text).error; }
    assert.fail('expected refusal');
  }
  return { m, purchaseLink, state, surface, error };
}

function adapterFor(m, surface) {
  return import('../mcp-server/src/remoteMcpAdapter.js').then(({ createRemoteMcpAdapter, mountRemoteMcp }) => {
    const adapter = createRemoteMcpAdapter(surface, {
      authenticate(req) {
        if (req.authInfo?.invoke_authenticated !== true) throw new Error('authentication required');
        return { sessionContext: req.authInfo.sessionContext };
      },
      resolveSessionContext: (_req, verified) => verified.sessionContext,
    });
    return { adapter, mountRemoteMcp };
  });
}

// ---- 1. each field on its own: a well-formed unsupported value is MARKET_NOT_SUPPORTED, with its data ------------

test('prepare_purchase: an unsupported market_country is MARKET_NOT_SUPPORTED with field, value and supported_markets', async t => {
  const { state, error } = await fixture(t);
  for (const [sent, value] of [['CA', 'CA'], ['GB', 'GB'], ['jp', 'JP']]) {
    const e = await error('prepare_purchase', { ...prepare, market_country: sent });
    assert.equal(e.code, 'MARKET_NOT_SUPPORTED', sent);
    assert.equal(e.retriable, false);
    assert.deepEqual(e.detail, {
      code: 'MARKET_NOT_SUPPORTED', field: 'market_country', value, supported_markets: ['US'],
      problems: [{ field: 'market_country', value }],
    }, sent);
    assert.match(e.recovery, /supported_markets/);
  }
  assert.equal(state.calls.length, 0);
});

test('start_purchase: an unsupported shipping_address.country is MARKET_NOT_SUPPORTED', async t => {
  const { state, error } = await fixture(t);
  for (const [sent, value] of [['CA', 'CA'], ['gb', 'GB']]) {
    const e = await error('start_purchase', { ...start, ...shipTo(sent) });
    assert.equal(e.code, 'MARKET_NOT_SUPPORTED', sent);
    assert.deepEqual(e.detail, {
      code: 'MARKET_NOT_SUPPORTED', field: 'shipping_address.country', value, supported_markets: ['US'],
      problems: [{ field: 'shipping_address.country', value }],
    });
  }
  assert.equal(state.calls.length, 0);
});

test('start_purchase: an unsupported expected_currency is MARKET_NOT_SUPPORTED with supported_currencies, also with collect_shipping', async t => {
  const { state, error } = await fixture(t);
  for (const args of [{ ...start, expected_currency: 'CAD' }, { ...hostedStart, expected_currency: 'CAD' }]) {
    const e = await error('start_purchase', args);
    assert.equal(e.code, 'MARKET_NOT_SUPPORTED');
    assert.deepEqual(e.detail, {
      code: 'MARKET_NOT_SUPPORTED', field: 'expected_currency', value: 'CAD', supported_markets: ['US'],
      supported_currencies: ['USD'], problems: [{ field: 'expected_currency', value: 'CAD' }],
    });
  }
  assert.equal(state.calls.length, 0);
});

test('several unsupported fields: the first field and value, every one in problems, both supported lists', async t => {
  const { error } = await fixture(t);
  const e = await error('start_purchase', { ...start, ...shipTo('CA'), expected_currency: 'CAD' });
  assert.equal(e.code, 'MARKET_NOT_SUPPORTED');
  assert.deepEqual(e.detail, {
    code: 'MARKET_NOT_SUPPORTED', field: 'shipping_address.country', value: 'CA', supported_markets: ['US'],
    supported_currencies: ['USD'],
    problems: [{ field: 'shipping_address.country', value: 'CA' }, { field: 'expected_currency', value: 'CAD' }],
  });
});

// ---- 2. a missing or malformed field never changes the code ------------------------------------------------------

test('malformed or missing, alone or beside an unsupported value: INVALID_ARGUMENTS listing every problem', async t => {
  const { state, error } = await fixture(t);
  const cases = [
    // another spelling of a served code is not an unsupported market
    ['prepare_purchase', { ...prepare, market_country: 'us' }, ['market_country must be US']],
    ['prepare_purchase', { ...prepare, market_country: 'USA' }, ['market_country must be US']],
    ['prepare_purchase', { ...prepare, market_country: 'C1' }, ['market_country must be US']],
    ['prepare_purchase', { ...prepare, market_country: undefined }, ['market_country must be US']],
    // a padded code is malformed, as the backend reads it (exactly two letters)
    ['prepare_purchase', { ...prepare, market_country: ' sg ' }, ['market_country must be US']],
    ['prepare_purchase', { ...prepare, market_country: 'GB ' }, ['market_country must be US']],
    ['prepare_purchase', { ...prepare, market_country: '\tgb' }, ['market_country must be US']],
    ['start_purchase', { ...start, ...shipTo(' gb ') }, ['shipping_address.country must be US for a product link']],
    ['prepare_purchase', { ...prepare, market_country: 'CA', quantity: 0 }, ['market_country is CA', 'quantity must be 1 to 10']],
    ['prepare_purchase', { ...prepare, market_country: 'CA', variant_id: '112' }, ['product_url requires', 'market_country is CA']],
    ['start_purchase', { ...start, ...shipTo('us') }, ['shipping_address.country must be US for a product link']],
    ['start_purchase', { ...start, ...shipTo('C1') }, ['shipping_address.country must be two letters']],
    ['start_purchase', { ...start, ...shipTo('') }, ['shipping_address.country is required']],
    ['start_purchase', { ...start, expected_currency: 'cad' }, ['expected_currency must be a three-letter currency code']],
    ['start_purchase', { ...start, expected_currency: 'usd' }, ['expected_currency must be USD for a product link']],
    ['start_purchase', { ...start, expected_currency: undefined }, ['expected_currency must be USD for a product link']],
    ['start_purchase', { ...start, ...shipTo('CA'), quantity: 0 }, ['shipping_address.country is CA', 'quantity must be']],
    ['start_purchase', { ...start, ...shipTo('CA'), expected_currency: 'cad' }, ['shipping_address.country is CA', 'expected_currency must be a three-letter']],
    ['start_purchase', { ...start, expected_currency: 'CAD', consent_version: '' }, ['consent_version is required', 'expected_currency is CAD']],
    ['start_purchase', { ...start, ...shipTo('CA'), payment_preference: { rail: 'a2a' } }, ['payment_preference omit it']],
  ];
  for (const [tool, args, parts] of cases) {
    const e = await error(tool, args);
    assert.equal(e.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
    assert.equal(e.detail, undefined);
    for (const part of parts) assert.ok(e.message.includes(part), `${e.message} lacks ${part}`);
  }
  assert.equal(state.calls.length, 0);
});

// ---- 3. one constant: the checks and the data read the same list -------------------------------------------------

test('LINK_MARKETS is the one list: every member passes the checks and is exactly what the refusal names', async t => {
  const { purchaseLink, error } = await fixture(t);
  const { LINK_MARKETS, linkProblems, marketProblemsDetail } = purchaseLink;
  assert.ok(Object.isFrozen(LINK_MARKETS) && Object.isFrozen(LINK_MARKETS.markets) && Object.isFrozen(LINK_MARKETS.currencies));
  const fields = (problems) => problems.map((p) => p.field);
  for (const market of LINK_MARKETS.markets) {
    assert.deepEqual(fields(linkProblems({ ...prepare, market_country: market }, true)), [], market);
    for (const currency of LINK_MARKETS.currencies) {
      assert.deepEqual(fields(linkProblems({ ...start, ...shipTo(market), expected_currency: currency })), [], market + currency);
    }
  }
  const outside = 'ZZ';
  assert.ok(!LINK_MARKETS.markets.includes(outside));
  const detail = marketProblemsDetail(linkProblems({ ...start, ...shipTo(outside), expected_currency: 'ZZZ' }));
  assert.deepEqual(detail.supported_markets, [...LINK_MARKETS.markets]);
  assert.deepEqual(detail.supported_currencies, [...LINK_MARKETS.currencies]);
  const e = await error('start_purchase', { ...start, ...shipTo(outside), expected_currency: 'ZZZ' });
  assert.deepEqual(e.detail.supported_markets, [...LINK_MARKETS.markets]);
  assert.deepEqual(e.detail.supported_currencies, [...LINK_MARKETS.currencies]);
});

test('the hosted ChatGPT flat schemas keep their literal US / USD consts', async t => {
  const { purchaseLink } = await fixture(t);
  assert.deepEqual(purchaseLink.PREPARE_TOOL.inputSchema.properties.market_country, { type: 'string', const: 'US' });
  const linked = purchaseLink.withProductLinks({ inputSchema: { type: 'object', properties: {}, required: [] }, description: '' });
  assert.deepEqual(linked.inputSchema.oneOf[1].properties.expected_currency, { const: 'USD' });
  assert.deepEqual(linked.inputSchema.oneOf[1].properties.shipping_address, { properties: { country: { const: 'US' } } });
});

// ---- 4. the doors: MCP JSON-RPC, and the same over HTTP; the REST invoke door does not carry these tools ----------

test('MCP JSON-RPC door: an isError tool result whose JSON carries the code and its data', async t => {
  const { m, surface, state } = await fixture(t);
  const { adapter } = await adapterFor(m, surface);
  const reply = await adapter.handleJsonRpc({
    authInfo: { invoke_authenticated: true, sessionContext: session },
    body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'start_purchase', arguments: { ...start, ...shipTo('CA') } } },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.id, 7);
  assert.equal(reply.body.result.isError, true);
  const { error } = JSON.parse(reply.body.result.content[0].text);
  assert.deepEqual(Object.keys(error), ['code', 'message', 'retriable', 'detail', 'recovery']);
  assert.equal(error.code, 'MARKET_NOT_SUPPORTED');
  assert.deepEqual(error.detail.supported_markets, ['US']);
  assert.equal(error.detail.field, 'shipping_address.country');
  // The completion line reads the code back from the wire: a client refusal, not a server fault.
  const { toolErrorFieldsOf } = await import('../mcp-server/src/toolCallOutcome.js');
  assert.deepEqual(toolErrorFieldsOf(reply.body.result), { error_code: 'MARKET_NOT_SUPPORTED', error_retriable: false });
  assert.equal(state.calls.length, 0);
});

test('HTTP door (/mcp over express): the same body for prepare_purchase, and mixed problems stay INVALID_ARGUMENTS', async t => {
  const { m, surface, state } = await fixture(t);
  const { adapter, mountRemoteMcp } = await adapterFor(m, surface);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authInfo = { invoke_authenticated: true, sessionContext: session }; next(); });
  mountRemoteMcp(app, adapter);
  const call = async (name, args) => {
    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, true);
    return JSON.parse(res.body.result.content[0].text).error;
  };
  const market = await call('prepare_purchase', { ...prepare, market_country: 'GB' });
  assert.equal(market.code, 'MARKET_NOT_SUPPORTED');
  assert.deepEqual(market.detail, {
    code: 'MARKET_NOT_SUPPORTED', field: 'market_country', value: 'GB', supported_markets: ['US'],
    problems: [{ field: 'market_country', value: 'GB' }],
  });
  const mixed = await call('prepare_purchase', { ...prepare, market_country: 'GB', quantity: 11 });
  assert.equal(mixed.code, 'INVALID_ARGUMENTS');
  assert.equal(mixed.detail, undefined);
  assert.equal(state.calls.length, 0);
});

test('the REST invoke door (/agent/shop/v1/invoke) carries neither purchase tool: nothing there to map', () => {
  const { OperationEnum } = require('../src/schema');
  for (const op of ['start_purchase', 'prepare_purchase']) assert.equal(OperationEnum.options.includes(op), false, op);
});

// ---- 5. the backend's own refusal, as the backend recorded it, through the real client and tool -------------------

test('contract: the backend\'s recorded prepare refusal reaches the agent as MARKET_NOT_SUPPORTED with the same shape', async t => {
  const { state, error } = await fixture(t);
  const recorded = wire('prepare_400_market_not_supported');
  assert.equal(recorded.body.detail.error, 'market_not_supported');
  state.prepare = [recorded.status, recorded.body];
  const e = await error('prepare_purchase', prepare);
  assert.equal(e.code, 'MARKET_NOT_SUPPORTED');
  assert.deepEqual(e.detail, {
    code: 'MARKET_NOT_SUPPORTED', field: recorded.body.detail.field, value: recorded.body.detail.value,
    supported_markets: recorded.body.detail.supported_markets,
    problems: [{ field: recorded.body.detail.field, value: recorded.body.detail.value }],
  });
  assert.deepEqual(state.calls.map((c) => c.route), ['prepare']);
});

test('contract: the backend\'s recorded URL-create refusal reaches the agent as MARKET_NOT_SUPPORTED, its field in the tool\'s name', async t => {
  const { state, error } = await fixture(t);
  const recorded = wire('create_400_market_not_supported');
  assert.equal(recorded.body.detail.field, 'buyer.shipping_address.country');
  state.create = [recorded.status, recorded.body];
  const e = await error('start_purchase', start);
  assert.equal(e.code, 'MARKET_NOT_SUPPORTED');
  assert.equal(e.retriable, false);
  assert.deepEqual(e.detail, {
    code: 'MARKET_NOT_SUPPORTED', field: 'shipping_address.country', value: recorded.body.detail.value,
    supported_markets: recorded.body.detail.supported_markets,
    problems: [{ field: 'shipping_address.country', value: recorded.body.detail.value }],
  });
  assert.match(e.recovery, /check it with get_order/);
  assert.deepEqual(state.calls.map((c) => c.route), ['create']);
});


test('a backend market refusal whose data does not read stays a definite refusal by its code, never with that data', async t => {
  const { state, error } = await fixture(t);
  const recorded = wire('create_400_market_not_supported');
  for (const change of [{ value: 'gb' }, { field: 'buyer.email' }, { supported_markets: ['U S'] }, { supported_markets: undefined },
    { value: 'G'.repeat(64) },
    // exactly the builder's keys: one more (even one this reader knows elsewhere) or a currency list off the currency
    { problems: [{ field: 'buyer.shipping_address.country', value: 'GB' }] }, { markets: ['US'] }, { note: 'x' },
    { supported_currencies: ['USD'] }]) {
    const body = JSON.parse(JSON.stringify(recorded.body));
    Object.assign(body.detail, change);
    Object.assign(body.error.details, change);
    state.create = [recorded.status, body];
    const e = await error('start_purchase', start);
    assert.equal(e.code, 'OPERATION_NOT_ALLOWED', JSON.stringify(change));
    assert.deepEqual(e.detail, { reason: 'purchase_refused', refusal_code: 'market_not_supported' });
  }
});

test('the backend currency refusal reads only with exactly its keys: supported_currencies required, nothing more', async t => {
  const { state, error } = await fixture(t);
  const recorded = wire('create_400_market_not_supported_currency');
  assert.deepEqual(Object.keys(recorded.body.detail).sort(),
    ['error', 'field', 'supported_currencies', 'supported_markets', 'value']);
  for (const [label, edit] of [
    ['supported_currencies missing', (d) => { delete d.supported_currencies; }],
    ['one key more', (d) => { d.problems = [{ field: 'expected_currency', value: d.value }]; }],
    ['value missing', (d) => { delete d.value; }],
  ]) {
    const body = JSON.parse(JSON.stringify(recorded.body));
    edit(body.detail);
    state.create = [recorded.status, body];
    const e = await error('start_purchase', hostedStart);
    assert.equal(e.code, 'OPERATION_NOT_ALLOWED', label);
    assert.deepEqual(e.detail, { reason: 'purchase_refused', refusal_code: 'market_not_supported' }, label);
  }
});

// ---- 6. the product picker (create_product_selection): the same code, data, constant and reader -------------------

test('create_product_selection: an unserved market_country is MARKET_NOT_SUPPORTED; anything else not US stays invalid_request', async t => {
  const { purchaseLink, state, error } = await fixture(t);
  for (const [sent, value] of [['GB', 'GB'], ['gb', 'GB'], ['CA', 'CA']]) {
    const e = await error('create_product_selection', { ...selection, market_country: sent }, selSession);
    assert.equal(e.code, 'MARKET_NOT_SUPPORTED', sent);
    assert.equal(e.retriable, false);
    assert.deepEqual(e.detail, {
      code: 'MARKET_NOT_SUPPORTED', field: 'market_country', value, supported_markets: [...purchaseLink.LINK_MARKETS.markets],
      problems: [{ field: 'market_country', value }],
    }, sent);
  }
  for (const args of [
    { ...selection, market_country: ' gb ' }, { ...selection, market_country: 'us' }, { ...selection, market_country: 'USA' },
    { ...selection, market_country: 'G1' }, { ...selection, market_country: undefined },
    // mixed: a malformed field beside an unserved market keeps the plain refusal
    { ...selection, market_country: 'GB', client_reference: 'bad reference' },
    { ...selection, market_country: 'GB', variant_id: 'x' },
  ]) {
    const e = await error('create_product_selection', args, selSession);
    assert.equal(e.code, 'OPERATION_NOT_ALLOWED', JSON.stringify(args));
    assert.deepEqual(e.detail, { reason: 'invalid_request' }, JSON.stringify(args));
  }
  // The published schema keeps its literal const.
  const { PRODUCT_SELECTION_TOOL } = await import('../mcp-server/src/productSelectionTool.js');
  assert.deepEqual(PRODUCT_SELECTION_TOOL.inputSchema.properties.market_country, { type: 'string', const: 'US' });
  assert.equal(state.calls.length, 0);
});

test('contract: the backend\'s recorded selection refusal reaches the agent as MARKET_NOT_SUPPORTED with the same shape', async t => {
  const { state, error, surface } = await fixture(t);
  const recorded = wire('selection_400_market_not_supported');
  assert.equal(recorded.status, 400);
  assert.equal(recorded.body.detail.error, 'market_not_supported');
  state.selection = [recorded.status, recorded.body];
  const e = await error('create_product_selection', selection, selSession);
  assert.equal(e.code, 'MARKET_NOT_SUPPORTED');
  assert.deepEqual(e.detail, {
    code: 'MARKET_NOT_SUPPORTED', field: 'market_country', value: recorded.body.detail.value,
    supported_markets: recorded.body.detail.supported_markets,
    problems: [{ field: 'market_country', value: recorded.body.detail.value }],
  });
  assert.deepEqual(state.calls.map((c) => c.route), ['selection']);
  assert.equal(state.calls[0].body.market_country, 'US');
  // Data that does not read: a definite not_eligible by its code, never that data.
  const body = JSON.parse(JSON.stringify(recorded.body));
  body.detail.value = 'gb';
  body.error.details.value = 'gb';
  state.selection = [recorded.status, body];
  const out = await surface.callTool('create_product_selection', selection, selSession);
  assert.deepEqual(out, { status: 'not_eligible', reason: 'market_not_supported', retryable: false });
});

test('contract: the backend\'s recorded currency refusal names supported_currencies, through the real client and tool', async t => {
  const { state, error } = await fixture(t);
  const recorded = wire('create_400_market_not_supported_currency');
  assert.equal(recorded.body.detail.field, 'expected_currency');
  state.create = [recorded.status, recorded.body];
  const e = await error('start_purchase', hostedStart);
  assert.equal(e.code, 'MARKET_NOT_SUPPORTED');
  assert.deepEqual(e.detail, {
    code: 'MARKET_NOT_SUPPORTED', field: 'expected_currency', value: recorded.body.detail.value,
    supported_markets: recorded.body.detail.supported_markets,
    supported_currencies: recorded.body.detail.supported_currencies,
    problems: [{ field: 'expected_currency', value: recorded.body.detail.value }],
  });
  assert.deepEqual(state.calls.map((c) => c.route), ['create']);
});

// ---- 7. every recorded file is read: this file's tests above, or the one named here --------------------------------

// The A2A door's country refusal answers a catalog-ID start, whose catalog harness lives in that test file.
const READ_ELSEWHERE = Object.freeze({ 'create_400_shipping_country_unsupported.json': 'orchestrated_purchase_tool.node.test.cjs' });

test('contract: every recorded file is read by a test (fails on any file none reads)', () => {
  for (const [file, where] of Object.entries(READ_ELSEWHERE)) {
    assert.ok(fs.readFileSync(path.join(__dirname, where), 'utf8').includes(`'${file.replace(/\.json$/, '')}'`), `${where} reads ${file}`);
  }
  const listed = fs.readdirSync(WIRE).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(listed, [...new Set([...READ, ...Object.keys(READ_ELSEWHERE)])].sort());
});
