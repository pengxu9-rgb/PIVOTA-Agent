# `get_offers` Live Lane Serve Mode

Opt-in serve mode for `src/services/liveLane/getOffersLiveLane.js` that returns judge-confirmed competing Shopify Global Catalog offers on authenticated partner MCP doors (`/mcp` and `/ucp/mcp`).

Default behavior is unchanged: when unset or `off`, nothing runs; when `shadow`, detached sampled shadow runs identically to before with no response mutation and no `metadata.live_lane`.

## Configuration (read per call)

| Env var | Default | Behavior |
|---|---|---|
| `LIVE_LANE_SERVE` | `off` | `off \| shadow \| on` (case-insensitive, trimmed). Any other value warns once and is treated as `off`. |
| `LIVE_LANE_SERVE_AGENT_IDS` | empty | CSV of verified `agent_[0-9a-f]{8,64}` IDs read from authenticated `servedAgentIdOf(invokeContext)`. Invalid entries warn once (counts only) and are ignored. Listed agents receive serve mode even while `LIVE_LANE_SERVE` is `off` or `shadow`. |
| `LIVE_LANE_SERVE_BUDGET_MS` | `5000` | Total wall-clock budget from door-call start, clamped `500..5000`. |
| `LIVE_LANE_MAX_STORES` | `3` | Distinct new seller hosts sent to the judge (`1..8`). |
| `LIVE_LANE_STOP` | unset | Any non-empty trimmed value disables serve mode immediately (checked before start, before judge, and before live verification). |

Serve mode also requires `SHOPIFY_GLOBAL_CATALOG_LANE=shadow` (shared `catalogLane` bucket, in-flight slot, budget, breaker, and `catalogSearchQuery` scrub / `SHOPIFY_GLOBAL_CATALOG_LANE_QUERY=none` kill switch) and a configured backend judge pinned to `PIVOTA_API_BASE` (`POST /internal/identity/v1/judge`).

## Eligibility & Auth Guards

Serve mode runs only when ALL hold:
1. Authenticated partner MCP door (`/mcp` or `/ucp/mcp` via `partnerDoorScope`).
2. `hasInvokeContext` is true and invoke context is eligible:
   - NOT `synthetic: true`
   - NOT `auth_degraded: true`
   - NOT `auth_replayed: true`
   - NOT `ambiguous_credentials: true`
   - NOT `introspect_auth_source: 'emergency_fallback'`
   - `LIVE_LANE_SERVE_AGENT_IDS` matches only verified `api_key` `agent_id` or enrolled `mcp_oauth` `hostedAgentId()` from `getCatalogInvokeContext()` — never headers or request bodies.
3. `LIVE_LANE_STOP` is unset/empty and NOT in partner sandbox (`isSandbox(env)` is false; both `LIVE_LANE_SERVE` and `LIVE_LANE_SERVE_AGENT_IDS` are also listed in `src/config/sandbox.js` `LIVE_READ_FLAGS`).
4. Explicit priceable `market` (`market_assumed !== true`).
5. `subject_resolution?.status` is NOT `'unavailable'` and NOT `'ambiguous'`.

## Anchor Resolution

- **Stored product answers**: uses `anchorFromServedOffers` (the offer `best_offer` names, else the first served offer) with `buildAnchorQuery` (brand + title core + variant words).
- **Unresolved partner inputs** (`subject_resolution.status === 'unresolved'` under `GET_OFFERS_PARTNER_INPUT=on`):
  - Uses scrubbed `partnerText` (`{ brand, title, variant_title }` via `scrubPartnerText`), plus optional `partnerGtin` and cleaned `partnerProductUrl` (query string and fragment stripped).
  - If `partnerText` has no `title` because the partner passed `product_url` (e.g. `https://brand.com/products/aeropress-clear-coffee-press`), derives clean words from `/products/<handle>` (supporting locale prefixes, `/collections/<c>`, and `.json`/`.js`), dropping opaque IDs, hex hashes, 7+ digit runs, and mixed alphanumeric tokens, then scrubs via `catalogSearchQuery.scrubQuery` (and nulls `url`/`host` if anything was redacted).
  - For unresolved partner inputs, the anchor host is NOT added to `servedHosts` so a brand's own storefront is not dropped when Pivota has no stored offer yet.
  - Shadow mode continues to receive `partnerText` only (never `gtin` or `product_url`).

## Execution & Verification

1. Runs **unsampled** (`100%` of eligible served calls; ignores `LIVE_LANE_SAMPLE`) synchronously before `makeGetOffers` returns, bounded by `LIVE_LANE_SERVE_BUDGET_MS` (default `5000 ms`) from the door-call start time.
2. Uses the shared `catalogLane.searchForLiveLane` (same token bucket, in-flight slot, 1500 ms catalog timeout, and breaker; `MEMO_SERVE_RAN` prevents duplicate searches on door retries).
3. Drops sellers already present in `servedOffers`, selects up to `LIVE_LANE_MAX_STORES` (`3`) distinct sellers and `MAX_CANDIDATES` (`8`) candidates.
4. Calls the pinned backend judge (`POST /internal/identity/v1/judge`). Admits **only** valid, non-duplicate results with `verdict === 'confirmed'` (never `likely`, `not_shown`, missing, invalid, or duplicate conflicting indices).
5. Filters admitted candidates to the declared `marketCurrency` (ADR-026) and positive numeric prices.
6. Maps each admitted candidate with `merchant_id: null` (ADR-009: never mint sentinel `external_seed` IDs), `source: 'shopify_global_catalog'`, `merchant_domain`, `product_url`, `url`, `variant_id` (exact `shopify_variant_id`), `shopify_variant_id`, `price`, `catalog_list_price`, `currency`, `execution_spec` (for optional live read), and honest defaults:
   - `merchant_price_verified: false`
   - `stock_verified: false`
   - `price_is_informational: true`
   - `live_quote_required: false`
   - `informational_note`: instructs the partner agent to call `prepare_purchase` with `product_url` and `variant_id` to lock the exact storefront price.
7. If `readOffersLive` is wired and remaining budget permits (`>= 200 ms`), verifies admitted live offers against each store's UCP endpoint (raced against remaining budget, fail-open). Only when `live_read.status === 'verified' && merchant_price_verified === true && stock_verified === true` is `price_is_informational` flipped to `false` (and `informational_note` removed).

## Canonical Envelope & Ranking

`get_offers` returns `{ subject, best_offer, signals, metadata }` (there is no `answer.offers` or `metadata.total_offers` field in the canonical envelope):
- Admitted live offers are merged into `makeGetOffers`'s internal `offers` list (bounded by `cap - links.size`, never displacing stored offers) and projected into `signals[]` by `offersToSignals`.
- `metadata.offer_count` is recomputed from the merged served list (`signals.length`).
- `best_offer` / `best_price` rules are preserved: an informational unverified offer (`price_is_informational: true`) never displaces a `merchant_price_verified: true` (or any non-informational) sellable offer, and under the fresh-price contract never becomes `best_price`.
- `metadata.live_lane` is attached **only** when serve mode ran: `{ mode: 'serve', added_offers_count, status }`. Status codes: `served`, `no_candidates`, `no_confirmed`, `budget_spent`, `stopped`, `skipped`, `search_failed`, `judge_unavailable`, `error`.
- If `subject_resolution.status` was `'unresolved'` and `added_offers_count > 0`, `subject_resolution.live_resolved: true` is added while preserving `status: 'unresolved'` (keeping `SUBJECT_STATUS` backwards-compatible).
- Emits one non-PII `get_offers_live_lane_serve` info log line per run (counts, verdict counts, status codes, timings — never query, title, URL, host, or price).

## Fail-Open & Rollback

Any timeout, breaker open, rate cap, in-flight cap, judge failure, HTTP error, or thrown exception fails open cleanly and returns the base `get_offers` answer without throwing.

Rollback: unset `LIVE_LANE_SERVE` and `LIVE_LANE_SERVE_AGENT_IDS`, or set `LIVE_LANE_STOP=1` for immediate stop without redeploying flags.
