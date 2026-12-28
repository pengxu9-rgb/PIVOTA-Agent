'use strict';

// Real host normalization and the real serve log, with an in-memory provider.
const test = require('node:test');
const assert = require('node:assert/strict');

const agent = 'agent_0123456789abcdef';
const domain = 'fixture-seller.example.com';
const variant = n => ({
  id: 'gid://shopify/ProductVariant/' + n, title: 'Private option',
  seller: { domain }, url: 'https://' + domain + '/products/item-' + n,
  price: { currency: 'USD', amount: 2199 }, availability: { available: true },
});
const product = (n, extra = {}) => ({
  id: 'gid://shopify/p/product-' + n, title: 'Private product', variants: [variant(n)], ...extra,
});
const zero = {
  dropped_products: 0, invalid_product_ids: 0, duplicate_product_ids: 0, missing_variants: 0,
  variant_limit: 0, variant_validation: 0, dropped_variants: 0, variant_pagination: 0,
  variant_count_mismatch: 0, partial_evidence: 0,
};

async function run(products, expected, route = 'mcp') {
  const { createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  const { createGlobalCatalogServe, globalCatalogServeSurface } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { incompleteCatalog } = await import('../mcp-server/src/catalogOptionProof.js');
  const client = createHostShopifyCatalogClient({
    env: {}, profileUrl: 'https://agent.example.com/profile',
    fetchImpl: async () => new Response(JSON.stringify({ result: { structuredContent: {
      ucp: { status: 'success' }, products, pagination: { has_next_page: true, next_cursor: 'private-cursor' },
      incomplete_causes: { dropped_products: 'private-spoof' },
    } } })),
  });
  let normalized;
  const lines = [];
  const hosted = route === 'hosted';
  const dialect = hosted ? 'mcp' : route;
  const serve = createGlobalCatalogServe({
    env: hosted ? { SHOPIFY_GLOBAL_CATALOG_HOSTED_AGENT_IDS: agent, MCP_CATALOG_OAUTH_TESTERS_ONLY: '1' }
      : { SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: agent },
    search: async args => { normalized = await client.search(args); return normalized; },
    log: { info: fields => lines.push(fields), warn: fields => lines.push(fields) },
  });
  const view = globalCatalogServeSurface({ callTool: async () => ({ status: 'success', products: [] }) }, {
    dialect, serve, invokeContext: () => hosted ? { auth_mode: 'mcp_oauth', hostedAgentId: () => agent }
      : { auth_mode: 'api_key', agent_id: agent },
  });
  const query = 'ceramic canary mug';
  const answer = await view.callTool('search_catalog', dialect === 'mcp' ? { query } : { catalog: { query } });
  assert.equal(lines.length, 1);
  const [line] = lines;
  assert.equal(line.event, 'shopify_global_catalog_serve');
  const incomplete = Object.keys(expected).length > 0;
  assert.equal(line.incomplete_responses, Number(incomplete));
  assert.equal(normalized[incompleteCatalog], incomplete ? true : undefined);
  assert.deepEqual(line.incomplete_causes, { ...zero, ...expected });
  assert.doesNotMatch(JSON.stringify(lines), /canary|private|fixture-seller|2199|987654321|gid:|shclid|https:/i);
  for (const data of [normalized, answer]) {
    assert.doesNotMatch(JSON.stringify(data), /incomplete_causes|incomplete_responses|dropped_variants|partial_evidence/);
  }
  return { answer, flags: normalized.map(p => Boolean(p[incompleteCatalog])) };
}

test('complete and unknown sibling counts are clean, including paginated product searches', async () => {
  const complete = product(1, { variant_count: 1, variants_page_info: { has_next_page: false, has_previous_page: false },
    incomplete_causes: { variant_pagination: 'private-spoof' } });
  const { flags, answer } = await run([complete, product(2)], {});
  assert.deepEqual(flags, [false, false]);
  assert.equal(answer.shopify_catalog_results.length, 2);
  // Duplicate siblings affect option selection, but never triggered the response-level flag.
  await run([product(1, { variants: [variant(1), variant(1)] })], {});
  await run([], {});
});

test('variant pages, reported count mismatches and partial evidence can overlap on one product', async () => {
  const { flags } = await run([
    product(1, { variants_page_info: { has_next_page: true, next_cursor: 'private-cursor' }, variant_count: 987654321 }),
    product(2, { variants_page_info: { next_cursor: 'private-cursor' } }),
    product(3, { snapshot_id: 'private-snapshot', variants: [{ ...variant(3), snapshot_id: 'other' }] }),
    product(4, { variants_page_info: { has_previous_page: true, previous_cursor: 'private-cursor' } }),
    product(5),
  ], { variant_pagination: 3, variant_count_mismatch: 1, partial_evidence: 4 }, 'ucp');
  assert.deepEqual(flags, [true, true, true, true, false]);
});

test('count actual discarded variants separately from product rows failing raw validation', async () => {
  const { flags, answer } = await run([
    product(1, { variants: [variant(1), null, { id: 'private-invalid' }] }),
    product(2, { variants: [{ ...variant(2), price: { currency: 'private-money', amount: 2199 } }] }),
  ], { variant_validation: 2, dropped_variants: 2, partial_evidence: 1 });
  assert.deepEqual(flags, [true, true]);
  assert.equal(answer.shopify_catalog_results.length, 2);
  await run([product(3, { variants: Array.from({ length: 101 }, (_, i) => variant(i + 1)) })],
    { variant_limit: 1, partial_evidence: 1 });
});

test('a discarded duplicate still marks the surviving product and missing rows explain response loss', async () => {
  const { flags } = await run([
    product(1), product(1, { variants: null }), product(2, { variants: [] }), { id: 'private-invalid' },
  ], { duplicate_product_ids: 1, missing_variants: 2, dropped_products: 3, invalid_product_ids: 1 });
  assert.deepEqual(flags, [true]);
});

test('hosted telemetry counts sibling uncertainty even for an otherwise usable listing', async () => {
  const { answer, flags } = await run([product(1, { variant_count: 2 })],
    { variant_count_mismatch: 1, partial_evidence: 1 }, 'hosted');
  assert.deepEqual(flags, [true]);
  assert.equal(answer.shopify_catalog_results.length, 1);
  assert.equal(answer.shopify_catalog_results[0].matched_shopify_variant_id, undefined);
});

test('oversized invalid responses saturate fixed counters and cannot contaminate another search', async () => {
  await Promise.all([
    run(Array(5010).fill({ id: 'private-invalid', incomplete_causes: { private: true } }),
      { dropped_products: 5000, invalid_product_ids: 5000 }),
    run([product(1)], {}),
  ]);
});
