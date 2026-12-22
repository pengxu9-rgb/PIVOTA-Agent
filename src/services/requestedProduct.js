'use strict';

// Does a listing name the product a broad request asks for? Used to keep listings beside a clarifying
// question, so an unsure answer is no: the buyer still gets the question.
//
// Word overlap is not enough. In "yoga mat black" the last word is a color, and in "lamp for office" it is a
// place. So find the product word of the request, and require the listing to be that kind of product with every
// other describing word of the request beside it: "Door Mat for Yoga Studio" is a door mat.
const { same, sharedProductLength } = require('./catalogSubject');
const { modelIn, modelAfterFor, isAnotherModel } = require('./requestedModel');
const { isAnotherSize, withoutSizes } = require('./requestedSize');

const MAX_TEXT = 512;
const set = words => new Set(words.split(' '));

// Never the product at the end of a phrase. The listing must say them, anywhere in its title: "medium roast" and
// "white gold" name a kind, and nothing here can tell that from an option.
const COLORS = set('black white gray silver gold golden red blue green yellow pink purple brown beige navy ivory teal ' +
  'turquoise burgundy khaki 黑色 白色 灰色 红色 紅色 蓝色 藍色 绿色 綠色 黄色 黃色 粉色 紫色 棕色');
const LARGER = ['large', 'xl', 'xxl', 'xxxl'];
const SIZES = new Map([['xs', ['xs']], ['s', ['small']], ['small', ['small']], ['小号', ['small']], ['m', ['medium']],
  ['medium', ['medium']], ['中号', ['medium']], ['l', ['large']], ['large', ['large']], ['xl', ['xl']], ['xxl', ['xxl']],
  ['xxxl', ['xxxl']], ...['big', 'huge', 'oversized', '大号'].map(w => [w, LARGER])]);
const isOption = w => COLORS.has(w) || SIZES.has(w) || w === 'color' || w === 'colors';
const UNSAID = set('new size sized');
// Also never the product at the end, but the listing must say them: a leather sofa is not a fabric one.
const ATTRIBUTES = set('orange clear transparent matte glossy multicolor multicolour mini compact portable lightweight ' +
  'wireless cordless waterproof washable adjustable foldable reusable men mens women womens unisex kid kids boys ' +
  'girls adult adults toddler toddlers baby stainless steel wood wooden metal aluminum aluminium plastic ceramic ' +
  'bamboo cotton leather linen silicone castiron');
// Which of them a title may say away from the product: "Water Bottle - Stainless Steel". In these groups one rules out
// another: a glass bottle with "Stainless Steel" elsewhere has a steel lid. The second list of each only rules out.
const EITHER_OR = [
  ['stainless steel wood wooden metal aluminum aluminium plastic ceramic bamboo cotton leather linen silicone castiron',
    'glass crystal fabric nylon polyester wool velvet canvas rubber acrylic marble stone granite copper brass bronze iron titanium ' +
    'paper cardboard rattan wicker vinyl suede denim silk satin fleece foam resin porcelain clay concrete stoneware enamel melamine ' +
    'microfiber jute cork felt mesh faux vegan tritan oak pine walnut teak acacia pu pvc fiberglass fibreglass carbon leatherette ' +
    'chenille corduroy mdf laminate terracotta latex pewter'],
  ['wireless cordless', 'wired corded'],
  ['men women unisex kid kids boys girls adult adults toddler toddlers baby', 'boy girl youth junior infant ladies gents'],
  ['reusable', 'disposable'],
].map(([say, ruleOut]) => ({ say: set(say), all: set(`${say} ${ruleOut}`) }));
const FEATURES = set('waterproof washable adjustable foldable portable lightweight');
// Only after a number: "battery pack" is a product, "2 pack" is not.
const UNITS = 'oz|ml|g|kg|lbs?|cm|mm|inch|inches|ft|feet|gb|tb|pcs?|pieces?|packs?|panels?|seaters?|count|ct|persons?|people';
const UNIT = new RegExp(`^(?:${UNITS})$`);
const MEASURE = new RegExp(`^(\\p{N}+)(${UNITS})$`, 'u');
const NUMBER = /^\p{N}+$/u;
// How a request is phrased, not what it asks for. Only at its start or end: "can" and "top" name products too.
const OPENING = new RegExp(`^(?:(?:can|could|would) (?:i|you|we)|(?:shop|look|looking|search|searching) for|(?:show|give) (?:me|us)|` +
  `(?:buy|get|find) us (?:an?|the|some|any)|` +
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
const PET = /^(?:pets?|dogs?|puppy|puppies|cats?|kittens?)$/;
// A toy, a picture or a spare part of the thing.
const NOT_THE_THING = /^(?:toys?|dolls?|dollhouse|pretend|miniature|replica|diecast|look|costume|posters?|stickers?|decals?|replacement|spare)$/;
const SPARE = /^(?:replacement|spare)$/;
const FOR = /^(?:for|fits|compatible)$/;
const ALIAS = new Map([['grey', 'gray'], ['bluetooth', 'wireless'], ['mens', 'men'], ['womens', 'women'],
  ['colour', 'color'], ['colours', 'colors'], ['outdoors', 'outdoor'], ['indoors', 'indoor']]);

const words = text => (text.slice(0, MAX_TEXT).normalize('NFKC').slice(0, MAX_TEXT).toLowerCase().replace(/['’]s\b/g, '')
  .replace(/\b(x+|extra)[\s-](large|small)\b/g, (_, x, size) => `${x === 'extra' ? 'x' : x}${size[0]}`)
  .replace(/\b([23])xl\b/g, (_, n) => `${'x'.repeat(n)}l`)
  .replace(/\b(cast[\s-]iron|die[\s-]cast)\b/g, w => w.replace(/[\s-]/, '')).match(/[\p{L}\p{M}\p{N}]+/gu) || [])
  .map(w => ALIAS.get(w) || w);
// Words a listing may leave out. A bare number is not one: it can be the model.
const optional = (word, i, list) => UNSAID.has(word) || MEASURE.test(word) || /^\p{N}+x\p{N}+$/u.test(word) ||
  (NUMBER.test(word) && (UNIT.test(list[i + 1] || '') || /^sized?$/.test(list[i - 1] || ''))) ||
  (UNIT.test(word) && NUMBER.test(list[i - 1] || ''));
const describes = (word, i, list) => optional(word, i, list) || isOption(word) || ATTRIBUTES.has(word) || /^\p{N}/u.test(word);
const trimEnd = list => {
  let end = list.length;
  while (end && describes(list[end - 1], end - 1, list)) end--;
  return list.slice(0, end);
};

// The words before "for ...", "with ..." or "in black", and those after it. "In" alone can be part of a name
// ("plug in light"), and so can "over" after words that only describe ("wireless over ear headphones").
function splitAtLink(list) {
  let start = 0;
  while (start < list.length && (LINK.test(list[start]) || list[start] === 'of' || list[start] === 'in')) start++;
  const rest = list.slice(start);
  const partOfName = (w, i) => PRICE.test(w) && !NUMBER.test(rest[i + 1] || '') && !trimEnd(rest.slice(0, i)).length;
  const cut = rest.findIndex((w, i) => (LINK.test(w) && !partOfName(w, i)) ||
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
  const all = phrased(withoutSizes(query.slice(0, MAX_TEXT)));
  const { main, after } = splitAtLink(all);
  const { name, container } = productOf(main);
  const product = name.at(-1);
  if (!product || GENERIC.has(product)) return null;
  const details = detailsOf(after);
  // Asks for something that goes with a certain thing, without saying "replacement": "zentro v8 filter", "filter for coffee maker".
  const isPart = !all.some(w => SPARE.test(w)) && (Boolean(modelIn(name.slice(0, -1), optional)) || (details.length > 0 && after.some(w => FOR.test(w))));
  return { all, main, name, container, details, isPart, positions: positionsIn(all) };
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
    return !price && !LINK.test(word) && word !== 'in' && !optional(word, i, after) && !isOption(word);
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
const placedAs = (list, [word, next]) => list.some((w, i) => w === word && same(list[i + 1] || '', next));

// Both say one, and never the same one: a white rug and a red one, 2 people and 6.
const contradicts = (wanted, listed) => wanted.length > 0 && listed.length > 0 && !wanted.some(w => listed.includes(w));
const UNIT_NAMES = { inches: 'inch', feet: 'ft', people: 'person' };
function measures(list) {
  const found = {};
  list.forEach((word, i) => {
    if (NUMBER.test(word) && /^sized?$/.test(list[i - 1] || '')) (found.size ||= []).push(word);
    const [, number, unit] = word.match(MEASURE) || (NUMBER.test(word) && UNIT.test(list[i + 1] || '') ? [word, word, list[i + 1]] : []);
    if (!unit) return;
    const name = UNIT_NAMES[unit] || unit.replace(/s$/, '');
    (found[name] ||= []).push(number);
  });
  return found;
}

// The first part of a title that names something: "Desk Lamp - Black | Brand". A leading brand is skipped. `apart` is
// what parts that only describe say, or "in ..." after the product, but not "Stainless Steel Lid".
function readTitle(title, brand) {
  const isBrand = main => main.every(w => brand.includes(w));
  const parts = withoutCount(withoutSizes(title.slice(0, MAX_TEXT))).split(/[,;:|()[\]/&]|\s[-–—]\s/).slice(0, 8).map(part => splitAtLink(words(part)));
  const named = parts.find(({ main }) => productOf(main).name.length && !isBrand(main));
  if (!named) return null;
  const inMaterial = named.after[0] === 'in' ? splitAtLink(named.after).main : [];
  return { listed: named.main, isForSomething: FOR.test(named.after[0] || ''), apart: [...parts.map(p => p.main), inMaterial].filter(list => list.every(describes)).flatMap(notColor) };
}

// "Wood Color" and "Color: Wood" are colors, not wood. In "Leather Brown Color" the color is brown.
function notColor(list, i, lists) {
  const at = list.findIndex(w => /^colors?$/.test(w));
  if (at === 0 || (i && /^colors?$/.test(lists[i - 1].join(' ')))) return [];
  return at < 0 ? list : list.filter((w, j) => j !== at - 1);
}

// Said away from the product, with nothing in the title against it. "Not" and "non" can be about anything.
function saidApart(word, apart, titleWords, request) {
  if (!apart.includes(word) || titleWords.some(w => /^(?:not|non|without)$/.test(w))) return false;
  const group = EITHER_OR.find(g => g.say.has(word));
  const said = titleWords.map((w, i) => (w === 'use' && titleWords[i - 1] === 'single' ? 'disposable' : w));
  return group ? !said.some(w => group.all.has(w) && !request.all.includes(w)) : FEATURES.has(word);
}

// "Replacement Filter for Zentro V8" and "Filter Replacement for Zentro V8" are a filter, but "Zentro V8 Vacuum - Replacement
// Filter" and "Zentro V8 Vacuum Replacement" are not a vacuum.
function withoutSpare({ listed, isForSomething }) {
  return isForSomething || !SPARE.test(listed.at(-1)) ? listed.filter(w => !SPARE.test(w)) : listed;
}

// "Garden Trowel and Fork Set" has a garden trowel in it. With more after "and" ("Sea Salt and Pepper Grinder Set"),
// the last word can belong to both.
function firstOfSet(listed) {
  const { name, container } = productOf(listed);
  return container && name.length > 3 && name.at(-2) === 'and' ? name.slice(0, -2) : null;
}

function namesRequestedProduct(query, row) {
  const request = requestedProduct(query);
  const title = row?.title || row?.name || row?.canonical_title;
  if (!request || typeof title !== 'string') return false;
  const brandText = row.brand || row.vendor;
  const brand = typeof brandText === 'string' ? words(brandText) : [];
  const read = readTitle(title, brand);
  if (!read) return false;
  const titleWords = words(title);
  let listed = request.isPart ? withoutSpare(read) : read.listed;
  const isSpareOf = listed.length < read.listed.length;
  const sharedWith = name => (same(name.at(-1), request.name.at(-1)) ? 1 : sharedProductLength(request.name, name));
  let shared = sharedWith(productOf(listed).name);
  const first = !shared && request.name.length > 1 && firstOfSet(listed);
  if (first) [listed, shared] = [first, sharedWith(first)];
  if (!shared) return false;

  const has = (list, word) => list.some(w => same(w, word));
  if (titleWords.some(w => NOT_THE_THING.test(w) && !has(request.all, w) && !(isSpareOf && SPARE.test(w)))) return false;
  if (request.container && !titleWords.some(w => CONTAINER.test(w))) return false;
  if (titleWords.some(w => PET.test(w)) && !request.all.some(w => PET.test(w))) return false;
  const placed = titleWords.filter(w => !ARTICLE.test(w));
  if (!request.positions.every(p => placedAs(placed, p))) return false;
  const [askedText, titleText] = [query.slice(0, MAX_TEXT), title.slice(0, MAX_TEXT)];
  const askedMeasures = measures(words(askedText));
  const measured = measures(words(withoutSizes(titleText)));
  if (Object.entries(askedMeasures).some(([unit, numbers]) => contradicts(numbers, measured[unit] || []))) return false;
  const lengths = ['inch', 'ft', 'cm', 'mm'].flatMap(unit => (askedMeasures[unit] || []).filter(n => !measured[unit]?.includes(n)).map(n => [n, unit]));
  if (isAnotherSize(askedText, titleText, lengths)) return false;
  if (isAnotherModel(request.all, titleText, optional)) return false;

  // "Suitcase without wheels" is not one with wheels, and the other way round.
  if (request.details.length && request.all.includes('without') !== titleWords.includes('without')) return false;

  const asked = brand.every(w => has(request.all, w)) ? brand : [];
  // The L of "1 L" is not a size, and an "s hook" is not a small one.
  const sizes = titleWords.flatMap((w, i) => (w.length === 1 && NUMBER.test(titleWords[i - 1] || '') ? [] : SIZES.get(w) || []));
  const says = (w, i, list) => has(titleWords, w) || has(asked, w) || (/^colors?$/.test(w) && COLORS.has(list[i - 1])) ||
    ((w.length > 1 || /^sized?$/.test(list[i - 1] || '')) && (SIZES.get(w) || []).some(size => sizes.includes(size)));

  // Every other describing word must stand with the product, before any "for ...", or belong to the brand asked for.
  const end = request.name.length;
  const isProduct = list => {
    const { main } = splitAtLink(words(withoutSizes(list.join(' '))));
    return (isSpareOf ? main.filter(w => !SPARE.test(w)) : main).join(' ') === listed.join(' ') || main.every(describes);
  };
  const model = modelAfterFor(askedText, request.name.slice(0, end - shared), optional, titleText, isProduct);
  return request.all.every((w, i, list) => !isOption(w) || says(w, i, list)) &&
    request.main.every((w, i, list) => (i >= end - shared && i < end) || optional(w, i, list) || isOption(w) || PRICE.test(w) ||
      CONTAINER.test(w) || has(listed, w) || has(asked, w) ||
      saidApart(w, read.apart, titleWords, request) || model.includes(i)) &&
    request.details.every(w => has(titleWords, w) || has(asked, w));
}

module.exports = { namesRequestedProduct };
