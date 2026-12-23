'use strict';

// What the basket and item pages show the buyer (src/basket/assets/basket.js, src/selection/assets/select.js), run in
// a vm over a minimal fake DOM made from the served page's own ids. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const request = require('supertest');

const { createBasketRouter } = require('../src/basket/router');
const { createSelectionRouter } = require('../src/selection/router');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
const ORIGIN = 'https://buyer.example';
const ENV = {
  AGENT_PRODUCT_SELECTION_ENABLED: '1', AGENT_SELECTION_LINK_SECRET: 'selection-link-secret-for-tests-0123456789',
  AGENPAS_ENABLED: '1', AGENPAS_PUBLIC_BASE_URL: ORIGIN, AGENPAS_LINK_SECRET: 'a-different-agenpas-secret-0123456789',
  AGENPAS_INTERNAL_SELECTION_KEY: 'k'.repeat(40), AGENT_PRODUCT_BASKET_ENABLED: '1',
};
const PAGES = {
  basket: { create: createBasketRouter, path: `/agenpaz/b/bsk_${'c'.repeat(24)}`, script: read('basket/assets/basket.js'), hash: '#b=v1.cGF5.bWFj' },
  item: { create: createSelectionRouter, path: `/agenpaz/s/sel_${'c'.repeat(24)}`, script: read('selection/assets/select.js'), hash: '#s=v1.cGF5.bWFj' },
};
async function html(kind) {
  const app = express();
  app.use(PAGES[kind].create({ backend: {}, env: ENV, mintCheckoutLink: () => null }));
  const page = await request(app).get(PAGES[kind].path).set('Host', 'buyer.example');
  assert.equal(page.status, 200);
  return page.text;
}

class El {
  constructor(tag = 'div', hidden = false) {
    Object.assign(this, { tag, children: [], dataset: {}, hidden, text: '', className: '', listeners: {}, attributes: {}, isConnected: true });
    this.classList = { add: (c) => { this.className += ' ' + c; }, remove() {}, toggle() {} };
  }
  get parentElement() { return (this.parent = this.parent || new El()); }
  set textContent(v) { this.text = String(v); this.children = []; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  add(node) { this.children.push(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(k, v) { this.attributes[k] = v; }
  removeAttribute() {}
  toggleAttribute() {}
  addEventListener(kind, fn) { this.listeners[kind] = fn; }
  querySelector(q) { return (this.found = this.found || {})[q] || (this.found[q] = new El()); }
  closest() { return new El(); }
  focus() {}
  /** Every element under this one with the class, in order. */
  all(cls) { return this.children.flatMap((c) => [...(c.className.split(' ').includes(cls) ? [c] : []), ...c.all(cls)]); }
}

/** The page as served, its script run, its first call answered with `views[0]`, the next with `views[1]`... */
async function opened(kind, ...views) {
  const page = PAGES[kind];
  const text = await html(kind);
  // Only the ids the served page has: a script that reaches for an element the page lost throws here, as in a browser.
  const byId = new Map([...text.matchAll(/<(\w+)([^>]*?)\sid="([^"]+)"([^>]*)>/g)].map((m) => [m[3], new El(m[1], /\shidden\b/.test(m[2] + m[4]))]));
  const sent = [];
  const location = { origin: ORIGIN, pathname: page.path, search: '', hash: page.hash, assign() {} };
  const document = {
    readyState: 'complete', getElementById: (id) => byId.get(id) || null, querySelector: () => new El(), createElement: (t) => new El(t),
    createDocumentFragment: () => new El(), activeElement: null, body: new El(), addEventListener() {},
  };
  const window = { location, addEventListener() {}, sessionStorage: null };
  const errors = [];
  vm.runInNewContext(page.script, {
    window, document, location, history: { replaceState() {} }, AbortSignal, URL, URLSearchParams, Intl, Option: El, atob, navigator: {},
    setTimeout: () => 0, clearTimeout() {}, console,
    fetch: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => views[Math.min(sent.length, views.length) - 1] };
    },
  });
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((done) => setImmediate(done)); };
  await settle();
  assert.deepEqual(errors, []);
  assert.equal(byId.get('loading').hidden, true, 'the page opened');
  return { get: (id) => byId.get(id), sent, settle };
}

const TEE = { model: { axes: [{ name: 'Size', values: ['S', 'M', 'L'] }], rows: ['S', 'M', 'L'].map((v, i) => ({ id: String(101 + i), values: [v] })) } };
const tee = (over = {}) => ({
  line_no: 1, quantity: 1, name: 'Pocket Tee', ...TEE, picks: [null], variant_id: null, option: null,
  choices: [{ id: '101', title: 'S', available: true, listed_minor: 1600 }, { id: '102', title: 'M', available: true, listed_minor: 1800 },
    { id: '103', title: 'L', available: false, listed_minor: 900 }],
  ...over,
});
const basket = (line, over = {}) => ({
  state: 'choose', version: 1, session: 's1', stores: [{ store_no: 1, merchant: 'goods.example', state: 'pending', lines: [line] }], ...over,
});
async function shown(line) {
  const p = await opened('basket', basket(line));
  const row = p.get('stores').all('line')[0];
  return [row.all('price')[0].textContent, (row.all('qty')[0] || { textContent: null }).textContent];
}

test('basket: a price from the start: the chosen option\'s, or the lowest one that can still be chosen', async () => {
  assert.deepEqual(await shown(tee()), ['From $16.00', null], 'a sold-out option never sets the price');
  assert.deepEqual(await shown(tee({ picks: ['M'], variant_id: '102' })), ['$18.00', null]);
  assert.deepEqual(await shown(tee({ quantity: 2 })), ['From $32.00', 'Quantity 2 · from $16.00 each']);
  assert.deepEqual(await shown(tee({ quantity: 2, picks: ['M'], variant_id: '102' })), ['$36.00', 'Quantity 2 · $18.00 each']);
  const flat = tee();
  flat.choices[1].listed_minor = 1600;
  assert.deepEqual(await shown(flat), ['$16.00', null], 'one price for every option: no "From"');
  assert.deepEqual(await shown(tee({ picks: ['S'], variant_id: '101', unit_minor: 1550 })), ['$15.50', null], 'the checked price wins');
});

test('basket: two option groups: the price follows what is already chosen', async () => {
  const rows = [['S', 'Red', 1600], ['S', 'Blue', 1700], ['M', 'Red', 2100], ['M', 'Blue', 2200]];
  const line = tee({
    model: { axes: [{ name: 'Size', values: ['S', 'M'] }, { name: 'Color', values: ['Red', 'Blue'] }], rows: rows.map(([a, b], i) => ({ id: String(i + 1), values: [a, b] })) },
    choices: rows.map(([a, b, n], i) => ({ id: String(i + 1), title: `${a} / ${b}`, available: true, listed_minor: n })), picks: ['M', null],
  });
  assert.deepEqual(await shown(line), ['From $21.00', null]);
});

test('basket: a store whose price is not known in US dollars shows none, never a guess', async () => {
  const unknown = tee({ quantity: 2 });
  unknown.choices.forEach((c) => { delete c.listed_minor; });
  assert.deepEqual(await shown(unknown), ['', 'Quantity 2']);
  const partly = tee();
  delete partly.choices[1].listed_minor;
  assert.deepEqual(await shown(partly), ['', null]);
});

test('basket: "No charge now." is not said on the screen where the buyer approves the charge', async () => {
  const choosing = await opened('basket', basket(tee()));
  assert.equal(choosing.get('trust').hidden, false);
  const ready = basket(tee({ picks: ['S'], variant_id: '101', unit_minor: 1600 }), { state: 'approve', total_limit_minor: 2840, currency: 'USD' });
  const p = await opened('basket', ready, basket(tee(), { version: 2 }));
  assert.deepEqual([p.get('primary').textContent, p.get('amount').textContent, p.get('trust').hidden], ['Confirm with passkey', '$28.40', true]);
  p.get('change').listeners.click();
  await p.settle();
  assert.deepEqual([p.sent[1].action, p.get('trust').hidden], ['edit', false], 'back to choosing: said again');
});

test('item page: the range from the start, then the chosen option\'s price', async () => {
  const item = (over) => ({ state: 'choose_variant', version: 1, session: 's1', name: 'Pocket Tee', merchant: 'goods.example', photos: false, suggested: null, ...TEE, picks: null, choices: tee().choices, ...over });
  assert.equal((await opened('item', item())).get('meta').textContent, '$16.00 – $18.00Qty 1');
  assert.equal((await opened('item', item({ picks: ['M'] }))).get('meta').textContent, '$18.00Qty 1');
});

// ---- the item page's option prices ------------------------------------------------------------------------------------
/** The item page's view for these groups and rows of [values, price in cents, in stock]. */
const itemView = (axes, rows, over = {}) => ({
  state: 'choose_variant', version: 1, session: 's1', name: 'Face Oil', merchant: 'goods.example', photos: false, suggested: null, picks: null,
  model: { axes: axes.map(([name, values]) => ({ name, values })), rows: rows.map(([values], i) => ({ id: String(i + 1), values })) },
  choices: rows.map(([values, listed_minor, available = true], i) => ({ id: String(i + 1), title: values.join(' / '), available, listed_minor })),
  ...over,
});
/** What each group's buttons say under their name, in order, and how wide the group's buttons are. */
const notes = (p) => p.get('groups').children[0].children.map((field) => field.all('grid')[0].children.map((b) => {
  const small = b.children.find((c) => c.tag === 'small');
  assert.equal(b.attributes['aria-describedby'], small && small.id, 'read out with its button');
  return small ? small.textContent : '';
}));
const gridOf = (p, i = 0) => p.get('groups').children[0].children[i].all('grid')[0].className;
const COLORS = ['Color', ['Red', 'Blue', 'Green']];

test('item page: options that differ in price each say theirs; a sold-out one says so', async () => {
  const kinds = [['Set', ['Oil only', 'Oil and cream', 'Oil, cream and mask']]];
  const rows = [[['Oil only'], 1600], [['Oil and cream'], 2850], [['Oil, cream and mask'], 900, false]];
  const p = await opened('item', itemView(kinds, rows));
  assert.deepEqual(notes(p), [['$16.00', '$28.50', 'Sold out']]);
  assert.equal(p.get('meta').textContent, '$16.00 – $28.50Qty 1', 'the range on top stays');
});

test('item page: one price for all, or one price unknown: no option says a price', async () => {
  const rows = (blue) => [[['Red'], 1600], [['Blue'], blue], [['Green'], 1600]];
  assert.deepEqual(notes(await opened('item', itemView([COLORS], rows(1600)))), [['', '', '']]);
  for (const unknown of [undefined, null, 0, 16.5]) {
    assert.deepEqual(notes(await opened('item', itemView([COLORS], rows(unknown)))), [['', '', '']], String(unknown));
  }
});

test('item page: a sold-out size never gives one color alone a price', async () => {
  const sizes = [['Small', 1600], ['Extra large', 2000]];
  const rows = COLORS[1].flatMap((c) => sizes.map(([s, n]) => [[c, s], n, !(c === 'Blue' && s === 'Extra large')]));
  const axes = [COLORS, ['Size', sizes.map(([s]) => s)]];
  assert.deepEqual(notes(await opened('item', itemView(axes, rows))), [['', '', ''], ['$16.00', '$20.00']]);
  // Blue chosen: one size is left, so there is nothing to compare.
  assert.deepEqual(notes(await opened('item', itemView(axes, rows, { picks: ['Blue', null] })))[1], ['', 'Sold out']);
  assert.deepEqual(notes(await opened('item', itemView(axes, rows, { picks: ['Red', null] })))[1], ['$16.00', '$20.00']);
});

test('item page: an option with several prices in stock stops the group; a sold-out one under it does not', async () => {
  const axes = [['Color', ['Red', 'Blue']], ['Size', ['Small', 'Extra large']]];
  const rows = (dear) => [[['Red', 'Small'], 1600], [['Red', 'Extra large'], 2000, dear], [['Blue', 'Small'], 1800], [['Blue', 'Extra large'], 2400, dear]];
  assert.deepEqual(notes(await opened('item', itemView(axes, rows(true))))[0], ['', ''], 'each color has two prices');
  assert.deepEqual(notes(await opened('item', itemView(axes, rows(false))))[0], ['$16.00', '$18.00'], 'one is left of each');
  // The size chosen first: the colors stay as they are, like their "Sold out" does. The first group can always be changed.
  assert.deepEqual(notes(await opened('item', itemView(axes, rows(true), { picks: [null, 'Extra large'] })))[0], ['', '']);
});

test('item page: short sizes that differ in price say it on buttons with room for it, the others stay narrow', async () => {
  const sizes = [['Size', ['30ml', '50ml']]];
  const differ = await opened('item', itemView(sizes, [[['30ml'], 1600], [['50ml'], 2400]]));
  assert.deepEqual([notes(differ), gridOf(differ)], [[['$16.00', '$24.00']], 'grid size priced']);
  const same = await opened('item', itemView(sizes, [[['30ml'], 1600], [['50ml'], 1600]]));
  assert.deepEqual([notes(same), gridOf(same)], [[['', '']], 'grid size']);
});

test('item page: a long list says the prices in its menu, by the same rule', async () => {
  const names = Array.from({ length: 13 }, (_, i) => `Shade ${i + 1}`);
  const menu = async (rows) => (await opened('item', itemView([['Shade', names]], rows))).get('groups').children[0].children[0].children[1].children.map((o) => o.tag);
  const differ = await menu(names.map((n, i) => [[n], i ? 1600 : 1800, i !== 2]));
  assert.deepEqual(differ.slice(0, 4), ['Choose Shade', 'Shade 1 · $18.00', 'Shade 2 · $16.00', 'Shade 3 · Sold out']);
  const same = await menu(names.map((n, i) => [[n], 1600, i !== 2]));
  assert.deepEqual(same.slice(0, 4), ['Choose Shade', 'Shade 1', 'Shade 2', 'Shade 3 · Sold out']);
});

test('item page: color photos carry no price; the top price follows the choice', async () => {
  const rows = [[['Red'], 1600], [['Blue'], 1800], [['Green'], 2000]];
  const view = itemView([COLORS], rows, { photos: true, product_photo: 'p0' });
  view.choices.forEach((c, i) => { c.photo = 'p' + i; });
  const p = await opened('item', view);
  assert.match(gridOf(p), / visual/);
  assert.deepEqual(notes(p), [['', '', '']]);
});

test('item page: the amount the buyer approves is the locked one, never an option\'s price', async () => {
  const sizes = [['Size', ['30ml', '50ml']]];
  const listed = [[['30ml'], 1600], [['50ml'], 2400]];
  const locked = itemView(sizes, listed, { state: 'verified_offer', picks: ['30ml'], variant_id: '1', option: '30ml', unit_minor: 1550, currency: 'USD', offer_expires_at: 4102444800 });
  const p = await opened('item', locked, { state: 'checkout', url: `${ORIGIN}/agenpaz/p/x` });
  assert.deepEqual([p.get('meta').textContent, p.get('amount').textContent], ['$15.50Qty 1', '$15.50']);
  p.get('approve').onclick();
  await p.settle();
  assert.deepEqual(p.sent[1], { action: 'approve', version: 1, confirmed: true }, 'the page sends no price');
  assert.match(p.get('summaryText').textContent, /\$15\.50$/, 'the line after the approval too');
  // Choosing an option sends its id and no price either: the server reads the store again and locks the amount.
  const q = await opened('item', itemView(sizes, listed));
  q.get('groups').children[0].children[0].all('grid')[0].children[1].onclick();
  await q.settle();
  assert.deepEqual(q.sent[1], { action: 'select', version: 1, variant_id: '2' });
});

test('both pages: the AgenPaz line on top, and nothing to cancel: closing the page is enough', async () => {
  const line = /<header>[\s\S]*?<\/header>/;
  const [basketPage, itemPage] = [await html('basket'), await html('item')];
  assert.match(basketPage.match(line)[0], /agenpaz-lockup-light\.svg" alt="AgenPaz"/);
  assert.equal(basketPage.match(line)[0], itemPage.match(line)[0], 'the same on both');
  for (const [kind, page] of [['basket', basketPage], ['item', itemPage]]) {
    assert.doesNotMatch(page, /cancel/i, kind);
    assert.doesNotMatch(PAGES[kind].script, /confirmCancel|byId\('cancel'\)|\$\('cancel'\)/, kind);
  }
});
