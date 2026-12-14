const test = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');

process.env.AURORA_BFF_USE_MOCK = 'true';
process.env.AURORA_CHAT_RESPONSE_FORMAT = 'legacy';

const app = require('../src/server');

test('CORS preflight advertises PATCH in Access-Control-Allow-Methods', async () => {
  const resp = await supertest(app)
    .options('/v1/travel-plans')
    .set('Origin', 'http://localhost:3000')
    .set('Access-Control-Request-Method', 'PATCH')
    .set('Access-Control-Request-Headers', 'content-type,x-aurora-uid')
    .expect(204);

  const methods = String(resp.headers['access-control-allow-methods'] || '');
  assert.match(methods, /\bPATCH\b/);
});

test('CORS preflight allows the Aurora Chatbox production Vercel origin', async () => {
  const resp = await supertest(app)
    .options('/v1/travel-plans')
    .set('Origin', 'https://pivota-aurora-chatbox.vercel.app')
    .set('Access-Control-Request-Method', 'GET')
    .set('Access-Control-Request-Headers', 'content-type,x-aurora-uid')
    .expect(204);

  assert.equal(resp.headers['access-control-allow-origin'], 'https://pivota-aurora-chatbox.vercel.app');
  assert.equal(resp.headers['access-control-allow-credentials'], 'true');
});

test('the real sandbox /mcp route grants the portal search CORS without bypassing the disabled commerce handler', async t => {
  const saved = process.env;
  process.env = { PIVOTA_ENV: 'sandbox', AGENT_CHECKOUT_STRICT: '0' };
  t.after(() => { process.env = saved; });
  const headers = { Host: 'sandbox.mcp.pivota.cc', Origin: 'https://developer.pivota.cc' };
  const preflight = await supertest(app).options('/mcp').set(headers)
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', 'content-type,x-agent-api-key').expect(204);
  assert.equal(preflight.headers['access-control-allow-origin'], headers.Origin);
  assert.match(preflight.headers.vary, /Origin/);
  assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
  const res = await supertest(app).post('/mcp').set(headers).set('X-Agent-API-Key', 'ak_test_' + 'a'.repeat(64))
    .send({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'search_catalog' } }).expect(404);
  assert.equal(res.headers['access-control-allow-origin'], headers.Origin);
  assert.equal(res.headers['access-control-allow-credentials'], undefined);
  assert.equal(res.body.error, 'not_found');
  await supertest(app).post('/mcp').set(headers).set('X-Agent-API-Key', 'ak_test_' + 'a'.repeat(64))
    .send({ jsonrpc: '2.0', method: 'tools/call', id: 2, params: { name: 'start_purchase' } }).expect(403);
});
