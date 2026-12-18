'use strict';

const { createHash } = require('node:crypto');
const { purchaseBindings } = require('./mcpPurchaseClients');

const titles = Object.freeze({
  chatgpt: 'Check a product page for ChatGPT',
  claude: 'Read product evidence for Claude',
  gemini: 'Look up a product and variants for Gemini',
  grok: 'Check an item for Grok',
  muse: 'Preview a product for Meta AI',
  chance: 'Read a storefront item for Chance.ai',
  custom: 'Check a storefront product',
});
const reads = new Set(['search_catalog', 'get_product', 'get_offers', 'get_alternatives',
  'recommend_products', 'get_intel', 'read_storefront_product']);
const purchases = new Set(['prepare_purchase', 'start_purchase']);
const buckets = new Map();

function rows(raw, limit) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 32768) return null;
  try {
    const result = JSON.parse(raw);
    return Array.isArray(result) && result.length <= limit ? result : null;
  } catch { return null; }
}

function profile(agentId, env) {
  const off = { platform: 'custom', mode: 'off', rpm: 1 };
  if (env.MCP_AGENT_ROLLOUT_JSON === undefined) return { ...off, mode: 'discovery', rpm: 30 };
  const registry = rows(env.MCP_AGENT_ROLLOUT_JSON, 65);
  if (!registry) return off;
  const result = new Map();
  for (const entry of registry) {
    if (!Array.isArray(entry) || entry.length !== 4) return off;
    const [id, platform, mode, rpm] = entry;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || result.has(id) ||
        typeof platform !== 'string' || !Object.hasOwn(titles, platform) ||
        !['off', 'review', 'discovery', 'pilot'].includes(mode) || !Number.isSafeInteger(rpm) || rpm < 1 || rpm > 600) return off;
    result.set(id, { platform, mode, rpm });
  }
  return result.get(agentId) || off;
}

function approved(agent, c, env, now, reviewer = false) {
  const grants = rows(reviewer ? env.MCP_REVIEWERS_JSON : env.MCP_PILOT_BUYERS_JSON, 350);
  if (!grants || ![c.iss, c.client_id, c.sub].every(v => typeof v === 'string' && v.trim())) return false;
  const hash = createHash('sha256').update(JSON.stringify([reviewer ? 'review-v1' : 'buyer-v1', agent, c.iss, c.client_id, c.sub])).digest('hex');
  const seen = new Set();
  let ok = false;
  for (const row of grants) {
    if (!Array.isArray(row) || row.length !== 3) return false;
    const [key, expiry, allow] = row;
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) || seen.has(key) ||
        !Number.isSafeInteger(expiry) || expiry <= 0 || typeof allow !== 'boolean') return false;
    seen.add(key);
    if (hash === key && now / 1000 < expiry && allow) ok = true;
  }
  return ok;
}

// Only verified OAuth outcomes enter this policy. Restrict the native OAuth
// surface even for a removed registration. A stale list never grants a call.
function access(outcome, env = process.env, now = Date.now()) {
  if (outcome?.mode !== 'oauth') return null;
  const c = outcome.claims || {};
  const binding = purchaseBindings(env).get(c.client_id);
  const scopes = typeof c.scope === 'string' ? c.scope.trim().split(/\s+/) : [];
  const discovery = scopes.includes('pivota.discovery');
  if (!binding && !discovery && env.MCP_PURCHASE_OAUTH_ENABLED !== '1') return null;
  const agent = binding?.agentId;
  const config = agent ? profile(agent, env) : { platform: 'custom', mode: 'discovery', rpm: 30 };
  if (config.mode === 'review') {
    const authorized = c.scope === 'pivota.discovery' && approved(agent, c, env, now, true);
    return { ...config, mode: authorized ? 'review' : 'off', agent, pilot: false, checkout: false, discovery: true };
  }
  const checkout = !discovery && scopes.includes('pivota.checkout');
  const pilot = !!agent && checkout && config.mode === 'pilot' && approved(agent, c, env, now);
  return { ...config, agent, pilot, checkout, discovery };
}

// Only use the API-key identity and the verified JWT result, never raw headers.
function managedPartner(agent, env = process.env) {
  if (!agent || env.MCP_AGENT_ROLLOUT_JSON === undefined) return false;
  // Existing unrelated API-key clients keep their own dialects and policy.
  const registry = rows(env.MCP_AGENT_ROLLOUT_JSON, 65);
  return !registry || registry.some(r => Array.isArray(r) && r[0] === agent);
}

function partnerAccess(agent, session, env = process.env, now = Date.now()) {
  if (!managedPartner(agent, env)) return null;
  const config = profile(agent, env);
  const c = session?.identity_diagnostics?.verified === true ? session.claims : null;
  const claims = { iss: c?.iss, client_id: 'direct', sub: c?.sub };
  const pilot = config.mode === 'pilot' && approved(agent, claims, env, now);
  const review = config.mode === 'review';
  if (config.mode === 'review' && !approved(agent, claims, env, now, true)) config.mode = 'off';
  return { ...config, agent, pilot, checkout: !!c && !review, discovery: !pilot };
}

function allows(p, name) {
  if (name === 'get_order') return p.checkout;
  if (p.mode === 'off') return false;
  if (purchases.has(name)) return p.pilot;
  return reads.has(name);
}

function filter(out, p) {
  const result = out?.body?.result;
  if (!p || !Array.isArray(result?.tools)) return out;
  const tools = result.tools.filter(t => allows(p, t.name)).map(t => {
    if (t.name !== 'read_storefront_product') return t;
    const title = titles[p.platform];
    return { ...t, title, description: title + '. Observed prices do not authorize checkout. ' + t.description,
      annotations: { ...t.annotations, readOnlyHint: true, destructiveHint: false } };
  });
  return { ...out, body: { ...out.body, result: { ...result, tools } } };
}

function admit(p, rpc, door, log, now = Date.now()) {
  if (!p) return null;
  if (!p.agent && !p.discovery && door !== 'mcp') return null;
  const name = rpc?.params?.name;
  const handshake = ['initialize', 'notifications/initialized', 'ping', 'tools/list'].includes(rpc?.method);
  const owner = name === 'get_order' && p.checkout && /^(?:pp|ap)_[0-9a-f]{24}$/.test(rpc?.params?.arguments?.order_id || '');
  const allowed = door === 'mcp' && (handshake || (rpc?.method === 'tools/call' && allows(p, name) &&
    (name !== 'get_order' || owner)));
  let decision = allowed ? 'allow' : 'deny';
  // Per-process ceiling in addition to shared caller admission. No buyer keys.
  if (allowed && p.agent && rpc.method === 'tools/call' && !owner) {
    const recent = (buckets.get(p.agent) || []).filter(t => t > now - 60000);
    if (recent.length >= p.rpm) decision = 'throttle';
    else recent.push(now);
    buckets.set(p.agent, recent);
  }
  const tool = handshake ? rpc.method : reads.has(name) || purchases.has(name) || name === 'get_order' ? name : 'other';
  log.info({ platform: p.platform, agent: p.agent || 'unbound', mode: p.mode, tool, decision }, 'mcp_platform_access');
  return decision === 'allow' ? null : decision;
}

module.exports = { managedPartner, partnerAccess, access, filter, admit, profile, approved };
