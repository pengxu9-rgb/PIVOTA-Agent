# Catalog Name Search Eval Harness

Deterministic offline regression harness and read-only live-DB runner for [`src/services/catalogNameSearch.js`](../src/services/catalogNameSearch.js), implementing `merchpaz_architecture_review_2026_12_25.md` §E.5 and encoding the Step 6 replacement gate from `release-coordination/beauty-path-or-not-1225/README.md`.

> **Important scope note:** The checked-in fixture (`tests/fixtures/catalog_name_search_eval_v1.json`) is a **synthetic offline regression corpus** (using RFC 2606 `.example` domains). Passing `--assert-thresholds` offline verifies parser/SQL/filtering/ordering invariants and Step 6 math — it does **not** replace the live catalog + Shopify side-by-side judgment required before switching Step 6 in production.

## Components

- **`src/services/catalogNameSearchEval.js`**:
  - `createInMemoryQueryWithBudget(corpus)` — simulates the two bounded SQL reads emitted by `catalogNameSearch.js` (`catalog_products.name_norm` + `index_pipeline_state` + `catalog_offers` lateral + `activeCatalogProductSourceWhere` + `seedProjectedOfferCurrencyGuardSql`, and unlinked `external_product_seeds.search_text` + `seedCurrencySql` + suppression + `NOT EXISTS` link guards).
  - `createReadOnlyQueryWrapper(liveQueryWithBudget)` — strictly refuses non-`SELECT`/`WITH` or mutating SQL keywords when `--live-db` is enabled.
  - `evaluateStep6ReplacementRule({ candidate, baseline })` — evaluates the exact Step 6 numeric rule against baseline `A today` (`49/100` searches with `3+` right products in top 10, `46%` wrong share).
  - `runCatalogNameSearchEval(options)` — runs suites through `searchCatalogByName`, computes per-suite and per-vertical metrics, checks safety/ordering invariants, and evaluates thresholds.
- **`tests/fixtures/catalog_name_search_eval_v1.json`**:
  - `325` `catalog_products` rows and `345` `external_product_seeds` rows (including attached seeds mirroring live schema, unlinked seed-only listings, duplicate normalized URLs across `www.` / `/collections/all/` / `?variant=`, description traps in `search_text`, title/INCI retinoid traps, accessory/remover/brush traps, multi-market `US`/`SG` items including `SGD` seeds stored under the `US` serving partition, and negative controls for demo rigs, `serving_eligible: false`, `suppressed_at`, `source_unavailable_v1`, `exclude_from_recall`, and mismatched column/snapshot currencies).
  - Zero ADR-009 sentinel merchant literals anywhere in the fixture or engine.
- **`scripts/eval_catalog_name_search.cjs`**: deterministic CLI runner.
- **`tests/catalog_name_search_eval.node.test.cjs`**: Node test suite verifying corpus counts, invariants, Step 6 boundary math, read-only live guard, and deterministic CLI `--json` output.

## Suites (§E.5)

| Suite | Count | Description |
| --- | ---: | --- |
| `unseen_100` | `100` | `50` beauty (skincare, makeup, haircare, fragrance, sets, `without retinol`, `fragrance free`, `sulfate free`, `SG` items) + `50` non-beauty (apparel, footwear, electronics, home/kitchen, fitness, pet, accessories, `SG` items). |
| `exact_beauty_64` | `64` | `64` exact beauty product-name queries (`54` in `catalog_products`, `10` unlinked `external_product_seeds`-only — exceeding §E.5's `>= 8` requirement; includes `4` `SG` items). |
| `exact_non_beauty_45` | `45` | `45` exact non-beauty product-name queries (`38` in `catalog_products`, `7` unlinked `external_product_seeds`-only; includes `3` `SG` items). |

## Step 6 Replacement Rule

Fixed in `release-coordination/beauty-path-or-not-1225/README.md` against baseline **A today** (`49` searches with `3+` right products in top 10, `wrong_share = 0.46`):

1. **Standard arm:** `searches_with_3plus_right >= baseline.searches_with_3plus_right` AND `wrong_share <= baseline.wrong_share + 0.03` (at default baseline: `>= 49` and `<= 49.00%`).
2. **High-recall arm:** `searches_with_3plus_right >= baseline.searches_with_3plus_right + 10` AND `wrong_share <= baseline.wrong_share + 0.10` (at default baseline: `>= 59` and `<= 56.00%`).
3. Production switch still requires confirmation on 100 unseen queries (50 outside beauty) judged blind.

## Metrics & Invariants

Per suite and per vertical (`beauty`, `non_beauty`), evaluated on top `K` results (default `10`):

- Relevance: `searches_total`, `searches_with_3plus_right`, `searches_with_1plus_right`, `empty_pages`, `right_products`, `shown_products`, `wrong_products`, `wrong_share`.
- Exact-name recall: `exact_queries_total`, `exact_top1_hits`, `exact_top3_hits`, `exact_top10_hits`, plus `seed_only_exact_*` breakdown.
- Invariants (must be `0` offline):
  - `trap_leak_count` broken down into `description_trap_leaks`, `retinoid_exclusion_leaks`, `accessory_trap_leaks`, `negated_title_trap_leaks`.
  - `connected_store_ordering_violations` — connected `internal_merchant` rows must never rank ahead of non-connected rows inside the same `(exact, modifier_score)` bucket.
  - `duplicate_page_violations` — normalized `pageKeyOf` must appear at most once in top `K`.
  - `market_currency_violations` — served row currency must match the buyer market's serving currency.
  - `degraded_queries` — zero `upstream_degraded` responses.

## Usage

```bash
# Run full offline evaluation with threshold assertions
node scripts/eval_catalog_name_search.cjs --assert-thresholds

# Emit deterministic JSON report (byte-identical across offline runs)
node scripts/eval_catalog_name_search.cjs --json --assert-thresholds

# Run a single suite
node scripts/eval_catalog_name_search.cjs --suite exact_beauty_64

# Opt-in strictly read-only live DB run (requires DATABASE_URL; unlabeled operational metrics only)
DATABASE_URL=... node scripts/eval_catalog_name_search.cjs --live-db --json
```

## Baseline Offline Result (`catalog_name_search_eval_v1`)

- `unseen_100`: `3+_right=100/100` (`50` beauty + `50` non-beauty), `empty=0`, `right=381/392`, `wrong_share=2.81%` (`beauty=5.53%`, `non_beauty=0.00%`), `traps=0`, `conn_order=0`, `dup_pages=0`, `currency=0`, `step6_gate=PASS (standard)`.
- `exact_beauty_64`: `top1=64/64 (100.00%)`, `top3=64/64 (100.00%)`, `seed_only_top3=10/10`, `non_exact_tail_share=0.00%` (`64/64` right/shown), `traps=0`, `conn_order=0`, `dup_pages=0`, `currency=0`.
- `exact_non_beauty_45`: `top1=45/45 (100.00%)`, `top3=45/45 (100.00%)`, `seed_only_top3=7/7`, `non_exact_tail_share=0.00%` (`45/45` right/shown), `traps=0`, `conn_order=0`, `dup_pages=0`, `currency=0`.

## Precision Guards Verified in `src/services/catalogNameSearch.js`

1. **Right-headed noun-phrase guard (`hasTrailingConflictingProductNoun`)**: Rejects rows where the matched head word modifies a different trailing concrete product noun before any prepositional/negation clause (e.g. `"Radiant Serum Concealer"` for `"dark spot serum"`, `"Catnip Plush Mouse Cat Toy"` for `"wireless mouse"`, `"Short Sleeve Linen Shirt"` for `"laptop sleeve"`, `"Wide Cap Insulated Flask"` for `"baseball cap"`, `"Daily Cream Cleanser"` / `"Soft Velvet Cream Blush"` for `"retinol-free night cream"`).
2. **Incompatible sub-compound guard (`hasIncompatibleSubcategoryPrefix`) & `'leave in'` retention**: Prevents specialized compound sub-types (`dry shampoo`, `scalp/eye/lash/hair/nail serum`, `eye/hand/curl/body/shave cream`, `lip/cleansing balm`, `hair/lip/eye mask`, `lip/brow tint`, `scalp/face/dish/paper towel`) from matching bare parent head nouns unless asked for, and preserves `'in'` in `'leave in conditioner'`.
3. **Zero/weak-modifier tail pruning**: Drops `0`-modifier head-only padding once exact or core-modifier matches exist, while preserving head-only fallback when a sparse catalog has zero modifier hits.
4. **Surface-finish exception on `'mirror'`**: Allows `"Mirror Shine Lip Gloss"` / `"Mirror Glaze"` finishes while continuing to reject handheld mirror accessories.
