'use strict';

// The discovery AS has its own issuer and resource. Pin its keys to the
// configured first-party issuer. No data in an HTTP request selects a key URL.
const oauth = require('../commerceMcpOAuth');
const RESOURCE = '/discovery/mcp';
const PUBLIC = '/discovery/public/mcp';
const METADATA = '/.well-known/oauth-protected-resource' + RESOURCE;
const DIRECTORY = '/.well-known/pivota-discovery';
const SCOPE = 'pivota.discovery';
const CLIENT = /^mcpd_[0-9a-f]{32}$/;
const OTHER_CREDENTIALS = new Set([
  'x-agent-api-key', 'x-api-key', 'x-agent-user-jwt', 'x-buyer-ref', 'x-checkout-token',
  'x-pivota-buyer-token', 'x-pivota-purchase-oauth', 'proxy-authorization', 'x-agent-id',
]);

function settings() {
  if (process.env.MCP_OPEN_DISCOVERY_ENABLED !== '1' || !oauth.mcpOAuthEnabled()) return null;
  try {
    const resource = process.env.MCP_OPEN_DISCOVERY_RESOURCE;
    const { origin, host } = new URL(resource);
    if (!/^[a-z0-9.-]+$/.test(host) || !origin.startsWith('https://') || resource !== origin + RESOURCE ||
        resource === oauth.resourceFor({ path: '/mcp' }) || resource === process.env.MCP_PURCHASE_RESOURCE) return null;
    const servers = oauth.authorizationServers();
    const base = process.env.MCP_OPEN_DISCOVERY_AS || (servers.length === 1 ? servers[0] : '');
    if (!servers.includes(base) || new URL(base).origin !== base || !base.startsWith('https://')) return null;
    const issuer = base + '/oauth/discovery';
    const registry = oauth.issuersConfig();
    const pins = registry.filter(row => row.iss === base);
    if (pins.length !== 1 || registry.some(row => row.iss === issuer)) return null;
    const pin = pins[0];
    if (!pin.jwks && !pin.jwksUri) return null;
    if (pin.algs && (!Array.isArray(pin.algs) || !pin.algs.includes('RS256'))) return null;
    const blocked = (process.env.MCP_OPEN_DISCOVERY_BLOCKED_CLIENT_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (blocked.length > 256 || blocked.some(id => !CLIENT.test(id))) return null;
    return { issuer, resource, base, origin, host, blocked,
      key: { iss: issuer, algs: ['RS256'], jwks: pin.jwks, jwksUri: pin.jwksUri, requiredScopes: [SCOPE] } };
  } catch { return null; }
}

// Read the raw names too. Node can collapse duplicate Authorization fields.
// Do not treat malformed credentials as an anonymous visit.
function credentials(req, signed) {
  const raw = req.rawHeaders;
  if (!Array.isArray(raw) || raw.length % 2) return null;
  let count = 0;
  for (let i = 0; i < raw.length; i += 2) {
    if (typeof raw[i] !== 'string' || typeof raw[i + 1] !== 'string') return null;
    const key = raw[i].toLowerCase();
    if (OTHER_CREDENTIALS.has(key)) return null;
    if (key === 'authorization') count++;
  }
  if ([...OTHER_CREDENTIALS].some(k => Object.hasOwn(req.headers, k))) return null;
  const h = req.headers.authorization;
  if (!signed) return !count && h === undefined ? { clientId: null, subject: null } : null;
  if (count !== 1 || typeof h !== 'string' || h.length > 12288 ||
      !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(h)) return null;
  return h.slice(7);
}

let cached;
async function identify(req, config, signed) {
  const token = credentials(req, signed);
  if (!token || !signed) return token;
  const { resource, issuer, key, blocked } = config;
  const cacheKey = JSON.stringify([resource, key]);
  const { createMcpAccessTokenVerifier } = await import('../../safety-kernel/src/identity/mcpOAuthResourceServer.js');
  if (cached?.cacheKey !== cacheKey) {
    cached = { cacheKey, verify: createMcpAccessTokenVerifier({ issuers: [key], resource, maxTokenAge: 900 }) };
  }
  try {
    const { claims: c } = await cached.verify(token);
    if (c.iss !== issuer || c.aud !== resource || c.scope !== SCOPE || Object.hasOwn(c, 'scp') ||
        c.token_type !== 'access' || typeof c.client_id !== 'string' || !CLIENT.test(c.client_id) ||
        blocked.includes(c.client_id) || typeof c.jti !== 'string' || !c.jti.trim() ||
        !/^mcpdu_[0-9a-f]{64}$/.test(c.sub) ||
        !Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp) || c.exp <= c.iat || c.exp - c.iat > 900 ||
        (c.azp !== undefined && c.azp !== c.client_id)) return null;
    return { clientId: c.client_id, subject: c.sub };
  } catch { return null; }
}

module.exports = { settings, identify, RESOURCE, PUBLIC, METADATA, DIRECTORY, SCOPE };
