# Beauty seed text reads

`FPM_BEAUTY_SEED_SINGLE_READ=1` opts the generic beauty seed text query into a single JSONB read per candidate. The default is off. This applies to the text branch of `queryBeautyExternalSeedRowsFast`. The category and brand-category branches keep their own SQL.

PostgreSQL can decompress a large out-of-line `seed_data` value for each expression that references it. A lateral subquery evaluates the JSON path root once and `OFFSET 0` prevents the optimizer from flattening it. The filter applies each original field to the array of bound patterns using `LIKE ANY`. The response still projects the original column. The expressions stay separate because concatenation or a coalesced search document could change membership. No migration, new index, longer statement limit, fallback route or extra query is required.

This switch is independent of `CANONICAL_CATALOG_STORED_NAME_NORM`. That existing switch changes the canonical product read and has its own migration, verified backfill and fold equivalence prerequisites. Check both legs independently. A completed canonical lookup can still return a degraded page when a seed tool scope times out.

Compare identical market, brand, stock and price constraints with the switch off and on. Check page IDs, order, timeouts by tool scope, total response time and `primary_recall_degraded`. Unset the flag to restore the original SQL. The contract tests cover parameters, search fields, call count and ordering in both serial and parallel mode.

Run `npx jest --runInBand --runTestsByPath tests/beauty_seed_primary_query_contract.test.js tests/beauty_external_seed_mainline_relevance.test.js tests/seed_search_offer_scope_stock.test.js`.

## Stored fields for broad text searches

`FPM_BEAUTY_SEED_STORED_FIELDS=1` takes precedence over the single-read switch on the generic text branch. Both switches default off. Category and brand-category queries stay unchanged. Each requested pattern must match within one field. The first fourteen fields always participate. Positions 15 and 16 carry ingredient and alias tokens only for active-aware recall. Position 17 holds the own brand for early exclusion only. The original brand check must still accept the raw record. After the maker and text checks pass, the branded query reads the source JSON once in a correlated subquery. The document supplies the same brand and offer predicates. Price and availability columns still refer to the original row. A missing projection cannot exclude a candidate. The general `search_text` document coalesces vendor, snapshot and product-type evidence and is unsuitable as a mandatory filter here.

Migration 069 adds a nullable array and a trigger on insert and on updates of the source or projected columns. It leaves existing rows untouched. A null array is computed from the same expression within the original statement. This protects membership during a backfill but still incurs JSON reads, so enable only after backfill and checks. The query uses the existing market and tool indexes. No extra supplier request, scope, retry or timeout increase is needed. The tradeoffs are extra storage and trigger work on catalog writes.

### Controller prerequisites

Keep the switch off pending review. After an independently authorized schema rollout, the trigger can populate a bounded batch under normal writer controls. Commit between batches and monitor locks, write latency and replication lag. Recheck any rows skipped due to contention.

```sql
WITH batch AS (
  SELECT id FROM external_product_seeds
  WHERE beauty_recall_fields_v1 IS NULL
  ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED
)
UPDATE external_product_seeds AS s
SET beauty_recall_fields_v1 = NULL
FROM batch WHERE batch.id = s.id;
```

Verify that the trigger is enabled, that the function returns seventeen fields, and that both counts below are zero. The comparison reads the raw documents, so run it outside the serving path. An update of the array itself is included in the trigger so a stale value cannot override the projection.

```sql
SELECT count(*) FILTER (WHERE beauty_recall_fields_v1 IS NULL) AS missing,
       count(*) FILTER (WHERE beauty_recall_fields_v1 IS DISTINCT FROM
         eps_beauty_recall_fields_v1(title, domain, seed_data)) AS mismatched
FROM external_product_seeds;
```

Compare ordered IDs and qualifying ranks on identical requests and watch each scope's 1,200 ms budget. Unset the stored-fields flag to revert the read without altering the schema. Migration 260 and its own readiness checks are separately required for stored **canonical names**.

Run `tests/integration/beauty_seed_stored_fields_postgres.test.js` under Jest with `CANONICAL_MAINLINE_TEST_DATABASE_URL` pointing at a disposable loopback database. The test uses an isolated schema in a rolled-back transaction.
