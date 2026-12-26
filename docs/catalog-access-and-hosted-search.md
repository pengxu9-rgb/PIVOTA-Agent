# Catalog access for hosted and direct agents

The signed-in host, catalog service and purchase service have different credentials. A host can list tools and read a known product successfully while a catalog search fails.

## Enrollment

Hosted search is opt-in. Leaving `MCP_CATALOG_OAUTH_CLIENT_IDS` unset disables the additional hosted projections. Existing search and purchase permissions are unchanged. To review an enrollment, check each condition below.

1. The host uses its own registered client on `/mcp`. Verify the existing issuer, resource, active binding, agent rollout mode and discovery permission. A signed-in access token needs the bound client, non-guest subject, token ID and a supported scope. Synthetic, sandbox, mixed and degraded identities cannot opt into hosted distribution.
2. The client ID appears in `MCP_CATALOG_OAUTH_CLIENT_IDS`, a comma-separated list of exact IDs. There is no wildcard. The request-local binding selects sources only. Neither a forwarded agent ID nor a buyer-supplied client ID selects a source.
3. The bound agent is separately listed in `RECALL_SERVE_AGENT_IDS` for the ranked response or `SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS` for eligible supplemental Shopify results. Each source still requires its own approval and settings. Remove a host from the first list to withdraw its enrollment without changing direct agents. Recheck using an identical query and an unenrolled host.

An enrolled client admits everybody signed in to it. To begin with named testers, set `MCP_CATALOG_OAUTH_TESTERS_ONLY=1` **before** the client list. While it holds any value but empty or `0`, a person also needs a current grant for that agent in `MCP_CATALOG_TESTERS_JSON`. Its rows are `[digest, issued, expiry, true]`, with the digest of a purchase-pilot grant except for the prefix `search-v1`, and last at most 30 days. A missing, expired or unreadable grant means the ordinary answer. A search grant permits no purchase, and a purchase or reviewer grant permits no search. Remove the setting to admit everybody. The offline check reports it as `testers_only`.

### A single hosted Shopify tester

Use `SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS` for an OAuth-only trial. It requires `MCP_CATALOG_OAUTH_TESTERS_ONLY=1`, the exact enrolled native client and a current search grant. The gateway checks the grant again before it returns results. The primary client may also present exactly `pivota.checkout` and `pivota.account` together in either order when the hosted list names only its agent and no other source list names that agent. Account scope alone never authorizes search. The trial leaves the direct agent list unchanged. It adds guidance to the eligible account's tool description and keeps Shopify results separate in `shopify_catalog_results` even when `products` is empty. It grants no federation, ranked response, or checkout access.

For an approved trial, the automatic deployment can apply a private `GATEWAY_HOSTED_SEARCH_CHANGE` bound to the tested PR head. The format is defined in `scripts/gateway_hosted_search_change.py`. Confirm one active signed-in registration and compute the search digest offline. Keep the subject, consent records and grant out of the repository and logs. Enable requires all four settings to be absent and caps the grant at seven days. Missing input or a different head leaves the deployment image-only. Verify the serving revision and compare signed-in results against an unenrolled control. Expiry stops access automatically. For earlier withdrawal or cleanup use a new reviewed merge with the same values, its own head and action `withdraw`. The workflow checks the full existing trial and removes all four settings together.

Existing direct API-key rules still apply on the direct doors, including the explicitly configured service identity where supported. Review that identity before adding it to a distribution list. Shared search always uses the gateway's own catalog credential. Never add a buyer token, partner key or purchase-agent key to the shared lookup. Enrollment grants no checkout, payment, order history or merchant access. The standard seller exclusions, live variant and price checks and purchase approval apply independently.

## Independent rollout switches

Deploy the paired backend first with all new settings unset. It preserves the standard temporary error and adds a distinct credential-lookup marker. Roll out this gateway with the following settings unset after confirming that backend revision. Do not combine a code release with enrollment or optional source activation.

| Setting | Scope with value `1` | Behavior when unset |
| --- | --- | --- |
| `MCP_GENERAL_CATALOG_SEARCH_ENABLED` | Eligible authenticated search hops can use general retrieval and exact title, brand and variant ranking. The host search recognizes marked budgets instead of treating an unmarked shade or model as a price. | Keep existing lanes, brand matching, clarification, ranking and budget rules. |
| `AGENT_V2_PUBLIC_SEED_LOOKUP_ENABLED` | Preserve an eligible listing identity when the backend also opts in. | Remove the new lookup fields even if the upstream begins sending them. |
| `AGENT_EXTERNAL_SEED_TITLE_PROBE_ENABLED` | Backend only. Optional indexed title retrieval may narrow the page. | Keep original external retrieval and expansion. |

None of these settings enrolls a new agent. The two gateway settings use separate cache entries for every combination. The default key remains unchanged. Test the exact same query before, during and after rollout, plus an unlisted client and a direct partner. To withdraw plain URLs, disable the gateway lookup setting first so cached lookup fields are no longer selected. Then disable backend listing lookup. Roll back the other switches independently. If reverting the code, revert gateway before backend through the normal approved PR workflow.

## Failure diagnosis

| Signal | Meaning | Next check |
| --- | --- | --- |
| `CATALOG_ACCESS_DENIED` | The upstream operation returned 401 or 403, including an older response wrapped as a successful empty result. | Verify the environment, service binding, active backend registration and allowed scope. A buyer reconnect cannot repair the service credential. |
| `CATALOG_AUTH_UNAVAILABLE` | Credential lookup failed without a known transient cause. | Inspect lookup health. Do not retry or show supplemental cards. |
| `CATALOG_BUSY` | A credential lookup failed again after one backend retry and returned the explicit `CATALOG_BUSY` code. | The caller can retry later. REST signals a one-second delay. Do not show other sources. |
| `CATALOG_SEARCH_TIMEOUT` | A product lookup ran out of time. | Check external retrieval time and source counters. An empty timed-out result is retryable, including after the final product filter. REST returns 504. With `SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH=1` a listed agent gets the Shopify results already fetched beside it, marked as incomplete. |
| Partial answer | At least one source timed out. | Count only the results returned. Keep the incomplete answer out of shared search caches. |
| Successful empty result | The search produced no candidates. | Inspect platform coverage, query routing and ranking independently of credentials. |

A generic `TEMPORARY_UNAVAILABLE` response stays on the normal database-busy path. A failed optional expansion preserves authorized primary rows. An unrelated 401 or 403 outside the catalog calls becomes a sanitized 502. Access denial and unknown verification failures are non-retriable for the caller. Record only the operation, time window, error class and upstream status. Never forward response bodies, secrets, buyer assertions or raw request logs. An unrelated search outage may still produce incomplete link-only suggestions from allowed sources. A pending authorization cannot.

## Product matching

With general catalog routing enabled, an authenticated loopback request for a general product or specific item name keeps the original search text. Only marked budgets and explicit price filters set price bounds on that path. The primary search still applies eligibility, market, price, stock and product policies. Exact title, brand and single-variant evidence guide ordering. A match conveys no verification of the seller, price or ability to buy.

For eligible external listings the backend may include a clean `canonical_url` with a matching `merchant_domain`. Use this pair only to identify a listing for a product read. Keep the store's attributed destination separate. The presence of a canonical URL does not create an outbound referral, quote or checkout link. Do not infer a URL or variant from the title when either is missing.

Requests with filters, stated budgets or continuation cursors stay with the primary source. A supplemental lookup sees only a query and a market. If its deadline passes before the primary decision, use the original bounded primary promise and withhold supplemental rows. A late denial remains a denial. If the primary deferred live checks that could no longer run, a late list yields a retryable timeout.

## Offline enrollment check

Run `node scripts/check_hosted_catalog_enrollment.cjs < private-check.json` on a local fixture for each proposed hosted client. Keep the file outside the repository. Supply `client_id`, `agent_id`, `platform`, optional `scope` and an `env` object of strings. Replace all credentials with distinct placeholders, preserving empty and repeated values. Use fixture URLs with the same protocol and path structure and matching issuer and resource values. Omit buyer arrays, assertions, private keys and tokens.

The report checks the modeled post-verification binding and ranked search settings. Exit 0 means the modeled configuration passed, 1 means incomplete enrollment and 2 means invalid input or checker error. Optional Shopify, Shopline, affiliate and seller-proof checks are independent. A direct partner uses its existing authenticated route. A local check cannot prove app installation, a valid token, database access, current inventory or live discovery.

## Release checks

Keep distribution settings unchanged for code review. Before any expansion, confirm both serving revisions, inspect the matching service registration privately, and run a signed-in product-title search through the intended host. Verify a relevant non-beauty result, a beauty result and one exact known-URL read. Record inventory separately from search quality. Check that denial produces a typed error without fallback cards and that an unenrolled control stays on its existing response contract. Use fixtures for failure injection. Do not start purchases in discovery checks.

Collect [signed-in host evidence](agent-platforms/README.md) and [query results](storefront-discovery-benchmark.md) independently for each host. Public distribution, live payments and production configuration have separate approvals.
