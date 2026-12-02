'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const pilot = require('../src/agenpas/cardSetup');

const now = 1796200000000;
const sub = 'u_0123456789abcdef';
const env = {
  BUYER_CARD_ENROLLMENT_ENABLED: 'true',
  BUYER_CARD_ENROLLMENT_USER_SHA256: createHash('sha256').update(sub).digest('hex'),
  BUYER_CARD_ENROLLMENT_UNTIL: String(now / 1000 + 600),
  AGENPAS_ENABLED: '1', AGENPAS_PUBLIC_BASE_URL: 'https://pay.agenpaz.com',
  MCP_OAUTH_RESOURCE: 'https://commerce.mcp.pivota.cc/mcp',
};

test('one bounded UTC window and an exact lowercase SHA-256 are required', () => {
  assert.equal(pilot.configured(env, now), true);
  for (const remaining of [-1, 0, 86401]) {
    assert.equal(pilot.configured({ ...env, BUYER_CARD_ENROLLMENT_UNTIL: String(now / 1000 + remaining) }, now), false);
  }
  for (const patch of [{ BUYER_CARD_ENROLLMENT_UNTIL: '' }, { BUYER_CARD_ENROLLMENT_USER_SHA256: sub },
    { BUYER_CARD_ENROLLMENT_USER_SHA256: env.BUYER_CARD_ENROLLMENT_USER_SHA256.toUpperCase() },
    { AGENPAS_PUBLIC_BASE_URL: 'https://staging.example.com' }]) {
    assert.equal(pilot.configured({ ...env, ...patch }, now), false);
  }
});

test('only a verified production resource OAuth account can receive the tool', () => {
  const current = { ...env, BUYER_CARD_ENROLLMENT_UNTIL: String(Math.floor(Date.now() / 1000) + 600) };
  const account = { mode: 'oauth', scopes: ['pivota.checkout'], claims: { sub, iss: 'https://api.pivota.cc' } };
  assert.equal(pilot.eligible(account, current), true);
  assert.equal(pilot.eligible(account, { ...current, MCP_OAUTH_RESOURCE: 'https://other.example/mcp' }), false);
  assert.equal(pilot.eligible({ ...account, mode: 'apikey' }, current), false);
  assert.equal(pilot.eligible({ ...account, claims: { sub, iss: 'https://other.example' } }, current), false);
});
