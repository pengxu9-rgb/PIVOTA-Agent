'use strict';

// Offline gate only. No production route, default credentials, pool or live
// client. The caller provides a bounded transaction on the isolated database.
const { currencyForBuyerRegion } = require('../auroraBff/buyerRegion');
const { normalizeAvailability, IN_STOCK, OUT_OF_STOCK } = require('./availabilityVocabulary');

const { seedRoutedLaneSql } = require('./pdpRenderability');
const { activeCatalogProductSourceWhere } = require('./activeCatalogSourceSql');
const { rowToPolicyInputs } = require('./catalogRowTrustUpserter');
const { lastOfferSuppressedSql } = require('./catalogWithdrawal');
const { deriveTrust } = require('./catalogTrustPolicy');

// Internal catalog-pull storefronts only. Keep aligned with the backend's
// commerce_source_registry.py. No evidence, feed-only, or payment providers.
const PROVIDERS = [
  'shopify', 'wix', 'woocommerce', 'bigcommerce', 'cafe24', 'magento',
  'salesforce_commerce_cloud', 'shopline', 'shoplazza', 'square',
];
const MAX_DOCS = 24;
const MAX_MEMBERS = 96;
const MAX_OFFERS = 16;

class IncompleteAuthority extends Error {}

function requireEvidence(ok) {
  if (!ok) throw new IncompleteAuthority('Catalog authority incomplete or changed');
}

function id(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
    && !/[\x00-\x1f\x7f]/.test(value) && value === value.trim();
}

function expectedGroups(items) {
  requireEvidence(Array.isArray(items) && items.length <= MAX_DOCS);
  const groups = new Map();
  const seen = new Set();
  for (const item of items) {
    const gid = item?.sellable_item_group_id;
    const refs = item?.source_refs;
    requireEvidence(id(gid) && id(item.doc_id) && item.doc_id === 'sellable:' + gid
      && !groups.has(gid) && Array.isArray(refs) && refs.length > 0
      && refs.length + seen.size <= MAX_MEMBERS);
    for (const ref of refs) {
      requireEvidence(id(ref) && !seen.has(ref));
      seen.add(ref);
    }
    groups.set(gid, { refs: new Set(refs), rows: [] });
  }
  return groups;
}

// Two independent lookups. A lookup confined to refs supplied by the hit
// would silently miss new siblings and stale memberships. Every limit has an
// overflow row. A single statement sees one snapshot without row locks.
const AUTHORITY_SQL = `
  WITH identities AS MATERIALIZED (
    SELECT source_listing_ref, sellable_item_group_id, merchant_id, product_id,
           live_read_enabled, review_required, identity_status, identity_confidence
    FROM pdp_identity_listing
    WHERE sellable_item_group_id = ANY($1::text[])
    LIMIT ${MAX_MEMBERS + 1}
  ), members AS MATERIALIZED (
    SELECT source_ref, document_id FROM commerce_index_search_memberships
    WHERE document_id = ANY($2::text[])
    UNION ALL
    SELECT links.source_ref, links.document_id FROM identities i
    JOIN commerce_index_search_memberships links ON links.source_ref = i.source_listing_ref
    WHERE (links.document_id = ANY($2::text[])) IS NOT TRUE
    LIMIT ${MAX_MEMBERS + 1}
  ), resolved AS MATERIALIZED (
    SELECT pil.sellable_item_group_id AS gid, pil.source_listing_ref AS ref,
           m.source_ref, m.document_id, cp.product_key,
           (pil.live_read_enabled AND NOT pil.review_required
             AND pil.identity_status = 'approved' AND crt.serving_decision = 'public'
             AND cp.excluded_by_admission_id IS NULL AND cp.sync_status = 'live'
             AND cp.suppression_reason IS NULL AND ips.serving_eligible
             AND cp.last_seen_in_sync_at <= statement_timestamp()
             AND cm.status = 'active' AND ms.status = 'active'
             AND NULLIF(btrim(ms.domain), '') IS NOT NULL
             AND lower(btrim(ms.domain)) = lower(btrim(cp.source_domain))
             AND ${activeCatalogProductSourceWhere('cp','cm')}
             AND NOT EXISTS (SELECT 1 FROM pdp_identity_override io
                              WHERE io.source_listing_ref = pil.source_listing_ref AND io.active)
             AND NOT EXISTS (SELECT 1 FROM catalog_source_quarantine q
                              WHERE q.state = 'active' AND (q.expires_at IS NULL OR q.expires_at > statement_timestamp())
                                AND ((q.match_type = 'merchant_platform'
                                      AND q.match_value = cp.merchant_id || ':' || cp.platform)
                                  OR (q.match_type = 'source_system_ref'
                                      AND q.match_value = cp.source_system || ':' || cp.source_ref)
                                  OR (q.match_type = 'domain'
                                      AND regexp_replace(lower(btrim(q.match_value)), '^www[.]', '') =
                                          regexp_replace(lower(btrim(cp.source_domain)), '^www[.]', ''))))
             AND NOT EXISTS (SELECT 1 FROM content_canonical_election e
                              WHERE e.content_key = cp.content_key
                                AND e.canonical_sig_id IS DISTINCT FROM cp.pivota_signature_id)
           ) AS trusted,
           src.source_id,
           (src.provider = ANY($4::text[]) AND src.source_kind = 'storefront'
             AND cp.catalog_track = 'internal_merchant'
             AND NOT ${seedRoutedLaneSql('cp')} AND cp.merchant_id !~ '^merch_obs_'
             AND cp.product_key !~ '^ext:' AND NULLIF(btrim(cp.source_ref), '') IS NOT NULL
             AND (cp.source_system = 'products_cache'
                OR (cp.source_system = 'shopify_products_sync' AND src.provider = 'shopify'))) AS registered,
           cp.platform,cp.source_system,cp.source_product_id,cp.source_ref AS canonical_source_ref,
           cp.sync_status,cp.last_seen_in_sync_at,cp.content_key,cp.suppression_reason,
           pil.identity_status,pil.live_read_enabled,pil.review_required,pil.identity_confidence,
           ips.serving_eligible,ms.merchant_id AS ms_merchant_id,ms.platform AS ms_platform,
           ms.status AS ms_status,ms.domain AS ms_domain,statement_timestamp() AS checked_at,
           (src.status = 'active' AND NULLIF(btrim(src.consent_ref), '') IS NOT NULL
             AND src.capabilities_json->'catalog_pull' = 'true'::jsonb) AS granted,
           (src.status = 'disabled' OR cp.suppressed_at IS NOT NULL
             OR public.seller_exclusion_for_product(cp.source_domain, cp.brand, cp.merchant_id) IS NOT NULL
           ) AS withdrawn,
           CASE WHEN $3::boolean AND m.source_ref IS NULL
             THEN ${lastOfferSuppressedSql()} ELSE false END AS last_offer_suppressed,
           cp.merchant_id, cp.source_domain, cp.brand,
           ARRAY[cp.product_payload->>'market',cp.product_payload->>'region',
                 cp.product_payload->>'locale_market',cp.product_payload#>>'{external_seed,market}'] AS markets
      FROM identities pil FULL JOIN members m
        ON m.source_ref = pil.source_listing_ref AND m.document_id = 'sellable:' || pil.sellable_item_group_id
      LEFT JOIN catalog_products cp
        ON cp.merchant_id = pil.merchant_id AND cp.source_product_id = pil.product_id
       AND cp.merchant_id || ':' || cp.source_product_id = pil.source_listing_ref
      LEFT JOIN index_pipeline_state ips ON ips.content_key = cp.content_key
      LEFT JOIN catalog_merchants cm ON cm.merchant_id = cp.merchant_id
      LEFT JOIN merchant_stores ms ON ms.merchant_id = cp.merchant_id AND ms.platform = cp.platform
      LEFT JOIN catalog_row_trust crt
        ON crt.subject_type = 'product' AND crt.subject_key = cp.product_key
       AND crt.source_listing_ref = pil.source_listing_ref
      LEFT JOIN commerce_index_sources src ON src.merchant_id = cp.merchant_id
       AND src.provider = replace(lower(btrim(cp.platform)), '-', '_')
       AND src.integration_layer = 'catalog'
    LIMIT ${MAX_MEMBERS + 1}
  )
  SELECT r.*,
         CASE WHEN $3::boolean THEN (
           SELECT jsonb_agg(offer) FROM (
             SELECT o.offer_id, o.currency, o.market, o.offer_payload->>'market' AS payload_market,
                    o.availability, o.inventory_quantity,
                    COALESCE(o.merchant_effective_price, o.list_price) AS price,
                    (sk.sku_key IS NOT NULL AND sk.suppressed_at IS NULL
                     AND sk.suppression_reason IS NULL AND o.suppression_reason IS NULL
                     AND sk.platform = r.platform AND sk.source_product_id = r.source_product_id
                     AND o.offer_mode = 'merchant_checkout'
                     AND NOT starts_with(lower(btrim(coalesce(o.offer_payload->>'validated_at',''))), 'affiliate_feed:')
                     AND o.source_domain = r.source_domain AND o.excluded_by_admission_id IS NULL
                     AND public.seller_exclusion_for_row(r.source_domain,r.brand,o.market,o.merchant_id) IS NULL
                     AND public.seller_exclusion_for_offer(o.source_domain,o.offer_payload,o.currency,
                                                           o.product_key,o.merchant_id) IS NULL) AS eligible
               FROM catalog_offers o LEFT JOIN catalog_skus sk
                 ON sk.sku_key = o.sku_key AND sk.product_key = o.product_key AND sk.merchant_id = o.merchant_id
              WHERE o.product_key = r.product_key AND o.merchant_id = r.merchant_id AND o.suppressed_at IS NULL
              LIMIT ${MAX_OFFERS + 1}
           ) offer
         ) END AS offers
    FROM resolved r
   WHERE NOT EXISTS (
     SELECT 1 FROM commerce_index_publication_jobs
     WHERE target = 'search_index'
       AND (status = 'processing' OR (status IN ('pending','failed')
         AND (starts_with(error_message, 'search_dispatched_v2:') OR error_message = 'search_publication_unconfirmed')))
   )`;

async function resolve(groups, run, includeOffers) {
  requireEvidence(typeof run === 'function');
  const gids = [...groups.keys()];
  const result = await run(AUTHORITY_SQL, [gids, gids.map(g => 'sellable:' + g), includeOffers, PROVIDERS]);
  requireEvidence(Array.isArray(result?.rows) && result.rows.length <= MAX_MEMBERS);
  const keys = new Set();
  for (const row of result.rows) {
    const group = groups.get(row.gid);
    requireEvidence(group && id(row.ref) && id(row.product_key) && row.registered === true
      && id(row.source_id) && !keys.has(row.product_key));
    keys.add(row.product_key);
    // A withdrawn listing may still have an identity. Ignore it only if it
    // is absent from BOTH the candidate and the durable published group.
    // Reinstatement, ambiguity or a new sibling invalidates the old group.
    const retired = row.withdrawn === true
      || (row.last_offer_suppressed === true && row.granted === true && row.trusted === true);
    if (includeOffers && retired && row.source_ref === null
        && row.document_id === null && !group.refs.has(row.ref)) continue;
    requireEvidence(group.refs.delete(row.ref) && row.ref === row.source_ref
      && row.document_id === 'sellable:' + row.gid);
    group.rows.push(row);
  }
  for (const group of groups.values()) requireEvidence(group.refs.size === 0);
}

function currentOffers(row, market, currency, seen) {
  requireEvidence(row.trusted === true && row.granted === true && row.withdrawn === false
    && Array.isArray(row.markets) && row.markets.length === 4
    && row.markets.every(v => v === null || v === market)
    && Array.isArray(row.offers) && row.offers.length > 0 && row.offers.length <= MAX_OFFERS);
  let stated = row.markets.includes(market);
  const available = [];
  for (const o of row.offers) {
    requireEvidence(o.eligible === true && id(o.offer_id) && !seen.has(o.offer_id)
      && o.currency === currency && o.market === market
      && (o.payload_market === null || o.payload_market === market)
      && Number.isFinite(o.price) && o.price > 0 && o.price < 1e10);
    seen.add(o.offer_id);
    if (o.payload_market === market || o.market !== 'US') stated = true;
    const stock = normalizeAvailability(o.availability);
    requireEvidence(stock === IN_STOCK || stock === OUT_OF_STOCK);
    if (stock === IN_STOCK) {
      requireEvidence(o.inventory_quantity === null
        || (Number.isSafeInteger(o.inventory_quantity) && o.inventory_quantity > 0));
      available.push(o);
    }
  }
  // A default US database column alone is insufficient market evidence.
  requireEvidence(stated);
  // Re-derive current trust from the same snapshot. SQL above already denies
  // every matching quarantine, active override and contrary election, before
  // any field is used. Every member has its own current offer evidence.
  const inputs = rowToPolicyInputs({
    ...row, source_ref:row.canonical_source_ref, pil_source_listing_ref:row.ref,
    sellable_item_group_id:row.gid, row_has_priced_offer:true,
  }, [], row.checked_at);
  const trust = deriveTrust(inputs);
  requireEvidence(trust.serving_decision === 'public' && trust.freshness_state === 'fresh'
    && trust.source_lifecycle_state === 'active');
  return available;
}

async function revalidateCatalogPage({ items, market, run }) {
  const multiMarket = String(process.env.CATALOG_SERVING_INDEX_NO_DEFAULT_MARKET_ENABLED || '')
    .trim().toLowerCase() === 'true';
  requireEvidence(market === 'US' || multiMarket);
  const currency = currencyForBuyerRegion(market);
  requireEvidence(typeof market === 'string' && /^[A-Z]{2}$/.test(market) && currency);
  const groups = expectedGroups(items);
  if (!groups.size) return { items: [], partial: false, withheld: 0 };
  await resolve(groups, run, true);
  // Resolve structural consistency and cross-group duplicates across the
  // whole page before dropping an individually stale price or stock row.
  const identifiers = new Set();
  for (const group of groups.values()) {
    for (const row of group.rows) {
      if (!Array.isArray(row.offers)) continue;
      for (const offer of row.offers) {
        requireEvidence(id(offer?.offer_id) && !identifiers.has(offer.offer_id));
        identifiers.add(offer.offer_id);
      }
    }
  }
  const project = item => {
    const seen = new Set();
    const group = groups.get(item.sellable_item_group_id);
    const offers = group.rows.flatMap(row => currentOffers(row, market, currency, seen));
    requireEvidence(offers.length && item.publish_state === 'public' && item.market === market
      && ((!multiMarket && item.market_state === undefined) || item.market_state === 'stated')
      && item.availability_state === 'available');
    const min = Math.min(...offers.map(o => o.price));
    const max = Math.max(...offers.map(o => o.price));
    const selected = offers.find(o => o.price === min && o.offer_id === item.default_offer_id);
    requireEvidence(selected && item.price_min === min && item.price_max === max);
    // Emit only canonical facts. Index text, images, links, opaque fields,
    // query metadata and raw hit payloads remain outside the response.
    const canonical = group.rows[0];
    return {
      doc_id: canonical.document_id, sellable_item_group_id: canonical.gid,
      market, currency, price_min: min, price_max: max,
      default_offer_id: selected.offer_id, availability_state: 'available',
    };
  };
  const verified = [];
  for (const item of items) {
    try { verified.push(project(item)); }
    catch (error) {
      if (!(error instanceof IncompleteAuthority)) throw error;
    }
  }
  const withheld = items.length - verified.length;
  return { items: verified, partial: withheld > 0, withheld };
}

// Preserve the strict comparison oracle. Callers that explicitly understand
// non-exhaustive pages can use revalidateCatalogPage instead.
async function revalidateCatalogHits(options) {
  const result = await revalidateCatalogPage(options);
  requireEvidence(!result.partial);
  return result.items;
}

async function withdrawCatalogDocument({
  docId, sourceRefs, seqNo, primaryTerm, withSnapshot, config, httpClient,
}) {
  const index = config?.index_name;
  requireEvidence(typeof withSnapshot === 'function' && typeof httpClient?.post === 'function'
    && config?.drain_only === true && typeof config.base_url === 'string'
    && /^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(config.base_url)
    && id(index) && /^[a-z0-9][a-z0-9_-]*$/.test(index)
    && /(^|[-_])(rehearsal|staging)([-_]|$)/.test(index)
    && typeof config.api_key === 'string' && config.api_key.trim()
    && id(docId) && docId.startsWith('sellable:')
    && Number.isSafeInteger(seqNo) && seqNo >= 0
    && Number.isSafeInteger(primaryTerm) && primaryTerm > 0);
  const gid = docId.slice('sellable:'.length);
  const groups = expectedGroups([{doc_id:docId, sellable_item_group_id:gid, source_refs:sourceRefs}]);
  const base = config.base_url + '/' + index;
  const post = async (path, body, type) => {
    let response;
    try {
      response = await httpClient.post(base + path, body, {
        headers: { Authorization: 'ApiKey ' + config.api_key, 'Content-Type': type },
        timeout: 2000, maxRedirects: 0, proxy: false, maxContentLength: 128 * 1024,
      });
    } catch {
      throw new Error('Catalog withdrawal response unavailable. Reconcile before retry.');
    }
    requireEvidence(response?.status === 200);
    return response.data;
  };
  const current = await post('/_mget?_source_includes=doc_id,source_refs,publish_state',
    {ids:[docId]}, 'application/json');
  const row = current?.docs?.[0];
  const previous = row?._source;
  requireEvidence(Array.isArray(current?.docs) && current.docs.length === 1 && !current.error
    && row?.found === true && !row.error
    && row._index === index && row._id === docId
    && row._seq_no === seqNo && row._primary_term === primaryTerm
    && previous?.doc_id === docId && previous.publish_state === 'public'
    && Array.isArray(previous.source_refs) && previous.source_refs.length === sourceRefs.length
    && new Set(previous.source_refs).size === sourceRefs.length
    && previous.source_refs.every(ref => groups.get(gid).refs.has(ref)));

  // A read failure, absent input, partial group or missing grant can block
  // discovery but cannot authorize retirement. Release PG before the CAS.
  let authorized = false;
  await withSnapshot(async run => {
    await resolve(groups, run, false);
    const group = groups.get(gid);
    authorized = !group.refs.size && group.rows.length === sourceRefs.length
      && group.rows.every(r => r.withdrawn === true);
  });
  requireEvidence(authorized);
  const action = { index: { _id:docId, if_seq_no:seqNo, if_primary_term:primaryTerm } };
  const tombstone = { doc_id:docId, publish_state:'retired', source_refs:[] };
  const data = await post('/_bulk?refresh=true', JSON.stringify(action) + '\n' + JSON.stringify(tombstone) + '\n',
    'application/x-ndjson');
  const receipt = data?.items?.[0]?.index;
  requireEvidence(data?.errors === false && !data.error && Array.isArray(data.items)
    && data.items.length === 1 && receipt && !receipt.error && Object.keys(data.items[0]).length === 1
    && receipt._index === index && receipt._id === docId
    && receipt.status === 200 && receipt.result === 'updated'
    && Number.isSafeInteger(receipt._seq_no) && receipt._seq_no > seqNo
    && Number.isSafeInteger(receipt._primary_term) && receipt._primary_term >= primaryTerm
    && Number.isSafeInteger(receipt._shards?.successful) && receipt._shards.successful > 0
    && receipt._shards.failed === 0);
  return { doc_id:docId, retired:true, seqNo:receipt._seq_no, primaryTerm:receipt._primary_term };
}

module.exports = { revalidateCatalogHits, revalidateCatalogPage, withdrawCatalogDocument };
