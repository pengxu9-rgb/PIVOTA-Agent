'use strict';

// The AgenPas page script (src/agenpas/assets/app.js) run in a vm context against a minimal fake DOM, fake timers and
// a scripted fetch (the repo has no jsdom; the script only uses createElement/appendChild/textContent/attributes).
// Covers: the fragment token, no retry on outcome_unknown, the error backoff, stopping on terminal and on 410, and
// the embed frame surviving error / recovery without being recreated. No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { formatPurchaseMoney } = require('../src/agenpas/assets/money');

const SRC = ['money.js', 'app.js'].map((name) =>
  fs.readFileSync(path.join(__dirname, '..', 'src', 'agenpas', 'assets', name), 'utf8')).join('\n');
const PID = 'ap_0123456789abcdef01234567';
const TOKEN = 'v1.cGF5bG9hZA.c2lnbmF0dXJl';
const T0 = Date.UTC(2026, 10, 17, 12, 0, 0);

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.listeners = {};
    this.ownText = '';
    this.className = '';
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(child) {
    if (!child) throw new TypeError('appendChild: not a node');
    if (child.parentNode) child.parentNode.removeChild(child);
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.ownText = String(v);
  }
  get textContent() { return [this.ownText, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' '); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  all(pred, out = []) {
    for (const c of this.children) {
      if (pred(c)) out.push(c);
      c.all(pred, out);
    }
    return out;
  }
}

function harness({ hash = `#t=${TOKEN}`, answers = [], imageAnswers = [], desktop = false, open = null, intl, search = '', pathname } = {}) {
  const clock = { t: T0 };
  const timers = [];
  let nextId = 1;
  const addTimer = (fn, ms, repeat) => {
    const id = nextId++;
    timers.push({ id, fn, ms: Number(ms) || 0, at: clock.t + (Number(ms) || 0), repeat });
    return id;
  };
  const removeTimer = (id) => {
    const i = timers.findIndex((x) => x.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const storage = new Map();
  const fetches = [];
  const queue = [...answers];
  const replaced = [];
  const listeners = {};
  const app = new El('main');
  const assistant = new El('span');
  assistant.hidden = true;
  const assistantName = new El('bdi');
  const pageElements = { app, 'checkout-assistant': assistant, 'checkout-assistant-name': assistantName };
  const location = { origin: 'https://agenpas.example', pathname: pathname || `/agenpas/p/${PID}`, search, hash, assign(u) { location.assigned = u; } };
  const window = {
    location,
    innerWidth: desktop ? 1280 : 390,
    history: { state: null, replaceState(state, title, url) { replaced.push(url); location.hash = ''; } },
    sessionStorage: {
      setItem: (k, v) => storage.set(k, String(v)),
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      removeItem: (k) => storage.delete(k),
    },
    matchMedia: () => ({ matches: desktop }),
    open: open || (() => null),
    addEventListener(name, fn) { listeners[name] = fn; },
  };
  const document = {
    visibilityState: 'visible',
    getElementById: (id) => pageElements[id] || null,
    createElement(tag) {
      const node = new El(tag);
      // A frame has a window only while it is in the page. `open.fromFrame`: what window.open does there (popupRecorder).
      if (tag === 'iframe') Object.defineProperty(node, 'contentWindow', { get: () => (node.parentNode && open && open.fromFrame ? { open: open.fromFrame } : null) });
      return node;
    },
    createTextNode: (text) => { const n = new El('#text'); n.textContent = text; return n; },
    addEventListener(name, fn) { listeners[name] = fn; },
    body: new El('body'),
  };
  class FakeDate extends Date {
    static now() { return clock.t; }
  }
  const imageFetches = [];
  const imageQueue = [...imageAnswers];
  const fetch = (url, init) => {
    if (/\/image$/.test(url)) {
      // The product image: its own answers (bytes), so the read's queue is untouched.
      imageFetches.push({ url, init });
      const img = imageQueue.length ? imageQueue.shift() : { status: 404, type: 'application/json', bytes: Buffer.from('{}') };
      // `wait`: a promise the test resolves, so it can look at the page while the image is still on its way.
      return (img.wait || Promise.resolve()).then(() => ({
        status: img.status,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? img.type : null) },
        blob: () => Promise.resolve(new Blob([img.bytes], { type: img.type })),
      }));
    }
    fetches.push({ url, init });
    const next = queue.length ? queue.shift() : { status: 503, body: { error: 'unavailable' } };
    clock.t += next.takes || 0; // a slow answer
    if (next.lost) return Promise.reject(new TypeError('network'));
    // `wait`: a promise the test resolves, so another answer can come first.
    return (next.wait || Promise.resolve()).then(() => ({
      status: next.status,
      headers: { get: (k) => ((next.headers || {})[String(k).toLowerCase()] ?? null) },
      // `text`: a non-JSON answer (a guard's plain-text 404), whose json() rejects.
      json: () => (next.text !== undefined ? Promise.reject(new SyntaxError('not json')) : Promise.resolve(next.body)),
    }));
  };
  class FileReader {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((ab) => {
        this.result = `data:${blob.type};base64,${Buffer.from(ab).toString('base64')}`;
        if (this.onload) this.onload();
      }, () => { if (this.onerror) this.onerror(); });
    }
  }
  const context = vm.createContext({
    window, document, fetch, URL, URLSearchParams, Date: FakeDate, Blob, FileReader, AbortController,
    setTimeout: (fn, ms) => addTimer(fn, ms, false), clearTimeout: removeTimer,
    setInterval: (fn, ms) => addTimer(fn, ms, true), clearInterval: removeTimer,
    ...(intl ? { Intl: intl } : {}),
  });
  return {
    app, window, assistant, assistantName, clock, timers, listeners, storage, fetches, imageFetches, replaced, location, document,
    start() { vm.runInContext(SRC, context, { filename: 'app.js' }); },
    answer(...more) { queue.push(...more); },
    /** From here on only these answers: the ones a test left over are gone. */
    onlyAnswer(...more) { queue.length = 0; queue.push(...more); },
    pollTimers() { return timers.filter((x) => !x.repeat); },
    /** Run the one-shot timer that calls the page's own function of this name; its delay in ms, or null when none is set. */
    runNamed(name) {
      const timer = timers.find((x) => !x.repeat && x.fn.name === name);
      if (!timer) return null;
      removeTimer(timer.id);
      clock.t = Math.max(clock.t, timer.at);
      timer.fn();
      return timer.ms;
    },
    /** Run the next one-shot timer (advancing the clock to it); returns its delay in ms. */
    runNext() {
      const pending = timers.filter((x) => !x.repeat).sort((a, b) => a.at - b.at);
      if (!pending.length) return null;
      const timer = pending[0];
      removeTimer(timer.id);
      clock.t = Math.max(clock.t, timer.at);
      timer.fn();
      return timer.ms;
    },
    text() { return app.textContent; },
  };
}

/** What the page put over itself: everything in the body but the frame its windows are opened from. */
const sheets = (h) => h.document.body.children.filter((n) => n.tagName !== 'IFRAME');

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
}

/** How long the page waits after this answer once nothing has happened for a while: the server's own pace. */
async function calmPace(h, body) {
  h.clock.t += 3 * 60 * 1000;
  h.answer({ status: 200, body });
  h.runNamed('poll');
  await settle();
  return h.pollTimers()[0].ms;
}

// `amounts.ceiling` as the API sends it for an `ap_` purchase (an allowance ceiling), unless a test says otherwise.
function view(over = {}) {
  const built = bareView(over);
  return { ...built, amounts: { ceiling: 'allowance', ...built.amounts } };
}

function bareView(over = {}) {
  return {
    purchase_id: PID, state: 'needs_payment_method', screen: 'add_card', terminal: false,
    merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', variant_title: null, quantity: 1,
    currency: 'USD', amounts: { unit_price_minor: 1800, quoted_total_minor: null, final_total_minor: null, shipping_minor: null, tax_minor: null },
    action: { kind: 'card_binding', url: 'https://pay.partner.example/bind?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
    order: null, outcome: null, poll_after_seconds: 5,
    link_expires_at: '2026-11-17T12:30:00.000Z', link_ttl_minutes: 30,
    ...over,
  };
}

test('the buyer-facing /agenpaz/p/ path reads the same id; the API stays /agenpas/api/p/', async () => {
  const h = harness({ pathname: `/agenpaz/p/${PID}`, answers: [{ status: 200, body: view() }] });
  h.start();
  await settle();
  assert.deepEqual(h.replaced, [`/agenpaz/p/${PID}`]);
  assert.equal(h.fetches.length, 1);
  assert.equal(h.fetches[0].url, `/agenpas/api/p/${PID}`);
  assert.equal(h.fetches[0].init.headers['X-Agenpas-Link'], TOKEN);
});

test('the token comes from the fragment, the fragment is cleared, and it travels only in the header', async () => {
  const h = harness({ answers: [{ status: 200, body: view() }] });
  h.start();
  await settle();
  assert.deepEqual(h.replaced, [`/agenpas/p/${PID}`]);
  assert.equal(h.location.hash, '');
  assert.equal(h.fetches.length, 1);
  assert.equal(h.fetches[0].url, `/agenpas/api/p/${PID}`);
  assert.equal(h.fetches[0].init.headers['X-Agenpas-Link'], TOKEN);
  assert.equal(h.fetches[0].url.includes(TOKEN), false);
  assert.equal(h.storage.get(`agenpas:t:${PID}`), TOKEN);
  assert.match(h.text(), /Add card/);
});

test('reloaded without the fragment (back from a hosted page), the tab\'s copy of the token is used', async () => {
  const h = harness({ hash: '', answers: [{ status: 200, body: view() }] });
  h.storage.set(`agenpas:t:${PID}`, TOKEN);
  h.start();
  await settle();
  assert.equal(h.fetches[0].init.headers['X-Agenpas-Link'], TOKEN);
});

test('outcome_unknown: no button, no retry wording, polling stops and the token is forgotten', async () => {
  const outcome = {
    kind: 'outcome_unknown', title: "We're checking with the store",
    message: "We're checking with the store — don't try again. Your order may already be in progress, and we'll confirm what happened in the chat.",
    retry_hint: false, outcome_unknown: true,
  };
  const h = harness({ answers: [{ status: 200, body: view({ state: 'failed', screen: 'outcome_unknown', terminal: true, action: null, outcome, poll_after_seconds: null }) }] });
  h.start();
  await settle();
  assert.match(h.text(), /don't try again/);
  assert.equal(h.app.all((n) => n.tagName === 'BUTTON' || (n.tagName === 'A' && /btn/.test(n.className))).length, 0);
  assert.equal(/go back to the chat to try again|start again/i.test(h.text()), false);
  assert.equal(h.pollTimers().length, 0, 'no further poll');
  assert.equal(h.storage.has(`agenpas:t:${PID}`), false);
});

test('errors back off 2, 4, 8, 15, 15 s; a success resets the backoff', async () => {
  const h = harness({ answers: [{ status: 200, body: view() }] });
  h.start();
  await settle();
  const delays = [];
  delays.push(h.runNext()); // the page has just been opened: 1 s
  for (let i = 0; i < 5; i += 1) {
    h.answer({ status: 503, body: { error: 'unavailable' } });
    await settle();
    delays.push(h.runNext());
  }
  await settle();
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 15000, 15000]);
  h.answer({ status: 200, body: view() });
  await settle();
  h.runNext();
  await settle();
  h.answer({ status: 503, body: { error: 'unavailable' } });
  assert.equal(h.runNext(), 2000);
  await settle();
  assert.equal(h.runNext(), 2000, 'backoff starts again from 2 s');
});

test('a 429 is backed off like any error', async () => {
  const h = harness({ answers: [{ status: 429, body: { error: 'rate_limited' } }] });
  h.start();
  await settle();
  assert.equal(h.pollTimers()[0].ms, 2000);
});

test('410: the expired screen (lifetime from the answer), polling stops, the token is forgotten', async () => {
  const h = harness({ answers: [{ status: 410, body: { error: 'link_expired', link_ttl_minutes: 10 } }] });
  h.start();
  await settle();
  assert.match(h.text(), /This link has expired/);
  assert.match(h.text(), /only work for 10 minutes/);
  assert.equal(h.pollTimers().length, 0);
  assert.equal(h.storage.has(`agenpas:t:${PID}`), false);
});

test('completed: polling stops, the token is forgotten; an unparsed total says to see the email receipt', async () => {
  const done = view({
    state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null,
    order: { reference: '#1001', status_url: null, total_unparsed: true },
  });
  const h = harness({ answers: [{ status: 200, body: done }] });
  h.start();
  await settle();
  assert.match(h.text(), /Your order is placed/);
  assert.match(h.text(), /See your email receipt/);
  assert.equal(h.pollTimers().length, 0);
  assert.equal(h.storage.has(`agenpas:t:${PID}`), false);
});

test('embed mode: the frame is not recreated by an unchanged answer, an error, or the recovery', async () => {
  const embedded = view({ action: { ...view().action, open_mode: 'embed' } });
  const h = harness({ answers: [{ status: 200, body: embedded }] });
  h.start();
  await settle();
  const frames = () => h.app.all((n) => n.tagName === 'IFRAME');
  const [frame] = frames();
  assert.ok(frame);
  assert.equal(frame.src, embedded.action.url);
  h.answer({ status: 200, body: embedded });
  h.runNext();
  await settle();
  assert.equal(frames()[0], frame, 'unchanged answer');
  for (const said of [false, true]) { // one lost read is not worth a word
    h.answer({ status: 503, body: { error: 'unavailable' } });
    h.runNext();
    await settle();
    assert.equal(frames()[0], frame, 'error');
    assert.equal(/Reconnecting…/.test(h.text()), said);
  }
  h.answer({ status: 200, body: embedded });
  h.runNext();
  await settle();
  assert.equal(frames()[0], frame, 'recovery');
  assert.equal(/Reconnecting/.test(h.text()), false);
});

test('an action URL that is not https never reaches the DOM, and rendering does not fail', async () => {
  const h = harness({ answers: [{ status: 200, body: view({ action: { ...view().action, url: 'http://pay.partner.example/bind' } }) }] });
  h.start();
  await settle();
  assert.match(h.text(), /Add a card/);
  assert.equal(h.app.all((n) => n.tagName === 'A').length, 0);
  const embed = harness({ answers: [{ status: 200, body: view({ action: { ...view().action, url: 'javascript:alert(1)', open_mode: 'embed' } }) }] });
  embed.start();
  await settle();
  assert.equal(embed.app.all((n) => n.tagName === 'IFRAME').length, 0);
});

test('a purchase held while placing: the checking screen, no "under a minute", no retry, and polling goes on', async () => {
  const held = view({
    state: 'placing', screen: 'outcome_unknown', terminal: false, action: null, poll_after_seconds: 15,
    outcome: { kind: 'held', title: "We're checking with the store", message: "We're checking with the store — don't try again. This can take a while; we'll confirm what happened in the chat.", retry_hint: false, outcome_unknown: true },
  });
  const h = harness({ answers: [{ status: 200, body: held }] });
  h.start();
  await settle();
  assert.match(h.text(), /don't try again/);
  assert.equal(/under a minute/.test(h.text()), false);
  assert.equal(/try again from|go back to the chat to try again/i.test(h.text()), false);
  assert.equal(await calmPace(h, held), 15000, 'still polling');
  assert.equal(h.storage.has(`agenpas:t:${PID}`), true, 'not final: the token is kept');
});

test('embed: the frame sandbox carries no top-navigation permission', async () => {
  const h = harness({ answers: [{ status: 200, body: view({ action: { ...view().action, open_mode: 'embed' } }) }] });
  h.start();
  await settle();
  const [frame] = h.app.all((n) => n.tagName === 'IFRAME');
  assert.equal(/allow-top-navigation/.test(frame.getAttribute('sandbox')), false);
});

test('a parked purchase: "Getting things ready…", polling goes on, the token is kept', async () => {
  const parked = view({
    state: 'locking', screen: 'parked', terminal: false, action: null, poll_after_seconds: 15,
    outcome: { kind: 'parked', title: 'Getting things ready…', message: 'This is taking a little longer than usual. This page updates on its own.', retry_hint: false, outcome_unknown: false },
  });
  const h = harness({ answers: [{ status: 200, body: parked }] });
  h.start();
  await settle();
  assert.match(h.text(), /Getting things ready…/);
  assert.equal(/try again/i.test(h.text()), false);
  assert.equal(await calmPace(h, parked), 15000);
  assert.equal(h.storage.has(`agenpas:t:${PID}`), true);
});

test('a held purchase still in approval: no approve button, the checking copy, polling goes on', async () => {
  const held = view({
    state: 'awaiting_buyer_authorization', screen: 'outcome_unknown', terminal: false, action: null, poll_after_seconds: 15,
    amounts: { ...view().amounts, quoted_total_minor: 2300 },
    outcome: { kind: 'held', title: "We're checking with the store", message: "We're checking with the store — don't try again. This can take a while; we'll confirm what happened in the chat.", retry_hint: false, outcome_unknown: true },
  });
  const h = harness({ answers: [{ status: 200, body: held }] });
  h.start();
  await settle();
  assert.equal(/Approve \$|Approve your purchase|Face ID/.test(h.text()), false);
  assert.equal(h.app.all((n) => n.tagName === 'A' && /btn/.test(n.className)).length, 0);
  assert.match(h.text(), /don't try again/);
  assert.equal(await calmPace(h, held), 15000);
});

test('operator_confirmed_not_charged: the operator wording once, no second "try again" line, polling stops', async () => {
  const done = view({
    state: 'failed', screen: 'failed', terminal: true, action: null, poll_after_seconds: null,
    outcome: { kind: 'not_charged', title: "This purchase didn't go through", message: "This purchase didn't go through and you weren't charged. You can start again from the chat.", retry_hint: true, outcome_unknown: false },
  });
  const h = harness({ answers: [{ status: 200, body: done }] });
  h.start();
  await settle();
  assert.match(h.text(), /you weren't charged/);
  assert.equal(/try again/i.test(h.text()), false);
  assert.equal((h.text().match(/start again from the chat/g) || []).length, 1);
  assert.equal(h.pollTimers().length, 0);
});

test('operator_confirmed_declined: the declined wording once, no second "try again" line, polling stops', async () => {
  const done = view({
    state: 'failed', screen: 'failed', terminal: true, action: null, poll_after_seconds: null,
    outcome: { kind: 'payment_declined', title: 'Your payment was declined', message: "The payment was declined, so the order wasn't placed and you weren't charged. You can start again from the chat.", retry_hint: true, outcome_unknown: false },
  });
  const h = harness({ answers: [{ status: 200, body: done }] });
  h.start();
  await settle();
  assert.match(h.text(), /Your payment was declined/);
  assert.match(h.text(), /you weren't charged/);
  assert.equal(/try again/i.test(h.text()), false);
  assert.equal((h.text().match(/start again from the chat/g) || []).length, 1);
  assert.equal(h.pollTimers().length, 0);
});

// ---- the shipping address form (AGENPAS_COLLECT_SHIPPING) -----------------------------------------------------

function addressView(fields, prefill = {}) {
  return view({
    state: 'routing', screen: 'shipping_address', action: null, poll_after_seconds: 15,
    address_request: { fields_missing: fields, expires_at: '2026-11-17T12:30:00.000Z', prefill },
  });
}
const byName = (h, name) => h.app.all((n) => n.name === name)[0];
const formOf = (h) => h.app.all((n) => n.tagName === 'FORM')[0];
function type(input, value) {
  input.value = value;
  (input.listeners.input || []).forEach((f) => f({}));
}
function submit(h) {
  const ev = { prevented: false, preventDefault() { this.prevented = true; } };
  (formOf(h).listeners.submit || []).forEach((f) => f(ev));
  return ev;
}

test('address screen: only the missing fields, with autocomplete / inputmode, prefilled, and no card field', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email', 'phone', 'region', 'postalCode', 'country'], { country: 'US' }) }] });
  h.start();
  await settle();
  assert.match(h.text(), /Where should we send it\?/);
  assert.match(h.text(), /goes to merchant\.example so they can ship your order/);
  const names = h.app.all((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').map((n) => n.name);
  assert.deepEqual(names, ['email', 'phone', 'region', 'postalCode', 'country']);
  assert.equal(byName(h, 'email').getAttribute('autocomplete'), 'email');
  assert.equal(byName(h, 'phone').getAttribute('autocomplete'), 'shipping tel');
  assert.equal(byName(h, 'phone').getAttribute('inputmode'), 'tel');
  assert.equal(byName(h, 'postalCode').getAttribute('autocomplete'), 'shipping postal-code');
  assert.equal(byName(h, 'postalCode').getAttribute('inputmode') == null, true); // no numeric pad: postcodes can carry letters
  assert.equal(byName(h, 'region').tagName, 'INPUT'); // free text: no list of ours (the store's checkout judges it)
  assert.equal(byName(h, 'region').getAttribute('autocomplete'), 'shipping address-level1');
  assert.equal(byName(h, 'country').value, 'US');
  for (const n of h.app.all((x) => x.tagName === 'INPUT')) assert.equal(/cc-/.test(n.getAttribute('autocomplete') || ''), false);
});

test('address screen: the full set uses the shipping autocomplete tokens', async () => {
  const all = ['email', 'firstName', 'lastName', 'phone', 'addressLine1', 'addressLine2', 'city', 'region', 'postalCode', 'country'];
  const h = harness({ answers: [{ status: 200, body: addressView(all) }] });
  h.start();
  await settle();
  const ac = Object.fromEntries(all.map((f) => [f, byName(h, f).getAttribute('autocomplete')]));
  assert.deepEqual(ac, {
    email: 'email', firstName: 'shipping given-name', lastName: 'shipping family-name', phone: 'shipping tel',
    addressLine1: 'shipping address-line1', addressLine2: 'shipping address-line2', city: 'shipping address-level2',
    region: 'shipping address-level1', postalCode: 'shipping postal-code', country: 'shipping country',
  });
});

test('address screen: a whole address offers the state and ZIP as optional, though the backend does not list them', async () => {
  const listed = ['email', 'firstName', 'lastName', 'phone', 'addressLine1', 'city', 'country'];
  const next = view({ state: 'needs_payment_method', screen: 'add_card' });
  const h = harness({ answers: [{ status: 200, body: addressView(listed, { country: 'US' }) }, { status: 200, body: next }] });
  h.start();
  await settle();
  const names = h.app.all((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').map((n) => n.name);
  assert.deepEqual(names, ['email', 'firstName', 'lastName', 'phone', 'addressLine1', 'city', 'region', 'postalCode', 'country']);
  assert.match(h.text(), /State \(optional\)/);
  assert.match(h.text(), /ZIP code \(optional\)/);
  assert.equal(byName(h, 'region').getAttribute('aria-required') == null, true);
  assert.equal(byName(h, 'postalCode').getAttribute('aria-required') == null, true);
  assert.equal(byName(h, 'city').getAttribute('aria-required'), 'true');
  // Left empty: nothing stops the submit, and neither is sent.
  type(byName(h, 'email'), 'buyer@example.test');
  type(byName(h, 'firstName'), 'Pat');
  type(byName(h, 'lastName'), 'Example');
  type(byName(h, 'phone'), '4155550142');
  type(byName(h, 'addressLine1'), '1 Example Way');
  type(byName(h, 'city'), 'Sample City');
  submit(h);
  await settle();
  assert.equal(h.fetches.length, 2);
  const body = JSON.parse(h.fetches[1].init.body);
  assert.equal('region' in body || 'postalCode' in body, false);
  assert.equal(body.country, 'US');
});

test('address screen: a state and ZIP the backend LISTS stay required (no "(optional)"), and a blank one sends nothing', async () => {
  const listed = ['email', 'firstName', 'lastName', 'phone', 'addressLine1', 'city', 'region', 'postalCode', 'country'];
  const h = harness({ answers: [{ status: 200, body: addressView(listed, { country: 'US' }) }] });
  h.start();
  await settle();
  assert.doesNotMatch(h.text(), /\(optional\)/);
  assert.equal(byName(h, 'region').getAttribute('aria-required'), 'true');
  assert.equal(byName(h, 'postalCode').getAttribute('aria-required'), 'true');
  type(byName(h, 'email'), 'buyer@example.test');
  type(byName(h, 'firstName'), 'Pat');
  type(byName(h, 'lastName'), 'Example');
  type(byName(h, 'phone'), '4155550142');
  type(byName(h, 'addressLine1'), '1 Example Way');
  type(byName(h, 'city'), 'Sample City');
  const ev = submit(h);
  await settle();
  assert.equal(ev.prevented, true);
  assert.equal(h.fetches.length, 1, 'only the first read');
  assert.equal(byName(h, 'region').getAttribute('aria-invalid'), 'true');
  assert.equal(byName(h, 'postalCode').getAttribute('aria-invalid'), 'true');
  assert.match(h.text(), /This is required\./);
});

test('address screen: a stored address missing only its ZIP asks for a required ZIP (never a blank submit)', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['postalCode']) }] });
  h.start();
  await settle();
  assert.deepEqual(h.app.all((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').map((n) => n.name), ['postalCode']);
  assert.doesNotMatch(h.text(), /\(optional\)/);
  assert.equal(byName(h, 'postalCode').getAttribute('aria-required'), 'true');
  const ev = submit(h);
  await settle();
  assert.equal(ev.prevented, true);
  assert.equal(h.fetches.length, 1, 'nothing sent');
  assert.equal(byName(h, 'postalCode').getAttribute('aria-invalid'), 'true');
  assert.match(h.text(), /This is required\./);
});

test('address screen: the state and ZIP are not added to a form that does not ask for the address itself', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email', 'phone']) }] });
  h.start();
  await settle();
  assert.deepEqual(h.app.all((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').map((n) => n.name), ['email', 'phone']);
});

test('address form: the country is the purchase\'s own, with its labels and its phone length', async () => {
  const next = view({ state: 'needs_payment_method', screen: 'add_card' });
  const hk = view({ state: 'routing', screen: 'shipping_address', action: null, poll_after_seconds: 15,
    address_request: { fields_missing: ['phone', 'addressLine1', 'country'], expires_at: '2026-11-17T12:30:00.000Z', prefill: {}, country: 'HK' } });
  const h = harness({ answers: [{ status: 200, body: hk }, { status: 200, body: next }] });
  h.start();
  await settle();
  const country = byName(h, 'country');
  assert.equal(country.value, 'HK');
  assert.deepEqual(country.children.map((o) => o.textContent), ['Hong Kong']);
  assert.match(h.text(), /Area/); // the region label for Hong Kong (offered as optional beside the address)
  assert.match(h.text(), /Postal code/);
  type(byName(h, 'phone'), '2123 4567'); // 8 digits: a whole Hong Kong number
  type(byName(h, 'addressLine1'), '1 Example Road');
  submit(h);
  await settle();
  assert.equal(h.fetches.length, 2, 'the 8-digit number is not stopped on the page');
  assert.deepEqual(JSON.parse(h.fetches[1].init.body), { phone: '2123 4567', addressLine1: '1 Example Road', country: 'HK' });
});

test('address form: a state and ZIP given are sent as the buyer wrote them', async () => {
  const next = view({ state: 'needs_payment_method', screen: 'add_card' });
  const h = harness({ answers: [{ status: 200, body: addressView(['addressLine1']) }, { status: 200, body: next }] });
  h.start();
  await settle();
  type(byName(h, 'addressLine1'), '1 Example Way');
  type(byName(h, 'region'), 'Texas');
  type(byName(h, 'postalCode'), '941');
  submit(h);
  await settle();
  assert.equal(h.fetches.length, 2);
  assert.deepEqual(JSON.parse(h.fetches[1].init.body), { addressLine1: '1 Example Way', region: 'Texas', postalCode: '941' });
});

test('address form: a state or ZIP over the backend\'s cap is stopped on the page (nothing sent)', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['addressLine1']) }] });
  h.start();
  await settle();
  type(byName(h, 'addressLine1'), '1 Example Way');
  type(byName(h, 'postalCode'), '1'.repeat(33));
  const ev = submit(h);
  await settle();
  assert.equal(ev.prevented, true);
  assert.equal(h.fetches.length, 1, 'only the first read');
  assert.match(h.text(), /This is too long\./);
});

test('address form: client checks stop an incomplete submit with inline messages (nothing sent)', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email', 'postalCode']) }] });
  h.start();
  await settle();
  type(byName(h, 'email'), 'not-an-email');
  const ev = submit(h);
  await settle();
  assert.equal(ev.prevented, true);
  assert.equal(h.fetches.length, 1, 'only the first read');
  assert.match(h.text(), /Enter a valid email address\./);
  assert.match(h.text(), /This is required\./); // the listed ZIP, left empty
  assert.equal(byName(h, 'email').getAttribute('aria-invalid'), 'true');
});

test('address form: submits JSON to its own route with the link header, then shows the next step', async () => {
  const next = view({ state: 'needs_payment_method', screen: 'add_card' });
  const h = harness({ answers: [{ status: 200, body: addressView(['email', 'postalCode']) }, { status: 200, body: next }] });
  h.start();
  await settle();
  type(byName(h, 'email'), ' buyer@example.test ');
  type(byName(h, 'postalCode'), '94107');
  submit(h);
  await settle();
  const sent = h.fetches[1];
  assert.equal(sent.url, `/agenpas/api/p/${PID}/shipping-address`);
  assert.equal(sent.init.method, 'POST');
  assert.equal(sent.init.headers['Content-Type'], 'application/json');
  assert.equal(sent.init.headers['X-Agenpas-Link'], TOKEN);
  assert.equal(sent.init.credentials, 'omit');
  assert.deepEqual(JSON.parse(sent.init.body), { email: 'buyer@example.test', postalCode: '94107' });
  assert.match(h.text(), /Add card/);
  assert.equal(h.storage.get(`agenpas:t:${PID}`), TOKEN, 'the address is never stored, the token still is');
  assert.equal([...h.storage.values()].some((v) => v.includes('buyer@example.test')), false);
});

test('address form: a 422 shows the server\'s field errors inline; a 409 says "We already have your address"', async () => {
  const h = harness({ answers: [
    { status: 200, body: addressView(['postalCode']) },
    { status: 422, body: { error: 'invalid_address', field_errors: { postalCode: 'too_long' } } },
  ] });
  h.start();
  await settle();
  type(byName(h, 'postalCode'), '94107');
  submit(h);
  await settle();
  assert.match(h.text(), /This is too long\./);
  assert.equal(byName(h, 'postalCode').value, '94107', 'what the buyer typed is kept');
  const h2 = harness({ answers: [{ status: 200, body: addressView(['postalCode']) }, { status: 409, body: { error: 'address_already_set' } }] });
  h2.start();
  await settle();
  type(byName(h2, 'postalCode'), '94107');
  submit(h2);
  await settle();
  assert.match(h2.text(), /We already have your address\./);
});

test('collection off: the "add it in the chat" screen, no form', async () => {
  const h = harness({ answers: [{ status: 200, body: view({ state: 'routing', screen: 'shipping_address_elsewhere', action: null }) }] });
  h.start();
  await settle();
  assert.match(h.text(), /Go back to the chat to add your address/);
  assert.equal(h.app.all((n) => n.tagName === 'FORM' || n.tagName === 'INPUT').length, 0);
});

test('itemized Shop Pay uses the refreshed total, subtracts each discount once and sends the original tap shape', async () => {
  const screen = view({ state: 'awaiting_buyer_authorization', screen: 'shop_pay_review', wallet: 'shop_pay', action: null,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, shipping_minor: 399, tax_minor: 150 } });
  const review = { currency: 'USD', total_minor: 1790, subtotal_minor: 1800, shipping_minor: 399, tax_minor: 150,
    pay_with: 'Shop Pay', ship_to: {}, terms_version: 'v1', checkout_fingerprint: 'a'.repeat(64),
    pay_by: new Date(T0 + 120000).toISOString(),
    promotion_breakdown: { items_minor: 1800, item_discount_minor: 180, shipping_discount_minor: 399,
      shipping_minor: 0, tax_minor: 150, fees_minor: 20, total_minor: 1790 } };
  const h = harness({ answers: [{ status: 200, body: screen }, { status: 200, body: review }] });
  h.start();
  await settle();
  assert.match(h.text(), /Items \$18\.00 Item discount −\$1\.80 Shipping before discount \$3\.99 Shipping discount −\$3\.99 Tax \$1\.50 Fees \$0\.20/);
  assert.doesNotMatch(h.text(), /\$23\.49|allowance|approve up to/i);
  assert.equal(h.fetches.length, 2);
  assert.equal(h.fetches[1].url, '/agenpas/api/p/' + PID + '/shop-review');
  assert.equal(h.fetches[1].init.method, 'GET');
  click(buttons(h, 'Pay $17.90')[0]);
  assert.deepEqual(JSON.parse(h.fetches[2].init.body), { total_minor: 1790, currency: 'USD',
    instrument_label: 'Shop Pay', checkout_fingerprint: review.checkout_fingerprint, terms_version: 'v1' });
  await settle();
});

test('completed with the order number withheld: "Your order is placed", the total, and the confirmation-email line', async () => {
  const done = view({
    state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null,
    amounts: { ...view().amounts, final_total_minor: 2297 },
    order: { reference: null, status_url: null, total_unparsed: false, reference_withheld: true },
  });
  const h = harness({ answers: [{ status: 200, body: done }] });
  h.start();
  await settle();
  assert.match(h.text(), /Your order is placed/);
  assert.match(h.text(), /Your order number is in the store's confirmation email\./);
  assert.doesNotMatch(h.text(), /Checkout reference|may be different/);
  assert.match(h.text(), /\$22\.97/);
  assert.equal(h.pollTimers().length, 0);
});

test('A2A references are labelled by source, never by their spelling, and the other rails keep their label', async () => {
  const { projectPurchaseView } = require('../src/agenpas/view');
  for (const [rail, prefix, reference] of [
    ['a2a', 'ap_', 'QX42AB8N'], ['a2a', 'ap_', '1234'], ['a2a', 'ap_', '#1234'], ['a2a', 'ap_', null],
    ['shop_pay', 'sp_', '1234'], ['reap', 'rp_', 'QX42AB8N'],
  ]) {
    const purchaseId = prefix + PID.slice(3);
    const body = projectPurchaseView({
      state: 'completed', rail, rail_purchase_id: purchaseId, order_reference: reference,
      totals: { currency: 'USD', final_total_minor: 2297 },
      detail: { id: purchaseId, merchant_domain: 'merchant.example', state: 'completed' },
    }, { purchaseId, now: T0 });
    const h = harness({ pathname: '/agenpaz/p/' + purchaseId, answers: [{ status: 200, body }] });
    h.start();
    await settle();
    assert.match(h.text(), /Your order is placed/);
    assert.equal(h.pollTimers().length, 0);
    if (rail === 'a2a' && reference) {
      assert.ok(h.text().includes('Checkout reference ' + reference));
      assert.match(h.text(), /The store’s order number may be different\. Check your confirmation email\./);
      assert.doesNotMatch(h.text(), /Order number /);
    } else {
      assert.doesNotMatch(h.text(), /Checkout reference|may be different/);
      if (reference) assert.ok(h.text().includes('Order number ' + reference));
      else assert.doesNotMatch(h.text(), /Order number/);
    }
  }
});

// ---- terms and privacy consent (AGENPAS_CONSENT_ENABLED; the API sends `consent`) ------------------------------

const OFFER = Object.freeze({ id: 'offer0123456789abcdef0123456789ab', issued_at: '2026-11-17T11:59:58Z' });
function consentView(over = {}) {
  return view({
    action: null,
    consent: { step: 'card_binding', terms_url: 'https://legal.example/terms', privacy_url: 'https://legal.example/privacy', offer: { ...OFFER } },
    ...over,
  });
}
const findAll = (h, pred) => h.app.all(pred);
const checkbox = (h) => findAll(h, (n) => n.tagName === 'INPUT')[0];
const agree = (h) => findAll(h, (n) => n.tagName === 'BUTTON' && /Agree and continue|One moment/.test(n.textContent))[0];
const hostedLinks = (h) => findAll(h, (n) => n.tagName === 'A' && /btn/.test(n.className));
function tick(h, input) {
  input.checked = true;
  for (const fn of input.listeners.change || []) fn();
}
// Run the one-shot timers due by `ms` from now (the dwell re-check among them), advancing the clock.
function advance(h, ms) {
  h.clock.t += ms;
  for (const timer of h.timers.filter((x) => !x.repeat && x.at <= h.clock.t && x.ms > 4000 && x.ms < 5000)) {
    h.timers.splice(h.timers.indexOf(timer), 1);
    timer.fn();
  }
}

test('consent: unchecked box, "Agree and continue" disabled until checked AND the dwell has passed; no hosted page button', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  assert.match(h.text(), /Before you add your card, read the/);
  const links = findAll(h, (n) => n.tagName === 'A');
  assert.deepEqual(links.map((a) => [a.textContent, a.href, a.target, a.rel]), [
    ['terms', 'https://legal.example/terms', '_blank', 'noopener noreferrer'],
    ['privacy notice', 'https://legal.example/privacy', '_blank', 'noopener noreferrer'],
  ]);
  assert.equal(hostedLinks(h).length, 0, 'no hosted page button before the URL');
  const box = checkbox(h);
  assert.equal(box.type, 'checkbox');
  assert.equal(box.checked, false);
  assert.equal(agree(h).disabled, true);
  tick(h, box);
  assert.equal(agree(h).disabled, true, 'checked, but the offer has only just been shown');
  advance(h, 4100);
  assert.equal(agree(h).disabled, false);
  // No input of any other kind anywhere: no card fields.
  assert.deepEqual(findAll(h, (n) => n.tagName === 'INPUT').map((n) => n.type), ['checkbox']);
});

test('consent: the click POSTs {step, offer_id, issued_at} as JSON with the link header; the hosted button comes only from a later read', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  advance(h, 4100);
  // The POST's answer; the follow-up read then finds the backend still settling (503), and only the read after it
  // carries the hosted page.
  h.answer({ status: 200, body: { recorded: true } }, { status: 503, body: { error: 'unavailable' } });
  for (const fn of agree(h).listeners.click) fn();
  await settle();
  const post = h.fetches.find((f) => f.init.method === 'POST');
  assert.equal(post.url, `/agenpas/api/p/${PID}/consent`);
  assert.equal(post.init.headers['Content-Type'], 'application/json');
  assert.equal(post.init.headers['X-Agenpas-Link'], TOKEN);
  assert.equal(post.init.credentials, 'omit');
  assert.deepEqual(JSON.parse(post.init.body), { step: 'card_binding', offer_id: OFFER.id, issued_at: OFFER.issued_at });
  assert.equal(post.url.includes(TOKEN) || post.init.body.includes(TOKEN), false);
  assert.match(h.text(), /Thanks\. Getting the secure card page ready/);
  assert.equal(hostedLinks(h).length, 0);
  assert.equal(h.fetches.filter((f) => f.init.method === 'GET').length, 2, 'the page read again at once');
  h.answer({ status: 200, body: view() });
  for (let i = 0; i < 3 && hostedLinks(h).length === 0; i += 1) {
    h.runNext();
    await settle();
  }
  assert.equal(hostedLinks(h).length, 1);
  assert.equal(hostedLinks(h)[0].href, view().action.url);
});

test('consent: a 429 keeps the tick and says to wait; a 409 clears it and asks to read again', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  advance(h, 4100);
  h.answer({ status: 429, body: { error: 'rate_limited', retry_after_seconds: 2 } });
  for (const fn of agree(h).listeners.click) fn();
  await settle();
  assert.equal(checkbox(h).checked, true, 'the tick survives the 429');
  assert.match(h.text(), /Too many tries/);
  assert.equal(agree(h).disabled, true, 'not before the wait');
  h.clock.t += 2100;
  for (const fn of checkbox(h).listeners.change) fn();
  assert.equal(agree(h).disabled, false);
  h.answer({ status: 409, body: { error: 'consent_stale' } });
  for (const fn of agree(h).listeners.click) fn();
  await settle();
  assert.equal(checkbox(h).checked, false);
  assert.match(h.text(), /read the terms again/);
});

test('consent: the approval terms ride on "Getting your approval ready" too', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView({ state: 'locking', screen: 'confirming_total', consent: { ...consentView().consent, step: 'approval' } }) }] });
  h.start();
  await settle();
  assert.match(h.text(), /Getting your approval ready/);
  assert.match(h.text(), /Before you approve, read the/);
  assert.ok(checkbox(h));
});

test('consent: a new offer id on every read does not re-render (the tick and focus stay)', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  const box = checkbox(h);
  tick(h, box);
  h.answer({ status: 200, body: consentView({ consent: { ...consentView().consent, offer: { id: 'offerffffffffffffffffffffffffffff', issued_at: '2026-11-17T12:00:03Z' } } }) });
  h.runNext();
  await settle();
  assert.equal(checkbox(h), box, 'same element');
  assert.equal(checkbox(h).checked, true);
});

test('"not available right now": no button of any kind, polling goes on, the token is kept', async () => {
  const unavailable = view({ screen: 'unavailable', action: null, poll_after_seconds: 15 });
  const h = harness({ answers: [{ status: 200, body: unavailable }] });
  h.start();
  await settle();
  assert.match(h.text(), /This step isn't available right now/);
  assert.equal(findAll(h, (n) => n.tagName === 'A' || n.tagName === 'IFRAME' || n.tagName === 'INPUT').length, 0);
  assert.equal(await calmPace(h, unavailable), 15000);
  assert.equal(h.storage.has(`agenpas:t:${PID}`), true);
});

test('details needed (contact re-entry): go back to the chat, no card button, polling goes on', async () => {
  const needed = view({
    screen: 'details_needed', action: null, poll_after_seconds: 15,
    outcome: { kind: 'details_needed', title: 'Some details are needed', message: 'Your contact details need to be entered again before this purchase can go on. Go back to the chat to continue.', retry_hint: false, outcome_unknown: false },
  });
  const h = harness({ answers: [{ status: 200, body: needed }] });
  h.start();
  await settle();
  assert.match(h.text(), /Go back to the chat to continue/);
  assert.equal(findAll(h, (n) => n.tagName === 'A' || n.tagName === 'INPUT').length, 0);
  assert.equal(await calmPace(h, needed), 15000);
});

// ---- review round 2 ----------------------------------------------------------------------------------------------

function clickAgree(h) { for (const fn of agree(h).listeners.click) fn(); }
// Run one-shot timers (the dwell re-check among them) until the page has made one more read.
async function nextRead(h) {
  const before = h.fetches.length;
  for (let i = 0; i < 5 && h.fetches.length === before; i += 1) {
    if (h.runNext() === null) break;
    await settle();
  }
  await settle();
}
async function readyToAgree(h) {
  tick(h, checkbox(h));
  advance(h, 4100);
  assert.equal(agree(h).disabled, false);
}

test('a client clock 30 min fast: the offer is kept (its age is the page\'s own, not issued_at), and the dwell ends', async () => {
  // The link itself is still good on the page's clock (its expiry is on the same clock as the API's answers).
  const fast = (over = {}) => consentView({ link_expires_at: '2026-11-17T13:30:00.000Z', ...over });
  const h = harness({ answers: [{ status: 200, body: fast() }] });
  h.clock.t = T0 + 30 * 60 * 1000;
  h.start();
  await settle();
  const box = checkbox(h);
  tick(h, box);
  // Two more reads, each with a new offer: same element, tick kept, the FIRST offer is the one sent.
  for (const n of [1, 2]) {
    h.answer({ status: 200, body: fast({ consent: { ...consentView().consent, offer: { id: `offer${n}aaaaaaaaaaaaaaaaaaaaaaaaaaa`, issued_at: '2026-11-17T12:00:0' + n + 'Z' } } }) });
    await nextRead(h);
  }
  assert.equal(checkbox(h), box);
  assert.equal(checkbox(h).checked, true);
  advance(h, 4100);
  assert.equal(agree(h).disabled, false, 'the dwell is over even though issued_at is 30 min "old"');
  h.answer({ status: 200, body: { recorded: true } });
  clickAgree(h);
  await settle();
  assert.equal(JSON.parse(h.fetches.find((f) => f.init.method === 'POST').init.body).offer_id, OFFER.id);
});

test('an offer the page has held 25+ minutes is replaced by the newest one AND re-drawn (tick cleared, dwell restarted)', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  const box = checkbox(h);
  tick(h, box);
  h.clock.t += 26 * 60 * 1000;
  const newer = { id: 'offernewnewnewnewnewnewnewnewnewn', issued_at: '2026-11-17T12:26:00Z' };
  h.answer({ status: 200, body: consentView({ consent: { ...consentView().consent, offer: newer } }) });
  await nextRead(h);
  assert.notEqual(checkbox(h), box, 're-rendered');
  assert.equal(checkbox(h).checked, false);
  tick(h, checkbox(h));
  assert.equal(agree(h).disabled, true, 'the dwell restarted');
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } });
  clickAgree(h);
  await settle();
  assert.equal(JSON.parse(h.fetches.filter((f) => f.init.method === 'POST').pop().init.body).offer_id, newer.id);
});

test('the backend\'s dwell (min_dwell_seconds) is waited out plus a second; without it, 4 s', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView({ consent: { ...consentView().consent, min_dwell_seconds: 6 } }) }] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  h.clock.t += 6500;
  for (const fn of checkbox(h).listeners.change) fn();
  assert.equal(agree(h).disabled, true, '6 s is not yet 6 + 1');
  h.clock.t += 600;
  for (const fn of checkbox(h).listeners.change) fn();
  assert.equal(agree(h).disabled, false);
});

test('400 consent_refused: the newest offer is adopted and the dwell restarts, like a 409', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  const newer = { id: 'offer400400400400400400400400400a', issued_at: '2026-11-17T12:00:09Z' };
  h.answer({ status: 200, body: consentView({ consent: { ...consentView().consent, offer: newer } }) });
  await nextRead(h);
  await readyToAgree(h);
  h.answer({ status: 400, body: { error: 'consent_refused' } });
  clickAgree(h);
  await settle();
  assert.equal(checkbox(h).checked, false);
  assert.match(h.text(), /read the terms again/);
  tick(h, checkbox(h));
  assert.equal(agree(h).disabled, true, 'dwell restarted');
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } });
  clickAgree(h);
  await settle();
  assert.equal(JSON.parse(h.fetches.filter((f) => f.init.method === 'POST').pop().init.body).offer_id, newer.id);
});

test('409 consent_too_soon: the tick is kept and the page waits (not "something changed")', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  await readyToAgree(h);
  h.answer({ status: 409, body: { error: 'consent_too_soon' } });
  clickAgree(h);
  await settle();
  assert.equal(checkbox(h).checked, true);
  assert.equal(/Something changed/.test(h.text()), false);
  assert.match(h.text(), /Just a moment/);
  assert.equal(agree(h).disabled, true);
  h.clock.t += 4100;
  for (const fn of checkbox(h).listeners.change) fn();
  assert.equal(agree(h).disabled, false);
  assert.equal(JSON.parse(h.fetches.filter((f) => f.init.method === 'POST').pop().init.body).offer_id, OFFER.id, 'same offer');
});

test('a guard\'s plain-text 404 on the POST is "not available right now": the token is kept and polling goes on', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  await readyToAgree(h);
  h.answer({ status: 404, text: 'Not found', headers: { 'x-agenpas-guard': 'front' } });
  clickAgree(h);
  await settle();
  assert.match(h.text(), /isn't available right now/);
  assert.equal(/This link isn't valid/.test(h.text()), false);
  assert.equal(h.storage.get(`agenpas:t:${PID}`), TOKEN, 'token kept');
  assert.ok(h.pollTimers().length >= 1, 'still polling');
  // The API's own JSON link_invalid still ends it.
  h.answer({ status: 404, body: { error: 'link_invalid' } });
  for (const fn of checkbox(h).listeners.change) fn();
  clickAgree(h);
  await settle();
  assert.match(h.text(), /This link isn't valid/);
  assert.equal(h.storage.has(`agenpas:t:${PID}`), false);
});

// ---- review round 3: the versions recorded are the versions shown ---------------------------------------------

test('the sentence links the terms and privacy notice without version labels; new versions are a new offer (tick cleared, redrawn)', async () => {
  const versioned = (t, p, over = {}) => consentView({ consent: { ...consentView().consent, terms_version: t, privacy_version: p, ...over } });
  const h = harness({ answers: [{ status: 200, body: versioned('terms-2026-11', 'privacy-2026-11') }] });
  h.start();
  await settle();
  // (the fake DOM joins text nodes with spaces)
  assert.match(h.text().replace(/\s+/g, ' '), /read the terms and the privacy notice ?\./);
  assert.doesNotMatch(h.text(), /version|terms-2026-11|privacy-2026-11/);
  const box = checkbox(h);
  tick(h, box);
  h.answer({ status: 200, body: versioned('terms-2026-12', 'privacy-2026-11', { offer: { id: 'offerv2v2v2v2v2v2v2v2v2v2v2v2v2v2v', issued_at: '2026-11-17T12:00:05Z' } }) });
  await nextRead(h);
  assert.notEqual(checkbox(h), box);
  assert.equal(checkbox(h).checked, false);
  assert.doesNotMatch(h.text(), /version|terms-2026-12/);
  await readyToAgree(h);
  h.answer({ status: 200, body: { recorded: true } });
  clickAgree(h);
  await settle();
  assert.equal(JSON.parse(h.fetches.filter((f) => f.init.method === 'POST').pop().init.body).offer_id, 'offerv2v2v2v2v2v2v2v2v2v2v2v2v2v2v');
});

// ---- the address step behind the terms (A2A; the owner's decision, 11-20) ---------------------------------------

function shippingConsentView(over = {}) {
  return view({
    state: 'routing', screen: 'shipping_address', action: null, poll_after_seconds: 15,
    consent: { step: 'shipping_address', terms_url: 'https://legal.example/terms', privacy_url: 'https://legal.example/privacy', offer: { ...OFFER } },
    ...over,
  });
}

test('address consent: the terms first on the address screen (no address field), and the form only after agreeing', async () => {
  const h = harness({ answers: [{ status: 200, body: shippingConsentView() }] });
  h.start();
  await settle();
  assert.match(h.text(), /Where should we send it\?/);
  assert.match(h.text(), /Before you give your shipping address, read the/);
  assert.deepEqual(findAll(h, (n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').map((n) => n.type || n.tagName), ['checkbox']);
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0, 'no form before the consent');
  await readyToAgree(h);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: addressView(['email', 'postalCode']) });
  clickAgree(h);
  await settle();
  const post = h.fetches.find((f) => f.init.method === 'POST');
  assert.equal(post.url, `/agenpas/api/p/${PID}/consent`);
  assert.deepEqual(JSON.parse(post.init.body), { step: 'shipping_address', offer_id: OFFER.id, issued_at: OFFER.issued_at });
  // The page read again at once and drew the form.
  assert.deepEqual(h.app.all((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').map((n) => n.name), ['email', 'postalCode']);
  assert.equal(findAll(h, (n) => n.tagName === 'INPUT' && n.type === 'checkbox').length, 0);
});

test('address consent: a 409 consent_required on submit goes back to the terms, keeps what was typed, and fills the form again after agreeing', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email', 'postalCode']) }] });
  h.start();
  await settle();
  type(byName(h, 'email'), 'buyer@example.test');
  type(byName(h, 'postalCode'), '94107');
  h.answer({ status: 409, body: { error: 'consent_required' } }, { status: 200, body: shippingConsentView() });
  submit(h);
  await settle();
  // Never the form again without the terms: a waiting card until the read shows them.
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0, 'the stale form is not redrawn');
  assert.match(h.text(), /Checking the terms… This page updates on its own\. What you typed is kept\./);
  assert.equal(/couldn't save|We already have your address/.test(h.text()), false, 'no generic error, not "already have it"');
  await nextRead(h);
  assert.match(h.text(), /Before you give your shipping address, read the/);
  assert.match(h.text(), /Please accept the terms first/);
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0);
  assert.equal([...h.storage.values()].some((v) => v.includes('buyer@example.test')), false, 'never stored');
  await readyToAgree(h);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: addressView(['email', 'postalCode']) });
  clickAgree(h);
  await settle();
  assert.equal(byName(h, 'email').value, 'buyer@example.test', 'what the buyer typed is back');
  assert.equal(byName(h, 'postalCode').value, '94107');
  assert.equal(/Please accept the terms first/.test(h.text()), false, 'the note is gone once agreed');
});

test('address consent: with the gate off the address screen is the form at once (no terms, no checkbox)', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email']) }] });
  h.start();
  await settle();
  assert.deepEqual(h.app.all((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').map((n) => n.name), ['email']);
  assert.equal(/I agree|privacy notice/.test(h.text()), false);
});

test('address: a second 409 consent_required after agreeing again closes the step (no loop); the form never shows without the terms', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email']) }] });
  h.start();
  await settle();
  type(byName(h, 'email'), 'buyer@example.test');
  h.answer({ status: 409, body: { error: 'consent_required' } }, { status: 200, body: addressView(['email']) });
  submit(h);
  await settle();
  // The read shows the form again (backend read and write disagree): still no form without the terms.
  await nextRead(h);
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0);
  assert.match(h.text(), /Checking the terms…/);
  // The terms come; the buyer agrees; the form is back; the write refuses again: closed.
  h.answer({ status: 200, body: shippingConsentView() });
  await nextRead(h);
  await readyToAgree(h);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: addressView(['email']) });
  clickAgree(h);
  await settle();
  assert.equal(byName(h, 'email').value, 'buyer@example.test');
  const posts = () => h.fetches.filter((f) => f.init.method === 'POST' && f.url.endsWith('/shipping-address')).length;
  h.answer({ status: 409, body: { error: 'consent_required' } }, { status: 200, body: addressView(['email']) });
  submit(h);
  await settle();
  assert.equal(posts(), 2);
  assert.match(h.text(), /We can't take your address here any more Go back to the chat\./);
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0);
  await nextRead(h);
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0, 'still closed after a read that shows the form');
  assert.equal(posts(), 2, 'never sent again');
});

test('address: any other 409 (address_not_taken) reads "We can\'t take your address here any more", re-reads, never a retry loop', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email']) }] });
  h.start();
  await settle();
  type(byName(h, 'email'), 'buyer@example.test');
  const reads = () => h.fetches.filter((f) => f.init.method === 'GET').length;
  h.answer({ status: 409, body: { error: 'address_not_taken' } }, { status: 200, body: addressView(['email']) });
  submit(h);
  await settle();
  assert.match(h.text(), /We can't take your address here any more Go back to the chat\./);
  assert.equal(/couldn't save|try again in a moment|We already have your address/.test(h.text()), false);
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0);
  const before = reads();
  await nextRead(h);
  assert.equal(reads(), before + 1, 'the purchase is read again');
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0);
});

test('address: 409 address_not_requested re-reads; a second one closes the step', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email']) }] });
  h.start();
  await settle();
  type(byName(h, 'email'), 'buyer@example.test');
  h.answer({ status: 409, body: { error: 'address_not_requested' } }, { status: 200, body: view() });
  submit(h);
  await settle();
  await nextRead(h);
  assert.match(h.text(), /Add card/, 'the read shows where the purchase is');
  const h2 = harness({ answers: [{ status: 200, body: addressView(['email']) }] });
  h2.start();
  await settle();
  type(byName(h2, 'email'), 'buyer@example.test');
  h2.answer({ status: 409, body: { error: 'address_not_requested' } }, { status: 200, body: addressView(['email']) });
  submit(h2);
  await settle();
  await nextRead(h2);
  h2.answer({ status: 409, body: { error: 'address_not_requested' } }, { status: 200, body: addressView(['email']) });
  submit(h2);
  await settle();
  assert.match(h2.text(), /We can't take your address here any more/);
  assert.equal(findAll(h2, (n) => n.tagName === 'FORM').length, 0);
});

test('address: sent back to the terms but the reads keep showing the form: after 3 such reads and 15 s the step closes (no endless wait)', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email']) }] });
  h.start();
  await settle();
  type(byName(h, 'email'), 'buyer@example.test');
  h.answer({ status: 409, body: { error: 'consent_required' } });
  submit(h);
  await settle();
  const at = [];
  while (at.length < 40 && !/here any more/.test(h.text())) {
    assert.match(h.text(), /Checking the terms…/, `read ${at.length}: still waiting`);
    h.answer({ status: 200, body: addressView(['email']) });
    await nextRead(h);
    at.push(h.clock.t);
  }
  assert.match(h.text(), /We can't take your address here any more Go back to the chat\./);
  assert.deepEqual([at[at.length - 1] - at[0], at[1] - at[0]], [15000, 1000], 'reads a second apart are not three answers');
  assert.equal(findAll(h, (n) => n.tagName === 'FORM').length, 0);
  assert.equal(h.fetches.filter((f) => f.init.method === 'POST').length, 1, 'never sent again');
});

test('address: a read that shows a NEW form starts the "not requested" count again (one stale 409 earlier does not close it)', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['email']) }] });
  h.start();
  await settle();
  type(byName(h, 'email'), 'buyer@example.test');
  // First 409 address_not_requested; the read then shows no form (the step moved on) ...
  h.answer({ status: 409, body: { error: 'address_not_requested' } }, { status: 200, body: view({ state: 'routing', screen: 'preparing', action: null }) });
  submit(h);
  await settle();
  await nextRead(h);
  assert.match(h.text(), /Getting your order ready/);
  // ... and a later read shows a new form: one more 409 now re-reads instead of closing.
  h.answer({ status: 200, body: addressView(['email']) });
  await nextRead(h);
  assert.ok(byName(h, 'email'));
  h.answer({ status: 409, body: { error: 'address_not_requested' } }, { status: 200, body: addressView(['email']) });
  submit(h);
  await settle();
  assert.equal(/We can't take your address here any more/.test(h.text()), false, 'not closed by the earlier count');
  // A second one in a row (no new form between) closes it.
  await nextRead(h);
  h.answer({ status: 409, body: { error: 'address_not_requested' } });
  submit(h);
  await settle();
  assert.match(h.text(), /We can't take your address here any more/);
});

// ---- the amount panel and the line under the step ---------------------------------------------------------------

const byClass = (h, name) => h.app.all((n) => String(n.className).split(' ').includes(name));
const CEILING_RE = /This is the most you're approving, including an allowance for shipping and tax\. The store's final total may be lower\./;
const TOTAL_FIRST = "You'll see the most you're approving before you approve.";
const CSS = fs.readFileSync(path.join(__dirname, '..', 'src', 'agenpas', 'assets', 'app.css'), 'utf8');

test('panel: before the store prices the cart the number is LABELLED the item price, and the step promises no ceiling', async () => {
  const h = harness({ answers: [{ status: 200, body: view() }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'hero-amount').map((n) => n.textContent), ['$18.00']);
  assert.equal(byClass(h, 'hero-label-cap').length, 0);
  assert.deepEqual(byClass(h, 'summary').map((n) => n.className), ['card summary summary-line']);
  assert.match(h.text(), /merchant\.example/);
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ['Item price']);
  assert.deepEqual(byClass(h, 'hero-sub').map((n) => n.textContent), ['Shipping and tax are not in this price.']);
  // The item price is not a ceiling: the ceiling line waits for the quoted total.
  assert.doesNotMatch(h.text(), CEILING_RE);
  // And the card step says one thing under its title: where the card goes.
  assert.equal(byClass(h, 'assure').length, 0);
  assert.equal(h.text().split("payment partner's").length, 2);
});

test('panel: before a quote, every buyer step that shows a line shows the pre-quote one; an approval with no quote shows none', async () => {
  const confirming = view({ state: 'locking', screen: 'confirming_total', action: null });
  const h = harness({ answers: [{ status: 200, body: confirming }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'assure').map((n) => n.textContent), [TOTAL_FIRST]);
  assert.doesNotMatch(h.text(), CEILING_RE);

  const unquoted = view({
    state: 'awaiting_buyer_authorization', screen: 'approve',
    action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
  });
  const h2 = harness({ answers: [{ status: 200, body: unquoted }] });
  h2.start();
  await settle();
  assert.deepEqual(hostedLinks(h2).map((n) => n.textContent), ['Approve']);
  assert.equal(byClass(h2, 'assure').length, 0);
  assert.deepEqual(byClass(h2, 'hero-label').map((n) => n.textContent), ['Item price']);
  // At the approval step itself nothing says "before you approve": the line only says the number leaves them out.
  assert.deepEqual(byClass(h2, 'hero-sub').map((n) => n.textContent), ['Shipping and tax are not included.']);
  assert.doesNotMatch(h2.text(), /before you approve/);
});

test('panel: amounts are drawn in the purchase\'s own currency and its own minor units, never as dollars', async () => {
  const eur = view({
    state: 'awaiting_buyer_authorization', screen: 'approve', currency: 'EUR',
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
  });
  const h = harness({ answers: [{ status: 200, body: eur }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'hero-amount').map((n) => n.textContent), ['€23.49']);
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ["You'll approve up to"]);
  assert.deepEqual(byClass(h, 'hero-sub').map((n) => n.textContent), ['Items €18.00 · Shipping €3.99 · Tax €1.50']);
  assert.deepEqual(hostedLinks(h).map((n) => n.textContent), ['Approve €23.49']);
  assert.doesNotMatch(h.text(), /\$/);

  // A currency with no minor unit: 1800 is 1,800 yen, not 18.00.
  const jpy = view({ currency: 'JPY', quantity: 2 });
  const h2 = harness({ answers: [{ status: 200, body: jpy }] });
  h2.start();
  await settle();
  assert.deepEqual(byClass(h2, 'hero-amount').map((n) => n.textContent.replace(/^[^0-9]+/, '')), ['3,600']);
  assert.deepEqual(byClass(h2, 'hero-label').map((n) => n.textContent), ['Price for 2 items']);
  assert.match(byClass(h2, 'hero-item-meta')[0].textContent, /^Qty 2 · [^0-9]*1,800 each$/);
  assert.doesNotMatch(h2.text(), /\$|18\.00|36\.00/);

  const cop = view({ currency: 'COP', quantity: 1, amounts: { unit_price_minor: 12345 } });
  const pesos = harness({ answers: [{ status: 200, body: cop }] });
  pesos.start();
  await settle();
  assert.match(byClass(pesos, 'hero-amount')[0].textContent, /123\.45/);

  // A browser whose default locale is German still shows the chat card's format: the page never reads it.
  const RealNumberFormat = Intl.NumberFormat;
  function GermanDefault(locale, options) { return new RealNumberFormat(locale === undefined ? 'de-DE' : locale, options); }
  GermanDefault.prototype = RealNumberFormat.prototype;
  const german = harness({ answers: [{ status: 200, body: cop }], intl: Object.assign(Object.create(Intl), { NumberFormat: GermanDefault }) });
  german.start();
  await settle();
  const shown = byClass(german, 'hero-amount')[0].textContent;
  assert.ok(shown.includes(formatPurchaseMoney(12345, 'COP')), shown);
  assert.match(shown, /COP\s123\.45/);
  assert.doesNotMatch(shown, /123,45/);
});

test('panel: a HELD purchase that is not final ("checking with the store") shows no "you\'ll approve" and a dimmed amount', async () => {
  const held = view({
    state: 'awaiting_buyer_authorization', screen: 'outcome_unknown', terminal: false, action: null,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    outcome: { kind: 'checking', title: "We're checking with the store", message: "We're checking with the store — don't try again.", retry_hint: false, outcome_unknown: true },
  });
  const h = harness({ answers: [{ status: 200, body: held }] });
  h.start();
  await settle();
  assert.match(h.text(), /don't try again/);
  assert.equal(byClass(h, 'hero-label-cap').length, 0);
  assert.doesNotMatch(h.text(), /approve up to|approved up to|can't be more than|most you're approving|before you approve/);
  const amount = byClass(h, 'hero-amount');
  assert.deepEqual(amount.map((n) => n.textContent), ['$23.49']);
  assert.match(amount[0].className, /hero-amount-off/);
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ['Maximum']);
  assert.equal(byClass(h, 'assure').length, 0);
  assert.equal(h.app.all((n) => n.tagName === 'BUTTON' || (n.tagName === 'A' && /btn/.test(n.className))).length, 0);
});

test('panel: once quoted, the amount is the quoted total, the amount is said once under its words, and the parts are listed without a sum', async () => {
  const quoted = view({
    state: 'awaiting_buyer_authorization', screen: 'approve',
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
  });
  const h = harness({ answers: [{ status: 200, body: quoted }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'hero-amount').map((n) => n.textContent), ['$23.49']);
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ["You'll approve up to"]);
  // The amount is in the panel once, straight after the words that say what it is.
  const panel = byClass(h, 'summary')[0];
  assert.equal(panel.textContent.split('$23.49').length - 1, 1);
  assert.match(panel.textContent, /You'll approve up to\s*\$23\.49/);
  assert.deepEqual(byClass(h, 'hero-sub').map((n) => n.textContent), ['Items $18.00 · Shipping $3.99 · Tax $1.50']);
  assert.equal(/\+/.test(byClass(h, 'hero-sub')[0].textContent), false);
  assert.deepEqual(hostedLinks(h).map((n) => n.textContent), ['Approve $23.49']);
  assert.match(h.text(), CEILING_RE);
});

test('panel: while the order is placed the cap reads "You approved up to"; a quantity above one shows the unit price', async () => {
  const placing = view({
    state: 'placing', screen: 'placing', action: null, quantity: 2,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 4149, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
  });
  const h = harness({ answers: [{ status: 200, body: placing }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ['You approved up to']);
  assert.match(byClass(h, 'summary')[0].textContent, /You approved up to\s*\$41\.49/);
  assert.deepEqual(byClass(h, 'hero-item-meta').map((n) => n.textContent), ['Qty 2 · $18.00 each']);
  assert.match(byClass(h, 'hero-sub')[0].textContent, /^Items \$36\.00 · /);
});

test('panel: a placed order shows the total charged and neither the cap nor the ceiling line', async () => {
  const done = view({
    state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: 2297, shipping_minor: 399, tax_minor: 150 },
    order: { reference: 'R-1001', status_url: null, total_unparsed: false, reference_withheld: false },
  });
  const h = harness({ answers: [{ status: 200, body: done }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'hero-amount').map((n) => n.textContent), ['$22.97']);
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ['Total charged']);
  assert.equal(byClass(h, 'hero-label-cap').length, 0);
  assert.equal(byClass(h, 'hero-sub').length, 0);
  assert.equal(byClass(h, 'assure').length, 0);
  assert.doesNotMatch(h.text(), /approve up to|approved up to/);
});

test('panel: a placed order whose total could not be read shows no amount in the panel (the result card says where to find it)', async () => {
  const done = view({
    state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    order: { reference: 'R-1001', status_url: null, total_unparsed: true, reference_withheld: false },
  });
  const h = harness({ answers: [{ status: 200, body: done }] });
  h.start();
  await settle();
  assert.equal(byClass(h, 'hero-amount').length, 0);
  assert.match(h.text(), /See your email receipt/);
});

test('panel: a purchase that stopped keeps its amount, dimmed, and claims nothing: no cap, no ceiling line, no added wording', async () => {
  const stopped = view({
    state: 'failed', screen: 'failed', terminal: true, action: null, poll_after_seconds: null,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    outcome: { kind: 'declined', title: 'The approval was declined', message: "Your card issuer didn't approve this purchase, so the order wasn't placed.", retry_hint: true, outcome_unknown: false },
  });
  const h = harness({ answers: [{ status: 200, body: stopped }] });
  h.start();
  await settle();
  const amount = byClass(h, 'hero-amount');
  assert.deepEqual(amount.map((n) => n.textContent), ['$23.49']);
  assert.match(amount[0].className, /hero-amount-off/);
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ['Maximum']);
  assert.equal(byClass(h, 'hero-label-cap').length, 0);
  assert.equal(byClass(h, 'assure').length, 0);
  assert.deepEqual(byClass(h, 'back-hint').map((n) => n.textContent), ['You can go back to the chat to try again.']);
});

test('address: each field is one box named for its field, and a refused field is marked on its box', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['firstName', 'lastName', 'phone']) }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'field').map((n) => n.className), ['field field-firstName', 'field field-lastName', 'field field-phone']);
  // The panel above the long form is the small one. The item price keeps its label and its "shipping and tax" line, in the page and in the stylesheet.
  assert.deepEqual(byClass(h, 'summary').map((n) => n.className), ['card summary summary-line summary-compact']);
  assert.deepEqual(byClass(h, 'hero-label').map((n) => n.textContent), ['Item price']);
  assert.deepEqual(byClass(h, 'hero-sub').map((n) => n.textContent), ['Shipping and tax are not in this price.']);
  assert.deepEqual(byClass(h, 'assure').map((n) => n.textContent), [TOTAL_FIRST]);
  for (const rule of CSS.split('}')) {
    if (/display:\s*none/.test(rule)) assert.doesNotMatch(rule, /hero-(label|sub|amount|cap|store)/, rule.trim());
  }
  const inputs = findAll(h, (n) => n.tagName === 'INPUT');
  inputs[0].value = 'Sam';
  inputs[1].value = 'Buyer';
  inputs[2].value = '12';
  for (const input of inputs) for (const fn of input.listeners.input || []) fn();
  const form = findAll(h, (n) => n.tagName === 'FORM')[0];
  for (const fn of form.listeners.submit || []) fn({ preventDefault() {} });
  await settle();
  assert.deepEqual(byClass(h, 'field-bad').map((n) => n.className), ['field field-phone field-bad']);
  assert.match(h.text(), /Enter a valid phone number\./);
});

test('address: a closed step and the "Checking the terms…" card carry no line about the total', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['firstName']) }] });
  h.start();
  await settle();
  const input = findAll(h, (n) => n.tagName === 'INPUT')[0];
  input.value = 'Sam';
  for (const fn of input.listeners.input || []) fn();
  const submitForm = () => {
    const form = findAll(h, (n) => n.tagName === 'FORM')[0];
    for (const fn of form.listeners.submit || []) fn({ preventDefault() {} });
  };
  // Sent back to the terms once: the "Checking the terms…" card, with no line under it.
  h.answer({ status: 409, body: { error: 'consent_required' } });
  submitForm();
  await settle();
  assert.match(h.text(), /Checking the terms…/);
  assert.equal(byClass(h, 'assure').length, 0);
});

test('address: "We can\'t take your address here any more" carries no line about the total', async () => {
  const h = harness({ answers: [{ status: 200, body: addressView(['firstName']) }] });
  h.start();
  await settle();
  const input = findAll(h, (n) => n.tagName === 'INPUT')[0];
  input.value = 'Sam';
  for (const fn of input.listeners.input || []) fn();
  h.answer({ status: 409, body: { error: 'address_not_taken' } });
  const form = findAll(h, (n) => n.tagName === 'FORM')[0];
  for (const fn of form.listeners.submit || []) fn({ preventDefault() {} });
  await settle();
  assert.match(h.text(), /We can't take your address here any more/);
  assert.equal(byClass(h, 'assure').length, 0);
});

test('card: "Pay with Visa ending 4242" on the approval screen and "Paid with" once the order is placed', async () => {
  const approve = view({
    state: 'awaiting_buyer_authorization', screen: 'approve',
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
    payment_card: { label: 'Visa', last4: '4242' },
  });
  const h = harness({ answers: [{ status: 200, body: approve }] });
  h.start();
  await settle();
  assert.match(h.text(), /Pay with Visa ending 4242/);

  const done = view({
    state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: 2349, shipping_minor: 399, tax_minor: 150 },
    order: { reference: '#1001', status_url: null }, payment_card: { label: 'Visa', last4: '4242' },
  });
  const h2 = harness({ answers: [{ status: 200, body: done }] });
  h2.start();
  await settle();
  assert.match(h2.text(), /Paid with Visa ending 4242/);
});

test('card: no card line without one, or with a malformed one', async () => {
  for (const paymentCard of [undefined, { label: 'Visa' }, { label: 'Visa', last4: '42' }, { label: 7, last4: '4242' }]) {
    const approve = view({
      state: 'awaiting_buyer_authorization', screen: 'approve',
      action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
      ...(paymentCard ? { payment_card: paymentCard } : {}),
    });
    const h = harness({ answers: [{ status: 200, body: approve }] });
    h.start();
    await settle();
    assert.doesNotMatch(h.text(), /Pay with|ending/, JSON.stringify(paymentCard));
    assert.match(h.text(), /Approve your purchase/);
  }
});

test('checkout header names the assistant only while the authenticated view supplies a name', async () => {
  const h = harness({ answers: [
    { status: 200, body: view({ agent_display_name: 'Example Assistant' }) },
    { status: 200, body: view() },
  ] });
  h.start();
  assert.equal(h.assistant.hidden, true);
  await settle();
  assert.equal(h.assistant.hidden, false);
  assert.equal(h.assistantName.textContent, 'Example Assistant');
  h.runNext();
  await settle();
  assert.equal(h.assistant.hidden, true);
  assert.equal(h.assistantName.textContent, '');
});

test('checkout header draws a named assistant as text and clears it on an expired link', async () => {
  const name = '<img src=x onerror=alert(1)>';
  const h = harness({ answers: [{ status: 200, body: view({ agent_display_name: name }) }, { status: 410, body: {} }] });
  h.start();
  await settle();
  assert.equal(h.assistantName.textContent, name);
  assert.equal(h.assistantName.children.length, 0);
  h.runNext();
  await settle();
  assert.equal(h.assistant.hidden, true);
  assert.equal(h.assistantName.textContent, '');
});

// ---- the product image ---------------------------------------------------------------------------------------

const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]);
const imagesIn = (h) => h.app.all((n) => n.tagName === 'IMG');
const slotsIn = (h) => h.app.all((n) => n.className === 'hero-item-image');

test('product image: asked once with the link header, drawn as a data: URL in place, never re-rendering the page', async () => {
  let release;
  const wait = new Promise((r) => { release = r; });
  const h = harness({
    answers: [{ status: 200, body: view({ product_image: true }) }, { status: 200, body: view({ product_image: true }) }],
    imageAnswers: [{ status: 200, type: 'image/jpeg', bytes: JPEG_BYTES, wait }],
  });
  h.start();
  await settle();
  const summaryBefore = h.app.children[0];
  assert.ok(summaryBefore, 'the page is drawn before the image arrives');
  assert.equal(slotsIn(h).length, 1);
  assert.equal(imagesIn(h).length, 0);
  release();
  await settle();
  assert.equal(h.imageFetches.length, 1);
  assert.equal(h.imageFetches[0].url, `/agenpas/api/p/${PID}/image`);
  assert.equal(h.imageFetches[0].init.headers['X-Agenpas-Link'], TOKEN);
  assert.equal(h.imageFetches[0].init.headers.Accept, 'image/jpeg, image/png, image/webp');
  assert.equal(h.imageFetches[0].init.credentials, 'omit');
  const imgs = imagesIn(h);
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].src, `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
  assert.equal(imgs[0].alt, '');
  assert.equal(h.app.children[0], summaryBefore, 'filled in place: the summary was not rebuilt');
  // The next poll (unchanged view): no second image request, the image stays.
  h.runNext();
  await settle();
  assert.equal(h.imageFetches.length, 1);
  assert.equal(imagesIn(h).length, 1);
});

test('product image: a later re-render draws the image it already has, without asking again', async () => {
  const h = harness({
    answers: [{ status: 200, body: view({ product_image: true }) },
      { status: 200, body: view({ product_image: true, screen: 'approve', state: 'awaiting_buyer_authorization' }) }],
    imageAnswers: [{ status: 200, type: 'image/jpeg', bytes: JPEG_BYTES }],
  });
  h.start();
  await settle();
  h.runNext();
  await settle();
  assert.equal(h.imageFetches.length, 1);
  assert.equal(imagesIn(h).length, 1);
});

test('product image: none without the flag; a 404, a wrong type or an empty body shows no image and no empty slot', async () => {
  const none = harness({ answers: [{ status: 200, body: view() }] });
  none.start();
  await settle();
  assert.equal(none.imageFetches.length, 0);
  assert.equal(slotsIn(none).length, 0);
  for (const answer of [
    { status: 404, type: 'application/json', bytes: Buffer.from('{"error":"no_image"}') },
    { status: 500, type: 'image/jpeg', bytes: JPEG_BYTES },  // image bytes, but not a 200
    { status: 200, type: 'image/svg+xml', bytes: Buffer.from('<svg/>') },
    { status: 200, type: 'text/html', bytes: Buffer.from('<html></html>') },
    { status: 200, type: 'image/jpeg', bytes: Buffer.alloc(0) },
    { status: 200, type: 'image/jpeg', bytes: Buffer.concat([JPEG_BYTES, Buffer.alloc(2 * 1024 * 1024)]) },
  ]) {
    const h = harness({ answers: [{ status: 200, body: view({ product_image: true }) }], imageAnswers: [answer] });
    h.start();
    await settle();
    assert.equal(h.imageFetches.length, 1);
    assert.equal(imagesIn(h).length, 0, answer.type);
    assert.equal(slotsIn(h).length, 0, answer.type);
    assert.equal(h.app.all((n) => n.className === 'hero-item-with-image' || n.className === 'hero-item hero-item-with-image').length, 0);
    // Never asked again on later polls.
    h.answer({ status: 200, body: view({ product_image: true, screen: 'approve' }) });
    h.runNext();
    await settle();
    assert.equal(h.imageFetches.length, 1);
  }
});

test('product image: a re-render while the image is on its way does not ask again, and the image lands in the new slot', async () => {
  let release;
  const wait = new Promise((r) => { release = r; });
  const h = harness({
    answers: [{ status: 200, body: view({ product_image: true }) },
      { status: 200, body: view({ product_image: true, screen: 'approve', state: 'awaiting_buyer_authorization' }) }],
    imageAnswers: [{ status: 200, type: 'image/jpeg', bytes: JPEG_BYTES, wait }],
  });
  h.start();
  await settle();
  h.runNext();  // the changed view: a re-render while the image is still loading
  await settle();
  assert.equal(h.imageFetches.length, 1);
  release();
  await settle();
  assert.equal(h.imageFetches.length, 1);
  assert.equal(imagesIn(h).length, 1);
});

test('product image: an image the browser cannot draw removes its slot and the item goes back to no image', async () => {
  const h = harness({
    answers: [{ status: 200, body: view({ product_image: true }) }],
    imageAnswers: [{ status: 200, type: 'image/jpeg', bytes: JPEG_BYTES }],
  });
  h.start();
  await settle();
  const [img] = imagesIn(h);
  assert.ok(img);
  img.onerror();
  assert.equal(slotsIn(h).length, 0);
  assert.equal(h.app.all((n) => /hero-item-with-image/.test(n.className)).length, 0);
  assert.equal(h.app.all((n) => n.className === 'hero-item').length, 1);
});


// ---- the card choice (AGENPAS_CARD_PICKER_ENABLED): the exact body, one POST, the labels ---------------------------

const H_NEWEST = 'a'.repeat(24);
const H_OLDER = 'b'.repeat(24);

function choiceView(over = {}) {
  return view({
    state: 'locking', screen: 'choose_card', action: null,
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    card_choice: {
      confirmed: false,
      cards: [
        { handle: H_NEWEST, label: 'Visa', last4: '4242', added_on: '2026-11-20', selected: true },
        { handle: H_OLDER, label: 'Visa', last4: '1881', added_on: '2026-10-02', selected: false },
      ],
    },
    ...over,
  });
}

const buttons = (h, text) => h.app.all((n) => n.tagName === 'BUTTON' && n.textContent.includes(text));
const click = (node) => (node.listeners.click || []).forEach((fn) => fn({ preventDefault() {} }));
const radio = (h, value) => h.app.all((n) => n.tagName === 'INPUT' && n.value === value)[0];
const cardPosts = (h) => h.fetches.filter((f) => /\/card-choice$/.test(f.url));

test('card choice: Approve posts exactly the selected card\'s {handle}, once, with the link header', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView() }, { status: 200, body: choiceView({ card_choice: { ...choiceView().card_choice, confirmed: true } }) }] });
  h.start();
  await settle();
  const [approve] = buttons(h, 'Approve $23.49');
  assert.ok(approve, h.text());
  click(approve);
  click(approve);  // a double click: still one POST
  await settle();
  const posts = cardPosts(h);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].init.method, 'POST');
  assert.equal(posts[0].init.headers['X-Agenpas-Link'], TOKEN);
  assert.deepEqual(JSON.parse(posts[0].init.body), { handle: H_NEWEST });
  assert.match(h.text(), /Getting the secure page ready/);
});

test('card choice: Change, the other card, Use this card: Approve posts exactly that card', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView() }, { status: 200, body: choiceView() }] });
  h.start();
  await settle();
  click(buttons(h, 'Change')[0]);
  const other = radio(h, H_OLDER);
  other.checked = true;
  (other.listeners.change || []).forEach((fn) => fn());
  click(buttons(h, 'Use this card')[0]);
  assert.match(h.text(), /Visa ending 1881/);
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(JSON.parse(cardPosts(h)[0].init.body), { handle: H_OLDER });
});

test('card choice: "Add a new card" posts exactly {new_card: true}, once; then the card page wait, and no Change', async () => {
  const asked = choiceView({ card_choice: { ...choiceView().card_choice, new_card: true } });
  const h = harness({ answers: [{ status: 200, body: choiceView() }, { status: 200, body: asked }] });
  h.start();
  await settle();
  click(buttons(h, 'Change')[0]);
  const add = radio(h, 'new');
  assert.ok(add, 'the picker offers "Add a new card"');
  add.checked = true;
  (add.listeners.change || []).forEach((fn) => fn());
  const [use] = buttons(h, 'Add a new card').filter((b) => b.className.includes('btn-primary'));
  click(use);
  click(use);
  assert.deepEqual(h.app.all((n) => n.type === 'radio').map((n) => n.disabled), [true, true, true], 'nothing is picked meanwhile');
  assert.deepEqual(inBar(h), ['Adding…']);
  assert.equal(buttons(h, 'Adding…')[0].disabled, true);
  const moved = [];
  h.window.scrollTo = (x, y) => moved.push([x, y]);
  await settle();
  assert.deepEqual(moved, [[0, 0]], 'the card step is read from its top');
  const posts = cardPosts(h);
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].init.body), { new_card: true });
  assert.match(h.text(), /Add a card You'll enter it on our payment partner's secure page\. Getting the secure card page ready/);
  assert.doesNotMatch(h.text(), /Approve your purchase|A new card/, 'never back to the payment step');
  assert.equal(buttons(h, 'Change').length, 0);
});

test('card choice: once the backend says a new card was asked for, no Change and the card page wait', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView({ card_choice: { ...choiceView().card_choice, new_card: true } }) }] });
  h.start();
  await settle();
  assert.equal(buttons(h, 'Change').length, 0);
  assert.equal(buttons(h, 'Approve').length, 0);
  assert.match(h.text(), /Getting the secure card page ready/);
});

test('card choice: a refused new-card POST says so in its own words, never "Your saved cards changed"', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView() }, { status: 409, body: { error: 'card_choice_not_offered' } },
    { status: 200, body: choiceView() }] });
  h.start();
  await settle();
  click(buttons(h, 'Change')[0]);
  const add = radio(h, 'new');
  add.checked = true;
  (add.listeners.change || []).forEach((fn) => fn());
  click(buttons(h, 'Add a new card').filter((b) => b.className.includes('btn-primary'))[0]);
  await settle();
  assert.match(h.text(), /We couldn't start adding a new card/);
  assert.doesNotMatch(h.text(), /Your saved cards changed/);
});

// ---- the approval popup after the card choice (staging run-through 11-27) -------------------------------------------
//
// Desktop: the card choice's Approve opens the popup inside the buyer's tap, and the approval page is loaded into it as
// soon as a read carries it: no second "Continue to the secure page" tap. The popup is closed once the step is over.

const APPROVE_URL = 'https://pay.partner.example/approve?s=2';

function approvalView(over = {}) {
  return view({
    state: 'awaiting_buyer_authorization', screen: 'approve',
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    action: { kind: 'approval', url: APPROVE_URL, expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
    ...over,
  });
}

// As a browser does: window.open('', name) hands back the window of that name while it is open, without loading
// anything in it. `opened`: the new windows only; `calls`: every call. Each window records EVERY load (`replaces`; `replaced`
// is the last) and each focus.
// AS CHROME DOES IT (measured 2026-12-24, two local origins). A window opened from the page's hidden frame has the frame as its
// `opener`: it is found again by its name FROM THE FRAME, which brings it in front (`inFront` counts that), it can be loaded and
// closed, and `focus()` does nothing (`focused` counts how often it was asked). Looked for by that name from the page itself, it
// would get the page as its opener: never allowed here. A window opened from the page (`frame: false`: no such frame; 'refuses': no window from it) has its
// `opener` cut by the page. From then on one that shows another origin's page is not ours to steer: loading it anew throws,
// whichever way, `close()` and `focus()` do nothing, and its name finds it no more (a new window opens). While it is still the empty
// one we opened, all of that works, and only then can its document be read. A page arrives as soon as it is loaded, or with `slow`
// when the test sets the window's `onItsWay` to false. `safari`: as its engine does it, a window opened EMPTY says `closed` as soon as
// the partner's page is loaded into it, though the buyer sees that page.
const OPENING_URL = 'https://agenpas.example/agenpaz/opening';
function popupRecorder({ slow = false, frame = true, safari = false } = {}) {
  const opened = [];
  const calls = [];
  const named = new Map();
  const openBy = (from) => (url, name, features) => {
    calls.push({ url, name, features, from });
    if (from === 'frame' && frame === 'refuses') return null;
    const live = name ? named.get(name) : null;
    assert.ok(!(live && live.opener === 'frame' && from === 'page'), "the page would become the opener of the partner's window");
    if (live && !live.closed && live.ours()) { live.inFront += 1; return live; }
    const load = (u) => {
      if (!w.ours()) throw Object.assign(new Error('The current window does not have permission to navigate the target frame'), { name: 'SecurityError' });
      w.location.replaced = u;
      w.location.replaces.push(u);
      w.onItsWay = slow;
      if (safari && url === '') w.closed = true;
    };
    const doc = { title: '', body: { textContent: '' } };
    const w = {
      closed: false, closeAsked: false, opener: from, onItsWay: false, focused: 0, inFront: 0,
      get document() {
        if (w.location.replaced !== null && !w.onItsWay) throw Object.assign(new Error('Blocked a frame from accessing a cross-origin frame'), { name: 'SecurityError' });
        return doc;
      },
      location: { replaced: null, replaces: [], replace: load, set href(u) { load(u); } },
      ours: () => w.location.replaced === null || w.onItsWay || w.opener !== null,
      close() { w.closeAsked = true; if (w.ours()) w.closed = true; },
      focus() { w.focused += 1; },
    };
    if (name) named.set(name, w);
    opened.push({ url, name, features, w });
    return w;
  };
  const open = openBy('page');
  if (frame) open.fromFrame = openBy('frame');
  return { opened, calls, open, named };
}

const confirmedChoice = () => choiceView({ card_choice: { ...choiceView().card_choice, confirmed: true } });

test('approval popup: Approve opens it in the tap, the approval page fills it with no second tap, and it closes once placing', async () => {
  const pop = popupRecorder();
  const h = harness({
    desktop: true, open: pop.open,
    answers: [{ status: 200, body: choiceView() }, { status: 200, body: confirmedChoice() }, { status: 200, body: approvalView() },
      { status: 200, body: view({ state: 'paying', screen: 'placing', action: null }) }],
  });
  h.start();
  await settle();
  click(buttons(h, 'Approve $23.49')[0]);
  // Inside the tap, before the POST has answered: one popup, ours, blank, saying it is getting ready, not opened by this page itself.
  assert.equal(pop.opened.length, 1);
  assert.equal(pop.opened[0].url, OPENING_URL);
  assert.equal(pop.opened[0].w.opener, 'frame');
  assert.match(pop.opened[0].w.document.body.textContent, /Getting the secure page ready/);
  await settle();
  assert.equal(pop.opened[0].w.location.replaced, null, 'nothing loaded before the approval page exists');
  h.runNext();  // the next read: the approval page
  await settle();
  assert.equal(pop.opened[0].w.location.replaced, APPROVE_URL, 'loaded into the same popup, no second tap');
  assert.equal(pop.opened.length, 1, 'never a second window');
  assert.match(h.text(), /Waiting for your approval/);
  assert.equal(pop.opened[0].w.closeAsked, false);
  h.runNext();  // the order is being placed: the approval step is over
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, true, 'the partner page is closed for the buyer');
});

test('approval popup: a refused card choice, an ended purchase, or the wait running out closes the one opened in the tap', async () => {
  const cases = [
    { name: 'refused', after: [{ status: 409, body: { error: 'card_choice_not_offered' } }, { status: 200, body: choiceView() }] },
    { name: 'failed', after: [{ status: 200, body: confirmedChoice() }, { status: 200, body: view({ state: 'failed', screen: 'failed', terminal: true, action: null }) }] },
    { name: 'unavailable', after: [{ status: 200, body: confirmedChoice() }, { status: 200, body: view({ state: 'locking', screen: 'unavailable', action: null }) }] },
  ];
  for (const c of cases) {
    const pop = popupRecorder();
    const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: choiceView() }, ...c.after] });
    h.start();
    await settle();
    click(buttons(h, 'Approve $23.49')[0]);
    await settle();
    if (c.name !== 'refused') { h.runNext(); await settle(); }
    assert.equal(pop.opened[0].w.closeAsked, true, c.name);
    assert.equal(pop.opened[0].w.location.replaced, null, c.name);
  }
  // The wait runs out (3 minutes) while the total is still being confirmed: closed, and a later approval page is
  // offered by its button, never loaded on its own.
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: choiceView() }, { status: 200, body: confirmedChoice() },
    { status: 200, body: view({ state: 'locking', screen: 'confirming_total', action: null }) }, { status: 200, body: approvalView() }] });
  h.start();
  await settle();
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  h.clock.t += 181000;
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, true);
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.location.replaced, null);
  assert.ok(h.app.all((n) => n.tagName === 'A' && n.href === APPROVE_URL).length === 1, 'the button is the way there again');
});

test('approval popup: mobile, a blocked popup, a new card, or embed mode keep the approval page behind its button', async () => {
  // Mobile: no window is opened in the tap.
  const mobile = popupRecorder();
  const m = harness({ open: mobile.open, answers: [{ status: 200, body: choiceView() }, { status: 200, body: confirmedChoice() }, { status: 200, body: approvalView() }] });
  m.start();
  await settle();
  click(buttons(m, 'Approve $23.49')[0]);
  await settle();
  m.runNext();
  await settle();
  assert.equal(mobile.opened.length, 0);
  assert.match(m.text(), /Continue to the secure page/);
  // A blocked popup (window.open answers null): the button, as before.
  const b = harness({ desktop: true, open: () => null, answers: [{ status: 200, body: choiceView() }, { status: 200, body: confirmedChoice() }, { status: 200, body: approvalView() }] });
  b.start();
  await settle();
  click(buttons(b, 'Approve $23.49')[0]);
  await settle();
  b.runNext();
  await settle();
  assert.match(b.text(), /Continue to the secure page/);
  // "Add card": the next step is the card page, not the approval: nothing opened in the tap.
  const nc = popupRecorder();
  const n = harness({ desktop: true, open: nc.open, answers: [{ status: 200, body: choiceView() }, { status: 200, body: choiceView({ card_choice: { ...choiceView().card_choice, new_card: true } }) }] });
  n.start();
  await settle();
  click(buttons(n, 'Change')[0]);
  const add = radio(n, 'new');
  add.checked = true;
  (add.listeners.change || []).forEach((fn) => fn());
  click(buttons(n, 'Add a new card').filter((x) => x.className.includes('btn-primary'))[0]);
  await settle();
  assert.equal(nc.opened.length, 0);
  // Embed mode: the approval is framed on this page, so the popup opened in the tap is closed, never filled.
  const em = popupRecorder();
  const e = harness({ desktop: true, open: em.open, answers: [{ status: 200, body: choiceView() }, { status: 200, body: confirmedChoice() },
    { status: 200, body: approvalView({ action: { ...approvalView().action, open_mode: 'embed' } }) }] });
  e.start();
  await settle();
  click(buttons(e, 'Approve $23.49')[0]);
  await settle();
  e.runNext();
  await settle();
  assert.equal(em.opened[0].w.closeAsked, true);
  assert.equal(em.opened[0].w.location.replaced, null);
});

test('hosted popups: the card page closes once the card is in; never on "not available right now" while the buyer may be there', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: view() },
    { status: 200, body: view({ state: 'locking', screen: 'unavailable', action: null }) },
    { status: 200, body: choiceView() }] });
  h.start();
  await settle();
  const link = h.app.all((n) => n.tagName === 'A' && n.href === 'https://pay.partner.example/bind?s=1')[0];
  assert.ok(link, h.text());
  click(link);
  assert.equal(pop.opened.length, 1);
  assert.equal(pop.opened[0].w.location.replaced, 'https://pay.partner.example/bind?s=1');
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, false, 'kept: "not available" does not say the step moved on');
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, true, 'closed: the card is in, the choice is on screen');
});

// ---- the card page after its terms (Peng 12-07) ---------------------------------------------------------------------
//
// Desktop: "Agree and continue" on "Add a card" opens the popup inside that tap, and the card page is loaded into it as
// soon as a read carries it: no "Add card" tap. Mobile, a blocked popup and embed mode keep the button.

const BIND_URL = 'https://pay.partner.example/bind?s=1';

function agreeToCardTerms(h) {
  tick(h, checkbox(h));
  advance(h, 4100);
  click(agree(h));
}

test('card terms: Agree and continue opens the popup in the tap, the card page fills it with no second tap, and it closes once the card is in', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  const before = h.fetches.length;
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: view() }, { status: 200, body: choiceView() });
  agreeToCardTerms(h);
  // Inside the tap: one popup, ours, blank, saying it is getting ready, not opened by this page itself; only the consent POST has started.
  assert.equal(pop.opened.length, 1);
  assert.equal(pop.opened[0].url, OPENING_URL);
  assert.match(pop.opened[0].name, /^agenpas_hosted_\w{8,}$/);
  assert.equal(pop.opened[0].w.opener, 'frame');
  assert.match(pop.opened[0].w.document.body.textContent, /Getting the secure page ready/);
  assert.equal(h.fetches.length - before, 1);
  assert.equal(pop.opened[0].w.location.replaced, null, 'nothing loaded before the card page exists');
  await settle();  // the terms are recorded, and the read at once carries the card page
  assert.equal(pop.opened[0].w.location.replaced, BIND_URL, 'loaded into the same popup, no second tap');
  assert.equal(pop.opened.length, 1, 'never a second window');
  assert.match(h.text(), /Waiting for your card/);
  assert.equal(buttons(h, 'Add card').length + hostedLinks(h).filter((a) => a.textContent === 'Add card').length, 0);
  h.runNext();  // the card is in: the choice is on screen
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, true, 'the card page is closed for the buyer');
});

test('card terms: "Open the secure page again" while the card page is open brings it forward and never loads it again', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: view() });
  agreeToCardTerms(h);
  await settle();
  const w = pop.opened[0].w;
  assert.deepEqual(w.location.replaces, [BIND_URL]);
  assert.equal(w.focused, 1, 'asked to come forward when it is filled');
  const again = hostedLinks(h).filter((a) => a.textContent === 'Open the secure page again')[0];
  assert.ok(again, h.text());
  click(again);
  click(hostedLinks(h).filter((a) => a.textContent === 'Open the secure page again')[0]);
  assert.deepEqual(w.location.replaces, [BIND_URL], 'the single-use card session is loaded once');
  assert.deepEqual([w.inFront, w.focused], [2, 3], 'brought in front at each press');
  assert.deepEqual([pop.opened.length, w.closeAsked], [1, false]);
  assert.match(h.text(), /Waiting for your card/);
  // Closed by the buyer: the button opens a fresh window and loads the page there (the backend decides if it is still good).
  w.closed = true;
  click(hostedLinks(h).filter((a) => a.textContent === 'Open the secure page again')[0]);
  assert.equal(pop.opened.length, 2);
  assert.deepEqual(pop.opened[1].w.location.replaces, [BIND_URL]);
});

// The buyer added a Mastercard on the first card page; the backend asks for it once more, on another page.
const AGAIN_URL = 'https://pay.partner.example/bind?s=again';
const againView = () => view({ card_again: true, action: { ...view().action, url: AGAIN_URL } });

test('card asked again: the finished card page closes, the page says why, and only its button opens the new page', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: view() }, { status: 200, body: againView() },
    { status: 200, body: { ...againView(), poll_after_seconds: 6 } }, { status: 200, body: choiceView() }] });
  h.start();
  await settle();
  click(hostedLinks(h).filter((a) => a.textContent === 'Add card')[0]);
  assert.match(h.text(), /Waiting for your card/);
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, true, 'the first page is over');
  assert.match(h.text(), /Add your Mastercard once more/);
  assert.match(h.text(), /one-time setup/);
  assert.match(h.text(), /You haven't been charged/);
  assert.doesNotMatch(h.text(), /Waiting for your card/);
  assert.equal(pop.opened.length, 1, 'nothing opens by itself');
  click(hostedLinks(h).filter((a) => a.textContent === 'Set up my Mastercard')[0]);
  assert.deepEqual(pop.opened[1].w.location.replaces, [AGAIN_URL]);
  h.runNext();  // a later read of the same request leaves the wait and the open page alone
  await settle();
  assert.match(h.text(), /Waiting for your card/);
  assert.equal(pop.opened[1].w.closeAsked, false);
  h.runNext();
  await settle();
  assert.equal(pop.opened[1].w.closeAsked, true, 'closed once the card is in');
});

test('card not added: the failed card page closes, the page says so, and each new page is offered by its own button', async () => {
  const pop = popupRecorder();
  const retryView = (n) => view({ card_retry: true, action: { ...view().action, url: `${AGAIN_URL}${n}` } });
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: view() }, { status: 200, body: retryView(2) },
    { status: 200, body: retryView(3) }] });
  h.start();
  await settle();
  click(hostedLinks(h).filter((a) => a.textContent === 'Add card')[0]);
  for (const n of [2, 3]) {
    h.runNext();
    await settle();
    assert.equal(pop.opened[n - 2].w.closeAsked, true, 'the failed page is over');
    assert.match(h.text(), /Your card wasn't added/);
    assert.match(h.text(), /Try again and create a passkey when you're asked, or press "Link passkey" if you see it\. If you weren't asked, use a different card\./);
    assert.match(h.text(), /You haven't been charged/);
    assert.doesNotMatch(h.text(), /Waiting for your card/);
    assert.equal(pop.opened.length, n - 1, 'nothing opens by itself');
    click(hostedLinks(h).filter((a) => a.textContent === 'Add card')[0]);
    assert.deepEqual(pop.opened[n - 1].w.location.replaces, [`${AGAIN_URL}${n}`]);
  }
});

test('card not added: another browser is offered with this page\'s own link to copy, in an agent\'s app too', async () => {
  for (const search of ['', '?in_app=1']) {
    const h = harness({ search, answers: [{ status: 200, body: view({ card_retry: true, action: { ...view().action, url: AGAIN_URL } }) }] });
    h.start();
    await settle();
    assert.equal(inAppOpen(h), null, 'one offer on this step, not two');
    assert.equal(sheets(h).length, 0, 'no sheet until tapped');
    click(buttons(h, 'Open in another browser')[0]);
    const sheet = sheets(h)[0];
    const [input] = sheet.all((n) => n.tagName === 'INPUT');
    const [go] = sheet.all((n) => n.tagName === 'A');
    assert.equal(input.value, `https://agenpas.example/agenpas/p/${PID}#t=${TOKEN}`);
    assert.match(sheet.textContent, /paste it into a browser you haven’t added this card in/);
    assert.match(sheet.textContent, /for this purchase only/);
    // A tab opened from here would be this same browser: only the link to copy is offered.
    assert.equal(go.hidden, true);
    assert.ok(!go.href);
    assert.equal(h.location.assigned, undefined);
  }
});

test('another browser is offered only where a card was not added', async () => {
  for (const body of [view(), againView(), choiceView()]) {
    const h = harness({ answers: [{ status: 200, body }] });
    h.start();
    await settle();
    assert.equal(buttons(h, 'Open in another browser').length, 0);
  }
});

test('card asked again on a phone: the wait on the first page gives way to the new button', async () => {
  const h = harness({ answers: [{ status: 200, body: view() }, { status: 200, body: againView() }] });
  h.start();
  await settle();
  click(hostedLinks(h).filter((a) => a.textContent === 'Add card')[0]);
  assert.match(h.text(), /Waiting for your card/);
  h.runNext();
  await settle();
  const link = hostedLinks(h).filter((a) => a.textContent === 'Set up my Mastercard')[0];
  assert.equal(link && link.href, AGAIN_URL, h.text());
});

test('a re-issued session (same kind, new URL) gets a window of its own by its button; the same URL is not loaded again', async () => {
  const pop = popupRecorder();
  const BIND_B = 'https://pay.partner.example/bind?s=2';
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: view() },
    { status: 200, body: view({ action: { ...view().action, url: BIND_B } }) }] });
  h.start();
  await settle();
  click(hostedLinks(h).filter((a) => a.textContent === 'Add card')[0]);
  const w = pop.opened[0].w;
  assert.deepEqual(w.location.replaces, [BIND_URL]);
  h.runNext();  // the first session expired: the next read carries a new one of the same kind
  await settle();
  const again = () => hostedLinks(h).filter((a) => a.href === BIND_B)[0];
  assert.ok(again(), h.text());
  click(again());
  assert.deepEqual(pop.opened.map((o) => o.w.location.replaces), [[BIND_URL], [BIND_B]], 'the new session is loaded, once');
  assert.deepEqual([w.closeAsked, new Set(pop.opened.map((o) => o.name)).size], [true, 2]);
  click(again());
  assert.deepEqual([pop.opened.length, w.inFront, pop.opened[1].w.inFront], [2, 0, 1], 'and then only brought forward');
});

// ---- the frame that the partner's windows are opened from ---------------------------------------------------------------

async function cardWindow(options = {}) {
  const pop = popupRecorder(options);
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: view() }] });
  h.start();
  await settle();
  const press = () => { h.answer({ status: 200, body: view() }); click(hostedLinks(h)[0]); };
  press();
  return { h, pop, w: pop.opened[0].w, press };
}

test('the partner\'s windows are opened from one hidden, empty frame of the page, which stays when the page is drawn again', async () => {
  const { h, pop, w } = await cardWindow();
  const frames = h.document.body.children.filter((n) => n.tagName === 'IFRAME');
  assert.equal(frames.length, 1);
  assert.deepEqual([frames[0].hidden, frames[0].src, frames[0].getAttribute('src')], [true, undefined, undefined]);
  assert.equal(frames[0].getAttribute('sandbox'), undefined, 'the windows opened from it would be sandboxed too');
  h.runNext();
  await settle();
  assert.deepEqual(h.document.body.children.filter((n) => n.tagName === 'IFRAME'), frames);
  assert.equal(h.app.all((n) => n.tagName === 'IFRAME').length, 0);
  assert.deepEqual([w.opener, pop.calls.map((c) => c.from)], ['frame', ['frame']]);
});

test('no window from the frame (none there, or the browser refuses it one): the page opens it itself, cuts its opener, and the button never loads the card page again', async () => {
  for (const [frame, froms] of [[false, ['page']], ['refuses', ['frame', 'page']]]) {
    const { pop, w, press } = await cardWindow({ frame });
    assert.deepEqual([w.opener, pop.calls.map((c) => c.from), w.location.replaces], [null, froms, [BIND_URL]]);
    press();
    press();
    assert.deepEqual([pop.opened.length, pop.calls.length, w.focused, w.location.replaces.length, w.closeAsked], [1, froms.length, 3, 1, false]);
  }
});

test('a window has a name of its own, also when the page is loaded again at the same moment', async () => {
  const names = [];
  for (let i = 0; i < 3; i += 1) names.push((await cardWindow()).pop.opened[0].name);
  assert.equal(new Set(names).size, 3, names.join(' '));
});

test('Safari\'s engine: the window is not opened empty, so it is not taken for closed and the card page is loaded once', async () => {
  const { pop, w, press } = await cardWindow({ safari: true });
  press();
  press();
  assert.deepEqual([pop.opened.length, w.location.replaces, w.inFront, w.closed], [1, [BIND_URL], 2, false]);
});

test('a card window that its name no longer finds: the empty one the browser opened goes again, the buyer\'s page is left alone', async () => {
  const { pop, w, press } = await cardWindow();
  pop.named.clear();
  press();
  assert.deepEqual(pop.opened.map((o) => [o.w.location.replaces.length, o.w.closed]), [[1, false], [0, true]]);
  assert.equal(w.focused, 2, 'and still asked to come forward');
  // The same while the partner's page is still on its way: nothing that may be that page is closed.
  const slow = await cardWindow({ slow: true });
  slow.pop.named.clear();
  slow.press();
  assert.equal(slow.w.closeAsked, false);
});

test('card terms shown again over a live card page: the tap opens nothing, and a refusal leaves the buyer\'s page open', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: view() }, { status: 200, body: consentView() }] });
  h.start();
  await settle();
  click(hostedLinks(h).filter((a) => a.textContent === 'Add card')[0]);
  const w = pop.opened[0].w;
  assert.deepEqual(w.location.replaces, [BIND_URL]);
  h.runNext();  // the terms again, no action
  await settle();
  h.answer({ status: 500, body: { error: 'internal' } });
  agreeToCardTerms(h);
  await settle();
  assert.equal(pop.calls.length, 1, 'no window.open in the tap');
  assert.equal(w.closeAsked, false, "the buyer's card page is not closed");
  assert.deepEqual(w.location.replaces, [BIND_URL]);
});

test('approval popup: the 3-minute cutoff wins over an approval page that arrives just after it', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: choiceView() }, { status: 200, body: confirmedChoice() }, { status: 200, body: approvalView() }] });
  h.start();
  await settle();
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  h.clock.t += 181000;
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, true);
  assert.deepEqual(pop.opened[0].w.location.replaces, [], 'never loaded on its own after the cutoff');
  assert.ok(h.app.all((n) => n.tagName === 'A' && n.href === APPROVE_URL).length === 1, 'the button is the way there');
});

test('card terms: the popup waits through a read with no card page yet, and is filled by the one that has it', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: view({ action: null }) }, { status: 200, body: view() });
  agreeToCardTerms(h);
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, false);
  assert.equal(pop.opened[0].w.location.replaced, null);
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.location.replaced, BIND_URL);
});

test('card terms: not recorded, an ended purchase, embed mode or the wait running out closes the popup opened in the tap', async () => {
  const cases = [
    { name: 'not recorded', after: [{ status: 500, body: { error: 'internal' } }] },
    { name: 'failed', after: [{ status: 200, body: { recorded: true } }, { status: 200, body: view({ state: 'failed', screen: 'failed', terminal: true, action: null }) }] },
    { name: 'embed', after: [{ status: 200, body: { recorded: true } }, { status: 200, body: view({ action: { ...view().action, open_mode: 'embed' } }) }] },
  ];
  for (const c of cases) {
    const pop = popupRecorder();
    const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: consentView() }] });
    h.start();
    await settle();
    h.answer(...c.after);
    agreeToCardTerms(h);
    await settle();
    assert.equal(pop.opened.length, 1, c.name);
    assert.equal(pop.opened[0].w.closeAsked, true, c.name);
    assert.equal(pop.opened[0].w.location.replaced, null, c.name);
  }
  // 3 minutes with no card page: closed, and a later card page is offered by its button, never loaded on its own.
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: view({ action: null }) }, { status: 200, body: view() });
  agreeToCardTerms(h);
  await settle();
  h.clock.t += 181000;
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.closeAsked, true);
  assert.equal(pop.opened[0].w.location.replaced, null);
  assert.equal(hostedLinks(h).length, 1, 'the button is the way there again');
  assert.equal(hostedLinks(h)[0].href, BIND_URL);
});

test('card terms: mobile and a blocked popup keep "Add card"', async () => {
  const mobile = popupRecorder();
  const m = harness({ open: mobile.open, answers: [{ status: 200, body: consentView() }] });
  m.start();
  await settle();
  m.answer({ status: 200, body: { recorded: true } }, { status: 200, body: view() });
  agreeToCardTerms(m);
  await settle();
  assert.equal(mobile.opened.length, 0);
  assert.match(m.text(), /Add card/);
  const b = harness({ desktop: true, open: () => null, answers: [{ status: 200, body: consentView() }] });
  b.start();
  await settle();
  b.answer({ status: 200, body: { recorded: true } }, { status: 200, body: view() });
  agreeToCardTerms(b);
  await settle();
  assert.match(b.text(), /Add card/);
});

test('card terms: the approval terms on the approve screen open nothing in the tap (unchanged)', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: approvalView({ action: null,
    consent: { step: 'approval', terms_url: 'https://legal.example/terms', privacy_url: 'https://legal.example/privacy', offer: { ...OFFER } } }) }] });
  h.start();
  await settle();
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: approvalView() });
  agreeToCardTerms(h);
  await settle();
  assert.equal(pop.opened.length, 0);
});

// ---- one tap: agree AND approve on the card choice (staging run-through 11-27) --------------------------------------
//
// With the approval terms still to accept, the card choice shows the card, the terms and ONE button, "Agree and approve
// $X". The tap opens the approval popup (desktop), records the terms, then posts the card: no separate "Agree and
// continue" before Approve.

function pendingChoiceView(over = {}) {
  return choiceView({
    card_choice: { ...choiceView().card_choice, consent_pending: true },
    consent: { step: 'approval', terms_url: 'https://legal.example/terms', privacy_url: 'https://legal.example/privacy', offer: { ...OFFER } },
    ...over,
  });
}
const termsBox = (h) => findAll(h, (n) => n.type === 'checkbox')[0];
const onetap = (h, text = 'Agree and approve $23.49') => buttons(h, text)[0];

test('one tap: "Agree and approve $X" records the terms, then posts the card, in that order, from one tap', async () => {
  const h = harness({ answers: [{ status: 200, body: pendingChoiceView() }] });
  h.start();
  await settle();
  assert.match(h.text(), /Visa ending 4242/);
  assert.match(h.text(), /Before you approve, read the/);
  assert.equal(buttons(h, 'Agree and continue').length, 0, 'no separate agree button');
  assert.deepEqual(buttons(h, 'Change').map((n) => n.className), ['btn-change', 'dock-change'], 'the card can still be changed first: at its row, and in the bar');
  const btn = onetap(h);
  assert.ok(btn, h.text());
  assert.equal(btn.disabled, true, 'not before the box is ticked and the dwell has passed');
  tick(h, checkbox(h));
  advance(h, 4100);
  assert.equal(onetap(h).disabled, false);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: confirmedChoice() });
  click(onetap(h));
  await settle();
  const posts = h.fetches.filter((f) => f.init.method === 'POST');
  assert.deepEqual(posts.map((f) => f.url.split('/').pop()), ['consent', 'card-choice']);
  assert.deepEqual(JSON.parse(posts[0].init.body), { step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at });
  assert.deepEqual(JSON.parse(posts[1].init.body), { handle: H_NEWEST });
  assert.match(h.text(), /Getting the secure page ready/);
});

test('one tap on desktop: the popup opens in the tap, before either POST, and the approval page fills it with no second tap', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: pendingChoiceView() }] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: confirmedChoice() }, { status: 200, body: approvalView() });
  const before = h.fetches.length;
  click(onetap(h));
  assert.equal(pop.opened.length, 1, 'opened inside the tap');
  assert.equal(h.fetches.length - before, 1, 'only the consent POST had started when the popup opened');
  await settle();
  h.runNext();
  await settle();
  assert.equal(pop.opened[0].w.location.replaced, APPROVE_URL);
  assert.equal(pop.opened.length, 1);
});

test('one tap: terms not recorded means no card is sent and the popup opened in the tap is closed', async () => {
  for (const answer of [{ status: 409, body: { error: 'consent_stale' } }, { status: 500, body: {} }]) {
    const pop = popupRecorder();
    const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: pendingChoiceView() }] });
    h.start();
    await settle();
    tick(h, checkbox(h));
    advance(h, 4100);
    h.answer(answer, { status: 200, body: pendingChoiceView() });
    click(onetap(h));
    await settle();
    assert.equal(cardPosts(h).length, 0, JSON.stringify(answer));
    assert.equal(pop.opened[0].w.closeAsked, true, JSON.stringify(answer));
  }
});

test('one tap with "Add a new card": "Agree and add card", {new_card: true} after the terms, and no popup', async () => {
  const pop = popupRecorder();
  const asked = choiceView({ card_choice: { ...choiceView().card_choice, new_card: true } });
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: pendingChoiceView() }] });
  h.start();
  await settle();
  click(buttons(h, 'Change')[0]);
  const add = radio(h, 'new');
  add.checked = true;
  (add.listeners.change || []).forEach((fn) => fn());
  assert.deepEqual(inBar(h), ['Agree and add card'], 'the terms are here, on the card list');
  assert.ok(onetap(h, 'Agree and add card').disabled, 'not before the terms are ticked');
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: asked });
  click(onetap(h, 'Agree and add card'));
  await settle();
  assert.deepEqual(JSON.parse(cardPosts(h)[0].init.body), { new_card: true });
  assert.equal(pop.opened.length, 0, 'the next step is the card page, not the approval');
  assert.match(h.text(), /Add a card .*Getting the secure card page ready/);
  assert.doesNotMatch(h.text(), /Approve your purchase/);
});

const asksNew = (h) => {
  click(buttons(h, 'Change')[0]);
  tick(h, radio(h, 'new'));
};

test('a new card from the list: a saved card picked again has its own button, without the terms', async () => {
  const h = await page(pendingChoiceView());
  asksNew(h);
  assert.equal(byClass(h, 'consent-check').length, 1);
  tick(h, radio(h, pendingChoiceView().card_choice.cards[0].handle));
  assert.equal(byClass(h, 'consent-check').length, 0);
  assert.deepEqual(h.app.all((n) => n.tagName === 'BUTTON').map((n) => n.textContent), ['Use this card']);
  assert.equal(h.fetches.length, 1, 'nothing is sent by looking');
});

test('a new card from the list: both writes name the address drawn before the list; a changed one brings it back', async () => {
  const first = { ...pendingChoiceView(), ship_to: SHIP_TO, ship_to_seal: 'seal-one' };
  const h = await page(first);
  asksNew(h);
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 409, body: { error: 'address_changed' } });
  click(onetap(h, 'Agree and add card'));
  await settle();
  const posts = h.fetches.filter((f) => f.init.method === 'POST');
  assert.deepEqual(posts.map((p) => p.init.headers['X-Agenpas-Shown']), ['seal-one', 'seal-one']);
  assert.equal(byClass(h, 'card-picker').length, 0, 'the list is closed');
  assert.deepEqual(shipParts(h), SHIP_LINES, 'and the address is on the page again');
});

const readAgain = async (h) => {
  const before = h.fetches.length;
  for (let i = 0; i < 20 && h.fetches.length === before; i += 1) h.runNext();
  await settle();
};
const bothTerms = () => pendingChoiceView({ consent: { ...pendingChoiceView().consent, also: 'card_binding' } });
const consentPosts = (h) => h.fetches.filter((f) => /\/consent$/.test(f.url)).map((f) => JSON.parse(f.init.body));
const newCardAsked = () => choiceView({ card_choice: { ...choiceView().card_choice, new_card: true } });
const cardPage = () => view({ state: 'needs_payment_method', screen: 'add_card', amounts: {},
  action: { kind: 'card_binding', url: 'https://pay.partner.example/bind?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' } });

test('one agreement for a new card: it says both, is sent as both, and the card page comes with no terms of its own', async () => {
  const h = await page(bothTerms());
  assert.match(h.text(), /Before you approve, read the +terms/);
  countFocus(h);
  asksNew(h);
  assert.match(h.text(), /Before you add your card and approve, read the +terms +and the +privacy notice/);
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: newCardAsked() }, { status: 200, body: cardPage() });
  click(onetap(h, 'Agree and add card'));
  await settle();
  assert.deepEqual(consentPosts(h), [{ step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at, also: 'card_binding' }]);
  await readAgain(h);
  assert.equal(byClass(h, 'consent-check').length, 0);
  assert.deepEqual(inBar(h), ['Add card']);
});

test('one agreement for a new card: a tick counts only for the words it was given under, and a saved card says approval alone', async () => {
  const h = await page(bothTerms());
  tick(h, termsBox(h));
  asksNew(h);
  assert.equal(termsBox(h).checked, false, 'given under "Before you approve"');
  tick(h, termsBox(h));
  tick(h, radio(h, bothTerms().card_choice.cards[0].handle));
  click(buttons(h, 'Use this card')[0]);
  assert.match(h.text(), /Before you approve, read/);
  assert.equal(termsBox(h).checked, false);
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: confirmedChoice() });
  click(onetap(h));
  await settle();
  assert.deepEqual(consentPosts(h), [{ step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at }]);
});

async function desktopNewCard(...answers) {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: bothTerms() }] });
  h.start();
  await settle();
  countFocus(h);
  asksNew(h);
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer(...answers);
  click(onetap(h, 'Agree and add card'));
  assert.equal(pop.opened.length, 1, 'inside the tap');
  await settle();
  return { h, w: pop.opened[0].w };
}

test('one agreement for a new card (desktop): its window opens on the tap, waits, and takes the card page', async () => {
  const { h, w } = await desktopNewCard({ status: 200, body: { recorded: true } }, { status: 200, body: newCardAsked() },
    { status: 200, body: view({ state: 'locking', screen: 'confirming_total', action: null }) }, { status: 200, body: cardPage() });
  assert.deepEqual([w.closeAsked, w.location.replaced], [false, null]);
  await readAgain(h);
  assert.deepEqual([w.closeAsked, w.location.replaced], [false, null], 'still on the way');
  await readAgain(h);
  assert.equal(w.location.replaced, 'https://pay.partner.example/bind?s=1');
});

test('one agreement for a new card (desktop): the window goes when the terms or the card are not taken, or the step is passed', async () => {
  const stale = await desktopNewCard({ status: 409, body: { error: 'consent_stale' } }, { status: 200, body: bothTerms() });
  assert.equal(stale.w.closeAsked, true);
  const refused = await desktopNewCard({ status: 200, body: { recorded: true } }, { status: 503, body: { error: 'unavailable' } });
  assert.equal(refused.w.closeAsked, true);
  const passed = await desktopNewCard({ status: 200, body: { recorded: true } }, { status: 200, body: newCardAsked() },
    { status: 200, body: view({ state: 'needs_payment_method', screen: 'add_card', action: null }) },
    { status: 200, body: view({ state: 'locking', screen: 'confirming_total', action: null }) });
  await readAgain(passed.h);
  assert.equal(passed.w.closeAsked, false);
  await readAgain(passed.h);
  assert.equal(passed.w.closeAsked, true, 'past the card step without its page');
});

test('a new card from the list: a failed request is said beside the button, which stays', async () => {
  const h = await page(choiceView());
  asksNew(h);
  h.answer({ status: 503, body: { error: 'unavailable' } });
  click(buttons(h, 'Add a new card').filter((b) => b.className.includes('btn-primary'))[0]);
  await settle();
  assert.deepEqual(barNotes(h), ["We couldn't start adding a new card. Please try again in a moment."]);
  assert.deepEqual(inBar(h), ['Add a new card']);
  assert.ok(h.app.all((n) => n.type === 'radio').every((n) => !n.disabled));
  tick(h, radio(h, choiceView().card_choice.cards[0].handle));
  tick(h, radio(h, 'new'));
  assert.deepEqual(barNotes(h), [], 'gone with another pick, for good');
});

test('one tap elsewhere is unchanged: the card and address steps keep "Agree and continue"', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  assert.ok(agree(h));
  assert.equal(buttons(h, 'Agree and approve').length, 0);
});

// ---- the words by what the amount is (`amounts.ceiling`), on every screen -----------------------------------------
//
// "quote" (the Reap rail) reads exactly the words the page had before 2026-12-01: typed here, not taken from the page.

const QUOTED_AMOUNTS = { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: 2297, shipping_minor: null, tax_minor: null };
const PLAIN_AMOUNTS = { unit_price_minor: 1800, quoted_total_minor: null, final_total_minor: null, shipping_minor: null, tax_minor: null };
const APPROVE_ACTION = { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' };
const STOPPED_OUTCOME = { kind: 'declined', title: 'The approval was declined', message: 'Not placed.', retry_hint: false, outcome_unknown: false };
const WORDING_SCREENS = Object.freeze({
  add_card: {},
  shipping_address: { state: 'routing', screen: 'shipping_address', action: null, address_request: { fields: ['firstName'], prefill: {} } },
  confirming_total: { state: 'locking', screen: 'confirming_total', action: null },
  choose_card: null,
  approve: { state: 'awaiting_buyer_authorization', screen: 'approve', action: APPROVE_ACTION },
  placing: { state: 'placing', screen: 'placing', action: null },
  done: { state: 'completed', screen: 'done', terminal: true, action: null, order: { reference: 'R-1', status_url: null, total_unparsed: false, reference_withheld: false } },
  failed: { state: 'failed', screen: 'failed', terminal: true, action: null, outcome: STOPPED_OUTCOME },
  outcome_unknown: { state: 'awaiting_buyer_authorization', screen: 'outcome_unknown', action: null, outcome: { ...STOPPED_OUTCOME, outcome_unknown: true } },
});
const ASSURED = ['add_card', 'shipping_address', 'confirming_total', 'choose_card', 'approve'];
const OLD_WORDS = ['Quoted total', "The final total can't be more than the amount you approve.", "You'll see the full total before you approve.",
  'Shipping and tax are added before you approve.', 'Terms of Service', 'Privacy Policy', "Pivota's"];
const WORDS = Object.freeze({
  quote: { label: 'Quoted total', assure: ["The final total can't be more than the amount you approve."], first: "You'll see the full total before you approve.", sub: 'Shipping and tax are added before you approve.' },
  allowance: { label: 'Maximum', assure: ["This is the most you're approving, including an allowance for shipping and tax. The store's final total may be lower."], first: "You'll see the most you're approving before you approve.", sub: 'Shipping and tax are not in this price.' },
  unknown: { label: 'Amount', assure: [], first: "You'll see the most you're approving before you approve.", sub: 'Shipping and tax are not in this price.' },
});
// Values the page must read as "unknown": a new one, none, and shapes nobody sends. Never the quote's words.
const CEILINGS = [['quote', 'quote'], ['allowance', 'allowance'], ['unknown', 'unknown'], ['QUOTE', 'unknown'], [undefined, 'unknown'], [null, 'unknown'], [true, 'unknown'], [['quote'], 'unknown']];

async function drawn(screen, ceiling, amounts, over = {}) {
  const base = screen === 'choose_card' ? choiceView() : bareView(WORDING_SCREENS[screen]);
  const h = harness({ answers: [{ status: 200, body: { ...base, ...over, amounts: { ...amounts, ceiling } } }] });
  h.start();
  await settle();
  return h;
}
const textsOf = (h, name) => byClass(h, name).map((n) => n.textContent);

for (const screen of Object.keys(WORDING_SCREENS)) {
  for (const [ceiling, words] of CEILINGS) {
    test(`wording: ${screen}, ceiling ${JSON.stringify(ceiling)} reads the ${words} words, with and without an amount`, async () => {
      const w = WORDS[words];
      const quoted = await drawn(screen, ceiling, QUOTED_AMOUNTS);
      assert.deepEqual(textsOf(quoted, 'assure'), ASSURED.includes(screen) ? w.assure : [], 'the line once there is an amount');
      assert.deepEqual(textsOf(quoted, 'hero-label'),
        screen === 'done' ? ['Total charged'] : ['failed', 'outcome_unknown'].includes(screen) ? [w.label]
          : [screen === 'placing' ? 'You approved up to' : "You'll approve up to"]);
      const plain = await drawn(screen, ceiling, PLAIN_AMOUNTS);
      assert.deepEqual(textsOf(plain, 'assure'), ASSURED.includes(screen) && !['approve', 'add_card'].includes(screen) ? [w.first] : []);
      const open = !['done', 'failed', 'outcome_unknown'].includes(screen);
      assert.deepEqual(textsOf(plain, 'hero-sub'), !open ? [] : [screen === 'approve' ? 'Shipping and tax are not included.' : w.sub]);
      if (words !== 'quote') {
        for (const h of [quoted, plain]) for (const old of OLD_WORDS) assert.equal(h.text().includes(old), false, `${screen}: ${old}`);
      }
      if (words === 'unknown') for (const h of [quoted, plain]) assert.doesNotMatch(h.text(), /including an allowance|Maximum/);
    });
  }
}

const squash = (h) => h.text().replace(/\s+/g, ' ');
for (const [step, screen, before] of [['card_binding', 'add_card', 'Before you add your card, read'],
  ['approval', 'confirming_total', 'Before you approve, read'], ['shipping_address', 'shipping_address', 'Before you give your shipping address, read']]) {
  test(`wording: the consent at ${step} names the documents by what the amount is`, async () => {
    const consent = { ...consentView().consent, step };
    for (const [ceiling, words] of CEILINGS) {
      const h = await drawn(screen, ceiling, PLAIN_AMOUNTS, { consent, action: null, address_request: undefined });
      const text = squash(h);
      const links = h.app.all((n) => n.tagName === 'A').map((a) => [a.textContent, a.href]);
      if (words === 'quote') {
        assert.ok(text.includes(`${before} AgenPaz's`), text);
        assert.equal(text.includes('Pivota'), false, text);
        assert.ok(text.includes('I agree to the Terms of Service and Privacy Policy'), text);
        assert.match(text, /AgenPaz's Terms of Service.* and Privacy Policy/);
        assert.equal(text.includes('and the Privacy'), false, text);
        assert.deepEqual(links, [['Terms of Service', consent.terms_url], ['Privacy Policy', consent.privacy_url]]);
      } else {
        assert.ok(text.includes(`${before} the`), text);
        assert.ok(text.includes('I agree to the terms and the privacy notice'), text);
        assert.deepEqual(links, [['terms', consent.terms_url], ['privacy notice', consent.privacy_url]]);
        for (const old of OLD_WORDS) assert.equal(text.includes(old), false, old);
      }
    }
  });
}

test('wording: the card picker says what we keep of a saved card', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView() }] });
  h.start();
  await settle();
  click(buttons(h, 'Change')[0]);
  assert.match(h.text(), /Saved with our payment partner\. We keep its brand and last four digits\./);
  assert.doesNotMatch(h.text(), /We only see/);
});

test('wording: the footer, one static line for both rails', () => {
  const router = fs.readFileSync(path.join(__dirname, '..', 'src', 'agenpas', 'router.js'), 'utf8');
  const footers = router.match(/<footer[^>]*>[^<]*<\/footer>/g);
  assert.deepEqual(footers, ['<footer class="foot">You enter your card on our payment partner\'s page. We do not ask for or keep your card number.</footer>']);
});

test('wording: the start_purchase tool says what we do not ask for, never that the card is not seen', async () => {
  const { START_PURCHASE_TOOL_DEFINITION } = await import('../mcp-server/src/orchestratedPurchaseTool.js');
  assert.match(START_PURCHASE_TOOL_DEFINITION.description, /Pivota does not ask for the buyer's card number\./);
  assert.doesNotMatch(START_PURCHASE_TOOL_DEFINITION.description, /never sees/);
});

test('wording: before the approval only a store\'s own quote says the store is being asked; every other value says neither', async () => {
  const cases = [
    ['preparing', 'routing', 'Getting your order ready', 'Getting your order ready', 'Checking the price and availability at merchant.example…'],
    ['confirming_total', 'locking', 'Confirming your total', 'Getting your approval ready', 'Getting the final total from merchant.example, including shipping and tax…'],
  ];
  for (const [screen, state, quoteTitle, title, quoteLine] of cases) {
    for (const [ceiling, words] of CEILINGS) {
      const h = harness({ answers: [{ status: 200, body: { ...bareView({ state, screen, action: null }), amounts: { ...PLAIN_AMOUNTS, ceiling } } }] });
      h.start();
      await settle();
      const text = squash(h);
      const quote = words === 'quote';
      assert.deepEqual(h.app.all((n) => n.tagName === 'H1').map((n) => n.textContent), [quote ? quoteTitle : title], `${screen} ${JSON.stringify(ceiling)}`);
      assert.equal(text.includes(quoteLine), quote);
      assert.equal(text.includes('This page updates on its own.'), !quote);
      if (!quote) assert.equal(/price and availability|final total from|including shipping and tax…|Confirming your total/.test(text), false, text);
    }
  }
});

test('polling: whatever asks, the page waits 1 s after the ANSWER, not after the question (a slow one never lets two reads meet)', async () => {
  for (const first of [{ status: 200, body: view(), takes: 1500 }, { status: 503, body: { error: 'unavailable' }, takes: 1500 }, { lost: true, takes: 1500 }]) {
    const h = harness({ answers: [first, { status: 200, body: view() }, { status: 200, body: view() }] });
    h.start();
    await settle();
    assert.equal(h.fetches.length, 1);
    h.clock.t += 600; // 2.1 s after the question, 0.6 s after the answer
    h.listeners.visibilitychange();
    await settle();
    assert.equal(h.fetches.length, 1, 'not yet');
    assert.deepEqual(h.pollTimers().map((x) => x.ms), [400], 'the rest of the second, and no more');
    h.clock.t += 400;
    h.listeners.visibilitychange();
    await settle();
    assert.equal(h.fetches.length, 2);
  }
});

// The same answer each time, for `ms` on the page's own clock: the waits between its reads, longest runs together.
async function waits(h, body, ms) {
  const out = [];
  for (const end = h.clock.t + ms; h.clock.t < end;) {
    h.answer({ status: 200, body });
    const wait = h.runNamed('poll');
    await settle();
    if (!out.length || out[out.length - 1][0] !== wait) out.push([wait, 0]);
    out[out.length - 1][1] += 1;
  }
  return out;
}
const MINUTE = 60 * 1000;

test('pace: every second for 20 s after the page is opened, every 2 s until three minutes, then the server\'s own', async () => {
  for (const [served, own] of [[15, 15000], [5, 5000]]) {
    const body = view({ poll_after_seconds: served });
    const h = harness({ answers: [ok(body)] });
    h.start();
    await settle();
    assert.deepEqual(await waits(h, body, 3 * MINUTE), [[1000, 20], [2000, 80]]);
    assert.deepEqual(await waits(h, body, MINUTE), [[own, MINUTE / own]]);
  }
});

test('pace: a press, the buyer back on the page, the secure window closed and a new step start it again; an answer that changes nothing of these does not', async () => {
  const body = view({ poll_after_seconds: 15 });
  const pop = popupRecorder();
  const calm = async () => {
    const h = harness({ desktop: true, open: pop.open, answers: [ok(body)] });
    h.start();
    await settle();
    await waits(h, body, 4 * MINUTE);
    assert.equal(h.pollTimers()[0].ms, 15000);
    h.clock.t += 1000; // of these 15 s
    return h;
  };
  const readsAtOnce = async (h, happens) => {
    const n = h.fetches.length;
    h.answer(ok(body));
    happens();
    await settle();
    assert.equal(h.fetches.length, n + 1);
  };
  const back = await calm();
  await readsAtOnce(back, back.listeners.visibilitychange);
  assert.deepEqual(await waits(back, body, 30 * 1000), [[1000, 20], [2000, 5]]);

  const pressed = await calm();
  pressed.listeners.click();
  assert.deepEqual(await waits(pressed, body, 30 * 1000), [[15000, 1], [1000, 6], [2000, 5]], 'the next read stands, the ones after it are sooner');

  const step = await calm();
  const next = view({ state: 'awaiting_buyer_authorization', screen: 'approve', action: { ...view().action, kind: 'approval' }, poll_after_seconds: 15 });
  assert.deepEqual(await waits(step, next, 30 * 1000), [[15000, 1], [1000, 16]]);

  const same = await calm();
  const other = view({ poll_after_seconds: 15, amounts: { ...view().amounts, unit_price_minor: 1900 } });
  assert.deepEqual(await waits(same, other, MINUTE), [[15000, 5]]);

  const closed = await calm();
  click(hostedLinks(closed)[0]);
  await waits(closed, body, 4 * MINUTE);
  closed.clock.t += 1000;
  pop.opened[pop.opened.length - 1].w.closed = true;
  await readsAtOnce(closed, closed.timers.find((t) => t.repeat && t.ms === 500).fn); // the window is looked at twice a second
  assert.deepEqual(await waits(closed, body, 10 * 1000), [[1000, 10]]);
});

test('pace: a tab that nobody sees keeps the server\'s own, unless it is behind the window it opened (ten minutes at most)', async () => {
  const body = view({ poll_after_seconds: 15 });
  const hidden = harness({ answers: [ok(body)] });
  hidden.start();
  await settle();
  hidden.document.visibilityState = 'hidden';
  hidden.listeners.visibilitychange();
  assert.deepEqual(await waits(hidden, body, 91 * 1000), [[1000, 1], [15000, 6]]);

  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(body)] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  h.document.visibilityState = 'hidden';
  assert.deepEqual((await waits(h, body, 12 * MINUTE)).map((w) => w[0]), [1000, 2000, 15000]);
  assert.ok(h.clock.t - T0 >= 10 * MINUTE);

  // The window opened ahead, still waiting for its page.
  const ahead = harness({ desktop: true, open: popupRecorder().open, answers: [ok(choiceView())] });
  ahead.start();
  await settle();
  ahead.document.visibilityState = 'hidden';
  ahead.answer(ok(confirmedChoice()));
  click(buttons(ahead, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(await waits(ahead, confirmedChoice(), 40 * 1000), [[1000, 20], [2000, 10]]);
});

test('pace: a phone clock that is set back does not keep the page quick for ever', async () => {
  const body = view({ poll_after_seconds: 15, link_expires_at: null });
  const h = harness({ answers: [ok(body)] });
  h.start();
  await settle();
  h.clock.t -= 60 * MINUTE;
  for (const t of h.timers) t.at -= 60 * MINUTE;
  assert.deepEqual(await waits(h, body, 31 * 1000), [[1000, 1], [15000, 2]]);
});

test('reads: one that is not answered is given up after 10 s and asked again; what it still brings is not shown', async () => {
  let release;
  const slow = { status: 200, body: view({ screen: 'placing', state: 'placing', action: null }), wait: new Promise((resolve) => { release = resolve; }) };
  const h = harness({ answers: [ok(view()), slow, ok(view())] });
  h.start();
  await settle();
  h.runNamed('poll');
  await settle();
  const asked = h.fetches[1].init.signal;
  assert.equal(asked.aborted, false);
  assert.deepEqual(h.timers.map((t) => t.ms), [10000], 'the only timer is the one that gives it up');
  h.runNext();
  assert.equal(asked.aborted, true);
  assert.doesNotMatch(h.text(), /Reconnecting/);
  release();
  await settle();
  assert.match(h.text(), /Add card/);
  assert.equal(h.runNext(), 2000);
  await settle();
  assert.equal(h.fetches.length, 3);
  assert.equal(h.pollTimers().length, 1, 'answered: nothing gives it up any more');
});

test('reads: the buyer is back while an old one hangs: a new one goes at once; one that has only just gone is waited for', async () => {
  for (const [age, asks] of [[2900, 2], [3000, 3]]) {
    const h = harness({ answers: [ok(view()), { ...ok(view()), wait: new Promise(() => {}) }, ok(view({ screen: 'placing', state: 'placing', action: null }))] });
    h.start();
    await settle();
    h.runNamed('poll');
    await settle();
    h.clock.t += age;
    h.listeners.visibilitychange();
    await settle();
    assert.equal(h.fetches.length, asks, String(age));
    assert.equal(/Placing your order/.test(h.text()), asks === 3);
  }
});

test('reads: a lost one says nothing, two in a row say so, and coming back to the page starts afresh', async () => {
  const lost = { lost: true };
  const h = harness({ answers: [ok(view()), lost, lost, lost] });
  h.start();
  await settle();
  for (const said of [false, true]) {
    h.runNamed('poll');
    await settle();
    assert.equal(/Reconnecting…/.test(h.text()), said);
  }
  h.clock.t += 1000;
  h.listeners.visibilitychange();
  assert.doesNotMatch(h.text(), /Reconnecting/);
  await settle();
  assert.doesNotMatch(h.text(), /Reconnecting/);
  assert.equal(h.pollTimers()[0].ms, 2000);
  // The first load the same: "Loading your purchase…" stays over one lost read.
  const first = harness({ answers: [lost, lost, ok(view())] });
  first.start();
  await settle();
  assert.equal(first.app.children.length, 0);
  first.runNext();
  await settle();
  assert.match(first.text(), /We can't load your purchase right now/);
  first.runNext();
  await settle();
  assert.match(first.text(), /Add card/);
});

test('reads: the network is back: at once, not at the end of the longest wait', async () => {
  const h = harness({ answers: [ok(view())] });
  h.start();
  await settle();
  for (let i = 0; i < 5; i += 1) {
    h.answer({ lost: true });
    h.runNamed('poll');
    await settle();
  }
  assert.equal(h.pollTimers()[0].ms, 15000);
  h.clock.t += 1000;
  h.answer(ok(view()));
  h.listeners.online();
  await settle();
  assert.doesNotMatch(h.text(), /Reconnecting/);
  assert.equal(h.pollTimers()[0].ms, 1000);
});

test('reads: one that hangs when the page is done is over with it', async () => {
  const h = harness({ answers: [ok(choiceView()), { ...ok(choiceView()), wait: new Promise(() => {}) }, { status: 410, body: { error: 'link_expired', link_ttl_minutes: 30 } }] });
  h.start();
  await settle();
  h.runNamed('poll');
  await settle();
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.match(h.text(), /This link has expired/);
  assert.equal(h.fetches[1].init.signal.aborted, true);
  assert.equal(h.pollTimers().length, 0);
});

test('consent: recorded, and reads a second apart still offer the step: the buyer is asked again only after 15 s of them', async () => {
  const h = harness({ answers: [ok(consentView())] });
  h.start();
  await settle();
  await readyToAgree(h);
  h.answer(ok({ recorded: true }), ok(consentView()));
  clickAgree(h);
  await settle();
  const agreed = h.clock.t;
  while (h.clock.t - agreed < 60 * 1000 && !/agree once more/.test(h.text())) {
    h.answer(ok(consentView()));
    h.runNamed('poll');
    await settle();
  }
  assert.match(h.text(), /Please agree once more to continue\./);
  assert.equal(h.clock.t - agreed, 15000);
});

// ---- the address before the approval (the API sends `ship_to` only with AGENPAS_SHIP_TO_ENABLED) ------------------

const SHIP_TO = { first_name: 'Zqfirst', last_name: 'Zqlast', line1: '<b>7731</b> Zqline', line2: 'Zqtwo', city: 'Zqcity', region: 'ZQ', postal_code: '77319', country: 'United States' };
const shipParts = (h) => byClass(h, 'ship-to-line').map((line) => line.children.filter((n) => n.tagName !== '#TEXT').map((n) => [n.tagName, n.textContent]));
// The line as it is read out or copied: the text nodes, nothing added between them.
const shipText = (h) => byClass(h, 'ship-to-line').map((line) => line.children.map((n) => n.textContent).join(''));
const SHIP_LINES = [[['BDI', 'Zqfirst'], ['BDI', 'Zqlast']], [['BDI', '<b>7731</b> Zqline']], [['BDI', 'Zqtwo']],
  [['BDI', 'Zqcity'], ['BDI', 'ZQ'], ['BDI', '77319']], [['BDI', 'United States']]];

async function page(body) {
  const h = harness({ answers: [{ status: 200, body }] });
  h.start();
  await settle();
  return h;
}

for (const [name, body] of [
  ['choose card', () => choiceView({ ship_to: SHIP_TO })],
  ['choose card, terms first', () => ({ ...pendingChoiceView(), ship_to: SHIP_TO })],
  ['choose card, confirmed', () => ({ ...confirmedChoice(), ship_to: SHIP_TO })],
  ['approve', () => view({ ...WORDING_SCREENS.approve, ship_to: SHIP_TO })],
  ['approve, terms first', () => view({ ...WORDING_SCREENS.approve, action: null, consent: { ...consentView().consent, step: 'approval' }, ship_to: SHIP_TO })],
  ['confirming, terms first', () => view({ ...WORDING_SCREENS.confirming_total, consent: { ...consentView().consent, step: 'approval' }, ship_to: SHIP_TO })],
]) {
  test(`ship-to: ${name}: the page draws each value in its own element, as text`, async () => {
    const h = await page(body());
    assert.deepEqual(shipParts(h), SHIP_LINES);
    assert.deepEqual(shipText(h), ['Zqfirst Zqlast', '<b>7731</b> Zqline', 'Zqtwo', 'Zqcity ZQ 77319', 'United States']);
    assert.equal(h.app.all((n) => n.tagName === 'B').length, 0);
    assert.match(h.text(), /Ship to/);
  });

  test(`ship-to: ${name}: without the member the page is the one it was`, async () => {
    const b = body();
    delete b.ship_to;
    const h = await page(b);
    assert.deepEqual([byClass(h, 'ship-to').length, /Ship to/.test(h.text())], [0, false]);
  });
}

test('ship-to: the card list has the page to itself; the address is back before anything can be approved', async () => {
  const h = await page(choiceView({ ship_to: SHIP_TO }));
  click(buttons(h, 'Change')[0]);
  assert.ok(radio(h, 'new'));
  assert.deepEqual(shipParts(h), []);
  assert.equal(buttons(h, 'pprove').length, 0);
  click(buttons(h, 'Use this card')[0]);
  assert.deepEqual(shipParts(h), SHIP_LINES);
  assert.equal(buttons(h, 'Approve').length, 1);
});

test('ship-to: missing parts leave no empty line; a value that is not text draws nothing', async () => {
  const h = await page(choiceView({ ship_to: { first_name: 'Zqfirst', last_name: 'Zqlast', line1: 'Zqline', line2: '', city: 'Zqcity', region: null, postal_code: 7, country: 'United States' } }));
  assert.deepEqual(shipParts(h).map((l) => l.map((p) => p[1])), [['Zqfirst', 'Zqlast'], ['Zqline'], ['Zqcity'], ['United States']]);
});

test('ship-to: the address comes before the terms and before the button', async () => {
  for (const body of [{ ...pendingChoiceView(), ship_to: SHIP_TO }, choiceView({ ship_to: SHIP_TO }), view({ ...WORDING_SCREENS.approve, ship_to: SHIP_TO }),
    view({ ...WORDING_SCREENS.approve, action: null, consent: { ...consentView().consent, step: 'approval' }, ship_to: SHIP_TO }),
    view({ ...WORDING_SCREENS.confirming_total, consent: { ...consentView().consent, step: 'approval' }, ship_to: SHIP_TO })]) {
    const h = await page(body);
    const order = h.app.all((n) => n.className === 'ship-to' || n.className === 'consent' || /btn-primary/.test(n.className));
    assert.equal(order[0].className, 'ship-to');
    assert.ok(order.length >= 2, 'and there is something after it');
  }
});

test('ship-to: "address_unavailable" offers nothing to press, says where to go, and keeps polling', async () => {
  const h = await page(view({ state: 'awaiting_buyer_authorization', screen: 'address_unavailable', action: null, consent: null }));
  assert.match(h.text(), /We can't show your shipping address right now/);
  assert.match(h.text(), /Go back to the chat\. This page updates on its own\./);
  assert.equal(h.app.all((n) => n.tagName === 'BUTTON' || n.tagName === 'INPUT' || n.tagName === 'A').length, 0);
  assert.equal(h.timers.length > 0, true);
  assert.deepEqual(byClass(h, 'assure').length, 0);
});

const TOKEN_NOTE = 'If a one-time payment for this purchase was already set up, it was not cancelled and expires on its own.';
test('token note: one line on a purchase that stopped, only for exactly true, beside the retry hint when there is one', async () => {
  for (const [retry, hint] of [[true, 1], [false, 0]]) {
    const stoppedView = (extra) => view({ ...WORDING_SCREENS.failed, outcome: { ...STOPPED_OUTCOME, retry_hint: retry }, poll_after_seconds: null, ...extra });
    const h = await page(stoppedView({ token_note: true }));
    assert.deepEqual(textsOf(h, 'token-note'), [TOKEN_NOTE]);
    assert.equal(byClass(h, 'back-hint').length, hint);
    for (const said of [undefined, false, 'true', 1]) assert.equal(byClass(await page(stoppedView({ token_note: said })), 'token-note').length, 0);
  }
});

test('ship-to: a long value is drawn whole', async () => {
  const long = 'x'.repeat(256);
  const h = await page(choiceView({ ship_to: { ...SHIP_TO, line1: long } }));
  assert.equal(shipParts(h)[1][0][1], long);
});

test('polling: the first load that is asked to wait goes on loading, and asks again when the answer says', async () => {
  for (const [headers, body, ms] of [[{ 'retry-after': '2' }, {}, 2000], [{ 'retry-after': '7' }, {}, 7000], [{}, { retry_after_seconds: 4 }, 4000],
    [{ 'retry-after': '600' }, {}, 15000], [{}, null, 2000], [{ 'retry-after': 'soon' }, {}, 2000]]) {
    const h = harness({ answers: [{ status: 429, headers, body }, { status: 429, headers, body }, { status: 200, body: view() }] });
    h.start();
    await settle();
    for (let i = 0; i < 2; i += 1) {
      assert.equal(h.app.children.length, 0, 'the shell\'s own "Loading" stays: nothing is drawn over it');
      assert.deepEqual(h.pollTimers().map((x) => x.ms), [ms]);
      h.runNext();
      await settle();
    }
    assert.equal(h.fetches.length, 3);
    assert.ok(h.app.children.length > 0);
  }
  // Once it has an answer, a 429 is a lost read like any other: what is drawn stays, and the second in a row is said.
  const wait = { status: 429, headers: { 'retry-after': '2' }, body: {} };
  const h = harness({ answers: [{ status: 200, body: view() }, wait, wait] });
  h.start();
  await settle();
  for (const said of [false, true]) {
    h.runNext();
    await settle();
    assert.equal(/Reconnecting/.test(h.text()), said);
    assert.match(h.text(), /Add card/);
  }
});

// ---- what was drawn when the buyer pressed: the two writes, and the popup ------------------------------------------

const SEAL = 'a'.repeat(64);
const SEAL2 = 'b'.repeat(64);
const SHIP2 = { ...SHIP_TO, city: 'Zqother' };
const sealed = (b, seal = SEAL, ship_to = SHIP_TO) => ({ ...b, ship_to, ship_to_seal: seal });
const ok = (body) => ({ status: 200, body });
const posted = (h) => h.fetches.filter((f) => f.init.method === 'POST').map((f) => [f.url.split('/').pop(), f.init.headers['X-Agenpas-Shown']]);
/** Run timers until the page reads again. */
async function readsAgain(h) {
  const n = h.fetches.length;
  for (let i = 0; i < 20 && h.fetches.length === n; i += 1) {
    assert.notEqual(h.runNext(), null, 'a timer to run');
    await settle();
  }
  assert.ok(h.fetches.length > n);
}
async function pressed(first, ...after) {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(first)] });
  h.start();
  await settle();
  const [approve] = buttons(h, 'Approve $23.49');
  h.answer(...after);
  if (approve) click(approve);
  else {
    tick(h, checkbox(h));
    advance(h, 4100);
    click(onetap(h));
  }
  await settle();
  return { h, win: pop.opened[0].w };
}

test('pressed beside an address: the write names it; beside none, or one with no seal: it names none; a read never does', async () => {
  for (const [first, want] of [[sealed(choiceView()), SEAL], [choiceView(), undefined], [{ ...choiceView(), ship_to: SHIP_TO }, undefined],
    [sealed(choiceView(), 7), undefined], [{ ...choiceView(), ship_to_seal: SEAL }, undefined]]) {
    const { h } = await pressed(first, ok(confirmedChoice()));
    assert.deepEqual(posted(h), [['card-choice', want]]);
    assert.equal(h.fetches.filter((f) => f.init.method === 'GET' && 'X-Agenpas-Shown' in f.init.headers).length, 0);
  }
});

test('the approval\'s terms name it, wherever they are agreed', async () => {
  const consent = { ...consentView().consent, step: 'approval' };
  for (const body of [view({ ...WORDING_SCREENS.approve, action: null, consent }), view({ ...WORDING_SCREENS.confirming_total, consent })]) {
    const h = harness({ answers: [ok(sealed(body))] });
    h.start();
    await settle();
    tick(h, checkbox(h));
    advance(h, 4100);
    h.answer(ok({ recorded: true }));
    click(buttons(h, 'Agree and continue')[0]);
    await settle();
    assert.deepEqual(posted(h), [['consent', SEAL]]);
  }
});

test('one tap: the terms and the card both name the address drawn at that tap, even when another is drawn in between', async () => {
  const plain = await pressed(sealed(pendingChoiceView()), ok({ recorded: true }), ok(confirmedChoice()));
  assert.deepEqual(posted(plain.h), [['consent', SEAL], ['card-choice', SEAL]]);
  // Another address is drawn while the terms are on their way (the read is answered first).
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(sealed(pendingChoiceView()))] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  advance(h, 4100);
  h.answer(ok({ recorded: true }), ok(sealed(pendingChoiceView(), SEAL2, SHIP2)), ok(confirmedChoice()));
  const btn = onetap(h);
  click(btn);
  h.clock.t += 20000;
  h.listeners.visibilitychange(); // a read, asked before the terms are answered
  await settle();
  await settle();
  const sent = posted(h);
  assert.deepEqual(sent.map((p) => p[1]), sent.map(() => SEAL), JSON.stringify(sent));
  assert.equal(sent[0][0], 'consent');
});

test('the terms refused because the address is another: nothing more goes, the popup is closed, the page reads again and draws it', async () => {
  const { h, win } = await pressed(pendingChoiceView(), { status: 409, body: { error: 'address_changed' } }, ok(sealed(pendingChoiceView())));
  assert.deepEqual(posted(h), [['consent', undefined]]);
  assert.deepEqual([win.closeAsked, win.location.replaced], [true, null]);
  if (!byClass(h, 'ship-to').length) await readsAgain(h);
  assert.deepEqual(shipParts(h), SHIP_LINES);
  assert.equal(Boolean(checkbox(h).checked), false, 'to be agreed again, beside it');
  assert.equal(posted(h).length, 1);
});

test('the card refused because the address is another: the popup is closed, the page says so, reads again and draws it', async () => {
  const { h, win } = await pressed(choiceView(), { status: 409, body: { error: 'address_changed' } }, ok(sealed(choiceView())));
  assert.deepEqual([win.closeAsked, win.location.replaced], [true, null]);
  if (!byClass(h, 'ship-to').length) {
    assert.deepEqual(notes(h), [], 'not while no address is on the page');
    await readsAgain(h);
  }
  assert.deepEqual(shipParts(h), SHIP_LINES);
  assert.deepEqual(notes(h), [ADDRESS_NOTE]);
  assert.equal(posted(h).length, 1, 'nothing goes by itself');
});

test('the card refused that way is drawn again even when the next answer is the one already held', async () => {
  const { h } = await pressed(sealed(choiceView()), { status: 409, body: { error: 'address_changed' } }, ok(sealed(choiceView())));
  await readsAgain(h);
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(posted(h), [['card-choice', SEAL], ['card-choice', SEAL]]);
});

test('the terms name what is drawn, not what the answer carries', async () => {
  for (const [first, want] of [[sealed(pendingChoiceView()), SEAL], [{ ...pendingChoiceView(), ship_to_seal: SEAL }, undefined],
    [sealed(pendingChoiceView(), 7), undefined], [pendingChoiceView(), undefined]]) {
    const { h } = await pressed(first, ok({ recorded: true }), ok(confirmedChoice()));
    assert.deepEqual(posted(h), [['consent', want], ['card-choice', want]]);
  }
});

test('one tap: no other address is drawn until the terms are answered, and the card names the one at the tap', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(sealed(pendingChoiceView()))] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  advance(h, 4100);
  let recorded;
  h.answer({ ...ok({ recorded: true }), wait: new Promise((done) => { recorded = done; }) }, ok(confirmedChoice()));
  click(onetap(h));
  await settle();
  h.clock.t += 10000;
  h.listeners.visibilitychange(); // back on the page: no read goes beside the press
  await settle();
  assert.deepEqual(posted(h), [['consent', SEAL]]);
  assert.equal(h.fetches.length, 2);
  recorded();
  await settle();
  assert.deepEqual(posted(h), [['consent', SEAL], ['card-choice', SEAL]]);
});

test('one tap: the popup opened with the terms loads the passkey page only beside the address drawn at that tap', async () => {
  for (const [first, last, loads] of [[sealed(pendingChoiceView()), sealed(approvalView()), true], [sealed(pendingChoiceView()), sealed(approvalView(), SEAL2, SHIP2), false],
    [pendingChoiceView(), sealed(approvalView()), false], [pendingChoiceView(), approvalView(), true]]) {
    const { h, win } = await pressed(first, ok({ recorded: true }), ok(confirmedChoice()), ok(last));
    if (win.location.replaced === null) await readsAgain(h);
    assert.deepEqual([win.location.replaced === APPROVE_URL, win.closeAsked], [loads, !loads]);
  }
});

test('refused because the address is another: the page reads again within 2 seconds, however slow its polls are', async () => {
  const slow = { poll_after_seconds: 15 };
  for (const [first, refused] of [[sealed(choiceView(slow)), 'card-choice'], [sealed(pendingChoiceView(slow)), 'consent']]) {
    const { h } = await pressed(first, { status: 409, body: { error: 'address_changed' } }, ok(sealed(choiceView(slow), SEAL2, SHIP2)));
    assert.equal(posted(h)[0][0], refused);
    const reads = () => h.fetches.filter((f) => f.init.method === 'GET').length;
    const until = h.clock.t + 2000;
    for (let i = 0; i < 20 && reads() < 2 && h.timers.some((x) => !x.repeat && x.at <= until); i += 1) { h.runNext(); await settle(); }
    assert.equal(reads(), 2, refused);
    assert.match(h.text(), /Zqother/);
  }
});

const ADDRESS_NOTE = 'Something changed. Check the shipping address, then approve again.';
const notes = (h) => h.app.all((n) => n.attrs.role === 'alert').map((n) => n.textContent);
const CHANGED = { status: 409, body: { error: 'address_changed' } };
const approvalTermsView = (over = {}) => approvalView({ action: null, consent: pendingChoiceView().consent, ...over });

test('the terms refused because the address is another: that sentence, beside the address, and never "read the terms again"', async () => {
  for (const screen of [pendingChoiceView(), approvalTermsView()]) {
    const h = harness({ desktop: true, open: popupRecorder().open, answers: [ok(sealed(screen))] });
    h.start();
    await settle();
    tick(h, checkbox(h));
    advance(h, 4100);
    h.answer(CHANGED, ok(sealed(screen, SEAL2, SHIP2)));
    click(buttons(h, '').find((b) => /^Agree/.test(b.textContent)));
    await settle();
    if (!/Zqother/.test(h.text())) await readsAgain(h);
    assert.deepEqual(notes(h), [ADDRESS_NOTE], screen.screen);
    assert.equal(/read the terms again/.test(h.text()), false);
    assert.equal(Boolean(checkbox(h).checked), false);
  }
  // Any other refusal of the terms says what it said.
  const { h } = await pressed(sealed(pendingChoiceView()), { status: 409, body: { error: 'consent_stale' } }, ok(sealed(pendingChoiceView(), SEAL2, SHIP2)));
  assert.match(h.text(), /Please read the terms again/);
  if (!/Zqother/.test(h.text())) await readsAgain(h);
  assert.match(h.text(), /Zqother/);
  assert.deepEqual(notes(h), []);
});

test('that sentence goes with the next press of the terms too', async () => {
  const h = harness({ desktop: true, open: popupRecorder().open, answers: [ok(sealed(pendingChoiceView()))] });
  h.start();
  await settle();
  const agree = async () => {
    tick(h, checkbox(h));
    advance(h, 4100);
    click(onetap(h));
    await settle();
  };
  h.answer(CHANGED, ok(sealed(pendingChoiceView(), SEAL2, SHIP2)));
  await agree();
  if (!/Zqother/.test(h.text())) await readsAgain(h);
  assert.deepEqual(notes(h), [ADDRESS_NOTE]);
  h.answer({ ...ok({ recorded: true }), wait: new Promise(() => {}) });
  await agree();
  assert.deepEqual(posted(h), [['consent', SEAL], ['consent', SEAL2]]);
  assert.deepEqual(notes(h), []);
});

test('that sentence stays beside the address it was said of, and goes with it, with the screen and with the next press', async () => {
  const slow = { poll_after_seconds: 3 };
  const start = async () => {
    const { h } = await pressed(sealed(choiceView(slow)), CHANGED, ok(sealed(choiceView(slow), SEAL2, SHIP2)));
    if (!/Zqother/.test(h.text())) await readsAgain(h);
    assert.deepEqual(notes(h), [ADDRESS_NOTE]);
    return h;
  };
  for (const [name, next, want] of [
    ['the same answer', sealed(choiceView(slow), SEAL2, SHIP2), [ADDRESS_NOTE]],
    ['the same address, another answer', sealed(choiceView({ ...slow, quantity: 7 }), SEAL2, SHIP2), [ADDRESS_NOTE]],
    ['a third address', sealed(choiceView(slow), 'c'.repeat(64), { ...SHIP_TO, city: 'Zqthird' }), []],
    ['the first address back', sealed(choiceView(slow)), []],
    ['drawn alike, sealed otherwise', sealed(choiceView(slow), 'c'.repeat(64), SHIP2), []],
    ['no address any more', choiceView(slow), []],
    ['a seal with no address', { ...choiceView(slow), ship_to_seal: SEAL2 }, []],
    ['another screen', sealed(approvalTermsView(slow), SEAL2, SHIP2), []],
  ]) {
    const h = await start();
    h.answer(ok(next), ok(sealed(choiceView(slow), SEAL2, SHIP2)));
    await readsAgain(h);
    assert.deepEqual(notes(h), want, name);
    if (want.length) continue;
    await readsAgain(h);
    assert.deepEqual(notes(h), [], `${name}: and does not come back with it`);
  }
  const h = await start();
  let answered;
  h.answer({ ...ok(confirmedChoice()), wait: new Promise((done) => { answered = done; }) });
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(notes(h), [], 'the next press');
  answered();
  await settle();
});

test('that sentence is not said when the address read next is the one that was drawn', async () => {
  const { h } = await pressed(sealed(choiceView()), CHANGED, ok(sealed(choiceView())));
  assert.deepEqual(notes(h), [ADDRESS_NOTE], 'until it is read');
  await readsAgain(h);
  assert.deepEqual(notes(h), [], 'and the answer is drawn though it is the one already held');
});

test('that sentence waits for an address: the flag turned on after the page was read', async () => {
  const { h } = await pressed(choiceView({ poll_after_seconds: 3 }), CHANGED, ok(choiceView({ poll_after_seconds: 4 })), ok(sealed(choiceView())));
  await readsAgain(h);
  assert.deepEqual(notes(h), []);
  await readsAgain(h);
  assert.deepEqual(notes(h), [ADDRESS_NOTE]);
});

test('a read asked before the refusal does not decide what is said', async () => {
  const h = harness({ desktop: true, open: popupRecorder().open, answers: [ok(sealed(pendingChoiceView()))] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  advance(h, 4100);
  let refuse;
  let read;
  h.answer({ ...ok(sealed(pendingChoiceView())), wait: new Promise((done) => { read = done; }) }, { ...CHANGED, wait: new Promise((done) => { refuse = done; }) },
    ok(sealed(pendingChoiceView(), SEAL2, SHIP2)));
  h.clock.t += 20000;
  h.listeners.visibilitychange(); // this read is asked first, and answered last
  h.clock.t += 100;
  click(onetap(h));
  await settle();
  refuse();
  await settle();
  read();
  await settle();
  assert.deepEqual(notes(h), [ADDRESS_NOTE]);
  await readsAgain(h);
  assert.match(h.text(), /Zqother/);
  assert.deepEqual(notes(h), [ADDRESS_NOTE]);
});

test('the popup opened beside an address loads nothing by itself when the approval comes without one', async () => {
  for (const first of [sealed(choiceView()), sealed(pendingChoiceView())]) {
    const after = first.consent ? [ok({ recorded: true })] : [];
    const { h, win } = await pressed(first, ...after, ok(confirmedChoice()), ok(approvalView()));
    assert.equal(win.closeAsked, false, 'the confirmed choice carries no address: the popup waits');
    await readsAgain(h);
    assert.deepEqual([win.location.replaced, win.closeAsked], [null, true]);
    assert.ok(h.app.all((n) => /btn-primary/.test(n.className)).length >= 1, 'with its own button');
  }
});

test('polling: a first load that is asked to wait says so after three quiet answers, and goes on', async () => {
  const wait = { status: 429, headers: { 'retry-after': '2' }, body: {} };
  const h = harness({ answers: [wait, wait, wait, wait, wait, wait, { status: 200, body: view() }] });
  h.start();
  await settle();
  for (let i = 0; i < 4; i += 1) { // and one more, as any first lost read
    assert.equal(h.app.children.length, 0);
    h.runNext();
    await settle();
  }
  assert.match(h.text(), /We can't load your purchase right now/);
  h.runNext();
  await settle();
  assert.match(h.text(), /We can't load your purchase right now/);
  h.runNext();
  await settle();
  assert.match(h.text(), /Add card/);
});

test('a stale card is sent again with what was drawn at the press, not with what is drawn by then', async () => {
  const { h } = await pressed(sealed(choiceView()), { status: 409, body: { error: 'card_choice_stale' } }, ok(sealed(choiceView(), SEAL2, SHIP2)), ok(confirmedChoice()));
  h.clock.t += 2100;
  h.listeners.visibilitychange(); // the other address is drawn before the retry
  await settle();
  for (let i = 0; i < 10 && posted(h).length < 2; i += 1) { h.runNext(); await settle(); }
  assert.deepEqual(posted(h).map((p) => p[1]), [SEAL, SEAL]);
});

test('the popup opened by the press loads the passkey page by itself only beside the address that was drawn at the press', async () => {
  for (const [name, first, last, loads] of [
    ['the same', sealed(choiceView()), sealed(approvalView()), true],
    ['drawn only afterwards (the flag turned on in between)', choiceView(), sealed(approvalView()), false],
    ['another one', sealed(choiceView()), sealed(approvalView(), SEAL2, SHIP2), false],
    ['an address with no seal', sealed(choiceView()), { ...approvalView(), ship_to: SHIP_TO }, false],
    ['an address with no seal, none drawn', choiceView(), { ...approvalView(), ship_to: SHIP_TO }, false],
    ['the flag off throughout', choiceView(), approvalView(), true],
  ]) {
    const { h, win } = await pressed(first, ok(confirmedChoice()), ok(last));
    assert.equal(win.closeAsked, false, `${name}: kept while the choice is confirmed`);
    if (win.location.replaced === null) await readsAgain(h);
    assert.deepEqual([win.location.replaced === APPROVE_URL, win.closeAsked], [loads, !loads], name);
    if (!loads) {
      assert.equal(byClass(h, 'ship-to').length, 1, `${name}: drawn`);
      assert.ok(h.app.all((n) => /btn-primary/.test(n.className)).length >= 1, `${name}: with its own button`);
    }
  }
});

test('the popup waits through an answer that carries the same address on the way, and not through one that carries another', async () => {
  for (const [mid, kept] of [[sealed(confirmedChoice()), true], [sealed(confirmedChoice(), SEAL2, SHIP2), false]]) {
    const { h, win } = await pressed(sealed(choiceView()), ok(mid), ok(sealed(approvalView())));
    assert.equal(win.closeAsked, !kept);
    await readsAgain(h);
    assert.equal(win.location.replaced === APPROVE_URL, kept);
  }
});

test('the address that counts is the one on the page now: gone from the page, it is named by no write', async () => {
  const h = harness({ answers: [ok(sealed(choiceView())), ok(choiceView({ poll_after_seconds: 3 })), ok(confirmedChoice())] });
  h.start();
  await settle();
  await readsAgain(h);
  assert.equal(byClass(h, 'ship-to').length, 0);
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(posted(h), [['card-choice', undefined]]);
});


// ---- the breakdown: a built maximum's parts before paying, the store's shipping and tax after ----------------------

const BUILT = { unit_price_minor: 1199, quoted_total_minor: 2379, final_total_minor: null, shipping_minor: null, tax_minor: null,
  ceiling: 'allowance', ceiling_parts: { items_minor: 1199, tax_allowance_minor: 180, shipping_allowance_minor: 1000 } };

test('panel: a maximum we built lists the item, the tax allowance and the shipping allowance under it', async () => {
  const approve = view({
    state: 'awaiting_buyer_authorization', screen: 'approve', amounts: BUILT,
    action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
  });
  const h = harness({ answers: [{ status: 200, body: approve }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'hero-amount').map((n) => n.textContent), ['$23.79']);
  assert.deepEqual(byClass(h, 'hero-part').map((n) => n.textContent), ['Item $11.99', 'Tax allowance $1.80', 'Shipping allowance $10.00']);
  assert.equal(byClass(h, 'hero-sub').length, 0);
  assert.match(h.text(), /including an allowance for shipping and tax/);
});

test('panel: a built maximum without its parts shows the maximum alone', async () => {
  const approve = view({
    state: 'awaiting_buyer_authorization', screen: 'approve', amounts: { ...BUILT, ceiling_parts: null },
    action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
  });
  const h = harness({ answers: [{ status: 200, body: approve }] });
  h.start();
  await settle();
  assert.equal(byClass(h, 'hero-part').length, 0);
  assert.deepEqual(byClass(h, 'hero-amount').map((n) => n.textContent), ['$23.79']);
});

test('done: the store\'s shipping and tax are listed on an A2A order, and never split from a store quote', async () => {
  const order = { reference: '129217', status_url: null, total_unparsed: false, reference_withheld: false };
  const paid = { ...BUILT, final_total_minor: 2198, shipping_minor: 999, tax_minor: 0 };
  const h = harness({ answers: [{ status: 200, body: view({ state: 'completed', screen: 'done', terminal: true, action: null,
    poll_after_seconds: null, amounts: paid, order }) }] });
  h.start();
  await settle();
  const rows = byClass(h, 'row').map((n) => n.textContent);
  assert.deepEqual(rows.slice(0, 5), ['Order number 129217', 'Items $11.99', 'Shipping $9.99', 'Tax $0.00', 'Total charged $21.98']);
  assert.equal(byClass(h, 'hero-part').length, 0);

  const reap = { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: 2297, shipping_minor: 399, tax_minor: 150, ceiling: 'quote' };
  const h2 = harness({ answers: [{ status: 200, body: view({ state: 'completed', screen: 'done', terminal: true, action: null,
    poll_after_seconds: null, amounts: reap, order }) }] });
  h2.start();
  await settle();
  assert.equal(byClass(h2, 'row').some((n) => /^(Items|Shipping|Tax)/.test(n.textContent)), false);
});

// ---- in an agent's app (?in_app=1): "Open in your browser", a fallback -------------------------------------------

function inAppOpen(h) {
  return h.app.all((n) => n.className === 'in-app-open')[0] || null;
}

test('in an agent\'s app: the card step offers "Open in your browser" with this page\'s own link; nothing moves on its own', async () => {
  const h = harness({ search: '?in_app=1', answers: [{ status: 200, body: view() }] });
  h.start();
  await settle();
  assert.deepEqual(h.replaced, [`/agenpas/p/${PID}?in_app=1`]); // the marker stays for a reload; the token does not
  const open = inAppOpen(h);
  assert.ok(open, 'offered on the card step');
  assert.match(h.text(), /Trouble paying in this app\?/);
  assert.equal(sheets(h).length, 0); // no sheet until tapped
  assert.equal(h.location.assigned, undefined);
  let shown = false;
  for (const fn of open.listeners.click) fn();
  const sheet = sheets(h)[0];
  assert.equal(sheet.tagName, 'DIALOG');
  sheet.showModal = () => { shown = true; };
  for (const fn of open.listeners.click) fn();
  assert.equal(shown, true);
  const [input] = sheet.all((n) => n.tagName === 'INPUT');
  const [go] = sheet.all((n) => n.tagName === 'A');
  // The page's own path and token: never `in_app` (the offer stays behind) and never the preview.
  assert.equal(input.value, `https://agenpas.example/agenpas/p/${PID}#t=${TOKEN}`);
  assert.equal(go.href, input.value);
  assert.equal(go.hidden, false);
  assert.match(sheet.textContent, /Open this page in Safari or Chrome/);
  assert.equal(go.target, '_blank');
  assert.equal(go.rel, 'noreferrer');
  assert.match(sheet.textContent, /for this purchase only/);
});

test('in an agent\'s app: not offered once the purchase is final, nor on Shop Pay\'s review; never without the marker', async () => {
  const done = view({ state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null,
    order: { merchant_order_id: '1001', total_unparsed: false }, amounts: { final_total_minor: 1800, shipping_minor: 0, tax_minor: 0, unit_price_minor: 1800 } });
  for (const [name, body, search] of [
    ['final', done, '?in_app=1'],
    ['shop pay review', view({ screen: 'shop_pay_review', action: null }), '?in_app=1'],
    ['no marker', view(), ''],
    ['another value', view(), '?in_app=true'],
  ]) {
    const h = harness({ search, answers: [{ status: 200, body }] });
    h.start();
    await settle();
    assert.equal(inAppOpen(h), null, name);
  }
});


test('in an agent\'s app on /agenpaz/p/: the browser link keeps the path the page was opened on', async () => {
  const h = harness({ search: '?in_app=1', pathname: `/agenpaz/p/${PID}`, answers: [{ status: 200, body: view() }] });
  h.start();
  await settle();
  for (const fn of inAppOpen(h).listeners.click) fn();
  const [input] = sheets(h)[0].all((n) => n.tagName === 'INPUT');
  assert.equal(input.value, `https://agenpas.example/agenpaz/p/${PID}#t=${TOKEN}`);
});

test('a refused sole card needs a buyer tap to add another card', async () => {
  const h = harness({answers:[{status:200, body:choiceView({card_choice:{choose_another:true, cards:[], confirmed:false}})},
    {status:200, body:choiceView({card_choice:{...choiceView().card_choice, new_card:true}})}]});
  h.start();
  await settle();
  assert.match(h.text(), /Add another card/);
  assert.equal(cardPosts(h).length, 0);
  click(buttons(h, 'Add card')[0]);
  await settle();
  assert.deepEqual(JSON.parse(cardPosts(h)[0].init.body), {new_card:true});
});

test('expired discount fetches a fresh review instead of sending the old tap', async () => {
  const review = { currency: 'USD', total_minor: 1899, subtotal_minor: 1999, shipping_minor: 500, tax_minor: 100,
    pay_by: new Date(T0 + 1000).toISOString(), ship_to: {}, pay_with: 'Shop Pay',
    promotion_breakdown: require('../contracts/agenpaz-promotion-checkout-v1.json') };
  const h = harness({ answers: [
    { status: 200, body: view({ screen: 'shop_pay_review', wallet: 'shop_pay', action: null }) },
    { status: 200, body: review }, { status: 409, body: { error: 'checkout_changed' } },
  ] });
  h.start();
  await settle();
  h.clock.t += 1500;
  click(buttons(h, 'Pay $18.99')[0]);
  await settle();
  assert.equal(h.fetches.length, 3);
  assert.match(h.fetches[2].url, /shop-review$/);
  assert.equal(h.fetches[2].init.method, 'GET');
  assert.equal(buttons(h, 'Pay $18.99').length, 0);
});

test('a changed checkout returning to review between polls needs a fresh buyer tap', async () => {
  const screen = view({ screen: 'shop_pay_review', wallet: 'shop_pay', action: null });
  const review = { currency: 'USD', total_minor: 1899, subtotal_minor: 1999, shipping_minor: 500, tax_minor: 100,
    pay_by: new Date(T0 + 60000).toISOString(), ship_to: {}, pay_with: 'Shop Pay',
    promotion_breakdown: require('../contracts/agenpaz-promotion-checkout-v1.json') };
  const h = harness({ answers: [
    { status: 200, body: screen }, { status: 200, body: review }, { status: 202, body: { accepted: true } },
    { status: 200, body: screen }, { status: 200, body: { ...review, promotion_breakdown: undefined, total_minor: 2599 } },
  ] });
  h.start();
  await settle();
  click(buttons(h, 'Pay $18.99')[0]);
  await settle();
  h.runNext();
  await settle();
  assert.match(h.text(), /store updated your checkout/i);
  assert.equal(buttons(h, 'Pay $25.99').length, 1);
  assert.equal(h.fetches.filter(f => f.init.method === 'POST').length, 1);
});

test('an itemized answer without a live deadline never shows a Pay button, savings, or an expired-offer retry loop', async () => {
  for (const pay_by of [null, undefined, 'invalid', new Date(T0).toISOString()]) {
    const review = { currency: 'USD', total_minor: 1899, subtotal_minor: 1999, pay_by,
      promotion_breakdown: require('../contracts/agenpaz-promotion-checkout-v1.json') };
    const screen = view({ screen: 'shop_pay_review', wallet: 'shop_pay', action: null });
    const h = harness({ answers: [{ status: 200, body: screen }, { status: 200, body: review }, { status: 200, body: screen }] });
    h.start();
    await settle();
    h.runNext();
    await settle();
    assert.doesNotMatch(h.text(), /Pay \$18\.99|Item discount|Shipping discount|offer expired/i);
    assert.match(h.text(), /couldn't get your total/i);
    assert.equal(h.fetches.filter(f => /shop-review$/.test(f.url)).length, 1);
    assert.equal(h.fetches.filter(f => f.init.method === 'POST').length, 0);
  }
});

test('after Pay a pre-tap snapshot from a different instance cannot reopen the review, even after placing', async () => {
  const screen = view({ screen: 'shop_pay_review', wallet: 'shop_pay', action: null });
  const review = { currency: 'USD', total_minor: 1899, pay_with: 'Shop Pay', ship_to: {} };
  const placing = view({ screen: 'placing', wallet: 'shop_pay', action: null });
  const h = harness({ answers: [
    { status: 200, body: screen }, { status: 200, body: review }, { status: 202, body: { accepted: true } },
    { status: 200, body: screen, headers: { 'x-agenpas-review-age-ms': '2100' } },
    { status: 200, body: placing },
    { status: 200, body: screen, headers: { 'x-agenpas-review-age-ms': '15000' } },
    { status: 200, body: screen, headers: { 'x-agenpas-review-age-ms': '100' } },
    { status: 200, body: { ...review, total_minor: 2599 } },
  ] });
  h.start();
  await settle();
  click(buttons(h, 'Pay $18.99')[0]);
  await settle();
  for (let i = 0; i < 3; ++i) {
    h.runNext();
    await settle();
    assert.equal(h.fetches.length, 4 + i, 'the regular poll only');
    assert.doesNotMatch(h.text(), /store updated|Getting your total|Pay \$18\.99/i);
  }
  h.runNext();
  await settle();
  assert.equal(buttons(h, 'Pay $25.99').length, 1);
  assert.equal(h.fetches.filter(f => f.init.method === 'POST').length, 1);
});

test('a browser poll already in flight when Pay is accepted cannot bring back the old review', async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const screen = view({ screen: 'shop_pay_review', wallet: 'shop_pay', action: null });
  const review = { currency: 'USD', total_minor: 1899, pay_with: 'Shop Pay', ship_to: {} };
  const h = harness({ answers: [
    { status: 200, body: screen }, { status: 200, body: review }, { status: 200, body: screen, wait },
    { status: 202, body: { accepted: true } }, { status: 200, body: view({ screen: 'placing', wallet: 'shop_pay', action: null }) },
  ] });
  h.start();
  await settle();
  h.runNext();
  await settle();
  click(buttons(h, 'Pay $18.99')[0]);
  await settle();
  release();
  await settle();
  assert.equal(h.fetches.length, 4);
  assert.doesNotMatch(h.text(), /store updated|Getting your total|Pay \$18\.99/i);
  h.runNext();
  await settle();
  assert.equal(h.fetches.length, 5);
  assert.equal(h.fetches.filter(f => /shop-review$/.test(f.url)).length, 1);
  assert.equal(h.fetches.filter(f => f.init.method === 'POST').length, 1);
});

test('confirmation never renders shipping status, even if a response includes shipment data', async () => {
  const order = { reference: '#1001', status_url: 'https://merchant.example/orders/1001', total_unparsed: false };
  const completed = view({
    state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null, order,
    amounts: { final_total_minor: 2297 },
  });
  async function render(body) {
    const h = harness({ answers: [{ status: 200, body }] });
    h.start();
    await settle();
    assert.equal(h.fetches.length, 1);
    assert.equal(h.pollTimers().length, 0);
    const links = h.app.all(n => n.tagName === 'A');
    assert.equal(links.length, 1);
    assert.equal(links[0].href, order.status_url);
    assert.equal(links[0].rel, 'noopener noreferrer');
    return h.text();
  }
  const expected = await render(completed);
  assert.match(expected, /Your order is placed/);
  assert.match(expected, /#1001/);
  assert.match(expected, /View your order at merchant\.example/);
  assert.doesNotMatch(expected, /tracking|shipment|delivery|shipping status|in transit|delivered|returned|exception|carrier/i);
  for (const coverage of ['store_link', 'receipt_only', 'automatic']) {
    for (const status of ['delivered', 'returned', 'exception', 'in_transit']) {
      const tracking = {
        order_state: 'placed', coverage, delivery_summary: coverage === 'automatic' ? status : 'unknown',
        freshness: status === 'in_transit' ? 'stale' : 'current', last_checked_at: '2026-11-17T10:00:00Z',
        packages: coverage === 'automatic' ? [{ package_id: 'pkg_01', status, source: 'carrier',
          event_at: '2026-11-17T09:30:00Z', carrier: 'Sample Parcel', estimated_delivery_date: '2026-11-19' }] : [],
      };
      assert.equal(await render({ ...completed, tracking, order: { ...order, tracking } }), expected);
    }
  }
});

test('completed receipt keeps a private store link when the number is unavailable', async () => {
  const url = 'https://merchant.example/orders/opaque?key=private-test%2Fx&lang=en';
  const body = view({ state: 'completed', screen: 'done', terminal: true, action: null,
    poll_after_seconds: null, order: {reference: null, reference_withheld: true, status_url: url},
    amounts: {final_total_minor: 2297} });
  const h = harness({answers:[{status:200, body}]});
  h.start();
  await settle();
  const links = h.app.all(n => n.tagName === 'A');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, url);
  assert.equal(links[0].rel, 'noopener noreferrer');
  assert.match(h.text(), /Check the store’s order page or confirmation email/);
  assert.doesNotMatch(h.text(), /private-test|tracking|shipment|delivery status|shipping status/i);
});

test('a bearer receipt offers no store button and only a hosted-page purchase sends no cookies', async () => {
  const { projectPurchaseView } = require('../src/agenpas/view');
  for (const prefix of ['pp_', 'ap_', 'rp_', 'sp_']) {
    const id = prefix + '0'.repeat(24);
    const body = projectPurchaseView({
      purchase_id: id, state: 'completed', rail_state: 'completed', rail: prefix === 'sp_' ? 'shop_pay' : 'a2a',
      detail: { merchant_domain: 'merchant.example', merchant_order_status_url: 'https://merchant.example/orders/opaque?key=private-test',
        last_error_code: 'checkout_order_reference_withheld' },
    }, { purchaseId: id });
    const h = harness({ pathname: '/agenpaz/p/' + id, answers: [{ status: 200, body }] });
    h.start();
    await settle();
    assert.equal(h.fetches.length, 1);
    assert.equal(h.fetches[0].init.credentials, prefix === 'rp_' ? 'omit' : 'same-origin');
    assert.equal(h.app.all(n => n.tagName === 'A').length, 0);
    assert.match(h.text(), /confirmation email/);
    assert.doesNotMatch(h.text(), /private-test|View your order|order page/);
  }
});

// ---- the remembered browser (AGENPAS_BROWSER_MEMORY_ENABLED; the API sends `browser_memory`, `card_choice.withheld`, ---
// ---- `browser_handover`) -----------------------------------------------------------------------------------------------

async function acceptCardStep(h) {
  tick(h, checkbox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 503, body: { error: 'unavailable' } });
  const button = findAll(h, (n) => n.tagName === 'BUTTON' && /^Agree/.test(n.textContent))[0];
  for (const fn of button.listeners.click) fn();
  await settle();
  return h.fetches.find((f) => f.init.method === 'POST');
}

test('remembered browser: the card step says so, and accepting sends `remember` with the origin\'s cookies', async () => {
  const h = harness({ answers: [{ status: 200, body: consentView({ browser_memory: 'new' }) }] });
  h.start();
  await settle();
  assert.match(h.text(), /This browser will remember your card, so it also works with your other AI assistants\./);
  assert.equal(buttons(h, "Don't remember").length, 1);
  const post = await acceptCardStep(h);
  assert.deepEqual(JSON.parse(post.init.body), { step: 'card_binding', offer_id: OFFER.id, issued_at: OFFER.issued_at, remember: true });
  assert.equal(post.init.credentials, 'same-origin');
  assert.doesNotMatch(h.text(), /remember/, 'said once: not after the terms are accepted');
});

test('remembered browser: "Don\'t remember" and "Not you?" keep the tick, say so and send `remember: false`', async () => {
  for (const [memory, label] of [['new', "Don't remember"], ['known', 'Not you?']]) {
    const h = harness({ answers: [{ status: 200, body: consentView({ browser_memory: memory }) }] });
    h.start();
    await settle();
    if (memory === 'known') assert.match(h.text(), /This browser remembers your card\./);
    tick(h, checkbox(h));
    click(buttons(h, label)[0]);
    await settle();
    assert.match(h.text(), /This browser won't remember your card\./);
    assert.equal(checkbox(h).checked, true);
    assert.equal(buttons(h, label).length, 0);
    const post = await acceptCardStep(h);
    assert.equal(JSON.parse(post.init.body).remember, false);
  }
});

test('remembered browser: nothing about it on the page without the notice, and no page is opened ahead for a known one', async () => {
  const plain = harness({ answers: [{ status: 200, body: consentView() }] });
  plain.start();
  await settle();
  assert.doesNotMatch(plain.text(), /This browser/);
  const opened = [];
  const h = harness({ desktop: true, open: (...x) => { opened.push(x); return null; }, answers: [{ status: 200, body: consentView({ browser_memory: 'known' }) }] });
  h.start();
  await settle();
  await acceptCardStep(h);
  assert.equal(opened.length, 0);
});

test('saved cards of another browser: none is named, and the page just asks for a card', async () => {
  const withheld = choiceView({ card_choice: { confirmed: false, withheld: true, cards: [] } });
  const h = harness({ answers: [{ status: 200, body: withheld }, { status: 200, body: choiceView({ card_choice: { confirmed: false, withheld: true, cards: [], new_card: true } }) }] });
  h.start();
  await settle();
  assert.match(h.text(), /Add a card\s*You'll enter it on our payment partner's secure page\./);
  assert.doesNotMatch(h.text(), /saved card|Approve your purchase|Check the card|Pay with/i);
  assert.equal(buttons(h, 'Change').length, 0);
  click(findAll(h, (n) => n.tagName === 'BUTTON' && /^Add card$/.test(n.textContent))[0]);
  await settle();
  const post = h.fetches.find((f) => f.init.method === 'POST');
  assert.deepEqual(JSON.parse(post.init.body), { new_card: true });
  assert.match(h.text(), /Getting the secure card page ready/);
  const confirmed = harness({ answers: [{ status: 200, body: choiceView({ card_choice: { confirmed: true, withheld: true, cards: [] } }) }] });
  confirmed.start();
  await settle();
  assert.match(confirmed.text(), /Your saved card/);
  assert.match(confirmed.text(), /Getting the secure page ready/);
});

test('the hand-over: read from the link once, kept with the token, sent only as a header, and passed on by "another browser"', async () => {
  const B = 'h'.repeat(43);
  const h = harness({ hash: `#t=${TOKEN}&b=${B}`, answers: [{ status: 200, body: choiceView() }] });
  h.start();
  await settle();
  assert.equal(h.fetches[0].init.headers['X-Agenpas-Browser'], B);
  assert.equal(h.fetches[0].url.includes(B), false);
  assert.equal(h.replaced.some((u) => String(u).includes(B)), false);
  assert.equal(h.storage.get(`agenpas:b:${PID}`), B);
  const plain = harness({ answers: [{ status: 200, body: choiceView() }] });
  plain.start();
  await settle();
  assert.equal('X-Agenpas-Browser' in plain.fetches[0].init.headers, false);
  const junk = harness({ hash: `#t=${TOKEN}&b=short`, answers: [{ status: 200, body: choiceView() }] });
  junk.start();
  await settle();
  assert.equal('X-Agenpas-Browser' in junk.fetches[0].init.headers, false);
});

// ---- the step's button on the first screen -------------------------------------------------------------------------

/** Gives the page a root element and a `.dock` lookup, as a browser has: what `--dock` was set to, newest last. */
function withDockRoom(h, height) {
  const set = [];
  h.document.documentElement = { style: { setProperty: (k, v) => set.push([k, v]) } };
  h.document.querySelector = (sel) => {
    if (sel !== '.dock') return null;
    const node = h.app.all((n) => n.className.split(' ').includes('dock'))[0] || null;
    if (node) node.offsetHeight = height;
    return node;
  };
  return set;
}
const docks = (h) => h.app.all((n) => n.className.split(' ').includes('dock'));

test('first screen: the terms, their box and the one button sit together in the bar held at the bottom, once', async () => {
  const h = harness({ answers: [{ status: 200, body: pendingChoiceView() }] });
  const set = withDockRoom(h, 204);
  h.start();
  await settle();
  assert.equal(docks(h).length, 1);
  const bar = docks(h)[0];
  assert.equal(bar.all((n) => n.tagName === 'INPUT').length, 1);
  assert.match(bar.textContent, /Before you approve, read the/);
  assert.equal(bar.all((n) => n.tagName === 'BUTTON' && /Agree and approve \$23\.49/.test(n.textContent)).length, 1);
  assert.equal(bar.all((n) => /\bcard-row\b/.test(n.className)).length, 0, 'the card row itself scrolls with the page');
  assert.deepEqual(set[set.length - 1], ['--dock', '204px'], 'the page keeps the room of the bar at its end');
});

test('first screen: Approve and the hosted button are held too; without a button to press no room is kept', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView() }] });
  const set = withDockRoom(h, 86);
  h.start();
  await settle();
  assert.equal(docks(h).length, 1);
  assert.match(docks(h)[0].textContent, /Approve \$23\.49/);
  assert.deepEqual(set[set.length - 1], ['--dock', '86px']);
  // The card confirmed: nothing to press until the page exists.
  const confirmed = harness({ answers: [{ status: 200, body: choiceView({ card_choice: { ...choiceView().card_choice, confirmed: true } }) }] });
  const none = withDockRoom(confirmed, 86);
  confirmed.start();
  await settle();
  assert.equal(docks(confirmed).length, 0);
  assert.deepEqual(none[none.length - 1], ['--dock', '0px']);

  const hosted = harness({ answers: [{ status: 200, body: view({
    state: 'awaiting_buyer_authorization', screen: 'approve',
    amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, final_total_minor: null, shipping_minor: 399, tax_minor: 150 },
    action: { kind: 'approval', url: 'https://pay.partner.example/approve?s=1', expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' },
  }) }] });
  hosted.start();
  await settle();
  assert.equal(docks(hosted).length, 1);
  assert.equal(docks(hosted)[0].all((n) => /\bbtn-primary\b/.test(n.className)).length, 1);
});

test('first screen: the room follows the bar when its height changes, and only the bar on the page is watched', async () => {
  const h = harness({ answers: [{ status: 200, body: pendingChoiceView() }] });
  let height = 204;
  const set = withDockRoom(h, 204);
  h.document.querySelector = () => { const n = docks(h)[0] || null; if (n) n.offsetHeight = height; return n; };
  const seen = [];
  let fire = null;
  h.window.ResizeObserver = class {
    constructor(fn) { fire = fn; }
    observe(node) { seen.push(node); }
    disconnect() { seen.length = 0; }
  };
  h.start();
  await settle();
  assert.deepEqual(seen, [docks(h)[0]]);
  height = 240; // e.g. an error under the button
  fire();
  assert.deepEqual(set[set.length - 1], ['--dock', '240px']);
  click(buttons(h, 'Change')[0]);
  await settle();
  assert.deepEqual(seen, [docks(h)[0]], 'the bar of the page as it is now');
});

test('first screen: held at the bottom on a phone, never on one held sideways', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'agenpas', 'assets', 'app.css'), 'utf8');
  const at = css.indexOf('@media (max-width: 899.98px) and (min-height: 480px) {');
  assert.ok(at > 0);
  const block = css.slice(at, css.indexOf('\n}\n', at));
  assert.match(block, /\.dock \{[^}]*position: fixed;[^}]*bottom: 0;[^}]*background: var\(--surface\);/);
  assert.match(block, /\.shell \{ padding-bottom: var\(--dock, 0px\); \}/);
  assert.equal((css.match(/position: fixed/g) || []).length, 1, 'fixed only inside that block');
});

test('card choice: nothing explains the approval above the card; Shopify\'s "Default Title" is not shown as a choice', async () => {
  const h = harness({ answers: [{ status: 200, body: { ...pendingChoiceView(), variant_title: 'Default Title', quantity: 1 } }] });
  h.start();
  await settle();
  assert.doesNotMatch(h.text(), /Check the card, then approve|Default Title/);
  assert.deepEqual(byClass(h, 'hero-item-meta').map((n) => n.textContent), ['Qty 1']);

  const real = harness({ answers: [{ status: 200, body: { ...pendingChoiceView(), variant_title: '30ml', quantity: 1 } }] });
  real.start();
  await settle();
  assert.deepEqual(byClass(real, 'hero-item-meta').map((n) => n.textContent), ['30ml · Qty 1']);
});

/** A 390x664 phone: the rows' places on the page, the bar's height by what it shows, and the page's scroll. */
function smallPhone(h, { width = 390, height = 664, pay = [560, 627], ship = [640, 780], bar = 204, line = 26, position = 'fixed' } = {}) {
  const at = { width, height, bar };
  Object.defineProperty(h.window, 'innerWidth', { get: () => at.width, configurable: true });
  Object.defineProperty(h.window, 'innerHeight', { get: () => at.height, configurable: true });
  h.window.scrollY = 0;
  h.window.getComputedStyle = () => ({ position });
  h.document.documentElement = { style: { setProperty: (k, v) => { at.room = v; } } };
  h.document.querySelector = (sel) => {
    if (sel !== '.dock') return null;
    for (const n of h.app.all((x) => /\brow\b/.test(x.className))) {
      const [top, bottom] = /\bcard-row\b/.test(n.className) || /^Pay with/.test(n.textContent) ? pay : ship;
      n.getBoundingClientRect = () => ({ top: top - h.window.scrollY, bottom: bottom - h.window.scrollY });
    }
    const node = docks(h)[0] || null;
    if (node) Object.defineProperty(node, 'offsetHeight', { get: () => at.bar + line * barLines(h).length, configurable: true });
    return node;
  };
  return at;
}
const barLines = (h) => (docks(h)[0] ? docks(h)[0].all((n) => n.className === 'dock-line' && !n.hidden) : [])
  .map((n) => n.children[0].children.map((c) => c.textContent).join('').replace(/\s+/g, ' '));
const barChange = (h) => (barLines(h).length ? docks(h)[0].all((n) => n.className === 'dock-change') : []);
const barNotes = (h) => (docks(h)[0] ? docks(h)[0].all((n) => /\bform-error\b/.test(n.className)).map((n) => n.textContent) : []);
async function onPhone(body, phone, more = []) {
  const h = harness({ answers: [{ status: 200, body }, ...more] });
  const at = smallPhone(h, phone);
  h.start();
  await settle();
  return { h, at };
}
const PAY_LINE = 'Pay with Visa ending 4242';

test('first screen, 390x664: the card behind the bar is said in the bar; the address only in its own section', async () => {
  for (const [name, body] of [
    ['terms and card', { ...pendingChoiceView(), ship_to: SHIP_TO }],
    ['card', choiceView({ ship_to: SHIP_TO })],
  ]) {
    const { h, at } = await onPhone(body);
    assert.deepEqual(barLines(h), [PAY_LINE], name);
    assert.equal(at.room, '230px', name);
    assert.deepEqual(shipParts(h), SHIP_LINES, `${name}: whole, in the page`);
    assert.doesNotMatch(docks(h)[0].textContent, /Ship to|Zqcity/, name);
    assert.ok(docks(h)[0].all((n) => n.className === 'dock-line-text').every((n) => n.attrs['aria-hidden'] === 'true'));
    assert.ok(docks(h)[0].all((n) => n.className === 'dock-line').every((n) => !n.attrs['aria-hidden']), 'its Change is not hidden from a screen reader');
    assert.deepEqual(barChange(h).map((n) => [n.textContent, n.attrs['aria-label']]), [['Change', 'Change card']], name);
  }
});

test('first screen: once the terms are accepted there is no bar, and the card is not said a second time in the page', async () => {
  const termsThenPage = view({ ...WORDING_SCREENS.approve, payment_card: { label: 'Visa', last4: '4242' }, action: null, consent: pendingChoiceView().consent, ship_to: SHIP_TO });
  for (const [name, body, after] of [
    ['one tap, the card on its way', { ...pendingChoiceView(), ship_to: SHIP_TO }, [{ status: 200, body: { recorded: true } }, { ...ok({}), wait: new Promise(() => {}) }]],
    ['terms, then the page: the next read still offers them', termsThenPage, [{ status: 200, body: { recorded: true } }, ok(termsThenPage)]],
  ]) {
    const { h, at } = await onPhone(body);
    tick(h, checkbox(h));
    advance(h, 4100);
    h.answer(...after);
    click(buttons(h, 'Agree and')[0]);
    await settle();
    assert.match(h.text(), /Thanks\. You'll approve on/, name);
    assert.equal(docks(h).length, 0, name);
    assert.equal(byClass(h, 'dock-line').length, 0, name);
    assert.equal(at.room, '0px', name);
  }
});

test('first screen: a card row that fits above the bar is not repeated, nor on a phone held sideways', async () => {
  for (const [phone, lines] of [[{ height: 831 }, []], [{ height: 830 }, [PAY_LINE]], [{ width: 844, height: 390, position: 'static' }, []]]) {
    const { h } = await onPhone({ ...pendingChoiceView(), ship_to: SHIP_TO }, phone);
    assert.deepEqual(barLines(h), lines, JSON.stringify(phone));
  }
});

test('first screen: scrolling, and the phone\'s own bars going away, never take the card out of the bar', async () => {
  const h = harness({ answers: [{ status: 200, body: pendingChoiceView() }] });
  const at = smallPhone(h);
  let resized = null;
  h.window.addEventListener = (name, fn) => { if (name === 'resize') resized = fn; };
  h.start();
  await settle();
  h.window.scrollY = 300;
  resized();
  assert.deepEqual(barLines(h), [PAY_LINE]);
  at.height = 1000;
  resized();
  assert.deepEqual(barLines(h), [PAY_LINE], 'the same width: no jump mid-scroll');
  at.width = 700;
  resized();
  assert.deepEqual(barLines(h), [], 'the phone was turned: looked at anew');
});

test('first screen, 390x664: why the card was not taken is said in the bar, beside the button', async () => {
  for (const [answer, says] of [
    [{ status: 429, body: { error: 'rate_limited' } }, 'Too many tries. Wait a minute, then try again.'],
    [{ status: 503, body: { error: 'unavailable' } }, "We couldn't approve that just now. Please try again in a moment."],
    [{ lost: true }, "We couldn't approve that just now. Please try again in a moment."],
    [{ status: 409, body: { error: 'card_choice_not_offered' } }, 'Your saved cards changed. Check the card, then approve again.'],
  ]) {
    const { h } = await onPhone(choiceView({ ship_to: SHIP_TO }));
    assert.deepEqual(barNotes(h), []);
    h.answer(answer, { status: 200, body: choiceView({ ship_to: SHIP_TO }) });
    click(buttons(h, 'Approve')[0]);
    await settle();
    assert.deepEqual(barNotes(h), [says]);
    assert.deepEqual(notes(h), [says], 'once, and announced');
    assert.deepEqual(barLines(h), [PAY_LINE]);
  }
  // With the terms on the same tap: recorded, then the card is refused.
  const { h } = await onPhone({ ...pendingChoiceView(), ship_to: SHIP_TO });
  tick(h, checkbox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 429, body: { error: 'rate_limited' } });
  click(onetap(h));
  await settle();
  assert.deepEqual(barNotes(h), ['Too many tries. Wait a minute, then try again.'], 'at once');
  h.answer({ status: 200, body: choiceView({ ship_to: SHIP_TO }) });
  await readsAgain(h);
  assert.equal(buttons(h, 'Approve').length, 1);
  assert.deepEqual(barNotes(h), ['Too many tries. Wait a minute, then try again.'], 'and beside the button to press again');
  // A card that is gone.
  const gone = await onPhone(choiceView({ card_choice: { ...choiceView().card_choice, choose_another: true } }));
  assert.deepEqual(barNotes(gone.h), ['That card is unavailable. Choose another card to continue.']);
});

test('first screen, 390x664: a changed address is said in the bar, and its section is scrolled into view, once', async () => {
  const slow = { poll_after_seconds: 3 };
  const h = harness({ answers: [ok(sealed(choiceView(slow)))] });
  smallPhone(h);
  const brought = [];
  const create = h.document.createElement;
  h.document.createElement = (tag) => {
    const node = create(tag);
    node.scrollIntoView = (how) => brought.push([node.textContent, how.block]);
    return node;
  };
  h.start();
  await settle();
  h.answer(CHANGED, ok(sealed(choiceView(slow), SEAL2, SHIP2)));
  click(buttons(h, 'Approve')[0]);
  await settle();
  if (!/Zqother/.test(h.text())) await readsAgain(h);
  assert.deepEqual(barNotes(h), [ADDRESS_NOTE]);
  assert.deepEqual(notes(h), [ADDRESS_NOTE], 'once');
  assert.equal(brought.length, 1);
  assert.match(brought[0][0], /^Ship to .*Zqother/, 'the new address, not the one that was drawn');
  assert.equal(brought[0][1], 'nearest');
  // Drawn again (here: the picker opened and closed): the page is not moved under the buyer.
  click(buttons(h, 'Change')[0]);
  click(buttons(h, 'Use this card')[0]);
  await settle();
  assert.deepEqual(barNotes(h), [ADDRESS_NOTE]);
  assert.equal(brought.length, 1);
});

// ---- every step's main button is in the bar ------------------------------------------------------------------------

const mains = (h) => h.app.all((n) => /\bbtn-primary\b/.test(n.className));
const inBar = (h) => mains(h).filter((n) => docks(h)[0] && docks(h)[0].all((x) => x === n).length === 1).map((n) => n.textContent);
const SHOP_REVIEW = { currency: 'USD', total_minor: 2349, subtotal_minor: 1800, shipping_minor: 399, tax_minor: 150, pay_with: 'Shop Pay',
  ship_to: {}, terms_version: 'v1', checkout_fingerprint: 'a'.repeat(64) };
const shopReviewView = (over = {}) => view({ state: 'awaiting_buyer_authorization', screen: 'shop_pay_review', wallet: 'shop_pay', action: null,
  amounts: { unit_price_minor: 1800, quoted_total_minor: 2349, shipping_minor: 399, tax_minor: 150 }, ...over });
/** Every node the page makes from here on counts its own focus() calls, by name or value. */
function countFocus(h) {
  const focused = [];
  const create = h.document.createElement;
  h.document.createElement = (tag) => {
    const node = create(tag);
    node.focus = () => focused.push(node.type === 'radio' ? node.value : node.name);
    return node;
  };
  return focused;
}
const runDue = (h) => { for (const t of h.timers.filter((x) => !x.repeat && x.ms === 0)) { h.timers.splice(h.timers.indexOf(t), 1); t.fn(); } };

// ---- the look: button states, contrast, errors that go, the receipt, the footer ---------------------------------

test('a press on its way: the button is marked busy (it keeps its colour, app.css); one that is only not ready yet is not', async () => {
  const busy = (h) => h.app.all((n) => n.attrs['aria-busy'] === 'true').map((n) => n.textContent);
  const never = () => new Promise(() => {}); // the answer does not come
  // The terms: not ready, then ready, then sent.
  const h = harness({ answers: [{ status: 200, body: consentView() }] });
  h.start();
  await settle();
  assert.equal(agree(h).disabled, true);
  assert.deepEqual(busy(h), [], 'not ready is not busy');
  tick(h, checkbox(h));
  advance(h, 4100);
  assert.deepEqual(busy(h), []);
  h.answer({ status: 200, body: {}, wait: never() });
  click(agree(h));
  await settle();
  assert.deepEqual(busy(h), ['One moment…']);
  // Terms with the approval or the new card in one tap: the word is the tap's own, and the same one for the step after it.
  for (const [pick, label, word] of [[null, 'Agree and approve $23.49', 'Approving…'], ['new', 'Agree and add card', 'Adding…']]) {
    const { h: one } = await onPhone(pendingChoiceView());
    if (pick) {
      click(buttons(one, 'Change')[0]);
      const radios = one.app.all((n) => n.tagName === 'INPUT' && n.attrs.type === 'radio' || n.type === 'radio');
      const last = radios[radios.length - 1];
      last.checked = true;
      for (const fn of last.listeners.change || []) fn();
    }
    const box = one.app.all((n) => n.tagName === 'INPUT' && n.type === 'checkbox')[0];
    tick(one, box);
    advance(one, 4100);
    one.answer({ status: 200, body: {}, wait: never() });
    click(buttons(one, label)[0]);
    await settle();
    assert.deepEqual(busy(one), [word]);
  }
  // The address, and the card.
  const { h: a } = await onPhone(addressView(['email', 'country'], { country: 'US', email: 'buyer@example.com' }));
  a.answer({ status: 200, body: {}, wait: never() });
  submit(a);
  await settle();
  assert.deepEqual(busy(a), ['Saving…']);
  const { h: c } = await onPhone(choiceView());
  c.answer({ status: 200, body: {}, wait: never() });
  click(buttons(c, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(busy(c), ['Approving…']);
});

test('address form: a corrected field loses its error at once, and the line in the bar goes with the last one', async () => {
  const { h } = await onPhone(addressView(['email', 'phone', 'country'], { country: 'US' }));
  submit(h);
  const bad = () => byClass(h, 'field-bad').length;
  const box = (name) => byName(h, name).parentNode;
  assert.equal(bad(), 2);
  type(byName(h, 'email'), 'buyer@');
  assert.equal(bad(), 2, 'still wrong: still said');
  type(byName(h, 'email'), 'buyer@example.com');
  assert.equal(bad(), 1);
  assert.equal(box('email').className, 'field field-email');
  assert.equal(box('email').all((n) => n.className === 'field-error').length, 0);
  assert.equal(byName(h, 'email').attrs['aria-invalid'], undefined);
  assert.equal(byName(h, 'email').attrs['aria-describedby'], undefined);
  assert.deepEqual(barNotes(h), ['Please check the highlighted fields.'], 'one is left');
  type(byName(h, 'phone'), '+1 212 555 0100');
  assert.equal(bad(), 0);
  assert.deepEqual(barNotes(h), []);
  type(byName(h, 'phone'), '+1 212 555 0101');
  assert.equal(h.fetches.length, 1, 'nothing is sent by typing');
  // The check before sending is what it was.
  type(byName(h, 'email'), '');
  submit(h);
  assert.equal(bad(), 1);
  assert.equal(h.fetches.length, 1);
});

test('done: the total is the row that stands out', async () => {
  const h = harness({ answers: [{ status: 200, body: view({ state: 'completed', screen: 'done', terminal: true, action: null, poll_after_seconds: null,
    amounts: { ...BUILT, final_total_minor: 2198, shipping_minor: 999, tax_minor: 0 },
    order: { reference: '129217', status_url: null, total_unparsed: false, reference_withheld: false } }) }] });
  h.start();
  await settle();
  assert.deepEqual(byClass(h, 'row-total').map((n) => n.textContent), ['Total charged $21.98']);
});

test('expired: a neutral mark, not the red one of a failure', async () => {
  const mark = async (screen) => {
    const h = harness({ answers: [{ status: 200, body: view({ state: 'failed', screen, terminal: true, action: null, poll_after_seconds: null,
      outcome: { kind: 'x', title: 'T', message: 'M' } }) }] });
    h.start();
    await settle();
    return byClass(h, 'result-icon').map((n) => n.className);
  };
  assert.deepEqual(await mark('expired'), ['result-icon icon-ended']);
  assert.deepEqual(await mark('failed'), ['result-icon icon-stopped']);
  assert.deepEqual(await mark('refused'), ['result-icon icon-stopped']);
  assert.deepEqual(await mark('outcome_unknown'), ['result-icon icon-checking']);
});

test('footer: the sentence about entering a card is on the steps, never on a result or a message', async () => {
  const LINE = 'You enter your card on our payment partner\'s page.';
  const footOf = async (answer) => {
    const h = harness({ answers: [answer] });
    const foot = new El('footer');
    foot.textContent = LINE;
    h.document.querySelector = (sel) => (sel === '.foot' ? foot : null);
    h.start();
    await settle();
    return foot.textContent;
  };
  const ended = (screen, over = {}) => ({ status: 200, body: view({ state: 'failed', screen, terminal: true, action: null, poll_after_seconds: null,
    outcome: { kind: 'x', title: 'T', message: 'M' }, ...over }) });
  // Said once on a screen: not again under a step that says it.
  assert.equal(await footOf({ status: 200, body: view() }), '');
  assert.equal(await footOf({ status: 200, body: view({ card_retry: true }) }), LINE);
  assert.match(await footOf({ status: 200, body: view({ screen: 'shop_sign_in', wallet: 'shop_pay', action: null }) }), /Shop Pay wallet/);
  assert.equal(await footOf(ended('failed')), '');
  assert.equal(await footOf(ended('expired')), '');
  assert.equal(await footOf(ended('outcome_unknown', { terminal: false })), '');
  assert.equal(await footOf({ status: 410, body: { error: 'link_expired', link_ttl_minutes: 10 } }), '');
});

test('large text: the bar is never taller than the window under the header, and then scrolls inside itself', () => {
  const held = CSS.slice(CSS.indexOf('  .dock, .rows + .dock {'));
  const rule = held.slice(0, held.indexOf('}'));
  assert.match(rule, /position: fixed/);
  assert.match(rule, /max-height: calc\(100dvh - 56px\);/);
  assert.match(rule, /overflow-y: auto;/);
});

test('contrast: control edges 3:1 and every button label 4.5:1, light and dark', () => {
  const at = CSS.indexOf('@media (prefers-color-scheme: dark)');
  assert.ok(at > 0);
  const read = (css) => Object.fromEntries([...css.matchAll(/^\s+(--[\w-]+): ([^;]+);/gm)].map((m) => [m[1], m[2].trim()]));
  const light = read(CSS.slice(0, at));
  const dark = { ...light, ...read(CSS.slice(at, CSS.indexOf('\n}\n', at))) };
  const rgba = (c) => {
    const hex = /^#([0-9a-f]{6})$/i.exec(c);
    if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).concat(1);
    return /^rgba\(([^)]+)\)$/.exec(c)[1].split(',').map(Number);
  };
  const over = (top, under) => { const t = rgba(top); const u = rgba(under); return [0, 1, 2].map((i) => t[i] * t[3] + u[i] * (1 - t[3])); };
  const lum = (c) => c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (top, under) => { const [x, y] = [lum(over(top, under)), lum(over(under, under))].sort((a, b) => b - a); return (x + 0.05) / (y + 0.05); };
  for (const [name, t] of [['light', light], ['dark', dark]]) {
    for (const [top, under, least] of [
      ['--field-line', '--surface', 3], ['--off-text', '--off', 4.5], ['--accent-text', '--accent', 4.5],
      ['--accent-text', '--accent-hover', 4.5], ['--accent-text', '--accent-press', 4.5], ['--text', '--soft-press', 4.5],
      ['--muted', '--surface', 4.5], ['--stop', '--surface', 4.5], ['--focus', '--surface', 3],
    ]) {
      const got = ratio(t[top], t[under]);
      assert.ok(got >= least, `${name}: ${top} on ${under} is ${got.toFixed(2)}, needs ${least}`);
    }
  }
});

test('one bar: each step has one main button, and it is in the bar', async () => {
  const signIn = view({ state: 'awaiting_buyer_authorization', screen: 'shop_sign_in', wallet: 'shop_pay', action: null });
  for (const [name, answers, label, press] of [
    ['address form', [ok(addressView(['email', 'country'], { country: 'US' }))], 'Continue'],
    ['card', [ok(choiceView())], 'Approve $23.49'],
    ['card list', [ok(choiceView())], 'Use this card', 'Change'],
    ['terms and card', [ok(pendingChoiceView())], 'Agree and approve $23.49'],
    ['Shop sign-in', [ok(signIn)], 'Sign in to Shop'],
    ['Shop Pay review', [ok(shopReviewView()), ok(SHOP_REVIEW)], 'Pay $23.49'],
  ]) {
    const h = harness({ answers });
    h.start();
    await settle();
    if (press) click(buttons(h, press)[0]);
    assert.equal(docks(h).length, 1, name);
    assert.deepEqual(mains(h).map((n) => n.textContent), [label], name);
    assert.deepEqual(inBar(h), [label], name);
  }
});

test('one bar, address form: Continue still sends the form; a missing field is said in the bar and gone to, once', async () => {
  const { h } = await onPhone(addressView(['email', 'phone', 'country'], { country: 'US', email: 'buyer@example.com' }));
  const focused = countFocus(h);
  const bar = docks(h)[0];
  assert.equal(formOf(h).all((n) => n === bar).length, 1, 'the bar is inside the form: Enter and Continue send it');
  assert.equal(bar.all((n) => n.type === 'submit').length, 1);
  submit(h);
  runDue(h);
  assert.equal(h.fetches.length, 1);
  assert.deepEqual(barNotes(h), ['Please check the highlighted fields.']);
  assert.deepEqual(notes(h), ['Please check the highlighted fields.'], 'once, and announced');
  assert.deepEqual(focused, ['phone'], 'the first wrong one, not the first');
  // The backend's own answer about a field does the same.
  type(byName(h, 'phone'), '+1 212 555 0100');
  h.answer({ status: 422, body: { error: 'invalid', field_errors: { email: 'invalid_email' } } });
  submit(h);
  await settle();
  runDue(h);
  assert.deepEqual(focused, ['phone', 'email']);
  // Not a field's fault: nothing is gone to.
  h.answer({ status: 429, body: { error: 'rate_limited' } });
  submit(h);
  await settle();
  runDue(h);
  assert.deepEqual(barNotes(h), ['Too many tries. Wait a minute, then try again.']);
  assert.deepEqual(focused, ['phone', 'email']);
});

test('one bar, card list: Change goes to the picked card, which the bar does not repeat; there is no Cancel, and its button alone keeps the card', async () => {
  const { h } = await onPhone(choiceView());
  const focused = countFocus(h);
  const cards = choiceView().card_choice.cards;
  click(buttons(h, 'Change')[0]);
  runDue(h);
  assert.deepEqual(focused, [cards.find((c) => c.selected).handle]);
  assert.equal(docks(h)[0].textContent, 'Use this card');
  assert.deepEqual(h.app.all((n) => n.tagName === 'BUTTON').map((n) => n.textContent), ['Use this card'], 'one way on, no Cancel');
  click(buttons(h, 'Use this card')[0]);
  assert.deepEqual(byClass(h, 'card-row-label').map((n) => n.textContent), ['Visa ending 4242'], 'the same card, nothing sent');
  assert.equal(h.fetches.length, 1);
  click(buttons(h, 'Change')[0]);
  tick(h, h.app.all((n) => n.type === 'radio' && n.value === 'new')[0]);
  assert.deepEqual(inBar(h), ['Add a new card']);
});

test('changing the card: from the bar, the cards alone, from the top of the screen; picking one goes back to the order there', async () => {
  const { h } = await onPhone({ ...pendingChoiceView(), ship_to: SHIP_TO });
  const moved = [];
  h.window.scrollTo = (x, y) => moved.push([x, y]);
  const summary = () => byClass(h, 'summary')[0].className.split(' ').includes('summary-picking');
  assert.equal(summary(), false);
  click(barChange(h)[0]);
  assert.equal(summary(), true, 'on a phone the order gives way (app.css)');
  assert.deepEqual(h.app.all((n) => n.tagName === 'H1').map((n) => n.textContent), ['Choose a card']);
  assert.equal(byClass(h, 'card-picker')[0].attrs['aria-labelledby'], h.app.all((n) => n.tagName === 'H1')[0].id);
  assert.equal(byClass(h, 'assure').length + byClass(h, 'row').length, 0, 'nothing else in the step');
  assert.deepEqual(moved, [[0, 0]]);
  const other = pendingChoiceView().card_choice.cards.find((c) => !c.selected);
  tick(h, radio(h, other.handle));
  assert.deepEqual(moved, [[0, 0]], 'picking in the list does not move it');
  click(buttons(h, 'Use this card')[0]);
  assert.deepEqual(moved, [[0, 0], [0, 0]]);
  assert.equal(summary(), false);
  assert.deepEqual(barLines(h), ['Pay with ' + other.label + ' ending ' + other.last4]);
  assert.match(h.text(), /Approve your purchase/);
  assert.equal(h.fetches.length, 1, 'nothing is sent by changing the card');
  // A card that is gone is said over the list too.
  const gone = await onPhone(choiceView({ card_choice: { ...choiceView().card_choice, choose_another: true } }));
  click(barChange(gone.h)[0]);
  assert.match(gone.h.text(), /Choose a card That card is unavailable\. Choose another card to continue\./);
  // The list closes by itself once the card is confirmed elsewhere: the whole step is back.
  const { h: k } = await onPhone(choiceView({ poll_after_seconds: 3 }));
  countFocus(k);
  click(barChange(k)[0]);
  k.answer(ok(choiceView({ card_choice: { ...choiceView().card_choice, confirmed: true } })));
  await readsAgain(k);
  assert.match(k.text(), /Approve your purchase .*Getting the secure page ready/);
  assert.equal(byClass(k, 'summary-picking').length, 0);
});

test('changing the card: on a phone the order is hidden behind the list; from 900px it stays beside it', () => {
  const at = CSS.indexOf('.summary-picking { display: none; }');
  assert.ok(at > 0);
  assert.equal(CSS.slice(0, at).lastIndexOf('@media (max-width: 899.98px) {'), CSS.slice(0, at).lastIndexOf('@media'));
  assert.equal((CSS.match(/summary-picking \{/g) || []).length, 1);
  assert.match(CSS, /\.dock-change \{[^}]*min-height: 44px;/);
  assert.match(CSS, /\.dock-line\[hidden\] \{ display: none; \}/);
});

test('one bar, Shop Pay: a changed total, what Pay does, how it is paid and why it failed are in the bar with Pay', async () => {
  const { h } = await onPhone(shopReviewView({ amounts: { unit_price_minor: 1800, quoted_total_minor: 2200, shipping_minor: 250, tax_minor: 150 } }), {}, [ok(SHOP_REVIEW)]);
  const said = docks(h)[0].textContent;
  assert.match(said, /The store's total is now \$23\.49\. That's what you pay\./);
  assert.match(said, /Tapping Pay places your order at merchant\.example with Shop Pay for exactly this total\./);
  assert.deepEqual(barLines(h), ['Pay with Shop Pay']);
  assert.equal((h.text().match(/Tapping Pay places/g) || []).length, 1);
  h.answer({ status: 503, body: { error: 'unavailable' } });
  click(buttons(h, 'Pay $23.49')[0]);
  await settle();
  const failed = "We couldn't send your payment just now. Nothing was charged. Please try again.";
  assert.deepEqual(barNotes(h), [failed]);
  assert.deepEqual(notes(h), [failed]);
});

const PANEL = (h) => byClass(h, 'summary')[0].className.split(' ').includes('summary-line');

test('action first: the order leads only where the amount is decided or was charged; elsewhere it is the short summary', async () => {
  const quoted = { ...QUOTED_AMOUNTS, ceiling: 'allowance' };
  const plain = { ...PLAIN_AMOUNTS, ceiling: 'allowance' };
  const on = (screen, amounts) => view({ ...WORDING_SCREENS[screen], amounts });
  for (const [name, body, short] of [
    ['address', on('shipping_address', plain), true],
    ['card', on('add_card', plain), true],
    ['Shop sign-in', view({ state: 'awaiting_buyer_authorization', screen: 'shop_sign_in', wallet: 'shop_pay', action: null, amounts: plain }), true],
    ['failed', on('failed', quoted), true],
    ['refused', view({ ...WORDING_SCREENS.failed, state: 'refused', screen: 'refused', amounts: quoted }), true],
    ['expired', view({ ...WORDING_SCREENS.failed, state: 'expired', screen: 'expired', amounts: quoted }), true],
    ['checking', on('outcome_unknown', quoted), true],
    ['card, with a total', on('add_card', quoted), true],
    ['a new card asked for', choiceView({ amounts: quoted, card_choice: { ...choiceView().card_choice, new_card: true } }), true],
    // An amount to approve is never put in the short summary: it keeps its parts.
    ['address, with a total', on('shipping_address', quoted), false],
    ['approve', on('approve', quoted), false],
    ['choose a card', choiceView({ amounts: quoted }), false],
    ['confirming', on('confirming_total', quoted), false],
    ['placing', on('placing', quoted), false],
    ['done', on('done', quoted), false],
  ]) {
    const h = await page(body);
    assert.equal(PANEL(h), short, name);
    assert.equal(byClass(h, 'hero-item-name').length, 1, name);
    assert.equal(byClass(h, 'hero-amount').length, 1, name);
  }
});

test('action first: the short summary hides only the parts of a stopped purchase\'s amount', () => {
  const rules = [...CSS.matchAll(/^\s*(\.summary-line[^{]*)\{([^}]*)\}/gm)].filter((m) => /display: none/.test(m[2])).map((m) => m[1].trim());
  assert.deepEqual(rules, ['.summary-line > .hero-parts']);
  const at = CSS.indexOf('.summary-line {');
  assert.match(CSS.slice(CSS.slice(0, at).lastIndexOf('@media'), at), /^@media \(max-width: 899\.98px\) \{/, 'on a phone only');
});

test('action first: while the secure page is open the order gives way, and both ways on are in the bar', async () => {
  const body = view({ ...WORDING_SCREENS.approve, amounts: { ...QUOTED_AMOUNTS, ceiling: 'allowance' } });
  const h = await page(body);
  assert.equal(PANEL(h), false);
  h.window.open = () => ({ closed: false, close() {}, focus() {}, location: {} });
  click(hostedLinks(h)[0]);
  runDue(h);
  assert.equal(PANEL(h), true);
  assert.equal(byClass(h, 'hero-label-cap').length, 1, 'the most they approve is still said');
  assert.match(byClass(h, 'waiting')[0].textContent, /Waiting for your approval/);
  const bar = byClass(h, 'dock');
  assert.equal(bar.length, 1);
  assert.deepEqual(bar[0].all((n) => /\bbtn\b/.test(n.className)).map((n) => n.textContent), ['Open the secure page again', "I've finished — check now"]);
  const before = h.fetches.length;
  click(buttons(h, "I've finished — check now")[0]);
  h.answer({ status: 200, body });
  await readsAgain(h);
  assert.equal(h.fetches.length, before + 1, 'it reads the purchase again');
});

// The line beside the spinner while the secure page is open, or after it.
const waitingSays = (h) => byClass(h, 'waiting').map((n) => n.textContent).join();
const SECURE_STEPS = [
  [{ screen: 'add_card' }, 'Waiting for your card…', 'Checking your card…'],
  [{ screen: 'add_card', card_retry: true }, 'Waiting for your card…', 'Checking your card…'],
  [{ screen: 'add_card', card_again: true }, 'Waiting for your card…', 'Checking your card…'],
  [{ screen: 'add_card', card_page_network: { network: 'mastercard', label: 'Mastercard' } }, 'Waiting for your card…', 'Checking your card…'],
  [{ ...WORDING_SCREENS.approve }, 'Waiting for your approval…', 'Checking your approval…'],
  [{ state: 'awaiting_buyer_authorization', screen: 'authenticate', action: { ...view().action, kind: 'authentication' } }, 'Waiting for your bank…', 'Checking with your bank…'],
];

test('back from the secure page: for 15 s the page says that it is checking, then it waits as before', async () => {
  for (const [over, waiting, checks] of SECURE_STEPS) {
    const body = view(over);
    const h = harness({ answers: [ok(body)] });
    h.start();
    await settle();
    click(hostedLinks(h)[0]);
    h.document.visibilityState = 'hidden';
    h.listeners.visibilitychange();
    assert.equal(waitingSays(h), waiting);
    const line = byClass(h, 'waiting-text')[0];
    assert.equal(line.attrs.role, 'status');
    h.clock.t += 40 * 1000;
    h.document.visibilityState = 'visible';
    h.answer(ok(body));
    h.listeners.visibilitychange();
    assert.equal(waitingSays(h), checks, 'at once, before any answer');
    assert.equal(byClass(h, 'waiting-text')[0], line, 'in place: nothing is drawn anew');
    await settle();
    await waits(h, body, 13 * 1000);
    assert.equal(waitingSays(h), checks);
    await waits(h, body, 3 * 1000);
    assert.equal(waitingSays(h), waiting, 'they came back without finishing');
    assert.ok(hostedLinks(h).some((a) => a.textContent === 'Open the secure page again'));
    // "I've finished — check now": the press is answered on the page too. Opened once more: it waits.
    h.answer(ok(body));
    click(buttons(h, "I've finished — check now")[0]);
    assert.equal(waitingSays(h), checks);
    click(hostedLinks(h).find((a) => a.textContent === 'Open the secure page again'));
    assert.equal(waitingSays(h), waiting);
  }
});

test('back from the secure page: a window that is still open is waited for, one that the buyer closed is checked', async () => {
  const body = view(WORDING_SCREENS.approve);
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(body)] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  h.answer(ok(body));
  h.listeners.visibilitychange(); // another tab, and back, beside the open window
  await settle();
  assert.equal(waitingSays(h), 'Waiting for your approval…');
  h.answer(ok(body));
  click(buttons(h, "I've finished — check now")[0]);
  assert.equal(waitingSays(h), 'Checking your approval…', 'the buyer says so');
  await settle();
  await waits(h, body, 41 * 1000);
  assert.equal(waitingSays(h), 'Waiting for your approval…');
  pop.opened[0].w.closed = true;
  h.timers.find((t) => t.repeat && t.ms === 500).fn();
  assert.equal(waitingSays(h), 'Checking your approval…');
});

const looksAway = (h) => { h.document.visibilityState = 'hidden'; h.listeners.visibilitychange(); };
const looksIn = async (h, body) => { h.document.visibilityState = 'visible'; h.answer(ok(body)); h.listeners.visibilitychange(); await settle(); };
const openAgain = (h) => hostedLinks(h).find((a) => a.textContent === 'Open the secure page again');
const windowIsLookedAt = (h) => h.timers.filter((t) => t.repeat && t.ms === 500).forEach((t) => t.fn());

test('the secure page is open: what is said of it is in the bar, above the buttons (nothing behind the bar is seen on a phone)', async () => {
  for (const [over, waiting] of SECURE_STEPS) {
    const body = view(over);
    const h = harness({ answers: [ok(body)] });
    h.start();
    await settle();
    assert.deepEqual([byClass(h, 'waiting').length, byClass(h, 'waiting-help').length], [0, 0], 'nothing of it before');
    click(hostedLinks(h)[0]);
    const bar = byClass(h, 'dock');
    assert.equal(bar.length, 1);
    const help = body.screen === 'approve' ? ['If the secure page said your card was declined, wait a few minutes, then open it again.'] : [];
    assert.deepEqual(bar[0].children.map((n) => n.textContent), [waiting, ...help, 'Open the secure page again', "I've finished — check now"]);
    assert.equal(byClass(h, 'waiting').length, 1);
    // Aloud, the advice comes with the button, and is not read out to everybody: the whole page is a live region (router.js).
    const [advice] = byClass(h, 'waiting-help');
    assert.deepEqual([openAgain(h).getAttribute('aria-describedby') || null, advice ? advice.id : null, advice ? advice.getAttribute('aria-hidden') : null],
      help.length ? ['waiting-help', 'waiting-help', 'true'] : [null, null, null]);
  }
  // On a wide, low screen the bar is held over what scrolls under it, and its first 18 px let that through (`.dock`).
  assert.match(CSS, /, \.dock > \.waiting \{ padding-top: 18px; \}/);
  // Where it is not held (a phone held sideways) the line keeps its distance from the row above it.
  assert.match(CSS, /\n\.dock > \.waiting \{ margin: 20px 0 12px; \}/);
});

test('a declined card: what to do is said at every look, and is gone with the step', async () => {
  // Nobody tells the purchase of a decline. The owner looked in four times on staging (2026-12-24), for a few seconds each.
  const body = view(WORDING_SCREENS.approve);
  const h = harness({ answers: [ok(body)] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]); // another tab: this one can't tell from where the buyer comes back, so each look is a check
  for (let i = 0; i < 4; i += 1) {
    looksAway(h);
    await waits(h, body, 45 * 1000);
    assert.equal(waitingSays(h), 'Waiting for your approval…');
    await looksIn(h, body);
    assert.equal(waitingSays(h), 'Checking your approval…');
    assert.match(byClass(h, 'dock')[0].textContent, /said your card was declined, wait a few minutes, then open it again\./);
  }
  await waits(h, view({ state: 'placing', screen: 'placing', action: null }), 20 * 1000);
  assert.deepEqual([byClass(h, 'waiting-help').length, byClass(h, 'dock').length], [0, 0]);
});

test('back from the secure page: a window that is gone is checked once; who comes back later was somewhere else', async () => {
  const body = view(WORDING_SCREENS.approve);
  const pop = popupRecorder();
  let blocked = false;
  const h = harness({ desktop: true, open: (...how) => (blocked ? null : pop.open(...how)), answers: [ok(body)] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  await waits(h, body, 45 * 1000);
  pop.opened[0].w.closed = true;
  windowIsLookedAt(h);
  assert.equal(waitingSays(h), 'Checking your approval…');
  await waits(h, body, 16 * 1000);
  assert.equal(waitingSays(h), 'Waiting for your approval…');
  looksAway(h);
  await waits(h, body, 20 * 1000);
  await looksIn(h, body);
  assert.equal(waitingSays(h), 'Waiting for your approval…');
  h.answer(ok(body));
  click(buttons(h, "I've finished — check now")[0]);
  assert.equal(waitingSays(h), 'Checking your approval…', 'unless they say so');
  // Opened once more: that window counts again.
  click(openAgain(h));
  assert.equal(waitingSays(h), 'Waiting for your approval…');
  await waits(h, body, 45 * 1000);
  pop.opened[1].w.closed = true;
  windowIsLookedAt(h);
  assert.equal(waitingSays(h), 'Checking your approval…');
  // A page that cuts itself off makes its window look closed while the buyer is in it, and this tab out of view: back is back.
  click(openAgain(h));
  looksAway(h);
  await waits(h, body, 45 * 1000);
  pop.opened[2].w.closed = true;
  windowIsLookedAt(h);
  await waits(h, body, 20 * 1000);
  assert.equal(waitingSays(h), 'Waiting for your approval…');
  await looksIn(h, body);
  assert.equal(waitingSays(h), 'Checking your approval…');
  await waits(h, body, 1000);
  // And again, but the browser allows no window now: the secure page takes this tab, and who comes back to it was there.
  blocked = true;
  click(openAgain(h));
  assert.equal(waitingSays(h), 'Waiting for your approval…');
  h.clock.t += 45 * 1000;
  h.answer(ok(body));
  h.listeners.pageshow({ persisted: true });
  assert.equal(waitingSays(h), 'Checking your approval…');
});

test('back from the secure page: an approval is checked until it would have been heard of, 40 s after its page was opened', async () => {
  // A Mastercard's approval is first asked for after 30 s: back after 14 s, "Waiting for your approval…" would read as "it did not work".
  for (const [over, waiting, checks] of SECURE_STEPS) {
    const body = view(over);
    const approval = body.action.kind === 'approval';
    const h = harness({ answers: [ok(body)] });
    h.start();
    await settle();
    click(hostedLinks(h)[0]);
    looksAway(h);
    h.clock.t += 14 * 1000;
    assert.equal(waitingSays(h), waiting, 'not back yet');
    await looksIn(h, body);
    await waits(h, body, 13 * 1000);
    assert.equal(waitingSays(h), checks);
    await waits(h, body, 10 * 1000); // 37 to 39 s
    assert.equal(waitingSays(h), approval ? checks : waiting);
    await waits(h, body, 5 * 1000);
    assert.equal(waitingSays(h), waiting);
    // The same in a tab that loads this page afresh. Without a time (kept by the page before this one): 15 s, as there.
    for (const [kept, still] of [[h.storage.get(`agenpas:o:${PID}`), approval], [h.storage.get(`agenpas:o:${PID}`).replace(/ \d+$/, ''), false]]) {
      const back = harness({ hash: '', answers: [ok(body)] });
      for (const [k, v] of h.storage) back.storage.set(k, v);
      back.storage.set(`agenpas:o:${PID}`, kept);
      back.clock.t = Number(/\d+$/.exec(h.storage.get(`agenpas:o:${PID}`))[0]) + 14 * 1000;
      back.start();
      await settle();
      assert.equal(waitingSays(back), checks);
      await waits(back, body, 20 * 1000);
      assert.equal(waitingSays(back), still ? checks : waiting);
      await waits(back, body, 10 * 1000);
      assert.equal(waitingSays(back), waiting);
    }
  }
});

test('a declined card: nobody is told to wait when the secure page, or the link to this one, has less than 5 minutes left', async () => {
  const [sooner, later] = ['2026-11-17T12:30:00.000Z', '2026-11-17T13:30:00.000Z'];
  for (const [page, link, end] of [[sooner, later, sooner], [later, sooner, sooner], [null, sooner, sooner], ['soon', null, null]]) {
    const body = view({ ...WORDING_SCREENS.approve, action: { ...APPROVE_ACTION, expires_at: page }, link_expires_at: link });
    const h = harness({ answers: [ok(body)] });
    h.start();
    await settle();
    click(hostedLinks(h)[0]);
    const [help] = byClass(h, 'waiting-help');
    h.clock.t = Date.parse(end || sooner) - 5 * 60 * 1000 - 20 * 1000;
    await waits(h, body, 15 * 1000);
    assert.equal(help.textContent, 'If the secure page said your card was declined, wait a few minutes, then open it again.');
    await waits(h, body, 10 * 1000);
    assert.equal(help.textContent, end ? 'If the secure page said your card was declined, open it again to try once more.'
      : 'If the secure page said your card was declined, wait a few minutes, then open it again.', 'an end that is not known: wait');
  }
});

test('"Open the secure page again" while the approval page is still loading: it is left to load, for 10 s', async () => {
  const body = view(WORDING_SCREENS.approve);
  const pop = popupRecorder({ slow: true });
  const h = harness({ desktop: true, open: pop.open, answers: [ok(body)] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  const press = (after) => { h.clock.t += after; h.answer(ok(body)); click(openAgain(h)); return pop.opened.map((o) => [o.w.location.replaces.length, o.w.closed]); };
  assert.deepEqual(press(3 * 1000), [[1, false]]);
  assert.deepEqual(press(3 * 1000), [[1, false]]);
  pop.opened[0].w.onItsWay = false; // it is there: from now on every press opens it again
  assert.deepEqual(press(1000), [[1, true], [1, false]]);
  // The next one never comes: after 10 s it is given up for another.
  assert.deepEqual(press(9 * 1000), [[1, true], [1, false]]);
  assert.deepEqual(press(2 * 1000), [[1, true], [1, true], [1, false]]);
});

test('"Open the secure page again": an approval page is opened again at the first press, a card page never while it is open', async () => {
  for (const over of [WORDING_SCREENS.approve, { screen: 'add_card' }]) {
    const body = view(over);
    const approval = body.action.kind === 'approval';
    const pop = popupRecorder();
    const h = harness({ desktop: true, open: pop.open, answers: [ok(body)] });
    h.start();
    await settle();
    click(hostedLinks(h)[0]);
    const press = () => { h.answer(ok(body)); click(openAgain(h)); };
    const loads = () => pop.opened.map((o) => o.w.location.replaces.length);
    h.clock.t += 1500;
    press();
    assert.deepEqual([loads(), pop.opened[0].w.inFront], [[1], 1], 'a double press on the step’s button lands on this one');
    await waits(h, body, 50 * 1000);
    press();
    assert.deepEqual(loads(), approval ? [1, 1] : [1]);
    h.clock.t += 1500;
    press();
    assert.deepEqual(loads(), approval ? [1, 1] : [1], 'a double press is one press');
    if (!approval) continue;
    assert.deepEqual([pop.opened[0].w.closeAsked, pop.opened[1].w.location.replaces], [true, [body.action.url]]);
    // From the beginning, for the new window: the old one's end is no news.
    pop.opened[0].w.closed = true;
    windowIsLookedAt(h);
    assert.equal(waitingSays(h), 'Waiting for your approval…');
    h.clock.t += 5 * 1000;
    press();
    assert.deepEqual(loads(), [1, 1, 1], 'and so at every later press');
  }
});

test('too late to start the approval: the step says so, when the chat can start it again, and offers nothing to press', async () => {
  const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const over = { ...WORDING_SCREENS.approve, action: null };
  // The purchase ends up to a minute after its time; the chat can start it again only then, and no seconds are shown.
  for (const [ends, when] of [['2026-11-17T12:15:00.000Z', `after ${clock('2026-11-17T12:16:00.000Z')}`],
    ['2026-11-17T12:15:01.000Z', `after ${clock('2026-11-17T12:17:00.000Z')}`],
    ['2026-11-17T12:15:59.000Z', `after ${clock('2026-11-17T12:17:00.000Z')}`], [null, 'in a few minutes']]) {
    const h = harness({ search: '?in_app=1', answers: [ok(view({ ...over, approval_closed: { ends_at: ends } }))] });
    h.start();
    await settle();
    assert.deepEqual(byClass(h, 'step')[0].children.map((n) => n.textContent), ["It's too late to start this approval",
      'Already approved? Stay here: this page updates on its own.', 'Still approving on the secure page? Finish there.',
      `Not approved, or was your card declined? Go back to the chat ${when} and ask to buy it again. Nothing has been charged.`]);
    assert.doesNotMatch(h.text(), /Getting the secure page ready|Trouble paying/);
    assert.deepEqual([hostedLinks(h).length, byClass(h, 'dock').length], [0, 0]);
  }
  // A backend that does not say it: as before.
  const old = harness({ answers: [ok(view(over))] });
  old.start();
  await settle();
  assert.match(old.text(), /Getting the secure page ready…/);
});

test('too late to start the approval: a buyer who started in time finishes it, and their window is left alone', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(view(WORDING_SCREENS.approve))] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  await waits(h, view({ ...WORDING_SCREENS.approve, action: null, approval_closed: { ends_at: '2026-11-17T12:15:20.000Z' } }), 5 * 1000);
  assert.match(h.text(), /too late to start this approval/);
  assert.deepEqual([pop.opened.length, pop.opened[0].w.closeAsked, pop.opened[0].w.closed], [1, false, false]);
  await waits(h, view({ state: 'placing', screen: 'placing', action: null }), 5 * 1000);
  assert.doesNotMatch(h.text(), /too late to start this approval/);
  assert.equal(pop.opened[0].w.closeAsked, true, 'over now');
});

test('back from the secure page: loaded afresh, the page does not offer the step again as if nothing had been done', async () => {
  const opened = `agenpas:o:${PID}`;
  for (const [over, waiting, checks] of SECURE_STEPS) {
    const body = view(over);
    const first = harness({ answers: [ok(body)] });
    first.start();
    await settle();
    assert.equal(first.storage.has(opened), false);
    click(hostedLinks(first)[0]);
    const kept = first.storage.get(opened);
    assert.match(kept, new RegExp(`^${body.action.kind} \\d+ ${first.clock.t}$`), 'the step, a number and when');
    // The secure page took this tab, and the buyer went back: no fragment, the tab's own storage.
    const again = async (answer) => {
      const h = harness({ hash: '', answers: [ok(answer)] });
      for (const [k, v] of first.storage) h.storage.set(k, v);
      h.start();
      await settle();
      return h;
    };
    const back = await again(body);
    assert.equal(waitingSays(back), checks);
    assert.deepEqual(hostedLinks(back).map((a) => a.textContent), ['Open the secure page again']);
    await waits(back, body, 41 * 1000);
    assert.equal(waitingSays(back), waiting);
    // Another secure page than the one they were sent to: offered by its button, as ever.
    const other = await again(view({ ...over, action: { ...body.action, url: `${body.action.url}2` } }));
    assert.equal(waitingSays(other), '');
    assert.equal(hostedLinks(other).length, 1);
    assert.notEqual(hostedLinks(other)[0].textContent, 'Open the secure page again');
    // Only the first step drawn is the one they came back to.
    const later = await again(view({ state: 'placing', screen: 'placing', action: null }));
    later.answer(ok(body));
    later.runNamed('poll');
    await settle();
    assert.equal(waitingSays(later), checks, 'a step without a secure page says nothing about it');
    // Final: nothing is kept.
    later.answer(ok(view({ state: 'expired', screen: 'expired', action: null, terminal: true })));
    later.runNamed('poll');
    await settle();
    assert.equal(later.storage.has(opened), false);
  }
});

test('action first: when the Shop Pay total could not be read, Check again is in the bar and reads it', async () => {
  const { h } = await onPhone(shopReviewView(), {}, [{ status: 503, body: { error: 'unavailable' } }]);
  await settle();
  assert.deepEqual(inBar(h), ['Check again']);
  h.answer(ok(SHOP_REVIEW));
  click(buttons(h, 'Check again')[0]);
  await settle();
  runDue(h);
  assert.deepEqual(inBar(h), ['Pay $23.49']);
});

test('text sizes: no address field is under 16px (an iPhone zooms the page into a smaller one), and the total is not oversized', () => {
  assert.match(CSS, /\.field-input \{[^}]*font: inherit;\s*font-size: 16px;/);
  const totals = [...CSS.matchAll(/\.hero-amount \{[^}]*?font-size: ([^;]+);/g)].map((m) => m[1]);
  assert.deepEqual(totals, ['34px', '28px', '16px', '40px']);
});

test('one bar, Shop sign-in: a blocked window leaves Continue to Shop in the bar; a refusal is said there with the button', async () => {
  const signIn = view({ state: 'awaiting_buyer_authorization', screen: 'shop_sign_in', wallet: 'shop_pay', action: null });
  const h = harness({ answers: [ok(signIn)] });
  h.window.open = () => null;
  h.start();
  await settle();
  h.answer({ status: 503, body: { error: 'unavailable' } });
  click(buttons(h, 'Sign in to Shop')[0]);
  await settle();
  assert.deepEqual(barNotes(h), ["We couldn't open Shop just now. Please try again in a moment."]);
  assert.deepEqual(inBar(h), ['Sign in to Shop']);
  h.answer({ status: 200, body: { authorize_url: 'https://accounts.shop.app/oauth/authorize?x=1' } });
  click(buttons(h, 'Sign in to Shop')[0]);
  await settle();
  assert.deepEqual(inBar(h), ['Continue to Shop']);
  click(h.app.all((n) => n.tagName === 'A' && n.textContent === 'Continue to Shop')[0]);
  runDue(h);
  assert.match(byClass(h, 'waiting')[0].textContent, /Waiting for your Shop sign-in/);
  assert.deepEqual(byClass(h, 'dock').map((d) => d.textContent), ['Open Shop again']);
});

// ---- back from "Add a new card" to the saved cards ---------------------------------------------------------------

const buttonNamed = (h, name) => h.app.all((n) => n.tagName === 'BUTTON' && n.textContent === name)[0];
const press = (h, name) => { const b = buttonNamed(h, name); assert.ok(b, name); assert.notEqual(b.disabled, true, name); b.listeners.click[0]({ preventDefault() {} }); };
const PLACING = () => view({ state: 'placing', screen: 'placing', action: null, amounts: QUOTED_AMOUNTS });
const PLACED = () => view({ ...WORDING_SCREENS.done, amounts: QUOTED_AMOUNTS });
const USE_SAVED = 'Use a saved card';
const GETTING_SAVED = 'Getting your saved cards…';
const backable = (over = {}) => cardPageView({ can_use_saved_card: true, ...over });
function cardPageView(over = {}) {
  return view({ consent: null, action: { kind: 'card_binding', url: BIND_URL, expires_at: '2026-11-17T12:30:00.000Z', open_mode: 'popup' }, ...over });
}
const relocking = (over = {}) => view({ state: 'locking', screen: 'confirming_total', action: null, consent: null, ...over });
const reopened = (over = {}) => choiceView({ card_choice: { ...choiceView().card_choice, ...over } });
const no = (error, status = 409) => ({ status, body: { error } });
const savedPosts = (h) => cardPosts(h).filter((f) => JSON.parse(f.init.body).saved_card === true);
/** Every repeat the page has waiting, one after another (never a read). */
async function repeats(h) {
  const waits = [];
  for (let ms = h.runNamed('sendSavedCard'); ms !== null && waits.length < 10; ms = h.runNamed('sendSavedCard')) {
    waits.push(ms);
    await settle();
  }
  return waits;
}

test('saved cards: one small link on every form of the step that waits for the new card, last on it, only when the API says so', async () => {
  const waiting = choiceView({ card_choice: { ...choiceView().card_choice, new_card: true } });
  const forms = [cardPageView(), cardPageView({ card_retry: true }), cardPageView({ card_again: true }), cardPageView({ browser_memory: 'known' }),
    cardPageView({ action: null }), cardPageView({ action: { ...cardPageView().action, open_mode: 'embed' } }),
    cardPageView({ action: null, consent: consentView().consent }), waiting];
  for (const form of forms) {
    const h = await page({ ...form, can_use_saved_card: true });
    const links = buttons(h, USE_SAVED);
    assert.equal(links.length, 1);
    assert.equal(/\bbtn\b/.test(links[0].className), false, 'a text link, never a second button');
    for (let n = links[0]; n; n = n.parentNode) assert.equal(/\bdock\b/.test(n.className), false, 'never in the bar');
    const step = byClass(h, 'step')[0];
    assert.equal(step.children[step.children.length - 1], links[0].parentNode, 'below the step\'s own button');
    for (const off of [undefined, false, 'true']) assert.equal(buttons(await page({ ...form, can_use_saved_card: off }), USE_SAVED).length, 0);
  }
  // Any other step, whatever the answer says.
  for (const other of [choiceView(), confirmedChoice(), approvalView(), relocking(), PLACING(), PLACED()]) {
    assert.equal(buttons(await page({ ...other, can_use_saved_card: true }), USE_SAVED).length, 0, other.screen);
  }
});

test('saved cards: the link starts on the left edge, like everything above it', () => {
  const rules = CSS.match(/[^{}]*\.saved-card-(?:row|open)\b[^{}]*\{[^}]*\}/g);
  assert.ok(rules.length >= 4);
  for (const rule of rules) assert.doesNotMatch(rule, /text-align|justify|margin(?:-left)?:[^;]*auto/, rule);
});

test('saved cards: also under the wait for the card page that was opened', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(backable())] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  assert.match(h.text(), /Waiting for your card/);
  assert.equal(buttons(h, USE_SAVED).length, 1);
});

test('saved cards: one press sends {saved_card: true} once; the list opens again on the same purchase and the new total is what is approved', async () => {
  const h = await page(sealed(backable()));
  h.answer(ok(sealed(relocking())), ok(sealed(reopened())));
  click(buttons(h, USE_SAVED)[0]);
  const link = buttons(h, GETTING_SAVED)[0];
  assert.equal(link.disabled, true);
  await settle();
  assert.equal(savedPosts(h).length, 1);
  assert.deepEqual(JSON.parse(savedPosts(h)[0].init.body), { saved_card: true });
  assert.equal(savedPosts(h)[0].init.headers['X-Agenpas-Link'], TOKEN);
  assert.equal(savedPosts(h)[0].init.headers['X-Agenpas-Shown'], undefined, 'no address is approved by it');
  assert.match(h.text(), /Getting your saved cards/);
  await readsAgain(h);
  assert.match(h.text(), /Choose a card/);
  assert.equal(radio(h, H_NEWEST).checked, true);
  assert.deepEqual(inBar(h), ['Use this card']);
  assert.equal(notes(h).length, 0);
  // The price was locked again: the page shows today's total, and the approval names it.
  const amounts = { ...choiceView().amounts, quoted_total_minor: 2499 };
  h.answer(ok(sealed(choiceView({ amounts }))));
  await readsAgain(h);
  click(buttons(h, 'Use this card')[0]);
  h.answer(ok(sealed(confirmedChoice())));
  click(buttons(h, 'Approve $24.99')[0]);
  await settle();
  assert.deepEqual(cardPosts(h).map((f) => JSON.parse(f.init.body)), [{ saved_card: true }, { handle: H_NEWEST }]);
});

test('saved cards: while the purchase is held for a moment the page asks again by itself, then says so and offers the link again', async () => {
  const h = await page(backable({ poll_after_seconds: 15 }));
  h.answer(no('purchase_busy'), { lost: true }, no('unavailable', 503), ok(relocking()));
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  assert.equal(savedPosts(h).length, 1);
  assert.equal(buttons(h, GETTING_SAVED).length, 1);
  assert.equal(notes(h).length, 0);
  assert.deepEqual(await repeats(h), [700, 1000, 1500]);
  assert.equal(savedPosts(h).length, 4);
  assert.match(h.text(), /Getting your saved cards/);

  const g = await page(backable({ poll_after_seconds: 15 }));
  g.answer(...Array(7).fill(no('purchase_busy')), ok(backable({ poll_after_seconds: 15 })));
  click(buttons(g, USE_SAVED)[0]);
  await settle();
  assert.deepEqual(await repeats(g), [700, 1000, 1500, 2000, 2000, 2000]);
  assert.equal(savedPosts(g).length, 7, 'not for ever');
  assert.deepEqual(notes(g), ["We couldn't do that just now. Try again."]);
  assert.equal(buttons(g, USE_SAVED)[0].disabled, false);
});

test('saved cards: the new card was added first: the page says so and goes on to its approval, never an error', async () => {
  const h = await page(backable({ poll_after_seconds: 15 }));
  h.answer(no('new_card_added'), ok(relocking()), ok(approvalView()), ok(PLACING()), ok(approvalView()));
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  assert.match(h.text(), /Your new card was added/);
  assert.equal(notes(h).length, 0);
  assert.equal(buttons(h, USE_SAVED).length, 0);
  assert.equal(hostedLinks(h).length, 0, 'the step that waited for the card is over');
  for (const next of [/Getting your approval ready/, /Approve your purchase/]) {
    await readsAgain(h);
    assert.match(h.text(), next);
    assert.equal(byClass(h, 'card-added').length, 1);
  }
  assert.deepEqual(hostedLinks(h).map((n) => n.textContent), ['Approve $23.49']);
  assert.equal(docks(h)[0].all((n) => n.className === 'fine card-added').length, 1, 'beside the button, on the first screen');
  await readsAgain(h);
  assert.equal(byClass(h, 'card-added').length, 0);
  await readsAgain(h);
  assert.equal(byClass(h, 'card-added').length, 0, 'said once');
});

test('saved cards: a card page that comes after "added" is a step of its own again; a read older than that answer is not shown', async () => {
  const h = await page(backable());
  let release;
  h.answer({ ...ok(cardPageView({ action: null })), wait: new Promise((resolve) => { release = resolve; }) }, no('new_card_added'),
    ok(cardPageView({ action: { ...cardPageView().action, url: 'https://pay.partner.example/bind?s=third' } })));
  h.runNext(); // a read on its way
  h.clock.t += 500;
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  release();
  await settle();
  assert.match(h.text(), /Your new card was added/);
  await readsAgain(h);
  assert.doesNotMatch(h.text(), /Your new card was added/);
  assert.equal(hostedLinks(h).length, 1);
});

test('saved cards: the purchase moved on meanwhile: the page reads again and shows where it is, with no error', async () => {
  const h = await page(backable({ poll_after_seconds: 15 }));
  h.answer(no('card_choice_closed'), ok(PLACING()));
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  assert.equal(notes(h).length, 0);
  await readsAgain(h);
  assert.match(h.text(), /Placing your order/);
  const g = await page(backable({ poll_after_seconds: 15 }));
  g.answer(no('rate_limited', 429));
  click(buttons(g, USE_SAVED)[0]);
  await settle();
  assert.deepEqual(notes(g), ['Too many tries. Wait a minute, then try again.']);
  g.answer({ status: 410, body: { error: 'link_expired', link_ttl_minutes: 30 } });
  click(buttons(g, USE_SAVED)[0]);
  await settle();
  assert.match(g.text(), /This link has expired/);
});

test('saved cards: the card page\'s window closes once the buyer is back, not before; the next card has a window of its own', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(backable({ poll_after_seconds: 15 }))] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  const [{ w }] = pop.opened;
  h.answer(no('purchase_busy'), ok(relocking()), ok(reopened()));
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  assert.equal(w.closeAsked, false, 'the buyer may still finish there');
  await repeats(h);
  assert.equal(w.closeAsked, true);
  await readsAgain(h);
  assert.match(h.text(), /Choose a card/);
  assert.equal(pop.opened.length, 1);
  // "Add a new card" works again, and its page is offered by its button: nothing of the last wait is left.
  radio(h, 'new').listeners.change[0]();
  const again = 'https://pay.partner.example/bind?s=second';
  h.answer(ok(backable({ action: { ...backable().action, url: again } })));
  click(buttons(h, 'Add a new card')[0]);
  await settle();
  assert.deepEqual(cardPosts(h).map((f) => JSON.parse(f.init.body)).pop(), { new_card: true });
  assert.doesNotMatch(h.text(), /Waiting for your card/);
  click(hostedLinks(h)[0]);
  assert.equal(pop.opened[1].w.location.replaced, again);
});

test('saved cards: the window opened ahead for a card page is closed too', async () => {
  const { h, w } = await desktopNewCard({ status: 200, body: { recorded: true } }, ok({ ...newCardAsked(), can_use_saved_card: true, poll_after_seconds: 15 }));
  assert.equal(w.closeAsked, false);
  h.answer(ok(relocking()), ok(reopened()));
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  assert.equal(w.closeAsked, true);
  assert.equal(w.location.replaced, null);
  await readsAgain(h);
  assert.equal(radio(h, 'new').checked, false, 'the pick before is over');
  assert.equal(radio(h, H_NEWEST).checked, true);
});

test('saved cards: the answer says the purchase is over: a read that started before it never brings the open one back', async () => {
  const h = await page(backable());
  let release;
  h.answer({ ...ok(backable({ poll_after_seconds: 7 })), wait: new Promise((resolve) => { release = resolve; }) }, ok(PLACED()));
  h.runNext(); // a read on its way
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  const over = h.text();
  assert.equal(buttons(h, USE_SAVED).length, 0);
  release();
  await settle();
  assert.equal(h.text(), over);
  assert.equal(h.pollTimers().length, 0);
});

test('saved cards: a read made before the buyer was back is older than the page, and is not shown', async () => {
  const h = await page(backable());
  let release;
  h.answer({ ...ok(backable({ poll_after_seconds: 7 })), wait: new Promise((resolve) => { release = resolve; }) }, ok(relocking()), ok(reopened()));
  h.runNext(); // a read on its way
  h.clock.t += 500;
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  assert.match(h.text(), /Getting your saved cards/);
  release();
  await settle();
  assert.equal(buttons(h, USE_SAVED).length, 0);
  assert.match(h.text(), /Getting your saved cards/);
});

test('saved cards: another tab went back: this one leaves the card step and closes its window', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(backable()), ok(reopened())] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  await readsAgain(h);
  assert.equal(pop.opened[0].w.closeAsked, true);
  assert.deepEqual(inBar(h), ['Approve $23.49']);
  assert.equal(cardPosts(h).length, 0);
});

test('saved cards: when only a card added since is left, the list ticks none: the buyer picks it or nothing happens', async () => {
  const late = { handle: H_OLDER, label: 'Visa', last4: '7777', added_on: '2026-11-17', selected: false };
  const h = await page(reopened({ choose_another: true, cards: [late] }));
  assert.match(h.text(), /Choose a card/);
  assert.equal(radio(h, H_OLDER).checked, false);
  const use = buttons(h, 'Use this card')[0];
  assert.equal(use.disabled, true);
  assert.equal(buttons(h, 'Approve').length, 0);
  radio(h, H_OLDER).listeners.change[0]();
  click(buttons(h, 'Use this card')[0]);
  h.answer(ok(confirmedChoice()));
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(cardPosts(h).map((f) => JSON.parse(f.init.body)), [{ handle: H_OLDER }]);
});

test('saved cards: after the last new card this purchase may ask for, the list has the saved cards alone', async () => {
  const h = await page(reopened({ new_card_spent: true }));
  click(buttons(h, 'Change')[0]);
  assert.ok(radio(h, H_NEWEST));
  assert.equal(radio(h, 'new'), undefined);
  assert.doesNotMatch(h.text(), /Add a new card/);
  const none = await page(reopened({ new_card_spent: true, choose_another: true, cards: [] }));
  assert.equal(mains(none).length, 0);
  assert.match(none.text(), /Go back to the chat/);
});

test('saved cards: none can pay any more: the card step comes back and says why, with no link', async () => {
  const h = await page(backable({ poll_after_seconds: 15 }));
  h.answer(ok(relocking()), ok(cardPageView()));
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  await readsAgain(h);
  assert.deepEqual(notes(h), ["Your saved cards can't be used here. Add a card to continue."]);
  assert.equal(buttons(h, USE_SAVED).length, 0);
  assert.equal(hostedLinks(h).length, 1);
});

test('saved cards: a page opened on the card step names the address when "Add a new card" is pressed from the list again', async () => {
  const h = await page(backable({ poll_after_seconds: 15 }));
  h.answer(ok(sealed(relocking())), ok(sealed(reopened())), ok(newCardAsked()));
  click(buttons(h, USE_SAVED)[0]);
  await settle();
  // The list opens before any other step drew the address on this page.
  h.app.children.length = 0;
  await readsAgain(h);
  radio(h, 'new').listeners.change[0]();
  click(buttons(h, 'Add a new card')[0]);
  await settle();
  assert.equal(cardPosts(h).pop().init.headers['X-Agenpas-Shown'], SEAL);
});

test('saved cards: the link is a text link of its own, 44px to press, and takes no space from the step', () => {
  const rule = /\.saved-card-open \{([^}]*)\}/.exec(CSS)[1];
  assert.match(rule, /min-height: 44px/);
  assert.match(rule, /text-decoration: underline/);
  assert.match(rule, /background: transparent/);
});

// ---- the email beside the address, and "Change" for both (AGENPAS_DELIVERY_CHANGE_ENABLED) ------------------------

const BUYER_EMAIL = 'zqbuyer@example.test';
const changeable = (over = {}, seal = SEAL, ship_to = SHIP_TO) => ({
  ...sealed(choiceView(over), seal, ship_to), ship_to_email: BUYER_EMAIL, ship_to_change: { country: 'US' },
});
const shipChange = (h) => h.app.all((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Change address and email')[0];
const shipPosts = (h) => h.fetches.filter((f) => /\/ship-to$/.test(f.url));
const sentShip = (h) => shipPosts(h).map((f) => [f.init.headers['X-Agenpas-Shown'], JSON.parse(f.init.body)]);
const FILLED = { email: BUYER_EMAIL, firstName: 'Zqfirst', lastName: 'Zqlast', addressLine1: '<b>7731</b> Zqline', addressLine2: 'Zqtwo', city: 'Zqcity', region: 'ZQ', postalCode: '77319', country: 'US' };
const values = (h) => Object.fromEntries(h.app.all((n) => n.tagName === 'INPUT' || n.tagName === 'SELECT').filter((n) => n.value).map((n) => [n.name, n.value]));
async function formOpen(first = changeable(), ...after) {
  const h = await page(first);
  click(shipChange(h));
  h.answer(...after);
  return h;
}

test('ship-to change: the email is drawn under the name, as text, on every step that shows the address', async () => {
  for (const [name, b] of Object.entries({ choice: changeable(), approve: { ...sealed(view({ ...WORDING_SCREENS.approve })), ship_to_email: '<i>zq</i>@example.test' },
    'confirming, terms first': { ...sealed(view({ ...WORDING_SCREENS.confirming_total, consent: { ...consentView().consent, step: 'approval' } })), ship_to_email: BUYER_EMAIL } })) {
    const h = await page(b);
    assert.deepEqual(shipParts(h), [SHIP_LINES[0], [['BDI', b.ship_to_email]], ...SHIP_LINES.slice(1)], name);
    assert.equal(Boolean(shipChange(h)), name === 'choice', name);
  }
  // No email from the API, no word about one: the page as it was.
  assert.deepEqual(shipParts(await page(sealed(choiceView()))), SHIP_LINES);
});

test('ship-to change: the form holds what the page showed, is all there is on the screen, and sends the whole address beside its seal', async () => {
  const saved = { ...changeable({}, SEAL2, SHIP2), ship_to_email: 'zqnew@example.test' };
  const h = await formOpen(changeable(), ok(saved));
  assert.deepEqual(values(h), FILLED);
  assert.equal(byName(h, 'phone').value, '', 'never shown, so never filled in');
  assert.match(h.text(), /New phone \(optional\)/);
  assert.match(h.text(), /State \(optional\)/);
  assert.equal(byClass(h, 'summary-picking').length, 1);
  assert.deepEqual([byClass(h, 'ship-to').length, byClass(h, 'card-row').length, byClass(h, 'btn-primary').length], [0, 0, 1], 'one button');
  type(byName(h, 'email'), ' zqnew@example.test ');
  type(byName(h, 'city'), 'Zqother');
  submit(h);
  await settle();
  assert.deepEqual(sentShip(h), [[SEAL, { ...FILLED, email: 'zqnew@example.test', city: 'Zqother' }]]);
  const { init } = shipPosts(h)[0];
  const cardCredentials = 'same-origin'; // as the card choice's: its answer shows the saved cards of this browser
  assert.deepEqual([init.method, init.headers['X-Agenpas-Link'], init.cache, init.referrerPolicy, init.credentials], ['POST', TOKEN, 'no-store', 'no-referrer', cardCredentials]);
  assert.equal(formOf(h), undefined);
  assert.match(h.text(), /Zqother/);
  assert.match(h.text(), /zqnew@example\.test/);
  // The next approval is beside the new one.
  h.answer(ok(confirmedChoice()));
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.deepEqual(posted(h).at(-1), ['card-choice', SEAL2]);
});

test('ship-to change: nothing typed over, or the link back: the order again, and nothing is sent', async () => {
  for (const leave of [(h) => submit(h), (h) => { type(byName(h, 'city'), 'Zqtyped'); click(buttons(h, 'Back to your order')[0]); },
    (h) => { type(byName(h, 'city'), 'Zqcity '); submit(h); }]) {
    const h = await formOpen();
    leave(h);
    await settle();
    assert.deepEqual([shipPosts(h).length, formOf(h), shipParts(h).length], [0, undefined, 6]);
    // Opened again: what the page shows, not what was typed and left.
    click(shipChange(h));
    assert.deepEqual(values(h), FILLED);
  }
});

test('ship-to change: only a new phone typed is a change too', async () => {
  const h = await formOpen(changeable(), ok(changeable()));
  type(byName(h, 'phone'), '415 555 0199');
  submit(h);
  await settle();
  assert.deepEqual(sentShip(h), [[SEAL, { ...FILLED, phone: '415 555 0199' }]]);
});

test('ship-to change: a letter the page could not draw is typed again, never sent back as its sign', async () => {
  const h = await formOpen(changeable({}, SEAL, { ...SHIP_TO, first_name: 'Zq\uFFFDfirst' }));
  assert.equal(byName(h, 'firstName').value, '');
  submit(h);
  await settle();
  assert.equal(shipPosts(h).length, 0);
  assert.match(byName(h, 'firstName').parentNode.textContent, /This is required/);
});

test('ship-to change: what is wrong is said at its field, by the page first and by the server\'s answer too', async () => {
  const h = await formOpen(changeable(), { status: 422, body: { error: 'invalid_address', field_errors: { addressLine1: 'invalid' } } }, { status: 422, body: { error: 'invalid_address', field_errors: {} } });
  type(byName(h, 'email'), 'zq@');
  submit(h);
  await settle();
  assert.equal(shipPosts(h).length, 0);
  assert.match(byName(h, 'email').parentNode.textContent, /Enter a valid email address/);
  type(byName(h, 'email'), 'zqnew@example.test');
  submit(h);
  await settle();
  assert.match(byName(h, 'addressLine1').parentNode.textContent, /Check this field/);
  assert.equal(byName(h, 'email').value, 'zqnew@example.test', 'what was typed stays');
  submit(h);
  await settle();
  assert.match(byClass(h, 'dock')[0].textContent, /Check your address, then try again/);
});

test('ship-to change: the purchase is busy: the same goes again three times, the button waits, then the page says so', async () => {
  const BUSY = { status: 409, body: { error: 'purchase_busy' } };
  const again = async (page) => { // the timer of the form that was sent, not the page's next read
    const t = page.timers.find((x) => !x.repeat && x.fn.name !== 'poll');
    page.timers.splice(page.timers.indexOf(t), 1);
    page.clock.t += t.ms;
    t.fn();
    await settle();
    return t.ms;
  };
  const h = await formOpen(changeable({ poll_after_seconds: 15 }), BUSY, BUSY, ok(changeable({}, SEAL2, SHIP2)));
  type(byName(h, 'city'), 'Zqother');
  submit(h);
  await settle();
  submit(h); // a second press while it is on its way
  await settle();
  assert.equal(shipPosts(h).length, 1);
  assert.match(h.text(), /Saving…/);
  assert.equal(buttons(h, 'Back to your order')[0].disabled, true);
  assert.deepEqual([await again(h), await again(h)], [700, 1000]);
  assert.equal(shipPosts(h).length, 3);
  assert.deepEqual(new Set(sentShip(h).map((x) => JSON.stringify(x))).size, 1);
  assert.match(h.text(), /Zqother/);
  const h2 = await formOpen(changeable({ poll_after_seconds: 15 }), BUSY, BUSY, BUSY, BUSY);
  type(byName(h2, 'city'), 'Zqother');
  submit(h2);
  await settle();
  assert.deepEqual([await again(h2), await again(h2), await again(h2)], [700, 1000, 1500]);
  assert.equal(shipPosts(h2).length, 4);
  assert.match(byClass(h2, 'dock')[0].textContent, /couldn't save that just now/);
  assert.equal(byName(h2, 'city').value, 'Zqother');
});

test('ship-to change: another tab changed it first: that one is drawn, with the sentence beside it', async () => {
  const h = await formOpen(changeable({ poll_after_seconds: 3 }), { status: 409, body: { error: 'address_changed' } }, ok(changeable({ poll_after_seconds: 3 }, SEAL2, SHIP2)));
  type(byName(h, 'city'), 'Zqmine');
  submit(h);
  await settle();
  if (!/Zqother/.test(h.text())) await readsAgain(h);
  assert.equal(formOf(h), undefined);
  assert.match(h.text(), /Zqother/);
  assert.deepEqual(notes(h), [ADDRESS_NOTE]);
});

test('ship-to change: the purchase went on meanwhile: the form closes and the next read says where to', async () => {
  // Said by the write itself.
  const h = await formOpen(changeable({ poll_after_seconds: 3 }), { status: 409, body: { error: 'ship_to_closed' } }, ok(sealed(approvalView())));
  type(byName(h, 'city'), 'Zqother');
  submit(h);
  await settle();
  if (formOf(h) || shipChange(h)) await readsAgain(h);
  assert.deepEqual([formOf(h), shipChange(h)], [undefined, undefined]);
  // Or by a read while the form is open, or while the change is waiting to be sent again: nothing more goes.
  for (const busyFirst of [false, true]) {
    const h2 = await formOpen(changeable({ poll_after_seconds: 3 }), ...(busyFirst ? [{ status: 409, body: { error: 'purchase_busy' } }] : []), ok(sealed(approvalView())));
    if (busyFirst) {
      type(byName(h2, 'city'), 'Zqother');
      submit(h2);
      await settle();
      h2.clock.t += 20000;
    }
    h2.listeners.visibilitychange();
    if (!busyFirst) await readsAgain(h2).catch(() => {});
    await settle();
    const before = shipPosts(h2).length;
    for (let i = 0; i < 3; i += 1) { h2.answer(ok(sealed(approvalView()))); h2.runNext(); await settle(); }
    assert.deepEqual([formOf(h2), shipPosts(h2).length], [undefined, before], String(busyFirst));
  }
});

test('ship-to change: an unchanged read leaves the open form and what is typed alone; a changed one keeps what is typed', async () => {
  const h = await formOpen(changeable({ poll_after_seconds: 3 }), ok(changeable({ poll_after_seconds: 3 })), ok(changeable({ poll_after_seconds: 3, quantity: 2 })));
  type(byName(h, 'city'), 'Zqtyped');
  const form = formOf(h);
  await readsAgain(h);
  assert.equal(formOf(h), form);
  await readsAgain(h);
  assert.equal(byName(h, 'city').value, 'Zqtyped');
});

test('ship-to change: no answer, too many tries, and a link that has ended', async () => {
  for (const [answer, says] of [[{ lost: true }, /couldn't save that just now/], [{ status: 503, body: {} }, /couldn't save that just now/], [{ status: 429, body: {} }, /Too many tries/]]) {
    const h = await formOpen(changeable({ poll_after_seconds: 15 }), answer);
    type(byName(h, 'city'), 'Zqother');
    submit(h);
    await settle();
    assert.match(byClass(h, 'dock')[0].textContent, says);
    assert.equal(byName(h, 'city').value, 'Zqother');
  }
  const h = await formOpen(changeable(), { status: 410, body: { link_ttl_minutes: 30 } });
  type(byName(h, 'city'), 'Zqother');
  submit(h);
  await settle();
  assert.equal(formOf(h), undefined);
  assert.equal(h.pollTimers().length, 0);
});

test('ship-to change: a read asked before the change is older than its answer, and is not drawn', async () => {
  let late;
  const h = await formOpen(changeable({ poll_after_seconds: 3 }),
    { ...ok(changeable({ poll_after_seconds: 3 })), wait: new Promise((done) => { late = done; }) }, ok(changeable({ poll_after_seconds: 3 }, SEAL2, SHIP2)));
  h.clock.t += 20000;
  h.listeners.visibilitychange(); // the read goes, and is answered last
  h.clock.t += 10;
  type(byName(h, 'city'), 'Zqother');
  submit(h);
  await settle();
  assert.match(h.text(), /Zqother/);
  late();
  await settle();
  assert.match(h.text(), /Zqother/);
});

test('ship-to change: not while the approval is on its way', async () => {
  const h = await page(changeable());
  h.answer({ ...ok(confirmedChoice()), wait: new Promise(() => {}) });
  assert.equal(shipChange(h).disabled, false);
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.equal(shipChange(h).disabled, true);
});

test('ship-to change: what was typed goes with the form, and is never what another form starts from', async () => {
  const h = await formOpen(changeable({ poll_after_seconds: 3 }), ok(addressView(['email', 'city'])));
  type(byName(h, 'city'), 'Zqtyped');
  await readsAgain(h);
  assert.deepEqual([byName(h, 'city').value, byName(h, 'email').value], ['', '']);
});

test('ship-to change: the first address form is as it was: its own phone label, its own button', async () => {
  const h = await page(addressView(['email', 'phone']));
  assert.match(h.text(), /Phone/);
  assert.doesNotMatch(h.text(), /New phone|Back to your order/);
  assert.equal(buttons(h, 'Continue').length, 1);
});

// ---- a press and the reads around it -----------------------------------------------------------------------------
//
// The page reads every second just when the buyer presses. A read that was under way then may have seen the purchase from before
// the press and be answered last: drawn, it would undo on the page what the press's own answer says. And one that sees the press
// before the press is answered takes away what that answer is for. So no read overlaps a press.

/** An answer that comes when the test says so. */
function whenTold(answer) {
  let go;
  const wait = new Promise((done) => { go = done; });
  return [{ ...answer, wait }, async () => { go(); await settle(); }];
}
const TYPED = { email: 'buyer@example.com', firstName: 'Zqfirst', lastName: 'Zqlast', addressLine1: 'Zqline', city: 'Zqcity', region: 'ZQ', postalCode: '77319' };
const moving = () => view({ state: 'routing', screen: 'preparing', action: null });
// Each press of the buyer's: where it is pressed, how, the answer that takes it, and its button when it may be pressed again.
const PRESSES = {
  card: { at: () => choiceView(), go: (h) => click(buttons(h, 'Approve $23.49')[0]), taken: () => confirmedChoice(), again: 'Approve $23.49' },
  terms: {
    at: () => consentView(),
    go: (h) => { tick(h, checkbox(h)); advance(h, 4100); click(buttons(h, 'Agree and continue')[0]); },
    taken: () => ({ recorded: true }), again: 'Agree and continue',
  },
  saved: { at: () => backable(), go: (h) => click(buttons(h, USE_SAVED)[0]), taken: () => reopened(), again: USE_SAVED },
  address: {
    at: () => addressView(Object.keys(TYPED)),
    go: (h) => { Object.entries(TYPED).forEach(([k, v]) => type(byName(h, k), v)); submit(h); },
    taken: moving, again: 'Continue',
  },
  change: {
    at: () => changeable(),
    go: (h) => { if (!formOf(h)) click(shipChange(h)); type(byName(h, 'city'), 'Zqother'); submit(h); },
    taken: () => changeable({}, SEAL2, SHIP2), again: 'Save',
  },
};
const readsOf = (h) => h.fetches.filter((f) => f.init.method === 'GET').length;
const pressesOf = (h) => h.fetches.filter((f) => f.init.method === 'POST').length;
const readDue = (h) => h.timers.find((t) => t.fn.name === 'poll');

for (const [name, { at, go, taken }] of Object.entries(PRESSES)) {
  test(`a press (${name}): a read that was under way is given up, none is asked until the press is answered, and then they go on`, async () => {
    const h = await page(at());
    h.clock.t += 5000;
    const [older, answerRead] = whenTold(ok(at()));
    const [answer, answerPress] = whenTold(ok(taken()));
    h.answer(older, answer);
    h.runNamed('poll');
    await settle();
    assert.equal(readsOf(h), 2, 'under way');
    const { signal } = h.fetches[1].init;
    go(h);
    await settle();
    assert.equal(pressesOf(h), 1);
    assert.equal(signal.aborted, true);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(h.runNamed('poll'), 1000);
      h.listeners.visibilitychange();
      await settle();
    }
    assert.equal(readsOf(h), 2, 'none beside the press');
    await answerPress();
    const shows = h.text();
    await answerRead();
    assert.equal(h.text(), shows, 'the older read undoes nothing');
    const reads = readsOf(h);
    h.answer(ok(moving()));
    if (reads === 2) assert.equal(h.runNamed('poll'), 1000);
    await settle();
    assert.equal(readsOf(h), 3, 'and the page reads on');
  });

  test(`a press (${name}): whatever it is answered, the page reads on until its link or the purchase ends`, async () => {
    const over = [410, 404];
    for (const [status, body] of [[200, taken()], [200, null], [400, {}], [403, { error: 'forbidden' }], [404, { error: 'link_invalid' }], [404, null],
      ...['consent_required', 'consent_stale', 'consent_too_soon', 'address_changed', 'card_choice_stale', 'card_choice_not_offered', 'card_choice_closed',
        'purchase_busy', 'new_card_added', 'address_not_requested', 'address_not_taken', 'address_already_set', 'ship_to_closed', 'other'].map((error) => [409, { error }]),
      [410, { error: 'link_expired' }], [413, {}], [415, {}], [422, { field_errors: { city: 'invalid' } }], [429, { error: 'rate_limited' }], [500, null], [503, { error: 'unavailable' }], [0, null]]) {
      const h = await page(at());
      h.clock.t += 5000;
      h.answer(status ? { status, body } : { lost: true });
      go(h);
      await settle();
      const ended = over.includes(status) && !readDue(h);
      if (ended) assert.match(h.text(), /expired|isn't valid|can't find/, `${status} ${JSON.stringify(body)}`);
      else assert.ok(readDue(h) || h.fetches.at(-1).init.method === 'GET', `${status} ${JSON.stringify(body)}: silent`);
    }
  });

  test(`a press (${name}): no answer in 20 s: said, it can be pressed again, the page reads on, and a late answer is not listened to`, async () => {
    const { again } = PRESSES[name];
    const h = await page(at());
    h.clock.t += 5000;
    // The way back to the saved cards, and the change of the address, are sent again by themselves when no answer came.
    const [never, late] = whenTold(ok(taken()));
    h.answer(never);
    go(h);
    await settle();
    const { signal } = h.fetches.at(-1).init;
    const limit = h.timers.find((t) => t.ms === 20000);
    assert.ok(limit, 'a limit of its own');
    assert.equal(buttons(h, again).some((b) => !b.disabled), false, 'on its way');
    h.timers.splice(h.timers.indexOf(limit), 1);
    h.clock.t = limit.at;
    limit.fn();
    await settle();
    assert.equal(signal.aborted, true);
    if (name === 'saved') {
      h.timers.filter((t) => /^BUSY|sendSavedCard$/.test(t.fn.name)).forEach((t) => h.timers.splice(h.timers.indexOf(t), 1));
    } else {
      const button = buttons(h, again).find((b) => !b.disabled) || (name === 'terms' && buttons(h, again)[0]);
      assert.ok(button, h.text());
      assert.match(h.text(), /couldn't|Something/i);
    }
    const shows = h.text();
    await late();
    assert.equal(h.text(), shows, 'too late');
    h.answer(ok(moving()));
    h.runNamed('poll');
    await settle();
    assert.equal(h.fetches.at(-1).init.method, 'GET');
    assert.equal(h.timers.some((t) => t.ms === 20000), false);
  });
}

test('one tap: a read that saw the terms accepted before they were answered does not keep the card from being sent', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(pendingChoiceView())] });
  h.start();
  await settle();
  tick(h, checkbox(h));
  advance(h, 6000);
  const [read, answerRead] = whenTold(ok(choiceView())); // the terms are on record: Approve
  const [terms, answerTerms] = whenTold(ok({ recorded: true }));
  h.answer(read, terms, ok(confirmedChoice()), ok(approvalView()));
  h.runNamed('poll');
  click(onetap(h));
  await settle();
  await answerRead();
  assert.equal(buttons(h, 'Approve $23.49').length, 0, 'the tap is on its way');
  await answerTerms();
  assert.equal(cardPosts(h).length, 1);
  assert.match(h.text(), /Getting the secure page ready…/);
  h.runNamed('poll');
  await settle();
  assert.equal(pop.opened.length, 1);
  assert.equal(pop.opened[0].w.location.replaced, APPROVE_URL);
});

test('approved: the phone\'s clock is set back an hour, and the page still goes on', async () => {
  const h = await page(choiceView());
  h.answer(ok(confirmedChoice()));
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  h.clock.t -= 61 * 60 * 1000;
  h.timers.forEach((t) => { t.at -= 61 * 60 * 1000; });
  h.answer(ok(approvalView()));
  h.runNamed('poll');
  await settle();
  assert.match(h.text(), /Continue to the secure page/);
});

test('approval popup: given up after 3 minutes also when the answers never change', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [ok(choiceView()), ok(confirmedChoice())] });
  h.start();
  await settle();
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  const { w } = pop.opened[0];
  const since = h.clock.t;
  while (!w.closed && h.clock.t - since < 10 * 60 * 1000) {
    h.answer(ok(confirmedChoice()));
    h.runNamed('poll');
    await settle();
  }
  const after = h.clock.t - since;
  assert.ok(after > 180000 && after <= 186000, `${after}`);
});

test('approval popup: closed when the link ends, or the purchase is not found, while it waits', async () => {
  for (const ends of [{ status: 410, body: { error: 'link_expired' } }, { status: 404, body: { error: 'link_invalid' } }, { status: 404, body: { error: 'not_found' } }]) {
    const pop = popupRecorder();
    const h = harness({ desktop: true, open: pop.open, answers: [ok(choiceView()), ok(confirmedChoice()), ends] });
    h.start();
    await settle();
    click(buttons(h, 'Approve $23.49')[0]);
    await settle();
    assert.equal(pop.opened[0].w.closeAsked, false);
    h.runNamed('poll');
    await settle();
    assert.equal(pop.opened[0].w.closeAsked, true, JSON.stringify(ends));
  }
});

test('no window allowed: the page that the browser kept while the buyer was away says that it is checking', async () => {
  const h = harness({ desktop: true, open: () => null, answers: [ok(approvalView())] });
  h.start();
  await settle();
  click(hostedLinks(h)[0]);
  assert.equal(h.location.assigned, APPROVE_URL);
  h.answer(ok(approvalView()));
  h.listeners.pageshow({ persisted: true });
  await settle();
  assert.equal(waitingSays(h), 'Checking your approval…');
  assert.deepEqual(hostedLinks(h).map((a) => a.textContent), ['Open the secure page again']);
});

test('a card that waits to be sent again is not sent once the link has ended', async () => {
  const h = await page(choiceView());
  h.answer({ status: 409, body: { error: 'card_choice_stale' } }, { status: 410, body: { error: 'link_expired' } });
  click(buttons(h, 'Approve $23.49')[0]);
  await settle();
  assert.equal(cardPosts(h).length, 1);
  h.runNamed('poll'); // the read of that moment
  await settle();
  assert.match(h.text(), /This link has expired/);
  while (h.runNext() !== null) await settle();
  assert.equal(cardPosts(h).length, 1);
});

// ---- one card list, approved from it (owner, 2026-12-24) ----------------------------------------------------------
//
// Where the partner has a page of its own for one kind of card, the read says the kinds (`card_networks`). The list then has a line
// to add each, and ONE button: "Agree and approve" with the card picked, saved or new. Without `card_networks` every page above is
// what it was: once the partner's page takes them all, the two lines are one again.

const KINDS = [{ network: 'visa', label: 'Visa' }, { network: 'mastercard', label: 'Mastercard' }];
function pick(h, value) {
  const input = radio(h, value);
  input.checked = true;
  (input.listeners.change || []).forEach((fn) => fn());
}
const radios = (h) => h.app.all((n) => n.type === 'radio').map((n) => n.value);
async function list(body, options = {}) {
  const h = harness({ ...options, answers: [{ status: 200, body }] });
  countFocus(h);
  h.start();
  await settle();
  if (buttons(h, 'Change').length) click(buttons(h, 'Change')[0]);
  return h;
}

test('card list: a line for each kind, the order still on the screen, and one button', async () => {
  const h = await list({ ...bothTerms(), card_networks: KINDS });
  assert.match(h.text(), /Choose a card.*Visa ending 4242.*Visa ending 1881.*Add a Visa.*Add a Mastercard/);
  assert.deepEqual(radios(h), [H_NEWEST, H_OLDER, 'new:visa', 'new:mastercard']);
  assert.deepEqual(mains(h).map((b) => b.textContent), ['Agree and approve $23.49']);
  assert.equal(docks(h)[0].textContent.split('$23.49').length, 2, 'the amount is said once in the bar: on the button');
  assert.equal(byClass(h, 'summary-picking').length, 0);
  assert.doesNotMatch(h.text(), /Use this card|Add a new card/);
});

test('card list: "Agree and approve" with a new card records both agreements, then asks for a card of that kind', async () => {
  for (const kind of ['visa', 'mastercard']) {
    const h = await list({ ...bothTerms(), card_networks: KINDS });
    pick(h, `new:${kind}`);
    assert.equal(onetap(h, 'Agree and approve $23.49').disabled, true, 'not before the terms are ticked');
    tick(h, termsBox(h));
    advance(h, 4100);
    h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: newCardAsked() });
    click(onetap(h, 'Agree and approve $23.49'));
    await settle();
    assert.deepEqual(consentPosts(h), [{ step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at, also: 'card_binding' }]);
    assert.deepEqual(cardPosts(h).map((f) => JSON.parse(f.init.body)), [{ new_card: true, card_network: kind }]);
    assert.match(h.text(), /Getting the secure card page ready/);
  }
});

test('card list: "Agree and approve" with a saved card approves with that card, from the list', async () => {
  const pop = popupRecorder();
  const h = await list({ ...bothTerms(), card_networks: KINDS }, { desktop: true, open: pop.open });
  pick(h, H_OLDER);
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: confirmedChoice() });
  click(onetap(h, 'Agree and approve $23.49'));
  assert.equal(pop.opened.length, 1, 'the approval page\'s window opens in the tap');
  await settle();
  assert.deepEqual(consentPosts(h), [{ step: 'approval', offer_id: OFFER.id, issued_at: OFFER.issued_at }], 'the approval alone');
  assert.deepEqual(JSON.parse(cardPosts(h)[0].init.body), { handle: H_OLDER });
});

test('card list: with the terms accepted already the one button is "Approve", saved or new', async () => {
  for (const [value, sent] of [[H_OLDER, { handle: H_OLDER }], ['new:mastercard', { new_card: true, card_network: 'mastercard' }]]) {
    const h = await list(choiceView({ card_networks: KINDS }));
    pick(h, value);
    assert.deepEqual(mains(h).map((b) => b.textContent), ['Approve $23.49']);
    h.answer({ status: 200, body: newCardAsked() });
    click(mains(h)[0]);
    await settle();
    assert.deepEqual(JSON.parse(cardPosts(h)[0].init.body), sent);
  }
});

test('card list: with no saved card to use the kinds are the list, and nothing can be pressed before one is picked', async () => {
  const h = await list({ ...bothTerms(), card_networks: KINDS, card_choice: { confirmed: false, withheld: true, cards: [], consent_pending: true } });
  assert.deepEqual(radios(h), ['new:visa', 'new:mastercard']);
  tick(h, termsBox(h));
  advance(h, 4100);
  assert.equal(mains(h)[0].disabled, true);
  pick(h, 'new:visa');
  assert.equal(mains(h)[0].disabled, false);
});

test('card list: a kind that is no longer on the list is not sent; the saved card in use is picked again', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView({ card_networks: KINDS }) }, { status: 200, body: choiceView({ card_networks: [KINDS[0]] }) }] });
  countFocus(h);
  h.start();
  await settle();
  click(buttons(h, 'Change')[0]);
  pick(h, 'new:mastercard');
  await nextRead(h);
  assert.deepEqual(radios(h), [H_NEWEST, H_OLDER, 'new:visa']);
  assert.equal(radio(h, H_NEWEST).checked, true);
});

test('card list: once the partner\'s one page takes every card, it is one line and the pages are what they were', async () => {
  const h = await list(bothTerms());
  assert.deepEqual(radios(h), [H_NEWEST, H_OLDER, 'new']);
  assert.match(h.text(), /Add a new card/);
  assert.deepEqual(mains(h).map((b) => b.textContent), ['Use this card']);
});

test('first card: the same list, of the kinds; the one picked goes with the terms, and its page opens from that tap', async () => {
  const pop = popupRecorder();
  const h = await list(consentView({ card_networks: KINDS }), { desktop: true, open: pop.open });
  assert.match(h.text(), /Choose a card/);
  assert.deepEqual(radios(h), ['new:visa', 'new:mastercard']);
  tick(h, termsBox(h));
  advance(h, 4100);
  assert.deepEqual(mains(h).map((b) => [b.textContent, b.disabled]), [['Agree and add card', true]], 'one must be picked');
  pick(h, 'new:mastercard');
  assert.equal(mains(h)[0].disabled, false);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: consentView({ consent: null }) });
  click(mains(h)[0]);
  assert.equal(pop.opened.length, 1);
  await settle();
  assert.deepEqual(consentPosts(h), [{ step: 'card_binding', offer_id: OFFER.id, issued_at: OFFER.issued_at, card_network: 'mastercard' }]);
});

test('first card: one kind needs no list; a browser that remembers a card is not asked', async () => {
  const one = await list(consentView({ card_networks: [KINDS[1]] }));
  assert.deepEqual(radios(one), []);
  tick(one, termsBox(one));
  advance(one, 4100);
  one.answer({ status: 200, body: { recorded: true } });
  click(mains(one)[0]);
  await settle();
  assert.equal(consentPosts(one)[0].card_network, 'mastercard');
  const known = await list(consentView({ card_networks: KINDS, browser_memory: 'known' }));
  assert.deepEqual([radios(known), mains(known).map((b) => b.textContent)], [[], ['Agree and continue']]);
});

test('first card: before a page that takes only a Mastercard, the step says so', async () => {
  const h = await page(view({ card_page_network: KINDS[1] }));
  assert.match(h.text(), /Add your Mastercard The next page takes only a Mastercard\./);
  assert.doesNotMatch((await page(view())).text(), /takes only/);
});

// ---- after a new card: the approval page by a press, in a window of its own ---------------------------------------
//
// Seen on staging, 2026-12-24: the approval page was loaded into the card page's window. Chrome refuses that, the page threw while it
// was being drawn, and stayed at "Getting your approval ready" for good. popupRecorder refuses it as Chrome does.

const mcPage = () => ({ ...cardPage(), card_page_network: KINDS[1] });
const bothPages = [['visa', cardPage()], ['mastercard', mcPage()]];
async function cardPageOpen(kind, opens, { first = false, windows = {}, choice = bothTerms() } = {}) {
  const pop = popupRecorder(windows);
  const h = await list(first ? consentView({ card_networks: KINDS }) : { ...choice, card_networks: KINDS }, { desktop: true, open: pop.open });
  pick(h, `new:${kind}`);
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer(...[{ recorded: true }, ...(first ? [] : [newCardAsked()]), opens].map((body) => ({ status: 200, body })));
  click(mains(h)[0]);
  await settle();
  await nextRead(h);
  assert.deepEqual(pop.opened.map((o) => o.w.location.replaces), [[cardPage().action.url]]);
  return { h, pop, w: pop.opened[0].w };
}
const readNext = async (h, body) => { h.answer({ status: 200, body }); await nextRead(h); };

test('approved with a new card: once it is in, the page says so and offers the approval; the press opens it in a window of its own', async () => {
  for (const [kind, opens] of bothPages) {
    const { h, pop, w } = await cardPageOpen(kind, opens);
    await readNext(h, relocking());
    await readNext(h, approvalView());
    assert.match(h.text(), /Approve your purchase/, kind);
    assert.match(h.text(), /Your new card was added\./, kind);
    assert.deepEqual([pop.opened.length, w.location.replaces.length, w.closeAsked], [1, 1, kind === 'visa'], `${kind}: nothing by itself`);
    const button = hostedLinks(h).find((a) => a.href === APPROVE_URL);
    assert.equal(button.textContent, 'Approve $23.49');
    click(button);
    assert.deepEqual(pop.opened.map((o) => o.w.location.replaces), [[cardPage().action.url], [APPROVE_URL]], kind);
    assert.match(h.text(), /Waiting for your approval/, kind);
    assert.match([...h.storage.entries()].find(([k]) => k.startsWith('agenpas:o:'))[1], /^approval /);
    // The window it waits for is the new one: the old one, still open or not, is forgotten.
    pop.opened[1].w.closed = true;
    for (const t of h.timers.filter((x) => x.repeat && x.ms === 500)) t.fn();
    assert.match(h.text(), /Checking your approval/, kind);
  }
});

test('a first card: "Agree and approve" opens a fresh window in the press, over a card page still open, and the approval page fills it', async () => {
  for (const [kind, opens] of bothPages) {
    const { h, pop } = await cardPageOpen(kind, opens, { first: true });
    await readNext(h, choiceView());
    assert.equal(pop.opened.length, 1);
    h.answer({ status: 200, body: confirmedChoice() }, { status: 200, body: approvalView() });
    click(mains(h)[0]);
    assert.deepEqual(pop.opened.map((o) => o.w.location.replaces.length), [1, 0], `${kind}: opened in the press itself, still empty`);
    await settle();
    await nextRead(h);
    assert.deepEqual(pop.opened.map((o) => o.w.location.replaces), [[cardPage().action.url], [APPROVE_URL]], kind);
    assert.match(h.text(), /Waiting for your approval/);
    await readNext(h, view({ state: 'done', screen: 'done', terminal: true, action: null }));
    assert.equal(pop.opened[1].w.closeAsked, true);
  }
});

test('a window that takes no page: it goes, the step has its button, and the page is drawn', async () => {
  const pop = popupRecorder();
  const refusing = (...args) => { const w = pop.open(...args); w.ours = () => false; return w; };
  const h = harness({ desktop: true, open: refusing, answers: [{ status: 200, body: pendingChoiceView() }] });
  h.start();
  await settle();
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: confirmedChoice() }, { status: 200, body: approvalView() });
  click(onetap(h));
  await settle();
  await nextRead(h);
  assert.equal(pop.opened[0].w.closeAsked, true);
  assert.ok(hostedLinks(h).some((a) => a.href === APPROVE_URL), h.text());
  assert.doesNotMatch(h.text(), /Waiting for your approval/);
  // Pressed there, and refused again: this tab goes to the page, as when a window is blocked.
  click(hostedLinks(h).find((a) => a.href === APPROVE_URL));
  assert.equal(h.location.assigned || h.replaced[0] || null, APPROVE_URL);
});

test('a fault while the page is drawn: the next read draws it again, though it says the same', async () => {
  const h = harness({ answers: [{ status: 200, body: choiceView() }] });
  h.start();
  await settle();
  const create = h.document.createElement;
  let broken = true;
  h.document.createElement = (tag) => { if (broken) throw new Error('broken'); return create(tag); };
  await readNext(h, approvalView());
  broken = false;
  await readNext(h, approvalView());
  assert.match(h.text(), /Approve your purchase/);
  assert.ok(hostedLinks(h).some((a) => a.href === APPROVE_URL));
});

test('a card page window, screen by screen: a Mastercard\'s stays open on every one the purchase goes on with; the ordinary one closes', async () => {
  const on = { choose_card: () => choiceView(), confirming_total: () => relocking(), approve: () => approvalView() };
  const ended = { failed: 'failed', refused: 'refused', expired: 'expired', outcome_unknown: 'outcome_unknown' };
  for (const [name, opens, kept] of [['mastercard', mcPage(), true], ['visa', cardPage(), false]]) {
    for (const screen of [...Object.keys(on), ...Object.keys(ended)]) {
      const pop = popupRecorder();
      const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: opens }] });
      countFocus(h);
      h.start();
      await settle();
      click(hostedLinks(h)[0]);
      const { w } = pop.opened[0];
      assert.equal(w.location.replaced, opens.action.url);
      h.answer({ status: 200, body: on[screen] ? on[screen]() : view({ state: ended[screen], screen, terminal: true, action: null }) });
      await nextRead(h);
      assert.deepEqual([w.closeAsked, w.location.replaces.length], [!(kept && on[screen]), 1], `${name} ${screen}`);
    }
  }
});

test('the ordinary card page: its window is closed once the card is in, and a first card never brings the approval page by itself', async () => {
  const pop = popupRecorder();
  const h = await list(consentView({ card_networks: KINDS }), { desktop: true, open: pop.open });
  pick(h, 'new:visa');
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: cardPage() });
  click(mains(h)[0]);
  await settle();
  await nextRead(h);
  h.answer({ status: 200, body: relocking() });
  await nextRead(h);
  assert.equal(pop.opened[0].w.closeAsked, true);
  h.answer({ status: 200, body: approvalView() });
  await nextRead(h);
  assert.deepEqual([pop.opened.length, pop.opened[0].w.location.replaced], [1, cardPage().action.url]);
});

// ---- a buyer with no card yet approves while adding one ----------------------------------------------------------

const firstCardView = (over = {}) => ({ ...bothTerms(), card_choice: { confirmed: false, first_card: true, consent_pending: true, cards: [] }, ...over });

test('first purchase: the address, the most they pay and one button; it approves and asks for the card', async () => {
  const pop = popupRecorder();
  const body = { ...firstCardView({ card_networks: KINDS }), ship_to: SHIP_TO, ship_to_seal: SEAL, ship_to_email: 'buyer@example.test', ship_to_change: { country: 'US' } };
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body }] });
  countFocus(h);
  h.start();
  await settle();
  assert.deepEqual(radios(h), ['new:visa', 'new:mastercard']);
  assert.deepEqual(mains(h).map((b) => b.textContent), ['Agree and approve $23.49']);
  assert.equal(docks(h)[0].textContent.split('$23.49').length, 2, 'the amount is on the button, and nowhere else in the bar');
  assert.equal(shipParts(h).length > 0, true, 'the address it goes to is on this screen');
  assert.equal(buttons(h, 'Change').length, 1, 'and can be corrected here');
  pick(h, 'new:mastercard');
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: { ...body, card_choice: { confirmed: false, first_card: true, new_card: true, cards: [] } } },
    { status: 200, body: cardPage() }, { status: 200, body: sealed(approvalView()) });
  click(onetap(h, 'Agree and approve $23.49'));
  await settle();
  assert.deepEqual(posted(h).map(([where, shown]) => [where, shown]), [['consent', SEAL], ['card-choice', SEAL]], 'both beside the address that was drawn');
  assert.deepEqual(consentPosts(h)[0].also, 'card_binding');
  assert.deepEqual(JSON.parse(cardPosts(h)[0].init.body), { new_card: true, card_network: 'mastercard' });
  await nextRead(h);
  assert.equal(pop.opened[0].w.location.replaced, cardPage().action.url);
  await nextRead(h);
  assert.match(h.text(), /Your new card was added\./);
  assert.equal(pop.opened.length, 1, 'the approval page waits for a press');
  click(hostedLinks(h).find((a) => a.href === APPROVE_URL));
  assert.deepEqual(pop.opened.map((o) => o.w.location.replaces), [[cardPage().action.url], [APPROVE_URL]], 'in a window of its own');
});

test('first purchase: once one page takes every card there is no list, and the button still approves, beside the address', async () => {
  const h = harness({ answers: [{ status: 200, body: sealed(firstCardView()) }] });
  h.start();
  await settle();
  assert.deepEqual(shipParts(h), SHIP_LINES);
  assert.deepEqual(radios(h), []);
  assert.deepEqual(mains(h).map((b) => b.textContent), ['Agree and approve $23.49']);
  tick(h, termsBox(h));
  advance(h, 4100);
  h.answer({ status: 200, body: { recorded: true } }, { status: 200, body: newCardAsked() });
  click(mains(h)[0]);
  await settle();
  assert.deepEqual(JSON.parse(cardPosts(h)[0].init.body), { new_card: true });
  assert.deepEqual(posted(h), [['consent', SEAL], ['card-choice', SEAL]]);
});

// ---- one window for the card and its approval (AGENPAS_ONE_WINDOW_ENABLED) ------------------------------------------------

const NEXT_URL = 'https://agenpas.example/agenpaz/opening/approval';
const CARD_URL = cardPage().action.url;
const one = (body) => ({ ...body, one_window: true });
/** The seconds the page leaves a card page alone that also sets up the passkey. */
async function cardWindowTime(h) { const ms = h.runNamed('cardWindowIsDue'); await settle(); return ms; }
/** A saved-card buyer approved $23.49 with a new card of this kind; its page is open. */
const approvedWithNew = async (kind, over = {}) => {
  const { page: extra, ...options } = over;
  const opened = await cardPageOpen(kind, one({ ...(kind === 'mastercard' ? mcPage() : cardPage()), ...extra }), options);
  return { ...opened, read: (body) => readNext(opened.h, one(body)) };
};

test('one window: approved with a new card, the approval page follows the card page in the same window, with no press, and it closes when over', async () => {
  for (const kind of ['visa', 'mastercard']) {
    const { h, pop, w, read } = await approvedWithNew(kind);
    await read(relocking());
    if (kind === 'mastercard') {
      assert.deepEqual(w.location.replaces, [CARD_URL], 'left alone at first: the passkey is set up in it');
      assert.equal(await cardWindowTime(h), 3000);
    }
    assert.deepEqual(w.location.replaces, [CARD_URL, NEXT_URL], kind);
    await read(approvalView());
    assert.deepEqual(w.location.replaces, [CARD_URL, NEXT_URL, APPROVE_URL], kind);
    assert.deepEqual([pop.opened.length, w.closeAsked], [1, false]);
    assert.match(h.text(), /Waiting for your approval/);
    await read(view({ state: 'paying', screen: 'placing', action: null }));
    assert.deepEqual([pop.opened.length, w.closed], [1, true], kind);
  }
});

test('one window: the approval page is there before the wait is over: it is loaded once, after it', async () => {
  const { h, w, read } = await approvedWithNew('mastercard');
  await read(approvalView());
  assert.deepEqual(w.location.replaces, [CARD_URL]);
  await cardWindowTime(h);
  assert.deepEqual(w.location.replaces, [CARD_URL, NEXT_URL, APPROVE_URL]);
  await read(approvalView({ poll_after_seconds: 6 }));
  assert.deepEqual(w.location.replaces.length, 3);
});

test('one window: a first card, whose amount is approved afterwards: the window goes by itself, and the press opens the next', async () => {
  for (const [kind, opens] of bothPages) {
    const { h, pop, w } = await cardPageOpen(kind, one(opens), { first: true });
    await readNext(h, one(choiceView()));
    if (kind === 'mastercard') {
      assert.equal(w.closeAsked, false);
      await cardWindowTime(h);
    }
    assert.deepEqual([w.closed, w.location.replaces], [true, [CARD_URL]], kind);
    h.answer({ status: 200, body: one(confirmedChoice()) }, { status: 200, body: one(approvalView()) });
    click(mains(h)[0]);
    await settle();
    await nextRead(h);
    assert.deepEqual(pop.opened.map((o) => o.w.location.replaces), [[CARD_URL], [APPROVE_URL]], kind);
  }
});

test('one window: to the address that was beside the press the approval follows; to another it does not', async () => {
  for (const [seal, follows] of [[SEAL, true], [SEAL2, false], [null, false]]) {
    const { w, read } = await approvedWithNew('visa', { choice: sealed(bothTerms()) });
    await read(relocking());
    assert.deepEqual(w.location.replaces, [CARD_URL, NEXT_URL]);
    await read(seal ? sealed(approvalView(), seal) : approvalView());
    assert.deepEqual([w.location.replaces.includes(APPROVE_URL), w.closed], [follows, !follows], String(seal));
  }
});

test('one window: approved by a plain "Approve $X" (terms accepted before), also when the first try is refused as stale', async () => {
  for (const stale of [false, true]) {
    const pop = popupRecorder();
    const h = await list(one({ ...choiceView(), card_networks: KINDS }), { desktop: true, open: pop.open });
    pick(h, 'new:visa');
    h.answer(...(stale ? [no('card_choice_stale')] : []), ok(one(newCardAsked())));
    click(mains(h)[0]);
    await settle();
    for (let i = 0; i < 5 && cardPosts(h).length < (stale ? 2 : 1); i += 1) { h.runNext(); await settle(); }
    await readNext(h, one(cardPage()));
    click(hostedLinks(h)[0]);
    const { w } = pop.opened[pop.opened.length - 1];
    assert.deepEqual(w.location.replaces, [CARD_URL]);
    await readNext(h, one(relocking()));
    await readNext(h, one(approvalView()));
    assert.deepEqual(w.location.replaces, [CARD_URL, NEXT_URL, APPROVE_URL], `stale: ${stale}`);
  }
});

test('one window: back to the saved cards, the card is not in: the window is treated as with the switch off, and never says it was added', async () => {
  for (const kind of ['visa', 'mastercard']) {
    const { h, w } = await approvedWithNew(kind, { page: { can_use_saved_card: true } });
    h.answer(ok(one(relocking())));
    click(buttons(h, USE_SAVED)[0]);
    await settle();
    assert.equal(await cardWindowTime(h), null, kind);
    await readNext(h, one(choiceView()));
    assert.equal(await cardWindowTime(h), null);
    assert.deepEqual([w.closed, w.location.replaces], [kind === 'visa', [CARD_URL]], kind);
  }
});

test('one window: a read that said "moved on" too early does not shorten the wait; the wait ends however the clock runs', async () => {
  const { h, w, read } = await approvedWithNew('mastercard');
  await read(relocking());
  await read(mcPage());
  assert.equal(h.runNamed('cardWindowIsDue'), null, 'back on the card step: no wait is running');
  await read(relocking({ poll_after_seconds: 7 }));
  assert.deepEqual(w.location.replaces, [CARD_URL]);
  const due = h.timers.find((x) => x.fn.name === 'cardWindowIsDue');
  h.timers.splice(h.timers.indexOf(due), 1);
  h.clock.t -= 60 * 1000;
  due.fn();
  assert.deepEqual(w.location.replaces, [CARD_URL, NEXT_URL]);
});

test('one window: the wait ends without drawing the page again, unless the approval page went into the window', async () => {
  const { h, w } = await cardPageOpen('mastercard', one(mcPage()), { first: true });
  await readNext(h, one(choiceView()));
  const drawn = mains(h)[0];
  await cardWindowTime(h);
  assert.equal(w.closed, true);
  assert.equal(mains(h)[0], drawn, 'the very same button');
});

test('one window: a window the browser did not open from our frame is only closed, and the next one is opened by the press', async () => {
  const { h, w, read } = await approvedWithNew('visa', { windows: { frame: false } });
  await read(approvalView());
  assert.deepEqual([w.closeAsked, w.location.replaces], [true, [CARD_URL]]);
  assert.ok(hostedLinks(h).some((a) => a.href === APPROVE_URL));
});

test('one window: a double press on the step\'s button, just after the approval page went in, brings that window forward', async () => {
  const { h, pop, w, read } = await approvedWithNew('visa');
  await read(approvalView());
  h.answer(ok(one(approvalView())));
  click(openAgain(h));
  assert.deepEqual([pop.opened.length, w.inFront], [1, 1]);
});

test('one window: a new card asked for with a button that named no amount: nothing follows by itself', async () => {
  const pop = popupRecorder();
  const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body: one(bothTerms()) }] });
  countFocus(h);
  h.start();
  await settle();
  asksNew(h);
  tick(h, termsBox(h));
  advance(h, 4100);
  assert.deepEqual(mains(h).map((b) => b.textContent), ['Agree and add card']);
  h.answer(...[{ recorded: true }, one(newCardAsked()), one(cardPage())].map((body) => ({ status: 200, body })));
  click(mains(h)[0]);
  await settle();
  await nextRead(h);
  const { w } = pop.opened[0];
  assert.deepEqual(w.location.replaces, [CARD_URL]);
  await readNext(h, one(relocking()));
  assert.deepEqual([w.closed, w.location.replaces], [true, [CARD_URL]]);
  await readNext(h, one(approvalView()));
  assert.ok(hostedLinks(h).some((a) => a.href === APPROVE_URL));
});

test('one window: anything the buyer has not approved with that press closes it, and the page asks here', async () => {
  const dearer = approvalView({ amounts: { ...approvalView().amounts, quoted_total_minor: 2350 } });
  for (const [name, body] of [
    ['a higher total', dearer],
    ['no total', approvalView({ amounts: {} })],
    ['another currency', approvalView({ currency: 'CAD' })],
    ['an address they had not seen', sealed(approvalView())],
    ['terms to accept', approvalView({ action: null, consent: bothTerms().consent })],
    ['a card to choose', choiceView()],
    ['an end', view({ state: 'failed', screen: 'failed', terminal: true, action: null })],
    ['not available', view({ state: 'locking', screen: 'unavailable', action: null })],
  ]) {
    const { pop, w, read } = await approvedWithNew('visa');
    await read(relocking());
    assert.deepEqual(w.location.replaces, [CARD_URL, NEXT_URL]);
    await read(body);
    assert.deepEqual([w.closed, w.location.replaces.includes(APPROVE_URL), pop.opened.length], [true, false, 1], name);
  }
  const same = await approvedWithNew('visa');
  await same.read(approvalView({ amounts: { ...approvalView().amounts, quoted_total_minor: 2300 } }));
  assert.equal(same.w.location.replaced, APPROVE_URL, 'a lower total is within what they approved');
});

test('one window: nothing touches a card page while its card is not in, nor one the buyer closed', async () => {
  const { h, pop, w, read } = await approvedWithNew('mastercard');
  await read(mcPage());
  await read(view({ state: 'needs_payment_method', screen: 'unavailable', action: null }));
  assert.equal(h.runNamed('cardWindowIsDue'), null);
  assert.deepEqual([w.closeAsked, w.location.replaces], [false, [CARD_URL]]);
  const gone = await approvedWithNew('visa');
  gone.w.closed = true;
  await gone.read(approvalView());
  assert.deepEqual([gone.pop.opened.length, gone.w.location.replaces], [1, [CARD_URL]]);
  assert.ok(hostedLinks(gone.h).some((a) => a.href === APPROVE_URL), 'the button is the way');
  assert.equal(pop.opened.length, 1);
});

test('one window: a browser that lets the page load nothing into it: closed as far as it can be, and the button is there', async () => {
  const { h, w, read } = await approvedWithNew('visa');
  w.ours = () => false;
  await read(approvalView());
  assert.deepEqual([w.closeAsked, w.location.replaces], [true, [CARD_URL]]);
  assert.ok(hostedLinks(h).some((a) => a.href === APPROVE_URL));
});

test('one window, first purchase: approved while adding the first card, both pages come in the one window, with one press', async () => {
  for (const networks of [KINDS, null]) {
    const pop = popupRecorder();
    const body = one(sealed(firstCardView(networks ? { card_networks: networks } : {})));
    const h = harness({ desktop: true, open: pop.open, answers: [{ status: 200, body }] });
    countFocus(h);
    h.start();
    await settle();
    if (networks) pick(h, 'new:mastercard');
    tick(h, termsBox(h));
    advance(h, 4100);
    h.answer(...[{ recorded: true }, { ...body, card_choice: { confirmed: false, first_card: true, new_card: true, cards: [] } }, one(mcPage())].map((b) => ({ status: 200, body: b })));
    click(onetap(h, 'Agree and approve $23.49'));
    await settle();
    await nextRead(h);
    const { w } = pop.opened[0];
    assert.deepEqual(w.location.replaces, [CARD_URL]);
    await readNext(h, one(relocking()));
    await cardWindowTime(h);
    await readNext(h, one(sealed(approvalView())));
    assert.deepEqual([pop.opened.length, w.location.replaces], [1, [CARD_URL, NEXT_URL, APPROVE_URL]]);
    await readNext(h, one(view({ state: 'paying', screen: 'placing', action: null })));
    assert.equal(w.closed, true);
  }
});

// ---- "Add card again": the partner said that the card was not added, and nobody told the purchase --------------------------

const stuck = (over = {}, n = 0) => view({ card_page_again: { number: n, again: 'yes' }, ...(n ? { card_retry: true } : {}),
  action: { ...view().action, ...(n ? { url: `${AGAIN_URL}${n}` } : {}) }, ...over });
const askedFor = (over = {}, n = 0) => stuck({ action: null, card_page_again: { number: n, again: 'asked' }, card_retry: undefined, ...over });
const LATE = "Your card hasn't come through yet. If it wasn't added, add it again.";
const cardPagePosts = (h) => h.fetches.filter((f) => /\/card-page$/.test(f.url));
const oneWindow = [{}, { one_window: true }];
/** On the partner's page: the first press, with the window it opens. */
async function onCardPage(body, { desktop = true, pop = popupRecorder() } = {}) {
  const h = harness({ desktop, open: pop.open, answers: [ok(body)] });
  h.start();
  await settle();
  h.answer(ok(body));
  click(hostedLinks(h)[0]);
  await settle();
  return { h, pop };
}
/** The buyer says that they are done there; the card has its time to come through; it does not. */
async function lateCard(h, body) {
  h.answer(ok(body));
  click(buttons(h, "I've finished — check now")[0]);
  await settle();
  await waits(h, body, 31 * 1000);
  h.onlyAnswer();
}

test('card again: only once the card had 30 s to come through, in place of "Open the secure page again", as the one button', async () => {
  for (const desktop of [true, false]) {
    const body = stuck();
    const { h, pop } = await onCardPage(body, { desktop });
    assert.match(h.text(), /If the secure page said your card wasn't added, close it\. You can try again here in a moment\./);
    await waits(h, body, 3 * 60 * 1000);
    assert.equal(waitingSays(h), 'Waiting for your card…', 'they are still there: nothing is said of a card that is late');
    if (desktop) { pop.opened[0].w.closed = true; h.answer(ok(body)); windowIsLookedAt(h); } else { looksAway(h); await looksIn(h, body); }
    assert.equal(waitingSays(h), 'Checking your card…');
    await waits(h, body, 27 * 1000);
    assert.equal(waitingSays(h), 'Checking your card…');
    assert.equal(buttons(h, 'Add card again').length, 0);
    await waits(h, body, 4 * 1000);
    assert.equal(waitingSays(h), LATE);
    const [bar] = byClass(h, 'dock');
    assert.deepEqual(bar.all((n) => /\bbtn\b/.test(n.className)).map((n) => [n.textContent, n.disabled]), [['Add card again', false]]);
    assert.equal(byClass(h, 'waiting-help').length, 0);
    assert.equal(cardPagePosts(h).length, 0, 'nothing is asked for by itself');
  }
});

test('card again: looking away and coming back does not start the 30 s anew; each return is a check first, without the button', async () => {
  const body = stuck();
  const { h } = await onCardPage(body, { desktop: false });
  for (let i = 0; i < 3; i += 1) { looksAway(h); h.clock.t += 5000; await looksIn(h, body); }
  await waits(h, body, 21 * 1000);
  assert.equal(buttons(h, 'Add card again').length, 1);
  looksAway(h);
  await looksIn(h, body);
  assert.deepEqual([waitingSays(h), buttons(h, 'Add card again').length], ['Checking your card…', 0]);
  await waits(h, body, 16 * 1000);
  assert.deepEqual([waitingSays(h), buttons(h, 'Add card again').length], [LATE, 1]);
});

test('card again: loaded afresh on the way back (a phone): the same, counted from there', async () => {
  const body = stuck();
  const { h } = await onCardPage(body, { desktop: false });
  const again = harness({ answers: [ok(body)] });
  for (const [k, v] of h.storage) again.storage.set(k, v);
  again.start();
  await settle();
  assert.equal(waitingSays(again), 'Checking your card…');
  await waits(again, body, 31 * 1000);
  assert.equal(buttons(again, 'Add card again').length, 1);
});

test('card again: one press closes the page that is over, asks once, and the window it opened takes the next page', async () => {
  for (const over of oneWindow) {
    for (const state of ['open', 'closed by hand', 'hidden behind']) {
      const body = stuck(over);
      const { h, pop } = await onCardPage(body);
      const first = pop.opened[0].w;
      if (state === 'closed by hand') { first.closed = true; h.answer(ok(body)); windowIsLookedAt(h); await settle(); await waits(h, body, 31 * 1000); h.onlyAnswer(); } else await lateCard(h, body);
      h.answer(ok(askedFor(over)), ok(askedFor(over)), ok(stuck(over, 1)));
      const button = buttons(h, 'Add card again')[0];
      click(button);
      click(button); // the second press of a double one
      assert.equal(first.closed, true, state);
      assert.equal(pop.opened.length, 2, 'the window is opened by the press, before any answer');
      assert.deepEqual(buttons(h, 'Getting the secure page ready').map((b) => b.disabled), [true]);
      await settle();
      assert.deepEqual(cardPagePosts(h).map((f) => [f.init.method, JSON.parse(f.init.body)]), [['POST', { number: 0 }]]);
      const next = pop.opened[1].w;
      assert.deepEqual([next.closed, next.location.replaced], [false, null]);
      assert.match(h.text(), /Getting the secure page ready/);
      assert.equal(hostedLinks(h).length, 0, 'the page that is over is not offered');
      await readsAgain(h);
      assert.deepEqual([next.closed, next.location.replaced], [false, null], 'it waits as long as the next page is on its way');
      await readsAgain(h);
      assert.deepEqual([next.location.replaces, next.closed, pop.opened.length], [[`${AGAIN_URL}1`], false, 2]);
      assert.equal(waitingSays(h), 'Waiting for your card…', 'the wait begins anew');
      assert.match(h.text(), /Your card wasn't added/);
      assert.equal(buttons(h, 'Add card again').length, 0);
    }
  }
});

test('card again: a read that still shows the page that is over does not put it into the new window', async () => {
  for (const over of oneWindow) {
    const body = stuck(over);
    const { h, pop } = await onCardPage(body);
    await lateCard(h, body);
    h.onlyAnswer(no('purchase_busy'), ok(body), ok({ ...body, poll_after_seconds: 7 }), ok(askedFor(over)), ok(stuck(over, 1)));
    click(buttons(h, 'Add card again')[0]);
    await settle();
    const next = pop.opened[1].w;
    for (let i = 0; i < 2; i += 1) {
      h.runNamed('poll');
      await settle();
      assert.deepEqual([next.closed, next.location.replaced, buttons(h, 'Getting the secure page ready').length], [false, null, 1]);
    }
    while (cardPagePosts(h).length < 2) { h.runNext(); await settle(); }
    await readsAgain(h);
    assert.deepEqual([next.closed, next.location.replaces], [false, [`${AGAIN_URL}1`]]);
  }
});

test('card again: on a phone no window is opened ahead: the next page has its own button', async () => {
  const body = stuck();
  const { h, pop } = await onCardPage(body, { desktop: false });
  await lateCard(h, body);
  h.answer(ok(askedFor()), ok(stuck({}, 1)));
  click(buttons(h, 'Add card again')[0]);
  await settle();
  assert.equal(pop.calls.length, 0);
  await readsAgain(h);
  assert.deepEqual(hostedLinks(h).map((a) => [a.textContent, a.href]), [['Add card', `${AGAIN_URL}1`]]);
  assert.match(h.text(), /Your card wasn't added/);
});

test('card again: while the purchase is busy the press goes again by itself; refused for good, the empty window goes and the button is back', async () => {
  const body = stuck({ poll_after_seconds: 15 });
  const { h, pop } = await onCardPage(body);
  await lateCard(h, body);
  h.answer(...Array(7).fill(no('purchase_busy')), ok(body));
  click(buttons(h, 'Add card again')[0]);
  await settle();
  const paces = [];
  for (let i = 0; i < 6; i += 1) {
    const due = h.timers.filter((t) => !t.repeat && [700, 1000, 1500, 2000].includes(t.ms) && /sendCardAgain/.test(String(t.fn)))[0];
    assert.ok(due, `repeat ${i + 1}`);
    h.timers.splice(h.timers.indexOf(due), 1);
    paces.push(due.ms);
    due.fn();
    await settle();
  }
  assert.deepEqual([paces, cardPagePosts(h).length], [[700, 1000, 1500, 2000, 2000, 2000], 7]);
  assert.deepEqual([pop.opened[1].w.closed, notes(h)], [true, ["We couldn't do that just now. Try again."]]);
  assert.deepEqual(buttons(h, 'Add card again').map((b) => b.disabled), [false]);
  // And it can be pressed again, with a window of its own.
  h.answer(ok(askedFor()));
  click(buttons(h, 'Add card again')[0]);
  await settle();
  assert.deepEqual([cardPagePosts(h).length, pop.opened.length, pop.opened[2].w.closed, notes(h)], [8, 3, false, []]);
});

test('card again: other answers: too many tries, an expired link, and a purchase that has moved on', async () => {
  const press = async (...answers) => {
    const body = stuck({ poll_after_seconds: 15 });
    const { h, pop } = await onCardPage(body);
    await lateCard(h, body);
    h.answer(...answers);
    click(buttons(h, 'Add card again')[0]);
    await settle();
    return { h, w: pop.opened[1].w };
  };
  const many = await press(no('rate_limited', 429), ok(stuck()));
  assert.deepEqual([notes(many.h), many.w.closed], [['Too many tries. Wait a minute, then try again.'], true]);
  const expired = await press({ status: 410, body: { error: 'link_expired', link_ttl_minutes: 30 } });
  assert.match(expired.h.text(), /This link has expired/);
  assert.equal(expired.w.closed, true);
  expired.h.clock.t += 60 * 1000;
  while (expired.h.runNext() !== null) await settle();
  assert.match(expired.h.text(), /This link has expired/, 'nothing is drawn over it');
  // The card came through after all: no error, and the page goes on.
  for (const answers of [[no('card_page_closed'), ok(relocking())], [ok(relocking())]]) {
    const { h, w } = await press(...answers);
    if (answers.length > 1) await readsAgain(h);
    assert.deepEqual([notes(h), w.closed], [[], true]);
    assert.match(h.text(), /Getting your approval ready/);
  }
});

test('card again: the first card comes in while the next page is open: that window goes, and the purchase goes on', async () => {
  for (const over of oneWindow) {
    const body = stuck(over);
    const { h, pop } = await onCardPage(body);
    await lateCard(h, body);
    h.answer(ok(askedFor(over)), ok(stuck(over, 1)), ok(relocking(over)), ok(approvalView(over)));
    click(buttons(h, 'Add card again')[0]);
    await settle();
    await readsAgain(h);
    assert.equal(pop.opened[1].w.location.replaced, `${AGAIN_URL}1`);
    await readsAgain(h);
    assert.equal(pop.opened[1].w.closed, true, 'nothing is left to do there');
    await readsAgain(h);
    assert.match(h.text(), /Approve your purchase/);
    assert.equal(pop.opened.length, 2, 'the approval waits for its own press');
  }
});

test('card again: no more pages: the buyer is told how to go on, and that nothing was charged', async () => {
  const body = stuck({ card_page_again: { number: 2, again: 'no' } }, 2);
  const { h } = await onCardPage(body);
  assert.doesNotMatch(h.text(), /try again here/i);
  await lateCard(h, body);
  assert.equal(waitingSays(h), "Your card hasn't come through, and you haven't been charged. Go back to the chat to start again.");
  assert.equal(buttons(h, 'Add card again').length, 0);
  assert.equal(hostedLinks(h).length, 0, 'the page that is over is not offered');
  assert.equal(buttons(h, "I've finished — check now").length, 1);
});

test('card again: finished only on a later visit (a phone): no word of adding it again before the card is heard of', async () => {
  const body = stuck();
  const { h } = await onCardPage(body, { desktop: false });
  h.clock.t += 5000;
  looksAway(h);
  await looksIn(h, body); // a look back, unfinished
  looksAway(h);
  h.clock.t += 60 * 1000;
  await looksIn(h, body);
  for (let i = 0; i < 6; i += 1) {
    assert.deepEqual([waitingSays(h), buttons(h, 'Add card again').length], ['Checking your card…', 0]);
    await waits(h, body, 2000);
  }
  h.onlyAnswer(ok(relocking()));
  await readsAgain(h);
  assert.match(h.text(), /Getting your approval ready/);
});

test('card again: the button stays while the press is on its way, whatever the buyer looks at', async () => {
  const body = stuck();
  const { h } = await onCardPage(body, { desktop: false });
  await lateCard(h, body);
  h.onlyAnswer(no('purchase_busy'), ok(body), ok(body));
  click(buttons(h, 'Add card again')[0]);
  await settle();
  looksAway(h);
  await looksIn(h, body);
  assert.deepEqual(buttons(h, 'Getting the secure page ready').map((b) => b.disabled), [true]);
});

test('card again: without the offer the step is what it was, however late the card is', async () => {
  for (const over of [{}, { card_retry: true }, { card_again: true }]) {
    const body = view(over);
    const { h } = await onCardPage(body);
    const bar = byClass(h, 'dock')[0].children.map((n) => n.textContent);
    await lateCard(h, body);
    assert.deepEqual(byClass(h, 'dock')[0].children.map((n) => n.textContent), bar);
    assert.equal(waitingSays(h), 'Waiting for your card…');
  }
  // Nor on another step that has a secure page.
  const { h } = await onCardPage(view({ ...WORDING_SCREENS.approve, card_page_again: { number: 0, again: 'yes' } }));
  await lateCard(h, view({ ...WORDING_SCREENS.approve, card_page_again: { number: 0, again: 'yes' } }));
  assert.equal(buttons(h, 'Add card again').length, 0);
});

test('card again: approved with a new card, added only on the second page: the approval follows in that window, with no further press', async () => {
  const extra = { card_page_again: { number: 0, again: 'yes' } };
  const { h, pop, w, read } = await approvedWithNew('visa', { page: extra });
  const body = one({ ...cardPage(), ...extra });
  await lateCard(h, body);
  h.onlyAnswer(ok(one({ ...cardPage(), action: null, card_page_again: { number: 0, again: 'asked' } })));
  click(buttons(h, 'Add card again')[0]);
  await settle();
  assert.equal(w.closed, true);
  await read({ ...cardPage(), card_retry: true, card_page_again: { number: 1, again: 'yes' }, action: { ...cardPage().action, url: `${AGAIN_URL}1` } });
  const second = pop.opened[pop.opened.length - 1].w;
  assert.deepEqual(second.location.replaces, [`${AGAIN_URL}1`]);
  await read(relocking());
  await read(approvalView());
  assert.deepEqual([second.location.replaces, second.closed], [[`${AGAIN_URL}1`, NEXT_URL, APPROVE_URL], false]);
  assert.match(h.text(), /Waiting for your approval/);
});
