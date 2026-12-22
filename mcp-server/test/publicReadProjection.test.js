import closestName from "../../src/services/searchClosestName.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  projectSearchCatalog,
  projectGetProduct,
  projectGetIntel,
  projectGetAlternatives,
  projectPublicReadResult,
  publicIdFromRef,
  findLeakedFields,
  DENYLIST_FIELDS,
  MAX_RESPONSE_BYTES,
  MAX_SEARCH_RESULTS,
} from "../src/publicReadProjection.js";
import { relationshipEdgesToSignals } from "../../src/agentSignals/relationshipEdgeToSignal.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");

// ---- a real live search response (8 real products incl. reseller rows, full internal fields) -------------
// Trimmed from the 698 KB / 50-product prod capture (docs/openai_apps_audit.md §5) to keep the fixture light
// while preserving every internal field name and the reseller (ulta.com) rows the denylist must catch.

const liveSearchRaw = JSON.parse(readFileSync(join(HERE, "fixtures/live_search_raw.json"), "utf8"));

test("projected live search carries NO denylisted field and NO timestamp", () => {
  const projected = projectSearchCatalog(liveSearchRaw, { limit: 10 });
  const leaks = findLeakedFields(projected);
  assert.deepEqual(leaks, [], `leaked: ${leaks.join(", ")}`);
});

test("projected live search collapses a bloated multi-product response within budget and cap", () => {
  const rawBytes = bytes(liveSearchRaw);
  const projected = projectSearchCatalog(liveSearchRaw, { limit: 10 });
  assert.ok(rawBytes > 100_000, `sanity: fixture should be the bloated raw response, got ${rawBytes}`);
  assert.ok(projected.products.length <= 10);
  assert.ok(bytes(projected) <= MAX_RESPONSE_BYTES, `projected ${bytes(projected)} > ${MAX_RESPONSE_BYTES}`);
  // Real slimming: at least a 90% cut versus the raw response.
  assert.ok(bytes(projected) < rawBytes * 0.1, `expected >90% cut; ${bytes(projected)} vs ${rawBytes}`);
});

test("projected search product exposes only the allowlisted keys", () => {
  const projected = projectSearchCatalog(liveSearchRaw, { limit: 5 });
  const allowed = new Set([
    "product_id", "brand", "title", "category", "price", "availability",
    "commerce_verification",
    "image_url", "key_actives", "pivota_url",
  ]);
  for (const p of projected.products) {
    for (const k of Object.keys(p)) {
      assert.ok(allowed.has(k), `unexpected key on product: ${k}`);
    }
    // price, when present, is exactly the complete {amount, currency} pair — never a bare amount
    if (p.price) {
      assert.equal(typeof p.price.amount, "number");
      assert.equal(typeof p.price.currency, "string");
      assert.ok(p.price.currency.length > 0);
      for (const k of Object.keys(p.price)) assert.ok(["amount", "currency"].includes(k));
    }
    assert.ok(["in_stock", "out_of_stock", "unknown"].includes(p.availability));
  }
});

test("closest names only: the page says so, and no other text of the lane's is let through", () => {
  const note = closestName.CLOSEST_NAME_NOTE;
  assert.equal(projectSearchCatalog({ ...liveSearchRaw, note }, { limit: 3 }).note, note);
  assert.equal("note" in projectSearchCatalog({ ...liveSearchRaw, note: "internal lane text" }, { limit: 3 }), false);
  assert.equal("note" in projectSearchCatalog(liveSearchRaw, { limit: 3 }), false);
  // An empty page keeps its own explanation.
  assert.equal(projectSearchCatalog({ products: [], note }, { limit: 3 }).note, "No products matched this search.");
});

test("unpriced discovery rows preserve their safe commerce verification state", () => {
  const projected = projectSearchCatalog({
    products: [{
      product_id: "sig_live_quote",
      title: "Live Quote Lip Gloss",
      availability: "unknown",
      buyable: false,
      checkout_ready: false,
      commerce_verification: {
        required: true,
        status: "live_quote_required",
        price_trusted: false,
        availability_trusted: false,
        reasons: ["internal_reason_must_not_leak"],
      },
    }],
  }, { limit: 1 }).products[0];

  assert.equal(projected.price, undefined);
  assert.equal(projected.availability, "unknown");
  assert.deepEqual(projected.commerce_verification, {
    required: true,
    status: "live_quote_required",
    price_trusted: false,
    availability_trusted: false,
  });
  assert.equal(JSON.stringify(projected).includes("internal_reason_must_not_leak"), false);
});

test("verification-required discovery rows suppress contradictory stale commerce facts", () => {
  const projected = projectSearchCatalog({
    products: [{
      product_id: "sig_stale_quote",
      title: "Stale Quote Lip Gloss",
      price: 30,
      currency: "SGD",
      availability: "in_stock",
      in_stock: true,
      commerce_verification: {
        required: true,
        status: "live_quote_required",
        price_trusted: false,
        availability_trusted: false,
      },
    }],
  }, { limit: 1 }).products[0];
  assert.equal(projected.price, undefined);
  assert.equal(projected.availability, "unknown");
});

test("search honors the requested limit and hard-caps at MAX_SEARCH_RESULTS", () => {
  const available = (liveSearchRaw.products || []).length;
  assert.equal(projectSearchCatalog(liveSearchRaw, { limit: 3 }).products.length, 3);
  // Default is min(available, 10); the fixture has fewer than the default.
  assert.equal(projectSearchCatalog(liveSearchRaw, {}).products.length, Math.min(available, 10));
  assert.ok(projectSearchCatalog(liveSearchRaw, { limit: 999 }).products.length <= MAX_SEARCH_RESULTS);
});

test("pivota_url is always a Pivota canonical URL, never a reseller/merchant URL", () => {
  const projected = projectSearchCatalog(liveSearchRaw, { limit: 10 });
  for (const p of projected.products) {
    if (p.pivota_url) {
      assert.doesNotMatch(p.pivota_url, /ulta\.com|shopify|myshopify/i, `reseller URL leaked: ${p.pivota_url}`);
    }
  }
});

test("empty search returns a note, not an error shape", () => {
  const projected = projectSearchCatalog({ products: [] });
  assert.deepEqual(projected.products, []);
  assert.equal(typeof projected.note, "string");
});

// ---- price pair-or-absent on the summary surface (search_catalog + get_product) --------------------------
// Same defect class as the get_alternatives fix below, one function up: priceOf feeds productSummary. The
// upstream row union is multi-producer — seed-derived rows spell the pair price_amount/price_currency,
// merchant payloads carry currency_code, one canonical builder emits price with NO currency key, and a
// backend coalesce can emit currency:"". A bare {amount} invites the reader to assume a currency.

test("search/product price never serves an amount without its currency, across every producer spelling", () => {
  const project = (row) =>
    projectSearchCatalog({ products: [{ product_id: "sig_p", title: "T", brand: "B", ...row }] }, { limit: 1 })
      .products[0];

  // Currency-less amount → the price is withheld entirely, not served half-dressed; the row itself survives.
  const bare = project({ price: 49 });
  assert.equal(bare.price, undefined, "an amount with no known currency must not surface");
  assert.equal(bare.product_id, "sig_p", "withholding price must not drop the row");

  // Empty-string currency (a backend coalesce default) is not a currency; fallback keys still get read.
  assert.equal(project({ price: 49, currency: "" }).price, undefined);
  assert.deepEqual(project({ price: 49, currency: "", price_currency: "EUR" }).price, { amount: 49, currency: "EUR" });

  // Seed-lane spelling: price_amount / price_currency.
  assert.deepEqual(project({ price_amount: 12, price_currency: "USD" }).price, { amount: 12, currency: "USD" });
  // Merchant-payload spelling: currency_code.
  assert.deepEqual(project({ price: 30, currency_code: "GBP" }).price, { amount: 30, currency: "GBP" });
  // A widened amount with no currency under ANY spelling is still withheld.
  assert.equal(project({ price_amount: 12 }).price, undefined);
  // Canonical keys outrank the fallback spellings when both are present.
  assert.deepEqual(
    project({ price: 10, price_amount: 99, currency: "USD", price_currency: "EUR" }).price,
    { amount: 10, currency: "USD" }
  );
  // Object spelling: price:{amount,currency} is a self-contained pair (offer hydrator / group-member rows).
  assert.deepEqual(project({ price: { amount: 12, currency: "USD" } }).price, { amount: 12, currency: "USD" });
  // An incomplete price object does not price the row itself; the flat siblings written beside it do.
  assert.deepEqual(project({ price: { amount: 12 }, price_amount: 12, currency: "USD" }).price, { amount: 12, currency: "USD" });
  // The zero-sentinel rule applies inside the object spelling too.
  assert.equal(project({ price: { amount: 0, currency: "USD" } }).price, undefined);
  // An empty-string flat price is ABSENT (fallback spellings still read), not stated-but-unparseable.
  assert.deepEqual(project({ price: "", price_amount: 12, price_currency: "USD" }).price, { amount: 12, currency: "USD" });
  // currency_code completes the seed spelling as a last resort as well.
  assert.deepEqual(project({ price_amount: 12, currency_code: "USD" }).price, { amount: 12, currency: "USD" });
  // When the amount comes from price_amount, its own spelling's currency (price_currency) outranks a stray
  // `currency` from another leg — same source-atomic rule as the flat direction.
  assert.deepEqual(project({ price_amount: 12, price_currency: "EUR", currency: "USD" }).price, { amount: 12, currency: "EUR" });
  // Numeric-string prices parse; formatted strings do not and must NOT substitute price_amount — a
  // stated-but-unparseable price is withheld, never swapped for a different number under its currency.
  assert.deepEqual(project({ price: "18.50", currency: "USD" }).price, { amount: 18.5, currency: "USD" });
  assert.equal(project({ price: "1,299.00", currency: "USD", price_amount: 179900 }).price, undefined);
  // Pairing is source-atomic: price_currency belongs to price_amount when both spellings coexist, so it
  // must never complete a DIFFERENT amount's missing currency (12 here is not a JPY price).
  assert.equal(project({ price: 12, currency: "", price_amount: 3900, price_currency: "JPY" }).price, undefined);
  // Currency is an ISO-4217 alpha code or nothing: scraped junk is refused, honest lowercase is normalized.
  assert.equal(project({ price: 49, price_currency: "$" }).price, undefined);
  assert.deepEqual(project({ price: 49, currency: "usd" }).price, { amount: 49, currency: "USD" });
  // Zero is this repo's not-buyable / transaction-hold sentinel (resolveCanonicalOfferDerivedPrice:
  // "a 0.00 price is not buyable"; applyTransactionHoldToVariant writes price:0 as a hold marker), so a
  // non-positive amount is withheld — serving "0 USD" would be exactly the fabrication this fix closes.
  assert.equal(project({ price: 0, currency: "USD" }).price, undefined);
  assert.equal(project({ price: -5, currency: "USD" }).price, undefined);

  // get_product shares priceOf: same invariant on the detail surface.
  const detail = projectGetProduct({ product: { pivota_signature_id: "sig_d", title: "D", price: 18 } });
  assert.equal(detail.price, undefined, "get_product must withhold a currency-less amount too");
  assert.deepEqual(
    projectGetProduct({ product: { pivota_signature_id: "sig_d", title: "D", price: 18, price_currency: "USD" } }).price,
    { amount: 18, currency: "USD" }
  );
});

// ---- get_product -----------------------------------------------------------------------------------------

test("get_product: a degraded upstream (no product) says temporarily unavailable, never not found", () => {
  const degraded = { error: "TEMPORARY_UNAVAILABLE", reason_code: "CATALOG_SIGNATURE_RESOLVE_UNAVAILABLE",
    details: { reason: "catalog_signature_partial_read", withheld_verdict: { status: 404, error: "PRODUCT_NOT_FOUND" } },
    degraded_reads: ["catalog_signature_partial"] };
  const out = projectGetProduct(degraded, { emptyReason: "upstream_degraded" });
  assert.deepEqual(out, { note: "Product is temporarily unavailable. Please retry shortly." });
  assert.equal(JSON.stringify(out).includes("withheld_verdict"), false);
  assert.equal(JSON.stringify(out).includes("degraded_reads"), false);
  // Same envelope through the dispatcher, as the surface calls it.
  assert.deepEqual(projectPublicReadResult("get_product", degraded, { emptyReason: "upstream_degraded" }), out);
  // A healthy lane that found nothing is still a not-found note.
  assert.deepEqual(projectGetProduct({}, { emptyReason: "no_match" }), { note: "Product not found." });
  assert.deepEqual(projectGetProduct({}), { note: "Product not found." });
});


test("get_product projects detail + decision, drops merchant routing + diagnostics", () => {
  const raw = {
    product: {
      pivota_signature_id: "sig_abc",
      merchant_id: "external_seed", // must be dropped
      brand: "Anua",
      title: "Heartleaf Toner",
      product_type: "Toner",
      price: 18,
      currency: "USD",
      in_stock: true,
      image_url: "https://anua.com/a.jpg",
      images: ["https://anua.com/a.jpg", "https://anua.com/b.jpg"],
      description: "x".repeat(2000), // must be clamped
      active_ingredients: ["Heartleaf Extract", "Panthenol"],
      pivota_canonical_url: "https://agent.pivota.cc/products/sig_abc",
      catalog_source: "canonical_citation", // diagnostic; must be dropped
      readiness_tier: "referral_only", // diagnostic; must be dropped
      decision: {
        why_it_stands_out: [{ headline: "Soothing", body: "Calms redness" }],
        best_for: [{ label: "sensitive skin" }],
        evidence_profile: "moderate",
        evidence: { grade: "b", claims: [{ claim_text: "reduces redness", evidence_grade: "B", source_refs: ["https://pubmed.example/1"] }] },
      },
    },
  };
  const p = projectGetProduct(raw);
  assert.equal(p.product_id, "sig_abc");
  assert.ok(!("merchant_id" in p));
  assert.deepEqual(p.price, { amount: 18, currency: "USD" });
  assert.ok(p.description.length <= 600);
  assert.equal(p.decision.grade, "B");
  assert.equal(p.decision.claims[0].text, "reduces redness");
  assert.deepEqual(findLeakedFields(p), []);
});

test("get_product not-found returns a note", () => {
  assert.equal(typeof projectGetProduct({}).note, "string");
});

// ---- get_intel -------------------------------------------------------------------------------------------

test("get_intel projects the decision signal with claims; strips envelope diagnostics", () => {
  const raw = {
    subject: { kind: "product", id: "sig_xyz" },
    signals: [
      {
        signal_type: "decision",
        subject: { kind: "product", id: "sig_xyz" },
        value: {
          why_it_stands_out: [{ headline: "High niacinamide", body: "5% concentration" }],
          best_for: [{ label: "dark spots", tag: "hyperpigmentation" }],
          evidence_profile: "strong",
        },
        evidence: {
          grade: "A",
          claims: [{ claim_text: "niacinamide fades dark spots", evidence_grade: "A",
            source_refs: ["https://pubmed.ncbi.nlm.nih.gov/1"], source_type: "third_party_test" }],
        },
        freshness: { observed_at: "2026-07-01T00:00:00Z" }, // timestamp must NOT survive
        review_state: "human_approved",
        visibility: "buyer_safe",
      },
    ],
    metadata: { kb_key: "product:sig_xyz", source: "kb" }, // must be dropped
  };
  const out = projectGetIntel(raw);
  assert.equal(out.product_id, "sig_xyz");
  assert.equal(out.intel.reviewed, true);
  assert.equal(out.intel.grade, "A");
  assert.equal(out.intel.claims[0].citations[0], "https://pubmed.ncbi.nlm.nih.gov/1");
  assert.equal(out.intel.claims[0].source_type, "third_party_test");
  assert.equal(out.pivota_url, "https://agent.pivota.cc/products/sig_xyz");
  assert.deepEqual(findLeakedFields(out), [], "no diagnostics/timestamps survive");
});

test("get_intel with no signal returns intel:null + honest note", () => {
  const out = projectGetIntel({ subject: { kind: "product", id: "sig_none" }, signals: [], metadata: { reason: "not_found" } });
  assert.equal(out.intel, null);
  assert.equal(typeof out.note, "string");
  assert.deepEqual(findLeakedFields(out), []);
});

// ---- get_alternatives ------------------------------------------------------------------------------------

test("get_alternatives projects alternatives with price comparison; strips edge internals", () => {
  const raw = {
    subject: { kind: "product", id: "sig_anchor" },
    signals: [
      {
        signal_type: "alternative",
        subject: { kind: "product", id: "sig_anchor" },
        value: {
          related: { ref: "sig_alt", title: "Cheaper Serum", brand: "Good Molecules", price: 12, currency: "USD", image_url: "https://x/y.jpg" },
          relation: "competitive_alternative",
          score: 0.9,
          price_comparison: { price_ratio: 0.75 },
          tradeoffs: ["lower concentration"],
          watchouts: ["contains fragrance"],
          why: "similar actives, lower price",
        },
        label: "Budget pick",
        evidence: { grade: "B", sources: ["https://roundlab.com/x"], confidence: null, method: "crawled" },
        freshness: { observed_at: "2026-07-01T00:00:00Z", fresh_until: "2026-08-01T00:00:00Z" },
        review_state: "human_approved",
        visibility: "buyer_safe",
      },
    ],
    metadata: { relation_types: ["competitive_alternative"], edge_count: 1 },
  };
  const out = projectGetAlternatives(raw);
  assert.equal(out.anchor.product_id, "sig_anchor");
  assert.equal(out.alternatives.length, 1);
  const a = out.alternatives[0];
  assert.equal(a.product_id, "sig_alt");
  assert.deepEqual(a.price, { amount: 12, currency: "USD" });
  assert.equal(a.price_vs_anchor, "-25%");
  assert.equal(a.grade, "B");
  assert.equal(a.citations[0], "https://roundlab.com/x");
  assert.deepEqual(findLeakedFields(out), [], "no score/candidate_snapshot/timestamps survive");
});

test("get_alternatives empty returns a note", () => {
  const out = projectGetAlternatives({ subject: { kind: "product", id: "s" }, signals: [] });
  assert.deepEqual(out.alternatives, []);
  assert.equal(typeof out.note, "string");
});

test("get_alternatives never serves an amount without its currency (verified live 2026-08-25)", () => {
  // Prod served a $49 alternative as {amount: 49} beside a currency-carrying anchor price — a bare amount
  // invites the reader to assume the anchor's currency, which fabricates a price when they differ. The
  // amount is withheld (the currency-free ratio survives), never served half-dressed.
  const altSignal = (related) => ({
    signal_type: "alternative",
    subject: { kind: "product", id: "sig_anchor" },
    value: { related, relation: "competitive_alternative", price_comparison: { price_ratio: 8.17 } },
    evidence: { grade: "B", sources: [] },
  });
  const out = projectGetAlternatives({
    subject: { kind: "product", id: "sig_anchor" },
    signals: [
      altSignal({ ref: "sig_bare", title: "Currency-less", price: 49 }),
      altSignal({ ref: "sig_paired", title: "Paired", price: 49, currency: "USD" }),
    ],
  });
  const bare = out.alternatives.find((a) => a.product_id === "sig_bare");
  assert.equal(bare.price, undefined, "an amount with no known currency must not surface");
  assert.equal(bare.price_vs_anchor, "+717%", "the currency-free comparison still serves");
  const paired = out.alternatives.find((a) => a.product_id === "sig_paired");
  assert.deepEqual(paired.price, { amount: 49, currency: "USD" });
  // The surface invariant itself: every price object on the alternatives surface is a complete pair.
  for (const a of out.alternatives) {
    if (a.price !== undefined) {
      assert.equal(typeof a.price.amount, "number");
      assert.equal(typeof a.price.currency, "string");
      assert.ok(a.price.currency.length > 0);
    }
  }
});

// ---- product ids + pivota_url from graph refs (live 2026-09-27) ------------------------------------------
// The fixtures above hand-build related.ref as "sig_alt"; the real producer emits the graph ref
// "product:sig_…", and served verbatim that became product_id "product:sig_…" and pivota_url
// https://agent.pivota.cc/products/product:sig_… — which answers HTTP 500, while /products/sig_… renders.
// So these run the REAL edge → Signal mapper and project its output.

test("get_alternatives: a real graph edge projects to the bare public id and a working pivota_url", () => {
  const signals = relationshipEdgesToSignals(
    [{
      anchor_ref: "product:sig_2a614e7c2e000119d7d75e46d9ae9882",
      candidate_product_ref: "product:sig_1d21e41fb004ec089f4092166ef52d1c",
      candidate_snapshot: { title: "colorFX Levels", brand: "Impress", price: 11.99, currency: "USD" },
      relation_type: "related_product",
      score_total: 0.9,
      price_evidence: { price_ratio: 1 },
      evidence_grade: "B",
    }],
    { anchorId: "product:sig_2a614e7c2e000119d7d75e46d9ae9882" },
  );
  const out = projectGetAlternatives({ subject: { kind: "product", id: "product:sig_2a614e7c2e000119d7d75e46d9ae9882" }, signals });
  assert.equal(out.anchor.product_id, "sig_2a614e7c2e000119d7d75e46d9ae9882");
  const a = out.alternatives[0];
  assert.equal(a.product_id, "sig_1d21e41fb004ec089f4092166ef52d1c");
  assert.equal(a.pivota_url, "https://agent.pivota.cc/products/sig_1d21e41fb004ec089f4092166ef52d1c");
});

test("get_alternatives: a url:/text: candidate ref keeps the alternative but names no Pivota product", () => {
  const signals = relationshipEdgesToSignals([
    { candidate_product_ref: "url:https://www.ulta.com/p/x", candidate_snapshot: { title: "Via URL" }, relation_type: "competitive_alternative", score_total: 0.8, evidence_grade: "B" },
    { candidate_product_ref: "text:brand:name", candidate_snapshot: { title: "Via text" }, relation_type: "competitive_alternative", score_total: 0.7, evidence_grade: "B" },
  ]);
  const out = projectGetAlternatives({ subject: { kind: "product", id: "sig_a" }, signals });
  assert.equal(out.alternatives.length, 2);
  for (const a of out.alternatives) {
    assert.equal(a.product_id, undefined);
    assert.equal(a.pivota_url, undefined);
  }
});

test("get_intel: the caller's product_ref is never pasted into pivota_url", () => {
  const cases = [
    ["product:sig_4c9ed7dd5d414c47c7ca8c37832a09c8", "sig_4c9ed7dd5d414c47c7ca8c37832a09c8"],
    ["https://agent.pivota.cc/products/sig_4c9ed7dd5d414c47c7ca8c37832a09c8?x=1", "sig_4c9ed7dd5d414c47c7ca8c37832a09c8"],
    ["sig_4c9ed7dd5d414c47c7ca8c37832a09c8", "sig_4c9ed7dd5d414c47c7ca8c37832a09c8"],
    ["https://www.ulta.com/p/x", null], // live: served pivota_url …/products/https://www.ulta.com/p/x
  ];
  for (const [ref, id] of cases) {
    const out = projectGetIntel({ subject: { kind: "product", id: ref }, signals: [], metadata: { reason: "not_found" } });
    assert.equal(out.product_id, id, ref);
    assert.equal(out.pivota_url, id ? `https://agent.pivota.cc/products/${id}` : undefined, ref);
  }
});

test("publicIdFromRef: only product: wraps an id; a colon inside an id stays; junk never reaches a URL", () => {
  assert.equal(publicIdFromRef("product:sig_abc"), "sig_abc");
  assert.equal(publicIdFromRef("PRODUCT:sig_abc"), "sig_abc");
  assert.equal(publicIdFromRef("sig_abc"), "sig_abc");
  assert.equal(publicIdFromRef("product:ulta:211265214baf1dcd"), "ulta:211265214baf1dcd");
  assert.equal(publicIdFromRef("ulta:211265214baf1dcd"), "ulta:211265214baf1dcd");
  assert.equal(publicIdFromRef("https://agent.pivota.cc/products/pg_123"), "pg_123");
  assert.equal(publicIdFromRef("https://evil.example/agent.pivota.cc/products/sig_x"), null);
  assert.equal(publicIdFromRef("url:https://agent.pivota.cc/products/sig_x"), null);
  assert.equal(publicIdFromRef("text:brand:name"), null);
  assert.equal(publicIdFromRef("sig_x/../../admin"), null);
  assert.equal(publicIdFromRef("sig x"), null);
  assert.equal(publicIdFromRef("product:"), null);
  assert.equal(publicIdFromRef(""), null);
  assert.equal(publicIdFromRef(null), null);
});

// ---- dispatcher + denylist integrity ---------------------------------------------------------------------

test("dispatcher routes each tool and returns {} for an unknown tool", () => {
  assert.ok(Array.isArray(projectPublicReadResult("search_catalog", liveSearchRaw, { limit: 2 }).products));
  assert.deepEqual(projectPublicReadResult("get_offers", { anything: true }), {});
});

test("denylist covers the internal field names seen in the live response", () => {
  // Every top-level envelope key and every internal per-product field from the real response must be caught.
  for (const k of ["assistant_text", "metadata", "beauty_expert_v1"]) {
    assert.ok(DENYLIST_FIELDS.includes(k), `denylist missing envelope key ${k}`);
  }
  for (const k of ["external_seed_id", "catalog_source", "readiness_tier", "truth_tier", "merchant_id", "platform_product_id"]) {
    assert.ok(DENYLIST_FIELDS.includes(k), `denylist missing product field ${k}`);
  }
});

// ---- availability projection: string wins over stale boolean (Class 7) -----------------------------------
// Verified on prod 2026-08-01: rows whose catalog_offers were all in_stock served
// `availability: "in_stock", in_stock: false` (the boolean aggregates per-variant states captured at
// seed-scrape time), and this surface projected them as out_of_stock. The availability string is the
// fresher projection; the boolean is the fallback, not the authority.
test("availability: string beats a stale disagreeing boolean, boolean fills in when string is absent or unknown", () => {
  const project = (row) =>
    projectSearchCatalog({ products: [{ product_id: "sig_x", title: "T", brand: "B", ...row }] }, { limit: 1 })
      .products[0].availability;

  // The prod-observed stale shape: offers say in stock, variant boolean says false.
  assert.equal(project({ availability: "in_stock", in_stock: false }), "in_stock");
  assert.equal(project({ availability: "out_of_stock", in_stock: true }), "out_of_stock");
  // Common upstream spellings normalize.
  assert.equal(project({ availability: "In Stock" }), "in_stock");
  assert.equal(project({ availability: "sold out" }), "out_of_stock");
  // Unrecognized / absent string falls back to the boolean...
  assert.equal(project({ availability: "unknown", in_stock: true }), "in_stock");
  assert.equal(project({ in_stock: false }), "out_of_stock");
  // ...and to unknown when neither field is usable.
  assert.equal(project({}), "unknown");
});
