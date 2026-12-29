'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { rankFixture } = require('./_support/hostedRankScope.cjs');

let createHostShopifyCatalogClient, createGlobalCatalogServe, globalCatalogServeSurface;
before(async () => {
  ({ createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js'));
  ({ createGlobalCatalogServe, globalCatalogServeSurface } = await import('../mcp-server/src/globalCatalogServeDoor.js'));
});

// Exercise normalization, then the real search handler. The only provider is a fixture.
const agent = 'agent_0123456789abcdef';
const query = 'blue silicone swim cap';
const color = label => ({ name: 'Color', label });
const colors = (...labels) => ({ options: [{ name: 'Color', values: labels.map(label => ({ label })) }] });
const blue = { title: 'Blue', options: [color('Blue')] };

async function inspect(variantFields, productFields, enabled = true, transaction = false) {
  const env = {
    SHOPIFY_GLOBAL_CATALOG_HOSTED_RANK: enabled ? '1' : '0',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_STORE_READ: transaction ? '1' : '0',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_TRANSACTION: transaction ? '1' : '0',
    SHOPIFY_GLOBAL_CATALOG_HOSTED_ACCURACY_AGENT_ID: agent,
    SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent,
    ...rankFixture(),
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
  const serve = createGlobalCatalogServe({
    env, search: args => shopify.search(args),
    getHostedReader: () => ({
      topK: 3, liveBudgetMs: 600,
      read(cards) {
        const checked = new Date().toISOString();
        return cards.map(c => ({
          ...c, price: 18, price_source: 'merchant_live', price_as_of: checked,
          live_read: {
            status: 'verified', market: 'US', currency: 'USD', checked_at: checked,
            variant_id: c.source_variant_id, variant_in_stock: true,
          },
        }));
      },
    }),
  });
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
test('disabled ranking keeps the listing without a suggestion', async () => {
  assert.doesNotMatch(await inspect(blue, colors('Blue'), false), suggestion);
});
for (const [description, variant, product] of [
  ['unknown sibling coverage', blue, { variant_count: undefined }],
  ['discarded source hold', { transaction_ready: false }, {}],
  ['hidden color on the variant', { color: 'Red' }, {}],
  ['malformed parent option', blue, { options: [{ name: 'Color', values: [null] }] }],
  ['hidden product selection', blue, { selected_options: [{ name: 'Color', value: 'Red' }] }],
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

// The seller confirms price and stock for the ID. That cannot prove the requested color
// or remove an explicit suppression on the source card.
for (const transaction of [false, true]) {
  const mode = transaction ? 'store comparison' : 'ordinary ranking';
  const hint = /Inspect shopify_catalog_results row 1|Store-checked in-stock options|Matching words only in/;
  test(mode + ' keeps a supported control', async () => {
    const note = await inspect({}, {}, true, transaction);
    assert.match(note, transaction ? /Store-checked in-stock options/ : /Inspect shopify_catalog_results row 1 first/);
  });
  for (const [reason, variant, product] of [
    ['unknown sibling count', {}, { variant_count: undefined }],
    ['hidden red variant', { color: 'Red' }, {}],
    ['suppressed product', {}, { commerce_suppressed: true }],
    ['non-buyable variant', { buyable: false }, {}],
    ['unprojected option list', { listed_options: { options: ['Red'] } }, {}],
    ['undeclared axis', { options: [color('Blue'), { name: 'Size', label: 'Blue' }] }, colors('Blue')],
    ['visible red option', { options: [{ name: 'Color', label: 'Red' }] }, {}],
    ['duplicate axes after normalization', { options: [color('Blue'), { name: 'color', label: 'Blue' }] }, {}],
    ['supplier hold', { non_merch_terminal_hold_v1: true }, {}],
    ['unavailable product', {}, { source_unavailable_v1: true }],
    ['conflicting model', { model: 'Red' }, {}],
    ['zero stock', { availability: { available: true, available_quantity: 0 } }, {}],
  ]) {
    test(mode + ' abstains for ' + reason, async () => {
      assert.doesNotMatch(await inspect(variant, product, true, transaction), hint);
    });
  }
}
