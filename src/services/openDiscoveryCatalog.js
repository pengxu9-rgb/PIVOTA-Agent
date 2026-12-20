'use strict';

// Only already-authorized first-party snapshots. This reader never calls a
// store, opens a cart, borrows an agent credential or consults a shared cache.
const { activeCatalogProductSourceWhere } = require('./activeCatalogSourceSql');
const { seedRoutedLaneSql } = require('./pdpRenderability');
const { rowToPolicyInputs } = require('./catalogRowTrustUpserter');
const { deriveTrust } = require('./catalogTrustPolicy');
const { isKnownRetailer } = require('./offerSellerIdentity');
const { MAX_QUERY_LENGTH } = require('./catalogSearchQuery');
const { isStorefrontPath } = require('./storefrontProduct');
const { currencyForBuyerRegion } = require('../auroraBff/buyerRegion');
const { normalizeAvailability, IN_STOCK, OUT_OF_STOCK } = require('./availabilityVocabulary');

const CANDIDATES = 48;
const MAX_OFFERS = 16;
const SIGNATURE = /^sig_[a-f0-9]{32}$/;
// Catalog-pull providers from the backend commerce_source_registry. A
// telemetry-only registration, observed listing or feed is never eligible.
// Store-view contracts (Magento) and shared-realm credentials (SCAPI)
// need independent view/site verification. A platform grant is insufficient.
const PROVIDERS = [
  'shopify', 'wix', 'woocommerce', 'bigcommerce', 'cafe24', 'shopline', 'shoplazza', 'square',
];

function storefrontHost(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\/[a-z0-9.-]+\//.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (raw !== u.origin + u.pathname || !isStorefrontPath(u.pathname)
        || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname) || u.hostname.length > 253
        || u.hostname.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
        || /\.(?:internal|localhost|local|home|lan|onion)$/.test(u.hostname)
        || isKnownRetailer(u.hostname, process.env.PUBLIC_READ_RESELLER_HOSTS)) return null;
    return u.hostname;
  } catch {
    return null;
  }
}

function tokens(value) {
  return value.toLowerCase().match(/[\p{N}\p{L}]+(?:[./]\p{N}+)?/gu) || [];
}

// Pin the inexpensive indexed candidate window BEFORE eligibility joins,
// seller functions and offer expansion. No result retries or broad fallback.
// These expressions match migrations 059, 068, 071 and 306. The upper bound
// on wall time also covers pool wait and very frequent trigram terms.
function candidateQuery({ tool, query, product_id: id, product_url: url }, binds) {
  if (tool === 'search_catalog') {
    if (typeof query !== 'string' || query.length > MAX_QUERY_LENGTH || /\p{C}/u.test(query)) return null;
    const words = [...new Set(tokens(query))];
    if (!words.length || words.length > 16 || !/\p{L}/u.test(query)) return null;
    const longest = words.filter(t => /[\p{L}\p{N}]{3}/u.test(t)).sort((a, b) => b.length - a.length);
    if (!longest.length) return null;
    const predicates = longest.slice(0, 4).map(term => {
      const index = binds.push('%' + term + '%');
      return "(lower(coalesce(title,'')) LIKE $" + index + " OR lower(coalesce(brand,'')) LIKE $" + index + ')';
    });
    // A code and the following shade name form one request. Do not match
    // '#01 Fig' against a listing for '#01 Plum, #02 Fig'.
    const shades = (query.match(/#\p{N}[\p{L}\p{N}]*(?:\s+\p{L}[\p{L}\p{N}]*)?/gu) || [])
      .map(s => ' ' + tokens(s).join(' ') + ' ');
    return { words, shades, sql: 'SELECT product_key FROM catalog_products WHERE ' + predicates.join(' AND ') +
      ' LIMIT ' + CANDIDATES };
  }
  if (tool === 'read_storefront_product' && storefrontHost(url)) {
    binds.push(url);
    return { sql: 'SELECT product_key FROM catalog_products WHERE lower(canonical_url)=lower($3) AND canonical_url=$3 LIMIT 2' };
  }
  if (typeof id !== 'string' || !SIGNATURE.test(id)) return null;
  binds.push(id);
  const anchor = 'SELECT product_key, category FROM catalog_products WHERE pivota_signature_id=$3 LIMIT 2';
  if (tool === 'get_product') return { sql: 'SELECT product_key FROM (' + anchor + ') a' };
  if (tool !== 'get_alternatives') return null;
  return { sql: 'WITH anchor AS MATERIALIZED (' + anchor + ') SELECT product_key FROM anchor UNION ALL (' +
    "SELECT c.product_key FROM catalog_products c JOIN anchor a ON a.category=c.category " +
    "WHERE c.product_key<>a.product_key AND c.catalog_track='internal_merchant' AND c.truth_tier='primary' " +
    "AND btrim(c.category)<>'' LIMIT " + CANDIDATES + ')' };
}

const PROOF_SQL = `
  SELECT cp.product_key, cp.pivota_signature_id AS product_id, cp.title, cp.brand, cp.canonical_url,
         cp.merchant_id, cp.platform, cp.source_system, cp.source_ref, cp.source_product_id,
         cp.source_domain, cp.content_key, cp.sync_status, cp.last_seen_in_sync_at,
         pil.source_listing_ref AS pil_source_listing_ref, pil.sellable_item_group_id,
         pil.identity_status, pil.identity_confidence, pil.live_read_enabled, pil.review_required,
         ips.serving_eligible, ms.merchant_id AS ms_merchant_id, ms.platform AS ms_platform,
         ms.status AS ms_status, ms.domain AS ms_domain, statement_timestamp() AS checked_at,
         ARRAY[cp.product_payload->>'market',cp.product_payload->>'region',
               cp.product_payload->>'locale_market'] AS markets,
         (SELECT jsonb_agg(offer) FROM (
            SELECT o.market, o.offer_payload->>'market' AS stated_market,
                   o.offer_payload->>'market_provenance' AS provenance,
                   o.currency, coalesce(o.merchant_effective_price,o.list_price) AS amount,
                   o.availability, o.inventory_quantity,
                   (o.merchant_id=cp.merchant_id AND o.source_domain=cp.source_domain
                    AND o.catalog_track='internal_merchant' AND o.truth_tier='primary'
                    AND o.source_system=cp.source_system AND o.source_ref=cp.source_ref
                    AND o.is_first_party AND (o.offer_type IS NULL OR o.offer_type='brand_direct')
                    AND o.offer_mode IN ('merchant_checkout','merchant_view_only')
                    AND NOT starts_with(lower(btrim(coalesce(o.offer_payload->>'validated_at',''))),'affiliate_feed:')
                    AND o.suppression_reason IS NULL AND o.excluded_by_admission_id IS NULL
                    AND sk.sku_key IS NOT NULL AND sk.suppressed_at IS NULL AND sk.suppression_reason IS NULL
                    AND sk.platform=cp.platform AND sk.source_product_id=cp.source_product_id
                    AND sk.source_domain=cp.source_domain
                    AND public.seller_exclusion_for_offer(o.source_domain,o.offer_payload,o.currency,
                                                           o.product_key,o.merchant_id) IS NULL) AS eligible
            FROM catalog_offers o LEFT JOIN catalog_skus sk
              ON sk.sku_key=o.sku_key AND sk.product_key=o.product_key AND sk.merchant_id=o.merchant_id
            WHERE o.product_key=cp.product_key AND o.market=$1 AND o.suppressed_at IS NULL
            LIMIT ${MAX_OFFERS + 1}
         ) offer) AS offers
    FROM candidates c JOIN catalog_products cp ON cp.product_key=c.product_key
    JOIN catalog_row_trust crt ON crt.subject_type='product' AND crt.subject_key=cp.product_key
      AND crt.serving_decision='public' AND crt.source_listing_ref=cp.merchant_id||':'||cp.source_product_id
      AND crt.product_key=cp.product_key AND crt.content_key=cp.content_key AND crt.source_domain=cp.source_domain
    JOIN pdp_identity_listing pil ON pil.source_listing_ref=crt.source_listing_ref
      AND pil.merchant_id=cp.merchant_id AND pil.product_id=cp.source_product_id
      AND pil.identity_status='approved' AND pil.live_read_enabled AND NOT pil.review_required
      AND nullif(btrim(pil.sellable_item_group_id),'') IS NOT NULL
      AND crt.matched_sellable_item_group_id=pil.sellable_item_group_id
    JOIN index_pipeline_state ips ON ips.content_key=cp.content_key AND ips.serving_eligible
    JOIN catalog_merchants cm ON cm.merchant_id=cp.merchant_id AND cm.status='active'
    JOIN merchant_stores ms ON ms.merchant_id=cp.merchant_id AND ms.platform=cp.platform
      AND ms.status='active' AND lower(btrim(ms.domain))=lower(cp.source_domain)
    JOIN LATERAL (
      SELECT src.*, count(*) OVER () AS registrations FROM (
        SELECT source_id, status, source_kind, consent_ref, capabilities_json, source_config_json FROM commerce_index_sources
         WHERE merchant_id=cp.merchant_id AND integration_layer='catalog'
           AND provider=replace(lower(cp.platform), '-', '_') LIMIT 2
      ) src
    ) grant_src ON grant_src.registrations=1 AND grant_src.status='active' AND grant_src.source_kind='storefront'
      AND nullif(btrim(grant_src.consent_ref),'') IS NOT NULL
      AND (crt.source_id IS NULL OR crt.source_id=grant_src.source_id)
      AND grant_src.capabilities_json->'catalog_pull'='true'::jsonb
      -- A product may be public while a specific source agreement is more
      -- restrictive. Verify the entire recognized grant. Other contract
      -- shapes require their own policy before admitting any rows.
      AND (grant_src.source_config_json IS NULL OR (
        jsonb_typeof(grant_src.source_config_json)='object'
        AND grant_src.source_config_json - 'store_id' - 'allow_discovery'='{}'::jsonb
        AND (NOT grant_src.source_config_json ? 'allow_discovery'
          OR grant_src.source_config_json->'allow_discovery'='true'::jsonb)
        AND (NOT grant_src.source_config_json ? 'store_id'
          OR grant_src.source_config_json->'store_id'=to_jsonb(ms.store_id::text))))
    WHERE cp.catalog_track='internal_merchant' AND cp.truth_tier='primary'
      AND replace(lower(cp.platform), '-', '_')=ANY($2::text[])
      AND cp.pdp_scope='merchant_owned' AND cp.sync_status='live'
      AND cp.last_seen_in_sync_at<=statement_timestamp()
      AND cp.source_system IN ('products_cache','shopify_products_sync')
      AND (cp.source_system<>'shopify_products_sync' OR cp.platform='shopify')
      AND nullif(btrim(cp.source_ref),'') IS NOT NULL
      AND cp.product_key !~ '^ext:' AND cp.merchant_id !~ '^merch_obs_'
      AND NOT ${seedRoutedLaneSql('cp')} AND ${activeCatalogProductSourceWhere('cp','cm')}
      AND cp.suppressed_at IS NULL AND cp.suppression_reason IS NULL AND cp.excluded_by_admission_id IS NULL
      AND length(cp.title) BETWEEN 1 AND 255 AND length(cp.brand) BETWEEN 1 AND 128
      AND length(cp.canonical_url) BETWEEN 1 AND 2048
      AND public.seller_exclusion_for_product(cp.source_domain,cp.brand,cp.merchant_id) IS NULL
      AND public.seller_exclusion_for_row(cp.source_domain,cp.brand,$1,cp.merchant_id) IS NULL
      AND public.seller_exclusion_for_row(NULL,cp.brand,$1,cp.merchant_id) IS NULL
      AND NOT EXISTS (SELECT 1 FROM pdp_identity_override io WHERE io.source_listing_ref=pil.source_listing_ref AND io.active)
      AND NOT EXISTS (SELECT 1 FROM content_canonical_election e WHERE e.content_key=cp.content_key
                       AND e.canonical_sig_id IS DISTINCT FROM cp.pivota_signature_id)
      AND NOT EXISTS (SELECT 1 FROM catalog_source_quarantine q
        WHERE q.state='active' AND (q.expires_at IS NULL OR q.expires_at>statement_timestamp())
          AND ((q.match_type='merchant_platform' AND q.match_value=cp.merchant_id||':'||cp.platform)
            OR (q.match_type='source_system_ref' AND q.match_value=cp.source_system||':'||cp.source_ref)
            OR (q.match_type='domain' AND regexp_replace(lower(btrim(q.match_value)),'^www[.]','')=
                                         regexp_replace(lower(cp.source_domain),'^www[.]',''))))
    LIMIT ${CANDIDATES + 2}`;

function publicText(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[<>\p{C}]|:\/\/|\S@\S/u.test(value);
}

function project(r, market, currency) {
  const host = storefrontHost(r.canonical_url);
  if (!host || host !== r.source_domain?.toLowerCase() || typeof r.product_id !== 'string' || !SIGNATURE.test(r.product_id)
      || !publicText(r.title, 255) || !publicText(r.brand, 128)
      || !Array.isArray(r.markets) || r.markets.length !== 3
      || r.markets.some(m => m !== null && m !== market)
      || !Array.isArray(r.offers) || !r.offers.length || r.offers.length > MAX_OFFERS) return null;
  const prices = new Set();
  const availability = new Set();
  let stated = true;
  for (const o of r.offers) {
    if (!o || o.eligible !== true || o.market !== market || o.currency !== currency
        || (o.stated_market !== null && o.stated_market !== market)
        || !Number.isFinite(o.amount) || o.amount <= 0 || o.amount >= 1e10
        || (['JPY','KRW'].includes(currency) && !Number.isInteger(o.amount))) return null;
    // Synced US rows may only carry the legacy column default (ADR-024).
    // They can identify a product, but do not attest to US price or stock.
    if (o.provenance === 'platform_default_unknown'
        || (o.stated_market !== market && !r.markets.includes(market)
          && o.provenance !== 'merchant_store_view' && market === 'US')) stated = false;
    prices.add(o.amount);
    const stock = normalizeAvailability(o.availability);
    const quantity = o.inventory_quantity;
    availability.add(quantity === null || (Number.isSafeInteger(quantity) && quantity >= 0
      && (quantity > 0) === (stock === IN_STOCK)) ? stock : null);
  }
  if (!stated && market !== 'US') return null;
  const trust = deriveTrust(rowToPolicyInputs({ ...r, row_has_priced_offer: true }, [], r.checked_at));
  if (trust.serving_decision !== 'public' || trust.freshness_state !== 'fresh'
      || trust.source_lifecycle_state !== 'active') return null;
  const result = { product_id: r.product_id, title: r.title.trim(), brand: r.brand.trim(), product_url: r.canonical_url };
  if (stated && prices.size === 1) {
    result.price = prices.values().next().value;
    result.currency = currency;
  }
  if (stated && availability.size === 1) {
    const stock = availability.values().next().value;
    if (stock === IN_STOCK || stock === OUT_OF_STOCK) result.availability = stock;
  }
  return result;
}

function createOpenDiscoveryCatalog({ queryWithBudget }) {
  if (typeof queryWithBudget !== 'function') throw new TypeError('A bounded catalog query is required');
  return async function openCatalog(args) {
    const { tool, market = 'US', page_size: size = 5 } = args || {};
    const currency = currencyForBuyerRegion(market);
    if (!currency || typeof market !== 'string' || !/^[A-Z]{2}$/.test(market) || !Number.isInteger(size) || size < 1 || size > 10) return [];
    const binds = [market, PROVIDERS];
    const plan = candidateQuery(args || {}, binds);
    if (!plan) return [];
    const result = await queryWithBudget('WITH candidates AS MATERIALIZED (' + plan.sql + ') ' + PROOF_SQL,
      binds, { timeoutMs: 750 });
    if (!Array.isArray(result?.rows)) throw new Error('Open catalog unavailable');
    if (result.rows.length > CANDIDATES + 1) return [];
    const seen = new Set();
    const items = [];
    for (const row of result.rows) {
      if (seen.has(row.product_id)) return [];
      seen.add(row.product_id);
      const item = project(row, market, currency);
      if (item) items.push(item);
    }
    if (tool === 'get_product' || tool === 'read_storefront_product') {
      if (result.rows.length !== 1 || items.length !== 1) return [];
      return (tool === 'get_product' ? items[0].product_id === args.product_id
        : items[0].product_url === args.product_url) ? items : [];
    }
    if (tool === 'get_alternatives') {
      if (!items.some(p => p.product_id === args.product_id)) return [];
      return items.filter(p => p.product_id !== args.product_id)
        .sort((a, b) => a.product_id.localeCompare(b.product_id)).slice(0, size);
    }
    return items.filter(p => {
      const words = new Set(tokens(p.brand + ' ' + p.title));
      const title = ' ' + tokens(p.title).join(' ') + ' ';
      return plan.words.every(word => words.has(word)) && plan.shades.every(shade => title.includes(shade));
    }).sort((a, b) => {
      const exact = p => tokens(p.title).join(' ') === plan.words.join(' ');
      return Number(exact(b)) - Number(exact(a)) || a.product_id.localeCompare(b.product_id);
    }).slice(0, size);
  };
}

module.exports = { createOpenDiscoveryCatalog };
