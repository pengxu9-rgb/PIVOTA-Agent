-- Run via psql -X -v ON_ERROR_STOP=1 using the gateway runtime role.
-- No enrollment, admission, quota changes or catalog output.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
DO $preflight$
DECLARE
    item record;
    admission regprocedure := 'public.gateway_open_discovery_admit_v1(uuid,date,bytea[],bytea[],integer,integer,integer,integer,integer,integer)'::regprocedure;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' OR pg_is_in_recovery() THEN
        RAISE EXCEPTION 'Discovery requires a primary using read committed';
    END IF;
    IF has_function_privilege(current_user, admission, 'EXECUTE') IS NOT TRUE
       OR NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE oid = admission AND NOT prosecdef
                       AND 'search_path=pg_catalog, pg_temp' = ANY(proconfig)) THEN
        RAISE EXCEPTION 'Discovery admission function is unavailable or unsafe';
    END IF;
    FOR item IN SELECT * FROM (VALUES
        ('gateway_caller_limit_salts', ARRAY['SELECT','INSERT','DELETE']),
        ('gateway_open_discovery_calls', ARRAY['SELECT','INSERT','UPDATE','DELETE']),
        ('catalog_products', ARRAY['SELECT']), ('catalog_offers', ARRAY['SELECT']),
        ('catalog_skus', ARRAY['SELECT']), ('catalog_row_trust', ARRAY['SELECT']),
        ('pdp_identity_listing', ARRAY['SELECT']), ('pdp_identity_override', ARRAY['SELECT']),
        ('index_pipeline_state', ARRAY['SELECT']), ('catalog_merchants', ARRAY['SELECT']),
        ('merchant_stores', ARRAY['SELECT']), ('commerce_index_sources', ARRAY['SELECT']),
        ('content_canonical_election', ARRAY['SELECT']), ('catalog_source_quarantine', ARRAY['SELECT'])
    ) AS t(relation, required)
    LOOP
        IF to_regclass('public.' || item.relation) IS NULL
           OR to_regclass(item.relation) IS DISTINCT FROM to_regclass('public.' || item.relation)
           OR EXISTS (SELECT FROM unnest(item.required) AS p
                      WHERE has_table_privilege(current_user, 'public.' || item.relation, p) IS NOT TRUE) THEN
            RAISE EXCEPTION 'Missing or inaccessible discovery relation %', item.relation;
        END IF;
    END LOOP;
    -- Exercise invoker privileges in the functions and their dependencies.
    PERFORM public.seller_exclusion_for_row('probe.example', 'Probe', 'US', 'discovery-check');
    PERFORM public.seller_exclusion_for_product('probe.example', 'Probe', 'discovery-check');
    PERFORM public.seller_exclusion_for_offer('probe.example', '{}'::jsonb, 'USD', 'discovery-check', 'discovery-check');
END
$preflight$;
ROLLBACK;
