const { generateKeyPairSync } = require('node:crypto');
const request = require('supertest');
const { buildFeedProfile, FEED_PATH } = require('../src/services/ucpFeedProfile');
const { buildUcpBuyerAgentProfile } = require('../src/services/ucpBuyerAgentProfile');
const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'demo' };
const env = {
  UCP_AGENT_SIGNING_KEY_ID: 'demo', UCP_AGENT_SIGNING_PUBLIC_JWK: JSON.stringify(jwk),
  UCP_FEED_PROFILE_URL: 'https://agent.example' + FEED_PATH, UCP_FEED_PROFILE_ENABLED: '1',
  UCP_AGENT_PUBLISH_JWKS: '1',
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
  try {
    delete process.env.UCP_FEED_PROFILE_ENABLED;
    await request(app).get(FEED_PATH).expect(404);
    Object.assign(process.env, env);
    const res = await request(app).get(FEED_PATH).set('Host', 'other.example').expect(200);
    expect(res.body.ucp.profile_url).toBe(env.UCP_FEED_PROFILE_URL);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    delete process.env.UCP_AGENT_SIGNING_PUBLIC_JWK;
    await request(app).get(FEED_PATH).expect(503);
  } finally {
    for (const key of Object.keys(env)) {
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
  const { FEED_CAPABILITIES } = require('../src/services/ucpFeedProfile');
  const p = buildFeedProfile(env);
  expect(Object.keys(p.ucp.capabilities)).toEqual([...FEED_CAPABILITIES]);
  expect(p.agent.completes_payment).toBe(false);
  expect(JSON.stringify(p)).not.toMatch(/checkout|payment_handler"|ap2|shop_pay|tokenizer/i);
});
