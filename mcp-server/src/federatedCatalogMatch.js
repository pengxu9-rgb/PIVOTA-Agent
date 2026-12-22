// Pure, request-local discovery. The caller must check every returned seller and
// brand before releasing an item. No product, offer or checkout reference is minted.
import optionEvidence from "../../src/services/catalogOptionEvidence.js";
import { commonParent, confirmsOption, incompleteCatalog, observedCoverage, observedListing, requestedOption } from "./catalogOptionProof.js";
import discovery from "../../src/services/catalogDiscovery.js";
import network from "../../src/services/ucpBuyerAgentClient.js";
import { canonicalReapMerchantDomain } from "./ucpExpectedSeller.js";
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { isTrackedIdFor } from "./shopifyCatalogAttribution.js";

const GLOBAL = "shopify_global_catalog";
const STORE = "shopify_storefront";
const SHOP = /^gid:\/\/shopify\/Shop\/[1-9]\d{0,19}$/;
const PRODUCT = /^gid:\/\/shopify\/Product\/[1-9]\d{0,19}$/;
const UPID = /^gid:\/\/shopify\/p\/[a-zA-Z0-9_-]{1,100}$/;
const VARIANT = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,19})$/;
const TENANT = /^[a-z0-9-]+\.myshopify\.com$/;
const PAGE = /^https:\/\/([a-z0-9.-]+)\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?products\/([a-z0-9][a-z0-9_.-]{0,199})\/?(?:\?([^#]+))?$/i;
const ORIGIN = /^https:\/\/([a-z0-9.-]+)\/?$/i;
const validLabel = (value, max = 255) => typeof value === "string" && value.length <= max
  && !/[\p{C}<>]/u.test(value) && !!value.trim();
const words = value => value.normalize("NFKC").toLowerCase().replace(/(\d)\s*\/\s*(?=\d)/g, "$1/")
  .match(/[\p{L}\p{M}\p{N}]+(?:[./]\d+)?/gu) || [];
const sameWords = (a, b) => words(a).join(" ") === words(b).join(" ");

export function discoveryHost(value) {
  const host = canonicalReapMerchantDomain(value);
  if (!host || !/\.[a-z]{2,63}$/.test(host) || host.startsWith("www.") || network.forbiddenHostName(host)
      || /(?:^|\.)(?:shopify\.com|shop\.app|invalid|onion)$/.test(host)
      || (/(?:^|\.)myshopify\.com$/.test(host) && !TENANT.test(host))) return null;
  return host;
}

// Read raw parameters. A repaired URL, repeated key, redirects, subscription,
// another SKU or conflicting click id must never become an attribution link.
function provenance(urlParams, sourceId, id, number) {
  const pairs = new Map();
  if (urlParams) for (const part of urlParams.split("&")) {
    const m = /^(variant|shcgid|shclid|_gsid|utm_[a-z_]+)=([a-zA-Z0-9._~-]{1,200})$/.exec(part);
    if (!m || pairs.has(m[1])) return null;
    pairs.set(m[1], m[2]);
  }
  if (pairs.has("variant") && pairs.get("variant") !== number) return null;
  if (pairs.has("shcgid") !== pairs.has("shclid")) return null;
  if (sourceId !== id) {
    if (typeof sourceId !== "string" || sourceId.length > 512) return null;
    const catalog = new URLSearchParams(sourceId.split("?")[1]).get("shcgid");
    if (!isTrackedIdFor(sourceId, number, catalog)) return null;
    for (const [key, value] of new URLSearchParams(sourceId.split("?")[1])) {
      if (pairs.has(key) && pairs.get(key) !== value) return null;
      pairs.set(key, value);
    }
  }
  return pairs.has("shcgid") ? { shcgid: pairs.get("shcgid"), shclid: pairs.get("shclid") } : {};
}

// The custom domain and a provider-attested Shopify tenant can legitimately
// differ. Only the seller's public origin can establish the PDP host in that
// case. Both hosts must reach the seller policy. Never infer sibling domains.
function evidence(v, currency, expected) {
  const number = typeof v?.id === "string" && VARIANT.exec(v.id)?.[1];
  const page = typeof v?.url === "string" && v.url.length <= 2048 && !/[\s\\]/.test(v.url) && PAGE.exec(v.url);
  if (!number || !page || (v.handle != null && v.handle !== page[2])) return null;
  const host = discoveryHost(page[1]);
  const seller = v.seller;
  if (!host || (expected && host !== expected) || !seller) return null;
  const alias = discoveryHost(seller.domain);
  const origin = typeof seller.url === "string" && seller.url.length < 270 && !/\s/.test(seller.url)
    && discoveryHost(ORIGIN.exec(seller.url)?.[1]);
  if ((seller.domain != null && !alias) || (seller.url != null && origin !== host)
      || (!origin && alias !== host) || (seller.id != null && (typeof seller.id !== "string" || !SHOP.test(seller.id)))
      || (seller.name != null && !validLabel(seller.name))) return null;
  if (alias && alias !== host && (!TENANT.test(alias) || TENANT.test(host) || !seller.id)) return null;
  if (v.seller_product_id != null && (typeof v.seller_product_id !== "string" || !PRODUCT.test(v.seller_product_id))) return null;
  const tracked = provenance(page[3], v.source_id ?? v.id, v.id, number);
  if (!tracked || (v.title != null && !validLabel(v.title))) return null;
  const options = v.options ?? [];
  if (!Array.isArray(options) || options.length > 8 ||
      options.some(o => !validLabel(o?.name, 64) || !validLabel(o?.label, 128)) ||
      new Set(options.map(o => o.name.trim().toLowerCase())).size !== options.length) return null;
  if (v.price != null && (v.price.currency !== currency || !Number.isSafeInteger(v.price.amount) || v.price.amount < 0)) return null;
  if (v.availability != null && typeof v.availability.available !== "boolean") return null;
  return { host, alias, handle: page[2], tracked };
}

// Run on raw Global Catalog fields before the permissive host client normalizes
// them. Otherwise a malformed second seller origin can disappear in transit.
export function validDiscoveryVariant(raw, currency) {
  if (typeof raw?.id !== "string") return false;
  return !!evidence({ ...raw, id: raw.id.split("?")[0], source_id: raw.id }, currency);
}

// Related formats rank below ordinary matches. Keep them when a PDP
// has no matching standard option, and label the distinction for callers.
const RELATED_FORMAT = 0.5;
function score(query, title, brand, v, subjectMatch) {
  const name = words(title);
  // Global Catalog often omits the manufacturer. A buyer may name the
  // storefront in a free-text query. Never infer a product brand from it.
  const maker = words(brand || v.seller.name || "");
  if (!subjectMatch && !name.some(word => query.tokens.includes(word))) return 0;
  // Use the same complete shade evidence as the primary. Keep provider
  // availability in the response. A discovery result is never a quote.
  let related = false;
  if (query.general) {
    const selected_options = (v.options ?? []).map(o => ({ name: o.name, value: o.label }));
    const row = { title, brand: brand || v.seller.name, variants: [{ title: v.title, selected_options }] };
    if (!query.coded && discovery.conflictingVariantOptions(query.raw, row.variants[0], title)) return 0;
    related = discovery.otherFormatOnly(query.raw, row.variants);
    if (!query.coded && !query.anchors.length &&
        discovery.matchesSizeSuffix(query.raw, title, row.brand, row.variants[0])) return related ? RELATED_FORMAT : 3;
    if (query.coded) {
      const rank = discovery.exactProductRank(query.raw, row);
      if (rank === 3) return 3;
      if (rank === 1 && related) return RELATED_FORMAT;
      // Keep a shorter title search usable when the listing has extra
      // product words. Never remove a word from the requested shade.
      const pos = query.raw.indexOf("#");
      if (pos <= 0 || /#\d/u.test(title)) return 0;
      const prefix = words(query.raw.slice(0, pos));
      if (!prefix.some(w => name.includes(w)) || !prefix.every(w => name.includes(w) || maker.includes(w))) return 0;
      const shortRank = discovery.exactProductRank(title + " " + query.raw.slice(pos), row);
      if (shortRank === 1 && related) return RELATED_FORMAT;
      return shortRank === 3 ? 1 : 0;
    }
  }
  const labels = (v.options ?? []).map(o => o.label);
  // Selected option values are the authoritative choice. Marketing text
  // in a variant title must not override a conflicting size, model or shade.
  const descriptors = labels.length ? labels : [v.title].filter(Boolean);
  // A code and shade must occur together. The slash in a model ratio and
  // leading zeros in a shade are significant, even when numbers recur.
  for (const anchor of query.anchors) {
    const code = anchor.includes("/") ? /\d\s*\/\s*\d/ : /\d/;
    const candidates = descriptors.some(s => code.test(s)) ? descriptors : [title, ...descriptors];
    if (!candidates.some(s => (" " + words(s).join(" ") + " ").includes(" " + anchor + " "))) return 0;
  }
  const optionNames = (v.options ?? []).flatMap(o => words(o.name));
  const terms = new Set([...name, ...maker, ...optionNames, ...descriptors.flatMap(words)]);
  if (!subjectMatch && !query.tokens.every(t => terms.has(t))) return 0;
  if (related) return RELATED_FORMAT;
  const key = query.tokens.join(" ");
  for (const base of [name, [...maker, ...name], [...name, ...maker]]) {
    if (base.join(" ") === key) return 3;
    if (descriptors.some(s => [...base, ...words(s)].join(" ") === key)) return 3;
  }
  return 1;
}

export function matchCatalogProducts(products, {
  query, brand, market, currency, sellerHost, source, limit = 10,
} = {}) {
  const expected = discoveryHost(sellerHost);
  if (!Array.isArray(products) || products.length > 50 || ![GLOBAL, STORE].includes(source) ||
      (source === STORE && !expected) || (sellerHost != null && !expected) ||
      !currency || marketCurrencyOf(market) !== currency || !Number.isInteger(limit) || limit < 1 ||
      !validLabel(query, 200) || (brand != null && !validLabel(brand))) return [];
  const normalized = query.normalize("NFKC");
  if (/\b(?:not|without|excluding|except|exclude)\b|(?:^|\s)-[\p{L}\p{N}]/iu.test(normalized)) return [];
  const tokens = words(normalized);
  if (!tokens.length) return [];
  const anchors = (normalized.match(/#\d+[\p{L}\p{N}]*(?:\s+[\p{L}\p{M}]+)?|\d+\s*\/\s*\d+/gu) || [])
    .map(a => words(a).join(" "));
  const lookup = { tokens, anchors, raw: normalized, general: discovery.generalCatalogEnabled(), coded: /#\d/u.test(normalized) };
  const groups = new Map();
  let incomplete = Boolean(products[incompleteCatalog]);
  const ids = new Map();
  const partialProducts = new Set(), seenProducts = new Set();
  const observed_at = new Date().toISOString();
  for (const p of products) {
    if (p?.id && (p[incompleteCatalog] || seenProducts.has(p.id))) {
      partialProducts.add(p.id);
      incomplete = true;
    }
    if (!validLabel(p?.title) || (p.brand != null && !validLabel(p.brand))
        || (!p.brand && (source !== GLOBAL || brand)) || (brand && !sameWords(brand, p.brand))
        || typeof p.id !== "string" || !(PRODUCT.test(p.id) || (source === GLOBAL && UPID.test(p.id)))
        || !Array.isArray(p.variants) || p.variants.length > 100) { partialProducts.add(p?.id); incomplete = true; continue; }
    seenProducts.add(p.id);
    const name = p.title.normalize("NFC").toLowerCase();
    const raw = query.normalize("NFC").toLowerCase();
    // "Case for Phone X" is not the phone. Matching the accessory's
    // whole name remains valid, including when the buyer names a brand.
    if (name.includes(" for ") && !raw.includes(" for ") && name.split(" for ").at(-1) === raw) continue;
    const subjectMatch = lookup.general && discovery.relatedSubject(normalized, p.title);
    const comparison = optionEvidence.assess(query, p);
    const coverage = observedCoverage(p, source, market, currency);
    if (coverage !== "complete") {
      if (coverage === "partial" || source !== GLOBAL || !observedListing(p)) partialProducts.add(p.id);
      if (coverage === "partial" || comparison?.status === "supported") incomplete = true;
    }
    const sellerPages = new Map();
    for (const v of p.variants) {
      const e = evidence(v, currency, expected);
      if (!e || (PRODUCT.test(p.id) && v.seller_product_id && p.id !== v.seller_product_id)) { partialProducts.add(p.id); incomplete = true; continue; }
      const key = e.host + "/" + e.handle;
      // Siblings on different handles must not become separate sole matches.
      const seller = v.seller.id || e.alias || e.host;
      if (sellerPages.has(seller) && sellerPages.get(seller) !== key) {
        partialProducts.add(p.id);
        incomplete = true;
      }
      sellerPages.set(seller, key);
      const identity = [p.id, p.title, p.brand, v.seller_product_id, v.seller.id, v.seller.name, e.alias];
      if (!groups.has(key)) groups.set(key, {
        owner: p, coverage, schema: p.options, productId: p.id, identity: JSON.stringify(identity), rank: 0, options: [], siblings: [],
        domains: [...new Set([e.host, e.alias].filter(Boolean))],
        // The null sentinel requires the authoritative policy to check all
        // brand exclusions in this market, including on the Shopify alias.
        brands: [...new Set([p.brand ?? null, ...(v.seller.name ? [v.seller.name] : [])])],
        title: p.title, brand: p.brand ?? null, host: e.host,
      });
      const g = groups.get(key);
      // Never infer a complete sibling set by joining two product objects.
      if (g.owner !== p) { partialProducts.add(p.id); incomplete = true; }
      if (g.identity !== JSON.stringify(identity)) {
        g.invalid = true;
        incomplete = true;
      }
      if (ids.has(v.id)) {
        incomplete = true;
        ids.get(v.id).invalid = true;
        g.invalid = true;
        continue;
      }
      ids.set(v.id, g);
      g.siblings.push(v);
      let rank = score(lookup, p.title, p.brand, v, subjectMatch);
      if (comparison?.status === "unknown") g.possibleParent = true;
      if (!rank && comparison?.witnesses.includes(v) &&
          (!/#\d/u.test(p.title) || discovery.exactProductRank(query, { title: p.title, brand: p.brand,
            variants: [{ selected_options: v.options.map(o => ({ name: o.name, value: o.label })) }] }) === 3)) {
        rank = 3;
      }
      // The legacy token set drops the X from X-Large. A whole typed
      // size disagreement overrides that loose match in either flag mode.
      if (rank && (comparison?.status === "contradicted" ||
          (comparison?.status === "supported" && !comparison.witnesses.includes(v))) &&
          discovery.conflictingVariantOptions(query, { title: v.title, selected_options:
            (v.options || []).map(o => ({ name: o.name, value: o.label })) }, p.title)) rank = 0;
      if (!rank || (rank === RELATED_FORMAT && g.rank > RELATED_FORMAT)) continue;
      if (rank > RELATED_FORMAT && g.rank === RELATED_FORMAT) g.options.length = 0;
      // Merchants can sell two different products under an identical title.
      // Favor a matching handle in this store, but never hide the other PDP.
      const exactHandle = source === STORE && rank === 3 && sameWords(e.handle, p.title);
      g.rank = Math.max(g.rank, rank + Number(exactHandle));
      g.options.push({
        shopify_variant_id: v.source_id ?? v.id,
        title: (v.options ?? []).map(o => o.label).join(" / ") || v.title || null,
        product_url: v.url,
        ...e.tracked,
        catalog_list_price: v.price ? { amount_minor: v.price.amount, currency } : null,
        catalog_available: v.availability?.available ?? null,
      });
    }
  }
  const results = [...groups.values()].filter(g => !g.invalid &&
    (g.rank || (g.possibleParent && commonParent(g.siblings.map(v => v.url)))))
    .sort((a, b) => b.rank - a.rank).slice(0, Math.min(limit, 10)).map(g => {
      // Score controls visibility only. Compare the full sibling group before
      // filtering or capping. A single surviving row proves no buyer preference.
      const candidate = !partialProducts.has(g.productId) && g.rank !== RELATED_FORMAT
        ? requestedOption(query, g.title, g.brand, g.siblings, g.schema) : null;
      const observed = candidate && g.options.find(o => o.shopify_variant_id === (candidate.source_id ?? candidate.id));
      const lead = confirmsOption(g.coverage, g.owner) ? observed : null;
      const url = lead ? lead.product_url : commonParent(g.siblings.map(v => v.url));
      const options = observed ? [observed, ...g.options.filter(o => o !== observed)] : g.options;
      return { domains: g.domains, brands: g.brands, item: {
        source, title: g.title, brand: g.brand, merchant_domain: g.host,
        ...(g.rank === RELATED_FORMAT ? { related_format: true } : {}),
        ...(url ? { product_url: url } : {}),
        ...(observed && !lead ? { observed_shopify_variant_id: observed.shopify_variant_id, variant_coverage: "unknown" } : {}),
        ...(lead ? { matched_shopify_variant_id: lead.shopify_variant_id } : {}),
        ...(lead?.shcgid ? { shcgid: lead.shcgid, shclid: lead.shclid } : {}),
        catalog_list_price: lead?.catalog_list_price ?? null,
        catalog_available: lead?.catalog_available ?? null,
        catalog_variants: options.slice(0, 20),
        observed_at, price_is_informational: true,
      } };
    });
  if (incomplete) Object.defineProperty(results, incompleteCatalog, { value: true });
  return results;
}
