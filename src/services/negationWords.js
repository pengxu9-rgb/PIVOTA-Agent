'use strict';

// The ways to say no to something: "without X", "avoid any X", "X free", "X broke me out". One list, two readers:
//   - retinoidSafetySignal.js: X is a retinoid. The answer then leaves retinoids out.
//   - searchLeftOut.js: X is any word. Items named for it then come last.
// Regex sources, for text in the latin view of retinoidSafetySignal.js: lower case, no accents, apostrophes dropped, every
// other mark a space ("don't" is "dont", "retinol-free" is "retinol free").

// Up to three filler words between the negation and the name: "no added retinol", "avoid any
// retinoids", "nothing with retinol", "avoid using any more retinol". Four are not a negation of the
// name: "what not to use with my retinol" asks how to pair it.
const NEGATION_FILLER = '(?:\\s+(?:any|a|an|the|added|more|my|with|to|use|using|products?\\s+with|anything\\s+with)){0,3}';
const NEGATION_BEFORE_NAME_LATIN = [
  'no', 'non', 'not', 'without', 'w\\s?o', 'zero', '0\\s?%', 'avoid\\w*', 'skip\\w*', 'minus', 'excluding', 'except', 'sans', 'sem', 'senza',
  'sin', 'ohne', 'free\\s+(?:of|from)', 'anything\\s+but', 'other\\s+than', 'instead\\s+of', 'nothing', 'never', 'nope', 'no\\s+thanks',
  'stop(?:ped)?(?:\\s+using)?', 'quit(?:ting)?', 'no\\s+more', 'dont\\s+want', 'do\\s+not\\s+want', 'dont\\s+use',
  'do\\s+not\\s+use', 'cant\\s+use', 'cannot\\s+use', 'can\\s+not\\s+use', 'cant\\s+tolerate', 'cannot\\s+tolerate',
  'cant\\s+handle', 'never\\s+use', 'wont\\s+use', 'hate[sd]?', 'allergic\\s+to', 'allergy\\s+to', 'intolerant\\s+(?:to|of)',
  'sensitive\\s+to', 'react(?:s|ed)?(?:\\s+badly)?\\s+to', 'reaction\\s+to', 'ditch(?:ing|ed)?',
];
const NEGATION_AFTER_NAME_LATIN = [
  'free(?!\\s+(?:shipping|delivery|gift|gifts|sample|samples|trial|returns?|standard|radicals?|size))',
  'alternatives?', 'substitutes?', 'replacements?', 'irritates?\\s+me', 'irritated\\s+me', 'burns?(?:\\s+my\\s+skin|\\s+me)?',
  'burned\\s+(?:my\\s+skin|me)', 'broke\\s+me\\s+out', 'breaks?\\s+me\\s+out', 'gives?\\s+me\\s+(?:a\\s+)?rash',
  'gave\\s+me\\s+(?:a\\s+)?rash', '(?:(?:is|are|was)\\s+)?not\\s+for\\s+me', '(?:is|are)nt\\s+for\\s+me', 'no\\s+thanks', 'nope', 'allergy', 'allergic',
  'intolerance', 'makes\\s+me\\s+(?:break\\s+out|peel|red)',
];

// More ways, read by searchLeftOut.js only: there a word misread moves an item down, here it would take a retinoid off the page.
const NEGATION_BEFORE_ANY_WORD_LATIN = [
  '0', 'exclud(?:e|es|ed)', 'omit', 'leave\\s+out', 'besides', 'neither', 'dont\\s+like', 'cant\\s+stand', '(?:is|are|does)nt(?:\\s+(?:contain|have))?',
];
const NEGATION_AFTER_ANY_WORD_LATIN = ['less(?!\\s+than)', '(?:is\\s+)?excluded'];

module.exports = {
  NEGATION_FILLER, NEGATION_BEFORE_NAME_LATIN, NEGATION_AFTER_NAME_LATIN, NEGATION_BEFORE_ANY_WORD_LATIN, NEGATION_AFTER_ANY_WORD_LATIN,
};
