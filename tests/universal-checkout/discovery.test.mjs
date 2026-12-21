import test from 'node:test';
import assert from 'node:assert/strict';
import { probe } from '../../scripts/probe-ucp-universal.mjs';

const env = { SHOPIFY_CATALOG_CLIENT_ID: 'dummy-app', SHOPIFY_CATALOG_CLIENT_SECRET: 'dummy-secret' };
const bearer = 'dummy-bearer';
const tool = {
  name: 'create_checkout',
  inputSchema: {
    type: 'object',
    properties: { cart_ids: { type: 'array', items: { type: 'string' } } },
  },
};
const rpc = (id, tools, nextCursor) => ({ jsonrpc: '2.0', id, result: { tools, nextCursor } });
const token = () => Response.json({ access_token: bearer });

test('only the fixed endpoints and list method are reachable, both profiles, pagination, JSON and SSE', async () => {
  const calls = [];
  const out = await probe(env, async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    if (calls.length === 1) return token();
    if (!body.params.cursor) return Response.json(rpc(1, [{ name: 'search_catalog' }], 'opaque'));
    const tools = calls.length === 5 ? [tool] : [];
    return new Response('data: ' + JSON.stringify(rpc(2, tools)) + '\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  assert.equal(calls.length, 5);
  assert.equal(calls[0].url, 'https://api.shopify.com/auth/access_token');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].body.grant_type, 'client_credentials');
  for (const [i, { url, init, body }] of calls.slice(1).entries()) {
    assert.equal(url, 'https://catalog.shopify.com/api/ucp/mcp');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer ' + bearer);
    assert.equal(body.method, 'tools/list');
    const profile = body.params.arguments.meta['ucp-agent'].profile;
    assert.equal(new URL(profile).hostname, i < 2 ? 'ucp.pivota.cc' : 'shopify.dev');
    assert.equal(init.headers['ucp-agent'], 'profile="' + profile + '"');
    assert.equal(body.params.cursor, i % 2 ? 'opaque' : undefined);
  }
  assert.deepEqual(out, {
    authentication: 'token_received',
    catalog: 'not_advertised',
    reference: 'schema_advertised',
  });
});

test('no application credentials means no traffic, even with Shop sign-in credentials', async () => {
  let calls = 0;
  const out = await probe({ SHOP_PAY_CLIENT_ID: 'dummy', SHOP_PAY_CLIENT_SECRET: 'dummy' }, () => calls++);
  assert.equal(calls, 0);
  assert.equal(out.authentication, 'missing_credentials');
  assert.deepEqual(await probe(env, () => Response.json({ error: 'dummy-secret' }, { status: 403 })), {
    authentication: 'token_unavailable',
  });
});

for (const [name, response, status = 'inconclusive'] of [
  ['unexpected schema', () => Response.json(rpc(1, [{ name: 'create_checkout' }])), 'schema_unverified'],
  ['refused', () => new Response('dummy-secret', { status: 403 }), 'access_refused'],
  ['rpc error', () => Response.json({ ...rpc(1, [tool]), error: { message: bearer } })],
  ['UCP error', () => Response.json({ ...rpc(1, []), result: { tools: [], ucp: { status: 'error' } } })],
  ['wrong request', () => Response.json(rpc(2, [tool]))],
  ['duplicate tool', () => Response.json(rpc(1, [tool, tool]))],
  ['bad payload', () => new Response(bearer)],
  ['oversize', () => new Response(' '.repeat(1048576) + JSON.stringify(rpc(1, [tool])))],
  [
    'transport error',
    () => {
      throw new Error(bearer);
    },
  ],
  ['cursor cycle', (id) => Response.json(rpc(id, [], 'same'))],
  ['unbounded cursor', (id) => Response.json(rpc(id, [], 'page' + id))],
]) {
  test(name + ' cannot become approval or expose the response', async () => {
    let calls = 0;
    const result = await probe(env, async (_, opts) =>
      ++calls === 1 ? token() : response(JSON.parse(opts.body).id),
    );
    assert.ok(calls <= 17);
    assert.deepEqual(result, { authentication: 'token_received', catalog: status, reference: status });
  });
}

test('redirect refusal at token exchange never permits a catalog request', async () => {
  const calls = [];
  const result = await probe(env, async (url, init) => {
    calls.push([url, init.redirect]);
    return new Response('dummy-secret', { status: 307, headers: { location: 'https://example.invalid' } });
  });
  assert.deepEqual(calls, [['https://api.shopify.com/auth/access_token', 'error']]);
  assert.deepEqual(result, { authentication: 'token_unavailable' });
});
