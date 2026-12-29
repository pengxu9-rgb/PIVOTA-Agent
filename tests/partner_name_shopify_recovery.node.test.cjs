'use strict';

// Exercise the real name producer, quota, supplier projection, matching,
// merchant policy and outer answer wrappers. All I/O is simulated.
const test = require('node:test');
const assert = require('node:assert/strict');
const { searchCatalogByName } = require('../src/services/catalogNameSearch');

const id = 'agent_0123456789abcdef';
const enrolled = {
  NAME_SEARCH_PRIMARY_AGENT_IDS: id,
  NAME_SEARCH_SHOPIFY_RECOVERY_AGENT_IDS: id,
  SHOPIFY_GLOBAL_CATALOG_SERVE_AGENT_IDS: id,
  SHOPIFY_GLOBAL_CATALOG_BESIDE_FAILED_SEARCH: '1',
  SHOPIFY_GLOBAL_CATALOG_SHARED_BUDGET_ENABLED: '1',
};
const code = (value, extra) => Object.assign(new Error('private db detail'), { code: value, ...extra });
const offer = () => ({
  id: 'gid://shopify/Product/23', title: 'Yoga Mat', variant_count: 1,
  variants: [{
    id: 'gid://shopify/ProductVariant/34?shcgid=cat-1&shclid=clk-34', title: 'Default Title',
    url: 'https://seller.example/products/yoga-mat?variant=34&shcgid=cat-1&shclid=clk-34',
    seller: { domain: 'seller.example' }, availability: { available: true }, price: { amount: 1200, currency: 'USD' },
  }],
});

async function run(options = {}) {
  const { partnerNameSearchSurface } = await import('../mcp-server/src/partnerNameSearchSurface.js');
  const { partnerSearchAnswerSurface } = await import('../mcp-server/src/partnerSearchAnswer.js');
  const { partnerSlimToolSurface } = await import('../mcp-server/src/partnerSlimToolSurface.js');
  const { createGlobalCatalogServe } = await import('../mcp-server/src/globalCatalogServeDoor.js');
  const { createHostShopifyCatalogClient } = await import('../mcp-server/src/hostShopifyCatalogClient.js');
  const ctx = { auth_mode: 'api_key', agent_id: id, introspect_auth_source: 'api_keys', ...options.context };
  const env = { ...enrolled, ...options.env };
  const args = { query: 'yoga mat', market: 'US', ...options.input };
  const calls = { primary: 0, db: 0, quota: 0, sent: [], policy: 0 };
  const state = { env, args, ctx };
  const client = createHostShopifyCatalogClient({
    env: {}, profileUrl: 'https://agent.example/.well-known/ucp-agent',
    async fetchImpl(url, init) {
      calls.sent.push(JSON.parse(init.body).params.arguments.catalog);
      options.afterSend?.(state);
      const data = { ucp: { status: 'success' }, products: options.products ?? [offer()], ...options.data };
      return Response.json({ result: { structuredContent: data } }, { status: options.status ?? 200 });
    },
  });
  const serve = createGlobalCatalogServe({
    env, search: request => client.search(request), deadlineMs: options.deadline,
    queryWithheld: () => !!state.withheld,
    sharedBudget: {
      async reserve() { calls.quota++; await options.reserve?.(state); return options.quota !== false; },
      isOpen: () => !!options.breaker,
      recordFailure() {}, recordSuccess() {},
    },
  });
  const inner = { tools: [], async callTool() { calls.primary++; return { status: 'success', products: [] }; } };
  const mount = { env, isSynthetic: () => !!ctx.synthetic, invokeContext: () => ctx };
  const wrapped = partnerNameSearchSurface(inner, {
    ...mount,
    nameRecovery: {
      serve, dialect: options.dialect ?? 'mcp', queryWithheld: () => !!state.withheld,
      async queryWithBudget(_sql, [domains]) {
        calls.policy++;
        options.admit?.(state);
        return options.admission ?? { rows: domains.map((_, i) => ({ n: i + 1, allowed: true })) };
      },
    },
    async searchByName(params, deps) {
      if (options.replay) return options.replay;
      state.original = await searchCatalogByName(params, {
        ...deps, env,
        async queryWithBudget() {
          calls.db++;
          if (calls.db === 1 && options.first) return options.first;
          if (options.empty) return { rows: [] };
          throw options.error ?? code('42P18');
        },
      });
      options.afterRead?.(state);
      return state.original;
    },
  });
  const surface = partnerSearchAnswerSurface(partnerSlimToolSurface(wrapped, mount), { env });
  const page = await surface.callTool('search_catalog', args);
  return { page, calls, original: state.original };
}

function veto({ page, calls }) {
  assert.equal(page.shopify_catalog_results, undefined);
  assert.equal(calls.sent.length, 0);
}
function failed({ page, calls }) {
  assert.equal(page.success, false);
  assert.equal(page.empty_reason, 'upstream_degraded');
  assert.equal(page.shopify_catalog_results, undefined);
  assert.equal(calls.primary, 0);
  assert.ok(calls.sent.length <= 1);
}
function recovered({ page, calls }, reason) {
  assert.equal(page.success, true);
  assert.equal(page.empty_reason, undefined);
  assert.deepEqual(page.products, []);
  assert.equal(page.metadata.partial, true);
  assert.equal(page.metadata.primary_recall_degraded, true);
  assert.equal(page.metadata.degraded_reason, reason);
  assert.equal(calls.primary, 0);
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.quota, 1);
  assert.equal(calls.policy, 1);
  assert.doesNotMatch(JSON.stringify(page), /42P18|private db detail|DB_BUDGET_QUERY_TIMEOUT/);
  const [item] = page.shopify_catalog_results;
  assert.equal(item.source, 'shopify_global_catalog');
  assert.equal(item.price_is_informational, true);
  assert.equal(item.transaction_ready, undefined);
  assert.equal(item.catalog_variants[0].product_url, offer().variants[0].url);
  assert.equal(item.catalog_variants[0].shopify_variant_id, offer().variants[0].id);
  return item;
}

test('only a proven name DB failure can return a partial, attributed Shopify suggestion', async () => {
  const result = await run();
  assert.equal(recovered(result, 'db_error').title, 'Yoga Mat');
  assert.equal(result.calls.db, 1);
  assert.equal(result.calls.sent[0].query, 'yoga mat');
  assert.deepEqual(result.calls.sent[0].context, { address_country: 'US', currency: 'USD' });
  veto(await run({ replay: result.original }));
  veto(await run({ replay: structuredClone(result.original) }));
  veto(await run({ afterRead: ({ original }) => { original.metadata.rows_withheld = true; } }));
  veto(await run({ afterRead: ({ original }) => { original.metadata.route_health = { upstream_status: 401 }; } }));
});

test('CENTELLIAN24 seed timeout after 40 ordinary name misses can recover the exact product', async t => {
  const old = process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED;
  process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = '1';
  t.after(() => {
    if (old === undefined) delete process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED;
    else process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED = old;
  });
  const query = 'CENTELLIAN24 Madeca Cream Power Boosting Formula AD 50ml';
  const rows = Array.from({ length: 40 }, (_, i) => ({ title: 'Madeca Cream ' + i, product_key: 'item-' + i }));
  const options = {
    input: { query }, first: { rows }, error: code('DB_BUDGET_QUERY_TIMEOUT', { budget_ms: 1500, waited_ms: 1502 }),
    products: [{ ...offer(), title: query }],
  };
  const result = await run(options);
  assert.equal(recovered(result, 'db_timeout').title, query);
  assert.equal(result.calls.db, 2);
  assert.equal(result.original.metadata.name_search.excluded_count, 40);
  failed(await run({ ...options, products: [{ ...offer(), title: query.replace('50ml', '30ml') }] }));
  rows.push({ title: query, product_key: 'matched' });
  const partial = await run(options);
  veto(partial);
  assert.equal(partial.page.products[0].title, query);
  assert.equal(partial.page.metadata.partial, true);
});

test('withholding, contradictory reads or suppressed rows cannot count as ordinary nonmatches', async () => {
  for (const extra of [
    { serving_eligible: false }, { suppressed_at: 'before' }, { in_stock: false }, { availability: 'out_of_stock' },
    { product_payload: { commerce_facts_v1: { buyable: false } } },
    { product_payload: { commerce_verification: { price_trusted: false } } },
  ]) veto(await run({ first: { rows: [{ title: 'Shower gel', ...extra }] } }));
  for (const extra of [{ statusCode: 403 }, { rows_withheld: true }, { error_code: 'CATALOG_BUSY' }]) {
    veto(await run({ first: { rows: [], ...extra } }));
  }
});

test('no supplier retry on success, empty reads, permission issues, pool or ambiguous failures', async () => {
  veto(await run({ empty: true }));
  for (const value of ['42501', '28P01', '57014', 'DB_BUDGET_ACQUIRE_TIMEOUT', 'CATALOG_BUSY', 'CATALOG_ACCESS_DENIED']) {
    veto(await run({ error: code(value) }));
  }
  for (const error of [code('42P18', { status: 401 }), code('42P18', { detail: { code: 'CATALOG_ACCESS_DENIED' } }),
    code('DB_BUDGET_QUERY_TIMEOUT', { cause: { status: 403 } }), { code: '42P18' }]) veto(await run({ error }));
});

test('enrollment requires direct authenticated partner MCP and every grant', async () => {
  for (const key of Object.keys(enrolled)) veto(await run({ env: { [key]: '' } }));
  for (const context of [{ auth_mode: 'mcp_oauth' }, { synthetic: true }, { auth_replayed: true },
    { ambiguous_credentials: true }, { dual_credentials: true }, { auth_degraded: true },
    { introspect_auth_source: 'configured_service_key' }]) veto(await run({ context }));
  veto(await run({ dialect: 'ucp' }));
  for (const key of ['RECALL_SERVE_AGENT_IDS', 'MCP_FEDERATED_DISCOVERY_AGENT_IDS',
    'SHOPIFY_GLOBAL_CATALOG_REPLACES_OWN_AGENT_IDS']) veto(await run({ env: { [key]: id } }));
});

test('first page, explicit market, no filters, redactions, private fields or exclusions', async () => {
  for (const input of [{ market: undefined }, { market: 'XX' }, { currency: 'USD' }, { price_min: 0 },
    { in_stock_only: false }, { page: 2 }, { brand: 'A' }, { merchant_id: 'one' }, { query: 'yoga mat without latex' },
    { query: 'retinol-free night cream' }, { query: 'yoga mat guest@example.org' }, { query: 'yoga mat 联系方式：赵' },
    { query: 'yoga mat +1 123-456-7890' }, { query: 'yoga mat' + 'x'.repeat(205) }]) veto(await run({ input }));
});

test('changes after the primary, quota, supplier or admission read cannot authorize publication', async () => {
  for (const phase of ['afterRead', 'reserve', 'afterSend', 'admit']) {
    for (const change of [
      ({ env }) => { delete env.NAME_SEARCH_SHOPIFY_RECOVERY_AGENT_IDS; },
      ({ ctx }) => { ctx.agent_id = 'agent_aaaaaaaa'; },
      ({ ctx }) => { ctx.auth_replayed = true; },
      ({ args }) => { args.price_max = 4; },
      state => { state.withheld = true; },
    ]) {
      const result = await run({ [phase]: change });
      failed(result);
      if (phase === 'afterRead' || phase === 'reserve') veto(result);
    }
  }
});

test('quota rejection, timeout, breaker and malformed or refused policy reads retain the failure', async () => {
  for (const options of [{ quota: false }, { breaker: true },
    { deadline: 10, reserve: () => new Promise(resolve => setTimeout(resolve, 30)) }]) {
    const result = await run(options);
    veto(result);
    failed(result);
  }
  for (const admission of [{ rows: [] }, { rows: [{ n: 1, allowed: false }] },
    { rows: [{ n: 1, allowed: true }], statusCode: 403 }]) failed(await run({ admission }));
  for (const status of [401, 403, 429, 503]) failed(await run({ status }));
});

test('reject a conflicting title, unavailable or held offer, mismatched variant and partial supplier reads', async () => {
  for (const change of [
    p => { p.title = 'Yoga Mat Carry Strap'; }, p => { p.serving_eligible = false; },
    p => { p.variant_count = 2; }, p => { p.variants[0].market = 'JP'; },
    p => { p.variants[0].availability.available = false; }, p => { p.variants[0].price.amount = 0; },
    p => { p.variants[0].price.currency = 'JPY'; }, p => { p.variants[0].price.price_trusted = false; },
    p => { p.variants[0].seller.status = 'withheld'; }, p => { p.variants[0].seller.domain = 'other.example'; },
    p => { p.variants[0].url = 'https://seller.example/products/yoga-mat?variant=1'; },
  ]) {
    const p = offer();
    change(p);
    failed(await run({ products: [p] }));
  }
  for (const data of [{ partial: true }, { messages: { type: 'error' } }, { error_code: 'CATALOG_ACCESS_DENIED' }]) {
    failed(await run({ data }));
  }
});

test('a separate unavailable offer cannot hide a clean match, conflicting duplicate options still block', async () => {
  const other = offer();
  other.title = 'Shampoo';
  other.id = 'gid://shopify/Product/1';
  other.variants[0].availability.available = false;
  other.variants[0].id = 'gid://shopify/ProductVariant/1';
  other.variants[0].url = 'https://seller.example/products/shampoo?variant=1';
  for (const query of ['Yoga Mat', '瑜伽垫', 'ヨガマット', '요가 매트']) {
    const products = [other, { ...offer(), title: query }];
    const result = await run({ input: { query }, products });
    assert.equal(recovered(result, 'db_error').title, query);
    assert.equal(result.page.shopify_catalog_results.length, 1);
    assert.equal(result.calls.sent[0].query, query);
  }
  failed(await run({ products: [offer(), offer()] }));
});

test('nested holds remain binding and labeled personal fields stay local', async () => {
  for (const hold of [{ offers: [{ serving_eligible: false }] }, { commerce_facts_v1: { variants: [{ buyable: false }] } }]) {
    veto(await run({ first: { rows: [{ title: 'Shampoo', product_payload: hold }] } }));
    failed(await run({ products: [{ ...offer(), ...hold }] }));
    const p = offer();
    Object.assign(p.variants[0], hold);
    failed(await run({ products: [p] }));
  }
  for (const field of ['Shipping Contact', 'recipient name', 'billing name', 'cardholder', 'contact details']) {
    veto(await run({ input: { query: 'yoga mat ' + field + ' Jane Doe' } }));
  }
});
