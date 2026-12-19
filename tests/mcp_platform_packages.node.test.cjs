'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hosts, draft, fixture, plan, runHost } = require('../scripts/agent_platforms.cjs');
const { purchaseBindings } = require('../src/services/mcpPurchaseClients');

test('host driver allows a single read, rejects unexpected actions and wrong variants', async () => {
  for (const id of Object.keys(hosts)) {
    assert.deepEqual(require('../docs/agent-platforms/' + id + '.json'), draft(id));
    const calls = [];
    const read = { readable: true, can_start_purchase: false, checkout_readiness: 'not_checked',
      payment_readiness: 'not_checked', product: { ...fixture, currency: 'USD', market: 'US', observed_price_minor: 974 } };
    const adapter = {
      list: async () => ['read_storefront_product'],
      call: async (name, args) => { calls.push(name); assert.deepEqual(args, fixture); return read; },
    };
    assert.equal((await runHost(id, adapter)).read, true);
    await assert.rejects(runHost(id, { ...adapter, list: () => ['read_storefront_product','start_purchase'] }));
    assert.deepEqual(calls, ['read_storefront_product']);
    read.product.variant_id = '200389';
    await assert.rejects(runHost(id, adapter));
  }
});

test('plan has isolated keys, review-only configuration and caller limits for each channel', () => {
  const rows = [['chatgpt','a','mcpc_a',null,30], ['claude','b','mcpc_b','CLAUDE',12], ['chance','c',null,null,20]];
  const value = plan(rows);
  assert.deepEqual(value.MCP_AGENT_ROLLOUT_JSON.map(r => r[2]), ['review','review','review']);
  assert.equal(value.MCP_CALLER_LIMITS_OVERRIDES_JSON['agent:c'].rpm, 20);
  assert.equal(purchaseBindings({MCP_PURCHASE_CLIENT_ID:'mcpc_a', MCP_PURCHASE_AGENT_ID:'a',
    MCP_PURCHASE_CLIENTS_JSON: JSON.stringify(value.MCP_PURCHASE_CLIENTS_JSON)}).get('mcpc_b').agentId, 'b');
  for (const r of [['custom','a','mcpc_c','OTHER',30], ['custom','d','mcpc_b','OTHER',30],
    ['custom','e','mcpc_x','CLAUDE',30], ['grok','f',null,null,1]]) {
    assert.throws(() => plan([...rows,r]));
  }
});
