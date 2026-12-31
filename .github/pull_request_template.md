## Summary
<!-- Briefly describe what problem this PR solves and the root architectural cause. -->

## Mandatory Model & Boundary Check (Platform-Direct Commerce)
See [docs/PLATFORM_DIRECT_COMMERCE_CONTRACT.md](docs/PLATFORM_DIRECT_COMMERCE_CONTRACT.md). Fill out before merging any search, catalog, UCP feed, verification, or checkout change:

- **Target supply track(s):** <!-- e.g. shopify_global_catalog | legacy external_seed | ucp_feed_shopline | ucp_feed_shoplazza | ucp_feed_dhgate | N/A -->
- **Real production door / wiring touched:** <!-- e.g. src/server.js, mcp-server/src/partnerNameSearchSurface.js, mcp-server/src/purchaseLink.js -->
- **Stage boundary respected:**
  - [ ] Candidate generation is NOT gated on commerce filters (`price_min`, `price_max`, `in_stock_only`) or verification flags (`NAME_SEARCH_LIVE_PRICE_ENABLED`, `SEARCH_OLD_PRICE_WITHHOLD`)
  - [ ] No onboarded-merchant assumptions added (`external_seed`, Global Catalog, and UCP feeds work via `platform_direct` / `cart_link`)
  - [ ] No word-by-word regex carve-outs substituted for a missing stage or privacy boundary
- **Verification:**
  - [ ] `npm run guard:platform-direct` passes
  - [ ] Relevant unit/integration tests pass
