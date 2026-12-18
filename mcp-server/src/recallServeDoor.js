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
//   - the first LIVE_CHECK_LIMIT own-index results that carry a price are read live (`liveCheck`, the UCP live search
//     reader in enforce mode) inside what is left of the budget;
//   - ORDER: results the live read verified in stock (`buy_status: "buyable"`, the live price), then every other
//     own-index result as a link with NO price (no live door, a failed or late read, a changed variant, or past the
//     first LIVE_CHECK_LIMIT), then query-only rows (the Shopify Global Catalog: link only, no price, reason
//     `shopify_catalog_terms_pending`, ADR-031 Amendment 4), then results the live read found out of stock;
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
export const LIVE_CHECK_LIMIT = 10;
export const MAX_RESULTS = 40;
export const NOTE = "Prices are the store's live price at search time. A link-only result has no checked price: "
  + "open the store's page, or ask get_offers before buying.";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const idText = (v) => (typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? String(v).slice(0, 200) : null);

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

function ownResult(card, read, { checked, uncheckedReason }) {
  const out = {
    ...baseResult(card),
    source: "own_index",
    product_id: idText(card.product_id ?? card.id),
    merchant_id: idText(card.merchant_id),
    price: null,
    availability: null,
    check: "not_checked",
    buy_status: "link_only",
    reasons: [],
  };
  if (!checked) {
    out.reasons.push(uncheckedReason || "no_live_check");
    return out;
  }
  const status = read && read.status;
  if (status === "verified") {
    out.check = "live_verified";
    out.price = { amount: read.amount, currency: read.currency };
    out.availability = read.available ? "in_stock" : "out_of_stock";
    if (read.available) out.buy_status = "buyable";
    else out.reasons.push("out_of_stock");
    return out;
  }
  if (status === "not_ucp") {
    out.check = "no_live_door";
    out.reasons.push("no_live_door");
  } else if (status === "currency_mismatch" || status === "variant_gone") {
    out.check = "live_mismatch";
    out.reasons.push(status);
  } else if (status === "timeout" || status === "error") {
    out.check = "live_check_failed";
    out.reasons.push(status === "timeout" ? "live_check_timeout" : "live_check_error");
  } else {
    out.reasons.push("no_live_check");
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

/** Rank: buyable, own-index links, query-only links, out of stock. Stable within each band. */
function band(r) {
  if (r.buy_status === "buyable") return 0;
  if (r.availability === "out_of_stock") return 3;
  if (r.source === "own_index") return 1;
  return 2;
}

function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, ms)); });
  return Promise.race([promise.then((v) => ({ value: v }), () => ({ failed: true })), late])
    .finally(() => clearTimeout(timer));
}

/**
 * The served answer for one call. Exported for tests. Never throws: any failure returns `null` and the caller returns
 * the inner answer as it is.
 */
export async function serveRecall({ callInner, query, market, liveCheck, extraSources = [], log, agentId,
  budgetMs = BUDGET_MS, now = Date.now, newTraceId = randomUUID }) {
  const started = now();
  let inner = null;
  const innerCall = Promise.resolve().then(callInner).then((v) => { inner = v; return v; });
  const broker = createRecallBroker({
    totalBudgetMs: budgetMs,
    sources: [
      { name: "own_index", kind: "stored", primary: true,
        search: async () => { const v = await innerCall; return isList(v) ? v.products : []; } },
      { name: SERVE_SOURCE, kind: "query_only",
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

  const own = recalled.items.filter((it) => it.source === "own_index");
  const checkCards = [];
  if (market && typeof liveCheck === "function") {
    for (const it of own) {
      if (checkCards.length >= LIVE_CHECK_LIMIT) break;
      if (Number(it.price) > 0) checkCards.push(it);
    }
  }
  let reads = null;
  let liveOutcome = "skipped";
  if (checkCards.length) {
    const left = budgetMs - (now() - started);
    const r = await withTimeout(Promise.resolve().then(() => liveCheck(checkCards, { market })), left);
    if (r.value instanceof Map) { reads = r.value; liveOutcome = "read"; }
    else liveOutcome = r.timedOut ? "timeout" : r.failed ? "error" : "none";
  }
  const readOf = new Map();
  checkCards.forEach((card, i) => readOf.set(card, reads ? reads.get(i) || { status: "skipped" } : { status: liveOutcome === "timeout" ? "timeout" : "skipped" }));

  const results = [];
  for (const it of recalled.items) {
    if (it.source === "own_index") {
      const uncheckedReason = !market ? "market_not_stated"
        : !(Number(it.price) > 0) ? "not_priced"
        : typeof liveCheck !== "function" ? "no_live_check"
        : "past_live_check_limit";
      results.push(ownResult(it, readOf.get(it), { checked: readOf.has(it), uncheckedReason }));
    }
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
      for (const r of ranked) checks[r.check] = (checks[r.check] || 0) + 1;
      log.info({
        event: "recall_serve",
        trace_id: traceId,
        agent_id: agentId,
        sources: recalled.sources.map((s) => ({ name: s.name, status: s.status, returned: s.returned, kept: s.kept, ms: s.ms })),
        live_check: { outcome: liveOutcome, asked: checkCards.length },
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
export function recallServeSurface(surface, { log, invokeContext, isSynthetic, liveCheck, extraSources, env = process.env, now, newTraceId } = {}) {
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
        liveCheck,
        extraSources: Array.isArray(extraSources) ? extraSources : [],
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
