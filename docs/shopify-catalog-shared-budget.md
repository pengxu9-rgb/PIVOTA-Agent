# Shopify Global Catalog Shared Budget & Soft Circuit-Breaker

Addresses §E.3 and §B of `merchpaz_architecture_review_2026_12_25.md`.

## Summary

- Adds `src/services/shopifyCatalogSharedBudget.js`, a fleet-wide atomic RPS governor and configurable soft circuit-breaker backed by `PostgresKvStore` (`namespace: 'shopify_global_catalog_budget'`, `key: 'shopify_rps'`).
- Wires `src/services/shoppingAgentDiscovery.js` to delegate reservation and outcome tracking to `createShopifyCatalogSharedBudget({ env, getDb })` behind the default-off switch `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED=1`.
- Wires `mcp-server/src/globalCatalogServeDoor.js` to delegate reservation and outcome tracking to the same `('shopify_global_catalog_budget', 'shopify_rps')` shared budget and soft circuit-breaker behind the default-off switch `SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED=1` (read per call).
- Removes verified-dead `src/findProductsMulti/replyComposer.js` (zero references across the repository).
- Removes the 6 verified-dead pre-split root Python files (zero imports or executions across `.github/`, `src/`, `mcp-server/`, `safety-kernel/`, `scripts/`, `Dockerfile`, or `package.json`):
  - `routes/agent_shop_gateway.py`
  - `services/product_query_service.py`
  - `services/similarity_service.py`
  - `services/similarity_config.py`
  - `tests/test_agent_shop_gateway_beauty_proxy.py`
  - `tests/test_similar_handler.py`
  - Note: sibling unit tests `tests/test_similarity_config.py` and `tests/test_similarity_service.py` still import `services.similarity_config` and `services.similarity_service` (not run by any CI workflow); they were left untouched in this scoped change and should be removed in a follow-up cleanup.

## Feature Flag & Environment Variables

Default-off:
- When `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` is unset or anything other than `'1'`, `src/services/shoppingAgentDiscovery.js` runs its original `createBudget(getDb)` behavior with zero runtime changes.
- When `SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED` is unset or anything other than `'1'`, `mcp-server/src/globalCatalogServeDoor.js` preserves its original per-process `inFlight` cap and 60s breaker behavior with zero runtime changes.

| Variable | Default | Bounds | Purpose |
|---|---|---|---|
| `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` | unset (off) | `'1'` to enable | Opts `shoppingAgentDiscovery.js` into the shared RPS counter and soft circuit-breaker. |
| `SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED` | unset (off) | `'1'` to enable | Opts `mcp-server/src/globalCatalogServeDoor.js` into the same `('shopify_global_catalog_budget', 'shopify_rps')` shared RPS counter and soft circuit-breaker (read per call). |
| `SHOPIFY_CATALOG_SHARED_RPS_LIMIT` | `1` | `1..100` | Fleet-wide atomic requests-per-second ceiling stored in `commerce_kv` under `('shopify_global_catalog_budget', 'shopify_rps')`. |
| `SHOPIFY_CATALOG_BREAKER_FAILURES` | `3` | `1..20` | Consecutive non-429 upstream failures required to open the soft breaker. |
| `SHOPIFY_CATALOG_BREAKER_OPEN_MS` | `15000` | `1000..60000` | Soft stop duration (15s default instead of a hardcoded 60s blackout) when the breaker opens without a `Retry-After` header. |
| `SHOPIFY_CATALOG_MAX_RETRY_AFTER_MS` | `60000` | `1000..300000` | Upper clamp for honoring `Retry-After` on HTTP `429` responses. |

Invalid, empty, negative, non-integer, or zero values fall back to the default; positive integers outside the range clamp to the bounds.

## Behavior & Safety Invariants

- **Fixed-key persistence only**: only `(namespace, key)`, an integer counter, and `expires_at` are written to `commerce_kv`. No query text, user ID, URL, or credential is stored or returned in `getState()`.
- **Fail closed on discovery / skip supplemental call on partner MCP**:
  - `shoppingAgentDiscovery.js`: missing `db` throws `Error('quota_unavailable')` before advancing local burst-shedding state, mapping to HTTP `503`.
  - `globalCatalogServeDoor.js`: keeps local `inFlight < SERVE_MAX_IN_FLIGHT` protection and lazily defaults `getDb` to `src/db/index.js` when `DATABASE_URL` is set (accepting injected `sharedBudget` / `getDb`). When the shared breaker is open it skips with reason `breaker_open`; when `reserve()` returns `false` it skips with `breaker_open` (if opened) or `rate_limited`; when `reserve()` or lazy loading throws (e.g. `quota_unavailable` or DB error) it skips only the supplemental Shopify Global Catalog search with reason `quota_unavailable` and returns the inner `search_catalog` answer untouched. On rate limit (`SHOPIFY_CATALOG_RATE_LIMITED` / HTTP `429`, extracting `retryAfterMs` if carried on the error) it calls `sharedBudget.recordFailure({ status: 429, retryAfterMs })`; on other upstream failures/timeouts it calls `sharedBudget.recordFailure({ status: 503 })` (leaving rejected `sgAlternatives` filter errors isolated to the local `alternatives` breaker); on success it calls `sharedBudget.recordSuccess()`.
- **Local burst-shedding**:
  - When the soft breaker is open, `reserve()` returns `false` without querying Postgres.
  - Concurrent calls exceeding `rpsLimit` are shed locally via `inFlightReserve` before touching Postgres.
  - When `incrementCounterBelow` returns `null`, subsequent calls are shed locally for `200ms`.
  - When the counter reaches `rpsLimit`, subsequent calls are shed locally for `1000ms`.
- **Soft circuit-breaker**:
  - Non-429 upstream failures increment `consecutiveFailures`; reaching `breakerFailures` opens the breaker for `breakerOpenMs`.
  - HTTP `429` opens the breaker immediately for bounded `Retry-After` (`1000..maxRetryAfterMs`) when present and valid, or `breakerOpenMs` otherwise. A shorter overlapping failure never shrinks an active longer `openUntilMs`.
  - `recordSuccess()` resets both `consecutiveFailures` and `openUntilMs`.
  - Quota-store errors (`quota_unavailable`) and client-initiated disconnects (without request timeout) never trip the Shopify breaker.

## Rollout Notes

1. Deploy with both `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` and `SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED` unset (100% unchanged default behavior).
2. Enable `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED=1` on `shoppingAgentDiscovery` first; confirm `429` rate-limiting and `15s` soft recovery behavior against logs/probes.
3. Enable `SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED=1` on the partner MCP doors (`/mcp`, `/ucp/mcp`) so both lanes share the same `('shopify_global_catalog_budget', 'shopify_rps')` counter and soft circuit-breaker; raise `SHOPIFY_CATALOG_SHARED_RPS_LIMIT` only after confirming Shopify's accepted RPS ceiling.
4. Rollback: unset `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` / `SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED` (or set to `'0'`) to revert immediately to the legacy per-route `createBudget(getDb)` / per-process 60s breaker behavior.
