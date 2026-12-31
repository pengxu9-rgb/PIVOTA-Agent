'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./helpers/skuReview.cjs');
const {
  searchCatalogByName,
  OFFER_BINDING,
  getOfferBinding,
  evaluateOfferForAgenPazPreview,
  LIVE_PRICE_FLAG,
} = require('../src/services/catalogNameSearch');
const {
  reconcileOfferBindingAfterVerification,
  attachOfferBinding,
} = require('../src/services/catalogOfferBinding');
const { createUcpLiveOfferReader, STATUS } = require('../src/services/ucpLiveOfferRead');
const { overlayLiveMerchantSearchPrices } = require('../src/services/liveMerchantSearchPrice');

const NOW_ISO = '2026-12-31T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const FRESH_ISO = '2026-12-31T11:55:00.000Z';
const FUTURE_ISO = '2026-12-31T12:10:00.000Z';
const STALE_ISO = '2026-12-01T12:00:00.000Z';

const source = {
  product_key: 'p-1',
  merchant_id: 'merchant-A',
  source_product_id: '550',
  source_variant_id: '411',
  sku_key: 's-1',
  platform: 'shopify',
  brand: 'Northwind',
  title: 'Northwind AB-250 bottle blue 350 ml',
};

const titles = {
  'zh-Hans': '北风 AB-250 水杯 蓝色 350毫升',
  'zh-Hant': '北風 AB-250 水杯 藍色 350毫升',
  ja: 'ノース AB-250 水筒 青色 350ml',
  ko: '노스 AB-250 물병 파란색 350ml',
};

const baseRow = {
  ...source,
  offer_id: 'o-p-1',
  offer_market: 'US',
  source_domain: 'panel.example',
  source_table: 'catalog_products',
  currency: 'USD',
  evidence_market: 'US',
  store_bound: true,
  semantic_bound: true,
  vector_only: true,
  canonical_url: 'https://panel.example/products/bottle?variant=411',
  catalog_track: 'internal_merchant',
  is_first_party: true,
  price: 10,
  availability: 'in_stock',
  inventory_quantity: 10,
  price_checked_at: FRESH_ISO,
};

const shard = fixture({ market: 'US', currency: 'USD', revision: 'one', records: [{ ...source, titles }] });

async function searchLocalized({
  query = '水杯 蓝色 350毫升',
  rows = [baseRow],
  options = {},
  env = {},
  deps = {},
} = {}) {
  let evidenceCalls = 0;
  const sqlReads = [];
  const res = await searchCatalogByName(
    { query, market: 'US', page_size: 10, ...options },
    {
      env,
      now: () => NOW_MS,
      catalogProductEvidence: (parsed, scope) => {
        evidenceCalls += 1;
        return shard(parsed, scope);
      },
      queryWithBudget: (sql, binds) => {
        sqlReads.push({ sql, binds });
        if (sql.includes("'catalog_products'::text AS source_table")) return { rows };
        return { rows: [] };
      },
      ...deps,
    },
  );
  return { res, evidenceCalls, sqlReads };
}

test('multilingual localized retrieval survives in_stock_only, price_max, price_min, livePriceOn, and SEARCH_OLD_PRICE_WITHHOLD', async () => {
  for (const query of ['水杯 蓝色 350毫升', '水杯 藍色 350毫升', '水筒 青色 350ml', '물병 파란색 350ml']) {
    for (const [label, cfg] of [
      ['in_stock_only', { options: { in_stock_only: true } }],
      ['price_max=11', { options: { price_max: 11 } }],
      ['price_min=5&price_max=11&in_stock_only', { options: { price_min: 5, price_max: 11, in_stock_only: true } }],
      ['SEARCH_OLD_PRICE_WITHHOLD=shadow', { env: { SEARCH_OLD_PRICE_WITHHOLD: 'shadow' } }],
      ['SEARCH_OLD_PRICE_WITHHOLD=on+in_stock_only', { env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' }, options: { in_stock_only: true, price_max: 11 } }],
      [
        'NAME_SEARCH_LIVE_PRICE_ENABLED=1',
        {
          env: { [LIVE_PRICE_FLAG]: '1' },
          options: { in_stock_only: true, price_max: 11 },
          deps: {
            overlayLivePrices: async ({ products }) => ({
              products: products.map((p) => ({
                ...p,
                price: 10,
                currency: 'USD',
                in_stock: true,
                price_source: 'merchant_live',
                merchant_price_verified: true,
                stock_verified: true,
                live_read: {
                  status: 'verified',
                  variant_id: '411',
                  available: true,
                  checked_at: FRESH_ISO,
                  fresh_until: FUTURE_ISO,
                },
              })),
              metadata: { live_merchant_price: { verified_count: 1 } },
            }),
          },
        },
      ],
    ]) {
      const { res, evidenceCalls } = await searchLocalized({ query, ...cfg });
      assert.equal(evidenceCalls, 1, `${query} / ${label}: should invoke localized evidence`);
      assert.equal(res.products.length, 1, `${query} / ${label}: should retain match`);
      assert.equal(res.products[0].product_key, 'p-1');
      assert.equal(res.products[0].match_method, 'localized_sku');
      assert.equal(res.products[0].informational_only, true);
    }
  }
});

test('negative filter controls reject out-of-budget, out-of-stock, sibling variant, wrong market, and stale withheld offers', async () => {
  // 1. Out-of-budget price cap
  assert.equal((await searchLocalized({ options: { price_max: 9.99 } })).res.products.length, 0);
  // 2. Below price_min
  assert.equal((await searchLocalized({ options: { price_min: 10.01 } })).res.products.length, 0);
  // 3. Zero stock / out of stock
  assert.equal(
    (await searchLocalized({
      options: { in_stock_only: true },
      rows: [{ ...baseRow, availability: 'out_of_stock', inventory_quantity: 0 }],
    })).res.products.length,
    0,
  );
  // 4. Sibling variant pin conflict
  assert.equal(
    (await searchLocalized({
      options: { in_stock_only: true, price_max: 11 },
      rows: [{ ...baseRow, source_variant_id: '522' }],
    })).res.products.length,
    0,
  );
  // 5. Wrong market
  assert.equal(
    (await searchLocalized({
      options: { in_stock_only: true, price_max: 11 },
      rows: [{ ...baseRow, evidence_market: 'CA', offer_market: 'CA' }],
    })).res.products.length,
    0,
  );
  // 6. Live overlay reports price drift above cap -> dropped
  const drifted = await searchLocalized({
    env: { [LIVE_PRICE_FLAG]: '1' },
    options: { price_max: 11, in_stock_only: true },
    deps: {
      overlayLivePrices: async ({ products }) => ({
        products: products.map((p) => ({ ...p, price: 14, price_source: 'merchant_live' })),
        metadata: { live_merchant_price: { verified_count: 1, drift_count: 1 } },
      }),
    },
  });
  assert.equal(drifted.res.products.length, 0);
  // 7. Live overlay reports selected variant out of stock -> dropped
  const liveOos = await searchLocalized({
    env: { [LIVE_PRICE_FLAG]: '1' },
    options: { in_stock_only: true },
    deps: {
      overlayLivePrices: async ({ products }) => ({
        products: products.map((p) => ({
          ...p,
          live_read: { status: 'verified', variant_id: '411', variant_in_stock: false, checked_at: FRESH_ISO },
        })),
        metadata: { live_merchant_price: { verified_count: 1 } },
      }),
    },
  });
  assert.equal(liveOos.res.products.length, 0);
  // 8. Stale non-exempt offer under SEARCH_OLD_PRICE_WITHHOLD=on + price_max -> dropped
  const stale = await searchLocalized({
    env: { SEARCH_OLD_PRICE_WITHHOLD: 'on' },
    options: { price_max: 11 },
    rows: [{ ...baseRow, is_first_party: false, price_checked_at: STALE_ISO }],
  });
  assert.equal(stale.res.products.length, 0);
});

test('canonical server-side OFFER_BINDING is preserved privately on both lexical and localized cards without leaking into JSON', async () => {
  // Localized card
  const loc = await searchLocalized();
  const locCard = loc.res.products[0];
  const locBinding = getOfferBinding(locCard);
  assert.ok(locBinding);
  assert.equal(locBinding.offer_id, 'o-p-1');
  assert.equal(locBinding.sku_key, 's-1');
  assert.equal(locBinding.source_variant_id, '411');
  assert.equal(locBinding.merchant_id, 'merchant-A');
  assert.equal(locBinding.store_domain, 'panel.example');
  assert.equal(locBinding.market, 'US');
  assert.equal(locBinding.currency, 'USD');
  assert.equal(locBinding.match_method, 'localized_sku');
  assert.equal(locBinding.verification.status, 'unverified_catalog');
  assert.equal(locBinding.verification.merchant_price_verified, false);
  assert.equal(locBinding.verification.positive_stock_verified, false);

  // Never serialized in JSON
  const json = JSON.stringify(locCard);
  assert.equal(json.includes('o-p-1'), false);
  assert.equal(json.includes('"sku_key"'), false);
  assert.equal(json.includes('"offer_id"'), false);

  // Lexical card also carries OFFER_BINDING and SQL selects o.offer_id unconditionally
  const lexReads = [];
  const lex = await searchCatalogByName(
    { query: 'Northwind AB-250 bottle blue 350 ml', market: 'US', page_size: 10 },
    {
      env: {},
      now: () => NOW_MS,
      queryWithBudget: (sql, binds) => {
        lexReads.push({ sql, binds });
        if (sql.includes("'catalog_products'::text AS source_table")) {
          return { rows: [{ ...baseRow, vector_only: false }] };
        }
        return { rows: [] };
      },
    },
  );
  assert.match(lexReads[0].sql, /o\.offer_id/);
  assert.match(lexReads[0].sql, /offer\.offer_id/);
  const lexCard = lex.products[0];
  const lexBinding = getOfferBinding(lexCard);
  assert.equal(lexBinding.offer_id, 'o-p-1');
  assert.equal(lexBinding.sku_key, 's-1');
  assert.equal(lexBinding.match_method, 'literal');
  assert.equal(lexBinding.verification.status, 'unverified_catalog');

  // Synthetic unverified card fails AgenPaz preview gate with explicit blockers
  const previewCheck = evaluateOfferForAgenPazPreview(lexCard, { nowMs: NOW_MS });
  assert.equal(previewCheck.eligible, false);
  assert.ok(previewCheck.blockers.includes('merchant_price_unverified'));
  assert.ok(previewCheck.blockers.includes('stock_unverified'));
  assert.ok(previewCheck.blockers.includes('stale_or_missing_expiry'));
});

test('evaluateOfferForAgenPazPreview passes only with full bound verification and fails on every single mutation', async () => {
  const { res } = await searchLocalized({
    env: { [LIVE_PRICE_FLAG]: '1' },
    options: { in_stock_only: true, price_max: 11 },
    deps: {
      overlayLivePrices: async ({ products }) => ({
        products: products.map((p) => ({
          ...p,
          price: 10,
          currency: 'USD',
          in_stock: true,
          inventory_quantity: 3,
          price_source: 'merchant_live',
          merchant_price_verified: true,
          stock_verified: true,
          live_read: {
            status: 'verified',
            variant_id: '411',
            available: true,
            checked_at: FRESH_ISO,
            fresh_until: FUTURE_ISO,
          },
        })),
        metadata: { live_merchant_price: { verified_count: 1 } },
      }),
    },
  });
  const card = res.products[0];
  const binding = getOfferBinding(card);
  assert.equal(binding.verification.status, 'live_verified');
  assert.equal(binding.verification.positive_stock_verified, true);

  const ok = evaluateOfferForAgenPazPreview(card, { quantity: 2, nowMs: NOW_MS, requireStoreBound: true });
  assert.equal(ok.eligible, true);
  assert.deepEqual(ok.blockers, []);
  assert.equal(ok.preview_request.offer_id, 'o-p-1');
  assert.equal(ok.preview_request.variant_id, '411');
  assert.equal(ok.preview_request.expected_unit_price, 10);
  assert.equal(ok.preview_request.quantity, 2);

  // Quantity exceeds verified stock
  const tooMany = evaluateOfferForAgenPazPreview(card, { quantity: 4, nowMs: NOW_MS });
  assert.equal(tooMany.eligible, false);
  assert.ok(tooMany.blockers.includes('insufficient_stock_quantity'));

  // Expired fresh_until
  const expired = evaluateOfferForAgenPazPreview(card, { nowMs: Date.parse(FUTURE_ISO) });
  assert.equal(expired.eligible, false);
  assert.ok(expired.blockers.includes('stale_or_missing_expiry'));

  // Future observation timestamp
  const futureClock = evaluateOfferForAgenPazPreview(card, { nowMs: Date.parse(FRESH_ISO) - 1000 });
  assert.equal(futureClock.eligible, false);
  assert.ok(futureClock.blockers.includes('price_timestamp_unknown'));
  assert.ok(futureClock.blockers.includes('stock_timestamp_unknown'));

  // VARIANT_GONE (stock_verified=true, in_stock=false) MUST NOT be positive_stock_verified
  const goneCard = {
    ...card,
    in_stock: false,
    stock_verified: true,
    live_read: { status: 'variant_gone', variant_id: '411', available: false, checked_at: FRESH_ISO },
  };
  attachOfferBinding(goneCard, reconcileOfferBindingAfterVerification(binding, goneCard, { nowMs: NOW_MS }));
  const goneBinding = getOfferBinding(goneCard);
  assert.equal(goneBinding.verification.stock_verified, true);
  assert.equal(goneBinding.verification.positive_stock_verified, false);
  assert.equal(goneBinding.verification.status, 'live_unavailable');
  assert.equal(evaluateOfferForAgenPazPreview(goneCard, { nowMs: NOW_MS }).eligible, false);
});

test('ucpLiveOfferRead preserves original observedAt timestamp on memo reuse and binds variant_id on VARIANT_GONE', async () => {
  let clock = Date.parse('2026-12-31T12:00:00.000Z');
  let lookupCalls = 0;
  const VAR_OK = '43734829564039';
  const VAR_GONE = '43734829695111';
  const ucpClient = {
    discoverEndpoint: async () => ({ mcpEndpoint: 'https://www.rarebeauty.com/api/ucp/mcp' }),
    lookupCatalog: async (_ep, { ids }) => {
      lookupCalls += 1;
      const vid = ids[0].split('/').pop();
      const payload = vid === VAR_GONE
        ? {
            ucp: { version: '2026-08-25' },
            products: [],
            messages: [{ type: 'info', code: 'not_found', content: ids[0] }],
          }
        : {
            ucp: { version: '2026-08-25' },
            products: [{
              id: 'gid://shopify/Product/1',
              handle: 'bottle',
              variants: [{
                id: ids[0],
                title: 'Blue 350 ml',
                sku: 'SKU411',
                price: { amount: 1000, currency: 'USD' },
                availability: { available: true },
              }],
            }],
            messages: [],
          };
      return {
        ok: true,
        status: 200,
        response: { jsonrpc: '2.0', result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } },
      };
    },
  };
  const reader = createUcpLiveOfferReader({ ucpClient, mode: 'enforce', now: () => clock });
  const mkOffer = (vid) => ({
    offer_id: `of:test:${vid}`,
    merchant_id: 'www.rarebeauty.com',
    price: 10,
    currency: 'USD',
    execution_spec: {
      merchant_domain: 'www.rarebeauty.com',
      variant_id: vid,
      cart_url: `https://www.rarebeauty.com/cart/${vid}:1?country=US`,
    },
  });

  const first = await reader.readOffers([mkOffer(VAR_OK)], { market: 'US', currency: 'USD' });
  assert.equal(lookupCalls, 1);
  assert.equal(first.offers[0].live_read.status, STATUS.VERIFIED);
  assert.equal(first.offers[0].live_read.checked_at, '2026-12-31T12:00:00.000Z');

  // Advance 10s within 30s memo TTL: reused read MUST preserve the original observation time!
  clock += 10_000;
  const second = await reader.readOffers([mkOffer(VAR_OK)], { market: 'US', currency: 'USD' });
  assert.equal(lookupCalls, 1);
  assert.equal(second.offers[0].live_read.checked_at, '2026-12-31T12:00:00.000Z');
  assert.equal(second.offers[0].execution_spec.expected_total_expires_at, '2026-12-31T12:10:00.000Z');

  // VARIANT_GONE carries explicit variant_id and available: false
  const gone = await reader.readOffers([mkOffer(VAR_GONE)], { market: 'US', currency: 'USD' });
  assert.equal(gone.offers[0].live_read.status, STATUS.VARIANT_GONE);
  assert.equal(gone.offers[0].stock_verified, true);
  assert.equal(gone.offers[0].in_stock, false);
  assert.equal(gone.offers[0].live_read.variant_id, VAR_GONE);
  assert.equal(gone.offers[0].live_read.available, false);
});

test('liveMerchantSearchPrice requireExactVariant refuses unselected equal-price multi-variant products', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      product: {
        handle: 'bottle',
        variants: [
          { id: 411, price: '10.00', price_currency: 'USD', available: true },
          { id: 412, price: '10.00', price_currency: 'USD', available: true },
        ],
      },
    }),
  });
  const unpinnedCard = {
    product_id: 'p-1',
    title: 'Bottle',
    price: 10,
    currency: 'USD',
    destination_url: 'https://panel.example/products/bottle',
  };
  const strictRes = await overlayLiveMerchantSearchPrices(
    { products: [unpinnedCard] },
    { fetchImpl, market: 'US', requireExactVariant: true },
  );
  assert.notEqual(strictRes.products[0].price_source, 'merchant_live');
  assert.equal(strictRes.metadata.live_merchant_price.verified_count, 0);

  const pinnedCard = {
    ...unpinnedCard,
    destination_url: 'https://panel.example/products/bottle?variant=411',
  };
  const pinnedRes = await overlayLiveMerchantSearchPrices(
    { products: [pinnedCard] },
    { fetchImpl, market: 'US', requireExactVariant: true },
  );
  assert.equal(pinnedRes.products[0].price_source, 'merchant_live');
  assert.equal(pinnedRes.metadata.live_merchant_price.verified_count, 1);
});

test('local reviewed-catalog privacy boundary resolves CJK soft-flagged product words via opaque product_key only and blocks all real PII', async () => {
  const { prepareShopifyQuery } = require('../src/services/catalogSearchQuery');
  const softSource = {
    product_key: 'p-soft-1',
    merchant_id: 'merchant-A',
    source_product_id: '551',
    source_variant_id: '412',
    sku_key: 's-soft-1',
    platform: 'shopify',
    brand: 'Northwind',
    title: 'Northwind EY-253 portable Bluetooth speaker forest green 20 W',
  };
  const softTitles = {
    'zh-Hans': '北风 EY-253 便携蓝牙音箱 森林绿 20W',
    'zh-Hant': '北風 EY-253 可攜式藍牙喇叭 森林綠 20W',
    ja: 'ノース EY-253 正方形スピーカー フォレストグリーン 20W',
    ko: '노스 EY-253 서랍 정리함 포레스트 그린 20W',
  };
  const softRow = {
    ...softSource,
    offer_id: 'o-p-soft-1',
    offer_market: 'US',
    source_domain: 'panel.example',
    source_table: 'catalog_products',
    currency: 'USD',
    evidence_market: 'US',
    store_bound: true,
    semantic_bound: true,
    vector_only: true,
    canonical_url: 'https://panel.example/products/speaker?variant=412',
    catalog_track: 'internal_merchant',
    is_first_party: true,
    price: 10,
    availability: 'in_stock',
    inventory_quantity: 10,
  };
  const softShard = fixture({ market: 'US', currency: 'USD', revision: 'soft1', slug: 'speaker', records: [{ ...softSource, titles: softTitles }] });

  // Soft-flagged CJK queries (森林绿 / 森林綠 / 正方形 / 정리함 / EY-253):
  // - prepareShopifyQuery stays null (strict external egress preserved)
  // - local search succeeds via opaque product_key bind ONLY (zero raw query text in SQL)
  // - price_max and in_stock_only filters still apply
  for (const query of [
    '想买北风 EY-253 便携蓝牙音箱 森林绿 20W，帮我找店铺',
    '想買北風 EY-253 可攜式藍牙喇叭 森林綠 20W，幫我找店家',
    'ノース EY-253 正方形スピーカー フォレストグリーン 20Wはどこで買えますか？',
    '노스 EY-253 서랍 정리함 포레스트 그린 20W 어디서 살 수 있나요?',
  ]) {
    assert.equal(prepareShopifyQuery(query), null, `external egress stays blocked: ${query}`);
    const sqlReads = [];
    const res = await searchCatalogByName(
      { query, market: 'US', page_size: 10, in_stock_only: true, price_max: 11 },
      {
        env: {},
        now: () => NOW_MS,
        catalogProductEvidence: (parsed, scope) => softShard(parsed, scope),
        queryWithBudget: (sql, binds) => {
          sqlReads.push({ sql, binds });
          return { rows: [softRow] };
        },
      },
    );
    assert.equal(res.products.length, 1, `should resolve reviewed SKU: ${query}`);
    assert.equal(res.products[0].product_key, 'p-soft-1');
    assert.equal(sqlReads.length, 1, 'should not query external_product_seeds');
    const serializedBinds = JSON.stringify(sqlReads[0].binds);
    assert.ok(serializedBinds.includes('p-soft-1'), 'SQL binds must contain opaque product_key');
    assert.equal(serializedBinds.includes('EY-253'), false, 'model code must never enter SQL binds');
    assert.equal(serializedBinds.includes('森林'), false, 'raw CJK text must never enter SQL binds');
    assert.equal(serializedBinds.includes('정리함'), false, 'raw Korean text must never enter SQL binds');
  }

  // Real PII/travel probes MUST fail closed with 0 SQL calls even with reviewed catalog loaded
  for (const badQuery of [
    '王小明 北风 EY-253 便携蓝牙音箱 森林绿 20W',
    '北风 EY-253 便携蓝牙音箱 森林绿 20W 收件人: 小王',
    '北风 EY-253 便携蓝牙音箱 森林绿 20W 航班 BA123',
    '北风 EY-253 便携蓝牙音箱 森林绿 20W user@example.com',
    '김민수 노스 EY-253 서랍 정리함 초록색 20W',
    '山田太郎 ノース EY-253 正方形スピーカー 緑 20W',
    '北风 EY-999 便携蓝牙音箱 森林绿 20W',
  ]) {
    let sqlCalls = 0;
    const res = await searchCatalogByName(
      { query: badQuery, market: 'US', page_size: 10 },
      {
        env: {},
        now: () => NOW_MS,
        catalogProductEvidence: (parsed, scope) => softShard(parsed, scope),
        queryWithBudget: () => {
          sqlCalls += 1;
          return { rows: [softRow] };
        },
      },
    );
    assert.equal(sqlCalls, 0, `must execute 0 SQL calls on PII/unreviewed query: ${badQuery}`);
    assert.equal(res.products.length, 0);
    assert.equal(res.metadata.name_search.reason, 'query_sensitive');
  }
});

test('platform-direct offer binding works without merchant onboarding across Shopify Global Catalog, legacy external seeds, Shopline, Shoplazza, and DHgate', async () => {
  const {
    buildOfferBindingFromGlobalCatalogItem,
    buildOfferBindingFromUcpFeedRecord,
  } = require('../src/services/catalogOfferBinding');
  const { productLink } = require('../src/services/recallStoredSource');
  const { createShoplazzaSource, createDhgateSource } = require('../src/services/recallUcpPlatformFeeds');

  // 1. Shopify Global Catalog API item -> unverified fails closed, live-verified passes cart_link preview
  const gcBinding = buildOfferBindingFromGlobalCatalogItem(
    {
      source: 'shopify_global_catalog',
      merchant_domain: 'www.cocokind.com',
      product_url: 'https://www.cocokind.com/products/mini-lip-balm-kit-new',
      shcgid: 'shcg_123',
      shclid: 'shcl_456',
    },
    {
      shopify_variant_id: 'gid://shopify/ProductVariant/45833427091632',
      product_url: 'https://www.cocokind.com/products/mini-lip-balm-kit-new?variant=45833427091632',
      catalog_list_price: { amount: 18, currency: 'USD' },
      catalog_available: true,
    },
    { servingMarket: 'US', servingCurrency: 'USD' },
  );
  assert.equal(gcBinding.binding_mode, 'platform_direct');
  assert.equal(gcBinding.merchant_id, null);
  assert.equal(gcBinding.offer_id, null);
  assert.equal(evaluateOfferForAgenPazPreview(gcBinding, { nowMs: NOW_MS }).eligible, false);

  const gcVerified = reconcileOfferBindingAfterVerification(
    gcBinding,
    {
      price: 18,
      currency: 'USD',
      in_stock: true,
      price_source: 'merchant_live',
      merchant_price_verified: true,
      stock_verified: true,
      live_read: {
        status: 'verified',
        variant_id: '45833427091632',
        available: true,
        checked_at: FRESH_ISO,
        fresh_until: FUTURE_ISO,
      },
    },
    { nowMs: NOW_MS },
  );
  const gcPreview = evaluateOfferForAgenPazPreview(gcVerified, { nowMs: NOW_MS });
  assert.equal(gcPreview.eligible, true);
  assert.equal(gcPreview.preview_request.item_source, 'cart_link');
  assert.equal(gcPreview.preview_request.platform, 'shopify_global_catalog');
  assert.equal(gcPreview.preview_request.merchant_domain, 'www.cocokind.com');
  assert.equal(gcPreview.preview_request.variant_id, '45833427091632');
  assert.equal(gcPreview.preview_request.shcgid, 'shcg_123');
  assert.equal(gcPreview.preview_request.shclid, 'shcl_456');

  // 2. Legacy crawled external_product_seeds: multilingual opt-in + platform_direct binding
  const seedRes = await searchCatalogByName(
    { query: '保湿精华 30毫升', market: 'US', page_size: 10, in_stock_only: true, price_max: 30 },
    {
      env: { NAME_SEARCH_SEED_TRANSLATION_ENABLED: '1', [LIVE_PRICE_FLAG]: '1' },
      now: () => NOW_MS,
      translateCatalogIntent: () => 'hydrating serum 30 ml',
      queryWithBudget: (sql) => {
        if (sql.includes("'external_product_seeds'::text AS source_table")) {
          return {
            rows: [{
              source_table: 'external_product_seeds',
              id: 'eps_legacy_1',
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
              seed_data: { brand: 'Rare Beauty', variants: [{ variant_id: '43734829564039', price: 25, currency: 'USD', availability: 'in_stock' }] },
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
            checked_at: FRESH_ISO,
            fresh_until: FUTURE_ISO,
          },
        })),
        metadata: { live_merchant_price: { verified_count: 1 } },
      }),
    },
  );
  assert.equal(seedRes.products.length, 1);
  const seedBinding = getOfferBinding(seedRes.products[0]);
  assert.equal(seedBinding.binding_mode, 'platform_direct');
  assert.equal(seedBinding.platform, 'external_seed');
  assert.equal(seedBinding.merchant_id, null);
  const seedPreview = evaluateOfferForAgenPazPreview(seedRes.products[0], { nowMs: NOW_MS });
  assert.equal(seedPreview.eligible, true);
  assert.equal(seedPreview.preview_request.item_source, 'cart_link');
  assert.equal(seedPreview.preview_request.variant_id, '43734829564039');

  // 3. UCP platform feeds: SHOPLINE (?sku=), Shoplazza (?variant=<uuid>), DHgate
  const shoplineLink = productLink('shop.myshopline.com', 'https://shop.myshopline.com/products/serum-30ml?sku=123456789012345678901');
  assert.equal(shoplineLink.source_variant_id, '123456789012345678901');

  const shoplazzaLink = productLink('shop.shoplazza.example', 'https://shop.shoplazza.example/products/cream?variant=12345678-1234-1234-1234-1234567890ab');
  assert.equal(shoplazzaLink.source_variant_id, '12345678-1234-1234-1234-1234567890ab');

  for (const [platform, rec] of [
    ['shopline', {
      merchant_domain: 'shop.myshopline.com',
      product_url: 'https://shop.myshopline.com/products/serum-30ml?sku=123456789012345678901',
      price: 22,
      currency: 'USD',
      market: 'US',
    }],
    ['shoplazza', {
      merchant_domain: 'shop.shoplazza.example',
      product_url: 'https://shop.shoplazza.example/products/cream?variant=12345678-1234-1234-1234-1234567890ab',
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
    assert.equal(binding.binding_mode, 'platform_direct');
    const verified = reconcileOfferBindingAfterVerification(
      binding,
      {
        price: rec.price,
        currency: 'USD',
        in_stock: true,
        price_source: 'merchant_live',
        merchant_price_verified: true,
        stock_verified: true,
        live_read: {
          status: 'verified',
          variant_id: binding.source_variant_id,
          available: true,
          checked_at: FRESH_ISO,
          fresh_until: FUTURE_ISO,
        },
      },
      { nowMs: NOW_MS },
    );
    const preview = evaluateOfferForAgenPazPreview(verified, { nowMs: NOW_MS });
    assert.equal(preview.eligible, true, `${platform} preview should be eligible: ${preview.blockers}`);
    assert.equal(preview.preview_request.item_source, 'cart_link');
    assert.equal(preview.preview_request.platform, platform);
  }

  // Verify UCP feed sources for Shoplazza & DHgate bind their explicit source scope
  for (const [factory, flag, srcKey, srcVal] of [
    [createShoplazzaSource, 'RECALL_SOURCE_SHOPLAZZA', 'RECALL_SHOPLAZZA_SOURCE', 'shoplazza-us-feed'],
    [createDhgateSource, 'RECALL_SOURCE_DHGATE', 'RECALL_DHGATE_SOURCE', 'dhgate-us-feed'],
  ]) {
    const calls = [];
    const env = { [flag]: 'on', [srcKey]: srcVal };
    const src = factory(async (...args) => { calls.push(args); return { rows: [] }; }, env);
    await src.search({ query: 'usb hub', market: 'US' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1], ['%usb hub%', 'US', 'USD', 'usb hub', srcVal]);
  }
});

test('live search applies price bounds after the exact merchant read', async () => {
  for (const [options, amount, count] of [
    [{ price_max: 6 }, 5, 1],
    [{ price_min: 12 }, 15, 1],
    [{ price_max: 11 }, 15, 0],
  ]) {
    let calls = 0;
    const { res, sqlReads } = await searchLocalized({
      options,
      env: { [LIVE_PRICE_FLAG]: '1' },
      deps: {
        overlayLivePrices: async (payload, opts) => {
          calls++;
          assert.equal(opts.requireExactVariant, true);
          return { products: payload.products.map(p => ({
            ...p, price: amount, price_source: 'merchant_live',
            live_read: { status: 'verified', variant_id: '411', available: true, checked_at: FRESH_ISO },
          })) };
        },
      },
    });
    assert.equal(calls, 1);
    assert.equal(sqlReads.some(r => r.binds.includes(options.price_min ?? options.price_max)), false);
    assert.equal(res.products.length, count);
    if (count) assert.equal(res.products[0].price, amount);
  }
});

test('stale card identity cannot hide a conflicting or negative exact offer answer', async () => {
  for (const [card, answer] of [
    [{}, { variant_id: '416' }],
    [{}, { available: false }],
    [{}, { status: 'variant_gone' }],
    [{}, { variant_in_stock: false }],
    [{}, { market: 'CA' }],
    [{}, { currency: 'CAD' }],
    [{}, { host: 'other.example' }],
    [{ merchant_id: 'other' }, {}],
    [{ stock_variant_id: '416' }, {}],
    [{ price_variant_id: '416' }, {}],
    [{ sku_key: 'other' }, {}],
    [{ offer_id: 'other' }, {}],
    [{ canonical_url: 'https://panel.example/products/other?variant=411' }, {}],
  ]) {
    const { res } = await searchLocalized({
      options: { in_stock_only: true, price_max: 11 },
      env: { [LIVE_PRICE_FLAG]: '1' },
      deps: {
        overlayLivePrices: async ({ products }) => ({ products: products.map(p => ({
          ...p, price_source: 'merchant_live', price: 5, ...card,
          live_read: { status: 'verified', variant_id: '411', available: true, checked_at: FRESH_ISO,
            fresh_until: FUTURE_ISO, ...answer },
        })) }),
      },
    });
    assert.deepEqual(res.products, [], JSON.stringify({ card, answer }));
  }
  const { res } = await searchLocalized();
  const binding = getOfferBinding(res.products[0]);
  const checked = reconcileOfferBindingAfterVerification(binding, {
    ...res.products[0], price_source: 'merchant_live', price: 5, in_stock: true,
    live_read: { status: 'verified', available: true, checked_at: FRESH_ISO, fresh_until: FUTURE_ISO },
  }, { nowMs: NOW_MS });
  assert.equal(evaluateOfferForAgenPazPreview(checked, { nowMs: NOW_MS }).eligible, false);
});
