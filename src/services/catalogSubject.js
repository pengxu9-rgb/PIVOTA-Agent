'use strict';

// Search-only comparisons on tokenized product names. Generate the plural
// from a whole word instead of stripping "s" from brands, sizes or codes.
const irregular = new Map([
  ['knife', 'knives'], ['shelf', 'shelves'], ['scarf', 'scarves'], ['leaf', 'leaves'],
  ['child', 'children'], ['man', 'men'], ['woman', 'women'], ['mouse', 'mice'],
]);
function plural(word) {
  if (!/^[a-z]{3,}$/.test(word) || /^(?:glass|news|series|species|jeans|trousers|shorts|pants|scissors)$/.test(word)) return null;
  return irregular.get(word) || (/[b-df-hj-np-tv-z]y$/.test(word) ? word.slice(0, -1) + 'ies' :
    /(?:s|x|z|ch|sh)$/.test(word) ? word + 'es' : word + 's');
}
function same(a,b) {
  return a === b || plural(a) === b || plural(b) === a;
}

// Equivalent subjects may justify showing an already returned listing.
// A sneaker need not be a running shoe. Never use this to prove a feature.
const groups = [
  ['running shoe', 'sneaker', 'trainer'], ['sofa', 'couch'], ['rucksack', 'backpack'],
  ['t shirt', 'tee', 'tshirt'], ['hooded sweatshirt', 'hoodie'], ['purse', 'handbag'],
  ['earbud', 'earphone'], ['cell phone', 'mobile phone', 'smartphone'],
  ['television', 'tv', 'tvs'], ['fridge', 'refrigerator'], ['yoga mat', 'exercise mat'],
].map(group => group.map(s => s.split(' ')));
function phraseAt(words, phrase, start) {
  return start >= 0 && start + phrase.length <= words.length &&
    phrase.every((word,i) => same(word, words[start+i]));
}
// Keep the guard local to the noun. A title can legitimately include
// "for men", "with case" or "long sleeve" alongside the actual product.
const accessory = /^(?:(?:case|cover|holder|protector|cleaner|lace|insole|stand|sleeve|adapter|charger|cable|strap|pad|slipcover|cushion)s?|replacement|accessories|accessory)$/;
function accessoryOnly(query, title) {
  if (same(query.at(-1), 'dress') && title.some((w,i) =>
    w === 'dress' && /^(?:shirts?|shoes?|pants|socks?)$/.test(title[i+1]))) return true;
  return title.some((word,i) => {
    if (!accessory.test(word) || query.some(q => same(word,q))) return false;
    if (title[i-1] === 'with' || (word === 'sleeve' && /^(?:long|short)$/.test(title[i-1]))) return false;
    return i === title.length - 1 || title[i+1] === 'for' || word === 'replacement' ||
      (i > 0 && /^(?:kit|set|pack)$/.test(title[i+1]));
  });
}

function subjectMatch(query, title) {
  if (!query.length || query.length > 4 || !title.length || accessoryOnly(query,title)) return false;
  // Preserve all modifiers. Compare aliases only as contiguous product
  // phrases in the title, never from brand, seller, description or options.
  if (query.every(q => title.some(w => same(q,w)))) return true;
  for (const group of groups) {
    for (const phrase of group) {
      const start = query.length - phrase.length;
      if (!phraseAt(query, phrase, start) || !query.slice(0,start).every(q => title.includes(q))) continue;
      if (group.some(alias => title.some((_,i) => phraseAt(title, alias, i)))) return true;
    }
  }
  return false;
}

// Two names for one product at the end of both ("leather couch" and "sofa"): how many words of `a` it takes.
function sharedProductLength(a, b) {
  const endsWith = (words, phrase) => phraseAt(words, phrase, words.length - phrase.length);
  for (const group of groups) {
    const named = group.find(p => endsWith(a, p));
    if (named && group.some(p => endsWith(b, p))) return named.length;
  }
  return 0;
}

const isAccessory = word => accessory.test(word);

module.exports = { same, accessoryOnly, subjectMatch, sharedProductLength, isAccessory };
