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
  price_completeness: 'BASE_FARE_FEES_UNVERIFIED', total_verified_amount: null,
  amount_minor: 4250, currency: 'USD', expires_at: checked_at + 100, expiry_source: 'supplier', fees_included: null };
const quoteOnly = { data_mode: 'MOCK', production_ready: false, quote_only: true, transactability_mode: 'QUOTE_ONLY', checkout_enabled: false, selection_ref: null };
const data = { ...quoteOnly, availability_status: 'MOCK_QUOTES_AVAILABLE',
  source: 'evonet_agenzo', environment: 'development', checked_at, quotes: [quote] };
function assertQuoteOnly(result, availability) {
  assert.equal(result.availability_status, availability);
  assert.equal(result.booking_available, false);
  for (const [key, value] of Object.entries(quoteOnly)) assert.equal(result[key], value, key);
}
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
  assert.match(f.client.tools[1].description, /mock data only/i);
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
for (const signal of ['PIVOTA_ENV', 'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'APP_ENV',
  'ENVIRONMENT', 'NODE_ENV', 'DEPLOY_ENV', 'ENV', 'VERCEL_ENV']) {
  test('a conflicting ' + signal + ' hides the tool and blocks upstream access', async () => {
    for (const value of ['production', ' Prod ', 'LIVE', 'sandbox', 'unknown']) {
      const f = fixture();
      f.env[signal] = value;
      const tools = f.client.tools;
      const error = await f.run().then(() => null, e => e.name);
      assert.deepEqual([tools.some(t => t.name === name), error, f.calls.length],
        [false, 'UnknownToolError', 0], signal + ' ' + value);
    }
  });
}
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
test('requests clarification for invalid trip slots and rejects unsolicited data', async () => {
  const f = fixture();
  for (const patch of [{ pickup: 'JFK' }, { dropoff: '1 Example St' }, { passenger_count: '3' }, { passenger_count: 0 },
    { luggage_count: undefined }, { luggage_count: -1 }, { passenger_count: 2.5 }, { passenger_count: 65 },
    { luggage_count: 129 }, { luggage_count: true }, { pickup_local_datetime: args.pickup_time },
    ...['2027-05-12T15:00:00-05:00', '2027-03-14T02:15:00-05:00', '2027-02-29T10:00:00-05:00',
      '2026-12-30T12:00:00-05:00', '2027-01-01T00:00:00Z', '2027-11-07T01:30:00', '2028-01-01T10:00:00-05:00']
      .map(pickup_time => ({ pickup_time }))]) {
    const result = await f.run(patch);
    assert.equal(result.status, 'CLARIFY_REQUIRED');
    assertQuoteOnly(result, 'UNKNOWN');
    assert.deepEqual(result.recommendations, []);
    assert.doesNotMatch(JSON.stringify(result), /Example St|2027-|2026-|2028-/);
  }
  for (const patch of [{ flight_number: 'XX123' }, { phone: 'test' }, { quote_id: 'test' }, { service_type: 'book' },
    { payment_token: 'test' }, { query: 'suitcase' }, { products: [{ sku: 123 }] }, { retail: { query: 'shoes' } },
    { passenger_name: 'Private' }, { pnr: 'ABC123' }, { selection_ref: 'ref' }]) {
    await assert.rejects(f.run(patch), { name: 'ToolValidationError' });
  }
  assert.equal(f.calls.length, 0);
  const a = await f.run({ pickup_time: '2027-11-07T01:30:00-04:00' });
  const b = await f.run({ pickup_time: '2027-11-07T01:30:00-05:00' });
  assert.equal(b.pickup_time - a.pickup_time, 3600);
});
const { pickup_time, ...otherSlots } = args;
const canonicalTrip = { ...otherSlots, pickup_local_datetime: pickup_time };
for (const slot of ['pickup', 'dropoff', 'passenger_count', 'luggage_count', 'pickup_local_datetime']) {
  test('missing ' + slot + ' requires clarification before gateway credentials or supplier reads', async () => {
    const f = fixture({ hop: { headers: () => assert.fail('no credential request') } });
    const input = { ...canonicalTrip };
    delete input[slot];
    const result = await f.client.callTool(name, input, f.session);
    assert.equal(result.status, 'CLARIFY_REQUIRED');
    assertQuoteOnly(result, 'UNKNOWN');
    assert.deepEqual(result.required_fields, [slot]);
    assert.equal(Object.hasOwn(result, 'pickup_time'), false);
    assert.deepEqual(f.calls, []);
  });
}
test('explicit New York local datetime and a confirmed zero bag count project exactly five slots', async () => {
  const f = fixture();
  const result = await f.client.callTool(name, { ...canonicalTrip, luggage_count: 0 }, f.session);
  assertQuoteOnly(result, 'MOCK_QUOTES_AVAILABLE');
  assert.equal(result.pickup_timezone, 'America/New_York');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { pickup: args.pickup, dropoff: args.dropoff, luggage_count: 0,
    passenger_count: 3, pickup_time: Date.parse(pickup_time) / 1000 });
});
test('sorts eligible group fares before expiry and never borrows prices from other vehicles', async () => {
  const quotes = [{ ...quote, passenger_capacity: 2, amount_minor: 1 }, { ...quote, luggage_capacity: 1, amount_minor: 2 },
    { ...quote, expires_at: checked_at, amount_minor: 3 }, { ...quote, amount_minor: 5100 }, quote];
  const f = fixture({ respond: req => Response.json({ ...req, ...data, quotes }) });
  const result = await f.run();
  assert.deepEqual(result.recommendations.map(q => q.amount_minor), [4250, 5100]);
  assertQuoteOnly(result, 'MOCK_QUOTES_AVAILABLE');
  assert.match(result.guidance, /base fare/i);
  assert.match(result.guidance, /Tolls, airport and congestion surcharges, taxes and gratuity are unverified/);
  for (const row of result.recommendations) {
    assert.equal(row.price_completeness, 'BASE_FARE_FEES_UNVERIFIED');
    assert.equal(row.total_verified_amount, null);
    assert.equal(row.fees_included, null);
  }
  assert.equal(result.source, 'T&L supplier E');
  assert.doesNotMatch(JSON.stringify(result), /evonet|agenzo/i);
  assert.equal(result.status, 'test_quotes');
  assert.equal(f.calls[0].init.cache, 'no-store');
  assert.equal(f.calls[0].init.redirect, 'error');
  const none = fixture({ respond: req => Response.json({ ...req, ...data, availability_status: 'NO_MATCHING_MOCK_QUOTES', quotes: [] }) });
  const empty = await none.run();
  assert.equal(empty.status, 'no_matching_quotes');
  assert.equal(empty.source, 'T&L supplier E');
  assertQuoteOnly(empty, 'NO_MATCHING_MOCK_QUOTES');
});
for (const field of ['passenger_capacity', 'luggage_capacity']) {
  test('a cheaper sedan with insufficient ' + field + ' cannot lead a larger eligible vehicle', async () => {
    const sedan = { ...quote, vehicle_class: 'Sedan', [field]: 1, amount_minor: 100 };
    const van = { ...quote, vehicle_class: 'Van', passenger_capacity: 3, luggage_capacity: 2 };
    const f = fixture({ respond: req => Response.json({ ...req, ...data, quotes: [sedan, van] }) });
    assert.deepEqual((await f.run()).recommendations, [van]);
    await assert.rejects(fixture({ respond: req => Response.json({ ...req, ...data, quotes: [sedan] }) }).run(), /could not be verified/);
  });
}
for (const [field, value] of Object.entries({ fees_included: true, total_verified_amount: 4250,
  price_completeness: 'ALL_IN', max_luggage: 0, max_passengers: 1, checkout_enabled: true })) {
  test('rejects contradictory or unauthorized quote detail ' + field, async () => {
    const f = fixture({ respond: req => Response.json({ ...req, ...data, quotes: [{ ...quote, [field]: value }] }) });
    await assert.rejects(f.run(), /could not be verified/);
    assert.equal(f.calls.length, 1);
  });
}
for (const patch of [{ data_mode: 'LIVE' }, { data_mode: undefined },
  { production_ready: true }, { production_ready: undefined }]) {
  test('never exposes a backend response with ambiguous mock flags ' + JSON.stringify(patch, (k, v) => v ?? null), async () => {
    const f = fixture({ respond: req => Response.json({ ...req, ...data, ...patch }) });
    await assert.rejects(f.run(), /could not be verified/);
    assert.equal(f.calls.length, 1);
  });
}
for (const failure of [401, 403, 'timeout']) {
  test('no retries, supplier fallback or previous fare after ' + failure, async () => {
    let available = true;
    const f = fixture({ respond: req => {
      if (available) return Response.json({ ...req, ...data });
      if (failure === 'timeout') throw new DOMException('expired', 'TimeoutError');
      return Response.json({ ...req, ...data }, { status: failure });
    } });
    assert.equal((await f.run()).recommendations.length, 1);
    available = false;
    await assert.rejects(f.run(), { message: 'The mock transfer quote could not be verified.' });
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].url, f.calls[1].url);
  });
}
test('distinguishes empty from invalid, stale, mismatched or sensitive replies and hides diagnostics', async () => {
  for (const patch of [{ source: 'elsewhere' }, { source: 'T&L supplier E' }, { source: 'evonet' },
    { pickup_time: checked_at }, { passenger_count: 4 }, { token: 'secret' },
    { checked_at: checked_at - 61 }, { quote_only: false }, { quotes: Array(6).fill(quote) },
    { availability_status: 'NO_MATCHING_MOCK_QUOTES' }, { transactability_mode: 'BOOK' },
    { checkout_enabled: true }, { selection_ref: 'private' }, { quotes: [] },
    { quotes: [{ ...quote, price_completeness: undefined }] }, { quotes: [{ ...quote, total_verified_amount: undefined }] },
    ...[{ currency: 'EUR' }, { fees_included: true }, { amount_minor: 1.2 }, { expires_at: checked_at },
      { quote_id: 'secret' }, { expires_at: checked_at + 301 }, { vehicle_class: 'call now' }]
      .map(q => ({ quotes: [{ ...quote, ...q }] }))]) {
    await assert.rejects(fixture({ respond: req => Response.json({ ...req, ...data, ...patch }) }).run(),
      { message: 'The mock transfer quote could not be verified.' });
  }
  for (const respond of [() => Response.json({ error: 'secret' }, { status: 403 }),
    () => Response.json({ junk: 'x'.repeat(20000) }), () => { throw Error('secret'); },
    () => new Response('secret', { headers: { 'Content-Type': 'application/json' } })]) {
    await assert.rejects(fixture({ respond }).run(), { message: 'The mock transfer quote could not be verified.' });
  }
});
test('rechecks grant, caller and deadline across both awaited boundaries', async () => {
  let f;
  f = fixture({ hop: { headers: async () => { f.ctx.api_key = 'changed'; return {}; } } });
  await assert.rejects(f.run(), /could not be verified/);
  assert.equal(f.calls.length, 0);
  let ms = now;
  for (const revoke of [() => { f.env.MERCHPAZ_RIDE_QUOTES_ENABLED = '0'; },
    () => { f.session.user_ref = 'other'; }, () => { ms += 7001; }]) {
    f = fixture({ now: () => ms, respond: req => { revoke(); return Response.json({ ...req, ...data }); } });
    await assert.rejects(f.run(), /could not be verified/);
  }
});
