const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', HOST_COMMERCE_MCP_ENABLED: '1',
  MCP_OAUTH_ENABLED: '1', MCP_OAUTH_RESOURCE: 'https://commerce.example/mcp',
  MCP_OAUTH_AUTHORIZATION_SERVERS: 'https://identity.example',
  CONFIRMATION_SECRET: 'test-only-ephemeral-confirmation-secret',
});
const app = require('../src/server');
const path = '/commerce/mcp';
const audience = 'https://commerce.example' + path;
const metadata = '/.well-known/oauth-protected-resource' + path;
const list = { jsonrpc: '2.0', method: 'tools/list', id: 1 };
let server;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
});
test.after(() => new Promise(resolve => server.close(resolve)));
const post = () => request(server).post(path).set('Accept', 'application/json, text/event-stream');

test('gateway protects the host resource independently of native MCP, client headers and API-key fallback', async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), alg: 'ES256', kid: 'test' };
  process.env.MCP_OAUTH_ISSUERS_JSON = JSON.stringify([{ iss: 'https://identity.example', algs: ['ES256'], jwks: { keys: [jwk] } }]);
  const token = (aud, scopes, client) => new SignJWT({ scope: scopes, client_id: client })
    .setProtectedHeader({ alg: 'ES256', kid: 'test' }).setAudience(aud).setIssuer('https://identity.example')
    .setSubject('fixture-buyer').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const doc = await request(server).get(metadata).expect(200);
  assert.equal(doc.body.resource, audience);
  assert.deepEqual(doc.body.scopes_supported, ['pivota.checkout']);
  const challenge = await post().send(list).expect(401);
  assert.ok(challenge.headers['www-authenticate'].includes(metadata));
  await post().set('Origin', 'https://elsewhere.example').send(list).expect(403);
  await post().set('X-Agent-Api-Key', 'test').send(list).expect(403);
  await post().auth(await token('https://commerce.example/mcp', 'pivota.checkout', 'host-a'), { type: 'bearer' }).send(list).expect(401);
  await post().auth(await token(audience, 'catalog', 'host-a'), { type: 'bearer' }).send(list).expect(403);
  await post().auth(await token(audience, 'pivota.checkout'), { type: 'bearer' }).send(list).expect(403);
  const valid = await token(audience, 'pivota.checkout', 'host-a');
  await post().auth(valid, { type: 'bearer' }).set('X-Buyer-Ref', 'another-buyer').send(list).expect(403);
  const sdk = require('node:module').createRequire(require.resolve('../mcp-server/package.json'));
  const { Client } = sdk('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = sdk('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'test-host', version: '1.0.0' });
  const url = new URL(path, 'http://127.0.0.1:' + server.address().port);
  let tools;
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + valid } } }));
    assert.equal(client.getServerVersion().name, 'pivota-commerce');
    assert.match(client.getInstructions(), /merchant confirmation/);
    ({ tools } = await client.listTools());
  } finally {
    await client.close();
  }
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'compare_offers', 'get_checkout', 'get_live_offer', 'get_order_status', 'prepare_checkout', 'search_products',
  ]);
  const call = (name, args) => post().auth(valid, { type: 'bearer' }).send({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args },
  });
  const direct = await call('complete_checkout', { approved: true });
  assert.equal(direct.body.error.code, -32602);
  const invalid = await call('prepare_checkout', { approved: true, customer_id: 'other' });
  assert.equal(invalid.body.result.isError, true);
  assert.equal(JSON.parse(invalid.body.result.content[0].text).error.code, 'INVALID_ARGUMENTS');
  // One JSON-RPC message per request: a batch is refused before auth, so N calls never share one admission slot.
  const batch = await post().auth(valid, { type: 'bearer' }).send([list, { ...list, id: 3 }]).expect(400);
  assert.equal(batch.body.error, 'batch_not_supported');
  await request(server).get(path).expect('Allow', 'POST').expect(405);
  process.env.HOST_COMMERCE_MCP_ENABLED = '0';
  await post().send(list).expect(404);
  await request(server).get(metadata).expect(404);
});
