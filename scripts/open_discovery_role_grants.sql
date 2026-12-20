-- Optional only when the owner and runtime roles differ. The controller
-- supplies the exact role via psql -v discovery_role=... in an approved DDL
-- window. Do not grant any catalog source or seller-policy privileges here.
BEGIN;
SET LOCAL lock_timeout = '3s';
GRANT SELECT, INSERT, DELETE ON public.gateway_caller_limit_salts TO :"discovery_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.gateway_open_discovery_calls TO :"discovery_role";
GRANT EXECUTE ON FUNCTION public.gateway_open_discovery_admit_v1(
    uuid,date,bytea[],bytea[],integer,integer,integer,integer,integer,integer
) TO :"discovery_role";
COMMIT;
