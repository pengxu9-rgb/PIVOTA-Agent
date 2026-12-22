'use strict';

// Does a listing name the product a broad request asks for? Used to keep listings beside a clarifying
// question, so an unsure answer is no: the buyer still gets the question.
//
// Word overlap is not enough. In "yoga mat black" the last word is a color, and in "lamp for office" it is a
// place. So find the product word of the request, and require the listing to be that kind of product with every
// other describing word of the request beside it: "Door Mat for Yoga Studio" is a door mat.
const { same, isAccessory, sharedProductLength } = require('./catalogSubject');

const MAX_TEXT = 512;
const set = words => new Set(words.split(' '));

// Never the product at the end of a phrase. Colors and sizes are often options a title leaves out, so a listing
// that says nothing about them is kept. One that names another color is not.
const COLORS = set('black white gray silver gold golden red blue green yellow pink purple brown beige navy ivory teal ' +
  'turquoise burgundy khaki 黑色 白色 灰色 红色 紅色 蓝色 藍色 绿色 綠色 黄色 黃色 粉色 紫色 棕色');
const SIZES = set('xs s m l xl xxl xxxl small medium large big huge oversized size sized new color colour 大号 中号 小号');
// Also never the product at the end, but the listing must say them: a leather sofa is not a fabric one.
const ATTRIBUTES = set('orange clear transparent matte glossy multicolor multicolour mini compact portable lightweight ' +
  'wireless cordless waterproof washable adjustable foldable reusable men mens women womens unisex kid kids boys ' +
  'girls adult adults toddler toddlers baby stainless steel wood wooden metal aluminum aluminium plastic ceramic ' +
  'bamboo cotton leather linen silicone');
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
// For these, what follows "for" says which one: a case for a phone is not a guitar case.
const FITTED = /^(?:mats?|bags?|brush|brushes|bulbs?|racks?|lids?|straws?|filters?|refills?|parts?|carriers?|organi[sz]ers?|caps?|shades?|hooks?|mounts?|toppers?|batter(?:y|ies)|remotes?|covers?|sheets?|food|toys?)$/;
// A toy, a picture or a spare part of the thing.
const NOT_THE_THING = /^(?:toys?|dolls?|dollhouse|pretend|miniature|replica|costume|posters?|stickers?|decals?|replacement|spare)$/;
const ALIAS = new Map([['grey', 'gray'], ['bluetooth', 'wireless']]);

const words = text => (text.slice(0, MAX_TEXT).normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [])
  .map(w => ALIAS.get(w) || w);
const optional = (word, i, list) => COLORS.has(word) || SIZES.has(word) || /^\p{N}/u.test(word) ||
  (UNIT.test(word) && /^\p{N}/u.test(list[i - 1] || ''));
const describes = (word, i, list) => optional(word, i, list) || ATTRIBUTES.has(word);
const trimEnd = list => {
  let end = list.length;
  while (end && describes(list[end - 1], end - 1, list)) end--;
  return list.slice(0, end);
};

// The words before "for ...", "with ..." or "in black", and those after it. "In" alone can be part of a name
// ("plug in light").
function splitAtLink(list) {
  let start = 0;
  while (start < list.length && (LINK.test(list[start]) || list[start] === 'of' || list[start] === 'in')) start++;
  const rest = list.slice(start);
  const cut = rest.findIndex((w, i) => LINK.test(w) ||
    (w === 'in' && (i + 1 === rest.length || describes(rest[i + 1], i + 1, rest))));
  return cut < 0 ? { main: rest, link: '', after: [] } : { main: rest.slice(0, cut), link: rest[cut], after: rest.slice(cut + 1) };
}

// "Set of 4 plates" is about plates.
const withoutCount = text => text.slice(0, MAX_TEXT).replace(/\b(?:sets?|packs?|pairs?) of\b(?:\s+\d+)?/gi, ' ');

// The product words at the end of a phrase, without "set" or "kit".
function productOf(main) {
  const trimmed = trimEnd(main);
  const container = trimmed.length > 1 && CONTAINER.test(trimmed.at(-1));
  return { name: container ? trimEnd(trimmed.slice(0, -1)) : trimmed, container };
}

function requestedProduct(query) {
  if (typeof query !== 'string') return null;
  const all = words(withoutCount(query)).filter(w => !FILLER.has(w));
  const { main, link, after } = splitAtLink(all);
  const { name, container } = productOf(main);
  const product = name.at(-1);
  if (!product || GENERIC.has(product)) return null;
  const fitted = link === 'for' && (FITTED.test(product) || isAccessory(product));
  return { all, main, name, container, target: fitted ? after.filter((w, i) => !optional(w, i, after)) : [] };
}

// The first part of a title that names something: "Desk Lamp - Black | Brand". A leading brand is skipped.
function namedPart(title, brand) {
  const isBrand = main => main.every(w => brand.includes(w));
  return withoutCount(title).split(/[,;:|()[\]/&]|\s[-–—]\s/).slice(0, 8).map(part => splitAtLink(words(part)).main)
    .find(main => productOf(main).name.length && !isBrand(main));
}

function namesRequestedProduct(query, row) {
  const request = requestedProduct(query);
  const title = row?.title || row?.name || row?.canonical_title;
  if (!request || typeof title !== 'string') return false;
  const brandText = row.brand || row.vendor;
  const brand = typeof brandText === 'string' ? words(brandText) : [];
  const listed = namedPart(title, brand);
  if (!listed) return false;
  const { name } = productOf(listed);
  const shared = same(name.at(-1), request.name.at(-1)) ? 1 : sharedProductLength(request.name, name);
  if (!shared) return false;

  const titleWords = words(title);
  const has = (list, word) => list.some(w => same(w, word));
  if (titleWords.some(w => NOT_THE_THING.test(w) && !has(request.all, w))) return false;
  if (request.container && !titleWords.some(w => CONTAINER.test(w))) return false;
  const colors = titleWords.filter(w => COLORS.has(w));
  const wanted = request.all.filter(w => COLORS.has(w));
  if (colors.length && wanted.length && !wanted.some(w => colors.includes(w))) return false;

  // Every describing word must stand with the product, before any "for ...", or be the brand.
  const end = request.name.length;
  return request.main.every((w, i) => (i >= end - shared && i < end) || optional(w, i, request.main) ||
    CONTAINER.test(w) || has(listed, w) || has(brand, w)) && request.target.every(w => has(titleWords, w));
}

module.exports = { namesRequestedProduct };
