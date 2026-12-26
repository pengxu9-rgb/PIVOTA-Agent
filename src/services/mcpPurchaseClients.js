'use strict';

// Contract shared with the backend. Tuples avoid duplicate object keys being
// silently overwritten by JSON.parse. IDs are exact, never case-folded.
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validSlot = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(value);

// Only the legacy environment settings tolerate surrounding whitespace.
// JWT claims and supplemental registry rows must match exactly.
const legacyId = value => typeof value === 'string' ? value.trim() : '';
const legacyClientId = env => legacyId(env.MCP_PURCHASE_CLIENT_ID);

function purchaseBindings(env = process.env) {
  const legacy = new Map();
  const client = legacyClientId(env);
  const agent = legacyId(env.MCP_PURCHASE_AGENT_ID);
  if (validId(client) && validId(agent)) legacy.set(client, { agentId: agent, slot: null });

  // Reject the entire supplement on any ambiguity. A malformed addition
  // cannot override or take down the independent ChatGPT binding.
  const raw = env.MCP_PURCHASE_CLIENTS_JSON;
  if (!raw || typeof raw !== 'string' || Buffer.byteLength(raw) > 32768) return legacy;
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    return legacy;
  }
  if (!Array.isArray(rows) || rows.length > 64) return legacy;
  const bindings = new Map(legacy);
  const agents = new Set([agent]);
  const slots = new Set();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) return legacy;
    const [clientId, agentId, slot] = row;
    if (!validId(clientId) || !validId(agentId) || !validSlot(slot) ||
        clientId === client || bindings.has(clientId) || agents.has(agentId) || slots.has(slot)) return legacy;
    bindings.set(clientId, { agentId, slot });
    agents.add(agentId);
    slots.add(slot);
  }
  return bindings;
}

// Only a fixed prefix plus a validated slot selects a secret. No credential
// comes from a token claim or tool argument. A missing key disables that row.
// A reused secret disables each affected supplement, preserving ChatGPT.
function purchaseClient(clientId, env = process.env) {
  const bindings = purchaseBindings(env);
  const binding = bindings.get(clientId);
  if (!binding) return null;
  const keyFor = slot => {
    const raw = env[slot === null ? 'MCP_PURCHASE_AGENT_KEY' : 'MCP_PURCHASE_AGENT_KEY_' + slot];
    return typeof raw === 'string' ? raw.trim() : '';
  };
  const { agentId, slot } = binding;
  const key = keyFor(slot);
  if (!/^[\x21-\x7e]+$/.test(key)) return null;
  if (slot !== null) {
    if (key === keyFor(null)) return null;
    for (const other of bindings.values()) {
      if (other.slot && other.slot !== slot && key === keyFor(other.slot)) return null;
    }
  }
  return { agentId, key };
}

const reservedPilot = id => typeof id === 'string' && id.trim().startsWith('mcpc_url_');
const dedicatedPilot = id => typeof id === 'string' && /^mcpc_url_[a-f0-9]{32}$/.test(id);

module.exports = { reservedPilot, dedicatedPilot, legacyClientId, purchaseBindings, purchaseClient };
