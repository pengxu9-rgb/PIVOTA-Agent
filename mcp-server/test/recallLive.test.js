// Real broker, UCP reader, storefront overlay and search view. Merchant transports and writes are local fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHostShopifyCatalogClient } from "../src/hostShopifyCatalogClient.js";
import { catalogItemsOf } from "../src/globalCatalogServeDoor.js";
import { recallServeSurface } from "../src/recallServeDoor.js";
import { DEFER_OVERLAY } from "../src/recallLive.js";
import { createUcpLiveSearchReader } from "../../src/services/ucpLiveOfferRead.js";
import { overlayLiveMerchantSearchPrices } from "../../src/services/liveMerchantSearchPrice.js";

const agent = "agent_0123456789abcdef";
const args = { market: "US", query: "cream" };
const listing = (shop, title, id) => ({
  title, product_url: "https://" + shop + ".example/products/tint?variant=" + id, price: 999, availability: "in_stock",
});

function search({ answer = { products: [] }, extras = [], reader, now, log, handoff = true }) {
  const surface = {
    async callTool(_tool, _args, _session, options) {
      if (handoff) options?.searchRows?.[DEFER_OVERLAY]?.(true);
      return typeof answer === "function" ? answer(options) : answer;
    },
  };
  const door = recallServeSurface(surface, {
    env: { RECALL_SERVE_AGENT_IDS: agent }, invokeContext: () => ({ auth_mode: "api_key", agent_id: agent }),
    getLiveReader: () => reader, extraSources: extras, log, now,
  });
  return (params = args) => door.callTool("search_catalog", params);
}

test("a fresh UCP answer can verify each source, including a catalog duplicate, with bounded timestamped writeback", async () => {
  const writes = [];
  const lookups = [];
  const logs = [];
  const priceCache = {
    priceCacheReadEnabled: () => true,
    lookupRecentPrices() { assert.fail("must bypass completed prices"); },
    recordVerifiedPrice: (entry) => writes.push(entry),
  };
  const reader = createUcpLiveSearchReader({
    mode: "enforce", priceCache,
    ucpClient: {
      async discoverEndpoint(base) { return { mcpEndpoint: base + "/api/ucp/mcp", status: 200 }; },
      async lookupCatalog(endpoint, { ids, context }) {
        const host = new URL(endpoint).hostname;
        lookups.push({ host, ids, context });
        const products = [{ handle: "tint", variants: ids.map((id) => ({
          id, price: { amount: 1200, currency: "USD" }, availability: { available: host !== "sold.example" },
        })) }];
        return { ok: true, status: 200, response: { jsonrpc: "2.0", result: {
          content: [{ type: "text", text: JSON.stringify({ products }) }],
        } } };
      },
    },
  });
  const own = { ...listing("own", "Tint", 123456), merchant_id: "m", product_id: "own-1", offer_id: "off-1" };
  const raw = { title: "Cream", id: "gid://shopify/Product/55", variant_count: 1,
    options: [{ name: "Size", values: [{ label: "50 ml" }] }], variants: [{
    seller: { domain: "catalog.example" },
    options: [{ name: "Size", label: "50 ml" }], url: listing("catalog", "Cream", 123457).product_url,
    id: "gid://shopify/ProductVariant/123457?shcgid=abc&shclid=xyz",
  }] };
  const params = { query: "Cream 50 ml", market: "US", currency: "USD", includeBrand: true };
  const client = createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example/profile",
    fetchImpl: async () => Response.json({ result: { structuredContent: {
      ucp: { status: "success" }, products: [raw],
    } } }) });
  const [catalog] = catalogItemsOf(await client.search(params), params);
  const run = search({
    answer: { products: [own], shopify_catalog_results: [
      catalog,
      { ...own, title: "dup", shcgid: "duplicate", catalog_variants: [
        { shopify_variant_id: "gid://shopify/ProductVariant/123456", catalog_list_price: 109, product_url: own.product_url },
      ] },
    ] },
    extras: [{ name: "feed", kind: "stored", search: () => [
      listing("feed", "Hand cream", 123458), listing("sold", "Cream", 123459),
    ] }],
    log: { info(line) { logs.push(line); } },
    reader: {
      topK: 5, liveBudgetMs: 500,
      async read(products, market, ms) {
        assert.ok(products.every((c) => c.price == null && !c.destination_url.includes("?")));
        const page = await overlayLiveMerchantSearchPrices({ products }, {
          market, topK: 5, ucpSearchReader: reader, priceCache, recallLive: true, liveBudgetMs: ms,
          fetchImpl() { throw new Error("offline"); },
        });
        return page.products;
      },
    },
  });
  for (let i = 1; i <= 2; i += 1) {
    const value = await run();
    assert.deepEqual(value.results.map((r) => r.merchant_domain),
      ["own.example", "catalog.example", "feed.example", "sold.example"]);
    assert.equal(value.counts.buyable, 3);
    assert.equal(value.results.at(-1).availability, "out_of_stock");
    assert.equal(value.results[0].shcgid, undefined);
    assert.equal(value.results[0].catalog_variants, undefined);
    assert.equal(value.results[0].offer_id, "off-1");
    assert.equal(value.results[1].shclid, "xyz");
    assert.ok(!JSON.stringify(value).includes("catalog_list_price"));
    for (const row of value.results) {
      assert.deepEqual(row.price, { amount: 12, currency: "USD" });
      assert.equal(row.check, "live_verified");
      const write = writes.findLast((w) => w.host === row.merchant_domain);
      assert.equal(row.variant_id, new URL(row.product_url).searchParams.get("variant"));
      assert.equal(write.read_at.toISOString(), row.price_as_of);
      assert.equal(write.writer, "search");
      assert.equal(write.market, "US");
      assert.equal(write.available, row.availability === "in_stock");
    }
    assert.equal(lookups.length, i * 4, "a previous lookup must never verify another search");
    assert.equal(writes.length, i * 4);
    assert.equal(logs.at(-1).sources.find((s) => s.name === "feed").live_passed, i * 2);
  }
  assert.ok(lookups.every((l) => l.context.address_country === "US"));
  assert.doesNotMatch(JSON.stringify(logs), /\.example|cream|tint|variant=123456|off-1/i);
});

test("storefront checks bypass the completed cache and require explicit stock for the selected variant", async () => {
  const calls = [];
  const writes = [];
  const run = search({
    answer: { products: [listing("a", "A", 123456), listing("b", "B", 223456), listing("c", "C", 323456)] },
    reader: {
      topK: 3, liveBudgetMs: 250,
      async read(products, market, ms) {
        const page = await overlayLiveMerchantSearchPrices({ products }, {
          market, topK: 3, liveBudgetMs: ms, recallLive: true,
          priceCache: { recordVerifiedPrice(entry) { writes.push(entry); } },
          async fetchImpl(url) {
            calls.push(url);
            const id = { "a.example": 123456, "b.example": 223456, "c.example": 323456 }[new URL(url).hostname];
            const variants = [{ id, price: "3.20", price_currency: "USD", available: id === 223456 ? undefined : id === 123456 }];
            return { ok: true, status: 200, async json() { return { product: { variants } }; } };
          },
        });
        return page.products;
      },
    },
  });
  for (let i = 1; i <= 2; i += 1) {
    const out = await run();
    assert.deepEqual(out.results.map((r) => [r.title, r.availability, r.price?.amount]), [
      ["A", "in_stock", 3.2], ["B", null, undefined], ["C", "out_of_stock", 3.2],
    ]);
    assert.equal(calls.length, i * 3);
    assert.equal(writes.length, i * 3);
    assert.ok(writes.every((w) => Date.parse(w.read_at) > 0));
  }
});

test("one handoff caps reads by store and search, drops late answers and probes a failing source less", async () => {
  const sizes = [];
  const calls = [];
  const logs = [];
  let t = 1000;
  const run = search({
    answer() {
      t += 4950;
      return { products: [listing("same", "A", 111111), listing("www.same", "B", 111112),
        listing("same", "C", 111113), listing("next", "D", 111114), listing("last", "E", 111115)] };
    },
    now: () => t,
    log: { info: (line) => logs.push(line) },
    reader: {
      topK: 3, liveBudgetMs: 1000,
      async read(cards, market, ms) {
        sizes.push([cards.length, ms]);
        calls.push(cards.map((c) => c.source_variant_id));
        t += ms + 1;
        const at = new Date(t).toISOString();
        return cards.map((card) => ({ ...card, price: 1, price_source: "live", price_as_of: at,
          live_read: { status: "verified", variant_id: card.source_variant_id, checked_at: at, market, variant_in_stock: true } }));
      },
    },
  });
  for (let i = 0; i < 2; i += 1) assert.equal((await run()).counts.buyable, 0);
  assert.deepEqual(sizes, [[3, 50], [1, 50]]);
  assert.deepEqual(calls[0], ["111111", "111112", "111114"]);
  assert.equal(logs.at(-1).sources[0].live_checks, 4);
  assert.equal(logs.at(-1).sources[0].live_passed, 0);
});

test("missing or cancelled handoff, missing market, filters and unsafe targets make no live call", async () => {
  let reads = 0;
  const reader = { topK: 1, liveBudgetMs: 100, read() { reads += 1; } };
  const answer = { products: [listing("a", "A", 111111)] };
  await search({ answer, reader, handoff: false })();
  await search({ reader, answer(opts) { opts.searchRows[DEFER_OVERLAY](false); return answer; } })();
  await search({ answer, reader })({ query: "a" });
  await search({ answer, reader })({ ...args, min_price: 100 });
  await search({ reader, answer: { products: [
    { ...listing("b", "B", 111111), merchant_domain: "other.example" },
    { ...listing("c", "C", 111111), source_variant_id: "222222" },
    { product_url: "https://127.0.0.1/products/abc" },
    { product_url: "https://shop.example/products/abc?variant=111111&selling_plan=222222" },
    { ...listing("held", "D", 111111), commerce_suppressed: true },
  ] } })();
  assert.equal(reads, 0);
});

test("a matching timestamp alone cannot authenticate an older producer or a serialized upstream row", async () => {
  const at = "2026-12-19T00:00:00.000Z";
  const out = await search({
    answer: { products: [{ ...listing("a", "A", 111111), price_source: "live", price_as_of: at, currency: "USD",
      live_read: { status: "verified", market: "US", checked_at: at, variant_in_stock: true } }] },
    now: () => Date.parse(at), handoff: false,
  })();
  assert.equal(out.results[0].price, null);
  assert.equal(out.results[0].check, "not_checked");
});

test("an explicit currency mismatch or conflicting variant cannot be overwritten by a page fallback", async () => {
  let pageReads = 0;
  const products = [listing("x", "X", 111111), listing("y", "Y", 222222)]
    .map((p) => ({ destination_url: p.product_url, currency: "USD" }));
  const { products: result } = await overlayLiveMerchantSearchPrices({ products }, {
    market: "US", topK: 2, recallLive: true,
    ucpSearchReader: {
      mode: "enforce", plan: () => new Map([[0, {}], [1, {}]]),
      readCards: async () => new Map([[0, { status: "currency_mismatch" }], [1, { status: "error", reason: "other_product" }]]),
    },
    async fetchImpl() { pageReads += 1; throw new Error("offline"); },
  });
  assert.equal(pageReads, 0);
  assert.deepEqual(result, products);
});

test("producer position interleaves semantic and literal matches before live selection", async () => {
  const probes = [];
  const run = search({
    answer: { products: [listing("z", "Moisturizer", 123456), listing("b", "Night treatment", 123457)],
      shopify_catalog_results: [listing("y", "Hydrating lotion", 123458)] },
    extras: ["shopline", "affiliate"].map((name) => ({ name, kind: "stored", search: () => [
      listing(name, "Cream jar", 123459), listing(name + "2", "Cream", 123460),
    ] })),
    reader: { topK: 4, liveBudgetMs: 200, read(cards) { probes.push(...cards); return []; } },
  });
  const out = await run();
  assert.deepEqual(probes.map((p) => new URL(p.destination_url).hostname),
    ["z.example", "shopline.example", "b.example", "shopline2.example"],
    "unbound catalog and affiliate rows remain visible but cannot initiate merchant reads");
  assert.deepEqual(out.results.map((p) => p.merchant_domain), [
    "z.example", "y.example", "shopline.example", "affiliate.example", "b.example", "shopline2.example", "affiliate2.example",
  ]);
});

test("conflicting storefront handle or GraphQL identity cannot verify or populate the price cache", async () => {
  const products = ["one", "two"].map(shop => ({
    destination_url: "https://" + shop + ".example/products/tint", currency: "USD", source_variant_id: "123456",
  }));
  let calls = 0;
  const writes = [];
  const page = await overlayLiveMerchantSearchPrices({ products }, {
    market: "US", topK: 2, liveBudgetMs: 250, recallLive: true,
    priceCache: { recordVerifiedPrice(entry) { writes.push(entry); } },
    async fetchImpl(url) {
      calls++;
      const wrong = new URL(url).hostname === "one.example";
      return { ok: true, status: 200, async json() { return { product: {
        handle: wrong ? "wrong" : "tint", variants: [{ id: 123456, price: "3.20", price_currency: "USD",
          available: true, admin_graphql_api_id: "gid://shopify/ProductVariant/" + (wrong ? "123456" : "123457") }],
      } }; } };
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(writes, []);
  assert.ok(page.products.every(p => !p.live_read && p.price == null));
});
