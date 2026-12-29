'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { legacyClientId, purchaseBindings, purchaseClient } = require('./mcpPurchaseClients');
const { HOSTED_PREPARE_TOOL } = require('./purchaseLinkSchemas');
const { LIMIT, LIST_OPTIONS_AGAIN, validDelay, verificationMessage, buyerGuidance, previewGuidance } = require('./storefrontRefusal');
const isolated = require('./isolatedUrlPilots');
const gemini = require('./geminiReview');
const policy = require('./mcpPlatformPolicy');
const { credentialHeaders } = require('./credentialHeaders');
const { isSandbox, namesSandbox } = require('../config/platform');
const credentials = new AsyncLocalStorage();

function nativePurchaseClient({ req, outcome, door }, env) {
  const c = outcome?.claims;
  return door === 'mcp' && !req.syntheticCaller && outcome?.mode === 'oauth' &&
    env.MCP_PURCHASE_OAUTH_ENABLED === '1' && c?.iss && c.iss === env.MCP_PURCHASE_ISSUER &&
    c.aud && c.aud === env.MCP_PURCHASE_RESOURCE && typeof c.client_id === 'string' && c.client_id;
}

// The same verified OAuth grant gates tools/list and the purchase credentials
// for tools/call. The backend rechecks the signature and active agent binding.
function purchaseGrant(context, env) {
  const client = nativePurchaseClient(context, env);
  if (!client || !context.session?.user_ref) return null;
  const c = context.outcome.claims;
  const token = /^Bearer\s+([^\s]+)$/i.exec(context.req.headers?.authorization?.trim() || '')?.[1];
  if (!token || Buffer.byteLength(token) > 8192 || c.token_type !== 'access' ||
      typeof c.sub !== 'string' || !c.sub.trim() || c.sub.trim().startsWith('mcpguest_') ||
      typeof c.jti !== 'string' || !c.jti ||
      typeof c.scope !== 'string') return null;
  const p = policy.access(context.outcome, env);
  if (p?.geminiReview) return null;
  const name = context.req.body?.params?.name;
  const reading = context.req.body?.method === 'tools/list' || name === 'read_storefront_product' || name === 'search_catalog';
  if (!p || (!p.checkout && c.scope !== 'pivota.discovery') ||
      (!reading && name !== 'get_order' && !p.pilot) ||
      (name === 'get_order' && !p.checkout) ||
      (p.mode === 'off' && name !== 'get_order' && context.req.body?.method !== 'tools/list')) return null;
  const binding = purchaseClient(client, env);
  return binding && { ...binding, token };
}

// History enumerates receipts. A known order is still readable after pilot
// access expires, but enumeration needs a current, explicitly registered
// pilot grant. The same request-local decision gates inventory AND dispatch.
// Reject mixed credentials before selecting any headers for the backend.
function historyAllowed({ req, outcome, session, door }, grant, env) {
  if (env.AGENPAZ_ORDER_HISTORY_ENABLED !== '1' || isSandbox(env) ||
      door !== 'mcp' || req.syntheticCaller || !session?.user_ref) return false;
  const headers = credentialHeaders(req);
  if (!headers) return false;
  const count = name => Number(headers.has(name));
  if (['authorization', 'x-agent-api-key', 'x-agent-user-jwt']
    .some(name => String(req.headers?.[name] || '').includes(','))) return false;
  if (['x-checkout-token', 'x-api-key', 'x-pivota-purchase-oauth', 'x-pivota-buyer-token', 'x-buyer-ref']
    .some(count)) return false;
  if (count('authorization') + count('x-agent-api-key') !== 1) return false;
  const hosted = outcome?.mode === 'oauth';
  const agent = hosted ? grant?.agentId : req.invokeAuth?.agent_id;
  if (isolated.reservedAgent(agent) || !policy.managedPartner(agent, env)) return false;
  if (hosted) {
    return count('authorization') === 1 && count('x-agent-user-jwt') === 0 &&
      policy.access(outcome, env)?.pilot === true;
  }
  const auth = req.invokeAuth;
  return auth.auth_mode === 'api_key' && !!auth.raw_token && !auth.auth_degraded &&
    !['configured_service_key', 'emergency_fallback'].includes(auth.introspect_auth_source) &&
    count('x-agent-user-jwt') === 1 && session.agent_id === agent && !!session.acp_session_id &&
    policy.partnerAccess(agent, session, env)?.pilot === true;
}

// Register hosted search separately from direct API-key distribution. No
// change to attribution, service credentials, partner identity or checkout.
// Resolved only after channel verification and policy admission. Source
// allowlists remain independent and recheck the agent at each search.
// MCP_CATALOG_OAUTH_CLIENT_IDS admits everybody signed in to a client. While MCP_CATALOG_OAUTH_TESTERS_ONLY is set (any
// value but empty or 0), only people with a current grant in MCP_CATALOG_TESTERS_JSON for that agent are admitted.
const testersOnly = env => !['', '0'].includes(String(env.MCP_CATALOG_OAUTH_TESTERS_ONLY ?? '').trim());

// The primary signed-in client can request checkout and account together.
// Only the isolated Shopify trial accepts that combination. It must never
// expose a new identity to a direct, ranked or federated source.
function hostedSearchScope(scope, client, env) {
  if (scope === 'pivota.discovery' || scope === 'pivota.checkout') return true;
  if (scope !== 'pivota.checkout pivota.account' && scope !== 'pivota.account pivota.checkout') return false;
  // Compare the same trimmed legacy agent ID that purchaseBindings uses.
  const id = typeof env.MCP_PURCHASE_AGENT_ID === 'string' ? env.MCP_PURCHASE_AGENT_ID.trim() : '';
  return client === legacyClientId(env) && env.MCP_CATALOG_OAUTH_TESTERS_ONLY === '1' &&
    !!id && env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS === id &&
    ['SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS', 'SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS',
      'MCP_FEDERATED_DISCOVERY_AGENT_IDS', 'RECALL_SERVE_AGENT_IDS'].every(name =>
      !String(env[name] || '').split(',').some(entry => entry.trim() === id));
}

function hostedSearchAgent(context, env) {
  const { req, outcome, session } = context;
  const client = nativePurchaseClient(context, env);
  const ids = env.MCP_CATALOG_OAUTH_CLIENT_IDS;
  const headers = credentialHeaders(req);
  if (!client || isSandbox(env) || typeof ids !== 'string' || ids.length > 8192 ||
      !ids.split(',').some(id => id.trim() === client) ||
      session?.identity_source !== 'mcp_oauth' || session?.identity_diagnostics?.verified !== true ||
      !hostedSearchScope(outcome.claims.scope, client, env) ||
      !headers || headers.size !== 1 || !headers.has('authorization')) return null;
  const agent = purchaseGrant(context, env)?.agentId || null;
  if (isolated.reservedAgent(agent)) return null;
  return agent && testersOnly(env) && !policy.approved(agent, outcome.claims, env, Date.now(), 'search') ? null : agent;
}

// The hosted-only pilot also checks a grant after the two searches finish.
// Retain just its verified identity fields for that request, never a bearer token.
function catalogIdentity(context, env) {
  const id = hostedSearchAgent(context, env);
  // Preserve the original search policy for unrelated clients and sources.
  const hosted = env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS;
  if (!id || env.MCP_CATALOG_OAUTH_TESTERS_ONLY !== '1' || typeof hosted !== 'string' ||
      hosted.length > 8192 || !hosted.split(',').some(entry => entry.trim() === id)) {
    return { catalogAgentId: id };
  }
  const { iss, aud, client_id, sub, scope, exp } = context.outcome.claims;
  const claims = { iss, aud, client_id, sub, scope };
  return { catalogAgentId: id, testerActive: () => {
    const clients = env.MCP_CATALOG_OAUTH_CLIENT_IDS;
    const now = Date.now();
    const profile = policy.access({ mode: 'oauth', claims }, env, now);
    return !namesSandbox(env) && env.MCP_OAUTH_ENABLED === '1' && env.MCP_PURCHASE_RESOURCE === aud &&
      (!env.MCP_OAUTH_RESOURCE || env.MCP_OAUTH_RESOURCE === aud) && (!exp || exp > now / 1000) &&
      profile?.agent === id && !profile.urlPilot && ['discovery', 'pilot', 'pilot_open'].includes(profile.mode) &&
      testersOnly(env) && typeof clients === 'string' && clients.length <= 8192 &&
      clients.split(',').some(c => c.trim() === client_id) && env.MCP_PURCHASE_OAUTH_ENABLED === '1' &&
      env.MCP_PURCHASE_ISSUER === iss && purchaseClient(client_id, env)?.agentId === id &&
      hostedSearchScope(scope, client_id, env) && policy.approved(id, claims, env, now, 'search');
  } };
}

function catalogAgentId() {
  const state = credentials.getStore();
  if (state?.testerActive && !state.testerActive()) return null;
  return state?.catalogAgentId || null;
}

// Unlike catalogAgentId(), require the tester grant at entry AND at reply.
// A client that was only eligible for ordinary search cannot opt in mid-call.
function activeCatalogTesterId() {
  const state = credentials.getStore();
  return state?.testerActive?.() === true ? state.catalogAgentId : null;
}

// Never attach keys to the session, shared invoke context, trace, tool
// arguments or ordinary checkout. An empty headers object, unlike null,
// prohibits fallback to the direct partner channel.
// Never switch enforcement on for other callers here. A new pilot remains
// receipt-only until its actual, non-exempt limiter bucket has both bounds.
// Return the expected id privately to recheck the same bucket at admission.
function pilotLimits(req, profile, outcome, env) {
  const { readCallerLimitsConfig, urlPilotPostgres, urlPilotQuotaConfigured } = require('../guardrails/mcpCallerLimitsConfig');
  const { resolveDoorCaller } = require('../guardrails/mcpCallerLimits');
  try {
    const config = readCallerLimitsConfig(env);
    const caller = resolveDoorCaller(req, { config });
    const id = outcome.mode === 'oauth' ? `oauth:${outcome.claims.iss}#${outcome.claims.client_id}` : `agent:${profile.agent}`;
    if (caller.tier !== 'partner' || caller.id !== id || !urlPilotQuotaConfigured(id, config, env)) return null;
    if (!profile.isolated) return { quotaCaller: id };
    const { rpm, concurrency } = config.overrides.get(id);
    if (profile.geminiReview && (rpm > 60 || concurrency > 2)) return null;
    if (env.MCP_URL_PILOT_ATOMIC_ENABLED !== '1' || rpm > 600 || concurrency > 20 ||
        !urlPilotPostgres(env)) return null;
    return { quotaCaller: id, atomicQuota: { agent: profile.agent, rpm, concurrency } };
  } catch {
    return null;
  }
}

function pilotChannel(profile, context, env = process.env) {
  if (!profile?.urlPilot) return profile;
  const { req, outcome, door } = context;
  const headers = credentialHeaders(req);
  const auth = req.invokeAuth;
  if (profile.geminiReview) {
    const limits = profile.readAllowed && req.path === gemini.path && door === 'mcp' && outcome.mode === 'oauth' &&
      gemini.bearerOnly(req) && pilotLimits(req, profile, outcome, env);
    return limits ? { ...profile, ...limits } : { ...profile, readAllowed: false };
  }
  const valid = ['1', 'true', 'yes', 'on'].includes(String(env.AGENT_PURCHASE_ORDER_READ_ENABLED).trim().toLowerCase()) &&
    headers && door === 'mcp' && !req.syntheticCaller && !isSandbox(env) && profile.checkout &&
    (outcome.mode === 'oauth'
      ? headers.size === 1 && headers.has('authorization') && purchaseGrant(context, env)?.agentId === profile.agent
      : headers.size === 2 && headers.has('x-agent-api-key') && headers.has('x-agent-user-jwt') &&
        auth?.agent_id === profile.agent && auth.auth_mode === 'api_key' && !!auth.raw_token && !auth.auth_degraded &&
        !['configured_service_key', 'emergency_fallback', 'internal_trusted_key'].includes(auth.introspect_auth_source));
  if (!valid) return { ...profile, pilot: false, checkout: false };
  if (!profile.pilot) return profile;
  const limits = pilotLimits(req, profile, outcome, env);
  return limits ? { ...profile, ...limits } : { ...profile, pilot: false };
}

function urlPilotMode() {
  return credentials.getStore()?.urlMode;
}

function suppressTrialCart() {
  return credentials.getStore()?.noTrialCart === true;
}

function withPurchaseIdentity(context, run, env = process.env) {
  const { req, outcome, session } = context;
  // The Shopify supplement and federation have independent lists. Both need
  // the same verified search identity for tools/list as for search_catalog.
  // Each catalog view still decides whether to advertise its own capability.
  const listCatalog = req.body?.method === 'tools/list' && outcome?.mode === 'oauth' &&
    (env.MCP_FEDERATED_DISCOVERY_AGENT_IDS || env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS);
  const ordinary = (historyGranted = false) => credentials.run(
    { headers: outcome?.mode === 'oauth' ? {} : null, historyGranted,
      ...(listCatalog ? catalogIdentity(context, env) : {}) }, () => run(session));
  if (context.profile?.geminiReview || (outcome?.mode === 'oauth' && gemini.applies(outcome.claims))) {
    // Never install the purchase pilot session or catalog/history permissions.
    const profile = context.profile;
    if (req.body?.method !== 'tools/call') return credentials.run({ headers: {} }, () => run(session));
    const grant = context.door === 'mcp' && req.path === gemini.path && outcome?.mode === 'oauth' &&
      session?.user_ref && profile?.geminiReview &&
      profile.mode === 'gemini_review' && profile.readAllowed && profile.atomicQuota?.agent === profile.agent &&
      require('./urlPilotDispatch').isolatedPilot() &&
      gemini.readCredential(req, outcome.claims, policy.access(outcome, env), env);
    if (!grant || grant.agentId !== profile.agent) {
      throw new Error('Product read unavailable');
    }
    const { iss, client_id, sub, jti } = outcome.claims;
    const acp_session_id = createHash('sha256').update(JSON.stringify([iss, client_id, sub, jti])).digest('hex');
    const headers = { 'X-API-Key': grant.key, 'X-Pivota-Purchase-OAuth': grant.token };
    return credentials.run({ headers, urlMode: profile.mode },
      () => run({ ...session, agent_id: grant.agentId, acp_session_id }));
  }
  if (req.body?.method === 'tools/list' && env.AGENPAZ_ORDER_HISTORY_ENABLED === '1') {
    return ordinary(historyAllowed(context, purchaseGrant(context, env), env));
  }
  if (req.body?.method !== 'tools/call') return ordinary();
  const { name, arguments: args } = req.body.params || {};
  if (name === 'search_catalog' && outcome?.mode === 'oauth') {
    return credentials.run({ headers: {}, ...catalogIdentity(context, env) }, () => run(session));
  }
  const urlMode = context.profile?.urlPilot ? context.profile.mode : undefined;
  const pilotSession = urlMode ? { ...session, url_purchase_pilot: true, hosted_purchase: true } : session;
  if (urlMode === 'url_partner') return credentials.run({ headers: null, urlMode }, () => run(pilotSession));
  const history = name === 'list_recent_orders';
  if ((!history && !['read_storefront_product', 'prepare_purchase', 'start_purchase', 'add_delivery_details', 'get_order'].includes(name)) ||
      (['get_order', 'add_delivery_details'].includes(name) && (typeof args?.order_id !== 'string' || !/^(?:pp|ap)_[0-9a-f]{24}$/.test(args.order_id))) ||
      // `collect_shipping` is the tool's to accept or refuse (its own dial): no credential is chosen by it.
      (name === 'start_purchase' && (!args?.product_url || ['merchant_id', 'product_id', 'payment_preference']
        .some(field => Object.hasOwn(args, field))))) return ordinary();
  const grant = purchaseGrant(context, env);
  const historyGranted = history && historyAllowed(context, grant, env);
  if (!grant || (history && !historyGranted)) return ordinary(historyGranted);
  const { agentId: agent, key, token } = grant;
  const c = outcome.claims;
  // Bind a stateless call to the verified grant, never a caller's session header.
  const sid = createHash('sha256').update(JSON.stringify([c.iss, c.client_id, c.sub, c.jti])).digest('hex');
  const headers = { 'X-API-Key': key, 'X-Pivota-Purchase-OAuth': token };
  // Keep this opt-out for every attempt in this tool call, even after a
  // withdrawal. Never attach the trial to the session or share search access.
  const now = Date.now();
  const noTrialCart = name === 'prepare_purchase' && !urlMode && args?.market_country === 'US' && args.quantity === 1 &&
    c.client_id === legacyClientId(env) && env.SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS === agent &&
    context.originalHostedScope?.(env, now) === true && policy.approved(agent, c, env, now, 'search');
  // An independently matched trial buyer with ambiguous credentials may not
  // fall back to a cart-capable preview. Install no purchase credentials.
  if (noTrialCart && catalogIdentity(context, env).testerActive?.() !== true) return ordinary();
  return credentials.run({ headers, historyGranted, urlMode, noTrialCart },
    () => run({ ...pilotSession, agent_id: agent, acp_session_id: sid, hosted_purchase: true }));
}

function purchaseHeaders(fallback) {
  return credentials.getStore()?.headers || fallback();
}

function recentOrdersAllowed() {
  return credentials.getStore()?.historyGranted === true;
}

// Hosted clients may collapse MCP tool errors into INVALID_ARGUMENT.
// A definite store refusal is a completed read with no verified selection. Project
// only the canonical purchase errors produced by toToolError. Never return raw
// exception messages, merchant data, request arguments or authority to buy.
function hostedPreviewResult(out, context, env = process.env) {
  const rpc = context.req.body;
  const result = out?.body?.result;
  if (rpc?.method !== 'tools/call' || rpc.params?.name !== 'prepare_purchase' ||
      out?.status !== 200 || out.body?.error || result?.isError !== true ||
      result.structuredContent !== undefined || result.content?.length !== 1 ||
      result.content[0]?.type !== 'text' || !purchaseGrant(context, env)) return out;
  let error;
  try { error = JSON.parse(result.content[0].text)?.error; } catch { return out; }
  const detail = error?.detail;
  const outcome = {};
  if (error?.code === 'STORE_CHECK_RATE_LIMITED' && error.retriable === true &&
      detail?.reason === LIMIT && validDelay(detail.retry_after_seconds)) {
    Object.assign(outcome, {
      status: 'rate_limited', reason: LIMIT, retriable: true, retry_after_seconds: detail.retry_after_seconds,
      message: 'Store checks are rate limited.',
      recovery: 'Do not start a purchase. Wait at least retry_after_seconds before repeating prepare_purchase.',
    });
  } else if (error?.code === 'OPERATION_NOT_ALLOWED' && detail?.reason === 'row_variant_unverified') {
    const message = verificationMessage(detail.verification_reason);
    if (!message) return out;
    Object.assign(outcome, {
      status: 'not_verified', reason: detail.verification_reason, retriable: false, message,
      recovery: 'Do not start a purchase. A new prepare_purchase must verify the exact item and price first.',
    });
  } else return out;
  // Rebuild from the canonical reason even if the incoming error carries suggestions.
  const guidance = buyerGuidance(outcome.reason);
  if (!guidance) return out;
  Object.assign(outcome, guidance);
  outcome.recovery += previewGuidance(guidance);
  // The tool says this only when naming no option can help (purchaseLink.js listsOptionsWithout).
  if (typeof error.recovery === 'string' && error.recovery.endsWith(LIST_OPTIONS_AGAIN)) outcome.recovery += ` ${LIST_OPTIONS_AGAIN}`;
  if (result._meta?.sandbox === true) outcome.sandbox = true;
  const projected = {
    content: [{ type: 'text', text: JSON.stringify(outcome) }], structuredContent: outcome,
    ...(outcome.sandbox ? { _meta: { sandbox: true } } : {}),
  };
  return { ...out, body: { ...out.body, result: projected } };
}

// The route must filter discovery even if a general OAuth grant can list
// ordinary commerce tools. Preserve get_order for ordinary non-purchase orders.
function purchaseToolsForSession(out, context, env = process.env) {
  return policy.filter(projectSession(out, context, env), policy.access(context.outcome, env));
}

function projectSession(out, context, env) {
  const tools = out?.body?.result?.tools;
  if (context.door !== 'mcp' || context.outcome?.mode !== 'oauth' || !Array.isArray(tools)) return out;
  const granted = purchaseGrant(context, env);
  if (granted && tools.some(t => t.name === 'prepare_purchase') &&
      tools.some(t => t.name === 'start_purchase' && t.inputSchema?.oneOf && t.inputSchema?.properties?.product_url)) {
    return purchaseClientTools(out, context, env);
  }
  const filtered = tools.filter(tool => !['prepare_purchase', 'start_purchase', 'add_delivery_details'].includes(tool.name)
    && (granted || tool.name !== 'read_storefront_product'));
  if (filtered.length === tools.length) return out;
  return { ...out, body: { ...out.body, result: { ...out.body.result, tools: filtered } } };
}

// The contact fields as every signed-in host sees them while the listing offers the buyer page's address form (the
// `collect_shipping` it lists, commerceToolSurface.js productLinkStartTool). Flat on purpose: a top-level oneOf, or a
// field that is only ever `true`, is refused, dropped or misread by some hosts and model APIs, so the two ways are
// told in words and checked by the tool, whose refusal names the field to change.
// Short on purpose: with every optional sentence on, the whole description must fit 1,024 characters (some model APIs
// refuse or cut a longer one; tests/integration/mcp_purchase_oauth_clients.node.test.cjs).
const FORM_NOTE = 'Set collect_shipping to true so the buyer enters their email and US address there. Then omit customer_email ' +
  'and shipping_address and do not ask for them in chat. If they already gave both in chat, send both instead. ' +
  'Keep the same choice on retries. ';
// While the listing has add_delivery_details (the chat may add them later too), both ways are offered as equals.
const BOTH_WAYS_NOTE = 'The buyer gives their email and US address in chat or on AgenPaz: offer both. In chat: send both here. ' +
  'On AgenPaz: Set collect_shipping to true and omit both. If they then give them in chat, use add_delivery_details. ' +
  'Keep the same choice on retries. ';
const formFields = ({ customer_email: email, shipping_address: address }, bothWays) => ({
  collect_shipping: { type: 'boolean',
    description: (bothWays ? 'Set to true if the buyer would rather enter' : 'Set to true so the buyer enters')
      + ' their email and US delivery address on AgenPaz. Then omit customer_email and shipping_address.' },
  customer_email: { ...email, description: 'Omit with collect_shipping. Otherwise required unless the verified credential provides it.' },
  shipping_address: { ...address, description: 'Omit with collect_shipping. Otherwise the full US address the buyer already gave in this chat.' },
});

// Schema projection only, never an access check. Some clients render just
// the oneOf branches, so project the hosted URL schema: the full address, and
// the buyer page's form as the other way while the listing offers it.
function purchaseClientTools(out, context, env = process.env) {
  const client = nativePurchaseClient(context, env);
  const legacy = client === legacyClientId(env);
  const result = out?.body?.result;
  const bothWays = Array.isArray(result?.tools) && result.tools.some(t => t.name === 'add_delivery_details');
  if (!client || (!legacy && !purchaseBindings(env).has(client)) ||
      !Array.isArray(result?.tools) || !result.tools.some(t => t.name === 'prepare_purchase')) return out;
  const tools = result.tools.map(tool => {
    if (tool.name === 'prepare_purchase') {
      const read = tool.inputSchema?.properties?.market_country?.enum ? HOSTED_PREPARE_TOOL : tool;
      return { ...tool, inputSchema: read.inputSchema, description: read.description };
    }
    if (tool.name !== 'start_purchase') return tool;
    const schema = tool.inputSchema;
    if (!schema?.oneOf || !schema.properties?.product_url) return tool;
    const { merchant_id, product_id, payment_preference, collect_shipping: form, ...listed } = schema.properties;
    const fields = form ? { ...listed, ...formFields(listed, bothWays) } : listed;
    const address = fields.shipping_address;
    return {
      ...tool,
      annotations: legacy ? tool.annotations : { ...tool.annotations, readOnlyHint: false, destructiveHint: true },
      description: 'Start one US purchase after prepare_purchase and explicit buyer approval of the item and price. ' +
        'Use the same URL, variant and quantity. Copy consent_version unchanged. Only the buyer accepts terms and pays on AgenPaz. ' +
        (form ? (bothWays ? BOTH_WAYS_NOTE : FORM_NOTE) : '') +
        'Use a new idempotency_key only for a different purchase the buyer asked for, never while an earlier purchase of the item is open or its outcome is unknown. Retry a purchase with its own key and identical arguments. ' +
        'Give the buyer the complete agenpas_url verbatim, including its fragment. If pending, poll get_order using order_id. ' +
        'If reconciliation_required is true or retry_allowed is false, only poll get_order.' +
        (env.AGENPAZ_ORDER_TRACKING_ENABLED === '1'
          ? ' On confirmation, give the receipt only. A checkout_reference can differ from the store order number in email. Use order_id for lookups.' : ''),
      inputSchema: {
        type: 'object', additionalProperties: false,
        required: [...new Set([...schema.required, 'merchant_domain', 'product_url', 'variant_id',
          ...(form ? [] : ['shipping_address'])])],
        properties: {
          ...fields,
          expected_currency: { type: 'string', const: 'USD' },
          // Use the same URL selector the gateway listed. OAuth projects out the catalog branch only.
          variant_id: fields.variant_id?.pattern ? fields.variant_id : { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
          shipping_address: { ...address, properties: { ...address.properties, country: { type: 'string', const: 'US' } } },
        },
      },
    };
  });
  return { ...out, body: { ...out.body, result: { ...result, tools } } };
}

module.exports = { pilotChannel, urlPilotMode, suppressTrialCart, catalogAgentId, activeCatalogTesterId, testersOnly, hostedSearchScope, withPurchaseIdentity, purchaseHeaders, recentOrdersAllowed, purchaseToolsForSession, purchaseClientTools, hostedPreviewResult };
