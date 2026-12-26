'use strict';

// Offline validation only. Never call a host, resolve DNS, write a capture or
// infer registration ownership from a document supplied by its operator.
const { isDeepStrictEqual } = require('node:util');
const { hosts } = require('./agent_platforms.cjs');
const { lifecycle } = require('../src/services/urlPilotTransport');
const { verifyHost, expectedTools, contract } = require('./url_purchase_pilot.cjs');

const failure = 'URL pilot evidence is incomplete or inconsistent.';
const endpoint = 'https://commerce.mcp.pivota.cc/mcp';
const sequence = [
  ['initialize', null, 200],
  ['notifications/initialized', null, 202],
  ['tools/list', null, 200],
  ['tools/call', 'read_storefront_product', 200],
  ['tools/call', 'prepare_purchase', 200],
];
const check = ok => { if (!ok) throw new Error(failure); };
const hex = (value, length) => typeof value === 'string' && value.length === length &&
  /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);

function fields(obj, keys) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)));
}

function time(value) {
  const t = typeof value === 'string' && Date.parse(value);
  check(Number.isFinite(t) && new Date(t).toISOString() === value);
  return t;
}

async function reviewCapture(host, since, backend, gateway, input, now = Date.now()) {
  try {
    check(typeof host === 'string' && Object.hasOwn(hosts, host) && hex(backend, 40) && hex(gateway, 40));
    const keys = ['host', 'source', 'endpoint', 'auth', 'events', 'tools', 'item', 'read_args', 'prepare_args',
      'read', 'prepared'];
    if (host === 'muse') keys.push('mcp_early_access_confirmed');
    fields(input, keys);
    check(host === input.host && input.source === 'signed_in_host' && input.endpoint === endpoint);
    if (host === 'muse') check(input.mcp_early_access_confirmed === true);
    const { auth, events, tools, item, read, prepared } = input;
    const partner = auth === 'verified_partner_jwt';
    const mode = partner ? 'url_partner' : 'url_pilot';
    check(partner ? ['chance', 'custom'].includes(host) : auth === 'pivota.checkout' && host !== 'chance');

    check(Array.isArray(events) && events.length === sequence.length);
    const first = events[0];
    check(hex(first.run_ref, 32) && hex(first.registration_ref, 32) && first.run_ref !== first.registration_ref &&
      lifecycle.versions.includes(first.protocol_version));
    let previous = time(since);
    for (const [index, event] of events.entries()) {
      const [method, tool, status] = sequence[index];
      fields(event, ['at', 'platform', 'mode', 'method', 'tool', 'status', 'decision', 'completed', 'private_no_store',
        'run_ref', 'registration_ref', 'protocol_version', 'backend_sha', 'gateway_sha']);
      check(event.platform === host && event.mode === mode && event.method === method && event.tool === tool &&
        event.status === status && event.decision === 'allow' && event.completed === true && event.private_no_store === true &&
        event.run_ref === first.run_ref && event.registration_ref === first.registration_ref &&
        event.protocol_version === first.protocol_version && event.backend_sha === backend && event.gateway_sha === gateway);
      const at = time(event.at);
      check(at >= previous && at <= now);
      previous = at;
    }

    fields(item, ['product_url', 'variant_id']);
    check(typeof item.product_url === 'string');
    const domain = new URL(item.product_url).hostname;
    check(domain.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) &&
      !/(^|\.)(localhost|invalid|test|local|internal|example|example\.(com|org|net))$/.test(domain));

    // Require the recorded projection itself to be exact. contract() drops
    // descriptions and extra metadata when comparing the live wire schema.
    const reference = (await expectedTools()).map(contract);
    check(Array.isArray(tools) && tools.length === reference.length &&
      reference.every(expected => tools.some(actual => isDeepStrictEqual(actual, expected))));
    fields(read, ['readable', 'can_start_purchase', 'checkout_readiness', 'payment_readiness', 'product']);
    fields(read.product, ['product_url', 'merchant_domain', 'variant_id', 'market', 'currency', 'available',
      'observed_price_minor', 'source']);
    fields(prepared, ['consent_required', 'consent_mode', 'consent_version', 'selection']);
    fields(prepared.selection, ['merchant_domain', 'variant_id', 'market', 'currency', 'quantity', 'unit_price_minor']);

    // Replay only the captured events in memory. No tool call can escape
    // this adapter, and every submitted argument must match the verifier.
    let step = 2;
    const adapter = {
      list() { check(events[step++].method === 'tools/list'); return tools; },
      call(name, args) {
        check(events[step++].tool === name);
        const reading = name === 'read_storefront_product';
        check(reading || name === 'prepare_purchase');
        check(isDeepStrictEqual(args, reading ? input.read_args : input.prepare_args));
        return reading ? read : prepared;
      },
    };
    await verifyHost(host, adapter, item);
    check(step === sequence.length);
    return {
      host, mode, backend_sha: backend, gateway_sha: gateway,
      initialized_at: first.at, observed_at: events.at(-1).at, protocol_version: first.protocol_version,
      inventory_size: tools.length, evidence: 'content_validated', provenance: 'independent_correlation_pending',
      actions: ['read_storefront_product', 'prepare_purchase'], purchase_started: false,
    };
  } catch {
    throw new Error(failure);
  }
}

async function main() {
  check(process.argv.length === 6);
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 65536);
    chunks.push(chunk);
  }
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const input = JSON.parse(raw);
  // Reject duplicate fields and noncanonical numbers even if JSON.parse
  // would have silently retained a valid-looking last value.
  check(JSON.stringify(input) === raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, s => s[0] === '"' ? s : ''));
  const result = await reviewCapture(...process.argv.slice(2), input);
  console.log(JSON.stringify(result));
}

if (require.main === module) main().catch(() => {
  console.error(failure);
  process.exitCode = 1;
});
module.exports = { reviewCapture };
