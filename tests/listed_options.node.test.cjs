'use strict';

// Can one stored row be called the buyer's exact option when nobody counted the
// siblings? Only if the words would still name it in a shop that sold every
// combination of the values it lists. tests/fixtures/search_listed_options_v2.json
// is real output of the backend search (its own test checks the same file).
const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixtures/search_listed_options_v2.json');
const evidence = require('../src/services/catalogOptionEvidence');
const { catalogDecision } = require('../src/services/catalogDiscovery');
const { retainListedOptions, cappedVariants } = require('../src/services/catalogVariantProjection');

const copy = value => JSON.parse(JSON.stringify(value));
const served = name => copy({ title: fixture[name].canonical_title, ...fixture[name] });
const decide = (query, row) => catalogDecision(query, row);
const without = row => { delete row.listed_options; return row; };

function shop(axes, sold, extra = {}) {
  const names = Object.keys(axes);
  const variants = sold.map((_, i) => ({ variant_id: String(9000 + i) }));
  return { title: 'Harbor Tee', brand: 'Studio', product_id: 'tee', variants, listed_options: {
    options: names.map(name => ({ name, values: axes[name] })),
    variants: Object.fromEntries(sold.map((values, i) => [String(9000 + i), values])),
    all_values_seen: true,
  }, ...extra };
}
const chosen = (query, row) => evidence.listedChoice(query, row)?.variant_id ?? null;

test('the backend answer names one option, in either word order and either size spelling', () => {
  const row = served('every_combination');
  for (const query of ['Harbor Tee Black M', 'Harbor Tee M Black', 'Example Options Harbor Tee black medium']) {
    assert.equal(chosen(query, row), '41000000000002', query);
    assert.equal(decide(query, row), 'named', query);
    // The same rows as they are served today, without the shop's list.
    assert.notEqual(decide(query, without(served('every_combination'))), 'named', query);
  }
});

test('a missing answer changes nothing, and is never read as not sold', () => {
  for (const [name, queries] of [
    ['every_combination', ['Harbor Tee', 'Harbor Tee Black', 'Harbor Tee M', 'Harbor Tee Black XL', 'Harbor Tee Blue M',
      'Harbor Tee Black M or L', 'Harbor Tee not Black M', 'Harbor Tee Black M under $30', 'Other Tee Black M', 'Tee']],
    ['missing_combination', ['Harbor Tee Black M', 'Harbor Tee Black']],
    ['value_without_variant', ['Harbor Tee Black M', 'Harbor Tee Black L']],
    ['over_the_display_cap', ['Harbor Tee Shade 20 M', 'Harbor Tee Shade 01']],
  ]) {
    for (const query of queries) {
      assert.equal(chosen(query, served(name)), null, query);
      assert.equal(decide(query, served(name)), decide(query, without(served(name))), name + ': ' + query);
    }
  }
  assert.equal(decide('Harbor Tee Red M', served('missing_combination')), 'named');
  assert.equal(decide('Harbor Tee Shade 02 M', served('over_the_display_cap')), 'named');
});

test('a combination the shop never showed us can still make the words ambiguous', () => {
  // "red rose m" is Red + Rose M, or Red Rose + M. We saw only the first.
  const axes = { Color: ['Red', 'Red Rose'], Style: ['Rose M', 'M'] };
  assert.equal(chosen('Harbor Tee red rose m', shop(axes, [['Red', 'Rose M'], ['Red Rose', 'Rose M'], ['Red', 'M']])), null);
  // "m" could also be the Medium Tall it lists in another color.
  assert.equal(chosen('Harbor Tee Black M', shop({ Color: ['Black', 'Red'], Size: ['M', 'Medium Tall'] },
    [['Black', 'M'], ['Red', 'Medium Tall']])), null);
  // Two spellings of one label.
  assert.equal(chosen('Harbor Tee Black M', shop({ Color: ['Black', 'black'], Size: ['M'] }, [['Black', 'M'], ['black', 'M']])), null);
});

test('an option the buyer did not name is never filled in', () => {
  const row = shop({ Color: ['Black'], Size: ['L'], Fit: ['Youth'] }, [['Black', 'L', 'Youth']]);
  assert.equal(chosen('Harbor Tee Black L', row), null);
  assert.equal(chosen('Harbor Tee Black L Youth', row), '9000');
});

test('a list that does not fit its rows is ignored', () => {
  const query = 'Harbor Tee Black M';
  const base = () => shop({ Color: ['Black', 'Red'], Size: ['S', 'M'] }, [['Black', 'S'], ['Black', 'M'], ['Red', 'S'], ['Red', 'M']]);
  assert.equal(decide(query, base()), 'named');
  const today = decide(query, without(base()));
  for (const [name, change] of Object.entries({
    'all_values_seen missing': r => { delete r.listed_options.all_values_seen; },
    'all_values_seen as text': r => { r.listed_options.all_values_seen = 'true'; },
    'a row the list does not know': r => r.variants.push({ variant_id: '9009' }),
    'a listed row that was not served': r => r.variants.pop(),
    'one id twice': r => { r.variants[0].variant_id = '9001'; },
    'an inherited id': r => { r.variants[0].variant_id = 'constructor'; },
    'a value the option does not list': r => { r.listed_options.variants['9000'] = ['Blue', 'S']; },
    'values in another order': r => { r.listed_options.variants['9001'] = ['M', 'Black']; },
    'too few values': r => { r.listed_options.variants['9001'] = ['Black']; },
    'an option without a name': r => { r.listed_options.options[1].name = ' '; },
    'an option with a placeholder name': r => { r.listed_options.options[1].name = 'Option 2'; },
    'one name twice': r => { r.listed_options.options[1].name = 'colour'; },
    'markup in a value': r => { r.listed_options.options[1].values.push('<b>'); },
    'values that are not a list': r => { r.listed_options.options[1].values = 'M'; },
    'four options': r => { r.listed_options.options.push({ name: 'A', values: ['a'] }, { name: 'B', values: ['b'] }); },
    'no options': r => { r.listed_options.options = []; },
    'not an object': r => { r.listed_options = 'Black M'; },
    'the row says another color': r => { r.variants[1].selected_options = [{ name: 'Color', value: 'Red' }]; r.variants[1].options = undefined; },
    'known missing siblings': r => { r.variants_incomplete = true; },
    'mixed reads': r => { r.coherent = false; },
  })) {
    const row = base();
    change(row);
    assert.equal(evidence.listedChoice(query, row), null, name);
    if (!['the row says another color', 'known missing siblings', 'mixed reads', 'one id twice'].includes(name)) {
      assert.equal(decide(query, row), today, name);
    }
    assert.notEqual(decide(query, row), 'named', name);
  }
});

test('a named option that cannot be bought keeps the product without the exact claim', () => {
  const query = 'Harbor Tee Black M';
  for (const change of [
    r => { r.offers.find(o => o.variant_id === '41000000000002').availability.in_stock = false; },
    r => { r.variants[1].availability = 'sold_out'; },
    r => { r.variants[1].available = false; },
  ]) {
    const row = served('every_combination');
    change(row);
    assert.equal(decide(query, row), 'parent');
  }
  assert.equal(decide(query, { ...served('every_combination'), in_stock: false }), 'other');
});

test('a deposit or a plan is not an option to buy', () => {
  for (const axes of [{ Deposit: ['Black', 'Red'] }, { Color: ['Black', 'Refundable deposit'] }]) {
    assert.equal(chosen('Harbor Tee Black', shop(axes, Object.values(axes)[0].map(v => [v]))), null);
  }
});

test('a long list is checked in bounded work or not at all', () => {
  const many = n => Array.from({ length: n }, (_, i) => 'v' + String(i).padStart(3, '0'));
  const build = (a, b, c) => shop({ A: many(a), B: many(b).map(x => 'b' + x), C: many(c).map(x => 'c' + x) }, [['v001', 'bv001', 'cv001']]);
  assert.equal(chosen('Harbor Tee v001 bv001 cv001', build(10, 10, 10)), '9000');
  assert.equal(chosen('Harbor Tee v001 bv001 cv001', build(10, 10, 11)), null);
});

// Independent of the comparator: spell every combination out and count how many
// could be what the buyer wrote. Hidden rows are removed at random.
test('whichever rows are hidden, a named option is the only one the words can mean', () => {
  const sizes = { s: 'small', m: 'medium', l: 'large' };
  const spell = values => {
    const words = values.map(v => { const w = v.toLowerCase(); return [w, sizes[w]].filter(Boolean); });
    const orders = list => list.length < 2 ? [list] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map(r => [x, ...r]));
    return new Set(orders(words).flatMap(order => order.reduce((all, forms) => all.flatMap(a => forms.map(f => (a + ' ' + f).trim())), [''])));
  };
  let seed = 7, named = 0, refused = 0;
  const random = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };
  const pools = { Color: ['Red', 'Rose', 'Red Rose', 'Black', 'Rose Gold', 'Gold'], Size: ['S', 'M', 'L', 'Rose M'], Finish: ['Gold', 'Matte', 'Matte Gold'] };
  for (let round = 0; round < 400; round++) {
    const names = Object.keys(pools).slice(0, 2 + random(2));
    const axes = Object.fromEntries(names.map(n => [n, pools[n].filter(() => random(2)).slice(0, 4)]));
    if (Object.values(axes).some(v => !v.length)) continue;
    const every = names.reduce((rows, n) => rows.flatMap(r => axes[n].map(v => [...r, v])), [[]]);
    const sold = every.filter(() => random(3));
    if (!sold.length) continue;
    const row = shop(axes, sold);
    for (const values of every) {
      const text = [...spell(values)][random(spell(values).size)];
      const meanings = every.filter(v => spell(v).has(text));
      const id = chosen('Harbor Tee ' + text, row);
      if (id === null) { refused++; continue; }
      named++;
      assert.equal(meanings.length, 1, text + ' in ' + JSON.stringify(axes));
      assert.deepEqual(row.listed_options.variants[id], meanings[0], text);
    }
  }
  assert.ok(named > 500 && refused > 100, JSON.stringify({ named, refused }));
});

test('kept rows show the shop\'s own option names and claim nothing about the rest', () => {
  const row = served('over_the_display_cap');
  const projected = { variants: row.variants.slice(0, 8).map(v => ({ variant_id: v.variant_id })) };
  retainListedOptions(row, projected);
  assert.equal(projected.variants.length, 8);
  assert.deepEqual(projected.variants[1].selected_options, [{ name: 'Color', value: 'Shade 01' }, { name: 'Size', value: 'M' }]);
  assert.deepEqual(Object.keys(projected), ['variants']);
  assert.equal(evidence.coverage({ ...projected, product_id: 'tee' }, { native: true }), 'unknown');
  for (const own of [{ options: { Size: 'M' } }, { selected_options: [] }]) {
    const kept = { variants: [{ variant_id: row.variants[0].variant_id, ...own }] };
    retainListedOptions(row, kept);
    assert.deepEqual(kept.variants[0], { variant_id: row.variants[0].variant_id, ...own });
  }
  const twice = shop({ Color: ['Black'], Colour: ['Red'] }, [['Black', 'Red']]);
  const bare = { variants: [{ variant_id: '9000' }] };
  retainListedOptions(twice, bare);
  assert.deepEqual(bare.variants, [{ variant_id: '9000' }]);
  for (const value of ['see https://store.example', 'a@b.example']) {
    const unsafe = shop({ Color: [value] }, [[value]]);
    const out = { variants: [{ variant_id: '9000' }] };
    retainListedOptions(unsafe, out);
    assert.deepEqual(out.variants, [{ variant_id: '9000' }]);
  }
});

test('only the named variant and its own single offer move onto a capped card', () => {
  const row = served('over_the_display_cap');
  const query = 'Harbor Tee Shade 13 M', named = '41000000000026';
  const ids = list => list.map(x => x.variant_id);
  const out = cappedVariants(query, row, 8, 3);
  assert.deepEqual(ids(out.variants), [...ids(row.variants.slice(0, 7)), named]);
  assert.deepEqual(ids(out.offers), [...ids(row.offers.slice(0, 2)), named]);
  assert.equal(out.variants[7], row.variants[25]);
  // A cap of one keeps the default.
  assert.deepEqual(ids(cappedVariants(query, row, 1, 1).variants), ids(row.variants.slice(0, 1)));
  // Within the caps, nothing moves.
  assert.deepEqual(cappedVariants(query, row, 30, 30), { variants: row.variants, offers: row.offers });
  // Two offers for it: neither is known to be the one, so the offers stay as they were.
  const twice = { ...row, offers: [...row.offers, { ...row.offers[25] }] };
  assert.deepEqual(ids(cappedVariants(query, twice, 8, 3).offers), ids(row.offers.slice(0, 3)));
  for (const q of ['Harbor Tee Shade 13', 'Harbor Tee Shade 13 XL', 'Other Tee Shade 13 M', '']) {
    assert.deepEqual(ids(cappedVariants(q, row, 8, 3).variants), ids(row.variants.slice(0, 8)), q);
  }
  assert.deepEqual(ids(cappedVariants(query, without(served('over_the_display_cap')), 8, 3).variants),
    ids(row.variants.slice(0, 8)));
});

test('a missing row or a list keyed by no row names nothing, and throws nowhere', () => {
  const query = 'Harbor Tee Shade 13 M';
  // Each keeps one list entry per row, so only the row check can catch it.
  const rekey = (row, key) => {
    const listed = row.listed_options.variants, id = row.variants[3].variant_id;
    listed[key] = listed[id];
    delete listed[id];
  };
  const broken = [
    row => { rekey(row, 'undefined'); row.variants[3] = null; },
    row => { rekey(row, 'null'); row.variants[3] = null; },
    row => { rekey(row, 'undefined'); delete row.variants[3].variant_id; },
    row => { rekey(row, ''); row.variants[3] = { variant_id: '' }; },
    row => { rekey(row, '[object Object]'); row.variants[3] = { variant_id: {} }; },
    row => { rekey(row, 'v'); row.variants[3] = 'v'; },
    row => { rekey(row, 'constructor'); row.variants[3] = { variant_id: 'constructor' }; delete row.listed_options.variants.constructor; },
  ];
  for (const [i, damage] of broken.entries()) {
    const row = served('over_the_display_cap');
    damage(row);
    assert.equal(evidence.listedOptions(row), null, i);
    assert.equal(evidence.listedChoice(query, row), null, i);
    assert.equal(evidence.namedOption(query, row), null, i);
    assert.notEqual(decide(query, row), 'named', i);
    const projected = { variants: row.variants.slice(0, 8) };
    retainListedOptions(row, projected);
    assert.deepEqual(projected.variants, row.variants.slice(0, 8), i);
    assert.deepEqual(cappedVariants(query, row, 8, 3).variants, row.variants.slice(0, 8), i);
  }
  // A numeric id is read as the list's key.
  const numeric = served('over_the_display_cap');
  numeric.variants.forEach(v => { v.variant_id = Number(v.variant_id); });
  numeric.offers.forEach(o => { o.variant_id = Number(o.variant_id); });
  assert.equal(evidence.listedChoice(query, numeric)?.variant_id, 41000000000026);
});
