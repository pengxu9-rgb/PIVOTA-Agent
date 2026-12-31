'use strict';

// Local-only English catalog projection. A synchronous, trusted process
// dependency can supply literal translations. Never read a translation or
// callback from the request, and never use the output for supplier search.
const { hasSensitiveCatalogText, prepareShopifyQuery, MAX_QUERY_LENGTH } = require('./catalogSearchQuery');
const EAST = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;

// Dimensions and classifiers are shared across categories. No inferred
// currency conversion, relative sizes, product aliases, or brand translation.
const units = [
  ['mm', '毫米|ミリメートル|밀리미터'], ['cm', '厘米|公分|センチメートル|センチ|센티미터'],
  ['m', '公尺|米|メートル|미터'], ['inch', '英寸|吋|インチ|인치|inches|inch'],
  ['ml', '毫升|ミリリットル|밀리리터'], ['l', '公升|升|リットル|리터'],
  ['mg', '毫克|ミリグラム|밀리그램'], ['kg', '千克|公斤|キログラム|킬로그램'],
  ['g', '克|グラム|그램'], ['w', '瓦特|瓦|ワット|와트'],
  ['pack', '件装|件裝|件組|個入り|本入り|枚入り|개입|packs?'],
];
const measure = new RegExp('(\\d+(?:\\.\\d+)?)\\s*[-‐]?\\s*(' +
  units.map(([, choices]) => choices).join('|') + ')(?![a-z])', 'giu');
const canonical = units.map(([unit, choices]) => [unit, new RegExp('^(?:' + choices + ')$', 'iu')]);

function normalizeDimensions(input) {
  return input.normalize('NFKC').replace(/\bpacks? of (\d+)/giu, '$1 pack')
    .replace(measure, (_, number, name) =>
      ' ' + number + ' ' + canonical.find(([, rule]) => rule.test(name))[0] + ' ')
    .replace(/\s+/gu, ' ').trim();
}

// A small set of category-independent option words can be projected
// without an English product dictionary, e.g. "Laptop sleeve, 黒, 14インチ".
// Use the same projection as an omission guard for supplied translations.
const attributes = [
  ['black', '黑色|黒色|黒|ブラック|검정색|검정|블랙'],
  ['white', '白色|白|ホワイト|하얀색|흰색|화이트'],
  ['red', '紅色|红色|赤色|赤|レッド|빨간색|빨강|레드'],
  ['blue', '蓝色|藍色|青色|青|ブルー|파란색|파랑|블루'],
  ['purple', '紫色|パープル|보라색'], ['pink', '粉红色|粉紅色|ピンク|분홍색|핑크'],
  ['green', '绿色|綠色|緑色|グリーン|초록색'], ['transparent', '透明|투명'],
  ['glass', '玻璃|ガラス|유리'], ['silicone', '硅胶|矽膠|シリコーン|실리콘'],
  ['stainless steel', '不锈钢|不鏽鋼|ステンレス|스테인리스'],
  ['diameter', '直径|直徑|지름'], ['length', '长度|長度|長さ|길이'],
  ['width', '宽度|寬度|幅|너비'], ['height', '高度|高さ|높이'],
];
const attributeWords = new Set([...attributes.flatMap(([name]) => name.split(' ')),
  ...units.map(([name]) => name), 'mah', 'hz', 'gb', 'tb', 'kw', 'oz', 'lb', 'ft', 'in']);
const options = new Map(attributes.flatMap(([en, choices]) => choices.split('|').map(c => [c,en])));
const attached = new RegExp([...options.keys()].filter(w => w.length > 1)
  .sort((a,b) => b.length-a.length).join('|'),'gu');
const attr = new RegExp('(?<!\\p{L})(' + [...options.keys()].join('|') + ')(?!\\p{L})','gu');
function optionText(content) {
  return normalizeDimensions(content).replace(attr, key => ' ' + options.get(key) + ' ').replace(/\s+/gu,' ').trim();
}

// Only standalone, whole labels with a reversible spelling. Do not
// replace individual syllables, map brands, or infer a missing measure.
function attributeSpellings(label) {
  const entry = attributes.find(([name]) => name === label);
  return entry ? entry[1].split('|').filter(word => word.length > 1) : [];
}

function proof(text) {
  const normalized = optionText(text).toLowerCase();
  return {
    numbers: normalized.match(/\d+(?:\.\d+)?/gu) || [],
    measures: [...normalized.matchAll(/(\d+(?:\.\d+)?)\s*[-‐]?\s*(mm|cm|m|inch|ml|l|mg|kg|g|w|pack|mah|hz|gb|tb|kw|oz|lb|ft)(?![a-z])/giu)]
      .map(m => m[1] + m[2]),
    codes: normalized.match(/\b(?:[a-z]{1,8}-?\d+[a-z0-9]*|(?:type|usb)[ -][a-z])\b/giu) || [],
    latin: normalized.match(/[a-z]+/gu) || [],
  };
}

function retains(source, translated) {
  const a = proof(source), b = proof(translated);
  // Attached options (蓝色水杯) must survive even when they are not
  // standalone tokens. Single-character words inside compounds are
  // ambiguous, so only require those at an explicit word boundary.
  for (const word of source.match(attached) || []) {
    if (!options.get(word).split(' ').every(part => b.latin.includes(part))) return false;
  }
  for (const key of ['numbers', 'measures', 'codes']) {
    if (a[key].sort().join('|') !== b[key].sort().join('|')) return false;
  }
  return a.latin.every(t => b.latin.includes(t));
}

function englishProjection(original, content, translate) {
  const text = original.normalize('NFKC').trim();
  if (!EAST.test(text) || text.length > MAX_QUERY_LENGTH ||
      /(?:不含|不带|不帶|无|無|除外|なし|無し|抜き|없는|제외|없이|\b(?:no|without|free|except)\b)/iu.test(content)) return null;
  let proposed = optionText(content);
  if (EAST.test(proposed)) {
    if (typeof translate !== 'function') return null;
    try { proposed = translate(text, proposed); } catch { return null; }
  }
  if (typeof proposed !== 'string' || !proposed || proposed.length > MAX_QUERY_LENGTH ||
      /[\p{C}@]/u.test(proposed) || EAST.test(proposed)) return null;
  const normalized = normalizeDimensions(proposed);
  // Bare translated dimensions and colors cannot establish a product.
  const terms = normalized.toLowerCase().match(/[a-z]+/gu) || [];
  if (!terms.some(word => !attributeWords.has(word))) return null;
  const prepared = prepareShopifyQuery(normalized);
  if (!prepared || prepared.redactions || prepared.text !== normalized || hasSensitiveCatalogText(normalized) ||
      !retains(content, normalized)) return null;
  return normalized;
}

// Adapt an in-process segment translator. Keep amounts, ASCII brand and
// model tokens, and normalized attributes out of the translation model.
// The caller supplies the model and may abstain on unsupported fragments.
// No new I/O, remote fallback, request cache or input-controlled locale.
function createLocalCatalogTranslator(translateSegment) {
  if (typeof translateSegment !== 'function') throw new TypeError('Expected a local translator');
  return function project(text, content) {
    if (typeof content !== 'string' || !content || content.length > MAX_QUERY_LENGTH) return null;
    const language = /\p{sc=Hangul}/u.test(text) ? 'ko'
      : /[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(text) ? 'ja' : 'zh';
    const segments = content.split(/([\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}ー]+(?: +[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}ー]+)*)/u);
    if (segments.length > 25) return null;
    for (let i = 1; i < segments.length; i += 2) {
      const part = translateSegment(language, segments[i]);
      if (typeof part !== 'string' || !/^[A-Za-z]+(?:[ -][A-Za-z]+){0,11}$/.test(part) ||
          part.length > 90) return null;
      // Preserve separated option words. A single broad translation of
      // multiple terms cannot prove that no qualifier was dropped.
      if (part.split(/[ -]/u).length < segments[i].trim().split(/ +/u).length) return null;
      segments[i] = ' ' + part + ' ';
    }
    return segments.join('').trim().replace(/ +/g, ' ');
  };
}

module.exports = { englishProjection, normalizeDimensions, createLocalCatalogTranslator, optionText, retains, attributeSpellings };
