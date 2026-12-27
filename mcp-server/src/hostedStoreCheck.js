import { provenId, readableOptions } from "./catalogOptionProof.js";
import { verifyShortlist } from "./recallLive.js";

export const STORE_NOTE = "For stock and price prefer that exact option's US store_check over catalog snapshots. "
  + "Missing checks are unverified. Do not recommend sold-out options as available. "
  + "A store check is informational and never chooses an option or guarantees checkout.";

function evidence(read) {
  const minor = Math.round(read.price?.amount * 100);
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor / 100 !== read.price.amount ||
      read.price.currency !== "USD" || !["in_stock", "out_of_stock"].includes(read.availability)) return null;
  return { amount_minor: minor, currency: "USD", in_stock: read.availability === "in_stock", checked_at: read.price_as_of };
}

const host = item => item.merchant_domain.replace(/^www\./i, "");

// Within one relevance level only, try distinct sellers before a repeat.
// Keep unproven rows and other levels in place. This is a private lookup
// queue; the original page, variant groups and total budget stay intact.
function readOrder(items, priority) {
  const levels = new Map(items.map(item => [item, priority(item)]));
  const best = Math.max(...levels.values());
  if (!(best > 0)) return items;
  const queue = items.slice();
  const first = queue.findIndex(item => levels.get(item) === best);
  if (first > 0) queue.unshift(...queue.splice(first, 1));
  for (const level of new Set(levels.values())) {
    if (!(level > 0)) continue;
    const seen = new Set(), unique = [], repeats = [], positions = [];
    queue.forEach((item, i) => {
      if (levels.get(item) !== level) return;
      positions.push(i);
      (seen.has(host(item)) ? repeats : unique).push(item);
      seen.add(host(item));
    });
    unique.concat(repeats).forEach((item, i) => { queue[positions[i]] = item; });
  }
  return queue;
}

// Work on private copies. The general shortlist verifier can assign a buy status and
// promote a single option. Neither that decision nor its price belongs on a hosted row.
export async function checkHostedOptions(items, { now, deadline, reader, allowed, priority, verified }) {
  const limit = Math.min(3, reader?.topK);
  if (!Number.isInteger(limit) || limit < 1 || now() >= deadline) return null;
  const stores = new Map();
  let remaining = limit;
  const queue = priority && items.length ? readOrder(items, priority) : items;
  for (const item of queue) {
    if (!remaining) break;
    if (item.requested_option_confirmed === false) continue;
    const proof = provenId(item);
    const size = proof ? 1 : readableOptions(item).length;
    // Keep unbound siblings together. Share one variant budget across all stores.
    if (!size || size > remaining) continue;
    // verifyShortlist accepts at most two products per host. Leave the
    // remaining capacity for another host instead of silently wasting it.
    const key = priority ? host(item) : item.merchant_domain;
    if (priority && stores.get(key)?.length >= 2) continue;
    remaining -= size;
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
