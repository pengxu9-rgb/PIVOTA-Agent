import assert from "node:assert/strict";
import test from "node:test";
import { createHostShopifyCatalogClient } from "../src/hostShopifyCatalogClient.js";
import { CATALOG_ENDPOINT, TOKEN_ENDPOINT } from "../src/shopifyCatalogAttribution.js";

const profileUrl = "https://agent.example.org/.well-known/ucp-agent";
const context = { market: "US", currency: "USD" };
const shop = "shop.example.org";
const productGid = "gid://shopify/p/sku";
const sellerProduct = "gid://shopify/Product/304";
const variantId = "gid://shopify/ProductVariant/42";
const pdp = "https://" + shop + "/products/lip-oil";
const variant = {
  id: variantId, handle: "lip-oil", url: pdp, title: "Lip oil",
  seller: { domain: "some-shop.myshopify.com", url: "https://" + shop, id: "gid://shopify/Shop/1" },
  seller_product_id: sellerProduct, price: { currency: "USD", amount: 1500 },
  availability: { available: false }, options: [{ name: "Shade", label: "Peach" }],
};
const product = { id: productGid, title: "Lip oil", variants: [variant] };
const ok = (contents) => ({ result: { structuredContent: { ucp: { status: "success" }, ...contents } } });
const response = body => ({ status: 200, json: async () => body });
function fixture(reply, env = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, init, body });
    return reply(url, body, init);
  };
  return { requests, client: createHostShopifyCatalogClient({ env, fetchImpl, profileUrl }) };
}

test("localized search sends only the Shopify tool call and surfaces seller-specific data", async () => {
  const { requests, client } = fixture(() => response(ok({ products: [product] })));
  const results = await client.search({ query: "lip oil", limit: 2, sellerHost: shop, ...context });
  const v = results[0].variants[0];
  assert.equal(v.id, variantId);
  assert.equal(v.seller_product_id, sellerProduct);
  assert.equal(v.seller.domain, variant.seller.domain);
  assert.equal(v.seller.url, variant.seller.url);
  assert.deepEqual(v.price, variant.price);
  assert.deepEqual(v.availability, { available: false });
  assert.deepEqual(v.options, variant.options);
  assert.equal(requests.length, 1);
  const [{ url, init, body }] = requests;
  assert.equal(url, CATALOG_ENDPOINT);
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.headers.authorization, undefined);
  assert.deepEqual(body.params, { name: "search_catalog", arguments: {
    meta: { "ucp-agent": { profile: profileUrl } },
    catalog: { query: "lip oil", pagination: { limit: 2 }, filters: { shops: [shop], ships_to: { country: "US" } },
      context: { address_country: "US", currency: "USD" } },
  } });
});

test("exact reads verify native identifiers, include unavailable variants and preserve only explicit fields", async () => {
  const sibling = { ...variant, id: "gid://shopify/ProductVariant/41" };
  const item = { ...variant, id: variantId + "?shcgid=123&shclid=456", price: { currency: "CAD", amount: 1500 },
    availability: { available: "false" }, inputs: [{ id: pdp, match: "featured" }],
    checkout_url: "https://shop.example.org/checkout/session", debug: "unexpected" };
  const { requests, client } = fixture((url, body) => {
    const p = { ...product, variants: [sibling, item] };
    return response(ok(body.params.name === "get_product" ? { product: p } : { products: [p] }));
  });
  const exact = await client.getProduct({ id: variantId, ...context });
  assert.deepEqual(exact.variants.map(v => v.id), [variantId]);
  const v = exact.variants[0];
  assert.equal(v.price, undefined);
  assert.equal(v.availability, undefined);
  assert.equal(v.checkout_url, undefined);
  assert.equal(v.debug, undefined);
  assert.equal(await client.getProduct({ id: "gid://shopify/ProductVariant/4", ...context }), null);
  assert.equal(await client.getProduct({ id: "gid://shopify/p/other", ...context }), null);
  const resolved = await client.lookup({ ids: [pdp + "?utm_source=somewhere"], sellerHost: shop, ...context });
  assert.deepEqual(resolved[0].variants[1].inputs, [{ id: pdp, match: "featured" }]);
  assert.equal(requests.at(-1).body.params.arguments.catalog.filters.available, false);
  assert.deepEqual(requests.at(-1).body.params.arguments.catalog.ids, [pdp]);
  assert.deepEqual(requests[0].body.params.arguments.catalog.id, variantId);
});

test("trusted merchant PDPs are identifiers only and cannot select a remote endpoint", async () => {
  const { requests, client } = fixture(() => response(ok({ products: [product] })));
  for (const id of [pdp, "http://" + shop + "/products/lip", "https://evil.example.org/products/lip"]) {
    assert.throws(() => client.lookup({ ids: [id], ...context }), { code: "INVALID_ARGUMENTS" });
  }
  for (const id of ["https://user@" + shop + "/products/lip","https://unrelated.example.org/products/lip",pdp + "?variant=bad"]) {
    assert.throws(() => client.lookup({ ids: [id], sellerHost: shop, ...context }), { code: "INVALID_ARGUMENTS" });
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(await client.lookup({ ids: [variantId], sellerHost: "other.example.org", ...context }), []);
  assert.equal(requests[0].url, CATALOG_ENDPOINT);
});

test("upstream failures return sanitized messages and explicit not-found is distinguishable", async () => {
  for (const body of [
    { error: { code: -1, message: "sensitive value" } },
    ok({ products: [product], messages: [{ type: "error", code: "inactive", content: "sensitive value" }] }),
    { result: { structuredContent: { ucp: { status: "error" }, messages: [{code: "unauthorized", content: "sensitive value"}] } } },
    { result: { structuredContent: { products: [product] } } },
  ]) {
    const { client } = fixture(() => response(body));
    await assert.rejects(client.getProduct({ id: variantId, ...context }), error =>
      error.code.startsWith("SHOPIFY_CATALOG_") && !error.message.includes("sensitive value"));
  }
  const { client } = fixture(() => response({ result: { structuredContent: { ucp: { status: "error" },
    messages: [{ code: "not_found" }] } } }));
  assert.equal(await client.getProduct({ id: variantId, ...context }), null);
});

test("uses the shared app-token exchange when configured, invalidates a refused token and honors rate limits", async () => {
  const env = { SHOPIFY_CATALOG_CLIENT_ID: "test", SHOPIFY_CATALOG_CLIENT_SECRET: "fixture" };
  let exchanges = 0;
  let status = 200;
  const { requests, client } = fixture((url, body, init) => {
    if (url === TOKEN_ENDPOINT) {
      assert.equal(init.redirect, "error");
      assert.equal(body.client_secret, env.SHOPIFY_CATALOG_CLIENT_SECRET);
      return response({ access_token: "unit-test-" + ++exchanges });
    }
    assert.equal(url, CATALOG_ENDPOINT);
    assert.equal(init.headers.authorization, "Bearer unit-test-" + exchanges);
    return status === 200 ? response(ok({ products: [] })) : { status, headers: new Headers({ "retry-after": "2" }) };
  }, env);
  const search = () => client.search({ query: "lip balm", ...context });
  await search(); await search();
  assert.equal(exchanges, 1);
  status = 403;
  await assert.rejects(search(), { code: "SHOPIFY_CATALOG_UNAUTHORIZED" });
  status = 429;
  await assert.rejects(search(), { code: "SHOPIFY_CATALOG_RATE_LIMITED" });
  assert.equal(exchanges, 2);
  const count = requests.length;
  await assert.rejects(search(), { code: "SHOPIFY_CATALOG_RATE_LIMITED" });
  assert.equal(requests.length, count);
});

test("lookup_catalog is sent at most 10 ids per call; larger sets are read in batches and merged per product", async () => {
  const ids = Array.from({ length: 23 }, (_, i) => "gid://shopify/ProductVariant/" + (100 + i));
  const { requests, client } = fixture((url, body) => {
    const asked = body.params.arguments.catalog.ids;
    return response(ok({ products: [{ ...product, variants: asked.map(id => ({ ...variant, id })) }], messages: [] }));
  });
  const [merged, ...rest] = await client.lookup({ ids, sellerHost: shop, ...context });
  assert.deepEqual(requests.map(r => r.body.params.arguments.catalog.ids.length), [10, 10, 3]);
  assert.equal(rest.length, 0);
  assert.deepEqual(merged.variants.map(v => v.id), ids);
});

test("catalog calls carry Pivota's catalog User-Agent, and a Retry-After is honoured for at most 5 minutes", async () => {
  let t = 1_000_000;
  let status = 429;
  const requests = [];
  const client = createHostShopifyCatalogClient({ env: {}, profileUrl, now: () => t, async fetchImpl(url, init) {
    requests.push(init);
    return status === 200 ? response(ok({ products: [] })) : { status, headers: new Headers({ "retry-after": "86400" }) };
  } });
  const search = () => client.search({ query: "lip balm", ...context });
  await assert.rejects(search(), { code: "SHOPIFY_CATALOG_RATE_LIMITED" });
  assert.match(requests[0].headers["user-agent"], /^Pivota-UCP-BuyerAgent\//);
  t += 4 * 60 * 1000;
  await assert.rejects(search(), { code: "SHOPIFY_CATALOG_RATE_LIMITED" });
  assert.equal(requests.length, 1);
  t += 61 * 1000;
  status = 200;
  assert.deepEqual(await search(), []);
  assert.equal(requests.length, 2);
});
