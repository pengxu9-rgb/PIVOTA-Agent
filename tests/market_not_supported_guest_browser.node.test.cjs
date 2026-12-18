'use strict';
// The same MARKET_NOT_SUPPORTED contract with AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED on (set per test): a storefront
// product route plus an unserved country, market or currency is refused by name with no backend call, and a served
// one reaches the backend, whose 400 market_not_supported maps as on the Shopify path.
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

async function fixture(t, gb) {
  const old = { ...process.env };
  Object.assign(process.env, flags);
  if (gb) process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = '1'; else delete process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED;
  const oldGb = old.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED;
  t.after(() => { if (oldGb === undefined) delete process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED; else process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = oldGb; });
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


const STORE = [
  'https://shop.example/product/glow-serum',
  'https://shop.example/glow-serum-50ml',
  'https://shop.example/p/12345.html',
  'https://www.shop.example/shop/glow-serum',
];
const sf = (u) => ({ ...link, product_url: u, quantity: 1 });

for (const gb of [false, true]) {
  const tag = gb ? 'ON' : 'OFF';
  test(`[${tag}] storefront URL + unserved market: MNS when ON, INVALID_ARGUMENTS when OFF`, async t => {
    const { state, error } = await fixture(t, gb);
    for (const u of STORE) {
      const cases = [
        ['prepare_purchase', { ...sf(u), market_country: 'GB' }, 'market_country', 'GB', false],
        ['start_purchase', { ...start, ...sf(u), ...shipTo('GB') }, 'shipping_address.country', 'GB', false],
        ['start_purchase', { ...start, ...sf(u), expected_currency: 'GBP' }, 'expected_currency', 'GBP', true],
        ['start_purchase', { ...hostedStart, ...sf(u), expected_currency: 'GBP' }, 'expected_currency', 'GBP', true],
      ];
      for (const [tool, args, field, value, cur] of cases) {
        const e = await error(tool, args);
        if (gb) {
          assert.equal(e.code, 'MARKET_NOT_SUPPORTED', `${tag} ${tool} ${u} ${JSON.stringify(e)}`);
          assert.deepEqual(e.detail, { code: 'MARKET_NOT_SUPPORTED', field, value, supported_markets: ['US', 'CA', 'HK', 'JP'],
            ...(cur ? { supported_currencies: ['USD', 'CAD', 'HKD', 'JPY'] } : {}), problems: [{ field, value }] });
        } else {
          assert.equal(e.code, 'INVALID_ARGUMENTS', `${tag} ${tool} ${u}`);
          assert.ok(e.message.includes('product_url requires'), e.message);
        }
      }
    }
    assert.equal(state.calls.length, 0);
  });

  test(`[${tag}] storefront URL + US: accepted by the gate when ON (reaches backend), refused when OFF`, async t => {
    const { state, error } = await fixture(t, gb);
    const recorded = wire('prepare_400_market_not_supported');
    state.prepare = [recorded.status, recorded.body];
    const e = await error('prepare_purchase', { ...sf(STORE[0]), market_country: 'US' });
    if (gb) {
      assert.equal(e.code, 'MARKET_NOT_SUPPORTED', JSON.stringify(e));
      assert.equal(e.detail.field, recorded.body.detail.field);
      assert.deepEqual(state.calls.map(c => c.route), ['prepare']);
      assert.equal(state.calls[0].body.product_url, STORE[0]);
    } else {
      assert.equal(e.code, 'INVALID_ARGUMENTS');
      assert.equal(state.calls.length, 0);
    }
    const rc = wire('create_400_market_not_supported');
    state.create = [rc.status, rc.body];
    const e2 = await error('start_purchase', { ...start, ...sf(STORE[2]) });
    if (gb) {
      assert.equal(e2.code, 'MARKET_NOT_SUPPORTED', JSON.stringify(e2));
      assert.equal(e2.detail.field, 'shipping_address.country');
      assert.match(e2.recovery, /check it with get_order/);
    } else assert.equal(e2.code, 'INVALID_ARGUMENTS');
  });

  test(`[${tag}] Shopify path + unserved market: MNS either way; picker MNS either way`, async t => {
    const { state, error } = await fixture(t, gb);
    const e = await error('prepare_purchase', { ...prepare, market_country: 'SG' });
    assert.equal(e.code, 'MARKET_NOT_SUPPORTED');
    assert.equal(e.detail.value, 'SG');
    const p = await error('create_product_selection', { ...selection, product_url: STORE[1], market_country: 'GB' }, selSession);
    assert.equal(p.code, 'MARKET_NOT_SUPPORTED');
    const rs = wire('selection_400_market_not_supported');
    state.selection = [rs.status, rs.body];
    const p2 = await error('create_product_selection', selection, selSession);
    assert.equal(p2.code, 'MARKET_NOT_SUPPORTED');
    assert.deepEqual(state.calls.map(c => c.route), ['selection']);
  });

  test(`[${tag}] tools/list prepare_purchase equals prepareTool() and the call's schema`, async t => {
    const { surface, purchaseLink } = await fixture(t, gb);
    const listed = surface.tools.find(x => x.name === 'prepare_purchase');
    const pt = purchaseLink.prepareTool();
    assert.equal(pt.annotations.openWorldHint, gb);
    assert.equal(listed.annotations.openWorldHint, gb);
    assert.ok(listed.description.startsWith(pt.description), listed.description);
    assert.deepEqual(listed.inputSchema, pt.inputSchema);
    assert.equal(/Canonical HTTPS storefront/.test(listed.inputSchema.properties.product_url.description), gb);
    const st = surface.tools.find(x => x.name === 'start_purchase');
    assert.equal(/Canonical HTTPS storefront/.test(st.inputSchema.properties.product_url.description), gb);
  });
}
