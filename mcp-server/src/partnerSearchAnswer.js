// WHAT A PARTNER READS FROM `search_catalog` ON THE NATIVE `/mcp` DOOR.
//
// The search lane's own envelope is written for this gateway: lane names, stage counts, route health, the build that
// answered, a second copy of the ranked products. Until this view the door returned it whole. Measured in production
// on 2026-12-22: 3 products, about 12 KB of rows inside about 150 KB of answer; 20 products were ~157 KB.
//
// ALLOWLIST, not denylist, as publicReadProjection.js is for the public tier: a field the lane adds later is absent
// here until someone lists it. Product rows remain unchanged by default so existing partners keep every field they
// built against; callers enrolled in `PARTNER_SHORT_ANSWERS_AGENT_IDS` (`*`, `mcp_oauth`, or explicit `agent_id`s)
// receive compact allowlisted product rows (`partnerProductRow.js`) bounded below `ANSWER_MAX_CHARS` (50,000 chars).
//
// This must be the OUTERMOST view of the door. The views inside it (federatedDiscovery, recallServeDoor,
// commerceToolSurface) and the completion log line (toolCallOutcome describeUpstreamEnvelope) decide from the full
// envelope. The full envelope is still what `/agent/shop/v1/invoke` answers, which is where to look when debugging.
// `/ucp/mcp` and the public tier build their answers from allowlists of their own; `/commerce/mcp` builds cards.
import retailPrivacy from "../../src/services/retailInputPrivacy.js";
import discovery from "../../src/services/catalogDiscovery.js";
import zeroResult from "../../src/findProductsMulti/zeroResultFallthrough.js";
import { emptySearchReason, isDegradedSearch } from "./emptySearchReason.js";
import { partnerCatalogItem, partnerProductRow, withOptionNames } from "./partnerProductRow.js";

const SEARCH_TOOL = "search_catalog";

export const SHORT_ANSWERS_FLAG = "PARTNER_SHORT_ANSWERS_AGENT_IDS";
export const ANSWER_MAX_CHARS = 50_000;
export const CATALOG_OPTIONS = Object.freeze([5, 3, 2, 1]);
export const INGREDIENTS_NOTE =
  "The ingredients text comes from a shop's page and can be incomplete, old or for another option. Never tell a buyer that " +
  "something is not in a product because it is not named there. For an allergy, the label or the store's page decides.";
export const INGREDIENTS_LEFT_OUT =
  "The ingredients texts were left out to keep this answer short. Ask for fewer products (page_size) to get them.";

export const PARTNER_SEARCH_FIELDS = Object.freeze([
  // outcome
  "status", "success", "ok", "error", "error_code", "code", "message", "retriable",
  // the rows and how to page through them
  "products", "results", "total", "page", "page_size", "has_more", "next_cursor", "pagination", "counts",
  // how well the rows answer the request
  "has_good_match", "match_tier", "match_confidence", "filters_applied",
  // which contract and market the answer is for
  "contract", "trace_id", "market", "market_assumed",
  // text and questions for the buyer
  "reply", "assistant_text", "assistant_message", "clarification", "reason_codes", "follow_up_questions",
  "messages", "note", "safety",
  // rows other sources supplied, with their notes
  "shopify_catalog_results", "shopify_catalog_note", "affiliate_catalog_results", "affiliate_catalog_note",
]);

// Each one changes how a partner should read the answer: is it complete, may it be retried, how old are the prices,
// and were rows withheld because their currency is not the market's.
export const PARTNER_SEARCH_METADATA_FIELDS = Object.freeze([
  "discovery", "partial", "primary_recall_degraded", "degraded_reason", "failure_class", "request_id",
  "price_staleness", "serving_currency_guard",
]);

// Of the lane's decision record: whether a row is the product that was named, and whether to ask the buyer.
export const PARTNER_SEARCH_DECISION_FIELDS = Object.freeze(["catalog_match", "clarify_triggered"]);

// The one lock reason that is documented for partners (docs/agent-checkout/safety-kernel-contract.md, "The buyer
// market"). Every other value of `decision_lock_reason` names an internal lane or contract and is not sent.
export const UNPRICED_MARKET_REASON = "buyer_market_has_no_pricing_currency";

const SEED_SKIP_REASONS = Object.freeze({ timeout: "query_timeout", overloaded: "overloaded", unavailable: "source_unavailable" });

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

export function shouldUseShortRows(session, env = process.env) {
  const raw = String(env?.[SHORT_ANSWERS_FLAG] ?? "").trim();
  if (!raw) return false;
  const tokens = raw.split(",").map((id) => id.trim()).filter(Boolean);
  if (tokens.includes("*")) return true;
  if (session?.identity_source === "mcp_oauth" && tokens.includes("mcp_oauth")) return true;
  const agentId = typeof session?.agent_id === "string" ? session.agent_id.trim() : "";
  return Boolean(agentId && tokens.includes(agentId));
}

function marketOf(args, value) {
  const named = typeof args?.market === "string" ? args.market.trim().toUpperCase() : "";
  if (named) return /^[A-Z]{2}$/.test(named) ? named : null;
  const market = value?.market_assumed?.code ?? value?.market;
  return typeof market === "string" ? market : undefined;
}

function pick(source, fields) {
  const out = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field) && source[field] !== undefined && source[field] !== null) {
      out[field] = source[field];
    }
  }
  return out;
}

const { EMPTY_CLASSES, EMPTY_REASONS } = zeroResult;

// The lane's token, or its page when the beauty contract wrapped it: that wrapper writes its own name over the token
// (applyPivotBeautyContractToInvokeSearchResponse), and leaves `query_source`, which classifyEmptyResponse reads.
function isUnpricedMarket(value) {
  return value.metadata?.search_decision?.decision_lock_reason === UNPRICED_MARKET_REASON ||
    zeroResult.classifyEmptyResponse(value) === EMPTY_REASONS.MARKET_UNPRICED;
}

// The public tier's closed set (emptySearchReason.js), from what this door can see.
function partnerEmptyReason(value) {
  const metadata = isObj(value.metadata) ? value.metadata : {};
  const cause = zeroResult.classifyEmptyResponse(value);
  const ordinaryMiss = metadata.failure_class === "beauty_mainline_empty" && !value.error;
  const degraded = !isUnpricedMarket(value) && (
    (ordinaryMiss ? Boolean(discovery.seedStatus(metadata)) : isDegradedSearch(value)) ||
    metadata.primary_recall_degraded === true || metadata.partial === true || Boolean(metadata.degraded_reason) ||
    zeroResult.classifyEmptyReason(cause) === EMPTY_CLASSES.DEGRADED);
  // `no_match` is said by plainEmptyPage.js: the search named something and there is none.
  if (!degraded && metadata.search_decision?.final_decision !== "no_match" && (value.clarification || metadata.search_decision?.clarify_triggered === true ||
      [EMPTY_REASONS.CLARIFY, EMPTY_REASONS.POLICY_SAFE_EMPTY].includes(cause))) return undefined;
  const withheld = metadata.rows_withheld === true || metadata.serving_currency_guard?.dropped_count > 0 ||
    [EMPTY_REASONS.MARKET_UNPRICED, EMPTY_REASONS.SAFETY_FILTERED, EMPTY_REASONS.SERVING_REJECTED].includes(cause);
  return emptySearchReason({ degraded, withheld });
}

function partnerMetadata(metadata, unpricedMarket) {
  const out = pick(metadata, PARTNER_SEARCH_METADATA_FIELDS);
  const decision = isObj(metadata.search_decision) ? pick(metadata.search_decision, PARTNER_SEARCH_DECISION_FIELDS) : {};
  if (unpricedMarket) decision.decision_lock_reason = UNPRICED_MARKET_REASON;
  if (Object.keys(decision).length) out.search_decision = decision;
  // A partial index read may be recorded only in route_health, which is dropped. Say it in the words the UCP door uses.
  const seed = discovery.seedStatus(metadata);
  if (seed) {
    out.external_seed_incomplete = true;
    out.external_seed_skip_reason = SEED_SKIP_REASONS[seed];
  }
  return out;
}

const fitsCharBudget = (answer) => JSON.stringify(answer, null, 2).length <= ANSWER_MAX_CHARS;

function stripOptionalProductFields(row, { dropImage = false } = {}) {
  if (!isObj(row)) return row;
  const {
    description,
    recommendation_reason,
    active_ingredients,
    fit_attributes,
    category_path,
    other_seller_listings,
    option_names,
    ...rest
  } = row;
  // Keep a single primary link when both `destination_url` and `url` are present under tight budget.
  if (typeof rest.destination_url === "string" && rest.destination_url && typeof rest.url === "string" && rest.url) {
    delete rest.url;
  }
  if (dropImage) {
    delete rest.image_url;
  }
  return rest;
}

function mapEnvelopeNodes(node, fn) {
  if (!isObj(node)) return node;
  const updated = fn(node);
  if (isObj(updated.data)) {
    return { ...updated, data: mapEnvelopeNodes(updated.data, fn) };
  }
  return updated;
}

function getNodeAtDepth(root, depth) {
  let node = root;
  for (let i = 0; i < depth; i += 1) {
    if (!isObj(node?.data)) return null;
    node = node.data;
  }
  return isObj(node) ? node : null;
}

function replaceNodeAtDepth(root, depth, nextNode) {
  if (depth === 0) return nextNode;
  return { ...root, data: replaceNodeAtDepth(root.data, depth - 1, nextNode) };
}

function collectDataDepths(root) {
  const depths = [];
  let depth = 0;
  let node = root;
  while (isObj(node)) {
    depths.push(depth);
    node = node.data;
    depth += 1;
  }
  return depths;
}

function truncateListAtDepthToBudget(root, depth, listKey, flagKey, countKey, extraPatch = {}) {
  const target = getNodeAtDepth(root, depth);
  const list = target?.[listKey];
  if (!Array.isArray(list) || list.length === 0) return root;
  let low = 0;
  let high = list.length - 1;
  let best = replaceNodeAtDepth(root, depth, {
    ...target,
    [listKey]: [],
    [flagKey]: true,
    [countKey]: list.length,
    ...extraPatch,
  });
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = replaceNodeAtDepth(root, depth, {
      ...target,
      [listKey]: list.slice(0, mid),
      [flagKey]: true,
      [countKey]: list.length - mid,
      ...extraPatch,
    });
    if (fitsCharBudget(candidate)) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function truncateMirroredPrimaryListsToBudget(root) {
  if (!isObj(root) || !isObj(root.data)) return root;
  const topKey =
    Array.isArray(root.products) && root.products.length
      ? "products"
      : Array.isArray(root.results) && root.results.length
        ? "results"
        : null;
  const nestedKey =
    Array.isArray(root.data.products) && root.data.products.length
      ? "products"
      : Array.isArray(root.data.results) && root.data.results.length
        ? "results"
        : null;
  if (!topKey || !nestedKey) return root;

  const topList = root[topKey];
  const nestedList = root.data[nestedKey];
  const buildCandidate = (keep) => {
    const sliceNode = (node, key, list) => {
      if (keep >= list.length) return node;
      return {
        ...node,
        [key]: list.slice(0, keep),
        [`${key}_truncated`]: true,
        [`${key}_omitted_count`]: list.length - keep,
        has_more: true,
      };
    };
    return {
      ...sliceNode(root, topKey, topList),
      data: sliceNode(root.data, nestedKey, nestedList),
    };
  };

  let low = 0;
  let high = Math.max(topList.length, nestedList.length) - 1;
  let best = buildCandidate(0);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = buildCandidate(mid);
    if (fitsCharBudget(candidate)) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function buildSafeBudgetFallback(node, { includeNested = true } = {}) {
  if (!isObj(node)) return { envelope_truncated: true, omitted_for_size_budget: true };
  const safe = {};
  for (const key of [
    "status", "success", "ok", "error_code", "code", "retriable",
    "contract", "trace_id", "market", "total", "page", "page_size", "empty_reason",
  ]) {
    const val = node[key];
    if (typeof val === "boolean" || typeof val === "number" || (typeof val === "string" && val.length <= 256)) {
      safe[key] = val;
    }
  }
  if (Array.isArray(node.products)) {
    safe.products = [];
    if (node.products.length > 0) {
      safe.products_truncated = true;
      safe.products_omitted_count = node.products.length;
      safe.has_more = true;
    }
  } else if (Array.isArray(node.results)) {
    safe.results = [];
    if (node.results.length > 0) {
      safe.results_truncated = true;
      safe.results_omitted_count = node.results.length;
      safe.has_more = true;
    }
  }
  if (Array.isArray(node.shopify_catalog_results) && node.shopify_catalog_results.length > 0) {
    safe.shopify_catalog_results = [];
    safe.shopify_catalog_results_truncated = true;
    safe.shopify_catalog_results_omitted_count = node.shopify_catalog_results.length;
  }
  if (Array.isArray(node.affiliate_catalog_results) && node.affiliate_catalog_results.length > 0) {
    safe.affiliate_catalog_results = [];
    safe.affiliate_catalog_results_truncated = true;
    safe.affiliate_catalog_results_omitted_count = node.affiliate_catalog_results.length;
  }
  if (includeNested && isObj(node.data)) {
    safe.data = buildSafeBudgetFallback(node.data, { includeNested: false });
  }
  safe.envelope_truncated = true;
  safe.omitted_for_size_budget = true;
  return safe;
}

function hasListInEnvelope(root, pred) {
  let node = root;
  while (isObj(node)) {
    if (pred(node)) return true;
    node = node.data;
  }
  return false;
}

function withinCharBudget(answer) {
  let current = answer;
  if (hasListInEnvelope(current, (n) => Array.isArray(n.shopify_catalog_results) && n.shopify_catalog_results.length)) {
    for (const max of CATALOG_OPTIONS) {
      current = mapEnvelopeNodes(answer, (n) =>
        Array.isArray(n.shopify_catalog_results) && n.shopify_catalog_results.length
          ? { ...n, shopify_catalog_results: n.shopify_catalog_results.map((item) => partnerCatalogItem(item, max)) }
          : n,
      );
      if (fitsCharBudget(current)) return current;
    }
    current = mapEnvelopeNodes(current, (n) =>
      Array.isArray(n.shopify_catalog_results) && n.shopify_catalog_results.length
        ? {
            ...n,
            shopify_catalog_results: n.shopify_catalog_results.map((item) =>
              isObj(item) ? (({ image_url, ...rest }) => rest)(item) : item,
            ),
          }
        : n,
    );
    if (fitsCharBudget(current)) return current;
  }

  if (fitsCharBudget(current)) return current;

  for (const [listKey, noteKey] of [["products", "products_note"], ["results", "results_note"]]) {
    if (hasListInEnvelope(current, (n) => Array.isArray(n[listKey]) && n[listKey].some((row) => row?.ingredients))) {
      current = mapEnvelopeNodes(current, (n) =>
        Array.isArray(n[listKey]) && n[listKey].some((row) => row?.ingredients)
          ? {
              ...n,
              [listKey]: n[listKey].map((row) => (isObj(row) ? (({ ingredients, ...rest }) => rest)(row) : row)),
              [noteKey]: INGREDIENTS_LEFT_OUT,
            }
          : n,
      );
      if (fitsCharBudget(current)) return current;
    }
  }

  for (const listKey of ["products", "results"]) {
    if (hasListInEnvelope(current, (n) => Array.isArray(n[listKey]) && n[listKey].some((row) => Array.isArray(row?.variants)))) {
      current = mapEnvelopeNodes(current, (n) =>
        Array.isArray(n[listKey]) && n[listKey].some((row) => Array.isArray(row?.variants))
          ? {
              ...n,
              [listKey]: n[listKey].map((row) => (isObj(row) && Array.isArray(row.variants) ? withOptionNames(row) : row)),
            }
          : n,
      );
      if (fitsCharBudget(current)) return current;
    }
  }

  // Trim optional repeated metadata and duplicate URL fields before omitting any rows.
  if (hasListInEnvelope(current, (n) => (Array.isArray(n.products) && n.products.length) || (Array.isArray(n.results) && n.results.length))) {
    for (const dropImage of [false, true]) {
      current = mapEnvelopeNodes(current, (n) => {
        let next = n;
        for (const listKey of ["products", "results"]) {
          if (Array.isArray(next[listKey]) && next[listKey].length) {
            next = {
              ...next,
              [listKey]: next[listKey].map((row) => stripOptionalProductFields(row, { dropImage })),
            };
          }
        }
        return next;
      });
      if (fitsCharBudget(current)) return current;
    }
  }

  if (hasListInEnvelope(current, (n) => Array.isArray(n.affiliate_catalog_results) && n.affiliate_catalog_results.length)) {
    current = mapEnvelopeNodes(current, (n) =>
      Array.isArray(n.affiliate_catalog_results) && n.affiliate_catalog_results.length
        ? {
            ...n,
            affiliate_catalog_results: n.affiliate_catalog_results.map((item) =>
              isObj(item) ? (({ image_url, description, ...rest }) => rest)(item) : item,
            ),
          }
        : n,
    );
    if (fitsCharBudget(current)) return current;
  }

  // Trim bulky optional prose fields before omitting product/catalog rows.
  for (const proseField of ["assistant_text", "assistant_message", "reply", "messages", "follow_up_questions"]) {
    if (hasListInEnvelope(current, (n) => n[proseField] !== undefined)) {
      current = mapEnvelopeNodes(current, (n) => {
        if (n[proseField] === undefined) return n;
        const next = { ...n };
        delete next[proseField];
        return next;
      });
      if (fitsCharBudget(current)) return current;
    }
  }

  // If both top-level and nested `data` carry primary row lists, trim them in lockstep first.
  if (!fitsCharBudget(current)) {
    current = truncateMirroredPrimaryListsToBudget(current);
    if (fitsCharBudget(current)) return current;
  }

  // Final list bound across nested `data` (deepest first) and top-level lists.
  const depths = collectDataDepths(current).reverse();
  for (const depth of depths) {
    for (const [listKey, flagKey, countKey, extraPatch] of [
      ["affiliate_catalog_results", "affiliate_catalog_results_truncated", "affiliate_catalog_results_omitted_count", {}],
      ["shopify_catalog_results", "shopify_catalog_results_truncated", "shopify_catalog_results_omitted_count", {}],
      ["results", "results_truncated", "results_omitted_count", { has_more: true }],
      ["products", "products_truncated", "products_omitted_count", { has_more: true }],
    ]) {
      if (!fitsCharBudget(current)) {
        current = truncateListAtDepthToBudget(current, depth, listKey, flagKey, countKey, extraPatch);
        if (fitsCharBudget(current)) return current;
      }
    }
  }

  // Small safe fallback if non-row envelope fields alone still exceed ANSWER_MAX_CHARS.
  if (!fitsCharBudget(current)) {
    current = buildSafeBudgetFallback(answer);
  }

  return current;
}

function projectPartnerSearchAnswer(value, { args = null, session = null, shortRows = false } = {}) {
  if (!isObj(value)) return value;
  const market = shortRows ? marketOf(args, value) : undefined;
  const hasProducts = Array.isArray(value.products);
  const projectedProducts =
    shortRows && hasProducts
      ? value.products.map((row) => partnerProductRow(row, market ?? undefined))
      : null;
  const projectedResults =
    shortRows && !hasProducts && Array.isArray(value.results)
      ? value.results.map((row) => partnerProductRow(row, market ?? undefined))
      : null;
  const hasIngredients = Boolean(projectedProducts && projectedProducts.some((row) => row?.ingredients));
  const hasResultIngredients = Boolean(projectedResults && projectedResults.some((row) => row?.ingredients));

  const out = {};
  for (const field of PARTNER_SEARCH_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) continue;
    if (field === "products" && projectedProducts) {
      if (hasIngredients) out.products_note = INGREDIENTS_NOTE;
      out.products = projectedProducts;
    } else if (field === "results" && projectedResults) {
      if (hasResultIngredients) out.results_note = INGREDIENTS_NOTE;
      out.results = projectedResults;
    } else {
      out[field] = value[field];
    }
  }
  // The lane answers its rows twice, as `products` and as `results`. `results` alone (pivota.search_results.v1) stays.
  if (Array.isArray(out.products)) delete out.results;
  // Only when nothing at all was found: beside another source's rows, a reason would read as "no results".
  if (Array.isArray(out.products) && !out.products.length &&
      !out.shopify_catalog_results?.length && !out.affiliate_catalog_results?.length) {
    const reason = partnerEmptyReason(value);
    if (reason) out.empty_reason = reason;
  }
  // Present, if only empty, whenever the lane sent one: a caller that reads through it must not start throwing.
  if (isObj(value.metadata)) out.metadata = partnerMetadata(value.metadata, isUnpricedMarket(value));
  // A backend answer that nests its envelope keeps its rows, under the same rule, budgeted once on the full outer result.
  if (isObj(value.data)) out.data = projectPartnerSearchAnswer(value.data, { args, session, shortRows });
  return out;
}

/** The partner's copy of a native search answer. Never writes `value`, which may be shared. */
export function partnerSearchAnswer(value, options = {}) {
  if (!isObj(value)) return value;
  const out = projectPartnerSearchAnswer(value, options);
  return options?.shortRows ? withinCharBudget(out) : out;
}

/** `surface` with every `search_catalog` answer reduced to the partner's fields. Other tools and errors pass through. */
export function partnerSearchAnswerSurface(surface, { env = process.env } = {}) {
  return {
    get tools() {
      return surface.tools;
    },
    async [retailPrivacy.LOCAL_MODEL_SEARCH](args, session) {
      const value = await surface[retailPrivacy.LOCAL_MODEL_SEARCH]?.(args);
      return value && partnerSearchAnswer(value, { args, session, shortRows: shouldUseShortRows(session, env) });
    },
    async callTool(toolName, ...rest) {
      const value = await surface.callTool(toolName, ...rest);
      if (toolName !== SEARCH_TOOL) return value;
      const [args, session] = rest;
      const shortRows = shouldUseShortRows(session, env);
      return partnerSearchAnswer(value, { args, session, shortRows });
    },
  };
}
