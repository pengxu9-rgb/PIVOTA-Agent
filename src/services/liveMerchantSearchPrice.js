'use strict';

// Read-only price verification for a served search page. One failure is not a price question: a 404 that Shopify
// itself served means the product page is gone (storefrontProductPage.js); behind SERVE_LIVE_MERCHANT_PRICE_DROP_GONE
// that card leaves the page instead of being served in stock at its stored price.
//
// Only a merchant PDP URL may select the storefront. A variant id must match exactly, or every variant must publish
// the same price and currency; a product-level minimum is not an offer for an arbitrary variant.
const { createMerchantDoorFetch } = require('./ucpBuyerAgentClient');
const { isRestatedProductId } = require('./merchantVariantSource');
const storefrontProductPage = require('./storefrontProductPage');
const { noteSearchOverlay, searchOverlayRequestTag } = require('../observability/priceVerificationLog');

// createPublicNetworkFetch with MERCHANT_DOOR_RELAY off, the door relay with it on (chosen per call).
const publicFetch = createMerchantDoorFetch();
const cache = new Map();
const TTL_MS = 120000;
const TIMEOUT_MS = 1800;
const PAGE_DEADLINE_MS = 2500;
// A card whose product page SHOPIFY says is gone (storefrontProductPage.js) is dropped from the page instead of being
// kept at its stored price. Default OFF; read per call. Off, the read is still counted (`gone_count`) and shared with
// the checkout's own check, and the card is kept exactly as before.
const DROP_GONE_FLAG = 'SERVE_LIVE_MERCHANT_PRICE_DROP_GONE';
// A STORE THAT REFUSED US IS LEFT ALONE FOR A WHILE, by every request on this instance (not only this page).
// Shopify's local_rate_limited 429 is per store, not per IP: 16 parallel searches on 2026-10-22 drew ten 429s from
// one store in 6 s, because the 4-reader cap holds per page and nothing held across requests. Behind
// SEARCH_OVERLAY_HOST_BACKOFF (default OFF, read per call), a 429, a 430 (Shopify's bot-protection refusal) or a
// 5xx from a host skips that host for 60 s; a repeat within 10 min of the last backoff ending doubles it, up to
// 10 min. A 2xx clears it only when that read STARTED after the backoff was set: in a burst, reads already in
// flight when the first 429 lands may still come back 200, and they say nothing about the store's limit now. A
// refusal that lands while the host is backed off (a read in flight) does not double it either. A backoff that
// ends more than 10 min from now (the clock stepped back) has expired. The order for a card is fixed: a fresh
// cache entry, then the gone memo (a page Shopify said is gone stays gone, and DROP_GONE still drops it), then the
// backoff. A skipped card fails as `host_backoff` and keeps its stored price, like any failed read. One store is
// one key: `www.` and a trailing dot are dropped (hostKey). Per process only: the fleet-wide backoff (Firestore
// `host_backoff`) is PR-3 of the verified-price plan. Off, nothing is read or written here.
const HOST_BACKOFF_FLAG = 'SEARCH_OVERLAY_HOST_BACKOFF';
const HOST_BACKOFF_BASE_MS = 60000;
const HOST_BACKOFF_MAX_MS = 600000;
const HOST_BACKOFF_MAX_HOSTS = 1000;
const hostBackoff = new Map(); // hostKey -> { until, ms, status, setAt }
// The failures the price line reports per host (`overlay_throttled_hosts`): a refusal that backs off, a backoff skip,
// and a read our own per-host budget refused (PRICE_HOST_BUDGET=on; services/priceHostBudget.js).
const THROTTLE_REASON = /^(?:http_429|http_430|http_5\d\d|host_backoff|host_budget)$/;
// THE SHARED VERIFIED-PRICE CACHE (services/priceCache.js; PRICE_CACHE_STORE / PRICE_CACHE_MODE, default off), when
// the caller hands it in (`options.priceCache`): every card a FRESH `.json` read verified is recorded for the fleet
// (each variant the verdict covered, in the merchant's currency, for the declared market only). Under
// PRICE_CACHE_MODE=read a card the fleet verified within SHARED_TTL_MS is served from it, before any read, as a
// `recent` answer (price_as_of = when the merchant answered; counted as a replay on the price line). The order for
// a card is: this instance's fresh read, the gone memo, the fleet's answer, then a read. Off, none of it runs.
// `options.hostGate` (services/priceHostBudget.js, PRICE_HOST_BUDGET) may refuse a read before it is sent, and is
// told of each 429 / 430 / 5xx so the fleet's shared backoff hears of it.
// A cache answer served as `recent` (price_source 'merchant_cache', the list contract's `cache` token,
// services/listPriceTiers.js) is never older than Shopify's published 10-min limit (usage guidelines,
// shopify.dev/docs/agents/catalog, read 2026-11-23): the window is capped by the cache's own constant, which no
// env var reaches.
const { MAX_PRICE_WINDOW_MS } = require('./priceCache');
const recallProjection = require('./recallProjection');
const { listPriceTiersActive } = require('./listPriceTiers');
// When a UCP lookup answer arrived (ucpLiveOfferRead's lookup core; a symbol on the read).
const UCP_ANSWERED_AT = Symbol.for('pivota.ucp.answeredAtMs');
const SHARED_TTL_MS = Math.min(10 * 60 * 1000, MAX_PRICE_WINDOW_MS);
// TOP-K LIVE READ (UCP_LIVE_SEARCH_READ_TOP_K, D-16; read by the caller and passed as `options.topK` /
// `options.liveBudgetMs`, only while UCP_LIVE_SEARCH_READ=enforce). 0, the default, is the overlay exactly as before.
// K > 0: only the first K SHOWN cards are read live (the merchant's UCP catalog, then their `.json`), inside a
// total budget (`liveBudgetMs`, default 600 ms, 100..1500, and never past the page deadline). Every other card is
// served from the fleet cache (PRICE_CACHE_MODE=read) or at its stored price, and is not read. A top-K card whose
// live read got NO answer (timed out, ran out of budget, refused by the host budget or backoff, a 429 / 430 /
// 5xx, a network error) keeps the fleet cache's answer when there is one, else its stored price; a card the
// merchant DID answer for in this request (variant missing, unreadable, other currency, a 4xx, gone) never takes
// a cached answer over that. The page is never held past the budget and never emptied. The per-host budget and backoff
// (priceHostBudget.js, via `options.hostGate`) gate each of those reads exactly as before.
const TOP_K_MAX = 10;
// The failures a top-K card may fall back to the fleet cache from: the read never got an answer.
const TOP_K_FALLBACK_REASON = /^(?:timeout|deadline_exceeded|network_error|invalid_json|http_error|host_backoff|host_budget|http_429|http_430|http_5\d\d)$/;
const TOP_K_BUDGET_DEFAULT_MS = 600;
const TOP_K_BUDGET_MIN_MS = 100;
const TOP_K_BUDGET_MAX_MS = 1500;

/** { topK, liveBudgetMs } for this request: K is 0 unless the UCP search read ENFORCES. Pure. */
function searchTopKSettings(env = process.env, readerMode = null) {
  if (String(readerMode || '') !== 'enforce') return { topK: 0, liveBudgetMs: null };
  const rawK = String((env && env.UCP_LIVE_SEARCH_READ_TOP_K) || '').trim();
  const k = /^\d{1,3}$/.test(rawK) ? Number(rawK) : 0;
  if (!(k > 0)) return { topK: 0, liveBudgetMs: null };
  const rawB = String((env && env.UCP_LIVE_SEARCH_READ_BUDGET_MS) || '').trim();
  const b = /^\d{1,6}$/.test(rawB) ? Number(rawB) : TOP_K_BUDGET_DEFAULT_MS;
  return {
    topK: Math.min(k, TOP_K_MAX),
    liveBudgetMs: Math.min(Math.max(b, TOP_K_BUDGET_MIN_MS), TOP_K_BUDGET_MAX_MS),
  };
}
const MERCHANT_HEADERS = Object.freeze({
  'User-Agent': 'PivotaCatalog/1.0',
  Accept: 'application/json',
});

function backsOff(status) {
  return status === 429 || status === 430 || (status >= 500 && status <= 599);
}

/** One store, one key: `www.shop.com`, `shop.com` and `shop.com.` are the same storefront. */
function hostKey(url) {
  return new URL(url).hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
}

function hostBackedOff(host, now = Date.now()) {
  const entry = hostBackoff.get(host);
  return Boolean(entry && entry.until > now && entry.until - now <= HOST_BACKOFF_MAX_MS);
}

function noteHostRefusal(host, status, now = Date.now()) {
  const prev = hostBackoff.get(host);
  if (prev && hostBackedOff(host, now)) return;
  const sinceEnd = prev ? now - prev.until : -1;
  const repeat = sinceEnd >= 0 && sinceEnd < HOST_BACKOFF_MAX_MS;
  const ms = repeat ? Math.min(prev.ms * 2, HOST_BACKOFF_MAX_MS) : HOST_BACKOFF_BASE_MS;
  hostBackoff.delete(host);
  hostBackoff.set(host, { until: now + ms, ms, status, setAt: now });
  if (hostBackoff.size > HOST_BACKOFF_MAX_HOSTS) hostBackoff.delete(hostBackoff.keys().next().value);
}

/** A 2xx clears the host, unless the read started before the backoff was set (it was in flight). */
function noteHostAnswer(host, startedAt) {
  const entry = hostBackoff.get(host);
  if (entry && startedAt >= entry.setAt) hostBackoff.delete(host);
}

function normalizeVariantCompareToken(raw, productKey, sourceProductId) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (
    isRestatedProductId(s, productKey)
    || isRestatedProductId(s, sourceProductId)
    || s === 'default'
    || s.endsWith('-default')
    || s.endsWith('::canonical')
  ) {
    return '';
  }
  const gid = /^gid:\/\/shopify\/ProductVariant\/(\d+)$/.exec(s);
  return gid ? gid[1] : s;
}

function isPivotaWrapperHost(host) {
  return host === 'pivota.cc' || host.endsWith('.pivota.cc');
}

function isLiveVariantUnavailable(v) {
  if (!v || typeof v !== 'object') return false;
  if (
    v.available === false
    || v.in_stock === false
    || v.inStock === false
    || v.availableForSale === false
    || v.available_for_sale === false
    || v.purchasable === false
    || v.is_available === false
    || v.currentlyNotInStock === true
    || v.currently_not_in_stock === true
    || v.out_of_stock === true
    || v.outOfStock === true
    || v.sold_out === true
    || v.soldOut === true
  ) {
    return true;
  }
  if (typeof v.availability === 'string' && v.availability.trim()) {
    const norm = v.availability.trim().toLowerCase().replace(/^https?:\/\/schema\.org\//, '').replace(/[^a-z0-9]/g, '');
    if (
      norm === 'outofstock'
      || norm === 'oos'
      || norm === 'soldout'
      || norm === 'unavailable'
      || norm === 'false'
      || norm === 'discontinued'
      || norm === 'backorder'
      || norm === 'backordered'
      || norm === 'preorder'
      || norm === 'presale'
    ) {
      return true;
    }
  } else if (v.availability && typeof v.availability === 'object') {
    if (
      v.availability.available === false
      || v.availability.in_stock === false
      || v.availability.inStock === false
      || v.availability.availableForSale === false
      || v.availability.available_for_sale === false
    ) {
      return true;
    }
    if (typeof v.availability.status === 'string') {
      const st = v.availability.status.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      if (st === 'outofstock' || st === 'oos' || st === 'soldout' || st === 'unavailable' || st === 'discontinued') {
        return true;
      }
    }
  }
  const invObj = v.inventory && typeof v.inventory === 'object' ? v.inventory : null;
  for (const rawQty of [
    v.inventory_quantity,
    v.inventoryQuantity,
    v.quantityAvailable,
    v.quantity_available,
    v.available_quantity,
    v.stock_quantity,
    invObj && invObj.quantityAvailable,
    invObj && invObj.quantity_available,
    invObj && invObj.inventory_quantity,
    invObj && invObj.available,
  ]) {
    if (rawQty === null || rawQty === undefined || typeof rawQty === 'boolean') continue;
    if (typeof rawQty === 'string' && !rawQty.trim()) continue;
    const qty = Number(rawQty);
    if (Number.isFinite(qty) && qty <= 0) return true;
  }
  return false;
}

function liveMatchedVariantsForTarget(product, expectedHandle, variantId) {
  if (!product || typeof product !== 'object') return [];
  if (product.handle != null && String(product.handle).trim() && expectedHandle) {
    if (String(product.handle).trim().toLowerCase() !== expectedHandle) return [];
  }
  const variants = Array.isArray(product.variants) ? product.variants : [];
  if (!variants.length) return [];
  const matching = variantId
    ? variants.filter((v) => String(v?.id || '') === variantId || String(v?.admin_graphql_api_id || '') === variantId)
    : variants;
  if (variantId && matching.length !== 1) return [];
  for (const v of matching) {
    if (v?.id != null && v?.admin_graphql_api_id != null) {
      if (String(v.admin_graphql_api_id) !== `gid://shopify/ProductVariant/${String(v.id)}`) return [];
    }
    if (variantId && !String(variantId).startsWith('gid://') && v?.id != null && String(v.id) !== String(variantId)) {
      return [];
    }
  }
  return matching;
}

function targetOf(card) {
  const raw = card?.destination_url || card?.merchant_canonical_url || card?.source_url;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const match = url.pathname.match(/^\/products\/([a-z0-9][a-z0-9-]*)\/?$/i);
    if (!match) return null;
    const primaryHost = hostKey(url.href);
    const primaryPort = url.port || '';
    const primaryHandle = match[1].toLowerCase();
    // A variant id that only restates the product (the synthetic `<pk>::canonical` sku carries the product
    // key) or a derived placeholder (`default`, `<id>-default`) names no variant the store sells: treat it
    // as absent, so the price is verified by the URL's ?variant= or by every variant agreeing, instead of
    // failing as variant_missing.
    // The canonical sku restates the product key only while it fits catalog_skus.source_variant_id
    // (VARCHAR(128)). A longer key gets the product's bounded source_product_id instead (pivota-backend
    // #2391), so the product id it restates may be either. `product_id` is no substitute: on a canonical
    // card it is the pivota_signature_id whenever the product has one.
    let own = String(card.source_variant_id || '').trim();
    const productKey = String(card.product_key || card.catalog_product_key || '').trim();
    const sourceProductId = String(card.source_product_id || '').trim();
    if (own && (isRestatedProductId(own, productKey) || isRestatedProductId(own, sourceProductId)
      || own === 'default' || own.endsWith('-default') || own.endsWith('::canonical'))) own = '';

    // Every URL field on the card must agree on any ?variant=/selling_plan selector, and every merchant URL must agree on host, port, and handle.
    const urlVariantNorms = new Set();
    let rawUrlVariant = '';
    for (const candidateRaw of [
      card?.destination_url,
      card?.canonical_url,
      card?.pivota_canonical_url,
      card?.product_url,
      card?.merchant_canonical_url,
      card?.source_url,
    ]) {
      if (typeof candidateRaw !== 'string' || !candidateRaw.trim()) continue;
      let cu;
      try {
        cu = new URL(candidateRaw.trim());
      } catch {
        return null;
      }
      const candHost = hostKey(cu.href);
      const isPivotaHost = isPivotaWrapperHost(candHost);
      if (cu.protocol !== 'https:' || cu.username || cu.password) return null;
      if (!isPivotaHost && (candHost !== primaryHost || (cu.port || '') !== primaryPort)) return null;
      for (const [k] of cu.searchParams.entries()) {
        if (k.trim().toLowerCase() === 'selling_plan') return null;
      }
      const vParams = [];
      for (const [k, v] of cu.searchParams.entries()) {
        if (k.trim().toLowerCase() !== 'variant') continue;
        const normTok = normalizeVariantCompareToken(v, productKey, sourceProductId);
        if (!normTok) return null;
        vParams.push({ raw: String(v).trim(), norm: normTok });
      }
      const uniqNorm = [...new Set(vParams.map((x) => x.norm))];
      if (uniqNorm.length > 1) return null;
      if (uniqNorm.length === 1) {
        urlVariantNorms.add(uniqNorm[0]);
        if (!rawUrlVariant) rawUrlVariant = vParams[0].raw;
      }
      if (!isPivotaHost) {
        const candMatch = cu.pathname.match(/^\/products\/([a-z0-9][a-z0-9-]*)\/?$/i);
        if (candMatch && candMatch[1].toLowerCase() !== primaryHandle) return null;
      }
    }
    if (urlVariantNorms.size > 1) return null;
    if (own && urlVariantNorms.size === 1) {
      const ownNorm = normalizeVariantCompareToken(own, productKey, sourceProductId);
      if (ownNorm && ownNorm !== [...urlVariantNorms][0]) return null;
    }
    const variant = String(own || rawUrlVariant || '').trim();
    return { url: `${url.origin}/products/${match[1]}.json`, variant };
  } catch {
    return null;
  }
}

function pdpJsonUrlForGoneTombstone(card) {
  const raw = card?.destination_url || card?.merchant_canonical_url || card?.source_url;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const match = url.pathname.match(/^\/products\/([a-z0-9][a-z0-9-]*)\/?$/i);
    return match ? `${url.origin}/products/${match[1]}.json` : null;
  } catch {
    return null;
  }
}

function handleOf(jsonUrl) {
  const m = String(jsonUrl || '').match(/\/products\/([a-z0-9][a-z0-9-]*)\.json$/i);
  return m ? m[1].toLowerCase() : null;
}

/** Record a fresh `.json` verdict: each variant it covered (one, or every variant when they all agree). */
function recordJsonAnswer(priceCache, target, body, market, readAt) {
  try {
    if (!priceCache || typeof priceCache.recordVerifiedPrice !== 'function') return;
    const variants = Array.isArray(body?.product?.variants) ? body.product.variants : [];
    const matching = target.variant
      ? variants.filter((v) => String(v?.id || '') === target.variant || String(v?.admin_graphql_api_id || '') === target.variant)
      : variants;
    const host = hostKey(target.url);
    const handle = handleOf(target.url);
    for (const v of matching.slice(0, 30)) {
      priceCache.recordVerifiedPrice({
        host, market, variant_id: String(v?.id || ''), currency: String(v?.price_currency || '').trim().toUpperCase(),
        amount: Number(v?.price), compare_at: v?.compare_at_price != null && v.compare_at_price !== '' ? Number(v.compare_at_price) : null,
        available: isLiveVariantUnavailable(v) ? false : (typeof v?.available === 'boolean' ? v.available : null),
        handle, source: 'merchant_storefront', writer: 'search', read_at: readAt,
      });
    }
  } catch {
    /* the record never costs the card */
  }
}

function verifiedPrice(body, variantId, { requireVariantId = false } = {}) {
  const variants = body?.product?.variants;
  if (!Array.isArray(variants) || !variants.length) return null;
  if (requireVariantId && !variantId) return null;
  const matching = variantId
    ? variants.filter((v) => String(v?.id || '') === variantId || String(v?.admin_graphql_api_id || '') === variantId)
    : variants;
  if (variantId && matching.length !== 1) return null;
  for (const v of matching) {
    if (v?.id != null && v?.admin_graphql_api_id != null) {
      if (String(v.admin_graphql_api_id) !== `gid://shopify/ProductVariant/${String(v.id)}`) return null;
    }
    if (variantId && !String(variantId).startsWith('gid://') && v?.id != null && String(v.id) !== String(variantId)) {
      return null;
    }
  }
  const prices = matching.map((v) => {
    const raw = String(v?.price ?? '');
    const currency = String(v?.price_currency || '').trim().toUpperCase();
    if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(raw) || !/^[A-Z]{3}$/.test(currency)) return null;
    const amount = Number(raw);
    return amount > 0 ? { amount, currency } : null;
  });
  if (prices.some((p) => !p)) return null;
  if (prices.some((p) => p.amount !== prices[0].amount || p.currency !== prices[0].currency)) return null;
  return prices[0];
}

function unverifiedPriceReason(body, variantId) {
  const variants = body?.product?.variants;
  if (!Array.isArray(variants) || !variants.length) return 'variant_missing';
  const matching = variantId
    ? variants.filter((v) => String(v?.id || '') === variantId || String(v?.admin_graphql_api_id || '') === variantId)
    : variants;
  if (variantId && matching.length !== 1) return 'variant_missing';
  if (matching.some((v) => !String(v?.price_currency || '').trim())) return 'missing_currency';
  return 'unverifiable_price';
}

async function fetchPrice(target, fetchImpl, timeoutMs, pageSignal, backoffHost = null, requestTag = null, hostGate = null, fresh = false) {
  const now = Date.now();
  const cached = cache.get(target.url);
  // ownRead: this request filled the entry (an overlay that ran twice in one request); log only.
  if (!fresh && cached && cached.expires > now) {
    return { ...cached.value, cacheHit: true, ownRead: Boolean(requestTag) && cached.by === requestTag };
  }
  const gone = storefrontProductPage.knownGone(target.url, now);
  if (gone) return { reason: `http_${gone.status}`, gone: true, cacheHit: true };
  if (backoffHost && hostBackedOff(backoffHost, now)) return { reason: 'host_backoff' };
  const controller = new AbortController();
  const onPageAbort = () => controller.abort();
  if (pageSignal?.aborted) return { reason: 'deadline_exceeded' };
  pageSignal?.addEventListener('abort', onPageAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(target.url, {
      redirect: 'error', signal: controller.signal, headers: MERCHANT_HEADERS,
    });
    if (controller.signal.aborted) return { reason: pageSignal?.aborted ? 'deadline_exceeded' : 'timeout' };
    if (!response.ok) {
      const status = Number(response.status);
      const reason = Number.isInteger(status) && status >= 400 && status <= 599 ? `http_${status}` : 'http_error';
      if (backoffHost && backsOff(status)) noteHostRefusal(backoffHost, status);
      if (hostGate && backsOff(status)) {
        try {
          hostGate.noteRefusal(hostKey(target.url), status);
        } catch {
          /* a courtesy to the fleet; this read's outcome stands */
        }
      }
      // THE ONE FAILURE THAT IS AN ANSWER: Shopify itself said this product page does not exist.
      if (storefrontProductPage.shopifySaysGone(response)) {
        storefrontProductPage.noteGone(target.url, status);
        return { reason, gone: true };
      }
      return { reason };
    }
    if (backoffHost) noteHostAnswer(backoffHost, now);
    let body;
    try {
      body = await response.json();
    } catch {
      return { reason: controller.signal.aborted ? (pageSignal?.aborted ? 'deadline_exceeded' : 'timeout') : 'invalid_json' };
    }
    if (controller.signal.aborted) return { reason: pageSignal?.aborted ? 'deadline_exceeded' : 'timeout' };
    const value = { body, asOf: new Date().toISOString() };
    cache.set(target.url, { value, expires: Date.now() + TTL_MS, by: requestTag });
    if (cache.size > 1000) cache.delete(cache.keys().next().value);
    return value;
  } catch {
    return { reason: controller.signal.aborted ? (pageSignal?.aborted ? 'deadline_exceeded' : 'timeout') : 'network_error' };
  } finally {
    clearTimeout(timer);
    pageSignal?.removeEventListener('abort', onPageAbort);
  }
}

async function overlayLiveMerchantSearchPrices(response, options = {}) {
  if (!response || !Array.isArray(response.products) || !response.products.length) return response;
  const fetchImpl = options.fetchImpl || publicFetch;
  const env = options.env || process.env;
  // Recall checks an unpriced shortlist. Preserve the exact positions for the caller, bypass
  // completed answers, and require explicit stock evidence on the returned price.
  const recallLive = options.recallLive === true;
  const dropGone = !recallLive && /^(1|true|yes|on|enabled)$/i.test(String(env[DROP_GONE_FLAG] || '').trim());
  const backoff = /^(1|true|yes|on|enabled)$/i.test(String(env[HOST_BACKOFF_FLAG] || '').trim());
  const requestTag = searchOverlayRequestTag();
  const priceCache = options.priceCache && typeof options.priceCache === 'object' ? options.priceCache : null;
  const hostGate = options.hostGate && typeof options.hostGate.admit === 'function' ? options.hostGate : null;
  const readShared = Boolean(!recallLive && priceCache && typeof priceCache.lookupRecentPrices === 'function'
    && typeof priceCache.priceCacheReadEnabled === 'function' && priceCache.priceCacheReadEnabled());
  let sharedCacheHits = 0;
  const goneIndexes = new Set();
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? Math.min(options.topK, TOP_K_MAX) : 0;
  const liveBudgetMs = topK
    ? Math.min(Math.max(Number(options.liveBudgetMs) > 0 ? Number(options.liveBudgetMs) : TOP_K_BUDGET_DEFAULT_MS, TOP_K_BUDGET_MIN_MS), TOP_K_BUDGET_MAX_MS)
    : null;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : TIMEOUT_MS;
  const basePageDeadlineMs = Number(options.pageDeadlineMs) > 0 ? Number(options.pageDeadlineMs) : PAGE_DEADLINE_MS;
  const pageDeadlineMs = topK ? Math.min(basePageDeadlineMs, liveBudgetMs) : basePageDeadlineMs;
  const readContext = { market: options.market, ...(recallLive ? { recallLive, deadline: Date.now() + pageDeadlineMs } : {}) };
  const pageController = new AbortController();
  let expirePage;
  const pageExpired = new Promise((resolve) => { expirePage = resolve; });
  const pageTimer = setTimeout(() => { pageController.abort(); expirePage(); }, pageDeadlineMs);
  const pageFetches = new Map();
  const eligible = new Set();
  const processed = new Set();
  const failureReasons = {};
  let verified = 0;
  let drifted = 0;
  let attempted = 0;
  let cacheHits = 0;
  let closed = false;
  // For the price_verification_served line only (noteSearchOverlay; never in the answer): the hosts that refused
  // or were skipped, and when each answer served from the per-instance cache was read (another request's read).
  const throttledHosts = {};
  const cachedAnswerStamps = [];
  const countFailure = (reason) => {
    const code = reason || 'unverifiable_price';
    failureReasons[code] = (failureReasons[code] || 0) + 1;
  };
  const getProductJson = (target) => {
    if (!pageFetches.has(target.url)) {
      const cached = cache.get(target.url);
      const fresh = (!recallLive && cached && cached.expires > Date.now()) || storefrontProductPage.knownGone(target.url);
      const host = backoff ? hostKey(target.url) : null;
      const wouldRead = !fresh && !(host && hostBackedOff(host));
      let refused = null;
      try {
        refused = wouldRead && hostGate ? hostGate.admit(hostKey(target.url), 'search') : null;
      } catch {
        refused = null;
      }
      if (wouldRead && !refused) attempted += 1;
      pageFetches.set(target.url, refused ? Promise.resolve({ reason: refused }) : fetchPrice(
        target, fetchImpl, timeoutMs, pageController.signal, host, requestTag, hostGate, recallLive,
      ));
    }
    return pageFetches.get(target.url);
  };
  // Limit both page size and per-domain concurrency. All jobs are awaited before the response
  // leaves unless the whole-page deadline expires. A failed read keeps stored-price provenance.
  const cards = [...response.products];
  const jsonTargets = new Map(); // index -> { card, target } for cards the `.json` read can check
  for (let index = 0; index < Math.min(20, cards.length); index += 1) {
    const card = cards[index];
    if (!card || typeof card !== 'object') continue;
    const target = targetOf(card);
    if (!target) {
      if (dropGone) {
        const goneUrl = pdpJsonUrlForGoneTombstone(card);
        if (goneUrl && storefrontProductPage.knownGone(goneUrl)) goneIndexes.add(index);
      }
      continue;
    }
    if ((!recallLive && !(Number(card.price) > 0)) || !/^[A-Z]{3}$/.test(String(card.currency || ''))) continue;
    jsonTargets.set(index, { card, target });
  }
  // TOP-K: the fleet's answer for a top-K card is kept as its FALLBACK (the card is read live first); a card past
  // K is never read, so it takes the fleet's answer now or keeps its stored price.
  const topKFallback = new Map(); // index -> the fleet answer (servableAnswer shape)
  const liveSettled = new Set(); // top-K indexes a live read verified
  const readFailure = new Map(); // index -> why this request's read did not verify the card
  const topKStats = { cache_fallback: 0 };
  const applySharedAnswer = (index, card, a) => {
    const asOf = new Date(a.read_at_ms).toISOString();
    eligible.add(index);
    processed.add(index);
    verified += 1;
    sharedCacheHits += 1;
    cachedAnswerStamps.push(asOf);
    if (Math.abs(Number(card.price) - a.amount) > 0.01) drifted += 1;
    cards[index] = {
      ...card, price: a.amount, price_amount: a.amount, currency: a.currency, price_currency: a.currency,
      // The fleet's answer, not this request's read: dated when the merchant answered (the list contract's
      // `cache` token). Counted as a merchant answer by the price line (priceVerificationFacts).
      price_source: 'merchant_cache', price_as_of: asOf,
    };
  };
  // READ MODE: the fleet's answers (one store read, at most 150 ms; a failure is a miss), for cards this instance
  // has neither read nor seen gone. A hit is a `recent` answer: verified, dated when the merchant answered.
  const sharedHits = new Set();
  if (readShared) {
    const keyed = [...jsonTargets].filter(([, { target }]) => {
      if (!target.variant || storefrontProductPage.knownGone(target.url)) return false;
      const local = cache.get(target.url);
      return !(local && local.expires > Date.now());
    });
    let answers = [];
    try {
      answers = await priceCache.lookupRecentPrices(keyed.map(([, { card, target }]) => ({
        host: hostKey(target.url), market: options.market, variant_id: target.variant,
        currency: String(card.currency).toUpperCase(),
      })), { ttlMs: SHARED_TTL_MS });
    } catch {
      answers = [];
    }
    keyed.forEach(([index, { card, target }], i) => {
      const a = Array.isArray(answers) ? answers[i] : null;
      // The merchant's answer for THIS product page, in the card's own currency, or nothing.
      if (!a || !a.handle || a.handle !== handleOf(target.url) || a.currency !== String(card.currency).toUpperCase()) return;
      if (topK && index < topK) {
        topKFallback.set(index, a);
        return;
      }
      applySharedAnswer(index, card, a);
      jsonTargets.delete(index);
      sharedHits.add(index);
    });
  }
  // TOP-K: a card past K is not read live (no `.json`, no UCP lookup).
  if (topK) for (const index of [...jsonTargets.keys()]) if (index >= topK) jsonTargets.delete(index);
  // THE MERCHANT'S OWN UCP CATALOG (services/ucpLiveOfferRead, UCP_LIVE_SEARCH_READ). It CONFIRMS or
  // CORRECTS the card's variant price in the card's own currency and may RAISE a card to in stock; it never
  // lowers or drops a card (review of #2439). `plan` names the cards it will try, synchronously, so every
  // other card's `.json` read starts NOW, alongside it; a planned card it does not settle takes its `.json`
  // read afterwards. Shadow and off settle nothing.
  const given = options.ucpSearchReader && typeof options.ucpSearchReader.plan === 'function' ? options.ucpSearchReader : null;
  // SHADOW IS PURE: the page is built exactly as with the read off (every card's `.json` read starts now,
  // no `ucp` metadata), and the merchant read runs beside it, unawaited, only to log what it would have
  // changed (PR controller review of #2439). `readCards` snapshots the cards before it returns.
  if (given && given.mode === 'shadow') {
    try {
      Promise.resolve(given.readCards(cards, { market: options.market })).catch(() => {});
    } catch {
      /* a reader that throws costs the measurement, never the page */
    }
  }
  const reader = given && given.mode !== 'shadow' ? given : null;
  let planned = new Map();
  try {
    if (reader) planned = reader.plan(cards, readContext) || new Map();
  } catch {
    planned = new Map();
  }
  for (const index of sharedHits) planned.delete(index);
  if (topK) for (const index of [...planned.keys()]) if (index >= topK) planned.delete(index);
  const ucp = { planned: planned.size, verified: 0, drifted: 0, stockRaised: 0, byStatus: {} };
  const settled = new Set();
  // ONE queue per host for the page, fed by both phases (unplanned cards now, unsettled planned cards after
  // the UCP read), drained by at most 4 workers: the per-domain cap holds across phases (review round 2).
  // `active` counts workers still in their loop and drops in the SAME tick a worker sees the queue empty, so
  // a later enqueue never counts an exiting worker as alive (lost wakeup, review round 3 of #2439).
  const hostQueues = new Map(); // host -> { queue, cursor, active, workers: Set<Promise> }
  const enqueueJson = (entries) => {
    const hosts = new Set();
    for (const [index, { target }] of entries) {
      eligible.add(index);
      const host = new URL(target.url).hostname;
      if (!hostQueues.has(host)) hostQueues.set(host, { queue: [], cursor: 0, active: 0, workers: new Set() });
      hostQueues.get(host).queue.push({ index, target });
      hosts.add(host);
    }
    const waits = [];
    for (const host of hosts) {
      const q = hostQueues.get(host);
      while (q.active < 4 && q.active < q.queue.length - q.cursor) {
        q.active += 1;
        const w = jsonWorker(q).finally(() => q.workers.delete(w));
        q.workers.add(w);
      }
      waits.push(...q.workers);
    }
    return Promise.all(waits);
  };
  async function jsonWorker(q) {
    // The decrement runs in the same tick the loop sees the queue empty (no await between them).
    try {
      while (q.cursor < q.queue.length && !closed && !pageController.signal.aborted) {
        const { index, target } = q.queue[q.cursor++];
        const card = cards[index];
        const fetched = await getProductJson(target);
        if (closed || pageController.signal.aborted) return;
        processed.add(index);
        if (fetched.cacheHit) cacheHits += 1;
        if (fetched.gone) goneIndexes.add(index);
        const requireExactVariant = options.requireExactVariant === true || recallLive;
        let price = fetched.body && verifiedPrice(fetched.body, target.variant, { requireVariantId: requireExactVariant });
        const product = fetched.body?.product;
        const expectedHandle = handleOf(target.url);
        if (price && product?.handle != null && String(product.handle).trim() && expectedHandle) {
          if (String(product.handle).trim().toLowerCase() !== expectedHandle) {
            price = null;
          }
        }
        // A recall check must prove exactly the requested SKU, even if every
        // variant costs the same. Reject conflicting IDs before cache writes.
        let selected;
        if (price && recallLive) {
          selected = product.variants.find(v => String(v?.id) === target.variant);
          if (!target.variant || !selected ||
              (selected.admin_graphql_api_id != null && selected.admin_graphql_api_id !== `gid://shopify/ProductVariant/${target.variant}`) ||
              (product.handle != null && product.handle !== expectedHandle)) price = null;
        }
        const liveMatched = liveMatchedVariantsForTarget(product, expectedHandle, target.variant);
        const provenOutOfStock = liveMatched.length > 0 && liveMatched.every(isLiveVariantUnavailable);
        if (!price || price.currency !== String(card.currency).toUpperCase()) {
          cards[index] = {
            ...card,
            price_source: card.price_source || 'catalog_offer',
            ...(!recallLive && provenOutOfStock
              ? {
                  in_stock: false,
                  availability: 'out_of_stock',
                  ...(typeof card.available === 'boolean' ? { available: false } : {}),
                  ...(Object.prototype.hasOwnProperty.call(card, 'inventory_quantity') ? { inventory_quantity: 0 } : {}),
                }
              : {}),
          };
          const failure = fetched.reason || (price ? 'currency_mismatch' : unverifiedPriceReason(fetched.body, target.variant));
          readFailure.set(index, failure);
          countFailure(failure);
          if (THROTTLE_REASON.test(fetched.reason || '')) {
            const host = hostKey(target.url);
            throttledHosts[host] = (throttledHosts[host] || 0) + 1;
          }
          continue;
        }
        verified += 1;
        liveSettled.add(index);
        if (fetched.cacheHit && !fetched.ownRead) cachedAnswerStamps.push(fetched.asOf);
        if (priceCache && !fetched.cacheHit) recordJsonAnswer(priceCache, target, fetched.body, options.market, fetched.asOf);
        // Matching prices across variants are insufficient to establish the selected variant's stock.
        let live_read;
        if (recallLive && !fetched.cacheHit) {
          const selectedUnavail = isLiveVariantUnavailable(selected);
          if (selectedUnavail || typeof selected.available === 'boolean') {
            live_read = { status: 'verified', source: 'merchant_storefront', market: options.market,
              variant_id: String(selected.id), variant_in_stock: selectedUnavail ? false : selected.available,
              currency: price.currency, checked_at: fetched.asOf };
          }
        }
        if (Math.abs(Number(card.price) - price.amount) > 0.01) drifted += 1;
        cards[index] = {
          ...card, price: price.amount, price_amount: price.amount,
          currency: price.currency, price_currency: price.currency,
          price_source: 'merchant_live', price_as_of: fetched.asOf,
          ...(provenOutOfStock
            ? {
                in_stock: false,
                availability: 'out_of_stock',
                ...(typeof card.available === 'boolean' ? { available: false } : {}),
                ...(Object.prototype.hasOwnProperty.call(card, 'inventory_quantity') ? { inventory_quantity: 0 } : {}),
              }
            : {}),
          ...(recallLive ? { live_read } : {}),
        };
      }
    } finally {
      q.active -= 1;
    }
  }
  const ucpThenJson = async () => {
    if (!planned.size) return;
    let reads = null;
    try {
      reads = await reader.readCards(cards, readContext, planned);
    } catch {
      reads = null;
    }
    if (closed || pageController.signal.aborted) return;
    const asOf = new Date().toISOString();
    for (const [index, read] of reads instanceof Map ? reads : []) {
      const card = cards[index];
      // A page the storefront already said is gone (this or another read's 404/410, shared memo) is never
      // confirmed by the catalog: it takes the `.json` read, which marks it gone (and DROP_GONE drops it).
      const json = jsonTargets.get(index);
      const status = read.status === 'verified' && json && storefrontProductPage.knownGone(json.target.url)
        ? 'known_gone' : read.status;
      ucp.byStatus[status] = (ucp.byStatus[status] || 0) + 1;
      // A direct negative or conflicting catalog answer cannot be replaced by an unscoped page read.
      if (recallLive && (status === 'currency_mismatch'
          || ['variant_not_answered', 'other_product', 'handle_unknown', 'unreadable_variant'].includes(read.reason))) {
        jsonTargets.delete(index);
      }
      if (!card || typeof card !== 'object' || status !== 'verified') continue;
      ucp.verified += 1;
      if (Math.abs(Number(card.price) - read.amount) > 0.01) ucp.drifted += 1;
      // With the list price tiers on, a memoized lookup (another request's, <=30 s) is dated by when the merchant
      // answered, so it can never pass for this request's read. Off: stamped at settle time, as always.
      const answeredAt = Number(read[UCP_ANSWERED_AT]);
      const readAsOf = (recallLive || listPriceTiersActive()) && Number.isFinite(answeredAt) ? new Date(answeredAt).toISOString() : asOf;
      const raise = read.available === true && card.in_stock !== true;
      if (raise) ucp.stockRaised += 1;
      const next = {
        ...card, price: read.amount, price_amount: read.amount,
        price_source: 'merchant_live', price_as_of: readAsOf,
        // variant_in_stock is the merchant's answer for THIS variant only; the card speaks for the product
        // (any shade), so a false answer is reported here and never written over the card.
        live_read: {
          status: read.status, market: read.market || null, market_basis: read.market_basis || null,
          ...(recallLive ? { currency: read.currency, variant_id: read.variant_id, host: read.host, handle: read.handle } : {}),
          variant_in_stock: read.available, source: 'merchant_ucp_lookup_catalog', checked_at: readAsOf,
        },
      };
      if (raise) {
        // Every stock field the availability contract reads must agree, not only the first one it checks.
        next.in_stock = true;
        next.availability = 'in_stock';
        if (typeof card.available === 'boolean') next.available = true;
        for (const k of ['inventory_quantity', 'inventoryQuantity', 'quantity']) {
          if (k in next && !(Number(next[k]) > 0)) delete next[k];
        }
      }
      recallProjection.mark(next, read);
      cards[index] = next;
      settled.add(index);
      liveSettled.add(index);
    }
    await enqueueJson([...planned.keys()].filter((i) => !settled.has(i) && jsonTargets.has(i)).map((i) => [i, jsonTargets.get(i)]));
  };
  await Promise.race([
    Promise.all([
      enqueueJson([...jsonTargets].filter(([i]) => !planned.has(i))),
      ucpThenJson(),
    ]),
    pageExpired,
  ]);
  closed = true;
  clearTimeout(pageTimer);
  if (pageController.signal.aborted) {
    // A planned card still waiting on the UCP read when the page expired is as unchecked as a queued one.
    for (const index of planned.keys()) if (!settled.has(index) && jsonTargets.has(index)) eligible.add(index);
    for (const index of eligible) {
      if (processed.has(index)) continue;
      const card = cards[index];
      cards[index] = { ...card, price_source: card.price_source || 'catalog_offer' };
      readFailure.set(index, 'deadline_exceeded');
      countFailure('deadline_exceeded');
    }
  }
  // TOP-K FALLBACK: a top-K card the live read did not verify (failed, timed out, out of budget, refused by the host
  // budget) takes the fleet's answer when there is one; otherwise it keeps its stored price, as above. A card the
  // storefront said is gone keeps that verdict.
  for (const [index, a] of topKFallback) {
    if (liveSettled.has(index) || goneIndexes.has(index)) continue;
    // Only a read that did not ANSWER falls back. A merchant that answered (the variant is missing, the price
    // is unreadable or in another currency, a 4xx) spoke for this card in this request: a 10-min-old fleet
    // answer never overrides it.
    if (readFailure.has(index) && !TOP_K_FALLBACK_REASON.test(readFailure.get(index))) continue;
    const card = cards[index];
    if (!card || typeof card !== 'object') continue;
    // Its failure stays counted in failure_reasons; the card is answered from the cache instead of its stored price.
    applySharedAnswer(index, card, a);
    topKStats.cache_fallback += 1;
  }
  const served = dropGone ? cards.filter((_, index) => !goneIndexes.has(index)) : cards;
  noteSearchOverlay({ throttledHosts, cachedAnswerStamps });
  return {
    ...response,
    products: served,
    metadata: {
      ...(response.metadata || {}),
      live_merchant_price: {
        attempted: eligible.size > 0 || ucp.planned > 0, eligible_count: eligible.size, fetch_attempt_count: attempted,
        cache_hit_count: cacheHits, verified_count: verified, drift_count: drifted,
        failure_reasons: failureReasons, deadline_exceeded: pageController.signal.aborted,
        gone_count: goneIndexes.size, dropped_gone_count: cards.length - served.length,
        ...(readShared ? { shared_cache_hit_count: sharedCacheHits } : {}),
        ...(topK
          ? {
            top_k: {
              k: topK, budget_ms: liveBudgetMs, live_verified_count: liveSettled.size,
              cache_fallback_count: topKStats.cache_fallback,
            },
          }
          : {}),
        ...(reader
          ? {
            ucp: {
              mode: reader.mode || null, planned_count: ucp.planned, settled_count: settled.size,
              verified_count: ucp.verified, drift_count: ucp.drifted, stock_raised_count: ucp.stockRaised,
              by_status: ucp.byStatus,
            },
          }
          : {}),
      },
    },
  };
}

module.exports = {
  DROP_GONE_FLAG, HOST_BACKOFF_FLAG, HOST_BACKOFF_MAX_HOSTS, targetOf, verifiedPrice, overlayLiveMerchantSearchPrices,
  hostKey, searchTopKSettings, SHARED_TTL_MS, TOP_K_MAX, TOP_K_BUDGET_DEFAULT_MS, TOP_K_BUDGET_MAX_MS,
  _hostBackoff: hostBackoff,
};
