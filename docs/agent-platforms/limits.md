# URL pilot admission limits

Only authorized `url_pilot` and `url_partner` requests on native `/mcp` qualify. The stricter rule applies to `read_storefront_product`, `prepare_purchase` and `start_purchase`. `get_order` retains normal owner checks and the existing global limiter. The platform's separate per-buyer throttle still applies to pilot operations.

| Global MCP_CALLER_LIMITS_MODE | Requirement for new pilot operations |
| --- | --- |
| off or invalid | Unavailable |
| observe | Require literal `MCP_URL_PILOT_LIMITS_ENFORCE=1`, PostgreSQL configuration and a matching quota |
| enforce | Require a matching quota. Existing global store selection and enforcement remain in effect |

Under observe, keep the existing gateway PostgreSQL `DATABASE_URL` secret. `MCP_CALLER_LIMITS_STORE` must be `postgres` or unset with PostgreSQL inferred. The quota does not turn on a host, grant access or change other agents' enforcement. The opt-in covers **all** eligible URL pilots, so inventory existing registrations and grants before any change. Reverting the opt-in under observe leaves eligible owners able to look up existing orders. Under global enforce, removing the opt-in has no effect. Revoke the affected pilot grant to stop new operations.

Merge an exact key into `MCP_CALLER_LIMITS_OVERRIDES_JSON` without replacing existing rows. The following fictional examples illustrate keys for two independent hosts.

```json
{
  "oauth:https://issuer.example#mcpc_sample": {"rpm": 40, "concurrency": 8},
  "agent:agent_sample": {"rpm": 24, "concurrency": 4}
}
```

Use the verified OAuth issuer and client ID or the verified direct agent ID. First-party exemptions cannot qualify. Supply only the two positive safe integer fields per pilot. Serialize with `JSON.stringify` and keep the value at most 32 KiB. Indentation is allowed. Duplicate keys, lossy JSON representations, numeric strings, fractional values and whitespace aliases can disable pilot access. A missing or invalid quota leaves an otherwise eligible owner with receipt lookup. A failed admission check returns 503 with `limit_unavailable` before dispatch. Over-budget calls receive 429 and a retry interval. Pool pressure may shed requests with 503. Keep the original idempotency key when recovering an earlier start.

## Evidence before activation

Confirm the serving gateway uses the intended store and the counter table is installed. Independently verify successful synchronization of `gateway_caller_limit_counters` across instances using authorized staging probes. Inspect `mcp_caller_limits_boot`, `mcp_caller_limit` (including `store_fresh` and `limit_split`), `mcp_caller_limit_store` and `mcp_caller_limit_stale` alongside completion and fault telemetry. A parsed database URL alone cannot establish shared counter health.

Size the caller budget across all buyers of that client. Synchronization is asynchronous and approximate. Cold, unsynced and stale keys use a per-instance share rounded up from each limit divided by `MCP_CALLER_LIMITS_EXPECTED_INSTANCES` (default four), with a minimum of one. Concurrent instances can briefly overshoot the intended aggregate. A background sync outage returns to that conservative share after freshness expires. Require fresh sharing evidence and an independent review of peak instance count and headroom before approving access.
