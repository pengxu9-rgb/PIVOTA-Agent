'use strict';

// THE DOOR'S OWN LISTING (src/services/liveLane/sellerDoorFacts.js readSellerDoorListing) and the live lane's rules for a
// link, an id and a seller domain (./liveListingRules.js). What is pinned:
//   - one discovery at the LINK's host and one lookup_catalog for every variant found there; variant ids and a country
//     are all that is sent: no brand, no query, no search_catalog;
//   - every fact of a listing is the door's; a variant the door does not answer, or answers twice, is named as such;
//   - the pair of a link's host and a catalog seller.domain, and every way it is not stated;
//   - a 429 or a 403 is its own skip; every other failure is a skip too; the relay or nothing;
//   - the admission inputs of a listing read: marked, one per seller key, brand_listed always null.
// REAL THROUGH REAL: the catalog lane's own parse marks the results, the real UCP client and the real relay client run
// over a fake relay hop. Every host is an invented `.invalid` or platform-shaped name. Nothing leaves the process.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

// The relay client unrefs its timers, on purpose: one ref'd interval stands in for the open socket a real hop holds.
const keepLoopAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepLoopAlive));
const BUDGET_TEST = { timeout: 5000 };

const lane = require('../src/services/shopifyGlobalCatalogLane');
const doorFacts = require('../src/services/liveLane/sellerDoorFacts');
const rules = require('../src/services/liveLane/liveListingRules');
const { createSellerAdmissionClient } = require('../src/services/liveLane/sellerAdmissionClient');
const { createRelayFetch } = require('../src/services/doorRelay/relayFetch');

const { readSellerDoorListing, listingAdmissionReads, doorReadSnapshot, doorReadsReady, SKIP } = doorFacts;

const SHOP = 'www.zq-example-shop.invalid';
const SELLER = 'zq-example-shop.invalid';
const PLATFORM_SELLER = 'zq-example-shop.myshopify.com';
const MCP = `https://${SELLER}/api/ucp/mcp`;
const RELAY = 'https://door-relay.zq-example.invalid';
const RELAY_ON = Object.freeze({ MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: RELAY });
const V1 = '9988776655001';
const V2 = '9988776655002';
const gid = (n) => `gid://shopify/ProductVariant/${n}`;

/** Marked results, as the catalog lane hands them over: one variant each, on `link`, of `domain`. */
function found(specs) {
  return lane.catalogResultsFromAnswer({
    sent: true,
    status: 200,
    body: { jsonrpc: '2.0', id: 1, result: { structuredContent: { products: specs.map((s) => ({
      id: 'gid://shopify/p/ZqUpid1', title: 'Catalog words', url: `https://${s.link || SHOP}/products/zq-serum`,
      variants: [{ id: s.id || gid(V1), price: { amount: 1, currency: 'EUR' }, availability: { available: false },
        ...(s.url === undefined ? { url: `https://${s.link || SHOP}/products/zq-serum?variant=1` } : { url: s.url }),
        seller: { domain: s.domain === undefined ? SELLER : s.domain } }],
    })) } } },
  });
}

const profile = (endpoint = MCP) => ({ ucp: { version: '2026-04-08', services: { 'dev.ucp.shopping': [{ transport: 'mcp', endpoint }] } } });
const tool = (payload) => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });

function doorVariant(n, extra = {}) {
  return { id: gid(n), title: '30 ml', price: { amount: 2500, currency: 'USD' }, availability: { available: true },
    url: `https://${SHOP}/products/zq-serum?variant=${n}&utm_source=x`, options: [{ name: 'Size', value: '30 ml' }], ...extra };
}
function doorProduct(variants, extra = {}) {
  return { id: 'gid://shopify/Product/77001', title: 'Zq Hydra Serum', vendor: 'Zqbrand', handle: 'zq-serum',
    url: `https://${SHOP}/products/zq-serum`, image_url: `https://${SHOP}/cdn/shop/files/a.jpg?v=1`, variants, ...extra };
}
const listing = (variants = [doorVariant(V1)], extra = {}) => ({ products: [doorProduct(variants, extra)] });

function envelope(status, body, headers = [['content-type', 'application/json']]) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status: 200, body: JSON.stringify({ status, headers, body_b64: Buffer.from(text).toString('base64') }) };
}
const relayError = (code, status = 502) => ({ status, body: JSON.stringify({ error_code: code, message: 'x' }) });

function fakeRelay(handlers) {
  const calls = [];
  const relay = createRelayFetch({
    relayUrl: RELAY,
    idTokenProvider: async () => 'id.token.value',
    hopFetch: async (url, init) => {
      const payload = JSON.parse(init.body);
      const target = new URL(payload.url);
      const body = payload.body_b64 ? JSON.parse(Buffer.from(payload.body_b64, 'base64').toString('utf8')) : null;
      calls.push({ host: target.hostname, path: target.pathname, method: payload.method, timeout_ms: payload.timeout_ms,
        tool: body ? body.params.name : null, args: body ? body.params.arguments : null, raw: payload });
      const handler = handlers[target.pathname === '/.well-known/ucp' ? 'profile' : 'lookup'];
      const a = typeof handler === 'function' ? await handler() : handler;
      return { status: a.status, text: async () => a.body };
    },
  });
  return { calls, relayFetchFromEnv: () => relay };
}

const door = (over = {}) => ({ profile: envelope(200, profile()), lookup: envelope(200, tool(listing())), ...over });

async function read(handlers = door(), { results = found([{}]), market = 'US', budgetMs = 2000, env = RELAY_ON, deps = {} } = {}) {
  const r = fakeRelay(handlers);
  const out = await readSellerDoorListing({ results, market, budgetMs }, { env, relayFetchFromEnv: r.relayFetchFromEnv, ...deps });
  return { out, calls: r.calls };
}

// ── what is asked, and what comes back ─────────────────────────────────────────────────────────────────────

test('one discovery at the link\'s host, then one lookup for every variant found; ids and a country only', async () => {
  const results = found([{ id: `${gid(V1)}?shcgid=abc&shclid=def` }, { id: gid(V2) }]);
  const handlers = door({ lookup: envelope(200, tool(listing([doorVariant(V1), doorVariant(V2)]))) });
  const { out, calls } = await read(handlers, { results });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(calls.map((c) => [c.host, c.path, c.method, c.tool]), [
    [SHOP, '/.well-known/ucp', 'GET', null], [SELLER, '/api/ucp/mcp', 'POST', 'lookup_catalog']]);
  assert.deepEqual(calls[1].args.catalog, { ids: [gid(V1), gid(V2)], context: { address_country: 'US' } });
  assert.deepEqual(Object.keys(calls[1].args).sort(), ['catalog', 'meta']);
  const sent = JSON.stringify(calls.map((c) => [c.raw.url, c.args]));
  for (const word of ['Catalog words', 'Zqbrand', 'shcgid', 'shclid', 'zq-serum', 'search_catalog']) {
    assert.equal(sent.includes(word), false, word);
  }
  assert.equal(out.hops, 2);
  assert.deepEqual(out.http, { profile: 200, lookup: 200 });
  assert.equal(out.host, SHOP);
  assert.equal(out.pair, 'same');
});

test('every fact of the listing is the door\'s own', async () => {
  const { out } = await read();
  assert.deepEqual(out.variants, [{
    state: 'listed', variant_id: V1, product_id: '77001', product_id_shape: 'gid', price: 25, currency: 'USD', in_stock: true,
    url: `https://${SHOP}/products/zq-serum?variant=${V1}&utm_source=x`, checkout_url: null, title: 'Zq Hydra Serum',
    variant_title: '30 ml', brand: 'Zqbrand', options: [{ name: 'Size', value: '30 ml' }],
    image_url: `https://${SHOP}/cdn/shop/files/a.jpg?v=1`,
  }]);
});

test('the market is asked for, and the currency answered is the door\'s', async () => {
  const { out, calls } = await read(door({ lookup: envelope(200, tool(listing([doorVariant(V1, { price: { amount: 100, currency: 'usd' } })]))) }), { market: 'SG' });
  assert.equal(calls[1].args.catalog.context.address_country, 'SG');
  assert.equal(out.variants[0].currency, 'USD');
});

test('a variant the door answers under its bare number is the one asked', async () => {
  const { out } = await read(door({ lookup: envelope(200, tool(listing([doorVariant(V1, { id: V1 })]))) }));
  assert.equal(out.variants[0].state, 'listed');
});

test('a door that answers ANOTHER variant than the one found: not_found', async () => {
  const { out } = await read(door({ lookup: envelope(200, tool(listing([doorVariant(V2)]))) }));
  assert.deepEqual(out.variants, [{ state: 'not_found', variant_id: V1 }]);
});

test('a door that answers the variant twice: ambiguous', async () => {
  const twice = { products: [doorProduct([doorVariant(V1)]), doorProduct([doorVariant(V1, { price: { amount: 1, currency: 'USD' } })])] };
  const { out } = await read(door({ lookup: envelope(200, tool(twice)) }));
  assert.deepEqual(out.variants, [{ state: 'ambiguous', variant_id: V1 }]);
});

test('the variants come back in the order of the results', async () => {
  const { out } = await read(door({ lookup: envelope(200, tool(listing([doorVariant(V2), doorVariant(V1)]))) }),
    { results: found([{ id: gid(V1) }, { id: gid(V2) }]) });
  assert.deepEqual(out.variants.map((v) => v.variant_id), [V1, V2]);
});

for (const [name, extra, want] of [
  ['no price', { price: undefined }, { price: null, currency: null }],
  ['a zero price', { price: { amount: 0, currency: 'USD' } }, { price: null, currency: 'USD' }],
  ['a price in words', { price: { amount: 'twenty', currency: 'USD' } }, { price: null, currency: 'USD' }],
  ['a currency that is not a code', { price: { amount: 100, currency: 'dollars' } }, { price: null, currency: null }],
  ['no availability', { availability: undefined }, { in_stock: null }],
  ['availability in words', { availability: { available: 'yes' } }, { in_stock: null }],
  ['not available', { availability: { available: false } }, { in_stock: false }],
  ['no url of its own: the product\'s', { url: undefined }, { url: `https://${SHOP}/products/zq-serum` }],
  ['no title of its own: its options', { title: undefined }, { variant_title: '30 ml' }],
  ['options that are not a list', { options: 'x' }, { options: [] }],
  ['a checkout link', { checkout_url: `https://${SHOP}/cart/1:1` }, { checkout_url: `https://${SHOP}/cart/1:1` }],
]) {
  test(`listing: ${name}`, async () => {
    const { out } = await read(door({ lookup: envelope(200, tool(listing([doorVariant(V1, extra)]))) }));
    for (const [k, v] of Object.entries(want)) assert.deepEqual(out.variants[0][k], v, k);
  });
}

for (const [name, extra, want] of [
  ['a UPID for a product id', { id: 'gid://shopify/p/ZqUpid1' }, { product_id: null, product_id_shape: 'upid' }],
  ['no product id', { id: undefined }, { product_id: null, product_id_shape: 'missing' }],
  ['a product id with a leading zero', { id: 'gid://shopify/Product/077001' }, { product_id: null, product_id_shape: 'leading_zero' }],
  ['a brand object', { vendor: undefined, brand: { name: 'Zqbrand' } }, { brand: 'Zqbrand' }],
  ['no brand', { vendor: undefined }, { brand: null }],
  ['an image in a media list', { image_url: undefined, media: [{ url: 'https://img.zq-example.invalid/a.jpg' }] }, { image_url: 'https://img.zq-example.invalid/a.jpg' }],
  ['no image', { image_url: undefined }, { image_url: null }],
  ['no title', { title: undefined }, { title: null }],
]) {
  test(`listing: ${name}`, async () => {
    const { out } = await read(door({ lookup: envelope(200, tool(listing([doorVariant(V1)], extra))) }));
    for (const [k, v] of Object.entries(want)) assert.deepEqual(out.variants[0][k], v, k);
  });
}

// ── only marked results, of one seller and one link domain ─────────────────────────────────────────────────

const refusedInputs = {
  'a copy of a result': [{ ...found([{}])[0] }, SKIP.NOT_A_CATALOG_RESULT],
  'a host string': [SHOP, SKIP.NOT_A_CATALOG_RESULT],
  'a result whose link is not https': [found([{ url: `http://${SHOP}/products/zq-serum` }])[0], SKIP.NO_LINK_HOST],
  'a result whose link has user info': [found([{ url: `https://u:p@${SHOP}/products/zq-serum` }])[0], SKIP.NO_LINK_HOST],
  'a result whose link has a port': [found([{ url: `https://${SHOP}:8443/products/zq-serum` }])[0], SKIP.NO_LINK_HOST],
  'a result whose link is an IP': [found([{ url: 'https://127.0.0.1/products/zq-serum' }])[0], SKIP.NO_LINK_HOST],
  'a result whose link is on a bare suffix': [found([{ url: 'https://myshopify.com/products/zq-serum' }])[0], SKIP.NO_LINK_HOST],
  'a result with no seller': [found([{ domain: '' }])[0], SKIP.NO_SELLER_HOST],
  'a result whose variant id is not one': [found([{ id: 'zq-variant' }])[0], SKIP.BAD_INPUT],
  'a result whose variant id has a leading zero': [found([{ id: gid('0123') }])[0], SKIP.BAD_INPUT],
};
for (const [name, [result, skip]] of Object.entries(refusedInputs)) {
  test(`${name}: nothing is read`, async () => {
    const { out, calls } = await read(door(), { results: [result] });
    assert.equal(out.ok, false);
    assert.equal(out.skip, skip);
    assert.deepEqual(calls, []);
  });
}

test('two results of one variant: nothing is read', async () => {
  const { out, calls } = await read(door(), { results: found([{}, { id: `${gid(V1)}?shclid=x` }]) });
  assert.equal(out.skip, SKIP.BAD_INPUT);
  assert.deepEqual(calls, []);
});

test('two results of two sellers: nothing is read', async () => {
  const { out, calls } = await read(door(), { results: found([{}, { id: gid(V2), domain: PLATFORM_SELLER }]) });
  assert.equal(out.skip, SKIP.BAD_INPUT);
  assert.deepEqual(calls, []);
});

test('two results of two link domains: nothing is read', async () => {
  const { out, calls } = await read(door(), { results: found([{}, { id: gid(V2), link: 'zq-other-shop.invalid' }]) });
  assert.equal(out.skip, SKIP.BAD_INPUT);
  assert.deepEqual(calls, []);
});

for (const [name, n, ok] of [['no result', 0, false], ['ten results', 10, true], ['eleven results', 11, false]]) {
  test(`${name}: ${ok ? 'one lookup' : 'nothing is read'}`, async () => {
    const ids = Array.from({ length: n }, (_, i) => String(1000 + i));
    const handlers = door({ lookup: envelope(200, tool(listing(ids.map((i) => doorVariant(i))))) });
    const { out, calls } = await read(handlers, { results: found(ids.map((i) => ({ id: gid(i) }))) });
    assert.equal(out.ok, ok);
    assert.equal(calls.length, ok ? 2 : 0);
    if (ok) assert.equal(calls[1].args.catalog.ids.length, 10);
    else assert.equal(out.skip, SKIP.BAD_INPUT);
  });
}

test('changing a result after it was marked does not redirect the read', async () => {
  const [result] = found([{}]);
  result.url = 'https://zq-other-shop.invalid/products/x';
  result.variant_id = gid(V2);
  const { out, calls } = await read(door(), { results: [result] });
  assert.equal(out.ok, true);
  assert.equal(calls[0].host, SHOP);
  assert.deepEqual(calls[1].args.catalog.ids, [gid(V1)]);
});

// ── the relay or nothing, the fences, the budget ───────────────────────────────────────────────────────────

for (const env of [{}, { MERCHANT_DOOR_RELAY: 'off', MERCHANT_DOOR_RELAY_URL: RELAY }, { MERCHANT_DOOR_RELAY: '1', MERCHANT_DOOR_RELAY_URL: RELAY }]) {
  test(`relay off (${JSON.stringify(env)}): no client is built, the relay is not asked, nothing is fetched`, async () => {
    let asked = 0;
    let built = 0;
    const out = await readSellerDoorListing({ results: found([{}]), market: 'US', budgetMs: 2000 }, {
      env, relayFetchFromEnv: () => { asked += 1; return async () => { throw new Error('fetched'); }; },
      createClient: () => { built += 1; return {}; } });
    assert.deepEqual(out, { ok: false, skip: SKIP.RELAY_OFF, http: { profile: null, lookup: null }, hops: 0 });
    assert.equal(asked + built, 0);
  });
}

test('relay on with no valid URL: the default factory refuses and nothing goes out on any other path', async () => {
  const saved = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; throw new Error('no fetch'); };
  try {
    const out = await readSellerDoorListing({ results: found([{}]), market: 'US', budgetMs: 2000 },
      { env: { MERCHANT_DOOR_RELAY: 'on', MERCHANT_DOOR_RELAY_URL: 'http://not-https.invalid' } });
    assert.equal(out.skip, SKIP.RELAY_UNAVAILABLE);
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = saved; }
});

for (const [name, env, ready] of [
  ['on, a valid URL', RELAY_ON, true], ['off', { ...RELAY_ON, MERCHANT_DOOR_RELAY: 'off' }, false],
  ['on, no URL', { MERCHANT_DOOR_RELAY: 'on' }, false], ['on, an http URL', { ...RELAY_ON, MERCHANT_DOOR_RELAY_URL: 'http://x.invalid' }, false],
  ['nothing set', {}, false],
]) {
  test(`doorReadsReady: ${name}`, () => { assert.equal(doorReadsReady(env), ready); });
}

for (const host of ['zq-shop.run.app', 'zq-shop.nip.io', 'zq.metadata.google.internal']) {
  test(`a link on a host that is never a merchant (${host}): refused, no client built`, async () => {
    let built = 0;
    const { out, calls } = await read(door(), { results: found([{ link: host }]), deps: { createClient: () => { built += 1; return {}; } } });
    assert.equal(out.ok, false);
    assert.ok([SKIP.HOST_REFUSED, SKIP.NO_LINK_HOST].includes(out.skip), out.skip);
    assert.deepEqual(calls, []);
    assert.equal(built, 0);
  });
}

for (const endpoint of ['https://svc-abc.a.run.app/mcp', `http://${SELLER}/api/ucp/mcp`, 'https://127.0.0.1/mcp',
  `https://user:pw@${SELLER}/mcp`, 'https://metadata.google.internal/mcp']) {
  test(`an MCP endpoint that is fenced (${endpoint}): the profile hop only`, async () => {
    const { out, calls } = await read(door({ profile: envelope(200, profile(endpoint)) }));
    assert.equal(out.skip, SKIP.HOST_REFUSED);
    assert.equal(calls.length, 1);
  });
}

test('a client that tries a third hop is stopped at two', async () => {
  const codes = [];
  const { calls } = await read(door(), { deps: { createClient: (o) => ({
    async discoverEndpoint() {
      for (let i = 0; i < 3; i += 1) codes.push(await o.merchantFetchImpl(`https://${SHOP}/.well-known/ucp`, { method: 'GET', redirect: 'manual' }).then(() => 'sent', (e) => e.code));
      return { status: 404 };
    },
  }) } });
  assert.deepEqual(codes, ['sent', 'sent', 'PIVOTA_RELAY_BAD_REQUEST']);
  assert.equal(calls.length, 2);
});

for (const [name, over] of [['a lower-case market', { market: 'us' }], ['a three-letter market', { market: 'USA' }],
  ['no budget', { budgetMs: undefined }], ['a tiny budget', { budgetMs: 199 }]]) {
  test(`${name}: nothing is read`, async () => {
    const { out, calls } = await read(door(), over);
    assert.ok([SKIP.BAD_INPUT, SKIP.NO_BUDGET].includes(out.skip), out.skip);
    assert.deepEqual(calls, []);
  });
}

for (const key of ['profile', 'lookup']) {
  test(`a ${key} hop that never answers is cut at the budget`, BUDGET_TEST, async () => {
    const { out } = await read(door({ [key]: () => new Promise(() => {}) }), { budgetMs: 250 });
    assert.equal(out.skip, SKIP.BUDGET_EXHAUSTED);
  });
}

test('a hop whose BODY never ends is cut at the budget', BUDGET_TEST, async () => {
  const relay = createRelayFetch({ relayUrl: RELAY, idTokenProvider: async () => 'id.token.value',
    hopFetch: async () => ({ status: 200, text: () => new Promise(() => {}) }) });
  const out = await readSellerDoorListing({ results: found([{}]), market: 'US', budgetMs: 250 }, { env: RELAY_ON, relayFetchFromEnv: () => relay });
  assert.equal(out.skip, SKIP.BUDGET_EXHAUSTED);
});

test('each hop is given only what is left of the budget', async () => {
  const { calls } = await read(door(), { budgetMs: 60_000 });
  assert.ok(calls.every((c) => c.timeout_ms > 0 && c.timeout_ms <= doorFacts.MAX_BUDGET_MS));
});

// ── what the store answers ─────────────────────────────────────────────────────────────────────────────────

for (const status of [429, 403]) {
  for (const key of ['profile', 'lookup']) {
    test(`a ${status} on the ${key} is the stop skip, and its status is told`, async () => {
      const { out } = await read(door({ [key]: envelope(status, 'no') }));
      assert.equal(out.skip, SKIP.STOPPED);
      assert.equal(out.http[key], status);
    });
  }
}

for (const status of [301, 302, 307, 400, 401, 500, 503]) {
  test(`a profile answered ${status}: door_error, not a stop, nothing more is read`, async () => {
    const { out, calls } = await read(door({ profile: envelope(status, '', [['location', 'https://zq-other-shop.invalid/.well-known/ucp']]) }));
    assert.equal(out.skip, SKIP.DOOR_ERROR);
    assert.equal(out.http.profile, status);
    assert.deepEqual(calls.map((c) => c.host), [SHOP]);
  });
}

for (const answer of [envelope(404, ''), envelope(410, ''), envelope(200, { ucp: { services: {} } })]) {
  test(`no UCP door (${JSON.parse(answer.body).status}): its own skip`, async () => {
    const { out, calls } = await read(door({ profile: answer }));
    assert.equal(out.skip, SKIP.NO_DOOR);
    assert.equal(calls.length, 1);
  });
}

test('a lookup that redirects is refused, never followed', async () => {
  const { out, calls } = await read(door({ lookup: envelope(307, '', [['location', 'https://zq-other-shop.invalid/mcp']]) }));
  assert.equal(out.skip, SKIP.DOOR_ERROR);
  assert.equal(calls.length, 2);
});

for (const [name, answer] of [['a tool error', { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'x' }] } }],
  ['a JSON-RPC error', { jsonrpc: '2.0', id: 1, error: { code: -1, message: 'x' } }], ['no products', tool({ nothing: true })]]) {
  test(`a lookup that is ${name}: unreadable`, async () => {
    const { out } = await read(door({ lookup: envelope(200, answer) }));
    assert.equal(out.skip, SKIP.LOOKUP_UNREADABLE);
  });
}

for (const [answer, skip] of [[relayError('PIVOTA_SSRF_REFUSED', 403), SKIP.HOST_REFUSED], [relayError('PIVOTA_RELAY_UPSTREAM'), SKIP.DOOR_ERROR],
  [relayError('ECONNRESET'), SKIP.DOOR_ERROR], [{ status: 403, body: '' }, SKIP.RELAY_UNAVAILABLE], [{ status: 429, body: '' }, SKIP.RELAY_UNAVAILABLE]]) {
  test(`the RELAY's own refusal or fault (${answer.status} ${answer.body}) is not the store's: ${skip}`, async () => {
    const { out } = await read(door({ profile: answer }));
    assert.equal(out.skip, skip);
    assert.equal(out.http.profile, null);
  });
}

// ── the pair of a link's host and a seller.domain ──────────────────────────────────────────────────────────

test('one registrable domain (www and bare): the pair is the same seller', async () => {
  const { out } = await read();
  assert.equal(out.pair, 'same');
});

test('one registrable domain, the endpoint on another one: off the seller', async () => {
  const { out, calls } = await read(door({ profile: envelope(200, profile('https://zq-other-shop.invalid/mcp')) }));
  assert.equal(out.skip, SKIP.ENDPOINT_OFF_SELLER);
  assert.equal(calls.length, 1);
});

test('a public link and a platform seller.domain, the endpoint on the PUBLIC host: the pair is not stated', async () => {
  const { out, calls } = await read(door(), { results: found([{ domain: PLATFORM_SELLER }]) });
  assert.equal(out.skip, SKIP.PAIR_UNKNOWN);
  assert.equal(calls.length, 1, 'no extra fetch');
});

test('a public link and a platform seller.domain, the endpoint on a third host: the pair is not stated', async () => {
  const { out, calls } = await read(door({ profile: envelope(200, profile('https://zq-third.myshopify.com/api/ucp/mcp')) }),
    { results: found([{ domain: PLATFORM_SELLER }]) });
  assert.equal(out.skip, SKIP.PAIR_UNKNOWN);
  assert.equal(calls.length, 1);
});

// THE FENCE EXCEPTION: the endpoint may sit on the catalog's seller.domain only when the discovery started at the LINK.

const PLATFORM_MCP = `https://${PLATFORM_SELLER}/api/ucp/mcp`;
const pairRead = (endpoint, over = {}, spec = {}) => read(door({ profile: envelope(200, profile(endpoint)), ...over }),
  { results: found([{ domain: PLATFORM_SELLER, ...spec }]) });

test('pair proven: the LINK host\'s own profile names its endpoint on the seller.domain the catalog gave', async () => {
  const { out, calls } = await pairRead(PLATFORM_MCP);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.pair, 'proven');
  assert.deepEqual(calls.map((c) => c.host), [SHOP, PLATFORM_SELLER], 'discovered at the link, looked up at the endpoint it named');
  assert.equal(out.host, SHOP);
  assert.equal(out.seller_host, PLATFORM_SELLER);
});

test('pair proven: both seller keys go to the gate', async () => {
  const { out } = await pairRead(PLATFORM_MCP);
  const reads = listingAdmissionReads(out, { brand: 'Zqbrand', variantIds: [V1] });
  assert.deepEqual(reads.map((r) => doorReadSnapshot(r).host), [SHOP, PLATFORM_SELLER]);
});

for (const [name, endpoint] of [
  ['a subdomain of the seller.domain', `https://api.${PLATFORM_SELLER}/mcp`],
  ['a port of the seller.domain', `https://${PLATFORM_SELLER}:8443/api/ucp/mcp`],
  ['another tenant of the same platform', 'https://zq-other.myshopify.com/api/ucp/mcp'],
  ['the platform itself', 'https://myshopify.com/api/ucp/mcp'],
  ['a name that ends like the seller.domain', `https://x${PLATFORM_SELLER}/api/ucp/mcp`],
]) {
  test(`pair not proven: an endpoint on ${name}`, async () => {
    const { out, calls } = await pairRead(endpoint);
    assert.equal(out.skip, SKIP.PAIR_UNKNOWN);
    assert.equal(calls.length, 1);
  });
}

test('pair not proven: a seller.domain that is a bare platform is nobody\'s domain', async () => {
  const { out } = await pairRead('https://myshopify.com/api/ucp/mcp', {}, { domain: 'myshopify.com' });
  assert.equal(out.skip, SKIP.PAIR_UNKNOWN);
});

test('not accepted: the seller.domain\'s own profile naming another host (the link is on the seller.domain)', async () => {
  // Discovery starts at the link, which here IS the platform host; its profile names the public domain. Refused: the
  // exception never runs from a seller.domain to a public host.
  const { out, calls } = await read(door({ profile: envelope(200, profile(`https://${SELLER}/api/ucp/mcp`)) }),
    { results: found([{ link: PLATFORM_SELLER, domain: PLATFORM_SELLER }]) });
  assert.equal(out.skip, SKIP.ENDPOINT_OFF_SELLER);
  assert.deepEqual(calls.map((c) => c.host), [PLATFORM_SELLER]);
});

test('not accepted: a platform tenant as the link, its profile naming a public seller.domain (a tenant does not speak for a public domain)', async () => {
  const { out, calls } = await read(door(), { results: found([{ link: PLATFORM_SELLER, domain: SELLER }]) });
  assert.equal(out.skip, SKIP.PAIR_UNKNOWN);
  assert.deepEqual(calls.map((c) => c.host), [PLATFORM_SELLER]);
});

for (const status of [301, 302, 307, 308]) {
  test(`not accepted: a ${status} from the link's profile to the seller.domain's`, async () => {
    const { out, calls } = await pairRead(PLATFORM_MCP, { profile: envelope(status, '', [['location', `https://${PLATFORM_SELLER}/.well-known/ucp`]]) });
    assert.equal(out.skip, SKIP.DOOR_ERROR);
    assert.deepEqual(calls.map((c) => c.host), [SHOP]);
  });
}

test('not accepted: a redirect on the lookup at the proven endpoint', async () => {
  const { out, calls } = await pairRead(PLATFORM_MCP, { lookup: envelope(302, '', [['location', 'https://zq-third.invalid/mcp']]) });
  assert.equal(out.skip, SKIP.DOOR_ERROR);
  assert.deepEqual(calls.map((c) => c.host), [SHOP, PLATFORM_SELLER]);
});

test('the exception is not readSellerDoorFacts\': that reader still refuses an endpoint off its own seller host', async () => {
  const [result] = found([{ domain: SHOP }]);
  const r = fakeRelay(door({ profile: envelope(200, profile(PLATFORM_MCP)) }));
  const out = await doorFacts.readSellerDoorFacts({ result, brand: 'Zqbrand', market: 'US', budgetMs: 2000 },
    { env: RELAY_ON, relayFetchFromEnv: r.relayFetchFromEnv });
  assert.deepEqual(out, { ok: false, skip: SKIP.ENDPOINT_OFF_SELLER });
});

// ── the admission inputs of a listing read ─────────────────────────────────────────────────────────────────

test('admission inputs: marked, the door\'s currency and stock, brand_listed always null, one key for one domain', async () => {
  const { out } = await read();
  const reads = listingAdmissionReads(out, { brand: 'Zqbrand', variantIds: [V1] });
  assert.equal(reads.length, 1);
  const snap = doorReadSnapshot(reads[0]);
  assert.equal(snap.host, SHOP);
  assert.equal(snap.brand, 'Zqbrand');
  assert.equal(snap.market, 'US');
  const { read_at: readAt, ...facts } = snap.door_facts;
  assert.deepEqual(facts, { store_answered: true, currency: 'USD', brand_listed: null, brand_in_stock: true });
  assert.match(readAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
});

test('admission inputs: the REAL admission client takes them as a door read, and sends that host and those facts', async () => {
  const { out } = await read();
  const bodies = [];
  const client = createSellerAdmissionClient({ baseUrl: 'https://backend.zq-example.invalid', authHeaders: () => ({ 'X-API-Key': 'k' }),
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return { status: 404, text: async () => '' }; } });
  const [doorRead] = listingAdmissionReads(out, { brand: 'Zqbrand', variantIds: [V1] });
  assert.deepEqual(await client.liveAdmission({ requestId: 'req-1', doorRead }), { kind: 'off' });
  assert.equal(bodies[0].seller_host, SHOP);
  assert.equal(bodies[0].door_facts.brand_listed, null);
});

for (const [name, variants, want] of [
  ['all in stock', [true, true], true], ['one in stock', [false, true], true], ['none in stock', [false, false], false],
  ['one unknown, none in stock', [false, null], null],
]) {
  test(`admission inputs: ${name}`, async () => {
    const ids = [V1, V2];
    const handlers = door({ lookup: envelope(200, tool(listing(ids.map((n, i) => doorVariant(n, { availability: { available: variants[i] === null ? undefined : variants[i] } }))))) });
    const { out } = await read(handlers, { results: found(ids.map((n) => ({ id: gid(n) }))) });
    const [r] = listingAdmissionReads(out, { brand: 'Zqbrand', variantIds: ids });
    assert.equal(doorReadSnapshot(r).door_facts.brand_in_stock, want);
  });
}

test('admission inputs: two currencies are no currency', async () => {
  const handlers = door({ lookup: envelope(200, tool(listing([doorVariant(V1), doorVariant(V2, { price: { amount: 1, currency: 'SGD' } })]))) });
  const { out } = await read(handlers, { results: found([{ id: gid(V1) }, { id: gid(V2) }]) });
  const [r] = listingAdmissionReads(out, { brand: 'Zqbrand', variantIds: [V1, V2] });
  assert.equal(doorReadSnapshot(r).door_facts.currency, null);
});

for (const [name, change] of [
  ['a copy of the read', (out) => [{ ...out }, { brand: 'Zqbrand', variantIds: [V1] }]],
  ['no brand', (out) => [out, { brand: '  ', variantIds: [V1] }]],
  ['a brand too long', (out) => [out, { brand: 'x'.repeat(201), variantIds: [V1] }]],
  ['no variant', (out) => [out, { brand: 'Zqbrand', variantIds: [] }]],
  ['a variant that was not read', (out) => [out, { brand: 'Zqbrand', variantIds: [V2] }]],
  ['a skip', () => [{ ok: false, skip: 'door_error' }, { brand: 'Zqbrand', variantIds: [V1] }]],
]) {
  test(`admission inputs: ${name} gives none`, async () => {
    const { out } = await read();
    assert.deepEqual(listingAdmissionReads(...change(out)), []);
  });
}

// ── the rules ──────────────────────────────────────────────────────────────────────────────────────────────

for (const [raw, problem] of [
  [undefined, 'link_missing'], ['', 'link_missing'], [42, 'link_missing'],
  ['https://zq-shop.invalid/a b', 'link_unreadable'], ['https://zq-shop.invalid/\\x', 'link_unreadable'],
  [`https://zq-shop.invalid/${'a'.repeat(4096)}`, 'link_unreadable'], ['https://localhost/x', 'link_unreadable'],
  ['http://zq-shop.invalid/', 'link_not_https'], ['https:/zq-shop.invalid/', 'link_not_https'], ['//zq-shop.invalid/', 'link_not_https'],
  ['javascript:alert(1)', 'link_not_https'],
  ['https://u:p@zq-shop.invalid/', 'link_user_info'], ['https://u@zq-shop.invalid/', 'link_user_info'], ['https://@zq-shop.invalid/', 'link_user_info'],
  ['https://zq-shop.invalid:8443/', 'link_port'], ['https://zq-shop.invalid:443/', 'link_port'],
  ['https://127.0.0.1/', 'link_ip'], ['https://0x7f.1/', 'link_ip'], ['https://2130706433/', 'link_ip'], ['https://[::1]/', 'link_ip'],
]) {
  test(`parseLink(${JSON.stringify(raw) && JSON.stringify(raw).slice(0, 60)}) is refused: ${problem}`, () => {
    assert.deepEqual(rules.parseLink(raw), { problem });
  });
}
for (const [raw, host] of [['https://zq-shop.invalid/p', 'zq-shop.invalid'], ['https://ZQ-Shop.invalid./p', 'zq-shop.invalid'],
  ['HTTPS://www.zq-shop.invalid/p?u=a@b.invalid:1', 'www.zq-shop.invalid']]) {
  test(`parseLink(${raw}) is on ${host}`, () => { assert.equal(rules.parseLink(raw).host, host); });
}

for (const [raw, want] of [
  ['https://zq-shop.invalid/products/a?variant=12&_gsid=x&shclid=y&utm_source=z#top', 'https://zq-shop.invalid/products/a?variant=12'],
  ['https://zq-shop.invalid/products/a?_gsid=x', 'https://zq-shop.invalid/products/a'],
  ['https://zq-shop.invalid/products/a?variant=abc', 'https://zq-shop.invalid/products/a'],
  ['https://zq-shop.invalid/products/a?variant=1&variant=2', 'https://zq-shop.invalid/products/a'],
  ['https://zq-shop.invalid/cdn/shop/files/a.jpg?v=1', 'https://zq-shop.invalid/cdn/shop/files/a.jpg'],
  ['http://zq-shop.invalid/a.jpg', null], ['https://u@zq-shop.invalid/a', null],
]) {
  test(`judgeUrl(${raw})`, () => { assert.equal(rules.judgeUrl(raw), want); });
}

for (const [a, b, same] of [['zq-shop.invalid', 'www.zq-shop.invalid', true], ['ZQ-shop.invalid.', 'zq-shop.invalid', true],
  ['zq-shop.invalid', 'm.zq-shop.invalid', false], ['', '', false]]) {
  test(`sameHost(${JSON.stringify(a)}, ${JSON.stringify(b)}) is ${same}`, () => { assert.equal(rules.sameHost(a, b), same); });
}

for (const [raw, kind, id, shape] of [
  ['gid://shopify/ProductVariant/12', 'ProductVariant', '12', 'gid'],
  ['gid://shopify/ProductVariant/12?shcgid=a&shclid=b', 'ProductVariant', '12', 'gid_query'],
  ['12', 'ProductVariant', '12', 'digits'], [12, 'Product', '12', 'digits'],
  ['gid://shopify/Product/12', 'Product', '12', 'gid'],
  ['gid://shopify/Product/12', 'ProductVariant', null, 'other'], ['gid://shopify/ProductVariant/12', 'Product', null, 'other'],
  ['gid://shopify/p/abc', 'Product', null, 'upid'], ['gid://shopify/Product/012', 'Product', null, 'leading_zero'], ['0', 'Product', null, 'leading_zero'],
  ['12?x=1', 'Product', null, 'other'], ['x12', 'Product', null, 'other'], ['123456789012345678901', 'Product', null, 'other'],
  ['', 'Product', null, 'missing'], [null, 'Product', null, 'missing'], [{}, 'Product', null, 'missing'], [-1, 'Product', null, 'missing'],
]) {
  test(`storeId(${JSON.stringify(raw)}, ${kind}) is ${id} (${shape})`, () => { assert.deepEqual(rules.storeId(raw, kind), { id, shape }); });
}
