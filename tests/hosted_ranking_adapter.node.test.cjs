'use strict';
// Controller regression through the real adapter and hosted search. All supplier and buyer data are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
let createHostShopifyCatalogClient, createGlobalCatalogServe, globalCatalogServeSurface;
test.before(async () => {
  ({ createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js'));
  ({ createGlobalCatalogServe, globalCatalogServeSurface } = await import('../mcp-server/src/globalCatalogServeDoor.js'));
});

const agent = 'agent_0123456789abcdef';
const query = 'blue silicone swim cap';
const color = label => ({ name: 'Color', label });
const colors = (...labels) => ({ options: [{ name: 'Color', values: labels.map(label => ({ label })) }] });
const blue = { title: 'Blue', options: [color('Blue')] };

async function inspect(variantFields, productFields, enabled = true) {
  const env = {
    SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: enabled ? '1' : '0',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: agent,
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent,
    MCP_CATALOG_TESTERS_JSON: '[["fixture",1,2,true]]',
    MCP_CATALOG_OAUTH_TESTERS_ONLY: '1',
  };
  const auth = { auth_mode: 'mcp_oauth', hostedAgentId: () => agent, activeCatalogTesterId: () => agent };
  const variant = {
    id: 'gid://shopify/ProductVariant/123456', title: 'Default Title',
    url: 'https://store.example/products/cap?variant=123456', seller: { domain: 'store.example' },
    price: { amount: 1900, currency: 'USD' }, availability: { available: true }, ...variantFields,
  };
  const product = {
    id: 'gid://shopify/Product/8001', title: query, variant_count: 1, variants: [variant], ...productFields,
  };
  const shopify = createHostShopifyCatalogClient({
    env: {}, profileUrl: 'https://agent.example/.well-known/ucp-agent',
    fetchImpl: async () => ({
      status: 200,
      json: async () => ({ result: { structuredContent: { ucp: { status: 'success' }, products: [product] } } }),
    }),
  });
  const serve = createGlobalCatalogServe({ env, search: args => shopify.search(args) });
  const primary = { tools: [], callTool: () => ({ success: true, status: 'success', products: [] }) };
  const view = globalCatalogServeSurface(primary, { serve, invokeContext: () => auth });
  const response = await view.callTool('search_catalog', { query, market: 'US', page: 1 });
  assert.equal(response.shopify_catalog_results?.length, 1, 'the listing should remain visible');
  return response.shopify_catalog_note ?? '';
}

const suggestion = /Inspect shopify_catalog_results row 1 first/;
test('matching parent and variant may lead', async () => {
  assert.match(await inspect(blue, colors('Blue')), suggestion);
});
test('the ranking switch is independent of Korean guidance', async () => {
  assert.doesNotMatch(await inspect(blue, colors('Blue'), false), suggestion);
});
for (const [description, variant, product] of [
  ['visible red variant', { options: [color('Red')] }, {}],
  ['default variant under a red-only parent', {}, colors('Red')],
  ['blue variant under a red-only parent', blue, colors('Red')],
  ['parent includes an unobserved option', blue, colors('Red', 'Blue')],
  ['red value behind a blue label', { options: [{ ...color('Blue'), value: 'Red' }] }, {}],
  ['red selected option', { selected_options: [{ name: 'Color', value: 'Red' }] }, {}],
  ['red nested option', { variant_attributes: { selected_options: [{ name: 'Color', value: 'Red' }] } }, {}],
  ['available with zero units', { availability: { available: true, available_quantity: 0 } }, {}],
  ['variant explicitly out of stock', { in_stock: false }, {}],
  ['product explicitly out of stock', {}, { in_stock: false }],
]) {
  test('withhold guidance for ' + description, async () => {
    assert.doesNotMatch(await inspect(variant, product), suggestion);
  });
}
