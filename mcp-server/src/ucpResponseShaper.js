// The canonical→UCP RESPONSE shaper — the OUTBOUND half of the UCP dialect. ucpArgumentAdapter.js is the
// inbound half (UCP wire args → native tool args); this module is its mirror (native tool RESULT → the UCP
// spec's response shape). They are separate files on purpose: one direction each, no shared state.
//
// WHY THIS EXISTS. #2016 put `search_catalog` on the UCP dialect and, by decision, returned Pivota's NATIVE
// product list. That was the right first step and the wrong final state: a UCP platform parses the spec's
// `catalog_search.json` response, and a native list forces every platform to carry Pivota-specific code for
// one merchant. Worse, native carried no pagination contract, so the request-side `pagination.cursor` was
// accepted-and-unread — a client that received N results had no way to ask for the next N. This module
// closes both: the spec envelope, and a real cursor that the request side (ucpArgumentAdapter) now READS.
//
// ---- THE RESPONSE SHAPE, AND WHERE IT COMES FROM ---------------------------------------------------------
//
// FETCHED 2026-08-18 from https://ucp.dev/2026-04-08/schemas/shopping/catalog_search.json and the types it
// $refs (product.json, variant.json, price_range.json, price.json, amount.json, description.json,
// media.json, category.json, pagination.json, message*.json, ucp.json). Transcribed `required` arrays:
//   search_response : ["ucp","products"]; optional pagination, messages
//   ucp             : ["version"] (+ status: "success"|"error", default success)
//   product         : ["id","title","description","price_range","variants"]; variants minItems 1
//   variant         : ["id","title","description","price"]
//   price_range     : ["min","max"], each a price
//   price           : ["amount","currency"]; amount = INTEGER in ISO 4217 MINOR units, minimum 0;
//                     currency pattern ^[A-Z]{3}$
//   description     : plain / html / markdown, minProperties 1 — {} is NOT valid (review of #2020 caught the
//                     first transcription saying it was)
//   media           : ["type","url"]; type well-known: image | video | model_3d
//   category        : ["value"] (+ taxonomy)
//   pagination(resp): ["has_next_page"]; `cursor` MUST be present when has_next_page is true; total_count
//   message         : oneOf error|warning|info; warning requires ["type","code","content"], info ["type","content"]
// FETCHED 2026-08-18 likewise: https://ucp.dev/2026-04-08/schemas/shopping/catalog_lookup.json —
//   get_product_response : ["ucp","product"]; product is `detail_product` = product.json (allOf) plus optional
//                          `selected[]` / `options[]` (availability signals per option value); optional messages
// mcp-server/test/ucpResponseShaper.test.js pins these arrays with the same provenance, so a drift on either
// side fails CI rather than surfacing in a platform integration.
//
// VARIANTS ON get_product. A row with MORE THAN ONE real variant (by buyerIntake's own count) publishes each of them,
// with `<product_id>::v::<variant_id>` as its id — exactly the item.id create_checkout accepts for that variant
// (ucpVariantIds.js; the door proves the variant is the product's before any lane runs). A single-variant product,
// and every search result, still publishes ONE variant whose id is the product id. A variant that cannot be
// published with a usable price is left out and the envelope SAYS so (`variants.partially_published`). This used to
// publish one variant and warn `variants.selection_not_supported`, because checkout could not yet take a variant.
//
// ---- WHAT MAPS, AND THE THREE THINGS THAT DO NOT --------------------------------------------------------
//
//  product.id / variant.id  ← the Pivota signature id (`sig_…`, `pivota_signature_id || product_id || id`),
//     the same id `get_product` reads and a `create_checkout` line item's `item.id` accepts. UCP calls this
//     a GID; ours is a sig. A product row carries ONE purchasable identity here — the native search row has
//     no variant list — so the product's single variant IS the product, under the same id. This is exactly
//     the position the ACP feed is already in ("publishes sig_* product ids and NO variant identity"), and
//     it is why buyerIntake resolves the default variant server-side at checkout.
//  price.amount ← MAJOR → ISO MINOR via money.js majorToIsoMinor (rounded — a displayed price may round; a
//     charge may not, which is why parseDecimalToMinor is a different function). A row with NO price, or a
//     price with NO currency, cannot satisfy `price_range` and is DROPPED, counted in a `messages` info
//     entry, never silently — such rows are already blocked from the public tier (OFFER_PRICE_MISSING) and
//     a spec-conformant product cannot be built for them.
//  variant.availability ← the row's availability string / in_stock boolean, by the SAME precedence the
//     public projector uses (string wins; verified stale-boolean on prod 2026-08-01).
//  pagination ← native `total`/`page`/requested page_size. `has_next_page` is REQUIRED, so it is computed,
//     never guessed: with a total, page*page_size < total; without one, only a FULL page (returned >=
//     requested page_size) can have a next page. `cursor` is minted only when has_next_page is true and is
//     an OPAQUE encoding of the next page number (see encodeSearchCursor) — the request side decodes it back
//     to native `page`, which is what makes the loop honest: emitting a cursor the request side ignored
//     would send every paginating client back to page 1 forever.
//  messages ← one `info` when ordinary rows were dropped for having no price, a distinct `info` when a
//     discovery match is deferred because merchant price/availability still require a live quote; one `warning` (code
//     `filters.categories_not_applied`) when the caller sent `filters.categories`, which this door accepts
//     and does not apply (vocabulary mismatch — see ucpArgumentAdapter). The spec's whole point of
//     `messages` is that an unapplied filter is SAID, not silently ignored.
//
// NOT MAPPED, each for a stated reason:
//  - `brand`: UCP's product model has NO brand member. It rides in `metadata.brand` (the spec's extension
//    slot: "Business-defined custom data extending the standard product model") rather than being folded
//    into `title`, which would corrupt the title for every platform that displays it.
//  - `rating`, `options`, `list_price_range`, `barcodes`, `sku`: absent from the native search row.
//  - `handle`: no stable slug exists beyond the sig id; `url` carries the canonical PDP instead.
//
// PURITY. Shaping runs AFTER the commerce read cache (commerceToolSurface.callTool): the cache stores the
// NATIVE sanitized value keyed on dialect-agnostic params, and both dialects read the same entry — so this
// function must never mutate its input (it receives a clone, but it does not rely on that) and must be a
// pure function of (native result, request args). Anything else would let one dialect's shape leak into
// the other's cache hits.

import { majorToIsoMinor } from "../../safety-kernel/src/money.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { isRestatedProductId, variantIdsFromProductRead } from "../../safety-kernel/src/protocol/buyerIntake.js";
import { encodeUcpVariantItemId, isPublishableVariantId, realVariantsOf, variantLabelOf, variantPriceOf } from "./ucpVariantIds.js";
import { productPriceCheck } from "./productPriceCheck.js";
import closestName from "../../src/services/searchClosestName.js";

export const UCP_RESPONSE_VERSION = "2026-04-08";

// The native lane's default page size when the caller sends none (src/server.js find_products_multi:
// `Number(search?.page_size || search?.limit || 20)`). Used ONLY to compute has_next_page when neither the
// request nor the native response names a size; a hand-copy, so pinned by test against nothing stronger than
// this comment — keep it in step if the lane's default moves.
const LANE_DEFAULT_PAGE_SIZE = 20;

// The canonical PDP host — the SAME constant the public projector constructs `pivota_url` from. Row URL fields
// are not trustworthy for reseller rows (verified live: `pivota_canonical_url` was the reseller's page), so
// the URL is CONSTRUCTED from the sig id, which is host-controlled and valid for any sig-keyed product.
const DEFAULT_PDP_BASE = "https://agent.pivota.cc";

// ---- small pure helpers ----------------------------------------------------------------------------------

const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const str = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const arr = (v) => (Array.isArray(v) ? v : []);
function finiteNum(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}
function own(src, key) {
  if (!isPlainObject(src)) return undefined;
  if (key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
  return Object.prototype.hasOwnProperty.call(src, key) ? src[key] : undefined;
}
/** Drop null/undefined members so optional spec fields are OMITTED, not published as null. */
function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

// ---- cursor ----------------------------------------------------------------------------------------------
//
// OPAQUE by contract (the spec: "Cursor to fetch the next page"), so a platform cannot depend on its shape —
// and so we can change it. It encodes ONLY the next page number: the query, filters and page size are sent
// again by the caller on the next request (the spec's cursor is a continuation token, not a saved search),
// and encoding them here would let a stale cursor silently replay an OLD query against a NEW request. `v` is
// a format version so a future shape can be told apart from junk.

const CURSOR_VERSION = 1;
const CURSOR_MAX_PAGE = 100000; // a bound, not a policy: keeps a forged/overflowed page from reaching SQL

export function encodeSearchCursor(nextPage) {
  if (!Number.isInteger(nextPage) || nextPage < 2 || nextPage > CURSOR_MAX_PAGE) return undefined;
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, page: nextPage }), "utf8").toString("base64url");
}

/** Decode a cursor to the native page number, or undefined for anything that is not one of ours. */
export function decodeSearchCursor(cursor) {
  if (typeof cursor !== "string" || cursor.trim() === "" || cursor.length > 64) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor.trim(), "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || parsed.v !== CURSOR_VERSION) return undefined;
  const page = parsed.page;
  if (!Number.isInteger(page) || page < 2 || page > CURSOR_MAX_PAGE) return undefined;
  return page;
}

// ---- product ---------------------------------------------------------------------------------------------

function productIdOf(p) {
  return str(p.pivota_signature_id) || str(p.product_id) || str(p.id);
}

const AVAILABILITY_IN_STOCK = new Set(["in_stock", "in stock", "instock", "available"]);
const AVAILABILITY_OUT_OF_STOCK = new Set([
  "out_of_stock", "out of stock", "outofstock", "oos", "sold out", "sold_out", "unavailable", "discontinued",
]);
/**
 * -> UCP variant.availability `{ available, status }` (status well-known values: in_stock | backorder |
 * preorder | out_of_stock | discontinued). Same precedence as the public projector: the availability STRING
 * wins over the `in_stock` boolean (the two are derived independently upstream and the boolean was verified
 * stale on prod 2026-08-01). The get_product detail lane carries neither: pdpBuilder writes an availability
 * OBJECT (`{ in_stock, available_quantity }`) on the product and on every variant, so its `in_stock` is read
 * next. Unknown -> omitted entirely rather than published as a guess.
 */
function availabilityOf(p) {
  const text = typeof p.availability === "string" ? p.availability.trim().toLowerCase() : "";
  if (text === "discontinued") return { available: false, status: "discontinued" };
  if (AVAILABILITY_IN_STOCK.has(text)) return { available: true, status: "in_stock" };
  if (AVAILABILITY_OUT_OF_STOCK.has(text)) return { available: false, status: "out_of_stock" };
  const own = isPlainObject(p.availability) ? p.availability.in_stock : undefined;
  if (own === true) return { available: true, status: "in_stock" };
  if (own === false) return { available: false, status: "out_of_stock" };
  if (p.in_stock === true) return { available: true, status: "in_stock" };
  if (p.in_stock === false) return { available: false, status: "out_of_stock" };
  return undefined;
}

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
function priceOf(p) {
  // price.json: `currency` pattern ^[A-Z]{3}$. Uppercased (a row may carry "usd"), and a value that is not
  // three letters cannot be published as a price — the row is dropped as no_price and SAID.
  const currency = str(p.currency)?.toUpperCase();
  if (!currency || !ISO_CURRENCY_RE.test(currency)) return undefined;
  const amount = majorToIsoMinor(p.price, currency);
  if (amount === undefined) return undefined;
  return { amount, currency };
}

function imagesOf(p) {
  const seen = new Set();
  const out = [];
  const push = (u) => {
    const s = str(u);
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  };
  push(p.image_url);
  for (const u of arr(p.images)) push(u);
  for (const u of arr(p.image_urls)) push(u);
  return out.slice(0, 8);
}

function descriptionOf(p, title) {
  // `description` is REQUIRED on product and variant AND declares minProperties:1, so `{}` is invalid. A row
  // with no prose gets `{plain: <title>}` — a true statement about the row, not a fabricated sentence — so
  // the product stays spec-valid without inventing copy.
  const plain = str(p.description) || str(p.summary_short) || str(p.short_description) || title;
  return { plain };
}

/**
 * One native search row -> one UCP product, or undefined when a spec-conformant product cannot be built
 * (no id, or no priced offer). The reason is returned alongside so the envelope can SAY it in `messages`.
 */
export function shapeUcpProduct(row, { pdpBase = DEFAULT_PDP_BASE, withVariants = false } = {}) {
  if (!isPlainObject(row)) return { product: undefined, dropped: "not_a_row" };
  // Supplemental catalog rows are informational even after a merge with
  // unrelated price/id fields. Never synthesize an item.id from them.
  if (Array.isArray(row.catalog_variants) || row.price_is_informational === true) {
    return { product: undefined, dropped: "live_quote_required" };
  }
  const id = productIdOf(row);
  if (!id) return { product: undefined, dropped: "no_id" };
  // Verification state dominates any stale commerce fields left by an older
  // producer. Publishing those fields would turn "live quote required" into a
  // priced, apparently buyable UCP card.
  if (isPlainObject(row.commerce_verification) && row.commerce_verification.required === true) {
    return { product: undefined, dropped: "live_quote_required" };
  }
  const price = priceOf(row);
  if (!price) return { product: undefined, dropped: "no_price" };

  // `title` is required. A row with none is not fabricated a title: brand, then the id — both are true
  // statements about the row, and a platform can tell them apart from a real title.
  const title = str(row.title) || str(row.brand) || id;
  const description = descriptionOf(row, title);
  const url = `${pdpBase}/products/${id}`;
  const media = imagesOf(row).map((u) => ({ type: "image", url: u }));
  const category = str(row.category) || str(row.product_type);
  const availability = availabilityOf(row);
  const brand = str(row.brand);

  const variant = compact({
    id,
    title,
    description,
    price,
    url,
    availability,
    media: media.length ? media : undefined,
  });

  // THE REAL VARIANTS, when asked for (get_product) and there is a choice to make (more than one). Each carries
  // `<product_id>::v::<variant_id>` as its id — the item.id checkout accepts for exactly that variant (see
  // ucpVariantIds.js). A variant that states no price of its own shows the product's (the same price this door
  // has always published for it); one in another currency is not published at all rather than mislabelled.
  // A single-variant product keeps the one variant whose id is the product id: nothing to choose, nothing changes.
  let variants = [variant];
  let priceRange = { min: price, max: price };
  if (withVariants) {
    const real = realVariantsOf(row);
    if (real.length > 1) {
      const shaped = real.map(({ id: vid, variant: v }, idx) => {
        // Only an id checkout can take back unchanged is published (a space, a non-ASCII character, an over-long
        // id would be refused as item.id): the door never advertises a choice it would refuse.
        if (!isPublishableVariantId(id, vid)) return undefined;
        const own = variantPriceOf(v, row);
        const vPrice = own && own.currency === price.currency ? own : (own ? undefined : price);
        if (!vPrice) return undefined;
        // A variant with no title or option values still gets a DISTINCT title, so a list of choices never shows
        // two identical lines.
        const label = variantLabelOf(v) || `option ${idx + 1}`;
        return compact({
          id: encodeUcpVariantItemId(id, vid),
          title: `${title} — ${label}`,
          description,
          price: vPrice,
          url,
          availability: availabilityOf(v),
          media: media.length ? media : undefined,
        });
      }).filter(Boolean);
      if (shaped.length > 1) {
        variants = shaped;
        const amounts = shaped.map((v) => v.price.amount);
        priceRange = { min: { amount: Math.min(...amounts), currency: price.currency }, max: { amount: Math.max(...amounts), currency: price.currency } };
      }
    }
  }

  const product = compact({
    id,
    title,
    description,
    url,
    categories: category ? [{ value: category }] : undefined,
    price_range: priceRange,
    media: media.length ? media : undefined,
    variants,
    metadata: brand ? { brand } : undefined,
  });
  return { product, dropped: undefined };
}

// ---- envelope --------------------------------------------------------------------------------------------

/**
 * The native `search_catalog` result -> the UCP `catalog_search.json` search_response.
 *
 * @param {object} native   the SANITIZED native result (products, total?, page?)
 * @param {object} ctx      { params: the allowlisted native params (payload.search), ucpArgs: the raw UCP args }
 */
export function shapeUcpSearchResponse(native, { params, ucpArgs, pdpBase = DEFAULT_PDP_BASE, searchRows } = {}) {
  const body = isPlainObject(native) ? native : {};
  const search = isPlainObject(own(params, "payload")) ? own(own(params, "payload"), "search") : undefined;
  const requested = isPlainObject(search) ? search : {};

  const products = [];
  let droppedNoPrice = 0;
  let deferredLiveQuoteRequired = 0;
  let droppedNoId = 0;
  for (const row of arr(body.products)) {
    const { product, dropped } = shapeUcpProduct(row, { pdpBase });
    if (product) {
      products.push(product);
      // A listed search can recover the sanitized row's price provenance by product identity. Nothing is
      // attached to the public product or the cache, and omitted rows never enter the request-local map.
      searchRows?.set(product, row);
    } else if (dropped === "live_quote_required") deferredLiveQuoteRequired += 1;
    else if (dropped === "no_price") droppedNoPrice += 1;
    else if (dropped === "no_id" || dropped === "not_a_row") droppedNoId += 1;
  }

  // Pagination, computed — never guessed. `page` is what the caller asked for (native `page`, itself decoded
  // from a cursor), `page_size` what they asked for; the lane's own default page size is unknown to us, so
  // without a requested size a next page is only claimed when a total says so.
  const page = Number.isInteger(requested.page) && requested.page >= 1 ? requested.page : 1;
  // The page size that ACTUALLY governed this page: what the caller asked for, else what the lane reports it
  // used, else the lane's default (src/server.js find_products_multi: `page_size || 20`). NEVER the count of
  // rows returned — a short last page (5 of 25 at size 20) would then compute 2*5=10 < 25 and claim a next
  // page, and the empty page after it 3*0=0 < 25 again, forever (review of #2020, reproduced). The public
  // projector avoids the same trap the same way ("so clients paginating by total/page_size aren't skewed
  // by a short final page").
  const nativeSize = finiteNum(body.page_size);
  const pageSize = Number.isInteger(requested.page_size) && requested.page_size >= 1
    ? requested.page_size
    : Number.isInteger(nativeSize) && nativeSize >= 1 ? nativeSize : LANE_DEFAULT_PAGE_SIZE;
  const total = finiteNum(body.total);
  const returned = arr(body.products).length; // rows the LANE returned, before our drops — paging is the lane's
  let hasNext = false;
  if (returned === 0) {
    // An empty page is the end, whatever a (possibly estimated, possibly stale) total says. Claiming a next
    // page here is the one shape of lie that never terminates.
    hasNext = false;
  } else if (total !== null && total >= 0) {
    hasNext = page * pageSize < total;
  } else {
    // No total: only a FULL page can have a next page.
    hasNext = returned >= pageSize;
  }
  const cursor = hasNext ? encodeSearchCursor(page + 1) : undefined;
  if (hasNext && !cursor) hasNext = false; // beyond the cursor bound: say "no more" rather than emit nothing
  const pagination = compact({
    has_next_page: hasNext,
    cursor,
    total_count: total !== null && total >= 0 && Number.isInteger(total) ? total : undefined,
  });

  const messages = [];
  const catalog = isPlainObject(own(ucpArgs, "catalog")) ? own(ucpArgs, "catalog") : undefined;
  const filters = isPlainObject(own(catalog, "filters")) ? own(catalog, "filters") : undefined;
  const categories = own(filters, "categories");
  if (Array.isArray(categories) && categories.length > 0) {
    messages.push({
      type: "warning",
      code: "filters.categories_not_applied",
      path: "$.products",
      content: "This catalog does not apply the request's `filters.categories`: `products` are not narrowed by category. Filter client-side, or narrow the query text.",
      content_type: "plain",
    });
  }
  if (products.length > 0 && body.note === closestName.CLOSEST_NAME_NOTE) {
    messages.push({ type: "info", code: "products.closest_name", path: "$.products", content: closestName.CLOSEST_NAME_NOTE, content_type: "plain" });
  }
  if (droppedNoPrice > 0) {
    messages.push({
      type: "info",
      code: "products.omitted_no_price",
      path: "$.products",
      content: `${droppedNoPrice} matching product${droppedNoPrice === 1 ? "" : "s"} omitted: no priced offer, so no spec-conformant price_range could be published.`,
      content_type: "plain",
    });
  }
  if (deferredLiveQuoteRequired > 0) {
    messages.push({
      type: "info",
      code: "products.deferred_live_quote_required",
      path: "$.products",
      content: `${deferredLiveQuoteRequired} matching product${deferredLiveQuoteRequired === 1 ? "" : "s"} deferred: current price and availability require live merchant verification, so no spec-conformant priced UCP product could be published. Retry after merchant verification completes.`,
      content_type: "plain",
    });
  }
  if (droppedNoId > 0) {
    messages.push({
      type: "info",
      code: "products.omitted_no_id",
      path: "$.products",
      content: `${droppedNoId} row${droppedNoId === 1 ? "" : "s"} omitted: no product id.`,
      content_type: "plain",
    });
  }

  return compact({
    ucp: { version: UCP_RESPONSE_VERSION, status: "success" },
    products,
    pagination,
    messages: messages.length ? messages : undefined,
  });
}

/**
 * How many REAL variants a native detail row carries — by buyerIntake's OWN readers, not a re-implementation.
 * `variantIdsFromProductRead` collects the ids the way the checkout resolver does; `isRestatedProductId`
 * discards the fabrications the unscoped lane's pdpBuilder mints when a row has no real variant identity
 * (`variant_id: product_id` and `` `${product_id}-${idx+1}` `` — the product id restated, or restated plus a
 * separator). Reusing the two is the point: the warning this drives claims what checkout WILL do, so it must
 * count exactly what checkout will count (review of #2021 found the first version stricter than buyerIntake
 * — `id === pid` only — and therefore warning about "variants" checkout would refuse as no identity at all).
 */
function realVariantCount(row) {
  const pid = productIdOf(row);
  return variantIdsFromProductRead({ product: row }).filter((id) => !isRestatedProductId(id, pid)).length;
}

/**
 * The native `get_product` result -> the UCP `catalog_lookup.json` get_product_response.
 *
 * `product` is REQUIRED on the wire, so a row that cannot become a spec product is not published as a
 * half-envelope — it is refused with the taxonomy's own codes, exactly as the native door already refuses:
 *   no row / no id  -> UNKNOWN_PRODUCT_ID   (retriable:false, "search again to obtain a valid product_id")
 *   no priced offer -> NO_MERCHANT_OFFER    (retriable:false, "no purchasable merchant offer attached")
 * Both are PivotaCommerceError, so toToolError surfaces the curated message and the retry classification.
 */
export function shapeUcpGetProductResponse(native, { params, ucpArgs, pdpBase = DEFAULT_PDP_BASE } = {}) {
  const body = isPlainObject(native) ? native : {};
  const row = isPlainObject(own(body, "product")) ? own(body, "product") : (productIdOf(body) ? body : undefined);
  const { product, dropped } = shapeUcpProduct(row, { pdpBase, withVariants: true });
  if (!product) {
    if (dropped === "no_price") {
      throw new PivotaCommerceError("NO_MERCHANT_OFFER", { reason: "ucp_product_unpriced", dialect: "ucp" });
    }
    throw new PivotaCommerceError("UNKNOWN_PRODUCT_ID", { reason: "ucp_product_not_found", dialect: "ucp" });
  }
  const messages = [];
  // A product with several real variants whose choices could not all be published (a variant priced in another
  // currency, say) still says so, rather than silently offering a partial list or only the product.
  const variants = realVariantCount(row);
  if (variants > 1 && product.variants.length !== variants) {
    messages.push({
      type: "warning",
      code: "variants.partially_published",
      path: "$.product.variants",
      content: `This product has ${variants} purchasable variants; ${product.variants.length === 1
        ? "fewer than two could be published with a usable price and an id checkout accepts, so only the product itself is listed and checkout will refuse rather than guess a variant"
        : `only ${product.variants.length} could be published with a usable price and an id checkout accepts`}. Send a variant's id as item.id to choose it.`,
      content_type: "plain",
    });
  }
  // The live read's verdict on the price (UCP_LIVE_PRODUCT_READ=enforce only: off or shadow, no message). The
  // shape above carries no live_read or price date, so a stored fallback must SAY it is one.
  const check = productPriceCheck(row);
  if (check) messages.push(priceCheckMessage(check));
  return compact({
    ucp: { version: UCP_RESPONSE_VERSION, status: "success" },
    product,
    messages: messages.length ? messages : undefined,
  });
}

function priceCheckMessage(check) {
  const forMarket = check.market ? ` for ${check.market}` : "";
  if (check.live && check.stored_variants > 0) {
    // The range spans read and stored prices: only the default variant's is the merchant's.
    return {
      type: "warning",
      code: "price.partially_verified",
      path: "$.product.price_range",
      content: `The merchant's own catalog${forMarket} (at ${check.as_of}) confirmed ${check.read_variants} of `
        + `${check.read_variants + check.stored_variants} variants, the default among them; ${check.stored_variants === 1 ? "1 variant shows" : `${check.stored_variants} variants show`} `
        + "Pivota's stored price, or the product price where it has none of its own. "
        + "Before quoting a final price for any variant but the default, call get_offers and quote only an offer whose merchant_price_verified is true.",
      content_type: "plain",
    };
  }
  if (check.live) {
    return {
      type: "info",
      code: "price.merchant_verified",
      path: "$.product.price_range",
      content: `The price was read from the merchant's own catalog${forMarket} at ${check.as_of}.`,
      content_type: "plain",
    };
  }
  return {
    type: "warning",
    code: "price.stored",
    path: "$.product.price_range",
    content: `This is Pivota's stored price; it was not confirmed with the merchant${forMarket}${check.reason ? ` (${check.reason})` : ""}. `
      + "Treat it as discovery only: before quoting a final price, call get_offers and quote only an offer whose merchant_price_verified is true.",
    content_type: "plain",
  };
}

/**
 * Checkout responses (create/update/get/complete) MUST carry `ucp.payment_handlers` — UCP's
 * `response_checkout_schema` lists it as required, and the handler config a checkout response carries is the
 * one a platform treats as authoritative. Pivota declares no payment handler, so the truthful value is `{}`
 * (exactly what the escalation and Reap envelopes already send).
 *
 * This shaper adds ONLY that: a `ucp` envelope `{ version, status: "success", payment_handlers: {} }` when the
 * native session has none, or `payment_handlers: {}` added to an envelope that lacks it. It never replaces a
 * handler map that is already there (the escalation and Reap envelopes own theirs) and does not touch any other
 * field — the kernel session's own shape (`session_id`, `status`, `totals`, …) is passed through as it was.
 */
// The kernel's session status for an order call whose outcome is not known has no UCP name. UCP's own word for a
// checkout whose completion has not resolved is `complete_in_progress`; the fact itself travels in `order_outcome`.
const KERNEL_UNKNOWN_ORDER_STATUS = "order_outcome_unknown";
// An order the kernel holds in a status the read does not know (canonicalExecutor.js sessionClaimStatus): not
// `completed` either; the same UCP word, with the order's id and status beside it, and `order_outcome: "status_unknown"`.
const KERNEL_UNKNOWN_ORDER_STATUS_OF_ORDER = "order_status_unknown";
function ucpSessionStatus(session) {
  if (!isPlainObject(session)) return session;
  const status = own(session, "status");
  if (status === KERNEL_UNKNOWN_ORDER_STATUS) return { ...session, status: "complete_in_progress", order_outcome: "unknown" };
  if (status === KERNEL_UNKNOWN_ORDER_STATUS_OF_ORDER) return { ...session, status: "complete_in_progress", order_outcome: "status_unknown" };
  return session;
}

export function shapeUcpCheckoutResponse(native) {
  if (!isPlainObject(native)) return native;
  native = ucpSessionStatus(native);
  if (isPlainObject(own(native, "previous_session"))) native = { ...native, previous_session: ucpSessionStatus(own(native, "previous_session")) };
  const existing = own(native, "ucp");
  // Only an envelope the native body already carries can hold a handler map; keep it as-is.
  if (isPlainObject(existing) && isPlainObject(own(existing, "payment_handlers"))) return native;
  const envelope = isPlainObject(existing) ? existing : { version: UCP_RESPONSE_VERSION, status: "success" };
  // `{}` must agree with the business profile, whose handlers come from config (ucpProfile.js,
  // `toPaymentHandlerMap(config.ucpPaymentHandlers)`, unset everywhere today). Declaring a handler in one
  // place means declaring it in the other — platforms treat the checkout response as authoritative.
  return { ...native, ucp: { ...envelope, payment_handlers: {} } };
}

/** canonical op id -> outbound shaper. Ops absent here return the native result unchanged. */
const SHAPERS = Object.freeze({
  search_catalog: shapeUcpSearchResponse,
  get_product: shapeUcpGetProductResponse,
  create_checkout_session: shapeUcpCheckoutResponse,
  update_checkout_session: shapeUcpCheckoutResponse,
  get_checkout_session: shapeUcpCheckoutResponse,
  complete_checkout_session: shapeUcpCheckoutResponse,
});

export const UCP_SHAPED_OPERATION_IDS = Object.freeze(Object.keys(SHAPERS));

/**
 * Shape a native tool result for the UCP dialect. Never mutates the native result.
 * Optionally pairs accepted products with sanitized rows in the caller's per-request searchRows map.
 * @param {{id:string}} op   canonical operation
 * @param {object} native    sanitized native result
 * @param {object} ctx       { params, ucpArgs }
 */
export function shapeUcpResult(op, native, ctx = {}) {
  const shaper = op && SHAPERS[op.id];
  return shaper ? shaper(native, ctx) : native;
}
