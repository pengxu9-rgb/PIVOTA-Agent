'use strict';

// Separate trust boundary from the seller feed and its approval. This module
// accepts a process-owned validator snapshot, never fields on a search tool.
// Filtering happens after the ambiguity check over the full approved feed.
const {createHash} = require('node:crypto');
const {isProxy} = require('node:util').types;
const {canonicalDigest} = require('./catalogSkuEnrichment');
const {createBrandValidator} = require('./catalogBrandValidation');
const {validateCatalogColors} = require('./catalogColorValidation');
const {structuredSkuFacts} = require('./catalogStructuredSku');
const {validateStructuredColors} = require('./catalogStructuredColors');
const MODEL = '2c4055b12046f11709e9df2c122e59ffbdc2f900';
const MIN_NOUN_SCORE = 0.55;
const SCOPE = ['merchant_id','platform','market','currency','revision'];
const LOCALES = ['zh-Hans','zh-Hant','ja','ko'];
const hash = s => createHash('sha256').update(s,'utf8').digest('hex');
const check = ok => { if (!ok) throw new TypeError('independent translation validation unavailable'); };

function field(obj,key) {
  const d=Object.getOwnPropertyDescriptor(obj,key);
  check(d && d.enumerable && Object.hasOwn(d,'value'));
}
function shape(obj,keys) {
  check(obj && typeof obj==='object' && !isProxy(obj) && Object.isFrozen(obj) &&
    [null,Object.prototype].includes(Object.getPrototypeOf(obj)) && Reflect.ownKeys(obj).length===keys.length);
  for(const key of keys) field(obj,key);
}
function list(rows) {
  check(!isProxy(rows) && Array.isArray(rows) && Object.isFrozen(rows) &&
    Object.getPrototypeOf(rows)===Array.prototype && rows.length<=80000 &&
    Reflect.ownKeys(rows).length===rows.length+1);
  for(let i=0;i<rows.length;i++)field(rows,i);
}
const validId = s => typeof s==='string' && /^[a-z0-9][a-z0-9:_.-]{0,254}$/i.test(s);
const digest = s => typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
const key = (id,locale) => id+'|'+locale;

function translationGate({review,built,readValidation,readSkuFacts,serving=false,now}) {
  check(typeof readValidation==='function');
  const source=readValidation();
  shape(source,[...SCOPE,'purpose','validation_id','active','valid_from','expires_at','model_revision','aliases','rows']);
  check(source.active===true && source.purpose===(serving ? 'search_translation_validation_v1' : 'offline_translation_validation') &&
    validId(source.validation_id) && source.validation_id!==review.review_id &&
    SCOPE.every(k=>source[k]===review.authority[k]) && source.model_revision===MODEL &&
    Number.isSafeInteger(source.valid_from) && source.valid_from>=0 && Number.isSafeInteger(source.expires_at));
  const time=now();
  const valid = t=> Number.isSafeInteger(t) && t>=source.valid_from && t<source.expires_at;
  check(valid(time));
  list(source.aliases);
  for(const a of source.aliases) {
    shape(a,['brand','locale','alias']);
    check(LOCALES.includes(a.locale) && typeof a.brand==='string' && typeof a.alias==='string');
  }
  const brandOk=createBrandValidator({...Object.fromEntries(SCOPE.map(k=>[k,source[k]])),aliases:source.aliases});
  const facts=readSkuFacts===undefined ? null :
    structuredSkuFacts({readSkuFacts,review,validation:source,built,serving,now});
  list(source.rows);
  const scores=new Map();
  for(const row of source.rows) {
    const fields=['sku_key','locale','canonical_digest','native_title_sha256','score','pass','category'];
    check(row && typeof row==='object' && !isProxy(row));
    const structured=Object.hasOwn(row,'structured');
    shape(row,structured ? [...fields,'structured'] : fields);
    const {sku_key,locale,score}=row;
    check(validId(sku_key) && LOCALES.includes(locale) && digest(row.canonical_digest) &&
      digest(row.native_title_sha256) && Number.isFinite(score) && score>=-1 && score<=1 &&
      typeof row.pass==='boolean' && ['agree','conflict','unknown'].includes(row.category) && !scores.has(key(sku_key,locale)));
    if(structured) {
      check(facts);
      facts.verify(row);
    }
    scores.set(key(sku_key,locale),row);
  }
  const counts={checked:0,allowed:0,binding:0,brand:0,color:0,noun:0,sibling:0};
  const vetoed=new Set();
  for (const {titles,...record} of built.records) {
    const pin=canonicalDigest(record);
    for (const [locale,native_title] of Object.entries(titles)) {
      counts.checked++;
      const proof=scores.get(key(record.sku_key,locale));
      const reasons=[];
      let structured;
      if (!proof || proof.canonical_digest!==pin || proof.native_title_sha256!==hash(native_title)) {
        reasons.push('binding');
      } else {
        // A reviewed option map can resolve uncertainty only for this
        // exact title. It cannot override an explicit disagreement.
        if (Object.hasOwn(proof,'structured')) structured=proof.structured;
        // Exact bilingual product-class attestations take precedence. A
        // conflicting class can never be overridden by a high model score.
        // The unknown-class score experiment is for offline replay only.
        if (proof.category==='conflict' || (proof.category==='unknown' && !structured?.class_confirmed &&
            (serving || !proof.pass || proof.score<MIN_NOUN_SCORE))) reasons.push('noun');
      }
      if (!brandOk(record,locale,native_title)) reasons.push('brand');
      const titlesToCheck={title:record.title,native_title,locale};
      const colorsOk=structured ? validateStructuredColors({...titlesToCheck,...structured}) :
        validateCatalogColors(titlesToCheck);
      if (!colorsOk) reasons.push('color');
      if (reasons.length) {
        vetoed.add(key(record.product_key,locale));
        for (const why of reasons) counts[why]++;
      } else counts.sibling++;
    }
  }
  for(const r of built.records) for(const locale of Object.keys(r.titles)) {
    if(!vetoed.has(key(r.product_key,locale))) counts.allowed++;
  }
  counts.sibling-=counts.allowed;
  return Object.freeze({
    stats:Object.freeze(counts),
    permits:entry=>!vetoed.has(key(entry.product_key,entry.locale)),
    current:t=>valid(t) && readValidation()===source && (!facts || facts.current(t)),
  });
}
module.exports={translationGate};
