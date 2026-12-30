// End-to-end offline tests for Agent-scoped SHOPLINE UCP search, concurrency isolation,
// live Lookup (RFC 9421 ES256, mock contract, denials, timeouts, multi-variant protection),
// and outbound UTM attribution across both MCP and UCP doors.

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import shoplineSourceMod from "../../src/services/recallShopline.js";
import shoplineAttribution from "../../src/services/shoplineAttribution.js";
import shoplineLookupMod from "../../src/services/shoplineLiveLookup.js";
import storedSourceMod from "../../src/services/recallStoredSource.js";
import ucpClient from "../../src/services/ucpBuyerAgentClient.js";
import { recallServeSurface } from "../src/recallServeDoor.js";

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
    let activeAgent = null;
    const inner = {
      tools: [{ name: "search_catalog" }],
      callTool: async () => ({ status: "success", products: [] }),
    };
    const extraSources = [shoplineSource, unrelatedSource];
    const surface = recallServeSurface(inner, {
      dialect,
      env,
      extraSources,
      invokeContext: () => ({ auth_mode: "api_key", agent_id: activeAgent }),
      now: () => NOW_MS,
    });

    const argsFor = (q) => (dialect === "ucp"
      ? { meta: { "ucp-agent": { profile: "https://caller.example/p" } }, catalog: { query: q, context: { address_country: "US" } } }
      : { query: q, market: "US" });

    // Launch two concurrent searches through ONE shared surface & cached broker.
    activeAgent = AGENT_CHANCE;
    const p1 = surface.callTool("search_catalog", argsFor("cotton shirt"));
    activeAgent = AGENT_OTHER;
    const p2 = surface.callTool("search_catalog", argsFor("cotton shirt"));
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
    activeAgent = AGENT_CHANCE;
    const r3 = await surface.callTool("search_catalog", argsFor("cotton shirt"));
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
        items: [{ merchant_id: "m-shared-1", product_id: "Product/123", variant_ids: ["ProductVariant/456"] }],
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
            id: "ProductVariant/456",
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
  assert.equal(item.variant_id, "ProductVariant/456");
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
