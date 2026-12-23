'use strict';

// NAME WORDS FIRST. "<brand> lid lacquer" names one product, but queryUnderstanding.js reads a brand with up to three other
// words as a browse of that brand. The page then holds the brand's items in an order that hardly looks at those words (3
// points each, against 220 for the brand, ties by title), so the product named can be on page four.
//
// Here the items whose name carries the most of the typed words go first, and items with as many keep their order. An item
// whose name carries every typed word is also no longer left out for having no category (the canonical SQL, the scorer and
// the serving check each did that), nor for being a set when no single item carries the words (the display step did).
// A search with four or more other words is read as an exact name and has its own rule (searchClosestName.js).
//
// Flag: SEARCH_NAME_WORDS_FIRST=1 (default off). Read per call.

const { MIN_TOKEN_LENGTH, NON_DISTINCTIVE, brandTokens, sqlIdentityValue } = require('./searchNameEvidence');
const { FORM_RULES } = require('./beautyFormRules');

const FLAG = 'SEARCH_NAME_WORDS_FIRST';
const nameWordsFirstEnabled = (env = process.env) => String(env[FLAG] || '').trim() === '1';

// Whole departments, as "beauty" and "cosmetics" are: "<brand> everyday makeup" does not ask for the brand's makeup bag.
const DEPARTMENTS = new Set(['makeup', 'skincare']);
const KINDS = FORM_RULES.map(([kind]) => new RegExp(kind.source, 'g'));
const singular = (word) => (word.length > 3 ? word.replace(/(?<=sh|ch|ss|x|z)es$|(?<=[^s])s$/, '') : word);

/** The words of a search that can only be read as a name: not the brand, the kind of product, a filler word or a number. */
function typedNameWords(queryText, hard) {
  // The kind is what the category page is already made of.
  const text = KINDS.reduce((rest, kind) => rest.replace(kind, ' '), sqlIdentityValue(queryText));
  const brand = brandTokens(hard);
  return [...new Set(text.split(' ').filter((word) => word.length >= MIN_TOKEN_LENGTH && !/^\p{Nd}+$/u.test(word)
    && !NON_DISTINCTIVE.has(word) && !DEPARTMENTS.has(word) && !brand.has(word)).map(singular))];
}

/** How many of those words a product's name carries. "Soon jung" and "soonjung" are the same words. */
function carriedWords(product, typed) {
  const name = sqlIdentityValue([product?.title || product?.name, product?.product_type].filter(Boolean).join(' ')).split(' ').map(singular);
  const words = new Set([...name, ...name.slice(1).map((word, i) => name[i] + word)]);
  return typed.filter((word, i) => words.has(word) || words.has(word + typed[i + 1]) || words.has(typed[i - 1] + word)).length;
}

/** The words to go by, or none: only a brand page of beauty, when no exact name was read (that has its own rule). */
function wordsOf({ queryText, contract } = {}) {
  const hard = contract?.hard_constraints;
  if (!nameWordsFirstEnabled() || contract?.target_domain !== 'beauty' || !hard?.brand || hard.exact_product_anchor) return [];
  return typedNameWords(queryText, hard);
}

// Listed, but not an item: a voucher, or a "FREE GIFT worth 25" offer (a set "with free gift" is one). Gift cards and delivery
// protection are refused for every search already.
const NOT_AN_ITEM = /\bgift\s*vouchers?\b|^\W*free\s+gift\b/i;

/** Whether a product's name carries every name word typed. Its brand is checked elsewhere. */
function carriesEveryNameWord(product, search) {
  const typed = wordsOf(search);
  return typed.length > 0 && carriedWords(product, typed) === typed.length && !NOT_AN_ITEM.test(product?.title || product?.name || '');
}

/** The same products, those that carry more of the typed words first. The same array when there is nothing to go by. */
function nameWordsFirst(products, search) {
  const typed = wordsOf(search);
  if (!typed.length) return products;
  const carried = new Map(products.map((product) => [product, carriedWords(product, typed)]));
  return [...products].sort((a, b) => carried.get(b) - carried.get(a));
}

module.exports = { FLAG, carriedWords, carriesEveryNameWord, nameWordsFirst, nameWordsFirstEnabled, typedNameWords };
