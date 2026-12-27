'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { draft, hosts, plan, runHost } = require('../scripts/agent_platforms.cjs');
const { reviewCapture } = require('../scripts/agent_host_readiness.cjs');
const policy = require('../src/services/mcpPlatformPolicy');

const since = '2026-01-01T00:00:00.000Z';
const now = Date.parse(since) + 10000;
// The production evidence validator must reject reserved fixture domains.
// Use the project's own host for positive, strictly offline validation.
const storefront = { product_url: 'https://pivota.cc/products/example', variant_id: '123', market_country: 'US' };
const catalog = { merchant_id: 'fixture_seller', product_id: 'sig_' + 'a'.repeat(32) };

function capture(host) {
  const { tool, endpoint } = draft(host);
  const sandbox = host === 'chance';
  return {
    host, endpoint, source: 'signed_in_host', auth: sandbox ? 'verified_partner_jwt' : 'pivota.discovery',
    ...(host === 'muse' ? { mcp_early_access_confirmed: true } : {}),
    events: ['initialize', 'notifications/initialized', 'tools/list', tool].map((tool, i) => ({
      platform: host, tool, mode: host === 'gemini' ? 'gemini_review' : 'review', decision: 'allow', at: new Date(Date.parse(since) + i * 1000).toISOString(),
    })),
    names: host === 'gemini' ? [tool] : ['search_catalog', tool], item: sandbox ? { ...catalog } : { ...storefront },
    read: sandbox ? { sandbox: true, product: { ...catalog } } : {
      readable: true, can_start_purchase: false, checkout_readiness: 'not_checked', payment_readiness: 'not_checked',
      product: { product_url: storefront.product_url, variant_id: storefront.variant_id, merchant_domain: 'pivota.cc',
        currency: 'USD', market: 'US', available: false, observed_price_minor: 101, source: 'ucp' },
    },
  };
}

for (const host of Object.keys(hosts)) {
  test(host + ' requires a scoped signed-in observation and emits a minimal receipt', () => {
    const input = capture(host);
    const receipt = reviewCapture(host, since, input, now);
    assert.deepEqual(receipt, {
      host, environment: host === 'chance' ? 'sandbox' : 'production', mode: host === 'gemini' ? 'gemini_review' : 'review',
      initialized_at: since, observed_at: input.events[3].at, tool: draft(host).tool, inventory_size: host === 'gemini' ? 1 : 2,
      read_only: true, purchases: false, evidence: 'content_validated', provenance: 'requires_operator_review',
    });
    for (const mutate of [
      r => { r.source = 'direct_mcp'; },
      r => { r.host = 'other'; },
      r => { r.endpoint = 'https://other.example/mcp'; },
      r => { r.events[0].platform = 'other'; },
      r => { r.events[0].at = '2025-12-31T23:59:59.000Z'; },
      r => { r.events[1].at = '2026-01-01T00:00:09.000Z'; },
      r => { r.events[2].mode = 'pilot_open'; },
      r => { r.events[2].decision = 'deny'; },
      r => { r.events[3].at = '2026-01-02T00:00:00.000Z'; },
      r => { r.events.pop(); },
      r => { r.events[0].tool = 'other'; },
      r => { r.names.push('get_order'); },
      r => { r.names.push('prepare_purchase'); },
      r => { r.names.push('search_catalog'); },
      r => { r.names.pop(); },
      r => { r.events[1].agent = 'private_field'; },
      r => { r.read.note = 'private_field'; },
      r => { r.item.extra = 'private_field'; },
      r => { r.read.product.extra = 'private_field'; },
    ]) {
      const data = capture(host);
      mutate(data);
      assert.throws(() => reviewCapture(host, since, data, now), undefined, String(mutate));
    }
  });
}

test('the platform route, exact product, observation freshness and scope must agree', () => {
  for (const mutate of [
    r => { r.mcp_early_access_confirmed = false; },
    r => { r.auth = 'verified_partner_jwt'; },
    r => { r.read.cached_observation = true; },
    r => { r.read.product.observation_age_seconds = 30; },
    r => { r.read.product.merchant_domain = 'other.example'; },
    r => { r.read.product.product_url = r.item.product_url = 'https://store.example/products/example';
      r.read.product.merchant_domain = 'store.example'; },
    r => { r.read.product.variant_id = '124'; },
    r => { r.read.product.currency = 'CAD'; },
    r => { r.read.product.available = 'unknown'; },
    r => { r.read.product.source = 'unknown'; },
    r => { r.read.product.observed_price_minor = 0; },
    r => { r.read.payment_readiness = 'ready'; },
    r => { r.read.can_start_purchase = true; },
    r => { r.read.product.product_url = r.item.product_url += '?ref=private'; },
    r => { r.item = draft('muse').sample; Object.assign(r.read.product, {
      product_url: r.item.product_url, variant_id: r.item.variant_id, merchant_domain: 'shop.example',
    }); },
  ]) {
    const input = capture('muse');
    mutate(input);
    assert.throws(() => reviewCapture('muse', since, input, now), undefined, String(mutate));
  }
  const input = capture('grok');
  input.auth = 'pivota.checkout';
  assert.equal(reviewCapture('grok', since, input, now).purchases, false);
  input.events.forEach(e => { e.mode = 'discovery'; });
  assert.throws(() => reviewCapture('grok', since, input, now));
  input.auth = 'pivota.discovery';
  assert.equal(reviewCapture('grok', since, input, now).mode, 'discovery');
});

test('Gemini private review cannot use a generic discovery or checkout capture', () => {
  assert.equal(draft('gemini').endpoint, 'https://commerce.mcp.pivota.cc/gemini/mcp');
  assert.equal(draft('chatgpt').endpoint, 'https://commerce.mcp.pivota.cc/mcp');
  for (const alter of [
    x => { x.endpoint = draft('chatgpt').endpoint; },
    x => { x.auth = 'pivota.checkout'; },
    x => { x.events.forEach(e => { e.mode = 'review'; }); },
    x => { x.events.forEach(e => { e.mode = 'discovery'; }); },
    x => { x.names.push('get_product'); },
    x => { x.read.product.product_url = x.item.product_url = 'https://shop.internal/products/sample';
      x.read.product.merchant_domain = 'shop.internal'; },
  ]) {
    const sample = capture('gemini');
    alter(sample);
    assert.throws(() => reviewCapture('gemini', since, sample, now));
  }
});

function plainGemini() {
  const record = capture('gemini');
  record.item = { product_url: storefront.product_url };
  record.expected = { product_url: storefront.product_url, variant_id: '123', observed_price_minor: 101 };
  return record;
}

test('Gemini validates plain-link evidence separately from an explicit variant read', () => {
  for (const [market, variant, kind] of [
    [false, false, 'url_only'], [true, false, 'url_and_market'], [false, true], [true, true],
  ]) {
    const record = plainGemini();
    if (market) record.item.market_country = 'US';
    if (variant) {
      record.item.variant_id = '123';
      delete record.expected;
    }
    const before = structuredClone(record);
    const receipt = reviewCapture('gemini', since, record, now);
    assert.equal(receipt.input_kind, kind);
    assert.equal(receipt.evidence, 'content_validated');
    assert.equal(receipt.provenance, 'requires_operator_review');
    assert.doesNotMatch(JSON.stringify(receipt), /expected|pivota\.cc|product_url|variant_id|price_minor/);
    assert.deepEqual(record, before);
  }
  const legacy = capture('grok');
  legacy.expected = plainGemini().expected;
  assert.throws(() => reviewCapture('grok', since, legacy, now));
});

test('Gemini plain-link evidence rejects missing expectations, wrong items and stale prices', () => {
  for (const mutate of [
    r => { delete r.expected; },
    r => { r.expected = null; },
    r => { delete r.expected.product_url; },
    r => { delete r.expected.variant_id; },
    r => { delete r.expected.observed_price_minor; },
    r => { r.expected.extra = 'private'; },
    r => { r.expected.variant_id = 123; },
    r => { r.expected.variant_id = '00123'; },
    r => { r.expected.observed_price_minor = '101'; },
    r => { r.expected.product_url = 'https://pivota.cc/products/another'; },
    r => { r.expected.observed_price_minor = 102; },
    r => { r.read.product.variant_id = '456'; },
    r => { r.read.product.merchant_domain = 'different.com'; },
    r => { r.read.product.product_url = 'https://pivota.cc/products/other'; },
    r => { r.read.product.observed_price_minor = 102; },
    r => { r.read.product.market = 'CA'; },
    r => { r.read.product.currency = 'CAD'; },
    r => { r.item.market_country = 'CA'; },
    r => { r.item.variant_id = '456'; },
    r => { r.item.product_url = r.expected.product_url = r.read.product.product_url += '?variant=123'; },
    r => { r.item.product_url = r.expected.product_url = r.read.product.product_url = 'https://pivota.cc/checkout'; },
    r => { r.read.cached_observation = true; },
    r => { r.read.product.observation_age_seconds = 1; },
    r => { r.read.readable = false; r.read.status = 'selection_required'; },
    r => { r.read.can_start_purchase = true; },
    r => { r.auth = 'pivota.checkout'; },
    r => { r.names.push('prepare_purchase'); },
  ]) {
    const record = plainGemini();
    mutate(record);
    assert.throws(() => reviewCapture('gemini', since, record, now), undefined, String(mutate));
  }
});

test('Gemini offline CLIs compare the separate USD reference without printing product data', () => {
  for (const args of [
    [require.resolve('../scripts/agent_platforms.cjs'), 'verify'],
    [require.resolve('../scripts/agent_host_readiness.cjs'), 'gemini', since],
  ]) {
    const input = plainGemini();
    input.expected.variant_id = input.read.product.variant_id = 'SKU-002';
    input.read.product.source = 'woocommerce';
    const run = () => spawnSync(process.execPath, args, { input: JSON.stringify(input), encoding: 'utf8' });
    const ok = run();
    assert.equal(ok.status, 0);
    assert.equal(JSON.parse(ok.stdout).purchases, false);
    assert.doesNotMatch(ok.stdout, /SKU-002|pivota\.cc|price_minor|expected/);
    input.expected.observed_price_minor++;
    const rejected = run();
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.doesNotMatch(rejected.stderr, /SKU-002|pivota\.cc|price_minor|expected/);
  }
});

test('sandbox requires a verified direct review and matching marked seller and product', async () => {
  for (const mutate of [
    r => { r.auth = 'pivota.discovery'; },
    r => { r.events.forEach(e => { e.mode = 'discovery'; }); },
    r => { r.read.sandbox = false; },
    r => { r.read.product.merchant_id = 'other'; },
    r => { r.read.product.product_id = 'sig_' + 'b'.repeat(32); },
    r => { r.item = r.read.product = draft('chance').sample; },
    r => { r.names.push('read_storefront_product'); },
  ]) {
    const input = capture('chance');
    mutate(input);
    assert.throws(() => reviewCapture('chance', since, input, now), undefined, String(mutate));
  }
  assert.throws(() => plan([['chance', 'a', 'mcpc_a', 'PARTNER', 12]]));
  let calls = 0;
  for (const names of [['read_storefront_product'], ['get_product', 'start_purchase']]) {
    await assert.rejects(runHost('chance', { list: () => names, call() { calls++; } }, catalog));
  }
  assert.equal(calls, 0);
});

function reviewer(host) {
  const direct = host === 'chance';
  const agent = 'test_' + host;
  const client = direct ? null : 'mcpc_' + host;
  const settings = plan([[host, agent, client, direct ? null : host.toUpperCase(), 30]]);
  const claims = { iss: 'https://issuer.example', sub: 'example_subject' };
  const digest = createHash('sha256').update(JSON.stringify(
    ['review-v1', agent, claims.iss, client || 'direct', claims.sub])).digest('hex');
  const expiry = now + 60000;
  const env = {
    MCP_AGENT_ROLLOUT_JSON: JSON.stringify(settings.MCP_AGENT_ROLLOUT_JSON),
    MCP_PURCHASE_CLIENTS_JSON: JSON.stringify(settings.MCP_PURCHASE_CLIENTS_JSON),
    MCP_REVIEWERS_JSON: JSON.stringify([[digest, now / 1000 - 1, expiry / 1000, true]]),
  };
  const get = (at, valid = true) => direct
    ? policy.partnerAccess(agent, { claims, agent_id: agent, identity_diagnostics: {
      verified: valid, issuer_binding: { agent_id: agent, iss: claims.iss },
    } }, env, at)
    : policy.access({ mode: 'oauth', claims: { ...claims, client_id: client, scope: 'pivota.discovery',
      ...(!valid && { sub: 'another_subject' }) } }, env, at);
  return { active: get(now), expired: get(expiry), invalid: get(now, false) };
}

test('review settings use the actual policy and stale write names are denied across hosts', () => {
  const log = { info() {} };
  for (const host of Object.keys(hosts)) {
    const { active, expired, invalid } = reviewer(host);
    const invoke = (profile, name) => policy.admit(profile, { method: 'tools/call', params: { name } }, 'mcp', log, now);
    assert.equal(active.platform, host);
    assert.equal(active.mode, 'review');
    assert.equal(invoke(active, draft(host).tool), null);
    for (const denied of [expired, invalid]) assert.equal(invoke(denied, draft(host).tool), 'deny');
    for (const name of ['prepare_purchase', 'start_purchase', 'list_recent_orders', 'create_checkout_session']) {
      assert.equal(invoke(active, name), 'deny');
    }
  }
});

test('real sandbox commerce inventory exposes the catalog read, with both response markers', async t => {
  const original = process.env;
  process.env = { ...original, PIVOTA_ENV: 'sandbox', AGENPAZ_PRODUCT_READ_ENABLED: '1',
    AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '1' };
  t.after(() => { process.env = original; });
  const { createCommerceToolSurface } = await import('../mcp-server/src/commerceToolSurface.js');
  const { createRemoteMcpAdapter } = await import('../mcp-server/src/remoteMcpAdapter.js');
  const calls = [];
  const surface = createCommerceToolSurface({
    async execute(op, params) {
      calls.push(op.id || op);
      return { status: 'success', product: { ...params.payload.product, price: 1.23, currency: 'USD' } };
    },
  }, { cache: false, orchestratedPurchase: { createClient: {
    preparePurchase() { assert.fail('sandbox storefront reads must remain gated'); },
  } } });
  const adapter = createRemoteMcpAdapter(surface, { authenticate: () => ({ sessionContext: {} }) });
  const profile = reviewer('chance').active;
  const rpc = async (method, params) => {
    const body = { jsonrpc: '2.0', id: 1, method, params };
    assert.equal(policy.admit(profile, body, 'mcp', { info() {} }, now), null);
    const response = await adapter.handleJsonRpc({ headers: {}, body });
    return policy.filter(response, profile).body.result;
  };
  const result = await runHost('chance', {
    async list() { return (await rpc('tools/list', {})).tools.map(t => t.name); },
    async call(name, args) {
      const out = await rpc('tools/call', { name, arguments: args });
      assert.equal(out._meta.sandbox, true);
      return JSON.parse(out.content[0].text);
    },
  }, catalog);
  assert.equal(result.read, true);
  assert.deepEqual(calls, ['get_product']);
});

test('CLI never echoes rejected input and emits no product or identity data', () => {
  const run = record => spawnSync(process.execPath, [require.resolve('../scripts/agent_host_readiness.cjs'),
    'claude', since], { input: JSON.stringify(record), encoding: 'utf8' });
  const input = capture('claude');
  const ok = run(input);
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).evidence, 'content_validated');
  assert.doesNotMatch(ok.stdout, /pivota\.cc|product_url|variant_id|merchant_id|price_minor|MCP_/);
  const invalid = run({ ...input, extra: 'must_never_appear' });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.doesNotMatch(invalid.stderr, /must_never_appear/);
});
