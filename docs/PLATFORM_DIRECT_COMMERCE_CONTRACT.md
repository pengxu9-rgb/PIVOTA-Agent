# Platform-Direct Commerce Contract (Authoritative)

**Read this before changing search, catalog ingestion, offer verification, UCP feeds, or AgenPaz checkout.**

## 1. Supply Model: Platform-Direct, NOT Merchant Onboarding

Pivota **does not onboard individual merchants** as its primary supply path. MerchPaz works with **store platforms directly** across three real supply tracks:

1. **Shopify Global Catalog API** (`mcp-server/src/globalCatalogServeDoor.js`, `src/services/shopifyGlobalCatalogLane.js`)
   - Request-time discovery across Shopify stores (`shopify_catalog_results`), keeping nothing persisted beyond the request.
   - Requires `SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS` and `SHOPIFY_GLOBAL_CATALOG_SEARCH_LIMITS=1` when `price_min` / `price_max` / `in_stock_only` filters are active.
2. **Legacy Crawled Products** (`external_product_seeds` and mirrored `catalog_products` with `platform = 'external_seed'`)
   - Valid platform-direct catalog inventory. Do **not** reject `external_seed` offers for lacking an onboarded `internal_merchant` `merchant_stores` approval or ownership grant.
   - Supports multilingual search via `catalogNameSearch.js` (`catalog_products` English projection is on by default; unlinked `external_product_seeds` opt-in via `NAME_SEARCH_SEED_TRANSLATION_ENABLED=1`).
3. **UCP Platform Feeds: SHOPLINE, Shoplazza, DHgate** (`src/services/recallShopline.js`, `src/services/recallUcpPlatformFeeds.js`, `src/services/recallStoredSource.js`)
   - Backed by `public.ucp_feed_polls` / `ucp_feed_snapshots` / `ucp_feed_records` / `ucp_feed_merchants` and `public.seller_may_show(...)`.
   - Wired default-off in `src/server.js` (`RECALL_SOURCE_{SHOPLINE,SHOPLAZZA,DHGATE}=on` + `RECALL_{SHOPLINE,SHOPLAZZA,DHGATE}_SOURCE`).
   - Variant selectors by platform:
     - Shopify / Global Catalog: `?variant=<numeric>` (`gid://shopify/ProductVariant/<n>`)
     - SHOPLINE: `?sku=<21-32 digits>`
     - Shoplazza: `?variant=<uuid>`
     - DHgate / storefront paths: validated via `src/services/storefrontProduct.js`

## 2. The Four-Stage Pipeline Invariant (Never Couple Stages)

Every search-to-purchase path MUST keep these four stages decoupled:

1. **Candidate Generation** (lexical, multilingual/localized, semantic, platform API, UCP feeds)
   - **NEVER** gate candidate generation on commerce filter or verification flags (`price_min`, `price_max`, `in_stock_only`, `NAME_SEARCH_LIVE_PRICE_ENABLED`, `SEARCH_OLD_PRICE_WITHHOLD`).
2. **Canonical Server-Side Offer Binding** (`src/services/catalogOfferBinding.js`, Symbol `OFFER_BINDING`)
   - Always carry the exact resolved offer identity privately on the server (never serialized into public partner JSON).
   - Use `binding_mode: 'platform_direct'` (`merchant_domain`, `product_url`, `variant_id`, `market`, `currency`, optional `shcgid`/`shclid`) for Global Catalog, legacy crawled seeds, and UCP feeds; use `catalog_offer` only when internal DB `merchant_id`/`offer_id`/`sku_key` exist.
3. **Downstream Live Verification & Constraint Enforcement** (`liveMerchantSearchPrice.js`, `ucpLiveOfferRead.js`, `searchOldPrice.js`)
   - Enforce `price_min`, `price_max`, `in_stock_only`, market, and currency on the exact bound variant.
   - Require exact variant match (`requireExactVariant`), non-future original observation timestamps (`observedAt`), explicit expiry (`fresh_until`), and distinguish `stock_verified: true, in_stock: false` (`VARIANT_GONE`) from `positive_stock_verified: true`.
4. **AgenPaz Non-Charging Preview & Checkout** (`mcp-server/src/purchaseLink.js`)
   - Pass verified `platform_direct` offers as `item_source: 'cart_link'` (`merchant_domain`, `product_url`, `variant_id`, `market_country`, `quantity`) to `prepare_purchase` before `start_purchase`.

## 3. Privacy Boundary Invariant

- Keep external third-party egress (`prepareShopifyQuery`, `hasSensitiveCatalogText`) strict so PII/travel/credentials never leave to Shopify Global Catalog, caches, or logs.
- Handle soft-flagged local catalog queries via `localCatalogQuery` / `localReviewedCatalogQuery` using opaque catalog keys or verified head nouns — never add word-by-word noun regex carve-outs when a structural boundary belongs instead.

## 4. Anti-Drift Rules for Coding Agents

1. **Mandatory 5-Line Pre-Flight Check (before writing >50 lines of search, catalog, UCP, verification, or checkout code):** State explicitly:
   - Target supply track (`shopify_global_catalog`, legacy `external_seed`, or `ucp_feed_{shopline,shoplazza,dhgate}`)
   - Real production door / entry point (`src/server.js` or `mcp-server/src/...`)
   - Pipeline stage being modified (Retrieval / Binding / Verification / Preview)
   - Confirmation of zero merchant-onboarding assumptions
   - Exact verification command (always include `npm run guard:platform-direct`)
2. **Confirm business-model assumptions first:** Never invent merchant-onboarding approval layers, synthetic ownership gates, or new offline validator pipelines solely to satisfy a synthetic benchmark.
3. **Work in a `PIVOTA-Agent` git worktree off `origin/main`:** Do not accumulate unmerged patches in external scratch folders.
4. **Stop micro-patching after 2 rounds:** If you are adding word-by-word regex carve-outs or new validator files for <1% edge cases, pause and fix the underlying architectural boundary instead.
5. **Verify platform-direct readiness & architecture guardrails before and after changes:**
   ```sh
   npm run guard:platform-direct
   ```
   For live/staging non-charging verification against Shopify Global Catalog API and legacy crawled products:
   ```sh
   node scripts/eval_platform_direct_readiness.cjs --mode mcp --mcp-url "$MCP_URL" --api-key "$MCP_API_KEY" --prepare-purchase
   ```
