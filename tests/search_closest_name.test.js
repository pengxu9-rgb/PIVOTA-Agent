const {
  CLOSEST_NAME, applyClosestName, buildClosestNameSql, closestNameEnabled, closestNameOf, closestNameOutranksGuess, COLUMN, FULL_NAME, MAX_TOKENS,
} = require('../src/services/searchClosestName');

const row = (key, rank) => ({ key, [COLUMN]: rank });
const keys = (rows) => rows.map((r) => r.key);
const build = (anchor, over = {}) => {
  const params = [];
  const out = buildClosestNameSql({ anchor, hard: { brand: { canonical: 'quillora', alias: 'quillora' } }, fullNamePatterns: ['a'],
    ownNameSql: 'OWN', titleSql: 'TITLE', kindPatterns: [], setPattern: 'SET', bind: (v) => { params.push(v); return `$${params.length}`; }, ...over });
  return { out, params };
};

test('the flag is off unless it says on', () => {
  for (const value of [undefined, '', 'off', '0', 'false', 'observe']) expect(closestNameEnabled({ SEARCH_CLOSEST_NAME: value })).toBe(false);
  for (const value of ['on', '1', 'true', ' YES ']) expect(closestNameEnabled({ SEARCH_CLOSEST_NAME: value })).toBe(true);
});

test('a row with every word silences the rest; else the kind answers, or the best-named rows when no kind was named', () => {
  const rows = [row('full', FULL_NAME), row('near', 6), row('far', 2)];
  expect(keys(applyClosestName(rows, { namesKind: true }))).toEqual(['full']);
  expect(keys(applyClosestName(rows.slice(1), { namesKind: true }))).toEqual(['near', 'far']);
  expect(keys(applyClosestName([...rows.slice(1), row('near2', '6')], { namesKind: false }))).toEqual(['near', 'near2']);
  expect(applyClosestName([], {})).toEqual([]);
});

test('only a row admitted without every word is marked', () => {
  expect(closestNameOf(row('full', FULL_NAME))).toEqual({ full: true });
  expect(closestNameOf({ key: 'other lane' })).toBeNull();
  expect(closestNameOf(null)).toBeNull();
  expect(closestNameOf(row('near', 6))).toEqual({ hits: 3, kindHeld: false });
  expect(closestNameOf(row('set', 5))).toEqual({ hits: 3, kindHeld: false });
  expect(applyClosestName([row('near', 6)], { namesKind: true }).map(closestNameOf)).toEqual([{ hits: 3, kindHeld: true }]);
});

test('a guessed kind yields only to a held kind, or to a search that says what the item is', () => {
  const item = (over) => ({ title: 'Soft Morning Body Scrub 200ml', product_type: 'Scrub', category_path: ['beauty', 'body', 'exfoliator'], [CLOSEST_NAME]: { hits: 2, kindHeld: false }, ...over });
  expect(closestNameOutranksGuess(item(), 'nail polish in a soft morning pink')).toBe(false);
  expect(closestNameOutranksGuess(item(), 'soft morning scrubs with a clean scent')).toBe(true); // its type
  expect(closestNameOutranksGuess(item(), 'a soft morning exfoliator')).toBe(true); // its category
  expect(closestNameOutranksGuess(item({ title: 'Soft Morning Polisher No. 2', product_type: null }), 'soft morning polisher')).toBe(true); // its last word
  expect(closestNameOutranksGuess(item({ title: 'Pebble Dotty', product_type: 'Balm' }), 'pebble dotty with a calming scent')).toBe(true); // all of its title
  expect(closestNameOutranksGuess(item({ title: 'Dotty', product_type: 'Balm', category_path: null }), 'something in a dot')).toBe(false);
  expect(closestNameOutranksGuess(item({ [CLOSEST_NAME]: { hits: 1, kindHeld: true } }), 'nail polish')).toBe(true);
  expect(closestNameOutranksGuess(item({ [CLOSEST_NAME]: { full: true } }), 'nail polish')).toBe(true);
  expect(closestNameOutranksGuess(item({ [CLOSEST_NAME]: undefined }), 'soft morning scrub')).toBe(false); // no mark, no say
});

test('the name is read once however many words there are, and every bind is used', () => {
  const { out, params } = build('stretch feather concealer for very dry skin that also lasts all day at the office', { kindPatterns: ['concealers?'] });
  expect(out.namesKind).toBe(true);
  expect(out.lateralSql.split('OWN').length - 1).toBe(1);
  expect(out.lateralSql.split('TITLE').length - 1).toBe(1);
  params.forEach((_, i) => expect(out.lateralSql).toMatch(new RegExp(`\\$${i + 1}(?!\\d)`)));
});

test('words that name nothing are not counted, short numbers are, plurals meet, and a long message is capped', () => {
  expect(build('the for and skin').out).toBeNull();
  expect(build('quillora').out).toBeNull();
  expect(build('no 3 lipsticks').params).toEqual(expect.arrayContaining(['(^| )3($| )', '(^| )lipsticks?($| )']));
  expect(build('no 3 lipsticks').params).not.toContain('(^| )no($| )');
  const long = build(Array.from({ length: 80 }, (_, i) => `word${i}`).join(' '));
  expect(long.params.filter((v) => /^\(\^\| \)word/.test(v))).toHaveLength(MAX_TOKENS);
});

test('a word is a literal, never a pattern', () => {
  const { params } = build('c++ (.*) serum+ glow|all');
  for (const value of params.filter((v) => typeof v === 'string' && v.startsWith('(^| )'))) expect(value).toMatch(/^\(\^\| \)[\p{L}\p{Nd}]+s?\??\(\$\| \)$/u);
});
