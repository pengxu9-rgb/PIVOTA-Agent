# Local reviewed SKU feed

This is an optional local candidate source for the existing reviewed SKU path. It does not enroll a client or enable a lane. Never require it to use Shopify Global Catalog, crawled products or UCP platform feeds. Global Catalog data remains request-scoped. Do not store it in this file. Offer binding, market and price filters, live verification and AgenPaz remain separate.

## Integration boundary

Call `getReviewedSkuLookup(env)` from `src/services/reviewedSkuFeed.js` with the trusted, stable, process-owned configuration object. Supply the result as `catalogProductEvidence` to the existing name search dependency on each applicable server path. Never construct this environment from HTTP, tool arguments, query text or partner metadata. The getter returns a synchronous lookup or undefined. Do not fall back to a previously cached lookup. A withheld feed must leave ordinary discovery available.

The getter caches a validated index per environment object. A new or changed index is built synchronously. Preload it outside the request path and reuse a stable configuration object. Disk access, JSON parsing and index construction are local and blocking. The loader checks the pinned file generation and effective validity window again on use, including before publishing a card after SQL. Removing the file, changing the pin, replacing the file or expiring any snapshot retires that lookup. Rotate to a newly reviewed digest or restart with newly reviewed configuration after revocation. Publish on a local filesystem with reliable inode and nanosecond change metadata. Use a trusted read-only directory, an absolute regular file and atomic replacement. Do not use symlinks or writable untrusted mounts.

## Future search use

Default off. No serving feed, controller approval or authorization is included. The configured process supplies these values independently of the file.

| Setting | Required value |
|---|---|
| MERCHPAZ_REVIEWED_SKU_MODE | search-v1 |
| MERCHPAZ_REVIEWED_SKU_FILE | Absolute local path |
| MERCHPAZ_REVIEWED_SKU_SHA256 | Independently approved lowercase SHA-256 of exact file bytes |
| MERCHPAZ_REVIEWED_SKU_REVISION | Exact catalog revision |
| MERCHPAZ_REVIEWED_SKU_REVIEW_ID | Independent identifier of the active search review |

Use a single compact UTF-8 JSON object that round trips through JSON.stringify unchanged, without BOM or final newline. Limit 64 MiB. The only envelope fields are version (reviewed-search-v1), issued_at, expires_at and payload. Both timestamps are integer UTC epoch milliseconds. Start is inclusive, end exclusive. Payload contains exactly review, canonical, translations, validation and facts. Follow [the existing SKU contracts](catalog-sku-enrichment.md) with these distinct review purposes.

| Object | Search purpose |
|---|---|
| review | catalog_search_v1 |
| validation | search_translation_validation_v1 |
| facts | search_sku_facts_v1 |

Use an empty facts.items array if no additional structured options are reviewed. A search class needs affirmative category agreement or bound structured confirmation. A model similarity score alone cannot establish a production match. All existing SKU, language, variant, brand, option, listing, scope, active status and expiry checks remain. Never rewrite an offline decision as a search approval. Review identifiers and checksums detect mismatches. They cannot establish provenance on their own. The trust boundary is the process configuration and its separately protected reviewed source. No serving packager or signing service is provided.

## Isolated test use

`node scripts/package_reviewed_sku_fixture.cjs <P0-86/feeds> <new-absolute-file>` accepts exactly the five archived inputs with pinned bytes. It writes exclusively to a new private file, then prints a JSON configuration for the isolated test process. The file expires in one hour. Both process.env.NODE_ENV and the supplied environment's NODE_ENV must equal test. Mode fixture-v1 and format p0-86-fixture-v1 accept only the exact archived payload. Its original virtual evaluation clock is 1500 ms. Its approval dates stay unchanged. Tests must not publish that configuration to shared infrastructure.

Run `node --test tests/reviewed_sku_feed.node.test.cjs` and `npm run guard:platform-direct` locally. The integration owner checks both HTTP entry points separately. An independent controller review of the integrated head and all existing holds still apply.

## Gateway routing

The executable server preloads the optional lookup before listening. A configured but unavailable feed leaves standard search available. The primary name-search cohort controls access on both the native MCP and UCP endpoints. Recovery tickets retain their isolated reader and cannot use feed evidence. A privacy-screened local query may use the private local capability only. The UCP wrapper requires a lossless projection, refuses additional filters and signals on that path, and has no supplier or fallback connection. A clean empty result after an authorized local lookup remains empty.

Run `node --test tests/reviewed_sku_http.node.test.cjs tests/reviewed_sku_feed.node.test.cjs` to check both real HTTP mounts with local authentication and SQL fixtures. Recheck the search-use review, approval time window, trusted content and deployed agent enrollment independently before any use with real inventory.
