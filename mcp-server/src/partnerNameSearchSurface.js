// Composable MCP surface wrapper for Step 4 name-only catalog search
// (merchpaz_architecture_review_2026_12_25.md §Step 4a & §Step 4b).
//
// Two default-empty allowlists, read per call from `env` (entries must match `agent_[0-9a-f]{8,64}`):
//   - `NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS` (Step 4a): for unscoped queries only, calls the inner
//     `search_catalog` first; ONLY when it returns a clean, complete empty response admitted by
//     `primaryAllowsSupplement(inner, { requireCompleteRead: true })` (no safety rules, search-quality
//     or pivot contracts, warnings, clarifications, assumed markets, locked decisions, strict-empty
//     verdicts, withheld rows, errors, nested 4xx/5xx statuses, incomplete recall, or third-party catalog rows),
//     runs `searchCatalogByName`.
//   - `NAME_SEARCH_PRIMARY_AGENT_IDS` (Step 4b): for unscoped queries only, answers `search_catalog`
//     directly via `searchCatalogByName` without invoking the inner search. Takes precedence if listed in both.
//
// Scoped searches (e.g. `store_domain`, `brand`, `merchant_id`, `category`, UCP `shops`, mismatched `currency`,
// natural-language budget constraints in `query`, or any unrecognised scope key) always stay on the wrapped
// surface in both modes.
// When both allowlists are empty (or the caller is unlisted / synthetic / calling another tool),
// this wrapper returns the inner surface's response object untouched (100% pass-through).
import privacy from "../../src/services/retailInputPrivacy.js";
import { prepareNameRecovery } from "./nameSearchRecovery.js";
import buyerMarket from "../../src/services/buyerMarket.js";
import catalogIntent from "../../src/findProductsMulti/intent.js";
import { primaryAllowsSupplement } from "./catalogPrimaryDecision.js";
import { AGENT_ID_RE, servedAgentIdOf } from "./globalCatalogServeDoor.js";

export const NAME_SEARCH_EMPTY_FALLBACK_FLAG = "NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS";
export const NAME_SEARCH_PRIMARY_FLAG = "NAME_SEARCH_PRIMARY_AGENT_IDS";
const SEARCH_TOOL = "search_catalog";
const WARN_EVENT = "partner_name_search_allowlist_ignored";
const UNSCOPED_SEARCH_KEYS = new Set([
  "query",
  "market",
  "currency",
  "page",
  "page_size",
  "price_min",
  "price_max",
  "in_stock_only",
]);
const QUESTION_FIELDS = ["clarification", "follow_up_questions", "reply", "assistant_text", "assistant_message", "reason_codes"];
const EMPTY = Object.freeze(new Set());

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const allowlistCache = new Map();
const warnedValues = new Set();

function parseAllowlist(flagName, env, warn) {
  const raw = env && typeof env[flagName] === "string" ? env[flagName] : "";
  if (!raw.trim()) return EMPTY;
  const cacheKey = `${flagName}\u0000${raw}`;
  const cached = allowlistCache.get(cacheKey);
  if (cached) return cached;
  const entries = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const ids = new Set(entries.filter((s) => AGENT_ID_RE.test(s)));
  const ignored = entries.filter((s) => !AGENT_ID_RE.test(s)).length;
  if (ignored > 0 && !warnedValues.has(cacheKey)) {
    if (warnedValues.size > 64) warnedValues.clear();
    warnedValues.add(cacheKey);
    try {
      if (typeof warn === "function") {
        warn({ event: WARN_EVENT, flag: flagName, ignored, kept: ids.size },
          `${flagName}: ${ignored} entr${ignored === 1 ? "y is" : "ies are"} not an agent id and ignored`);
      }
    } catch { /* logging must not affect serving */ }
  }
  const frozen = Object.freeze(ids);
  if (allowlistCache.size > 64) allowlistCache.clear();
  allowlistCache.set(cacheKey, frozen);
  return frozen;
}

/** Tests only: clear cached allowlists and warning deduplication. */
export function resetNameSearchAllowlistsForTest() {
  allowlistCache.clear();
  warnedValues.clear();
}

/** Determine the active mode ("primary" | "empty_fallback" | "off") for the current caller. */
export function nameSearchModeFor({ env = process.env, invokeContext, isSynthetic, warn } = {}) {
  if (typeof isSynthetic === "function" && isSynthetic() === true) return "off";
  const agentId = servedAgentIdOf(typeof invokeContext === "function" ? invokeContext() : invokeContext);
  if (!agentId) return "off";
  const primary = parseAllowlist(NAME_SEARCH_PRIMARY_FLAG, env, warn);
  if (primary.has(agentId)) return "primary";
  const fallback = parseAllowlist(NAME_SEARCH_EMPTY_FALLBACK_FLAG, env, warn);
  if (fallback.has(agentId)) return "empty_fallback";
  return "off";
}

function defaultSearchByNameLoader() {
  let cached = null;
  return async (params, deps) => {
    if (!cached) {
      const mod = await import("../../src/services/catalogNameSearch.js");
      cached = mod.searchCatalogByName || mod.default?.searchCatalogByName;
    }
    return cached(params, deps);
  };
}

// Only the enrolled name route opts in to the marked parser per call. The
// legacy first-number fallback treats ordinary counts and identifiers as
// spending caps. Leave the parser's global rollout and other callers alone.
// Preserve monetary scope even where the shared parser cannot produce a
// numeric price (e.g. Korean won, Japanese ten-thousands or a zero cap).
// This is a delegation check only. Never strip constraints or infer a price.
function hasBudgetScope(query) {
  if (query.length > 500) return true; // The shared parser would truncate the query.
  const text = query.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (text.length > 500) return true;
  if (catalogIntent.parseBudgetToPriceConstraint(text, { requireMarker: true })) return true;
  if (!/\p{Nd}/u.test(text)) return false;
  // Won may be followed by a particle. A syllable at the beginning of
  // a different word, such as 원형, is not a currency suffix.
  const won = /\d ?[천만억]? ?원(?=$|[^\p{Script=Hangul}]|이하|이상|미만|이내|까지|부터|대|선|짜리|정도|내|으로|에|만|보다|초과|전후)/u;
  // Korean bounds can omit 원. Require adjacency to the number or
  // magnitude, so a classifier or measurement (3개 이하, 20kg 미만)
  // keeps its own meaning.
  const wonBound = /\d ?[천만억]? ?(?:이하|이상|미만|이내|초과|까지|부터)/u;
  return won.test(text) || wonBound.test(text) || /\p{Sc}|\b(?:budget|price|priced|cost|spend|afford)\b|預算|预算|价格|價格|予算|価格|値段|예산|가격|비용/iu.test(text) ||
    /(?:^|[^a-z])(?:usd|sgd|gbp|eur|aud|cad|krw|jpy|cny|rmb|hkd|twd|nzd|chf)(?![a-z])/iu.test(text) ||
    /\d ?(?:[十百千萬万]? ?(?:円|元|塊|块)|台幣|臺幣|달러)/u.test(text) ||
    /(?:\bmax(?:imum)? |[<>]=? )\d+(?:[.,]\d+)?$/iu.test(text);
}

/**
 * Only unscoped, validly typed general searches may be answered or supplemented by `catalogNameSearch`.
 * Any store, merchant, brand, category, UCP filter, URL/site restriction, or mismatched currency stays on
 * the current surface so scope restrictions and schema validation are never dropped.
 */
export function isUnscopedSearchArgs(toolArgs, env = process.env) {
  if (!isObj(toolArgs)) return false;
  if (!Object.keys(toolArgs).every((k) => UNSCOPED_SEARCH_KEYS.has(k))) return false;
  if (typeof toolArgs.query !== "string" || !toolArgs.query.trim()) return false;
  if (/(?:^|\s)site:\S+|\bhttps?:\/\//i.test(toolArgs.query)) return false;
  if (hasBudgetScope(toolArgs.query)) return false;
  if (toolArgs.market !== undefined && (typeof toolArgs.market !== "string" || !toolArgs.market.trim())) return false;
  if (toolArgs.currency !== undefined) {
    const expectedCurrency = buyerMarket.resolveServingCurrency(toolArgs.market, env);
    if (
      typeof toolArgs.currency !== "string" ||
      !expectedCurrency ||
      toolArgs.currency.trim().toUpperCase() !== expectedCurrency
    ) {
      return false;
    }
  }
  if (toolArgs.page !== undefined && (!Number.isInteger(toolArgs.page) || toolArgs.page < 1)) return false;
  if (
    toolArgs.page_size !== undefined &&
    (!Number.isInteger(toolArgs.page_size) || toolArgs.page_size < 1 || toolArgs.page_size > 50)
  ) {
    return false;
  }
  if (
    toolArgs.price_min !== undefined &&
    (typeof toolArgs.price_min !== "number" || !Number.isFinite(toolArgs.price_min) || toolArgs.price_min < 0)
  ) {
    return false;
  }
  if (
    toolArgs.price_max !== undefined &&
    (typeof toolArgs.price_max !== "number" || !Number.isFinite(toolArgs.price_max) || toolArgs.price_max < 0)
  ) {
    return false;
  }
  if (toolArgs.price_min !== undefined && toolArgs.price_max !== undefined && toolArgs.price_max < toolArgs.price_min) {
    return false;
  }
  if (toolArgs.in_stock_only !== undefined && typeof toolArgs.in_stock_only !== "boolean") return false;
  return true;
}

function extractSearchParams(toolArgs) {
  const args = isObj(toolArgs) ? toolArgs : {};
  return {
    query: typeof args.query === "string" ? args.query : "",
    market: typeof args.market === "string" ? args.market : undefined,
    page: args.page,
    page_size: args.page_size,
    price_min: args.price_min,
    price_max: args.price_max,
    in_stock_only: args.in_stock_only,
    merchant_id: undefined,
  };
}

/**
 * Fallback is restricted to a genuinely clean, complete empty response admitted by the repository's
 * canonical `primaryAllowsSupplement(inner, { requireCompleteRead: true })` check plus explicit
 * withholding and nested HTTP status guards. Never override safety rules, search-quality or pivot
 * contracts, non-info messages (warnings/errors), clarifications, assumed markets, locked decisions,
 * strict-empty verdicts, withheld rows, errors, nested 4xx/5xx statuses, or incomplete recall.
 */
export function canFallbackOnEmpty(inner) {
  if (!isObj(inner) || !Array.isArray(inner.products) || inner.products.length > 0) return false;
  if (Array.isArray(inner.results) && inner.results.length > 0) return false;
  if (inner.shopify_catalog_results?.length > 0 || inner.affiliate_catalog_results?.length > 0) return false;
  if (inner.retriable === true || inner.degraded === true) return false;
  if (inner.empty_reason && inner.empty_reason !== "no_match") return false;
  if (!primaryAllowsSupplement(inner, { requireCompleteRead: true })) return false;

  const m = isObj(inner.metadata) ? inner.metadata : null;
  const containers = [
    inner,
    inner.data,
    m,
    m?.route_health,
    m?.proxy_search_fallback,
    m?.search_decision,
    m?.discovery,
  ];
  for (const f of containers) {
    if (!isObj(f)) continue;
    if (
      f.error ||
      f.error_code ||
      f.code ||
      f.isError === true ||
      f.success === false ||
      f.ok === false ||
      f.partial === true ||
      f.incomplete === true ||
      f.degraded === true ||
      f.primary_recall_degraded === true ||
      f.rows_withheld === true ||
      f.serving_currency_guard?.dropped_count > 0 ||
      f.contraindicated_product_filtered_count > 0 ||
      Boolean(f.decision_locked) ||
      Boolean(f.decision_lock_reason) ||
      Boolean(f.strict_empty) ||
      Boolean(f.strict_empty_triggered) ||
      Boolean(f.strict_empty_reason) ||
      Boolean(f.search_quality_contract) ||
      Boolean(f.semantic_contract) ||
      f.upstream_timeout === true ||
      f.upstream_degraded === true ||
      Boolean(f.upstream_error_code)
    ) {
      return false;
    }
    for (const st of [f.status, f.http_status, f.upstream_status, f.status_code, f.statusCode]) {
      if (st !== undefined && st !== null && st !== "" && /^\s*\d{3}\s*$/.test(String(st))) {
        const n = Number(st);
        if (!(n >= 200 && n < 300)) return false;
      }
    }
  }
  return true;
}

function withoutQuestionFields(value) {
  const out = { ...value };
  for (const field of QUESTION_FIELDS) delete out[field];
  return out;
}

function mergeFallbackAnswer(inner, fallback) {
  const base = withoutQuestionFields(inner);
  const innerMeta = isObj(inner.metadata) ? inner.metadata : {};
  const fbMeta = isObj(fallback?.metadata) ? fallback.metadata : {};
  const products = Array.isArray(fallback?.products) ? fallback.products : [];
  const degraded = fbMeta.primary_recall_degraded === true && products.length === 0;
  const searchDecision = {
    ...(isObj(innerMeta.search_decision) ? innerMeta.search_decision : {}),
    ...(isObj(fbMeta.search_decision) ? fbMeta.search_decision : {}),
    clarify_triggered: false,
    final_decision: products.length > 0
      ? "products_returned"
      : (fbMeta.search_decision?.decision_lock_reason ? fbMeta.search_decision.final_decision : "no_match"),
  };
  const out = {
    ...base,
    status: degraded ? "error" : "success",
    success: !degraded,
    products,
    ...(Array.isArray(base.results) ? { results: products } : {}),
    total: Number.isFinite(Number(fallback?.total)) ? Number(fallback.total) : products.length,
    page: Number.isFinite(Number(fallback?.page)) ? Number(fallback.page) : (Number(base.page) || 1),
    page_size: products.length,
    has_more: fallback?.has_more === true,
    metadata: {
      ...innerMeta,
      ...(degraded ? { primary_recall_degraded: true, degraded_reason: fbMeta.degraded_reason || "db_error" } : {}),
      ...(fbMeta.partial === true ? { partial: true } : {}),
      search_decision: searchDecision,
      name_search: {
        ...(isObj(fbMeta.name_search) ? fbMeta.name_search : { engine: "catalog_name_search_v1" }),
        mode: "empty_fallback",
      },
    },
  };
  if (products.length > 0) {
    delete out.empty_reason;
    delete out.error;
    delete out.error_code;
    delete out.retriable;
  } else {
    out.empty_reason = fallback?.empty_reason || (degraded ? "upstream_degraded" : "no_match");
    if (innerMeta.failure_class === "beauty_mainline_empty" && !degraded) {
      delete out.metadata.failure_class;
    }
  }
  return out;
}

function degradedPrimaryAnswer(page = 1) {
  return {
    status: "error",
    success: false,
    products: [],
    total: 0,
    page: Number.isFinite(Number(page)) && Number(page) > 0 ? Math.trunc(Number(page)) : 1,
    page_size: 0,
    has_more: false,
    empty_reason: "upstream_degraded",
    metadata: {
      primary_recall_degraded: true,
      degraded_reason: "name_search_error",
      name_search: { engine: "catalog_name_search_v1", mode: "primary", reason: "name_search_error" },
    },
  };
}

/**
 * Wrap an MCP tool surface with default-off Step 4 name-search routing.
 *
 * @param {object} surface  MCP tool surface ({ tools, callTool, ... })
 * @param {{ env?: object|(() => object), invokeContext?: () => object, isSynthetic?: () => boolean,
 *           searchByName?: (params: object, deps?: object) => Promise<object>, translateCatalogIntent?: Function, semanticCatalogCandidates?: Function, catalogProductEvidence?: Function, nameRecovery?: object, log?: object }} [options]
 */
export function partnerNameSearchSurface(surface, { env, invokeContext, isSynthetic, searchByName, translateCatalogIntent, semanticCatalogCandidates, catalogProductEvidence, nameRecovery, log } = {}) {
  if (!surface || typeof surface.callTool !== "function") {
    throw new Error("partnerNameSearchSurface requires a surface with callTool");
  }
  const envOf = () => (typeof env === "function" ? env() : env) || process.env;
  const runSearch = typeof searchByName === "function" ? searchByName : defaultSearchByNameLoader();
  const warn = (fields, msg) => {
    try { if (log && typeof log.warn === "function") log.warn(fields, msg); } catch { /* ignore */ }
  };

  // A process-supplied local translator is available only on the primary
  // path without a recovery ticket. Tool arguments cannot install one.
  const runPrimary = typeof translateCatalogIntent === "function" || typeof semanticCatalogCandidates === "function" || typeof catalogProductEvidence === "function"
    ? params => runSearch(params, { translateCatalogIntent, semanticCatalogCandidates, catalogProductEvidence }) : runSearch;

  // Called only for a withheld native model/local shopping query. Recheck scope here
  // because the remote adapter serves other tools and caller classes.
  const localOnly = async (toolArgs) => {
    const currentEnv = envOf();
    if (nameSearchModeFor({ env: currentEnv, invokeContext, isSynthetic, warn }) !== "primary") return null;
    const model = privacy.localCatalogQuery(toolArgs?.query);
    let screened = null;
    if (model) {
      screened = { ...toolArgs, query: model.query };
    } else if (typeof catalogProductEvidence === "function") {
      const reviewed = privacy.localReviewedCatalogQuery(toolArgs?.query);
      if (!reviewed) return null;
      if (/(?:^|\s)site:\S+|\bhttps?:\/\//i.test(toolArgs.query) || hasBudgetScope(toolArgs.query)) return null;
      screened = { ...toolArgs, query: "catalog item" };
    } else {
      return null;
    }
    if (privacy.privateRetailArgs(SEARCH_TOOL, screened) || !isUnscopedSearchArgs(screened, currentEnv)) return null;
    try {
      // The direct reader independently rechecks the full query. No
      // wrapper fallback or recovery, even on errors or empty results.
      const value = await runPrimary(extractSearchParams(toolArgs));
      if (!isObj(value) || !Array.isArray(value.products) ||
          value.metadata?.name_search?.reason === "query_sensitive") return null;
      return value;
    } catch {
      return null;
    }
  };
  const view = {};
  const descriptors = Object.getOwnPropertyDescriptors(surface);
  delete descriptors.callTool;
  delete descriptors[privacy.LOCAL_MODEL_SEARCH];
  delete descriptors.tools;
  Object.defineProperties(view, descriptors);
  Object.defineProperty(view, privacy.LOCAL_MODEL_SEARCH, { value: localOnly });
  Object.defineProperty(view, "tools", {
    enumerable: true,
    get() { return surface.tools; },
  });
  Object.defineProperty(view, "callTool", {
    enumerable: true,
    value: async function callTool(toolName, toolArgs, ...rest) {
      if (toolName !== SEARCH_TOOL) return surface.callTool(toolName, toolArgs, ...rest);
      const currentEnv = envOf();
      const mode = nameSearchModeFor({ env: currentEnv, invokeContext, isSynthetic, warn });
      if (mode === "off") return surface.callTool(toolName, toolArgs, ...rest);
      // Name-primary reads bypass the wrapped commerce surface. Never
      // forward mixed/private fields to it, the SQL reader or recovery.
      if (privacy.privateRetailArgs(toolName, toolArgs)) {
        const local = await localOnly(toolArgs);
        if (local) return local;
        return { status: "error", success: false, products: [], total: 0, has_more: false,
          empty_reason: "invalid_request", message: "Provide a product description without personal or trip details." };
      }
      if (!isUnscopedSearchArgs(toolArgs, currentEnv)) return surface.callTool(toolName, toolArgs, ...rest);

      const params = extractSearchParams(toolArgs);
      if (mode === "primary") {
        try {
          const recovery = prepareNameRecovery(nameRecovery, { toolArgs, params, envOf, invokeContext, isSynthetic });
          const primary = recovery ? await runSearch(recovery.params, recovery.deps) : await runPrimary(params);
          const answer = recovery ? await recovery.finish(primary) : primary;
          if (!isObj(answer)) return degradedPrimaryAnswer(params.page);
          return {
            ...answer,
            metadata: {
              ...(isObj(answer.metadata) ? answer.metadata : {}),
              name_search: {
                ...(isObj(answer.metadata?.name_search) ? answer.metadata.name_search : { engine: "catalog_name_search_v1" }),
                mode: "primary",
              },
            },
          };
        } catch {
          return degradedPrimaryAnswer(params.page);
        }
      }

      // Step 4a: empty_fallback — only run name search on a successful unscoped empty response.
      const inner = await surface.callTool(toolName, toolArgs, ...rest);
      if (!canFallbackOnEmpty(inner)) return inner;
      try {
        const fallback = await runSearch(params);
        if (!isObj(fallback)) return inner;
        if (
          (!Array.isArray(fallback.products) || fallback.products.length === 0) &&
          (fallback.status === "error" || fallback.success === false || fallback.metadata?.primary_recall_degraded === true)
        ) {
          return inner;
        }
        return mergeFallbackAnswer(inner, fallback);
      } catch {
        return inner;
      }
    },
  });
  return Object.freeze(view);
}
