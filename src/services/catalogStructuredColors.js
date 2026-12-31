'use strict';

const {validateCatalogColors} = require('./catalogColorValidation');

// structuredSkuFacts verifies the complete, independently reviewed SKU,
// class, attributes and bilingual title binding before this local veto.
// Only the grain dimension currently has reviewed non-color semantics.
// Fields such as finish, frame and pattern can also express real colors.
const script = {
  'zh-Hans': /^\p{sc=Han}+$/u,
  'zh-Hant': /^\p{sc=Han}+$/u,
  ja: /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]+$/u,
  ko: /^\p{sc=Hangul}+$/u,
};
const text = s=>typeof s==='string' && s.length>0 && s.length<=512 &&
  s.trim()===s && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s);
const normalize = s=>s.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ');
const brandModel = /^\S+\s+[a-z]{1,12}-?\d+[a-z0-9]*\s+/iu;
// Masking can hide a negation that the original color check would see.
// Abstain on a negated title, even when it might concern a different field.
const negation = /\b(?:no|not|non|without|except|excluding|exclude|minus|free)\b|[不非无無没沒]|除外|除去|なし|ではな|じゃな|以外|を除く|抜き|아니|아닌|아님|제외|없|말고/iu;

function mask(title,phrase) {
  // Literal whole phrases only. Reject a second occurrence even in
  // another case or a compatibility spelling. Never mask a brand/model.
  const folded = normalize(title), term = normalize(phrase);
  if(folded.indexOf(term)!==folded.lastIndexOf(term))return null;
  const at = title.indexOf(phrase);
  if(at<0 || !(' '+title+' ').includes(' '+phrase+' '))return null;
  const prefix = title.match(brandModel);
  if(prefix && at<prefix[0].length)return null;
  return title.slice(0,at)+'#'+title.slice(at+phrase.length);
}

// The normal palette avoids matching loanword fragments inside compounds.
// Here a span can remove information, so check embedded colors as well.
// Keep the check bounded to short options. A single Han root inside a
// longer term is ambiguous and cannot by itself establish a color.
function colorFreeOption(phrase,same) {
  const letters = [...phrase];
  if(letters.length>16 || !same('#',phrase))return false;
  for(let i=0;i<letters.length;i++){
    const min = /\p{sc=Han}/u.test(letters[i]) ? 2 : 1;
    for(let n=min;n<letters.length && i+n<=letters.length;n++){
      if(!same('#',letters.slice(i,i+n).join('')))return false;
    }
  }
  return true;
}

function validateStructuredColors(input) {
  if(!input || typeof input!=='object')return false;
  const {title,native_title,locale,attributes,spans} = input;
  if(!text(title) || !text(native_title) || typeof locale!=='string' || !Object.hasOwn(script,locale) ||
     !attributes || typeof attributes!=='object' || Array.isArray(attributes) ||
     !Array.isArray(spans) || spans.length>1)return false;
  const same = (a,b)=>validateCatalogColors({title:a,native_title:b,locale});
  // A declared color cannot disappear from both titles. Require the full
  // value on the source side, independently of the bilingual palette.
  const body = normalize(title.replace(brandModel,''));
  const declared = [];
  for(const [field,value] of Object.entries(attributes)){
    if(!/(?:colou?r|shade|hue|tint)/iu.test(field))continue;
    if(!text(value))return false;
    const term = normalize(value).replace(/_/gu,' ');
    if(!(' '+body+' ').includes(' '+term+' '))return false;
    declared.push(term);
  }
  if(!spans.length)return same(title,native_title);

  const span = spans[0];
  if(!span || span.field!=='grain' || !Object.hasOwn(attributes,span.field))return false;
  const {source,translated} = span;
  if(!text(source) || !text(translated) || source!==attributes[span.field] ||
     !/^[a-z]+(?: [a-z]+)*$/u.test(source) || !script[locale].test(translated) ||
     negation.test(normalize(title)) || negation.test(normalize(native_title)))return false;

  // Refuse ambiguous assignments across option dimensions and translations
  // which contain an explicit color, even if that color also occurs elsewhere.
  for(const [key,value] of Object.entries(attributes)){
    if(key!==span.field && typeof value==='string' &&
       (' '+normalize(value).replace(/[_-]/gu,' ')+' ').includes(' '+source+' '))return false;
  }
  if(!colorFreeOption(translated,same))return false;
  const left = mask(title,source), right = mask(native_title,translated);
  if(!left || !right || !same(left,right))return false;
  if(declared.length && (declared.some(c=>same(c,'#')) ||
      !same(declared.join(' # '),left.replace(brandModel,''))))return false;
  // A multiword option must never consume a color. For a single word,
  // moving it away from its neighbors must preserve the source palette
  // (e.g. splitting "cool white" into two tokens would change it).
  if(same(source,'#'))return same(title,native_title);
  return !source.includes(' ') && same(title,left+' # '+source);
}

module.exports = {validateStructuredColors};
