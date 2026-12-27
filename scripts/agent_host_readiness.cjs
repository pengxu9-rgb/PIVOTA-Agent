'use strict';

// Review one redacted capture offline. Provenance must be checked against
// the host and the operator's private logs. Never create a grant or call MCP.
const fs = require('node:fs');
const { draft, verify } = require('./agent_platforms.cjs');

function check(ok) {
  if (!ok) throw new Error('Incomplete or inconsistent signed-in host evidence');
}

function fields(record, keys) {
  check(record && typeof record === 'object' && !Array.isArray(record) &&
    Object.keys(record).length === keys.length && keys.every(k => Object.hasOwn(record, k)));
}

function time(value) {
  const instant = typeof value === 'string' && Date.parse(value);
  check(Number.isFinite(instant) && new Date(instant).toISOString() === value);
  return instant;
}

function reviewCapture(host, since, input, now = Date.now()) {
  const { endpoint, tool, sample } = draft(host);
  const sandbox = host === 'chance';
  const keys = ['host', 'source', 'endpoint', 'auth', 'events', 'names', 'item', 'read'];
  if (host === 'muse') keys.push('mcp_early_access_confirmed');
  if (host === 'gemini' && input && Object.hasOwn(input, 'expected')) keys.push('expected');
  fields(input, keys);
  check(input.host === host && input.source === 'signed_in_host' && input.endpoint === endpoint);
  if (host === 'muse') check(input.mcp_early_access_confirmed === true);

  const { auth, events, names, item, read } = input;
  // Require a complete sequence after the reviewed release. A preceding
  // "other/deny" is ambiguous and cannot establish a server/discover probe.
  const sequence = ['initialize', 'notifications/initialized', 'tools/list', tool];
  check(Array.isArray(events) && events.length === sequence.length);
  const mode = events[0]?.mode;
  if (host === 'gemini') {
    // The shared review mode can expose a wider inventory and accept
    // a checkout scope. Neither is evidence for this dedicated review.
    check(mode === 'gemini_review' && auth === 'pivota.discovery');
  } else check(mode === 'review' || mode === 'discovery');
  const partner = auth === 'verified_partner_jwt';
  if (partner) check((sandbox || host === 'custom') && mode === 'review');
  else check(!sandbox && (auth === 'pivota.discovery' || (mode === 'review' && auth === 'pivota.checkout')));

  let previous = time(since);
  for (const [index, event] of events.entries()) {
    fields(event, ['at', 'platform', 'mode', 'tool', 'decision']);
    check(event.platform === host && event.mode === mode && event.tool === sequence[index] &&
      event.decision === 'allow');
    const instant = time(event.at);
    check(instant >= previous && instant <= now);
    previous = instant;
  }

  // Source data is a minimal projection of a successful response. Keep
  // free text, identifiers, public product URLs and prices out of receipts.
  if (sandbox) {
    fields(read, ['sandbox', 'product']);
    fields(read.product, ['merchant_id', 'product_id']);
    check(item?.merchant_id !== sample.merchant_id && item?.product_id !== sample.product_id);
  } else {
    fields(read, ['readable', 'can_start_purchase', 'checkout_readiness', 'payment_readiness', 'product']);
    fields(read.product, ['product_url', 'merchant_domain', 'variant_id', 'currency', 'market',
      'available', 'observed_price_minor', 'source']);
    check(typeof read.product.available === 'boolean' &&
      ['structured_page', 'rendered_page', 'ucp', 'woocommerce', 'shopify'].includes(read.product.source));
  }
  verify(host, names, read, item, input.expected);
  if (!sandbox) {
    const domain = new URL(item.product_url).hostname;
    check(read.product.merchant_domain === domain &&
      !/(^|\.)(localhost|invalid|test|local|example|example\.(com|org|net))$/.test(domain));
  }
  return {
    host, environment: sandbox ? 'sandbox' : 'production', mode,
    ...(host === 'gemini' && !Object.hasOwn(item, 'variant_id')
      ? { input_kind: Object.hasOwn(item, 'market_country') ? 'url_and_market' : 'url_only' } : {}),
    initialized_at: events[0].at, observed_at: events[3].at, tool,
    inventory_size: names.length, read_only: true, purchases: false,
    evidence: 'content_validated', provenance: 'requires_operator_review',
  };
}

if (require.main === module) {
  try {
    check(process.argv.length === 4);
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify(reviewCapture(process.argv[2], process.argv[3], input)));
  } catch {
    console.error('Validation failed. Check the host, release time and redacted read-only evidence.');
    process.exitCode = 1;
  }
}
module.exports = { reviewCapture };
