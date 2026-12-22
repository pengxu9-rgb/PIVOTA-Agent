'use strict';

// Is a title for the model a request names? "zentro 15 case" is a "Clear Case for Zentro 15", but not a case for a
// Zentro 15 Pro, a Zentro 15+, a Zentro 15.5 or a Zentro 15 charger. New variants keep coming, so what may follow the
// model is a list of what is allowed. Anything else means no.
const MAX_WORDS = 8;
const MAX_TEXT = 512;
// How many "for ..." and how many models after each are read.
const MAX_FOR = 4;
const MAX_MODELS = 12;
const TOKEN = /[\p{L}\p{M}\p{N}]+(?:\.\p{N}+)*\+?|[,;:|()[\]/&+]|\s[-–—]\s|–/gu;
const STOP = /^(?:[,;:|)\]]|\s?[-–—]\s?)$/;
const OPEN = /^[([]$/;
const AND = /^(?:and|or|&|\/|\+)$/;
const FOR = /^(?:for|fits?|compatible)$/;
const LINK = /^(?:with|in|by|from)$/;
const FILLER = /^(?:the|all|new|your|with)$/;
// Says so about the product only: not "mini", "xl", "kids" or "portable", which name variants.
const LOOK = new Set(('black white gray grey silver gold red blue green yellow pink purple brown beige navy ivory teal ' +
  'turquoise burgundy orange clear transparent matte glossy multicolor waterproof washable leather silicone plastic metal ' +
  'wood wooden cotton stainless steel aluminum aluminium').split(' '));
const VARIANT = /^(?:pro|max|promax|plus|mini|ultra|fe|se|lite|xl|fold|flip|air)$/;
// "Zentro Air 5", but "Zentro 5 Air Cushion Case" is for a Zentro 5.
const VARIANT_BEFORE = /^(?:air|pro)$/;
const COUNT = /^(?:packs?|pcs?|pieces?|count|ct|inch|inches|cm|mm|in|ft)$/;
// Says the title is not for a model, whichever one it means. "Won't" is read as "won" and "t".
const REFUSES = /^(?:not|nor|never|neither|cannot|cant|wont|doesnt|dont|isnt|except|excepting|excluding|excludes|unlike|incompatible|than|instead)$/;
const refusesAt = (tokens, i) => REFUSES.test(tokens[i]) || (tokens[i] === 't' && /n$/.test(tokens[i - 1] || ''));
const NOT_A_MAKER = /^(?:non|no|but|old|fake|dummy|toy)$/;

const HAS_DIGIT = /\p{N}/u;
const HAS_LETTER = /\p{L}/u;
const tokensOf = text => text.slice(0, MAX_TEXT).normalize('NFKC').toLowerCase().match(TOKEN) || [];
const isWord = token => HAS_DIGIT.test(token) || HAS_LETTER.test(token);

// Where the model can start and end among the words before the product: "zentro 15" of "clear zentro 15 case", and then
// each longer one, as "15 pro" may be the whole name. Null if there is none.
function modelIn(before, isOptional) {
  const digit = before.findLastIndex((w, i) => HAS_DIGIT.test(w) && !isOptional(w, i, before));
  if (digit < 0) return null;
  const last = HAS_LETTER.test(before[digit]) ? digit : digit - 1;
  const starts = [];
  for (let i = last; i >= 0 && HAS_LETTER.test(before[i]) && last - i < MAX_WORDS; i--) starts.unshift(i);
  return starts.length ? { digit, starts } : null;
}

const skipLook = (tokens, at) => {
  while (LOOK.has(tokens[at])) at++;
  return at;
};

// What follows a model in a title: the end, a stop, a look, "with ...", or another model.
function mayFollow(tokens, from) {
  const at = skipLook(tokens, from);
  const next = tokens[at];
  if (next === undefined || LINK.test(next)) return true;
  // "2 Pack".
  if (HAS_DIGIT.test(next)) return COUNT.test(tokens[at + 1] || '') && mayFollow(tokens, at + 2);
  // "(2023)", "(2 Pack)", "(Clear)", but not "(Pro)" or "(15 Pro)".
  if (OPEN.test(next)) {
    const inside = segment(tokens, at + 1);
    const aside = inside.every(w => LOOK.has(w)) || (/^\p{N}{4}$/u.test(inside[0]) && inside.length === 1) ||
      (HAS_DIGIT.test(inside[0]) && inside.length === 2 && COUNT.test(inside[1]));
    return aside && mayFollow(tokens, at + inside.length + 2);
  }
  if (AND.test(next)) return endsInModel(tokens, at + 1);
  if (!STOP.test(next)) return false;
  // "Zentro 15, Pro" and "Skin for Zentro 5, Zentro 4 Controller".
  const more = segment(tokens, at + 1);
  if (VARIANT.test(more[0] || '')) return false;
  return !(more.slice(0, 3).some((w, i) => HAS_DIGIT.test(w) && !COUNT.test(more[i + 1] || ''))) || endsInModel(tokens, at + 1);
}

function segment(tokens, from) {
  let end = from;
  while (end < tokens.length && isWord(tokens[end]) && !AND.test(tokens[end]) && !LINK.test(tokens[end])) end++;
  return tokens.slice(from, end);
}

// "... and Zentro 14 Pro", but not "... and Zentro 4 Controllers".
function endsInModel(tokens, from, left = MAX_MODELS) {
  if (!left) return false;
  const words = segment(tokens, from);
  while (words.length && LOOK.has(words.at(-1))) words.pop();
  const last = words.at(-1) || '';
  if (!HAS_DIGIT.test(last) && !(VARIANT.test(last) && words.some(w => HAS_DIGIT.test(w)))) return false;
  const next = tokens[from + segment(tokens, from).length];
  return !AND.test(next || '') || endsInModel(tokens, from + segment(tokens, from).length + 1, left - 1);
}

// The words of the request that a title says after "for", when it is for exactly that model. `fromProduct(words)` tells
// whether the words before "for" are the product, so that a cable for it in the same title does not count.
function modelAfterFor(query, before, isOptional, title, fromProduct) {
  const model = modelIn(before, isOptional);
  if (!model || /\p{N}(?:\+|\.\p{N})/u.test(query)) return [];
  const tokens = tokensOf(title);
  if (tokens.some((_, i) => refusesAt(tokens, i))) return [];
  let left = MAX_FOR;
  let partStart = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (STOP.test(tokens[i]) || OPEN.test(tokens[i])) partStart = i + 1;
    if (!FOR.test(tokens[i])) continue;
    if (!left--) break;
    if (!fromProduct(tokens.slice(partStart, i))) continue;
    for (let at = i + 1, models = 0; at < tokens.length && models < MAX_MODELS; at = nextModel(tokens, at), models++) {
      const found = matchAt(tokens, at, before, model);
      if (found) return found;
    }
  }
  return [];
}

// The start of the next name in "for Zentro 14, Zentro 15 and Zentro 16".
function nextModel(tokens, from) {
  let at = from;
  while (at < tokens.length && !AND.test(tokens[at]) && tokens[at] !== ',') {
    if (STOP.test(tokens[at]) || OPEN.test(tokens[at]) || (LINK.test(tokens[at]) && at > from)) return tokens.length;
    at++;
  }
  return at + 1;
}

// The model at this place, after at most one other word: its maker.
function matchAt(tokens, from, before, { digit, starts }) {
  while (FILLER.test(tokens[from] || '')) from++;
  for (const at of [from, from + 1]) {
    if (at > from && (!HAS_LETTER.test(tokens[from] || '') || NOT_A_MAKER.test(tokens[from]))) break;
    for (const start of starts) {
      for (let end = digit + 1; end <= before.length && end - start <= MAX_WORDS; end++) {
        const words = before.slice(start, end);
        if (!words.every((w, i) => tokens[at + i] === w)) break;
        if (mayFollow(tokens, at + words.length)) return words.map((_, i) => start + i);
      }
    }
  }
  return null;
}

// A title that names the model only as another one: with a variant beside it that nobody asked for ("Zentro 15 Pro Case",
// "Zentro Air 5"), or as one it does not fit ("Case for Zentro 14, Not for Zentro 15"). "D3 Plus K2" is two things.
function isAnotherModel(asked, title, isOptional) {
  const number = asked.find((w, i) => HAS_DIGIT.test(w) && !isOptional(w, i, asked) && HAS_LETTER.test(w + (asked[i - 1] || '')));
  if (!number) return false;
  const tokens = tokensOf(title);
  const unasked = (w, pattern) => pattern.test(w || '') && !asked.includes(w);
  const places = tokens.flatMap((w, i) => {
    if (w === `${number}+` && HAS_LETTER.test(number)) return [true];
    if (w !== number) return [];
    const [before, after, next] = [tokens[i - 1], tokens[i + 1], tokens[i + 2] || ''];
    return [refusedAt(tokens, i) || unasked(before, VARIANT_BEFORE) ||
      (after !== 'air' && unasked(after, VARIANT) && !(after === 'plus' && HAS_DIGIT.test(next)))];
  });
  return places.length > 0 && places.every(Boolean);
}

// "Not", "except" or "won't" up to six words before, in the same part of the title.
function refusedAt(tokens, at) {
  for (let i = at - 1; i >= 0 && at - i <= 6 && !STOP.test(tokens[i]) && !OPEN.test(tokens[i]); i--) {
    if (refusesAt(tokens, i)) return true;
  }
  return false;
}

module.exports = { modelAfterFor, isAnotherModel };
