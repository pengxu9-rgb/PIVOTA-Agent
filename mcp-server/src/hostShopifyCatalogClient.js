import retailPrivacy from "../../src/services/retailInputPrivacy.js";
import { countIncompleteCatalog, incompleteCatalog, observeProduct } from "./catalogOptionProof.js";
import { HostCommerceError } from "./hostCommerceError.js";
import identity from "../../src/services/catalogOfferIdentity.js";
import { CATALOG_ENDPOINT, CATALOG_USER_AGENT, LOOKUP_BATCH, createShopifyCatalogTokenProvider, isTrackedIdFor } from "./shopifyCatalogAttribution.js";

// A Retry-After past this is not honoured for longer: one answer must not shut every buyer's reads for hours.
const MAX_RETRY_AFTER_MS = 5 * 60 * 1000;

const GID = /^gid:\/\/shopify\/(?:p\/[a-zA-Z0-9_-]{1,100}|(?:Product|ProductVariant)\/[0-9]{1,20})$/;
const VARIANT = /^gid:\/\/shopify\/ProductVariant\/[0-9]{1,20}$/;
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const PDP = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?products\/(?:[a-z0-9_.-]|%[0-9a-f]{2})+\/?$/i;

function badArgument() {
  throw new HostCommerceError("INVALID_ARGUMENTS", "Supply a valid Shopify catalog reference and buyer market.");
}
function unavailable() {
  return new HostCommerceError("SHOPIFY_CATALOG_UNAVAILABLE", "Shopify could not verify this catalog request.");
}
function unauthorized() {
  return new HostCommerceError("SHOPIFY_CATALOG_UNAUTHORIZED", "Shopify catalog access is unavailable for this connection.");
}
function text(value) {
  return typeof value === "string" && value.length <= 1024 ? value : undefined;
}
function https(value) {
  if (typeof value !== "string" || value.length > 4096) return undefined;
  try {
    const u = new URL(value);
    if (u.protocol === "https:" && !u.username && !u.password && !u.port && DOMAIN.test(u.hostname)) return u;
  } catch { /* Missing or malformed source URL. */ }
}
function host(value) {
  return typeof value === "string" && DOMAIN.test(value) ? value.toLowerCase().replace(/^www\./, "") : undefined;
}
/** The product's first picture, or one option's: a plain https address, exactly as the catalog sent it. */
function pictureOf(p) {
  for (const m of [p.media, ...(Array.isArray(p.variants) ? p.variants : []).map(v => v?.media)].flat()) {
    if (m && (m.type === undefined || m.type === "image") && typeof m.url === "string" && m.url.length <= 512 && !/[\s"<>]/.test(m.url) && https(m.url)) return m.url;
  }
  return null;
}
function inputId(value, sellerHost) {
  if (typeof value === "string" && GID.test(value)) return value;
  const url = https(value);
  if (url && sellerHost && host(url.hostname) === host(sellerHost) && PDP.test(url.pathname)) {
    // Only the product identity and, when supplied, exact native variant belong in a lookup.
    const vid = url.searchParams.get("variant");
    if (url.searchParams.getAll("variant").length > 1 || (vid !== null && !/^\d{1,20}$/.test(vid))) badArgument();
    return url.origin + url.pathname + (vid ? "?variant=" + vid : "");
  }
  badArgument();
}
function safeVariant(v, sellerHost, currency, ids) {
  const id = typeof v?.id === "string" ? v.id.split("?")[0] : "";
  if (!VARIANT.test(id)) return null;
  // Use bare IDs for matching. Preserve any validated Shopify attribution ID for the caller.
  if (v.id !== id) {
    const catalogId = new URLSearchParams(v.id.slice(id.length + 1)).get("shcgid");
    if (!isTrackedIdFor(v.id, id.split("/").pop(), catalogId)) return null;
  }
  const store = https(v.seller?.url);
  const link = https(v.url);
  const domain = host(v.seller?.domain);
  if (!store && !domain) return null;
  if (sellerHost && ![domain, host(store?.hostname)].includes(host(sellerHost))) return null;
  const sellerProductId = /^gid:\/\/shopify\/Product\/\d{1,20}$/.test(v.seller_product_id) ? v.seller_product_id : undefined;
  return {
    id, source_id: v.id, title: text(v.title), handle: text(v.handle), seller_product_id: sellerProductId,
    seller: {
      id: /^gid:\/\/shopify\/Shop\/\d{1,20}$/.test(v.seller?.id) ? v.seller.id : undefined,
      name: text(v.seller?.name), domain, url: store?.origin,
    },
    url: link && PDP.test(link.pathname) ? v.url : undefined,
    options: Array.isArray(v.options) ? v.options.filter(o => text(o?.name) && text(o?.label)).map(o => ({name:o.name, label:o.label})) : [],
    price: v.price?.currency === currency && Number.isSafeInteger(v.price.amount) && v.price.amount >= 0
      ? { amount: v.price.amount, currency } : undefined,
    availability: typeof v.availability?.available === "boolean" ? { available: v.availability.available } : undefined,
    inputs: Array.isArray(v.inputs) ? v.inputs.filter(i => ids.includes(i?.id) && text(i.match)).map(i => ({id:i.id, match:i.match})) : [],
  };
}

/** Fixed-origin, read-only client. Every price and availability value comes from the current request. */
export function createHostShopifyCatalogClient({
  env = process.env, fetchImpl = globalThis.fetch, now = Date.now,
  profileUrl = env.UCP_AGENT_PROFILE_URL || env.SHOPIFY_CATALOG_DRAFT_PROFILE_URL,
} = {}) {
  const tokens = createShopifyCatalogTokenProvider({ env, fetchImpl, now });
  let retryAt = 0;

  async function read(name, { market, currency, sellerHost, signal, includeBrand, includePicture, strictDiscovery, price, sgAlternatives, nameRecovery }, catalog) {
    if (!/^[A-Z]{2}$/.test(market) || !/^[A-Z]{3}$/.test(currency) || (sellerHost !== undefined && !host(sellerHost))) badArgument();
    if (!https(profileUrl)) throw unavailable();
    if (now() < retryAt) throw new HostCommerceError("SHOPIFY_CATALOG_RATE_LIMITED", "Shopify asked us to retry later.");
    const headers = { "content-type": "application/json", accept: "application/json", "user-agent": CATALOG_USER_AGENT };
    let token;
    if (env.SHOPIFY_CATALOG_CLIENT_ID || env.SHOPIFY_CATALOG_CLIENT_SECRET) {
      token = await tokens.bearer(3000);
      if (!token) throw unauthorized();
      headers.authorization = "Bearer " + token;
    }
    const filters = { ships_to: { country: market } };
    if (sgAlternatives === true) {
      if (name !== "search_catalog" || market !== "SG" || currency !== "SGD" || strictDiscovery || sellerHost || price) badArgument();
      filters.ships_from = [{ country: "SG" }];
    }
    if (name !== "search_catalog") filters.available = false;
    if (sellerHost) filters.shops = [sellerHost];
    // { min?, max? } in minor units of `currency`. The caller still checks each option: the catalog converts currencies.
    if (price) {
      const { min, max } = price;
      if ((min === undefined && max === undefined) ||
          [min, max].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) badArgument();
      filters.price = { min, max };
    }
    const args = {
      meta: { "ucp-agent": { profile: profileUrl } },
      catalog: { ...catalog, filters, context: { address_country: market, currency } },
    };
    try {
      // Acquiring the bearer may outlive this request or its enrollment.
      if (nameRecovery && (signal?.aborted || !nameRecovery.allowed())) throw unavailable();
      const res = await fetchImpl(CATALOG_ENDPOINT, {
        method: "POST", redirect: "error", headers,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      if (res.status === 429) {
        const after = res.headers?.get("retry-after");
        const at = after && /^\d+$/.test(after) ? now() + Number(after) * 1000 : Date.parse(after);
        retryAt = Number.isFinite(at) ? Math.min(Math.max(at, now() + 1000), now() + MAX_RETRY_AFTER_MS) : now() + 1000;
        throw new HostCommerceError("SHOPIFY_CATALOG_RATE_LIMITED", "Shopify asked us to retry later.");
      }
      if (res.status === 401 || res.status === 403) {
        tokens.invalidate(token);
        throw unauthorized();
      }
      if (res.status !== 200) throw unavailable();
      // A discovery search must examine seller and attribution fields before
      // the compatibility projection can discard invalid optional values.
      const strict = name === "search_catalog" && strictDiscovery === true;
      const body = strict ? await (await import("./federatedStorefront.js")).readDiscoveryJson(res) : await res.json();
      const data = body?.result?.structuredContent;
      if (body?.error || body?.result?.isError || !data) throw unavailable();
      const messages = Array.isArray(data.messages) ? data.messages : [];
      if (messages.some(m => m?.code === "unauthorized")) throw unauthorized();
      if (data.ucp?.status === "error" && messages.length && messages.every(m => m?.code === "not_found")) return [];
      if (data.ucp?.status !== "success") throw unavailable();
      if (messages.some(m => m?.type === "error" && m.code !== "not_found")) throw unavailable();
      if (nameRecovery && (!strict || !nameRecovery.validReply(body))) throw unavailable();
      const products = name === "get_product" ? (data.product ? [data.product] : []) : data.products;
      if (!Array.isArray(products) || (strict && products.length > catalog.pagination.limit)) throw unavailable();
      const check = (strict || (name === "search_catalog" && includeBrand)) ? (await import("./federatedCatalogMatch.js")).validDiscoveryVariant : null;
      const result = [];
      // Product pagination says nothing about sibling coverage.
      const incomplete = new Set(), seenProducts = new Set();
      const count = (cause, n) => {
        if (name === "search_catalog") countIncompleteCatalog(result, cause, n);
      };
      const mark = (id, cause, n) => {
        incomplete.add(id);
        count(cause, n);
      };
      for (const p of products) {
        if (typeof p?.id !== "string" || !GID.test(p.id)) { count("invalid_product_ids"); continue; }
        // Check repeated identities before filtering malformed siblings.
        if (seenProducts.has(p.id)) mark(p.id, "duplicate_product_ids");
        seenProducts.add(p.id);
        if (!Array.isArray(p.variants)) { mark(p.id, "missing_variants"); continue; }
        if (!p.variants.length) count("missing_variants");
        if (p.variants.length > 100) {
          count("variant_limit");
          if (strict) continue;
          incomplete.add(p.id);
        }
        // Check before projection can erase a mismatch. Do not apply
        // discovery rules to product detail or checkout reads.
        if (check && (identity.conflictingVariantFacts(p) || identity.conflictingRequestFacts(catalog.query, p, { checkTitle: false }) ||
            (p.variants.length === 1 && identity.conflictingRequestFacts(catalog.query, p.variants[0], { checkTitle: false })))) {
          mark(p.id, "variant_validation");
          continue;
        }
        // Compatibility results may still list options, but a lossy
        // normalization must never turn one into an exact selection.
        if (!strict && check && p.variants.some(v => !check(v, currency))) mark(p.id, "variant_validation");
        const variants = p.variants.map(v => {
          if (strict && !check(v, currency)) return null;
          if (check && v?.id && identity.conflictingVariantFacts(v, v.id)) return null;
          return safeVariant(v, sellerHost, currency, catalog.ids || []);
        }).filter(Boolean);
        if (p.variants.length !== variants.length) mark(p.id, "dropped_variants", p.variants.length - variants.length);
        const page = p.variants_page_info;
        const hasNext = page?.has_next_page === true || page?.next_cursor;
        if (hasNext) mark(p.id, "variant_pagination");
        if (p.variant_count != null && p.variant_count !== p.variants.length) mark(p.id, "variant_count_mismatch");
        if (!variants.length) continue;
        const picture = includePicture ? pictureOf(p) : null;
        const normalized = {
          id: p.id, title: text(p.title), handle: text(p.handle), variants,
          ...((strict || includeBrand) && p.options !== undefined ? {
            options: Array.isArray(p.options) && p.options.length <= 8 ? p.options.map(o => ({ name: text(o?.name),
              // The provider can list every size or color beside only one row.
              ...(Array.isArray(o?.values) ? { values: o.values.slice(0, 250).map(v => text(v?.label)).filter(Boolean) } : {}),
            })) : null,
          } : {}),
          ...(includeBrand || strict ? { brand: text(p.brand) || text(p.vendor) } : {}),
          ...(picture ? { image_url: picture } : {}),
        };
        if (check && observeProduct(normalized, p, {
          source: "shopify_global_catalog", market, currency,
        }) === "partial") {
          mark(p.id, "partial_evidence");
          // A previous page is only a signal when coverage was actually checked.
          if (!hasNext && (page?.has_previous_page === true || page?.previous_cursor)) count("variant_pagination");
        }
        nameRecovery?.observe(p, normalized);
        result.push(normalized);
      }
      if (strict && products.length && !result.length) throw unavailable();
      if (name === "search_catalog" && (incomplete.size || products.length !== result.length)) {
        count("dropped_products", products.length - result.length);
        for (const product of result) {
          if (incomplete.has(product.id)) Object.defineProperty(product, incompleteCatalog, { value: true });
        }
        Object.defineProperty(result, incompleteCatalog, { value: true });
      }
      return result;
    } catch (error) {
      if (error instanceof HostCommerceError) throw error;
      throw unavailable();
    }
  }

  return {
    search({ query, limit = 5, ...context }) {
      if (typeof query !== "string" || !query.trim() || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 50) badArgument();
      if (retailPrivacy.isPrivateRetailText(query)) badArgument();
      return read("search_catalog", context, { query: query.trim(), pagination: { limit } });
    },
    async getProduct({ id, ...context }) {
      if (typeof id !== "string" || !GID.test(id)) badArgument();
      const products = await read("get_product", context, { id });
      const product = products[0];
      if (!product) return null;
      if (VARIANT.test(id)) {
        const variants = product.variants.filter(v => v.id === id);
        return variants.length ? { ...product, variants } : null;
      }
      if (product.id === id) return product;
      const variants = product.variants.filter(v => v.seller_product_id === id);
      return variants.length ? { ...product, variants } : null;
    },
    lookup({ ids, ...context }) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50) badArgument();
      // lookup_catalog takes 1-10 ids (LOOKUP_BATCH): larger sets are read in batches, one product per id.
      const mapped = ids.map(id => inputId(id, context.sellerHost));
      return (async () => {
        const byId = new Map();
        for (let i = 0; i < mapped.length; i += LOOKUP_BATCH) {
          for (const product of await read("lookup_catalog", context, { ids: mapped.slice(i, i + LOOKUP_BATCH) })) {
            const seen = byId.get(product.id);
            if (!seen) { byId.set(product.id, product); continue; }
            const have = new Set(seen.variants.map(v => v.id));
            byId.set(product.id, { ...seen, variants: [...seen.variants, ...product.variants.filter(v => !have.has(v.id))] });
          }
        }
        return [...byId.values()];
      })();
    },
  };
}
