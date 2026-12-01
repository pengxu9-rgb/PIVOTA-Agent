'use strict';

// THE SHOPIFY GLOBAL CATALOG SHADOW AT THE REAL DOORS (SHOPIFY_GLOBAL_CATALOG_LANE). Through src/server.js:
//   - every door answer is byte-identical with the lane off and in shadow (random ids masked, as the price-log
//     fixture masks them);
//   - in shadow, a partner search on /mcp and on /ucp/mcp each sends ONE catalog search, after the answer; the public
//     read door, the invoke route, REST search and get_offers (no query text) send none;
//   - the log line carries no query.
// The doors are offline (tests/_support/priceLogDoors.cjs). The catalog and its token endpoint are a fake
// globalThis.fetch (the catalog client reads it per call while the relay switch is off); nothing reaches Shopify.

const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPriceLogDoors, QUERY, maskIds } = require('./_support/priceLogDoors.cjs');

const TOKEN_ENDPOINT = 'https://api.shopify.com/auth/access_token';
const CATALOG_ENDPOINT = 'https://catalog.shopify.com/api/ucp/mcp';

const doors = createPriceLogDoors({
  env: {
    SHOPIFY_GLOBAL_CATALOG_LANE_SAMPLE: '1',
    SHOPIFY_CATALOG_CLIENT_ID: 'client-id-fixture',
    SHOPIFY_CATALOG_CLIENT_SECRET: 'client-secret-fixture',
    SHOPIFY_CATALOG_DRAFT_PROFILE_URL: 'https://agent.example/.well-known/ucp-agent-catalog-draft',
  },
});

const catalogCalls = [];
let realFetch;
let shadowDoor;

test.before(async () => {
  await doors.start(test.mock.timers);
  shadowDoor = await import('../mcp-server/src/globalCatalogShadowDoor.js');
  realFetch = globalThis.fetch;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === TOKEN_ENDPOINT) return new Response(JSON.stringify({ access_token: token }), { status: 200 });
    if (u === CATALOG_ENDPOINT) {
      catalogCalls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { products: [
        { id: 'gid://shopify/Product/1', variants: [{ id: 'gid://shopify/ProductVariant/11', eligible: { native_checkout: true },
          checkout_url: 'https://shop-x.example.com/cart/11:1', seller: { domain: 'shop-x.example.com' } }] },
      ] } } }), { status: 200 });
    }
    return realFetch(url, init);
  };
});
test.after(async () => {
  globalThis.fetch = realFetch;
  delete process.env.SHOPIFY_GLOBAL_CATALOG_LANE;
  await doors.stop(test.mock.timers);
});

async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
}

async function sendWith(mode, request) {
  if (mode) process.env.SHOPIFY_GLOBAL_CATALOG_LANE = mode;
  else delete process.env.SHOPIFY_GLOBAL_CATALOG_LANE;
  // A fresh lane per request: Date is frozen here, so one lane's rate bucket would never refill.
  shadowDoor.resetDefaultGlobalCatalogLane({ startJitter: () => 0 });
  catalogCalls.length = 0;
  const out = await doors.send(request, { flag: false });
  await settle();
  const shadowLines = doors.lines.filter((l) => l.event === 'shopify_global_catalog_shadow');
  return { ...out, catalog: [...catalogCalls], shadowLines };
}

// What a failed count needs said: which answer came back, and what the doors sent while it was made.
const evidence = (name, out) => `${name}: status ${out.status}, body ${Buffer.byteLength(String(out.text))} bytes sha256 `
  + `${crypto.createHash('sha256').update(String(out.text)).digest('hex').slice(0, 16)}, loopback calls ${out.headers.length}, `
  + `backend calls ${out.backend.length}, catalog calls ${out.catalog.length}, shadow lines ${out.shadowLines.length}, `
  + `request ids ${JSON.stringify([...new Set(out.lines.map((l) => l.request_id).filter(Boolean))])}`;

const CASES = ['mcp_search', 'ucp_search', 'public_search', 'mcp_get_offers', 'rest_search', 'invoke_overlaid_elsewhere'];

test('every door answers byte for byte the same with the lane off and in shadow', async () => {
  for (const name of CASES) {
    const off = await sendWith('', doors.CASES[name]);
    const shadow = await sendWith('shadow', doors.CASES[name]);
    assert.equal(shadow.status, off.status, name);
    assert.equal(maskIds(shadow.text), maskIds(off.text), name);
    assert.equal(off.catalog.length, 0, `${name}: off sends nothing`);
  }
});

test('in shadow only the partner searches send one catalog search; the log line carries no query', async () => {
  const expected = { mcp_search: 1, ucp_search: 1, public_search: 0, mcp_get_offers: 0, rest_search: 0, invoke_overlaid_elsewhere: 0 };
  for (const name of CASES) {
    const out = await sendWith('shadow', doors.CASES[name]);
    // The answer first: a count is about nothing when the answer did not come from this app.
    assert.equal(out.status, 200, evidence(name, out));
    assert.ok(String(out.text).length > 2, evidence(name, out));
    assert.equal(out.catalog.length, expected[name], evidence(name, out));
    if (expected[name]) {
      assert.equal(out.catalog[0].params.name, 'search_catalog');
      assert.equal(JSON.stringify(out.catalog[0]).includes('catalog_id'), false);
      const lines = doors.lines.filter((l) => l.event === 'shopify_global_catalog_shadow');
      assert.equal(lines.length, 1, name);
      assert.equal(lines[0].reason, 'ok', name);
      assert.equal(lines[0].native_checkout_variants, 1, name);
      assert.equal(JSON.stringify(lines).includes(QUERY), false, `${name}: no query in the line`);
      assert.equal(JSON.stringify(lines).includes('shop-x.example.com'), false, `${name}: no seller domain in the line`);
    }
  }
  assert.equal((await sendWith('shadow', doors.CASES.mcp_search)).catalog[0].params.arguments.catalog.query, QUERY);
});

test('`on` is not a mode: the doors send nothing', async () => {
  for (const name of ['mcp_search', 'ucp_search']) {
    const out = await sendWith('on', doors.CASES[name]);
    assert.equal(out.catalog.length, 0, name);
  }
});
