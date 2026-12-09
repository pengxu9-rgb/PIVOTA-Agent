// Shared host checkout only builds and re-reads seller carts. The public checkout ID is an
// owner-scoped operation handle. The merchant's bearer cart ID stays sealed in commerce_kv.
import { createHash, createHmac } from "node:crypto";
import purchasability from "../../src/services/merchantPurchasabilityClient.js";
import liveOfferRead from "../../src/services/ucpLiveOfferRead.js";
import seedLane from "../../src/services/externalSeedLane.js";
import { mcpStorefrontCartPath, NATIVE_STOREFRONT_STATUS } from "./mcpStorefrontCart.js";
import {
  ESCALATION_TTL_MS, escalationCartIdOf, escalationMarketOf, escalationRecordIdOf, escalationSellerHostOf,
  marketCurrencyOf, storeCartIdempotencyKey, ucpEscalationEnabled,
} from "./ucpCheckoutEscalation.js";
import { merchantPricingEnabled, onSellerHost, onDoorHost } from "./ucpMerchantDoorPricing.js";
import { openCheckoutId, recordKey, sealCheckoutId, storedFingerprint } from "./storefrontCartIdempotency.js";
import { HostCommerceError } from "./hostCommerceError.js";

export { hostCheckoutTools } from "./hostCheckoutSchemas.js";

const fail = (code, message) => new HostCommerceError(code, message);
const unavailable = () => fail("CHECKOUT_UNAVAILABLE", "A verified seller cart is unavailable for this route.");
const missing = () => fail("CHECKOUT_NOT_FOUND", "This checkout could not be found for the signed-in buyer.");
const retention = { ttlMs: 30 * 24 * 60 * 60 * 1000 };
const amount = (value, currency) => Number.isSafeInteger(value) && value >= 0 ? { amount_minor: value, currency } : null;
const total = (cart, type) => amount(cart.totals?.find(t => t.type === type)?.amount, cart.currency);

export function hostSellerCartEnabled(env = process.env) {
  return mcpStorefrontCartPath(env) === "on" && ucpEscalationEnabled(env) && merchantPricingEnabled(env);
}

function template(id, row, state, reason = null) {
  const actions = {
    handoff_ready: "review_at_merchant", pending: "check_existing_checkout", unverified: "check_with_merchant",
    seller_order_observed: "check_with_merchant", failed: "revalidate_offer", expired: "check_with_merchant",
    price_changed: "revalidate_offer",
  };
  return {
    checkout_id: id, version: null, state, reason, required_action: actions[state],
    expires_at: row.expires_at ?? null, expiry_basis: "pivota_access_window", merchant_expires_at: null, market: row.market, line_items: [], cart_total: null,
    payable_total: null, shipping: null, tax: null, completion_paths: [], continue_url: null, inventory_reserved: null,
  };
}

function projectCart(id, row, selected, cart, now) {
  const link = URL.canParse(cart?.continue_url) ? new URL(cart.continue_url) : null;
  // The canonical merchant adapter has independently verified that a single-tenant
  // Shopify host in the response matches this seller's advertised UCP endpoint.
  const acceptedHost = link && !link.port && (onSellerHost(link.href, selected.seller_host) || onDoorHost(link.href, link.hostname));
  const line = cart?.line_items?.[0];
  const currency = selected.unit_price.currency;
  const sellerPriced = cart?.messages?.some(m => m.code === "checkout.priced_by_seller_storefront");
  if (!sellerPriced || cart.status !== NATIVE_STOREFRONT_STATUS || !escalationCartIdOf(cart.session_id)
      || escalationSellerHostOf(cart.session_id) !== selected.seller_host
      || escalationMarketOf(cart.session_id)?.market !== row.market || cart.market_assumed
      || cart.amount_unit !== "minor" || cart.currency !== currency || currency !== marketCurrencyOf(row.market)
      || cart.line_items?.length !== 1 || line?.quantity !== row.quantity
      || line.product_id !== selected.product_id || line.variant_id !== selected.variant_id
      || !acceptedHost
      || !/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:cart\/c|checkouts?)\/[^/]+/i.test(link.pathname)
      || !Number.isFinite(Date.parse(cart.expires_at)) || !total(cart, "total") || !amount(line.item?.price, currency)) {
    return template(id, row, "unverified", "seller_cart_unverified");
  }
  // get_cart gives a fresh projection expiry. The issued handle may only get shorter.
  const expiry = Math.min(Date.parse(cart.expires_at), row.expires_at ? Date.parse(row.expires_at) : Infinity);
  const base = { ...row, expires_at: new Date(expiry).toISOString() };
  if (expiry <= now) return template(id, base, "expired", "checkout_expired");
  const expected = selected.unit_price.amount_minor;
  const state = expected === line.item.price ? "handoff_ready" : "price_changed";
  const answer = template(id, base, state, state === "price_changed" ? "merchant_price_changed" : null);
  answer.line_items = [{
    merchant_id: selected.merchant_id, product_id: selected.product_id, variant_id: liveOfferRead.numericVariantId(selected.variant_id),
    quantity: row.quantity, unit_price: amount(line.item.price, currency),
  }];
  answer.cart_total = total(cart, "total");
  answer.tax = total(cart, "tax");
  answer.shipping = total(cart, "fulfillment");
  // Only country is supplied. Address, chosen delivery rate and final payable amount are the seller's.
  answer.version = createHash("sha256").update(JSON.stringify([id, row.market, answer.line_items, cart.totals])).digest("hex");
  if (state === "handoff_ready") {
    answer.completion_paths = ["merchant_handoff"];
    answer.continue_url = cart.continue_url;
  }
  return answer;
}

const trustedStatuses = (value, values) => values.includes(value) ? value : null;

export function createHostCheckout({ surface, catalog, store, env = process.env, now = Date.now,
  shouldOfferPurchase = purchasability.shouldOfferPurchase }) {
  function owner(ctx) {
    if (!ctx?.tenant_ref || !ctx.user_ref || !ctx.acp_session_id) {
      throw fail("IDENTITY_REQUIRED", "Connect a buyer account to access a private checkout.");
    }
    const serverKey = storeCartIdempotencyKey(env);
    if (!serverKey || store?.durable !== true) throw unavailable();
    // The session id is the verified (issuer, client, buyer) hash (src/hostCommerceAccess.js), so two trusted issuers
    // that share a client id and subject can never share a checkout row.
    return { door: "host-commerce/v1", partner: ctx.tenant_ref, userRef: ctx.user_ref, sessionId: ctx.acp_session_id, serverKey };
  }

  function locate(args, ctx) {
    const scope = owner(ctx);
    const id = args.checkout_id ?? "hc_" + createHmac("sha256", scope.serverKey)
      .update(JSON.stringify([scope.door, scope.partner, scope.userRef, args.idempotency_key])).digest("hex");
    scope.rawKey = id;
    return { scope, id, key: recordKey(scope) };
  }

  async function checkAccess(selected, ctx) {
    if (typeof ctx.allowMerchant === "function" &&
        (!(await ctx.allowMerchant(selected.merchant_id)) || !(await ctx.allowMerchant(selected.seller_host)))) throw missing();
  }

  async function gate(host, market) {
    if (!hostSellerCartEnabled(env)) throw unavailable();
    const decision = await shouldOfferPurchase({ domain: host, market, rail: purchasability.RAIL.human });
    if (decision?.source !== purchasability.SOURCE.gate || decision.offer !== true) throw unavailable();
  }

  async function orderForCart(session, id, ctx) {
    const result = { order_id: null, checkout_id: id, order_status: "unverified", source: "storefront_handoff",
      payment_status: null, fulfillment_status: null };
    if (!session || !escalationRecordIdOf(session)) return result;
    try {
      const view = await surface.callTool("get_order", { order_id: session }, ctx);
      if (view?.order_id === session && view.source === "storefront_handoff" && view.status === "seller_order_observed") {
        // The backend currently correlates a converted referral click, which cannot prove an exact order.
        result.order_status = "seller_order_observed";
      }
    } catch {
      // The owner was checked by our operation lookup. No observable seller order.
    }
    return result;
  }

  async function read(loc, row, ctx) {
    if (!row) throw missing();
    const selected = JSON.parse(openCheckoutId(row.selection, loc.scope));
    if (!selected) throw unavailable();
    await checkAccess(selected, ctx);
    // If the process died after the canonical ledger finalized but before our write,
    // recover its recorded seller cart without ever calling a create method.
    if (row.state === "pending" && typeof surface.readHostCartOperation === "function") {
      const recovered = await surface.readHostCartOperation(loc.id, ctx);
      if (recovered && escalationCartIdOf(recovered.session) && escalationSellerHostOf(recovered.session) === selected.seller_host) {
        const snapshot = { ...row, state: "cart", sealed: sealCheckoutId(recovered.session, loc.scope),
          expires_at: new Date(row.started_at + ESCALATION_TTL_MS).toISOString() };
        await store.compareAndSet(loc.key, "state", "pending", snapshot, retention);
        row = await store.get(loc.key);
      }
    }
    if (row.state !== "cart") return template(loc.id, row, row.state, row.reason);
    const session = openCheckoutId(row.sealed, loc.scope);
    if (!session) throw unavailable();
    if ((await orderForCart(session, loc.id, ctx)).order_status === "seller_order_observed") {
      return template(loc.id, row, "seller_order_observed");
    }
    if (Date.parse(row.expires_at) <= now()) return template(loc.id, row, "expired", "checkout_expired");
    // Honor eligibility changes on every re-read. Never return a cached or fallback URL.
    await gate(selected.seller_host, row.market);
    try {
      const cart = await surface.callTool("get_checkout_session", { session_id: session }, ctx, {
        storefrontCartDoor: true, hostCart: { sellerHost: selected.seller_host, merchantId: selected.merchant_id },
      });
      if (cart?.session_id === session) return projectCart(loc.id, row, selected, cart, now());
    } catch { /* The read may have timed out. It never retries by creating a cart. */ }
    return template(loc.id, row, "unverified", "existing_cart_unverified");
  }

  async function get_checkout(args, ctx) {
    const loc = locate(args, ctx);
    return read(loc, await store.get(loc.key), ctx);
  }

  async function prepare_checkout(args, ctx) {
    const loc = locate(args, ctx);
    const fp = storedFingerprint(loc.scope, JSON.stringify([args.offer_ref, args.market, args.quantity,
      args.expected_unit_price.amount_minor, args.expected_unit_price.currency, args.customer_email ?? null]));
    const replay = (prior) => {
      if (!prior) throw unavailable();
      if (prior.fp !== fp) throw fail("IDEMPOTENCY_CONFLICT", "This key already identifies a different checkout request.");
      return read(loc, prior, ctx);
    };
    const prior = await store.get(loc.key);
    if (prior) return replay(prior);
    if (!hostSellerCartEnabled(env) || !marketCurrencyOf(args.market)) throw unavailable();
    const selected = await catalog.resolveForCheckout({ offer_ref: args.offer_ref, market: args.market, quantity: args.quantity }, ctx);
    if (!selected?.seller_host || !selected.variant_id || !seedLane.isExternalSeedSupplyMerchantId(selected.merchant_id)) throw unavailable();
    if (selected.unit_price?.currency !== args.expected_unit_price.currency || selected.unit_price.currency !== marketCurrencyOf(args.market)
        || selected.unit_price.amount_minor !== args.expected_unit_price.amount_minor) {
      throw fail("PRICE_CHANGED", "Read the live offer again and review the new price.");
    }
    await checkAccess(selected, ctx);
    await gate(selected.seller_host, args.market);

    // A crash or lost response after dispatch leaves the original operation pending. There is
    // deliberately no lease expiry that could allow a second worker to create another cart.
    const selection = sealCheckoutId(JSON.stringify({
      merchant_id: selected.merchant_id, seller_host: selected.seller_host, product_id: selected.product_id,
      variant_id: selected.variant_id, unit_price: selected.unit_price,
    }), loc.scope);
    const row = { fp, selection, started_at: now(), market: args.market, quantity: args.quantity, state: "pending", reason: "seller_cart_pending" };
    // Retention, not a lease: 30 days is far above the downstream claim, so it can never allow a second cart.
    if (!await store.putIfAbsent(loc.key, row, retention)) return replay(await store.get(loc.key));
    let cart;
    try {
      cart = await surface.callTool("create_checkout_session", {
        idempotency_key: loc.id, market: args.market, quote: {
          merchant_id: selected.merchant_id, ...(args.customer_email ? { customer_email: args.customer_email } : {}),
          items: [{ product_id: selected.product_id, variant_id: selected.variant_id, quantity: args.quantity }],
        },
      }, ctx, { storefrontCartDoor: true, hostCart: { sellerHost: selected.seller_host, merchantId: selected.merchant_id } });
    } catch (error) {
      // These are explicit canonical refusals. Other exceptions may follow a merchant write.
      const known = { OUT_OF_STOCK: "out_of_stock", NO_MERCHANT_OFFER: "offer_unavailable",
        OPERATION_NOT_ALLOWED: "route_unavailable", QUOTE_REQUIRED: "buyer_or_variant_details_required" };
      const reason = Object.hasOwn(known, error?.code) ? known[error.code] : null;
      if (!reason) return template(loc.id, row, "pending", "seller_cart_outcome_unknown");
      if (!await store.compareAndSet(loc.key, "state", "pending", { ...row, state: "failed", reason }, retention)) throw unavailable();
      return template(loc.id, row, "failed", reason);
    }
    const answer = projectCart(loc.id, row, selected, cart, now());
    if (answer.state === "unverified") {
      // The legacy route can return a product-page fallback after an ambiguous seller timeout.
      // Preserve uncertainty and never expose that URL or rebuild on retry.
      await store.compareAndSet(loc.key, "state", "pending", { ...row, state: "unverified", reason: answer.reason }, retention);
      return answer;
    }
    const sealed = sealCheckoutId(cart.session_id, loc.scope);
    if (!await store.compareAndSet(loc.key, "state", "pending", { ...row, state: "cart", sealed, expires_at: answer.expires_at }, retention)) {
      // A concurrent recovery may already have promoted the very same canonical operation.
      return read(loc, await store.get(loc.key), ctx);
    }
    return answer;
  }

  async function get_order_status(args, ctx) {
    if (args.checkout_id) {
      const loc = locate(args, ctx);
      const row = await store.get(loc.key);
      if (!row) throw missing();
      const selected = JSON.parse(openCheckoutId(row.selection, loc.scope));
      if (!selected) throw unavailable();
      await checkAccess(selected, ctx);
      const session = row.sealed && openCheckoutId(row.sealed, loc.scope);
      return orderForCart(session, loc.id, ctx);
    }
    owner(ctx);
    if (!/^[Oo][Rr][Dd]_[A-Za-z0-9_-]{1,120}$/.test(args.order_id)) throw missing();
    // This read must prove session linkage too, including for historic orders without a tenant stamp.
    let order;
    try {
      order = await surface.callTool("get_order", { order_id: args.order_id }, ctx, { requireBoundOrder: true, allowMerchant: ctx.allowMerchant });
    } catch (err) {
      if (["QUOTE_NOT_FOUND", "STATE_LINKAGE_MISMATCH"].includes(err?.code)) {
        throw fail("ORDER_NOT_FOUND", "This order could not be found for the signed-in buyer.");
      }
      throw err;
    }
    if (order?.order_id !== args.order_id) throw fail("ORDER_UNVERIFIED", "The order read could not be verified.");
    const state = order.status;
    const fulfillment = trustedStatuses(order?.fulfillment_status, ["fulfilled", "delivered", "shipped", "in_transit", "unfulfilled", "partial", "pending", "failed"]);
    const payment = trustedStatuses(order?.payment_status, ["awaiting_payment", "pending", "unpaid", "failed", "payment_failed", "paid", "refunded", "completed", "succeeded"]);
    const status = { draft: "pending", awaiting_checkout: "pending", merchant_confirming: "pending",
      // Backend "confirmed" may also be derived from payment plus local "processing". Without
      // an independent fulfillment event or exact merchant acknowledgment that is still pending.
      confirmed: "pending", partially_fulfilled: "merchant_confirmed", fulfilled: "merchant_confirmed",
      payment_failed: "failed", cancelled: "canceled", refund_pending: "refund_pending", refunded: "refunded" };
    return { order_id: args.order_id, checkout_id: null, order_status: Object.hasOwn(status, state) ? status[state] : "unverified",
      source: "pivota_order", payment_status: payment, fulfillment_status: fulfillment };
  }
  return { prepare_checkout, get_checkout, get_order_status };
}
