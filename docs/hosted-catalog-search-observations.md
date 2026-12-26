# Hosted catalog search observations

## Scope

Keep the existing primary list and appended Shopify suggestions. No changes to enrollment, partner settings, provider calls, timeouts, retries, or option evidence are needed. The beauty search path reuses normalized strings only within a single synchronous ranking pass for one request. Keys are the complete text being normalized. The map is discarded on exit, including on exceptions. It holds at most 1,024 entries and 2,097,152 UTF-16 units of key and value text. Inputs over 32,768 units bypass it.

## Interpreting the logs

- On an ordinary hosted Shopify serve event, `primary_ready_ms` runs from catalog plan start until the primary result is ready. `extra_wait_ms` covers joining the concurrent catalog lookup. `projection_ms` covers checking and projecting the returned rows. Provider `latency_ms` overlaps the primary work. Adding the two overstates elapsed time.
- `incomplete_responses` remains the binary evidence flag. On a normal search projection, `incomplete_causes` counts missing or invalid data, repeated product identities, pagination, count mismatches, limits, validation failures, partial evidence and discarded rows. Each field saturates at 5,000. A single product can contribute several causes. `dropped_variants` counts the actual number filtered during option normalization. Losing a whole product before that step counts as a dropped product only. Pagination can leave every displayed listing intact. Absent counters on a failed call do not establish completeness.
- On the internal invoke completion, `fpm_beauty_processing` subdivides the existing beauty stage into preparation, overlapping reads, mapping, merging, quality, scoring, display, page assembly and live price work. Counts and elapsed milliseconds accumulate over attempts, each capped at 60,000. Compare `candidates`, `seed_scopes`, `seed_timeouts`, `seed_acquire_timeouts`, `seed_query_timeouts` and `seed_cancellations` with `fpm_parallel_reads`. A partial read can still fill a page. The read measurements overlap, and these fields should not be added to the existing stage total.

## Offline comparison and rollout

`SHOPIFY_GLOBAL_CATALOG_HOSTED_RELEVANCE_SHADOW=1` enables a local comparison for eligible hosted searches only. It defaults off. The comparison skips deferred deduplication, pinned options and inputs beyond its work limits. It considers promoting one fully supported title and withholding listings missing evidence for a distinctive model. Even when enabled it cannot replace, filter or reorder the served list. No additional network request is made.

Inspect `relevance_shadow_ms` and `relevance_shadow` on eligible events. `would_withhold` counts excluded listings, `top_changed` includes an empty alternative, and `entering_top_three` counts new members of the first three. A skipped or unavailable comparison carries no grade. No search text, identifiers, titles, URLs or prices are added to diagnostics.

Run `node --test tests/hosted_catalog_relevance.node.test.cjs tests/shopify_global_catalog_completeness.node.test.cjs tests/beauty_primary_processing.node.test.cjs` for focused tests and `node tests/_manual/bench_beauty_processing.cjs` for paired synthetic timings. Check output parity before interpreting time differences.

Keep the comparison observational. Short codes, separators, translated attributes, ambiguous units and regional model suffixes remain difficult. Title evidence alone cannot establish stock, fit or an exact option. Before proposing a serving change, measure top-three gains and regressions on new independently graded queries, including accessories and legitimate alternate spellings. Verify exact-option protection, error behavior and real partner delivery separately.
