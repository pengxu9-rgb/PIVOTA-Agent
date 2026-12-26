import { carryPrimaryDecision } from "../src/catalogPrimaryDecision.js";
import assert from "node:assert/strict";
import test from "node:test";
import { PivotaCommerceError } from "../../safety-kernel/src/errors.js";
import { federatedCatalogSurface } from "../src/federatedDiscovery.js";

const agent = "agent_01abcdeffedcba23";
const grants = JSON.stringify([[agent, "afp_" + "b".repeat(24), "network", "abc", "store.example.com", "US"]]);
const query = "Liquid Blush Serum";
const args = { query, market: "US", currency: "USD", page_size: 5 };
const data = { id: "gid://shopify/Product/451", title: query, brand: "Example", variants: [{
  id: "gid://shopify/ProductVariant/11", title: "Fig",
  seller: { domain: "store.example.com", name: "Store" },
  url: "https://store.example.com/products/blush?variant=11",
  price: { amount: 1199, currency: "USD" }, availability: { available: true },
}] };
const cached = Object.freeze({ success: true, products: Object.freeze([{ title: "Base" }]) });
const direct = { auth_mode: "api_key", agent_id: agent };
function fixture(options = {}) {
  const calls = [];
  const spy = (kind, value) => async (...params) => {
    calls.push({ kind, args: params[0] });
    return typeof value === "function" ? value(...params) : value;
  };
  const env = { MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent, ...options.env };
  const legacy = { tools: [{ name: "search_catalog", inputSchema: { properties: {} } }],
    callTool: spy("legacy", cached) };
  const surface = federatedCatalogSurface(legacy, {
    env, dialect: options.dialect, primary: { callTool: spy("base", options.base || cached) },
    invokeContext: () => options.context || direct,
    isSynthetic: () => Boolean(options.synthetic), queryWithheld: () => Boolean(options.withheld),
    search: spy("global", options.search || [data]), storefront: spy("store", options.store || [data]),
    affiliateRead: spy("affiliate", options.affiliate || []),
    maxMs: options.maxMs || 500,
    queryWithBudget: spy("policy", options.policy || ((sql, [domains]) =>
      ({ rows: domains.map((d, i) => ({ n: i + 1, allowed: true })) }))),
  });
  const run = (a = args, user_ref = "private") => surface.callTool("search_catalog", a, { user_ref });
  return { run, calls, env, surface, kinds: () => calls.map(c => c.kind) };
}

test("dual channels keep the ordinary verified stack without any new grants", async () => {
  for (const dual of [true, false]) {
    const f = fixture({ context: { ...direct, ambiguous_credentials: true, dual_credentials: dual } });
    assert.equal(await f.run(), cached);
    await assert.rejects(f.run({ ...args, store_domain: "store.example.com" }));
    assert.deepEqual(f.kinds(), [dual ? "legacy" : "base"]);
  }
});

test("explicit currency, title and market survive host and direct search without identity leakage", async () => {
  for (const context of [direct, { auth_mode: "mcp_oauth", hostedAgentId: () => agent }]) {
    const f = fixture({ context });
    const r = await f.run();
    assert.deepEqual(f.kinds(), ["base", "global", "policy"]);
    assert.equal(r.products, cached.products);
    assert.equal(r.shopify_catalog_results[0].catalog_variants.length, 1);
    assert.equal(r.shopify_catalog_results[0].product_id, undefined);
    assert.equal(r.metadata.discovery.partial, false);
    assert.equal(f.calls[1].args.currency, "USD");
    assert.equal(f.calls[1].args.strictDiscovery, true);
    assert(!JSON.stringify(f.calls[1]).includes("private"));
    assert(!JSON.stringify(f.calls[1]).includes(agent));
    assert(!cached.metadata);
    assert(f.surface.tools[0].inputSchema.properties.store_domain);
    delete f.env.MCP_FEDERATED_DISCOVERY_AGENT_IDS;
    assert.equal(await f.run(), cached);
    assert.equal(f.surface.tools[0].inputSchema.properties.store_domain, undefined);
  }
});

test("typed filters, other pages, market conflicts and sensitive queries stay off external sources", async () => {
  for (const changes of [{ currency: "CAD" }, { market: undefined }, { merchant_id: "other" },
    { page: 2 }, { price_min: 20 }, { in_stock_only: true }, { category: "cosmetics" },
    { page_size: 99 }, { agent_id: agent }, { page: "1" }, ...[
      "Blush under $50", "Blush user@example.org", "Blush +1 206 555 0199",
      "Cup cvv 123", "Tray OTP 1234", "call me about balm", "Cup access_token abc",
      "Product address 9 Street", "order id ABC", "Blush https://shop.example",
      "Blush pwd sunflower", "Blush 12 Fictional Lane", "Blush P.O. Box 54",
      "blush %3Atoken", "blush\u200btest", "test " + "a".repeat(200),
    ].map(query => ({ query }))]) {
    const f = fixture();
    assert.equal(await f.run({ ...args, ...changes }), cached);
    assert.deepEqual(f.kinds(), ["base"]);
  }
});

test("no provider on degraded, mixed, synthetic, wrong-agent or sandbox identities", async () => {
  for (const o of [{ context: { ...direct, auth_degraded: true } }, { context: { ...direct, auth_replayed: true } },
    { context: { ...direct, introspect_auth_source: "configured_service_key" } },
    { context: { auth_mode: "mcp_oauth", agent_id: agent, hostedAgentId: () => agent } },
    { env: { MCP_FEDERATED_DISCOVERY_AGENT_IDS: "*" } }, { synthetic: true }, { env: { PIVOTA_ENV: "sandbox" } }]) {
    const f = fixture(o);
    await f.run();
    assert(!f.kinds().includes("global"));
  }
});

test("a scoped request never falls through to the unscoped product list", async () => {
  const f = fixture({ env: { RECALL_SOURCE_AFFILIATE: "on" } });
  const r = await f.run({ ...args, store_domain: "store.example.com", brand: "Example" });
  assert.deepEqual(f.kinds(), ["base", "policy", "store", "policy"]);
  assert.deepEqual(r.products, []);
  assert.equal(r.shopify_catalog_results[0].source, "shopify_storefront");
  const g = fixture({ store: [] });
  assert.deepEqual((await g.run({ ...args, store_domain: "store.example.com" })).products, []);
  assert(!g.kinds().includes("global"));
  for (const v of ["user@host.invalid", "localhost", "169.254.169.254", "host.invalid/other", "https://store.example.com"]) {
    await assert.rejects(f.run({ ...args, store_domain: v }));
  }
  await assert.rejects(f.run({ ...args, brand: "Example", merchant_id: "other" }));
  await assert.rejects(f.run({ ...args, store_domain: "example.com", page: 2 }));
});

test("strict brand names enrich the query without broadening the match", async () => {
  const f = fixture();
  const r = await f.run({ ...args, brand: "Other" });
  assert.equal(f.calls[1].args.query, "Other " + query);
  assert.deepEqual(r.products, []);
  assert.equal(r.shopify_catalog_results, undefined);
});

test("missing evidence, exclusion, and errors refuse display", async () => {
  for (const policy of [() => ({ rows: [] }), () => { throw Error("private"); },
    () => ({ rows: [{ n: 1, allowed: true }, { n: 1, allowed: true }] }),
    (s, [d]) => ({ rows: d.map((x, i) => ({ n: i + 1, allowed: i !== 0 })) })]) {
    const f = fixture({ policy });
    const r = await f.run();
    assert.equal(r.shopify_catalog_results, undefined);
    assert(!JSON.stringify(r).includes("private"));
    const g = fixture({ policy });
    const scoped = await g.run({ ...args, store_domain: "store.example.com" });
    assert(!g.kinds().includes("store"));
    assert.deepEqual(scoped.products, []);
  }
});

test("a failed primary is never treated as a valid empty catalog", async () => {
  for (const error of [new Error("timeout"), ...["CATALOG_ACCESS_DENIED", "CATALOG_BUSY", "CATALOG_AUTH_UNAVAILABLE"]
    .map(code => new PivotaCommerceError(code))]) {
    const f = fixture({ base: async () => { throw error; } });
    await assert.rejects(f.run(), e => e === error);
    assert.deepEqual(f.kinds(), ["base"]);
  }
  for (const base of [{ success: false, products: [] }, { error: "denied", products: [] },
    { products: [], metadata: { upstream_status: 403 } }, { products: [], ucp: { status: "error" } }]) {
    const f = fixture({ base });
    assert.equal(await f.run(), base);
    assert.deepEqual(f.kinds(), ["base"]);
  }
});

test("verified timeout recovery is partial only and a busy primary suppresses extra work", async () => {
  const err = new PivotaCommerceError("CATALOG_SEARCH_TIMEOUT", { upstream_timeout: true });
  const base = async () => { throw err; };
  const r = await fixture({ base }).run();
  assert.equal(r.metadata.discovery.primary, "timeout");
  assert.equal(r.metadata.discovery.partial, true);
  assert(r.shopify_catalog_results);
  await assert.rejects(fixture({ base, search: [] }).run(), e => e === err);
  const f = fixture({ base: { products: [], metadata: { route_health: { external_seed_budget_reason: "capacity" } } } });
  await f.run();
  assert.deepEqual(f.kinds(), ["base"]);
});

test("late provider results cannot release a slot prematurely or leak after revocation", async () => {
  let resolve;
  const f = fixture({ maxMs: 25, search: () => new Promise(ok => { resolve = ok; }) });
  assert.equal((await f.run()).metadata.discovery.sources.supplemental, "timeout");
  assert(f.calls[1].args.signal.aborted);
  assert.equal((await f.run()).metadata.discovery.sources.supplemental, "overloaded");
  resolve([data]);
  const g = fixture({ search: () => { delete g.env.MCP_FEDERATED_DISCOVERY_AGENT_IDS; return [data]; } });
  assert.equal(await g.run(), cached);
});

test("one buyer cannot starve a second buyer on the same agent", async () => {
  let resolve;
  const f = fixture({ search: () => f.calls.filter(c => c.kind === "global").length === 1 ?
    new Promise(ok => { resolve = ok; }) : [data] });
  const first = f.run();
  await new Promise(ok => setImmediate(ok));
  assert((await f.run(args, "second")).shopify_catalog_results);
  resolve([data]);
  assert((await first).shopify_catalog_results);
});

test("UCP retains nested currency and a single seller constraint", async () => {
  const f = fixture({ dialect: "ucp", base: carryPrimaryDecision({ success: true, products: [] }, { products: [], ucp: { status: "success" } }) });
  const req = { meta: {}, catalog: { query, context: { address_country: "US", currency: "USD" } } };
  assert((await f.run(req)).shopify_catalog_results);
  assert((await f.run({ ...req, catalog: { ...req.catalog, filters: { shops: ["store.example.com"] } } })).shopify_catalog_results);
  assert.deepEqual(f.kinds(), ["base","global","policy","base","policy","store","policy"]);
});

test("affiliate rows are separate, policy-checked, limited and link only", async () => {
  const f = fixture({ env: { RECALL_SOURCE_AFFILIATE: "on", RECALL_AFFILIATE_GRANTS_JSON: grants, SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: "" },
    affiliate: [{ title: query, brand: "Example", source: "affiliate", product_url: "https://store.example.com/products/serum", merchant_domain: "store.example.com" }] });
  const r = await f.run();
  assert.deepEqual(f.kinds(), ["base", "affiliate", "policy"]);
  assert.equal(r.affiliate_catalog_results[0].price, undefined);
  assert.equal(r.affiliate_catalog_results[0].variant_id, undefined);
});

test("no verified buyer uses a shared duplicate key, while the agent cap still holds", async () => {
  const release = [];
  const f = fixture({ search: () => new Promise(resolve => release.push(resolve)) });
  const inFlight = Array.from({ length: 4 }, () => f.run(args, null));
  const fifth = await f.run(args, null);
  assert.equal(release.length, 4);
  assert.equal(fifth.metadata.discovery.sources.supplemental, "overloaded");
  release.forEach(resolve => resolve([data]));
  for (const result of await Promise.all(inFlight)) assert(result.shopify_catalog_results);
});

test("a disabled agent retains its prior stack, an enrolled replay cannot fall back to a live source", async () => {
  const off = fixture({ env: { MCP_FEDERATED_DISCOVERY_AGENT_IDS: "" } });
  assert.equal(await off.run(), cached);
  assert.deepEqual(off.kinds(), ["legacy"]);
  assert.equal(off.surface.tools[0].inputSchema.properties.store_domain, undefined);
  const replay = fixture({ context: { ...direct, auth_replayed: true } });
  assert.equal(await replay.run(), cached);
  await assert.rejects(replay.run({ ...args, store_domain: "store.example.com" }));
  assert.deepEqual(replay.kinds(), ["base"]);
});

test("a missing grant skips the affiliate source and a revoked grant suppresses its in-flight result", async () => {
  const opts = { RECALL_SOURCE_AFFILIATE: "on", SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: "" };
  const off = fixture({ env: opts });
  assert.equal(await off.run(), cached);
  assert.deepEqual(off.kinds(), ["base"]);
  const f = fixture({ env: { ...opts, RECALL_AFFILIATE_GRANTS_JSON: grants },
    affiliate: [{ title: query, brand: "Example", source: "affiliate", product_url: "https://store.example.com/products/serum", merchant_domain: "store.example.com" }],
    policy: () => {
      delete f.env.RECALL_AFFILIATE_GRANTS_JSON;
      return { rows: [{ n: 1, allowed: true }] };
    } });
  assert.equal(await f.run(), cached);
  assert.deepEqual(f.kinds(), ["base", "affiliate", "policy"]);
});

test("no broad results survive an unsuccessful primary or a scoped policy revocation", async () => {
  const scoped = { ...args, store_domain: "store.example.com" };
  const g = fixture({ base: { products: [], results: [{ title: "base" }], success: false } });
  await assert.rejects(g.run(scoped));
  assert.deepEqual(g.kinds(), ["base"]);
  const f = fixture({ policy: () => {
    delete f.env.SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS;
    return { rows: [{ n: 1, allowed: true }] };
  } });
  await assert.rejects(f.run(scoped));
  assert.deepEqual(f.kinds(), ["base", "policy"]);
});

// Either rollout can require a price marker. Pin the expected routes independently
// of the parser, including the marker-only rollout used before general search.
for (const [general, marker, allowNumeric] of [
  ["0", "0", false],
  ["0", "1", true],
  ["1", "0", true],
  ["1", "1", true],
]) {
  test(`supplemental budget routing: general=${general}, marker=${marker}`, async t => {
    for (const [key, value] of Object.entries({
      MCP_GENERAL_CATALOG_SEARCH_ENABLED: general,
      SEARCH_BUDGET_REQUIRE_MARKER: marker,
    })) {
      const prior = process.env[key];
      t.after(() => {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      });
      process.env[key] = value;
    }

    for (const [title, eligible] of [
      ["Liquid Blush Serum • #01 Fig", allowNumeric],
      ["Cobalt Racer Model 1/32", allowNumeric],
      ["blush under $50", false],
      ["Liquid Blush Serum • #01 Fig under $50", false],
      ["Cobalt Racer Model 1/32 under 50 USD", false],
      ["Liquid Blush Serum", true],
    ]) {
      for (const [dialect, context] of [
        ["mcp", direct],
        ["mcp", { auth_mode: "mcp_oauth", hostedAgentId: () => agent }],
        ["ucp", direct],
      ]) {
        const request = dialect === "mcp" ? { ...args, query: title } : {
          meta: {}, catalog: { query: title, context: { address_country: "US", currency: "USD" } },
        };
        const label = `${dialect} ${context.auth_mode} ${title}`;
        const f = fixture({ dialect, context, search: [] });
        const result = await f.run(request);
        assert.equal(result.products, cached.products, label);
        assert.deepEqual(f.kinds(), eligible ? ["base", "global"] : ["base"], label);
        if (eligible) assert.equal(f.calls[1].args.query, title, label);

        const ungranted = fixture({ dialect, context, env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: "" } });
        assert.equal(await ungranted.run(request), cached, label);
        assert.deepEqual(ungranted.kinds(), ["base"], label);
      }
    }
  });
}

test("an explicit primary lock, safety rule, denial or clarification prevents a supplemental read", async () => {
  for (const deny of [
    { search_decision: { decision_locked: true, final_decision: "products_returned" } },
    { search_decision: { final_decision: "clarify" } },
    { search_decision: { strict_empty_triggered: true } },
    { search_decision: { final_decision: "unknown_policy" } },
    { failure_class: "beauty_mainline_empty" },
    { search_quality_contract_applied: true },
    { route_health: { upstream_status: "503" } },
  ]) {
    const base = { ...cached, metadata: deny };
    const f = fixture({ base });
    assert.equal(await f.run(), base);
    const scoped = f.run({ ...args, store_domain: "store.example.com" });
    if (deny.route_health) await assert.rejects(scoped, { code: "CATALOG_BUSY" });
    else assert.deepEqual((await scoped).products, []);
    assert.deepEqual(f.kinds(), ["base", "base"]);
  }
  for (const query of ["tint without shimmer", "which balm for my rash", "safe serum for pregnancy",
    "best shade for oily skin", "tint for sensitive skin", "推荐护肤"]) {
    const f = fixture();
    await f.run({ ...args, query });
    assert.deepEqual(f.kinds(), ["base"]);
  }
});

test("an ordinary empty decision can still resolve a title", async () => {
  const f = fixture({ base: { products: [], metadata: { search_decision: {
    final_decision: "empty", catalog_match: "specific_miss", decision_locked: false,
  } } } });
  assert.equal((await f.run()).shopify_catalog_results.length, 1);
});

test("UCP drops sensitive primary fields without losing a locked decision", async () => {
  const { createCommerceToolSurface, ucpDialectSurface } = await import("../src/commerceToolSurface.js");
  const { primaryAllowsSupplement } = await import("../src/catalogPrimaryDecision.js");
  let locked = true;
  const surface = ucpDialectSurface(createCommerceToolSurface({
    async execute() {
      return { status: "success", products: [], metadata: {
        search_decision: { decision_locked: locked, decision_lock_reason: "internal-fixture" },
      } };
    },
  }, { cache: false }));
  for (const state of [true, false]) {
    locked = state;
    const result = await surface.callTool("search_catalog", { meta: { "ucp-agent": { profile: "https://client.example/profile" } }, catalog: {
      query, context: { address_country: "US", currency: "USD" },
    } }, { user_ref: "user_fixture", acp_session_id: "session_fixture" });
    assert.equal(primaryAllowsSupplement(result), !state);
    assert.doesNotMatch(JSON.stringify(result), /internal-fixture/);
  }
});

test("a valid scoped clarification never broadens the search or blames the arguments", async () => {
  for (const dialect of ["mcp", "ucp"]) {
    const scoped = query => dialect === "mcp" ? { ...args, query, store_domain: "store.example.com" }
      : { meta: {}, catalog: { query, context: { address_country: "US", currency: "USD" }, filters: { shops: ["store.example.com"] } } };
    const f = fixture({ dialect, base: { ...cached, clarification: { question: "unscoped advice" } } });
    for (const q of ["best shade for oily skin", "Liquid Blush Serum"]) {
      const answer = await f.run(scoped(q));
      assert.deepEqual(answer.products, []);
      assert.equal(answer.metadata.search_decision.final_decision, "clarify");
      assert.doesNotMatch(JSON.stringify(answer), /unscoped advice|Base/);
    }
    assert.deepEqual(f.kinds(), ["base"]);
  }
});

test("scoped beauty decisions preserve scope and typed errors through native and projected UCP", async () => {
  for (const dialect of ["mcp", "ucp"]) {
    const scoped = dialect === "mcp" ? { ...args, store_domain: "store.example.com" }
      : { meta: {}, catalog: { query, context: { address_country: "US", currency: "USD" },
        filters: { shops: ["store.example.com"] } } };
    for (const status of [200, 403, 500, 503, "504"]) {
      const primary = { ...cached, metadata: { search_quality_contract_applied: true, upstream_status: status } };
      const base = dialect === "mcp" ? primary :
        carryPrimaryDecision(primary, { ucp: { status: "success" }, products: cached.products });
      const f = fixture({ dialect, base });
      if (status === 200) {
        const answer = await f.run(scoped);
        assert.deepEqual(answer.products, []);
        assert.equal(answer.metadata.search_decision.final_decision, "clarify");
        assert.doesNotMatch(JSON.stringify(answer), /Base|ACCESS_DENIED|search_quality_contract/);
      } else await assert.rejects(f.run(scoped), { code: status === 403 ? "CATALOG_ACCESS_DENIED" : "CATALOG_BUSY" });
      assert.deepEqual(f.kinds(), ["base"]);
    }
  }
});

test("scoped vetoes with or without rows preserve the cause and close every supplemental path", async () => {
  for (const dialect of ["mcp", "ucp"]) {
    const scoped = dialect === "mcp" ? { ...args, brand: "Example" }
      : { meta: {}, catalog: { query, context: { address_country: "US", currency: "USD" },
        filters: { shops: ["store.example.com"] } } };
    for (const [fields, code] of [
      [{ pivot_contract_version: "internal-only" }],
      [{ low_quality_nonempty_detected: true }],
      [{ failure_class: "internal-only" }],
      [{ search_quality_contract_applied: "true" }],
      [{ error_code: "CATALOG_SEARCH_TIMEOUT" }, "CATALOG_SEARCH_TIMEOUT"],
      [{ error: { code: "CATALOG_AUTH_UNAVAILABLE" } }, "CATALOG_AUTH_UNAVAILABLE"],
      [{ upstream_status: 401 }, "CATALOG_ACCESS_DENIED"],
      [{ upstream_status: "403", failure_class: "internal-only" }, "CATALOG_ACCESS_DENIED"],
      ...[429, "500", 502, 503, 504, "599"].map(upstream_status => [{ upstream_status }, "CATALOG_BUSY"]),
    ]) {
      for (const products of [[], cached.products]) {
        for (const layer of ["root", "metadata", "search_decision", "route_health", "proxy_search_fallback"]) {
          const primary = { ...cached, products, ...(layer === "root" ? fields :
            { metadata: layer === "metadata" ? fields : { [layer]: fields } }) };
          const base = dialect === "mcp" ? primary :
            carryPrimaryDecision(primary, { ucp: { status: "success" }, products });
          const f = fixture({ dialect, base });
          if (code) await assert.rejects(f.run(scoped), { code });
          else {
            const answer = await f.run(scoped);
            assert.deepEqual(answer.products, []);
            assert.equal(answer.metadata.search_decision.final_decision, "clarify");
            assert.doesNotMatch(JSON.stringify(answer), /internal-only|Base|ACCESS_DENIED/);
          }
          assert.deepEqual(f.kinds(), ["base"]);
        }
      }
    }
  }
});

test("typed catalog errors survive a primary veto even with a generic 5xx", async () => {
  for (const code of ["CATALOG_SEARCH_TIMEOUT", "CATALOG_AUTH_UNAVAILABLE", "CATALOG_ACCESS_DENIED"]) {
    const f = fixture({ base: { ...cached, error: { code }, metadata: { upstream_status: 504 } } });
    await assert.rejects(f.run({ ...args, store_domain: "store.example.com" }), { code });
    assert.deepEqual(f.kinds(), ["base"]);
  }
});

test("scoped native and projected misses are terminal, never a retry instruction", async () => {
  for (const dialect of ["mcp", "ucp"]) {
    const scoped = dialect === "mcp" ? { ...args, brand: "Example" }
      : { meta: {}, catalog: { query, context: { address_country: "US", currency: "USD" },
        filters: { shops: ["store.example.com"] } } };
    for (const metadata of [{ failure_class: "beauty_mainline_empty" }]) {
      const value = { success: false, status: "failed", products: [], metadata };
      const base = dialect === "mcp" ? value : carryPrimaryDecision(value, { ucp: { status: "success" }, products: [] });
      const f = fixture({ dialect, base });
      const result = await f.run(scoped);
      assert.deepEqual(result.products, []);
      assert.equal(result.metadata.discovery.primary, "not_found");
      assert.doesNotMatch(JSON.stringify(result), /retry|busy|clarif/i);
      assert.deepEqual(f.kinds(), ["base"]);
    }
  }
});

test("terminal and degraded scoped responses keep their cause without returning broad rows", async () => {
  for (const [fields, code] of [
    [{ error: { code: "MARKET_NOT_SUPPORTED" } }, "MARKET_NOT_SUPPORTED"],
    [{ metadata: { upstream_status: 400 } }, "INVALID_ARGUMENTS"],
    [{ status: "degraded" }, "CATALOG_INCOMPLETE"],
    [{ metadata: { route_health: { status: "degraded" } } }, "CATALOG_INCOMPLETE"],
    [{ status: 400 }, "INVALID_ARGUMENTS"],
    [{ success: false, error: "internal-only" }, "CATALOG_INCOMPLETE"],
  ]) {
    const f = fixture({ base: { ...cached, ...fields } });
    await assert.rejects(f.run({ ...args, store_domain: "store.example.com" }), { code, retriable: false });
    assert.deepEqual(f.kinds(), ["base"]);
  }
});

test("routing off never converts a route failure into a completed miss or a new read", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const original = process.env[flag];
  t.after(() => { if (original == null) delete process.env[flag]; else process.env[flag] = original; });
  process.env[flag] = "0";
  for (const [status, code, expected] of [[400, "market_not_supported", "MARKET_NOT_SUPPORTED"],
    [400, null, "INVALID_ARGUMENTS"], [404, null, "CATALOG_INCOMPLETE"]]) {
    const error = new PivotaCommerceError(status === 404 ? "NO_MERCHANT_OFFER" : "MERCHANT_UNAVAILABLE",
      { operation: "find_products_multi", upstream_status: status, upstream_code: code });
    const f = fixture({ base: async () => { throw error; } });
    const reply = f.run({ ...args, store_domain: "store.example.com" });
    await assert.rejects(reply, { code: expected, retriable: false });
    await assert.rejects(f.run(), e => e === error);
    assert.deepEqual(f.kinds(), ["base", "base"]);
  }
});

test("scoped 404 recovery respects source grants, route uncertainty and negative seller evidence", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const original = process.env[flag];
  t.after(() => { if (original == null) delete process.env[flag]; else process.env[flag] = original; });
  process.env[flag] = "1";
  const store = { ...args, store_domain: "store.example.com" };
  for (const code of ["MERCHANT_UNAVAILABLE", "NO_MERCHANT_OFFER"]) {
    const base = async () => { throw new PivotaCommerceError(code, { operation: "find_products_multi", upstream_status: 404 }); };
    const f = fixture({ base });
    const hit = await f.run(store);
    assert.deepEqual(f.kinds(), ["base", "policy", "store", "policy"]);
    assert.equal(hit.metadata.discovery.partial, true);
    assert.equal(hit.metadata.discovery.primary, "unavailable");
    assert.equal(hit.shopify_catalog_results.length, 1);
    const miss = fixture({ base, store: [] });
    assert.equal((await miss.run(store)).metadata.discovery.partial, true);
    const denied = fixture({ base, policy: { rows: [{ n: 1, allowed: false }] } });
    assert.equal((await denied.run(store)).shopify_catalog_results, undefined);
    assert.deepEqual(denied.kinds(), ["base", "policy"]);
    const withheld = fixture({ base, withheld: true });
    const skipped = await withheld.run(store);
    assert.equal(skipped.metadata.discovery.primary, "unavailable");
    assert.equal(skipped.metadata.discovery.partial, true);
    assert.equal(skipped.metadata.discovery.sources.supplemental, "withheld");
    assert.deepEqual(withheld.kinds(), ["base"]);
  }
  for (const base of [{ success: false, products: [], error_code: "PRODUCT_NOT_FOUND" },
    { success: false, products: [], metadata: { route_health: { upstream_status: 404 } } }]) {
    const f = fixture({ base });
    const answer = await f.run({ ...args, brand: "Example" });
    assert.deepEqual(f.kinds(), ["base", "global", "policy"]);
    assert.equal(answer.metadata.discovery.partial, !base.error_code);
    assert.equal(answer.shopify_catalog_results[0].brand, "Example");
  }
  for (const metadata of [{ strict_empty: true }, { search_quality_contract_applied: true },
    { search_decision: { decision_locked: true } }, { fallback_attempted: true }]) {
    const f = fixture({ base: { upstream_status: 404, products: [], metadata } });
    await assert.rejects(f.run(store), { code: "CATALOG_INCOMPLETE" });
    assert.deepEqual(f.kinds(), ["base"]);
  }
});

test("explicit beauty recall failure is transient and never fans out", async () => {
  const base = { success: false, status: "failed", products: [], metadata: { failure_class: "beauty_primary_recall_failed" } };
  const f = fixture({ base });
  await assert.rejects(f.run({ ...args, brand: "Example" }), { code: "CATALOG_RECALL_FAILED", retriable: true });
  assert.deepEqual(f.kinds(), ["base"]);
});

test("scoped recall guidance survives wire shaping without exposing provider errors", async t => {
  const { createRemoteMcpAdapter } = await import("../src/remoteMcpAdapter.js");
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const original = process.env[flag];
  t.after(() => { if (original == null) delete process.env[flag]; else process.env[flag] = original; });
  const base = { success: false, products: [], error: { code: "BEAUTY_PRIMARY_RECALL_FAILED", message: "private fixture" },
    metadata: { failure_class: "beauty_primary_recall_failed" } };
  const f = fixture({ base });
  const adapter = createRemoteMcpAdapter(f.surface, { allowUnauthenticated: true });
  for (const mode of ["1", "0"]) {
    process.env[flag] = mode;
    const out = await adapter.handleJsonRpc({ body: { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "search_catalog", arguments: { ...args, brand: "Example" } } } });
    const result = out.body.result;
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private fixture/);
    const error = JSON.parse(result.content[0].text).error;
    assert.equal(error.code, "CATALOG_RECALL_FAILED");
    assert.equal(error.retriable, true);
    if (mode === "1") assert.deepEqual(result.structuredContent.error, error);
    else assert.equal(result.structuredContent, undefined);
  }
  assert.deepEqual(f.kinds(), ["base", "base"]);
});

test("404 cannot bypass access denial, explicit failure, exclusions or a missing source grant", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const original = process.env[flag];
  t.after(() => { if (original == null) delete process.env[flag]; else process.env[flag] = original; });
  process.env[flag] = "1";
  const scoped = { ...args, store_domain: "store.example.com" };
  const miss = { status: 404, products: [] };
  for (const [changes, code] of [
    [{ error_code: "CATALOG_ACCESS_DENIED" }, "CATALOG_ACCESS_DENIED"],
    [{ metadata: { route_health: { upstream_status: 403 } } }, "CATALOG_ACCESS_DENIED"],
    [{ error_code: "MARKET_NOT_SUPPORTED" }, "MARKET_NOT_SUPPORTED"],
    [{ products: [data] }, "CATALOG_INCOMPLETE"],
    [{ error: { code: "UNCLASSIFIED" } }, "CATALOG_INCOMPLETE"],
    [{ safety: { risk_level: "warn" } }, "CATALOG_INCOMPLETE"],
    [{ metadata: { external_seed_incomplete: true } }, "CATALOG_INCOMPLETE"],
  ]) {
    const f = fixture({ base: { ...miss, ...changes } });
    await assert.rejects(f.run(scoped), { code });
    assert.deepEqual(f.kinds(), ["base"]);
  }
  const unlisted = fixture({ base: miss, env: { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: "" } });
  await assert.rejects(unlisted.run(scoped));
  assert.deepEqual(unlisted.kinds(), []);
  const revoked = fixture({ base: miss, store: () => { revoked.env.MCP_FEDERATED_DISCOVERY_AGENT_IDS = ""; return [data]; } });
  await assert.rejects(revoked.run(scoped));
  assert.equal(revoked.kinds().includes("global"), false);
});

test("withheld scoped lookups preserve product misses and incomplete routes without a provider request", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const old = process.env[flag];
  t.after(() => { if (old == null) delete process.env[flag]; else process.env[flag] = old; });
  process.env[flag] = "1";
  for (const dialect of ["mcp", "ucp"]) {
    for (const missingRoute of [false, true]) {
      const raw = { success: false, products: [], ...(missingRoute ? { upstream_status: 404 } : { error_code: "PRODUCT_NOT_FOUND" }) };
      const base = dialect === "mcp" ? raw : carryPrimaryDecision(raw, { ucp: { status: "success" }, products: [] });
      const f = fixture({ dialect, base, withheld: true });
      const scoped = dialect === "mcp" ? { ...args, brand: "Example" } : { meta: {}, catalog: { query,
        context: { address_country: "US", currency: "USD" }, filters: { shops: ["store.example.com"] } } };
      const result = await f.run(scoped);
      assert.equal(result.metadata.discovery.primary, missingRoute ? "unavailable" : "not_found");
      assert.equal(result.metadata.discovery.partial, missingRoute);
      assert.equal(result.metadata.discovery.returned, 0);
      assert.deepEqual(result.products, []);
      assert.deepEqual(f.kinds(), ["base"]);
    }
  }
});

test("seller admission precedes the output limit in either seller order", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const old = process.env[flag];
  t.after(() => { if (old == null) delete process.env[flag]; else process.env[flag] = old; });
  process.env[flag] = "1";
  const denied = JSON.parse(JSON.stringify(data).replaceAll("store.example.com", "excluded.example.com")
    .replace("Product/451", "Product/452").replace("ProductVariant/11", "ProductVariant/12").replace("variant=11", "variant=12"));
  for (const dialect of ["mcp", "ucp"]) {
    const request = dialect === "mcp" ? { ...args, page_size: 1 } : {
      meta: { "ucp-agent": { profile: "https://client.example/profile" } },
      catalog: { query, context: { address_country: "US", currency: "USD" }, pagination: { limit: 1 } },
    };
    for (const search of [[data, denied], [denied, data]]) {
      for (const exclude of [true, false]) {
        const f = fixture({ dialect, search, policy: (sql, [domains]) => ({
          rows: domains.map((d, i) => ({ n: i + 1, allowed: !exclude || d === "store.example.com" })),
        }) });
        const answer = await f.run(request);
        assert.deepEqual(f.kinds(), ["base", "global", "policy"]);
        assert.equal(f.calls[1].args.limit, 10);
        assert.equal(answer.shopify_catalog_results?.length, 1);
        if (exclude) assert.doesNotMatch(JSON.stringify(answer), /excluded\.example/);
      }
    }
  }
});

test("mixed primary failures never authorize a store read in either dialect or routing mode", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const original = process.env[flag];
  t.after(() => { if (original == null) delete process.env[flag]; else process.env[flag] = original; });
  let checked = 0;
  for (const mode of ["0", "1"]) {
    process.env[flag] = mode;
    for (const dialect of ["mcp", "ucp"]) {
      const request = dialect === "mcp" ? { ...args, store_domain: "store.example.com" } : { meta: {}, catalog: {
        query, context: { address_country: "US", currency: "USD" }, filters: { shops: ["store.example.com"] },
      } };
      for (const miss of [{ error_code: "PRODUCT_NOT_FOUND" }, { upstream_status: 404 }]) {
        for (const scope of ["root", "metadata", "route_health", "proxy_search_fallback", "search_decision"]) {
          for (const [conflict, code = "CATALOG_INCOMPLETE"] of [
            [{ http_status: 403 }, "CATALOG_ACCESS_DENIED"], [{ http_status: 503 }, "CATALOG_BUSY"],
            [{ code: "CATALOG_SEARCH_TIMEOUT" }, "CATALOG_SEARCH_TIMEOUT"],
            [{ code: "MARKET_NOT_SUPPORTED" }, "MARKET_NOT_SUPPORTED"],
            [{ strict_empty: true }], [{ fallback_adopted: true }], [{ decision_locked: true }],
            [{ incomplete: true }], [{ partial: true }], [{ http_status: 409 }],
          ]) {
            const payload = scope === "root" ? conflict : { metadata: scope === "metadata" ? conflict : { [scope]: conflict } };
            const raw = { success: false, products: [], ...miss, ...payload };
            const base = dialect === "mcp" ? raw : carryPrimaryDecision(raw, { ucp: { status: "success" }, products: [] });
            const f = fixture({ dialect, base });
            await assert.rejects(f.run(request), { code }, JSON.stringify({ mode, dialect, raw }));
            assert.deepEqual(f.kinds(), ["base"]);
            checked++;
          }
        }
      }
    }
  }
  assert.equal(checked, 400);
});

test("withheld successful primary cannot expose a broad hit or report a scoped miss", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const old = process.env[flag];
  t.after(() => { if (old == null) delete process.env[flag]; else process.env[flag] = old; });
  process.env[flag] = "1";
  for (const dialect of ["mcp", "ucp"]) {
    for (const products of [[], cached.products]) {
      const base = dialect === "ucp" ? carryPrimaryDecision({ success: true, products }, { ucp: { status: "success" }, products }) : { success: true, products };
      const f = fixture({ dialect, base, withheld: true });
      const requests = dialect === "ucp" ? [{ meta: {}, catalog: { query,
        context: { address_country: "US", currency: "USD" }, filters: { shops: ["store.example.com"] } } }]
        : [{ ...args, brand: "Example" }, { ...args, store_domain: "store.example.com" }];
      for (const request of requests) {
        const answer = await f.run(request);
        assert.equal(answer.metadata.discovery.partial, true);
        assert.equal(answer.metadata.discovery.sources.supplemental, "withheld");
        assert.equal(answer.metadata.discovery.returned, 0);
        assert.deepEqual(answer.products, []);
        assert.doesNotMatch(JSON.stringify(answer), /Base|INVALID_ARGUMENTS/);
      }
      assert.deepEqual(f.kinds(), requests.map(() => "base"));
    }
  }
});

test("late disclosure changes discard scoped results without relaxing authorization", async t => {
  const flag = "MCP_GENERAL_CATALOG_SEARCH_ENABLED";
  const old = process.env[flag];
  t.after(() => { if (old == null) delete process.env[flag]; else process.env[flag] = old; });
  for (const mode of ["0", "1"]) {
    process.env[flag] = mode;
    for (const dialect of ["mcp", "ucp"]) {
      const request = dialect === "mcp" ? { ...args, store_domain: "store.example.com" }
        : { meta: {}, catalog: { query, context: { address_country: "US", currency: "USD" },
          filters: { shops: ["store.example.com"] } } };
      for (const revoke of [false, true]) {
        const options = { dialect, store: () => {
          options.withheld = true;
          if (revoke) f.env.MCP_FEDERATED_DISCOVERY_AGENT_IDS = "";
          return [data];
        } };
        const f = fixture(options);
        if (mode === "0" || revoke) await assert.rejects(f.run(request));
        else {
          const result = await f.run(request);
          assert.deepEqual(result.products, []);
          assert.equal(result.metadata.discovery.partial, true);
          assert.equal(result.metadata.discovery.sources.supplemental, "withheld");
          assert.doesNotMatch(JSON.stringify(result), /Base|Liquid Blush|shopify_catalog_results/);
        }
        assert.deepEqual(f.kinds().filter(k => ["global", "store", "affiliate"].includes(k)), ["store"]);
      }
    }
  }
});
