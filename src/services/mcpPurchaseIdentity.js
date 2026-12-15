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

module.exports = { withPurchaseIdentity, purchaseHeaders };
