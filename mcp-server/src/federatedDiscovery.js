// Outside both shared caches. A request is enrolled only by the verified
// identity available on this invocation. Host credentials never reach a source.
import { primaryAllowsSupplement, scopedVetoOutcome } from "./catalogPrimaryDecision.js";
import { AGENT_ID_RE, servedAgentIdOf, serveAgentIds } from "./globalCatalogServeDoor.js";
import { pageKeyOf } from "./recallBroker.js";
import { recallAgentIds } from "./recallServeDoor.js";
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { UCP_RESPONSE_VERSION } from "./ucpResponseShaper.js";
import { ucpToNativeToolArgs } from "./ucpArgumentAdapter.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { ToolValidationError } from "./toolValidationError.js";
import { admittedCandidates } from "../../src/services/federatedCatalogPolicy.js";
import { incompleteCatalog } from "./catalogOptionProof.js";
import { matchCatalogProducts } from "./federatedCatalogMatch.js";
import { searchStorefront } from "./federatedStorefront.js";
import affiliate from "../../src/services/recallAffiliate.js";
import discovery from "../../src/services/catalogDiscovery.js";
import searchQuery from "../../src/services/catalogSearchQuery.js";
import intent from "../../src/findProductsMulti/intent.js";
import platform from "../../src/config/platform.js";
import publicUrl from "../../src/services/publicUrlFetch.js";

const TOOL = "search_catalog";
const NOTE = "Additional matches are informational. Keep the original option link and attribution. Never choose by list order. Verify the exact option, availability and current price with the store before purchase. A referral is a link only.";
const obj = v => !!v && typeof v === "object" && !Array.isArray(v);
const fields = (v, allowed) => obj(v) && Object.keys(v).every(k => allowed.includes(k));
const reject = () => { throw new ToolValidationError("Use a product name and a supported market. For a store search supply one public store domain, without filters or pagination."); };

function enrollment({ env, invokeContext, isSynthetic, dialect }) {
  const ids = env.MCP_FEDERATED_DISCOVERY_AGENT_IDS;
  if (typeof ids !== "string" || !ids.trim() || ids.length > 8192 || platform.isSandbox(env)) return null;
  const ctx = invokeContext();
  if (!ctx) return null;
  const id = servedAgentIdOf(ctx);
  const listed = ids.split(",").some(s => s.trim() === (id || ctx.agent_id));
  if (!listed) return null;
  if (!id || !AGENT_ID_RE.test(id) || isSynthetic() || ctx.synthetic || ctx.auth_degraded || ctx.auth_replayed
    || (ctx.auth_mode === "mcp_oauth" && dialect !== "mcp")
    || ["configured_service_key", "emergency_fallback"].includes(ctx.introspect_auth_source)) return { blocked: true };
  // Two distinct credential channels retain only the authenticated legacy
  // stack. Never authorize a new source, mix identities or broaden a scope.
  if (ctx.ambiguous_credentials) return { blocked: true, legacy: ctx.dual_credentials === true && ctx.auth_mode === "api_key" };
  return { id, shopify: serveAgentIds(env).has(id), ranked: recallAgentIds(env).has(id) };
}

export function cleanText(raw) {
  if (typeof raw !== "string" || raw.length > searchQuery.MAX_QUERY_LENGTH) return null;
  const prepared = searchQuery.prepareShopifyQuery(raw);
  if (!prepared) return null;
  const { text, redactions } = prepared;
  if (redactions || searchQuery.hasSensitiveCatalogText(text) || !/\p{L}/u.test(text)
      || /[\p{C}?<>]|%[0-9a-f]{2}|(?:^|[^\d])\/|\/(?!\d)/iu.test(text) || !searchQuery.hasProductWords(text) || text !== raw.normalize("NFKC").trim().replace(/\s+/gu, " ")
      || /[\x00-\x1f\x7f\\@=]|https?:|www\.|\b[\w-]+\.[a-z]{2,}\b|\b(?:bearer|password|token|api[_ -]?key|secret|ship to|deliver to|my address)\b|[a-z0-9_-]{36,}/i.test(text)
      || /\b\d{1,6}\s+[\p{L} .'-]{1,40}\s+(?:st|street|rd|road|ave|avenue|drive|dr|ct|court|lane|ln|blvd)\b/iu.test(text)) return null;
  return text;
}

function domain(raw) {
  if (typeof raw !== "string" || raw.length > 253
    || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(raw)
    || /(?:^|\.)xn--/i.test(raw)) reject();
  try {
    const parsed = publicUrl.parsePublicHttpUrl("https://" + raw + "/");
    if (parsed.hostname === raw.toLowerCase()) return parsed.hostname;
  } catch { /* invalid or non-public */ }
  reject();
}

// Unsupported ordinary filters stay on the original primary. New scope
// arguments must never disappear into a broader search or an unfiltered reply.
function planOf(args, dialect, grant) {
  if (!obj(args)) return null;
  const ucp = dialect === "ucp";
  const shops = ucp ? args.catalog?.filters?.shops : undefined;
  const scoped = ucp ? shops !== undefined : Object.hasOwn(args, "store_domain") || Object.hasOwn(args, "brand");
  const skip = () => scoped ? reject() : null;
  let native, primaryArgs;
  if (ucp) {
    const c = args.catalog;
    if (!fields(args, ["catalog", "meta"]) || !fields(c, ["query", "context", "pagination", "filters"])
      || (c.context !== undefined && !fields(c.context, ["address_country", "currency"]))
      || (c.pagination !== undefined && !fields(c.pagination, ["limit"]))
      || (c.filters !== undefined && (!fields(c.filters, ["shops"]) || !Array.isArray(shops) || shops.length !== 1))) return skip();
    const { filters, ...catalog } = c;
    primaryArgs = { ...args, catalog };
    native = ucpToNativeToolArgs({ id: TOOL }, primaryArgs);
  } else {
    if (!fields(args, ["query", "market", "currency", "page_size", "page", "brand", "store_domain"])) return skip();
    const { brand, store_domain, ...base } = args;
    primaryArgs = base;
    native = base;
  }
  const market = native.market;
  const currency = marketCurrencyOf(market);
  if (!currency || (native.currency !== undefined && native.currency !== currency)
    || (native.page !== undefined && native.page !== 1)
    || (native.page_size !== undefined && (!Number.isInteger(native.page_size) || native.page_size < 1 || native.page_size > 50))) return skip();
  const query = cleanText(native.query);
  if (!query) return skip();
  const brand = !ucp && Object.hasOwn(args, "brand") ? cleanText(args.brand) : undefined;
  if (brand === null || (brand && brand.length > 80)) reject();
  const sellerHost = shops ? domain(shops[0]) : !ucp && Object.hasOwn(args, "store_domain") ? domain(args.store_domain) : undefined;
  const enriched = brand && !query.toLowerCase().startsWith(brand.toLowerCase() + " ") &&
    query.toLowerCase() !== brand.toLowerCase() ? cleanText(brand + " " + query) : query;
  if (!enriched || intent.parseBudgetToPriceConstraint(enriched, { requireMarker: intent.generalCatalogEnabled() })) return skip();
  if (scoped && !grant.shopify) reject();
  if (!discovery.productSearchText(query) || !discovery.productSearchText(enriched)) {
    // A valid store constraint must not turn an advice query into an
    // unscoped lookup or a validation failure. Ask for a literal title.
    return scoped ? { clarifyScope: true } : null;
  }
  return { query, enriched, sellerHost, market, currency, brand, scoped, primaryArgs,
    limit: Math.min(native.page_size || 10, 10) };
}

function searchTools(tools, grant, dialect) {
  if (!grant?.shopify) return tools;
  return tools.map(t => {
    if (t.name !== TOOL) return t;
    if (dialect === "ucp") return { ...t, description: t.description +
      " For a known Shopify store provide exactly one domain in catalog.filters.shops and a buyer country. See shopify_catalog_results for informational matches." };
    return { ...t, description: t.description +
      " Supply the buyer market. Include a known brand in the query for broad matching. Also check shopify_catalog_results and affiliate_catalog_results for matches. Verify the chosen variant and price separately.",
      inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties,
        store_domain: { type: "string", maxLength: 253, description: "Optional known Shopify store domain only. Requires market and query. Restricts matches to this store." },
        brand: { type: "string", maxLength: 80, description: "Strict verified product brand filter. Excludes unbranded listings even if the seller name matches. Requires market and query. Use only for first-page Shopify searches." },
      } } };
  });
}

function statusOf(error) {
  if (error?.code === "SHOPIFY_CATALOG_RATE_LIMITED") return "overloaded";
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "timeout";
  return "unavailable";
}

// Do not release an in-flight slot on a caller timeout while the underlying
// transport is still running. No queue, no second attempt, no cross-user data.
function sourceBudget(maxMs) {
  const buyers = new Set(), agents = new Map();
  return async function run(id, buyer, work) {
    // A direct caller without a verified buyer still consumes the agent
    // and surface quotas. It must not share a duplicate key with unrelated calls.
    const key = typeof buyer === "string" && buyer ? JSON.stringify([id, buyer]) : Symbol();
    if (buyers.size >= 8 || buyers.has(key) || (agents.get(id) || 0) >= 4) return { status: "overloaded" };
    buyers.add(key);
    agents.set(id, (agents.get(id) || 0) + 1);
    const control = new AbortController();
    const pending = Promise.resolve().then(() => work(control.signal))
      .catch(error => ({ status: statusOf(error) })).finally(() => {
        buyers.delete(key);
        const left = agents.get(id) - 1;
        if (left) agents.set(id, left); else agents.delete(id);
      });
    let timer;
    const late = new Promise(resolve => {
      timer = setTimeout(() => { resolve({ status: "timeout" }); control.abort(); }, maxMs);
    });
    try { return await Promise.race([pending, late]); } finally { clearTimeout(timer); }
  };
}

function isSuccessful(value) {
  return primaryAllowsSupplement(value) && (Array.isArray(value.products) ||
    (value.contract === "pivota.search_results.v1" && Array.isArray(value.results)));
}

function scopedAnswer(value, dialect) {
  if (value.contract === "pivota.search_results.v1") return {
    contract: value.contract, trace_id: value.trace_id, market: value.market, results: [], has_more: false,
    counts: { total: 0, buyable: 0, link_only: 0 }, note: NOTE,
  };
  return dialect === "ucp" ? { ucp: { version: UCP_RESPONSE_VERSION, status: "success" }, products: [] } : { success: true, products: [], has_more: false };
}

function withheldScope(value, dialect, primary) {
  const partial = primary !== "not_found";
  return { ...scopedAnswer(value, dialect), metadata: { discovery: {
    primary, sources: { supplemental: "withheld" }, partial, returned: 0,
    ...(partial ? { guidance: "Results are incomplete. Do not infer that the product is unavailable." } : {}),
  } } };
}

function scopedClarification(ucp) {
  const question = "Which product name or model should I look for at that store or brand?";
  return {
    ...(ucp ? { ucp: { version: UCP_RESPONSE_VERSION, status: "success" } } : { success: true }),
    products: [], has_more: false, clarification: { question },
    metadata: { search_decision: { final_decision: "clarify", clarify_triggered: true, decision_locked: true } },
  };
}

export function federatedCatalogSurface(legacy, {
  primary, rankedPrimary = primary, dialect = "mcp", invokeContext, isSynthetic, queryWithheld, queryWithBudget,
  search, storefront = searchStorefront, affiliateRead = affiliate.searchApprovedAffiliate,
  env = process.env, maxMs = 1100, log, beautyStorefrontFilter,
}) {
  const bounded = sourceBudget(maxMs);
  const grantOf = () => enrollment({ env, invokeContext, isSynthetic, dialect });
  return {
    get tools() { return searchTools(legacy.tools, grantOf(), dialect); },
    async callTool(name, args, session, ...rest) {
      if (name !== TOOL) return legacy.callTool(name, args, session, ...rest);
      const grant = grantOf();
      if (!grant) return legacy.callTool(name, args, session, ...rest);
      if (grant.blocked) {
        if (obj(args) && (Object.hasOwn(args, "brand") || Object.hasOwn(args, "store_domain")
            || args.catalog?.filters?.shops !== undefined)) reject();
        return (grant.legacy ? legacy : primary).callTool(name, args, session, ...rest);
      }
      if (dialect === "ucp") rest[0] = { ...rest[0], federatedSearch: true };
      const plan = planOf(args, dialect, grant);
      if (plan?.clarifyScope) return scopedClarification(dialect === "ucp");
      // A merchant-scoped query cannot request ranked live checks on unrelated stores.
      const base = grant.ranked && !plan?.scoped ? rankedPrimary : primary;
      if (!plan) return base.callTool(name, args, session, ...rest);
      const { query, enriched, sellerHost, market, currency, brand, limit, scoped } = plan;
      // Wait for the primary authorization and validation result. No speculative
      // third-party call can outrun a denial, even if the primary is slow.
      let value, timeout;
      try {
        value = await base.callTool(name, plan.primaryArgs, session, ...rest);
      } catch (error) {
        // The kernel throws for transport-level search failures. Normalize
        // only its typed read refusals, never remap arbitrary exceptions.
        const detail = error instanceof PivotaCommerceError && error.detail;
        if (scoped && ["find_products", "find_products_multi"].includes(detail?.operation) &&
            ["MERCHANT_UNAVAILABLE", "NO_MERCHANT_OFFER"].includes(error.code) &&
            [400, 404, 422].includes(detail.upstream_status)) {
          value = { success: false, products: [], upstream_status: detail.upstream_status,
            error_code: detail.upstream_code };
        } else {
          if (!(error instanceof PivotaCommerceError) || error.code !== "CATALOG_SEARCH_TIMEOUT"
            || error.detail?.upstream_timeout !== true || dialect === "ucp" || grant.ranked) throw error;
          timeout = error;
          value = { success: true, products: [], has_more: false };
        }
      }
      let scopedFilter, routeMissing = false;
      let primaryStatus = timeout ? "timeout" : discovery.seedStatus(value?.metadata) || "ok";
      if (!isSuccessful(value)) {
        if (!scoped) return value;
        const { reason, contract } = scopedVetoOutcome(value);
        const literal = reason === "store_empty" || reason === "store_rows";
        const enabled = discovery.generalCatalogEnabled();
        if (enabled && literal && beautyStorefrontFilter && (sellerHost || (brand && reason === "store_empty"))) {
          // A brand-only literal miss uses only the already approved global
          // catalog with exact brand matching. A store never falls through.
          scopedFilter = row => beautyStorefrontFilter(row.item, contract, query);
          if (reason === "store_empty") primaryStatus = "not_found";
        } else if (enabled && (reason === "product_miss" || reason === "route_missing")) {
          routeMissing = reason === "route_missing";
          primaryStatus = routeMissing ? "unavailable" : "not_found";
          if (beautyStorefrontFilter) scopedFilter = row => beautyStorefrontFilter(row.item, null, query, true);
        } else if (reason === "route_missing") {
          throw Object.assign(new ToolValidationError("The catalog route was unavailable. Results are incomplete.",
            "CATALOG_INCOMPLETE"), { retriable: false });
        } else if (reason === "CATALOG_RECALL_FAILED") {
          throw Object.assign(new ToolValidationError("The catalog could not retrieve products. Try again after a short delay.",
            reason), { retriable: true });
        } else if (reason === "not_found" || reason === "product_miss" || reason === "store_empty") {
          return { ...scopedAnswer(value, dialect), metadata: { discovery: {
            primary: "not_found", sources: {}, partial: false, returned: 0,
          } } };
        } else if (reason === "clarify" || reason === "store_rows") {
          return scopedClarification(dialect === "ucp");
        } else if (["INVALID_ARGUMENTS", "CATALOG_INCOMPLETE", "MARKET_NOT_SUPPORTED"].includes(reason)) {
          const message = reason === "MARKET_NOT_SUPPORTED" ? "The catalog does not serve this market."
            : reason === "INVALID_ARGUMENTS" ? "The catalog could not accept these search parameters."
            : "The catalog could not confirm a complete result. Do not retry automatically.";
          throw Object.assign(new ToolValidationError(message, reason), { retriable: false });
        } else throw new PivotaCommerceError(reason);
      }
      if (primaryStatus === "overloaded" || (primaryStatus === "unavailable" && !routeMissing)) {
        if (scoped) throw new PivotaCommerceError("CATALOG_BUSY");
        return value;
      }
      const shopify = grant.shopify && !queryWithheld();
      const affiliateGrants = env.RECALL_AFFILIATE_GRANTS_JSON;
      const affiliates = !scoped && affiliate.createAffiliateSource(queryWithBudget, env, () => grant.id)
        .enabled({ query, market });
      if (!shopify && !affiliates) {
        if (timeout) throw timeout;
        // A disclosure restriction cannot turn a valid search into an
        // argument error. Keep a broken route distinguishable from a miss.
        if (scoped && (routeMissing || primaryStatus === "not_found" || discovery.generalCatalogEnabled())) {
          return withheldScope(value, dialect, primaryStatus);
        }
        if (scoped) reject();
        return value;
      }

      const grantUnchanged = () => {
        if ((scopedFilter || routeMissing) && !discovery.generalCatalogEnabled()) return false;
        const live = grantOf();
        return live && live.id === grant.id && live.shopify === grant.shopify && live.ranked === grant.ranked
          && (!affiliates || (env.RECALL_SOURCE_AFFILIATE === "on"
            && affiliateGrants === env.RECALL_AFFILIATE_GRANTS_JSON));
      };
      const stillGranted = () => grantUnchanged() && (!shopify || !queryWithheld());
      const outcome = await bounded(grant.id, session?.user_ref || null, async signal => {
        if (!stillGranted()) return { status: "withheld" };
        const gate = { queryWithBudget, signal, market };
        if (sellerHost) {
          const permitted = await admittedCandidates([{ domains: [sellerHost], brands: [brand || null] }],
            { ...gate, preflight: true });
          if (!permitted.length) return { status: "withheld" };
        }
        if (!stillGranted()) return { status: "withheld" };
        const sourceStatus = {};
        const shop = async () => {
          if (!shopify) return [];
          const source = sellerHost ? "shopify_storefront" : "shopify_global_catalog";
          try {
            signal.throwIfAborted();
            const products = sellerHost
              ? await storefront({ query, sellerHost, market, currency, limit: 5, signal })
              : await search({ query: enriched, market, currency, limit: 10, signal, includeBrand: true, strictDiscovery: true });
            signal.throwIfAborted();
            // Apply the caller's page size only after filtering and seller
            // admission. Stay within the existing fetch and policy budgets.
            const candidates = discovery.generalCatalogEnabled() ? (sellerHost ? 5 : 10) : limit;
            const rows = matchCatalogProducts(products, { query, brand, market, currency, sellerHost, source, limit: candidates });
            sourceStatus[source] = rows[incompleteCatalog] || products[incompleteCatalog] ? "incomplete" : "ok";
            return scopedFilter ? rows.filter(scopedFilter) : rows;
          } catch (error) { sourceStatus[source] = statusOf(error); return []; }
        };
        const referral = async () => {
          if (!affiliates) return [];
          try {
            const rows = await affiliateRead({ query, market, currency, limit, signal, agentId: grant.id }, { queryWithBudget, env });
            sourceStatus.affiliate = "ok";
            return rows.map(item => ({ item, domains: [item.merchant_domain], brands: [item.brand] }));
          } catch (error) { sourceStatus.affiliate = statusOf(error); return []; }
        };
        const [shops, referrals] = await Promise.all([shop(), referral()]);
        const matched = await admittedCandidates([...shops, ...referrals], gate);
        return { status: "ok", sourceStatus, matched };
      });
      const authorized = grantUnchanged();
      if (!authorized || (shopify && queryWithheld())) {
        if (timeout) throw timeout;
        // A late disclosure veto discards every provider row. A revoked
        // agent or source still takes the stronger authorization refusal.
        if (scoped && authorized && discovery.generalCatalogEnabled()) {
          return withheldScope(value, dialect, primaryStatus);
        }
        if (scoped) reject();
        return value;
      }
      const sources = outcome.sourceStatus || { supplemental: outcome.status };
      const partial = !["ok", "not_found"].includes(primaryStatus) || Object.values(sources).some(s => s !== "ok");
      const shopItems = [], links = [], seen = new Set();
      const prior = new Set(scoped ? [] : (value.products || value.results).map(row =>
        pageKeyOf(row?.destination_url || row?.product_url || row?.url)).filter(Boolean));
      for (const { item } of outcome.matched || []) {
        // The group has one seller and handle. This internal key is never a public link.
        const key = item.product_url ? pageKeyOf(item.product_url)
          : pageKeyOf(item.catalog_variants?.[0]?.product_url?.split("?")[0]);
        // An existing generic page is not proof of an option. Preserve the provider's variant evidence.
        if (prior.has(key) && !item.catalog_variants?.length) continue;
        if (!key || seen.has(key) || seen.size >= limit) continue;
        seen.add(key);
        if (item.source === "affiliate") links.push(item);
        else shopItems.push(item);
      }
      if (timeout && !seen.size) throw timeout;
      const answer = scoped ? scopedAnswer(value, dialect) : value;
      const metadata = { ...answer.metadata, discovery: { primary: primaryStatus, sources, partial, returned: seen.size } };
      if (partial) metadata.discovery.guidance = "Results may be incomplete. Do not retry automatically or infer that a product is unavailable.";
      try { log?.info?.({ event: "federated_catalog_search", primary: primaryStatus, sources, partial, returned: seen.size }); } catch { /* no data */ }
      return { ...answer, metadata,
        ...(shopItems.length ? { shopify_catalog_results: shopItems, shopify_catalog_note: shopItems.some(i => i.related_format)
          ? NOTE + " Items marked related_format are alternative packs, refills or samples. Confirm the requested format separately."
          : NOTE } : {}),
        ...(links.length ? { affiliate_catalog_results: links, affiliate_catalog_note: NOTE } : {}) };
    },
  };
}
