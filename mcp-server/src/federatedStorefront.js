// Single, anonymous Shopify read. Eligibility and external query permission
// belong to the caller. A redirect, another shop or another market ends the read.
import { incompleteCatalog, observeProduct } from "./catalogOptionProof.js";
import network from "../../src/services/ucpBuyerAgentClient.js";
import catalogQuery from "../../src/services/catalogSearchQuery.js";
import { isoMinorUnitExponent } from "../../safety-kernel/src/money.js";
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { discoveryHost } from "./federatedCatalogMatch.js";
import { HostCommerceError } from "./hostCommerceError.js";

const VERSION = "2026-04";
const TIMEOUT_MS = 2000;
const MAX_BYTES = 512 * 1024;
// Like shopifyVariantResolver, honor the configured merchant relay. Both
// paths use the public-only socket lookup, with no direct fallback on error.
const storefrontFetch = network.createMerchantDoorFetch(undefined, { timeoutMs: TIMEOUT_MS });
const QUERY = `query DiscoverProducts($country: CountryCode!, $q: String!, $first: Int!) @inContext(country: $country) {
  shop { id name primaryDomain { host } }
  localization { country { isoCode currency { isoCode } } }
  products(first: $first, query: $q, sortKey: RELEVANCE) {
    nodes {
      id title vendor handle onlineStoreUrl requiresSellingPlan options { name }
      variants(first: 100) {
        pageInfo { hasNextPage }
        nodes { id title availableForSale price { amount currencyCode } selectedOptions { name value } }
      }
    }
  }
}`;

function unavailable() {
  return new HostCommerceError("SHOPIFY_CATALOG_UNAVAILABLE", "This storefront response was unavailable or could not be verified.");
}

// The pinned transport caps the wire response. Also bound the bytes consumed by
// the JSON decoder (including the Global Catalog fetch after decompression).
export async function readDiscoveryJson(response) {
  if (Number(response.headers?.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw unavailable();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

// Storefront reports major units. Reject precision loss rather than rounding
// or using payment-provider exponents to interpret an informational price.
function amountMinor(value, currency) {
  if (typeof value !== "string" || !/^\d{1,15}(?:\.\d{1,12})?$/.test(value)) return null;
  const [units, fraction = ""] = value.split(".");
  const digits = isoMinorUnitExponent(currency);
  if (/[1-9]/.test(fraction.slice(digits))) return null;
  const amount = Number(units + fraction.slice(0, digits).padEnd(digits, "0"));
  return Number.isSafeInteger(amount) ? amount : null;
}

const label = s => typeof s === "string" && s.length <= 255 && !/[\p{C}<>]/u.test(s) && !!s.trim();
function productOf(row, seller, currency, market) {
  if (!label(row?.id) || !/^gid:\/\/shopify\/Product\/[1-9]\d{0,19}$/.test(row.id)
      || !label(row.title) || !label(row.vendor) || row.requiresSellingPlan !== false
      || !label(row.handle) || !/^[a-z0-9][a-z0-9_.-]{0,199}$/i.test(row.handle)
      || typeof row.onlineStoreUrl !== "string" || row.onlineStoreUrl.length > 2048) return null;
  const page = /^https:\/\/([A-Za-z0-9.-]+)\/(?:[a-z]{2}(?:-[A-Z]{2})?\/)?products\/([A-Za-z0-9_.-]+)\/?$/.exec(row.onlineStoreUrl);
  if (!page || page[2] !== row.handle || discoveryHost(page[1]) !== discoveryHost(seller.domain)) return null;
  const rows = row.variants?.nodes;
  if (!Array.isArray(rows) || !rows.length || rows.length > 100 || row.variants.pageInfo?.hasNextPage !== false) return null;
  const variants = [];
  const seen = new Set();
  for (const node of rows) {
    const amount = amountMinor(node?.price?.amount, currency);
    if (amount === null || node.price.currencyCode !== currency || typeof node.availableForSale !== "boolean"
        || !label(node.id) || !/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/.test(node.id) || seen.has(node.id)
        || !label(node.title) || !Array.isArray(node.selectedOptions) || node.selectedOptions.length > 8 ||
        node.selectedOptions.some(o => !label(o?.name) || o.name.length > 64 || !label(o.value) || o.value.length > 128)) return null;
    seen.add(node.id);
    variants.push({
      id: node.id, source_id: node.id, title: node.title, handle: row.handle, seller_product_id: row.id,
      seller, url: row.onlineStoreUrl,
      options: node.selectedOptions.map(({ name, value }) => ({ name, label: value })),
      price: { amount, currency }, availability: { available: node.availableForSale },
    });
  }
  const product = { id: row.id, title: row.title, handle: row.handle, brand: row.vendor, variants,
    ...(row.options === undefined ? {} : { options: Array.isArray(row.options) && row.options.length <= 8
      ? row.options.map(o => ({ name: o?.name })) : null }) };
  // This query always starts at the first variant and rejects hasNextPage
  // above. Capture the observation before any scoring, grouping or capping.
  const status = observeProduct(product, { ...row, variants: rows },
    { source: "shopify_storefront", market, currency, firstPageEnded: true });
  return status === "complete" ? product : null;
}

export async function searchStorefront({ query, market, currency, sellerHost, limit = 5, signal } = {}, {
  fetchImpl = storefrontFetch,
} = {}) {
  const host = discoveryHost(sellerHost);
  if (!host || !currency || marketCurrencyOf(market) !== currency || !Number.isInteger(limit) || limit < 1 ||
      typeof query !== "string" || query.length > 200 || !catalogQuery.hasProductWords(query) ||
      /[\p{C}@=<>\\]|:\/\//u.test(query) || catalogQuery.scrubQuery(query).redactions ||
      catalogQuery.hasSensitiveCatalogText(query.normalize("NFKC"))) {
    throw new HostCommerceError("INVALID_ARGUMENTS", "Supply a valid merchant, product query and market.");
  }
  const origin = "https://" + sellerHost.toLowerCase();
  const first = Math.min(limit, 5);
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const read = async () => {
    const response = await fetchImpl(origin + "/api/" + VERSION + "/graphql.json", {
      method: "POST", redirect: "error", signal: abort,
      headers: { "Content-Type": "application/json", Accept: "application/json",
        "Accept-Encoding": "identity", "Cache-Control": "no-cache", "User-Agent": "PivotaAgent/1.0" },
      body: JSON.stringify({ query: QUERY, variables: { country: market, q: query, first } }),
    });
    if (response.status === 429) throw new HostCommerceError("SHOPIFY_CATALOG_RATE_LIMITED", "The storefront is rate limited.");
    if (response.status !== 200 || response.redirected || response.headers.get("x-shopify-api-version") !== VERSION ||
        (response.headers.get("age") ?? "0") !== "0" || (response.headers.get("content-encoding") ?? "identity") !== "identity" ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type"))) throw unavailable();
    const body = await readDiscoveryJson(response);
    const country = body?.data?.localization?.country;
    const shop = body?.data?.shop;
    const rows = body?.data?.products?.nodes;
    if (!body || Object.hasOwn(body, "errors") || country?.isoCode !== market || country.currency?.isoCode !== currency ||
        !label(shop?.id) || !/^gid:\/\/shopify\/Shop\/[1-9]\d{0,19}$/.test(shop.id) || !label(shop.name) ||
        discoveryHost(shop.primaryDomain?.host) !== host || !Array.isArray(rows) || rows.length > first) throw unavailable();
    const seller = { id: shop.id, name: shop.name, domain: shop.primaryDomain.host, url: origin };
    const products = rows.map(p => productOf(p, seller, currency, market)).filter(Boolean);
    if (rows.length && !products.length) throw unavailable();
    if (products.length !== rows.length) Object.defineProperty(products, incompleteCatalog, { value: true });
    return products;
  };
  const timeout = () => new DOMException("Storefront read timed out or cancelled.", "AbortError");
  if (abort.aborted) throw timeout();
  let listener;
  try {
    return await Promise.race([new Promise((_, reject) => {
      listener = () => reject(timeout());
      abort.addEventListener("abort", listener, { once: true });
    }), read()]);
  } catch (e) {
    if (abort.aborted) throw timeout();
    if (e instanceof HostCommerceError) throw e;
    throw unavailable();
  } finally {
    abort.removeEventListener("abort", listener);
  }
}
