# Discovery index integrity and offline comparison

## Scope

Keep agent search on its existing path. These changes do not make a reader available to buyers or grant permission to retain any listing. They affect the catalog publisher and existing OpenSearch-compatible admin and diagnostic integrations. Both ordinary and strict writers check individual receipts. Incomplete remote search responses now raise an error instead of being labeled exhaustive. Check the error handling of current admin and comparison callers during review.

## Before a publication rehearsal

1. Use an isolated staging database, its own queue and membership tables, approved synthetic data and a **concrete, dedicated index**. Isolation of the index alone is insufficient. The queue and source membership records each have one namespace, so pointing a production worker at a test index would consume production work.
2. Verify migrations for source and change tracking, membership, product and offer suppression, public trust, identity, and current seller policy. Verify the identity of the concrete index returned for each read and write. Require an exclusive writer credential. Remove write privileges from other services and stop older workers before an authorized switch. No application flag protects against a separate credential.
3. Review existing settings before any code release. The drain still requires `COMMERCE_INDEX_SEARCH_PUBLICATION_APPLY`. It now also requires literal `CATALOG_SERVING_INDEX_DRAIN_ONLY=1`, a nonempty `CATALOG_SERVING_INDEX_NAME`, an authenticated HTTPS endpoint and its API key. Without those prerequisites it refuses before claiming. Do not rely on the default index. Set the direct-writer guard on **every** admin, CLI and backfill process sharing that index, including the matching GitHub environment variable. A settings change is a separate decision. No workflow is started by this document.
4. Exercise replay, mixed groups, failed writes, out-of-order messages, stale coverage, policy changes, removal, price, currency and availability. Require per-source retention approval and read-time exclusion checks before considering any buyer-facing reader. Request-only sources stay outside the durable index.

## What the drain guarantees

- A database transaction serializes claim acquisition. The committed claim is a durable marker before any HTTP mutation. Each claim uses a unique owner. Pending failed preflight jobs have single-job turns in oldest-update order. Fresh work retains normal batch sizes.
- The resolver follows both previous and current groups. It stops at 5,000 members or eight expansion passes. Every job must match its immutable field change, seller and active catalog grant. Every group member needs an approved live identity, public trust, current seller permission and positive unsuppressed offers. Unknown or mixed market and currency evidence stops publication.
- An authenticated multi-get supplies the expected version for each existing document. Writes use the [OpenSearch Bulk API conditional operations](https://docs.opensearch.org/latest/api-reference/document-apis/bulk/) or create-only operations. The writer checks each receipt before retiring earlier groups. A retired ID is a non-public tombstone. Missing or ambiguous inputs can never authorize a deletion.
- A repeatable-read transaction locks the scoped rows, verifies lease ownership before writes and commits membership changes and exact completion together. Lock contention, overlarge bodies, missing data and remote failures are refusal conditions. The transaction spans bounded remote calls. Measure lock waits and contention on staging before any publication rollout.

## Failure handling

A failed preflight releases its jobs to pending. An uncertain write leaves the committed processing claim with `search_publication_unconfirmed`. A concurrent worker leaves it alone. After expiry the next run stops for reconciliation. PostgreSQL cannot roll back a remote write. Do not clear the marker or retry blindly.

Stop publication, isolate the affected index from readers and inspect the affected job IDs, memberships and index generation. Compare every remote source membership to the authoritative catalog, including orphan documents and both sides of a regrouping. Resolve exclusions first. If completeness cannot be demonstrated, rebuild a separate generation from eligible data and verify it before a controller-reviewed recovery. Do not reuse this queue for the rebuild. No automatic repair or direct production write is included.

This release has no general withdrawal-only publisher. A fully revoked or missing group is held and can leave a prior version in the offline index. The reader is unsuitable for serving agents until removal propagation and live authorization are independently proven. Roll back through the agreed review process. Avoid restarting an earlier writer against held jobs.

## Offline review

Use one immutable private answer key and first-attempt observations with identical case IDs, query, market, policy, time limits and timing boundary. Keep the answer key out of requests. Mark independently verified excluded sellers using `excluded: true` on a private evaluation copy. Retain raw positions, ambiguous cards, refusals, partial flags and timeouts. The [comparison CLI](../scripts/compare-discovery-candidates.cjs) documents the JSONL format.

```sh
node scripts/compare-discovery-candidates.cjs targets.jsonl baseline.jsonl candidate.jsonl
node --test tests/compare_discovery_candidates.node.test.cjs
```

The report separates exact listing and variant hits, alternatives, wrong variants, duplicates, missing exclusion evidence and latency for all attempts. It cannot prove purchase readiness or approve a release. A result with no review flags still needs source and platform review. Do not use the pilot connector to create carts or start purchases for this comparison.

## Real-engine comparison contract

The remote reader sorts by a numeric value, then descending `updated_at` and ascending group ID. Map `updated_at` as a date with epoch milliseconds enabled. PostgreSQL driver dates serialize to UTC ISO strings with milliseconds. For documents with no date the reader uses the start of year 0001 in milliseconds, which is exactly representable in JavaScript. The default descending missing-date value observed on OpenSearch 2.19.3 rounded beyond the accepted 64-bit range on page two. Start a new cursor when changing sort, filters, matching policy or index generation.

The dependency option `requireAllProductTerms: true` is for controlled comparisons with the remote reader. Existing callers keep the original matching policy. The option cannot be selected by a query parameter. For this comparison map `title` and `facet_tokens` as text with the same analyzer, and `brand_name` as a keyword for exact filters. The publisher includes the brand in facet tokens. Match every analyzed term across title and facets, preserving market, visibility, pagination and ordering. The test excludes descriptions and editorial summaries as evidence of product identity. An extra conversational word can cause a miss. Measure recall before considering any routing change. Exact listing and variant identity still require separate evidence.

In an isolated rehearsal, delay a successful bulk response and try updating both a covered and an unrelated product from a second connection. Record lock timeouts and the publisher transaction age. Inject a second write between multi-get and bulk to verify a version conflict preserves the newer document. Withhold a successful receipt to verify the durable reconciliation barrier. Verify stale price, withdrawn consent and excluded sellers independently against current source data. An offline snapshot comparison that withholds a whole page on mismatch is useful as a test oracle. Production needs measured, bounded revalidation and independently reliable removal of withdrawn content before any buyer read path.
