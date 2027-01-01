'use strict';

// Controller-only, offline. Supply one private {client_id, agent_id, platform, env}
// object on stdin. Use distinct opaque fixture values for secret slots, preserving
// missing / duplicate values. No JWTs, user records, dotenv or deployment access.
const { createHash } = require('node:crypto');
const { shopifyQueriesWithheld } = require('../src/config/sandbox');
const { namesSandbox } = require('../src/config/platform');
const { purchaseBindings, purchaseClient } = require('../src/services/mcpPurchaseClients');
const identity = require('../src/services/mcpPurchaseIdentity');
const policy = require('../src/services/mcpPlatformPolicy');
const {
  createShoplineSource,
  isReservedScopedSource,
  parseAgentBindings,
  resolveShoplineAgentBinding,
  scopedModeConfigured,
} = require('../src/services/recallShopline');
const { createAffiliateSource } = require('../src/services/recallAffiliate');
const { cloudRunAudience } = require('../src/services/cloudRunIdentityToken');

function status(checks) {
  const reasons = Object.keys(checks).filter(code => !checks[code]);
  return { configured: !reasons.length, reasons };
}

function validUrl(value, protocols) {
  try {
    const url = new URL(value);
    return !!url.hostname && protocols.includes(url.protocol) &&
      (url.protocol !== 'https:' || (!url.username && !url.password));
  } catch { return false; }
}

// Match the authenticated host client's profile checks without sending a request.
function validShopifyProfile(value) {
  if (!validUrl(value, ['https:']) || value.length > 4096) return false;
  const { port, hostname } = new URL(value);
  return !port && /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(hostname);
}

// Use the native verifier factory for configuration validation only. Its JWKS
// resolver is lazy. Never invoke the verifier or try to obtain a key or token.
async function oauthConfig(env, scope) {
  const { createMcpAccessTokenVerifier, buildProtectedResourceMetadata } =
    await import('../safety-kernel/src/identity/mcpOAuthResourceServer.js');
  const resource = env.MCP_OAUTH_RESOURCE?.trim();
  const iss = env.MCP_PURCHASE_ISSUER;
  try {
    const servers = env.MCP_OAUTH_AUTHORIZATION_SERVERS?.trim() || env.MCP_OAUTH_ISSUER?.trim();
    const authorizationServers = servers.startsWith('[') ? JSON.parse(servers)
      : servers.split(',').map(s => s.trim()).filter(Boolean);
    const metadata = buildProtectedResourceMetadata({ resource, authorizationServers });
    const raw = [env.MCP_OAUTH_ISSUERS_JSON, env.IDENTITY_ISSUERS_JSON,
      env.AGENT_CHECKOUT_IDENTITY_ISSUERS_JSON, env.PIVOTA_IDENTITY_ISSUERS_JSON].find(s => s?.trim());
    const issuers = JSON.parse(raw);
    createMcpAccessTokenVerifier({ issuers, resource });
    const issuer = issuers.find(entry => entry.iss === iss);
    return resource === env.MCP_PURCHASE_RESOURCE && metadata.authorization_servers.includes(iss) &&
      !!issuer && (!issuer.jwks || issuer.jwks.keys.length > 0) &&
      [].concat(issuer.requiredScopes ?? []).every(s => typeof scope === 'string' && scope.split(' ').includes(s));
  } catch { return false; }
}

// Model a signed-in search *after* token verification. This exercises the same
// request-local binding as /mcp without enrolling a client or granting review.
function searchAgent(env, client, scope, servedAgentIdOf) {
  const context = {
    door: 'mcp',
    req: { headers: { authorization: 'Bearer offline-fixture' },
      body: { method: 'tools/call', params: { name: 'search_catalog' } } },
    outcome: { mode: 'oauth', claims: { client_id: client, iss: env.MCP_PURCHASE_ISSUER,
      aud: env.MCP_PURCHASE_RESOURCE, sub: 'offline', jti: 'fixture', token_type: 'access', scope } },
    session: { user_ref: 'offline', identity_source: 'mcp_oauth', identity_diagnostics: { verified: true } },
  };
  return identity.withPurchaseIdentity(context, () =>
    servedAgentIdOf({ auth_mode: 'mcp_oauth', hostedAgentId: identity.catalogAgentId }), env);
}

async function checkHostedCatalogEnrollment(input) {
  const { client_id: client, agent_id: agent, platform, scope = 'pivota.discovery', env: settings } = input;
  if (![client, agent, platform].every(s => typeof s === 'string' && s.trim()) ||
      !settings || typeof settings !== 'object' || Array.isArray(settings) ||
      Object.values(settings).some(v => typeof v !== 'string')) throw new Error('invalid_input');
  const env = Object.assign(Object.create(null), settings);
  // A discovery probe never needs a private buyer or reviewer registry.
  delete env.MCP_PILOT_BUYERS_JSON;
  // Reported, not probed: who the testers are stays private.
  const testers_only = identity.testersOnly(env);
  delete env.MCP_CATALOG_OAUTH_TESTERS_ONLY;
  delete env.MCP_CATALOG_TESTERS_JSON;
  delete env.MCP_REVIEWERS_JSON;
  const { recallAgentIds } = await import('../mcp-server/src/recallServeDoor.js');
  const { servedAgentIdOf, serveAgentIds, hostedTesterListed, AGENT_ID_RE } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const binding = purchaseBindings(env).get(client);
  const registered = binding && policy.profile(binding.agentId, env, binding);
  const rollout = registered && !['off', 'review'].includes(registered.mode);
  const key = purchaseClient(client, env);
  // Never inspect or use a real tester row. A dual-scope identity is only
  // admissible in the hosted trial, so model that trial with a synthetic row.
  const scopeAllowed = identity.hostedSearchScope(scope, client, settings);
  if (scopeAllowed && scope.includes(' ')) {
    const digest = createHash('sha256').update(JSON.stringify(
      ['search-v1', agent, env.MCP_PURCHASE_ISSUER, client, 'offline'])).digest('hex');
    const now = Math.floor(Date.now() / 1000);
    env.MCP_CATALOG_OAUTH_TESTERS_ONLY = '1';
    env.MCP_CATALOG_TESTERS_JSON = JSON.stringify([[digest, now - 60, now + 60, true]]);
  }
  const hosted = status({
    sandbox: !namesSandbox(env),
    native_door_disabled: env.AGENT_CHECKOUT_STRICT?.trim() === '1',
    oauth_disabled: env.MCP_OAUTH_ENABLED?.trim() === '1' && env.MCP_PURCHASE_OAUTH_ENABLED === '1',
    oauth_config_mismatch: await oauthConfig(env, scope),
    invalid_binding: AGENT_ID_RE.test(agent) && binding?.agentId === agent,
    missing_or_reused_key: !!key,
    platform_mismatch: registered?.platform === platform && platform !== 'chance',
    rollout_disabled_or_review_only: rollout,
    unsupported_scope: scopeAllowed,
    hosted_search_not_admitted: rollout && searchAgent(env, client, scope, servedAgentIdOf) === agent,
  });
  const catalogKey = env.PIVOTA_API_KEY?.trim();
  const common = {
    hosted_unavailable: hosted.configured,
    backend_url_invalid: validUrl(env.PIVOTA_API_BASE, ['https:']),
    catalog_service_unconfigured: !!catalogKey &&
      (env.API_MODE || 'REAL').trim().toUpperCase() === 'REAL',
    catalog_key_reused: !catalogKey || !Object.entries(env).some(([name, value]) =>
      /^MCP_PURCHASE_AGENT_KEY(?:_|$)/.test(name) && value.trim() === catalogKey),
    database_unconfigured: validUrl(env.DATABASE_URL, ['postgres:', 'postgresql:']),
  };
  const commerce_index = status({ ...common, recall_agent_unlisted: recallAgentIds(env).has(agent) });

  // Ranked results can come from the existing index with both optional feeds off.
  // Exercise the actual first-page source gates. No SQL is executed.
  const plain = { query: 'fixture', market: 'US' };
  const market = input.market ?? plain.market;
  const noDb = () => { throw new Error('offline_only'); };
  const federatedIds = env.MCP_FEDERATED_DISCOVERY_AGENT_IDS;
  const federatedAgentListed = typeof federatedIds === 'string' && federatedIds.length <= 8192 &&
    federatedIds.split(',').some(id => id.trim() === agent);

  let shopline;
  if (scopedModeConfigured(env)) {
    const parsedBindings = parseAgentBindings(env);
    const agentBinding = parsedBindings ? parsedBindings.find(b => b.agent_id === agent && b.market === market) : null;
    const scopedFlagOn = env.RECALL_SOURCE_SHOPLINE === 'on' && env.RECALL_SHOPLINE_AGENT_SCOPED === 'on' && !namesSandbox(env);
    shopline = status({
      ranked_search_unavailable: commerce_index.configured,
      shopline_disabled: scopedFlagOn,
      // Federated discovery routes listed agents through rankedPrimary (extraSources: []), which excludes SHOPLINE.
      shopline_federation_conflict: !federatedAgentListed,
      shopline_bindings_invalid: parsedBindings !== null,
      shopline_agent_unlisted: parsedBindings === null || Boolean(agentBinding),
      shopline_binding_disabled: !agentBinding || agentBinding.enabled === true,
      shopline_source_unready: !scopedFlagOn || !agentBinding || agentBinding.enabled !== true
        || (Boolean(resolveShoplineAgentBinding(env, agent, market))
          && createShoplineSource(noDb, env).enabled({ ...plain, market }, { agentId: agent })),
    });
  } else {
    shopline = status({
      ranked_search_unavailable: commerce_index.configured,
      shopline_disabled: createShoplineSource(noDb, env).enabled(plain),
      shopline_source_missing: !!env.RECALL_SHOPLINE_SOURCE?.trim(),
      shopline_reserved_source: !isReservedScopedSource(env.RECALL_SHOPLINE_SOURCE),
    });
  }
  const affiliate = status({
    ...common,
    // Affiliate federation uses the private agent/market grant, not the ranked-search list.
    affiliate_unavailable: !namesSandbox(env) &&
      createAffiliateSource(noDb, env, () => agent).enabled({ ...plain, market }),
  });

  // Assess authenticated supplemental results independently of ranked search.
  const profile = env.UCP_AGENT_PROFILE_URL || env.SHOPIFY_CATALOG_DRAFT_PROFILE_URL ||
    'https://ucp.pivota.cc/.well-known/ucp-agent';
  const shopify = status({
    ...common,
    shopify_agent_unlisted: serveAgentIds(env).has(agent) || hostedTesterListed(settings, agent),
    shopify_query_withheld: !shopifyQueriesWithheld(env),
    shopify_credentials_missing: !!env.SHOPIFY_CATALOG_CLIENT_ID?.trim() && !!env.SHOPIFY_CATALOG_CLIENT_SECRET?.trim(),
    shopify_profile_invalid: validShopifyProfile(profile),
  });
  // Existing hosted Shopify eligibility is independent of federated discovery.
  const federated_shopify = status({
    shopify_unavailable: shopify.configured && serveAgentIds(env).has(agent),
    federation_agent_unlisted: federatedAgentListed,
  });
  // #2776 is optional. Never instantiate a cloud provider or read metadata.
  let proofReader = false;
  try { proofReader = !!require.resolve('../mcp-server/src/recallSellerProof.js'); } catch { /* absent */ }
  const seller_proof = status({
    ranked_search_unavailable: commerce_index.configured,
    proof_reader_absent: proofReader,
    proof_disabled: env.RECALL_SELLER_PROOF === 'on',
    ops_audience_invalid: !!cloudRunAudience(env.PIVOTA_OPS_OIDC_AUDIENCE),
  });
  return { live_verified: false, testers_only, hosted, commerce_index, shopline, affiliate, shopify, federated_shopify, seller_proof };
}

module.exports = { checkHostedCatalogEnrollment };

if (require.main === module) {
  (async () => {
    if (process.argv.length !== 2 || process.stdin.isTTY) throw new Error('stdin_required');
    const report = await checkHostedCatalogEnrollment(JSON.parse(require('node:fs').readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify(report) + '\n');
    process.exitCode = report.commerce_index.configured ? 0 : 1;
  })().catch(() => {
    process.stdout.write('{"live_verified":false,"configured":false,"reasons":["invalid_input_or_check_failed"]}\n');
    process.exitCode = 2;
  });
}
