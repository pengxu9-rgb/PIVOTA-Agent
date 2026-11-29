// The catalog client's `searchCatalog` (mcp-server/src/shopifyCatalogAttribution.js): the transport of the Shopify
// Global Catalog shadow lane (src/services/shopifyGlobalCatalogLane.js).
//
// What is pinned:
//   - one search_catalog JSON-RPC call to the catalog endpoint with our draft profile, the query, the country and a
//     page size, and NO catalog_id (a shadow search mints no attributed click);
//   - the budget bounds the whole call and is handed to the transport as `timeoutMs` (the relay caps there);
//   - nothing is sent without the client credentials and an https profile URL, or without a budget;
//   - a MINTED bearer token is shared with the attribution lookups (one exchange serves both); a 401/403 on a search
//     drops it for the search only, so a lookup never waits for a re-exchange a shadow call caused;
//   - a FAILED exchange backs off only the consumer that asked for it: a search's token failure never makes a lookup
//     answer failed:no_token or feed the lookups' breaker, and a lookup's never stops a search;
//   - a search never moves the attribution lookups' breaker or outcome counts (no behaviour change for them).
// Every fetch is a fake; nothing reaches Shopify.

import { test, after } from "node:test";
import assert from "node:assert/strict";

// KEEP THE EVENT LOOP UP FOR THIS FILE. The code under test unrefs its timers on purpose (the search budget race,
// the lane's scheduled call), so they never hold a process open. A test whose only pending work is such a timer has
// nothing keeping the loop alive, and Node 20's test runner, which CI uses, then ends the file ("Promise resolution is
// still pending but the event loop has already resolved") and cancels every test after it. Node 22+ keeps the loop up
// itself, so a local run passed. One ref'd interval stands in for the open socket a real call would hold.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepLoopAlive));

import {
  CATALOG_ENDPOINT,
  TOKEN_ENDPOINT,
  createCatalogAttribution,
  attributionOutcomes,
  resetAttributionOutcomes,
} from "../src/shopifyCatalogAttribution.js";

const DRAFT_PROFILE = "https://agent.example/.well-known/ucp-agent-catalog-draft";
const CONFIG = Object.freeze({
  SHOPIFY_CATALOG_CLIENT_ID: "client-id-fixture",
  SHOPIFY_CATALOG_CLIENT_SECRET: "client-secret-fixture",
  SHOPIFY_CATALOG_ID: "01testcatalogid000000000000",
  SHOPIFY_CATALOG_DRAFT_PROFILE_URL: DRAFT_PROFILE,
});

function fakeJwt(expSec) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ exp: expSec })}.sig`;
}

function fakeFetch({ catalog = () => ({ status: 200, json: { jsonrpc: "2.0", id: 1, result: { structuredContent: { products: [] } } } }), token } = {}) {
  const calls = [];
  const tokenValue = token || fakeJwt(Math.floor(Date.now() / 1000) + 3600);
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url) === TOKEN_ENDPOINT) return new Response(JSON.stringify({ access_token: tokenValue }), { status: 200 });
    const answer = await catalog(init);
    return new Response(JSON.stringify(answer.json ?? {}), { status: answer.status ?? 200 });
  };
  return { fn, calls, tokenValue };
}

test("searchCatalog: one search_catalog call with our draft profile, the query, the country and a page size; no catalog_id", async () => {
  const f = fakeFetch();
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: f.fn });
  const out = await client.searchCatalog({ query: "example serum", country: "US", limit: 10 }, { budgetMs: 1500 });
  assert.equal(out.sent, true);
  assert.equal(out.status, 200);
  assert.deepEqual(f.calls.map((c) => c.url), [TOKEN_ENDPOINT, CATALOG_ENDPOINT]);
  const call = f.calls[1];
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "error", "never follows a redirect with the bearer token");
  assert.equal(call.init.headers.authorization, `Bearer ${f.tokenValue}`);
  assert.ok(call.init.timeoutMs > 0 && call.init.timeoutMs <= 1500, "the budget is handed to the transport");
  assert.ok(call.init.signal, "and bounds the call itself");
  const body = JSON.parse(call.init.body);
  assert.deepEqual(body, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "search_catalog", arguments: {
      meta: { "ucp-agent": { profile: DRAFT_PROFILE } },
      catalog: { query: "example serum", context: { address_country: "US" }, pagination: { limit: 10 } },
    } },
  });
  assert.equal(call.init.body.includes(CONFIG.SHOPIFY_CATALOG_ID), false, "no catalog_id: a shadow search mints no attributed click");
});

test("searchCatalog: nothing is sent without credentials, an https profile, or a budget", async () => {
  for (const env of [
    { ...CONFIG, SHOPIFY_CATALOG_CLIENT_ID: "" },
    { ...CONFIG, SHOPIFY_CATALOG_CLIENT_SECRET: undefined },
    { ...CONFIG, SHOPIFY_CATALOG_DRAFT_PROFILE_URL: "" },
    { ...CONFIG, SHOPIFY_CATALOG_DRAFT_PROFILE_URL: "http://agent.example/p" },
  ]) {
    const f = fakeFetch();
    const out = await createCatalogAttribution({ env, fetchImpl: f.fn }).searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 });
    assert.deepEqual(out, { sent: false, reason: "not_configured" });
    assert.equal(f.calls.length, 0);
  }
  const f = fakeFetch();
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: f.fn });
  assert.deepEqual(await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 0 }), { sent: false, reason: "no_budget" });
  assert.deepEqual(await client.searchCatalog({ query: "q", country: "US", limit: 10 }), { sent: false, reason: "no_budget" });
  assert.equal(f.calls.length, 0);
  // A SHOPIFY_CATALOG_ID is not needed for a search.
  const g = fakeFetch();
  const noId = { ...CONFIG };
  delete noId.SHOPIFY_CATALOG_ID;
  assert.equal((await createCatalogAttribution({ env: noId, fetchImpl: g.fn }).searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 })).sent, true);
});

test("searchCatalog: a catalog that does not answer within the budget is a timeout, and the call is aborted", async () => {
  let aborted = false;
  const f = fakeFetch({
    catalog: (init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => { aborted = true; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
    }),
  });
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: f.fn });
  const started = Date.now();
  const out = await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 60 });
  assert.deepEqual(out, { sent: true, timedOut: true });
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 1000);
});

test("searchCatalog: the token is the lookups' own (one exchange serves both), and a 401 makes the search exchange again", async () => {
  let status = 200;
  const f = fakeFetch({ catalog: () => ({ status, json: { jsonrpc: "2.0", id: 1, result: { structuredContent: { products: [] } } } }) });
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: f.fn });
  await client.lookupTracked(["gid://shopify/ProductVariant/123"], { market: "US", sellerHost: "store.example.com", budgetMs: 800 });
  await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 });
  assert.equal(f.calls.filter((c) => c.url === TOKEN_ENDPOINT).length, 1);
  status = 401;
  assert.equal((await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 })).status, 401);
  status = 200;
  await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 });
  assert.equal(f.calls.filter((c) => c.url === TOKEN_ENDPOINT).length, 2, "a refused token is exchanged again");
});

test("searchCatalog: failed searches never open the lookups' breaker or touch their outcome counts", async () => {
  resetAttributionOutcomes();
  let catalogStatus = 503;
  const f = fakeFetch({ catalog: () => ({ status: catalogStatus, json: {} }) });
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: f.fn });
  for (let i = 0; i < 6; i += 1) await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 });
  assert.deepEqual(attributionOutcomes(), {});
  catalogStatus = 200;
  const out = await client.lookupTracked(["gid://shopify/ProductVariant/123"], { market: "US", sellerHost: "store.example.com", budgetMs: 800 });
  assert.equal(out.reason, null, "the lookup ran: no breaker opened by searches");
  assert.equal(attributionOutcomes()["skipped:breaker"], undefined);
});

function tokenFetch() {
  const state = { tokenStatus: 200, calls: [] };
  const tokenValue = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
  state.fn = async (url, init = {}) => {
    state.calls.push(String(url));
    if (String(url) === TOKEN_ENDPOINT) {
      return state.tokenStatus === 200
        ? new Response(JSON.stringify({ access_token: tokenValue }), { status: 200 })
        : new Response("{}", { status: state.tokenStatus });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { products: [] } } }), { status: 200 });
  };
  state.exchanges = () => state.calls.filter((u) => u === TOKEN_ENDPOINT).length;
  return state;
}

test("token isolation: a search's failed exchange leaves the lookups untouched (no failed:no_token, no breaker)", async () => {
  resetAttributionOutcomes();
  const f = tokenFetch();
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: f.fn });
  f.tokenStatus = 500;
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 }), { sent: false, reason: "no_token" });
  }
  assert.equal(f.exchanges(), 1, "the search backs itself off after its own failure");
  f.tokenStatus = 200;
  const out = await client.lookupTracked(["gid://shopify/ProductVariant/123"], { market: "US", sellerHost: "store.example.com", budgetMs: 800 });
  assert.equal(out.reason, null, "the lookup exchanged its own token and ran");
  assert.equal(f.exchanges(), 2);
  assert.equal(attributionOutcomes()["failed:no_token"], undefined);
  assert.equal(attributionOutcomes()["breaker:opened"], undefined);
  // Inside its own backoff the search still uses a token the lookup minted: a minted token is shared.
  assert.equal((await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 })).sent, true, "a minted token is shared");
});

test("token isolation: a lookup's failed exchange never stops a search", async () => {
  resetAttributionOutcomes();
  const f = tokenFetch();
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: f.fn });
  f.tokenStatus = 500;
  const failed = await client.lookupTracked(["gid://shopify/ProductVariant/123"], { market: "US", sellerHost: "store.example.com", budgetMs: 800 });
  assert.equal(failed.reason, "failed:no_token");
  const again = await client.lookupTracked(["gid://shopify/ProductVariant/123"], { market: "US", sellerHost: "store.example.com", budgetMs: 800 });
  assert.equal(again.reason, "failed:no_token");
  assert.equal(f.exchanges(), 1, "the lookups keep their 60 s backoff exactly as before");
  f.tokenStatus = 200;
  const out = await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 });
  assert.equal(out.sent, true);
  assert.equal(f.exchanges(), 2);
});

test("token isolation: a shadow 401 keeps the lookups' token; a slow re-exchange never costs a lookup its budget", async () => {
  resetAttributionOutcomes();
  const tokens = [fakeJwt(Math.floor(Date.now() / 1000) + 3600) + "A", fakeJwt(Math.floor(Date.now() / 1000) + 3600) + "B"];
  let exchange = 0;
  let hangTokenEndpoint = false;
  let release = null;
  let searchStatus = 200;
  const catalogAuth = [];
  const fn = async (url, init = {}) => {
    if (String(url) === TOKEN_ENDPOINT) {
      if (hangTokenEndpoint) await new Promise((r) => { release = r; });
      const value = tokens[Math.min(exchange, tokens.length - 1)];
      exchange += 1;
      return new Response(JSON.stringify({ access_token: value }), { status: 200 });
    }
    const body = JSON.parse(init.body);
    catalogAuth.push([body.params.name, init.headers.authorization]);
    const status = body.params.name === "search_catalog" ? searchStatus : 200;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { products: [] } } }), { status });
  };
  const client = createCatalogAttribution({ env: { ...CONFIG }, fetchImpl: fn });
  const lookup = () => client.lookupTracked(["gid://shopify/ProductVariant/123"], { market: "US", sellerHost: "store.example.com", budgetMs: 800 });
  assert.equal((await lookup()).reason, null);
  assert.equal(exchange, 1);
  searchStatus = 401;
  assert.equal((await client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 })).status, 401);
  // The token endpoint is now slower than any lookup budget: the lookup still runs on its own (cached) token.
  hangTokenEndpoint = true;
  const started = Date.now();
  assert.equal((await lookup()).reason, null, "the lookup did not wait for an exchange");
  assert.ok(Date.now() - started < 800);
  assert.equal(exchange, 1);
  assert.deepEqual(catalogAuth.at(-1), ["lookup_catalog", `Bearer ${tokens[0]}`]);
  assert.equal(attributionOutcomes()["failed:no_token"], undefined);
  // The search, meanwhile, will not reuse the token it was refused: it exchanges (here, slowly) for a fresh one.
  searchStatus = 200;
  const pending = client.searchCatalog({ query: "q", country: "US", limit: 10 }, { budgetMs: 1500 });
  for (let i = 0; i < 20 && !release; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(typeof release, "function", "the search asked for a new token");
  hangTokenEndpoint = false;
  release();
  assert.equal((await pending).status, 200);
  assert.deepEqual(catalogAuth.at(-1), ["search_catalog", `Bearer ${tokens[1]}`]);
  // The fresh token replaces the shared cache, and the lookups use it from then on.
  await lookup();
  assert.deepEqual(catalogAuth.at(-1), ["lookup_catalog", `Bearer ${tokens[1]}`]);
  assert.equal(exchange, 2);
});
