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
const priced = { price: 12, currency: 'USD', availability: 'in_stock' };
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
    env, search: request => client.search(request), deadlineMs: options.deadline, log: options.log,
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
    ...mount, log: options.log,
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
  const rows = Array.from({ length: 40 }, (_, i) => ({ ...priced, title: 'Madeca Cream ' + i, product_key: 'item-' + i }));
  const options = {
    input: { query }, first: { rows }, error: code('DB_BUDGET_QUERY_TIMEOUT', { budget_ms: 1500, waited_ms: 1502 }),
    products: [{ ...offer(), title: query }],
  };
  const result = await run(options);
  assert.equal(recovered(result, 'db_timeout').title, query);
  assert.equal(result.calls.db, 2);
  assert.equal(result.original.metadata.name_search.excluded_count, 40);
  failed(await run({ ...options, products: [{ ...offer(), title: query.replace('50ml', '30ml') }] }));
  rows.push({ ...priced, title: query, product_key: 'matched' });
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
  ]) veto(await run({ first: { rows: [{ ...priced, title: 'Shower gel', ...extra }] } }));
  for (const extra of [{ statusCode: 403 }, { rows_withheld: true }, { error_code: 'CATALOG_BUSY' }]) {
    veto(await run({ first: { rows: [], ...extra } }));
  }
});

test('only clean inventory and seller evidence permits recovery after a second reader fails', async () => {
  const first = product_payload => ({ rows: [{
    ...priced, title: 'Shower gel', product_key: 'other', inventory_quantity: 1, product_payload,
  }] });
  const clean = {
    available: true, quantity_available: 1, catalog_available: true, inventory: { stockQuantity: 2 },
    seller: { withdrawn: false }, suppression_flags: { exclude_from_recall: false }, errors: [],
  };
  recovered(await run({ first: first(clean) }), 'db_error');
  for (const change of [
    { currentlyNotInStock: true }, { quantity_available: 0 }, { stockQuantity: 0 }, { catalog_available: false },
    { inventory: { quantity_available: 0 } }, { commerce_facts_v1: { stockQuantity: 0 } },
    { seller: { status: 'withheld' } }, { seller: { withdrawn: true } },
    { suppression_flags: { exclude_from_recall: true } }, { errors: [{ status: 403 }] },
    { seed_data: { derived: { recall: { suppression_flags: { exclude_from_recall: true } } } } },
    { metadata: { errors: [{ status: 403 }] } }, { availability: 'out_of_stock' },
    { variants: [{ inventory: { stock_quantity: -1 } }] }, { catalog_variants: [{ availableQuantity: 0 }] },
    { commerceFactsV1: { available_quantity: 0 } }, { offer: { quantity: 0 } },
    { inventory: { availability_status: 'sold_out' } }, { quantityAvailable: true }, { stockQuantity: '1' },
    { sellers: [{ withdrawn_at: 'before' }] }, { suppression_flags: 'unreadable' },
    { seller: { errors: { status: 403 } } }, { seller: { available: true, withdrawn: true } },
    { live_read: { variant_in_stock: false } }, { suppressionFlags: { excludeFromRecall: true } },
    { seller: { withdrawnAt: 'before' } }, { catalogAvailable: false },
    { offers: Array.from({ length: 33 }, () => ({ available: true })) },
  ]) {
    const result = await run({ first: first({ ...clean, ...change }) });
    assert.equal(result.calls.db, 2);
    assert.equal(result.calls.quota, 0, JSON.stringify(change));
    veto(result);
    failed(result);
  }
});

test('reject contradictory stock, seller, market and price evidence on both sides of recovery', async () => {
  const miss = { ...priced, title: 'Shower gel', product_key: 'other', inventory_quantity: 1 };
  const clean = {
    market_country: 'US', is_in_stock: true, is_on_backorder: false,
    pricing: { current: { currency: 'USD', amount: 1200, price_trusted: true } },
  };
  const product = patch => {
    const p = offer();
    Object.assign(p.variants[0], patch);
    return p;
  };
  recovered(await run({ first: { rows: [{ ...miss, product_payload: clean }] }, products: [product(clean)] }), 'db_error');
  for (const patch of [
    { is_on_backorder: true }, { isOnBackorder: true }, { is_in_stock: false }, { isInStock: false },
    { market_country: 'JP' }, { marketCountry: 'JP' }, { price_currency: 'SGD' },
    { variant: { available: false } }, { seller: { domain: 'seller.example', catalog_track: 'citation' } },
    { pricing: { current: { amount: 12, price_trusted: false } } }, { offer_price: { currency: 'SGD' } },
    { inventory: { onBackorder: true } }, { inventory: { is_in_stock: null } },
    ...[{ price_trusted: false }, { seller: { withdrawn: true } }, { currency: 'SGD' },
      { inventory_quantity: 0 }, { market_country: 'JP' }].flatMap(state => [
      { price: { amount: 1200, currency: 'USD', current: state } },
      { price: { amount: 1200, currency: 'USD', sale: state } },
    ]),
  ]) {
    const prior = await run({ first: { rows: [{ ...miss, product_payload: patch }] } });
    assert.equal(prior.calls.db, 2);
    assert.equal(prior.calls.quota, 0, JSON.stringify(patch));
    veto(prior);
    const reply = await run({ products: [product(patch)] });
    assert.equal(reply.calls.sent.length, 1);
    failed(reply);
  }
  veto(await run({ first: { rows: [], market_country: 'JP' } }));
  failed(await run({ data: { currency: 'SGD' } }));
  failed(await run({ admission: { rows: [{ n: 1, allowed: true, market_country: 'JP' }] } }));
});

test('option completeness, explicit confirmation and all money carriers bind both reads', async () => {
  const prior = product_payload => ({ rows: [{ ...priced, product_key: 'prior', title: 'Shower Gel', product_payload }] });
  const product = patch => {
    const p = offer();
    Object.assign(p.variants[0], patch);
    return p;
  };
  const clean = {
    requested_option_confirmed: true, variants_incomplete: false, offers_incomplete: false,
    catalog_list_price: { amount_minor: 1200, currency: 'USD' },
    pricing: { min: { price_trusted: true, amount: '12.00', currency: 'USD' } },
  };
  recovered(await run({ first: prior(clean), products: [product(clean)] }), 'db_error');
  for (const patch of [
    { variants_incomplete: true }, { offers_incomplete: true }, { requested_option_confirmed: false },
    { variantsIncomplete: true }, { offersIncomplete: true }, { requestedOptionConfirmed: null },
    { has_more_offers: true }, { hasMoreVariants: true }, { offers_complete: false },
    { variants: [{}], variant_count: 2 }, { offers: [{}], offerCount: 0 },
    { variants: [{ requestedOptionConfirmed: false }] }, { external_seed: { snapshot: { price_trusted: false } } },
    { catalog_list_price: { price_trusted: false } }, { catalogListPrice: { amountMinor: 0 } },
    { price: { amount: 1200, currency: 'USD', min: { price_trusted: false } } },
    { price: { amount: 1200, currency: 'USD', min: { currency: 'SGD' } } },
    { pricing: { current: { amount: 0, currency: 'USD' } } }, { offerPrice: { min: false } },
    { seller: { domain: 'seller.example', offer_catalog_track: 'citation' } },
    ...['amount', 'value', 'price_amount', 'priceAmount', 'current_price', 'currentPrice',
      'sale_price', 'salePrice', 'min_price', 'minPrice', 'amount_minor', 'amountMinor']
      .map(key => ({ pricing: { min: { [key]: '0', currency: 'USD' } } })),
  ]) {
    const first = await run({ first: prior(patch) });
    assert.equal(first.calls.quota, 0, JSON.stringify(patch));
    veto(first);
    const second = await run({ products: [product(patch)] });
    assert.equal(second.calls.sent.length, 1);
    failed(second);
  }
});

test('conflicting option, hold or serving aliases stop both supplier dispatch and projection', async () => {
  const prior = product_payload => ({ rows: [{ ...priced, product_key: 'prior', title: 'Shower Gel', product_payload }] });
  const reply = patch => {
    const product = offer();
    Object.assign(product.variants[0], patch);
    return { products: [product] };
  };
  const clean = { servingMarket: 'US', servingCurrency: 'USD', onBackOrder: false,
    offersCount: 0, variants_count: 0, routeHealth: { servingEligible: true } };
  recovered(await run({ first: prior(clean), ...reply(clean) }), 'db_error');
  for (const hold of [
    { variants_count: 1 }, { offersCount: 1 }, { variantsCount: '0' }, { offers_count: null },
    { offers: [{ available: true }], offer_count: 1, offers_count: 2 },
    { variants: [{ available: true }], variantCount: 1, variantsCount: 2 },
    { catalogVariants: [{ available: true }], catalog_variants_count: 0 },
    { onBackOrder: true }, { inventory: { is_on_back_order: true } }, { seller: { is_withdrawn: true } },
    { isWithdrawn: true }, { currentOwnOfferStatus: 'WITHHELD' }, { buyerMarket: 'JP' },
    { servingMarket: 'US', serving_market: 'JP' }, { serving_currency: 'JPY', servingCurrency: 'USD' },
    { productPayload: { externalSeedSuppressionFlags: { excludeFromRecall: true } } },
    { routeHealth: { servingEligible: false } }, { routeHealth: { upstreamStatus: 404 } },
    { liveRead: { variantInStock: false } }, { offer: { transactionReadinessBlockerV1: true } },
  ]) {
    const first = await run({ first: prior(hold) });
    assert.equal(first.calls.db, 2);
    assert.equal(first.calls.quota, 0, JSON.stringify(hold));
    veto(first);
    const second = await run(reply(hold));
    assert.equal(second.calls.sent.length, 1);
    failed(second);
  }
});

test('only an ordinary title miss can authorize retry after the seed reader fails', async () => {
  const miss = { ...priced, title: 'Shower gel', product_key: 'unrelated', inventory_quantity: 1 };
  for (const change of [
    { title: 'Yoga Mat Accessory' }, { title: '' }, { price: undefined }, { price: 0 }, { price: 'bad' },
    { currency: 'SGD' }, { currency: undefined }, { availability: null, inventory_quantity: null },
  ]) {
    const result = await run({ first: { rows: [miss, { ...miss, ...change }] } });
    assert.equal(result.calls.db, 2);
    assert.equal(result.calls.quota, 0);
    veto(result);
  }
});

test('errors and holds remain binding on the read envelope, supplier and admission', async () => {
  const errors = [{ status: 403 }];
  veto(await run({ first: { rows: [], errors } }));
  veto(await run({ first: { rows: [], route_health: { upstream_status: 403 } } }));
  veto(await run({ first: { rows: [{ ...priced, title: 'Gel' }, { ...priced, title: 'Soap', seller: { withdrawn: true } }] } }));
  failed(await run({ data: { errors } }));
  failed(await run({ products: [{ ...offer(), seller: { withdrawn: true } }] }));
  failed(await run({ admission: { rows: [{ n: 1, allowed: true, errors }] } }));
  failed(await run({ admission: { rows: [{ n: 1, allowed: true }], errors } }));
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
    veto(await run({ first: { rows: [{ ...priced, title: 'Shampoo', product_payload: hold }] } }));
    failed(await run({ products: [{ ...offer(), ...hold }] }));
    const p = offer();
    Object.assign(p.variants[0], hold);
    failed(await run({ products: [p] }));
  }
  for (const field of ['Shipping Contact', 'recipient name', 'billing name', 'cardholder', 'contact details']) {
    veto(await run({ input: { query: 'yoga mat ' + field + ' Jane Doe' } }));
  }
});

test('direct recovery cannot use evidence from another variant or an advertised minimum', async () => {
  for (const patch of [{ priceVariantId: '17' }, { option_variant_id: '32' }, { stock_variant_id: '23' },
    { inventory: { variantId: '88' } }, { price_source: 'parent_min_price' },
    { price: { amount: 100, currency: 'USD', variant_id: '8' } }]) {
    const p = offer();
    Object.assign(p.variants[0], patch);
    failed(await run({ products: [p] }));
    const first = { rows: [{ ...priced, title: 'Toothpaste', product_key: 'other', inventory_quantity: 2,
      product_payload: { selected_variant_id: '34', ...patch } }] };
    veto(await run({ first }));
  }
});

test('direct privacy refusal precedes the primary SQL, policy and supplier budgets', async () => {
  const contacts = ['contact on booking', 'booked under', 'name on reservation', 'reservation under',
    'pickup person', 'card owner', 'billing person', 'passenger one', 'name on ticket',
    'collector', '乗客名', '搭乗客名', '승객명', '탑승객명', '투숙객명', 'pass holder', 'voucher holder',
    'name printed on ticket', 'name on airline ticket', 'booking made under', 'name associated with reservation',
    'booking holder', 'ticket holder', 'reservation holder', 'passenger details', 'name for pickup',
    'person picking up', 'name on order', 'ticket issued to']
    .map(label => ({ query: 'socks, ' + label + ': zed example' }));
  const instructions = [
    'booking holder is zed example', 'ticket holder is zed example', 'reservation holder is zed example',
    'booking holder - zed example', 'ticket holder=zed example', 'ticket holder, zed example',
    'this ticket belongs to zed example', 'hotel booked in the name of zed example',
    'order placed in the name of zed example', 'order holder: zed example', 'booked for zed example',
    'name on the order: zed example', 'recipient of goods: zed example', 'travelling under the name zed example',
    'boarding pass in the name of zed example', 'ticket in the name of zed example', 'pick up by zed example',
    'to be picked up by zed example', 'pick-up by zed example', 'collecting on behalf of zed example',
    'signed for by zed example', 'delivery accepted by zed example', 'delivered by zed example',
    'addressed to zed example', 'guest of record: zed example', 'child passenger: zed example', '乘客姓名：zed example',
    '预订人：zed example', '取件人：zed example', '予約者名：zed example', '搭乗者氏名：zed example', '受取人：zed example',
    '예약자명: zed example', '탑승자명: zed example', '수령인: zed example',
  ].map(field => ({ query: 'socks, ' + field }));
  const logs = [];
  const log = { info(...args) { logs.push(args); }, warn(...args) { logs.push(args); } };
  const ambiguous = [
    'socks for zed example', 'ticket holder zed example', 'ticket holder for zed example',
    'socks for tavi relmont', 'shirt, tavi relmont', '行李箱 for tavi relmont',
    '行李箱 李明', '24寸行李箱李明', '李明行李箱', '28英寸行李箱 张小明',
  ].map(query => ({ query }));
  for (const input of [...contacts, ...instructions, ...ambiguous, { query: 'yoga mat Alex Smith' }, { query: '瑜伽垫 张小明' },
    { query: 'マット 山田太郎' }, { query: '매트 김민수' }, { query: 'suitcase UA1234' },
    { query: 'suitcase PNR K5GP1T' }, { query: 'case buyer@example.com' },
    { query: 'socks +1 212 555 1234' }, { pickup: 'JFK_T4' }, { passenger_count: 1 }]) {
    const { calls, page } = await run({ input, log });
    assert.equal(calls.db + calls.policy + calls.primary + calls.quota + calls.sent.length, 0);
    assert.deepEqual(page.products, []);
    assert.doesNotMatch(JSON.stringify(page), /zed example|tavi relmont|李明|张小明/i);
  }
  assert.deepEqual(logs, []);
});

test('ordinary product titles with a role or holder still reach authorized recovery', async () => {
  for (const query of [
    'cotton socks', 'credit card holder', 'ticket holder', 'boarding pass holder', 'leather ticket holder',
    'custom name necklace', 'passenger side mirror', 'pickup truck floor mats', 'name tag holder',
    'business card holder',
    '行李箱', '24寸行李箱', '28英寸行李箱', 'ticket holder for car dashboard', '24吋行李箱',
  ]) {
    const { calls } = await run({ input: { query } });
    assert.equal(calls.quota, 1, query);
    assert.equal(calls.sent.length, 1, query);
    assert.equal(calls.sent[0].query, query);
  }
});

test('fullwidth measurement digits recover only the same size, without changing the request', async () => {
  for (const query of ['２０寸行李箱', '２４英寸行李箱', '２８吋行李箱', '行李箱 ２８英寸']) {
    const title = query.normalize('NFKC');
    const result = await run({ input: { query }, products: [{ ...offer(), title }],
      afterRead: ({ args }) => assert.equal(args.query, query) });
    assert.equal(result.calls.db, 1);
    assert.equal(result.calls.sent[0]?.query, title, query);
    assert.equal(recovered(result, 'db_error').title, title);
  }
  const input = { query: '２０寸行李箱' };
  recovered(await run({ input, products: [{ ...offer(), title: input.query }] }), 'db_error');
  failed(await run({ input, products: [{ ...offer(), title: '24寸行李箱' }] }));
  veto(await run({ input, quota: false }));
  veto(await run({ input, afterRead: ({ args }) => { args.query = '20寸行李箱'; } }));
  veto(await run({ input, reserve: ({ args }) => { args.query = '２４寸行李箱'; } }));
});

test('changing a size separator must never expose a recipient to primary or recovery', async () => {
  for (const sep of [',', '、', ' / ', '／', '·', '：', '. ', ' ', '\n', '-', '']) {
    for (const name of ['tavi relmont', 'Tavi Relmont']) {
      const query = ['行李箱', name, '24寸'].join(sep);
      const result = await run({ input: { query } });
      veto(result);
      assert.equal(result.calls.db + result.calls.quota + result.calls.policy, 0);
    }
  }
});

test('measurement width cannot authorize other transformations, private or scoped recovery', async () => {
  for (const query of ['２０寸行李箱 李明', '２０寸行李箱, tavi relmont, 24寸', '２０寸行李箱, collector: zed example', '２０寸行李箱 user@example.org',
    '２０寸行李箱 ４１５５５５０１４３', '２０寸行李箱 PNR: QWERTY']) {
    const result = await run({ input: { query } });
    veto(result);
    assert.equal(result.calls.db + result.calls.quota + result.calls.policy, 0);
  }
  for (const query of ['２０寸行李箱 under $200', '２０寸行李箱 ３００元以内', '２０寸行李箱  ', '２０寸行李箱，红色',
    '②０寸行李箱', '２０寸行李箱 Ａ', '２０寸行李箱 ２件', '２０寸行李箱\u200b']) {
    const result = await run({ input: { query } });
    veto(result);
    assert.equal(result.calls.quota + result.calls.policy, 0, query);
  }
  veto(await run({ input: { query: '２０寸行李箱', price_max: 200 } }));
});

test('measurements do not erase an explicit price restriction or bypass recovery scope', async () => {
  for (const query of ['24寸行李箱 300元以内', '28英寸行李箱 under $200', '24-28寸行李箱 $150']) {
    const { calls } = await run({ input: { query } });
    assert.equal(calls.primary, 1);
    assert.equal(calls.db + calls.policy + calls.quota + calls.sent.length, 0);
  }
  const { calls } = await run({ input: { query: 'sunscreen for oily skin' } });
  assert.ok(calls.db + calls.primary > 0);
});

test('recovery checks the raw fallback storefront URL before dropping supplier fields', async () => {
  const page = 'https://seller.example/products/yoga-mat?variant=';
  const read = value => {
    const product = offer();
    Object.assign(product.variants[0], { variant_id: '34', canonical_url: null, pivota_canonical_url: page + value });
    return run({ products: [product] });
  };
  assert.equal(recovered(await read('34'), 'db_error').title, 'Yoga Mat');
  failed(await read('777'));
  veto(await run({ first: { rows: [{ ...priced, title: 'Shower gel', product_key: 'other', inventory_quantity: 2,
    source_variant_id: '34', canonical_url: null, pivota_canonical_url: page + '777' }] } }));
});

test('recovery withholds conflicting store and checkout pins before supplier projection', async () => {
  const page = 'https://seller.example/products/yoga-mat?variant=';
  for (const key of ['onlineStoreUrl', 'online_store_url', 'checkout_url', 'external_url']) {
    const read = pin => {
      const product = offer();
      product.variants[0][key] = page + pin;
      return run({ products: [product] });
    };
    assert.equal(recovered(await read('34'), 'db_error').title, 'Yoga Mat', key);
    failed(await read('777'));
    veto(await run({ first: { rows: [{ ...priced, title: 'Shower gel', product_key: 'other', inventory_quantity: 2,
      source_variant_id: '34', product_url: page + '34', [key]: page + '777' }] } }));
  }
});
