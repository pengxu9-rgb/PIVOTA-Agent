'use strict';

// `start_purchase` on the native MCP door — end to end through the REAL pieces:
//
//   commerceToolSurface.callTool (dial, schema, identity) -> orchestratedPurchaseTool (row rules, price binding,
//     buyer mapping) -> the REAL create client (src/services/agentPurchaseCreateClient.js) and the REAL read client
//     (src/services/agentPurchaseReadClient.js) -> a STUBBED fetchImpl answering with the backend contract's JSON
//   -> back through the REAL money filter (sanitizeResult) and the REAL tool-error mapper.
//
// NO NETWORK: every backend answer is a stub, and the catalog read is a recording fake.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAgentPurchaseCreateClient, CREATE_REFUSALS, DAILY_LIMIT_REFUSAL } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');

let modsPromise = null;
function mods() {
  if (!modsPromise) {
    modsPromise = (async () => ({
      surface: await import('../mcp-server/src/commerceToolSurface.js'),
      tool: await import('../mcp-server/src/orchestratedPurchaseTool.js'),
      link: await import('../mcp-server/src/purchaseLink.js'),
      errors: await import('../safety-kernel/src/errors.js'),
      executor: await import('../safety-kernel/src/protocol/canonicalExecutor.js'),
    }))();
  }
  return modsPromise;
}

const FLAG = 'ORCHESTRATED_PURCHASE_TOOL_ENABLED';
const SESSION = Object.freeze({ user_ref: 'buyer_1', acp_session_id: 'sess_1' });
const API_KEY = 'ak_fixture';
const USER_JWT = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJidXllci0xIn0.c2lnbmF0dXJlLWZpeHR1cmU';
const FULL_AUTH = () => ({ 'X-API-Key': API_KEY, 'X-Agent-User-JWT': USER_JWT });

const EMAIL = 'ada@example.test';
const PHONE = '+15550100';
const STREET = '900 Brannan St';
const LAST = 'Lovelace';
const POSTAL = '94103';
const BUYER_STRINGS = [EMAIL, PHONE, STREET, LAST, POSTAL];

const AP = 'ap_283fba3ce85c4e59bb331e54';
const RP = 'rp_0123456789abcdef01234567';
const PP = 'pp_aaaaaaaaaaaaaaaaaaaaaaaa';
// `token=` is a query the money filter scrubs everywhere except a buyer handoff: it pins that the page survives.
const CARD_PAGE = 'https://rail.example/bind?token=abc';

// The live demo mirror row (the shape the backend's cart-link lane resolves; see tests/reap_agentic_lane.node.test.cjs).
const LIVE_TOKEN = 'eyJ2IjowLCJ0IjoicmVkaXJlY3QiLCJtYXJrZXQiOiJVUyIsInRvb2wiOiJjcmVhdG9yX2FnZW50cyIsIm1hcmtldF9vYnNlcnZlZCI6dHJ1ZSwiZGVzdCI6Imh0dHBzOi8vanVkeWRvbGwuY29tL3Byb2R1Y3RzL3NpbGt5LW1hdHRlLWxpcC1pbms_dmFyaWFudD00OTgxOTI2NzMwMTY1MyZ1dG1fc291cmNlPXBpdm90YSZ1dG1fbWVkaXVtPWFmZmlsaWF0ZSZ1dG1fY2FtcGFpZ249VVMmcHZ0X2NsaWNrX2lkPWNsa18zNjQ1YmYyZjdkMDk0OWZmYTMxYTRlZjEmdXRtX2NvbnRlbnQ9Y2xrXzM2NDViZjJmN2QwOTQ5ZmZhMzFhNGVmMSIsImN0eCI6eyJzZWVkSWQiOiJlcHN2XzM4YWQ4OGQ0MzZjMzJlMjRiYTdjNjQ0NiIsInNvdXJjZSI6ImV4dGVybmFsX3NlZWRfbGlua3MiLCJwdnRfY2xpY2tfaWQiOiJjbGtfMzY0NWJmMmY3ZDA5NDlmZmEzMWE0ZWYxIiwicHZ0X3N1cmZhY2UiOiJjcmVhdG9yX2FnZW50cyIsInRvb2wiOiJjcmVhdG9yX2FnZW50cyIsImpvaW5fbW9kZSI6InJlZmVycmFsX29ubHkifSwiaWF0IjoxNzkwNjUzMTYyLCJleHAiOjE3OTEyNTc5NjJ9.z2eUZz-tCUGToldwJc-Y_i4XNkDV39QTgKj27vCzVyE';
const JUDY_ROW = Object.freeze({
  product_id: 'sig_6433c8107859a484fb72d14861e84690',
  title: 'Silky Matte Lip Ink',
  brand: 'Judydoll',
  price: 9.99,
  currency: 'USD',
  merchant_id: 'external_seed',
  platform: 'external',
  product_key: 'prod::external_seed::external_seed::ext_0f95730ee5ba05a6b7957ada',
  external_redirect_url: `https://api.pivota.cc/r?token=${LIVE_TOKEN}`,
  destination_url: 'https://judydoll.com/products/silky-matte-lip-ink',
  purchase_grain: 'product',
  variants: [{ variant_id: 'sig_6433c8107859a484fb72d14861e84690' }],
});
// A storefront row whose link names no variant: no cart link can be built for it.
const UNRESOLVABLE_ROW = Object.freeze({
  product_id: 'sig_reap_a', title: 'Standard Eau de Parfum', price: 42.5, currency: 'USD', merchant_id: 'merch_obs_brand',
  external_redirect_url: 'https://www.brand.example/products/standard-edp', product_key: 'prod::m_brand::shopify::1001',
  purchase_grain: 'product', variants: [{ variant_id: 'sig_reap_a' }],
});
const ROWS = Object.freeze({ [JUDY_ROW.product_id]: JUDY_ROW, [UNRESOLVABLE_ROW.product_id]: UNRESOLVABLE_ROW });

function houseError(code, status) {
  return {
    status: 'error',
    error: { code: status === 404 ? 'PRODUCT_NOT_FOUND' : status === 400 ? 'INVALID_REQUEST' : 'CONFLICT', message: code, details: { error: code } },
    detail: { error: code },
  };
}

function unified(railId, state = 'needs_payment_method', extra = {}) {
  return {
    purchase_id: PP, rail: railId.startsWith('ap_') ? 'a2a' : 'reap', executor: 'rail_managed', rail_purchase_id: railId,
    state, rail_state: 'needs_payment_method', created_at: '2026-10-13T00:00:00Z',
    totals: { currency: 'USD', our_price_minor: 999 }, poll_after_seconds: 15,
    next_action: { type: 'open_url', kind: 'card_binding', url: CARD_PAGE, expires_at: '2026-10-13T00:30:00Z' },
    detail: { id: railId, state: 'needs_payment_method', hosted_url: CARD_PAGE }, ...extra,
  };
}

function fakeBackend() {
  const calls = [];
  const state = {
    post: { status: 202, body: { purchase_id: AP, rail: 'a2a', state: 'routing', rail_state: 'opened', poll_after_seconds: 5, variant_title: null } },
    get: new Map([[AP, { status: 200, body: unified(AP) }], [RP, { status: 200, body: unified(RP) }]]),
    mode: null,
  };
  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, headers: { ...(init.headers || {}) }, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    if (state.mode === 'throw') throw new TypeError('fetch failed');
    if (state.mode === 'hang' && init.method === 'POST') {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => {
        const err = new Error('aborted'); err.name = 'AbortError'; reject(err);
      }));
    }
    const r = init.method === 'POST' ? state.post : (state.get.get(u.pathname.split('/').pop()) || { status: 404, body: houseError('purchase_not_found', 404) });
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return { status: r.status, text: async () => text };
  }
  return { calls, state, fetchImpl };
}

function fakeLogger() {
  const lines = [];
  const sink = (level) => (detail, msg) => lines.push({ level, msg, ...detail });
  return { lines, info: sink('info'), warn: sink('warn'), error: sink('error') };
}

function recordingExecutor(rows) {
  const seen = [];
  return {
    seen,
    async execute(op, params) {
      seen.push({ op, params });
      if (op === 'get_product') {
        const row = rows[params.payload.product.product_id];
        return row ? { product: { ...row } } : { product: null };
      }
      throw new Error(`unexpected op ${op}`);
    },
  };
}

async function build({ backend = fakeBackend(), logger = fakeLogger(), authHeaders = FULL_AUTH, rows = ROWS, timeoutMs, traceOffer } = {}) {
  const m = await mods();
  const executor = recordingExecutor(rows);
  const deps = { baseUrl: 'https://backend.example', fetchImpl: backend.fetchImpl, authHeaders, logger, ...(timeoutMs ? { timeoutMs } : {}) };
  const surface = m.surface.createCommerceToolSurface(executor, {
    cache: false,
    log: logger,
    orchestratedPurchase: { traceOffer, createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps) },
  });
  return { surface, executor, backend, logger, m };
}

async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
const READ_FLAG = 'AGENT_PURCHASE_ORDER_READ_ENABLED';
const ON = { [FLAG]: '1', [READ_FLAG]: '1' };

function args(over = {}) {
  return {
    idempotency_key: 'idem-purchase-0001',
    merchant_id: 'external_seed',
    product_id: JUDY_ROW.product_id,
    quantity: 1,
    expected_unit_price_minor: 999,
    expected_currency: 'USD',
    consent_version: 'terms-2026-10',
    customer_email: EMAIL,
    shipping_address: { name: `Ada ${LAST}`, phone: PHONE, address_line1: STREET, city: 'San Francisco', state: 'CA', postal_code: POSTAL, country: 'US' },
    ...over,
  };
}

/** `{ ok }` or `{ err }` — the error as the MCP wire carries it. */
async function call(ctx, toolArgs, session = SESSION) {
  try {
    return { ok: await ctx.surface.callTool('start_purchase', toolArgs, session) };
  } catch (err) {
    const wire = ctx.m.surface.toToolError(err);
    return { err: JSON.parse(wire.content[0].text).error, raw: err };
  }
}

const posts = (backend) => backend.calls.filter((c) => c.method === 'POST');

// ---- the door ------------------------------------------------------------------------------------------

test('dark: not listed, and a call is an unknown tool, exactly as before the tool existed', async () => {
  const ctx = await build();
  for (const env of [{ [FLAG]: undefined, [READ_FLAG]: '1' }, { [FLAG]: '1', [READ_FLAG]: undefined }]) await withEnv(env, async () => {
    assert.equal(ctx.surface.tools.some((t) => t.name === 'start_purchase'), false);
    assert.equal(ctx.surface.isCommerceTool('start_purchase'), false);
    await assert.rejects(ctx.surface.callTool('start_purchase', args(), SESSION), (err) => err.name === 'UnknownToolError');
  });
  // The second case: the tool's own dial on but the get_order purchase read off. A purchase it opened could not
  // be polled (get_order would answer "not found" for an existing purchase), so the tool stays dark.
  assert.equal(ctx.backend.calls.length, 0);
});

test('on: listed on the native door with its schema; the UCP dialect does not list or route it', async () => {
  const ctx = await build();
  await withEnv(ON, async () => {
    const tool = ctx.surface.tools.find((t) => t.name === 'start_purchase');
    assert.ok(tool);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.inputSchema.required.includes('consent_version'));
    assert.equal(ctx.surface.isCommerceTool('start_purchase'), true);
    const ucp = ctx.m.surface.ucpDialectSurface(ctx.surface);
    assert.equal(ucp.tools.some((t) => t.name === 'start_purchase'), false);
    await assert.rejects(ctx.surface.callTool('start_purchase', args(), SESSION, { dialect: 'ucp' }), (err) => err.name === 'UnknownToolError');
  });
});

// ---- the happy path ------------------------------------------------------------------------------------

test('opens the purchase with our row facts and the buyer, then answers in the get_order shape with the page intact', async () => {
  const ctx = await build();
  const { ok } = await withEnv(ON, () => call(ctx, args({ payment_preference: { rail: 'a2a' } })));
  const [post] = posts(ctx.backend);
  assert.equal(post.path, '/agent/v2/commerce/purchases');
  assert.equal(post.headers['X-API-Key'], API_KEY);
  assert.equal(post.headers['X-Agent-User-JWT'], USER_JWT);
  assert.deepEqual(post.body, {
    item_source: 'cart_link',
    merchant_domain: 'judydoll.com',
    product_key: JUDY_ROW.product_key,
    quantity: 1,
    buyer: {
      email: EMAIL,
      consent_version: 'terms-2026-10',
      shipping_address: { firstName: 'Ada', lastName: LAST, phone: PHONE, addressLine1: STREET, city: 'San Francisco', region: 'CA', postalCode: POSTAL, country: 'US' },
    },
    idempotency_key: ctx.m.tool.purchaseIdempotencyKey('idem-purchase-0001'),
    expected_unit_price_minor: 999,
    expected_currency: 'USD',
    payment_preference: { rail: 'a2a' },
  });
  const gets = ctx.backend.calls.filter((c) => c.method === 'GET');
  assert.deepEqual(gets.map((g) => g.path), [`/agent/v2/commerce/purchases/${AP}`]);
  assert.equal(ok.order_id, PP);
  assert.equal(ok.status, 'needs_payment_method');
  // The partner's answer names no payment provider: the rail's name, executor, id and state stay inside the gateway.
  for (const field of ['rail', 'executor', 'rail_purchase_id', 'rail_state']) assert.equal(Object.hasOwn(ok, field), false, field);
  assert.deepEqual(Object.keys(ok.detail), ['hosted_url']);
  assert.equal(ok.source, 'agent_purchase');
  // The rail's page reaches the agent verbatim (query intact) under the handoff key.
  assert.equal(ok.next_action.action_url, CARD_PAGE);
});

test('the backend key is namespaced: never the raw tool key, stable for the same key', async (t) => {
  const m = await mods();
  const a = m.tool.purchaseIdempotencyKey('idem-purchase-0001');
  assert.match(a, /^mcp-purchase-v1-[0-9a-f]{48}$/);
  assert.equal(a, m.tool.purchaseIdempotencyKey('idem-purchase-0001'));
  assert.notEqual(a, m.tool.purchaseIdempotencyKey('idem-purchase-0002'));
});

test('no payment_preference: none is sent (the backend router decides)', async () => {
  const ctx = await build();
  await withEnv(ON, () => call(ctx, args()));
  assert.equal('payment_preference' in posts(ctx.backend)[0].body, false);
});

const METHOD_FLAG = 'START_PURCHASE_PAYMENT_METHOD_ENABLED';
const VISA = { type: 'card', network: 'visa' };

test('the switch lists payment_method in place of payment_preference, and then no listing names a partner', async () => {
  const ctx = await build();
  for (const env of [ON, { ...ON, [METHOD_FLAG]: '1' }]) {
    await withEnv(env, () => {
      const m = ctx.m.tool;
      const listed = [ctx.surface.tools.find((t) => t.name === 'start_purchase')];
      assert.deepEqual(listed[0], { ...m.startPurchaseToolDefinition() });
      for (const guest of [false, true]) {
        const link = ctx.m.link.withProductLinks(m.startPurchaseToolDefinition(), guest);
        listed.push(link, ctx.m.link.withHostedShipping(link));
      }
      for (const tool of listed) {
        const on = env[METHOD_FLAG] === '1';
        assert.equal('payment_method' in tool.inputSchema.properties, on);
        assert.equal('payment_preference' in tool.inputSchema.properties, !on);
        assert.equal(/reap|a2a|\brail\b|payment_preference/i.test(JSON.stringify(tool)), !on);
      }
      if (env[METHOD_FLAG] !== '1') {
        assert.deepEqual(listed[0], { ...m.START_PURCHASE_TOOL_DEFINITION });
        assert.match(listed[1].description, /for the link and omit payment_preference\. If/);
      }
    });
  }
});

test('payment_preference: a caller that sends it is served the same after the switch stops listing it', async () => {
  const ctx = await build();
  for (const flag of ['0', '1']) {
    await withEnv({ ...ON, [METHOD_FLAG]: flag }, () => call(ctx, args({ payment_preference: { rail: 'a2a' } })));
    const { err } = await withEnv({ ...ON, [METHOD_FLAG]: flag }, () => call(ctx, args({ payment_preference: { rail: 'cash' } })));
    assert.equal(/must be reap, a2a or shop_pay/.test(err.message), flag === '0');
  }
  const [before, after] = posts(ctx.backend);
  assert.deepEqual(after.body, before.body);
  assert.deepEqual(after.body.payment_preference, { rail: 'a2a' });
});

test('payment_method: a retry after its switch goes off reaches the backend with the same body', async () => {
  const ctx = await build();
  for (const flag of ['1', '0']) await withEnv({ ...ON, [METHOD_FLAG]: flag }, () => call(ctx, args({ payment_method: VISA })));
  const [first, retry] = posts(ctx.backend);
  assert.deepEqual(retry.body, first.body);
  assert.deepEqual(retry.body.payment_method, VISA);
});

test('an unknown argument is answered with the listed ones only', async () => {
  const ctx = await build();
  for (const flag of ['0', '1']) {
    const { err } = await withEnv({ ...ON, [METHOD_FLAG]: flag }, () => call(ctx, args({ price: 1 })));
    assert.equal(/payment_method/.test(err.message), flag === '1');
    assert.equal(/payment_preference/.test(err.message), flag === '0');
  }
  assert.equal(ctx.backend.calls.length, 0);
});

test('payment_method: passed on exactly as stated while its switch is on, and absent when the buyer said nothing', async () => {
  const ctx = await build();
  for (const method of [VISA, { type: 'card', network: 'mastercard' }, { type: 'wallet', wallet: 'shop_pay' }]) {
    const { ok } = await withEnv({ ...ON, [METHOD_FLAG]: '1' }, () => call(ctx, args({ payment_method: method })));
    assert.equal(ok.order_id, PP);
    const body = posts(ctx.backend).at(-1).body;
    assert.deepEqual(body.payment_method, method);
    assert.equal('payment_preference' in body, false, 'the backend chooses who takes it');
  }
  await withEnv({ ...ON, [METHOD_FLAG]: '1' }, () => call(ctx, args()));
  assert.equal('payment_method' in posts(ctx.backend).at(-1).body, false);
});

test('payment_method: anything but one listed method is refused by name before anything is read', async () => {
  const ctx = await build();
  for (const bad of ['visa', null, [], {}, { type: 'card' }, { type: 'card', network: 'amex' }, { type: 'card', wallet: 'shop_pay' },
    { type: 'wallet', network: 'visa' }, { ...VISA, wallet: 'shop_pay' }, { ...VISA, rail: 'reap' }]) {
    const { err } = await withEnv({ ...ON, [METHOD_FLAG]: '1' }, () => call(ctx, args({ payment_method: bad })));
    assert.equal(err.code, 'INVALID_ARGUMENTS', JSON.stringify(bad));
    assert.match(err.message, /payment_method/);
  }
  assert.equal(ctx.backend.calls.length, 0);
});

test('a method nothing takes is a definite refusal that offers the ways to pay the backend names, and no partner', async () => {
  const house = (methods) => {
    const detail = { error: 'payment_method_not_available', ...(methods === undefined ? {} : { payment_methods: methods }) };
    return { status: 'error', error: { code: 'INVALID_REQUEST', message: 'payment_method_not_available', details: detail }, detail };
  };
  for (const [sent, offered] of [
    [[VISA], [VISA]], [[], undefined], [undefined, undefined], ['visa', undefined],
    [[VISA, { type: 'card', network: 'newnet' }, { ...VISA, rail: 'reap' }], [VISA]], // only what the tool can send
  ]) {
    const backend = fakeBackend();
    backend.state.post = { status: 400, body: house(sent) };
    const ctx = await build({ backend });
    const { err } = await withEnv({ ...ON, [METHOD_FLAG]: '1' }, () => call(ctx, args({ payment_method: { type: 'card', network: 'mastercard' } })));
    assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
    assert.equal(err.detail.refusal_code, 'payment_method_not_available');
    assert.deepEqual(err.detail.payment_methods, offered);
    assert.match(err.message, /opened nothing/);
    assert.match(err.recovery, /check it with get_order/);
    assert.equal(/new idempotency_key/.test(err.recovery), offered !== undefined);
    assert.doesNotMatch(JSON.stringify(err), /reap|a2a/i);
  }
});

test('a request the backend handed to Reap is read back by its Reap id', async () => {
  const backend = fakeBackend();
  backend.state.post = { status: 202, body: { purchase_id: RP, status: 'resolving', poll_after_seconds: 60 } };
  const ctx = await build({ backend });
  const { ok } = await withEnv(ON, () => call(ctx, args()));
  assert.deepEqual(backend.calls.filter((c) => c.method === 'GET').map((g) => g.path), [`/agent/v2/commerce/purchases/${RP}`]);
  // Read back on the Reap rail, answered under the rail-neutral id, and the answer never names the provider.
  assert.equal(ok.order_id, PP);
  for (const field of ['rail', 'executor', 'rail_purchase_id', 'rail_state']) assert.equal(Object.hasOwn(ok, field), false, field);
  assert.doesNotMatch(JSON.stringify(ok), /reap|prava|rp_/i);
});

test('an accepted purchase whose read-back fails still answers with its id, never an error', async () => {
  const backend = fakeBackend();
  backend.state.get = new Map([[AP, { status: 503, body: { error: 'state_unmapped' } }]]);
  const ctx = await build({ backend });
  const { ok } = await withEnv(ON, () => call(ctx, args()));
  assert.equal(ok.order_id, AP);
  assert.equal(ok.status, 'accepted');
  assert.equal(ok.read_pending, true);
  assert.equal(Object.hasOwn(ok, 'rail'), false, 'the pending answer names no rail');
  assert.equal(posts(backend).length, 1);
});

test('a Reap purchase whose read-back fails is answered by its id alone: no rail, no provider name', async () => {
  const backend = fakeBackend();
  backend.state.post = { status: 202, body: { purchase_id: RP, status: 'resolving', poll_after_seconds: 60 } };
  backend.state.get = new Map([[RP, { status: 503, body: { error: 'state_unmapped' } }]]);
  const ctx = await build({ backend });
  const { ok } = await withEnv(ON, () => call(ctx, args()));
  assert.deepEqual(ok, { order_id: RP, purchase_id: RP, status: 'accepted', source: 'agent_purchase', read_pending: true });
  assert.doesNotMatch(JSON.stringify(ok), /reap|prava/i);
});

test('the attested email wins over the body one', async () => {
  const ctx = await build();
  const { ok } = await withEnv(ON, () => call(ctx, args({ customer_email: 'model-said@example.test' }), {
    ...SESSION, claims: { sub: 'buyer_1', email: EMAIL, email_verified: true },
  }));
  assert.ok(ok);
  assert.equal(posts(ctx.backend)[0].body.buyer.email, EMAIL);
});

test('a disclaimed attested email is not used; the body one is', async () => {
  const ctx = await build();
  await withEnv(ON, () => call(ctx, args(), { ...SESSION, claims: { sub: 'buyer_1', email: 'idp@example.test', email_verified: false } }));
  assert.equal(posts(ctx.backend)[0].body.buyer.email, EMAIL);
});

// ---- refusals before any write -------------------------------------------------------------------------

test('identity: a call without a verified buyer and session is refused before anything is read', async () => {
  const ctx = await build();
  await withEnv(ON, async () => {
    await assert.rejects(ctx.surface.callTool('start_purchase', args(), {}), (err) => err.name === 'IdentityRequiredError');
  });
  assert.equal(ctx.backend.calls.length, 0);
  assert.equal(ctx.executor.seen.length, 0);
});

test('schema: undeclared arguments and bad values are refused by name, before anything is read', async () => {
  const ctx = await build();
  for (const [bad, needle] of [
    [args({ price: 1 }), '"price"'],
    [args({ consent_version: '' }), 'consent_version'],
    [args({ quantity: 11 }), 'quantity'],
    [args({ variant_id: 'abc' }), 'variant_id'],
    [args({ expected_currency: 'usd' }), 'expected_currency'],
    [args({ shipping_address: { name: 'Ada Lovelace', city: 'SF', country: 'US' } }), 'shipping_address.phone'],
    [args({ payment_preference: { rail: 'cash' } }), 'payment_preference.rail'],
    [args({ variant_id: 111 }), 'variant_id'],
    [args({ variant_id: '1'.repeat(21) }), 'variant_id'],
    [args({ shipping_address: { ...args().shipping_address, name: 'Ada' } }), 'shipping_address.name'],
    [args({ shipping_address: { ...args().shipping_address, postal_code: 94103 } }), 'shipping_address.postal_code'],
  ]) {
    const { err } = await withEnv(ON, () => call(ctx, bad));
    assert.ok(err && err.message.includes(needle), `${needle}: ${err && err.message}`);
  }
  assert.equal(ctx.backend.calls.length, 0);
  assert.equal(ctx.executor.seen.length, 0);
});

test('no buyer email anywhere: an intake refusal naming the field, nothing read or sent', async () => {
  const ctx = await build();
  const a = args();
  delete a.customer_email;
  const { err } = await withEnv(ON, () => call(ctx, a));
  assert.equal(err.code, 'QUOTE_REQUIRED');
  assert.deepEqual(err.detail.missing_fields, ['customer_email']);
  assert.equal(ctx.backend.calls.length, 0);
});

test("the shown price is the backend's to judge: it is sent as given, never refused here", async () => {
  const backend = fakeBackend();
  backend.state.post = { status: 409, body: houseError('price_changed', 409) };
  const ctx = await build({ backend });
  const { err } = await withEnv(ON, () => call(ctx, args({ expected_unit_price_minor: 899 })));
  assert.equal(posts(backend).length, 1, 'sent: the backend looks the key up before it checks the price');
  assert.equal(posts(backend)[0].body.expected_unit_price_minor, 899);
  assert.equal(err.code, 'PRICE_CHANGED');
});

test('a retry of an unknown outcome is SENT even after our price moved, so the backend replays the original', async () => {
  const backend = fakeBackend();
  backend.state.post = { status: 503, body: { error: 'checkout_outcome_unknown' } };
  const rows = { [JUDY_ROW.product_id]: { ...JUDY_ROW } };
  const ctx = await build({ backend, rows });
  const first = await withEnv(ON, () => call(ctx, args()));
  assert.equal(first.err.code, 'CHECKOUT_OUTCOME_UNKNOWN');
  rows[JUDY_ROW.product_id] = { ...JUDY_ROW, price: 12.99 }; // our catalog re-priced in between
  backend.state.post = { status: 202, body: { purchase_id: AP, rail: 'a2a', state: 'routing', rail_state: 'opened', poll_after_seconds: 5 } };
  const retry = await withEnv(ON, () => call(ctx, args()));
  assert.equal(posts(backend).length, 2);
  assert.deepEqual(posts(backend)[1].body, posts(backend)[0].body, 'the identical body, so the backend matches the key');
  assert.deepEqual(backend.calls.filter((c) => c.method === 'GET').map((g) => g.path), [`/agent/v2/commerce/purchases/${AP}`]);
  assert.equal(retry.ok.order_id, PP);
  assert.equal(Object.hasOwn(retry.ok, 'rail_purchase_id'), false);
});

test('a row no cart link can buy is refused by name, nothing sent', async () => {
  const ctx = await build();
  const { err } = await withEnv(ON, () => call(ctx, args({ product_id: UNRESOLVABLE_ROW.product_id, expected_unit_price_minor: 4250, merchant_id: 'merch_obs_brand' })));
  assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
  assert.deepEqual(err.detail, { reason: 'purchase_not_available', refusal_code: 'variant_unresolvable' });
  // A retry of an unknown outcome can meet this too (the row changed in between): the recovery never says "start over".
  assert.match(err.recovery, /may exist: do not start another/);
  // A product our catalog does not have: the shared catalog read's own refusal, the one every checkout door gives.
  const missing = await withEnv(ON, () => call(ctx, args({ product_id: 'sig_missing' })));
  assert.equal(missing.err.code, 'QUOTE_REQUIRED');
  assert.equal(ctx.backend.calls.length, 0);
});

test('without the caller credentials the backend needs: refused, no request', async () => {
  const ctx = await build({ authHeaders: () => ({ 'X-API-Key': API_KEY }) });
  const { err } = await withEnv(ON, () => call(ctx, args()));
  assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
  assert.equal(err.detail.reason, 'agent_api_key_required');
  assert.equal(ctx.backend.calls.length, 0);
});

// ---- the backend's answers -----------------------------------------------------------------------------

test('definite backend refusals are named and final; nothing is read back', async () => {
  for (const [code, status, wireCode, reason] of [
    ['price_changed', 409, 'PRICE_CHANGED', 'purchase_price_changed'],
    ['idempotency_conflict', 409, 'OPERATION_NOT_ALLOWED', 'purchase_idempotency_conflict'],
    ['merchant_not_eligible', 409, 'OPERATION_NOT_ALLOWED', 'purchase_refused'],
    ['amount_over_limit', 409, 'OPERATION_NOT_ALLOWED', 'purchase_refused'],
    ['consent_required', 400, 'OPERATION_NOT_ALLOWED', 'purchase_refused'],
  ]) {
    const backend = fakeBackend();
    backend.state.post = { status, body: houseError(code, status) };
    const ctx = await build({ backend });
    const { err } = await withEnv(ON, () => call(ctx, args()));
    assert.equal(err.code, wireCode, code);
    assert.equal(err.detail.reason, reason, code);
    if (reason === 'purchase_refused') assert.equal(err.detail.refusal_code, code);
    assert.equal(backend.calls.filter((c) => c.method === 'GET').length, 0);
  }
});

// A catalog item is priced by the store at the create (pivota-backend AGENPAZ_KNOWN_ITEM_LIVE_ENTRY). When the store does
// not confirm it, the agent is told why and what to do, never "price changed" and never our stored price.
test('a catalog item the store did not confirm: the reason, and whether to try again', async () => {
  const again = /repeat the identical start_purchase once, with the same idempotency_key/;
  for (const [reason, retry, words, actions] of [
    ['store_timeout', true, 'The store did not answer in time.', ['retry_after', 'find_other_sellers']],
    ['store_response_invalid', true, 'The store response could not be verified.', ['retry_after', 'find_other_sellers']],
    ['price_unverified', true, 'The current unit price could not be verified.', ['retry_after', 'find_other_sellers']],
    ['out_of_stock', false, 'The selected item is out of stock.', ['choose_variant', 'find_other_sellers']],
    ['variant_mismatch', false, 'The store could not confirm this exact variant or SKU.', ['choose_variant']],
    ['checkout_disabled', false, 'The checkout method for this item is disabled.', ['find_other_sellers']],
  ]) {
    const backend = fakeBackend();
    const body = houseError('row_variant_unverified', 409);
    body.detail.verification_reason = body.error.details.verification_reason = reason;
    backend.state.post = { status: 409, body };
    const { err } = await withEnv(ON, async () => call(await build({ backend }), args()));
    assert.equal(err.code, 'OPERATION_NOT_ALLOWED', reason);
    assert.equal(err.message, words);
    assert.deepEqual({ ...err.detail, suggestion: undefined }, { reason: 'purchase_refused', refusal_code: 'row_variant_unverified',
      verified: false, suggestion: undefined, next_actions: actions, verification_reason: reason });
    assert.equal(again.test(err.recovery), retry, reason);
    assert.match(err.recovery, /^Check get_order first if an earlier attempt has an unknown outcome\. This call opened nothing\./);
    assert.doesNotMatch(JSON.stringify(err), /prepare_purchase|product link|page link|catalog_item|can_start_purchase/, reason);
  }
});

test('a catalog item: a reason we do not know, or none, is the plain refusal as before', async () => {
  for (const reason of [undefined, 'made_up', 'https://a.test/x', 7]) {
    const backend = fakeBackend();
    const body = houseError('row_variant_unverified', 409);
    if (reason !== undefined) body.detail.verification_reason = body.error.details.verification_reason = reason;
    backend.state.post = { status: 409, body };
    const { err } = await withEnv(ON, async () => call(await build({ backend }), args()));
    assert.deepEqual(err.detail, { reason: 'purchase_refused', refusal_code: 'row_variant_unverified' });
  }
});

test('a catalog item whose shop names another main address: the plain refusal, since the agent sent no link', async () => {
  const refusal = async (main_host) => {
    const backend = fakeBackend();
    const body = houseError('seller_identity_unverified', 409);
    if (main_host) body.detail.main_host = body.error.details.main_host = main_host;
    backend.state.post = { status: 409, body };
    return (await withEnv(ON, async () => call(await build({ backend }), args()))).err;
  };
  const plain = await refusal();
  assert.equal(plain.detail.refusal_code, 'seller_identity_unverified');
  assert.deepEqual(await refusal('checkout.shop.example'), plain);
});

test('a catalog item: our own limit on store checks says how long to wait, and is no unknown outcome', async () => {
  const backend = fakeBackend();
  backend.state.post = { status: 429, body: { error: 'store_check_rate_limited', retry_after_seconds: 20 } };
  const { err } = await withEnv(ON, async () => call(await build({ backend }), args()));
  assert.equal(err.code, 'STORE_CHECK_RATE_LIMITED');
  assert.equal(err.detail.retry_after_seconds, 20);
  assert.match(err.recovery, /same idempotency_key/);
});

test('contract: the backend\'s recorded country refusal (A2A door) reaches the agent as MARKET_NOT_SUPPORTED, keeping markets', async () => {
  // Written by the backend's own route test (tests/test_agenpas_shipping_address.py; see the fixture folder's README);
  // read here, where the catalog-ID start has its catalog harness (tests/market_not_supported.node.test.cjs checks
  // that every recorded file is read).
  const fs = require('node:fs');
  const path = require('node:path');
  const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'market-not-supported-backend-wire',
    'create_400_shipping_country_unsupported' + '.json'), 'utf8'));
  assert.equal(recorded.status, 400);
  assert.equal(recorded.body.detail.error, 'shipping_country_unsupported');
  const backend = fakeBackend();
  backend.state.post = { status: recorded.status, body: recorded.body };
  const { err } = await withEnv(ON, async () => call(await build({ backend }), args({ shipping_address: { ...args().shipping_address, country: 'JP' } })));
  assert.equal(err.code, 'MARKET_NOT_SUPPORTED');
  assert.deepEqual(err.detail, {
    code: 'MARKET_NOT_SUPPORTED', field: 'shipping_address.country', value: 'JP',
    supported_markets: recorded.body.detail.markets, problems: [{ field: 'shipping_address.country', value: 'JP' }],
    markets: recorded.body.detail.markets,
  });
  assert.equal(posts(backend).length, 1);
  assert.equal(backend.calls.filter((c) => c.method === 'GET').length, 0);
});

test('the A2A door\'s market refusals (400) are definite, each with its own honest message; nothing is read back', async () => {
  const expected = {
    // This call opened nothing, but a concurrent call with the same key may have opened a purchase (the backend's
    // key-replay read is unlocked): check first; a new key only if the buyer wants that.
    shipping_country_unsupported: {
      // The backend named no markets (an older backend): the answer names no country.
      message: "This purchase can't ship to that country on this route, so this call opened nothing.",
      recovery: 'nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise, with a shipping address in a country this route ships to (detail.markets, when given) and only if the buyer wants that, start again with a new idempotency_key',
    },
    // Raised BEFORE the key lookup: a purchase from an earlier unknown-outcome call may exist, so check it first.
    shipping_market_unknown: {
      message: 'No shipping address was given, and the currency alone does not say which country to ship to, so this call opened nothing.',
      recovery: 'nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise ask the buyer for their shipping address and send it',
    },
  };
  for (const [code, want] of Object.entries(expected)) {
    const backend = fakeBackend();
    backend.state.post = { status: 400, body: houseError(code, 400) };
    const ctx = await build({ backend });
    const { err } = await withEnv(ON, () => call(ctx, args()));
    assert.equal(err.code, 'OPERATION_NOT_ALLOWED', code);
    assert.equal(err.detail.reason, 'purchase_refused', code);
    assert.equal(err.detail.refusal_code, code);
    assert.equal(err.message, want.message, code);
    assert.equal(err.recovery, want.recovery, code);
    assert.match(err.recovery, /^nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; /, `${code}: check first`);
    assert.equal(/new idempotency_key/.test(err.recovery), code === 'shipping_country_unsupported', `${code}: a new key only on the country refusal, and only if the buyer wants that`);
    assert.equal(backend.calls.filter((c) => c.method === 'GET').length, 0);
  }
  // At another status they are not the documented refusal: still an unknown outcome.
  const backend = fakeBackend();
  backend.state.post = { status: 409, body: houseError('shipping_country_unsupported', 409) };
  const { err } = await withEnv(ON, async () => call(await build({ backend }), args()));
  assert.equal(err.code, 'CHECKOUT_OUTCOME_UNKNOWN');
});

test('a phone without its country code: the refusal names the field and the format, and opens nothing', async () => {
  const start = async (field, where = 'detail', code = 'invalid_address') => {
    const backend = fakeBackend();
    const body = houseError(code, 400);
    if (field !== undefined) (where === 'detail' ? body.detail : body).field = field;
    backend.state.post = { status: 400, body };
    const { err } = await withEnv(ON, async () => call(await build({ backend }), args()));
    assert.equal(posts(backend).length, 1);
    return err;
  };
  for (const where of ['detail', 'top']) {
    const err = await start('phone', where);
    assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
    assert.deepEqual(err.detail, { reason: 'purchase_refused', refusal_code: 'invalid_address', field: 'shipping_address.phone' });
    assert.match(err.message, /international format.*country code.*\+14155550100/);
    assert.match(err.recovery, /check it with get_order before starting another; otherwise ask the buyer for the country code, then use a new idempotency_key$/);
  }
  // Any other field, no field, or another refusal: the plain refusal, never a claim about the phone.
  for (const err of [await start(undefined), await start('city'), await start('+1 415'), await start('phone', 'detail', 'invalid_offer_code')]) {
    assert.equal(err.detail.field, undefined);
    assert.doesNotMatch(err.message, /phone/);
  }
});

test('start_purchase tells the agent the phone format for every country', async () => {
  const { START_PURCHASE_INPUT_SCHEMA } = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  const text = START_PURCHASE_INPUT_SCHEMA.properties.shipping_address.properties.phone.description;
  assert.match(text, /international format, for every country/);
  for (const example of text.match(/\+\d+/g)) assert.match(example, /^\+[1-9]\d{6,14}$/);
  // The other checkout tool's address says the same: its phone goes to the same create.
  const { readFileSync } = require('node:fs');
  const adapter = readFileSync(require.resolve('../mcp-server/src/ucpArgumentAdapter.js'), 'utf8');
  const shared = text.slice(text.indexOf("international format"));
  assert.ok(adapter.includes(`carried with the address, in ${shared.replace("international format, for", "international format for")}`));
});

test('the country refusal that names the countries the route ships to is MARKET_NOT_SUPPORTED; otherwise the definite refusal', async () => {
  const countryRefusal = (markets, where = 'detail') => {
    const body = houseError('shipping_country_unsupported', 400);
    if (where === 'detail') body.detail.markets = markets;
    else body.markets = markets;
    return body;
  };
  const toJapan = args({ shipping_address: { ...args().shipping_address, country: 'jp' } });
  for (const [markets, where, named] of [
    [['US'], 'detail', ['US']],
    [['AU', 'CA', 'US'], 'detail', ['AU', 'CA', 'US']],
    [['US', 'HK'], 'top', ['US', 'HK']],
    // Not exactly a list of the rail's market codes: nothing is named, never part of it.
    [['US', 'GB'], 'detail', null], [['us'], 'detail', null], [['US', 'US'], 'detail', null], [[], 'detail', null],
    ['US', 'detail', null], [[{ code: 'US' }], 'detail', null],
    [['US', 'CA', 'AU', 'NZ', 'SG', 'JP', 'KR', 'TW', 'HK', 'US'], 'detail', null],
  ]) {
    const backend = fakeBackend();
    backend.state.post = { status: 400, body: countryRefusal(markets, where) };
    const { err } = await withEnv(ON, async () => call(await build({ backend }), toJapan));
    const label = JSON.stringify([markets, where]);
    if (named) {
      // The country this call sent (trimmed, upper-cased), the markets the backend named, kept as `markets` too.
      assert.equal(err.code, 'MARKET_NOT_SUPPORTED', label);
      assert.equal(err.retriable, false, label);
      assert.deepEqual(err.detail, {
        code: 'MARKET_NOT_SUPPORTED', field: 'shipping_address.country', value: 'JP', supported_markets: named,
        problems: [{ field: 'shipping_address.country', value: 'JP' }], markets: named,
      }, label);
      assert.match(err.recovery, /^nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise, with a shipping address in a country in detail\.supported_markets and only if the buyer wants that, start again with a new idempotency_key$/, label);
    } else {
      assert.equal(err.code, 'OPERATION_NOT_ALLOWED', label);
      assert.equal(err.detail.refusal_code, 'shipping_country_unsupported', label);
      assert.equal(err.detail.markets, undefined, label);
      assert.equal(err.message, "This purchase can't ship to that country on this route, so this call opened nothing.", label);
      assert.match(err.recovery, /a shipping address in a country this route ships to \(detail\.markets, when given\)/, label);
    }
    assert.doesNotMatch(err.message, /United States/, label);
  }
  // Another refusal never carries markets, even when the backend's body has them.
  const backend = fakeBackend();
  const body = houseError('merchant_not_eligible', 409);
  body.detail.markets = ['US'];
  backend.state.post = { status: 409, body };
  const { err } = await withEnv(ON, async () => call(await build({ backend }), args()));
  assert.equal(err.detail.refusal_code, 'merchant_not_eligible');
  assert.equal(err.detail.markets, undefined);
});

test('every other answer is an UNKNOWN outcome: retry the same call, never start another', async () => {
  const cases = [
    ['503', (b) => { b.state.post = { status: 503, body: { error: 'checkout_outcome_unknown' } }; }],
    ['404 without a documented reason', (b) => { b.state.post = { status: 404, body: { error: 'something_else' } }; }],
    ['refusal at the wrong status', (b) => { b.state.post = { status: 400, body: houseError('merchant_not_eligible', 400) }; }],
    ['malformed 202', (b) => { b.state.post = { status: 202, body: { purchase_id: 'ap_short', rail: 'a2a', rail_state: 'opened' } }; }],
    ['rail disagrees with id', (b) => { b.state.post = { status: 202, body: { purchase_id: AP, rail: 'reap', rail_state: 'opened' } }; }],
    ['transport', (b) => { b.state.mode = 'throw'; }],
  ];
  for (const [name, setup] of cases) {
    const backend = fakeBackend();
    setup(backend);
    const ctx = await build({ backend });
    const { err } = await withEnv(ON, () => call(ctx, args()));
    assert.equal(err.code, 'CHECKOUT_OUTCOME_UNKNOWN', name);
    assert.equal(err.detail.reason, 'purchase_outcome_unknown', name);
    assert.match(err.recovery, /same idempotency_key/, name);
  }
});

test('a create that hangs is cut at the client budget and is an unknown outcome', async () => {
  const backend = fakeBackend();
  backend.state.mode = 'hang';
  const ctx = await build({ backend, timeoutMs: 60 });
  const started = Date.now();
  const { err } = await withEnv(ON, () => call(ctx, args()));
  assert.equal(err.code, 'CHECKOUT_OUTCOME_UNKNOWN');
  assert.ok(Date.now() - started < 1500);
});

test('no buyer data in any log line', async () => {
  const logger = fakeLogger();
  const backend = fakeBackend();
  const ctx = await build({ backend, logger });
  await withEnv(ON, () => call(ctx, args()));
  backend.state.post = { status: 409, body: houseError('merchant_not_eligible', 409) };
  await withEnv(ON, () => call(ctx, args({ idempotency_key: 'idem-purchase-0002' })));
  const text = JSON.stringify(logger.lines);
  for (const s of [...BUYER_STRINGS, API_KEY, USER_JWT, CARD_PAGE]) assert.equal(text.includes(s), false, s);
});

// ---- the reads -----------------------------------------------------------------------------------------

test('get_order and the read client accept the A2A rail id (the two patterns stay identical)', async () => {
  const m = await mods();
  const { AGENT_PURCHASE_ID_RE } = require('../src/services/agentPurchaseReadClient');
  assert.equal(AGENT_PURCHASE_ID_RE.test(AP), true);
  assert.equal(m.executor.AGENT_PURCHASE_ID_RE.test(AP), true);
  assert.equal(AGENT_PURCHASE_ID_RE.source, m.executor.AGENT_PURCHASE_ID_RE.source);
  assert.equal(AGENT_PURCHASE_ID_RE.test('xp_283fba3ce85c4e59bb331e54'), false);
});

test('the create refusal vocabulary is the backend door\'s, statuses exact', () => {
  assert.equal(CREATE_REFUSALS.amount_over_limit, 409);
  assert.equal(CREATE_REFUSALS.consent_required, 400);
  assert.equal('not_available_on_this_rail' in CREATE_REFUSALS, false, 'a gate answer never says "nothing was opened"');
  assert.equal('opened_on_another_rail' in CREATE_REFUSALS, false);
});


test("a 401 on create is the caller's credentials refused: final, not \"retry the same key\"", async () => {
  const backend = fakeBackend();
  backend.state.post = { status: 401, body: houseError('agent_user_required', 401) };
  const ctx = await build({ backend });
  const { err } = await withEnv(ON, () => call(ctx, args()));
  assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
  assert.equal(err.detail.reason, 'caller_credentials_rejected');
});

test('a selected variant on a multi-variant row is sent as its storefront id, never a spelled sku key', async () => {
  const multi = { ...JUDY_ROW, product_id: 'sig_multi', variants: [{ variant_id: '4001', price: { current: { amount: 9.99, currency: 'USD' } } }, { variant_id: '4002', price: { current: { amount: 9.99, currency: 'USD' } } }] };
  const ctx = await build({ rows: { sig_multi: multi } });
  const none = await withEnv(ON, () => call(ctx, args({ product_id: 'sig_multi' })));
  assert.deepEqual(none.err.detail, { reason: 'purchase_not_available', refusal_code: 'variant_required' });
  const chosen = await withEnv(ON, () => call(ctx, args({ product_id: 'sig_multi', variant_id: '4002' })));
  assert.ok(chosen.ok, JSON.stringify(chosen.err));
  const sent = posts(ctx.backend)[0].body;
  assert.equal(sent.variant_id, '4002');
  assert.equal('variant_key' in sent, false);
  // An id this row does not list is refused here, before any backend call.
  const other = await withEnv(ON, () => call(ctx, args({ product_id: 'sig_multi', variant_id: '4003', idempotency_key: 'key-other-variant' })));
  assert.deepEqual(other.err.detail, { reason: 'purchase_not_available', refusal_code: 'variant_unknown' });
  assert.equal(posts(ctx.backend).length, 1);
});

test('a one-variant mirror row with its variant selected sends the id (the staging trial: its sku is ::sku_<hash>)', async () => {
  const one = { ...JUDY_ROW, product_id: 'sig_one', variants: [{ variant_id: '49819267301653', price: { current: { amount: 13.99, currency: 'USD' } } }] };
  const ctx = await build({ rows: { sig_one: one } });
  const chosen = await withEnv(ON, () => call(ctx, args({ product_id: 'sig_one', variant_id: '49819267301653' })));
  assert.ok(chosen.ok, JSON.stringify(chosen.err));
  const sent = posts(ctx.backend)[0].body;
  assert.equal(sent.variant_id, '49819267301653');
  assert.equal('variant_key' in sent, false);
});


test('the controller sequence: unknown outcome, the row key changes, the retry conflicts -> "may exist", never "start fresh"', async () => {
  const backend = fakeBackend();
  backend.state.post = { status: 503, body: { error: 'checkout_outcome_unknown' } };
  const rows = { [JUDY_ROW.product_id]: { ...JUDY_ROW } };
  const ctx = await build({ backend, rows });
  assert.equal((await withEnv(ON, () => call(ctx, args()))).err.code, 'CHECKOUT_OUTCOME_UNKNOWN');
  // Our catalog re-keys the product (a superseded seed): the retry's fingerprint no longer matches the key's.
  rows[JUDY_ROW.product_id] = { ...JUDY_ROW, product_key: 'prod::external_seed::external_seed::ext_ffffffffffffffffffffffff' };
  backend.state.post = { status: 409, body: houseError('idempotency_conflict', 409) };
  const { err } = await withEnv(ON, () => call(ctx, args()));
  assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
  assert.equal(err.detail.reason, 'purchase_idempotency_conflict');
  assert.doesNotMatch(`${err.message} ${err.recovery}`, /start(ing)? fresh|new idempotency_key for a new request/i);
  assert.match(err.recovery, /may exist: check it before starting another/);
});

test('a dark backend door, or an explicit rail it cannot honour, is a definite "not available", not an endless retry', async () => {
  for (const code of ['not_available', 'not_available_on_this_rail']) {
    const backend = fakeBackend();
    backend.state.post = { status: 404, body: houseError(code, 404) };
    const ctx = await build({ backend });
    const { err } = await withEnv(ON, () => call(ctx, args()));
    assert.equal(err.code, 'OPERATION_NOT_ALLOWED', code);
    assert.deepEqual(err.detail, { reason: 'purchase_unavailable', refusal_code: code });
    assert.match(err.recovery, /may exist: do not start another/);
    assert.equal(err.retriable, false);
  }
});


test('a conflict that names the key\'s purchase hands its id to the agent, to read with get_order', async () => {
  const backend = fakeBackend();
  const named = houseError('idempotency_conflict', 409);
  named.detail = { error: 'idempotency_conflict', purchase_id: AP, rail: 'a2a' };
  named.error.details = { ...named.detail };
  backend.state.post = { status: 409, body: named };
  const ctx = await build({ backend });
  const { err } = await withEnv(ON, () => call(ctx, args()));
  assert.deepEqual(err.detail, { reason: 'purchase_idempotency_conflict', purchase_id: AP });
  assert.match(err.recovery, /read it with get_order before starting another/);
  // A malformed id is never handed on.
  named.detail.purchase_id = 'refused:merchant_not_eligible';
  named.error.details = { ...named.detail };
  const second = await withEnv(ON, () => call(ctx, args({ idempotency_key: 'idem-purchase-0009' })));
  assert.deepEqual(second.err.detail, { reason: 'purchase_idempotency_conflict' });
});

test('a purchase of the item already in progress: the agent gets its id to read, and no way to start another', async () => {
  const backend = fakeBackend();
  const named = houseError('purchase_in_progress', 409);
  named.detail = { error: 'purchase_in_progress', purchase_id: AP, rail: 'a2a' };
  named.error.details = { ...named.detail };
  backend.state.post = { status: 409, body: named };
  const ctx = await build({ backend });
  const { err } = await withEnv(ON, () => call(ctx, args()));
  assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
  assert.equal(err.retriable, false);
  assert.deepEqual(err.detail, { reason: 'purchase_in_progress', purchase_id: AP });
  assert.match(err.message, /already has a purchase of this item .* opened nothing/);
  assert.match(err.recovery, /read the purchase in detail\.purchase_id with get_order/);
  assert.match(err.recovery, /do not start another purchase of this item while it is open, with any idempotency_key/);
  assert.doesNotMatch(err.recovery, /new idempotency_key|start again|retry/i);
  assert.equal(backend.calls.filter((c) => c.method === 'GET').length, 0);
  // A malformed id is never handed on; the answer still says not to start another.
  named.detail.purchase_id = 'refused:merchant_not_eligible';
  named.error.details = { ...named.detail };
  const second = await withEnv(ON, () => call(ctx, args({ idempotency_key: 'idem-purchase-0010' })));
  assert.deepEqual(second.err.detail, { reason: 'purchase_in_progress' });
  assert.match(second.err.recovery, /do not start another purchase/);
});

test('each layer vets a named purchase on its own: the client keeps only a rail id; the error mapper too', async () => {
  // The client, alone.
  const backend = fakeBackend();
  const named = houseError('idempotency_conflict', 409);
  named.detail = { error: 'idempotency_conflict', purchase_id: 'refused:merchant_not_eligible' };
  named.error.details = { ...named.detail };
  backend.state.post = { status: 409, body: named };
  const client = createAgentPurchaseCreateClient({ baseUrl: 'https://backend.example', fetchImpl: backend.fetchImpl, authHeaders: FULL_AUTH });
  const refused = await client.startPurchase({ any: 'body' });
  assert.equal(refused.kind, 'refused');
  assert.equal('existingPurchaseId' in refused, false);
  // The error mapper, alone: a malformed id on the error itself is not surfaced.
  const m = await mods();
  const err = new m.errors.PivotaCommerceError('OPERATION_NOT_ALLOWED', {
    op: 'start_purchase', reason: 'purchase_idempotency_conflict', purchase_id: 'refused:merchant_not_eligible',
  });
  const wire = JSON.parse(m.surface.toToolError(err).content[0].text).error;
  assert.deepEqual(wire.detail, { reason: 'purchase_idempotency_conflict' });
});

test('traced partner intent precedes resolution, uses server identity and preserves the effective purchase body', async () => {
  const { createPurchaseOfferTrace } = require('../src/services/shoppingOfferTrace');
  const intents = [];
  const traceOffer = createPurchaseOfferTrace({
    baseUrl: 'https://backend.example', authHeaders: FULL_AUTH,
    env: { AGENT_PURCHASE_OFFER_TRACE_ENABLED: '1', AGENT_PURCHASE_OFFER_TRACE_HMAC_KEY: 'k'.repeat(48) },
    fetchImpl: async (url, request) => {
      intents.push({ url, body: JSON.parse(request.body) });
      return { status: 202 };
    },
  });
  const ctx = await build({ traceOffer });
  const buyer = { ...SESSION, agent_id: 'partner_1' };
  await withEnv({ ...ON, AGENT_PURCHASE_LINK_ENABLED: '1' }, async () => {
    assert.ok((await call(ctx, args(), {})).err);
    assert.ok((await call(ctx, args({ offer_trace: { actor_alias: 'spoof' } }), buyer)).err);
    assert.equal(intents.length, 0);
    assert.ok((await call(ctx, args({ product_id: 'missing', idempotency_key: 'missing-item-key' }), buyer)).err);
    assert.equal(intents.length, 1);
    assert.equal(posts(ctx.backend).length, 0);
    const original = await build();
    const control = await call(original, args(), buyer);
    const actual = await call(ctx, args(), buyer);
    assert.ok(actual.ok);
    assert.deepEqual(actual.ok, control.ok);
    const { offer_trace, ...rest } = posts(ctx.backend)[0].body;
    assert.deepEqual(rest, posts(original.backend)[0].body);
    assert.equal(intents[1].url, 'https://backend.example/agent/v2/commerce/offer-intents');
    assert.deepEqual(offer_trace, intents[1].body);
    assert.equal(offer_trace.entry_mode, 'recommendation');
    assert.equal(JSON.stringify(actual.ok).includes(offer_trace.request_id), false);

    // Also exercise the native external-link selector on branches that support it.
    if (!ctx.m.tool.productLinkPurchaseEnabled) return;
    const { merchant_id, product_id, ...shared } = args();
    const link = {
      ...shared, product_url: 'https://store.example/products/item', merchant_domain: 'store.example',
      variant_id: '1234', idempotency_key: 'link-purchase-key-2',
    };
    const calls = ctx.executor.seen.length;
    assert.ok((await call(ctx, link, buyer)).ok);
    const linkBody = posts(ctx.backend)[1].body;
    assert.deepEqual(linkBody.offer_trace, intents[2].body);
    assert.equal(linkBody.offer_trace.entry_mode, 'external_link');
    assert.equal(linkBody.product_url, link.product_url);
    assert.equal(linkBody.item_source, 'cart_link');
    assert.equal(ctx.executor.seen.length, calls);
    assert.deepEqual(linkBody.payment_preference, { rail: 'a2a', source: 'link_policy' });
  });
});

// ---- the starter caps' daily limit (pivota-backend starter_caps.py) ---------------------------------------------

const DAILY_LIMIT_WIRE = 'agent-daily-limit-backend-wire';
const DAILY_LIMIT_MESSAGE = "This purchase can't be placed right now: the shopping assistant has reached its daily purchase limit, so this call opened nothing. Try again tomorrow, or buy directly from the store.";

function recordedDailyLimit() {
  const fs = require('node:fs');
  const path = require('node:path');
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', DAILY_LIMIT_WIRE,
    'create_429_agent_daily_limit_reached.json'), 'utf8'));
}

test('contract: the backend\'s recorded daily-limit 429 reaches the agent as a definite refusal, in words for the buyer', async () => {
  // Written by the backend's own route test (see the fixture folder's README), fed through the REAL create client and
  // the real tool; the MCP wire is what the agent reads: isError, and content[0].text = {"error": {...}}.
  const recorded = recordedDailyLimit();
  assert.equal(recorded.status, 429);
  assert.equal(recorded.body.error.code, 'RATE_LIMIT_EXCEEDED');
  const backend = fakeBackend();
  backend.state.post = { status: recorded.status, body: recorded.body };
  const ctx = await build({ backend });
  const { err, raw } = await withEnv(ON, () => call(ctx, args()));
  const wire = ctx.m.surface.toToolError(raw);
  assert.equal(wire.isError, true);
  assert.deepEqual(err, {
    code: 'OPERATION_NOT_ALLOWED',
    message: DAILY_LIMIT_MESSAGE,
    retriable: false,
    detail: { reason: 'purchase_refused', refusal_code: 'agent_daily_limit_reached' },
    recovery: 'nothing was opened by this call; if it retries an earlier call whose outcome was unknown, that purchase may exist: check it with get_order before starting another; otherwise do not retry today (the limit counts from 00:00 UTC): give the buyer this error\'s message as it stands',
  });
  assert.equal(posts(backend).length, 1);
  assert.equal(backend.calls.filter((c) => c.method === 'GET').length, 0, 'a refusal is never read back');
});

test('the daily limit is read exactly: the create client names it only in the backend\'s own 429 envelope', async () => {
  const recorded = recordedDailyLimit();
  const clientFor = (status, body) => createAgentPurchaseCreateClient({
    baseUrl: 'https://backend.example', authHeaders: FULL_AUTH, logger: fakeLogger(),
    fetchImpl: async () => ({ status, text: async () => JSON.stringify(body) }),
  });
  const created = await clientFor(recorded.status, recorded.body).startPurchase({ idempotency_key: 'k' });
  assert.deepEqual(created, { kind: 'refused', code: 'agent_daily_limit_reached', http_status: 429 });
  assert.deepEqual(DAILY_LIMIT_REFUSAL, { code: 'agent_daily_limit_reached', status: 429 });
  assert.equal('agent_daily_limit_reached' in CREATE_REFUSALS, false, 'its own entry: the shared 400/409 reader stays as it was');
  const b = recorded.body;
  const off = [
    ['another 429 reason', 429, { ...b, error: { ...b.error, message: 'too_many_requests', details: { error: 'too_many_requests' } }, detail: { error: 'too_many_requests' } }],
    ['message and detail disagree', 429, { ...b, detail: { error: 'something_else' } }],
    ['another error class', 429, { ...b, error: { ...b.error, code: 'CONFLICT' } }],
    ['not an error body', 429, { ...b, status: 'ok' }],
    ['the code at another status', 409, b],
    ['a bare string error', 429, { error: 'agent_daily_limit_reached' }],
  ];
  for (const [name, status, body] of off) {
    const answer = await clientFor(status, body).startPurchase({ idempotency_key: 'k' });
    assert.equal(answer.kind, 'unavailable', name);
  }
  // The prepare is never capped: a 429 there is not this refusal.
  const prepared = await clientFor(recorded.status, recorded.body).preparePurchase({ a: 1 });
  assert.notEqual(prepared.kind, 'refused');
});

test('every recorded daily-limit wire file is read by a test here', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const files = fs.readdirSync(path.join(__dirname, 'fixtures', DAILY_LIMIT_WIRE)).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(files, ['create_429_agent_daily_limit_reached.json']);
});

test('agent_go_live_required on start_purchase is a definite refusal naming the developer Go-Live page', async () => {
  const backend = fakeBackend();
  const body = houseError('agent_go_live_required', 409);
  body.detail.go_live_url = 'https://developer.pivota.cc/go-live';
  body.error.details.go_live_url = 'https://developer.pivota.cc/go-live';
  backend.state.post = { status: 409, body };
  const ctx = await build({ backend });
  const { err } = await withEnv(ON, () => call(ctx, args()));
  assert.equal(err.code, 'OPERATION_NOT_ALLOWED');
  assert.equal(err.retriable, false);
  assert.deepEqual(err.detail, {
    reason: 'purchase_refused',
    refusal_code: 'agent_go_live_required',
    go_live_url: 'https://developer.pivota.cc/go-live',
  });
  assert.match(err.message, /developer\.pivota\.cc\/go-live/);
  assert.match(err.recovery, /get_order.*developer\.pivota\.cc\/go-live/);
});
