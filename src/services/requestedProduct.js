'use strict';

// Does a listing name the product a broad request asks for? Used to keep listings beside a clarifying
// question, so an unsure answer is no: the buyer still gets the question.
//
// Word overlap is not enough. In "yoga mat black" the last word is a color, and in "lamp for office" it is a
// place. So find the product word of the request, and require the listing to be that kind of product with every
// other describing word of the request beside it: "Door Mat for Yoga Studio" is a door mat.
const { same, sharedProductLength, accessory, accessoryOnly } = require('./catalogSubject');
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

// A wider question, for rows shown without asking the buyer anything: could this listing be the product at all? One word
// in common is enough to reach a page, so "phone case" brings "Dish Soap (Case of 12)". Sellers name a thing in many ways
// and leave words out, so only a listing whose own product is something else is out. Whatever cannot be judged stays.
//
// A class of things: "Garlic Press" answers "kitchen gadgets" without a word of it.
const CLASS = set('clothes clothing apparel garment garments outfit outfits wear sportswear activewear menswear womenswear ' +
  'streetwear loungewear fashion wardrobe accessory accessories gear equipment supply supplies essentials decor decoration ' +
  'decorations furniture furnishings electronics gadget gadgets tech device devices appliance appliances tool tools cookware ' +
  'bakeware tableware homeware homewares kitchenware drinkware jewelry jewellery toy toys game games craft crafts snack ' +
  'snacks food foods drink drinks beverage beverages grocery groceries stationery merch merchandise goods collection ' +
  'brand brands store stores shop shops style styles list lists checklist setup');
// When or where it is used, after the product: "string lights outdoor". Alone it names no product.
const OCCASION = set('trip travel vacation holiday holidays party wedding birthday christmas halloween anniversary graduation ' +
  'hike hiking camping picnic workout exercise fitness gym school college office work home house kitchen bathroom bedroom ' +
  'room garden outdoor indoor beach winter summer spring autumn fall');
// Asks about the product, after it: "setting spray cost".
const ABOUT = set('cost costs price prices pricing review reviews rating ratings online delivery shipping stock comparison');
// A sentence, or two products at once: its last word need not be the product.
const SENTENCE = /^(?:to|in|my|your|our|is|are|i|how|what|where|it|its|and|or|that|which|who|when|while)$/;
// Two classes that are asked for with a describing word ("running shoes"), so their members are listed.
const MEMBERS = [
  [/^(?:shoes?|footwear)$/, /^(?:sneaker|trainer|boot|bootie|sandal|loafer|heel|flat|pump|clog|mule|slipper|moccasin|oxford|cleat|espadrille|slide|flop)s?$/],
  [/^(?:bags?|handbags?)$/, /^(?:tote|purse|backpack|clutch|satchel|pouch|duffel|duffle|rucksack|crossbody|messenger|holdall|knapsack)s?$/],
];
// In these languages the product word does not come last, so the request cannot be split as above.
const OTHER_LANGUAGE = set('para con sin del las los una pour avec sans les des une dans für fuer mit ohne und der die das de ' +
  'la le el da di per com voor met och til');
// Describes, wherever it stands: "blender portable rechargeable", "raincoat hooded".
const ADJECTIVE = /^(?:\p{L}{4,}ed|(?!turntable|timetable|vegetable|collectible)\p{L}{4,}[ai]ble|\p{L}{3,}(?:proof|less))$/u;
// Sellers can add hundreds of tags.
const MAX_KINDS = 20;
const MATERIALS = new Set(EITHER_OR.flatMap(group => [...group.all]));
const plain = word => word.normalize('NFD').replace(/\p{M}/gu, '');
const single = word => word.replace(/(?<=[^s])s$/, '');

// The same word, or one slip in a longer one: a letter missing, added, changed or swapped with the next.
const nearly = (one, other) => same(one, other) || slipped(one, other) || slipped(single(one), single(other));
function slipped(a, b) {
  if (a.length < 5 || b.length < 5 || a[0] !== b[0] || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

const partsOf = text => withoutCount(withoutSizes(text.slice(0, MAX_TEXT))).replace(/\b(over|under)-(?=\p{L})/giu, '$1')
  .split(/[,;:|()[\]/&>]|\s[-–—]\s/).slice(0, 8);
// What each part of a text is about: "Fleece Blanket Oak Grey | Zentro" is about a blanket, or a "zentro". "Toilet Brush and
// Holder" is about a brush, or a holder.
function subjects(text) {
  return partsOf(text).flatMap(part => {
    const { main } = splitAtLink(words(part));
    let end = main.length;
    while (end > 1 && (describes(main[end - 1], end - 1, main) || MATERIALS.has(main[end - 1]) || OCCASION.has(main[end - 1]) ||
      CONTAINER.test(main[end - 1]))) end--;
    const list = main.slice(0, end).map(plain);
    return list.includes('and') ? [list, list.slice(0, list.indexOf('and'))] : [list];
  }).filter(list => list.length);
}

const kindsOf = row => [row.product_type, row.category, row.canonical_category, row.category_path, row.tags].flat()
  .filter(text => typeof text === 'string').slice(0, MAX_KINDS);

function couldBeRequestedProduct(query, row, brands = []) {
  if (namesRequestedProduct(query, row)) return true;
  const request = requestedProduct(query);
  const title = row?.title || row?.name || row?.canonical_title;
  if (!request || typeof title !== 'string' || !request.all.every(w => /^[\p{Script=Latin}\p{M}\p{N}]+$/u.test(w)) ||
      request.all.some(w => OTHER_LANGUAGE.has(w)) || request.name.some(w => SENTENCE.test(w))) return true;
  const brandWords = brands.flatMap(brand => words(String(brand)));
  const named = request.name.filter((w, i, list) => !describes(w, i, list) && !brandWords.includes(w)).map(plain);
  while (OCCASION.has(named.at(-1)) || ABOUT.has(named.at(-1)) || ADJECTIVE.test(named.at(-1) || '')) named.pop();
  const product = named.at(-1);
  const members = MEMBERS.find(([kind]) => kind.test(product || ''))?.[1];
  if (!product || CLASS.has(product) || (members && named.length === 1)) return true;

  const kinds = kindsOf(row);
  const titled = words(title).map(plain);
  const said = [...titled, ...[row.brand || row.vendor, ...kinds].filter(text => typeof text === 'string').flatMap(words).map(plain)];
  // Every word of it is there, in any order. "Ear buds" and "earbuds" are one name, and no half of it is an accessory.
  const joined = (list, i) => list[i] + (list[i + 1] || ' ');
  const isJoined = (word, list, i) => nearly(word, joined(list, i)) || (i > 0 && nearly(word, joined(list, i - 1)));
  const isSaid = (word, i) => said.some((w, j) => nearly(word, w) || isJoined(word, said, j) || isJoined(w, named, i));
  if (named.every(isSaid)) {
    // "Tablet Keyboard Case with Pencil Holder" is a case: read what names it.
    const naming = subjects(title).filter(list => list.some(w => nearly(product, w)));
    return (naming.length ? naming : [titled]).some(list =>
      !accessoryOnly([...list.filter((w, i) => named.some(n => isJoined(n, list, i))), ...named], list));
  }

  // Or it is the same kind of thing with other describing words: "garbage can" for "trash can". For a case or a stand those
  // words say what it is. In "sneakers arch support" the product comes first, so earlier words count too. The one beside the
  // last counts only as a plural ("sandals platform"): "water" is no answer to "water bottle".
  const beside = named.at(-2) || '';
  const asked = [...named.slice(0, -2), ...(single(beside) === beside ? [] : [beside]), ...(accessory.test(product) ? [] : [product])];
  return [title, ...kinds].flatMap(subjects).some(list => {
    const last = list.at(-1);
    return asked.some(w => nearly(w, last) || isJoined(w, list, list.length - 1)) || (asked.includes(product) && (
      (product.length > 3 && single(last).endsWith(single(product))) || Boolean(members?.test(last)) ||
      isJoined(last, named, named.length - 1) || sharedProductLength(named, list) > 0));
  });
}

// Words that say nothing about what is wanted: "surprise me", "what should I buy", "help me choose a gift for my mom".
const VAGUE = set('recommend recommendation recommendations suggest suggestion suggestions surprise inspire inspiration help advice what which who whom should could can would do does buy get give show choose pick ' +
  'shop shopping browse search find see new trending trendy cool popular best top favorite favourites bestseller bestsellers me us i we you it ' +
  'my our for to of in on with and or the a an some any please under below over around usd dollars today now nice good great cheap cheapest affordable ' +
  'seller sellers arrival arrivals birthday anniversary christmas xmas valentine valentines holiday');
const GIFT = /^(?:gifts?|presents?)$/;
// Chinese is written without spaces, so these are cut out of the words ("随便推荐点商品").
const VAGUE_HAN = /随便|隨便|随意|推荐|推薦|商品|产品|產品|东西|東西|好物|热门|熱門|爆款|什么|什麼|一些|看看|有没有|请|請|买|買|想|要|帮|幫|给|給|我|你|有|点|點|些|好|的|吗|嗎/g;

/** Does the search say what is wanted: a thing ("tweezers"), or a need ("something for dry skin")? A gift for somebody does not. */
function namesSomething(query) {
  if (typeof query !== 'string') return false;
  if (/礼物|禮物/.test(query)) return false;
  const { main, after } = splitAtLink(words(withoutCount(query.slice(0, MAX_TEXT))).map(w => w.replace(VAGUE_HAN, '')).filter(Boolean));
  const says = list => list.filter((w, i) => !VAGUE.has(w) && !GENERIC.has(w) && !NUMBER.test(w) && !optional(w, i, list) && !isOption(w) && !ATTRIBUTES.has(w));
  if (says(main).length) return true;
  return !main.some(w => GIFT.test(w)) && says(detailsOf(after)).length > 0;
}

// The same question the other way round, for a catalog that holds mostly beauty: is this listing the thing asked for? Here a doubt is a
// no, because an empty page is filled by stores that sell the thing. For a search that is not about beauty and names no brand.
//
// "White Shirt" is a name for false eyelashes and "Cat Eyes" one for a mascara, so the product word alone proves nothing.
//
// Words no other product has in its name, and words that say it only where the product stands ("Face Cream", not "Cream Wool Scarf").
const BEAUTY_WORD = new RegExp('^(?:mascara|(?:eye|false)?lash(?:es)?|eyeliner|eyeshadow|eyebrow|brow|lipstick|lipgloss|blusher|bronzer|highlighter|luminizer|' +
  'concealer|makeup|cosmetics?|pomade|serum|toner|ampoule|emulsion|cleanser|cleansing|moisturi[sz](?:er|ing)|exfoliat\\p{L}+|peeling|sunscreen|sunblock|spf\\d*|' +
  'micellar|skincare|facial|pore|acne|pimple|wrinkle|hyaluronic|retin(?:ol|al)|niacinamide|ceramide|shampoo|haircare|hairspray|deodorant|perfume|parfum|cologne|' +
  'toilette|manicure|pedicure|toothpaste|mouthwash|lip|hair|nail|scalp|beard|skin|mask|essence|lotion|foundation|primer|palette|fragrance|conditioner|collagen|' +
  'squalane|argan|jojoba|rosehip|marula|shea|bakuchiol|tretinoin|peptide|panthenol|glycerin|centella|cica|mucin|(?:salicyl|glycol|lact|azela|mandel|tranexam|koj)ic|[abp]ha)s?$', 'u');
const BEAUTY_NOUN = new RegExp('^(?:liner|shadow|gloss|balm|blush|tint|cream|creme|gel|mist|peel|patch|pad|face|scent|soap|wash|scrub|teeth|body|gummie|gummy|capsule|' +
  'supplement|vitamin)(?:e?s)?$', 'u');
const COLOR_TOO = /^(?:blush|cream|creme)$/;
// What a beauty shop sells beside beauty. Our own listings are good there, and the check above is enough.
const BEAUTY_SHOP = new RegExp('^(?:mirror|comb|brush|hairbrush|toothbrush|floss|curler|straightener|dryer|razor|shaver|trimmer|tweezer|clipper|file|sponge|puff|applicator|' +
  'massager|roller|gua|spa|salon|barber|scrunchie|headband|barrette|claw|clip|candle|diffuser|incense|atomizer|sachet|loofah|pouf|cap|bonnet|towel|washcloth|bathrobe)(?:e?s)?$', 'u');
// "Rosemary oil" is ours. Oil to cook with or for a machine is not.
const OTHER_OIL = /^(?:olive|cooking|canola|vegetable|sesame|sunflower|peanut|avocado|truffle|chili|chilli|frying|motor|engine|gear|chain|bike|machine|lamp|fish|paint|painting)$/;
const oilOfOurs = list => list.some((w, i) => /^oils?$/.test(w) && (i === list.length - 1 || LINK.test(list[i + 1]) || /^\d/.test(list[i + 1]))) && !list.some(w => OTHER_OIL.test(w));
const BEAUTY_ASKED = new RegExp('(?:^| )(?:beauty|tann(?:ing|er)|exfoliant|bodycare|oral care|aromatherapy|cheek|eye|aloe|witch hazel|toiletr(?:y|ie)|setting (?:powder|spray)|' +
  '(?:loose|pressed|face|finishing|translucent) powder|bath (?:bomb|salt|soak|milk)|cotton (?:round|swab|ball|bud))s?(?: |$)', 'u');
// These words have a second meaning: a toner is for a face or a printer, a primer for a face or a wall.
const TWO_MEANINGS = new RegExp('^(?:toner|primer|foundation|palette|conditioner|nail|mask|essence|liner|shadow|gloss|balm|blush|tint|cream|creme|gel|mist|peel|patch|pad|face|' +
  'soap|wash|scrub|body|capsule|eye|cheek|mirror|comb|brush|dryer|file|sponge|puff|applicator|roller|claw|clip|clipper|trimmer|cap|bonnet|headband|razor|towel)(?:e?s)?$', 'u');
// With a word of another trade beside them, they have the other one.
const TRADE = set('printer laser inkjet copier ink printing computer keyboard camera lens drywall ceiling furniture metal concrete brick tile grout roof plumbing pipe ' +
  'hose drill saw sander sandpaper wallpaper paint painting stain car auto automotive truck motorcycle boat tire engine bike bicycle wheel windshield shoe shoes boot boots sneaker suede ' +
  'tie shirt dress jacket yarn knit knitting crochet sewing fabric quilt curtain blanket throw sofa couch mattress rug carpet baking cooking peanut cashew cheese soda soup sauce ' +
  'pasta pizza bread cookie sandwich frosting whipped sour ice garlic grill grilling bbq garden lawn grass hedge plant camping fishing golf tennis gym guitar piano drum lego puzzle ' +
  'baseball bottle soccer football hockey ski skiing snowboard boxing welding gas halloween costume paper binder document office folder cabinet window door house garage swim swimming pool trash knee elbow');
const FOOD = /(?:^| )(?:(?:peanut|almond|cashew|nut|apple|cookie) butter|(?:baking|cocoa|curry|chili|chilli|garlic|onion|milk|washing|laundry) powder)$/;
const TRADED = /^(?:walls?|floors?|deck|leather|wood|wooden|desk|laptop|phone|chairs?|seats?|tables?)$/;
const isBeautyWord = w => BEAUTY_WORD.test(w) || BEAUTY_NOUN.test(w) || BEAUTY_SHOP.test(w);
// "Dog shampoo" is for the dog, "cat eye liner" is not for the cat.
const FOR_PET = /(?:^| )(?:pet|dog|puppy|puppie|kitten|cat(?!s? eyes?(?: |$)))s?(?: |$)/;
function otherMeaning(list) {
  const text = list.join(' '), beauty = list.filter(isBeautyWord);
  if (FOOD.test(text) || FOR_PET.test(text)) return true;
  if (!beauty.length || !beauty.every(w => TWO_MEANINGS.test(w)) || /(?:^| )(?:hand|foot|body|bath) (?:cream|soap|wash|butter|scrub)/.test(text)) return false;
  const shop = beauty.some(w => BEAUTY_SHOP.test(w));
  return list.some(w => !beauty.includes(w) && (TRADE.has(w) || (!shop && TRADED.test(w))));
}
const saysBeauty = list => !otherMeaning(list) && (list.some(isBeautyWord) || oilOfOurs(list) || BEAUTY_ASKED.test(list.join(' ')));
// A listing that does not mention these can still be the thing: a color, a size, for whom, how it is made or looks.
const DETAIL = set('men women unisex adult adults wireless cordless waterproof washable reusable portable lightweight compact big tall short long wide slim ' +
  'skinny extra thick thin soft quiet heavy light duty noise cancelling canceling waffle weave knit chunky fluffy cozy comfy striped floral plaid quilted ribbed ' +
  'vintage retro modern rustic classic simple cool daily weekly monthly yearly annual sage tan maroon ergonomic electric ' +
  'automatic manual digital smart hanging folding');
const isDetail = (w, i, list) => DETAIL.has(w) || isOption(w) || optional(w, i, list) || OCCASION.has(w) || ADJECTIVE.test(w);
// The word beside the product mostly names the kind, and must be said: "poker chips", "yoga mat". Not for things that are what they are
// with any word beside them.
const SELF_NAMED = /^(?:planner|notebook|journal|diary|calendar|hoodie|sweatshirt|sweater|sweatpant|legging|jean|tote|handbag|wallet|headphone|earphone|earbud|mug|umbrella|drone)s?$/;
// In a name, not asked for: another place, or only a file or a sample of the thing.
const ELSEWHERE = /^(?:bathroom|shower|vanity|salon|spa|downloadable|printable|ebook|sample|samples)$/;
const BED_SIZE = /^(?:king|queen|twin|full)$/;
// Words of a beauty listing that a listing of anything else has only when they were asked for.
const BEAUTY_TOO = /^(?:eyes?|tinted|powder|advent)$/;
const ANIMAL = /^(?:pet|dog|puppy|puppie|cat|kitten|kitty|bird|parrot|parakeet|budgie|chicken|fish|aquarium|hamster|gerbil|rabbit|bunny|ferret|guinea|pig|reptile|turtle|tortoise|lizard|horse|flea|tick|litter)s?$/;
const SYNONYMS = [set('notebook journal diary'), set('rug carpet'), set('scarf shawl'), set('mug cup')];
const synonym = (a, b) => SYNONYMS.some(group => [a, b].every(w => group.has(single(w))));
// "Earbuds II", "Notebook A5": the last word is a model or a paper size.
const CODE = /^(?:i{1,3}|iv|v|vi|\p{L}?\d\w*)$/u;
const uncoded = list => { let end = list.length; while (end > 1 && CODE.test(list[end - 1])) end--; return list.slice(0, end); };
const BAG = /^(?:bag|shoe)s?$/;
const joinedAt = (list, i) => (i < 0 ? ' ' : list[i] + (list[i + 1] || ' '));

// "Dotted notebook a5" asks for a notebook, and "hot sauce gift set" for hot sauce.
const GIFT_SET = /^(\S.*?)\s+gift\s+(?:sets?|box(?:es)?|baskets?|packs?|bundles?|kits?|hampers?)$/i;
const NO_PRODUCT = set('luxury unique cute fun funny corporate family couple couples small little perfect premium deluxe thank you new mom dad him her wife ' +
  'husband teacher self care valentine valentines mothers fathers day');
function giftOf(query) {
  const of = String(query).trim().match(GIFT_SET)?.[1];
  const named = of && words(of).filter((w, i, list) => !isDetail(w, i, list) && !GENERIC.has(w) && !NO_PRODUCT.has(w) && !SENTENCE.test(w));
  return named?.length && !saysBeauty(named.map(plain)) ? of : null;
}
const productText = query => {
  const text = String(query).slice(0, MAX_TEXT).trim();
  return (giftOf(text) || text).replace(/(?<=\S\s)[ab]\d$/i, '').trim();
};

function isRequestedProduct(query, row, brands = []) {
  const title = row?.title || row?.name || row?.canonical_title;
  if (typeof title !== 'string') return false;
  const text = productText(query);
  if (!couldBeRequestedProduct(text, row, brands)) return false;
  const request = requestedProduct(text);
  const asked = words(text).map(plain);
  const animals = asked.filter(w => ANIMAL.test(w));
  if ((saysBeauty(asked) && !animals.length) || asked.some(w => OTHER_LANGUAGE.has(w))) return true;
  const titled = words(title).map(plain);
  const heads = subjects(title).map(uncoded);
  // For an animal the listing must say so, and then it may be a shampoo.
  if (animals.length) {
    const said = [...titled, ...kindsOf(row).flatMap(words).map(plain)];
    if (!said.some((w, i) => ANIMAL.test(w) && !/^eyes?$/.test(said[i + 1] || '') && (animals.some(a => same(a, w)) || /^pets?$/.test(w)))) return false;
    if (asked.some(isBeautyWord)) return true;
  }
  // "Journal - Blush Pink" is a color.
  if (titled.some(w => BEAUTY_WORD.test(w)) || heads.some((list, i) => BEAUTY_NOUN.test(list.at(-1)) && !(i && list.length === 1 && COLOR_TOO.test(list[0])))) return false;
  if (!asked.some(w => ELSEWHERE.test(w)) && titled.some(w => ELSEWHERE.test(w))) return false;
  // Tiger eye is a stone.
  if (titled.some((w, i) => BEAUTY_TOO.test(w) && !asked.includes(w) && !/^(?:tiger|cat|evil)$/.test(titled[i - 1] || ''))) return false;
  if (!request || !request.positions.every(p => placedAs(titled.filter(w => !ARTICLE.test(w)), p))) return false;
  const all = uncoded(request.name.map(plain));
  const name = all.length > 2 && BED_SIZE.test(all.at(-1)) ? all.slice(0, -1) : all;
  const product = name.at(-1);
  const isProduct = w => nearly(w, product) || synonym(w, product);
  const length = list => {
    const last = list.length - 1;
    if (isProduct(list[last])) return name.length > 1 && last > 0 && same(list[last - 1], name.at(-2)) ? 2 : 1;
    if (nearly(joinedAt(list, last - 1), product)) return 1;
    if (name.length > 1 && nearly(list[last], joinedAt(name, name.length - 2))) return 2;
    if (BAG.test(list[last]) && last > 0 && isProduct(list[last - 1])) return 1;
    return sharedProductLength(name, list);
  };
  // A bare model name says only by its category that it is a pair of earbuds.
  const kinds = kindsOf(row);
  const shelved = kinds.flatMap(subjects);
  const found = Math.max(0, ...[...heads, ...shelved].map(length));
  if (!found) return false;
  // A T-shirt is no linen shirt.
  if (/^shirts?$/.test(product) && !asked.includes('t') && titled.some((w, i) => /^(?:tee|tees|tshirts?)$/.test(w) || (w === 't' && /^shirts?$/.test(titled[i + 1])))) return false;
  const said = [...titled, ...kinds.flatMap(words).map(plain)];
  // No slips here: "space" is not "spice".
  const has = word => said.some((w, i) => same(w, word) || same(joinedAt(said, i).trim(), word) || synonym(w, word) || same(w, joinedAt(asked, asked.indexOf(word)).trim()));
  const material = EITHER_OR[0];
  const beside = name.slice(0, -found).filter((w, i) => !synonym(w, product) && !BAG.test(w) && !isDetail(w, i, name));
  if (beside.some(w => material.all.has(w) && !has(w)) && titled.some(w => material.all.has(w) && !asked.includes(w))) return false;
  const kind = beside.filter(w => !material.all.has(w)).at(-1) || beside.at(-1);
  // "Fitted Sheet" is all that "deep pocket fitted sheet" needs.
  return !kind || found > 1 || has(kind) || SELF_NAMED.test(product);
}

// SEARCH_ONLY_REQUESTED_PRODUCT, read per call: "1" removes what cannot be the thing asked for, "strict" keeps only what is.
const requestedProductMode = () => {
  const value = String(process.env.SEARCH_ONLY_REQUESTED_PRODUCT || '').trim();
  return value === '1' || value === 'strict' ? value : '';
};
// A search that says the seller's or maker's name asks for that listing, or for its other products. So the strict check is not for it.
const namesBrandOf = (query, rows) => {
  const asked = words(String(query).slice(0, MAX_TEXT));
  return rows.some(row => {
    const brand = [row?.brand, row?.vendor].filter(text => typeof text === 'string').map(words).filter(list => list.join('').length > 2);
    return brand.some(list => list.every(w => asked.includes(w)));
  });
};
// The whole name of a listing: it is the search for that one product.
const namesOneOf = (query, rows) => {
  const asked = words(String(query).slice(0, MAX_TEXT));
  return rows.some(row => {
    const title = words(String(row?.title || row?.name || row?.canonical_title || ''));
    return title.length > 2 && title.every(w => asked.includes(w));
  });
};
// "Brown" is a brand's name to the search, and a color to the buyer.
const isColor = brand => { const list = words(String(brand)); return list.length > 0 && list.every(isOption); };
// "Under $20" and "presents for kids" name no thing a listing could be. They keep the check of "1".
const isStrictSearch = (query, rows, brands = []) => requestedProductMode() === 'strict' && namesSomething(query) && brands.every(isColor) &&
  !namesBrandOf(query, rows) && !namesOneOf(query, rows);

// A beauty word that is not about beauty here: "toner for a laser printer". Only in strict mode.
const hasOtherMeaning = query => requestedProductMode() === 'strict' && typeof query === 'string' && otherMeaning(words(query.slice(0, MAX_TEXT)).map(plain));

module.exports = { giftOf, hasOtherMeaning, namesRequestedProduct, couldBeRequestedProduct, isRequestedProduct, isStrictSearch, namesSomething, requestedProductMode };
