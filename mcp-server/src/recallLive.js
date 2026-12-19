// Cross-source live reads for the two listed partner search doors. The inner producer and this
// shortlist share one read budget. Only a verified loopback can transfer it to this request.
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { pageKeyOf } from "./recallBroker.js";
import publicUrl from "../../src/services/publicUrlFetch.js";
import live from "../../src/services/ucpLiveOfferRead.js";
import seedLane from "../../src/services/externalSeedLane.js";

export const DEFER_OVERLAY = Symbol.for("pivota.recall.deferOverlay");
const MAX_PER_STORE = 2;

function normalized(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim() : "";
}

// Source scores are incomparable. Score the same title and brand fields against the same query
// across sources. Use source-local position only to break a relevance tie.
export function byRelevance(rows, query) {
  const q = normalized(query);
  const terms = new Set(q.split(" ").filter(Boolean));
  for (const r of rows) {
    const title = normalized(r.result.title);
    const words = new Set((title + " " + normalized(r.item.brand)).split(" "));
    r.score = !q ? 0 : title === q ? 3 : title.includes(q) ? 2
      : [...terms].filter((word) => words.has(word)).length / terms.size;
  }
  return rows.sort((a, b) => b.score - a.score || a.position - b.position
    || a.item.offer_key.localeCompare(b.item.offer_key));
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
  const currency = marketCurrencyOf(market);
  const amount = Number(card?.price);
  if (!currency || (card?.price_source !== "live" && card?.price_source !== "merchant_live")
      || read?.status !== "verified" || read.market !== market || read.checked_at !== card.price_as_of
      || !(checked >= started && checked <= finished) || typeof read.variant_in_stock !== "boolean"
      || !Number.isFinite(amount) || amount <= 0 || card.currency !== currency
      || (read.currency != null && read.currency !== currency)) return false;
  result.price = { amount, currency };
  result.price_as_of = card.price_as_of;
  result.check = "live_verified";
  result.availability = read.variant_in_stock ? "in_stock" : "out_of_stock";
  result.buy_status = read.variant_in_stock ? "buyable" : "link_only";
  result.reasons = read.variant_in_stock ? [] : ["out_of_stock"];
  return true;
}

function candidate({ item, result }, currency) {
  if (!result.merchant_domain || live.searchCardHeld(item)) return null;
  let url;
  try { url = publicUrl.parsePublicHttpUrl(result.product_url); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  if (url.protocol !== "https:" || url.port || host !== result.merchant_domain.replace(/\.+$/, "").replace(/^www\./, "")
      || !live.productHandleFromUrl(url.href) || !pageKeyOf(url.href)) return null;
  const lead = item.catalog_variants?.find?.((v) => v?.product_url === result.product_url);
  const raw = item.source_variant_id ?? item.variant_id ?? item.shopify_variant_id ?? lead?.shopify_variant_id;
  const own = live.numericVariantId(raw);
  const variant = url.searchParams.get("variant");
  if (url.searchParams.has("selling_plan") || (variant !== null && !/^\d{6,20}$/.test(variant))
      || (raw != null && !own && !variant)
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
      reader.read(selected.map((s) => s.card), market, ms),
      new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
    ]);
  } catch { /* a failed live check leaves the links intact */ }
  finally { clearTimeout(timer); }
  const finished = now();
  selected.forEach(({ row }, index) => {
    const passed = finished <= started + ms && applyLive(row.result, cards?.[index], market, started, finished);
    broker.noteLiveCheck(row.item.source, passed);
  });
}
