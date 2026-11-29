'use strict';

/*
 * SELLER DOOR FACTS: Amendment 1's LIVE CHECKS (ADR-033), read at a seller's own Shopify UCP door, in the request.
 *
 * WHAT IT ANSWERS. For a seller that a Shopify Global Catalog result names, plus the brand and the buyer's market, it
 * reads that seller's OWN door and returns `door_facts` for the backend's POST /internal/sellers/v1/live-admission:
 *
 *   store_answered   the door's /.well-known/ucp answered 200 and names an MCP endpoint
 *   currency         the currency the door prices the result's own variant in, for the market
 *                    (lookup_catalog with context.address_country). A store that does not sell to that country
 *                    answers its own currency without saying so (src/services/ucpLiveOfferRead.js), which is why
 *                    the backend compares it with the market's, never this module.
 *   brand_listed     the door's own search_catalog for the brand returns the catalog result's product (same product
 *                    id, or the same product handle). The store lists it under the brand in its own listings.
 *   brand_in_stock   the door's own lookup_catalog says that variant is available (false when the door does not
 *                    return the variant at all)
 *   read_at          when the facts were read (ISO 8601, UTC)
 *
 * null for a fact: the door answered but its answer did not say. The backend holds such a seller for a person, so
 * a transport fault is NOT a null: a timeout, the budget running out, the relay being unavailable, or a fence refusal
 * is a SKIP (nothing to send, no decision), never an unreadable fact.
 *
 * WHAT IT NEVER DOES, each held by tests/seller_live_checks.node.test.cjs:
 *   - It reads ONLY through the merchant door relay (MERCHANT_DOOR_RELAY=on, src/services/doorRelay/relayFetch.js).
 *     With the relay off it collects NOTHING and answers { ok: false, skip: 'relay_off' }: no client is built, no
 *     fetch, no DNS lookup. There is no direct-fetch fallback.
 *   - It takes a Global Catalog RESULT OBJECT (the offer object the catalog lane's own mapping built and marked,
 *     ./catalogResultMark.js), never a host string. A host from free text, or a copy of a result, has no way in.
 *   - Every hop is fenced before it is handed to the relay: parsePublicHttpUrl (scheme, user info, IP literal) and
 *     forbiddenHostName (our own estate and wildcard-IP names), https only, no redirect followed (discovery reads a
 *     3xx as the store not answering; a tool call refuses one). The relay applies the same fence again with its
 *     public-only resolver.
 *   - Within the caller's budget: one deadline for the whole read, each hop given what is left as its time cap, no
 *     retry, at most MAX_HOPS hops.
 *   - It computes no brand key and no registrable domain: the backend does (services/seller_admission).
 *   - Nothing is kept, and nothing it reads is logged.
 */

const {
  createUcpBuyerAgentClient,
  forbiddenHostName,
  forbiddenLiteralHost,
  unwrapToolPayload,
} = require('../ucpBuyerAgentClient');
const { merchantDoorFetchFromEnv, merchantDoorRelayMode } = require('../doorRelay/relayFetch');
const { parsePublicHttpUrl } = require('../publicUrlFetch');
const { isGlobalCatalogResult } = require('./catalogResultMark');
const { normalizeProductHandle, productHandleFromUrl } = require('../ucpLiveOfferRead');

const SKIP = Object.freeze({
  RELAY_OFF: 'relay_off',
  NOT_A_CATALOG_RESULT: 'not_a_catalog_result',
  NO_SELLER_HOST: 'no_seller_host',
  HOST_REFUSED: 'host_refused',
  BAD_INPUT: 'bad_input',
  NO_BUDGET: 'no_budget',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  RELAY_UNAVAILABLE: 'relay_unavailable',
});

/** Below this the three reads cannot finish; the read is skipped rather than started. */
const MIN_BUDGET_MS = 200;
/** The hard ceiling on a caller's budget: this runs inside the request. */
const MAX_BUDGET_MS = 5000;
/** discovery, search_catalog, lookup_catalog. */
const MAX_HOPS = 3;
const MAX_BRAND_LENGTH = 200;

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MARKET_RE = /^[A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function coded(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The seller host a catalog result names, lower case, no trailing dot; null when it names none we can read. */
function sellerHostOf(result) {
  const seller = isPlainObject(result) && isPlainObject(result.seller) ? result.seller : null;
  const raw = seller && typeof seller.domain === 'string' ? seller.domain.trim().toLowerCase().replace(/\.+$/, '') : '';
  return HOST_RE.test(raw) ? raw : null;
}

function variantGid(result) {
  const raw = isPlainObject(result) && typeof result.variant_id === 'string' ? result.variant_id.trim() : '';
  if (/^gid:\/\/shopify\/ProductVariant\/\d{1,20}$/.test(raw)) return raw;
  if (/^\d{1,20}$/.test(raw)) return `gid://shopify/ProductVariant/${raw}`;
  return null;
}

function productIdsOf(result) {
  const out = new Set();
  const id = isPlainObject(result) && typeof result.product_id === 'string' ? result.product_id.trim() : '';
  if (id) out.add(id);
  const m = /^gid:\/\/shopify\/Product\/(\d{1,20})$/.exec(id);
  if (m) out.add(m[1]);
  return out;
}

/** The hop fence, as a yes/no: https, no user info, not an IP literal, not a never-a-merchant name. */
function fenceOk(url) {
  let parsed;
  try { parsed = parsePublicHttpUrl(url, { field: 'merchantEndpoint' }); } catch { return false; }
  return parsed.protocol === 'https:' && !forbiddenHostName(parsed.hostname);
}

/** What a transport failure means here. */
function classifyThrown(error, { deadlineHit }) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  if (deadlineHit || (error && error.name === 'AbortError') || code === 'PIVOTA_RELAY_TIMEOUT') {
    return { skip: SKIP.BUDGET_EXHAUSTED };
  }
  if (code.startsWith('PIVOTA_SSRF')) return { skip: SKIP.HOST_REFUSED };
  if (code === 'PIVOTA_RELAY_UPSTREAM' || /^E[A-Z0-9_]+$/.test(code) || code.startsWith('ERR_TLS')
    || code === 'PIVOTA_REDIRECT_REFUSED' || code === 'PIVOTA_SIZE_CAP' || code === 'PIVOTA_UNSUPPORTED_STATUS') {
    return { notAnswered: true }; // the store's own end: it did not answer readably
  }
  if (code.startsWith('PIVOTA_RELAY')) return { skip: SKIP.RELAY_UNAVAILABLE };
  return { notAnswered: true };
}

function productsOfToolResult(toolResult) {
  if (!isPlainObject(toolResult) || toolResult.ok !== true || toolResult.error) return null;
  const response = isPlainObject(toolResult.response) ? toolResult.response : null;
  if (!response || !isPlainObject(response.result) || response.result.isError === true) return null;
  const payload = unwrapToolPayload(response.result);
  if (!isPlainObject(payload)) return null;
  for (const holder of [payload, payload.catalog, payload.data, payload.result]) {
    if (isPlainObject(holder) && Array.isArray(holder.products)) return holder.products.filter(isPlainObject);
  }
  return null;
}

/** Does the door's own search answer carry the catalog result's product? null: the answer was not readable. */
function brandListedFrom(toolResult, result) {
  const products = productsOfToolResult(toolResult);
  if (!products) return null;
  const ids = productIdsOf(result);
  const handle = productHandleFromUrl(result.url);
  return products.some((p) => {
    const pid = typeof p.id === 'string' ? p.id.trim() : (Number.isInteger(p.id) ? String(p.id) : '');
    if (pid && ids.has(pid)) return true;
    const own = typeof p.handle === 'string' ? normalizeProductHandle(p.handle) : productHandleFromUrl(p.url);
    return Boolean(handle && own && own === handle);
  });
}

/** The variant's currency and availability from the door's own lookup. */
function variantFactsFrom(toolResult, gid) {
  const products = productsOfToolResult(toolResult);
  if (!products) return { currency: null, inStock: null };
  const numeric = gid.replace(/^gid:\/\/shopify\/ProductVariant\//, '');
  for (const p of products) {
    for (const v of Array.isArray(p.variants) ? p.variants.filter(isPlainObject) : []) {
      const vid = typeof v.id === 'string' ? v.id.trim() : (Number.isInteger(v.id) ? String(v.id) : '');
      if (vid !== gid && vid !== numeric) continue;
      const cur = isPlainObject(v.price) && typeof v.price.currency === 'string' ? v.price.currency.trim().toUpperCase() : '';
      const avail = isPlainObject(v.availability) && typeof v.availability.available === 'boolean'
        ? v.availability.available : null;
      return { currency: CURRENCY_RE.test(cur) ? cur : null, inStock: avail };
    }
  }
  // The door answered and does not sell this variant (for this market): not in stock, and no price to read.
  return { currency: null, inStock: false };
}

/**
 * Read one seller's door facts.
 * @param {{ result: object, brand: string, market: string, budgetMs: number }} input
 * @param {{ env?: object, now?: () => number, relayFetchFromEnv?: Function, createClient?: Function }} [deps]
 * @returns {Promise<{ ok: true, seller_host: string, door_facts: object } | { ok: false, skip: string }>}
 */
async function readSellerDoorFacts(input = {}, deps = {}) {
  const env = deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const { result, brand, market, budgetMs } = isPlainObject(input) ? input : {};

  if (!isGlobalCatalogResult(result)) return { ok: false, skip: SKIP.NOT_A_CATALOG_RESULT };
  const host = sellerHostOf(result);
  const gid = variantGid(result);
  if (!host || !gid) return { ok: false, skip: SKIP.NO_SELLER_HOST };
  if (typeof brand !== 'string' || !brand.trim() || brand.length > MAX_BRAND_LENGTH
    || typeof market !== 'string' || !MARKET_RE.test(market)) {
    return { ok: false, skip: SKIP.BAD_INPUT };
  }
  const budget = Number(budgetMs);
  if (!Number.isFinite(budget) || budget < MIN_BUDGET_MS) return { ok: false, skip: SKIP.NO_BUDGET };

  // THE RELAY OR NOTHING. Read before anything that could reach the network is built.
  if (merchantDoorRelayMode(env) !== 'on') return { ok: false, skip: SKIP.RELAY_OFF };
  const relayFetchFromEnv = typeof deps.relayFetchFromEnv === 'function' ? deps.relayFetchFromEnv : merchantDoorFetchFromEnv;
  const relay = relayFetchFromEnv({ env });
  if (typeof relay !== 'function') return { ok: false, skip: SKIP.RELAY_OFF };

  if (forbiddenLiteralHost(host) || forbiddenHostName(host)) return { ok: false, skip: SKIP.HOST_REFUSED };

  const startedAt = now();
  const deadline = startedAt + Math.min(budget, MAX_BUDGET_MS);
  let hops = 0;
  let deadlineHit = false;

  // EVERY HOP: the fence, the hop count, the time left, then the relay. Never a redirect.
  const fencedFetch = async (url, init = {}) => {
    const left = deadline - now();
    if (left <= 0) { deadlineHit = true; throw coded('seller door read out of budget', 'PIVOTA_RELAY_TIMEOUT'); }
    if (!fenceOk(url)) throw coded('merchant endpoint refused by the public-only fence', 'PIVOTA_SSRF_NAME');
    hops += 1;
    if (hops > MAX_HOPS) throw coded('seller door read made too many calls', 'PIVOTA_RELAY_BAD_REQUEST');
    const parsed = parsePublicHttpUrl(url, { field: 'merchantEndpoint' });
    const redirect = init.redirect === 'manual' ? 'manual' : 'error';
    return relay(parsed.toString(), { ...init, redirect, timeoutMs: Math.max(1, Math.floor(left)) });
  };
  const refusingFetch = async () => { throw coded('no non-door fetch in a seller door read', 'PIVOTA_RELAY_BAD_REQUEST'); };
  const createClient = typeof deps.createClient === 'function' ? deps.createClient : createUcpBuyerAgentClient;
  const client = createClient({
    merchantFetchImpl: fencedFetch,
    fetchImpl: refusingFetch,
    allowTokenTier: false,
    retryAttempts: 0,
    timeoutMs: Math.max(1, Math.floor(deadline - now())),
    sleepImpl: async () => {},
  });

  // One deadline over each step, so a hop that ignores its own time cap still cannot outlive the budget.
  const step = (run) => new Promise((resolve, reject) => {
    const left = deadline - now();
    if (left <= 0) { deadlineHit = true; reject(coded('seller door read out of budget', 'PIVOTA_RELAY_TIMEOUT')); return; }
    const timer = setTimeout(() => { deadlineHit = true; reject(coded('seller door read out of budget', 'PIVOTA_RELAY_TIMEOUT')); }, left);
    Promise.resolve().then(run).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
  const readAt = new Date(startedAt).toISOString();
  const answered = (facts) => ({
    ok: true,
    seller_host: host,
    door_facts: { store_answered: true, currency: null, brand_listed: null, brand_in_stock: null, read_at: readAt, ...facts },
  });
  const notAnswered = () => ({
    ok: true,
    seller_host: host,
    door_facts: { store_answered: false, currency: null, brand_listed: null, brand_in_stock: null, read_at: readAt },
  });

  let mcpEndpoint;
  try {
    const found = await step(() => client.discoverEndpoint(`https://${host}`));
    mcpEndpoint = found && found.status === 200 && typeof found.mcpEndpoint === 'string' ? found.mcpEndpoint : null;
  } catch (error) {
    const seen = classifyThrown(error, { deadlineHit });
    return seen.skip ? { ok: false, skip: seen.skip } : notAnswered();
  }
  if (!mcpEndpoint) return notAnswered();
  // The endpoint the profile names is the next hops' host: fenced here, by name, before any call is built for it (the
  // fenced fetch checks it again on each hop). A profile that names a refused endpoint is refused, not unreadable.
  if (!fenceOk(mcpEndpoint)) return { ok: false, skip: SKIP.HOST_REFUSED };

  let brandListed = null;
  try {
    brandListed = brandListedFrom(await step(() => client.searchCatalog(mcpEndpoint, { query: brand.trim() })), result);
  } catch (error) {
    const seen = classifyThrown(error, { deadlineHit });
    if (seen.skip) return { ok: false, skip: seen.skip };
  }

  let variant = { currency: null, inStock: null };
  try {
    variant = variantFactsFrom(
      await step(() => client.lookupCatalog(mcpEndpoint, { ids: [gid], context: { address_country: market } })), gid);
  } catch (error) {
    const seen = classifyThrown(error, { deadlineHit });
    if (seen.skip) return { ok: false, skip: seen.skip };
  }
  return answered({ currency: variant.currency, brand_listed: brandListed, brand_in_stock: variant.inStock });
}

module.exports = {
  readSellerDoorFacts,
  sellerHostOf,
  brandListedFrom,
  variantFactsFrom,
  classifyThrown,
  fenceOk,
  SKIP,
  MIN_BUDGET_MS,
  MAX_BUDGET_MS,
  MAX_HOPS,
};
