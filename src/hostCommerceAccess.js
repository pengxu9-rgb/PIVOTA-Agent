// The host connector accepts one credential, the resource-bound OAuth access token.
// Bind durable state to both the verified OAuth client and buyer across HTTP requests.
const { createHash } = require('node:crypto');
const { oauthClientFromClaims } = require('./attribution/issuingAgentAssertion');

const path = '/commerce/mcp';
const scope = 'pivota.checkout';

function enabled() {
  return process.env.HOST_COMMERCE_MCP_ENABLED === '1';
}

function contextFor(outcome) {
  if (outcome.mode !== 'oauth' || !outcome.user_ref || !outcome.scopes?.includes(scope)) return null;
  const { oauth_client_id, oauth_issuer } = oauthClientFromClaims(outcome.claims);
  if (!oauth_client_id || !oauth_issuer) return null;
  const session = createHash('sha256').update(JSON.stringify([oauth_issuer, oauth_client_id, outcome.user_ref])).digest('hex');
  return {
    user_ref: outcome.user_ref, tenant_ref: oauth_client_id, acp_session_id: 'host_' + session,
    claims: outcome.claims, identity_source: 'mcp_oauth', oauth_scopes: outcome.scopes,
  };
}

function originAllowed(origin, resource) {
  if (origin === undefined) return true; // Server-to-server clients usually omit Origin.
  try {
    const allowed = [new URL(resource).origin, ...(process.env.HOST_COMMERCE_MCP_ORIGINS || '').split(',').map(v => v.trim())];
    return new URL(origin).origin === origin && allowed.includes(origin);
  } catch {
    return false;
  }
}

module.exports = { path, scope, enabled, contextFor, originAllowed };
