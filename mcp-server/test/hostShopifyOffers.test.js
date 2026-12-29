import assert from "node:assert/strict";
import { test } from "node:test";
import Ajv from "ajv";
import { createHostCatalog, hostCatalogTools } from "../src/hostCatalog.js";
import { createHostShopifyCatalogClient } from "../src/hostShopifyCatalogClient.js";
import { createShopifyHostOffers } from "../src/hostShopifyOffers.js";

const market = "US";
const host = "glow-shop.example";
const domain = "glow-shop-global.myshopify.com";
const page = "https://" + host + "/products/tinted-lip-oil";
const productGid = "gid://shopify/Product/80000000000001";
const universalGid = "gid://shopify/p/FixtureUpid0000000001";
const buyer = { user_ref: "fixture-guest", agent_id: "fixture-host" };
const shades = [["90000000000002", "02 HONEY"], ["90000000000004", "04 PLUM"]];
const asGid = number => "gid://shopify/ProductVariant/" + number;
const validators = new Map(hostCatalogTools.map(tool => [tool.name, new Ajv().compile(tool.outputSchema)]));
function valid(name, value) {
  const validate = validators.get(name);
  assert.ok(validate(value), JSON.stringify(validate.errors));
}

// The Global Catalog groups merchant variants under a UPID. Labels are in options,
// and the seller's custom storefront host differs from its myshopify.com domain.
function fixture() {
  const products = [{
    id: universalGid, title: "Tinted Lip Oil", handle: "tinted-lip-oil",
    variants: shades.map(([number, label]) => ({
      id: asGid(number), title: "Tinted Lip Oil", seller_product_id: productGid,
      options: [{ name: "Shade", label }], seller: { domain, url: "https://" + host },
      url: page + "?variant=" + number, price: { amount: 1500, currency: "USD" },
      availability: { available: true }, source: "shopify", inputs: [{ id: asGid(number), match: "exact" }],
    })),
  }];
  const calls = [];
  let onlyFeatured = false;
  const client = createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example/profile",
    async fetchImpl(url, init) {
      assert.equal(url, "https://catalog.shopify.com/api/ucp/mcp");
      const { params: { name, arguments: { catalog } } } = JSON.parse(init.body);
      calls.push({ name, catalog });
      return { status: 200, async json() {
        let data = { products };
        if (name === "get_product") {
          const [product] = products;
          data = { product: onlyFeatured ? { ...product, variants: product.variants.slice(0, 1) } : product };
        } else if (name === "lookup_catalog" && catalog.ids.every(id => id.startsWith("gid://shopify/ProductVariant/"))) {
          data = { products: products.map(product => ({
            ...product, variants: product.variants.filter(v => catalog.ids.includes(v.id)),
          })).filter(product => product.variants.length) };
        }
        return { result: { structuredContent: { ucp: { status: "success" }, ...structuredClone(data), messages: [] } } };
      } };
    },
  });
  const row = {
    product_id: "sig_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", merchant_id: "merch_obs_000000000000000b",
    title: "Tinted Lip Oil", destination_url: page, shopify_product_gid: productGid,
    variants: shades.map(([variant_id, title]) => ({ variant_id, title })),
    commerce_verification: { required: true, price_trusted: false, availability_trusted: false },
  };
  let returnLocal = true;
  const catalog = createHostCatalog({ shopifyCatalog: client, env: {}, surface: {
    tools: [{ name: "get_product", inputSchema: { properties: { market: {} } } }],
    async callTool(name) {
      if (name === "search_catalog") return { products: returnLocal ? [row] : [] };
      if (name === "get_product") return { product: row };
      if (name === "get_offers") return { offers: [] };
      assert.fail(name);
    },
  } });
  const api = createShopifyHostOffers(client);
  return { api, catalog, products, row, calls,
    globalSearchOnly() { returnLocal = false; },
    returnFeaturedProduct() { onlyFeatured = true; },
  };
}
const search = f => f.catalog.search_products({ query: "Tinted Lip Oil", market }, buyer);
const details = (f, offer_ref, quantity = 1, destination = market) => f.catalog.get_live_offer(
  { offer_ref, quantity, market: destination }, buyer,
);

test("private or mixed host input stops before indexed or Shopify reads", async () => {
  const f = fixture();
  let indexed = 0;
  const local = createHostCatalog({ surface: { callTool() { indexed++; return { products: [] }; } } });
  for (const args of [
    ...["lip oil password sunflower", "lip oil 15 Fictional St", "lip oil buyer@example.com",
      "lip oil Alex Smith", "lip oil UA1234", "lip oil PNR: XR5TR2"].map(query => ({ query, market })),
    { query: "lip oil", market, pickup: "JFK_T4" }, { query: "lip oil", market, passenger_count: 2 },
    { query: "lip oil", market, limit: { luggage_count: 2 } },
  ]) {
    for (const catalog of [f.catalog, local]) await assert.rejects(catalog.search_products(args, buyer), { code: "OFFER_UNAVAILABLE" });
  }
  assert.equal(indexed, 0);
  assert.equal(f.calls.length, 0);
  await search(f);
  assert.equal(f.calls[0].catalog.query, "Tinted Lip Oil");
});

test("a scoped guest searches, compares shades and refreshes the selected Shopify offer before every read", async () => {
  const f = fixture();
  f.globalSearchOnly();
  const found = await search(f);
  valid("search_products", found);
  const [card] = found.products;
  assert.equal(card.seller_domain, host);
  assert.deepEqual(card.variants.map(v => v.title), shades.map(([, title]) => title));
  assert.equal(card.unit_price, null);
  const select = card.variants[1];
  const comparison = await f.catalog.compare_offers({ product_id: card.product_id, merchant_id: card.merchant_id,
    variant_ref: select.variant_ref, market }, buyer);
  valid("compare_offers", comparison);
  assert.equal(comparison.incomplete, true);
  assert.deepEqual(comparison.offers.map(o => [o.title, o.unit_price.amount_minor]), [["04 PLUM", 1500]]);
  const original = await details(f, select.offer_ref);
  valid("get_live_offer", original);
  assert.equal(original.status, "live_verified");
  assert.equal(original.provenance, "shopify_global_catalog");
  assert.equal(original.availability, "available_for_sale");
  assert.equal(original.quantity_verified, false);
  assert.equal(original.checkout_path, "discovery_only");
  const target = f.products[0].variants[1];
  target.price.amount = 1650;
  target.availability.available = false;
  const reread = await details(f, select.offer_ref, 2);
  assert.deepEqual(reread.unit_price, { amount_minor: 1650, currency: "USD" });
  assert.equal(reread.availability, "unavailable_for_sale");
  assert.equal(reread.status, "live_verified");
  assert.equal(reread.quantity_verified, false);
  assert.equal(reread.shipping, null);
  assert.equal(reread.tax, null);
  for (const call of f.calls.slice(-2)) {
    assert.equal(call.name, "lookup_catalog");
    assert.deepEqual(call.catalog.ids, [asGid(shades[1][0])]);
    assert.equal(call.catalog.context.address_country, "US");
  }
  await assert.rejects(f.catalog.resolveForCheckout({ offer_ref: select.offer_ref, market, quantity: 1 }, buyer));
});

test("missing or mismatched current terms never become verified via a previous search response", async () => {
  const f = fixture();
  f.globalSearchOnly();
  const [card] = (await search(f)).products;
  const ref = card.variants[0].offer_ref;
  const v = f.products[0].variants[0];
  delete v.availability;
  let result = await details(f, ref);
  assert.equal(result.status, "unverified");
  assert.equal(result.availability, "unknown");
  v.availability = { available: true };
  delete v.price;
  result = await details(f, ref);
  assert.equal(result.unit_price, null);
  assert.equal(result.status, "unverified");
  v.price = { amount: 1500, currency: "USD" };
  result = await details(f, ref, 1, "GB");
  assert.equal(f.calls.at(-1).catalog.context.address_country, "GB");
  assert.equal(f.calls.at(-1).catalog.context.currency, "GBP");
  assert.equal(result.unit_price, null);
  assert.equal(result.status, "unverified");
});

test("native and URL anchors bind Global Catalog lookups to the expected product and seller", async () => {
  const f = fixture();
  const variants = f.products[0].variants;
  assert.equal((await f.api.anchor(f.row, host, market, buyer)).length, 2);
  variants[0].seller_product_id = "gid://shopify/Product/111";
  assert.deepEqual((await f.api.anchor(f.row, host, market, buyer)).map(o => o.title), ["04 PLUM"]);
  variants[1].seller = { domain: "different.myshopify.com", url: "https://different.example" };
  assert.deepEqual(await f.api.anchor(f.row, host, market, buyer), []);
  f.row.shopify_product_gid = null;
  variants[0].seller_product_id = productGid;
  variants[0].inputs = [{ id: page, match: "exact" }];
  assert.deepEqual((await f.api.anchor(f.row, host, market, buyer)).map(o => o.title), ["02 HONEY"]);
  assert.deepEqual(f.calls.at(-1).catalog.ids, [page]);
  variants[0].inputs = [{ id: "https://other.example/products/another", match: "exact" }];
  assert.deepEqual(await f.api.anchor(f.row, host, market, buyer), []);
});

test("a Shopify offer must remain in the same product group, belong to the caller's allowed seller, and require a buyer", async () => {
  const f = fixture();
  f.globalSearchOnly();
  await assert.rejects(f.catalog.search_products({ query: "oil", market }, {}));
  const [card] = (await search(f)).products;
  const ref = card.variants[0].offer_ref;
  const args = { offer_ref: ref, market, quantity: 1 };
  await assert.rejects(f.catalog.get_live_offer(args, {}));
  await assert.rejects(f.catalog.get_live_offer(args, { ...buyer, allowMerchant: shop => shop !== host }));
  f.products[0].id = "gid://shopify/p/other";
  await assert.rejects(details(f, ref), { code: "OFFER_UNAVAILABLE" });
  f.products[0].id = universalGid;
  f.products[0].variants[0].seller = { domain: "other.myshopify.com", url: "https://other.example" };
  await assert.rejects(details(f, ref), { code: "OFFER_UNAVAILABLE" });
});

test("a Pivota indexed offer can be refreshed by the same seller and variant while retaining its discovery-only checkout", async () => {
  const f = fixture();
  const found = await search(f);
  const card = found.products.find(p => p.product_id === f.row.product_id);
  assert.ok(card);
  const selected = card.variants.find(v => v.title === "02 HONEY");
  const compared = await f.catalog.compare_offers({
    product_id: card.product_id, merchant_id: card.merchant_id, market, variant_ref: selected.variant_ref,
  }, buyer);
  valid("compare_offers", compared);
  assert.equal(compared.offers.length, 1);
  assert.equal(compared.offers[0].variant_ref, selected.variant_ref);
  assert.equal(compared.offers[0].unit_price.amount_minor, 1500);
  const verified = await details(f, selected.offer_ref);
  valid("get_live_offer", verified);
  assert.equal(verified.status, "live_verified");
  assert.equal(verified.provenance, "shopify_global_catalog");
  assert.equal(verified.quantity_verified, false);
  assert.equal(verified.checkout_path, "discovery_only");
  await assert.rejects(f.catalog.resolveForCheckout({ offer_ref: selected.offer_ref, market, quantity: 1 }, buyer));
});

test("a single featured shade returned for a PDP is only a choice until the buyer selects it", async () => {
  const f = fixture();
  f.row.shopify_product_gid = null;
  f.row.variants = [];
  f.products[0].variants.splice(1);
  f.products[0].variants[0].inputs = [{ id: page, match: "featured" }];
  const card = (await search(f)).products.find(p => p.product_id === f.row.product_id);
  const result = await details(f, card.offer_ref);
  assert.equal(result.status, "variant_required");
  assert.equal(result.variant_ref, null);
  assert.deepEqual(result.variants.map(v => v.title), ["02 HONEY"]);
  assert.equal(result.unit_price, null);
});

test("a nonfeatured shade returned from search can be compared by exact variant, even when Shopify's product view only features another shade", async () => {
  const f = fixture();
  f.globalSearchOnly();
  f.returnFeaturedProduct();
  const [card] = (await search(f)).products;
  const peach = card.variants.find(v => v.title === "04 PLUM");
  assert.ok(peach);
  const comparison = await f.catalog.compare_offers({
    product_id: card.product_id, merchant_id: card.merchant_id, variant_ref: peach.variant_ref, market,
  }, buyer);
  valid("compare_offers", comparison);
  assert.deepEqual(comparison.offers.map(v => [v.variant_ref, v.title]), [[peach.variant_ref, peach.title]]);
  assert.ok(f.calls.some(c => c.name === "lookup_catalog" && c.catalog.ids.includes(asGid(shades[1][0]))));
});

test("a product-level live read of an indexed listing keeps its own variant refs, so a chosen shade can still reach checkout", async () => {
  const f = fixture();
  const card = (await search(f)).products.find(p => p.product_id === f.row.product_id);
  assert.ok(card.offer_ref.startsWith("of1_"));
  const result = await details(f, card.offer_ref);
  valid("get_live_offer", result);
  assert.equal(result.status, "variant_required");
  assert.equal(result.variants.length, shades.length);
  for (const v of result.variants) {
    assert.ok(v.offer_ref.startsWith("of1_"), v.offer_ref);
    assert.deepEqual(card.variants.map(c => c.variant_ref).includes(v.variant_ref), true);
  }
  // Shopify's observation still refines each choice.
  assert.deepEqual(result.variants.map(v => v.title).sort(), shades.map(([, title]) => title).sort());
});
