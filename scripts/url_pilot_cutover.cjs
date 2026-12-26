'use strict';

// Offline comparison only. Never read a serving config, secrets or buyer rows.
// The first registry migration changes the meaning of omitted direct agents,
// so this checker can only assess additions to an existing explicit registry.
const { isDeepStrictEqual: same } = require('node:util');
const { propose } = require('./url_purchase_pilot.cjs');
const { plan } = require('./agent_platforms.cjs');
const { profile } = require('../src/services/mcpPlatformPolicy');
const { reservedPilot } = require('../src/services/mcpPurchaseClients');
const { readCallerLimitsConfig } = require('../src/guardrails/mcpCallerLimitsConfig');

const check = valid => { if (!valid) throw new Error('Hold URL pilot cutover'); };
const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const fields = (obj, keys) => check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
  same(Object.keys(obj).sort(), keys.slice().sort()));
const serviceFields = ['primary', 'clients', 'rollout', 'grants_hash', 'issuer', 'resource'];
const confirmations = ['complete_inventory','credentials_verified','postgres_sync_verified',
  'registration_verified','other_settings_unchanged','no_existing_grant_for_addition'];

function inventory(snapshot) {
  fields(snapshot, ['web','gateway','keys','overrides','first_party','limits_mode','pilot_enforce']);
  const { web, gateway, keys, first_party, overrides } = snapshot;
  fields(web, serviceFields);
  check(same(web, gateway) && digest(web.grants_hash) && web.issuer === 'https://api.pivota.cc' &&
    web.resource === 'https://commerce.mcp.pivota.cc/mcp');
  const { primary, clients, rollout } = web;
  check(Array.isArray(primary) && primary.length === 2 && typeof primary[0] === 'string' &&
    Array.isArray(clients) && Array.isArray(rollout) && rollout.length > 0 && rollout.length <= 65);
  const bindings = new Map([[primary[1], [primary[0], null]]]);
  for (const row of clients) {
    check(Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' &&
      typeof row[2] === 'string' && !bindings.has(row[1]));
    bindings.set(row[1], [row[0], row[2]]);
  }
  const settings = { MCP_AGENT_ROLLOUT_JSON: JSON.stringify(rollout) };
  check(Buffer.byteLength(settings.MCP_AGENT_ROLLOUT_JSON) <= 32768 && Buffer.byteLength(JSON.stringify(clients)) <= 32768);
  const rows = rollout.map(row => {
    check(Array.isArray(row) && row.length === 4);
    const [agent, host, mode, rpm] = row;
    const [client, slot] = bindings.get(agent) || [null, null];
    check(same(profile(agent, settings), {platform:host, mode, rpm}));
    if (reservedPilot(client)) check(mode === 'url_pilot');
    if (mode === 'url_pilot') check(!!client && !!slot);
    if (mode === 'url_partner') check(!client);
    if (agent === primary[1]) check(host === 'chatgpt' && ['pilot','pilot_open'].includes(mode));
    return [host, agent, client, slot, rpm];
  });
  const configured = plan(rows, {pilotInventory:true});
  check(configured.required_key_slots.length === bindings.size);
  fields(keys, rows.map(row => row[1]));
  check(Object.values(keys).every(digest) && new Set(Object.values(keys)).size === rows.length);
  check(Array.isArray(first_party) && first_party.every(x => typeof x === 'string' && /^[\w-]{1,128}$/.test(x)));
  check(['observe','enforce'].includes(snapshot.limits_mode) && [null,'0','1'].includes(snapshot.pilot_enforce));
  // Keep exact override JSON as a string to catch duplicate keys on input.
  check(typeof overrides === 'string' && Buffer.byteLength(overrides) <= 32768);
  const limits = JSON.parse(overrides);
  check(limits && typeof limits === 'object' && !Array.isArray(limits) && JSON.stringify(limits) === overrides);
  check(!readCallerLimitsConfig({MCP_CALLER_LIMITS_OVERRIDES_JSON:overrides}).overridesError);
  for (const [id, entry] of Object.entries(limits)) {
    check(id && id.trim() === id && entry && typeof entry === 'object' && !Array.isArray(entry) &&
      Object.keys(entry).length && Object.entries(entry).every(([key,n]) =>
        ['rpm','concurrency'].includes(key) && Number.isSafeInteger(n) && n >= 0));
  }
  return { rows, limits };
}

function compare({ baseline, candidate, addition, confirmed, ...other }) {
  fields(other, []);
  fields(confirmed, confirmations);
  check(confirmations.every(key => confirmed[key] === true));
  const { rows, limits } = inventory(baseline);
  const next = inventory(candidate);
  if (baseline.limits_mode === 'observe' && baseline.pilot_enforce !== '1') {
    check(!baseline.web.rollout.some(row => ['url_pilot','url_partner'].includes(row[2])));
  }
  const changes = propose([addition], rows);
  const [host, agent] = addition;
  check(!baseline.first_party.includes(agent) && !Object.hasOwn(baseline.keys, agent));
  const caller = Object.keys(changes.caller_limits_to_add)[0];
  check(!Object.hasOwn(limits, caller) && !Object.hasOwn(limits, 'agent:' + agent));
  const service = { ...baseline.web, rollout: [...baseline.web.rollout, ...changes.proposed_rows],
    clients: [...baseline.web.clients, ...changes.supplemental_clients] };
  // Only registration, one dedicated key and the new exact quota may change.
  // Grants and global enforcement are independent operator decisions.
  const expected = { ...baseline, web:service, gateway:service, keys:{...baseline.keys, [agent]:candidate.keys[agent]},
    overrides: { ...limits, ...changes.caller_limits_to_add },
    pilot_enforce: baseline.limits_mode === 'observe' ? '1' : baseline.pilot_enforce };
  check(same(expected, {...candidate, overrides:next.limits}));
  return { status:'requires_operator_review', host, mode:changes.proposed_rows[0][2],
    existing_agents:rows.length, grants_changed:false, settings_written:false };
}

if (require.main === module) {
  try {
    const raw = require('node:fs').readFileSync(0,'utf8').trim();
    const input = JSON.parse(raw);
    check(JSON.stringify(input) === raw); // reject duplicate fields, including nested settings
    console.log(JSON.stringify(compare(input)));
  } catch {
    console.error('HOLD. Review the full baseline, candidate, single addition and independent confirmations.');
    process.exitCode = 1;
  }
}

module.exports = { compare };
