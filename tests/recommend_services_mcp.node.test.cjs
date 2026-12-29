'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { createPriceLogDoors, rpc } = require('./_support/priceLogDoors.cjs');
const { requestTo } = require('./_support/loopbackServer.cjs');

const agent = 'agent_0123456789abcdef';
const key = 'ak_live_' + '0f'.repeat(32);
const jwt = 'fixture.signed.token';
const base = 'https://backend.fixture.test';
const name = 'recommend_services';
const doors = createPriceLogDoors({ env: {
  AGENT_AUTH_INTROSPECT_INTERNAL_KEY: 'fixture-only',
  AGENT_AUTH_INTROSPECT_URL: 'https://auth.fixture.test/agent/internal/auth/introspect',
  INVOKE_AUTH_BYPASS_IN_TEST: '0', PIVOTA_API_BASE: base, PIVOTA_ENV: 'test',
  MERCHPAZ_RIDE_QUOTES_ENABLED: '1', MERCHPAZ_RIDE_QUOTE_AGENT_IDS: agent,
  AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1',
} });
const trip = { service_type: 'airport_transfer', pickup: 'JFK_T4', dropoff: 'GRAND_CENTRAL_TERMINAL',
  pickup_time: '2026-10-25T10:00:00-04:00', passenger_count: 2, luggage_count: 2 };
const creds = { 'X-Agent-API-Key': key, 'X-Agent-User-JWT': jwt };
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const calls = [];
const registry = require('../src/services/agentIdentityIssuerRegistry');
const original = registry.createAgentIdentityIssuerRegistry;
const saved = globalThis.fetch;
test.before(async () => {
  registry.createAgentIdentityIssuerRegistry = () => ({
    verifyForAgent: async (token, id) => {
      assert.equal(token, jwt);
      assert.equal(id, agent);
      return { user_ref: 'fixture-traveler', claims: { sub: 'traveler', iss: 'fixture', exp: Date.now() / 1000 + 1200 },
        issuer_binding: { iss: 'fixture', agent_id: agent } };
    },
  });
  await doors.start(test.mock.timers);
  nock('https://auth.fixture.test').persist().post('/agent/internal/auth/introspect')
    .reply(200, { valid: true, is_active: true, agent_id: agent, auth_source: 'api_keys' });
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const checked_at = Math.floor(Date.now() / 1000);
    return Response.json({ source: 'evonet_agenzo', environment: 'development', quote_only: true,
      data_mode: 'MOCK', production_ready: false,
      availability_status: 'MOCK_QUOTES_AVAILABLE', transactability_mode: 'QUOTE_ONLY', checkout_enabled: false, selection_ref: null,
      ...JSON.parse(init.body), checked_at, quotes: [{ vehicle_class: 'Sedan', passenger_capacity: 3,
        price_completeness: 'BASE_FARE_FEES_UNVERIFIED', total_verified_amount: null,
        luggage_capacity: 3, amount_minor: 4900, currency: 'USD', expires_at: checked_at + 120,
        expiry_source: 'local_limit', fees_included: null }] });
  };
});
test.after(async () => {
  registry.createAgentIdentityIssuerRegistry = original;
  globalThis.fetch = saved;
  await doors.stop(test.mock.timers);
});
async function send(body, headers = creds, path = '/mcp') {
  const out = await requestTo(doors.server).post(path).set(headers).send(body);
  return { ...JSON.parse(out.text), cache: out.headers?.['cache-control'] };
}
test('the real native MCP door returns only a development recommendation and no purchase handle', async () => {
  const found = await send(list, { 'X-Agent-API-Key': key });
  assert.equal(found.result?.tools?.filter(t => t.name === name).length, 1);
  const res = await send(rpc(name, trip));
  assert.equal(res.cache, 'private, no-store');
  assert.equal(calls.length, 1, JSON.stringify(res).slice(0, 360));
  const { url, init } = calls[0];
  assert.equal(url, base + '/agent/v2/travel/rides/quotes');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['X-API-Key'], key);
  assert.equal(init.headers['X-Agent-User-JWT'], jwt);
  const { service_type, ...wire } = trip;
  assert.deepEqual(JSON.parse(init.body), { ...wire, pickup_time: Date.parse(trip.pickup_time) / 1000 });
  const result = JSON.parse(res.result.content[0].text);
  assert.equal(result.source, 'T&L supplier E');
  assert.equal(result.recommendations[0].amount_minor, 4900);
  assert.equal(result.recommendations[0].price_completeness, 'BASE_FARE_FEES_UNVERIFIED');
  assert.equal(result.recommendations[0].total_verified_amount, null);
  assert.equal(result.data_mode, 'MOCK');
  assert.equal(result.production_ready, false);
  assert.match(result.guidance, /mock data/i);
  assert.equal(result.availability_status, 'MOCK_QUOTES_AVAILABLE');
  assert.equal(result.transactability_mode, 'QUOTE_ONLY');
  assert.equal(result.checkout_enabled, false);
  assert.equal(result.selection_ref, null);
  assert.equal(result.booking_available, false);
  assert.doesNotMatch(JSON.stringify(res), /signed\.token|fixture-traveler|ak_live_|quote_id|checkout_url|evonet|agenzo/i);
});
test('native MCP clarifies missing or unsupported trip details with no upstream call', async () => {
  const before = calls.length;
  const { pickup_time, ...slots } = trip;
  const canonical = { ...slots, pickup_local_datetime: pickup_time };
  for (const patch of [{ pickup_local_datetime: undefined }, { passenger_count: undefined },
    { luggage_count: undefined }, { pickup: 'JFK_T5' }, { dropoff: 'unknown destination' },
    { pickup_local_datetime: '2026-10-25T10:00:00' }, { pickup_local_datetime: '2026-10-25T10:00:00-05:00' }]) {
    const res = await send(rpc(name, { ...canonical, ...patch }));
    assert.equal(res.cache, 'private, no-store');
    const result = JSON.parse(res.result.content[0].text);
    assert.equal(result.status, 'CLARIFY_REQUIRED');
    assert.deepEqual(result.required_fields, Object.keys(patch));
    assert.equal(result.availability_status, 'UNKNOWN');
    assert.equal(result.data_mode, 'MOCK');
    assert.equal(result.production_ready, false);
    assert.equal(result.checkout_enabled, false);
    assert.equal(result.selection_ref, null);
    assert.equal(result.transactability_mode, 'QUOTE_ONLY');
    assert.doesNotMatch(JSON.stringify(res), /JFK_T5|unknown destination|2026-10/);
  }
  assert.equal(calls.length, before);
  const quote = await send(rpc(name, canonical));
  assert.equal(JSON.parse(quote.result.content[0].text).status, 'test_quotes');
  assert.equal(calls.length, before + 1);
});
test('native MCP refuses cross-domain retail and personal fields without forwarding them', async () => {
  const before = calls.length;
  for (const extra of [{ query: 'private retail phrase' }, { sku: 'private sku' },
    { products: [{ query: 'private retail phrase' }] }, { traveler: 'Private Name' }, { pnr: 'AB12CD' }]) {
    const result = await send(rpc(name, { ...trip, ...extra }));
    assert.equal(result.cache, 'private, no-store');
    assert.doesNotMatch(JSON.stringify(result), /private retail phrase|private sku|Private Name|AB12CD/);
  }
  assert.equal(calls.length, before);
});
test('no upstream call for missing identity, mixed credentials, purchase arguments, UCP or a revoked grant', async () => {
  const before = calls.length;
  for (const headers of [{ 'X-Agent-API-Key': key }, { ...creds, 'X-Buyer-Ref': 'rogue' },
    { ...creds, 'X-Checkout-Token': 'rogue' }, { ...creds, 'Idempotency-Key': 'rogue' },
    { ...creds, 'X-Travel-Payment-Token': 'rogue' }, { ...creds, 'X-Travel-Authorized-Charge-No': 'rogue' },
    { ...creds, 'X-Admin-Key': 'rogue' }, { ...creds, 'X-Internal-Key': 'rogue' }]) {
    await send(rpc(name, trip), headers);
  }
  await send(rpc(name, { ...trip, book: true }));
  await send(rpc(name, trip), creds, '/ucp/mcp');
  delete process.env.MERCHPAZ_RIDE_QUOTE_AGENT_IDS;
  const hidden = await send(list);
  assert.equal(hidden.result.tools.some(t => t.name === name), false);
  await send(rpc(name, trip));
  assert.equal(calls.length, before);
});
