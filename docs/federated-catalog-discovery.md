# Federated catalog discovery

The existing `search_catalog` tool has an opt-in, read-only supplement on native MCP and UCP MCP. It shares the current buyer, market, channel and seller checks. It grants no purchase or checkout permissions. The original search stack handles unenrolled agents. The affiliate source requires a verified grant even on an installation that previously enabled a network-wide feed flag.

## Enrollment

1. Begin with `MCP_FEDERATED_DISCOVERY_AGENT_IDS` empty. Select exact authenticated agent IDs, comma separated. No wildcard. Sandbox and synthetic requests cannot use live discovery. No host name or agent ID in a tool argument establishes identity.
2. For a hosted client, use the existing native issuer, audience, client binding, rollout policy and `MCP_CATALOG_OAUTH_CLIENT_IDS`. Review each client independently. The authenticated subject and registered server-side agent must match. Direct API-key callers use the verified agent. New agent platforms require their own host integration and conformance test.
3. Shopify also requires `SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS`, the existing query-sharing permission, and approval for the data source. Do not enable a source without the rights to use it. Keep the merchant relay enabled where required. A relay configuration error disables the Storefront read. Enrolled searches bypass the old speculative catalog and extra-source stack. Check existing ranked and shadow enrollments first.
4. Affiliate requires `RECALL_SOURCE_AFFILIATE=on` and `RECALL_AFFILIATE_GRANTS_JSON`. The value is an array of exact six-string rows in this order, agent ID, program ID, network, advertiser ID, normalized domain without www, uppercase market. Each row must match an active approved registry entry and a bound offer. Historic network stamps, a synthetic fixture and a connected account alone grant nothing. The backend writer contract is in `docs/discovery-affiliate-binding.md` in the backend repository.

## Compatibility and rollout

A verified direct caller using two distinct credential channels retains only its previous search stack. Malformed credentials never add a source. The new UCP partial-result metadata is restricted to enrolled calls. Unmarked legacy timeouts retain the previous fallback, expansion and HTTP status behavior.

The backend setting `AGENT_DISCOVERY_BUDGET_ENABLED` can independently change the REST contract even when federation is disabled. Empty overloaded or unavailable budgeted searches return HTTP 503 with `CATALOG_BUSY`, `Retry-After: 1` and no-store. Verify clients respect backoff before enabling the backend setting. Check nested and secondary pages for incomplete work and avoid treating them as cached negatives.

## Request and response

Use the first page, a product name, and an explicit buyer market. An explicit currency must match the market. Keep buyer details, URLs, secrets, budgets and unrelated filters out of free text. A private query or unsupported ordinary filter skips supplemental work. A scoped request with unsupported fields is rejected. Numeric queries may be interpreted as price limits under the legacy parser. Verify numeric options with the reviewed general catalog parser before opening that use case.

```json
{"query":"Example blush serum","market":"US","currency":"USD","page_size":5}
```

For a known merchant add `store_domain` on native MCP or one domain in `catalog.filters.shops` on UCP. A scoped response withholds the broader primary list. Only the stated store can supply a result. The Storefront operation is a fixed anonymous GraphQL product query with public network checks and no redirects. It checks the store primary domain, canonical product, market, vendor and complete variant page. Conflicting hosts, subscriptions and truncated variant pages are withheld. A failed store check cannot broaden to a different seller.

Where the seller is unknown, include a known brand in the buyer's search text. A seller name can provide text evidence only. A native `brand` filter requires an explicit matching product brand and suppresses the broader primary list. A missing brand requires checking every active brand exclusion on the observed domains. Verify seller policy for every result on each request, even after a hit in the shared primary cache.

Read `shopify_catalog_results` and `affiliate_catalog_results` separately from the primary list. The former can carry up to 20 matching options per product. Preserve each original variant link and its attribution. A variant in a candidate list is evidence of membership only. Resolve ambiguous choices before any separate price verification. Catalog prices and availability are informational. Affiliate links carry no purchasable IDs. Never promote an approximate title or an affiliate SKU into a selected option. Do not store raw provider answers in shared caches or logs.

## Failure behavior and validation

A primary denial stops discovery. Only an explicit typed native primary search timeout may be recovered with independently checked results marked partial. A busy or otherwise incomplete primary is never an empty-catalog fact. Empty overload returns a busy response with backoff on REST. Inspect `metadata.discovery.primary`, `sources`, `partial` and `returned`. Never automatically retry partial work. A provider timeout cannot release a slot until its underlying work finishes. Each adapter instance bounds supplemental work at eight calls, four per agent and one per known buyer, with a 1.1 second supplemental ceiling after the primary. Direct callers without a verified buyer consume separate agent slots. These are local limits, separate from the deployment-wide quotas.

Before enabling, check the source grants and seller policy privileges, outbound relay, ordinary and degraded search, cache hits after withdrawal, and P95 and P99 latency under the expected concurrency. Compare with all new flags off. Use the actual signed-in host to verify tool discovery, six frozen search controls, then the blind 150-title set. Record first attempts, exact seller and option evidence, ambiguous choices, timeouts and unavailable sources separately. Run known-domain and brand-assisted cases separately. Do not feed target domains or IDs into the blind set. This procedure calls search only.

For rollback first remove source permissions, then remove the agent from the federated list. Restore prior enrollment only if still approved. The legacy Shopify source has its own list and shadow setting, so removing just the federated list does not revoke all existing distribution. No production setting, database migration, purchase, or index publication is part of this change.

## Product intent and decisions

`MCP_GENERAL_CATALOG_SEARCH_ENABLED=1` allows the private first-page catalog route to distinguish a literal product request from a category or advice request before deciding on clarification. Match coded options within a single available variant. Preserve scale and model numbers. A sufficiently specific miss may proceed to the normal approved-source checks. The catalog has no authority to choose a purchasable variant.

The new decision requires evidence from the current invocation. Explicit beauty requests, profiles, missing seller evidence, strict decisions and earlier locks retain their original result. A broad request can still need clarification. The supplemental eligibility checks also apply independently of the general parser. Withhold personal or ambiguous search text even when this leaves a real product title on the primary path. Native and UCP projections carry a primary veto through to supplemental lookup. Only an explicitly typed primary timeout can use the separate timeout recovery path.

The optional `catalog_read_timing` event records bounded primary and secondary phase timings, the phase that exhausted its time and whether a redundant expansion was skipped. It carries no query or buyer data. Spans can overlap. With general catalog routing enabled, typed catalog failures carry the same buyer guidance and retry classification in text and structured content. With routing off, the original text-only wire is unchanged. Verify how each host displays the result separately.

A phrase inside a longer title is a ranking hint only. A code can precede or follow the title. A shade name and code must belong to the same available option. Preserve the inferred hard constraints even when an exact name needs no category conversation. A negative result requires an explicit total or end of pagination from the original upstream page. A continuation, conflicting count, or partial page cannot prove a miss. A scoped clarification never returns unscoped items or triggers a second source.

## Activation checks for titles and scoped searches

A whole title containing a shade code can establish a listing match even if the variant has no label, a partial but agreeing code or name, or a neutral finish, size, weight or pack description. For example, "Lipstick #02 Fig" can match a variant labeled "02" or "Travel Size". A partial label cannot fill in a missing shade name on a shorter listing. Recognize S, M and L on a bare variant title or a size field. Treat zero-padded numbers as possible codes. Allow measured sizes such as "1.7 fl oz", "50ml/1.7oz", shoe sizes such as "US 9", and matching "Fig #02" or separate Color and Number fields on the same available variant. A conflicting code or a different supplied shade name disqualifies that variant. This never identifies an option for purchase. A brand and descriptive terms alone cannot remove existing results, even on a terminal page.

A quality decision blocks broad supplementation. With general search on, a private literal beauty search can distinguish the gateway’s presentation lock from a prior safety or policy decision. Only an explicitly requested store with existing source enrollment may receive this query. Check seller exclusions before the read and again on the resulting identities. Apply the original brand, category, product and safety constraints to each match. Neither global search nor affiliate lookup may substitute for that store. Advice, strict decisions, earlier locks and safety exclusions cannot use this path.

A scoped beauty response with no products and only the ordinary beauty empty result is a completed miss. Return zero rows with no retry advice. A store read that times out is partial. A degraded or unexplained failure returns CATALOG_INCOMPLETE without automatic retries. Respect unsupported markets and invalid arguments. A policy veto alone never establishes access denial, whether the primary returned rows or not. Only explicit denials or upstream 401/403 establish denied access. Preserve typed authentication, timeout and capacity errors across native and UCP responses. Map otherwise unclassified upstream 429 and 5xx responses to CATALOG_BUSY. Keep the reason private across projection. No source enrollment or discovery flag changes with this patch.
