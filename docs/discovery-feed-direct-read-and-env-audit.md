# Discovery Feed Direct Read & Unread Env Audit

Implements the gateway building blocks from `merchpaz_architecture_review_2026_12_25.md` §B and §C without modifying `src/server.js` or `src/services/catalogNameSearch.js`.

## 1. Default-Off Direct Catalog/Seed Feed Reader

Module: [`src/services/discoveryFeedDirectRead.js`](../src/services/discoveryFeedDirectRead.js)  
Wiring: [`src/services/discoveryFeed.js`](../src/services/discoveryFeed.js)

### Switches (all default OFF, read per call from `env`)

| Variable | Default | Effect |
| --- | --- | --- |
| `DISCOVERY_FEED_DIRECT_READ_ENABLED` | off | Reads `loadProductsSearchCandidates` and `fetchBuyerMarketSearchRows` (including Singapore browse and warm-up queries) directly from local Postgres (`catalog_products` + `catalog_offers` + unlinked `external_product_seeds`) instead of calling HTTP `/agent/v1/products/search`. Also bypasses `catalogServingIndex`. |
| `DISCOVERY_FEED_SKIP_SERVING_INDEX` | off | Cleanly skips `catalogServingIndex` shadow reads and reports `serving_engine: 'runtime_discovery'` without changing the home or browse feed response shape. Prepares Step 2 deletion of `catalogServingIndex`. |
| `DISCOVERY_FEED_DIRECT_READ_BUDGET_MS` | `1500` | Per-call wall-clock budget (clamped to `[100, 10000]` ms) shared sequentially across the catalog query and unlinked external seed query via `queryWithBudget`. |

When `DISCOVERY_FEED_DIRECT_READ_ENABLED` and `DISCOVERY_FEED_SKIP_SERVING_INDEX` are unset, `discoveryFeed.js` preserves its existing behavior.

### Safety & Correctness Invariants

- **Sequential bounded DB reads**: Runs at most two sequential `queryWithBudget` calls (`catalog_products` then unlinked `external_product_seeds`) to stay friendly to small Postgres pools (`DB_POOL_MAX`). Never throws on timeout or missing DB; returns `{ products: [], complete: false, degraded: true }` so degraded empty reads are not cached.
- **Market & currency scoping**: Uses `servedMarkets.js`, `buyerMarket.js`, and `seedSearchOfferScope.js`. Unpriceable or ambiguous markets (e.g. `ZZ`, `US,SG`, `en-US`) fail closed with zero DB queries. Singapore (`SG`/`SGD`) binds the served partition alongside `SG` while requiring strict `SGD` offer/seed currency in both SQL and JS post-filtering. Disagreements between `external_product_seeds.price_currency` and `seed_data.snapshot.price_currency` are rejected.
- **Active seller & suppression gates**: Applies `activeCatalogProductSourceWhere`, `externalSeedUnavailableWhere`, `suppressed_at IS NULL`, `sync_status = 'live'`, `index_pipeline_state.serving_eligible = TRUE`, `eps.status = 'active'`, `exclude_from_recall`, `source_unavailable_v1`, and `transaction_readiness_blocker_v1` exclusions.
- **ADR-009 hygiene**: Unlinked seeds carry an explicit row/seed `merchant_id` when present and never mint `merchant_id: 'external_seed'`.
- **No HTTP loopback**: Does not require `DISCOVERY_PRODUCTS_SEARCH_BASE_URL` or `DISCOVERY_PRODUCTS_SEARCH_API_KEY`, does not call `axios`, and does not trip the HTTP circuit breaker.

### Rollout Sequence

1. Deploy with all flags off (byte-identical default).
2. Enable `DISCOVERY_FEED_SKIP_SERVING_INDEX=1` to confirm feed telemetry and home/browse pages operate with zero `catalogServingIndex` reads before Step 2 deletion.
3. Enable `DISCOVERY_FEED_DIRECT_READ_ENABLED=1` in canary/staging and verify Singapore (`SG`/`SGD`) browse & warm-up latency, cache fill, zero HTTP loopback hops, and currency purity.

## 2. Deterministic Gateway Env Auditor

Script: [`scripts/audit_gateway_env_settings.cjs`](../scripts/audit_gateway_env_settings.cjs)

```bash
node scripts/audit_gateway_env_settings.cjs --json
node scripts/audit_gateway_env_settings.cjs --markdown
node scripts/audit_gateway_env_settings.cjs --root /path/to/repo --json
```

- **Secret-free**: Uses `git ls-files` (or a safe walk for non-git synthetic trees), explicitly blocks raw `.env`, `.env.local`, `.pem`, `.key`, and credential files, and extracts only variable identifier names (never values).
- **Declared sources**: `.env.{example,sample,template}`, `render*.yaml`, `Dockerfile*`, `.github/workflows/*.yml`, `config/`, and `docs/`.
- **Code reads**: `src/`, `mcp-server/`, `safety-kernel/`, and `scripts/` (runtime); `tests/` and workflow expressions/shell reads (test/CI). Reads files up to 16 MB so `src/server.js` (2.5 MB) and `src/auroraBff/routes.js` (4.5 MB) are scanned completely.
- **Classifications**: `read_by_runtime`, `test_or_ci_only`, and `unread_by_runtime` (mutually exclusive, deterministically sorted, zero timestamps).
- **Dynamic access visibility**: Reports `dynamic_env_access_sites` separately so operators inspect dynamic bracket lookups before removing any variable.
