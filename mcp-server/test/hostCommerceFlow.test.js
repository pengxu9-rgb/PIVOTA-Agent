// Run with node --test mcp-server/test/hostCommerceFlow.test.js. Only the loopback
// transport listens on a socket. The catalog backend, merchant and KV store are fixtures.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostCommerceTransport } from "../src/hostCommerceTransport.js";
import { hostCatalogTools, createHostCatalog } from "../src/hostCatalog.js";
import { hostCheckoutTools, createHostCheckout } from "../src/hostCheckout.js";
import { InMemoryKvStore } from "../../safety-kernel/src/stores.js";
import { createCanonicalExecutor } from "../../safety-kernel/src/protocol/canonicalExecutor.js";
import live from "../../src/services/ucpLiveOfferRead.js";
import matching from "../../src/agentSignals/intelligenceReads.js";

Object.assign(process.env, {
  AGENT_CHECKOUT_MCP_STOREFRONT_ESCALATION_ENABLED: "1", AGENT_CHECKOUT_UCP_ESCALATION_ENABLED: "1",
  AGENT_CHECKOUT_UCP_CURRENCY_FOLLOWS_MARKET: "1", AGENT_CHECKOUT_UCP_MERCHANT_PRICING_ENABLED: "1",
  AGENT_CHECKOUT_STORE_CART_ID_BINDING: "enforce", AGENT_CHECKOUT_UCP_CART_ATTRIBUTION_ENABLED: "1",
  CONFIRMATION_SECRET: randomBytes(32).toString("hex"), GET_OFFERS_VARIANT_ID: "on", UCP_LIVE_PRODUCT_READ: "enforce",
});
delete process.env.MERCHANT_PURCHASABILITY_GATE_ENABLED; // Real positive-gate interface supplied below.
const { createCommerceToolSurface } = await import("../src/commerceToolSurface.js");
const market = "US", merchant = "merch_obs_000000000000000a", sku = "44000000000001";
const gid = "gid://shopify/ProductVariant/" + sku;
const page = "https://shop.example/products/calm-serum";
const row = {
  product_key: "ext:serum", product_id: "sig_" + "a".repeat(32), merchant_id: merchant, title: "Calm Serum", price: 25, currency: "USD",
  destination_url: page, external_redirect_url: page + "?utm_source=pivota",
  variants: [{ title: "30 mL", variant_id: sku, source_variant_id: sku, price: 25, currency: "USD" }],
};
const reply = data => ({ ok: true, status: 200, response: { jsonrpc: "2.0", result: { content: [{ type: "text", text: JSON.stringify(data) }] } } });
class TestStore extends InMemoryKvStore { get durable() { return true; } }

test("SDK over Streamable HTTP compares, verifies, hands off and recovers the exact merchant cart", async t => {
  const ctx = { user_ref: "fixture-buyer", tenant_ref: "fixture-tenant", acp_session_id: "fixture-session",
    claims: { email: "buyer@example.test" }, allowMerchant: () => true };
  let lookups = 0, creates = 0, rereads = 0;
  let currentPrice = 2750;
  const reader = live.createUcpLiveProductReader({ mode: "enforce", ucpClient: {
    async discoverEndpoint(base) { return { status: 200, mcpEndpoint: base + "/api/ucp/mcp" }; },
    async lookupCatalog(endpoint, { ids, context }) {
      assert.equal(endpoint, "https://shop.example/api/ucp/mcp");
      assert.equal(context.address_country, market);
      assert.deepEqual(ids, [gid]);
      lookups++;
      return reply({ products: [{ id: "gid://shopify/Product/80000001", handle: "calm-serum",
        variants: [{ id: gid, price: { amount: currentPrice, currency: "USD" }, availability: { available: true } }] }] });
    },
  } });
  const executor = createCanonicalExecutor({
    kernel: { previewQuote: () => assert.fail("Hosted seller carts must never fall through to the payment kernel") },
    localReads: {
      live_product_read: reader.readProduct,
      get_offers: matching.makeGetOffers({ variantIdEnabled: true, async fetchOffers() {
        return { offers: [{ merchant_id: "shop.example", offer_id: "fixture-listing", price: 25, currency: "USD", in_stock: true,
          execution_spec: { merchant_domain: "shop.example", variant_id: sku } }] };
      } }),
    },
    async upstream(op) {
      if (op === "find_products_multi") return { products: [structuredClone(row)] };
      if (op === "get_product_detail") return { product: structuredClone(row) };
      assert.fail(op);
    },
  });
  let cart;
  const surface = createCommerceToolSurface(executor, { cache: false, merchantDoor: {
    async endpointFor() { return "https://shop.example/api/ucp/mcp"; },
    async createCart(_endpoint, args) {
      creates++;
      assert.deepEqual(args.lineItems, [{ item: { id: gid }, quantity: 2 }]);
      assert.deepEqual(args.context, { address_country: market });
      assert.deepEqual(args.cartAttribution, { utm_source: "pivota" });
      cart = { id: "cart_1", currency: "USD", continue_url: "https://shop.example/cart/c/cart_1",
        line_items: [{ item: { id: gid, price: currentPrice, title: row.title }, quantity: 2 }],
        totals: [{ type: "subtotal", amount: currentPrice * 2 }, { type: "total", amount: currentPrice * 2 }],
        client_secret: "fixture-do-not-expose" };
      return reply(cart);
    },
    async getCart(_endpoint, cartId) { assert.equal(cartId, cart.id); rereads++; return reply(cart); },
    async catalogShopifyVariantCount() { return 1; },
  } });
  const shouldOfferPurchase = async () => ({ source: "gate", offer: true });
  const catalog = createHostCatalog({ surface, shouldOfferPurchase });
  const checkout = createHostCheckout({ surface, catalog, shouldOfferPurchase, store: new TestStore() });
  const tools = [...hostCatalogTools, ...hostCheckoutTools];
  const serve = createHostCommerceTransport({ tools, handlers: { ...catalog, ...checkout } });
  const app = express();
  app.use(express.json());
  app.post("/commerce/mcp", (req, res, next) => serve(req, res, ctx).catch(next));
  app.all("/commerce/mcp", (_req, res) => res.sendStatus(405));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => { listener.closeAllConnections(); return new Promise(done => listener.close(done)); });
  const client = new Client({ name: "pivota-fixture-client", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + listener.address().port + "/commerce/mcp")));
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), tools.map(tool => tool.name));
  const call = async (name, args) => {
    const out = await client.callTool({ name, arguments: args });
    assert.ok(!out.isError, JSON.stringify(out.content));
    assert.doesNotMatch(JSON.stringify(out), /fixture-do-not-expose|buyer@example.test/);
    return out.structuredContent;
  };

  const { products: [product] } = await call("search_products", { query: "calm serum", market });
  assert.equal(product.unit_price.amount_minor, 2500);
  const { offers } = await call("compare_offers", { product_id: product.product_id, merchant_id: product.merchant_id,
    variant_ref: product.variants[0].variant_ref, market });
  const verified = await call("get_live_offer", { offer_ref: offers[0].offer_ref, market, quantity: 2 });
  assert.equal(verified.checkout_path, "checkout_handoff");
  assert.equal(verified.unit_price.amount_minor, 2750);
  // The previous lookup is still in the 30-second cache. A prepare must re-read the merchant.
  currentPrice = 2800;
  const args = { offer_ref: verified.offer_ref, market, quantity: 2, idempotency_key: "host-fixture-once",
    expected_unit_price: verified.unit_price };
  const changed = await client.callTool({ name: "prepare_checkout", arguments: args });
  assert.equal(changed.isError, true);
  assert.match(changed.content[0].text, /PRICE_CHANGED/);
  assert.equal(creates, 0);
  const refreshed = await call("get_live_offer", { offer_ref: args.offer_ref, market, quantity: 2 });
  args.expected_unit_price = refreshed.unit_price;
  const checkoutState = await call("prepare_checkout", args);
  assert.equal(checkoutState.state, "handoff_ready");
  assert.equal(checkoutState.continue_url, "https://shop.example/cart/c/cart_1?utm_source=pivota");
  assert.equal(checkoutState.payable_total, null);
  assert.equal(checkoutState.cart_total.amount_minor, 5600);
  const recovered = await call("get_checkout", { idempotency_key: args.idempotency_key });
  assert.deepEqual(recovered, checkoutState);
  const retried = await call("prepare_checkout", args);
  assert.deepEqual(retried, recovered);
  assert.equal((await call("get_order_status", { checkout_id: recovered.checkout_id })).order_status, "unverified");
  assert.equal(creates, 1);
  assert.equal(rereads, 2);
  assert.ok(lookups >= 4);
});
