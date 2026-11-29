'use strict';

/*
 * SELLER DOOR FACTS: Amendment 1's LIVE CHECKS (ADR-033), read at a seller's own Shopify UCP door, in the request.
 *
 * WHAT IT ANSWERS. For a seller that a Shopify Global Catalog result names, plus the brand and the buyer's market, it
 * reads that seller's OWN door and returns `door_facts` for the backend's POST /internal/sellers/v1/live-admission:
 *
 *   store_answered   the door's /.well-known/ucp answered 200 and names an MCP endpoint. false: it answered that it
 *                    has no UCP door (404 or 410, or a 200 naming no MCP endpoint). Any other status (a 3xx, a 401
 *                    or 403, a 429, a 5xx) says nothing about the store's door: a skip
 *   currency         the currency the door prices the result's own variant in, for the market
 *                    (lookup_catalog with context.address_country). A store that does not sell to that country
 *                    answers its own currency without saying so (src/services/ucpLiveOfferRead.js), which is why
 *                    the backend compares it with the market's, never this module.
 *   brand_listed     the door's own search_catalog for the brand returns the catalog result's product (same product
 *                    id, or the same product handle). The store lists it under the brand in its own listings. false
 *                    ONLY when the search COMPLETED without it: up to MAX_SEARCH_PAGES pages of SEARCH_PAGE_LIMIT,
 *                    within the budget. More pages left after the last one read, a full page with no cursor, or the
 *                    budget running out is a skip, never a false. The page shape read (an assumption: this repo
 *                    holds no captured paged answer): the request's catalog.pagination {limit, cursor}; the answer's
 *                    pagination {has_next_page, cursor | next_cursor | end_cursor}; an answer with no pagination is
 *                    complete when it returns fewer than the limit.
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
 *     domain. That domain is read as the backend's seller key reads it, as a fence only: under one of
 *     SELLER_SUFFIXES (the backend's services/seller_admission/domain.py SELLER_SUFFIXES, i.e.
 *     brand_claim_service._PUBLIC_SUFFIXES and deal_code_capture_writer.EXTRA_SHARED_HOSTS: platforms like
 *     myshopify.com and vercel.app, registries like com.ar) a tenant is its own registrable name; otherwise
 *     src/services/offerSellerIdentity.js registrableBase. Anything else is a skip.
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
  SEARCH_INCOMPLETE: 'search_incomplete',
});

/** Below this the three reads cannot finish; the read is skipped rather than started. */
const MIN_BUDGET_MS = 200;
/** The hard ceiling on a caller's budget: this runs inside the request. */
const MAX_BUDGET_MS = 5000;
/** search_catalog pages read before the search counts as incomplete (a skip). */
const MAX_SEARCH_PAGES = 3;
const SEARCH_PAGE_LIMIT = 50;
/** discovery, up to MAX_SEARCH_PAGES search_catalog pages, lookup_catalog. */
const MAX_HOPS = 2 + MAX_SEARCH_PAGES;
const MAX_BRAND_LENGTH = 200;

/**
 * THE ONE SHARED-HOST LIST: a copy of the backend's services/seller_admission/domain.py SELLER_SUFFIXES (P1), which is
 * brand_claim_service._PUBLIC_SUFFIXES plus deal_code_capture_writer.EXTRA_SHARED_HOSTS. Under one of these a tenant
 * is its own registrable name. Keep the two equal (no cross-repo pin exists yet).
 */
const SELLER_SUFFIXES = Object.freeze(new Set([
  'ac.jp', 'ac.uk', 'bigcartel.com', 'co.id', 'co.il', 'co.in', 'co.jp', 'co.kr', 'co.nz', 'co.th', 'co.uk', 'co.za',
  'com.ar', 'com.au', 'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.my', 'com.ph', 'com.sg', 'com.tr', 'com.tw',
  'com.vn', 'company.site', 'github.io', 'go.jp', 'go.kr', 'gov.uk', 'herokuapp.com', 'me.uk', 'mybigcommerce.com',
  'myshopify.com', 'ne.jp', 'ne.kr', 'net.au', 'netlify.app', 'or.jp', 'or.kr', 'org.au', 'org.uk', 'shop.app',
  'shopify.com', 'shopifypreview.com', 'square.site', 'squarespace.com', 'vercel.app', 'wixsite.com',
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

/** The seller host's registrable domain, as the fence reads it: a tenant under SELLER_SUFFIXES is its own. */
function sellerRegistrable(sellerHost) {
  const labels = String(sellerHost || '').split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join('.');
  if (SELLER_SUFFIXES.has(lastTwo)) return labels.length >= 3 ? labels.slice(-3).join('.') : null;
  const base = registrableBase(sellerHost);
  return base && base.includes('.') ? base : null;
}

/** Is `endpointHost` the seller's host, or under the seller host's registrable domain (never across a tenant)? */
function endpointOnSeller(endpointHost, sellerHost) {
  const host = String(endpointHost || '').toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (host === sellerHost) return true;
  const reg = sellerRegistrable(sellerHost);
  if (!reg) return false;
  return host === reg || host.endsWith(`.${reg}`);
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

/** A 200 tool answer's payload, or null when it parsed but did not say. A non-200 answer is a skip. */
function payloadOfToolResult(toolResult) {
  if (!isPlainObject(toolResult) || toolResult.ok !== true) throw new Skip(SKIP.DOOR_ERROR);
  if (toolResult.error) return null;
  const response = isPlainObject(toolResult.response) ? toolResult.response : null;
  if (!response || !isPlainObject(response.result) || response.result.isError === true) return null;
  const payload = unwrapToolPayload(response.result);
  return isPlainObject(payload) ? payload : null;
}

function productsOfPayload(payload) {
  if (!payload) return null;
  for (const holder of [payload, payload.catalog, payload.data, payload.result]) {
    if (isPlainObject(holder) && Array.isArray(holder.products)) return holder.products.filter(isPlainObject);
  }
  return null;
}

function productsOfToolResult(toolResult) {
  return productsOfPayload(payloadOfToolResult(toolResult));
}

/** The answer's paging: { hasNext: true|false|undefined, cursor: string|null }. */
function paginationOf(payload) {
  const holder = [payload.pagination, isPlainObject(payload.catalog) ? payload.catalog.pagination : undefined]
    .find(isPlainObject);
  if (!holder) return { hasNext: undefined, cursor: null };
  const cursor = [holder.cursor, holder.next_cursor, holder.end_cursor].find((c) => typeof c === 'string' && c.trim());
  return { hasNext: typeof holder.has_next_page === 'boolean' ? holder.has_next_page : undefined, cursor: cursor || null };
}

function matchesResult(snap) {
  const ids = productIdsOf(snap.product_id);
  const handle = productHandleFromUrl(snap.url);
  return (p) => {
    const pid = typeof p.id === 'string' ? p.id.trim() : (Number.isInteger(p.id) ? String(p.id) : '');
    if (pid && ids.has(pid)) return true;
    const own = typeof p.handle === 'string' ? normalizeProductHandle(p.handle) : productHandleFromUrl(p.url);
    return Boolean(handle && own && own === handle);
  };
}

/**
 * Does the door's own search for the brand list the catalog result's product? true: a page has it. false: the search
 * COMPLETED without it. null: a 200 page that did not say. A search left incomplete (pages remain after the last one
 * read, or a full page with no cursor) is a skip; the budget running out is a skip through `step`.
 */
async function brandListedFromSearch(client, mcpEndpoint, query, snap, step) {
  const match = matchesResult(snap);
  let cursor = null;
  for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
    const pagination = cursor ? { limit: SEARCH_PAGE_LIMIT, cursor } : { limit: SEARCH_PAGE_LIMIT };
    const payload = payloadOfToolResult(await step(() => client.searchCatalog(mcpEndpoint, { query, pagination })));
    const products = productsOfPayload(payload);
    if (!products) return null;
    if (products.some(match)) return true;
    const { hasNext, cursor: next } = paginationOf(payload);
    const more = hasNext === true || (hasNext === undefined && products.length >= SEARCH_PAGE_LIMIT);
    if (!more) return false;
    if (!next) throw new Skip(SKIP.SEARCH_INCOMPLETE);
    cursor = next;
  }
  throw new Skip(SKIP.SEARCH_INCOMPLETE);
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
    // 404 / 410: the store has no UCP door. Any other status but 200 says nothing about the door: a skip.
    if (status === 404 || status === 410) return facts({ store_answered: false });
    if (status !== 200) return skipped(SKIP.DOOR_ERROR);
    const mcpEndpoint = typeof found.mcpEndpoint === 'string' ? found.mcpEndpoint : null;
    if (!mcpEndpoint) return facts({ store_answered: false });
    // The endpoint the profile names is the next hops' host: fenced here, by name and against the seller, before
    // any call is built for it (the fenced fetch checks the name again on each hop).
    if (!fenceOk(mcpEndpoint)) return skipped(SKIP.HOST_REFUSED);
    if (!endpointOnSeller(new URL(mcpEndpoint).hostname, host)) return skipped(SKIP.ENDPOINT_OFF_SELLER);

    const brandListed = await brandListedFromSearch(client, mcpEndpoint, base.brand, snap, step);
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
  paginationOf,
  sellerRegistrable,
  variantFactsFrom,
  classifyThrown,
  endpointOnSeller,
  fenceOk,
  SKIP,
  MIN_BUDGET_MS,
  MAX_BUDGET_MS,
  MAX_HOPS,
  MAX_SEARCH_PAGES,
  SEARCH_PAGE_LIMIT,
  SELLER_SUFFIXES,
};
