// A name-primary read bypasses the wrapped surfaces. Do not re-enter them:
// that would repeat the primary, broaden scope and risk a second supplier read.
import privacy from "../../src/services/retailInputPrivacy.js";
import platform from "../../src/config/platform.js";
import marketPolicy from "../../src/services/buyerMarket.js";
import discovery from "../../src/services/catalogDiscovery.js";
import { clearRead, eligibleRawRow } from "../../src/services/nameSearchReadProof.js";
import { admittedCandidates } from "../../src/services/federatedCatalogPolicy.js";
import { cleanText } from "./federatedDiscovery.js";
import { matchCatalogProducts } from "./federatedCatalogMatch.js";
import { incompleteCatalog, rankEvidenceIntact } from "./catalogOptionProof.js";
import { privateRetrievalFields } from "./hostedSearchAccuracy.js";
import {
  defaultGlobalCatalogServe, queryOnlySourcesAllowed, serveAgentIds, servedAgentIdOf, withCatalogItems,
  BESIDE_FAILED_FLAG, OWN_SEARCH_UNFINISHED, REPLACES_OWN_FLAG, SHARED_BUDGET_FLAG,
  SERVE_DEADLINE_MS, SERVE_MAX_ITEMS, SERVE_SOURCE, SERVED_TOOL,
} from "./globalCatalogServeDoor.js";

const RECOVERY = "NAME_SEARCH_SHOPIFY_RECOVERY_AGENT_IDS";
const listed = (env, key, id) => typeof env[key] === "string" && env[key].split(",").some(v => v.trim() === id);

function enrolled(env, ctx, id) {
  return id && ctx?.auth_mode === "api_key" && servedAgentIdOf(ctx) === id &&
    !ctx.synthetic && !ctx.auth_degraded && !ctx.auth_replayed && !ctx.ambiguous_credentials && !ctx.dual_credentials &&
    (!ctx.surface || ctx.surface === "mcp") && !ctx.oauth_client_id && !ctx.oauth_issuer &&
    (ctx.introspect_auth_source == null || ["api_keys", "agent_api_key", "api_key"].includes(ctx.introspect_auth_source)) &&
    !platform.isSandbox(env) && env[BESIDE_FAILED_FLAG] === "1" && env[SHARED_BUDGET_FLAG] === "1" &&
    listed(env, RECOVERY, id) && listed(env, "NAME_SEARCH_PRIMARY_AGENT_IDS", id) && serveAgentIds(env).has(id) &&
    ![REPLACES_OWN_FLAG, "MCP_FEDERATED_DISCOVERY_AGENT_IDS", "RECALL_SERVE_AGENT_IDS"].some(key => listed(env, key, id));
}

// Keep only a single positively priced, available default option with no
// sibling choice. Inspect seller and suppression flags before normalization.
function singleOffer(raw, market, currency) {
  const v = raw.variants[0];
  return raw.variant_count === 1 && raw.variants.length === 1 && !raw.options?.length &&
    eligibleRawRow(raw, market, currency) && eligibleRawRow(v, market, currency) && !v.options?.length &&
    (v.title === "Default Title" || v.title === raw.title) &&
    v.availability?.available === true && v.price?.amount > 0;
}

function validReply(body, market, currency) {
  const data = body.result.structuredContent;
  return [body, body.result, data, data.ucp].every(v => clearRead(v, undefined, market, currency) && !v.metadata);
}

// The name reader already folds digit width. Permit exactly that change
// on inch measurements, never general NFKC, trimming or redaction.
const foldInchDigits = text => text.replace(/(?<![０-９0-9])[０-９0-9]+(?= ?英?[寸吋])/gu, digits => digits.normalize("NFKC"));

async function recover(opts, args, parsed, computeNameMatch, authorized, primary) {
  const serve = opts.serve || defaultGlobalCatalogServe(opts);
  const plan = serve.plan({ toolName: SERVED_TOOL, toolArgs: args, dialect: "mcp", agentId: authorized });
  if (!plan || plan.query !== args.query || plan.choiceQuery !== args.query || plan.market !== args.market ||
      plan.hostedAgentId || plan.malay || plan.limits || plan.narrowedBy) return primary;

  const stop = Date.now() + SERVE_DEADLINE_MS;
  const controller = new AbortController();
  const { signal } = controller;
  const allowed = () => !signal.aborted && Date.now() < stop && authorized() === plan.agentId;
  const observed = new WeakSet();
  function observe(raw, normalized) {
    if (singleOffer(raw, plan.market, plan.currency) && rankEvidenceIntact(normalized, normalized.variants[0])) observed.add(normalized);
  }
  const max = Math.min(plan.max, SERVE_MAX_ITEMS);
  const run = async () => {
    if (!allowed()) return primary;
    const nameRecovery = { allowed, observe, validReply: body => validReply(body, plan.market, plan.currency) };
    const { reason, products } = await serve.start({ ...plan, max, waitMs: 0, nameRecovery });
    if (!allowed() || reason !== "ok" || !products?.length || products[incompleteCatalog]) return primary;
    const eligible = new Set(products.filter(p => observed.has(p)).map(({ variants: [v] }) => v.source_id ?? v.id));
    if (!eligible.size) return primary;
    // Preserve supplier attribution and run the same identity, PDP, option,
    // alias and seller-admission checks as the federated discovery path.
    const { query, market, currency } = plan;
    const matched = matchCatalogProducts(products, { query, market, currency, source: SERVE_SOURCE, limit: max });
    if (matched[incompleteCatalog]) return primary;
    const candidates = matched.filter(({ item }) => {
      const match = computeNameMatch({ ...item, title: foldInchDigits(item.title) }, parsed);
      const [option] = item.catalog_variants;
      // Preserve model punctuation and quantities the local parser can fold.
      const exact = value => value.normalize("NFKC").toLowerCase().trim() === query.normalize("NFKC").toLowerCase();
      return match?.exact && match.modifier_hits === match.modifier_total && !item.related_format &&
        (exact(item.title) || (item.brand && exact(item.brand + " " + item.title))) &&
        item.catalog_variants.length === 1 && eligible.has(option.shopify_variant_id) &&
        option.catalog_available === true && option.catalog_list_price?.amount_minor > 0;
    });
    if (!candidates.length || !allowed() || stop - Date.now() < 180) return primary;
    const queryWithBudget = async (...params) => {
      const result = await opts.queryWithBudget(...params);
      if (!clearRead(result, undefined, market, currency) || result.metadata ||
          !result.rows?.every(row => clearRead(row, undefined, market, currency))) return null;
      return result;
    };
    const admitted = await admittedCandidates(candidates, { market, signal, queryWithBudget });
    if (!admitted.length || !allowed()) return primary;
    const page = {
      status: "success", success: true, market, products: [], page: 1, retriable: true,
      metadata: { ...primary.metadata, partial: true },
    };
    const merged = withCatalogItems(page, admitted.map(entry => entry.item), { max: Math.min(max, args.page_size ?? max) });
    return merged.appended && allowed() ? { ...merged.value, message: OWN_SEARCH_UNFINISHED } : primary;
  };
  let timer;
  const expired = new Promise(resolve => { timer = setTimeout(() => resolve(primary), SERVE_DEADLINE_MS); });
  try { return await Promise.race([run(), expired]); }
  finally { clearTimeout(timer); controller.abort(); }
}

// Native partner MCP only. Re-read the verified caller, scope, per-request
// privacy veto and all grants after the DB read, quota wait and seller check.
export function prepareNameRecovery(opts, { toolArgs, params, envOf, invokeContext, isSynthetic }) {
  try {
    if (opts?.dialect !== "mcp" || !envOf()[RECOVERY] || typeof opts.queryWithBudget !== "function" ||
        typeof invokeContext !== "function" || typeof isSynthetic !== "function" ||
        !queryOnlySourcesAllowed(toolArgs, "mcp") || !/^[A-Z]{2}$/.test(toolArgs.market) ||
        (toolArgs.page !== undefined && toolArgs.page !== 1)) return;
    const start = invokeContext();
    const id = servedAgentIdOf(start);
    const call = start?.gw_request_id;
    const source = start?.introspect_auth_source;
    const { query, market } = toolArgs;
    const cleaned = cleanText(query);
    if (!cleaned || params.query !== query || cleaned !== foldInchDigits(query)) return;
    const args = cleaned === query ? toolArgs : { ...toolArgs, query: cleaned };
    const readParams = cleaned === query ? params : { ...params, query: cleaned };
    const requestState = () => JSON.stringify(args === toolArgs ? [toolArgs, params] : [toolArgs, params, args, readParams]);
    const snapshot = requestState();
    const currency = marketPolicy.resolveServingCurrency(market, envOf());
    const authorized = () => {
      const env = envOf();
      const ctx = invokeContext();
      return !isSynthetic() && enrolled(env, ctx, id) && ctx.gw_request_id === call &&
        ctx.introspect_auth_source === source && !opts.queryWithheld?.() &&
        currency && currency === marketPolicy.resolveServingCurrency(market, env) &&
        snapshot === requestState() && queryOnlySourcesAllowed(toolArgs, "mcp") &&
        (args === toolArgs || queryOnlySourcesAllowed(args, "mcp")) ? id : null;
    };
    const safe = a => discovery.productSearchText(a.query) && !privateRetrievalFields(a.query) &&
      !privacy.privateRetailArgs("search_catalog", a);
    if (!authorized() || !safe(toolArgs) || (args !== toolArgs && !safe(args))) return;
    const nameReadTicket = {};
    return {
      params: readParams, deps: { nameReadTicket },
      async finish(primary) {
        if (!primary?.metadata?.primary_recall_degraded || primary.products?.length) return primary;
        try {
          const { default: search } = await import("../../src/services/catalogNameSearch.js");
          const parsed = search.takeNameReadFailure(nameReadTicket, readParams, primary);
          if (!parsed || !authorized()) return primary;
          const snapshot = JSON.stringify(primary);
          const current = () => snapshot === JSON.stringify(primary) ? authorized() : null;
          const result = await recover(opts, args, parsed, search.computeNameMatch, current, primary);
          return current() ? result : primary;
        } catch { return primary; }
      },
    };
  } catch { /* any ambiguity leaves the original route intact */ }
}
