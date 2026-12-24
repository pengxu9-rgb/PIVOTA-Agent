'use strict';

// The product picker's page script (src/selection/assets/select.js) run in a vm over a minimal fake DOM and a scripted
// fetch: what the buyer reads when their approval is refused, and what the page does with an option named in the chat. The
// router's answer to a refused approve is the selection as it is now (`review_required`) plus `refused.reason`
// (src/selection/router.js approve). No network.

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

/** The page, opened on `answers[0]`; each later call takes the next answer, or `queue.push` more. */
async function openPage(answers) {
  const byId = new Map();
  const get = (id) => byId.get(id) || byId.set(id, new El()).get(id);
  const stored = new Map();
  const sent = [];
  const queue = [{ session: 'session-1', ...answers[0] }, ...answers.slice(1)];
  const listeners = {};
  const location = { origin: 'https://buyer.example', pathname: `/agenpaz/s/${SEL}`, search: '', hash: '#s=v1.cGF5.bWFj', assign() {} };
  const window = {
    location, addEventListener() {}, history: { state: null, replaceState() { location.hash = ''; } },
    sessionStorage: { setItem: (k, v) => stored.set(k, String(v)), getItem: (k) => stored.get(k) ?? null, removeItem: (k) => stored.delete(k) },
  };
  const document = {
    getElementById: get, querySelector: get, createElement: () => new El(), createDocumentFragment: () => new El(),
    activeElement: null, body: new El(), visibilityState: 'visible', addEventListener: (name, f) => { listeners[name] = f; },
  };
  vm.runInNewContext(SRC, {
    window, document, location, history: window.history, sessionStorage: window.sessionStorage, AbortSignal, URL, URLSearchParams, Intl,
    Option: El, atob, navigator: {}, setTimeout: () => 0, clearTimeout() {}, console,
    fetch: async (url, init) => {
      sent.push(JSON.parse(init.body));
      const body = await queue.shift();
      assert.ok(body, `an unexpected call: ${init.body}`);
      if (body instanceof Error) throw body;
      return { ok: !body.status, status: body.status || 200, json: async () => body };
    },
  });
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((done) => setImmediate(done)); };
  await settle();
  const comeBack = async (visibilityState = 'visible') => { document.visibilityState = visibilityState; listeners.visibilitychange(); await settle(); };
  return { get, sent, queue, settle, comeBack, document };
}

async function approveAnswering(answer) {
  const { get, sent, settle } = await openPage([selection(), answer]);
  assert.equal(get('approve').textContent, 'Continue to checkout', 'the page shows the verified offer');
  get('approve').onclick();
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

// ── the option named in the chat (AGENT_SELECTION_CHAT_CHOICE_ENABLED: `chosen_in_chat` in the answer) ──

const fromChat = (over = {}) => selection({ state: 'choose_variant', version: 3, suggested: '102', picks: null, chosen_in_chat: true, ...over });
const redChecked = (over = {}) => selection({ variant_id: '102', picks: null, suggested: '102', version: 4, chosen_in_chat: false, ...over });
const actions = (sent) => sent.map((b) => b.action);

test('a page opened for an option from the chat asks for its price at once, and only the buyer goes on to checkout', async () => {
  const { get, sent } = await openPage([fromChat(), redChecked()]);
  assert.deepEqual(sent.slice(1), [{ action: 'select', version: 3, variant_id: '102' }]);
  assert.equal(get('option').textContent, 'Red × 1');
  assert.equal(get('approve').textContent, 'Continue to checkout');
  assert.equal(get('approve').disabled, false);
  assert.equal(get('notice').textContent, '');
});

test('an option that only came with the link is still the buyer\'s to pick, whether the switch is on or off', async () => {
  for (const chosen_in_chat of [undefined, false]) {
    const { get, sent } = await openPage([fromChat({ chosen_in_chat })]);
    assert.deepEqual(actions(sent), ['open']);
    assert.equal(get('hint').textContent, 'From your link · Red');
    assert.equal(get('approve').textContent, 'Choose color');
  }
});

test('an option from the chat that is refused is asked about once, and the buyer chooses', async () => {
  const { get, sent, settle } = await openPage([fromChat(), fromChat({ refused: { variant_id: '102', reason: 'amount_over_limit' } })]);
  await settle();
  assert.deepEqual(actions(sent), ['open', 'select']);
  assert.equal(get('notice').textContent, WORDS.amount_over_limit);
  assert.equal(get('hint').textContent, 'From your chat · Red');
  assert.equal(get('approve').textContent, 'Choose color');
});

test('an option from the chat that the store no longer sells, or checkout cannot take, is said and never asked for', async () => {
  const gone = [{ id: '101', title: 'Blue', available: true, listed_minor: 1000 }];
  for (const choices of [[...gone, { id: '102', title: 'Red', available: false }], [...gone, { id: '102', title: 'Red', available: true, checkout: false }]]) {
    const { get, sent } = await openPage([fromChat({ choices })]);
    assert.deepEqual(actions(sent), ['open']);
    assert.equal(get('notice').textContent, 'The option from your chat isn’t available here. Please choose another.');
  }
  const { get, sent } = await openPage([fromChat({ suggested: '999' })]);
  assert.deepEqual(actions(sent), ['open']);
  assert.match(get('notice').textContent, /isn’t available here/);
  assert.equal(get('hint').hidden, true);
});

test('back from the chat: a page that stayed open shows the option named meanwhile', async () => {
  const { get, sent, queue, comeBack } = await openPage([redChecked({ variant_id: '101', suggested: '101' })]);
  assert.equal(get('option').textContent, 'Blue × 1');
  await comeBack('hidden');
  assert.deepEqual(actions(sent), ['open']);
  // Nothing moved: the page stays as it is.
  queue.push(redChecked({ variant_id: '101', suggested: '101', name: 'Not drawn' }));
  await comeBack();
  assert.equal(get('name').textContent, 'Cap');
  // No answer: the same.
  queue.push(Error('offline'));
  await comeBack();
  assert.equal(get('option').textContent, 'Blue × 1');
  queue.push(fromChat({ version: 7 }), redChecked({ version: 8 }));
  await comeBack();
  assert.deepEqual(sent.at(-1), { action: 'select', version: 7, variant_id: '102' });
  assert.equal(get('option').textContent, 'Red × 1');
  assert.equal(queue.length, 0);
});

test('back from the chat: a tap made while the page reads wins, and with the switch off nothing is read', async () => {
  const on = await openPage([redChecked({ variant_id: '101', suggested: '101' })]);
  on.queue.push(fromChat({ version: 7 }), { state: 'check_status' });
  const read = on.comeBack();
  on.get('approve').onclick();
  await read;
  assert.deepEqual(actions(on.sent), ['open', 'read', 'approve']);
  const off = await openPage([selection()]);
  await off.comeBack();
  assert.deepEqual(actions(off.sent), ['open']);
});

test('a page whose item was bought from the chat says where to go on; a cancelled one keeps its words', async () => {
  const { get, queue, comeBack } = await openPage([redChecked()]);
  queue.push({ state: 'closed', closed_by: 'chat' });
  await comeBack();
  assert.equal(get('screen').hidden, true);
  assert.equal(get('#finish h2').textContent, 'Continue in your chat');
  assert.equal(get('#finish p').textContent, 'Your order for this item was started in the chat. Open its checkout link there.');
  assert.equal((await openPage([{ state: 'closed' }])).get('#finish h2').textContent, 'Selection canceled');
});

test('a price check the page asks for by itself is asked once per version: a refused call never starts a loop', async () => {
  const stale = { status: 409, error: 'stale' };
  const { get, sent, queue, settle, comeBack } = await openPage([fromChat(), stale, fromChat(), stale, fromChat()]);
  assert.deepEqual(actions(sent), ['open', 'select', 'read'], 'no second check by itself');
  assert.equal(get('option').textContent, 'Red × 1');
  assert.equal(get('approve').textContent, 'Recheck offer');
  assert.equal(get('approve').disabled, false);
  assert.equal(get('notice').textContent, 'This selection changed. Please check it again.');

  // Each tap is one check, also when it is refused the same way.
  get('approve').onclick();
  await settle();
  assert.deepEqual(actions(sent), ['open', 'select', 'read', 'select', 'read']);
  assert.equal(get('approve').textContent, 'Recheck offer');

  // Back from the chat: nothing moved, nothing is asked. A new version is checked, once again.
  queue.push(fromChat());
  await comeBack();
  assert.deepEqual(actions(sent).slice(5), ['read']);
  queue.push(fromChat({ version: 4 }), stale, fromChat({ version: 4 }));
  await comeBack();
  assert.deepEqual(actions(sent).slice(6), ['read', 'select', 'read']);
  assert.equal(sent[7].version, 4);
  queue.push(redChecked({ version: 5 }));
  get('approve').onclick();
  await settle();
  assert.equal(sent.at(-1).action, 'select');
  assert.equal(get('approve').textContent, 'Continue to checkout');
});

test('while the option from the chat is being checked, a second tap does nothing', async () => {
  const { get, sent, queue, settle } = await openPage([redChecked({ variant_id: '101', suggested: '101' })]);
  let answer;
  queue.push({ status: 409, error: 'stale' }, fromChat({ version: 7 }), new Promise((done) => { answer = done; }));
  get('approve').onclick();
  await settle();
  assert.equal(get('approve').textContent, 'Checking offer…');
  get('approve').onclick();
  await settle();
  assert.deepEqual(actions(sent), ['open', 'approve', 'read', 'select']);
  answer(redChecked({ version: 8 }));
  await settle();
  assert.equal(get('approve').textContent, 'Continue to checkout');
});

test('a tap on a page the chat has moved on: the buyer is told, and sees the option from the chat checked', async () => {
  const { get, sent, queue, settle } = await openPage([redChecked({ variant_id: '101', suggested: '101' })]);
  queue.push({ status: 409, error: 'stale' }, fromChat({ version: 7 }), redChecked({ version: 8 }));
  get('approve').onclick();
  await settle();
  assert.deepEqual(actions(sent), ['open', 'approve', 'read', 'select']);
  assert.equal(get('option').textContent, 'Red × 1');
  assert.equal(get('notice').textContent, 'This selection changed. Please check it again.');
  assert.equal(get('approve').textContent, 'Continue to checkout');
});
