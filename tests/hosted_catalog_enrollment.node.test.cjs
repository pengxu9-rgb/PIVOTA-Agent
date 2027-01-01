'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { checkHostedCatalogEnrollment: check } = require('../scripts/check_hosted_catalog_enrollment.cjs');

const client = 'mcpc_private_fixture';
const agent = 'agent_0123456789abcdef';
const issuer = 'https://issuer.example';
const resource = 'https://commerce.example/mcp';
const rollout = (mode, platform = 'gemini') => JSON.stringify([[agent, platform, mode, 30]]);
const issuers = (extra = {}) => JSON.stringify([{ iss: issuer, jwksUri: issuer + '/jwks', ...extra }]);
function fixture(overrides = {}) {
  return { client_id: client, agent_id: agent, platform: 'gemini', env: {
    AGENT_CHECKOUT_STRICT: '1', MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: resource,
    MCP_OAUTH_AUTHORIZATION_SERVERS: issuer, MCP_OAUTH_ISSUERS_JSON: issuers(),
    MCP_PURCHASE_OAUTH_ENABLED: '1', MCP_PURCHASE_RESOURCE: resource, MCP_PURCHASE_ISSUER: issuer,
    MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[client, agent, 'HOST']]),
    MCP_PURCHASE_AGENT_KEY_HOST: 'private-key-slot', MCP_AGENT_ROLLOUT_JSON: rollout('discovery'),
    PIVOTA_API_KEY: 'private-service-slot', PIVOTA_API_BASE: 'https://backend.example',
    DATABASE_URL: 'postgresql://fixture:private-db-slot@db.example/store',
    MCP_CATALOG_OAUTH_CLIENT_IDS: 'mcpc_other, ' + client, RECALL_SERVE_AGENT_IDS: agent,
    ...overrides,
  } };
}

test('ranked enrollment uses the real discovery binding and requires neither Shopify nor optional feeds', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('network forbidden'); });
  const input = fixture();
  const before = structuredClone(input);
  const out = await check(input);
  assert.deepEqual(out.commerce_index, { configured: true, reasons: [] });
  assert.equal(out.hosted.configured, true);
  for (const name of ['shopify', 'affiliate', 'shopline', 'seller_proof']) assert.equal(out[name].configured, false);
  assert.equal(out.live_verified, false);
  assert.deepEqual(input, before);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a testers-only client is reported as such, and its setup is still checked', async () => {
  assert.equal((await check(fixture())).testers_only, false);
  const report = await check(fixture({ MCP_CATALOG_OAUTH_TESTERS_ONLY: '1', MCP_CATALOG_TESTERS_JSON: 'private-fixture' }));
  assert.deepEqual([report.testers_only, report.hosted.configured], [true, true]);
});

test('wrong binding, ambiguous registry, wildcard, missing key or rollout, review and sandbox all fail closed', async () => {
  for (const override of [
    { MCP_CATALOG_OAUTH_CLIENT_IDS: '' }, { MCP_CATALOG_OAUTH_CLIENT_IDS: '*' },
    { MCP_CATALOG_OAUTH_CLIENT_IDS: client.toUpperCase() }, { MCP_CATALOG_OAUTH_CLIENT_IDS: client + 'x' },
    { MCP_CATALOG_OAUTH_CLIENT_IDS: client + ',' + 'x'.repeat(8192) },
    { MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[client, agent, 'HOST'], ['other', agent, 'HOST2']]) },
    { MCP_PURCHASE_AGENT_KEY_HOST: '' }, { MCP_PURCHASE_AGENT_KEY: 'private-key-slot' },
    { MCP_AGENT_ROLLOUT_JSON: rollout('off') }, { MCP_AGENT_ROLLOUT_JSON: rollout('review') },
    { MCP_AGENT_ROLLOUT_JSON: rollout('discovery', 'claude') }, { MCP_AGENT_ROLLOUT_JSON: '{' },
    { AGENT_CHECKOUT_STRICT: '0' }, { PIVOTA_ENV: 'sandbox' },
    { PIVOTA_ENV: 'sandbox', NODE_ENV: 'production' },
    { MCP_OAUTH_ENABLED: '0' }, { MCP_PURCHASE_OAUTH_ENABLED: '0' },
  ]) {
    const result = await check(fixture(override));
    assert.equal(result.hosted.configured, false, Object.keys(override)[0]);
    assert.equal(result.commerce_index.configured, false);
  }
  assert.equal((await check({ ...fixture(), agent_id: 'agent_aabbccdd' })).hosted.configured, false);
  assert.equal((await check({ ...fixture(), scope: 'pivota.discovery pivota.checkout' })).hosted.configured, false);
});

test('primary default, supplemental default and explicit rollout use effective platform and agent shape', async () => {
  const primary = fixture({ MCP_PURCHASE_CLIENT_ID: client, MCP_PURCHASE_AGENT_ID: agent,
    MCP_PURCHASE_AGENT_KEY: 'fixture-primary', MCP_PURCHASE_CLIENTS_JSON: 'malformed' });
  delete primary.env.MCP_AGENT_ROLLOUT_JSON;
  primary.platform = 'chatgpt';
  assert.equal((await check(primary)).commerce_index.configured, true);
  const other = fixture();
  delete other.env.MCP_AGENT_ROLLOUT_JSON;
  assert.equal((await check(other)).hosted.configured, false);
  other.platform = 'custom';
  assert.equal((await check(other)).hosted.configured, true);
  for (const platform of ['claude', 'gemini', 'grok', 'muse', 'custom', 'chance']) {
    const input = fixture({ MCP_AGENT_ROLLOUT_JSON: rollout('pilot', platform) });
    assert.equal((await check({ ...input, platform })).hosted.configured, platform !== 'chance');
  }
  const id = 'agent_ABCDEF0123456789';
  const input = fixture({ MCP_PURCHASE_CLIENTS_JSON: JSON.stringify([[client, id, 'HOST']]),
    MCP_AGENT_ROLLOUT_JSON: JSON.stringify([[id, 'gemini', 'discovery', 30]]), RECALL_SERVE_AGENT_IDS: id });
  assert.equal((await check({ ...input, agent_id: id })).hosted.configured, false);
});

test('native verifier and metadata settings must accept the selected issuer, audience and exclusive scope', async () => {
  for (const patch of [
    { MCP_PURCHASE_RESOURCE: resource + '/other' }, { MCP_PURCHASE_ISSUER: 'https://wrong.example' },
    { MCP_OAUTH_AUTHORIZATION_SERVERS: 'https://wrong.example' },
    { MCP_OAUTH_ISSUERS_JSON: issuers({ algs: ['none'] }) },
    { MCP_OAUTH_ISSUERS_JSON: issuers({ jwksUri: 'http://plain.example' }) },
    { MCP_OAUTH_ISSUERS_JSON: issuers({ requiredScopes: ['pivota.checkout'] }) },
  ]) assert.ok((await check(fixture(patch))).hosted.reasons.includes('oauth_config_mismatch'));
  const input = fixture({ MCP_OAUTH_ISSUERS_JSON: '', IDENTITY_ISSUERS_JSON: issuers({ requiredScopes: ['pivota.checkout'] }),
    MCP_OAUTH_AUTHORIZATION_SERVERS: JSON.stringify([issuer]) });
  assert.equal((await check({ ...input, scope: 'pivota.checkout' })).hosted.configured, true);
});

test('feed flags use exact on and Shopline requires its own source. Seller proof stays advisory', async () => {
  const flags = { RECALL_SOURCE_SHOPLINE: 'on', RECALL_SOURCE_AFFILIATE: 'on',
    MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent,
    RECALL_AFFILIATE_GRANTS_JSON: JSON.stringify([[agent, 'afp_' + 'a'.repeat(24), 'impact', '1234', 'shop.example', 'US']]),
    RECALL_SELLER_PROOF: 'on', PIVOTA_OPS_OIDC_AUDIENCE: 'https://ops.example/path' };
  const out = await check(fixture(flags));
  assert.deepEqual(out.shopline.reasons, ['shopline_source_missing']);
  assert.equal(out.affiliate.configured, true);
  assert.equal((await check({ ...fixture(flags), market: 'CA' })).affiliate.configured, false);
  for (const patch of [{ RECALL_AFFILIATE_GRANTS_JSON: '[]' }, { MCP_FEDERATED_DISCOVERY_AGENT_IDS: '' }]) {
    assert.equal((await check(fixture({ ...flags, ...patch }))).affiliate.configured, false);
  }
  const withoutRecall = await check(fixture({ ...flags, RECALL_SERVE_AGENT_IDS: '*' }));
  assert.equal(withoutRecall.commerce_index.configured, false);
  assert.equal(withoutRecall.affiliate.configured, true);
  assert.ok(out.seller_proof.reasons.includes('ops_audience_invalid'));
  assert.equal(out.commerce_index.configured, true);
  const changed = await check(fixture({ ...flags, RECALL_SHOPLINE_SOURCE: 'private-feed',
    RECALL_SOURCE_AFFILIATE: 'ON', PIVOTA_OPS_OIDC_AUDIENCE: 'https://ops.example' }));
  assert.equal(changed.shopline.configured, true);
  assert.equal(changed.affiliate.configured, false);
  assert.equal(changed.seller_proof.reasons.includes('ops_audience_invalid'), false);
  for (const patch of [{ DATABASE_URL: '' }, { PIVOTA_API_KEY: '' }, { PIVOTA_API_KEY: 'private-key-slot' },
    { MCP_PURCHASE_AGENT_KEY_OTHER: 'private-service-slot' },
    { API_MODE: 'MOCK' }, { PIVOTA_API_BASE: 'http://backend.example' }]) {
    const result = await check(fixture({ ...flags, ...patch }));
    assert.equal(result.commerce_index.configured, false);
    assert.equal(result.affiliate.configured, false);
  }
});

test('authenticated Shopify is independent and honors query withholding, profile and credentials', async () => {
  const settings = { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent,
    SHOPIFY_CATALOG_CLIENT_ID: 'private-shop', SHOPIFY_CATALOG_CLIENT_SECRET: 'private-shop-key' };
  const out = await check(fixture({ ...settings, RECALL_SERVE_AGENT_IDS: '' }));
  assert.equal(out.commerce_index.configured, false);
  assert.equal(out.shopify.configured, true);
  assert.equal(out.federated_shopify.configured, false);
  for (const [list, allowed] of [[agent, true], ['*', false], ['x' + agent, false], ['', false]]) {
    const checkBoth = await check(fixture({ ...settings, MCP_FEDERATED_DISCOVERY_AGENT_IDS: list }));
    assert.equal(checkBoth.shopify.configured, true);
    assert.equal(checkBoth.federated_shopify.configured, allowed);
  }
  for (const patch of [{ SHOPIFY_GLOBAL_CATALOG_LANE_QUERY: ' None ' },
    { UCP_AGENT_PROFILE_URL: 'https://private-key-slot@profile.example' },
    { SHOPIFY_CATALOG_CLIENT_SECRET: '' }, { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: '*' }]) {
    const result = await check(fixture({ ...settings, ...patch }));
    assert.equal(result.shopify.configured, false);
    assert.equal(result.federated_shopify.configured, false);
    assert.equal(result.commerce_index.configured, true);
  }
  assert.equal((await check(fixture({ ...settings, MCP_CATALOG_OAUTH_CLIENT_IDS: '' }))).shopify.configured, false);
});

test('stdin CLI emits only booleans and fixed reasons on success, denial and parse failure', () => {
  const script = require.resolve('../scripts/check_hosted_catalog_enrollment.cjs');
  for (const [input, expected] of [[JSON.stringify(fixture()), 0],
    [JSON.stringify({ ...fixture({ MCP_AGENT_ROLLOUT_JSON: rollout('pilot'),
      MCP_PILOT_BUYERS_JSON: 'private-fixture' }), scope: 'pivota.checkout' }), 0],
    [JSON.stringify(fixture({ MCP_CATALOG_OAUTH_CLIENT_IDS: '' })), 1],
    [JSON.stringify(fixture({ MCP_OAUTH_ISSUERS_JSON: issuers({ iss: 'private|issuer' }) })), 1],
    ['{"private-key-slot":', 2]]) {
    const child = spawnSync(process.execPath, [script], { input, encoding: 'utf8' });
    assert.equal(child.status, expected);
    assert.equal(child.stderr, '');
    const body = JSON.parse(child.stdout);
    assert.equal(body.live_verified, false);
    assert.doesNotMatch(child.stdout, /private|agent_0123456789abcdef|mcpc_|example|https:|postgresql:/);
    function validate(x) {
      if (Array.isArray(x)) return x.forEach(code => assert.match(code, /^[a-z_]+$/));
      if (typeof x === 'object') return Object.values(x).forEach(validate);
      assert.equal(typeof x, 'boolean');
    }
    validate(body);
  }
});

test('a hosted tester source models supplemental access only, never federated access or a live grant', async () => {
  const settings = { SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent,
    SHOPIFY_CATALOG_CLIENT_ID: 'private-shop', SHOPIFY_CATALOG_CLIENT_SECRET: 'private-shop-key' };
  for (const flag of ['1', '0', '', 'true']) {
    const out = await check(fixture({ ...settings, MCP_CATALOG_OAUTH_TESTERS_ONLY: flag }));
    assert.equal(out.shopify.configured, flag === '1');
    assert.equal(out.federated_shopify.configured, false);
    assert.equal(out.live_verified, false);
  }
});

test('the combined checkout and account scopes are confined to one primary hosted Shopify trial', async () => {
  const input = fixture({ MCP_PURCHASE_CLIENT_ID: client, MCP_PURCHASE_AGENT_ID: agent,
    MCP_PURCHASE_AGENT_KEY: 'fixture-primary', MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
    MCP_CATALOG_TESTERS_JSON: 'never-read', SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent,
    SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: 'agent_11223344', RECALL_SERVE_AGENT_IDS: '',
    MCP_OAUTH_ISSUERS_JSON: issuers({ requiredScopes: ['pivota.checkout'] }),
    SHOPIFY_CATALOG_CLIENT_ID: 'private-shop', SHOPIFY_CATALOG_CLIENT_SECRET: 'private-shop-key' });
  delete input.env.MCP_AGENT_ROLLOUT_JSON;
  input.platform = 'chatgpt';
  for (const scope of ['pivota.checkout pivota.account', 'pivota.account pivota.checkout']) {
    const out = await check({ ...input, scope });
    assert.equal(out.hosted.configured, true);
    assert.equal(out.shopify.configured, true);
    assert.equal(out.federated_shopify.configured, false);
    assert.equal(out.commerce_index.configured, false);
    for (const override of [{ MCP_CATALOG_OAUTH_TESTERS_ONLY: '0' }, { SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: '' },
      ...['RECALL_SERVE_AGENT_IDS', 'MCP_FEDERATED_DISCOVERY_AGENT_IDS',
        'SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS', 'SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS']
        .map(k => ({ [k]: agent }))]) {
      assert.equal((await check({ ...input, scope, env: { ...input.env, ...override } })).hosted.configured, false);
    }
  }
  assert.equal(input.env.MCP_CATALOG_TESTERS_JSON, 'never-read');
  for (const scope of ['pivota.account', 'pivota.checkout pivota.discovery', 'pivota.checkout other',
    'pivota.account pivota.checkout other', 'pivota.checkout pivota.checkout']) {
    assert.equal((await check({ ...input, scope })).hosted.configured, false);
  }
});

test('scoped SHOPLINE enrollment checks trusted agent and market without global source, rejecting conflicts and invalid bindings', async () => {
  const validBinding = {
    agent_id: agent,
    slug: 'chanceai',
    source: 'shopline-us:chanceai:sandbox',
    profile_url: 'https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai',
    market: 'US',
    enabled: true,
    max_auth_age_seconds: 86400,
  };
  const scopedEnv = {
    RECALL_SOURCE_SHOPLINE: 'on',
    RECALL_SHOPLINE_AGENT_SCOPED: 'on',
    RECALL_SHOPLINE_AGENT_SOURCES_JSON: JSON.stringify([validBinding]),
  };

  // Valid scoped-only (no RECALL_SHOPLINE_SOURCE required).
  const ok = await check(fixture(scopedEnv));
  assert.deepEqual(ok.shopline, { configured: true, reasons: [] });

  // Legacy global source pointing into reserved shopline-us: namespace fails closed.
  const reservedLegacy = await check(fixture({
    RECALL_SOURCE_SHOPLINE: 'on',
    RECALL_SHOPLINE_SOURCE: 'shopline-us:chanceai:sandbox',
  }));
  assert.deepEqual(reservedLegacy.shopline, { configured: false, reasons: ['shopline_reserved_source'] });

  // Disabled scoped flag or disabled binding.
  const offFlag = await check(fixture({ ...scopedEnv, RECALL_SHOPLINE_AGENT_SCOPED: 'off' }));
  assert.equal(offFlag.shopline.configured, false);
  assert.ok(offFlag.shopline.reasons.includes('shopline_disabled'));
  const offBinding = await check(fixture({
    ...scopedEnv,
    RECALL_SHOPLINE_AGENT_SOURCES_JSON: JSON.stringify([{ ...validBinding, enabled: false }]),
  }));
  assert.equal(offBinding.shopline.configured, false);
  assert.ok(offBinding.shopline.reasons.includes('shopline_binding_disabled'));

  // Duplicate bindings and wrong source fail closed.
  for (const badList of [
    [validBinding, validBinding],
    [{ ...validBinding, source: 'wrong-prefix:chanceai:sandbox' }],
    [{ ...validBinding, profile_url: 'https://ucp.pivota.cc/.well-known/ucp-agent-feed/other' }],
  ]) {
    const bad = await check(fixture({ ...scopedEnv, RECALL_SHOPLINE_AGENT_SOURCES_JSON: JSON.stringify(badList) }));
    assert.equal(bad.shopline.configured, false);
    assert.ok(bad.shopline.reasons.includes('shopline_bindings_invalid'));
  }

  // Wrong market fails closed as unlisted for that market.
  const wrongMarket = await check({ ...fixture(scopedEnv), market: 'CA' });
  assert.equal(wrongMarket.shopline.configured, false);
  assert.ok(wrongMarket.shopline.reasons.includes('shopline_agent_unlisted'));

  // Combining scoped SHOPLINE with MCP_FEDERATED_DISCOVERY_AGENT_IDS is explicitly rejected.
  const fedConflict = await check(fixture({ ...scopedEnv, MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent }));
  assert.equal(fedConflict.shopline.configured, false);
  assert.ok(fedConflict.shopline.reasons.includes('shopline_federation_conflict'));
});
