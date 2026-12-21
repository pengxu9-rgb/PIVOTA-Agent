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

test('nothing runs unless an exact sample rate is set', () => {
  for (const [value, rate] of [[undefined, 0], ['', 0], ['0', 0], ['on', 0], ['1.5', 0], ['-1', 0], [' 1', 0], ['1000001', 0], ['1', 1], ['20', 20]]) {
    assert.equal(sampleRate({ CATALOG_MATCH_COMPARISON_SAMPLE: value }), rate, String(value));
    const s = setup(value);
    s.observe({ products: [good()] }, search);
    assert.equal(s.pending.length, rate ? 1 : 0);
  }
  const s = setup('20', { random: () => 0.05 });
  s.observe({ products: [good()] }, search);
  assert.equal(s.pending.length, 0);
});

test('runs after the answer, one at a time, on a first page only, and leaves the page alone', () => {
  const s = setup('1'), body = { products: [good(), wrong()] }, before = structuredClone(body);
  assert.equal(s.observe(body, search), undefined);
  assert.equal(s.lines.length, 0);
  s.observe(body, search);
  assert.equal(s.pending.length, 1);
  s.run();
  assert.deepEqual(body, before);
  assert.equal(s.lines.length, 1);
  for (const [b, q] of [[body, { ...search, page: 2 }], [body, { ...search, cursor: 'x' }], [body, {}], [{ products: [] }, search], [null, search]]) {
    s.observe(b, q);
    assert.equal(s.pending.length, 0);
  }
  s.observe(body, search);
  assert.equal(s.pending.length, 1);
});

test('the log carries counts by source and no query, title, identifier or free text', () => {
  const s = setup('1');
  s.observe({ products: [good(), wrong(), { ...good(), source: 'secret-store.example', platform: 'shopify' }, { ...good(), source: 'Private Shop' }] },
    { ...search, market: 'us secret' });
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

test('a comparison failure cannot reach the search and does not block the next one', () => {
  const s = setup('1');
  const bad = { get title() { throw new TypeError('Lipstick #02 Fig'); } };
  s.observe({ products: [bad] }, search);
  s.run();
  assert.equal(s.lines[0].error, 'TypeError');
  assert.doesNotMatch(JSON.stringify(s.lines), /Lipstick/);
  s.observe({ products: [good()] }, search);
  s.run();
  assert.equal(s.lines[1].compared, 1);
});

test('the server compares the finished page once and never reads a decision back', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  assert.equal(src.split('compareCatalogMatches(').length - 1, 1);
  assert.match(src, /const out = literalBeautyEvidence\.copy\(body, finalizeCatalogPage\(body, payload\?\.search\)\);\s*compareCatalogMatches\(out, payload\?\.search\);\s*return out;/);
});
