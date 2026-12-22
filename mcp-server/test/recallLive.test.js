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

function search({ answer = { products: [] }, extras = [], reader, now, log, getSellerProof, handoff = true }) {
  const surface = {
    async callTool(_tool, _args, _session, options) {
      if (handoff) options?.searchRows?.[DEFER_OVERLAY]?.(true);
      return typeof answer === "function" ? answer(options) : answer;
    },
  };
  const door = recallServeSurface(surface, {
    env: { RECALL_SERVE_AGENT_IDS: agent, ...(getSellerProof && { RECALL_SELLER_PROOF: "on" }) },
    invokeContext: () => ({ auth_mode: "api_key", agent_id: agent }),
    getLiveReader: () => reader, extraSources: extras, log, now, getSellerProof,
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

// Shopify's answer for products whose option the buyer has not chosen, through the real catalog client.
async function catalogRows(products, query = "linen shirt") {
  const client = createHostShopifyCatalogClient({ env: {}, profileUrl: "https://agent.example/profile",
    fetchImpl: async () => Response.json({ result: { structuredContent: { ucp: { status: "success" }, products } } }) });
  const params = { query, market: "US", currency: "USD", includeBrand: true };
  return catalogItemsOf(await client.search(params), params);
}
const shopProduct = (n, sizes, { values = sizes, title = "Linen Shirt", count = sizes.length } = {}) => ({
  id: "gid://shopify/p/" + n, title, variant_count: count, options: [{ name: "Size", values: values.map((label) => ({ label })) }],
  variants: sizes.map((label, i) => ({
    id: `gid://shopify/ProductVariant/${n}0000${i}?shcgid=c&shclid=v${i}`, title: label, options: [{ name: "Size", label }],
    url: `https://shop${n}.example.com/products/shirt?variant=${n}0000${i}`, seller: { domain: `shop${n}.example.com` },
    price: { amount: 100, currency: "USD" }, availability: { available: true },
  })),
});
/** `stock`: variant id to [price, in stock]. A variant that is not in it gets no answer. */
function storeReader(stock, calls = [], extra = {}) {
  return { topK: 10, liveBudgetMs: 500, ...extra,
    async read(cards, market) {
      calls.push(cards.map((c) => c.source_variant_id));
      if (extra.wait) await extra.wait(cards);
      const at = new Date().toISOString();
      return cards.map((card) => {
        const [price, inStock] = stock[card.source_variant_id] || [];
        return price === undefined ? card : { ...card, price, price_source: "merchant_live", price_as_of: at,
          live_read: { status: "verified", variant_id: card.source_variant_id, checked_at: at, market, variant_in_stock: inStock } };
      });
    } };
}

test("each shown option gets its own store price, and the product a range over those in stock", async () => {
  const rows = await catalogRows([shopProduct(1, ["S", "M", "L"])]);
  const calls = [];
  const [row] = (await search({ answer: { products: [], shopify_catalog_results: rows },
    reader: storeReader({ 100000: [30, true], 100001: [25, true], 100002: [9, false] }, calls) })()).results;
  assert.deepEqual(calls, [["100000", "100001", "100002"]], "one call for the whole product");
  assert.deepEqual(row.catalog_variants.map((v) => [v.title, v.price?.amount, v.availability]),
    [["S", 30, "in_stock"], ["M", 25, "in_stock"], ["L", 9, "out_of_stock"]]);
  assert.deepEqual(row.price_range, { min: 25, max: 30, currency: "USD" }, "never the sold-out option's price");
  assert.ok(row.price_as_of);
  assert.deepEqual([row.price, row.availability, row.variant_id, row.buy_status, row.check, row.reasons],
    [null, null, undefined, "link_only", "options_checked", ["option_not_chosen"]]);
});

test("the order of the options changes nothing", async () => {
  const stock = { 100000: [30, true], 100001: [25, true] };
  const [forward, backward] = await Promise.all([false, true].map(async (reverse) => {
    const product = shopProduct(1, ["S", "M"]);
    if (reverse) product.variants.reverse();
    const [row] = (await search({ answer: { products: [], shopify_catalog_results: await catalogRows([product]) }, reader: storeReader(stock) })()).results;
    return [row.price, row.price_range, row.variant_id, row.buy_status, row.catalog_variants.map((v) => [v.title, v.price.amount]).sort()];
  }));
  assert.deepEqual(forward, [null, { min: 25, max: 30, currency: "USD" }, undefined, "link_only", [["M", 25], ["S", 30]]]);
  assert.deepEqual(backward, forward);
});

test("when not every shown option can be read, the order of the list still decides nothing", async () => {
  const labels = (n) => Array.from({ length: n }, (_, i) => "Size " + i);
  // Shown, the reader's limit, options read, options with no answer.
  for (const [shown, topK, read, silent] of [[12, 10, 0, 0], [15, 10, 0, 0], [5, 3, 0, 0], [10, 10, 10, 0], [10, 10, 10, 1]]) {
    const stock = Object.fromEntries(labels(shown).slice(0, shown - silent).map((_, i) => ["10000" + i, [10 + 5 * i, true]]));
    const [forward, backward] = await Promise.all([false, true].map(async (reverse) => {
      const product = shopProduct(1, labels(shown));
      if (reverse) product.variants.reverse();
      const calls = [];
      const [row] = (await search({ answer: { products: [], shopify_catalog_results: await catalogRows([product]) },
        reader: storeReader(stock, calls, { topK }) })()).results;
      assert.equal(calls.flat().length, read, `${shown} shown, limit ${topK}`);
      const priced = row.catalog_variants.filter((v) => v.price).map((v) => [v.title, v.price.amount]).sort();
      assert.equal(priced.length, read - silent);
      return [row.price, row.price_range, row.price_as_of === null, row.buy_status, row.check, row.reasons, priced];
    }));
    assert.deepEqual(backward, forward);
    assert.deepEqual(forward[1], read && !silent ? { min: 10, max: 55, currency: "USD" } : undefined);
  }
  // Every answered option is sold out, but one did not answer: the product is not called sold out.
  const [row] = (await search({ answer: { products: [], shopify_catalog_results: await catalogRows([shopProduct(1, ["S", "M"])]) },
    reader: storeReader({ 100000: [30, false] }) })()).results;
  assert.deepEqual([row.reasons, row.price_range], [["option_not_chosen"], undefined]);
});

test("a product that comes one way takes the store price itself", async () => {
  const [row] = (await search({ answer: { products: [], shopify_catalog_results: await catalogRows([shopProduct(1, ["One size"])]) },
    reader: storeReader({ 100000: [30, true] }) })()).results;
  assert.deepEqual(row.price, { amount: 30, currency: "USD" });
  assert.deepEqual([row.buy_status, row.check, row.variant_id, row.price_range], ["buyable", "live_verified", "100000", undefined]);
  assert.equal(new URL(row.product_url).searchParams.get("variant"), "100000");

  // One row of a product that lists more sizes, one whose seller states no count, and a request the only version does
  // not confirm.
  for (const rows of [await catalogRows([shopProduct(1, ["S"], { values: ["S", "M"] })]), await catalogRows([{ ...shopProduct(1, ["S"]), variant_count: undefined }]),
    await catalogRows([shopProduct(1, ["One size"])], "linen shirt size XL")]) {
    const [other] = (await search({ answer: { products: [], shopify_catalog_results: rows }, reader: storeReader({ 100000: [30, true] }) })()).results;
    assert.deepEqual([other.price, other.buy_status, other.price_range?.min], [null, "link_only", 30]);
  }
  // An answer that contradicts itself starts no read.
  const calls = [];
  await search({ answer: { products: [], shopify_catalog_results: await catalogRows([shopProduct(1, ["S"], { count: 5 })]) }, reader: storeReader({}, calls) })();
  assert.deepEqual(calls, []);
});

test("products with something in stock come first, and those shown sold out last", async () => {
  const rows = await catalogRows([shopProduct(1, ["S", "M"]), shopProduct(2, ["S", "M"]), shopProduct(3, ["S", "M"])]);
  const out = await search({ answer: { products: [], shopify_catalog_results: rows },
    reader: storeReader({ 100000: [30, false], 100001: [30, false], 300000: [20, false], 300001: [20, true] }) })();
  assert.deepEqual(out.results.map((r) => [r.merchant_domain, r.reasons[0]]), [
    ["shop3.example.com", "option_not_chosen"], ["shop2.example.com", "not_live_checked"], ["shop1.example.com", "shown_options_out_of_stock"],
  ]);
});

test("one store too slow to answer costs no other store its price", async () => {
  const many = Array.from({ length: 6 }, (_, i) => "Size " + i);
  const rows = await catalogRows([shopProduct(1, many), shopProduct(2, many)]);
  const started = Date.now();
  const out = await search({ answer: { products: [], shopify_catalog_results: rows },
    reader: storeReader(Object.fromEntries([1, 2].flatMap((n) => many.map((_, i) => [`${n}0000${i}`, [n * 10 + i, true]]))), [], { liveBudgetMs: 60,
      wait: (cards) => (cards[0].destination_url.includes("shop1") ? new Promise(() => {}) : null) }) })();
  assert.ok(Date.now() - started < 2000, "a store that never answers does not hold the search");
  assert.deepEqual(out.results.map((r) => [r.merchant_domain, r.price_range?.min]), [["shop2.example.com", 20], ["shop1.example.com", undefined]]);
});

test("the calls to stores stay bounded, however many options a product has", async () => {
  for (const [options, expected] of [[10, Array(10).fill(10)], [11, []]]) {
    const calls = [];
    const rows = await catalogRows(Array.from({ length: 12 }, (_, i) => shopProduct(i + 1, Array.from({ length: options }, (_, k) => "Size " + k))));
    await search({ answer: { products: [], shopify_catalog_results: rows }, reader: storeReader({}, calls) })();
    assert.deepEqual(calls.map((c) => c.length), expected);
  }
});

test("real store reader: requests one store gets for ten options of a product, and for two such products", async () => {
  const sizes = Array.from({ length: 10 }, (_, i) => "Size " + i);
  // The store's catalog answers, or refuses and each product page is read once instead.
  for (const answers of [true, false]) for (const count of [1, 2]) {
    const sent = { discovery: 0, lookup: [], page: [] };
    const products = Array.from({ length: count }, (_, i) => {
      const product = shopProduct(i + 1, sizes);
      for (const v of product.variants) {
        v.url = `https://shop.example.com/products/shirt-${i + 1}?variant=${v.id.match(/(\d+)\?/)[1]}`;
        v.seller.domain = "shop.example.com";
      }
      return product;
    });
    const ucpSearchReader = createUcpLiveSearchReader({ mode: "enforce", ucpClient: {
      async discoverEndpoint(base) { sent.discovery += 1; return { mcpEndpoint: base + "/api/ucp/mcp", status: 200 }; },
      async lookupCatalog(_, { ids }) {
        sent.lookup.push(ids.length);
        if (!answers) return { ok: false, status: 404, error: "refused" };
        return { ok: true, status: 200, response: { jsonrpc: "2.0", result: { content: [{ type: "text", text: JSON.stringify({
          products: [1, 2].map((n) => ({ handle: "shirt-" + n, variants: ids.filter((id) => id.includes(`/${n}0000`))
            .map((id) => ({ id, price: { amount: 1200, currency: "USD" }, availability: { available: true } })) })),
        }) }] } } };
      },
    } });
    const out = await search({ answer: { products: [], shopify_catalog_results: await catalogRows(products) }, reader: {
      topK: 10, liveBudgetMs: 1000,
      async read(cards, market, ms) {
        return (await overlayLiveMerchantSearchPrices({ products: cards }, { market, topK: 10, ucpSearchReader, recallLive: true,
          liveBudgetMs: ms, pageDeadlineMs: ms, async fetchImpl(url) { sent.page.push(String(url)); return new Response("", { status: 404 }); },
        })).products;
      },
    } })();
    assert.equal(sent.discovery, 1);
    assert.deepEqual(sent.lookup, Array(count).fill(10), "one lookup a product");
    assert.equal(sent.page.length, answers ? 0 : count, "one page a product");
    assert.deepEqual(out.results.map((r) => r.price_range?.min), Array(count).fill(answers ? 12 : undefined));
  }
});

test("a refused store loses every option price and its place, whether or not an option was needed", async () => {
  const rows = await catalogRows([shopProduct(1, ["S", "M"]), shopProduct(2, ["One size"]), shopProduct(3, ["S", "M"])]);
  const stock = { 100000: [30, true], 100001: [25, true], 200000: [40, true], 300000: [20, true], 300001: [600, true] };
  const asked = [];
  const getSellerProof = () => ({ baseUrl: "https://backend.example", opsIdentity: { getToken: async () => "a.b.c" },
    fetchImpl: async (_, init) => {
      const batch = JSON.parse(init.body);
      asked.push(...batch.map((b) => [b.host, b.total_minor]));
      return { ok: true, json: async () => batch.map(({ host, market }) => ({ host, market,
        ...(host.startsWith("shop3") ? { allowed: true, reason: "trial" } : { allowed: false, reason: "seller_blocked" }) })) };
    } });
  const out = await search({ answer: { products: [], shopify_catalog_results: rows }, reader: storeReader(stock), getSellerProof })();
  assert.deepEqual(asked.sort(), [["shop1.example.com", 2500], ["shop2.example.com", 4000], ["shop3.example.com", 2000]]);
  assert.deepEqual(out.results.map((r) => [r.merchant_domain, r.reasons[0]]), [
    ["shop3.example.com", "option_not_chosen"], ["shop1.example.com", "seller_blocked"], ["shop2.example.com", "seller_blocked"]]);
  for (const row of out.results.slice(1)) {
    assert.deepEqual([row.price, row.price_range, row.price_as_of, row.buy_status], [null, undefined, null, "link_only"]);
    for (const option of row.catalog_variants) assert.deepEqual([option.price, option.price_as_of, option.availability], [undefined, undefined, undefined]);
  }
});
