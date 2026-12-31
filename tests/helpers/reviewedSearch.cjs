'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {pending,validationFor}=require('./skuReview.cjs');
const sha=raw=>createHash('sha256').update(raw).digest('hex');
const record={merchant_id:'merchant-A',platform:'shopify',source_product_id:'550',product_key:'p-x',
  sku_key:'sku-x',source_variant_id:'411',title:'Northwind AB-250 bottle blue 350 ml',brand:'Northwind'};
const query='水杯 蓝色 350毫升';

const host='offline-store.local';
function setup(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reviewed-sku-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'bundle');
  const {review,canonical,translations}=pending({revision:'r1',
    records:[{...record,titles:{'zh-Hans':'北风 AB-250 '+query}}]});
  const validation=validationFor({canonical,translations});
  validation.rows[0].category='agree';
  const issued_at=Date.now()-500, expires_at=issued_at+60000;
  const window={valid_from:issued_at,expires_at};
  Object.assign(review,{store_host:host,purpose:'catalog_search_v1',review_id:'r-1'});
  review.listings[0].canonical_url='https://'+host+'/products/bottle?variant=411';
  Object.assign(review.authority,window);
  Object.assign(validation,{...window,purpose:'search_translation_validation_v1'});
  const {merchant_id,platform,market,currency,revision,canonical_sha256,translations_sha256}=review.authority;
  const facts={merchant_id,platform,market,currency,revision,canonical_sha256,translations_sha256,...window,
    purpose:'search_sku_facts_v1',active:true,facts_id:'fact-1',validation_id:validation.validation_id,
    review_id:review.review_id,items:[]};
  const packet={version:'reviewed-search-v1',issued_at,expires_at,payload:{review,validation,canonical,translations,facts}};
  const env={MERCHPAZ_REVIEWED_SKU_MODE:'search-v1',MERCHPAZ_REVIEWED_SKU_FILE:file,
    MERCHPAZ_REVIEWED_SKU_REVISION:revision,MERCHPAZ_REVIEWED_SKU_REVIEW_ID:review.review_id};
  function write(bytes=JSON.stringify(packet)){
    fs.writeFileSync(file,bytes);
    env.MERCHPAZ_REVIEWED_SKU_SHA256=sha(bytes);
    return bytes;
  }
  write();
  return {file,env,packet,write};
}
module.exports={setup,record,query,host};
