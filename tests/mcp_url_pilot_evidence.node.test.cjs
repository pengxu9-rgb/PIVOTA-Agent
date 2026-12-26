'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { hosts } = require('../scripts/agent_platforms.cjs');
const { contract, expectedTools } = require('../scripts/url_purchase_pilot.cjs');
const { reviewCapture } = require('../scripts/url_pilot_evidence.cjs');

const since = '2025-11-26T10:00:00.000Z';
const backend = 'ab'.repeat(20), gateway = 'cd'.repeat(20);
const observed = Date.parse(since) + 10000;
const review = data => reviewCapture(data.host, since, backend, gateway, data, observed);
const product_url = 'https://demo-store.com/products/test-serum';
const merchant_domain = 'demo-store.com';
const variant_id = '4567890';
const run_ref = 'e1'.repeat(16);
const registration_ref = 'f2'.repeat(16);

async function capture(host = 'gemini', partner = host === 'chance') {
  const events = ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call']
    .map((method, i) => ({
      method, tool: [null, null, null, 'read_storefront_product', 'prepare_purchase'][i],
      at: new Date(Date.parse(since) + i * 1000).toISOString(), status: i === 1 ? 202 : 200, platform: host,
      mode: partner ? 'url_partner' : 'url_pilot', decision: 'allow', completed: true, private_no_store: true,
      run_ref, registration_ref, protocol_version: '2025-11-25', backend_sha: backend, gateway_sha: gateway,
    }));
  const selection = { merchant_domain, variant_id, currency: 'USD', market: 'US' };
  return {
    host, source: 'signed_in_host', endpoint: 'https://commerce.mcp.pivota.cc/mcp',
    auth: partner ? 'verified_partner_jwt' : 'pivota.checkout',
    ...(host === 'muse' ? { mcp_early_access_confirmed: true } : {}),
    events, tools: (await expectedTools()).map(contract).reverse(), item: { product_url, variant_id },
    read_args: { product_url, market_country: 'US' },
    prepare_args: { product_url, merchant_domain, variant_id, market_country: 'US', quantity: 1 },
    read: { readable: true, can_start_purchase: false, checkout_readiness: 'not_checked',
      payment_readiness: 'not_checked', product: { ...selection, product_url, source: 'shopify',
        observed_price_minor: 2945, available: true } },
    prepared: { consent_mode: 'hosted', consent_required: true, consent_version: 'terms-pilot',
      selection: { ...selection, quantity: 1, unit_price_minor: 2945 } },
  };
}

test('content receipts stay redacted and pending independent review on every approved channel', async () => {
  for (const host of Object.keys(hosts)) {
    const input = await capture(host);
    const result = await review(input);
    assert.equal(result.host, host);
    assert.equal(result.provenance, 'independent_correlation_pending');
    assert.equal(result.purchase_started, false);
    assert.equal(result.inventory_size, 4);
    for (const v of [run_ref, registration_ref, merchant_domain, variant_id, '2945', 'terms-pilot']) {
      assert.equal(JSON.stringify(result).includes(v), false);
    }
  }
  assert.equal((await review(await capture('custom', true))).mode, 'url_partner');
});

test('reject other hosts, channels, early access assumptions and inconsistent release pins', async () => {
  const data = await capture();
  await assert.rejects(review(await capture('chance', false)));
  await assert.rejects(review(await capture('chatgpt', true)));
  await assert.rejects(review(await capture('other')));
  await assert.rejects(review({ ...await capture('muse'), mcp_early_access_confirmed: false }));
  for (const diff of [{ auth: 'pivota.discovery' }, { source: 'direct_mcp' }, { endpoint: 'https://another.com/mcp' },
    { host: 'claude' }, { signed_in: true }, { mcp_early_access_confirmed: true }]) {
    await assert.rejects(review({ ...data, ...diff }));
  }
  for (const args of [['claude', since, backend, gateway], ['gemini', since, gateway, backend],
    ['gemini', since, backend.slice(0, 9), gateway], ['gemini', '2025-11-26', backend, gateway],
    ['gemini', data.events[2].at, backend, gateway]]) {
    await assert.rejects(reviewCapture(...args, data, observed));
  }
});

test('each observed step must be complete, ordered and bound to the same private run and releases', async () => {
  const data = await capture();
  for (const patch of [{ at: since }, { at: new Date(observed + 1).toISOString() }, { status: 429 },
    { method: 'tools/list' }, { tool: 'start_purchase' }, { platform: 'chatgpt' }, { mode: 'pilot_open' },
    { decision: 'deny' }, { completed: false }, { private_no_store: false }, { extra: true },
    { run_ref: registration_ref }, { registration_ref: run_ref }, { protocol_version: '2025-03-26' },
    { backend_sha: gateway }, { gateway_sha: backend }]) {
    const mutated = structuredClone(data);
    Object.assign(mutated.events[3], patch);
    await assert.rejects(review(mutated));
  }
  for (const change of [d => d.events.pop(), d => d.events.push(d.events[2]), d => d.events.reverse(),
    d => d.events.forEach(e => { e.protocol_version = '2026-01-01'; }),
    d => d.events.forEach(e => { e.run_ref = 'somebody@domain.com'; }), d => { d.events[1].status = 200; }]) {
    const mutated = structuredClone(data);
    change(mutated);
    await assert.rejects(review(mutated));
  }
});

test('require full projected schemas, exact call arguments, live price, variant and hosted terms', async () => {
  const data = await capture();
  for (const change of [
    d => d.tools.pop(), d => d.tools.push(d.tools[0]), d => { d.tools[0] = d.tools[1]; },
    d => { d.tools[0].annotations.readOnlyHint = false; }, d => { d.tools[0].description = 'unexpected'; },
    d => { d.tools[0].inputSchema.additionalProperties = true; }, d => { d.item.price = 2945; },
    d => { d.read_args.variant_id = variant_id; }, d => { d.prepare_args.quantity = 2; },
    d => { d.prepare_args.variant_id = '1'; }, d => { d.prepare_args.payment_preference = 'card'; },
    d => { d.read.cached_observation = false; }, d => { d.read.product.observed_price_minor = 2999; },
    d => { d.read.product.available = false; }, d => { d.read.product.variant_id = '900'; },
    d => { d.read.product.source = 'cache'; }, d => { d.read.can_start_purchase = true; },
    d => { d.prepared.consent_required = false; }, d => { d.prepared.consent_accepted = true; },
    d => { d.prepared.selection.unit_price_minor = 2946; }, d => { d.prepared.selection.currency = 'CAD'; },
    d => { d.prepared.consent_mode = 'chat'; }, d => { d.prepared.consent_version = ''; },
    d => { d.prepared.selection.merchant_domain = 'another.com'; }, d => { d.prepared.order_id = 'sensitive'; },
    d => { d.read.product.observed_price_minor = d.prepared.selection.unit_price_minor = 0; },
  ]) {
    const mutated = structuredClone(data);
    change(mutated);
    await assert.rejects(review(mutated), undefined, String(change));
  }
  for (const domain of ['shop.example', 'example.com', 'store.example.org', '127.0.0.1', 'localhost', 'x.invalid',
    'x.test', 'store.example.', 'shop.local']) {
    await assert.rejects(review(JSON.parse(JSON.stringify(data).replaceAll(merchant_domain, domain))));
  }
});

test('CLI consumes one strict private JSON capture and never echoes invalid input', async () => {
  const run = (input, extra = []) => spawnSync(process.execPath, [require.resolve('../scripts/url_pilot_evidence.cjs'),
    'gemini', since, backend, gateway, ...extra], { input, encoding: 'utf8' });
  const raw = JSON.stringify(await capture());
  const ok = run(raw);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).provenance, 'independent_correlation_pending');
  assert.ok(!ok.stdout.includes(product_url));
  for (const res of [run(raw, ['sensitive']), run('sensitive'), run('sensitive'.repeat(9000)),
    run(raw.replace('{"host":', '{"host":"sensitive","host":'))]) {
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr.trim(), 'URL pilot evidence is incomplete or inconsistent.');
  }
});

test('isolated evidence requires the reviewed host, channel and independent registration reference', async () => {
  const { certify } = require('../scripts/isolated_url_pilots.cjs');
  for (const [host,channel] of [['claude','oauth'],['chance','direct'],['custom','direct'],['custom','oauth']]) {
    const data = await capture(host,channel==='direct');
    const check = (kind,ref) => certify(host,kind,ref,since,backend,gateway,data);
    const receipt = await check(channel,registration_ref);
    assert.equal(receipt.activation_approved,false);
    assert.equal(receipt.provenance,'independent_correlation_pending');
    await assert.rejects(check(channel,run_ref));
    await assert.rejects(check(channel==='oauth'?'direct':'oauth',registration_ref));
  }
});

test('offline comparison requires five distinct matching completions and keeps provenance pending', async () => {
  const { correlate } = require('../scripts/isolated_url_pilots.cjs');
  for (const [host,channel] of [['claude','oauth'],['chance','direct']]) {
    const data = await capture(host);
    const completions = data.events.map((e,i) => ({
      event:'url_pilot_rpc_finished', time:Date.parse(e.at), platform:host, mode:e.mode,
      gateway_request_id:'12345678-1234-4234-8234-12345678901' + i, decision:'allow',
      method:e.method, tool:e.tool, status:e.status, protocol_version:e.protocol_version,
      response_ok:true, private_no_store:true,
    }));
    const args = [host, channel, registration_ref, since, backend, gateway];
    const input = { capture:data, completions };
    const result = await correlate(...args, input);
    assert.equal(result.matched_gateway_completions, 5);
    assert.equal(result.activation_approved, false);
    assert.equal(result.provenance, 'independent_correlation_pending');
    assert.equal(JSON.stringify(result).includes(completions[0].gateway_request_id), false);
    for (const change of [{ platform:'custom' }, { tool:'get_order' }, { response_ok:false },
      { private_no_store:false }, { protocol_version:null }, { time:completions[2].time },
      { gateway_request_id:completions[0].gateway_request_id }, { gateway_request_id:'private' },
      { status:503 }, { method:'tools/list' }, { decision:'deny' }, { extra:'private' }]) {
      const altered = structuredClone(input);
      Object.assign(altered.completions[3], change);
      await assert.rejects(correlate(...args, altered));
    }
    await assert.rejects(correlate(...args, { capture:data, completions:completions.slice(1) }));
    await assert.rejects(correlate(...args, { capture:data, completions:completions.slice().reverse() }));
    await assert.rejects(correlate(...args, { ...input, identity:'private' }));
    const altered = structuredClone(input);
    altered.capture.prepared.selection.unit_price_minor += 1;
    await assert.rejects(correlate(...args, altered));
    const path = require.resolve('../scripts/isolated_url_pilots.cjs');
    const run = doc => spawnSync(process.execPath, [path,'correlate',...args],
      { encoding:'utf8', input:JSON.stringify(doc) });
    const ok = run(input);
    assert.equal(ok.status, 0);
    assert.deepEqual(JSON.parse(ok.stdout), result);
    const blocked = run({ ...input, unexpected:'do-not-print' });
    assert.equal(blocked.status, 1);
    assert.equal(blocked.stdout, '');
    assert.ok(!blocked.stderr.includes('do-not-print'));
  }
});
