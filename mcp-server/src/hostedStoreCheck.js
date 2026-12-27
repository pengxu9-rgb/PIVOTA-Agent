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

// Work on private copies. The general shortlist verifier can assign a buy status and
// promote a single option. Neither that decision nor its price belongs on a hosted row.
export async function checkHostedOptions(items, { now, deadline, reader, allowed, priority, verified }) {
  const limit = Math.min(3, reader?.topK);
  if (!Number.isInteger(limit) || limit < 1 || now() >= deadline) return null;
  const stores = new Map();
  let remaining = limit;
  // Stable lookup order, independent of the public positions in either list.
  // Move at most one candidate. Two identical generic titles must not
  // exhaust the budget before a more specific supplier result is checked.
  let queue = items;
  if (priority && items.length) {
    const levels = items.map(item => priority(item));
    const index = levels.indexOf(Math.max(...levels));
    if (index > 0) queue = [items[index], ...items.slice(0, index), ...items.slice(index + 1)];
  }
  for (const item of queue) {
    if (!remaining) break;
    if (item.requested_option_confirmed === false) continue;
    const proof = provenId(item);
    const size = proof ? 1 : readableOptions(item).length;
    // Keep unbound siblings together. Share one variant budget across all stores.
    if (!size || size > remaining) continue;
    // verifyShortlist accepts at most two products per host. Leave the
    // remaining capacity for another host instead of silently wasting it.
    const key = priority ? item.merchant_domain.replace(/^www\./i, "") : item.merchant_domain;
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
