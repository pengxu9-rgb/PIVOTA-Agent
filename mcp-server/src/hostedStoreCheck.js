import { provenId, readableOptions } from "./catalogOptionProof.js";
import { canDiversifyRead } from "./hostedCrossSourceRank.js";
import { shortlistTargetCount, verifyShortlist } from "./recallLive.js";

export const STORE_NOTE = "For stock and price prefer that exact option's US store_check over catalog snapshots. "
  + "Missing checks are unverified. Do not recommend sold-out options as available. "
  + "A store check is informational and never chooses an option or guarantees checkout.";

function evidence(read) {
  const minor = Math.round(read.price?.amount * 100);
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor / 100 !== read.price.amount ||
      read.price.currency !== "USD" || !["in_stock", "out_of_stock"].includes(read.availability)) return null;
  return { amount_minor: minor, currency: "USD", in_stock: read.availability === "in_stock", checked_at: read.price_as_of };
}

// The transaction pilot moves one strongest readable match forward, then
// preserves supplier order and the verifier's two-product cap per store.
function readQueue(items, priority, limit) {
  const queue = [];
  for (const item of items) {
    if (item.requested_option_confirmed === false) continue;
    if (!priority) {
      const size = provenId(item) ? 1 : readableOptions(item).length;
      if (size) queue.push({ item, size, host: item.merchant_domain });
      continue;
    }
    const size = shortlistTargetCount(item, "US", limit);
    if (size) queue.push({ item, size, level: priority(item),
      host: item.merchant_domain.replace(/\.+$/, "").replace(/^www\./i, "") });
  }
  if (priority && queue.length) {
    const best = Math.max(...queue.map(row => row.level));
    const first = queue.findIndex(row => row.level === best);
    if (first > 0) queue.unshift(...queue.splice(first, 1));
  }
  const selected = [], counts = new Map();
  let remaining = limit;
  for (const row of queue) {
    if (!remaining) break;
    const count = counts.get(row.host) || 0;
    // Keep unbound siblings together. Share one variant budget across all stores.
    if (row.size > remaining || (priority && count >= 2)) continue;
    selected.push(row);
    counts.set(row.host, count + 1);
    remaining -= row.size;
  }
  // With three slots there can be at most one repeated store. Consider
  // all selected sellers, including those represented at another level.
  // Swap only equally supported single reads. Keep the first match and
  // never split an unbound group or promote an unsupported listing.
  if (priority && counts.size < selected.length) {
    for (const other of queue) {
      if (other.size !== 1 || counts.has(other.host) || (!other.level && !canDiversifyRead(other.item))) continue;
      const index = selected.findLastIndex((row, i) => i > 0 && row.level === other.level &&
        row.size === 1 && counts.get(row.host) === 2 && (row.level || !canDiversifyRead(row.item)));
      if (index < 0) continue;
      selected.splice(index, 1);
      selected.push(other);
      break;
    }
  }
  return selected;
}

// Work on private copies. The general shortlist verifier can assign a buy status and
// promote a single option. Neither that decision nor its price belongs on a hosted row.
export async function checkHostedOptions(items, { now, deadline, reader, allowed, priority, verified }) {
  const limit = Math.min(3, reader?.topK);
  if (!Number.isInteger(limit) || limit < 1 || now() >= deadline) return null;
  const stores = new Map();
  for (const { item, host: key } of readQueue(items, priority, limit)) {
    if (!stores.has(key)) stores.set(key, []);
    stores.get(key).push({ item, result: { merchant_domain: item.merchant_domain, product_url: item.product_url,
      catalog_variants: item.catalog_variants.map(v => ({ ...v })) } });
  }
  if (!stores.size) return null;
  // One stalled merchant must not erase another's timely reply. End every
  // batch before the same response cutoff, including time to assemble the page.
  const cutoff = Math.min(deadline - 10, now() + 600);
  await Promise.all([...stores.values()].map(rows => verifyShortlist(rows, {
    reader: { topK: limit, liveBudgetMs: reader.liveBudgetMs,
      read: (cards, market, ms) => allowed() ? reader.read(cards, market, ms, allowed) : [] },
    market: "US", now, deadline: cutoff,
    broker: { health: () => ({}), noteLiveCheck() {} },
  })));
  const updates = new Map();
  for (const { item, result } of [...stores.values()].flat()) {
    const proven = provenId(item);
    const options = item.catalog_variants.map((option, index) => {
      const checked = proven
        ? result.variant_id === proven && option.shopify_variant_id === item.matched_shopify_variant_id && result
        : result.catalog_variants[index];
      const store_check = checked && evidence(checked);
      if (!store_check) return option;
      const updated = { ...option, store_check };
      verified?.add(updated);
      return updated;
    });
    if (options.some(v => v.store_check)) updates.set(item, { ...item, catalog_variants: options });
  }
  return updates.size ? items.map(item => updates.get(item) ?? item) : null;
}
