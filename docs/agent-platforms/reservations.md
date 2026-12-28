# Isolated URL pilot reservations

A newly registered, isolated URL pilot needs a confirmed PostgreSQL reservation for each `read_storefront_product`, `prepare_purchase` or `start_purchase` dispatch. Known-order recovery through `get_order` retains the existing owner checks. Existing clients outside the isolated registry do not spend this budget.

Each dedicated OAuth or direct registration must keep one immutable, unique agent ID. All buyers and all serving gateway instances share the agent's two limits. The [existing caller limits](limits.md) and the per-buyer throttle can reject earlier, including during cold starts. Their counters can include attempts refused at the database gate. Neither a local check nor a recent counter snapshot authorizes dispatch on its own.

## Release checks

1. Keep activation off during deployment. Ship [gateway migration 067](../../src/db/migrations/067_gateway_url_pilot_reservations.sql) through the repository's approved migration and main release process. The gateway migrator discovers numbered SQL files and records their filenames in `schema_migrations`. Require the deployment controller to confirm the applied migration and the effective permissions separately. No migration grants access to a buyer or host.
2. All revisions must use the same writable PostgreSQL primary, a durable logged table with full cross-agent visibility for this service and read-committed isolation. Require lossless failover for acknowledged writes. Confirm the application role can execute `public.gateway_url_pilot_reserve_v1` and select, insert, update and delete from `public.gateway_url_pilot_reservations`. The procedure runs as the invoker and public execution is revoked. Use an authorized role and the existing gateway pool. Test any connection proxy with a single top-level `CALL` that commits synchronously. Wrapping that call in an outer transaction fails.
3. Review peak connection demand, commit latency and store faults with representative isolated staging traffic. New reservations leave a spare connection for completions or other work. Both acquisition and SQL share a 500 ms caller budget. The procedure limits lock waits to 100 ms. A slow or unacknowledged call may still have committed. Never infer a release or retry an admission from a timeout.
4. For a separately approved activation, verify the dedicated registry binding and named buyer grants, exact positive integer override of 1–600 RPM and 1–20 concurrent calls, PostgreSQL caller store and `MCP_URL_PILOT_ATOMIC_ENABLED=1`. The normal caller policy must also permit the pilot. Under global observe this includes `MCP_URL_PILOT_LIMITS_ENFORCE=1`. Check the effect on every existing URL pilot. Keep unrelated registration and purchase permissions unchanged.

## Admission and monitoring

After locking the agent, PostgreSQL takes a fresh snapshot using its own clock. It counts every admission within the trailing 60 seconds, including completed calls, plus all still-running calls regardless of age for concurrency. A single transaction checks both caps and inserts one row only if allowed. Rejected requests add no reservation. The gateway requires the exact committed receipt before dispatch. A confirmed rate or concurrency refusal returns 429. An uncertain result or unavailable database prevents dispatch and returns 503.

The ledger stores a random reservation ID, a stable digest of the agent, timestamps and the two limits. The digest is SHA-256 over UTF-8 `gateway-url-pilot-v1:` followed immediately by the exact agent ID. Keep that mapping private. No buyer or product data is required. One admission removes at most 32 completed rows outside their minute window, including rows for retired agents. A process restart, client disconnect or elapsed timeout cannot release an outstanding slot.

Watch 429 and 503 responses, admission latency, pool waiters and the private `url_pilot_reservation_fault` and `url_pilot_reservation_held` events. A held reservation reduces capacity until reconciled. Event correlation uses a random reservation ID. Keep it out of buyer responses and public reports. Also inspect open rows after process loss because a crashed instance may have logged nothing.

## Recovery and limit changes

* Pause new grants for the affected pilot and preserve owner recovery. Correlate the exact reservation, serving revision, agent digest and operation privately. A lost response can follow either a commit or a rollback. If a release has already committed, no further quota action is needed.
* Require independent evidence that the operation never started or that all relevant work has ended. Check downstream reconciliation for unknown outcomes. Never infer completion from the age of a row, a closed socket or an empty log. Never retry a payment to investigate quota state.
* Only an authorized operator with that evidence may complete a stranded row using the procedure's `release` action. Bind the exact reservation ID, stored agent key and recorded limits. Require the matching receipt and `released` decision, then re-read the row or verify its eligible cleanup. A conflicting or missing receipt requires investigation. Never blanket-delete rows, clear counters on deploy or auto-expire active work.
* Before changing limits, pause new work, drain every outstanding slot, let the last admitted minute elapse and align all serving revisions. Different caps on a recent or active row cause a refusal. An old revision could otherwise establish its previous limits again once those rows are gone. Keep a pilot paused across failover or restore if acknowledged state may be missing. Reconstruct outstanding work independently before reopening.

## Crash recovery and opt-in read-only TTL (migration 068)

[Gateway migration 068](../../src/db/migrations/068_gateway_url_pilot_reservation_recovery.sql) is strictly additive and leaves migration 067 and `public.gateway_url_pilot_reserve_v1` intact. It adds:

* `operation_kind` (`'read_only'`, `'write'`, `'unknown'`, defaulting to `'unknown'` so every legacy 067 and `v1` row fails closed)
* `released_reason` (`'completed'`, `'operator_recovered'`, `'read_ttl_expired'`, nullable for legacy rows)
* `public.gateway_url_pilot_reserve_v2`, sharing the `v1` per-agent advisory lock space and preserving `read committed`, logged-table, non-RLS, `lock_timeout = '100ms'` and `synchronous_commit = on` checks

Default behavior is unchanged while `MCP_URL_PILOT_READ_LEASE_TTL_SECONDS` is unset or empty: reservations still call `gateway_url_pilot_reserve_v1` and open rows never expire.

After migration 068 is verified applied and approved separately:

* **Opt-in read-only stale-lease expiry**: Setting `MCP_URL_PILOT_READ_LEASE_TTL_SECONDS` to a canonical base-10 integer string in `600..86400` (at least 2x the gateway's 300 s Cloud Run HTTP request timeout, matching `inflightMaxAgeMs`) switches admission to `gateway_url_pilot_reserve_v2`. Invalid values fail closed (`503` + `url_pilot_reservation_fault` with `stage: 'invalid_read_ttl'`). Only `operation_kind = 'read_only'` rows (`read_storefront_product` and `prepare_purchase`) older than the TTL may be marked `released_reason = 'read_ttl_expired'`, and only after checking for `limits_changed` first. `write` (`start_purchase`) and `unknown` rows (including all `v1`/067 rows) are **never** auto-expired. Expired rows emit `url_pilot_reservation_expired` with only the random `reservation_id` and remain in the ledger for 24 hours before eligible bounded cleanup.
* **Operator inspection and recovery**: `createUrlPilotReservations()` exposes `inspectStale({ staleAfterSeconds, limit })` (read-only list of open rows older than `600..86400` seconds), `sweepReadExpired({ agentKey, staleAfterSeconds })` (expires only stale `read_only` rows for one agent key, returning and logging `expiredIds`), and `operatorRelease({ reservationId, agentKey, rpm, concurrency, evidenceConfirmed: true })` (binds the exact reservation ID, 32-byte agent key and recorded limits, requires explicit evidence confirmation, marks `released_reason = 'operator_recovered'`, and emits `url_pilot_reservation_recovered`). Audit rows marked `'read_ttl_expired'` or `'operator_recovered'` are retained for 24 hours before eligible cleanup; normal `'completed'` rows remain eligible after the 60-second minute window.

## Reproduction

Use a disposable local PostgreSQL 17 instance and a local-only `CANONICAL_MAINLINE_TEST_DATABASE_URL`. The integration suite creates and drops a private schema. It exercises twenty independent gateway pools, cap conflicts, lost acknowledgements, restarts, pool exhaustion, lock contention, recovery, opt-in read-only TTL expiry (migration 068) and an unavailable ledger. Report the local cold and warm samples separately from production measurements.

```sh
node --test tests/url_pilot_reservations.node.test.cjs tests/url_pilot_reservations_recovery.node.test.cjs
node_modules/.bin/jest --runInBand --runTestsByPath tests/integration/url_pilot_reservations_postgres.test.js
```
