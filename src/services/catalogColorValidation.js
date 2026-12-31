'use strict';

// Independent option consistency check. These are color values, not product
// synonyms. This veto never adds terms to search or selects a SKU. Unknown
// shade names and brand-specific codes still need native-language review.
const PALETTE = [
  ['navy', 'navy blue|navy|藏蓝色|藏藍色|深藍色|深蓝色|藏蓝|藏藍|深藍|深蓝|ネイビー|紺色|네이비|남색'],
  ['rose gold', 'rose gold|玫瑰金|ローズゴールド|로즈 골드|로즈골드'],
  ['forest green', 'forest green|森林绿|森林綠|フォレストグリーン|포레스트 그린'],
  ['olive green', 'olive green|橄榄绿|橄欖綠|オリーブグリーン|올리브 그린'],
  ['warm white', 'warm white|暖白|電球色|전구색'],
  ['cool white', 'cool white|冷白|昼光色|차가운 백색'],
  ['ruby red', 'ruby red|宝石红|寶石紅|ルビーレッド|루비 레드'],
  ['milky white', 'milky white|奶白|乳白|ミルキーホワイト|밀키 화이트'],
  ['black', 'black|哑光黑|啞光黑|消光黑|黑色|黒色|ブラック|검정색|검정|검은색|블랙'],
  ['white', 'white|白色|ホワイト|하얀색|하양|흰색|흰|백색|화이트'],
  ['red', 'red|紅色|红色|赤色|レッド|빨간색|빨강|레드'],
  ['blue', 'blue|蓝色|藍色|青色|ブルー|파란색|파랑|청색|블루'],
  ['green', 'green|绿色|綠色|緑色|グリーン|초록색|초록|녹색|그린'],
  ['yellow', 'yellow|黄色|黃色|イエロー|노란색|노랑|옐로우'],
  ['purple', 'purple|紫色|パープル|보라색|보라|퍼플'],
  ['pink', 'pink|粉色|粉红色|粉紅色|ピンク|분홍색|핑크'],
  ['orange', 'orange|橙色|オレンジ|주황색|오렌지'],
  ['brown', 'brown|棕色|褐色|茶色|ブラウン|갈색|브라운'],
  ['gray', 'grey|gray|灰色|グレー|회색|그레이'],
  ['silver', 'silver|银色|銀色|シルバー|은색|실버'],
  ['gold', 'gold|金色|ゴールド|금색|골드'],
  ['beige', 'beige|米色|ベージュ|베이지'],
  ['magenta', 'magenta|品红色|品紅色|マゼンタ|마젠타'],
  ['cyan', 'cyan|シアン|시안색'],
  ['ivory', 'ivory|象牙白|象牙色|アイボリー|아이보리'],
  ['turquoise', 'turquoise|绿松石色|綠松石色|ターコイズ|터키석색'],
  ['maroon', 'maroon|栗色|マルーン|마룬'],
  ['teal', 'teal|蓝绿色|藍綠色|ティール|청록색'],
];
const values = new Map(PALETTE.flatMap(([code, words]) => words.split('|').map(w => [w, code])));
// Longer names consume their entire span before shorter alternatives.
// Latin colors must be complete tokens (never "red" inside "infrared").
function boundaries(w) {
  if (/^[a-z]/u.test(w)) return '(?<![a-z0-9])'+w+'(?![a-z0-9])';
  // A loanword may start with a color syllable but form a different word.
  if (/\p{sc=Hangul}/u.test(w)) return '(?<!\\p{sc=Hangul})'+w+'(?!\\p{sc=Hangul})';
  if (/\p{sc=Katakana}/u.test(w)) return w+'(?![\\p{sc=Katakana}ー])';
  return w;
}
const patterns = [...values.keys()].sort((a,b)=>b.length-a.length).map(boundaries);
const color = new RegExp(patterns.join('|'),'gu');
const single = new Map(Object.entries({
  '蓝':'blue','藍':'blue','青':'blue','紅':'red','红':'red','赤':'red','黑':'black','黒':'black',
  '白':'white','綠':'green','绿':'green','緑':'green','紫':'purple','灰':'gray','黄':'yellow','黃':'yellow',
}));
const isolated = new RegExp('(?<!\\p{L})['+[...single.keys()].join('')+'](?!\\p{L})','gu');
const normalized = text=>text.normalize('NFKC').toLowerCase().replace(/[‐‑–—-]/gu,' ').replace(/\s+/gu,' ').trim();

// Single-glyph attributive color roots can be part of a compound. They
// are too ambiguous to assert an additional color in isolation. Only use
// them at a morpheme boundary to corroborate an explicit source color.
const compound = new Map([['白','white'], ['黒','black'], ['黑','black'], ['赤','red'],
  ['红','red'], ['紅','red'], ['茶','brown'],['적','red'],['갈','brown'],['백','white'],
  ['흑','black'],['녹','green'],['청','blue']]);
function colors(text, expected) {
  const seen = new Set();
  const remaining = normalized(text).replace(/[のに底]/gu,' ').replace(color, term => {
    seen.add(values.get(term));
    return ' ';
  });
  for (const token of remaining.match(isolated)||[]) seen.add(single.get(token));
  if (expected) {
    for (const token of remaining.match(/[\p{sc=Han}\p{sc=Hangul}]+/gu) || []) {
      const root = compound.get(token[0]);
      if (!expected.has(root)) continue;
      // A bare root anywhere in a noun cannot prove the presence of
      // a color option. Require a short attributive construction.
      if (token.length===2 || (token.length===3 && /^[白黒黑]/u.test(token))) seen.add(root);
    }
  }
  return seen;
}

// A negated color cannot serve as positive evidence, even if the other
// title has the same palette. Scope this refusal to adjacent option words.
function hasNegatedColor(text) {
  const s = normalized(text);
  const terms = [
    /(?:不含|没有|沒有|不带|不帶|不是|非|无|無|除去|除外|\bwithout\b|\bnot\b|\bno\b)\s*(\p{L}+)/gu,
    /(\p{L}+?)\s*(?:なし|無し|ではない|を除く|除外|以外|아닌|없음|없이|제외)/gu,
  ];
  return terms.some(pattern=>[...s.matchAll(pattern)].some(([,word])=>colors(word).size));
}

function validateCatalogColors({title,native_title,locale}={}) {
  if (!['zh-Hans','zh-Hant','ja','ko'].includes(locale) ||
      ![title,native_title].every(t => typeof t==='string' && t.length<=512 && t.trim() && !/\p{C}/u.test(t))) return false;
  // If both titles start with brand + identical model, the brand
  // itself does not attest a color (e.g. a translated brand meaning red).
  const model = /^\S+\s+([a-z]{1,12}-?\d+[a-z0-9]*)\s+/iu;
  const a = title.match(model), b = native_title.match(model);
  const branded = a && b && a[1]===b[1];
  const source = colors(branded ? title.slice(a[0].length) : title);
  const translated = colors(branded ? native_title.slice(b[0].length) : native_title, source);
  if (source.size!==translated.size || ![...source].every(c=>translated.has(c))) return false;
  return !source.size || !(hasNegatedColor(title) || hasNegatedColor(native_title));
}

module.exports={validateCatalogColors};
