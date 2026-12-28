# Beauty seed text reads

`FPM_BEAUTY_SEED_SINGLE_READ=1` opts the generic beauty seed text query into a single JSONB read per candidate. The default is off. This applies to the text branch of `queryBeautyExternalSeedRowsFast`. The category and brand-category branches keep their own SQL.

PostgreSQL can decompress a large out-of-line `seed_data` value for each expression that references it. A lateral subquery evaluates the JSON path root once and `OFFSET 0` prevents the optimizer from flattening it. The filter applies each original field to the array of bound patterns using `LIKE ANY`. The response still projects the original column. The expressions stay separate because concatenation or a coalesced search document could change membership. No migration, new index, longer statement limit, fallback route or extra query is required.

This switch is independent of `CANONICAL_CATALOG_STORED_NAME_NORM`. That existing switch changes the canonical product read and has its own migration, verified backfill and fold equivalence prerequisites. Check both legs independently. A completed canonical lookup can still return a degraded page when a seed tool scope times out.

Compare identical market, brand, stock and price constraints with the switch off and on. Check page IDs, order, timeouts by tool scope, total response time and `primary_recall_degraded`. Unset the flag to restore the original SQL. The contract tests cover parameters, search fields, call count and ordering in both serial and parallel mode.

Run `npx jest --runInBand --runTestsByPath tests/beauty_seed_primary_query_contract.test.js tests/beauty_external_seed_mainline_relevance.test.js tests/seed_search_offer_scope_stock.test.js`.
