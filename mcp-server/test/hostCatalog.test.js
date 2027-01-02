import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Ajv from "ajv";
import signals from "../../src/agentSignals/intelligenceReads.js";
import { createHostCatalog, hostCatalogTools } from "../src/hostCatalog.js";

process.env.UCP_LIVE_PRODUCT_READ = "enforce";
process.env.GET_OFFERS_VARIANT_ID = "on";
const { createCommerceToolSurface } = await import("../src/commerceToolSurface.js");
const registered = new Map(hostCatalogTools.map(tool => [tool.name, new Ajv().compile(tool.outputSchema)]));
const product = JSON.parse(await readFile(new URL("./fixtures/krave-canonical-detail.json", import.meta.url)));
// The fixture seller's storefront host, read from the fixture itself (no seller is named in this file).
const fixtureSeller = new URL(product.source_url).hostname;
const ts = Date.now();
const timestamp = new Date(ts).toISOString();
const buyer = { user_ref: "buyer1", acp_session_id: "session1", agent_id: "partner" };
const market = "US";
const env = {
  AGENT_CHECKOUT_MCP_STOREFRONT_ESCALATION_ENABLED: "on", AGENT_CHECKOUT_UCP_ESCALATION_ENABLED: "on",
  AGENT_CHECKOUT_UCP_CURRENCY_FOLLOWS_MARKET: "on", AGENT_CHECKOUT_UCP_MERCHANT_PRICING_ENABLED: "on",
};

function fixture() {
  const row = structuredClone(product);
  row.variants = row.variants.slice(0, 2);
  row.live_read = { status: "verified", source: "merchant_ucp_lookup_catalog", market, checked_at: timestamp };
  for (const v of row.variants) v.live_read = { status: "verified" };
  const chosen = row.variants[0];
  const equivalent = {
    merchant_id: "shop.example", offer_id: "of:retail:1", price: 18, currency: "USD", in_stock: true,
    execution_spec: { merchant_domain: "shop.example", variant_id: chosen.variant_id },
    source: { type: "catalog_offer", variant_match: "exact", variant_id: chosen.variant_id },
    merchant_price_verified: true, stock_verified: true, live_read: { status: "verified", checked_at: timestamp, variant_id: chosen.variant_id },
    affiliate_url: "https://private.example/secret-never-relay", contact_email: "private@example.test",
  };
  const calls = [];
  const getOffers = signals.makeGetOffers({ variantIdEnabled: true, async fetchOffers(args) {
    calls.push(args);
    return signals.mapOffersResolveResponse({ offers: [equivalent] });
  } });
  const surface = createCommerceToolSurface({ async execute(op, params) {
    if (op === "search_catalog") return { products: [row] };
    if (op === "get_product") {
      assert.equal(params.live_read, true);
      assert.equal(params.payload.market, market);
      return { product: row };
    }
    if (op === "get_offers") return getOffers(params);
    assert.fail(op);
  } }, { cache: false });
  let sell = true;
  const catalog = createHostCatalog({ surface, env, now: () => ts,
    shouldOfferPurchase: async args => {
      assert.deepEqual(args, { domain: fixtureSeller, market, rail: "human" });
      return { source: "gate", offer: sell };
    },
  });
  return { catalog, row, chosen, calls, equivalent, deny() { sell = false; } };
}

const search = async (f, ctx = buyer) => (await f.catalog.search_products({ query: "cleanser", market }, ctx)).products[0];
const live = (f, ref, quantity = 1) => f.catalog.get_live_offer({ offer_ref: ref, market, quantity }, buyer);
function shape(name, value) {
  const valid = registered.get(name);
  assert.ok(valid(value), JSON.stringify(valid.errors));
}

test("structured catalog references, exact variant matching, and the same seller's live unit price", async () => {
  const f = fixture();
  const card = await search(f);
  shape("search_products", { products: [card], market });
  assert.equal(card.provenance, "indexed_catalog");
  assert.equal(card.seller_domain, fixtureSeller);
  assert.equal(card.variants.length, 2);
  const selected = card.variants[0];
  const comparisons = await f.catalog.compare_offers({ product_id: card.product_id, merchant_id: card.merchant_id,
    variant_ref: selected.variant_ref, market }, buyer);
  shape("compare_offers", comparisons);
  assert.equal(f.calls[0].variant_id, f.chosen.variant_id);
  assert.equal(f.calls[0].merchant_id, card.merchant_id);
  assert.deepEqual(comparisons.offers.map(o => o.seller_domain), ["shop.example", fixtureSeller]);
  const alt = await live(f, comparisons.offers[0].offer_ref);
  assert.equal(alt.checkout_path, "discovery_only");
  assert.equal(alt.unit_price.amount_minor, 1800);
  assert.equal(JSON.stringify(alt).includes("private"), false);
  const result = await live(f, selected.offer_ref);
  shape("get_live_offer", result);
  assert.equal(result.status, "live_verified");
  assert.equal(result.unit_price.amount_minor, 1600);
  assert.equal(result.checkout_path, "checkout_handoff");
  assert.equal(result.quantity_verified, true);
  assert.equal(result.shipping, null);
  assert.equal(result.tax, null);
  const selection = await f.catalog.resolveForCheckout({ offer_ref: result.offer_ref, market, quantity: 1 }, buyer);
  assert.equal(selection.variant_id, f.chosen.variant_id);
  assert.equal(selection.seller_host, fixtureSeller);
  assert.equal((await live(f, result.offer_ref, 3)).quantity_verified, false);
});

test("a verified label cannot attach another seller's price without the selected SKU", async () => {
  for (const id of [undefined, "sibling"]) {
    const f = fixture();
    if (id) f.equivalent.live_read.variant_id = id;
    else delete f.equivalent.live_read.variant_id;
    const card = await search(f);
    const result = await f.catalog.compare_offers({ product_id: card.product_id, merchant_id: card.merchant_id,
      variant_ref: card.variants[0].variant_ref, market }, buyer);
    assert.deepEqual(result.offers.map(o => o.seller_domain), [fixtureSeller]);
  }
});

test("revalidation declines stale, held, other-market and inconsistent variant evidence", async () => {
  for (const change of [
    f => { f.row.live_read.checked_at = new Date(ts - 5000).toISOString(); },
    f => { f.row.live_read.market = "SG"; },
    f => { f.row.live_read.source = "price_feed"; },
    f => { f.row.commerce_suppressed = true; },
    f => { f.chosen.price.current.currency = "EUR"; },
    f => { f.chosen.source_variant_id = f.row.variants[1].variant_id; },
    f => { f.chosen.availability.in_stock = false; },
    f => { f.row.external_redirect_url = "https://other.example/products/serum"; },
    f => { f.deny(); },
  ]) {
    const f = fixture(), ref = (await search(f)).variants[0].offer_ref;
    change(f);
    assert.equal((await live(f, ref)).checkout_path, "discovery_only");
    await assert.rejects(f.catalog.resolveForCheckout({ offer_ref: ref, market, quantity: 1 }, buyer), { code: "OFFER_UNVERIFIED" });
  }
});

test("an ambiguous listing requires a variant, and a sole-variant read pins the variant for checkout", async () => {
  const f = fixture(), card = await search(f);
  assert.equal((await live(f, card.offer_ref)).status, "variant_required");
  f.row.variants.splice(1);
  const single = await live(f, card.offer_ref);
  assert.equal(single.offer_ref, card.variants[0].offer_ref);
  await assert.rejects(f.catalog.resolveForCheckout({ offer_ref: card.offer_ref, market, quantity: 1 }, buyer), { code: "OFFER_UNVERIFIED" });
  f.chosen.variant_id = "7654321";
  await assert.rejects(live(f, single.offer_ref), { code: "OFFER_UNAVAILABLE" });
});

test("merchant policy, unknown markets, malformed references and buyer boundaries", async () => {
  const f = fixture(), card = await search(f);
  assert.equal(await search(f, { ...buyer, allowMerchant: m => m !== card.merchant_id }), undefined);
  assert.deepEqual(await f.catalog.search_products({ query: "serum", market: "ZZ" }, buyer), { products: [], market: "ZZ" });
  await assert.rejects(live(f, "https://shop.example/"), { code: "OFFER_UNAVAILABLE" });
  const args = { offer_ref: card.variants[0].offer_ref, market, quantity: 1 };
  await assert.rejects(f.catalog.resolveForCheckout(args, {}), { code: "OFFER_UNAVAILABLE" });
  await assert.rejects(f.catalog.resolveForCheckout(args, { ...buyer, allowMerchant: m => m !== fixtureSeller }), { code: "OFFER_UNAVAILABLE" });
});

test("a comparison carries the selected catalog merchant and preserves the legacy default", async () => {
  const selected = { product_id: "scoped-product", merchant_id: "catalog-seller", title: "Serum" };
  const legacy = { product_id: "legacy-product", merchant_id: "external_seed" };
  const lookups = [];
  const catalog = createHostCatalog({ surface: {
    async callTool(name, args) {
      if (name === "search_catalog") return { products: [selected] };
      if (name === "get_offers") return { offers: [] };
      assert.equal(name, "get_product");
      lookups.push([args.product_id, args.merchant_id]);
      const product = [selected, legacy].find(p => p.product_id === args.product_id && p.merchant_id === args.merchant_id);
      return { product };
    },
  } });
  const { products: [card] } = await catalog.search_products({ query: "Serum", market }, buyer);
  const compare = args => catalog.compare_offers({ ...args, market }, buyer);

  await assert.rejects(compare({ product_id: card.product_id }), {
    code: "OFFER_UNAVAILABLE", message: /search_products.*product_id and merchant_id/,
  });
  assert.equal((await compare({ product_id: card.product_id, merchant_id: card.merchant_id })).incomplete, true);
  await assert.rejects(compare({ product_id: card.product_id, merchant_id: "different-seller" }), { code: "OFFER_UNAVAILABLE" });
  assert.equal((await compare({ product_id: legacy.product_id })).incomplete, true);
  assert.deepEqual(lookups, [
    [card.product_id, "external_seed"], [card.product_id, card.merchant_id],
    [card.product_id, "different-seller"], [legacy.product_id, "external_seed"],
  ]);
});
