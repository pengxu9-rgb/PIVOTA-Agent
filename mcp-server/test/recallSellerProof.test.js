import test from "node:test";
import assert from "node:assert/strict";
import { createCommerceToolSurface, ucpDialectSurface } from "../src/commerceToolSurface.js";
import { recallServeSurface, serveRecall } from "../src/recallServeDoor.js";
import { createCanonicalExecutor } from "../../safety-kernel/src/protocol/canonicalExecutor.js";
import { makeGetOffers } from "../../src/agentSignals/intelligenceReads.js";

const AGENT = "agent_0123456789abcdef";
const env = { RECALL_SERVE_AGENT_IDS: AGENT, RECALL_SELLER_PROOF: "on" };
const invokeContext = () => ({ auth_mode: "api_key", agent_id: AGENT });
const meta = { "ucp-agent": { profile: "https://agent.example/.well-known/ucp-agent" } };
const stamp = "2026-12-19T12:00:00.000Z";
const now = () => Date.parse(stamp);
const host = "store.example";
const origin = "https://backend.example";
const search = { query: "shirt", market: "US" };
const offerArgs = { product_id: "sig_shirt", market: "US" };
const blocked = { allowed: false, reason: "seller_blocked" };
const capped = { allowed: false, reason: "trial_over_cap" };
const allow = { allowed: true, reason: "trial" };

function client(answer, calls = []) {
  return () => ({
    baseUrl: origin,
    opsIdentity: { getToken: async () => "a.b.c" },
    fetchImpl: async (url, init) => {
      const batch = JSON.parse(init.body);
      calls.push({ url, init, batch });
      return { ok: true, json: () => answer(batch.map(({ host, market }) => ({ host, market }))) };
    },
  });
}

function card(id, price, live = true) {
  const variant_id = String(100000 + id.charCodeAt(0));
  return {
    product_id: id, pivota_signature_id: id, title: id, merchant_id: "merch", currency: "USD", price,
    destination_url: `https://${host}/products/${id}`,
    ...(live && { source_variant_id: variant_id, price_source: "live", price_as_of: stamp,
      live_read: { variant_id, status: "verified", market: "US", currency: "USD", checked_at: stamp, variant_in_stock: true } }),
  };
}
const products = [card("first", 11.99), card("stored", 4, false), card("second", 500.01), card("third", 25)];
const inner = { callTool: async () => ({ products }) };

for (const dialect of ["mcp", "ucp"]) {
  const door = (surface, options) => recallServeSurface(dialect === "ucp" ? ucpDialectSurface(surface) : surface,
    { env, dialect, invokeContext, now, ...options });

  test(dialect + " search checks one ordered batch, regroups links and logs only counts", async () => {
    const calls = [], lines = [];
    const surface = createCommerceToolSurface({ execute: inner.callTool }, { cache: false });
    const view = door(surface, {
      getSellerProof: client((rows) => rows.map((r, i) => ({ ...r, ...[allow, capped, blocked][i] })), calls),
      log: { info: (line) => lines.push(line) },
    });
    const result = await view.callTool("search_catalog", dialect === "ucp"
      ? { meta, catalog: { query: "shirt", context: { address_country: "US" } } } : search);
    assert.equal(calls.length, 1);
    const [{ url, init, batch }] = calls;
    assert.equal(url, origin + "/internal/seller-proof/verdicts");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { Authorization: "Bearer a.b.c", "Content-Type": "application/json" });
    assert.deepEqual(batch, [1199, 50001, 2500].map((total_minor) => ({ host, market: "US", total_minor, currency: "USD" })));
    assert.deepEqual(result.results.map((r) => [r.rank, r.title, r.price?.amount ?? null, r.reasons[0]]), [
      [1, "first", 11.99, undefined], [2, "stored", null, "no_live_price"],
      [3, "second", null, "seller_trial_limit"], [4, "third", null, "seller_blocked"],
    ]);
    assert.ok(result.results.slice(1).every((r) => r.buy_status === "link_only" && !r.price_as_of && r.product_url));
    assert.deepEqual(result.counts, { total: 4, buyable: 1, link_only: 3 });
    assert.equal(lines[0].seller_proof_moved, 2);
    assert.doesNotMatch(JSON.stringify(lines), /store\.example|a\.b\.c|shirt/);
  });

  test(dialect + " get_offers excludes a refused live offer from best price, cart signing and variant data", async () => {
    const calls = [], resolved = [];
    const raw = [11.99, 25].map((price, i) => ({
      offer_id: "of_" + i, merchant_id: "m_" + i, price, currency: "USD", in_stock: true, price_comparable: true,
      is_primary: !i, url: `https://${host}/products/shirt`, affiliate_url: "https://tracker.example/buy",
      execution_spec: { merchant_domain: host, variant_id: "123456789", cart_url: `https://${host}/cart/123456789:1`, expected_item_total: price },
      variants: [{ variant_id: "123456789", price: 35.67 }], cart_prefilled: true,
      ...(!i && { requires_live_verification: true, source: { seed_id: "seed" } }),
      live_read: { status: "verified", amount: price, host, currency: "USD", available: true, variant_id: "123456789",
        handle: "shirt", stored_price: 12.34, checked_at: stamp },
    }));
    const get_offers = makeGetOffers({
      fetchOffers: async (params) => { resolved.push(params); return { offers: raw, best_price_offer_id: "of_0" }; },
      readOffersLive: async (offers) => ({ offers }), now, liveCartMode: () => "on", liveVerificationSecret: () => "x".repeat(32),
    });
    const surface = createCommerceToolSurface(createCanonicalExecutor({ kernel: { previewQuote() {} }, localReads: { get_offers } }));
    const args = dialect === "ucp" ? { meta, insights: { id: "sig_shirt", market: "US" } } : offerArgs;
    const call = (verdicts, overrides) => door(surface, {
      getSellerProof: client((rows) => rows.map((r, i) => ({ ...r, ...verdicts[i] })), calls), ...overrides,
    }).callTool("get_offers", args);
    const result = await call([blocked, allow]);
    assert.equal(resolved.length, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].batch, [1199, 2500].map((total_minor) => ({ host, market: "US", total_minor, currency: "USD" })));
    assert.equal(result.best_offer.value.merchant_id, "m_1");
    assert.equal(result.metadata.best_price.price, 25);
    assert.equal(result.metadata.offer_count, 2);
    const link = result.signals[1].value;
    assert.equal(link.buy_status, "link_only");
    assert.deepEqual(link.reasons, ["seller_blocked"]);
    assert.equal(link.price, null);
    assert.equal(link.url, raw[0].url);
    assert.doesNotMatch(JSON.stringify(link), /11\.99|12\.34|35\.67|\/cart\/|tracker\.example/);
    const none = await call([blocked, capped]);
    assert.equal(none.best_offer, null);
    assert.equal(none.metadata.best_price.offer_id, null);
    assert.equal(none.signals[1].value.reasons[0], "seller_trial_limit");
    assert.equal(none.metadata.reason, undefined);
    const normal = await call([], { env: { RECALL_SERVE_AGENT_IDS: AGENT } });
    assert.equal(normal.best_offer.value.price, 11.99);
    assert.equal(resolved.length, 4, "the off path still signs the live cart");
    assert.equal(calls.length, 2);
    assert.deepEqual(await call([{ ...blocked, allowed: true }, allow]), normal);
    assert.deepEqual(await call([], { getSellerProof: () => { throw new Error("offline"); } }), normal);
  });
}

test("no proof provider lookup for either tool when off, unlisted, synthetic or degraded", async () => {
  let lookups = 0;
  const getSellerProof = () => { lookups++; };
  for (const override of [{ env: { RECALL_SERVE_AGENT_IDS: AGENT } }, { env: { ...env, RECALL_SELLER_PROOF: "true" } },
    { env: { ...env, RECALL_SERVE_AGENT_IDS: "" } }, { isSynthetic: () => true }, { env: { ...env, PIVOTA_ENV: "sandbox" } },
    { invokeContext: () => ({ ...invokeContext(), auth_degraded: true }) }]) {
    const answer = { products };
    const surface = { callTool: async () => answer };
    const view = recallServeSurface(surface, { now, env, invokeContext, getSellerProof, ...override });
    await view.callTool("search_catalog", search);
    assert.equal(await view.callTool("get_offers", offerArgs), answer);
  }
  assert.equal(lookups, 0);
});

test("late body aborts within the remaining search budget and preserves original order", async () => {
  const calls = [];
  const getSellerProof = client(() => new Promise(() => {}), calls);
  const { served } = await serveRecall({ callInner: inner.callTool, ...search, now, budgetMs: 30, getSellerProof });
  assert.equal(calls[0].init.signal.aborted, true);
  assert.deepEqual(served.results.map((r) => r.title), ["first", "second", "third", "stored"]);
  assert.equal(served.counts.buyable, 3);
});

test("failed, mismatched, unavailable and report verdicts cannot partially change a page", async () => {
  let sent = 0;
  for (const getSellerProof of [
    () => ({ baseUrl: origin, opsIdentity: { getToken: () => "bad token" }, fetchImpl: () => { sent++; } }),
    client(() => { throw new Error("offline"); }),
    client(([r]) => [{ ...r, ...blocked }]),
    client((rows) => rows.map((r, i) => ({ ...r, ...blocked, ...(i && { host: "other.example" }) }))),
    client((rows) => rows.map((r) => ({ ...r, allowed: false, reason: "proof_state_unavailable" }))),
    client((rows) => rows.map((r) => ({ ...r, ...blocked, allowed: true }))),
  ]) {
    const view = recallServeSurface(inner, { env, invokeContext, now, getSellerProof });
    const result = await view.callTool("search_catalog", search);
    assert.equal(result.counts.buyable, 3);
    assert.deepEqual(result.results.map((r) => r.title), ["first", "second", "third", "stored"]);
  }
  assert.equal(sent, 0);
});

test("a catalog seller uses its domain, never a tracking host or a stored amount for the trial cap", async () => {
  const calls = [];
  const get_offers = makeGetOffers({ fetchOffers: async () => ({ offers: [{
    merchant_id: "agent_seed::retailer::shop.example", seller: "shop.example", currency: "CAD", price: 12,
    url: "https://shop.example/products/item;jsessionid=old?variant=987654&utm_source=ads",
    affiliate_url: "https://tracking.example/buy", purchase_route: "affiliate_outbound",
  }] }) });
  const surface = createCommerceToolSurface(createCanonicalExecutor({ kernel: { previewQuote() {} }, localReads: { get_offers } }));
  const view = recallServeSurface(surface, { env, invokeContext, now,
    getSellerProof: client(([r]) => [{ ...r, allowed: false, reason: "trial_total_unknown" }], calls) });
  const answer = await view.callTool("get_offers", { ...offerArgs, market: "CA" });
  assert.deepEqual(calls[0].batch, [{ host: "shop.example", market: "CA", total_minor: null, currency: "CAD" }]);
  assert.equal(answer.best_offer, null);
  assert.equal(answer.signals[0].value.url, "https://shop.example/products/item?variant=987654");
  assert.deepEqual(answer.signals[0].value.reasons, ["seller_trial_limit"]);
});

test("identity arriving after the common deadline cannot start a proof request on either door", async () => {
  for (const tool of ["search_catalog", "get_offers"]) {
    let ms = now(), sent = 0, tokens = 0;
    const getSellerProof = () => ({
      baseUrl: origin,
      opsIdentity: { getToken() { tokens++; ms += 200; return "a.b.c"; } },
      fetchImpl() { sent++; },
    });
    const surface = { async callTool(name, args, ctx, opts) {
      ms += 4900;
      if (name === "get_offers") return opts.checkSellerOffers([{ merchant_id: host, currency: "USD", price: 10 }], "US");
      return { products };
    } };
    const view = recallServeSurface(surface, { env, invokeContext, now: () => ms, getSellerProof });
    const result = await view.callTool(tool, tool === "search_catalog" ? search : offerArgs);
    assert.equal(tool === "search_catalog" ? result.counts.buyable : result.size, tool === "search_catalog" ? 3 : 0);
    assert.equal(tokens, 1);
    assert.equal(sent, 0);
  }
});

test("catalog discovery requires a complete proof even when ordinary seller filtering fails open", async () => {
  const { checkOffers } = await import("../src/recallSellerProof.js");
  const offer = { merchant_id: "shop.example", price: 5, currency: "USD", in_stock: true, live_read: { status: "verified" } };
  const opts = { deadline: Date.now() + 3000, now: Date.now, getSellerProof: client(() => []) };
  assert.equal((await checkOffers([offer], "US", opts)).size, 0);
  const strict = { ...opts, requireDecision: true };
  assert.equal(await checkOffers([offer], "US", strict), null);
  strict.getSellerProof = client(rows => rows.map(r => ({ ...r, allowed: true, reason: "allowed" })));
  assert.equal((await checkOffers([offer], "US", strict)).size, 0);
  assert.equal(await checkOffers([offer, {}], "US", strict), null);
});
