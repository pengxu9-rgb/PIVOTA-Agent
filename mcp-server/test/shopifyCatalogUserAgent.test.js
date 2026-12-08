// The catalog client's requests name their caller: the token exchange, the attribution lookup and the shadow search
// (mcp-server/src/shopifyCatalogAttribution.js) all send CATALOG_USER_AGENT, directly and through the door relay.
//
// Why it is pinned through the relay: with MERCHANT_DOOR_RELAY=on the request is packed by relayFetch, unpacked by
// the relay service and sent by its transport, a raw https.request that adds no User-Agent of its own. Whatever the
// relay's transport is handed is what leaves. So the check here is on the REAL producer (the catalog client), the REAL
// relay client and the REAL relay handler, with only the relay's outbound transport faked: it records exactly what it
// is handed. A negative control pins that the relay adds no User-Agent itself, so the client has to.
// The relay listens on 127.0.0.1; nothing reaches Shopify. Hosts are example-style placeholders.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";

// KEEP THE EVENT LOOP UP FOR THIS FILE (as shopifyGlobalCatalogSearch.test.js does): the code under test unrefs its
// timers, and Node 20's test runner would otherwise end the file while a test still waits on one.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepLoopAlive));

import {
  CATALOG_ENDPOINT,
  CATALOG_USER_AGENT,
  TOKEN_ENDPOINT,
  createCatalogAttribution,
  resetAttributionOutcomes,
} from "../src/shopifyCatalogAttribution.js";

const require = createRequire(import.meta.url);
const { createDoorRelayHandler } = require("../../src/services/doorRelay/server.js");
const { createRelayFetch } = require("../../src/services/doorRelay/relayFetch.js");

const RELAY_ORIGIN = "https://door-relay.example";
const ID_TOKEN = "relay-hop-id-token.for-tests-only.not-a-real-token";
const CATALOG_ID = "01testcatalogid000000000000";
const CONFIG = Object.freeze({
  SHOPIFY_CATALOG_CLIENT_ID: "client-id-fixture",
  SHOPIFY_CATALOG_CLIENT_SECRET: "client-secret-fixture",
  SHOPIFY_CATALOG_ID: CATALOG_ID,
  SHOPIFY_CATALOG_DRAFT_PROFILE_URL: "https://agent.example/.well-known/ucp-agent-catalog-draft",
});
const GID = "gid://shopify/ProductVariant/44012345678901";

function fakeJwt(expSec) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ exp: expSec })}.sig`;
}

// What Shopify would answer: a token, then a lookup or a search answer. Built as fetch Responses.
function shopifyAnswer(url, init) {
  if (String(url) === TOKEN_ENDPOINT) {
    return new Response(JSON.stringify({ access_token: fakeJwt(Math.floor(Date.now() / 1000) + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const body = JSON.parse(Buffer.from(init.body).toString("utf8"));
  const payload = body.params.name === "lookup_catalog"
    ? { products: [{ title: "x", variants: [{ id: `${GID}?shcgid=${CATALOG_ID}&shclid=clk_abc123`, seller: { domain: "store.example" } }] }] }
    : { products: [] };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: payload } }), { status: 200, headers: { "content-type": "application/json" } });
}

const lower = (headers) => Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));

describe("the catalog client names its caller", () => {
  test("the User-Agent is the buyer agent's fixed one", () => {
    assert.equal(CATALOG_USER_AGENT, "Pivota-UCP-BuyerAgent/1.0");
  });

  test("direct: the token exchange, the lookup and the search each send it", async () => {
    resetAttributionOutcomes();
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url: String(url), headers: lower(init.headers), body: init.body ? JSON.parse(init.body) : null });
      return shopifyAnswer(url, { body: Buffer.from(init.body || "{}") });
    };
    const c = createCatalogAttribution({ env: CONFIG, fetchImpl });
    const looked = await c.lookupTracked([GID], { market: "US", sellerHost: "store.example" });
    assert.equal(looked.reason, null);
    const searched = await c.searchCatalog({ query: "serum", country: "US", limit: 5 }, { budgetMs: 2000 });
    assert.equal(searched.sent, true);
    const kinds = calls.map((x) => (x.url === TOKEN_ENDPOINT ? "token" : x.body.params.name));
    assert.deepEqual(kinds, ["token", "lookup_catalog", "search_catalog"]);
    for (const x of calls) assert.equal(x.headers["user-agent"], CATALOG_USER_AGENT, `${x.url} names its caller`);
    // Nothing else changed on the token request: the same three JSON members, no bearer.
    assert.deepEqual(calls[0].body, { client_id: "client-id-fixture", client_secret: "client-secret-fixture", grant_type: "client_credentials" });
    assert.equal(calls[0].headers.authorization, undefined);
    assert.match(calls[1].headers.authorization, /^Bearer /);
  });
});

describe("through the door relay, what leaves carries it", () => {
  let server;
  let base;
  const transportCalls = [];

  // The relay's outbound transport, faked: it records exactly what the relay hands it, then answers as Shopify would.
  async function fakeTransport(url, init) {
    transportCalls.push({ url: String(url), method: init.method, headers: lower(init.headers) });
    return shopifyAnswer(url, init);
  }
  const relayFetch = () => createRelayFetch({
    relayUrl: RELAY_ORIGIN,
    idTokenProvider: async () => ID_TOKEN,
    hopFetch: (url, init) => fetch(String(url).replace(RELAY_ORIGIN, base), init),
  });

  before(async () => {
    server = http.createServer(createDoorRelayHandler({ transport: fakeTransport, log: () => {} }));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  test("the token POST, the lookup and the search reach the relay's transport with the User-Agent", async () => {
    resetAttributionOutcomes();
    transportCalls.length = 0;
    const c = createCatalogAttribution({ env: CONFIG, fetchImpl: relayFetch() });
    const looked = await c.lookupTracked([GID], { market: "US", sellerHost: "store.example" });
    assert.equal(looked.reason, null, "the lookup answered through the relay");
    const searched = await c.searchCatalog({ query: "serum", country: "US", limit: 5 }, { budgetMs: 5000 });
    assert.equal(searched.sent, true);
    assert.equal(searched.status, 200);

    assert.deepEqual(transportCalls.map((x) => [x.method, x.url]), [
      ["POST", TOKEN_ENDPOINT],
      ["POST", CATALOG_ENDPOINT],
      ["POST", CATALOG_ENDPOINT],
    ]);
    for (const x of transportCalls) assert.equal(x.headers["user-agent"], CATALOG_USER_AGENT, `${x.url} leaves the relay naming its caller`);
    // The hop's own identity token never rides along to Shopify; the token request carries no Authorization at all.
    assert.ok(transportCalls.every((x) => !String(x.headers.authorization || "").includes(ID_TOKEN)));
    assert.equal(transportCalls[0].headers.authorization, undefined);
  });

  test("negative control: the relay adds no User-Agent of its own, so a request without one leaves without one", async () => {
    transportCalls.length = 0;
    const res = await relayFetch()(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials" }),
    });
    assert.equal(res.status, 200);
    assert.equal(transportCalls.length, 1);
    assert.equal(transportCalls[0].headers["user-agent"], undefined);
    // Exactly the caller's headers (a framing content-length aside): nothing added, nothing renamed.
    assert.deepEqual(Object.keys(transportCalls[0].headers).filter((k) => k !== "content-length").sort(), ["accept", "content-type"]);
  });
});
