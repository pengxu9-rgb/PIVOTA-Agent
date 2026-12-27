'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHostedCatalogReader } = require('../src/services/hostedCatalogReader');
const { noteGone, resetForTests } = require('../src/services/storefrontProductPage');

const page = 'https://www.seller.example/products/brush';
const id = '123456789';
const gid = 'gid://shopify/ProductVariant/' + id;
const card = Object.freeze({ destination_url: page, source_variant_id: id, currency: 'USD' });
const flags = {
  LIST_ROW_PRICE_AS_OF: 'on', SERVE_LIVE_MERCHANT_PRICE: 'true',
  UCP_LIVE_SEARCH_READ: 'enforce', UCP_LIVE_SEARCH_READ_TOP_K: '8', UCP_LIVE_SEARCH_READ_BUDGET_MS: '1300',
};
const variant = (available = true) => ({
  id: gid, price: { amount: 2595, currency: 'USD' }, availability: { available },
});
const payload = (v = variant()) => ({ products: [{ handle: 'brush', variants: [v] }] });

function fixture({ answer = () => payload(), env = { ...flags }, endpoint, refuse, discover,
  allowed = () => true, admit, envelope, rpcFields } = {}) {
  const calls = [];
  const reader = createHostedCatalogReader({
    env,
    hostGate: { admit(host, kind) { calls.push([kind, host]); admit?.(host); return refuse; } },
    ucpClient: {
      async discoverEndpoint(base) {
        calls.push(['discover', base]);
        discover?.();
        return { status: 200, mcpEndpoint: endpoint || base + '/api/ucp/mcp' };
      },
      async lookupCatalog(url, args) {
        calls.push(['lookup', url, args]);
        const result = await answer(args);
        if (envelope) return { ok: true, status: 200, response: { ...rpcFields, result: envelope(result) } };
        return { ok: true, status: 200, response: { result: {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        } } };
      },
    },
  });
  return { reader, calls, read: (cards = [card], market = 'US', ms = 600) => reader.read(cards, market, ms, allowed) };
}

test('each hosted check uses a fresh country-specific UCP lookup and actual stock, including sold out', async () => {
  let available = true;
  const { reader, calls, read } = fixture({ answer: () => payload(variant(available)) });
  assert.equal(reader.topK, 3);
  assert.equal(reader.liveBudgetMs, 600);
  const start = Date.now();
  const [first] = await read([{ ...card, title: 'private', query: 'private', price: 30, buyer: 'private' }]);
  const at = Date.parse(first.price_as_of);
  assert.ok(at >= start && at <= Date.now());
  assert.deepEqual(first, {
    ...card, price: 25.95, price_source: 'merchant_live', price_as_of: first.price_as_of,
    live_read: {
      source: 'merchant_ucp_lookup_catalog', status: 'verified', market: 'US', currency: 'USD',
      host: 'seller.example', handle: 'brush', variant_id: id, variant_in_stock: true, checked_at: first.price_as_of,
    },
  });
  available = false;
  assert.equal((await read())[0].live_read.variant_in_stock, false);
  const lookup = ['lookup', 'https://www.seller.example/api/ucp/mcp', { ids: [gid], context: { address_country: 'US' } }];
  const admission = ['search', 'www.seller.example'];
  assert.deepEqual(calls, [['discover', 'https://www.seller.example'], admission, lookup, admission, lookup]);
});

test('verified responses bind to the exact card through verifyShortlist, including the www alias', async () => {
  const { verifyShortlist } = await import('../mcp-server/src/recallLive.js');
  const { optionReads } = await import('../mcp-server/src/catalogOptionProof.js');
  const tracked = gid + '?shcgid=abc&shclid=xyz';
  const url = page + '?variant=' + id + '&shcgid=abc&shclid=xyz';
  const item = { source: 'shopify_global_catalog',
    [optionReads]: { options: [{ number: id, tracked, url }], sole: false } };
  const option = { shopify_variant_id: tracked, product_url: url };
  const result = { merchant_domain: 'www.seller.example', catalog_variants: [option] };
  const { reader, calls, read } = fixture();
  await verifyShortlist([{ item, result }], {
    reader: { ...reader, read }, market: 'US', now: Date.now, deadline: Date.now() + 600,
    broker: { health: () => ({}), noteLiveCheck() {} },
  });
  assert.deepEqual(option.price, { amount: 25.95, currency: 'USD' });
  assert.equal(option.availability, 'in_stock');
  assert.equal(result.price, undefined);
  assert.doesNotMatch(JSON.stringify(calls), /shcgid|shclid|products\/brush/);
});

test('one merchant lookup answers a group by variant ID, independent of merchant ordering', async () => {
  const { read, calls } = fixture({ answer: () => ({
    products: [{ handle: 'brush', variants: [
      { ...variant(false), id: gid + '2', price: { amount: 3100, currency: 'USD' } },
      variant(),
    ] }],
  }) });
  const rows = await read([card, { ...card, source_variant_id: id + '2' }]);
  assert.equal(calls.filter(([kind]) => kind === 'lookup').length, 1);
  assert.deepEqual(rows.map(c => [c.source_variant_id, c.price, c.live_read.variant_in_stock]),
    [[id, 25.95, true], [id + '2', 31, false]]);
});

test('serving gates apply on creation, before discovery, after discovery and before returning evidence', async () => {
  for (const [name, value] of Object.entries({
    LIST_ROW_PRICE_AS_OF: 'off', SERVE_LIVE_MERCHANT_PRICE: '0',
    UCP_LIVE_SEARCH_READ: 'shadow', UCP_LIVE_SEARCH_READ_TOP_K: '0',
  })) {
    const env = { ...flags };
    const { read, calls } = fixture({ env });
    env[name] = value;
    assert.equal(fixture({ env }).reader, null);
    assert.deepEqual(await read(), []);
    assert.deepEqual(calls, []);
  }
  const env = { ...flags };
  const revoked = fixture({ env, discover() { env.UCP_LIVE_SEARCH_READ = 'off'; } });
  assert.deepEqual(await revoked.read(), []);
  assert.equal(revoked.calls.length, 1);
  const late = { ...flags };
  const changed = fixture({ env: late, answer() { late.SERVE_LIVE_MERCHANT_PRICE = '0'; return payload(); } });
  assert.deepEqual(await changed.read(), []);
});

test('the grant is mandatory and revocation during discovery prevents sending the variant', async () => {
  let authorized = true;
  const { reader, read, calls } = fixture({
    allowed: () => authorized, discover() { authorized = false; },
  });
  for (const denied of [undefined, () => false, () => 1, () => { throw new Error('unavailable'); }]) {
    assert.deepEqual(await reader.read([card], 'US', 600, denied), []);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await read(), []);
  assert.deepEqual(calls, [['discover', 'https://www.seller.example']]);
});

test('a queued lookup rechecks its own grant inside the slot without affecting the other requests', async () => {
  let release, admitted, grant = true;
  const busy = new Promise(resolve => { release = resolve; });
  const queued = new Promise(resolve => { admitted = resolve; });
  const { reader, calls } = fixture({
    admit(host) { if (host === 'third.example') admitted(); },
    async answer() { await busy; return payload(); },
  });
  const run = (host, allowed) => reader.read([{ ...card, destination_url: 'https://' + host + '/products/brush' }],
    'US', 600, allowed);
  const a = run('first.example', () => true);
  const b = run('second.example', () => true);
  const c = run('third.example', () => grant);
  await queued;
  grant = false;
  release();
  assert.deepEqual((await Promise.all([a, b, c])).map(rows => rows.length), [1, 1, 0]);
  assert.deepEqual(calls.filter(([kind]) => kind === 'lookup').map(([, url]) => new URL(url).hostname),
    ['first.example', 'second.example']);
});

test('merchant MCP representations must agree and a sole structured success is usable', async () => {
  const text = { type: 'text', text: JSON.stringify(payload()) };
  const good = { ucp: { status: 'success' }, ...payload() };
  const different = payload({ ...variant(false), price: { amount: 9988, currency: 'USD' } });
  for (const result of [
    { structuredContent: good }, { structuredContent: good, content: [text] },
    { content: [text, { type: 'json', json: payload() }] },
  ]) assert.equal((await fixture({ envelope: () => result }).read())[0].price, 25.95);
  for (const result of [
    { structuredContent: different, content: [text] },
    { structuredContent: { ...good, ucp: { status: 'error' } }, content: [text] },
    { structuredContent: { ...good, messages: [{ type: 'info', code: 'not_found', content: gid }] }, content: [text] },
    { content: [text, { type: 'json', json: different }] },
    { content: [text, { type: 'text', text: JSON.stringify(payload(variant(false))) }] },
    { isError: true, content: [text] },
    { structuredContent: good, content: [{ type: 'text', text: '{' }] },
  ]) assert.deepEqual(await fixture({ envelope: () => result }).read(), []);
});

test('matching rows cannot override a failed store lookup in any representation', async () => {
  const good = { ...payload(), ucp: { status: 'success' }, success: true, ok: true, status: 'success' };
  const text = value => ({ type: 'text', text: JSON.stringify(value) });
  const check = result => fixture({ envelope: () => result }).read();
  assert.equal((await check({ structuredContent: good, content: [text(good)] }))[0].price, 25.95);
  for (const marker of [{ success: false }, { ok: false }, { status: 'failed' }, { status: 'ERROR' },
    { status: 503 }, { http_status: 429 }, { error_code: 'STORE_BUSY' }, { degraded: true },
    { incomplete: true }, { partial: true }, { ucp: { status: 'error' } }]) {
    const failed = { ...good, ...marker };
    const outer = fixture({ rpcFields: marker, envelope: () => ({ structuredContent: good }) });
    assert.deepEqual(await outer.read(), [], JSON.stringify(marker));
    for (const result of [
      { structuredContent: good, content: [text(failed)] },
      { structuredContent: failed, content: [text(good)] },
      { content: [text(good), { type: 'json', json: failed }] },
      { structuredContent: good, ...marker },
      { content: [text(failed)] },
    ]) assert.deepEqual(await check(result), [], JSON.stringify(marker));
  }
});

test('no requests for held, malformed, ambiguous, oversize, unpriced or expired targets', async () => {
  const { calls, read } = fixture();
  for (const fields of [
    { currency: 'SGD' }, { source_variant_id: '123' }, { transaction_ready: false }, { commerce_suppressed: true },
    { destination_url: page + '?selling_plan=123' }, { destination_url: page + '?variant=' + id },
    { destination_url: 'https://localhost/products/brush' }, { destination_url: page + '.json' },
    { destination_url: 'http://seller.example/products/brush' },
  ]) assert.deepEqual(await read([{ ...card, ...fields }]), []);
  for (const market of ['', 'ZZ', 'uſ', 'SG', ' US ']) assert.deepEqual(await read([card], market), []);
  assert.deepEqual(await read([card, card]), []);
  assert.deepEqual(await read([card], 'US', 0), []);
  assert.deepEqual(await read([1, 2, 3, 4].map(n => ({ ...card, source_variant_id: id + n }))), []);
  assert.deepEqual(calls, []);
});

test('a failed or unrelated merchant lookup never falls back to catalog or page prices', async () => {
  for (const result of [
    payload({ ...variant(), id: gid + '0' }), payload({ ...variant(), id }),
    payload({ ...variant(), price: { amount: 12, currency: 'CAD' } }),
    payload({ ...variant(), price: { amount: 10.25, currency: 'USD' } }),
    payload({ ...variant(), price: { amount: '2595', currency: 'USD' } }),
    payload({ ...variant(), price: { amount: 0, currency: 'USD' } }),
    payload({ ...variant(), availability: { available: 'yes' } }),
    { products: [{ handle: 'blush', variants: [variant()] }] },
    { products: [{ handle: 'brush', variants: [variant(false), variant()] }] },
    { ...payload(), messages: [{ type: 'info', code: 'not_found', content: gid }] },
    { ...payload(), ucp: { status: 'error' } }, { ...payload(), error: true },
  ]) assert.deepEqual(await fixture({ answer: () => result }).read(), []);
  const busy = fixture({ refuse: 'host_budget' });
  assert.deepEqual(await busy.read(), []);
  assert.equal(busy.calls.some(([kind]) => kind === 'lookup'), false);
  const other = fixture({ endpoint: 'https://another.example/api/ucp/mcp' });
  assert.deepEqual(await other.read(), []);
  assert.equal(other.calls.length, 1);
});

test('a storefront known to be gone cannot be revived by the merchant lookup', async t => {
  t.after(resetForTests);
  const { read, calls } = fixture({ answer() { noteGone(page + '.json', 404); return payload(); } });
  assert.deepEqual(await read(), []);
  assert.equal(calls.length, 3);
  assert.deepEqual(await read(), []);
  assert.equal(calls.length, 3);
});

test('the caller’s smaller remaining deadline wins and a late lookup cannot populate a later answer', async () => {
  let count = 0;
  const { read } = fixture({ async answer() {
    if (++count === 1) {
      await new Promise(resolve => setTimeout(resolve, 60));
      return payload();
    }
    return payload(variant(false));
  } });
  assert.deepEqual(await read([card], 'US', 15), []);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal((await read())[0].live_read.variant_in_stock, false);
  assert.equal(count, 2);
});
