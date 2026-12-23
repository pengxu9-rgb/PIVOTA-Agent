'use strict';

// The product picker's page script (src/selection/assets/select.js) run in a vm over a minimal fake DOM and a scripted
// fetch: what the buyer reads when their approval is refused. The router's answer to a refused approve is the selection
// as it is now (`review_required`) plus `refused.reason` (src/selection/router.js approve). No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'selection', 'assets', 'select.js'), 'utf8');
const SEL = 'sel_0123456789abcdef01234567';

class El {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.hidden = false;
    this.text = '';
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  get parentElement() { return (this.parent = this.parent || new El()); }
  set textContent(v) { this.text = String(v); this.children = []; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  append(...nodes) { this.children.push(...nodes); }
  add(node) { this.children.push(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute() {}
  removeAttribute() {}
  toggleAttribute() {}
  addEventListener() {}
  querySelector() { return null; }
  closest() { return new El(); }
  focus() {}
}

const selection = (over = {}) => ({
  state: 'verified_offer', version: 3, name: 'Cap', merchant: 'store.example', photos: false, variant_id: '101', unit_minor: 1000,
  offer_expires_at: 4102444800, suggested: null, picks: ['Blue'],
  model: { axes: [{ name: 'Color', values: ['Blue', 'Red'] }], rows: [{ id: '101', values: ['Blue'] }, { id: '102', values: ['Red'] }] },
  choices: [{ id: '101', title: 'Blue', available: true, listed_minor: 1000 }, { id: '102', title: 'Red', available: true, listed_minor: 1000 }],
  ...over,
});

async function approveAnswering(answer) {
  const byId = new Map();
  const get = (id) => byId.get(id) || byId.set(id, new El()).get(id);
  const stored = new Map();
  const sent = [];
  const queue = [selection({ session: 'session-1' }), answer];
  const location = { origin: 'https://buyer.example', pathname: `/agenpaz/s/${SEL}`, search: '', hash: '#s=v1.cGF5.bWFj', assign() {} };
  const window = {
    location, addEventListener() {}, history: { state: null, replaceState() { location.hash = ''; } },
    sessionStorage: { setItem: (k, v) => stored.set(k, String(v)), getItem: (k) => stored.get(k) ?? null, removeItem: (k) => stored.delete(k) },
  };
  const document = {
    getElementById: get, querySelector: get, createElement: () => new El(), createDocumentFragment: () => new El(),
    activeElement: null, body: new El(), addEventListener() {},
  };
  vm.runInNewContext(SRC, {
    window, document, location, history: window.history, sessionStorage: window.sessionStorage, AbortSignal, URL, URLSearchParams, Intl,
    Option: El, atob, navigator: {}, setTimeout: () => 0, clearTimeout() {}, console,
    fetch: async (url, init) => {
      sent.push(JSON.parse(init.body));
      const body = queue.shift();
      assert.ok(body, `an unexpected call: ${init.body}`);
      return { ok: true, status: 200, json: async () => body };
    },
  });
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((done) => setImmediate(done)); };
  await settle();
  const button = [...byId].find(([, el]) => el.textContent === 'Continue to checkout');
  assert.ok(button, 'the page shows the verified offer');
  button[1].onclick();
  await settle();
  assert.deepEqual(sent.map((b) => b.action), ['open', 'approve']);
  return get('notice').textContent;
}

const refusedFor = (reason) => selection({ state: 'choose_variant', version: 4, review_required: true, refused: { reason } });

test('a purchase of the item already in progress: the page never asks the buyer to choose again', async () => {
  const words = await approveAnswering(refusedFor('purchase_in_progress'));
  assert.equal(words, 'You may already have an order for this item. Check it in your chat before ordering it again.');
  assert.doesNotMatch(words, /choose|charged/i);
});

const WORDS = {
  store_check_rate_limited: "We can't check this store again just yet. Please try that option again in about 10 minutes.",
  amount_over_limit: 'That option costs more than checkout can take right now. Choose another.',
};
for (const [reason, words] of Object.entries(WORDS)) {
  test(`${reason}: the buyer reads the reason, whichever step was refused and whatever the page still shows`, async () => {
    // A refused approval, then a refused pick with nothing held.
    assert.equal(await approveAnswering(refusedFor(reason)), words);
    assert.equal(await approveAnswering({ ...refusedFor(reason), review_required: false }), words);
    // A refused pick while another option's checked offer is held: the page shows that one, so the words say "that".
    const held = selection({ refused: { variant_id: '102', reason } });
    assert.equal(await approveAnswering(held), words);
    // The held offer has run out meanwhile: the reason still shows.
    assert.equal(await approveAnswering({ ...held, state: 'choose_variant', expired_offer: true }), words);
  });
}

test('an offer that ran out is told as such, unless the buyer just asked about another option', async () => {
  const expired = selection({ state: 'choose_variant', expired_offer: true });
  const words = 'Your offer expired. Recheck it before continuing.';
  assert.equal(await approveAnswering(expired), words);
  // The approval itself was refused because the offer ran out.
  assert.equal(await approveAnswering({ ...expired, refused: { reason: 'quote_expired' } }), words);
  assert.equal(await approveAnswering({ ...expired, refused: { variant_id: '102', reason: 'row_variant_unverified' } }),
    'That option is not available through checkout right now. Choose another.');
});

test('any other refused approval keeps its words', async () => {
  assert.equal(await approveAnswering(refusedFor('row_variant_unverified')), 'Checkout could not open that option. Please choose again.');
});
