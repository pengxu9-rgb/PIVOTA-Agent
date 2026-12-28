// Default-off MCP tool-list compaction wrapper (`PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS`).
//
// Enrollment (read per call from `env`; invalid entries ignored with one warning per distinct value):
//   - `*`                              : enroll non-synthetic, non-degraded callers.
//   - `mcp_oauth`                      : enroll callers authenticated via verified `mcp_oauth`.
//   - `agent_[0-9a-f]{8,64}` (CSV)     : enroll callers matching verified `servedAgentIdOf(invokeContext())`.
//
// Synthetic calls (`isSynthetic() === true` or `invokeContext().synthetic === true`) and degraded auth
// (`invokeContext().auth_degraded === true`) stay off. Unverified headers/body/session agent IDs are never read.
//
// When enrolled:
//   - Filters out always-disabled legacy `create_payment_link` from `tools` (and fails closed with
//     `ToolValidationError` if called directly).
//   - Produces a deterministic compact copy of each remaining tool's `description` and top-level
//     property `description`s without mutating the shared tool objects and without changing tool `name`,
//     `annotations`, `inputSchema.type`, `required`, property names, types, patterns, or `enum`s.
//
// When off / unenrolled: `surface.tools` returns the inner `surface.tools` array untouched and `callTool`
// delegates straight through.

import { AGENT_ID_RE, servedAgentIdOf } from "./globalCatalogServeDoor.js";
import { ToolValidationError } from "./toolValidationError.js";

export const SLIM_TOOL_SURFACE_FLAG = "PARTNER_SLIM_TOOL_SURFACE_AGENT_IDS";
export const DISABLED_PAYMENT_LINK_TOOL = "create_payment_link";

const WARN_EVENT = "partner_slim_tool_surface_allowlist_ignored";
const DEFAULT_TOOL_DESC_MAX_CHARS = 240;
const DEFAULT_PROP_DESC_MAX_CHARS = 120;
const EMPTY_POLICY = Object.freeze({ wildcard: false, mcpOauth: false, agentIds: Object.freeze(new Set()) });

const COMPACT_TOOL_DESCRIPTIONS = Object.freeze({
  search_catalog: "Search Pivota's merchant catalog by product name, brand, or filters. Read-only.",
  get_product: "Get product detail (merchant_id + product_id). Pass include:['decision'] for Pivota Insights. Read-only.",
  get_alternatives: "Find alternatives, related items, or dupes (relation:'dupe' or include_dupes:true). Read-only.",
  get_offers: "Compare cross-merchant offers and best_offer. Check merchant_price_verified, stock_verified, cart_prefilled, price_stale, and price_as_of before quoting; treat null as unverified. Read-only.",
  recommend_products: "Recommend beauty products (skincare, makeup, fragrance) for a natural-language need. Check metadata.confidence_basis and lane_confidence (null means unmeasured, except price_max violations downgrade to low). Makeup/fragrance items are never catalog_rebound. Use search_catalog for named products or exact shades. Read-only; attribute reasoning to Pivota.",
  get_intel: "Get reviewed Pivota Insights decision intel (why it stands out, fit, evidence). Attribute to Pivota. Read-only.",
  create_checkout_session: "Open checkout and return a server-locked quote (total is authoritative). Requires sign-in, idempotency_key, and items with product_id. Buyer email required unless attested; shipping_address must be complete if provided.",
  update_checkout_session: "Re-quote an existing checkout session. Requires sign-in, idempotency_key, and the COMPLETE quote (replaces snapshot; omitted fields are dropped).",
  get_checkout_session: "Read a checkout session (locked quote) you own. Read-only.",
  complete_checkout_session: "Complete checkout with delegated payment_authorization bound to session total; charges once. Requires sign-in and idempotency_key. Surface requires_action verbatim; never fabricate URLs or statuses.",
  cancel_checkout_session: "Cancel a checkout session or unpaid order you own. Requires sign-in and idempotency_key.",
  get_order: "Track an order you own. For returns, refunds, exchanges, or issues, check after_sales (handled by the selling store; Pivota cannot request them). Read-only.",
});

const COMPACT_PROP_DESCRIPTIONS = Object.freeze({
  idempotency_key: "Unique key (8+ printable ASCII chars); replays return the original result.",
  shipping_address: "Optional; if set, requires name (or recipient_name), address_line1, city, postal_code, country.",
  market: "ISO 3166-1 alpha-2 buyer country (e.g. US, SG). Omit for US default (market_assumed).",
  product_group_id: "Prefer product_id. Accepts sig_ + 32 hex chars only; ignored if product_id is set.",
  payment_authorization: "Delegated payment token / AP2 mandate verified against session total.",
  constraints: "Hard constraints object (up to 8). Numeric price_max/max_price/budget enforces price checks; prose budgets are hints.",
  session_id: "Checkout session (locked quote) id.",
  product_ref: "Optional canonical ref (sig_… or url).",
  pivota_signature_id: "Optional Pivota signature id (sig_…).",
  need: "Buyer's need in plain words (not a product name).",
  language: "Query and response language (default EN).",
  limit: "Maximum items to return.",
  include: "Optional add-ons; 'decision' attaches Pivota Insights.",
  include_dupes: "Include cheaper similar dupes (default false).",
  max_price_ratio: "Cap candidate/anchor price ratio (e.g. 1.0 = equal or cheaper).",
  variant_id: "Seller listing variant id from offer variants.",
  store_domain: "Optional known Shopify store domain (requires market and query).",
  brand: "Strict verified brand filter (requires market and query).",
});

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const policyCache = new Map();
const warnedValues = new Set();

function parsePolicy(env, warn) {
  const raw = env && typeof env[SLIM_TOOL_SURFACE_FLAG] === "string" ? env[SLIM_TOOL_SURFACE_FLAG] : "";
  if (!raw.trim()) return EMPTY_POLICY;
  const cached = policyCache.get(raw);
  if (cached) return cached;
  const entries = raw.split(",").map((s) => s.trim()).filter(Boolean);
  let wildcard = false;
  let mcpOauth = false;
  const agentIds = new Set();
  let ignored = 0;
  for (const entry of entries) {
    if (entry === "*") wildcard = true;
    else if (entry === "mcp_oauth") mcpOauth = true;
    else if (AGENT_ID_RE.test(entry)) agentIds.add(entry);
    else ignored += 1;
  }
  if (ignored > 0 && !warnedValues.has(raw)) {
    if (warnedValues.size > 64) warnedValues.clear();
    warnedValues.add(raw);
    try {
      if (typeof warn === "function") {
        warn(
          { event: WARN_EVENT, flag: SLIM_TOOL_SURFACE_FLAG, ignored, kept: agentIds.size + (wildcard ? 1 : 0) + (mcpOauth ? 1 : 0) },
          `${SLIM_TOOL_SURFACE_FLAG}: ${ignored} entr${ignored === 1 ? "y is" : "ies are"} invalid and ignored`,
        );
      }
    } catch { /* logging must not affect serving */ }
  }
  const frozen = Object.freeze({ wildcard, mcpOauth, agentIds: Object.freeze(agentIds) });
  if (policyCache.size > 64) policyCache.clear();
  policyCache.set(raw, frozen);
  return frozen;
}

/** Tests only: clear cached enrollment policies and warning deduplication. */
export function resetSlimToolSurfaceAllowlistsForTest() {
  policyCache.clear();
  warnedValues.clear();
}

/** Determine whether the slim tool surface is active for the current caller. */
export function slimToolSurfaceEnabled({ env = process.env, invokeContext, sessionContext, isSynthetic, warn } = {}) {
  const policy = parsePolicy(env, warn);
  if (!policy.wildcard && !policy.mcpOauth && policy.agentIds.size === 0) return false;
  if (typeof isSynthetic === "function" && isSynthetic() === true) return false;
  const ctx = typeof invokeContext === "function" ? invokeContext() : invokeContext;
  if (
    isObj(ctx) &&
    (ctx.synthetic === true ||
      ctx.auth_degraded === true ||
      ctx.auth_replayed === true ||
      ctx.ambiguous_credentials === true)
  ) {
    return false;
  }
  if (policy.wildcard) return true;
  if (policy.mcpOauth) {
    const isOauth = isObj(ctx)
      ? ctx.auth_mode === "mcp_oauth"
      : (isObj(sessionContext) && sessionContext.identity_source === "mcp_oauth");
    if (isOauth) return true;
  }
  if (policy.agentIds.size > 0) {
    const agentId = servedAgentIdOf(ctx);
    if (agentId && policy.agentIds.has(agentId)) return true;
  }
  return false;
}

function normalizeWhitespace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function compactProse(text, maxChars) {
  const clean = normalizeWhitespace(text);
  if (clean.length <= maxChars) return clean;
  const sentences = clean.match(/[^.!?]+(?:[.!?]+|$)/g) || [clean];
  let out = "";
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    const candidate = out ? `${out} ${sentence}` : sentence;
    if (candidate.length <= maxChars) {
      out = candidate;
      continue;
    }
    if (out) return out;
    const slice = sentence.slice(0, Math.max(1, maxChars - 1));
    const boundary = slice.lastIndexOf(" ");
    return `${(boundary >= Math.floor(maxChars * 0.6) ? slice.slice(0, boundary) : slice).trimEnd()}…`;
  }
  return out || clean.slice(0, maxChars);
}

function compactToolDescription(toolName, rawDesc) {
  if (typeof rawDesc !== "string") return rawDesc;
  const clean = normalizeWhitespace(rawDesc);
  const curated = COMPACT_TOOL_DESCRIPTIONS[toolName];
  if (!curated) return compactProse(clean, DEFAULT_TOOL_DESC_MAX_CHARS);
  const extras = [];
  if (toolName === "search_catalog" && clean.includes("shopify_catalog_results")) {
    extras.push("Check shopify_catalog_results and affiliate_catalog_results for supplemental matches.");
  }
  if (toolName === "get_offers") {
    if (clean.includes("variant_id")) extras.push("Pass variant_id to filter to one seller option.");
    if (clean.includes("live_read")) extras.push("With market, live_read flags verified/currency_mismatch/variant_gone.");
    if (clean.includes("gtin")) extras.push("Supports gtin, product_url, or product lookup when product_id is omitted.");
  }
  if (toolName === "recommend_products" && clean.includes("explicit ingredient exclusion")) {
    extras.push("For ingredient exclusions, pass constraints.avoid (requires reviewed US formula evidence).");
  }
  const combined = extras.length ? `${curated} ${extras.join(" ")}` : curated;
  return combined.length < clean.length ? combined : clean;
}

function compactPropDescription(toolName, propName, rawDesc) {
  if (typeof rawDesc !== "string") return rawDesc;
  const clean = normalizeWhitespace(rawDesc);
  if (toolName === "recommend_products" && propName === "constraints" && clean.includes("explicit ingredient exclusion")) {
    return "Optional constraints (up to 8). Numeric price_max checks price; avoid[] requires reviewed US formula evidence.";
  }
  const curated = COMPACT_PROP_DESCRIPTIONS[propName];
  if (curated) return curated.length < clean.length ? curated : clean;
  return compactProse(clean, DEFAULT_PROP_DESC_MAX_CHARS);
}

/**
 * Return a compact copy of a single MCP tool definition without mutating the input
 * or changing `name`, `annotations`, `inputSchema.type`, `required`, property names,
 * types, patterns, or `enum`s.
 */
export function slimToolDefinition(tool) {
  if (!isObj(tool)) return tool;
  const nextDesc = compactToolDescription(tool.name, tool.description);
  const schema = isObj(tool.inputSchema) ? tool.inputSchema : null;
  const props = schema && isObj(schema.properties) ? schema.properties : null;

  let nextSchema = tool.inputSchema;
  let propsChanged = false;
  if (props) {
    const nextProps = {};
    for (const [propName, propSchema] of Object.entries(props)) {
      if (!isObj(propSchema) || typeof propSchema.description !== "string") {
        nextProps[propName] = propSchema;
        continue;
      }
      const slimPropDesc = compactPropDescription(tool.name, propName, propSchema.description);
      if (slimPropDesc !== propSchema.description) {
        nextProps[propName] = { ...propSchema, description: slimPropDesc };
        propsChanged = true;
      } else {
        nextProps[propName] = propSchema;
      }
    }
    if (propsChanged) nextSchema = { ...schema, properties: nextProps };
  }

  if (nextDesc === tool.description && !propsChanged) return tool;
  return {
    ...tool,
    ...(typeof nextDesc === "string" ? { description: nextDesc } : {}),
    ...(schema ? { inputSchema: nextSchema } : {}),
  };
}

/**
 * Wrap an MCP tool surface with default-off slim tool definitions and legacy
 * `create_payment_link` removal.
 *
 * @param {object} surface  MCP tool surface ({ tools, callTool, ... })
 * @param {{ env?: object|(() => object), invokeContext?: () => object, isSynthetic?: () => boolean, log?: object }} [options]
 */
export function partnerSlimToolSurface(surface, { env, invokeContext, isSynthetic, log } = {}) {
  if (!surface || typeof surface.callTool !== "function") {
    throw new Error("partnerSlimToolSurface requires a surface with callTool");
  }
  const envOf = () => (typeof env === "function" ? env() : env) || process.env;
  const warn = (fields, msg) => {
    try { if (log && typeof log.warn === "function") log.warn(fields, msg); } catch { /* ignore */ }
  };

  const view = {};
  const descriptors = Object.getOwnPropertyDescriptors(surface);
  delete descriptors.callTool;
  delete descriptors.tools;
  Object.defineProperties(view, descriptors);
  Object.defineProperty(view, "tools", {
    enumerable: true,
    get() {
      const innerTools = surface.tools;
      if (!Array.isArray(innerTools)) return innerTools;
      if (!slimToolSurfaceEnabled({ env: envOf(), invokeContext, isSynthetic, warn })) {
        return innerTools;
      }
      return innerTools
        .filter((tool) => tool?.name !== DISABLED_PAYMENT_LINK_TOOL)
        .map((tool) => slimToolDefinition(tool));
    },
  });
  Object.defineProperty(view, "callTool", {
    enumerable: true,
    value: async function callTool(toolName, toolArgs, sessionContext, ...rest) {
      if (
        toolName === DISABLED_PAYMENT_LINK_TOOL &&
        slimToolSurfaceEnabled({ env: envOf(), invokeContext, sessionContext, isSynthetic, warn })
      ) {
        throw new ToolValidationError(
          "create_payment_link is disabled on this surface.",
          "OPERATION_NOT_ALLOWED",
        );
      }
      return surface.callTool(toolName, toolArgs, sessionContext, ...rest);
    },
  });
  return Object.freeze(view);
}
