'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {pending,validationFor} = require('./helpers/skuReview.cjs');
const script = require.resolve('../scripts/check_catalog_sku_enrichment.cjs');
const {preflight} = require(script);

function files(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'catalog-review-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const data = pending({revision:'rev1',records:[{
    product_key:'p-x',sku_key:'sku-x',merchant_id:'merchant-x',platform:'shopify',source_product_id:'101',
    source_variant_id:'123',title:'Northwind Bottle blue 250 ml',brand:'Northwind',titles:{ja:'ノース 水筒 青色 250ml'},
  }]});
  data.review.authority.expires_at=Date.now()+60000;
  data.validation=validationFor(data);
  data.validation.expires_at=data.review.authority.expires_at;
  return ['review','canonical','translations','validation'].map(key=>{
    const f=path.join(temp,key+'.json');
    fs.writeFileSync(f,JSON.stringify(data[key]));
    return f;
  });
}

test('offline command returns counts only and preserves all inputs',t=>{
  const input=files(t),before=input.map(f=>fs.readFileSync(f,'utf8'));
  const run=spawnSync(process.execPath,[script,...input],{encoding:'utf8'});
  assert.equal(run.status,0);
  assert.deepEqual(JSON.parse(run.stdout),{result:'offline_validation_only',canonical:1,enriched:1,untranslated:0,translations:1,byLocale:{ja:1},validation:{checked:1,allowed:1,binding:0,brand:0,color:0,noun:0,sibling:0}});
  assert.deepEqual(before,input.map(f=>fs.readFileSync(f,'utf8')));
});
test('preflight refuses revoked review, expired snapshot, altered files and symlinks',t=>{
  const paths=files(t);
  assert.throws(()=>preflight(paths,()=>Date.now()+120000));
  const link=paths[0]+'.link';
  fs.symlinkSync(paths[0],link);
  assert.throws(()=>preflight([link,...paths.slice(1)]));
  assert.throws(()=>preflight([paths[0],paths[1],paths[1],paths[3]]));
  const approval=JSON.parse(fs.readFileSync(paths[0]));
  fs.writeFileSync(paths[0],JSON.stringify({...approval,active:false}));
  assert.throws(()=>preflight(paths));
  fs.writeFileSync(paths[0],JSON.stringify(approval));
  fs.writeFileSync(paths[2],'[{"unexpected":"do-not-print"}]');
  const run=spawnSync(process.execPath,[script,...paths],{encoding:'utf8'});
  assert.equal(run.status,1);
  assert.equal(run.stdout,'');
  assert.ok(!run.stderr.includes('do-not-print') && !run.stderr.includes(paths[2]));
});
