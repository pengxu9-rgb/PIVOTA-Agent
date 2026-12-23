const ORIGINAL_ENV = process.env;

describe('PDP grouped offers', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.dontMock('../src/db');
    process.env = {
      ...ORIGINAL_ENV,
      NODE_ENV: 'test',
      PDP_OFFER_GROUP_MEMBER_FETCH_TIMEOUT_MS: '50',
    };
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  test('returns resolved offers without blocking on unresolved external seed members', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_krave_gbr',
      debug: true,
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_krave_gbr',
          source_kind: 'external_seed',
          source_payload: {
            title: 'Great Barrier Relief',
            brand: 'KraveBeauty',
            price: { amount: 28, currency: 'USD' },
            store_discount_badges: ['Should not leak'],
            payment_offer_badges: ['Should not leak either'],
            variants: [
              {
                variant_id: 'seed-standard',
                title: 'Standard - 45 mL',
                price: { amount: 28, currency: 'USD' },
                store_discount_badges: ['Variant should not leak'],
              },
            ],
          },
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_missing_member',
          source_kind: 'external_seed',
        },
      ],
    });

    expect(offersData).toEqual(expect.objectContaining({
      product_group_id: 'sig_krave_gbr',
      offers_count: 1,
    }));
    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0]).toEqual(
      expect.not.objectContaining({
        store_discount_badges: expect.anything(),
        payment_offer_badges: expect.anything(),
      }),
    );
    expect(offersData.offers[0].variants[0]).toEqual(
      expect.not.objectContaining({
        store_discount_badges: expect.anything(),
      }),
    );
    expect(offersData.diagnostics.build_sources.unresolved).toBe(1);
    expect(offersData.diagnostics.unresolved_members).toEqual([
      expect.objectContaining({
        merchant_id: 'external_seed',
        product_id: 'ext_missing_member',
        reason: 'member_unavailable',
      }),
    ]);
  });

  test('filters catalog-source quarantined group members while preserving unquarantined siblings', async () => {
    process.env = {
      ...process.env,
      DATABASE_URL: 'postgres://test',
    };
    const dbQuery = jest.fn(async (sql) => {
      const text = String(sql || '');
      if (text.includes('surviving_members') && text.includes('catalog_source_quarantine')) {
        return {
          rows: [
            {
              members: [
                { merchant_id: 'external_seed', product_id: 'ext_ordinary_official' },
                { merchant_id: 'external_seed', product_id: 'ext_ordinary_ulta' },
              ],
            },
          ],
        };
      }
      return { rows: [] };
    });
    jest.doMock('../src/db', () => ({ query: dbQuery }));
    const app = require('../src/server');
    const seedMember = ({ productId, url, price }) => ({
      merchant_id: 'external_seed',
      product_id: productId,
      source_kind: 'external_seed',
      source_payload: {
        title: 'Niacinamide 10% + Zinc 1%',
        brand: 'The Ordinary',
        price: { amount: price, currency: 'USD' },
        currency: 'USD',
        canonical_url: url,
        catalog_offer_v1: {
          offer_id: `offer_${productId}`,
          source_system: 'external_product_seeds_mirror_v1',
          source_ref: productId,
        },
      },
    });

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_ordinary_niacinamide',
      debug: true,
      members: [
        seedMember({
          productId: 'ext_ordinary_official',
          url: 'https://theordinary.deciem.com/en-us/niacinamide-10-zinc-1-serum.html',
          price: 6,
        }),
        seedMember({
          productId: 'ext_ordinary_ulta',
          url: 'https://www.ulta.com/p/niacinamide-10-zinc-1-serum-pimprod2007111',
          price: 6.5,
        }),
        seedMember({
          productId: 'ext_jwx893_fz',
          url: 'https://jwx893-fz.myshopify.com/products/moyu-5560894018009',
          price: 5.99,
        }),
      ],
    });

    expect(offersData.offers.map((offer) => offer.product_id)).toEqual(
      expect.arrayContaining(['ext_ordinary_official', 'ext_ordinary_ulta']),
    );
    expect(offersData.offers.map((offer) => offer.product_id)).not.toContain('ext_jwx893_fz');
    expect(offersData.diagnostics.source_quarantine_filtered_count).toBe(1);
    const quarantineCall = dbQuery.mock.calls.find(([sql]) =>
      String(sql || '').includes('catalog_source_quarantine'),
    );
    expect(String(quarantineCall?.[0] || '')).toContain('cp_offer.source_domain');
    expect(String(quarantineCall?.[0] || '')).toContain("q.match_type = 'merchant_platform'");
    expect(String(quarantineCall?.[0] || '')).toContain("q.match_type = 'source_system_ref'");
  });

  test('preserves a single self offer even when its source is quarantined', async () => {
    process.env = {
      ...process.env,
      DATABASE_URL: 'postgres://test',
    };
    const dbQuery = jest.fn(async () => ({ rows: [] }));
    jest.doMock('../src/db', () => ({ query: dbQuery }));
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_jwx_standalone',
      debug: true,
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_jwx_standalone',
          source_kind: 'external_seed',
          source_payload: {
            title: 'Standalone Pivota Market Item',
            brand: 'Pivota Market',
            price: { amount: 12, currency: 'EUR' },
            currency: 'EUR',
            canonical_url: 'https://jwx893-fz.myshopify.com/products/standalone-item',
            catalog_offer_v1: {
              offer_id: 'offer_ext_jwx_standalone',
              source_system: 'external_product_seeds_mirror_v1',
              source_ref: 'ext_jwx_standalone',
            },
          },
        },
      ],
    });

    expect(dbQuery).not.toHaveBeenCalled();
    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0]).toEqual(expect.objectContaining({
      merchant_id: 'external_seed',
      product_id: 'ext_jwx_standalone',
      price: { amount: 12, currency: 'EUR' },
    }));
    expect(offersData.diagnostics.source_quarantine_filtered_count).toBe(0);
  });

  test('hydrates missing internal offer merchant names from catalog_merchants', async () => {
    process.env = {
      ...process.env,
      DATABASE_URL: 'postgres://test',
    };
    const merchantId = 'merch_efbc46b4619cfbdf';
    const productId = '10064558194985';
    const dbQuery = jest.fn(async (sql) => {
      const text = String(sql || '');
      if (text.includes('surviving_members') && text.includes('catalog_source_quarantine')) {
        return {
          rows: [{ members: [{ merchant_id: merchantId, product_id: productId }] }],
        };
      }
      if (text.includes('FROM catalog_merchants')) {
        return { rows: [{ merchant_id: merchantId, merchant_name: 'Northwind' }] };
      }
      return { rows: [] };
    });
    jest.doMock('../src/db', () => ({ query: dbQuery }));
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_ordinary_niacinamide',
      members: [{ merchant_id: merchantId, product_id: productId, platform: 'shopify' }],
      prefetchedProducts: [
        {
          merchant_id: merchantId,
          product_id: productId,
          title: 'The Ordinary Niacinamide 10% + Zinc 1%',
          brand: 'The Ordinary',
          price: { amount: 12, currency: 'USD' },
          currency: 'USD',
          in_stock: true,
        },
      ],
    });

    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0]).toEqual(expect.objectContaining({
      merchant_id: merchantId,
      product_id: productId,
      merchant_name: 'Northwind',
    }));
  });

  test('labels Deciem-hosted The Ordinary external seed offers with the canonical seller name', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_ordinary_niacinamide',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_ordinary_official',
          source_kind: 'external_seed',
          source_payload: {
            title: 'Niacinamide 10% + Zinc 1%',
            brand: 'The Ordinary',
            price: { amount: 6, currency: 'USD' },
            currency: 'USD',
            canonical_url: 'https://theordinary.deciem.com/en-us/niacinamide-10-zinc-1-serum.html',
            catalog_offer_v1: {
              offer_id: 'offer_ext_ordinary_official',
              source_system: 'external_product_seeds_mirror_v1',
              source_ref: 'ext_ordinary_official',
            },
          },
        },
      ],
    });

    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0].merchant_name).toBe('The Ordinary');
    expect(offersData.offers[0].merchant_name).not.toBe('Theordinary');
  });

  test('normalizes cents-style external seed offer prices for beauty identity payloads', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_olehenriksen_sunscreen_eu',
      debug: true,
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_olehenriksen_sunscreen_eu',
          source_kind: 'external_seed',
          source_payload: {
            title: 'Banana Bright Mineral Sunscreen SPF 30 - EU',
            brand: 'Olehenriksen',
            price: { amount: 2963, currency: 'USD' },
            currency: 'USD',
            canonical_url: 'https://olehenriksen.com/products/banana-bright-mineral-sunscreen-spf-31',
            category: 'Sunscreen',
            variants: [
              {
                variant_id: '42385365991596',
                sku: '50915',
                title: '1.7 oz',
                options: [{ name: 'Size', value: '1.7 oz' }],
                price: { current: { amount: 2963, currency: 'USD' } },
                currency: 'USD',
              },
            ],
          },
        },
      ],
    });

    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0].price).toEqual({ amount: 29.63, currency: 'USD' });
    expect(offersData.offers[0].variants[0].price.current).toEqual({
      amount: 29.63,
      currency: 'USD',
    });
  });

  test('keeps offer variant price coherent with already-normalized external seed product price', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_minor_unit_coherence',
      debug: true,
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_minor_unit_coherence',
          source_kind: 'external_seed',
          source_payload: {
            title: '1.7 oz',
            brand: 'Olehenriksen',
            price: { current: { amount: 29.63, currency: 'USD' } },
            currency: 'USD',
            variants: [
              {
                variant_id: 'v_cents',
                title: '1.7 oz',
                options: [{ name: 'Size', value: '1.7 oz' }],
                price: { current: { amount: 2963, currency: 'USD' } },
                currency: 'USD',
              },
            ],
          },
        },
      ],
    });

    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0].price).toEqual({ amount: 29.63, currency: 'USD' });
    expect(offersData.offers[0].variants[0].price.current).toEqual({
      amount: 29.63,
      currency: 'USD',
    });
  });

  test('does not turn missing external seed offer prices into zero-dollar offers', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'pg_unknown_retailer_price',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_tom_ford_unknown_price',
          source_kind: 'external_seed',
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_tom_ford_unknown_price',
          title: 'Tom Ford Beauty Shade And Illuminate Soft Radiance Foundation',
          brand: 'Tom Ford Beauty',
          merchant_name: 'Sephora',
          destination_url: 'https://www.sephora.com/product/example',
          price: { current: { amount: 0, currency: 'USD' } },
          source_payload: {
            origin: 'catalog_group_prefetch',
          },
          variants: [
            {
              variant_id: 'shade-1',
              title: 'Shade 1',
              price: { current: { amount: 0, currency: 'USD' } },
              currency: 'USD',
            },
            {
              variant_id: 'shade-2',
              title: 'Shade 2',
            },
          ],
        },
      ],
    });

    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0].price).toBeUndefined();
    expect(offersData.offers[0].variants).toEqual([
      expect.not.objectContaining({ price: expect.anything() }),
      expect.not.objectContaining({ price: expect.anything() }),
    ]);
  });

  test('falls back to product-level offer price when selected external seed variant has zero price', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'pg_reviewed_retailer_offer_price',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ulta-beauty:a3d445cc5b1e21b1',
          source_kind: 'external_seed',
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'external_seed',
          product_id: 'ulta-beauty:a3d445cc5b1e21b1',
          title: 'Roller Lash Curling Mascara',
          merchant_name: 'Ulta Beauty',
          destination_url: 'https://www.ulta.com/p/roller-lash-curling-lifting-mascara-xlsImpprod11951085?sku=2285068',
          price: 29,
          currency: 'USD',
          variants: [
            {
              variant_id: 'ulta-beauty:a3d445cc5b1e21b1::canonical',
              sku: 'ulta-beauty:a3d445cc5b1e21b1',
              title: 'Mascara',
              price: 0,
              currency: 'USD',
            },
          ],
        },
      ],
    });

    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0].price).toEqual({ amount: 29, currency: 'USD' });
    expect(offersData.offers[0].variants[0]).toEqual(
      expect.not.objectContaining({ price: expect.anything() }),
    );
  });

  test('preserves commerce facts across merged internal and external offers with checkout modes', async () => {
    const app = require('../src/server');
    const externalCommerceFacts = {
      contract_version: 'commerce_facts.v1',
      market_id: 'US',
      country: 'US',
      currency_target: 'USD',
      source_authority: 'catalog_extract_v2',
      captured_at: '2026-04-29T00:00:00.000Z',
      evidence_url: 'https://sokoglam.com/products/cosrx-ceramide-skin-barrier-moisturizer',
      sellable_region: {
        status: 'unknown',
        countries: [],
        evidence_source: 'catalog_extract_v2',
        confidence: 'unknown',
        checked_at: '2026-04-29T00:00:00.000Z',
        reason_codes: ['shipping_destination_not_verified'],
      },
      regional_price: {
        amount: 22,
        currency: 'USD',
        observed_currency: 'USD',
        price_type: 'list',
        confidence: 'medium',
        market_switch_status: 'ok',
        source_url: 'https://sokoglam.com/products/cosrx-ceramide-skin-barrier-moisturizer',
        captured_at: '2026-04-29T00:00:00.000Z',
      },
      availability: {
        status: 'in_stock',
        source: 'catalog_extract_v2',
        confidence: 'medium',
        captured_at: '2026-04-29T00:00:00.000Z',
      },
      shipping: {
        status: 'unknown',
        source: 'catalog_extract_v2',
        confidence: 'unknown',
        reason_codes: ['external_checkout_not_queried'],
        checked_at: '2026-04-29T00:00:00.000Z',
      },
      promotions: [],
      returns: {
        status: 'unknown',
        source: 'catalog_extract_v2',
        confidence: 'unknown',
        reason_codes: ['external_returns_not_extracted'],
        checked_at: '2026-04-29T00:00:00.000Z',
      },
    };

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_cosrx_ceramide_moisturizer',
      debug: true,
      members: [
        {
          merchant_id: 'merch_cosrx_sandbox',
          product_id: 'cosrx_internal_1',
          merchant_name: 'COSRX Sandbox',
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_soko_cosrx_ceramide',
          source_kind: 'external_seed',
          source_tier: 'merchant',
          source_payload: {
            title: 'COSRX Ceramide Skin Barrier Moisturizer',
            brand: 'COSRX',
            merchant_name: 'Soko Glam',
            price: 22,
            currency: 'USD',
            in_stock: true,
            destination_url: 'https://sokoglam.com/products/cosrx-ceramide-skin-barrier-moisturizer',
            commerce_facts_v1: externalCommerceFacts,
          },
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'merch_cosrx_sandbox',
          product_id: 'cosrx_internal_1',
          title: 'COSRX Ceramide Skin Barrier Moisturizer',
          brand: 'COSRX',
          merchant_name: 'COSRX Sandbox',
          price: 26,
          currency: 'USD',
          in_stock: true,
          shipping: {
            method_label: 'Standard',
            cost: { amount: 4.95, currency: 'USD' },
          },
          returns: { policy_label: '30-day returns' },
        },
      ],
    });

    expect(offersData.offers_count).toBe(2);
    const internalOffer = offersData.offers.find((offer) => offer.merchant_id === 'merch_cosrx_sandbox');
    const externalOffer = offersData.offers.find((offer) => offer.merchant_id === 'external_seed');

    expect(internalOffer).toEqual(
      expect.objectContaining({
        purchase_route: 'internal_checkout',
        commerce_mode: 'merchant_embedded_checkout',
        checkout_handoff: 'embedded',
      }),
    );
    expect(externalOffer).toEqual(
      expect.objectContaining({
        purchase_route: 'affiliate_outbound',
        commerce_mode: 'links_out',
        checkout_handoff: 'redirect',
        merchant_checkout_url: 'https://sokoglam.com/products/cosrx-ceramide-skin-barrier-moisturizer',
        commerce_facts_v1: expect.objectContaining({
          market_id: 'US',
          regional_price: expect.objectContaining({
            currency: 'USD',
            market_switch_status: 'ok',
          }),
          shipping: expect.objectContaining({
            status: 'unknown',
          }),
        }),
        agent_safe_commerce_facts: expect.objectContaining({
          shipping: expect.objectContaining({
            status: 'unknown',
            reason: 'verify_at_checkout',
          }),
        }),
      }),
    );
    expect(offersData.default_offer_id).toBe(externalOffer.offer_id);
    expect(offersData.best_price_offer_id).toBe(externalOffer.offer_id);
  });

  test('defers slow similar results at the PDP module budget boundary', async () => {
    const app = require('../src/server');
    const startedAt = Date.now();

    const result = await app._debug.resolvePdpSimilarWithBudget(
      new Promise((resolve) => {
        setTimeout(() => {
          resolve({
            status: 'success',
            strategy: 'related_products',
            items: [{ product_id: 'late_1', title: 'Late similar' }],
            metadata: { similar_status: 'ready' },
          });
        }, 120);
      }),
      40,
    );

    expect(Date.now() - startedAt).toBeLessThan(120);
    expect(result).toEqual(
      expect.objectContaining({
        status: 'deferred',
        strategy: 'related_products',
        items: [],
        metadata: expect.objectContaining({
          similar_status: 'deferred',
          reason_code: 'SIMILAR_DEFERRED_FIRST_PAINT',
          timeout_reason_code: 'SIMILAR_STAGE_BUDGET_EXCEEDED',
          sync_budget_ms: 40,
        }),
      }),
    );
  });

  test('honors top-level and explicit similar recommendation cache bypass flags', () => {
    const app = require('../src/server');

    expect(
      app._debug.resolvePdpSimilarCacheBypass({
        options: { cache_bypass: true },
      }),
    ).toBe(true);

    expect(
      app._debug.resolvePdpSimilarCacheBypass({
        options: { no_cache: true },
      }),
    ).toBe(true);

    expect(
      app._debug.resolvePdpSimilarCacheBypass({
        options: { cache_bypass: true },
        similar: { options: { cache_bypass: true } },
      }),
    ).toBe(true);

    const args = app._debug.buildPdpSimilarFetchArgs({
      payload: {
        options: { cache_bypass: true },
        similar: { limit: 6 },
      },
      canonicalProductForPdp: {
        merchant_id: 'external_seed',
        product_id: 'ext_rare_blush',
        title: 'Rare Beauty Blush',
        currency: 'USD',
      },
      canonicalProductRef: {
        merchant_id: 'external_seed',
        product_id: 'ext_rare_blush',
      },
      bypassCache: app._debug.resolvePdpSimilarCacheBypass({
        options: { cache_bypass: true },
        similar: { limit: 6 },
      }),
    });

    expect(args.candidateLimit).toBeGreaterThanOrEqual(6);
    expect(args.candidateLimit).toBeGreaterThan(args.displayLimit);
    expect(args.fetchArgs.k).toBe(args.candidateLimit);
    expect(args.fetchArgs.options).toEqual(
      expect.objectContaining({
        no_cache: true,
        cache_bypass: true,
        bypass_cache: true,
      }),
    );
  });

  test('uses a minimal external seed base for PDP similar recall', () => {
    const app = require('../src/server');

    const args = app._debug.buildPdpSimilarFetchArgs({
      payload: { similar: { limit: 12 } },
      canonicalProductForPdp: {
        merchant_id: 'external_seed',
        product_id: 'sig_public_should_not_drive_recall',
        source_product_id: 'ext_bundle_source',
        title: 'Bundle title that can over-constrain similar recall',
        category: 'Bundles',
        product_line_id: 'line_bundle',
        sellable_item_group_id: 'sig_bundle',
        currency: 'USD',
      },
      canonicalProductRef: {
        merchant_id: 'external_seed',
        product_id: 'ext_bundle_source',
      },
    });

    expect(args.fetchArgs.pdp_product).toEqual({
      merchant_id: 'external_seed',
      product_id: 'ext_bundle_source',
      external_product_id: 'ext_bundle_source',
      source: 'external_seed',
      currency: 'USD',
    });
    expect(args.candidateLimit).toBeGreaterThan(args.displayLimit);
    expect(args.fetchArgs.k).toBe(args.candidateLimit);
  });

  test('preserves requested external seed ids for canonicalized PDP graph recall', () => {
    const app = require('../src/server');

    const args = app._debug.buildPdpSimilarFetchArgs({
      payload: {
        product: {
          merchant_id: 'external_seed',
          product_id: 'ext_requested_graph_anchor',
        },
        similar: { limit: 6 },
      },
      canonicalProductForPdp: {
        merchant_id: 'catalog_products',
        product_id: 'sig_canonical_public_id',
        title: 'Canonicalized PDP title',
        brand: 'Example Beauty',
        category: 'Cleanser',
        currency: 'USD',
      },
      canonicalProductRef: {
        merchant_id: 'catalog_products',
        product_id: 'sig_canonical_public_id',
      },
    });

    expect(args.fetchArgs.pdp_product).toEqual(
      expect.objectContaining({
        merchant_id: 'catalog_products',
        product_id: 'sig_canonical_public_id',
        external_product_id: 'ext_requested_graph_anchor',
        source_product_id: 'ext_requested_graph_anchor',
        requested_product_id: 'ext_requested_graph_anchor',
      }),
    );
  });

  test('preserves entry external seed ids when PDP content canonicalizes to a sibling seed', () => {
    const app = require('../src/server');

    const args = app._debug.buildPdpSimilarFetchArgs({
      payload: { similar: { limit: 6 } },
      entryProductRef: {
        merchant_id: 'external_seed',
        product_id: 'ext_requested_sibling_anchor',
      },
      canonicalProductForPdp: {
        merchant_id: 'external_seed',
        product_id: 'ext_canonical_sibling_content',
        source_product_id: 'ext_canonical_sibling_content',
        title: 'Canonical sibling content',
        brand: 'Example Beauty',
        currency: 'USD',
      },
      canonicalProductRef: {
        merchant_id: 'external_seed',
        product_id: 'ext_canonical_sibling_content',
      },
    });

    expect(args.fetchArgs.pdp_product).toEqual(
      expect.objectContaining({
        merchant_id: 'external_seed',
        product_id: 'ext_canonical_sibling_content',
        external_product_id: 'ext_canonical_sibling_content',
        requested_product_id: 'ext_requested_sibling_anchor',
      }),
    );
  });

  test('excludes reviewed set component refs from PDP similar recommendations', () => {
    const app = require('../src/server');
    const baseProduct = {
      product_family: 'set',
      title: 'Fenty Beauty Lip Set',
      seed_data: {
        bundle_component_refs: [
          {
            external_product_id: 'ext_liner',
            review_state: 'reviewed',
            title: "Trace'd Out Longwear Waterproof Pencil Lip Liner",
          },
          {
            external_product_id: 'ext_gloss',
            review_state: 'approved',
            title: "Gloss Bomb Oil Luminizing Lip Oil 'N Gloss",
          },
        ],
      },
    };
    const componentCandidates = app._debug.collectPdpComponentSimilarCandidates(baseProduct);

    const filtered = app._debug.excludeBundleComponentProductsFromSimilar({
      baseProduct,
      componentCandidates,
      products: [
        {
          product_id: 'sig_liner_visible',
          external_product_id: 'ext_liner',
          title: 'Visible liner component',
        },
        {
          product_id: 'ext_gloss',
          retrieval_source: 'reviewed_component_ref',
          title: 'Injected gloss component',
        },
        {
          product_id: 'sig_other_lip',
          external_product_id: 'ext_other_lip',
          title: 'Different lip product',
        },
        {
          merchant_id: 'shopify_store',
          product_id: 'shopify_alt',
          title: 'Different merchant alternative',
        },
      ],
    });

    expect(componentCandidates.map((item) => item.product_id)).toEqual(['ext_liner', 'ext_gloss']);
    expect(filtered).toEqual(
      expect.objectContaining({
        applied: true,
        dropped_count: 2,
      }),
    );
    expect(filtered.products.map((item) => item.product_id)).toEqual([
      'sig_other_lip',
      'shopify_alt',
    ]);

    const fetchArgs = app._debug.buildPdpSimilarFetchArgs({
      payload: { similar: { limit: 6 } },
      canonicalProductForPdp: {
        merchant_id: 'external_seed',
        product_id: 'ext_set',
        currency: 'USD',
      },
      canonicalProductRef: {
        merchant_id: 'external_seed',
        product_id: 'ext_set',
      },
      excludeItems: componentCandidates,
    });
    expect(fetchArgs.fetchArgs.options.exclude_items.map((item) => item.product_id)).toEqual([
      'ext_liner',
      'ext_gloss',
    ]);
  });

  test('excludes reviewed component refs even when set title is neutral', () => {
    const app = require('../src/server');
    const baseProduct = {
      product_id: 'ext_brightening_boost',
      title: 'Brightening Boost',
      seed_data: {
        bundle_component_refs: [
          {
            external_product_id: 'ext_peptide_serum',
            review_state: 'reviewed',
            title: 'The 6 Peptide Skin Booster Serum',
          },
          {
            external_product_id: 'ext_vitamin_c_serum',
            review_state: 'reviewed',
            title: 'Advanced The Vitamin C 23 Serum',
          },
        ],
      },
    };
    const componentCandidates = app._debug.collectPdpComponentSimilarCandidates(baseProduct);

    const filtered = app._debug.excludeBundleComponentProductsFromSimilar({
      baseProduct,
      componentCandidates,
      products: [
        {
          product_id: 'sig_peptide_visible',
          external_product_id: 'ext_peptide_serum',
          title: 'The 6 Peptide Skin Booster Serum',
        },
        {
          product_id: 'sig_other_serum',
          external_product_id: 'ext_other_serum',
          title: 'Different serum',
        },
      ],
    });

    expect(app._debug.isBundleOrSetPdpForComponentScopedSimilar(baseProduct)).toBe(false);
    expect(componentCandidates.map((item) => item.product_id)).toEqual([
      'ext_peptide_serum',
      'ext_vitamin_c_serum',
    ]);
    expect(filtered).toEqual(
      expect.objectContaining({
        applied: true,
        dropped_count: 1,
      }),
    );
    expect(filtered.products.map((item) => item.product_id)).toEqual(['sig_other_serum']);
  });

  test('detects missing similar card images separately from highlight readiness', () => {
    const app = require('../src/server');

    expect(
      app._debug.hasSimilarCardImage({
        title: 'Ready highlight without image',
        card_highlight: 'Soft glow finish',
      }),
    ).toBe(false);

    expect(
      app._debug.hasSimilarCardImage({
        title: 'Ready image',
        card_highlight: 'Soft glow finish',
        image_url: 'https://example.test/image.jpg',
      }),
    ).toBe(true);
  });

  test('preserves recommendation metadata when similar items are returned through canonical payload', () => {
    const app = require('../src/server');

    const merged = app._debug.mergeRecommendationModuleWithEnvelope(
      {
        strategy: 'related_products',
        items: [{ product_id: 'seller_only_old', title: 'Old unfiltered item' }],
      },
      {
        status: 'success',
        items: [{ product_id: 'similar_1', title: 'Filtered similar' }],
        metadata: {
          similar_status: 'ready',
          similar_confidence: 'medium',
          low_confidence: false,
          retrieval_mix: { external: 1, internal: 0 },
        },
      },
    );

    expect(merged).toEqual(
      expect.objectContaining({
        status: 'success',
        items: [{ product_id: 'similar_1', title: 'Filtered similar' }],
        metadata: expect.objectContaining({
          similar_status: 'ready',
          similar_confidence: 'medium',
          retrieval_mix: { external: 1, internal: 0 },
        }),
      }),
    );
  });

  test('filters seller-only similar cards at final recommendation merge', () => {
    const app = require('../src/server');

    const merged = app._debug.mergeRecommendationModuleWithEnvelope(
      {
        strategy: 'related_products',
        items: [],
      },
      {
        status: 'success',
        items: [
          {
            product_id: 'sig_seller_only',
            title: 'Seller Only Card',
            image_url: 'https://example.test/seller.jpg',
            shopping_card: { evidence_profile: 'seller_only', highlight: 'Seller-only copy' },
            search_card: { evidence_profile: 'seller_only', highlight_candidate: 'Seller-only copy' },
          },
          {
            product_id: 'sig_reviewed',
            title: 'Reviewed Card',
            image_url: 'https://example.test/reviewed.jpg',
            evidence_profile: 'official_pdp_seed_title',
            shopping_card: { evidence_profile: 'official_pdp_seed_title', highlight: 'Reviewed card' },
          },
        ],
        metadata: {
          similar_status: 'ready',
        },
      },
    );

    expect(merged.items).toEqual([
      expect.objectContaining({
        product_id: 'sig_reviewed',
        title: 'Reviewed Card',
      }),
    ]);
    expect(merged.metadata).toEqual(
      expect.objectContaining({
        final_public_similar_filtered_count: 1,
      }),
    );
  });

  test('sanitizes the serialized PDP similar module before response', () => {
    const app = require('../src/server');

    const modules = app._debug.sanitizePdpSimilarResponseModules([
      {
        type: 'similar',
        data: {
          status: 'success',
          items: [
            {
              product_id: 'sig_late_seller_only',
              title: 'Late Seller Only Card',
              image_url: 'https://example.test/late-seller.jpg',
              product_intel: { evidence_profile: 'community_supported' },
              shopping_card: { evidence_profile: 'seller_only', highlight: 'Seller-only copy' },
              search_card: { evidence_profile: 'seller_only', highlight_candidate: 'Seller-only copy' },
            },
            {
              product_id: 'sig_late_reviewed',
              title: 'Late Reviewed Card',
              image_url: 'https://example.test/late-reviewed.jpg',
              evidence_profile: 'official_pdp_seed_title',
              shopping_card: { evidence_profile: 'official_pdp_seed_title', highlight: 'Reviewed card' },
            },
          ],
          metadata: {
            similar_status: 'ready',
          },
        },
      },
    ]);

    expect(modules[0].data.items).toEqual([
      expect.objectContaining({
        product_id: 'sig_late_reviewed',
      }),
    ]);
    expect(modules[0].data.metadata).toEqual(
      expect.objectContaining({
        final_public_similar_filtered_count: 1,
      }),
    );
  });

  test('builds distinct offer ids for multiple external-seed offers in the same group', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_boj_dynasty_cream',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_boj_official_dynasty',
          source_kind: 'external_seed',
          source_tier: 'brand',
          source_payload: {
            title: 'Dynasty Cream',
            brand: 'Beauty of Joseon',
            merchant_name: 'Beauty of Joseon',
            price: 15,
            currency: 'USD',
            in_stock: true,
            destination_url: 'https://beautyofjoseon.com/products/dynasty-cream',
          },
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_boj_ohlolly_dynasty',
          source_kind: 'external_seed',
          source_tier: 'merchant',
          source_payload: {
            title: 'Beauty of Joseon Dynasty Cream',
            brand: 'Beauty of Joseon',
            merchant_name: 'Ohlolly',
            price: 24,
            currency: 'USD',
            in_stock: true,
            destination_url: 'https://ohlolly.com/products/beauty-of-joseon-dynasty-cream',
          },
        },
      ],
    });

    expect(offersData.offers_count).toBe(2);
    expect(new Set(offersData.offers.map((offer) => offer.offer_id)).size).toBe(2);
    expect(offersData.offers.map((offer) => offer.merchant_name)).toEqual(
      expect.arrayContaining(['Beauty of Joseon', 'Ohlolly']),
    );
  });

  test('labels external-seed marketplace offers from the source host when merchant name is just product brand', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_tf_lost_cherry',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'tom-ford:lch-sephora',
          source_kind: 'canonical_catalog',
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_tf_lch_official',
          source_kind: 'external_seed',
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'external_seed',
          product_id: 'tom-ford:lch-sephora',
          title: 'Lost Cherry Eau de Parfum',
          brand: 'Tom Ford',
          merchant_name: 'Tom Ford',
          price: 255,
          currency: 'USD',
          in_stock: true,
          source_url: 'https://sephora.com/products/tom-ford-lost-cherry-eau-de-parfum',
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_tf_lch_official',
          title: 'Lost Cherry Eau de Parfum',
          brand: 'Tom Ford Beauty',
          merchant_name: 'www.tomfordbeauty.com',
          price: 90,
          currency: 'USD',
          in_stock: true,
          source_url: 'https://www.tomfordbeauty.com/products/lost-cherry-eau-de-parfum',
        },
      ],
    });

    expect(offersData.offers.map((offer) => offer.merchant_name)).toEqual(
      expect.arrayContaining(['Sephora', 'Tom Ford Beauty']),
    );
    expect(offersData.offers.map((offer) => offer.merchant_name)).not.toContain('Tom Ford');
    expect(offersData.offers.map((offer) => offer.merchant_name)).not.toContain('www.tomfordbeauty.com');
  });

  test('does not select zero-price unavailable link-out rows as best price', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_tf_lost_cherry',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'tom-ford:lch-sephora-oos',
          source_kind: 'canonical_catalog',
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_tf_lch_official',
          source_kind: 'external_seed',
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'external_seed',
          product_id: 'tom-ford:lch-sephora-oos',
          title: 'Lost Cherry Eau de Parfum',
          brand: 'Tom Ford',
          merchant_name: 'Tom Ford',
          price: 0,
          currency: 'USD',
          in_stock: false,
          source_url: 'https://sephora.com/products/tom-ford-lost-cherry-eau-de-parfum',
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_tf_lch_official',
          title: 'Lost Cherry Eau de Parfum',
          brand: 'Tom Ford Beauty',
          merchant_name: 'www.tomfordbeauty.com',
          price: 90,
          currency: 'USD',
          in_stock: true,
          source_url: 'https://www.tomfordbeauty.com/products/lost-cherry-eau-de-parfum',
        },
      ],
    });

    const bestOffer = offersData.offers.find((offer) => offer.offer_id === offersData.best_price_offer_id);
    expect(bestOffer).toEqual(
      expect.objectContaining({
        product_id: 'ext_tf_lch_official',
        merchant_name: 'Tom Ford Beauty',
        price: { amount: 90, currency: 'USD' },
      }),
    );
  });

  test('collapses duplicate offers that are the same merchant listing', async () => {
    const app = require('../src/server');

    // Three external_seed scrape records of the ONE merchant listing — same
    // merchant, same checkout URL, same price, only the seed product_id
    // differs. They must collapse to a single offer instead of rendering as
    // three "sellers".
    const dynastySeedPayload = () => ({
      title: 'Dynasty Cream',
      brand: 'Beauty of Joseon',
      merchant_name: 'Beauty of Joseon',
      price: 15,
      currency: 'USD',
      in_stock: true,
      destination_url: 'https://beautyofjoseon.com/products/dynasty-cream',
    });

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_boj_dynasty_cream',
      debug: true,
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_boj_dynasty_scrape_a',
          source_kind: 'external_seed',
          source_payload: dynastySeedPayload(),
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_boj_dynasty_scrape_b',
          source_kind: 'external_seed',
          source_payload: dynastySeedPayload(),
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_boj_dynasty_scrape_c',
          source_kind: 'external_seed',
          source_payload: dynastySeedPayload(),
        },
      ],
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers).toHaveLength(1);
    expect(offersData.diagnostics.deduped_offer_count).toBe(2);
    expect(offersData.offers[0].merchant_name).toBe('Beauty of Joseon');
  });

  test('collapses same internal merchant offers with different prices to the lowest-total offer', async () => {
    const app = require('../src/server');
    const merchantId = 'merch_efbc46b4619cfbdf';
    const offerRows = [
      { productId: 'shopify_listing_00', price: 8.68, shipping: 5.5 },
      { productId: 'shopify_listing_01', price: 40.59, shipping: 0 },
      { productId: 'shopify_listing_02', price: 22.1, shipping: 0 },
      { productId: 'shopify_listing_03', price: 12.25, shipping: 0 },
      { productId: 'shopify_listing_04', price: 9.25, shipping: 0 },
      { productId: 'shopify_listing_05', price: 18.75, shipping: 0 },
      { productId: 'shopify_listing_06', price: 17.3, shipping: 0 },
      { productId: 'shopify_listing_07', price: 14.99, shipping: 0 },
      { productId: 'shopify_listing_08', price: 27.5, shipping: 0 },
      { productId: 'shopify_listing_09', price: 16.1, shipping: 0 },
      { productId: 'shopify_listing_10', price: 11.8, shipping: 0 },
      { productId: 'shopify_listing_11', price: 35.45, shipping: 0 },
      { productId: 'shopify_listing_12', price: 24.2, shipping: 0 },
    ];

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_same_merchant_prices',
      debug: true,
      members: offerRows.map((row) => ({
        merchant_id: merchantId,
        product_id: row.productId,
        platform: 'shopify',
      })),
      prefetchedProducts: offerRows.map((row) => ({
        merchant_id: merchantId,
        product_id: row.productId,
        title: 'Same Merchant Serum',
        merchant_name: 'Northwind',
        price: { amount: row.price, currency: 'USD' },
        currency: 'USD',
        shipping: { cost: { amount: row.shipping, currency: 'USD' } },
        in_stock: true,
      })),
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0]).toEqual(expect.objectContaining({
      merchant_id: merchantId,
      product_id: 'shopify_listing_04',
      price: { amount: 9.25, currency: 'USD' },
    }));
    expect(offersData.diagnostics.same_merchant_collapsed_offer_count).toBe(12);
  });

  test('keeps the in-stock offer when collapsing same internal merchant offers', async () => {
    const app = require('../src/server');
    const merchantId = 'merch_stock_priority';

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_same_merchant_stock',
      debug: true,
      members: [
        { merchant_id: merchantId, product_id: 'cheap_oos', platform: 'shopify' },
        { merchant_id: merchantId, product_id: 'available_full_price', platform: 'shopify' },
      ],
      prefetchedProducts: [
        {
          merchant_id: merchantId,
          product_id: 'cheap_oos',
          title: 'Same Merchant Cream',
          merchant_name: 'Stock Priority',
          price: { amount: 5, currency: 'USD' },
          currency: 'USD',
          in_stock: false,
        },
        {
          merchant_id: merchantId,
          product_id: 'available_full_price',
          title: 'Same Merchant Cream',
          merchant_name: 'Stock Priority',
          price: { amount: 12, currency: 'USD' },
          currency: 'USD',
          in_stock: true,
        },
      ],
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0]).toEqual(expect.objectContaining({
      merchant_id: merchantId,
      product_id: 'available_full_price',
      price: { amount: 12, currency: 'USD' },
    }));
  });

  test('preserves offers from different internal merchants', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_cross_merchant_preserved',
      debug: true,
      members: [
        { merchant_id: 'merch_alpha', product_id: 'alpha_listing', platform: 'shopify' },
        { merchant_id: 'merch_beta', product_id: 'beta_listing', platform: 'shopify' },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'merch_alpha',
          product_id: 'alpha_listing',
          title: 'Cross Merchant Toner',
          merchant_name: 'Alpha Store',
          price: { amount: 18, currency: 'USD' },
          currency: 'USD',
          in_stock: true,
        },
        {
          merchant_id: 'merch_beta',
          product_id: 'beta_listing',
          title: 'Cross Merchant Toner',
          merchant_name: 'Beta Store',
          price: { amount: 17, currency: 'USD' },
          currency: 'USD',
          in_stock: true,
        },
      ],
    });

    expect(offersData.offers_count).toBe(2);
    expect(offersData.offers).toHaveLength(2);
    expect(offersData.offers.map((offer) => offer.merchant_id)).toEqual(
      expect.arrayContaining(['merch_alpha', 'merch_beta']),
    );
    expect(offersData.diagnostics.same_merchant_collapsed_offer_count).toBe(0);
  });

  test('does not collapse different external_seed retailers by bucket merchant id', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_external_seed_retailers',
      debug: true,
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_retailer_sephora',
          source_kind: 'external_seed',
          source_payload: {
            title: 'External Seed Lip Oil',
            brand: 'Pivota Test',
            merchant_name: 'Sephora',
            price: { amount: 24, currency: 'USD' },
            currency: 'USD',
            in_stock: true,
            destination_url: 'https://www.sephora.com/product/external-seed-lip-oil',
          },
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_retailer_ulta',
          source_kind: 'external_seed',
          source_payload: {
            title: 'External Seed Lip Oil',
            brand: 'Pivota Test',
            merchant_name: 'Ulta Beauty',
            price: { amount: 24, currency: 'USD' },
            currency: 'USD',
            in_stock: true,
            destination_url: 'https://www.ulta.com/p/external-seed-lip-oil',
          },
        },
      ],
    });

    expect(offersData.offers_count).toBe(2);
    expect(offersData.offers).toHaveLength(2);
    expect(offersData.offers.map((offer) => offer.product_id)).toEqual(
      expect.arrayContaining(['ext_retailer_sephora', 'ext_retailer_ulta']),
    );
    expect(offersData.diagnostics.same_merchant_collapsed_offer_count).toBe(0);
  });

  test('marks external-seed offers even when group member rows do not carry source_kind', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'pg_ext_source_kind_contract',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_missing_source_kind',
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_missing_source_kind',
          title: 'Contract Lipstick',
          price: 25,
          currency: 'USD',
          in_stock: true,
          variants: [
            {
              variant_id: 'external-seller-default',
              title: 'Default',
              price: 25,
              currency: 'USD',
              in_stock: true,
            },
          ],
        },
      ],
    });

    expect(offersData.offers[0]).toEqual(
      expect.objectContaining({
        merchant_id: 'external_seed',
        product_id: 'ext_missing_source_kind',
        source_kind: 'external_seed',
      }),
    );
  });

  test('serves ADR-009 merch_obs_ external-seed members from the identity payload without an upstream fetch', async () => {
    // ADR-009 D2 keys crawl-onboarded external seeds on a per-brand observed
    // seller (merch_obs_<hash>) instead of the legacy shared external_seed
    // bucket. The member still carries source_kind='external_seed', so it must
    // hydrate straight from its identity payload (no upstream merchant API
    // exists for an observed seller) — proving the reconciled discrimination.
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_mojawa_observed_seller',
      debug: true,
      members: [
        {
          merchant_id: 'merch_obs_022b65d47a58b87a',
          product_id: 'ext_mojawa_us_shopify_1',
          source_kind: 'external_seed',
          source_tier: 'brand',
          merchant_name: 'Mojawa',
          source_payload: {
            title: 'Mojawa Air Bone-Conduction Headphones',
            brand: 'Mojawa',
            merchant_name: 'Mojawa',
            price: { amount: 159, currency: 'USD' },
            currency: 'USD',
            in_stock: true,
            destination_url: 'https://mojawa.com/products/air-bone-conduction-headphones',
            // Carries catalog offer truth, so the payload is authoritative and
            // the serving loop must not reach for a (non-existent) upstream API.
            catalog_offer_v1: {
              offer_id: 'offer_ext_mojawa_us_shopify_1',
              source_system: 'external_product_seeds_mirror_v1',
              source_ref: 'ext_mojawa_us_shopify_1',
            },
          },
        },
      ],
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers).toHaveLength(1);
    const offer = offersData.offers[0];
    expect(offer).toEqual(
      expect.objectContaining({
        merchant_id: 'merch_obs_022b65d47a58b87a',
        product_id: 'ext_mojawa_us_shopify_1',
        source: 'external_seed',
        source_kind: 'external_seed',
        purchase_route: 'affiliate_outbound',
        price: { amount: 159, currency: 'USD' },
      }),
    );
    // Seller name resolves to the observed seller, not the raw merch_obs_ id.
    expect(offer.merchant_name).toBe('Mojawa');
    expect(offer.merchant_name).not.toMatch(/^merch_obs_/);
    expect(offer.external_redirect_url).toBe(
      'https://mojawa.com/products/air-bone-conduction-headphones',
    );

    // Served straight from the identity payload: no upstream fetch, no
    // upstream savings hydration, and nothing left unresolved.
    expect(offersData.diagnostics.build_sources).toEqual(
      expect.objectContaining({
        identity_payload: 1,
        fetched: 0,
        hydrated: 0,
        unresolved: 0,
      }),
    );
    expect(offersData.diagnostics.member_fetches).toEqual([
      expect.objectContaining({
        merchant_id: 'merch_obs_022b65d47a58b87a',
        product_id: 'ext_mojawa_us_shopify_1',
        source: 'identity_payload',
      }),
    ]);
    expect(offersData.diagnostics.member_fetches[0]).toEqual(
      expect.not.objectContaining({ error_code: expect.anything() }),
    );
  });

  test('discriminates merch_obs_ external-seed supply from connected merchants in a mixed group', async () => {
    // The connected merchant must keep its internal-checkout path (prefetched /
    // upstream hydratable), while the merch_obs_ external seed is payload-served
    // and link-outs. Neither should regress the other.
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_mixed_supply_group',
      debug: true,
      members: [
        {
          merchant_id: 'merch_efbc46b4619cfbdf',
          product_id: 'shopify_connected_listing',
          merchant_name: 'Northwind',
          platform: 'shopify',
        },
        {
          merchant_id: 'merch_obs_022b65d47a58b87a',
          product_id: 'ext_mojawa_us_shopify_1',
          source_kind: 'external_seed',
          source_tier: 'brand',
          merchant_name: 'Mojawa',
          source_payload: {
            title: 'Mojawa Air Bone-Conduction Headphones',
            brand: 'Mojawa',
            merchant_name: 'Mojawa',
            price: { amount: 159, currency: 'USD' },
            currency: 'USD',
            in_stock: true,
            destination_url: 'https://mojawa.com/products/air-bone-conduction-headphones',
          },
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'merch_efbc46b4619cfbdf',
          product_id: 'shopify_connected_listing',
          title: 'Mojawa Air Bone-Conduction Headphones',
          brand: 'Mojawa',
          merchant_name: 'Northwind',
          price: { amount: 149, currency: 'USD' },
          currency: 'USD',
          in_stock: true,
        },
      ],
    });

    expect(offersData.offers_count).toBe(2);
    const connectedOffer = offersData.offers.find(
      (o) => o.merchant_id === 'merch_efbc46b4619cfbdf',
    );
    const observedOffer = offersData.offers.find(
      (o) => o.merchant_id === 'merch_obs_022b65d47a58b87a',
    );

    expect(connectedOffer).toEqual(
      expect.objectContaining({
        purchase_route: 'internal_checkout',
        price: { amount: 149, currency: 'USD' },
      }),
    );
    expect(connectedOffer.source_kind).not.toBe('external_seed');

    expect(observedOffer).toEqual(
      expect.objectContaining({
        source: 'external_seed',
        source_kind: 'external_seed',
        purchase_route: 'affiliate_outbound',
        price: { amount: 159, currency: 'USD' },
      }),
    );

    // The observed seed came from its payload (prefetched=1 for the connected
    // member; the seed is identity_payload), and nothing was left unresolved.
    expect(offersData.diagnostics.build_sources).toEqual(
      expect.objectContaining({
        identity_payload: 1,
        prefetched: 1,
        unresolved: 0,
      }),
    );
  });

  test('does not create zero-price external-seed offers from lightweight catalog member payloads', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_ordinary_niacinamide',
      debug: true,
      members: [
        {
          merchant_id: 'merch_store',
          product_id: 'internal_ordinary_niacinamide',
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ext_minimal_catalog_alias',
          source_kind: 'canonical_catalog',
          source_payload: {
            title: 'Niacinamide 10% + Zinc 1%',
            brand: 'The Ordinary',
            canonical_url: 'https://theordinary.com/en-us/niacinamide-10-zinc-1-serum-100436.html',
            content_key: 'ck_ordinary_niacinamide',
            pivota_signature_id: 'sig_member_alias',
          },
        },
      ],
      prefetchedProducts: [
        {
          merchant_id: 'merch_store',
          product_id: 'internal_ordinary_niacinamide',
          title: 'Niacinamide 10% + Zinc 1%',
          brand: 'The Ordinary',
          price: 12,
          currency: 'USD',
          in_stock: true,
        },
      ],
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers).toHaveLength(1);
    expect(offersData.offers[0]).toEqual(
      expect.objectContaining({
        merchant_id: 'merch_store',
        product_id: 'internal_ordinary_niacinamide',
        price: { amount: 12, currency: 'USD' },
      }),
    );
    expect(offersData.offers.some((offer) => offer.merchant_id === 'external_seed')).toBe(false);
    expect(offersData.diagnostics.build_sources.identity_payload).toBe(0);
    expect(offersData.diagnostics.unresolved_members).toEqual([
      expect.objectContaining({
        merchant_id: 'external_seed',
        product_id: 'ext_minimal_catalog_alias',
        reason: 'member_unavailable',
      }),
    ]);
  });

  test('decorates canonical PDP payloads with identity graph group and offer metadata', () => {
    const app = require('../src/server');

    const payload = app._debug.decoratePdpPayloadWithIdentity(
      {
        product: {
          product_id: 'sig_contract_lipstick',
          title: 'Contract Lipstick',
        },
      },
      {
        productGroupId: 'pg_ext_contract_lipstick',
        productLineId: 'pl_ext_contract_lipstick',
        reviewFamilyId: 'pl_ext_contract_lipstick',
        canonicalScope: 'multi_merchant_canonical',
        offersCount: 2,
      },
    );

    expect(payload).toEqual(
      expect.objectContaining({
        product_group_id: 'pg_ext_contract_lipstick',
        sellable_item_group_id: 'pg_ext_contract_lipstick',
        product_line_id: 'pl_ext_contract_lipstick',
        review_family_id: 'pl_ext_contract_lipstick',
        canonical_scope: 'multi_merchant_canonical',
        offers_count: 2,
        has_multiple_offers: true,
      }),
    );
    expect(payload.product).toEqual(
      expect.objectContaining({
        product_group_id: 'pg_ext_contract_lipstick',
        sellable_item_group_id: 'pg_ext_contract_lipstick',
        product_line_id: 'pl_ext_contract_lipstick',
        review_family_id: 'pl_ext_contract_lipstick',
        canonical_scope: 'multi_merchant_canonical',
        offers_count: 2,
        has_multiple_offers: true,
      }),
    );
  });

  test('hydrates zero canonical PDP product price from the default positive offer', () => {
    const app = require('../src/server');

    const defaultOfferId = 'of:v1:external_seed:sig_tf_lost_cherry:merchant:default__ext_official';
    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      {
        product: {
          product_id: 'sig_tf_lost_cherry',
          title: 'Lost Cherry Eau de Parfum',
          price: { current: { amount: 0, currency: 'USD' } },
          price_amount: 0,
          currency: 'USD',
        },
      },
      {
        default_offer_id: defaultOfferId,
        best_price_offer_id: defaultOfferId,
        offers: [
          {
            offer_id: 'of:v1:external_seed:sig_tf_lost_cherry:merchant:default__sephora',
            merchant_name: 'Sephora',
            price: { amount: 0, currency: 'USD' },
            inventory: { in_stock: false },
          },
          {
            offer_id: defaultOfferId,
            merchant_name: 'Tom Ford Beauty',
            price: { amount: 90, currency: 'USD' },
            inventory: { in_stock: true },
          },
        ],
      },
    );

    expect(payload.product).toEqual(
      expect.objectContaining({
        default_offer_id: defaultOfferId,
        best_price_offer_id: defaultOfferId,
        price_amount: 90,
        currency: 'USD',
        price_source: 'default_offer',
      }),
    );
    expect(payload.product.price.current).toEqual({ amount: 90, currency: 'USD' });
  });

  test('a catalog offer row with no currency is not priced in USD (gw#2458 review)', () => {
    const app = require('../src/server');
    const build = app._debug.buildCatalogSignatureGroupMemberFromIdentityRow;
    const noCurrency = build({ merchant_id: 'm1', product_id: 'p1', catalog_offer_price: 12, source_payload: {} });
    expect(JSON.stringify(noCurrency)).not.toContain('"USD"');
    const gbp = build({
      merchant_id: 'm1', product_id: 'p1', catalog_offer_price: 12, catalog_offer_currency: 'GBP', source_payload: {},
    });
    expect(JSON.stringify(gbp)).toContain('"GBP"');
  });

  test('a page the offers price gets its Buy / Add to Cart back (gw#2458 review)', () => {
    const app = require('../src/server');
    const offerId = 'of:v1:external_seed:sig_tf_lost_cherry:merchant:default__ext_official';
    const offers = {
      default_offer_id: offerId,
      best_price_offer_id: offerId,
      offers: [{ offer_id: offerId, merchant_name: 'Tom Ford Beauty', price: { amount: 90, currency: 'USD' }, inventory: { in_stock: true } }],
    };
    // Built unpriced (content listing at $0), so buildPdpPayload withheld the actions.
    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      { product: { product_id: 'sig_tf_lost_cherry', title: 'Lost Cherry', price_amount: 0, currency: 'USD' }, actions: [] },
      offers,
    );
    expect(payload.product.price.current).toEqual({ amount: 90, currency: 'USD' });
    expect(payload.actions.map((a) => a.action_type)).toEqual(['add_to_cart', 'buy_now']);

    const suppressed = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      { product: { product_id: 'sig_tf_lost_cherry', title: 'Lost Cherry', price_amount: 0, currency: 'USD', commerce_suppressed: true }, actions: [] },
      offers,
    );
    expect(suppressed.actions).toEqual([]);
  });

  test('an offer with no currency cannot price the page, and the page offers no purchase', () => {
    const app = require('../src/server');
    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      { product: { product_id: 'sig_no_cur', title: 'No Currency', price_amount: 0 }, actions: [] },
      { default_offer_id: 'o1', offers: [{ offer_id: 'o1', price: { amount: 24 }, inventory: { in_stock: true } }] },
    );
    expect(JSON.stringify(payload)).not.toContain('"USD"');
    expect(payload.actions).toEqual([]);
  });

  test('adds a price module when offer hydration supplies the first positive PDP price', () => {
    const app = require('../src/server');

    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      {
        product: {
          product_id: 'sig_roundlab_jelly_cleanser',
          title: 'Camellia Deep Collagen Jelly Mask Cleanser',
          currency: 'USD',
        },
        modules: [
          {
            module_id: 'm_variant',
            type: 'variant_selector',
            data: {
              selected_variant_id: 'roundlab_jelly_150ml',
            },
          },
        ],
      },
      {
        offer_source: 'group_fused',
        default_offer_id: 'offer_roundlab_official',
        best_price_offer_id: 'offer_roundlab_official',
        offers: [
          {
            offer_id: 'offer_roundlab_official',
            merchant_name: 'Round Lab',
            price: { amount: 21, currency: 'USD' },
            inventory: { in_stock: true },
          },
        ],
      },
    );

    expect(payload.product.price.current).toEqual({ amount: 21, currency: 'USD' });
    expect(payload.modules.find((module) => module.type === 'price_promo')).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          price: { amount: 21, currency: 'USD' },
        }),
      }),
    );
  });

  test('does not overwrite an existing positive canonical PDP product price', () => {
    const app = require('../src/server');

    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      {
        product: {
          product_id: 'sig_positive_price',
          title: 'Existing Price Product',
          price: { current: { amount: 120, currency: 'USD' } },
          price_amount: 120,
          currency: 'USD',
        },
      },
      {
        default_offer_id: 'offer_discount',
        best_price_offer_id: 'offer_discount',
        offers: [
          {
            offer_id: 'offer_discount',
            merchant_name: 'Discount Seller',
            price: { amount: 90, currency: 'USD' },
            inventory: { in_stock: true },
          },
        ],
      },
    );

    expect(payload.product.price.current).toEqual({ amount: 120, currency: 'USD' });
    expect(payload.product.price_amount).toBe(120);
    expect(payload.product.default_offer_id).toBe('offer_discount');
    expect(payload.product.price_source).toBeUndefined();
  });

  test('projects group-fused default offer price over canonical content price', () => {
    const app = require('../src/server');

    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      {
        product: {
          product_id: 'ext_cosrx_official_eye',
          title: 'Advanced Snail Peptide Eye Cream',
          price: { current: { amount: 28, currency: 'USD' } },
          price_amount: 28,
          currency: 'USD',
        },
        modules: [
          {
            module_id: 'm_price',
            type: 'price_promo',
            data: {
              price: { amount: 28, currency: 'USD' },
              promotions: [],
            },
          },
        ],
      },
      {
        offer_source: 'group_fused',
        default_offer_id: 'of_ulta_eye',
        best_price_offer_id: 'of_ulta_eye',
        offers: [
          {
            offer_id: 'of_ulta_eye',
            merchant_id: 'external_seed',
            product_id: 'ulta:eye',
            merchant_name: 'Ulta Beauty',
            price: { amount: 22, currency: 'USD' },
            inventory: { in_stock: true },
          },
        ],
      },
    );

    expect(payload.product.price.current).toEqual({ amount: 22, currency: 'USD' });
    expect(payload.product.price_amount).toBe(22);
    expect(payload.product.price_source).toBe('default_offer');
    expect(payload.modules.find((module) => module.type === 'price_promo')?.data?.price).toEqual({
      amount: 22,
      currency: 'USD',
    });
  });

  describe('the canonical card names the seller whose price it shows (prod 2026-09-27, sig_13336cf3c9eba86550f9f093)', () => {
    const JP = { merchant_id: 'merch_obs_62ef3242cdba113c', product_id: 'arencia_jp_8098508767385' };
    const US = { merchant_id: 'merch_obs_76494d8b4732254b', product_id: 'arencia_us_8098508767385' };
    // The card as get_pdp_v2 built it from the group's content member, the JP listing.
    const jpCard = () => ({
      product: {
        ...JP,
        title: 'Holy Hyssop Serum 12:1',
        description: 'Soothing hyssop serum.',
        merchant_name: 'Arencia Japan',
        url: 'https://arencia.jp/products/holy-hyssop-serum',
        canonical_url: 'https://arencia.jp/products/holy-hyssop-serum',
        purchase_route: 'affiliate_outbound',
        price: { current: { amount: 2400, currency: 'JPY' }, compare_at: { amount: 3000, currency: 'JPY' } },
        price_amount: 2400,
        currency: 'JPY',
        default_variant_id: JP.product_id,
        purchase_grain: 'product',
        variants: [
          {
            variant_id: JP.product_id,
            sku_id: JP.product_id,
            title: 'Default',
            options: [],
            price: { current: { amount: 2400, currency: 'JPY' } },
          },
        ],
      },
      modules: [{ module_id: 'm_price', type: 'price_promo', data: { price: { amount: 2400, currency: 'JPY' } } }],
    });
    const usOffer = {
      offer_id: 'of_us',
      ...US,
      merchant_name: 'Arencia',
      price: { amount: 15, currency: 'USD' },
      inventory: { in_stock: true },
      purchase_route: 'affiliate_outbound',
      external_redirect_url: 'https://arencia.com/products/holy-hyssop-serum',
      url: 'https://arencia.com/products/holy-hyssop-serum',
    };
    const jpOffer = {
      offer_id: 'of_jp',
      ...JP,
      merchant_name: 'Arencia Japan',
      price: { amount: 2400, currency: 'JPY' },
      inventory: { in_stock: true },
      url: 'https://arencia.jp/products/holy-hyssop-serum',
    };
    const offersData = (defaultOfferId) => ({
      offer_source: 'group_fused',
      default_offer_id: defaultOfferId,
      best_price_offer_id: 'of_us',
      offers: [usOffer, jpOffer],
    });

    test('a market-less buyer: the card is the US seller at 15 USD, with nothing of the JP listing left', () => {
      const app = require('../src/server');
      // The default id names the JPY offer here (what a raw-amount sort or a by-id preference can
      // produce); a USD buyer's card must still be priced in USD.
      const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(jpCard(), offersData('of_jp'), {
        servingCurrency: 'USD',
      });
      const card = payload.product;

      expect(card.price).toEqual({ amount: 15, currency: 'USD', current: { amount: 15, currency: 'USD' } });
      expect(card).toEqual(
        expect.objectContaining({
          ...US,
          merchant_name: 'Arencia',
          currency: 'USD',
          price_amount: 15,
          url: 'https://arencia.com/products/holy-hyssop-serum',
          external_redirect_url: 'https://arencia.com/products/holy-hyssop-serum',
          default_variant_id: US.product_id,
          purchase_grain: 'product',
          seller_source: 'default_offer',
          content_product_ref: JP,
          title: 'Holy Hyssop Serum 12:1',
          description: 'Soothing hyssop serum.',
        }),
      );
      expect(card.canonical_url).toBeUndefined();
      expect(card.variants).toEqual([
        expect.objectContaining({
          variant_id: US.product_id,
          sku_id: US.product_id,
          price: { current: { amount: 15, currency: 'USD' } },
        }),
      ]);
      expect(JSON.stringify(card)).not.toMatch(/JPY|arencia\.jp|Arencia Japan/);
      expect(payload.modules.find((module) => module.type === 'price_promo').data.price).toEqual({
        amount: 15,
        currency: 'USD',
      });
    });

    test('an offer with variants brings its own variants to the card', () => {
      const app = require('../src/server');
      const variantOffer = {
        ...usOffer,
        variant_id: 'us_v_30ml',
        selected_variant_id: 'us_v_30ml',
        variants: [
          { variant_id: 'us_v_15ml', title: '15 mL', price: { current: { amount: 9, currency: 'USD' } } },
          { variant_id: 'us_v_30ml', title: '30 mL', price: { current: { amount: 15, currency: 'USD' } } },
        ],
      };
      const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
        jpCard(),
        { offer_source: 'group_fused', default_offer_id: 'of_us', best_price_offer_id: 'of_us', offers: [variantOffer, jpOffer] },
        { servingCurrency: 'USD' },
      );

      expect(payload.product.variants).toEqual(variantOffer.variants);
      expect(payload.product.default_variant_id).toBe('us_v_30ml');
      expect(payload.product.purchase_grain).toBe('variant');
    });

    test('a signature-route card keeps its public page id and route fields; the listing ids follow the offer', () => {
      const app = require('../src/server');
      const sigCard = jpCard();
      sigCard.product = {
        ...sigCard.product,
        product_id: 'sig_arenciajpholyhyssop',
        source_product_id: JP.product_id,
        product_key: `prod::external_seed::external_seed::${JP.product_id}`,
        pivota_signature_id: 'sig_arenciajpholyhyssop',
        pivota_canonical_url: 'https://agent.pivota.cc/products/sig_arenciajpholyhyssop',
        canonical_url: 'https://agent.pivota.cc/products/sig_arenciakeeper',
      };
      const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(sigCard, offersData('of_us'), {
        servingCurrency: 'USD',
      });
      const card = payload.product;

      expect(card).toEqual(
        expect.objectContaining({
          product_id: 'sig_arenciajpholyhyssop',
          pivota_signature_id: 'sig_arenciajpholyhyssop',
          pivota_canonical_url: 'https://agent.pivota.cc/products/sig_arenciajpholyhyssop',
          canonical_url: 'https://agent.pivota.cc/products/sig_arenciakeeper',
          source_product_id: US.product_id,
          merchant_id: US.merchant_id,
          merchant_name: 'Arencia',
          default_variant_id: US.product_id,
          content_product_ref: JP,
        }),
      );
      expect(card.product_key).toBeUndefined();
      expect(card.price.current).toEqual({ amount: 15, currency: 'USD' });
    });

    test('a sig_ card naming no listing is its own offer\'s card when the seller is the same', () => {
      const app = require('../src/server');
      const sigCard = {
        product: {
          product_id: 'sig_arenciaus',
          merchant_id: US.merchant_id,
          title: 'Holy Hyssop Serum 12:1',
          url: 'https://agent.pivota.cc/products/sig_arenciaus',
          destination_url: 'https://agent.pivota.cc/products/sig_arenciaus',
          price: { current: { amount: 15, currency: 'USD' } },
        },
      };
      const ownOffers = { offer_source: 'group_fused', default_offer_id: 'of_us', best_price_offer_id: 'of_us', offers: [usOffer] };

      for (const options of [{ servingCurrency: 'USD' }, { servingCurrency: 'USD', cardListingId: US.product_id }]) {
        const card = app._debug.hydrateCanonicalPdpPayloadFromOffers(sigCard, ownOffers, options).product;
        expect(card).toEqual(
          expect.objectContaining({
            product_id: 'sig_arenciaus',
            url: 'https://agent.pivota.cc/products/sig_arenciaus',
            destination_url: 'https://agent.pivota.cc/products/sig_arenciaus',
          }),
        );
        expect(card.seller_source).toBeUndefined();
      }

      // The listing the caller resolved it from is a different one: that IS another seller's card.
      const otherListing = app._debug.hydrateCanonicalPdpPayloadFromOffers(
        { product: { ...sigCard.product, merchant_id: JP.merchant_id } },
        ownOffers,
        { servingCurrency: 'USD', cardListingId: JP.product_id },
      ).product;
      expect(otherListing).toEqual(
        expect.objectContaining({ product_id: 'sig_arenciaus', source_product_id: US.product_id, merchant_id: US.merchant_id }),
      );
      expect(otherListing.content_product_ref).toEqual({ merchant_id: JP.merchant_id, product_id: JP.product_id });
    });

    test('the price module drops the content seller\'s compare-at and promotions with its price', () => {
      const app = require('../src/server');
      const card = jpCard();
      card.modules = [
        {
          module_id: 'm_price',
          type: 'price_promo',
          data: {
            price: { amount: 2400, currency: 'JPY' },
            compare_at: { amount: 3000, currency: 'JPY' },
            promotions: [{ label: '20% off (JP store)' }],
          },
        },
      ];
      const projected = app._debug.hydrateCanonicalPdpPayloadFromOffers(card, offersData('of_us'), { servingCurrency: 'USD' });
      expect(projected.modules.find((module) => module.type === 'price_promo').data).toEqual({
        price: { amount: 15, currency: 'USD' },
        promotions: [],
      });

      // Same listing, same currency: its own compare-at and promotions stay.
      const own = app._debug.hydrateCanonicalPdpPayloadFromOffers(card, offersData('of_jp'), { servingCurrency: 'JPY' });
      expect(own.modules.find((module) => module.type === 'price_promo').data).toEqual({
        price: { amount: 2400, currency: 'JPY' },
        compare_at: { amount: 3000, currency: 'JPY' },
        promotions: [{ label: '20% off (JP store)' }],
      });
    });

    test('the card\'s variant selector is rebuilt from the offer\'s variants', () => {
      const app = require('../src/server');
      const card = jpCard();
      card.modules = [
        {
          module_id: 'm_variant',
          type: 'variant_selector',
          data: {
            selected_variant_id: 'jp_v_30ml',
            variants: [{ variant_id: 'jp_v_30ml', options: [{ name: 'Size', value: '30 mL' }] }],
            product_line_options: [{ option_id: 'a' }, { option_id: 'b' }],
          },
        },
      ];
      const variantOffer = {
        ...usOffer,
        selected_variant_id: 'us_v_30ml',
        variants: [
          { variant_id: 'us_v_30ml', title: '30 mL', options: [{ name: 'Size', value: '30 mL' }], price: { current: { amount: 15, currency: 'USD' } } },
          { variant_id: 'us_v_50ml', title: '50 mL', options: [{ name: 'Size', value: '50 mL' }], price: { current: { amount: 22, currency: 'USD' } } },
        ],
      };
      const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
        card,
        { offer_source: 'group_fused', default_offer_id: 'of_us', best_price_offer_id: 'of_us', offers: [variantOffer, jpOffer] },
        { servingCurrency: 'USD' },
      );
      const selector = payload.modules.find((module) => module.type === 'variant_selector').data;
      expect(selector.selected_variant_id).toBe('us_v_30ml');
      expect(selector.variants.map((variant) => variant.variant_id)).toEqual(['us_v_30ml', 'us_v_50ml']);
      expect(selector.product_line_options).toEqual([{ option_id: 'a' }, { option_id: 'b' }]);
    });

    test('a JP buyer: the card stays the JP listing at 2400 JPY and names no other seller', () => {
      const app = require('../src/server');
      const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(jpCard(), offersData('of_jp'), {
        servingCurrency: 'JPY',
      });
      const card = payload.product;

      expect(card).toEqual(expect.objectContaining({ ...JP, merchant_name: 'Arencia Japan', currency: 'JPY' }));
      expect(card.price.current).toEqual({ amount: 2400, currency: 'JPY' });
      expect(card.seller_source).toBeUndefined();
      expect(card.content_product_ref).toBeUndefined();
    });

    test('a card opened through the seed-lane alias is the same listing as its observed-seller offer', () => {
      const app = require('../src/server');
      const aliasCard = jpCard();
      aliasCard.product = {
        ...aliasCard.product,
        merchant_id: 'external_seed',
        product_id: US.product_id,
        merchant_name: 'Arencia',
        url: 'https://arencia.com/products/holy-hyssop-serum',
      };
      const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(aliasCard, offersData('of_us'), {
        servingCurrency: 'USD',
      });

      expect(payload.product).toEqual(
        expect.objectContaining({ merchant_id: 'external_seed', product_id: US.product_id, currency: 'USD' }),
      );
      expect(payload.product.seller_source).toBeUndefined();
    });

    test('the opened product\'s own offer, alone in another currency, still prices its own card', () => {
      const app = require('../src/server');
      const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
        jpCard(),
        { offer_source: 'group_fused', default_offer_id: 'of_jp', best_price_offer_id: 'of_jp', offers: [jpOffer] },
        { servingCurrency: 'USD' },
      );

      expect(payload.product).toEqual(expect.objectContaining({ ...JP, currency: 'JPY' }));
      expect(payload.product.seller_source).toBeUndefined();
    });
  });

  test('removes zero canonical PDP product price when no positive offer price exists', () => {
    const app = require('../src/server');

    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      {
        product: {
          product_id: 'sig_unknown_price',
          title: 'Unknown Price Product',
          price: { current: { amount: 0, currency: 'USD' } },
          price_amount: 0,
          priceAmount: 0,
          currency: 'USD',
          variants: [
            {
              variant_id: 'unknown-default',
              title: 'Default',
              price: { current: { amount: 0, currency: 'USD' } },
              price_amount: 0,
            },
          ],
        },
      },
      {
        default_offer_id: 'offer_unknown',
        best_price_offer_id: 'offer_unknown',
        offers: [
          {
            offer_id: 'offer_unknown',
            merchant_name: 'Retailer',
            inventory: { in_stock: true },
          },
        ],
      },
    );

    expect(payload.product.price).toBeUndefined();
    expect(payload.product.price_amount).toBeUndefined();
    expect(payload.product.priceAmount).toBeUndefined();
    expect(payload.product.variants[0].price).toBeUndefined();
    expect(payload.product.variants[0].price_amount).toBeUndefined();
  });

  test('hydrates empty canonical PDP media from the default offer variant images', () => {
    const app = require('../src/server');

    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      {
        product: {
          product_id: 'sig_tf_lost_cherry',
          title: 'Lost Cherry Eau de Parfum',
          price: { current: { amount: 0, currency: 'USD' } },
          availability: { in_stock: false },
          variants: [
            {
              variant_id: 'canonical_empty',
              price: { current: { amount: 0, currency: 'USD' } },
              availability: { in_stock: false },
            },
          ],
        },
        modules: [],
      },
      {
        default_offer_id: 'offer_tom_ford',
        best_price_offer_id: 'offer_tom_ford',
        offers: [
          {
            offer_id: 'offer_tom_ford',
            merchant_name: 'Tom Ford Beauty',
            price: { amount: 90, currency: 'USD' },
            inventory: { in_stock: true },
            variants: [
              {
                variant_id: 'T81201',
                image_url:
                  'https://cdn.shopify.com/s/files/1/0761/9690/5173/files/tf_sku_T81201_2000x2000_0_8359c3e5-56ed-4121-b16b-14768c0c2c64.png?v=1777211432',
              },
              {
                variant_id: 'T8ML01',
                image_url:
                  'https://pivota-agent-production.up.railway.app/catalog-image-cache/cc/cc717e19f368e4114ca16966224f788e2566f5416ac913c1405898d86039e915.webp',
              },
              {
                variant_id: 'T8ML02',
                image_url:
                  'https://pivota-agent-production.up.railway.app/catalog-image-cache/a7/a7b2c6fc65f11cc3037c6ba5d180064a1d84e1ae77814d77ecc9ef742c47e9c4.webp',
              },
            ],
          },
        ],
      },
    );

    expect(payload.product.image_url).toContain('/catalog-image-cache/cc/');
    expect(payload.product.images).toHaveLength(2);
    expect(payload.product.image_source).toBe('default_offer');
    const mediaGallery = payload.modules.find((module) => module.type === 'media_gallery');
    expect(mediaGallery?.data?.items).toEqual([
      expect.objectContaining({
        type: 'image',
        url: expect.stringContaining('/catalog-image-cache/cc/'),
        source: 'default_offer',
      }),
      expect.objectContaining({
        type: 'image',
        url: expect.stringContaining('/catalog-image-cache/a7/'),
        source: 'default_offer',
      }),
    ]);
    expect(payload.product.images.some((url) => url.includes('tf_sku_T81201_2000x2000_0'))).toBe(false);
  });

  test('preserves existing canonical PDP media gallery when present', () => {
    const app = require('../src/server');

    const payload = app._debug.hydrateCanonicalPdpPayloadFromOffers(
      {
        product: {
          product_id: 'sig_has_media',
          title: 'Has Media',
          image_url: 'https://example.com/existing.jpg',
          images: ['https://example.com/existing.jpg'],
          price: { current: { amount: 10, currency: 'USD' } },
        },
        modules: [
          {
            module_id: 'm_media',
            type: 'media_gallery',
            priority: 100,
            data: {
              items: [{ type: 'image', url: 'https://example.com/existing.jpg' }],
            },
          },
        ],
      },
      {
        default_offer_id: 'offer_with_media',
        offers: [
          {
            offer_id: 'offer_with_media',
            price: { amount: 9, currency: 'USD' },
            images: ['https://example.com/offer.jpg'],
          },
        ],
      },
    );

    expect(payload.product.image_url).toBe('https://example.com/existing.jpg');
    expect(payload.product.image_source).toBeUndefined();
    expect(payload.modules.find((module) => module.type === 'media_gallery')?.data?.items).toEqual([
      { type: 'image', url: 'https://example.com/existing.jpg' },
    ]);
  });

  test('builds external-seed offers from serialized mirror source payloads', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'pg_ext_mac_russian_red',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_mac_russian_red_ulta',
          source_kind: 'external_seed',
          source_payload: {
            seed_data: JSON.stringify({
              title: 'MAC MACximal Silky Matte Lipstick',
              brand: 'MAC',
              merchant_name: 'Ulta Beauty',
              price_amount: '25.00',
              price_currency: 'USD',
              in_stock: true,
              destination_url: 'https://www.ulta.com/p/macximal-silky-matte-lipstick-pimprod2044115',
              image_urls: ['https://images.ulta.com/mac-russian-red.jpg'],
              variants: [
                {
                  variant_id: 'ulta-russian-red',
                  title: 'Russian Red',
                  price_amount: '25.00',
                  currency: 'USD',
                  in_stock: true,
                },
              ],
            }),
            external_seed: JSON.stringify({
              external_product_id: 'ext_mac_russian_red_ulta',
              merchant_name: 'Ulta Beauty',
            }),
          },
        },
      ],
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers[0]).toEqual(
      expect.objectContaining({
        merchant_id: 'external_seed',
        product_id: 'ext_mac_russian_red_ulta',
        merchant_name: 'Ulta Beauty',
        source_url: 'https://www.ulta.com/p/macximal-silky-matte-lipstick-pimprod2044115',
        inventory: { in_stock: true },
      }),
    );
    expect(offersData.offers[0].variants[0]).toEqual(
      expect.objectContaining({
        variant_id: 'ulta-russian-red',
        title: 'Russian Red',
      }),
    );
  });

  test('prefers current external-seed detail over stale group member source payloads', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_pixi_lower_lash',
      preferredMerchantId: 'external_seed',
      preferredProductId: 'ext_pixi_lower_lash',
      debug: true,
      prefetchedProducts: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_pixi_lower_lash',
          id: 'ext_pixi_lower_lash',
          title: 'Lower Lash Mascara',
          brand: 'PIXI BEAUTY',
          merchant_name: 'pixibeauty.com',
          price: { amount: 12, currency: 'USD' },
          price_amount: 12,
          currency: 'USD',
          in_stock: true,
          source: 'external_seed_db',
          source_url: 'https://pixibeauty.com/products/lower-lash-mascara',
          variants: [
            {
              variant_id: 'lower-lash-default',
              title: 'Default',
              price: 12,
              currency: 'USD',
              in_stock: true,
            },
          ],
        },
      ],
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_pixi_lower_lash',
          source_kind: 'canonical_catalog',
          source_payload: {
            title: 'Lower Lash Mascara',
            brand: 'PIXI BEAUTY',
            merchant_name: 'pixibeauty.com',
            price_amount: 11,
            price_currency: 'USD',
            destination_url: 'https://pixibeauty.com/products/lower-lash-mascara',
            variants: [
              {
                variant_id: 'lower-lash-default',
                title: 'Default',
                price: 11,
                currency: 'USD',
                in_stock: true,
              },
            ],
          },
        },
      ],
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers[0]).toEqual(
      expect.objectContaining({
        merchant_id: 'external_seed',
        product_id: 'ext_pixi_lower_lash',
        price: { amount: 12, currency: 'USD' },
      }),
    );
    expect(offersData.offers[0].variants[0]).toEqual(
      expect.objectContaining({
        variant_id: 'lower-lash-default',
        price: { current: { amount: 12, currency: 'USD' } },
      }),
    );
    expect(offersData.diagnostics.build_sources.prefetched).toBe(1);
    expect(JSON.stringify(offersData.offers[0])).not.toContain('"amount":11');
  });

  test('preserves catalog offer truth over external-seed detail when identity member carries offer facts', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_theordinary_alpha_arbutin',
      preferredMerchantId: 'external_seed',
      preferredProductId: 'ext_theordinary_alpha_arbutin_ulta',
      debug: true,
      prefetchedProducts: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_theordinary_alpha_arbutin_ulta',
          id: 'ext_theordinary_alpha_arbutin_ulta',
          title: 'Alpha Arbutin 2% + HA',
          brand: 'The Ordinary',
          merchant_name: 'Ulta Beauty',
          price: { amount: 99, currency: 'USD' },
          price_amount: 99,
          currency: 'USD',
          in_stock: true,
          source: 'external_seed_db',
          source_url: 'https://www.ulta.com/p/stale-alpha-arbutin',
          variants: [
            {
              variant_id: 'stale-default',
              title: 'Default',
              price: 99,
              currency: 'USD',
              in_stock: true,
            },
          ],
        },
      ],
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_theordinary_alpha_arbutin_ulta',
          source_kind: 'canonical_catalog',
          source_payload: {
            title: 'Alpha Arbutin 2% + HA',
            brand: 'The Ordinary',
            merchant_name: 'Ulta Beauty',
            price_amount: 11.5,
            currency: 'USD',
            destination_url: 'https://www.ulta.com/p/alpha-arbutin-2-ha',
            catalog_offer_v1: {
              offer_id: 'catalog_offer_ulta_alpha_arbutin',
              sku_key: 'sku_ulta_alpha_arbutin',
            },
            variants: [
              {
                variant_id: 'catalog-30ml',
                title: '30 ml',
                price: 11.5,
                currency: 'USD',
                in_stock: true,
              },
            ],
          },
        },
      ],
    });

    expect(offersData.offers_count).toBe(1);
    expect(offersData.offers[0]).toEqual(
      expect.objectContaining({
        merchant_id: 'external_seed',
        product_id: 'ext_theordinary_alpha_arbutin_ulta',
        price: { amount: 11.5, currency: 'USD' },
        source_url: 'https://www.ulta.com/p/alpha-arbutin-2-ha',
      }),
    );
    expect(offersData.offers[0].variants[0]).toEqual(
      expect.objectContaining({
        variant_id: 'catalog-30ml',
        price: { current: { amount: 11.5, currency: 'USD' } },
      }),
    );
    expect(offersData.diagnostics.build_sources.identity_payload).toBe(1);
    expect(JSON.stringify(offersData.offers[0])).not.toContain('"amount":99');
  });

  test('uses preferred external-seed product id as default offer when merchant id is shared', async () => {
    const app = require('../src/server');

    const offersData = await app._debug.buildOffersFromGroupMembers({
      productGroupId: 'sig_cosrx_eye',
      preferredMerchantId: 'external_seed',
      preferredProductId: 'ulta:cosrx-eye',
      members: [
        {
          merchant_id: 'external_seed',
          product_id: 'ext_cosrx_eye_official',
          source_kind: 'canonical_catalog',
          source_payload: {
            title: 'Advanced Snail Peptide Eye Cream',
            brand: 'COSRX',
            merchant_name: 'COSRX',
            price_amount: 28,
            price_currency: 'USD',
            destination_url: 'https://www.cosrx.com/products/advanced-snail-peptide-eye-cream',
            variants: [
              {
                variant_id: 'official_085',
                title: '0.85 fl oz',
                price: '28.00',
                currency: 'USD',
              },
            ],
          },
          is_primary: true,
        },
        {
          merchant_id: 'external_seed',
          product_id: 'ulta:cosrx-eye',
          source_kind: 'canonical_catalog',
          source_payload: {
            title: 'Advanced Snail Peptide Eye Cream',
            brand: 'COSRX',
            merchant_name: 'Ulta Beauty',
            price_amount: 22,
            price_currency: 'USD',
            destination_url: 'https://www.ulta.com/p/advanced-snail-peptide-eye-cream',
            variants: [
              {
                variant_id: 'ulta_085',
                title: '0.85 fl oz',
                price: '22.00',
                currency: 'USD',
              },
            ],
          },
        },
      ],
    });

    const defaultOffer = offersData.offers.find((offer) => offer.offer_id === offersData.default_offer_id);
    expect(offersData.offers_count).toBe(2);
    expect(defaultOffer).toEqual(
      expect.objectContaining({
        product_id: 'ulta:cosrx-eye',
        price: { amount: 22, currency: 'USD' },
      }),
    );
  });
  describe('sibling offers are priced in the buyer currency (Peng 2026-09-26)', () => {
    const member = (merchantId, productId, currency, amount) => ({
      merchant_id: merchantId,
      product_id: productId,
      source_kind: 'external_seed',
      source_payload: {
        title: 'Great Barrier Relief',
        brand: 'KraveBeauty',
        merchant_name: merchantId,
        price: { amount, currency },
        currency,
      },
    });
    // Prod 2026-09-27: 12 sellable-item groups mix a JPY or EUR seller with USD ones.
    const members = [
      member('merch_obs_brand', 'ext_opened_jpy', 'JPY', 3800),
      member('merch_obs_us', 'ext_sibling_usd', 'USD', 28),
      member('merch_obs_jp', 'ext_sibling_jpy', 'JPY', 3500),
      member('merch_obs_eu', 'ext_sibling_eur', 'EUR', 26),
    ];
    const build = async (extra = {}) => {
      const app = require('../src/server');
      const offersData = await app._debug.buildOffersFromGroupMembers({
        productGroupId: 'sig_krave_gbr',
        debug: true,
        members,
        preferredMerchantId: 'merch_obs_brand',
        preferredProductId: 'ext_opened_jpy',
        ...extra,
      });
      return offersData;
    };
    const served = (offersData) => (offersData?.offers || []).map((offer) => [offer.product_id, offer.price?.currency]).sort();

    test('a market-less buyer\'s default and best-price offer are priced in USD, even when the opened JPY product is preferred', async () => {
      const offersData = await build();
      const offerById = new Map(offersData.offers.map((offer) => [offer.offer_id, offer]));
      // Raw-amount sorts across currencies: the opened JPY product was the preferred default.
      expect(offerById.get(offersData.default_offer_id)).toEqual(expect.objectContaining({ product_id: 'ext_sibling_usd' }));
      expect(offerById.get(offersData.best_price_offer_id)).toEqual(expect.objectContaining({ product_id: 'ext_sibling_usd' }));
      // A JP buyer's default is the opened product.
      const jp = await build({ buyerMarket: 'JP', servingCurrency: undefined });
      const jpById = new Map(jp.offers.map((offer) => [offer.offer_id, offer]));
      expect(jpById.get(jp.default_offer_id)).toEqual(expect.objectContaining({ product_id: 'ext_opened_jpy' }));
    });

    test('a market-less buyer keeps the product they opened and only USD siblings', async () => {
      const offersData = await build();
      expect(served(offersData)).toEqual([['ext_opened_jpy', 'JPY'], ['ext_sibling_usd', 'USD']]);
      expect(offersData.offers_count).toBe(2);
      expect(offersData.diagnostics).toEqual(expect.objectContaining({
        serving_currency: 'USD',
        serving_currency_filtered_offer_count: 2,
      }));
    });

    test('the buyer market decides: a JP buyer keeps JPY siblings, an unpriceable one only the opened product', async () => {
      expect(served(await build({ buyerMarket: 'JP' }))).toEqual([['ext_opened_jpy', 'JPY'], ['ext_sibling_jpy', 'JPY']]);
      expect(served(await build({ servingCurrency: 'EUR' }))).toEqual([['ext_opened_jpy', 'JPY'], ['ext_sibling_eur', 'EUR']]);
      expect(served(await build({ servingCurrency: null }))).toEqual([['ext_opened_jpy', 'JPY']]);
    });

    test('a PDP opened through the seed-lane alias keeps its own offer from the observed seller', async () => {
      // get_pdp_v2 requested as merchant `external_seed`; the identity member is `merch_obs_...`
      // (ADR-009). The opened JPY offer is the only member: dropping it would leave no buy option.
      const openedOnly = [member('merch_obs_brand', 'ext_opened_jpy', 'JPY', 3800)];
      const offersData = await build({ members: openedOnly, preferredMerchantId: 'external_seed' });
      expect(served(offersData)).toEqual([['ext_opened_jpy', 'JPY']]);
      // With siblings: still the opened one plus the buyer-currency siblings only.
      expect(served(await build({ preferredMerchantId: 'external_seed' })))
        .toEqual([['ext_opened_jpy', 'JPY'], ['ext_sibling_usd', 'USD']]);
      // Only the seed-lane alias is widened: a PDP opened at a connected merchant does not claim a
      // same-id seed listing as its own, so that listing is a sibling and must be in the buyer currency.
      expect(await build({ members: openedOnly, preferredMerchantId: 'merch_store_connected' })).toBeNull();
      const usdListing = [member('merch_obs_brand', 'ext_opened_jpy', 'USD', 28)];
      expect(served(await build({ members: usdListing, preferredMerchantId: 'merch_store_connected' })))
        .toEqual([['ext_opened_jpy', 'USD']]);
    });

    test('with no opened product among the members (sibling fallback), none of another currency is kept', async () => {
      const offersData = await build({ preferredMerchantId: 'merch_obs_other', preferredProductId: 'ext_not_a_member' });
      expect(served(offersData)).toEqual([['ext_sibling_usd', 'USD']]);
      expect(await build({ preferredProductId: 'ext_not_a_member', servingCurrency: 'SGD' })).toBeNull();
    });
  });
});
