-- Additive crash-recovery and audit metadata for isolated URL pilot reservations.
-- Preserves migration 067 untouched while upgrading gateway_url_pilot_reserve_v1's
-- finished-row cleanup predicate so mixed v1/v2 fleets (and replicas with
-- MCP_URL_PILOT_READ_LEASE_TTL_SECONDS unset) also retain recovered/expired audit
-- rows for the full 24-hour window, and legacy/unknown/write leases never auto-expire.
ALTER TABLE public.gateway_url_pilot_reservations
  ADD COLUMN IF NOT EXISTS operation_kind text NOT NULL DEFAULT 'unknown'
    CHECK (operation_kind IN ('read_only', 'write', 'unknown'));

ALTER TABLE public.gateway_url_pilot_reservations
  ADD COLUMN IF NOT EXISTS released_reason text
    CHECK (released_reason IS NULL OR released_reason IN ('completed', 'operator_recovered', 'read_ttl_expired'));

CREATE INDEX IF NOT EXISTS gateway_url_pilot_open_idx
  ON public.gateway_url_pilot_reservations (admitted_at)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS gateway_url_pilot_audit_idx
  ON public.gateway_url_pilot_reservations (released_at)
  WHERE released_reason IN ('read_ttl_expired', 'operator_recovered');

-- Preserve exact v1 signature, security model and admission/release behavior while
-- honoring the 24-hour audit retention window on rows recovered or expired via v2.
CREATE OR REPLACE PROCEDURE public.gateway_url_pilot_reserve_v1(
  p_action text, p_id uuid, p_key bytea, p_rpm integer, p_concurrency integer,
  OUT decision text, OUT receipt uuid
) LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  t timestamptz;
  cutoff timestamptz;
BEGIN
  SET LOCAL search_path TO pg_catalog, pg_temp;
  SET LOCAL lock_timeout = '100ms';
  SET LOCAL synchronous_commit = on;

  IF current_setting('transaction_isolation') <> 'read committed'
     OR current_setting('transaction_read_only') <> 'off'
     OR (SELECT relkind = 'r' AND relpersistence = 'p' AND NOT relrowsecurity
           FROM pg_class WHERE oid = 'public.gateway_url_pilot_reservations'::regclass) IS NOT TRUE
     OR p_id IS NULL OR octet_length(p_key) IS DISTINCT FROM 32
     OR (p_action IN ('reserve', 'release') AND p_rpm BETWEEN 1 AND 600
         AND p_concurrency BETWEEN 1 AND 20) IS NOT TRUE
  THEN RAISE EXCEPTION 'invalid URL pilot reservation configuration'; END IF;

  PERFORM pg_advisory_xact_lock(72403167, hashtext(encode(p_key, 'hex')));
  t := clock_timestamp();
  cutoff := t - interval '60 seconds';
  IF p_action = 'release' THEN
    UPDATE public.gateway_url_pilot_reservations
       SET released_at = t,
           released_reason = 'completed'
     WHERE reservation_id = p_id AND agent_key = p_key AND released_at IS NULL
       AND rpm = p_rpm AND concurrency = p_concurrency;
    decision := CASE WHEN FOUND THEN 'released' ELSE 'unconfirmed' END;
  ELSE
    SELECT CASE
      WHEN bool_or(rpm <> p_rpm OR concurrency <> p_concurrency) THEN 'limits_changed'
      WHEN count(*) FILTER (WHERE released_at IS NULL) >= p_concurrency THEN 'concurrency'
      WHEN count(*) FILTER (WHERE admitted_at > cutoff) >= p_rpm THEN 'rate'
      ELSE 'admitted'
    END INTO decision
      FROM public.gateway_url_pilot_reservations
     WHERE agent_key = p_key AND (admitted_at > cutoff OR released_at IS NULL);

    IF decision = 'admitted' THEN
      -- Retain v2 recovery/expiry audit rows for 24 hours even when v1 performs cleanup.
      DELETE FROM public.gateway_url_pilot_reservations
       WHERE reservation_id IN (
         SELECT reservation_id FROM public.gateway_url_pilot_reservations
          WHERE released_at IS NOT NULL
            AND admitted_at <= cutoff
            AND (released_reason IS NULL
                 OR released_reason = 'completed'
                 OR released_at <= t - interval '24 hours')
          ORDER BY admitted_at LIMIT 32 FOR UPDATE SKIP LOCKED
       );
      INSERT INTO public.gateway_url_pilot_reservations
        (reservation_id, agent_key, admitted_at, rpm, concurrency)
      VALUES (p_id, p_key, t, p_rpm, p_concurrency);
    END IF;
  END IF;
  COMMIT;
  receipt := p_id;
END;
$$;

REVOKE EXECUTE ON PROCEDURE public.gateway_url_pilot_reserve_v1(
  text,uuid,bytea,integer,integer
) FROM PUBLIC;

-- Invoke as a single top-level CALL. Read-only expiry is strictly opt-in
-- (p_read_ttl_seconds BETWEEN 600 AND 86400, at least 2x the gateway's 300 s
-- Cloud Run HTTP request timeout) and applies ONLY to operation_kind = 'read_only'.
-- Rows with operation_kind 'write' or 'unknown' (including all v1/067 rows) can
-- only be completed explicitly or via operator_release bound to the exact
-- (reservation_id, agent_key, rpm, concurrency). No privilege elevation.
CREATE OR REPLACE PROCEDURE public.gateway_url_pilot_reserve_v2(
  p_action text, p_id uuid, p_key bytea, p_rpm integer, p_concurrency integer,
  p_operation_kind text, p_read_ttl_seconds integer,
  OUT decision text, OUT receipt uuid, OUT expired_ids uuid[]
) LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  t timestamptz;
  cutoff timestamptz;
  read_cutoff timestamptz;
BEGIN
  SET LOCAL search_path TO pg_catalog, pg_temp;
  SET LOCAL lock_timeout = '100ms';
  SET LOCAL synchronous_commit = on;

  IF current_setting('transaction_isolation') <> 'read committed'
     OR current_setting('transaction_read_only') <> 'off'
     OR (SELECT relkind = 'r' AND relpersistence = 'p' AND NOT relrowsecurity
           FROM pg_class WHERE oid = 'public.gateway_url_pilot_reservations'::regclass) IS NOT TRUE
     OR p_id IS NULL
     OR octet_length(p_key) IS DISTINCT FROM 32
     OR p_action IS NULL
     OR p_action NOT IN ('reserve', 'release', 'operator_release', 'sweep_read_expired')
     OR (p_action IN ('reserve', 'release', 'operator_release')
         AND (p_rpm BETWEEN 1 AND 600 AND p_concurrency BETWEEN 1 AND 20) IS NOT TRUE)
     OR (p_action = 'reserve'
         AND (p_operation_kind IN ('read_only', 'write', 'unknown')) IS NOT TRUE)
     OR (p_action = 'reserve'
         AND p_read_ttl_seconds IS NOT NULL
         AND (p_read_ttl_seconds BETWEEN 600 AND 86400) IS NOT TRUE)
     OR (p_action IN ('release', 'operator_release')
         AND (p_operation_kind IS NOT NULL OR p_read_ttl_seconds IS NOT NULL))
     OR (p_action = 'sweep_read_expired'
         AND (p_rpm IS NOT NULL OR p_concurrency IS NOT NULL OR p_operation_kind IS NOT NULL
              OR (p_read_ttl_seconds BETWEEN 600 AND 86400) IS NOT TRUE))
  THEN RAISE EXCEPTION 'invalid URL pilot reservation configuration'; END IF;

  -- Share the v1 advisory lock space so v1 and v2 serialize per agent.
  PERFORM pg_advisory_xact_lock(72403167, hashtext(encode(p_key, 'hex')));
  t := clock_timestamp();
  cutoff := t - interval '60 seconds';
  expired_ids := ARRAY[]::uuid[];

  IF p_action = 'release' THEN
    UPDATE public.gateway_url_pilot_reservations
       SET released_at = t,
           released_reason = 'completed'
     WHERE reservation_id = p_id AND agent_key = p_key AND released_at IS NULL
       AND rpm = p_rpm AND concurrency = p_concurrency;
    decision := CASE WHEN FOUND THEN 'released' ELSE 'unconfirmed' END;
  ELSIF p_action = 'operator_release' THEN
    UPDATE public.gateway_url_pilot_reservations
       SET released_at = t,
           released_reason = 'operator_recovered'
     WHERE reservation_id = p_id AND agent_key = p_key AND released_at IS NULL
       AND rpm = p_rpm AND concurrency = p_concurrency;
    decision := CASE WHEN FOUND THEN 'released' ELSE 'unconfirmed' END;
  ELSIF p_action = 'sweep_read_expired' THEN
    read_cutoff := t - make_interval(secs => p_read_ttl_seconds);
    WITH expired AS (
      UPDATE public.gateway_url_pilot_reservations
         SET released_at = t,
             released_reason = 'read_ttl_expired'
       WHERE agent_key = p_key
         AND released_at IS NULL
         AND operation_kind = 'read_only'
         AND admitted_at <= read_cutoff
       RETURNING reservation_id
    )
    SELECT COALESCE(array_agg(reservation_id ORDER BY reservation_id), ARRAY[]::uuid[])
      INTO expired_ids
      FROM expired;
    decision := CASE WHEN cardinality(expired_ids) > 0 THEN 'swept' ELSE 'none' END;
  ELSE
    -- Fail closed on cap mismatches before expiring anything.
    IF EXISTS (
      SELECT 1 FROM public.gateway_url_pilot_reservations
       WHERE agent_key = p_key
         AND (admitted_at > cutoff OR released_at IS NULL)
         AND (rpm <> p_rpm OR concurrency <> p_concurrency)
    ) THEN
      decision := 'limits_changed';
    ELSE
      IF p_read_ttl_seconds IS NOT NULL THEN
        read_cutoff := t - make_interval(secs => p_read_ttl_seconds);
        WITH expired AS (
          UPDATE public.gateway_url_pilot_reservations
             SET released_at = t,
                 released_reason = 'read_ttl_expired'
           WHERE agent_key = p_key
             AND released_at IS NULL
             AND operation_kind = 'read_only'
             AND admitted_at <= read_cutoff
           RETURNING reservation_id
        )
        SELECT COALESCE(array_agg(reservation_id ORDER BY reservation_id), ARRAY[]::uuid[])
          INTO expired_ids
          FROM expired;
      END IF;

      SELECT CASE
        WHEN count(*) FILTER (WHERE released_at IS NULL) >= p_concurrency THEN 'concurrency'
        WHEN count(*) FILTER (WHERE admitted_at > cutoff) >= p_rpm THEN 'rate'
        ELSE 'admitted'
      END INTO decision
        FROM public.gateway_url_pilot_reservations
       WHERE agent_key = p_key AND (admitted_at > cutoff OR released_at IS NULL);

      IF decision = 'admitted' THEN
        -- Retain recovery/expiry audit rows for 24 hours before eligible cleanup.
        DELETE FROM public.gateway_url_pilot_reservations
         WHERE reservation_id IN (
           SELECT reservation_id FROM public.gateway_url_pilot_reservations
            WHERE released_at IS NOT NULL
              AND admitted_at <= cutoff
              AND (released_reason IS NULL
                   OR released_reason = 'completed'
                   OR released_at <= t - interval '24 hours')
            ORDER BY admitted_at LIMIT 32 FOR UPDATE SKIP LOCKED
         );
        INSERT INTO public.gateway_url_pilot_reservations
          (reservation_id, agent_key, admitted_at, rpm, concurrency, operation_kind)
        VALUES (p_id, p_key, t, p_rpm, p_concurrency, p_operation_kind);
      END IF;
    END IF;
  END IF;
  COMMIT;
  receipt := p_id;
END;
$$;

REVOKE EXECUTE ON PROCEDURE public.gateway_url_pilot_reserve_v2(
  text,uuid,bytea,integer,integer,text,integer
) FROM PUBLIC;
