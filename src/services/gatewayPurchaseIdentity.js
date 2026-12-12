'use strict';

/*
 * gatewayPurchaseIdentity.js — THE GATEWAY'S OWN IDENTITY on every purchase POST to pivota-backend.
 *
 * The purchase clients (src/services/agentPurchaseCreateClient.js: create + prepare; src/services/reapAgenticPurchaseClient.js:
 * Reap start, prepare, resume, recover) attach `X-Pivota-Gateway-Identity: <Google-signed Cloud Run ID token>` minted
 * on the PURCHASE channel's own audience (src/server.js `getStartPurchaseGatewayIdentity`, PIVOTA_PURCHASE_OIDC_AUDIENCE),
 * so the backend can tell the gateway's purchase calls from a caller's (the agent's key and the buyer's token are the
 * CALLER's credentials, not ours).
 *
 * Rules, the same in every client:
 *   - asked once per POST, BEFORE that request's abort timer, bounded by its own budget;
 *   - no token (no provider, no audience, no metadata server, a throw, a timeout, an unsafe value): NO header, and the
 *     request goes exactly as before. Never throws, never logged;
 *   - only a token-shaped value is sent (three base64url segments, at most 8 KB): never a header injection;
 *   - the requests that carry it keep `redirect: 'error'`, so the token never follows a redirect anywhere.
 */

const GATEWAY_IDENTITY_HEADER = 'X-Pivota-Gateway-Identity';
const IDENTITY_TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_CHARS = 8192;
// The provider's own metadata budget is 1 s (cloudRunIdentityToken.js); this bounds an injected provider too.
const IDENTITY_TIMEOUT_MS = 1000;

/** The provider in `deps.gatewayIdentity` when it is usable, else null. */
function gatewayIdentityProvider(deps) {
  const provider = deps && deps.gatewayIdentity;
  return provider && typeof provider.getToken === 'function' ? provider : null;
}

/** The gateway's identity token, or null. Never throws; never logged. */
async function gatewayIdentityToken(provider, timeoutMs = IDENTITY_TIMEOUT_MS) {
  if (!provider) return null;
  let timer;
  let token;
  try {
    token = await Promise.race([
      Promise.resolve().then(() => provider.getToken()),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  return typeof token === 'string' && token.length <= MAX_TOKEN_CHARS && IDENTITY_TOKEN_RE.test(token) ? token : null;
}

module.exports = {
  GATEWAY_IDENTITY_HEADER,
  IDENTITY_TIMEOUT_MS,
  IDENTITY_TOKEN_RE,
  gatewayIdentityProvider,
  gatewayIdentityToken,
};
