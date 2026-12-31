'use strict';

// The registry is independent of the proposed translations. Supply a reviewed
// snapshot for this seller and catalog revision. Do not learn aliases from
// buyer text, machine translations, or the SKU titles being evaluated.
const {isProxy} = require('node:util').types;
const SCOPE = ['merchant_id','platform','market','currency','revision'];
const LOCALES = new Set(['zh-Hans','zh-Hant','ja','ko']);
const INVALID = () => { throw new TypeError('invalid catalog brand registry'); };
const id = s => typeof s === 'string' && /^[a-z0-9][a-z0-9:_.-]{0,254}$/i.test(s);
const normalize = s => s.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
const text = (s,max) => typeof s === 'string' && s.length > 0 && s.length <= max &&
  s.trim() === s && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s) && /\p{L}/u.test(s);
const model = /^[a-z]{1,12}-?\d+[a-z0-9]*(?= |$)/u;

function data(obj,key) {
  const d = Object.getOwnPropertyDescriptor(obj,key);
  if (!d || !d.enumerable || !Object.hasOwn(d,'value')) INVALID();
  return d.value;
}
function record(value, keys) {
  if (!value || typeof value !== 'object' || isProxy(value) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== keys.length) INVALID();
  return Object.fromEntries(keys.map(k => [k,data(value,k)]));
}

function createBrandValidator(registry) {
  const scope = record(registry,[...SCOPE,'aliases']);
  const {aliases} = scope;
  if (!SCOPE.every(k => id(scope[k])) || scope.platform !== 'shopify' ||
      !/^[A-Z]{2}$/.test(scope.market) || !/^[A-Z]{3}$/.test(scope.currency) ||
      !Array.isArray(aliases) || isProxy(aliases) || aliases.length>20000 ||
      Reflect.ownKeys(aliases).length !== aliases.length+1) INVALID();

  const names = new Map();
  const owner = new Map();
  let longest = 0;
  for (let i=0;i<aliases.length;i++) {
    const entry = record(data(aliases,i),['brand','locale','alias']);
    if (!LOCALES.has(entry.locale) || !text(entry.brand,128) || !text(entry.alias,128)) INVALID();
    const brand = normalize(entry.brand), alias = normalize(entry.alias);
    if (!names.has(brand)) names.set(brand,new Map());
    const translations = names.get(brand);
    // A title must have one independently attested localized brand for
    // its locale. Refuse collisions, even with another canonical name.
    if (translations.has(entry.locale)) INVALID();
    translations.set(entry.locale,alias);
    for (const name of [brand,alias]) {
      if (owner.has(name) && owner.get(name)!==brand) INVALID();
      owner.set(name,brand);
      longest = Math.max(longest,name.split(' ').length);
    }
  }

  // Verify whole names with explicit boundaries, including multiword
  // labels. Never resolve a prefix match by guessing the longer brand.
  function hasConflict(value, expected) {
    const tokens = value.split(' ');
    for (let i=0;i<tokens.length;i++) {
      let part = '';
      for (let j=i;j<Math.min(i+longest,tokens.length);j++) {
        part += (j===i?'':' ')+tokens[j];
        const found = owner.get(part);
        if (found && (found!==expected || i!==0)) return true;
      }
    }
    return false;
  }

  return function validateBrand(row,locale,nativeTitle) {
    try {
      if (!row || typeof row !== 'object' || isProxy(row) || !LOCALES.has(locale) ||
          !SCOPE.every(k=>data(row,k)===scope[k]) || !text(nativeTitle,512)) return false;
      const title = data(row,'title');
      if (!text(title,512)) return false;
      const brand = Object.hasOwn(row,'brand') ? data(row,'brand') : null;
      const original = normalize(title), translated = normalize(nativeTitle);
      if (brand===null) {
        // Approved unbranded products need no invented brand. An unlabelled
        // SKU cannot acquire a registered brand or a new model in translation.
        if (hasConflict(original,null) || hasConflict(translated,null)) return false;
        const models = value => value.split(' ').filter(t => model.test(t)).sort().join('|');
        return models(original)===models(translated);
      }
      if (!text(brand,128)) return false;
      const expected = normalize(brand);
      const alias = names.get(expected)?.get(locale);
      if (!alias || !original.startsWith(expected+' ') ||
          hasConflict(original,expected) || hasConflict(translated,expected)) return false;
      const rest = original.slice(expected.length+1);
      const code = rest.match(model)?.[0];
      return [alias,expected].some(name=>{
        if (!translated.startsWith(name+' ')) return false;
        const localized = translated.slice(name.length+1);
        return localized.match(model)?.[0]===code;
      });
    } catch { return false; }
  };
}

module.exports = {createBrandValidator};
