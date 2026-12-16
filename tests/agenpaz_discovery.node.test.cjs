'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { discoveryHandler } = require('../src/services/agenpazDiscovery');
const secret = 'a'.repeat(32);
const env = { AGENPAZ_DISCOVERY_KEY: secret };
const host = 'shop.example';
const request = { headers: { 'x-internal-key': secret }, body: { host, preview: false } };
const key = 'dev.ucp.shopping.checkout';
const version = '2026-08-25';
const profile = { ucp: { version, capabilities: { [key]: [{ version }] } } };
const answer = doc => Response.json(doc);

test('discovery is private, closed without a relay, and cannot accept URLs or caller evidence', async () => {
  const fail = () => assert.fail('unexpected relay call');
  const call = discoveryHandler({ env, transport: fail });
  assert.equal((await discoveryHandler({ env: {} })(request)).status, 404);
  assert.equal((await discoveryHandler({ env })(request)).status, 404);
  assert.equal((await call({ ...request, headers: {} })).status, 401);
  assert.equal((await call({ ...request, headers: { 'x-internal-key': 'b'.repeat(32) } })).status, 401);
  for (const bad of ['shop.example/path', 'localhost', '127.0.0.1', 'api.pivota.cc', 'shop.example:443', 'https://shop.example']) {
    assert.equal((await call({ ...request, body: { host: bad, preview: true } })).status, 400);
  }
  assert.equal((await call({ ...request, body: { ...request.body, protocol: 'ucp' } })).status, 400);
});

test('preview can reuse a recent publication, fresh start and worker reads cannot', async () => {
  let now = 1700000000000;
  const calls = [];
  const call = discoveryHandler({ env, now: () => now, transport: () => async (url, opts) => {
    calls.push(url);
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'error');
    assert.deepEqual(opts.headers, { Accept: 'application/json', 'Cache-Control': 'no-cache' });
    assert.equal(opts.body, undefined);
    return answer(profile);
  } });
  const preview = { ...request, body: { host, preview: true } };
  assert.deepEqual((await call(preview)).body, { host, protocol: 'ucp', observed_at: now / 1000 });
  await call(preview);
  assert.equal(calls.length, 1);
  now += 16000;
  await call(preview);
  await call(request);
  await call(request);
  assert.deepEqual(calls, Array(4).fill('https://shop.example/.well-known/ucp'));
});

test('ACP checkout service is sufficient, capability extensions and redirects never are', async () => {
  for (const ok of [true, false]) {
    const call = discoveryHandler({ env, transport: () => async url => {
      if (url.endsWith('/ucp')) return new Response(null, { status: 404 });
      assert.equal(url, 'https://shop.example/.well-known/acp.json');
      return answer({ protocol: { version }, capabilities: { services: ok ? ['checkout'] : [], extensions: ['checkout'] } });
    } });
    assert.equal((await call(request)).status, ok ? 200 : 404);
  }
  for (const response of [new Response(null, { status: 302 }), new Response('bad'), answer({}),
    Response.json(profile, { headers: { Age: '90' } }), answer({ ucp: { version, capabilities: ['catalog'] } }),
    answer({ ...profile, large: 'x'.repeat(132000) })]) {
    const call = discoveryHandler({ env, transport: () => async () => response.clone() });
    assert.equal((await call(request)).status, 404);
  }
});
