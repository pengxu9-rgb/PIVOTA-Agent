// THE LEAN SEARCH ANSWER, SERVED TO LISTED AGENTS (RECALL_SERVE_AGENT_IDS, default empty): commerce index Phase 0.
//
// Owner direction (2026-12-18, the commerce index build plan): recommend any offer that passes a real-time live check,
// recall across every source we have behind one broker, and return products only our own index holds too, with a live
// price where the store has a live door and as a link, last and with no current price, where it has none
// (ADR-031 Amendment 4 item 8). The answer is a NEW versioned contract (CONTRACT) so no current partner is broken, and
// the debug detail sits in a log line under the answer's `trace_id`, not in the answer.
//
// WHO. Only an agent whose AUTHENTICATED id is listed in RECALL_SERVE_AGENT_IDS (comma-separated, read per call), read
// from the door's own invoke auth context exactly as the Global Catalog serve door reads it (servedAgentIdOf: an
// API-key identity, not degraded; never a header, an argument or a session field). A synthetic call is never served.
// Unset or empty: this view calls the inner surface and returns its answer as it is (the same object).
//
// WHERE AND WHAT. The /mcp door, OUTERMOST (src/server.js), `search_catalog` only; every other tool, and the /ucp/mcp
// door, pass through. For a served call:
//   - the recall broker (./recallBroker.js) runs the door's own search as the PRIMARY source (`own_index`), with the
//     whole Phase 0 budget (BUDGET_MS, 5 s). The Shopify Global Catalog rows come from the answer the inner Global
//     Catalog serve door already built (`shopify_catalog_results`), so this view makes NO Shopify call of its own and
//     the catalog's terms, scrubbing, deadline and agent list (SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS) all still
//     apply: an agent not listed there gets no catalog rows here either. Other sources (a UCP feed copy, an affiliate
//     feed) join through `extraSources`;
//   - THE LIVE CHECK IS THE ONE THE SEARCH ALREADY RUNS, not a second one: the door's search answer has been through
//     the served-page price overlay (src/services/liveMerchantSearchPrice.js, overlayLiveMerchantSearchPrices: the
//     merchant's UCP catalog, then its `.json`, the first UCP_LIVE_SEARCH_READ_TOP_K cards under
//     UCP_LIVE_SEARCH_READ=enforce, with its host backoff, host budget and fleet price cache). This view only reads
//     what it marked, as the served row names it (LIVE_PRICE_SOURCES): `price_source: "live"` (read in this request)
//     or `"cache"` (an earlier merchant answer), each with its `price_as_of`. The /mcp row carries those tokens only
//     while LIST_ROW_PRICE_AS_OF=on (src/services/listPriceTiers.js). Anything else kept its stored price and is
//     served here as a link with no price;
//   - ORDER: results the live read verified in stock (`buy_status: "buyable"`, the live price and its `price_as_of`),
//     then stored feed links and own-index links with NO price, then query-only rows (the Shopify Global Catalog:
//     link only, no price, reason `shopify_catalog_terms_pending`, ADR-031 Amendment 4), then results the live read
//     found out of stock;
//   - a stored price is never shown: the only price in this answer is one the store's live door just gave. That is
//     what get_offers serves too, so the two agree;
//   - `buyable` means the offer may go to our purchase path, which still applies every check it applies today;
//   - an inner answer that is not a successful product list, or a broker failure, returns the inner answer as it is.
//
// LOGGING. One `recall_serve` info line per served call: trace id, agent id, source statuses and counts, live-check
// status counts, result counts and latency. Never the query, a title, a URL, a host, an id or a price.

import { randomUUID } from "node:crypto";

import { createRecallBroker } from "./recallBroker.js";
import { AGENT_ID_RE, CATALOG_RESULTS_FIELD, servedAgentIdOf, SERVE_SOURCE } from "./globalCatalogServeDoor.js";

export const RECALL_AGENTS_FLAG = "RECALL_SERVE_AGENT_IDS";
export const CONTRACT = "pivota.search_results.v1";
export const SERVED_TOOL = "search_catalog";
export const BUDGET_MS = 5000;
/**
 * A price a store's live door gave, as the served row names it. The /mcp search row speaks the list contract's tokens
 * (src/services/listPriceTiers.js, LIST_ROW_PRICE_AS_OF=on): `live` (the merchant answered during this request) and
 * `cache` (an earlier merchant answer, dated by its original read). The overlay's own internal names are read too, for
 * an inner answer that was not projected. With LIST_ROW_PRICE_AS_OF off the row carries no token, and nothing is buyable.
 */
export const LIVE_PRICE_SOURCES = Object.freeze({
  live: "live_verified", merchant_live: "live_verified",
  cache: "live_recent", merchant_cache: "live_recent",
});
export const MAX_RESULTS = 40;
export const NOTE = "Prices are the store's live price at search time. A link-only result has no checked price: "
  + "open the store's page, or ask get_offers before buying.";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const idText = (v) => (typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? String(v).slice(0, 200) : null);

// Only reusable extra sources keep their breaker and counters across calls. The two closures
// over the current inner answer are new for every request.
const sourceStates = new WeakMap();

let parsedRaw = null;
let parsedIds = new Set();

/** The listed agent ids (per call; parsed once per distinct value). Entries not of the agent id shape are ignored. */
export function recallAgentIds(env = process.env) {
  const raw = env && typeof env[RECALL_AGENTS_FLAG] === "string" ? env[RECALL_AGENTS_FLAG] : "";
  if (!raw.trim()) return new Set();
  if (raw !== parsedRaw) {
    parsedRaw = raw;
    parsedIds = new Set(raw.split(",").map((s) => s.trim()).filter((s) => AGENT_ID_RE.test(s)));
  }
  return parsedIds;
}

function isList(value) {
  return isObj(value) && Array.isArray(value.products) && value.success !== false && value.status !== "error";
}

function httpsUrl(v) {
  const s = text(v, 2048);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function pageOf(card) {
  return httpsUrl(card.product_url) || httpsUrl(card.destination_url) || httpsUrl(card.merchant_canonical_url)
    || httpsUrl(card.url) || httpsUrl(card.source_url);
}

function domainOf(card, page) {
  const d = text(card.merchant_domain, 253);
  if (d) return d.toLowerCase();
  try { return page ? new URL(page).hostname.toLowerCase() : null; } catch { return null; }
}

/** The fields every result carries, from an own-index card or a catalog item. No price: that is set from a live read. */
function baseResult(card) {
  const page = pageOf(card);
  return {
    title: text(card.title) || text(card.name),
    merchant_name: text(card.merchant_name, 200),
    merchant_domain: domainOf(card, page),
    product_url: page,
    image_url: httpsUrl(card.image_url) || httpsUrl(card.image),
  };
}

/** In stock per the live read: the UCP lookup's answer for this variant, else the stock fields the overlay keeps. */
function liveInStock(card) {
  if (isObj(card.live_read) && typeof card.live_read.variant_in_stock === "boolean") return card.live_read.variant_in_stock;
  if (card.in_stock === false || card.available === false || card.availability === "out_of_stock") return false;
  return true;
}

function ownResult(card, { market }) {
  const out = {
    ...baseResult(card),
    source: "own_index",
    product_id: idText(card.product_id ?? card.id),
    merchant_id: idText(card.merchant_id),
    price: null,
    price_as_of: null,
    availability: null,
    check: "not_checked",
    buy_status: "link_only",
    reasons: [],
  };
  const check = Object.prototype.hasOwnProperty.call(LIVE_PRICE_SOURCES, card.price_source) ? LIVE_PRICE_SOURCES[card.price_source] : null;
  const amount = Number(card.price_amount ?? card.price);
  const currency = text(card.price_currency, 3) || text(card.currency, 3);
  if (!market) {
    out.reasons.push("market_not_stated");
    return out;
  }
  if (!check || !(amount > 0) || !currency) {
    out.reasons.push("no_live_price");
    return out;
  }
  out.check = check;
  out.price = { amount, currency: currency.toUpperCase() };
  out.price_as_of = text(card.price_as_of, 40);
  if (liveInStock(card)) {
    out.availability = "in_stock";
    out.buy_status = "buyable";
  } else {
    out.availability = "out_of_stock";
    out.reasons.push("out_of_stock");
  }
  return out;
}

function queryOnlyResult(item, sourceName) {
  return {
    ...baseResult(item),
    source: sourceName,
    price: null,
    availability: null,
    check: "not_checked",
    buy_status: "link_only",
    reasons: sourceName === SERVE_SOURCE ? ["shopify_catalog_terms_pending"] : ["query_only_source"],
  };
}

function storedResult(item, sourceName) {
  return { ...queryOnlyResult(item, sourceName), reasons: ["not_live_checked"] };
}

/** Rank: buyable, external stored links, own-index links, query-only links, out of stock. */
function band(r) {
  if (r.buy_status === "buyable") return 0;
  if (r.availability === "out_of_stock") return 4;
  if (r.reasons.includes("not_live_checked")) return 1;
  if (r.source === "own_index") return 2;
  return 3;
}

/**
 * The served answer for one call. Exported for tests. Never throws: any failure returns `null` and the caller returns
 * the inner answer as it is.
 */
export async function serveRecall({ callInner, query, market, extraSources = [], log, agentId,
  budgetMs = BUDGET_MS, now = Date.now, newTraceId = randomUUID }) {
  const started = now();
  let inner = null;
  const innerCall = Promise.resolve().then(callInner).then((v) => { inner = v; return v; });
  const broker = createRecallBroker({
    totalBudgetMs: budgetMs,
    sourceStates,
    sources: [
      { name: "own_index", kind: "stored", primary: true,
        search: async () => { const v = await innerCall; return isList(v) ? v.products : []; } },
      { name: SERVE_SOURCE, kind: "query_only", timeoutMs: budgetMs,
        search: async () => { const v = await innerCall; return isObj(v) && Array.isArray(v[CATALOG_RESULTS_FIELD]) ? v[CATALOG_RESULTS_FIELD] : []; } },
      ...extraSources,
    ],
    now,
  });
  let recalled;
  try {
    recalled = await broker.recall({ query, market });
  } catch {
    return { innerCall, served: null };
  }
  // The inner answer decides whether this is a list at all; its own failure is the caller's to see.
  if (!isList(inner)) return { innerCall, served: null };

  const results = [];
  for (const it of recalled.items) {
    if (it.source === "own_index") results.push(ownResult(it, { market }));
    else if (it.source_kind === "query_only") results.push(queryOnlyResult(it, it.source));
    else results.push(storedResult(it, it.source));
  }
  const ranked = results
    .map((r, i) => ({ r, i }))
    .sort((a, b) => band(a.r) - band(b.r) || a.i - b.i)
    .slice(0, MAX_RESULTS)
    .map(({ r }, i) => ({ rank: i + 1, ...r }));

  const traceId = newTraceId();
  const served = {
    contract: CONTRACT,
    trace_id: traceId,
    market: market || null,
    results: ranked,
    counts: {
      total: ranked.length,
      buyable: ranked.filter((r) => r.buy_status === "buyable").length,
      link_only: ranked.filter((r) => r.buy_status !== "buyable").length,
    },
    has_more: inner.has_more === true || (isObj(inner.pagination) && inner.pagination.has_more === true),
    note: NOTE,
  };

  try {
    if (log && typeof log.info === "function") {
      const checks = {};
      const health = broker.health();
      for (const r of ranked) checks[r.check] = (checks[r.check] || 0) + 1;
      log.info({
        event: "recall_serve",
        trace_id: traceId,
        agent_id: agentId,
        sources: recalled.sources.map(({ name, status, returned, kept, ms }) => {
          const counts = { name, status, returned, kept, ms };
          if (!extraSources.some((s) => s.name === name)) return counts;
          const { calls, errors, timeouts, skipped_open } = health[name];
          return { ...counts, calls, errors, timeouts, skipped_open };
        }),
        checks,
        counts: served.counts,
        latency_ms: now() - started,
      }, "recall_serve");
    }
  } catch { /* a log failure never costs the answer */ }

  return { innerCall, served };
}

/**
 * The door view (see the header). For every call it does not serve, it calls the inner surface and returns its answer
 * as it is; an inner failure is rethrown untouched.
 */
export function recallServeSurface(surface, { log, invokeContext, isSynthetic, extraSources, env = process.env, now, newTraceId } = {}) {
  if (!surface || typeof surface.callTool !== "function") throw new Error("recallServeSurface requires a surface with callTool");
  const view = {};
  const descriptors = Object.getOwnPropertyDescriptors(surface);
  delete descriptors.callTool;
  delete descriptors.tools;
  Object.defineProperties(view, descriptors);
  Object.defineProperty(view, "tools", { enumerable: true, get: () => surface.tools });
  Object.defineProperty(view, "callTool", {
    enumerable: true,
    value: async function callTool(toolName, toolArgs, ...rest) {
      let agentId = null;
      try {
        if (toolName === SERVED_TOOL) {
          const listed = recallAgentIds(env);
          if (listed.size) {
            const synthetic = (() => { try { return typeof isSynthetic === "function" && isSynthetic() === true; } catch { return true; } })();
            const id = servedAgentIdOf(typeof invokeContext === "function" ? invokeContext() : null);
            if (!synthetic && id && listed.has(id)) agentId = id;
          }
        }
      } catch {
        agentId = null;
      }
      if (!agentId) return surface.callTool(toolName, toolArgs, ...rest);
      const args = isObj(toolArgs) ? toolArgs : {};
      const callInner = () => surface.callTool(toolName, toolArgs, ...rest);
      const { innerCall, served } = await serveRecall({
        callInner,
        query: typeof args.query === "string" ? args.query : "",
        market: typeof args.market === "string" && /^[A-Za-z]{2}$/.test(args.market) ? args.market.toUpperCase() : "",
        extraSources: Array.isArray(extraSources) ? extraSources.filter((s) => !s.enabled || s.enabled(args)) : [],
        log,
        agentId,
        ...(now ? { now } : {}),
        ...(newTraceId ? { newTraceId } : {}),
      });
      // Not served (not a list, a broker failure, or the inner search outran the budget): the inner answer as it is,
      // however long it takes, and its own failure rethrown untouched.
      return served || innerCall;
    },
  });
  return Object.freeze(view);
}
