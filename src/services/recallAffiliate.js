'use strict';

const { activeCatalogProductSourceWhere, externalOrAttachedSeedUnavailableWhere } = require('./activeCatalogSourceSql');
const { deriveTrust } = require('./catalogTrustPolicy');
const { LINK_TRUST_JOIN_SQL, QUARANTINE_SQL, rowToPolicyInputs } = require('./catalogRowTrustUpserter');
const { storedSource } = require('./recallStoredSource');
const { resolveServingCurrency } = require('./buyerMarket');
const { isSandbox } = require('../config/platform');

// The backend's retailer_ingest/affiliate_feed.py writes the same catalog as
// other retailer jobs. A feed stamp alone cannot grant distribution.
// An explicit job binding must match the operator grant and the live registry.
// canonical_url is the seller page and dedupe key. The network redirect in
// destination_url cannot establish the seller identity or product page.
// A feed stamp is not a live read, so it cannot supply public price evidence
// to catalog_row_trust. Keep pipeline eligibility and seller checks for links.
const SQL = `
WITH rights AS MATERIALIZED (
  SELECT r.id, r.network, r.advertiser_id, g.domain
  FROM jsonb_to_recordset($5::jsonb) AS g(program_id text, network text, advertiser_id text, domain text)
  JOIN affiliate_programs r ON r.id = g.program_id AND r.network = g.network
    AND r.advertiser_id = g.advertiser_id
  WHERE r.status = 'approved' AND r.live_at IS NOT NULL AND r.live_at <= now()
    AND r.software_publishers_allowed = 'allowed' AND r.revenue_share_allowed = 'allowed'
    AND r.publisher_id_links_live IS TRUE AND jsonb_typeof(r.merchant_domains::jsonb) = 'array'
    AND r.merchant_domains::jsonb @> jsonb_build_array(g.domain)
), matches AS MATERIALIZED (
  SELECT p.product_key, p.title, p.source_product_id, p.brand, o.merchant_id, o.market,
         p.merchant_id AS product_merchant_id, o.source_domain AS merchant_domain,
         o.offer_payload->>'canonical_url' AS product_url
  FROM catalog_products p
  JOIN index_pipeline_state ips ON ips.content_key = p.content_key AND ips.serving_eligible
  JOIN catalog_merchants m ON m.merchant_id = p.merchant_id AND m.status IN ('active', 'observed')
  JOIN catalog_skus s ON s.product_key = p.product_key AND s.suppressed_at IS NULL
  JOIN catalog_offers o ON o.sku_key = s.sku_key AND o.product_key = p.product_key
    AND o.source_domain = p.source_domain AND o.suppressed_at IS NULL
  JOIN catalog_merchants om ON om.merchant_id = o.merchant_id AND om.status IN ('active', 'observed')
  JOIN rights r ON r.domain = o.source_domain AND o.offer_payload->'affiliate_binding' =
    jsonb_build_object('program_id', r.id, 'network', r.network, 'advertiser_id', r.advertiser_id, 'market', $2::text)
  WHERE lower(coalesce(p.title, '')) LIKE lower($1)
    AND p.platform = 'external_seed' AND p.source_system = 'catalog_enrichment_agent_v1'
    AND o.source_system = p.source_system AND o.offer_payload->>'domain' = r.domain
    AND p.canonical_url = o.offer_payload->>'canonical_url'
    AND s.merchant_id = p.merchant_id AND s.source_domain = r.domain
    AND p.suppression_reason IS NULL AND o.suppression_reason IS NULL AND s.suppression_reason IS NULL
    AND nullif(btrim(p.brand), '') IS NOT NULL
    AND o.offer_payload->>'validated_at' = 'affiliate_feed:' || r.network
    AND p.suppressed_at IS NULL AND p.sync_status = 'live'
    AND ${activeCatalogProductSourceWhere('p', 'm')}
    ${externalOrAttachedSeedUnavailableWhere}
    AND o.offer_type = 'retailer' AND o.offer_mode = 'redirect'
    AND o.market = $2 AND o.currency = $3
    AND p.excluded_by_admission_id IS NULL AND o.excluded_by_admission_id IS NULL
), sellers AS MATERIALIZED (
  -- The product and offer can have distinct merchants. Check both ID
  -- fallbacks as well as the domain once per unique admission tuple.
  SELECT DISTINCT merchant_domain, brand, market, merchant_id, product_merchant_id FROM matches
), candidates AS (
  SELECT DISTINCT p.product_key, p.source_product_id, p.title, p.merchant_domain, p.product_url, p.brand,
         similarity(lower(p.title), lower($4)) AS relevance
  FROM matches p
  -- Hash the admitted tuples once. Arrays preserve NULL brands and merchant ids
  -- without equating them to empty strings or exposing a partial seller match.
  WHERE (ARRAY[p.merchant_domain, p.brand, p.market, p.merchant_id, p.product_merchant_id]::text[] IN (
    SELECT ARRAY[merchant_domain, brand, market, merchant_id, product_merchant_id]::text[] FROM sellers
    WHERE public.seller_exclusion_for_row(merchant_domain, brand, market, merchant_id) IS NULL
      AND public.seller_exclusion_for_row(NULL, brand, market, merchant_id) IS NULL
      AND public.seller_exclusion_for_row(NULL, brand, market, product_merchant_id) IS NULL
  )) IS TRUE
  ORDER BY relevance DESC, p.title, p.merchant_domain, p.product_url, p.product_key
  LIMIT 20
), external_product_seeds AS MATERIALIZED (
  -- Scope the shared trust join to every seed for the shortlist. Include both
  -- identity routes before picking a winner, including all minted siblings.
  SELECT id, external_product_id, status, domain, attached_product_key, updated_at, created_at, seed_kind
  FROM external_product_seeds
  WHERE external_product_id = ANY(ARRAY(SELECT source_product_id FROM candidates))
     OR attached_product_key = ANY(ARRAY(SELECT product_key FROM candidates))
), policy_inputs AS MATERIALIZED (
  ${LINK_TRUST_JOIN_SQL}
  WHERE cp.product_key IN (SELECT product_key FROM candidates)
)
SELECT c.title, c.merchant_domain, c.product_url, c.brand, t.*,
       (SELECT COALESCE(json_agg(q), '[]'::json) FROM (${QUARANTINE_SQL}) q) AS active_quarantines
FROM candidates c JOIN policy_inputs t USING (product_key)
WHERE t.eps_status = 'active' AND t.eps_domain = c.merchant_domain
  AND t.pdp_seed_route_ok AND t.identity_status = 'approved' AND t.live_read_enabled
  AND t.review_required IS FALSE
ORDER BY c.relevance DESC, c.title, c.merchant_domain, c.product_url, c.product_key`;

// A stored decision can stop at OFFER_PRICE_MISSING before checking moderation,
// test merchants or identity coverage. Re-evaluate with the same non-price inputs.
function eligibleLink(row) {
  if (!row.product_key || !Array.isArray(row.active_quarantines)) return false;
  const inputs = rowToPolicyInputs(row, row.active_quarantines, new Date());
  return deriveTrust(inputs).serving_decision === 'public';
}

// The registry records global approvals, not the markets and agents a
// distribution agreement covers. Require both. No inferred subdomains.
function grantsFor(env, agentId, market) {
  const agents = env.MCP_FEDERATED_DISCOVERY_AGENT_IDS;
  const raw = env.RECALL_AFFILIATE_GRANTS_JSON;
  if (env.RECALL_SOURCE_AFFILIATE !== 'on' || isSandbox(env)
      || typeof agentId !== 'string' || !/^agent_[0-9a-f]{8,64}$/.test(agentId)
      || typeof agents !== 'string' || agents.length > 8192 || !agents.split(',').some(v => v.trim() === agentId)
      || typeof market !== 'string' || !/^[A-Z]{2}$/.test(market) || !resolveServingCurrency(market)
      || typeof raw !== 'string' || Buffer.byteLength(raw) > 32768) return [];
  let rows;
  try { rows = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(rows) || rows.length > 256) return [];
  const grants = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6 || row[0] !== agentId || row[5] !== market
        || !row.every(value => typeof value === 'string')) continue;
    const [, program_id, network, advertiser_id, domain] = row;
    if (!/^afp_[a-f0-9]{24}$/.test(program_id) || !/^[a-z][a-z0-9_]{0,31}$/.test(network)
        || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(advertiser_id)
        || domain.length > 253 || domain.startsWith('www.')
        || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) continue;
    grants.push({ program_id, network, advertiser_id, domain });
  }
  return grants;
}

function publicListing(link) {
  let path;
  try { path = decodeURIComponent(new URL(link.product_url).pathname); } catch { return null; }
  if (/[\\?#;%\x00-\x1f\x7f]/.test(path)
      || /\/(cart|checkout[s]?|account|orders?|sessions?|payments?|login|token|admin|private|redirect|out|click|track)(?:\/|$)/i.test(path)) return null;
  return link;
}

// getAgent is supplied by the private caller context only. The old source
// had no authenticated agent, so it remains dark even if the feed flag is on.
function createAffiliateSource(queryWithBudget, env = process.env, getAgent = () => null) {
  const source = storedSource({
    name: 'affiliate', sql: SQL, env,
  });
  return {
    name: source.name, kind: source.kind, timeoutMs: source.timeoutMs,
    enabled: args => source.enabled(args) && (args === undefined
      ? Boolean(getAgent()) : grantsFor(env, getAgent(), args.market).length > 0),
    search: args => readAffiliate(args, { queryWithBudget, env, agentId: getAgent(), federated: false }),
  };
}

async function readAffiliate({ query, market, signal }, { queryWithBudget, env, agentId, federated }) {
  const grants = grantsFor(env, agentId, market);
  if (!grants.length || signal?.aborted) return [];
  const authorized = JSON.stringify(grants);
  const source = storedSource({
    name: 'affiliate', sql: SQL, env,
    scope: () => [authorized],
    async queryWithBudget(...args) {
      const { rows } = await queryWithBudget(...args);
      if (signal?.aborted || authorized !== JSON.stringify(grantsFor(env, agentId, market))) return { rows: [] };
      return { rows: rows.filter(eligibleLink) };
    },
  });
  return source.searchMapped({ query, market, signal }, (candidate, row) => {
    const link = publicListing(candidate);
    if (!link || !federated) return link;
    if (typeof row.brand !== 'string' || !row.brand.trim()) return null;
    const { title, merchant_domain, product_url } = link;
    return { title, merchant_domain, product_url, brand: row.brand.trim().slice(0, 200), source: 'affiliate' };
  });
}

async function searchApprovedAffiliate({ query, market, currency, limit = 10, signal, agentId },
  { queryWithBudget, env = process.env }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || typeof market !== 'string'
      || !currency || currency !== resolveServingCurrency(market)) return [];
  const rows = await readAffiliate({ query, market, signal }, { queryWithBudget, env, agentId, federated: true });
  return rows.slice(0, Math.min(limit, 20));
}

module.exports = { createAffiliateSource, searchApprovedAffiliate };
