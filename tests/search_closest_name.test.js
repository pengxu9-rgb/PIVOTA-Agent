const {
  applyClosestName, buildClosestNameSql, closestNameEnabled, closestNameHits, COLUMN, FULL_NAME, MAX_TOKENS,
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
  expect(closestNameHits(row('full', FULL_NAME))).toBeNull();
  expect(closestNameHits({ key: 'other lane' })).toBeNull();
  expect(closestNameHits(null)).toBeNull();
  expect(closestNameHits(row('near', 6))).toBe(3);
  expect(closestNameHits(row('set', 5))).toBe(3);
});

test('the name is read once however many words there are, and every bind is used', () => {
  const { out, params } = build('stretch feather concealer for very dry skin that also lasts all day at the office', { kindPatterns: ['concealers?'] });
  expect(out.namesKind).toBe(true);
  expect(out.rankSql.split('OWN').length - 1).toBe(1);
  expect(out.rankSql.split('TITLE').length - 1).toBe(1);
  params.forEach((_, i) => expect(out.rankSql).toMatch(new RegExp(`\\$${i + 1}(?!\\d)`)));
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
