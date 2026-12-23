'use strict';

// `start_purchase` / `get_order` and AgenPas: the answer gains `agenpas_url` ONLY while AGENPAS_ENABLED is on (and
// everything the link needs is there), and is otherwise exactly the answer it was; the two tool descriptions gain one
// sentence each under the same condition and are otherwise byte-identical. Through the REAL surface, tool, clients and money
// filter, with a stubbed backend fetch and a recording catalog read (same harness as
// tests/orchestrated_purchase_tool.node.test.cjs). Placeholder merchant and product. No network.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');
const { verifyLinkToken } = require('../src/agenpas/linkToken');
const { readPreviewCard, readPreviewDescription } = require('../src/agenpas/preview');
const agenpasView = require('../src/agenpas/view');
const { createBackendPurchaseReader } = require('../src/agenpas/purchaseReader');

const SECRET = 'start-purchase-test-secret-0123456789abcdef';
const AP = 'ap_283fba3ce85c4e59bb331e54';
const PP = 'pp_aaaaaaaaaaaaaaaaaaaaaaaa';
const CARD_PAGE = 'https://pay.partner.example/bind?token=abc';
const SESSION = Object.freeze({ user_ref: 'usr_buyerFixture0001', acp_session_id: 'sess_1', agent_id: 'agent_fixture_1' });
const AUTH = () => ({ 'X-API-Key': 'ak_fixture', 'X-Agent-User-JWT': 'jwt-fixture' });

const ROW = Object.freeze({
  product_id: 'sig_fixture_0001',
  title: 'Sample Lip Gloss',
  price: 18,
  currency: 'USD',
  merchant_id: 'merch_fixture',
  platform: 'shopify',
  product_key: 'prod::merch_fixture::shopify::1001',
  external_redirect_url: 'https://merchant.example/products/sample-lip-gloss?variant=40000000000001',
  purchase_grain: 'product',
  variants: [{ variant_id: 'sig_fixture_0001', source_variant_id: '40000000000001' }],
});

let modsPromise = null;
function mods() {
  if (!modsPromise) {
    modsPromise = (async () => ({
      surface: await import('../mcp-server/src/commerceToolSurface.js'),
      executor: await import('../safety-kernel/src/protocol/canonicalExecutor.js'),
    }))();
  }
  return modsPromise;
}

function unified(railId = AP) {
  return {
    purchase_id: PP, rail: railId.startsWith('ap_') ? 'a2a' : 'reap', executor: 'rail_managed', rail_purchase_id: railId, state: 'needs_payment_method',
    rail_state: 'needs_payment_method', created_at: '2026-11-17T00:00:00Z', totals: { currency: 'USD', our_price_minor: 1800 },
    poll_after_seconds: 15,
    next_action: { type: 'open_url', kind: 'card_binding', url: CARD_PAGE, expires_at: '2026-11-17T00:30:00Z' },
    detail: { id: AP, state: 'needs_payment_method', hosted_url: CARD_PAGE },
  };
}

const RP = 'rp_0123456789abcdef01234567';

function fakeBackend(rail = 'a2a', readBody = unified) {
  return async (url, init = {}) => {
    const created = rail === 'a2a'
      ? { purchase_id: AP, rail: 'a2a', state: 'routing', rail_state: 'opened', poll_after_seconds: 5 }
      : { purchase_id: RP, status: 'resolving' };
    const r = init.method === 'POST' ? { status: 202, body: created } : { status: 200, body: readBody(rail === 'a2a' ? AP : RP) };
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  };
}

async function build({ withMinter = true, minter = createAgenpasLinkMinter(), orderRailId = AP, createRail = 'a2a', readBody = unified } = {}) {
  const m = await mods();
  const deps = { baseUrl: 'https://backend.example', fetchImpl: fakeBackend(createRail, readBody), authHeaders: AUTH };
  const executor = {
    async execute(op, params) {
      if (op === 'get_product') return { product: params.payload.product.product_id === ROW.product_id ? { ...ROW } : null };
      // The canonical executor's own mapper (it marks the answer as a rail purchase read).
      if (op === 'get_order') return m.executor.agentPurchaseOrder(params.order_id, { kind: 'accepted', purchase: readBody(orderRailId) });
      throw new Error(`unexpected op ${op}`);
    },
  };
  return m.surface.createCommerceToolSurface(executor, {
    cache: false,
    orchestratedPurchase: {
      createClient: createAgentPurchaseCreateClient(deps),
      readClient: createAgentPurchaseReadClient(deps),
      ...(withMinter ? { agenpasLink: minter } : {}),
    },
  });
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

const TOOL_ON = { ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1' };
const AGENPAS_CONFIG = { AGENPAS_LINK_SECRET: SECRET, AGENPAS_PUBLIC_BASE_URL: 'https://agenpas.example' };

function args() {
  return {
    idempotency_key: 'idem-agenpas-0001',
    merchant_id: 'merch_fixture',
    product_id: ROW.product_id,
    quantity: 1,
    expected_unit_price_minor: 1800,
    expected_currency: 'USD',
    consent_version: 'terms-fixture',
    customer_email: 'buyer@example.test',
    shipping_address: { name: 'Sam Placeholder', phone: '+15550100', address_line1: '1 Example Way', city: 'Sample City', postal_code: '00000', country: 'US' },
  };
}

test('flag off: the answer is exactly the answer without AgenPas (no agenpas_url), even with the link configured', async () => {
  const withMinter = await build();
  const without = await build({ withMinter: false });
  for (const env of [{ AGENPAS_ENABLED: undefined }, { AGENPAS_ENABLED: '0' }]) {
    await withEnv({ ...TOOL_ON, ...AGENPAS_CONFIG, ...env }, async () => {
      const a = await withMinter.callTool('start_purchase', args(), SESSION);
      const b = await without.callTool('start_purchase', args(), SESSION);
      assert.equal(Object.hasOwn(a, 'agenpas_url'), false);
      assert.deepEqual(a, b);
      assert.equal(JSON.stringify(a), JSON.stringify(b));
      assert.equal(a.order_id, PP);
      assert.equal(a.next_action.action_url, CARD_PAGE);
    });
  }
});

test('flag on: an additive agenpas_url for the answered purchase, minted for the verified caller', async () => {
  const surface = await build();
  const without = await build({ withMinter: false });
  await withEnv({ ...TOOL_ON, ...AGENPAS_CONFIG, AGENPAS_ENABLED: '1' }, async () => {
    const a = await surface.callTool('start_purchase', args(), SESSION);
    const b = await without.callTool('start_purchase', args(), SESSION);
    const { agenpas_url: url, ...rest } = a;
    assert.deepEqual(rest, b, 'nothing else changes');
    const u = new URL(url);
    assert.equal(u.origin, 'https://agenpas.example');
    assert.equal(u.pathname, `/agenpaz/p/${PP}`);
    assert.equal(u.search, '');
    const verdict = verifyLinkToken(new URLSearchParams(u.hash.slice(1)).get('t'), { purchaseId: PP, aud: 'https://agenpas.example', secret: SECRET });
    assert.equal(verdict.ok, true);
    assert.equal(verdict.claims.agentId, SESSION.agent_id);
    assert.equal(verdict.claims.userRef, SESSION.user_ref);
  });
});

test('flag on but no secret, no base URL, or no verified agent id: no agenpas_url', async () => {
  const surface = await build();
  for (const [env, session] of [
    [{ AGENPAS_LINK_SECRET: undefined }, SESSION],
    [{ AGENPAS_PUBLIC_BASE_URL: undefined }, SESSION],
    [{}, { user_ref: SESSION.user_ref, acp_session_id: SESSION.acp_session_id }],
  ]) {
    await withEnv({ ...TOOL_ON, ...AGENPAS_CONFIG, AGENPAS_ENABLED: '1', ...env }, async () => {
      const a = await surface.callTool('start_purchase', args(), session);
      assert.equal(Object.hasOwn(a, 'agenpas_url'), false, JSON.stringify(env));
    });
  }
});

// ---- get_order -------------------------------------------------------------------------------------------------

const ON_ALL = { ...TOOL_ON, ...AGENPAS_CONFIG, AGENPAS_ENABLED: '1' };

test('get_order of an A2A purchase: a FRESH agenpas_url while on (a new token each call), nothing while off', async () => {
  const surface = await build();
  const without = await build({ withMinter: false });
  await withEnv(ON_ALL, async () => {
    const a = await surface.callTool('get_order', { order_id: PP }, SESSION);
    const b = await surface.callTool('get_order', { order_id: PP }, SESSION);
    const base = await without.callTool('get_order', { order_id: PP }, SESSION);
    const { agenpas_url: url, ...rest } = a;
    assert.deepEqual(rest, base, 'nothing else changes');
    assert.notEqual(url, b.agenpas_url, 'each read mints a fresh link');
    const u = new URL(url);
    assert.equal(u.pathname, `/agenpaz/p/${PP}`);
    assert.equal(u.search, '');
    const verdict = verifyLinkToken(new URLSearchParams(u.hash.slice(1)).get('t'), { purchaseId: PP, aud: 'https://agenpas.example', secret: SECRET });
    assert.equal(verdict.ok, true);
    assert.equal(verdict.claims.agentId, SESSION.agent_id);
    assert.equal(verdict.claims.userRef, SESSION.user_ref);
  });
  for (const env of [{ AGENPAS_ENABLED: undefined }, { AGENPAS_LINK_SECRET: undefined }, { AGENPAS_PUBLIC_BASE_URL: undefined }]) {
    await withEnv({ ...ON_ALL, ...env }, async () => {
      const a = await surface.callTool('get_order', { order_id: PP }, SESSION);
      const base = await without.callTool('get_order', { order_id: PP }, SESSION);
      assert.equal(Object.hasOwn(a, 'agenpas_url'), false, JSON.stringify(env));
      assert.equal(JSON.stringify(a), JSON.stringify(base));
    });
  }
});

test('get_order: no agenpas_url for a purchase on another rail, or without a verified agent id', async () => {
  const reap = await build({ orderRailId: 'rp_0123456789abcdef01234567' });
  const a2a = await build();
  await withEnv(ON_ALL, async () => {
    assert.equal(Object.hasOwn(await reap.callTool('get_order', { order_id: PP }, SESSION), 'agenpas_url'), false);
    const noAgent = { user_ref: SESSION.user_ref, acp_session_id: SESSION.acp_session_id };
    assert.equal(Object.hasOwn(await a2a.callTool('get_order', { order_id: PP }, noAgent), 'agenpas_url'), false);
  });
});

// The link on get_order is native-door only BY CONSTRUCTION: the UCP vocabulary has no get_order, so the surface has
// no dialect check of its own there (commerceToolSurface.js). This is the tripwire: if a UCP get_order (or any UCP
// tool that reaches the get_order op) ever appears, this fails, and whoever adds it must decide about AgenPas links.
test('the UCP dialect has no get_order: a UCP get_order call is refused by name, and no UCP tool reaches that op', async () => {
  const m = await mods();
  const kernel = await import('../safety-kernel/src/protocol/canonicalContract.js');
  const a2a = await build();
  await withEnv(ON_ALL, async () => {
    await assert.rejects(a2a.callTool('get_order', { order_id: PP }, SESSION, { dialect: 'ucp' }),
      (err) => err.name === 'UnknownToolError' && /get_order/.test(err.message));
    assert.equal(m.surface.ucpDialectSurface(a2a).tools.some((t) => t.name === 'get_order'), false);
  });
  assert.deepEqual(kernel.UCP_DIALECT_OPERATIONS.filter((op) => op.id === 'get_order' || op.ucpTool === 'get_order'), []);
});

test('the get_order sentence needs the order read too (AGENT_PURCHASE_ORDER_READ_ENABLED); start_purchase\'s does not change', async () => {
  const m = await mods();
  const surface = await build();
  const without = await build({ withMinter: false });
  await withEnv({ ...AGENPAS_CONFIG, AGENPAS_ENABLED: '1', ORCHESTRATED_PURCHASE_TOOL_ENABLED: undefined, AGENT_PURCHASE_ORDER_READ_ENABLED: undefined }, async () => {
    const go = surface.tools.find((t) => t.name === 'get_order');
    assert.equal(go.description, without.tools.find((t) => t.name === 'get_order').description);
    assert.equal(go.description.includes(m.surface.agenpasGetOrderSentence(30)), false);
  });
  await withEnv({ ...AGENPAS_CONFIG, AGENPAS_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1' }, async () => {
    assert.ok(surface.tools.find((t) => t.name === 'get_order').description.endsWith(m.surface.agenpasGetOrderSentence(30)));
  });
});

// ---- tool descriptions -----------------------------------------------------------------------------------------

test('descriptions: byte-identical while links are not minted; one sentence each on start_purchase and get_order while they are', async () => {
  const m = await mods();
  const surface = await build();
  const without = await build({ withMinter: false });
  const describe = (s) => JSON.stringify(s.tools);
  for (const env of [{ AGENPAS_ENABLED: undefined }, { AGENPAS_ENABLED: '0' }, { AGENPAS_LINK_SECRET: undefined }, { AGENPAS_PUBLIC_BASE_URL: undefined }]) {
    await withEnv({ ...ON_ALL, ...env }, async () => {
      assert.equal(describe(surface), describe(without), JSON.stringify(env));
      assert.equal(describe(surface).includes('agenpas'), false);
    });
  }
  await withEnv(ON_ALL, async () => {
    const off = without.tools;
    const on = surface.tools;
    assert.equal(on.length, off.length);
    for (let i = 0; i < on.length; i += 1) {
      const expected = on[i].name === 'start_purchase' ? `${off[i].description} ${m.surface.agenpasStartPurchaseSentence(30)}`
        : on[i].name === 'get_order' ? `${off[i].description} ${m.surface.agenpasGetOrderSentence(30)}`
          : off[i].description;
      assert.equal(on[i].description, expected, on[i].name);
      assert.deepEqual({ ...on[i], description: null }, { ...off[i], description: null });
    }
    assert.ok(on.some((t) => t.name === 'start_purchase'));
    assert.ok(on.some((t) => t.name === 'get_order'));
  });
});

test('start_purchase on another rail: no agenpas_url, even with links on (AgenPas serves the A2A rail only)', async () => {
  const reap = await build({ createRail: 'reap' });
  const without = await build({ createRail: 'reap', withMinter: false });
  await withEnv(ON_ALL, async () => {
    const a = await reap.callTool('start_purchase', args(), SESSION);
    assert.equal(a.order_id, PP);
    assert.equal(Object.hasOwn(a, 'rail_purchase_id'), false);
    assert.equal(Object.hasOwn(a, 'agenpas_url'), false);
    assert.equal(JSON.stringify(a), JSON.stringify(await without.callTool('start_purchase', args(), SESSION)));
  });
});

test('start_purchase whose read-back is pending still gets the link for an A2A purchase (the ap_ id)', async () => {
  const m = await mods();
  const deps = {
    baseUrl: 'https://backend.example', authHeaders: AUTH,
    fetchImpl: async (url, init = {}) => (init.method === 'POST'
      ? { status: 202, text: async () => JSON.stringify({ purchase_id: AP, rail: 'a2a', state: 'routing', rail_state: 'opened' }) }
      : { status: 503, text: async () => '{}' }),
  };
  const surface = m.surface.createCommerceToolSurface({
    async execute(op, params) { return { product: params.payload.product.product_id === ROW.product_id ? { ...ROW } : null }; },
  }, { cache: false, orchestratedPurchase: {
    createClient: createAgentPurchaseCreateClient(deps), readClient: createAgentPurchaseReadClient(deps), agenpasLink: createAgenpasLinkMinter(),
  } });
  await withEnv(ON_ALL, async () => {
    const a = await surface.callTool('start_purchase', args(), SESSION);
    assert.equal(a.read_pending, true);
    assert.equal(new URL(a.agenpas_url).pathname, `/agenpaz/p/${AP}`);
  });
});

test('descriptions follow the configured link lifetime', async () => {
  const surface = await build();
  await withEnv({ ...ON_ALL, AGENPAS_LINK_TTL_SECONDS: '600' }, async () => {
    const sp = surface.tools.find((t) => t.name === 'start_purchase').description;
    const go = surface.tools.find((t) => t.name === 'get_order').description;
    assert.match(sp, /works for 10 minutes\. In a mobile app, open this link in an in-app browser tab .*or in the phone's default browser; never in an iframe or an embedded WebView, where passkeys may not load\.$/);
    assert.match(go, /valid 10 minutes/);
    assert.equal(/30 minutes/.test(sp + go), false);
  });
});

// ---- the Reap rail behind AgenPas and the consent gate (AGENPAS_RAILS, AGENPAS_CONSENT_ENABLED) -------------------

const GATED_DEADLINE = '2099-01-01T00:20:00.000Z';
// The backend's gated body: no hosted URL anywhere, `next_action` = {kind, expires_at, consent_required: true}.
function gated(railId) {
  const body = unified(railId);
  body.next_action = { kind: 'card_binding', expires_at: GATED_DEADLINE, consent_required: true };
  body.detail = { id: railId, state: 'needs_payment_method', buyer_step: { kind: 'card_binding', expires_at: GATED_DEADLINE, consent_required: true } };
  return body;
}
const REAP_ON = { ...ON_ALL, AGENPAS_RAILS: 'a2a,reap', AGENPAS_CONSENT_ENABLED: '1' };

test('start_purchase and get_order scope preview quotes to their earliest deadline and keep completed totals', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2099-01-01T00:00:00Z'));
  const early = '2099-01-01T00:04:00.125Z';
  const summary = { merchant: 'checkout.example', quantity: 2 };
  const charged = { ...summary, totalMinor: 4123, currency: 'USD' };
  const quote = (deadline) => ({ ...summary, totalMinor: 4600, currency: 'USD', quoteExpiresAtMs: Date.parse(deadline) });
  const realMinter = createAgenpasLinkMinter();
  const calls = [];
  const minter = {
    ...realMinter,
    mint(input) { calls.push(input); return realMinter.mint(input); },
    mintLink(input) { calls.push(input); return realMinter.mintLink(input); },
  };
  const approving = 'awaiting_buyer_authorization';
  const noPrice = { our_price_minor: 1800 };
  const quoted = { our_price_minor: 1800, quoted_total_minor: 4600 };
  const done = { ...quoted, final_total_minor: 4123 };
  const allowance = { ...quoted, ceiling_source: 'allowance_v1' };
  const approval = (deadline) => ({ kind: 'approval', expires_at: deadline, consent_required: true });
  for (const [railId, state, totals, detail, expected, nextAction] of [
    [AP, 'routing', noPrice, {}, summary],
    [AP, approving, allowance, {}, summary],
    [AP, approving, quoted, {}, summary],
    [AP, 'completed', done, {}, charged],
    [RP, 'locking', quoted, {}, summary],
    [RP, 'placing', done, {}, summary],
    // No quote expiry from Reap: the backend's approval_deadline and step deadlines are then the hosted page's
    // lifetime (pivota-backend routes/agent_commerce_reap.py approval_deadline), which outlives the quote. No price.
    [RP, approving, quoted, {}, summary],
    [RP, approving, quoted, { approval_deadline: early }, summary],
    [RP, approving, quoted, { reap_quote_expires_at: null, approval_deadline: GATED_DEADLINE, hosted_url_expires_at: GATED_DEADLINE }, summary],
    [RP, approving, quoted, { approval_deadline: GATED_DEADLINE, hosted_url_expires_at: early }, summary],
    [RP, approving, quoted, { buyer_step: null, hosted_url_expires_at: early }, summary, approval(null)],
    // With a quote expiry, the earliest of it and every other deadline.
    [RP, approving, quoted, { reap_quote_expires_at: early }, quote(early)],
    [RP, approving, quoted, { approval_deadline: GATED_DEADLINE, reap_quote_expires_at: early }, quote(early)],
    [RP, approving, quoted, { reap_quote_expires_at: GATED_DEADLINE, approval_deadline: early }, quote(early)],
    [RP, approving, quoted, { reap_quote_expires_at: GATED_DEADLINE, hosted_url_expires_at: early }, quote(early)],
    [RP, approving, quoted, { reap_quote_expires_at: GATED_DEADLINE, buyer_step: approval(early) }, quote(early)],
    [RP, approving, quoted, { reap_quote_expires_at: GATED_DEADLINE }, quote(early), approval(early)],
    [RP, approving, quoted, { approval_deadline: GATED_DEADLINE, reap_quote_expires_at: 'unreadable' }, summary],
    [RP, approving, quoted, { reap_quote_expires_at: '2000-01-01T00:00:00Z' }, summary],
    [RP, approving, quoted, { reap_quote_expires_at: GATED_DEADLINE, approval_deadline: '2000-01-01T00:00:00Z' }, summary],
    // A live quote expiry never lets Pivota's spending allowance, or a state past approval, supply the price.
    [RP, approving, allowance, { reap_quote_expires_at: GATED_DEADLINE }, summary],
    [AP, approving, allowance, { reap_quote_expires_at: GATED_DEADLINE }, summary],
    [RP, 'locking', quoted, { reap_quote_expires_at: GATED_DEADLINE }, summary],
    [RP, 'placing', quoted, { reap_quote_expires_at: GATED_DEADLINE }, summary],
    [RP, 'completed', done, { approval_deadline: early }, charged],
    [RP, 'failed', done, {}, summary],
    [RP, 'completed', done, { currency: 'JPY' }, summary],
    [RP, 'completed', done, { merchant_domain: 'buyer@example.com' }, undefined],
  ]) {
    const readBody = (id) => {
      const body = gated(id);
      if (state === approving) {
        body.next_action = nextAction || approval(GATED_DEADLINE);
        body.detail.buyer_step = approval(GATED_DEADLINE);
      }
      return { ...body, state, totals: { currency: 'USD', ...totals }, detail: {
        ...body.detail, merchant_domain: 'checkout.example', quantity: 2, currency: 'USD',
        merchant_display_name: 'Unverified text', buyer_email: 'private@example.org', ...detail,
      } };
    };
    const surface = await build({ minter, createRail: railId === AP ? 'a2a' : 'reap', orderRailId: railId, readBody });
    for (const [tool, params] of [['start_purchase', args()], ['get_order', { order_id: PP }]]) {
      calls.length = 0;
      const result = await withEnv({ ...REAP_ON, AGENPAS_LINK_TTL_SECONDS: '1800' }, () => surface.callTool(tool, params, SESSION));
      assert.ok(result.agenpas_url);
      // The card's step is the screen the page draws. These approval bodies carry the consent marker and no consent
      // block, so the page says "not available right now": the general card (agenpas_cards covers every card).
      const step = state === 'completed' ? 'done' : 'review';
      assert.deepEqual(calls, [{
        purchaseId: PP, agentId: SESSION.agent_id, userRef: SESSION.user_ref,
        ...(expected ? { preview: { ...expected, step } } : {}),
      }], `${tool} ${railId} ${state}`);
      const url = new URL(result.agenpas_url);
      const token = url.searchParams.get('preview');
      const read = (now) => readPreviewDescription({ token, purchaseId: PP, aud: url.origin, secret: SECRET, now });
      if (expected?.quoteExpiresAtMs) {
        assert.equal(read(expected.quoteExpiresAtMs - 1), 'checkout.example · 2 items · $46.00');
        assert.equal(read(expected.quoteExpiresAtMs), 'checkout.example · 2 items');
      } else if (expected === charged) {
        assert.equal(read(Date.parse(early) + 1), 'checkout.example · 2 items · $41.23');
      } else {
        assert.equal(read(Date.now()), expected ? 'checkout.example · 2 items' : null);
      }
    }
  }
});

test('the posted link\'s card names the step the buyer opens on: add a card, approve, then the placed order', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-17T00:00:00Z'));
  const approval = { type: 'open_url', kind: 'approval', url: 'https://pay.partner.example/approve?token=abc', expires_at: '2026-11-17T00:30:00Z' };
  const bodies = {
    'add-card': (id) => ({ ...unified(id), detail: { ...unified(id).detail, merchant_domain: 'checkout.example', quantity: 1 } }),
    approve: (id) => ({ ...unified(id), state: 'awaiting_buyer_authorization', rail_state: 'awaiting_buyer_authorization', next_action: approval,
      detail: { id, state: 'awaiting_buyer_authorization', merchant_domain: 'checkout.example', quantity: 1 } }),
    done: (id) => ({ ...unified(id), state: 'completed', rail_state: 'completed', next_action: null, poll_after_seconds: null,
      totals: { currency: 'USD', our_price_minor: 1800, final_total_minor: 2297 },
      detail: { id, state: 'completed', merchant_domain: 'checkout.example', quantity: 1, currency: 'USD' } }),
  };
  for (const [step, readBody] of Object.entries(bodies)) {
    const surface = await build({ readBody });
    for (const [tool, params] of [['start_purchase', args()], ['get_order', { order_id: PP }]]) {
      const result = await withEnv({ ...ON_ALL, AGENPAS_HOSTED_HOSTS: 'pay.partner.example' }, () => surface.callTool(tool, params, SESSION));
      const url = new URL(result.agenpas_url);
      const card = readPreviewCard({ token: url.searchParams.get('preview'), purchaseId: PP, aud: url.origin, secret: SECRET });
      assert.deepEqual(card, { summary: step === 'done' ? 'checkout.example · 1 item · $22.97' : 'checkout.example · 1 item', step }, `${tool} ${step}`);
    }
  }
});

test('a preview that cannot be built never blocks the buyer link: start_purchase and get_order answer with a plain link', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2099-01-01T00:00:00Z'));
  const readBody = (id) => {
    const body = gated(id);
    body.next_action = { kind: 'approval', expires_at: GATED_DEADLINE, consent_required: true };
    return { ...body, state: 'awaiting_buyer_authorization', totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 4600 },
      detail: { ...body.detail, merchant_domain: 'checkout.example', quantity: 2, currency: 'USD', reap_quote_expires_at: GATED_DEADLINE,
        buyer_step: { kind: 'approval', expires_at: GATED_DEADLINE, consent_required: true } } };
  };
  const surface = await build({ createRail: 'reap', orderRailId: RP, readBody });
  t.mock.method(agenpasView, 'projectPurchaseView', () => { throw new Error('projector failed'); });
  for (const [tool, params] of [['start_purchase', args()], ['get_order', { order_id: PP }]]) {
    const result = await withEnv({ ...REAP_ON, AGENPAS_LINK_TTL_SECONDS: '1800' }, () => surface.callTool(tool, params, SESSION));
    assert.ok(result.agenpas_url, tool);
    const url = new URL(result.agenpas_url);
    assert.equal(url.search, '', `${tool}: no preview`);
    const token = new URLSearchParams(url.hash.slice(1)).get('t');
    assert.equal(verifyLinkToken(token, { purchaseId: PP, aud: url.origin, secret: SECRET, now: Date.now() }).ok, true, tool);
  }
  assert.ok(agenpasView.projectPurchaseView.mock.calls.length >= 2, 'the throwing projector was reached');
});

test('AGENPAS_RAILS=a2a,reap WITHOUT AGENPAS_CONSENT_ENABLED: no Reap link (start_purchase and get_order byte-identical)', async () => {
  const reapCreate = await build({ createRail: 'reap' });
  const reapCreateWithout = await build({ createRail: 'reap', withMinter: false });
  const reapOrder = await build({ orderRailId: RP });
  const reapOrderWithout = await build({ orderRailId: RP, withMinter: false });
  for (const env of [{ AGENPAS_RAILS: 'a2a,reap' }, { AGENPAS_RAILS: 'reap' }, { AGENPAS_RAILS: 'a2a,reap', AGENPAS_CONSENT_ENABLED: '0' }]) {
    await withEnv({ ...ON_ALL, ...env }, async () => {
      const a = await reapCreate.callTool('start_purchase', args(), SESSION);
      assert.equal(Object.hasOwn(a, 'agenpas_url'), false, JSON.stringify(env));
      assert.equal(JSON.stringify(a), JSON.stringify(await reapCreateWithout.callTool('start_purchase', args(), SESSION)));
      const o = await reapOrder.callTool('get_order', { order_id: PP }, SESSION);
      assert.equal(Object.hasOwn(o, 'agenpas_url'), false);
      assert.equal(JSON.stringify(o), JSON.stringify(await reapOrderWithout.callTool('get_order', { order_id: PP }, SESSION)));
    });
  }
});

test('gateway on (consent + rails a2a,reap), backend gate OFF: a Reap answer is exactly today\'s answer (no link to a dead page)', async () => {
  const reapCreate = await build({ createRail: 'reap' });
  const reapCreateWithout = await build({ createRail: 'reap', withMinter: false });
  const reapOrder = await build({ orderRailId: RP });
  const reapOrderWithout = await build({ orderRailId: RP, withMinter: false });
  await withEnv(REAP_ON, async () => {
    const a = await reapCreate.callTool('start_purchase', args(), SESSION);
    assert.equal(Object.hasOwn(a, 'agenpas_url'), false);
    assert.equal(JSON.stringify(a), JSON.stringify(await reapCreateWithout.callTool('start_purchase', args(), SESSION)));
    const o = await reapOrder.callTool('get_order', { order_id: PP }, SESSION);
    assert.equal(Object.hasOwn(o, 'agenpas_url'), false);
    assert.equal(o.next_action.action_url, CARD_PAGE);
    assert.equal(JSON.stringify(o), JSON.stringify(await reapOrderWithout.callTool('get_order', { order_id: PP }, SESSION)));
  });
});

test('AGENPAS_RAILS=a2a,reap with consent on: a Reap purchase gets its link when gated, or when its consent block says satisfied', async () => {
  const gatedCreate = await build({ createRail: 'reap', readBody: gated });
  const satisfied = (id) => ({ ...unified(id), consent: { required: true, satisfied: true, step: 'card_binding' } });
  const satisfiedOrder = await build({ orderRailId: RP, readBody: satisfied });
  await withEnv(REAP_ON, async () => {
    const a = await gatedCreate.callTool('start_purchase', args(), SESSION);
    assert.equal(new URL(a.agenpas_url).pathname, `/agenpaz/p/${PP}`);
    const o = await satisfiedOrder.callTool('get_order', { order_id: PP }, SESSION);
    const verdict = verifyLinkToken(new URLSearchParams(new URL(o.agenpas_url).hash.slice(1)).get('t'), { purchaseId: PP, aud: 'https://agenpas.example', secret: SECRET });
    assert.equal(verdict.ok, true);
    // Consent given: the backend's page is the handoff, untouched.
    assert.equal(o.next_action.action_url, CARD_PAGE);
  });
  // The A2A rail is still served under the list; and a list without a2a serves no A2A purchase.
  const a2a = await build();
  await withEnv(REAP_ON, async () => assert.ok((await a2a.callTool('get_order', { order_id: PP }, SESSION)).agenpas_url));
  await withEnv({ ...REAP_ON, AGENPAS_RAILS: 'reap' }, async () => {
    assert.equal(Object.hasOwn(await a2a.callTool('get_order', { order_id: PP }, SESSION), 'agenpas_url'), false);
  });
});

// P3-5: only `satisfied === true` opens the link on an ungated Reap answer. Anything else (false, missing, a truthy
// non-boolean) is today's answer exactly: no agenpas_url, byte-identical to the answer without the minter.
test('AGENPAS_RAILS=a2a,reap with consent on: an ungated Reap answer whose consent block is NOT satisfied gets no link', async () => {
  const withBlock = (block, where) => (id) => {
    const b = unified(id);
    if (where === 'detail') b.detail = { ...b.detail, consent: block };
    else b.consent = block;
    return b;
  };
  const blocks = [
    ['satisfied: false', { required: true, satisfied: false, step: 'card_binding' }],
    ['satisfied missing', { required: true, step: 'card_binding' }],
    ['satisfied: "true" (a string)', { required: true, satisfied: 'true', step: 'card_binding' }],
    ['satisfied: 1', { required: true, satisfied: 1, step: 'card_binding' }],
  ];
  for (const where of ['top', 'detail']) {
    for (const [label, block] of blocks) {
      const readBody = withBlock(block, where);
      const order = await build({ orderRailId: RP, readBody });
      const orderWithout = await build({ orderRailId: RP, readBody, withMinter: false });
      const create = await build({ createRail: 'reap', readBody });
      const createWithout = await build({ createRail: 'reap', readBody, withMinter: false });
      await withEnv(REAP_ON, async () => {
        const o = await order.callTool('get_order', { order_id: PP }, SESSION);
        assert.equal(Object.hasOwn(o, 'agenpas_url'), false, `${where} ${label}: get_order`);
        assert.equal(o.next_action.action_url, CARD_PAGE, `${where} ${label}: the backend's page stays the handoff`);
        assert.equal(JSON.stringify(o), JSON.stringify(await orderWithout.callTool('get_order', { order_id: PP }, SESSION)), `${where} ${label}`);
        const a = await create.callTool('start_purchase', args(), SESSION);
        assert.equal(Object.hasOwn(a, 'agenpas_url'), false, `${where} ${label}: start_purchase`);
        assert.equal(JSON.stringify(a), JSON.stringify(await createWithout.callTool('start_purchase', args(), SESSION)), `${where} ${label}`);
      });
    }
  }
  // Control: the same ungated answer with a satisfied block in `detail` does get the link.
  const detailSatisfied = await build({ orderRailId: RP, readBody: withBlock({ required: true, satisfied: true, step: 'card_binding' }, 'detail') });
  await withEnv(REAP_ON, async () => assert.ok((await detailSatisfied.callTool('get_order', { order_id: PP }, SESSION)).agenpas_url));
});

test('consent-gated next_action (consent on): the buyer\'s link is ALSO the handoff, expiring at the earlier of the step and the link', async () => {
  for (const railId of [RP, AP]) {
    const surface = await build({ orderRailId: railId, readBody: gated });
    await withEnv(REAP_ON, async () => {
      const o = await surface.callTool('get_order', { order_id: PP }, SESSION);
      assert.equal(o.next_action.consent_required, true);
      assert.equal(o.next_action.action_url, o.agenpas_url, railId);
      const linkExp = JSON.parse(Buffer.from(new URLSearchParams(new URL(o.agenpas_url).hash.slice(1)).get('t').split('.')[1], 'base64url')).exp;
      assert.equal(o.next_action.expires_at, new Date(Math.min(Date.parse(GATED_DEADLINE), linkExp * 1000)).toISOString());
      assert.equal(JSON.stringify(o).includes('pay.partner.example'), false, 'no partner URL anywhere');
    });
  }
  // A step whose deadline is EARLIER than the link keeps its own deadline.
  const soon = new Date(Date.now() + 60_000).toISOString();
  const early = await build({ orderRailId: RP, readBody: (id) => { const b = gated(id); b.next_action.expires_at = soon; return b; } });
  await withEnv(REAP_ON, async () => {
    assert.equal((await early.callTool('get_order', { order_id: PP }, SESSION)).next_action.expires_at, new Date(Date.parse(soon)).toISOString());
  });
});

// The A2A address step behind the terms (the owner's decision, 11-20): the backend's gated body names the step and no
// field list; the agent's way to the buyer is the AgenPas link, exactly as for the card and approval steps.
function gatedShipping(railId) {
  const body = unified(railId);
  body.state = 'routing';
  body.rail_state = 'opened';
  body.next_action = { kind: 'shipping_address', consent_required: true, expires_at: GATED_DEADLINE };
  body.detail = { id: railId, state: 'opened', buyer_step: { kind: 'shipping_address', expires_at: GATED_DEADLINE, consent_required: true } };
  return body;
}

test('a consent-gated shipping-address step (A2A) carries agenpas_url, also as next_action.action_url, like the other gated steps', async () => {
  const surface = await build({ readBody: gatedShipping });
  await withEnv(REAP_ON, async () => {
    for (const o of [await surface.callTool('get_order', { order_id: PP }, SESSION), await surface.callTool('start_purchase', args(), SESSION)]) {
      assert.equal(o.next_action.kind, 'shipping_address');
      assert.equal(o.next_action.consent_required, true);
      assert.equal(Object.hasOwn(o.next_action, 'fields_missing'), false);
      assert.equal(typeof o.agenpas_url, 'string');
      assert.equal(o.next_action.action_url, o.agenpas_url);
      const linkExp = JSON.parse(Buffer.from(new URLSearchParams(new URL(o.agenpas_url).hash.slice(1)).get('t').split('.')[1], 'base64url')).exp;
      assert.equal(o.next_action.expires_at, new Date(Math.min(Date.parse(GATED_DEADLINE), linkExp * 1000)).toISOString());
    }
  });
  // Consent off: the additive agenpas_url only (A2A, as before); no handoff member is added.
  const without = await build({ readBody: gatedShipping, withMinter: false });
  await withEnv(ON_ALL, async () => {
    const o = await surface.callTool('get_order', { order_id: PP }, SESSION);
    assert.equal(typeof o.agenpas_url, 'string');
    assert.equal(Object.hasOwn(o.next_action, 'action_url'), false);
    const { agenpas_url: _url, ...rest } = o;
    assert.deepEqual(rest, await without.callTool('get_order', { order_id: PP }, SESSION));
  });
});

test('consent-gated next_action with consent OFF: the answer is exactly the answer without AgenPas consent (no handoff added)', async () => {
  const surface = await build({ readBody: gated });
  const without = await build({ readBody: gated, withMinter: false });
  for (const env of [{}, { AGENPAS_CONSENT_ENABLED: '0' }]) {
    await withEnv({ ...ON_ALL, ...env }, async () => {
      const o = await surface.callTool('get_order', { order_id: PP }, SESSION);
      assert.equal(Object.hasOwn(o.next_action, 'action_url'), false);
      const { agenpas_url: _url, ...rest } = o;
      assert.deepEqual(rest, await without.callTool('get_order', { order_id: PP }, SESSION));
    });
  }
});

test('descriptions: the consent sentence ONLY with AGENPAS_CONSENT_ENABLED on; AGENPAS_RAILS alone changes nothing', async () => {
  const m = await mods();
  const surface = await build();
  const describe = (s) => JSON.stringify(s.tools);
  let baseline;
  await withEnv(ON_ALL, async () => { baseline = describe(surface); });
  for (const env of [{ AGENPAS_RAILS: 'a2a,reap' }, { AGENPAS_CONSENT_ENABLED: '0', AGENPAS_RAILS: 'reap' }]) {
    await withEnv({ ...ON_ALL, ...env }, async () => assert.equal(describe(surface), baseline, JSON.stringify(env)));
  }
  await withEnv({ ...REAP_ON }, async () => {
    const sp = surface.tools.find((t) => t.name === 'start_purchase').description;
    const go = surface.tools.find((t) => t.name === 'get_order').description;
    assert.ok(sp.endsWith(`${m.surface.agenpasStartPurchaseSentence(30)} ${m.surface.AGENPAS_CONSENT_SENTENCE}`));
    assert.ok(go.endsWith(`${m.surface.agenpasGetOrderSentence(30)} ${m.surface.AGENPAS_CONSENT_SENTENCE}`));
  });
  // Links not minted: no sentence at all, consent on or not.
  await withEnv({ ...REAP_ON, AGENPAS_ENABLED: undefined }, async () => assert.equal(describe(surface).includes('consent_required'), false));
});

test('descriptions: the buyer\'s cancel is one sentence on get_order, ONLY with AGENPAS_BUYER_CANCEL_ENABLED on and links for A2A', async () => {
  const m = await mods();
  const surface = await build();
  const describe = () => JSON.stringify(surface.tools);
  let baseline;
  await withEnv(ON_ALL, async () => { baseline = describe(); });
  await withEnv({ ...ON_ALL, AGENPAS_BUYER_CANCEL_ENABLED: '0' }, async () => assert.equal(describe(), baseline));
  await withEnv({ ...ON_ALL, AGENPAS_BUYER_CANCEL_ENABLED: '1' }, async () => {
    assert.ok(surface.tools.find((t) => t.name === 'get_order').description
      .endsWith(`${m.surface.agenpasGetOrderSentence(30)} ${m.surface.AGENPAS_BUYER_CANCEL_SENTENCE}`));
    assert.equal(describe().split(' ' + m.surface.AGENPAS_BUYER_CANCEL_SENTENCE).join(''), baseline); // nothing else changed
  });
  await withEnv({ ...ON_ALL, AGENPAS_BUYER_CANCEL_ENABLED: '1', AGENPAS_ENABLED: undefined },
    async () => assert.equal(describe().includes('buyer_cancelled'), false));
});

// The proof AGENPAS_BUYER_CANCEL_SENTENCE names in safety-kernel/test/noEffectWordsGated.test.js ("nothing was ordered or
// charged"): the code the sentence is about is the backend's own answer, passed on by get_order and shown by the page. This
// repo never writes it: not for a refused, busy, lost or failed cancel, nor for a purchase that went on or ended otherwise.
test('buyer_cancelled is said only when the backend answered that the cancel won: get_order and the page never say it otherwise', async () => {
  const says = (value) => /buyer_cancelled|you cancelled/i.test(JSON.stringify(value));
  const purchase = (state, code) => ({ ...unified(), state, rail_state: state, next_action: null, poll_after_seconds: null,
    detail: { id: AP, state, product_name: 'Sample Lip Gloss', ...(code ? { last_error_code: code } : {}) } });
  const won = purchase('expired', 'buyer_cancelled');
  const others = [
    ...['routing', 'needs_payment_method', 'locking', 'awaiting_buyer_authorization', 'placing', 'completed', 'failed', 'refused', 'expired'].map((state) => purchase(state)),
    purchase('expired', 'authorization_expired'), purchase('refused', 'vic_authorization_declined'), purchase('placing', 'money_result_seen'),
  ];

  // get_order and the page, each on what the backend answered to a read.
  await withEnv({ ...ON_ALL, AGENPAS_BUYER_CANCEL_ENABLED: '1' }, async () => {
    for (const body of [won, ...others]) {
      const label = `${body.state} ${body.detail.last_error_code}`;
      const answer = await (await build({ readBody: () => body })).callTool('get_order', { order_id: PP }, SESSION);
      assert.ok(JSON.stringify(answer).includes(PP) && answer.state === body.state, `${label}: ${JSON.stringify(answer)}`);
      assert.equal(says(answer), body === won, label);
      assert.equal(says(agenpasView.projectPurchaseView(body, { purchaseId: PP, now: Date.now(), buyerCancel: true })), body === won, label);
    }
  });

  // The page's cancel, on what the backend answered to the cancel itself (null: no answer came back).
  const claims = { purchaseId: AP, agentId: SESSION.agent_id, userRef: SESSION.user_ref };
  for (const [status, body] of [[200, won], ...others.map((b) => [200, b]), [409, { detail: { error: 'purchase_busy' } }],
    [409, { detail: { error: 'cancel_too_late' } }], [409, { detail: { error: 'cancel_unavailable' } }], [404, {}], [500, {}], [503, {}], [null, null]]) {
    const reader = createBackendPurchaseReader({ baseUrl: 'https://backend.example', internalKey: () => 'k', fetchImpl: async () => {
      if (status === null) throw new Error('socket hang up');
      return { status, text: async () => JSON.stringify(body) };
    } });
    const answer = await reader.cancelPurchase(claims);
    assert.equal(answer.kind === 'accepted', status === 200, `${status} ${JSON.stringify(answer)}`);
    assert.equal(says(answer), body === won, `${status} ${JSON.stringify(body)}`);
  }
});

test('consent_required WITH a handoff URL of its own (consent already given) is not gated: the backend\'s page stays the handoff', async () => {
  const consented = (id) => { const b = unified(id); b.next_action = { ...b.next_action, consent_required: true }; return b; };
  const surface = await build({ orderRailId: RP, readBody: consented });
  await withEnv(REAP_ON, async () => {
    const o = await surface.callTool('get_order', { order_id: PP }, SESSION);
    assert.equal(o.next_action.action_url, CARD_PAGE);
    assert.notEqual(o.next_action.action_url, o.agenpas_url);
    assert.equal(o.next_action.expires_at, '2026-11-17T00:30:00Z', 'its own deadline, untouched');
  });
});

test('the consent sentence: only with consent on AND a rail served; it names agenpas_url, and what a gated answer without it means', async () => {
  const m = await mods();
  // A Reap rail NOT served (rails a2a): a gated Reap answer carries neither link, which is exactly what the sentence says.
  const reapGated = await build({ orderRailId: RP, readBody: gated });
  await withEnv({ ...REAP_ON, AGENPAS_RAILS: 'a2a' }, async () => {
    const o = await reapGated.callTool('get_order', { order_id: PP }, SESSION);
    assert.equal(Object.hasOwn(o, 'agenpas_url'), false);
    assert.equal(Object.hasOwn(o.next_action, 'action_url'), false);
    assert.match(m.surface.AGENPAS_CONSENT_SENTENCE, /If the answer carries neither, the step is not available yet/);
    assert.ok(reapGated.tools.find((t) => t.name === 'start_purchase').description.endsWith(m.surface.AGENPAS_CONSENT_SENTENCE));
  });
  // A minter serving no rail at all: no sentence.
  const real = createAgenpasLinkMinter();
  const servesNothing = { ...real, servesRail: () => false };
  const surface = m.surface.createCommerceToolSurface({ async execute() { throw new Error('unused'); } }, { cache: false, orchestratedPurchase: {
    createClient: { startPurchase: async () => ({}) }, readClient: { getPurchase: async () => ({}) }, agenpasLink: servesNothing,
  } });
  await withEnv(REAP_ON, async () => {
    assert.equal(JSON.stringify(surface.tools).includes(m.surface.AGENPAS_CONSENT_SENTENCE), false);
    assert.ok(surface.tools.find((t) => t.name === 'start_purchase').description.endsWith(m.surface.agenpasStartPurchaseSentence(30)));
  });
});

// The A2A card choice (pivota-backend docs/agent_purchases_routes.md, "How the buyer gets there"): while the worker waits
// for the buyer to confirm (or add) the paying card, the backend's view is `locking` with next_action
// {kind: "card_choice", expires_at} and no URL. The step is on the AgenPas page, so the buyer's link is the handoff, as
// for a consent-gated step. Staging run-through 11-27: a returning buyer with a saved card had no earlier step, and
// without this nothing told the agent to hand the link over.
function cardChoice(railId) {
  const body = unified(railId);
  body.state = 'locking';
  body.rail_state = 'quoting';
  body.poll_after_seconds = 5;
  body.next_action = { kind: 'card_choice', expires_at: GATED_DEADLINE };
  body.detail = { id: railId, state: 'quoting', last_error_code: 'card_choice_required', card_choice_required: { expires_at: GATED_DEADLINE } };
  return body;
}

test('a card_choice step (A2A) carries agenpas_url, also as next_action.action_url, expiring at the earlier of the step and the link', async () => {
  const surface = await build({ readBody: cardChoice });
  await withEnv(REAP_ON, async () => {
    for (const o of [await surface.callTool('get_order', { order_id: PP }, SESSION), await surface.callTool('start_purchase', args(), SESSION)]) {
      assert.equal(o.next_action.kind, 'card_choice');
      assert.equal(typeof o.agenpas_url, 'string');
      assert.equal(o.next_action.action_url, o.agenpas_url);
      assert.equal(Object.hasOwn(o.next_action, 'consent_required'), false, 'nothing added but the handoff');
      const linkExp = JSON.parse(Buffer.from(new URLSearchParams(new URL(o.agenpas_url).hash.slice(1)).get('t').split('.')[1], 'base64url')).exp;
      assert.equal(o.next_action.expires_at, new Date(Math.min(Date.parse(GATED_DEADLINE), linkExp * 1000)).toISOString());
      assert.equal(JSON.stringify(o).includes('pay.partner.example'), false, 'no partner URL anywhere');
    }
  });
});

test('a card_choice step with consent OFF: the additive agenpas_url only, no handoff member (as before)', async () => {
  const surface = await build({ readBody: cardChoice });
  const without = await build({ readBody: cardChoice, withMinter: false });
  for (const env of [{}, { AGENPAS_CONSENT_ENABLED: '0' }]) {
    await withEnv({ ...ON_ALL, ...env }, async () => {
      const o = await surface.callTool('get_order', { order_id: PP }, SESSION);
      assert.equal(o.next_action.kind, 'card_choice');
      assert.equal(Object.hasOwn(o.next_action, 'action_url'), false);
      const { agenpas_url: _url, ...rest } = o;
      assert.deepEqual(rest, await without.callTool('get_order', { order_id: PP }, SESSION));
    });
  }
});

test('only an AgenPas-page step is handed our link: a card_choice with a URL of its own, or another kind without one, is not', async () => {
  const ownUrl = (id) => { const b = cardChoice(id); b.next_action = { ...b.next_action, url: CARD_PAGE }; return b; };
  const other = (id) => { const b = cardChoice(id); b.next_action = { kind: 'card_chooser', expires_at: GATED_DEADLINE }; return b; };
  await withEnv(REAP_ON, async () => {
    const a = await (await build({ readBody: ownUrl })).callTool('get_order', { order_id: PP }, SESSION);
    assert.equal(a.next_action.action_url, CARD_PAGE, 'the backend\'s own URL stays the handoff');
    const b = await (await build({ readBody: other })).callTool('get_order', { order_id: PP }, SESSION);
    assert.equal(Object.hasOwn(b.next_action, 'action_url'), false);
  });
});

// The Shop Pay rail (pivota-backend ADR-036): every buyer step is ON the AgenPas page (the Shop sign-in, the review and
// Pay). The backend's view names them {kind: "wallet_sign_in" | "pay_confirm", expires_at} with no URL; the buyer's link is
// the handoff, and only while AgenPas serves the rail (AGENPAS_RAILS with shop_pay, which needs AGENPAS_SHOP_PAY_ENABLED).
const SP = 'sp_0123456789abcdef01234567';
function shopPayStep(kind) {
  return () => ({
    purchase_id: PP, rail: 'shop_pay', executor: 'ucp_complete', rail_purchase_id: SP,
    state: kind === 'wallet_sign_in' ? 'needs_payment_method' : 'awaiting_buyer_authorization',
    rail_state: kind === 'wallet_sign_in' ? 'awaiting_shop_login' : 'awaiting_pay', created_at: '2026-12-11T00:00:00Z',
    totals: { currency: 'USD', our_price_minor: 1800 }, poll_after_seconds: 5,
    next_action: { kind, expires_at: GATED_DEADLINE },
    detail: { id: SP, state: kind === 'wallet_sign_in' ? 'awaiting_shop_login' : 'awaiting_pay' },
  });
}
const SHOP_PAY_ON = { ...ON_ALL, AGENPAS_RAILS: 'a2a,shop_pay', AGENPAS_CONSENT_ENABLED: '1', AGENPAS_SHOP_PAY_ENABLED: '1' };

test('get_order and replay withhold private merchant paths on every rail, regardless of tracking', async () => {
  const { partnerPurchaseAnswer } = (await mods()).surface;
  const path = 'https://merchant.example/orders/private-path';
  for (const [rail, id] of [['shop_pay', SP], ['reap', RP], ['a2a', AP]]) {
    const reference = rail === 'shop_pay' ? 'gid://shopify/Order/77' : '#77';
    const readBody = () => ({
      purchase_id: PP, rail, rail_purchase_id: id, state: 'completed', rail_state: 'completed', status: 'completed',
      merchant_order_url: path, merchant_order_status_url: path, order_reference: reference, merchant_order_id: 'host/private-path?key=value',
      detail: { id, state: 'completed', merchant_domain: 'merchant.example', order_reference: '/private-path',
        merchant_order_status_url: path, merchant_order_url: path + '?key=private-value' },
    });
    const surface = await build({ readBody, orderRailId: id });
    for (const flag of ['0', '1']) {
      await withEnv({ ...SHOP_PAY_ON, AGENPAZ_ORDER_TRACKING_ENABLED: flag }, async () => {
        const read = await surface.callTool('get_order', { order_id: PP }, SESSION);
        for (const answer of [read, partnerPurchaseAnswer(readBody())]) {
          assert.equal(answer.status, 'completed');
          assert.equal(answer.order_reference, reference);
          assert.doesNotMatch(JSON.stringify(answer), /private-path|merchant_order_status_url|merchant_order_url/);
        }
      });
    }
  }
});

test('a Shop Pay step (sign-in or Pay) carries agenpas_url as its handoff while AgenPas serves the rail', async () => {
  for (const kind of ['wallet_sign_in', 'pay_confirm']) {
    const surface = await build({ readBody: shopPayStep(kind), orderRailId: SP });
    await withEnv(SHOP_PAY_ON, async () => {
      const o = await surface.callTool('get_order', { order_id: PP }, SESSION);
      assert.equal(o.next_action.kind, kind);
      assert.equal(typeof o.agenpas_url, 'string', kind);
      assert.equal(o.next_action.action_url, o.agenpas_url, kind);
    });
  }
});

test('a Shop Pay step with the rail not served (its flag off, or not in AGENPAS_RAILS): no link at all, the answer as it was', async () => {
  for (const env of [{ AGENPAS_SHOP_PAY_ENABLED: undefined }, { AGENPAS_RAILS: 'a2a' }]) {
    const surface = await build({ readBody: shopPayStep('pay_confirm'), orderRailId: SP });
    const without = await build({ readBody: shopPayStep('pay_confirm'), orderRailId: SP, withMinter: false });
    await withEnv({ ...SHOP_PAY_ON, ...env }, async () => {
      const o = await surface.callTool('get_order', { order_id: PP }, SESSION);
      assert.equal(Object.hasOwn(o, 'agenpas_url'), false, JSON.stringify(env));
      assert.deepEqual(o, await without.callTool('get_order', { order_id: PP }, SESSION));
    });
  }
});

test('start_purchase accepts payment_preference.rail shop_pay (the backend decides whether it opens), and still refuses others', async () => {
  const { START_PURCHASE_INPUT_SCHEMA, startPurchaseArgumentProblems } = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  assert.deepEqual(START_PURCHASE_INPUT_SCHEMA.properties.payment_preference.properties.rail.enum, ['reap', 'a2a', 'shop_pay']);
  const ok = startPurchaseArgumentProblems({ ...args(), payment_preference: { rail: 'shop_pay' } });
  assert.equal(ok.some((p) => p.field === 'payment_preference.rail'), false);
  const bad = startPurchaseArgumentProblems({ ...args(), payment_preference: { rail: 'shoppay' } });
  assert.equal(bad.some((p) => p.field === 'payment_preference.rail'), true);
});

test('only get_order can answer shipping questions, while confirmation and replay carry receipt facts only', async () => {
  const tracking = { order_state: 'placed', coverage: 'store_link', delivery_summary: 'unknown',
    packages: [], private_note: 'private-SOURCE' };
  const readBody = () => ({
    ...unified(), next_action: null, state: 'completed', rail_state: 'completed',
    order_reference: '1048', poll_after_seconds: null, private_marker: 'private-TOP', tracking,
    agenpas_url: 'https://merchant.example/private-untrusted-link',
    detail: { id: AP, state: 'completed', merchant_domain: 'merchant.example', order_reference: '1048',
      merchant_order_status_url: 'https://merchant.example/private-URL', tracking: { note: 'private-NESTED' } },
  });
  const surface = await build({ readBody });
  for (const [tool, params] of [['start_purchase', args()], ['get_order', { order_id: PP }]]) {
    const call = async () => surface.callTool(tool, params, SESSION);
    const result = await withEnv({ ...ON_ALL, AGENPAZ_ORDER_TRACKING_ENABLED: '1' }, call);
    assert.equal(result.status, 'completed');
    assert.equal(result.order_reference, '1048');
    assert.equal(result.order_reference_kind, 'checkout_reference');
    assert.ok(result.agenpas_url);
    assert.equal(result.poll_after_seconds, null);
    if (tool === 'get_order') {
      assert.deepEqual(result.tracking, { order_state: 'placed', coverage: 'receipt_only', delivery_summary: 'unknown', packages: [] });
    } else {
      assert.doesNotMatch(JSON.stringify(result), /tracking|delivery_summary|store_link|receipt_only|packages/);
    }
    assert.doesNotMatch(JSON.stringify(result), /private-|merchant_order_status_url/);
    const noLink = await withEnv({ ...TOOL_ON, AGENPAS_ENABLED: '0', AGENPAZ_ORDER_TRACKING_ENABLED: '1' }, call);
    assert.equal(noLink.tracking?.coverage, tool === 'get_order' ? 'receipt_only' : undefined);
    assert.equal(noLink.agenpas_url, undefined);
    const historyOnly = await withEnv({ ...ON_ALL, AGENPAZ_ORDER_TRACKING_ENABLED: '0', AGENPAZ_ORDER_HISTORY_ENABLED: '1' }, call);
    assert.equal(historyOnly.tracking, undefined);
    assert.doesNotMatch(JSON.stringify(historyOnly), /merchant_order_status_url|private-untrusted-link/);
    const off = await withEnv({ ...ON_ALL, AGENPAZ_ORDER_TRACKING_ENABLED: '0' }, call);
    assert.equal(Object.hasOwn(off, 'tracking'), false);
    assert.equal(Object.hasOwn(off.detail, 'tracking'), false);
    assert.doesNotMatch(JSON.stringify(off), /merchant_order_status_url|private-URL/);
  }
});

test('a hold, partial payload, unknown stage or mismatched package count cannot assert delivery', () => {
  const { trackingSummary, projectOrderTracking } = require('../src/services/orderTracking');
  const event_at = '2026-12-19T14:18:00Z';
  const p = { package_id: 'pkg_01', status: 'delivered', event_at, source: 'carrier',
    tracking_number: 'hidden', carrier: 'Northline', estimated_delivery_date: '2026-12-22' };
  const raw = { order_state: 'placed', coverage: 'automatic', delivery_summary: 'delivered',
    packages: [p], confirmed_package_count: 1, revision: 8, last_checked_at: event_at, freshness: 'current' };
  assert.equal(trackingSummary(raw).delivery_summary, 'delivered');
  assert.doesNotMatch(JSON.stringify(trackingSummary(raw)), /estimated_delivery_date|hidden/);
  for (const change of [{ confirmed_package_count: 2 }, { revision: 0 }, { packages: [{ ...p, status: 'fulfilled' }] },
    { last_checked_at: 'yesterday' }, { delivery_summary: 'in_transit' }, { packages: [{ ...p, source: 'click' }] }]) {
    assert.equal(trackingSummary({ ...raw, ...change }), null);
  }
  const completed = { rail: 'a2a', state: 'completed', status: 'completed', rail_state: 'completed' };
  for (const field of [{ next_action: {} }, { retry_allowed: false }, { reconciliation_required: true },
    { hosted_url: 'https://example.test' }, { state: 'paying' }]) {
    assert.equal(projectOrderTracking({ ...completed, tracking: raw,
      detail: { state: 'completed', ...field } }, true, { orderRead: true }).tracking, undefined);
  }
});

test('even an already delivered package is withheld on checkout replay and available on a later order read', async () => {
  const event_at = '2026-12-18T10:15:00Z';
  const tracking = {
    order_state: 'placed', coverage: 'automatic', delivery_summary: 'delivered', revision: 3,
    confirmed_package_count: 1, last_checked_at: event_at, freshness: 'current',
    packages: [{ package_id: 'pkg_01', source: 'carrier', event_at, status: 'delivered', tracking_number: 'private-number' }],
  };
  const surface = await build({ readBody: () => ({
    ...unified(), next_action: null, state: 'completed', rail_state: 'completed', poll_after_seconds: null,
    tracking, detail: { id: AP, state: 'completed', tracking },
  }) });
  await withEnv({ ...ON_ALL, AGENPAZ_ORDER_TRACKING_ENABLED: '1' }, async () => {
    const description = surface.tools.find(t => t.name === 'get_order').description;
    assert.match(description, /later shipping question/);
    assert.match(description, /checkout_reference can differ/);
    const replay = await surface.callTool('start_purchase', args(), SESSION);
    assert.equal(replay.status, 'completed');
    assert.doesNotMatch(JSON.stringify(replay), /tracking|delivered|pkg_01|private-number/);
    const read = await surface.callTool('get_order', { order_id: PP }, SESSION);
    assert.equal(read.tracking.delivery_summary, 'delivered');
    assert.equal(read.order_reference_kind, undefined);
    assert.doesNotMatch(JSON.stringify(read), /private-number/);
  });
});
