// Cross-source live reads for the two listed partner search doors. The inner producer and this
// shortlist share one read budget. Only a verified loopback can transfer it to this request.
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { provenId } from "./catalogOptionProof.js";
import { pageKeyOf } from "./recallBroker.js";
import discovery from "../../src/services/catalogDiscovery.js";
import publicUrl from "../../src/services/publicUrlFetch.js";
import live from "../../src/services/ucpLiveOfferRead.js";
import seedLane from "../../src/services/externalSeedLane.js";

export const DEFER_OVERLAY = Symbol.for("pivota.recall.deferOverlay");
const MAX_PER_STORE = 2;

// Only complete product names move ahead of the source's own ordering.
export function byRelevance(rows, query) {
  if (!discovery.generalCatalogEnabled()) return rows.sort((a, b) => a.item.source_position - b.item.source_position);
  const ranks = new Map(rows.map(row => [row, discovery.exactProductRank(query, row.item)]));
  return rows.sort((a, b) => ranks.get(b) - ranks.get(a) || a.item.source_position - b.item.source_position);
}

export function groupOf({ item, result }) {
  if (result.availability === "out_of_stock") return 3;
  if (result.buy_status === "buyable") return 0;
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
  if (item.source === "affiliate" || !result.merchant_domain || live.searchCardHeld(item)) return null;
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

export async function verifyShortlist(rows, { broker, market, now, deadline, reader }) {
  const currency = marketCurrencyOf(market);
  if (!reader || !currency || now() >= deadline) return;
  const health = broker.health();
  const perHost = new Map();
  const perSource = new Map();
  const selected = [];
  for (const row of rows) {
    if (selected.length >= Math.min(reader.topK, 10)) break;
    const source = row.item.source;
    // An unreliable feed gets one recovery probe per search until it produces fresh evidence.
    if (health[source]?.live_failures >= 3 && perSource.has(source)) continue;
    const target = candidate(row, currency);
    if (!target || (perHost.get(target.host) || 0) >= MAX_PER_STORE) continue;
    selected.push({ row, card: target.card });
    perHost.set(target.host, (perHost.get(target.host) || 0) + 1);
    perSource.set(source, true);
  }
  const started = now();
  const ms = Math.min(reader.liveBudgetMs, deadline - started);
  if (!selected.length || !(ms > 0)) return;
  let cards;
  let timer;
  try {
    // The shared overlay also enforces this deadline and aborts pending page reads.
    cards = await Promise.race([
      reader.read(selected.map((s) => ({ ...s.card })), market, ms),
      new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
    ]);
  } catch { /* a failed live check leaves the links intact */ }
  finally { clearTimeout(timer); }
  const finished = now();
  // A reader can omit, reorder or duplicate answers. Require a unique
  // response for the exact merchant page and variant in this request.
  const keyOf = c => JSON.stringify([c.destination_url, c.source_variant_id]);
  const answers = new Map();
  const requested = new Set();
  for (const { card } of selected) {
    const key = keyOf(card);
    if (requested.has(key)) answers.set(key, null);
    requested.add(key);
  }
  if (Array.isArray(cards) && cards.length <= selected.length) {
    for (const c of cards) {
      if (typeof c?.destination_url !== "string" || typeof c.source_variant_id !== "string") continue;
      const key = keyOf(c);
      answers.set(key, answers.has(key) ? null : c);
    }
  }
  selected.forEach(({ row, card }) => {
    const answer = answers.get(keyOf(card));
    const read = answer?.live_read;
    const page = new URL(card.destination_url);
    const passed = finished <= started + ms && Boolean(answer)
      && (!read?.host || read.host === page.hostname.replace(/^www\./, ""))
      && (!read?.handle || read.handle === live.productHandleFromUrl(page.href))
      && applyLive(row.result, answer, market, started, finished);
    broker.noteLiveCheck(row.item.source, passed);
  });
}
