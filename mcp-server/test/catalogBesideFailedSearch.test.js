// Shopify's products when our own search failed for lack of time or load (SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH,
// mcp-server/src/globalCatalogServeDoor.js), on both doors, with the ranked search door (recallServeDoor.js) off and on.
// Every surface, search and log is a fake, and so is the clock. Nothing leaves the process.

import { mock, test } from "node:test";
import assert from "node:assert/strict";

import { BESIDE_FAILED_FLAG, createGlobalCatalogServe, globalCatalogServeSurface, OWN_SEARCH_UNFINISHED } from "../src/globalCatalogServeDoor.js";
import { recallServeSurface } from "../src/recallServeDoor.js";
import { carryPrimaryDecision, ranOutCode } from "../src/catalogPrimaryDecision.js";
import { partnerSearchAnswer } from "../src/partnerSearchAnswer.js";
import { toToolResult } from "../src/commerceToolSurface.js";
import { ToolValidationError } from "../src/toolValidationError.js";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";

const AGENT = "agent_0123456789abcdef";
const OTHER = "agent_fedcba9876543210";
const QUERY = "garden trowel";
const ARGS = { mcp: { query: QUERY, market: "US" }, ucp: { meta: {}, catalog: { query: QUERY, context: { address_country: "US" } } } };
const DOORS = [["mcp", false], ["ucp", false], ["mcp", true], ["ucp", true]];
const label = ([dialect, ranked]) => `${dialect}${ranked ? ", ranked" : ""}`;

// As the catalog client returns a variant: the plain id, and the id with its tags as `source_id`.
const variant = (n, host) => ({
  id: `gid://shopify/ProductVariant/${n}`, source_id: `gid://shopify/ProductVariant/${n}?shcgid=cat-1&shclid=clk-${n}`, title: `Option ${n}`,
  url: `https://${host}/products/item-${n}?variant=${n}`, seller: { domain: host, url: `https://${host}` },
  price: { amount: 2500 + n, currency: "USD" }, availability: { available: true },
});
const FOUND = [
  { id: "gid://shopify/p/one", title: "Catalog one", variants: [variant(100011, "shop-x.example.com")] },
  { id: "gid://shopify/p/two", title: "Catalog two", variants: [variant(100022, "shop-y.example.com")] },
];

const timeout = () => new PivotaCommerceError("CATALOG_SEARCH_TIMEOUT", { operation: "find_products_multi", upstream_timeout: true });
const RAN_OUT = {
  CATALOG_SEARCH_TIMEOUT: timeout,
  CATALOG_BUSY: () => new PivotaCommerceError("CATALOG_BUSY", { operation: "find_products_multi" }),
  "MERCHANT_UNAVAILABLE after our own deadline": () => new PivotaCommerceError("MERCHANT_UNAVAILABLE", { operation: "find_products_multi", upstream_timeout: true }),
};

const after = (ms, result) => () => new Promise((resolve, reject) => {
  setTimeout(() => (result instanceof Error ? reject(result) : resolve(typeof result === "function" ? result() : result)), ms);
});

/** One search through the door. `own` and `shopify` say when each side ends and how. The clock is the test's. */
async function run([dialect, ranked], { own, shopify = after(300, FOUND), env = {}, agent = AGENT, args = ARGS[dialect], during, synthetic = false, live = {} } = {}) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    const lines = [];
    const searches = [];
    const log = { info: (f) => lines.push(f), warn() {} };
    const settings = { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: AGENT, SHOPIFY_GLOBAL_CATALOG_EMPTY_PAGE_WAIT_MS: "4000", [BESIDE_FAILED_FLAG]: "1",
      ...(ranked ? { RECALL_SERVE_AGENT_IDS: AGENT } : {}), ...env };
    const invokeContext = () => ({ auth_mode: "api_key", agent_id: agent });
    const inner = { tools: [], callTool: () => own() };
    const serve = createGlobalCatalogServe({ env: settings, log, queryWithheld: () => settings.withheld === true, search: (a) => { searches.push(a); return shopify(); } });
    const view = recallServeSurface(
      globalCatalogServeSurface(inner, { dialect, serve, invokeContext, isSynthetic: () => synthetic }),
      { dialect, env: settings, log, invokeContext, isSynthetic: () => synthetic, newTraceId: () => "trace", ...live });
    const out = { lines, searches, settings, serve };
    const started = Date.now();
    const settled = Promise.resolve(view.callTool("search_catalog", args, {}, {})).then((value) => ({ value }), (error) => ({ error }))
      .then((r) => { Object.assign(out, r, { ms: Date.now() - started, done: true }); });
    for (let t = 0; t <= 9000 && !out.done; t += 10) {
      for (let i = 0; i < 40; i += 1) await Promise.resolve();
      if (out.done) break;
      if (during) during(t, settings);
      mock.timers.tick(10);
    }
    await settled;
    out.serveLines = lines.filter((l) => l.event === "shopify_global_catalog_serve");
    out.ranked = lines.find((l) => l.event === "recall_serve");
    return out;
  } finally {
    mock.timers.reset();
  }
}

const shopifyRows = (value) => value.shopify_catalog_results ?? value.results;
const wire = (value) => JSON.parse(toToolResult(value).content[0].text);

test("our own search ran out of time or capacity and Shopify's products are in: they are the answer, on every door", async () => {
  for (const door of DOORS) {
    for (const [name, make] of Object.entries(RAN_OUT)) {
      const error = make();
      const { value, ms, serveLines, searches } = await run(door, { own: after(3700, error) });
      const at = `${label(door)}: ${name}`;
      assert.equal(shopifyRows(value)?.length, 2, at);
      assert.deepEqual(shopifyRows(value).map((r) => r.title), ["Catalog one", "Catalog two"], at);
      assert.equal(ms, 3700, `${at}: when the error would have gone out`);
      assert.equal(searches.length, 1, at);
      assert.deepEqual(serveLines.map(({ reason, appended, catalog_items, latency_ms }) => ({ reason, appended, catalog_items, latency_ms })),
        [{ reason: "own_search_failed", appended: 2, catalog_items: 2, latency_ms: 300 }], at);
      assert.equal(JSON.stringify(serveLines).includes("trowel"), false, "the line holds no search text");
    }
  }
});

test("the exact answer on /mcp: no page that reads as finished, and what to do", async () => {
  const busy = await run(["mcp", false], { own: after(3700, RAN_OUT.CATALOG_BUSY()) });
  assert.equal(partnerSearchAnswer(busy.value).metadata.external_seed_skip_reason, "overloaded");
  const { value } = await run(["mcp", false], { own: after(3700, timeout()) });
  const { shopify_catalog_results: rows, shopify_catalog_note: note, ...page } = wire(partnerSearchAnswer(value));
  assert.deepEqual(page, {
    status: "success", success: true, products: [], message: OWN_SEARCH_UNFINISHED, retriable: true,
    metadata: { partial: true, external_seed_incomplete: true, external_seed_skip_reason: "query_timeout" },
  });
  assert.match(OWN_SEARCH_UNFINISHED, /could not finish this search.*does not mean it has none.*Try the same search again shortly/);
  assert.match(note, /This is not a quote/);
  assert.equal(rows[0].price_is_informational, true);
  for (const field of ["product_id", "merchant_id", "variant_id", "price", "currency"]) assert.equal(field in rows[0], false, field);
  assert.equal(toToolResult(value).isError, undefined);
});

test("the exact answer on /ucp/mcp: the envelope the schema asks for, and a warning", async () => {
  const { value } = await run(["ucp", false], { own: after(3700, timeout()) });
  const { shopify_catalog_results: rows, shopify_catalog_note: note, ...page } = wire(value);
  // catalog_search response: `ucp` and `products` are required, `pagination` and `messages` are not. A warning message
  // requires `type`, `code` and `content`. Transcribed from the published schema, as in ucpResponseShaper.test.js.
  assert.deepEqual(page, {
    ucp: { version: "2026-04-08", status: "success" }, products: [],
    messages: [{ type: "warning", code: "products.search_incomplete", path: "$.products", content: OWN_SEARCH_UNFINISHED, content_type: "plain" }],
  });
  assert.equal(rows.length, 2);
  assert.match(note, /This is not a quote/);
  assert.equal(toToolResult(value).isError, undefined);
});

test("the exact answer of the ranked door: Shopify's links, unchecked, and a note; no store is asked first", async () => {
  for (const dialect of ["mcp", "ucp"]) {
    const { value } = await run([dialect, true], { own: after(3700, timeout()) });
    const { results, note, ...rest } = wire(dialect === "mcp" ? partnerSearchAnswer(value) : value);
    assert.deepEqual(rest, { contract: "pivota.search_results.v1", trace_id: "trace", market: "US",
      counts: { total: 2, buyable: 0, link_only: 2 }, has_more: false, retriable: true });
    assert.match(note, /^Our own catalog could not finish this search, so its products are missing here\. Try the same search again shortly\. /);
    assert.deepEqual(results.map((r) => [r.rank, r.source, r.price, r.buy_status, r.check]),
      [[1, "shopify_global_catalog", null, "link_only", "not_checked"], [2, "shopify_global_catalog", null, "link_only", "not_checked"]]);
  }
});

test("the ranked door asks no store before it answers for a failed search, and its log says our own search failed", async () => {
  const asked = [];
  const live = { getSellerProof: (...a) => { asked.push(a); return null; }, getLiveReader: () => { asked.push("reader"); return async () => { asked.push("read"); }; } };
  for (const dialect of ["mcp", "ucp"]) {
    for (const own of [after(3700, timeout()), after(3700, () => asDoor(dialect, failed("CATALOG_SEARCH_TIMEOUT")))]) {
      asked.length = 0;
      const { value, ms, ranked } = await run([dialect, true], { own, live, env: { RECALL_SELLER_PROOF: "on" } });
      assert.equal(value.results.length, 2);
      assert.equal(ms, 3700);
      assert.deepEqual(asked.filter((a) => a !== "reader"), []);
      assert.equal("seller_proof_moved" in ranked && ranked.seller_proof_moved, 0);
    }
  }
  const { ranked } = await run(["mcp", true], { own: after(3700, timeout()) });
  assert.deepEqual(ranked.sources.map(({ name, status, returned }) => [name, status, returned]),
    [["own_index", "error", 0], ["shopify_global_catalog", "ok", 2]]);
});

test("the ranked UCP door gets the rows as the search gave them, and merges them itself", async () => {
  const twice = [...FOUND, { ...FOUND[0], id: "gid://shopify/p/again", title: "Catalog one again" }];
  const usual = await run(["ucp", true], { own: after(3700, { status: "success", ucp: { version: "2026-04-08", status: "success" }, products: [] }), shopify: after(300, twice) });
  const { value, serveLines } = await run(["ucp", true], { own: after(3700, timeout()), shopify: after(300, twice) });
  assert.equal(serveLines[0].appended, 3);
  assert.deepEqual(value.results.map((r) => r.title), ["Catalog one", "Catalog two"]);
  assert.deepEqual(serveLines.map((l) => [l.appended, l.duplicates]), usual.serveLines.map((l) => [l.appended, l.duplicates]), "as on an ordinary page");
});

test("the ranked door past its own budget still answers in its own format", async () => {
  for (const dialect of ["mcp", "ucp"]) {
    const { value, ms } = await run([dialect, true], { own: after(5200, timeout()) });
    assert.equal(ms, 5200);
    assert.equal(value.contract, "pivota.search_results.v1");
    assert.deepEqual(value.results.map((r) => r.title), ["Catalog one", "Catalog two"]);
    assert.equal(value.retriable, true);
    assert.match(value.note, /^Our own catalog could not finish this search/);
  }
});

test("no Shopify product to show: the original error, the same object, when it goes out today", async () => {
  const cases = {
    "none found": { shopify: after(300, []) },
    "not in yet": { shopify: after(3900, FOUND) },
    "in a moment too late": { shopify: after(3710, FOUND) },
    "an error": { shopify: after(300, Object.assign(new Error("x"), { code: "SHOPIFY_CATALOG_UNAVAILABLE" })) },
    "never answers": { shopify: () => new Promise(() => {}) },
    "no page of a store on it": { shopify: after(300, [{ ...FOUND[0], variants: [{ ...FOUND[0].variants[0], url: "https://elsewhere.example.org/x" }] }]) },
    "the query is withheld meanwhile": { during: (t, s) => { if (t === 2000) s.withheld = true; } },
    "the agent left the list meanwhile": { during: (t, s) => { if (t === 2000) s.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS = OTHER; } },
  };
  for (const door of DOORS) {
    for (const [name, options] of Object.entries(cases)) {
      const error = timeout();
      const { error: got, ms, serveLines } = await run(door, { own: after(3700, error), ...options });
      assert.equal(got, error, `${label(door)}: ${name}`);
      assert.equal(ms, 3700, `${label(door)}: ${name}`);
      assert.deepEqual(serveLines.map((l) => [l.reason, l.appended]), [["own_search_failed", 0]], `${label(door)}: ${name}`);
    }
  }
});

test("Shopify paused after failures, or a search with limits that was not sent: the original error", async () => {
  for (const [dialect] of DOORS.slice(0, 2)) {
    const limits = dialect === "ucp" ? { meta: {}, catalog: { ...ARGS.ucp.catalog, filters: { price: { max: 5000 } } } } : { ...ARGS.mcp, price_max: 50 };
    const error = timeout();
    const { error: got, searches, serveLines } = await run([dialect, false], { own: after(3700, error), args: limits });
    assert.equal(got, error);
    assert.equal(searches.length, 0);
    assert.deepEqual(serveLines.map((l) => l.reason), ["scoped_search"]);
  }
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let calls = 0;
    const serve = createGlobalCatalogServe({ env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: AGENT, [BESIDE_FAILED_FLAG]: "1" },
      search: async () => { calls += 1; throw Object.assign(new Error("x"), { code: "SHOPIFY_CATALOG_RATE_LIMITED" }); } });
    const error = timeout();
    const view = globalCatalogServeSurface({ tools: [], callTool: async () => { throw error; } },
      { serve, invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT }) });
    for (let i = 0; i < 2; i += 1) await assert.rejects(view.callTool("search_catalog", ARGS.mcp), (e) => e === error);
    assert.equal(calls, 1, "the second search was not sent");
  } finally { mock.timers.reset(); }
});

test("every other error is the error of today, whatever Shopify found", async () => {
  const others = [
    ...["CATALOG_ACCESS_DENIED", "CATALOG_AUTH_UNAVAILABLE", "USER_AUTH_REQUIRED", "PARTNER_ASSERTION_REJECTED", "NO_MERCHANT_OFFER"]
      .map((code) => new PivotaCommerceError(code, { operation: "find_products_multi" })),
    new PivotaCommerceError("MERCHANT_UNAVAILABLE", { operation: "find_products_multi", upstream_status: 500 }),
    new PivotaCommerceError("MERCHANT_UNAVAILABLE", { operation: "find_products_multi", upstream_timeout: "yes" }),
    new ToolValidationError("no", "CATALOG_SEARCH_TIMEOUT"),
    Object.assign(new Error("no"), { code: "CATALOG_BUSY" }),
    Object.assign(new Error("no"), { code: "CATALOG_SEARCH_TIMEOUT", error: "CATALOG_SEARCH_TIMEOUT", status: "error" }),
    new TypeError("a bug"),
  ];
  for (const door of DOORS) {
    for (const error of others) {
      const at = `${label(door)}: ${error.code ?? error.name}`;
      const today = await run(door, { own: after(1000, error), env: { [BESIDE_FAILED_FLAG]: "" } });
      const got = await run(door, { own: after(1000, error) });
      // The ranked door answers some outages from its other sources. That is its own rule, and never with these rows.
      if (!door[1]) assert.equal(got.error, error, at);
      assert.equal(got.error, today.error, at);
      assert.deepEqual([got.value, got.ms, got.lines], [today.value, today.ms, today.lines], at);
      assert.deepEqual(got.serveLines, [], "and no line, as today");
    }
  }
});

test("switched off, spelled another way, an unlisted agent or a test call: today's error and nothing else", async () => {
  for (const door of DOORS) {
    for (const value of [undefined, "", "0", "true", "on"]) {
      const error = timeout();
      const off = await run(door, { own: after(3700, error), env: { [BESIDE_FAILED_FLAG]: value } });
      assert.equal(off.error, error, `${label(door)}: ${value}`);
      assert.equal(off.ms, 3700);
      assert.deepEqual(off.serveLines, []);
    }
    for (const options of [{ agent: OTHER }, { synthetic: true }]) {
      const error = timeout();
      const none = await run(door, { own: after(3700, error), ...options });
      assert.equal(none.error, error);
      assert.equal(none.searches.length, 0);
      assert.deepEqual(none.lines, []);
    }
  }
});

test("the switch is read when the search fails", async () => {
  const off = { [BESIDE_FAILED_FLAG]: "" };
  const on = await run(["mcp", false], { own: after(3700, timeout()), env: off, during: (t, s) => { if (t === 3000) s[BESIDE_FAILED_FLAG] = "1"; } });
  assert.equal(on.value.shopify_catalog_results.length, 2);
});

// The failure as an answer, not a throw. The UCP door has made an empty page of it by the time this view sees it.
const failed = (code) => ({ status: "error", success: false, error: code, retriable: true });
const asDoor = (dialect, answer) => (dialect === "mcp" ? answer
  : carryPrimaryDecision(answer, { ucp: { version: "2026-04-08", status: "success" }, products: [], pagination: { has_next_page: false } }));

test("the same failure as a value: the same answer, no later than today", async () => {
  for (const door of DOORS) {
    for (const code of ["CATALOG_SEARCH_TIMEOUT", "CATALOG_BUSY"]) {
      const own = after(3700, () => asDoor(door[0], failed(code)));
      const today = await run(door, { own, env: { [BESIDE_FAILED_FLAG]: "" } });
      const { value, ms, serveLines } = await run(door, { own });
      assert.equal(ms, today.ms, label(door));
      assert.deepEqual(shopifyRows(value).map((r) => r.title), ["Catalog one", "Catalog two"], label(door));
      assert.deepEqual(serveLines.map((l) => [l.reason, l.appended]), [["own_search_failed", 2]]);
      if (door[1]) assert.deepEqual(value, (await run(door, { own: after(3700, timeout()) })).value, "as for the thrown failure");
      else if (door[0] === "ucp") assert.deepEqual(value.messages.map((m) => m.code), ["products.search_incomplete"]);
      else assert.equal(value.message, OWN_SEARCH_UNFINISHED);
      assert.equal("pagination" in value, false);
    }
  }
});

test("the same failure as a value, and no Shopify product: the original answer, the same object", async () => {
  for (const door of DOORS) {
    const answer = asDoor(door[0], failed("CATALOG_SEARCH_TIMEOUT"));
    const options = { own: after(3700, () => answer), shopify: after(300, []) };
    const today = await run(door, { ...options, env: { [BESIDE_FAILED_FLAG]: "" } });
    const { value, ms } = await run(door, options);
    assert.equal(ms, today.ms);
    assert.deepEqual(value, today.value, label(door));
    if (!door[1]) assert.equal(value, answer);
  }
});

test("a page with products, a refusal or a bare server error is never read as this failure", async () => {
  const row = { product_id: "p1", title: "Ours", price: 5, currency: "USD" };
  for (const answer of [
    { status: "success", products: [row], metadata: { external_seed_query_timeout: true } },
    { status: "error", success: false, error: "CATALOG_SEARCH_TIMEOUT", products: [row] },
    { status: "success", success: true, products: [], code: "CATALOG_BUSY" },
    { status: "error", success: false, error: "CATALOG_ACCESS_DENIED" },
    { status: "error", success: false, error: "CATALOG_BUSY", metadata: { upstream_status: 403 } },
    { status: "error", success: false, http_status: 500 },
    { status: "error", success: false, error: "SOMETHING_ELSE" },
    { status: "success", products: [] }, null, "text", [],
  ]) {
    assert.equal(ranOutCode(answer), null, JSON.stringify(answer));
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) continue;
    for (const door of DOORS) {
      const own = after(1000, () => asDoor(door[0], answer));
      const today = await run(door, { own, env: { [BESIDE_FAILED_FLAG]: "" } });
      const now = await run(door, { own });
      assert.deepEqual([now.value, now.error, now.ms, now.lines], [today.value, today.error, today.ms, today.lines], label(door));
    }
  }
  assert.equal(ranOutCode(failed("CATALOG_BUSY")), "CATALOG_BUSY");
});

test("the slot and the pause are Shopify's own: a failed search of ours changes neither", async () => {
  const { serve } = await run(["mcp", false], { own: after(3700, timeout()) });
  assert.deepEqual(serve.stateForTest(), { inFlight: 0, failures: 0, openUntilMs: 0 });
});
