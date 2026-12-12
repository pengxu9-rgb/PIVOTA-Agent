import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Readable } from 'node:stream';
import { runSandboxCommand } from '../bin/adobe-shopper-sandbox.mjs';
import { connectAdobeShopperMcp } from '../src/adobeShopperMcpClient.js';

const toolFixture = JSON.parse(readFileSync(new URL('./fixtures/adobe-shopper/tools.json', import.meta.url)));
// Local transport doubles only. These identifiers are never sent to Adobe.
const tenant = {
  merchantId: 'fixture-merchant', storeId: 'fixture-store', deployment: 'saas',
  environment: 'sandbox', sandboxAuthorized: true, guestCartAuthorized: true,
  endpoint: 'https://fixture-sandbox.api.commerce.adobe.com/fixture/storefront/mcp',
  environmentId: 'fixture', websiteCode: 'website', storeCode: 'store', storeViewCode: 'view',
};
const flags = { ADOBE_SHOPPER_MCP_SANDBOX: '1' };

function fixture(binding = tenant, env = flags, override) {
  const requests = [];
  const session = 'local-session-' + binding.storeId;
  const options = {
    merchantId: tenant.merchantId, storeId: binding.storeId,
    resolveBinding: async () => binding, env,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), binding.endpoint);
      assert.equal(init.redirect, 'error');
      const headers = new Headers(init.headers);
      assert.equal(headers.get('X-Environment-Id'), binding.environmentId);
      assert.equal(headers.get('X-Website-Code'), binding.websiteCode);
      assert.equal(headers.get('X-Store-Code'), binding.storeCode);
      assert.equal(headers.get('X-Store-View-Code'), binding.storeViewCode);
      assert.equal(headers.get('Authorization'), null);
      if (binding.deployment === 'optimizer') assert.equal(headers.get('X-View-Id'), binding.viewId);
      if (binding.deployment === 'paas') {
        assert.equal(headers.get('X-Api-Key'), binding.publicConnectorKey);
        assert.equal(headers.get('X-Magento-Admin-Endpoint'), binding.graphqlEndpoint);
      }
      if (init.method === 'GET') return new Response(null, { status: 405 }); // optional SSE notifications
      const rpc = JSON.parse(init.body);
      requests.push(rpc);
      assert.equal(rpc.jsonrpc, '2.0');
      const reply = (result, responseHeaders) => Response.json({ jsonrpc: '2.0', id: rpc.id, result }, { headers: responseHeaders });
      if (rpc.method === 'initialize') {
        assert.equal(headers.get('Mcp-Session-Id'), null);
        return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }, { 'Mcp-Session-Id': session });
      }
      assert.equal(headers.get('Mcp-Session-Id'), session);
      assert.equal(headers.get('Mcp-Protocol-Version'), '2024-11-05');
      if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const custom = override?.(rpc, reply);
      if (custom) return custom;
      if (rpc.method === 'tools/list') {
        return reply(rpc.params.cursor === 'page2' ? { tools: toolFixture.slice(3) } : { tools: toolFixture.slice(0, 3), nextCursor: 'page2' });
      }
      assert.equal(rpc.method, 'tools/call');
      const result = { content: [{ type: 'text', text: '{"fixture":true}' }] };
      return new Response('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  };
  return { connect: () => connectAdobeShopperMcp(options), fetchImpl: options.fetchImpl, requests };
}

test('negotiates, scopes headers and sessions, handles pagination, and calls guest tools over SSE', async () => {
  const one = fixture();
  const two = fixture({ ...tenant, storeId: 'fixture-store-two', storeViewCode: 'view-two' });
  const [a, b] = await Promise.all([one.connect(), two.connect()]);
  const inputs = {
    product_search: { phrase: 'towel' }, product_data: { sku: 'TOWEL' }, product_variants: { sku: 'TOWEL' },
    add_to_cart: { sku: 'TOWEL-BLUE', quantity: 1 }, get_cart: { cartId: 'fixture-cart' },
    remove_from_cart: { cartId: 'fixture-cart', itemUid: 'fixture-line' },
  };
  try {
    assert.deepEqual(a.listTools().map(tool => tool.name), Object.keys(inputs));
    for (const [name, args] of Object.entries(inputs)) {
      assert.deepEqual((await a.callTool(name, args)).content, [{ type: 'text', text: '{"fixture":true}' }]);
    }
    await b.callTool('product_search', inputs.product_search);
    assert.deepEqual(one.requests.slice(-6).map(r => r.params.name), Object.keys(inputs));
    assert.deepEqual(two.requests.map(r => r.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'tools/call']);
    await assert.rejects(a.callTool('add_to_cart', { quantity: 0 }), { code: 'ADOBE_TOOL_ARGUMENTS_INVALID' });
    await assert.rejects(a.callTool('get_available_shipping_methods', {}), { code: 'ADOBE_TOOL_UNAVAILABLE' });
    assert.equal(one.requests.filter(r => r.method === 'tools/call').length, 6);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
  await assert.rejects(a.callTool('product_search', {}), { code: 'ADOBE_MCP_CLOSED' });
});

test('runtime list is authoritative; missing tools and stale/duplicate cursor fail closed', async () => {
  const limited = fixture(tenant, flags, (rpc, reply) => rpc.method === 'tools/list' && reply({ tools: [] }));
  const client = await limited.connect();
  await assert.rejects(client.callTool('product_data', { sku: 'TOWEL' }), { code: 'ADOBE_TOOL_UNAVAILABLE' });
  await client.close();
  const malformed = fixture(tenant, flags, (rpc, reply) => rpc.method === 'tools/list' && reply({ tools: [], nextCursor: 'loop' }));
  await assert.rejects(malformed.connect(), { code: 'ADOBE_MCP_DISCOVERY_FAILED' });
  assert.equal(malformed.requests.length, 4);
});

test('requires sandbox activation and exact trusted tenant binding before all I/O', async () => {
  for (const [binding, env, code] of [
    [tenant, {}, 'ADOBE_MCP_DISABLED'],
    [{ ...tenant, sandboxAuthorized: false }, flags, 'ADOBE_SCOPE_UNAUTHORIZED'],
    [{ ...tenant, merchantId: 'another-merchant' }, flags, 'ADOBE_SCOPE_UNAUTHORIZED'],
    [{ ...tenant, environment: 'production' }, flags, 'ADOBE_SCOPE_UNAUTHORIZED'],
    [{ ...tenant, endpoint: 'https://cell.api.commerce.adobe.com/fixture/storefront/mcp' }, flags, 'ADOBE_SANDBOX_ENDPOINT_REQUIRED'],
    [{ ...tenant, environmentId: 'other-tenant' }, flags, 'ADOBE_SANDBOX_ENDPOINT_REQUIRED'],
    [{ ...tenant, storeViewCode: '' }, flags, 'ADOBE_SCOPE_INVALID'],
  ]) {
    const harness = fixture(binding, env);
    await assert.rejects(harness.connect(), { code });
    assert.equal(harness.requests.length, 0);
  }
});

test('checkout preparation requires tenant early access, cart authorization and a separate flag; payment and signed-in tools remain unavailable', async () => {
  for (const [cart, authorized, flag] of [[true, true, '1'], [true, false, '1'], [true, true, '0'], [false, true, '1']]) {
    const client = await fixture({ ...tenant, guestCartAuthorized: cart, checkoutPreparationAuthorized: authorized },
      { ...flags, ADOBE_SHOPPER_MCP_CHECKOUT_PREPARATION: flag }).connect();
    try {
      if (cart && authorized && flag === '1') {
        await client.callTool('get_available_shipping_methods', { cartId: 'fixture-cart' });
      } else {
        await assert.rejects(client.callTool('get_available_shipping_methods', {}), { code: 'ADOBE_TOOL_UNAVAILABLE' });
      }
      for (const name of ['set_payment_method', 'create_payment_order', 'place_order', 'merge_guest_cart', 'update_cart_items', 'a_custom_tool']) {
        await assert.rejects(client.callTool(name, {}), { code: 'ADOBE_TOOL_UNAVAILABLE' });
      }
    } finally { await client.close(); }
  }
});

test('PaaS and Optimizer apply deployment-specific headers and capability limits', async () => {
  const endpoint = 'https://commerce-storefront-sandbox.adobe.io/mcp';
  const optimizer = await fixture({ ...tenant, endpoint, deployment: 'optimizer', viewId: 'local-view' }).connect();
  assert.deepEqual(optimizer.listTools().map(t => t.name), ['product_search', 'product_data', 'product_variants']);
  await optimizer.close();
  const paas = { ...tenant, endpoint, deployment: 'paas', graphqlEndpoint: 'https://store.invalid/graphql' };
  await assert.rejects(fixture(paas).connect(), { code: 'ADOBE_SCOPE_INVALID' });
  const client = await fixture({ ...paas, publicConnectorKey: 'test-only-sentinel' }).connect();
  await client.callTool('product_data', { sku: 'TOWEL' });
  await client.close();
});

test('remote tool failures and ambiguous mutations return safe errors without replay', async () => {
  for (const [response, code] of [
    [() => new Response('sensitive upstream body', { status: 503 }), 'ADOBE_TOOL_RESULT_UNKNOWN'],
    [reply => reply({ isError: true, content: [{ type: 'text', text: 'sensitive tool body' }] }), 'ADOBE_TOOL_ERROR'],
  ]) {
    const harness = fixture(tenant, flags, (rpc, reply) => rpc.method === 'tools/call' && response(reply));
    const client = await harness.connect();
    try {
      await assert.rejects(client.callTool('add_to_cart', { sku: 'TOWEL-BLUE', quantity: 1 }), { code, message: code });
      assert.equal(harness.requests.filter(r => r.method === 'tools/call').length, 1);
    } finally { await client.close(); }
  }
});

test('validates output schemas on earlier discovery pages', async () => {
  const harness = fixture(tenant, flags, (rpc, reply) => {
    if (rpc.method === 'tools/list' && !rpc.params.cursor) {
      return reply({ tools: [{
        ...toolFixture[1], outputSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
      }], nextCursor: 'page2' });
    }
    if (rpc.method === 'tools/call') return reply({ content: [], structuredContent: {} });
  });
  const client = await harness.connect();
  try {
    await assert.rejects(client.callTool('product_data', { sku: 'TOWEL' }), { code: 'ADOBE_TOOL_RESULT_UNKNOWN' });
  } finally { await client.close(); }
});

test('a list-changed notification requires a new scoped session', async () => {
  const harness = fixture(tenant, flags, rpc => {
    if (rpc.method === 'tools/call') return Response.json([
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
      { jsonrpc: '2.0', id: rpc.id, result: { content: [] } },
    ]);
  });
  const client = await harness.connect();
  try {
    await client.callTool('product_search', { phrase: 'towel' });
    assert.throws(() => client.listTools(), { code: 'ADOBE_TOOL_LIST_CHANGED' });
    await assert.rejects(client.callTool('product_search', { phrase: 'towel' }), { code: 'ADOBE_TOOL_LIST_CHANGED' });
    assert.equal(harness.requests.filter(r => r.method === 'tools/call').length, 1);
  } finally { await client.close(); }
});

test('operator command binds the process principal, merchant and store and supports a scoped guest session', async () => {
  const harness = fixture();
  const output = [];
  const command = {
    argv: [tenant.merchantId, tenant.storeId, 'session'], env: flags, fetchImpl: harness.fetchImpl,
    read: async () => JSON.stringify({ ...tenant, allowedOperatorUsers: ['fixture-operator'] }),
    stdin: Readable.from(['{"name":"list"}\n', '{"name":"add_to_cart","arguments":{"sku":"TOWEL-BLUE","quantity":1}}\n']),
    stdout: { write: line => output.push(JSON.parse(line)) },
  };
  await assert.rejects(runSandboxCommand({ ...command, principal: 'another-operator' }), { code: 'ADOBE_SCOPE_UNAUTHORIZED' });
  await assert.rejects(runSandboxCommand({ ...command, argv: ['other', tenant.storeId], principal: 'fixture-operator' }), { code: 'ADOBE_SCOPE_UNAUTHORIZED' });
  assert.equal(harness.requests.length, 0);
  await runSandboxCommand({ ...command, principal: 'fixture-operator' });
  assert.ok(output[0].some(t => t.name === 'add_to_cart'));
  assert.deepEqual(output[1].content, [{ type: 'text', text: '{"fixture":true}' }]);
  assert.equal(harness.requests.at(-1).params.name, 'add_to_cart');
});
