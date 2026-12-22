'use strict';

// Does a listing name the product a broad request asks for? Used to keep listings beside a clarifying
// question, so an unsure answer is no: the buyer still gets the question.
//
// Word overlap is not enough. In "yoga mat black" the last word is a color, and in "lamp for office" it is a
// place. So find the product word of the request, and require the listing to be that kind of product:
// "Coffee Table Book" is a book, not a table.
const { same, sharedProductLength } = require('./catalogSubject');

const MAX_TEXT = 512;
const set = words => new Set(words.split(' '));

// Words that describe a product but never name it. Dropped only from the end, so "orange juice" or
// "travel pillow" keep theirs. A word that also names a product (cream, rose) is left out.
const DESCRIPTORS = set('black white grey gray silver gold golden red blue green yellow pink purple brown beige navy ' +
  '黑色 白色 灰色 红色 紅色 蓝色 藍色 绿色 綠色 黄色 黃色 粉色 紫色 棕色 大号 中号 小号 ' +
  'ivory orange teal turquoise burgundy khaki multicolor multicolour clear transparent matte glossy ' +
  'xs s m l xl xxl xxxl mini small medium large big huge oversized compact portable lightweight ' +
  'wireless bluetooth cordless waterproof washable adjustable foldable reusable new size sized color colour ' +
  'men mens women womens unisex kid kids boys girls adult adults toddler toddlers baby');
// Dropped from the end like a color, but a leather sofa is still not a fabric one.
const MATERIALS = set('stainless steel wood wooden metal aluminum aluminium plastic ceramic bamboo cotton leather linen silicone');
// Only after a number: "battery pack" is a product, "2 pack" is not.
const UNIT = /^(?:oz|ml|g|kg|lbs?|cm|mm|inch|inches|ft|feet|gb|tb|pcs?|pieces?|packs?|panels?|seaters?|count|ct)$/;
// The request's own phrasing. Never part of the product.
const FILLER = set('i me my we our you your a an the some any please show find get give need want looking look search ' +
  'buy shop purchase order recommend suggest best better good great nice cheap cheapest affordable budget top popular ' +
  'to is are am do does can could would like us');
// A request for one of these names no product.
const GENERIC = set('something anything thing things stuff product products item items gift gifts present presents idea ' +
  'ideas option options 礼物 禮物 东西 東西 recommendation recommendations suggestion suggestions deal deals sale one ones');
const CONTAINER = /^(?:sets?|kits?|bundles?)$/;
const LINK = /^(?:for|with|without|under|below|over|around|from|by|at)$/;

const words = text => text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
const describes = word => DESCRIPTORS.has(word) || /^\p{N}/u.test(word);
const trimEnd = list => {
  let end = list.length;
  while (end && (describes(list[end - 1]) || MATERIALS.has(list[end - 1]) ||
    (UNIT.test(list[end - 1]) && /^\p{N}/u.test(list[end - 2] || '')))) end--;
  return list.slice(0, end);
};

// The words before "for ...", "with ..." or "in black". "In" alone can be part of a name ("plug in light").
function mainPhrase(list) {
  let start = 0;
  while (start < list.length && (LINK.test(list[start]) || list[start] === 'of' || list[start] === 'in')) start++;
  const rest = list.slice(start);
  const cut = rest.findIndex((w, i) => LINK.test(w) ||
    (w === 'in' && (i + 1 === rest.length || describes(rest[i + 1]) || MATERIALS.has(rest[i + 1]))));
  return trimEnd(cut < 0 ? rest : rest.slice(0, cut));
}

// "Set of 4 plates" is about plates.
const withoutCount = text => text.replace(/\b(?:sets?|packs?|pairs?) of\b(?:\s+\d+)?/gi, ' ');

function requestedProduct(query) {
  if (typeof query !== 'string') return null;
  let phrase = mainPhrase(words(withoutCount(query.slice(0, MAX_TEXT))).filter(w => !FILLER.has(w)));
  const container = phrase.length > 1 && CONTAINER.test(phrase.at(-1));
  if (container) phrase = trimEnd(phrase.slice(0, -1));
  return phrase.length && !GENERIC.has(phrase.at(-1)) ? { phrase, container } : null;
}

// Separators usually set a brand, color or feature apart from the name: "Desk Lamp - Black | Brand".
const parts = text => withoutCount(text.slice(0, MAX_TEXT)).split(/[,;:|()[\]/&]|\s[-–—]\s/).slice(0, 8)
  .map(part => mainPhrase(words(part))).filter(part => part.length);

// "Yoga mat" needs both words: "Office Chair Mat" is another product. This also covers a color or an adjective
// missing from the list above, in any language: "zapatos negros" is not every black thing.
function isProduct(phrase, listed, known) {
  const name = CONTAINER.test(listed.at(-1)) ? trimEnd(listed.slice(0, -1)) : listed;
  if (!name.length) return false;
  const shared = same(name.at(-1), phrase.at(-1)) ? 1 : sharedProductLength(phrase, name);
  const before = shared && phrase.at(-1 - shared);
  return Boolean(shared) && (!before || describes(before) || known.some(w => same(w, before)));
}

function namesRequestedProduct(query, row) {
  const request = requestedProduct(query);
  const title = row?.title || row?.name || row?.canonical_title;
  if (!request || typeof title !== 'string') return false;
  const known = words(title.slice(0, MAX_TEXT));
  if (request.container && !known.some(w => CONTAINER.test(w))) return false;
  const brand = row.brand || row.vendor;
  if (typeof brand === 'string') known.push(...words(brand.slice(0, MAX_TEXT)));
  return parts(title).some(part => isProduct(request.phrase, part, known));
}

module.exports = { namesRequestedProduct };
