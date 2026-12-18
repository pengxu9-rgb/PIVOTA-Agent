// The lean search answer for listed agents (mcp-server/src/recallServeDoor.js). Every surface and log is a fake; the
// live marks are the ones the served-page price overlay (src/services/liveMerchantSearchPrice.js) writes on a card.
// Nothing leaves the process.

import { test } from "node:test";
import assert from "node:assert/strict";

import { CONTRACT, recallServeSurface } from "../src/recallServeDoor.js";

const AGENT = "agent_0123456789abcdef";
const OTHER = "agent_fedcba9876543210";
const ENV = { RECALL_SERVE_AGENT_IDS: `${AGENT}, not-an-id` };
const ctx = (agent_id = AGENT, extra = {}) => () => ({ auth_mode: "api_key", agent_id, ...extra });

function card(i, extra = {}) {
  return {
    product_id: `p${i}`, merchant_id: `m${i}`, title: `Item ${i}`, price: 10 + i, currency: "USD",
    destination_url: `https://shop${i}.com/products/item-${i}?variant=${100 + i}`, image_url: `https://cdn.shop${i}.com/${i}.jpg`,
    ...extra,
  };
}

function innerSurface(answer, calls = []) {
  return {
    tools: [{ name: "search_catalog" }, { name: "get_offers" }],
    name: "inner",
    async callTool(name, args) {
      calls.push({ name, args });
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(name, args) : answer;
    },
  };
}

function logger() {
  const lines = [];
  return { lines, info: (obj) => lines.push(obj) };
}

test("unlisted agents, other tools, synthetic and degraded calls get the inner answer as it is", async () => {
  const answer = { status: "success", products: [card(1)] };
  const inner = innerSurface(answer);
  for (const opts of [
    { invokeContext: ctx(OTHER) },
    { invokeContext: ctx(AGENT, { auth_degraded: true }) },
    { invokeContext: ctx(AGENT), isSynthetic: () => true },
    { invokeContext: () => ({ auth_mode: "oauth", agent_id: AGENT }) },
  ]) {
    const view = recallServeSurface(inner, { env: ENV, ...opts });
    assert.equal(await view.callTool("search_catalog", { query: "tee", market: "US" }), answer);
  }
  const view = recallServeSurface(inner, { env: ENV, invokeContext: ctx() });
  assert.equal(await view.callTool("get_offers", { product_id: "p1" }), answer);
  const off = recallServeSurface(inner, { env: {}, invokeContext: ctx() });
  assert.equal(await off.callTool("search_catalog", { query: "tee" }), answer);
  assert.equal(view.tools, inner.tools);
  assert.equal(view.name, "inner");
  assert.ok(Object.isFrozen(view));
});

const LIVE = "2026-12-18T15:00:00.000Z";

test("listed agent: lean v1, live-verified first with the live price, the rest link-only with no price", async () => {
  const products = [
    card(1, { price_source: "catalog_offer" }),
    card(2, { price: 11.5, price_source: "live", price_as_of: LIVE }),
    card(3, { price: 13, price_source: "merchant_live", price_as_of: LIVE,
      live_read: { status: "verified", variant_in_stock: false } }),
    card(4, { price: 0 }),
    card(5, { price: 9, price_source: "cache", price_as_of: LIVE }),
    card(6, { price: 8, price_source: "stored", price_as_of: LIVE }),
  ];
  const inner = innerSurface({ status: "success", products, has_more: true, [ "shopify_catalog_results" ]: [
    { source: "shopify_global_catalog", title: "Cat", merchant_domain: "cat.com", product_url: "https://cat.com/products/x",
      catalog_list_price: { amount: 5 }, price_is_informational: true },
    { source: "shopify_global_catalog", title: "Dup", product_url: "https://shop1.com/products/item-1" },
  ] });
  const log = logger();
  const view = recallServeSurface(inner, { env: ENV, invokeContext: ctx(), log, newTraceId: () => "trace-1" });
  const out = await view.callTool("search_catalog", { query: "secret tee", market: "us" });

  assert.equal(out.contract, CONTRACT);
  assert.equal(out.trace_id, "trace-1");
  assert.equal(out.market, "US");
  assert.equal(out.has_more, true);
  assert.deepEqual(out.results.map((r) => [r.rank, r.title, r.buy_status, r.check]), [
    [1, "Item 2", "buyable", "live_verified"],
    [2, "Item 5", "buyable", "live_recent"],
    [3, "Item 1", "link_only", "not_checked"],
    [4, "Item 4", "link_only", "not_checked"],
    [5, "Item 6", "link_only", "not_checked"],
    [6, "Cat", "link_only", "not_checked"],
    [7, "Item 3", "link_only", "live_verified"],
  ]);
  const [buyable, recent, stored, unpriced, storedToken, cat, oos] = out.results;
  assert.deepEqual(buyable.price, { amount: 11.5, currency: "USD" });
  assert.equal(buyable.price_as_of, LIVE);
  assert.equal(buyable.availability, "in_stock");
  assert.equal(buyable.product_id, "p2");
  assert.deepEqual(recent.price, { amount: 9, currency: "USD" });
  assert.equal(stored.price, null, "a stored price is never shown");
  assert.deepEqual(stored.reasons, ["no_live_price"]);
  assert.deepEqual(unpriced.reasons, ["no_live_price"]);
  assert.equal(storedToken.price, null, "the list contract's `stored` token is not a live price");
  assert.equal(cat.source, "shopify_global_catalog");
  assert.equal(cat.price, null);
  assert.deepEqual(cat.reasons, ["shopify_catalog_terms_pending"]);
  assert.ok(!("catalog_list_price" in cat));
  assert.equal(oos.availability, "out_of_stock");
  assert.deepEqual(oos.reasons, ["out_of_stock"]);
  assert.deepEqual(out.counts, { total: 7, buyable: 2, link_only: 5 });
  // The catalog duplicate of shop1's page was merged into the own-index row.
  assert.equal(out.results.filter((r) => (r.product_url || "").includes("shop1.com")).length, 1);

  assert.equal(log.lines.length, 1);
  const line = JSON.stringify(log.lines[0]);
  assert.equal(log.lines[0].event, "recall_serve");
  assert.equal(log.lines[0].trace_id, "trace-1");
  assert.deepEqual(log.lines[0].checks, { live_verified: 2, live_recent: 1, not_checked: 4 });
  for (const secret of ["secret", "shop1.com", "Item 2", "11.5", "p2"]) assert.ok(!line.includes(secret), secret);
});

test("this view makes no live read of its own: a card the overlay did not mark stays a link", async () => {
  const products = Array.from({ length: 13 }, (_, i) => card(i, i < 10 ? { price_source: "merchant_live", price_as_of: LIVE } : {}));
  const view = recallServeSurface(innerSurface({ products }), { env: ENV, invokeContext: ctx() });
  const out = await view.callTool("search_catalog", { query: "q", market: "US" });
  assert.equal(out.counts.buyable, 10);
  assert.deepEqual(out.results.at(-1).reasons, ["no_live_price"]);
});

test("no market stated: nothing is buyable, even a card the overlay marked", async () => {
  const view = recallServeSurface(innerSurface({ products: [card(1, { price_source: "merchant_live", price_as_of: LIVE })] }), {
    env: ENV, invokeContext: ctx(),
  });
  const out = await view.callTool("search_catalog", { query: "q" });
  assert.deepEqual(out.results[0].reasons, ["market_not_stated"]);
  assert.equal(out.results[0].price, null);
  assert.equal(out.counts.buyable, 0);
});

test("a live mark with no usable amount or currency is not buyable", async () => {
  const products = [card(1, { price: 0, price_source: "merchant_live" }), card(2, { currency: "", price_source: "merchant_live" })];
  const view = recallServeSurface(innerSurface({ products }), { env: ENV, invokeContext: ctx() });
  const out = await view.callTool("search_catalog", { query: "q", market: "US" });
  assert.deepEqual(out.results.map((r) => [r.buy_status, r.price]), [["link_only", null], ["link_only", null]]);
});

test("an inner answer that is not a list, or an inner failure, comes back untouched", async () => {
  const notList = { status: "error", error: { code: "X" } };
  const view = recallServeSurface(innerSurface(notList), { env: ENV, invokeContext: ctx() });
  assert.equal(await view.callTool("search_catalog", { query: "q", market: "US" }), notList);

  const err = new Error("inner broke");
  const failing = recallServeSurface(innerSurface(err), { env: ENV, invokeContext: ctx() });
  await assert.rejects(failing.callTool("search_catalog", { query: "q" }), (e) => e === err);
});

test("an extra stored source joins as link-only and never as buyable", async () => {
  const feed = { name: "shoplazza_feed", kind: "stored", search: async () => [{ title: "Feed", product_url: "https://f.com/products/a", price: 9 }] };
  const view = recallServeSurface(innerSurface({ products: [] }), { env: ENV, invokeContext: ctx(), extraSources: [feed] });
  const out = await view.callTool("search_catalog", { query: "q", market: "US" });
  assert.deepEqual(out.results.map((r) => [r.source, r.buy_status, r.price, r.reasons[0]]), [["shoplazza_feed", "link_only", null, "not_live_checked"]]);
});
