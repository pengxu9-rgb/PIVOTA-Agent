/**
 * Phase 7b Step 1 — Canonical catalog search helper (data access only).
 *
 * Reads `catalog_products` with optional `catalog_skus` / `catalog_offers` from the
 * shared Pivota database, returning flattened canonical-chain rows. The SQL
 * is ported from pivota-backend's
 * `services/pivot_query_service.py:_fetch_canonical_search_rows` (Python
 * `:name` params translated to node-pg `$N`). Rank weights are kept identical
 * so canonical recall scores the same across the backend HTTP API and this
 * gateway helper.
 *
 * **Why this exists.** The gateway's existing `findProductsMulti` flow scans
 * `external_product_seeds` standalone and never reads `catalog_products`.
 * That made the entire pivota-backend
 * canonical-chain work (Phases 1, 2, 2-redo, 6, 7a, 7c, 8, 9, C-1/C-2/C-3)
 * invisible to live recall. Probe v13 (post category_path backfill on 3442
 * rows) confirmed: the data is correct but the gateway's recall path doesn't
 * touch it — pass-rate moved 0pp. See
 * `pivota-backend/docs/PHASE_7B_PLAN.md` for the full background.
 *
 * **Step 2 / Integration (NOT in this PR — codex pickup).** Wire this helper
 * into `findProductsMulti`'s candidate pipeline:
 *   1. Run `fetchCanonicalChainRows` in parallel with the existing seed scan.
 *   2. Dedupe by `product_key` — canonical wins over seed for the same key.
 *   3. Add telemetry (`canonical_raw_count`, `canonical_path_executed`,
 *      `canonical_dedupe_count`).
 *   4. Pin a probe v14 expectation: lipstick 0/9 → ≥6/9, overall ≥40%.
 *
 * The DB infra is already in place — codex's `9adbcf1d` (PIVOTA-Agent
 * `option-a/relax-direct-retrieval-attached-agent-seeds` branch) shipped
 * `resolveCatalogProductRefFromPivotaSignature` in `src/server.js` for the
 * PDP detail page, proving the gateway can read `catalog_products` via the
 * existing `query(sql, params)` function. This helper uses the same
 * dependency-injection pattern.
 *
 * Caller responsibilities:
 *   - Provide `deps.query` — a node-pg-style query function:
 *     `(sql, params) => Promise<{rows: object[]}>`.
 *   - Compute `categoryPathPrefix` upstream when the user query maps to a
 *     known category alias (matches the backend's
 *     `services/pdp_category_classifier.py:category_path_prefix_for_query`,
 *     e.g. "lipstick" → "beauty/makeup/lip/"). Pass `null`/`undefined` when
 *     there's no category match.
 *   - **Passing a prefix switches the helper into CATEGORY-BROWSE mode and
 *     the query-text predicate is DROPPED from the WHERE clause** — recall
 *     becomes "rows under the prefix", ranked, with `updated_at` as the
 *     effective tie-break inside a bucket. That is correct for browse
 *     surfaces and silently wrong for query-specific recall (the 2026-07-31
 *     skincare release-gate red, PR #1889). Because the switch is invisible
 *     at the call site, a caller passing a prefix MUST also declare
 *     `categoryMode: 'category_browse'` — the helper throws otherwise.
 *     `categoryMode` without a prefix is fine (text mode; browse intent
 *     simply had no bucket to browse).
 *   - Set `verticalSearch=true` for ingredient-anchored queries (e.g.
 *     "niacinamide serum") to also match SKU `visible_option_labels` /
 *     `ingredient_ids`. Default `false` for category / brand queries.
 */

'use strict';

const { buildCanonicalSearchQualitySql, storedNameNormEnabled } = require('./canonicalSearchQualitySql');
const { COLUMN: CLOSEST_NAME_COLUMN, RANK_REF: CLOSEST_NAME_RANK_REF, applyClosestName } = require('./searchClosestName');
const { storedFoldVerified } = require('./storedNameNormProbe');
const { activeCatalogProductSourceWhere, externalSeedUnavailableWhere } = require('./activeCatalogSourceSql');
const { currentCatalogListingSql, matchesListingSkuSql } = require('./catalogListingScopeSql');
const { currentOfferSql } = require('./catalogExpirySql');
const { OFFER_AVAILABILITY_TIER_SQL } = require('./offerAvailabilitySql');
const { seedProjectedOfferCurrencyGuardSql } = require('./seedSearchOfferScope');
const { queryWantsMultiProductSet } = require('./beautyRelevanceGate');
const logger = require('../logger');

const DEFAULT_LIMIT = 12;
const CANDIDATE_LIMIT_MIN = 25;
// NOTE: when the name-evidence arm is armed (SEARCH_NAME_EVIDENCE_ADMISSION), both caps are exceeded
// by exactly MAX_CARRIERS (searchNameEvidence.js): admitted rows take reserved slots so they never
// evict a row the category recalls. The overrun is bounded and pinned by
// tests/integration/search_name_evidence_admission_postgres.test.js.
const CANDIDATE_LIMIT_MAX = 200;
const ROW_LIMIT_MIN = 50;
const ROW_LIMIT_MAX = 500;

// How far past the caller's `limit` this query over-fetches, as env-tunable knobs. DEFAULTS ARE THE
// HISTORICAL 4x/6x — read the next paragraph before lowering them.
//
// Measured on prod 2026-08-05: the beauty direct-recall lane asks for limit=48, which becomes 192
// candidates and a 288-row cap; that query costs 1.9-5.5s and is 60-98% of the lane's 3.1-4.0s. Lowering
// the multipliers looks like free latency. It is not, for two reasons found in review:
//
//   1. "ORDER BY rank_score DESC keeps the best rows" IS NOT TRUE ON THE LANES THAT MATTER. In
//      category_browse mode the text predicate is dropped and categoryScore adds a flat +90 to every row
//      in the bucket, so rank_score is near-constant and ordering degenerates to the `updated_at DESC`
//      tie-break — see the 2026-07-30 restamp note above, which turned the release gate red by exactly
//      this mechanism. Cutting candidates there keeps the most RECENTLY UPDATED rows, not the most
//      relevant ones. Both production callers (beauty mainline, shopping non-beauty) use category_browse.
//   2. THE ROW COUNT IS NOT THE CANDIDATE COUNT. The outer join fans out over skus/offers, so the observed
//      234-288 rows come from 192 candidates. Those candidates then pass the caller's relevance gate at a
//      measured ~30-35%, i.e. 192 -> 58-67 products for a 48-product page. Halve the candidates and the
//      canonical leg supplies ~29-34 — it silently stops filling its own page, and the seed-leg merge
//      hides the shortfall.
//
// So the safe unit of headroom is CANDIDATES SURVIVING THE GATE, not rows: hold
// candidate_limit * survival >= the caller's limit. To cut cost without touching recall, reduce the row
// fan-out (e.g. the unfiltered offer join) rather than the candidate depth.
function multiplierFromEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}
const CANDIDATE_LIMIT_MULTIPLIER = multiplierFromEnv('CANONICAL_CHAIN_CANDIDATE_MULTIPLIER', 4);
const ROW_LIMIT_MULTIPLIER = multiplierFromEnv('CANONICAL_CHAIN_ROW_MULTIPLIER', 6);

// Generic words dropped from query token matching (tokenMatch mode) so they
// don't dominate the token-overlap score / pull in irrelevant rows.
const TOKEN_STOPWORDS = new Set([
  'the', 'for', 'with', 'and', 'from', 'best', 'buy', 'top', 'good', 'great',
  'your', 'our', 'new', 'all', 'any', 'that', 'this', 'are', 'how', 'what',
  'under', 'over', 'cheap', 'affordable', 'recommend', 'recommended', 'review',
  'reviews', 'vs', 'near', 'online', 'shop', 'store',
]);

function normalizeQuery(raw) {
  if (raw == null) return '';
  return String(raw).trim().toLowerCase();
}

// ADR-020 search-wiring slice: env-flag gate for the recall_doc match lane.
// Read PER CALL (not at module load) so ops can flip the flag on a running
// process without a restart. Default OFF — serving is byte-identical until
// the flag is explicitly enabled.
const RECALL_DOC_MATCH_FLAG_VALUES = new Set(['enabled', 'on', '1', 'true']);

function isRecallDocMatchEnabled(env = process.env) {
  return RECALL_DOC_MATCH_FLAG_VALUES.has(
    String(env.CANONICAL_CATALOG_RECALL_DOC_MATCH || '').trim().toLowerCase(),
  );
}

// Category-browse text UNION. A resolved category prefix used to REPLACE the
// query-text predicate outright (`whereClause` below): recall became "rows
// under the prefix", and the query the shopper typed contributed nothing to
// either the WHERE or — under rank v1 — the ORDER BY. That is the defect
// PR #1889 fixed on the ingredient-direct lane and never fixed on the
// mainline, and it fails in BOTH directions the catalog actually exhibits:
//
//   sparse/mis-aimed bucket — beautyTaxonomy.js measured on prod 2026-08-04:
//     "toner"   prefix beauty/skincare/tone/ -> BROWSE 0 rows, TEXT 48/48
//     "shampoo" prefix beauty/hair/          -> BROWSE 0 rows, TEXT 48/48
//     The bucket names a leaf the data does not use, so browse recalls
//     NOTHING while the products sit in plain sight under a text match.
//
//   over-broad bucket — "hair care" resolves to the PARENT prefix `beauty/`
//     (categoryPathParentPrefix of beauty/haircare), i.e. the whole beauty
//     catalog. categoryScore is a flat +90 across every one of those rows, so
//     rank_score is near-constant and the candidate cut keeps the most
//     RECENTLY UPDATED rows, not the ones the shopper asked for. The caller's
//     relevance gate then deletes all of them and the route answers
//     "No products matched this search."
//
// The union addresses the FIRST case: text matches are admitted even when the
// bucket is empty or mis-aimed. That is the half with prod measurements behind
// it (toner/shampoo above), and it is where this change does real work.
//
// TWO HONEST LIMITS, both found in review and neither yet closed:
//
//   * The second case is only PARTLY addressed. `categoryBrowseTextScore` keys
//     on $2, the whole lowered query, so for a multi-word browse query like
//     "hair care" essentially no title contains the literal phrase and the arm
//     contributes 0 — while the WHERE union adds nothing either, since every
//     candidate is already inside `beauty/`. Only tokenScore (max 2x25=50,
//     under the flat +90 category arm) differentiates there. The over-broad
//     bucket therefore still ranks close to arbitrarily; a per-token arm would
//     be the fix, and is deliberately not attempted here.
//
//   * "Additive to recall" is true of the WHERE and FALSE of the returned rows.
//     The category arm is still there, OR'd, so the admitted set is a strict
//     superset. But the candidate cut is a fixed LIMIT over a RE-RANKED
//     superset (see the ORDER BY in the candidate CTE), so a row admitted only
//     by a new arm can outscore and displace a bucket row that previously made
//     the cut — e.g. a 4/4 token-overlap row at 100 over a zero-overlap bucket
//     row at 90. This is a RERANKING change, not a pure recall add, and it
//     wants the prod row-diff discipline applied elsewhere in this file before
//     anyone calls it behaviour-preserving.
//
// SHIPS DARK (default OFF), like every other flag in this file — and not for
// the usual reason. This one gates a DEFECT fix, so flag-off is the broken
// behaviour and the instinct is to default it on. Review produced two reasons
// not to, neither of which is answerable without prod:
//
//   1. UNMEASURED PLAN. Browse mode now emits the full plain disjunction,
//      including two OR EXISTS on catalog_skus. This file's own prod EXPLAINs
//      put that shape at 3.2-3.9s / ~262k buffers, and at 6.9s once an
//      OR EXISTS forces the plan off the bitmap path. The candidate LIMIT sits
//      AFTER the WHERE and ORDER BY, so it bounds output size, not scan cost.
//      #1935 and #1900 both shipped on measured EXPLAINs; this lane serves most
//      beauty search and this repo has a standing history of pool exhaustion
//      from exactly this class of misestimate.
//   2. POSSIBLY A NO-OP END TO END. The caller's hard-constraint gate uses
//      `productMatchesCategoryPathPrefix` — byte-for-byte the same predicate as
//      the SQL category arm — and drops any product whose category_path does
//      not match as `category_mismatch`. That is precisely the set of rows this
//      union newly admits. Until someone measures how many survive the gate,
//      "shampoo returns shampoos" is a hypothesis, not a result.
//
// With the flag off the generated SQL is byte-identical to pre-union serving,
// verified across 49,152 flag/argument combinations, so merging this is inert.
//
// TO TURN IT ON: run an EXPLAIN ANALYZE on the browse+union statement for a
// prefix-resolving query, and run the toner/shampoo probes END TO END (not at
// the SQL layer) to confirm rows survive the caller gate. Then set
// CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION=on. Read per call, so it can be
// flipped on a running process and rolled back the same way.
//
// NOTE FOR WHOEVER FLIPS IT: the accompanying MCP-tier cache fix is live and
// unconditional. It is what addresses the 8/8 cold zeros actually measured on
// 2026-08-20; this flag addresses the separate never-rescuable class
// (`shampoo`, `conditioner`, `hair care`), which that measurement did not
// sample. Do not read a green zero-rate after the cache fix as evidence that
// this flag is unnecessary.
// Generous on BOTH sides, because this flag will be flipped by hand under time
// pressure in both directions: on during a recall incident, off if the plan
// regresses. Anything unrecognised (and unset, and blank) leaves it OFF.
const CATEGORY_BROWSE_TEXT_UNION_ON_VALUES = new Set([
  '1', 'true', 'yes', 'y', 'on', 'enabled', 'enable',
]);

function isCategoryBrowseTextUnionEnabled(env = process.env) {
  const raw = String(env.CANONICAL_CATALOG_CATEGORY_BROWSE_TEXT_UNION ?? '').trim().toLowerCase();
  return CATEGORY_BROWSE_TEXT_UNION_ON_VALUES.has(raw);
}

// CANDIDATE-KEY PREFILTER (default OFF). Read per call, like the flags above.
//
// Measured in prod 2026-09-26 (read-only EXPLAIN ANALYZE, gateway 3c9f16fd8): every category-browse
// query on the beauty mainline took 1.6-2.5s and ~330-375k shared buffers -- 1-token `toner` as much
// as 2-token `hair mask` -- and turning the text union OFF did not help (category-only: 1.6-3.9s).
// The cause is the plan shape, not the predicate: the only category_path index is partial
// (catalog_track = 'internal_merchant') while 94% of rows are external_seed, so nothing in the WHERE
// is indexable and the planner drives the candidate CTE from the OFFERS side -- every offer, a
// catalog_skus probe per offer, a catalog_products probe per product (the whole catalog), and only
// then the category/text predicate.
//
// With the flag on, that predicate is evaluated FIRST, in one pass over catalog_products alone, and
// the candidate CTE keeps only the matching product keys. Same prod run: toner 1.8s/332k -> 0.65s/50k,
// shampoo 1.6-1.8s -> 0.73-0.86s, hair mask 2.0-2.4s -> 1.35s, niacinamide toner 2.2-2.5s -> 1.6s.
const CANDIDATE_KEY_PREFILTER_ON_VALUES = new Set(['1', 'true', 'yes', 'on', 'enabled']);

function isCandidateKeyPrefilterEnabled(env = process.env) {
  const raw = String(env.CANONICAL_CATALOG_CANDIDATE_KEY_PREFILTER ?? '').trim().toLowerCase();
  return CANDIDATE_KEY_PREFILTER_ON_VALUES.has(raw);
}

// SINGLE PAYLOAD READ (default OFF). Read per call.
//
// product_payload is stored out of line (TOAST: 207MB against a 51MB heap in prod, 2026-09-26), and
// PostgreSQL re-fetches and re-decompresses an out-of-line value EVERY time an expression reads it --
// there is no per-row cache. The candidate CTE reads it up to ~8 times per row (4 source-unavailable
// checks, the 3-path product-family rank arm, more under a brand filter, which reads up to 11 paths),
// and prod EXPLAIN ANALYZE put that per-candidate evaluation at 25-30 shared buffers and 60-70% of the
// query once the candidate-key prefilter removed the catalog walk.
//
// With the flag on, the CTE joins `LATERAL (SELECT jsonb_path_query_first(p.product_payload, '$') AS
// product_payload OFFSET 0) pp` and its filter/rank fragments read `pp.product_payload` instead:
//   * jsonb_path_query_first(v, '$') returns v unchanged for every JSON value (and NULL for NULL), but
//     as a function RESULT it is an in-memory copy, so every later read is free. A plain pass-through
//     (`SELECT p.product_payload AS x`) would carry the TOAST pointer and change nothing -- measured.
//   * OFFSET 0 keeps the planner from flattening the subquery back into the per-reference form.
//   * The plain `p.product_payload` projection stays a pointer: carrying the decompressed value (up to
//     940KB for one prod row) through the pre-LIMIT sort would make the sort spill.
//   * The candidate-key prefilter's subquery is left alone: its inner `p` is a different row.
//   * It applies only when the candidate-key prefilter is on for the query (brand/merchant-scoped and
//     non-category queries keep the per-reference form); see the gate at the call site.
// Measured on a prod-scale local catalog: same outputs, 419k -> 60k buffers for the filter+rank reads.
const SINGLE_PAYLOAD_READ_ON_VALUES = new Set(['1', 'true', 'yes', 'on', 'enabled']);

function isSinglePayloadReadEnabled(env = process.env) {
  const raw = String(env.CANONICAL_CATALOG_SINGLE_PAYLOAD_READ ?? '').trim().toLowerCase();
  return SINGLE_PAYLOAD_READ_ON_VALUES.has(raw);
}

// `\b` before `p` keeps `np.product_payload` (the name-evidence carrier CTE) and similar aliases out.
function readPayloadOnce(fragment) {
  return String(fragment ?? '').replace(/\bp\.product_payload\b/g, 'pp.product_payload');
}

// RANK NARROW, FETCH WIDE (CANONICAL_CATALOG_NARROW_RANK, default off).
// The candidate CTE used to project every display column -- product_payload, description,
// freshness_json, the fashion fields -- for EVERY row the WHERE admitted, and carry them through the
// rank sort, the set-quota window and the cut. Prod EXPLAIN ANALYZE (2026-10-19, gateway-00735-koh's
// exact statements): a generic beauty query admits ~1,800-2,300 rows to keep 210, and that sort ran as
// an external merge spilling ~20MB to disk (1,422-3,469 temp blocks per statement), about 130 ms of a
// 900 ms statement on an otherwise idle primary.
// Flag on, the scoring CTE projects only what ranking and cutting read (product_key, the legacy
// updated_at tie-break, the set and name-evidence marks, rank_score); the cut happens on those narrow
// rows; and `candidate_products` re-reads the display columns for the survivors only, by primary key
// (catalog_products.product_key, catalog_merchants.merchant_id -- both unique, so the re-read is 1:1
// and adds or drops no row). Same rows, same order, same columns for everything downstream.
const NARROW_RANK_ON_VALUES = new Set(['1', 'true', 'yes', 'on', 'enabled']);

function isNarrowRankEnabled(env = process.env) {
  const raw = String(env.CANONICAL_CATALOG_NARROW_RANK ?? '').trim().toLowerCase();
  return NARROW_RANK_ON_VALUES.has(raw);
}

// WHEN THE SERVED PRICE WAS LAST READ, taken off the served offer row as
// `catalog_offers.price_checked_at`, a column the backend has yet to add.
//
// NOT `updated_at`, which is a row-write stamp. Suppression, currency/market backfills,
// vocabulary repairs, dedupe merges, and a seed merge that re-read no price all set it to NOW().
// Measured on prod 2026-09-28 over the 59,877 served offers:
//   * 50,776 (85%) share their stamp minute with at least 100 other rows (bulk ingest and
//     backfills);
//   * 22,530 have a seed price read NEWER than their stamp.
// Read as an as-of, it would call a backfilled price fresh and a re-read one stale.
//
// OFF means the SQL never names the column. Until the backend migration is applied in prod, a
// reference to it would fail every canonical query, so the flag gates the reference itself,
// not just what the mapper publishes.
function isServedPriceAsOfEnabled(env = process.env) {
  const raw = String(env.CANONICAL_CATALOG_SERVED_PRICE_AS_OF ?? '').trim().toLowerCase();
  return SINGLE_PAYLOAD_READ_ON_VALUES.has(raw);
}

// Whether a WHERE fragment reads ONLY the candidate row `p` (plus aliases it declares itself, e.g. an
// EXISTS over catalog_skus correlated on p). Only such a predicate can be moved into
// `SELECT p.product_key FROM catalog_products p WHERE ...` unchanged: the inner `p` then shadows the
// outer one, and because product_key is the primary key, `p.product_key = ANY(<keys>)` holds for
// exactly the rows the predicate held for. A reference to the merchants join (`m.merchant_name`, the
// plain text clause) or any other outer alias would silently re-bind or break, so it is refused and
// the WHERE is left as it was. String literals are dropped before scanning so that a dotted value
// ('external_seed.source_unavailable.v1') is not read as a qualifier -- refusing is always safe,
// accepting wrongly is not.
function whereReadsOnlyCandidateRow(whereSql) {
  const sql = String(whereSql || '').replace(/'(?:[^']|'')*'/g, "''");
  const declared = new Set(['p']);
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+[a-z_][a-z0-9_.]*\s+(?:AS\s+)?([a-z_][a-z0-9_]*)/gi)) {
    declared.add(m[1].toLowerCase());
  }
  for (const m of sql.matchAll(/\b([a-z_][a-z0-9_]*)\.(?=[a-z_"])/gi)) {
    if (!declared.has(m[1].toLowerCase())) return false;
  }
  return true;
}

// ADR-020 rank-recalibration slice: env-flag gate for rank v2 (match-quality
// dominance over provenance) + the market-exemption fix for
// pdp_scope='multi_merchant_canonical'. Same per-call read discipline as
// CANONICAL_CATALOG_RECALL_DOC_MATCH above — read per call so ops can flip it
// on a running process. Default OFF — flag-off SQL and params are
// byte-identical to the pre-slice behaviour.
const RANK_V2_FLAG_VALUES = new Set(['enabled', 'on', '1', 'true']);

// Class 4 (recall-lane assessment): deterministic serving tie-break.
// `updated_at DESC` as the rank tie-break means any bulk restamp of catalog
// rows reshuffles serving order wherever rank_score ties are broad — which is
// how the 2026-07-30 restamp of 3,824 skincare rows turned the release gate
// red with no code change (category-bucket mode had near-constant rank_score,
// so ordering degenerated to recency). Under this flag the tie-break becomes
// `product_key` — arbitrary but FIXED, so data jobs can never reorder results
// whose rank is equal. Freshness stops influencing equal-rank ordering by
// design: that influence is the instability. Default off; flip alongside
// CANONICAL_CATALOG_RANK_V2 (both reorder all canonical searches — soak as
// one change).
const DETERMINISTIC_TIEBREAK_FLAG_VALUES = RANK_V2_FLAG_VALUES;

function isDeterministicTiebreakEnabled(env = process.env) {
  return DETERMINISTIC_TIEBREAK_FLAG_VALUES.has(
    String(env.CANONICAL_CATALOG_DETERMINISTIC_TIEBREAK || '').trim().toLowerCase(),
  );
}

function isRankV2Enabled(env = process.env) {
  return RANK_V2_FLAG_VALUES.has(
    String(env.CANONICAL_CATALOG_RANK_V2 || '').trim().toLowerCase(),
  );
}

// ADR-020 phase 1: product-form agreement.
//
// THE DEFECT, MEASURED ON PROD 2026-08-07. Token overlap counts tokens without
// asking what any of them MEAN, so a match on the query's product-form noun is
// worth exactly as much as a match on a generic material or attribute word.
// For "lightweight gel moisturizer for acne-prone skin" only 13 live US rows
// clear the token WHERE arm (overlap >= 3) and TWELVE of them tie at exactly
// 75 — the real gel moisturizers tied with a facial toner, a sheet mask, a
// cleanser and two bundles, all of which match {acne, prone, skin}. With the
// score tied, product_key ASC picks the cut, and 4 of the 8 served rows were
// the wrong kind of product.
//
// WHY NOT IDF. The obvious fix is to weight tokens by inverse document
// frequency, and it was measured before being rejected: it does not help here
// and mildly hurts. The rarest token in that query is "prone" (df=10) — half
// of the attribute "acne-prone" and semantically worthless — while the form
// noun "moisturizer" sits at df=192. IDF therefore promotes the sheet mask,
// the bundle and the toner into positions 2-4. Measured relevant-in-top-8:
// flat 5/8, IDF 5/8, form agreement 8/8.
//
// WHAT THIS ARM DOES. When the query names a product form, rows whose TITLE
// carries that same form get +60 — enough to clear a two-token overlap
// difference (50) but deliberately below the coverage (+80) and title-phrase
// (+120) arms, so a genuine phrase match still wins.
//
// Default OFF. Note the #1933 lesson: a rank fix that rides an unrelated flag
// sits dark in prod. This has its own flag and must be enabled explicitly.
const FORM_AGREEMENT_FLAG_VALUES = RANK_V2_FLAG_VALUES;

function isFormAgreementEnabled(env = process.env) {
  return FORM_AGREEMENT_FLAG_VALUES.has(
    String(env.CANONICAL_CATALOG_FORM_AGREEMENT || '').trim().toLowerCase(),
  );
}

// The FLAG-DERIVED params the buyable beauty mainline passes to
// fetchCanonicalChainRows, which a replica lane (the recall-parity harness)
// must mirror to measure the same thing. Read per call, like every other flag
// here, so ops can flip a flag on a running process and the next measurement
// reflects it.
//
// SCOPE — this does NOT make a caller equivalent to the mainline, and must not
// be read as doing so. It carries only params fixed by configuration. The
// mainline additionally passes QUERY-DERIVED params that no static config can
// supply: categoryPathPrefix + categoryMode='category_browse' (which drops the
// query text entirely and is the mode most beauty traffic takes),
// verticalSearch, brandFilter, and includeSkuOffers. A harness spreading this
// still measures TEXT mode; that divergence is real and documented in
// reports/adr020_phase1_acceptance_rebaseline_2026-08-07.md rather than
// papered over here.
// The mainline's own parser, imported rather than re-implemented. Using this
// file's RANK_V2_FLAG_VALUES here would be a different parser wearing the same
// name: it accepts `enabled` (which parseBooleanEnv rejects) and rejects
// `yes`/`y` (which parseBooleanEnv accepts). Since every sibling flag in THIS
// file is spelled `enabled`, an operator setting
// PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED=enabled would get a dark lane in
// prod and a harness confidently stamping token_match:true — the instrument
// defect this helper exists to prevent, inverted and self-certifying.
const { parseBooleanEnv } = require('../api/gateway/access/invokeAuthEmergencyFallback');

/**
 * Did the product-form arm actually FIRE for this query?
 *
 * A bare flag stamp is not enough for this arm, unlike its siblings: it is
 * query-conditional, so CANONICAL_CATALOG_FORM_AGREEMENT=enabled says only that
 * it *could* fire. Three conditions must hold — the flag, rank v2 (which gates
 * the whole v2 block, and whose absence would reproduce #1933: a rank change
 * live but inert), and the query naming a form this lexicon covers. Stamping
 * the flag alone would report true across the entire lane, and the soak could
 * not be sliced to the requests actually reordered — the same failure the
 * sargable stamp one lane over already warns about.
 *
 * Serving lanes should AND this with their own per-request conditions, the way
 * canonical_sargable_text_where does.
 */
function formAgreementEffectiveFor(queryText, env = process.env) {
  if (!isFormAgreementEnabled(env) || !isRankV2Enabled(env)) return false;
  return queryFormTitlePatterns(buildSignificantTokens(normalizeQuery(queryText))).length > 0;
}

function mainlineLaneConfig(env = process.env) {
  return {
    // Same parser AND same fallback as src/server.js for each.
    tokenMatch: parseBooleanEnv(env.PIVOT_BEAUTY_MAINLINE_TOKEN_MATCH_ENABLED, false),
    // #1935: the sargable text WHERE. Added here within hours of landing on the
    // mainline, which is the point — this helper exists because that lag is
    // where the instrument silently stops measuring the system. The sargable
    // form DROPS three WHERE arms, so it changes recall, not just plan shape:
    // a harness without it measures a different candidate set.
    sargableTextWhere: parseBooleanEnv(
      env.PIVOT_BEAUTY_MAINLINE_SARGABLE_TEXT_WHERE_ENABLED,
      false,
    ),
  };
}

// Product forms: QUERY token -> the patterns that identify that form in a
// TITLE. The two sides are deliberately allowed to differ, because shoppers and
// merchandisers do not use the same words.
//
// TEXTURE AND FORMAT WORDS ARE EXCLUDED (gel, cream, oil, balm, powder, mist,
// stick, water, milk, foam, spray). They modify a form noun far more often than
// they are one, and including them would defeat the arm: "gel" is in
// "lightweight gel moisturizer", so a "Heartleaf Soothing Gel MASK" would
// collect the boost — exactly the row this arm exists to demote.
//
// "FRAGRANCE" IS THE CASE THAT PROVES THE TWO SIDES MUST DIFFER. It is a
// category word: real perfumes are titled "Eau de Parfum", while the titles
// that literally contain "fragrance" are body mists and layering balms.
// Measured on prod 2026-08-07 for "woody fragrance under $80": enabling
// tokenMatch dropped this query from 3 relevant results to 0, because the
// +25/token arm promoted five "Find Comfort Body & Hair Fragrance Mist" rows
// over Tom Ford's Oud Wood / Tobacco Vanille / Black Orchid Eau de Parfum —
// none of which contain the token "fragrance" at all. Mapping the query token
// to parfum/cologne/perfume (and NOT to "fragrance") boosts the actual
// perfumes and leaves the mists alone.
//
// UNDER-INCLUSION IS NOT FREE — an earlier version of this comment claimed it
// was, and that was wrong in a way worth stating. A form absent from the map
// means the arm never fires for that query, so ordering is unchanged: monotone
// BETWEEN queries. But once the arm fires, every row whose title the patterns
// miss is relatively demoted by 60. Measured over the 247 titles in the
// acceptance corpus, 21% carry no form-vocabulary word at all — "1025 Dokdo
// Cream", "Beauty of Joseon Dynasty Cream", "Plum Plump Hyaluronic Cream" are
// real moisturizers with no form noun in the title, and the unlabelled cohort
// is brand-correlated (K-beauty naming conventions). A narrow vocabulary
// therefore ranks by merchandiser naming convention rather than by merit,
// which is the defect class the neutrality note further down this file exists
// to forbid.
//
// So: keep the TITLE side as wide as the evidence supports, and keep it in
// step with FORM_PATTERNS in scripts/lib/adr020_recall_relevance.cjs, which is
// the authoritative form vocabulary. Over-inclusion on the QUERY side is still
// unsafe (see "gel" and "fragrance" above); the two sides are separate.
const PRODUCT_FORM_TITLE_PATTERNS = new Map([
  // SCOPE: only forms the acceptance corpus actually exercises. 18 further
  // entries (toner, mask, essence, blush, primer, shampoo, ...) were removed
  // rather than shipped unmeasured — this corpus cannot falsify them, and the
  // one that was checked misfired: 'mask' boosted six TIRTIR cushion
  // foundations, whose line is literally titled "Mask Fit Red Cushion". Adding
  // a form here should come with a query that exercises it.
  // skincare — query word and title word coincide
  ['cleanser', ['cleanser']],
  // Widened toward FORM_PATTERNS in the rubric: "1025 Dokdo Cream" and
  // "Dynasty Cream" are moisturizers whose titles never say "moisturizer".
  ['moisturizer', ['moisturizer', 'moisturiser', 'moisture cream', 'water gel', 'gel cream', 'lotion', 'emulsion']],
  ['moisturiser', ['moisturizer', 'moisturiser', 'moisture cream', 'water gel', 'gel cream', 'lotion', 'emulsion']],
  ['serum', ['serum', 'ampoule']],
  // NOT 'spf': it is stamped across complexion titles ("Tinted Moisturizer
  // SPF 30", "Flawless Foundation SPF 15"), so it would boost foundations for
  // a sunscreen query. Per the monotonicity rule, under-include.
  // 'spf' stays OUT (stamped across complexion titles), but the sun-care
  // nouns the rubric recognises are in: "Airy Sun Stick SPF 50+" is a
  // sunscreen whose title never says "sunscreen".
  ['sunscreen', ['sunscreen', 'sun cream', 'sun stick', 'sun milk', 'sun fluid', 'uv protector', 'uv shield']],
  // makeup
  ['lipstick', ['lipstick']],
  ['mascara', ['mascara']],
  ['eyeshadow', ['eyeshadow', 'eye shadow']],
  ['foundation', ['foundation']],
  ['concealer', ['concealer', 'corrector']],
  ['palette', ['palette']],
  ['cushion', ['cushion']],
  // fragrance — query vocabulary and title vocabulary diverge; see above
  // 'perfume' is NOT a title pattern. Wearable fragrance is titled "Eau de
  // Parfum"; the titles that literally say "Perfume" are a body-cream line and
  // a reed diffuser ("Perfume Diffuser 3 set"). Including it ranked those
  // above Tom Ford. Same lesson as 'fragrance', one level down.
  ['fragrance', ['parfum', 'cologne']],
  ['perfume', ['parfum', 'cologne']],
  ['parfum', ['parfum', 'cologne']],
  ['cologne', ['cologne', 'parfum']],
  // hair / body
]);

// ADR-020 / issue #1927: multi-product set diversity.
//
// THE DEFECT, MEASURED ON PROD 2026-08-07. Every rank arm that carries text
// signal needs a LITERAL match — the two phrase arms (+120 title, +60
// recall_doc) need the WHOLE query contiguous, and the coverage arm (+80)
// needs EVERY significant token. On a 5-6 token natural-language query none of
// them fires for any candidate, so on the lanes that also run without
// tokenMatch the ladder goes completely inert. Measured for "lightweight gel
// moisturizer for acne-prone skin" (mainline lane params, rank v2 + recall_doc
// on): all 192 candidates scored EXACTLY 20 — the flat
// multi_merchant_canonical arm and nothing else. With the score constant,
// every ordering decision falls to the tie-break, and the tie-break
// (product_key ASC) knows nothing about what a row IS.
//
// WHY THAT SURFACES AS BUNDLES. product_key ASC is not a neutral sample of the
// tied pool — it is alphabetical, and key-space is clustered by source, so the
// cut lands in whichever corner sorts first. Measured on the same query: the
// matched pool was 4,780 rows and 17.8% set_or_collection (the catalog base
// rate), but the 192-row candidate cut came back 47% sets. The bundles did not
// outrank anything; they won an arbitrary tie-break, and 43 candidate slots
// that singles would have taken went to sets. Both singles named in #1927 were
// in the matched pool and lost the cut.
//
// THE FIX IS TWO-PART, because the two symptoms have different causes:
//   1. QUOTA AT THE CUT (SQL, below). Within a tie group, sets past
//      `candidate_limit * SET_QUOTA_SHARE` sort behind everything else, so they
//      lose the LIMIT $3 cut to singles. Restores the pool's own composition to
//      the candidate set: 91/192 sets -> 48/192 on the measured query.
//   2. WINDOW CAP AT THE HEAD (JS, applyMultiProductSetTopCap). The quota does
//      not touch the FIRST sets, so the top-8 stayed at 4/8 sets after step 1
//      alone. The cap holds sets to MULTI_PRODUCT_SET_TOP_CAP_MAX per rolling
//      window of MULTI_PRODUCT_SET_TOP_CAP_WINDOW.
//
// NEITHER PART CAN OVERRIDE A REAL MATCH. Both are strictly TIE-GROUP SCOPED —
// they only reorder rows whose rank_score is EQUAL, i.e. they replace an
// arbitrary tie-break with an informed one and can never move a row past a row
// that genuinely scored differently. When the ladder fires the way it is
// supposed to ("gentle cleanser" -> [140] Water Bank Gentle Gel Cleanser) the
// matching rows sit in higher tie groups and are untouched, set or not.
//
// AND NEITHER RUNS WHEN THE SHOPPER ASKED FOR A SET. queryWantsMultiProductSet
// (the vocabulary already used by the serving-layer demotion in server.js —
// same regex, one home) exempts "gift set", "starter kit", "discovery",
// "routine". Note "easy to pack for travel" is a SIZE intent, not a
// multi-product one, and is deliberately NOT in that vocabulary.
//
// Default OFF, per the ordering-change discipline this file already follows
// for CANONICAL_CATALOG_RANK_V2 / _DETERMINISTIC_TIEBREAK: flag off emits
// byte-identical SQL and returns the driver's rows untouched.
const SET_DIVERSITY_FLAG_VALUES = RANK_V2_FLAG_VALUES;

function isSetDiversityEnabled(env = process.env) {
  return SET_DIVERSITY_FLAG_VALUES.has(
    String(env.CANONICAL_CATALOG_SET_DIVERSITY || '').trim().toLowerCase(),
  );
}

// The family value that means "this row is several products sold together".
// Written by the sync path and backfilled across the catalog by PR #1928
// (prod 2026-08-07: 2,000 set_or_collection of 11,820 live external_referral
// rows; 617 still unclassified).
const MULTI_PRODUCT_SET_FAMILY = 'set_or_collection';

// Share of the candidate budget sets may hold. 0.25 sits deliberately ABOVE
// the 17.8% measured pool rate: the quota is a ceiling on the pathological
// case, not a target, so on a normally-composed pool it never binds and the
// candidate set is byte-identical to flag-off.
const MULTI_PRODUCT_SET_QUOTA_SHARE = 0.25;

// Rolling head cap: at most 2 sets in any 8 consecutive served rows.
const MULTI_PRODUCT_SET_TOP_CAP_WINDOW = 8;
const MULTI_PRODUCT_SET_TOP_CAP_MAX = 2;

// Read product_family out of the payload JSON, in the same precedence order as
// every other reader (server.js resolveCatalogProductRef, pdpBuilder.js,
// pdpSchemaProfile.js). The two eps.seed_data fallbacks those readers also
// consult need a join this query does not have; they are the last resort for a
// row whose payload carries nothing, and a row with no family is simply not
// treated as a set (fail-open — an unclassified row keeps today's ordering).
//
// STAYS IN JSON, NO MIGRATION. This expression appears ONLY in the candidate
// CTE's projection and the window that orders it — never in a WHERE clause —
// so it runs over rows the text predicate already admitted and no index on it
// would be usable. Measured on prod (EXPLAIN ANALYZE, "lightweight gel
// moisturizer for acne-prone skin"): planner cost 159,387 -> 159,723 (+0.2%),
// execution 3,404ms -> 3,321ms. The plan already sorts the full matched set,
// so the WindowAgg rides along free. Promoting product_family to an indexed
// column becomes worth doing when something FILTERS on it — the user-facing
// "Sets & Kits" facet — not for this.
const PRODUCT_FAMILY_SQL = `COALESCE(
          p.product_payload->>'external_seed_product_family',
          p.product_payload->>'product_family',
          p.product_payload->'external_seed_product_kind'->>'family',
          ''
        )`;

/** Is this returned row a multi-product set? Mirrors PRODUCT_FAMILY_SQL. */
function rowIsMultiProductSet(row) {
  const raw = row && row.product_payload;
  let payload = raw;
  if (typeof raw === 'string') {
    try {
      payload = JSON.parse(raw);
    } catch {
      return false;
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const family =
    payload.external_seed_product_family ||
    payload.product_family ||
    (payload.external_seed_product_kind && payload.external_seed_product_kind.family) ||
    '';
  return String(family).trim().toLowerCase() === MULTI_PRODUCT_SET_FAMILY;
}

function sameRankScore(left, right) {
  const a = Number(left && left.rank_score);
  const b = Number(right && right.rank_score);
  if (Number.isFinite(a) && Number.isFinite(b)) return a === b;
  return (left && left.rank_score) === (right && right.rank_score);
}

/**
 * Hold multi-product sets to `maxPerWindow` per rolling window of
 * `windowSize` served rows.
 *
 * DEMOTES, NEVER DROPS: every input row is in the output exactly once, so
 * callers' counts and pagination are unchanged. Reordering happens strictly
 * INSIDE a run of equal rank_score — a deferred set is swapped with a later
 * single from its OWN tie group, so a row can never cross a genuine score
 * boundary in either direction. A tie group with no singles left to promote
 * emits its sets in the order it received them.
 *
 * Pure; exported for tests and the dry-run harness.
 *
 * @returns {{rows: object[], deferred_count: number}}
 */
function applyMultiProductSetTopCap(rows, options = {}) {
  const windowSize = Math.max(1, Math.floor(Number(options.windowSize) || MULTI_PRODUCT_SET_TOP_CAP_WINDOW));
  const maxPerWindow = Math.max(0, Math.floor(
    Number.isFinite(Number(options.maxPerWindow))
      ? Number(options.maxPerWindow)
      : MULTI_PRODUCT_SET_TOP_CAP_MAX,
  ));
  const input = Array.isArray(rows) ? rows : [];
  if (input.length < 2) return { rows: input, deferred_count: 0 };

  const out = [];
  let deferredCount = 0;
  let groupStart = 0;
  while (groupStart < input.length) {
    let groupEnd = groupStart + 1;
    while (groupEnd < input.length && sameRankScore(input[groupEnd], input[groupStart])) groupEnd += 1;
    const pending = input.slice(groupStart, groupEnd);
    while (pending.length > 0) {
      // Window is counted over GLOBAL output positions, not per group — "at
      // most 2 sets in the top 8" is a statement about the served page.
      const setsInWindow = out
        .slice(Math.max(0, out.length - (windowSize - 1)))
        .filter(rowIsMultiProductSet).length;
      let pick = 0;
      if (rowIsMultiProductSet(pending[0]) && setsInWindow >= maxPerWindow) {
        const alternative = pending.findIndex((row) => !rowIsMultiProductSet(row));
        if (alternative > 0) {
          pick = alternative;
          deferredCount += 1;
        }
      }
      out.push(pending.splice(pick, 1)[0]);
    }
    groupStart = groupEnd;
  }
  return { rows: out, deferred_count: deferredCount };
}

/**
 * Query tokens -> the deduped TITLE patterns for whatever product forms they
 * name. Empty when the query names no form (the arm then does not fire at all).
 *
 * buildSignificantTokens splits on whitespace only and does no stemming, so a
 * raw Map lookup silently misses the most ordinary phrasings — measured:
 * "moisturizer," (one comma) and "best moisturizers" (plural) both yielded no
 * form. Strip non-letters and try a naive singular before giving up. This is
 * deliberately local to the form lookup rather than a change to
 * buildSignificantTokens, which is shared with the token WHERE and coverage
 * arms and would alter recall if it started stripping punctuation.
 */
function queryFormTitlePatterns(tokens) {
  const patterns = [];
  for (const raw of Array.isArray(tokens) ? tokens : []) {
    const token = String(raw || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!token) continue;
    const hit =
      PRODUCT_FORM_TITLE_PATTERNS.get(token) ||
      (token.endsWith('es') ? PRODUCT_FORM_TITLE_PATTERNS.get(token.slice(0, -2)) : null) ||
      (token.endsWith('s') ? PRODUCT_FORM_TITLE_PATTERNS.get(token.slice(0, -1)) : null);
    if (hit) patterns.push(...hit);
  }
  return [...new Set(patterns)];
}

// Significant query tokens: length >= 3, stopwords dropped, deduped, capped
// at 6. Shared by the tokenMatch lane (WHERE overlap + *25 rank bonus) and the
// rank-v2 all-token-coverage arm so both see the same tokenization.
function buildSignificantTokens(lowered) {
  return Array.from(
    new Set(
      lowered
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3 && !TOKEN_STOPWORDS.has(t)),
    ),
  ).slice(0, 6);
}

// Max LIKE patterns sent to the recall_doc LIKE ANY arm. Mirrors the seed
// lane's cap discipline (the since-deleted findProductsExternalSeedDirectRetrieval
// capped its variant patterns at 12); 16 leaves headroom for phrase + bigrams + tokens.
const RECALL_DOC_PATTERN_CAP = 16;

/**
 * Build the `%…%` LIKE patterns for the recall_doc match lane from the user
 * query. Pure function; mirrors the external-seed lane's approach
 * (search_text LIKE ANY over token patterns — see
 * buildExternalSeedRecallLikePredicate in externalSeedRecall.js; its old
 * caller derived patterns from injected tokenizers so it was not reusable here).
 *
 * Emits, in order, deduped and capped at RECALL_DOC_PATTERN_CAP:
 *   1. the lowered full phrase,
 *   2. adjacent-token bigrams over the raw token sequence (kept verbatim —
 *      recall_doc is matched with LIKE, so a bigram must appear contiguously;
 *      dropping stopwords first would build patterns that can never match),
 *   3. single significant tokens of length >= 4 (stopwords excluded so
 *      generic words like "best"/"cheap" don't fan out the recall set).
 *
 * recall_doc is stored lower()ed (migration 058), so every pattern is
 * lowercased for a case-insensitive match without an ILIKE (which would
 * defeat the trigram index's LIKE support).
 */
function buildRecallDocMatchPatterns(rawQuery) {
  const lowered = normalizeQuery(rawQuery);
  if (!lowered) return [];
  const patterns = [];
  const seen = new Set();
  const push = (text) => {
    const t = String(text || '').trim();
    if (!t) return;
    const pattern = `%${t}%`;
    if (seen.has(pattern) || patterns.length >= RECALL_DOC_PATTERN_CAP) return;
    seen.add(pattern);
    patterns.push(pattern);
  };
  push(lowered);
  const tokens = lowered.split(/\s+/).map((t) => t.trim()).filter(Boolean);
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  for (const token of tokens) {
    if (token.length >= 4 && !TOKEN_STOPWORDS.has(token)) push(token);
  }
  return patterns;
}

function clampLimit(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeBrandFilterTerm(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectBrandFilterValues(value, out = []) {
  if (value == null) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectBrandFilterValues(item, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const key of ['canonical', 'brand', 'alias', 'name', 'label', 'merchant_name', 'brand_key']) {
      if (value[key] == null) continue;
      const raw = key === 'brand_key'
        ? String(value[key]).replace(/_/g, ' ')
        : value[key];
      collectBrandFilterValues(raw, out);
    }
    return out;
  }
  out.push(value);
  return out;
}

function buildBrandFilterTerms(brandFilter) {
  const terms = [];
  const seen = new Set();
  const push = (value) => {
    const normalized = normalizeBrandFilterTerm(value);
    if (!normalized || normalized.length < 3 || seen.has(normalized)) return;
    seen.add(normalized);
    terms.push(normalized);
  };
  for (const value of collectBrandFilterValues(brandFilter, [])) {
    push(value);
  }
  return terms.slice(0, 6);
}

/**
 * Core entrypoint. Returns an array of flattened canonical-chain rows
 * (one per `catalog_offers` row, joined with its product + sku + merchant).
 * Returns `[]` for an empty/whitespace query.
 *
 * @param {object} args
 * @param {string} args.query              The user-facing search text.
 * @param {string} [args.merchantId]       Optional. Restrict to a single merchant.
 * @param {string} [args.categoryPathPrefix] Optional. e.g. 'beauty/makeup/lip/'.
 * @param {boolean} [args.verticalSearch]  When true, also search SKU
 *                                         visible_option_labels + ingredient_ids
 *                                         (mirrors the backend's vertical_where).
 * @param {boolean} [args.includeSkuOffers] Optional. Join SKU/offer rows for
 *                                          downstream offer-aware callers.
 *                                          Default false keeps recall on the
 *                                          product-level indexed path.
 * @param {string|object|Array} [args.brandFilter] Optional. Restrict recall to
 *                                          a known brand/alias. Intended for
 *                                          brand_browse and brand_category
 *                                          contracts so category recall does
 *                                          not degrade into generic category
 *                                          browse.
 * @param {string} [args.marketId]         Optional. The user's market (e.g.
 *                                          'US', 'KR', 'JP'). When provided,
 *                                          Path B mirrored rows whose source
 *                                          seed has a non-matching market are
 *                                          excluded. Path A merchant rows and
 *                                          Path C canonical-scope rows pass
 *                                          through regardless. When null/unset,
 *                                          no market filter is applied (legacy
 *                                          behaviour). Mirrors the market
 *                                          filter on the external-seed-direct
 *                                          path (queryBeautyExternalSeedRowsFast
 *                                          in server.js: AND market = $1).
 * @param {number} [args.limit]            Recall depth (default 12). NOT a final row cap: it is
 *                                         multiplied into candidate_limit and row_limit (see the
 *                                         over-fetch note), and the outer join fans out over
 *                                         skus/offers, so the returned row count routinely
 *                                         exceeds it several times over.
 * @param {boolean} [args.sargableTextWhere] Optional (tokenMatch callers only).
 *                                          Opt the buyable (serving_eligible)
 *                                          lane into the citable sargable text
 *                                          WHERE: every disjunct trigram-
 *                                          bitmap-able (title/brand/token/
 *                                          recall_doc), dropping the
 *                                          merchant_name, source_product_id,
 *                                          and sku/vertical OR-EXISTS recall
 *                                          arms (rank arms unaffected). See
 *                                          the citableSargableLane comment for
 *                                          the measured plans.
 * @param {boolean} [args.priceReadAt]    Also read when the served offer's price was last
 *                                          read (`price_checked_at`), whatever
 *                                          CANONICAL_CATALOG_SERVED_PRICE_AS_OF says.
 * @param {function} [args.deps.query]     pg-style query function. Required.
 * @param {object} [args.offerScope]      MAIN shopping constraints, applied before
 *                                          candidate LIMIT and to the selected offer:
 *                                          markets, inStockOnly, optional native
 *                                          currency, priceRanges from budget policy.
 *                                          Null preserves other callers' SQL behavior.
 * @returns {Promise<Array<object>>}
 */
async function fetchCanonicalChainRows(args = {}) {
  // ARMED BUT THE COLUMN IS MISSING DEGRADES, IT NEVER 503s. Armed early, a deferred schema_guard
  // heal, or a rolled-back migration 246 all make Postgres reject the statement (42703), and the
  // beauty mainline rethrows that as a 503 on every find_products_multi. So the same query runs once
  // more without the column, and the as-of stays off for SERVED_PRICE_AS_OF_RETRY_MS before it is
  // tried again: cards lose price_as_of, never the price.
  const wantsPriceReadAt = isServedPriceAsOfEnabled() || args.priceReadAt === true;
  if (!wantsPriceReadAt || Date.now() < servedPriceAsOfState.unavailableUntil) return queryCanonicalChainRows(args, { priceAsOf: false });
  try {
    return await queryCanonicalChainRows(args, { priceAsOf: true });
  } catch (err) {
    if (!isMissingPriceCheckedAtColumn(err)) throw err;
    servedPriceAsOfState.unavailableUntil = Date.now() + SERVED_PRICE_AS_OF_RETRY_MS;
    logger.warn(
      { event: 'canonical_served_price_as_of_unavailable', retry_ms: SERVED_PRICE_AS_OF_RETRY_MS, error: err.message },
      'the price read date is wanted but catalog_offers.price_checked_at is missing; serving without it',
    );
    return queryCanonicalChainRows(args, { priceAsOf: false });
  }
}

const SERVED_PRICE_AS_OF_RETRY_MS = 10 * 60 * 1000;
const servedPriceAsOfState = { unavailableUntil: 0 };

// Postgres undefined_column, about THIS column: any other failure keeps its own path.
function isMissingPriceCheckedAtColumn(err) {
  return String(err?.code || '') === '42703' && /price_checked_at/.test(String(err?.message || ''));
}

async function queryCanonicalChainRows(args = {}, { priceAsOf = false } = {}) {
  const {
    query: queryText,
    merchantId = null,
    categoryPathPrefix = null,
    categoryMode = null,
    verticalSearch = false,
    includeSkuOffers = false,
    brandFilter = null,
    searchQualityContract = null,
    namedKind = null,
    marketId = null,
    limit = DEFAULT_LIMIT,
    eligibility = 'serving_eligible',
    tokenMatch = false,
    sargableTextWhere = false,
    offerScope = null,
    deps = {},
  } = args;
  const { query: pgQuery } = deps;
  if (typeof pgQuery !== 'function') {
    throw new TypeError('canonicalCatalogSearch: deps.query is required');
  }
  // Contract guard: a category prefix silently flips this helper from
  // query-text recall to category BROWSE (the text predicate is dropped from
  // the WHERE clause — see `whereClause` below). Every caller that passes a
  // prefix must therefore say so explicitly; an undeclared prefix is the exact
  // shape of the 2026-07-31 skincare release-gate regression (PR #1889) and is
  // rejected rather than silently honored. `categoryMode` without a prefix is
  // allowed: browse intent with no resolvable bucket degrades to text mode.
  if (categoryPathPrefix && categoryMode !== 'category_browse') {
    throw new TypeError(
      "canonicalCatalogSearch: categoryPathPrefix switches recall to category-browse mode; pass categoryMode: 'category_browse' to confirm, or drop the prefix for text recall. (Browse mode no longer DROPS the query-text predicate by default — it ORs the two, see isCategoryBrowseTextUnionEnabled — but it does change ranking, and with the union kill-switched the text predicate is dropped outright.)",
    );
  }
  // The eligibility gate column. Default 'serving_eligible' (has a buyable offer
  // -> shopping). 'index_eligible' is the OFFER-FREE citable surface (ADR-007):
  // trust+quality+identity without an offer. Whitelisted to avoid SQL injection.
  const eligibilityColumn =
    eligibility === 'index_eligible' ? 'index_eligible' : 'serving_eligible';

  const lowered = normalizeQuery(queryText);
  if (!lowered) return [];

  // ADR-020 rank-recalibration slice. Read once per call; gates BOTH the rank
  // v2 CASE and the market-exemption fix below so they ship/roll back as one.
  const rankV2Enabled = isRankV2Enabled();
  // Flag off emits the legacy recency tie-break byte-for-byte; flag on pins
  // equal-rank ordering to product_key so bulk restamps cannot reshuffle it.
  const deterministicTiebreak = isDeterministicTiebreakEnabled();
  const innerTiebreakSql = deterministicTiebreak ? 'p.product_key ASC' : 'p.updated_at DESC';
  const outerTiebreakSql = deterministicTiebreak
    ? 'c.product_key ASC'
    : 'c.product_updated_at DESC';
  // Set diversity (#1927). Skipped wholesale — SQL and JS alike — when the
  // shopper asked for a set, so bundle queries keep today's ordering exactly.
  const setDiversityEnabled = isSetDiversityEnabled() && !queryWantsMultiProductSet(lowered);
  // Same tie-break, expressed against the quota CTE's alias. `p.updated_at` is
  // projected as `product_updated_at`, so the legacy form has to be remapped
  // rather than string-substituted.
  const quotaTiebreakSql = deterministicTiebreak ? 'm.product_key ASC' : 'm.product_updated_at DESC';

  const normalizedLimit = clampLimit(limit, DEFAULT_LIMIT, 1, ROW_LIMIT_MAX);
  const candidateLimit = clampLimit(
    normalizedLimit * CANDIDATE_LIMIT_MULTIPLIER,
    CANDIDATE_LIMIT_MIN,
    CANDIDATE_LIMIT_MIN,
    CANDIDATE_LIMIT_MAX,
  );
  const rowLimit = clampLimit(
    normalizedLimit * ROW_LIMIT_MULTIPLIER,
    ROW_LIMIT_MIN,
    ROW_LIMIT_MIN,
    ROW_LIMIT_MAX,
  );

  // Build positional params alongside the SQL fragments. Order:
  //   $1 query_exact, $2 query_like, $3 candidate_limit, $4 row_limit,
  //   then optional: merchant_id, category_path_exact/category_path_prefix.
  const params = [lowered, `%${lowered}%`, candidateLimit, rowLimit];
  let merchantClause = '';
  if (merchantId) {
    params.push(String(merchantId));
    merchantClause = `AND p.merchant_id = $${params.length}`;
  }

  let categoryBind = '';
  let categoryExactBind = '';
  let categoryScore = '';
  if (categoryPathPrefix) {
    const normalizedCategory = String(categoryPathPrefix).trim().replace(/\/+$/, '');
    params.push(normalizedCategory);
    categoryExactBind = `$${params.length}`;
    params.push(`${normalizedCategory}/%`);
    categoryBind = `$${params.length}`;
    categoryScore = `+ CASE WHEN p.category_path IS NOT NULL AND (p.category_path = ${categoryExactBind} OR p.category_path LIKE ${categoryBind}) THEN 90 ELSE 0 END`;
  }

  // Whether this call runs the category-browse text union (see
  // isCategoryBrowseTextUnionEnabled). Resolved HERE, before `recallDocWhere`
  // is built below, because that arm's bind-emission is conditional on the
  // text branch of `whereClause` actually being used.
  const categoryBrowseTextUnion = Boolean(categoryBind) && isCategoryBrowseTextUnionEnabled();

  // Text-match dominance inside the bucket. Weight 300 is chosen to clear the
  // largest single competing arm — the flat +200 rank-v1 provenance bonus for
  // pdp_scope='multi_merchant_canonical' (see canonicalScopeRankArms) — so a
  // row the shopper's words actually match outranks a bucket row that merely
  // carries canonical provenance, under rank v1 AND rank v2. Without this the
  // union widens the WHERE but the candidate cut still throws the matches
  // away. Browse mode only: in text mode every surviving row already matched
  // some text arm, so a flat bonus there would be uniform and meaningless.
  //
  // SETS ARE EXCLUDED, for the same load-bearing reason the +60 form-agreement arm excludes them (see its
  // comment): applyMultiProductSetTopCap can only swap a set with a single of EQUAL rank_score — it is
  // tie-group scoped by construction — so any arm that lifts a set into a strictly HIGHER tie group makes
  // it undemotable and re-opens the #1927 head-crowding this repo already fixed. An arm five times the
  // size of the +60 one is five times the hazard, and sets are exactly the rows whose titles carry the
  // bare category noun a browse query is made of ("Hydrating Moisturizer Duo" for "moisturizer").
  // Demonstrated pre-fix: three sets tied at 90 were demotable; at 390 against singles at 90 the cap went
  // inert and all three sat at the head.
  //
  // WEIGHT. It must exceed what a NON-text-matching bucket row can accumulate, which under rank v1 is
  // provenance 200 + categoryScore 90 = 290 — not 200. The first version of this arm shipped 300, clearing
  // the real threshold by 10; anything in 201..289 silently reverted the fix with every test green. 400
  // leaves headroom that does not depend on either constant staying put, and the test asserts against the
  // SUM parsed out of the SQL rather than against a literal.
  const categoryBrowseTextScore = categoryBrowseTextUnion
    ? `+ CASE WHEN (LOWER(COALESCE(p.title, '')) LIKE $2 OR LOWER(COALESCE(p.brand, '')) LIKE $2)
              AND ${PRODUCT_FAMILY_SQL} IS DISTINCT FROM '${MULTI_PRODUCT_SET_FAMILY}' THEN 400 ELSE 0 END`
    : '';

  // Market-aware recall. When the caller passes the user's market (e.g.
  // 'US'), exclude Path B mirrored rows whose source seed has a
  // non-matching market — mirrors the market filter on the
  // external-seed-direct path (queryBeautyExternalSeedRowsFast in
  // server.js: AND market = $1). Path A merchant rows
  // (platform != 'external_seed') and Path C canonical-scope rows
  // (pdp_scope='multi_merchant_canonical') pass through regardless;
  // they're either user-merchant inventory or cross-market canonical
  // PDPs and should always be visible. Without this, market=KR Round
  // Lab products were surfacing in US users' chat.
  // ADR-009: gate on platform, NOT merchant_id='external_seed' — external
  // seeds now mirror under per-brand observed sellers (merch_obs_…), which a
  // merchant_id check misread as Path A and exempted from the market filter,
  // re-opening the cross-market bleed for every merch_obs_ seed.
  // COALESCE guards NULL platform: merchant_id is never NULL so the legacy
  // form was NULL-immune; a bare `platform != 'external_seed'` returns NULL
  // (not TRUE) for NULL-platform connected rows via SQL 3-valued logic, which
  // would silently drop them from market-scoped recall. Treat NULL as Path A.
  // ADR-020 rank-recalibration slice (flag-gated): the unconditional
  // pdp_scope='multi_merchant_canonical' exemption is the known cross-market
  // hole — the sync stamps that scope on every graduated external row, so the
  // market filter was a no-op for exactly the graduated population. Under
  // CANONICAL_CATALOG_RANK_V2 the exemption tightens to rows whose
  // recall_market is NULL (non-graduated multi-merchant canonicals keep the
  // legacy pass-through) or matches the caller's market. Graduated rows carry
  // recall_market (migration 058 projection) and become market-scopable; a
  // graduated row can still surface cross-market via the eps.market EXISTS arm
  // when its source seed genuinely matches the caller's market.
  let marketWhere = '';
  if (marketId) {
    params.push(String(marketId).toUpperCase());
    const marketBind = `$${params.length}`;
    const canonicalScopeExemption = rankV2Enabled
      ? `(p.pdp_scope = 'multi_merchant_canonical' AND (p.recall_market IS NULL OR p.recall_market = ${marketBind}))`
      : `p.pdp_scope = 'multi_merchant_canonical'`;
    marketWhere = `
      AND (
        COALESCE(p.platform, '') <> 'external_seed'
        OR ${canonicalScopeExemption}
        OR EXISTS (
          SELECT 1 FROM external_product_seeds eps
          WHERE eps.external_product_id = p.source_product_id
            AND eps.market = ${marketBind}
        )
      )`;
  }

  const brandFilterTerms = searchQualityContract?.target_domain === 'beauty' && searchQualityContract?.hard_constraints?.brand
    ? [] : buildBrandFilterTerms(brandFilter);
  const brandTextSql = `
    lower(concat_ws(' ',
      p.brand,
      m.merchant_name,
      p.product_payload #>> '{brand}',
      p.product_payload #>> '{vendor}',
      p.product_payload #>> '{brand_name}',
      p.product_payload #>> '{merchant_name}',
      p.product_payload #>> '{seed_data,brand}',
      p.product_payload #>> '{seed_data,vendor}',
      p.product_payload #>> '{seed_data,snapshot,brand}',
      p.product_payload #>> '{seed_data,snapshot,vendor}',
      p.product_payload #>> '{seed_data,derived,recall,brand_name}',
      p.product_payload #>> '{external_seed,brand}',
      p.product_payload #>> '{external_seed,vendor}'
    ))`;
  const compactBrandTextSql = `regexp_replace(${brandTextSql}, '[^a-z0-9]+', '', 'g')`;
  const seedBrandTextSql = `
    lower(concat_ws(' ',
      eps_brand.domain,
      eps_brand.title,
      eps_brand.seed_data->>'brand',
      eps_brand.seed_data->>'vendor',
      eps_brand.seed_data->>'brand_name',
      eps_brand.seed_data->'snapshot'->>'brand',
      eps_brand.seed_data->'snapshot'->>'vendor',
      eps_brand.seed_data->'derived'->'recall'->>'brand_name',
      eps_brand.seed_data->'derived'->'recall'->>'brand'
    ))`;
  const compactSeedBrandTextSql = `regexp_replace(${seedBrandTextSql}, '[^a-z0-9]+', '', 'g')`;
  let brandWhere = '';
  if (brandFilterTerms.length > 0) {
    const brandClauses = brandFilterTerms.map((term) => {
      params.push(`%${term}%`);
      const likeBind = `$${params.length}`;
      params.push(`%${term.replace(/\s+/g, '')}%`);
      const compactBind = `$${params.length}`;
      return `(
        ${brandTextSql} LIKE ${likeBind}
        OR ${compactBrandTextSql} LIKE ${compactBind}
        OR EXISTS (
          SELECT 1
          FROM external_product_seeds eps_brand
          WHERE eps_brand.external_product_id = p.source_product_id
            AND (
              ${seedBrandTextSql} LIKE ${likeBind}
              OR ${compactSeedBrandTextSql} LIKE ${compactBind}
            )
        )
      )`;
    });
    brandWhere = `AND (${brandClauses.join('\n        OR ')})`;
  }

  let verticalWhere = '';
  let verticalScore = '';
  let skuIdentityScore = '';
  let skuTextWhere = '';
  if (verticalSearch) {
    skuTextWhere = `
      OR EXISTS (
        SELECT 1
        FROM catalog_skus sw
        WHERE sw.product_key = p.product_key
          AND (
            LOWER(COALESCE(sw.sku, '')) LIKE $2
            OR LOWER(COALESCE(sw.title, '')) LIKE $2
            OR LOWER(COALESCE(sw.source_variant_id, '')) LIKE $2
          )
      )`;
    skuIdentityScore = `
          CASE WHEN EXISTS (
            SELECT 1 FROM catalog_skus sx
            WHERE sx.product_key = p.product_key
              AND LOWER(COALESCE(sx.sku, '')) = $1
          ) THEN 120 ELSE 0 END +
          CASE WHEN EXISTS (
            SELECT 1 FROM catalog_skus sx
            WHERE sx.product_key = p.product_key
              AND LOWER(COALESCE(sx.source_variant_id, '')) = $1
          ) THEN 110 ELSE 0 END +`;
    verticalWhere = `
      OR EXISTS (
        SELECT 1
        FROM catalog_skus sv
        WHERE sv.product_key = p.product_key
          AND (
            LOWER(COALESCE(CAST(sv.visible_option_labels AS TEXT), '')) LIKE $2
            OR LOWER(COALESCE(CAST(sv.ingredient_ids AS TEXT), '')) LIKE $2
          )
      )`;
    verticalScore = `
      + CASE WHEN EXISTS (
          SELECT 1 FROM catalog_skus ss
          WHERE ss.product_key = p.product_key
            AND LOWER(COALESCE(CAST(ss.visible_option_labels AS TEXT), '')) LIKE $2
        ) THEN 20 ELSE 0 END
      + CASE WHEN EXISTS (
          SELECT 1 FROM catalog_skus si
          WHERE si.product_key = p.product_key
            AND LOWER(COALESCE(CAST(si.ingredient_ids AS TEXT), '')) LIKE $2
        ) THEN 15 ELSE 0 END`;
  }

  // Token matching (opt-in). Whole-phrase LIKE '%full query%' misses queries
  // whose words appear non-contiguously in a title (e.g. "hair butter for
  // damaged hair" vs title "Anuko Nourishing Hair Butter"). When tokenMatch is
  // on, ALSO match rows whose title/brand contain a threshold of the query's
  // significant tokens, and rank by how many overlap. Additive — the whole-phrase
  // clause is untouched, so this only ADDS matches.
  //
  // Sargability (citable index_eligible lane only): the plain
  // "(overlap) >= minTokens" arithmetic is opaque to the planner, so on the
  // offer-free citable lane — which scans ~all index_eligible rows — it forced a
  // seq/nested-loop over the whole eligible set (~6k rows), bypassing the
  // idx_catalog_products_{title,brand}_trgm GIN indexes (prod EXPLAIN: ~2.8s just
  // for this leg). When citableSargableLane is on we ALSO emit an explicit
  // any-token superset of bare title/brand LIKEs (which the trigram indexes CAN
  // bitmap) AND the exact overlap>=minTokens recheck. overlap>=minTokens implies
  // >=1 token present, so the AND is logically a no-op on the result set — it
  // only gives the planner an indexable handle. Prod EXPLAIN flips this to a
  // trigram BitmapOr (planner cost 97060 -> 9395). The buyable tokenMatch lane
  // (serving_eligible, WS2c) keeps the plain form byte-identical — it must retain
  // merchant_name / source_product_id recall and doesn't have the same scan
  // profile. See the citable-supplement latency track / PR follow-up to #1755.
  //
  // sargableTextWhere (opt-in) extends the SAME sargable lane to a
  // serving_eligible caller — not a new matcher variant; the caller elects the
  // existing citable text-WHERE shape for the buyable population. Added for the
  // strict ingredient-direct leg (class 5, budget incoherence): its plain-form
  // statement scanned all ~7.9k serving-eligible products through the
  // index_pipeline_state nested loop and post-filtered (prod EXPLAIN ANALYZE
  // 2026-08-04: 3.2-3.9s, ~262k buffers), because merchant_name (cross-table),
  // source_product_id (no trgm index), the two OR-EXISTS catalog_skus arms, and
  // the opaque overlap arithmetic each block a bitmap plan. The sargable shape
  // flips it to a trigram BitmapOr over title/brand/recall_doc: 0.7-1.5s.
  //
  // Row parity for the buyable opt-in HOLDS ONLY WITH THE recall_doc ARM
  // PRESENT — it is scoped to flag state, not universal. Prod row-diffs with
  // CANONICAL_CATALOG_RECALL_DOC_MATCH enabled returned identical rows +
  // order on "vitamin c serum" / "salicylic acid serum" / "niacinamide" and
  // (2026-08-04 review pass) bare "retinol" / "ceramide" / "glycerin" /
  // "niacinamide". With the flag DISABLED the same probe lost 22/25 rows for
  // bare "glycerin": catalog_skus.ingredient_ids / visible_option_labels ARE
  // populated for part of the catalog, and for a single-significant-token
  // query tokenWhere is empty, so the sargable WHERE would collapse to two
  // title/brand LIKEs while main's vertical EXISTS arm was doing the
  // recalling — recall_doc (populated on graduated seeds) is what covers
  // those rows when the flag is on. Therefore the buyable opt-in only takes
  // effect when the recall_doc arm will be emitted; flag-off callers fall
  // back to the plain WHERE (complete recall, pre-#1900 plan profile). The
  // citable index_eligible lane is unaffected: its callers never pass
  // verticalSearch, so the dropped fragments are empty strings there.
  const citableSargableLane =
    tokenMatch &&
    (eligibilityColumn === 'index_eligible' ||
      (sargableTextWhere === true && isRecallDocMatchEnabled()));
  let tokenWhere = '';
  // The non-sargable token arm, kept separately so `plainTextWhereClause` below
  // is the plain clause in EVERY respect. Identical to `tokenWhere` whenever the
  // sargable lane is not elected; the two diverge only when it is, and the union
  // must take this one (see the whereClause comment).
  let plainTokenWhere = '';
  let tokenScore = '';
  if (tokenMatch) {
    const tokens = buildSignificantTokens(lowered);
    if (tokens.length >= 2) {
      const tokenBinds = [];
      const overlapParts = tokens.map((t) => {
        params.push(`%${t}%`);
        const b = `$${params.length}`;
        tokenBinds.push(b);
        return `(CASE WHEN LOWER(COALESCE(p.title, '')) LIKE ${b} OR LOWER(COALESCE(p.brand, '')) LIKE ${b} THEN 1 ELSE 0 END)`;
      });
      const overlapSql = overlapParts.join(' + ');
      const minTokens = Math.max(2, Math.ceil(tokens.length * 0.5));
      tokenScore = `+ ((${overlapSql}) * 25)`;
      plainTokenWhere = `OR ((${overlapSql}) >= ${minTokens})`;
      if (citableSargableLane) {
        const anyTokenSql = tokenBinds
          .map((b) => `LOWER(COALESCE(p.title, '')) LIKE ${b} OR LOWER(COALESCE(p.brand, '')) LIKE ${b}`)
          .join(' OR ');
        tokenWhere = `OR ((${anyTokenSql}) AND ((${overlapSql}) >= ${minTokens}))`;
      } else {
        tokenWhere = plainTokenWhere;
      }
    }
  }

  // ADR-020 rank-recalibration slice (flag-gated): rank v2. The legacy CASE
  // grants +200 for pdp_scope='multi_merchant_canonical' — a pure provenance
  // bonus that every graduated external row carries (the sync stamps it
  // unconditionally), so external systematically outranked internal. Under
  // CANONICAL_CATALOG_RANK_V2 that arm is replaced with match-quality
  // dominance (source-neutral: text-match quality outranks provenance):
  //   +120  lowered query phrase appears in the title ($2 = '%phrase%')
  //   + 80  ALL significant query tokens covered across title/brand
  //   + 60  recall_doc phrase hit (projected seed searchable text, mig 058)
  //   + 20  multi_merchant_canonical (structural bonus, scaled down 200 -> 20)
  // Every other existing arm (identity exacts 105/100/90/80, category 90,
  // vertical 20/15, token overlap *25, sku identity 120/110) keeps its current
  // weight — none is a provenance bonus exceeding the new dominant terms.
  // NOTE: the old +10 internal_merchant offer bonus no longer exists in this
  // helper (removed by the P0.3 neutrality firewall — ownership is not a
  // ranking signal); rank v2 deliberately does NOT reintroduce it.
  // Flag OFF emits the legacy arm byte-for-byte and pushes no binds.
  let canonicalScopeRankArms =
    "CASE WHEN p.pdp_scope = 'multi_merchant_canonical'              THEN 200 ELSE 0 END";
  if (rankV2Enabled) {
    const v2Arms = [
      `CASE WHEN LOWER(COALESCE(p.title, '')) LIKE $2                 THEN 120 ELSE 0 END`,
    ];
    const v2Tokens = buildSignificantTokens(lowered);
    if (v2Tokens.length > 0) {
      const coverageSql = v2Tokens
        .map((t) => {
          params.push(`%${t}%`);
          const b = `$${params.length}`;
          return `(LOWER(COALESCE(p.title, '')) LIKE ${b} OR LOWER(COALESCE(p.brand, '')) LIKE ${b})`;
        })
        .join(' AND ');
      v2Arms.push(`CASE WHEN (${coverageSql})                          THEN  80 ELSE 0 END`);
    }
    // Product-form agreement (+60). Only fires when the query itself names a
    // form, and matches on TITLE only — a brand called "Mask" says nothing
    // about what the product is. See PRODUCT_FORM_TOKENS for why texture words
    // are excluded.
    if (isFormAgreementEnabled()) {
      const formPatterns = queryFormTitlePatterns(v2Tokens);
      if (formPatterns.length > 0) {
        // WORD-BOUNDED REGEX, NOT LIKE '%...%'. Unanchored substring matching
        // is wrong here in a way that is invisible to the acceptance harness
        // (whose rubric is already \b-bounded, so it cannot falsify the SQL):
        //   '%mask%'    matches "DaMASK Rose Hydrating Toner"  (a toner)
        //   '%perfume%' matches "PERFUMEd Body Lotion"         (a lotion)
        // Postgres \y is the word boundary. Patterns are module-owned literals
        // ([a-z ] only), never user input, so alternation is safe to build.
        params.push(`\\y(${formPatterns.join('|')})\\y`);
        const formBind = `$${params.length}`;
        // Applicators are excluded outright: a "Foundation Brush" carries the
        // form word but is a tool, and "Cushion Puff Applicator" likewise. The
        // relevance rubric has a dedicated `tool` form for exactly these; this
        // is its SQL counterpart.
        // Excluded outright: implements, and anything for a surface other than
        // the face. Both mirror suppression rules the relevance rubric already
        // applies (`tool`, and NON_FACE_FORMS); the SQL arm had neither, so it
        // scored "TIELA Perfume Nourishing Body Cream" at token 25 + form 60 =
        // 85 against Tom Ford "Lost Cherry Eau de Parfum" at 60 — ranking body
        // cream ABOVE the eau de parfum on a perfume query. Plurals matter:
        // "Foundation Brushes Set" collected the boost while "Foundation
        // Brush" did not.
        params.push(
          `\\y(brushe?s?|applicators?|sponges?|puffs?|tweezers?|gua ?sha|massagers?|spatulas?|mirrors?|tools?)\\y`,
        );
        const toolBind = `$${params.length}`;
        params.push(`\\y(body|hand|hands|foot|feet|hair|beard|scalp|shower)\\y`);
        const surfaceBind = `$${params.length}`;
        // MULTI-PRODUCT SETS ARE EXCLUDED, and this is load-bearing rather than
        // tidy. #1927's head cap (applyMultiProductSetTopCap) can only swap a
        // set with a single of EQUAL rank_score — it is tie-group scoped by
        // construction. A set whose title carries the form noun ("Moisturizer
        // Duo", "Lipstick Trio") would take +60, land in a strictly higher tie
        // group, and become undemotable: the exact head-crowding #1927 shipped
        // to prevent, reintroduced through a channel that cap cannot see.
        // Boosting them would also contradict the relevance rubric, which caps
        // every set at PARTIAL because a set may contain the right product but
        // is not it.
        const setExclusion = `AND ${PRODUCT_FAMILY_SQL} IS DISTINCT FROM 'set_or_collection'`;
        v2Arms.push(
          `CASE WHEN LOWER(COALESCE(p.title, '')) ~ ${formBind}\n` +
            `            AND LOWER(COALESCE(p.title, '')) !~ ${toolBind}\n` +
            `            AND LOWER(COALESCE(p.title, '')) !~ ${surfaceBind}\n` +
            `            ${setExclusion}  THEN  60 ELSE 0 END`,
        );
      }
    }
    v2Arms.push(
      `CASE WHEN p.recall_doc IS NOT NULL AND p.recall_doc LIKE $2    THEN  60 ELSE 0 END`,
    );
    v2Arms.push(
      `CASE WHEN p.pdp_scope = 'multi_merchant_canonical'             THEN  20 ELSE 0 END`,
    );
    canonicalScopeRankArms = v2Arms.join(' +\n          ');
  }

  // ADR-020 search-wiring slice: flag-gated recall_doc match lane. When
  // CANONICAL_CATALOG_RECALL_DOC_MATCH is enabled, the candidate WHERE gains
  // an OR-arm over catalog_products.recall_doc (migration 058: lower()ed
  // \n-joined projection of the external-seed searchable text, partial trgm
  // GIN index WHERE recall_doc IS NOT NULL — the IS NOT NULL conjunct below
  // keeps the predicate aligned with that partial index). Patterns are the
  // lowered phrase + bigrams + long tokens (see buildRecallDocMatchPatterns).
  //
  // Market scoping (recall-doc lane ONLY — the existing marketWhere behaviour
  // is untouched in this slice): rows matched via recall_doc must also satisfy
  // (recall_market IS NULL OR recall_market = $market) when a marketId is
  // provided. Without this, the recall_doc arm would resurface cross-market
  // seeds through the known pdp_scope='multi_merchant_canonical' market
  // exemption in marketWhere (full fix is a later slice).
  //
  // Binds are captured at params.push time (params.length), same as every
  // other optional arm in this function, so appending here never renumbers an
  // existing $n placeholder.
  //
  // IMPORTANT: only build (and bind) this arm when the text branch of
  // whereClause will actually be used. When categoryPathPrefix is provided,
  // whereClause takes the category branch and discards textWhereClause — if we
  // pushed the recall-doc binds anyway, the statement would declare fewer $n
  // placeholders than supplied params (Postgres 08P01) and every category-lane
  // query would fail. The category lane simply doesn't get recall-doc matching
  // in this slice.
  //
  // Under the category-browse text union the text branch IS used, so the arm
  // (and its binds) belong in the statement exactly as in text mode; the 08P01
  // hazard the paragraph above describes only exists when the text branch is
  // discarded.
  let recallDocWhere = '';
  // Binds referenced ONLY inside the text WHERE arm, with their SQL types. The
  // search-quality contract below may REPLACE the default WHERE; a bind left in
  // params but absent from the statement fails the whole query with 42P18.
  const textArmOnlyBinds = [];
  if ((!categoryBind || categoryBrowseTextUnion) && isRecallDocMatchEnabled()) {
    const recallDocPatterns = buildRecallDocMatchPatterns(lowered);
    if (recallDocPatterns.length > 0) {
      params.push(recallDocPatterns);
      const recallDocPatternsBind = `$${params.length}`;
      textArmOnlyBinds.push({ bind: recallDocPatternsBind, type: 'text[]' });
      let recallDocMarketGuard = '';
      if (marketId) {
        params.push(String(marketId).toUpperCase());
        textArmOnlyBinds.push({ bind: `$${params.length}`, type: 'text' });
        recallDocMarketGuard = `
          AND (p.recall_market IS NULL OR p.recall_market = $${params.length})`;
      }
      recallDocWhere = `OR (
          p.recall_doc IS NOT NULL
          AND p.recall_doc LIKE ANY(${recallDocPatternsBind}::text[])${recallDocMarketGuard}
        )`;
    }
  }

  // On the citable sargable lane, drop the merchant_name (cross-table, defeats a
  // catalog_products-only index) and source_product_id (leading-wildcard, no
  // trigram index) OR-arms so the remaining disjuncts are all trigram-bitmap-able
  // title/brand predicates. Both dropped arms are near-dead for natural-language
  // citation queries (a merchant is ~never named the full query; source_product_id
  // is an opaque platform id). Every other lane keeps the full clause verbatim.
  //
  // The sku/vertical OR-EXISTS arms are likewise excluded from the sargable
  // WHERE: a single OR-EXISTS disjunct forces the whole disjunction off the
  // bitmap path (prod EXPLAIN 2026-08-04: keeping them, the "sargable" form ran
  // 6.9s — WORSE than the 3.2s plain form). For citable callers this is a
  // no-op (they don't pass verticalSearch, so both fragments are empty). For
  // the buyable sargableTextWhere caller the recall these arms provide is
  // covered by the recall_doc arm the lane now requires (see the
  // citableSargableLane gate above — without it, bare "glycerin" lost 22/25
  // rows that only the vertical EXISTS arm recalled). The verticalScore /
  // skuIdentityScore RANK arms — which do carry signal (+35 moved 6
  // niacinamide rows across the candidate cut) — are unaffected: they are
  // correlated EXISTS subqueries in the candidate CTE's projection (an index
  // probe on catalog_skus(product_key) per WHERE-surviving row, feeding the
  // ORDER BY), outside the WHERE disjunction, so they don't block the bitmap
  // plan; their cost scales with WHERE breadth, not with the candidate cap.
  //
  // recallDocArm carries its own leading newline+indent so that with the flag
  // off (recallDocWhere === '') the interpolation contributes zero bytes and
  // the generated SQL is byte-identical to the pre-recall-doc output (no stray
  // blank line where the arm would sit).
  const recallDocArm = recallDocWhere ? `\n        ${recallDocWhere}` : '';
  const plainTextWhereClause = `
        LOWER(COALESCE(p.title, '')) LIKE $2
        OR LOWER(COALESCE(p.brand, '')) LIKE $2
        OR LOWER(COALESCE(m.merchant_name, '')) LIKE $2
        ${skuTextWhere}
        OR LOWER(COALESCE(p.source_product_id, '')) LIKE $2
        ${verticalWhere}
        ${plainTokenWhere}${recallDocArm}
  `;
  // THE UNION'S OWN TEXT ARM — deliberately NARROWER than plainTextWhereClause.
  //
  // The union shipped taking the plain clause, on the reasoning that the sargable form DROPS recall arms
  // and a recall fix should not drop recall. Then it was measured on prod (2026-08-20, flag flipped on):
  // cold prefix-resolving queries that return rows went from a 7.0-7.5s baseline to 9.3s / 9.5s / 14.2s /
  // 18.6s. A query holding a pool connection for 18s is the shape that has wedged this service before, so
  // the trade was wrong in that direction too.
  //
  // WHAT COMES OUT, and why each one is safe to lose HERE specifically:
  //   * the two `OR EXISTS` on catalog_skus (skuTextWhere, verticalWhere) — the decisive ones. This file
  //     already measured that a single OR-EXISTS disjunct forces the whole disjunction off the bitmap path
  //     (prod EXPLAIN: 6.9s vs 3.2s for the same rows). They are also the least relevant arm for browse:
  //     they match variant labels and ingredient ids, whereas the union exists to recover rows whose TITLE
  //     matches a category word the bucket misfiled.
  //
  //     BUT DO NOT EXPECT A PLAN FLIP — the win here is PER-ROW FILTER COST, not a switch to a bitmap
  //     scan, and the difference matters for whoever measures this next. A BitmapOr needs EVERY disjunct
  //     indexable and two of them are not: `plainTokenWhere` is opaque CASE arithmetic that bypasses the
  //     title/brand trigram GINs (see its own comment, ~2.8s for that leg alone), and the category arm
  //     cannot use idx_catalog_products_category_path_active either, because that index is PARTIAL on
  //     `catalog_track = 'internal_merchant' AND truth_tier = 'primary'` and this predicate carries
  //     neither conjunct. So the plan stays scan-and-filter. What actually goes away is two correlated
  //     EXISTS subplans that ran on every row the category arm did NOT already satisfy — OR
  //     short-circuits, so bucket rows skipped them and the non-bucket majority did not. That is very
  //     plausibly most of the 7.5 -> 18.6s delta, but "back to 7.0-7.5s" is a hypothesis, not a
  //     prediction: re-measure the four flip queries AND at least one multi-token prefix-resolving query.
  //   * `m.merchant_name` — a cross-table predicate that defeats a catalog_products-only index, and a
  //     merchant is ~never named by a category query like "shampoo".
  //   * `p.source_product_id` — a leading-wildcard LIKE with no trigram index, over an opaque platform id.
  //
  // WHAT STAYS: title, brand, the token-overlap arm, and the recall_doc arm. That is exactly the set the
  // measured win depends on — `toner` (BROWSE 0 / TEXT 48/48) and `shampoo` (BROWSE 0 / TEXT 48/48) are
  // TITLE matches, and the six queries the flip actually fixed on prod all recovered through title/brand.
  //
  // This is the same shape citableSargableLane uses, but it is NOT that variable, and the difference
  // matters: this arm applies whenever the union runs, independently of PIVOT_BEAUTY_MAINLINE_SARGABLE_
  // TEXT_WHERE_ENABLED and of the recall_doc flag. Routing through citableSargableLane would make the
  // union's recall silently depend on two unrelated flags — with recall_doc off, `recallDocArm` is empty
  // and the arm degrades to title/brand/token, which is still the core of the win rather than a surprise.
  //
  // WHICH ARM THE UNION TAKES — gated on the recall_doc COVERAGE ARM, not on the caller's
  // sargableTextWhere election. Superseded reasoning is kept because the correction is the point.
  //
  // First cut (#2035): the union took the PLAIN clause unconditionally, arguing that the #1935 sargable
  // trade dropped recall arms and a recall fix must not drop recall. Prod measured that the hard way — the
  // flag flip on 2026-08-20 took cold prefix latency from ~7.5s to 9-18.6s and broke the Aurora reco
  // recall timeout, which drops recommend_products into LLM-invented archetypes.
  //
  // Second cut (#2039): narrowed the arm, but attributed the cost to the two `OR EXISTS` on catalog_skus
  // and gated on nothing. THAT ATTRIBUTION WAS WRONG, corrected by prod EXPLAIN ANALYZE in #2043:
  //
  //   The dominant cost is `LOWER(COALESCE(m.merchant_name,'')) LIKE $2` — a CROSS-TABLE disjunct. One
  //   cross-table arm means the whole OR can only be evaluated AFTER the merchants join, so the
  //   payload-JSON conjuncts (externalSeedUnavailableWhere) run over every serving-eligible row (~8,490).
  //   catalog_products is 279MB of which 235MB is TOAST, so that is ~8.5k payload detoasts per query:
  //   measured `toner` at 4,366ms / 285k shared buffers. Dropping it makes the OR single-table, so it
  //   pushes into the catalog_products scan and the payload quals run only on OR-passing rows (~453 vs
  //   ~9,572). Measured: toner 4,366 -> 483ms, shampoo 3,167 -> 507ms, hair mask 3,169 -> 912ms,
  //   niacinamide toner 3,803 -> 1,022ms, cleanser 3,709 -> 777ms, identical row digests on every query.
  //
  // GATE ON THE COVERAGE ARM. `recallDocArm` present is what makes the trade safe — #1935's own measured
  // lesson is that bare "glycerin" lost 22/25 rows when these arms were dropped WITHOUT it. Gating on the
  // caller's tokenMatch/sargableTextWhere election instead would leave every non-electing browse caller
  // (the shopping browse lane passes neither) on the 4.4s plan for no recall benefit. With the flag off we
  // keep the plain complete-recall arm verbatim: slower, and correct.
  //
  // `tokenWhere` rides in whatever shape the caller elected — both shapes are single-table so either
  // pushes down, and the sargable shape is additionally bitmap-eligible. #2039 forced `plainTokenWhere`
  // here and pinned that with a test; that test was removed with this change, deliberately. Its premise
  // (the union must not vary with sargableTextWhere) is not worth the 4.4s plan it protects, and the
  // recall difference between the two token shapes is bounded by the coverage arm this branch requires.
  //
  // ONE CARVE-OUT KEPT FROM #2039: the ingredient arm returns when the token arm is EMPTY.
  // `tokenWhere` needs 2+ significant tokens, so a BARE ingredient query — `niacinamide` resolves a
  // prefix AND sets verticalSearch — collapses this arm to title/brand/recall_doc. recall_doc does not
  // cover it: migration 058 projects EXTERNAL-SEED text only, so internal_merchant rows are NULL there.
  // #2043's parity run (0 of 255 rows admitted only by a dropped arm) does not settle this case: its
  // vocabulary is 15 browse words and its ingredient probe, `niacinamide toner`, is two tokens. The cost
  // is bounded and self-limiting — the sku arms match the WHOLE `$2` phrase, which never appears in an
  // ingredient-id array for a multi-word query, so they can only do useful work in exactly the 1-token
  // case this restores them for. Drop it when someone measures bare single-token ingredient recall.
  const unionIngredientArm = tokenWhere ? '' : verticalWhere;
  const unionTextWhereClause = recallDocArm
    ? `
        LOWER(COALESCE(p.title, '')) LIKE $2
        OR LOWER(COALESCE(p.brand, '')) LIKE $2${unionIngredientArm}
        ${tokenWhere}${recallDocArm}
  `
    : plainTextWhereClause;
  const textWhereClause = citableSargableLane
    ? `
        LOWER(COALESCE(p.title, '')) LIKE $2
        OR LOWER(COALESCE(p.brand, '')) LIKE $2
        ${tokenWhere}${recallDocArm}
  `
    : plainTextWhereClause;
  // `AND $2::text IS NOT NULL` in the legacy category branch is a no-op that
  // exists only to keep the $2 bind referenced once the text predicate is
  // gone. It is retained verbatim on the kill-switch path so flag-off SQL
  // stays byte-identical to pre-union serving.
  const categoryPredicate = categoryBind
    ? `p.category_path IS NOT NULL AND (p.category_path = ${categoryExactBind} OR p.category_path LIKE ${categoryBind})`
    : '';
  // Carry the leading newline+indent INSIDE the fragment so that with the union off the interpolation
  // contributes zero bytes and the generated SQL is byte-identical to pre-union output — the same
  // technique recallDocArm uses above, and the reason its comment spells it out. The first version
  // interpolated on its own line and added 11 bytes to every non-browse and every kill-switched
  // statement, quietly falsifying the byte-identity claim below.
  const categoryBrowseTextArm = categoryBrowseTextScore ? `\n          ${categoryBrowseTextScore}` : '';
  let whereClause;
  if (!categoryBind) {
    whereClause = `(${textWhereClause})`;
  } else if (categoryBrowseTextUnion) {
    // See the unionTextWhereClause comment above for which arm this takes and why.
    whereClause = `((${categoryPredicate})
        OR (${unionTextWhereClause}))`;
  } else {
    whereClause = `(${categoryPredicate} AND $2::text IS NOT NULL)`;
  }
  // The stored own-name fold (#2404) is read only when the flag is on AND the database's fold
  // function provably equals identitySql on the probe's sample set (storedNameNormProbe: cached per
  // process, re-checked every 10 min, fail-closed to today's expression). Flag off: no probe, no change.
  const storedNameNorm = storedNameNormEnabled() ? await storedFoldVerified(pgQuery) : false;
  const qualityScope = buildCanonicalSearchQualitySql({ contract: searchQualityContract, params,
    categoryPredicate, defaultWhere: whereClause, defaultBrandWhere: brandWhere, storedNameNorm, namedKind });
  // Same idiom as `$2::text IS NOT NULL`: keep a typed, always-true reference to
  // every text-arm bind the contract's WHERE no longer contains. Params cannot be
  // removed instead — later binds (brand identity, offer scope) are numbered after them.
  whereClause = qualityScope.where + textArmOnlyBinds
    .filter(({ bind }) => !new RegExp(`\\${bind}(?!\\d)`).test(qualityScope.where))
    .map(({ bind, type }) => ` AND ${bind}::${type} IS NOT NULL`)
    .join('');
  brandWhere = qualityScope.brandWhere;
  // Category browse only: that is the lane the prod measurement covers. See
  // isCandidateKeyPrefilterEnabled for the plan this replaces and why the rewrite is exact.
  // NOT under a brand or merchant scope. Those conjuncts are selective and indexable (the brand-identity
  // expressions, merchant_id), so the planner drives the candidate scan from them and touches one brand's
  // rows. The prefilter would instead evaluate the category/text predicate over the WHOLE catalog and hand
  // the outer scan thousands of keys to re-check against the brand arm -- strictly more work. Measured in
  // prod, 2026-09-26 (prod flags, contract enforced): the ordinary serum 238ms -> 3.5s, la roche-posay
  // sunscreen 50ms -> ~4.0s, rare beauty lipstick 66ms -> ~3.5-4.0s with the prefilter on.
  const brandOrMerchantScoped = Boolean(String(brandWhere || '').trim()) || Boolean(String(merchantClause || '').trim());
  const candidateKeyPrefilter = Boolean(categoryBind)
    && !brandOrMerchantScoped
    && isCandidateKeyPrefilterEnabled()
    && whereReadsOnlyCandidateRow(whereClause);
  if (candidateKeyPrefilter) {
    whereClause = `p.product_key = ANY(ARRAY(
        SELECT p.product_key FROM catalog_products p
        WHERE ${whereClause}
      ))`;
  }
  // See isSinglePayloadReadEnabled. `pl` is applied to every interpolated fragment of the candidate
  // CTE; the literal text (including the plain p.product_payload projection) is never rewritten.
  //
  // Only behind the candidate-key prefilter. The lateral runs once for every row that reaches the join,
  // and only predicates that read `p` alone are pushed below it; the category/brand filters read
  // pp.product_payload, so without the prefilter's key list in front the lateral decompresses the
  // payload of every catalog row the p-only predicates let through. Measured in prod, 2026-09-27 (prod
  // flags, prefilter on): the ordinary serum 138ms -> 3.7s, la roche-posay sunscreen 30ms -> 3.6s, rare
  // beauty lipstick 69ms -> 5.5s, ~5k -> ~700k buffers, with the same rows. With the prefilter the
  // lateral runs at most once per prefiltered key, which is where the gain was measured.
  const singlePayloadRead = candidateKeyPrefilter && isSinglePayloadReadEnabled();
  const pl = (fragment) => (singlePayloadRead ? readPayloadOnce(fragment) : fragment);
  const payloadLateralSql = singlePayloadRead
    ? "\n      CROSS JOIN LATERAL (SELECT jsonb_path_query_first(p.product_payload, '$') AS product_payload OFFSET 0) pp"
    : '';
  // NAME-EVIDENCE ADMISSION (searchNameEvidence.js, canonicalSearchQualitySql.js). Every piece
  // is zero bytes unless the flag built an arm, so flag-off SQL is unchanged. When it did:
  //  * the carrier count is a CTE, counted once;
  //  * admitted rows are ranked +95 and MARKED, so the gate and ranker read the SQL's decision;
  //  * the candidate and row limits grow by the most rows that can be admitted, so an
  //    admitted row takes an extra slot instead of evicting a row the category recalls. This
  //    deliberately exceeds CANDIDATE_LIMIT_MAX / ROW_LIMIT_MAX by exactly MAX_CARRIERS.
  const nameEvidence = qualityScope.nameEvidence || null;
  // CLOSEST NAME (searchClosestName.js): zero bytes unless its flag built an arm for an exact-name search in a brand. One
  // LATERAL counts each row's words; the count filters, ranks before everything else (so the LIMIT keeps the best-named
  // rows), and travels with the row, so applyClosestName can choose.
  const closestName = qualityScope.closestName || null;
  const closestNameProjectionSql = closestName ? `\n        ${CLOSEST_NAME_RANK_REF} AS ${CLOSEST_NAME_COLUMN},` : '';
  const closestNameOuterColumnSql = closestName ? `\n      c.${CLOSEST_NAME_COLUMN},` : '';
  const closestNameRankArm = closestName ? `\n          ${closestName.rankArmSql}` : '';
  const nameEvidenceRankArm = (nameEvidence ? `\n          ${nameEvidence.rankSql}` : '') + closestNameRankArm;
  const nameEvidenceCteSql = nameEvidence ? `${nameEvidence.cteSql},\n    ` : '';
  const nameEvidenceProjectionSql = (nameEvidence ? `\n        ${nameEvidence.admittedSql} AS name_evidence_admitted,` : '')
    + closestNameProjectionSql;
  const nameEvidenceOuterColumnSql = (nameEvidence ? '\n      c.name_evidence_admitted,' : '') + closestNameOuterColumnSql;
  // THE NAME DECIDES BEFORE product_payload IS UNPACKED. The unavailable-source filter reads it four times a row, the
  // gift-set mark and the kind-word points three each, and each read unpacks the whole value. Under this rule every row
  // of the brand reaches the filter, not the few whose name carries every word: in prod (2026-12-23) one brand of 864
  // rows, 29 KB each, took 0.8-1.0 s more. So a row that does not answer is never unpacked, and one that does is unpacked
  // once. Same rows, same order.
  // (`singlePayloadRead` never runs under a brand; were it to, its own lateral already serves both.)
  const matchedPayload = Boolean(closestName) && !singlePayloadRead;
  const matchedPayloadSql = matchedPayload
    ? `\n      CROSS JOIN LATERAL (SELECT CASE WHEN ${CLOSEST_NAME_RANK_REF} IS NOT NULL
        THEN jsonb_path_query_first(p.product_payload, '$') END AS product_payload OFFSET 0) pp`
    : '';
  const plMatched = (fragment) => (matchedPayload ? readPayloadOnce(fragment) : pl(fragment));
  if (nameEvidence) {
    params[2] = candidateLimit + nameEvidence.extraCandidates;
    params[3] = rowLimit + nameEvidence.extraCandidates;
  }
  const joinSkuOffers = Boolean(includeSkuOffers);
  // Carried off the SAME offer row as the amount, on both branches (see isServedPriceAsOfEnabled).
  const listingPriceCheckedAtSql = priceAsOf ? '\n        o.price_checked_at,' : '';
  const servedPriceCheckedAtSql = priceAsOf ? '\n      served.price_checked_at,' : '';
  // Price presence is part of the serving contract on BOTH branches: shopping
  // ingesters reject price-null items. Either way this surfaces ONE
  // representative offer via a LATERAL — amount, currency and availability MUST
  // come from the same offer row (never mixed across rows), in-market first,
  // then known-unavailable last, then cheapest. Currency is never defaulted:
  // an offer without a currency is not price-quotable. The branches differ
  // only in whether the sku columns ride along, not in how the price is chosen.
  let bestOfferMarketOrder = '';
  // The same market term as a VALUE, so the served-listing pick below can
  // compare one listing's best offer against another's on the identical key.
  let bestOfferMarketRankSql = '0';
  if (marketId) {
    params.push(String(marketId).toUpperCase());
    bestOfferMarketRankSql = `CASE WHEN upper(coalesce(o.market, '')) = $${params.length} THEN 0 ELSE 1 END`;
    bestOfferMarketOrder = `${bestOfferMarketRankSql},`;
  }
  // Match #2240: unknown availability shares the sellable ranking tier. An
  // explicit inStockOnly filter below is stricter: it requires positive stock
  // evidence and never treats an unknown/null signal as an affirmative match.
  const bestOfferAvailabilityOrder = `${OFFER_AVAILABILITY_TIER_SQL},`;
  // The MAIN shopping route elects an offer scope. Require a matching live
  // offer BEFORE the candidate LIMIT, then select from that identical set in
  // the lateral. Filtering only the chosen cheapest offer afterward loses a
  // valid sibling (or an entire lower-ranked affordable product).
  // Other surfaces retain their existing unscoped SQL contract.
  const offerScopeClauses = [];
  let offerCurrencyBind = null;
  const bindOfferValue = value => { params.push(value); return `$${params.length}`; };
  if (offerScope) {
    offerScopeClauses.push("upper(trim(coalesce(o.currency, ''))) ~ '^[A-Z]{3}$'");
    offerScopeClauses.push(currentOfferSql('o.offer_payload'), currentCatalogListingSql('p'));
    const allowedMarkets = [...new Set((Array.isArray(offerScope.markets) ? offerScope.markets : [])
      .map(value => String(value || '').trim().toUpperCase()).filter(Boolean))];
    // Buyer-currency mode deliberately passes marketId=null. It is a
    // partition preference, so use the buyer carried by the scoped route.
    if (String(offerScope.buyerMarket || marketId || '').trim().toUpperCase() === 'US'
        && String(offerScope.currency || '').trim().toUpperCase() === 'USD') {
      offerScopeClauses.push(allowedMarkets.length && !allowedMarkets.includes('US')
        ? 'FALSE' : "upper(trim(o.market)) = 'US'");
    } else if (allowedMarkets.length) {
      const bind = bindOfferValue(allowedMarkets);
      // A declared different offer market is not eligible. Legacy unmarked
      // offers still rely on the existing product-market gate; no shipping
      // destination is inferred from currency, domain or retailer identity.
      offerScopeClauses.push(`(nullif(upper(trim(coalesce(o.market, ''))), '') IS NULL OR upper(trim(o.market)) = ANY(${bind}::text[]))`);
    }
    if (offerScope.inStockOnly === true) {
      const normalizedAvailability = "regexp_replace(lower(coalesce(o.availability, '')), '[^a-z0-9]', '', 'g')";
      offerScopeClauses.push(`(CASE
        WHEN ${normalizedAvailability} IN ('outofstock', 'oos', 'soldout', 'unavailable', 'false', 'discontinued') THEN FALSE
        WHEN o.inventory_quantity IS NOT NULL THEN o.inventory_quantity > 0
        WHEN ${normalizedAvailability} IN ('instock', 'available', 'true') THEN TRUE
        ELSE NULL
      END) IS TRUE`);
    }
    if (offerScope.currency) {
      offerCurrencyBind = bindOfferValue(String(offerScope.currency).trim().toUpperCase());
      offerScopeClauses.push(`upper(trim(o.currency)) = ${offerCurrencyBind}`);
    }
    if (Array.isArray(offerScope.priceRanges)) {
      const price = 'COALESCE(o.merchant_effective_price, o.list_price)';
      const ranges = offerScope.priceRanges.map(range => {
        // Validate BEFORE binding: an abandoned currency bind is a 42P18 (see seedSearchOfferScope).
        if (['min', 'max'].some(field => range[field] != null && !Number.isFinite(Number(range[field])))) return 'FALSE';
        const parts = [];
        if (range.currency) parts.push(`upper(trim(o.currency)) = ${bindOfferValue(String(range.currency).trim().toUpperCase())}`);
        for (const [field, operator] of [['min', '>='], ['max', '<=']]) {
          if (range[field] == null) continue;
          parts.push(`${price} ${operator} ${bindOfferValue(Number(range[field]))}`);
        }
        return parts.length ? `(${parts.join(' AND ')})` : 'FALSE';
      });
      offerScopeClauses.push(`(${ranges.join(' OR ') || 'FALSE'})`);
    }
  }
  const scopedOfferWhere = offerScopeClauses.length ? `AND ${offerScopeClauses.join('\n        AND ')}` : '';
  // On EVERY surface, scoped or not, and in the candidate EXISTS as well as both offer picks: an
  // offer copied off a seed is a price only in the currency that seed states (seedSearchOfferScope.
  // seedProjectedOfferInSeedCurrencySql). Not an offer-scope clause, because it is not a buyer
  // constraint: it says which rows are prices at all. `p` is the listing the offer prices in all three.
  // Interpolated at the END of the line before it, so the kill switch (off) adds not even a blank line.
  // Under a closest name the store listing (seed_data) is opened once per product for this, not once per offer.
  const seedCurrencyOfferWhere = seedProjectedOfferCurrencyGuardSql('o', 'p.product_key', { onlyCurrency: closestName ? offerCurrencyBind : null });
  const candidateOfferExists = offerScope ? `EXISTS (
          SELECT 1 FROM catalog_offers o
          ${joinSkuOffers ? 'JOIN' : 'LEFT JOIN'} catalog_skus scoped_sku ON scoped_sku.sku_key = o.sku_key
          WHERE ${joinSkuOffers ? 'scoped_sku.product_key' : 'o.product_key'} = p.product_key
            AND o.suppressed_at IS NULL
            AND COALESCE(o.merchant_effective_price, o.list_price) > 0
            AND ${matchesListingSkuSql('p', 'scoped_sku')}
            ${scopedOfferWhere}${seedCurrencyOfferWhere}
        )` : '';
  const candidateOfferWhere = candidateOfferExists && `
        AND ${candidateOfferExists}`;
  // A bare EXISTS becomes a join, and Postgres then runs it for every item of the brand BEFORE the names: in prod
  // (2026-12-23) that opened 692 store listings to answer with nothing, 240 ms. The CASE keeps it behind the name.
  const matchedOfferWhere = closestName && candidateOfferExists ? `
        AND CASE WHEN ${CLOSEST_NAME_RANK_REF} IS NOT NULL THEN ${candidateOfferExists} END` : pl(candidateOfferWhere);
  const skuOfferColumns = joinSkuOffers
    ? `
      served.sku_key,
      served.source_variant_id,
      served.sku,
      served.barcode,
      served.sku_title,
      served.visible_attributes,
      served.visible_option_labels,
      served.ingredient_ids,
      served.sku_image_url,
      served.offer_id,
      served.offer_catalog_track,
      served.offer_truth_tier,
      served.offer_readiness_tier,
      served.offer_mode,
      served.availability,
      served.inventory_quantity,
      served.currency,
      served.list_price,
      served.merchant_effective_price,
      served.estimated_best_price,
      served.price_confidence,${servedPriceCheckedAtSql}
      served.offer_source_system,
      served.offer_payload,
      -- Neutrality (P0.3 firewall): NO ownership boost. A first-party
      -- internal_merchant offer must NOT outrank an equally-relevant
      -- third-party offer for the same product — ownership is not a ranking
      -- signal, merit is. (pivota-backend removed the same +10 boost; this
      -- completes that "delete pay-to-win +10" keystone on the live gateway.)
      c.rank_score AS rank_score`
    : `
      NULL::text                 AS sku_key,
      NULL::text                 AS source_variant_id,
      NULL::text                 AS sku,
      NULL::text                 AS barcode,
      NULL::text                 AS sku_title,
      NULL::jsonb                AS visible_attributes,
      NULL::jsonb                AS visible_option_labels,
      NULL::jsonb                AS ingredient_ids,
      NULL::text                 AS sku_image_url,
      NULL::text                 AS offer_id,
      NULL::text                 AS offer_catalog_track,
      NULL::text                 AS offer_truth_tier,
      NULL::text                 AS offer_readiness_tier,
      NULL::text                 AS offer_mode,
      served.availability    AS availability,
      NULL::integer              AS inventory_quantity,
      served.currency        AS currency,
      served.list_price      AS list_price,
      served.merchant_effective_price AS merchant_effective_price,
      NULL::numeric              AS estimated_best_price,
      served.price_confidence AS price_confidence,${servedPriceCheckedAtSql}
      NULL::text                 AS offer_source_system,
      NULL::jsonb                AS offer_payload,
      c.rank_score               AS rank_score`;
  // SUPPRESSION GUARD — measured, and the measurement is the point. (Written when the sku/offer
  // branch was still a bare fan-out pair of LEFT JOINs; both branches are LATERALs now, and both
  // still carry the `suppressed_at IS NULL` filters this describes.)
  //
  // These two joins were bare while the best_offer LATERAL below (the other half of this same function)
  // has always required `suppressed_at IS NULL`. That asymmetry looks alarming because the row mapper
  // reads price straight off the joined row, and 7,294 of 22,161 offers table-wide are suppressed —
  // step5_test_rig_retirement (4,295), demo_retired_2026_07 (2,457), source_currency_or_channel_defect
  // (466) — of which 7,208 still carry a positive price and a currency, so they look servable.
  //
  // But within the population this query can actually REACH — serving_eligible joined on content_key, plus
  // activeCatalogProductSourceWhere, which already excludes test/demo merchants — the count of suppressed
  // offers on prod 2026-08-05 was ZERO of 11,236. The scary cohort is 92.6% test-rig and demo rows whose
  // PRODUCTS are excluded upstream, so they never fan out here.
  //
  // So this filter removes no rows today: no latency win, no live mispricing corrected. What it buys is a
  // closed latent hole, and the hole WAS sharp — suppressing a row is itself a write, so 7,090 of the 7,294
  // suppressed offers have updated_at >= suppressed_at, and the outer ORDER BY then ended
  // `s.updated_at DESC, o.updated_at DESC`, so a suppressed offer attaching to a serving-eligible product
  // would not merely be present, it would sort ahead of its live siblings and take the price. The
  // recency tie-break is gone now (one row per product, chosen cheapest-priced-first), so that specific
  // edge is closed twice over — but the filter stays: without it a suppressed offer would still be a
  // CANDIDATE in the LATERAL, and the likeliest instance is a source_currency_or_channel_defect row on a
  // live product — a wrong-currency amount which, being wrong, may well also be the cheapest and win.
  //
  // catalog_skus carries the same suppressed_at / suppression_reason / suppression_metadata columns and was
  // joined just as bare, so the same latent hole existed one join up and is closed here too.
  //
  // ON clause, never WHERE: these are LEFT JOINs and a WHERE would silently make them INNER, dropping every
  // product with no live sku/offer. In ON, such a product keeps its row with NULL columns and is judged by
  // the serving gate on its merits. A test asserts the outer query has no WHERE at all.
  //
  // ONE ROW PER PRODUCT, BOTH BRANCHES. The sku/offer branch used to be a bare
  // pair of LEFT JOINs that FANNED OUT — one row per (product, sku, offer) —
  // and the row mapper builds one product per ROW. Measured on prod 2026-08-05:
  // 15,961 rows for 9,289 serving-eligible products, i.e. 6,672 surplus rows;
  // 3,542 products emitted 2+ rows and one emitted 82. Three consequences, all
  // live:
  //
  //   * 727 products were served at MULTIPLE DISTINCT PRICES at once and 16
  //     under multiple currencies, because each duplicate row carried its own
  //     offer's price and nothing collapsed them.
  //   * The outer ORDER BY ended `s.updated_at DESC, o.updated_at DESC`, and
  //     Postgres DESC defaults to NULLS FIRST — so a sku carrying NO offer
  //     sorted AHEAD of the same product's priced rows. Verified on the server.
  //     Both consuming lanes dedupe first-wins (mergeCanonicalChainProductsWithSeedProducts)
  //     or not at all, so the price-less row WON: 2,816 products had an unpriced
  //     first row while a priced row existed further down. That is the sharp
  //     edge the PR #1921 comment predicted, already firing on the sku join.
  //   * The outer LIMIT counts ROWS, so duplicates ate the caller's budget and
  //     a request for N products returned fewer than N distinct ones.
  //
  // Collapsing to a LATERAL fixes all three at the source and makes the price
  // contract identical on both branches: the row carries the best in-market
  // PRICED offer by availability tier and price, with amount, currency and
  // availability from that ONE offer row. Safe to collapse because nothing downstream groups these
  // rows back into variants — of the sku/offer columns only `sku_image_url` is
  // read by the mapper, and it now describes the variant actually being priced.
  //
  // A product with no priced offer still returns its row with NULL offer
  // columns (LEFT JOIN LATERAL ... ON TRUE), emits no price, and is dropped by
  // the serving gate on its merits — the same 13 products either way.
  // The offer ranking key, projected as VALUES so one listing's best offer can
  // be compared with another listing's on exactly the key that chose each.
  const servedOfferRankColumns = `
        ${bestOfferMarketRankSql} AS served_market_rank,
        ${OFFER_AVAILABILITY_TIER_SQL} AS served_availability_tier,
        COALESCE(o.merchant_effective_price, o.list_price) AS served_price,
        o.offer_id        AS served_offer_id`;
  const listingOfferSql = joinSkuOffers
    ? `
      SELECT
        s.sku_key,
        s.source_variant_id,
        s.sku,
        s.barcode,
        s.title           AS sku_title,
        s.visible_attributes,
        s.visible_option_labels,
        s.ingredient_ids,
        s.image_url       AS sku_image_url,
        o.offer_id,
        o.catalog_track   AS offer_catalog_track,
        o.truth_tier      AS offer_truth_tier,
        o.readiness_tier  AS offer_readiness_tier,
        o.offer_mode,
        o.availability,
        o.inventory_quantity,
        o.currency,
        o.list_price,
        o.merchant_effective_price,
        o.estimated_best_price,
        o.price_confidence,${listingPriceCheckedAtSql}
        o.source_system   AS offer_source_system,
        o.offer_payload,${servedOfferRankColumns}
      FROM catalog_skus s
      JOIN catalog_offers o
        ON o.sku_key = s.sku_key
       AND o.suppressed_at IS NULL
      WHERE s.product_key = p.product_key
        AND s.suppressed_at IS NULL
        AND COALESCE(o.merchant_effective_price, o.list_price) > 0
        AND o.currency IS NOT NULL
        ${offerScope ? `AND ${matchesListingSkuSql('p', 's')}` : ''}
        ${scopedOfferWhere}${seedCurrencyOfferWhere}
      ORDER BY ${bestOfferMarketOrder}
        ${bestOfferAvailabilityOrder}
        COALESCE(o.merchant_effective_price, o.list_price) ASC,
        -- At the SAME price a real variant beats the synthetic product-level sku (\`<pk>::canonical\`,
        -- whose source_variant_id is the product key). The hashed offer_id alone picked between them at
        -- random, and a card carrying the synthetic id cannot be matched to the store's variant:
        -- liveMerchantSearchPrice reported variant_missing on 4 of 17 bluemercury.com cards (2026-09-25).
        -- Also the placeholder ids the backend derives when a store gives no variant id ('default',
        -- '<id>-default'; services/variant_identity.py): none of them names a variant the store sells.
        CASE WHEN s.sku_key LIKE '%::canonical' OR s.source_variant_id IS NULL OR s.source_variant_id = s.product_key
               OR s.source_variant_id = 'default' OR s.source_variant_id LIKE '%-default'
          THEN 1 ELSE 0 END ASC,
        o.offer_id ASC
      LIMIT 1`
    : `
      SELECT o.currency, o.list_price, o.merchant_effective_price, o.availability,
        -- Was NULL::text in the outer SELECT, so a product served through this branch could never carry the
        -- confidence its own chosen offer row holds.
        o.price_confidence,${listingPriceCheckedAtSql}${servedOfferRankColumns}
      FROM catalog_offers o${offerScope ? '\n      LEFT JOIN catalog_skus s ON s.sku_key = o.sku_key' : ''}
      WHERE o.product_key = p.product_key
        AND o.suppressed_at IS NULL
        AND COALESCE(o.merchant_effective_price, o.list_price) > 0
        AND o.currency IS NOT NULL
        ${offerScope ? `AND ${matchesListingSkuSql('p', 's')}` : ''}
        ${scopedOfferWhere}${seedCurrencyOfferWhere}
      ORDER BY ${bestOfferMarketOrder}
        ${bestOfferAvailabilityOrder}
        COALESCE(o.merchant_effective_price, o.list_price) ASC,
        o.offer_id ASC
      LIMIT 1`;
  // THE CARD SHOWS THE PRODUCT'S BEST OFFER, NOT ITS RECALLED LISTING'S.
  //
  // A product (content_key) can have several listings — one per retailer — and
  // recall ranks LISTINGS: whichever listing's title matches the query best is
  // the row that earns the position. The LATERAL above used to pick the best
  // offer INSIDE that one listing only (s.product_key = c.product_key), so the
  // #2242 stock tier never compared two sellers. Measured live 2026-09-22:
  // "Purito Oat-in Calming Gel Cream" served ohlolly.com $21 out_of_stock as
  // result #1 because ohlolly's title is the exact query (+100), while
  // sokoglam.com's in-stock $19.50 listing of the SAME content_key ranked 144th
  // of 160 on its shorter title. Nothing downstream collapsed them — two
  // separately ranked rows, the first one unsellable.
  //
  // So the row's SELLER — every listing-derived column: merchant, listing key,
  // source id, URL, signature, payload, and the whole sku/offer block — is taken
  // from ONE listing, the one holding the best offer across all of the
  // product's servable listings, on the SAME key #2242 orders offers by (market,
  // then OFFER_AVAILABILITY_TIER_SQL, then price, then offer_id; a listing with
  // no priced offer sorts last). Lexicographic min of per-listing mins is the
  // global min, so this is the product's best offer. What the row EARNED stays
  // with the recalled row: rank_score and the ordering keys, plus the product
  // content the downstream ranker re-scores (title, description, brand, type,
  // category, image, fashion fields) — swapping those would let the JS ranker
  // move the card back to the recalled listing's position (the flagship case:
  // sokoglam's own title is what ranked it 144th).
  //
  // NEVER SPLICED: the listing columns and the offer columns come from the same
  // `served` row, and product_payload rides with them because the card builder
  // falls back to it for URL, source id and availability.
  //
  // SIBLINGS PASS THE RECALLED ROW'S OWN PRODUCT-LEVEL FILTERS: the serving
  // eligibility column, activeCatalogProductSourceWhere (test/demo merchants,
  // inactive stores), the external-seed source-unavailable gate, the request's
  // offer scope (market/currency/budget/inStockOnly EXISTS), merchant, market
  // and brand clauses — the SAME SQL fragments, over the same aliases. Plus
  // suppressed_at IS NULL and sync_status = 'live', which recall itself does not
  // check today; a sibling is only ever held to more, never less. The query's
  // relevance WHERE is deliberately NOT re-applied: the product already earned
  // its place, and a sibling's own title wording is not a filter on the product.
  //
  // ONE LISTING PER CARD, NO DUPLICATES, NO LOST PRODUCTS. When several recalled
  // rows share a content_key (the flagship: both ohlolly and sokoglam were
  // recalled), they are numbered in served order (listing_slot) and slot k takes
  // the k-th listing of the product in best-offer order. The pool always
  // contains every recalled row of the key, so it is never shorter than the
  // slots: row count, row order and the set of served listings for a fully
  // recalled product are unchanged — only WHICH position shows WHICH seller
  // moves. A key with one listing, or a NULL content_key, is its own pool of
  // one: identical to before.
  //
  // COST is bounded by the already-cut candidate rows (LIMIT $3), never the
  // recall set: one catalog_products lookup per row by product_key OR
  // content_key (idx_catalog_products_content_key, pivota-backend mig 083), and
  // the per-listing best-offer LATERAL for each pool member — ~1.02 per row on
  // prod (8,514 of 8,681 servable content_keys have one listing).
  const skuOfferJoinSql = `
    JOIN LATERAL (
      SELECT
        COALESCE(m.merchant_id, p.merchant_id) AS merchant_id,
        m.merchant_name         AS merchant_name,
        m.primary_platform      AS merchant_primary_platform,
        p.product_key,
        p.platform,
        p.source_product_id,
        p.canonical_url,
        p.catalog_track,
        p.truth_tier,
        p.readiness_tier,
        p.pdp_scope,
        p.source_system,
        p.product_payload,
        p.freshness_json,
        p.pivota_signature_id,
        p.pivota_canonical_url,
        p.updated_at            AS product_updated_at,
        listing_offer.*
      FROM catalog_products p
      LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id
      LEFT JOIN LATERAL (${listingOfferSql}
      ) listing_offer ON TRUE
      WHERE p.product_key = c.product_key
         OR (
           c.content_key IS NOT NULL
           AND p.content_key = c.content_key
           AND (
             p.product_key IN (SELECT r.product_key FROM candidate_products r WHERE r.content_key = c.content_key)
             OR (
               p.suppressed_at IS NULL
               AND coalesce(p.sync_status, 'live') = 'live'
               AND EXISTS (
                 SELECT 1 FROM index_pipeline_state served_ips
                 WHERE served_ips.content_key = p.content_key
                   AND served_ips.${eligibilityColumn} = TRUE
               )
               AND ${activeCatalogProductSourceWhere('p', 'm')}
               ${externalSeedUnavailableWhere}
               ${candidateOfferWhere}
               ${merchantClause}
               ${marketWhere}
               ${brandWhere}
             )
           )
         )
      ORDER BY
        (listing_offer.served_price IS NULL),
        listing_offer.served_market_rank,
        listing_offer.served_availability_tier,
        listing_offer.served_price,
        listing_offer.served_offer_id,
        p.product_key
      OFFSET c.listing_slot - 1
      LIMIT 1
    ) served ON TRUE`;
  // No sku/offer tie-break: there is exactly one row per product now, and the
  // `s.updated_at DESC, o.updated_at DESC` that used to be here is precisely
  // what sorted price-less rows first (DESC => NULLS FIRST).
  const skuOfferOrderSql = '';

  // Set-diversity quota at the candidate cut (#1927 part 1 — see the
  // MULTI_PRODUCT_SET_* block at the top of this file for the prod
  // measurements). Flag off (or a set-seeking query) contributes ZERO bytes:
  // the statement keeps its single `candidate_products` CTE carrying its own
  // ORDER BY / LIMIT $3, exactly as before.
  //
  // Flag on, the CTE splits: `matched_products` computes rank over everything
  // the WHERE admitted (no ordering, no cut), and `candidate_products` applies
  // the cut with the quota in its ORDER BY. The window is PARTITIONed BY
  // rank_score so a set is only ever ranked against sets it is TIED with, and
  // `set_quota_demoted` sorts after rank_score for the same reason: a demoted
  // set still outranks every row in a lower tie group.
  const setDiversityProjectionSql = setDiversityEnabled
    ? `\n        (${PRODUCT_FAMILY_SQL} = '${MULTI_PRODUCT_SET_FAMILY}') AS is_multi_product_set,`
    : '';
  let setDiversityCteSql = '';
  let innerOrderLimitSql = `
      ORDER BY rank_score DESC, ${innerTiebreakSql}
      LIMIT $3`;
  if (setDiversityEnabled) {
    const setQuota = Math.max(1, Math.ceil(candidateLimit * MULTI_PRODUCT_SET_QUOTA_SHARE));
    params.push(setQuota);
    const setQuotaBind = `$${params.length}`;
    innerOrderLimitSql = '';
    setDiversityCteSql = `,
    candidate_products AS (
      SELECT
        m.*,
        CASE
          WHEN m.is_multi_product_set
           AND row_number() OVER (
                 PARTITION BY m.rank_score, m.is_multi_product_set
                 ORDER BY ${quotaTiebreakSql}
               ) > ${setQuotaBind}
          THEN 1 ELSE 0
        END AS set_quota_demoted
      FROM matched_products m
      ORDER BY rank_score DESC, set_quota_demoted ASC, ${quotaTiebreakSql}
      LIMIT $3
    )`;
  }
  // See isNarrowRankEnabled. Flag off, every string below is exactly what this statement always carried.
  const narrowRank = isNarrowRankEnabled();
  const wideColumnsSql = `
        COALESCE(m.merchant_id, p.merchant_id) AS merchant_id,
        m.merchant_name         AS merchant_name,
        m.primary_platform      AS merchant_primary_platform,
        p.product_key,
        p.platform,
        p.source_product_id,
        p.title                 AS product_title,
        p.description           AS product_description,
        p.brand,
        p.product_type,
        p.category,
        p.category_path,
        p.canonical_url,
        p.image_url             AS product_image_url,
        p.catalog_track,
        p.truth_tier,
        p.readiness_tier,
        p.pdp_scope,
        p.source_system,
        p.product_payload,
        p.freshness_json,
        p.content_key,
        p.pivota_signature_id,
        p.pivota_canonical_url,
        -- Phase O-5b: structured fashion fields with per-field provenance.
        -- Surfaced into product.fashion_meta downstream; the confidence
        -- gate in pdpBuilder.pickFashionMeta drops low-trust derived
        -- values from merchant-facing prose. Columns added in
        -- pivota-backend mig 094.
        p.material,
        p.material_source,
        p.material_confidence,
        p.care,
        p.care_source,
        p.care_confidence,
        p.size_guide,
        p.size_guide_source,
        p.size_guide_confidence,
        p.updated_at            AS product_updated_at,`;
  const rankColumnsSql = narrowRank
    ? `
        p.product_key,
        p.updated_at            AS product_updated_at,`
    : wideColumnsSql;
  if (narrowRank) {
    // The cut moves to `candidate_keys` (narrow rows); `candidate_products` keeps its name and its
    // columns, so candidate_slots and the outer SELECT read it unchanged.
    setDiversityCteSql = setDiversityCteSql.replace('\n    candidate_products AS (', '\n    candidate_keys AS (');
    // THE FENCE. Narrow columns alone did not narrow the set-quota sort: `matched_products` is inlined,
    // and the window's CASE over `m.is_multi_product_set` is evaluated ABOVE the sort, so the planner
    // carried that expression's inputs -- pp.product_payload, already decompressed by the single read,
    // plus title/product_type/category_path for the name-evidence mark -- through the sort of every
    // admitted row. Review of #2465 measured it at prod's flags on a 32k-row catalog (6.4KB payloads,
    // work_mem 4MB): 71MB / 17,781 temp blocks with the flag on against 80MB off. `OFFSET 0` keeps the
    // scoring CTE from being pulled up, so its marks reach the window as plain columns: 0 temp blocks,
    // and no tuplestore write (which MATERIALIZED would add). Only the set-quota form needs it: without
    // set diversity the cut is the scoring CTE's own ORDER BY / LIMIT, a bounded top-N.
    if (setDiversityEnabled) innerOrderLimitSql = '\n      OFFSET 0';
    setDiversityCteSql += `,
    candidate_products AS (
      -- Display columns for the survivors only, by primary key (1:1). See isNarrowRankEnabled.
      SELECT${wideColumnsSql}${setDiversityEnabled ? '\n        k.is_multi_product_set,' : ''}${nameEvidence ? '\n        k.name_evidence_admitted,' : ''}${closestName ? `\n        k.${CLOSEST_NAME_COLUMN},` : ''}
        k.rank_score${setDiversityEnabled ? ',\n        k.set_quota_demoted' : ''}
      FROM candidate_keys k
      JOIN catalog_products p ON p.product_key = k.product_key
      LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id
    )`;
  }
  const candidateCteName = setDiversityEnabled ? 'matched_products' : (narrowRank ? 'candidate_keys' : 'candidate_products');

  // Rank score weights mirror pivot_query_service.py exactly so canonical
  // recall ranks identically across the backend's HTTP API and this gateway
  // helper. Drift here would surface as inconsistent top-N between the two.
  // The +200 multi_merchant_canonical bonus is the dominant term — UNLESS
  // CANONICAL_CATALOG_RANK_V2 is enabled, in which case the pdp_scope arm is
  // the rank-v2 match-quality block built above (canonicalScopeRankArms) and
  // the gateway intentionally diverges from the backend's legacy weights.
  const sql = `
    WITH ${nameEvidenceCteSql}${candidateCteName} AS (
      SELECT${rankColumnsSql}${plMatched(setDiversityProjectionSql)}${pl(nameEvidenceProjectionSql)}
        (
          ${pl(skuIdentityScore)}
          CASE WHEN LOWER(COALESCE(p.source_product_id, '')) = $1         THEN 105 ELSE 0 END +
          CASE WHEN LOWER(COALESCE(p.title, '')) = $1                     THEN 100 ELSE 0 END +
          CASE WHEN LOWER(COALESCE(m.merchant_name, '')) = $1             THEN  90 ELSE 0 END +
          CASE WHEN LOWER(COALESCE(p.brand, '')) = $1                     THEN  80 ELSE 0 END +${pl(nameEvidenceRankArm)}
          ${plMatched(canonicalScopeRankArms)}
          ${pl(categoryScore)}${pl(categoryBrowseTextArm)}
          ${pl(verticalScore)}
          ${pl(tokenScore)}
        ) AS rank_score
      FROM catalog_products p
      INNER JOIN index_pipeline_state ips
        ON ips.content_key = p.content_key
       AND ips.${eligibilityColumn} = TRUE
      LEFT JOIN catalog_merchants m ON m.merchant_id = p.merchant_id${payloadLateralSql}${closestName ? closestName.lateralSql : ''}${matchedPayloadSql}
      WHERE ${whereClause}
        AND ${pl(activeCatalogProductSourceWhere('p', 'm'))}
        ${plMatched(externalSeedUnavailableWhere)}
        ${matchedOfferWhere}
      ${pl(merchantClause)}
      ${pl(marketWhere)}
      ${pl(brandWhere)}${innerOrderLimitSql}
    )${setDiversityCteSql},
    candidate_slots AS (
      -- listing_slot: which of the product's listings (in best-offer order)
      -- this row shows. Numbered in served order; a NULL content_key is a
      -- product of one. See skuOfferJoinSql.
      SELECT
        c.*,
        CASE WHEN c.content_key IS NULL THEN 1
             ELSE row_number() OVER (PARTITION BY c.content_key ORDER BY c.rank_score DESC, ${outerTiebreakSql})
        END AS listing_slot
      FROM candidate_products c
    )
    SELECT
      served.merchant_id,
      served.merchant_name,
      served.merchant_primary_platform,
      served.product_key,
      served.platform,
      served.source_product_id,
      c.product_title,
      c.product_description,
      c.brand,
      c.product_type,
      c.category,
      c.category_path,
      served.canonical_url,
      c.product_image_url,
      served.catalog_track,
      served.truth_tier,
      served.readiness_tier,
      served.pdp_scope,
      served.source_system,
      served.product_payload,
      served.freshness_json,
      c.content_key,
      served.pivota_signature_id,
      served.pivota_canonical_url,
      c.material,
      c.material_source,
      c.material_confidence,
      c.care,
      c.care_source,
      c.care_confidence,
      c.size_guide,
      c.size_guide_source,
      c.size_guide_confidence,
      served.product_updated_at,${nameEvidenceOuterColumnSql}
      -- The listing recall ranked, when the served listing is a sibling. Lets
      -- lane merges dedupe the recalled listing's other appearances (the seed
      -- lane keys on it) so a swap never adds a second card for the product.
      c.product_key             AS recalled_product_key,
      c.source_product_id       AS recalled_source_product_id,
      ${skuOfferColumns}
    FROM candidate_slots c
    ${skuOfferJoinSql}
    ORDER BY rank_score DESC, ${outerTiebreakSql}${skuOfferOrderSql}
    LIMIT $4
  `;

  const result = await pgQuery(sql, params);
  const foundRows = Array.isArray(result?.rows) ? result.rows : [];
  const rows = closestName ? applyClosestName(foundRows, closestName) : foundRows;
  // #1927 part 2 — the head cap. The quota above changes WHICH rows survive the
  // cut; it deliberately leaves the first `setQuota` sets in their natural
  // positions, so on the measured query the top-8 was still 4/8 sets after the
  // quota alone. This is the part the shopper sees. Applied here rather than in
  // the outer ORDER BY because there is exactly one row per product (both
  // LATERAL branches) and row_limit >= candidate_limit always, so the array is
  // the full candidate set — reordering it in JS and in SQL are equivalent, and
  // this form is directly unit-testable.
  return setDiversityEnabled ? applyMultiProductSetTopCap(rows).rows : rows;
}

module.exports = {
  fetchCanonicalChainRows,
  // Exported so buyable sargableTextWhere callers can stamp the EFFECTIVE
  // sargable state into telemetry: the opt-in is honored only while the
  // recall_doc arm is on (see citableSargableLane), so a literal `true`
  // stamp would lie in flag-off environments.
  isRecallDocMatchEnabled,
  // Exported so a browse-mode caller can stamp into telemetry whether the
  // union actually ran, rather than asserting the intent — the same reason
  // isRecallDocMatchEnabled is exported above.
  isCategoryBrowseTextUnionEnabled,
  // Exported so a caller can stamp whether the candidate-key prefilter was on for its request.
  isCandidateKeyPrefilterEnabled,
  isSinglePayloadReadEnabled,
  isNarrowRankEnabled,
  // Exported so the card mapper publishes the freshness fields only when the SQL carries them.
  isServedPriceAsOfEnabled,
  // Exported so callers whose lane preserves recall order (the
  // ingredient-recall-direct lane) can stamp the EFFECTIVE set-diversity state
  // into telemetry, the same way isRecallDocMatchEnabled is used above.
  isSetDiversityEnabled,
  // Exported for the same telemetry reason as the two above, and so the
  // recall-parity harness can stamp the lane config it actually measured.
  isFormAgreementEnabled,
  // Exported so serving lanes can stamp whether the arm actually fired for a
  // given request, not merely whether the flag is set.
  formAgreementEffectiveFor,
  // THE LANE CONFIG THE BUYABLE BEAUTY MAINLINE SERVES WITH.
  //
  // Every optional param of fetchCanonicalChainRows defaults to OFF, and each
  // caller opts in differently. Any measurement harness that restates those
  // params instead of reading them measures a lane nobody serves — which is
  // exactly what happened: scripts/audit-recall-lane-parity.cjs never passed
  // tokenMatch, so ADR-020's designated parity instrument ran with the
  // +25/token arm dark from its first run until 2026-08-07. Catalog-lane
  // precision@8 over the in-domain corpus read 59.8% that way and 75.0%
  // configured as prod serves. #1933 changed the mainline's params without
  // touching the harness; nothing failed, the numbers just quietly meant
  // something else.
  //
  // Callers that need to REPLICATE the mainline lane should spread this rather
  // than listing params, so a new flag reaches them by construction.
  mainlineLaneConfig,
  // Exposed for tests so the upper bounds can be asserted.
  __internal: {
    PRODUCT_FORM_TITLE_PATTERNS,
    queryFormTitlePatterns,
    DEFAULT_LIMIT,
    CANDIDATE_LIMIT_MIN,
    CANDIDATE_LIMIT_MAX,
    ROW_LIMIT_MIN,
    ROW_LIMIT_MAX,
    normalizeQuery,
    clampLimit,
    normalizeBrandFilterTerm,
    buildBrandFilterTerms,
    RECALL_DOC_PATTERN_CAP,
    isRecallDocMatchEnabled,
    isCategoryBrowseTextUnionEnabled,
    isCandidateKeyPrefilterEnabled,
    whereReadsOnlyCandidateRow,
    isSinglePayloadReadEnabled,
    isServedPriceAsOfEnabled,
    servedPriceAsOfState,
    isMissingPriceCheckedAtColumn,
    readPayloadOnce,
    buildRecallDocMatchPatterns,
    isRankV2Enabled,
    isDeterministicTiebreakEnabled,
    buildSignificantTokens,
    isSetDiversityEnabled,
    applyMultiProductSetTopCap,
    rowIsMultiProductSet,
    MULTI_PRODUCT_SET_FAMILY,
    MULTI_PRODUCT_SET_QUOTA_SHARE,
    MULTI_PRODUCT_SET_TOP_CAP_WINDOW,
    MULTI_PRODUCT_SET_TOP_CAP_MAX,
  },
};
