'use strict';
// Links as buyers paste them, through the parser alone and through the real tools. Local synthetic input, no network.
const assert = require('node:assert/strict');
const test = require('node:test');
const { pastedProductLink, linkMessage } = require('../src/services/pastedProductLink');
const { createAgentPurchaseCreateClient } = require('../src/services/agentPurchaseCreateClient');
const { createAgentPurchaseReadClient } = require('../src/services/agentPurchaseReadClient');
const { createAgenpasLinkMinter } = require('../src/agenpas/link');

const PDP = 'https://shop.example/products/glow-serum';
const PAGE = 'https://shop.example/boots/tall-boot.html';
const ok = (raw, opts) => {
  const { ok: good, ...rest } = pastedProductLink(raw, opts);
  assert.equal(good, true, raw + ' ' + JSON.stringify(rest));
  return rest;
};
const refused = (raw, opts) => {
  const out = pastedProductLink(raw, opts);
  assert.equal(out.ok, false, raw);
  assert.deepEqual(Object.keys(out), ['ok', 'reason'], 'a refused link is never echoed');
  assert.ok(linkMessage(out.reason), out.reason);
  return out.reason;
};

test('the shapes a buyer pastes all name the same Shopify product', () => {
  for (const [raw, variant_id, moved] of [
    [PDP, null, false], [PDP + '?', null, false], [PDP + '#', null, false],
    [PDP + '?variant=41234567890123', '41234567890123', false],
    [PDP + '?variant=111&variant=111#variant=111', '111', false],
    [PDP + '?utm_source=chat.example&utm_medium=referral&gclid=a_b-c&_pos=1&_sid=9f&_ss=r', null, false],
    [PDP + '?utm_content=%7Bcreative%7D&srsltid=Af:x~y&gad_source=1&gbraid=0A&hsa_acc=12', null, false],
    [PDP + '?country=US&currency=USD&variant=7', '7', false],
    [PDP + '#reviews', null, false], [PDP + '#:~:text=Glow%20serum', null, false],
    ['https://shop.example/collections/face/products/glow-serum', null, true],
    ['https://shop.example/en-us/products/Glow-Serum/?variant=7&fbclid=x', '7', true],
    ['https://shop.example/en-us/collections/face/products/glow-serum', null, true],
    ['https://shop.example/en/products/glow-serum', null, true],
    ['https://shop.example/us/products/glow-serum', null, true],
    ['HTTPS://Shop.Example/products/glow-serum', null, false],
  ]) assert.deepEqual(ok(raw), { host: 'shop.example', product_url: PDP, variant_id, moved }, raw);
  assert.equal(ok('https://www.shop.example/products/x').host, 'www.shop.example');
  // Without a prefix the path is kept as given: other platforms use this route and their paths are literal.
  for (const path of ['/products/Glow', '/products/glow/']) assert.equal(ok('https://shop.example' + path).product_url, 'https://shop.example' + path);
});

test('any other storefront page keeps its literal path and loses only tracking', () => {
  for (const url of [PAGE, 'https://shop.example/Seed-Tray/', 'https://shop.example/product-page/seed-tray', 'https://shop.example/p/111']) {
    assert.deepEqual(ok(url + '?utm_source=x&mc_cid=1&_ga=2.1#description'), { host: 'shop.example', product_url: url, variant_id: null, moved: false });
  }
  // `variant` is a Shopify field. Elsewhere it is known only when it repeats the ID beside it.
  assert.equal(refused(PAGE + '?variant=7'), 'link_unknown_parameter');
  assert.equal(ok(PAGE + '?variant=SKU-7', { variantId: 'SKU-7' }).variant_id, 'SKU-7');
  // Shopify's own tracking names may mean something else on another platform.
  assert.equal(refused(PAGE + '?ref=red'), 'link_unknown_parameter');
});

test('a field that may choose an item is never dropped, and look-alikes are not tracking', () => {
  for (const suffix of ['?cid=ABC123', '?color=blue', '?sku=9', '?size=M&utm_source=x', '?UTM_SOURCE=x', '?utm_=x', '?%67clid=x',
    '?variant', '?variant=', '?variant=Sku-1', '?variant=0111', '?variant=111;variant=112', '?%76ariant=1', '?selling_plan=7',
    '?view=quick', '#color=blue', '#/26-size-s', '#blue', '#cart', '#reviews&size=M', '?country', '?token=private']) {
    assert.match(refused(PDP + suffix), /^link_(unknown_parameter|market_conflict)$/, suffix);
    assert.match(refused(PAGE + suffix), /^link_unknown_parameter$/, suffix);
  }
});

test('two different options, or two different markets, are a conflict and never a choice', () => {
  assert.equal(refused(PDP + '?variant=1&variant=2'), 'link_variant_conflict');
  assert.equal(refused(PDP + '?variant=1#variant=2'), 'link_variant_conflict');
  for (const variantId of ['2', 'SKU-1', null]) assert.equal(refused(PDP + '?variant=1', { variantId }), 'link_variant_conflict');
  assert.equal(ok(PDP + '?variant=1', { variantId: '1' }).variant_id, '1');
  for (const url of ['/en-ca/products/x', '/ca/products/x', '/uk/products/x', '/en-gb/collections/a/products/x', '/pt-br/products/x',
    '/products/x?country=CA', '/products/x?currency=EUR', '/products/x?country=us']) {
    assert.equal(refused('https://shop.example' + url), 'link_market_conflict', url);
  }
  assert.equal(ok('https://shop.example/en-ca/products/x?country=CA&currency=CAD', { market: 'CA' }).product_url, 'https://shop.example/products/x');
  assert.equal(refused('https://shop.example/en-us/products/x', { market: 'CA' }), 'link_market_conflict');
  for (const market of ['GB', 'us', '', null, 7, 'constructor']) assert.equal(refused(PDP + '?currency=USD', { market }), 'link_market_conflict');
});

test('a dropped prefix is a Shopify rule, so it never carries another platform\'s SKU', () => {
  for (const path of ['/collections/a/products/x', '/en-us/products/x', '/en/products/x']) {
    assert.equal(refused('https://shop.example' + path, { variantId: 'SKU-1' }), 'link_unsupported_path');
    assert.equal(ok('https://shop.example' + path, { variantId: '7' }).moved, true);
  }
});

test('only one product page on a plain https host', () => {
  for (const url of ['', 'shop.example/products/x', 'http://shop.example/products/x', 'https://u@shop.example/products/x', 'https://shop.example:444/products/x',
    'https://127.0.0.1/products/x', 'https://localhost/products/x', 'https://www.www.shop.example/products/x', PDP + ' ', ' ' + PDP, PDP + '\n', PDP + 'é',
    PDP + '?utm_source=' + 'x'.repeat(2048), null, undefined, 7, {}, [PDP]]) assert.equal(refused(url), 'link_invalid_url', String(url).slice(0, 60));
  for (const path of ['', '/', '/cart/111:1', '/checkouts/x', '/products/', '/products/a/b', '/products/a/../b', '/products/%67low', '/products\\glow',
    '/collections/x', '/search', '/session/products/x', '/collections/profile/products/x', '/products/user', '/products/checkout-now', '/en-us-x/products/a']) {
    assert.equal(refused('https://shop.example' + path), 'link_unsupported_path', path);
  }
});

// ── through the tools ────────────────────────────────────────────────────────────────────────────────────────────

const flags = {
  ORCHESTRATED_PURCHASE_TOOL_ENABLED: '1', AGENT_PURCHASE_ORDER_READ_ENABLED: '1', AGENT_PURCHASE_LINK_ENABLED: '1', AGENPAS_ENABLED: '1',
  AGENPAS_CONSENT_ENABLED: '1', AGENPAS_RAILS: 'a2a', AGENPAS_PUBLIC_BASE_URL: 'https://buyer.example',
  AGENPAS_LINK_SECRET: 'local-pasted-link-test-secret-1234567890', AGENPAS_INTERNAL_READ_KEY: 'r'.repeat(32), AGENPAS_INTERNAL_CONSENT_KEY: 'w'.repeat(32),
  AGENPAS_HOSTED_HOSTS: 'pay.example', AGENPAS_LEGAL_HOSTS: 'legal.example', AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '1', AGENPAZ_PRODUCT_READ_ENABLED: '1',
};
const session = { user_ref: 'user_a', acp_session_id: 'session_a', agent_id: 'partner_a' };
const partnerAuth = { 'X-API-Key': 'fixture', 'X-Agent-User-JWT': 'test-buyer' };
const hostedAuth = { 'X-API-Key': 'test', 'X-Pivota-Purchase-OAuth': 'test' };
const consent = { consent_mode: 'hosted', consent_required: true, consent_version: 'terms-1' };
const variant = (variant_id, minor, over) => ({ variant_id, variant_title: 'Shade ' + variant_id, options: [{ name: 'Shade', value: variant_id }],
  unit_price_minor: minor, currency: 'USD', available: true, ...over });
const base = { merchant_domain: 'shop.example', quantity: 1, market_country: 'US' };

async function fixture(t, overrides = {}) {
  const env = { ...flags, ...overrides }, old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => { for (const k of Object.keys(env)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } });
  const m = await import('../mcp-server/src/commerceToolSurface.js');
  const state = { hosted: false, calls: [], reply: null };
  const createClient = createAgentPurchaseCreateClient({
    gatewayIdentity: { getToken: async () => 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.c2ln' },
    authHeaders: () => (state.hosted ? hostedAuth : partnerAuth), baseUrl: 'https://backend.example', logger: { warn() {}, info() {} },
    fetchImpl: async (url, request) => {
      state.calls.push(JSON.parse(request.body));
      return { status: state.reply[0], text: async () => JSON.stringify(state.reply[1]) };
    },
  });
  const never = async () => { throw new Error('no catalog, no direct store read'); };
  const surface = m.createCommerceToolSurface({ execute: never }, { cache: false, orchestratedPurchase: {
    createClient, readClient: createAgentPurchaseReadClient({ authHeaders: () => partnerAuth, baseUrl: 'https://backend.example', fetchImpl: never }),
    agenpasLink: createAgenpasLinkMinter(), doorReader: { readVariant: never } } });
  const call = (name, args) => surface.callTool(name, args, { ...session, hosted_purchase: state.hosted });
  const error = async (name, args) => {
    try { await call(name, args); } catch (e) { return JSON.parse(m.toToolError(e).content[0].text).error; }
    return assert.fail('expected refusal: ' + JSON.stringify(args));
  };
  return { state, surface, call, error, m };
}

const READ = 'read_storefront_product';
const NOT_CHECKED = { can_start_purchase: false, checkout_readiness: 'not_checked', payment_readiness: 'not_checked' };
const item = over => ({ merchant_domain: 'shop.example', product_url: PDP, market: 'US', currency: 'USD', source: 'shopify', available: true,
  product_name: 'Glow Serum', variant_id: '7', observed_price_minor: 1234, ...over });
const listing = over => ({ merchant_domain: 'shop.example', product_url: PDP, market: 'US', currency: 'USD', source: 'shopify',
  product_name: 'Glow Serum', variants: [variant('7', 1234), variant('8', 1500, { available: false })], ...over });

test('a pasted link is read at the product address, with the variant the link states', async t => {
  const { state, call } = await fixture(t);
  state.reply = [200, { product_read: item() }];
  const out = await call(READ, { product_url: 'https://shop.example/en-us/collections/face/products/glow-serum/?variant=7&utm_source=chat.example#reviews' });
  assert.deepEqual(out, { readable: true, ...NOT_CHECKED, product: item() });
  assert.deepEqual(state.calls, [{ purpose: 'product_read', item_source: 'cart_link', ...base, product_url: PDP, variant_id: '7' }]);
  // Shopify's address has no trailing slash, and prepare takes the address literally.
  state.reply = [200, { product_read: item({ product_url: PDP + '/' }) }];
  assert.equal((await call(READ, { product_url: PDP + '/' })).product.product_url, PDP);
});

test('an unusable link is answered with its own reason, before any store or backend request', async t => {
  const { state, call, error } = await fixture(t);
  for (const [product_url, reason, variant_id] of [
    [PAGE + '?cid=ABC123', 'link_unknown_parameter'], ['https://shop.example/en-ca/products/x', 'link_market_conflict'],
    [PDP + '?variant=7', 'link_variant_conflict', '8'], ['https://shop.example/cart', 'link_unsupported_path'], ['http://shop.example/products/x', 'link_invalid_url'],
  ]) {
    const args = { product_url, ...(variant_id ? { variant_id } : {}) };
    assert.deepEqual(await call(READ, args), { readable: false, ...NOT_CHECKED, reason, message: linkMessage(reason) });
    for (const hosted of [false, true]) {
      state.hosted = hosted;
      const refusal = await error('prepare_purchase', { ...base, ...args });
      assert.equal(refusal.code, 'INVALID_ARGUMENTS');
      assert.ok(refusal.message.includes(linkMessage(reason)), refusal.message);
      assert.ok(!refusal.message.includes('ABC123'));
    }
    state.hosted = false;
  }
  assert.deepEqual(state.calls, []);
});

test('a read without an ID returns every option and picks none', async t => {
  const { state, call } = await fixture(t);
  state.reply = [200, { product_options: listing() }];
  const { message, ...out } = await call(READ, { product_url: PDP + '?utm_source=x' });
  assert.deepEqual(out, { readable: false, status: 'selection_required', ...NOT_CHECKED, ...listing() });
  assert.match(message, /ask the buyer/);
  assert.equal(out.product, undefined);
  assert.ok(!Object.hasOwn(state.calls[0], 'variant_id'));
  const dated = listing({ source: 'structured_page', product_url: PAGE, observation_age_seconds: 60,
    variants: [variant('BOOT-7', 9900), variant('BOOT-8', 9900)] });
  state.reply = [200, { product_options: dated }];
  const cached = await call(READ, { product_url: PAGE });
  assert.equal(cached.cached_observation, true);
  assert.equal(cached.observation_age_seconds, 60);
  assert.match(cached.notice, /prepare_purchase/);
});

test('an options answer is all or nothing, and never answers a read that named an item', async t => {
  const { state, call } = await fixture(t);
  const bad = [
    { product_url: PDP + 'x' }, { merchant_domain: 'other.example' }, { market: 'CA' }, { currency: 'CAD' }, { source: 'guess' }, { product_name: '<b>' },
    { extra: 1 }, { observation_age_seconds: 60 }, { source: 'structured_page', observation_age_seconds: 3601 }, { variants: undefined }, { variants: {} },
    { variants: [] }, { variants: [variant('7', 1234)] }, { variants: [variant('7', 1), variant('7', 2)] },
    { variants: Array.from({ length: 51 }, (_, i) => variant(String(i + 1), 100)) },
    ...[{ variant_id: 'SKU-1' }, { variant_id: 8 }, { unit_price_minor: 0 }, { unit_price_minor: 1.5 }, { currency: 'CAD' }, { available: 1 },
      { options: [{ name: 'Shade' }] }, { options: null }, { variant_title: '' }, { variant_title: 'a\nb' }, { selected: true },
    ].map(over => ({ variants: [variant('7', 1234), variant('8', 1500, over)] })),
  ];
  for (const over of bad) {
    state.reply = [200, { product_options: listing(over) }];
    await assert.rejects(call(READ, { product_url: PDP }), { code: 'MERCHANT_UNAVAILABLE' }, JSON.stringify(over));
  }
  for (const body of [{ product_options: listing(), product_read: item() }, { product_options: [] }, { product_options: listing(), promotion: {} }]) {
    state.reply = [200, body];
    await assert.rejects(call(READ, { product_url: PDP }), { code: 'MERCHANT_UNAVAILABLE' });
  }
  state.reply = [200, { product_options: listing() }];
  for (const args of [{ product_url: PDP, variant_id: '7' }, { product_url: PDP + '?variant=7' }]) {
    await assert.rejects(call(READ, args), { code: 'MERCHANT_UNAVAILABLE' });
  }
});

test('a SKU the store sells under its own ID comes back with the ID that prepare takes', async t => {
  const { state, call } = await fixture(t);
  const mapped = item({ product_url: PAGE, source: 'structured_page', variant_id: '15', requested_variant_id: 'BOOT-7' });
  state.reply = [200, { product_read: mapped }];
  assert.deepEqual((await call(READ, { product_url: PAGE, variant_id: 'BOOT-7' })).product, mapped);
  state.reply = [200, { product_read: { ...mapped, observation_age_seconds: 9 } }];
  assert.equal((await call(READ, { product_url: PAGE, variant_id: 'BOOT-7' })).product.variant_id, '15');
  for (const [over, args] of [[{ requested_variant_id: 'other' }], [{ variant_id: 'BOOT-7' }], [{ variant_id: 'BOOT-8' }], [{ source: 'ucp' }], [{}, { product_url: PAGE }]]) {
    state.reply = [200, { product_read: { ...mapped, ...over } }];
    await assert.rejects(call(READ, args || { product_url: PAGE, variant_id: 'BOOT-7' }), { code: 'MERCHANT_UNAVAILABLE' }, JSON.stringify(over));
  }
});

test('an address with its prefix dropped is trusted only for a store proven to be Shopify', async t => {
  const { state, call, error } = await fixture(t);
  const product_url = 'https://shop.example/en-us/products/glow-serum';
  state.reply = [200, { product_read: item({ source: 'structured_page', variant_id: 'SKU-1' }) }];
  assert.equal((await call(READ, { product_url })).reason, 'link_unsupported_path');
  const page = { storefront_page: true, ...base, market: 'US', currency: 'USD', product_name: 'Glow',
    variants: [{ ...variant('SKU-1', 1234), variant_title: null, options: [] }] };
  delete page.market_country;
  state.reply = [200, { execution_rail: 'a2a', options: page }];
  assert.equal((await call('prepare_purchase', { product_url: PDP + '?utm_source=x' })).status, 'selection_required');
  assert.equal((await error('prepare_purchase', { product_url })).code, 'MERCHANT_UNAVAILABLE');
});

test('signed-in hosted agents and API-key partners both list options, then prepare the one the buyer picks', async t => {
  const { state, call, error, m } = await fixture(t);
  const { prepareTool } = await import('../mcp-server/src/purchaseLink.js');
  const options = { ...base, market: 'US', currency: 'USD', product_name: 'Glow Serum', variants: listing().variants };
  delete options.market_country;
  for (const hosted of [false, true]) {
    state.hosted = hosted; state.calls.length = 0;
    const link = PDP + '?utm_source=chat.example';
    state.reply = [200, { execution_rail: 'a2a', options }];
    const listed = await call('prepare_purchase', { ...base, product_url: link });
    assert.deepEqual(listed, { status: 'selection_required', product_url: PDP, ...options });
    assert.deepEqual(state.calls[0], { ...base, item_source: 'cart_link', product_url: PDP });
    // No consent or selection exists until an exact variant is prepared.
    assert.ok(!listed.selection && !listed.consent_version);

    const selection = { merchant_domain: 'shop.example', market: 'US', currency: 'USD', unit_price_minor: 1234, quantity: 1, product_key: 'p', variant_key: 'v',
      variant_id: '7', product_name: 'Glow Serum', variant_title: 'Shade 7', item_source: 'cart_link' };
    state.reply = [200, { execution_rail: 'a2a', selection, ...(hosted ? consent : {}) }];
    for (const args of [{ product_url: listed.product_url, variant_id: '7' }, { product_url: link + '&variant=7' }]) {
      const chosen = await call('prepare_purchase', { ...base, ...args });
      assert.equal(chosen.selection.variant_id, '7');
      assert.equal(chosen.consent_version, hosted ? 'terms-1' : undefined);
      assert.deepEqual(state.calls.at(-1), { ...base, item_source: 'cart_link', product_url: PDP, variant_id: '7' });
    }
    // The backend's own selection still has to be the variant that was asked for.
    assert.equal((await error('prepare_purchase', { ...base, product_url: PDP, variant_id: '8' })).code, 'MERCHANT_UNAVAILABLE');
    const before = state.calls.length;
    assert.equal((await error('prepare_purchase', { ...base, product_url: PDP, quantity: 2 })).code, 'INVALID_ARGUMENTS');
    assert.equal((await error('prepare_purchase', { ...base, product_url: PDP, market_country: 'GB' })).code, 'MARKET_NOT_SUPPORTED');
    assert.equal(state.calls.length, before);
  }
  assert.equal((await error('prepare_purchase', { ...base, product_url: PDP, market_country: 'CA' })).code, 'MARKET_NOT_SUPPORTED', 'hosted stays US only');
  assert.deepEqual(prepareTool(process.env, true).inputSchema.required, ['merchant_domain', 'product_url', 'quantity', 'market_country']);
  assert.ok(m);
});

test('start never takes a variant from the link, only the approved one beside it', async t => {
  const { state, call, error } = await fixture(t);
  const start = { ...base, idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1234, expected_currency: 'USD', customer_email: 'buyer@example.test',
    consent_version: 'terms-1', shipping_address: { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' } };
  delete start.market_country;
  state.reply = [202, { purchase_id: 'ap_' + '1'.repeat(24), rail: 'a2a', rail_state: 'opened' }];
  for (const hosted of [false, true]) {
    state.hosted = hosted; state.calls.length = 0;
    for (const args of [{ product_url: PDP + '?variant=7' }, { product_url: PDP + '?variant=7', variant_id: '8' }, { product_url: PAGE + '?cid=1', variant_id: '7' },
      { product_url: 'https://shop.example/en-ca/products/glow-serum', variant_id: '7' }]) {
      assert.equal((await error('start_purchase', { ...start, ...args })).code, 'INVALID_ARGUMENTS', JSON.stringify(args));
    }
    assert.deepEqual(state.calls, []);
  }
  state.hosted = false;
  // The read of the opened purchase is not under test. The create that was sent is.
  await call('start_purchase', { ...start, product_url: 'https://shop.example/en-us/products/glow-serum?utm_source=x&variant=7', variant_id: '7' }).catch(() => {});
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].product_url, PDP);
  assert.equal(state.calls[0].variant_id, '7');
  assert.equal(state.calls[0].idempotency_key.length > 0, true);
});

test('with the storefront gateway off, the link lane reads exactly what it always did', async t => {
  const { state, call, error, surface } = await fixture(t, { AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED: '0' });
  assert.ok(!surface.tools.some(tool => tool.name === READ));
  const tool = surface.tools.find(x => x.name === 'prepare_purchase');
  assert.ok(tool.inputSchema.required.includes('variant_id'));
  for (const args of [{ product_url: PDP }, { product_url: PDP + '?variant=7' }, { product_url: PDP + '?_pos=1', variant_id: '7' },
    { product_url: PDP + '#reviews', variant_id: '7' }, { product_url: PAGE, variant_id: '7' }]) {
    const refusal = await error('prepare_purchase', { ...base, ...args });
    assert.equal(refusal.code, 'INVALID_ARGUMENTS');
    assert.ok(!/link after|own page/.test(refusal.message));
  }
  assert.deepEqual(state.calls, []);
  state.reply = [200, { execution_rail: 'a2a', selection: { merchant_domain: 'shop.example', market: 'US', currency: 'USD', unit_price_minor: 1, quantity: 1,
    product_key: 'p', variant_key: 'v', variant_id: '7', product_name: 'Glow', variant_title: null, item_source: 'cart_link' } }];
  const raw = 'https://shop.example/en-us/collections/a/products/Glow/';
  await call('prepare_purchase', { ...base, product_url: raw + '?utm_source=x', variant_id: '7' });
  assert.equal(state.calls[0].product_url, raw);
});
