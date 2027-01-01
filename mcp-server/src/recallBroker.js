// THE RECALL BROKER (commerce index build plan, Phase 0: "a recall broker fans out in parallel with per-source timeouts,
// circuit breakers and source health, merges and dedupes").
//
// A pure module: no flag or I/O of its own. Each source is a function the caller supplies; the broker
// runs them side by side, each with its own deadline, and merges what came back in time.
//
// SOURCES. `{ name, kind, primary?, timeoutMs?, search }`.
//   - `kind` is "stored" (rows we hold in our own index: our catalog, a UCP feed copy, an affiliate feed) or
//     "query_only" (asked per request and never kept, e.g. the Shopify Global Catalog). The broker keeps nothing either
//     way; `kind` travels on each item so the caller can treat query-only rows as it must.
//   - `primary: true` marks our own index. Its deadline is the whole budget (it is the answer we already give today);
//     every other source gets `timeoutMs` (default DEFAULT_SOURCE_TIMEOUT_MS), never past the budget.
//   - `search({ query, market, signal })` resolves to an array of items. It should stop work when `signal` aborts.
//
// DEADLINES. One budget per call (default DEFAULT_TOTAL_BUDGET_MS, the Phase 0 5 second limit) from the call's start.
// A source that misses its deadline is counted as a timeout and its late answer is dropped. The broker never waits past
// the budget.
//
// BREAKERS. Only secondary sources can open. Per secondary source: BREAKER_FAILURES errors or timeouts in a row, or one rate-limit answer (an error with status
// 429 or code "rate_limited"), open the breaker for BREAKER_OPEN_MS. An open source is skipped (status "open") and
// costs nothing. The first call after the open time is a trial: a success closes it, a failure opens it again.
//
// MERGE AND DEDUPE. One item per seller's offer, not per product: the key is the product page (host and path,
// plus the store's listing and variant keys), else the seller's domain and variant id, else the source and the item's own id.
// Sources are taken in the order given, primary first; the first copy of an offer wins and the others are named in its
// `also_from`. A GTIN does not merge offers from different sellers; it is kept as `product_group` so the caller can
// group the same product across sellers.
//
// HEALTH. Per source, since the broker was made (or `resetHealth()`): calls, ok, errors, timeouts, skipped while open,
// items returned, items kept after dedupe, and live checks noted by the caller (`noteLiveCheck`). Derived: recall share
// (kept / all kept), timeout rate, error rate, live-check pass rate. Counts only: no query, title, URL or price.

import { provenId } from "./catalogOptionProof.js";
import listing from "../../src/services/recallListing.js";

export const DEFAULT_TOTAL_BUDGET_MS = 5000;
export const DEFAULT_SOURCE_TIMEOUT_MS = 400;
export const BREAKER_FAILURES = 3;
export const BREAKER_OPEN_MS = 60_000;
export const SOURCE_KINDS = Object.freeze(["stored", "query_only"]);
const NAME_RE = /^[a-z0-9_]{1,48}$/;

class SourceTimeout extends Error {
  constructor() {
    super("source_timeout");
    this.code = "source_timeout";
  }
}

function isRateLimited(err) {
  return Boolean(err) && (err.status === 429 || err.statusCode === 429 || err.code === "rate_limited");
}

/** Normalize storefront aliases while preserving path case and seller-specific listing identities. */
export function pageKeyOf(url, variantId = null) {
  if (typeof url !== "string" || !url) return "";
  let u;
  try {
    u = new URL(url);
  } catch {
    return "";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "";
  if (u.username || u.password || u.port) return "";
  const host = u.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "").replace(
    /^(?:\/[a-z]{2}(?:-(?:[a-z]{2}|[a-z]{4}))?)?(?:\/collections\/[^/]+)?(\/products\/[^/]+)$/i, "$1");
  const keys = listing.listingParams(host, u);
  if (!keys) return "";
  const variants = u.searchParams.getAll("variant");
  if (variants.length > 1) return "";
  const variant = str(variants[0] || variantId).replace(/^gid:\/\/shopify\/ProductVariant\//, "");
  if (variant) keys.set("variant", variant);
  return host ? host + path + (keys.size ? "?" + keys.toString() : "") : "";
}

function str(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}

function domainOf(item) {
  const d = str(item.merchant_domain).toLowerCase().replace(/^www\./, "");
  if (d) return d;
  const key = pageKeyOf(item.product_url || item.destination_url || item.merchant_canonical_url || item.source_url);
  return key ? key.split("/")[0] : "";
}

/** The dedupe key of one offer (see MERGE AND DEDUPE above). */
export function offerKeyOf(item, sourceName) {
  if (!item || typeof item !== "object") return "";
  const variant = str(provenId(item) ?? item.source_variant_id ?? item.variant_id ?? item.shopify_variant_id);
  if (!item.product_url && sourceName === "shopify_global_catalog" && item.catalog_variants?.length) {
    // Choice lists with only tracked deep links have no public default URL.
    if (!Array.isArray(item.catalog_variants)) return "";
    const pages = new Set(item.catalog_variants.map(v =>
      typeof v?.product_url === "string" ? pageKeyOf(v.product_url.split("?")[0]) : ""));
    if (pages.has("")) return "";
    if (pages.size === 1) return "page:" + [...pages][0];
    return "choices:" + JSON.stringify([...pages].sort());
  }
  const page = pageKeyOf(item.product_url || item.destination_url || item.merchant_canonical_url || item.url || item.source_url,
    /^(?:gid:\/\/shopify\/ProductVariant\/)?\d+$/.test(variant) ? variant : null);
  if (page) return `page:${page}`;
  const domain = domainOf(item);
  if (domain && variant) return `variant:${domain}:${variant}`;
  const id = str(item.product_id ?? item.id);
  return id ? `id:${sourceName}:${id}` : "";
}

function gtinOf(item) {
  const g = str(item.gtin ?? item.barcode).replace(/\D/g, "");
  return g.length >= 8 && g.length <= 14 ? g : "";
}

function emptyHealth() {
  return {
    calls: 0, ok: 0, errors: 0, timeouts: 0, skipped_open: 0, rate_limited: 0,
    items: 0, kept: 0, live_checks: 0, live_passed: 0, live_failures: 0,
  };
}

function validateSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) throw new TypeError("recall broker needs at least one source");
  const names = new Set();
  let primaries = 0;
  for (const s of sources) {
    if (!s || typeof s.search !== "function") throw new TypeError("each source needs a search function");
    if (!NAME_RE.test(String(s.name || ""))) throw new TypeError(`bad source name: ${s && s.name}`);
    if (names.has(s.name)) throw new TypeError(`duplicate source name: ${s.name}`);
    if (!SOURCE_KINDS.includes(s.kind)) throw new TypeError(`bad source kind for ${s.name}`);
    if (s.primary) primaries += 1;
    names.add(s.name);
  }
  if (primaries > 1) throw new TypeError("at most one primary source");
}

export function createRecallBroker({
  sources,
  totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS,
  defaultTimeoutMs = DEFAULT_SOURCE_TIMEOUT_MS,
  breakerFailures = BREAKER_FAILURES,
  breakerOpenMs = BREAKER_OPEN_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  validateSources(sources);
  // Primary first, then the order given.
  const ordered = [...sources].sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0));
  const breakers = new Map(ordered.map((s) => [s.name, { failures: 0, openUntil: 0, probing: false }]));
  let health = new Map(ordered.map((s) => [s.name, emptyHealth()]));

  function breakerOpen(name, t) {
    const b = breakers.get(name);
    return b.openUntil > t || b.probing;
  }

  function settle(name, ticket, ok, err) {
    // Replacing the ticket when opening or closing prevents an older, overlapping request undoing a trip.
    if (!ticket || breakers.get(name) !== ticket) return;
    if (ok) {
      if (ticket.probing) breakers.set(name, { failures: 0, openUntil: 0, probing: false });
      else ticket.failures = 0;
    } else if (ticket.probing || isRateLimited(err) || ++ticket.failures >= breakerFailures) {
      breakers.set(name, { failures: 0, openUntil: now() + breakerOpenMs, probing: false });
    }
  }

  function runOne(source, args, deadlineMs, context) {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimer(() => {
        controller.abort();
        reject(new SourceTimeout());
      }, Math.max(0, deadlineMs));
    });
    const work = Promise.resolve().then(() => source.search({ ...args, signal: controller.signal }, context));
    return Promise.race([work, timeout]).finally(() => clearTimer(timer));
  }

  async function recall({ query, market } = {}, context) {
    const started = now();
    const selected = ordered.filter((s) => !s.enabled || s.enabled(context?.args, context));
    const perSource = await Promise.all(selected.map(async (source) => {
      const h = health.get(source.name);
      const t0 = now();
      if (!source.primary && breakerOpen(source.name, t0)) {
        h.skipped_open += 1;
        return { source, status: "open", ms: 0, items: [] };
      }
      h.calls += 1;
      const ticket = source.primary ? null : breakers.get(source.name);
      if (ticket) ticket.probing = ticket.openUntil > 0;
      const remaining = totalBudgetMs - (t0 - started);
      const own = source.primary ? remaining : Math.min(source.timeoutMs ?? defaultTimeoutMs, remaining);
      try {
        const out = await runOne(source, { query, market }, own, context);
        const items = Array.isArray(out) ? out.filter((x) => x && typeof x === "object") : [];
        h.ok += 1;
        h.items += items.length;
        settle(source.name, ticket, true);
        return { source, status: "ok", ms: now() - t0, items };
      } catch (err) {
        const t = now();
        if (err instanceof SourceTimeout) h.timeouts += 1;
        else h.errors += 1;
        if (isRateLimited(err)) h.rate_limited += 1;
        settle(source.name, ticket, false, err);
        const status = err instanceof SourceTimeout ? "timeout" : isRateLimited(err) ? "rate_limited" : "error";
        return { source, status, ms: t - t0, items: [] };
      }
    }));

    const byKey = new Map();
    const merged = [];
    const kept = new Map();
    for (const { source, items } of perSource) {
      for (const [position, item] of items.entries()) {
        const key = offerKeyOf(item, source.name);
        if (!key) continue;
        const existing = byKey.get(key);
        if (existing) {
          // A common page is not authority to transfer option identity,
          // attribution, or price. Preserve the original provider as a unit.
          if (existing.source !== source.name && !existing.also_from.includes(source.name)) {
            existing.also_from.push(source.name);
          }
          continue;
        }
        const out = {
          ...item,
          source: source.name,
          source_kind: source.kind,
          source_position: position,
          offer_key: key,
          also_from: [],
        };
        const group = gtinOf(item);
        if (group) out.product_group = `gtin:${group}`;
        byKey.set(key, out);
        merged.push(out);
        kept.set(source.name, (kept.get(source.name) || 0) + 1);
      }
    }
    for (const [name, n] of kept) health.get(name).kept += n;

    return {
      items: merged,
      sources: perSource.map(({ source, status, ms, items }) => ({
        name: source.name, kind: source.kind, status, ms, returned: items.length, kept: kept.get(source.name) || 0,
      })),
      degraded: perSource.some((r) => r.status !== "ok"),
      ms: now() - started,
    };
  }

  function noteLiveCheck(sourceName, passed) {
    const h = health.get(sourceName);
    if (!h) return;
    h.live_checks += 1;
    if (passed) h.live_passed += 1;
    h.live_failures = passed ? 0 : h.live_failures + 1;
  }

  function healthSnapshot() {
    const totalKept = [...health.values()].reduce((n, h) => n + h.kept, 0);
    const out = {};
    const t = now();
    for (const [name, h] of health) {
      const attempts = h.calls;
      out[name] = {
        ...h,
        breaker: breakerOpen(name, t) ? "open" : "closed",
        recall_share: totalKept ? h.kept / totalKept : 0,
        timeout_rate: attempts ? h.timeouts / attempts : 0,
        error_rate: attempts ? h.errors / attempts : 0,
        live_pass_rate: h.live_checks ? h.live_passed / h.live_checks : null,
      };
    }
    return out;
  }

  function resetHealth() {
    health = new Map(ordered.map((s) => [s.name, emptyHealth()]));
  }

  return Object.freeze({ recall, noteLiveCheck, health: healthSnapshot, resetHealth });
}
