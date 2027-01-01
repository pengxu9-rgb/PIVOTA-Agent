'use strict';

const { attributeSpellings, optionText } = require('./catalogLanguageBridge');

// Derive reversible spellings from product identities the reader already
// recognizes. Never segment arbitrary input or borrow a parent category.
function compoundIndex(heads) {
  const index = new Map();
  for (const phrase of heads) {
    if (!/^[a-z]{3,} [a-z]{3,}$/.test(phrase)) continue;
    const joined = phrase.replace(' ', '');
    index.set(joined, index.has(joined) ? null : phrase);
  }
  return index;
}

// Only complete short buyer noun phrases. Keep every modifier in order.
// Local option spellings reuse the bridge's own projection and boundaries,
// never a supplier query, taxonomy sibling, model prediction or seller copy.
function productConcepts(parsed, compounds, knownHead) {
  const { normalizedFull: query, headPhrase: head, coreModifierTerms: core } = parsed;
  if (!parsed.exactCatalogName || parsed.intent || parsed.excludedIngredientIds.length ||
      parsed.excludedPhrases.length || !parsed.shortNameIsComplete || parsed.suffix.length ||
      parsed.titleConcepts.length || !/^[a-z]+(?: [a-z]+){0,6}$/.test(query) ||
      /\b(?:no|non|not|without|except|excluding|exclude|minus|free)\b/.test(query) ||
      query !== [...core, head].join(' ')) return null;

  const joined = head.replace(' ', '');
  const phrase = compounds.get(joined);
  const alternate = phrase && (head === phrase ? joined : head === joined ? phrase : null);
  if (!alternate && !knownHead) return null;
  const heads = alternate ? [head, alternate] : [head];
  const titles = new Set();
  for (const product of heads) {
    const full = [...core, product].join(' ');
    if (product !== head) titles.add(full);
    for (const label of attributeSpellings(core.join(' '))) {
      const title = label + ' ' + product;
      if (optionText(title) === full) titles.add(title);
    }
  }
  return titles.size ? { alternate, titles } : null;
}

module.exports = { compoundIndex, productConcepts };
