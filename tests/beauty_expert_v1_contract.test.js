const {
  buildBeautyExpertV1Response,
  attachBeautyExpertV1ToResponse,
  projectBeautyExpertAuthorityResponse,
} = require('../src/modules/orchestration/aurora_beauty/beautyExpertV1');
const {
  handleAuroraBeautyOrchestration,
} = require('../src/modules/orchestration/aurora_beauty');

describe('beauty_expert_v1 contract', () => {
  test('builds a normalized compare response from grounded beauty products', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        raw_user_goal: 'I have oily skin, what sunscreen should I buy?',
      },
      metadata: {
        source: 'shopping_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'I have oily skin, what sunscreen should I buy?',
        },
      },
      response: {
        products: [
          {
            id: 'sku_1',
            merchant_id: 'm_1',
            title: 'Fluid Sunscreen',
            why_this_one: 'Keeps the finish lighter and smoother under makeup.',
          },
          {
            id: 'sku_2',
            merchant_id: 'm_2',
            title: 'Matte Sunscreen',
            why_this_one: 'Leans more matte and shine-controlling if you want less slip.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.contract_version).toBe('beauty_expert_v1');
    expect(result.mode).toBe('category_compare');
    expect(result.reco_bundle.lead_picks).toHaveLength(1);
    expect(result.reco_bundle.support_picks).toHaveLength(1);
    expect(result.compare_axes.length).toBeGreaterThan(0);
    expect(result.next_actions.map((action) => action.type)).toContain('compare_same_type');
  });

  test('keeps balanced lead tradeoffs out of the matte axis bucket', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        raw_user_goal: 'I have oily skin, what sunscreen should I buy?',
      },
      metadata: {
        source: 'shopping_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'I have oily skin, what sunscreen should I buy?',
        },
      },
      response: {
        products: [
          {
            id: 'sku_lead',
            merchant_id: 'm_1',
            title: 'Balanced Sunscreen',
            why_this_one:
              'Keeps the finish lighter and smoother under makeup when you do not want to go too dewy or too matte.',
          },
          {
            id: 'sku_matte',
            merchant_id: 'm_2',
            title: 'Matte Sunscreen',
            why_this_one: 'Leans more matte and shine-controlling if you want less slip.',
          },
          {
            id: 'sku_dewy',
            merchant_id: 'm_3',
            title: 'Dewy Sunscreen',
            why_this_one: 'Leans fresher and dewier if you want a bit more hydration.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.compare_axes.map((axis) => axis.label)).toEqual([
      'lighter / smoother finish',
      'matte / shine control',
      'more hydration / dewier finish',
    ]);
  });

  test('explicit beauty compare keeps stable axes even when reasons are long-form', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        raw_user_goal: 'I have oily skin. What serum should I buy?',
      },
      metadata: {
        source: 'shopping_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'I have oily skin. What serum should I buy?',
        },
      },
      response: {
        products: [
          {
            id: 'sku_treatment',
            merchant_id: 'm_1',
            title: 'Niacinamide Serum',
            why_this_one:
              'This serum contains a high concentration of niacinamide (vitamin B3) and zinc PCA to support the skin barrier while helping balance oil.',
          },
          {
            id: 'sku_moisturizer',
            merchant_id: 'm_2',
            title: 'Barrier Lotion',
            why_this_one: 'Adds more hydration and barrier support in a lightweight daily lotion.',
          },
          {
            id: 'sku_spf',
            merchant_id: 'm_3',
            title: 'Sun Serum',
            why_this_one: 'Provides a serum-like sunscreen texture with SPF 50+ protection.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.compare_axes.map((axis) => axis.label)).toEqual([
      'targeted treatment / balancing serum',
      'more hydration / dewier finish',
      'serum-like / thinner feel',
    ]);
  });

  test('dedupes deal/subscription variants and builds axes from product titles when reasons are missing', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        raw_user_goal: 'I have oily skin, what sunscreen should I buy?',
      },
      metadata: {
        source: 'shopping_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'I have oily skin, what sunscreen should I buy?',
        },
      },
      response: {
        products: [
          {
            product_id: 'ext_roundlab_mild',
            merchant_id: 'external_seed',
            title: 'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
            brand: 'Round Lab',
            price: 25,
            currency: 'USD',
          },
          {
            product_id: 'ext_roundlab_mild_deal',
            merchant_id: 'external_seed',
            title: '[DEAL] Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
            brand: 'Round Lab',
            price: 22,
            currency: 'USD',
          },
          {
            product_id: 'ext_roundlab_moisturizing',
            merchant_id: 'external_seed',
            title: 'Birch Moisturizing Sunscreen UVLock SPF 45+ Broad Spectrum [Subscription]',
            brand: 'Round Lab',
            price: 26,
            currency: 'USD',
          },
          {
            product_id: 'ext_roundlab_moisturizing_clean',
            merchant_id: 'external_seed',
            title: 'Birch Moisturizing Sunscreen UVLock SPF 45+ Broad Spectrum',
            brand: 'Round Lab',
            price: 27,
            currency: 'USD',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect([
      ...result.reco_bundle.lead_picks,
      ...result.reco_bundle.support_picks,
    ].map((product) => product.name)).toEqual([
      'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
      'Birch Moisturizing Sunscreen UVLock SPF 45+ Broad Spectrum',
    ]);
    expect(result.compare_axes.length).toBeGreaterThan(0);
  });

  test('replaces generic invoke reply with neutral beauty expert comparison copy', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: 'Here are some more suitable picks based on your request.',
        products: [
          {
            product_id: 'sku_1',
            merchant_id: 'm_1',
            title: 'Fluid Sunscreen',
            brand: 'Demo',
            price: 18,
            currency: 'USD',
            why_this_one: 'Lighter sunscreen texture for oily skin under makeup.',
          },
          {
            product_id: 'sku_2',
            merchant_id: 'm_2',
            title: 'Matte Sunscreen',
            brand: 'Demo',
            price: 22,
            currency: 'USD',
            why_this_one: 'More matte finish if shine control is the priority.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'decisioning',
        taskType: 'discovery',
        context: {
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal: 'I have oily skin, what sunscreen should I buy?',
        },
        metadata: {
          source: 'shopping_agent',
          catalog_surface: 'beauty',
        },
        payload: {
          search: {
            query: 'I have oily skin, what sunscreen should I buy?',
          },
        },
      },
    );

    expect(result.reply).toContain('Fluid Sunscreen is the current lead because');
    expect(result.reply).toContain('Compared with it');
    expect(result.reply).not.toBe('Here are some more suitable picks based on your request.');
  });

  test('visible reply reason clauses stay grammatical across evidence shapes', () => {
    const buildReply = (products) => attachBeautyExpertV1ToResponse(
      {
        reply: null,
        products,
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'decisioning',
        taskType: 'discovery',
        context: {
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal: 'I have oily skin, what serum should I buy?',
        },
        metadata: {
          source: 'shopping_agent',
          catalog_surface: 'beauty',
        },
        payload: {
          search: {
            query: 'I have oily skin, what serum should I buy?',
          },
        },
      },
    ).reply;

    const nounPhraseReply = buildReply([
      {
        product_id: 'sku_1',
        merchant_id: 'm_1',
        title: 'Niacinamide 10% + Zinc 1%',
        short_description: 'A mattifying oil-control serum for oily skin.',
      },
      {
        product_id: 'sku_2',
        merchant_id: 'm_2',
        title: 'Green Tea Serum',
        short_description: 'A lightweight balancing serum for combination skin.',
      },
    ]);
    expect(nounPhraseReply).toContain(
      'is the current lead because it is a mattifying oil-control serum for oily skin. ',
    );
    expect(nounPhraseReply).toContain(
      'is the comparison option because it is a lightweight balancing serum for combination skin',
    );
    expect(nounPhraseReply).not.toMatch(/\.\./);

    const verbPhraseReply = buildReply([
      {
        product_id: 'sku_1',
        merchant_id: 'm_1',
        title: 'Fluid Serum',
        why_this_one: 'Keeps the finish lighter and smoother under makeup.',
      },
    ]);
    expect(verbPhraseReply).toContain(
      'is the current lead because it keeps the finish lighter and smoother under makeup. ',
    );
    expect(verbPhraseReply).not.toMatch(/\.\./);

    const fullClauseReply = buildReply([
      {
        product_id: 'sku_1',
        merchant_id: 'm_1',
        title: 'Barrier Serum',
        why_this_one: 'It layers well under makeup without pilling.',
      },
    ]);
    expect(fullClauseReply).toContain(
      'is the current lead because it layers well under makeup without pilling. ',
    );
    expect(fullClauseReply).not.toMatch(/\.\./);

    const punctuationOnlyReply = buildReply([
      {
        product_id: 'sku_1',
        merchant_id: 'm_1',
        title: 'Test Serum',
        why_this_one: '!!!',
      },
    ]);
    expect(punctuationOnlyReply).not.toContain('because .');
    expect(punctuationOnlyReply).toContain('is the current lead because it ');
  });

  test('uses request context in sunscreen visible copy when product records lack reviewed reasons', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: null,
        products: [
          {
            product_id: 'round_lab_mild',
            merchant_id: 'external_seed',
            title: 'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
            brand: 'Round Lab',
            price: 25,
            currency: 'USD',
          },
          {
            product_id: 'round_lab_moisturizing',
            merchant_id: 'external_seed',
            title: 'Birch Moisturizing Sunscreen UVLock SPF 45+ Broad Spectrum',
            brand: 'Round Lab',
            price: 25,
            currency: 'USD',
          },
          {
            product_id: 'day_dew',
            merchant_id: 'external_seed',
            title: 'Day Dew Sunscreen 10ml',
            brand: 'Glossier',
            price: 4,
            currency: 'EUR',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'decisioning',
        taskType: 'discovery',
        context: {
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal:
            'I have oily skin in hot humid Houston, wear makeup, and get shiny by noon. What sunscreen should I buy?',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal:
                'I have oily skin in hot humid Houston, wear makeup, and get shiny by noon. What sunscreen should I buy?',
              skin_context: { skin_type: 'oily' },
              scenario_context: { location: 'Houston', climate: 'hot humid', use_case: 'under makeup' },
              constraints: { finish: 'less shiny by noon' },
            },
          },
        },
        metadata: {
          source: 'shopping_agent',
          catalog_surface: 'beauty',
        },
        payload: {
          search: {
            query:
              'I have oily skin in hot humid Houston, wear makeup, and get shiny by noon. What sunscreen should I buy?',
          },
        },
      },
    );

    expect(result.reply).toContain('humid Houston under makeup');
    expect(result.reply).toContain('midday shine');
    expect(result.reply).toContain('record does not prove a matte finish');
    expect(result.reply).toContain('moisturizing or dewy positioning may be less aligned');
    expect(result.reply).not.toContain('selected products');
  });

  test('oily sunscreen ranking treats stick and cushion as comparison lanes, not the lead full-face base', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: null,
        products: [
          {
            product_id: 'round_lab_stick',
            merchant_id: 'external_seed',
            title: 'Birch Moisturizing Sun Stick SPF 50+',
            brand: 'Round Lab',
            price: 25,
            currency: 'USD',
          },
          {
            product_id: 'round_lab_mild',
            merchant_id: 'external_seed',
            title: 'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
            brand: 'Round Lab',
            price: 25,
            currency: 'USD',
          },
          {
            product_id: 'round_lab_cushion',
            merchant_id: 'external_seed',
            title: 'Birch Moisturizing Sun Cushion SPF 50+',
            brand: 'Round Lab',
            price: 27,
            currency: 'USD',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'decisioning',
        taskType: 'discovery',
        context: {
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal: 'I have oily skin, what sunscreen should I buy?',
        },
        metadata: {
          source: 'shopping_agent',
          catalog_surface: 'beauty',
        },
        payload: {
          search: {
            query: 'I have oily skin, what sunscreen should I buy?',
          },
        },
      },
    );

    expect(result.products.map((product) => product.title)).toEqual([
      'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
      'Birch Moisturizing Sun Stick SPF 50+',
      'Birch Moisturizing Sun Cushion SPF 50+',
    ]);
    expect(result.reply).toContain('milder or mineral lane');
    expect(result.reply).toContain('reapplication or touch-up lane');
    expect(result.reply).not.toContain('matches the sunscreen role and it is listed around');
  });

  test('oily sunscreen projection keeps dedicated SPF50 ahead of moisturizer SPF30 rows', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: null,
        cards: [
          {
            type: 'recommendations',
            payload: {
              recommendations: [
                {
                  product_id: 'dayscreen',
                  merchant_id: 'external_seed',
                  name: 'Dayscreen Moisturizer SPF 30',
                  brand: 'Beauty of Joseon',
                  why_this_one:
                    'it keeps the finish lighter and smoother under makeup if you want a less heavy daytime layer',
                },
                {
                  product_id: 'airyfit',
                  merchant_id: 'external_seed',
                  name: 'Moisture Airyfit Daily Sunscreen SPF50+/PA++++ / Unscented',
                  brand: 'Haruharu Wonder',
                  why_this_one:
                    'features an airy-fit, non-greasy finish for wearable daytime use and provides a moisturizing cushion for smoother under-makeup wear',
                },
                {
                  product_id: 'pure_mineral',
                  merchant_id: 'external_seed',
                  name: 'Moisture Pure Mineral Relief Sunscreen SPF50+/PA++++ /Unscented',
                  brand: 'Haruharu Wonder',
                  why_this_one:
                    'a mineral SPF50 option if sensitivity is a bigger concern than the lightest feel',
                },
              ],
            },
            sections: [
              {
                title: 'Recommended options',
                products: [
                  {
                    product_id: 'dayscreen',
                    merchant_id: 'external_seed',
                    name: 'Dayscreen Moisturizer SPF 30',
                    brand: 'Beauty of Joseon',
                    why_this_one:
                      'it keeps the finish lighter and smoother under makeup if you want a less heavy daytime layer',
                  },
                  {
                    product_id: 'pure_mineral',
                    merchant_id: 'external_seed',
                    name: 'Moisture Pure Mineral Relief Sunscreen SPF50+/PA++++ /Unscented',
                    brand: 'Haruharu Wonder',
                    why_this_one:
                      'it leans richer and more moisturizing if you want more cushion under makeup',
                  },
                  {
                    product_id: 'airyfit',
                    merchant_id: 'external_seed',
                    name: 'Moisture Airyfit Daily Sunscreen SPF50+/PA++++ / Unscented',
                    brand: 'Haruharu Wonder',
                    why_this_one:
                      'it leans richer and more moisturizing if you want more cushion under makeup',
                  },
                ],
              },
            ],
          },
        ],
        meta: {},
      },
      {
        source: 'aurora-bff',
        entryLayer: 'orchestration',
        projectionType: 'aurora_cards',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'aurora-bff', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal: 'I have oily skin, what sunscreen should I buy?',
        },
        metadata: { catalog_surface: 'beauty' },
        payload: { message: 'I have oily skin, what sunscreen should I buy?' },
        messages: [{ role: 'user', content: 'I have oily skin, what sunscreen should I buy?' }],
      },
    );

    const projectedProducts = result.cards[0].sections[0].products;
    expect(result.beauty_expert_v1.reco_bundle.lead_picks[0]?.name).toBe(
      'Moisture Airyfit Daily Sunscreen SPF50+/PA++++ / Unscented',
    );
    expect(projectedProducts[0]?.name).toBe('Moisture Airyfit Daily Sunscreen SPF50+/PA++++ / Unscented');
    expect(result.cards[0].payload.recommendations[0]?.name).toBe(
      'Moisture Airyfit Daily Sunscreen SPF50+/PA++++ / Unscented',
    );
    expect(projectedProducts.map((product) => product.name)).toEqual(
      result.cards[0].payload.recommendations.map((product) => product.name),
    );
    expect(projectedProducts[0]?.why_this_one).toContain('non-greasy');
    expect(projectedProducts[0]?.why_this_one).not.toContain('richer and more moisturizing');
    expect(projectedProducts[projectedProducts.length - 1]?.name).toBe('Dayscreen Moisturizer SPF 30');
  });

  test('aurora projection preserves explicit final_selection order over beauty expert reranking', () => {
    const finalSelection = {
      selected_product_ids: ['light_spf', 'unseen_spf', 'matte_spf'],
      selected_titles: [
        'SKINTIFIC Light Serum Sunscreen SPF 50+ PA++++',
        'Supergoop Unseen Sunscreen SPF 50',
        'SKINTIFIC Matte Fit Serum Sunscreen SPF 50+ PA++++',
      ],
      mainline_status: 'grounded_success',
    };
    const rows = [
      {
        product_id: 'matte_spf',
        merchant_id: 'external_seed',
        name: 'SKINTIFIC Matte Fit Serum Sunscreen SPF 50+ PA++++',
        brand: 'SKINTIFIC',
        why_this_one:
          'it has more direct airy, non-greasy texture evidence for oily skin under makeup while staying in a dedicated SPF50+ sunscreen lane',
      },
      {
        product_id: 'light_spf',
        merchant_id: 'external_seed',
        name: 'SKINTIFIC Light Serum Sunscreen SPF 50+ PA++++',
        brand: 'SKINTIFIC',
        why_this_one:
          'it keeps the finish lighter and smoother under makeup for easier daytime wear',
      },
      {
        product_id: 'unseen_spf',
        merchant_id: 'external_seed',
        name: 'Supergoop Unseen Sunscreen SPF 50',
        brand: 'Supergoop',
        why_this_one:
          'it keeps the finish lighter and smoother under makeup when you do not want to go too matte',
      },
    ];
    const assistantText =
      'SKINTIFIC Light Serum Sunscreen SPF 50+ PA++++ keeps the finish lighter and smoother under makeup. Supergoop Unseen Sunscreen SPF 50 keeps the finish lighter and smoother when you do not want to go too matte. SKINTIFIC Matte Fit Serum Sunscreen SPF 50+ PA++++ makes more sense if you want a more matte, shine-controlling finish.';

    const result = attachBeautyExpertV1ToResponse(
      {
        reply: null,
        assistant_text: assistantText,
        assistant_message: {
          role: 'assistant',
          content: assistantText,
          format: 'text',
        },
        cards: [
          {
            type: 'recommendations',
            payload: {
              recommendations: rows,
              products: rows,
              sections: [{ kind: 'product_cards', products: rows }],
              recommendation_meta: { final_selection: finalSelection },
              metadata: {
                final_selection: finalSelection,
                search_stage_ledger: { final_selection: finalSelection },
              },
            },
            sections: [{ kind: 'product_cards', products: rows }],
          },
        ],
        meta: {},
      },
      {
        source: 'aurora-bff',
        entryLayer: 'orchestration',
        projectionType: 'aurora_cards',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'aurora-bff', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal: 'I have oily skin, what sunscreen should I buy under makeup?',
        },
        metadata: { catalog_surface: 'beauty' },
        payload: { message: 'I have oily skin, what sunscreen should I buy under makeup?' },
        messages: [{ role: 'user', content: 'I have oily skin, what sunscreen should I buy under makeup?' }],
      },
    );

    const expected = ['light_spf', 'unseen_spf', 'matte_spf'];
    expect(result.beauty_expert_v1.reco_bundle.lead_picks[0]?.product_id).toBe('light_spf');
    expect(result.cards[0].payload.recommendations.map((product) => product.product_id)).toEqual(expected);
    expect(result.cards[0].payload.products.map((product) => product.product_id)).toEqual(expected);
    expect(result.cards[0].payload.sections[0].products.map((product) => product.product_id)).toEqual(expected);
    expect(result.cards[0].sections[0].products.map((product) => product.product_id)).toEqual(expected);
    expect(result.reply).toBe(assistantText);
    expect(result.assistant_message.content).toBe(assistantText);
  });

  test('relief sun exact-product copy uses sunscreen texture evidence instead of role and price fallback', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: null,
        products: [
          {
            product_id: 'relief_sun_aqua_fresh_10ml',
            merchant_id: 'external_seed',
            title: 'Relief Sun Aqua-Fresh 10ml',
            brand: 'Beauty of Joseon',
            price: 3.75,
            currency: 'USD',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'execution_facing',
        taskType: 'discovery',
        context: {
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?',
              skin_context: { skin_type: 'oily' },
              product_context: {
                canonical_product_ref: 'beauty of joseon relief sun aqua-fresh',
              },
              scenario_context: { use_case: 'under makeup' },
            },
          },
        },
        metadata: {
          source: 'shopping_agent',
          catalog_surface: 'beauty',
        },
        payload: {
          search: {
            query: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?',
          },
        },
      },
    );

    expect(result.reply).toContain('lighter aqua-fresh texture lane');
    expect(result.reply).not.toContain('matches the sunscreen role and it is listed around');
  });

  test('dedupes tinted sunscreen shade variants before selecting support picks', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        raw_user_goal: 'I commute in hot humid weather and hate heavy SPF. What sunscreen product should I use?',
      },
      metadata: {
        source: 'shopping_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'I commute in hot humid weather and hate heavy SPF. What sunscreen product should I use?',
        },
      },
      response: {
        products: [
          {
            product_id: 'mild',
            merchant_id: 'external_seed',
            title: 'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
            brand: 'Round Lab',
          },
          {
            product_id: 'tinted_my220',
            merchant_id: 'external_seed',
            title: 'Daily Tinted Fluid Sunscreen MY220',
            brand: 'Beauty of Joseon',
          },
          {
            product_id: 'tinted_dy300',
            merchant_id: 'external_seed',
            title: 'Daily Tinted Fluid Sunscreen DY300',
            brand: 'Beauty of Joseon',
          },
          {
            product_id: 'moisturizing',
            merchant_id: 'external_seed',
            title: 'Birch Moisturizing Sunscreen UVLock SPF 45+ Broad Spectrum',
            brand: 'Round Lab',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    const titles = [
      ...result.reco_bundle.lead_picks,
      ...result.reco_bundle.support_picks,
    ].map((product) => product.name);
    expect(titles.filter((title) => /Daily Tinted Fluid Sunscreen/.test(title))).toHaveLength(1);
  });

  test('does not project long PDP descriptions into visible invoke copy or compare axes', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: 'Here are some more suitable picks based on your request.',
        products: [
          {
            product_id: 'spf_1',
            merchant_id: 'm_1',
            title: 'Weightless Daily Sunscreen SPF 50',
            price: 22,
            currency: 'USD',
            description:
              'Full ingredient list and product details: water, glycerin, niacinamide, multiple copied storefront paragraphs, how to use directions, repeated marketing copy, clinical study references, and a long PDP block that should never become assistant text.',
          },
          {
            product_id: 'spf_2',
            merchant_id: 'm_2',
            title: 'Matte Daily Sunscreen SPF 50',
            price: 18,
            currency: 'USD',
            short_description:
              'This is a very long storefront description with product details, how to use directions, ingredient list, copied PDP language, and enough extra words to look like raw catalog copy rather than a reviewed reason.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'decisioning',
        taskType: 'discovery',
        context: {
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal: 'I have oily skin, what sunscreen should I buy?',
        },
        metadata: {
          source: 'shopping_agent',
          catalog_surface: 'beauty',
        },
        payload: {
          search: {
            query: 'I have oily skin, what sunscreen should I buy?',
          },
        },
      },
    );

    expect(result.reply).toContain('Weightless Daily Sunscreen SPF 50 is the current lead because');
    expect(result.reply).toContain('lighter or smoother texture lane');
    expect(result.reply).not.toMatch(/Full ingredient|product details|clinical study|how to use|copied PDP/i);
    expect(result.reply.length).toBeLessThan(450);
    expect(result.beauty_expert_v1.reco_bundle.lead_picks[0].why_this_one).toBeUndefined();
    expect(result.beauty_expert_v1.compare_axes.map((axis) => axis.label).join(' ')).not.toMatch(
      /Full ingredient|product details|clinical study|how to use|copied PDP/i,
    );
  });

  test('localizes Chinese visible reply instead of splicing English PDP copy', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: null,
        products: [
          {
            product_id: 'centella_cream',
            merchant_id: 'external_seed',
            title: 'Centella Soothing Cream',
            brand: 'Skin1004',
            category: 'Moisturizer',
            why_this_one: 'Product Benefits: Soothing, Hydrating Skin Type: Normal, Sensitive Key.',
          },
          {
            product_id: 'renewing_cream',
            merchant_id: 'external_seed',
            title: 'Renewing Rich Beauty Cream',
            brand: 'Then I Met You',
            category: 'Moisturizer',
            why_this_one: 'It is a richer cream format built around ginseng, baobab, squalane, and hyaluronic acid.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'decisioning',
        taskType: 'discovery',
        context: {
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal: '我洗完脸后皮肤很干很紧，第一步应该先用什么？',
              skin_context: {
                skin_type: 'combination',
                sensitivity: 'medium',
                goals: ['barrier support'],
              },
            },
          },
          profile: {
            skin_type: 'combination',
            sensitivity: 'medium',
            goals: ['barrier support'],
          },
          raw_user_goal: '我洗完脸后皮肤很干很紧，第一步应该先用什么？',
        },
        metadata: {
          source: 'shopping_agent',
          catalog_surface: 'beauty',
        },
        payload: {
          search: {
            query: '我洗完脸后皮肤很干很紧，第一步应该先用什么？',
          },
        },
      },
    );

    expect(result.reply).toContain('Centella Soothing Cream是当前优先项');
    expect(result.reply).toContain('同类对比看');
    expect(result.reply).toContain('保湿/屏障步骤');
    expect(result.reply).not.toMatch(/Product Benefits|Hydrating Skin Type|\bit is\b|\bbecause\b|Compared with it/i);
    expect(result.assistant_text).toBe(result.reply);
    expect(result.assistant_message.content).toBe(result.reply);
  });

  test('context-rich beauty follow-up with products exits guided mode even without repeating category words', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        normalized_need: {
          beauty_request: {
            domain: 'beauty',
            user_goal: 'Combination skin, clogged pores, Seattle winter, simple routine.',
            skin_context: {
              skin_type: 'combination',
              concerns: ['clogged pores'],
            },
            scenario_context: {
              location: 'Seattle',
              season: 'winter',
            },
          },
        },
      },
      metadata: {
        source: 'shopping_agent',
        beauty_domain_hint: 'beauty',
      },
      payload: {
        search: {
          query: 'Combination skin, clogged pores, Seattle winter, simple routine.',
        },
      },
      response: {
        products: [
          {
            id: 'sku_1',
            merchant_id: 'm_1',
            title: 'Niacinamide Serum',
            why_this_one: 'Affordable oil-balancing treatment direction for clogged pores.',
          },
          {
            id: 'sku_2',
            merchant_id: 'm_2',
            title: 'Light Water Cream',
            why_this_one: 'Lightweight moisturizer support for a simple routine.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.mode).toBe('category_compare');
    expect(result.reco_bundle.lead_picks).toHaveLength(1);
    expect(result.next_actions.map((action) => action.type)).toContain('compare_same_type');
  });

  test('plural category wording keeps creator follow-ups in category compare', () => {
    const result = buildBeautyExpertV1Response({
      source: 'creator_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'creator_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        normalized_need: {
          beauty_request: {
            domain: 'beauty',
            user_goal: 'Recommend beginner-friendly moisturizers for dry sensitive users who use retinoids.',
            skin_context: {
              skin_type: 'dry sensitive',
            },
            routine_context: {
              audience_actives: ['retinoids'],
            },
          },
        },
      },
      metadata: {
        source: 'creator_agent',
        beauty_domain_hint: 'beauty',
      },
      payload: {
        search: {
          query: 'They are mostly beginners and some use retinoids.',
        },
      },
      response: {
        products: [
          {
            id: 'sku_1',
            merchant_id: 'm_1',
            title: 'Barrier Lotion',
            why_this_one: 'Barrier-supporting lotion direction for retinoid-stressed skin.',
          },
          {
            id: 'sku_2',
            merchant_id: 'm_2',
            title: 'Simple Daily Moisturizer',
            why_this_one: 'Lower-cost simple moisturizer for beginners.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.mode).toBe('category_compare');
  });

  test('aurora orchestration emits beauty_expert_v1 and persists beauty_request into context', async () => {
    const result = await handleAuroraBeautyOrchestration({
      context: {
        source_profile: {
          source: 'creator_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
      },
      messages: [{ role: 'user', content: 'my audience has dry sensitive skin, what moisturizer should I recommend?' }],
    });

    expect(result.layer).toBe('orchestration');
    expect(result.beauty_expert_v1).toBeTruthy();
    expect(result.updated_context.normalized_need.beauty_request.domain).toBe('beauty');
    expect(result.next_actions.length).toBeGreaterThan(0);
  });

  test('under-specified beauty asks stay in guided_beauty_reco and suggest skin analysis', async () => {
    const result = await handleAuroraBeautyOrchestration({
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
      },
      messages: [{ role: 'user', content: 'what should I use for my skin?' }],
    });

    expect(result.beauty_expert_v1).toBeTruthy();
    expect(result.beauty_expert_v1.mode).toBe('guided_beauty_reco');
    expect(result.next_actions.map((action) => action.type)).toContain('consider_skin_analysis');
  });

  test('product_context anchored beauty asks resolve to exact_product_assist', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'execution_facing',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        normalized_need: {
          beauty_request: {
            domain: 'beauty',
            user_goal: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?',
            product_context: {
              canonical_product_ref: 'boj_relief_sun_aqua_fresh',
              title: 'Beauty of Joseon Relief Sun Aqua-Fresh',
            },
          },
        },
      },
      metadata: {
        source: 'shopping_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?',
        },
      },
      response: {
        products: [
          {
            id: 'sku_1',
            merchant_id: 'm_1',
            title: 'Beauty of Joseon Relief Sun Aqua-Fresh',
            why_this_one: 'Keeps the finish lighter and smoother under makeup.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.mode).toBe('exact_product_assist');
    expect(result.reco_bundle.lead_picks).toHaveLength(1);
    expect(result.next_actions.map((action) => action.type)).toContain('open_pdp');
  });

  test('empty normalized beauty_request block does not auto-invoke beauty expert for non-beauty requests', () => {
    const result = buildBeautyExpertV1Response({
      source: 'creator_agent',
      entryLayer: 'orchestration',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'creator_agent',
          default_entry_layer: 'decisioning',
        },
        raw_user_goal: 'What camera should a beginner lifestyle creator buy?',
        normalized_need: {
          query: 'What camera should a beginner lifestyle creator buy?',
          beauty_request: {},
        },
      },
      metadata: {
        source: 'creator_agent',
        query: 'What camera should a beginner lifestyle creator buy?',
      },
      payload: {
        search: {
          query: 'What camera should a beginner lifestyle creator buy?',
        },
      },
      response: {
        products: [],
        metadata: {
          query_source: 'agent_products_error_fallback',
        },
      },
    });

    expect(result).toBeNull();
  });

  test('exact_product_assist reorders the normalized lead pick to the anchored product', () => {
    const result = buildBeautyExpertV1Response({
      source: 'aurora-bff',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'aurora-bff',
          default_entry_layer: 'orchestration',
        },
        vertical: 'beauty',
        category: 'skincare',
        normalized_need: {
          beauty_request: {
            domain: 'beauty',
            user_goal: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?',
            routine_context: {
              actives: ['tretinoin'],
            },
            product_context: {
              canonical_product_ref: 'ultra repair face lotion',
            },
          },
        },
      },
      metadata: {
        source: 'aurora-bff',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?',
        },
      },
      response: {
        cards: [
          {
            type: 'recommendations',
            sections: [
              {
                products: [
                  {
                    product_id: 'firming_cream',
                    merchant_id: 'm_1',
                    name: 'Ultra Repair Firming Day Cream with Peptides, Niacinamide + Collagen',
                    why_this_one: 'A moisturizer for dryness or barrier support.',
                  },
                  {
                    product_id: 'face_lotion',
                    merchant_id: 'm_2',
                    name: 'Ultra Repair Face Lotion with Colloidal Oatmeal',
                    why_this_one: 'Adds more calming barrier-comfort cues for dry, tight, or easily irritated skin.',
                  },
                ],
              },
            ],
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.mode).toBe('exact_product_assist');
    expect(result.reco_bundle.lead_picks[0]?.name).toBe('Ultra Repair Face Lotion with Colloidal Oatmeal');
    expect(result.reco_bundle.support_picks).toHaveLength(0);
  });

  test('exact_product_assist does not answer with adjacent products when the named product is missing', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: 'Dynasty Cream is the current lead because it is a moisturizer option.',
        products: [
          {
            product_id: 'dynasty_cream',
            merchant_id: 'external_seed',
            title: 'Dynasty Cream',
            brand: 'Beauty of Joseon',
            price: 24,
            currency: 'USD',
          },
          {
            product_id: 'ultra_repair_cream',
            merchant_id: 'external_seed',
            title: 'Ultra Repair Cream Intense Hydration',
            brand: 'First Aid Beauty',
            price: 38,
            currency: 'USD',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        delegatedLayer: 'execution_facing',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'shopping_agent', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?',
              routine_context: { actives: ['tretinoin'] },
              product_context: {
                canonical_product_ref: 'Ultra Repair Face Lotion',
              },
            },
          },
        },
        metadata: { source: 'shopping_agent', catalog_surface: 'beauty' },
        payload: {
          search: {
            query: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?',
          },
        },
      },
    );

    expect(result.beauty_expert_v1.mode).toBe('exact_product_assist');
    expect(result.beauty_expert_v1.reco_bundle.lead_picks).toHaveLength(0);
    expect(result.beauty_expert_v1.reco_bundle.support_picks).toHaveLength(0);
    expect(result.products).toEqual([]);
    expect(result.reply).toContain('I do not have a grounded row for Ultra Repair Face Lotion');
    expect(result.reply).not.toContain('Dynasty Cream is the current lead');
  });

  test('exact_product_assist keeps an authority row when the named product is present without a brand prefix', () => {
    const result = buildBeautyExpertV1Response({
      source: 'shopping_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'execution_facing',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'shopping_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        normalized_need: {
          beauty_request: {
            domain: 'beauty',
            user_goal: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?',
            product_context: {
              title: 'Beauty of Joseon Relief Sun Aqua-Fresh',
            },
          },
        },
      },
      metadata: {
        source: 'shopping_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?',
        },
      },
      response: {
        products: [
          {
            product_id: 'relief_sun_aqua_fresh_10ml',
            merchant_id: 'external_seed',
            title: 'Relief Sun Aqua-Fresh 10ml',
            brand: 'Beauty of Joseon',
            price: 3.75,
            currency: 'USD',
          },
          {
            product_id: 'dynasty_cream',
            merchant_id: 'external_seed',
            title: 'Dynasty Cream',
            brand: 'Beauty of Joseon',
            price: 24,
            currency: 'USD',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.mode).toBe('exact_product_assist');
    expect(result.reco_bundle.lead_picks[0]?.name).toBe('Relief Sun Aqua-Fresh 10ml');
    expect(result.reco_bundle.support_picks).toHaveLength(0);
  });

  test('guided beauty reco with missing context suppresses opportunistic products and polluted compare axes', () => {
    const result = buildBeautyExpertV1Response({
      source: 'creator_agent',
      entryLayer: 'orchestration',
      delegatedLayer: 'decisioning',
      taskType: 'discovery',
      context: {
        source_profile: {
          source: 'creator_agent',
          default_entry_layer: 'decisioning',
        },
        vertical: 'beauty',
        category: 'skincare',
        raw_user_goal: 'What should I use for my skin?',
      },
      metadata: {
        source: 'creator_agent',
        catalog_surface: 'beauty',
      },
      payload: {
        search: {
          query: 'What should I use for my skin?',
        },
      },
      response: {
        products: [
          {
            id: 'sku_bad',
            merchant_id: 'm_bad',
            title: 'Some Serum',
            why_this_one:
              '<div><strong>Soft wash to smoky eye.</strong> Synthetic fibers with pouch and ingredients list copied from a fixture.</div>',
          },
          {
            id: 'sku_ok',
            merchant_id: 'm_ok',
            title: 'Barrier Lotion',
            why_this_one: 'Adds more hydration and barrier support in a lightweight daily lotion.',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
    });

    expect(result.mode).toBe('guided_beauty_reco');
    expect(result.analysis_summary.missing_context.length).toBeGreaterThan(0);
    expect(result.reco_bundle.lead_picks).toHaveLength(0);
    expect(result.reco_bundle.support_picks).toHaveLength(0);
    expect(result.compare_axes).toHaveLength(0);
    expect(result.next_actions.map((action) => action.type)).toEqual(
      expect.arrayContaining(['consider_skin_analysis', 'ask_missing_constraint']),
    );
    expect(result.next_actions.map((action) => action.type)).not.toEqual(
      expect.arrayContaining(['compare_same_type', 'show_alternatives']),
    );
  });

  test('attachBeautyExpertV1ToResponse annotates chat/search envelopes without dropping existing fields', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        assistant_message: { role: 'assistant', content: 'Use the lighter option first.' },
        cards: [
          {
            type: 'recommendations',
            sections: [
              {
                products: [
                  {
                    product_id: 'sku_1',
                    merchant_id: 'm_1',
                    name: 'Daily Sunscreen',
                    why_this_one: 'Keeps the finish lighter and smoother under makeup.',
                  },
                ],
              },
            ],
          },
        ],
        meta: {},
      },
      {
        source: 'aurora-bff',
        entryLayer: 'orchestration',
        delegatedLayer: 'decisioning',
        projectionType: 'aurora_cards',
        context: {
          source_profile: { source: 'aurora-bff', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          raw_user_goal: 'what sunscreen should I use?',
        },
        metadata: { catalog_surface: 'beauty' },
        payload: { message: 'what sunscreen should I use?' },
        messages: [{ role: 'user', content: 'what sunscreen should I use?' }],
      },
    );

    expect(result.assistant_message.content).toBe('Use the lighter option first.');
    expect(result.beauty_expert_v1.ui_projections.aurora_cards).toHaveLength(1);
    expect(result.meta.beauty_capability_invoked).toBe(true);
  });

  test('attachBeautyExpertV1ToResponse projects exact-product lead order back into aurora recommendation cards', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        cards: [
          {
            type: 'recommendations',
            payload: {
              recommendations: [
                {
                  product_id: 'firming_cream',
                  merchant_id: 'm_1',
                  name: 'Ultra Repair Firming Day Cream with Peptides, Niacinamide + Collagen',
                  why_this_one: 'A moisturizer for dryness or barrier support.',
                },
                {
                  product_id: 'face_lotion',
                  merchant_id: 'm_2',
                  name: 'Ultra Repair Face Lotion with Colloidal Oatmeal',
                  why_this_one: 'Adds more calming barrier-comfort cues for dry, tight, or easily irritated skin.',
                },
              ],
            },
            sections: [
              {
                products: [
                  {
                    product_id: 'firming_cream',
                    merchant_id: 'm_1',
                    name: 'Ultra Repair Firming Day Cream with Peptides, Niacinamide + Collagen',
                    why_this_one: 'A moisturizer for dryness or barrier support.',
                  },
                  {
                    product_id: 'face_lotion',
                    merchant_id: 'm_2',
                    name: 'Ultra Repair Face Lotion with Colloidal Oatmeal',
                    why_this_one: 'Adds more calming barrier-comfort cues for dry, tight, or easily irritated skin.',
                  },
                ],
              },
            ],
          },
        ],
        meta: {},
      },
      {
        source: 'aurora-bff',
        entryLayer: 'orchestration',
        projectionType: 'aurora_cards',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'aurora-bff', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?',
              routine_context: {
                actives: ['tretinoin'],
              },
              product_context: {
                canonical_product_ref: 'ultra repair face lotion',
              },
            },
          },
        },
        metadata: { catalog_surface: 'beauty' },
        payload: { message: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?' },
        messages: [{ role: 'user', content: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?' }],
      },
    );

    expect(result.beauty_expert_v1.mode).toBe('exact_product_assist');
    expect(result.cards[0].sections[0].products[0]?.name).toBe('Ultra Repair Face Lotion with Colloidal Oatmeal');
    expect(result.cards[0].payload.recommendations[0]?.name).toBe('Ultra Repair Face Lotion with Colloidal Oatmeal');
    expect(result.cards[0].sections[0].products).toHaveLength(1);
    expect(result.cards[0].payload.recommendations).toHaveLength(1);
    expect(result.beauty_expert_v1.ui_projections.aurora_cards[0].sections[0].products[0]?.name).toBe(
      'Ultra Repair Face Lotion with Colloidal Oatmeal',
    );
  });

  test('attachBeautyExpertV1ToResponse suppresses stale exact-product assistant copy after lead projection', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        assistant_text:
          'You might consider the Ultra Repair Firming Day Cream with Peptides, Niacinamide + Collagen because it supports barrier routines. If you prefer a lighter feel, the Ultra Repair Face Lotion with Colloidal Oatmeal offers immediate hydration.',
        assistant_message: {
          role: 'assistant',
          content:
            'You might consider the Ultra Repair Firming Day Cream with Peptides, Niacinamide + Collagen because it supports barrier routines. If you prefer a lighter feel, the Ultra Repair Face Lotion with Colloidal Oatmeal offers immediate hydration.',
          format: 'text',
        },
        cards: [
          {
            type: 'recommendations',
            sections: [
              {
                products: [
                  {
                    product_id: 'firming_cream',
                    merchant_id: 'm_1',
                    name: 'Ultra Repair Firming Day Cream with Peptides, Niacinamide + Collagen',
                    why_this_one: 'A moisturizer for dryness or barrier support.',
                  },
                  {
                    product_id: 'face_lotion',
                    merchant_id: 'm_2',
                    name: 'Ultra Repair Face Lotion with Colloidal Oatmeal',
                    why_this_one: 'Adds more calming barrier-comfort cues for dry, tight, or easily irritated skin.',
                  },
                ],
              },
            ],
          },
        ],
        meta: {},
      },
      {
        source: 'aurora-bff',
        entryLayer: 'orchestration',
        projectionType: 'aurora_cards',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'aurora-bff', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?',
              routine_context: {
                actives: ['tretinoin'],
              },
              product_context: {
                canonical_product_ref: 'ultra repair face lotion',
              },
            },
          },
        },
        metadata: { catalog_surface: 'beauty' },
        payload: { message: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?' },
        messages: [{ role: 'user', content: 'I use tretinoin. Is Ultra Repair Face Lotion a better next moisturizer than a peptide cream?' }],
      },
    );

    expect(result.cards[0].sections[0].products[0]?.name).toBe('Ultra Repair Face Lotion with Colloidal Oatmeal');
    expect(result.assistant_message).toBeNull();
    expect(result.assistant_text).toBe('');
    expect(result.meta.assistant_visible_suppressed_reason).toBe('exact_product_projection_assistant_mismatch');
  });

  test('attachBeautyExpertV1ToResponse suppresses exact-product assistant text when the anchor row is missing', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        assistant_message: {
          role: 'assistant',
          content:
            'Haruharu Wonder Daily Soothing Sun Shield SPF50+ PA++++ fits this request because it leans more matte under makeup.',
          format: 'text',
        },
        cards: [
          {
            type: 'recommendations',
            sections: [
              {
                products: [
                  {
                    product_id: 'haruharu_spf',
                    merchant_id: 'external_seed',
                    name: 'Haruharu Wonder Daily Soothing Sun Shield SPF50+ PA++++',
                  },
                ],
              },
            ],
          },
        ],
        meta: {},
      },
      {
        source: 'aurora-bff',
        entryLayer: 'orchestration',
        projectionType: 'aurora_cards',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'aurora-bff', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?',
              skin_context: { skin_type: 'oily' },
              product_context: {
                canonical_product_ref: 'beauty of joseon relief sun aqua-fresh',
              },
              scenario_context: { use_case: 'under makeup' },
            },
          },
        },
        metadata: { catalog_surface: 'beauty' },
        payload: { message: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?' },
        messages: [{ role: 'user', content: 'Is Beauty of Joseon Relief Sun Aqua-Fresh good for oily skin under makeup?' }],
      },
    );

    expect(result.beauty_expert_v1.mode).toBe('exact_product_assist');
    expect(result.beauty_expert_v1.reco_bundle.lead_picks).toHaveLength(0);
    expect(result.cards[0].sections[0].products).toHaveLength(0);
    expect(result.assistant_message).toBeNull();
    expect(result.meta.assistant_visible_suppressed_reason).toBe('exact_product_anchor_missing');
  });

  test('invoke projection respects retinoid budget context and answers routine-order follow-up', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        status: 'success',
        products: [
          {
            product_id: 'expensive_lipid',
            merchant_id: 'external_seed',
            canonical_title: 'Triple Lipid-Peptide Cream',
            brand: 'Skinfix',
            price: 54,
            currency: 'USD',
          },
          {
            product_id: 'face_lotion',
            merchant_id: 'external_seed',
            canonical_title: 'Ultra Repair Face Lotion with Colloidal Oatmeal',
            brand: 'First Aid Beauty',
            price: 28,
            currency: 'USD',
          },
          {
            product_id: 'resurfacing',
            merchant_id: 'external_seed',
            canonical_title: 'Daily Resurfacing Lotion with 2% Niacinamide',
            brand: 'Example',
            price: 20,
            currency: 'USD',
          },
        ],
        reply: 'I only found a few weak matches, so I won’t force unrelated recommendations.',
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'shopping_agent', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal:
                'For dry sensitive retinoid-stressed skin, compare which moisturizer to use first versus later in the routine.',
              skin_context: { skin_type: 'dry sensitive', barrier_status: 'retinoid-stressed' },
              routine_context: { actives: ['tretinoin'] },
              scenario_context: { use_case: 'first moisturizer step' },
              constraints: { budget_max: 30 },
            },
          },
        },
        metadata: { source: 'shopping_agent', catalog_surface: 'beauty' },
        payload: {
          search: {
            query:
              'For dry sensitive retinoid-stressed skin, compare which moisturizer to use first versus later in the routine.',
          },
        },
      },
    );

    // the calmer lotion leads; the resurfacing one follows, it is not dropped
    expect(result.products.map((product) => product.canonical_title)).toEqual([
      'Ultra Repair Face Lotion with Colloidal Oatmeal',
      'Daily Resurfacing Lotion with 2% Niacinamide',
    ]);
    expect(result.beauty_expert_v1.reco_bundle.lead_picks[0].name).toBe(
      'Ultra Repair Face Lotion with Colloidal Oatmeal',
    );
    expect(result.reply).toContain('under USD 30');
    expect(result.reply).toContain('first');
    expect(result.reply).toContain('later');
    expect(result.reply).toContain('routine');
  });

  test('routine-order copy does not mention tretinoin when the user did not provide retinoid context', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        reply: 'I only found a few weak matches, so I won’t force unrelated recommendations.',
        products: [
          {
            product_id: 'niacinamide',
            title: 'The Ordinary Niacinamide 10% + Zinc 1%',
            brand: 'The Ordinary',
            price: 12,
            currency: 'USD',
          },
          {
            product_id: 'winona',
            title: 'Winona Soothing Repair Serum',
            brand: 'Winona',
            price: 18,
            currency: 'USD',
          },
        ],
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'shopping_agent',
        entryLayer: 'orchestration',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'shopping_agent', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          category: 'skincare',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal: 'For combination skin with clogged pores in Seattle winter, pick the first product to buy if I only buy one.',
              skin_context: { skin_type: 'combination', concerns: ['clogged pores'] },
              scenario_context: { location: 'Seattle', season: 'winter' },
              constraints: { routine_complexity: 'simple' },
            },
          },
        },
        metadata: { source: 'shopping_agent', catalog_surface: 'beauty' },
        payload: {
          search: {
            query: 'For combination skin with clogged pores in Seattle winter, pick the first product to buy if I only buy one.',
          },
        },
      },
    );

    expect(result.reply).toContain('If you only buy one first');
    expect(result.reply).not.toMatch(/tretinoin|retinoid/i);
    expect(result.reply).toContain('before moisturizer');
  });

  test('creator follow-up can return three explicit versus bullets', () => {
    const result = attachBeautyExpertV1ToResponse(
      {
        status: 'success',
        products: [
          { product_id: 'p1', title: 'Barrier Cream', price: 15, currency: 'USD', why_this_one: 'Supports a simple moisturizer/barrier role.' },
          { product_id: 'p2', title: 'Gel Cream', price: 25, currency: 'USD', why_this_one: 'Feels lighter for users who dislike rich creams.' },
          { product_id: 'p3', title: 'Repair Lotion', price: 28, currency: 'USD', why_this_one: 'Leans calming for sensitive skin routines.' },
        ],
        reply: 'Here are some more suitable picks based on your request.',
        metadata: {
          mainline_status: 'grounded_success',
          decision_owner: 'shopping_agent_beauty_mainline',
          semantic_owner: 'shopping_agent_beauty_mainline',
        },
      },
      {
        source: 'creator_agent',
        entryLayer: 'orchestration',
        taskType: 'discovery',
        context: {
          source_profile: { source: 'creator_agent', default_entry_layer: 'orchestration' },
          vertical: 'beauty',
          normalized_need: {
            beauty_request: {
              domain: 'beauty',
              user_goal:
                'For a dry sensitive beginner audience, explain why each moisturizer earns a slot versus the other options. Give me three bullets that explain why each one, not just product names.',
              skin_context: { skin_type: 'dry sensitive' },
              scenario_context: { audience: 'creator audience' },
            },
          },
        },
        metadata: { source: 'creator_agent', catalog_surface: 'beauty' },
        payload: { search: { query: 'Give me three bullets that explain why each one, not just product names.' } },
      },
    );

    expect(result.reply).toContain('Three slot reasons');
    expect(result.reply).toContain('versus');
    expect(result.reply.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(3);
  });

  test('shared authority projection replaces divergent Aurora recommendation cards', () => {
    const result = projectBeautyExpertAuthorityResponse(
      {
        assistant_message: {
          role: 'assistant',
          content: 'Daily Soothing Sun Shield is the current lead.',
        },
        cards: [
          {
            type: 'recommendations',
            sections: [
              {
                title: 'Recommended options',
                products: [
                  {
                    product_id: 'haruharu-sun-shield',
                    merchant_id: 'external_seed',
                    name: 'Daily Soothing Sun Shield SPF50+ PA++++',
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        reply:
          'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum is the current lead because it is a grounded SPF option in a milder or mineral lane.',
        products: [
          {
            product_id: 'round-lab-birch-mild-up',
            merchant_id: 'external_seed',
            title: 'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
            brand: 'Round Lab',
            price: 28,
            currency: 'USD',
            pdp_open: { product_id: 'round-lab-birch-mild-up', merchant_id: 'external_seed' },
          },
          {
            product_id: 'boj-aqua-fresh',
            merchant_id: 'external_seed',
            title: 'Relief Sun Aqua-Fresh 10ml',
            brand: 'Beauty of Joseon',
            price: 6,
            currency: 'USD',
          },
        ],
        beauty_expert_v1: {
          mode: 'category_compare',
          reco_bundle: {
            lead_picks: [
              {
                product_id: 'round-lab-birch-mild-up',
                merchant_id: 'external_seed',
                name: 'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
                brand: 'Round Lab',
              },
            ],
            support_picks: [
              {
                product_id: 'boj-aqua-fresh',
                merchant_id: 'external_seed',
                name: 'Relief Sun Aqua-Fresh 10ml',
                brand: 'Beauty of Joseon',
              },
            ],
            comparison_mode: 'same_type_compare',
            authority_status: 'grounded_success',
          },
        },
      },
    );

    const products = result.cards[0].sections[0].products;
    expect(products.map((product) => product.name)).toEqual([
      'Birch Mild-Up Sunscreen UVLock SPF 50+ Broad Spectrum',
      'Relief Sun Aqua-Fresh 10ml',
    ]);
    expect(products[0].pdp_open).toEqual({ product_id: 'round-lab-birch-mild-up', merchant_id: 'external_seed' });
    expect(result.assistant_message.content).toContain('Birch Mild-Up Sunscreen');
    expect(result.meta.beauty_shared_truth_applied).toBe(true);
    expect(result.meta.beauty_shared_truth_product_count).toBe(2);
  });

  test('shared authority projection clears Aurora cards for exact-product authority misses', () => {
    const result = projectBeautyExpertAuthorityResponse(
      {
        assistant_message: {
          role: 'assistant',
          content: 'Haruharu sunscreen is a nearby option.',
        },
        cards: [
          {
            type: 'recommendations',
            sections: [
              {
                title: 'Recommended options',
                products: [
                  {
                    product_id: 'adjacent-spf',
                    merchant_id: 'external_seed',
                    name: 'Adjacent Sunscreen SPF50',
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        reply:
          'I do not have a grounded row for ultra repair face lotion in the current catalog yet, so I should not compare it as if verified.',
        beauty_expert_v1: {
          mode: 'exact_product_assist',
          reco_bundle: {
            lead_picks: [],
            support_picks: [],
            comparison_mode: 'none',
            authority_status: 'empty',
          },
        },
      },
    );

    expect(result.cards[0].sections[0].products).toEqual([]);
    expect(result.assistant_message.content).toContain('do not have a grounded row');
    expect(result.meta.beauty_shared_truth_applied).toBe(true);
    expect(result.meta.beauty_shared_truth_product_count).toBe(0);
  });
});
