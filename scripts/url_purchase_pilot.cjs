'use strict';

// Offline planning and signed-in host verification. No deployment or purchase operations.
const { dedicatedPilot } = require('../src/services/mcpPurchaseClients');
const { hosts, plan } = require('./agent_platforms.cjs');
const { isDeepStrictEqual } = require('node:util');
const { names, project } = require('../src/services/urlPurchasePilot');
const { isStorefrontSelection } = require('../src/services/storefrontProduct');

function check(ok) {
  if (!ok) throw new Error('URL pilot evidence or configuration is incomplete');
}

// A proposal for review, never a replacement registry. Do not move an existing
// primary or direct registration implicitly when adding a new host.
function propose(rows, existing) {
  check(Array.isArray(rows) && Array.isArray(existing) && existing.length > 0 && existing.length + rows.length <= 65);
  const options = { pilotInventory: true };
  const current = plan(existing, options);
  const added = plan(rows, options);
  plan([...existing, ...rows], options); // rejects collisions between existing and proposed agents, clients or slots
  check(existing.some(([host,,client,slot]) => host === 'chatgpt' && client && slot === null));
  check(rows.every(([, agent, client, slot]) => agent.length <= 64 &&
    (!client || (slot !== null && dedicatedPilot(client)))));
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

// Compare the wire contract against the same definitions used at ingress.
// Titles and prose can vary by platform. No schema keyword may be dropped.
async function expectedTools() {
  const { readTool } = await import('../mcp-server/src/storefrontRead.js');
  const { withHostedShipping, withProductLinks } = await import('../mcp-server/src/purchaseLink.js');
  const { startPurchaseToolDefinition } = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  const { commerceToolDefinitions } = await import('../mcp-server/src/commerceToolSurface.js');
  const start = withHostedShipping(withProductLinks(startPurchaseToolDefinition({}), true));
  return project([readTool, {name:'prepare_purchase'}, start, commerceToolDefinitions.find(t => t.name === 'get_order')]);
}

function contract(tool) {
  const {readOnlyHint, destructiveHint, idempotentHint, openWorldHint} = tool.annotations;
  const inputSchema = JSON.parse(JSON.stringify(tool.inputSchema, (key, value) =>
    key === 'description' && typeof value === 'string' ? undefined : value));
  return {name: tool.name, annotations: {readOnlyHint, destructiveHint, idempotentHint, openWorldHint}, inputSchema};
}

function clean(result) {
  return result && typeof result === 'object' && !Array.isArray(result) &&
    !['error','status','selection_required','variants','options','observation_age_seconds','order_id',
      'purchase_id','agenpas_url','next_action','retry_after_seconds'].some(k => Object.hasOwn(result,k)) &&
    ['isError','cached_observation','sandbox','consent_accepted','purchase_started'].every(k => !Object.hasOwn(result,k) || result[k] === false);
}

// Bind list and call to the host's actual signed-in session. The operator
// supplies a known single-variant fixture and its expected public ID, never a price.
async function verifyHost(host, adapter, item) {
  check(typeof host === 'string' && Object.hasOwn(hosts, host) && typeof item?.product_url === 'string' &&
    typeof item.variant_id === 'string' && (item.market_country === undefined || item.market_country === 'US'));
  const url = new URL(item.product_url);
  check(url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash &&
    url.href === item.product_url && !/[?#]/.test(item.product_url) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) &&
    isStorefrontSelection(url.pathname, item.variant_id));
  const tools = await adapter.list();
  check(Array.isArray(tools) && tools.length === names.length && names.every(n => tools.some(t => t.name === n)));
  const reference = await expectedTools();
  check(reference.length === names.length);
  for (const expected of reference) {
    const actual = tools.find(t => t.name === expected.name);
    check(isDeepStrictEqual(contract(actual), contract(expected)));
  }
  const read = await adapter.call('read_storefront_product', { product_url: item.product_url, market_country: 'US' });
  const p = read?.product;
  check(clean(read) && clean(p) && read.readable === true &&
    ['structured_page','rendered_page','ucp','woocommerce','shopify'].includes(p.source) &&
    read.can_start_purchase === false && read.checkout_readiness === 'not_checked' && read.payment_readiness === 'not_checked' &&
    p?.product_url === item.product_url && p.variant_id === item.variant_id && p.available === true &&
    p.market === 'US' && p.currency === 'USD' && p.merchant_domain === url.hostname &&
    Number.isSafeInteger(p.observed_price_minor) && p.observed_price_minor > 0 && p.observed_price_minor <= 9999999999);
  const prepared = await adapter.call('prepare_purchase', { product_url: p.product_url, merchant_domain: p.merchant_domain,
    variant_id: p.variant_id, quantity: 1, market_country: 'US' });
  const s = prepared?.selection;
  check(clean(prepared) && clean(s) && prepared.consent_mode === 'hosted' &&
    (!Object.hasOwn(s,'product_url') || s.product_url === item.product_url) &&
    (!Object.hasOwn(s,'available') || s.available === true) &&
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
module.exports = { propose, verifyHost, expectedTools, contract };
