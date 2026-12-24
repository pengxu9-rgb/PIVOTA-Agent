'use strict';

// `add_delivery_details` (AGENPAS_CHAT_DELIVERY_ENABLED; docs/orchestrated-purchase-tool.md): when it is there, what it sends, and
// what it answers. Through the REAL surface, client, money filter and error mapping, with a scripted backend fetch. The signed-in
// hosts' door is tests/integration/mcp_purchase_oauth_clients.node.test.cjs. Placeholder data only. No network.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');
const { verifyLinkToken } = require('../src/agenpas/linkToken');
const config = require('../src/agenpas/config');

const TOOL = 'add_delivery_details';
const SECRET = 'chat-delivery-test-secret-0123456789abcdef';
const AP = 'ap_283fba3ce85c4e59bb331e54';
const PP = 'pp_aaaaaaaaaaaaaaaaaaaaaaaa';
const SESSION = Object.freeze({ user_ref: 'usr_buyerFixture0001', acp_session_id: 'sess_1', agent_id: 'agent_fixture_1' });
const EMAIL = 'zqbuyer@example.test';
const ADDRESS = Object.freeze({ name: 'Zqfirst Zqmiddle Zqlast', phone: '+14155550100', address_line1: '7731 Zqline', address_line2: 'Zqunit', city: 'Zqcity', state: 'ZQ', postal_code: '77319', country: 'us' });
const SENT = Object.freeze({ firstName: 'Zqfirst Zqmiddle', lastName: 'Zqlast', phone: '+14155550100', addressLine1: '7731 Zqline', addressLine2: 'Zqunit', city: 'Zqcity', region: 'ZQ', postalCode: '77319', country: 'US' });
const ARGS = Object.freeze({ order_id: PP, customer_email: ` ${EMAIL} `, shipping_address: ADDRESS });
const VIEW = Object.freeze({
  purchase_id: PP, rail: 'a2a', executor: 'rail_managed', rail_purchase_id: AP, state: 'routing', rail_state: 'opened', poll_after_seconds: 5,
  totals: { currency: 'USD', our_price_minor: 1800 }, detail: { id: AP, state: 'opened' },
});
const ON = Object.freeze({
  ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1', AGENPAS_ENABLED: '1', AGENPAS_LINK_SECRET: SECRET,
  AGENPAS_PUBLIC_BASE_URL: 'https://agenpas.example', AGENPAS_CONSENT_ENABLED: '1', AGENPAS_CARD_PICKER_ENABLED: '1',
  AGENPAS_SHIP_TO_ENABLED: '1', AGENPAS_DELIVERY_CHANGE_ENABLED: '1', AGENPAS_CHAT_DELIVERY_ENABLED: '1', AGENPAS_RAILS: undefined,
});

// Never "let me get a new price": that is how a second purchase starts.
const NOT_THEIRS = Object.freeze({
  code: 'QUOTE_NOT_FOUND', retriable: false, detail: { reason: 'order_not_found' }, message: 'This buyer has no purchase with this order_id, so nothing was changed.',
  recovery: 'use the order_id start_purchase returned for this buyer; do not start another purchase for this',
});

const surfaceModule = () => import('../mcp-server/src/commerceToolSurface.js');

/** The surface over a backend that answers `answer` (or throws it), and what it was asked and what was logged. */
async function world(answer = { status: 200, body: { ...VIEW, delivery_details: 'added' } }, { auth, identity } = {}) {
  const { createCommerceToolSurface } = await surfaceModule();
  const calls = [];
  const logged = [];
  const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((k) => [k, (...a) => logged.push(JSON.stringify(a))]));
  const deps = {
    baseUrl: 'https://backend.example', logger,
    authHeaders: auth || (() => ({ 'X-API-Key': 'ak_fixture', 'X-Agent-User-JWT': 'jwt-fixture' })),
    ...(identity ? { gatewayIdentity: { getToken: async () => identity } } : {}),
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, body: init.body && JSON.parse(init.body) });
      if (answer instanceof Error) throw answer;
      return { status: answer.status, text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)) };
    },
  };
  const surface = createCommerceToolSurface({ async execute(op) { throw new Error(`unexpected op ${op}`); } }, {
    cache: false, logger,
    orchestratedPurchase: { createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps), agenpasLink: createAgenpasLinkMinter() },
  });
  return { surface, calls, logged };
}

async function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const put = (o) => { for (const [k, v] of Object.entries(o)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  put(vars);
  try { return await fn(); } finally { put(saved); }
}

/** The tool error as the door puts it on the wire. */
async function refused(w, args, session = SESSION) {
  const { toToolError } = await surfaceModule();
  const error = await w.surface.callTool(TOOL, args, session).then(() => assert.fail('answered'), (e) => e);
  return JSON.parse(toToolError(error).content[0].text).error;
}

// ---- when it is there ------------------------------------------------------------------------------------------------

test('there only with its switch AND everything that lets the buyer see and change what the chat gave; else as before it existed', async () => {
  const w = await world();
  const bare = await withEnv({ ...ON, AGENPAS_CHAT_DELIVERY_ENABLED: undefined }, async () => JSON.stringify(w.surface.tools));
  assert.equal(bare.includes(TOOL), false);
  await withEnv(ON, async () => {
    assert.equal(config.chatDelivery(), true);
    assert.equal(w.surface.tools.filter((t) => t.name === TOOL).length, 1);
    assert.deepEqual([w.surface.isCommerceTool(TOOL, 'mcp'), w.surface.isCommerceTool(TOOL, 'ucp')], [true, false]);
    await assert.rejects(w.surface.callTool(TOOL, ARGS, SESSION, { dialect: 'ucp' }), /Unknown Pivota commerce tool "add_delivery_details"/);
  });
  for (const off of [{ AGENPAS_CHAT_DELIVERY_ENABLED: '0' }, { AGENPAS_DELIVERY_CHANGE_ENABLED: undefined }, { AGENPAS_SHIP_TO_ENABLED: undefined },
    { AGENPAS_CARD_PICKER_ENABLED: undefined }, { AGENPAS_CONSENT_ENABLED: undefined }, { AGENPAS_ENABLED: undefined }, { AGENPAS_LINK_SECRET: undefined },
    { ORCHESTRATED_PURCHASE_TOOL_ENABLED: undefined }, { AGENT_PURCHASE_ORDER_READ_ENABLED: undefined }]) {
    const name = JSON.stringify(off);
    await withEnv({ ...ON, ...off }, async () => {
      assert.equal(JSON.stringify(w.surface.tools).includes(TOOL), false, name);
      assert.equal(w.surface.isCommerceTool(TOOL, 'mcp'), false, name);
      await assert.rejects(w.surface.callTool(TOOL, ARGS, SESSION), /Unknown Pivota commerce tool "add_delivery_details"/, name);
    });
  }
  assert.deepEqual(w.calls, []);
});

test('the texts: start_purchase and get_order gain one sentence, only while the tool is listed', async () => {
  const { AGENPAS_CHAT_DELIVERY_SENTENCE } = await surfaceModule();
  const w = await world();
  const of = (env) => withEnv(env, async () => Object.fromEntries(w.surface.tools.map((t) => [t.name, t.description])));
  const off = await of({ ...ON, AGENPAS_CHAT_DELIVERY_ENABLED: undefined });
  const on = await of(ON);
  for (const [name, text] of Object.entries(off)) {
    assert.equal(on[name], ['start_purchase', 'get_order'].includes(name) ? `${text} ${AGENPAS_CHAT_DELIVERY_SENTENCE}` : text, name);
  }
  assert.deepEqual(Object.keys(on).filter((n) => !(n in off)), [TOOL]);
  assert.ok(on[TOOL].length <= 1024);
  assert.match(on[TOOL], /never guess/);
  assert.match(on[TOOL], /never changes what is there/);
});

test('a caller who may not buy is not told of the tool either, on the API-key door too', async () => {
  const policy = require('../src/services/mcpPlatformPolicy');
  const w = await world();
  await withEnv(ON, async () => {
    const out = { status: 200, body: { result: { tools: w.surface.tools } } };
    assert.equal(policy.filter(out, null), out, 'nothing removed: the very same answer');
    const { tools } = policy.filter(out, { denyPurchasesOnly: true }).body.result;
    assert.ok(tools.some((t) => t.name === 'get_order'));
    assert.equal(JSON.stringify(tools).includes(TOOL), false);
    assert.ok(tools.find((t) => t.name === 'get_order').description.length > 100);
  });
});

// ---- what it sends and answers ---------------------------------------------------------------------------------------

test('what the buyer said goes to the backend once, in its names; the answer is the purchase, with their page', async () => {
  const w = await world(undefined, { identity: 'eyJhbGciOiJub25lIn0.eyJhIjoxfQ.c2ln' });
  await withEnv(ON, async () => {
    const out = await w.surface.callTool(TOOL, ARGS, SESSION);
    assert.equal(w.calls.length, 1);
    const [{ url, method, headers, redirect, body }] = w.calls;
    assert.deepEqual([method, url, redirect], ['POST', `https://backend.example/agent/v2/commerce/purchases/${PP}/delivery-details`, 'error']);
    assert.deepEqual(body, { buyer: { email: EMAIL, shipping_address: SENT } });
    assert.deepEqual([headers['X-API-Key'], headers['X-Agent-User-JWT']], ['ak_fixture', 'jwt-fixture']);
    assert.ok(Object.values(headers).includes('eyJhbGciOiJub25lIn0.eyJhIjoxfQ.c2ln'), 'the gateway says it is the gateway');
    assert.deepEqual([out.order_id, out.status, out.delivery_details], [PP, 'routing', 'added']);
    const { claims } = verifyLinkToken(out.agenpas_url.split('#t=')[1], { purchaseId: PP, aud: 'https://agenpas.example', secret: SECRET });
    assert.equal(claims.purchaseId, PP);
    for (const hidden of ['rail', 'executor', 'rail_purchase_id', 'rail_state']) assert.equal(hidden in out, false, hidden);
    // Nothing the buyer said comes back or is logged. The link's token is read as what it says: its encoded text holds a
    // time and random letters, which spell "zq" now and then. Its random part (n) is left out for the same reason.
    const token = out.agenpas_url.split('#t=')[1];
    const said = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(typeof said.n, 'string');
    const told = JSON.stringify(out).split(token).join('') + JSON.stringify({ ...said, n: undefined }) + w.logged.join('');
    assert.equal(/zq|77319|4155550100/i.test(told), false);
  });
});

test('only what is given is sent, an unused field sent as null counts as not given, and the same call again is the same request', async () => {
  const w = await world({ status: 200, body: { ...VIEW, delivery_details: 'already_saved' } });
  await withEnv(ON, async () => {
    for (const [args, buyer] of [[{ order_id: AP, customer_email: EMAIL }, { email: EMAIL }], [{ order_id: AP, customer_email: EMAIL, shipping_address: null }, { email: EMAIL }],
      [{ order_id: AP, customer_email: null, shipping_address: ADDRESS }, { shipping_address: SENT }]]) {
      assert.equal((await w.surface.callTool(TOOL, args, SESSION)).delivery_details, 'already_saved');
      assert.deepEqual(w.calls.at(-1).body, { buyer });
    }
  });
});

test('a held purchase: no page and no step, as for get_order', async () => {
  const w = await world({ status: 200, body: { ...VIEW, reconciliation_required: true, next_action: { kind: 'card_choice' }, delivery_details: 'already_saved' } });
  await withEnv({ ...ON, AGENT_PURCHASE_LINK_ENABLED: '1' }, async () => {
    const out = await w.surface.callTool(TOOL, ARGS, SESSION);
    assert.deepEqual(['agenpas_url' in out, 'next_action' in out, out.reconciliation_required], [false, false, true]);
  });
});

test('refused before anything is sent: undeclared or missing arguments, and a caller who is not verified', async () => {
  const w = await world();
  await withEnv(ON, async () => {
    for (const [args, says] of [[{}, /order_id is required/], [{ order_id: PP }, /customer_email or shipping_address is required/], [{ ...ARGS, note: 'x' }, /unknown argument.*"note"/],
      [{ ...ARGS, shipping_address: { ...ADDRESS, zip: '1' } }, /zip/], [{ ...ARGS, shipping_address: 'Zqline' }, /shipping_address must be an object/],
      [{ order_id: PP, customer_email: 7 }, /customer_email must be the buyer's email/], [{ ...ARGS, shipping_address: { ...ADDRESS, name: 'Zqfirst' } }, /full name/],
      [{ ...ARGS, shipping_address: { ...ADDRESS, city: ' ' } }, /shipping_address\.city is required/], [{ ...ARGS, shipping_address: { ...ADDRESS, country: 'USA' } }, /two letters/]]) {
      const e = await refused(w, args);
      assert.equal(e.code, 'INVALID_ARGUMENTS', JSON.stringify(args));
      assert.match(e.message, says);
      assert.equal(/zq/i.test(e.message), false, 'names the field, never the value');
    }
    for (const session of [{}, { ...SESSION, user_ref: undefined }, { ...SESSION, acp_session_id: undefined }]) {
      const e = await refused(w, ARGS, session);
      assert.notEqual(e.code, 'INVALID_ARGUMENTS');
    }
    for (const order_id of ['ord_1', `${PP}0`, '../x', 'PP_AAAAAAAAAAAAAAAAAAAAAAAA']) assert.deepEqual(await refused(w, { ...ARGS, order_id }), NOT_THEIRS, order_id);
  });
  assert.deepEqual(w.calls, []);
});

const nested = (status, code) => ({ status, body: { status: 'error', error: { code: { 404: 'PRODUCT_NOT_FOUND', 409: 'CONFLICT' }[status], message: code, details: { error: code } }, detail: { error: code } } });

test('every refusal of the backend has its own words, what to do next, and says nothing was changed', async () => {
  for (const [answer, reason, recovery] of [
    [nested(409, 'delivery_details_already_set'), 'delivery_details_already_set', /correct them with Change/],
    [{ status: 409, body: { error: 'delivery_details_closed', message: 'x' } }, 'delivery_details_closed', /go on from its next_action/],
    [nested(409, 'purchase_ended'), 'purchase_ended', /tell the buyer/], [nested(409, 'shipping_country_unsupported'), 'shipping_country_unsupported', /do not send another country/],
    [nested(404, 'not_available'), 'not_available', /AgenPaz page/],
  ]) {
    const w = await world(answer);
    await withEnv(ON, async () => {
      const e = await refused(w, ARGS);
      assert.deepEqual([e.code, e.detail], ['OPERATION_NOT_ALLOWED', { reason }]);
      assert.match(e.message, /nothing was changed/);
      assert.match(e.recovery, recovery);
      assert.equal(/zq/i.test(JSON.stringify(e) + w.logged.join('')), false);
    });
  }
  const gone = await world(nested(404, 'purchase_not_found'));
  await withEnv(ON, async () => assert.deepEqual(await refused(gone, ARGS), NOT_THEIRS, 'the same words as for a made-up id'));
  const key = await world({ status: 401, body: {} });
  await withEnv(ON, async () => assert.deepEqual((await refused(key, ARGS)).detail, { reason: 'caller_credentials_rejected' }));
  const none = await world(undefined, { auth: () => ({}) });
  await withEnv(ON, async () => assert.deepEqual((await refused(none, ARGS)).detail, { reason: 'agent_api_key_required' }));
  assert.deepEqual(none.calls, []);
});

test('what the backend finds wrong comes back in this tool\'s own field names, never a value', async () => {
  for (const body of [{ status: 'error', error: 'invalid_delivery_details', field_errors: { email: 'required', lastName: 'required', firstName: 'invalid', phone: 'invalid', addressLine1: 'too_long', postalCode: 'invalid', region: 'required', country: 'unsupported', zq: 'zq' } },
    { detail: { field_errors: { email: 'required', lastName: 'required', firstName: 'invalid', phone: 'invalid', addressLine1: 'too_long', postalCode: 'invalid', region: 'required', country: 'unsupported' } } }]) {
    const w = await world({ status: 422, body });
    await withEnv(ON, async () => {
      const e = await refused(w, ARGS);
      assert.equal(e.code, 'INVALID_ARGUMENTS');
      for (const part of ['customer_email is required: ask the buyer', 'shipping_address.name must be the recipient\'s full name', 'shipping_address.phone must be in international format',
        'shipping_address.address_line1 is too long', 'shipping_address.postal_code is not valid', 'shipping_address.state is required', 'shipping_address.country is not the country this purchase was opened for',
        'Nothing was changed.']) assert.ok(e.message.includes(part), part);
      assert.equal(e.message.split('shipping_address.name').length, 2, 'said once');
      assert.equal(/zq/i.test(e.message), false);
    });
  }
  const empty = await world({ status: 422, body: {} });
  await withEnv(ON, async () => assert.deepEqual((await refused(empty, ARGS)).detail, { reason: 'delivery_details_refused' }));
});

test('no clear answer: not known, may be sent again, and never read as saved or as refused', async () => {
  for (const answer of [new Error('Zqboom'), { status: 503, body: {} }, { status: 200, body: VIEW }, { status: 200, body: { ...VIEW, delivery_details: 'maybe' } }, { status: 200, body: 'Zq' },
    { status: 200, body: { ...VIEW, purchase_id: `pp_${'b'.repeat(24)}`, rail_purchase_id: `ap_${'b'.repeat(24)}`, delivery_details: 'added' } }, { status: 403, body: {} }, nested(409, 'some_new_word'), nested(404, 'something_else')]) {
    const w = await world(answer);
    await withEnv(ON, async () => {
      const e = await refused(w, ARGS);
      assert.deepEqual([e.code, e.detail], ['MERCHANT_UNAVAILABLE', { reason: 'delivery_details_unknown' }], JSON.stringify(answer.body));
      assert.match(e.recovery, /send the same call again: it is safe/);
      assert.equal(/zq/i.test(JSON.stringify(e) + w.logged.join('')), false);
    });
    assert.equal(w.calls.length, 1, 'one write, no retry of our own');
  }
});
