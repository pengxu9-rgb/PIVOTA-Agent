'use strict';

const { credentialHeaders } = require('./credentialHeaders');
const platforms = Object.freeze(['chatgpt', 'claude', 'gemini', 'grok', 'muse', 'copilot', 'perplexity', 'chance', 'custom']);
const reservedAgent = id => typeof id === 'string' && id.trim().startsWith('agent_url_');
const validKey = key => typeof key === 'string' && /^ak_live_[0-9a-f]{64}$/.test(key);
const identifier = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const validSlot = slot => typeof slot === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(slot);

function rows(raw, size, limit) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 32768) throw new Error('Invalid registry');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length > limit ||
      parsed.some(r => !Array.isArray(r) || r.length !== size)) throw new Error('Invalid registry');
  return parsed;
}

// Keep in sync with backend services/url_pilot_registry.py. A fault can
// disable the isolated group only. No writes to the existing maps or env.
function checkedRegistrations(env, review) {
  const raw = env.MCP_URL_PILOT_REGISTRY_JSON ?? (review ? '[]' : undefined);
  if (!raw) return new Map();
  try {
    // JSON.parse collapses 1e0, 1.0 and 1.0000000000000001 to 1.
    // Backend registration accepts only integer tokens.
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 32768 ||
        /[.eE]/.test(raw.replace(/"(?:[^"\\]|\\.)*"/g, ''))) return new Map();
    const primary = env.MCP_PURCHASE_AGENT_ID;
    const client = env.MCP_PURCHASE_CLIENT_ID;
    if (reservedAgent(primary) || (primary && !identifier(primary)) || (client && !identifier(client))) return new Map();
    const agents = new Set([primary]);
    const clients = new Set([client]);
    const slots = new Set();
    for (const [id] of rows(env.MCP_AGENT_ROLLOUT_JSON ?? '[]', 4, 65)) {
      if (!identifier(id) || reservedAgent(id)) return new Map();
      agents.add(id);
    }
    for (const [cid, id, slot] of rows(env.MCP_PURCHASE_CLIENTS_JSON ?? '[]', 3, 64)) {
      if (!identifier(cid) || !identifier(id) || reservedAgent(id) || !validSlot(slot)) return new Map();
      agents.add(id);
      clients.add(cid);
      slots.add(slot);
    }
    const result = new Map();
    for (const [id, platform, mode, rpm, clientId, slot] of rows(raw, 6, 32)) {
      if (!identifier(id) || agents.has(id) || !platforms.includes(platform) ||
          !Number.isSafeInteger(rpm) || rpm < 1 || rpm > 600) return new Map();
      if (mode === 'url_pilot') {
        if (!/^agent_url_o_[0-9a-f]{16}$/.test(id) || platform === 'chance' || !identifier(clientId) ||
            !/^mcpc_url_[0-9a-f]{32}$/.test(clientId) || clients.has(clientId) ||
            !validSlot(slot) || slots.has(slot)) return new Map();
        clients.add(clientId);
        slots.add(slot);
      } else if (mode !== 'url_partner' || !/^agent_url_d_[0-9a-f]{16}$/.test(id) ||
          !['chance', 'custom'].includes(platform) || clientId !== null || slot !== null) return new Map();
      agents.add(id);
      result.set(id, { agentId: id, platform, mode, rpm, clientId, slot, isolated: true });
    }
    if (review && (agents.has(review.agent) || clients.has(review.client) || slots.has(review.slot))) return null;
    return review || result;
  } catch { return new Map(); }
}

function registrations(env = process.env) {
  return checkedRegistrations(env, null);
}

function compatibleReview(env, review) {
  return checkedRegistrations(env, review) === review;
}

function directAllowed(req, env = process.env) {
  const a = req.invokeAuth;
  const headers = credentialHeaders(req);
  return a?.auth_mode === 'api_key' && a.introspect_auth_source === 'url_pilot_key' &&
    !a.cache_hit && !a.auth_replayed && !a.auth_degraded && !req.syntheticCaller &&
    headers?.size === 2 && headers.has('x-agent-api-key') && headers.has('x-agent-user-jwt') &&
    validKey(a.raw_token) && a.raw_token === req.headers['x-agent-api-key'] &&
    registrations(env).get(a.agent_id)?.mode === 'url_partner';
}

module.exports = { platforms, reservedAgent, validKey, registrations, compatibleReview, directAllowed };
