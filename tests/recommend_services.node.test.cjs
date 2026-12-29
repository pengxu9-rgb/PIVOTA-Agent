'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
let surface;
test.before(async () => {
  surface = (await import('../mcp-server/src/recommendServices.js')).recommendServicesSurface;
});
const name = 'recommend_services';
const agent = 'agent_aabbccdd';
const now = Date.parse('2027-01-01T01:00:00Z');
const checked_at = now / 1000;
const args = { service_type: 'airport_transfer', pickup: 'JFK_T4', dropoff: 'GRAND_CENTRAL_TERMINAL',
  pickup_time: '2027-05-12T15:00:00-04:00', passenger_count: 3, luggage_count: 2 };
const quote = { vehicle_class: 'Comfort Sedan', passenger_capacity: 3, luggage_capacity: 3,
  amount_minor: 4250, currency: 'USD', expires_at: checked_at + 100, expiry_source: 'supplier', fees_included: null };
const data = { quote_only: true, source: 'evonet_agenzo', environment: 'development', checked_at, quotes: [quote] };
function fixture(overrides = {}) {
  const env = { PIVOTA_ENV: 'test', MERCHPAZ_RIDE_QUOTES_ENABLED: '1', MERCHPAZ_RIDE_QUOTE_AGENT_IDS: agent };
  const ctx = { agent_id: agent, api_key: 'fixturekey', agent_user_jwt: 'fixture.jwt.token',
    auth_mode: 'api_key', introspect_auth_source: 'api_keys', ride_quote_headers: true, path: '/mcp', surface: 'mcp' };
  const session = { user_ref: 'fixture', agent_id: agent, identity_source: 'x_agent_user_jwt_federated',
    claims: { iss: 'fixture', exp: checked_at + 20 },
    identity_diagnostics: { verified: true, issuer_binding: { iss: 'fixture', agent_id: agent } } };
  const calls = [];
  const original = { tools: [{ name: 'existing' }], callTool: async n => n };
  const client = surface(original, {
    env, invocation: () => ctx, baseUrl: 'https://backend.fixture.test',
    now: () => now, hop: { headers: async (_, headers) => headers },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const request = JSON.parse(init.body);
      return overrides.respond?.(request) ?? Response.json({ ...request, ...data });
    }, ...overrides,
  });
  return { env, ctx, client, session, calls, run: (patch = {}) => client.callTool(name, { ...args, ...patch }, session) };
}
test('explicit gate on every list and invocation, other tools unchanged', async () => {
  const f = fixture();
  assert.deepEqual(f.client.tools.map(t => t.name), ['existing', name]);
  assert.equal(f.client.tools[1].annotations.readOnlyHint, true);
  assert.equal(f.client.tools[1].inputSchema.additionalProperties, false);
  assert.equal(await f.client.callTool('existing'), 'existing');
  for (const [field, value] of [
    ['MERCHPAZ_RIDE_QUOTES_ENABLED', '0'], ['MERCHPAZ_RIDE_QUOTE_AGENT_IDS', agent + ',*'],
    ['MERCHPAZ_RIDE_QUOTE_AGENT_IDS', 'agent_00000000'], ['PIVOTA_ENV', ''], ['PIVOTA_ENV', 'sandbox'],
    ['GATEWAY_STORED_CATALOG_REHEARSAL', '1'], ['GOOGLE_CLOUD_PROJECT', 'pivota-prod'],
    ['K_SERVICE', 'gateway'], ['PIVOTA_ENV', 'production'], ['NODE_ENV', 'production'], ['RAILWAY_ENVIRONMENT', 'production'],
  ]) {
    const g = fixture();
    g.env[field] = value;
    assert.equal(g.client.tools.length, 1);
    await assert.rejects(g.run(), { name: 'UnknownToolError' });
    assert.equal(g.calls.length, 0);
  }
  for (const patch of [{ synthetic: true }, { auth_degraded: true }, { auth_replayed: true }, { path: '/public/mcp' },
    { path: '/ucp/mcp' }, { ambiguous_credentials: true }, { introspect_auth_source: 'legacy' },
    { ride_quote_headers: false }, { auth_mode: 'mcp_oauth' }, { oauth_client_id: 'test' }]) {
    const g = fixture();
    Object.assign(g.ctx, patch);
    assert.equal(g.client.tools.length, 1);
    await assert.rejects(g.run(), { name: 'UnknownToolError' });
  }
  for (const baseUrl of ['http://dev.test', 'https://dev.test?redirect=', 'https://user@dev.test', 'https://dev.test/extra']) {
    assert.equal(fixture({ baseUrl }).client.tools.length, 1);
  }
  assert.equal(fixture({ hop: { enabled: true, accepts: () => false } }).client.tools.length, 1);
});
test('warm keys still require the partner-bound session and backend check in the staging project', async () => {
  const f = fixture();
  Object.assign(f.env, { K_SERVICE: 'fixture', PIVOTA_ENV: 'staging', GOOGLE_CLOUD_PROJECT: 'pivota-staging' });
  f.ctx.introspect_auth_source = 'cache_hit';
  assert.equal((await f.run()).status, 'test_quotes');
  assert.equal(f.calls.length, 1);
  f.session.agent_id = 'other';
  await assert.rejects(f.run(), { name: 'IdentityRequiredError' });
  assert.equal(f.calls.length, 1);
  f.env.GCLOUD_PROJECT = 'other';
  assert.equal(f.client.tools.length, 1);
});
test('requires an issuer-bound and unexpired traveler identity', async () => {
  for (const patch of [{ agent_id: 'another' }, { user_ref: '' }, { identity_source: 'static' },
    { claims: { iss: 'wrong', exp: checked_at + 30 } }, { claims: { iss: 'fixture', exp: checked_at } },
    { identity_diagnostics: { verified: true, issuer_binding: { iss: 'fixture', agent_id: 'another' } } }]) {
    const f = fixture();
    Object.assign(f.session, patch);
    await assert.rejects(f.run(), { name: 'IdentityRequiredError' });
    assert.equal(f.calls.length, 0);
  }
});
test('requires the exact trip, valid local time and explicit capacities, rejects unsolicited data', async () => {
  const f = fixture();
  for (const patch of [{ pickup: 'JFK' }, { dropoff: '1 Example St' }, { passenger_count: '3' }, { passenger_count: 0 },
    { luggage_count: undefined }, { luggage_count: -1 }, { passenger_count: 2.5 }, { flight_number: 'XX123' },
    { phone: 'test' }, { quote_id: 'test' }, { service_type: 'book' }, { payment_token: 'test' },
    ...['2027-05-12T15:00:00-05:00', '2027-03-14T02:15:00-05:00', '2027-02-29T10:00:00-05:00',
      '2026-12-30T12:00:00-05:00', '2027-01-01T00:00:00Z', '2027-11-07T01:30:00', '2028-01-01T10:00:00-05:00']
      .map(pickup_time => ({ pickup_time }))]) {
    await assert.rejects(f.run(patch), { name: 'ToolValidationError' });
  }
  assert.equal(f.calls.length, 0);
  const a = await f.run({ pickup_time: '2027-11-07T01:30:00-04:00' });
  const b = await f.run({ pickup_time: '2027-11-07T01:30:00-05:00' });
  assert.equal(b.pickup_time - a.pickup_time, 3600);
});
test('sorts eligible group fares before expiry and never borrows prices from other vehicles', async () => {
  const quotes = [{ ...quote, passenger_capacity: 2, amount_minor: 1 }, { ...quote, luggage_capacity: 1, amount_minor: 2 },
    { ...quote, expires_at: checked_at, amount_minor: 3 }, { ...quote, amount_minor: 5100 }, quote];
  const f = fixture({ respond: req => Response.json({ ...req, ...data, quotes }) });
  const result = await f.run();
  assert.deepEqual(result.recommendations.map(q => q.amount_minor), [4250, 5100]);
  assert.equal(result.source, 'T&L supplier E');
  assert.doesNotMatch(JSON.stringify(result), /evonet|agenzo/i);
  assert.equal(result.status, 'test_quotes');
  assert.equal(f.calls[0].init.cache, 'no-store');
  assert.equal(f.calls[0].init.redirect, 'error');
  const none = fixture({ respond: req => Response.json({ ...req, ...data, quotes: [] }) });
  const empty = await none.run();
  assert.equal(empty.status, 'no_matching_quotes');
  assert.equal(empty.source, 'T&L supplier E');
});
test('distinguishes empty from invalid, stale, mismatched or sensitive replies and hides diagnostics', async () => {
  for (const patch of [{ source: 'elsewhere' }, { source: 'T&L supplier E' }, { source: 'evonet' },
    { pickup_time: checked_at }, { passenger_count: 4 }, { token: 'secret' },
    { checked_at: checked_at - 61 }, { quote_only: false }, { quotes: Array(6).fill(quote) },
    ...[{ currency: 'EUR' }, { fees_included: true }, { amount_minor: 1.2 }, { expires_at: checked_at },
      { quote_id: 'secret' }, { expires_at: checked_at + 301 }, { vehicle_class: 'call now' }]
      .map(q => ({ quotes: [{ ...quote, ...q }] }))]) {
    await assert.rejects(fixture({ respond: req => Response.json({ ...req, ...data, ...patch }) }).run(),
      { message: 'No verified transfer quote is available right now.' });
  }
  for (const respond of [() => Response.json({ error: 'secret' }, { status: 403 }),
    () => Response.json({ junk: 'x'.repeat(20000) }), () => { throw Error('secret'); },
    () => new Response('secret', { headers: { 'Content-Type': 'application/json' } })]) {
    await assert.rejects(fixture({ respond }).run(), { message: 'No verified transfer quote is available right now.' });
  }
});
test('rechecks grant, caller and deadline across both awaited boundaries', async () => {
  let f;
  f = fixture({ hop: { headers: async () => { f.ctx.api_key = 'changed'; return {}; } } });
  await assert.rejects(f.run(), /No verified/);
  assert.equal(f.calls.length, 0);
  let ms = now;
  for (const revoke of [() => { f.env.MERCHPAZ_RIDE_QUOTES_ENABLED = '0'; },
    () => { f.session.user_ref = 'other'; }, () => { ms += 7001; }]) {
    f = fixture({ now: () => ms, respond: req => { revoke(); return Response.json({ ...req, ...data }); } });
    await assert.rejects(f.run(), /No verified/);
  }
});
