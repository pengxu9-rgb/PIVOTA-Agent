'use strict';

// Generate review drafts or validate redacted host evidence. Never accepts
// passwords, sends credentials to a platform, submits a listing or invokes writes.
const fs = require('node:fs');
const path = require('node:path');
const { isStorefrontSelection } = require('../src/services/storefrontProduct');
const { reservedPilot, dedicatedPilot } = require('../src/services/mcpPurchaseClients');
const { reservedAgent } = require('../src/services/isolatedUrlPilots');
const hosts = Object.freeze({
  chatgpt: ['ChatGPT', 'Plugin submission', 'https://developers.openai.com/plugins/deploy/submission'],
  claude: ['Claude', 'Remote connector review', 'https://claude.com/changelog/claude-directory-submission-portal'],
  grok: ['Grok Bot', 'Private MCP integration', 'https://docs.grok.com/grok-bot/mcp'],
  gemini: ['Gemini', 'Connected Apps Developer Mode', 'https://developers.google.com/connected-apps/mcp/dev-mode/usage'],
  muse: ['Meta AI Connectors', 'Early access via MCP or API. Confirm access to the MCP route before review.', 'https://developers.meta.com/blog/meta-connect-recap/'],
  copilot: ['Microsoft Copilot Studio', 'Private agent with manual OAuth', 'https://learn.microsoft.com/microsoft-copilot-studio/mcp-add-existing-server-to-agent'],
  perplexity: ['Perplexity', 'Custom remote connector', 'https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors'],
  chance: ['Chance.ai', 'Direct partner sandbox. Verify the partner JWT issuer before production.', null],
  custom: ['Approved partner', 'Private integration review', null],
});
const fixture = Object.freeze({
  product_url: 'https://shop.example/products/sample',
  market_country: 'US', variant_id: 'sample-1',
});
const sandboxFixture = Object.freeze({
  merchant_id: 'sample_merchant', product_id: 'sig_' + '0'.repeat(32),
});
const catalog = new Set(['search_catalog', 'get_product', 'get_offers', 'get_alternatives', 'recommend_products',
  'get_intel', 'read_storefront_product']);

function check(ok) {
  if (!ok) throw new Error('incomplete platform evidence or invalid registration');
}

function draft(id) {
  check(typeof id === 'string' && Object.hasOwn(hosts, id));
  const [host, channel, reference] = hosts[id];
  return {
    host, channel, reference, status: 'draft', name: 'Pivota product lookup',
    summary: id === 'chance'
      ? 'Look up one copied sandbox catalog product. Live storefront data and purchases are unavailable in this review.'
      : 'Look up public product variants, observed prices and availability. Purchasing is unavailable in this listing.',
    endpoint: id === 'chance' ? 'https://sandbox.mcp.pivota.cc/mcp'
      : id === 'gemini' ? 'https://commerce.mcp.pivota.cc/gemini/mcp' : 'https://commerce.mcp.pivota.cc/mcp',
    auth: id === 'chance' ? 'Dedicated agent key and verified buyer JWT' : 'Dedicated confidential OAuth client with S256 PKCE',
    permission: id === 'chance' ? 'review' : 'pivota.discovery',
    tool: id === 'chance' ? 'get_product' : 'read_storefront_product',
    sample: id === 'chance' ? sandboxFixture : fixture,
    reviewer: 'Use a separate signed-in test account with a time-limited review grant. Never use a payment method.',
    privacy: 'See README.md for the data disclosure and required operator sign-off.',
    ...(id === 'gemini' ? { private_review: 'gemini-review.md', inventory: ['read_storefront_product'] } : {}),
    before_submission: ['Host access and exact callback or partner issuer confirmed', 'Distinct account and credential provisioned',
      'Policy URL, support address, retention, deletion and icon approved', 'Signed-in host evidence passed', 'Owner approved submission'],
  };
}

// Existing ChatGPT settings remain separate. Emit settings to merge with
// current configuration and never silently create production pilot grants.
function plan(registrations, { pilotInventory = false } = {}) {
  check(Array.isArray(registrations) && registrations.length > 0 && registrations.length <= 65);
  const ids = new Set(), agents = new Set(), slots = new Set();
  const overrides = {}, rollout = [], clients = [], bindings = [];
  for (const row of registrations) {
    check(Array.isArray(row) && row.length === 5);
    const [host, agent, client, slot, rpm] = row;
    check(typeof host === 'string' && Object.hasOwn(hosts, host) && typeof agent === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(agent) && !reservedAgent(agent) && !agents.has(agent) && Number.isSafeInteger(rpm) && rpm > 0 && rpm <= 600);
    agents.add(agent);
    rollout.push([agent, host, 'review', rpm]);
    let caller = 'agent:' + agent;
    if (client === null) {
      check(slot === null && ['chance','custom'].includes(host));
    } else {
      check(host !== 'chance' && typeof client === 'string' && /^mcpc_[A-Za-z0-9_-]{1,120}$/.test(client) && !ids.has(client));
      if (reservedPilot(client)) check(pilotInventory === true && dedicatedPilot(client) && slot !== null);
      ids.add(client);
      if (slot === null) {
        check(host === 'chatgpt' && !slots.has(null));
      } else {
        check(typeof slot === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(slot) && !slots.has(slot));
        clients.push([client, agent, slot]);
      }
      slots.add(slot);
      caller = 'oauth:https://api.pivota.cc#' + client;
      bindings.push([client, slot === null ? 'MCP_PURCHASE_AGENT_KEY' : 'MCP_PURCHASE_AGENT_KEY_' + slot]);
    }
    overrides[caller] = { rpm, concurrency: 2 };
  }
  check(clients.length <= 64);
  return { MCP_AGENT_ROLLOUT_JSON: rollout, MCP_PURCHASE_CLIENTS_JSON: clients,
    MCP_CALLER_LIMITS_OVERRIDES_JSON: overrides, required_key_slots: bindings };
}

function verifiedCase(host, item, expected) {
  check(item && typeof item === 'object' && !Array.isArray(item));
  check(host === 'gemini' || expected === undefined);
  if (host === 'gemini') {
    // A query selector is an explicit choice and cannot prove plain-link resolution.
    // Never add the expected selection or an implicit market to the arguments.
    check(require('../src/services/geminiProduct').valid(item) && !item.product_url.includes('?'));
    const explicit = Object.hasOwn(item, 'variant_id');
    if (!explicit || expected !== undefined) {
      check(expected && typeof expected === 'object' && !Array.isArray(expected) &&
        Object.keys(expected).sort().join(',') === 'observed_price_minor,product_url,variant_id' &&
        expected.product_url === item.product_url && (!explicit || expected.variant_id === item.variant_id) &&
        Number.isSafeInteger(expected.observed_price_minor) &&
        expected.observed_price_minor > 0 && expected.observed_price_minor <= 9999999999);
    }
    check(isStorefrontSelection(new URL(item.product_url).pathname, explicit ? item.variant_id : expected.variant_id));
  } else if (host === 'chance') {
    check(Object.keys(item).sort().join(',') === 'merchant_id,product_id' &&
      typeof item.merchant_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item.merchant_id) &&
      typeof item.product_id === 'string' && /^sig_[a-f0-9]{32}$/.test(item.product_id));
  } else {
    check(Object.keys(item).sort().join(',') === 'market_country,product_url,variant_id');
    const match = typeof item.product_url === 'string' && /^https:\/\/([a-z0-9.-]+)(\/.*)$/.exec(item.product_url);
    check(match && match[0] === item.product_url && /\.[a-z]{2,}$/.test(match[1]) &&
      match[1].split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) &&
      item.market_country === 'US' && isStorefrontSelection(match[2], item.variant_id));
  }
  return Object.freeze({ ...item });
}

function inventory(host, names) {
  const { tool } = draft(host);
  check(Array.isArray(names) && names.length <= catalog.size && new Set(names).size === names.length &&
    names.includes(tool) && names.every(name => catalog.has(name)));
  if (host === 'gemini') check(names.length === 1);
  // The sandbox cannot read an arbitrary live URL, even for a reviewer.
  if (host === 'chance') check(!names.includes('read_storefront_product'));
  return tool;
}

function verify(host, names, read, item = draft(host).sample, expected) {
  verifiedCase(host, item, expected);
  inventory(host, names);
  const p = read?.product;
  check(p && !read.isError && !read.error && read.can_start_purchase !== true);
  if (host === 'chance') {
    check(read.sandbox === true && p.product_id === item.product_id && p.merchant_id === item.merchant_id);
  } else {
    check(read.readable === true && read.can_start_purchase === false && read.payment_readiness === 'not_checked' &&
      read.checkout_readiness === 'not_checked' && !read.sandbox && !read.cached_observation &&
      !Object.hasOwn(p, 'observation_age_seconds') && p.product_url === item.product_url &&
      p.variant_id === (expected ? expected.variant_id : item.variant_id) &&
      p.currency === 'USD' && p.market === 'US' && Number.isSafeInteger(p.observed_price_minor) &&
      p.observed_price_minor > 0 && p.observed_price_minor <= 9999999999);
    if (expected) check(p.observed_price_minor === expected.observed_price_minor &&
      p.merchant_domain === new URL(expected.product_url).hostname && typeof p.available === 'boolean' &&
      !Object.hasOwn(read, 'status') && !Object.hasOwn(read, 'variants'));
  }
  return { host, discovery: true, read: true, purchases: false };
}

// Bind this adapter to the host's actual signed-in tool inventory and invoker.
// A direct MCP probe alone cannot attest that the host surfaced the connector.
async function runHost(host, adapter, item = draft(host).sample, expected) {
  const args = verifiedCase(host, item, expected);
  // Snapshot the independently checked facts before invoking the adapter.
  const reference = expected && Object.freeze({ ...expected });
  const names = await adapter.list();
  const tool = inventory(host, names);
  const result = await adapter.call(tool, args);
  return verify(host, names, result, args, reference);
}

if (require.main === module) {
  try {
    const op = process.argv[2];
    if (op === 'drafts') {
      for (const id of Object.keys(hosts)) fs.writeFileSync(path.join(__dirname, '../docs/agent-platforms', id + '.json'),
        JSON.stringify(draft(id), null, 2) + '\n');
    } else {
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      check(op === 'plan' || op === 'verify');
      console.log(JSON.stringify(op === 'plan' ? plan(input) : verify(input.host, input.names, input.read, input.item, input.expected)));
    }
  } catch {
    console.error('Validation failed. Check the registration or read-only host record.');
    process.exitCode = 1;
  }
}
module.exports = { hosts, draft, fixture, plan, verify, runHost };
