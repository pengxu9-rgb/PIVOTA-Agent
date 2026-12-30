'use strict';
// create_product_selection (Chance fix plan step 5a) through the full native surface and the REAL create client: only
// the backend's HTTP answer is a stub. No network.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');
const { KIND, verifySelectionToken } = require('../src/selection/token');

const ORIGIN = 'https://buyer.example';
const SECRET = 'selection-link-secret-for-tests-0123456789';
const flags = {
  ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1',
  AGENT_PURCHASE_LINK_ENABLED: '1', AGENPAS_ENABLED: '1', AGENPAS_CONSENT_ENABLED: '1',
  AGENPAS_RAILS: 'a2a', AGENPAS_PUBLIC_BASE_URL: ORIGIN,
  AGENPAS_LINK_SECRET: 'local-purchase-link-test-secret-123456789',
  AGENPAS_INTERNAL_READ_KEY: 'r'.repeat(32), AGENPAS_INTERNAL_CONSENT_KEY: 'w'.repeat(32),
  AGENPAS_HOSTED_HOSTS: 'pay.example', AGENPAS_LEGAL_HOSTS: 'legal.example',
  AGENT_PRODUCT_SELECTION_ENABLED: '1', AGENT_SELECTION_LINK_SECRET: SECRET, AGENPAS_INTERNAL_SELECTION_KEY: 'k'.repeat(40),
};
const USER = 'usr_fixtureBuyerRef01';
const session = { user_ref: USER, acp_session_id: 'session_a', agent_id: 'partner_a' };
const auth = { 'X-API-Key': 'fixture', 'X-Agent-User-JWT': 'test-buyer' };
const baseUrl = 'https://backend.example';
const SEL = 'sel_' + 'e'.repeat(24);
const PDP = 'https://shop.example/products/glow-serum';
const args = { product_url: PDP + '?utm_source=chat&variant=101', client_reference: 'msg-0001', market_country: 'US' };
const NOW_S = Math.floor(Date.now() / 1000);
const row = (over = {}) => ({
  selection_id: SEL, status: 'awaiting_buyer', phase: 'choosing', version: 1, expires_at: NOW_S + 86400,
  merchant_domain: 'shop.example', product_url: PDP, suggested_variant_id: '101', purchase_id: null, ...over,
});

async function fixture(t, { answer = [201, row()], check = async () => 'ok' } = {}) {
  const old = { ...process.env };
  Object.assign(process.env, flags);
  t.after(() => {
    for (const k of Object.keys(flags)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  });
  const m = await import('../mcp-server/src/commerceToolSurface.js');
  const state = { calls: [], checks: [], answer };
  const deps = {
    authHeaders: () => auth, baseUrl, logger: { warn() {}, info() {} },
    fetchImpl: async (url, request) => {
      state.calls.push({ url, ...request, body: request.body && JSON.parse(request.body) });
      const [status, body] = state.answer;
      return { status, text: async () => JSON.stringify(body) };
    },
  };
  const surface = m.createCommerceToolSurface({ async execute() { throw new Error('unexpected operation'); } }, {
    cache: false, orchestratedPurchase: {
      createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps),
      agenpasLink: createAgenpasLinkMinter(), doorReader: { async readVariant() {} },
      selectionStoreCheck: async (r, agentId) => { state.checks.push([r.selection_id, agentId]); return check(r, agentId); },
    },
  });
  async function error(name, a, ctx = session) {
    try { await surface.callTool(name, a, ctx); } catch (e) { return JSON.parse(m.toToolError(e).content[0].text).error; }
    assert.fail('expected refusal');
  }
  return { m, state, surface, error, call: (a, ctx = session) => surface.callTool('create_product_selection', a, ctx) };
}

test('listed on the native door only while the picker and the product-link lane are both configured', async t => {
  const { surface, m } = await fixture(t);
  const listed = () => surface.tools.some(tool => tool.name === 'create_product_selection');
  assert.equal(listed(), true);
  assert.equal(m.ucpDialectSurface(surface).tools.some(o => o.name === 'create_product_selection'), false);
  for (const [k, v] of [['AGENT_PRODUCT_SELECTION_ENABLED', '0'], ['AGENT_SELECTION_LINK_SECRET', flags.AGENPAS_LINK_SECRET],
    ['AGENPAS_INTERNAL_SELECTION_KEY', flags.AGENPAS_INTERNAL_READ_KEY], ['AGENT_PURCHASE_LINK_ENABLED', '0']]) {
    process.env[k] = v;
    assert.equal(listed(), false, k);
    await assert.rejects(surface.callTool('create_product_selection', args, session), { name: 'UnknownToolError' }, k);
    process.env[k] = flags[k];
  }
});

test('a new selection: canonical URL and the verified buyer ref go to the backend; the buyer_url is a signed launch link', async t => {
  const { call, state } = await fixture(t);
  const out = await call(args);
  const [sent] = state.calls;
  assert.equal(sent.url, baseUrl + '/agent/v2/commerce/product-selections');
  assert.equal(sent.headers['X-API-Key'], 'fixture');
  assert.deepEqual(sent.body, {
    product_url: PDP, merchant_domain: 'shop.example', market_country: 'US', client_reference: 'msg-0001',
    gateway_user_ref: USER, suggested_variant_id: '101',
  });
  assert.deepEqual(state.checks, [[SEL, 'partner_a']]);
  assert.equal(out.status, 'awaiting_buyer');
  assert.equal(out.selection_id, SEL);
  const [path, token] = out.buyer_url.split('#s=');
  assert.equal(path, `${ORIGIN}/agenpaz/s/${SEL}`);
  const v = verifySelectionToken(token, { kind: KIND.launch, selectionId: SEL, aud: ORIGIN, secret: SECRET });
  assert.equal(v.ok, true);
  assert.deepEqual([v.claims.agentId, v.claims.userRef], ['partner_a', USER]);
  assert.equal(out.link_expires_at, v.claims.exp);
});

test('both buyer_url tools say to open the link in a real browser, never an embedded WebView', async () => {
  const picker = await import('../mcp-server/src/productSelectionTool.js');
  const basket = await import('../mcp-server/src/basketTool.js');
  for (const tool of [picker.PRODUCT_SELECTION_TOOL, basket.BASKET_TOOL]) assert.ok(tool.description.endsWith(picker.OPEN_IN_BROWSER_SENTENCE), tool.name);
  assert.match(picker.OPEN_IN_BROWSER_SENTENCE, /in an in-app browser tab .*, or in the phone's default browser; never in an iframe or an embedded WebView/);
});

test('opens_in_app: true adds ?in_app=1 to the link only; it is not sent to the backend; a non-boolean is refused', async t => {
  const f = await fixture(t);
  const inApp = await f.call({ ...args, opens_in_app: true });
  const [path, token] = inApp.buyer_url.split('#s=');
  assert.equal(path, `${ORIGIN}/agenpaz/s/${SEL}?in_app=1`);
  assert.equal(verifySelectionToken(token, { kind: KIND.launch, selectionId: SEL, aud: ORIGIN, secret: SECRET }).ok, true);
  assert.equal('opens_in_app' in f.state.calls[0].body, false);
  for (const value of [false, undefined]) {
    const out = await f.call(value === undefined ? args : { ...args, opens_in_app: value });
    assert.equal(out.buyer_url.split('#s=')[0], `${ORIGIN}/agenpaz/s/${SEL}`, String(value));
  }
  assert.equal(f.state.calls.length, 3);
  for (const value of ['true', 1, null]) {
    assert.equal((await f.error('create_product_selection', { ...args, opens_in_app: value })).code, 'OPERATION_NOT_ALLOWED', String(value));
  }
  assert.equal(f.state.calls.length, 3);
});

test('a replay is not re-checked; started answers its purchase_id; closed has no link', async t => {
  const f = await fixture(t, { answer: [200, row({ status: 'started', phase: 'started', purchase_id: 'ap_' + '1'.repeat(24) })] });
  const started = await f.call(args);
  assert.deepEqual([started.status, started.purchase_id], ['started', 'ap_' + '1'.repeat(24)]);
  assert.ok(started.buyer_url);
  assert.equal(f.state.checks.length, 0);
  f.state.answer = [200, row({ status: 'closed', phase: 'closed' })];
  const closed = await f.call(args);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.buyer_url, undefined);
});

test('a store page that cannot be read answers store_read_failed, with no link', async t => {
  const f = await fixture(t, { check: async () => 'store_read_failed' });
  const out = await f.call(args);
  assert.deepEqual(out, { status: 'not_eligible', reason: 'store_read_failed', selection_id: SEL, retryable: false });
  const unknown = await fixture(t, { check: async () => 'unknown' });
  assert.ok((await unknown.call(args)).buyer_url);
});

test('refusals: a URL we do not support is named before the backend; the backend\'s own answers keep their reason', async t => {
  const f = await fixture(t);
  const bad = await f.call({ ...args, product_url: 'https://shop.example/collections/all' });
  assert.deepEqual([bad.status, bad.reason], ['not_eligible', 'unsupported_url']);
  assert.equal(f.state.calls.length, 0);
  f.state.answer = [409, { error: 'idempotency_conflict' }];
  const conflict = await f.error('create_product_selection', args);
  assert.deepEqual([conflict.code, conflict.detail.reason], ['OPERATION_NOT_ALLOWED', 'client_reference_used_for_another_product']);
  assert.match(conflict.recovery, /new client_reference/);
  f.state.answer = [409, { error: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' }];
  const goLive = await f.error('create_product_selection', args);
  assert.equal(goLive.code, 'OPERATION_NOT_ALLOWED');
  assert.deepEqual(goLive.detail, { reason: 'agent_go_live_required', go_live_url: 'https://developer.pivota.cc/go-live' });
  assert.match(goLive.message, /developer\.pivota\.cc\/go-live/);
  assert.match(goLive.recovery, /developer\.pivota\.cc\/go-live/);
  f.state.answer = [404, { error: 'not_available' }];
  assert.deepEqual((await f.call(args)).reason, 'not_available');
  f.state.answer = [422, { error: 'seller_excluded' }];
  assert.deepEqual((await f.call(args)).reason, 'seller_excluded');
  f.state.answer = [500, { error: 'boom' }];
  await assert.rejects(f.call(args));
});

test('identity: no agent, session or gateway-form buyer ref, no call', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call(args, { ...session, agent_id: undefined }), { name: 'IdentityRequiredError' });
  await assert.rejects(f.call(args, { ...session, acp_session_id: undefined }), { name: 'IdentityRequiredError' });
  await assert.rejects(f.call({ ...args, client_reference: 'has space' }));
  await assert.rejects(f.call({ ...args, extra: 1 }));
  assert.equal(f.state.calls.length, 0);
});

test('an agent id the buyer link cannot carry is refused before any row is created (no row without a buyer_url)', async t => {
  const f = await fixture(t);
  for (const agent of ['partner|a', 'partner@a', 'p'.repeat(129), 'has space', '_partner', '-partner', '.partner', ':partner']) {
    const e = await f.error('create_product_selection', args, { ...session, agent_id: agent });
    assert.deepEqual([e.code, e.detail.reason], ['OPERATION_NOT_ALLOWED', 'agent_identity_unsupported'], agent);
  }
  assert.equal(f.state.calls.length, 0);
  // the longest id the backend route accepts still gets its link
  const ok = await f.call(args, { ...session, agent_id: 'p'.repeat(128) });
  assert.match(ok.buyer_url, /#s=v1\./);
});

const CHAT = 'AGENT_SELECTION_CHAT_CHOICE_ENABLED';
const chatOn = (t) => {
  process.env[CHAT] = '1';
  t.after(() => { delete process.env[CHAT]; });
};

test('the option from the chat: with the switch off nothing is sent, answered or listed differently', async t => {
  const { call, state, surface } = await fixture(t, { answer: [200, row()] });
  const picker = await import('../mcp-server/src/productSelectionTool.js');
  const out = await call({ ...args, variant_id: '101' });
  assert.equal('chosen_in_chat' in state.calls[0].body, false);
  assert.equal('option_from_chat' in out, false);
  const listed = surface.tools.find((tool) => tool.name === 'create_product_selection');
  assert.deepEqual(listed, picker.PRODUCT_SELECTION_TOOL);
});

test('the option from the chat: only a variant_id the agent names is the buyer\'s word, never the shared link\'s own', async t => {
  const { call, state } = await fixture(t, { answer: [200, row({ suggested_variant_id: '101' })] });
  chatOn(t);
  const told = await call({ ...args, variant_id: '101' });
  assert.deepEqual([state.calls[0].body.suggested_variant_id, state.calls[0].body.chosen_in_chat], ['101', true]);
  assert.equal(told.option_from_chat, 'set');
  assert.ok(told.buyer_url);
  const linked = await call(args);
  assert.equal(state.calls[1].body.suggested_variant_id, '101');
  assert.equal('chosen_in_chat' in state.calls[1].body, false);
  assert.equal('option_from_chat' in linked, false);
});

test('the option from the chat: an approved, closed or unmoved page is never called changed', async t => {
  const { call, state } = await fixture(t);
  chatOn(t);
  for (const over of [{ suggested_variant_id: '102' }, { suggested_variant_id: null }, { status: 'starting', phase: 'starting' },
    { status: 'started', phase: 'started', purchase_id: 'ap_' + '1'.repeat(24) }, { status: 'closed', phase: 'closed' }]) {
    state.answer = [200, row(over)];
    assert.equal((await call({ ...args, variant_id: '101' })).option_from_chat, 'not_changed', JSON.stringify(over));
  }
});

test('the option from the chat: the tool says how, in the listing only while the switch is on, within what hosts read', async t => {
  const { surface } = await fixture(t);
  const picker = await import('../mcp-server/src/productSelectionTool.js');
  chatOn(t);
  const listed = surface.tools.find((tool) => tool.name === 'create_product_selection');
  assert.equal(listed.description, picker.PRODUCT_SELECTION_TOOL.description + picker.CHAT_CHOICE_SENTENCE);
  assert.match(listed.description, /even after they have the link, call again with the same client_reference/);
  assert.ok(listed.description.length <= 1024, String(listed.description.length));
  assert.match(listed.inputSchema.properties.variant_id.description, /named in the chat/);
  assert.equal(listed.inputSchema.properties.variant_id.pattern, picker.PRODUCT_SELECTION_TOOL.inputSchema.properties.variant_id.pattern);
});

test('do not direct a selection to onboarding on HTTP 429', async t => {
  const f = await fixture(t);
  f.state.answer = [429, { error: 'agent_go_live_required' }];
  const out = await f.error('create_product_selection', args);
  assert.ok(!out?.detail?.go_live_url);
});
