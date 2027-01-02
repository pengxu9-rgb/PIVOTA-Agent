// A product URL is a lookup key only. Neither the seller nor a payment provider is contacted here.
// The backend resolves the URL independently under its merchant, market and purchase eligibility gates.
import schemas from "../../src/services/purchaseLinkSchemas.js";
import promotions from "../../src/services/agenpazPromotion.js";
import compatibility from "../../src/services/checkoutCompatibility.js";
import productUrl from "../../src/selection/productUrl.js";
import witness from "../../src/services/reapSelectionWitness.js";
import storefront from "../../src/services/storefrontProduct.js";
import pasted from "../../src/services/pastedProductLink.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import sandbox from "../../src/config/sandbox.js";
import guestBrowserGateway from "../../src/config/agenpazGuestBrowserGateway.js";
import { marketNotSupportedError, storeLimitError } from "./toolValidationError.js";

// AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED, read per tools/list and per call. Off: the listing, the link gate and
// the purchase hop are exactly as before the guest-browser lane. Both the listing and the call-time gate read it
// through this one function, so a listed tool never promises a link the call would refuse, or the reverse.
export const guestBrowserGatewayOn = (env = process.env) => guestBrowserGateway.guestBrowserGatewayEnabled(env);

const pairs = guestBrowserGateway.linkCurrencies;
const expanded = () => guestBrowserGatewayOn() && !sandbox.isSandbox();
export const LINK_MARKETS = Object.freeze({
  get markets() { return Object.freeze(expanded() ? Object.keys(pairs) : ["US"]); },
  get currencies() { return Object.freeze(expanded() ? Object.values(pairs) : ["USD"]); },
});

// The only capability proven by this pilot. Never let implicit backend fallback choose an
// unprepared rail. Changing this requires matching backend preparation and buyer-page support.
export const LINK_PILOT_RAIL = "a2a";
// THE SANDBOX ONLY: the lane runs on the simulated Reap rail there, where the A2A rail is forbidden (src/config/
// sandbox.js) and nothing is charged or ordered. The backend makes the same choice on its own (routes/
// agent_commerce_purchases.py `_link_rail`) and answers "reap" in prepare; a mismatch is refused, never routed.
export const LINK_RAIL_SETTING = "AGENT_PURCHASE_LINK_RAIL";
const SANDBOX_LINK_RAIL = "reap";

/** The rail every product-link call names, read per call: "reap" only in the sandbox with the setting saying so;
 * otherwise, whatever the setting says, LINK_PILOT_RAIL. */
export function linkRail(env = process.env) {
  if (sandbox.isSandbox(env) && String((env && env[LINK_RAIL_SETTING]) || "").trim().toLowerCase() === SANDBOX_LINK_RAIL) {
    return SANDBOX_LINK_RAIL;
  }
  return LINK_PILOT_RAIL;
}
const { PREPARE_PURCHASE, PREPARE_TOOL, GUEST_PREPARE_TOOL, HOSTED_PREPARE_TOOL, linkFields, storefrontId } = schemas;
export { PREPARE_PURCHASE, PREPARE_TOOL };
/** prepare_purchase as listed now (read per tools/list and per call). */
export function prepareTool(env = process.env, hosted = false) {
  if (!guestBrowserGatewayOn(env)) return PREPARE_TOOL;
  if (sandbox.isSandbox(env)) return GUEST_PREPARE_TOOL;
  if (hosted) return HOSTED_PREPARE_TOOL;
  const schema = GUEST_PREPARE_TOOL.inputSchema;
  return { ...GUEST_PREPARE_TOOL,
    description: "Give a product URL to list its choices: Shopify, or an eligible US storefront. A page with one item lists that item. Quantity defaults to one and market to US. After selection_required, ask the buyer to choose and call prepare_purchase again with variant_id and the same market before requesting purchase approval or calling start_purchase. If the answer has a product_url, use it from then on. No charge or reservation. Guest checkout and card acceptance are verified later." + schemas.PREPARE_SAFETY + compatibility.GUIDANCE + promotions.GUIDANCE,
    inputSchema: { ...schema, required: ["product_url"], properties: {
      ...schema.properties, product_url: { type: "string", maxLength: 2048, description: "Canonical HTTPS storefront product page. Omit variant_id to discover the item or its available options. " + schemas.PASTED_LINK },
      market_country: { type: "string", enum: Object.keys(pairs) },
    } },
  };
}

export function withProductLinks(tool, guest = false) {
  const multi = guest && expanded();
  const ids = ["merchant_id", "product_id"];
  const schema = tool.inputSchema;
  return {
    ...tool,
    description: tool.description + " Supply merchant_id and product_id, or the merchant_domain, product_url and exact variant_id checked by prepare_purchase. Use the checked market and currency for the link" + (schema.properties.payment_preference ? " and omit payment_preference" : "") + ". If reconciliation_required is true or retry_allowed is false, only poll get_order for the same order.",
    inputSchema: {
      ...schema,
      properties: { ...schema.properties, ...linkFields(guest), ...(guest ? { variant_id: storefrontId } : {}) },
      required: schema.required.filter(k => !ids.includes(k)),
      oneOf: [
        { required: ids, properties: { merchant_domain: false, product_url: false,
          ...(guest ? { variant_id: { pattern: storefront.NATIVE_ID.source } } : {}) } },
        { required: ["merchant_domain", "product_url", "variant_id"], properties: {
          merchant_id: false, product_id: false, expected_currency: multi ? { enum: Object.values(pairs) } : { const: "USD" },
          ...(schema.properties.payment_preference ? { payment_preference: false } : {}),
          shipping_address: { properties: { country: multi ? { enum: Object.keys(pairs) } : { const: "US" } } },
        } },
      ],
    },
  };
}

// List contact collection only while the page and the purchase tool both support it.
// Keep the full-address requirement on both original branches, including catalog IDs.
export function withHostedShipping(tool) {
  const schema = tool.inputSchema;
  const [, link] = schema.oneOf;
  return {
    ...tool,
    description: tool.description + " For a US product link only, the buyer can enter their own email and address on the signed AgenPaz page. Set collect_shipping to true and omit customer_email and shipping_address. Keep this choice on retries.",
    inputSchema: {
      ...schema,
      required: schema.required.filter(k => k !== "shipping_address"),
      properties: {
        ...schema.properties,
        collect_shipping: { type: "boolean", const: true, description: "Collect email and US shipping details on the buyer page." },
        customer_email: { ...schema.properties.customer_email, description: "Omit with collect_shipping. Otherwise required unless the verified credential provides it." },
      },
      oneOf: [
        ...schema.oneOf.map(branch => ({
          required: [...branch.required, "shipping_address"],
          properties: { ...branch.properties, collect_shipping: false },
        })),
        {
          required: [...link.required, "collect_shipping"],
          properties: { ...link.properties, expected_currency: { const: "USD" }, customer_email: false, shipping_address: false },
        },
      ],
    },
  };
}

export function usesProductLink(args) {
  return Object.hasOwn(args, "product_url") || Object.hasOwn(args, "merchant_domain");
}

export function usesHostedShipping(args) {
  return usesProductLink(args) && Object.hasOwn(args, "collect_shipping") && args.collect_shipping === true;
}

const hostKey = host => host.toLowerCase().replace(/^www\./, "");
// Says where a visit came from, on any store: advertising, and the click tag on the links we hand out ourselves.
const TRACKING_FIELD = /^(?:utm_[a-z0-9_]+|gclid|fbclid|srsltid|pvt_click_id|pvt_rk)=[a-z0-9._%+-]*$/i;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

// Deliberately narrow first release. Only literal Shopify product paths and an optional same-variant
// selector. Drop tracking params before transport. Reject unknown selectors, including encoded keys,
// instead of silently removing a choice that could point at a different product.
function shopifyLinkSelector(args) {
  const { merchant_domain: host, product_url: url, variant_id: id } = args;
  if (typeof host !== "string" || host.length > 253 || !HOST.test(host)
      || typeof id !== "string" || !/^[1-9][0-9]{0,19}$/.test(id)
      || typeof url !== "string" || url.length > 2048 || /[^!-~]/.test(url)) return null;
  const match = /^https:\/\/([^/?#]+)(\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:collections\/[a-z0-9_-]+\/)?products\/[a-z0-9_-]+\/?)(?:\?([^#]*))?(?:#(.*))?$/i.exec(url);
  if (!match || !HOST.test(hostKey(host)) || /^www\.www\./i.test(host) || !HOST.test(match[1]) || hostKey(match[1]) !== hostKey(host)) return null;
  for (const section of match.slice(3)) {
    if (!section) continue;
    for (const field of section.split("&")) {
      if (field === "variant=" + id || TRACKING_FIELD.test(field)) continue;
      if (productUrl.isShopifySearchField(field)) continue;
      return null;
    }
  }
  return { merchant_domain: hostKey(host), product_url: "https://" + match[1].toLowerCase() + match[2], variant_id: id };
}

// Product routes only. The server must verify the platform, canonical URL and exact item. Optional same-variant
// selector. Drop tracking params before transport. Reject unknown selectors, including encoded keys,
// instead of silently removing a choice that could point at a different product.
function guestLinkSelector(args) {
  const { merchant_domain: host, product_url: url, variant_id: id } = args;
  if (typeof host !== "string" || host.length > 253 || !HOST.test(host)
      || typeof url !== "string" || url.length > 2048 || /[^!-~]/.test(url)) return null;
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(url);
  if (!match) return null;
  const urlHost = match[1].toLowerCase();
  // www-folded on BOTH sides: a seller named with or without www matches its page served from
  // either. A doubled www. seller is refused here; a doubled www. page host then folds to a
  // www. host, which never equals the folded seller. Any other host is refused.
  if (!HOST.test(hostKey(host)) || /^www\.www\./i.test(host) || !HOST.test(urlHost)
      || hostKey(urlHost) !== hostKey(host)) return null;
  const path = match[2];
  const shared = storefront.SHOPIFY_PATH.test(path) && !storefront.NATIVE_ID.test(id);
  if (shared && (!expanded() || match[3] !== undefined || match[4] !== undefined
      || (args.market_country ?? args.shipping_address?.country ?? "US") !== "US"
      || (args.expected_currency ?? "USD") !== "USD")) return null;
  const shopify = storefront.SHOPIFY_PATH.test(path) && !shared;
  if (!storefront.isStorefrontSelection(path, id) || (!shopify && args.quantity !== 1)) return null;
  for (const section of match.slice(3)) {
    if (!section) continue;
    for (const field of section.split("&")) {
      if (field === "variant=" + id || TRACKING_FIELD.test(field)) continue;
      if (shopify && productUrl.isShopifySearchField(field)) continue;
      return null;
    }
  }
  // A page-read store is fetched at the host its page is served from, and the backend binds that
  // exact origin (url == https://<merchant_domain><path>), so it is named by its URL host. The
  // backend folds www. for its merchant key either way. Shopify keeps the folded seller host.
  return { merchant_domain: shopify ? hostKey(host) : urlHost, product_url: "https://" + urlHost + match[2], variant_id: id };
}

// The one link gate every caller uses (linkProblems, purchaseLinkSelector), read per call with the listing's flag.
function linkSelector(args, env = process.env) {
  return guestBrowserGatewayOn(env) ? guestLinkSelector(args) : shopifyLinkSelector(args);
}

// WELL-FORMED BUT NOT SERVED. A country or market is well formed as exactly two ASCII letters, any case, as the
// backend reads it (routes/agent_commerce_purchases.py: `[A-Za-z]{2}`, matched whole, then upper-cased): a padded
// value (" gb ") is malformed there, so it is malformed here too. A currency is well formed only as three
// UPPER-case letters: the format check and the input schema's pattern (`^[A-Z]{3}$`). What is ACCEPTED does not
// change: only the exact code passes, as before. A well-formed value naming a market not served is `unsupported`
// (MARKET_NOT_SUPPORTED when it is the only kind of problem), reported as its upper-case code; a missing value, a
// malformed one (padded included), or another spelling of a served code ("us") is a plain problem
// (INVALID_ARGUMENTS), with the message it always had.
const LINK_FIELD_FORMS = Object.freeze({
  market_country: { form: /^[A-Za-z]{2}$/, served: () => LINK_MARKETS.markets },
  "shipping_address.country": { form: /^[A-Za-z]{2}$/, served: () => LINK_MARKETS.markets },
  expected_currency: { form: /^[A-Z]{3}$/, served: () => LINK_MARKETS.currencies },
});

/** The problem with a link's market field, or null when it names a served code exactly. */
export function marketFieldProblem(field, raw, suffix = "", single = false) {
  const { form, served } = LINK_FIELD_FORMS[field];
  const codes = single ? served().slice(0, 1) : served();
  if (typeof raw === "string" && codes.includes(raw)) return null;
  const message = `must be ${codes.join(" or ")}${suffix}`;
  const text = typeof raw === "string" ? raw : "";
  if (!form.test(text) || codes.includes(text.toUpperCase())) return { field, message };
  const value = text.toUpperCase();
  return { field, message: `is ${value}, not served${suffix} (served: ${codes.join(", ")})`, unsupported: { field, value } };
}

/**
 * The data of a MARKET_NOT_SUPPORTED refusal for these problems (src/services/marketNotSupported.js shape), or null
 * unless there is at least one problem and EVERY one is a well-formed market, country or currency not served.
 */
export function marketProblemsDetail(problems, single = false) {
  if (!Array.isArray(problems) || problems.length === 0 || !problems.every(p => p && p.unsupported)) return null;
  const named = problems.map(p => ({ field: p.unsupported.field, value: p.unsupported.value }));
  return {
    field: named[0].field, value: named[0].value, supported_markets: single ? ["US"] : [...LINK_MARKETS.markets],
    ...(named.some(p => p.field === "expected_currency") ? { supported_currencies: single ? ["USD"] : [...LINK_MARKETS.currencies] } : {}),
    problems: named,
  };
}

const SHOPLINE_SKU = /^[1-9][0-9]{20,31}$/;
const SHOPLAZZA_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// Only literal, bounded tags on previews. Never decode campaign values into query fields.
const CAMPAIGN_FIELD = /^(utm_source|utm_medium|utm_campaign|utm_content|utm_term|utm_id|gclid|fbclid|srsltid|gad_source|gad_campaignid|msclkid|ttclid)=[A-Za-z0-9._~-]{1,128}$/;
const PAGE_EVIDENCE = ["woocommerce", "bigcommerce", "multipart_form", "structured", "form"];

// Only discard literal, unique advertising fields alongside one explicit option.
// Do not decode a second selector, market hint or internal attribution token.
function merchantSelector(query) {
  const pairs = query.split("&");
  const index = pairs.findIndex(pair => (pair.startsWith("sku=") && SHOPLINE_SKU.test(pair.slice(4)))
    || (pair.startsWith("variant=") && SHOPLAZZA_UUID.test(pair.slice(8))));
  if (index < 0) return null;
  const [field, id] = pairs.splice(index, 1)[0].split("=");
  return campaignFields(pairs) ? { field, id } : { reason: "link_unknown_parameter" };
}

function campaignFields(pairs) {
  const seen = new Set();
  for (const pair of pairs) {
    const tag = CAMPAIGN_FIELD.exec(pair);
    if (!tag || seen.has(tag[1])) return false;
    seen.add(tag[1]);
  }
  return true;
}

// A single literal storefront selector on a preview. Keep the product address and
// exact ID together and require the corresponding signed native proof on return.
// No fragments, default options, aliasing, or purchase-start normalization.
function merchantPreview(args) {
  const url = args.product_url;
  if (args.quantity !== 1 || args.market_country !== "US" || typeof url !== "string"
      || url.length > 2048 || /[^!-~]/.test(url)) return null;
  const parts = /^https:\/\/([^/?#]+)(\/products\/[a-z0-9-]+)\?(.+)$/.exec(url);
  if (!parts || !storefront.isSharedProductPage(parts[2])) return null;
  const [, host, path, query] = parts;
  if (host !== args.merchant_domain || host !== host.toLowerCase() || !HOST.test(host)) return null;
  const tenant = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopline\.com$/.test(host);
  // A US market hint must agree with the request. Only the plain page's
  // independent US/USD proof can support this preview.
  const market = tenant && /^(?:country=US&sku=([0-9]+)|sku=([0-9]+)&country=US)$/.exec(query);
  // A tenant link can carry just the market. Never discover or default a SKU
  // from the plain page when the caller supplied no exact selection.
  // A tagged market link also needs the exact SKU separately. Reject duplicate
  // hints and mixed selectors here, before generic Shopify URL handling.
  const fields = query.split("&");
  const separate = tenant && !market && fields.includes("country=US");
  if (separate) {
    fields.splice(fields.indexOf("country=US"), 1);
    if (!campaignFields(fields)) return { args, reason: "link_unknown_parameter" };
  }
  const selector = !market && !separate && merchantSelector(query);
  if (!selector && !market && !separate) return null;
  // Never fall through to the generic reader, which accepts internal attribution tags.
  if (selector?.reason) return { args, reason: selector.reason };
  const shopline = !selector || selector.field === "sku";
  if (tenant && !shopline) return { args, reason: "link_unknown_parameter" };
  const id = separate ? args.variant_id : selector ? selector.id : market[1] || market[2];
  if (separate && (!Object.hasOwn(args, "variant_id") || typeof id !== "string" || !SHOPLINE_SKU.test(id))) {
    return { args, reason: "link_shopline_sku_required" };
  }
  if (market && !SHOPLINE_SKU.test(id)) return null;
  if (Object.hasOwn(args, "variant_id") && args.variant_id !== id) return { args, reason: "link_variant_conflict" };
  return { args: { ...args, product_url: "https://" + host + path, variant_id: id }, reason: null, read: true,
    merchantEvidence: shopline ? [tenant ? "shopline" : "shopline_domain"] : ["shoplazza_ajax", "shoplazza_store_ajax"] };
}

// The link as pasted, reduced to the product's own address BEFORE any check below (src/services/pastedProductLink.js).
// Those checks are unchanged and all still run on the result. `market` is the one the caller named, if any.
//
// A link that the checks below already take is left to them, so the same call keeps producing the same request: the
// backend keys a purchase to it. With a separate variant_id, `plain` is then the product's own address, for a preview
// that the backend cannot answer at the address with a prefix. Without one, `selector` is what those checks made of
// the link. They already shorten an address, so an exact variant in the link needs no more proof than before, and a
// link that names no variant still needs a store proven to be Shopify when more than advertising fields was dropped.
// Hosted agents always had to send a variant_id, so for them none of these links was taken before: each needs that proof,
// and an address that a purchase could not start from is refused before the buyer chooses anything.
//
// A preview may take the variant the link states. A purchase never does: start_purchase needs the variant_id the buyer
// approved, and one that disagrees is refused, unless the link carries our own tag: a listing chose that one. Nor does it
// drop a prefix: only a preview can prove that the shorter address is the same product, and it returns that address.
function readPastedLink(args, prepare, market, hosted = false) {
  if (!expanded()) return { args, reason: null };
  const merchant = prepare && merchantPreview(args);
  if (merchant) return merchant;
  const link = pasted.pastedProductLink(args.product_url, { variantId: args.variant_id, market });
  if (Object.hasOwn(args, "variant_id") && linkSelector(args)) {
    return { args, reason: null, plain: prepare && link.ok && link.moved ? link.product_url : null };
  }
  const known = prepare && !Object.hasOwn(args, "variant_id") ? previewSelector(args) : null;
  if (known && (!hosted || link.ok)) {
    const same = link.ok && !link.shopify_only && link.product_url === known.product_url;
    return { args: { ...args, ...known }, reason: null, selector: known, read: true, shopifyOnly: !same,
      moved: hosted && (link.moved || (link.shopify_only && Boolean(known.variant_id))) };
  }
  if (!link.ok) return { args, reason: link.reason };
  if (!prepare && link.moved) return { args, reason: "link_not_prepared" };
  const adopt = prepare && link.variant_id && !Object.hasOwn(args, "variant_id");
  // A Shopify store names the product without a slash at the end, and that is the address a preview returns.
  const native = !Object.hasOwn(args, "variant_id") || storefront.NATIVE_ID.test(args.variant_id);
  // The few other stores whose product address does end in a slash are asked for it as pasted (`slashed`).
  const url = prepare && native ? link.product_url.replace(/(\/products\/[^/]+)\/$/i, "$1") : link.product_url;
  return { args: { ...args, product_url: url, ...(adopt ? { variant_id: link.variant_id } : {}) }, reason: null,
    read: true, moved: link.moved, shopifyOnly: link.shopify_only, adopted: Boolean(adopt),
    slashed: url !== link.product_url && !link.shopify_only ? link.product_url : null };
}

/** Whether naming no option may help after this refusal of a named one: the store lists what it sells now. */
export function listsOptionsWithout(code, why) {
  return expanded() && code === "row_variant_unverified" && (!why || why === "variant_mismatch");
}

/** Whether this product link has a market or collection prefix that the product's own address does not have. */
export function hasLinkPrefix(url) {
  const path = expanded() && /^https:\/\/[^/]+(\/.*)$/i.exec(url)?.[1];
  return Boolean(path) && storefront.SHOPIFY_PATH.test(path) && !/^\/products\//i.test(path);
}

function previewArgs(args) {
  if (!expanded()) return args;
  const match = typeof args.product_url === "string" && /^https:\/\/([^/?#]+)/i.exec(args.product_url);
  return { quantity: 1, market_country: "US", merchant_domain: match ? match[1].toLowerCase() : "", ...args };
}

function previewSelector(args) {
  if (!expanded() || Object.hasOwn(args, "variant_id")) return linkSelector(args);
  const page = productUrl.canonicalProductUrl(args.product_url);
  const host = args.merchant_domain;
  if (!page.ok) {
    // Preserve www, case and trailing slash. Only tracking fields may be dropped.
    const url = args.product_url;
    if (typeof url !== "string" || url.length > 2048 || /[^!-~]/.test(url)
        || typeof host !== "string" || !HOST.test(host) || /^www\.www\./i.test(host)) return null;
    const match = /^https:\/\/([^/?#]+)(\/[^?#]*)(?:\?([^#]*))?$/.exec(url);
    if (!match) return null;
    const origin = match[1].toLowerCase(), path = match[2];
    if (!HOST.test(origin) || /^www\.www\./.test(origin) || hostKey(host) !== hostKey(origin)
        || !HOST.test(hostKey(origin)) || /\/products\//i.test(path) || !storefront.isStorefrontPath(path)
        || (match[3] && !match[3].split("&").every(v => TRACKING_FIELD.test(v)))) return null;
    return { merchant_domain: origin, product_url: "https://" + origin + path };
  }
  if (typeof host !== "string" || !HOST.test(host) || hostKey(host) !== page.host_key
      || (page.locale && args.market_country !== "US")) return null;
  return { merchant_domain: page.host_key, product_url: page.product_url,
    ...(page.variant_id ? { variant_id: page.variant_id } : {}) };
}

export function linkProblems(args, prepare = false, hosted = false) {
  const link = readPastedLink(prepare && !hosted ? previewArgs(args) : args, prepare,
    prepare ? args.market_country : args.shipping_address?.country, hosted);
  args = link.args;
  const problems = [];
  const need = (field, ok, message) => { if (!ok) problems.push({ field, message }); };
  const market = (problem) => { if (problem) problems.push(problem); };
  const selector = link.reason ? null : link.selector ?? (prepare ? previewSelector(args) : linkSelector(args));
  // A market this lane does not serve is the whole answer: no other page of the store can help.
  const country = prepare ? marketFieldProblem("market_country", args.market_country, "", hosted)
    : usesHostedShipping(args) ? null : marketFieldProblem("shipping_address.country", args.shipping_address?.country, "", hosted);
  need("product_url", selector || (link.reason === "link_market_conflict" && country?.unsupported), (link.reason && "was not accepted: " + pasted.linkMessage(link.reason).replace(/[.]$/, ""))
    || "requires the seller's HTTPS product page, a matching domain and an exact variant for checkout");
  if (prepare) {
    if (!selector?.variant_id) need("quantity", args.quantity === 1, "discovery requires quantity one");
    market(marketFieldProblem("market_country", args.market_country, "", hosted));
    need("quantity", Number.isSafeInteger(args.quantity) && args.quantity >= 1 && args.quantity <= 10, "must be 1 to 10");
  } else {
    need("product_url", !Object.hasOwn(args, "merchant_id") && !Object.hasOwn(args, "product_id"), "cannot be combined with catalog IDs");
    if (usesHostedShipping(args)) {
      need("shipping_address", !Object.hasOwn(args, "shipping_address"), "omit it with collect_shipping");
      need("customer_email", !Object.hasOwn(args, "customer_email"), "omit it with collect_shipping");
    } else {
      market(marketFieldProblem("shipping_address.country", args.shipping_address?.country, " for a product link", hosted));
    }
    market(marketFieldProblem("expected_currency", args.expected_currency, " for a product link", hosted));
    const deliverTo = usesHostedShipping(args) ? "US" : args.shipping_address?.country;
    if (!hosted && expanded() && Object.hasOwn(pairs, deliverTo) && LINK_MARKETS.currencies.includes(args.expected_currency))
      need("expected_currency", pairs[deliverTo] === args.expected_currency, "must match the delivery market");
    need("payment_preference", !Object.hasOwn(args, "payment_preference"), "omit it for a product link");
  }
  return problems;
}

export function purchaseLinkSelector(args) {
  const link = readPastedLink(args, false, args.shipping_address?.country);
  const selector = link.reason ? null : linkSelector(link.args);
  if (!selector) throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", { reason: "invalid_request" });
  return selector;
}

// The backend binds a dynamic proof to the exact product URL host. Shopify's request
// merchant is the same host with one www. folded. Keep both spellings only for that
// validated URL: folding the response itself would also allow an unsolicited alias.
function matchesPreparedHost(host, selector, guest) {
  return host === selector.merchant_domain ||
    (guest && host === "www." + selector.merchant_domain && host === new URL(selector.product_url).hostname);
}

// A live Shopify selection can include up to 50 picker options. The chosen variant
// is proved by its own node and may be outside that page. Never choose from this list,
// publish it as the selection, or let it contradict the exact variant's proof.
function validVariantPage(page, selected, storefrontPath = null) {
  // Shared paths still allow only one generic item. A pinned Shoplazza picker has its own proof below.
  if (storefrontPath && (!Array.isArray(page) || (page.length === 1 ? page[0]?.available !== true
    : storefront.isSharedProductPage(storefrontPath)
      || !page.every(v => v?.options?.length > 0 && (v.variant_title === null) === (page[0].variant_title === null))
      || new Set(page.map(v => JSON.stringify([v.variant_title, v.options]))).size !== page.length))) return false;
  return validOptions(page, selected, id => (storefrontPath
    ? storefront.isStorefrontSelection(storefrontPath, id) : storefront.NATIVE_ID.test(id)));
}

// The backend checked the store, every SKU and the complete radio matrix. This
// proof permits listing choices only. A subsequent prepare must read the buyer's UUID.
function validStorePicker(o, path) {
  const rows = o.variants;
  if (o.option_source !== "shoplazza_store_ajax" || o.market !== "US" || o.currency !== "USD"
      || !validOptions(rows, o, id => SHOPLAZZA_UUID.test(id) && storefront.isStorefrontSelection(path, id)) || rows.length < 2) return false;
  const names = rows[0].options.map(x => x.name);
  if (names.length < 1 || names.length > 3 || new Set(names).size !== names.length) return false;
  const values = names.map(() => new Set());
  const titles = new Set();
  const label = s => s.trim() === s && !/[<>]|:\/\//.test(s);
  for (const row of rows) {
    if (!row.available || row.unit_price_minor !== rows[0].unit_price_minor
        || row.options.length !== names.length || row.options.some((x, i) =>
          x.name !== names[i] || !label(x.name) || !label(x.value))
        || row.variant_title !== row.options.map(x => x.value).join("-")
        || titles.has(row.variant_title)) return false;
    titles.add(row.variant_title);
    row.options.forEach((x, i) => values[i].add(x.value));
  }
  return values.reduce((n, set) => n * set.size, 1) === rows.length;
}

/** Up to 50 different options, each with an ID `validId` takes, a price in `selected.currency` and its own stock. */
export function validOptions(page, selected, validId) {
  if (!Array.isArray(page) || !page.length || page.length > 50) return false;
  const seen = new Set();
  const label = s => typeof s === "string" && s.length > 0 && s.length <= 255 && !/[\x00-\x1f\x7f]/.test(s);
  for (const v of page) {
    if (!v || Object.keys(v).length !== 6 || typeof v.variant_id !== "string" || !validId(v.variant_id)
        || seen.has(v.variant_id) || (v.variant_title !== null && !label(v.variant_title))
        || v.currency !== selected.currency || !Number.isSafeInteger(v.unit_price_minor) || v.unit_price_minor <= 0
        || typeof v.available !== "boolean" || !Array.isArray(v.options)
        || !v.options.every(o => o && Object.keys(o).length === 2 && label(o.name) && label(o.value))) return false;
    if (v.variant_id === selected.variant_id && (!v.available || v.unit_price_minor !== selected.unit_price_minor)) return false;
    seen.add(v.variant_id);
  }
  return true;
}

export async function preparePurchase(args, client, hosted = false) {
  const link = readPastedLink(hosted ? args : previewArgs(args), true, args.market_country, hosted);
  args = link.args;
  let selector = link.reason || (hosted && args.market_country !== "US") ? null : link.selector ?? previewSelector(args);
  if (!selector) throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", { reason: "invalid_request" });
  const body = { ...selector, item_source: "cart_link", quantity: args.quantity, market_country: args.market_country };
  let result = await client?.preparePurchase?.(body);
  if (link.plain && result?.kind === "refused" && result.code === "row_variant_unverified" && !result.verification_reason) {
    // The backend has no such item at the address with a prefix and gave no store evidence. Ask for the product's own.
    selector = { ...selector, product_url: link.plain };
    result = await client.preparePurchase({ ...body, product_url: link.plain });
  }
  if (link.slashed && Object.hasOwn(selector, "variant_id") && result?.kind === "refused" && result.verification_reason === "product_url_mismatch") {
    // The page itself says that this is not its address. Ask once more for the literal one.
    selector = { ...selector, product_url: link.slashed };
    result = await client.preparePurchase({ ...body, product_url: link.slashed });
  }
  // The shop named its own main address: only there it confirms itself. A SKU is no Shopify option, so it is not asked about again.
  const main = expanded() && result?.kind === "refused" && (!Object.hasOwn(selector, "variant_id") || storefront.NATIVE_ID.test(selector.variant_id))
    ? pasted.atMainHost(selector.product_url, result.main_host) : null;
  if (main) {
    selector = { ...selector, ...main };
    result = await client.preparePurchase({ ...body, ...main });
  }
  const moved = link.moved || selector.product_url === link.plain || Boolean(main);
  const limited = storeLimitError(result, PREPARE_PURCHASE);
  if (limited) throw limited;
  const unavailable = () => new PivotaCommerceError("MERCHANT_UNAVAILABLE", { reason: "prepare_unavailable" });
  // The backend's own market refusal (a market its A2A markets do not serve), with its data: the same code and shape
  // as this lane's own check. Data it did not send readably: the definite refusal below, by its code.
  const market = result?.kind === "refused" && result.code === "market_not_supported" ? marketNotSupportedError(result.market) : null;
  if (market) throw market;
  if (result?.kind !== "accepted") {
    // Each definite answer keeps its own reason, so the agent is told what it is (commerceToolSurface.js toToolError):
    // credentials missing or rejected, this caller not authorized for the prepare, the seller excluded, or the
    // selection not verifiable. Anything else is an outage (MERCHANT_UNAVAILABLE).
    const reason = result?.kind === "unauthenticated" ? "agent_api_key_required"
      : result?.kind === "rejected" ? "caller_credentials_rejected"
        : result?.kind === "forbidden" ? "prepare_not_authorized"
          : ["refused", "not_available"].includes(result?.kind) ? result.code : null;
    // The page lists several options and the buyer has already named one. Asking which one again cannot help.
    const why = expanded() && Object.hasOwn(selector, "variant_id") && result.verification_reason === "product_ambiguous"
      ? "checkout_unverified" : result.verification_reason;
    if (reason) throw new PivotaCommerceError("OPERATION_NOT_ALLOWED", {
      op: PREPARE_PURCHASE, reason, ...(why ? { verification_reason: why } : {}),
      ...(Object.hasOwn(selector, "variant_id") && listsOptionsWithout(reason, why) ? { ask_without_option: true } : {}),
    });
    throw unavailable();
  }
  // Part of the pasted link was dropped by Shopify's rules, and this store is not proven to be Shopify.
  const anotherPage = () => new PivotaCommerceError("OPERATION_NOT_ALLOWED", {
    op: PREPARE_PURCHASE, reason: "row_variant_unverified", verification_reason: "product_url_mismatch" });
  if (!Object.hasOwn(selector, "variant_id")) {
    const o = result.options;
    const page = new URL(selector.product_url);
    const path = page.pathname;
    // A Shopify picker cannot become a generic page just by returning a SKU.
    // Require the backend's page proof and the literal page path. Only an advertising field, or the slash at the end
    // of a link that has one, may have been dropped. The backend proves the page at the address that is returned.
    const shared = o?.storefront_page === true;
    const picker = shared && Object.hasOwn(o, "option_source");
    if (shared && link.shopifyOnly) throw anotherPage();
    if (shared && (!storefront.isSharedProductPage(path) || args.product_url !== selector.product_url
        || (!picker && (o.variants?.[0]?.variant_title !== null || o.variants?.[0]?.options?.length !== 0)))) throw unavailable();
    const single = shared || !storefront.SHOPIFY_PATH.test(path);
    if (single && (args.market_country !== "US" || o?.merchant_domain !== page.hostname)) throw unavailable();
    if (!expanded() || result.execution_rail !== LINK_PILOT_RAIL || !o || !matchesPreparedHost(o.merchant_domain, selector, true)
        || o.market !== args.market_country || o.currency !== pairs[o.market] || o.quantity !== 1
        || Object.keys(o).length !== (picker ? 8 : shared ? 7 : 6) || typeof o.product_name !== "string" || !o.product_name.trim() || o.product_name.length > 1024
        || /[\x00-\x1f\x7f]|:\/\//.test(o.product_name)
        || !(picker ? validStorePicker(o, path) : validVariantPage(o.variants, o, single ? path : null))
        || !o.variants.some(v => v.available)
        || o.variants.some(v => [v.variant_title, ...v.options.flatMap(x => [x.name, x.value])].some(s => s?.includes("://")))) throw unavailable();
    return { status: "selection_required", merchant_domain: o.merchant_domain, product_url: selector.product_url,
      market: o.market, currency: o.currency, product_name: o.product_name, quantity: 1, variants: o.variants };
  }
  if (result.execution_rail !== linkRail() || !result.selection) throw unavailable();
  const { product_name, variant_title, variants, ...core } = result.selection;
  // The backend's own key for a live Shopify read. Only that read lists the product's variants beside the selection too.
  const live = Array.isArray(variants) || String(core.product_key).startsWith("shopify_live:");
  if ((moved || (link.adopted && link.shopifyOnly)) && !live) throw anotherPage();
  const proof = expanded() && result.execution_rail === LINK_PILOT_RAIL ? compatibility.compatibilityFields(result) : {};
  const evidence = proof.checkout_compatibility?.native_evidence;
  if (link.merchantEvidence && !link.merchantEvidence.includes(evidence)) throw anotherPage();
  const guest = result.execution_rail === LINK_PILOT_RAIL && guestBrowserGatewayOn();
  const selection = guest ? witness.readStorefrontSelectionWitness(core) : witness.readSelectionWitness(core);
  if (guest && storefront.SHOPIFY_PATH.test(new URL(selector.product_url).pathname)
      && !storefront.NATIVE_ID.test(selector.variant_id) && variants !== undefined) throw unavailable();
  const name = s => s === null || (typeof s === "string" && s.length <= 1024 && !/[\x00-\x1f\x7f]|:\/\//.test(s));
  if (!selection || !matchesPreparedHost(selection.merchant_domain, selector, guest)
      || (variants !== undefined && (!guest || !validVariantPage(variants, selection)))
      || selection.variant_id !== selector.variant_id
      || selection.quantity !== body.quantity || selection.market !== body.market_country
      || !LINK_MARKETS.markets.includes(selection.market) || selection.currency !== pairs[selection.market]
      || !name(product_name) || !name(variant_title)) throw unavailable();
  // Keep catalog keys internal. Only the original URL and variant together can start this purchase, or the address
  // returned here when the pasted link was reduced to it.
  if (hosted && (result.consent_mode !== "hosted" || result.consent_required !== true ||
      typeof result.consent_version !== "string" || !/^[!-~]{1,32}$/.test(result.consent_version))) throw unavailable();
  // When the selector already stripped campaign fields, include the verified
  // address alongside the exact ID for the buyer's follow-up.
  const taggedPage = PAGE_EVIDENCE.includes(evidence) && args.product_url.startsWith(selector.product_url + "?")
    && campaignFields(args.product_url.slice(selector.product_url.length + 1).split("&"));
  return {
    ...(hosted ? { consent_mode: "hosted", consent_required: true, consent_version: result.consent_version } : {}),
    ...(result.execution_rail === LINK_PILOT_RAIL ? {
      ...promotions.promotionFields(result.promotion, selection.currency),
      ...promotions.explainedCartCheckFields(result, selection),
      ...proof,
    } : {}),
    ...(link.read || moved || taggedPage ? { product_url: selector.product_url } : {}),
    selection: {
      merchant_domain: selection.merchant_domain, variant_id: selection.variant_id, quantity: selection.quantity,
      product_name, variant_title, market: selection.market, currency: selection.currency, unit_price_minor: selection.unit_price_minor,
    },
  };
}
