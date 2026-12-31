'use strict';
// Only trusted local feed exports. No query, review or merchant permission input.
const fs=require('node:fs'),assert=require('node:assert/strict');
const {optionText}=require('../../src/services/catalogLanguageBridge');
const {canonicalDigest}=require('../../src/services/catalogSkuEnrichment');
const load = path => {
  const file = fs.lstatSync(path);
  assert(file.isFile() && file.size<=64*1024*1024);
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(fs.readFileSync(path)));
};
assert.equal(process.argv.length,4);
const can=load(process.argv[2]), local=load(process.argv[3]);
assert(Array.isArray(can) && Array.isArray(local) && can.length<=20000 && local.length<=80000);
const seen=new Set();
const byKey=new Map(can.map(r=>[r.sku_key,r]));
assert.equal(can.length,byKey.size);
function prepare(c,native,locale) {
  const clean=s=>optionText(s.normalize('NFKC')).replace(/\s+/gu,' ').trim();
  return {sku_key:c.sku_key,locale,canonical_digest:canonicalDigest(c),title:c.title,native_title:native,brand:c.brand || null,
    clean_en:clean(c.title),clean_native:clean(native)};
}
const main=local.map(t=>{
  const c=byKey.get(t.sku_key);
  const key=JSON.stringify([t.sku_key,t.locale]);
  assert(!seen.has(key) && ['zh-Hans','zh-Hant','ja','ko'].includes(t.locale));
  seen.add(key);
  assert([c?.title,t.native_title].every(s=>typeof s==='string' && s.trim() && s.length<=512));
  assert(c && canonicalDigest(c)===t.canonical_digest);
  for(const k of ['merchant_id','market','currency','platform','revision','product_key','source_product_id','source_variant_id'])assert.equal(c[k],t[k]);
  return prepare(c,t.native_title,t.locale);
});
process.stdout.write(JSON.stringify(main));
