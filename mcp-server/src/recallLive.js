// Cross-source live reads for the two listed partner search doors. The inner producer and this
// shortlist share one read budget. Only a verified loopback can transfer it to this request.
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { optionReads, provenId, readableOptions } from "./catalogOptionProof.js";
import { pageKeyOf } from "./recallBroker.js";
import discovery from "../../src/services/catalogDiscovery.js";
import shoplineSourceMod from "../../src/services/recallShopline.js";
import publicUrl from "../../src/services/publicUrlFetch.js";
import storefront from "../../src/services/storefrontProductPage.js";
import live from "../../src/services/ucpLiveOfferRead.js";
import seedLane from "../../src/services/externalSeedLane.js";

export const DEFER_OVERLAY = Symbol.for("pivota.recall.deferOverlay");
const MAX_PER_STORE = 2;
// One store lookup answers up to 10 options, and one reader call takes up to 10 cards.
const MAX_CARDS_PER_READ = 10;
const OPTIONS_OUT = "shown_options_out_of_stock";

// Only complete product names move ahead of the source's own ordering.
export function byRelevance(rows, query) {
  if (!discovery.generalCatalogEnabled()) return rows.sort((a, b) => a.item.source_position - b.item.source_position);
  const ranks = new Map(rows.map(row => [row, discovery.exactProductRank(query, row.item)]));
  return rows.sort((a, b) => ranks.get(b) - ranks.get(a) || a.item.source_position - b.item.source_position);
}

export function groupOf({ item, result }) {
  if (result.availability === "out_of_stock" || result.reasons?.includes(OPTIONS_OUT)) return 3;
  if (result.buy_status === "buyable" || result.catalog_variants?.some((v) => v.availability === "in_stock")
      || result.variants?.some((v) => v.availability === "in_stock")) return 0;
  const integrated = item.source === "own_index" && item.merchant_id
    && !seedLane.isExternalSeedLaneProduct(item) && !seedLane.isExternalSeedSupplyMerchantId(item.merchant_id)
    && item.platform !== "external" && !item.external;
  return integrated ? 2 : 1;
}

// Trust no price, availability, serving decision or buyable field on a source item. The search
// overlay emits these marks for the variant and market it checked. Replays stay unpriced.
export function applyLive(result, card, market, started, finished) {
  const read = card?.live_read;
  const checked = Date.parse(card?.price_as_of);
  const verified = typeof read?.variant_id === "string" && /^[1-9]\d{5,19}$/.test(read.variant_id)
    ? read.variant_id : null;
  if (!verified || card.price_is_informational === true || Array.isArray(card.catalog_variants)) return false;
  if (result.product_url && card.destination_url) {
    const key = pageKeyOf(result.product_url, verified);
    if (!key || key !== pageKeyOf(card.destination_url, verified)) return false;
  }
  const ids = [result.variant_id, card?.source_variant_id, card?.variant_id];
  for (const page of [result.product_url, card?.destination_url]) {
    if (!page) continue;
    let u;
    try { u = new URL(page); } catch { return false; }
    if (u.searchParams.has("selling_plan") || u.searchParams.getAll("variant").length > 1) return false;
    if (u.searchParams.has("variant") && u.searchParams.get("variant") !== verified) return false;
    if (u.searchParams.has("variant")) ids.push(verified);
  }
  if (!ids.some(id => id != null) || ids.some(id => id != null && live.numericVariantId(id) !== verified)) return false;
  const currency = marketCurrencyOf(market);
  const amount = Number(card?.price);
  if (!currency || (card?.price_source !== "live" && card?.price_source !== "merchant_live")
      || read?.status !== "verified" || read.market !== market || read.checked_at !== card.price_as_of
      || !(checked >= started && checked <= finished) || typeof read.variant_in_stock !== "boolean"
      || !Number.isFinite(amount) || amount <= 0 || card.currency !== currency
      || (read.currency != null && read.currency !== currency)) return false;
  result.variant_id = verified;
  result.price = { amount, currency };
  result.price_as_of = card.price_as_of;
  result.check = "live_verified";
  result.availability = read.variant_in_stock ? "in_stock" : "out_of_stock";
  result.buy_status = read.variant_in_stock ? "buyable" : "link_only";
  result.reasons = read.variant_in_stock ? [] : ["out_of_stock"];
  return true;
}

function candidate({ item, result }, currency) {
  if (item.source === "affiliate" || item[shoplineSourceMod.SHOPLINE_META]?.scoped === true || !result.merchant_domain || live.searchCardHeld(item)) return null;
  let url;
  try { url = publicUrl.parsePublicHttpUrl(result.product_url); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  if (url.protocol !== "https:" || url.port || host !== result.merchant_domain.replace(/\.+$/, "").replace(/^www\./, "")
      || !live.productHandleFromUrl(url.href) || !pageKeyOf(url.href)) return null;
  const proof = provenId(item);
  if ((item.source === "shopify_global_catalog" || item.price_is_informational === true || Array.isArray(item.catalog_variants)) && !proof) return null;
  const raw = proof ?? item.source_variant_id ?? item.variant_id ?? item.shopify_variant_id;
  const own = live.numericVariantId(raw);
  const variant = url.searchParams.get("variant");
  if ((!variant && !own) || url.searchParams.has("selling_plan") || (variant !== null && !/^\d{6,20}$/.test(variant))
      || [raw, item.variant_id, item.source_variant_id, item.shopify_variant_id].some(id =>
        id != null && live.numericVariantId(id) !== (variant || own))
      || (variant && own && variant !== own)) return null;
  // Only a normal product path and the selected variant enter the merchant read. No tracking
  // parameter, catalog id or synthetic UCP PDP URL is used to select a store.
  const path = url.pathname.replace(/^(?:\/[a-z]{2}(?:-(?:[a-z]{2}|[a-z]{4}))?)?(?:\/collections\/[^/]+)?(\/products\/[^/]+)\/?$/i, "$1");
  return { host, card: { destination_url: url.origin + path, source_variant_id: variant || own, currency } };
}

// The buyer has not chosen an option, so read the price and stock of every one shown. When that is not possible in one
// call, read none: reading some would let the order of the list choose for the buyer.
function optionTargets({ item, result }, currency, limit) {
  const options = item.source === "shopify_global_catalog" && !live.searchCardHeld(item) ? readableOptions(item) : [];
  if (options.length > limit || options.length !== result.catalog_variants?.length) return [];
  const targets = options.map(({ number, url, tracked }) => {
    // The row must still show the option that was observed.
    const option = result.catalog_variants.find((v) => v.shopify_variant_id === tracked && v.product_url === url);
    const target = option && candidate({ item: { shopify_variant_id: number },
      result: { product_url: url, merchant_domain: result.merchant_domain } }, currency);
    return target && { ...target, option };
  });
  return targets.every(Boolean) ? targets : [];
}

// Put each option's own price and stock on it. Only a product that comes one way takes them itself: for any other,
// a price would stand for an option nobody chose. So would a range that leaves out an option the store did not answer.
function applyOptions({ item, result }, checked, shown) {
  for (const { option, live: { price, price_as_of, availability } } of checked) Object.assign(option, { price, price_as_of, availability });
  if (item[optionReads].sole && item.requested_option_confirmed !== false) {
    const [{ option, live }] = checked;
    Object.assign(result, live, { product_url: result.product_url ?? option.product_url });
    return;
  }
  const inStock = checked.filter(c => c.live.availability === "in_stock");
  const all = checked.length === shown;
  if (all) {
    const priced = inStock.length ? inStock : checked;
    const amounts = priced.map(c => c.live.price.amount);
    result.price_range = { min: Math.min(...amounts), max: Math.max(...amounts), currency: priced[0].live.price.currency };
    result.price_as_of = checked.map(c => c.live.price_as_of).sort()[0];
  }
  result.check = "options_checked";
  result.reasons = [all && !inStock.length ? OPTIONS_OUT : "option_not_chosen"];
}

// A product's cards stay together, and one store's products sit side by side, so each store gets the fewest calls.
// Otherwise the most relevant go first.
function batchesOf(selected, size) {
  const byHost = new Map(selected.map((entry) => [entry.host, []]));
  for (const entry of selected) byHost.get(entry.host).push(entry);
  const batches = [];
  for (const entry of [...byHost.values()].flat()) {
    const last = batches.at(-1);
    if (last && last.length + entry.targets.length <= size) last.push(...entry.targets.map(t => t.card));
    else batches.push(entry.targets.map(t => t.card));
  }
  return batches;
}

function targetsFor(row, currency, size) {
  const chosen = candidate(row, currency);
  return chosen ? [chosen] : optionTargets(row, currency, size);
}

// The hosted reader needs to budget only targets the verifier could dispatch.
// This does no I/O and confers no permission. Recheck on the actual read.
export function shortlistTargetCount(item, market, limit) {
  const currency = marketCurrencyOf(market);
  if (!currency) return 0;
  const targets = targetsFor({ item, result: item }, currency, Math.min(limit, MAX_CARDS_PER_READ));
  // Mirror the hosted reader's local checks. One known-gone page would
  // cause it to reject the whole merchant batch, even unrelated products.
  for (const { card } of targets) {
    const path = new URL(card.destination_url).pathname;
    if (!/^\/products\/[^/]+$/.test(path) || /\.(js|json)$/i.test(path) ||
        storefront.knownGone(card.destination_url + ".json")) return 0;
  }
  return targets.length;
}

export async function verifyShortlist(rows, { broker, market, now, deadline, reader }) {
  const currency = marketCurrencyOf(market);
  if (!reader || !currency || now() >= deadline) return;
  const health = broker.health();
  const perHost = new Map();
  const perSource = new Map();
  const selected = [];
  const size = Math.min(reader.topK, MAX_CARDS_PER_READ);
  for (const row of rows) {
    if (selected.length >= size) break;
    const source = row.item.source;
    // An unreliable feed gets one recovery probe per search until it produces fresh evidence.
    if (health[source]?.live_failures >= 3 && perSource.has(source)) continue;
    const targets = targetsFor(row, currency, size);
    const host = targets[0]?.host;
    if (!host || (perHost.get(host) || 0) >= MAX_PER_STORE) continue;
    selected.push({ row, host, targets });
    perHost.set(host, (perHost.get(host) || 0) + 1);
    perSource.set(source, true);
  }
  const started = now();
  const ms = Math.min(reader.liveBudgetMs, deadline - started);
  if (!selected.length || !(ms > 0)) return;
  const batches = batchesOf(selected, size);
  const replies = batches.map(() => null);
  let timer;
  // The shared overlay also enforces this deadline and aborts pending page reads. A failed or late check leaves its
  // own links intact, not the other stores'.
  await Promise.race([
    Promise.all(batches.map((cards, i) => Promise.resolve().then(() => reader.read(cards.map((c) => ({ ...c })), market, ms))
      .then((cards) => { replies[i] = { cards, at: now() }; }, () => {}))),
    new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
  ]);
  clearTimeout(timer);
  // A reader can omit, reorder or duplicate answers. Require a unique
  // response for the exact merchant page and variant in this request.
  const keyOf = c => JSON.stringify([c.destination_url, c.source_variant_id]);
  const answers = new Map();
  const requested = new Set();
  for (const card of batches.flat()) {
    const key = keyOf(card);
    if (requested.has(key)) answers.set(key, null);
    requested.add(key);
  }
  batches.forEach((batch, i) => {
    const { cards, at } = replies[i] || {};
    if (!Array.isArray(cards) || cards.length > batch.length || at > started + ms) return;
    for (const card of cards) {
      if (typeof card?.destination_url !== "string" || typeof card.source_variant_id !== "string") continue;
      const key = keyOf(card);
      answers.set(key, answers.has(key) ? null : { card, at });
    }
  });
  const accept = (result, card) => {
    const { card: answer, at } = answers.get(keyOf(card)) || {};
    const read = answer?.live_read;
    const page = new URL(card.destination_url);
    return Boolean(answer)
      && (!read?.host || read.host === page.hostname.replace(/^www\./, ""))
      && (!read?.handle || read.handle === live.productHandleFromUrl(page.href))
      && applyLive(result, answer, market, started, at);
  };
  for (const { row, targets } of selected) {
    let passed;
    if (targets[0].option) {
      const checked = targets.map(({ option, card }) => ({ option, card, live: {} })).filter((t) => accept(t.live, t.card));
      passed = checked.length > 0;
      if (passed) applyOptions(row, checked, row.result.catalog_variants.length);
    } else passed = accept(row.result, targets[0].card);
    broker.noteLiveCheck(row.item.source, passed);
  }
}
