'use strict';

// Dedicated native MCP registration. Older gateway/backend releases already
// reject both reserved prefixes. Never treat these as generic OAuth clients.
const { isSandbox } = require('../config/platform');
const { guestBrowserGatewayEnabled } = require('../config/agenpazGuestBrowserGateway');
const { validKey, compatibleReview } = require('./isolatedUrlPilots');
const { credentialHeaders } = require('./credentialHeaders');

// These are identifiers, never destinations derived from a request header.
const NATIVE_RESOURCE = 'https://commerce.mcp.pivota.cc/mcp';
const path = '/gemini/mcp';
const resource = new URL(path, NATIVE_RESOURCE).href;
const scope = 'pivota.discovery';
const reserved = id => typeof id === 'string' && id.trim().startsWith('mcpc_url_g_');
const applies = claims => reserved(claims?.client_id) || reserved(claims?.azp);

function registration(env = process.env) {
  const raw = env.MCP_GEMINI_REVIEW_JSON;
  if (!raw || typeof raw !== 'string' || Buffer.byteLength(raw) > 32768) return null;
  try {
    // Numeric literals must also be integers in the Python reader.
    if (/[.eE]/.test(raw.replace(/"(?:[^"\\]|\\.)*"/g, ''))) return null;
    const entry = JSON.parse(raw);
    if (!Array.isArray(entry) || entry.length !== 6) return null;
    const [agent, platform, mode, rpm, client, slot] = entry;
    if (platform !== 'gemini' || mode !== 'gemini_review' ||
        typeof agent !== 'string' || !/^agent_url_g_[a-f0-9]{16}$/.test(agent) ||
        typeof client !== 'string' || !/^mcpc_url_g_[a-f0-9]{32}$/.test(client) ||
        !Number.isSafeInteger(rpm) || rpm < 1 || rpm > 60 ||
        typeof slot !== 'string' || !/^GEMINI_[A-Z0-9_]{1,25}$/.test(slot) ||
        env.MCP_PURCHASE_CLIENT_ID?.trim() === client || env.MCP_PURCHASE_AGENT_ID?.trim() === agent) return null;
    const row = { agent, client, slot, platform, mode, rpm };
    // Validate against the same snapshot as URL registrations. No insertion.
    return compatibleReview(env, row) ? row : null;
  } catch { return null; }
}

// Reject the newcomer only on collisions. Its credentials must never enter
// ordinary purchaseBindings, URL-pilot or direct partner maps.
function privateKeyFor(row, env) {
  const name = 'MCP_PURCHASE_AGENT_KEY_' + row.slot;
  const key = env[name];
  if (!validKey(key)) return null;
  for (const other of Object.keys(env)) {
    if (other !== name && /^MCP_PURCHASE_AGENT_KEY(?:_|$)/.test(other) && env[other]?.trim() === key) return null;
  }
  const { parseSecretList } = require('../api/gateway/access/invokeAuthEmergencyFallback');
  const existing = parseSecretList(env.PIVOTA_API_KEY, env.AGENT_API_KEY, env.SHOP_GATEWAY_AGENT_API_KEY,
    env.CREATOR_INVOKE_API_KEY, env.PIVOTA_BACKEND_AGENT_API_KEY, env.PIVOTA_AGENT_API_KEY,
    env.AGENT_AUTH_EMERGENCY_API_KEY, env.AGENT_AUTH_EMERGENCY_FALLBACK_KEYS);
  return existing.includes(key) ? null : key;
}

function activeRegistration(env = process.env) {
  const row = registration(env);
  if (!row || !privateKeyFor(row, env) ||
      env.MCP_PURCHASE_OAUTH_ENABLED !== '1' || env.MCP_OAUTH_ENABLED !== '1' || isSandbox(env) ||
      env.AGENPAZ_PRODUCT_READ_ENABLED !== '1' || !guestBrowserGatewayEnabled(env) ||
      env.MCP_OAUTH_RESOURCE !== NATIVE_RESOURCE || env.MCP_PURCHASE_RESOURCE !== NATIVE_RESOURCE) return null;
  return row;
}

function access(c, env, now, approved) {
  const row = activeRegistration(env);
  if (!row || row.client !== c.client_id ||
      c.aud !== resource || !c.iss || c.iss !== env.MCP_PURCHASE_ISSUER ||
      c.token_type !== 'access' || c.scope !== scope || Object.hasOwn(c, 'scp') ||
      (Object.hasOwn(c, 'azp') && c.azp !== c.client_id) ||
      typeof c.sub !== 'string' || !c.sub || c.sub !== c.sub.trim() || c.sub.startsWith('mcpguest_') || c.sub.startsWith('guest:') ||
      typeof c.jti !== 'string' || !c.jti.trim() ||
      !Number.isSafeInteger(c.exp) || c.exp <= now / 1000 ||
      !approved(row.agent, c, env, now, 'reviewer')) return null;
  return { agent: row.agent, platform: row.platform, mode: row.mode, rpm: row.rpm };
}

function bearerOnly(req) {
  const headers = credentialHeaders(req);
  return !req.syntheticCaller && headers?.size === 1 && headers.has('authorization') &&
    /^Bearer [^\s,]{1,8192}$/i.test(req.headers.authorization);
}

// A separate API key normally wins before OAuth verification. Never let it
// silently change the channel of a Gemini request, even after revocation.
// Untrusted token data is used only to DENY, never as identity or a grant.
function mixedChannel(req) {
  if (!req?.headers?.authorization || bearerOnly(req)) return false;
  const values = [req.headers.authorization];
  if (Array.isArray(req.rawHeaders)) {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === 'authorization') values.push(req.rawHeaders[i + 1]);
    }
  }
  return values.some(value => {
    if (typeof value !== 'string') return false;
    return value.split(',').some(part => {
      const payload = /^Bearer\s+[^.\s]+\.([a-zA-Z0-9_-]+)\./i.exec(part.trim())?.[1];
      if (!payload || payload.length > 16384) return false;
      try { return applies(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))); }
      catch { return false; }
    });
  });
}

function readCredential(req, c, profile, env) {
  const row = registration(env);
  if (req?.path !== path || !row || !profile?.geminiReview || !profile.readAllowed || row.agent !== profile.agent ||
      row.client !== c.client_id || !bearerOnly(req) || req.body?.method !== 'tools/call' ||
      req.body.params?.name !== 'read_storefront_product' ||
      !require('./geminiProduct').valid(req.body.params.arguments)) return null;
  const key = privateKeyFor(row, env);
  return key ? { agentId: row.agent, key, token: req.headers.authorization.slice(7) } : null;
}

module.exports = { path, resource, scope, applies, activeRegistration, access, bearerOnly, mixedChannel, readCredential };
