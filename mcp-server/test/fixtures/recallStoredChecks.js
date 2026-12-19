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
    const row = out.results[1];
    assert.deepEqual([row.source, row.product_url, row.buy_status, row.price, row.availability],
      [name, link.product_url, "link_only", null, null]);
    assert.doesNotMatch(JSON.stringify(logs), /balm|shop\.example|private|9876/i);
    const s = logs[0].sources.find((r) => r.name === name);
    assert.deepEqual([s.status, s.returned, s.kept], ["ok", 1, 1]);
  });

  test(name + ": duplicate keeps the own-index row and credits also_from", async () => {
    const source = factory(async () => ({ rows: [link] }), enabled);
    const own = { ...link, title: "Own", product_url: link.product_url + "?variant=1" };
    const broker = createRecallBroker({ sources: [
      source, { name: "own_index", kind: "stored", primary: true, search: async () => [own] },
    ] });
    const { items, sources } = await broker.recall(request);
    assert.deepEqual(items.map((r) => [r.title, r.also_from]), [["Own", [name]]]);
    assert.deepEqual([sources[1].returned, sources[1].kept], [1, 0]);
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
