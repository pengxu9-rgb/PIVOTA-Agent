'use strict';

// One process-owned catalog fact snapshot, separate from the
// seller approval and the bilingual review. Never infer a match from a query.
const {isProxy} = require('node:util').types;
const {canonicalDigest} = require('./catalogSkuEnrichment');
const SCOPE = ['merchant_id','platform','market','currency','revision'];
const check = ok => { if (!ok) throw new TypeError('invalid structured SKU evidence'); };
const id = value => typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,254}$/.test(value);
const text = value => typeof value==='string' && value.trim()===value && value.length>0 &&
  value.length<=160 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
function field(obj,k) {
  const d=Object.getOwnPropertyDescriptor(obj,k);
  check(d && d.enumerable && Object.hasOwn(d,'value'));
}
function object(obj,fields) {
  check(obj && typeof obj==='object' && !isProxy(obj) && Object.isFrozen(obj) &&
    [null,Object.prototype].includes(Object.getPrototypeOf(obj)));
  const keys=Reflect.ownKeys(obj);
  if (fields) check(keys.length===fields.length && fields.every(k=>keys.includes(k)));
  for(const k of keys) field(obj,k);
  return keys;
}
function list(a,max) {
  check(Array.isArray(a) && !isProxy(a) && Object.isFrozen(a) && Object.getPrototypeOf(a)===Array.prototype &&
    a.length<=max && Reflect.ownKeys(a).length===a.length+1);
  for(let i=0;i<a.length;i++)field(a,i);
}
function attributes(a) {
  const keys=object(a);
  check(keys.length>=2 && keys.length<=64 && Object.hasOwn(a,'product_type'));
  for(const name of keys) {
    check(typeof name==='string' && /^[a-z][a-z0-9_]{0,62}$/.test(name) &&
      !['constructor','prototype'].includes(name) && text(a[name]));
  }
  return keys;
}

// Both sides describe the *complete* option set in the same source schema.
// A subset cannot distinguish a sibling. Keys and values are exact, including
// case and units. Brand aliases are validated elsewhere against the title.
function structuredSkuFacts({readSkuFacts,review,validation,built,serving=false,now}) {
  check(typeof readSkuFacts==='function');
  const data=readSkuFacts();
  object(data,[...SCOPE,'purpose','active','valid_from','expires_at','facts_id','validation_id','review_id','canonical_sha256','translations_sha256','items']);
  check(data.purpose===(serving ? 'search_sku_facts_v1' : 'offline_sku_facts') && data.active===true && id(data.facts_id) &&
    data.validation_id===validation.validation_id && data.review_id===review.review_id &&
    data.canonical_sha256===review.authority.canonical_sha256 &&
    data.translations_sha256===review.authority.translations_sha256 &&
    ![data.review_id,data.validation_id].includes(data.facts_id) &&
    SCOPE.every(k=>data[k]===validation[k]) && Number.isSafeInteger(data.valid_from) &&
    data.valid_from>=0 && Number.isSafeInteger(data.expires_at));
  const valid=t=>Number.isSafeInteger(t) && t>=data.valid_from && t<data.expires_at;
  check(valid(now()));
  list(data.items,20000);
  const catalog=new Map(built.records.map(({titles,...record})=>[record.sku_key,record]));
  const pinned=new Map();
  for (const item of data.items) {
    object(item,['sku_key','canonical_digest','attributes']);
    const {sku_key,canonical_digest,attributes:a}=item;
    const record=catalog.get(sku_key);
    check(id(sku_key) && record && !pinned.has(sku_key) && canonicalDigest(record)===canonical_digest);
    const keys=attributes(a);
    check((Object.hasOwn(a,'brand')?a.brand:null)===record.brand);
    if (Object.hasOwn(a,'model')) check(record.title.split(/\s+/u).includes(a.model));
    pinned.set(sku_key,{a,keys});
  }
  function verify(row) {
    const pin=pinned.get(row.sku_key);
    check(pin && Object.hasOwn(builtTitles.get(row.sku_key),row.locale));
    const value=row.structured;
    object(value,['attributes','spans','class_confirmed']);
    check(typeof value.class_confirmed==='boolean');
    const {attributes:a,spans}=value;
    const keys=attributes(a);
    check(pin.keys.length===keys.length && keys.every(k=>Object.hasOwn(pin.a,k) && pin.a[k]===a[k]));
    list(spans,16);
    const seen=new Set();
    for(const span of spans) {
      object(span,['field','source','translated']);
      check(typeof span.field==='string' && Object.hasOwn(a,span.field) && !seen.has(span.field) &&
        text(span.source) && text(span.translated));
      seen.add(span.field);
    }
  }
  const builtTitles=new Map(built.records.map(r=>[r.sku_key,r.titles]));
  return {verify,current:t=>valid(t) && readSkuFacts()===data};
}

module.exports={structuredSkuFacts};
