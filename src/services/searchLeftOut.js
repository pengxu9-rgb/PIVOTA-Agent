'use strict';

// LEFT OUT LAST. "<brand> without charcoal" and "<brand>, anything but red" put the charcoal mask and the red tint first: every
// step before this one reads those words as words the buyer wants (a point for each in the name, a bonus for a named
// ingredient, sunscreens for "without spf").
//
// Here the items named for what is to be left out go below all others, on the whole list, after every other reorder and before
// it is cut into pages. None is removed, and both groups keep their order.
//
// It reads names only, never ingredients: no answer may say that an item is free of anything. What a buyer leaves out can
// be about their health ("allergic to nuts"), so the words stay in here: in no log line, no counter, no answer.
//
// Flag: SEARCH_LEFT_OUT_LAST=1 (default off). Read per call.

const {
  NEGATION_FILLER, NEGATION_BEFORE_NAME_LATIN, NEGATION_AFTER_NAME_LATIN, NEGATION_BEFORE_ANY_WORD_LATIN, NEGATION_AFTER_ANY_WORD_LATIN,
} = require('./negationWords');
const { _internal: { latinView, scriptView } } = require('./retinoidSafetySignal');
const { FORM_RULES } = require('./beautyFormRules');
const { sqlIdentityValue } = require('./searchNameEvidence');
const { carriedWords, singular } = require('./searchNameWordsFirst');
const { resolveBeautyCategoryPathPrefixFromText } = require('../findProductsMulti/queryUnderstanding');

const FLAG = 'SEARCH_LEFT_OUT_LAST';
const leftOutLastEnabled = (env = process.env) => String(env[FLAG] || '').trim() === '1';

// These say no to an ingredient, but before or after any other word they mean something else: "stop colour fading", "never too
// late", "sensitive to cold", "razor burn", "nut allergy cream", "pump replacement".
const ONLY_OF_AN_INGREDIENT = /^(?:stop|quit|never$|nope|no\\s\+thanks|sensitive|react|alternatives|substitutes|replacements|burns|allergy|allergic$|intolerance)/;
const BEFORE = [...NEGATION_BEFORE_ANY_WORD_LATIN, ...NEGATION_BEFORE_NAME_LATIN.filter((source) => !ONLY_OF_AN_INGREDIENT.test(source))];
const AFTER = [...NEGATION_AFTER_ANY_WORD_LATIN,
  ...NEGATION_AFTER_NAME_LATIN.filter((source) => source === 'nope' || source === 'no\\s+thanks' || !ONLY_OF_AN_INGREDIENT.test(source))];

// Never the thing left out: small words, words about price and buying, whole departments ("no makeup look"), and what a buyer
// wants gone from their skin, hair or day, not from the product ("no more frizz", "avoid breakouts", "no sleep").
const NEVER = ['and', 'or', 'but', 'for', 'with', 'without', 'not', 'non', 'free', 'from', 'that', 'this', 'these', 'those', 'its', 'the', 'any', 'all', 'some',
  'more', 'less', 'than', 'over', 'under', 'above', 'below', 'much', 'most', 'too', 'very', 'really', 'just', 'only', 'also', 'sure', 'one', 'ones',
  'please', 'pls', 'thanks', 'need', 'want', 'look', 'looks', 'looking', 'show', 'things?', 'stuff', 'something', 'anything', 'everything', 'products?',
  'dollars?', 'usd', 'bucks', 'price', 'cost', 'expensive', 'shipping', 'delivery', 'gifts?', 'samples?', 'returns?', 'stock', 'rush', 'makeup', 'skincare', 'beauty',
  'cosmetics?', 'skin', 'hair', 'sun', 'sunlight', 'heat', 'acne', 'breakouts?', 'pimples?', 'zits?', 'blemish(?:es)?', 'blackheads?', 'whiteheads?', 'dandruff', 'frizz',
  'redness', 'wrinkles?', 'lines?', 'irritation', 'itch(?:ing)?', 'flak(?:es|ing)', 'breakage', 'odou?r', 'puffiness', 'dullness', 'dryness', 'fading',
  'tangles?', 'knots?', 'sleep', 'care', 'pay', 'spend', 'your', 'our', 'their', 'her', 'his',
  'volume', 'definition', 'grow(?:ing|th)?', 'peeling', 'signature'];
// "No more tears" is a wish and "why not red" a yes.
const NOT_A_NO = / (?:no more|why not)(?= )/g;
// One word, or two that mean something only together: "vitamin c", "tea tree", "white cast".
const X = `((?!(?:${NEVER.join('|')})(?= |$))[a-z][a-z0-9]{2,}(?: (?:c|b|e|oil|butter|tree|milk|water|hazel|cast)(?= |$))?)(?: (?:acid|mucin)(?= |$))?`;
const SAID_BEFORE = new RegExp(`(?:^| )(?:${BEFORE.join('|')})(?: (?:too|very|so|that))?${NEGATION_FILLER} ${X}(?= |$)`);
const SAID_AFTER = new RegExp(`(?:^| )${X} (?:${AFTER.join('|')})(?= |$)`);
// A name that says it has none: "No-Sebum", "Fragrance Free", "Anti-Shine", "Transfer-Proof".
const nameSaysNone = (word) => new RegExp(`(?:^| )(?:(?:no|non|zero|0|without|anti) ${word}|${word}s? (?:free|less|proof|resistant|control|remover))(?= |$)`, 'g');

const KINDS = FORM_RULES.map(([kind]) => new RegExp(kind.source));
const SMALL = new Set(['the', 'a', 'an', 'and', 'or', 'for', 'with', 'in', 'on', 'of', 'to', 'my', 'by', 'please', 'pls']);
const view = (text) => latinView(scriptView(text));
const eachSingular = (text) => text.split(' ').map(singular).join(' ');
const MAX_CHARS = 300;

/** { words: what the search asks to leave out, typed: every other word but the brand and small ones, in the order typed }. */
function readLeftOut(queryText, hard) {
  let text = ` ${view(String(queryText || '').slice(0, MAX_CHARS))} `;
  // The brand is never left out, and no wording runs across it: its own name may hold a "no" or a "free".
  for (const name of [hard?.brand?.alias, hard?.brand?.canonical, hard?.brand?.brand].map((value) => view(value || '')).filter(Boolean)) {
    text = text.replaceAll(` ${name} `, ' | ');
  }
  text = text.replace(NOT_A_NO, ' |').trim();
  const typed = text.split(' ').filter((word) => word !== '|' && !SMALL.has(word)).map(singular);
  const words = [];
  while (words.length < 3) {
    const before = SAID_BEFORE.exec(text);
    const found = before || SAID_AFTER.exec(text);
    if (!found) break;
    words.push(found[1]);
    const rest = text.slice(found.index + found[0].length);
    // "No red or pink" leaves out both. "No perfume and spf 50" asks for the second, and after a comma nobody can tell:
    // "no red, pink or orange", but also "no glitter, red or burgundy".
    text = `${text.slice(0, found.index)} | ${before ? rest.replace(/^ n?or(?= )/, ' without') : rest}`.trim();
  }
  // "Not lipstick" and "no perfume" were read as a search for that kind: it is what the page is made of.
  const madeThePage = (word) => KINDS.some((kind) => kind.test(word)) && resolveBeautyCategoryPathPrefixFromText(word) === hard?.category_path_prefix;
  return { words: words.filter((word) => !madeThePage(word)).map(eachSingular), typed };
}

/** Whether a name carries a word to be left out, does not say it has none of it, and is not itself what was typed. */
function isNamedForLeftOut(product, { words, typed }) {
  const title = sqlIdentityValue(product?.title || product?.name || '');
  const named = words.some((word) => carriedWords({ title: title.replace(nameSaysNone(word), ' '), product_type: product?.product_type }, [word.replace(' ', '')]) > 0);
  // "Zero Pore Pads" and "Can't Stop Powder" are names: an item that carries every word typed is the one asked for.
  return named && carriedWords(product, typed) < typed.length;
}

/** The same products, those named for what the search leaves out last. The same array when there is nothing to do. */
function leftOutLast(products, { queryText, contract } = {}) {
  const hard = contract?.hard_constraints;
  // An exact name has its own rule (searchClosestName.js).
  if (!leftOutLastEnabled() || !hard || hard.exact_product_anchor) return products;
  const search = readLeftOut(queryText, hard);
  if (!search.words.length) return products;
  const last = new Set(products.filter((product) => isNamedForLeftOut(product, search)));
  return last.size && last.size < products.length ? [...products.filter((product) => !last.has(product)), ...last] : products;
}

module.exports = { FLAG, isNamedForLeftOut, leftOutLast, leftOutLastEnabled, readLeftOut };
