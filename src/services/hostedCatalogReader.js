'use strict';

// Read only the exact, unattributed merchant targets prepared by verifyShortlist.
// The caller owns hosted enrollment and the request-wide count and deadline.
const { AsyncLocalStorage } = require('node:async_hooks');
const { isDeepStrictEqual } = require('node:util');
const { parseBooleanEnv } = require('../api/gateway/access/invokeAuthEmergencyFallback');
const { currencyForBuyerRegion } = require('../auroraBff/buyerRegion');
const { searchTopKSettings } = require('./liveMerchantSearchPrice');
const { parsePublicHttpUrl } = require('./publicUrlFetch');
const { knownGone } = require('./storefrontProductPage');
const {
  createLookupCore, createUcpLiveSearchReader, readMode, searchCardHeld, productHandleFromUrl,
  STATUS, UCP_ANSWERED_AT,
} = require('./ucpLiveOfferRead');

function settings(env) {
  if (env.LIST_ROW_PRICE_AS_OF !== 'on' || !parseBooleanEnv(env.SERVE_LIVE_MERCHANT_PRICE)) return null;
  const { topK, liveBudgetMs } = searchTopKSettings(env, readMode(env, 'UCP_LIVE_SEARCH_READ'));
  return topK ? { topK: Math.min(3, topK), liveBudgetMs: Math.min(600, liveBudgetMs) } : null;
}

const bare = host => host.replace(/^www\./, '');

function target(card, currency) {
  if (searchCardHeld(card) || card.currency !== currency || typeof card.destination_url !== 'string'
      || typeof card.source_variant_id !== 'string'
      || !/^[1-9]\d{5,19}$/.test(card.source_variant_id)) return null;
  const url = parsePublicHttpUrl(card.destination_url);
  const handle = productHandleFromUrl(url.href);
  if (!handle || url.protocol !== 'https:' || url.port || card.destination_url !== url.origin + url.pathname
      || !/^\/products\/[^/]+$/.test(url.pathname) || /\.(js|json)$/i.test(url.pathname)) return null;
  const page = url.href + '.json';
  if (knownGone(page)) return null;
  return {
    host: url.hostname, handle, page,
    card: { destination_url: url.href, source_variant_id: card.source_variant_id, currency },
  };
}

// Product rows can survive an upstream failure. Check every representation
// before comparing rows or stripping the surrounding status fields.
function failedLookup(value) {
  return !!value?.error || !!value?.isError || value?.ok === false || value?.success === false || value?.partial === true ||
    value?.incomplete === true || value?.degraded === true || !!value?.error_code ||
    (typeof value?.status === 'string' && /^(?:failed|failure|error|partial|incomplete|degraded)$/i.test(value.status.trim())) ||
    /^[45]\d{2}$/.test(String(value?.status)) || /^[45]\d{2}$/.test(String(value?.http_status)) ||
    (value?.ucp != null && value.ucp.status !== 'success');
}

// The shared parser indexes variants by number. Before indexing, reject repeated
// identities, non-Shopify IDs and a missing/failed lookup that also includes rows.
function intact(payload) {
  if (!Array.isArray(payload?.products) || failedLookup(payload)) return false;
  if (payload.messages != null && (!Array.isArray(payload.messages) ||
      payload.messages.some(m => !['info', 'warning'].includes(m?.type) || m.code === 'not_found'))) return false;
  const seen = new Set();
  for (const product of payload.products) {
    if (typeof product?.handle !== 'string' || !Array.isArray(product.variants)) return false;
    for (const v of product.variants) {
      if (typeof v?.id !== 'string' || !/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{5,19}$/.test(v.id)
          || seen.has(v.id) || typeof v.price?.currency !== 'string' || !/^[A-Z]{3}$/.test(v.price.currency)
          || !Number.isSafeInteger(v.price.amount) || v.price.amount <= 0 || v.price.amount > 1e12
          || typeof v.availability?.available !== 'boolean') return false;
      seen.add(v.id);
    }
  }
  return true;
}

// The general MCP unwrapping path takes the first content block that parses.
// For hosted evidence every representation must independently pass validation
// and agree on the products before the shared parser sees a single answer.
function consistentLookup(reply) {
  if (!reply?.ok || reply.error) return reply;
  const rpc = reply.response ?? reply;
  const result = rpc.result ?? rpc;
  if (reply.status != null && reply.status !== 200) return null;
  if (failedLookup(rpc) || failedLookup(result)) return null;
  const versions = [];
  if (Object.hasOwn(result, 'structuredContent')) versions.push(result.structuredContent);
  if (Object.hasOwn(result, 'products')) versions.push(result);
  if (Object.hasOwn(result, 'content')) {
    if (!Array.isArray(result.content)) return null;
    for (const block of result.content) {
      if (block?.type === 'json') versions.push(block.json);
      else if (block?.type === 'text' && typeof block.text === 'string') versions.push(JSON.parse(block.text));
      else return null;
    }
  }
  if (!versions.length || !versions.every(p => intact(p) && isDeepStrictEqual(p.products, versions[0].products))) return null;
  return { ok: true, response: { result: { products: versions[0].products } } };
}

function createHostedCatalogReader({ ucpClient, hostGate, env = process.env }) {
  const initial = settings(env);
  if (!initial || typeof hostGate?.admit !== 'function') return null;
  // The core owns a shared queue. A grant valid at admission may expire before
  // the merchant gets a request. Check inside the slot, on this call's context.
  const request = new AsyncLocalStorage();
  function authorized(ctx = request.getStore()) {
    const current = settings(env);
    return current && ctx && ctx.size <= current.topK && Date.now() < Math.min(ctx.deadline, ctx.start + current.liveBudgetMs)
      && typeof ctx.allowed === 'function' && ctx.allowed() === true;
  }
  const client = {
    discoverEndpoint(base) {
      if (!authorized()) throw new Error('withheld');
      return ucpClient.discoverEndpoint(base);
    },
    async lookupCatalog(endpoint, args) {
      const ctx = request.getStore();
      if (!authorized(ctx) || (ctx.reserve && !ctx.reserve(args.ids.length))) return null;
      return consistentLookup(await ucpClient.lookupCatalog(endpoint, args));
    },
  };
  // Keep endpoint discovery and rate limits, but no price cache, logger, cart
  // reader, or unscoped storefront fallback. Every lookup uses requestOnly.
  const core = createLookupCore({
    ucpClient: client, hostGate, readClass: 'search', now: Date.now, endpointTtlMs: 3600000,
    memoTtlMs: 0, maxConcurrent: 2, maxPerHost: 1,
  });
  const reader = createUcpLiveSearchReader({
    ucpClient: client, mode: 'enforce', maxCards: 3, budgetMs: 600,
    core: {
      ...core,
      async lookup(host, endpoint, ids, country, options) {
        const url = parsePublicHttpUrl(endpoint);
        if (!authorized() || !options.requestOnly || Date.now() >= options.deadline ||
            url.protocol !== 'https:' || url.port || url.search || url.hash || bare(url.hostname) !== bare(host)) return null;
        return core.lookup(host, endpoint, ids, country, options);
      },
    },
  });

  async function read(cards, market, ms, allowed, reserve) {
    const start = Date.now();
    const active = settings(env);
    const currency = currencyForBuyerRegion(market);
    if (!active || !currency || !/^[A-Z]{2}$/.test(market) || !Array.isArray(cards) || !cards.length || !Number.isFinite(ms) ||
        ms <= 0 || cards.length > Math.min(initial.topK, active.topK)) return [];
    const deadline = start + Math.min(ms, initial.liveBudgetMs, active.liveBudgetMs);
    const ctx = { allowed, reserve, start, deadline, size: cards.length };
    try {
      if (!authorized(ctx)) return [];
      const targets = cards.map(c => target(c, currency));
      if (targets.some(t => !t) || new Set(targets.map(t => t.card.source_variant_id)).size !== targets.length) return [];
      const reads = await request.run(ctx, () =>
        reader.readCards(targets.map(t => t.card), { market, recallLive: true, deadline }));
      if (!authorized(ctx)) return [];
      const end = Date.now();
      const results = [];
      for (const [i, r] of reads || []) {
        const { card, page, host, handle } = targets[i];
        const at = r[UCP_ANSWERED_AT];
        if (r.status !== STATUS.VERIFIED || r.market !== market || r.market_basis !== 'declared' ||
            r.variant_id !== card.source_variant_id || r.host !== host || r.handle !== handle || knownGone(page) ||
            r.currency !== currency || !Number.isFinite(r.amount) || r.amount <= 0 || typeof r.available !== 'boolean' ||
            !Number.isSafeInteger(at) || at < start || at > end) continue;
        const checked = new Date(at).toISOString();
        results.push({
          ...card, price: r.amount, price_source: 'merchant_live', price_as_of: checked,
          live_read: {
            status: 'verified', source: 'merchant_ucp_lookup_catalog', market, currency, host: bare(host), handle,
            variant_id: r.variant_id, variant_in_stock: r.available, checked_at: checked,
          },
        });
      }
      return results;
    } catch {
      return [];
    } finally {
      ctx.allowed = null;
    }
  }
  return {
    // The shared reader outlives an individual search. Cap the whole
    // shortlist before it is split into independently authorized hosts.
    get topK() { return Math.min(initial.topK, settings(env)?.topK ?? 0); },
    liveBudgetMs: initial.liveBudgetMs,
    read,
  };
}

module.exports = { createHostedCatalogReader };
