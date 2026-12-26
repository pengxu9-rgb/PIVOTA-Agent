-- All isolated URL pilot replicas share one WAL-backed ledger per database.
-- A lease lives until an explicit completion, even across process restarts.
CREATE TABLE IF NOT EXISTS public.gateway_url_pilot_reservations (
  reservation_id uuid PRIMARY KEY,
  agent_key bytea NOT NULL CHECK (octet_length(agent_key) = 32),
  admitted_at timestamptz NOT NULL,
  released_at timestamptz,
  rpm integer NOT NULL CHECK (rpm BETWEEN 1 AND 600),
  concurrency integer NOT NULL CHECK (concurrency BETWEEN 1 AND 20)
);

CREATE INDEX IF NOT EXISTS gateway_url_pilot_agent_idx
  ON public.gateway_url_pilot_reservations (agent_key, admitted_at);
CREATE INDEX IF NOT EXISTS gateway_url_pilot_finished_idx
  ON public.gateway_url_pilot_reservations (admitted_at)
  WHERE released_at IS NOT NULL;

-- Invoke as a single top-level CALL. A surrounding transaction cannot carry
-- an apparently successful reservation back to a dispatcher before commit.
-- SET LOCAL belongs inside the body since a procedure-level SET clause
-- would prohibit transaction control. No privilege elevation.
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
     -- An unlogged table may lose leases. A role-filtered view of the table
     -- could undercount a different gateway's still-running work.
     OR (SELECT relkind = 'r' AND relpersistence = 'p' AND NOT relrowsecurity
           FROM pg_class WHERE oid = 'public.gateway_url_pilot_reservations'::regclass) IS NOT TRUE
     OR p_id IS NULL OR octet_length(p_key) IS DISTINCT FROM 32
     OR (p_action IN ('reserve', 'release') AND p_rpm BETWEEN 1 AND 600
         AND p_concurrency BETWEEN 1 AND 20) IS NOT TRUE
  THEN RAISE EXCEPTION 'invalid URL pilot reservation configuration'; END IF;

  -- A hash collision only serializes unrelated calls. Count by full key.
  -- The next statement sees a fresh snapshot AFTER acquiring this lock.
  PERFORM pg_advisory_xact_lock(72403167, hashtext(encode(p_key, 'hex')));
  t := clock_timestamp();
  cutoff := t - interval '60 seconds';
  IF p_action = 'release' THEN
    UPDATE public.gateway_url_pilot_reservations
       SET released_at = t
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
      -- Include retired registrations in cleanup, never unconfirmed work.
      DELETE FROM public.gateway_url_pilot_reservations
       WHERE reservation_id IN (
         SELECT reservation_id FROM public.gateway_url_pilot_reservations
          WHERE released_at IS NOT NULL AND admitted_at <= cutoff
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
