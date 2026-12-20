#!/usr/bin/env node
'use strict';

/*
 * Commerce Index v2 -> Catalog Serving/OpenSearch bridge.
 *
 * The serving index aggregates offers and variants by sellable-item group, so
 * this worker expands a changed product to every member of its existing group
 * before rebuilding its document.  It never acknowledges a queue row when
 * OpenSearch is disabled or the exact scoped rebuild fails.
 */

const { isDeepStrictEqual } = require('node:util');
const { randomUUID } = require('node:crypto');
const { publishDocuments } = require('../src/services/searchPublication');
const { closePool, query, withClient, markClientForDestroy } = require('../src/db');
const {
  buildStrictPublicationDocs,
  getCatalogServingIndexConfig,
} = require('../src/services/catalogServingIndex');

const APPLY_ENV = 'COMMERCE_INDEX_SEARCH_PUBLICATION_APPLY';

// CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED, parsed exactly as src/services/catalogServingIndex.js does.
function noDefaultMarketEnabled() {
  return String(process.env.CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED || '').trim().toLowerCase() === 'true';
}

function enabled(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function argValue(argv, name, fallback = '') {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : null;
  return value && !value.startsWith('--') ? value : fallback;
}

function numberArg(value, fallback, { min = 1, max = 1000 } = {}) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.trunc(parsed))) : fallback;
}

function exactKey(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asNumber(value) {
  if (value == null || typeof value === 'boolean' || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildOffer(row, strict = false) {
  const payload = asObject(row.offer_payload);
  return {
    ...(strict ? { market: payload.market } : payload),
    offer_id: String(row.offer_id || payload.offer_id || ''),
    id: String(row.offer_id || payload.id || ''),
    sku_id: String(row.sku_key || payload.sku_id || ''),
    availability: row.availability || (strict ? 'unknown' : payload.availability || 'unknown'),
    inventory_quantity: row.inventory_quantity ?? (strict ? null : payload.inventory_quantity ?? null),
    currency: strict ? row.currency : row.currency || payload.currency || null,
    list_price: asNumber(row.list_price) ?? payload.list_price ?? null,
    price: strict
      ? asNumber(row.merchant_effective_price ?? row.list_price)
      : asNumber(row.merchant_effective_price) ?? payload.price ?? asNumber(row.list_price) ?? null,
    merchant_effective_price: asNumber(row.merchant_effective_price) ?? payload.merchant_effective_price ?? null,
    offer_mode: row.offer_mode || payload.offer_mode || 'merchant_checkout',
    // Strict publication also requires the column to detect conflicts with the payload.
    ...((strict || noDefaultMarketEnabled()) && row.column_market !== undefined ? { column_market: row.column_market } : {}),
  };
}

function buildSourceRows(rows = [], strict = false) {
  return (rows || []).map((row) => {
    const payload = asObject(row.product_payload);
    const offers = Array.isArray(row.offers) ? row.offers.map(offer => buildOffer(offer, strict)) : [];
    const product = {
      ...(strict ? {
        market: payload.market, region: payload.region, locale_market: payload.locale_market,
        external_seed: { market: payload.external_seed?.market },
      } : payload),
      merchant_id: row.merchant_id,
      product_id: row.source_product_id,
      id: row.source_product_id,
      platform_product_id: row.source_product_id,
      title: row.title || payload.title || payload.name || '',
      description: row.description || payload.description || null,
      brand: row.brand || payload.brand || payload.vendor || null,
      product_type: row.product_type || payload.product_type || null,
      category: row.category || payload.category || null,
      canonical_url: row.canonical_url || payload.canonical_url || payload.url || null,
      image_url: row.image_url || payload.image_url || null,
      offers,
      updated_at: row.updated_at || payload.updated_at || null,
    };
    return {
      merchant_id: row.merchant_id,
      product_id: row.source_product_id,
      source_kind: 'internal',
      product,
      source_meta: {
        product_key: row.product_key,
        content_key: row.content_key || null,
        public_sig_id: row.pivota_signature_id || null,
        pivota_signature_id: row.pivota_signature_id || null,
        updated_at: row.updated_at || null,
      },
    };
  }).filter((row) => row.merchant_id && row.product_id);
}

async function claimBatch({ workerId, limit }, run = query) {
  const result = await run(
    `
      WITH oldest AS (
        SELECT attempts > 0 AS retry
        FROM commerce_index_publication_jobs
        WHERE target = 'search_index' AND status = 'pending'
        ORDER BY updated_at, job_id LIMIT 1
      )
      UPDATE commerce_index_publication_jobs
      SET status = 'processing', claimed_by = $1, claimed_at = NOW(),
          error_message = 'search_publication_unconfirmed',
          -- Search has a 15-minute Cloud Run timeout. The extra headroom keeps
          -- overlapping 5-minute scheduler ticks from duplicating a slow bulk
          -- index publication after its worker has already claimed the batch.
          lease_until = NOW() + INTERVAL '30 minutes', attempts = attempts + 1,
          updated_at = NOW()
      WHERE job_id IN (
        SELECT job_id FROM commerce_index_publication_jobs
        WHERE target = 'search_index'
          AND status = 'pending'
          AND (attempts > 0) = (SELECT retry FROM oldest)
        ORDER BY updated_at, job_id
        LIMIT CASE WHEN (SELECT retry FROM oldest) THEN 1 ELSE $2::integer END
        FOR UPDATE SKIP LOCKED
      )
      RETURNING job_id, change_id, merchant_id, scope_json
    `,
    [workerId, limit],
  );
  return result.rows || [];
}

const MAX_LISTINGS = 5000;
const sourcePolicy = `src.integration_layer = 'catalog' AND src.status = 'active'
  AND NULLIF(btrim(src.consent_ref), '') IS NOT NULL
  AND src.capabilities_json->'catalog_pull' = 'true'::jsonb
  AND src.provider = replace(lower(btrim(cp.platform)), '-', '_')`;

function requireExact(actual, expected, what) {
  const wanted = new Set(expected);
  if (!wanted.size || wanted.size !== expected.length || actual.length !== expected.length
      || actual.some(id => !id || !wanted.delete(id))) {
    throw new Error(`Search publication incomplete: ${what}`);
  }
}

async function verifyClaim({ jobIds, workerId, jobs }, run, finish = false) {
  // NOW() is the start of the transaction. Lease validity needs the wall clock.
  const filter = `target = 'search_index' AND job_id = ANY($1::text[]) AND status = 'processing'
    AND claimed_by = $2 AND error_message = 'search_publication_unconfirmed' AND lease_until > clock_timestamp()`;
  const sql = finish ? `UPDATE commerce_index_publication_jobs
    SET status = 'completed', error_message = NULL, published_at = clock_timestamp(),
        claimed_by = NULL, claimed_at = NULL, lease_until = NULL, updated_at = clock_timestamp()
    WHERE ${filter} RETURNING job_id, change_id, merchant_id, scope_json` :
    `SELECT job_id, change_id, merchant_id, scope_json FROM commerce_index_publication_jobs WHERE ${filter} FOR UPDATE`;
  const result = await run(sql, [jobIds, workerId]);
  requireExact(result.rows.map(row => row.job_id), jobIds, 'lost or expired claim');
  if (jobs) {
    const claimed = new Map(jobs.map(job => [job.job_id, job]));
    if (result.rows.some(row => !isDeepStrictEqual(row, claimed.get(row.job_id)))) {
      throw new Error('Search publication claim scope changed');
    }
  }
}

async function resolveScopedProductKeys(jobs, run = query) {
  const jobIds = jobs.map(job => job.job_id);
  // Bind each job to its original immutable field change and its current
  // consented catalog source. A resolved sibling cannot cover a failed job.
  const result = await run(`
    SELECT j.job_id, cp.product_key
    FROM commerce_index_publication_jobs j
    JOIN commerce_index_field_changes c ON c.change_id = j.change_id AND c.merchant_id = j.merchant_id
      AND c.entity_type = j.scope_json->>'entity_type' AND c.entity_id = j.scope_json->>'entity_id'
      AND c.field_path = j.scope_json->>'field_path' AND c.source_system = j.scope_json->>'source_system'
      AND c.review_required IS FALSE
    LEFT JOIN catalog_offers o ON c.entity_type = 'offer' AND o.offer_id = c.entity_id AND o.merchant_id = j.merchant_id
    LEFT JOIN catalog_skus s ON c.entity_type = 'sku' AND s.sku_key = c.entity_id AND s.merchant_id = j.merchant_id AND s.suppressed_at IS NULL
    JOIN catalog_products cp ON cp.merchant_id = j.merchant_id
      AND cp.product_key = CASE c.entity_type WHEN 'product' THEN c.entity_id WHEN 'offer' THEN o.product_key
                                              WHEN 'sku' THEN s.product_key END
    JOIN commerce_index_sources src ON src.source_id = c.source_id AND src.merchant_id = cp.merchant_id
    WHERE j.job_id = ANY($1::text[]) AND cp.suppressed_at IS NULL AND ${sourcePolicy}
    FOR SHARE OF cp, src, c`, [jobIds]);
  requireExact(result.rows.map(row => row.job_id), jobIds, 'unresolved or unauthorized job');
  if (result.rows.some(row => !exactKey(row.product_key))) throw new Error('Missing canonical product');
  return [...new Set(result.rows.map(row => row.product_key))];
}

// A split or merge can affect both the old and the new groups. Follow both
// sets to closure, refusing an oversized or unresolved component as a unit.
async function resolvePublishedMembershipRepair(initialKeys, run = query) {
  const keys = new Set(initialKeys);
  const prior = new Set();
  for (let depth = 0; depth < 8; depth++) {
    const { rows } = await run(`
      WITH changed AS (
        SELECT cp.merchant_id || ':' || cp.source_product_id AS ref, pil.sellable_item_group_id AS gid
        FROM catalog_products cp JOIN pdp_identity_listing pil
          ON pil.source_listing_ref = cp.merchant_id || ':' || cp.source_product_id
        WHERE cp.product_key = ANY($1::text[])
      ), affected_refs AS (
        SELECT pil.source_listing_ref AS ref
          FROM pdp_identity_listing pil WHERE pil.sellable_item_group_id IN (SELECT gid FROM changed)
        UNION
        SELECT m.source_ref FROM commerce_index_search_memberships m
          WHERE m.document_id IN (SELECT document_id FROM commerce_index_search_memberships
                                   WHERE source_ref IN (SELECT ref FROM changed))
      )
      SELECT a.ref, cp.product_key, m.document_id
        FROM affected_refs a
        LEFT JOIN catalog_products cp ON cp.merchant_id = split_part(a.ref, ':', 1)
         AND cp.source_product_id = substr(a.ref, strpos(a.ref, ':') + 1)
        LEFT JOIN commerce_index_search_memberships m ON m.source_ref = a.ref
      LIMIT 5001`, [[...keys]]);
    const before = keys.size;
    if (!rows.length || rows.length > MAX_LISTINGS || new Set(rows.map(row => row.ref)).size !== rows.length) {
      throw new Error('Unresolved or oversized publication group');
    }
    for (const row of rows) {
      if (!exactKey(row.product_key)) throw new Error('Unresolved prior membership');
      keys.add(row.product_key);
      if (row.document_id != null) {
        if (!exactKey(row.document_id) || !/^sellable:\S/.test(row.document_id)) throw new Error('Invalid prior group');
        prior.add(row.document_id);
      }
    }
    if (before === keys.size) {
      requireExact(rows.map(row => row.product_key), [...keys], 'incomplete publication group');
      const priorMemberships = rows.map(row => [row.ref, row.document_id ?? null])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return { productKeys: [...keys], priorDocumentIds: [...prior], priorMemberships };
    }
    if (keys.size > MAX_LISTINGS) break;
  }
  throw new Error('Publication group expansion exceeded its bounds');
}

async function resolveGroupProductRows(productKeys, run = query, strict = false) {
  const result = await run(`
    SELECT cp.product_key, cp.merchant_id, cp.platform, cp.source_product_id,
           cp.title, cp.description, cp.brand, cp.product_type, cp.category,
           cp.canonical_url, cp.image_url, cp.product_payload, cp.content_key,
           cp.pivota_signature_id, cp.updated_at, pil.source_listing_ref, src.source_id AS authority_source_id,
           src.consent_ref AS authority_consent_ref,
           COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'offer_id', co.offer_id, 'sku_key', co.sku_key, 'offer_mode', co.offer_mode,
                 'availability', co.availability, 'inventory_quantity', co.inventory_quantity,
                 'currency', co.currency, 'list_price', co.list_price,
                 'merchant_effective_price', co.merchant_effective_price,
                 'offer_payload', co.offer_payload${strict || noDefaultMarketEnabled() ? ", 'column_market', co.market" : ''}
               ) ORDER BY co.offer_id
             ) FROM (
               SELECT o.* FROM catalog_offers o
               JOIN catalog_skus sk ON sk.sku_key = o.sku_key AND sk.product_key = o.product_key
                 AND sk.merchant_id = o.merchant_id AND sk.suppressed_at IS NULL
               WHERE o.product_key = cp.product_key AND o.merchant_id = cp.merchant_id
                 AND o.excluded_by_admission_id IS NULL
                 AND public.seller_exclusion_for_offer(o.source_domain, o.offer_payload, o.currency, o.product_key, o.merchant_id) IS NULL
                 AND public.seller_exclusion_for_row(cp.source_domain, cp.brand, o.market, o.merchant_id) IS NULL
                 AND o.suppressed_at IS NULL AND COALESCE(o.merchant_effective_price, o.list_price) > 0
               FOR SHARE OF o, sk
             ) co
           ), '[]'::jsonb) AS offers
      FROM catalog_products cp
      JOIN commerce_index_sources src ON src.merchant_id = cp.merchant_id AND ${sourcePolicy}
      JOIN catalog_row_trust crt ON crt.subject_type = 'product' AND crt.subject_key = cp.product_key
        AND crt.serving_decision = 'public'
      JOIN pdp_identity_listing pil ON pil.source_listing_ref = crt.source_listing_ref
        AND pil.source_listing_ref = cp.merchant_id || ':' || cp.source_product_id
      WHERE cp.product_key = ANY($1::text[]) AND cp.suppressed_at IS NULL
        AND cp.excluded_by_admission_id IS NULL
        AND public.seller_exclusion_for_product(cp.source_domain, cp.brand, cp.merchant_id) IS NULL
      ORDER BY cp.product_key
      FOR SHARE OF cp, src, crt, pil`, [productKeys]);
  if (strict) requireExact(result.rows.map(row => row.product_key), productKeys, 'missing group publication rights');
  return result.rows;
}

async function replacePublishedMemberships({ priorDocumentIds, memberships }, run) {
  if (priorDocumentIds.length) {
    await run('DELETE FROM commerce_index_search_memberships WHERE document_id = ANY($1::text[])', [priorDocumentIds]);
  }
  const refs = memberships.flatMap(entry => entry.source_refs);
  const docIds = memberships.flatMap(entry => entry.source_refs.map(() => entry.doc_id));
  const { rows } = await run(`
    INSERT INTO commerce_index_search_memberships (source_ref, document_id, updated_at)
    SELECT source_ref, document_id, clock_timestamp()
    FROM UNNEST($1::text[], $2::text[]) AS t(source_ref, document_id)
    RETURNING source_ref, document_id`, [refs, docIds]);
  requireExact(rows.map(row => row.source_ref), refs, 'membership write');
  const expected = new Map(refs.map((ref, i) => [ref, docIds[i]]));
  if (rows.some(row => row.document_id !== expected.get(row.source_ref))) throw new Error('Incorrect group assignment');
}

// A client crash after a remote write must survive the SQL rollback. Commit
// a claim first. A later drain cannot guess which documents reached the
// remote index, even if a source has since moved to a different group.
async function claimExclusive(workerId, limit, run) {
  const lock = await run("SELECT pg_try_advisory_xact_lock(hashtextextended('pivota:catalog-search-drain', 0)) AS acquired");
  if (lock.rows[0]?.acquired !== true) return null;
  const prior = await run(`
    SELECT lease_until > clock_timestamp() AS active
    FROM commerce_index_publication_jobs WHERE target = 'search_index' AND status = 'processing'
    ORDER BY lease_until NULLS FIRST LIMIT 1`);
  if (prior.rows.length) {
    if (prior.rows[0].active) return null;
    throw new Error('Expired search publication requires reconciliation');
  }
  return claimBatch({ workerId, limit }, run);
}

// A committed processing claim is the durable fence. Every SQL phase borrows
// its own client. Neither _mget nor either _bulk can hold a transaction or slot.
async function transaction(acquire, begin, work) {
  return acquire(async client => {
    const run = client.query.bind(client);
    await run(begin);
    try {
      await run("SET LOCAL lock_timeout = '1s'");
      await run("SET LOCAL statement_timeout = '10s'");
      await run("SET LOCAL idle_in_transaction_session_timeout = '20s'");
      const result = await work(run);
      await run('COMMIT');
      return result;
    } catch (error) {
      try { await run('ROLLBACK'); } catch { markClientForDestroy(client); }
      throw error;
    }
  });
}

async function preparePlan({ jobs, claim }, run) {
  await verifyClaim(claim, run);
  const keys = await resolveScopedProductKeys(jobs, run);
  const { productKeys, priorDocumentIds, priorMemberships } = await resolvePublishedMembershipRepair(keys, run);
  const rows = await resolveGroupProductRows(productKeys, run, true);
  const sourceRefs = rows.map(row => row.source_listing_ref);
  const docs = await buildStrictPublicationDocs({
    sourceRows: buildSourceRows(rows, true), queryFn: run,
    market: noDefaultMarketEnabled() ? '*' : 'US',
  });
  const memberships = docs.map(({ doc_id, source_refs }) => ({ doc_id, source_refs }));
  requireExact(memberships.flatMap(entry => entry.source_refs), sourceRefs, 'source coverage');
  // Stable order for unordered SQL results. The strict builder consumes
  // canonical rows ordered by product key and offers ordered by offer ID.
  const sources = rows.map(row => [row.authority_source_id, row.authority_consent_ref]);
  return { productKeys: productKeys.sort(), priorDocumentIds: priorDocumentIds.sort(),
    docs, sourceRefs, sources, memberships, priorMemberships };
}

async function drain({ jobs, claim, config, acquire, httpClient, beforeWrite }) {
  const snapshot = work => transaction(acquire, 'BEGIN ISOLATION LEVEL REPEATABLE READ', work);
  const plan = await snapshot(run => preparePlan({ jobs, claim }, run));
  const confirm = async run => {
    const current = await preparePlan({ jobs, claim }, run);
    if (!isDeepStrictEqual(plan, current)) throw new Error('Search publication snapshot changed');
  };

  const receipt = await publishDocuments({
    docs: plan.docs, priorDocumentIds: plan.priorDocumentIds,
    sourceRefs: plan.sourceRefs, config, httpClient,
    verifyOwner: async () => {
      // Check every replacement and retirement after reading remote versions.
      // Releasing SQL leaves a race, so the final phase must prove the same
      // inputs again. A change after dispatch is a hold, never a blind retry.
      await snapshot(async run => { await confirm(run); await verifyClaim(claim, run); });
      beforeWrite();
    },
  });
  if (receipt.source !== 'opensearch_compatible' || receipt.indexed !== plan.docs.length) {
    throw new Error('Incomplete index receipts');
  }

  return snapshot(async run => {
    await confirm(run);
    await replacePublishedMemberships({
      priorDocumentIds: plan.priorDocumentIds, memberships: plan.memberships,
    }, run);
    await verifyClaim(claim, run, true);
    return { claimed: jobs.length, completed: jobs.length, product_keys: plan.productKeys,
      indexed: receipt.indexed, stale_documents_retired: receipt.retired };
  });
}

async function main(argv = process.argv.slice(2), { acquire = withClient, httpClient } = {}) {
  if (!enabled(process.env[APPLY_ENV])) throw new Error(`${APPLY_ENV}=true is required`);
  const config = getCatalogServingIndexConfig(process.env);
  if (!config.enabled) throw new Error('Catalog Serving/OpenSearch is not configured');
  const endpoint = new URL(config.base_url);
  if (process.env.CATALOG_SERVING_INDEX_DRAIN_ONLY !== '1' || process.env.CATALOG_SERVING_INDEX_NAME !== config.index_name
      || !/^[a-z0-9][a-z0-9_.-]{0,254}$/.test(config.index_name)
      || !config.api_key || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password
      || endpoint.search || endpoint.hash) {
    throw new Error('Search publication requires an explicit, authenticated, exclusive HTTPS index');
  }
  const prefix = argValue(argv, 'worker-id', 'search-ci').slice(0, 64);
  const workerId = `${prefix}-${randomUUID()}`;
  const limit = numberArg(argValue(argv, 'limit', '50'), 50, { min: 1, max: 500 });
  const jobs = await transaction(acquire, 'BEGIN ISOLATION LEVEL READ COMMITTED',
    run => claimExclusive(workerId, limit, run));
  if (!jobs) return { claimed: 0, completed: 0, busy: true };
  if (!jobs.length) return { claimed: 0, completed: 0 };
  const claim = { jobIds: jobs.map(job => job.job_id), workerId, jobs };
  let possiblyWritten = false;
  try {
    return await drain({ jobs, claim, config, acquire, httpClient,
      beforeWrite: () => { possiblyWritten = true; } });
  } catch (error) {
    if (!possiblyWritten) {
      // The first remote mutation was never attempted. Return only work still
      // owned by this worker, without clearing another owner's barrier.
      await transaction(acquire, 'BEGIN ISOLATION LEVEL READ COMMITTED', async run => {
        await verifyClaim(claim, run);
        const released = await run(`UPDATE commerce_index_publication_jobs SET status = 'pending',
            claimed_by = NULL, claimed_at = NULL, lease_until = NULL, updated_at = clock_timestamp(),
            error_message = 'search_preflight_failed'
          WHERE job_id = ANY($1::text[]) AND target = 'search_index' AND status = 'processing'
            AND claimed_by = $2 AND lease_until > clock_timestamp() RETURNING job_id`, [claim.jobIds, workerId]);
        requireExact(released.rows.map(row => row.job_id), claim.jobIds, 'incomplete preflight release');
      });
    }
    throw error;
  }
}

if (require.main === module) {
  main()
    .then(result => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch(error => { process.stderr.write(`Search publication held (${error.code || 'incomplete'})\n`); process.exitCode = 1; })
    .finally(() => closePool().catch(() => {}));
}

module.exports = {
  APPLY_ENV, buildOffer, buildSourceRows, main, verifyClaim,
  replacePublishedMemberships, resolvePublishedMembershipRepair, resolveGroupProductRows, resolveScopedProductKeys,
};
