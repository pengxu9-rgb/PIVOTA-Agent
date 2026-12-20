# Catalog access for hosted and direct agents

The signed-in host, catalog service and purchase service have different credentials. A host can list tools and read a known product successfully while a catalog search fails.

## Enrollment

Hosted search is opt-in. Leaving `MCP_CATALOG_OAUTH_CLIENT_IDS` unset disables the additional hosted projections. Existing search and purchase permissions are unchanged. To review an enrollment, check each condition below.

1. The host uses its own registered client on `/mcp`. Verify the existing issuer, resource, active binding, agent rollout mode and discovery permission. A signed-in access token needs the bound client, non-guest subject, token ID and a supported scope. Synthetic, sandbox, mixed and degraded identities cannot opt into hosted distribution.
2. The client ID appears in `MCP_CATALOG_OAUTH_CLIENT_IDS`, a comma-separated list of exact IDs. There is no wildcard. The request-local binding selects sources only. Neither a forwarded agent ID nor a buyer-supplied client ID selects a source.
3. The bound agent is separately listed in `RECALL_SERVE_AGENT_IDS` for the ranked response or `SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS` for eligible supplemental Shopify results. Each source still requires its own approval and settings. Remove a host from the first list to withdraw its enrollment without changing direct agents. Recheck using an identical query and an unenrolled host.

Existing direct API-key rules still apply on the direct doors, including the explicitly configured service identity where supported. Review that identity before adding it to a distribution list. Shared search always uses the gateway's own catalog credential. Never add a buyer token, partner key or purchase-agent key to the shared lookup. Enrollment grants no checkout, payment, order history or merchant access. The standard seller exclusions, live variant and price checks and purchase approval apply independently.

## Failure diagnosis

| Signal | Meaning | Next check |
| --- | --- | --- |
| `CATALOG_ACCESS_DENIED` | The upstream operation returned 401 or 403, including an older response wrapped as a successful empty result. | Verify the environment, service binding, active backend registration and allowed scope. A buyer reconnect cannot repair the service credential. |
| `CATALOG_AUTH_UNAVAILABLE` | Credential lookup failed, or the primary decision was unresolved when the search budget expired. | Correlate backend lookup health with latency and gateway errors. An expired budget alone gives no evidence of credential rejection. |
| Successful empty result | The search produced no candidates. | Inspect platform coverage, query routing and ranking independently of credentials. |

Both typed failures are non-retriable for the caller. Record only the operation, time window, error class and upstream status. Never forward response bodies, secrets, buyer assertions or raw request logs. An unrelated search outage may still produce incomplete link-only suggestions from allowed sources. A pending authorization cannot.

## Release checks

Keep distribution settings unchanged for code review. Before any expansion, confirm both serving revisions, inspect the matching service registration privately, and run a signed-in product-title search through the intended host. Verify a relevant non-beauty result, a beauty result and one exact known-URL read. Record inventory separately from search quality. Check that denial produces a typed error without fallback cards and that an unenrolled control stays on its existing response contract. Use fixtures for failure injection. Do not start purchases in discovery checks.

Collect [signed-in host evidence](agent-platforms/README.md) and [query results](storefront-discovery-benchmark.md) independently for each host. Public distribution, live payments and production configuration have separate approvals.
