import assert from "node:assert/strict";
import test from "node:test";
import https from "node:https";
import network from "../../src/services/ucpBuyerAgentClient.js";
import { searchStorefront } from "../src/federatedStorefront.js";
import { matchCatalogProducts } from "../src/federatedCatalogMatch.js";

const host = "www.shop.example.com";
const args = { query: "Liquid Blush #01 Fig", sellerHost: host, market: "US", currency: "USD", limit: 10 };
const headers = { "x-shopify-api-version": "2026-04", "content-type": "application/json; charset=utf-8" };
const url = "https://" + host + "/products/blush";
function body() {
  return { data: {
    localization: { country: { isoCode: "US", currency: { isoCode: "USD" } } },
    shop: { name: "Example", id: "gid://shopify/Shop/345", primaryDomain: { host } },
    products: { nodes: [{
      id: "gid://shopify/Product/123", title: "Liquid Blush", handle: "blush", onlineStoreUrl: url,
      vendor: "Acme", requiresSellingPlan: false,
      variants: { pageInfo: { hasNextPage: false }, nodes: [
        { id: "gid://shopify/ProductVariant/456", title: "#01 Fig", availableForSale: true,
          price: { amount: "11.99", currencyCode: "USD" }, selectedOptions: [{ name: "Shade", value: "#01 Fig" }] },
      ] },
    }] },
  } };
}
const read = (changed, options = {}, parameters = {}) => searchStorefront({ ...args, ...parameters },
  { fetchImpl: async () => Response.json(changed, { headers, ...options }) });
const refused = { code: "SHOPIFY_CATALOG_UNAVAILABLE" };

test("only one anonymous, fixed-query, localized and bounded read of the supplied merchant", async () => {
  const calls = [];
  const products = await searchStorefront({ ...args, buyer_id: "private", cookie: "private", agent_key: "private" },
    { fetchImpl: async (target, init) => {
      calls.push({ target, init });
      return Response.json(body(), { headers });
    } });
  assert.equal(calls.length, 1);
  const [{ target, init }] = calls;
  assert.equal(target, "https://" + host + "/api/2026-04/graphql.json");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  const request = JSON.parse(init.body);
  assert.deepEqual(request.variables, { first: 5, country: "US", q: args.query });
  assert.match(request.query, /@inContext\(country: \$country\)/);
  assert.doesNotMatch(request.query, /mutation|cart|checkout|Liquid Blush/i);
  assert.doesNotMatch(JSON.stringify(calls), /private|cookie|authorization|token/i);
  assert.equal(products[0].variants[0].price.amount, 1199);
  const [row] = matchCatalogProducts(products, { ...args, source: "shopify_storefront" });
  assert.deepEqual(row.domains, ["shop.example.com"]);
  assert.deepEqual(row.brands, ["Acme", "Example"]);
  assert.equal(row.item.product_url, url);
  assert.equal(row.item.catalog_variants[0].shopify_variant_id, "gid://shopify/ProductVariant/456");
  assert.equal(row.item.price_is_informational, true);
});

test("invalid host, sensitive query or currency conflict never reaches a merchant", async () => {
  let calls = 0;
  for (const changes of [
    ...["127.0.0.1", "127.1", "10.0.1.2", "[::1]", "abc.pivota.cc", "pivota.cc", "example.run.app",
      "shop.local", "example.nip.io", "shop.example.com@other.invalid", "shop.example.com:443", "shop.example.com/path",
      "shop.example.com?", "shop.example.com#", "shop.example.com.", "https://shop.example.com", "K.example.com",
      "shop.app", "shopify.com", "myshopify.com"].map(sellerHost => ({ sellerHost })),
    { market: "SG" }, { currency: "CAD" }, { query: "liquid blush jane@example.com" }, { query: "call 555-555-1234" },
    { query: "Serum ship to my home" }, { query: "blush verification code 123" }, { query: "store.example.com blush" },
    { query: "https://merchant.invalid/" }, { query: "x".repeat(201) }, { limit: -1 },
  ]) await assert.rejects(searchStorefront({ ...args, ...changes }, { fetchImpl: () => { calls++; } }), { code: "INVALID_ARGUMENTS" });
  assert.equal(calls, 0);
});

test("the socket's pinned lookup refuses a mixed public/private answer without visiting a store", async () => {
  let resolved;
  const fetchImpl = network.createPublicNetworkFetch((host, options, callback) => {
    resolved = host;
    assert.equal(options.all, true);
    callback(null, [{ address: "192.0.2.7", family: 4 }, { address: "127.0.0.1", family: 4 }]);
  });
  await assert.rejects(searchStorefront(args, { fetchImpl }), refused);
  assert.equal(resolved, host);
});

test("redirects, stale versions and bodies, throttling or transport errors are distinct from an empty search", async () => {
  const empty = body();
  empty.data.products.nodes = [];
  assert.deepEqual(await read(empty), []);
  for (const opts of [
    { status: 302 }, { status: 404 }, { status: 500 },
    { headers: {} }, { headers: { ...headers, "x-shopify-api-version": "2026-07" } },
    { headers: { ...headers, age: "3" } }, { headers: { ...headers, "content-encoding": "gzip" } },
    { headers: { ...headers, "content-type": "text/html" } }, { headers: { ...headers, "content-length": "888888" } },
  ]) await assert.rejects(read(body(), opts), refused);
  await assert.rejects(read({ ...body(), filler: "s".repeat(512 * 1024) }), refused);
  await assert.rejects(read(body(), { status: 429 }), { code: "SHOPIFY_CATALOG_RATE_LIMITED" });
  await assert.rejects(searchStorefront(args, { fetchImpl: async () => { throw new Error("private address"); } }),
    e => e.code === refused.code && !e.message.includes("private address"));
});

test("partial GraphQL, mismatched product identity or ambiguous variant evidence is withheld", async () => {
  for (const mutate of [
    b => { b.errors = [{ message: "invalid" }]; },
    b => { b.data.shop.primaryDomain.host = "another.example.com"; },
    b => { b.data.shop.id = "123"; },
    b => { b.data.localization.country.isoCode = "CA"; },
    b => { b.data.localization.country.currency.isoCode = "CAD"; },
    (_, p) => { p.handle = "not-blush"; }, (_, p) => { p.requiresSellingPlan = true; },
    (_, p) => { p.onlineStoreUrl = url + "?variant=wrong"; },
    (_, p) => { p.onlineStoreUrl = "https://other.example.com/products/blush"; },
    (_, p) => { p.id = "gid://shopify/ProductVariant/456"; },
    (_, p) => { p.variants.pageInfo.hasNextPage = true; },
    (_, p, v) => { p.variants.nodes.push(v); },
    (_, p, v) => { v.price.amount = "11.999"; },
    (_, p, v) => { v.price.amount = "11e2"; },
    (_, p, v) => { v.price.currencyCode = "CAD"; },
    (_, p, v) => { v.availableForSale = "true"; },
    (_, p, v) => { v.selectedOptions = Array(9).fill(v.selectedOptions[0]); },
  ]) {
    const b = body();
    const p = b.data.products.nodes[0];
    mutate(b, p, p.variants.nodes[0]);
    await assert.rejects(read(b), refused, mutate.toString());
  }
});

test("yen amounts keep their ISO exponent and reject fractional prices", async () => {
  const b = body();
  b.data.localization.country = { isoCode: "JP", currency: { isoCode: "JPY" } };
  const price = b.data.products.nodes[0].variants.nodes[0].price;
  price.currencyCode = "JPY";
  price.amount = "1900.00";
  const params = { market: "JP", currency: "JPY" };
  assert.deepEqual((await read(b, {}, params))[0].variants[0].price, { amount: 1900, currency: "JPY" });
  price.amount = "1900.1";
  await assert.rejects(read(b, {}, params), refused);
});

test("aborting a request stops the transport and suppresses late answers", async () => {
  const controller = new AbortController();
  let count = 0, observed;
  const fetchImpl = async (_, { signal }) => {
    count++;
    observed = signal;
    return new Promise(() => {});
  };
  const attempt = searchStorefront({ ...args, signal: controller.signal }, { fetchImpl });
  controller.abort();
  await assert.rejects(attempt, { name: "AbortError" });
  assert.equal(observed.aborted, true);
  await assert.rejects(searchStorefront({ ...args, signal: controller.signal }, { fetchImpl }), { name: "AbortError" });
  assert.equal(count, 1);
});

test("matching provider and PDP hosts cannot substitute for the requested merchant", async () => {
  for (const changed of ["checkout.shop.example.com", "www.new-domain.example"]) {
    const b = body();
    b.data.shop.primaryDomain.host = changed;
    b.data.products.nodes[0].onlineStoreUrl = "https://" + changed + "/products/blush";
    await assert.rejects(read(b), refused);
  }
});

test("an unconfigured merchant relay cannot fall back to a direct request", async t => {
  const env = ["MERCHANT_DOOR_RELAY", "MERCHANT_DOOR_RELAY_URL"].map(k => [k, process.env[k]]);
  t.after(() => {
    for (const [k, value] of env) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
  });
  process.env.MERCHANT_DOOR_RELAY = "on";
  delete process.env.MERCHANT_DOOR_RELAY_URL;
  const direct = t.mock.method(https, "request", () => { throw new Error("unexpected direct egress"); });
  await assert.rejects(searchStorefront(args), refused);
  assert.equal(direct.mock.callCount(), 0);
});
