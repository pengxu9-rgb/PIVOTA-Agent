// The public references carry lookup keys only. Seller, variant, price and route are
// resolved again under the current caller before any cart is prepared.
import { createHash } from "node:crypto";
import retailPrivacy from "../../src/services/retailInputPrivacy.js";
import { majorToIsoMinor } from "../../safety-kernel/src/money.js";
import { MAX_LINE_QUANTITY } from "../../safety-kernel/src/protocol/buyerIntake.js";
import liveReads from "../../src/services/ucpLiveOfferRead.js";
import purchasability from "../../src/services/merchantPurchasabilityClient.js";
import seedLane from "../../src/services/externalSeedLane.js";
import { realVariantsOf, variantLabelOf, variantPriceOf } from "./ucpVariantIds.js";
import { judgeRowSeller, canonicalReapMerchantDomain } from "./ucpExpectedSeller.js";
import { escalationTargetOf, marketCurrencyOf, ucpEscalationEnabled } from "./ucpCheckoutEscalation.js";
import { mcpStorefrontCartPath } from "./mcpStorefrontCart.js";
import { merchantPricingEnabled, sellerVariantGidOf } from "./ucpMerchantDoorPricing.js";
import { productSummary } from "./publicReadProjection.js";
import { createShopifyHostOffers, isShopifyProduct, shopifyVariantNumber } from "./hostShopifyOffers.js";
import { HostCommerceError } from "./hostCommerceError.js";

const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const list = items => ({ type: "array", items });
const nullable = schema => ({ anyOf: [schema, { type: "null" }] });
const text = { type: "string" };
const marketSchema = { type: "string", pattern: "^[A-Z]{2}$" };
const idPattern = "^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$";
const catalogId = { type: "string", pattern: idPattern };
const offerRef = { type: "string", pattern: "^(?:of1|sf1)_[A-Za-z0-9_-]+$", maxLength: 2048 };
const variantRef = { type: "string", pattern: "^v_[a-z0-9_-]{1,64}$" };
const money = nullable(object({ amount_minor: { type: "integer", minimum: 0 }, currency: { type: "string", pattern: "^[A-Z]{3}$" } }));
const path = { enum: ["discovery_only", "verify_before_checkout", "checkout_handoff"] };
const availability = { enum: ["in_stock", "out_of_stock", "available_for_sale", "unavailable_for_sale", "unknown"] };
const quantity = { type: "integer", minimum: 1, maximum: MAX_LINE_QUANTITY };
const variant = object({ variant_ref: variantRef, title: nullable(text), offer_ref: offerRef,
  unit_price: money, availability, as_of: nullable(text), provenance: { const: "shopify_global_catalog" },
}, ["variant_ref", "title", "offer_ref"]);
const fields = {
  product_id: catalogId, merchant_id: nullable(text), seller_domain: nullable(text), offer_ref: nullable(offerRef),
  variant_ref: nullable(variantRef), unit_price: money, availability, checkout_path: path,
  as_of: nullable(text), provenance: { enum: ["indexed_catalog", "offer_matcher", "merchant_catalog", "shopify_global_catalog"] },
};
const listingUrl = { type: "string", pattern: "^https://" };
const withProductUrl = properties => object({ ...properties, product_url: listingUrl }, Object.keys(properties));
const product = withProductUrl({ ...fields, title: nullable(text), variants: list(variant) });
const offer = withProductUrl({ ...fields, title: nullable(text), delivery_estimate: nullable(text) });
const display = withProductUrl({ ...fields, market: marketSchema, quantity, status: { enum: ["live_verified", "unverified", "variant_required"] },
  quantity_verified: { type: "boolean" }, destination_eligibility: { enum: ["market_priced", "unknown"] },
  shipping: money, tax: money, delivery_estimate: nullable(text), variants: list(variant),
});
export const hostCatalogTools = [
  { name: "search_products", description: "Search the eligible catalog in the buyer's country. For comparisons, keep the product_id and merchant_id from the selected result together.",
    inputSchema: object({ query: { type: "string", minLength: 1, maxLength: 200 }, market: marketSchema, limit: { type: "integer", minimum: 1, maximum: 10 } }, ["query", "market"]),
    outputSchema: object({ market: marketSchema, products: list(product) }) },
  { name: "compare_offers", description: "Look up merchant offers for a catalog product in the destination country. Use a chosen variant_ref to request an exact comparison. Unknown shipping and tax prevent a delivered-price ranking.",
    inputSchema: object({
      product_id: { ...catalogId, description: "Copy product_id from the selected search_products result." },
      merchant_id: { ...catalogId, description: "Copy merchant_id from that same search_products result whenever it is present. It identifies the listing to compare across sellers. Omit this field if the result has no merchant_id." },
      market: marketSchema, variant_ref: variantRef,
    }, ["product_id", "market"]),
    outputSchema: object({ market: marketSchema, offers: list(offer), incomplete: { type: "boolean" }, reasons: list(text) }) },
  { name: "get_live_offer", description: "Re-read current terms for the selected variant offer_ref, quantity and country. If variant_required, show the returned options and use the chosen option’s offer_ref. Shopify Global Catalog reports current price and sale availability. Exact quantities and delivery can require the merchant.",
    inputSchema: object({ offer_ref: offerRef, market: marketSchema, quantity }), outputSchema: display },
];

const idRe = new RegExp(idPattern);
const validId = v => typeof v === "string" && idRe.test(v);
const hash = text => createHash("sha256").update(text).digest("hex");
const variantKey = id => "v_" + hash(String(liveReads.numericVariantId(id) || id));
const merchantKey = seller => hash(seller);
const safeTitle = value => typeof value === "string" && value.trim() ? value.slice(0, 220) : null;
const asOf = v => typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const availabilityOf = flag => flag === true ? "in_stock" : flag === false ? "out_of_stock" : "unknown";
const unavailable = () => new HostCommerceError("OFFER_UNAVAILABLE", "The selected offer is unavailable for this buyer or destination.");
const blocked = () => new HostCommerceError("OFFER_UNVERIFIED", "The merchant has not confirmed this selection for a prepared checkout.");
const allowed = async (ctx, merchant) => !ctx?.allowMerchant || await ctx.allowMerchant(merchant) === true;
const sourceMerchant = row => validId(row?.merchant_id) ? row.merchant_id : null;
const productId = row => [row?.pivota_signature_id, row?.product_id, row?.id].find(validId);
const seller = row => canonicalReapMerchantDomain(liveReads.productHost(row));
const signedIn = ctx => Boolean(ctx?.user_ref);

function ref(pid, mid, host, vid) {
  if (!validId(pid) || !validId(mid) || !host) return null;
  return "of1_" + Buffer.from(JSON.stringify([pid, mid, merchantKey(host), vid])).toString("base64url");
}

function readRef(value) {
  if (typeof value !== "string" || value.length > 2048 || !/^of1_[A-Za-z0-9_-]+$/.test(value)) throw unavailable();
  let data;
  try { data = JSON.parse(Buffer.from(value.slice(4), "base64url").toString("utf8")); } catch { throw unavailable(); }
  if (!Array.isArray(data) || data.length !== 4 || !validId(data[0]) || !validId(data[1])
      || !/^[a-f0-9]{64}$/.test(data[2]) || (data[3] !== null && !/^v_[a-f0-9]{64}$/.test(data[3]))) throw unavailable();
  return { pid: data[0], mid: data[1], sellerKey: data[2], vid: data[3] };
}

function priceOf(value, currency, market) {
  if (!currency || currency !== marketCurrencyOf(market)) return null;
  const amount = majorToIsoMinor(value, currency);
  return Number.isSafeInteger(amount) && amount > 0 ? { amount_minor: amount, currency } : null;
}

function choices(row, pid, mid, host) {
  if (!host || !mid) return [];
  return realVariantsOf(row).slice(0, 50).map(({ id, variant }) => {
    const key = variantKey(id);
    return { variant_ref: key, title: safeTitle(variantLabelOf(variant)), offer_ref: ref(pid, mid, host, key) };
  });
}

function currentRead(timestamp, since, now) {
  const ms = Date.parse(timestamp);
  // The native get_product and get_offers lanes are uncached. Reject older/copied observations.
  return Number.isFinite(ms) && ms >= since - 1000 && ms <= now;
}

export function createHostCatalog({ surface, shopifyCatalog, env = process.env, now = Date.now, shouldOfferPurchase = purchasability.shouldOfferPurchase } = {}) {
  const shopify = shopifyCatalog && createShopifyHostOffers(shopifyCatalog, now);
  function accepts(tool, field) {
    return !!surface.tools?.find(t => t.name === tool)?.inputSchema?.properties?.[field];
  }
  function enabledForCart() {
    return ucpEscalationEnabled(env) && merchantPricingEnabled(env) && mcpStorefrontCartPath(env) === "on";
  }
  async function detail(pid, mid, market, ctx, freshMerchantRead = false) {
    if (!validId(pid) || !validId(mid) || !await allowed(ctx, mid)) throw unavailable();
    const result = await surface.callTool("get_product", { product_id: pid, merchant_id: mid, ...(accepts("get_product", "market") ? { market } : {}) }, ctx, { freshMerchantRead });
    const row = result?.product ?? result;
    if (![row?.product_id, row?.id, row?.pivota_signature_id].includes(pid)) throw unavailable();
    if (sourceMerchant(row) && !await allowed(ctx, row.merchant_id)) throw unavailable();
    return row;
  }
  function primaryOffer(row, pid, mid, market, choice) {
    const host = seller(row);
    const summary = productSummary(row) || {};
    const val = choice ? variantPriceOf(choice.variant, row) : null;
    const currency = marketCurrencyOf(market);
    const amount = choice ? (val?.currency === currency && val.amount > 0 ? { amount_minor: val.amount, currency } : null)
      : priceOf(summary.price?.amount, summary.price?.currency, market);
    const key = choice ? variantKey(choice.id) : null;
    const restricted = row.commerce_verification?.required || liveReads.commerceBlocked(null, row);
    return { product_id: pid, merchant_id: mid, seller_domain: host, variant_ref: key, offer_ref: ref(pid, mid, host, key),
      title: safeTitle(choice ? variantLabelOf(choice.variant) : row.title), unit_price: restricted || row.commerce_verification?.price_trusted === false ? null : amount,
      availability: restricted || row.commerce_verification?.availability_trusted === false ? "unknown" : choice ? availabilityOf(choice.variant.availability?.in_stock ?? choice.variant.in_stock)
        : ["in_stock","out_of_stock"].includes(summary.availability) ? summary.availability : "unknown",
      as_of: asOf(row.price_as_of), provenance: "indexed_catalog", checkout_path: !restricted && host && enabledForCart() && seedLane.isExternalSeedSupplyMerchantId(mid) ? "verify_before_checkout" : "discovery_only" };
  }
  async function search_products(args, ctx) {
    if (!signedIn(ctx)) throw new HostCommerceError("AUTH_REQUIRED", "Connect a Pivota buyer or scoped guest to search products.");
    const { query, market, limit = 5 } = args ?? {};
    // Neither indexed reads nor supplier calls may see a private request.
    if (typeof market !== "string" || !/^[A-Z]{2}$/.test(market) ||
        Object.keys(args).some(k => !["query", "market", "limit"].includes(k)) ||
        !Number.isInteger(limit) || limit < 1 || limit > 10 || typeof query !== "string" ||
        query.length > 200 || retailPrivacy.isPrivateRetailText(query)) throw unavailable();
    if (!marketCurrencyOf(market)) return { market, products: [] };
    const [indexed, global] = await Promise.allSettled([
      surface.callTool("search_catalog", { query, market, page_size: limit }, ctx),
      shopify ? shopify.search(query, market, limit, ctx) : Promise.resolve([]),
    ]);
    if (indexed.status === "rejected" && !global.value?.length) throw indexed.reason;
    const result = indexed.value;
    const products = [];
    for (const row of (result?.products || []).slice(0, limit)) {
      const pid = productId(row), mid = sourceMerchant(row);
      if (!pid || (mid && !await allowed(ctx, mid))) continue;
      const store = seller(row);
      if (store && !await allowed(ctx, store)) continue;
      const card = primaryOffer(row, pid, mid, market, null);
      products.push({ ...card, variants: choices(row, pid, mid, store) });
    }
    if (global.status === "rejected" && !products.length) throw global.reason;
    // A Shopify SKU belongs to exactly one shop. Only merge a positive native
    // SKU and seller match. A similar name from another seller is a separate card.
    for (const candidate of global.value || []) {
      const indexed = products.find(p => p.provenance === "indexed_catalog" && p.seller_domain === candidate.seller_domain
        && candidate.variants.some(option => p.variants.some(v => v.variant_ref === variantKey(shopifyVariantNumber(option.variant_ref)))));
      if (!indexed) {
        products.push(candidate);
        continue;
      }
      indexed.variants = indexed.variants.map(v => {
        const observed = candidate.variants.find(option => variantKey(shopifyVariantNumber(option.variant_ref)) === v.variant_ref);
        return observed ? { ...observed, offer_ref: v.offer_ref, variant_ref: v.variant_ref } : v;
      });
    }
    return { market, products: products.slice(0, limit) };
  }

  // Only the registered matcher decides product / variant membership. Never infer it from titles.
  async function matched(pid, mid, market, chosen, ctx, freshMerchantRead = false) {
    if (chosen && !accepts("get_offers", "variant_id")) return [];
    const result = await surface.callTool("get_offers", { product_id: pid, merchant_id: mid, market, ...(chosen ? { variant_id: chosen } : {}), limit: 10 }, ctx, { freshMerchantRead });
    if (chosen && result?.metadata?.variant_id !== chosen) return [];
    const rows = [];
    for (const signal of (result?.signals || []).slice(0, 10)) {
      const val = signal?.value, merchant = sourceMerchant(val);
      if (!merchant || !await allowed(ctx, merchant)) continue;
      const host = canonicalReapMerchantDomain(val.execution_spec?.merchant_domain || merchant);
      if (host && !await allowed(ctx, host)) continue;
      // get_offers can return a retailer listing without a variant selector. It stays discovery-only.
      const ownId = val.execution_spec?.variant_id;
      const source = Array.isArray(val.variants) ? val.variants.slice(0, 50) : [];
      const options = source.filter(v => typeof v?.variant_id === "string" && v.variant_id);
      if (ownId && !options.some(v => variantKey(v.variant_id) === variantKey(ownId))) options.unshift({ variant_id: ownId });
      if (!options.length) options.push({});
      for (const option of options) {
        const id = option.variant_id, key = id ? variantKey(id) : null;
        const headline = !id || (ownId && key === variantKey(ownId));
        if (chosen && id && !headline && key !== variantKey(chosen)) continue;
        // A headline the merchant just confirmed takes precedence over a stored
        // option at the same ID. Keep money and stock from the same observation.
        const useHeadline = headline && !option.live_verified;
        const unitPrice = useHeadline ? priceOf(val.price, val.currency, market) : priceOf(option.price, option.currency, market);
        const stock = useHeadline ? val.in_stock : option.in_stock;
        const live = Boolean(val.live_read?.status === "verified" && (option.live_verified === true
          || (useHeadline && ownId && val.merchant_price_verified === true && val.stock_verified === true)));
        rows.push({ host, live, sourceTime: val.live_read?.checked_at, row: {
          product_id: pid, merchant_id: merchant, seller_domain: host, title: safeTitle(option.title || val.merchant_name),
          offer_ref: ref(pid, mid, host || merchant, key), variant_ref: key, unit_price: unitPrice,
          availability: availabilityOf(stock), as_of: asOf(live ? val.live_read.checked_at : val.price_as_of),
          provenance: "offer_matcher", checkout_path: "discovery_only", delivery_estimate: null,
        } });
      }
    }
    return rows;
  }
  async function compare_offers(args, ctx) {
    const { product_id: pid, merchant_id: mid = "external_seed", market, variant_ref } = args;
    if (!signedIn(ctx)) throw unavailable();
    if (!marketCurrencyOf(market)) return { market, offers: [], incomplete: true, reasons: ["market_not_priced"] };
    if (shopify && isShopifyProduct(pid)) {
      const offers = await shopify.compare(pid, mid, market, variant_ref, ctx);
      return { market, offers, incomplete: true, reasons: ["delivered_totals_unknown", variant_ref ? "exact_sku_only" : "variant_not_selected"] };
    }
    let row;
    try {
      row = await detail(pid, mid, market, ctx);
    } catch (error) {
      if (args.merchant_id === undefined && error instanceof HostCommerceError && error.code === "OFFER_UNAVAILABLE") {
        throw new HostCommerceError(error.code, "The comparison is unavailable. If the selected search_products result contains a merchant_id, retry with its product_id and merchant_id.");
      }
      throw error;
    }
    const host = seller(row), variants = realVariantsOf(row);
    const chosen = variant_ref ? variants.find(v => variantKey(v.id) === variant_ref) : null;
    const anchorRows = shopify && host && await allowed(ctx, host)
      ? await shopify.anchor(row, host, market, ctx).catch(() => []) : [];
    if (variant_ref && !chosen && !anchorRows.some(r => r.variant_ref === variant_ref || variantKey(r.number) === variant_ref)) throw unavailable();
    const matches = await matched(pid, mid, market, chosen?.id, ctx);
    const offers = variant_ref && !chosen ? [] : matches.map(m => m.row);
    // The matcher can lack a seller-native item id. Only the catalog row that the
    // checkout resolver can bind to this exact seller and option can be handed off.
    if ((!variant_ref || chosen) && (!host || await allowed(ctx, host))) for (const v of chosen ? [chosen] : variants.slice(0, 50)) {
      const own = { ...primaryOffer(row, pid, mid, market, v), delivery_estimate: null };
      const index = offers.findIndex(o => own.offer_ref && o.offer_ref === own.offer_ref);
      if (index < 0) offers.push(own);
      else offers[index] = { ...offers[index], checkout_path: own.checkout_path };
    }
    for (const entry of anchorRows) {
      if (variant_ref && entry.variant_ref !== variant_ref && variantKey(entry.number) !== variant_ref) continue;
      const index = offers.findIndex(o => o.seller_domain === entry.seller_domain && (o.variant_ref === entry.variant_ref || o.variant_ref === variantKey(entry.number)));
      const fresh = shopify.publicOffer(entry);
      if (index < 0) offers.push(fresh);
      else offers[index] = { ...offers[index], unit_price: fresh.unit_price, availability: fresh.availability,
        provenance: fresh.provenance, as_of: fresh.as_of, ...(fresh.product_url ? { product_url: fresh.product_url } : {}) };
    }
    const reasons = ["delivered_totals_unknown", "eligible_sources_only"];
    if (!variant_ref) reasons.push("variant_not_selected");
    if (chosen && !accepts("get_offers", "variant_id")) reasons.push("exact_variant_matching_unavailable");
    return { market, offers, incomplete: true, reasons };
  }

  async function inspect({ offer_ref, market, quantity }, ctx) {
    if (!signedIn(ctx) || !marketCurrencyOf(market)) throw unavailable();
    const { pid, mid, sellerKey, vid } = readRef(offer_ref);
    const since = now();
    const row = await detail(pid, mid, market, ctx, true), host = seller(row);
    let response, selection;
    if (host && merchantKey(host) === sellerKey) {
      if (!await allowed(ctx, host)) throw unavailable();
      const variants = realVariantsOf(row);
      const compatible = vid ? variants.filter(v => variantKey(v.id) === vid) : variants;
      const choice = compatible.length === 1 ? compatible[0] : null;
      if (vid && !choice) throw unavailable();
      const own = primaryOffer(row, pid, mid, market, choice);
      const live = row.live_read;
      const verified = !!(choice && accepts("get_product", "market") && live?.status === "verified" && live.market === market
        && live.source === "merchant_ucp_lookup_catalog" && currentRead(live.checked_at, since, now())
        && choice.variant.live_read?.status === "verified" && !liveReads.commerceBlocked(null, row)
        && own.unit_price && own.availability !== "unknown");
      const target = escalationTargetOf(row);
      const catalogMerchant = sourceMerchant(row);
      const gid = choice && sellerVariantGidOf(row, host, choice.id);
      // The product reader checked choice.id. A disagreeing source_variant_id
      // would send another SKU to the seller's cart even though the read succeeded.
      const sameSku = gid && liveReads.numericVariantId(choice.id) === liveReads.numericVariantId(gid);
      if (verified && own.availability === "in_stock" && sameSku && target && judgeRowSeller(host, row, target).ok
        && enabledForCart() && catalogMerchant && seedLane.isExternalSeedSupplyMerchantId(catalogMerchant)) {
        let decision;
        try { decision = await shouldOfferPurchase({ domain: host, market, rail: purchasability.RAIL.human }); }
        catch { /* A missing gate decision permits discovery only. */ }
        if (decision?.source === purchasability.SOURCE.gate && decision.offer === true) {
          selection = { product_id: pid, merchant_id: catalogMerchant, variant_id: choice.id, seller_host: host, unit_price: own.unit_price };
        }
      }
      const { title, ...fields } = own;
      response = { ...fields, status: !choice ? "variant_required" : verified ? "live_verified" : "unverified",
        provenance: verified ? "merchant_catalog" : "indexed_catalog", as_of: verified ? asOf(live.checked_at) : own.as_of,
        checkout_path: selection && signedIn(ctx) ? "checkout_handoff" : "discovery_only",
        variants: !choice ? choices(row, pid, mid, host) : [] };
    } else {
      // No catalog row for this sibling seller. It can be read through the matcher;
      // creating a cart from the anchor's SKU would substitute the primary seller.
      const hits = (await matched(pid, mid, market, null, ctx, true)).filter(hit => hit.row.offer_ref === offer_ref);
      if (hits.length !== 1) throw unavailable();
      const hit = hits[0], { title, delivery_estimate, ...fields } = hit.row;
      const verified = Boolean(vid && hit.live && fields.unit_price && fields.availability !== "unknown" && currentRead(hit.sourceTime, since, now()));
      response = { ...fields, status: verified ? "live_verified" : "unverified",
        provenance: verified ? "merchant_catalog" : "offer_matcher", variants: [] };
    }
    return { selection, primaryRow: host && merchantKey(host) === sellerKey ? row : null, display: { ...response, market, quantity,
      quantity_verified: response.status === "live_verified" && response.availability === "in_stock" && quantity === 1,
      destination_eligibility: response.status === "live_verified" ? "market_priced" : "unknown",
      shipping: null, tax: null, delivery_estimate: null } };
  }
  return { search_products, compare_offers,
    async get_live_offer(args, ctx) {
      if (!signedIn(ctx) || !marketCurrencyOf(args.market)) throw unavailable();
      if (args.offer_ref.startsWith("sf1_")) {
        if (!shopify) throw unavailable();
        return shopify.live(args, ctx);
      }
      const result = await inspect(args, ctx);
      if (!shopify || result.display.status === "live_verified" || !result.primaryRow) return result.display;
      const records = await shopify.anchor(result.primaryRow, result.display.seller_domain, args.market, ctx).catch(() => []);
      if (!records.length) {
        if (result.display.status === "variant_required" && !result.display.variants.length) return { ...result.display, status: "unverified" };
        return result.display;
      }
      const { vid } = readRef(args.offer_ref);
      const selected = vid ? records.find(r => variantKey(r.number) === vid) : null;
      if (vid && !selected) return result.display;
      const observed = shopify.display(records, args, selected);
      if (!selected && result.display.variants?.length) {
        // Keep the indexed choices' own refs (as search_products does): Shopify's observation refines them, and an
        // sf1_ ref offered in their place could never reach prepare_checkout. With no indexed choice, Shopify's
        // options are the only ones (discovery only).
        observed.variants = (result.display.variants || []).map(v => {
          const seen = observed.variants.find(option => variantKey(shopifyVariantNumber(option.variant_ref)) === v.variant_ref);
          return seen ? { ...seen, offer_ref: v.offer_ref, variant_ref: v.variant_ref } : v;
        });
      }
      return { ...observed, product_id: result.display.product_id, merchant_id: result.display.merchant_id,
        offer_ref: args.offer_ref, variant_ref: selected ? vid : null };
    },
    async resolveForCheckout(args, ctx) {
      if (!signedIn(ctx)) throw unavailable();
      if (args.offer_ref.startsWith("sf1_")) throw blocked();
      const { selection } = await inspect(args, ctx);
      if (!selection || !readRef(args.offer_ref).vid) throw blocked();
      return selection;
    },
  };
}
