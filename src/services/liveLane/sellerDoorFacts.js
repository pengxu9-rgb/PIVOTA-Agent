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
 *                    budget running out is a skip, never a false. A page counts as the LAST one only when it says
 *                    has_next_page === false: an answer with no paging information is a skip even with fewer than
 *                    the limit, since a door may cap its own page size. The page shape read (an assumption: this repo
 *                    holds no captured paged answer): the request's catalog.pagination {limit, cursor}; the answer's
 *                    pagination {has_next_page, cursor | next_cursor | end_cursor}.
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
 *     domain, read by ./sellerRegistrableHost.js (the live lane's own, as the backend's seller key reads it, as a
 *     fence only: a tenant of a shared host or a name under a registry suffix is its own registrable name). The shared
 *     src/services/offerSellerIdentity.js registrableBase is not used. Anything else is a skip.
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
const {
  merchantDoorFetchFromEnv,
  merchantDoorRelayMode,
  validRelayOrigin,
  MERCHANT_DOOR_RELAY_URL_ENV,
} = require('../doorRelay/relayFetch');
const { parsePublicHttpUrl } = require('../publicUrlFetch');
const { catalogResultSnapshot } = require('./catalogResultMark');
const { normalizeProductHandle, productHandleFromUrl } = require('../ucpLiveOfferRead');
const { sellerRegistrableHost } = require('./sellerRegistrableHost');
const { majorUnitsOf } = require('../merchantVariantSource');
const { parseLink, storeId } = require('./liveListingRules');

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
  // readSellerDoorListing only:
  NO_LINK_HOST: 'no_link_host',
  NO_DOOR: 'no_ucp_door',
  PAIR_UNKNOWN: 'pair_unknown',
  LOOKUP_UNREADABLE: 'lookup_unreadable',
  STOPPED: 'door_stopped_429_403',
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
/** readSellerDoorListing: discovery, then ONE lookup_catalog for every variant found at that host. */
const MAX_LISTING_HOPS = 2;
const MAX_LISTING_IDS = 10;
const MAX_LISTING_OPTIONS = 8;

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MARKET_RE = /^[A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The answers this module made, each with the frozen snapshot the admission client reads.
const doorReads = new WeakMap();
// The listing answers, each with its frozen snapshot (listingAdmissionReads reads only that).
const listingReads = new WeakMap();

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

/** Is `endpointHost` the seller's host, or under the seller host's registrable domain (never across a tenant)? */
function endpointOnSeller(endpointHost, sellerHost) {
  const host = String(endpointHost || '').toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (host === sellerHost) return true;
  const reg = sellerRegistrableHost(sellerHost);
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
 * COMPLETED without it (a page said has_next_page === false). null: a 200 page that did not say. A search left
 * incomplete (pages remain after the last one read, a page with no paging information, or more pages and no cursor)
 * is a skip; the budget running out is a skip through `step`.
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
    // Complete only on an explicit last page: a door may cap its own page size, so a short page proves nothing.
    if (hasNext === false) return false;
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
 * One bounded read of one seller's door: the only transport is the relay, behind the fence, the hop count and one
 * deadline. Returns { client, step, startedAt, hops(), deadlineHit() }.
 */
function openDoorSession({ relay, now, budget, maxHops, createClient }) {
  const startedAt = now();
  const deadline = startedAt + Math.min(budget, MAX_BUDGET_MS);
  let hops = 0;
  let deadlineHit = false;

  // EVERY HOP: the time left, the fence, the hop count, then the relay. Never a redirect.
  const fencedFetch = async (url, init = {}) => {
    const left = deadline - now();
    if (left <= 0) { deadlineHit = true; throw coded('seller door read out of budget', 'PIVOTA_RELAY_TIMEOUT'); }
    if (!fenceOk(url)) throw coded('merchant endpoint refused by the public-only fence', 'PIVOTA_SSRF_NAME');
    if (hops >= maxHops) throw coded('seller door read made too many calls', 'PIVOTA_RELAY_BAD_REQUEST');
    hops += 1;
    const parsed = parsePublicHttpUrl(url, { field: 'merchantEndpoint' });
    const redirect = init.redirect === 'manual' ? 'manual' : 'error';
    return relay(parsed.toString(), { ...init, redirect, timeoutMs: Math.max(1, Math.floor(left)) });
  };
  const refusingFetch = async () => { throw coded('no non-door fetch in a seller door read', 'PIVOTA_RELAY_BAD_REQUEST'); };
  const build = typeof createClient === 'function' ? createClient : createUcpBuyerAgentClient;
  const client = build({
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
  return { client, step, startedAt, hops: () => hops, deadlineHit: () => deadlineHit };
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

  const session = openDoorSession({ relay, now, budget, maxHops: MAX_HOPS, createClient: deps.createClient });
  const { client, step } = session;
  const readAt = new Date(session.startedAt).toISOString();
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
    return skipped(classifyThrown(error, { deadlineHit: session.deadlineHit() }));
  }
}

// --- the door's listing of the variants a catalog answer found ---------------------------------------------------

/** Can a seller's door be read at all here: the relay on, with a usable URL? Reads settings only. */
function doorReadsReady(env = process.env) {
  return merchantDoorRelayMode(env) === 'on' && Boolean(validRelayOrigin(env && env[MERCHANT_DOOR_RELAY_URL_ENV]));
}

/**
 * What one listing read asks: { host, sellerHost, numbers }, or { skip }. Every result must be one the catalog lane
 * marked, of ONE seller and ONE link domain, each naming a different variant. `host` is the LINK's host, where the
 * discovery starts; `sellerHost` is the seller.domain the catalog gave.
 */
function listingRequest(results) {
  if (!Array.isArray(results) || results.length < 1 || results.length > MAX_LISTING_IDS) return { skip: SKIP.BAD_INPUT };
  const snaps = results.map((r) => catalogResultSnapshot(r));
  if (snaps.some((s) => !s)) return { skip: SKIP.NOT_A_CATALOG_RESULT };
  const links = snaps.map((s) => parseLink(s.url));
  if (links.some((l) => l.problem)) return { skip: SKIP.NO_LINK_HOST };
  const sellerHost = snaps[0].host;
  if (!HOST_RE.test(sellerHost)) return { skip: SKIP.NO_SELLER_HOST };
  const host = links[0].host;
  const domain = sellerRegistrableHost(host);
  if (!domain) return { skip: SKIP.NO_LINK_HOST };
  const numbers = snaps.map((s) => storeId(s.variant_id, 'ProductVariant').id);
  const oneSeller = snaps.every((s) => s.host === sellerHost) && links.every((l) => sellerRegistrableHost(l.host) === domain);
  if (!oneSeller || numbers.some((n) => !n) || new Set(numbers).size !== numbers.length) return { skip: SKIP.BAD_INPUT };
  return { host, sellerHost, numbers };
}

/**
 * Do the link's host and the catalog's seller.domain belong to one seller, as this profile states it?
 *   'same'    they are one registrable domain, and the endpoint is on it (the fence of readSellerDoorFacts)
 *   'proven'  THE ONE EXCEPTION TO THAT FENCE: they are two, and the LINK host's own profile names an MCP endpoint on
 *             exactly the seller.domain (no subdomain of it, no port). The discovery started at the link's host, so it
 *             is the public domain itself that states the pair. The reverse is never read: no discovery starts at a
 *             seller.domain that is not the link's, and a platform tenant's profile (a *.myshopify.com link) cannot
 *             name a public domain as its own
 *   null      anything else: the pair is not stated. A redirect states nothing (none is followed)
 */
function pairStated({ endpoint, host, sellerHost }) {
  const endpointHost = endpoint.hostname.toLowerCase().replace(/\.+$/, '');
  const onePublicDomain = host === sellerHost || sellerRegistrableHost(host) === sellerRegistrableHost(sellerHost);
  if (onePublicDomain) return endpointOnSeller(endpointHost, host) ? 'same' : null;
  const publicLink = !host.endsWith('.myshopify.com');
  const onSellerDomain = endpointHost === sellerHost && endpoint.port === '' && sellerRegistrableHost(sellerHost) !== null;
  return publicLink && onSellerDomain ? 'proven' : null;
}

const textOf = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The first image URL a product or a variant carries, or null. */
function imageUrlOf(product, variant) {
  for (const holder of [variant, product]) {
    if (textOf(holder.image_url)) return textOf(holder.image_url);
    for (const one of [holder.image, holder.featured_image]) {
      if (isPlainObject(one) && textOf(one.url)) return textOf(one.url);
    }
    for (const list of [holder.images, holder.media]) {
      const first = Array.isArray(list) ? list.find((i) => isPlainObject(i) && textOf(i.url)) : null;
      if (first) return textOf(first.url);
    }
  }
  return null;
}

function brandOf(product) {
  return textOf(product.vendor) || textOf(product.brand) || (isPlainObject(product.brand) ? textOf(product.brand.name) : null);
}

/** The variant's options as [{ name, value }], text only. */
function optionsOf(variant) {
  const list = [variant.options, variant.selected_options].find(Array.isArray) || [];
  return list.filter(isPlainObject).slice(0, MAX_LISTING_OPTIONS)
    .map((o) => ({ name: textOf(o.name), value: textOf(o.value) || textOf(o.label) }))
    .filter((o) => o.name && o.value);
}

/** One listed variant, every fact the DOOR's own (nothing of the catalog's). */
function listedVariant(product, variant, number) {
  const money = majorUnitsOf(variant.price);
  const currency = isPlainObject(variant.price) ? textOf(variant.price.currency) : null;
  const available = isPlainObject(variant.availability) ? variant.availability.available : null;
  const productId = storeId(product.id, 'Product');
  const options = optionsOf(variant);
  return Object.freeze({
    state: 'listed',
    variant_id: number,
    product_id: productId.id,
    product_id_shape: productId.shape,
    price: money ? money.amount : null,
    currency: currency && CURRENCY_RE.test(currency.toUpperCase()) ? currency.toUpperCase() : null,
    in_stock: typeof available === 'boolean' ? available : null,
    url: textOf(variant.url) || textOf(product.url),
    checkout_url: textOf(variant.checkout_url),
    title: textOf(product.title),
    variant_title: textOf(variant.title) || textOf(options.map((o) => o.value).join(' / ')),
    brand: brandOf(product),
    options: Object.freeze(options),
    image_url: imageUrlOf(product, variant),
  });
}

/** For each number asked, in order: the one listing the door answered, or that it answered none (or more than one). */
function listedVariants(products, numbers) {
  const hits = new Map(numbers.map((n) => [n, []]));
  for (const product of products) {
    for (const variant of Array.isArray(product.variants) ? product.variants.filter(isPlainObject) : []) {
      const list = hits.get(storeId(variant.id, 'ProductVariant').id);
      if (list) list.push([product, variant]);
    }
  }
  return numbers.map((n) => {
    const found = hits.get(n);
    if (found.length === 0) return Object.freeze({ state: 'not_found', variant_id: n });
    if (found.length > 1) return Object.freeze({ state: 'ambiguous', variant_id: n });
    return listedVariant(found[0][0], found[0][1], n);
  });
}

/** A 429, a 430 or a 403 from the store: it asked not to be called (the caller stops visiting it). Else null. */
function refusedStatus(status) {
  return status === 429 || status === 430 || status === 403 ? SKIP.STOPPED : null;
}

/** The profile read's MCP endpoint (a URL) and the pair it states, or a thrown Skip. */
function endpointOfProfile(found, asked) {
  const status = Number(found && found.status);
  if (refusedStatus(status)) throw new Skip(SKIP.STOPPED);
  if (status === 404 || status === 410) throw new Skip(SKIP.NO_DOOR);
  if (status !== 200) throw new Skip(SKIP.DOOR_ERROR);
  if (typeof found.mcpEndpoint !== 'string' || !found.mcpEndpoint) throw new Skip(SKIP.NO_DOOR);
  if (!fenceOk(found.mcpEndpoint)) throw new Skip(SKIP.HOST_REFUSED);
  const endpoint = new URL(found.mcpEndpoint);
  const pair = pairStated({ endpoint, host: asked.host, sellerHost: asked.sellerHost });
  if (pair) return { endpoint: found.mcpEndpoint, pair };
  const oneDomain = asked.host === asked.sellerHost
    || sellerRegistrableHost(asked.host) === sellerRegistrableHost(asked.sellerHost);
  throw new Skip(oneDomain ? SKIP.ENDPOINT_OFF_SELLER : SKIP.PAIR_UNKNOWN);
}

/**
 * THE DOOR'S OWN LISTING of every variant a catalog answer found at one host: /.well-known/ucp, then ONE lookup_catalog
 * for all of them (at most MAX_LISTING_IDS ids), priced for `market`. No brand, no query and no partner text is sent:
 * variant ids and a country only. The relay, the fences, the budget and the redirects are readSellerDoorFacts' own.
 *
 * The discovery starts at the LINK's host (the page the buyer would open), never at the seller.domain the catalog gave.
 * Only then may the MCP endpoint sit on that seller.domain (pairStated: 'proven'); every other fence is unchanged.
 *
 * @param {{ results: object[], market: string, budgetMs: number }} input  results the catalog lane marked
 * @param {{ env?: object, now?: () => number, relayFetchFromEnv?: Function, createClient?: Function }} [deps]
 * @returns {Promise<{ ok: true, host, seller_host, pair, http, hops, variants: object[] }
 *                  | { ok: false, skip: string, http, hops }>}
 *   `variants` is in the order of `results`. `http` is the status of each hop answered ({ profile, lookup }, null when
 *   it was not). Never rejects.
 */
async function readSellerDoorListing(input = {}, deps = {}) {
  const env = deps.env || process.env;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const { results, market, budgetMs } = isPlainObject(input) ? input : {};
  const http = { profile: null, lookup: null };
  let session = null;
  const skip = (reason) => ({ ...skipped(reason), http, hops: session ? session.hops() : 0 });

  const asked = listingRequest(results);
  if (asked.skip) return skip(asked.skip);
  if (typeof market !== 'string' || !MARKET_RE.test(market)) return skip(SKIP.BAD_INPUT);
  const budget = Number(budgetMs);
  if (!Number.isFinite(budget) || budget < MIN_BUDGET_MS) return skip(SKIP.NO_BUDGET);
  // THE RELAY OR NOTHING, as in readSellerDoorFacts: read before anything that could reach the network is built.
  if (merchantDoorRelayMode(env) !== 'on') return skip(SKIP.RELAY_OFF);
  const relayFetchFromEnv = typeof deps.relayFetchFromEnv === 'function' ? deps.relayFetchFromEnv : merchantDoorFetchFromEnv;
  const relay = relayFetchFromEnv({ env });
  if (typeof relay !== 'function') return skip(SKIP.RELAY_OFF);
  if (forbiddenLiteralHost(asked.host) || forbiddenHostName(asked.host)) return skip(SKIP.HOST_REFUSED);

  try {
    session = openDoorSession({ relay, now, budget, maxHops: MAX_LISTING_HOPS, createClient: deps.createClient });
    const { client, step } = session;
    const found = await step(() => client.discoverEndpoint(`https://${asked.host}`));
    http.profile = Number.isInteger(found && found.status) ? found.status : null;
    const door = endpointOfProfile(found, asked);
    const answer = await step(() => client.lookupCatalog(door.endpoint, {
      ids: asked.numbers.map((n) => `gid://shopify/ProductVariant/${n}`),
      context: { address_country: market },
    }));
    http.lookup = Number.isInteger(answer && answer.status) ? answer.status : null;
    if (refusedStatus(http.lookup)) return skip(SKIP.STOPPED);
    const products = productsOfToolResult(answer);
    if (!products) return skip(SKIP.LOOKUP_UNREADABLE);
    return listingAnswer({
      host: asked.host,
      seller_host: asked.sellerHost,
      pair: door.pair,
      market,
      read_at: new Date(session.startedAt).toISOString(),
      variants: Object.freeze(listedVariants(products, asked.numbers)),
    }, http, session.hops());
  } catch (error) {
    if (error instanceof Skip) return skip(error.skip);
    return skip(classifyThrown(error, { deadlineHit: session ? session.deadlineHit() : false }));
  }
}

function listingAnswer(snapshot, http, hops) {
  const out = { ok: true, host: snapshot.host, seller_host: snapshot.seller_host, pair: snapshot.pair, http, hops, variants: snapshot.variants };
  listingReads.set(out, Object.freeze(snapshot));
  return out;
}

/** True when any is in stock, false when every one says it is not, else null. */
function stockOf(variants) {
  if (variants.some((v) => v.in_stock === true)) return true;
  return variants.every((v) => v.in_stock === false) ? false : null;
}

/**
 * The admission inputs of one listing read, for the variants named by number: one marked door read for each seller key
 * (the link's host, and the seller.domain too when the profile proved the pair). `brand_listed` is ALWAYS null: the
 * listing read makes no brand search. The backend reads a null as unreadable and never admits on it.
 */
function listingAdmissionReads(read, { brand, variantIds } = {}) {
  const snap = isPlainObject(read) ? listingReads.get(read) : null;
  if (!snap || typeof brand !== 'string' || !brand.trim() || brand.length > MAX_BRAND_LENGTH) return [];
  const wanted = new Set(Array.isArray(variantIds) ? variantIds : []);
  const chosen = snap.variants.filter((v) => v.state === 'listed' && wanted.has(v.variant_id));
  if (!chosen.length) return [];
  const currencies = [...new Set(chosen.map((v) => v.currency))];
  const doorFacts = {
    store_answered: true,
    currency: currencies.length === 1 ? currencies[0] : null,
    brand_listed: null,
    brand_in_stock: stockOf(chosen),
    read_at: snap.read_at,
  };
  const hosts = snap.pair === 'proven' ? [snap.host, snap.seller_host] : [snap.host];
  return hosts.map((host) => answered({ host, brand: brand.trim(), market: snap.market, door_facts: { ...doorFacts } }));
}

module.exports = {
  readSellerDoorFacts,
  readSellerDoorListing,
  listingAdmissionReads,
  doorReadsReady,
  pairStated,
  doorReadSnapshot,
  paginationOf,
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
  MAX_LISTING_HOPS,
  MAX_LISTING_IDS,
};
