'use strict';

// SEARCH_OVERDUE_LIVE_READ through the two real partner doors, the real invoke route and the real store reader. Only the
// backend, the store and the clock are stand-ins. The backend's row is the one it really sends (see
// search_overdue_read.node.test.cjs), pointed at the stand-in store.
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { createPriceLogDoors, REAL_LOOPBACK_QUERY, AGENT_META, rpc } = require('./_support/priceLogDoors.cjs');
const { requestTo } = require('./_support/loopbackServer.cjs');
const rows = require('./fixtures/search_live_lookup_rows.json');

const AGENT = 'agent_0123456789abcdef';
const KEY = 'ak_live_' + 'cd'.repeat(32);
const FLAG = 'SEARCH_OVERDUE_LIVE_READ';
// The stand-in store's one option (_support/priceLogDoors.cjs): product `tint`, 23.00 USD, in stock.
const STORE = 'store.price-log.test';
const VARIANT = '43734829564039';
let page = [];
let asked = [];
let inStock = true;
nock('http://backend.price-log.test').persist().post(/^\/agent\/v2\/products\/search/).reply(200, (uri, body) => {
  asked.push(body.include_live_lookup);
  // The backend sends the lookup only when it is asked for.
  const listed = typeof page === 'function' ? page(asked.length) : page;
  return { status: 'success', total: listed.length, products: listed.map(({ live_lookup, ...row }) => (body.include_live_lookup === true && live_lookup ? { ...row, live_lookup } : row)) };
});

const doors = createPriceLogDoors({ env: {
  PIVOTA_API_KEY: KEY, AGENT_AUTH_SERVICE_FALLBACK_AGENT_ID: AGENT, INVOKE_AUTH_BYPASS_IN_TEST: '0',
  SEARCH_AMBIGUITY_GATE_ENABLED: 'false', SERVE_LIVE_MERCHANT_PRICE: 'true', UCP_LIVE_SEARCH_READ: 'enforce',
}, storeStock: () => inStock });
let pageReads = 0;
doors.app._debug.useSearchOverlayFetchForTest(async () => { pageReads += 1; throw new Error('offline'); });
test.before(async () => doors.start(test.mock.timers));
test.after(async () => doors.stop(test.mock.timers));

/** One listing at the stand-in store. */
function listing(kind, id, options = [VARIANT]) {
  const row = JSON.parse(JSON.stringify(rows[kind]));
  row.product_id = row.dedupe_group_id = id;
  row.canonical_title = `USB Charging Cable ${id}`;
  for (const offer of row.offers) if (kind === 'overdue') offer.variant_id = id;
  if (kind === 'overdue') row.variants = [{ variant_id: id, variant_attributes: {} }];
  row.live_lookup = { currency: 'USD', url: `https://${STORE}/products/tint`, options: options.map((v) => ({ lookup_variant_id: v, title: '' })) };
  return row;
}
const PAGE = () => [listing('overdue', 'one-option'), listing('fresh', 'fresh'), listing('overdue', 'one-unknown', [VARIANT, '43734829564040'])];

async function search(door, { market = 'US', ...extra } = {}) {
  asked = []; pageReads = 0;
  const args = door === 'ucp'
    ? { meta: AGENT_META, catalog: { query: REAL_LOOPBACK_QUERY, ...(market ? { context: { address_country: market } } : {}), ...extra } }
    : { query: REAL_LOOPBACK_QUERY, ...(market ? { market } : {}), ...extra };
  const answer = await doors.send(() => requestTo(doors.server).post(door === 'ucp' ? '/ucp/mcp' : '/mcp')
    .set('X-Agent-API-Key', KEY).send(rpc('search_catalog', args)), { flag: false });
  assert.equal(answer.status, 200, answer.text);
  assert.doesNotMatch(answer.text, /live_lookup|lookup_variant_id|live_read/, 'nothing internal leaves');
  return { out: JSON.parse(JSON.parse(answer.text).result.content[0].text), ...answer };
}
const byId = (out) => Object.fromEntries(out.products.map((p) => [p.product_id || p.id, p]));
const lineOf = (answer) => answer.lines.filter((l) => l.event === 'search_overdue_live_read');
async function withFlag(value, fn) {
  if (value === undefined) delete process.env[FLAG]; else process.env[FLAG] = value;
  try { return await fn(); } finally { delete process.env[FLAG]; }
}

test('off: the backend is not asked, no store is read and both doors answer as today', async () => {
  page = PAGE();
  const mcp = await search('mcp');
  const ucp = await search('ucp');
  assert.equal(mcp.merchant.length + ucp.merchant.length + pageReads, 0);
  assert.equal(byId(mcp.out)['one-option'].price, undefined);
  assert.equal(byId(mcp.out)['one-option'].commerce_verification.required, true);
  assert.deepEqual(Object.keys(byId(ucp.out)), ['fresh']);
  assert.ok(ucp.out.messages.some((m) => m.code === 'products.deferred_live_quote_required'));
  assert.deepEqual(lineOf(mcp), []);
  assert.deepEqual(asked, [undefined]);
});

test('on: /mcp shows the store price of a listing whose every option answered, and leaves the other as it was', async () => {
  page = PAGE();
  const off = await search('mcp');
  await withFlag('on', async () => {
    const on = await search('mcp');
    assert.deepEqual(asked, [true]);
    const row = byId(on.out)['one-option'];
    assert.equal(Number(row.price), 23);
    assert.equal(row.currency, 'USD');
    assert.equal(row.in_stock, true);
    assert.deepEqual(row.commerce_verification, { required: false, status: 'live_verified', reasons: [], price_trusted: true, availability_trusted: true });
    assert.equal(byId(on.out)['one-unknown'].commerce_verification.required, true);
    assert.equal(byId(on.out)['one-unknown'].price, undefined);
    assert.equal(Number(byId(on.out).fresh.price), Number(byId(off.out).fresh.price), 'a fresh listing is not read');
    const [line] = lineOf(on);
    assert.deepEqual({ ...line, ms: 0, msg: 0 }, { event: 'search_overdue_live_read', market: 'US', overdue: 2, readable: 2, asked: 2, filled: 1, partly_answered: 1, unanswered: 0, ms: 0, msg: 0 });
  });
});

test('on: /ucp/mcp publishes the listing it leaves out today', async () => {
  await withFlag('on', async () => {
    page = PAGE();
    const { out } = await search('ucp');
    assert.deepEqual(Object.keys(byId(out)), ['one-option', 'fresh']);
    assert.match(JSON.stringify(byId(out)['one-option']), /"amount":2300,"currency":"USD"/);
    assert.ok(out.messages.some((m) => m.code === 'products.deferred_live_quote_required'), 'the unanswered one is still said');
  });
});

test('on, for a buyer who named no market: the store is asked for the US the search was served as', async () => {
  await withFlag('on', async () => {
    page = PAGE();
    const { out, lines } = await search('mcp', { market: null });
    assert.equal(Number(byId(out)['one-option'].price), 23);
    assert.equal(lineOf({ lines })[0].market, 'US');
  });
});

test('on, and no store is read: a later page, a price limit, store prices switched off', async () => {
  await withFlag('on', async () => {
    page = PAGE();
    for (const extra of [{ page: 2 }, { price_max: 40 }]) {
      const { out, merchant } = await search('mcp', extra);
      assert.equal(merchant.length + pageReads, 0, JSON.stringify(extra));
      assert.equal(byId(out)['one-option'].commerce_verification.required, true);
    }
    process.env.SERVE_LIVE_MERCHANT_PRICE = 'false';
    try {
      const { out, merchant } = await search('ucp');
      assert.equal(merchant.length + pageReads, 0);
      assert.deepEqual(asked, [undefined]);
      assert.deepEqual(Object.keys(byId(out)), ['fresh']);
    } finally { process.env.SERVE_LIVE_MERCHANT_PRICE = 'true'; }
  });
});

const inContext = (ctx, fn) => doors.app._debug.__agentCheckoutStrict.runInInvokeAuthContextForTest(ctx, fn);

test('a listing only the second, wider backend request finds is checked too', async () => {
  const invoke = async () => {
    asked = [];
    const res = await requestTo(doors.server).post('/agent/shop/v1/invoke').set('X-Agent-API-Key', KEY)
      .send({ operation: 'find_products_multi', payload: { search: { query: 'usb charging cable expansion probe', market: 'US' } } });
    assert.equal(res.status, 200);
    return res.body.products.find((p) => p.product_id === 'one-option');
  };
  page = (request) => (request === 1 ? PAGE().slice(1, 2) : PAGE().slice(0, 1));
  assert.notEqual((await invoke()).commerce_verification.status, 'live_verified');
  assert.deepEqual(asked, [undefined, undefined]);
  await withFlag('on', async () => {
    const row = await invoke();
    assert.deepEqual(asked, [true, true]);
    assert.deepEqual([row.commerce_verification.status, row.price, row.currency], ['live_verified', '23', 'USD']);
  });
});

test('our own test traffic and a listed recall search never start this read', async () => {
  await withFlag('on', async () => {
    const answer = { products: [listing('overdue', 'one-option')] };
    const call = () => doors.app._debug.withOverdueRowsRead(answer, { market: 'US' });
    assert.notEqual(await inContext({ synthetic: false }, call), answer);
    assert.equal(await inContext({ synthetic: true }, call), answer);
    const recall = require('../src/services/recallProjection');
    const { kernelSearchHopHeaders } = require('../src/invokeEgress');
    const loopback = 'http://127.0.0.1:8080/agent/shop/v1/invoke';
    await recall.run(new WeakMap(), async () => {
      const hop = Object.fromEntries(Object.entries(kernelSearchHopHeaders()).map(([k, v]) => [k.toLowerCase(), v]));
      const ctx = recall.requestContext({ socket: { remoteAddress: '127.0.0.1' }, headers: { ...recall.hopHeaders(loopback), ...hop } });
      assert.equal(await inContext(ctx, call), answer);
    });
  });
});

test('a price limit in the buyer’s own words also leaves the rows alone', async () => {
  await withFlag('on', async () => {
    const answer = { products: [listing('overdue', 'one-option')] };
    assert.equal(await doors.app._debug.withOverdueRowsRead(answer, { market: 'US' }, { queryText: 'usb cable under $20' }), answer);
  });
});

test('a buyer who wants items in stock is not shown one the store says is sold out', async () => {
  await withFlag('on', async () => {
    page = PAGE().slice(0, 2);
    inStock = false;
    try {
      const all = byId((await search('mcp')).out);
      assert.equal(all['one-option'].in_stock, false);
      assert.deepEqual(Object.keys(byId((await search('mcp', { in_stock_only: true })).out)), ['fresh']);
    } finally { inStock = true; }
    assert.deepEqual(Object.keys(byId((await search('mcp', { in_stock_only: true })).out)), ['one-option', 'fresh']);
  });
});
