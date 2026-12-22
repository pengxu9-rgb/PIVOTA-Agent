'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const discovery = require('../src/services/catalogDiscovery');
const { evidenceDecision, comparePage, sampleRate, createCatalogMatchComparison } = require('../src/services/catalogMatchComparison');

const contract = JSON.parse(fs.readFileSync(path.join(__dirname, '../mcp-server/test/fixtures/matching-v2.json'), 'utf8'));
const row = (title, options, extra = {}) => ({ title, brand: 'Frostvale', product_id: 'p1', snapshot_id: 'r', variant_count: 1,
  source: 'external_seed', variants: [{ id: 'v1', snapshot_id: 'r', selected_options: options.map(([name, value]) => ({ name, value })) }], ...extra });
const search = { query: 'Lipstick #02 Fig', market: 'US' };
const good = () => row('Lipstick #02 Fig', [['Shade', '#02 Fig']]);
const wrong = () => row('Lipstick #02 Fig', [['Shade', '#03 Fig']]);

const read = (rows, over = {}) => () => ({ query: search.query, search, rows, action: 'kept', ...over });

function setup(sample, options = {}) {
  const lines = [], pending = [];
  const observe = createCatalogMatchComparison({ env: { CATALOG_MATCH_COMPARISON_SAMPLE: sample }, random: () => 0,
    defer: fn => pending.push(fn), log: { info: o => lines.push(o), warn: o => lines.push(o) }, ...options });
  return { observe, lines, pending, run: () => { while (pending.length) pending.shift()(); } };
}

test('both decisions agree on every contract case, with and without complete evidence', () => {
  for (const full of [false, true]) for (const { id, query, input } of contract) {
    const tag = full ? { snapshot_id: 'r' } : {};
    const product = { title: input.title, brand: 'Example', model: input.model, product_id: 'p', ...tag,
      ...(input.axes ? { options: input.axes.map(name => ({ name })) } : {}),
      ...(full ? { variants_page_info: { has_previous_page: false, has_next_page: false } } : {}),
      variants: Object.entries(input.rows).map(([vid, { label, ...values }]) => ({ id: vid, ...tag,
        title: label ?? Object.values(values).join(' / '),
        selected_options: Object.entries(values).map(([name, value]) => ({ name, value })) })) };
    assert.equal(evidenceDecision(query, product), discovery.catalogDecision(query, product), id + ' full=' + full);
  }
});

test('names that contain a code, amount or size are compared by structure', () => {
  for (const [title, options, wanted] of [
    ['Lipstick #02 Fig', [['Shade', '#02 Fig']], 'named'], ['Lipstick #02 Fig', [['Shade', '#03 Fig']], 'parent'],
    ['Lipstick #02 Fig', [['Number', '03'], ['Color', 'Fig']], 'other'], ['Lipstick #02 Fig', [['Shade', '#02 Plum']], 'parent'],
    ['Coffee Beans 30 ml', [['Size', '30ml']], 'named'], ['Coffee Beans 30 ml', [['Size', '50ml']], 'other'],
    ['Trail Shoes #07 US 9.5', [['Shoe Size', 'US 9.5']], 'named'], ['Trail Shoes #07 US 9.5', [['Shoe Size', 'US 10']], 'other'],
    ['Garment Large', [['Size', 'L']], 'named'], ['Garment Large', [['Size', 'X-Large']], 'other'],
    ['Garment XXL', [['Size', 'Extra Extra Large']], 'named'], ['Lipstick Soft Matte', [['Finish', 'Velvet Matte']], 'parent'],
  ]) assert.equal(evidenceDecision(title, row(title, options)), wanted, title + JSON.stringify(options));
  assert.equal(evidenceDecision('Lipstick #02 Fig', { ...good(), in_stock: false }), 'other');
  assert.equal(evidenceDecision('Nail File', good()), 'other');
});

test('the shop\'s own option list counts as evidence on both sides', () => {
  const tee = { title: 'Tee', brand: 'Harbor', product_id: 'p1', variant_count: 30, variants: [
    { variant_id: '1', title: 'Black / M' }, { variant_id: '2', title: 'White / M' }],
    listed_options: { v: 2, all_values_seen: true, options: [{ name: 'Color', values: ['Black', 'White'] }, { name: 'Size', values: ['S', 'M'] }],
      variants: { 1: ['Black', 'M'], 2: ['White', 'M'] } } };
  const { listed_options, ...plain } = tee, sold = { ...tee, variants: [{ ...tee.variants[0], available: false }, tee.variants[1]] };
  for (const [product, wanted] of [[tee, 'named'], [plain, 'parent'], [sold, 'parent']]) {
    assert.equal(discovery.catalogDecision('Harbor Tee Black M', product), wanted);
    assert.equal(evidenceDecision('Harbor Tee Black M', product), wanted);
  }
});

test('the current side is the whole decision, not the old rank alone', () => {
  // The rank alone would name this listing. The decision does not.
  const partial = row('Lipstick #02 Fig', [['Shade', '#02 Fig'], ['Finish', 'Matte']], { variant_count: 4 });
  const query = 'Lipstick #02 Fig Matte';
  assert.equal(discovery.exactProductRank(query, partial), 3);
  assert.equal(discovery.catalogDecision(query, partial), 'parent');
  assert.deepEqual(comparePage(query, [partial]).totals, { parent_parent: 1 });
  // What the policy recorded wins over deciding again.
  assert.deepEqual(comparePage(query, [partial], new Map([[partial, 'other']])).totals, { other_parent: 1 });
});

test('nothing runs or is read unless an exact sample rate is set', () => {
  for (const [value, rate] of [[undefined, 0], ['', 0], ['0', 0], ['on', 0], ['1.5', 0], ['-1', 0], [' 1', 0], ['1000001', 0], ['1', 1], ['20', 20]]) {
    assert.equal(sampleRate({ CATALOG_MATCH_COMPARISON_SAMPLE: value }), rate, String(value));
    const s = setup(value);
    let reads = 0;
    s.observe(() => { reads++; return read([good()])(); });
    assert.equal(s.pending.length, rate ? 1 : 0);
    assert.equal(reads, rate ? 1 : 0);
  }
  const s = setup('20', { random: () => 0.05 });
  s.observe(() => assert.fail('read'));
  assert.equal(s.pending.length, 0);
});

test('runs later, one page at a time and one row per turn, on a first page only, and leaves the rows alone', () => {
  const s = setup('1'), rows = [good(), wrong()], before = structuredClone(rows);
  assert.equal(s.observe(read(rows)), undefined);
  assert.equal(s.lines.length, 0);
  s.observe(read(rows));
  assert.equal(s.pending.length, 1);
  s.pending.shift()();
  assert.equal(s.lines.length, 0);
  assert.equal(s.pending.length, 1);
  s.run();
  assert.deepEqual(rows, before);
  assert.equal(s.lines.length, 1);
  assert.equal(s.lines[0].action, 'kept');
  for (const over of [{ search: { ...search, page: 2 } }, { search: { ...search, cursor: 'x' } }, { search: undefined }, { rows: [] },
    { rows: null }, { query: ' ' }, { query: 'x'.repeat(201) }]) {
    s.observe(read(rows, over));
    assert.equal(s.pending.length, 0, JSON.stringify(over));
  }
  s.observe(() => null);
  assert.equal(s.pending.length, 0);
  s.observe(read(rows));
  assert.equal(s.pending.length, 1);
});

test('the logged current side is the decision the policy recorded, when it made one', () => {
  const s = setup('1'), item = good();
  for (const [decisions, total] of [[new Map([[item, 'other']]), 'other_named'], [new Map(), 'named_named'], [undefined, 'named_named']]) {
    s.observe(read([item], { decisions }));
    s.run();
    assert.deepEqual(s.lines.at(-1).totals, { [total]: 1 });
  }
});

test('a later change to the page cannot change what is compared', () => {
  const s = setup('1'), item = good();
  s.observe(read([item], { decisions: new Map([[item, 'named']]) }));
  item.title = 'Nail File';
  item.variants = [];
  s.run();
  assert.deepEqual(s.lines[0].totals, { named_named: 1 });
});

test('the default timer waits well past a typical answer', async () => {
  const lines = [], timers = [], real = global.setTimeout;
  let released = 0;
  // Neither this wait nor a comparison may keep a stopping server alive.
  global.setTimeout = (fn, ms) => { timers.push(ms); real(fn, 0); return { unref() { released++; } }; };
  try {
    createCatalogMatchComparison({ env: { CATALOG_MATCH_COMPARISON_SAMPLE: '1' }, log: { info: o => lines.push(o), warn() {} } })(read([good()]));
  } finally { global.setTimeout = real; }
  assert.deepEqual([timers, released], [[2000], 1]);
  while (!lines.length) await new Promise(done => real(done, 1));
  assert.equal(lines[0].compared, 1);
});

test('a named option that an offer says is sold out is not named, whichever way it was found', () => {
  const offers = in_stock => [{ variant_id: 'other', availability: { in_stock: false } }, { variant_id: 'v1', availability: { in_stock } }];
  const query = 'Frostvale Lipstick Fig', plain = { ...row('Lipstick', [['Shade', 'Fig']]), variants_page_info: { has_previous_page: false, has_next_page: false } };
  const listed = { ...plain, variants_page_info: undefined, variant_count: 9,
    listed_options: { v: 2, all_values_seen: true, options: [{ name: 'Shade', values: ['Fig', 'Plum'] }], variants: { v1: ['Fig'] } } };
  for (const product of [plain, listed]) for (const [in_stock, wanted] of [[true, 'named'], [undefined, 'named'], [false, 'parent']]) {
    const item = { ...product, offers: offers(in_stock) };
    assert.equal(evidenceDecision(query, item), wanted, String(in_stock));
    assert.equal(discovery.catalogDecision(query, item), wanted, String(in_stock));
  }
});

test('at most 20 rows are compared, and the rest are counted as skipped', () => {
  const rows = Array.from({ length: 25 }, good), s = setup('1');
  s.observe(read(rows));
  s.run();
  for (const page of [s.lines[0], comparePage(search.query, rows)]) {
    assert.equal(page.compared, 20);
    assert.equal(page.skipped, 5);
    assert.equal(page.totals.named_named, 20);
    assert.equal(page.stop_changes, false);
  }
});

test('oversized rows and a used-up time budget are skipped, and leave the stop question open', () => {
  const variants = n => Array.from({ length: n }, (_, i) => ({ id: 'v' + i, title: 'Fig ' + i }));
  const { variants: _, ...base } = good();
  for (const big of [{ ...base, variants: variants(101) }, { ...base, variants: [{ id: 'v', title: ' '.repeat(301) + '/ x' }] },
    { ...base, variants: [{ id: 'v', selected_options: [{ name: 'Color', value: 'x'.repeat(301) }] }] },
    { ...base, title: 'x'.repeat(301), variants: [] }, { ...base, variants: variants(100).map(v => ({ ...v, title: 'x'.repeat(250) })) }]) {
    const page = comparePage(search.query, [big, wrong()]);
    assert.deepEqual([page.compared, page.skipped, page.stop_changes], [1, 1, null]);
  }
  assert.equal(comparePage(search.query, [{ ...base, variants: variants(100) }]).compared, 1);
  // Shapes no shop sends, which would each take a tenth of a second or more.
  const listed = entries => ({ v: 2, all_values_seen: true, options: [{ name: 'Shade', values: ['#02 Fig'] }],
    variants: Object.fromEntries(Array.from({ length: entries }, (_, i) => ['v' + i, ['#02 Fig']])) });
  const list = ['Lipstick'], many = Array(20001).fill('');
  for (const [name, odd] of Object.entries({
    entries: { listed_options: listed(101) }, title: { title: list }, canonical_title: { canonical_title: list }, name: { name: list }, brand: { brand: list },
    vendor: { vendor: list }, model: { model: list }, source: { source: list }, platform: { platform: list }, options: { options: many }, offers: { offers: many }, bare: { offers: many, variants: [] },
    label: { variants: [{ id: 'v', title: list }] }, id: { variants: [{ id: list, title: 'Fig' }] }, variant_id: { variants: [{ variant_id: list, title: 'Fig' }] },
    role: { variants: [{ id: 'v', selected_options: [{ name: list, value: 'Fig' }] }] }, value: { variants: [{ id: 'v', selected_options: [{ name: 'Shade', value: list }] }] },
    empties: { variants: [{ id: 'v', selected_options: many.map(value => ({ name: '', value })) }] },
    values: { listed_options: { ...listed(1), options: [{ name: 'Shade', values: many }] } }, listedName: { listed_options: { ...listed(1), options: [{ name: list, values: ['Fig'] }] } },
  })) {
    const page = comparePage(search.query, [{ ...base, variants: good().variants, ...odd }]);
    assert.deepEqual([page.compared, page.skipped], [0, 1], name);
  }
  assert.equal(comparePage(search.query, [{ ...good(), listed_options: listed(100), offers: Array(100).fill({}), brand: { name: 'Frostvale' } }]).compared, 1);
  let clock = 0;
  const s = setup('1', { now: () => (clock += 30) });
  s.observe(read(Array.from({ length: 10 }, good)));
  s.run();
  assert.deepEqual([s.lines[0].compared, s.lines[0].skipped, s.lines[0].elapsed_ms, s.lines[0].slowest_row_ms], [4, 6, 120, 30]);
});

test('the log carries counts by source and no query, title, identifier or free text', () => {
  const s = setup('1');
  s.observe(read([good(), wrong(), { ...good(), source: 'secret-store.example', platform: 'shopify' }, { ...good(), source: 'Private Shop' }],
    { search: { ...search, market: 'us secret' } }));
  s.run();
  const [line] = s.lines;
  assert.equal(line.compared, 4);
  assert.deepEqual(Object.keys(line.sources).sort(), ['external_seed', 'other', 'shopify']);
  assert.equal(line.sources.external_seed.rows, 2);
  assert.equal(line.market, 'unstated');
  assert.equal(Object.values(line.totals).reduce((a, b) => a + b, 0), 4);
  assert.doesNotMatch(JSON.stringify(line), /Lipstick|Fig|Frostvale|secret|Private|p1|v1/i);
});

test('a page whose stop decision changes is counted separately from row disagreements', () => {
  // The old ranker names a measured pack as related only. Evidence cannot tell it from the product.
  const page = comparePage('Dish Soap', [row('Dish Soap', [['Pack', '2-Pack']])]);
  assert.equal(page.disagreed, 1);
  assert.equal(page.stop_changes, true);
  assert.equal(comparePage(search.query, [wrong()]).stop_changes, false);
});

test('a failure cannot reach the search and does not block the next one', () => {
  const s = setup('1'), nasty = { get title() { throw new TypeError('Lipstick #02 Fig'); } };
  for (const broken of [read([nasty]), () => { throw new TypeError('Lipstick #02 Fig'); },
    read([{ ...good(), variants: [{ get title() { throw new TypeError('Lipstick #02 Fig'); } }] }])]) {
    s.observe(broken);
    s.run();
    assert.equal(s.lines.at(-1).error, 'TypeError');
  }
  assert.equal(s.lines.length, 3);
  assert.doesNotMatch(JSON.stringify(s.lines), /Lipstick/);
  s.observe(read([good()]));
  s.run();
  assert.equal(s.lines[3].compared, 1);
});

test('a logger that always throws stays contained', () => {
  let calls = 0;
  const boom = () => { calls++; throw new Error('log down'); };
  const s = setup('1', { log: { info: boom, warn: boom } });
  for (const input of [read([good()]), () => { throw null; }, read([good()])]) assert.doesNotThrow(() => { s.observe(input); s.run(); });
  assert.equal(calls, 3);
});
