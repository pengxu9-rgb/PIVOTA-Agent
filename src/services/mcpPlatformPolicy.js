'use strict';

const { createHash } = require('node:crypto');
const urlPilot = require('./urlPurchasePilot');
const gemini = require('./geminiReview');
const { isProduction } = require('../config/platform');
const { purchaseBindings } = require('./mcpPurchaseClients');

const isolated = require('./isolatedUrlPilots');
const titles = Object.freeze({
  chatgpt: 'Check a product page for ChatGPT',
  claude: 'Read product evidence for Claude',
  gemini: 'Look up a product and variants for Gemini',
  grok: 'Check an item for Grok',
  muse: 'Preview a product for Meta AI',
  copilot: 'Check a product page for Microsoft Copilot Studio',
  perplexity: 'Read product details for Perplexity',
  chance: 'Read a storefront item for Chance.ai',
  custom: 'Check a storefront product',
});
const reads = new Set(['search_catalog', 'get_product', 'get_offers', 'get_alternatives',
  'recommend_products', 'get_intel', 'read_storefront_product']);
// What start_purchase and get_order say while add_delivery_details is listed (mcp-server/src/commerceToolSurface.js).
const CHAT_DELIVERY_SENTENCE = 'While `next_action.kind` is `shipping_address`, the buyer can enter their email and address on that page or tell you them here: then call add_delivery_details.';
const purchases = new Set(['prepare_purchase', 'start_purchase', 'add_delivery_details', 'list_recent_orders']);
const agentBuckets = new Map();
const MAX_KEYS_PER_AGENT = 10000;
const warned = new Set();

function warnOnce(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(message);
}

function rows(raw, limit) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 32768) return null;
  try {
    const result = JSON.parse(raw);
    return Array.isArray(result) && result.length <= limit ? result : null;
  } catch { return null; }
}

function profile(agentId, env, binding) {
  const off = { platform: 'custom', mode: 'off', rpm: 0 };
  if (isolated.reservedAgent(agentId)) {
    const entry = isolated.registrations(env).get(agentId);
    if (!entry) return { ...off, isolated: true };
    const { platform, mode, rpm } = entry;
    return { platform, mode, rpm, isolated: true };
  }
  if (env.MCP_AGENT_ROLLOUT_JSON === undefined) {
    // Only the exact validated primary OAuth pair inherits the pre-rollout
    // checkout path. Supplemental clients never have a null key slot.
    if (binding?.slot === null && binding.agentId === agentId) {
      return { platform: 'chatgpt', mode: 'pilot_open', rpm: 0 };
    }
    return { ...off, mode: 'discovery' };
  }
  const registry = rows(env.MCP_AGENT_ROLLOUT_JSON, 65);
  if (!registry) return off;
  let match;
  for (const entry of registry) {
    if (!Array.isArray(entry) || entry[0] !== agentId) continue;
    const [id, platform, mode, rpm] = entry;
    // Invalid or duplicate rows disable only the named registration.
    if (match || entry.length !== 4 || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
        typeof platform !== 'string' || !Object.hasOwn(titles, platform) ||
        !['off', 'review', 'discovery', 'pilot', 'pilot_open', ...urlPilot.modes].includes(mode) ||
        !Number.isSafeInteger(rpm) || rpm < 1 || rpm > 600) return off;
    match = { platform, mode, rpm };
  }
  return match || { ...off, mode: 'discovery' };
}

// Derived only from verified identities, never from caller-supplied session IDs.
// Keep the digest out of telemetry and expire inactive keys after one minute.
function bucketKey(agent, claims) {
  if (!claims?.iss || !claims.sub) return agent;
  return createHash('sha256').update(JSON.stringify([agent, claims.iss, claims.client_id, claims.sub])).digest('hex');
}

function throttled(agent, key, rpm, now) {
  // Only configured agents (up to 65) reach here. Both maps are ordered by
  // last admission, so an idle agent can be dropped without scanning buyers.
  for (const [id, state] of agentBuckets) {
    if (state.last > now - 60000) break;
    agentBuckets.delete(id);
  }
  const buckets = agentBuckets.get(agent)?.buckets || new Map();
  for (const [id, calls] of buckets) {
    if (calls[calls.length - 1] > now - 60000) break;
    buckets.delete(id);
  }
  if (!buckets.has(key) && buckets.size >= MAX_KEYS_PER_AGENT) return true;
  const recent = (buckets.get(key) || []).filter(t => t > now - 60000);
  if (recent.length >= rpm) return true;
  recent.push(now);
  buckets.delete(key);
  buckets.set(key, recent);
  agentBuckets.delete(agent);
  agentBuckets.set(agent, { last: now, buckets });
  return false;
}

function isDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

// Count even malformed copies before accepting any grant. A conflicting
// revocation must never turn into an approval because of row ordering.
function digestCounts(grants, slot) {
  const counts = new Map();
  for (const row of grants) {
    if (!Array.isArray(row) || !isDigest(row[slot])) continue;
    counts.set(row[slot], (counts.get(row[slot]) || 0) + 1);
  }
  return counts;
}

// Each list has its own setting and hash prefix, so a row copied into another list grants nothing there.
const GRANTS = {
  url: { setting: 'MCP_URL_PILOT_BUYERS_JSON', prefix: 'url-buyer-v1', name: 'URL buyer', days: 30 },
  buyer: { setting: 'MCP_PILOT_BUYERS_JSON', prefix: 'buyer-v1', name: 'pilot', days: 30 },
  reviewer: { setting: 'MCP_REVIEWERS_JSON', prefix: 'review-v1', name: 'reviewer', days: 7 },
  // Named testers of the hosted catalog search. Never a permission to buy or review.
  search: { setting: 'MCP_CATALOG_TESTERS_JSON', prefix: 'search-v1', name: 'search tester', days: 30 },
};

function approved(agent, c, env, now, kind = 'buyer') {
  const list = GRANTS[kind];
  const raw = env[list.setting];
  const grants = rows(raw, 350);
  if (raw !== undefined && !grants) warnOnce(`Invalid or oversized ${list.name} registry`);
  if (!grants || ![c.iss, c.client_id, c.sub].every(v => typeof v === 'string' && v.trim())) return false;
  const hash = createHash('sha256').update(JSON.stringify([list.prefix, agent, c.iss, c.client_id, c.sub])).digest('hex');
  const keys = digestCounts(grants, 0);
  const owners = kind === 'buyer' ? digestCounts(grants, 4) : null;
  let ok = false;
  for (const entry of grants) {
    const row = Array.isArray(entry) ? entry : [];
    const [key, issued, expiry, allow, owner] = row;
    const validShape = row.length === 4 || (row.length === 5 && owners?.get(owner) === 1);
    if (!validShape || keys.get(key) !== 1 ||
        !Number.isSafeInteger(issued) || issued < 0 || !Number.isSafeInteger(expiry) ||
        expiry <= issued || expiry - issued > list.days * 86400 || typeof allow !== 'boolean') {
      warnOnce(`Invalid or duplicate ${list.name} grant`);
      continue;
    }
    if (hash === key && issued <= now / 1000 && now / 1000 < expiry && allow) ok = true;
  }
  return ok;
}

function pilotBuyer(mode, agent, claims, env, now) {
  // A verified agent key alone and a guest checkout scope are insufficient,
  // even if somebody accidentally issued a grant to the guest subject.
  if (![claims.iss, claims.client_id, claims.sub].every(v => typeof v === 'string' && v.trim()) ||
      claims.sub.trim().startsWith('mcpguest_')) return false;
  return mode === 'pilot_open' || (mode === 'pilot' && approved(agent, claims, env, now));
}

function limited(config, agent, claims, eligible, env, now) {
  const checkout = !!eligible && typeof claims.sub === 'string' && !!claims.sub &&
    claims.sub === claims.sub.trim() && !claims.sub.startsWith('mcpguest_');
  return { ...config, agent, urlPilot: true, discovery: false, checkout,
    pilot: checkout && approved(agent, claims, env, now, 'url'), bucket: bucketKey(agent, claims) };
}

// Only verified OAuth outcomes enter this policy. Restrict the native OAuth
// surface for dedicated clients and explicit read-only grants only.
function access(outcome, env = process.env, now = Date.now()) {
  if (outcome?.mode !== 'oauth') return null;
  const c = outcome.claims || {};
  if (gemini.applies(c)) {
    const review = gemini.access(c, env, now, approved);
    return { platform: 'gemini', mode: 'off', rpm: 0, ...review, geminiReview: true,
      isolated: true, urlPilot: true, discovery: !!review, readAllowed: !!review,
      pilot: false, checkout: false, bucket: review && bucketKey(review.agent, c) };
  }
  const binding = purchaseBindings(env).get(c.client_id);
  const scopes = typeof c.scope === 'string' ? c.scope.trim().split(/\s+/) : [];
  const discovery = scopes.includes('pivota.discovery');
  if (!binding && !discovery) return null;
  const agent = binding?.agentId;
  const config = agent ? profile(agent, env, binding) : { platform: 'custom', mode: 'discovery', rpm: 0 };
  const checkout = !discovery && scopes.includes('pivota.checkout');
  if (urlPilot.modes.includes(config.mode)) {
    return limited(config, agent, c, config.mode === 'url_pilot' && c.scope === 'pivota.checkout' &&
      !Object.hasOwn(c, 'scp') && (!Object.hasOwn(c, 'azp') || c.azp === c.client_id), env, now);
  }
  config.bucket = bucketKey(agent, c);
  if (config.mode === 'review') {
    // Hosts can take the advertised checkout scope. A review grant still
    // permits reads only. Existing owners can poll a known purchase ID.
    const authorized = (c.scope === 'pivota.discovery' || c.scope === 'pivota.checkout') &&
      approved(agent, c, env, now, 'reviewer');
    return { ...config, mode: authorized ? 'review' : 'off', agent, pilot: false,
      checkout, discovery: true, review: true };
  }
  const pilot = !!agent && checkout && pilotBuyer(config.mode, agent, c, env, now);
  return { ...config, agent, pilot, checkout, discovery };
}

// Only use the API-key identity and the verified JWT result, never raw headers.
function managedPartner(agent, env = process.env) {
  if (isolated.reservedAgent(agent)) return true;
  if (!agent || env.MCP_AGENT_ROLLOUT_JSON === undefined) return false;
  // Existing unrelated API-key clients keep their own dialects and policy.
  const registry = rows(env.MCP_AGENT_ROLLOUT_JSON, 65);
  return !!registry && registry.some(r => Array.isArray(r) && r[0] === agent);
}

// Match the backend's owner binding. A higher-priority alias must never
// conceal a different signed buyer in a lower-priority field.
function canonicalPartner(c) {
  if (![c?.iss, c?.sub].every(s => typeof s === 'string' && !!s && s === s.trim()) ||
      c.sub.startsWith(c.iss + ':') || c.sub.startsWith('mcpguest_')) return false;
  return ['agent_user_ref', 'agentUserRef', 'user_ref', 'userRef'].every(key =>
    !Object.hasOwn(c, key) || c[key] === c.sub || c[key] === c.iss + ':' + c.sub);
}

function partnerAccess(agent, session, env = process.env, now = Date.now()) {
  if (!managedPartner(agent, env)) {
    // Unset keeps the existing direct channel. When an explicit registry is
    // invalid or omits a production partner, deny only new AgenPaz purchases.
    if (env.MCP_AGENT_ROLLOUT_JSON !== undefined &&
        (isProduction(env) || !rows(env.MCP_AGENT_ROLLOUT_JSON, 65))) return { denyPurchasesOnly: true };
    return null;
  }
  const config = profile(agent, env);
  if (config.isolated && config.mode !== 'url_partner') {
    return { ...config, agent, mode: 'off', checkout: false, pilot: false, urlPilot: true };
  }
  const diagnostics = session?.identity_diagnostics;
  const binding = diagnostics?.issuer_binding;
  const c = diagnostics?.verified === true && (!session.agent_id || session.agent_id === agent) &&
    (!binding || (binding.agent_id === agent && binding.iss === session.claims?.iss)) ? session.claims : null;
  const claims = { iss: c?.iss, client_id: 'direct', sub: c?.sub };
  if (urlPilot.modes.includes(config.mode)) {
    return limited(config, agent, claims, config.mode === 'url_partner' && binding && canonicalPartner(c) &&
      session.agent_id === agent && !!session.user_ref && !!session.acp_session_id, env, now);
  }
  const pilot = pilotBuyer(config.mode, agent, claims, env, now);
  const review = config.mode === 'review';
  if (config.mode === 'review' && !approved(agent, claims, env, now, 'reviewer')) config.mode = 'off';
  return { ...config, agent, pilot, checkout: !!c, review, discovery: !pilot, bucket: bucketKey(agent, claims) };
}

function allows(p, name) {
  if (p.geminiReview) return p.readAllowed && name === 'read_storefront_product';
  if (name === 'get_order') return p.checkout;
  if (p.urlPilot) return p.pilot && urlPilot.names.includes(name);
  if (p.mode === 'off') return false;
  if (purchases.has(name)) return p.pilot;
  return reads.has(name);
}

// get_order stays for a host that may not buy, and must not send it to a tool it does not have.
function withoutUnlistedChatTool(out) {
  const tools = out?.body?.result?.tools;
  const said = ' ' + CHAT_DELIVERY_SENTENCE;
  if (!Array.isArray(tools) || tools.some(t => t.name === 'add_delivery_details') || !tools.some(t => t.description?.includes(said))) return out;
  return { ...out, body: { ...out.body, result: { ...out.body.result,
    tools: tools.map(t => (t.description?.includes(said) ? { ...t, description: t.description.replace(said, '') } : t)) } } };
}

// Every tools/list answer passes here last, whoever asks.
function filter(out, p) {
  return withoutUnlistedChatTool(allowedTools(out, p));
}

function allowedTools(out, p) {
  const result = out?.body?.result;
  if (!p || !Array.isArray(result?.tools)) return out;
  if (p.geminiReview) {
    const tools = p.readAllowed ? require('./geminiProduct').projectTools(result.tools) : [];
    return { ...out, body: { jsonrpc: '2.0', id: out.body.id, result: { tools } } };
  }
  if (p.denyPurchasesOnly) {
    const tools = result.tools.filter(t => !purchases.has(t.name));
    return { ...out, body: { ...out.body, result: { ...result, tools } } };
  }
  const tools = result.tools.filter(t => allows(p, t.name) && !(p.review && t.name === 'get_order')).map(t => {
    if (t.name !== 'read_storefront_product') return t;
    const title = titles[p.platform];
    return { ...t, title, description: title + '. Observed prices do not authorize checkout. ' + t.description,
      annotations: { ...t.annotations, readOnlyHint: true, destructiveHint: false } };
  });
  return { ...out, body: { ...out.body, result: { ...result, tools: p.urlPilot ? urlPilot.project(tools) : tools } } };
}

function admit(p, rpc, door, log, now = Date.now()) {
  if (!p) return null;
  if (p.denyPurchasesOnly) {
    const requests = Array.isArray(rpc) ? rpc : [rpc];
    return requests.some(r => r?.method === 'tools/call' && purchases.has(r.params?.name)) ? 'deny' : null;
  }
  if (!p.agent && !p.discovery && door !== 'mcp') return null;
  const name = rpc?.params?.name;
  const handshake = ['initialize', 'notifications/initialized', 'ping', 'tools/list'].includes(rpc?.method);
  const owner = name === 'get_order' && p.checkout && /^(?:pp|ap)_[0-9a-f]{24}$/.test(rpc?.params?.arguments?.order_id || '');
  // A client may negotiate another dialect, but native permissions never
  // authorize its inventory or actions on that other resource.
  const allowed = p.geminiReview
    ? door === 'mcp' && p.readAllowed && (handshake || (rpc?.method === 'tools/call' &&
        allows(p, name) && require('./geminiProduct').valid(rpc.params.arguments)))
    : handshake ? (door === 'mcp' || rpc.method !== 'tools/list')
    : door === 'mcp' && rpc?.method === 'tools/call' && allows(p, name) && (name !== 'get_order' || owner)
      && (!p.urlPilot || urlPilot.valid(name, rpc.params.arguments));
  let decision = allowed ? 'allow' : 'deny';
  // Independent of the shared caller limits. Never throttle owner recovery here.
  if (allowed && p.agent && p.rpm > 0 && rpc.method === 'tools/call' && !owner &&
      throttled(p.agent, p.bucket || p.agent, p.rpm, now)) decision = 'throttle';
  const tool = handshake ? rpc.method : reads.has(name) || purchases.has(name) || name === 'get_order' ? name : 'other';
  log.info({ platform: p.platform, agent: p.agent || 'unbound', mode: p.mode, tool, decision }, 'mcp_platform_access');
  return decision === 'allow' ? null : decision;
}

module.exports = { CHAT_DELIVERY_SENTENCE, managedPartner, partnerAccess, access, filter, admit, profile, approved };
