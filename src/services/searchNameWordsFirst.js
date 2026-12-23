'use strict';

// NAME WORDS FIRST. "<brand> lid lacquer" names one product, but queryUnderstanding.js reads a brand with up to three other
// words as a browse of that brand. The page then holds the brand's items in an order that hardly looks at those words (3
// points each, against 220 for the brand, ties by title), so the product named can be on page four.
//
// Here the items whose name carries every typed word go first, and all others keep their order. Such an item is also no
// longer left out for having no category (the canonical SQL, the scorer and the serving check each did that), nor for being
// a set when no single item carries the words (the display step did).
//
// Every word, never only some: "without retinol", "skip the alcohol" and "retinol scares me" must not put the retinol serum
// first, nor "for dry skin" the dry shampoo. No list of such phrases is complete, but no item is named "scares" or "without".
// A search with four or more other words is read as an exact name and has its own rule (searchClosestName.js).
//
// Flag: SEARCH_NAME_WORDS_FIRST=1 (default off). Read per call.

const { MIN_TOKEN_LENGTH, NON_DISTINCTIVE, brandTokens, sqlIdentityValue } = require('./searchNameEvidence');
const { FORM_RULES } = require('./beautyFormRules');

const FLAG = 'SEARCH_NAME_WORDS_FIRST';
const nameWordsFirstEnabled = (env = process.env) => String(env[FLAG] || '').trim() === '1';

// Whole departments, as "beauty" and "cosmetics" are: "<brand> everyday makeup" does not ask for the brand's makeup bag.
const DEPARTMENTS = new Set(['makeup', 'skincare']);
// Words about buying, not about the product.
const BUYING = new Set(['where', 'price', 'cost', 'deal', 'discount', 'coupon', 'sale', 'arrival', 'shipping', 'delivery', 'dollar', 'usd', 'stock', 'review']);
// Filler in any other search, but here they tell "dry skin" from a dry shampoo, and "0% retinol" from a retinol serum.
const COUNTED = new Set(['no', '0', 'skin', 'face']);
// "Fragrance free", "no perfume": the kind is a part of what is said, not what the page is made of.
const LEFT_OUT = /(?<![^ ])(?:no|non|not|without|free)(?= |$)/;
const KINDS = FORM_RULES.map(([kind]) => new RegExp(kind.source, 'g'));
const singular = (word) => (word.length > 3 ? word.replace(/(?<=sh|ch|ss|x|z)es$|(?<=[^s])s$/, '') : word);

/** The words of a search that can only be read as a name: not the brand, the kind of product, a filler word or a number. */
function typedNameWords(queryText, hard) {
  const brand = brandTokens(hard);
  // "W/o" and "cream -jasmine" say without; "No. 5" does not.
  let text = sqlIdentityValue(String(queryText || '').replace(/(?<!\S)(?:w\/o(?!\S)|-(?=\p{L}))/giu, ' without ')).replace(/(?<![^ ])no (?=\p{Nd})/gu, '');
  // The kind is what the category page is already made of.
  if (!LEFT_OUT.test(text)) text = KINDS.reduce((rest, kind) => rest.replace(kind, ' '), text);
  return [...new Set(text.split(' ').filter((word) => !brand.has(word) && (COUNTED.has(word) || (word.length >= MIN_TOKEN_LENGTH
    && !/^\p{Nd}+$/u.test(word) && !NON_DISTINCTIVE.has(word) && !DEPARTMENTS.has(word) && !BUYING.has(singular(word))))).map(singular))];
}

/** How many of those words a product's name carries. "Soon jung" and "soonjung" are the same words. */
function carriedWords(product, typed) {
  const name = sqlIdentityValue([product?.title || product?.name, product?.product_type].filter(Boolean).join(' ')).split(' ').map(singular);
  const words = new Set([...name, ...name.slice(1).map((word, i) => name[i] + word)]);
  return typed.filter((word, i) => words.has(word) || words.has(word + typed[i + 1]) || words.has(typed[i - 1] + word)).length;
}

// Asked for every item of a page, three times: each search is read once.
const lastRead = new WeakMap();

/** The words to go by, or none: only a brand page of beauty, when no exact name was read (that has its own rule). */
function wordsOf({ queryText, contract } = {}) {
  const hard = contract?.hard_constraints;
  if (!nameWordsFirstEnabled() || contract?.target_domain !== 'beauty' || !hard?.brand || hard.exact_product_anchor) return [];
  if (lastRead.get(hard)?.queryText !== queryText) lastRead.set(hard, { queryText, words: typedNameWords(queryText, hard) });
  return lastRead.get(hard).words;
}

// Listed, but not an item: a voucher, or a "FREE GIFT worth 25" offer (a set "with free gift" is one). Gift cards and delivery
// protection are refused for every search already.
const NOT_AN_ITEM = /\bgift\s*vouchers?\b|^\W*free\s+gift\b/i;

/** Whether a product's name carries every name word typed. Its brand is checked elsewhere. */
function carriesEveryNameWord(product, search) {
  const typed = wordsOf(search);
  return typed.length > 0 && carriedWords(product, typed) === typed.length && !NOT_AN_ITEM.test(product?.title || product?.name || '');
}

/** The same products, those that carry every typed word first. The same array when there is nothing to go by. */
function nameWordsFirst(products, search) {
  const named = new Set(wordsOf(search).length ? products.filter((product) => carriesEveryNameWord(product, search)) : []);
  return named.size ? [...named, ...products.filter((product) => !named.has(product))] : products;
}

module.exports = { FLAG, carriedWords, carriesEveryNameWord, nameWordsFirst, nameWordsFirstEnabled, singular, typedNameWords };
