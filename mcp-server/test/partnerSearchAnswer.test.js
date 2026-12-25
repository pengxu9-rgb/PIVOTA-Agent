// The native /mcp door's search answer (mcp-server/src/partnerSearchAnswer.js) over a captured production envelope
// (fixtures/live_search_raw.json), through the real tool surface and the real JSON-RPC adapter. The route itself is
// driven in tests/mcp_search_partner_answer.node.test.cjs.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createCommerceToolSurface } from "../src/commerceToolSurface.js";
import { createRemoteMcpAdapter } from "../src/remoteMcpAdapter.js";
import closestName from "../../src/services/searchClosestName.js";
import {
  PARTNER_SEARCH_DECISION_FIELDS, PARTNER_SEARCH_FIELDS, PARTNER_SEARCH_METADATA_FIELDS,
  UNPRICED_MARKET_REASON, partnerSearchAnswer, partnerSearchAnswerSurface,
} from "../src/partnerSearchAnswer.js";

const RAW = JSON.parse(readFileSync(new URL("./fixtures/live_search_raw.json", import.meta.url), "utf8"));

// A 3-product page. The captured rows predate the lane's transport projection, so the long texts are cut to the size
// the lane serves today (about 4 KB a row); every row field stays.
const cut = (v) => typeof v === "string" ? v.slice(0, 200) : Array.isArray(v) ? v.slice(0, 2).map(cut)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)])) : v;
const PAGE = { ...RAW, products: RAW.products.slice(0, 3).map(cut) };

async function answers(envelope) {
  const surface = createCommerceToolSurface({ execute: async () => structuredClone(envelope) }, { cache: false });
  const call = async (s) => {
    const adapter = createRemoteMcpAdapter(s, { allowUnauthenticated: true });
    const { body } = await adapter.handleJsonRpc({ body: { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "search_catalog", arguments: { query: "niacinamide serum", market: "US", page_size: 3 } } } });
    assert.notEqual(body.result.isError, true, body.result.content[0].text);
    return body.result.content[0].text;
  };
  return { full: await call(surface), partner: await call(partnerSearchAnswerSurface(surface)) };
}

test("a captured 3-product answer: the same products, no internal field, and little beside the products", async () => {
  const { full, partner } = await answers(PAGE);
  const before = JSON.parse(full);
  const after = JSON.parse(partner);
  assert.equal(after.products.length, 3);
  assert.deepEqual(after.products, before.products);
  // The capture is a real leak: the test cannot pass because the fixture lacks what the projection removes.
  for (const key of ["beauty_mainline_filter", "route_health", "service_version", "source_breakdown", "search_trace"]) {
    assert.ok(key in before.metadata, `${key} is in the captured envelope`);
  }
  assert.ok("beauty_expert_v1" in before);
  for (const key of Object.keys(after)) assert.ok(PARTNER_SEARCH_FIELDS.includes(key) || key === "metadata", key);
  assert.deepEqual(after.metadata, {});
  const products = JSON.stringify(after.products, null, 2).length;
  assert.ok(partner.length - products < 5 * 1024, `${partner.length - products} characters beside the products`);
  assert.ok(partner.length < 40 * 1024, `${partner.length} characters for 3 products`);
  assert.ok(full.length > partner.length + 30 * 1024, `${full.length} before`);
});

test("closest names only: the partner reads that no item carries every word of the search", async () => {
  const { partner } = await answers({ ...PAGE, note: closestName.CLOSEST_NAME_NOTE });
  assert.equal(JSON.parse(partner).note, closestName.CLOSEST_NAME_NOTE);
});

test("allowlist: a field the lane adds tomorrow is dropped at every level it could be added", () => {
  const out = partnerSearchAnswer({ success: true, products: [{ id: 1 }], new_top: 1, empty_reason: "raw",
    metadata: { new_meta: 1, request_id: "r1", search_decision: { catalog_match: "named", new_decision: 1, decision_authority: "x" } } });
  assert.deepEqual(out, { success: true, products: [{ id: 1 }],
    metadata: { request_id: "r1", search_decision: { catalog_match: "named" } } });
  assert.deepEqual(PARTNER_SEARCH_DECISION_FIELDS, ["catalog_match", "clarify_triggered"]);
  for (const key of ["beauty_mainline_filter", "route_health", "search_decision", "service_version", "source_breakdown", "search_trace"]) {
    assert.equal(PARTNER_SEARCH_METADATA_FIELDS.includes(key), false, key);
  }
});

test("every listed field is carried, unchanged, and the lane's answer is not written", () => {
  const value = { ...Object.fromEntries(PARTNER_SEARCH_FIELDS.map((k) => [k, k])),
    metadata: Object.fromEntries(PARTNER_SEARCH_METADATA_FIELDS.map((k) => [k, k])) };
  const before = structuredClone(value);
  assert.deepEqual(partnerSearchAnswer(value), before);
  assert.deepEqual(value, before);
});

test("a partial index read recorded only in route_health is still told to the partner", () => {
  for (const [route_health, reason] of [
    [{ external_seed_query_timeout: true }, "query_timeout"],
    [{ external_seed_budget_reason: "capacity" }, "overloaded"],
    [{ external_seed_skip_reason: "build_incomplete" }, "source_unavailable"],
  ]) {
    assert.deepEqual(partnerSearchAnswer({ products: [], metadata: { route_health } }).metadata,
      { external_seed_incomplete: true, external_seed_skip_reason: reason });
  }
});

test("rows are served once: `results` goes when `products` is there, stays when it is the only list", () => {
  assert.deepEqual(partnerSearchAnswer({ products: [{ id: 1 }], results: [{ id: 1 }] }), { products: [{ id: 1 }] });
  const recall = { contract: "pivota.search_results.v1", trace_id: "t", market: "US", results: [{ rank: 1 }], has_more: false,
    counts: { total: 1, buyable: 1, link_only: 0 }, note: "n" };
  assert.deepEqual(partnerSearchAnswer(recall), recall);
  assert.deepEqual(partnerSearchAnswer({ ok: true, data: { products: [{ id: 1 }], metadata: { route_trace: [] } } }),
    { ok: true, data: { products: [{ id: 1 }], metadata: {} } });
  for (const value of [null, undefined, "x", [1]]) assert.equal(partnerSearchAnswer(value), value);
});

test("other tools, arguments and errors pass through", async () => {
  const calls = [];
  const answer = { metadata: { route_health: {} } };
  const surface = partnerSearchAnswerSurface({ tools: [{ name: "a" }], async callTool(...args) {
    calls.push(args);
    if (args[0] === "boom") throw new Error("boom");
    return answer;
  } });
  assert.deepEqual(surface.tools, [{ name: "a" }]);
  assert.equal(await surface.callTool("get_offers", { a: 1 }, { s: 1 }, { o: 1 }), answer);
  assert.deepEqual(calls[0], ["get_offers", { a: 1 }, { s: 1 }, { o: 1 }]);
  await assert.rejects(surface.callTool("boom"), /boom/);
});

test("decision_lock_reason: only the documented token is sent, never a lane's own", () => {
  const sent = (decision_lock_reason) => partnerSearchAnswer({ products: [], metadata: { search_decision: { decision_lock_reason } } }).metadata;
  assert.deepEqual(sent(UNPRICED_MARKET_REASON), { search_decision: { decision_lock_reason: UNPRICED_MARKET_REASON } });
  for (const other of ["pivot_beauty_contract_v1", "strict_empty_contract", "authoritative_no_fallback", null]) {
    assert.deepEqual(sent(other), {}, String(other));
  }
});

test("empty_reason: the closed set, from the lane's own markers, and only when nothing was found", () => {
  const reason = (value) => partnerSearchAnswer({ status: "success", products: [], ...value }).empty_reason;
  const guard = (dropped_count) => ({ metadata: { serving_currency_guard: { serving_currency: "SGD", dropped_count } } });
  for (const [expected, value] of [
    ["no_match", {}],
    ["no_match", { metadata: { strict_empty_reason: "no_candidates", query_source: "agent_products_search" } }],
    // An ordinary empty beauty page is marked failed by the lane; it is still a miss.
    ["no_match", { status: "failed", success: false, metadata: { failure_class: "beauty_mainline_empty" } }],
    ["filtered_out", guard(2)],
    // Found, then removed by our own egress (catalogDiscovery.finalizeCatalogPage): the search did complete.
    ["filtered_out", { metadata: { rows_withheld: true } }],
    ["upstream_degraded", { metadata: { rows_withheld: true, partial: true } }],
    ["no_match", guard(0)],
    ["upstream_degraded", { status: "failed" }],
    ["upstream_degraded", { success: false }],
    ["upstream_degraded", { error: { code: "X" } }],
    ["upstream_degraded", { status: "failed", metadata: { failure_class: "beauty_legacy_fallback_blocked" } }],
    ["upstream_degraded", { status: "failed", metadata: { failure_class: "beauty_mainline_empty", primary_recall_degraded: true } }],
    ["upstream_degraded", { status: "failed", metadata: { failure_class: "beauty_mainline_empty", route_health: { external_seed_query_timeout: true } } }],
    ["upstream_degraded", { metadata: { partial: true } }],
    ["upstream_degraded", { metadata: { query_source: "agent_products_search", proxy_search_fallback: { reason: "upstream_timeout" } } }],
    ["upstream_degraded", { metadata: { ...guard(2).metadata, degraded_reason: "optional_layer_degraded" } }],
    // A question or a policy reply is the answer; each marker is enough alone, and a failure outranks it.
    [undefined, { clarification: { question: "Which?" } }],
    [undefined, { metadata: { search_decision: { clarify_triggered: true } } }],
    [undefined, { metadata: { search_decision: { final_decision: "clarify" } } }],
    [undefined, { metadata: { query_source: "search_quality_contract_v1_safe_empty" } }],
    ["no_match", { metadata: { search_decision: { clarify_triggered: false } } }],
    // SEARCH_PLAIN_EMPTY_PAGE: the search named something and there is none, whichever lane said so.
    ["no_match", { metadata: { search_decision: { final_decision: "no_match" }, query_source: "search_quality_contract_v1_safe_empty" } }],
    ["upstream_degraded", { metadata: { search_decision: { final_decision: "no_match" }, partial: true } }],
    ["upstream_degraded", { clarification: { question: "Which?" }, metadata: { strict_empty_reason: "upstream_timeout" } }],
    ["upstream_degraded", { metadata: { query_source: "search_quality_contract_v1_safe_empty", partial: true } }],
    [undefined, { products: [{ id: 1 }] }],
    [undefined, { shopify_catalog_results: [{ id: 1 }] }],
    [undefined, { affiliate_catalog_results: [{ id: 1 }] }],
  ]) assert.equal(reason(value), expected, JSON.stringify(value));
  assert.equal(partnerSearchAnswer({ contract: "pivota.search_results.v1", results: [] }).empty_reason, undefined);
});
