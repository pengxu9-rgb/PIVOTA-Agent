-- The beauty text branch searches each field independently. The general
-- search_text document coalesces several of these, so it cannot gate this read.
-- Leave old rows nullable for a paced backfill outside the migration transaction.
ALTER TABLE external_product_seeds
  ADD COLUMN IF NOT EXISTS beauty_recall_fields_v1 text[];

CREATE OR REPLACE FUNCTION eps_beauty_recall_fields_v1(p_title text, p_domain text, doc jsonb)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY[
    lower(coalesce(p_title, '')),
    lower(coalesce(p_domain, '')),
    lower(coalesce(doc->>'brand', '')),
    lower(coalesce(doc->>'vendor', '')),
    lower(coalesce(doc->>'title', '')),
    lower(coalesce(doc->>'category', '')),
    lower(coalesce(doc->>'product_type', '')),
    lower(coalesce(doc#>>'{snapshot,brand}', '')),
    lower(coalesce(doc#>>'{snapshot,title}', '')),
    lower(coalesce(doc#>>'{snapshot,category}', '')),
    lower(coalesce(doc#>>'{derived,recall,brand_name}', '')),
    lower(coalesce(doc#>>'{derived,recall,retrieval_title}', '')),
    lower(coalesce(doc#>>'{derived,recall,retrieval_summary}', '')),
    lower(coalesce(doc#>>'{derived,recall,category}', '')),
    -- Only positions 15 and 16 require active-aware recall.
    lower(coalesce(doc#>>'{derived,recall,ingredient_tokens}', '')),
    lower(coalesce(doc#>>'{derived,recall,alias_tokens}', '')),
    -- Outside both text slices. Match SEED_OWN_BRAND_SQL precedence.
    coalesce(
      nullif(trim(doc->>'brand_name'), ''),
      nullif(trim(doc#>>'{snapshot,brand_name}'), ''),
      nullif(trim(doc#>>'{snapshot,brand}'), ''),
      nullif(trim(doc#>>'{snapshot,vendor_name}'), ''),
      nullif(trim(doc#>>'{snapshot,vendor}'), ''),
      nullif(trim(doc->>'brand'), ''),
      nullif(trim(doc->>'vendor_name'), ''),
      nullif(trim(doc->>'vendor'), ''),
      nullif(trim(doc#>>'{derived,recall,brand_name}'), ''),
      nullif(trim(doc#>>'{derived,recall,brand}'), ''),
      '')
  ];
$$;

CREATE OR REPLACE FUNCTION eps_sync_beauty_recall_fields_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  NEW.beauty_recall_fields_v1 := eps_beauty_recall_fields_v1(NEW.title, NEW.domain, NEW.seed_data);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_eps_beauty_recall_fields_v1 ON external_product_seeds;
CREATE TRIGGER trg_eps_beauty_recall_fields_v1
BEFORE INSERT OR UPDATE OF title, domain, seed_data, beauty_recall_fields_v1
ON external_product_seeds
FOR EACH ROW EXECUTE FUNCTION eps_sync_beauty_recall_fields_v1();
