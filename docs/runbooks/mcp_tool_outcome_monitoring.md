# MCP tool outcome monitoring

Every MCP door answers `tools/call` with HTTP 200: a tool failure rides inside the JSON-RPC body. Cloud Run's
5xx metrics therefore never see a failing tool. The gateway writes one structured line per `tools/call`
instead, and the log-based metrics and alerts in `infra/gcp/monitoring/mcp_tool_outcomes/` are built on it.

## The line

`jsonPayload.msg="mcp tools/call complete"`. The line is pino JSON on stdout, so the fields land in `jsonPayload`.
It carries severity INFO, which src/logger.js maps from pino's level, but filter on the message and fields. It is
written once per `tools/call`, on response `finish`, on every door:

| door | route | callers |
|---|---|---|
| `public_mcp` | `POST /public/mcp`, and `POST /mcp` on a public app host | anonymous read tier |
| `mcp` | `POST /mcp` | MCP OAuth connectors, agent API keys, the first-party service key |
| `ucp_mcp` | `POST /ucp/mcp` | UCP-dialect agents (API key or OAuth) |

| field | meaning |
|---|---|
| `door` | as above |
| `tool` | the wire tool name, but only when a surface recognised it on this call or it is a name the gateway's own surfaces advertise. Anything else, including a blank name, is `other`. `params.name` is caller-chosen, so it never becomes an unbounded metric label or a log value |
| `tier` | `public` · `first_party` (the configured service key) · `authenticated` (any other resolved caller) · `unauthenticated` (refused before a caller was resolved) |
| `status` | HTTP status written (200 for every dispatched call) |
| `latency_ms` | handler entry to response finish |
| `outcome` | `ok` · `tool_error` (`result.isError`) · `rpc_error` (JSON-RPC `error`) · `internal_error` (the adapter threw, or a 5xx) · `refused` (4xx before dispatch: door off, body too large, rate limit, auth challenge, a caller-limit rate or concurrency 429) · `shed` (a caller-limit 503 before dispatch, see [Shed 503s](#shed-503s)) · `unknown` (should not occur) |
| `is_error` | `outcome !== "ok"` |
| `error_class` | `server`: a fault on our side. That is a retriable taxonomy code (for example `MERCHANT_UNAVAILABLE`), `UNEXPECTED_ERROR` from an uncurated exception, an internal error, `JSONRPC_INTERNAL_ERROR`, or a 5xx. `client`: the call will not succeed as sent. That is `UNKNOWN_TOOL`, `INVALID_ARGUMENTS`, `UNKNOWN_PRODUCT_ID`, `USER_AUTH_REQUIRED`, `OPERATION_NOT_ALLOWED`, any other non-retriable code, a protocol error, or a refusal. `capacity`: the caller limits shed the call (`outcome="shed"`); the limits working under load, not a fault. `null` when the call is ok |
| `error_code` | the code the caller saw: the tool code (`UNKNOWN_TOOL`, `MERCHANT_UNAVAILABLE`, `OPERATION_NOT_ALLOWED`, ...), `JSONRPC_<NAME>` (`JSONRPC_INVALID_PARAMS`, ...), `INTERNAL_ERROR`, `HTTP_<status>` for a refusal, or `MCP_CALLER_SHED` for a shed call. `null` when ok |
| `error_reason` | why a tool error refused, when the code alone does not say: the refusal's own `detail.reason`, logged only when it is one of the labels listed in `src/observability/mcpToolErrorReasons.js` (a closed set written in this repository; never a key, an id or other caller text). Tells apart the four things `IDEMPOTENCY_CONFLICT` covers: `idempotency_key_too_short`, `idempotency_key_bad_characters`, a missing key (`missing_idempotency_key`, `ucp_idempotency_key_required`) and a key already in use (`storefront_cart_idempotency_key_reused`, `in_flight`, ...; the kernel ledger's "same key, different request" has no reason, so it is the `IDEMPOTENCY_CONFLICT` line with no `error_reason`). Also names the cart bounds under `QUOTE_REQUIRED` (`quantity_above_line_maximum`, `duplicate_line_for_product_variant`). Present only on `outcome="tool_error"` |
| `result_count` | Rows in the primary list after projection and filtering. A combined ranked list counts once. |
| `shopify_result_count` | Rows in the separate top-level `shopify_catalog_results` array returned by a successful `search_catalog` call on MCP or UCP. Range 0–20. Omitted when the array is absent or malformed, or the count exceeds the cap. |
| `cache_hit` | `true` · `false` · `"stale"` (served stale, refresh started). Present only when a result cache was consulted (search) |
| `lane`, `lane_source` | the search envelope's `metadata.primary_lane` / `metadata.query_source`, short tokens only. A cache hit reports the lane that produced the cached answer |
| `upstream_status` | the envelope's `status` when it is not `success`/`ok` (for example `failed`) |
| `degraded` | always present; `true` when any flag below is set |
| `upstream_timeout` | A call hit its deadline or the response reports `canonical_timeout=true`, a nonempty `external_seed_timed_out_tool_scopes` list or an external seed timeout in metadata or route health. A provider timeout can coexist with returned products. |
| `upstream_degraded` | An unsuccessful envelope, `primary_recall_degraded=true`, `partial=true`, an upstream timeout reported in metadata, or a seed lane reporting overload, incomplete coverage or unavailability. Overload alone does not set `upstream_timeout`. |
| `catalog_variant_rows`, `catalog_snapshot_rows`, `catalog_complete_rows` | Counts of product rows with nonempty variants, a nonempty snapshot string and complete native coverage respectively. Recorded for at most 200 products when at least one row comes from the canonical chain or has a variants array. These are overlapping counts. An absent counter means the sample was unavailable. |
| `fallback_used` | the search lane reports a fallback (route fallback, family fallback, stale products cache) |
| `heartbeat_committed` | the response outlived the heartbeat delay and was streamed |
| `caller_*` | who called (see `src/attribution/callerLogFields.js`); never a key, never the arguments |

The additional timeout and degradation signals apply even when general catalog search is off. Mark the rollout on dashboards and compare like-for-like traffic by lane and cache status. Inspect tool errors and empty results separately from successful partial results before attributing a rise to an outage. A filtered page can set `partial` without a timeout. In the separate `shopify_global_catalog_serve` event, compare `observed_leads` and `bound_leads` against appended items. A provider omitting sibling totals can yield observed leads and zero bound leads.

A search can answer `status:"failed"` with rows attached. That logs `outcome="ok"`, `result_count` = the rows,
`upstream_degraded=true` and `upstream_status="failed"`: both facts, neither hidden.

Nothing in the line comes from the tool arguments. String fields are short tokens checked against a strict
pattern, so a query or a product title cannot reach the log.

### Shed 503s

A caller-limit 503 (`outcome="shed"`, `error_class="capacity"`, `error_code="MCP_CALLER_SHED"`) is one of three
refusals in `src/guardrails/mcpCallerLimits.js` (`firstViolation`), all written before dispatch:

| reason (on the `mcp caller limit` line) | when |
|---|---|
| `shed` | the database pool has at least the configured number of waiters. Anonymous callers shed at their threshold; every other limited caller, unregistered OAuth clients included, at the partner threshold |
| `tier_concurrency` | a tier's in-flight cap on this instance is full |
| `tier_rate` | a tier's requests per minute are spent |

A tier is the anonymous tier or the **unregistered-OAuth-client tier**: an OAuth client with no override of its
own shares one tier budget (`policyFor`). Its 503s are shedding like the anonymous tier's; its line carries
`tier="partner"` and `oauth_unregistered=true`.

The tier rate is a shared count across instances. While the shared counter store is down, its snapshot is
stale, or a key has not been synced yet, the limit is cut to this instance's share (limit /
`MCP_CALLER_LIMITS_EXPECTED_INSTANCES`, `effectiveLimit`). So **the per-instance fallback** can raise
`tier_rate` 503s on its own, with no load change: the line says `limit_split=true` and the store alert
(`monitoring/alerts/mcp_caller_limits/`) should be firing too. The same fallback also tightens the per-caller
rate and concurrency limits, whose 429s stay `refused` / `client`.

Shedding is alerted on by `monitoring/alerts/mcp_caller_limits/shed_alert_policy.yaml`, not by the tool
error-rate alert below.

## Metrics and alerts

Definitions only. Nothing in this repo applies them. Create the metrics first and wait for data. Then fill in
`notificationChannels` and create the policies:

```sh
D=infra/gcp/monitoring/mcp_tool_outcomes
for m in mcp_tool_calls mcp_tool_call_server_errors mcp_search_answers mcp_search_zero_results \
         mcp_search_degraded mcp_tool_call_latency llm_model_breaker_opens; do
  gcloud logging metrics create "$m" --project="$PROJECT" --config-from-file="$D/metric.$m.yaml"
done
for a in mcp_tool_error_rate mcp_search_zero_result_rate mcp_search_degraded_rate mcp_tool_latency_p95; do
  gcloud alpha monitoring policies create --project="$PROJECT" --policy-from-file="$D/alert.$a.yaml"
done
```

Every `mcp_*` metric applies three filters:

- only the `gateway` Cloud Run service;
- only lines that carry `outcome`, so lines from before this change are ignored;
- not `tier="first_party"`, so CI and probe traffic on Pivota's own service key cannot move a ratio.

`mcp_tool_calls`, `mcp_tool_call_latency` and `mcp_tool_call_server_errors` also exclude `outcome="shed"`. A
shed call never reached a tool: counting it as a server error would page on the limits doing their job, and
counting its instant refusal as an answered call would dilute the error ratio and the latency exactly while the
database is struggling. Shedding is counted by `mcp_caller_limit_decisions` (`monitoring/alerts/mcp_caller_limits/`).
If these metrics were created before that exclusion, update them in place:

```sh
D=infra/gcp/monitoring/mcp_tool_outcomes
for m in mcp_tool_calls mcp_tool_call_server_errors mcp_tool_call_latency; do
  gcloud logging metrics update "$m" --project="$PROJECT" --config-from-file="$D/metric.$m.yaml"
done
```

Anonymous probes of the public tier cannot be told apart from real callers and are still counted.

| alert | condition | why |
|---|---|---|
| `alert.mcp_tool_error_rate` | per tool, server-class errors / answered calls > 2% over 30m, for 10m, with at least 15 server errors and 50 calls | the only signal that sees a failing tool. Caller and policy errors, refusals and shed calls are excluded, so a caller sending bad ids, a rate-limit flood or the caller limits shedding load cannot page as an outage |
| `alert.mcp_search_zero_result_rate` | `search_catalog` zero-result answers / answers > 40% over 30m, for 10m, with at least 50 answers | a lane or filter regression shows up as empty pages, not errors |
| `alert.mcp_search_degraded_rate` | `search_catalog` answers whose envelope said it degraded / answers > 10% over 30m, for 10m, with at least 10 degraded | the public tier turns a `status:"failed"` envelope into an empty page logged `outcome=ok`. Without this, a degrading lane is visible to neither of the alerts above. 10% is a starting threshold |
| `alert.mcp_tool_latency_p95` | per tool p95 > 15s for 10m | a starting threshold below the edge's first-byte deadline. Tune it per tool after a week of data |

`llm_model_breaker_opens` counts the find_products_multi model breaker's openings (WARNING, `event=
llm_model_breaker_open`, see `docs/find_products_multi_signals.md`). A steady count means a configured model id
does not exist for its provider. `env_hint` on the line names the variable to change.

### Why the error-rate alert is 30m, at least 15 errors, sustained 10m

The alert compares the server-class error ratio X/n against 2%, where X is binomial(n, p0) for n answered calls
in the window and a healthy baseline rate p0. This section does not publish a measured baseline. The table
shows the chance that a HEALTHY window fires, at three assumed baselines:

- **old**: the 2% ratio alone, with no error floor. This is the first draft's condition.
- **new**: the 2% ratio, plus at least 15 server errors.
- **new @3%**: the same floor, with the threshold raised to 3%.

| calls in window (n) | p0 = 0.5%: old / new / new @3% | p0 = 1%: old / new / new @3% | p0 = 2%: old / new / new @3% |
|---|---|---|---|
| 50 | 2.6% / ~0 / ~0 | 8.9% / ~0 / ~0 | 26% / ~0 / ~0 |
| 100 | 1.4% / ~0 / ~0 | 7.9% / ~0 / ~0 | 32% / ~0 / ~0 |
| 200 | 0.36% / ~0 / ~0 | 5.2% / ~0 / ~0 | 37% / 0.001% / 0.001% |
| 400 | 0.02% / ~0 / ~0 | 2.1% / 0.002% / 0.002% | 41% / 1.6% / 1.6% |
| 750 | ~0 / ~0 / ~0 | 0.44% / 0.44% / ~0 | 43% / 43% / 3.1% |
| 1000 | ~0 / ~0 / ~0 | 0.15% / 0.15% / ~0 | 44% / 44% / 1.3% |

"~0" is below 0.001%.

What the table shows:

- **Low volume (the floor's job).** Without the floor, a healthy window crosses 2% often whenever n is small: a
  handful of errors is enough. With the 15-error floor, a healthy window essentially never fires below roughly
  400 calls per 30 minutes, at any baseline up to 1%.
- **Worst case.** It sits where 15 errors and 2% of n coincide, at about 740 calls per 30 minutes. There it is
  under 0.01% at a 0.5% baseline and about 0.9% at a 1% baseline. A 3% threshold cuts the 1% case to about
  0.02%. Above that volume the ratio alone decides, and the variance shrinks as n grows.
- **Baseline at the threshold.** At a 2% baseline the threshold IS the baseline, so a 2% alert fires about half
  the time at any real volume. A threshold has to sit well above the measured server-class baseline. Check
  that baseline from these metrics before enabling the alert, and use 3% if it is near 1% or higher.
- **Duration.** The 10-minute `duration` requires the overlapping windows to stay above the line, which lowers
  every figure above.
- **The cost.** Sensitivity drops at low volume. Under about 100 calls per 30 minutes, only a large outage (25%
  and up) can produce 15 errors. A 5% failure rate cannot be told from noise at that volume anyway.

## Useful queries

A primary count of zero can still mean a buyer received Shopify suggestions. The third query selects those calls. Compare with `shopify_global_catalog_serve` for provider outcomes. A missing supplemental count alone cannot establish whether Shopify was queried or whether an app displayed the rows.

```
jsonPayload.msg="mcp tools/call complete" AND jsonPayload.error_class="server"
jsonPayload.msg="mcp tools/call complete" AND jsonPayload.tool="search_catalog" AND jsonPayload.result_count=0
jsonPayload.msg="mcp tools/call complete" AND jsonPayload.tool="search_catalog" AND jsonPayload.result_count=0 AND jsonPayload.shopify_result_count>0
jsonPayload.msg="mcp tools/call complete" AND jsonPayload.degraded=true
jsonPayload.msg="mcp tools/call complete" AND jsonPayload.upstream_degraded=true AND jsonPayload.door="public_mcp"
jsonPayload.msg="mcp tools/call complete" AND jsonPayload.cache_hit=true
```
