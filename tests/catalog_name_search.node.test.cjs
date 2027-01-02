'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  searchCatalogByName,
  parseNameSearchQuery,
  computeNameMatch,
  isConnectedStoreRow,
  pageKeyOf,
} = require('../src/services/catalogNameSearch');

const AGENT_A = 'agent_0123456789abcdef';
const AGENT_B = 'agent_fedcba9876543210';

function makeCatalogRow(overrides = {}) {
  const title = overrides.title || 'Invisible Daily Sunscreen SPF 50';
  return {
    source_table: 'catalog_products',
    merchant_id: 'merch_obs_1',
    merchant_name: 'Example Beauty',
    product_key: `pk_${Math.random().toString(16).slice(2, 10)}`,
    platform: 'external_seed',
    source_product_id: `sp_${Math.random().toString(16).slice(2, 10)}`,
    title,
    brand: 'Example',
    product_type: 'Skincare',
    category: 'Skincare',
    category_path: 'beauty/skincare/sun',
    canonical_url: 'https://example-beauty.com/products/invisible-daily-sunscreen',
    pivota_canonical_url: null,
    pivota_signature_id: null,
    image_url: 'https://cdn.example-beauty.com/img.jpg',
    catalog_track: 'external_referral',
    source_system: 'external_product_seeds_mirror_v1',
    name_norm: title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
    product_payload: {},
    currency: 'USD',
    price: 28,
    availability: 'in_stock',
    inventory_quantity: 10,
    availability_tier: 0,
    ...overrides,
  };
}

function makeSeedRow(overrides = {}) {
  const canonicalUrl = overrides.canonical_url !== undefined
    ? overrides.canonical_url
    : 'https://www.seedshop.com/products/everyday-mineral-sunscreen';
  return {
    source_table: 'external_product_seeds',
    id: `seed_${Math.random().toString(16).slice(2, 10)}`,
    external_product_id: `ep_${Math.random().toString(16).slice(2, 10)}`,
    title: 'Everyday Mineral Sunscreen',
    domain: 'seedshop.com',
    canonical_url: canonicalUrl,
    destination_url: overrides.destination_url !== undefined ? overrides.destination_url : canonicalUrl,
    image_url: 'https://cdn.seedshop.com/img.jpg',
    price_amount: '24.00',
    price: 24,
    price_currency: 'USD',
    currency: 'USD',
    availability: 'in_stock',
    attached_product_key: null,
    seed_data: { brand: 'SeedShop', product_type: 'Skincare' },
    ...overrides,
  };
}

function mockQueryWithBudget({ catalogRows = [], seedRows = [], catalogError = null, seedError = null, calls = [] } = {}) {
  return async (sql, params, options) => {
    calls.push({ sql, params, options });
    if (sql.includes('FROM catalog_products p')) {
      if (catalogError) throw catalogError;
      return { rows: catalogRows };
    }
    if (sql.includes('FROM external_product_seeds eps')) {
      if (seedError) throw seedError;
      return { rows: seedRows };
    }
    return { rows: [] };
  };
}

async function loadSurfaceModule() {
  return import('../mcp-server/src/partnerNameSearchSurface.js');
}

// --- query parsing ---------------------------------------------------------------------------------------------

test('parseNameSearchQuery separates head, modifiers, and negated phrases', () => {
  const sunscreen = parseNameSearchQuery('sunscreen without white cast');
  assert.deepEqual(sunscreen.headTerms, ['sunscreen']);
  assert.deepEqual(sunscreen.excludedPhrases, ['white cast']);
  assert.deepEqual(sunscreen.modifierTerms, []);

  const repair = parseNameSearchQuery('repair shampoo');
  assert.deepEqual(repair.headTerms, ['shampoo']);
  assert.deepEqual(repair.modifierTerms, ['repair']);

  const nailSet = parseNameSearchQuery('nail polish set');
  assert.deepEqual(nailSet.headTerms, ['nail', 'polish']);
  assert.equal(nailSet.requestedContainer, true);
  assert.ok(nailSet.modifierTerms.includes('set'));

  const darkSpot = parseNameSearchQuery('dark spot serum');
  assert.deepEqual(darkSpot.headTerms, ['serum']);
  assert.deepEqual(darkSpot.modifierTerms, ['dark', 'spot']);

  const noRetinol = parseNameSearchQuery('moisturizer without retinol');
  assert.deepEqual(noRetinol.headTerms, ['moisturizer']);
  assert.deepEqual(noRetinol.excludedIngredientIds, ['retinol']);

  const retinolFree = parseNameSearchQuery('retinol-free night cream');
  assert.deepEqual(retinolFree.headTerms, ['cream']);
  assert.deepEqual(retinolFree.excludedIngredientIds, ['retinol']);

  const shaver = parseNameSearchQuery('electric shaver for men');
  assert.deepEqual(shaver.headTerms, ['shaver']);
  assert.deepEqual(shaver.modifierTerms, ['electric', 'men']);

  const spf = parseNameSearchQuery('sunscreen SPF 50');
  assert.deepEqual(spf.headTerms, ['sunscreen']);
  assert.ok(spf.modifierTerms.includes('spf'));
  assert.ok(spf.modifierTerms.includes('50'));

  const chanel = parseNameSearchQuery('No. 5 eau de parfum');
  assert.deepEqual(chanel.excludedPhrases, []);
});

// --- core name-match invariants --------------------------------------------------------------------------------

test('sunscreen without white cast rejects description-trap moisturizer and primer while keeping sunscreens', async () => {
  const calls = [];
  const res = await searchCatalogByName(
    { query: 'sunscreen without white cast', market: 'US' },
    {
      queryWithBudget: mockQueryWithBudget({
        calls,
        catalogRows: [
          makeCatalogRow({
            product_key: 'pk_sun_1',
            title: 'Invisible Daily Sunscreen SPF 50',
            canonical_url: 'https://brand-a.com/products/invisible-sunscreen',
          }),
          makeCatalogRow({
            product_key: 'pk_sun_negated',
            title: 'Mineral Sunscreen No White Cast SPF 40',
            canonical_url: 'https://brand-b.com/products/mineral-sunscreen',
          }),
          makeCatalogRow({
            product_key: 'pk_sun_bad',
            title: 'Mineral Sunscreen with White Cast',
            canonical_url: 'https://brand-c.com/products/bad-sunscreen',
          }),
          makeCatalogRow({
            product_key: 'pk_trap_moist',
            title: 'Hydrating Daily Moisturizer',
            name_norm: 'hydrating daily moisturizer',
            description: 'Wear under sunscreen without white cast.',
            canonical_url: 'https://brand-d.com/products/moisturizer',
          }),
        ],
        seedRows: [
          makeSeedRow({
            external_product_id: 'ep_trap_primer',
            title: 'Silky Mineral Primer',
            search_text: 'silky mineral primer\nlayers seamlessly under sunscreen without white cast',
            canonical_url: 'https://seedshop.com/products/mineral-primer',
            seed_data: { description: 'Layers seamlessly under sunscreen without white cast.' },
          }),
          makeSeedRow({
            external_product_id: 'ep_sun_good',
            title: 'Clear Gel Sunscreen SPF 45',
            canonical_url: 'https://seedshop.com/products/clear-gel-sunscreen',
          }),
        ],
      }),
    },
  );

  assert.equal(res.success, true);
  assert.equal(res.empty_reason, undefined);
  assert.deepEqual(
    res.products.map((p) => p.product_id),
    ['pk_sun_1', 'pk_sun_negated', 'ep_sun_good'],
  );
  // Sequential execution: 2 queries total, never reading description for match.
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /p\.name_norm LIKE/);
  assert.match(calls[1].sql, /eps\.search_text LIKE/);
  // Descriptions and raw payloads never leak onto served product cards, and unlinked seeds never mint sentinel merchant_id.
  assert.equal(res.products[0].product_payload, undefined);
  assert.equal(res.products[0].seed_data, undefined);
  const seedCard = res.products.find((p) => p.product_id === 'ep_sun_good');
  assert.equal(seedCard.source, 'external_seed');
  assert.equal(seedCard.merchant_id, undefined);
});

test('repair shampoo, nail polish set, and dark spot serum enforce head-noun matching', () => {
  const repair = parseNameSearchQuery('repair shampoo');
  assert.ok(computeNameMatch(makeCatalogRow({ title: 'Bond Repair Shampoo' }), repair));
  assert.ok(computeNameMatch(makeCatalogRow({ title: 'Daily Gentle Shampoo' }), repair));
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Bond Repair Hair Mask' }), repair), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Repair Conditioner' }), repair), null);

  const nailSet = parseNameSearchQuery('nail polish set');
  const setMatch = computeNameMatch(makeCatalogRow({ title: 'Gel Nail Polish Set' }), nailSet);
  const singleMatch = computeNameMatch(makeCatalogRow({ title: 'Classic Red Nail Polish' }), nailSet);
  assert.ok(setMatch);
  assert.ok(singleMatch);
  assert.ok(setMatch.modifier_score > singleMatch.modifier_score);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Cuticle Oil Set' }), nailSet), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Makeup Brush Set' }), nailSet), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Gentle Nail Polish Remover' }), nailSet), null);

  const darkSpot = parseNameSearchQuery('dark spot serum');
  const dsMatch = computeNameMatch(makeCatalogRow({ title: 'Dark Spot Correcting Serum' }), darkSpot);
  const plainSerum = computeNameMatch(makeCatalogRow({ title: 'Hydrating Serum' }), darkSpot);
  assert.ok(dsMatch);
  assert.ok(plainSerum);
  assert.ok(dsMatch.modifier_score > plainSerum.modifier_score);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Dark Spot Cream' }), darkSpot), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Dark Spot Patches' }), darkSpot), null);
});

test('without retinol excludes retinoids across title and structured ingredient fields while keeping retinol-free', async () => {
  const res = await searchCatalogByName(
    { query: 'moisturizer without retinol', market: 'US' },
    {
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [
          makeCatalogRow({
            product_key: 'pk_safe',
            title: 'Ceramide Barrier Moisturizer',
            canonical_url: 'https://safe.com/products/ceramide-moisturizer',
            product_payload: { seed_data: { ingredients_inci: 'Water, Glycerin, Ceramide NP' } },
          }),
          makeCatalogRow({
            product_key: 'pk_retinol_free',
            title: 'Retinol-Free Daily Moisturizer',
            canonical_url: 'https://safe2.com/products/retinol-free-moisturizer',
            product_payload: { seed_data: { ingredients_inci: 'Water, Squalane, Bakuchiol' } },
          }),
          makeCatalogRow({
            product_key: 'pk_retinol_alt',
            title: 'Bakuchiol Retinol Alternative Moisturizer',
            canonical_url: 'https://safe3.com/products/bakuchiol-moisturizer',
            product_payload: { seed_data: { ingredients_inci: 'Water, Glycerin, Bakuchiol' } },
          }),
          makeCatalogRow({
            product_key: 'pk_title_retinol',
            title: 'Retinol Night Moisturizer',
            canonical_url: 'https://bad1.com/products/retinol-moisturizer',
          }),
          makeCatalogRow({
            product_key: 'pk_title_retinal',
            title: 'Retinal Renewal Moisturizer',
            canonical_url: 'https://bad2.com/products/retinal-moisturizer',
          }),
          makeCatalogRow({
            product_key: 'pk_inci_ester',
            title: 'Gentle Night Moisturizer',
            canonical_url: 'https://bad3.com/products/gentle-night-moisturizer',
            product_payload: { seed_data: { ingredients_inci: 'Water, Glycerin, Retinyl Palmitate' } },
          }),
        ],
      }),
    },
  );

  assert.equal(res.success, true);
  assert.deepEqual(
    res.products.map((p) => p.product_id),
    ['pk_retinol_alt', 'pk_retinol_free', 'pk_safe'],
  );
  assert.equal(res.metadata.name_search.excluded_count, 1);
  assert.equal(res.metadata.name_search.excluded_ingredient_count, 2);
});

// --- ordering & deduplication ----------------------------------------------------------------------------------

test('ordering puts full/exact name match first, modifier score next, connected first-party stores last, and prunes zero-modifier padding', async () => {
  const res = await searchCatalogByName(
    { query: 'bond repair shampoo', market: 'US' },
    {
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [
          makeCatalogRow({
            product_key: 'pk_conn_exact',
            title: 'Bond Repair Shampoo',
            catalog_track: 'internal_merchant',
            platform: 'shopify',
            merchant_id: 'merch_conn_1',
            canonical_url: 'https://store1.com/products/bond-repair-shampoo',
          }),
          makeCatalogRow({
            product_key: 'pk_conn_mod',
            title: 'Intensive Bond Repair Shampoo',
            catalog_track: 'internal_merchant',
            platform: 'shopify',
            merchant_id: 'merch_conn_2',
            canonical_url: 'https://store2.com/products/intensive-bond-repair-shampoo',
          }),
          makeCatalogRow({
            product_key: 'pk_ext_mod',
            title: 'Intensive Bond Repair Shampoo',
            canonical_url: 'https://ext1.com/products/intensive-bond-repair-shampoo',
          }),
          makeCatalogRow({
            product_key: 'pk_conn_base',
            title: 'Gentle Shampoo',
            catalog_track: 'internal_merchant',
            platform: 'shopify',
            merchant_id: 'merch_conn_3',
            canonical_url: 'https://store3.com/products/gentle-shampoo',
          }),
          makeCatalogRow({
            product_key: 'pk_ext_base',
            title: 'Daily Shampoo',
            canonical_url: 'https://ext2.com/products/daily-shampoo',
          }),
        ],
      }),
    },
  );

  assert.equal(isConnectedStoreRow({ source_table: 'catalog_products', catalog_track: 'internal_merchant', merchant_id: 'm1' }), true);
  assert.equal(isConnectedStoreRow({ source_table: 'catalog_products', platform: 'external_seed', merchant_id: 'merch_obs_1' }), false);
  assert.equal(isConnectedStoreRow({ source_table: 'catalog_products', catalog_track: 'external_referral', merchant_id: 'merch_obs_2' }), false);
  assert.equal(isConnectedStoreRow({ source_table: 'external_product_seeds', merchant_id: null }), false);

  assert.deepEqual(
    res.products.map((p) => p.product_id),
    ['pk_conn_exact', 'pk_ext_mod', 'pk_conn_mod'],
  );

  // Sparse catalog with zero modifier hits still falls back cleanly to head-matching items, connected stores last.
  const sparse = await searchCatalogByName(
    { query: 'argan shampoo', market: 'US' },
    {
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [
          makeCatalogRow({
            product_key: 'pk_conn_base',
            title: 'Gentle Shampoo',
            catalog_track: 'internal_merchant',
            platform: 'shopify',
            merchant_id: 'merch_conn_3',
            canonical_url: 'https://store3.com/products/gentle-shampoo',
          }),
          makeCatalogRow({
            product_key: 'pk_ext_base',
            title: 'Daily Shampoo',
            canonical_url: 'https://ext2.com/products/daily-shampoo',
          }),
        ],
      }),
    },
  );
  assert.deepEqual(sparse.products.map((p) => p.product_id), ['pk_ext_base', 'pk_conn_base']);
});

test('rejects modifier-position head collisions, incompatible sub-compounds, and handheld mirrors while allowing mirror-shine finishes and leave-in conditioner', () => {
  const serum = parseNameSearchQuery('dark spot serum');
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Radiant Serum Concealer' }), serum), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Peptide Density Scalp Serum' }), serum), null);

  const cream = parseNameSearchQuery('retinol-free night cream');
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Soft Velvet Cream Blush' }), cream), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Daily Cream Cleanser' }), cream), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Intensive Shea Hand Cream' }), cream), null);
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Defining Moisture Curl Cream' }), cream), null);
  assert.ok(computeNameMatch(makeCatalogRow({ title: 'Peptide Night Cream' }), cream));

  const shampoo = parseNameSearchQuery('repair shampoo');
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Invisible Volume Dry Shampoo' }), shampoo), null);

  const mouse = parseNameSearchQuery('wireless mouse');
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Catnip Plush Mouse Cat Toy' }), mouse), null);
  assert.ok(computeNameMatch(makeCatalogRow({ title: 'Ergonomic Wireless Mouse' }), mouse));

  const leaveIn = parseNameSearchQuery('leave in conditioner');
  assert.deepEqual(leaveIn.headTerms, ['leave', 'in', 'conditioner']);
  assert.ok(computeNameMatch(makeCatalogRow({ title: 'Detangling Leave-In Conditioner' }), leaveIn));
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Sea Kelp Gloss Rinse Conditioner' }), leaveIn), null);

  const lipGloss = parseNameSearchQuery('lip gloss');
  assert.ok(computeNameMatch(makeCatalogRow({ title: 'Mirror Shine Lip Gloss' }), lipGloss));
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Lip Gloss Compact Mirror' }), lipGloss), null);
});

test('resolved family collapses repeat cards across sellers but keeps pinned variants and distinct keys', async () => {
  const row = (key, overrides = {}) => makeCatalogRow({
    product_key: key, title: 'Daily Serum', content_key: 'ck_family',
    canonical_url: 'https://' + key + '.example/products/daily-serum', ...overrides,
  });
  const res = await searchCatalogByName({ query: 'daily serum', market: 'US' }, {
    queryWithBudget: mockQueryWithBudget({ catalogRows: [
      row('a'), row('b'), row('c', { content_key: 'ck_other' }),
      row('d', { source_variant_id: '555' }), row('e', { source_variant_id: '556' }),
    ] }),
  });
  assert.deepEqual(res.products.map(p => p.product_id), ['a', 'c', 'd', 'e']);
  assert.equal(res.metadata.name_search.deduped_count, 1);
  assert.ok(res.products.every(p => !('resolvedFamily' in p)));
});

test('deduplicates identical product pages across www/collection/query variants and unlinked seeds', async () => {
  assert.equal(
    pageKeyOf('https://www.Brand.com/collections/all/products/daily-serum?variant=123'),
    pageKeyOf('https://brand.com/products/daily-serum/'),
  );
  const res = await searchCatalogByName(
    { query: 'daily serum', market: 'US' },
    {
      queryWithBudget: mockQueryWithBudget({
        catalogRows: [
          makeCatalogRow({
            product_key: 'pk_first',
            title: 'Daily Serum',
            canonical_url: 'https://www.brand.com/collections/best/products/daily-serum?utm=1',
          }),
          makeCatalogRow({
            product_key: 'pk_dup_cat',
            title: 'Daily Serum',
            canonical_url: 'https://brand.com/products/daily-serum',
          }),
        ],
        seedRows: [
          makeSeedRow({
            external_product_id: 'ep_dup_seed',
            title: 'Daily Serum',
            canonical_url: 'https://brand.com/products/daily-serum?variant=999',
          }),
        ],
      }),
    },
  );

  assert.equal(res.products.length, 1);
  assert.equal(res.products[0].product_id, 'pk_dup_cat');
  assert.equal(res.metadata.name_search.deduped_count, 2);
});

test('binds SG market alongside served US partition with SGD currency guard', async () => {
  const calls = [];
  await searchCatalogByName(
    { query: 'repair shampoo', market: 'SG' },
    { queryWithBudget: mockQueryWithBudget({ calls }), env: {} },
  );
  assert.equal(calls.length, 2);
  assert.ok(calls[0].params.includes('SGD'));
  assert.ok(calls[0].params.some((p) => Array.isArray(p) && p.includes('US') && p.includes('SG')));
  assert.ok(calls[1].params.includes('SGD'));
  assert.ok(calls[1].params.some((p) => Array.isArray(p) && p.includes('US') && p.includes('SG')));
});

// --- safety & resilience ---------------------------------------------------------------------------------------

test('vetoes PII/sensitive, blank, and unpriced-market queries without hitting the database', async () => {
  const calls = [];
  const queryWithBudget = mockQueryWithBudget({ calls });

  const blank = await searchCatalogByName({ query: '   ', market: 'US' }, { queryWithBudget });
  assert.equal(blank.empty_reason, 'no_match');
  assert.equal(blank.metadata.name_search.reason, 'query_empty');

  const emailOnly = await searchCatalogByName({ query: 'jane@example.com', market: 'US' }, { queryWithBudget });
  assert.equal(emailOnly.empty_reason, 'filtered_out');
  assert.equal(emailOnly.metadata.name_search.reason, 'query_sensitive');

  const secret = await searchCatalogByName({ query: 'my password serum', market: 'US' }, { queryWithBudget });
  assert.equal(secret.empty_reason, 'filtered_out');
  assert.equal(secret.metadata.name_search.reason, 'query_sensitive');
  // Never echo caller input in metadata.
  assert.equal(JSON.stringify(secret).includes('password'), false);

  const phone = await searchCatalogByName({ query: '555-234-5678', market: 'US' }, { queryWithBudget });
  assert.equal(phone.empty_reason, 'filtered_out');
  assert.equal(phone.metadata.name_search.reason, 'query_scrubbed_empty');

  const unpriced = await searchCatalogByName({ query: 'lip gloss', market: 'ZZ' }, { queryWithBudget });
  assert.equal(unpriced.empty_reason, 'filtered_out');
  assert.equal(unpriced.metadata.search_decision.decision_lock_reason, 'buyer_market_has_no_pricing_currency');

  assert.equal(calls.length, 0);
});

test('fails safe on DB timeout with upstream_degraded and does not run second query after timeout', async () => {
  const calls = [];
  const timeoutErr = Object.assign(new Error('Query exceeded its 1500ms budget'), { code: 'DB_BUDGET_QUERY_TIMEOUT' });
  const res = await searchCatalogByName(
    { query: 'gentle cleanser', market: 'US', budgetMs: 800 },
    { queryWithBudget: mockQueryWithBudget({ calls, catalogError: timeoutErr }) },
  );

  assert.equal(res.success, false);
  assert.equal(res.status, 'error');
  assert.equal(res.empty_reason, 'upstream_degraded');
  assert.equal(res.metadata.primary_recall_degraded, true);
  assert.equal(res.metadata.degraded_reason, 'db_timeout');
  assert.equal(calls.length, 1);
});

// --- MCP surface wrapper modes ---------------------------------------------------------------------------------

test('partnerNameSearchSurface passes through untouched when allowlists are empty or agent is unlisted', async () => {
  const { partnerNameSearchSurface, resetNameSearchAllowlistsForTest } = await loadSurfaceModule();
  resetNameSearchAllowlistsForTest();

  const innerResult = { status: 'success', products: [], clarification: { question: 'Which brand?' } };
  let innerCalls = 0;
  let nameSearchCalls = 0;
  const innerSurface = {
    tools: [{ name: 'search_catalog' }],
    async callTool() { innerCalls += 1; return innerResult; },
  };
  const wrapped = partnerNameSearchSurface(innerSurface, {
    env: {},
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    searchByName: async () => { nameSearchCalls += 1; return { products: [{ product_id: 'x' }] }; },
  });

  const outOff = await wrapped.callTool('search_catalog', { query: 'serum' });
  assert.equal(outOff, innerResult);
  assert.equal(innerCalls, 1);
  assert.equal(nameSearchCalls, 0);

  // Non-agent entries in env are ignored safely.
  const warnings = [];
  const wrappedBadEnv = partnerNameSearchSurface(innerSurface, {
    env: { NAME_SEARCH_PRIMARY_AGENT_IDS: 'not-an-agent,admin', NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS: AGENT_B },
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    log: { warn: (fields, msg) => warnings.push({ fields, msg }) },
    searchByName: async () => { nameSearchCalls += 1; return { products: [{ product_id: 'x' }] }; },
  });
  const outUnlisted = await wrappedBadEnv.callTool('search_catalog', { query: 'serum' });
  assert.equal(outUnlisted, innerResult);
  assert.equal(nameSearchCalls, 0);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields.ignored, 2);
});

test('partnerNameSearchSurface empty_fallback fills eligible empty pages without mutating inner', async () => {
  const { partnerNameSearchSurface, resetNameSearchAllowlistsForTest } = await loadSurfaceModule();
  resetNameSearchAllowlistsForTest();

  const emptyInner = {
    status: 'success',
    success: true,
    products: [],
    empty_reason: 'no_match',
    metadata: { search_decision: { final_decision: 'no_match' } },
  };
  const nonEmptyInner = { status: 'success', products: [{ product_id: 'inner_1' }] };
  let searchCalls = 0;

  const surface = {
    tools: [{ name: 'search_catalog' }, { name: 'get_product' }],
    async callTool(name, args) {
      if (name === 'get_product') return { ok: true };
      return args.query === 'has_rows' ? nonEmptyInner : emptyInner;
    },
  };
  const wrapped = partnerNameSearchSurface(surface, {
    env: { NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS: AGENT_A },
    invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
    searchByName: async (params) => {
      searchCalls += 1;
      if (params.query === 'still_empty') {
        return {
          status: 'success',
          success: true,
          products: [],
          total: 0,
          page: 1,
          page_size: 0,
          has_more: false,
          empty_reason: 'no_match',
          metadata: { search_decision: { final_decision: 'no_match' }, name_search: { engine: 'catalog_name_search_v1', reason: 'no_match' } },
        };
      }
      return {
        status: 'success',
        success: true,
        products: [{ product_id: 'ns_1', title: 'Bond Repair Shampoo' }],
        total: 1,
        page: 1,
        page_size: 1,
        has_more: false,
        metadata: { name_search: { engine: 'catalog_name_search_v1', reason: 'ok' } },
      };
    },
  });

  // Non-search tool passes through.
  assert.deepEqual(await wrapped.callTool('get_product', { id: '1' }), { ok: true });
  assert.equal(searchCalls, 0);

  // Non-empty inner passes through without calling name search.
  const kept = await wrapped.callTool('search_catalog', { query: 'has_rows' });
  assert.equal(kept, nonEmptyInner);
  assert.equal(searchCalls, 0);

  // Clean ordinary empty inner gets filled without mutating inner.
  const filled = await wrapped.callTool('search_catalog', { query: 'repair shampoo', market: 'US' });
  assert.equal(searchCalls, 1);
  assert.equal(filled.status, 'success');
  assert.equal(filled.products[0].product_id, 'ns_1');
  assert.equal(filled.empty_reason, undefined);
  assert.equal(filled.metadata.name_search.mode, 'empty_fallback');
  assert.equal(emptyInner.empty_reason, 'no_match');
  assert.equal(emptyInner.products.length, 0);

  // Still-empty fallback returns honest empty page with empty_reason.
  const honestEmpty = await wrapped.callTool('search_catalog', { query: 'still_empty', market: 'US' });
  assert.equal(honestEmpty.products.length, 0);
  assert.equal(honestEmpty.empty_reason, 'no_match');
  assert.equal(honestEmpty.metadata.search_decision.clarify_triggered, false);
});

test('partnerNameSearchSurface primary answers directly, takes precedence over empty_fallback, and fails safe', async () => {
  const { partnerNameSearchSurface, resetNameSearchAllowlistsForTest } = await loadSurfaceModule();
  resetNameSearchAllowlistsForTest();

  let innerCalls = 0;
  const wrapped = partnerNameSearchSurface(
    {
      tools: [{ name: 'search_catalog' }],
      async callTool() { innerCalls += 1; return { products: [{ product_id: 'inner' }] }; },
    },
    {
      env: {
        NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS: AGENT_A,
        NAME_SEARCH_PRIMARY_AGENT_IDS: AGENT_A,
      },
      invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
      searchByName: async (params) => {
        if (params.query === 'boom') throw new Error('unexpected');
        return {
          status: 'success',
          success: true,
          products: [{ product_id: 'direct_1', title: 'Dark Spot Serum' }],
          total: 1,
          page: 1,
          page_size: 1,
          has_more: false,
          metadata: { name_search: { engine: 'catalog_name_search_v1', reason: 'ok' } },
        };
      },
    },
  );

  const ok = await wrapped.callTool('search_catalog', { query: 'dark spot serum', market: 'US' });
  assert.equal(innerCalls, 0);
  assert.equal(ok.products[0].product_id, 'direct_1');
  assert.equal(ok.metadata.name_search.mode, 'primary');

  const err = await wrapped.callTool('search_catalog', { query: 'boom', market: 'US' });
  assert.equal(innerCalls, 0);
  assert.equal(err.status, 'error');
  assert.equal(err.success, false);
  assert.equal(err.empty_reason, 'upstream_degraded');
  assert.equal(err.metadata.primary_recall_degraded, true);
});

test('partnerNameSearchSurface empty_fallback leaves access failures and shopify_catalog_results pages untouched', async () => {
  const { partnerNameSearchSurface, resetNameSearchAllowlistsForTest } = await loadSurfaceModule();
  resetNameSearchAllowlistsForTest();

  const accessDenied = { status: 'error', error_code: 'CATALOG_ACCESS_DENIED', products: [] };
  const withShopify = { status: 'success', products: [], shopify_catalog_results: [{ title: 'Item' }] };
  let searchCalls = 0;

  const wrapped = partnerNameSearchSurface(
    {
      tools: [{ name: 'search_catalog' }],
      async callTool(_name, args) { return args.query === 'denied' ? accessDenied : withShopify; },
    },
    {
      env: { NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS: AGENT_A },
      invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
      searchByName: async () => { searchCalls += 1; return { products: [{ product_id: 'ns' }] }; },
    },
  );

  assert.equal(await wrapped.callTool('search_catalog', { query: 'denied' }), accessDenied);
  assert.equal(await wrapped.callTool('search_catalog', { query: 'shopify' }), withShopify);
  assert.equal(searchCalls, 0);
});

test('pageKeyOf distinguishes nonstandard ports while normalizing default ports and www prefix', () => {
  assert.equal(
    pageKeyOf('https://www.shop.example:443/products/niacinamide-serum/'),
    'shop.example/products/niacinamide-serum',
  );
  assert.equal(
    pageKeyOf('https://shop.example:8443/products/niacinamide-serum'),
    'shop.example:8443/products/niacinamide-serum',
  );
  assert.notEqual(
    pageKeyOf('https://shop.example/products/niacinamide-serum'),
    pageKeyOf('https://shop.example:8443/products/niacinamide-serum'),
  );
});

test('partnerNameSearchSurface leaves scoped searches on current surface in both primary and empty_fallback modes', async () => {
  const { partnerNameSearchSurface, resetNameSearchAllowlistsForTest } = await loadSurfaceModule();
  resetNameSearchAllowlistsForTest();

  const scopedCases = [
    ['store_domain', { query: 'camera', store_domain: 'one.example' }],
    ['blank store_domain own prop', { query: 'camera', store_domain: '' }],
    ['brand filter', { query: 'camera', brand: 'Sony' }],
    ['merchant_id filter', { query: 'camera', merchant_id: 'merch_123' }],
    ['category filter', { query: 'camera', category: 'electronics' }],
    ['UCP shops filter', { meta: {}, catalog: { query: 'camera', filters: { shops: ['one.example'] } } }],
    ['mismatched currency', { query: 'camera', market: 'US', currency: 'EUR' }],
    ['site operator in query', { query: 'camera site:one.example' }],
    ['natural-language price cap in query', { query: 'camera under $50', market: 'US' }],
  ];

  for (const mode of ['EMPTY_FALLBACK', 'PRIMARY']) {
    for (const [label, args] of scopedCases) {
      let reads = 0;
      let innerCalls = 0;
      const base = { status: 'success', products: [] };
      const wrapped = partnerNameSearchSurface(
        {
          tools: [],
          async callTool(_name, receivedArgs) {
            innerCalls += 1;
            assert.equal(receivedArgs, args);
            return base;
          },
        },
        {
          env: { [`NAME_SEARCH_${mode}_AGENT_IDS`]: AGENT_A },
          invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
          searchByName: async () => {
            reads += 1;
            return { status: 'success', products: [{ product_id: 'other', product_url: 'https://two.example/item' }] };
          },
        },
      );
      const out = await wrapped.callTool('search_catalog', args);
      assert.equal(reads, 0, `${mode} should not call searchByName for ${label}`);
      assert.equal(innerCalls, 1, `${mode} should delegate to inner surface for ${label}`);
      assert.equal(out, base, `${mode} should preserve exact inner response for ${label}`);
    }
  }
});

test('partnerNameSearchSurface empty_fallback preserves locked decisions, strict-empty results, withheld rows, and incomplete or failed recall', async () => {
  const { partnerNameSearchSurface, resetNameSearchAllowlistsForTest } = await loadSurfaceModule();
  resetNameSearchAllowlistsForTest();

  const preservedEnvelopes = [
    ['primary decision locked', { metadata: { search_decision: { decision_locked: true } } }, false],
    ['decision_lock_reason set', { metadata: { search_decision: { decision_lock_reason: 'buyer_market_has_no_pricing_currency' } } }, false],
    ['strict empty triggered', { metadata: { search_decision: { strict_empty_triggered: true } } }, false],
    ['strict empty flag', { metadata: { strict_empty: true } }, false],
    ['incomplete recall error', { status: 'error', success: false, error_code: 'CATALOG_INCOMPLETE' }, false],
    ['access denial control', { status: 'error', success: false, error_code: 'CATALOG_ACCESS_DENIED' }, false],
    ['failed contract status', { status: 'failed', success: false, metadata: { failure_class: 'beauty_mainline_empty' } }, false],
    ['partial metadata', { metadata: { partial: true } }, false],
    ['external seed incomplete', { metadata: { external_seed_incomplete: true } }, false],
    ['route_health seed timeout', { metadata: { route_health: { external_seed_query_timeout: true } } }, false],
    ['rows withheld', { empty_reason: 'filtered_out', metadata: { rows_withheld: true } }, false],
    ['search quality contract applied', { metadata: { search_quality_contract_applied: true } }, false],
    ['explicit safety rule applied', { safety: { risk_level: 'info', rules_applied: ['product_class_gate:avoid'], contraindications_blocked: [] } }, false],
    ['pivot contract version', { metadata: { pivot_contract_version: 'pivot.agent.v1' } }, false],
    ['warning message', { messages: [{ type: 'warning', content: 'Results withheld.' }] }, false],
    ['numeric 403 inside route_health', { metadata: { route_health: { status: 403 } } }, false],
    ['string 403 inside search_decision', { metadata: { search_decision: { status: '403' } } }, false],
    ['numeric 503 inside proxy_search_fallback', { metadata: { proxy_search_fallback: { status: 503 } } }, false],
    ['upstream 403 inside route_health', { metadata: { route_health: { upstream_status: 403 } } }, false],
    ['nested data 503 status', { data: { status: 503 } }, false],
    ['clarification present', { clarification: { question: 'Which brand?' } }, false],
    ['assumed market flag', { market_assumed: true }, false],
    ['info message control', { messages: [{ type: 'info', content: 'Note.' }] }, true],
    ['ordinary empty control', {}, true],
    ['ordinary empty with matched USD currency', {}, true, { market: 'US', currency: 'USD' }],
  ];

  for (const [label, patch, expectLookup, extraArgs = {}] of preservedEnvelopes) {
    let reads = 0;
    const base = { status: 'success', products: [], ...patch };
    const wrapped = partnerNameSearchSurface(
      { tools: [], async callTool() { return base; } },
      {
        env: { NAME_SEARCH_EMPTY_FALLBACK_AGENT_IDS: AGENT_A },
        invokeContext: () => ({ auth_mode: 'api_key', agent_id: AGENT_A }),
        searchByName: async () => {
          reads += 1;
          return { status: 'success', products: [{ product_id: 'other', product_url: 'https://two.example/item' }] };
        },
      },
    );
    const out = await wrapped.callTool('search_catalog', { query: 'camera', ...extraArgs });
    assert.equal(reads, expectLookup ? 1 : 0, `unexpected lookup count for ${label}`);
    if (!expectLookup) {
      assert.equal(out, base, `expected inner response preserved untouched for ${label}`);
    } else {
      assert.equal(out.products.length, 1, `expected fallback product for ${label}`);
    }
  }
});

test('a named style needs product identity, even if only the style words are in stock', async () => {
  const query = 'colorFX by Impress No Glue Fake Press On Nails - Velvet Day';
  const gift = makeCatalogRow({ title: "Madeca Homme Father's Day Gift Set", price: 68.98 });
  const seed = makeSeedRow({
    title: query + ' | Design, Pink, Short, Oval, Manicure',
    external_product_id: 'named-style',
    price: 11.99,
    price_amount: '11.99',
    seed_data: {
      brand: 'Impress',
      selected_variant_id: '53255849083247',
      variants: [{ variant_id: '53255849083247', price: '11.99', currency: 'USD', stock: 'In Stock' }],
    },
  });
  const run = async seedRows => (await searchCatalogByName({ query, market: 'US' }, {
    env: {}, queryWithBudget: mockQueryWithBudget({ catalogRows: [gift], seedRows }),
  })).products;
  const products = await run([seed]);
  assert.deepEqual(products.map(p => p.product_id), ['named-style']);
  assert.equal(products[0].title, seed.title);
  assert.equal(products[0].price, 11.99);
  assert.equal(products[0].source_variant_id, '53255849083247');
  assert.equal(products[0].in_stock, true);
  assert.deepEqual(await run([]), []);
  assert.deepEqual(await run([{ ...seed, attached_variant_id: '999' }]), []);
});

test('the style label alone never identifies a different product', () => {
  const parsed = parseNameSearchQuery('Luma Atelier Gloss Finish — Summer Light');
  for (const title of ['Summer Light', 'Summer Light Desk Lamp', 'Evening Light', 'Summer Light Gift Set', 'Summer Light | Finish, Gloss, Atelier']) {
    assert.equal(computeNameMatch(makeCatalogRow({ title }), parsed), null, title);
  }
  assert.equal(computeNameMatch(makeCatalogRow({ title: 'Luma Summer Light', brand: 'Luma' }), parsed), null);
  assert.ok(computeNameMatch(makeCatalogRow({ title: 'Luma Atelier Gloss Finish — Summer Light' }), parsed));
});

test('a branded name followed by an attribute list still enforces the full title and exclusions', () => {
  const name = 'Northwind Studio Nail Wraps – Twilight Sky';
  const parsed = parseNameSearchQuery(name);
  const match = (title, brand = 'Northwind') => computeNameMatch(makeCatalogRow({ title, brand, source_variant_id: '42' }), parsed);
  assert.ok(match(name + ' | Matte, Short, Oval'));
  assert.equal(computeNameMatch(makeCatalogRow({
    title: name + ' | Matte, Short, Oval', brand: 'Northwind',
  }), parsed), null);
  assert.equal(match(name + ' | Matte, Short, Oval', 'Some Other Brand'), null);
  assert.equal(match(name + ' Shirt | Blue, Green, Red'), null);
  assert.equal(match(name + ' | Short Sleeve Shirt'), null);
  assert.equal(match(name + ' | Shirt, Blue, Green'), null);
  assert.equal(match(name + ' | Pink, Shirt, Red'), null);
  assert.equal(match(name + ' | Pink, Shirts, Red'), null);
  assert.equal(match(name + ' | Pink, Shorts, Red'), null);
  assert.equal(match(name + ' | Pink, Short, Charger, Red'), null);
  assert.equal(match(name + ' | Pink, For, Concealer, Red'), null);
  assert.equal(match(name + ' | Pink, Blue, Charger'), null);
  assert.ok(match(name + ' | Short, Matte, Oval'));
  assert.ok(match(name + ' | Matte, Oval, Short'));
  assert.equal(match(name + ' | Matte, Short, Oval | Shirt'), null);
  assert.equal(match('Another Name ' + name + ' | Matte, Short, Oval'), null);
  const excluded = 'Northwind Studio Serum without fragrance - Midnight Sun';
  assert.equal(computeNameMatch(makeCatalogRow({
    brand: 'Northwind', source_variant_id: '42', title: excluded + ' | Matte, Short, Fragrance',
  }), parseNameSearchQuery(excluded)), null);
});

test('explicit US buyers require a US partition and USD, with expiry checked in both lanes', async () => {
  const calls = [];
  await searchCatalogByName({ query: 'daily serum', market: 'US' }, {
    env: { SERVED_MARKETS: 'US,SG' }, queryWithBudget: mockQueryWithBudget({ calls }),
  });
  for (const call of calls.slice(0, 2)) {
    assert.ok(call.params.includes('USD'));
    assert.ok(call.params.some(p => Array.isArray(p) && p.join(',') === 'US'));
    assert.match(call.sql, /priceValidUntil/);
    assert.match(call.sql, /regexp_matches/);
  }
  assert.match(calls[0].sql, /upper\(trim\(o.market\)\) = ANY/);
  assert.doesNotMatch(calls[0].sql, /o.market.*IS NULL OR/);
  assert.match(calls[1].sql, /eps.seed_data/);
});

test('regression: shared content_key never collapses TIRTIR 100 mL vs 15 mL or CATKIN 1 shade vs 10 shades', async () => {
  const row = (key, overrides = {}) => makeCatalogRow({
    product_key: key,
    pivota_signature_id: `sig_${key}`,
    ...overrides,
  });
  // TIRTIR 100 mL vs 15 mL sharing content_key without source_variant_id stay separate.
  const tirtir = await searchCatalogByName({ query: 'tirtir collagen lifting eye cream', market: 'US' }, {
    queryWithBudget: mockQueryWithBudget({
      catalogRows: [
        row('tirtir_100', {
          title: 'TIRTIR Collagen Lifting Eye Cream 100ml',
          brand: 'TIRTIR',
          content_key: 'ck_tirtir_eye',
          canonical_url: 'https://tirtir.global/products/collagen-lifting-eye-cream',
          pivota_signature_id: 'sig_94a72ce6f9981007a38ff78a15999197',
        }),
        row('tirtir_15', {
          title: 'TIRTIR Collagen Lifting Eye Cream (15ml)',
          brand: 'TIRTIR',
          content_key: 'ck_tirtir_eye',
          canonical_url: 'https://eyurs.com/products/tirtir-collagen-lifting-eye-cream-15ml',
          pivota_signature_id: 'sig_c47fc1df1cc1dbb8ea37443749c32df8',
        }),
      ],
    }),
  });
  assert.deepEqual(
    tirtir.products.map((p) => p.pivota_signature_id).sort(),
    ['sig_94a72ce6f9981007a38ff78a15999197', 'sig_c47fc1df1cc1dbb8ea37443749c32df8'],
  );

  // CATKIN 1 shade vs 10 shades with distinct variant payloads on different content_keys keep both sig IDs.
  const catkin = await searchCatalogByName({ query: 'catkin tinted glossy lip balm', market: 'US' }, {
    queryWithBudget: mockQueryWithBudget({
      catalogRows: [
        row('catkin_one', {
          title: 'CATKIN Tinted Glossy Lip Balm',
          brand: 'Catkin',
          content_key: 'ck_2856af1f9c1c550f11ebcacc18ec8d0c',
          canonical_url: 'https://www.catkin.com/products/catkin-tinted-glossy-lip-balm?variant=400005',
          source_variant_id: '400005',
          pivota_signature_id: 'sig_151b4e66473dd8e806db74c373ad8e0a',
        }),
        row('catkin_ten', {
          title: 'CATKIN Tinted Glossy Lip Balm',
          brand: 'Catkin',
          content_key: 'ck_d32fdfbcea3bdb500998cecc0938d6a9',
          canonical_url: 'https://www.catkin.com/products/catkin-tinted-glossy-lip-balm',
          product_payload: {
            variants: [
              { id: '400001', price: 15, currency: 'USD', availability: 'in_stock' },
              { id: '400002', price: 15, currency: 'USD', availability: 'in_stock' },
              { id: '400005', price: 15, currency: 'USD', availability: 'in_stock' },
            ],
          },
          pivota_signature_id: 'sig_58f5fa61a1daf3544b1352ad',
        }),
      ],
    }),
  });
  assert.deepEqual(
    catkin.products.map((p) => p.pivota_signature_id).sort(),
    ['sig_151b4e66473dd8e806db74c373ad8e0a', 'sig_58f5fa61a1daf3544b1352ad'],
  );
});

test('same URL does not erase different size, pack or shade evidence when SKU ids are absent', async () => {
  const titles = ['15ml', '100 mL', '2-pack', 'Shade 01', 'Shade 02', '10 shades', '1 shade'];
  const rows = titles.map((suffix, i) => makeCatalogRow({
    product_key: 'pk_' + i, title: 'Daily Serum ' + suffix, content_key: 'ck_family',
    canonical_url: 'https://store.example/products/serum',
  }));
  const result = await searchCatalogByName({ query: 'daily serum', market: 'US', limit: 10 }, {
    queryWithBudget: mockQueryWithBudget({ catalogRows: [...rows, { ...rows[0], product_key: 'dupe' }] }),
  });
  assert.deepEqual(result.products.map(p => p.title).sort(), rows.map(r => r.title).sort());
  assert.equal(JSON.stringify(result.products).includes('resolvedVariantScope'), false);
});
