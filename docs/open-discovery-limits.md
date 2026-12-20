# Open discovery quotas

`MCP_OPEN_DISCOVERY_ENABLED=1` adds a shared admission check to the two new discovery endpoints. Keep it unset until the controller has verified database readiness, trusted proxy routing and separate rollout approval. Existing public aliases keep their own admission and observe-only discovery telemetry. Their requests spend no new discovery quota. The check confers no rights to a catalog source or purchase.

## Budgets

Each admitted request counts for the last 60 seconds. Tool calls, initialization, listing, notifications and pings share the budget. The same registered buyer across different clients draws on one buyer budget. Each client has one budget across its buyers. Anonymous callers share one aggregate budget in addition to the address limit. The fleet limit covers both groups.

| Scope | Rolling minute | Concurrent | Setting prefix |
| --- | ---: | ---: | --- |
| Anonymous IPv4 address or IPv6 /48 | 20 | 3 | `MCP_OPEN_DISCOVERY_ANON` |
| All anonymous requests | 300 | 10 | `MCP_OPEN_DISCOVERY_ANON_TIER` |
| Verified signed-in buyer | 60 | 3 | `MCP_OPEN_DISCOVERY_BUYER` |
| Registered OAuth client | 300 | 10 | `MCP_OPEN_DISCOVERY_CLIENT` |
| Fleet | 600 | 20 | `MCP_OPEN_DISCOVERY_GLOBAL` |

Append `_RPM` or `_CONCURRENCY` to a prefix to lower the corresponding limit. Use decimal integers from one through the defaults above. An invalid setting denies admission in the affected scope. Configure all replicas consistently. During revision overlap a replica will apply its own caps to the shared counts. Budget for the higher caps until older replicas have drained.

## Operations

1. Verify migrations `065_gateway_caller_limit_salts.sql` and `066_gateway_open_discovery_limits.sql` on the same writable PostgreSQL primary for all gateway instances. Check gateway access to the shared salt table and read, write and function permissions for the new ledger. The admission function is a security invoker and requires read committed isolation. Keep the existing database pool. A local check reserves one available connection at admission and avoids adding work when the pool is saturated. Test the configured pool and instance count with existing production workloads before rollout.
2. Confirm the trusted proxy count and ingress restrictions for the public edge. The limiter consumes only the address chosen by `clientIpFromRequest` and normalizes mapped IPv4 aliases. OAuth callers require a verified subject and discovery client. The database receives daily domain-separated HMACs, a random lease ID and caps. It receives no raw addresses, subjects, tokens or queries. The previous UTC day's keys are included to preserve active budgets across midnight.
3. Each replica checks a local per-caller attempt limit of 20 with 10 per second refill before the shared SQL attempt limit of 40, refilling at 40 per second, with at most two checks pending. The database serializes acceptance with a transaction advisory lock and a 40 ms lock timeout. The atomic check counts all scopes together. Accepted work costs a short insert and a release update. The local budget for each admission or release statement is 250 ms. No database connection is held for the duration of tool execution. The shared salt lookup is cached per day.
4. Release only when execution settles, including after a disconnect. A failed release leaves the slot counted. Orphan leases expire after five minutes. Keep the maximum execution lifetime below this bound. Subsequent admissions delete finished rows past the minute window and expired leases. At idle the last bounded set of pseudonymous rows can remain until the next admission.
5. Monitor `open_discovery_total` by outcome and `open_discovery_latency_ms` by tier. Track `caller_rate`, `tier_rate` and the corresponding concurrency outcomes separately from fleet saturation. Investigate `store`, `pool_pressure`, `clock`, `configuration`, `identity` or `release_failed` before increasing traffic. Check database waiting clients, advisory lock latency, CPU and request timeouts under mixed traffic. The quotas are ceilings and do not establish database capacity.
6. Respect `Retry-After` on a 429 or 503. Do not retry in a loop or translate a refusal into an empty catalog. An unavailable shared store denies admission. To roll back through the approved controller process, disable the open discovery flag. Keep the shared tables while any revision still depends on them. Existing public access retains its independent limits throughout.

## Local checks

Run `node --test tests/open_discovery_limits.node.test.cjs` for identity, local pressure and error handling. With `CANONICAL_MAINLINE_TEST_DATABASE_URL` pointing to disposable local PostgreSQL, run `npx jest --watchman=false --runInBand tests/integration/open_discovery_limits_postgres.test.js` to verify enforcement across pools, last-slot races, key rotation, stale leases, missing tables and lock contention.
