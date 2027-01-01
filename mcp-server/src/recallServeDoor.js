// Listed agents only. All sources supply candidates. Price and stock must come from a verified
// merchant answer for the declared market during this request, on either partner search door.
// Share breakers and aggregate counts across calls. Never share request state or result rows.
import { provenId, commonParent } from "./catalogOptionProof.js";
import { primaryAllowsSupplement } from "./catalogPrimaryDecision.js";
import { randomUUID } from "node:crypto";

import platform from "../../src/config/platform.js";
import closestName from "../../src/services/searchClosestName.js";
import { checkOffers, checkSearch } from "./recallSellerProof.js";
import { createRecallBroker } from "./recallBroker.js";
import { applyLive, byRelevance, DEFER_OVERLAY, groupOf, verifyShortlist } from "./recallLive.js";
import discovery from "../../src/services/catalogDiscovery.js";
import shoplineSourceMod from "../../src/services/recallShopline.js";
import shoplineAttribution from "../../src/services/shoplineAttribution.js";
import shoplineLookupMod from "../../src/services/shoplineLiveLookup.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { ucpToNativeToolArgs } from "./ucpArgumentAdapter.js";
import { AGENT_ID_RE, CATALOG_RESULTS_FIELD, failureBehind, isOrdinaryMiss, OPTION_FIELDS, queryOnlySourcesAllowed, servedAgentIdOf, SERVE_SOURCE } from "./globalCatalogServeDoor.js";

export const RECALL_AGENTS_FLAG = "RECALL_SERVE_AGENT_IDS";
export const CONTRACT = "pivota.search_results.v1";
export const SERVED_TOOL = "search_catalog";
export const BUDGET_MS = 5000;
export const MAX_RESULTS = 40;
export const NOTE = "Verified prices and stock reflect a live store check. Unchecked links do not confirm availability or purchase eligibility. "
  + "Use only the buyer’s chosen option, never list order. A price_range appears only when every shown option was checked, and covers those in stock. Confirm price and stock at checkout. " + OPTION_FIELDS;
const OWN_FAILED_NOTE = "Our own catalog could not finish this search, so its products are missing here. Try the same search again shortly. ";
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
  return isObj(value) && Array.isArray(value.products) && value.success !== false && value.status !== "error"
    && value.ucp?.status !== "error";
}

// Only a search outage can be answered by the other sources. Validation, auth,
// policy and rate-limit refusals must still reach the caller unchanged.
function searchOutage(error) {
  const status = Number(error?.statusCode ?? error?.status ?? error?.http_status);
  if (status >= 400 && status < 500) return false;
  if (error?.name === "ToolValidationError" || error?.retriable === false) return false;
  if (error?.code) return ["CATALOG_SEARCH_TIMEOUT", "MERCHANT_UNAVAILABLE", "UPSTREAM_TIMEOUT", "UPSTREAM_UNAVAILABLE",
    "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"].includes(error.code);
  return status >= 500 || error?.name === "Error" || error?.name === "TimeoutError";
}

// The UCP shaper drops live marks and merchant URLs, converts money to minor units and omits some rows.
// Pair only the products it actually served with their original rows. Keep its public id and PDP fallback
// without treating the Pivota PDP host as the merchant or a price_range as a merchant read.
const UCP_PDP = Symbol("ucpPdp");
const LOOKUP = Symbol("lookupPage");
function ucpCard(product, searchRows) {
  const row = searchRows.get(product);
  return {
    ...row,
    product_id: product.id,
    title: product.title,
    image_url: product.media?.[0]?.url,
    [UCP_PDP]: httpsUrl(product.url),
  };
}

function httpsUrl(v) {
  const s = text(v, 2048);
  if (!s) return null;
  try {
    const u = new URL(s);
    return !u.username && !u.password && (u.protocol === "https:" || u.protocol === "http:") ? u.toString() : null;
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
    product_url: page || card[UCP_PDP] || null,
    image_url: httpsUrl(card.image_url) || httpsUrl(card.image),
  };
}

function linkOf(item, market) {
  const own = item.source === "own_index";
  const catalog = item.source === SERVE_SOURCE;
  const hasChoices = catalog && Array.isArray(item.catalog_variants);
  const unbound = hasChoices && !provenId(item);
  const parent = unbound && commonParent(item.catalog_variants.map(v => v?.product_url));
  return {
    ...baseResult(item),
    source: item.source,
    ...(own ? {
      // For a storefront read only. Never substitute this for the attributed link.
      ...(item[LOOKUP] ? { canonical_url: item[LOOKUP] } : {}),
      product_id: idText(item.product_id ?? item.id),
      merchant_id: idText(item.merchant_id),
      offer_id: idText(item.offer_id),
      variant_id: idText(item.variant_id ?? item.source_variant_id),
    } : {}),
    ...(catalog ? {
      ...(unbound ? { product_url: parent && parent === item.product_url ? httpsUrl(parent) : null }
        : { shcgid: item.shcgid, shclid: item.shclid }),
      catalog_variants: Array.isArray(item.catalog_variants)
        ? item.catalog_variants.filter(isObj).map(({ shopify_variant_id, title, product_url, shcgid, shclid }) =>
          ({ shopify_variant_id, title, product_url, shcgid, shclid }))
        : undefined,
    } : {}),
    price: null,
    price_as_of: null,
    availability: null,
    check: "not_checked",
    buy_status: "link_only",
    reasons: [!market ? "market_not_stated" : own ? "no_live_price" : "not_live_checked"],
  };
}

const { SHOPLINE_SCOPED, SHOPLINE_META, resolveShoplineAgentBinding } = shoplineSourceMod;
const { canonicalDestinationKey, hasOptionSelector, renderAttributedShoplineUrl } = shoplineAttribution;
const { authorizedShoplineRows, verifyShoplineCandidates } = shoplineLookupMod;

// A fixed source registry shared by both partner doors. Only these two internal projections
// see the per-call search promise. External sources receive query, market and abort signal;
// only the scoped SHOPLINE source receives the verified per-request agent context privately.
const NO_EXTRAS = Object.freeze([]);
const brokers = new WeakMap();
function brokerFor(extraSources, budgetMs, now) {
  const existing = brokers.get(extraSources);
  if (existing?.now === now && existing.budgetMs === budgetMs) return existing.broker;
  const broker = createRecallBroker({
    totalBudgetMs: budgetMs,
    sources: [
      { name: "own_index", kind: "stored", primary: true,
        search: async (_, { innerCall, searchRows }) => {
          const v = await innerCall;
          // Shopify's rows stand in for our own failed search: to this source that is still the failure.
          const failed = failureBehind(v);
          if (failed instanceof Error) throw failed;
          if (!isList(v)) return [];
          return v.products.filter(isObj).map((p) => {
            const card = searchRows ? ucpCard(p, searchRows) : p;
            const row = { ...card, [LOOKUP]: discovery.seedLookupPage(card),
              external: card.source === "external" || card.source_kind === "external" };
            if (!row[LOOKUP] && card.source === "external_seed" && card.platform === "external" && card.canonical_url) {
              delete row.merchant_domain;
              delete row.canonical_url;
            }
            return row;
          });
        } },
      { name: SERVE_SOURCE, kind: "query_only", timeoutMs: budgetMs,
        // This reads rows already attached to the primary answer. A refusal
        // belongs to the primary, never trip this shared source's breaker
        // because a different caller was denied or throttled.
        search: async (_, { innerCall }) => innerCall.then(v => v?.[CATALOG_RESULTS_FIELD], () => []) },
      ...extraSources.map((s) => {
        const scopedShopline = s.name === "shopline" && s[SHOPLINE_SCOPED] === true;
        return {
          ...s,
          enabled: typeof s.enabled === "function"
            ? (callArgs, ctx) => (scopedShopline ? s.enabled(callArgs, ctx?.shoplineContext) : s.enabled(callArgs))
            : undefined,
          search: typeof s.search === "function"
            ? (callArgs, ctx) => (scopedShopline ? s.search(callArgs, ctx?.shoplineContext) : s.search(callArgs))
            : null,
        };
      }),
    ],
    now,
  });
  brokers.set(extraSources, { broker, budgetMs, now });
  return broker;
}

// Current, unambiguous caller check applied ONLY to new Agent-scoped SHOPLINE grants.
// Unrelated legacy recall authentication semantics remain untouched.
function shoplineScopedAgentIdOf(ctx, { agentId, dialect }) {
  if (!agentId || !isObj(ctx)) return null;
  if (ctx.synthetic === true || ctx.auth_degraded === true || ctx.auth_replayed === true
      || ctx.ambiguous_credentials === true || ctx.dual_credentials === true) return null;
  if (ctx.auth_mode === "mcp_oauth" && dialect !== "mcp") return null;
  if (["configured_service_key", "emergency_fallback"].includes(ctx.introspect_auth_source)) return null;
  return agentId;
}

function renderShoplineRowAttribution(row, liveUrl) {
  const meta = row?.item?.[SHOPLINE_META];
  if (!meta?.scoped) return true;
  const domain = row.result.merchant_domain;
  const rawUrl = liveUrl || meta.raw_destination_url || row.result.product_url;
  const isMultiVariant = (meta.variant_ids?.length || 0) > 1
    || (Array.isArray(row.result.variants) && row.result.variants.length > 1);
  // Defense-in-depth: a multi-variant row must never render a top-level parent URL that silently
  // selects an option on the buyer's behalf. Never invent a URL or strip merchant parameters.
  if (isMultiVariant && hasOptionSelector(rawUrl)) return false;
  const attributed = renderAttributedShoplineUrl(domain, rawUrl, meta.agent_slug);
  if (!attributed) return false;
  row.result.product_url = attributed;
  if (Array.isArray(row.result.variants)) {
    const mapped = [];
    for (const v of row.result.variants) {
      if (v.product_url) {
        const vUrl = renderAttributedShoplineUrl(domain, v.product_url, meta.agent_slug);
        if (!vUrl) return false;
        mapped.push({ ...v, product_url: vUrl });
      } else {
        mapped.push({ ...v });
      }
    }
    if (isMultiVariant) {
      const counts = new Map();
      for (const v of mapped) {
        if (!v.product_url) continue;
        const key = canonicalDestinationKey(v.product_url);
        if (key) counts.set(key, (counts.get(key) || 0) + 1);
      }
      for (const v of mapped) {
        if (!v.product_url) continue;
        const key = canonicalDestinationKey(v.product_url);
        if (!key || (counts.get(key) || 0) > 1) delete v.product_url;
      }
    }
    row.result.variants = mapped;
  }
  return true;
}

const rankedOf = (rows) => rows.map(({ result }, i) => ({ rank: i + 1, ...result }));
const contractOf = (ranked, market, traceId) => ({
  contract: CONTRACT,
  trace_id: traceId,
  market: market || null,
  results: ranked,
  counts: {
    total: ranked.length,
    buyable: ranked.filter((r) => r.buy_status === "buyable").length,
    link_only: ranked.filter((r) => r.buy_status !== "buyable").length,
  },
});

function failAsBefore(failure) {
  if (failure instanceof Error) throw failure;
  return failure;
}

// Finish synchronously in the caller's continuation, after logging and the
// last await. Never expose the private grant metadata on the public results.
function finishRecall(prepared) {
  return prepared.deliver ? prepared.deliver() : prepared;
}

export async function serveRecall(options) {
  return finishRecall(await prepareRecall(options));
}

async function prepareRecall({ callInner, args, query, market, extraSources = NO_EXTRAS, log, agentId, readShoplineBinding,
  shoplineAgentId = agentId, searchRows, projection, requirePrimary = false, getSellerProof, shoplineLookup, budgetMs = BUDGET_MS, now = Date.now, newTraceId = randomUUID }) {
  const started = now();
  let inner, failure;
  const innerCall = Promise.resolve().then(callInner).then((v) => { inner = v; return v; });
  // If a producer deferred its live checks to this wrapper, its raw prices
  // cannot be used on paths that skipped verification. Check after settlement
  // as the handoff itself can arrive late. Propagate the original denial.
  const primaryOnly = () => ({ served: null, innerCall: innerCall.then(value => {
    if (failureBehind(value)) return standInAnswer(value);
    if (projection?.reader && isList(value)) {
      throw new PivotaCommerceError("CATALOG_SEARCH_TIMEOUT", { operation: "search_catalog", upstream_timeout: true });
    }
    return value;
  }) });
  // Observe a late denial on the original, independently bounded primary call.
  innerCall.catch((err) => { failure = err; });
  const ucp = Boolean(searchRows);
  // Our own search failed after the budget, and Shopify's rows were in by then: this contract's answer, from them alone.
  const standInAnswer = (value) => {
    try {
      const rows = byRelevance(value[CATALOG_RESULTS_FIELD].map((item, source_position) =>
        ({ item: { ...item, source_position }, result: linkOf(item, market) })), query);
      if (rows.length) return { ...contractOf(rankedOf(rows), market, newTraceId()), has_more: false, retriable: true, note: OWN_FAILED_NOTE + NOTE };
    } catch { /* the failure stands */ }
    return failAsBefore(failureBehind(value));
  };
  let recalled, selected, ranked, health, page, partial, behind;
  let moved = 0;
  try {
    if (args && !queryOnlySourcesAllowed(args, "mcp")) return { innerCall, served: null };
    const broker = brokerFor(extraSources, budgetMs, now);
    const shoplineContext = shoplineAgentId ? Object.freeze({ agentId: shoplineAgentId }) : null;
    recalled = await broker.recall({ query, market }, { innerCall, searchRows, args, shoplineContext });
    const status = recalled.sources[0]?.status;
    behind = failureBehind(inner);
    partial = Boolean(behind) || status !== "ok" || !(isList(inner) || isOrdinaryMiss(inner));
    // The broker deadline limits supplemental work. The primary still owns
    // its decision and transport deadline. Do not retry or serve other rows.
    if (status === "timeout") return primaryOnly();
    if (partial && !behind && (requirePrimary || !searchOutage(failure || inner?.error || inner))) {
      return { innerCall, served: null };
    }
    // Do not rank away the primary decision or run a live shortlist for
    // a locked, rejected or clarification-only discovery request.
    if (requirePrimary && !primaryAllowsSupplement(inner)) return { innerCall, served: null };
    // Late results cannot change the rows or pagination while the shortlist runs.
    page = partial ? {} : inner;

    const reader = projection?.reader;
    const finished = now();
    const items = partial ? recalled.items.filter((item) => item.source !== "own_index" && (behind || item.source !== SERVE_SOURCE))
      : recalled.items;
    const rows = byRelevance(items.map((item) => {
      const result = linkOf(item, market);
      // With no handoff the inner overlay is the only possible producer of live evidence.
      if (!reader && projection?.authenticated !== false && item.source === "own_index" && item.live_read) {
        broker.noteLiveCheck(item.source, applyLive(result, item, market, started, finished));
      }
      return { item, result };
    }), query);
    // Apply one explicit Lookup serving decision to every scoped SHOPLINE row,
    // including partial search paths (a primary outage must never bypass enabled Lookup).
    const [, shoplineChecked] = await Promise.all([
      partial ? Promise.resolve() : verifyShortlist(rows, { broker, market, now, deadline: started + budgetMs, reader }),
      verifyShoplineCandidates(rows, { agentId: shoplineAgentId, market, now, deadline: started + budgetMs,
        lookup: shoplineLookup, broker, readBinding: readShoplineBinding }),
    ]);
    const suppressedShopline = shoplineChecked.suppressed;
    const liveShoplineUrls = shoplineChecked.liveUrls;
    // Lookup, an unrelated live read, or the feed-only path may have outlived authorization.
    const survivingRows = authorizedShoplineRows(rows, readShoplineBinding, market, now)
      .filter((row) => !suppressedShopline.has(row) && renderShoplineRowAttribution(row, liveShoplineUrls.get(row)));
    // Stable sort preserves cross-source relevance within each group.
    const byGroup = (a, b) => groupOf(a) - groupOf(b);
    selected = survivingRows.slice().sort(byGroup).slice(0, MAX_RESULTS);
    if (getSellerProof) {
      moved = await checkSearch(selected, market, { getSellerProof, deadline: started + budgetMs, now });
      selected = authorizedShoplineRows(selected, readShoplineBinding, market, now);
      // Regroup only the selected page, preserving relevance within each group.
      if (moved) {
        const pageRows = new Set(selected);
        selected = survivingRows.filter((row) => pageRows.has(row)).sort(byGroup);
      }
    }
    ranked = rankedOf(selected);
    health = broker.health();
  } catch {
    return primaryOnly();
  }

  // If the last supplemental result expires, preserve the original primary failure.
  function emptyFailure() {
    if (failure?.code === "CATALOG_SEARCH_TIMEOUT") return { innerCall, served: null };
    if (behind) return { innerCall: innerCall.then(() => failAsBefore(behind)), served: null };
    return null;
  }
  const failed = !ranked.length && emptyFailure();
  if (failed) return failed;
  const traceId = newTraceId();
  const status = requirePrimary ? discovery.seedStatus(inner?.metadata)
    : inner?.metadata?.external_seed_query_timeout === true ? "timeout" : null;
  const served = {
    ...(requirePrimary && status ? { metadata: { external_seed_incomplete: true, external_seed_skip_reason:
      status === "timeout" ? "query_timeout" : status === "overloaded" ? "overloaded" : "source_unavailable" } } : {}),
    ...contractOf(ranked, market, traceId),
    has_more: ucp
      ? page.pagination?.has_next_page === true
      : page.has_more === true || page.pagination?.has_more === true,
    ...(behind ? { retriable: true } : {}),
    // Only UCP supplies an opaque continuation cursor and dialect warnings (e.g. an unapplied filter).
    ...(ucp && page.pagination ? { pagination: page.pagination } : {}),
    ...(ucp && page.messages ? { messages: page.messages } : {}),
    // What our own search asked or warned about still stands beside other sources' rows. Its reply does not: it was
    // written for its own page.
    ...(isObj(page.clarification) ? { clarification: page.clarification } : {}),
    ...(isObj(page.safety) ? { safety: page.safety } : {}),
    ...(!ranked.length && text(page.reply) ? { reply: page.reply } : {}),
    // Our own rows are only the brand's closest names (UCP carries this in `messages`, above).
    note: (page.note === closestName.CLOSEST_NAME_NOTE && ranked.length ? closestName.CLOSEST_NAME_NOTE + " " : "") + (
      behind ? OWN_FAILED_NOTE + NOTE
      : partial ? "Primary search unavailable. Results may be incomplete. " + NOTE
      : status === "timeout" ? "Some sources timed out. Results may be incomplete. " + NOTE
      : status ? "Some sources are unavailable. Results may be incomplete. " + NOTE : NOTE),
  };

  try {
    if (log && typeof log.info === "function") {
      const checks = {};
      for (const r of ranked) checks[r.check] = (checks[r.check] || 0) + 1;
      log.info({
        event: "recall_serve",
        trace_id: traceId,
        agent_id: agentId,
        sources: recalled.sources.map(({ name, status, returned, kept, ms }) => {
          const { calls, errors, timeouts, skipped_open, live_checks, live_passed } = health[name];
          return { name, status, returned, kept, ms, calls, errors, timeouts, skipped_open, live_checks, live_passed };
        }),
        checks,
        counts: served.counts,
        ...(getSellerProof ? { seller_proof_moved: moved } : {}),
        latency_ms: now() - started,
      }, "recall_serve");
    }
  } catch { /* a log failure never costs the answer */ }

  if (!selected.some(row => row.item?.[SHOPLINE_META]?.scoped)) return { innerCall, served };
  return {
    deliver() {
      const current = authorizedShoplineRows(selected, readShoplineBinding, market, now);
      if (current.length === selected.length) return { innerCall, served };
      const failed = !current.length && emptyFailure();
      if (failed) return failed;
      // Rebuild ranks and all counts without promoting any unverified off-page rows.
      return { innerCall, served: {
        ...served,
        ...contractOf(rankedOf(current), market, traceId),
        ...(!current.length && text(page.reply) ? { reply: page.reply } : {}),
      } };
    },
  };
}

/**
 * The door view (see the header). For every call it does not serve, it calls the inner surface and returns its answer
 * as it is; an inner failure is rethrown untouched.
 */
export function recallServeSurface(surface, { dialect = "mcp", log, invokeContext, isSynthetic, extraSources, getLiveReader, requirePrimary = false, getSellerProof, shoplineLookup, env = process.env, now = Date.now, newTraceId } = {}) {
  if (!surface || typeof surface.callTool !== "function") throw new Error("recallServeSurface requires a surface with callTool");
  function currentCaller() {
    const listed = recallAgentIds(env);
    if (!listed.size || isSynthetic?.() === true) return null;
    const ctx = invokeContext?.();
    const id = servedAgentIdOf(ctx);
    if (!id || !listed.has(id)) return null;
    return { id, mode: ctx.auth_mode, shoplineId: shoplineScopedAgentIdOf(ctx, { agentId: id, dialect }) };
  }
  const view = {};
  const descriptors = Object.getOwnPropertyDescriptors(surface);
  delete descriptors.callTool;
  delete descriptors.tools;
  Object.defineProperties(view, descriptors);
  Object.defineProperty(view, "tools", { enumerable: true, get: () => surface.tools });
  Object.defineProperty(view, "callTool", {
    enumerable: true,
    value: async function callTool(toolName, toolArgs, ...rest) {
      let caller;
      let proof;
      try {
        if (env?.RECALL_SELLER_PROOF === "on" && typeof getSellerProof === "function" && !platform.isSandbox(env)) proof = getSellerProof;
        if (toolName === SERVED_TOOL || (toolName === "get_offers" && proof)) {
          caller = currentCaller();
        }
      } catch {
        caller = null;
      }
      if (!caller) return surface.callTool(toolName, toolArgs, ...rest);
      const { id: agentId, shoplineId: shoplineAgentId } = caller;
      if (toolName === "get_offers") {
        const deadline = now() + BUDGET_MS;
        rest[1] = { ...rest[1],
          catalogSellerEligible: (id) => {
            const current = currentCaller();
            return id === agentId && current?.id === agentId && current.mode === caller.mode
              && env.RECALL_SELLER_PROOF === "on" && !platform.isSandbox(env) && now() < deadline;
          },
          checkSellerOffers: (offers, market, { requireDecision = false } = {}) =>
            checkOffers(offers, market, { getSellerProof: proof, deadline, now, requireDecision }) };
        return surface.callTool(toolName, toolArgs, ...rest);
      }
      let args = isObj(toolArgs) ? toolArgs : {};
      if (dialect === "ucp") {
        // The broker needs the flat query and market. Keep the original UCP envelope for validation,
        // filters, pagination and cache lookup. A malformed request stays entirely on the original path.
        try { args = ucpToNativeToolArgs({ id: SERVED_TOOL }, toolArgs); }
        catch { return surface.callTool(toolName, toolArgs, ...rest); }
      }
      if (!queryOnlySourcesAllowed(toolArgs, dialect)) return surface.callTool(toolName, toolArgs, ...rest);
      if (Number(args.page ?? 1) !== 1 || Number(args.offset ?? 0) !== 0 || args.cursor) {
        return surface.callTool(toolName, toolArgs, ...rest);
      }
      const searchRows = new WeakMap();
      const projection = { reader: null, authenticated: !getLiveReader };
      // The private loopback marker hands off the existing overlay budget exactly once. Without
      // a handoff (including older producers) this view never starts another round of reads.
      if (getLiveReader) {
        const eligible = /^[A-Za-z]{2}$/.test(args.market)
          && Object.keys(args).every((k) => ["query", "market", "page", "page_size"].includes(k));
        searchRows[DEFER_OVERLAY] = (allow) => {
          projection.authenticated = true;
          try { projection.reader = allow === true && eligible ? getLiveReader() : null; }
          catch { projection.reader = null; }
          return Boolean(projection.reader);
        };
      }
      rest[1] = { ...rest[1], searchRows };
      const callInner = () => surface.callTool(toolName, toolArgs, ...rest);
      // Keep this reader on the request, never on the cached broker. A changed
      // Lookup policy must not silently turn a verified search into feed-only delivery.
      const lookupEnabled = env.RECALL_SHOPLINE_LOOKUP_ENABLED === "on";
      const liveDispatch = env.RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED === "on";
      const fallbackEndpoint = env.RECALL_SHOPLINE_LOOKUP_ENDPOINT;
      // The Lookup client owns the timeout-link switch. A request can lose
      // permission at any boundary, but can never acquire it mid-flight.
      const permitsTimeoutLink = () => {
        try { return shoplineLookup?.allowTimeoutLink?.() === true; }
        catch { return false; }
      };
      let timeoutLinkAllowed = Boolean(shoplineAgentId) && permitsTimeoutLink();
      const readShoplineBinding = (market) => {
        const current = currentCaller();
        if (!shoplineAgentId || !current || current.shoplineId !== shoplineAgentId || current.mode !== caller.mode
            || (env.RECALL_SHOPLINE_LOOKUP_ENABLED === "on") !== lookupEnabled
            || (env.RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED === "on") !== liveDispatch) return null;
        const binding = resolveShoplineAgentBinding(env, shoplineAgentId, market);
        if (!binding?.lookup_endpoint && env.RECALL_SHOPLINE_LOOKUP_ENDPOINT !== fallbackEndpoint) return null;
        timeoutLinkAllowed = timeoutLinkAllowed && permitsTimeoutLink();
        return binding && { ...binding, timeoutLinkAllowed };
      };
      const { innerCall, served } = finishRecall(await prepareRecall({
        callInner, args, requirePrimary, searchRows: dialect === "ucp" ? searchRows : undefined, projection,
        query: typeof args.query === "string" ? args.query : "",
        market: typeof args.market === "string" && /^[A-Za-z]{2}$/.test(args.market) ? args.market.toUpperCase() : "",
        extraSources: Array.isArray(extraSources) ? extraSources : NO_EXTRAS,
        log,
        agentId,
        shoplineAgentId,
        readShoplineBinding,
        getSellerProof: proof,
        shoplineLookup,
        now,
        ...(newTraceId ? { newTraceId } : {}),
      }));
      // Keep explicit refusals and unrelated envelopes intact.
      return served || innerCall;
    },
  });
  return Object.freeze(view);
}
