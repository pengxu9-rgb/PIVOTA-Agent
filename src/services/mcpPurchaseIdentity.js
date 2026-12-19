'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { legacyClientId, purchaseBindings, purchaseClient } = require('./mcpPurchaseClients');
const { GUEST_PREPARE_TOOL } = require('./purchaseLinkSchemas');
const { LIMIT, validDelay, verificationMessage, buyerGuidance, previewGuidance } = require('./storefrontRefusal');
const policy = require('./mcpPlatformPolicy');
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
      typeof c.sub !== 'string' || !c.sub.trim() || c.sub.startsWith('mcpguest_') ||
      typeof c.jti !== 'string' || !c.jti ||
      typeof c.scope !== 'string') return null;
  const p = policy.access(context.outcome, env);
  const name = context.req.body?.params?.name;
  const reading = context.req.body?.method === 'tools/list' || name === 'read_storefront_product';
  if (!p || (!p.checkout && c.scope !== 'pivota.discovery') ||
      (!reading && name !== 'get_order' && !p.pilot) ||
      (name === 'get_order' && !p.checkout) ||
      (p.mode === 'off' && name !== 'get_order' && context.req.body?.method !== 'tools/list')) return null;
  const binding = purchaseClient(client, env);
  return binding && { ...binding, token };
}

// Only the two purchase clients consult this store. Never attach keys to the
// session, shared invoke context, trace, tool arguments or ordinary checkout.
function withPurchaseIdentity(context, run, env = process.env) {
  const { req, outcome, session } = context;
  // Ineligible OAuth callers can never fall through to partner credentials.
  const ordinary = () => credentials.run(outcome?.mode === 'oauth' ? {} : null, () => run(session));
  if (req.body?.method !== 'tools/call') return ordinary();
  const { name, arguments: args } = req.body.params || {};
  if (!['read_storefront_product', 'prepare_purchase', 'start_purchase', 'get_order'].includes(name) ||
      (name === 'get_order' && (typeof args?.order_id !== 'string' || !/^(?:pp|ap)_[0-9a-f]{24}$/.test(args.order_id))) ||
      (name === 'start_purchase' && (!args?.product_url || ['collect_shipping', 'merchant_id', 'product_id',
        'payment_preference'].some(field => Object.hasOwn(args, field))))) return ordinary();
  const grant = purchaseGrant(context, env);
  if (!grant) return ordinary();
  const { agentId: agent, key, token } = grant;
  const c = outcome.claims;
  // Bind a stateless call to the verified grant, never a caller's session header.
  const sid = createHash('sha256').update(JSON.stringify([c.iss, c.client_id, c.sub, c.jti])).digest('hex');
  return credentials.run({ 'X-API-Key': key, 'X-Pivota-Purchase-OAuth': token },
    () => run({ ...session, agent_id: agent, acp_session_id: sid, hosted_purchase: true }));
}

function purchaseHeaders(fallback) {
  return credentials.getStore() || fallback();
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
  const filtered = tools.filter(tool => !['prepare_purchase', 'start_purchase'].includes(tool.name)
    && (granted || tool.name !== 'read_storefront_product'));
  if (filtered.length === tools.length) return out;
  return { ...out, body: { ...out.body, result: { ...out.body.result, tools: filtered } } };
}

// Schema projection only, never an access check. Some clients render just
// the oneOf branches, so project the hosted URL + full-address schema.
function purchaseClientTools(out, context, env = process.env) {
  const client = nativePurchaseClient(context, env);
  const legacy = client === legacyClientId(env);
  const result = out?.body?.result;
  if (!client || (!legacy && !purchaseBindings(env).has(client)) ||
      !Array.isArray(result?.tools) || !result.tools.some(t => t.name === 'prepare_purchase')) return out;
  const tools = result.tools.map(tool => {
    if (tool.name === 'prepare_purchase') {
      const read = tool.inputSchema?.properties?.market_country?.enum ? GUEST_PREPARE_TOOL : tool;
      return { ...tool, inputSchema: read.inputSchema, description: read.description };
    }
    if (tool.name !== 'start_purchase') return tool;
    const schema = tool.inputSchema;
    if (!schema?.oneOf || !schema.properties?.product_url) return tool;
    const { merchant_id, product_id, payment_preference, collect_shipping, ...fields } = schema.properties;
    const address = fields.shipping_address;
    return {
      ...tool,
      annotations: legacy ? tool.annotations : { ...tool.annotations, readOnlyHint: false, destructiveHint: true },
      description: 'Start one US purchase after prepare_purchase and explicit buyer approval of the item and price. ' +
        'Use the same URL, variant and quantity. Copy consent_version unchanged. Only the buyer accepts terms and pays on AgenPaz. ' +
        'Use a fresh idempotency_key for each new attempt. Retry the same attempt only with identical arguments. ' +
        'Give the buyer the complete agenpas_url verbatim, including its fragment. If pending, poll get_order using order_id. ' +
        'If reconciliation_required is true or retry_allowed is false, only poll get_order.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        required: [...new Set([...schema.required, 'merchant_domain', 'product_url', 'variant_id', 'shipping_address'])],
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

module.exports = { withPurchaseIdentity, purchaseHeaders, purchaseToolsForSession, purchaseClientTools, hostedPreviewResult };
