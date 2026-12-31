'use strict';

const { isSandbox } = require('../config/platform');
const { resolveSearchQueryMaxChars } = require('../findProductsMulti/queryLengthLimit');
const { resolveServingCurrency } = require('./buyerMarket');
const { storedSource, productLink } = require('./recallStoredSource');
const { AGENT_SLUG_RE, destinationMatchesScope, validateShoplineDestination } = require('./shoplineAttribution');

const SHOPLINE_SCOPED = Symbol.for('pivota.recall.shoplineScoped');
const SHOPLINE_META = Symbol.for('pivota.recall.shoplineMeta');
const RESERVED_SCOPED_PREFIX = 'shopline-us:';
const AGENT_ID_RE = /^agent_[0-9a-f]{8,64}$/;
const MAX_BINDINGS_BYTES = 32768;
const MAX_BINDINGS = 64;
const DEFAULT_MAX_AUTH_AGE_SECONDS = 86400;
const MIN_AUTH_AGE_SECONDS = 60;
const MAX_AUTH_AGE_SECONDS = 7 * 86400;

// Backend migration 335 keeps each granted copy separate. A source id names
// one entitlement and configuration. Require it explicitly, never discover
// sources or fall back to the example sandbox. Product.seller_domain is NULL
// today. Join its merchant id to the CURRENT merchant snapshot of that source.
// Missing seller, brand, page, currency or seller admission yields no link.
const LEGACY_SQL = `
  SELECT r.title, m.seller_domain AS merchant_domain,
         COALESCE(r.body->>'url', r.body #>> '{variants,0,url}') AS product_url
  FROM public.ucp_feed_polls p
  JOIN public.ucp_feed_snapshots s ON s.source = p.source AND s.active AND NOT s.merchant_feed
  JOIN public.ucp_feed_records r ON r.source = s.source AND r.feed = s.feed AND r.snapshot_id = s.snapshot_id
  JOIN public.ucp_feed_snapshots ms ON ms.source = s.source AND ms.active AND ms.merchant_feed
  JOIN public.ucp_feed_merchants m ON m.source = ms.source AND m.feed = ms.feed
    AND m.snapshot_id = ms.snapshot_id AND m.merchant_id = r.merchant_id
  WHERE p.source = $5 AND p.mode = 'on' AND p.last_status IN ('published', 'unchanged')
    AND p.last_success = p.updated_at AND p.next_at > now()
    AND s.market = $2 AND r.market = $2 AND s.currency = $3 AND r.currency = $3
    AND r.title ILIKE $1
    AND m.seller_domain IS NOT NULL AND (r.seller_domain IS NULL OR r.seller_domain = m.seller_domain)
    AND (SELECT d.show FROM public.seller_may_show(m.seller_domain,
         CASE WHEN jsonb_typeof(r.body->'brand') = 'string' THEN r.body->>'brand'
              WHEN jsonb_typeof(r.body #> '{brand,name}') = 'string' THEN r.body #>> '{brand,name}' END,
         r.market, NULL) d)
  ORDER BY similarity(lower(r.title), lower($4)) DESC, r.title, r.feed, r.product_id
  LIMIT 20`;

// Agent-scoped SHOPLINE copy query: binds the exact Agent source, verifies the matching
// Agent Profile recorded in poll state, enforces independent per-store freshness beneath
// a fully verified current merchant roster (full suppression on roster failure or stale
// grants; failed stores suppressed while healthy stores remain available), and projects
// non-price variant metadata only (never feed prices or stock).
const SCOPED_SQL = `
  SELECT r.title, m.name AS merchant_name, m.seller_domain AS merchant_domain,
         COALESCE(r.body->>'url', r.body #>> '{variants,0,url}') AS product_url,
         r.merchant_id, r.product_id, r.variant_ids, r.market, r.currency,
         p.next_at, s.published_at AS auth_verified_at, ms.published_at AS roster_verified_at,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'id', v->>'id', 'title', v->>'title', 'sku', v->>'sku', 'url', v->>'url'
          )), '[]'::jsonb)
          FROM jsonb_array_elements(COALESCE(r.body->'variants', '[]'::jsonb)) v) AS shopline_variants
  FROM public.ucp_feed_polls p
  JOIN public.ucp_feed_snapshots s ON s.source = p.source AND s.active AND NOT s.merchant_feed
  JOIN public.ucp_feed_records r ON r.source = s.source AND r.feed = s.feed AND r.snapshot_id = s.snapshot_id
  JOIN public.ucp_feed_snapshots ms ON ms.source = s.source AND ms.active AND ms.merchant_feed
  JOIN public.ucp_feed_merchants m ON m.source = ms.source AND m.feed = ms.feed
    AND m.snapshot_id = ms.snapshot_id AND m.merchant_id = r.merchant_id
  WHERE p.source = $5 AND p.mode = 'on' AND p.last_status IN ('published', 'unchanged', 'partial')
    AND p.next_at > now()
    AND p.validators->>'agent_profile' = $6
    AND (p.last_counts->'feeds'->ms.feed->>'status') IN ('published', 'unchanged')
    AND jsonb_typeof(ms.context->'authorized_feeds') = 'array'
    AND (ms.context->'authorized_feeds') @> to_jsonb(s.feed)
    AND COALESCE(s.context->>'last_attempt_failed', 'false') <> 'true'
    AND COALESCE(p.last_counts->'feeds'->s.feed->>'status', '') <> 'failed'
    AND s.published_at >= now() - ($7::bigint * interval '1 second')
    AND ms.published_at >= now() - ($7::bigint * interval '1 second')
    AND s.market = $2 AND r.market = $2 AND s.currency = $3 AND r.currency = $3
    AND r.title ILIKE $1
    AND m.seller_domain IS NOT NULL AND (r.seller_domain IS NULL OR r.seller_domain = m.seller_domain)
    AND (SELECT d.show FROM public.seller_may_show(m.seller_domain,
         CASE WHEN jsonb_typeof(r.body->'brand') = 'string' THEN r.body->>'brand'
              WHEN jsonb_typeof(r.body #> '{brand,name}') = 'string' THEN r.body #>> '{brand,name}' END,
         r.market, NULL) d)
  ORDER BY similarity(lower(r.title), lower($4)) DESC, r.title, r.feed, r.product_id
  LIMIT 20`;

function isReservedScopedSource(source) {
  return typeof source === 'string' && source.trim().toLowerCase().startsWith(RESERVED_SCOPED_PREFIX);
}

function validAuthAgeSeconds(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < MIN_AUTH_AGE_SECONDS || num > MAX_AUTH_AGE_SECONDS) return null;
  return num;
}

function validProfileUrl(profileUrl, slug) {
  if (typeof profileUrl !== 'string' || !profileUrl.trim()) return false;
  let parsed;
  try { parsed = new URL(profileUrl); } catch { return false; }
  return parsed.protocol === 'https:'
    && !parsed.username && !parsed.password && !parsed.port
    && !parsed.search && !parsed.hash
    && profileUrl === `${parsed.origin}/.well-known/ucp-agent-feed/${slug}`;
}

function validLookupEndpoint(endpoint) {
  if (endpoint === undefined || endpoint === null || endpoint === '') return true;
  if (typeof endpoint !== 'string') return false;
  let parsed;
  try { parsed = new URL(endpoint); } catch { return false; }
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port && !parsed.hash && parsed.pathname.length > 1;
}

function parseAgentBindings(env = process.env) {
  const raw = env?.RECALL_SHOPLINE_AGENT_SOURCES_JSON;
  if (typeof raw !== 'string' || !raw.trim() || Buffer.byteLength(raw, 'utf8') > MAX_BINDINGS_BYTES) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_BINDINGS) return null;

  const defaultMaxAge = validAuthAgeSeconds(env?.RECALL_SHOPLINE_MAX_AUTH_AGE_SECONDS, DEFAULT_MAX_AUTH_AGE_SECONDS);
  if (!defaultMaxAge) return null;

  const seenAgentMarket = new Set();
  const seenSources = new Set();
  const seenSlugs = new Set();
  const seenProfiles = new Set();
  const bindings = [];

  for (const row of parsed) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const { agent_id: agentId, slug, source, profile_url: profileUrl, market = 'US', enabled = false } = row;
    if (typeof enabled !== 'boolean') return null;
    if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) return null;
    if (typeof slug !== 'string' || !AGENT_SLUG_RE.test(slug)) return null;
    if (typeof market !== 'string' || market !== 'US') return null;
    if (typeof source !== 'string' || !new RegExp(`^shopline-us:${slug}:[a-z0-9_-]+$`).test(source)) return null;
    if (!validProfileUrl(profileUrl, slug)) return null;
    if (!validLookupEndpoint(row.lookup_endpoint)) return null;
    const maxAuthAge = validAuthAgeSeconds(row.max_auth_age_seconds, defaultMaxAge);
    if (!maxAuthAge) return null;

    const amKey = `${agentId}:${market}`;
    if (seenAgentMarket.has(amKey) || seenSources.has(source) || seenSlugs.has(slug) || seenProfiles.has(profileUrl)) {
      return null; // Fail closed on duplicate or conflicting bindings.
    }
    seenAgentMarket.add(amKey);
    seenSources.add(source);
    seenSlugs.add(slug);
    seenProfiles.add(profileUrl);

    bindings.push(Object.freeze({
      agent_id: agentId,
      slug,
      source,
      profile_url: profileUrl,
      market,
      enabled,
      max_auth_age_seconds: maxAuthAge,
      ...(typeof row.lookup_endpoint === 'string' && row.lookup_endpoint ? { lookup_endpoint: row.lookup_endpoint } : {}),
    }));
  }
  return bindings;
}

function resolveShoplineAgentBinding(env, agentId, market) {
  if (env?.RECALL_SOURCE_SHOPLINE !== 'on' || env?.RECALL_SHOPLINE_AGENT_SCOPED !== 'on' || isSandbox(env)) {
    return null;
  }
  if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) return null;
  if (typeof market !== 'string' || !/^[A-Z]{2}$/.test(market) || !resolveServingCurrency(market)) return null;
  const bindings = parseAgentBindings(env);
  if (!bindings) return null;
  const match = bindings.find((b) => b.agent_id === agentId && b.market === market);
  return match && match.enabled === true ? match : null;
}

function scopedModeConfigured(env = process.env) {
  return env?.RECALL_SHOPLINE_AGENT_SCOPED === 'on'
    || (typeof env?.RECALL_SHOPLINE_AGENT_SOURCES_JSON === 'string' && env.RECALL_SHOPLINE_AGENT_SOURCES_JSON.trim() !== '');
}

function sanitizeRowVariants(merchantDomain, rawVariants, market, currency) {
  if (!Array.isArray(rawVariants)) return [];
  const out = [];
  for (const v of rawVariants) {
    if (!v || typeof v !== 'object') continue;
    const id = typeof v.id === 'string' && v.id.trim() ? v.id.trim().slice(0, 200) : null;
    if (!id) continue;
    const rawValidated = typeof v.url === 'string' && v.url
      ? validateShoplineDestination(merchantDomain, v.url)
      : null;
    const validatedUrl = rawValidated && destinationMatchesScope(rawValidated, market, currency)
      ? rawValidated
      : null;
    out.push({
      id,
      ...(typeof v.title === 'string' && v.title.trim() ? { title: v.title.trim().slice(0, 300) } : {}),
      ...(typeof v.sku === 'string' && v.sku.trim() ? { sku: v.sku.trim().slice(0, 128) } : {}),
      ...(validatedUrl ? { url: validatedUrl } : {}),
    });
  }
  return out;
}

function createShoplineSource(queryWithBudget, env = process.env) {
  const legacy = storedSource({
    name: 'shopline',
    sql: LEGACY_SQL,
    queryWithBudget,
    env,
    scope: () => {
      if (scopedModeConfigured(env)) return null;
      const source = env.RECALL_SHOPLINE_SOURCE?.trim();
      if (!source || isReservedScopedSource(source)) return null;
      return [source];
    },
  });

  function enabled(args = {}, shoplineContext = null) {
    if (!legacy.enabled(args)) return false;
    if (scopedModeConfigured(env)) {
      const agentId = shoplineContext?.agentId;
      if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) return false;
      const market = typeof args?.market === 'string' ? args.market.toUpperCase() : 'US';
      return Boolean(resolveShoplineAgentBinding(env, agentId, market));
    }
    // Keep legacy flag check distinct from missing/reserved source checks (enforced in scope/search).
    return true;
  }

  async function search(args, shoplineContext = null) {
    if (!scopedModeConfigured(env)) {
      return legacy.search(args);
    }
    const { query, market, signal } = args || {};
    const agentId = shoplineContext?.agentId;
    if (signal?.aborted || typeof query !== 'string' || !query.trim()
        || query.trim().length > resolveSearchQueryMaxChars(env)
        || typeof market !== 'string' || !/^[A-Z]{2}$/.test(market)) return [];
    const currency = resolveServingCurrency(market);
    const binding = resolveShoplineAgentBinding(env, agentId, market);
    if (!currency || !binding) return [];

    const pattern = '%' + query.trim().replace(/[\\%_]/g, '\\$&') + '%';
    const { rows } = await queryWithBudget(
      SCOPED_SQL,
      [pattern, market, currency, query.trim(), binding.source, binding.profile_url, binding.max_auth_age_seconds],
      { timeoutMs: legacy.timeoutMs },
    );
    if (signal?.aborted || !Array.isArray(rows)) return [];

    return rows.map((row) => {
      if (typeof row?.title !== 'string' || !row.title.trim()) return null;
      // Validate the full SHOPLINE destination first (preserving short `?variant=456`, `?sku=456`, etc.
      // without relaxing recallStoredSource.js globally). Derive the canonical dedupe link from the
      // validated origin + path only so Shopify's 6-20 digit variant check cannot discard valid SHOPLINE rows.
      const rowMarket = row.market || binding.market;
      const rowCurrency = row.currency || currency;
      const rawDestination = validateShoplineDestination(row.merchant_domain, row.product_url);
      if (!rawDestination || !destinationMatchesScope(rawDestination, rowMarket, rowCurrency)) return null;
      let canonicalPage;
      try {
        const parsed = new URL(rawDestination);
        canonicalPage = `${parsed.origin}${parsed.pathname}`;
      } catch {
        return null;
      }
      const canonical = productLink(row.merchant_domain, canonicalPage);
      if (!canonical) return null;
      const merchantId = typeof row.merchant_id === 'string' && row.merchant_id.trim() ? row.merchant_id.trim() : null;
      const productId = typeof row.product_id === 'string' && row.product_id.trim() ? row.product_id.trim() : null;
      const variantIds = Array.isArray(row.variant_ids)
        ? row.variant_ids.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
        : [];
      if (!merchantId || !productId || !variantIds.length) return null;
      const variants = sanitizeRowVariants(canonical.merchant_domain, row.shopline_variants, rowMarket, rowCurrency);
      return {
        title: row.title.trim().slice(0, 300),
        merchant_domain: canonical.merchant_domain,
        product_url: canonical.product_url,
        ...(typeof row.merchant_name === 'string' && row.merchant_name.trim()
          ? { merchant_name: row.merchant_name.trim().slice(0, 200) }
          : {}),
        [SHOPLINE_META]: Object.freeze({
          scoped: true,
          agent_id: binding.agent_id,
          agent_slug: binding.slug,
          agent_profile: binding.profile_url,
          source_id: binding.source,
          merchant_id: merchantId,
          product_id: productId,
          variant_ids: Object.freeze(variantIds),
          variants: Object.freeze(variants),
          raw_destination_url: rawDestination,
          market: row.market || binding.market,
          currency: row.currency || currency,
          next_at: row.next_at ?? null,
          auth_verified_at: row.auth_verified_at || null,
          roster_verified_at: row.roster_verified_at || null,
          max_auth_age_seconds: binding.max_auth_age_seconds,
          ...(binding.lookup_endpoint ? { lookup_endpoint: binding.lookup_endpoint } : {}),
        }),
      };
    }).filter(Boolean);
  }

  return {
    name: legacy.name,
    kind: legacy.kind,
    timeoutMs: legacy.timeoutMs,
    [SHOPLINE_SCOPED]: true,
    enabled,
    search,
  };
}

module.exports = {
  createShoplineSource,
  resolveShoplineAgentBinding,
  parseAgentBindings,
  scopedModeConfigured,
  isReservedScopedSource,
  SHOPLINE_SCOPED,
  SHOPLINE_META,
  RESERVED_SCOPED_PREFIX,
  DEFAULT_MAX_AUTH_AGE_SECONDS,
};
