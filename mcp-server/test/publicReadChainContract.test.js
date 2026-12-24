// The search -> get_product chain contract: an id the public surface advertises must be one get_product can
// resolve. Measured broken on prod 2026-07-25 (22 of 99 results across 14 queries were unresolvable ids; for
// "serum", 9 of the top 10), which also made pivota-protocol's conformance suite red.

import test from "node:test";
import assert from "node:assert/strict";

import { createPublicReadToolSurface } from "../src/publicReadToolSurface.js";
import { ToolValidationError } from "../src/commerceToolSurface.js";

// A search row shaped like the raw find_products_multi rows the filter sees (pre-projection).
function row(id, extra = {}) {
  return {
    pivota_signature_id: id,
    product_id: id,
    title: `Title ${id}`,
    brand: "Brand",
    price: 10,
    currency: "USD",
    ...extra,
  };
}

function executorReturning(products, { onCall } = {}) {
  return {
    async execute(opId, params) {
      if (onCall) onCall(opId, params);
      return { products, total: 75, page: 1 };
    },
  };
}

// Resolvable = anything whose id starts with sig_live. Everything else is a dead id.
const filterLiveOnly = async (rows) => {
  const kept = rows.filter((r) => String(r.pivota_signature_id || "").startsWith("sig_live"));
  return { kept, droppedCount: rows.length - kept.length };
};

test("search_catalog drops ids that detail cannot resolve", async () => {
  const surface = createPublicReadToolSurface(
    executorReturning([row("sig_live_a"), row("sig_dead_b"), row("sig_live_c")]),
    { filterChainResolvableRows: filterLiveOnly },
  );
  const out = await surface.callTool("search_catalog", { query: "serum", page_size: 10 });
  assert.deepEqual(
    out.products.map((p) => p.product_id),
    ["sig_live_a", "sig_live_c"],
    "the unresolvable id must not be advertised",
  );
});

test("filtering backfills the page from the deeper pool instead of shrinking it", async () => {
  // 9 dead rows ranked above 11 live ones — the measured "serum" shape. A filter applied after the page was
  // already cut to 10 would return 1 result; applied before the slice it must return a full page of 10.
  const products = [
    ...Array.from({ length: 9 }, (_, i) => row(`sig_dead_${i}`)),
    ...Array.from({ length: 11 }, (_, i) => row(`sig_live_${i}`)),
  ];
  const surface = createPublicReadToolSurface(executorReturning(products), {
    filterChainResolvableRows: filterLiveOnly,
  });
  const out = await surface.callTool("search_catalog", { query: "serum", page_size: 10 });
  assert.equal(out.products.length, 10, "page must backfill to the requested size");
  assert.ok(
    out.products.every((p) => p.product_id.startsWith("sig_live")),
    "no dead id may survive the backfill",
  );
});

test("upstream is asked for the over-fetch ceiling, not the caller's page_size", async () => {
  const seen = [];
  const surface = createPublicReadToolSurface(
    executorReturning([row("sig_live_a")], { onCall: (_op, params) => seen.push(params) }),
    { filterChainResolvableRows: filterLiveOnly },
  );
  await surface.callTool("search_catalog", { query: "serum", page_size: 3 });
  assert.equal(
    seen[0]?.payload?.search?.page_size,
    20,
    "must over-fetch so the filter has rows to backfill from",
  );
});

// An upstream that pages as the search does: `page` in units of `page_size`, at most 200 rows deep.
function pagingExecutor(products, seen = []) {
  return {
    async execute(_op, params) {
      const { page = 1, page_size: size = 20 } = params.payload.search;
      seen.push([page, size]);
      if (page * size > 200) throw new Error("window exceeded");
      return { products: products.slice((page - 1) * size, page * size), total: products.length, page };
    },
  };
}
const idsOf = (out) => out.products.map((p) => p.product_id);

test("a later page begins after the last product shown on the one before it", async () => {
  // Rows 2, 3 and 12 are dead: page 1 of 10 is filled up to row 12, and row 13 is the last one it shows. Asked by its number, page 2
  // would begin at row 11 and show rows 11 and 13 again.
  const dead = new Set([2, 3, 12]);
  const rows = Array.from({ length: 37 }, (_, i) => row(`sig_${dead.has(i + 1) ? "dead" : "live"}_${i + 1}`));
  const shown = rows.map((r) => r.product_id).filter((id) => id.startsWith("sig_live"));
  const seen = [];
  const surface = createPublicReadToolSurface(pagingExecutor(rows, seen), { filterChainResolvableRows: filterLiveOnly });
  const pages = [];
  for (const page of [1, 2, 3, 4, 5]) pages.push(await surface.callTool("search_catalog", { query: "serum", page, page_size: 10 }));
  assert.deepEqual(pages.map(idsOf), [shown.slice(0, 10), shown.slice(10, 20), shown.slice(20, 30), shown.slice(30), []]);
  assert.deepEqual(pages.map((p) => [p.page, p.page_size, p.total]), [1, 2, 3, 4, 5].map((page) => [page, 10, 37]));
  // One upstream search per page, each from the top.
  assert.deepEqual(seen, [[1, 20], [1, 30], [1, 40], [1, 50], [1, 60]]);
  assert.equal(pages[4].empty_reason, "no_match", "past the end of the list nothing was withheld");
});

test("a later page without a page_size, or with one above the tier's own, goes by the size that is shown", async () => {
  const rows = Array.from({ length: 60 }, (_, i) => row(`sig_live_${i}`));
  const all = rows.map((r) => r.product_id);
  const surface = createPublicReadToolSurface(pagingExecutor(rows), { filterChainResolvableRows: filterLiveOnly });
  assert.deepEqual(idsOf(await surface.callTool("search_catalog", { query: "serum", page: 2 })), all.slice(10, 20));
  assert.deepEqual(idsOf(await surface.callTool("search_catalog", { query: "serum", page: 2, page_size: 50 })), all.slice(20, 40));
});

test("a row the projection cannot show takes no place on a page", async () => {
  // No id, title or brand: there is nothing to show, and the first page is filled past it.
  const rows = Array.from({ length: 24 }, (_, i) => row(`sig_live_${i}`, i === 4 ? { title: "", brand: "", product_id: null, pivota_signature_id: null } : {}));
  const all = rows.map((r) => r.product_id).filter(Boolean);
  const surface = createPublicReadToolSurface(pagingExecutor(rows));
  const [one, two] = [await surface.callTool("search_catalog", { query: "serum", page_size: 10 }), await surface.callTool("search_catalog", { query: "serum", page: 2, page_size: 10 })];
  assert.deepEqual([...idsOf(one), ...idsOf(two)], all.slice(0, 20));
});

test("a later page whose own rows were all withheld says so", async () => {
  const rows = Array.from({ length: 14 }, (_, i) => row(`sig_${i < 10 ? "live" : "dead"}_${i}`));
  const surface = createPublicReadToolSurface(pagingExecutor(rows), { filterChainResolvableRows: filterLiveOnly });
  const out = await surface.callTool("search_catalog", { query: "serum", page: 2, page_size: 10 });
  assert.deepEqual([idsOf(out), out.empty_reason], [[], "filtered_out"]);
});

test("later pages examine their own rows too, and end at the first hundred products", async () => {
  const probed = [];
  const rows = Array.from({ length: 300 }, (_, i) => row(`sig_live_${i}`));
  const seen = [];
  const surface = createPublicReadToolSurface(pagingExecutor(rows, seen), {
    filterChainResolvableRows: async (list) => { probed.push(list.length); return { kept: list, droppedCount: 0 }; },
  });
  const at = async (page) => idsOf(await surface.callTool("search_catalog", { query: "serum", page, page_size: 10 }));
  assert.deepEqual(await at(8), rows.slice(70, 80).map((r) => r.product_id));
  assert.deepEqual(await at(10), rows.slice(90, 100).map((r) => r.product_id));
  assert.deepEqual([seen, probed], [[[1, 90], [1, 110]], [90, 110]]);
  // Past them: refused with what to do instead, and nothing is searched or probed.
  await assert.rejects(() => at(11), (err) => err instanceof ToolValidationError && /first 100 products.*Narrow the search/.test(err.message));
  await assert.rejects(() => surface.callTool("search_catalog", { query: "serum", page: 6, page_size: 50 }), ToolValidationError);
  assert.deepEqual([seen.length, probed.length], [2, 2]);
});

test("a later page is marked for the search, a first one is not, and no caller can send the mark", async () => {
  const seen = [];
  const surface = createPublicReadToolSurface(executorReturning([row("sig_live_a")], { onCall: (_op, params) => seen.push(params.payload.search.shown_before) }));
  for (const page of [undefined, 1, 2, 3]) await surface.callTool("search_catalog", { query: "serum", page_size: 10, ...(page ? { page } : {}) });
  assert.deepEqual(seen, [undefined, undefined, 10, 20]);
  await assert.rejects(() => surface.callTool("search_catalog", { query: "serum", shown_before: 10 }), /unknown argument/);
  assert.equal(seen.length, 4);
});

test("page 1 stated explicitly still over-fetches", async () => {
  const seen = [];
  const surface = createPublicReadToolSurface(
    executorReturning([row("sig_live_a")], { onCall: (_op, params) => seen.push(params) }),
    { filterChainResolvableRows: filterLiveOnly },
  );
  await surface.callTool("search_catalog", { query: "serum", page: 1, page_size: 10 });
  assert.equal(seen[0]?.payload?.search?.page_size, 20);
});

test("caller's page_size still bounds the returned page", async () => {
  const surface = createPublicReadToolSurface(
    executorReturning(Array.from({ length: 20 }, (_, i) => row(`sig_live_${i}`))),
    { filterChainResolvableRows: filterLiveOnly },
  );
  const out = await surface.callTool("search_catalog", { query: "serum", page_size: 3 });
  assert.equal(out.products.length, 3, "over-fetch must not leak into the caller's page size");
});

test("rows past the probe cap are truncated, never passed through unexamined", async () => {
  // 100 rows, all "live" by the filter's rule. Only the first 40 may be probed; the remaining 60 must be
  // dropped rather than silently admitted — an unexamined row reaching the page is the original bug.
  const probed = [];
  const surface = createPublicReadToolSurface(
    executorReturning(Array.from({ length: 100 }, (_, i) => row(`sig_live_${i}`))),
    {
      filterChainResolvableRows: async (rows) => {
        probed.push(rows.length);
        return { kept: rows, droppedCount: 0 };
      },
    },
  );
  const out = await surface.callTool("search_catalog", { query: "serum", page_size: 20 });
  assert.equal(probed[0], 40, "must not probe more than the cap");
  assert.ok(out.products.length <= 20);
  assert.ok(
    out.products.every((p) => Number(p.product_id.split("_").pop()) < 40),
    "no row from beyond the examined window may be advertised",
  );
});

test("no filter injected leaves the result exactly as before", async () => {
  const surface = createPublicReadToolSurface(
    executorReturning([row("sig_live_a"), row("sig_dead_b")]),
  );
  const out = await surface.callTool("search_catalog", { query: "serum", page_size: 10 });
  assert.equal(out.products.length, 2, "the filter is opt-in; without it behaviour is unchanged");
});

test("a filter that throws must not blank the search (fail-open is the caller's job, errors propagate)", async () => {
  // The injected production filter swallows per-row errors and keeps the row. This pins that the surface does
  // not silently turn a filter fault into an empty page by catching it here.
  const surface = createPublicReadToolSurface(executorReturning([row("sig_live_a")]), {
    filterChainResolvableRows: async () => {
      throw new Error("db down");
    },
  });
  await assert.rejects(
    () => surface.callTool("search_catalog", { query: "serum", page_size: 10 }),
    /db down/,
  );
});

test("a page the chain filter could only fail open on is cached on the SHORT clock, not the normal one", async () => {
  // The filter kept rows it could not check (database unavailable). That page may advertise dead ids and
  // must not be replayed for the normal 10-minute clock once the database is back.
  process.env.PUBLIC_READ_EMPTY_TTL_MS = "1";
  let calls = 0;
  let failOpen = true;
  const filter = async (rows) => (failOpen
    ? { kept: rows, droppedCount: 0, failedOpenCount: rows.length }
    : filterLiveOnly(rows));
  const surface = createPublicReadToolSurface(
    executorReturning([row("sig_live_a"), row("sig_dead_b")], { onCall: () => { calls += 1; } }),
    { filterChainResolvableRows: filter },
  );
  delete process.env.PUBLIC_READ_EMPTY_TTL_MS;

  const degraded = await surface.callTool("search_catalog", { query: "serum", page_size: 10 });
  assert.equal(degraded.products.length, 2, "fixture precondition: fail-open kept both rows");

  failOpen = false;
  await new Promise((r) => setTimeout(r, 15)); // past the short clock
  const healthy = await surface.callTool("search_catalog", { query: "serum", page_size: 10 });
  assert.deepEqual(healthy.products.map((p) => p.product_id), ["sig_live_a"], "the fail-open page outlived its short clock");
  assert.equal(calls, 2, "an expired fail-open page must recompute");

  // A fully checked page is cached on the normal clock.
  await surface.callTool("search_catalog", { query: "serum", page_size: 10 });
  assert.equal(calls, 2, "a checked page must still be served from cache");
});

test("get_product on a degraded (partial) PDP is served but never cached", async () => {
  // get_pdp_v2 marks a page built while part of the database could not answer with `degraded_reads`, and
  // normalizePdpV2ToProductDetail carries it. The public cache ignores headers, so the body is the only signal.
  let calls = 0;
  let degraded = true;
  const executor = {
    async execute(opId) {
      assert.equal(opId, "get_product");
      calls += 1;
      return {
        product: { product_id: "sig_live_a", merchant_id: "external_seed", title: "Title", price: 10, currency: "USD" },
        ...(degraded ? { degraded_reads: ["catalog_signature_partial"] } : {}),
      };
    },
  };
  const surface = createPublicReadToolSurface(executor, {});
  const first = await surface.callTool("get_product", { product_id: "sig_live_a" });
  assert.ok(first && !first.note, "the partial product is still served");
  assert.equal(first.degraded_reads, undefined, "the internal marker is not part of the public shape");
  await surface.callTool("get_product", { product_id: "sig_live_a" });
  assert.equal(calls, 2, "a degraded product must not be served from cache");

  degraded = false;
  await surface.callTool("get_product", { product_id: "sig_live_a" });
  await surface.callTool("get_product", { product_id: "sig_live_a" });
  assert.equal(calls, 3, "a complete product is cached as before");
});
