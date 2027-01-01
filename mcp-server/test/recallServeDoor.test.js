// The lean search answer for listed agents (mcp-server/src/recallServeDoor.js). Every surface and log is a fake; the
// live marks are the ones the served-page price overlay (src/services/liveMerchantSearchPrice.js) writes on a card.
// Nothing leaves the process.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createGlobalCatalogServe, globalCatalogServeSurface, withCatalogItems } from "../src/globalCatalogServeDoor.js";
import { CONTRACT, NOTE, recallServeSurface, serveRecall } from "../src/recallServeDoor.js";
import closestName from "../../src/services/searchClosestName.js";

const AGENT = "agent_0123456789abcdef";
const OTHER = "agent_fedcba9876543210";
const ENV = { RECALL_SERVE_AGENT_IDS: `${AGENT}, not-an-id` };
const ctx = (agent_id = AGENT, extra = {}) => () => ({ auth_mode: "api_key", agent_id, ...extra });

function card(i, extra = {}) {
  return {
    product_id: `p${i}`, merchant_id: `m${i}`, title: `Item ${i}`, price: 10 + i, currency: "USD",
    destination_url: `https://shop${i}.example/products/item-${i}?variant=${100000 + i}`, image_url: `https://cdn.shop${i}.example/${i}.jpg`,
    ...extra,
    ...(extra.live_read && { live_read: { ...extra.live_read, variant_id: String(100000 + i) } }),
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

test("closest names only: the line stands before this answer's own note, and only beside rows", async () => {
  const note = closestName.CLOSEST_NAME_NOTE;
  const ask = (answer) => recallServeSurface(innerSurface(answer), { env: ENV, invokeContext: ctx() }).callTool("search_catalog", { query: "tee", market: "US" });
  assert.equal((await ask({ products: [card(1)], note })).note, `${note} ${NOTE}`);
  assert.equal((await ask({ products: [card(1)], note: "internal lane text" })).note, NOTE);
  assert.equal((await ask({ products: [card(1)] })).note, NOTE);
  assert.equal((await ask({ products: [], note })).note, NOTE);
});

const LIVE = "2026-12-18T15:00:00.000Z";
const now = () => Date.parse(LIVE);
const verified = (variant_in_stock = true) => ({
  price_source: "live", price_as_of: LIVE,
  live_read: { status: "verified", market: "US", currency: "USD", checked_at: LIVE, variant_in_stock },
});

test("listed agent: lean v1, live-verified first with the live price, the rest link-only with no price", async () => {
  const products = [
    card(1, { price_source: "catalog_offer" }),
    card(2, { price: 11.5, ...verified() }),
    card(3, { price: 13, ...verified(false) }),
    card(4, { price: 0 }),
    card(5, { price: 9, ...verified(), price_source: "cache" }),
    card(6, { price: 8, price_source: "stored", price_as_of: LIVE }),
  ];
  const inner = innerSurface({ status: "success", products, has_more: true, [ "shopify_catalog_results" ]: [
    { source: "shopify_global_catalog", title: "Cat", merchant_domain: "cat.example", product_url: "https://cat.example/products/x",
      catalog_list_price: { amount: 5 }, price_is_informational: true },
    { source: "shopify_global_catalog", title: "Dup", product_url: "https://shop1.example/products/item-1?variant=100001" },
  ] });
  const log = logger();
  const view = recallServeSurface(inner, { env: ENV, invokeContext: ctx(), log, now, newTraceId: () => "trace-1" });
  const out = await view.callTool("search_catalog", { query: "secret tee", market: "us" });

  assert.equal(out.contract, CONTRACT);
  assert.equal(out.trace_id, "trace-1");
  assert.equal(out.market, "US");
  assert.equal(out.has_more, true);
  assert.deepEqual(out.results.map((r) => [r.rank, r.title, r.buy_status, r.check]), [
    [1, "Item 2", "buyable", "live_verified"],
    [2, "Cat", "link_only", "not_checked"],
    [3, "Item 1", "link_only", "not_checked"],
    [4, "Item 4", "link_only", "not_checked"],
    [5, "Item 5", "link_only", "not_checked"],
    [6, "Item 6", "link_only", "not_checked"],
    [7, "Item 3", "link_only", "live_verified"],
  ]);
  const [buyable, cat, stored, unpriced, recent, storedToken, oos] = out.results;
  assert.deepEqual(buyable.price, { amount: 11.5, currency: "USD" });
  assert.equal(buyable.price_as_of, LIVE);
  assert.equal(buyable.availability, "in_stock");
  assert.equal(buyable.product_id, "p2");
  assert.equal(recent.price, null);
  assert.equal(stored.price, null, "a stored price is never shown");
  assert.deepEqual(stored.reasons, ["no_live_price"]);
  assert.deepEqual(unpriced.reasons, ["no_live_price"]);
  assert.equal(storedToken.price, null, "the list contract's `stored` token is not a live price");
  assert.equal(cat.source, "shopify_global_catalog");
  assert.equal(cat.price, null);
  assert.deepEqual(cat.reasons, ["not_live_checked"]);
  assert.ok(!("catalog_list_price" in cat));
  assert.equal(oos.availability, "out_of_stock");
  assert.deepEqual(oos.reasons, ["out_of_stock"]);
  assert.deepEqual(out.counts, { total: 7, buyable: 1, link_only: 6 });
  // The catalog duplicate of shop1's page was merged into the own-index row.
  assert.equal(out.results.filter((r) => (r.product_url || "").includes("shop1.example")).length, 1);

  assert.equal(log.lines.length, 1);
  const line = JSON.stringify(log.lines[0]);
  assert.equal(log.lines[0].event, "recall_serve");
  assert.equal(log.lines[0].trace_id, "trace-1");
  assert.deepEqual(log.lines[0].checks, { live_verified: 2, not_checked: 5 });
  for (const secret of ["secret", "shop1.example", "Item 2", "11.5", "p2"]) assert.ok(!line.includes(secret), secret);
});

test("this view makes no live read of its own: a card the overlay did not mark stays a link", async () => {
  const products = Array.from({ length: 13 }, (_, i) => card(i, i < 10 ? verified() : {}));
  const view = recallServeSurface(innerSurface({ products }), { env: ENV, invokeContext: ctx(), now });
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
  const products = [card(1, { ...verified(), price: 0 }), card(2, { ...verified(), currency: "" })];
  const view = recallServeSurface(innerSurface({ products }), { env: ENV, invokeContext: ctx() });
  const out = await view.callTool("search_catalog", { query: "q", market: "US" });
  assert.deepEqual(out.results.map((r) => [r.buy_status, r.price]), [["link_only", null], ["link_only", null]]);
});

test("explicit refusals, bad arguments and non-search envelopes pass through", async () => {
  const notList = { status: "error", error: { code: "X" } };
  const view = recallServeSurface(innerSurface(notList), { env: ENV, invokeContext: ctx() });
  assert.equal(await view.callTool("search_catalog", { query: "q", market: "US" }), notList);

  for (const detail of [{ code: "USER_AUTH_REQUIRED" }, { name: "ToolValidationError" },
    { code: "OPERATION_NOT_ALLOWED" }, { status: 403 }, { status: 429 }]) {
    const err = Object.assign(new Error("declined"), detail);
    const failing = recallServeSurface(innerSurface(err), { env: ENV, invokeContext: ctx() });
    await assert.rejects(failing.callTool("search_catalog", { query: "q" }), (e) => e === err);
  }
});

test("primary authorization errors do not disable another caller's attached catalog results", async () => {
  const extraSources = [];
  const view = answer => recallServeSurface(innerSurface(answer), { env: ENV, invokeContext: ctx(), extraSources });
  const err = Object.assign(new Error("denied"), { code: "CATALOG_ACCESS_DENIED", retriable: false });
  for (let i = 0; i < 6; i++) {
    await assert.rejects(view(err).callTool("search_catalog", { query: "q" }), e => e === err);
  }
  const result = await view({ products: [], shopify_catalog_results: [
    { title: "Tray", product_url: "https://shop.example/products/tray" },
  ] }).callTool("search_catalog", { query: "q" });
  assert.deepEqual(result.results.map(row => row.title), ["Tray"]);
});

test("listed search keeps its contract and safe links on a primary outage, and recovers next call", async () => {
  const feed = { name: "affiliate", kind: "stored", search: () => [
    { title: "Balm", product_url: "https://shop.example/1", price: 99, buyable: true },
  ] };
  for (const dialect of ["mcp", "ucp"]) {
    let calls = 0;
    const inner = innerSurface(() => {
      if (++calls === 1) throw new Error("private detail");
      if (calls === 2) return { status: "error", error: { code: "MERCHANT_UNAVAILABLE" } };
      return { products: [dialect === "ucp" ? { id: "p1", title: "One" } : card(1)] };
    });
    const view = recallServeSurface(inner, { env: ENV, invokeContext: ctx(), dialect, extraSources: [feed] });
    const search = () => view.callTool("search_catalog", dialect === "ucp" ? ucpArgs : { query: "balm" });
    for (let i = 0; i < 2; ++i) {
      const out = await search();
      assert.equal(out.contract, CONTRACT);
      assert.match(out.note, /incomplete/);
      assert.deepEqual(out.results.map(r => [r.source, r.price, r.buy_status]), [["affiliate", null, "link_only"]]);
      assert.doesNotMatch(JSON.stringify(out), /private detail/);
    }
    assert.equal((await search()).counts.total, 2);
    assert.equal(calls, 3);
  }
});

test("deadline never serves fallback cards while the primary could still deny access", { timeout: 1000 }, async () => {
  for (const searchRows of [undefined, new WeakMap()]) {
    let refuse;
    const inner = new Promise((_, reject) => { refuse = reject; });
    const feed = { name: "example", kind: "stored",
      search: async () => [{ title: "Sample", product_url: "https://shop.example/p/example" }] };
    const late = await serveRecall({ callInner: () => inner, query: "balm", market: "US",
      budgetMs: 15, extraSources: [feed], searchRows });
    assert.equal(late.served, null);
    refuse(Object.assign(new Error("late denial"), { code: "CATALOG_ACCESS_DENIED", retriable: false }));
    await assert.rejects(late.innerCall, { code: "CATALOG_ACCESS_DENIED" });
    let allow;
    const slow = new Promise(resolve => { allow = resolve; });
    const ready = await serveRecall({ callInner: () => slow, query: "balm", market: "US",
      budgetMs: 15, extraSources: [feed], searchRows });
    assert.equal(ready.served, null);
    const answer = { products: [{ title: "Only primary" }] };
    allow(answer);
    assert.equal(await ready.innerCall, answer);
  }
});

test("an extra stored source joins as link-only and never as buyable", async () => {
  const feed = { name: "sample_feed", kind: "stored", search: async () => [{ title: "Feed", product_url: "https://f.example/products/a", price: 9 }] };
  const view = recallServeSurface(innerSurface({ products: [] }), { env: ENV, invokeContext: ctx(), extraSources: [feed] });
  const out = await view.callTool("search_catalog", { query: "q", market: "US" });
  assert.deepEqual(out.results.map((r) => [r.source, r.buy_status, r.price, r.reasons[0]]), [["sample_feed", "link_only", null, "not_live_checked"]]);
});

const ucpArgs = {
  meta: { "ucp-agent": { profile: "https://agent.example/.well-known/ucp-agent" } },
  catalog: { query: " tee ", context: { address_country: " ca " }, pagination: { limit: 9 } },
};

test("UCP: off and unlisted calls preserve the same answer, arguments and options without consulting another source", async () => {
  const answer = { ucp: { status: "success" }, products: [] };
  const options = { observe() {} };
  const session = {};
  let reads = 0;
  const surface = {
    async callTool(name, args, ctx, opts) {
      assert.equal(name, "search_catalog");
      assert.equal(args, ucpArgs);
      assert.equal(ctx, session);
      assert.equal(opts, options);
      return answer;
    },
  };
  for (const env of [{}, { RECALL_SERVE_AGENT_IDS: OTHER }]) {
    const view = recallServeSurface(surface, { dialect: "ucp", invokeContext: ctx(), env,
      extraSources: [{ name: "other", kind: "stored", search: () => { reads += 1; return []; } }] });
    assert.equal(await view.callTool("search_catalog", ucpArgs, session, options), answer);
  }
  assert.equal(reads, 0);
});

test("UCP: the broker gets native arguments, only accepted products and their original live marks", async () => {
  const { createCommerceToolSurface, ucpDialectSurface } = await import("../src/commerceToolSurface.js");
  const { overlayLiveMerchantSearchPrices } = await import("../../src/services/liveMerchantSearchPrice.js");
  const { applyListPriceTiers } = await import("../../src/services/listPriceTiers.js");
  const calls = [];
  const extra = [];
  const native = createCommerceToolSurface({
    async execute(op, params) {
      calls.push({ op, search: params.payload.search });
      const product = { product_id: "p", title: "Tee", price: 5, currency: "CAD", in_stock: true,
        destination_url: "https://shop.example/products/tee?variant=123456", image_url: "https://shop.example/tee.jpg",
        pivota_signature_id: "sig_live", source_variant_id: "123456", offer_id: "offer" };
      const page = await overlayLiveMerchantSearchPrices({ products: [product] }, {
        market: "CA", ucpSearchReader: {
          mode: "enforce", plan: () => new Map([[0, {}]]),
          readCards: async () => new Map([[0, { status: "verified", market: "CA", amount: 12.35, available: true }]]),
        },
        fetchImpl: async () => { throw new Error("unexpected storefront call"); },
      });
      const [live] = applyListPriceTiers(page.products, { env: { LIST_ROW_PRICE_AS_OF: "on" } }).rows;
      // Simulate the authenticated projection at this stub boundary. The
      // loopback suite tests the real projection and rejects mismatched IDs.
      live.live_read = { ...live.live_read, variant_id: "123456" };
      const copy = (id, fields) => ({ ...live, pivota_signature_id: id,
        destination_url: `https://shop.example/products/${id}`, ...fields });
      return { total: 12, products: [
        copy("held", { commerce_verification: { required: true } }),
        copy("stored", { price_source: "stored" }),
        copy("cache", { price_source: "cache" }),
        copy("stale", { price_as_of: "2001-01-01T00:00:00Z", live_read: { ...live.live_read, checked_at: "2001-01-01T00:00:00Z" } }),
        copy("no_read", { live_read: undefined }),
        copy("unknown", { live_read: { ...live.live_read, variant_in_stock: null } }),
        copy("other_market", { live_read: { ...live.live_read, market: "US" } }),
        copy("sold_out", { live_read: { ...live.live_read, variant_in_stock: false } }),
        { ...live, price_amount: 90, price_currency: "USD" },
      ] };
    },
  }, { cache: false });
  const view = recallServeSurface(ucpDialectSurface(native), {
    dialect: "ucp", env: ENV, invokeContext: ctx(),
    extraSources: [{ name: "other", kind: "stored", search: ({ query, market }) => {
      extra.push({ query, market });
      return [{ product_url: "https://shop.example/products/tee?variant=123456" }];
    } }],
  });
  const out = await view.callTool("search_catalog", ucpArgs);
  assert.deepEqual(extra, [{ query: "tee", market: "CA" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "search_catalog");
  assert.equal(calls[0].search.query, "tee");
  assert.equal(calls[0].search.page_size, 9);
  assert.equal(out.contract, CONTRACT);
  assert.equal(out.market, "CA");
  assert.equal(out.has_more, true);
  assert.ok(out.pagination.cursor);
  assert.deepEqual(out.results.map((r) => [r.product_id, r.buy_status, r.price]), [
    ["sig_live", "buyable", { amount: 12.35, currency: "CAD" }],
    ...["stored", "cache", "stale", "no_read", "unknown", "other_market"].map((id) => [id, "link_only", null]),
    ["sold_out", "link_only", { amount: 12.35, currency: "CAD" }],
  ]);
  assert.equal(out.results.at(-1).availability, "out_of_stock");
  assert.ok(out.results[0].price_as_of);
  assert.equal(out.results[0].merchant_domain, "shop.example");
  assert.equal(out.results[0].product_url, "https://shop.example/products/tee?variant=123456");
  assert.equal(out.results[0].image_url, "https://shop.example/tee.jpg");
  assert.equal(out.results[0].offer_id, "offer");
  assert.equal(out.results[0].variant_id, "123456");
  assert.ok(out.messages.some((m) => m.code === "products.deferred_live_quote_required"));
  await assert.rejects(view.callTool("search_catalog", { query: "invalid" }),
    (error) => error.detail?.reason === "ucp_query_must_nest_under_catalog");
  assert.equal(calls.length, 1);
  assert.equal(extra.length, 1);
});

test("UCP: catalog rows already in a slow inner answer get the same budget as the search", async () => {
  const inner = innerSurface(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return {
      ucp: { status: "success" }, products: [{ id: "p1", title: "One" }],
      shopify_catalog_results: [{ title: "Two", product_url: "https://shop.example/products/two" }],
    };
  });
  const view = recallServeSurface(inner, { dialect: "ucp", env: ENV, invokeContext: ctx() });
  const out = await view.callTool("search_catalog", ucpArgs);
  assert.deepEqual(out.results.map((r) => r.title).sort(), ["One", "Two"]);
});

test("pagination bypasses both surfaces without consulting sources or changing the options", async () => {
  const { encodeSearchCursor } = await import("../src/ucpResponseShaper.js");
  const answer = { products: [card(1)] };
  const opts = { trace: true };
  const inner = { async callTool(_name, _args, _ctx, options) { assert.equal(options, opts); return answer; } };
  let reads = 0;
  for (const [dialect, args] of [
    ["mcp", { query: "shirt", page: 2 }], ["mcp", { query: "shirt", offset: 40 }],
    ["ucp", { ...ucpArgs, catalog: { ...ucpArgs.catalog, pagination: { cursor: encodeSearchCursor(2) } } }],
  ]) {
    const view = recallServeSurface(inner, { dialect, env: ENV, invokeContext: ctx(),
      extraSources: [{ name: "feed", kind: "stored", search: () => { reads += 1; } }] });
    assert.equal(await view.callTool("search_catalog", args, {}, opts), answer);
  }
  assert.equal(reads, 0);
});

test("an invalid source configuration preserves the original answer or error", async () => {
  const answer = { products: [card(1)] };
  const err = new Error("inner broke");
  const view = (v) => recallServeSurface(innerSurface(v), {
    env: ENV, invokeContext: ctx(), extraSources: [{ name: "invalid" }],
  });
  assert.equal(await view(answer).callTool("search_catalog", {}), answer);
  await assert.rejects(view(err).callTool("search_catalog", {}), (e) => e === err);
});

test("one registry keeps the breaker across doors, applies request predicates and isolates overlapping searches", async () => {
  const calls = [];
  const extraSources = [{ name: "feed", kind: "stored", enabled: (args) => args.market === "US",
    search(...args) { calls.push(args); throw new Error("feed unavailable"); } }];
  const log = logger();
  const opts = { env: ENV, invokeContext: ctx(), extraSources, log };
  const native = recallServeSurface(innerSurface(async (_, args) => {
    if (args.query === "first") await new Promise((resolve) => setTimeout(resolve, 20));
    return { products: [card(1, { title: args.query })] };
  }), opts);
  const ucp = recallServeSurface(innerSurface({ products: [] }), { ...opts, dialect: "ucp" });
  const search = (query, market = "US") => native.callTool("search_catalog", { query, market });
  await search("excluded", "CA");
  const pair = await Promise.all([search("first"), search("second")]);
  assert.deepEqual(pair.map((a) => a.results[0].title), ["first", "second"]);
  await search("third");
  await ucp.callTool("search_catalog", { ...ucpArgs, catalog: { query: "abc", context: { address_country: "US" } } });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((args) => args.length === 1 && !args[0].innerCall));
  assert.ok(!log.lines[0].sources.some((s) => s.name === "feed"));
  const feed = log.lines.at(-1).sources.find((s) => s.name === "feed");
  assert.deepEqual([feed.calls, feed.errors, feed.status, feed.skipped_open], [3, 3, "open", 1]);
});

test("unverified links rank by relevance across sources with integrated rows last, before sold-out", async () => {
  const answer = { products: [
    card(1, { title: "Tee", buyable: true, in_stock: true, price_source: "live", price_as_of: LIVE }),
    card(2, { title: "Tee", ...verified(false) }),
    card(3, { title: "Other", merchant_id: "merch_obs_example" }),
    card(4, { title: "White tee", source: "external" }),
  ], shopify_catalog_results: [
    { title: "Tee", product_url: "https://ext.example/products/tee", catalog_available: true, ...verified() },
  ] };
  const extraSources = [{ name: "feed", kind: "stored", search: () => [
    { title: "Blue tee", product_url: "https://feed.example/products/blue", ...verified(), buyable: true },
  ] }];
  const view = recallServeSurface(innerSurface(answer), { env: ENV, invokeContext: ctx(), now, extraSources });
  const out = await view.callTool("search_catalog", { query: "tee", market: "US" });
  assert.deepEqual(out.results.map((r) => r.product_id || r.source),
    ["shopify_global_catalog", "feed", "p3", "p4", "p1", "p2"]);
  assert.ok(out.results.slice(0, -1).every((r) => r.price === null && r.availability === null));
  assert.equal(out.counts.buyable, 0);
  assert.equal(out.results.at(-1).availability, "out_of_stock");
  assert.match(out.note, /do not confirm availability/);
  assert.match(out.note, /send the chosen option's product_url and, as variant_id, the number in its shopify_variant_id/);
});

test("scoped requests never fan out to query-only sources, even if the primary times out", async () => {
  const { createGlobalCatalogServe, globalCatalogServeSurface } = await import("../src/globalCatalogServeDoor.js");
  let calls = 0;
  const search = async () => { calls += 1; return [{ title: "Wrong seller", price: 80 }]; };
  const rejection = Object.assign(new Error("timeout"), { code: "CATALOG_SEARCH_TIMEOUT", retriable: true });
  for (const [dialect, args] of [
    ["mcp", { query: "lamp under $15" }],
    ["mcp", { query: "lamp", merchant_id: "s1" }],
    ["mcp", { query: "lamp", price_max: 15 }],
    ["mcp", { query: "lamp", in_stock_only: true }],
    ["ucp", { ...ucpArgs, catalog: { query: "lamp under $15" } }],
    ["ucp", { ...ucpArgs, catalog: { query: "lamp", filters: { available: true } } }],
    ["ucp", { ...ucpArgs, catalog: { query: "lamp", filters: { price: { max: 1000 } } } }],
  ]) {
    const serve = createGlobalCatalogServe({ search, env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: AGENT } });
    const primary = globalCatalogServeSurface(innerSurface(rejection), { dialect, invokeContext: ctx(), serve });
    const view = recallServeSurface(primary, { dialect, env: ENV, invokeContext: ctx(),
      extraSources: [{ name: "feed", kind: "stored", search }] });
    await assert.rejects(view.callTool("search_catalog", args), err => err === rejection);
  }
  assert.equal(calls, 0);
});

test("busy access fails closed, a confirmed retrieval timeout allows only incomplete link suggestions", async () => {
  const extraSources = [{ name: "feed", kind: "stored", search: async () => [
    { title: "Lamp", price: 999, product_url: "https://store.example/lamp" },
  ] }];
  for (const code of ["CATALOG_BUSY", "CATALOG_SEARCH_TIMEOUT"]) {
    const failure = Object.assign(new Error("failure"), { code, retriable: true });
    const search = sources => recallServeSurface(innerSurface(failure), { env: ENV, invokeContext: ctx(), extraSources: sources })
      .callTool("search_catalog", { query: "lamp", market: "US" });
    await assert.rejects(search([]), e => e === failure);
    if (code === "CATALOG_BUSY") await assert.rejects(search(extraSources), e => e === failure);
    else {
      const answer = await search(extraSources);
      assert.match(answer.note, /incomplete/);
      assert.equal(answer.results[0].buy_status, "link_only");
      assert.equal(answer.results[0].price, null);
    }
  }
});

test("a deferred overlay cannot leak prices on a late success or replace a late denial", { timeout: 1000 }, async () => {
  for (const allow of [true, false]) {
    let settle;
    const projection = { reader: null };
    const late = await serveRecall({ budgetMs: 15, query: "lamp", market: "US", projection,
      callInner: () => new Promise((res, rej) => { settle = allow ? res : rej; }) });
    assert.equal(late.served, null);
    projection.reader = {};
    const denied = Object.assign(new Error("late"), { code: "CATALOG_ACCESS_DENIED", retriable: false });
    settle(allow ? { products: [{ title: "Lamp", price: 99, in_stock: true }] } : denied);
    await assert.rejects(late.innerCall, allow ? { code: "CATALOG_SEARCH_TIMEOUT", retriable: true } : e => e === denied);
  }
});

test("a plain late primary success is returned unchanged once, without a price handoff", { timeout: 1000 }, async () => {
  let settle, calls = 0;
  const primary = { products: [{ title: "Lamp", price: 99, in_stock: true }], total: 1 };
  const late = await serveRecall({ budgetMs: 15, query: "lamp", market: "US",
    callInner: () => { calls++; return new Promise(resolve => { settle = resolve; }); } });
  assert.equal(late.served, null);
  settle(primary);
  assert.equal(await late.innerCall, primary);
  assert.equal(calls, 1);
});

test("a verified listing identity stays separate from referral links, stock and price", async t => {
  const flag = "AGENT_V2_PUBLIC_SEED_LOOKUP_ENABLED";
  const old = process.env[flag];
  t.after(() => { if (old === undefined) delete process.env[flag]; else process.env[flag] = old; });
  delete process.env[flag];
  const listing = { product_id: "test", title: "Test item", source: "external_seed", platform: "external",
    canonical_url: "https://shop.example/product/item", merchant_domain: "shop.example" };
  const view = recallServeSurface(innerSurface({ products: [listing, {
    ...listing, product_id: "other", canonical_url: "https://shop.example/product/item?key=private",
  }] }), { env: ENV, invokeContext: ctx() });
  const hidden = await view.callTool("search_catalog", { query: "Test item", market: "US" });
  assert.doesNotMatch(JSON.stringify(hidden), /canonical_url|shop\.example/);
  process.env[flag] = "1";
  const out = await view.callTool("search_catalog", { query: "Test item", market: "US" });
  const item = out.results.find(row => row.product_id === "test");
  assert.equal(item.canonical_url, listing.canonical_url);
  assert.equal(item.merchant_domain, "shop.example");
  assert.equal(item.product_url, null);
  assert.equal(item.price, null);
  assert.equal(item.buy_status, "link_only");
  assert.doesNotMatch(JSON.stringify(out), /private/);
});

const shopRow = (title) => ({ source: "shopify_global_catalog", title, merchant_domain: "s.example",
  product_url: "https://s.example/products/" + title.toLowerCase().replace(/\W+/g, "-") });
const servedWith = (answer, options = {}) => recallServeSurface(innerSurface(answer), { env: ENV, invokeContext: ctx(), now, ...options })
  .callTool("search_catalog", { query: options.query || "gift for her", market: "US" });

test("the question and safety note of our own search stay; its reply only when nothing is shown", async () => {
  const own = { status: "success", products: [], clarification: { question: "Who is it for?", options: ["Her"] },
    reply: "Who is it for?", safety: { risk_level: "warn" } };
  const alone = await servedWith(own);
  assert.deepEqual([alone.results, alone.clarification, alone.reply, alone.safety], [[], own.clarification, own.reply, own.safety]);
  const beside = await servedWith({ ...own, shopify_catalog_results: [shopRow("Candle")] });
  assert.deepEqual([beside.results.length, beside.clarification, beside.reply], [1, own.clarification, undefined]);
  const plain = await servedWith({ status: "success", products: [card(1)] });
  for (const field of ["clarification", "reply", "safety"]) assert.equal(field in plain, false, field);
});

test("a beauty search that found nothing can be filled by another source; one that failed cannot", async () => {
  const miss = { status: "failed", success: false, products: [], metadata: { failure_class: "beauty_mainline_empty" },
    shopify_catalog_results: [shopRow("Rose Hand Cream")] };
  assert.deepEqual((await servedWith(miss)).results.map((r) => r.title), ["Rose Hand Cream"]);
  // The Shopify step inside this view adds its rows to such a page.
  const { shopify_catalog_results: _, ...bare } = miss;
  const env = { ...ENV, SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: AGENT };
  const search = async () => [{ id: "gid://shopify/p/a", title: "Rose Hand Cream", variants: [{ id: "gid://shopify/ProductVariant/7000001",
    title: "50 ml", url: "https://s.example.com/products/rose", seller: { domain: "s.example.com" } }] }];
  // Listing is read from process.env by the option that leaves duplicates to the broker.
  const before = process.env.RECALL_SERVE_AGENT_IDS;
  process.env.RECALL_SERVE_AGENT_IDS = AGENT;
  try {
    const view = recallServeSurface(globalCatalogServeSurface(innerSurface(bare), { invokeContext: ctx(), serve: createGlobalCatalogServe({ env, search }) }),
      { env, invokeContext: ctx() });
    assert.deepEqual((await view.callTool("search_catalog", { query: "rose hand cream", market: "US" })).results.map((r) => r.title), ["Rose Hand Cream"]);
  } finally {
    if (before === undefined) delete process.env.RECALL_SERVE_AGENT_IDS;
    else process.env.RECALL_SERVE_AGENT_IDS = before;
  }
  // An agent that gets the items as their own list has such a page filled too.
  const items = [shopRow("Rose Hand Cream")];
  for (const options of [{}, { deferDedupe: true }]) assert.equal(withCatalogItems(bare, items, options).appended, 1);
  for (const failed of [{ ...miss, error: { code: "BEAUTY_PRIMARY_RECALL_FAILED" } }, { ...miss, metadata: { failure_class: "beauty_primary_recall_failed" } }]) {
    assert.equal(await servedWith(failed), failed);
  }
});

test("other sources' rows are shown as they come, whatever our own search removed or noted", async () => {
  const answer = { status: "success", products: [card(1)], shopify_catalog_results: [shopRow("Retinol Serum"), shopRow("Leggings")] };
  const extraSources = [{ name: "affiliate", kind: "stored", search: async () => [{ title: "Retinol Cream", product_url: "https://a.example/products/r" }] }];
  const titles = async (own) => (await servedWith({ ...answer, ...own }, { extraSources, query: "retinol serum safe while pregnant" })).results.map((r) => r.title).sort();
  const all = ["Item 1", "Leggings", "Retinol Cream", "Retinol Serum"];
  assert.deepEqual(await titles({}), all);
  assert.deepEqual(await titles({ safety: { risk_level: "warn", contraindications_blocked: ["contraindicated_products:2"] } }), all);
});

test("catalog proof eligibility follows current recall enrollment, caller and deadline", async () => {
  const env = { ...ENV, RECALL_SELLER_PROOF: "on" };
  let agent = AGENT;
  let time = 0;
  const door = recallServeSurface({ callTool: (_name, _args, _request, context) => context.catalogSellerEligible },
    { env, invokeContext: () => ctx(agent)(), now: () => time, getSellerProof: () => ({}) });
  const eligible = await door.callTool("get_offers", {});
  assert.equal(eligible(AGENT), true);
  assert.equal(eligible(OTHER), false);
  env.RECALL_SERVE_AGENT_IDS = OTHER;
  assert.equal(eligible(AGENT), false);
  env.RECALL_SERVE_AGENT_IDS = AGENT;
  agent = OTHER;
  assert.equal(eligible(AGENT), false);
  agent = AGENT;
  env.RECALL_SELLER_PROOF = "off";
  assert.equal(eligible(AGENT), false);
  env.RECALL_SELLER_PROOF = "on";
  time = 5001;
  assert.equal(eligible(AGENT), false);
});
