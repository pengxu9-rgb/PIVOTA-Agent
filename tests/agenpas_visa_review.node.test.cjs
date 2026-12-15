'use strict';

// Execute the private asset using the production money formatter. No agent
// action, account, provider, browser extension or socket is involved.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { review, shell, server } = require('../scripts/agenpas/visa-review-fixture.cjs');
const { checkoutHeader } = require('../src/agenpas/checkoutHeader');
const asset = name => fs.readFileSync(path.join(__dirname, '../src/agenpas/assets', name), 'utf8');
const start = 1800000000;

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.content = '';
  }
  appendChild(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  set textContent(value) { this.content = String(value); }
  get textContent() { return [this.content, ...this.children.map(n => n.textContent)].join(' '); }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  focus() { this.focused = true; }
  all(tag) { return [this, ...this.children.flatMap(n => n.all(tag))].filter(n => n.tag === tag); }
}

function harness(operation, reply = () => 'unknown', location = {}) {
  const root = new Element('main');
  const input = review(operation, start);
  const page = { location: { pathname: '/' + operation, ...location } };
  const calls = [];
  let now = start;
  let timer;
  const context = vm.createContext({
    window: page, document: { createElement: tag => new Element(tag), getElementById: () => root },
    Date: class extends Date { static now() { return now * 1000; } },
    setTimeout: fn => { timer = fn; }, clearTimeout: () => { timer = null; },
  });
  vm.runInContext(asset('money.js') + '\n' + asset('visa-review.js'), context);
  return {
    root, input, page, calls, context,
    advance(seconds, fire = true) { now += seconds; if (fire && timer) timer(); },
    mount(proposal = input) {
      return page.agenpazVisaReview.mount(root, proposal, cmd => {
        calls.push({ ...cmd });
        return reply(cmd);
      });
    },
  };
}

test('first purchase needs separate unchecked approval of the cumulative limit and passkey step', async () => {
  const h = harness('create', () => 'challenge');
  h.mount();
  for (const text of ['brand.example', '$96.00', '$200.00', '$104.00', 'Visa ending 4242', 'Tee', 'Qty 2',
    '1 Main St', 'Shipping $5.00', 'Tax $1.00', 'Limit expires', 'Review by', 'Test mode']) {
    assert.ok(h.root.textContent.includes(text), text);
  }
  assert.ok(!h.root.textContent.includes(h.input.review_id));
  assert.match(h.root.textContent, /Future orders you confirm here may use this limit without another passkey/);
  assert.match(h.root.textContent, /Visa can still ask you to verify/);
  const [check] = h.root.all('input');
  const [primary] = h.root.all('button');
  assert.equal(check.type, 'checkbox');
  assert.equal(check.checked, false);
  assert.equal(primary.disabled, true);
  await primary.listeners.click();
  assert.deepEqual(h.calls, []);
  check.checked = true;
  check.listeners.change();
  assert.equal(primary.disabled, false);
  assert.match(primary.textContent, /passkey/);
  const original = h.input.review_id;
  h.input.review_id = 'scr_' + 'c'.repeat(32);
  await primary.listeners.click();
  assert.deepEqual(h.calls, [{ action: 'create', review_id: original }]);
  assert.match(h.root.textContent, /Passkey required/);
  assert.equal(h.root.all('button').length, 0);
});

test('a later order needs its own decision and cannot duplicate or retry a pending send', async () => {
  let done;
  const h = harness('draw', () => new Promise(resolve => { done = resolve; }));
  h.mount();
  assert.match(h.root.textContent, /Available now\s+\$104\.00/);
  assert.match(h.root.textContent, /After this order\s+\$8\.00/);
  assert.equal(h.root.all('input').length, 0);
  const [primary, cancel] = h.root.all('button');
  assert.match(primary.textContent, /Confirm \$96\.00/);
  const waiting = primary.listeners.click();
  await primary.listeners.click();
  await cancel.listeners.click();
  assert.equal(h.root.all('button').length, 0);
  assert.deepEqual(h.calls, [{ action: 'draw', review_id: h.input.review_id }]);
  done('issued');
  await waiting;
  assert.match(h.root.textContent, /No payment or merchant order has been confirmed/);
  h.mount();
  assert.equal(h.root.all('button').length, 0);
});

test('expiry, replacement and hidden tabs invalidate stale buttons', async () => {
  for (const field of ['expires_at', 'quote_expires_at', 'grant_expires_at']) {
    for (const fire of [true, false]) {
      const h = harness('draw');
      h.input[field] = start + 1;
      h.mount();
      const [button] = h.root.all('button');
      h.advance(1, fire);
      await button.listeners.click();
      assert.match(h.root.textContent, /expired/);
      assert.equal(h.calls.length, 0);
    }
  }
  const h = harness('draw');
  const old = h.mount();
  const [button] = h.root.all('button');
  h.mount(review('create', start));
  old();
  await button.listeners.click();
  assert.equal(h.calls.length, 0);
  assert.match(h.root.textContent, /Set a Visa spending limit/);
});

test('cancel is separate and ambiguous results never expose data or retry', async () => {
  const h = harness('create', () => 'cancelled');
  h.mount();
  await h.root.all('button')[1].listeners.click();
  assert.deepEqual(h.calls, [{ action: 'cancel', review_id: h.input.review_id }]);
  assert.match(h.root.textContent, /Review cancelled/);
  for (const reply of [() => 'paid', () => 'challenge', () => ({ message: 'private' }), () => { throw Error('private'); }]) {
    const h = harness('draw', reply);
    h.mount();
    await h.root.all('button')[0].listeners.click();
    assert.match(h.root.textContent, /Awaiting confirmation/);
    assert.doesNotMatch(h.root.textContent, /private|paid/);
    assert.equal(h.root.all('button').length, 0);
    assert.equal(h.calls.length, 1);
  }
});

test('money labels are prepared once per amount before consent, including the unit price and available balance', () => {
  for (const operation of ['create', 'draw']) {
    const h = harness(operation);
    const seen = [];
    const format = h.page.agenpazFormatMoney;
    h.page.agenpazFormatMoney = (cents, currency) => {
      seen.push(cents);
      return format(cents, currency);
    };
    h.mount();
    const expected = [9600, 9000, 4500, 500, 100, 20000, 10400];
    if (operation === 'draw') expected.push(800);
    assert.deepEqual(seen.sort(), expected.sort());
    assert.equal(h.root.all('button').length, 2);
    for (const bad of expected) {
      h.page.agenpazFormatMoney = (cents, currency) => cents === bad ? null : format(cents, currency);
      h.mount();
      assert.match(h.root.textContent, /review is unavailable/);
      assert.equal(h.root.all('button').length, 0);
      assert.equal(h.root.all('input').length, 0);
    }
  }
});

test('both actions fail closed when Intl, the shared money formatter or its output is unavailable', () => {
  for (const operation of ['create', 'draw']) {
    const h = harness(operation);
    vm.runInContext('Intl.NumberFormat = function () { throw Error("broken formatter"); }', h.context);
    const original = h.page.agenpazFormatMoney;
    assert.equal(original(9600, 'USD'), null);
    for (const format of [original, undefined, () => { throw Error('private'); }, () => '', () => '   ', () => 9600, () => ({})]) {
      h.page.agenpazFormatMoney = format;
      h.mount();
      assert.match(h.root.textContent, /review is unavailable/);
      assert.doesNotMatch(h.root.textContent, /null|undefined|private/);
      assert.equal(h.root.all('input').length, 0);
      assert.equal(h.root.all('button').length, 0);
      assert.deepEqual(h.calls, []);
    }
  }
});

test('a review in a market currency shows that currency, never dollars, and ships inside its market', () => {
  const h = harness('create', () => 'challenge');
  h.mount({ ...h.input, currency: 'CAD', ship_to: 'Ana Brown, 1 Example Rd, Placeholder City, ON A1A 1A1, CA' });
  const text = h.root.textContent;
  for (const shown of ['Order total (CAD)', 'CA$96.00', 'CA$200.00', 'Shipping CA$5.00', 'Tax CA$1.00']) {
    assert.ok(text.includes(shown), shown);
  }
  assert.doesNotMatch(text, /Order total \(USD\)|(?<!CA)\$96\.00/);
  assert.equal(h.root.all('button').length, 2);
  // Whole units for the yen: 9600 minor is ¥9,600, not ¥96.
  const y = harness('create', () => 'challenge');
  y.mount({ ...y.input, currency: 'JPY', ship_to: 'Ana Brown, 1-1 Example, Placeholder City, 100-0001, JP' });
  assert.ok(y.root.textContent.includes('Order total (JPY)'));
  assert.ok(y.root.textContent.includes('¥9,600'));
  assert.equal(y.root.all('button').length, 2);
});

test('a USD review reads exactly as before', () => {
  const h = harness('create', () => 'challenge');
  h.mount();
  assert.ok(h.root.textContent.includes('Order total (USD)'));
  assert.ok(h.root.textContent.includes('$96.00'));
  assert.doesNotMatch(h.root.textContent, /US\$|CA\$/);
});

test('invalid, expired or ambiguous proposals never get controls', () => {
  const h = harness('draw');
  for (const change of [
    { price_source: 'allowance' }, { review_status: 'confirmed' }, { payment_authorized: true },
    { network: 'Mastercard' }, { last4: 4242 }, { last4: '4242\n' }, { quote_expires_at: start },
    { merchant: 'https://brand.example' }, { variant_title: 'S\u202e' }, { quantity: 0 }, { quantity: true },
    { unit_minor: 4500.1 }, { shipping_minor: -1 }, { total_minor: 9601 }, { currency: 'CAD' },
    { limit_minor: 10399 }, { remaining_minor: 9599 }, { remaining_minor: 20000 }, { operation: 'create' },
    { review_id: '4242' }, { payment_url: 'private' }, { handle: 'private' }, { ship_to: 'Austin, AU' },
    // A currency outside the rail's markets, or one whose market is not where the order ships.
    { currency: 'EUR' }, { currency: 'usd' }, { currency: 'constructor' }, { currency: ['USD'] },
    { currency: 'EUR', ship_to: 'Ana Brown, 1 Example Rd, Placeholder City, undefined' },
    { currency: 'EUR', ship_to: 'Ana Brown, 1 Example Rd, Placeholder City, 10115, DE' },
    { currency: 'GBP', ship_to: 'Ana Brown, 1 Example Rd, Placeholder City, AA1 1AA, GB' },
    { currency: 'CAD', ship_to: 'Ana Brown, 1 Main St, Austin, TX 78701, US' },
    { currency: 'USD', ship_to: 'Ana Brown, 1 Example Rd, Placeholder City, ON A1A 1A1, CA' },
    { currency: 'CAD', ship_to: 'Ana Brown, 1 Example Rd, Placeholder City, CA, US' },
  ]) {
    h.mount({ ...h.input, ...change });
    assert.equal(h.root.all('button').length, 0, JSON.stringify(change));
    assert.doesNotMatch(h.root.textContent, /private/);
  }
  assert.equal(h.calls.length, 0);
});

test('the private module refuses checkout links and is absent from the production app', () => {
  for (const location of [{ hash: '#t=x' }, { search: '?q' }, { pathname: '/agenpas/p/pp_example' }]) {
    const h = harness('draw', undefined, location);
    h.mount();
    assert.equal(h.root.all('button').length, 0);
  }
  assert.doesNotMatch(asset('app.js'), /visa-review|agenpazVisaReview/);
  assert.doesNotMatch(asset('visa-review.js'), /fetch\(|innerHTML|window\.open|sessionStorage|localStorage/);
});

test('the loopback fixture uses AgenPaz artwork and controls, refuses writes and does not load the link app', () => {
  const app = server();
  function serve(method, url, host = '127.0.0.1:8011') {
    const response = {
      writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
      end(body) { this.body = body; },
    };
    app.emit('request', { method, url, headers: { host }, socket: { localPort: 8011 } }, response);
    return response;
  }
  assert.ok(shell().includes(checkoutHeader));
  assert.doesNotMatch(shell(), /app\.js/);
  for (const operation of ['create', 'draw']) {
    const path = '/' + operation;
    assert.equal(serve('GET', path).body, shell());
    assert.equal(serve('POST', path).status, 404);
    assert.equal(serve('GET', path, 'other.example').status, 404);
    const h = harness(operation);
    vm.runInContext(serve('GET', '/fixture.js').body, h.context);
    assert.equal(h.root.all('button').length, 2);
  }
  assert.equal(serve('GET', '/agenpas/assets/app.js').status, 404);
});

