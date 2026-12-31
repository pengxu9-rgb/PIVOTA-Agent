const { generateKeyPairSync } = require('node:crypto');
const request = require('supertest');
const {
  buildFeedProfile,
  buildAgentFeedProfile,
  FEED_PATH,
  AGENT_FEED_PATH,
  FEED_CAPABILITIES,
} = require('../src/services/ucpFeedProfile');
const { buildUcpBuyerAgentProfile } = require('../src/services/ucpBuyerAgentProfile');
const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'demo' };
const { publicKey: chancePub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const chanceJwk = { ...chancePub.export({ format: 'jwk' }), kid: 'chanceai-key-1', use: 'sig' };
const env = {
  UCP_AGENT_SIGNING_KEY_ID: 'demo', UCP_AGENT_SIGNING_PUBLIC_JWK: JSON.stringify(jwk),
  UCP_FEED_PROFILE_URL: 'https://agent.example' + FEED_PATH, UCP_FEED_PROFILE_ENABLED: '1',
  UCP_AGENT_PUBLISH_JWKS: '1',
};
const chanceRegistration = {
  slug: 'chanceai',
  display_name: 'Chance AI',
  profile_url: 'https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai',
  enabled: true,
  version: 'draft',
  key_id: 'chanceai-key-1',
  public_jwk: chanceJwk,
};
const agentEnv = {
  ...env,
  UCP_AGENT_FEED_PROFILES_ENABLED: '1',
  UCP_AGENT_FEED_PROFILES_JSON: JSON.stringify([
    chanceRegistration,
    {
      slug: 'disabledagent',
      display_name: 'Disabled Agent',
      profile_url: 'https://ucp.pivota.cc/.well-known/ucp-agent-feed/disabledagent',
      enabled: false,
    },
  ]),
};

test('separate read-only profile, shared public identity, production profile unchanged', () => {
  const base = buildUcpBuyerAgentProfile({ signingKeys: [jwk] });
  const p = buildFeedProfile(env);
  expect(p.ucp.version).toBe('draft');
  expect(p.ucp.services['dev.ucp.shopping'][0].transport).toBe('rest');
  expect(p.keys).toEqual(p.signing_keys);
  expect(p.keys).toEqual(base.signing_keys);
  expect(Object.keys(p.ucp.capabilities)).toEqual(['dev.ucp.common.feed', 'dev.ucp.shopping.catalog.feed']);
  expect(p.ucp.capabilities['dev.ucp.shopping.catalog.feed'][0].extends).toBe('dev.ucp.common.feed');
  expect(p.ucp.capabilities['dev.ucp.common.feed'][0].config).toBeUndefined();
  expect(p.ucp.payment_handlers).toEqual({});
  expect(base.ucp.capabilities['dev.ucp.common.feed']).toBeUndefined();
});

test.each([
  { UCP_AGENT_SIGNING_KEY_ID: 'missing' },
  { UCP_AGENT_SIGNING_PUBLIC_JWK: JSON.stringify({ ...jwk, d: 'private' }) },
  { UCP_FEED_PROFILE_URL: 'http://agent.example' + FEED_PATH },
  { UCP_AGENT_PUBLISH_JWKS: '0' },
  { UCP_FEED_PROFILE_VERSION: 'v1' },
  { UCP_FEED_PROFILE_VERSION: '2026-4-8' },
])('refuses invalid configuration %#', override => {
  expect(() => buildFeedProfile({ ...env, ...override })).toThrow();
});

test('public route is opt-in, never echoes Host, fails closed on missing key', async () => {
  jest.doMock('../src/auroraBff/routes', () => ({ mountAuroraBffRoutes: () => {}, __internal: {} }));
  const app = require('../src/server');
  const saved = { ...process.env };
  const managedKeys = [
    ...Object.keys(env),
    'UCP_AGENT_FEED_PROFILES_ENABLED',
    'UCP_AGENT_FEED_PROFILES_JSON',
  ];
  try {
    delete process.env.UCP_FEED_PROFILE_ENABLED;
    delete process.env.UCP_AGENT_FEED_PROFILES_ENABLED;
    await request(app).get(FEED_PATH).expect(404);
    await request(app).get(`${FEED_PATH}/chanceai`).expect(404);
    Object.assign(process.env, env);
    const res = await request(app).get(FEED_PATH).set('Host', 'other.example').expect(200);
    expect(res.body.ucp.profile_url).toBe(env.UCP_FEED_PROFILE_URL);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    // Enabling base feed profile does not enable per-Agent profiles.
    await request(app).get(`${FEED_PATH}/chanceai`).expect(404);

    // Enable per-Agent profiles independently of base feed profile.
    delete process.env.UCP_FEED_PROFILE_ENABLED;
    process.env.UCP_AGENT_FEED_PROFILES_ENABLED = '1';
    process.env.UCP_AGENT_FEED_PROFILES_JSON = agentEnv.UCP_AGENT_FEED_PROFILES_JSON;
    await request(app).get(FEED_PATH).expect(404);
    const agentRes = await request(app)
      .get(`${FEED_PATH}/chanceai`)
      .set('Host', 'spoofed.example')
      .expect(200);
    expect(agentRes.body.ucp.profile_url).toBe(chanceRegistration.profile_url);
    expect(agentRes.body.agent).toEqual({
      name: 'Chance AI',
      slug: 'chanceai',
      role: 'buyer_agent',
      completes_payment: false,
      requested_scopes: [...FEED_CAPABILITIES],
    });
    expect(agentRes.body.keys).toEqual([chanceJwk]);
    expect(agentRes.body.signing_keys).toEqual([chanceJwk]);
    expect(agentRes.body.ucp.payment_handlers).toEqual({});
    expect(Object.keys(agentRes.body.ucp.capabilities)).toEqual([...FEED_CAPABILITIES]);
    expect(JSON.stringify(agentRes.body)).not.toMatch(/lookup|checkout|payment_handler"|ap2|shop_pay|tokenizer/i);
    expect(agentRes.headers['cache-control']).toBe('public, max-age=300');

    // Unknown, disabled, or malformed slug fails closed with 404.
    await request(app).get(`${FEED_PATH}/disabledagent`).expect(404);
    await request(app).get(`${FEED_PATH}/unknownagent`).expect(404);
    await request(app).get(`${FEED_PATH}/BadSlug`).expect(404);

    // Malformed registry fails closed with 503 no-store.
    process.env.UCP_AGENT_FEED_PROFILES_JSON = '{bad json';
    const badRes = await request(app).get(`${FEED_PATH}/chanceai`).expect(503);
    expect(badRes.headers['cache-control']).toBe('no-store');
    expect(badRes.body).toEqual({ error: 'feed_profile_unavailable' });

    // Base profile missing key still returns 503.
    process.env.UCP_FEED_PROFILE_ENABLED = '1';
    delete process.env.UCP_AGENT_SIGNING_PUBLIC_JWK;
    await request(app).get(FEED_PATH).expect(503);
  } finally {
    for (const key of managedKeys) {
      if (saved[key] == null) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}, 30000);

test('version follows the partner validator: draft by default, or one date everywhere', () => {
  const dated = buildFeedProfile({ ...env, UCP_FEED_PROFILE_VERSION: '2026-04-08' });
  const versions = [dated.ucp.version, dated.ucp.services['dev.ucp.shopping'][0].version,
    ...Object.values(dated.ucp.capabilities).map(c => c[0].version)];
  expect(new Set(versions)).toEqual(new Set(['2026-04-08']));
  expect(buildFeedProfile(env).ucp.version).toBe('draft');
});

test('declares only the read-only feed capabilities and never a payment one', () => {
  const p = buildFeedProfile(env);
  expect(Object.keys(p.ucp.capabilities)).toEqual([...FEED_CAPABILITIES]);
  expect(p.agent.completes_payment).toBe(false);
  expect(JSON.stringify(p)).not.toMatch(/checkout|payment_handler"|ap2|shop_pay|tokenizer/i);
  expect(AGENT_FEED_PATH).toBe(`${FEED_PATH}/:slug`);
});

test.each([
  ['duplicate slugs', [chanceRegistration, chanceRegistration]],
  ['private key material', [{ ...chanceRegistration, public_jwk: { ...chanceJwk, d: 'secret' } }]],
  ['wrong path for slug', [{ ...chanceRegistration, profile_url: 'https://ucp.pivota.cc/.well-known/ucp-agent-feed/other' }]],
  ['http profile URL', [{ ...chanceRegistration, profile_url: 'http://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai' }]],
  ['query on profile URL', [{ ...chanceRegistration, profile_url: 'https://ucp.pivota.cc/.well-known/ucp-agent-feed/chanceai?x=1' }]],
  ['mismatched key_id', [{ ...chanceRegistration, key_id: 'other-kid' }]],
  ['bad version', [{ ...chanceRegistration, version: 'v2' }]],
  ['disabled registration', [{ ...chanceRegistration, enabled: false }]],
])('agent profile fails closed on %s', (_, list) => {
  expect(() => buildAgentFeedProfile('chanceai', {
    ...agentEnv,
    UCP_AGENT_FEED_PROFILES_JSON: JSON.stringify(list),
  })).toThrow();
});

test('agent profile fails closed when UCP_AGENT_PUBLISH_JWKS is off', () => {
  expect(() => buildAgentFeedProfile('chanceai', {
    ...agentEnv,
    UCP_AGENT_PUBLISH_JWKS: '0',
  })).toThrow(/signing keys are not published/);
});
