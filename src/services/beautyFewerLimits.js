'use strict';

// FEWER LIMITS ON BEAUTY. Four rules of the beauty search hide what the buyer asked for: a set from "nail polish set", a serum
// sunscreen from "sunscreen for oily skin", dark spot serums from "dark spot serum" (read as acne) and most shampoos from "repair
// shampoo" (read as a moisturizer). With the setting on, sizes and sets are ordered and not hidden, and the other three look at
// what the search and the product say they are.
//
// Flag: SEARCH_BEAUTY_FEWER_LIMITS=1 (default off). Read per call. Off, server.js runs its rules as before.

const { NON_DISTINCTIVE, queryNamesMultiProduct, sqlIdentityValue } = require('./searchNameEvidence');
const { carriedWords, singular } = require('./searchNameWordsFirst');

const FLAG = 'SEARCH_BEAUTY_FEWER_LIMITS';
const fewerLimits = (env = process.env) => String(env[FLAG] || '').trim() === '1';

const nameOf = (product) => [product?.title, product?.name, product?.product_name, product?.display_name].filter((text) => typeof text === 'string').join(' ').toLowerCase();

// The words that hide a product today, so nobody is moved who had a place. The amount is none of them: 8 ml is the normal size of
// a lip gloss. Nor is an eyeshadow trio a set, or "60 pads".
const TRAVEL = /\b(?:(?:travel|trial)[\s-]*size|mini|sample|portable)\b/;
const JUMBO = /\b(?:jumbo|super[\s-]*size|value[\s-]*(?:size|pack))\b/;
const REFILL = /\brefill\b/;
const MULTI = /(?<!shadow )\bduo\b|\b(?:set|bundle|double[\s-]*pack|pack\s*of\s*\d+|\d+[\s-]*pack)\b/;
const PIECES = /\b(\d+)[\s-]*(?:pcs?|pieces?|count|ct)\b/;
const BY_THE_PIECE = /\b(?:pads?|patch(?:es)?|wipes?|masks?|sheets?|swabs?|tissues?|capsules?|gumm(?:y|ies)|lash(?:es)?|cotton)\b/;

function packOf(product) {
  const name = nameOf(product);
  const pieces = Number(name.match(PIECES)?.[1] || 0);
  const pack = {
    travel_size: TRAVEL.test(name),
    jumbo: JUMBO.test(name),
    refill: REFILL.test(name),
    multi_pack: MULTI.test(name) || (pieces > 1 && pieces <= 12 && !BY_THE_PIECE.test(name)),
  };
  return { ...pack, any: Object.values(pack).includes(true) };
}

// Where one is asked for, more names say it, and a bottle of up to 15 ml or half an ounce is a mini.
const ALSO_TRAVEL = /\b(?:travel|minis|trial|sampler)\b/;
const ALSO_JUMBO = /\b(?:family|large|big)[\s-]*(?:size|pack|bottle)\b/;
const ALSO_REFILL = /\brefills\b/;
const ALSO_MULTI = /\b(?:sets|kits?|duos|trios?|bundles|collection|routine|regimen|(?:twin|multi)[\s-]*pack|gift\s*box)\b/;
const SIZE = /(?<![\d.])(\d*\.?\d+)\s*(ml|(?:fl\.?\s*)?oz)\b/g;
const isSmall = (name) => [...name.matchAll(SIZE)].some(([, size, unit]) => Number(size) > 0 && Number(size) <= (unit === 'ml' ? 15 : 0.5));

/** 3 when its name says all that was asked for ("mini", "set"), 2 when it says a part of it, 1 when it is only a small bottle, 0 otherwise. */
function askedPack(product, asked) {
  const name = nameOf(product);
  const pack = packOf(product);
  const says = [
    [asked.travel_size, pack.travel_size || ALSO_TRAVEL.test(name)],
    [asked.jumbo, pack.jumbo || ALSO_JUMBO.test(name)],
    [asked.refill, pack.refill || ALSO_REFILL.test(name)],
    [asked.multi_pack, pack.multi_pack || ALSO_MULTI.test(name)],
  ].filter(([isAsked]) => isAsked).map(([, said]) => said);
  if (says.includes(true)) return says.every(Boolean) ? 3 : 2;
  return asked.travel_size && !pack.any && isSmall(name) ? 1 : 0;
}

const ASKS_TRAVEL = /\b(?:travel|portable|carry[\s-]*on|flight|minis?|trial|samples?|sampler|tsa|purse[\s-]*size|pocket[\s-]*size)\b|旅行|便携|便攜|小样|小樣/;
const ASKS_JUMBO = /\b(?:jumbo|super[\s-]*size|value|bulk|(?:large|big|family|full)[\s-]*(?:size|bottle|jar|tub|pack))\b/;
const ASKS_REFILL = /\brefill(?:s|able)?\b/;
const ASKS_MULTI = /\b(?:gift\s*(?:sets?|box(?:es)?|baskets?)|multi[\s-]*pack|packs?|pieces?|palettes?\s*sets?)\b/;
const PACK_WORDS = new Set(('travel portable carry on flight mini trial sample sampler tsa purse pocket size sized jumbo super supersize value refill refillable bulk large big ' +
  'family full bottle jar tub gift box basket set kit duo trio bundle collection routine regimen pack multi double twin piece pc count').split(' '));

/** What a search asks for beside the product: { travel_size, jumbo, refill, multi_pack }, and the words that name the product: all, and those that say what it is. */
// Asked for every product of a page: each search is read once.
let last = {};
function packAsked(queryText) {
  if (last.queryText !== queryText) last = { queryText, asked: readAsked(queryText) };
  return last.asked;
}

function readAsked(queryText) {
  const query = String(queryText || '').toLowerCase();
  const asked = {
    travel_size: ASKS_TRAVEL.test(query),
    jumbo: ASKS_JUMBO.test(query),
    refill: ASKS_REFILL.test(query),
    multi_pack: ASKS_MULTI.test(query) || queryNamesMultiProduct(query),
  };
  const wordsOf = (text) => [...new Set(sqlIdentityValue(text).split(' ').map(singular)
    .filter((word) => word.length > 1 && !/^\d+$/.test(word) && !PACK_WORDS.has(word) && !NON_DISTINCTIVE.has(word)))];
  // "Skincare gift set for mom": no set is named for her, so what stands before "for" is enough.
  const [thing] = query.split(/\s(?:for|with|under|that)\s/);
  return { ...asked, words: wordsOf(query), thing: wordsOf(thing) };
}

/** For the score: above other products where it is asked for, a little below them where it is not. */
function packScore(product, queryText) {
  if (askedPack(product, packAsked(queryText))) return 12;
  return packOf(product).any ? -8 : 0;
}

/**
 * The same products, none left out. A set, a mini or a refill comes first where it is asked for, and last where it is not. In a
 * search for face care a kit, a trio or a routine is hidden today as well (faceCare), so there it goes last too.
 */
function packsInPlace(products, queryText, faceCare = false) {
  const asked = packAsked(queryText);
  const place = (product) => {
    const fits = askedPack(product, asked);
    if (!fits) return packOf(product).any || (faceCare && ALSO_MULTI.test(nameOf(product))) ? 5 : 4;
    const carries = (words) => carriedWords(product, words) === words.length;
    if (!carries(asked.thing)) return 4;
    if (fits < 3) return 4 - fits;
    return carries(asked.words) ? 0 : 1;
  };
  const placed = products.map((product) => [place(product), product]);
  return [0, 1, 2, 3, 4, 5].flatMap((at) => placed.filter(([where]) => where === at).map(([, product]) => product));
}

// "Dark spot serum" is about skin tone. "Spot treatment" stays acne.
const withoutToneSpots = (queryText) => String(queryText || '').replace(/\b(?:dark|age|brown|sun|liver|pigment(?:ed|ation)?|melasma)[\s-]*spots?\b/gi, ' ');

const KIND_IN_NAME = {
  sunscreen: /\b(?:spf\s*\d*|sunscreens?|sun\s*screen|sunblock|sun\s*(?:cream|serum|stick|milk|fluid|gel|lotion|essence))\b/,
  moisturizer: /\b(?:moisturi[sz](?:er|ing\s*(?:cream|lotion))|creams?|lotion|balm|emulsion)\b/,
  cleanser: /\b(?:cleanser|cleansing|(?:face|facial|foaming)\s*wash)\b/,
};
/** Whether the product's own name says one of the kinds the search is for. */
const namesFamily = (product, families) => families.some((family) => KIND_IN_NAME[family]?.test(nameOf(product)));

module.exports = { FLAG, fewerLimits, namesFamily, packAsked, packOf, packScore, packsInPlace, withoutToneSpots };
