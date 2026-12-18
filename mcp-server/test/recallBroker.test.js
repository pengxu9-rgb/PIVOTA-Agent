// The recall broker (mcp-server/src/recallBroker.js): parallel fan-out, per-source deadlines, breakers, merge and
// dedupe, source health. Every source is a fake; nothing leaves the process.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createRecallBroker, offerKeyOf, pageKeyOf } from "../src/recallBroker.js";

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
});

function src(name, items, { kind = "stored", primary = false, delay = 0, fail = null, timeoutMs } = {}) {
  const calls = [];
  return {
    name, kind, primary, timeoutMs, calls,
    async search(args) {
      calls.push(args);
      if (delay) await sleep(delay, args.signal);
      if (fail) throw fail;
      return typeof items === "function" ? items(args) : items;
    },
  };
}

test("pageKeyOf and offerKeyOf", () => {
  assert.equal(pageKeyOf("https://WWW.Shop.com/products/Tee/?variant=1#x"), "shop.com/products/tee");
  assert.equal(pageKeyOf("javascript:alert(1)"), "");
  assert.equal(pageKeyOf(""), "");
  assert.equal(offerKeyOf({ product_url: "https://shop.com/p/a" }, "s"), "page:shop.com/p/a");
  assert.equal(offerKeyOf({ merchant_domain: "shop.com", variant_id: 7 }, "s"), "variant:shop.com:7");
  assert.equal(offerKeyOf({ product_id: "x1" }, "s"), "id:s:x1");
  assert.equal(offerKeyOf({}, "s"), "");
});

test("validates its sources", () => {
  assert.throws(() => createRecallBroker({ sources: [] }));
  assert.throws(() => createRecallBroker({ sources: [src("Bad Name", [])] }));
  assert.throws(() => createRecallBroker({ sources: [src("a", []), src("a", [])] }));
  assert.throws(() => createRecallBroker({ sources: [src("a", [], { kind: "kept" })] }));
  assert.throws(() => createRecallBroker({ sources: [src("a", [], { primary: true }), src("b", [], { primary: true })] }));
});

test("runs sources side by side and merges, primary first, with also_from and kind", async () => {
  const own = src("own_index", [
    { product_url: "https://a.com/p/1", title: "A1", gtin: "0012345678905" },
    { product_url: "https://b.com/p/2", title: "B2" },
  ], { primary: true, delay: 30 });
  const gc = src("shopify_global_catalog", [
    { product_url: "https://a.com/p/1?variant=9", title: "A1 from catalog" },
    { product_url: "https://c.com/p/3", title: "C3", gtin: "0012345678905" },
  ], { kind: "query_only", delay: 30 });
  const broker = createRecallBroker({ sources: [gc, own] });
  const t0 = Date.now();
  const out = await broker.recall({ query: "tee", market: "US" });
  assert.ok(Date.now() - t0 < 55, "sources ran side by side");
  assert.deepEqual(out.items.map((i) => i.title), ["A1", "B2", "C3"]);
  assert.equal(out.items[0].source, "own_index");
  assert.equal(out.items[0].source_kind, "stored");
  assert.deepEqual(out.items[0].also_from, ["shopify_global_catalog"]);
  assert.equal(out.items[2].source_kind, "query_only");
  // Same GTIN, different sellers: grouped, not merged.
  assert.equal(out.items[0].product_group, "gtin:0012345678905");
  assert.equal(out.items[2].product_group, "gtin:0012345678905");
  assert.equal(out.degraded, false);
  assert.deepEqual(gc.calls[0].query, "tee");
  assert.ok(gc.calls[0].signal instanceof AbortSignal);
});

test("a slow secondary source times out at its own deadline; the primary gets the whole budget", async () => {
  const own = src("own_index", [{ product_url: "https://a.com/p/1" }], { primary: true, delay: 120 });
  const slow = src("affiliate", [{ product_url: "https://z.com/p/9" }], { delay: 200 });
  const broker = createRecallBroker({ sources: [own, slow], defaultTimeoutMs: 50, totalBudgetMs: 1000 });
  const t0 = Date.now();
  const out = await broker.recall({ query: "q" });
  const took = Date.now() - t0;
  assert.ok(took >= 110 && took < 190, `waited for the primary only (${took} ms)`);
  assert.deepEqual(out.items.map((i) => i.source), ["own_index"]);
  const s = Object.fromEntries(out.sources.map((x) => [x.name, x.status]));
  assert.deepEqual(s, { own_index: "ok", affiliate: "timeout" });
  assert.equal(out.degraded, true);
  assert.equal(broker.health().affiliate.timeouts, 1);
});

test("the total budget bounds the primary too", async () => {
  const own = src("own_index", [{ product_url: "https://a.com/p/1" }], { primary: true, delay: 300 });
  const broker = createRecallBroker({ sources: [own], totalBudgetMs: 60 });
  const t0 = Date.now();
  const out = await broker.recall({ query: "q" });
  assert.ok(Date.now() - t0 < 200);
  assert.deepEqual(out.items, []);
  assert.equal(out.sources[0].status, "timeout");
});

test("a per-source timeoutMs overrides the default", async () => {
  const s = src("feed", [{ product_url: "https://a.com/p/1" }], { delay: 80, timeoutMs: 150 });
  const broker = createRecallBroker({ sources: [s], defaultTimeoutMs: 20 });
  const out = await broker.recall({ query: "q" });
  assert.equal(out.sources[0].status, "ok");
});

test("breaker opens after failures in a row, skips while open, and a trial success closes it", async () => {
  let t = 1_000;
  let failing = true;
  const flaky = {
    name: "affiliate", kind: "stored", calls: 0,
    async search() {
      this.calls += 1;
      if (failing) throw new Error("boom");
      return [{ product_url: "https://a.com/p/1" }];
    },
  };
  const broker = createRecallBroker({ sources: [flaky], breakerFailures: 3, breakerOpenMs: 10_000, now: () => t });
  for (let i = 0; i < 3; i += 1) await broker.recall({ query: "q" });
  assert.equal(broker.health().affiliate.breaker, "open");
  const skipped = await broker.recall({ query: "q" });
  assert.equal(skipped.sources[0].status, "open");
  assert.equal(flaky.calls, 3);
  t += 10_001;
  failing = false;
  const back = await broker.recall({ query: "q" });
  assert.equal(back.sources[0].status, "ok");
  assert.equal(broker.health().affiliate.breaker, "closed");
  assert.equal(broker.health().affiliate.skipped_open, 1);
});

test("one rate-limit answer opens the breaker at once", async () => {
  const err = Object.assign(new Error("slow down"), { status: 429 });
  const s = src("shopify_global_catalog", [], { kind: "query_only", fail: err });
  const broker = createRecallBroker({ sources: [s] });
  const out = await broker.recall({ query: "q" });
  assert.equal(out.sources[0].status, "rate_limited");
  assert.equal(broker.health().shopify_global_catalog.breaker, "open");
  assert.equal(broker.health().shopify_global_catalog.rate_limited, 1);
});

test("an error in one source never fails the call", async () => {
  const own = src("own_index", [{ product_url: "https://a.com/p/1" }], { primary: true });
  const bad = src("feed", [], { fail: new Error("x") });
  const junk = src("other", () => "not an array");
  const broker = createRecallBroker({ sources: [own, bad, junk] });
  const out = await broker.recall({ query: "q" });
  assert.equal(out.items.length, 1);
  assert.deepEqual(out.sources.map((s) => s.status), ["ok", "error", "ok"]);
});

test("health: recall share, rates and live-check pass rate; counts only", async () => {
  const own = src("own_index", [
    { product_url: "https://a.com/p/1" }, { product_url: "https://a.com/p/2" }, { product_url: "https://a.com/p/3" },
  ], { primary: true });
  const gc = src("shopify_global_catalog", [
    { product_url: "https://a.com/p/1" }, { product_url: "https://d.com/p/4" },
  ], { kind: "query_only" });
  const broker = createRecallBroker({ sources: [own, gc] });
  await broker.recall({ query: "secret query" });
  broker.noteLiveCheck("own_index", true);
  broker.noteLiveCheck("own_index", false);
  broker.noteLiveCheck("nope", true);
  const h = broker.health();
  assert.equal(h.own_index.kept, 3);
  assert.equal(h.shopify_global_catalog.kept, 1);
  assert.equal(h.own_index.recall_share, 0.75);
  assert.equal(h.own_index.live_pass_rate, 0.5);
  assert.equal(h.shopify_global_catalog.live_pass_rate, null);
  assert.equal(h.own_index.timeout_rate, 0);
  assert.ok(!JSON.stringify(h).includes("secret"));
  broker.resetHealth();
  assert.equal(broker.health().own_index.kept, 0);
});

test("a late answer after a timeout is dropped and the source was told to stop", async () => {
  let aborted = false;
  const s = {
    name: "feed", kind: "stored",
    search: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { aborted = true; });
      setTimeout(() => resolve([{ product_url: "https://late.com/p" }]), 80);
    }),
  };
  const broker = createRecallBroker({ sources: [s], defaultTimeoutMs: 20 });
  const out = await broker.recall({ query: "q" });
  assert.equal(out.items.length, 0);
  assert.equal(aborted, true);
  await sleep(90);
});
