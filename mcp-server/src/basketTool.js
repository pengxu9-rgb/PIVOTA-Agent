// create_basket (ADR-035 D7; Peng 12-15, M6: a new tool). The partner hands over several product URLs, from up to 5
// stores, for its signed-in buyer; the BUYER checks every line on one Pivota page and gives ONE approval with a limit
// per store (M1, M3: several lines per store). Opens nothing here, charges nothing.
//
// ONE TOOL FOR CREATE AND STATUS. Idempotent on `client_reference` per (agent, buyer): a repeat call with the same
// lines answers the basket's current status, every store's state (and its purchase_id once placed) and a FRESH
// `buyer_url`. Other lines under the same reference are refused by name. After a store is placed the partner reads
// that purchase with `get_order`.
//
// THE URLS. Each is canonicalized here (src/selection/productUrl.js, the picker's own rule); one URL that cannot be
// is refused by name with its line number before the backend is called. The store is the canonical host. The backend
// runs the product-link lane's gates per store on a NEW basket only: a store that fails them leaves the basket at once
// (skipped, with its reason); every store failing refuses the basket.
//
// THE LINK. `<AgenPaz origin>/agenpaz/b/<basket id>#b=<launch token>` (buyer-facing paths say "agenpaz"): the token
// in the FRAGMENT, signed for one basket, this agent and this buyer ref, at most 24 h and never past the basket's
// expiry (src/basket/token.js). Minted from the VERIFIED caller identity only.
import basketConfig from "../../src/basket/config.js";
import basketToken from "../../src/basket/token.js";
import selectionToken from "../../src/selection/token.js";
import productUrl from "../../src/selection/productUrl.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { OPEN_IN_BROWSER_SENTENCE } from "./productSelectionTool.js";

export const CREATE_BASKET = "create_basket";
export const BASKET_PATH_PREFIX = "/agenpaz/b/";
export const MAX_ITEMS = 20;
export const MAX_STORES = 5;
export const MAX_QUANTITY = 10;
const CLIENT_REFERENCE_RE = /^[A-Za-z0-9_.:\/-]{1,128}$/;
const VARIANT_RE = /^[1-9][0-9]{0,19}$/;
const PURCHASE_RE = /^[A-Za-z0-9_-]{1,64}$/;
// The backend's partner statuses (routes/agent_product_baskets.py _PARTNER_STATUS) and store states, passed through.
const STATUS = Object.freeze(new Set(["awaiting_buyer", "placing", "finished", "closed"]));
const STORE_STATES = Object.freeze(new Set(["pending", "approved", "placing", "placed", "paused", "failed", "skipped"]));
// Only a basket still awaiting the buyer gets a new link. Placing or later: none (a fresh link to a basket whose
// stores may be charging invites a page the buyer did not open from their own approval; they keep the one they used).
const LINKED = Object.freeze(new Set(["awaiting_buyer"]));

export const BASKET_TOOL = {
  name: CREATE_BASKET,
  description: "Let the signed-in US buyer check and approve several products at once, from up to 5 stores, with one "
    + "approval. Pass every product URL the buyer chose (several from one store is fine) and your own client_reference "
    + "for this request. Returns buyer_url: give it to the buyer verbatim; they choose sizes or shades, see each "
    + "store's total and approve them all on Pivota's page. A store that cannot sell is listed as skipped with its "
    + "reason. Call again with the same client_reference and the same items to read each store's state and get a fresh "
    + "buyer_url. When a store is placed, follow it with get_order using its purchase_id. Nothing is ordered or "
    + `charged by this call. ${OPEN_IN_BROWSER_SENTENCE}`,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["items", "client_reference", "market_country"],
    properties: {
      items: {
        type: "array", minItems: 1, maxItems: MAX_ITEMS,
        description: "The products, in the order the buyer chose them. Each product page at most once.",
        items: {
          type: "object", additionalProperties: false, required: ["product_url"],
          properties: {
            product_url: { type: "string", maxLength: 2048, description: "The store's product page URL, as shared." },
            variant_id: { type: "string", pattern: "^[1-9][0-9]{0,19}$", description: "A variant you already know (pre-selected, the buyer can change it)." },
            quantity: { type: "integer", minimum: 1, maximum: MAX_QUANTITY, description: "How many; 1 when left out." },
          },
        },
      },
      client_reference: {
        type: "string", pattern: "^[A-Za-z0-9_.:/-]{1,128}$",
        description: "Your id for this basket (for example the chat message id). The same value and items return the same basket.",
      },
      market_country: { type: "string", const: "US" },
      opens_in_app: {
        type: "boolean",
        description: "Set true when your app opens buyer_url inside its own in-app browser or WebView. The page then offers "
          + "\"Open in your browser\". Changes only what the page shows.",
      },
    },
  },
};

/** Listed and accepted only while the basket dial is on and the picker is fully configured (read per call). */
export function basketToolEnabled(env = process.env) {
  return basketConfig.available(env);
}

function refuse(reason, extra = {}) {
  return new PivotaCommerceError("OPERATION_NOT_ALLOWED", { op: CREATE_BASKET, reason, ...extra });
}

function unavailable() {
  return new PivotaCommerceError("MERCHANT_UNAVAILABLE", { reason: "basket_unavailable" });
}

/** The partner's items, canonicalized; throws a named refusal for the first item that cannot be sent. */
function canonicalItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) throw refuse("invalid_request");
  const seen = new Set();
  const hosts = new Set();
  return items.map((item, index) => {
    const line = index + 1;
    if (!item || typeof item !== "object" || Array.isArray(item)
        || Object.keys(item).some((k) => !["product_url", "variant_id", "quantity"].includes(k))
        || (item.variant_id !== undefined && (typeof item.variant_id !== "string" || !VARIANT_RE.test(item.variant_id)))
        || (item.quantity !== undefined && (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_QUANTITY))) {
      throw refuse("invalid_request", { line });
    }
    const canonical = productUrl.canonicalProductUrl(item.product_url, item.variant_id ? { variantId: item.variant_id } : {});
    if (!canonical.ok) throw refuse("unsupported_url", { line, url_reason: canonical.reason });
    const variant = item.variant_id || canonical.variant_id || null;
    const key = `${canonical.product_url}\u0000${variant || ""}`;
    if (seen.has(key)) throw refuse("duplicate_item", { line });
    seen.add(key);
    hosts.add(canonical.host_key); // www.x and x are one store, as the backend counts them
    if (hosts.size > MAX_STORES) throw refuse("too_many_stores", { line });
    return {
      product_url: canonical.product_url, merchant_domain: canonical.host, quantity: item.quantity || 1,
      ...(variant ? { suggested_variant_id: variant } : {}),
    };
  });
}

function partnerStores(stores) {
  if (!Array.isArray(stores) || stores.length < 1 || stores.length > MAX_STORES) return null;
  const out = [];
  for (const s of stores) {
    if (!s || !Number.isSafeInteger(s.store_no) || typeof s.merchant_domain !== "string" || !STORE_STATES.has(s.state)) {
      return null;
    }
    const store = { store_no: s.store_no, merchant_domain: s.merchant_domain, state: s.state };
    if (typeof s.reason === "string" && /^[a-z0-9_]{1,64}$/.test(s.reason)) store.reason = s.reason;
    if (typeof s.purchase_id === "string" && PURCHASE_RE.test(s.purchase_id)) store.purchase_id = s.purchase_id;
    out.push(store);
  }
  return out;
}

/**
 * The backend's answer for the partner, before the link is added (`withBasketUrl`). Throws for credentials, bad
 * requests and outages; answers `not_eligible` with a reason for a definite refusal (nothing was created).
 */
export async function createBasket(args, ctx, client) {
  if (typeof args.client_reference !== "string" || !CLIENT_REFERENCE_RE.test(args.client_reference)
      || args.market_country !== "US" || (args.opens_in_app !== undefined && typeof args.opens_in_app !== "boolean")) {
    throw refuse("invalid_request");
  }
  if (!selectionToken.USER_REF_RE.test(String(ctx?.user_ref || ""))) throw refuse("buyer_identity_unsupported");
  if (!selectionToken.AGENT_RE.test(String(ctx?.agent_id || "").trim())) throw refuse("agent_identity_unsupported");
  const items = canonicalItems(args.items);
  const result = await client?.createBasket?.({
    market_country: "US", client_reference: args.client_reference, gateway_user_ref: ctx.user_ref, items,
  });
  if (result?.kind === "unauthenticated") throw refuse("agent_api_key_required");
  if (result?.kind === "rejected") throw refuse("caller_credentials_rejected");
  if (result?.kind === "not_available") return { status: "not_eligible", reason: "not_available", retryable: false };
  if (result?.kind === "refused") {
    if (result.code === "agent_go_live_required") throw refuse("agent_go_live_required");
    if (result.code === "idempotency_conflict") throw refuse("client_reference_used_for_other_items");
    if (result.code === "invalid_request") throw refuse("invalid_request");
    return { status: "not_eligible", reason: result.code, retryable: false };
  }
  const basket = result?.kind === "accepted" ? result.basket : null;
  const stores = partnerStores(basket?.stores);
  const lines = Array.isArray(basket?.lines) ? basket.lines : null;
  if (!basket || !basketToken.BASKET_ID_RE.test(String(basket.basket_id)) || !STATUS.has(basket.status)
      || !Number.isSafeInteger(basket.expires_at) || !stores || !lines || lines.length !== items.length
      || lines.some((line, i) => !line || line.product_url !== items[i].product_url || line.quantity !== items[i].quantity
        || !stores.some((s) => s.store_no === line.store_no))) {
    throw unavailable();
  }
  return {
    status: basket.status, basket_id: basket.basket_id, basket_expires_at: basket.expires_at, stores,
    lines: lines.map((line) => ({
      line_no: line.line_no, store_no: line.store_no, product_url: line.product_url, quantity: line.quantity,
    })),
  };
}

/**
 * Add the buyer's link while the basket awaits the buyer (choosing or ready to confirm). Never once it is placing or
 * later. Identity from the verified context only. No link when anything it needs is missing.
 */
export function withBasketUrl(out, ctx, { env = process.env, now, inApp = false } = {}) {
  if (!out || !LINKED.has(out.status)) return out;
  try {
    const secret = basketConfig.linkSecret(env);
    const base = basketConfig.publicBaseUrl(env);
    if (!secret || !base || !ctx?.agent_id) return out;
    const token = basketToken.mintBasketToken({
      kind: basketToken.KIND.launch, basketId: out.basket_id, agentId: String(ctx.agent_id).trim(),
      userRef: String(ctx.user_ref).trim(), aud: base, secret, notAfter: out.basket_expires_at, now,
    });
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    const query = inApp === true ? "?in_app=1" : "";
    return { ...out, buyer_url: `${base}${BASKET_PATH_PREFIX}${out.basket_id}${query}#b=${token}`, link_expires_at: exp };
  } catch {
    return out;
  }
}
