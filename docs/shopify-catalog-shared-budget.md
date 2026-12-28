# Shopify Global Catalog Shared Budget & Soft Circuit-Breaker

Addresses §E.3 and §B of `merchpaz_architecture_review_2026_12_25.md`.

## Summary

- Adds `src/services/shopifyCatalogSharedBudget.js`, a fleet-wide atomic RPS governor and configurable soft circuit-breaker backed by `PostgresKvStore` (`namespace: 'shopify_global_catalog_budget'`, `key: 'shopify_rps'`).
- Wires `src/services/shoppingAgentDiscovery.js` to delegate reservation and outcome tracking to `createShopifyCatalogSharedBudget({ env, getDb })` behind the default-off switch `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED=1`.
- Removes verified-dead `src/findProductsMulti/replyComposer.js` (zero references across the repository).
- **Retains** root `services/product_query_service.py` because a full-repo `git grep` found an active import in `routes/agent_shop_gateway.py:29` (`from services.product_query_service import get_products_hybrid`, called at lines 564, 1178, and 1791), and `routes/agent_shop_gateway.py` is imported by `tests/test_agent_shop_gateway_beauty_proxy.py` and `tests/test_similar_handler.py`. Deleting `services/product_query_service.py` alone would break module imports; retire it together with `routes/agent_shop_gateway.py` in a separate scoped change after confirming no direct callers remain.

## Feature Flag & Environment Variables

Default-off: when `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` is unset or anything other than `'1'`, `src/services/shoppingAgentDiscovery.js` runs its original `createBudget(getDb)` behavior with zero runtime changes.

| Variable | Default | Bounds | Purpose |
|---|---|---|---|
| `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` | unset (off) | `'1'` to enable | Opts `shoppingAgentDiscovery.js` into the shared RPS counter and soft circuit-breaker. |
| `SHOPIFY_CATALOG_SHARED_RPS_LIMIT` | `1` | `1..100` | Fleet-wide atomic requests-per-second ceiling stored in `commerce_kv` under `('shopify_global_catalog_budget', 'shopify_rps')`. |
| `SHOPIFY_CATALOG_BREAKER_FAILURES` | `3` | `1..20` | Consecutive non-429 upstream failures required to open the soft breaker. |
| `SHOPIFY_CATALOG_BREAKER_OPEN_MS` | `15000` | `1000..60000` | Soft stop duration (15s default instead of a hardcoded 60s blackout) when the breaker opens without a `Retry-After` header. |
| `SHOPIFY_CATALOG_MAX_RETRY_AFTER_MS` | `60000` | `1000..300000` | Upper clamp for honoring `Retry-After` on HTTP `429` responses. |

Invalid, empty, negative, non-integer, or zero values fall back to the default; positive integers outside the range clamp to the bounds.

## Behavior & Safety Invariants

- **Fixed-key persistence only**: only `(namespace, key)`, an integer counter, and `expires_at` are written to `commerce_kv`. No query text, user ID, URL, or credential is stored or returned in `getState()`.
- **Fail closed**: missing `db` throws `Error('quota_unavailable')` before advancing local burst-shedding state, mapping to HTTP `503`.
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

1. Deploy with `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` unset (100% unchanged default behavior).
2. Enable `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED=1` on `shoppingAgentDiscovery` first; confirm `429` rate-limiting and `15s` soft recovery behavior against logs/probes.
3. In a follow-up PR, wire `mcp-server/src/globalCatalogServeDoor.js` to share the same `shopify_global_catalog_budget` namespace/key and raise `SHOPIFY_CATALOG_SHARED_RPS_LIMIT` only after confirming Shopify's accepted RPS ceiling.
4. Rollback: unset `SHOPIFY_CATALOG_SHARED_BUDGET_ENABLED` (or set to `'0'`) to revert immediately to the legacy per-route `createBudget(getDb)` behavior.
