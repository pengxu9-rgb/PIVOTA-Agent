'use strict';

// Exercise the gateway producer, both commerce projections and the federated
// surface together. No merchant, catalog or database connection is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const { kernelSearchHopHeaders } = require('../src/invokeEgress');
const { buildSearchQualityContract } = require('../src/findProductsMulti/queryUnderstanding');
const agent = 'agent_0123456789abcdef';
const store = 'store.example.com';
const query = 'Frostvale Face Serum';
const shopResponse = { data: {
  shop: { id: 'gid://shopify/Shop/123', name: 'Frostvale', primaryDomain: { host: store } },
  localization: { country: { isoCode: 'US', currency: { isoCode: 'USD' } } },
  products: { nodes: [{
    id: 'gid://shopify/Product/123', title: 'Face Serum', vendor: 'Frostvale', handle: 'serum',
    onlineStoreUrl: 'https://store.example.com/products/serum', requiresSellingPlan: false,
    variants: { pageInfo: { hasNextPage: false }, nodes: [{
      id: 'gid://shopify/ProductVariant/21', title: 'Fig', availableForSale: true,
      selectedOptions: [{ name: 'Color', value: 'Fig' }], price: { amount: '10.00', currencyCode: 'USD' },
    }] },
  }] },
} };

test('only a clean literal beauty response can reach one policy-checked store', async t => {
  const previous = process.env;
  process.env = { ...previous, NODE_ENV: 'test', MCP_GENERAL_CATALOG_SEARCH_ENABLED: '1',
    MCP_FEDERATED_DISCOVERY_AGENT_IDS: agent, SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent };
  t.after(() => { process.env = previous; });
  const { applyPivotBeautyContractToInvokeSearchResponse: wrap, beautyStorefrontFilter } = require('../src/server')._debug;
  const { searchStorefront } = await import('../mcp-server/src/federatedStorefront.js');
  const { federatedCatalogSurface } = await import('../mcp-server/src/federatedDiscovery.js');
  const { createCommerceToolSurface, ucpDialectSurface } = await import('../mcp-server/src/commerceToolSurface.js');
  const req = { socket: { remoteAddress: '127.0.0.1' },
    headers: Object.fromEntries(Object.entries(kernelSearchHopHeaders()).map(([k, v]) => [k.toLowerCase(), v])),
    body: { operation: 'find_products_multi', payload: { search: { query, market: 'US' } } } };
  const contract = buildSearchQualityContract({ rawQuery: query });
  const apply = (body, overrides = {}) => wrap({ body, operation: 'find_products_multi', req, ...overrides });
  const literal = { success: true, products: [], metadata: { search_decision: { catalog_match: 'specific_miss' } } };
  const options = { generalCatalogHop: true, literalCatalogDecision: 'specific_miss' };
  assert.equal(apply(literal, options), literal);
  assert.equal(apply(literal, { ...options, req: { body: req.body } }).pivot_contract_version, 'pivot.agent.v1');
  const primary = (products, extra = {}) => ({ status: 'success', success: true, products, metadata: {
    query_source: 'agent_products_beauty_external_seed_mainline',
    query_understanding: contract.query_understanding,
    search_quality_contract_applied: true, search_quality_contract: contract,
    route_health: { search_quality_contract_applied: true },
    search_decision: { final_decision: products.length ? 'products_returned' : 'empty' }, ...extra,
  } });
  const broad = [{ product_id: 'item', title: 'Unrelated', price: 18, currency: 'USD' }];
  for (const dialect of ['mcp', 'ucp']) {
    const args = dialect === 'mcp' ? { query, market: 'US', store_domain: store } : {
      meta: { 'ucp-agent': { profile: 'https://client.example/profile' } },
      catalog: { query, context: { address_country: 'US', currency: 'USD' }, filters: { shops: [store] } },
    };
    let value, permitted = true, denyAfterRead = false;
    const calls = [];
    const native = createCommerceToolSurface({ async execute() { calls.push('base'); return value; } }, { cache: false });
    const base = dialect === 'mcp' ? native : ucpDialectSurface(native);
    const surface = federatedCatalogSurface(base, {
      primary: base, dialect, beautyStorefrontFilter, invokeContext: () => ({ auth_mode: 'api_key', agent_id: agent }),
      isSynthetic: () => false, queryWithheld: () => false,
      queryWithBudget: async () => { calls.push('policy'); return { rows: [{ n: 1, allowed: permitted }] }; },
      storefront: input => searchStorefront(input, { fetchImpl: async (url, init) => {
        calls.push(new URL(url).host);
        assert.equal(JSON.parse(init.body).variables.q, query);
        if (denyAfterRead) permitted = false;
        return Response.json(shopResponse, { headers: { 'x-shopify-api-version': '2026-04' } });
      } }),
      search: async () => { calls.push('global'); return []; },
    });
    const run = (input = args) => surface.callTool('search_catalog', input, { user_ref: 'user_fixture', acp_session_id: 'session_fixture' });
    for (const products of [[], broad]) {
      value = apply(apply(primary(products)), { finalPass: true });
      assert.equal(value.success, !!products.length);
      assert.equal(value.metadata.search_decision.decision_locked, true);
      if (!products.length) assert.equal(value.metadata.failure_class, 'beauty_mainline_empty');
      const result = await run();
      assert.deepEqual(calls.splice(0), ['base', 'policy', store, 'policy']);
      assert.equal(result.shopify_catalog_results[0].merchant_domain, store);
      assert.deepEqual(result.products, []);
      if (dialect === 'ucp') assert.ok(result.ucp.version);
      assert.doesNotMatch(JSON.stringify(result), /Unrelated|pivot_contract|search_quality_contract/);
    }
    denyAfterRead = true;
    assert.equal((await run()).shopify_catalog_results, undefined);
    assert.deepEqual(calls.splice(0), ['base', 'policy', store, 'policy']);
    denyAfterRead = false;
    assert.equal((await run()).shopify_catalog_results, undefined);
    assert.deepEqual(calls.splice(0), ['base', 'policy']);
    permitted = true;
    const wrongBrand = { ...contract, query_class: 'brand_category',
      hard_constraints: { ...contract.hard_constraints, brand: { canonical: 'Otherbrand' } } };
    value = apply(apply(primary([], { search_quality_contract: wrongBrand })), { finalPass: true });
    assert.equal((await run()).shopify_catalog_results, undefined);
    assert.deepEqual(calls.splice(0), ['base', 'policy', store]);
    value = apply(apply(primary([])), { finalPass: true });
    if (dialect === 'mcp') {
      const result = await run({ query, market: 'US', brand: 'Frostvale' });
      assert.equal(result.metadata.discovery.primary, 'not_found');
      assert.doesNotMatch(JSON.stringify(result), /retry|busy|clarif/i);
      assert.deepEqual(calls.splice(0), ['base']);
    }
    process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = '0';
    assert.equal((await run()).shopify_catalog_results, undefined);
    assert.deepEqual(calls.splice(0), ['base']);
    process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = '1';
    for (const metadata of [
      { search_quality_contract: { ...wrongBrand, hard_constraints: { brand: 'Otherbrand' } } },
      { strict_empty: true }, { low_quality_nonempty_detected: true },
      { search_decision: { decision_locked: true, final_decision: 'strict_empty' } },
      { contraindicated_product_filtered_count: 1 }, { fallback_attempted: true },
      { search_quality_contract: { ...contract, query_class: 'ambiguous_or_non_shopping' } },
    ]) {
      value = apply(apply(primary([], metadata)), { finalPass: true });
      assert.equal((await run()).shopify_catalog_results, undefined);
      assert.deepEqual(calls.splice(0), ['base']);
    }
  }
});
