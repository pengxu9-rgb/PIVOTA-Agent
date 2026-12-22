'use strict';

// What a partner receives from `search_catalog`, over the real doors: /mcp, /ucp/mcp and the public tier, each served
// the same captured production envelope (mcp-server/test/fixtures/live_search_raw.json) by this process's own loopback
// search. Before mcp-server/src/partnerSearchAnswer.js, /mcp returned that envelope whole.

const test = require('node:test');
const assert = require('node:assert/strict');
const nock = require('nock');
const { holdLoopbackPort, requestTo } = require('./_support/loopbackServer.cjs');

const { server, port } = holdLoopbackPort();
// A held port of our own: nock answers the lane there, and a proxy setting never applies to 127.0.0.1.
const held = holdLoopbackPort();
const LOOPBACK = `http://127.0.0.1:${held.port}`;
Object.assign(process.env, {
  NODE_ENV: 'test', AURORA_BFF_USE_MOCK: 'true', PORT: String(port), AGENT_CHECKOUT_STRICT: '1',
  AGENT_CHECKOUT_ALLOW_IN_MEMORY_STRICT: '1', AGENT_CHECKOUT_UCP_TOOL_DOOR_ENABLED: '1', COMMERCE_READ_CACHE_ENABLED: '1',
  CONFIRMATION_SECRET: 'fixture-confirmation-secret-0123456789', PAYMENT_WEBHOOK_SECRET: 'fixture-webhook-secret-0123456789',
  PIVOTA_API_BASE: 'http://backend.partner-answer.test', PIVOTA_API_KEY: 'fixture', SELF_INVOKE_BASE: LOOPBACK,
  PUBLIC_READ_MCP_ENABLED: '1', PUBLIC_READ_MCP_HOSTS: 'public.example',
});
delete process.env.DATABASE_URL;
nock.disableNetConnect();
nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/);
server.on('request', require('../src/server'));
test.after(() => { nock.cleanAll(); nock.enableNetConnect(); held.server.close(); server.close(); server.closeAllConnections(); });

const RAW = require('../mcp-server/test/fixtures/live_search_raw.json');
// The captured rows carry no price, and the UCP dialect publishes priced rows only.
const rows = RAW.products.slice(0, 3).map((p, i) => ({ ...p, price: 20 + i }));
const PAGE = { ...RAW, products: rows, results: rows };
const INTERNAL = ['beauty_mainline_filter', 'route_health', 'service_version', 'source_breakdown', 'search_trace',
  'search_request_contract', 'contract_bridge', 'query_source', 'primary_lane', 'orchestrator_path', 'beauty_expert_v1',
  'delegation_trace', 'deployment_id', 'build_id', 'decision_authority'];

const keysOf = (value, out = new Set()) => {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.add(k); keysOf(v, out); }
  return out;
};

async function search(path, args, host) {
  const req = requestTo(server).post(path);
  if (host) req.set('Host', host);
  const { body } = await req.send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'search_catalog', arguments: args } }).expect(200);
  assert.ok(body.result && body.result.isError !== true, JSON.stringify(body).slice(0, 400));
  return body.result.structuredContent || JSON.parse(body.result.content[0].text);
}

test('no partner door returns the lane\'s diagnostics, on a fresh answer or a cached one', async () => {
  let upstream = 0;
  nock(LOOPBACK).persist().post('/agent/shop/v1/invoke').reply(() => { upstream += 1; return [200, PAGE]; });
  for (const key of INTERNAL) assert.ok(keysOf(PAGE).has(key), `${key} is in what the lane answers`);
  const mcp = { query: 'niacinamide serum', market: 'US', page_size: 3 };
  const ucp = { meta: { 'ucp-agent': { profile: 'https://agent.example/.well-known/ucp-agent' } },
    catalog: { query: 'niacinamide serum', context: { address_country: 'US' }, pagination: { limit: 3 } } };
  const first = await search('/mcp', mcp);
  const cached = await search('/mcp', mcp);
  assert.equal(upstream, 1, 'the second /mcp answer is the cached one');
  assert.deepEqual(cached, first);
  const doors = { '/mcp': first, '/ucp/mcp': await search('/ucp/mcp', ucp), public: await search('/mcp', mcp, 'public.example') };
  for (const [door, answer] of Object.entries(doors)) {
    assert.ok(answer.products.length > 0, door);
    const keys = keysOf(answer);
    for (const key of INTERNAL) assert.equal(keys.has(key), false, `${door}: ${key}`);
  }
  assert.deepEqual(first.products.map((p) => [p.product_id, p.title, p.price, p.merchant_id]),
    PAGE.products.map((p) => [p.product_id, p.title, p.price, p.merchant_id]));
  assert.equal(first.results, undefined, 'the rows are served once');
  const beside = JSON.stringify({ ...first, products: [] }).length;
  assert.ok(beside < 4 * 1024, `${beside} characters beside the products`);
});
