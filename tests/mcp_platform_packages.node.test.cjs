'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hosts, draft, fixture, plan, runHost } = require('../scripts/agent_platforms.cjs');
const { purchaseBindings } = require('../src/services/mcpPurchaseClients');

test('host driver allows a single read, rejects unexpected actions and wrong variants', async () => {
  for (const id of Object.keys(hosts)) {
    assert.deepEqual(require('../docs/agent-platforms/' + id + '.json'), draft(id));
    const calls = [];
    const { tool, sample } = draft(id);
    const read = id === 'chance' ? { sandbox: true, product: { ...sample } } : { readable: true, can_start_purchase: false, checkout_readiness: 'not_checked',
      payment_readiness: 'not_checked', product: { ...fixture, currency: 'USD', market: 'US', observed_price_minor: 974 } };
    const adapter = {
      list: async () => [tool],
      call: async (name, args) => { calls.push(name); assert.deepEqual(args, sample); return read; },
    };
    assert.equal((await runHost(id, adapter)).read, true);
    await assert.rejects(runHost(id, { ...adapter, list: () => [tool,'start_purchase'] }));
    assert.deepEqual(calls, [tool]);
    read.product[id === 'chance' ? 'product_id' : 'variant_id'] = '200389';
    await assert.rejects(runHost(id, adapter));
  }
});

test('Gemini sends only the submitted arguments and keeps independently known facts local', async () => {
  const { product_url, variant_id } = fixture;
  const reference = { product_url, variant_id, observed_price_minor: 974 };
  const result = { readable: true, can_start_purchase: false, checkout_readiness: 'not_checked',
    payment_readiness: 'not_checked', product: { ...reference, currency: 'USD', market: 'US',
      available: true, source: 'ucp', merchant_domain: 'shop.example' } };
  const tool = draft('gemini').tool;
  const calls = [];
  const adapter = {
    list: async () => [tool],
    call: async (name, args) => { assert.equal(name, tool); calls.push(args); return result; },
  };
  const items = [{ product_url }, { product_url, market_country: 'US' }, { product_url, variant_id }];
  for (const args of items) {
    assert.equal((await runHost('gemini', adapter, args, args.variant_id ? undefined : reference)).read, true);
  }
  assert.deepEqual(calls, items);
  const noDispatch = { list: () => assert.fail('must refuse before listing'), call: () => assert.fail('must refuse before read') };
  for (const wrong of [undefined, {}, { ...reference, variant_id: '0' },
    { ...reference, product_url: product_url + 'x' }, { ...reference, observed_price_minor: 1.2 }]) {
    await assert.rejects(runHost('gemini', noDispatch, items[0], wrong), /invalid registration/);
  }
  await assert.rejects(runHost('chatgpt', noDispatch, items[0], reference), /invalid registration/);
  for (const change of [{ cached_observation: true }, { status: 'selection_required' },
    { product: { ...result.product, observed_price_minor: 975 } }, { product: { ...result.product, variant_id: 'other' } }]) {
    await assert.rejects(runHost('gemini', { ...adapter, call: () => ({ ...result, ...change }) }, items[0], reference));
  }
  // Updating the reference after seeing a result cannot legitimize a price change.
  const wrong = { ...reference, observed_price_minor: 999 };
  await assert.rejects(runHost('gemini', { ...adapter, list() { wrong.observed_price_minor = 974; return [tool]; } },
    items[0], wrong));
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

test('URL pilot emits additions only, requires a baseline and rejects credential collisions', () => {
  const { propose } = require('../scripts/url_purchase_pilot.cjs');
  const existing = [['chatgpt','a','mcpc_a',null,30], ['custom','b','mcpc_b','B',20]];
  const rows = [['chance','c',null,null,20], ['gemini','d','mcpc_url_' + 'a'.repeat(32),'D',10]];
  const proposal = propose(rows, existing);
  assert.deepEqual(proposal.preserve_agents, ['a','b']);
  assert.deepEqual(proposal.proposed_rows, [['c','chance','url_partner',20], ['d','gemini','url_pilot',10]]);
  assert.deepEqual(proposal.supplemental_clients, [['mcpc_url_' + 'a'.repeat(32),'d','D']]);
  assert.equal(proposal.MCP_AGENT_ROLLOUT_JSON, undefined);
  assert.throws(() => propose(rows, []));
  for (const bad of [['chance','a',null,null,5],['custom','e','mcpc_b','C',5],['custom','e','mcpc_e','B',5]]) {
    assert.throws(() => propose([bad], existing));
  }
});

test('pilot host evidence checks actual link, variant, price and terms without any start', async () => {
  const { verifyHost } = require('../scripts/url_purchase_pilot.cjs');
  const { expectedTools } = require('../scripts/url_purchase_pilot.cjs');
  const product = { ...fixture, source:'ucp', merchant_domain: 'shop.example', available: true, market: 'US', currency: 'USD', observed_price_minor: 919 };
  const selection = { ...product, quantity: 1, unit_price_minor: 919 };
  const tools = await expectedTools();
  const calls = [];
  const adapter = { list: async () => tools, call: async (name, args) => {
    calls.push(name);
    if (name === 'read_storefront_product') {
      assert.deepEqual(args, { product_url: fixture.product_url, market_country: 'US' });
      return { product, readable: true, checkout_readiness: 'not_checked', payment_readiness: 'not_checked', can_start_purchase: false };
    }
    assert.equal(name, 'prepare_purchase');
    assert.equal(args.variant_id, product.variant_id);
    return { selection, consent_required: true, consent_mode: 'hosted', consent_version: 'v1' };
  } };
  for (const host of Object.keys(hosts)) assert.equal((await verifyHost(host, adapter, fixture)).purchase_started, false);
  for (const bad of [t => {t[0].inputSchema.additionalProperties = true;},
    t => {t[1].inputSchema.required.push('variant_id');}, t => {delete t[2].inputSchema.properties.collect_shipping.const;},
    t => {t[2].annotations.destructiveHint = false;}, t => {t[3].inputSchema.properties.user_ref = {type:'string'};}]) {
    const modified = structuredClone(tools);
    bad(modified);
    await assert.rejects(verifyHost('claude', {...adapter, list: () => modified}, fixture));
  }
  assert.equal(calls.length, Object.keys(hosts).length * 2);
  selection.unit_price_minor = 920;
  await assert.rejects(verifyHost('gemini', adapter, fixture));
  product.variant_id = 'other';
  const count = calls.length;
  await assert.rejects(verifyHost('claude', adapter, fixture));
  assert.equal(calls.length, count + 1);
  tools.push({name:'create_checkout'});
  await assert.rejects(verifyHost('chance', adapter, fixture));
  assert.equal(calls.length, count + 1);
});
