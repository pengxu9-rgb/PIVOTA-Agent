'use strict';

// Use the same narrowly defined identities as the exclusion reader. Broader
// ingredient families, substitutes, INCI-only aliases and descriptions cannot
// supply a title match. These are search signals, never formula verification.
const {
  STRICT_FIND_PRODUCTS_MULTI_INGREDIENT_ALIASES: aliases,
  NON_LATIN_INGREDIENT_NAMES: localized,
  strictIngredientNamingTerms,
  extractPositiveStrictIngredientIds,
  productIngredientMention,
} = require('../findProductsMulti/strictIngredientQuery');

const phrases = Object.keys(aliases).sort((a, b) => b.length - a.length);
const contains = (text, phrase) => (' ' + text + ' ').includes(' ' + phrase + ' ');

function titleConcepts(text, modifiers) {
  if (!text || !modifiers.length || !phrases.some(p => contains(text, p))) return [];
  const result = [];
  for (const id of extractPositiveStrictIngredientIds(text)) {
    const literal = phrases.find(p => aliases[p] === id && contains(text, p));
    if (!literal) continue;
    const tokens = literal.split(' ');
    if (!tokens.every(t => modifiers.includes(t))) continue;
    // A more specific form (e.g. an explicit subtype after a family name)
    // cannot be satisfied by a shorter, generic alias of the same ID.
    const terms = strictIngredientNamingTerms(id);
    const narrow = terms.some(t => t !== literal && contains(literal, t));
    const names = narrow ? [literal] : [...new Set([literal, ...terms, ...(localized[id] || [])])];
    result.push({ id, tokens, names: names.slice(0, 20), narrow });
  }
  return result;
}

function titleConceptAlternatives(parsed) {
  return (parsed.titleConcepts || []).map(c => c.names);
}

// Group all words of an ingredient. A shared word such as "acid" is not
// partial proof, even when the actual formula appears under a different name.
function titleConceptHits(concepts, title, normalized) {
  if (!concepts?.length) return undefined;
  const hits = new Map();
  for (const concept of concepts) {
    const state = productIngredientMention({ title }, concept.id);
    if (state === 'negated_only') return null;
    const present = state === 'named' && (!concept.narrow || contains(normalized, concept.names[0]));
    for (const token of concept.tokens) hits.set(token, present && hits.get(token) !== false);
  }
  return hits;
}

module.exports = { titleConcepts, titleConceptAlternatives, titleConceptHits };
