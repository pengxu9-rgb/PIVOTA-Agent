'use strict';

const { optionsOf, listedOptions, listingConflict } = require('./catalogOptionEvidence');

// Ranking only. The caller has already checked product identity, coverage,
// sibling IDs, merchant, URL pins and the offer's own price and stock.
// Neither the product's option menu nor a sibling is a positive witness.
const roles = new Set(['color', 'shade', 'finish', 'material', 'fabric', 'scent']);
const axis = name => name === 'shade' ? 'color' : name === 'fabric' ? 'material' : name;

function selectedFacts(source, option) {
  const listed = source.listed_options == null ? null : listedOptions(source);
  if (source.listed_options != null) {
    if (!listed?.allValuesSeen) return null;
    // Require every declared value to occur on a row in this snapshot.
    for (const [i, entry] of listed.options.entries()) {
      const seen = new Set(listed.variants.map(v => v.selected_options[i].value));
      if (entry.values.length !== seen.size || new Set(entry.values).size !== seen.size ||
          !entry.values.every(value => seen.has(value))) return null;
    }
  }
  const facts = [];
  for (const [i, row] of source.variants.entries()) {
    const sources = [row.variant_attributes?.selected_options, row.selected_options, row.options]
      .filter(x => x != null).length;
    if (sources > 1 || (listed && sources)) return null;
    const values = optionsOf(listed ? listed.variants[i] : row);
    if (!values.length || values.some(v => !roles.has(v.name) || !v.value || v.value.length > 64) ||
        new Set(values.map(v => axis(v.name))).size !== values.length) return null;
    facts.push(values);
  }
  const selected = facts[source.variants.indexOf(option)];
  if (!selected || facts.some(values => values.length !== selected.length ||
      values.some(v => !selected.some(s => s.name === v.name)))) return null;
  return { selected, facts };
}

function supportsRemainingOption(source, option, parsed, title, missing) {
  if (source.options != null || !missing.length || missing.length > 4 || title.length > 256 || parsed.excludedPhrases.length ||
      parsed.excludedIngredientIds?.length || parsed.productTerms.length || parsed.tail.length ||
      (!source.listed_options && missing.length === parsed.modifierTerms.length)) return false;
  // Require one whole option phrase in the original order. Never construct
  // a value by joining fragments across the title, or accept a model or size.
  const phrase = missing.join(' ');
  if (!/^[\p{L}]+(?: [\p{L}]+)*$/u.test(phrase) ||
      !(' ' + parsed.normalizedFull + ' ').includes(' ' + phrase + ' ')) return false;
  const evidence = selectedFacts(source, option);
  if (!evidence || evidence.selected.filter(v => v.value === phrase).length !== 1) return false;
  // A different sibling's printed option in the title vetoes enrichment.
  // Also check recognizable conflicts even for single-variant listings.
  if (evidence.facts.some(values => values.some(v =>
    !evidence.selected.some(s => s.name === v.name && s.value === v.value) &&
    (' ' + title + ' ').includes(' ' + v.value + ' ')))) return false;
  const product = { title: parsed.headPhrase };
  // A word printed on another axis cannot cancel a contradiction.
  if (evidence.selected.some(value => value.value !== phrase &&
      listingConflict(product.title + ' ' + phrase, product, { selected_options: [value] }))) return false;
  const variant = { selected_options: evidence.selected };
  const words = title.split(' ');
  if (words.length > 24) return false;
  return !words.some(term => listingConflict(product.title + ' ' + term, product, variant));
}

module.exports = { supportsRemainingOption };
