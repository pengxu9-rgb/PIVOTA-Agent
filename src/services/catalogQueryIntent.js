'use strict';

// Deterministic request grammar, after the existing privacy screen. Only outer
// request clauses are removable. The remaining product and option words are
// mandatory on this path, including words after the last noun or a comma.
// No title, supplier, brand or product dictionaries are consulted.
const EAST_ASIAN = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;
const REQUEST_PREFIX = /^(?:please|can you|could you|would you|i(?:'m| am)?|want to|would like to|need|looking for|(?:find|search|show|recommend|suggest)(?: me)?(?: a (?:shop|seller|store)| (?:purchase|buying) options)?(?: for)?|where (?:can|do) i|buy|purchase|order|a|an|the)\s+/iu;
const HAN_PREFIX = /^(?:[請请]|麻[煩烦]|[帮幫]我|我?想(?=找|看|[买買]|下[单單]|[订訂][购購])|我要|哪[裡里裏]|在哪[裡里裏]?|(?:可以|能)(?=[买買]|下[单單]|[订訂][购購])|[买買](?:到|得到)?|[订訂][购購]|下[单單]的?|搜[尋索]?|找(?:一下)?|看看|推[薦荐])/u;
const HAN_SUFFIX = /(?:[,，]?\s*(?:[帮幫]我)?(?:找|搜|推[薦荐])(?:店[铺鋪家]|商家|[卖賣]家)|[吗嗎呢])$/u;
const JA_SUFFIX = /(?:を(?:探し|検索し)(?:ています|て(?:ください)?)|を(?:買い|購入し|注文し)たい(?:です)?|(?:は|が)?どこで(?:買え|購入でき)ますか|(?:が)?欲しい(?:です)?|を(?:買える|購入できる)(?:お店|店)|を(?:見せて|教えて)(?:ください)?|をお願いします|をください)$/u;
const KO_SUFFIX = /(?:\s*(?:주문|구매)하려고\s*(?:해요|합니다)|\s*찾고\s*있(?:어요|습니다)|\s*(?:(?:검색|추천|주문)해|찾아|보여)\s*(?:주(?:세|실래)요|줘(?:요)?)|\s*(?:살|구매할)\s*수\s*있는\s*곳|\s*(?:구매하고|사고|주문하고)\s*싶(?:어요|습니다)|\s*(?:어디서\s*)?(?:살|구매할)\s*수\s*있(?:나요|어요|습니까)|\s*있나요)$/u;

function contentOf(raw) {
  let s = raw.normalize('NFKC').trim().replace(/[?!。!]+$/u, '').trim();
  // Bounded composition, e.g. a purchase clause inside a discovery request.
  for (let i = 0; i < 6; i += 1) {
    const next = s.replace(REQUEST_PREFIX, '').replace(HAN_PREFIX, '')
      .replace(HAN_SUFFIX, '').replace(JA_SUFFIX, '').replace(KO_SUFFIX, '').trim();
    if (s === next) break;
    s = next;
  }
  return s;
}

// Use the same token boundaries for the request and the title. Never use
// substring equality for numbers (5 and 50) or option codes (Pro and Pro2).
function lexical(text, fold) {
  return fold(String(text).normalize('NFKC').replace(/\bpacks? of (\d+)/giu, '$1 pack').replace(/[·•]/g, ' ').replace(/[の的]/gu, ' ')
    .replace(/(\d)\.(?=\d)/g, '$1 decimal ')
    .replace(/(\d)(?=\p{L})/gu, '$1 ').replace(/(\p{L})(?=\d)/gu, '$1 '))
    .split(' ').filter(Boolean);
}

function specPairs(text) {
  const out = new Map();
  const re = /(\d+(?:\.\d+)?)\s*[-‐]?\s*(mm|cm|km|mg|kg|ml|oz|lb|inch(?:es)?|in|ft|gb|tb|mah|hz|khz|w|kw|l|g|m|pcs?|pieces?|count|packs?|pk|ct)(?![a-z])|(\d+(?:\.\d+)?)\s*(毫升|公升|毫克|公斤|千克|厘米|公分|毫米|公尺|英寸|吋|件裝|件装|件組|개입|개|매|팩|인치|インチ|個入り|枚入り|本入り|升|克|米|斤|寸|個|件|枚|本|入)/giu;
  const s = text.normalize('NFKC').toLowerCase().replace(/\bpacks? of (\d+)/gu, '$1 pack');
  for (const m of s.matchAll(re)) {
    const unit = (m[2] || m[4]).replace(/^packs?$/, 'pack');
    if (!out.has(unit)) out.set(unit, new Set());
    out.get(unit).add(m[1] || m[3]);
  }
  return out;
}

function structuredIntent(raw, fold, force = false) {
  const source = raw.normalize('NFKC').trim();
  const text = contentOf(source);
  const pairs = specPairs(text);
  if (!force && !EAST_ASIAN.test(source) && !pairs.size && !/\b(?:fits?|compatible|compatibility)\b/iu.test(text) &&
      !/[,;()]|\s[-–—]\s|\b[a-z]{1,8}-?\d+[a-z0-9]*\b|\b(?:type|usb)[ -][a-z]\b/iu.test(text)) return null;
  if (!text) return null;
  const required = lexical(text, fold);
  // Fail closed on long structured text, never accept a truncated option list.
  if (required.length > 48 || !required.length) return { invalid: true };
  // Separate measurement-led clauses and parenthetical option lists before
  // choosing SQL anchors. Keep the complete text for verification below.
  const slices = text.split(/[,;()。·]|\s[-–—]\s|(?<=[0-9\p{L}])の/gu);
  const candidates = slices.map(s => fold(s).split(' ').filter(t =>
    t.length > 1 && !/\d/u.test(t) && !pairs.has(t) && !/^(?:a|an|the|and|of|with|for|to|in|on|at|by|from|per|without|pack|packs)$/iu.test(t)));
  let core = candidates.find(c => c.length);
  // A measurement can share a token with the product in CJK. Keep the
  // complete token as the anchor. A bare quantity is never a product.
  if (!core && pairs.size && EAST_ASIAN.test(text)) {
    const glued = fold(text).split(' ').filter(token =>
      /\d/u.test(token) && [...pairs.keys()].some(unit =>
        token.includes(unit) && EAST_ASIAN.test(token.replace(unit, ''))));
    if (glued.length) core = glued;
  }
  if (!core) return { invalid: true };
  return {
    core,
    normalizeTitle: value => fold(value.normalize('NFKC').replace(/[の·•]/gu, ' ')),
    content: text,
    // Only a measured value that matches() requires in the title itself.
    // Do not derive a catalog filter from brand, model or free text.
    requiredMeasure: Array.from(pairs.values(), values => [...values][0])[0] || null,
    matches(title, brand) {
      if (!title) return false;
      const got = new Set(lexical(title, fold));
      const brandWords = new Set(lexical(brand || '', fold));
      if (!required.every(t => got.has(t) || brandWords.has(t))) return false;
      // Exact model codes and compatibility designations are atomic. A
      // disconnected suffix elsewhere in the title is not variant proof.
      const separated = title.normalize('NFKC')
        .replace(/([a-z0-9])(?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])/giu, '$1 ')
        .replace(/([\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])(?=[a-z0-9])/giu, '$1 ');
      const padded = ' ' + fold(separated) + ' ';
      for (const [code] of text.matchAll(/\b(?:[a-z]{1,8}-?\d+[a-z0-9]*|(?:type|usb)[ -][a-z])\b/giu)) {
        if (!padded.includes(' ' + fold(code) + ' ')) return false;
      }
      const actual = specPairs(title);
      for (const [unit, values] of pairs) {
        const evidence = actual.get(unit);
        if (!evidence || evidence.size !== values.size || ![...values].every(v => evidence.has(v))) return false;
      }
      return true;
    },
  };
}

// A relative fit request with no stated reference cannot be answered by
// choosing an available size. The response carries no product or query text.
function missingCompatibility(raw) {
  const text = raw.normalize('NFKC').trim();
  const destination = /\b(?:my|our|the) destination\b|当地的?插座|當地的?插座|旅行先の|여행지\s*콘센트/iu.test(text);
  const relative = /\b(?:mine|ours|my (?:setup|device|equipment))\b|\b(?:that |will |would )?fits?[?.! ]*$|尺寸[適适]合|[這这]套[设設][备備]|我[現现目]|我[這这][個个]|手持ち|ぴったり合う|どれが合|어떤\s*크기|저한테|(?:지금|제가)\s*쓰는/iu.test(text);
  const asks = /\b(?:compatible|fits?|size|works?)\b|相容|[適适]合|配|尺寸|多大|合う|合い|合っ|対応|サイズ|호환|맞는|맞을/iu.test(text);
  const unspecified = /\bcompatible\b(?!\s+with\b)|호환되는|相容的|[适適]配的|対応の/iu.test(text);
  if (!destination && !(asks && (relative || unspecified))) return null;
  // Model and numeric specification requests retain the whole constraint
  // on the structured title path. Never answer a missing destination by size.
  if (!destination && /\d|\b(?:usb|type)[ -][a-z]\b/iu.test(text)) return null;
  const questions = destination ? [
    'Which country or outlet standard do you need?',
    '需要哪个国家或地区的插座标准？',
    '需要哪個國家或地區的插座規格？',
    '利用する国やコンセントの規格を教えてください。',
    '사용할 국가나 콘센트 규격을 알려 주세요.',
  ] : [
    'What model, size or specification should this fit?',
    '需要匹配什么型号、尺寸或规格？',
    '需要搭配什麼型號、尺寸或規格？',
    'どの型番、サイズ、規格に合わせますか？',
    '어떤 모델이나 크기, 규격에 맞아야 하나요?',
  ];
  const locale = /\p{sc=Hangul}/u.test(text) ? 4
    : /[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(text) ? 3
    : /[這個請幫當適與裝設備種應選]/u.test(text) ? 2
    : /\p{sc=Han}/u.test(text) ? 1 : 0;
  return { question: questions[locale], options: [], reason_code: 'NEEDS_CLARIFICATION', slot: 'compatibility' };
}

module.exports = { structuredIntent, missingCompatibility };
