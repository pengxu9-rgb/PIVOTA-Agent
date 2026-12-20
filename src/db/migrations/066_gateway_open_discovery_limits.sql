-- Exact admission for the separately enabled open discovery endpoint. Only
-- accepted calls write rows. A finished call still consumes its minute budget.
-- Regular WAL-backed rows survive restarts and failover. Keys are daily HMACs.
CREATE TABLE IF NOT EXISTS public.gateway_open_discovery_calls (
  lease_id uuid PRIMARY KEY,
  admitted_at timestamptz NOT NULL,
  caller_key bytea NOT NULL CHECK (octet_length(caller_key) = 32),
  client_key bytea CHECK (octet_length(client_key) = 32),
  running boolean NOT NULL DEFAULT true
);

-- The entire ledger is bounded by the fleet minute budget plus outstanding
-- leases. Scan once under a short lock, never one round trip per quota.
-- A CTE that takes the lock and checks the counts in the SAME statement would
-- retain the pre-lock snapshot. VOLATILE + READ COMMITTED gives the count a
-- fresh snapshot after the preceding transaction has committed.
CREATE OR REPLACE FUNCTION public.gateway_open_discovery_admit_v1(
  p_lease uuid, p_day date, p_caller bytea[], p_client bytea[],
  p_global_rpm integer, p_global_slots integer,
  p_tier_rpm integer, p_tier_slots integer,
  p_caller_rpm integer, p_caller_slots integer
) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp SET lock_timeout = '40ms' AS $$
DECLARE
  t timestamptz;
  cutoff timestamptz;
  expiry timestamptz;
  decision text;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed'
     OR p_lease IS NULL OR p_day IS NULL
     OR cardinality(p_caller) IS DISTINCT FROM 2 OR array_position(p_caller, NULL) IS NOT NULL
     OR (p_client IS NOT NULL AND
         (cardinality(p_client) <> 2 OR array_position(p_client, NULL) IS NOT NULL))
     OR (p_global_rpm BETWEEN 1 AND 600 AND p_global_slots BETWEEN 1 AND 20
         AND p_tier_rpm BETWEEN 1 AND 300 AND p_tier_slots BETWEEN 1 AND 10
         AND p_caller_rpm BETWEEN 1 AND CASE WHEN p_client IS NULL THEN 20 ELSE 60 END
         AND p_caller_slots BETWEEN 1 AND 3) IS NOT TRUE
  THEN RETURN 'configuration'; END IF;

  PERFORM pg_advisory_xact_lock(72403119, 66);
  t := clock_timestamp();
  IF p_day <> (t AT TIME ZONE 'UTC')::date THEN RETURN 'clock'; END IF;
  cutoff := t - interval '1 minute';
  expiry := t - interval '5 minutes';

  SELECT CASE
    WHEN count(*) FILTER (WHERE same_caller AND running_now) >= p_caller_slots THEN 'caller_concurrency'
    WHEN count(*) FILTER (WHERE same_caller AND recent) >= p_caller_rpm THEN 'caller_rate'
    WHEN count(*) FILTER (WHERE same_tier AND running_now) >= p_tier_slots THEN 'tier_concurrency'
    WHEN count(*) FILTER (WHERE same_tier AND recent) >= p_tier_rpm THEN 'tier_rate'
    WHEN count(*) FILTER (WHERE running_now) >= p_global_slots THEN 'global_concurrency'
    WHEN count(*) FILTER (WHERE recent) >= p_global_rpm THEN 'global_rate'
    ELSE 'admitted'
  END INTO decision FROM (
    SELECT admitted_at > cutoff AS recent, running AND admitted_at > expiry AS running_now,
           caller_key = ANY(p_caller) AS same_caller,
           CASE WHEN p_client IS NULL THEN client_key IS NULL ELSE client_key = ANY(p_client) END AS same_tier
      FROM public.gateway_open_discovery_calls
  ) AS calls;

  IF decision = 'admitted' THEN
    DELETE FROM public.gateway_open_discovery_calls
     WHERE admitted_at <= cutoff AND (NOT running OR admitted_at <= expiry);
    INSERT INTO public.gateway_open_discovery_calls (lease_id, admitted_at, caller_key, client_key)
      VALUES (p_lease, t, p_caller[1], p_client[1]);
  END IF;
  RETURN decision;
END;
$$;

-- A different service role needs explicit grants during the approved DDL
-- window. Never infer the role from application or client-provided settings.
REVOKE EXECUTE ON FUNCTION public.gateway_open_discovery_admit_v1(
  uuid,date,bytea[],bytea[],integer,integer,integer,integer,integer,integer
) FROM PUBLIC;
