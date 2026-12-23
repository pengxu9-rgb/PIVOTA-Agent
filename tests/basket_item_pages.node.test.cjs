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
