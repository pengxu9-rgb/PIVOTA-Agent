// MCP commerce tool surface tests — proves the surface exposes the canonical checkout lifecycle, binds
// identity from the VERIFIED SESSION (never tool args), routes through the executor → kernel, and sanitizes
// results. Composes a real SafetyKernel + canonicalExecutor under the surface (no network; stub upstream).
import { test } from "node:test";
import assert from "node:assert/strict";
import { SafetyKernel } from "../../safety-kernel/src/kernel.js";
import { createCanonicalExecutor } from "../../safety-kernel/src/protocol/canonicalExecutor.js";
import { createCommerceToolSurface, UnknownToolError, IdentityRequiredError } from "../src/commerceToolSurface.js";

const SECRET = "commerce-surface-secret-0123456789";
const quiet = { info() {}, warn() {}, error() {} };
const QUOTE = {
  merchant_of_record: "merch_A", currency: "USD",
  locked_totals: { subtotal: 100, tax: 8, shipping: 5, total: 113 },
  line_items: [{ product_id: "p1", quantity: 1 }], acp_state: {},
};
const okVerify = async (_authz, bound) => ({ ok: true, amount: bound.amount, currency: bound.currency, user_ref: bound.user_ref });

function setup({ verify = okVerify, readResult, submitResult } = {}) {
  let charges = 0;
  const afterSalesCalls = [];
  const kernelUpstream = async (op, payload) => (
    op === "preview_quote" ? QUOTE
    : op === "create_order" ? { order_id: "o_exec", acp_state: {} }
    : op === "submit_payment" ? (charges++, submitResult ?? { order_id: "o_exec", payment_id: "pay1", payment_status: "succeeded" })
    : op === "request_after_sales" ? (afterSalesCalls.push(payload), { status: { order_id: payload?.status?.order_id, state: "refund_requested" } })
    : {}
  );
  const kernel = new SafetyKernel({ upstream: kernelUpstream, secret: SECRET, log: quiet });
  const reads = [];
  const readUpstream = async (op, payload) => { reads.push({ op, payload }); return readResult ?? { ok: true, op }; };
  const executor = createCanonicalExecutor({ kernel, upstream: readUpstream, verifyPaymentAuthorization: verify });
  const surface = createCommerceToolSurface(executor);
  return { surface, kernel, reads, charges: () => charges, afterSalesCalls };
}

// a verified buyer session — the session layer supplies BOTH a user_ref and a per-connection session id.
// It ALSO carries the verified claims, which is what a real signed-in request looks like (src/server.js puts
// the whole verified JWT payload on the session context). The `email` claim is what the shared buyer intake
// reads as the ATTESTED address, so these carts need no `customer_email` of their own.
const CLAIMS = { iss: "https://idp.test", sub: "user-1", email: "buyer@example.com", email_verified: true };
const SESS = { user_ref: "user_1", acp_session_id: "sess_conn_1", claims: CLAIMS };
// `variant_id` is explicit so these tests exercise the money path, not default-variant RESOLUTION (which has
// its own dedicated coverage in mcpBuyerIntake.test.js).
// An order needs an address to ship to: the door refuses a completion or a payment link with none by name.
const CART = () => ({ merchant_id: "merch_A", items: [{ product_id: "p1", variant_id: "v1", quantity: 1 }], shipping_address: { name: "Buyer One", address_line1: "1 Example Road", city: "Exampleton", postal_code: "00001", country: "US" } });

async function openSession(surface, sessionContext = SESS, key = "idem-open-001") {
  const s = await surface.callTool("create_checkout_session", { idempotency_key: key, quote: CART() }, sessionContext);
  return s.session_id;
}

test("tools: exposes the canonical commerce lifecycle and EXCLUDES edge (external) ops", () => {
  const { surface } = setup();
  const names = surface.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "cancel_checkout_session", "complete_checkout_session", "create_checkout_session",
    "create_payment_link", "get_alternatives", "get_checkout_session", "get_intel", "get_offers",
    "get_order", "get_product", "recommend_products",
    "search_catalog", "update_checkout_session",
  ]);
  // Answered when called, never listed: no order can be refunded or returned through Pivota, the store handles it.
  assert.deepEqual([...surface.unlistedToolNames], ["request_after_sales"]);
  for (const name of surface.unlistedToolNames) assert.equal(surface.isCommerceTool(name), true, name);
  // edge OAuth / token-exchange ops are NOT executor-backed tools
  assert.ok(!names.includes("start_identity_linking"));
  assert.ok(!names.includes("exchange_payment_token"));
  // every tool input schema forbids identity fields (they come from the session)
  for (const t of surface.tools) {
    const props = t.inputSchema?.properties ?? {};
    assert.ok(!("user_ref" in props) && !("acp_session_id" in props) && !("agent_id" in props), `${t.name} leaks identity into schema`);
  }
});

test("get_offers declares product_group_id as the product's signature id only, with product_id preferred", () => {
  const { surface } = setup();
  const props = surface.tools.find((t) => t.name === "get_offers").inputSchema.properties;
  assert.equal(props.product_group_id.type, "string");
  const text = props.product_group_id.description;
  assert.match(text, /^Prefer `product_id`\./);
  assert.match(text, /signature id from search_catalog or get_product \(sig_ followed by 32 hex characters\)/);
  assert.match(text, /product_group_id_not_product_id/);
  assert.match(text, /Ignored when `product_id` is given\./);
  assert.deepEqual(props.currency, { type: "string" });
});

test("unknown tool → clean UnknownToolError, no crash", async () => {
  const { surface } = setup();
  await assert.rejects(surface.callTool("pivota_drop_tables", {}, SESS), (e) => e instanceof UnknownToolError && e.code === "UNKNOWN_TOOL");
});

test("reads require no identity (search_catalog / get_product run without a buyer)", async () => {
  const { surface, reads } = setup();
  await surface.callTool("search_catalog", { query: "socks" }, {}); // no session; unscoped → multi-merchant lane
  await surface.callTool("get_product", { merchant_id: "m", product_id: "p" }, {});
  assert.deepEqual(reads.map((r) => r.op), ["find_products_multi", "get_product_detail"]);
  // args are wrapped into the discovery payload shape
  // no market named: the search is answered as US (decision D-10), so US is what the lane is sent
  // (and says the market was assumed, so the backend never stamps its links `market_observed`)
  assert.deepEqual(reads[0].payload, { search: { query: "socks", market: "US", market_assumed: true } });
  assert.deepEqual(reads[1].payload, { product: { merchant_id: "m", product_id: "p" } });
});

test("a user-scoped tool with NO verified buyer is refused (USER_AUTH_REQUIRED) before the executor", async () => {
  const { surface, charges } = setup();
  await assert.rejects(
    surface.callTool("create_checkout_session", { idempotency_key: "idem-x-001", quote: CART() }, {}),
    (e) => e instanceof IdentityRequiredError && e.code === "USER_AUTH_REQUIRED",
  );
  await assert.rejects(surface.callTool("get_order", { order_id: "o1" }, {}), (e) => e.code === "USER_AUTH_REQUIRED");
  assert.equal(charges(), 0);
});

test("IDENTITY: a model-supplied user_ref in tool args is REFUSED — the verified session owns the order", async () => {
  const { surface, charges } = setup();
  // attacker stuffs a different user_ref into the args; the declared-schema guard refuses it loudly (no
  // schema declares an identity field — identity comes from the verified session only). Refusal, not the
  // old silent strip: the same neutralization, but the caller is TOLD instead of left believing it worked.
  await assert.rejects(
    surface.callTool(
      "create_checkout_session",
      { idempotency_key: "idem-spoof-1", user_ref: "user_ATTACKER", quote: CART() },
      { ...SESS, acp_session_id: "sess_A" },
    ),
    (e) => e.code === "INVALID_ARGUMENTS" && e.message.includes('"user_ref"'),
  );
  // ownership still binds to the VERIFIED session on a clean call
  const sid = await surface.callTool(
    "create_checkout_session",
    { idempotency_key: "idem-spoof-2", quote: CART() },
    { ...SESS, acp_session_id: "sess_A" },
  ).then((s) => s.session_id);
  // user_2 cannot read this session (it is owned by the verified user_1)
  await assert.rejects(surface.callTool("get_checkout_session", { session_id: sid }, { ...SESS, user_ref: "user_2", acp_session_id: "sess_A" }), (e) => e.code === "STATE_LINKAGE_MISMATCH");
  // and the real owner can
  const got = await surface.callTool("get_checkout_session", { session_id: sid }, { ...SESS, acp_session_id: "sess_A" });
  assert.equal(got.session_id, sid);
  assert.equal(charges(), 0);
});

test("happy path: create → complete charges once; verifier sees the bound total; payment status returned", async () => {
  let seen;
  const { surface, charges } = setup({ verify: async (_a, b) => { seen = b; return { ok: true, amount: b.amount, currency: b.currency, user_ref: b.user_ref }; } });
  const session_id = await openSession(surface);
  const out = await surface.callTool("complete_checkout_session", { idempotency_key: "idem-pay-1", session_id, payment_authorization: { token: "delegated_tok" } }, SESS);
  assert.equal(out.order.order_id, "o_exec");
  assert.equal(out.payment.order_status, "paid");
  assert.equal(charges(), 1);
  assert.equal(seen.amount, 113);
  assert.equal(seen.user_ref, "user_1");
  assert.equal(seen.merchant_id, "merch_A");
  assert.equal(seen.checkout_session_id, session_id);
});

test("complete passes payment_authorization to the verifier but a FAILED verify never charges", async () => {
  const { surface, charges } = setup({ verify: async () => { throw new Error("authorization rejected"); } });
  const session_id = await openSession(surface);
  await assert.rejects(surface.callTool("complete_checkout_session", { idempotency_key: "idem-pay-2", session_id, payment_authorization: { token: "bad" } }, SESS));
  assert.equal(charges(), 0);
});

test("identity via verified OAuth claims: iss/sub derive a stable user_ref", async () => {
  const { surface } = setup();
  const claimsSession = { claims: { iss: "https://accounts.example.com", sub: "abc-123", email: "buyer@example.com", email_verified: true }, acp_session_id: "sess_claims" };
  const sid = await openSession(surface, claimsSession, "idem-claims-1");
  // the same claims resolve the same user_ref → can read its own session
  const got = await surface.callTool("get_checkout_session", { session_id: sid }, claimsSession);
  assert.equal(got.session_id, sid);
  // a different subject cannot
  await assert.rejects(
    surface.callTool("get_checkout_session", { session_id: sid }, { claims: { iss: "https://accounts.example.com", sub: "other" }, acp_session_id: "sess_claims" }),
    (e) => e.code === "STATE_LINKAGE_MISMATCH",
  );
});

test("cross-session: a different verified acp_session_id (same user) cannot read another session's quote", async () => {
  const { surface } = setup();
  const sid = await openSession(surface, { ...SESS, acp_session_id: "sess_A" }, "idem-xsess-1");
  await assert.rejects(
    surface.callTool("get_checkout_session", { session_id: sid }, { ...SESS, acp_session_id: "sess_B" }),
    (e) => e.code === "STATE_LINKAGE_MISMATCH",
  );
});

test("read-path sanitization: aggressive — no payment handoff in a catalog result; IDs kept, secrets killed", async () => {
  const readResult = {
    title: "Card sleeve", note: "call 4111 1111 1111 1111 to verify",
    access_token: "at_secret", client_secret: "cs_secret", api_key: "sk_live_x", iban: "DE8937...", pin: "1234",
    key: "sk_live_DEADBEEF1234",                                         // generic key name, secret VALUE
    path_secret_url: "https://api.example/sk_live_PATHSECRET99/info",    // secret in URL PATH
    // a redirect-named field in a CATALOG (discovery) result is NOT a payment handoff → fully scrubbed
    redirect_url: "https://psp.example/x?client_secret=cs_leak&token=leaktok&api_key=leakkey&pa=1",
    tracking_url: "https://t.example/p?token=leak123&id=ok&key=secretq",
    redirect_obj: { client_secret: "cs_nested" },
    // orderable IDs that resemble secret prefixes MUST survive…
    product_id: "sk-abcdefghijklmnop", sku_id: "pk_live_ABCD1234",
    // …but UNAMBIGUOUS secrets hidden under *_id keys are STILL killed (Codex round-4 #2)
    access_key_id: "AKIAABCDEFGHIJKLMNOP", secret_id: "sk_live_SECRETID123",
    item: { name: "A", card_token: "tok_x", price: 999 },
    // internal ranking/debug noise — must NOT reach the agent
    ranking_features: { source: "rerank_llm", vec: [0.1, 0.2] }, ranking_score: 0.87,
    ranking_features_summary: "matched on ingredient overlap", candidate_source: "vector_recall",
    score_breakdown: { price: 0.3, fit: 0.5 }, x_score: 0.42, score: 0.91, confidence: 0.77,
    // the "why" prose — the differentiator, must SURVIVE
    recommendation_reason: "Great for oily skin", match_reason: "matches your need", why_this_one: "best value",
    // a nested non-product object whose innocuous score must SURVIVE (product-node-scoped strip only)
    review: { author: "Jane", score: 4.5, body: "love it" },
  };
  const { surface } = setup({ readResult });
  const out = await surface.callTool("get_product", { merchant_id: "m", product_id: "p" }, {});
  assert.equal(out.title, "Card sleeve");
  assert.equal(out.access_token, "[REDACTED]");
  assert.equal(out.client_secret, "[REDACTED]");
  assert.equal(out.api_key, "[REDACTED]");
  assert.equal(out.iban, "[REDACTED]");
  assert.equal(out.pin, "[REDACTED]");
  assert.equal(out.item.card_token, "[REDACTED]");
  assert.equal(out.item.price, 999);
  assert.equal(out.note, "call [REDACTED_PAN] to verify");
  assert.equal(out.key, "[REDACTED_SECRET]", "value-based secret detection catches a generic key name");
  assert.equal(out.path_secret_url, "https://api.example/[REDACTED_SECRET]/info", "secret in URL path scrubbed");
  // catalog redirect: NOT a handoff → client_secret AND token AND api_key all scrubbed
  assert.equal(out.redirect_url, "https://psp.example/x?client_secret=[REDACTED]&token=[REDACTED]&api_key=[REDACTED]&pa=1");
  assert.equal(out.tracking_url, "https://t.example/p?token=[REDACTED]&id=ok&key=[REDACTED]");
  assert.equal(out.redirect_obj.client_secret, "[REDACTED]");
  // orderable IDs survive even though they look secret-like…
  assert.equal(out.product_id, "sk-abcdefghijklmnop", "secret-like product_id must NOT be destroyed");
  assert.equal(out.sku_id, "pk_live_ABCD1234", "secret-like sku_id must NOT be destroyed");
  // …but a real AWS/Stripe secret hidden under a *_id key is killed
  assert.equal(out.access_key_id, "[REDACTED_SECRET]");
  assert.equal(out.secret_id, "[REDACTED_SECRET]");
  // internal ranking/debug noise is DROPPED (key gone, not redacted)
  for (const k of ["ranking_features", "ranking_score", "ranking_features_summary", "candidate_source",
    "score_breakdown", "x_score", "score", "confidence"]) {
    assert.ok(!(k in out), `ranking-internal "${k}" must be stripped from the agent payload`);
  }
  // the "why" prose — the differentiator — SURVIVES
  assert.equal(out.recommendation_reason, "Great for oily skin");
  assert.equal(out.match_reason, "matches your need");
  assert.equal(out.why_this_one, "best value");
  // product-node-scoped strip: a nested non-product review.score is preserved
  assert.equal(out.review.score, 4.5);
  assert.equal(out.review.author, "Jane");
});

test("checkout handoff: a payment redirect (PayPal token= / OAuth code= / 3DS) is preserved VERBATIM for the buyer", async () => {
  const redirect = "https://paypal.example/checkoutnow?token=EC-123&code=AUTH9&payment_intent_client_secret=pi_x_secret_y";
  const { surface } = setup({
    submitResult: { payment_id: "pay1", payment_status: "requires_action", redirect_url: redirect, qr_code: "data:image/png;base64,AAA", client_secret: "cs_raw_secret" },
  });
  const sid = await openSession(surface);
  const out = await surface.callTool("complete_checkout_session", { idempotency_key: "idem-handoff-1", session_id: sid, payment_authorization: { token: "t" } }, SESS);
  // the redirect the buyer must follow is preserved EXACTLY — scrubbing token=/code= would break PayPal/OAuth
  assert.equal(out.payment.redirect_url, redirect);
  assert.equal(out.payment.qr_code, "data:image/png;base64,AAA");
  // the RAW client_secret field (for host/programmatic confirmation, not the model) is still key-redacted
  assert.equal(out.payment.client_secret, "[REDACTED]");
});


test("mutations without an idempotency_key are refused (executor contract)", async () => {
  const { surface } = setup();
  await assert.rejects(
    surface.callTool("create_checkout_session", { quote: CART() }, SESS),
    (e) => e.code === "IDEMPOTENCY_CONFLICT",
  );
});

test("a user-scoped op with a verified buyer but NO verified session id is refused", async () => {
  const { surface } = setup();
  await assert.rejects(
    surface.callTool("create_checkout_session", { idempotency_key: "idem-nosess-1", quote: CART() }, { user_ref: "user_1" }),
    (e) => e.code === "USER_AUTH_REQUIRED",
  );
});

test("P1: request_after_sales never reaches the connector, with a model-set amount or in its declared shape", async () => {
  const { surface, afterSalesCalls } = setup();
  const sid = await openSession(surface);
  await surface.callTool("complete_checkout_session", { idempotency_key: "idem-as-pay", session_id: sid, payment_authorization: { token: "t" } }, SESS);
  // The store that sold the order handles it, so no argument is worth correcting: both get the one refusal, not a list
  // of undeclared fields for the first and a refund for the second.
  for (const extra of [{ amount: 999999, restore_inventory: true, user_ref: "evil" }, {}]) {
    await assert.rejects(
      surface.callTool(
        "request_after_sales",
        { idempotency_key: "idem-as-1", status: { order_id: "o_exec", requested_action: "refund", reason: "changed mind", ...extra } },
        SESS,
      ),
      (e) => e.code === "OPERATION_NOT_ALLOWED" && e.detail.reason === "after_sales_handled_by_store",
    );
  }
  assert.equal(afterSalesCalls.length, 0, "a refused request must never reach the connector");
});

test("P2: prototype-pollution keys in tool args cannot inject params and do not pollute Object.prototype", async () => {
  const { surface } = setup();
  const evil = JSON.parse('{"__proto__":{"idempotency_key":"idem-proto-1","quote":{"merchant_id":"m","items":[{"product_id":"p1","variant_id":"v1","quantity":1}]}}}');
  // A JSON `__proto__` own-key is an UNDECLARED argument like any other, so the declared-schema guard now
  // refuses the call at the door — before intake, before the executor, nothing priced. (It used to fall
  // through to intake's QUOTE_REQUIRED because the allowlist never read the key; the idempotency gate is
  // unweakened and still asserted directly by "mutations without an idempotency_key are refused" above.)
  await assert.rejects(surface.callTool("create_checkout_session", evil, SESS), (e) => e.code === "INVALID_ARGUMENTS" && e.message.includes('"__proto__"'));
  assert.equal({}.idempotency_key, undefined, "global Object.prototype must not be polluted");
});

test("P2: non-object tool args (null / string / array) are rejected, not silently treated as empty", async () => {
  const { surface } = setup();
  await assert.rejects(surface.callTool("search_catalog", null, {}), (e) => e.code === "INVALID_ARGUMENTS");
  await assert.rejects(surface.callTool("search_catalog", "not-an-object", {}), (e) => e.code === "INVALID_ARGUMENTS");
  await assert.rejects(surface.callTool("search_catalog", [1, 2, 3], {}), (e) => e.code === "INVALID_ARGUMENTS");
});

test("P2: malformed OAuth claims do not break read-only tools (anonymous read proceeds)", async () => {
  const { surface, reads } = setup();
  await surface.callTool("search_catalog", { query: "x" }, { claims: { iss: "issuer-only" } }); // sub missing
  assert.equal(reads.length, 1);
});

// get_order for a rail purchase (`pp_…`): the buyer's approval link must reach the agent intact through the
// surface's result sanitizer. Kernel order results keep the strict (non-handoff) scrub.
test("get_order: a rail purchase keeps its buyer handoff URL verbatim; a kernel order result is still scrubbed", async () => {
  const PID = "pp_0123456789abcdef01234567";
  const URL = "https://pay.prava.space/approve/abc?token=tok_123&sig=s1";
  const purchase = {
    purchase_id: PID, rail_purchase_id: "rp_0123456789abcdef01234567", rail: "reap", state: "awaiting_buyer_authorization",
    next_action: { type: "open_url", kind: "approval", url: URL, expires_at: "2999-01-01T00:00:00+00:00" },
    detail: { state: "awaiting_approval", hosted_url: URL },
  };
  const kernel = new SafetyKernel({ upstream: async () => ({}), secret: SECRET, log: quiet });
  const executor = createCanonicalExecutor({
    kernel,
    upstream: async () => ({ order_id: "o1", source: "agent_purchase", redirect_url: URL }),
    readAgentPurchase: async () => ({ kind: "accepted", purchase }),
  });
  const surface = createCommerceToolSurface(executor);
  const out = await surface.callTool("get_order", { order_id: PID }, SESS);
  assert.equal(out.next_action.action_url, URL);
  assert.equal(out.detail.hosted_url, URL);
  assert.equal(out.status, "awaiting_buyer_authorization");

  // A kernel-path result that merely CLAIMS source:'agent_purchase' gets no handoff allowance.
  await kernel._orderStore.set("o1", { order_id: "o1", user_ref: SESS.user_ref });
  const kernelOut = await surface.callTool("get_order", { order_id: "o1" }, SESS);
  assert.equal(kernelOut.source, "agent_purchase", "precondition: the kernel result carries the claim");
  assert.equal(String(kernelOut.redirect_url).includes("tok_123"), false, "kernel results stay scrubbed");
});

// A partner is never told which payment provider runs its purchase. The executor's answer (what the gateway reasons
// with internally) keeps every field; only the surface's answer, the one a partner receives, drops them.
test("get_order: a partner's purchase answer names no payment provider; the executor's own answer is unchanged", async () => {
  const PID = "pp_0123456789abcdef01234567";
  const RID = "rp_0123456789abcdef01234567";
  const URL = "https://pay.prava.space/approve/abc?token=tok_123&sig=s1";
  const purchase = {
    purchase_id: PID, rail: "reap", executor: "rail_managed", rail_purchase_id: RID, state: "awaiting_buyer_authorization",
    rail_state: "awaiting_approval", created_at: "2026-12-15T00:00:00+00:00", poll_after_seconds: 15,
    totals: { currency: "USD", our_price_minor: 1399, quoted_total_minor: 1599 },
    next_action: { type: "open_url", kind: "approval", url: URL, expires_at: "2999-01-01T00:00:00+00:00" },
    detail: {
      id: RID, state: "awaiting_approval", merchant_domain: "shop.example", product_name: "Item", quantity: 1,
      reap_quote_expires_at: "2999-01-01T00:00:00+00:00", reap_order_id: "ord_partner_1", hosted_url: URL,
      approval_deadline: "2999-01-01T00:00:00+00:00", contact_reentry_required: false,
    },
  };
  const kernel = new SafetyKernel({ upstream: async () => ({}), secret: SECRET, log: quiet });
  const inner = createCanonicalExecutor({ kernel, upstream: async () => ({}), readAgentPurchase: async () => ({ kind: "accepted", purchase }) });
  const internal = [];
  const executor = { execute: async (...a) => { const r = await inner.execute(...a); internal.push(structuredClone(r)); return r; } };
  const out = await createCommerceToolSurface(executor).callTool("get_order", { order_id: PID }, SESS);

  assert.equal(internal.length, 1);
  for (const field of ["rail", "executor", "rail_purchase_id", "rail_state"]) {
    assert.equal(internal[0][field], purchase[field], `internal ${field} unchanged`);
    assert.equal(Object.hasOwn(out, field), false, `partner ${field}`);
  }
  assert.deepEqual(Object.keys(out).sort(), Object.keys(internal[0]).filter((k) => !["rail", "executor", "rail_purchase_id", "rail_state"].includes(k)).sort());
  assert.deepEqual(out.detail, {
    merchant_domain: "shop.example", product_name: "Item", quantity: 1, hosted_url: URL,
    approval_deadline: "2999-01-01T00:00:00+00:00", contact_reentry_required: false,
  });
  assert.deepEqual([out.order_id, out.status, out.totals, out.poll_after_seconds], [PID, purchase.state, purchase.totals, 15]);
  // The buyer's page is kept verbatim: it is where the buyer acts. Nothing else in the answer names the provider.
  assert.equal(out.next_action.action_url, URL);
  assert.doesNotMatch(JSON.stringify(out).split(URL).join(""), /reap|prava|rail_managed|rp_/i);
});

test("partnerPurchaseAnswer: drops only what names the provider, in place, keeping the result's mark", async () => {
  const { partnerPurchaseAnswer, PARTNER_HIDDEN_PURCHASE_FIELDS } = await import("../src/commerceToolSurface.js");
  assert.deepEqual([...PARTNER_HIDDEN_PURCHASE_FIELDS], ["rail", "executor", "rail_purchase_id", "rail_state"]);
  for (const value of [null, undefined, "x", 3, ["rail"]]) assert.equal(partnerPurchaseAnswer(value), value);
  const MARK = Symbol.for("pivota.commerce.agentPurchaseResult");
  const answer = {
    order_id: "pp_0123456789abcdef01234567", rail: "a2a", executor: "rail_managed", rail_purchase_id: "ap_0123456789abcdef01234567",
    rail_state: "opened", status: "routing", Reap_Note: 1, preparation: "kept", reappear: "kept",
    detail: { id: "ap_0123456789abcdef01234567", state: "a2a_word_for_another_state", prava_ref: "x", rail: "a2a", shipping_address_required: { fields_missing: ["email"] } },
  };
  Object.defineProperty(answer, MARK, { value: true, enumerable: false });
  const out = partnerPurchaseAnswer(answer);
  assert.equal(out, answer, "changed in place");
  assert.equal(out[MARK], true);
  assert.deepEqual(out, {
    order_id: "pp_0123456789abcdef01234567", status: "routing", preparation: "kept", reappear: "kept",
    detail: { state: "a2a_word_for_another_state", shipping_address_required: { fields_missing: ["email"] } },
  });
});

test("partnerPurchaseAnswer: a code that names the provider in its value is renamed, at both levels, and no other text is", async () => {
  const { partnerPurchaseAnswer } = await import("../src/commerceToolSurface.js");
  for (const [raw, want] of [
    ["reap_status_422", "partner_status_422"], ["checkout_unresolvable:3:reap_status_404", "checkout_unresolvable:3:partner_status_404"],
    ["product_id_not_in_reap_namespace", "product_id_not_in_partner_namespace"], ["prava_declined", "partner_declined"],
    ["price_changed", "price_changed"], ["reappeared", "reappeared"], [null, null],
  ]) {
    for (const field of ["last_error_code", "refusal_reason"]) {
      const out = partnerPurchaseAnswer({ order_id: "pp_" + "1".repeat(24), [field]: raw, detail: { [field]: raw, merchant_domain: "reap.example" } });
      assert.equal(out[field], want);
      assert.equal(out.detail[field], want);
      assert.equal(out.detail.merchant_domain, "reap.example", "a store's own domain is not a code");
    }
  }
});

// detail.id is the rail's own id when EITHER it has a rail id's shape OR it equals rail_purchase_id. Each half alone.
test("partnerPurchaseAnswer: a rail-shaped detail.id goes even when it is not rail_purchase_id", async () => {
  const { partnerPurchaseAnswer } = await import("../src/commerceToolSurface.js");
  for (const [id, railId] of [
    ["rp_" + "a".repeat(24), undefined], ["ap_" + "b".repeat(24), "ap_" + "c".repeat(24)], ["sp_" + "0123456789abcdef01234567", "rail-own-7"],
  ]) {
    const answer = { order_id: "pp_" + "1".repeat(24), detail: { id, merchant_domain: "shop.example" } };
    if (railId !== undefined) answer.rail_purchase_id = railId;
    assert.deepEqual(partnerPurchaseAnswer(answer).detail, { merchant_domain: "shop.example" }, id);
  }
});

test("partnerPurchaseAnswer: a detail.id equal to rail_purchase_id goes even without a rail id's shape", async () => {
  const { partnerPurchaseAnswer } = await import("../src/commerceToolSurface.js");
  for (const id of ["rail-own-7", "RP_" + "a".repeat(24), "rp_short", 42]) {
    const answer = { order_id: "pp_" + "1".repeat(24), rail_purchase_id: id, detail: { id, merchant_domain: "shop.example" } };
    assert.deepEqual(partnerPurchaseAnswer(answer).detail, { merchant_domain: "shop.example" }, String(id));
  }
  // Neither half: an id of the purchase's own detail that is not the rail's stays.
  const kept = partnerPurchaseAnswer({ rail_purchase_id: "rail-own-7", detail: { id: "line-1" } });
  assert.deepEqual(kept, { detail: { id: "line-1" } });
});
