'use strict';
// Synthetic test fixtures only. A seller feed cannot approve itself.
const {feedDigest,canonicalDigest}=require('../../src/services/catalogSkuEnrichment');
const {createReviewedSkuLookup}=require('../../src/services/catalogSkuPipeline');
function freeze(x) {
  if (x && typeof x==='object') {
    Object.values(x).forEach(freeze);
    Object.freeze(x);
  }
  return x;
}
function pending({revision,records,slug='bottle'}) {
  const canonical=[],translations=[],listings=[];
  const locales=Object.keys(records[0].titles);
  const common={market:'US',currency:'USD',revision};
  for(const {titles,brand,title,...id} of records) {
    const row={...id,...common,title,brand};
    canonical.push(row);
    listings.push({sku_key:id.sku_key,canonical_url:'https://panel.example/products/'+slug+'?variant='+id.source_variant_id});
    for(const [locale,native_title] of Object.entries(titles)){
      translations.push({...common,...id,locale,native_title,canonical_digest:canonicalDigest(row)});
    }
  }
  const authority={...common,platform:'shopify',merchant_id:canonical[0].merchant_id,enabled:true,
    valid_from:1,expires_at:100,locales,canonical_sha256:feedDigest(canonical),translations_sha256:feedDigest(translations)};
  return {canonical,translations,review:{active:true,review_id:'offline',purpose:'offline_catalog_evaluation',
    store_host:'panel.example',authority,listings}};
}
// Simulated second-party verdicts for unit tests, never issued at runtime.
function validationFor({canonical,translations}) {
  const {merchant_id,platform,market,currency,revision}=canonical[0];
  const aliases=Object.entries({'zh-Hans':'北风','zh-Hant':'北風',ja:'ノース',ko:'노스'})
    .map(([locale,alias])=>({brand:'Northwind',locale,alias}));
  return {merchant_id,platform,market,currency,revision,active:true,
    purpose:'offline_translation_validation',validation_id:'validator',valid_from:1,expires_at:100,
    model_revision:'2c4055b12046f11709e9df2c122e59ffbdc2f900',aliases,
    rows:translations.map(({sku_key,locale,canonical_digest,native_title})=>({
      sku_key,locale,canonical_digest,score:0.85,pass:true,category:'unknown',
      native_title_sha256:require('node:crypto').createHash('sha256').update(native_title).digest('hex'),
    }))};
}
function fixture(args) {
  const {canonical,translations,review}=pending(args);
  freeze(review);
  const validation=freeze(validationFor({canonical,translations}));
  return createReviewedSkuLookup({canonical,translations,now:()=>10,readApproval:()=>review,readValidation:()=>validation});
}
module.exports={fixture,pending,freeze,validationFor};
