import assert from "node:assert/strict";
import test from "node:test";
import { matchCatalogProducts } from "../src/federatedCatalogMatch.js";
import { createHostShopifyCatalogClient } from "../src/hostShopifyCatalogClient.js";

const host = "shop.example.com";
const page = "https://" + host + "/products/liquid-blush";
const seller = { domain: "shop-only.myshopify.com", url: "https://" + host, id: "gid://shopify/Shop/18", name: "Shop" };
const id = n => "gid://shopify/ProductVariant/" + n;
const attribution = "shclid=A_9-~&shcgid=x-1";
const option = (n, title) => ({
  id: id(n), source_id: id(n) + "?" + attribution, title, seller,
  seller_product_id: "gid://shopify/Product/15", handle: "liquid-blush",
  url: page + "?variant=" + n + "&" + attribution,
  options: [{ name: "Shade", label: title }], price: { amount: 1199, currency: "USD" },
  availability: { available: false },
});
const fig = option(1234, "#01 Fig");
const red = option(1235, "#02 Red");
const product = {
  id: "gid://shopify/p/abc", title: "Liquid Blush Serum", brand: "Example", variants: [red, fig],
  options: [{ name: "Shade", values: [{ label: "#02 Red" }, { label: "#01 Fig" }] }],
};
const args = { query: "Example Liquid Blush Serum #01 Fig", source: "shopify_global_catalog", market: "US", currency: "USD" };
const matches = (row = product, changes = {}) => matchCatalogProducts([row], { ...args, ...changes });
const badVariant = changes => matches({ ...product, variants: [{ ...fig, ...changes }] });

test("same-variant shade and brand match preserves raw attribution and full policy aliases", async () => {
  const client = createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example/profile",
    fetchImpl: async () => Response.json({ result: { structuredContent: { ucp: { status: "success" },
      products: [{ ...product, variant_count: 2, variants: product.variants.map(v => ({ ...v, id: v.source_id })) }] } } }) });
  const rows = await client.search({ ...args, strictDiscovery: true });
  const [result] = matchCatalogProducts(rows, args);
  assert.deepEqual(result.domains, [host, seller.domain]);
  assert.deepEqual(result.brands, ["Example", "Shop"]);
  const { item } = result;
  assert.equal(item.product_url, fig.url);
  assert.equal(item.brand, "Example");
  assert.equal(item.merchant_domain, host);
  assert.equal(item.catalog_variants.length, 1);
  assert.equal(item.catalog_variants[0].shopify_variant_id, fig.source_id);
  assert.equal(item.shcgid, "x-1");
  assert.equal(item.shclid, "A_9-~");
  assert.equal(item.catalog_available, false);
  assert.equal(item.price_is_informational, true);
  assert.deepEqual(item.catalog_list_price, { amount_minor: 1199, currency: "USD" });
  for (const row of [item, ...item.catalog_variants]) {
    for (const key of ["price", "variant_id", "product_id", "id", "merchant_id", "buyable", "checkout_url",
      "expected_unit_price_minor", "can_start_purchase", "price_as_of"]) assert(!Object.hasOwn(row, key));
  }
});

test("multiple options preserve per-option URLs without inventing a selection", () => {
  const [row] = matches(product, { query: "Liquid Blush Serum" });
  assert.equal(row.item.catalog_list_price, null);
  assert.equal(row.item.catalog_available, null);
  assert.equal(row.item.product_url, undefined);
  assert.deepEqual(row.item.catalog_variants.map(v => v.product_url), [red.url, fig.url]);
  assert.equal(row.item.shclid, undefined);
});

test("all terms must bind to the same variant and preserve exact codes, decimals and ratios", () => {
  for (const query of ["Liquid Blush #01 Red", "Liquid Blush #1 Fig", "Liquid Blush #010 Fig",
    "Liquid Blush Crimson", "Liquid Blush without Red", "Liquid Blush -Red", "Lipstick #01 Fig"]) {
    assert.deepEqual(matches(product, { query }), [], query);
  }
  const models = { ...product, title: "Aviator Miniature", variants: [option(301, "1/24 32 piece"), option(302, "1/32")] };
  const [m] = matches(models, { query: "Aviator 1 / 32" });
  assert.deepEqual(m.item.catalog_variants.map(v => v.title), ["1/32"]);
  assert.deepEqual(matches({ ...models, variants: [option(303, "1.2 oz")] }, { query: "Aviator 1 oz" }), []);
  assert.deepEqual(matches(product, { query: "Liquid #01 Fig", brand: "Shop" }), []);
  assert.deepEqual(matches({ ...product, brand: undefined }, { query: "Liquid Blush Serum", brand: "Example" }), []);
});

test("no conflicting seller, URL or variant identity can supply a link", () => {
  for (const changes of [
    { id: "gid://shopify/p/1234" }, { id: id("01234") }, { source_id: red.source_id },
    { handle: "another" }, { price: { amount: 12.99, currency: "USD" } },
    { price: { amount: 1199, currency: "CAD" } }, { availability: { available: "true" } },
    { seller: { ...seller, domain: "other.example.com" } },
    { seller: { ...seller, url: "https://other.example.com" } },
    { seller: { ...seller, domain: host, url: "http://" + host } },
    { seller: { ...seller, domain: host, url: "https://" + host + ":443" } },
    { seller: { ...seller, id: undefined } },
    { url: "https://shop.example.com.example.org/products/liquid-blush?variant=1234" },
    { url: "https://shop.example.com@other.invalid/products/liquid-blush" },
    { url: "https://shop.example.com:443/products/liquid-blush" },
    { url: "https://shop.example.com/checkout" },
    { url: "https://shop.example.com/checkout/../products/liquid-blush" },
    ...["?variant=1235", "?variant=1234&variant=1234", "?variant=01234", "?selling_plan=99", "?redirect=somewhere",
      "?shcgid=x-1", "?shcgid=other&shclid=A_9-~", "?shcgid=x-1&shclid=mismatch",
      "?shcgid=x-1&shclid=A_9-~&shcgid=x-1", "?%76ariant=1234", "#foo"].map(q => ({ url: page + q })),
  ]) assert.deepEqual(badVariant(changes), [], JSON.stringify(changes));
  assert.deepEqual(matches(product, { sellerHost: seller.domain }), []);
  assert.deepEqual(matches(product, { sellerHost: "other.example.com" }), []);
  assert.deepEqual(matches(product, { market: "CA" }), []);
  assert.deepEqual(matches(product, { source: "shopify_storefront" }), []);
});

test("identify by PDP and seller, isolate UPID siblings, reject conflicting variant owners", () => {
  const second = { ...red, handle: "another", url: "https://" + host + "/products/another?variant=1235", seller_product_id: "gid://shopify/Product/16" };
  const two = { ...product, variants: [fig, second] };
  const rows = matches(two, { query: "Liquid Blush Serum" });
  assert.deepEqual(rows.map(r => r.item.catalog_variants.length), [1, 1]);
  assert.deepEqual(matches({ ...two, variants: [fig, { ...fig, price: { amount: 10, currency: "USD" } }] }), []);
  const both = { ...product, variants: [fig, { ...red, seller_product_id: second.seller_product_id }] };
  assert.deepEqual(matches(both, { query: "Liquid Blush Serum" }), []);
});

function clientWith(raw) {
  return createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example.com/profile",
    fetchImpl: async () => Response.json({ result: { structuredContent: { ucp: { status: "success" },
      products: [{ ...product, variants: [raw] }] } } }),
  });
}
test("opt-in raw validation sees a seller value that the compatibility projection would erase", async () => {
  const client = clientWith({ ...fig, id: fig.source_id, seller: { domain: host, url: "http://other.example.org" } });
  const compatibility = await client.search(args);
  assert.equal(compatibility.length, 1);
  assert.equal(compatibility[0].variants[0].seller.url, undefined);
  await assert.rejects(client.search({ ...args, strictDiscovery: true }), { code: "SHOPIFY_CATALOG_UNAVAILABLE" });
  const clean = await clientWith({ ...fig, id: fig.source_id }).search({ ...args, strictDiscovery: true });
  const [row] = matchCatalogProducts(clean, args);
  assert.equal(row.item.catalog_variants[0].shopify_variant_id, fig.source_id);
});

test("unbranded Global listings keep an unknown-brand policy sentinel and exact variation", () => {
  const row = { ...product, brand: undefined, variants: [red, { ...fig, title: "Liquid Blush Serum" }] };
  const [match] = matches(row, { query: "Shop Liquid Blush Serum #01 Fig" });
  assert.deepEqual(match.brands, [null, "Shop"]);
  assert.deepEqual(match.domains, [host, seller.domain]);
  assert.equal(match.item.brand, null);
  assert.equal(match.item.catalog_variants.length, 1);
  assert.equal(match.item.catalog_variants[0].title, "#01 Fig");
  assert.equal(match.item.catalog_variants[0].shopify_variant_id, fig.source_id);
  assert.deepEqual(matches(row, { query: "Liquid Blush Serum", brand: "Shop" }), []);
  assert.deepEqual(matches({ ...row, id: fig.seller_product_id }, {
    query: "Liquid Blush Serum", sellerHost: host, source: "shopify_storefront",
  }), []);
});

test("a variant title cannot override the selected shade, size or scale", () => {
  assert.deepEqual(badVariant({ options: red.options }), []);
  const wrong = { ...product, variants: [{ ...red, title: "#01 Fig" }] };
  assert.deepEqual(matches(wrong, { query: "Liquid Blush Fig" }), []);
  const scale = { ...product, title: "Model 1/32", variants: [option(400, "12 pack")] };
  assert.equal(matches(scale, { query: "Model 1/32 12 pack" }).length, 1);
  const other = { ...scale, variants: [option(401, "1/24 12 pack")] };
  assert.deepEqual(matches(other, { query: "Model 1/32" }), []);
});

test("identical merchant titles stay separate, with an exact handle breaking the tie", () => {
  function listing(n, handle) {
    const productId = "gid://shopify/Product/" + n;
    return { ...product, title: "Root Beer", id: productId, variants: [{
      ...option(n, "12 Pack"), handle, seller: { ...seller, domain: host },
      url: "https://" + host + "/products/" + handle, seller_product_id: productId,
    }] };
  }
  const plus = listing(412, "root-beer-extra-fiber");
  const exact = listing(413, "root-beer");
  const opts = { ...args, query: "Root Beer", source: "shopify_storefront", sellerHost: host };
  const rows = matchCatalogProducts([plus, exact], opts);
  assert.deepEqual(rows.map(r => r.item.product_url), [exact.variants[0].url, plus.variants[0].url]);
});

test("store and global results require the same complete coded shade on one variant", t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const original = process.env[flag];
  t.after(() => { if (original == null) delete process.env[flag]; else process.env[flag] = original; });
  process.env[flag] = "1";
  const pick = (n, ...pairs) => ({ ...option(n, "presentation"), options: pairs.map(([name, label]) => ({ name, label })) });
  const variants = [
    pick(700, ["Shade", "#02 Rose"]), pick(701, ["Color", "Rose Gold"], ["Number", "02"]),
    pick(702, ["Color", "Rose Gold"], ["Number", "03"]), pick(703, ["Shade", "Rose Gold #02"]),
    pick(704, ["Shade", "#02 Rose Gold"], ["Type", "Refill"]),
    pick(705, ["Color", "Rose"], ["Size", "Gold"]), pick(706, ["Color", "Peach"]),
  ];
  for (const source of ["shopify_storefront", "shopify_global_catalog"]) {
    for (const title of ["Liquid Blush Serum", "Liquid Blush Serum #02 Rose Gold"]) {
      const rows = matches({ ...product, id: fig.seller_product_id, title, variants },
        { source, sellerHost: host, query: "Example Liquid Blush Serum #02 Rose Gold" });
      assert.deepEqual(rows[0]?.item.catalog_variants.map(v => v.shopify_variant_id.split("?")[0]), [id(701), id(703)]);
    }
    assert.equal(matches({ ...product, id: fig.seller_product_id },
      { source, sellerHost: host, query: "Liquid Blush #01 Fig" })[0]?.item.catalog_variants[0].title, "#01 Fig");
    const refill = matches({ ...product, id: fig.seller_product_id, variants: [pick(711, ["Style", "Refill"])] },
      { source, sellerHost: host, query: "Liquid Blush Serum" });
    assert.equal(refill[0].item.related_format, true);
    assert.deepEqual(matches({ ...product, id: fig.seller_product_id, variants: [pick(710, ["Shade", "#02 Rose Gold"])] },
      { source, sellerHost: host, query: "Liquid Blush Serum #02 Rose" }), []);
  }
});

test("pack-only results remain related, lower ranked and distinct from standard options on both sources", t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const previous = process.env[flag];
  t.after(() => { if (previous == null) delete process.env[flag]; else process.env[flag] = previous; });
  process.env[flag] = "1";
  for (const source of ["shopify_storefront", "shopify_global_catalog"]) {
    for (const [query, format] of [["Battery", "4 Pack"], ["Crew Socks", "3-Pack"], ["Dining Chair", "Set of 2"],
      ["Face Serum", "Refill"], ["Body Wash", "Deluxe Sample"], ["Lipstick #02 Fig", "#02 Fig (Refill)"]]) {
      const make = (n, label) => {
        const handle = "item-" + n;
        const productId = "gid://shopify/Product/" + n;
        return { id: productId, title: query, brand: "Example", variants: [{
          ...option(n, label), handle, seller_product_id: productId, options: [],
          url: "https://" + host + "/products/" + handle + "?variant=" + n,
        }] };
      };
      const related = make(801, format), regular = make(802, "Default Title");
      const opts = { ...args, query, source, sellerHost: host };
      const results = matchCatalogProducts([related, regular], opts);
      assert.ok(results.every(r => !r.item.product_url));
      assert.deepEqual(results.map(r => r.item.catalog_variants[0].product_url), [regular.variants[0].url, related.variants[0].url], query);
      assert.equal(results[1].item.related_format, true);
      assert.equal(results[0].item.related_format, undefined);
      for (const single of ["1 Pack", "Pack of 1", "Set of 1"]) {
        const row = matchCatalogProducts([make(803, single)], opts);
        assert.equal(row.length, 1);
        assert.equal(row[0].item.related_format, undefined);
      }
    }
  }
});
