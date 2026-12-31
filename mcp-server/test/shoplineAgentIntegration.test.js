// End-to-end offline tests for Agent-scoped SHOPLINE UCP search, concurrency isolation,
// live Lookup (RFC 9421 ES256, mock contract, denials, timeouts, multi-variant protection),
// and outbound UTM attribution across both MCP and UCP doors.

import { test } from "node:test";
import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import shoplineSourceMod from "../../src/services/recallShopline.js";
import shoplineAttribution from "../../src/services/shoplineAttribution.js";
import shoplineLookupMod from "../../src/services/shoplineLiveLookup.js";
import storedSourceMod from "../../src/services/recallStoredSource.js";
import ucpClient from "../../src/services/ucpBuyerAgentClient.js";
import { recallServeSurface } from "../src/recallServeDoor.js";
import { federatedCatalogSurface } from "../src/federatedDiscovery.js";

const { createShoplineSource } = shoplineSourceMod;
const {
  validateShoplineDestination,
  renderAttributedShoplineUrl,
  preserveShoplineAttributionInRedirect,
} = shoplineAttribution;
const { createShoplineLookup, MOCK_CONTRACT_ASSUMPTIONS } = shoplineLookupMod;
const { productLink } = storedSourceMod;
const { buildUcpSignatureBase } = ucpClient;

const AGENT_CHANCE = "agent_0123456789abcdef";
const AGENT_OTHER = "agent_fedcba9876543210";
const AGENT_UNRELATED = "agent_aaaaaaaaaaaaaaaa";

const LOOKUP_ENDPOINT = "https://feeds-api.shopline.example/v1/markets/US/lookup";
const NOW_ISO = "2026-12-30T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const FRESH_AUTH_ISO = "2026-12-30T11:30:00.000Z";
const EXPIRED_AUTH_ISO = "2026-12-28T00:00:00.000Z";

function makeKeyPair(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pubJwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig" };
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
  return { publicKey, privateKey, pubJwk, privPem };
}

function makeEnv({
  keyPair,
  lookupEnabled = "off",
  liveDispatch = "off",
  allowTimeoutLink = "off",
  extraBindings = [],
} = {}) {
  const chanceBinding = {
    agent_id: AGENT_CHANCE,
    slug: "chanceai",
    source: "shopline-us:chanceai:sandbox",
    profile_url: "https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai",
    market: "US",
    enabled: true,
    max_auth_age_seconds: 86400,
    lookup_endpoint: LOOKUP_ENDPOINT,
  };
  const otherBinding = {
    agent_id: AGENT_OTHER,
    slug: "otherai",
    source: "shopline-us:otherai:sandbox",
    profile_url: "https://ucp.pivota.cc/.well-known/ucp-agent-feed/otherai",
    market: "US",
    enabled: true,
    max_auth_age_seconds: 86400,
    lookup_endpoint: LOOKUP_ENDPOINT,
  };
  return {
    RECALL_SERVE_AGENT_IDS: `${AGENT_CHANCE},${AGENT_OTHER}`,
    RECALL_SOURCE_SHOPLINE: "on",
    RECALL_SHOPLINE_AGENT_SCOPED: "on",
    RECALL_SHOPLINE_AGENT_SOURCES_JSON: JSON.stringify([chanceBinding, otherBinding, ...extraBindings]),
    RECALL_SHOPLINE_LOOKUP_ENABLED: lookupEnabled,
    RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED: liveDispatch,
    RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK: allowTimeoutLink,
    RECALL_SHOPLINE_LOOKUP_HOSTS: "feeds-api.shopline.example",
    UCP_AGENT_PUBLISH_JWKS: "1",
    UCP_AGENT_SIGNING_KEY_ID: keyPair.pubJwk.kid,
    UCP_AGENT_SIGNING_PRIVATE_KEY: keyPair.privPem,
    UCP_AGENT_SIGNING_PUBLIC_JWK: JSON.stringify([keyPair.pubJwk]),
    UCP_AGENT_FEED_PROFILES_ENABLED: "1",
    UCP_AGENT_FEED_PROFILES_JSON: JSON.stringify([
      {
        slug: "chanceai",
        display_name: "Chance AI",
        profile_url: "https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai",
        enabled: true,
        version: "draft",
        key_id: keyPair.pubJwk.kid,
        public_jwk: keyPair.pubJwk,
      },
      {
        slug: "otherai",
        display_name: "Other AI",
        profile_url: "https://ucp.pivota.cc/.well-known/ucp-agent-feed/otherai",
        enabled: true,
        version: "draft",
        key_id: keyPair.pubJwk.kid,
        public_jwk: keyPair.pubJwk,
      },
    ]),
  };
}

function dbRow({
  title = "Classic Red Cotton Shirt",
  merchantName = "Acme Store",
  merchantDomain = "acme.example.com",
  productUrl = "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=legacy",
  merchantId = "m-shared-1",
  productId = "Product/123",
  variantIds = ["ProductVariant/456"],
  variants = [{ id: "ProductVariant/456", title: "Red / S", sku: "456", url: productUrl }],
  authVerifiedAt = FRESH_AUTH_ISO,
  rosterVerifiedAt = FRESH_AUTH_ISO,
} = {}) {
  return {
    title,
    merchant_name: merchantName,
    merchant_domain: merchantDomain,
    product_url: productUrl,
    merchant_id: merchantId,
    product_id: productId,
    variant_ids: variantIds,
    market: "US",
    currency: "USD",
    auth_verified_at: authVerifiedAt,
    roster_verified_at: rosterVerifiedAt,
    next_at: new Date(NOW_MS + 60000),
    shopline_variants: variants,
  };
}

function verifyRequestSignature(publicKey, req) {
  const sigInput = req.headers["signature-input"];
  const sigHeader = req.headers.signature;
  assert.ok(sigInput && sigInput.startsWith("sig1="), "signature-input present");
  assert.ok(sigHeader && sigHeader.startsWith("sig1=:") && sigHeader.endsWith(":"), "signature present");
  const params = sigInput.slice("sig1=".length);
  const createdMatch = /;created=(\d+)/.exec(params);
  const expiresMatch = /;expires=(\d+)/.exec(params);
  const kidMatch = /;keyid="([^"]+)"/.exec(params);
  assert.ok(createdMatch && expiresMatch && kidMatch);
  const built = buildUcpSignatureBase({
    method: req.method,
    url: req.url,
    bodyString: req.body,
    ucpAgentValue: req.headers["ucp-agent"],
    keyid: kidMatch[1],
    created: Number(createdMatch[1]),
    expires: Number(expiresMatch[1]),
  });
  assert.equal(params, built.params);
  assert.equal(req.headers["content-digest"], built.contentDigest);
  const rawSig = Buffer.from(sigHeader.slice("sig1=:".length, -1), "base64");
  assert.equal(rawSig.length, 64);
  const ok = crypto.verify("sha256", Buffer.from(built.base, "utf8"), { key: publicKey, dsaEncoding: "ieee-p1363" }, rawSig);
  assert.equal(ok, true, "RFC 9421 ES256 signature must verify against Agent Profile public JWK");
}

test("two agents with overlapping merchant IDs and different grants stay isolated during concurrent searches on MCP and UCP", async () => {
  const keyPair = makeKeyPair("k1");
  const env = makeEnv({ keyPair });

  // Same merchant_id "m-shared-1", different authorized catalogs per Agent source.
  const bySource = new Map([
    [
      "shopline-us:chanceai:sandbox",
      [dbRow({
        title: "Chance Exclusive Cotton Shirt",
        productUrl: "https://acme.example.com/products/classic-tee?sku=456&market=US",
      })],
    ],
    [
      "shopline-us:otherai:sandbox",
      [dbRow({
        title: "Other Agent Exclusive Shirt",
        productUrl: "https://acme.example.com/products/other-tee?sku=999&market=US",
      })],
    ],
  ]);

  const observedDbBinds = [];
  const shoplineSource = createShoplineSource(async (_sql, binds) => {
    observedDbBinds.push(binds);
    // Deliberately stagger completion so the two concurrent requests overlap in flight.
    await new Promise((r) => setTimeout(r, binds[4].includes("chanceai") ? 25 : 5));
    return { rows: bySource.get(binds[4]) || [] };
  }, env);

  const unrelatedArgsSeen = [];
  const unrelatedSource = {
    name: "affiliate",
    kind: "stored",
    enabled: (args, maybeCtx) => {
      assert.equal(maybeCtx, undefined, "unrelated source must never receive private context");
      return true;
    },
    search: async (args, maybeCtx) => {
      assert.equal(maybeCtx, undefined, "unrelated source search must never receive private context");
      assert.ok(!("agentId" in args) && !("agent_id" in args), "public args must never contain agentId");
      unrelatedArgsSeen.push(args);
      return [];
    },
  };

  for (const dialect of ["mcp", "ucp"]) {
    // Match the gateway's per-invocation context, including reads after an await.
    const caller = new AsyncLocalStorage();
    const inner = {
      tools: [{ name: "search_catalog" }],
      callTool: async () => ({ status: "success", products: [] }),
    };
    const extraSources = [shoplineSource, unrelatedSource];
    const surface = recallServeSurface(inner, {
      dialect,
      env,
      extraSources,
      invokeContext: () => caller.getStore(),
      now: () => NOW_MS,
    });

    const argsFor = (q) => (dialect === "ucp"
      ? { meta: { "ucp-agent": { profile: "https://caller.example/p" } }, catalog: { query: q, context: { address_country: "US" } } }
      : { query: q, market: "US" });

    // Launch two concurrent searches through ONE shared surface & cached broker.
    const searchAs = (agent_id) => caller.run({ auth_mode: "api_key", agent_id },
      () => surface.callTool("search_catalog", argsFor("cotton shirt")));
    const p1 = searchAs(AGENT_CHANCE);
    const p2 = searchAs(AGENT_OTHER);
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.results.length, 1);
    assert.equal(r1.results[0].title, "Chance Exclusive Cotton Shirt");
    assert.equal(r1.results[0].product_url, "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=chanceai");
    assert.equal(r1.results[0].price, null);
    assert.equal(r1.results[0].buy_status, "link_only");

    assert.equal(r2.results.length, 1);
    assert.equal(r2.results[0].title, "Other Agent Exclusive Shirt");
    assert.equal(r2.results[0].product_url, "https://acme.example.com/products/other-tee?sku=999&market=US&utm_source=otherai");
    assert.equal(r2.results[0].price, null);
    assert.equal(r2.results[0].buy_status, "link_only");

    // Simulate revocation: remove chanceai's row from DB -> next search immediately sees 0 rows (no stale cache).
    bySource.set("shopline-us:chanceai:sandbox", []);
    const r3 = await searchAs(AGENT_CHANCE);
    assert.equal(r3.results.length, 0);
    // Restore for second dialect pass.
    bySource.set("shopline-us:chanceai:sandbox", [dbRow({
      title: "Chance Exclusive Cotton Shirt",
      productUrl: "https://acme.example.com/products/classic-tee?sku=456&market=US",
    })]);
  }
  assert.ok(unrelatedArgsSeen.length >= 4);
  assert.ok(observedDbBinds.some((b) => b[4] === "shopline-us:chanceai:sandbox"));
  assert.ok(observedDbBinds.some((b) => b[4] === "shopline-us:otherai:sandbox"));
});

test("spoofed args, unrelated agent, unsupported market, and duplicate bindings fail closed", async () => {
  const keyPair = makeKeyPair("k1");
  const env = makeEnv({ keyPair });
  let dbCalls = 0;
  const source = createShoplineSource(async () => { dbCalls++; return { rows: [dbRow()] }; }, env);

  // Unlisted / unrelated agent bypasses recallServeDoor completely -> normal inner answer returned untouched.
  const innerAnswer = { status: "success", products: [{ id: "own-1", title: "Own Product" }] };
  const unrelatedSurface = recallServeSurface({ callTool: async () => innerAnswer }, {
    env,
    extraSources: [source],
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_UNRELATED }),
  });
  assert.equal(await unrelatedSurface.callTool("search_catalog", { query: "shirt", market: "US" }), innerAnswer);
  assert.equal(dbCalls, 0);

  // Spoofed source / agent_id / profile in public args are refused by queryOnlySourcesAllowed.
  const chanceSurface = recallServeSurface({ callTool: async () => innerAnswer }, {
    env,
    extraSources: [source],
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
  });
  for (const spoof of [
    { query: "shirt", market: "US", source: "shopline-us:otherai:sandbox" },
    { query: "shirt", market: "US", agent_id: AGENT_OTHER },
    { query: "shirt", market: "US", profile_url: "https://ucp.pivota.cc/.well-known/ucp-agent-feed/otherai" },
  ]) {
    assert.equal(await chanceSurface.callTool("search_catalog", spoof), innerAnswer);
  }
  assert.equal(dbCalls, 0);

  // Unsupported market (CA) yields 0 SHOPLINE DB calls.
  const caResult = await chanceSurface.callTool("search_catalog", { query: "shirt", market: "CA" });
  assert.equal(caResult.results.filter((r) => r.source === "shopline").length, 0);
  assert.equal(dbCalls, 0);

  // Duplicate bindings fail closed.
  const dupEnv = makeEnv({
    keyPair,
    extraBindings: [{
      agent_id: AGENT_CHANCE,
      slug: "chanceai",
      source: "shopline-us:chanceai:sandbox",
      profile_url: "https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai",
      market: "US",
      enabled: true,
    }],
  });
  const dupSource = createShoplineSource(async () => { dbCalls++; return { rows: [dbRow()] }; }, dupEnv);
  assert.deepEqual(await dupSource.search({ query: "shirt", market: "US" }, { agentId: AGENT_CHANCE }), []);
  assert.equal(dbCalls, 0);
});

test("live Lookup: signs with Agent Profile, never calls generic storefront or feed, verifies sole-variant & prefers live URL", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const env = makeEnv({ keyPair, lookupEnabled: "on" });
  const dispatched = [];
  let genericReaderCalled = 0;

  const source = createShoplineSource(async () => ({
    rows: [dbRow({
      // Includes a numeric ?variant=... parameter that generic storefront checks would normally pick up.
      productUrl: "https://acme.example.com/products/classic-tee?variant=456789&sku=456&market=US&utm_source=old",
      variantIds: ["ProductVariant/456789"],
      variants: [{
        id: "ProductVariant/456789",
        title: "Red / S",
        sku: "456",
        url: "https://acme.example.com/products/classic-tee?variant=456789&sku=456&market=US",
      }],
    })],
  }), env);

  const lookup = createShoplineLookup({
    env,
    now: () => NOW_MS,
    dispatch: async (req) => {
      dispatched.push(req);
      verifyRequestSignature(keyPair.publicKey, req);
      assert.equal(req.url, LOOKUP_ENDPOINT);
      assert.doesNotMatch(req.url, /\/v1\/merchants|\/products$/);
      assert.equal(req.headers["ucp-agent"], 'profile="https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai"');
      const parsed = JSON.parse(req.body);
      assert.deepEqual(parsed, {
        market: "US",
        currency: "USD",
        items: [{ merchant_id: "m-shared-1", product_id: "Product/123", variant_ids: ["ProductVariant/456789"] }],
      });
      return {
        items: [{
          status: "ok",
          merchant_id: "m-shared-1",
          product_id: "Product/123",
          market: "US",
          currency: "USD",
          product_url: "https://acme.example.com/products/classic-tee?sku=456&market=US&lang=en#live-view",
          variants: [{
            id: "ProductVariant/456789",
            sku: "456",
            title: "Red / S",
            url: "https://acme.example.com/products/classic-tee?sku=456&market=US#live-variant",
            price: { amount: 2499, currency: "USD" },
            availability: { available: true },
          }],
        }],
      };
    },
  });

  assert.equal(lookup.assumptions.confirmed, false);
  assert.equal(MOCK_CONTRACT_ASSUMPTIONS.method, "POST");

  const surface = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
    env,
    extraSources: [source],
    shoplineLookup: lookup,
    getLiveReader: () => ({
      topK: 10,
      liveBudgetMs: 1000,
      read: async () => { genericReaderCalled++; return []; },
    }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });

  const out = await surface.callTool("search_catalog", { query: "red cotton shirt", market: "US" });
  assert.equal(genericReaderCalled, 0, "generic storefront reader must never bypass scoped SHOPLINE Lookup");
  assert.equal(dispatched.length, 1);
  assert.equal(out.results.length, 1);
  const [item] = out.results;
  assert.deepEqual(item.price, { amount: 24.99, currency: "USD" });
  assert.equal(item.availability, "in_stock");
  assert.equal(item.buy_status, "buyable");
  assert.equal(item.check, "live_verified");
  assert.equal(item.variant_id, "ProductVariant/456789");
  assert.equal(item.product_url, "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=chanceai#live-variant");
});

test("live Lookup: multi-variant product never selects first variant on buyer's behalf", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const env = makeEnv({ keyPair, lookupEnabled: "on" });
  const source = createShoplineSource(async () => ({
    rows: [dbRow({
      variantIds: ["ProductVariant/456", "ProductVariant/457"],
      variants: [
        { id: "ProductVariant/456", title: "Red / S", sku: "456", url: "https://acme.example.com/products/classic-tee?sku=456&market=US" },
        { id: "ProductVariant/457", title: "Red / M", sku: "457", url: "https://acme.example.com/products/classic-tee?sku=457&market=US" },
      ],
    })],
  }), env);

  const lookup = createShoplineLookup({
    env,
    now: () => NOW_MS,
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        product_url: "https://acme.example.com/products/classic-tee?market=US",
        variants: [
          {
            id: "ProductVariant/456",
            sku: "456",
            title: "Red / S",
            url: "https://acme.example.com/products/classic-tee?sku=456&market=US",
            price: { amount: 1999, currency: "USD" },
            availability: { available: true },
          },
          {
            id: "ProductVariant/457",
            sku: "457",
            title: "Red / M",
            url: "https://acme.example.com/products/classic-tee?sku=457&market=US",
            price: { amount: 2299, currency: "USD" },
            availability: { available: true },
          },
        ],
      }],
    }),
  });

  const surface = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
    env,
    extraSources: [source],
    shoplineLookup: lookup,
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });

  const out = await surface.callTool("search_catalog", { query: "shirt", market: "US" });
  const [item] = out.results;
  assert.equal(item.price, null, "must not choose first variant price as product price");
  assert.equal(item.variant_id, undefined, "must not choose first variant_id");
  assert.equal(item.buy_status, "link_only");
  assert.equal(item.check, "options_checked");
  assert.deepEqual(item.reasons, ["option_not_chosen"]);
  assert.deepEqual(item.price_range, { min: 19.99, max: 22.99, currency: "USD" });
  assert.equal(item.product_url, "https://acme.example.com/products/classic-tee?market=US&utm_source=chanceai");
  assert.equal(item.variants.length, 2);
  assert.equal(item.variants[0].product_url, "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=chanceai");
  assert.equal(item.variants[1].product_url, "https://acme.example.com/products/classic-tee?sku=457&market=US&utm_source=chanceai");
});

test("live Lookup: denials, withdrawals, mismatches, wrong key, and disabled live dispatch suppress candidate", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const wrongKeyPair = makeKeyPair("chanceai-key-1");

  for (const [label, dispatch, envOverrides] of [
    ["authorization denial", async () => ({ items: [{ status: "denied", merchant_id: "m-shared-1", product_id: "Product/123" }] }), {}],
    ["merchant withdrawal", async () => ({ items: [{ status: "withdrawn", merchant_id: "m-shared-1", product_id: "Product/123" }] }), {}],
    ["http 403 denied", async () => ({ denied: true, items: [] }), {}],
    ["variant mismatch", async () => ({
      items: [{
        status: "ok", merchant_id: "m-shared-1", product_id: "Product/123", market: "US", currency: "USD",
        variants: [{ id: "ProductVariant/WRONG", price: { amount: 1999, currency: "USD" }, availability: { available: true } }],
      }],
    }), {}],
    ["currency mismatch", async () => ({
      items: [{
        status: "ok", merchant_id: "m-shared-1", product_id: "Product/123", market: "US", currency: "CAD",
        variants: [{ id: "ProductVariant/456", price: { amount: 1999, currency: "CAD" }, availability: { available: true } }],
      }],
    }), {}],
    ["wrong signing key", async () => ({ items: [] }), { UCP_AGENT_SIGNING_PRIVATE_KEY: wrongKeyPair.privPem }],
    ["live network dispatch disabled by default", null, { RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED: "off" }],
  ]) {
    const env = { ...makeEnv({ keyPair, lookupEnabled: "on" }), ...envOverrides };
    const source = createShoplineSource(async () => ({ rows: [dbRow()] }), env);
    let networkTouched = false;
    const lookup = createShoplineLookup({
      env,
      now: () => NOW_MS,
      dispatch,
      fetchImpl: async () => { networkTouched = true; throw new Error("should not reach network"); },
    });
    const surface = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
      env,
      extraSources: [source],
      shoplineLookup: lookup,
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => NOW_MS,
    });
    const out = await surface.callTool("search_catalog", { query: "shirt", market: "US" });
    assert.equal(out.results.length, 0, `${label} must suppress candidate`);
    assert.equal(networkTouched, false, `${label} must never touch live network`);
  }
});

// Exercise the real signed client and timer, injecting only the offline transport.
// A cancelled fetch or body reader can throw AbortError without the deadline firing.
for (const dialect of ["mcp", "ucp"]) {
  const keyPair = makeKeyPair("lookup-deadline");
  for (const [phase, expectedCode, showLink] of [
    ["request cancelled", "ABORT_ERR", false],
    ["body cancelled", "ABORT_ERR", false],
    ["request stalled", "SHOPLINE_LOOKUP_TIMEOUT", true],
    ["body stalled", "SHOPLINE_LOOKUP_TIMEOUT", true],
    ["transport rejects on abort", "SHOPLINE_LOOKUP_TIMEOUT", true],
    ["HTTP denial", undefined, false],
    ["fallback disabled", "SHOPLINE_LOOKUP_TIMEOUT", false],
    ["withdrawn during query", "SHOPLINE_LOOKUP_TIMEOUT", false],
    ["withdrawn during logging", "SHOPLINE_LOOKUP_TIMEOUT", false],
    ["enabled during request", "SHOPLINE_LOOKUP_TIMEOUT", false],
  ]) {
    test("signed SHOPLINE Lookup / " + dialect + " / " + phase, { timeout: 3000 }, async () => {
      const env = makeEnv({
        keyPair, lookupEnabled: "on", liveDispatch: "on",
        allowTimeoutLink: ["fallback disabled", "enabled during request"].includes(phase) ? "off" : "on",
      });
      const now = () => NOW_MS;
      const cancel = () => Object.assign(new Error("cancelled"), { name: "AbortError", code: "ABORT_ERR" });
      const requests = [];
      let reads = 0;
      let lookupError;
      const client = createShoplineLookup({
        env, now,
        fetchImpl: (endpoint, init) => {
          requests.push({ endpoint, init });
          if (phase === "enabled during request") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "on";
          if (phase === "request cancelled") return Promise.reject(cancel());
          if (phase === "HTTP denial") return Promise.resolve({ status: 403, ok: false });
          if (phase === "body cancelled" || phase === "body stalled") {
            return Promise.resolve({ status: 200, ok: true, json: () => {
              reads++;
              return phase === "body cancelled" ? Promise.reject(cancel()) : new Promise(() => {});
            } });
          }
          if (phase === "transport rejects on abort") {
            // Reject synchronously from the listener to race the client's deadline.
            return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(cancel()), { once: true }));
          }
          return new Promise(() => {});
        },
      });
      const source = createShoplineSource(async () => {
        if (phase === "withdrawn during query") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "off";
        return { rows: [dbRow()] };
      }, env);
      const surface = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
        dialect, env, now, extraSources: [source],
        invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
        log: { info() {
          if (phase === "withdrawn during logging") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "off";
        } },
        shoplineLookup: {
          ...client,
          async lookupBatch(args) {
            try { return await client.lookupBatch({ ...args, timeoutMs: 20 }); }
            catch (error) { lookupError = error; throw error; }
          },
        },
      });
      const query = "red cotton shirt";
      const args = dialect === "mcp" ? { query, market: "US" } : {
        meta: { "ucp-agent": { profile: "https://caller.example/p" } },
        catalog: { query, context: { address_country: "US" } },
      };
      const out = await surface.callTool("search_catalog", args);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].endpoint, LOOKUP_ENDPOINT);
      assert.ok(requests[0].init.headers.signature);
      assert.equal(requests[0].init.signal.aborted, expectedCode === "SHOPLINE_LOOKUP_TIMEOUT");
      assert.equal(reads, phase.startsWith("body ") ? 1 : 0);
      assert.equal(lookupError?.code, expectedCode);
      assert.equal(out.results.length, showLink ? 1 : 0);
      assert.equal(out.counts.total, out.results.length);
      if (showLink) {
        const [item] = out.results;
        assert.deepEqual(item.reasons, ["live_lookup_timeout"]);
        assert.equal(item.buy_status, "link_only");
        assert.equal(item.check, "not_checked");
        assert.equal(item.price, null);
        assert.equal(item.availability, null);
      }
    });
  }
}

test("live Lookup timeout: allows unpriced link only when auth is independently current AND policy allows it", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const timeoutDispatch = async () => {
    const err = new Error("timeout");
    err.code = "SHOPLINE_LOOKUP_TIMEOUT";
    err.name = "AbortError";
    throw err;
  };

  // 1. Default policy (allowTimeoutLink=off): omitted on timeout.
  const envDefault = makeEnv({ keyPair, lookupEnabled: "on", allowTimeoutLink: "off" });
  const surfDefault = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
    env: envDefault,
    extraSources: [createShoplineSource(async () => ({ rows: [dbRow()] }), envDefault)],
    shoplineLookup: createShoplineLookup({ env: envDefault, now: () => NOW_MS, dispatch: timeoutDispatch }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  assert.equal((await surfDefault.callTool("search_catalog", { query: "shirt", market: "US" })).results.length, 0);

  // 2. Policy allows timeout link AND auth is independently current -> unpriced attributed link kept.
  const envAllow = makeEnv({ keyPair, lookupEnabled: "on", allowTimeoutLink: "on" });
  const surfAllow = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
    env: envAllow,
    extraSources: [createShoplineSource(async () => ({ rows: [dbRow()] }), envAllow)],
    shoplineLookup: createShoplineLookup({ env: envAllow, now: () => NOW_MS, dispatch: timeoutDispatch }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  const allowedOut = await surfAllow.callTool("search_catalog", { query: "shirt", market: "US" });
  assert.equal(allowedOut.results.length, 1);
  assert.equal(allowedOut.results[0].price, null);
  assert.equal(allowedOut.results[0].availability, null);
  assert.equal(allowedOut.results[0].buy_status, "link_only");
  assert.deepEqual(allowedOut.results[0].reasons, ["live_lookup_timeout"]);
  assert.equal(allowedOut.results[0].product_url, "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=chanceai");

  // 3. Policy allows timeout link BUT auth is expired -> omitted!
  const surfExpired = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
    env: envAllow,
    extraSources: [createShoplineSource(async () => ({ rows: [dbRow({ authVerifiedAt: EXPIRED_AUTH_ISO })] }), envAllow)],
    shoplineLookup: createShoplineLookup({ env: envAllow, now: () => NOW_MS, dispatch: timeoutDispatch }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  assert.equal((await surfExpired.callTool("search_catalog", { query: "shirt", market: "US" })).results.length, 0);
});

test("attribution: replaces all prior utm_source with one trusted slug, preserves SKU/variant/market/lang/escaping/fragment, blocks open redirects & signed URLs, keeps global productLink strict", () => {
  // Exact expected example from brief.
  assert.equal(
    renderAttributedShoplineUrl("acme.example.com", "https://acme.example.com/products/classic-tee?sku=456&market=US", "chanceai"),
    "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=chanceai",
  );
  // Replaces multiple prior utm_source entries, strips fbclid/utm_medium, preserves raw escaping and fragment.
  assert.equal(
    renderAttributedShoplineUrl(
      "acme.example.com",
      "https://acme.example.com/products/classic-tee?utm_source=old&sku=456&UTM_SOURCE=dup&fbclid=xyz&market=US&lang=en-US&color=Red%20Cotton#size-s",
      "chanceai",
    ),
    "https://acme.example.com/products/classic-tee?sku=456&market=US&lang=en-US&color=Red%20Cotton&utm_source=chanceai#size-s",
  );
  // Rejects open redirects, cross-domain links, signed URLs, non-HTTPS, and bad slugs.
  for (const bad of [
    "https://evil.example/products/classic-tee?sku=456",
    "http://acme.example.com/products/classic-tee?sku=456",
    "https://acme.example.com/products/classic-tee?redirect=https://evil.example",
    "https://acme.example.com/products/classic-tee?next=//evil.example",
    "https://acme.example.com/products/classic-tee?X-Amz-Signature=deadbeef",
    "https://acme.example.com/products/classic-tee?ticket=secret",
    "https://acme.example.com/products/classic-tee?token=signed",
    "https://acme.example.com/checkout?sku=456",
    "https://acme.example.com/products/classic-tee#!https://evil.example",
  ]) {
    assert.equal(validateShoplineDestination("acme.example.com", bad), null, bad);
    assert.equal(renderAttributedShoplineUrl("acme.example.com", bad, "chanceai"), null, bad);
  }
  assert.equal(renderAttributedShoplineUrl("acme.example.com", "https://acme.example.com/products/classic-tee", "BadSlug"), null);

  // Global recallStoredSource.productLink stays strict and unrelaxed (strips sku & market).
  assert.deepEqual(
    productLink("acme.example.com", "https://acme.example.com/products/classic-tee?sku=456&market=US"),
    { merchant_domain: "acme.example.com", product_url: "https://acme.example.com/products/classic-tee" },
  );

  // Pivota redirect wrapper helper stamps inner destination with utm_source=chanceai before wrapping.
  const wrapped = preserveShoplineAttributionInRedirect({
    destinationUrl: "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=old",
    merchantDomain: "acme.example.com",
    slug: "chanceai",
    allowedRedirectHosts: ["api.pivota.cc"],
    buildRedirectUrl: (dest) => `https://api.pivota.cc/r?token=${Buffer.from(dest).toString("base64url")}`,
  });
  assert.equal(wrapped.destination_url, "https://acme.example.com/products/classic-tee?sku=456&market=US&utm_source=chanceai");
  assert.ok(wrapped.redirect_url.startsWith("https://api.pivota.cc/r?token="));
  // Refuses wrapper that appends duplicate utm_source or uses unapproved redirect host.
  assert.equal(preserveShoplineAttributionInRedirect({
    destinationUrl: "https://acme.example.com/products/classic-tee?sku=456",
    merchantDomain: "acme.example.com",
    slug: "chanceai",
    allowedRedirectHosts: ["api.pivota.cc"],
    buildRedirectUrl: () => "https://api.pivota.cc/r?token=abc&utm_source=pivota",
  }), null);
  assert.equal(preserveShoplineAttributionInRedirect({
    destinationUrl: "https://acme.example.com/products/classic-tee?sku=456",
    merchantDomain: "acme.example.com",
    slug: "chanceai",
    allowedRedirectHosts: ["api.pivota.cc"],
    buildRedirectUrl: () => "https://evil.example/r?token=abc",
  }), null);
});

// --- Codex review regression tests (Findings 1, 2, 4, 5) -----------------------------------------------------

test("Finding 1: 11+ candidates on request-wide denial, primary outage, and exhausted deadline never leak unverified rows on MCP or UCP", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const elevenRows = Array.from({ length: 11 }, (_, i) => dbRow({
    productId: `Product/${i}`,
    productUrl: `https://acme.example.com/products/tee-${i}?market=US`,
    variantIds: ["v1"],
    variants: [{ id: "v1", sku: `sku-${i}`, url: `https://acme.example.com/products/tee-${i}?market=US&sku=sku-${i}` }],
  }));

  for (const dialect of ["mcp", "ucp"]) {
    const reqArgs = dialect === "ucp"
      ? { meta: { "ucp-agent": { profile: "https://caller.example/p" } }, catalog: { query: "tee", context: { address_country: "US" } } }
      : { query: "tee", market: "US" };

    // 1A: 11 candidates + allowTimeoutLink=on + request-wide denial -> ALL 11 suppressed (not just first 10).
    const envDeny = makeEnv({ keyPair, lookupEnabled: "on", allowTimeoutLink: "on" });
    const surfDeny = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
      dialect,
      env: envDeny,
      extraSources: [createShoplineSource(async () => ({ rows: elevenRows }), envDeny)],
      shoplineLookup: createShoplineLookup({ env: envDeny, now: () => NOW_MS, dispatch: async () => ({ denied: true, items: [] }) }),
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => NOW_MS,
    });
    assert.equal((await surfDeny.callTool("search_catalog", reqArgs)).results.length, 0, `${dialect} batch denial must hide row 11 too`);

    // 1B: Primary MERCHANT_UNAVAILABLE outage must NOT bypass enabled Lookup when fallback is off, while unrelated sources still work.
    const envOutage = makeEnv({ keyPair, lookupEnabled: "on", allowTimeoutLink: "off" });
    const unrelated = {
      name: "affiliate",
      kind: "stored",
      search: async () => [{ title: "Affiliate Tee", merchant_domain: "other.example", product_url: "https://other.example/products/a" }],
    };
    const surfOutage = recallServeSurface({ callTool: async () => ({ status: "error", error: { code: "MERCHANT_UNAVAILABLE" } }) }, {
      dialect,
      env: envOutage,
      extraSources: [createShoplineSource(async () => ({ rows: [elevenRows[0]] }), envOutage), unrelated],
      shoplineLookup: createShoplineLookup({ env: envOutage, now: () => NOW_MS, dispatch: async () => ({ denied: true, items: [] }) }),
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => NOW_MS,
    });
    const outageOut = await surfOutage.callTool("search_catalog", reqArgs);
    assert.equal(outageOut.results.filter((r) => r.source === "shopline").length, 0, `${dialect} outage must not bypass enabled Lookup`);
    assert.equal(outageOut.results.filter((r) => r.source === "affiliate").length, 1, `${dialect} unrelated source keeps working`);

    // 1C: Exhausted search deadline before Lookup starts is NOT a Lookup timeout -> omitted even when allowTimeoutLink=on.
    let clock = NOW_MS;
    const surfExhausted = recallServeSurface({
      callTool: async () => {
        clock += 6000; // exceed BUDGET_MS (5000ms)
        return { status: "success", products: [] };
      },
    }, {
      dialect,
      env: envDeny,
      extraSources: [createShoplineSource(async () => ({ rows: [elevenRows[0]] }), envDeny)],
      shoplineLookup: createShoplineLookup({
        env: envDeny,
        now: () => clock,
        dispatch: async () => { throw new Error("should not run after deadline"); },
      }),
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => clock,
    });
    assert.equal((await surfExhausted.callTool("search_catalog", reqArgs)).results.length, 0, `${dialect} exhausted deadline must omit scoped rows`);
  }
});

test("Finding 2: auth_replayed and ambiguous/dual credentials make zero scoped DB or Lookup calls, including through composed federated surface", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const env = { ...makeEnv({ keyPair, lookupEnabled: "on" }), MCP_FEDERATED_DISCOVERY_AGENT_IDS: AGENT_CHANCE };
  let dbCalls = 0;
  let lookupCalls = 0;

  const source = createShoplineSource(async () => { dbCalls++; return { rows: [dbRow()] }; }, env);
  const lookup = createShoplineLookup({ env, now: () => NOW_MS, dispatch: async () => { lookupCalls++; return { items: [] }; } });

  for (const badCtx of [
    { auth_replayed: true },
    { ambiguous_credentials: true, dual_credentials: true },
    { introspect_auth_source: "emergency_fallback" },
  ]) {
    const legacy = recallServeSurface({ callTool: async () => ({ status: "success", products: [] }) }, {
      env,
      extraSources: [source],
      shoplineLookup: lookup,
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE, ...badCtx }),
      now: () => NOW_MS,
    });
    const out = await legacy.callTool("search_catalog", { query: "tee", market: "US" });
    assert.equal((out.results || []).filter((r) => r.source === "shopline").length, 0, JSON.stringify(badCtx));

    // Composed server stack: federatedCatalogSurface wrapping legacy + rankedPrimary (extraSources: []).
    const primary = { tools: [{ name: "search_catalog" }], callTool: async () => ({ status: "success", products: [] }) };
    const rankedPrimary = recallServeSurface(primary, {
      env,
      extraSources: [],
      requirePrimary: true,
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE, ...badCtx }),
      now: () => NOW_MS,
    });
    const composed = federatedCatalogSurface(legacy, {
      primary,
      rankedPrimary,
      env,
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE, ...badCtx }),
      isSynthetic: () => false,
      queryWithheld: () => true,
      queryWithBudget: async () => ({ rows: [] }),
    });
    const composedOut = await composed.callTool("search_catalog", { query: "tee", market: "US" });
    assert.equal((composedOut.results || []).filter((r) => r.source === "shopline").length, 0);
  }
  assert.equal(dbCalls, 0, "denied contexts must make zero scoped DB queries");
  assert.equal(lookupCalls, 0, "denied contexts must make zero Lookup calls");
});

test("Finding 4: distinct SKU links survive generic live URL, selector conflicts & null status are refused, duplicate selectors fail, and short ?variant=456 survives", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");

  // 4A: Distinct stored SKU links survive when live reply returns generic parent product_url without per-variant url.
  const envLookup = makeEnv({ keyPair, lookupEnabled: "on" });
  const parentUrl = "https://acme.example.com/products/tee0?market=US";
  const skuSurface = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
    env: envLookup,
    extraSources: [createShoplineSource(async () => ({
      rows: [dbRow({
        productUrl: parentUrl,
        variantIds: ["v1", "v2"],
        variants: [
          { id: "v1", sku: "v1", url: `${parentUrl}&sku=v1` },
          { id: "v2", sku: "v2", url: `${parentUrl}&sku=v2` },
        ],
      })],
    }), envLookup)],
    shoplineLookup: createShoplineLookup({
      env: envLookup,
      now: () => NOW_MS,
      dispatch: async () => ({
        items: [{
          status: "ok",
          merchant_id: "m-shared-1",
          product_id: "Product/123",
          market: "US",
          currency: "USD",
          product_url: parentUrl,
          variants: [
            { id: "v1", sku: "v1", price: { amount: 1299, currency: "USD" }, availability: { available: true } },
            { id: "v2", sku: "v2", price: { amount: 1499, currency: "USD" }, availability: { available: true } },
          ],
        }],
      }),
    }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  const skuOut = await skuSurface.callTool("search_catalog", { query: "tee", market: "US" });
  assert.deepEqual(skuOut.results[0].variants.map((v) => new URL(v.product_url).searchParams.get("sku")), ["v1", "v2"]);
  assert.deepEqual(skuOut.results[0].variants.map((v) => new URL(v.product_url).searchParams.get("utm_source")), ["chanceai", "chanceai"]);

  // 4B: Same-host wrong option selector (v1 sku=red with URL sku=blue) is refused.
  const conflictSurface = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
    env: envLookup,
    extraSources: [createShoplineSource(async () => ({
      rows: [dbRow({
        productUrl: parentUrl,
        variantIds: ["v1"],
        variants: [{ id: "v1", sku: "red" }],
      })],
    }), envLookup)],
    shoplineLookup: createShoplineLookup({
      env: envLookup,
      now: () => NOW_MS,
      dispatch: async () => ({
        items: [{
          status: "ok",
          merchant_id: "m-shared-1",
          product_id: "Product/123",
          market: "US",
          currency: "USD",
          variants: [{
            id: "v1",
            sku: "red",
            url: `${parentUrl}&sku=blue`,
            price: { amount: 1299, currency: "USD" },
            availability: { available: true },
          }],
        }],
      }),
    }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  assert.equal((await conflictSurface.callTool("search_catalog", { query: "tee", market: "US" })).results.length, 0);

  // 4C: Explicit null status cannot affirm a live result.
  const nullStatusSurface = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
    env: envLookup,
    extraSources: [createShoplineSource(async () => ({ rows: [dbRow()] }), envLookup)],
    shoplineLookup: createShoplineLookup({
      env: envLookup,
      now: () => NOW_MS,
      dispatch: async () => ({
        items: [{
          status: null,
          merchant_id: "m-shared-1",
          product_id: "Product/123",
          market: "US",
          currency: "USD",
          variants: [{ id: "ProductVariant/456", price: { amount: 1299, currency: "USD" }, availability: { available: true } }],
        }],
      }),
    }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  assert.equal((await nullStatusSurface.callTool("search_catalog", { query: "tee", market: "US" })).results.length, 0);

  // 4D: Duplicate selectors are rejected; valid short ?variant=456 survives scoped SHOPLINE while global productLink stays strict.
  assert.equal(validateShoplineDestination("acme.example.com", `${parentUrl}&sku=red&sku=blue`), null);
  assert.equal(validateShoplineDestination("acme.example.com", `${parentUrl}&variant=1&variant=2`), null);
  const envFeedOnly = makeEnv({ keyPair, lookupEnabled: "off" });
  const shortVariantSurface = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
    env: envFeedOnly,
    extraSources: [createShoplineSource(async () => ({
      rows: [dbRow({ productUrl: `${parentUrl}&variant=456` })],
    }), envFeedOnly)],
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  const shortOut = await shortVariantSurface.callTool("search_catalog", { query: "tee", market: "US" });
  assert.equal(shortOut.results.length, 1);
  assert.equal(shortOut.results[0].product_url, "https://acme.example.com/products/tee0?market=US&variant=456&utm_source=chanceai");
  // Global recallStoredSource.productLink still rejects short 3-digit ?variant=456.
  assert.equal(productLink("acme.example.com", `${parentUrl}&variant=456`), null);
});

test("Finding 5: seller-proof enforces blocked, trial-cap, and allowed verdicts for multi-variant SHOPLINE rows and regroups", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const env = { ...makeEnv({ keyPair, lookupEnabled: "on" }), RECALL_SELLER_PROOF: "on" };

  for (const [verdict, expectedReason, expectStripped] of [
    [{ allowed: false, reason: "seller_blocked" }, "seller_blocked", true],
    [{ allowed: false, reason: "trial_over_cap" }, "seller_trial_limit", true],
    [{ allowed: true, reason: "ok" }, "option_not_chosen", false],
  ]) {
    let contacted = 0;
    let askedMinor = null;
    const proof = () => ({
      baseUrl: "https://backend.example",
      opsIdentity: { getToken: () => "test.only.offline" },
      fetchImpl: async (_, opts) => {
        contacted++;
        const batch = JSON.parse(opts.body);
        askedMinor = batch[0].total_minor;
        return { ok: true, json: async () => batch.map((r) => ({ ...r, ...verdict })) };
      },
    });
    const surface = recallServeSurface({
      callTool: async () => ({
        products: [{
          product_id: "p-unverified",
          merchant_id: "m-other",
          title: "Other Store Shirt",
          destination_url: "https://other.example/products/shirt",
        }],
      }),
    }, {
      env,
      extraSources: [createShoplineSource(async () => ({
        rows: [dbRow({
          productUrl: "https://acme.example.com/products/tee?market=US",
          variantIds: ["v1", "v2"],
          variants: [
            { id: "v1", sku: "v1", url: "https://acme.example.com/products/tee?sku=v1" },
            { id: "v2", sku: "v2", url: "https://acme.example.com/products/tee?sku=v2" },
          ],
        })],
      }), env)],
      shoplineLookup: createShoplineLookup({
        env,
        now: () => NOW_MS,
        dispatch: async () => ({
          items: [{
            status: "ok",
            merchant_id: "m-shared-1",
            product_id: "Product/123",
            market: "US",
            currency: "USD",
            variants: [
              { id: "v1", sku: "v1", price: { amount: 1299, currency: "USD" }, availability: { available: true } },
              { id: "v2", sku: "v2", price: { amount: 1899, currency: "USD" }, availability: { available: true } },
            ],
          }],
        }),
      }),
      getSellerProof: proof,
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => NOW_MS,
    });
    const out = await surface.callTool("search_catalog", { query: "shirt", market: "US" });
    assert.equal(contacted, 1, `seller proof must be called for ${verdict.reason}`);
    assert.equal(askedMinor, 1299, "seller proof must check lowest option price");
    const row = out.results.find((r) => r.source === "shopline");
    assert.deepEqual(row.reasons, [expectedReason]);
    if (expectStripped) {
      assert.equal(row.price_range, undefined);
      assert.equal(row.price, null);
      assert.ok(row.variants.every((v) => v.price === undefined && v.price_as_of === undefined && v.availability === undefined));
    } else {
      assert.deepEqual(row.price_range, { min: 12.99, max: 18.99, currency: "USD" });
      assert.equal(row.variants[0].price.amount, 12.99);
      assert.equal(out.results[0].source, "shopline", "allowed multi-variant in-stock SHOPLINE ranks in group 0");
    }
  }
});

test("Re-review issue 3: repeated generic parent URLs preserve stored SKU links, multi-variant parent rejects unauthorized/implicit selectors, and contradictory market/country/currency destinations are rejected", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const envLookup = makeEnv({ keyPair, lookupEnabled: "on" });
  const parentUrl = "https://acme.example.com/products/tee0?market=US";
  const ids = ["v1", "v2"];
  const storedMulti = dbRow({
    productUrl: parentUrl,
    variantIds: ids,
    variants: ids.map((id) => ({ id, sku: id, url: `${parentUrl}&sku=${id}` })),
  });

  // 1. Generic parent URL repeated on every live option must NOT overwrite distinct stored SKU URLs.
  const repeatedSurf = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
    env: envLookup,
    extraSources: [createShoplineSource(async () => ({ rows: [storedMulti] }), envLookup)],
    shoplineLookup: createShoplineLookup({
      env: envLookup,
      now: () => NOW_MS,
      dispatch: async () => ({
        items: [{
          status: "ok",
          merchant_id: "m-shared-1",
          product_id: "Product/123",
          market: "US",
          currency: "USD",
          product_url: parentUrl,
          variants: ids.map((id) => ({
            id,
            sku: id,
            url: parentUrl,
            price: { amount: 1299, currency: "USD" },
            availability: { available: true },
          })),
        }],
      }),
    }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  const repeatedOut = await repeatedSurf.callTool("search_catalog", { query: "tee", market: "US" });
  assert.deepEqual(repeatedOut.results[0].variants.map((v) => new URL(v.product_url).searchParams.get("sku")), ids);
  assert.deepEqual(repeatedOut.results[0].variants.map((v) => new URL(v.product_url).searchParams.get("utm_source")), ["chanceai", "chanceai"]);

  // 1b. When neither live nor stored has an exact option URL on a multi-variant product, omit option product_url rather than repeating parent.
  const noOptionUrlStored = dbRow({
    productUrl: parentUrl,
    variantIds: ids,
    variants: ids.map((id) => ({ id, sku: id })),
  });
  const omitOptSurf = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
    env: envLookup,
    extraSources: [createShoplineSource(async () => ({ rows: [noOptionUrlStored] }), envLookup)],
    shoplineLookup: createShoplineLookup({
      env: envLookup,
      now: () => NOW_MS,
      dispatch: async () => ({
        items: [{
          status: "ok",
          merchant_id: "m-shared-1",
          product_id: "Product/123",
          market: "US",
          currency: "USD",
          product_url: parentUrl,
          variants: ids.map((id) => ({
            id,
            sku: id,
            url: parentUrl,
            price: { amount: 1299, currency: "USD" },
            availability: { available: true },
          })),
        }],
      }),
    }),
    invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
    now: () => NOW_MS,
  });
  const omitOptOut = await omitOptSurf.callTool("search_catalog", { query: "tee", market: "US" });
  assert.equal(omitOptOut.results[0].product_url, `${parentUrl}&utm_source=chanceai`);
  assert.ok(omitOptOut.results[0].variants.every((v) => v.product_url === undefined));

  // 2. Multi-variant live parent pointing to sku=outside (or implicitly selecting v1) is rejected.
  for (const badParent of [`${parentUrl}&sku=outside`, `${parentUrl}&sku=v1`]) {
    const badParentSurf = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
      env: envLookup,
      extraSources: [createShoplineSource(async () => ({ rows: [storedMulti] }), envLookup)],
      shoplineLookup: createShoplineLookup({
        env: envLookup,
        now: () => NOW_MS,
        dispatch: async () => ({
          items: [{
            status: "ok",
            merchant_id: "m-shared-1",
            product_id: "Product/123",
            market: "US",
            currency: "USD",
            product_url: badParent,
            variants: ids.map((id) => ({
              id,
              sku: id,
              price: { amount: 1299, currency: "USD" },
              availability: { available: true },
            })),
          }],
        }),
      }),
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => NOW_MS,
    });
    assert.equal((await badParentSurf.callTool("search_catalog", { query: "tee", market: "US" })).results.length, 0, badParent);
  }

  // 3. Contradictory market, country, or currency parameters on live or stored destinations are rejected.
  for (const badScopeUrl of [
    "https://acme.example.com/products/tee0?market=CA&currency=CAD",
    "https://acme.example.com/products/tee0?country=GB",
    "https://acme.example.com/products/tee0?market=US&currency=EUR",
  ]) {
    const badLiveSurf = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
      env: envLookup,
      extraSources: [createShoplineSource(async () => ({ rows: [dbRow()] }), envLookup)],
      shoplineLookup: createShoplineLookup({
        env: envLookup,
        now: () => NOW_MS,
        dispatch: async () => ({
          items: [{
            status: "ok",
            merchant_id: "m-shared-1",
            product_id: "Product/123",
            market: "US",
            currency: "USD",
            variants: [{
              id: "ProductVariant/456",
              url: badScopeUrl,
              price: { amount: 1299, currency: "USD" },
              availability: { available: true },
            }],
          }],
        }),
      }),
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => NOW_MS,
    });
    assert.equal((await badLiveSurf.callTool("search_catalog", { query: "tee", market: "US" })).results.length, 0, badScopeUrl);

    // Stored feed destination with contradictory market/currency is also dropped at read time.
    const envFeedOnly = makeEnv({ keyPair, lookupEnabled: "off" });
    const storedSource = createShoplineSource(async () => ({ rows: [dbRow({ productUrl: badScopeUrl })] }), envFeedOnly);
    assert.deepEqual(await storedSource.search({ query: "tee", market: "US" }, { agentId: AGENT_CHANCE }), [], badScopeUrl);
  }
});

test("Recheck 3: neutral rendered parent, positive option proof, cross-option SKU rejection, dual-parent comparison, and positive controls", async () => {
  const keyPair = makeKeyPair("chanceai-key-1");
  const envLookup = makeEnv({ keyPair, lookupEnabled: "on" });
  const parentUrl = "https://acme.example.com/products/tee0?market=US";
  const ids = ["v1", "v2"];
  const runSearch = async ({ rows, dispatch }) => {
    const surface = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
      env: envLookup,
      extraSources: [createShoplineSource(async () => ({ rows }), envLookup)],
      shoplineLookup: createShoplineLookup({ env: envLookup, now: () => NOW_MS, dispatch }),
      invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      now: () => NOW_MS,
    });
    return (await surface.callTool("search_catalog", { query: "tee", market: "US" })).results;
  };

  // 1. Stored parent selects sku=v1 and Lookup omits product_url -> suppress (never silently select v1 or strip params).
  const selectorStoredRow = dbRow({
    productUrl: `${parentUrl}&sku=v1`,
    variantIds: ids,
    variants: ids.map((id) => ({ id, sku: id, url: `${parentUrl}&sku=${id}` })),
  });
  const omittedParentResults = await runSearch({
    rows: [selectorStoredRow],
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        variants: ids.map((id) => ({
          id,
          sku: id,
          price: { amount: 1299, currency: "USD" },
          availability: { available: true },
        })),
      }],
    }),
  });
  assert.equal(omittedParentResults.length, 0, "ambiguous multi-variant row without a neutral parent must be suppressed");

  // 1b. Positive control: same stored row, but Lookup provides a validated neutral parent -> kept with neutral parent & distinct option links.
  const neutralLiveParentResults = await runSearch({
    rows: [selectorStoredRow],
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        product_url: `${parentUrl}&utm_source=legacy_feed`,
        variants: ids.map((id) => ({
          id,
          sku: id,
          price: { amount: 1299, currency: "USD" },
          availability: { available: true },
        })),
      }],
    }),
  });
  assert.equal(neutralLiveParentResults.length, 1);
  const neutralParentParsed = new URL(neutralLiveParentResults[0].product_url);
  assert.equal(neutralParentParsed.searchParams.has("sku"), false);
  assert.equal(neutralParentParsed.searchParams.get("market"), "US");
  assert.deepEqual(neutralParentParsed.searchParams.getAll("utm_source"), ["chanceai"]);
  assert.deepEqual(
    neutralLiveParentResults[0].variants.map((v) => new URL(v.product_url).searchParams.get("sku")),
    ids,
  );
  assert.ok(neutralLiveParentResults[0].variants.every(
    (v) => new URL(v.product_url).searchParams.getAll("utm_source").join(",") === "chanceai",
  ));

  // 2. Shared SKU echoed by Lookup when only v1 owns sku=456 -> inconsistent Lookup rejected (v2 never clicks through to sku=456).
  const oneKnownSkuRow = dbRow({
    productUrl: parentUrl,
    variantIds: ids,
    variants: ids.map((id) => ({
      id,
      ...(id === "v1" ? { sku: "456" } : {}),
      url: `${parentUrl}&variant=${id}`,
    })),
  });
  const sharedSkuResults = await runSearch({
    rows: [oneKnownSkuRow],
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        product_url: parentUrl,
        variants: ids.map((id, i) => ({
          id,
          url: `${parentUrl}&sku=456`,
          price: { amount: i ? 2599 : 1299, currency: "USD" },
          availability: { available: true },
        })),
      }],
    }),
  });
  assert.equal(sharedSkuResults.length, 0, "Lookup attaching v1's SKU to v2 must be rejected");

  // 2b. Unproven SKU echoed across both variants when neither variant has a known SKU (differing only in tracking)
  //     must fall back to proven stored variant links rather than colliding on sku=999.
  const noKnownSkuRow = dbRow({
    productUrl: parentUrl,
    variantIds: ids,
    variants: ids.map((id) => ({ id, url: `${parentUrl}&variant=${id}` })),
  });
  const unprovenSkuResults = await runSearch({
    rows: [noKnownSkuRow],
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        product_url: parentUrl,
        variants: ids.map((id, i) => ({
          id,
          url: `${parentUrl}&sku=999&utm_source=dup${i}`,
          price: { amount: i ? 2599 : 1299, currency: "USD" },
          availability: { available: true },
        })),
      }],
    }),
  });
  assert.equal(unprovenSkuResults.length, 1);
  assert.deepEqual(
    unprovenSkuResults[0].variants.map((v) => new URL(v.product_url).searchParams.get("variant")),
    ids,
  );
  assert.ok(unprovenSkuResults[0].variants.every((v) => !new URL(v.product_url).searchParams.has("sku")));

  // 2c. Positive control: distinct proven live option links (unique SKU for v1, variant selector for v2) are preserved.
  const distinctLiveResults = await runSearch({
    rows: [oneKnownSkuRow],
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        product_url: parentUrl,
        variants: [
          { id: "v1", url: `${parentUrl}&sku=456&utm_source=old1`, price: { amount: 1299, currency: "USD" }, availability: { available: true } },
          { id: "v2", url: `${parentUrl}&variant=v2&utm_source=old2`, price: { amount: 2599, currency: "USD" }, availability: { available: true } },
        ],
      }],
    }),
  });
  assert.equal(distinctLiveResults.length, 1);
  assert.equal(new URL(distinctLiveResults[0].variants[0].product_url).searchParams.get("sku"), "456");
  assert.equal(new URL(distinctLiveResults[0].variants[1].product_url).searchParams.get("variant"), "v2");
  assert.ok(distinctLiveResults[0].variants.every(
    (v) => new URL(v.product_url).searchParams.getAll("utm_source").join(",") === "chanceai",
  ));

  // 3. Live neutral parent changes path while both stored option URLs repeat the old neutral parent -> omit option URLs.
  const repeatedOldParentStoredRow = dbRow({
    productUrl: parentUrl,
    variantIds: ids,
    variants: ids.map((id) => ({ id, sku: id, url: parentUrl })),
  });
  const changedParentResults = await runSearch({
    rows: [repeatedOldParentStoredRow],
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        product_url: "https://acme.example.com/products/new-tee?market=US",
        variants: ids.map((id) => ({
          id,
          sku: id,
          price: { amount: 1299, currency: "USD" },
          availability: { available: true },
        })),
      }],
    }),
  });
  assert.equal(changedParentResults.length, 1);
  assert.equal(changedParentResults[0].product_url, "https://acme.example.com/products/new-tee?market=US&utm_source=chanceai");
  assert.ok(changedParentResults[0].variants.every((v) => v.product_url === undefined));

  // 3b. Positive control: distinct variant-specific paths (distinct from both live and stored parent paths) are preserved.
  const distinctPathStoredRow = dbRow({
    productUrl: parentUrl,
    variantIds: ids,
    variants: [
      { id: "v1", sku: "v1", url: "https://acme.example.com/products/tee0-red?market=US" },
      { id: "v2", sku: "v2", url: "https://acme.example.com/products/tee0-blue?market=US" },
    ],
  });
  const distinctPathResults = await runSearch({
    rows: [distinctPathStoredRow],
    dispatch: async () => ({
      items: [{
        status: "ok",
        merchant_id: "m-shared-1",
        product_id: "Product/123",
        market: "US",
        currency: "USD",
        product_url: "https://acme.example.com/products/new-tee?market=US",
        variants: ids.map((id) => ({
          id,
          sku: id,
          price: { amount: 1299, currency: "USD" },
          availability: { available: true },
        })),
      }],
    }),
  });
  assert.equal(distinctPathResults.length, 1);
  assert.deepEqual(
    distinctPathResults[0].variants.map((v) => v.product_url),
    [
      "https://acme.example.com/products/tee0-red?market=US&utm_source=chanceai",
      "https://acme.example.com/products/tee0-blue?market=US&utm_source=chanceai",
    ],
  );
});

test("scoped SQL projects the poll deadline and keeps it private", async () => {
  const env = makeEnv({ keyPair: makeKeyPair("poll") });
  const row = dbRow();
  const source = createShoplineSource(async sql => {
    assert.match(sql.split("FROM public.ucp_feed_polls")[0], /\bp\.next_at\b/);
    assert.match(sql, /p\.next_at\s*>\s*now\(\)/);
    return { rows: [row] };
  }, env);
  const [item] = await source.search({ query: "shirt", market: "US" }, { agentId: AGENT_CHANCE });
  assert.deepEqual(item[shoplineSourceMod.SHOPLINE_META].next_at, row.next_at);
  assert.ok(!JSON.stringify(item).includes("next_at"));
});

for (const transport of ["dispatch", "fetchImpl"]) {
  test("signed Lookup rechecks the deadline before " + transport, async () => {
    const env = makeEnv({ keyPair: makeKeyPair("poll"), lookupEnabled: "on", liveDispatch: "on" });
    let clock = NOW_MS;
    let sends = 0;
    let signatures = 0;
    const client = createShoplineLookup({
      env,
      now: () => {
        signatures++;
        clock += 10;
        return clock;
      },
      [transport]: async () => {
        sends++;
        return { ok: true, status: 200, items: [], json: async () => ({ items: [] }) };
      },
    });
    const surface = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
      env, now: () => clock, invokeContext: () => ({ auth_mode: "api_key", agent_id: AGENT_CHANCE }),
      extraSources: [createShoplineSource(async () => ({
        rows: [{ ...dbRow(), next_at: new Date(NOW_MS + 10) }],
      }), env)],
      shoplineLookup: client,
    });
    const result = await surface.callTool("search_catalog", { query: "shirt", market: "US" });
    assert.equal(signatures, 1);
    assert.equal(sends, 0);
    assert.equal(result.counts.total, 0);
    clock = NOW_MS - 1;
    await surface.callTool("search_catalog", { query: "shirt", market: "US" });
    assert.equal(sends, 1, "one millisecond before the deadline still permits dispatch");
  });
}

// The authorization window closes 10 ms after search starts. Move the clock
// explicitly at each async boundary so the tests do not depend on wall time.
for (const dialect of ["mcp", "ucp"]) {
  const cases = [
    // phase, expected SQL calls, Lookup calls, visible scoped results
    ["all-off", 0, 0, 0],
    ["source-off", 0, 0, 0],
    ["control", 1, 1, 1],
    ["expiry-db", 1, 0, 0],
    ["expiry-lookup", 1, 1, 0],
    ["expiry-roster-only", 1, 0, 0],
    ["expiry-store-only", 1, 0, 0],
    ["pg-timestamp-control", 1, 1, 1],
    ["revoke-binding", 1, 0, 0],
    ["revoke-caller", 1, 0, 0],
    ["revoke-allowlist", 1, 0, 0],
    ["disable-source", 1, 0, 0],
    ["change-profile", 1, 0, 0],
    ["change-endpoint", 1, 0, 0],
    ["disable-lookup", 1, 0, 0],
    ["disable-dispatch", 1, 1, 0],
    ["missing-context", 1, 0, 0],
    ["change-caller-during-lookup", 1, 1, 0],
    ["change-source-during-lookup", 1, 1, 0],
    ["synthetic-during-lookup", 1, 1, 0],
    ["timeout-revoked", 1, 1, 0],
    ["feed-only-expired", 1, 0, 0],
    ["feed-only-control", 1, 0, 1],
    ["seller-proof-expiry", 1, 1, 0],
    ["seller-proof-control", 1, 1, 1],
    ["poll-expired-db", 1, 0, 0],
    ["poll-expired-lookup", 1, 1, 0],
    ["poll-at-deadline", 1, 0, 0],
    ["poll-valid", 1, 1, 1],
    ["poll-missing", 1, 0, 0],
    ["poll-invalid", 1, 0, 0],
    ["poll-timeout", 1, 1, 0],
    ["poll-log", 1, 1, 0],
    ["poll-log-microtask", 1, 1, 0],
    ["poll-log-throws", 1, 1, 0],
    ["feed-only-poll-log", 1, 0, 0],
    ["seller-proof-poll", 1, 1, 0],
    ["log-expired", 1, 1, 0],
    ["log-revoke", 1, 1, 0],
    ["fallback-enabled", 1, 1, 1],
    ["fallback-disabled", 1, 1, 0],
    ["fallback-enable-during-db", 1, 1, 0],
    ["fallback-enable-during-lookup", 1, 1, 0],
    ["fallback-withdraw-db", 1, 1, 0],
    ["fallback-withdraw-lookup", 1, 1, 0],
    ["fallback-withdraw-log", 1, 1, 0],
    ["fallback-withdraw-microtask", 1, 1, 0],
    ["fallback-withdraw-restore", 1, 1, 0],
    ["live-withdraw-fallback", 1, 1, 1],
  ];
  for (const [phase, queries, lookups, shown] of cases) {
    test("SHOPLINE in-flight authorization / " + dialect + " / " + phase, async () => {
      let clock = NOW_MS + 100;
      const nearExpiry = new Date(clock - 86400000 + 10).toISOString();
      // Keep store and roster ages fresh when testing the independent poll deadline.
      const row = phase.includes("poll") ? dbRow() : dbRow({ authVerifiedAt: nearExpiry, rosterVerifiedAt: nearExpiry });
      if (phase.includes("poll")) row.next_at = new Date(clock + 10);
      if (phase === "poll-missing") delete row.next_at;
      if (phase === "poll-invalid") row.next_at = "invalid";
      if (phase === "poll-at-deadline") row.next_at = new Date(clock).toISOString();
      if (phase === "poll-expired-lookup") row.next_at = row.next_at.toISOString();
      if (phase === "expiry-roster-only") row.auth_verified_at = FRESH_AUTH_ISO;
      if (phase === "expiry-store-only") row.roster_verified_at = FRESH_AUTH_ISO;
      if (phase === "pg-timestamp-control") {
        row.auth_verified_at = new Date(nearExpiry);
        row.roster_verified_at = new Date(nearExpiry);
      }
      const env = phase === "all-off" ? {} : makeEnv({
        keyPair: makeKeyPair("auth-test"),
        lookupEnabled: phase.startsWith("feed-only") ? "off" : "on",
        liveDispatch: phase === "disable-dispatch" ? "on" : "off",
        allowTimeoutLink: phase === "fallback-disabled" || phase.startsWith("fallback-enable-during") ? "off" : "on",
      });
      if (phase === "source-off") env.RECALL_SOURCE_SHOPLINE = "off";
      if (phase.startsWith("seller-proof")) env.RECALL_SELLER_PROOF = "on";
      const rebind = (changes) => {
        const bindings = JSON.parse(env.RECALL_SHOPLINE_AGENT_SOURCES_JSON);
        Object.assign(bindings[0], changes);
        env.RECALL_SHOPLINE_AGENT_SOURCES_JSON = JSON.stringify(bindings);
      };
      let caller = { auth_mode: "api_key", agent_id: AGENT_CHANCE };
      let synthetic = false;
      const calls = { queries: 0, lookups: 0, proofs: 0 };
      const source = createShoplineSource(async () => {
        calls.queries++;
        if (phase === "fallback-enable-during-db") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "on";
        if (phase === "fallback-withdraw-db" || phase === "fallback-withdraw-restore") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "off";
        if (phase === "poll-expired-db") clock += 25;
        if (["expiry-db", "expiry-roster-only", "expiry-store-only", "feed-only-expired"].includes(phase)) clock += 25;
        if (phase === "missing-context") caller = null;
        if (phase === "revoke-binding") env.RECALL_SHOPLINE_AGENT_SOURCES_JSON = "[]";
        if (phase === "revoke-caller") caller.auth_degraded = true;
        if (phase === "revoke-allowlist") env.RECALL_SERVE_AGENT_IDS = AGENT_OTHER;
        if (phase === "disable-source") env.RECALL_SOURCE_SHOPLINE = "off";
        if (phase === "disable-lookup") env.RECALL_SHOPLINE_LOOKUP_ENABLED = "off";
        if (phase === "change-profile") rebind({ profile_url: "https://new.example/.well-known/ucp-agent-feed/chanceai" });
        if (phase === "change-endpoint") rebind({ lookup_endpoint: LOOKUP_ENDPOINT + "/changed" });
        return { rows: [row] };
      }, env);
      const surface = recallServeSurface({ callTool: async () => ({ products: [] }) }, {
        env, dialect, now: () => clock, invokeContext: () => caller, isSynthetic: () => synthetic,
        log: { info: () => {
          if (phase === "fallback-withdraw-log" || phase === "live-withdraw-fallback") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "off";
          if (phase === "fallback-withdraw-microtask") queueMicrotask(() => { env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "off"; });
          if (phase === "log-revoke") caller.auth_degraded = true;
          if (phase === "poll-log-microtask") queueMicrotask(() => { clock += 25; });
          if (["log-expired", "poll-log", "poll-log-throws", "feed-only-poll-log"].includes(phase)) clock += 25;
          if (phase === "poll-log-throws") throw new Error("logger failed");
        } },
        extraSources: [source, {
          name: "affiliate", kind: "stored",
          search: async () => [{ title: "Other shirt", merchant_domain: "other.example", product_url: "https://other.example/products/a" }],
        }],
        shoplineLookup: {
          enabled: () => env.RECALL_SHOPLINE_LOOKUP_ENABLED === "on",
          allowTimeoutLink: () => env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK === "on",
          lookupBatch: async () => {
            calls.lookups++;
            if (phase === "fallback-enable-during-lookup" || phase === "fallback-withdraw-restore") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "on";
            if (phase === "fallback-withdraw-lookup") env.RECALL_SHOPLINE_LOOKUP_ALLOW_TIMEOUT_LINK = "off";
            if (phase.startsWith("fallback-")) throw Object.assign(new Error("timeout"), { code: "SHOPLINE_LOOKUP_TIMEOUT" });
            if (["expiry-lookup", "poll-expired-lookup", "poll-timeout"].includes(phase)) clock += 25;
            if (phase === "poll-timeout") throw Object.assign(new Error("timeout"), { code: "SHOPLINE_LOOKUP_TIMEOUT" });
            if (phase === "disable-dispatch") env.RECALL_SHOPLINE_LOOKUP_LIVE_DISPATCH_ENABLED = "off";
            if (phase === "change-caller-during-lookup") caller = { ...caller, agent_id: AGENT_OTHER };
            if (phase === "change-source-during-lookup") rebind({ source: "shopline-us:chanceai:new" });
            if (phase === "synthetic-during-lookup") synthetic = true;
            if (phase === "timeout-revoked") {
              env.RECALL_SOURCE_SHOPLINE = "off";
              throw Object.assign(new Error("timeout"), { code: "SHOPLINE_LOOKUP_TIMEOUT" });
            }
            return { items: [{
              status: "ok", merchant_id: row.merchant_id, product_id: row.product_id, market: "US", currency: "USD",
              variants: [{ ...row.shopline_variants[0], price: { amount: 2499, currency: "USD" }, availability: { available: true } }],
            }] };
          },
        },
        getSellerProof: () => ({
          baseUrl: "https://backend.example", opsIdentity: { getToken: () => "test.only.offline" },
          fetchImpl: async (_, opts) => {
            calls.proofs++;
            if (phase === "seller-proof-expiry" || phase === "seller-proof-poll") clock += 25;
            return { ok: true, json: async () => JSON.parse(opts.body).map((entry) => ({ ...entry, allowed: true, reason: "ok" })) };
          },
        }),
      });
      const query = "red cotton shirt";
      const args = dialect === "mcp" ? { query, market: "US" } : {
        meta: { "ucp-agent": { profile: "https://caller.example/p" } },
        catalog: { query, context: { address_country: "US" } },
      };
      const out = await surface.callTool("search_catalog", args);
      const cards = out.results ?? out.products;
      const scoped = cards.filter((r) => r.source === "shopline");
      assert.deepEqual(calls, { queries, lookups, proofs: phase.startsWith("seller-proof") ? 1 : 0 });
      assert.equal(scoped.length, shown);
      if (shown && phase === "fallback-enabled") {
        assert.equal(scoped[0].check, "not_checked");
        assert.equal(scoped[0].buy_status, "link_only");
        assert.equal(scoped[0].price, null);
        assert.equal(scoped[0].availability, null);
        assert.deepEqual(scoped[0].reasons, ["live_lookup_timeout"]);
      } else if (shown) assert.equal(scoped[0].check, lookups ? "live_verified" : "not_checked");
      if (phase !== "all-off") {
        assert.equal(cards.filter((r) => r.source === "affiliate").length, 1);
        assert.equal(out.counts.total, cards.length);
        assert.equal(out.counts.buyable, cards.filter(r => r.buy_status === "buyable").length);
        assert.equal(out.counts.link_only, out.counts.total - out.counts.buyable);
        assert.ok(!JSON.stringify(out).includes("next_at"));
        assert.deepEqual(cards.map((r) => r.rank), cards.map((_, i) => i + 1));
      }
    });
  }
}
