'use strict';

// The owner-scoped backend returns a small, closed list projection. Never
// drop a malformed order or turn an error into an empty purchase history.
const PARENT = /^pp_[0-9a-f]{24}$/;
const STORE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PLACED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const record = value => value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const parent = value => typeof value === 'string' && PARENT.test(value);

// Match the backend's nullable, normalized merchant labels, including the
// Unicode code point limit and rejection of links and opaque identifiers.
function label(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !value.trim() || value.length > 320 || [...value].length > 160) return false;
  return value === value.normalize('NFKC') &&
    !/[\p{C}\p{Zl}\p{Zp}@<>:/\\=?]|[\p{L}\p{N}_-]+\.[a-z]{2,}|(?:\p{Nd}[ .-]*){10}|[a-z0-9_-]{24,}/iu.test(value);
}

function historyQuery(input) {
  if (!record(input) || Object.keys(input).some(k => k !== 'limit' && k !== 'before')) return null;
  const { limit = 5, before } = input;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10 ||
      (before !== undefined && !parent(before))) return null;
  return { limit, ...(before === undefined ? {} : { before }) };
}

function historyPage(body, { limit, before }) {
  if (!record(body) || !Array.isArray(body.orders) || body.orders.length > limit) return null;
  const seen = new Set([before]);
  const orders = [];
  for (const row of body.orders) {
    if (!record(row)) return null;
    const { order_id, status, merchant_domain, placed_at, product_name, variant_title, quantity,
      currency, final_total_minor } = row;
    if (!parent(order_id) || seen.has(order_id) || status !== 'completed' ||
        typeof merchant_domain !== 'string' || merchant_domain.length > 253 || !STORE.test(merchant_domain) ||
        typeof placed_at !== 'string' || !PLACED.test(placed_at) || !Number.isFinite(Date.parse(placed_at)) ||
        new Date(placed_at).toISOString().slice(0, 19) !== placed_at.slice(0, 19) ||
        !label(product_name) || !label(variant_title) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99 ||
        typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
        !Number.isSafeInteger(final_total_minor) || final_total_minor < 0) return null;
    seen.add(order_id);
    orders.push({ order_id, status, merchant_domain, product_name, variant_title, quantity,
      currency, final_total_minor, placed_at });
  }
  const { next_before } = body;
  if (next_before !== null && (orders.length !== limit || next_before !== orders.at(-1).order_id)) return null;
  return { orders, next_before };
}

module.exports = { historyQuery, historyPage };
