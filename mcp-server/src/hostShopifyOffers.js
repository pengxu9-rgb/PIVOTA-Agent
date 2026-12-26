// Global Catalog is a read-only source. References name Shopify records and are
// re-resolved under the caller's merchant permissions before returning terms.
import { canonicalReapMerchantDomain } from "./ucpExpectedSeller.js";
import { marketCurrencyOf } from "./ucpCheckoutEscalation.js";
import { HostCommerceError } from "./hostCommerceError.js";
import catalogSearchQuery from "../../src/services/catalogSearchQuery.js";

const variantPrefix = "gid://shopify/ProductVariant/";
const universalPrefix = "gid://shopify/p/";
const universalId = /^sgp_([A-Za-z0-9_-]{1,100})$/;
const nativeProduct = /^gid:\/\/shopify\/Product\/[0-9]{1,20}$/;
const nativeVariant = /^gid:\/\/shopify\/ProductVariant\/([0-9]{1,20})$/;
const unavailable = () => new HostCommerceError("OFFER_UNAVAILABLE", "Shopify could not match this offer to the requested product, seller and market.");
export const isShopifyProduct = id => universalId.test(id);
export const shopifyVariantNumber = ref => /^v_s([0-9]{1,20})$/.exec(ref)?.[1];
const blocked = async (ctx, key) => ctx.allowMerchant && await ctx.allowMerchant(key) !== true;
const clean = value => typeof value === "string" ? value.trim().slice(0, 220) : "";
function hostname(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port) return canonicalReapMerchantDomain(url.hostname);
  } catch { /* A source can omit optional URLs. */ }
  return null;
}
function offerRef(pid, shop, number) {
  return "sf1_" + Buffer.from(JSON.stringify([pid, shop, number])).toString("base64url");
}
function decode(value) {
  if (typeof value !== "string" || value.length > 2048 || !/^sf1_[A-Za-z0-9_-]+$/.test(value)) throw unavailable();
  let data;
  try { data = JSON.parse(Buffer.from(value.slice(4), "base64url").toString()); } catch { throw unavailable(); }
  if (!Array.isArray(data) || data.length !== 3 || !isShopifyProduct(data[0]) ||
      !canonicalReapMerchantDomain(data[1]) || !(data[2] === null || (typeof data[2] === "string" && /^[0-9]{1,20}$/.test(data[2])))) throw unavailable();
  return data;
}
function pdp(row, host) {
  for (const value of [row.destination_url, row.merchant_canonical_url, row.source_url, row.external_redirect_url]) {
    if (hostname(value) !== host) continue;
    const url = new URL(value);
    if (/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?products\/[a-zA-Z0-9_%.-]+\/?$/.test(url.pathname)) return url.origin + url.pathname;
  }
  return null;
}
function numberOf(id) {
  return typeof id === "string" && (nativeVariant.exec(id)?.[1] || (/^[0-9]{1,20}$/.test(id) ? id : null));
}

export function createShopifyHostOffers(client, now = Date.now) {
  const context = market => ({ market, currency: marketCurrencyOf(market) });
  async function offers(products, market, ctx, { host, productGid, url } = {}) {
    const observed = new Date(now()).toISOString();
    const result = new Map();
    for (const product of products) {
      if (!product?.id?.startsWith(universalPrefix)) continue;
      const pid = "sgp_" + product.id.slice(universalPrefix.length);
      if (!isShopifyProduct(pid)) continue;
      for (const v of product.variants || []) {
        const number = nativeVariant.exec(v.id)?.[1];
        const shop = canonicalReapMerchantDomain(v.seller?.domain);
        const publicHost = hostname(v.seller?.url) || shop;
        if (!number || !shop || !publicHost || await blocked(ctx, shop) || await blocked(ctx, publicHost)) continue;
        if (host && host !== publicHost && host !== shop) continue;
        if (productGid && v.seller_product_id !== productGid) continue;
        if (url && !productGid && !v.inputs?.some(input => input.id === url && ["exact", "featured"].includes(input.match))) continue;
        const title = (v.options || []).map(o => clean(o.label)).filter(Boolean).join(" / ").slice(0, 220) || clean(v.title) || clean(product.title);
        const available = v.availability?.available;
        const unitPrice = v.price?.currency === marketCurrencyOf(market) && Number.isSafeInteger(v.price.amount) && v.price.amount >= 0
          ? { amount_minor: v.price.amount, currency: v.price.currency } : null;
        const reference = offerRef(pid, shop, number);
        result.set(reference, {
          product_id: pid, merchant_id: shop, seller_domain: publicHost, offer_ref: reference,
          variant_ref: "v_s" + number, title, unit_price: unitPrice,
          ...(v.url && [shop, publicHost].includes(hostname(v.url)) ? { product_url: v.url } : {}),
          availability: available === true ? "available_for_sale" : available === false ? "unavailable_for_sale" : "unknown",
          checkout_path: "discovery_only", provenance: "shopify_global_catalog", as_of: observed,
          delivery_estimate: null, productTitle: clean(product.title), number,
        });
      }
    }
    return [...result.values()];
  }
  const publicOffer = ({ productTitle, number, ...offer }) => offer;
  const option = o => ({ variant_ref: o.variant_ref, title: o.title, offer_ref: o.offer_ref,
    unit_price: o.unit_price, availability: o.availability, provenance: o.provenance, as_of: o.as_of });
  function display(rows, args, selected) {
    const o = selected || rows[0];
    if (!o) return null;
    const { title, delivery_estimate, ...base } = publicOffer(o);
    const complete = selected && o.unit_price && o.availability !== "unknown";
    return { ...base,
      ...(selected ? {} : { offer_ref: offerRef(o.product_id, o.merchant_id, null), variant_ref: null, unit_price: null, availability: "unknown" }),
      market: args.market, quantity: args.quantity, status: selected ? (complete ? "live_verified" : "unverified") : "variant_required",
      quantity_verified: false, destination_eligibility: o.unit_price ? "market_priced" : "unknown",
      shipping: null, tax: null, delivery_estimate: null, variants: selected ? [] : rows.map(option),
    };
  }
  async function group(pid, mid, market, ctx) {
    if (!isShopifyProduct(pid) || !mid || await blocked(ctx, mid)) throw unavailable();
    const product = await client.getProduct({ id: universalPrefix + pid.slice(4), ...context(market) });
    const rows = await offers(product ? [product] : [], market, ctx);
    if (!rows.some(r => r.product_id === pid && r.merchant_id === mid)) throw unavailable();
    return rows.filter(r => r.product_id === pid);
  }
  async function exact(pid, mid, number, market, ctx) {
    if (!isShopifyProduct(pid) || !canonicalReapMerchantDomain(mid) || await blocked(ctx, mid)) throw unavailable();
    const id = variantPrefix + number;
    const data = await client.lookup({ ids: [id], ...context(market) });
    const rows = (await offers(data, market, ctx)).filter(r => r.product_id === pid && r.merchant_id === mid && r.number === number);
    if (rows.length !== 1) throw unavailable();
    return rows[0];
  }
  return {
    async search(query, market, limit, ctx) {
      const prepared = catalogSearchQuery.prepareShopifyQuery(query);
      if (!prepared || prepared.redactions || !catalogSearchQuery.hasProductWords(prepared.text)) return [];
      const rows = await offers(await client.search({ query: prepared.text, limit, ...context(market) }), market, ctx);
      const groups = new Map();
      for (const row of rows) {
        const key = offerRef(row.product_id, row.merchant_id, null);
        const { delivery_estimate, ...fields } = publicOffer(row);
        const card = groups.get(key) || { ...fields, title: row.productTitle,
          offer_ref: key, unit_price: null, availability: "unknown", variant_ref: null, variants: [] };
        card.variants.push(option(row));
        groups.set(key, card);
      }
      // A single featured SKU can carry its quoted price without implying that all
      // variants of the product have the same price. Keep that exact SKU reference.
      for (const row of rows) {
        const card = groups.get(offerRef(row.product_id, row.merchant_id, null));
        if (card.variants.length === 1) Object.assign(card, { unit_price: row.unit_price,
          availability: row.availability, offer_ref: row.offer_ref, variant_ref: row.variant_ref });
      }
      return [...groups.values()].slice(0, limit);
    },
    async anchor(row, host, market, ctx) {
      if (!host || await blocked(ctx, host) || row.commerce_suppressed || row.transaction_ready === false || row.source_unavailable_v1) return [];
      const productGid = nativeProduct.test(row.shopify_product_gid) ? row.shopify_product_gid : null;
      const url = pdp(row, host);
      if (!productGid && !url) return [];
      const numbers = [...new Set((row.variants || []).map(v => numberOf(v.variant_id || v.id)).filter(Boolean))].slice(0, 50);
      // Only trusted merchant product IDs can bind numeric SKU IDs on a local row.
      const ids = productGid && numbers.length ? numbers.map(n => variantPrefix + n) : [productGid || url];
      const data = await client.lookup({ ids, sellerHost: host, ...context(market) });
      const scoped = await offers(data, market, ctx, { host, productGid, url });
      return productGid && numbers.length ? scoped.filter(r => numbers.includes(r.number)) : scoped;
    },
    async compare(pid, mid, market, chosen, ctx) {
      if (chosen) {
        const number = shopifyVariantNumber(chosen);
        if (!number) throw unavailable();
        // A universal-product read can return just a featured SKU. An exact
        // comparison must re-read the selected SKU, including nonfeatured shades.
        return [publicOffer(await exact(pid, mid, number, market, ctx))];
      }
      return (await group(pid, mid, market, ctx)).map(publicOffer);
    },
    async live(args, ctx) {
      const [pid, mid, number] = decode(args.offer_ref);
      if (await blocked(ctx, mid)) throw unavailable();
      if (!number) {
        const rows = (await group(pid, mid, args.market, ctx)).filter(r => r.merchant_id === mid);
        return display(rows, args, null);
      }
      const selected = await exact(pid, mid, number, args.market, ctx);
      return display([selected], args, selected);
    },
    publicOffer, display,
  };
}
