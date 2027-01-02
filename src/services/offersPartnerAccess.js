'use strict';

// The native tool surface is shared across callers. Never take identity from tool
// arguments, public sessionContext, headers or the last request to list tools.
const { AsyncLocalStorage } = require('node:async_hooks');
const { getOffersPartnerInputEnabled } = require('../agentSignals/getOffersPartnerInput');
const { reservedAgent } = require('./isolatedUrlPilots');
const verified = new AsyncLocalStorage();
const OP = 'offers.resolve.partner_input';
const HEADER = 'X-Pivota-Offers-Partner';

function authenticated(env = process.env) {
  return String(env.GET_OFFERS_PARTNER_INPUT || '').trim().toLowerCase() === 'authenticated';
}

// The server supplies only its authenticated native MCP invoke context, after
// platform admission. The backend independently checks active registrations.
function eligible(ctx, profile) {
  if (!ctx || ctx.surface !== 'mcp' || ctx.auth_degraded || ctx.auth_replayed || ctx.synthetic ||
      ctx.ambiguous_credentials || ctx.dual_credentials || profile?.urlPilot || profile?.geminiReview ||
      profile?.mode === 'off') return false;
  if (ctx.auth_mode === 'api_key') {
    return typeof ctx.agent_id === 'string' && /^agent_[a-zA-Z0-9_-]{1,122}$/.test(ctx.agent_id) &&
      !reservedAgent(ctx.agent_id) && (!profile?.agent || profile.agent === ctx.agent_id) &&
      ['x-agent-api-key', 'authorization_bearer'].includes(ctx.auth_source) &&
      ['api_keys', 'agent_api_keys', 'agent_api_keys_sha256', 'agent_api_keys_md5', 'cache_hit',
        'legacy_auto', 'legacy_fallback'].includes(ctx.introspect_auth_source);
  }
  return ctx.auth_mode === 'mcp_oauth' && ctx.auth_source === 'mcp_oauth_bearer' &&
    !ctx.agent_id && !!ctx.oauth_issuer && !!ctx.oauth_client_id &&
    !!profile?.agent && !reservedAgent(profile.agent);
}

function withVerifiedCaller(ctx, profile, callback) {
  return verified.run(eligible(ctx, profile) ? ctx : null, callback);
}

function enabled(env = process.env) {
  if (!authenticated(env)) return getOffersPartnerInputEnabled(env);
  return !!verified.getStore() && !!env.ISSUING_AGENT_ASSERTION_SECRET?.trim();
}

function matchesCaller(ctx) {
  return authenticated() && enabled() && ctx != null && ctx === verified.getStore();
}

module.exports = { OP, HEADER, authenticated, withVerifiedCaller, enabled, matchesCaller };
