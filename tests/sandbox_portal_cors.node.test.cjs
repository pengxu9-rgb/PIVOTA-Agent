const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const cors = require('../src/config/sandboxPortalCors');

const host = 'sandbox.mcp.pivota.cc';
const developer = 'https://developer.pivota.cc';
const key = 'ak_test_' + 'a'.repeat(64);
const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog' } };

// Exercise the two phases with a refusing stand-in for the MCP authentication handler.
function fixture(t, env = 'sandbox') {
  const saved = process.env;
  process.env = { PIVOTA_ENV: env };
  t.after(() => { process.env = saved; });
  const app = express();
  app.use((req, res, next) => {
    if (cors.matches(req)) return cors.preflight(req, res, next);
    return next();
  });
  app.use(express.json());
  app.post('/mcp', cors.searchOnly, (_req, res) => res.status(401).json({ error: 'auth_required' }));
  return app;
}

function options(app, { origin = developer, hostname = host, path = '/mcp', method = 'POST',
    headers = 'X-Agent-API-Key, content-type' } = {}) {
  return request(app).options(path).set('Host', hostname).set('Origin', origin)
    .set('Access-Control-Request-Method', method).set('Access-Control-Request-Headers', headers);
}

test('both portal origins can preflight only MCP search headers, without credentials', async t => {
  const app = fixture(t);
  for (const origin of [developer, 'https://agents.pivota.cc']) {
    const r = await options(app, { origin }).expect(204);
    assert.equal(r.headers['access-control-allow-origin'], origin);
    assert.equal(r.headers['access-control-allow-methods'], 'POST');
    assert.equal(r.headers['access-control-allow-headers'], 'Content-Type, X-Agent-API-Key');
    assert.equal(r.headers['access-control-allow-credentials'], undefined);
    const res = await request(app).post('/mcp').set('Host', host).set('Origin', origin)
      .set('X-Agent-API-Key', key).send(rpc).expect(401);
    assert.equal(res.body.error, 'auth_required');
    assert.equal(res.headers['access-control-allow-origin'], origin);
    assert.equal(res.headers['access-control-allow-credentials'], undefined);
  }
});

test('no portal grant on other origins, hosts, paths, methods or additional headers', async t => {
  const app = fixture(t);
  for (const input of [{ origin: 'null' }, { origin: 'https://developer.pivota.cc.example.org' },
    { origin: 'http://developer.pivota.cc' }, { hostname: 'commerce.mcp.pivota.cc' },
    { path: '/ucp/mcp' }, { path: '/_provision/' }, { method: 'GET' },
    { headers: 'content-type,x-agent-api-key,authorization' }, { headers: 'content-type' }]) {
    const res = await options(app, input);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
});

test('only a single search with a test key reaches the regular handler from the portal', async t => {
  const app = fixture(t);
  for (const [body, headers] of [
    [{ ...rpc, params: { name: 'start_purchase' } }, {}], [[rpc], {}],
    [{ ...rpc, method: 'tools/list' }, {}], [rpc, { Authorization: 'Bearer example' }],
    [rpc, { Cookie: 'session=example' }], [rpc, { 'X-Agent-User-JWT': 'example' }],
    [rpc, { 'X-Agent-API-Key': key.replace('test', 'live') }],
  ]) {
    const res = await request(app).post('/mcp').set('Origin', developer).set('Host', host)
      .set('X-Agent-API-Key', key).set(headers).send(body).expect(403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  // Non-browser sandbox integrations are unchanged.
  await request(app).post('/mcp').set('Host', host).send({ ...rpc, method: 'tools/list' }).expect(401);
});

for (const env of ['production', 'staging', 'development']) {
  test('portal exception stays off in ' + env, async t => {
    const app = fixture(t, env);
    const res = await options(app);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    const post = await request(app).post('/mcp').set('Host', host).set('Origin', developer)
      .set('X-Agent-API-Key', key).send(rpc).expect(401);
    assert.equal(post.headers['access-control-allow-origin'], undefined);
  });
}
