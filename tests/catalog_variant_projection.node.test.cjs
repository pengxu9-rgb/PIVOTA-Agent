'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { canonicalListing, retainCoverage } = require('../src/services/catalogVariantProjection');
const snapshot_id = 'a'.repeat(64);
const row = { merchant_id:'m', platform:'shopify', product_key:'p', source_product_id:'12',
  source_variant_id:'234', offer_id:'offer' };
const v = { id:'234', variant_id:'234', options:{ Color:'Red' }, platform_metadata:{snapshot_id},
  price:3, sku:'private', image_url:'https://untrusted.example' };
const payload = { id:'12', merchant_id:'m', currency:'USD', platform:'shopify',
  platform_metadata:{snapshot_id,variant_count:1},variants:[v] };

test('canonical projection binds only the approved SKU and never copies commercial terms', () => {
  const listing = canonicalListing(row,payload,'USD');
  assert.equal(listing.variant_count,1);
  assert.notEqual(listing.snapshot_id,snapshot_id);
  assert.deepEqual(listing.variants,[{variant_id:'234',options:{Color:'Red'},snapshot_id:listing.snapshot_id}]);
  for (const patch of [{offer_id:null},{merchant_id:'other'},{source_product_id:'other'},
    {source_variant_id:'999'}, {platform:'other'}]) {
    assert.deepEqual(canonicalListing({...row,...patch},payload,'USD'),{});
  }
  for (const patch of [{currency:'CAD'},{variants:[v,v]}, {platform_metadata:{snapshot_id}},
    {platform_metadata:{snapshot_id,variant_count:2}}, {variants:[{...v,available:false}]},
    {variants:[{...v,platform_metadata:{snapshot_id:'b'.repeat(64)}}]}]) {
    assert.deepEqual(canonicalListing(row,{...payload,...patch},'USD'),{});
  }
});

test('post-cap membership and options must survive together', () => {
  const raw = { product_id:'12',variant_count:1,snapshot_id,variants:[
    {variant_id:'v',snapshot_id,variant_attributes:{selected_options:[{name:'Size',value:'M',private:1}]}}]};
  const render = (data,variants) => {
    const out = {variants};
    retainCoverage(data,out);
    return out;
  };
  const projected = render(raw,[{variant_id:'v'}]);
  assert.equal(projected.variant_count,1);
  assert.deepEqual(projected.variants[0].selected_options,[{name:'Size',value:'M'}]);
  assert.equal(render(raw,[]).variants_incomplete,true);
  assert.equal(render(raw,[{variant_id:'x'}]).snapshot_id,undefined);
  assert.equal(render({...raw,variant_count:undefined,variants_count:1},[{variant_id:'v'}]).snapshot_id,undefined);
  assert.equal(render({...raw,snapshot_id:'private'},[{variant_id:'v'}]).snapshot_id,undefined);
});

test('monitor records bounded evidence counts and degraded arms, never labels', async () => {
  const { describeUpstreamEnvelope } = await import('../mcp-server/src/toolCallOutcome.js');
  const { createMcpToolCallRecorder } = require('../src/observability/mcpToolCallOutcome');
  const rec = createMcpToolCallRecorder();
  const fields = describeUpstreamEnvelope({ products:[{product_id:'p',...canonicalListing(row,payload,'USD')},
    {source:'canonical_chain'}], metadata:{canonical_timeout:true} });
  rec.observe(fields);
  const info = rec.fields(200);
  assert.equal(info.catalog_complete_rows,1);
  assert.equal(info.catalog_snapshot_rows,1);
  assert.equal(info.catalog_variant_rows,1);
  assert.equal(info.degraded,true);
  assert.equal(info.upstream_timeout,true);
  assert.ok(!JSON.stringify(info).includes('Red'));
});

test('v1 composite identity is scoped to its exact seed and its Shopify variant', () => {
  const { coverage } = require('../src/services/catalogOptionEvidence');
  const variant_id = 'gid://shopify/ProductVariant/123';
  const base = { source:'external_seed', product_id:'item', snapshot_id, variant_count:1 };
  const read = (id, product = base, vid = variant_id) => coverage({...product,
    variants:[{id,variant_id:vid,snapshot_id}]}, {native:true});
  assert.equal(read('item:'+variant_id),'complete');
  assert.equal(read('other:'+variant_id),'partial');
  assert.equal(read('item:'+variant_id,{...base,source:'merchant'}),'partial');
  for (const bad of ['https://example.com/item','gid://shopify/Product/123','gid://shopify/ProductVariant/123?ref=1']) {
    assert.equal(read(bad,base,bad),'partial');
  }
});
