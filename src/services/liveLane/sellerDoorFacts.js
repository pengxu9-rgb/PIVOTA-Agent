'use strict';

/*
 * SELLER DOOR FACTS: Amendment 1's LIVE CHECKS (ADR-033), read at a seller's own Shopify UCP door, in the request.
 *
 * WHAT IT ANSWERS. For a seller that a Shopify Global Catalog result names, plus the brand and the buyer's market, it
 * reads that seller's OWN door and returns `door_facts` for the backend's POST /internal/sellers/v1/live-admission:
 *
 *   store_answered   the door's /.well-known/ucp answered 200 and names an MCP endpoint. false: it answered with no
 *                    UCP door (a 3xx, a 4xx other than 429, or a 200 naming no MCP endpoint)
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
 * null for a fact: ONLY a 200 answer that parsed but did not say. The backend holds such a seller for a person, so a
 * TRANSIENT FAULT IS NEVER A NULL: any thrown error on any hop (a timeout, the budget running out, the relay being
 * unavailable, an upstream or TLS fault, a size cap, a refused redirect, a fence refusal) and any tool call whose HTTP
 * status is not 200 (a 429, a 5xx), and a profile read answered 429 or 5xx, is a SKIP: nothing is sent to the backend,
 * no decision, nothing held.
 *
 * WHAT IT NEVER DOES, each held by tests/seller_live_checks.node.test.cjs:
 *   - It reads ONLY through the merchant door relay (MERCHANT_DOOR_RELAY=on, src/services/doorRelay/relayFetch.js).
 *     With the relay off it collects NOTHING and answers { ok: false, skip: 'relay_off' }: no client is built, no
 *     fetch, no DNS lookup. There is no direct-fetch fallback.
 *   - It takes a Global Catalog RESULT OBJECT (one the catalog lane marked where it parsed a catalog answer,
 *     ./catalogResultMark.js), never a host string, and reads only the frozen snapshot taken at that moment: a copy,
 *     a look-alike, or a result changed afterwards cannot point it anywhere else.
 *   - Every hop is fenced before it is handed to the relay: parsePublicHttpUrl (scheme, user info, IP literal) and
 *     forbiddenHostName (our own estate and wildcard-IP names), https only, no redirect followed. The relay applies the
 *     same fence again with its public-only resolver.
 *   - The MCP endpoint the seller's profile names must be on the seller's host, or under the seller host's registrable
 *     domain (src/services/offerSellerIdentity.js registrableBase, used as a fence only; on a shared platform such as
 *     myshopify.com only the seller's own host). Anything else is a skip.
 *   - Within the caller's budget: one deadline for the whole read, each hop given what is left as its time cap, no
 *     retry, at most MAX_HOPS hops.
 *   - It computes no brand key and no selling-domain key: the backend does (services/seller_admission).
 *   - Nothing is kept, and nothing it reads is logged.
 *
 * Its answer object is MARKED (a frozen snapshot of the host, brand, market and facts): the admission client
 * (./sellerAdmissionClient.js) takes only such an object, so the facts it sends are the ones this read collected for
 * that host.
 */

const {
  createUcpBuyerAgentClient,
  forbiddenHostName,
  forbiddenLiteralHost,
  unwrapToolPayload,
} = require('../ucpBuyerAgentClient');
const { merchantDoorFetchFromEnv, merchantDoorRelayMode } = require('../doorRelay/relayFetch');
const { parsePublicHttpUrl } = require('../publicUrlFetch');
const { catalogResultSnapshot } = require('./catalogResultMark');
const { normalizeProductHandle, productHandleFromUrl } = require('../ucpLiveOfferRead');
const { registrableBase } = require('../offerSellerIdentity');

const SKIP = Object.freeze({
  RELAY_OFF: 'relay_off',
  NOT_A_CATALOG_RESULT: 'not_a_catalog_result',
  NO_SELLER_HOST: 'no_seller_host',
  HOST_REFUSED: 'host_refused',
  ENDPOINT_OFF_SELLER: 'endpoint_off_seller',
  BAD_INPUT: 'bad_input',
  NO_BUDGET: 'no_budget',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  RELAY_UNAVAILABLE: 'relay_unavailable',
  DOOR_ERROR: 'door_error',
});

/** Below this the three reads cannot finish; the read is skipped rather than started. */
const MIN_BUDGET_MS = 200;
/** The hard ceiling on a caller's budget: this runs inside the request. */
const MAX_BUDGET_MS = 5000;
/** discovery, search_catalog, lookup_catalog. */
const MAX_HOPS = 3;
const MAX_BRAND_LENGTH = 200;

/** Shared storefront platforms: a tenant's registrable "base" is the platform's, so only the exact host counts. */
const SHARED_PLATFORM_BASES = Object.freeze(new Set([
  'myshopify.com', 'shopify.com', 'wixsite.com', 'bigcartel.com', 'squarespace.com',
]));

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MARKET_RE = /^[A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The answers this module made, each with the frozen snapshot the admission client reads.
const doorReads = new WeakMap();

function coded(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function variantGid(raw) {
  if (/^gid:\/\/shopify\/ProductVariant\/\d{1,20}$/.test(raw)) return raw;
  if (/^\d{1,20}$/.test(raw)) return `gid://shopify/ProductVariant/${raw}`;
  return null;
}

function productIdsOf(id) {
  const out = new Set();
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

/** Is `endpointHost` the seller's host, or under the seller host's registrable domain (never across a platform)? */
function endpointOnSeller(endpointHost, sellerHost) {
  const host = String(endpointHost || '').toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (host === sellerHost) return true;
  const base = registrableBase(sellerHost);
  if (!base || SHARED_PLATFORM_BASES.has(base) || !base.includes('.')) return false;
  return host === base || host.endsWith(`.${base}`);
}

/** What a thrown error means here: always a skip (never a fact). */
function classifyThrown(error, { deadlineHit }) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  if (deadlineHit || (error && error.name === 'AbortError') || code === 'PIVOTA_RELAY_TIMEOUT') {
    return SKIP.BUDGET_EXHAUSTED;
  }
  if (code.startsWith('PIVOTA_SSRF')) return SKIP.HOST_REFUSED;
  if (code.startsWith('PIVOTA_RELAY') && code !== 'PIVOTA_RELAY_UPSTREAM') return SKIP.RELAY_UNAVAILABLE;
  return SKIP.DOOR_ERROR; // the store's end or the path to it failed this time: not a fact about the store
}

class Skip extends Error {
  constructor(reason) { super(reason); this.skip = reason; }
}

/** The products of a 200 tool answer, or null when it parsed but did not say. A non-200 answer is a skip. */
function productsOfToolResult(toolResult) {
  if (!isPlainObject(toolResult) || toolResult.ok !== true) throw new Skip(SKIP.DOOR_ERROR);
  if (toolResult.error) return null;
  const response = isPlainObject(toolResult.response) ? toolResult.response : null;
  if (!response || !isPlainObject(response.result) || response.result.isError === true) return null;
  const payload = unwrapToolPayload(response.result);
  if (!isPlainObject(payload)) return null;
  for (const holder of [payload, payload.catalog, payload.data, payload.result]) {
    if (isPlainObject(holder) && Array.isArray(holder.products)) return holder.products.filter(isPlainObject);
  }
  return null;
}

/** Does the door's own search answer carry the catalog result's product? null: the answer did not say. */
function brandListedFrom(toolResult, snap) {
  const products = productsOfToolResult(toolResult);
  if (!products) return null;
  const ids = productIdsOf(snap.product_id);
  const handle = productHandleFromUrl(snap.url);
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

function skipped(reason) {
  return { ok: false, skip: reason };
}

function answered(snapshot) {
  const out = { ok: true, seller_host: snapshot.host, door_facts: { ...snapshot.door_facts } };
  doorReads.set(out, Object.freeze({ ...snapshot, door_facts: Object.freeze({ ...snapshot.door_facts }) }));
  return out;
}

/** The frozen snapshot of an answer readSellerDoorFacts made ({host, brand, market, door_facts}), else null. */
function doorReadSnapshot(value) {
  return isPlainObject(value) ? (doorReads.get(value) || null) : null;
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

  const snap = catalogResultSnapshot(result);
  if (!snap) return skipped(SKIP.NOT_A_CATALOG_RESULT);
  const host = HOST_RE.test(snap.host) ? snap.host : null;
  const gid = variantGid(snap.variant_id);
  if (!host || !gid) return skipped(SKIP.NO_SELLER_HOST);
  if (typeof brand !== 'string' || !brand.trim() || brand.length > MAX_BRAND_LENGTH
    || typeof market !== 'string' || !MARKET_RE.test(market)) {
    return skipped(SKIP.BAD_INPUT);
  }
  const budget = Number(budgetMs);
  if (!Number.isFinite(budget) || budget < MIN_BUDGET_MS) return skipped(SKIP.NO_BUDGET);

  // THE RELAY OR NOTHING. Read before anything that could reach the network is built.
  if (merchantDoorRelayMode(env) !== 'on') return skipped(SKIP.RELAY_OFF);
  const relayFetchFromEnv = typeof deps.relayFetchFromEnv === 'function' ? deps.relayFetchFromEnv : merchantDoorFetchFromEnv;
  const relay = relayFetchFromEnv({ env });
  if (typeof relay !== 'function') return skipped(SKIP.RELAY_OFF);

  if (forbiddenLiteralHost(host) || forbiddenHostName(host)) return skipped(SKIP.HOST_REFUSED);

  const startedAt = now();
  const deadline = startedAt + Math.min(budget, MAX_BUDGET_MS);
  let hops = 0;
  let deadlineHit = false;

  // EVERY HOP: the time left, the fence, the hop count, then the relay. Never a redirect.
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
  const base = { host, brand: brand.trim(), market };
  const facts = (over) => answered({
    ...base,
    door_facts: { store_answered: true, currency: null, brand_listed: null, brand_in_stock: null, read_at: readAt, ...over },
  });

  try {
    const found = await step(() => client.discoverEndpoint(`https://${host}`));
    const status = Number(found && found.status);
    if (status === 429 || status >= 500 || !Number.isFinite(status)) return skipped(SKIP.DOOR_ERROR);
    const mcpEndpoint = status === 200 && typeof found.mcpEndpoint === 'string' ? found.mcpEndpoint : null;
    if (!mcpEndpoint) return facts({ store_answered: false });
    // The endpoint the profile names is the next hops' host: fenced here, by name and against the seller, before
    // any call is built for it (the fenced fetch checks the name again on each hop).
    if (!fenceOk(mcpEndpoint)) return skipped(SKIP.HOST_REFUSED);
    if (!endpointOnSeller(new URL(mcpEndpoint).hostname, host)) return skipped(SKIP.ENDPOINT_OFF_SELLER);

    const brandListed = brandListedFrom(
      await step(() => client.searchCatalog(mcpEndpoint, { query: base.brand })), snap);
    const variant = variantFactsFrom(
      await step(() => client.lookupCatalog(mcpEndpoint, { ids: [gid], context: { address_country: market } })), gid);
    return facts({ currency: variant.currency, brand_listed: brandListed, brand_in_stock: variant.inStock });
  } catch (error) {
    if (error instanceof Skip) return skipped(error.skip);
    return skipped(classifyThrown(error, { deadlineHit }));
  }
}

module.exports = {
  readSellerDoorFacts,
  doorReadSnapshot,
  brandListedFrom,
  variantFactsFrom,
  classifyThrown,
  endpointOnSeller,
  fenceOk,
  SKIP,
  MIN_BUDGET_MS,
  MAX_BUDGET_MS,
  MAX_HOPS,
  SHARED_PLATFORM_BASES,
};
