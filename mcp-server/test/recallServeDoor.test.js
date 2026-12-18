// The lean search answer for listed agents (mcp-server/src/recallServeDoor.js). Every surface, live check and log is a
// fake; nothing leaves the process.

import { test } from "node:test";
import assert from "node:assert/strict";

import { CONTRACT, LIVE_CHECK_LIMIT, recallServeSurface } from "../src/recallServeDoor.js";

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

test("listed agent: lean v1, live-verified first with the live price, the rest link-only with no price", async () => {
  const products = [card(1), card(2), card(3), card(4, { price: 0 })];
  const inner = innerSurface({ status: "success", products, has_more: true, [ "shopify_catalog_results" ]: [
    { source: "shopify_global_catalog", title: "Cat", merchant_domain: "cat.com", product_url: "https://cat.com/products/x",
      catalog_list_price: { amount: 5 }, price_is_informational: true },
    { source: "shopify_global_catalog", title: "Dup", product_url: "https://shop1.com/products/item-1" },
  ] });
  const asked = [];
  const liveCheck = async (cards, c) => {
    asked.push({ n: cards.length, market: c.market });
    return new Map([
      [0, { status: "not_ucp" }],
      [1, { status: "verified", amount: 11.5, currency: "USD", available: true }],
      [2, { status: "verified", amount: 13, currency: "USD", available: false }],
    ]);
  };
  const log = logger();
  const view = recallServeSurface(inner, { env: ENV, invokeContext: ctx(), liveCheck, log, newTraceId: () => "trace-1" });
  const out = await view.callTool("search_catalog", { query: "secret tee", market: "us" });

  assert.equal(out.contract, CONTRACT);
  assert.equal(out.trace_id, "trace-1");
  assert.equal(out.market, "US");
  assert.equal(out.has_more, true);
  assert.deepEqual(asked, [{ n: 3, market: "US" }], "only priced own-index cards are live-checked");
  assert.deepEqual(out.results.map((r) => [r.rank, r.title, r.buy_status, r.check]), [
    [1, "Item 2", "buyable", "live_verified"],
    [2, "Item 1", "link_only", "no_live_door"],
    [3, "Item 4", "link_only", "not_checked"],
    [4, "Cat", "link_only", "not_checked"],
    [5, "Item 3", "link_only", "live_verified"],
  ]);
  const [buyable, noDoor, unpriced, cat, oos] = out.results;
  assert.deepEqual(buyable.price, { amount: 11.5, currency: "USD" });
  assert.equal(buyable.availability, "in_stock");
  assert.equal(buyable.product_id, "p2");
  assert.equal(noDoor.price, null, "a stored price is never shown");
  assert.deepEqual(noDoor.reasons, ["no_live_door"]);
  assert.deepEqual(unpriced.reasons, ["not_priced"]);
  assert.equal(cat.source, "shopify_global_catalog");
  assert.equal(cat.price, null);
  assert.deepEqual(cat.reasons, ["shopify_catalog_terms_pending"]);
  assert.ok(!("catalog_list_price" in cat));
  assert.equal(oos.availability, "out_of_stock");
  assert.deepEqual(oos.reasons, ["out_of_stock"]);
  assert.deepEqual(out.counts, { total: 5, buyable: 1, link_only: 4 });
  // The catalog duplicate of shop1's page was merged into the own-index row.
  assert.equal(out.results.filter((r) => (r.product_url || "").includes("shop1.com")).length, 1);

  assert.equal(log.lines.length, 1);
  const line = JSON.stringify(log.lines[0]);
  assert.equal(log.lines[0].event, "recall_serve");
  assert.equal(log.lines[0].trace_id, "trace-1");
  for (const secret of ["secret", "shop1.com", "Item 2", "11.5", "p2"]) assert.ok(!line.includes(secret), secret);
});

test("only the first LIVE_CHECK_LIMIT priced own-index results are read; the rest say so", async () => {
  const products = Array.from({ length: LIVE_CHECK_LIMIT + 3 }, (_, i) => card(i));
  let n = 0;
  const liveCheck = async (cards) => { n = cards.length; return new Map(cards.map((_, i) => [i, { status: "verified", amount: 1, currency: "USD", available: true }])); };
  const view = recallServeSurface(innerSurface({ products }), { env: ENV, invokeContext: ctx(), liveCheck });
  const out = await view.callTool("search_catalog", { query: "q", market: "US" });
  assert.equal(n, LIVE_CHECK_LIMIT);
  assert.equal(out.counts.buyable, LIVE_CHECK_LIMIT);
  assert.deepEqual(out.results.at(-1).reasons, ["past_live_check_limit"]);
});

test("no market stated: nothing is live-checked and nothing is buyable", async () => {
  let called = false;
  const view = recallServeSurface(innerSurface({ products: [card(1)] }), {
    env: ENV, invokeContext: ctx(), liveCheck: async () => { called = true; return new Map(); },
  });
  const out = await view.callTool("search_catalog", { query: "q" });
  assert.equal(called, false);
  assert.deepEqual(out.results[0].reasons, ["market_not_stated"]);
  assert.equal(out.counts.buyable, 0);
});

test("a failing or late live check leaves results as links; the answer still comes", async () => {
  const view = recallServeSurface(innerSurface({ products: [card(1)] }), {
    env: ENV, invokeContext: ctx(), liveCheck: async () => { throw new Error("boom"); },
  });
  const out = await view.callTool("search_catalog", { query: "q", market: "US" });
  assert.equal(out.results[0].buy_status, "link_only");

  // A 5 s budget is the default; a fake clock that jumps makes the remaining budget ~0.
  let t = 0;
  const jumpy = recallServeSurface(innerSurface({ products: [card(1)] }), {
    env: ENV, invokeContext: ctx(), now: () => (t += 2400),
    liveCheck: () => new Promise((r) => setTimeout(() => r(new Map([[0, { status: "verified", amount: 1, currency: "USD", available: true }]])), 200)),
  });
  const late = await jumpy.callTool("search_catalog", { query: "q", market: "US" });
  assert.equal(late.results[0].check, "live_check_failed");
  assert.deepEqual(late.results[0].reasons, ["live_check_timeout"]);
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
