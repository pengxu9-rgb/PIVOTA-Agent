'use strict';

// Read-only "intelligence" handlers injected into the canonical executor as `localReads`
// (see safety-kernel/src/protocol/canonicalExecutor.js). They project Pivota's relationship graph and
// cross-merchant offers into the agent-facing Signal envelope. Read-only: no money, no state change, no
// user identity required. App-layer deps (the relationship recall, the offers fetch, the enable flag) are
// INJECTED so the kernel/executor never imports app DB code and these factories stay unit-testable.

const { relationshipEdgesToSignals } = require('./relationshipEdgeToSignal');
const { offersToSignals, verifiedRetailerPdp } = require('./offerToSignal');
const { intelToSignal, addReviewedMerchantClaims } = require('./intelToSignal');
const { normalizeBuyerRegion, currencyForBuyerRegion } = require('../auroraBff/buyerRegion');
const liveVerification = require('../services/offerLiveVerification');
const { numericVariantId, productHandleFromUrl, normalizeProductHandle } = require('../services/ucpLiveOfferRead');
// Shared internal marker attached by getOffersLiveLane.serve for Founder Policy Option (a) rule-settled offers.
// Declared via Symbol.for so intelligenceReads stays decoupled from getOffersLiveLane's module graph.
const RULE_SETTLED_REQUIRES_LIVE_VERIFY = Symbol.for('pivota.liveLane.ruleSettledRequiresLiveVerify');
const isRuleSettledOffer = (offer) => Boolean(offer && typeof offer === 'object' && offer[RULE_SETTLED_REQUIRES_LIVE_VERIFY] === true);
// Recommendation price tiers (LIST_ROW_PRICE_AS_OF, PRICE_STALENESS_DEMOTE; both default off: nothing changes).
const listPriceTiers = require('../services/listPriceTiers');
const { decideEmptyReason, emptyReasonFromOffersResolve, EMPTY_REASONS } = require('./getOffersEmptyReason');
// "Names no market" is one rule for every door (decision D-10): absent, null or a blank string.
const { marketIsUnnamed } = require('../services/requestMarket');
// The partner door's own signature shape (trimmed, case-insensitive), so both doors read one id the same way.
const { isCatalogSignatureShape } = require('../services/partnerDoorOneProductId');
// P5: a partner names the product by gtin / product_url / product (GET_OFFERS_PARTNER_INPUT, default off).
const partnerInput = require('./getOffersPartnerInput');
const { inspectUrlVariant, hostOf: anchorHostOf } = require('../services/liveLane/getOffersAnchor');

// When a get_alternatives row's stored price was last READ, as the graph edge carries it: the candidate snapshot's
// price_checked_at (the graph build copies it from the source row's price read under
// RELGRAPH_CANDIDATE_PRICE_CHECKED_AT; productRelationshipGraphSources.candidatePriceCheckedAt) or price_as_of.
// NEVER price_evidence.observed_at: the build fills it from the row's updated_at / cached_at / created_at or the
// build time (scripts/build-product-relationship-graph.js), a write time, not a price read, so a 40-day-old
// price on a row written yesterday would pass for fresh. No read time: null (undated, which the staleness rule
// treats as stale).
function alternativeEdgePriceAsOf(edge) {
  const snap = edge && edge.candidate_snapshot && typeof edge.candidate_snapshot === 'object' ? edge.candidate_snapshot : {};
  for (const raw of [snap.price_checked_at, snap.price_as_of]) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

const DEFAULT_RELATIONS = Object.freeze(['competitive_alternative', 'niche_specialist', 'related_product']);

function nonEmpty(v) {
  return typeof v === 'string' && v.trim() !== '';
}

// A product's catalog signature passed as `product_group_id`, normalised as it is stored (`sig_` + 32
// lowercase hex, trimmed), or null. Read with the partner door's own shape (isCatalogSignatureShape: trimmed,
// case-insensitive), so an upper-case or padded signature is the same product. The 28-char identity group id
// (`sig_` + 24 hex) is NOT one.
function signatureInGroupArg(v) {
  return typeof v === 'string' && isCatalogSignatureShape(v) ? v.trim().toLowerCase() : null;
}

// `product_group_id` was sent with something in it: anything but absent, null or a blank string. Absent, null
// and blank keep today's answer (no product named at all); every other value names a group id.
function groupArgPresent(v) {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
}

// --- candidate snapshot hydration (the pure half of the injected hydrateCandidates) -----------------------
// The stored candidate_snapshot is a raw product spread frozen at edge-build time; two gaps are repaired at
// read time from the canonical catalog row the ref resolves to:
//   - title (the uncollapsed serving path stores none — titles are resolved at read time);
//   - the currency of an already-stored price amount (the snapshot writer never normalized a currency key,
//     and an amount must never reach an agent without its currency).
// A sig- or group-keyed ref can resolve to a DIFFERENT member listing than the one the amount was crawled
// from (the resolver collapses to the group's primary member), and members of one group can list in
// different currencies — so the currency is paired ONLY when the canonical row's own price amount equals
// the stored amount. No match → no fill: the projection then withholds the price, which is the honest
// outcome; a confidently wrong currency is the exact fabrication this repairs.
// The resolver I/O lives in the caller (server wiring); these stay pure and unit-testable.

// The currency keys relationshipEdgeToSignal reads — the predicate and the merge must mirror that full
// set, or a resolver currency can override a producer's own (e.g. a priceCurrency:'JPY' snapshot).
function snapshotHasOwnCurrency(snap) {
  return Boolean(snap.currency || snap.price_currency || snap.priceCurrency);
}

function candidateSnapshotNeedsHydration(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const needsTitle = !snap.title;
  const needsCurrency = snap.price != null && snap.price !== '' && !snapshotHasOwnCurrency(snap);
  return needsTitle || needsCurrency;
}

// Merge a resolved canonical entity into a stored candidate_snapshot, filling ONLY what the snapshot lacks.
// Returns the hydrated snapshot, or null when there is nothing to fill (caller keeps the edge as-is).
function hydrateCandidateSnapshotFromEntity(snapshot, entity) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const ent = entity && typeof entity === 'object' ? entity : null;
  if (!ent) return null;
  const title = !snap.title ? ent.title || ent.name || null : null;
  const displaySnap = ent.display_snapshot && typeof ent.display_snapshot === 'object' ? ent.display_snapshot : null;
  let currency = null;
  if (snap.price != null && snap.price !== '' && !snapshotHasOwnCurrency(snap) && displaySnap) {
    const storedAmt = Number(snap.price);
    const canonicalAmt = Number(displaySnap.price);
    // Same-listing guard (see header): only an amount match licenses the pairing.
    if (Number.isFinite(storedAmt) && Number.isFinite(canonicalAmt) && storedAmt === canonicalAmt) {
      currency = displaySnap.currency || null;
    }
  }
  if (!title && !currency) return null;
  return {
    ...snap,
    ...(title ? { title, brand: snap.brand || ent.brand || null } : {}),
    ...(currency ? { currency } : {}),
  };
}

// --- currency of a stored amount, from the listing's own offers ---------------------------------------------
// The builder stored bare amounts: prod 2026-09-27, all 4,964 serving edges with a candidate price had no
// currency key, and no edge's price_evidence had one. The catalog-row repair above cannot help seed rows —
// their product_payload carries no price; price and currency live on catalog_offers. So a stored amount is
// paired with the currency of the offers the SAME ref resolves to, and only when every offer whose price
// equals that amount agrees on ONE currency. No match, or two currencies, → no currency, and the projection
// withholds the amount. Never the market's currency: a SGD seed filed under the US partition is exactly the
// row a market default would mislabel.
function amountCents(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

function pairCurrencyFromOfferPrices(amount, offerPrices) {
  const cents = amountCents(amount);
  if (cents == null || !Array.isArray(offerPrices)) return null;
  const currencies = new Set();
  for (const offer of offerPrices) {
    if (!offer || typeof offer !== 'object') continue;
    const code = typeof offer.currency === 'string' ? offer.currency.trim().toUpperCase() : '';
    if (!/^[A-Z]{3}$/.test(code)) continue;
    const amounts = Array.isArray(offer.amounts) ? offer.amounts : [];
    if (amounts.some((a) => amountCents(a) === cents)) currencies.add(code);
  }
  return currencies.size === 1 ? [...currencies][0] : null;
}

function storedAmountWithoutCurrency(snapshot, amount) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  return amountCents(amount) != null && !snapshotHasOwnCurrency(snap);
}

// Fill `currency` on candidate_snapshot / anchor_snapshot where each holds (or, for the anchor, the
// comparison holds) an amount without one. Mutates the edges it was given, like hydrateCandidates.
// Returns { needed, filled } for metadata.
async function fillStoredAmountCurrencies(edges, resolveOfferPrices) {
  const needs = [];
  for (const e of Array.isArray(edges) ? edges : []) {
    if (!e || typeof e !== 'object') continue;
    const cand = e.candidate_snapshot;
    if (e.candidate_product_ref && storedAmountWithoutCurrency(cand, cand && cand.price)) {
      needs.push({ edge: e, key: 'candidate_snapshot', ref: e.candidate_product_ref, amount: cand.price });
    }
    // The comparison's anchor amount is the one an agent sees; the anchor snapshot is where the mapper
    // reads its currency.
    const anchorAmount = e.price_evidence && typeof e.price_evidence === 'object' ? e.price_evidence.anchor_price_amount : null;
    if (e.anchor_ref && storedAmountWithoutCurrency(e.anchor_snapshot, anchorAmount)) {
      needs.push({ edge: e, key: 'anchor_snapshot', ref: e.anchor_ref, amount: anchorAmount });
    }
  }
  if (!needs.length) return { needed: 0, filled: 0 };
  const refs = [...new Set(needs.map((n) => String(n.ref).trim().toLowerCase()))];
  const byRef = await resolveOfferPrices(refs);
  if (!byRef || typeof byRef.get !== 'function') return { needed: needs.length, filled: 0 };
  let filled = 0;
  for (const n of needs) {
    const currency = pairCurrencyFromOfferPrices(n.amount, byRef.get(String(n.ref).trim().toLowerCase()));
    if (!currency) continue;
    const snap = n.edge[n.key] && typeof n.edge[n.key] === 'object' ? n.edge[n.key] : {};
    n.edge[n.key] = { ...snap, currency };
    filled += 1;
  }
  return { needed: needs.length, filled };
}

// --- product_ref → anchor identity -------------------------------------------------------------------------
// The graph stores anchors as `product:<id>` (sig_…, ext_…, pg_…, a source id), `url:<url>` or
// `text:<brand>:<name>`. An agent holds the forms search_catalog / get_product hand out: a bare
// `pivota_signature_id` (sig_…), a `product_id`, a `pivota_canonical_url`
// (https://agent.pivota.cc/products/<id>) — or a `product:sig_…` ref from a previous get_alternatives. Only
// the three graph namespaces are read as prefixes: `retailer:…` / `ulta:…` are ids whose colon is part of
// the id. Anything naming a product id takes the SAME path as `product_id` (identity hydration + every ref
// form), so the two arguments can never disagree about which edges a product has.
const PIVOTA_PRODUCT_URL = /^https?:\/\/(?:[a-z0-9-]+\.)*pivota\.cc\/products\/([^/?#]+)/i;

function parseProductRefArg(value) {
  const ref = nonEmpty(value) ? value.trim() : '';
  if (!ref) return { productId: null, refs: [] };
  if (/^https?:\/\//i.test(ref)) {
    const m = PIVOTA_PRODUCT_URL.exec(ref);
    if (!m) return { productId: null, refs: [`url:${ref}`] };
    let id = m[1];
    try {
      id = decodeURIComponent(id);
    } catch {
      /* keep the raw segment */
    }
    return { productId: id, refs: [] };
  }
  const ns = /^(product|url|text):(.+)$/i.exec(ref);
  if (ns && ns[1].toLowerCase() === 'product') return { productId: ns[2].trim(), refs: [ref] };
  if (ns) return { productId: null, refs: [ref] };
  return { productId: ref, refs: [] };
}

function uniqueRefs(refs) {
  const seen = new Set();
  const out = [];
  for (const r of refs) {
    if (!nonEmpty(r)) continue;
    const k = r.trim().toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r.trim());
  }
  return out;
}

/**
 * get_alternatives — project relationship-graph edges → alternative/related Signals.
 * @param {{
 *   listApprovedRelationshipEdgesForAnchor: Function,  // src/auroraBff/productRelationshipGraph
 *   buildAnchorRefsFromProduct?: Function,
 *   isEnabled?: () => boolean,                          // agent-surface flag gate (fail-closed if absent)
 *   defaultMarket?: string,
 * }} deps
 */
function makeGetAlternatives(deps = {}) {
  const {
    listApprovedRelationshipEdgesForAnchor,
    buildAnchorRefsFromProduct,
    isEnabled,
    defaultMarket = 'US',
    // Optional async (anchorProduct) => hydratedAnchorProduct. Resolves the queried product to its full
    // identity set (sig + grouped source ids) so the graph's sig-keyed AND source-keyed edges both match.
    // Flag-gated + fail-open in the injected impl; absence/throw => today's thin refs (no regression).
    hydrateAnchorProduct,
    // Optional async (edges) => void. Fills candidate_snapshot.title/brand for edges that lack them — the
    // stored candidate_snapshot has NO title in prod (titles are resolved at read-time), so without this
    // get_alternatives returns brand-only, title-less candidates. Fail-open in the injected impl.
    hydrateCandidates,
    // Optional async (lowercased refs[]) => Map<ref, Array<{currency, amounts[]}>>: the offers each ref
    // resolves to. Pairs a stored bare amount with its listing's currency (fillStoredAmountCurrencies).
    // Fail-open: absence/throw leaves the amounts currency-less, and the projection then withholds them.
    resolveOfferPrices,
    // Optional (market) => currency|null: the one currency a price may be served in for that market.
    // Absent = no market check; null = the market cannot be priced, so no price is served.
    servingCurrencyForMarket,
  } = deps;
  if (typeof listApprovedRelationshipEdgesForAnchor !== 'function') {
    throw new Error('makeGetAlternatives requires listApprovedRelationshipEdgesForAnchor');
  }

  async function anchorRefsForProductId(productId, merchantId) {
    if (typeof buildAnchorRefsFromProduct !== 'function') return [productId];
    let anchorProduct = { product_id: productId, merchant_id: merchantId };
    if (typeof hydrateAnchorProduct === 'function') {
      try {
        anchorProduct = (await hydrateAnchorProduct(anchorProduct)) || anchorProduct;
      } catch {
        /* fail-open: keep thin refs so source-keyed (ext_) edges still match */
      }
    }
    const refs = buildAnchorRefsFromProduct(anchorProduct);
    return Array.isArray(refs) ? refs : [];
  }

  return async function getAlternatives(params = {}) {
    const p = (params && params.payload) || params || {};
    const anchorId = nonEmpty(p.product_ref) ? p.product_ref : nonEmpty(p.product_id) ? p.product_id : null;
    const subject = { kind: 'product', id: anchorId };

    // Fail closed unless the agent surface is explicitly enabled.
    if (typeof isEnabled === 'function' && !isEnabled()) {
      return { subject, signals: [], metadata: { reason: 'disabled' } };
    }

    // Anchor refs: every graph-namespaced ref product_ref names verbatim, plus the full ref set of each
    // product id named (product_id, and the id inside product_ref) — see parseProductRefArg.
    const fromRef = parseProductRefArg(p.product_ref);
    const productIds = uniqueRefs([nonEmpty(p.product_id) ? p.product_id : null, fromRef.productId]);
    let anchorRefs = fromRef.refs.slice();
    for (const productId of productIds) {
      anchorRefs = anchorRefs.concat(await anchorRefsForProductId(productId, p.merchant_id));
    }
    anchorRefs = uniqueRefs(anchorRefs);
    if (anchorRefs.length === 0) {
      return { subject, signals: [], metadata: { reason: 'no_anchor' } };
    }

    // Dupe intent-gate: dupes are returned ONLY when explicitly requested (a cheaper similar product is
    // exactly what a value-seeking shopper wants, but never a silent default).
    const includeDupes = p.include_dupes === true || p.relation === 'dupe';
    let relationTypes;
    if (nonEmpty(p.relation)) relationTypes = [p.relation];
    else relationTypes = includeDupes ? DEFAULT_RELATIONS.concat('dupe') : DEFAULT_RELATIONS.slice();

    const market = nonEmpty(p.market) ? p.market : defaultMarket;
    const limit = Number.isInteger(p.limit) ? p.limit : 20;

    const edges = await listApprovedRelationshipEdgesForAnchor({
      anchorType: 'product',
      anchorRefs,
      market,
      relationTypes,
      limit: Math.max(limit * 3, 60), // overfetch so post-filters (grade/price-ratio) still fill `limit`
    });

    // Fill candidate titles when the stored snapshot lacks them (uncollapsed serving path) so agents get a
    // named alternative, not a bare brand. Fail-open: any resolver hiccup keeps the edges as-is.
    if (typeof hydrateCandidates === 'function' && Array.isArray(edges) && edges.length) {
      try {
        await hydrateCandidates(edges);
      } catch {
        /* keep raw edges — never fail the read over a title hydration miss */
      }
    }

    // Pair each stored bare amount with its listing's offer currency. Fail-open: a miss leaves the amount
    // currency-less and the projection withholds it.
    let currencyFill = null;
    if (typeof resolveOfferPrices === 'function' && Array.isArray(edges) && edges.length) {
      try {
        currencyFill = await fillStoredAmountCurrencies(edges, resolveOfferPrices);
      } catch {
        currencyFill = { error: true };
      }
    }

    const servingCurrency =
      typeof servingCurrencyForMarket === 'function' ? servingCurrencyForMarket(market) || null : undefined;
    let signals = relationshipEdgesToSignals(edges, {
      anchorId,
      maxPriceRatio: typeof p.max_price_ratio === 'number' ? p.max_price_ratio : null,
      includeDupes,
      limit,
      servingCurrency,
    });
    // THE LIST PRICE TIERS (services/listPriceTiers.js). There is no live or cached price on this path (an edge
    // names no merchant host + variant, so PRICE_CACHE_MODE=read has nothing to key): every row is `stored`. An
    // equal-or-cheaper ask (max_price_ratio) or a dupe ask guards its answer against a stale price.
    if (listPriceTiers.listPriceTiersActive() && signals.length) {
      try {
        const asOfByRef = new Map();
        for (const e of Array.isArray(edges) ? edges : []) {
          const ref = e && e.candidate_product_ref;
          if (ref && !asOfByRef.has(ref)) asOfByRef.set(ref, alternativeEdgePriceAsOf(e));
        }
        signals = listPriceTiers.applyListPriceTiers(signals, {
          surface: 'get_alternatives',
          node: (sig) => sig && sig.value && sig.value.related,
          withNode: (sig, related) => ({ ...sig, value: { ...sig.value, related } }),
          hint: (sig) => ({ as_of: asOfByRef.get(sig && sig.value && sig.value.related && sig.value.related.ref) || null }),
          answerGuard: typeof p.max_price_ratio === 'number' || includeDupes,
          // A door whose projection drops the label (the public tier) is labelled, never reordered.
          reorder: typeof deps.reorderAllowed === 'function' ? deps.reorderAllowed() !== false : true,
          log: typeof deps.log === 'function' ? deps.log : undefined,
        }).rows;
      } catch {
        /* the tiers never cost the answer */
      }
    }
    return {
      subject,
      signals,
      metadata: {
        relation_types: relationTypes,
        anchor_ref_count: anchorRefs.length,
        edge_count: Array.isArray(edges) ? edges.length : 0,
        ...(servingCurrency !== undefined ? { serving_currency: servingCurrency } : {}),
        ...(currencyFill ? { price_currency_fill: currencyFill } : {}),
      },
    };
  };
}

/**
 * get_offers — project cross-merchant offers → offer Signals.
 * @param {{ fetchOffers?: (args:object) => Promise<{offers:Array, product_group_id?:string}> }} deps
 *   fetchOffers is the backend offers source (agent_pdp_view.offers). If absent, the tool fails closed
 *   with `offers_source_unavailable` (no fabricated competition) until the backend op is wired.
 */
/**
 * THE MARKET A get_offers CALLER DECLARED, whether or not anything is priced for it: the ISO-2 code,
 * or null when the caller declared none or sent something that is not a market at all ('USA', 'en-US',
 * a list). A well-formed code is a declaration; makeGetOffers refuses a sent value that is not one
 * (`market_invalid`), so this null never reaches a fetch for it.
 */
function getOffersDeclaredMarket(p) {
  return normalizeBuyerRegion(getOffersRawMarket(p)) || null;
}

/** The market field a get_offers caller sent, as sent: `market`, else `buyer_market`. */
function getOffersRawMarket(p) {
  return p && typeof p === 'object' ? (p.market !== undefined ? p.market : p.buyer_market) : null;
}

/**
 * THE BUYER MARKET A get_offers CALLER STATED, or null. ISO-2 and priceable only (the repo's one
 * normaliser, ADR-024): a locale, a list, a three-letter code or a well-formed code nothing is priced
 * for is never forwarded (makeGetOffers answers the last with no offers). Never defaulted: get_offers resolves offers through the backend's
 * `offers.resolve`, whose cart-minting gate (pivota-backend #2411) keys on `payload.market`, and a
 * caller that states none gets the referral-only answer it always got.
 */
function getOffersBuyerMarket(p) {
  const region = getOffersDeclaredMarket(p);
  return region && currencyForBuyerRegion(region) ? region : null;
}

/**
 * THE OFFERS A DECLARED BUYER MARKET MAY BE SHOWN (ADR-026): only those priced in that market's
 * currency. The backend's offers.resolve does not filter on `payload.market` — it keys only its
 * cart-minting gate on it — so before this a market=US caller was handed a GBP seed's offer, and a KRW
 * one, each as `buyer_safe`. The offer's OWN currency is compared against the market's; a market is
 * never inferred from the currency. An offer with no currency cannot be shown to be in the market's
 * currency, and is withheld with the others.
 *
 * `marketCurrency` comes from `currencyForBuyerRegion`, the gateway's one market -> currency map
 * (ADR-024; equal to the registry's pricing-region currencies, and the function the generated
 * registry projection replaces under ADR-026 P1).
 */
function offersInMarketCurrency(offers, marketCurrency) {
  const kept = [];
  let withheld = 0;
  for (const offer of offers) {
    const currency = offer && typeof offer.currency === 'string' ? offer.currency.trim().toUpperCase() : '';
    if (currency && currency === marketCurrency) kept.push(offer);
    else withheld += 1;
  }
  return { kept, withheld };
}

/**
 * Does this offer sell exactly variant `vid`? What the offer would BUY decides: the variant its cart is built
 * for (execution_spec.variant_id, else the cart permalink's own /cart/<id>:<qty>). With no cart, the
 * backend's `source.variant_match: 'exact'` statement, or every internal checkout item naming it.
 * `source.variant_id` alone never counts: the seed lane's fallback offer for an unmatched sku_id copies the
 * requested id there while selling no particular variant.
 */
// A cart that names no single variant we can read (several lines, a token cart, an add-to-cart form) is
// still a cart: it decides, and it is not the named variant.
const UNREADABLE_CART = '\u0000unreadable-cart';

function offerCartVariant(offer) {
  const spec = (offer && offer.execution_spec) || {};
  // An empty ID leaves the single-line permalink authoritative. Never coerce an array or an unsafe number.
  if (spec.variant_id != null && typeof spec.variant_id !== 'string' && !Number.isSafeInteger(spec.variant_id)) return UNREADABLE_CART;
  const named = spec.variant_id != null ? String(spec.variant_id).trim() : '';
  const raw = String(spec.cart_url || '').trim();
  if (named) {
    // BOTH SAY WHICH VARIANT: they must agree, or the offer names no readable cart (a cart on B beside
    // `variant_id: A` would otherwise match a request for A; controller review of #2453).
    if (!raw) return named;
    const inCart = cartUrlVariant(raw);
    return inCart !== UNREADABLE_CART && sameVariant(inCart, named) ? named : UNREADABLE_CART;
  }
  if (!raw) return '';
  return cartUrlVariant(raw);
}

/** The variant a one-line cart permalink (`/cart/<id>:<qty>`) carries, or UNREADABLE_CART. */
function cartUrlVariant(raw) {
  let path = '';
  try {
    path = new URL(raw).pathname;
  } catch {
    return UNREADABLE_CART;
  }
  const m = path.match(/^\/cart\/(\d{1,20}):\d+\/?$/); // exactly ONE line: /cart/<id>:<qty>
  return m ? m[1] : UNREADABLE_CART;
}

/**
 * One variant, however it is spelled: the same string, or the same Shopify variant number through a gid, bare
 * digits or a URL-shaped id (`/products/x?variant=N#offer`, the JSON-LD offer @id stored entries carry; the
 * backend's `source.variant_id` is often that form while an agent names the bare number).
 */
function sameVariant(a, b) {
  if ([a, b].some(v => typeof v !== 'string' && !Number.isSafeInteger(v))) return false;
  const x = String(a == null ? '' : a).trim();
  const y = String(b == null ? '' : b).trim();
  if (!x || !y) return false;
  if (x === y) return true;
  const nx = numericVariantId(x);
  return Boolean(nx) && nx === numericVariantId(y);
}

function offerIsVariant(offer, vid) {
  if (!offer || typeof offer !== 'object') return false;
  const cart = offerCartVariant(offer);
  // A cart must match, even if the source claims a match. An attached seed can build its
  // cart from the operator's attached variant whatever shade was asked for, while the backend still calls
  // the offer an `exact` match -- so a different cart is never this variant (review round 4 of #2438).
  if (cart) return cart !== UNREADABLE_CART && sameVariant(cart, vid);
  // No cart (sold out, a non-Shopify store, a referral-only downgrade): the backend's own statement that
  // the offer IS the named variant, `source.variant_match: 'exact'` (pivota-backend #2622). Its fallback
  // offer for an unmatched sku_id says 'fallback' and is withheld (review round 3 of #2438).
  if (offer.source && offer.source.variant_match === 'exact' && sameVariant(offer.source.variant_id, vid)) return true;
  const items = Array.isArray(offer.internal_checkout_items) ? offer.internal_checkout_items : [];
  return items.length > 0 && items.every((it) => it && sameVariant(it.variant_id, vid));
}

// Compare the buyer's original listing, not the resolver's echo. Tracking
// parameters and fragments do not identify a page. Selectors are checked separately.
function agreesWithListing(offer, requestedUrl, sku, ids) {
  if (!requestedUrl) return true;
  const source = offer.source || {};
  const spec = offer.execution_spec || {};
  const host = anchorHostOf(requestedUrl);
  if (!host) return false;
  const hosts = [offer.merchant_domain, offer.domain, source.domain, source.merchant_domain, spec.merchant_domain, spec.cart_url,
    offer.requires_live_verification?.host, offer.requires_live_verification?.merchant_domain,
    offer.live_read?.host, offer.live_verification?.host];
  if (hosts.some(value => value != null && anchorHostOf(value) !== host)) return false;
  const path = u => u.pathname.replace(/\/$/, '');
  try {
    const requested = new URL(requestedUrl);
    const pages = [offer.url, offer.product_url, offer.canonical_url, offer.destination_url,
      source.product_url, source.canonical_url, source.destination_url, spec.pdp_url];
    // JSON-LD @ids may repeat the option as a full URL. Numeric equivalence
    // alone loses the seller, path and any contradictory second selector.
    for (const value of ids) {
      if (typeof value !== 'string' || !value.includes('?')) continue;
      const pin = inspectUrlVariant(value);
      if (pin.invalid || !pin.variantId || !sameVariant(pin.variantId, sku)) return false;
      pages.push(value.startsWith('/') ? new URL(value, requested).href : value);
    }
    for (const value of pages) {
      if (value == null) continue;
      if (typeof value !== 'string' || !partnerInput.productUrlAcceptable(value)) return false;
      const page = new URL(value);
      if (anchorHostOf(value) !== host || page.port !== requested.port || path(page) !== path(requested)) return false;
    }
    return true;
  } catch { return false; }
}

// Explicit IDs, product URL pins and GTIN-resolved SKUs constrain every stage of the response.
// An exact cart alone cannot override contradictory price, stock, checkout or verification evidence.
function exactSkuOffer(offer, sku, explicit, requestedUrl) {
  if (!offerIsVariant(offer, sku)) return null;
  const source = offer.source || {};
  const items = offer.internal_checkout_items;
  if (items != null && (!Array.isArray(items) || items.some((item) => !item || !sameVariant(item.variant_id, sku)))) return null;
  const ids = [
    source.variant_id, source.live_lookup_variant_id, source.lookup_variant_id, source.shopify_variant_id,
    offer.execution_spec?.lookup_variant_id,
    offer.live_lookup_variant_id, offer.variant_id, offer.shopify_variant_id, offer.requires_live_verification?.lookup_variant_id,
    offer.live_read?.variant_id, offer.live_verification?.variant_id,
  ];
  if (source.variant_match != null && source.variant_match !== 'exact') {
    // Fallback alone proves nothing. Preserve the explicit-ID permalink contract only with a
    // matching single-line cart and source ID. A copied variant ID by itself cannot qualify.
    const permalink = explicit && sameVariant(source.variant_id, sku)
      && sameVariant(cartUrlVariant(offer.execution_spec?.cart_url), sku);
    const internal = items?.length && !offerCartVariant(offer) && ids.every((id) => id == null);
    if (source.variant_match !== 'fallback' || (!permalink && !internal)) return null;
  }
  if (ids.some((id) => id != null && !sameVariant(id, sku))) return null;
  if (offer.live_read?.status === 'verified' && !offer.live_read.variant_id) return null;
  const spec = offer.execution_spec || {};
  const variants = Array.isArray(offer.variants)
    ? offer.variants.filter(v => v && sameVariant(v.variant_id, sku)) : null;
  if (requestedUrl && !agreesWithListing(offer, requestedUrl, sku, [
    ...ids, sku, spec.variant_id, source.retailer_variant_id,
    ...(items || []).map(item => item.variant_id),
    ...(variants || []).map(v => v.variant_id),
  ])) return null;
  // The exact affiliate referral maps a canonical selection to a seller-local URL.
  // Only the mapped destination may use that selector. Never translate a buyer URL
  // or barcode, a cart, or the price/stock evidence through this mapping.
  const mappedPdp = explicit && sameVariant(source.variant_id, sku)
    && !offer.execution_spec && !items?.length && verifiedRetailerPdp(offer);
  if (!mappedPdp && source.retailer_variant_id != null && !sameVariant(source.retailer_variant_id, sku)) return null;
  for (const url of [offer.url, offer.product_url, offer.affiliate_url, offer.canonical_url, offer.destination_url,
    source.product_url, source.canonical_url, source.destination_url, spec.pdp_url, spec.cart_url]) {
    if (mappedPdp && url === mappedPdp) continue;
    if (url != null && (typeof url !== 'string' || url.length > 4096)) return null;
    const pin = inspectUrlVariant(url);
    if (pin.invalid || (pin.variantId && !sameVariant(pin.variantId, sku))) return null;
  }
  // Never read, cache or project the sibling options and their prices along with the selected SKU.
  if (!Array.isArray(offer.variants)) return offer;
  return { ...offer, variants, variant_count: variants.length };
}

function makeGetOffers(deps = {}) {
  // `readOffersLive` (optional): the merchant's own live read of the offers this answer returns, for a
  // DECLARED market (services/ucpLiveOfferRead). Absent, or answering nothing, the answer is unchanged.
  // `variantIdEnabled`: honour `variant_id` (GET_OFFERS_VARIANT_ID; needs pivota-backend #2622 live). Off,
  // the argument is ignored entirely: not forwarded, not filtered on.
  const { fetchOffers, readOffersLive, variantIdEnabled = false } = deps;
  // `resolveProductAnchor` (optional, async ({ productId, variantId }) => catalogRef|null): resolves canonical
  // local product identity (title/brand/gtin/canonical_url) when `offers.resolve` returns zero local offers,
  // decoupling product identity from cached commercial offers on the main get_offers route.
  const resolveProductAnchor = typeof deps.resolveProductAnchor === 'function' ? deps.resolveProductAnchor : null;
  // `liveVerificationOptIn` (optional, () => boolean): ask offers.resolve for FRESHNESS-GATED seed offers,
  // flagged `requires_live_verification` (pivota-backend #2629) -- true only while the live read
  // ENFORCES, because only a live `verified` read may serve one. Absent or false: today's fetch.
  const liveVerificationOptIn = typeof deps.liveVerificationOptIn === 'function' ? deps.liveVerificationOptIn : () => false;
  // GET_OFFERS_LIVE_CART (`liveCartMode`, () => 'off'|'shadow'|'on'; default off) with
  // `liveVerificationSecret` (() => OFFER_LIVE_VERIFICATION_SECRET, or '' to send nothing): a flagged offer
  // the live read just verified is asked for again with a signed assertion, so the backend mints its cart.
  const liveCartMode = typeof deps.liveCartMode === 'function' ? deps.liveCartMode : () => liveVerification.MODES.OFF;
  const liveVerificationSecret = typeof deps.liveVerificationSecret === 'function' ? deps.liveVerificationSecret : () => '';
  const liveCartTimeoutMs = Number.isFinite(deps.liveCartTimeoutMs) ? deps.liveCartTimeoutMs : 2500;
  // `priceCache` (optional; services/priceCache.js, PRICE_CACHE_*): under `on`, each cart the backend minted from
  // a signed assertion is recorded as `merchant_cart`, the strongest source, at the asserted price. A no-op while
  // the cache flags are off.
  const priceCache = deps.priceCache && typeof deps.priceCache.recordVerifiedPrice === 'function' ? deps.priceCache : null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  // `emptyReasonDoor` (optional, () => boolean; GET_OFFERS_EMPTY_REASON): true only for a call of the door that
  // names every empty answer (agentSignals/getOffersEmptyReason). Absent or false: today's answer.
  const emptyReasonDoor = typeof deps.emptyReasonDoor === 'function' ? deps.emptyReasonDoor : () => false;
  // `liveLane` (optional; services/liveLane/getOffersLiveLane, LIVE_LANE_SERVE=off|shadow, read per call): AFTER the
  // answer is built, a partner-door call with a declared market fires one detached catalog search + judge that only
  // logs counts. Absent, or the switch off, nothing below reads it and the answer is the one it always was.
  const liveLane = deps.liveLane && typeof deps.liveLane.observe === 'function' ? deps.liveLane : null;
  // `partnerInputEnabled` (optional, () => boolean; GET_OFFERS_PARTNER_INPUT, read per call): a call that names
  // no product_id / product_group_id may name the product by `gtin`, `product_url` or `product`
  // (agentSignals/getOffersPartnerInput). Absent or false: the three are ignored, never read or forwarded.
  const partnerInputEnabled = typeof deps.partnerInputEnabled === 'function' ? deps.partnerInputEnabled : () => false;
  const logSink = typeof deps.log === 'function' ? deps.log : () => {};
  // A log line never costs the answer.
  const log = (event, fields) => {
    try {
      logSink(event, fields);
    } catch {
      // ignored
    }
  };

  /**
   * The served offers, with each flagged offer the live read verified in stock (exactly those #2445 serves,
   * less the out-of-stock ones, which can never get a cart) replaced, under `on`, by the backend's own offer
   * for it once it has accepted a signed assertion of the merchant's answer. ONE more offers.resolve call with
   * the same arguments plus `live_verifications`, ABORTED after `liveCartTimeoutMs`. Anything else -- off, no
   * secret, nothing to assert, a failed or slow second call, an offer the backend still flags -- serves
   * `offers` unchanged.
   *
   * SHADOW never waits: the second call (a dry run, so the backend records no issued clicks) is fired and
   * logged when it settles, and the first pass is returned at once.
   */
  async function mintLiveCarts(offers, { fetchArgs, market, currency, mode, secret, bindSku }) {
    // No secret: the signer signs nothing, so nothing is asserted and no second call is made.
    if (mode !== liveVerification.MODES.SHADOW && mode !== liveVerification.MODES.ON) return offers;
    const shadow = mode === liveVerification.MODES.SHADOW;
    const asserted = [];
    const t0 = now();
    // At most 10 (offers.resolve's cap): a declared market's answer is cut to 10 before the live read.
    offers.forEach((offer, index) => {
      const claims = liveVerification.offerLiveVerificationClaims(offer, { market, currency });
      const token = claims && liveVerification.signOfferLiveVerification(claims, { secret, now: t0 });
      if (token) asserted.push({ index, claims, token });
    });
    if (!asserted.length) return offers;
    const settled = secondPass({
      ...fetchArgs,
      live_verifications: asserted.map((x) => x.token),
      ...(shadow ? { live_verifications_dry_run: true } : {}),
    }).then(({ second, failure }) => {
      const ms = now() - t0;
      if (!second || !Array.isArray(second.offers)) {
        log('get_offers_live_cart', { mode, asserted: asserted.length, accepted: 0, cart_minted: 0, ms, error: failure || 'no_offers' });
        return offers;
      }
      const replacements = [];
      for (const x of asserted) {
        const accepted = liveVerification.acceptedSecondPassOffer(second.offers, x.claims);
        if (!accepted) continue;
        const adopted = liveVerification.adoptLiveCartOffer(offers[x.index], accepted, { market });
        const offer = bindSku ? bindSku(adopted) : adopted;
        if (offer) replacements.push({ index: x.index, offer });
      }
      log('get_offers_live_cart', {
        mode,
        asserted: asserted.length,
        accepted: replacements.length,
        cart_minted: replacements.filter((r) => liveVerification.hasCart(r.offer)).length,
        ms,
        ...(second.live_verification_assertions ? { backend: second.live_verification_assertions } : {}),
        ...(shadow
          ? {
              would_replace: replacements.map((r) => {
                const spec = r.offer.execution_spec || {};
                return {
                  seed_id: r.offer.source && r.offer.source.seed_id,
                  cart_minted: liveVerification.hasCart(r.offer),
                  expected_item_total: spec.expected_item_total ?? null,
                  expected_currency: spec.expected_currency ?? null,
                };
              }),
            }
          : {}),
      });
      // (Shadow never serves this: its caller has already returned the first pass.)
      if (!replacements.length) return offers;
      if (priceCache && !shadow) {
        for (const r of replacements) {
          if (!liveVerification.hasCart(r.offer)) continue;
          const x = asserted.find((a) => a.index === r.index);
          const lr = offers[r.index] && offers[r.index].live_read;
          try {
            priceCache.recordVerifiedPrice({
              host: x.claims.h, market: x.claims.m, variant_id: x.claims.vid, currency: x.claims.c,
              amount: x.claims.a, available: x.claims.av, handle: lr && lr.handle, source: 'merchant_cart', writer: 'cart',
              read_at: lr && lr.checked_at,
            });
          } catch {
            /* the record never costs the cart */
          }
        }
      }
      const out = offers.slice();
      for (const r of replacements) out[r.index] = r.offer;
      return out;
    }).catch(() => offers);
    if (shadow) return offers;
    return settled;
  }

  /**
   * The second offers.resolve call: `{ second }`, or `{ failure }` ('timeout' | 'fetch_failed'). Never rejects.
   * At the timeout the request itself is ABORTED (its `signal`), not merely abandoned.
   */
  function secondPass(args) {
    const controller = new AbortController();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        controller.abort();
        resolve({ failure: 'timeout' });
      }, liveCartTimeoutMs);
      let call;
      try {
        call = Promise.resolve(fetchOffers({ ...args, signal: controller.signal }));
      } catch (e) {
        call = Promise.reject(e);
      }
      call.then(
        (second) => {
          clearTimeout(timer);
          resolve({ second });
        },
        () => {
          clearTimeout(timer);
          resolve({ failure: 'fetch_failed' });
        },
      );
    });
  }

  /**
   * THE LIVE LANE'S START (LIVE_LANE_SERVE). Null unless the dep is wired, the effective mode is `shadow` or `on`
   * (including per-agent allowlist), and this call came through a partner MCP door and is not synthetic
   * (services/liveLane/partnerDoorScope; the lane's doorCall also reads a call outside an invoke auth context as
   * synthetic). Never throws.
   */
  function liveLaneCallOf() {
    if (!liveLane) return null;
    try {
      const m = liveLane.mode();
      if (m !== 'shadow' && m !== 'on') return null;
      const call = liveLane.doorCall();
      if (!call || call.synthetic !== false) return null;
      // The budget runs from the DOOR call's start (a retried get_offers inside it does not restart it); the
      // door call's memo makes a retried get_offers sample once and run the lane at most once.
      return {
        mode: m,
        startedAtMs: Number.isFinite(call.startedAtMs) ? call.startedAtMs : liveLane.now(),
        memo: call.memo instanceof Map ? call.memo : null,
      };
    } catch {
      return null;
    }
  }

  function isVerifiedSellableOffer(offer, marketCurrency) {
    if (!offer || typeof offer !== 'object') return false;
    if (offer.price_is_informational === true) return false;
    if (offer.merchant_price_verified !== true || offer.stock_verified !== true) return false;
    if (offer.in_stock !== true) return false;
    if (offer.live_read && offer.live_read.status && offer.live_read.status !== 'verified') return false;
    if (marketCurrency) {
      const c = typeof offer.currency === 'string' ? offer.currency.trim().toUpperCase() : '';
      if (c !== marketCurrency) return false;
    }
    return true;
  }

  async function verifyLiveLaneOffers(liveOffers, { market, marketCurrency, ctx, call }) {
    // Fail-closed fallback: `confirmed` live offers may stay informational, while Option (a) rule-settled
    // offers (no inline image gate) MUST NEVER be served without a live verified merchant UCP read.
    const fallbackOutcome = (extra = {}) => {
      const kept = [];
      let droppedRuleSettled = 0;
      for (const o of liveOffers) {
        if (isRuleSettledOffer(o)) droppedRuleSettled += 1;
        else kept.push(o);
      }
      return {
        offers: kept,
        stats: {
          market,
          verified: 0,
          unverified: kept.length,
          dropped_gone: 0,
          dropped_currency: 0,
          dropped_handle_mismatch: 0,
          dropped_unverified_rule_settled: droppedRuleSettled,
          dropped_oos_rule_settled: 0,
          dropped_seller_refused: 0,
          timed_out: false,
          error: false,
          ...extra,
        },
      };
    };
    if (!market || typeof readOffersLive !== 'function' || !liveOffers.length) {
      return fallbackOutcome();
    }
    if (typeof liveLane.isStopped === 'function' && liveLane.isStopped()) {
      return fallbackOutcome();
    }
    const rem = typeof liveLane.remainingBudgetMs === 'function' ? liveLane.remainingBudgetMs(call.startedAtMs) : 0;
    const minStage = Number.isFinite(liveLane.minStageMs) ? liveLane.minStageMs : 200;
    if (rem < minStage) {
      return fallbackOutcome({ timed_out: true });
    }
    let timer;
    try {
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, Math.floor(rem)));
        if (timer && typeof timer.unref === 'function') timer.unref();
      });
      const readPromise = Promise.resolve(
        // Preserve the input identity even if a reader mutates its argument.
        readOffersLive(liveOffers.map(o => ({ ...o })), { market, currency: marketCurrency, ...(ctx.freshMerchantRead === true ? { freshMerchantRead: true } : {}) }),
      ).then((v) => ({ timedOut: false, value: v }), () => ({ timedOut: false, error: true }));
      const outcome = await Promise.race([readPromise, deadline]);
      if (outcome.timedOut) return fallbackOutcome({ timed_out: true });
      if (outcome.error) return fallbackOutcome({ error: true });
      const verified = outcome.value;
      if (!verified || !Array.isArray(verified.offers) || verified.offers.length !== liveOffers.length) {
        return fallbackOutcome({ error: true });
      }
      const stats = {
        market,
        verified: 0,
        unverified: 0,
        dropped_gone: 0,
        dropped_currency: 0,
        dropped_handle_mismatch: 0,
        dropped_unverified_rule_settled: 0,
        dropped_oos_rule_settled: 0,
        dropped_seller_refused: 0,
        timed_out: false,
        error: false,
      };
      const out = [];
      for (let i = 0; i < verified.offers.length; i += 1) {
        // Track rule-settled status from the pre-spread input offer: object spread inside readOffersLive
        // drops non-enumerable symbol properties.
        const orig = liveOffers[i];
        const ruleSettled = isRuleSettledOffer(orig);
        const o = verified.offers[i];
        if (!o || typeof o !== 'object') {
          if (ruleSettled) stats.dropped_unverified_rule_settled += 1;
          continue;
        }
        // The reader can refresh commercial facts, never swap a selected listing.
        if ((orig.variant_id && !sameVariant(o.variant_id, orig.variant_id))
          || (orig.shopify_variant_id && !sameVariant(o.shopify_variant_id, orig.shopify_variant_id))
          || o.merchant_domain !== orig.merchant_domain
          || o.product_url !== orig.product_url || o.url !== orig.url) {
          stats.error = true;
          continue;
        }
        const status = o.live_read && typeof o.live_read.status === 'string' ? o.live_read.status : null;
        if (status === 'variant_gone') {
          stats.dropped_gone += 1;
          continue;
        }
        if (status === 'currency_mismatch') {
          stats.dropped_currency += 1;
          continue;
        }
        if (status === 'verified' && o.merchant_price_verified === true && o.stock_verified === true) {
          const cur = typeof o.currency === 'string' ? o.currency.trim().toUpperCase() : '';
          if (marketCurrency && cur !== marketCurrency) {
            stats.dropped_currency += 1;
            continue;
          }
          const origUrl = (o.product_url || o.url) || (orig && (orig.product_url || orig.url)) || null;
          const expectedHandle = origUrl ? productHandleFromUrl(origUrl) : null;
          const liveHandleRaw = o.live_read && typeof o.live_read.handle === 'string' ? o.live_read.handle : null;
          const liveHandle = liveHandleRaw ? normalizeProductHandle(liveHandleRaw) : null;
          const isUcpLookupRead = Boolean(o.live_read && o.live_read.source === 'merchant_ucp_lookup_catalog');
          if (liveHandle && expectedHandle && liveHandle !== expectedHandle) {
            stats.dropped_handle_mismatch += 1;
            continue;
          }
          if (ruleSettled && isUcpLookupRead && (!expectedHandle || !liveHandle)) {
            stats.dropped_unverified_rule_settled += 1;
            continue;
          }
          if (ruleSettled && o.in_stock !== true) {
            stats.dropped_oos_rule_settled += 1;
            continue;
          }
          const { informational_note: _dropNote, ...rest } = o;
          stats.verified += 1;
          out.push({ ...rest, price_is_informational: false, live_quote_required: false });
          continue;
        }
        if (ruleSettled) {
          stats.dropped_unverified_rule_settled += 1;
          continue;
        }
        stats.unverified += 1;
        out.push(o);
      }
      return { offers: out, stats };
    } catch {
      return fallbackOutcome({ error: true });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fire the live lane for an answered call, DETACHED: the lane schedules its work for after this tick, so the
   * answer is returned first and never waits. Only for a DECLARED market (an assumed one is not a declaration).
   * Every error is swallowed: the answer is the same with the lane on, off or broken.
   */
  function fireLiveLane(call, { market, assumed, offers, bestOffer, signals, productId, productKey, partnerAnchor, partnerText }) {
    if (!call || !market || assumed) return;
    try {
      const { anchorFromServedOffers } = require('../services/liveLane/getOffersAnchor');
      liveLane.observe({
        anchor: anchorFromServedOffers(offers, { bestOffer, signals }, { productId }),
        market,
        servedOffers: offers,
        startedAtMs: call.startedAtMs,
        memo: call.memo,
        // The five-stage shadow only (LIVE_LANE_SHADOW_STAGES=full): the product id the offers are for, and whether the
        // caller named a product we do not store.
        productKey,
        partnerAnchor,
        partnerText,
      });
    } catch {
      // the lane never reaches the answer
    }
  }

  return async function getOffers(params = {}, ctx = {}) {
    const liveLaneCall = liveLaneCallOf();
    const p = (params && params.payload) || params || {};
    // THE PRODUCT ASKED ABOUT. offers.resolve takes a product id only (the fetch below never forwards
    // `product_group_id`), so a call that named the product by `product_group_id` alone was answered with no
    // offer for every product. Search and get_product hand out the product's signature in group-id fields, so
    // a signature there IS the product id. Any other group-id value cannot be resolved here and is refused by
    // name below, never fetched. A given `product_id` always wins.
    // A non-string value (a number, a list, an object) is a group id this door cannot read: refused too.
    const hasProductId = nonEmpty(p.product_id);
    const groupArgSignature = hasProductId ? null : signatureInGroupArg(p.product_group_id);
    // P5, read once per call. The partner inputs are read only when the call names no product id at all
    // (`product_id`, anything in `product_group_id`, or a `variant_id` this door forwards -- the backend's
    // sku_id, which names the product there): an id always wins, and they are then not even checked.
    const partnerOn = partnerInputEnabled() === true;
    const namesAnId = hasProductId || groupArgPresent(p.product_group_id) || (variantIdEnabled && nonEmpty(p.variant_id));
    const partnerAsked = partnerOn && !namesAnId;
    // Otherwise exactly what the caller sent (absent, or blank, stays so: the fetch is byte-identical to before).
    const productId = groupArgSignature || p.product_id;
    const groupArg = groupArgSignature || p.product_group_id;
    const unresolvableGroupArg = !hasProductId && !groupArgSignature && groupArgPresent(p.product_group_id);
    // Only a string is echoed as an id (a non-string group arg is refused, and named as no id).
    const groupEcho = typeof groupArg === 'string' ? groupArg : null;
    const subject = { kind: 'product', id: hasProductId ? p.product_id : groupEcho || null };
    if (typeof fetchOffers !== 'function') {
      return {
        subject,
        best_offer: null,
        signals: [],
        // The retry flag: GET_OFFERS_EMPTY_REASON, the reason door only (a source that is not wired stays so).
        metadata: { reason: 'offers_source_unavailable', ...(emptyReasonDoor() ? { reason_retriable: false } : {}) },
      };
    }
    const limit = Number.isInteger(p.limit) ? p.limit : 10;
    const declared = getOffersDeclaredMarket(p);
    const marketCurrency = declared ? currencyForBuyerRegion(declared) : '';
    // A market SENT that is not a country code ('USA', 'en-US', 123, a list) is refused by name, before any
    // backend call. Read as absent, it fetched with no market at all: no currency rule ran, and one answer mixed
    // offers priced in several currencies. Never guessed, never echoed. A market not sent at all keeps its own
    // rule (the door assumes US and says so, D-10); a well-formed code nothing is priced in is answered below.
    if (!declared && !marketIsUnnamed(getOffersRawMarket(p))) {
      return {
        subject,
        best_offer: null,
        signals: [],
        metadata: {
          offer_count: 0,
          product_group_id: groupEcho || null,
          market: null,
          market_currency: null,
          reason: 'market_invalid',
          // GET_OFFERS_EMPTY_REASON, the reason door only: the same call answers the same.
          ...(emptyReasonDoor() ? { reason_retriable: false } : {}),
        },
      };
    }
    // A declared market nothing is priced in has no offer it may be shown (the door serves it nothing,
    // as search does: buyerMarket.resolveServingCurrency). Answered here, without a backend call.
    if (declared && !marketCurrency) {
      return {
        subject,
        best_offer: null,
        signals: [],
        metadata: {
          offer_count: 0,
          product_group_id: groupEcho || null,
          market: declared,
          market_currency: null,
          reason: 'market_not_priced',
          // GET_OFFERS_EMPTY_REASON, the reason door only: every empty answer there carries the retry flag.
          ...(emptyReasonDoor() ? { reason_retriable: false } : {}),
        },
      };
    }
    const market = getOffersBuyerMarket(p);
    // A MALFORMED gtin / product_url / product is refused by name, before any backend call and after the market
    // checks above (the backend's order: a bad market is refused first).
    const partner = partnerAsked ? partnerInput.readPartnerInput(p) : null;
    // A URL pin constrains the initial stored offers too. Read the original request before
    // any lookup, never an optional echoed URL that could omit or change the selection.
    const requestedUrl = partner?.forward?.product_url;
    const urlPin = requestedUrl ? inspectUrlVariant(requestedUrl) : null;
    const urlSku = urlPin?.variantId;
    if (partner?.refused || urlPin?.invalid || (urlSku && /[%\uFFFD]/.test(urlSku))) {
      return {
        subject,
        best_offer: null,
        signals: [],
        metadata: {
          offer_count: 0,
          product_group_id: null,
          ...(market ? { market, market_currency: marketCurrency, withheld_other_currency_count: 0 } : {}),
          reason: partner.refused || 'product_url_invalid',
          // GET_OFFERS_EMPTY_REASON, the reason door only: the same value is refused the same way.
          ...(emptyReasonDoor() ? { reason_retriable: false } : {}),
        },
      };
    }
    // A group id that is not a signature: no offer can be looked up for it. Named, not fetched (after the
    // market checks above, so an unpriced market keeps its own reason).
    if (unresolvableGroupArg) {
      return {
        subject,
        best_offer: null,
        signals: [],
        metadata: {
          offer_count: 0,
          product_group_id: groupEcho,
          ...(market ? { market, market_currency: marketCurrency, withheld_other_currency_count: 0 } : {}),
          reason: 'product_group_id_not_product_id',
          // GET_OFFERS_EMPTY_REASON, the reason door only: asking again with the same id changes nothing.
          ...(emptyReasonDoor() ? { reason_retriable: false } : {}),
        },
      };
    }
    const fetchArgs = {
      merchant_id: p.merchant_id,
      product_id: productId,
      // A listing's option named for its own cart (one offer per listing lists them in `variants`).
      ...(variantIdEnabled && nonEmpty(p.variant_id) ? { variant_id: String(p.variant_id).trim() } : {}),
      product_group_id: groupArg,
      currency: p.currency,
      // The caller's limit, market or not. The filter runs after the backend's cut, so a declared market
      // can get fewer in-currency offers than exist; over-fetching would fix that here but the backend
      // records every link offers.resolve returns as issued to the agent (ADR-025), withheld ones too.
      // Filtering before the cut belongs inside offers.resolve.
      limit,
      // Only when the caller stated one: the fetch's argument shape is byte-identical otherwise.
      ...(market ? { market } : {}),
      // Decision D-10: a market the door ASSUMED (US, for a call that named none) is sent as such, so the backend
      // keys its cart gate on it without stamping the links `market_observed`. Absent for a declared market.
      ...(market && p.market_assumed === true ? { market_assumed: true } : {}),
      // Only when a live read will run and enforce (a declared market and the reader in enforce).
      ...(market && liveVerificationOptIn() ? { include_live_verification: true } : {}),
      // P5: only on, only with no product id, and only the members the caller sent (trimmed, checked above).
      ...(partner ? partner.forward : {}),
    };
    const res = await fetchOffers(fetchArgs);
    // How the product was named (P5), only for a call that carried a partner field (any other call's answer
    // is byte-identical): the backend's account when the partner inputs were forwarded; the id's own when an
    // id won (they were then not forwarded, and the backend saw a plain product-id call).
    let subjectResolution = null;
    if (partner) {
      subjectResolution = partnerInput.subjectResolutionOf(res);
    } else if (partnerOn && namesAnId && partnerInput.carriesPartnerInput(p)) {
      subjectResolution = { by: groupArgSignature ? 'product_group_id' : 'product_id', status: 'resolved' };
    }
    // A gtin / product_url the backend resolved names its product (and, for a GTIN on one SKU, its variant):
    // the answer's subject is that product, and the live-cart second pass asks for it by id, never again by the
    // partner's inputs.
    const resolvedPartner = partner ? partnerInput.resolvedSubjectOf(res) : null;
    const resolvedPartnerId = resolvedPartner ? resolvedPartner.productId : null;
    if (resolvedPartnerId) subject.id = resolvedPartnerId;
    // Sending a SKU on the first fetch would bypass exact URL resolution. Once the product
    // is known, carry the pin to the cart lookup and reject a contradictory resolver result.
    const skuConflict = urlSku && (!resolvedPartner ||
      (resolvedPartner.variantId && !sameVariant(resolvedPartner.variantId, urlSku)));
    const resolvedSku = resolvedPartner?.variantId || urlSku;
    let liveCartArgs = fetchArgs;
    if (resolvedPartner) {
      const { gtin: _gtin, product_url: _url, partner_product: _described, ...byId } = fetchArgs;
      liveCartArgs = {
        ...byId,
        product_id: resolvedPartner.productId,
        ...(resolvedSku ? { variant_id: resolvedSku } : {}),
      };
    }
    const fetchedAll = res && Array.isArray(res.offers) ? res.offers : [];
    // A NAMED VARIANT gets only offers that ARE that variant. offers.resolve does not guarantee it: a seed
    // with no matching variant falls back to a variant-less offer at the row price, and the internal lane
    // picks its own first eligible variant -- either would hand the agent another shade's cart (review of
    // #2438). Matched on the offer's own variant (execution_spec / source) or its checkout items.
    const namedVariant = variantIdEnabled && nonEmpty(p.variant_id) ? String(p.variant_id).trim() : '';
    const requiredSku = namedVariant || resolvedSku;
    const bindSku = requiredSku ? (offer) => exactSkuOffer(offer, requiredSku, Boolean(namedVariant), requestedUrl) : null;
    const candidates = skuConflict ? [] : fetchedAll;
    const fetched = bindSku ? candidates.map(bindSku).filter(Boolean) : candidates;
    let withheldOtherVariant = fetchedAll.length - fetched.length;
    // No market declared: today's referral-only answer, every offer the backend returned.
    const { kept, withheld } = market
      ? offersInMarketCurrency(fetched, marketCurrency)
      : { kept: fetched, withheld: 0 };
    // A declared market's offers are cut to the caller's limit BEFORE projecting: offersToSignals picks
    // best_offer from every offer it is handed and only then caps signals, so an uncut list can name a
    // best_offer that is not among the signals returned. offer_count is then the count returned. (No
    // market: the list is passed as it always was.)
    const cut = market ? kept.slice(0, Math.max(1, Math.min(limit, 10))) : kept;
    // THE MERCHANT'S OWN ANSWER, at decision time. After the cut (only what this answer returns is read)
    // and before projection (so best_offer ranks on what the merchant said). Fail-open: a reader that
    // throws costs the live read, never the answer.
    let offers = cut;
    let liveRead = null;
    let liveReadThrew = false;
    if (market && typeof readOffersLive === 'function' && cut.length) {
      try {
        const res = await readOffersLive(cut, { market, currency: marketCurrency, ...(ctx.freshMerchantRead === true ? { freshMerchantRead: true } : {}) });
        if (res && Array.isArray(res.offers) && res.offers.length === cut.length) offers = res.offers;
        liveRead = (res && res.stats) || null;
      } catch {
        liveRead = { error: 'live_read_failed' };
        liveReadThrew = true;
      }
    }
    // Check the merchant's answer before seller links, signing and projection.
    if (bindSku && market && typeof readOffersLive === 'function') {
      offers = offers.map(bindSku).filter(Boolean);
      withheldOtherVariant += cut.length - offers.length;
    }
    const lostSkuOnRead = requiredSku && cut.length > 0 && offers.length === 0;
    // A FLAGGED offer (its stored facts are stale; pivota-backend #2629) is served only when the merchant's
    // live read just verified it; otherwise it is withheld exactly as offers.resolve used to drop it.
    const beforeUnverified = offers.length;
    const servedOrFlagged = offers;
    offers = offers.filter((o) => !(o && o.requires_live_verification) || (o.live_read && o.live_read.status === 'verified'));
    const withheldUnverified = beforeUnverified - offers.length;
    // Only the listed recall doors supply this hook. Exclude refused offers from
    // both cart signing and ranking, but keep their product pages in the answer.
    let links;
    if (market && offers.length && typeof ctx?.checkSellerOffers === 'function') {
      links = await ctx.checkSellerOffers(offers, market);
      if (links.size) offers = offers.filter((offer) => !links.has(offer));
    }
    // THE CART FOR A STALE OFFER THE LIVE READ JUST VERIFIED (GET_OFFERS_LIVE_CART). Fail-open: any failure
    // serves the answer above. (No declared market: no live read ran, so nothing can be asserted.)
    offers = await mintLiveCarts(offers, {
      fetchArgs: liveCartArgs, market, currency: marketCurrency, mode: liveCartMode(), secret: liveVerificationSecret(), bindSku,
    });
    // The synchronous supplier lane owns its entire decision, including vetoes.
    // Never run another seller search after a refused seller, mismatched option,
    // suppressed listing or withheld candidate. Neither lane can undo the other.
    let discovered = null;
    // A separately proved seller has its own SKU and page. Its proof binds both
    // independently of the first seller, also after the asynchronous checks.
    const bindSellerSku = (row, id) => id && row?.execution_spec?.pdp_url
      ? exactSkuOffer(row, id, false, row.execution_spec.pdp_url) : null;
    const catalogCap = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 10, 10));
    const available = offers.some(o => o?.merchant_price_verified === true && o.stock_verified === true && o.in_stock === true);
    if (typeof deps.discoverCatalogSeller === 'function' && variantIdEnabled && hasProductId && !partner
        && liveLaneCall?.mode !== 'on' && !withheldOtherVariant && !withheldUnverified && !withheld
        && !res?.suppression_reason && !res?.suppressed && !res?.commerce_suppressed && !liveReadThrew
        && !servedOrFlagged.some(o => o?.suppression_reason || o?.suppressed || o?.commerce_suppressed || o?.serving_eligible === false)
        && !p.merchant_id && !p.product_group_id && market === 'US' && marketCurrency === 'USD'
        && p.market_assumed !== true && (!p.variant_id || namedVariant) && !links?.size
        && fetchArgs.include_live_verification && typeof readOffersLive === 'function'
        && (!available || offers.length < catalogCap)) {
      try {
        const extra = await deps.discoverCatalogSeller({
          productId, namedVariant, existing: [...servedOrFlagged, ...offers], fetchOffers, readOffersLive,
          stillEligible: agent => liveVerificationOptIn() && (!ctx?.catalogSellerEligible || ctx.catalogSellerEligible(agent)),
          offerIsVariant: (row, id) => Boolean(bindSellerSku(row, id)), checkSellerOffers: ctx?.checkSellerOffers, log,
        });
        if (extra?.current()) {
          // current() has verified live_read.variant_id against this seller's catalog option.
          const sku = extra.offer.live_read?.variant_id;
          const checked = bindSellerSku(extra.offer, sku);
          if (checked) {
            const kept = offers.filter(o => !extra.replaces.includes(o));
            offers = available ? [...kept, checked] : [checked, ...kept].slice(0, catalogCap);
            discovered = { row: checked, sku };
          }
        }
      } catch {
        log('get_offers_catalog_discovery', { error: true });
      }
    }
    const subjectStatus = subjectResolution ? subjectResolution.status : null;
    // LIVE_LANE_SERVE=on or LIVE_LANE_SERVE_AGENT_IDS: bounded synchronous serve before returning.
    // Unsampled; runs only on eligible partner-door calls with a declared market and status not unavailable/ambiguous.
    let liveLaneMeta = null;
    let liveLaneDisplaced = false;
    const cap = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 10, 10));
    if (liveLaneCall && liveLaneCall.mode === 'on' && market && p.market_assumed !== true
      && subjectStatus !== 'unavailable' && subjectStatus !== 'ambiguous'
      && typeof liveLane.serve === 'function') {
      const room = Math.max(0, cap - offers.length - (links?.size || 0));
      const verifiedSellableLocalCount = offers.filter((o) => isVerifiedSellableOffer(o, marketCurrency)).length;
      const liveSearchCap = Math.max(0, cap - verifiedSellableLocalCount);
      if (liveSearchCap > 0) {
        try {
          const {
            anchorFromServedOffers,
            anchorFromFallbackOffers,
            anchorFromCatalogProduct,
          } = require('../services/liveLane/getOffersAnchor');
          const prelim = offers.length
            ? offersToSignals(offers, {
                productId: resolvedPartnerId || productId,
                limit,
                now,
                ...(res && Object.prototype.hasOwnProperty.call(res, 'best_price_offer_id')
                  ? { bestPriceOfferId: res.best_price_offer_id }
                  : {}),
              })
            : null;
          let storedAnchor = prelim
            ? anchorFromServedOffers(offers, { bestOffer: prelim.best_offer, signals: prelim.signals }, { productId: resolvedPartnerId || productId })
            : null;
          let anchorSource = storedAnchor ? 'served' : (subjectStatus === 'unresolved' ? 'partner_input' : 'none');
          let fallbackPool = [];
          if (!storedAnchor && subjectStatus !== 'unresolved') {
            const refusedOffers = links && links.size ? [...links.keys()] : [];
            if (servedOrFlagged.length > 0 && withheldUnverified > 0) {
              fallbackPool = servedOrFlagged;
              anchorSource = 'withheld_unverified';
            } else if (refusedOffers.length > 0) {
              fallbackPool = refusedOffers;
              anchorSource = 'withheld_seller_refused';
            } else if (fetched.length > 0 && withheld > 0) {
              fallbackPool = fetched;
              anchorSource = 'withheld_currency';
            }
            if (fallbackPool.length > 0) {
              storedAnchor = anchorFromFallbackOffers(fallbackPool, {
                productId: resolvedPartnerId || productId,
                marketCurrency,
              });
              if (!storedAnchor) anchorSource = 'none';
            }
          }
          const requestedVariant = requiredSku || null;
          // Main-route identity resolution when offers.resolve returned zero local offers for a known product ID:
          // resolve product identity directly from local catalog intelligence so live cross-platform seller
          // discovery can run without depending on a stale cached commercial offer.
          if (
            !storedAnchor
            && subjectStatus !== 'unresolved'
            && resolveProductAnchor
            && !resolvedSku
            && !(requestedVariant && withheldOtherVariant > 0)
            && nonEmpty(resolvedPartnerId || productId)
          ) {
            const remForIdentity = typeof liveLane.remainingBudgetMs === 'function'
              ? liveLane.remainingBudgetMs(liveLaneCall.startedAtMs)
              : 500;
            const minStageForIdentity = Number.isFinite(liveLane.minStageMs) ? liveLane.minStageMs : 200;
            if (remForIdentity > minStageForIdentity) {
              let idTimer;
              try {
                const idTimeoutMs = Math.max(50, Math.min(400, Math.floor(remForIdentity - minStageForIdentity)));
                const idRef = await Promise.race([
                  Promise.resolve(resolveProductAnchor({
                    productId: resolvedPartnerId || productId,
                    ...(requestedVariant ? { variantId: requestedVariant } : {}),
                  })).catch(() => null),
                  new Promise((resolve) => {
                    idTimer = setTimeout(() => resolve(null), idTimeoutMs);
                    if (idTimer && typeof idTimer.unref === 'function') idTimer.unref();
                  }),
                ]);
                const catalogAnchor = anchorFromCatalogProduct(idRef, {
                  productId: resolvedPartnerId || productId, variantId: requestedVariant,
                });
                if (catalogAnchor) {
                  storedAnchor = catalogAnchor;
                  anchorSource = 'catalog_identity';
                }
              } catch {
                // fail open: keep anchor null
              } finally {
                clearTimeout(idTimer);
              }
            }
          }
          const partnerAnchorObj = partner ? partnerInput.partnerAnchorOf(res) : null;
          const rawPartnerUrl = partner
            ? (requestedUrl || (partnerAnchorObj && partnerAnchorObj.product_url) || null)
            : null;
          const partnerUrlVar = rawPartnerUrl ? inspectUrlVariant(rawPartnerUrl) : { variantId: null, invalid: false };
          const partnerUrlHost = rawPartnerUrl ? anchorHostOf(rawPartnerUrl) : null;
          // When a caller explicitly named a variant (p.variant_id or ?variant= on product_url) and the stored anchor
          // is sold out without variant_title or GTIN to ground cross-store variant identity, skip ungrounded serve
          // rather than risking a cross-store sibling price on a sold-out variant.
          const anchorOffersForStockCheck = offers.length > 0 ? offers : fallbackPool;
          const soldOutUngroundedNamedVariant = Boolean(
            (namedVariant || partnerUrlVar.variantId || (resolvedPartner && resolvedPartner.variantId))
            && storedAnchor
            && !storedAnchor.variant_title
            && !storedAnchor.gtin
            && anchorOffersForStockCheck.length > 0
            && anchorOffersForStockCheck.every((o) => o && o.in_stock === false),
          );
          // Keep the unresolved URL lane only when its result can prove the same store and SKU.
          const unresolvedUrl = urlSku && subjectStatus === 'unresolved' && subjectResolution.by === 'product_url';
          const missingSelection = requestedVariant && subjectStatus !== 'unresolved'
            && !sameVariant(storedAnchor?.variant_id, requestedVariant);
          // Only an independently proved catalog anchor may recover an explicit ID with no offers.
          const provedId = namedVariant && anchorSource === 'catalog_identity' && !withheldOtherVariant;
          if ((requiredSku && !unresolvedUrl && !provedId) || partnerUrlVar.invalid || missingSelection || soldOutUngroundedNamedVariant) {
            liveLaneMeta = { mode: 'serve', added_offers_count: 0, status: 'skipped' };
          } else {
            const partnerProductUrl = subjectStatus === 'unresolved' ? rawPartnerUrl : null;
            const partnerGtin = subjectStatus === 'unresolved' && partner
              ? ((partnerAnchorObj && partnerAnchorObj.gtin) || partner.forward.gtin || null)
              : null;
            const excludedLocalOffers = [
              ...offers,
              ...(links && links.size ? [...links.keys()] : []),
              ...fallbackPool,
            ];
            const serveCandidateCap = Math.max(liveSearchCap, 3);
            const served = await liveLane.serve({
              anchor: storedAnchor,
              anchorSource,
              market,
              marketCurrency,
              servedOffers: excludedLocalOffers,
              startedAtMs: liveLaneCall.startedAtMs,
              memo: liveLaneCall.memo,
              partnerAnchor: subjectStatus === 'unresolved',
              partnerText: subjectStatus === 'unresolved' && partner ? partnerInput.partnerTextOf(res) : null,
              partnerProductUrl,
              partnerGtin,
              maxOffers: serveCandidateCap,
            });
            const candidates = served && Array.isArray(served.offers) ? served.offers : [];
            const keepUrlSelection = (rows) => {
              if (!partnerUrlVar.variantId) return rows;
              if (!partnerUrlHost) return [];
              return rows.filter((o) => {
                const names = [o?.merchant_domain, o?.product_url, o?.url, o?.execution_spec?.pdp_url].filter(Boolean);
                return names.length && names.every((name) => anchorHostOf(name) === partnerUrlHost);
              }).map((o) => exactSkuOffer(o, partnerUrlVar.variantId, false, rawPartnerUrl)).filter(Boolean);
            };
            let liveOffers = keepUrlSelection(candidates).slice(0, serveCandidateCap);
            const serveStatus = served && served.metadata && typeof served.metadata.status === 'string'
              ? served.metadata.status
              : 'error';
            let admittedLiveCount = 0;
            let displacedLocalCount = 0;
            if (liveOffers.length > 0) {
              const verifiedOutcome = await verifyLiveLaneOffers(liveOffers, { market, marketCurrency, ctx, call: liveLaneCall });
              liveOffers = keepUrlSelection(verifiedOutcome.offers);
              let droppedSellerRefused = 0;
              if (market && liveOffers.length > 0 && typeof ctx?.checkSellerOffers === 'function') {
                try {
                  const liveRefused = await ctx.checkSellerOffers(liveOffers, market);
                  if (liveRefused && typeof liveRefused.has === 'function' && liveRefused.size > 0) {
                    const beforeSellerCheck = liveOffers.length;
                    liveOffers = liveOffers.filter((o) => !liveRefused.has(o));
                    droppedSellerRefused = beforeSellerCheck - liveOffers.length;
                  }
                } catch {
                  // Fail closed for live-lane sellers when seller admission throws.
                  droppedSellerRefused = liveOffers.length;
                  liveOffers = [];
                }
              }
              const verifiedSellableLive = liveOffers.filter((o) => isVerifiedSellableOffer(o, marketCurrency));
              const unverifiedLive = liveOffers.filter((o) => !isVerifiedSellableOffer(o, marketCurrency));
              const verifiedSellableLocal = offers.filter((o) => isVerifiedSellableOffer(o, marketCurrency));
              const otherLocal = offers.filter((o) => !isVerifiedSellableOffer(o, marketCurrency));
              // Unverified informational live offers may only fill empty `room` slots and never displace local offers.
              // Live-verified, in-stock, market-currency offers may displace stale/unverified/OOS/refused local slots up to `cap`.
              const keptVerifiedLive = verifiedSellableLive.slice(0, Math.max(0, cap - verifiedSellableLocal.length));
              const roomAfterVerified = Math.max(0, cap - verifiedSellableLocal.length - keptVerifiedLive.length - otherLocal.length - (links?.size || 0));
              const keptUnverifiedLive = unverifiedLive.slice(0, Math.min(room, roomAfterVerified));
              const merged = [...verifiedSellableLocal, ...keptVerifiedLive, ...otherLocal, ...keptUnverifiedLive];
              const priorLocalSlots = offers.length + (links?.size || 0);
              const trimmed = merged.length > cap ? merged.slice(0, cap) : merged;
              const nextLinkSlots = Math.min(links?.size || 0, Math.max(0, cap - trimmed.length));
              displacedLocalCount = Math.max(0, priorLocalSlots - ((trimmed.length - keptVerifiedLive.length - keptUnverifiedLive.length) + nextLinkSlots));
              if (displacedLocalCount > 0) liveLaneDisplaced = true;
              offers = trimmed;
              admittedLiveCount = keptVerifiedLive.length + keptUnverifiedLive.length;
              if (typeof liveLane.logVerifyStats === 'function') {
                liveLane.logVerifyStats({
                  ...verifiedOutcome.stats,
                  dropped_seller_refused: droppedSellerRefused,
                  displaced_local_count: displacedLocalCount,
                });
              }
            }
            liveLaneMeta = {
              mode: 'serve',
              added_offers_count: admittedLiveCount,
              status: admittedLiveCount > 0 ? 'served' : (served && Array.isArray(served.offers) && served.offers.length > 0 ? 'no_candidates' : serveStatus),
            };
            if (subjectResolution && subjectResolution.status === 'unresolved' && admittedLiveCount > 0) {
              subjectResolution = { ...subjectResolution, live_resolved: true };
            }
          }
        } catch {
          liveLaneMeta = { mode: 'serve', added_offers_count: 0, status: 'error' };
        }
      }
    }
    // The last asynchronous seller check or live lane may have changed a row.
    if (bindSku) {
      const before = offers.length;
      offers = offers.map(row => discovered && row === discovered.row
        ? bindSellerSku(row, discovered.sku)
        : bindSku(row)).filter(Boolean);
      withheldOtherVariant += before - offers.length;
      if (links?.size) links = new Map([...links].filter(([row, link]) =>
        bindSku(row) && (!link?.url || bindSku({ ...row, url: link.url }))));
    }
    const offerCount = liveLaneDisplaced
      ? offers.length + Math.min(links?.size || 0, Math.max(0, cap - offers.length))
      : offers.length + (links?.size || 0);
    const { best_offer, signals, best_price } = offersToSignals(offers, {
      links,
      productId: resolvedPartnerId || productId,
      limit,
      now,
      // FRESH BEST PRICE (pivota-backend #2635): the backend's pick, passed only when it sent one (null
      // included), so an answer without it is byte-identical.
      ...(res && Object.prototype.hasOwnProperty.call(res, 'best_price_offer_id')
        ? { bestPriceOfferId: res.best_price_offer_id }
        : {}),
    });
    // ONE reason for an empty answer, in filter order: the variant filter runs first, so when it left
    // nothing the currency filter had nothing to judge.
    let emptyReason = null;
    if (offerCount === 0) {
      if (lostSkuOnRead || (requiredSku && fetched.length === 0 && withheldOtherVariant > 0)) emptyReason = 'variant_not_offered';
      // The LAST filter that emptied the answer names it: the live-verification one runs after currency.
      else if (withheldUnverified > 0) emptyReason = 'offer_needs_live_verification';
      else if (market && withheld > 0) emptyReason = 'no_offer_in_market_currency';
    }
    // GET_OFFERS_EMPTY_REASON, the reason door only: every empty answer is named, from a fixed vocabulary,
    // with whether asking again may help. Never throws on its own account; off, nothing below runs.
    let emptyRetriable = null;
    if (offerCount === 0 && emptyReasonDoor()) {
      const decided = decideEmptyReason({
        current: emptyReason,
        // A partner input whose lookup failed (`unavailable`): nothing is known, and asking again may answer.
        backend: subjectResolution && subjectResolution.status === 'unavailable'
          ? EMPTY_REASONS.LOOKUP_UNAVAILABLE
          : res && res.empty_reason,
        // The answer is empty, so every offer that reached the filter above was withheld by it.
        unverified: servedOrFlagged,
        // Our reader failed: no store was heard, so the withheld offers may be served on a second call.
        liveReadFailed: liveReadThrew,
      });
      emptyReason = decided.reason;
      emptyRetriable = decided.retriable;
    }
    const answer = {
      subject,
      best_offer,
      signals,
      metadata: {
        offer_count: offerCount,
        product_group_id: (res && res.product_group_id) || groupArg || null,
        ...(namedVariant
          ? {
              variant_id: namedVariant,
              withheld_other_variant_count: withheldOtherVariant,
            }
          : {}),
        ...(market
          ? {
              market,
              market_currency: marketCurrency,
              withheld_other_currency_count: withheld,
              ...(withheldUnverified > 0 ? { withheld_unverified_count: withheldUnverified } : {}),
              ...(liveRead ? { live_read: liveRead } : {}),
            }
          : {}),
        ...(emptyReason ? { reason: emptyReason } : {}),
        ...(emptyRetriable === null ? {} : { reason_retriable: emptyRetriable }),
        // Under the fresh-price contract only: which offer is the best price, and who said so (offerToSignal
        // bestFreshComparable). `offer_id: null` + `reason` when no served offer is a fresh comparable price.
        ...(best_price ? { best_price } : {}),
        ...(subjectResolution ? { subject_resolution: subjectResolution } : {}),
        ...(liveLaneMeta ? { live_lane: liveLaneMeta } : {}),
        ...(discovered ? { catalog_seller_discovery: { added: 1, verified: 1 } } : {}),
      },
    };
    // LIVE_LANE_SERVE=shadow: after the answer is built; it changes nothing in it. Never for a partner input whose
    // lookup failed (`unavailable`) or that names several stored products (`ambiguous`): neither says the product is
    // outside our base, so there is nothing to look for live. Only `unresolved` does.
    if (liveLaneCall && liveLaneCall.mode === 'shadow' && subjectStatus !== 'unavailable' && subjectStatus !== 'ambiguous') {
      fireLiveLane(liveLaneCall, {
        market, assumed: p.market_assumed === true, offers, bestOffer: best_offer, signals,
        productId: resolvedPartnerId || productId,
        productKey: resolvedPartnerId || productId, partnerAnchor: subjectStatus === 'unresolved',
        // A line we store nothing for: its brand, title and variant title only, for the five stages (never its gtin
        // or link; owner 2026-12-02). Any other line hands none of its own words.
        partnerText: subjectStatus === 'unresolved' && partner ? partnerInput.partnerTextOf(res) : null,
      });
    }
    // The caller's own inputs as the backend echoed them, for the live lane (a later PR): on an internal,
    // non-enumerable field only, so no answer an agent sees carries them.
    return partner ? partnerInput.withPartnerAnchor(answer, partnerInput.partnerAnchorOf(res)) : answer;
  };
}

// --- get_intel KB keys ------------------------------------------------------------------------------------
// The KB is keyed `product:<id>` (sig_…, ext_…, a source id such as ulta:…) and `url:<url>` (exact,
// case-sensitive). The request names the product by product_id, product_ref or pivota_signature_id, in any
// of the forms parseProductRefArg reads. Every one of them used to be wrapped as `product:<raw value>`, so a
// `product:sig_…` ref asked for `product:product:sig_…` and a Pivota product URL for `product:https://…` —
// both measured live 2026-09-27 as reason:not_found, kb_key_count:1, for a sig whose intel product_id finds.
function intelIdentityProductId(params = {}) {
  const p = params || {};
  for (const v of [p.product_id, p.product_ref, p.pivota_signature_id]) {
    const id = parseProductRefArg(v).productId;
    if (id) return id;
  }
  return null;
}

function exactMerchantEvidenceSignature(params) {
  // New public merchant evidence only binds to the listing identified by one
  // exact catalog signature. A source id or another URL could name a sibling.
  const ids = [params.product_id, params.product_ref, params.pivota_signature_id]
    .filter(nonEmpty)
    .map((ref) => parseProductRefArg(ref).productId);
  if (!ids.length || !/^sig_[a-z0-9]+$/i.test(ids[0]) || !ids.every((id) => id === ids[0])) return null;
  return ids[0];
}

// Candidate KB keys, most specific first: the hydrated identity (when the resolver found one), then the
// request's own ids. A `url:` ref (or a merchant URL) is looked up as the KB's own `url:` key; a `text:`
// ref names no KB key.
function buildIntelKbKeys(params = {}, identity = null) {
  const p = params || {};
  const keys = [];
  const add = (key) => {
    if (!keys.includes(key)) keys.push(key);
  };
  const product = (v) => {
    const s = v == null ? '' : String(v).trim();
    if (s) add(`product:${s}`);
  };
  const url = (v) => {
    const s = v == null ? '' : String(v).trim();
    if (s) add(`url:${s}`);
  };
  if (identity && typeof identity === 'object') {
    product(identity.canonical_entity_id);
    product(identity.pivota_signature_id);
    for (const sig of Array.isArray(identity.member_sig_ids) ? identity.member_sig_ids : []) product(sig);
    for (const src of Array.isArray(identity.member_source_ids) ? identity.member_source_ids : []) product(src);
    url(identity.canonical_url);
  }
  // Always include the request-provided identities (covers the flag-off / unresolved path).
  for (const v of [p.pivota_signature_id, p.product_id, p.product_ref]) {
    const parsed = parseProductRefArg(v);
    product(parsed.productId);
    for (const ref of parsed.refs) {
      const m = /^url:(.+)$/i.exec(ref);
      if (m) url(m[1]);
    }
  }
  return keys;
}

/**
 * get_intel — project the product-intelligence KB (why / fit / evidence) → a decision Signal.
 * The KB is keyed by `product:<identity>` keys; the agent's product identity may be any of several
 * (sig / canonical product_id / source id), so `resolveKbKeys` is INJECTED to build the candidate keys
 * (and may hydrate identity). Reads are batch-first with a per-key fallback. Fail-closed when disabled.
 * @param {{
 *   getProductIntelKbEntry?: (kbKey:string) => Promise<object|null>,
 *   getProductIntelKbEntries?: (kbKeys:string[]) => Promise<Map<string,object>>,
 *   resolveKbKeys?: (params:object) => Promise<string[]>,   // params → candidate kb keys
 *   isEnabled?: () => boolean,                              // agent-surface flag gate (fail-closed if absent)
 *   isReviewed?: (bundle:object) => boolean,                // require-reviewed quality gate (fail-closed)
 *   filterPublicSafeClaims?: (claims:object[]) => object[], // FTC public-safe claim filter (absent → no claims)
 *   loadReviewedMerchantClaims?: ({signature:string, merchantId?:string}) => Promise<object[]>,
 * }} deps
 */
function makeGetIntel(deps = {}) {
  const { getProductIntelKbEntry, getProductIntelKbEntries, resolveKbKeys, isEnabled, isReviewed, filterPublicSafeClaims, loadReviewedMerchantClaims } =
    deps;
  if (typeof getProductIntelKbEntry !== 'function' && typeof getProductIntelKbEntries !== 'function') {
    throw new Error('makeGetIntel requires getProductIntelKbEntry or getProductIntelKbEntries');
  }
  return async function getIntel(params = {}) {
    const p = (params && params.payload) || params || {};
    const productId = nonEmpty(p.product_id) ? p.product_id : nonEmpty(p.product_ref) ? p.product_ref : null;
    const subject = { kind: 'product', id: productId };

    // Fail closed unless the agent surface is explicitly enabled.
    if (typeof isEnabled === 'function' && !isEnabled()) {
      return { subject, signals: [], metadata: { reason: 'disabled' } };
    }

    let kbKeys = [];
    if (typeof resolveKbKeys === 'function') {
      try {
        kbKeys = (await resolveKbKeys(p)) || [];
      } catch {
        kbKeys = [];
      }
    }
    if (!Array.isArray(kbKeys) || kbKeys.length === 0) {
      kbKeys = buildIntelKbKeys(p, null);
    }
    kbKeys = (Array.isArray(kbKeys) ? kbKeys : []).filter((k) => nonEmpty(k));
    if (kbKeys.length === 0) {
      return { subject, signals: [], metadata: { reason: 'no_kb_keys' } };
    }

    let entry = null;
    if (typeof getProductIntelKbEntries === 'function' && kbKeys.length > 1) {
      try {
        const map = await getProductIntelKbEntries(kbKeys);
        if (map && typeof map.get === 'function') {
          for (const k of kbKeys) {
            if (map.get(k)) {
              entry = map.get(k);
              break;
            }
          }
        }
      } catch {
        entry = null;
      }
    }
    if (!entry && typeof getProductIntelKbEntry === 'function') {
      for (const k of kbKeys) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const e = await getProductIntelKbEntry(k);
          if (e) {
            entry = e;
            break;
          }
        } catch {
          /* try next key */
        }
      }
    }
    const kbSignal = intelToSignal(entry, { productId, isReviewed, filterPublicSafeClaims });
    const signature = exactMerchantEvidenceSignature(p);
    let signal = kbSignal;
    if (signature && typeof loadReviewedMerchantClaims === 'function') {
      try {
        const claims = await loadReviewedMerchantClaims({ signature, merchantId: p.merchant_id });
        signal = addReviewedMerchantClaims(kbSignal, claims, {
          productId: productId || signature, filterPublicSafeClaims,
        });
      } catch {
        // The optional evidence read cannot drop existing reviewed intelligence.
      }
    }
    if (signal && !kbSignal) {
      return { subject: signal.subject, signals: [signal], metadata: { source: 'staff_verified_merchant_evidence' } };
    }
    if (!entry) {
      return { subject, signals: [], metadata: { reason: 'not_found', kb_key_count: kbKeys.length } };
    }

    return {
      subject,
      signals: signal ? [signal] : [],
      metadata: {
        kb_key: entry.kb_key || null,
        source: entry.source || null,
        ...(signal ? {} : { reason: 'no_reviewed_signal' }),
      },
    };
  };
}

// Map a backend `offers.resolve` response → makeGetOffers' fetchOffers result shape ({offers, product_group_id}).
// Pure. offers.resolve already returns offers in normalize_offer shape (1:1 with offerToSignal), and is
// cross-merchant by construction (it resolves to a canonical product_group and aggregates offers across ALL
// member merchants). `mapping.canonical_product_group_id` carries the resolved group.
//
// `options.emptyReason` (GET_OFFERS_EMPTY_REASON, the reason door only): an answer with no offer also carries
// `empty_reason`, ONE fixed token for why (getOffersEmptyReason.emptyReasonFromOffersResolve). Nothing the
// backend wrote is copied. Absent or false, the result is the shape it always was.
function mapOffersResolveResponse(res, fallbackGroupId = null, options = {}) {
  const offers = res && Array.isArray(res.offers) ? res.offers : [];
  const groupId =
    (res && res.mapping && res.mapping.canonical_product_group_id) ||
    (res && res.product_group_id) ||
    fallbackGroupId ||
    null;
  // What the backend made of get_offers' signed live verifications (logged only; GET_OFFERS_LIVE_CART).
  const assertions = res && res.metadata && res.metadata.live_verification_assertions;
  // The cheapest FRESH offer in one currency (pivota-backend #2635), relayed only when the backend sent the
  // key (its value may be null: no fresh priced offer). Absent, the result is the shape it always was.
  const bestPrice =
    res && Object.prototype.hasOwnProperty.call(res, 'best_price_offer_id')
      ? { best_price_offer_id: res.best_price_offer_id == null ? null : String(res.best_price_offer_id) }
      : {};
  // P5 (GET_OFFERS_PARTNER_INPUT): how the backend says the product was named, the caller's own inputs it echoed,
  // and the product id it answered for. Relayed only when the backend sent `subject_resolution` (it does only
  // under its own OFFERS_RESOLVE_PARTNER_INPUT=on); makeGetOffers reads them only under the gateway's switch.
  const subjectResolution = res && res.subject_resolution !== undefined ? partnerInput.subjectResolutionOf(res) : null;
  const partnerAnchor = subjectResolution ? partnerInput.partnerAnchorOf(res) : null;
  return {
    offers,
    product_group_id: groupId,
    ...bestPrice,
    ...(assertions ? { live_verification_assertions: assertions } : {}),
    ...(subjectResolution ? { subject_resolution: subjectResolution } : {}),
    ...(partnerAnchor && subjectResolution.status !== 'resolved' ? { partner_anchor: partnerAnchor } : {}),
    ...(subjectResolution && res.input && typeof res.input.product_id === 'string'
      ? {
          input: {
            product_id: res.input.product_id,
            ...(typeof res.input.sku_id === 'string' && res.input.sku_id ? { sku_id: res.input.sku_id } : {}),
          },
        }
      : {}),
    ...(options && options.emptyReason === true && offers.length === 0
      ? { empty_reason: emptyReasonFromOffersResolve(res) }
      : {}),
  };
}

module.exports = {
  getOffersBuyerMarket,
  makeGetAlternatives,
  makeGetOffers,
  makeGetIntel,
  mapOffersResolveResponse,
  DEFAULT_RELATIONS,
  candidateSnapshotNeedsHydration,
  hydrateCandidateSnapshotFromEntity,
  pairCurrencyFromOfferPrices,
  fillStoredAmountCurrencies,
  parseProductRefArg,
  buildIntelKbKeys,
  intelIdentityProductId,
};
