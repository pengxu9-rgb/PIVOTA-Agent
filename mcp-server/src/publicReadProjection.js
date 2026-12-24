// Response slimming for the PUBLIC (auth:none) read MCP tier (docs/openai_apps_v1_plan.md §3).
//
// The internal invoke/commerce responses are verbose by design (assistant text, decision diagnostics, ~44
// internal fields per product, envelope metadata with timestamps). The OpenAI Apps SDK review bar forbids
// returning diagnostics, telemetry, internal identifiers, or timestamps, and expects "only data directly
// relevant to the request." This module projects each read tool's raw result down to a small, stable,
// allowlisted shape — it is applied ONLY at the public surface; the commerce /mcp door and every internal
// contract are untouched.
//
// Design: ALLOWLIST, not denylist. Each projector builds its output from a fixed set of named fields, so any
// field not explicitly mapped is dropped — a new internal field added upstream can never leak here. The
// contract tests additionally assert (defense-in-depth) that no denylisted field name and no ISO-timestamp
// value survives.

import { productPriceCheck } from './productPriceCheck.js';
import closestName from '../../src/services/searchClosestName.js';

const PUBLIC_PRICE_CHECK_REASONS = new Set(['no_market', 'market_not_priced']);

// Public canonical PDP base (the citable URL host). Overridable so a future domain move needs no code change.
const DEFAULT_PDP_BASE = 'https://agent.pivota.cc';

// Output caps. The raw search path ignores the requested limit and can return 50 items × ~44 fields (~678KB
// measured). We cap hard here regardless of upstream.
const MAX_SEARCH_RESULTS = 20;
const DEFAULT_SEARCH_RESULTS = 10;
const MAX_ALTERNATIVES = 10;
const MAX_ACTIVES = 5;
const MAX_IMAGES = 3;
const MAX_LIST_ITEMS = 6; // tradeoffs / watchouts / why / best_for / claims list caps
const MAX_CLAIMS = 6;
const MAX_CITATIONS = 3;
const DESCRIPTION_MAX = 600;
const TEXT_MAX = 400;

// Per-response byte budget (docs §3: ≤ ~25KB). Enforced by the contract tests; exported for reuse.
const MAX_RESPONSE_BYTES = 25 * 1024;

// Internal field names that must NEVER appear in a public response. The allowlist projectors already exclude
// them; this list is the shared source of truth for the defense-in-depth contract test.
const DENYLIST_FIELDS = Object.freeze([
  'assistant_message', 'assistant_text', 'reply', 'beauty_expert_v1', 'metadata',
  'external_seed_id', 'catalog_product_key', 'catalog_source', 'catalog_track',
  'search_recall_source', 'readiness_tier', 'truth_tier', 'pdp_scope', 'pdp_open',
  'pdp_field_quality_summary', 'pdp_ingredients_raw', 'raw_ingredient_text_clean',
  'source_product_id', 'platform_product_id', 'product_key', 'canonical_product_ref',
  'merchant_id', 'merchant_name', 'merchant_canonical_url', 'platform', 'vendor', 'source',
  'ingredient_intel', 'buyable', 'destination_url', 'review_state', 'visibility',
  'signals', 'subject', 'freshness', 'kb_key', 'score_total', 'candidate_snapshot',
]);

// ---- small pure helpers ----------------------------------------------------------------------------------

function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}
function clamp(v, n) {
  const s = str(v);
  return s == null ? null : s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
}
function finiteNum(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}
function arr(v) {
  return Array.isArray(v) ? v : [];
}
function strList(v, cap, maxLen = TEXT_MAX) {
  const out = [];
  for (const item of arr(v)) {
    const s = clamp(item, maxLen);
    if (s) out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}
function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}
function compact(obj) {
  // Drop null/undefined/empty-array/empty-string keys so the output carries only fields we could fill.
  const out = {};
  for (const [k, val] of Object.entries(obj)) {
    if (val == null) continue;
    if (typeof val === 'string' && val === '') continue;
    if (Array.isArray(val) && val.length === 0) continue;
    if (isObj(val) && Object.keys(val).length === 0) continue;
    out[k] = val;
  }
  return out;
}

// The one public product id: the Pivota signature / canonical id (product_id == sig for catalog rows).
function publicProductId(p) {
  return str(p.pivota_signature_id) || str(p.product_id) || str(p.id) || null;
}
const PIVOTA_HOST_RE = /^https:\/\/[^/]*\bpivota\.(cc|ai|com)\b/i;

// A relationship-graph ref, or the caller's own product argument echoed back as subject.id → the public
// product id, or null when it names none. get_alternatives' related.ref is a GRAPH ref (`product:sig_…`),
// and served verbatim it became product_id "product:sig_…" and pivota_url …/products/product:sig_… — a
// page that answers HTTP 500 (live, 2026-09-27), while …/products/sig_… renders. A get_intel caller's
// merchant URL was likewise echoed into …/products/https://www.ulta.com/…. Only `product:` wraps an id
// (`url:` / `text:` refs and non-Pivota URLs name no Pivota product); a Pivota product URL yields its id; a
// colon inside an id (ulta:…, retailer:…) is part of the id. Anything outside the id alphabet — which
// includes every other URL, since '/' is not in it — is refused rather than pasted into a Pivota URL.
const PIVOTA_PRODUCT_PAGE_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*pivota\.(?:cc|ai|com)\/products\/([^/?#]+)/i;
const PUBLIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

function publicIdFromRef(v) {
  const s = str(v);
  if (!s) return null;
  let id = s;
  const page = PIVOTA_PRODUCT_PAGE_RE.exec(s);
  if (page) {
    try {
      id = decodeURIComponent(page[1]);
    } catch {
      id = page[1];
    }
  }
  const ns = /^(product|url|text):(.*)$/i.exec(id);
  if (ns) {
    if (ns[1].toLowerCase() !== 'product') return null;
    id = ns[2].trim();
  }
  return PUBLIC_ID_RE.test(id) ? id : null;
}

function pivotaProductUrl(id, base) {
  return id ? `${base}/products/${id}` : null;
}

function pdpUrl(p, base) {
  // The citable URL must be a PIVOTA-hosted canonical URL. Row URL fields are NOT trustworthy: for reseller/
  // referral rows even `pivota_canonical_url` is the reseller's page (e.g. ulta.com — verified in the live
  // capture). So we CONSTRUCT the canonical PDP from the public sig id, which is host-controlled and valid
  // for any sig-keyed product. Fall back to the row's pivota_canonical_url only if it is already on a Pivota
  // host, and never to `canonical_url`/`destination_url`.
  const id = publicProductId(p);
  if (id) return `${base}/products/${id}`;
  const canonical = str(p.pivota_canonical_url);
  return canonical && PIVOTA_HOST_RE.test(canonical) ? canonical : null;
}
// An ISO-4217 alpha code or nothing. Seed-lane currency keys are raw firstNonEmptyString chains over
// scraped snapshots, so '$', 'usd', or worse can arrive here; a wrong or ambiguous currency label
// fabricates a price just as surely as a missing one. Uppercase the honest spellings, refuse the rest
// (the UCP shaper's priceOf enforces the same rule).
function currencyCodeOf(v) {
  const s = str(v);
  if (s == null) return null;
  const code = s.toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}
function priceOf(p) {
  // amount and currency travel together or not at all (the same invariant projectGetAlternatives enforces):
  // a bare amount invites the reader to assume a currency, which fabricates a price when they differ. The
  // upstream row union is multi-producer and spells the pair three ways — flat price/currency (plus
  // currency_code on merchant payloads), seed-lane price_amount/price_currency, and a self-contained
  // price:{amount,currency} object — so each spelling is read as a PAIR, never amount from one price and
  // currency from another:
  //   * a stated-but-unparseable flat price never falls through to price_amount (that substitutes a
  //     different number under the stated price's currency);
  //   * price_currency may complete a flat price only when no price_amount competes for it (rows carry the
  //     pair as sibling DB columns, but when both spellings coexist price_currency belongs to price_amount);
  //   * a zero or negative amount is withheld: 0 is this repo's not-buyable / transaction-hold sentinel
  //     (resolveCanonicalOfferDerivedPrice; applyTransactionHoldToVariant), not a price.
  // When the pair cannot be completed honestly, the price is withheld — never served half-dressed.
  if (isObj(p.price)) {
    const amount = finiteNum(p.price.amount);
    const currency = currencyCodeOf(p.price.currency);
    if (amount != null && amount > 0 && currency != null) return { amount, currency };
    // An incomplete price object does not price the row by itself; the builders that emit it write
    // price_amount/currency beside it, so fall through to the flat spellings.
  }
  const flatPrice = isObj(p.price) ? null : p.price;
  const flatPriceStated = flatPrice != null && flatPrice !== '';
  const amount = flatPriceStated ? finiteNum(flatPrice) : finiteNum(p.price_amount);
  if (amount == null || amount <= 0) return null;
  const currency = flatPriceStated
    ? currencyCodeOf(p.currency)
      ?? currencyCodeOf(p.currency_code)
      ?? (p.price_amount == null ? currencyCodeOf(p.price_currency) : null)
    : currencyCodeOf(p.price_currency) ?? currencyCodeOf(p.currency) ?? currencyCodeOf(p.currency_code);
  if (currency == null) return null;
  return { amount, currency };
}
const AVAILABILITY_IN_STOCK = new Set(['in_stock', 'in stock', 'instock', 'available']);
const AVAILABILITY_OUT_OF_STOCK = new Set([
  'out_of_stock', 'out of stock', 'outofstock', 'oos', 'sold out', 'sold_out', 'unavailable', 'discontinued',
]);
function availabilityOf(p) {
  // Prefer the row's availability STRING over the in_stock boolean. The two
  // fields are derived independently upstream and can disagree on the same
  // row: `availability` projects from the offer/recall chain while `in_stock`
  // aggregates per-variant booleans captured at seed-scrape time — verified
  // stale on prod 2026-08-01, where rows with only in-stock offers served
  // `availability: "in_stock", in_stock: false` and surfaced here as
  // out_of_stock. When the string is absent or unrecognized (e.g. "unknown"),
  // the boolean still carries signal, so fall back to it. The get_product detail
  // lane carries neither: pdpBuilder writes an availability OBJECT
  // (`{ in_stock, available_quantity }`), so its `in_stock` is read next.
  const text = typeof p.availability === 'string' ? p.availability.trim().toLowerCase() : '';
  if (AVAILABILITY_IN_STOCK.has(text)) return 'in_stock';
  if (AVAILABILITY_OUT_OF_STOCK.has(text)) return 'out_of_stock';
  const own = isObj(p.availability) ? p.availability.in_stock : undefined;
  if (own === true) return 'in_stock';
  if (own === false) return 'out_of_stock';
  if (p.in_stock === true) return 'in_stock';
  if (p.in_stock === false) return 'out_of_stock';
  return 'unknown';
}
function imagesOf(p) {
  const seen = new Set();
  const out = [];
  const push = (u) => {
    const s = str(u);
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  push(p.image_url);
  for (const u of arr(p.images)) push(u);
  for (const u of arr(p.image_urls)) push(u);
  return out.slice(0, MAX_IMAGES);
}
function activesOf(p) {
  const src = arr(p.active_ingredients).length
    ? p.active_ingredients
    : isObj(p.ingredient_intel)
      ? p.ingredient_intel.active_ingredients || p.ingredient_intel.key_ingredients
      : null;
  return strList(src, MAX_ACTIVES, 60);
}
function ingredientsOf(p) {
  const intel = isObj(p.ingredient_intel) ? p.ingredient_intel : {};
  const src = arr(intel.inci_list).length ? intel.inci_list : p.active_ingredients;
  return strList(src, 60, 80);
}

function commerceVerificationOf(p) {
  const verification = isObj(p.commerce_verification) ? p.commerce_verification : null;
  if (!verification) return null;
  return compact({
    required: typeof verification.required === "boolean" ? verification.required : null,
    status: clamp(verification.status, 80),
    price_trusted: typeof verification.price_trusted === "boolean" ? verification.price_trusted : null,
    availability_trusted:
      typeof verification.availability_trusted === "boolean" ? verification.availability_trusted : null,
  });
}

// ---- product summary (search rows + get_product base) ----------------------------------------------------

function productSummary(p, base) {
  if (!isObj(p)) return null;
  // No identifying content at all → not a real product row (drop from search, signals not-found for detail).
  if (!publicProductId(p) && !str(p.title) && !str(p.brand)) return null;
  const commerceVerification = commerceVerificationOf(p);
  const verificationRequired = commerceVerification?.required === true;
  const priceTrusted = commerceVerification?.price_trusted !== false;
  const availabilityTrusted = commerceVerification?.availability_trusted !== false;
  return compact({
    product_id: publicProductId(p),
    brand: clamp(p.brand, 120),
    title: clamp(p.title, 200),
    category: clamp(p.category || p.product_type, 80),
    price: verificationRequired || !priceTrusted ? null : priceOf(p),
    availability: verificationRequired || !availabilityTrusted ? 'unknown' : availabilityOf(p),
    commerce_verification: commerceVerification,
    image_url: imagesOf(p)[0] || null,
    key_actives: activesOf(p),
    pivota_url: pdpUrl(p, base),
  });
}

// ---- decision / intel projection -------------------------------------------------------------------------

// The get_intel Signal `value` (why/best_for/evidence_profile) + `evidence` (grade/claims) → a slim decision.
function decisionFrom(value, evidence) {
  const v = isObj(value) ? value : {};
  const e = isObj(evidence) ? evidence : {};
  const why = arr(v.why_it_stands_out)
    .map((w) => (isObj(w) ? clamp(w.headline || w.body, TEXT_MAX) : clamp(w, TEXT_MAX)))
    .filter(Boolean)
    .slice(0, MAX_LIST_ITEMS);
  const bestFor = arr(v.best_for)
    .map((b) => (isObj(b) ? clamp(b.label || b.tag, 80) : clamp(b, 80)))
    .filter(Boolean)
    .slice(0, MAX_LIST_ITEMS);
  const claims = claimsFrom(e.claims);
  return compact({
    summary: clamp(v.evidence_profile, TEXT_MAX),
    why,
    best_for: bestFor,
    grade: str(e.grade) ? e.grade.toUpperCase() : null,
    claims,
  });
}

function claimsFrom(raw) {
  const out = [];
  for (const c of arr(raw)) {
    if (!isObj(c)) continue;
    const text = clamp(c.claim_text || c.text, TEXT_MAX);
    if (!text) continue;
    out.push(
      compact({
        text,
        grade: str(c.evidence_grade || c.grade) ? String(c.evidence_grade || c.grade).toUpperCase() : null,
        citations: strList(c.source_refs || c.citations, MAX_CITATIONS, 300),
        concern: clamp(c.concern, 160),
        source_type: clamp(c.source_type, 80),
      })
    );
    if (out.length >= MAX_CLAIMS) break;
  }
  return out;
}

// ---- per-tool projectors ---------------------------------------------------------------------------------

// WHY AN EMPTY PAGE IS EMPTY — the note is a factual claim, so it has to be true.
//
// "No products matched this search." asserts something about the CATALOG, and an LLM agent relays it to the
// shopper as "no such products exist". This tier can produce an empty page three different ways and only one
// of them justifies that sentence:
//
//   no_match          — the upstream lane ran and genuinely matched nothing. The sentence is true.
//   filtered_out      — the upstream MATCHED, and this tier's own post-hoc filters (first-party sourcing,
//                       chain-resolvability) removed every row. The products exist; this tier will not show
//                       them. Saying "no products matched" here is a false negative the shopper acts on.
//   upstream_degraded — the lane did not answer successfully (ok:false / error envelope). Nothing was
//                       learned about the catalog at all.
//
// The reason is also emitted as a machine-readable `empty_reason` so an agent does not have to parse prose
// to tell a coverage gap from an absence.
const EMPTY_SEARCH_NOTES = {
  no_match: 'No products matched this search.',
  filtered_out:
    'Products matched this search, but none can be shown on this tier: every match was removed by the '
    + 'first-party sourcing and product-page resolvability filters. This is a coverage limit of this '
    + 'surface, not evidence that no such products exist.',
  upstream_degraded:
    'This search could not be completed — the catalog service returned a degraded response. No conclusion '
    + 'about the catalog can be drawn from this result; retry shortly.',
};

function emptySearchNote(emptyReason) {
  return EMPTY_SEARCH_NOTES[emptyReason] || EMPTY_SEARCH_NOTES.no_match;
}

// How many products one page of this tier shows, for the size the caller asked for.
function searchPageSize(limit) {
  return Math.min(MAX_SEARCH_RESULTS, Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_SEARCH_RESULTS);
}

function projectSearchCatalog(raw, { base = DEFAULT_PDP_BASE, limit, emptyReason } = {}) {
  const r = isObj(raw) ? raw : {};
  const cap = searchPageSize(limit);
  const products = arr(r.products)
    .map((p) => productSummary(p, base))
    .filter(Boolean)
    .slice(0, cap);
  const total = finiteNum(r.total);
  // `products` is always present (even []) for a stable shape; optional scalars are omitted when absent.
  // page_size is the effective REQUESTED page size (the cap applied), not the count on this page — so
  // clients paginating by total/page_size aren't skewed by a short final page. `returned` gives the count.
  return {
    products,
    page: finiteNum(r.page) || 1,
    page_size: cap,
    returned: products.length,
    ...(total != null ? { total } : {}),
    ...(products.length === 0
      ? {
          note: emptySearchNote(emptyReason),
          empty_reason: EMPTY_SEARCH_NOTES[emptyReason] ? emptyReason : 'no_match',
        }
      // The lane's one note about a page WITH products. Any other text it may carry stays off this tier.
      : r.note === closestName.CLOSEST_NAME_NOTE ? { note: closestName.CLOSEST_NAME_NOTE } : {}),
  };
}

function projectGetProduct(raw, { base = DEFAULT_PDP_BASE, emptyReason } = {}) {
  const r = isObj(raw) ? raw : {};
  const p = isObj(r.product) ? r.product : r;
  const summary = productSummary(p, base);
  // A lane that did not answer (e.g. a degraded 503 during a database outage) learned nothing about the
  // product: telling the caller "not found" would be a false verdict. Say it is temporarily unavailable.
  if (!summary) {
    return emptyReason === 'upstream_degraded'
      ? { note: 'Product is temporarily unavailable. Please retry shortly.' }
      : { note: 'Product not found.' };
  }
  const detail = { ...summary };
  const description = clamp(p.description, DESCRIPTION_MAX);
  if (description) detail.description = description;
  const images = imagesOf(p);
  if (images.length) detail.images = images;
  const ingredients = ingredientsOf(p);
  if (ingredients.length) detail.ingredients = ingredients;
  if (isObj(p.decision)) {
    const decision = decisionFrom(p.decision, p.decision.evidence);
    if (Object.keys(decision).length) detail.decision = decision;
  }
  // The live read's verdict on the price (UCP_LIVE_PRODUCT_READ=enforce only; off or shadow, absent), so a stored
  // fallback does not pass for a merchant-confirmed price. Undated: this tier serves no timestamps (§3), and its
  // read cache may replay a confirmed price (for its own clock, or until the price is 10 min old with the door cap
  // on), which the tool description says.
  const check = detail.price ? productPriceCheck(p) : null;
  if (check) {
    detail.price_check = compact({
      confirmed_with_merchant: check.live,
      market: check.market,
      // Only the reasons an agent can act on (state a market; this market is not priced). The rest are the
      // reader's internals, and this tier serves no diagnostics (§3).
      reason: !check.live && PUBLIC_PRICE_CHECK_REASONS.has(check.reason) ? check.reason : null,
    });
  }
  return compact(detail);
}

function projectGetIntel(raw, { base = DEFAULT_PDP_BASE } = {}) {
  const r = isObj(raw) ? raw : {};
  const productId = isObj(r.subject) ? publicIdFromRef(r.subject.id) : null;
  const sig = arr(r.signals)[0];
  const pivota_url = pivotaProductUrl(productId, base);
  const urlPart = pivota_url ? { pivota_url } : {};
  if (!isObj(sig)) {
    // intel:null must be PRESENT (honest "nothing reviewed"), so this shape is not compacted.
    return {
      product_id: productId,
      intel: null,
      note: 'No reviewed intelligence for this product yet.',
      ...urlPart,
    };
  }
  const decision = decisionFrom(sig.value, sig.evidence);
  return {
    product_id: productId,
    intel: compact({ ...decision, reviewed: true }),
    ...urlPart,
  };
}

function projectGetAlternatives(raw, { base = DEFAULT_PDP_BASE } = {}) {
  const r = isObj(raw) ? raw : {};
  const anchorId = isObj(r.subject) ? publicIdFromRef(r.subject.id) : null;
  const alternatives = arr(r.signals)
    .map((sig) => {
      if (!isObj(sig)) return null;
      const v = isObj(sig.value) ? sig.value : {};
      const related = isObj(v.related) ? v.related : {};
      const e = isObj(sig.evidence) ? sig.evidence : {};
      const priceAmt = finiteNum(related.price);
      const priceCurrency = str(related.currency);
      const ratio = isObj(v.price_comparison) ? finiteNum(v.price_comparison.price_ratio) : null;
      const productId = publicIdFromRef(related.ref);
      return compact({
        product_id: productId,
        brand: clamp(related.brand, 120),
        title: clamp(related.title, 200),
        relation: str(v.relation),
        // amount and currency travel together or not at all: a bare amount invites the reader to assume
        // the anchor's currency, which fabricates a price when they differ. The currency-free comparison
        // survives as price_vs_anchor.
        price: priceAmt != null && priceCurrency ? { amount: priceAmt, currency: priceCurrency } : null,
        price_vs_anchor: ratio != null ? formatRatio(ratio) : null,
        why: clamp(v.why, TEXT_MAX),
        tradeoffs: strList(v.tradeoffs, MAX_LIST_ITEMS),
        watchouts: strList(v.watchouts, MAX_LIST_ITEMS),
        grade: str(e.grade) ? e.grade.toUpperCase() : null,
        citations: strList(e.sources, MAX_CITATIONS, 300),
        pivota_url: pivotaProductUrl(productId, base),
      });
    })
    .filter(Boolean)
    .slice(0, MAX_ALTERNATIVES);
  // `alternatives` is always present (even []) for a stable shape.
  return {
    anchor: compact({ product_id: anchorId }),
    alternatives,
    ...(alternatives.length === 0 ? { note: 'No reviewed alternatives for this product yet.' } : {}),
  };
}

function formatRatio(ratio) {
  // ratio = candidate/anchor. 0.75 → "-25%", 1.2 → "+20%", 1.0 → "same price".
  const pct = Math.round((ratio - 1) * 100);
  if (pct === 0) return 'same price';
  return pct < 0 ? `${pct}%` : `+${pct}%`;
}

const PROJECTORS = Object.freeze({
  search_catalog: projectSearchCatalog,
  get_product: projectGetProduct,
  get_intel: projectGetIntel,
  get_alternatives: projectGetAlternatives,
});

/**
 * Project a public read tool's raw result to its slim public shape.
 * @param {string} toolName one of the four public read tools
 * @param {any} raw the sanitized result from the commerce surface
 * @param {{ base?: string, limit?: number }} [opts]
 * @returns {object} the slim, allowlisted public response
 */
function projectPublicReadResult(toolName, raw, opts = {}) {
  const projector = PROJECTORS[toolName];
  if (!projector) {
    // Unknown tool should never reach here (the surface allowlists first); fail closed to an empty object
    // rather than passing an unprojected (verbose) result through.
    return {};
  }
  return projector(raw, opts);
}

// ---- test-facing helpers (shared source of truth) --------------------------------------------------------

const ISO_TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/** Recursively collect any denylisted key names or ISO-timestamp string values present in an object. */
function findLeakedFields(value, denylist = DENYLIST_FIELDS, path = '$') {
  const leaks = [];
  const deny = new Set(denylist);
  const walk = (v, p) => {
    if (Array.isArray(v)) {
      v.forEach((item, i) => walk(item, `${p}[${i}]`));
      return;
    }
    if (isObj(v)) {
      for (const [k, val] of Object.entries(v)) {
        if (deny.has(k)) leaks.push(`${p}.${k}`);
        walk(val, `${p}.${k}`);
      }
      return;
    }
    if (typeof v === 'string' && ISO_TIMESTAMP_RE.test(v)) leaks.push(`${p} (timestamp: ${v})`);
  };
  walk(value, path);
  return leaks;
}

export {
  projectPublicReadResult,
  EMPTY_SEARCH_NOTES,
  projectSearchCatalog,
  projectGetProduct,
  projectGetIntel,
  projectGetAlternatives,
  productSummary,
  publicIdFromRef,
  findLeakedFields,
  DENYLIST_FIELDS,
  MAX_RESPONSE_BYTES,
  MAX_SEARCH_RESULTS,
  searchPageSize,
};
