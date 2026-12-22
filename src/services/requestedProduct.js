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
// How a request is phrased, not what it asks for. Only at its start or end: "can" and "top" name products too.
const OPENING = new RegExp(`^(?:(?:can|could|would) (?:i|you|we)|(?:shop|look|looking|search|searching) for|(?:show|give) (?:me|us)|` +
  `(?:i|we)(?: am| are| would| will| m| re| d)?|please|need|want|like|to|get|find|buy|purchase|recommend|suggest|me|my|our|your|` +
  `an?|the|some|any|best|better|good|great|nice|cheap|cheapest|affordable|popular) `);
const CLOSING = / (?:please|good|nice|cheap|cheapest|affordable)$/;
const ARTICLE = /^(?:an?|the|my|our|your|some|any|me)$/;
// A request for one of these names no product.
const GENERIC = set('something anything thing things stuff product products item items gift gifts present presents idea ' +
  'ideas option options 礼物 禮物 东西 東西 recommendation recommendations suggestion suggestions deal deals sale one ones');
const CONTAINER = /^(?:sets?|kits?|bundles?)$/;
const PRICE = /^(?:under|below|over|around)$/;
const CURRENCY = /^(?:usd|sgd|cad|aud|dollars?|bucks)$/;
const LINK = /^(?:for|fits|compatible|with|without|under|below|over|around|from|by|at)$/;
// Here a color is the kind, not an option: green tea is not chamomile tea.
const NAMED_AFTER_COLOR = /^(?:lights?|bulbs?|boards?|vinegars?|noise)$/;
const NAMED_BY_COLOR = /^(?:teas?|wines?|rice|sugar|peppers?|beans?|cheeses?|chocolates?|breads?|onions?|curry)$/;
const PET = /^(?:pets?|dogs?|puppy|puppies|cats?|kittens?)$/;
// A toy, a picture or a spare part of the thing.
const NOT_THE_THING = /^(?:toys?|dolls?|dollhouse|pretend|miniature|replica|diecast|look|costume|posters?|stickers?|decals?|replacement|spare)$/;
const ALIAS = new Map([['grey', 'gray'], ['bluetooth', 'wireless'], ['mens', 'men'], ['womens', 'women'],
  ['outdoors', 'outdoor'], ['indoors', 'indoor']]);

const words = text => (text.slice(0, MAX_TEXT).normalize('NFKC').slice(0, MAX_TEXT).toLowerCase().replace(/['’]s\b/g, '')
  .replace(/\b(cast[\s-]iron|die[\s-]cast)\b/g, w => w.replace(/[\s-]/, '')).match(/[\p{L}\p{M}\p{N}]+/gu) || [])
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
  return cut < 0 ? { main: rest, after: [] } : { main: rest.slice(0, cut), after: rest.slice(cut) };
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
  const all = phrased(query);
  const { main, after } = splitAtLink(all);
  const { name, container } = productOf(main);
  const product = name.at(-1);
  if (!product || GENERIC.has(product)) return null;
  return { all, main, name, container, details: detailsOf(after), positions: positionsIn(all) };
}

function phrased(text) {
  let rest = words(withoutCount(text)).join(' ');
  for (const pattern of [OPENING, CLOSING]) while (pattern.test(rest)) rest = rest.replace(pattern, '');
  const list = rest.split(' ').filter(Boolean);
  return list.filter((w, i) => !ARTICLE.test(w) || !(LINK.test(list[i - 1] || '') || list[i - 1] === 'in'));
}

// What the request says after "for", "with", "by" and the rest: "case in black for ..." is still for that one thing.
// Without the linking words, any price, and what a listing may leave out.
function detailsOf(after) {
  let price = false;
  return after.filter((word, i) => {
    price = PRICE.test(word) || (price && (NUMBER.test(word) || CURRENCY.test(word)));
    return !price && !LINK.test(word) && word !== 'in' && !optional(word, i, after);
  });
}

// "Over ear", "under the sink": where it goes, with the word after it. Not a price ("under 50"), and not a request that
// just starts with "for" or "from".
function positionsIn(list) {
  const first = list.findIndex(w => !LINK.test(w) && w !== 'in' && w !== 'of');
  return list.flatMap((word, i) => {
    const next = list[i + 1];
    if (!next || NUMBER.test(next) || CURRENCY.test(next)) return [];
    return PRICE.test(word) || (i < first && !/^(?:for|from|of)$/.test(word)) ? [[word, next]] : [];
  });
}
const says = (list, [word, next]) => list.some((w, i) => w === word && same(list[i + 1] || '', next));

// Both say one, and never the same one: a white rug and a red one, 2 people and 6.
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

const LARGER = ['large', 'xl', 'xxl', 'xxxl'];
const SIZE_NAMES = new Map([['xs', ['xs']], ['s', ['small']], ['small', ['small']], ['小号', ['small']], ['m', ['medium']],
  ['medium', ['medium']], ['中号', ['medium']], ['l', ['large']], ['large', ['large']], ['xl', ['xl']], ['xxl', ['xxl']],
  ['xxxl', ['xxxl']], ...['big', 'huge', 'oversized', '大号'].map(w => [w, LARGER])]);
// "Size 9" as well as "small". The L of "1 L" is not a size.
const sizesIn = list => list.flatMap((w, i) => (NUMBER.test(w) && /^sized?$/.test(list[i - 1] || '') ? [w] :
  (w.length === 1 && NUMBER.test(list[i - 1] || '')) ? [] : SIZE_NAMES.get(w) || []));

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
  if (contradicts(request.all.filter(w => SHADES.has(w)), titleWords.filter(w => SHADES.has(w)))) return false;
  if (contradicts(sizesIn(request.all), sizesIn(titleWords))) return false;
  const placed = titleWords.filter(w => !ARTICLE.test(w));
  if (!request.positions.every(p => says(placed, p))) return false;
  const sizes = measures(titleWords);
  if (Object.entries(measures(request.all)).some(([unit, numbers]) => contradicts(numbers, sizes[unit] || []))) return false;

  // "Suitcase without wheels" is not one with wheels, and the other way round.
  if (request.details.length && request.all.includes('without') !== titleWords.includes('without')) return false;

  // Every describing word must stand with the product, before any "for ...", or belong to the brand asked for.
  const end = request.name.length;
  const asked = brand.every(w => has(request.all, w)) ? brand : [];
  const kind = (w, i) => COLORS.has(w) &&
    (NAMED_BY_COLOR.test(request.name.at(-1)) || NAMED_AFTER_COLOR.test(request.main[i + 1] || ''));
  return request.main.every((w, i) => (i >= end - shared && i < end) || (optional(w, i, request.main) && !kind(w, i)) ||
    CONTAINER.test(w) || has(listed, w) || has(asked, w)) && request.details.every(w => has(titleWords, w) || has(asked, w));
}

module.exports = { namesRequestedProduct };
