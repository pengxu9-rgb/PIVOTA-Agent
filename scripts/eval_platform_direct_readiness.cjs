#!/usr/bin/env node
'use strict';

// Platform-direct transaction readiness evaluation harness.
// Evaluates discovery -> canonical platform_direct OFFER_BINDING -> live verification ->
// non-charging AgenPaz prepare_purchase readiness across:
//   1. Shopify Global Catalog API (`shopify_global_catalog`)
//   2. Legacy crawled products (`external_product_seeds` & mirrored `external_seed`)
//   3. UCP platform feeds (`shopline`, `shoplazza`, `dhgate`)
//
// Modes:
//   --mode offline (default) : Deterministic offline verification & negative controls (zero network).
//   --mode mcp               : Read-only live/staging MCP JSON-RPC probe (`search_catalog` + optional
//                              non-charging `prepare_purchase`). NEVER calls `start_purchase`.
//   --mode db                : Single READ ONLY Postgres audit of platform-direct eligible legacy
//                              crawled products and UCP feed snapshots.

const fs = require('node:fs');
const assert = require('node:assert/strict');
const {
  searchCatalogByName,
  getOfferBinding,
  evaluateOfferForAgenPazPreview,
  LIVE_PRICE_FLAG,
} = require('../src/services/catalogNameSearch');
const {
  buildOfferBindingFromGlobalCatalogItem,
  buildOfferBindingFromUcpFeedRecord,
  reconcileOfferBindingAfterVerification,
} = require('../src/services/catalogOfferBinding');

const DEFAULT_LIVE_QUERIES = [
  { label: 'en_blush', query: 'Rare Beauty Soft Pinch Liquid Blush', market: 'US', currency: 'USD' },
  { label: 'en_lip_balm_filtered', query: 'Cocokind mini lip balm kit', market: 'US', currency: 'USD', in_stock_only: true, price_max: 50 },
  { label: 'zh_serum_filtered', query: '保湿精华 30毫升', market: 'US', currency: 'USD', in_stock_only: true, price_max: 80 },
  { label: 'ja_cable_filtered', query: 'USB-C ケーブル', market: 'US', currency: 'USD', in_stock_only: true, price_max: 50 },
  { label: 'ko_sunscreen_filtered', query: '선크림 SPF 50', market: 'US', currency: 'USD', in_stock_only: true, price_max: 60 },
];

function parseArgs(argv) {
  const out = {
    mode: 'offline',
    mcpUrl: process.env.MCP_URL || '',
    apiKey: process.env.MCP_API_KEY || process.env.PIVOTA_AGENT_API_KEY || '',
    databaseUrl: process.env.DATABASE_URL || '',
    queriesPath: '',
    preparePurchase: false,
    maxPreviews: 3,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') out.mode = argv[++i] || 'offline';
    else if (arg === '--mcp-url') out.mcpUrl = argv[++i] || '';
    else if (arg === '--api-key') out.apiKey = argv[++i] || '';
    else if (arg === '--database-url') out.databaseUrl = argv[++i] || '';
    else if (arg === '--queries') out.queriesPath = argv[++i] || '';
    else if (arg === '--prepare-purchase') out.preparePurchase = true;
    else if (arg === '--max-previews') out.maxPreviews = Math.max(0, Math.min(20, Number(argv[++i]) || 3));
  }
  return out;
}

async function runOfflineMode() {
  const nowIso = '2026-12-31T12:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const freshIso = '2026-12-31T11:58:00.000Z';
  const expiresIso = '2026-12-31T12:08:00.000Z';
  const results = [];

  const verifyOk = (binding, price) => reconcileOfferBindingAfterVerification(
    binding,
    {
      price,
      currency: 'USD',
      in_stock: true,
      price_source: 'merchant_live',
      merchant_price_verified: true,
      stock_verified: true,
      live_read: {
        status: 'verified',
        variant_id: binding.source_variant_id,
        available: true,
        checked_at: freshIso,
        fresh_until: expiresIso,
      },
    },
    { nowMs },
  );

  // 1. Shopify Global Catalog API
  const gcBinding = buildOfferBindingFromGlobalCatalogItem(
    {
      source: 'shopify_global_catalog',
      merchant_domain: 'www.cocokind.com',
      product_url: 'https://www.cocokind.com/products/mini-lip-balm-kit-new',
      shcgid: 'shcg_demo',
      shclid: 'shcl_demo',
    },
    {
      shopify_variant_id: 'gid://shopify/ProductVariant/45833427091632',
      product_url: 'https://www.cocokind.com/products/mini-lip-balm-kit-new?variant=45833427091632',
      catalog_list_price: { amount: 18, currency: 'USD' },
      catalog_available: true,
    },
    { servingMarket: 'US', servingCurrency: 'USD' },
  );
  const gcUnverified = evaluateOfferForAgenPazPreview(gcBinding, { nowMs });
  const gcVerified = evaluateOfferForAgenPazPreview(verifyOk(gcBinding, 18), { nowMs });
  assert.equal(gcUnverified.eligible, false);
  assert.equal(gcVerified.eligible, true);
  assert.equal(gcVerified.preview_request.item_source, 'cart_link');
  results.push({
    source: 'shopify_global_catalog',
    binding_mode: gcBinding.binding_mode,
    unverified_blocked: !gcUnverified.eligible,
    verified_preview_ready: gcVerified.eligible,
    preview_item_source: gcVerified.preview_request.item_source,
  });

  // 2. Legacy crawled products (unlinked external_product_seeds + multilingual CJK + filters)
  const seedSearch = await searchCatalogByName(
    { query: '保湿精华 30毫升', market: 'US', page_size: 10, in_stock_only: true, price_max: 30 },
    {
      env: { NAME_SEARCH_SEED_TRANSLATION_ENABLED: '1', [LIVE_PRICE_FLAG]: '1' },
      now: () => nowMs,
      translateCatalogIntent: () => 'hydrating serum 30 ml',
      queryWithBudget: (sql) => {
        if (sql.includes("'external_product_seeds'::text AS source_table")) {
          return {
            rows: [{
              source_table: 'external_product_seeds',
              id: 'eps_1',
              external_product_id: 'ext_1',
              title: 'Daily Hydrating Serum 30 ml',
              domain: 'www.rarebeauty.com',
              canonical_url: 'https://www.rarebeauty.com/products/hydrating-serum?variant=43734829564039',
              destination_url: 'https://www.rarebeauty.com/products/hydrating-serum?variant=43734829564039',
              price: 25,
              currency: 'USD',
              market: 'US',
              availability: 'in_stock',
              attached_variant_id: '43734829564039',
              seed_data: {
                brand: 'Rare Beauty',
                variants: [{ variant_id: '43734829564039', price: 25, currency: 'USD', availability: 'in_stock' }],
              },
            }],
          };
        }
        return { rows: [] };
      },
      overlayLivePrices: async ({ products }) => ({
        products: products.map((p) => ({
          ...p,
          price: 25,
          currency: 'USD',
          in_stock: true,
          price_source: 'merchant_live',
          merchant_price_verified: true,
          stock_verified: true,
          live_read: {
            status: 'verified',
            variant_id: '43734829564039',
            available: true,
            checked_at: freshIso,
            fresh_until: expiresIso,
          },
        })),
        metadata: { live_merchant_price: { verified_count: 1 } },
      }),
    },
  );
  assert.equal(seedSearch.products.length, 1);
  const seedBinding = getOfferBinding(seedSearch.products[0]);
  const seedPreview = evaluateOfferForAgenPazPreview(seedSearch.products[0], { nowMs });
  assert.equal(seedPreview.eligible, true);
  results.push({
    source: 'legacy_external_seed',
    binding_mode: seedBinding.binding_mode,
    multilingual_filter_match: seedSearch.products.length === 1,
    verified_preview_ready: seedPreview.eligible,
    preview_item_source: seedPreview.preview_request.item_source,
  });

  // 3. UCP platform feeds (SHOPLINE, Shoplazza, DHgate)
  for (const [platform, rec] of [
    ['shopline', {
      merchant_domain: 'store.myshopline.com',
      product_url: 'https://store.myshopline.com/products/serum-30ml?sku=123456789012345678901',
      price: 22,
      currency: 'USD',
      market: 'US',
    }],
    ['shoplazza', {
      merchant_domain: 'store.shoplazza.example',
      product_url: 'https://store.shoplazza.example/products/cream?variant=12345678-1234-1234-1234-1234567890ab',
      price: 19,
      currency: 'USD',
      market: 'US',
    }],
    ['dhgate', {
      merchant_domain: 'www.dhgate.com',
      product_url: 'https://www.dhgate.com/product/usb-c-hub-65w/987654321.html',
      source_variant_id: 'dh_sku_98765',
      price: 15,
      currency: 'USD',
      market: 'US',
    }],
  ]) {
    const binding = buildOfferBindingFromUcpFeedRecord(rec, { platform, servingMarket: 'US', servingCurrency: 'USD' });
    const unverified = evaluateOfferForAgenPazPreview(binding, { nowMs });
    const verified = evaluateOfferForAgenPazPreview(verifyOk(binding, rec.price), { nowMs });
    assert.equal(unverified.eligible, false);
    assert.equal(verified.eligible, true);
    results.push({
      source: `ucp_feed_${platform}`,
      binding_mode: binding.binding_mode,
      unverified_blocked: !unverified.eligible,
      verified_preview_ready: verified.eligible,
      preview_item_source: verified.preview_request.item_source,
    });
  }

  return { mode: 'offline', ok: true, sources_tested: results.length, results };
}

async function callMcpTool(mcpUrl, apiKey, id, name, args) {
  if (name === 'start_purchase' || name === 'create_order' || name === 'submit_payment') {
    throw new Error(`Refused charging/mutating tool in readiness harness: ${name}`);
  }
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  const contentText = body?.result?.content?.[0]?.text;
  const parsed = contentText ? JSON.parse(contentText) : body;
  return { httpStatus: res.status, isError: Boolean(body?.result?.isError || body?.error), payload: parsed };
}

async function runMcpMode(opts) {
  if (!opts.mcpUrl) throw new Error('--mcp-url (or MCP_URL) is required in --mode mcp');
  const queries = opts.queriesPath
    ? JSON.parse(fs.readFileSync(opts.queriesPath, 'utf8'))
    : DEFAULT_LIVE_QUERIES;
  const report = [];
  let previewsRun = 0;

  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i];
    const searchArgs = {
      query: q.query,
      market: q.market || 'US',
      currency: q.currency || 'USD',
      page_size: q.page_size || 10,
      ...(q.in_stock_only != null ? { in_stock_only: q.in_stock_only } : {}),
      ...(q.price_max != null ? { price_max: q.price_max } : {}),
      ...(q.price_min != null ? { price_min: q.price_min } : {}),
    };
    const started = Date.now();
    const search = await callMcpTool(opts.mcpUrl, opts.apiKey, i + 1, 'search_catalog', searchArgs);
    const latencyMs = Date.now() - started;
    const ownProducts = Array.isArray(search.payload?.products) ? search.payload.products : [];
    const globalItems = Array.isArray(search.payload?.shopify_catalog_results) ? search.payload.shopify_catalog_results : [];

    const entry = {
      label: q.label || `q_${i + 1}`,
      http_status: search.httpStatus,
      is_error: search.isError,
      latency_ms: latencyMs,
      own_catalog_count: ownProducts.length,
      shopify_global_catalog_count: globalItems.length,
      preview: null,
    };

    if (opts.preparePurchase && previewsRun < opts.maxPreviews && !search.isError) {
      let candidate = null;
      if (globalItems.length > 0) {
        const first = globalItems[0];
        const v = Array.isArray(first.catalog_variants) ? first.catalog_variants[0] : null;
        const binding = buildOfferBindingFromGlobalCatalogItem(first, v, {
          servingMarket: searchArgs.market,
          servingCurrency: searchArgs.currency,
        });
        if (binding?.product_url && binding?.source_variant_id) {
          candidate = {
            source: 'shopify_global_catalog',
            product_url: binding.product_url,
            variant_id: binding.source_variant_id,
            market_country: searchArgs.market,
          };
        }
      } else if (ownProducts.length > 0) {
        const p = ownProducts[0];
        const url = p.destination_url || p.canonical_url || p.product_url || p.url;
        const variantId = p.source_variant_id || p.variant_id;
        if (url && variantId) {
          candidate = {
            source: p.source || 'legacy_catalog',
            product_url: url,
            variant_id: String(variantId).replace(/^gid:\/\/shopify\/ProductVariant\//, ''),
            market_country: searchArgs.market,
          };
        }
      }
      if (candidate) {
        previewsRun += 1;
        const prep = await callMcpTool(opts.mcpUrl, opts.apiKey, 1000 + previewsRun, 'prepare_purchase', {
          product_url: candidate.product_url,
          variant_id: candidate.variant_id,
          market_country: candidate.market_country,
          quantity: 1,
        });
        entry.preview = {
          source: candidate.source,
          http_status: prep.httpStatus,
          is_error: prep.isError,
          status: prep.payload?.status || prep.payload?.kind || prep.payload?.error_code || null,
        };
      }
    }
    report.push(entry);
  }
  return { mode: 'mcp', ok: true, queries_run: report.length, previews_run: previewsRun, results: report };
}

async function runDbMode(opts) {
  if (!opts.databaseUrl) throw new Error('--database-url (or DATABASE_URL) is required in --mode db');
  // eslint-disable-next-line global-require
  const { Client } = require('pg');
  const client = new Client({ connectionString: opts.databaseUrl, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const summary = {};
    const legacyCatalog = await client.query(`
      SELECT
        count(*) FILTER (WHERE p.suppressed_at IS NULL AND p.suppression_reason IS NULL AND coalesce(p.sync_status, 'live') = 'live') AS live_products,
        count(*) FILTER (WHERE p.platform = 'external_seed' AND p.suppressed_at IS NULL AND coalesce(p.sync_status, 'live') = 'live') AS live_external_seed_products
      FROM catalog_products p
    `);
    summary.catalog_products = legacyCatalog.rows[0];

    const platformOffers = await client.query(`
      SELECT
        coalesce(p.platform, 'unknown') AS platform,
        count(*) AS active_offers,
        count(*) FILTER (WHERE COALESCE(o.merchant_effective_price, o.list_price) > 0 AND nullif(trim(coalesce(o.currency, '')), '') IS NOT NULL) AS priced_offers,
        count(*) FILTER (WHERE s.source_variant_id IS NOT NULL AND s.source_variant_id <> '' AND s.source_variant_id <> 'default' AND s.sku_key NOT LIKE '%::canonical') AS variant_aligned_offers,
        count(*) FILTER (WHERE coalesce(p.canonical_url, p.pivota_canonical_url) ~ '^https://') AS https_url_offers
      FROM catalog_offers o
      JOIN catalog_products p ON p.product_key = o.product_key
      LEFT JOIN catalog_skus s ON s.sku_key = o.sku_key
      WHERE o.suppressed_at IS NULL AND o.suppression_reason IS NULL
        AND p.suppressed_at IS NULL AND p.suppression_reason IS NULL
        AND coalesce(p.sync_status, 'live') = 'live'
      GROUP BY 1
      ORDER BY 2 DESC
    `);
    summary.active_offers_by_platform = platformOffers.rows;

    const ucpTable = await client.query("SELECT to_regclass('public.ucp_feed_polls') AS tbl");
    if (ucpTable.rows[0]?.tbl) {
      const ucpFeeds = await client.query(`
        SELECT p.source, p.mode, p.last_status, count(r.product_id) AS active_records
        FROM public.ucp_feed_polls p
        LEFT JOIN public.ucp_feed_snapshots s ON s.source = p.source AND s.active AND NOT s.merchant_feed
        LEFT JOIN public.ucp_feed_records r ON r.source = s.source AND r.feed = s.feed AND r.snapshot_id = s.snapshot_id
        GROUP BY 1, 2, 3
        ORDER BY 1
      `);
      summary.ucp_platform_feeds = ucpFeeds.rows;
    } else {
      summary.ucp_platform_feeds = [];
    }
    await client.query('COMMIT');
    return { mode: 'db', ok: true, summary };
  } finally {
    await client.end();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let out;
  if (opts.mode === 'offline') out = await runOfflineMode();
  else if (opts.mode === 'mcp') out = await runMcpMode(opts);
  else if (opts.mode === 'db') out = await runDbMode(opts);
  else throw new Error(`Unknown --mode: ${opts.mode} (expected offline | mcp | db)`);
  console.log(JSON.stringify(out, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack || String(err));
    process.exitCode = 1;
  });
}

module.exports = { runOfflineMode, runMcpMode, runDbMode, DEFAULT_LIVE_QUERIES };
