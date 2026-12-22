import { test } from "node:test";
import assert from "node:assert/strict";

import { createRecallBroker } from "../../src/recallBroker.js";
import { SEARCH_CURSOR_EXAMPLE, ucpToNativeToolArgs } from "../../src/ucpArgumentAdapter.js";
import { recallServeSurface } from "../../src/recallServeDoor.js";

const request = { query: "balm", market: "US" };
const agent = "agent_0123456789abcdef";
const link = { title: "Lip Balm", merchant_domain: "shop.example", product_url: "https://shop.example/products/balm" };

function door(source, logs = [], products = []) {
  const view = recallServeSurface({ callTool: async () => ({ products }) }, {
    env: { RECALL_SERVE_AGENT_IDS: agent },
    invokeContext: () => ({ auth_mode: "api_key", agent_id: agent }),
    extraSources: [source],
    log: { info: (line) => logs.push(line) },
  });
  return (args = request) => view.callTool("search_catalog", args);
}

export function checkStoredSource(name, factory, config = {}) {
  const flag = "RECALL_SOURCE_" + name.toUpperCase();
  const enabled = { ...config, [flag]: "on" };

  test(name + ": dark by default, read per call, never in the partner sandbox", async () => {
    const env = { ...config };
    let calls = 0;
    const logs = [];
    const source = factory(async () => { calls++; return { rows: [link] }; }, env);
    const search = door(source, logs);
    assert.equal((await search()).results.length, 0);
    assert.ok(!logs[0].sources.some((s) => s.name === name));
    env[flag] = "on";
    assert.equal((await search()).results.length, 1);
    await source.search({ query: "", market: "US" });
    await source.search({ query: "x", market: "" });
    await source.search({ query: "x", market: "ZZ" });
    env.PIVOTA_ENV = "sandbox";
    await search();
    delete env.PIVOTA_ENV;
    env[flag] = "off";
    await search();
    assert.equal(calls, 1);
  });

  test(name + ": no read on scoped, filtered or paginated native and mapped UCP searches", async () => {
    let calls = 0;
    const search = door(factory(async () => { calls++; return { rows: [link] }; }, enabled));
    for (const filter of [
      { merchant_id: "specific" }, { category: "a" }, { price_min: 0 }, { price_max: 1 }, { currency: "GBP" },
      { in_stock_only: true }, { page: 2 }, { page_size: 1 }, { cursor: "next" },
    ]) await search({ ...request, ...filter });
    for (const filter of [{ filters: { available: true } }, { pagination: { limit: 1 } },
      { pagination: { cursor: SEARCH_CURSOR_EXAMPLE } }]) {
      await search(ucpToNativeToolArgs({ id: "search_catalog" }, {
        meta: { "ucp-agent": { profile: "https://agent.example/.well-known/ucp-agent" } },
        catalog: { query: "balm", context: { address_country: "US" }, ...filter },
      }));
    }
    assert.equal(calls, 0);
  });

  test(name + ": only safe same-seller links, no price or private payload in the answer or log", async () => {
    const logs = [];
    const source = factory(async () => ({ rows: [
      { ...link, price_source: "live", price: 9876, availability: "in_stock", body: "private" },
      ...["http://shop.example/a", "https://other.example/a", "https://u:p@shop.example/a",
        "https://shop.example:8888/a", null].map((product_url) => ({ ...link, product_url })),
      { ...link, merchant_domain: "127.0.0.1", product_url: "https://127.0.0.1/page" },
    ] }), enabled);
    assert.deepEqual(await source.search(request), [link]);
    const out = await door(source, logs, [
      { product_url: "https://other.example/stored" },
      { product_url: "https://other.example/live", price_source: "live", price: 1, currency: "USD" },
    ])();
    const row = out.results.find((r) => r.source === name);
    assert.deepEqual([row.source, row.product_url, row.buy_status, row.price, row.availability],
      [name, link.product_url, "link_only", null, null]);
    assert.doesNotMatch(JSON.stringify(logs), /balm|shop\.example|private|9876/i);
    const s = logs[0].sources.find((r) => r.name === name);
    assert.deepEqual([s.status, s.returned, s.kept], ["ok", 1, 1]);
  });

  test(name + ": removes path tracking without changing the listing or its case", async () => {
    const rows = [
      "/Products/Balm;jsessionid=abc/detail?utm_campaign=x",
      "/ref=promo/Products/Balm/ref=source/detail",
      "/Products/Balm/detail%3Futm_source%3Daffiliate%26click%3Did",
      "/Products/Balm;JSESSIONID=ABC/detail%3fUTM_medium=link#frag",
      "/Products/Balm;sid=abc/detail%3Fgclid%3Dabc%26utm_source%3Dx",
      "/Products/Balm/detail;SID=abc", "/Products/Balm/detail%3fgclid=abc",
      "/;sid=only", "/%3fgclid%3Donly", "/ref=only", "/;jsessionid=only", "/%3Futm_source=only",
    ].map((path) => ({ ...link, product_url: "https://shop.example" + path }));
    const source = factory(async () => ({ rows }), enabled);
    assert.deepEqual(await source.search(request),
      Array(7).fill({ ...link, product_url: "https://shop.example/Products/Balm/detail" }));
  });

  test(name + ": strips tracking and keeps an unambiguous storefront variant internal", async () => {
    const logs = [];
    const source = factory(async () => ({ rows: [
      { ...link, source_variant_id: "feed-sku", product_url: link.product_url + "?utm_source=x&variant=456789123&aff_id=y#ref" },
      ...["?variant=xx", "?variant=1", "?variant=123456&variant=654321", "?variant=", "?selling_plan=123456", "#/detail", "#!detail"]
        .map((suffix) => ({ ...link, product_url: link.product_url + suffix })),
    ] }), enabled);
    assert.deepEqual(await source.search(request), [{ ...link, source_variant_id: "456789123" }]);
    const out = await door(source, logs)();
    assert.equal(out.results.find((r) => r.source === name).product_url, link.product_url);
    // The note names the field to send for a Shopify option. No row and no log carries a variant.
    const { note, ...answer } = out;
    assert.doesNotMatch(JSON.stringify([answer, logs]), /utm_source|456789123|variant_id|feed-sku|aff_id|#ref/);
    assert.doesNotMatch(note, /utm_source|456789123|feed-sku|aff_id|#ref/);
  });

  test(name + ": keeps exactly the listing keys required by the seller", async () => {
    const listing = { ...link, merchant_domain: "global.oliveyoung.com",
      product_url: "https://global.oliveyoung.com/product/detail" };
    const source = factory(async () => ({ rows: [
      { ...link, source_variant_id: "123", product_url: link.product_url + "?prdtNo=42&next=redirect&clickid=123" },
      ...["?clickid=x&prdtNo=GA123&utm_id=y#fragment", "?prdtNo=GA456", "?prdtNo=GA2&prdtNo=GA3", "?prdtNo=GA4&prdtNo=", "?prdtNo=%20", ""]
        .map((suffix) => ({ ...listing, product_url: listing.product_url + suffix })),
    ] }), enabled);
    const pages = ["GA123", "GA456"].map(id => listing.product_url + "?prdtNo=" + id);
    assert.deepEqual(await source.search(request), [link, ...pages.map(product_url => ({ ...listing, product_url }))]);
    const own = { ...listing, product_url: pages[0] + "&utm_source=own" };
    const broker = createRecallBroker({ sources: [
      source, { name: "own_index", kind: "stored", primary: true, search: async () => [own] },
    ] });
    const { items } = await broker.recall(request);
    assert.deepEqual(items.map(r => [r.product_url, r.also_from]), [
      [own.product_url, [name]], [link.product_url, []], [pages[1], []],
    ]);
  });

  test(name + ": duplicate keeps the own-index row and credits also_from", async () => {
    const source = factory(async () => ({ rows: [link] }), enabled);
    const own = { ...link, title: "Own", product_url: link.product_url + "?utm_source=own" };
    const broker = createRecallBroker({ sources: [
      source, { name: "own_index", kind: "stored", primary: true, search: async () => [own] },
    ] });
    const { items, sources } = await broker.recall(request);
    assert.deepEqual(items.map((r) => [r.title, r.also_from]), [["Own", [name]]]);
    assert.deepEqual([sources[1].returned, sources[1].kept], [1, 0]);
  });

  test(name + ": catalog and own rows share the inner search budget beyond the adapter deadline", async () => {
    const source = factory(async () => ({ rows: [link] }), enabled);
    let calls = 0;
    const catalog = { title: "Other balm", merchant_domain: "catalog.example",
      product_url: "https://catalog.example/products/other", source: "shopify_global_catalog" };
    const view = recallServeSurface({ async callTool() {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { products: [], shopify_catalog_results: [catalog] };
    } }, {
      env: { RECALL_SERVE_AGENT_IDS: agent }, extraSources: [source],
      invokeContext: () => ({ auth_mode: "api_key", agent_id: agent }),
    });
    const out = await view.callTool("search_catalog", request);
    assert.equal(calls, 1);
    assert.equal(out.results.find((r) => r.source === catalog.source).product_url, catalog.product_url);
    assert.equal(out.results.find((r) => r.source === name).product_url, link.product_url);
  });

  test(name + ": drops a late result at the adapter deadline", async () => {
    const logs = [];
    let finish;
    const source = factory(() => new Promise((resolve) => { finish = resolve; }), enabled);
    const out = await door({ ...source, timeoutMs: 10 }, logs)();
    finish({ rows: [link] });
    assert.deepEqual(out.results, []);
    const s = logs[0].sources.find((r) => r.name === name);
    assert.deepEqual([s.status, s.timeouts, s.kept], ["timeout", 1, 0]);
  });

  test(name + ": three failures open its breaker across real door calls", async () => {
    let calls = 0;
    const logs = [];
    const search = door(factory(async () => { calls++; throw new Error("private"); }, enabled), logs);
    for (let i = 0; i < 4; i++) await search();
    assert.equal(calls, 3);
    const s = logs[3].sources.find((r) => r.name === name);
    assert.deepEqual([s.status, s.calls, s.errors, s.skipped_open], ["open", 3, 3, 1]);
    assert.doesNotMatch(JSON.stringify(logs), /private/);
  });
}
