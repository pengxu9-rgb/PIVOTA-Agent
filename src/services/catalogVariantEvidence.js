'use strict';

const { normalizeDimensions, retains } = require('./catalogLanguageBridge');
const { MAX_QUERY_LENGTH } = require('./catalogSearchQuery');

// The caller has already matched a unique native title from the trusted
// seller index and validated all URL pins and the current offer in SQL.
// This check is a veto. It cannot supply a selection, price or stock level.
const EAST = /[\p{sc=Han}\p{sc=Katakana}\p{sc=Hiragana}\p{sc=Hangul}]/u;
const MODEL = /(?<![a-z0-9])[a-z]{1,12}-?[0-9]+[a-z0-9]*(?![a-z0-9])/gu;
const AMOUNT = /[0-9]+(?:\.[0-9]+)?\s*-?\s*(?:mm|cm|km|mg|kg|ml|oz|lb|inch|ft|gb|tb|mah|khz|hz|kw|w|v|l|g|m|pack|pcs?|count|ct|%)(?![a-z0-9])/gu;
const CONNECTOR = /\b(?:type|usb)\s*-?\s*[a-z]\b/gu;
const REGION = /\b(?:us|uk|eu|jp|au|kr|cn)\b/gu;

function canonical(text) {
  return normalizeDimensions(text)
    .toLowerCase()
    .replace(/[‐‑]/gu, '-')
    .replace(/(\d)\s*(?:盎司|オンス|온스)/gu, '$1 oz ')
    .replace(/(\d)\s*(?:公克|グラム)/gu, '$1 g ')
    .replace(/(\d)\s*公釐/gu, '$1 mm ')
    .replace(/(\d)\s*[- ]?\s*(mm|cm|km|mg|kg|ml|oz|lb|inch|ft|gb|tb|mah|khz|hz|kw|w|v|l|g|m|pack|pcs?|count|ct)(?![a-z0-9])/gu, '$1 $2 ')
    .replace(/(\d)\s*(?:个装|個裝|入組|入组|本組|枚組|袋装|袋裝|개들이|매입)/gu, '$1 pack ')
    .replace(/\s+/gu,' ').trim();
}

function sameList(a,b) {
  return a.length === b.length && a.every((item,i)=>item===b[i]);
}

function facts(text) {
  // Mask the model first so a number in its suffix can't be repurposed
  // as a measurement. Preserve repeated numbers and decimal boundaries.
  const rest = text.replace(MODEL, ' ');
  return [
    text.match(MODEL) || [],
    (rest.match(AMOUNT) || []).map(s => s.replace(/[\s-]/gu,'')),
    rest.match(/\d+(?:\.\d+)?/gu) || [],
    (text.match(CONNECTOR) || []).map(s=>s.replace(/[\s-]/gu,'')),
    text.match(REGION) || [],
  ];
}

function words(text) {
  return text.replace(/[の的]/gu,' ').match(/[a-z0-9]+(?:[.-][a-z0-9]+)*|[\p{sc=Han}\p{sc=Katakana}\p{sc=Hiragana}\p{sc=Hangul}ー]+/gu) || [];
}

function requestFits(query, native, primary, brand, modelVerified) {
  const candidates = [native];
  // Omit a brand/model prefix only if both seller titles have the same
  // atomic model immediately after their brand. Never drop an option.
  if (brand && primary.startsWith(brand+' ')) {
    const prefix = primary.slice(brand.length+1).match(/^[a-z]{1,12}-?\d+[a-z0-9]* /u)?.[0];
    const nativeBrand = native.split(' ')[0];
    if (prefix && native.startsWith(nativeBrand+' '+prefix)) {
      const rest = native.slice(nativeBrand.length+1+prefix.length);
      candidates.push(rest, brand+' '+prefix+rest, prefix+rest);
      // A verified private model query has its model removed before parsing.
      // The caller checks that original code again on this exact seller SKU.
      if (modelVerified === true) candidates.push(brand+' '+rest, nativeBrand+' '+rest);
    }
  }
  const requested = words(query).sort();
  const wanted = facts(query);
  return candidates.some(text => {
    if (!sameList(requested, words(text).sort())) return false;
    const present = facts(text);
    return wanted.every((group,i)=>sameList(group,present[i]));
  });
}

function verifyVariantEvidence({query, row, evidence, market, currency, modelVerified}={}) {
  if (!row || !evidence || row._semantic_bound !== true || row._variant_conflict ||
      row.source_table !== 'catalog_products' || row.catalog_track !== 'internal_merchant' ||
      typeof market !== 'string' || !/^[A-Z]{2}$/u.test(market) || market !== evidence.market ||
      typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency) || currency !== evidence.currency ||
      currency !== row.currency || !(Number.isFinite(row.price) && row.price>0) ||
      !(Number.isInteger(row.inventory_quantity) && row.inventory_quantity>0) ||
      row.availability !== 'in_stock') return false;
  for (const field of ['merchant_id','product_key','source_product_id','platform','sku_key','source_variant_id','title']) {
    if (typeof row[field] !== 'string' || !row[field].trim() || row[field] !== evidence[field]) return false;
  }
  if (evidence.brand && evidence.brand !== row.brand) return false;
  const title = evidence.native_title;
  if (![query,title,row.title].every(t => typeof t === 'string' && t.length && t.length <= 512 && !/\p{C}/u.test(t)) ||
      query.length>MAX_QUERY_LENGTH || !EAST.test(title) || !EAST.test(query) || EAST.test(row.title)) return false;
  const native = canonical(title);
  const primary = canonical(row.title);
  const a = facts(native), b = facts(primary);
  if (modelVerified === true && a[0].length !== 1) return false;
  if (!a.some(group=>group.length) || !a.every((group,i)=>sameList(group,b[i]))) return false;

  // Check translated descriptors supported by the existing
  // option normalizer. It must not inject a color or material absent
  // from the original title. This is intentionally one-way.
  if (!retains(native, primary)) return false;
  return requestFits(canonical(query), native, primary, typeof row.brand==='string' ? canonical(row.brand) : '', modelVerified);
}

module.exports = { verifyVariantEvidence };
