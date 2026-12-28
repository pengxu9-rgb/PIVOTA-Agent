# Catalog Name Search: Live Price Overlay & Freshness Withholding

Implements `merchpaz_architecture_review_2026_12_25.md` §D and §E.4 inside `src/services/catalogNameSearch.js`.

## Flags (Default-Off, Read Per Call)

| Flag | Values | Default | Behavior |
|---|---|---|---|
| `NAME_SEARCH_LIVE_PRICE_ENABLED` | `'1'` enables; anything else is off | off | Runs live merchant price/stock overlay on every served page (`page >= 1`), including queries with `price_min`, `price_max`, or `in_stock_only`. |
| `NAME_SEARCH_LIVE_PRICE_BUDGET_MS` | Integer clamped to `[100, 2500]` | `1200` | Caps the wall-clock live overlay budget per search; further bounded by remaining `budgetMs`. |
| `SEARCH_OLD_PRICE_WITHHOLD` | `off` \| `shadow` \| `on` (via `searchOldPrice.oldPriceMode(env)`) | `off` | Tracks stored-price read provenance (`PRICE_READ_AT`) and withholds stale (>7 days) or queried-but-undated (`null`) external prices after the live overlay step. Automatically forced `off` in `PIVOTA_ENV=sandbox`. |

When both `NAME_SEARCH_LIVE_PRICE_ENABLED` and `SEARCH_OLD_PRICE_WITHHOLD` are unset/off, SQL queries, card shapes, and `metadata.name_search` remain unchanged and `liveMerchantSearchPrice` is not loaded.

## Stored-Price Read Timestamp Provenance (`PRICE_READ_AT`)

When `oldPriceMode(env)` is `'shadow'` or `'on'`:

- **`catalog_products`**: SQL selects `o.price_checked_at` and `o.is_first_party` from the winning `catalog_offers` row inside the `LATERAL` subquery.
  - `product_payload.seed_data.snapshot.extracted_at` (the import-time copy) is **never** used to date catalog rows.
  - If Postgres responds with `42703` mentioning `price_checked_at`, the query retries once without `o.price_checked_at` and backs off for 10 minutes (`PRICE_CHECKED_AT_RETRY_MS`), leaving `[PRICE_READ_AT]` as `undefined` (`unasked`) so cards are not falsely withheld.
  - If a mock/caller row omits the `price_checked_at` property, `[PRICE_READ_AT]` remains `undefined` (`unasked`). If the column is present and `null` (or invalid/future), `[PRICE_READ_AT]` is `null` (`undated`).
- **Unlinked `external_product_seeds`**: SQL selects `eps.seed_data->'snapshot'->>'extracted_at' AS extracted_at`. When absent/invalid/future, `[PRICE_READ_AT]` is `null` (`undated`).
- `[PRICE_READ_AT]` is a `Symbol` (`Symbol.for('pivota.search.priceReadAt')`) so it never serializes to JSON; `withholdOldPrices` removes it on withheld rows.

## All-Page Live Merchant Overlay & Post-Overlay Enforcement

Unlike legacy beauty search (which skipped `page > 1` and skipped queries with budget constraints), when `NAME_SEARCH_LIVE_PRICE_ENABLED === '1'`:

1. Runs `deps.overlayLivePrices` (defaulting to lazy-loaded `liveMerchantSearchPrice.overlayLiveMerchantSearchPrices`) on every served page (`page >= 1`), even when `price_min`, `price_max`, or `in_stock_only` are set.
2. Processes served candidates in chunks of at most `20` cards (matching `liveMerchantSearchPrice`'s 20-card window) so `page_size > 20` is also covered.
3. Passes a temporary `merchant_canonical_url` hint for `catalog_products` rows that only carry `canonical_url` / `product_url`, then removes that synthetic property after the overlay returns.
4. Enforces the wall-clock deadline (`min(deadlineAt, now() + configuredLiveBudgetMs)`). If the overlay throws, times out, or remaining budget is `< 50 ms`, the search **fails open to stored rows**, records `error_reason` (`overlay_error`, `overlay_timeout`, or `budget_exhausted`), and halts further overlay rounds for that request.
5. Enforces post-overlay constraints before serving:
   - Drops cards removed by the overlay (`SERVE_LIVE_MERCHANT_PRICE_DROP_GONE` / missing rows).
   - Under `price_min` / `price_max`: drops rows whose updated price falls outside `[price_min, price_max]`, is non-positive/missing, or whose updated currency differs from the buyer market's serving currency.
   - Under `in_stock_only`: drops rows updated to `in_stock === false`, `available === false`, unavailable `availability` text (string wins over stale boolean), or `inventory_quantity <= 0`.
   - Backfills dropped slots from remaining ranked deduplicated candidates on the page (up to `MAX_BACKFILL_ROUNDS = 3` extra rounds while budget remains) and adjusts `total`, `page_size`, and `has_more` honestly.

## 7-Day Freshness Withhold & Explicit Price/Stock Filters

After the live overlay runs (or directly on the page when `NAME_SEARCH_LIVE_PRICE_ENABLED` is off):

- `withholdOldPrices` from `src/services/searchOldPrice.js` classifies each row:
  - Live-answered rows (`price_source` in `['merchant_live', 'merchant_cache']`) keep their price/stock (`answered`).
  - Connected first-party internal merchant rows (`is_first_party === true && catalog_track === 'internal_merchant' && isConnectedStoreRow(row)`) are exempt and keep their stored price/stock (`connected_first_party_exempt`). Brand-direct `external_referral` rows with `is_first_party === true` are **not** exempt.
  - External rows (and non-first-party internal rows) with `price_checked_at` / `extracted_at` older than 7 days (`old`) or queried as `null` (`undated`) are replaced by `withheldRow` (`commerce_verification: { required: true, status: 'live_quote_required', reasons: ['stale_snapshot'], price_trusted: false, availability_trusted: false }`) in `'on'` mode.
  - In `'shadow'` mode, no product rows are modified; counts are recorded only.
- **Explicit price/stock filters in `'on'` mode**:
  - When no `price_min`, `price_max`, or `in_stock_only` filter was requested, withheld rows remain in the result list with `commerce_verification: live_quote_required`.
  - When `price_min` / `price_max` is explicitly requested, withheld rows (`price_trusted === false`) **must not** falsely satisfy the filter: they are dropped (`dropped_for_constraint_count`) and backfilled from remaining ranked candidates (returning `empty_reason: 'filtered_out'` if none survive).
  - Likewise, when `in_stock_only` is explicitly requested, withheld rows (`availability_trusted === false`) are dropped and backfilled.

## Internal Non-PII Metadata

When active, `metadata.name_search` carries non-PII integer counts/flags only (no prices, IDs, URLs, titles, hosts, or query text):

- `metadata.name_search.live_price`: `enabled`, `attempted`, `budget_ms`, `rounds`, `checked_count`, `verified_count`, `cache_hit_count`, `drift_count`, `gone_count`, `dropped_gone_count`, `dropped_price_count`, `dropped_stock_count`, `dropped_currency_count`, `backfilled_count`, `deadline_exceeded`, `error_reason`.
- `metadata.name_search.old_price`: `mode`, `rows`, `answered`, `fresh`, `old`, `undated`, `unasked`, `unpriced`, `connected_first_party_exempt`, `lose_price`, `withheld_count`, `dropped_for_constraint_count`.

`mcp-server/src/partnerSearchAnswer.js` strips `metadata.name_search` on the partner wire.

## Rollout Notes

- Sandbox environments (`PIVOTA_ENV=sandbox`) already force `SEARCH_OLD_PRICE_WITHHOLD` to `off` via `src/config/sandbox.js`. When enabling sandbox boot checks for name-search live reads, keep `NAME_SEARCH_LIVE_PRICE_ENABLED` unset/off in sandbox.
- Keep ADR-009 intact: unlinked `external_product_seeds` rows never mint `merchant_id: 'external_seed'`.
