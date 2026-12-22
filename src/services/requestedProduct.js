'use strict';

// Does a listing name the product a broad request asks for? Used to keep listings beside a clarifying
// question, so an unsure answer is no: the buyer still gets the question.
//
// Word overlap is not enough. In "yoga mat black" the last word is a color, and in "lamp for office" it is a
// place. So find the product word of the request, and require the listing to be that kind of product with every
// other describing word of the request beside it: "Door Mat for Yoga Studio" is a door mat.
const { same, sharedProductLength } = require('./catalogSubject');

const MAX_TEXT = 512;
const set = words => new Set(words.split(' '));

// Never the product at the end of a phrase. Colors and sizes are often options a title leaves out, so a listing
// that says nothing about them is kept. One that names another color is not.
const COLORS = set('black white gray silver gold golden red blue green yellow pink purple brown beige navy ivory teal ' +
  'turquoise burgundy khaki 黑色 白色 灰色 红色 紅色 蓝色 藍色 绿色 綠色 黄色 黃色 粉色 紫色 棕色');
// Also colors in a title, but as often a material or a fruit, so a request for one needs the listing to say it.
const SHADES = new Set([...COLORS, ...set('orange copper bronze charcoal maroon indigo')]);
const SIZES = set('xs s m l xl xxl xxxl small medium large big huge oversized size sized new color colour 大号 中号 小号');
// Also never the product at the end, but the listing must say them: a leather sofa is not a fabric one.
const ATTRIBUTES = set('orange clear transparent matte glossy multicolor multicolour mini compact portable lightweight ' +
  'wireless cordless waterproof washable adjustable foldable reusable men mens women womens unisex kid kids boys ' +
  'girls adult adults toddler toddlers baby stainless steel wood wooden metal aluminum aluminium plastic ceramic ' +
  'bamboo cotton leather linen silicone castiron');
// Only after a number: "battery pack" is a product, "2 pack" is not.
const UNITS = 'oz|ml|g|kg|lbs?|cm|mm|inch|inches|ft|feet|gb|tb|pcs?|pieces?|packs?|panels?|seaters?|count|ct|persons?|people';
const UNIT = new RegExp(`^(?:${UNITS})$`);
const MEASURE = new RegExp(`^(\\p{N}+)(${UNITS})$`, 'u');
const NUMBER = /^\p{N}+$/u;
// The request's own phrasing. Never part of the product.
const FILLER = set('i me my we our you your a an the some any please show find get give need want looking look search ' +
  'buy shop purchase order recommend suggest best better good great nice cheap cheapest affordable budget top popular ' +
  'to is are am do does can could would like us');
// A request for one of these names no product.
const GENERIC = set('something anything thing things stuff product products item items gift gifts present presents idea ' +
  'ideas option options 礼物 禮物 东西 東西 recommendation recommendations suggestion suggestions deal deals sale one ones');
const CONTAINER = /^(?:sets?|kits?|bundles?)$/;
const FOR = /^(?:for|fits|compatible)$/;
const LINK = /^(?:for|fits|compatible|with|without|under|below|over|around|from|by|at)$/;
// "Lamp for office" is any lamp, so a listing may leave these out. Anything else after "for" is the thing it has to
// fit ("band for ..."), whatever the product is, and the listing must say it.
const PLACES = set('home house office apartment bedroom bathroom kitchen living dining garage garden patio yard outdoor ' +
  'indoor travel camping hiking school gym');
const PEOPLE = set('men women');
const UNSTATED = new Set([...PLACES, ...PEOPLE, 'room']);
// Except for these, which are made for one place: a bathroom mat is not a yoga mat.
const FITTED = /^(?:mats?|bags?|brush|brushes|bulbs?|racks?|filters?|organi[sz]ers?|covers?|cases?|sheets?|hooks?|mounts?)$/;
const PET = /^(?:pets?|dogs?|puppy|puppies|cats?|kittens?)$/;
// A toy, a picture or a spare part of the thing.
const NOT_THE_THING = /^(?:toys?|dolls?|dollhouse|pretend|miniature|replica|costume|posters?|stickers?|decals?|replacement|spare)$/;
const ALIAS = new Map([['grey', 'gray'], ['bluetooth', 'wireless'], ['mens', 'men'], ['womens', 'women'],
  ['outdoors', 'outdoor'], ['indoors', 'indoor']]);

const words = text => (text.slice(0, MAX_TEXT).normalize('NFKC').slice(0, MAX_TEXT).toLowerCase()
  .replace(/\bcast[\s-]iron\b/g, 'castiron').match(/[\p{L}\p{M}\p{N}]+/gu) || [])
  .map(w => ALIAS.get(w) || w);
// Words a listing may leave out. A bare number is not one: it can be the model.
const optional = (word, i, list) => COLORS.has(word) || SIZES.has(word) || MEASURE.test(word) || /^\p{N}+x\p{N}+$/u.test(word) ||
  (NUMBER.test(word) && (UNIT.test(list[i + 1] || '') || /^sized?$/.test(list[i - 1] || ''))) ||
  (UNIT.test(word) && NUMBER.test(list[i - 1] || ''));
const describes = (word, i, list) => optional(word, i, list) || ATTRIBUTES.has(word) || /^\p{N}/u.test(word);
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
const withoutCount = text => text.slice(0, MAX_TEXT).replace(/\b(?:\d+\s+)?(?:sets?|packs?|pairs?) of\b(?:\s+\d+)?/gi, ' ');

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
  const price = after.findIndex(w => /^(?:under|below|over|around)$/.test(w));
  const fits = FOR.test(link) ? after.slice(0, price < 0 ? after.length : price) : [];
  return { all, main, name, container, fitted: FITTED.test(product),
    target: fits.filter((w, i) => !optional(w, i, fits) && !LINK.test(w) && w !== 'in') };
}

// Both name one of these, and never the same one: a white rug and a red one, 2 people and 6.
const contradicts = (wanted, listed) => wanted.length > 0 && listed.length > 0 && !wanted.some(w => listed.includes(w));
const UNIT_NAMES = { inches: 'inch', feet: 'ft', people: 'person' };
function measures(list) {
  const found = {};
  list.forEach((word, i) => {
    const [, number, unit] = word.match(MEASURE) || (NUMBER.test(word) && UNIT.test(list[i + 1] || '') ? [word, word, list[i + 1]] : []);
    if (!unit) return;
    const name = UNIT_NAMES[unit] || unit.replace(/s$/, '');
    (found[name] ||= []).push(number);
  });
  return found;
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
  if (titleWords.some(w => PET.test(w)) && !request.all.some(w => PET.test(w))) return false;
  if ([SHADES, PEOPLE, PLACES].some(group =>
    contradicts(request.all.filter(w => group.has(w)), titleWords.filter(w => group.has(w))))) return false;
  const sizes = measures(titleWords);
  if (Object.entries(measures(request.all)).some(([unit, numbers]) => contradicts(numbers, sizes[unit] || []))) return false;

  // Every describing word must stand with the product, before any "for ...", or be the brand.
  const end = request.name.length;
  return request.main.every((w, i) => (i >= end - shared && i < end) || optional(w, i, request.main) ||
    CONTAINER.test(w) || has(listed, w) || has(brand, w)) &&
    request.target.every(w => has(titleWords, w) || (UNSTATED.has(w) && !request.fitted && !titleWords.some(t => FOR.test(t))));
}

module.exports = { namesRequestedProduct };
