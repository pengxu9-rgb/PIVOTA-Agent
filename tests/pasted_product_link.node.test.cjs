'use strict';
// Links as buyers paste them, through the parser alone and through the real tools. Local synthetic input, no network.
const assert = require('node:assert/strict');
const test = require('node:test');
const { pastedProductLink, linkMessage, atMainHost } = require('../src/services/pastedProductLink');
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
  for (const [raw, variant_id, moved, shopify_only = moved] of [
    [PDP, null, false], [PDP + '?', null, false], [PDP + '#', null, false],
    [PDP + '?variant=41234567890123', '41234567890123', false],
    [PDP + '?variant=111&variant=111#variant=111', '111', false],
    [PDP + '?utm_source=chat.example&utm_medium=referral&gclid=a_b-c&_pos=1&_sid=9f&_ss=r', null, false, true],
    [PDP + '?UTM_SOURCE=x&Gclid=1&utm_' + 'a'.repeat(40) + '=1', null, false],
    [PDP + '?utm_content=%7Bcreative%7D&srsltid=Af:x~y&gad_source=1&gbraid=0A&hsa_acc=12', null, false],
    [PDP + '?country=US&currency=USD&variant=7', '7', false, true],
    [PDP + '#reviews', null, false], [PDP + '#:~:text=Glow%20serum', null, false],
    ['https://shop.example/collections/face/products/glow-serum', null, true],
    ['https://shop.example/en-us/products/Glow-Serum/?variant=7&fbclid=x', '7', true],
    ['https://shop.example/en-us/collections/face/products/glow-serum', null, true],
    ['https://shop.example/en/products/glow-serum', null, true],
    ['https://shop.example/us/products/glow-serum', null, true],
    ['HTTPS://Shop.Example/products/glow-serum', null, false],
  ]) assert.deepEqual(ok(raw), { host: 'shop.example', product_url: PDP, variant_id, moved, shopify_only }, raw);
  assert.equal(ok('https://www.shop.example/products/x').host, 'www.shop.example');
  // Without a prefix the path is kept as given: other platforms use this route and their paths are literal.
  for (const path of ['/products/Glow', '/products/glow/']) assert.equal(ok('https://shop.example' + path).product_url, 'https://shop.example' + path);
});

test('a link that an affiliate network made names the same product, on every platform, and the field that chooses an option still counts', () => {
  const links = ['awc=1234_1700000000_ab12&sv1=affiliate&sv_campaign_id=99', 'cjevent=0123abcd&cjdata=MXxZfDB8WXww', 'ranMID=1&ranEAID=2&ranSiteID=a.B-c_d',
    'sscid=a1k1_abc', 'irclickid=Ab-1&sharedid=x&irpid=12&irgwc=1&afsrc=1', 'sca_ref=123.aBc', 'rfsn=123.abc'];
  for (const fields of links) {
    for (const page of [PDP, PAGE]) assert.deepEqual(ok(`${page}?${fields}`), { host: 'shop.example', product_url: page, variant_id: null, moved: false, shopify_only: false }, fields);
    assert.equal(ok(`${PDP}?variant=7&${fields}`).variant_id, '7', fields);
    assert.equal(refused(`${PDP}?${fields}&size=M`), 'link_unknown_parameter', fields);
  }
  // Names that say too little about themselves can choose an item on some store.
  for (const field of ['pid=1', 'sid=1', 'aid=1', 'subid=1', 'clickid=1', 'sharedid=1', 'pp=0', 'source=aw']) assert.equal(refused(`${PDP}?${field}`), 'link_unknown_parameter', field);
});

// What our own search and offers add to a store's link (`destination_url`).
const OUR_TAGS = 'utm_source=pivota&utm_medium=find_products_multi&utm_campaign=US&pvt_click_id=clk_1&pvt_rk=2&utm_content=clk_1';

test('a store link that we handed out is taken, and an option in it came from a listing, not from the buyer', () => {
  for (const page of [PDP, PAGE]) assert.deepEqual(ok(`${page}?${OUR_TAGS}`), { host: 'shop.example', product_url: page, variant_id: null, moved: false, shopify_only: false });
  // Without its option the page is the same product on Shopify only.
  for (const opts of [{}, { variantId: '7' }, { variantId: '8' }]) {
    assert.deepEqual(ok(`${PDP}?variant=7&${OUR_TAGS}`, opts), { host: 'shop.example', product_url: PDP, variant_id: null, moved: false, shopify_only: true });
  }
  // Our answers blank an option number that looks like a card number.
  assert.deepEqual(ok(`${PDP}?variant=[REDACTED_PAN]&${OUR_TAGS}`), { host: 'shop.example', product_url: PDP, variant_id: null, moved: false, shopify_only: true });
  assert.equal(refused(`${PDP}?variant=[REDACTED_PAN]`), 'link_unknown_parameter');
  assert.equal(refused(`${PDP}?${OUR_TAGS}&size=M`), 'link_unknown_parameter');
  assert.equal(refused(`${PDP}?pvt_click_id=1;variant=8`), 'link_unknown_parameter');
});

test('click attribution cannot erase a merchant UUID or substitute one for a Shopify option', () => {
  const uuid = '22222222-0000-0000-0000-000000000002';
  for (const variantId of [undefined, uuid, '7']) {
    for (const query of ['?variant=' + uuid + '#' + OUR_TAGS, '?' + OUR_TAGS + '&variant=' + uuid,
      '?' + OUR_TAGS + '#variant=' + uuid, '?variant=' + encodeURIComponent(uuid + '&size=L') + '&' + OUR_TAGS]) {
      assert.equal(refused(PDP + query, { variantId }), 'link_unknown_parameter');
    }
  }
  assert.equal(refused(PDP + '?variant=7&' + OUR_TAGS, { variantId: uuid }), 'link_variant_conflict');
});

test('any other storefront page keeps its literal path and loses only tracking', () => {
  for (const url of [PAGE, 'https://shop.example/Seed-Tray/', 'https://shop.example/product-page/seed-tray', 'https://shop.example/p/111']) {
    assert.deepEqual(ok(url + '?utm_source=x&mc_cid=1&_ga=2.1#description'), { host: 'shop.example', product_url: url, variant_id: null, moved: false, shopify_only: false });
  }
  // `variant` is a Shopify field. Elsewhere it is known only when it repeats the ID beside it.
  assert.equal(refused(PAGE + '?variant=7'), 'link_unknown_parameter');
  assert.equal(ok(PAGE + '?variant=SKU-7', { variantId: 'SKU-7' }).variant_id, 'SKU-7');
  // Shopify's own tracking names may mean something else on another platform.
  assert.equal(refused(PAGE + '?ref=red'), 'link_unknown_parameter');
});

test('a field that may choose an item is never dropped, and look-alikes are not tracking', () => {
  for (const suffix of ['?cid=ABC123', '?color=blue', '?sku=9', '?size=M&utm_source=x', '?utm_source=a;color=red', '?gclid=1?variant=8', '?utm_=x', '?%67clid=x',
    '?variant', '?variant=', '?variant=Sku-1', '?variant=0111', '?variant=111;variant=112', '?%76ariant=1', '?selling_plan=7',
    '?view=quick', '#color=blue', '#/26-size-s', '#blue', '#cart', '#reviews&size=M', '?country', '?token=private', '?utm_source=x;', '?_POS=1', '?_pos=1;variant=8']) {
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
  // `/de/` is German or Germany. The buyer's named market settles it, and an unnamed one is never assumed.
  for (const code of ['de', 'fr', 'es', 'it', 'nl', 'pl', 'pt', 'fi', 'no', 'tr', 'th', 'id', 'ro', 'hu']) {
    assert.equal(refused('https://shop.example/' + code + '/products/x'), 'link_market_conflict', code);
    assert.equal(ok('https://shop.example/' + code + '/products/x', { market: 'US' }).product_url, 'https://shop.example/products/x');
  }
  for (const market of ['GB', 'us', '', null, 7, 'constructor']) assert.equal(refused(PDP + '?currency=USD', { market }), 'link_market_conflict');
});

test('a dropped prefix is a Shopify rule, so it never carries another platform\'s SKU', () => {
  for (const path of ['/collections/a/products/x', '/en-us/products/x', '/en/products/x']) {
    assert.equal(refused('https://shop.example' + path, { variantId: 'SKU-1' }), 'link_unsupported_path');
    assert.equal(ok('https://shop.example' + path, { variantId: '7' }).moved, true);
  }
  // The same holds for Shopify's own fields, on a path that other platforms use too.
  for (const field of ['ref=red', '_pos=1', 'country=US', 'currency=USD']) {
    assert.equal(refused(PDP + '?' + field, { variantId: 'SKU-1' }), 'link_unknown_parameter');
    assert.equal(ok(PDP + '?' + field, { variantId: '7' }).shopify_only, true);
  }
  assert.equal(ok(PDP + '?utm_source=x', { variantId: 'SKU-1' }).shopify_only, false);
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
      const [status, body] = typeof state.reply === 'function' ? state.reply(state.calls.at(-1)) : state.reply;
      return { status, text: async () => JSON.stringify(body) };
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
  for (const [product_url, reason, variant_id, namedMarketSettles] of [
    [PAGE + '?cid=ABC123', 'link_unknown_parameter'], ['https://shop.example/en-ca/products/x', 'link_market_conflict'],
    [PDP + '?variant=7', 'link_variant_conflict', '8'], ['https://shop.example/de/products/x', 'link_market_conflict', undefined, true],
    ['https://shop.example/cart', 'link_unsupported_path'], ['http://shop.example/products/x', 'link_invalid_url'],
  ]) {
    const args = { product_url, ...(variant_id ? { variant_id } : {}) };
    assert.deepEqual(await call(READ, args), { readable: false, ...NOT_CHECKED, reason, message: linkMessage(reason) });
    for (const hosted of namedMarketSettles ? [] : [false, true]) {
      state.hosted = hosted;
      const refusal = await error('prepare_purchase', { ...base, ...args });
      assert.equal(refusal.code, 'INVALID_ARGUMENTS');
      assert.ok(refusal.message.includes(linkMessage(reason).slice(0, -1)), refusal.message);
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
      { variant_title: '<b>8</b>' }, { options: [{ name: 'Shade', value: 'see https://evil.example' }] }, { options: [{ name: '<i>', value: '8' }] },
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

test('what only Shopify ignores is dropped only for a store proven to be Shopify', async t => {
  const { state, call, error } = await fixture(t);
  const product_url = 'https://shop.example/en-us/products/glow-serum';
  for (const [source, variant_id, moved, tracked] of [['shopify', '7', true, true], ['ucp', '7', true, true], ['ucp', 'SKU-1', false, false],
    ['structured_page', '7', false, false], ['structured_page', 'SKU-1', false, false]]) {
    state.reply = [200, { product_read: item({ source, variant_id }) }];
    const label = source + ' ' + variant_id;
    assert.equal((await call(READ, { product_url })).reason, moved ? undefined : 'link_unsupported_path', label);
    assert.equal((await call(READ, { product_url: PDP + '?ref=red' })).reason, tracked ? undefined : 'link_unknown_parameter', label);
    assert.equal((await call(READ, { product_url: PDP + '?utm_source=x' })).readable, true, label);
    // The caller's own exact native ID needs no other proof when the address itself was not changed.
    if (variant_id === '7') assert.equal((await call(READ, { product_url: PDP + '?ref=red', variant_id })).readable, true, label);
  }
  const page = { storefront_page: true, ...base, market: 'US', currency: 'USD', product_name: 'Glow',
    variants: [{ ...variant('SKU-1', 1234), variant_title: null, options: [] }] };
  delete page.market_country;
  state.reply = [200, { execution_rail: 'a2a', options: page }];
  assert.equal((await call('prepare_purchase', { product_url: PDP + '?utm_source=x' })).status, 'selection_required');
  for (const url of [product_url, PDP + '?_pos=1']) {
    const refusal = await error('prepare_purchase', { product_url: url });
    assert.equal(refusal.code, 'OPERATION_NOT_ALLOWED');
    assert.equal(refusal.detail.verification_reason, 'product_url_mismatch');
  }
});

const chosen = over => ({ execution_rail: 'a2a', selection: { merchant_domain: 'shop.example', market: 'US', currency: 'USD', unit_price_minor: 1234,
  quantity: 1, product_key: 'p', variant_key: 'v', variant_id: '7', product_name: 'Glow Serum', variant_title: 'Shade 7', item_source: 'cart_link', ...over } });
const refusedByStore = verification_reason => [409, { error: 'row_variant_unverified', ...(verification_reason ? { verification_reason } : {}) }];

test('an exact link with a prefix is asked as sent, and once more at the product address only when that has no answer', async t => {
  const { state, call, error } = await fixture(t);
  const literal = 'https://shop.example/en-us/collections/face/products/glow-serum';
  const prepare = { ...base, product_url: literal + '?utm_source=x', variant_id: '7' };
  const sent = () => state.calls.splice(0).map(c => c.product_url);

  // The indexed lane knows the seller's row at this very address: one request, and the answer adds nothing.
  state.reply = [200, chosen()];
  assert.ok(!Object.hasOwn(await call('prepare_purchase', prepare), 'product_url'));
  assert.deepEqual(sent(), [literal]);

  // The live lane refuses the prefix unseen. The product's own address answers, with Shopify's own list as proof.
  state.reply = c => (c.product_url === literal ? refusedByStore() : [200, chosen({ variants: [variant('7', 1234), variant('8', 1500)] })]);
  const found = await call('prepare_purchase', prepare);
  assert.equal(found.product_url, PDP);
  assert.equal(found.selection.variant_id, '7');
  assert.deepEqual(sent(), [literal, PDP]);

  // The same answer without that proof may be another platform's page at the shorter address.
  state.reply = c => (c.product_url === literal ? refusedByStore() : [200, chosen()]);
  assert.equal((await error('prepare_purchase', prepare)).detail.verification_reason, 'product_url_mismatch');
  assert.deepEqual(sent(), [literal, PDP]);

  // A store that was asked, an outage, a limit and any other refusal are answers. None is asked again elsewhere.
  for (const reply of [refusedByStore('out_of_stock'), refusedByStore('store_timeout'), [409, { error: 'seller_excluded' }], [503, {}], [500, {}],
    [429, { error: 'store_check_rate_limited', retry_after_seconds: 5 }]]) {
    state.reply = reply;
    await error('prepare_purchase', prepare);
    assert.deepEqual(sent(), [literal], JSON.stringify(reply));
  }
  // The address itself, without a prefix, is never asked twice.
  state.reply = refusedByStore();
  await error('prepare_purchase', { ...prepare, product_url: PDP });
  assert.deepEqual(sent(), [PDP]);
  // Another country's folder is kept as sent and never shortened.
  await error('prepare_purchase', { ...prepare, product_url: 'https://shop.example/en-ca/products/glow-serum' });
  assert.deepEqual(sent(), ['https://shop.example/en-ca/products/glow-serum']);
});

const AGAIN = /call prepare_purchase again with the same product_url and quantity 1, but without variant_id \(and without \?variant= in the link\)/;

test('an option the store does not confirm: the answer says how to see what it sells now, and doing so lists it', async t => {
  const { state, call, error } = await fixture(t);
  const prepare = { ...base, product_url: PDP, variant_id: '7' };
  for (const reason of [null, 'variant_mismatch']) {
    state.reply = refusedByStore(reason);
    for (const args of [prepare, { ...base, product_url: PDP + '?variant=7' }]) {
      const refusal = await error('prepare_purchase', args);
      assert.match(refusal.recovery, AGAIN);
      assert.match(refusal.recovery, /^Do not start a purchase/);
      assert.equal(refusal.message, reason ? 'The store could not confirm this exact variant or SKU.'
        : 'The store did not confirm this option. Its number may be outdated.');
      assert.equal(refusal.detail.reason, 'row_variant_unverified');
      assert.equal('ask_without_option' in refusal.detail, false);
    }
  }
  // Any other answer names its own next step, and a call that named no option is never told to name none.
  for (const reason of ['out_of_stock', 'store_timeout', 'product_url_mismatch', 'checkout_disabled']) {
    state.reply = refusedByStore(reason);
    assert.doesNotMatch((await error('prepare_purchase', prepare)).recovery, AGAIN, reason);
  }
  for (const reply of [refusedByStore(), refusedByStore('variant_mismatch')]) {
    state.reply = reply;
    assert.doesNotMatch((await error('prepare_purchase', { ...base, product_url: PDP })).recovery, AGAIN);
  }
  state.reply = [409, { error: 'seller_excluded' }];
  assert.doesNotMatch((await error('prepare_purchase', prepare)).recovery, AGAIN);
});

test('a variant taken from the link needs the same proof when Shopify-only fields were dropped with it', async t => {
  const { state, call, error } = await fixture(t);
  state.reply = [200, chosen()];
  assert.equal((await call('prepare_purchase', { ...base, product_url: PDP + '?variant=7&utm_source=x' })).product_url, PDP);
  for (const link of [PDP + '?variant=7&country=US', 'https://shop.example/en/products/glow-serum?variant=7&gbraid=x']) {
    state.reply = [200, chosen()];
    assert.equal((await error('prepare_purchase', { ...base, product_url: link })).detail.verification_reason, 'product_url_mismatch', link);
    // The backend's key for its live Shopify read is that proof too, with or without a list beside it.
    state.reply = [200, chosen({ product_key: 'shopify_live:v1:abc' })];
    assert.equal((await call('prepare_purchase', { ...base, product_url: link })).product_url, PDP, link);
  }
  state.reply = [200, chosen()];
  assert.equal((await call('prepare_purchase', { ...base, product_url: PDP + '?ref=red', variant_id: '7' })).selection.variant_id, '7');
  state.reply = [200, chosen({ variants: [variant('7', 1234)] })];
  assert.equal((await call('prepare_purchase', { ...base, product_url: PDP + '?variant=7&country=US' })).selection.variant_id, '7');
});

test('a link that prepare took before, with the variant only in the link, is asked and answered as before', async t => {
  const { state, call } = await fixture(t);
  const at = path => 'https://shop.example' + path;
  // Whatever the backend's source: a live Shopify read, the seller's indexed row or a store page.
  for (const product_key of ['shopify_live:v1:abc', 'known-row', 'storefront_live:v1:abc']) {
    for (const [pasted, sent] of [['/products/glow-serum/?variant=7', '/products/glow-serum'], ['/products/Glow-Serum?variant=7', '/products/glow-serum'],
      ['/Products/glow-serum?variant=7&utm_source=x', '/products/glow-serum'], ['/collections/face/products/glow-serum?variant=7', '/products/glow-serum'],
      ['/en-us/products/glow-serum/?variant=7', '/products/glow-serum'], ['/products/glow-serum?ref=a&variant=7&_pos=1', '/products/glow-serum'],
      ['/products/basket-tote?variant=7', '/products/basket-tote'], ['/products/order-of-the-phoenix?variant=7', '/products/order-of-the-phoenix'],
      ['/collections/basket-bags/products/glow-serum?variant=7', '/products/glow-serum']]) {
      state.calls.length = 0;
      state.reply = [200, chosen({ product_key })];
      const out = await call('prepare_purchase', { product_url: at(pasted) });
      assert.deepEqual([out.selection.variant_id, out.product_url], ['7', at(sent)], pasted);
      assert.deepEqual(state.calls, [{ ...base, item_source: 'cart_link', product_url: at(sent), variant_id: '7' }], pasted);
    }
  }
  // Without a variant the same links list the options of a store proven to be Shopify.
  const options = { ...base, market: 'US', currency: 'USD', product_name: 'Glow Serum', variants: listing().variants };
  delete options.market_country;
  state.reply = [200, { execution_rail: 'a2a', options }];
  for (const [pasted, sent] of [['/products/Glow-Serum/', '/products/glow-serum'], ['/en-us/collections/face/products/glow-serum', '/products/glow-serum'],
    ['/products/basket-tote', '/products/basket-tote']]) {
    assert.equal((await call('prepare_purchase', { product_url: at(pasted) })).product_url, at(sent));
    assert.equal(state.calls.at(-1).product_url, at(sent));
  }
});

test('a hosted agent gets the same links with proof of Shopify, and never an address that start refuses', async t => {
  const { state, call, error } = await fixture(t);
  state.hosted = true;
  const at = path => 'https://shop.example' + path;
  const moved = ['/en-us/products/glow-serum?variant=7', '/collections/face/products/glow-serum?variant=7', '/products/glow-serum?ref=red&variant=7'];
  for (const link of moved) {
    for (const product_key of ['known-row', 'storefront_live:v1:abc']) {
      state.reply = [200, { ...chosen({ product_key }), ...consent }];
      assert.equal((await error('prepare_purchase', { ...base, product_url: at(link) })).detail.verification_reason, 'product_url_mismatch', link);
    }
    state.reply = [200, { ...chosen({ product_key: 'shopify_live:v1:abc' }), ...consent }];
    assert.equal((await call('prepare_purchase', { ...base, product_url: at(link) })).product_url, PDP, link);
  }
  // The plain address with its variant says all there is to say. Nothing was dropped, so nothing more is asked.
  state.reply = [200, { ...chosen({ product_key: 'known-row' }), ...consent }];
  for (const link of ['/products/glow-serum?variant=7', '/products/glow-serum/?variant=7&gclid=x']) {
    assert.equal((await call('prepare_purchase', { ...base, product_url: at(link) })).selection.variant_id, '7', link);
  }
  state.calls.length = 0;
  for (const link of ['/products/cart-add', '/products/order-1234', '/products/checkout-now?variant=7', '/products/basket', '/collections/orders/products/glow-serum?variant=7']) {
    const refusal = await error('prepare_purchase', { ...base, product_url: at(link) });
    assert.equal(refusal.code, 'INVALID_ARGUMENTS', link);
    assert.ok(refusal.message.includes(linkMessage('link_unsupported_path').slice(0, -1)), link);
  }
  assert.deepEqual(state.calls, []);
});

test('a product whose name holds a word like basket or order is listed, prepared, read and started', async t => {
  const { state, call } = await fixture(t);
  const options = { ...base, market: 'US', currency: 'USD', product_name: 'Tote', variants: listing().variants };
  delete options.market_country;
  const start = { ...base, idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1234, expected_currency: 'USD', customer_email: 'buyer@example.test',
    consent_version: 'terms-1', variant_id: '7', shipping_address: { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' } };
  delete start.market_country;
  for (const handle of ['basket-tote', 'order-book', 'login-tee', 'order-of-the-phoenix', 'my-account-book']) {
    const url = 'https://shop.example/products/' + handle;
    for (const hosted of [false, true]) {
      state.hosted = hosted;
      state.reply = [200, { execution_rail: 'a2a', options }];
      assert.equal((await call('prepare_purchase', { ...base, product_url: url })).status, 'selection_required', handle);
      state.reply = [200, { ...chosen({ product_key: 'shopify_live:v1:abc' }), ...(hosted ? consent : {}) }];
      const picked = await call('prepare_purchase', { ...base, product_url: 'https://shop.example/collections/basket-bags/products/' + handle, variant_id: '7' });
      assert.equal(picked.selection.variant_id, '7', handle);
    }
    state.hosted = false;
    state.calls.length = 0;
    state.reply = [202, { purchase_id: 'pp_' + 'a'.repeat(32), status: 'created' }];
    await call('start_purchase', { ...start, product_url: url }).catch(() => {});
    assert.equal(state.calls[0]?.product_url, url, handle);
    state.calls.length = 0;
    state.reply = refusedByStore('out_of_stock');
    await call('read_storefront_product', { product_url: url, market_country: 'US' });
    assert.deepEqual([state.calls.length, state.calls[0]?.product_url], [1, url], handle);
  }
});

test('a read refuses a name made only of action words with advice, and nothing is sent', async t => {
  const { state, call } = await fixture(t);
  for (const handle of ['auth-now', 'carts-add', 'graphql-123', 'cart-add', 'order-1234', 'addtocart', 'addto-cart', 'Basket-Tote', 'basket']) {
    const out = await call('read_storefront_product', { product_url: 'https://shop.example/products/' + handle, market_country: 'US' });
    assert.deepEqual([out.readable, out.reason], [false, 'link_unsupported_path'], handle);
  }
  assert.equal((await call('read_storefront_product', { product_url: 'https://shop.example/Products/lip-tote', market_country: 'US' })).reason, 'link_unsupported_path');
  assert.deepEqual(state.calls, []);
});

test('a store whose product address ends in a slash is asked for it once more, and only with an exact variant', async t => {
  const { state, call, error } = await fixture(t);
  const slash = PDP + '/';
  for (const [query, extra] of [['?gad_source=1', { variant_id: '7' }], ['?variant=7&gad_source=1', {}]]) {
    state.calls.length = 0;
    state.reply = c => (c.product_url === slash ? [200, chosen({ product_key: 'storefront_live:v1:abc' })] : refusedByStore('product_url_mismatch'));
    assert.equal((await call('prepare_purchase', { ...base, ...extra, product_url: slash + query })).product_url, slash, query);
    assert.deepEqual(state.calls.map(c => c.product_url), [PDP, slash], query);
  }
  // Any other answer stands, a field that only Shopify may drop needs its proof, and there is never a third request.
  for (const [query, reply, calls] of [['?variant=7&gad_source=1', refusedByStore('out_of_stock'), 1], ['?variant=7&gad_source=1', refusedByStore('product_url_mismatch'), 2],
    ['?variant=7&country=US', refusedByStore('product_url_mismatch'), 1], ['?gad_source=1', refusedByStore('product_url_mismatch'), 1]]) {
    state.calls.length = 0;
    state.reply = reply;
    await error('prepare_purchase', { ...base, product_url: slash + query });
    assert.equal(state.calls.length, calls, query);
  }
});

test('from our own search result to an open purchase: the options are listed, and only the one the buyer picked is bought', async t => {
  const { state, call } = await fixture(t);
  for (const found of [`${PDP}?${OUR_TAGS}`, `${PDP}?variant=7&${OUR_TAGS}`, `${PDP}?variant=[REDACTED_PAN]&${OUR_TAGS}`]) {
    state.calls.length = 0;
    const options = { merchant_domain: 'shop.example', market: 'US', currency: 'USD', quantity: 1, product_name: 'Glow Serum', variants: [variant('7', 1234), variant('8', 1500)] };
    state.reply = [200, { execution_rail: 'a2a', options }];
    assert.deepEqual(await call('prepare_purchase', { ...base, product_url: found }), { status: 'selection_required', product_url: PDP, ...options }, found);
    state.reply = [200, chosen({ variant_id: '8', variant_title: 'Shade 8', unit_price_minor: 1500, product_key: 'shopify_live:v1:abc' })];
    assert.equal((await call('prepare_purchase', { ...base, product_url: found, variant_id: '8' })).selection.variant_id, '8', found);
    state.reply = [202, { purchase_id: 'ap_' + '1'.repeat(24), rail: 'a2a', rail_state: 'opened' }];
    const { market_country, ...start } = { ...base, product_url: found, variant_id: '8', idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1500, expected_currency: 'USD',
      customer_email: 'buyer@example.test', consent_version: 'terms-1', shipping_address: { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' } };
    assert.equal((await call('start_purchase', start)).order_id, 'ap_' + '1'.repeat(24), found);
    assert.deepEqual(state.calls.map(c => [c.product_url, c.variant_id]), [[PDP, undefined], [PDP, '8'], [PDP, '8']], found);
  }
});

// A Shopify shop confirms itself at its main address only. Asked elsewhere on its own site, the backend refuses and names that address.
const elsewhere = main_host => [409, { error: 'seller_identity_unverified', ...(main_host === undefined ? {} : { main_host }) }];
const START = { idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1234, expected_currency: 'USD', customer_email: 'buyer@example.test', consent_version: 'terms-1',
  shipping_address: { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' } };

test("a product's page at the shop's own main address: another host, the plain path, and nothing else", () => {
  const at = (host, main_host) => atMainHost(`https://${host}/products/glow-serum`, main_host);
  assert.deepEqual(at('shop.example', 'www.shop.example'), { merchant_domain: 'shop.example', product_url: 'https://www.shop.example/products/glow-serum' });
  assert.deepEqual(at('www.shop.example', 'shop.example'), { merchant_domain: 'shop.example', product_url: PDP });
  assert.deepEqual(at('shop.example', 'checkout.shop.example'), { merchant_domain: 'checkout.shop.example', product_url: 'https://checkout.shop.example/products/glow-serum' });
  assert.equal(atMainHost('https://shop.example/en-us/collections/face/products/glow-serum/', 'www.shop.example').product_url, 'https://www.shop.example/products/glow-serum');
  assert.equal(atMainHost('https://shop.example/Collections/All/Products/Glow-Serum', 'www.shop.example').product_url, 'https://www.shop.example/Products/Glow-Serum');
  for (const host of ['shop.example', undefined, null, '', 7, {}, ['www.shop.example'], 'www.shop.example/x', 'www.shop.example:8443', 'u@www.shop.example', 'www.shop.example?a', 'WWW.shop.example',
    'www shop.example', 'localhost', '127.0.0.1', 'xn--0', `${'a.'.repeat(130)}example`]) assert.equal(at('shop.example', host), null, String(host));
  for (const url of [PAGE, 'https://shop.example/collections/x', 'https://shop.example', `${PDP}?variant=7`, 'http://shop.example/products/x']) assert.equal(atMainHost(url, 'www.shop.example'), null, url);
});

test('a shop that names its own main address is asked there once, and the answer leads to a purchase at that address', async t => {
  const { state, call } = await fixture(t);
  const sent = () => state.calls.splice(0).map(c => [c.merchant_domain, c.product_url, c.variant_id]);
  for (const hosted of [false, true]) for (const [asked, own] of [['shop.example', 'www.shop.example'], ['www.shop.example', 'shop.example'], ['shop.example', 'checkout.shop.example']]) {
    state.hosted = hosted;
    const [from, to] = [asked, own].map(host => `https://${host}/products/glow-serum`), named = own.replace(/^www\./, '');
    const at = answer => c => (c.product_url === to ? [200, answer] : elsewhere(own));
    // The options, then the one the buyer picked.
    const options = { merchant_domain: own, market: 'US', currency: 'USD', quantity: 1, product_name: 'Glow Serum', variants: listing().variants };
    state.reply = at({ execution_rail: 'a2a', options });
    const list = await call('prepare_purchase', { ...base, merchant_domain: asked, product_url: from });
    assert.deepEqual(list, { status: 'selection_required', product_url: to, ...options });
    assert.deepEqual(sent(), [['shop.example', from, undefined], [named, to, undefined]]);
    state.reply = at({ ...chosen({ merchant_domain: own, product_key: 'shopify_live:v1:abc' }), ...(hosted ? consent : {}) });
    const exact = await call('prepare_purchase', { ...base, merchant_domain: asked, product_url: `${from}?variant=7&utm_source=x` });
    assert.deepEqual([exact.product_url, exact.selection.merchant_domain, exact.selection.unit_price_minor], [to, own, 1234]);
    const calls = [...state.calls];
    assert.deepEqual(calls[1], { ...calls[0], merchant_domain: named, product_url: to }, 'nothing else is sent differently');
    assert.deepEqual(sent(), [['shop.example', from, '7'], [named, to, '7']]);
    // What the answer says can be sent as it is, also with the address the buyer pasted as the seller's name.
    if (!hosted) {
      state.reply = [202, { purchase_id: 'ap_' + '1'.repeat(24), rail: 'a2a', rail_state: 'opened' }];
      await call('start_purchase', { ...START, quantity: 1, merchant_domain: exact.selection.merchant_domain, product_url: exact.product_url, variant_id: '7' });
      assert.deepEqual(sent(), [[named, to, '7']]);
    }
    // The product read does the same, so it never names a price that prepare_purchase then cannot find.
    for (const [args, answer] of [[{ product_url: from }, { product_options: listing({ merchant_domain: own, product_url: to }) }],
      [{ product_url: from, variant_id: '7' }, { product_read: item({ merchant_domain: own, product_url: to }) }]]) {
      state.reply = at(answer);
      const read = await call('read_storefront_product', args);
      assert.equal(args.variant_id ? read.product.product_url : read.product_url, to);
      assert.deepEqual(sent(), [[asked, from, args.variant_id], [own, to, args.variant_id]]);
    }
  }
});

test("the backend's own refusal is read: its captured answer leads to the shop's main address, for a check, a read and a start", async t => {
  const wire = require('./fixtures/shop-main-address-backend-wire.json');
  const { state, call, error } = await fixture(t);
  const asked = 'https://store.example/products/new-shade', own = 'https://checkout.store.example/products/new-shade', merchant_domain = 'checkout.store.example';
  const then = answer => c => (c.product_url === own ? [200, answer] : [wire.status, wire.body]);
  state.reply = then(chosen({ merchant_domain, product_key: 'shopify_live:v1:abc' }));
  assert.deepEqual((({ product_url, selection }) => [product_url, selection.merchant_domain])(await call('prepare_purchase', { product_url: asked, variant_id: '7' })), [own, merchant_domain]);
  state.reply = then({ product_read: item({ merchant_domain, product_url: own }) });
  assert.equal((await call('read_storefront_product', { product_url: asked, variant_id: '7' })).product.product_url, own);
  assert.match((await error('start_purchase', { ...START, quantity: 1, merchant_domain: 'store.example', product_url: asked, variant_id: '7' })).message, /another main address/);
  assert.deepEqual(state.calls.map(c => c.product_url), [asked, own, asked, own, asked]);
});

test('without that address, or for a SKU, there is no second question; with it, the second answer is the answer', async t => {
  const { state, error, call } = await fixture(t);
  const exact = { ...base, product_url: PDP, variant_id: '7' }, own = 'https://www.shop.example/products/glow-serum';
  const sent = () => state.calls.splice(0).map(c => c.product_url);
  const unverified = { readable: false, ...NOT_CHECKED, reason: 'seller_identity_unverified', message: "The store's seller identity could not be verified for this product." };
  for (const main_host of [undefined, null, 'shop.example', 'https://www.shop.example', 'www.shop.example/x']) {
    state.reply = elsewhere(main_host);
    assert.equal((await error('prepare_purchase', exact)).detail.reason, 'seller_identity_unverified', String(main_host));
    assert.deepEqual(await call('read_storefront_product', { product_url: PDP }), unverified, String(main_host));
    assert.deepEqual(sent(), [PDP, PDP], String(main_host));
  }
  state.reply = elsewhere('www.shop.example');
  assert.equal((await error('prepare_purchase', { ...exact, variant_id: 'SKU-1' })).detail.reason, 'seller_identity_unverified');
  assert.deepEqual(sent(), [PDP]);
  // Without the storefront lane there is nothing to ask there.
  process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = '0';
  await error('prepare_purchase', exact);
  assert.deepEqual(sent(), [PDP]);
  process.env.AGENPAZ_GUEST_BROWSER_GATEWAY_ENABLED = '1';
  // It names itself differently again: refused, and never a third question.
  assert.equal((await error('prepare_purchase', exact)).detail.reason, 'seller_identity_unverified');
  assert.deepEqual(await call('read_storefront_product', { product_url: PDP }), unverified);
  assert.deepEqual(sent(), [PDP, own, PDP, own]);
  const then = answer => c => (c.product_url === own ? answer : elsewhere('www.shop.example'));
  for (const why of ['out_of_stock', 'variant_mismatch', 'store_timeout']) {
    state.reply = then(refusedByStore(why));
    assert.equal((await error('prepare_purchase', exact)).detail.verification_reason, why);
  }
  state.reply = then([503, {}]);
  assert.equal((await error('prepare_purchase', exact)).code, 'MERCHANT_UNAVAILABLE');
  state.reply = then([429, { error: 'store_check_rate_limited', retry_after_seconds: 45 }]);
  assert.equal((await error('prepare_purchase', exact)).code, 'STORE_CHECK_RATE_LIMITED');
  sent();
  // The other refusals never carry an address, and one that comes along by mistake is not followed.
  state.reply = [409, { error: 'row_variant_unverified', main_host: 'www.shop.example' }];
  await error('prepare_purchase', exact);
  assert.deepEqual(sent(), [PDP]);
});

test("at the shop's own address only the shop's own answer counts", async t => {
  const { state, error, call } = await fixture(t);
  const own = 'https://www.shop.example/products/glow-serum', then = answer => c => (c.product_url === own ? [200, answer] : elsewhere('www.shop.example'));
  // A stored listing, and a page that is not Shopify's.
  state.reply = then(chosen({ merchant_domain: 'www.shop.example' }));
  assert.equal((await error('prepare_purchase', { ...base, product_url: PDP, variant_id: '7' })).detail.verification_reason, 'product_url_mismatch');
  state.reply = then({ product_read: item({ merchant_domain: 'www.shop.example', product_url: own, source: 'structured_page' }) });
  assert.deepEqual([(await call('read_storefront_product', { product_url: PDP, variant_id: '7' })).reason], ['link_unsupported_path']);
  // Another host in the answer than the one asked.
  state.reply = then(chosen({ merchant_domain: 'other.example', product_key: 'shopify_live:v1:abc' }));
  assert.equal((await error('prepare_purchase', { ...base, product_url: PDP, variant_id: '7' })).code, 'MERCHANT_UNAVAILABLE');
});

test('a purchase started at the wrong address is told to use the one that prepare_purchase returned', async t => {
  const { state, error } = await fixture(t);
  state.reply = elsewhere('www.shop.example');
  const refusal = await error('start_purchase', { ...START, quantity: 1, merchant_domain: 'shop.example', product_url: PDP, variant_id: '7' });
  assert.deepEqual([refusal.code, refusal.detail, state.calls.length], ['OPERATION_NOT_ALLOWED', { reason: 'purchase_refused', refusal_code: 'seller_identity_unverified' }, 1]);
  assert.match(refusal.message, /another main address/);
  assert.match(refusal.recovery, /opened nothing\. Call prepare_purchase with this link, then start with the merchant_domain and product_url that it returns\.$/);
  // No address was named: what it always said.
  state.reply = elsewhere(undefined);
  assert.doesNotMatch((await error('start_purchase', { ...START, quantity: 1, merchant_domain: 'shop.example', product_url: PDP, variant_id: '7' })).message, /address/);
});

test('a slash at the end of a Shopify product address does not reach the store with a field that is new here', async t => {
  const { state, call } = await fixture(t);
  for (const hosted of [false, true]) {
    state.hosted = hosted;
    state.reply = [200, { ...chosen({ product_key: 'shopify_live:v1:abc' }), ...(hosted ? consent : {}) }];
    for (const [query, extra] of [['?variant=7&gad_source=1', {}], ['?variant=7&country=US', {}], ['?variant=7#reviews', {}], ['?gad_source=1', { variant_id: '7' }]]) {
      state.calls.length = 0;
      const out = await call('prepare_purchase', { ...base, ...extra, product_url: PDP + '/' + query });
      assert.deepEqual([out.product_url, state.calls.map(c => c.product_url)], [PDP, [PDP]], query);
    }
  }
});

test('an option label that carries an address is never listed to an agent', async t => {
  const { state, error } = await fixture(t);
  const options = { ...base, market: 'US', currency: 'USD', product_name: 'Glow Serum' };
  delete options.market_country;
  for (const over of [{ variant_title: 'pay at https://evil.example' }, { options: [{ name: 'Shade', value: 'http://evil.example' }] },
    { options: [{ name: 'see ftp://x', value: '8' }] }]) {
    state.reply = [200, { execution_rail: 'a2a', options: { ...options, variants: [variant('7', 1234), variant('8', 1500, over)] } }];
    assert.equal((await error('prepare_purchase', { ...base, product_url: PDP })).code, 'MERCHANT_UNAVAILABLE');
  }
});

test('a buyer who already named the option is not asked which one again', async t => {
  const { state, error } = await fixture(t);
  state.reply = refusedByStore('product_ambiguous');
  assert.equal((await error('prepare_purchase', { ...base, product_url: PAGE, variant_id: 'BOOT-7' })).detail.verification_reason, 'checkout_unverified');
  assert.equal((await error('prepare_purchase', { ...base, product_url: PAGE })).detail.verification_reason, 'product_ambiguous');
});

test('an unsupported market is the whole answer, whatever the link says about it', async t => {
  const { state, error } = await fixture(t);
  for (const suffix of ['', '?currency=GBP', '?country=GB']) for (const path of ['/products/x', '/en-gb/products/x', '/en-ca/products/x']) {
    const refusal = await error('prepare_purchase', { ...base, market_country: 'GB', product_url: 'https://shop.example' + path + suffix });
    assert.equal(refusal.code, 'MARKET_NOT_SUPPORTED', path + suffix);
  }
  assert.deepEqual(state.calls, []);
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

    state.reply = [200, { ...chosen(), ...(hosted ? consent : {}) }];
    for (const args of [{ product_url: listed.product_url, variant_id: '7' }, { product_url: link + '&variant=7' }]) {
      const picked = await call('prepare_purchase', { ...base, ...args });
      assert.equal(picked.selection.variant_id, '7');
      assert.equal(picked.consent_version, hosted ? 'terms-1' : undefined);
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

test('start takes no variant from the link, drops no prefix, and sends what it always sent', async t => {
  const { state, call, error } = await fixture(t);
  const start = { ...base, idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1234, expected_currency: 'USD', customer_email: 'buyer@example.test',
    consent_version: 'terms-1', shipping_address: { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' } };
  delete start.market_country;
  state.reply = [202, { purchase_id: 'ap_' + '1'.repeat(24), rail: 'a2a', rail_state: 'opened' }];
  for (const hosted of [false, true]) {
    state.hosted = hosted; state.calls.length = 0;
    for (const args of [{ product_url: PDP + '?variant=7' }, { product_url: PDP + '?variant=7', variant_id: '8' }, { product_url: PAGE + '?cid=1', variant_id: '7' },
      { product_url: 'https://shop.example/en-ca/products/glow-serum?_pos=1', variant_id: '7' }]) {
      assert.equal((await error('start_purchase', { ...start, ...args })).code, 'INVALID_ARGUMENTS', JSON.stringify(args));
    }
    // Only a preview can prove that the shorter address is the same product. It returned the address to use.
    const refusal = await error('start_purchase', { ...start, product_url: 'https://shop.example/en-us/products/glow-serum?_pos=1', variant_id: '7' });
    assert.ok(refusal.message.includes(linkMessage('link_not_prepared').slice(0, -1)), refusal.message);
    assert.deepEqual(state.calls, []);
  }
  state.hosted = false;
  // The read of the opened purchase is not under test. The create that was sent is.
  // A retry has to reach the backend as the same request, so every link that was accepted before is sent as before.
  for (const [pasted, product_url] of [
    ['/en-us/products/glow-serum?utm_source=x&variant=7', '/en-us/products/glow-serum'], ['/en-ca/products/Glow/', '/en-ca/products/Glow/'],
    ['/de/collections/a/products/Glow?GCLID=1', '/de/collections/a/products/Glow'], ['/products/Glow/?UTM_SOURCE=x#utm_term=y', '/products/Glow/'],
    ['/products/glow-serum?_pos=1&_sid=a&gbraid=b#reviews', '/products/glow-serum'], ['/p/111?utm_source=x', '/p/111']]) {
    state.calls.length = 0;
    await call('start_purchase', { ...start, product_url: 'https://shop.example' + pasted, variant_id: '7' }).catch(() => {});
    assert.deepEqual(state.calls.map(c => [c.product_url, c.variant_id, c.idempotency_key.length > 0]), [['https://shop.example' + product_url, '7', true]], pasted);
  }
});

test('a start refused at a prefixed address says how to go on', async t => {
  const { state, error } = await fixture(t);
  const start = { ...base, idempotency_key: 'fixture-attempt-001', expected_unit_price_minor: 1234, expected_currency: 'USD', customer_email: 'buyer@example.test',
    consent_version: 'terms-1', variant_id: '7', shipping_address: { name: 'Example Buyer', phone: '+15550100', address_line1: '1 Example St', city: 'Example', country: 'US' } };
  delete start.market_country;
  state.reply = refusedByStore();
  const refusal = await error('start_purchase', { ...start, product_url: 'https://shop.example/en-us/products/glow-serum' });
  assert.equal(refusal.detail.verification_reason, 'product_url_mismatch');
  assert.match(refusal.recovery, /prepare_purchase/);
  assert.match(refusal.recovery, /get_order/);
  assert.equal((await error('start_purchase', { ...start, product_url: PDP })).detail.verification_reason, undefined);
  state.reply = refusedByStore('out_of_stock');
  assert.equal((await error('start_purchase', { ...start, product_url: 'https://shop.example/en-us/products/glow-serum' })).detail.verification_reason, 'out_of_stock');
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
