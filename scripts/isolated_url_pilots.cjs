'use strict';

// Offline, one registration at a time. Never load a service environment,
// resolve a secret, issue a grant, change settings or call a purchase tool.
const { isDeepStrictEqual: same } = require('node:util');
const { registrations, reservedAgent, platforms } = require('../src/services/isolatedUrlPilots');
const { purchaseBindings } = require('../src/services/mcpPurchaseClients');
const { profile } = require('../src/services/mcpPlatformPolicy');
const { readCallerLimitsConfig } = require('../src/guardrails/mcpCallerLimitsConfig');
const { reviewCapture } = require('./url_pilot_evidence.cjs');
const issuer = 'https://api.pivota.cc';
const resource = 'https://commerce.mcp.pivota.cc/mcp';
const check = ok => { if (!ok) throw new Error('Hold isolated URL pilot'); };
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) && !/^0+$/.test(v);
const id = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s);
function fields(obj, names) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) && same(Object.keys(obj).sort(), names.slice().sort()));
}

const confirmations = ['all_agents_inventoried', 'distinct_credential_verified', 'service_and_fallback_keys_checked',
  'immutable_binding_verified',
  'no_prior_grant', 'other_settings_unchanged', 'postgres_primary_verified', 'migration_067_verified',
  'both_releases_verified', 'legacy_contracts_verified'];

function guide(host, channel = host === 'chance' ? 'direct' : 'oauth') {
  check(platforms.includes(host) && (channel === 'direct' ? ['chance','custom'].includes(host)
    : channel === 'oauth' && host !== 'chance'));
  return {
    host, channel, endpoint: resource, status: 'private_review_only',
    registration: channel === 'direct'
      ? { mode:'url_partner', headers:['X-Agent-API-Key','X-Agent-User-JWT'], verify:['issuer','audience','subject','session','agent_binding'] }
      : { mode:'url_pilot', scope:'pivota.checkout', verify:['exact_https_callback','confidential_client','S256','issuer','resource'] },
    early_access_required: host === 'muse',
    allowed_qualification_calls: ['initialize','notifications/initialized','tools/list','read_storefront_product','prepare_purchase'],
    writes: false, activation_approved: false,
  };
}

function inventory(s) {
  fields(s, ['web','gateway','fingerprints','overrides','first_party','limits_mode','pilot_enforce','atomic']);
  const { web, gateway, fingerprints, overrides, first_party } = s;
  fields(web, ['primary','clients','rollout','isolated','grants_hash','issuer','resource']);
  check(same(web, gateway) && digest(web.grants_hash) && web.issuer === issuer && web.resource === resource);
  const { primary, clients, rollout, isolated } = web;
  check(Array.isArray(primary) && primary.length === 2 && primary.every(id) && !reservedAgent(primary[1]));
  check((clients === null || Array.isArray(clients)) && (rollout === null || Array.isArray(rollout)) &&
    (isolated === null || Array.isArray(isolated)));
  const env = { MCP_PURCHASE_CLIENT_ID:primary[0], MCP_PURCHASE_AGENT_ID:primary[1] };
  if (clients !== null) env.MCP_PURCHASE_CLIENTS_JSON = JSON.stringify(clients);
  if (rollout !== null) env.MCP_AGENT_ROLLOUT_JSON = JSON.stringify(rollout);
  if (isolated !== null) env.MCP_URL_PILOT_REGISTRY_JSON = JSON.stringify(isolated);
  const active = registrations(env);
  check(active.size === (isolated || []).length);
  const bindings = purchaseBindings(env);
  check(bindings.size === 1 + (clients || []).length + (isolated || []).filter(row => row[4]).length);
  const agents = new Set(Array.from(bindings.values(), b => b.agentId));
  for (const row of rollout || []) {
    check(Array.isArray(row) && row.length === 4 && id(row[0]) &&
      same(profile(row[0], env), { platform:row[1], mode:row[2], rpm:row[3] }));
    agents.add(row[0]);
  }
  for (const agent of active.keys()) agents.add(agent);
  check(fingerprints && typeof fingerprints === 'object' && !Array.isArray(fingerprints));
  const hashes = Object.values(fingerprints);
  check([...agents].every(a => Object.hasOwn(fingerprints, a)) && hashes.every(digest) &&
    Object.keys(fingerprints).every(id) && new Set(hashes).size === hashes.length);
  check(Array.isArray(first_party) && first_party.every(id) && !first_party.some(reservedAgent));
  check(['observe','enforce'].includes(s.limits_mode) &&
    [null,'0','1'].includes(s.pilot_enforce) && [null,'0','1'].includes(s.atomic));
  check(typeof overrides === 'string' && Buffer.byteLength(overrides) <= 32768);
  const limits = JSON.parse(overrides);
  check(limits && !Array.isArray(limits) && typeof limits === 'object' && JSON.stringify(limits) === overrides &&
    !readCallerLimitsConfig({ MCP_CALLER_LIMITS_OVERRIDES_JSON: overrides }).overridesError);
  for (const [key, pair] of Object.entries(limits)) {
    check(key && key === key.trim() && pair && typeof pair === 'object' && !Array.isArray(pair) &&
      Object.keys(pair).length && Object.entries(pair).every(([k,n]) =>
        ['rpm','concurrency'].includes(k) && Number.isSafeInteger(n) && n >= 0));
  }
  return limits;
}

function compare(input) {
  fields(input, ['baseline','candidate','addition','quota','confirmed']);
  const { baseline, candidate, addition, quota, confirmed } = input;
  fields(confirmed, confirmations);
  check(confirmations.every(k => confirmed[k] === true));
  const before = inventory(baseline);
  const after = inventory(candidate);
  fields(quota, ['rpm','concurrency']);
  check(Number.isSafeInteger(quota.rpm) && quota.rpm >= 1 && quota.rpm <= 600 &&
    Number.isSafeInteger(quota.concurrency) && quota.concurrency >= 1 && quota.concurrency <= 20);
  check(Array.isArray(addition) && addition.length === 6);
  const [agent,host,mode,,client] = addition;
  const direct = 'agent:' + agent;
  const caller = client ? 'oauth:' + issuer + '#' + client : direct;
  check(!Object.hasOwn(before, caller) && !Object.hasOwn(before, direct) && !Object.hasOwn(baseline.fingerprints, agent));
  const web = { ...baseline.web, isolated:[...(baseline.web.isolated || []), addition] };
  const expected = { ...baseline, web, gateway:web,
    fingerprints:{ ...baseline.fingerprints, [agent]:candidate.fingerprints[agent] },
    overrides:{ ...before, [caller]:quota } };
  check(same(expected, { ...candidate, overrides:after }));
  return { host, mode, status:'requires_operator_review', previous_agents:Object.keys(baseline.fingerprints).length,
    grants_changed:false, settings_written:false, activation_approved:false };
}

// Correlate an independently supplied registration reference and active
// channel with the existing strict lifecycle, schema, product and price checks.
async function certify(host, channel, registration, since, backend, gateway, capture) {
  const expected = guide(host, channel);
  const result = await reviewCapture(host, since, backend, gateway, capture);
  check(result.mode === expected.registration.mode && registration === capture.events[0].registration_ref);
  return { ...result, activation_approved:false };
}

// Require a second, independent projection of the gateway's completion logs.
// This comparison cannot authenticate the inputs or prove receipt by a host.
async function correlate(host, channel, registration, since, backend, gateway, input) {
  fields(input, ['capture', 'completions']);
  const { capture, completions } = input;
  const result = await certify(host, channel, registration, since, backend, gateway, capture);
  check(Array.isArray(completions) && completions.length === capture.events.length);
  const requests = new Set();
  for (const [index, event] of capture.events.entries()) {
    const row = completions[index];
    const uuid = row?.gateway_request_id;
    check(typeof uuid === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid) &&
      !requests.has(uuid));
    requests.add(uuid);
    check(same(row, {
      event:'url_pilot_rpc_finished', time:Date.parse(event.at), gateway_request_id:uuid,
      platform:host, mode:result.mode, method:event.method, tool:event.tool, status:event.status,
      decision:'allow', protocol_version:event.protocol_version, response_ok:true, private_no_store:true,
    }));
  }
  return { ...result, matched_gateway_completions:requests.size };
}

async function main([operation, ...args]) {
  if (operation === 'guide') {
    check(args.length === 1 || args.length === 2);
    return guide(...args);
  }
  check((operation === 'compare' && args.length === 0) ||
    (['certify','correlate'].includes(operation) && args.length === 6));
  const parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= (operation === 'compare' ? 524288 : 65536));
    parts.push(chunk);
  }
  const raw = new TextDecoder('utf-8', { fatal:true }).decode(Buffer.concat(parts));
  const input = JSON.parse(raw);
  check(JSON.stringify(input) === raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, s => s[0] === '"' ? s : ''));
  if (operation === 'compare') return compare(input);
  return operation === 'correlate' ? correlate(...args, input) : certify(...args, input);
}

if (require.main === module) main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result)))
  .catch(() => { console.error('HOLD. Isolated registration or evidence could not be verified.'); process.exitCode = 1; });
module.exports = { confirmations, guide, compare, certify, correlate };
