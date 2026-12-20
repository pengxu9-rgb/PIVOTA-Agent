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
const { createHash, randomUUID } = require('node:crypto');
const { lastOfferSuppressedSql } = require('../src/services/catalogWithdrawal');
const { publishDocuments } = require('../src/services/searchPublication');
const { closePool, query, withClient, markClientForDestroy } = require('../src/db');
const { buildStrictPublicationDocs } = require('../src/services/catalogServingIndex');

const MAX_ATTEMPTS = 5;
const PREFLIGHT = 'search_preflight_v2';
const MAX_JOBS = 500;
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
          AND attempts < $3 AND (error_message IS NULL OR error_message = 'search_preflight_failed')
        ORDER BY updated_at, job_id LIMIT 1
      )
      UPDATE commerce_index_publication_jobs
      SET status = 'processing', claimed_by = $1, claimed_at = NOW(),
          error_message = $4,
          -- Search has a 15-minute Cloud Run timeout. The extra headroom keeps
          -- overlapping 5-minute scheduler ticks from duplicating a slow bulk
          -- index publication after its worker has already claimed the batch.
          lease_until = NOW() + INTERVAL '30 minutes', attempts = attempts + 1,
          updated_at = NOW()
      WHERE job_id IN (
        SELECT job_id FROM commerce_index_publication_jobs
        WHERE target = 'search_index'
          AND status = 'pending'
          AND attempts < $3 AND (error_message IS NULL OR error_message = 'search_preflight_failed')
          AND (attempts > 0) = (SELECT retry FROM oldest)
        ORDER BY updated_at, job_id
        LIMIT CASE WHEN (SELECT retry FROM oldest) THEN 1 ELSE $2::integer END
        FOR UPDATE SKIP LOCKED
      )
      RETURNING job_id, change_id, merchant_id, scope_json
    `,
    [workerId, limit, MAX_ATTEMPTS, PREFLIGHT],
  );
  return result.rows || [];
}

const MAX_LISTINGS = 5000;
const sourceIdentity = `src.integration_layer = 'catalog' AND src.source_kind = 'storefront'
  AND src.provider = replace(lower(btrim(cp.platform)), '-', '_')
  AND NOT EXISTS (
    SELECT 1 FROM commerce_index_sources other
    WHERE other.merchant_id = cp.merchant_id AND other.provider = src.provider
      AND other.integration_layer = 'catalog' AND other.source_id <> src.source_id)`;
const sourcePolicy = `${sourceIdentity} AND src.status = 'active'
  AND NULLIF(btrim(src.consent_ref), '') IS NOT NULL
  AND src.capabilities_json->'catalog_pull' = 'true'::jsonb`;
const sourceOrWithdrawal = `((${sourcePolicy}) OR (${sourceIdentity} AND src.status = 'disabled'))`;

function requireExact(actual, expected, what) {
  const wanted = new Set(expected);
  if (!wanted.size || wanted.size !== expected.length || actual.length !== expected.length
      || actual.some(id => !id || !wanted.delete(id))) {
    throw new Error(`Search publication incomplete: ${what}`);
  }
}

async function verifyClaim({ jobIds, workerId, jobs, marker = PREFLIGHT }, run, finish = false) {
  // NOW() is the start of the transaction. Lease validity needs the wall clock.
  const filter = `target = 'search_index' AND job_id = ANY($1::text[]) AND status = 'processing'
    AND claimed_by = $2 AND error_message = $3 AND lease_until > clock_timestamp()`;
  const sql = finish ? `UPDATE commerce_index_publication_jobs
    SET status = 'completed', error_message = NULL, published_at = clock_timestamp(),
        claimed_by = NULL, claimed_at = NULL, lease_until = NULL, updated_at = clock_timestamp()
    WHERE ${filter} RETURNING job_id, change_id, merchant_id, scope_json` :
    `SELECT job_id, change_id, merchant_id, scope_json FROM commerce_index_publication_jobs WHERE ${filter} FOR UPDATE`;
  const result = await run(sql, [jobIds, workerId, marker]);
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
  // registered catalog source. A disabled source can only prove withdrawal.
  const result = await run(`
    SELECT j.job_id, cp.product_key
    FROM commerce_index_publication_jobs j
    JOIN commerce_index_field_changes c ON c.change_id = j.change_id AND c.merchant_id = j.merchant_id
      AND c.entity_type = j.scope_json->>'entity_type' AND c.entity_id = j.scope_json->>'entity_id'
      AND c.field_path = j.scope_json->>'field_path' AND c.source_system = j.scope_json->>'source_system'
      AND c.review_required IS FALSE
    LEFT JOIN catalog_offers o ON c.entity_type = 'offer' AND o.offer_id = c.entity_id AND o.merchant_id = j.merchant_id
    LEFT JOIN catalog_skus s ON c.entity_type = 'sku' AND s.sku_key = c.entity_id AND s.merchant_id = j.merchant_id
    JOIN catalog_products cp ON cp.merchant_id = j.merchant_id
      AND cp.product_key = CASE c.entity_type WHEN 'product' THEN c.entity_id WHEN 'offer' THEN o.product_key
                                              WHEN 'sku' THEN s.product_key END
    JOIN commerce_index_sources src ON src.source_id = c.source_id AND src.merchant_id = cp.merchant_id
    WHERE j.job_id = ANY($1::text[]) AND ${sourceOrWithdrawal}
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
           cp.pivota_signature_id, cp.updated_at, pil.source_listing_ref, pil.sellable_item_group_id, src.source_id AS authority_source_id,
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
  if (strict) {
    const empty = result.rows.filter(row => Array.isArray(row.offers) && !row.offers.length);
    if (empty.length) {
      // Only public, granted rows reach here. Verify identity separately since
      // withheld members never pass through the live document builder.
      const keys = empty.map(row => row.product_key);
      const proof = await run(`
        SELECT cp.product_key FROM catalog_products cp
        JOIN pdp_identity_listing pil
          ON pil.source_listing_ref = cp.merchant_id || ':' || cp.source_product_id
         AND pil.merchant_id = cp.merchant_id AND pil.product_id = cp.source_product_id
         AND pil.live_read_enabled AND NOT pil.review_required AND pil.identity_status = 'approved'
        WHERE cp.product_key = ANY($1::text[]) AND ${lastOfferSuppressedSql({ lock: true })}
        ORDER BY cp.product_key FOR SHARE OF cp, pil`, [keys]);
      requireExact(proof.rows.map(row => row.product_key), keys, 'unverified last offer');
      for (const row of empty) row.withdrawn = true;
    }
    const live = new Set(result.rows.map(row => row.product_key));
    const missing = productKeys.filter(k => !live.has(k));
    // Missing joins, unknown trust, missing consent, an offer-only problem or
    // a stale admission marker cannot by themselves justify a withdrawal.
    if (missing.length) {
      const retired = await run(`
        SELECT cp.product_key, pil.source_listing_ref, pil.sellable_item_group_id,
               src.source_id AS authority_source_id, true AS withdrawn
        FROM catalog_products cp
        JOIN pdp_identity_listing pil
          ON pil.source_listing_ref = cp.merchant_id || ':' || cp.source_product_id
         AND pil.merchant_id = cp.merchant_id AND pil.product_id = cp.source_product_id
        JOIN commerce_index_sources src ON src.merchant_id = cp.merchant_id AND ${sourceOrWithdrawal}
        WHERE cp.product_key = ANY($1::text[])
          AND (cp.suppressed_at IS NOT NULL OR src.status = 'disabled'
               OR public.seller_exclusion_for_product(cp.source_domain, cp.brand, cp.merchant_id) IS NOT NULL)
        ORDER BY cp.product_key FOR SHARE OF cp, src, pil`, [missing]);
      requireExact(retired.rows.map(r => r.product_key), missing, 'missing group publication rights');
      result.rows.push(...retired.rows);
    }
    requireExact(result.rows.map(row => row.product_key), productKeys, 'missing group publication rights');
  }
  return result.rows;
}

async function replacePublishedMemberships({ priorDocumentIds, priorMemberships, memberships }, run) {
  if (priorDocumentIds.length) {
    const previous = await run('DELETE FROM commerce_index_search_memberships WHERE document_id = ANY($1::text[]) RETURNING source_ref, document_id', [priorDocumentIds]);
    const expected = new Map(priorMemberships.filter(([, docId]) => docId !== null));
    requireExact(previous.rows.map(r => r.source_ref), [...expected.keys()], 'membership removal');
    if (previous.rows.some(r => expected.get(r.source_ref) !== r.document_id)) throw new Error('Prior membership changed');
  }
  if (!memberships.length) return;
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

// A preflight can release its own claim because no index operation has been
// submitted. Before dispatch, bind the batch to the index, authorized source
// identity and both sides of each grouping. The compact marker fits on every
// job. Payloads, credentials and consent values are never stored in it.
function journal(jobs, plan, config) {
  const ordered = [...jobs].sort((a, b) => a.job_id < b.job_id ? -1 : a.job_id > b.job_id ? 1 : 0);
  const targets = [...new Set([...plan.priorDocumentIds, ...plan.docs.map(d => d.doc_id)])].sort();
  const scope = [config.base_url, config.index_name, ordered, plan.topology, plan.sources, plan.priorMemberships, targets];
  return 'search_dispatched_v2:' + createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

async function markDispatch(claim, marker, run) {
  const result = await run(`UPDATE commerce_index_publication_jobs SET error_message = $3
    WHERE job_id = ANY($1::text[]) AND target = 'search_index' AND status = 'processing'
      AND claimed_by = $2 AND lease_until > clock_timestamp() AND error_message = $4
    RETURNING job_id`, [claim.jobIds, claim.workerId, marker, PREFLIGHT]);
  requireExact(result.rows.map(row => row.job_id), claim.jobIds, 'lost dispatch fence');
}

// Only an explicit recovery can take over a complete expired batch. An
// expired lease alone does not allow a normal claim or a replay of old data.
async function claimExclusive(workerId, limit, run, reconcile) {
  const lock = await run("SELECT pg_try_advisory_xact_lock(hashtextextended('pivota:catalog-search-drain', 0)) AS acquired");
  if (lock.rows[0]?.acquired !== true) return null;
  const prior = await run(`
    SELECT lease_until > clock_timestamp() AS active, job_id, status, claimed_by, error_message, attempts
    FROM commerce_index_publication_jobs WHERE target = 'search_index'
      AND (status = 'processing' OR (status IN ('pending','failed')
        AND (starts_with(error_message, 'search_dispatched_v2:') OR error_message = 'search_publication_unconfirmed')))
    ORDER BY lease_until NULLS FIRST LIMIT 501 FOR UPDATE`);
  if (!prior.rows.length) {
    if (reconcile) return { jobs: [] };
    // Existing queues may already contain jobs over the new retry cap.
    // Only known pre-dispatch failures can move out of the pending set.
    await run(`UPDATE commerce_index_publication_jobs SET status = 'failed', updated_at = clock_timestamp()
      WHERE job_id IN (SELECT job_id FROM commerce_index_publication_jobs
        WHERE target = 'search_index' AND status = 'pending' AND attempts >= $1
          AND error_message = 'search_preflight_failed'
        ORDER BY updated_at, job_id LIMIT 500 FOR UPDATE SKIP LOCKED)`, [MAX_ATTEMPTS]);
    return { jobs: await claimBatch({ workerId, limit }, run), marker: PREFLIGHT };
  }
  if (prior.rows.some(r => r.active)) return null;
  if (!reconcile) throw new Error('Expired search publication requires reconciliation');
  const { claimed_by: owner, error_message: marker } = prior.rows[0];
  if (!exactKey(owner) || prior.rows.length > MAX_JOBS
      || !(marker === PREFLIGHT || /^search_dispatched_v2:[a-f0-9]{64}$/.test(marker))
      || prior.rows.some(r => r.status !== 'processing' || r.active !== false || r.claimed_by !== owner || r.error_message !== marker
        || !Number.isInteger(r.attempts) || r.attempts < 1 || r.attempts >= MAX_ATTEMPTS)) {
    throw new Error('Search reconciliation requires independent inspection');
  }
  const ids = prior.rows.map(r => r.job_id);
  const renewed = await run(`UPDATE commerce_index_publication_jobs
    SET claimed_by = $2, claimed_at = clock_timestamp(), lease_until = clock_timestamp() + INTERVAL '30 minutes',
        attempts = attempts + 1, updated_at = clock_timestamp()
    WHERE job_id = ANY($1::text[]) AND target = 'search_index' AND status = 'processing'
      AND claimed_by = $3 AND error_message = $4 AND lease_until <= clock_timestamp()
    RETURNING job_id, change_id, merchant_id, scope_json`, [ids, workerId, owner, marker]);
  requireExact(renewed.rows.map(r => r.job_id), ids, 'reconciliation scope');
  return { jobs: renewed.rows, marker };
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
  requireExact(rows.map(r => r.source_listing_ref), priorMemberships.map(([ref]) => ref), 'listing coverage');
  const active = rows.filter(r => !r.withdrawn);
  const withdrawnRefs = rows.filter(r => r.withdrawn).map(r => r.source_listing_ref);
  const sourceRefs = active.map(row => row.source_listing_ref);
  const docs = active.length ? await buildStrictPublicationDocs({
    sourceRows: buildSourceRows(active, true), queryFn: run,
    market: noDefaultMarketEnabled() ? '*' : 'US',
  }) : [];
  const memberships = docs.map(({ doc_id, source_refs }) => ({ doc_id, source_refs }));
  if (active.length) requireExact(memberships.flatMap(entry => entry.source_refs), sourceRefs, 'source coverage');
  // A tombstone always names a document in the durable previous membership.
  if (!docs.length && !priorDocumentIds.length) throw new Error('No prior publication to withdraw');
  const topology = rows.map(r => [r.product_key, r.source_listing_ref, r.sellable_item_group_id, r.authority_source_id])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (!topology.every(entry => entry.every(exactKey))) throw new Error('Incomplete publication identity');
  // Stable order for unordered SQL results. The strict builder consumes
  // canonical rows ordered by product key and offers ordered by offer ID.
  const sources = rows.map(row => [row.authority_source_id, row.authority_consent_ref, row.withdrawn === true]);
  return { productKeys: productKeys.sort(), priorDocumentIds: priorDocumentIds.sort(),
    docs, sourceRefs, withdrawnRefs, topology, sources, memberships, priorMemberships };
}

const RETRY_CONFIRM = new Set(['40001', '40P01', '55P03', '57014']);
class ChangedSnapshot extends Error {}

// All recovery uses a fresh validated plan and a fresh multi-get. Matching a
// document by value alone cannot fence an older, delayed conditional write.
// A successful new receipt consumes that exact version (or the create slot).
async function drain({ claim, config, acquire, httpClient }) {
  const { jobs } = claim;
  const snapshot = work => transaction(acquire, 'BEGIN ISOLATION LEVEL REPEATABLE READ', work);
  const plan = await snapshot(run => preparePlan({ jobs, claim }, run));
  const marker = journal(jobs, plan, config);
  if (claim.marker !== PREFLIGHT && claim.marker !== marker) {
    throw new Error('Search reconciliation coverage changed');
  }
  const confirm = async run => {
    const current = await preparePlan({ jobs, claim }, run);
    if (!isDeepStrictEqual(plan, current)) throw new ChangedSnapshot('Search publication snapshot changed');
  };

  const receipt = await publishDocuments({
    docs: plan.docs, priorDocumentIds: plan.priorDocumentIds, priorMemberships: plan.priorMemberships,
    sourceRefs: plan.sourceRefs, withdrawnRefs: plan.withdrawnRefs, config, httpClient,
    verifyOwner: async () => {
      await snapshot(async run => {
        await confirm(run);
        if (claim.marker === PREFLIGHT) await markDispatch(claim, marker, run);
        await verifyClaim({ ...claim, marker }, run);
      });
      claim.marker = marker;
    },
  });
  const published = new Set(plan.docs.map(d => d.doc_id));
  const retired = plan.priorDocumentIds.filter(id => !published.has(id));
  if (claim.marker !== marker || receipt.source !== 'opensearch_compatible'
      || receipt.indexed !== plan.docs.length || receipt.retired !== retired.length) {
    throw new Error('Incomplete index receipts');
  }

  // Only the SQL confirmation is repeated on transaction conflicts. The
  // durable dispatch journal outlives every rollback and uncertain commit.
  for (let attempt = 1; ; attempt++) {
    try {
      return await snapshot(async run => {
        await confirm(run);
        await replacePublishedMemberships(plan, run);
        await verifyClaim(claim, run, true);
        return { claimed: jobs.length, completed: jobs.length, product_keys: plan.productKeys,
          indexed: receipt.indexed, withdrawn: plan.withdrawnRefs.length,
          stale_documents_retired: receipt.retired, confirmation_attempts: attempt };
      });
    } catch (err) {
      if (attempt >= 3 || !RETRY_CONFIRM.has(err?.code)) throw err;
    }
  }
}

function writerConfig(env) {
  const origin = env.CATALOG_SERVING_INDEX_WRITER_BASE_URL;
  const key = env.CATALOG_SERVING_INDEX_WRITER_API_KEY;
  const index = env.CATALOG_SERVING_INDEX_NAME;
  const fail = () => { throw new Error('Search publication requires an explicit, authenticated, exclusive HTTPS index'); };
  if (env.CATALOG_SERVING_INDEX_DRAIN_ONLY !== '1' || !exactKey(index) || !/^[a-z0-9][a-z0-9_.-]{0,254}$/.test(index)
      || !exactKey(origin) || !origin.startsWith('https://')
      || !exactKey(key) || !/^[!-~]{1,4096}$/.test(key)
      || [env.CATALOG_SERVING_API_KEY, env.CATALOG_SERVING_INDEX_API_KEY].some(v => v?.trim() === key)) fail();
  try {
    if (new URL(origin).origin !== origin) fail();
    for (const reader of [env.CATALOG_SERVING_BASE_URL, env.CATALOG_SERVING_INDEX_BASE_URL]) {
      if (reader && new URL(reader).origin === origin) fail();
    }
  } catch { fail(); }
  return { base_url: origin, index_name: index, api_key: key };
}

// Attach counts to the original exception without mutating it or exposing
// any seller, document, credential, message or query data to the CLI.
const preflightCounts = new WeakMap();

async function releasePreflight(claim, acquire) {
  return transaction(acquire, 'BEGIN ISOLATION LEVEL READ COMMITTED', async run => {
    await verifyClaim(claim, run);
    const released = await run(`UPDATE commerce_index_publication_jobs
        SET status = CASE WHEN attempts >= $3 THEN 'failed' ELSE 'pending' END,
            claimed_by = NULL, claimed_at = NULL, lease_until = NULL, updated_at = clock_timestamp(),
            error_message = 'search_preflight_failed'
        WHERE job_id = ANY($1::text[]) AND target = 'search_index' AND status = 'processing'
          AND claimed_by = $2 AND lease_until > clock_timestamp() AND error_message = $4
        RETURNING job_id, status`, [claim.jobIds, claim.workerId, MAX_ATTEMPTS, PREFLIGHT]);
    requireExact(released.rows.map(row => row.job_id), claim.jobIds, 'incomplete preflight release');
    return {
      pending: released.rows.filter(row => row.status === 'pending').length,
      failed: released.rows.filter(row => row.status === 'failed').length,
    };
  });
}

async function main(argv = process.argv.slice(2), { acquire = withClient, httpClient } = {}) {
  if (!enabled(process.env[APPLY_ENV])) throw new Error(`${APPLY_ENV}=true is required`);
  const config = writerConfig(process.env);
  const prefix = argValue(argv, 'worker-id', 'search-ci').slice(0, 64);
  const workerId = `${prefix}-${randomUUID()}`;
  const limit = numberArg(argValue(argv, 'limit', '50'), 50, { min: 1, max: MAX_JOBS });
  const claimed = await transaction(acquire, 'BEGIN ISOLATION LEVEL READ COMMITTED',
    run => claimExclusive(workerId, limit, run, argv.includes('--reconcile')));
  if (!claimed) return { claimed: 0, completed: 0, busy: true };
  if (!claimed.jobs.length) return { claimed: 0, completed: 0 };
  const claim = { ...claimed, jobIds: claimed.jobs.map(job => job.job_id), workerId };
  try {
    return await drain({ claim, config, acquire, httpClient });
  } catch (error) {
    if (claim.marker === PREFLIGHT) {
      // A failed release must neither mask the original error nor weaken
      // the durable fence. Never print provider messages or credentials.
      try {
        const counts = await releasePreflight(claim, acquire);
        if (error instanceof Error) preflightCounts.set(error, counts);
      } catch (releaseError) {
        const failure = new Error('Search publication preflight and release failed', { cause: error });
        failure.releaseError = releaseError;
        throw failure;
      }
    } else if (error instanceof ChangedSnapshot) {
      // One bounded current-state repair on a confirmed SQL change. A new
      // grouping, ambiguous receipt or second race remains fenced.
      const result = await drain({ claim, config, acquire, httpClient });
      return { ...result, repaired: true };
    }
    throw error;
  }
}

function reportFailure(error) {
  const label = e => {
    if (/^(?:[0-9]{2}|[A-Z][0-9])[0-9A-Z]{3}$/.test(e?.code)) return e.code;
    if (e instanceof ChangedSnapshot) return 'snapshot_changed';
    if (e?.message === 'Search publication requires an explicit, authenticated, exclusive HTTPS index') return 'writer_configuration';
    if (e?.message === 'Search publication incomplete: incomplete preflight release') return 'incomplete_release';
    if (e?.message === 'Search publication incomplete: lost or expired claim') return 'claim_lost';
    if (e?.message === 'Search publication transport failed') return 'transport_failed';
    if (e?.message === 'Expired search publication requires reconciliation') return 'reconciliation_required';
    if (e?.message === 'Search reconciliation coverage changed') return 'coverage_changed';
    if (e?.message === 'Search reconciliation requires independent inspection') return 'inspection_required';
    if (e?.message === 'Search publication incomplete: unverified last offer') return 'unverified_last_offer';
    if (e?.message === 'Search publication incomplete: unresolved or unauthorized job') return 'unresolved_job';
    return 'incomplete';
  };
  const counts = preflightCounts.get(error);
  if (counts) return `Search publication held (${label(error)}, pending=${counts.pending}, failed=${counts.failed})`;
  return error?.releaseError
    ? `Search publication held (${label(error.cause)}, release failure ${label(error.releaseError)})`
    : `Search publication held (${label(error)})`;
}

if (require.main === module) {
  main()
    .then(result => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch(error => { process.stderr.write(reportFailure(error) + '\n'); process.exitCode = 1; })
    .finally(() => closePool().catch(() => {}));
}

module.exports = {
  APPLY_ENV, buildOffer, buildSourceRows, main, verifyClaim, writerConfig, reportFailure,
  replacePublishedMemberships, resolvePublishedMembershipRepair, resolveGroupProductRows, resolveScopedProductKeys,
};
