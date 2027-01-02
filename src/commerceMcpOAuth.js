// Server glue for the MCP OAuth front door (CommonJS — required by src/server.js).
//
// Lets a native frontier MCP client (Claude / ChatGPT / Gemini) connect to POST /mcp with an
// OAuth access token instead of a pre-shared commerce API key. Additive + flag-gated
// (MCP_OAUTH_ENABLED=1): when off, every export is inert and the existing api-key channel is
// unchanged.
//
// Responsibilities (RESOURCE-server side only; the authorization server is external):
//   1. Serve RFC 9728 protected-resource metadata for discovery.
//   2. Emit an RFC 6750 WWW-Authenticate challenge (with resource_metadata) on unauthenticated
//      or invalid /mcp requests so the client can discover the AS and start the OAuth flow.
//   3. Verify an inbound Bearer access token → Pivota user_ref (channel auth + identity in one).
//
// The ESM safety-kernel primitives are loaded via dynamic import().

const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
// Is a Bearer value an agent API key (and so NOT an OAuth token)? The format is the one src/server.js's invoke auth
// accepts, from ONE place: src/config/sandbox.js (ak_test_ only in the sandbox; today's pattern everywhere else).
const { agentApiKeyFormatOk } = require('./config/sandbox');
const hostCommerce = require('./hostCommerceAccess');
const gemini = require('./services/geminiReview');
const PRIMITIVES = '../safety-kernel/src/identity/mcpOAuthResourceServer.js';

function mcpOAuthEnabled() {
  return String(process.env.MCP_OAUTH_ENABLED || '').trim() === '1';
}

function firstEnv(...names) {
  for (const n of names) {
    const v = process.env[n];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

// (requestHost was removed with the Host fallback: nothing in this module may derive a resource
// identifier, or a pointer to one, from a caller-controlled header. See nativeResource below.)

// THE DOORS THIS RESOURCE SERVER PROTECTS, and the ONE identifier each one publishes.
//
// `/ucp/mcp` is the same commerce surface as `/mcp` with the UCP spec's tool spelling, and both go
// through this same OAuth front door. They are NOT the same RFC 9728 protected resource, though:
// §3.3 requires the `resource` value in a metadata document to be the identifier the document's own
// well-known URL was built from. When `/ucp/mcp` challenged with the ROOT metadata URL, a client
// following the challenge read `resource: https://host/mcp` — an identifier for a different endpoint
// than the one it had just called. A strict client that checks the two agree has nothing to request a
// token for; a lenient one mints for `/mcp` and works by luck.
const NATIVE_DOOR_PATH = '/mcp';
const UCP_DOOR_PATH = '/ucp/mcp';
const DOOR_PATHS = [hostCommerce.path, gemini.path, UCP_DOOR_PATH, NATIVE_DOOR_PATH];

/**
 * Which door is this request about, as a canonical path — for a door request (`POST /ucp/mcp`) and for
 * a metadata request (`GET /.well-known/oauth-protected-resource/ucp/mcp`) alike, since both have to
 * resolve to the same identifier or the document contradicts the challenge that pointed at it.
 *
 * Normalized (lowercase, trailing slashes stripped), never compared raw: Express routes
 * case-insensitively and tolerates trailing slashes, so `/UCP/MCP` and `/ucp/mcp/` reach the door and
 * are served. Same rule and same reason as `isCommerceMcpJsonRpcPath` in src/server.js — a raw compare
 * there was already shown to hand the money path different hosted-payment defaults (#1971).
 * Anything unrecognized falls back to the native door, which is the pre-existing behaviour.
 */
function doorPathFor(req) {
  const raw = String((req && req.path) || '').toLowerCase().replace(/\/+$/, '');
  const suffix = raw.startsWith(RESOURCE_METADATA_PATH) ? raw.slice(RESOURCE_METADATA_PATH.length) : raw;
  return DOOR_PATHS.includes(suffix) ? suffix : NATIVE_DOOR_PATH;
}

/**
 * The identifier for the NATIVE door — CONFIGURED ONLY, and the origin every door inherits.
 *
 * THIS DELIBERATELY HAS NO HOST FALLBACK. It used to end
 *   `return host ? `https://${host}/mcp` : undefined;`
 * which derived the token audience from the request's own `Host` header. The audience is the whole of
 * RFC 8707's protection — "this token was minted for ME" — so deriving it from a caller-controlled
 * header let the caller choose it: a request with `Host: evil.attacker.example` made the server accept
 * a token whose `aud` was `https://evil.attacker.example/mcp`, i.e. one the attacker could have minted
 * from their own authorization server. Measured on a live, charge-capable door (adversarial review of
 * #1979) and confirmed to predate that PR.
 *
 * Unset now means NO identifier, which fails closed everywhere it is consumed: no verifier is built, so
 * every OAuth request gets a 401 challenge, and the RFC 9728 metadata routes 404 rather than publishing
 * a document about a resource nobody can name. That is the correct posture — an MCP resource server
 * with no configured identity cannot verify an audience, and pretending otherwise is the bug.
 *
 * Operationally this is inert: production sets MCP_OAUTH_RESOURCE, and staging has MCP_OAUTH_ENABLED
 * unset (the whole module short-circuits). A new deployment that turns OAuth on MUST set it.
 */
function nativeResource() {
  return firstEnv('MCP_OAUTH_RESOURCE');
}

/**
 * The resource identifier for the door this request is about.
 *
 * The UCP identifier is derived from the NATIVE one's origin, never from the request's Host header:
 * this service answers on both `commerce.mcp.pivota.cc` and its Railway domain, and an audience that
 * changed with the hostname a client happened to use would make tokens unverifiable across the two.
 */
function resourceFor(req) {
  const native = nativeResource(req);
  if (!native) return undefined;
  if (doorPathFor(req) === gemini.path) return gemini.resource;
  if (doorPathFor(req) === NATIVE_DOOR_PATH) return native;
  let origin;
  try {
    origin = new URL(native).origin;
  } catch {
    return doorPathFor(req) === hostCommerce.path ? undefined : native; // malformed config: keep today's single-identifier behaviour rather than invent one
  }
  return `${origin}${doorPathFor(req)}`;
}

/**
 * Audiences a token may carry AT THIS DOOR. The door's own identifier, plus — on the UCP door only —
 * the native identifier, because `/ucp/mcp` shipped and went live advertising the native resource, so
 * a client that already minted against it must not be broken by this fix. Both name this same server.
 * Drop the legacy member once no client mints for it (see the PR).
 */
function acceptedResourcesFor(req) {
  const primary = resourceFor(req);
  if (!primary) return [];
  if ([hostCommerce.path, gemini.path].includes(doorPathFor(req))) return [primary];
  const native = nativeResource(req);
  return native && native !== primary ? [primary, native] : [primary];
}

/**
 * RFC 9728 §3.3 path-insertion: the metadata for a resource at `https://host/ucp/mcp` lives at
 * `https://host/.well-known/oauth-protected-resource/ucp/mcp`, so the document's own URL encodes the
 * identifier it declares. Built on the RESOURCE's origin for the same cross-hostname reason above.
 *
 * `MCP_OAUTH_RESOURCE_METADATA_URL` still overrides — but only for the native door. It is a single
 * value; honouring it on `/ucp/mcp` would point that door back at a document describing `/mcp` and
 * re-create the exact mismatch this function exists to fix.
 *
 * No Host fallback here either. With no configured resource there is no document to point at — the
 * metadata routes 404 in that state — so a challenge simply carries no `resource_metadata` parameter
 * rather than sending the caller to a URL built from their own header.
 */
function resourceMetadataUrlFor(req) {
  const doorPath = doorPathFor(req);
  if (doorPath === NATIVE_DOOR_PATH) {
    const explicit = firstEnv('MCP_OAUTH_RESOURCE_METADATA_URL');
    if (explicit) return explicit;
  }
  const resource = resourceFor(req);
  if (!resource) return undefined;
  try {
    return `${new URL(resource).origin}${RESOURCE_METADATA_PATH}${doorPath}`;
  } catch {
    // Malformed MCP_OAUTH_RESOURCE: advertise nothing. The verifier rejects this config too
    // (assertHttpsUrl throws BAD_CONFIG), so the door is already answering 401 — say nothing
    // rather than point at a URL assembled from a value we just failed to parse.
    return undefined;
  }
}

function authorizationServers() {
  const raw = firstEnv('MCP_OAUTH_AUTHORIZATION_SERVERS', 'MCP_OAUTH_ISSUER');
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && s.trim()) : [];
    } catch {
      return [];
    }
  }
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function scopesSupported(req) {
  if (doorPathFor(req) === gemini.path) return [gemini.scope];
  const raw = firstEnv('MCP_OAUTH_SCOPES');
  const scopes = raw ? raw.split(/[,\s]+/).filter(Boolean) : [];
  // Hosts can request every advertised scope. Discovery is an exclusive,
  // explicit registration choice. Keep the default checkout flow compatible.
  if (process.env.MCP_PURCHASE_OAUTH_ENABLED === '1') return ['pivota.checkout'];
  return scopes;
}

function issuersConfig() {
  // Reuse the SAME pinned-JWKS issuers used for X-Agent-User-JWT unless a dedicated set is given.
  const raw = firstEnv(
    'MCP_OAUTH_ISSUERS_JSON',
    'IDENTITY_ISSUERS_JSON',
    'AGENT_CHECKOUT_IDENTITY_ISSUERS_JSON',
    'PIVOTA_IDENTITY_ISSUERS_JSON',
  );
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('MCP OAuth issuers config must be valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('MCP OAuth issuers config must be a non-empty array');
  }
  return parsed;
}

// verifiers are resource-scoped (aud ∈ resources); cache per resource SET to avoid re-fetching JWKS.
// The cache key is the joined set, so the native door and the UCP door — which accept different sets —
// never share a verifier and cannot borrow each other's audience rule.
const verifierCache = new Map();

async function getVerifier(resources) {
  const list = (Array.isArray(resources) ? resources : [resources]).filter(Boolean);
  if (list.length === 0) return null;
  const resource = list.length === 1 ? list[0] : list;
  // JSON, not join(' '): a joined key is AMBIGUOUS — the one-member set ["a b"] and the two-member set
  // ["a", "b"] collapse to the same string, so one door can be served the other's cached verifier. Not
  // theoretical: with MCP_OAUTH_RESOURCE unset the identifier is built from the Host header, and Node
  // accepts a Host containing a space, so a caller can choose which key it lands on. Nobody gains an
  // audience they can mint for (the borrow hands over identifiers, not signing keys), but a legitimate
  // client's correctly-minted token starts being refused — a denial of service on a live charge door,
  // planted by an unauthenticated request.
  const cacheKey = JSON.stringify(list);
  if (verifierCache.has(cacheKey)) return verifierCache.get(cacheKey);
  const issuers = issuersConfig();
  if (!issuers) {
    verifierCache.set(cacheKey, null);
    return null;
  }
  const { createMcpAccessTokenVerifier } = await import(PRIMITIVES);
  const verifier = createMcpAccessTokenVerifier({
    issuers,
    resource,
    maxTokenAge: firstEnv('AGENT_CHECKOUT_IDENTITY_MAX_TOKEN_AGE', 'IDENTITY_MAX_TOKEN_AGE') || undefined,
  });
  verifierCache.set(cacheKey, verifier);
  return verifier;
}

function parseBearer(req) {
  const raw = String(
    (req && typeof req.get === 'function' && req.get('authorization'))
      || (req && req.headers && req.headers.authorization)
      || '',
  ).trim();
  const m = /^Bearer\s+(.+)$/i.exec(raw);
  return m ? m[1].trim() : '';
}

function hasApiKey(req) {
  const fromHeader = String(
    (req && typeof req.get === 'function' && req.get('x-agent-api-key'))
      || (req && req.headers && req.headers['x-agent-api-key'])
      || '',
  ).trim();
  if (fromHeader) return true;
  const bearer = parseBearer(req);
  return Boolean(bearer) && agentApiKeyFormatOk(bearer);
}

// Advertise only the trusted issuer that verifies this dedicated registration.
// Other issuers, native overrides and an inbound Host must never steer the host.
function geminiEnabled() {
  const issuer = process.env.MCP_PURCHASE_ISSUER;
  if (process.env.AGENT_CHECKOUT_STRICT !== '1' || !gemini.activeRegistration() ||
      !issuer || !authorizationServers().includes(issuer)) return false;
  try {
    const url = new URL(issuer);
    return url.protocol === 'https:' && url.origin === issuer &&
      issuersConfig()?.filter(entry => entry?.iss === issuer).length === 1;
  } catch { return false; }
}

/**
 * Mount the discovery routes. Safe to call unconditionally; returns the document only when the
 * front door is enabled AND has authorization servers configured (else 404, i.e. "no OAuth here").
 *
 * opts.suppressForRequest: predicate for hosts whose /mcp is NOT this OAuth-protected resource
 * (the anonymous public read tier) — RFC 9728 metadata claiming OAuth protection there would be
 * a false statement about the auth model, so those requests 404.
 */
function registerMcpOAuthDiscoveryRoutes(app, opts = {}) {
  const logger = opts.logger;
  const suppressForRequest = typeof opts.suppressForRequest === 'function' ? opts.suppressForRequest : null;
  const handler = async (req, res) => {
    const review = doorPathFor(req) === gemini.path;
    if (review) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (req.path !== RESOURCE_METADATA_PATH + gemini.path || !geminiEnabled()) {
        return res.status(404).json({ error: 'not_found' });
      }
    }
    if (!mcpOAuthEnabled()) return res.status(404).json({ error: 'not_found' });
    if (doorPathFor(req) === hostCommerce.path && (!hostCommerce.enabled() || process.env.AGENT_CHECKOUT_STRICT !== '1')) return res.status(404).json({ error: 'not_found' });
    if (suppressForRequest && suppressForRequest(req)) return res.status(404).json({ error: 'not_found' });
    try {
      const { buildProtectedResourceMetadata } = await import(PRIMITIVES);
      const doc = buildProtectedResourceMetadata({
        resource: resourceFor(req),
        authorizationServers: review ? [process.env.MCP_PURCHASE_ISSUER] : authorizationServers(),
        scopesSupported: doorPathFor(req) === hostCommerce.path ? [hostCommerce.scope] : scopesSupported(req),
        resourceName: review ? 'Pivota product lookup' : firstEnv('MCP_OAUTH_RESOURCE_NAME') || 'Pivota Commerce MCP',
      });
      if (!review) res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.status(200).json(doc);
    } catch (err) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn({ err: (err && err.message) || String(err) }, 'mcp oauth metadata unavailable');
      }
      return res.status(404).json({ error: 'not_found' });
    }
  };
  app.get(RESOURCE_METADATA_PATH, handler);
  // RFC 9728 §3.3 path-insertion, one document per door. The handler reads the door back out of its
  // own path (doorPathFor), so each URL declares the identifier it was built from:
  //   …/oauth-protected-resource/mcp      -> resource https://host/mcp
  //   …/oauth-protected-resource/ucp/mcp  -> resource https://host/ucp/mcp
  // The bare root path stays mounted and keeps describing the NATIVE door: it is what native clients
  // discovered before this change, and re-pointing it would break them to fix nothing.
  app.get(`${RESOURCE_METADATA_PATH}${NATIVE_DOOR_PATH}`, handler);
  app.get(`${RESOURCE_METADATA_PATH}${UCP_DOOR_PATH}`, handler);
  app.get(`${RESOURCE_METADATA_PATH}${hostCommerce.path}`, handler);
  app.get(`${RESOURCE_METADATA_PATH}${gemini.path}`, handler);
}

/**
 * Resolve the MCP OAuth outcome for an inbound /mcp request.
 * Returns one of:
 *   { mode: 'disabled' }                                  -> feature off; caller uses api-key channel
 *   { mode: 'apikey' }                                    -> an api key was presented; use api-key channel
 *   { mode: 'oauth', user_ref, claims, scopes }           -> verified OAuth identity (channel + identity)
 *   { mode: 'challenge', status, wwwAuthenticate, body }  -> caller must send this 401/403 challenge
 */
async function resolveMcpOAuthIdentity(req) {
  const reviewDoor = doorPathFor(req) === gemini.path;
  if (reviewDoor && (req.path !== gemini.path || !geminiEnabled())) {
    return { mode: 'challenge', status: 404, body: { error: 'not_found' } };
  }
  if (gemini.mixedChannel(req) || (reviewDoor && hasApiKey(req))) {
    return { mode: 'challenge', status: 403, body: { error: 'ambiguous_credentials' } };
  }
  if (!mcpOAuthEnabled()) return { mode: 'disabled' };
  if (hasApiKey(req)) return { mode: 'apikey' };

  const { buildWwwAuthenticate } = await import(PRIMITIVES);
  const resourceMetadataUrl = resourceMetadataUrlFor(req);
  const challenge = (status, error, errorDescription) => ({
    mode: 'challenge',
    status,
    wwwAuthenticate: buildWwwAuthenticate({ resourceMetadataUrl, error, errorDescription }) +
      (reviewDoor ? `, scope="${gemini.scope}"` : ''),
    body: { error: 'UNAUTHORIZED', message: errorDescription },
  });

  const token = parseBearer(req);
  if (!token) {
    // discovery handshake: tell the client where to authenticate
    return challenge(401, 'invalid_token', 'Authentication required');
  }

  let verifier;
  try {
    verifier = await getVerifier(acceptedResourcesFor(req));
  } catch (err) {
    return challenge(401, 'invalid_token', `OAuth not configured: ${(err && err.message) || 'error'}`);
  }
  if (!verifier) return challenge(401, 'invalid_token', 'OAuth authorization server not configured');

  try {
    const { user_ref, claims, scopes } = await verifier(token);
    // Discovery registrations never select a commerce route, even on a
    // deployment with overlapping issuer or audience configuration.
    if (typeof claims.client_id === 'string' && claims.client_id.startsWith('mcpd_')) {
      return challenge(401, 'invalid_token', 'Access token verification failed');
    }
    // A signed token outlives a registry edit. Never let dedicated pilot
    // clients fall through to the ordinary commerce surface on rollback.
    const { reservedPilot, dedicatedPilot, purchaseBindings, purchaseClient } = require('./services/mcpPurchaseClients');
    const id = claims.client_id;
    const binding = purchaseBindings().get(id);
    if (reviewDoor || gemini.applies(claims)) {
      const review = require('./services/mcpPlatformPolicy').access({ mode: 'oauth', claims });
      if (!reviewDoor || !gemini.bearerOnly(req) || !review?.geminiReview || !review.readAllowed) {
        return challenge(401, 'invalid_token', 'Access token verification failed');
      }
      return { mode: 'oauth', user_ref, claims, scopes };
    }
    if (reservedPilot(id) || require('./services/isolatedUrlPilots').reservedAgent(binding?.agentId)) {
      const access = require('./services/mcpPlatformPolicy').access({ mode: 'oauth', claims });
      if (!dedicatedPilot(id) || !binding?.slot || !purchaseClient(id) ||
          process.env.MCP_PURCHASE_OAUTH_ENABLED !== '1' || doorPathFor(req) !== NATIVE_DOOR_PATH ||
          !claims.iss || claims.iss !== process.env.MCP_PURCHASE_ISSUER ||
          typeof claims.aud !== 'string' || claims.aud !== process.env.MCP_PURCHASE_RESOURCE ||
          claims.aud !== resourceFor(req) || !/^https:\/\/[^/?#@]+\/mcp$/.test(claims.aud) ||
          claims.token_type !== 'access' || typeof claims.jti !== 'string' || !claims.jti.trim() ||
          !access?.urlPilot || !access.checkout) {
        return challenge(401, 'invalid_token', 'Access token verification failed');
      }
    }
    // Both commerce adapters share this request's verifier output. Tool arguments
    // and the scopes advertised in resource metadata never contribute grants.
    return { mode: 'oauth', user_ref, claims, scopes: Object.freeze(scopes) };
  } catch (err) {
    const insufficient = err && err.code === 'INSUFFICIENT_SCOPE';
    return challenge(
      insufficient ? 403 : 401,
      insufficient ? 'insufficient_scope' : 'invalid_token',
      'Access token verification failed',
    );
  }
}

// test seam
function __resetVerifierCache() {
  verifierCache.clear();
}

module.exports = {
  geminiEnabled,
  mcpOAuthEnabled,
  resourceFor,
  acceptedResourcesFor,
  doorPathFor,
  resourceMetadataUrlFor,
  authorizationServers,
  issuersConfig,
  scopesSupported,
  registerMcpOAuthDiscoveryRoutes,
  resolveMcpOAuthIdentity,
  __resetVerifierCache,
};
