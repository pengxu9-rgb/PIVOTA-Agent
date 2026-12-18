'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const credentials = new AsyncLocalStorage();

// Only the two purchase clients consult this store. Never attach keys to the
// session, shared invoke context, trace, tool arguments or ordinary checkout.
function withPurchaseIdentity({ req, outcome, door, session }, run, env = process.env) {
  const ordinary = () => credentials.run(null, () => run(session));
  if (door !== 'mcp' || outcome.mode !== 'oauth' || req.syntheticCaller ||
      req.body?.method !== 'tools/call' || env.MCP_PURCHASE_OAUTH_ENABLED !== '1') return ordinary();
  const { name, arguments: args } = req.body.params || {};
  if (!['prepare_purchase', 'start_purchase', 'get_order'].includes(name) ||
      (name === 'get_order' && !/^(?:pp|ap)_[0-9a-f]{24}$/.test(args?.order_id || '')) ||
      (name === 'start_purchase' && (!args?.product_url || args.collect_shipping))) return ordinary();
  const c = outcome.claims;
  const key = env.MCP_PURCHASE_AGENT_KEY?.trim();
  const agent = env.MCP_PURCHASE_AGENT_ID?.trim();
  const token = /^Bearer\s+([^\s]+)$/i.exec(req.headers?.authorization?.trim() || '')?.[1];
  if (!token || !key || !agent || !session?.user_ref || !c?.iss || c.iss !== env.MCP_PURCHASE_ISSUER ||
      !c.client_id || c.client_id !== env.MCP_PURCHASE_CLIENT_ID || !c.aud || c.aud !== env.MCP_PURCHASE_RESOURCE ||
      c.token_type !== 'access' || typeof c.sub !== 'string' || !c.sub.trim() || c.sub.startsWith('mcpguest_') ||
      typeof c.jti !== 'string' || !c.jti || typeof c.scope !== 'string' || !c.scope.split(/\s+/).includes('pivota.checkout')) {
    return ordinary();
  }
  // Bind a stateless call to the verified grant, never a caller's session header.
  const sid = createHash('sha256').update(JSON.stringify([c.iss, c.client_id, c.sub, c.jti])).digest('hex');
  return credentials.run({ 'X-API-Key': key, 'X-Pivota-Purchase-OAuth': token },
    () => run({ ...session, agent_id: agent, acp_session_id: sid, hosted_purchase: true }));
}

function purchaseHeaders(fallback) {
  return credentials.getStore() || fallback();
}

// Some MCP clients render just the oneOf branches and drop all shared fields.
// The registered purchase client can only use the URL + full-address branch.
// Project that branch for discovery. No credentials or call-time privilege changes.
function purchaseClientTools(out, { req, outcome, door }, env = process.env) {
  const c = outcome?.claims;
  const result = out?.body?.result;
  if (door !== 'mcp' || req.syntheticCaller || outcome?.mode !== 'oauth' ||
      env.MCP_PURCHASE_OAUTH_ENABLED !== '1' ||
      !c?.client_id || c.client_id !== env.MCP_PURCHASE_CLIENT_ID ||
      !c.iss || c.iss !== env.MCP_PURCHASE_ISSUER || !c.aud || c.aud !== env.MCP_PURCHASE_RESOURCE ||
      !Array.isArray(result?.tools) || !result.tools.some(t => t.name === 'prepare_purchase')) return out;
  const markets = result.tools.find(t => t.name === 'prepare_purchase').inputSchema?.properties?.market_country?.enum;
  const { linkCurrencies } = require('../config/agenpazGuestBrowserGateway');
  const countries = markets?.filter(code => Object.hasOwn(linkCurrencies, code));
  const tools = result.tools.map(tool => {
    if (tool.name !== 'start_purchase') return tool;
    const schema = tool.inputSchema;
    if (!schema?.oneOf || !schema.properties?.product_url) return tool;
    const { merchant_id, product_id, payment_preference, collect_shipping, ...fields } = schema.properties;
    const address = fields.shipping_address;
    return {
      ...tool,
      description: 'Start one purchase after prepare_purchase and explicit buyer approval of the item and price. ' +
        'Use the same URL, variant and quantity. Copy consent_version unchanged. Only the buyer accepts terms and pays on AgenPaz. ' +
        'Use a fresh idempotency_key for each new attempt. Retry the same attempt only with identical arguments. ' +
        'Give the buyer the complete agenpas_url verbatim, including its fragment. If pending, poll get_order using order_id. ' +
        'If reconciliation_required is true or retry_allowed is false, only poll get_order.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        required: [...new Set([...schema.required, 'merchant_domain', 'product_url', 'variant_id', 'shipping_address'])],
        properties: {
          ...fields,
          expected_currency: countries ? { type: 'string', enum: countries.map(code => linkCurrencies[code]) } : { type: 'string', const: 'USD' },
          // Use the same URL selector the gateway listed. OAuth projects out the catalog branch only.
          variant_id: fields.variant_id?.pattern ? fields.variant_id : { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
          shipping_address: { ...address, properties: { ...address.properties, country: countries ? { type: 'string', enum: countries } : { type: 'string', const: 'US' } } },
        },
      },
    };
  });
  return { ...out, body: { ...out.body, result: { ...result, tools } } };
}

module.exports = { withPurchaseIdentity, purchaseHeaders, purchaseClientTools };
