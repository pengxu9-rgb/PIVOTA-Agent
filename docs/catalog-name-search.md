# Catalog Name Search (Step 4)

Self-contained name-only search implementing `merchpaz_architecture_review_2026_12_25.md` **§Step 4** and **§E.1–E.2**.

## Modules

- [catalogNameSearch.js](../src/services/catalogNameSearch.js) — `searchCatalogByName(input, deps)` plus pure helpers (`parseNameSearchQuery`, `computeNameMatch`, `isConnectedStoreRow`, `pageKeyOf`).
- [partnerNameSearchSurface.js](../mcp-server/src/partnerNameSearchSurface.js) — composable default-off MCP tool-surface wrapper ready to mount in `src/server.js` after Wave 1+2 merges.
- [catalog_name_search.node.test.cjs](../tests/catalog_name_search.node.test.cjs) — offline Node unit and contract tests.

No existing files are modified by this change.

## Core Invariants

1. **Query hygiene & privacy**: Queries are scrubbed via `catalogSearchQuery.scrubQuery`, checked with `hasSensitiveCatalogText` and `hasProductWords`, and never echoed back in response metadata or logs. Empty/sensitive/unpriced-market queries fail closed without touching Postgres.
2. **Product head must be in the name**:
   - `catalog_products` is queried via its stored, trigram-indexed `name_norm` column (`suppressed_at IS NULL`, `sync_status = 'live'`, `index_pipeline_state.serving_eligible = TRUE`, `activeCatalogProductSourceWhere`, `externalSeedUnavailableWhere`, and `seedProjectedOfferCurrencyGuardSql`).
   - Before the catalog candidate cap, reserve slots for eligible, in-stock exact titles and brand plus title matches. Indexed prefixes narrow the search because `name_norm` also contains the product type. Only the folded title or brand plus title can establish equality.
   - An offer with an option pin, multiple declared variants or a URL query or fragment cannot claim a reserved slot without SKU verification. Ordinary recall retains its existing eligibility checks. Both paths share the original cap and count each product key once.
   - Unlinked `external_product_seeds` rows are pre-filtered via indexed `search_text` and **strictly post-verified against `eps.title` only**.
   - Product descriptions and `search_text` never establish a match (`"sunscreen without white cast"` rejects moisturizers/primers whose descriptions mention wearing them under sunscreen).
   - Compound heads (`"nail polish set"` → `["nail", "polish"]`) require all head words; trailing containers (`set`, `kit`, `bundle`, `duo`, `trio`, `pack`, `collection`) and trailing measurements (`SPF 50`, `30ml`) become ordering modifiers.
   - Conflicting accessory nouns (`remover`, `brush`, `sponge`, etc.) are rejected when not requested.
3. **Negations & retinoid safety**:
   - `without <x>`, `no <x>` (preserving `"No. 5"`), `<x>-free`, and `free of/from <x>` exclude titles that mention `<x>` positively (while keeping `"no white cast"`, `"fragrance-free"`, `"retinol-free"`).
   - Ingredient exclusions delegate to `src/findProductsMulti/strictIngredientQuery.js` (`excludeProductsNamingIngredients`), excluding the full retinoid family across titles and structured ingredient fields.
4. **Market, currency & pool safety**:
   - Uses `buyerMarket.resolveServingCurrency` and `servedMarkets`; unpriced/ambiguous markets fail closed with `buyer_market_has_no_pricing_currency`.
   - Executes **sequentially** (at most 2 queries: `catalog_products` then unlinked `external_product_seeds`) via `queryWithBudget` inside one shared deadline (`DEFAULT_BUDGET_MS = 1500`), respecting `DB_POOL_MAX = 6`.
   - Timeouts and DB failures never throw; they return `empty_reason: "upstream_degraded"` with `primary_recall_degraded: true`.
5. **Ordering & deduplication**:
   1. Full/exact name match first
   2. Modifier match score next
   3. Connected first-party stores last (`isConnectedStoreRow`)
   4. Known-unavailable last, `catalog_products` before unlinked seeds, deterministic ID tie-break
   - Deduplicates identical product keys, source product IDs, and normalized URLs (`pageKeyOf`) so each page appears at most once.

## Rollout Switches (Default Off)

Both flags accept comma-separated authenticated `agent_[0-9a-f]{8,64}` IDs and are read per call (invalid entries are ignored with one warning per distinct value):

| Env Flag | Step | Behavior when listed |
|---|---|---|
| `NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS` | 4a | For unscoped `search_catalog` calls only, runs the inner `search_catalog` first; only when it returns a clean, complete empty response admitted by `primaryAllowsSupplement(inner, { requireCompleteRead: true })` (preserving safety rules, search-quality/pivot contracts, warnings, clarifications, assumed markets, locked decisions, strict-empty verdicts, withheld rows, errors, nested 4xx/5xx statuses, incomplete recall, and third-party catalog items), calls `searchCatalogByName`. |
| `NAME_SEARCH_PRIMARY_AGENT_IDS` | 4b | For unscoped `search_catalog` calls only, answers `search_catalog` directly via `searchCatalogByName` without invoking the inner search (takes precedence over Step 4a if listed in both). |

Scoped searches (`store_domain`, `brand`, `merchant_id`, `category`, UCP `shops`, mismatched `currency`, natural-language price caps or URL/`site:` restrictions in `query`, or any unrecognised scope key) always stay on the wrapped surface in both modes. When both flags are empty (default), `partnerNameSearchSurface` is a 100% pass-through returning the inner response object reference unchanged. The wrapper remains unmounted and default-off in this PR.

## Post-Wave 1+2 Wiring Snippet

In `src/server.js` beside `partnerSearchAnswerSurface` (keeping `partnerSearchAnswerSurface` outermost):

```js
const { partnerNameSearchSurface } = await import('../mcp-server/src/partnerNameSearchSurface.js');
const withNameSearch = partnerNameSearchSurface(innerSurface, {
  invokeContext: getInvokeAuthContext,
  isSynthetic: isSyntheticCall,
  log: logger,
});
```

## Rollback

Unset `NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS` and `NAME_SEARCH_PRIMARY_AGENT_IDS` (no restart required because env is read per call).
