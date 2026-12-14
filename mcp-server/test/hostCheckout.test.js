import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Ajv from "ajv";
import { defaultCatalogAttribution } from "../src/shopifyCatalogAttribution.js";
import { createHostCheckout, hostCheckoutTools } from "../src/hostCheckout.js";
import { createCommerceToolSurface } from "../src/commerceToolSurface.js";
import { createCanonicalExecutor } from "../../safety-kernel/src/protocol/canonicalExecutor.js";
import { SafetyKernel } from "../../safety-kernel/src/kernel.js";
import { InMemoryKvStore } from "../../safety-kernel/src/stores.js";
import { PostgresKvStore } from "../../safety-kernel/src/stores/postgresKvStore.js";

const flags = {
  AGENT_CHECKOUT_MCP_STOREFRONT_ESCALATION_ENABLED: "1", AGENT_CHECKOUT_UCP_ESCALATION_ENABLED: "1",
  AGENT_CHECKOUT_UCP_CURRENCY_FOLLOWS_MARKET: "1", AGENT_CHECKOUT_UCP_MERCHANT_PRICING_ENABLED: "1",
  CONFIRMATION_SECRET: "test-host-checkout-secret-not-a-credential",
  PARTNER_IDENTITY_FORWARDING_ENABLED: "1", UCP_STOREFRONT_HANDOFF_RECORD_ENABLED: "1",
  AGENT_CHECKOUT_UCP_CART_ATTRIBUTION_ENABLED: "1", AGENT_CHECKOUT_STORE_CART_IDEMPOTENCY_ENABLED: "1",
};
Object.assign(process.env, flags);
delete process.env.MERCHANT_PURCHASABILITY_GATE_ENABLED; // Strict host gate injected below.
const selected = { product_id: "sig_" + "a".repeat(32), merchant_id: "merch_obs_000000000000000a",
  variant_id: "44000000000001", seller_host: "seller.example", unit_price: { amount_minor: 2750, currency: "USD" } };
const ctx = { user_ref: "buyer", acp_session_id: "host_buyer_client", tenant_ref: "client", claims: { email: "buyer@example.test" } };
const args = { market: "US", offer_ref: "fixture-offer-ref", quantity: 2,
  expected_unit_price: selected.unit_price, idempotency_key: "prepare-once" };
const link = "https://seller.example/cart/c/merchant-cart";
const okGate = async () => ({ source: "gate", offer: true });
class FixtureStore extends InMemoryKvStore { get durable() { return true; } }

function fixture(options = {}) {
  const state = { creates: 0, reads: 0, orders: 0, price: 2750, quantity: 2, link,
    orderStatus: "handed_off", productHost: selected.seller_host, records: [], ...options };
  const product = () => ({ product_key: "ext:serum", product_id: selected.product_id, merchant_id: selected.merchant_id, currency: "USD",
    title: "Calm Serum", price: 27.5, external_redirect_url: "https://" + state.productHost + "/products/serum?variant=44000000000001&pvt_click_id=pvc_" + "a".repeat(22),
    variants: [{ variant_id: selected.variant_id, source_variant_id: state.sourceVariant ?? selected.variant_id, price: 27.5 }] });
  const merchantAnswer = () => ({ ok: true, status: 200, response: { result: { content: [{ type: "text", text: JSON.stringify({
    id: "merchant-cart", currency: "USD", continue_url: state.link,
    line_items: [{ item: { id: "gid://shopify/ProductVariant/" + selected.variant_id, price: state.price, title: "Calm Serum" },
      quantity: state.quantity }],
    totals: [{ type: "subtotal", amount: state.price * state.quantity }, { type: "total", amount: state.price * state.quantity }],
    ignored_secret: "test-payment-secret",
  }) }] } } });
  const surface = createCommerceToolSurface({
    async execute(op, params) {
      if (op === "get_product") return { product: product() };
      if (op === "get_order") {
        state.orders++;
        return { source: "storefront_handoff", status: state.orderStatus, order_id: params.order_id, client_secret: "test-payment-secret" };
      }
      throw new Error("Unexpected operation " + op);
    },
  }, {
    cache: false, merchantDoor: {
      endpointFor: async () => "https://seller.example/api/ucp/mcp",
      createCart: async (_url, sent) => { state.creates++; state.sent = sent; if (state.block) await state.block;
        if (state.lost) throw new Error("seller socket closed");
        if (state.error500) return { ok: false, status: 500, error: { message: "Internal Server Error" } };
        return merchantAnswer(); },
      getCart: async () => { state.reads++; return merchantAnswer(); },
      catalogShopifyVariantCount: async () => 1,
    },
    storefrontCartIdempotencyStore: new FixtureStore(), storefrontCartPartner: () => ({ kind: "oauth", iss: "test", cid: "client" }),
    storefrontHandoff: { record: async record => { state.records.push(record); return { kind: "recorded" }; } },
  });
  const deps = { surface, store: options.store || new FixtureStore(),
    catalog: { resolveForCheckout: async () => selected }, shouldOfferPurchase: okGate, env: flags };
  return { state, deps, host: createHostCheckout(deps) };
}

test("prepare and recover the same merchant cart; only merchant terms and scoped continuation leave the tool", async () => {
  const { state, deps, host } = fixture();
  const answer = await host.prepare_checkout(args, ctx);
  assert.equal(answer.state, "handoff_ready");
  assert.equal(new URL(answer.continue_url).pathname, "/cart/c/merchant-cart");
  assert.deepEqual(answer.cart_total, { amount_minor: 5500, currency: "USD" });
  assert.deepEqual(answer.line_items[0].unit_price, selected.unit_price);
  assert.equal(answer.shipping, null);
  assert.equal(answer.tax, null);
  assert.equal(answer.payable_total, null);
  assert.deepEqual(state.sent.lineItems, [{ item: { id: "gid://shopify/ProductVariant/" + selected.variant_id }, quantity: 2 }]);
  assert.equal(state.sent.context.address_country, "US");
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].merchant_id, selected.merchant_id);
  assert.equal(state.records[0].quote_source, "seller_cart");
  const clickId = "pvc_" + "a".repeat(22);
  assert.equal(state.records[0].referral_click_id, clickId);
  assert.equal(state.sent.cartAttribution.pvt_click_id, clickId);
  assert.equal(new URL(answer.continue_url).searchParams.get("pvt_click_id"), clickId);
  const afterReconnect = createHostCheckout(deps);
  const recovered = await afterReconnect.get_checkout({ idempotency_key: args.idempotency_key }, ctx);
  assert.deepEqual(recovered, answer);
  assert.equal((await afterReconnect.prepare_checkout(args, ctx)).checkout_id, answer.checkout_id);
  assert.equal(state.creates, 1);
  assert.equal(state.reads, 2);
  assert.doesNotMatch(JSON.stringify(answer), /esc_|test-payment-secret|buyer@example/);
  const stored = JSON.stringify([...deps.store._m.values()]);
  assert.doesNotMatch(stored, /seller.example|merchant-cart|esc_|buyer@example|prepare-once/);
  const lookup = { checkout_id: answer.checkout_id };
  const follow = await host.get_order_status(lookup, ctx);
  assert.equal(follow.order_status, "unverified");
  state.orderStatus = "seller_order_observed";
  assert.equal((await host.get_order_status(lookup, ctx)).order_status, "seller_order_observed");
  assert.equal((await host.get_checkout(lookup, ctx)).continue_url, null);
});

test("two workers race, a third recovers the original key after the caller loses its response", async () => {
  await raceWorkers(new FixtureStore());
});

async function raceWorkers(store, replicaStore = store) {
  let unblock;
  const block = new Promise(resolve => { unblock = resolve; });
  const { host, deps, state } = fixture({ block, store });
  const other = createHostCheckout({ ...deps, store: replicaStore });
  const first = host.prepare_checkout(args, ctx);
  try {
    for (let i = 0; state.creates === 0 && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(state.creates, 1);
    const duplicate = await other.prepare_checkout(args, ctx);
    assert.equal(duplicate.state, "pending");
    assert.equal((await other.get_checkout({ idempotency_key: args.idempotency_key }, ctx)).state, "pending");
    for (const changed of [{ quantity: 3 }, { market: "GB" }, { customer_email: "different@example.test" }]) {
      await assert.rejects(other.prepare_checkout({ ...args, ...changed }, ctx), { code: "IDEMPOTENCY_CONFLICT" });
    }
  } finally { unblock(); }
  const answer = await first;
  assert.equal(answer.state, "handoff_ready");
  assert.equal((await other.get_checkout({ idempotency_key: args.idempotency_key }, ctx)).checkout_id, answer.checkout_id);
  assert.equal(state.creates, 1);
}

test("worker losing its final write recovers the canonical cart receipt without creating again", async () => {
  class FailingSave extends FixtureStore {
    async compareAndSet(...args) {
      if (!this.failedOnce) { this.failedOnce = true; throw new Error("DB connection lost"); }
      return super.compareAndSet(...args);
    }
  }
  const { deps, host, state } = fixture({ store: new FailingSave() });
  await assert.rejects(host.prepare_checkout(args, ctx), /DB connection lost/);
  const recovered = await createHostCheckout(deps).get_checkout({ idempotency_key: args.idempotency_key }, ctx);
  assert.equal(recovered.state, "handoff_ready");
  assert.equal(recovered.merchant_expires_at, null);
  assert.equal(recovered.expiry_basis, "pivota_access_window");
  assert.equal(state.creates, 1);
  assert.equal(state.reads, 1);
});

test("Postgres atomic claim and recovery using independent pools", {
  skip: !process.env.HOST_COMMERCE_TEST_DATABASE_URL,
}, async () => {
  const { default: pg } = await import("pg");
  const namespace = "test_host_checkout_" + randomUUID();
  const pools = [1, 2].map(() => new pg.Pool({ connectionString: process.env.HOST_COMMERCE_TEST_DATABASE_URL }));
  try {
    const stores = pools.map(db => new PostgresKvStore({ db, namespace }));
    await raceWorkers(...stores);
  } finally {
    try { await pools[0].query("DELETE FROM commerce_kv WHERE ns = $1", [namespace]); }
    finally { await Promise.all(pools.map(pool => pool.end())); }
  }
});

test("different buyers, tenants and revoked seller access cannot read or replay a checkout", async () => {
  const { host } = fixture();
  const answer = await host.prepare_checkout(args, ctx);
  for (const restricted of [{ ...ctx, user_ref: "other" }, { ...ctx, tenant_ref: "other" },
    { ...ctx, allowMerchant: m => m !== selected.merchant_id }, { ...ctx, allowMerchant: m => m !== selected.seller_host }]) {
    const id = { checkout_id: answer.checkout_id };
    await assert.rejects(host.get_checkout(id, restricted), { code: "CHECKOUT_NOT_FOUND" });
    await assert.rejects(host.get_order_status(id, restricted), { code: "CHECKOUT_NOT_FOUND" });
  }
  await assert.rejects(host.get_checkout({ idempotency_key: args.idempotency_key }, {}), { code: "IDENTITY_REQUIRED" });
});

test("unknown permission, unsupported region, changed seller, price and unavailable persistence suppress handoff", async () => {
  const { state, deps, host } = fixture();
  await assert.rejects(host.prepare_checkout({ ...args, market: "ZZ" }, ctx), { code: "CHECKOUT_UNAVAILABLE" });
  for (const options of [{ store: new InMemoryKvStore() }, { env: {} },
    { shouldOfferPurchase: async () => ({ source: "failed", offer: true }) }]) {
    await assert.rejects(createHostCheckout({ ...deps, ...options }).prepare_checkout(args, ctx), { code: "CHECKOUT_UNAVAILABLE" });
  }
  await assert.rejects(host.prepare_checkout({ ...args, expected_unit_price: { amount_minor: 100, currency: "USD" } }, ctx),
    { code: "PRICE_CHANGED" });
  state.productHost = "other.example";
  assert.equal((await host.prepare_checkout(args, ctx)).state, "failed");
  assert.equal(state.creates, 0);
});

test("a remapped catalog variant cannot be carted between validation and the merchant call", async () => {
  const { host, state } = fixture({ sourceVariant: "44000000000099" });
  const result = await host.prepare_checkout(args, ctx);
  assert.equal(result.state, "failed");
  assert.equal(state.creates, 0);
});

test("expired carts, merchant reprices, variant/quantity mismatch and product pages cannot furnish a continuation", async () => {
  const { deps, host, state } = fixture();
  const a = await host.prepare_checkout(args, ctx);
  const lookup = { checkout_id: a.checkout_id };
  const expired = createHostCheckout({ ...deps, now: () => Date.parse(a.expires_at) + 1 });
  assert.equal((await expired.get_checkout(lookup, ctx)).state, "expired");
  state.price++;
  const changed = await host.get_checkout(lookup, ctx);
  assert.equal(changed.state, "price_changed");
  assert.equal(changed.continue_url, null);
  assert.notEqual(changed.version, a.version);
  state.price--;
  state.link = "https://seller.example/products/serum";
  assert.equal((await host.get_checkout(lookup, ctx)).continue_url, null);
  state.link = link;
  state.quantity = 1;
  assert.equal((await host.get_checkout(lookup, ctx)).continue_url, null);
  assert.equal(state.creates, 1);
});

test("ambiguous seller write retains its operation and a retry cannot create a second cart", async () => {
  const { host, state } = fixture({ lost: true });
  const first = await host.prepare_checkout(args, ctx);
  assert.equal(first.state, "unverified");
  assert.equal(first.continue_url, null);
  state.lost = false;
  const recovered = await host.get_checkout({ idempotency_key: args.idempotency_key }, ctx);
  assert.equal(recovered.state, "unverified");
  assert.deepEqual(await host.prepare_checkout(args, ctx), first);
  assert.equal(state.creates, 1);
});

test("a tracked-cart HTTP 500 or mismatched quantity never creates a second bare cart", async t => {
  const client = defaultCatalogAttribution();
  t.mock.method(client, "lookupTracked", async ids => ({
    tracked: new Map(ids.map(id => [id, id + "?catalog=test-attribution"])),
  }));
  const old = [process.env.SHOPIFY_CATALOG_ATTRIBUTION, process.env.SHOPIFY_CATALOG_ATTRIBUTION_STORES];
  process.env.SHOPIFY_CATALOG_ATTRIBUTION = "enforce";
  process.env.SHOPIFY_CATALOG_ATTRIBUTION_STORES = selected.seller_host;
  t.after(() => {
    for (const [idx, k] of ["SHOPIFY_CATALOG_ATTRIBUTION", "SHOPIFY_CATALOG_ATTRIBUTION_STORES"].entries()) {
      if (old[idx] === undefined) delete process.env[k];
      else process.env[k] = old[idx];
    }
  });
  for (const options of [{ error500: true }, { quantity: args.quantity - 1 }]) {
    const { host, state } = fixture(options);
    const out = await host.prepare_checkout(args, ctx);
    assert.equal(out.state, "unverified");
    assert.equal(out.continue_url, null);
    assert.match(state.sent.lineItems[0].item.id, /catalog=test-attribution/);
    assert.equal((await host.prepare_checkout(args, ctx)).state, "unverified");
    assert.equal(state.creates, 1);
  }
});

test("kernel order status requires buyer, bound session and current merchant access; payment alone cannot confirm", async () => {
  const { deps } = fixture();
  const id = "ORD_TEST";
  const track = { order_id: id, status: "confirmed", payment_status: "paid", fulfillment_status: "unfulfilled", client_secret: "test-payment-secret" };
  const kernel = new SafetyKernel({ upstream: async () => ({}), secret: flags.CONFIRMATION_SECRET });
  const surface = createCommerceToolSurface(createCanonicalExecutor({ kernel, upstream: async () => track }));
  const host = createHostCheckout({ ...deps, surface });
  const write = o => kernel._orderStore.set(id, { user_ref: ctx.user_ref, merchant_of_record: selected.merchant_id, ...o });
  const lookup = { order_id: id };
  await write({});
  await assert.rejects(host.get_order_status(lookup, ctx), { code: "ORDER_NOT_FOUND" });
  await write({ acp_session_id: ctx.acp_session_id });
  for (const restricted of [{ ...ctx, user_ref: "other" }, { ...ctx, acp_session_id: "other-client-session" },
    { ...ctx, allowMerchant: () => false }]) {
    await assert.rejects(host.get_order_status(lookup, restricted), { code: "ORDER_NOT_FOUND" });
  }
  assert.equal((await host.get_order_status(lookup, ctx)).order_status, "pending");
  // These are separate fields from agent_v2._order_state_from_row and the tracking endpoint.
  const validates = new Ajv().compile(hostCheckoutTools.find(tool => tool.name === "get_order_status").outputSchema);
  for (const [state, payment, fulfillment, expectedOrder] of [
    ["payment_failed", "payment_failed", "pending", "failed"],
    ["confirmed", "paid", "failed", "pending"],
    ["refund_pending", "paid", "shipped", "refund_pending"],
    ["refunded", "refunded", "pending", "refunded"],
  ]) {
    Object.assign(track, { status: state, payment_status: payment, fulfillment_status: fulfillment });
    const status = await host.get_order_status(lookup, ctx);
    assert.ok(validates(status), JSON.stringify(validates.errors));
    assert.deepEqual([status.order_status, status.payment_status, status.fulfillment_status],
      [expectedOrder, payment, fulfillment]);
  }
  Object.assign(track, { status: "fulfilled", payment_status: "paid", fulfillment_status: "delivered" });
  const result = await host.get_order_status(lookup, ctx);
  assert.equal(result.order_status, "merchant_confirmed");
  assert.equal(result.fulfillment_status, "delivered");
  assert.doesNotMatch(JSON.stringify(result), /test-payment-secret/);
});

test("every checkout row it writes expires: the pending claim and an unverified outcome carry the same 30-day retention", async () => {
  const writes = [];
  class RecordingStore extends FixtureStore {
    async putIfAbsent(key, value, opts) { writes.push(["putIfAbsent", value.state, opts?.ttlMs]); return super.putIfAbsent(key, value, opts); }
    async compareAndSet(key, field, match, value, opts) { writes.push(["compareAndSet", value.state, opts?.ttlMs]); return super.compareAndSet(key, field, match, value, opts); }
  }
  const { host } = fixture({ lost: true, store: new RecordingStore() });
  assert.equal((await host.prepare_checkout(args, ctx)).state, "unverified");
  const days30 = 30 * 24 * 60 * 60 * 1000;
  assert.deepEqual(writes, [["putIfAbsent", "pending", days30], ["compareAndSet", "unverified", days30]]);
});
