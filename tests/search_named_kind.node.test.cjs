'use strict';

// THE KIND OF PRODUCT, BY NAME (src/services/searchNamedKind.js, SEARCH_NAMED_KIND, default off). The rule itself, on a small
// catalog in memory; the whole search is in tests/integration/search_named_kind_postgres.test.js. Names are placeholders.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const kinds = require('../src/services/searchNamedKind');
const { buildCanonicalSearchQualitySql } = require('../src/services/canonicalSearchQualitySql');
const probe = require('../src/services/storedNameNormProbe');
const { sqlIdentityValue } = require('../src/services/searchNameEvidence');
const { buildSearchQualityContract } = require('../src/findProductsMulti/queryUnderstanding');

const STORED = 'CANONICAL_CATALOG_STORED_NAME_NORM';
const CREAM = 'beauty/skincare/moisturize/cream';
const NAMES = ['Amber', 'Birch', 'Cedar', 'Dune', 'Ember', 'Fern', 'Grove', 'Heath'];
const many = (count, name, path) => NAMES.slice(0, count).map((first) => ({ title: `${first} ${name}`, path }));
const CATALOG = [
  ...many(8, 'Cream', CREAM),
  ...many(6, 'Hand Cream', 'beauty/body/care'), { title: 'Hazel Hand Cream', path: CREAM }, { title: 'Iris Hand Cream 30 ml', path: '' },
  ...many(4, 'Makeup Brush', 'beauty/tools/brush'), { title: 'Juniper Makeup Brush Cleaner', path: 'beauty/tools/cleaner' },
  ...many(4, 'Clay Mask', 'beauty/skincare/treat/mask'),
  ...many(3, 'Toner', 'beauty/skincare/tone/toner'),
  { title: 'Kelp Cuticle Oil', path: 'beauty/body/care' },
  ...many(4, 'Body Butter', ''),
  ...many(4, 'Travel Mug', 'home/kitchen/mug'),
  ...many(4, 'Day Cream', CREAM),
  ...many(4, 'Sunscreen SPF 50', 'beauty/skincare/sun/sunscreen'),
  ...many(4, 'Night Cream 50 ml', ''),
  ...many(4, 'Foot Balm', 'beauty'),
  { title: 'Amber Rose Water Toner', path: 'beauty/skincare/tone/toner' }, { title: 'Birch Rose Water Mask', path: 'beauty/skincare/treat/mask' },
  { title: 'Cedar Rose Water Perfume', path: 'beauty/fragrance/perfume' }, { title: 'Dune Rose Water Shampoo', path: 'beauty/haircare/shampoo' },
  ...many(3, 'Puff', 'beauty/tools/sponge'), ...many(3, 'Comb', 'beauty/tools/comb'), { title: 'Kelp Puff Comb', path: 'beauty/tools/comb' },
  ...many(2, 'Lip Balm Stick', 'beauty/makeup/lip/balm'), ...many(2, 'Lip Balm Pot', 'beauty/makeup/lip/care'),
];

// The lookup, answered from the list: the binds of each arm in the order its text names them.
function catalog(items = CATALOG) {
  const calls = [];
  const query = async (sql, params) => {
    if (sql.includes(probe.FUNCTION_NAME)) { calls.push('probe'); return { rows: [{ n: probe.SAMPLES.length, same: probe.SAMPLES.length }] }; }
    calls.push('lookup');
    const rows = [];
    sql.split(' UNION ALL ').forEach((arm, i) => {
      const binds = [...arm.matchAll(/\$(\d+)/g)].map((match) => params[match[1] - 1]);
      const [ends, like, name] = [binds[0], binds.at(-2), binds.at(-1)];
      const must = binds.slice(1, -2);
      const by = new Map();
      for (const item of items) {
        const title = sqlIdentityValue(item.title);
        if (!title.includes(like.slice(1, -1)) || !new RegExp(name).test(title)) continue;
        const row = by.get(item.path) || { i, path: item.path, n: 0, ends: 0, whole: 0 };
        row.n += 1;
        row.ends += new RegExp(ends).test(title) ? 1 : 0;
        row.whole += must.every((word) => new RegExp(word).test(title)) ? 1 : 0;
        by.set(item.path, row);
      }
      rows.push(...by.values());
    });
    return { rows };
  };
  return { query, calls };
}
const contractOf = (rawQuery) => buildSearchQualityContract({ rawQuery, allowContextBinding: false });
const find = async (queryText, extra = {}) => {
  const { query } = catalog();
  const found = await kinds.findNamedKind({ queryText, contract: contractOf(queryText), query, ...extra });
  return found && [found.phrase, found.filed];
};

test.beforeEach(() => { process.env[kinds.FLAG] = '1'; process.env[STORED] = 'on'; probe._resetForTest(); });
test.after(() => { delete process.env[kinds.FLAG]; delete process.env[STORED]; probe._resetForTest(); });

test('off unless the switch is exactly 1 and stored names are on, and then the catalog is not asked', async () => {
  for (const [flag, stored] of [[undefined, 'on'], ['0', 'on'], ['true', 'on'], ['1', 'off'], ['1', undefined]]) {
    if (flag === undefined) delete process.env[kinds.FLAG]; else process.env[kinds.FLAG] = flag;
    if (stored === undefined) delete process.env[STORED]; else process.env[STORED] = stored;
    const { query, calls } = catalog();
    assert.equal(await kinds.findNamedKind({ queryText: 'hand cream', contract: contractOf('hand cream'), query }), null, `${flag} ${stored}`);
    assert.equal(await kinds.namedKindReady(query), false);
    assert.deepEqual(calls, []);
  }
});

test('the kind and where most of its products are filed', async () => {
  for (const [text, expected] of [
    ['hand cream', ['hand cream', 'beauty/body/care']],
    ['Hand Creams!', ['hand creams', 'beauty/body/care']],
    ['a good hand cream for dry skin', ['hand cream', 'beauty/body/care']],
    ['makeup brush', ['makeup brush', 'beauty/tools/brush']],
    ['makeup brushes', ['makeup brushes', 'beauty/tools/brush']],
    // Filed nowhere: named so, and the search keeps its own category or none.
    ['body butter', ['body butter', null]],
    // One product is a better answer than none.
    ['cuticle oil', ['cuticle oil', null]],
    // A size at the end is no part of the name.
    ['night cream', ['night cream', null]],
    // Filed under "beauty" and no more is filed nowhere; filed all over the place is no kind, only a name some products have.
    ['foot balm', ['foot balm', null]],
    ['rose water', ['rose water', null]],
    // Of single words the last is the kind.
    ['puff and big comb', ['puff', 'beauty/tools/sponge']],
    ['puff comb', ['comb', 'beauty/tools/comb']],
    // The word left out is not what is looked for.
    ['day cream without spf', ['day cream', CREAM]],
  ]) assert.deepEqual(await find(text), expected, text);
});

test('nothing for a kind that is looked for in the right place, or that nothing is named', async () => {
  for (const text of ['serum brush', 'clay mask', 'cream', 'toner', 'hydrating serum', 'fast shipping', 'for dry skin', '', '   ', '12 34']) assert.equal(await find(text), null, text);
});

test('nothing outside beauty, and no kind of one word because another word of the search is unknown', async () => {
  for (const text of ['travel mug', 'snorkel mask', 'printer toner', 'gas mask']) {
    for (const beautyWords of [true, false]) assert.equal(await find(text, { beautyWords }), null, `${text} ${beautyWords}`);
  }
});

test('with SEARCH_ONLY_REQUESTED_PRODUCT=strict, words many names carry and none ends with are no kind', async () => {
  const plant = [['Toner', 'skincare/tone/toner'], ['Serum', 'skincare/treat/serum'], ['Clay Mask', 'skincare/treat/mask'], ['Hand Wash', 'body/care'], ['Shampoo', 'haircare/shampoo'], ['Perfume', 'fragrance/perfume']]
    .map(([name, path], i) => ({ title: `${NAMES[i]} Willow Leaf ${name}`, path: `beauty/${path}` }));
  const ask = async (text, items) => {
    const { query } = catalog(items);
    const found = await kinds.findNamedKind({ queryText: text, contract: contractOf(text), query, beautyWords: false });
    return found && found.phrase;
  };
  try {
    for (const mode of ['', '1', 'strict']) {
      process.env.SEARCH_ONLY_REQUESTED_PRODUCT = mode;
      assert.equal(await ask('willow leaf', plant), mode === 'strict' ? null : 'willow leaf', mode);
      // Four such names are too few to say so, and one name in ten that ends with it is enough.
      assert.equal(await ask('willow leaf', plant.slice(0, 4)), 'willow leaf', mode);
      assert.equal(await ask('willow leaf', [...plant, { title: 'Heath Willow Leaf', path: 'beauty/skincare' }]), 'willow leaf', mode);
      assert.equal(await ask('hand cream', CATALOG), 'hand cream', mode);
    }
  } finally { delete process.env.SEARCH_ONLY_REQUESTED_PRODUCT; }
});

test('nothing for a brand, an exact product, or a search that is no shopping', async () => {
  const contract = contractOf('hand cream');
  const hard = (extra) => ({ ...contract, hard_constraints: { ...contract.hard_constraints, ...extra } });
  assert.notEqual(await find('hand cream', { contract }), null);
  for (const other of [hard({ brand: { brand_key: 'quillora' } }), hard({ exact_product_anchor: 'hand cream' }), { ...contract, hard_constraints: null }, null,
    { ...contract, query_understanding: { hard_negatives: { non_merchandise_query: true } } }]) assert.equal(await find('hand cream', { contract: other }), null);
});

test('a lookup that fails is no kind', async () => {
  const { query } = catalog();
  const broken = async (sql, params) => { if (!sql.includes(probe.FUNCTION_NAME)) throw new Error('canceling statement'); return query(sql, params); };
  const search = { queryText: 'hand cream', contract: contractOf('hand cream'), beautyWords: true, query: broken };
  await assert.rejects(kinds.findNamedKind(search), /canceling statement/);
  await assert.rejects(kinds.rememberedKind(search, (lookup) => lookup()), /canceling statement/);
  probe._resetForTest();
  const mismatch = async () => ({ rows: [{ n: probe.SAMPLES.length, same: 0 }] });
  assert.equal(await kinds.findNamedKind({ queryText: 'hand cream', contract: contractOf('hand cream'), query: mismatch }), null);
});

test('what the lookup said is remembered for five minutes, and five seconds when it was given up', async () => {
  const { query } = catalog();
  let asked = 0;
  let broken = false;
  const limited = async (lookup) => { asked += 1; if (broken) throw new Error('over the time'); return lookup(); };
  const ask = (queryText = 'hand cream', extra = {}) => kinds.rememberedKind({ queryText, contract: contractOf(queryText), beautyWords: true, query, ...extra }, limited);
  const same = contractOf('hand cream');
  const realNow = Date.now;
  let later = 0;
  Date.now = () => realNow() + later;
  try {
    kinds._forgetForTest();
    assert.equal((await ask()).phrase, 'hand cream');
    broken = true;
    later += 299000;
    assert.equal((await ask()).phrase, 'hand cream');
    assert.equal((await ask('hand cream', { contract: { ...same, hard_constraints: { ...same.hard_constraints, market: 'CA' } } })).phrase, 'hand cream');
    assert.equal(asked, 1);
    broken = false;
    later += 2000;
    assert.equal((await ask()).phrase, 'hand cream');
    assert.equal(asked, 2);

    // No kind is an answer as well.
    assert.deepEqual([await ask('cream'), await ask('cream'), asked], [null, null, 3]);

    broken = true;
    await assert.rejects(ask('body butter'), /over the time/);
    broken = false;
    later += 4000;
    await assert.rejects(ask('body butter'), /over the time/);
    assert.equal(asked, 4);
    later += 2000;
    assert.deepEqual([(await ask('body butter')).phrase, asked], ['body butter', 5]);

    // At the same time.
    const both = await Promise.all([ask('day cream without spf'), ask('day cream without spf')]);
    assert.deepEqual([both[0]?.phrase, both[1]?.phrase, asked], ['day cream', 'day cream', 6]);

    // Read another way, the same words are another question.
    kinds._forgetForTest();
    asked = 0;
    for (const extra of [{}, { beautyWords: false }, { contract: { ...same, target_domain: 'other' } }, { contract: { ...same, query_class: 'other' } },
      { contract: { ...same, hard_constraints: null } }, { contract: { ...same, query_understanding: { hard_negatives: { non_merchandise_query: true } } } }]) await ask('hand cream', extra);
    await ask('makeup brush');
    assert.equal(asked, 7);
  } finally { Date.now = realNow; kinds._forgetForTest(); }
});

test('the parts of a search', () => {
  const parts = (text) => kinds.partsOf(text, contractOf(text)).map((part) => [part.pairs, part.singles]);
  assert.deepEqual(parts('cream foundation with spf'), [[['cream foundation'], ['cream', 'foundation']], [[], ['spf']]]);
  assert.deepEqual(parts('leave in conditioner'), [[['leave in conditioner'], ['leave']], [[], ['conditioner']]]);
  assert.deepEqual(parts('hand cream, 30 ml'), [[['hand cream'], ['hand', 'cream']], [[], []]]);
  assert.deepEqual(parts('day cream without spf'), [[['day cream'], ['day', 'cream']]]);
  // A long text is not read to its end.
  assert.equal(parts(Array.from({ length: 40 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}x`).join(' ')).flat(2).length, 13 + 14);
});

test('only a search that would be refused gets a category; the rules that order the page follow the names', async () => {
  const kind = { phrase: 'makeup brush', filed: 'beauty/tools/brush' };
  const refused = contractOf('makeup brush');
  const changed = kinds.contractForKind(refused, kind);
  assert.deepEqual([changed.target_domain, changed.query_class, changed.clarification_allowed, changed.hard_constraints.category_path_prefix],
    ['beauty', 'category_browse', false, 'beauty/tools/brush/']);
  assert.equal(kinds.contractForKind(refused, { phrase: 'body butter', filed: null }).hard_constraints.category_path_prefix, null);
  assert.equal(kinds.contractForKind(refused, null), refused);
  const known = contractOf('hand cream');
  const hand = { phrase: 'hand cream', filed: 'beauty/body/care' };
  assert.equal(kinds.contractForKind(known, hand), known);
  assert.equal(kinds.orderingContract(known, hand).hard_constraints.category_path_prefix, 'beauty/body/care/');
  assert.equal(kinds.orderingContract(known, null), known);
  assert.equal(kinds.orderingContract(null, hand), null);
});

test('the order of the page', () => {
  const kind = { phrase: 'hand cream', filed: 'beauty/body/care' };
  const row = (title, path) => ({ title, category_path: path });
  const order = (queryText, products, of = kind) => kinds.namedKindFirst(products, { queryText, kind: of, contract: kinds.orderingContract(contractOf(queryText), of) }).map((product) => product.title);
  const page = [
    row('Amber Cream', CREAM.split('/')),
    row('Birch Hand Cream Gift Set', 'beauty/sets/gift-set'),
    row('Cedar Hand Cream', CREAM),
    row('Dune Hand Cream', null),
    row('Cream for the Hand', CREAM),
    row('Ember Hand Cream', ['beauty', 'body', 'care']),
    row('Fern Hand Creams', 'beauty/body/care'),
    row('Grove Handmade Cream', CREAM),
    row('Heath Hand Cream Gift Set', 'beauty/body/care'),
  ];
  assert.deepEqual(order('hand cream', page), ['Ember Hand Cream', 'Fern Hand Creams', 'Dune Hand Cream', 'Cream for the Hand',
    'Birch Hand Cream Gift Set', 'Cedar Hand Cream', 'Heath Hand Cream Gift Set', 'Amber Cream', 'Grove Handmade Cream']);
  // More of the words typed is better, and all of them beat the place a product is filed in.
  assert.deepEqual(order('cedar hand cream', page).slice(0, 2), ['Cedar Hand Cream', 'Ember Hand Cream']);
  assert.deepEqual(order('hand cream gift set', page).slice(0, 2), ['Birch Hand Cream Gift Set', 'Heath Hand Cream Gift Set']);
  // After a word left out nobody can tell which of the others are wanted: the place decides alone.
  assert.deepEqual(order('hand cream free from fragrance, fern or cedar', page).slice(0, 2), ['Ember Hand Cream', 'Fern Hand Creams']);
  assert.equal(kinds.namedKindFirst(page, { queryText: 'hand cream', kind: null }), page);
  const remover = [row('Amber Nail Polish', 'beauty/makeup/nails/nail-polish'), row('Birch Nail Polish Remover', 'beauty/makeup/remover')];
  const polish = { phrase: 'nail polish', filed: 'beauty/makeup/nails/nail-polish' };
  assert.equal(order('nail polish remover', remover, polish)[0], 'Birch Nail Polish Remover');
  assert.equal(order('nail polish', remover, polish)[0], 'Amber Nail Polish');
});

test('without checked stored names the second read finds nothing', async () => {
  const { query } = catalog();
  const namedKind = await kinds.findNamedKind({ queryText: 'hand cream', contract: contractOf('hand cream'), query });
  const build = (storedNameNorm) => buildCanonicalSearchQualitySql({ contract: null, params: [], defaultWhere: 'today', defaultBrandWhere: '', storedNameNorm, namedKind }).where;
  assert.match(build(true), /name_norm LIKE/);
  assert.equal(build(false), '(FALSE) AND $2::text IS NOT NULL');
});

test('the second read asks for the phrase in the name, under beauty or filed nowhere, and only with bound values', async () => {
  const { query } = catalog();
  const kind = await kinds.findNamedKind({ queryText: "hand cream'); DROP", contract: contractOf('hand cream'), query });
  const values = [];
  const where = kind.where((value) => { values.push(value); return `$${values.length}`; });
  assert.deepEqual(values, ['%hand cream%', '(^| )hand cream(e?s)?($| )']);
  assert.match(where, /^p\.name_norm LIKE \$1 AND p\.name_norm ~ \$2 AND \(p\.category_path LIKE 'beauty\/%' OR/);
});
