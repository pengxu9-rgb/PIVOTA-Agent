'use strict';

// Offline planning and signed-in host verification. No deployment or purchase operations.
const { hosts, plan } = require('./agent_platforms.cjs');
const { names, startKeys } = require('../src/services/urlPurchasePilot');
const { isStorefrontSelection } = require('../src/services/storefrontProduct');

function check(ok) {
  if (!ok) throw new Error('URL pilot evidence or configuration is incomplete');
}

// A proposal for review, never a replacement registry. Do not move an existing
// primary or direct registration implicitly when adding a new host.
function propose(rows, existing) {
  check(Array.isArray(rows) && Array.isArray(existing) && existing.length > 0 && existing.length + rows.length <= 65);
  const current = plan(existing);
  const added = plan(rows);
  plan([...existing, ...rows]); // rejects collisions between existing and proposed agents, clients or slots
  check(existing.some(([host,,client,slot]) => host === 'chatgpt' && client && slot === null));
  check(rows.every(([, , client, slot]) => !client || slot !== null));
  return {
    status: 'requires_review',
    endpoint: 'https://commerce.mcp.pivota.cc/mcp',
    preserve_agents: current.MCP_AGENT_ROLLOUT_JSON.map(([agent]) => agent),
    proposed_rows: rows.map(([host, agent, client,, rpm]) => [agent, host, client ? 'url_pilot' : 'url_partner', rpm]),
    supplemental_clients: added.MCP_PURCHASE_CLIENTS_JSON,
    required_key_slots: added.required_key_slots,
    caller_limits_to_add: added.MCP_CALLER_LIMITS_OVERRIDES_JSON,
  };
}

// Bind list and call to the host's actual signed-in session. The operator
// supplies a known single-variant fixture and its expected public ID, never a price.
async function verifyHost(host, adapter, item) {
  check(Object.hasOwn(hosts, host) && typeof item?.product_url === 'string' && typeof item.variant_id === 'string');
  const url = new URL(item.product_url);
  check(url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash &&
    url.href === item.product_url && isStorefrontSelection(url.pathname, item.variant_id));
  const tools = await adapter.list();
  check(Array.isArray(tools) && tools.length === names.length && names.every(n => tools.some(t => t.name === n)));
  const schema = name => tools.find(t => t.name === name).inputSchema;
  const start = schema('start_purchase');
  const exact = keys => Array.isArray(keys) && keys.length === startKeys.length && startKeys.every(k => keys.includes(k));
  check(start?.additionalProperties === false && !start.oneOf && start.properties?.collect_shipping?.type === 'boolean' &&
    exact(Object.keys(start.properties)) && exact(start.required) &&
    Array.isArray(schema('prepare_purchase')?.required) && !schema('prepare_purchase').required.includes('variant_id'));
  const read = await adapter.call('read_storefront_product', { product_url: item.product_url, market_country: 'US' });
  const p = read?.product;
  check(read?.readable === true && !read.error && !read.isError && !read.sandbox && !read.cached_observation &&
    read.can_start_purchase === false && read.checkout_readiness === 'not_checked' && read.payment_readiness === 'not_checked' &&
    p?.product_url === item.product_url && p.variant_id === item.variant_id && p.available === true &&
    p.market === 'US' && p.currency === 'USD' && p.merchant_domain === url.hostname &&
    !Object.hasOwn(p, 'observation_age_seconds') && Number.isSafeInteger(p.observed_price_minor) && p.observed_price_minor > 0);
  const prepared = await adapter.call('prepare_purchase', { product_url: p.product_url, merchant_domain: p.merchant_domain,
    variant_id: p.variant_id, quantity: 1, market_country: 'US' });
  const s = prepared?.selection;
  check(!prepared?.error && !prepared?.isError && !prepared?.sandbox && prepared?.consent_mode === 'hosted' &&
    prepared.consent_required === true && typeof prepared.consent_version === 'string' && /^[!-~]{1,32}$/.test(prepared.consent_version) &&
    (!Object.hasOwn(prepared, 'product_url') || prepared.product_url === item.product_url) &&
    s?.variant_id === item.variant_id && s.merchant_domain === url.hostname && s.market === 'US' &&
    s.currency === 'USD' && s.quantity === 1 && s.unit_price_minor === p.observed_price_minor);
  return { host, inventory: true, read: true, prepared: true, hosted_terms_offered: true, purchase_started: false };
}

if (require.main === module) {
  try {
    const { additions, existing } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    console.log(JSON.stringify(propose(additions, existing)));
  } catch {
    console.error('Invalid pilot proposal. Review the complete existing registry and proposed additions.');
    process.exitCode = 1;
  }
}
module.exports = { propose, verifyHost };
