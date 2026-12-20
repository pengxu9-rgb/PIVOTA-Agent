'use strict';

// An allowlist for a post-purchase agent answer. Never spread an input package:
// carrier URLs, tracking numbers, raw source IDs and delivery addresses are private.
const stages = new Set(['label_created', 'shipped', 'in_transit', 'out_for_delivery',
  'exception', 'delivered', 'returned']);
const sources = new Set(['merchant', 'partner', 'carrier']);
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const instant = s => typeof s === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,19) === s.slice(0,19);

function aggregate(states) {
  if (states.every(s => s === states[0])) return states[0];
  if (states.includes('exception')) return 'exception';
  if (states.includes('delivered')) return 'partially_delivered';
  return 'unknown';
}

function trackingSummary(raw) {
  if (!record(raw) || raw.order_state !== 'placed' || !Array.isArray(raw.packages)) return null;
  if (raw.coverage === 'receipt_only' || raw.coverage === 'store_link') {
    return {
      // A2A can offer the signed receipt, but it cannot authorize a
      // merchant order link in the browser holding that receipt.
      coverage: 'receipt_only',
      order_state: 'placed', delivery_summary: 'unknown', packages: [],
    };
  }
  const count = raw.confirmed_package_count;
  if (raw.coverage !== 'automatic' || !Number.isSafeInteger(count) || count < 1 || count > 20 ||
      raw.packages.length !== count || !Number.isSafeInteger(raw.revision) || raw.revision < 1 ||
      !instant(raw.last_checked_at) || !['current', 'stale'].includes(raw.freshness)) return null;
  const packages = [];
  for (const p of raw.packages) {
    if (!record(p) || p.package_id !== 'pkg_' + String(packages.length + 1).padStart(2,'0') ||
        !stages.has(p.status) || !sources.has(p.source) || !instant(p.event_at) ||
        Date.parse(p.event_at) > Date.parse(raw.last_checked_at)) return null;
    const row = { package_id: p.package_id, status: p.status, source: p.source, event_at: p.event_at };
    if (typeof p.carrier === 'string' && /^[A-Za-z][A-Za-z &'-]{0,47}$/.test(p.carrier)) {
      row.carrier = p.carrier;
    }
    const eta = p.estimated_delivery_date;
    if (raw.freshness === 'current' && !['delivered','returned','exception'].includes(p.status) &&
        typeof eta === 'string' && /^\d{4}-\d\d-\d\d$/.test(eta) && instant(eta + 'T00:00:00Z')) {
      row.estimated_delivery_date = eta;
    }
    packages.push(row);
  }
  const delivery = aggregate(packages.map(p => p.status));
  if (delivery !== raw.delivery_summary) return null;
  return { coverage: 'automatic', order_state: 'placed', delivery_summary: delivery,
    confirmed_package_count: count, packages, last_checked_at: raw.last_checked_at,
    freshness: raw.freshness, revision: raw.revision };
}

function scalars(obj, fields) {
  const result = {};
  for (const key of fields) {
    const value = obj?.[key];
    if (value === null || typeof value === 'string' || Number.isSafeInteger(value)) result[key] = value;
  }
  return result;
}

// A conflicting rail must not turn off A2A privacy checks.
function hasA2aMarker(out, purchaseId) {
  return out.rail === 'a2a' || out.detail?.rail === 'a2a' ||
    [out.rail_purchase_id, out.detail?.id, out.purchase_id, purchaseId].some(id => typeof id === 'string' && id.startsWith('ap_'));
}

function conflictsWithCompletion(out) {
  return [out, out.detail].filter(record).some(v =>
    (v.rail != null && v.rail !== 'a2a') ||
    [v.state, v.status, v.rail_state].some(s => s != null && s !== 'completed') ||
    v.reconciliation_required === true || v.retry_allowed === false ||
    v.next_action || v.buyer_step || v.buyer_action || v.action || v.card_choice ||
    v.card_choice_required || v.hosted_url || v.requires_action || v.shipping_address_required);
}

// Shopify's numeric order GID is an identifier. Keep it distinct from
// merchant destinations, including URLs copied into a reference field.
function shopOrderGid(value) {
  return typeof value === 'string' && /^gid:\/\/shopify\/Order\/[1-9][0-9]{0,19}$/.test(value);
}

// References are opaque identifiers. Reject paths, query strings and
// encoded links even when a provider omitted the URL scheme.
function safeOrderReference(value, allowShopGid) {
  if (typeof value !== 'string') return false;
  if (allowShopGid && shopOrderGid(value)) return true;
  if (value.length > 64 || /[^A-Za-z0-9#._ /-]/.test(value)) return false;
  const ref = value.trim();
  // Printed references may include spaces or a numeric series separator
  // (e.g. "Order #123", "INV-2026/456"). Never allow hosts or arbitrary paths.
  return /^[A-Za-z0-9#._-]+(?: +[A-Za-z0-9#._-]+)*$/.test(ref) ||
    /^(?:[A-Z]{1,8}[- ]?)?#?[0-9]{1,16} *\/ *[0-9]{1,16}$/.test(ref);
}

// Called after the existing owner read, hold check and link mint, on both start replay and get_order.
function projectOrderTracking(out, enabled, { orderRead = false } = {}) {
  const raw = out.tracking;
  delete out.tracking;
  if (record(out.detail)) delete out.detail.tracking;
  const a2a = hasA2aMarker(out);
  // An agent has no independent Shop browser session. Even an opaque
  // path without a query can confer access, on any rail or flag setting.
  for (const obj of [out, out.detail].filter(record)) {
    delete obj.merchant_order_status_url;
    delete obj.merchant_order_url;
    for (const key of ['order_reference', 'merchant_order_id']) {
      const ref = obj[key];
      if (ref != null && !Number.isSafeInteger(ref) &&
          !safeOrderReference(ref, !a2a && out.rail === 'shop_pay')) delete obj[key];
    }
  }
  if (!a2a) return out;
  if (!enabled || out.rail !== 'a2a' || out.state !== 'completed' || out.status !== 'completed' ||
      out.rail_state !== 'completed' || out.detail?.state !== 'completed' || conflictsWithCompletion(out)) return out;
  const projected = scalars(out, ['order_id', 'purchase_id', 'status', 'source', 'state',
    'created_at', 'poll_after_seconds', 'order_reference', 'agenpas_url']);
  const amounts = scalars(out.totals, ['currency', 'our_price_minor', 'quoted_total_minor', 'final_total_minor',
    'shipping_minor', 'tax_minor', 'ceiling_source']);
  if (record(out.totals?.ceiling_parts)) amounts.ceiling_parts = scalars(out.totals.ceiling_parts,
    ['items_minor', 'tax_allowance_minor', 'shipping_allowance_minor']);
  projected.totals = amounts;
  projected.detail = scalars(out.detail, ['merchant_domain', 'product_name', 'variant_title', 'quantity',
    'currency', 'terminal_at', 'created_at', 'updated_at', 'order_reference', 'poll_after_seconds']);
  projected.detail.totals = amounts;
  // The provider's display string can precede the emailed store order number.
  // Neither string is an order lookup key.
  if (projected.order_reference || projected.detail.order_reference) {
    projected.order_reference_kind = 'checkout_reference';
  }
  // Confirmation and idempotent start replay never advertise a shipment or lack of one.
  if (!orderRead) return projected;
  projected.tracking = trackingSummary(raw) ||
    { coverage: 'receipt_only', order_state: 'placed', delivery_summary: 'unknown', packages: [] };
  return projected;
}

module.exports = { trackingSummary, projectOrderTracking, hasA2aMarker, conflictsWithCompletion, shopOrderGid, safeOrderReference };
