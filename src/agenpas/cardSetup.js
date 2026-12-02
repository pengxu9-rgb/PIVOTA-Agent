'use strict';

const { createHash } = require('node:crypto');
const config = require('./config');

const ISSUER = 'https://api.pivota.cc';
const AGENPAZ_ORIGIN = 'https://pay.agenpaz.com';
const PAGE_PATH = '/agenpas/card-setup';
const PAGE_URL = AGENPAZ_ORIGIN + PAGE_PATH;
const REVIEW_URL = 'https://agent.pivota.cc/api/accounts/buyer/v1/card-enrollment';

function configured(env = process.env, now = Date.now()) {
  const digest = env.BUYER_CARD_ENROLLMENT_USER_SHA256;
  const deadline = env.BUYER_CARD_ENROLLMENT_UNTIL;
  if (typeof deadline !== 'string' || !/^[0-9]{10}$/.test(deadline)) return false;
  const remaining = Number(deadline) - Math.floor(now / 1000);
  return remaining > 0 && remaining <= 86400 &&
    String(env.BUYER_CARD_ENROLLMENT_ENABLED).toLowerCase() === 'true' && config.isEnabled(env) &&
    config.publicBaseUrl(env) === AGENPAZ_ORIGIN && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest);
}

// `outcome` comes exclusively from the commerce MCP resource server's token verification.
// The AS issues `sub` from AccountsPrincipal.user_id; an API key or a guest grant cannot qualify.
function eligible(outcome, env = process.env) {
  if (!configured(env)) return false;
  const sub = outcome?.claims?.sub;
  return env.MCP_OAUTH_RESOURCE === 'https://commerce.mcp.pivota.cc/mcp' &&
    outcome?.mode === 'oauth' && outcome.claims?.iss === ISSUER &&
    typeof sub === 'string' && sub.length > 0 && !sub.startsWith('mcpguest_') &&
    Array.isArray(outcome.scopes) && outcome.scopes.includes('pivota.checkout') &&
    createHash('sha256').update(sub, 'utf8').digest('hex') === env.BUYER_CARD_ENROLLMENT_USER_SHA256;
}

module.exports = { PAGE_PATH, PAGE_URL, REVIEW_URL, configured, eligible };
