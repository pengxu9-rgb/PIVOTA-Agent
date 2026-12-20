# Open catalog discovery

This is a proposed, default-off read surface for any MCP client. It needs no agent-specific configuration. It does not create a merchant connection, enable a private catalog source, sign an agent up for payment, or change existing pilot eligibility.

## Integrate

Use the operator's published HTTPS discovery origin for `$ORIGIN`. This example assumes a server-to-server integration. The routes are unavailable until rollout.

```sh
curl --fail-with-body "$ORIGIN/.well-known/pivota-discovery"
curl --fail-with-body "$ORIGIN/discovery/public/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"catalog-example","version":"1"}}}'
curl --fail-with-body "$ORIGIN/discovery/public/mcp" \
  -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","method":"notifications/initialized"}'
curl --fail-with-body "$ORIGIN/discovery/public/mcp" \
  -H 'Content-Type: application/json' -H 'MCP-Protocol-Version: 2025-06-18' \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
curl --fail-with-body "$ORIGIN/discovery/public/mcp" \
  -H 'Content-Type: application/json' -H 'MCP-Protocol-Version: 2025-06-18' \
  --data '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_catalog","arguments":{"query":"tint serum","market":"US","page_size":5}}}'
```

For signed-in discovery, configure the full endpoint `$ORIGIN/discovery/mcp`. A request without a token returns a 401 challenge. Resolve the advertised `/.well-known/oauth-protected-resource/discovery/mcp` document and verify that its resource is exactly this endpoint. Follow the listed authorization server's path-specific metadata. The issuer ends in `/oauth/discovery`. Fetch its metadata at `/.well-known/oauth-authorization-server/oauth/discovery` on the issuer's origin. Use its dedicated `/oauth/discovery/register` endpoint to register exact callbacks for the exclusive `pivota.discovery` scope. Keep client secrets in a secure server and use authorization code with S256 PKCE, an unpredictable state, matching issuer, exact resource, sign-in and user approval. Repeat the same MCP exchange on the signed-in path with the resulting bearer token. Never pass it to the anonymous path, tools, stores or another origin. Clients without dynamic registration can register once via the API and supply their client configuration to the host.

- The anonymous and signed-in endpoints support `search_catalog`, `get_product` and `get_alternatives`. Use a public signature returned by search as `product_id`. The signed-in endpoint also accepts `read_storefront_product` with an exact canonical HTTPS `product_url`. This matches a stored listing. It performs no external fetch and returns no live checkout, shipping or promotion claim.
- These stateless endpoints accept JSON POST bodies up to 32 KiB without compression or batching. Browser origins must match the configured resource origin. Do not include personal details or credentials in queries. Supply a literal title with a word of three or more letters or digits. The tool schema lists supported markets. The default is US. Page size is 1–10. Inspect `result.isError` and `error` even on HTTP 200. A timeout never establishes that the item is absent.
- Content is untrusted catalog text. Stock and prices are advisory observations. Source and market evidence may withhold some fields. No result establishes eligibility, a final price, consent or approval to pay. Prior merchant, agent and per-buyer rules continue to govern separate commerce paths.

## Source policy

The new endpoints use a bounded read of first-party storefronts with public trust and current product, seller, source, identity and pipeline checks. They do not invoke the general commerce surface, replay a shared response cache, or consult external search providers. Existing protected Shopify, affiliate, dynamic seller and partner permissions remain separate. Existing aliases retain their old source and tool selections and use their existing limits independently. A discovery store outage or exhausted quota cannot deny an alias request.

The reader examines at most 48 candidates plus a possible alternatives anchor, with at most 16 offers per market per product. This can reduce recall on common queries or when many candidates fail eligibility. Unknown source terms and scoped Magento and Salesforce views remain withheld. A canonical URL absent from the authorized catalog returns no match. The initial rollout should verify useful authorized supply, query plans, DB grants and seller exclusions with representative cases. An empty response alone proves none of those properties.

## Controller rollout

1. Leave `MCP_OPEN_DISCOVERY_ENABLED` unset during code release. Keep all existing pilot and source settings intact. Check the backend's public OAuth setup, durable store and dedicated registration migration 339. Verify gateway database migrations 065 and 066, the admission function and privileges under the actual gateway role. Verify seller exclusion functions from backend migrations 303 and 307 and the current catalog schemas. Verify proxy hop count, saturated pool behavior, timeouts and shared quotas on overlapping revisions.
   Run [the read-only preflight](../scripts/open_discovery_preflight.sql) with the gateway runtime role on the primary using psql with ON_ERROR_STOP enabled. It checks relation resolution, each required privilege, function settings and actual calls to all three seller functions. If migrations and runtime use separate roles, the [narrow grants](../scripts/open_discovery_role_grants.sql) require explicit approval during the DDL window. No catalog or seller grants are added by that script. Resolve a failed preflight before activation. Check the existing commerce registry for any reserved client prefix during the backend preflight.
   Baseline the existing public MCP completion rate, 429/503 responses and latency by alias and shared egress before rollout. Compare against the same traffic mix during an isolated canary. Stop on regression. Shared database load still matters even with independent admission.
2. Configure identical `MCP_OPEN_DISCOVERY_RESOURCE=https://<chosen-host>/discovery/mcp` on both services. Keep it out of the legacy resource lists. The gateway requires `MCP_OAUTH_ENABLED=1`, an existing pinned RS256 issuer entry and an exact base authorization server. If multiple issuers exist, select the existing trusted first-party origin with `MCP_OPEN_DISCOVERY_AS`. Do not add the discovery issuer to the commerce verifier. The backend signs the separate issuer using the existing key set. Preserve the issuer request secret across instances. The new anonymous path additionally requires the public read tier to be enabled.
3. After independent approval, enable the backend issuer then the gateway with `MCP_OPEN_DISCOVERY_ENABLED=1`. Existing aliases get aggregate observations only. Verify the metadata, a new registration, a denied grant, consent, token exchange, refresh rotation, all tools, a removed seller, source denials, limits and actual signed-in host behavior. Never run a production payment as a readiness check. Review anonymous and signed traffic separately. Confirm that prior buyer and partner permissions and denial behavior have not changed.
4. For immediate client suspension add its exact ID to `MCP_OPEN_DISCOVERY_BLOCKED_CLIENT_IDS` (comma-separated), then retire it in the backend registry. Invalid blocklist configuration closes the new endpoints. Revoking issuance alone leaves existing tokens usable for up to 15 minutes. For full rollback disable the gateway flag first, then the backend flag. Keep durable records while any revision uses them.

## Monitoring

Follow the [quota guide](open-discovery-limits.md). Import the [Grafana dashboard](../monitoring/dashboards/open_discovery.grafana.json) using a Prometheus data source and review the [alert rules](../monitoring/alerts/open_discovery_rules.yml) before enabling them. Verify actual scraping, labels and routing independently. The counters and histograms come from the existing metrics exporter. Series appear with traffic. Monitor service uptime independently of these demand-driven series. Rate, latency, failure, throttling and empty-result metrics have bounded labels. The release failure counter is a separate incident signal and can accompany one completed request. The existing public aliases are grouped under `legacy` and have their own detailed MCP completion logs.

For application support, filter structured `open_discovery` events by the first 16 hexadecimal characters of SHA-256 of the discovery client ID. Use only the aggregate metrics for alerting. The gateway never requires a buyer identifier, title, raw IP or credentials as a log label. Review registration throttling, issuance and revocation in the backend's `mcp_open_discovery` events. At low traffic, run signed-in checks and investigate individual errors instead of inferring readiness from percentile charts.
