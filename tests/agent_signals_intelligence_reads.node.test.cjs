'use strict';

// Unit tests for the agent intelligence projections (get_alternatives / get_offers).
// Pure adapters + injected handlers — no DB, no network. Run: node --test tests/agent_signals_intelligence_reads.node.test.cjs

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { relationshipEdgeToSignal, relationshipEdgesToSignals } = require('../src/agentSignals/relationshipEdgeToSignal');
const { offerToSignal, offersToSignals } = require('../src/agentSignals/offerToSignal');
const {
  getOffersBuyerMarket,
  makeGetAlternatives,
  makeGetOffers,
  mapOffersResolveResponse,
  candidateSnapshotNeedsHydration,
  hydrateCandidateSnapshotFromEntity,
} = require('../src/agentSignals/intelligenceReads');

function sampleEdge(over = {}) {
  return {
    anchor_ref: 'prod_anchor',
    candidate_product_ref: 'prod_cand',
    candidate_snapshot: { title: 'Cand Serum', brand: 'BrandX', price: 19.99, currency: 'USD', image_url: 'https://x/y.jpg' },
    relation_type: 'competitive_alternative',
    display_label: 'Similar, cheaper',
    score_total: 0.88,
    price_evidence: { price_ratio: 0.8 },
    source_refs: [{ type: 'review', ref: 'r1', authoritative: true }],
    evidence_grade: 'B',
    why_candidate: { text: 'same actives' },
    tradeoffs: ['smaller size'],
    watchouts: ['different fragrance'],
    label_state: 'human_approved',
    last_verified_at: '2026-06-01T00:00:00Z',
    expires_at: '2026-07-01T00:00:00Z',
    ...over,
  };
}

test('relationshipEdgeToSignal: 1:1 field map incl. evidence/freshness/review_state', () => {
  const s = relationshipEdgeToSignal(sampleEdge(), { anchorId: 'prod_anchor' });
  assert.equal(s.signal_type, 'alternative');
  assert.deepEqual(s.subject, { kind: 'product', id: 'prod_anchor' });
  assert.equal(s.value.related.ref, 'prod_cand');
  assert.equal(s.value.related.title, 'Cand Serum');
  assert.equal(s.value.related.price, 19.99);
  assert.equal(s.value.relation, 'competitive_alternative');
  assert.equal(s.value.score, 0.88);
  assert.deepEqual(s.value.tradeoffs, ['smaller size']);
  assert.deepEqual(s.value.watchouts, ['different fragrance']);
  assert.equal(s.evidence.grade, 'B');
  assert.equal(s.evidence.confidence, null); // similarity score is NOT laundered into evidence confidence
  assert.equal(s.evidence.method, 'crawled');
  assert.equal(s.evidence.sources[0].authoritative, true);
  assert.equal(s.freshness.observed_at, '2026-06-01T00:00:00Z');
  assert.equal(s.freshness.fresh_until, '2026-07-01T00:00:00Z');
  assert.equal(s.review_state, 'human_approved');
  assert.equal(s.visibility, 'buyer_safe');
});

test('relationshipEdgeToSignal: currency read tolerates producer key variants (price_currency)', () => {
  // The stored candidate_snapshot is a raw product spread whose currency key varies by producer.
  // Verified in prod 2026-08-25: a one-key `snapshot.currency` read served a $49 alternative with an
  // amount and no currency next to a currency-carrying anchor.
  const viaPriceCurrency = relationshipEdgeToSignal(
    sampleEdge({ candidate_snapshot: { title: 'T', brand: 'B', price: 49, price_currency: 'USD' } }),
  );
  assert.equal(viaPriceCurrency.value.related.price, 49);
  assert.equal(viaPriceCurrency.value.related.currency, 'USD');
  const viaCamel = relationshipEdgeToSignal(
    sampleEdge({ candidate_snapshot: { title: 'T', brand: 'B', price: 49, priceCurrency: 'EUR' } }),
  );
  assert.equal(viaCamel.value.related.currency, 'EUR');
  // `currency` stays the first-read key when several are present.
  const both = relationshipEdgeToSignal(
    sampleEdge({ candidate_snapshot: { title: 'T', brand: 'B', price: 49, currency: 'GBP', price_currency: 'USD' } }),
  );
  assert.equal(both.value.related.currency, 'GBP');
  // Still honest when nothing carries a currency: null, never a guess.
  const none = relationshipEdgeToSignal(
    sampleEdge({ candidate_snapshot: { title: 'T', brand: 'B', price: 49 } }),
  );
  assert.equal(none.value.related.currency, null);
  assert.equal(none.value.related.price, null, 'and the amount is withheld with it, never served bare');
});

test('related_product → signal_type "related"', () => {
  const s = relationshipEdgeToSignal(sampleEdge({ relation_type: 'related_product' }));
  assert.equal(s.signal_type, 'related');
  assert.equal(s.value.relation, 'related_product');
});

test('dupe excluded unless includeDupes', () => {
  const edges = [sampleEdge({ relation_type: 'dupe' }), sampleEdge()];
  assert.equal(relationshipEdgesToSignals(edges, { includeDupes: false }).length, 1);
  assert.equal(relationshipEdgesToSignals(edges, { includeDupes: true }).length, 2);
});

test('evidence_grade D dropped', () => {
  const edges = [sampleEdge({ evidence_grade: 'D' }), sampleEdge({ evidence_grade: 'A' })];
  const out = relationshipEdgesToSignals(edges, {});
  assert.equal(out.length, 1);
  assert.equal(out[0].evidence.grade, 'A');
});

test('max_price_ratio filters pricier candidates', () => {
  const edges = [sampleEdge({ price_evidence: { price_ratio: 1.4 } }), sampleEdge({ price_evidence: { price_ratio: 0.7 } })];
  const out = relationshipEdgesToSignals(edges, { maxPriceRatio: 1.0 });
  assert.equal(out.length, 1);
  assert.equal(out[0].value.price_comparison.price_ratio, 0.7);
});

test('edge with no price_evidence passes the maxPriceRatio filter (unknown ratio not dropped)', () => {
  const edges = [sampleEdge({ price_evidence: null }), sampleEdge({ price_evidence: { price_ratio: 2.0 } })];
  const out = relationshipEdgesToSignals(edges, { maxPriceRatio: 1.0 });
  assert.equal(out.length, 1); // the unknown-ratio one survives, the 2.0 one is dropped
  assert.equal(out[0].value.price_comparison, null);
});

test('signals ordered by score desc and limited', () => {
  const edges = [
    sampleEdge({ score_total: 0.5, candidate_product_ref: 'a' }),
    sampleEdge({ score_total: 0.9, candidate_product_ref: 'b' }),
    sampleEdge({ score_total: 0.7, candidate_product_ref: 'c' }),
  ];
  const out = relationshipEdgesToSignals(edges, { limit: 2 });
  assert.equal(out.length, 2);
  assert.equal(out[0].value.related.ref, 'b');
  assert.equal(out[1].value.related.ref, 'c');
});

function sampleOffer(over = {}) {
  return { merchant_id: 'm1', merchant_name: 'Shop One', price: 25.0, currency: 'USD', availability: 'in_stock', is_primary: false, ...over };
}

test('offerToSignal maps + seller_trust null', () => {
  const s = offerToSignal(sampleOffer({ price_confidence: 0.9 }), { productId: 'p1' });
  assert.equal(s.signal_type, 'offer');
  assert.deepEqual(s.subject, { kind: 'offer', id: 'm1:p1' });
  assert.equal(s.value.price, 25);
  assert.equal(s.evidence.confidence, 0.9);
  assert.equal(s.evidence.method, 'merchant_reported');
  assert.equal(s.seller_trust, null);
  assert.equal(s.visibility, 'buyer_safe');
});

test('offerToSignal surfaces attributed affiliate_url + purchase_route; absent → null', () => {
  const attributed = 'https://api.pivota.cc/r?token=eyJ2IjowfQ==.c2ln';
  const s = offerToSignal(
    sampleOffer({ affiliate_url: attributed, purchase_route: 'affiliate_outbound' }),
    { productId: 'p1' },
  );
  assert.equal(s.value.affiliate_url, attributed);
  assert.equal(s.value.purchase_route, 'affiliate_outbound');
  const bare = offerToSignal(sampleOffer(), { productId: 'p1' });
  assert.equal(bare.value.affiliate_url, null);
  assert.equal(bare.value.purchase_route, null);
});

test('offersToSignals: best = primary then lowest price', () => {
  const offers = [
    sampleOffer({ merchant_id: 'm1', price: 30 }),
    sampleOffer({ merchant_id: 'm2', price: 20 }),
    sampleOffer({ merchant_id: 'm3', price: 22, is_primary: true }),
  ];
  const { best_offer, signals } = offersToSignals(offers, { productId: 'p1' });
  assert.equal(signals.length, 3);
  assert.equal(best_offer.value.merchant_id, 'm3');
});

test('single offer → best, no fabricated competition', () => {
  const { best_offer, signals } = offersToSignals([sampleOffer({ price: 15 })], { productId: 'p1' });
  assert.equal(signals.length, 1);
  assert.equal(best_offer.value.price, 15);
});

test('all-unpriced offers → best_offer falls back to first signal', () => {
  const offers = [sampleOffer({ merchant_id: 'm1', price: undefined }), sampleOffer({ merchant_id: 'm2', price: undefined })];
  const { best_offer, signals } = offersToSignals(offers, { productId: 'p1' });
  assert.equal(signals.length, 2);
  assert.equal(best_offer.value.merchant_id, 'm1'); // no priced offers → signals[0]
  assert.equal(best_offer.value.price, null);
});

test('makeGetAlternatives: disabled → empty + reason, recall not called', async () => {
  const handler = makeGetAlternatives({
    listApprovedRelationshipEdgesForAnchor: async () => { throw new Error('should not be called'); },
    isEnabled: () => false,
  });
  const res = await handler({ payload: { product_id: 'p1' } });
  assert.deepEqual(res.signals, []);
  assert.equal(res.metadata.reason, 'disabled');
});

test('makeGetAlternatives: default relations exclude dupe; anchor refs passed', async () => {
  let captured;
  const handler = makeGetAlternatives({
    listApprovedRelationshipEdgesForAnchor: async (args) => { captured = args; return [sampleEdge()]; },
    buildAnchorRefsFromProduct: ({ product_id }) => [product_id],
    isEnabled: () => true,
  });
  const res = await handler({ payload: { product_id: 'p1' } });
  assert.ok(!captured.relationTypes.includes('dupe'));
  assert.deepEqual(captured.anchorRefs, ['p1']);
  assert.equal(res.signals.length, 1);
});

test('makeGetAlternatives: hydrateCandidates fills title-less candidate snapshots', async () => {
  // Real prod edges have brand but NO title in candidate_snapshot (titles are read-time resolved).
  const titleless = sampleEdge({ candidate_snapshot: { brand: '786 Cosmetics', price: 19.99, currency: 'USD' } });
  let hydrateRanWith = null;
  const handler = makeGetAlternatives({
    listApprovedRelationshipEdgesForAnchor: async () => [titleless],
    buildAnchorRefsFromProduct: ({ product_id }) => [product_id],
    isEnabled: () => true,
    hydrateCandidates: async (edges) => {
      hydrateRanWith = edges.length;
      for (const e of edges) {
        if (!e.candidate_snapshot.title) e.candidate_snapshot.title = 'Resolved Lip Gloss';
      }
    },
  });
  const res = await handler({ payload: { product_id: 'p1' } });
  assert.equal(hydrateRanWith, 1);
  assert.equal(res.signals[0].value.related.title, 'Resolved Lip Gloss');
  assert.equal(res.signals[0].value.related.brand, '786 Cosmetics');
});

test('candidateSnapshotNeedsHydration: title-less, or priced without any currency key', () => {
  assert.equal(candidateSnapshotNeedsHydration({ brand: 'B', price: 19.99, currency: 'USD' }), true, 'no title');
  assert.equal(candidateSnapshotNeedsHydration({ title: 'T', price: 49 }), true, 'priced, currency-less');
  assert.equal(candidateSnapshotNeedsHydration({ title: 'T', price: 49, price_currency: 'USD' }), false);
  assert.equal(candidateSnapshotNeedsHydration({ title: 'T', price: 49, currency: 'USD' }), false);
  // EVERY currency key the signal mapper reads must count as "has a currency" here, or hydration
  // overrides a producer's own currency (review F1).
  assert.equal(candidateSnapshotNeedsHydration({ title: 'T', price: 4900, priceCurrency: 'JPY' }), false);
  assert.equal(candidateSnapshotNeedsHydration({ title: 'T', brand: 'B' }), false, 'unpriced needs no currency');
});

test('hydrateCandidateSnapshotFromEntity: fills the stored amount’s missing currency from the canonical row', () => {
  const snap = { title: 'T', brand: 'B', price: 49 };
  const hydrated = hydrateCandidateSnapshotFromEntity(snap, {
    title: 'T',
    display_snapshot: { title: 'T', price: '49.00', currency: 'USD' },
  });
  assert.equal(hydrated.currency, 'USD');
  assert.equal(hydrated.price, 49, 'the STORED amount is kept — only its currency is filled');
});

test('hydrateCandidateSnapshotFromEntity: never overwrites a currency the snapshot already carries', () => {
  const kept = hydrateCandidateSnapshotFromEntity(
    { title: 'T', price: 49, price_currency: 'EUR' },
    { display_snapshot: { price: '49.00', currency: 'USD' } },
  );
  assert.equal(kept, null, 'nothing to fill — edge kept as-is');
  // The camelCase producer key counts too — the mapper reads it, so hydration must respect it (review F1).
  const keptCamel = hydrateCandidateSnapshotFromEntity(
    { title: 'T', price: 4900, priceCurrency: 'JPY' },
    { display_snapshot: { price: '4900', currency: 'USD' } },
  );
  assert.equal(keptCamel, null, 'a priceCurrency:JPY snapshot must not be re-badged USD');
});

test('hydrateCandidateSnapshotFromEntity: an amount MISMATCH refuses the pairing (different member listing)', () => {
  // A sig/group-keyed ref can resolve to the group's PRIMARY member — a different merchant's listing,
  // possibly in another currency (review F2). Only a matching amount licenses the currency pairing;
  // otherwise the price stays currency-less and the projection withholds it (honest omission).
  const mismatched = hydrateCandidateSnapshotFromEntity(
    { title: 'T', price: 4900 },
    { title: 'T', display_snapshot: { price: '49.00', currency: 'USD' } },
  );
  assert.equal(mismatched, null, 'stored 4900 vs canonical 49.00 — no currency fill');
  // A canonical row with a currency but NO price cannot prove it is the same listing either.
  assert.equal(
    hydrateCandidateSnapshotFromEntity({ title: 'T', price: 49 }, { title: 'T', display_snapshot: { currency: 'USD' } }),
    null,
  );
});

test('hydrateCandidateSnapshotFromEntity: fills title (with brand fallback) and is null on a no-op', () => {
  const titled = hydrateCandidateSnapshotFromEntity(
    { price: 19.99, currency: 'USD' },
    { title: 'Resolved Lip Gloss', brand: '786 Cosmetics' },
  );
  assert.equal(titled.title, 'Resolved Lip Gloss');
  assert.equal(titled.brand, '786 Cosmetics');
  assert.equal(hydrateCandidateSnapshotFromEntity({ title: 'T', brand: 'B' }, { title: 'X' }), null);
  assert.equal(hydrateCandidateSnapshotFromEntity({ price: 49 }, null), null, 'unresolved ref is a no-op');
  // A resolved row with no currency of its own fills nothing rather than guessing.
  assert.equal(
    hydrateCandidateSnapshotFromEntity({ title: 'T', price: 49 }, { title: 'T', display_snapshot: { price: '49.00' } }),
    null,
  );
});

test('makeGetAlternatives: a hydrateCandidates throw is fail-open (edges still served)', async () => {
  const handler = makeGetAlternatives({
    listApprovedRelationshipEdgesForAnchor: async () => [sampleEdge()],
    buildAnchorRefsFromProduct: ({ product_id }) => [product_id],
    isEnabled: () => true,
    hydrateCandidates: async () => { throw new Error('resolver down'); },
  });
  const res = await handler({ payload: { product_id: 'p1' } });
  assert.equal(res.signals.length, 1); // not dropped on hydration failure
});

test('makeGetAlternatives: relation:dupe requests dupes only', async () => {
  let captured;
  const handler = makeGetAlternatives({
    listApprovedRelationshipEdgesForAnchor: async (args) => { captured = args; return [sampleEdge({ relation_type: 'dupe' })]; },
    buildAnchorRefsFromProduct: ({ product_id }) => [product_id],
    isEnabled: () => true,
  });
  const res = await handler({ payload: { product_id: 'p1', relation: 'dupe' } });
  assert.deepEqual(captured.relationTypes, ['dupe']);
  assert.equal(res.signals.length, 1);
  assert.equal(res.signals[0].value.relation, 'dupe');
});

test('makeGetAlternatives: include_dupes adds dupe to default set', async () => {
  let captured;
  const handler = makeGetAlternatives({
    listApprovedRelationshipEdgesForAnchor: async (args) => { captured = args; return []; },
    buildAnchorRefsFromProduct: ({ product_id }) => [product_id],
    isEnabled: () => true,
  });
  await handler({ payload: { product_id: 'p1', include_dupes: true } });
  assert.ok(captured.relationTypes.includes('dupe'));
  assert.ok(captured.relationTypes.includes('competitive_alternative'));
});

test('makeGetAlternatives: no anchor → reason', async () => {
  const handler = makeGetAlternatives({
    listApprovedRelationshipEdgesForAnchor: async () => [],
    buildAnchorRefsFromProduct: () => [],
    isEnabled: () => true,
  });
  const res = await handler({ payload: {} });
  assert.equal(res.metadata.reason, 'no_anchor');
});

test('makeGetOffers: no fetchOffers → offers_source_unavailable (fail closed)', async () => {
  const res = await makeGetOffers({})({ payload: { product_id: 'p1' } });
  assert.equal(res.metadata.reason, 'offers_source_unavailable');
  assert.deepEqual(res.signals, []);
  assert.equal(res.best_offer, null);
});

test('makeGetOffers: maps fetched offers', async () => {
  const handler = makeGetOffers({ fetchOffers: async () => ({ offers: [sampleOffer({ price: 12 })], product_group_id: 'g1' }) });
  const res = await handler({ payload: { product_id: 'p1' } });
  assert.equal(res.signals.length, 1);
  assert.equal(res.best_offer.value.price, 12);
  assert.equal(res.metadata.product_group_id, 'g1');
});

test('mapOffersResolveResponse: maps offers[] + canonical_product_group_id', () => {
  const res = { offers: [sampleOffer({ merchant_id: 'm1' }), sampleOffer({ merchant_id: 'm2' })], mapping: { canonical_product_group_id: 'grp1' } };
  const out = mapOffersResolveResponse(res, 'fallback');
  assert.equal(out.offers.length, 2);
  assert.equal(out.product_group_id, 'grp1'); // mapping wins over fallback
});

test('mapOffersResolveResponse: missing offers → [] and fallback group id', () => {
  const out = mapOffersResolveResponse({}, 'fallback_grp');
  assert.deepEqual(out.offers, []);
  assert.equal(out.product_group_id, 'fallback_grp');
});

test('get_offers over a CROSS-MERCHANT offers.resolve response → best = lowest price', async () => {
  // Simulates the wired fetchOffers: offers.resolve returns offers across 2 merchants → mapOffersResolveResponse.
  const offersResolveResponse = {
    offers: [sampleOffer({ merchant_id: 'm1', price: 30 }), sampleOffer({ merchant_id: 'm2', price: 20 })],
    mapping: { canonical_product_group_id: 'grp1' },
  };
  const handler = makeGetOffers({ fetchOffers: async () => mapOffersResolveResponse(offersResolveResponse) });
  const res = await handler({ payload: { product_id: 'p1', merchant_id: 'm1' } });
  assert.equal(res.signals.length, 2); // cross-merchant
  assert.equal(res.best_offer.value.merchant_id, 'm2'); // lowest price
  assert.equal(res.metadata.product_group_id, 'grp1');
});

// ---------------------------------------------------------------------------------------------
// EXECUTION SPEC v0 — cart_prefilled.
//
// The card rail's handoff is only useful if the agent knows what it is handing off TO. The
// backend's redirect builder already decides whether `affiliate_url` resolves to a pre-filled
// cart or a bare PDP, but it stamped that into the signed token as `join_mode` and never
// returned it — so the agent holding the link could not tell. These pin the passthrough and,
// more importantly, that ABSENCE never reads as a promise.
// ---------------------------------------------------------------------------------------------

test('offer signal reports a pre-filled cart when the backend says so', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const sig = offerToSignal(
    { merchant_id: 'm1', price: 19, currency: 'USD', affiliate_url: 'https://api.pivota.cc/r?token=x',
      purchase_route: 'affiliate_outbound', cart_prefilled: true },
    { productId: 'sig_1' },
  );
  assert.equal(sig.value.cart_prefilled, true);
  assert.equal(sig.value.affiliate_url, 'https://api.pivota.cc/r?token=x');
});

test('an offer that does not say so is NOT promised as a cart', () => {
  // Nothing short of an explicit backend `true` may be read as a promise of a cart.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  for (const offer of [
    { merchant_id: 'm1' },                                   // absent
    { merchant_id: 'm1', cart_prefilled: false },            // explicit false
    { merchant_id: 'm1', cart_prefilled: 'true' },           // a string is not a promise
    { merchant_id: 'm1', cart_prefilled: 1 },                // nor is a truthy number
    { merchant_id: 'm1', cart_prefilled: null },
  ]) {
    const sig = offerToSignal(offer, { productId: 'sig_1' });
    assert.notEqual(sig.value.cart_prefilled, true,
      `must not promise a cart for ${JSON.stringify(offer.cart_prefilled)}`);
  }
});

test('"nobody said" is null, NOT false — false is its own claim about where the buyer lands', () => {
  // The mirror of the test above, and the reason this field is not a boolean. An agent reading
  // `false` will tell the buyer "this link goes to a product page, you'll have to pick the
  // variant yourself". That is a POSITIVE claim, and it is fabricated whenever the backend
  // simply never said — an older backend, a non-external offer, or the ordinary state before
  // the backend half ships. Only an explicit backend `false` earns that sentence.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');

  const said = offerToSignal({ merchant_id: 'm1', cart_prefilled: false }, { productId: 'sig_1' });
  assert.equal(said.value.cart_prefilled, false, 'an explicit backend false IS a claim: keep it');

  for (const offer of [
    { merchant_id: 'm1' },                                   // older backend / non-external
    { merchant_id: 'm1', cart_prefilled: null },
    { merchant_id: 'm1', cart_prefilled: undefined },
    { merchant_id: 'm1', cart_prefilled: 'false' },          // a string is not a claim either
    { merchant_id: 'm1', cart_prefilled: 0 },
  ]) {
    const sig = offerToSignal(offer, { productId: 'sig_1' });
    assert.equal(sig.value.cart_prefilled, null,
      `absence must stay unknown, not become a PDP claim, for ${JSON.stringify(offer.cart_prefilled)}`);
  }
});

// ---------------------------------------------------------------------------------------------
// EXECUTION SPEC v0 — the rest of the handoff contract.
//
// `cart_prefilled` answers "is there a cart". This answers "where exactly, with what in it, until
// when, and how is the click attributed". The backend composes every url in one function, so the
// gateway must PASS IT THROUGH rather than re-derive anything — but must also refuse to relay a
// value that is not the shape it claims to be, because every field here is a sentence an agent
// will say to a buyer.
// ---------------------------------------------------------------------------------------------

const FULL_SPEC = {
  merchant_domain: 'brand.com',
  pdp_url: 'https://brand.com/products/serum?utm_source=pivota&pvt_click_id=clk_abc',
  cart_url: 'https://brand.com/cart/40064041844877:1?attributes[pivota_click_id]=clk_abc',
  variant_id: '40064041844877',
  rail: 'shopify_cart',
  expires_at: '2026-09-01T00:00:00Z',
  // The live-verification half. Present in the fixture so the verbatim-passthrough assertion
  // below covers the COMPLETE published shape — a deep-equal that omits half the spec would go
  // green while those fields were being silently dropped.
  expected_item_total: 19.99,
  expected_currency: 'USD',
  expected_quantity: 1,
  expected_total_expires_at: '2026-08-26T03:10:00Z',
  tracking: {
    click_id: 'clk_abc',
    param: 'attributes[pivota_click_id]',
    join_mode: 'cart_permalink',
  },
};

test('the execution spec reaches the agent verbatim — the gateway re-derives nothing', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const sig = offerToSignal(
    { merchant_id: 'm1', execution_spec: FULL_SPEC },
    { productId: 'sig_1' },
  );
  assert.deepEqual(sig.value.execution_spec, FULL_SPEC);
});

test('an offer with no spec reports null, NOT an empty spec', () => {
  // `{}` reads as "a spec exists and it is blank". `null` reads as "nobody said" — the truth for an
  // older backend or a non-external offer. Same reasoning as cart_prefilled.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  for (const offer of [
    { merchant_id: 'm1' },
    { merchant_id: 'm1', execution_spec: null },
    { merchant_id: 'm1', execution_spec: 'not an object' },
    { merchant_id: 'm1', execution_spec: 42 },
    { merchant_id: 'm1', execution_spec: [FULL_SPEC] }, // an array is not a spec
  ]) {
    const sig = offerToSignal(offer, { productId: 'sig_1' });
    assert.equal(sig.value.execution_spec, null,
      `must be null for ${JSON.stringify(offer.execution_spec)}`);
  }
});

test('a malformed field degrades alone and never costs a good one', () => {
  // A bad `expires_at` must not take `cart_url` down with it. Whole-spec rejection would make one
  // sloppy field silently remove a working handoff.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const sig = offerToSignal(
    {
      merchant_id: 'm1',
      execution_spec: { ...FULL_SPEC, expires_at: 1756684800, merchant_domain: '   ' },
    },
    { productId: 'sig_1' },
  );
  const spec = sig.value.execution_spec;
  assert.equal(spec.expires_at, null, 'a numeric timestamp is not the ISO string we promised');
  assert.equal(spec.merchant_domain, null, 'whitespace is not a domain');
  assert.equal(spec.cart_url, FULL_SPEC.cart_url, 'and the good fields are untouched');
  assert.equal(spec.variant_id, FULL_SPEC.variant_id);
});

test('a withheld pdp_url stays null rather than being back-filled', () => {
  // The backend withholds `pdp_url` when its host is not the one the domain allowlist approved.
  // Null here means "we will not vouch for a product page", never "there isn't one" — and the
  // gateway must not helpfully substitute cart_url or affiliate_url for it.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const sig = offerToSignal(
    {
      merchant_id: 'm1',
      affiliate_url: 'https://api.pivota.cc/r?token=abc.def',
      execution_spec: { ...FULL_SPEC, pdp_url: null },
    },
    { productId: 'sig_1' },
  );
  const spec = sig.value.execution_spec;
  assert.equal(spec.pdp_url, null);
  assert.equal(spec.cart_url, FULL_SPEC.cart_url, 'the cart is unaffected');
});

test('tracking is always an object, so reading tracking.click_id can never throw', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  for (const tracking of [undefined, null, 'nope', 7, []]) {
    const sig = offerToSignal(
      { merchant_id: 'm1', execution_spec: { ...FULL_SPEC, tracking } },
      { productId: 'sig_1' },
    );
    const t = sig.value.execution_spec.tracking;
    assert.ok(t && typeof t === 'object' && !Array.isArray(t),
      `tracking must stay an object for ${JSON.stringify(tracking)}`);
    assert.equal(t.click_id, null);
    assert.equal(t.param, null);
    assert.equal(t.join_mode, null);
  }
});

test('tracking.param is relayed as sent — the carrier differs by join mode', () => {
  // A cart carries the join key as `attributes[pivota_click_id]`; a referral as a plain query
  // param. The gateway must not normalise these to one value: an agent uses `param` to FIND the
  // key in the url it was handed, and the wrong name means the key looks missing.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');

  const cart = offerToSignal(
    { merchant_id: 'm1', execution_spec: FULL_SPEC }, { productId: 'sig_1' },
  ).value.execution_spec;
  assert.equal(cart.tracking.param, 'attributes[pivota_click_id]');
  assert.ok(cart.cart_url.includes(`${cart.tracking.param}=${cart.tracking.click_id}`),
    'the named carrier must literally appear in the url it describes');

  const referral = offerToSignal(
    {
      merchant_id: 'm1',
      execution_spec: {
        ...FULL_SPEC,
        cart_url: null,
        rail: 'referral',
        tracking: { click_id: 'clk_abc', param: 'pvt_click_id', join_mode: 'referral_only' },
      },
    },
    { productId: 'sig_1' },
  ).value.execution_spec;
  assert.equal(referral.tracking.param, 'pvt_click_id');
  assert.ok(referral.pdp_url.includes(`${referral.tracking.param}=${referral.tracking.click_id}`));
});

test('an unknown rail from a newer backend is relayed, not nulled', () => {
  // `rail` is a label, not a promise about a url. Checking it against a hardcoded set would mean a
  // rail added on the backend silently disappears here — the allowlist-drops-the-new-value trap
  // this repo has paid for before. An agent can ignore a rail it does not recognise.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const sig = offerToSignal(
    { merchant_id: 'm1', execution_spec: { ...FULL_SPEC, rail: 'ucp_checkout' } },
    { productId: 'sig_1' },
  );
  assert.equal(sig.value.execution_spec.rail, 'ucp_checkout');
});

// ---------------------------------------------------------------------------------------------
// LIVE VERIFICATION — what the merchant said, just now.
//
// The backend asks the merchant's own storefront before a handoff. Without these keys an agent
// gets a spec that looks IDENTICAL whether we checked it a second ago or are reciting an index
// row that is, on the audit's measurement, wrong 31.1% of the time. Three separate facts because
// they fail separately, and absence is never a claim.
// ---------------------------------------------------------------------------------------------

const VERIFIED_OFFER = {
  merchant_id: 'm1',
  price: 19.99,
  currency: 'USD',
  stock_verified: true,
  merchant_price_verified: true,
  execution_spec: {
    merchant_domain: 'brand.com',
    cart_url: 'https://brand.com/cart/40064041844877:1',
    expected_item_total: 19.99,
    expected_currency: 'USD',
    expected_quantity: 1,
    expected_total_expires_at: '2026-08-26T03:10:00Z',
  },
};

test('a verified offer carries what the merchant said, and when it stops being true', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const v = offerToSignal(VERIFIED_OFFER, { productId: 'sig_1' }).value;

  assert.equal(v.stock_verified, true);
  assert.equal(v.merchant_price_verified, true);
  assert.equal(v.execution_spec.expected_item_total, 19.99);
  assert.equal(v.execution_spec.expected_currency, 'USD');
  assert.equal(v.execution_spec.expected_quantity, 1);
  assert.equal(v.execution_spec.expected_total_expires_at, '2026-08-26T03:10:00Z');
});

test('stock and price verify SEPARATELY — one can hold while the other does not', () => {
  // The storefront endpoint the backend reads carries an amount with NO currency code, so a
  // price is only verified once the shop's declared currency is known to match the offer's.
  // Stock is currency-free and holds regardless. Folding these into one flag is what published
  // a yen amount under a dollar label in an earlier cut.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const v = offerToSignal(
    { ...VERIFIED_OFFER, merchant_price_verified: false,
      execution_spec: { merchant_domain: 'brand.com' } },
    { productId: 'sig_1' },
  ).value;

  assert.equal(v.stock_verified, true, 'stock is currency-free and still established');
  assert.equal(v.merchant_price_verified, false);
  assert.equal(v.execution_spec.expected_item_total, null,
    'no total may be published for a price we could not verify');
});

test('an offer nobody checked reports null, NOT false', () => {
  // "We did not look" and "we looked and it failed" are different facts. An offer outside the
  // verified top-3, a non-external offer, or an older backend has no verdict at all — and
  // flattening that into `false` would make the measurement useless AND defame a fine merchant.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  for (const offer of [
    { merchant_id: 'm1' },
    { merchant_id: 'm1', stock_verified: null },
    { merchant_id: 'm1', stock_verified: 'true' },
    { merchant_id: 'm1', stock_verified: 1 },
  ]) {
    const v = offerToSignal(offer, { productId: 'sig_1' }).value;
    assert.equal(v.stock_verified, null,
      `absence must stay null for ${JSON.stringify(offer.stock_verified)}`);
    assert.equal(v.merchant_price_verified, null);
  }
});

test('an explicit false IS relayed — it is a real answer', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const v = offerToSignal(
    { merchant_id: 'm1', stock_verified: false, merchant_price_verified: false },
    { productId: 'sig_1' },
  ).value;
  assert.equal(v.stock_verified, false);
  assert.equal(v.merchant_price_verified, false);
});

test('a total is a NUMBER — a numeric-looking string is not money', () => {
  // It would sort and compare as text wherever an agent does arithmetic on it, which is worse
  // than not having it: "9.99" < "10.00" is false as a string.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  // A VALID CURRENCY IS SUPPLIED on purpose. The amount/currency atomicity rule nulls an amount
  // with no currency before `num()` is ever consulted, so without this these rows stopped
  // exercising the type check — and the mutant that made `num()` accept a numeric string survived.
  for (const bad of ['19.99', '', {}, [], true, NaN, Infinity]) {
    const v = offerToSignal(
      { merchant_id: 'm1', execution_spec: { expected_item_total: bad, expected_currency: 'USD' } },
      { productId: 'sig_1' },
    ).value;
    assert.equal(v.execution_spec.expected_item_total, null,
      `must not publish ${JSON.stringify(bad)} as a total`);
  }
});

test('rank_one_unverified surfaces only when the backend asserts it', () => {
  // The backend sets this when the WHOLE shortlist came back unverified, so rank 1 cannot be
  // presented as confidently checked. Absent means the ordinary case, not a denial.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  assert.equal(
    offerToSignal({ merchant_id: 'm1', rank_one_unverified: true }, { productId: 's' })
      .value.rank_one_unverified,
    true,
  );
  assert.equal(
    offerToSignal({ merchant_id: 'm1' }, { productId: 's' }).value.rank_one_unverified,
    null,
  );
});

test('the verification keys survive the shared sanitizer', () => {
  // Everything an agent sees passes through it, and it has previously eaten a cart url whose
  // variant id looked like a card number. A total and a boolean must come through untouched.
  const { sanitizeResult } = require('../safety-kernel/src/protocol/resultSanitizer.js');
  const out = sanitizeResult({ offers: [VERIFIED_OFFER] }).offers[0];
  assert.equal(out.stock_verified, true);
  assert.equal(out.merchant_price_verified, true);
  assert.equal(out.execution_spec.expected_item_total, 19.99);
  assert.equal(out.execution_spec.cart_url, VERIFIED_OFFER.execution_spec.cart_url);
});

test('rank_one_unverified needs an explicit true, not a truthy value', () => {
  // It is a warning that the top result was NOT confirmed. A stray string or a 1 arriving from
  // a future backend must not be able to raise it — a false alarm here tells an agent to distrust
  // a shortlist we actually checked.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  for (const truthy of ['true', 1, {}, []]) {
    const v = offerToSignal(
      { merchant_id: 'm1', rank_one_unverified: truthy }, { productId: 's' },
    ).value;
    assert.equal(v.rank_one_unverified, null,
      `must not raise the warning for ${JSON.stringify(truthy)}`);
  }
});

test('best_offer does not hand the agent an UNVERIFIED offer over a confirmed one', () => {
  // The tool now advertises live verification. Sorting on price alone made a cheaper offer we
  // could NOT confirm win `best_offer` over one the merchant had just confirmed — the headline
  // answer contradicting the feature. An agent reading only `best_offer` also never sees
  // `rank_one_unverified`, which rides on signals[0].
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'cheap_unchecked', price: 12.5, currency: 'USD', stock_verified: false },
      { merchant_id: 'confirmed', price: 14.99, currency: 'USD', stock_verified: true },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'confirmed');
});

test('an UNCHECKED offer is not penalised the way a FAILED check is', () => {
  // null means "we did not look" — no evidence against the merchant. Treating it like a failed
  // check would demote every offer outside the verified top-3 on the strength of our own budget.
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'cheap_unchecked', price: 12.5, currency: 'USD' },
      { merchant_id: 'pricier_confirmed', price: 14.99, currency: 'USD', stock_verified: true },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'pricier_confirmed', 'confirmed still wins');

  // The unchecked offer is the DEARER one here, deliberately: if the tiers were equal, price
  // would decide and pick the cheap failed offer. Only a real tier difference can produce this.
  const { best_offer: b2 } = offersToSignals(
    [
      { merchant_id: 'cheap_failed', price: 12.5, currency: 'USD', stock_verified: false },
      { merchant_id: 'pricier_unchecked', price: 14.99, currency: 'USD' },
    ],
    { productId: 'p' },
  );
  assert.equal(b2.value.merchant_id, 'pricier_unchecked',
    'an unchecked offer must outrank one whose check FAILED, even when dearer');
});

test('a verified offer carries a positive stock statement, not just a stale availability', () => {
  // The backend corrects `in_stock` and leaves `availability` alone. External-seed offers default
  // to availability "unknown", so dropping in_stock published `availability: "unknown"` next to
  // `stock_verified: true` — a confirmed item with nothing on it saying so.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const v = offerToSignal(
    { merchant_id: 'm1', availability: 'unknown', in_stock: true, stock_verified: true },
    { productId: 'p' },
  ).value;
  assert.equal(v.in_stock, true);
  assert.equal(v.stock_verified, true);
});

test('an amount and its currency move together, or neither moves', () => {
  // #2102/#2104 settled this for the sibling readers: an amount without its currency is not a
  // smaller truth, it is a different and wrong one. The description tells an agent to compare
  // `expected_item_total` against a merchant checkout total — with no unit, that is a guess.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');

  const orphanAmount = offerToSignal(
    { merchant_id: 'm1', execution_spec: { expected_item_total: 14.99 } }, { productId: 'p' },
  ).value.execution_spec;
  assert.equal(orphanAmount.expected_item_total, null, 'an amount with no currency is withheld');
  assert.equal(orphanAmount.expected_currency, null);

  const orphanCurrency = offerToSignal(
    { merchant_id: 'm1', execution_spec: { expected_currency: 'USD' } }, { productId: 'p' },
  ).value.execution_spec;
  assert.equal(orphanCurrency.expected_currency, null, 'a currency with no amount says nothing');

  const both = offerToSignal(
    { merchant_id: 'm1', execution_spec: { expected_item_total: 14.99, expected_currency: 'USD' } },
    { productId: 'p' },
  ).value.execution_spec;
  assert.equal(both.expected_item_total, 14.99);
  assert.equal(both.expected_currency, 'USD');
});

test('a blank or non-string currency is refused, not relayed', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  for (const bad of ['', '   ', 42, {}, null]) {
    const spec = offerToSignal(
      { merchant_id: 'm1', execution_spec: { expected_item_total: 14.99, expected_currency: bad } },
      { productId: 'p' },
    ).value.execution_spec;
    assert.equal(spec.expected_currency, null, `must refuse ${JSON.stringify(bad)}`);
    assert.equal(spec.expected_item_total, null, 'and withhold the amount with it');
  }
});

test('a blank expiry is refused — a promise with an unreadable shelf life is not a promise', () => {
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  for (const bad of ['', '   ', 12345, {}]) {
    const spec = offerToSignal(
      { merchant_id: 'm1', execution_spec: { expected_total_expires_at: bad } }, { productId: 'p' },
    ).value.execution_spec;
    assert.equal(spec.expected_total_expires_at, null, `must refuse ${JSON.stringify(bad)}`);
  }
});

test('stock_verified is its own fact and never inherits cart_prefilled', () => {
  // They answer different questions — "is it buyable" vs "where does the link land". Falling
  // through would report a merchant as stock-confirmed on the strength of a cart permalink we
  // built ourselves, without asking anyone.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const v = offerToSignal(
    { merchant_id: 'm1', cart_prefilled: true }, { productId: 'p' },
  ).value;
  assert.equal(v.cart_prefilled, true);
  assert.equal(v.stock_verified, null, 'a prefilled cart is not evidence about stock');
});

test('a zero total is a real number and survives', () => {
  // A 100%-off promo is a legitimate total. Rejecting 0 as falsy would silently withhold it.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const spec = offerToSignal(
    { merchant_id: 'm1', execution_spec: { expected_item_total: 0, expected_currency: 'USD' } },
    { productId: 'p' },
  ).value.execution_spec;
  assert.equal(spec.expected_item_total, 0);
});

test('the sanitizer preserves the PROJECTION, not just a raw backend offer', () => {
  // The earlier version sanitized VERIFIED_OFFER — the backend shape — so it proved the key names
  // survive canon() but nothing about the projection's output reaching the wire. Stripping the
  // booleans from the projection left it green.
  const { offerToSignal } = require('../src/agentSignals/offerToSignal');
  const { sanitizeResult } = require('../safety-kernel/src/protocol/resultSanitizer.js');
  const projected = offerToSignal(VERIFIED_OFFER, { productId: 'sig_1' });
  const out = sanitizeResult({ signals: [projected] }).signals[0].value;

  assert.equal(out.stock_verified, true);
  assert.equal(out.merchant_price_verified, true);
  assert.equal(out.execution_spec.expected_item_total, 19.99);
  assert.equal(out.execution_spec.expected_currency, 'USD');
  assert.equal(out.execution_spec.cart_url, VERIFIED_OFFER.execution_spec.cart_url);
});

test('best_offer is a seller that CAN sell, not the cheapest one that cannot (prod 2026-09-18)', () => {
  // get_offers on the Purito Oat-in Calming Gel Cream, three retailers, verification off.
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer, signals } = offersToSignals(
    [
      // Prod shape: every catalog-arm offer carries purchase_route 'affiliate_outbound'. Leaving it out
      // let a mutant that exempted EVERY routed offer (switching the fix off in prod) pass.
      { merchant_id: 'eyurs', price: 13, currency: 'USD', availability: 'out_of_stock', in_stock: false,
        purchase_route: 'affiliate_outbound' },
      { merchant_id: 'sokoglam', price: 19.5, currency: 'USD', availability: 'in_stock', in_stock: true,
        purchase_route: 'affiliate_outbound' },
      { merchant_id: 'ohlolly', price: 21, currency: 'USD', availability: 'out_of_stock', in_stock: false,
        purchase_route: 'affiliate_outbound' },
    ],
    { productId: 'ext:retailer:0465db3774ad9906d3d91664fcd3ab1a' },
  );
  assert.equal(best_offer.value.merchant_id, 'sokoglam');
  // signals keep the backend's order — only the headline pick is re-ranked here.
  assert.deepEqual(signals.map((s) => s.value.merchant_id), ['eyurs', 'sokoglam', 'ohlolly']);
});

test('either statement alone marks an offer unsellable: the flag, or the availability string', () => {
  // The seed and internal lanes ship `in_stock` with no `availability`; a sloppy feed value is
  // normalised the way the backend normalises it.
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const flagOnly = offersToSignals(
    [
      { merchant_id: 'cheap_flag_false', price: 10, currency: 'USD', in_stock: false },
      { merchant_id: 'dear', price: 20, currency: 'USD', in_stock: true },
    ],
    { productId: 'p' },
  );
  assert.equal(flagOnly.best_offer.value.merchant_id, 'dear');
  const stringOnly = offersToSignals(
    [
      { merchant_id: 'cheap_sold_out', price: 10, currency: 'USD', availability: ' SOLD_OUT ' },
      { merchant_id: 'dear', price: 20, currency: 'USD' },
    ],
    { productId: 'p' },
  );
  assert.equal(stringOnly.best_offer.value.merchant_id, 'dear');
});

test('unknown availability is NOT unsellable: it competes on price with in-stock offers', () => {
  // `unknown` is catalog_offers.availability's column default and the backend ships it as
  // in_stock: true. Demoting it would make best_offer disagree with the backend's offers[0].
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'dear_in_stock', price: 20, currency: 'USD', availability: 'in_stock', in_stock: true },
      { merchant_id: 'cheap_unknown', price: 10, currency: 'USD', availability: 'unknown', in_stock: true },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'cheap_unknown');
});

test('a RESTOCKED, verified offer wins even though its feed availability still says out_of_stock', () => {
  // The shape live verification actually produces: apply_verdicts stamps stock_verified: true and
  // corrects in_stock to true, but leaves the feed's stale `availability` untouched. The flag must win;
  // reading the string here would demote the one offer the merchant just confirmed.
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'restocked_verified', price: 13, currency: 'USD', stock_verified: true, in_stock: true,
        availability: 'out_of_stock', purchase_route: 'affiliate_outbound' },
      { merchant_id: 'unchecked_in_stock', price: 19.5, currency: 'USD', in_stock: true,
        availability: 'in_stock', purchase_route: 'affiliate_outbound' },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'restocked_verified');
});

test('every unavailable spelling counts when the flag is absent', () => {
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  for (const spelling of ['out_of_stock', 'outofstock', 'sold_out', 'soldout', 'unavailable']) {
    const { best_offer } = offersToSignals(
      [
        { merchant_id: 'cheap', price: 10, currency: 'USD', availability: spelling },
        { merchant_id: 'dear', price: 20, currency: 'USD' },
      ],
      { productId: 'p' },
    );
    assert.equal(best_offer.value.merchant_id, 'dear', `${spelling} must mark the offer unavailable`);
  }
});

test('a sold-out PRIMARY seller does not win best_offer over a sellable one', () => {
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'primary_sold_out', price: 10, currency: 'USD', is_primary: true, in_stock: false },
      { merchant_id: 'other', price: 20, currency: 'USD', in_stock: true },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'other');
});

test('a SOLD-OUT internal offer ranks behind an equal-fit sellable referral (no purchase-route exemption)', () => {
  // pivota-backend #2221: an internal offer's in_stock IS the eligibility gate's verdict now, so a false
  // flag is trustworthy. Cheaper, primary-less, same verification tier: only sellability separates them.
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'buy_here', price: 15, currency: 'USD', in_stock: false, purchase_route: 'internal_checkout' },
      { merchant_id: 'referral', price: 20, currency: 'USD', in_stock: true, purchase_route: 'affiliate_outbound' },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'referral');
});

test('control: a SELLABLE internal offer still wins on price over a pricier sellable referral', () => {
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'referral', price: 20, currency: 'USD', in_stock: true, purchase_route: 'affiliate_outbound' },
      { merchant_id: 'buy_here', price: 15, currency: 'USD', in_stock: true, purchase_route: 'internal_checkout' },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'buy_here');
});

test('ONE unavailable vocabulary: the JS pick and the SQL tier read the backend literal set', () => {
  const {
    OFFER_UNAVAILABLE_AVAILABILITIES,
    OFFER_AVAILABILITY_TIER_SQL,
    isUnavailableAvailabilityText,
  } = require('../src/services/offerAvailabilitySql');
  // pivota-backend services/offer_buyability.OFFER_UNAVAILABLE_AVAILABILITIES, verbatim.
  const BACKEND = ['out_of_stock', 'outofstock', 'sold_out', 'soldout', 'unavailable'];
  assert.deepEqual([...OFFER_UNAVAILABLE_AVAILABILITIES].sort(), [...BACKEND].sort());
  const sqlList = OFFER_AVAILABILITY_TIER_SQL.match(/IN\s*\(([^)]*)\)/)[1]
    .split(',').map((token) => token.trim().replace(/^'|'$/g, ''));
  assert.deepEqual(sqlList.sort(), [...BACKEND].sort());
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  for (const spelling of BACKEND) {
    assert.equal(isUnavailableAvailabilityText(`  ${spelling.toUpperCase()}\t`), true, spelling);
    // The JS best_offer pick uses the same list: a cheaper offer carrying only the string loses.
    const { best_offer } = offersToSignals(
      [
        { merchant_id: 'cheap', price: 1, currency: 'USD', availability: spelling },
        { merchant_id: 'sellable', price: 9, currency: 'USD', availability: 'in_stock' },
      ],
      { productId: 'p' },
    );
    assert.equal(best_offer.value.merchant_id, 'sellable', spelling);
  }
  // Unknown stays sellable, in both.
  for (const unknown of ['unknown', '', 'backorder', 'oos', null, undefined, 7]) {
    assert.equal(isUnavailableAvailabilityText(unknown), false, String(unknown));
  }
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'unknown_cheap', price: 1, currency: 'USD', availability: 'unknown' },
      { merchant_id: 'in_stock', price: 9, currency: 'USD', availability: 'in_stock' },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'unknown_cheap');
});

test('sellable outranks the verification tier: a FAILED check beats a sold-out unchecked offer', () => {
  // With live verification on: A's check failed (fetch error — no evidence about stock, feed says in
  // stock); B was never checked and its feed says sold out. Ranking verification above sellability
  // would pick B, a seller that cannot sell.
  const { offersToSignals } = require('../src/agentSignals/offerToSignal');
  const { best_offer } = offersToSignals(
    [
      { merchant_id: 'unchecked_sold_out', price: 10, currency: 'USD', in_stock: false,
        purchase_route: 'affiliate_outbound' },
      { merchant_id: 'check_failed_in_stock', price: 20, currency: 'USD', stock_verified: false,
        in_stock: true, purchase_route: 'affiliate_outbound' },
    ],
    { productId: 'p' },
  );
  assert.equal(best_offer.value.merchant_id, 'check_failed_in_stock');
});

// ---------------------------------------------------------------------------------------------
// THE BUYER MARKET A get_offers CALLER STATED (Peng 2026-10-09). get_offers resolves offers through the
// backend's offers.resolve, whose cart-minting gate (pivota-backend #2411) keys on `payload.market`; this
// read sent none, so every get_offers answer was referral-only even for a caller that knew its buyer's
// market. The market rides ONLY when stated, ISO-2 and priceable; the fetch is byte-identical otherwise.
// ---------------------------------------------------------------------------------------------

test('getOffersBuyerMarket: ISO-2 and priceable only, from `market` then `buyer_market`; never defaulted', () => {
  assert.equal(getOffersBuyerMarket({ market: 'sg' }), 'SG');
  assert.equal(getOffersBuyerMarket({ buyer_market: ' jp ' }), 'JP');
  assert.equal(getOffersBuyerMarket({ market: 'US', buyer_market: 'SG' }), 'US', '`market` wins when both are stated');
  for (const raw of ['USA', 'en-US', 'US,SG', 'ZZ', 'DE', '', null, undefined, 7, ['US'],
    // Unicode lookalikes upcase to ASCII codes ('uſ' -> US, 'ﬁ' -> FI): never a market.
    'uſ', 'ﬁ', 'ＵＳ', 'УС', 'ЅG', 'ıt', 'İT']) {
    assert.equal(getOffersBuyerMarket({ market: raw }), null, String(raw));
  }
  assert.equal(getOffersBuyerMarket({}), null);
  assert.equal(getOffersBuyerMarket(null), null);
});

test('makeGetOffers: a stated market reaches fetchOffers as `market`; absent or junk, the fetch args are byte-identical to today', async () => {
  const seen = [];
  const handler = makeGetOffers({ fetchOffers: async (args) => { seen.push(args); return { offers: [sampleOffer({ price: 12 })] }; } });
  await handler({ payload: { product_id: 'p1', merchant_id: 'm1', market: 'sg', limit: 5 } });
  assert.deepEqual(seen[0], { merchant_id: 'm1', product_id: 'p1', product_group_id: undefined, currency: undefined, limit: 5, market: 'SG' });
  const today = { merchant_id: 'm1', product_id: 'p1', product_group_id: undefined, currency: undefined, limit: 10 };
  await handler({ payload: { product_id: 'p1', merchant_id: 'm1' } });
  assert.deepEqual(seen[1], today);
  assert.equal(Object.prototype.hasOwnProperty.call(seen[1], 'market'), false, 'no market key at all when none is stated');
  // Blank names no market: today's fetch. A market SENT that is not a code is refused by name, no fetch.
  await handler({ payload: { product_id: 'p1', merchant_id: 'm1', market: '' } });
  assert.deepEqual(seen[seen.length - 1], today, 'blank');
  for (const junk of ['USA', 'en-US']) {
    const count = seen.length;
    const res = await handler({ payload: { product_id: 'p1', merchant_id: 'm1', market: junk } });
    assert.equal(seen.length, count, `no fetch for ${junk}`);
    assert.equal(res.metadata.reason, 'market_invalid', junk);
  }
  // A well-formed market nothing is priced in is a declaration, not junk: answered with no offers, no fetch.
  const before = seen.length;
  const zz = await handler({ payload: { product_id: 'p1', merchant_id: 'm1', market: 'ZZ' } });
  assert.equal(seen.length, before, 'no fetch for an unpriced market');
  assert.equal(zz.metadata.reason, 'market_not_priced');
  await handler({ payload: { product_id: 'p1', merchant_id: 'm1', buyer_market: 'JP' } });
  assert.equal(seen[seen.length - 1].market, 'JP');
});

test('STRUCTURAL: the wired fetchOffers forwards the stated market into the offers.resolve payload, and only then', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const start = src.indexOf('get_offers: makeGetOffers({');
  assert.ok(start > 0, 'the get_offers wiring moved');
  const end = src.indexOf('\n        }),', start);
  assert.ok(end > start, 'the end of the get_offers wiring moved');
  const block = src.slice(start, end);
  assert.match(block, /fetchOffers: async \(\{ merchant_id, product_id, product_group_id, limit, market, market_assumed, variant_id, include_live_verification, live_verifications, live_verifications_dry_run, gtin, product_url, partner_product, signal \}\)/);
  // variant_id is honoured only with GET_OFFERS_VARIANT_ID on (it needs pivota-backend #2622 live).
  assert.match(block, /variantIdEnabled: \/\^\(1\|true\|yes\|on\|enabled\)\$\/i\.test\(String\(process\.env\.GET_OFFERS_VARIANT_ID \|\| ''\)\.trim\(\)\),/);
  // A named variant rides as the product's sku_id, and only when named. (P5: a partner's brand / title /
  // variant_title ride in `product` too, only when makeGetOffers sends them; tests/get_offers_partner_input.)
  assert.match(block, /product: \{ product_id, merchant_id, \.\.\.\(variant_id \? \{ sku_id: variant_id \} : \{\}\), \.\.\.\(partner_product \|\| \{\}\) \}/);
  assert.match(block, /invokeCommerceKernelRawUpstream\('offers\.resolve', \{[\s\S]*?\.\.\.\(market \? \{ market \} : \{\}\),/);
  // Decision D-10: an ASSUMED market is marked so (pivota-backend `marketAssumed`), and only beside a market.
  assert.match(block, /\.\.\.\(market && market_assumed === true \? \{ marketAssumed: true \} : \{\}\),/);
});

// A MARKET SENT THAT IS NOT A COUNTRY CODE is refused by name, before any fetch, on every get_offers path. Read
// as absent, it fetched with no market: no currency rule ran and one answer mixed USD, SGD and GBP offers.
// Normalised as every door reads a market (buyerRegion.normalizeBuyerRegion: trimmed, upper-cased), so 'us ' is US.
test('makeGetOffers: a sent market that is not a supported country code is refused by name with no fetch; US, SG, GB keep their own currency', async () => {
  const offers = [sampleOffer({ merchant_id: 'mu', price: 12, currency: 'USD' }), sampleOffer({ merchant_id: 'ms', price: 16, currency: 'SGD' }),
    sampleOffer({ merchant_id: 'mg', price: 9, currency: 'GBP' })];
  const paths = {
    product_id: { product_id: 'p1' },
    merchant_and_product: { merchant_id: 'm1', product_id: 'p1' },
    // A product's signature, which get_offers reads as the product (#2600); a bare group id is refused before any market rule.
    product_group_id: { product_group_id: `sig_${'7a3c91e0'.repeat(4)}` },
  };
  for (const [path, ids] of Object.entries(paths)) {
    for (const [field, value] of [['market', 'USA'], ['market', 'en-US'], ['market', 123], ['market', ['US']], ['market', { code: 'US' }],
      ['market', 'U S'], ['market', true], ['buyer_market', 'USA']]) {
      const seen = [];
      const handler = makeGetOffers({ fetchOffers: async (args) => { seen.push(args); return { offers }; }, emptyReasonDoor: () => true });
      const res = await handler({ payload: { ...ids, [field]: value } });
      const label = `${path} ${field}=${JSON.stringify(value)}`;
      assert.equal(seen.length, 0, `no fetch: ${label}`);
      assert.equal(res.best_offer, null, label);
      assert.deepEqual(res.signals, [], label);
      assert.equal(res.metadata.offer_count, 0, label);
      assert.equal(res.metadata.reason, 'market_invalid', label);
      assert.equal(res.metadata.reason_retriable, false, label);
      assert.equal(res.metadata.market, null, `${label}: never echoed, never guessed`);
      assert.equal(res.metadata.market_currency, null, label);
      assert.equal(JSON.stringify(res).includes('USA'), false, `${label}: the sent value is not repeated`);
      // The group echo is #2600's (the normalised signature, or no id), never the raw argument.
      assert.equal(res.metadata.product_group_id, ids.product_group_id || null, label);
    }
    // A raw group argument is never echoed beside market_invalid: a padded upper-case signature is echoed normalised,
    // a non-string as no id.
    if (path === 'product_group_id') {
      const handler = makeGetOffers({ fetchOffers: async () => ({ offers }) });
      const padded = await handler({ payload: { product_group_id: ` ${ids.product_group_id.toUpperCase()} `, market: 'USA' } });
      assert.equal(padded.metadata.reason, 'market_invalid');
      assert.equal(padded.metadata.product_group_id, ids.product_group_id);
      const nonString = await handler({ payload: { product_group_id: 123, market: 'USA' } });
      assert.equal(nonString.metadata.reason, 'market_invalid');
      assert.equal(nonString.metadata.product_group_id, null);
    }
    // A well-formed code nothing is priced in keeps its own reason; no fetch either.
    for (const value of ['ZZ', 'DE']) {
      const seen = [];
      const handler = makeGetOffers({ fetchOffers: async (args) => { seen.push(args); return { offers }; } });
      const res = await handler({ payload: { ...ids, market: value } });
      assert.equal(seen.length, 0, `${path} ${value}`);
      assert.equal(res.metadata.reason, 'market_not_priced', `${path} ${value}`);
      assert.equal(res.metadata.market, value);
    }
    // Supported markets: each served in its own currency only. 'us ' and 'sg' are read as US and SG.
    for (const [value, currency] of [['US', 'USD'], ['us ', 'USD'], ['SG', 'SGD'], ['sg', 'SGD'], ['GB', 'GBP']]) {
      const seen = [];
      const handler = makeGetOffers({ fetchOffers: async (args) => { seen.push(args); return { offers }; } });
      const res = await handler({ payload: { ...ids, market: value } });
      assert.equal(seen.length, 1, `${path} ${value}`);
      assert.equal(seen[0].market, value.trim().toUpperCase());
      assert.deepEqual(res.signals.map((sig) => sig.value.currency), [currency], `${path} ${value}`);
      assert.equal(res.metadata.market_currency, currency);
      assert.equal('reason' in res.metadata, false);
    }
    // Names no market (absent, null, blank): today's answer, unchanged (the door assumes US before this, D-10).
    for (const raw of [undefined, null, '', '   ']) {
      const seen = [];
      const handler = makeGetOffers({ fetchOffers: async (args) => { seen.push(args); return { offers }; } });
      const res = await handler({ payload: { ...ids, ...(raw === undefined ? {} : { market: raw }) } });
      assert.equal(seen.length, 1, `${path} ${JSON.stringify(raw)}`);
      assert.equal('market' in seen[0], false, 'nothing is defaulted here');
      assert.equal(res.metadata.offer_count, 3);
    }
  }
});

test('D-10: makeGetOffers forwards market_assumed to the fetch only beside the market it assumed', async () => {
  const seen = [];
  const getOffers = makeGetOffers({ fetchOffers: async (args) => { seen.push(args); return { offers: [] }; } });
  await getOffers({ payload: { product_id: 'p1', market: 'US', market_assumed: true } });
  await getOffers({ payload: { product_id: 'p1', market: 'US' } });
  await getOffers({ payload: { product_id: 'p1', market_assumed: true } });
  assert.equal(seen[0].market_assumed, true);
  assert.equal('market_assumed' in seen[1], false, 'a declared market: the fetch is byte-identical');
  assert.equal('market_assumed' in seen[2], false, 'no market: nothing to have assumed');
});

// ---------------------------------------------------------------------------------------------
// A PRODUCT NAMED BY ITS SIGNATURE IN `product_group_id`. offers.resolve takes a product id only, so a call
// that named the product by `product_group_id` alone was answered with no offer for every product. Search
// and get_product hand out the product's signature in group-id fields; a signature there is looked up as the
// product id. Any other group-id value is refused by name and never fetched. Made-up ids throughout.
// ---------------------------------------------------------------------------------------------

const SIG_IN_GROUP_ARG = `sig_${'ab12cd34'.repeat(4)}`; // sig_ + 32 lowercase hex
const GROUP_ID_28 = `sig_${'ab12cd34'.repeat(3)}`; // sig_ + 24 hex: the identity group id, not a signature

function recordingGetOffers(offers, deps = {}) {
  const seen = [];
  const handler = makeGetOffers({
    ...deps,
    fetchOffers: async (args) => { seen.push(args); return { offers: offers.map((o) => ({ ...o })) }; },
  });
  return { handler, seen };
}

test('makeGetOffers: a signature in product_group_id (no product_id) is fetched as product_id', async () => {
  const { handler, seen } = recordingGetOffers([sampleOffer({ price: 12 })]);
  const res = await handler({ payload: { product_group_id: SIG_IN_GROUP_ARG, market: 'US', limit: 10 } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].product_id, SIG_IN_GROUP_ARG);
  assert.equal(seen[0].product_group_id, SIG_IN_GROUP_ARG, 'the group arg still rides as the fallback group echo');
  assert.equal(seen[0].market, 'US');
  assert.deepEqual(res.subject, { kind: 'product', id: SIG_IN_GROUP_ARG });
  assert.equal(res.metadata.offer_count, 1);
  assert.equal(res.metadata.product_group_id, SIG_IN_GROUP_ARG);
  assert.equal(res.best_offer.subject.id, `m1:${SIG_IN_GROUP_ARG}`, 'signals are keyed on the product looked up');
  assert.equal('reason' in res.metadata, false);
});

test('makeGetOffers: a group id that is not a signature is refused by name, with no fetch', async () => {
  // Cyrillic 'а' (U+0430) in place of the hex 'a': a lookalike, not a signature.
  for (const groupArg of [GROUP_ID_28, `pg_${'ab12cd34'.repeat(4)}`, `${SIG_IN_GROUP_ARG}0`, 'not-an-id',
    SIG_IN_GROUP_ARG.replace('a', '\u0430'), `sig_ ${'ab12cd34'.repeat(4)}`]) {
    const { handler, seen } = recordingGetOffers([sampleOffer({ price: 12 })]);
    const res = await handler({ payload: { product_group_id: groupArg, market: 'US' } });
    assert.equal(seen.length, 0, `no fetch for ${groupArg}`);
    assert.equal(res.best_offer, null);
    assert.deepEqual(res.signals, []);
    assert.deepEqual(res.subject, { kind: 'product', id: groupArg });
    assert.deepEqual(res.metadata, {
      offer_count: 0, product_group_id: groupArg, market: 'US', market_currency: 'USD',
      withheld_other_currency_count: 0, reason: 'product_group_id_not_product_id',
    }, groupArg);
  }
  // No market stated: no market keys, and still no default market.
  const { handler, seen } = recordingGetOffers([sampleOffer()]);
  const bare = await handler({ payload: { product_group_id: GROUP_ID_28 } });
  assert.equal(seen.length, 0);
  assert.deepEqual(bare.metadata, { offer_count: 0, product_group_id: GROUP_ID_28, reason: 'product_group_id_not_product_id' });
  // The reason door adds its retry flag, as on every other empty answer there.
  const onDoor = recordingGetOffers([sampleOffer()], { emptyReasonDoor: () => true });
  const doorRes = await onDoor.handler({ payload: { product_group_id: GROUP_ID_28, market: 'US' } });
  assert.equal(onDoor.seen.length, 0);
  assert.equal(doorRes.metadata.reason, 'product_group_id_not_product_id');
  assert.equal(doorRes.metadata.reason_retriable, false);
});

test('makeGetOffers: an upper-case or padded signature in product_group_id is the same product, forwarded normalised', async () => {
  const upper = SIG_IN_GROUP_ARG.toUpperCase();
  for (const groupArg of [upper, `sig_${'AB12cd34'.repeat(4)}`, ` ${SIG_IN_GROUP_ARG}`, `${SIG_IN_GROUP_ARG}\n`, `\t${upper} `]) {
    const { handler, seen } = recordingGetOffers([sampleOffer({ price: 12 })]);
    const res = await handler({ payload: { product_group_id: groupArg, market: 'US' } });
    assert.equal(seen.length, 1, JSON.stringify(groupArg));
    assert.equal(seen[0].product_id, SIG_IN_GROUP_ARG, 'the stored form: trimmed, lower-case');
    assert.equal(seen[0].product_group_id, SIG_IN_GROUP_ARG);
    assert.deepEqual(res.subject, { kind: 'product', id: SIG_IN_GROUP_ARG });
    assert.equal(res.metadata.product_group_id, SIG_IN_GROUP_ARG);
    assert.equal(res.metadata.offer_count, 1);
  }
});

test('makeGetOffers: a non-string product_group_id is refused by name; absent, null or blank keeps the old answer', async () => {
  for (const groupArg of [123, 0, false, true, [SIG_IN_GROUP_ARG], { id: SIG_IN_GROUP_ARG }]) {
    for (const productArgs of [{}, { product_id: '' }, { product_id: '  ' }]) {
      const { handler, seen } = recordingGetOffers([sampleOffer({ price: 12 })]);
      const res = await handler({ payload: { ...productArgs, product_group_id: groupArg, market: 'US' } });
      const label = JSON.stringify({ ...productArgs, groupArg });
      assert.equal(seen.length, 0, label);
      assert.deepEqual(res.subject, { kind: 'product', id: null }, label);
      assert.deepEqual(res.metadata, {
        offer_count: 0, product_group_id: null, market: 'US', market_currency: 'USD',
        withheld_other_currency_count: 0, reason: 'product_group_id_not_product_id',
      }, label);
    }
  }
  // Nothing named at all (no product_id, and product_group_id absent, null, '' or blank): today's fetch,
  // exactly as before this change (the backend answers it with no product reference).
  for (const groupArg of [undefined, null, '', '   ']) {
    const { handler, seen } = recordingGetOffers([]);
    const payload = { merchant_id: 'm1', ...(groupArg === undefined ? {} : { product_group_id: groupArg }) };
    const res = await handler({ payload });
    assert.equal(seen.length, 1, String(groupArg));
    assert.deepEqual(seen[0], { merchant_id: 'm1', product_id: undefined, product_group_id: groupArg, currency: undefined, limit: 10 });
    assert.equal('reason' in res.metadata, false, String(groupArg));
  }
});

test('makeGetOffers: product_id given beside product_group_id wins, whatever the group arg holds', async () => {
  for (const groupArg of [SIG_IN_GROUP_ARG, GROUP_ID_28, 'not-an-id']) {
    const { handler, seen } = recordingGetOffers([sampleOffer({ price: 12 })]);
    const res = await handler({ payload: { product_id: 'p1', product_group_id: groupArg, market: 'US' } });
    assert.equal(seen.length, 1, groupArg);
    assert.equal(seen[0].product_id, 'p1');
    assert.equal(seen[0].product_group_id, groupArg, 'passed along exactly as before');
    assert.deepEqual(res.subject, { kind: 'product', id: 'p1' });
    assert.equal(res.metadata.offer_count, 1);
    assert.equal('reason' in res.metadata, false);
  }
  // Neither given: exactly today's fetch (nothing invented, nothing refused here).
  const { handler, seen } = recordingGetOffers([]);
  await handler({ payload: { merchant_id: 'm1' } });
  assert.deepEqual(seen[0], { merchant_id: 'm1', product_id: undefined, product_group_id: undefined, currency: undefined, limit: 10 });
});

test('makeGetOffers: every market cell answers a signature in product_group_id exactly as the same id in product_id', async () => {
  // USD and SGD offers, so the market's currency filter has something to keep and something to withhold.
  const offers = [sampleOffer({ merchant_id: 'm1', price: 12, currency: 'USD' }), sampleOffer({ merchant_id: 'm2', price: 16, currency: 'SGD' })];
  const strip = (args) => { const { product_group_id: _g, ...rest } = args; return rest; };
  const stripAnswer = (res) => { const { product_group_id: _g, ...metadata } = res.metadata; return { ...res, metadata }; };
  for (const market of ['US', 'SG', 'GB', 'DE', undefined, 'ZZ']) {
    const byId = recordingGetOffers(offers);
    const byGroup = recordingGetOffers(offers);
    const marketArg = market === undefined ? {} : { market };
    const a = await byId.handler({ payload: { product_id: SIG_IN_GROUP_ARG, ...marketArg } });
    const b = await byGroup.handler({ payload: { product_group_id: SIG_IN_GROUP_ARG, ...marketArg } });
    assert.equal(byGroup.seen.length, byId.seen.length, `fetch count, market ${market}`);
    assert.deepEqual(byGroup.seen.map(strip), byId.seen.map(strip), `fetch args, market ${market}`);
    assert.deepEqual(stripAnswer(b), stripAnswer(a), `answer, market ${market}`);
    // Never defaulted: no market stated, none forwarded.
    if (market === undefined) assert.equal('market' in byGroup.seen[0], false);
    // What each cell actually answers (pinned, so parity cannot pass by both sides breaking alike).
    const expected = {
      US: { offer_count: 1, market_currency: 'USD', withheld_other_currency_count: 1 },
      SG: { offer_count: 1, market_currency: 'SGD', withheld_other_currency_count: 1 },
      GB: { offer_count: 0, market_currency: 'GBP', withheld_other_currency_count: 2, reason: 'no_offer_in_market_currency' },
      DE: { offer_count: 0, market_currency: null, reason: 'market_not_priced' },
      ZZ: { offer_count: 0, market_currency: null, reason: 'market_not_priced' },
    }[market] || { offer_count: 2 };
    for (const [key, value] of Object.entries(expected)) assert.equal(b.metadata[key], value, `${key}, market ${market}`);
    if (market === 'DE' || market === 'ZZ') assert.equal(byGroup.seen.length, 0, `no fetch for unpriced ${market}`);
  }
  // A well-formed market nothing is priced in is refused by name before any fetch, whichever field named the
  // product (and before the group-id refusal: the market's own reason stands).
  for (const productArgs of [{ product_group_id: SIG_IN_GROUP_ARG }, { product_group_id: GROUP_ID_28 }]) {
    const { handler, seen } = recordingGetOffers(offers);
    const zz = await handler({ payload: { ...productArgs, market: 'ZZ' } });
    assert.equal(seen.length, 0);
    assert.equal(zz.metadata.reason, 'market_not_priced');
    assert.equal(zz.metadata.market, 'ZZ');
  }
});

