'use strict';

// The host owns one signed-in flow. Simulate tab lifecycle and a monotonic
// clock, keeping all account, status and decision calls in this process.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { review, shell } = require('../scripts/agenpas/visa-review-fixture.cjs');

const source = ['money.js', 'visa-review.js'].map(file =>
  fs.readFileSync(path.join(__dirname, '../src/agenpas/assets', file), 'utf8')).join('\n');
const start = 1800000000;
const proposal = operation => ({ status: 'review', view: review(operation, start) });
const waiting = (status = 'challenge') => ({ status, expires_at: start + 120 });
const flush = () => new Promise(resolve => setImmediate(resolve));

class Element extends EventTarget {
  constructor(tag) {
    super();
    this.tag = tag;
    this.children = [];
    this.content = '';
  }
  appendChild(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; this.content = ''; }
  set textContent(value) { this.replaceChildren(); this.content = String(value); }
  get textContent() { return [this.content, ...this.children.map(n => n.textContent)].join(' '); }
  focus() {}
  all(tag) { return [this, ...this.children.flatMap(n => n.all(tag))].filter(n => n.tag === tag); }
  click() { this.dispatchEvent(new Event('click')); }
}

function page(location = {}) {
  const root = new Element('main');
  const window = new EventTarget();
  const document = new EventTarget();
  window.location = { pathname: '/review', ...location };
  document.createElement = tag => new Element(tag);
  const timers = new Map();
  let tick = 0;
  let now = start * 1000;
  function setTimeout(fn, delay = 0) {
    timers.set(++tick, { fn, due: now + delay });
    return tick;
  }
  function clearTimeout(id) { timers.delete(id); }
  Object.assign(window, { document, setTimeout, clearTimeout });
  const context = vm.createContext({
    window, document, setTimeout, clearTimeout, AbortController,
    Date: class extends Date { static now() { return now; } },
  });
  vm.runInContext(source, context);
  function hide(hidden) {
    document.hidden = hidden;
    document.visibilityState = hidden ? 'hidden' : 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  }
  hide(false);
  return {
    root, window, hide,
    boot(fetch, framed) {
      context.fetch = fetch;
      window.self = window;
      window.top = framed ? {} : window;
      document.getElementById = id => id === 'app' ? root : null;
      vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/agenpas/assets/visa-session.js'), 'utf8'), context);
    },
    buttons: () => root.all('button'),
    resume: host => window.agenpazVisaReview.resume(root, host),
    async advance(seconds) {
      // Emulate browser throttling. All due timers wake at the new wall time.
      now += seconds * 1000;
      for (const [id, { fn, due }] of [...timers]) {
        if (due <= now && timers.delete(id)) fn();
      }
      await flush();
    },
    wake() {
      hide(false);
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
    },
  };
}

function host(state, onDecision) {
  const h = {
    state, writes: [], reads: 0,
    read() { h.reads++; return h.state; },
    decide(command) {
      h.writes.push({ ...command });
      return onDecision(command.action);
    },
  };
  return h;
}

test('two distinct reviews require two decisions even if both write replies are lost', async () => {
  const p = page();
  const h = host(proposal('create'), action => {
    h.state = action === 'create' ? waiting() : waiting('pending');
    throw Error('private response');
  });
  const dispose = p.resume(h);
  assert.equal(typeof dispose, 'function');
  await flush();
  const [approve, cancel] = p.buttons();
  const [consent] = p.root.all('input');
  assert.equal(approve.disabled, true);
  consent.checked = true;
  consent.dispatchEvent(new Event('change'));
  approve.click();
  approve.click();
  cancel.click();
  await flush();
  const create = { action: 'create', review_id: review('create', start).review_id };
  assert.deepEqual(h.writes, [create]);
  assert.ok(h.reads >= 2);
  assert.doesNotMatch(p.root.textContent, /private response/);
  assert.equal(p.root.all('input').length, 0);

  h.state = proposal('draw');
  await p.advance(15);
  assert.match(p.root.textContent, /Confirm this order/);
  const [confirm] = p.buttons();
  assert.match(confirm.textContent, /Confirm \$96\.00/);
  approve.click();
  assert.deepEqual(h.writes, [create]);
  confirm.click();
  confirm.click();
  await flush();
  h.state = { status: 'issued' };
  await p.advance(15);
  assert.match(p.root.textContent, /Authorization ready/i);
  assert.doesNotMatch(p.root.textContent, /private response|payment successful/i);
  const reads = h.reads;
  p.wake();
  await p.advance(30);
  assert.equal(h.reads, reads);
  assert.deepEqual(h.writes, [create, { action: 'draw', review_id: review('draw', start).review_id }]);
  dispose();
});

test('a reopened review gets the pending challenge from the host and resumes on return', async () => {
  const h = host(waiting());
  const original = page();
  const dispose = original.resume(h);
  await flush();
  dispose();
  const p = page();
  p.resume(h);
  await flush();
  assert.equal(h.reads, 2);
  assert.equal(p.root.all('input').length, 0);
  p.hide(true);
  h.state = proposal('draw');
  original.wake();
  await original.advance(20);
  assert.equal(h.reads, 2);
  p.wake();
  await flush();
  assert.match(p.root.textContent, /Confirm this order/);
  assert.deepEqual(h.writes, []);
});

test('visibility and focus events never overlap reads and disposal ignores a late response', async () => {
  let finish;
  const p = page();
  const h = host(new Promise(resolve => { finish = resolve; }));
  const dispose = p.resume(h);
  await flush();
  p.hide(true);
  p.wake();
  p.wake();
  await flush();
  assert.equal(h.reads, 1);
  dispose();
  const replacement = host(proposal('create'));
  p.resume(replacement);
  await flush();
  finish(proposal('draw'));
  await flush();
  assert.match(p.root.textContent, /Set a Visa spending limit/);
  assert.doesNotMatch(p.root.textContent, /Confirm this order/);
  assert.deepEqual(h.writes, []);
});

test('a stale status cannot offer another create after a challenge or another draw after a draw', async () => {
  const p = page();
  const h = host(waiting());
  p.resume(h);
  await flush();
  h.state = proposal('create');
  await p.advance(15);
  assert.equal(p.root.all('input').length, 0);
  assert.deepEqual(h.writes, []);

  const q = page();
  const second = host(proposal('draw'), () => {
    second.state = proposal('draw');
    second.state.view.review_id = 'scr_' + 'c'.repeat(32);
    return 'unknown';
  });
  q.resume(second);
  await flush();
  q.buttons()[0].click();
  await flush();
  await q.advance(15);
  assert.doesNotMatch(q.root.textContent, /Confirm this order/);
  assert.equal(second.writes.length, 1);
});

test('expired challenge and pending records stop polling even when the tab returns', async () => {
  for (const status of ['pending', 'challenge']) {
    const p = page();
    const h = host({ status, expires_at: start + 1 });
    p.resume(h);
    await flush();
    h.state = proposal('draw');
    await p.advance(2);
    p.wake();
    await p.advance(20);
    assert.equal(h.reads, 1);
    assert.doesNotMatch(p.root.textContent, /Confirm this order/);
    assert.deepEqual(h.writes, []);
  }
});

test('public links never read an account and invalid status data cannot mount a review', async () => {
  for (const location of [{ hash: '#t=x' }, { search: '?token=private' }, { pathname: '/agenpas/p/pp_test' }]) {
    const p = page(location);
    const h = host(proposal('create'));
    p.resume(h);
    p.wake();
    await p.advance(10);
    assert.equal(h.reads, 0);
    assert.equal(p.root.all('input').length, 0);
  }
  for (const state of [
    null, { status: 'paid' }, { ...proposal('draw'), payment_url: 'private' },
    { status: 'issued', token: 'private' }, { ...waiting(), expires_at: 'private' },
    { status: 'review', view: { ...review('draw', start), payment_authorized: true } },
  ]) {
    const p = page();
    const h = host(state);
    p.resume(h);
    await flush();
    assert.doesNotMatch(p.root.textContent, /private|paid|Authorization ready|Confirm this order/i);
    assert.deepEqual(h.writes, []);
  }
});

test('cancelling the first review resolves from authoritative state without starting the passkey', async () => {
  const p = page();
  const h = host(proposal('create'), () => {
    h.state = { status: 'cancelled' };
    return 'cancelled';
  });
  p.resume(h);
  await flush();
  const [, cancel] = p.buttons();
  cancel.click();
  cancel.click();
  await flush();
  assert.ok(h.reads >= 2);
  assert.match(p.root.textContent, /cancelled/i);
  assert.deepEqual(h.writes, [{ action: 'cancel', review_id: review('create', start).review_id }]);
});

const base = '/shopping-agent/visa/';

function session(state, location = {}, framed = false) {
  const p = page({ pathname: base + 'review', ...location });
  const host = { state, calls: [], tabs: [], page: p };
  p.window.open = (...args) => { host.tabs.push(args); };
  p.boot(async (url, options) => {
    host.calls.push({ url, ...options });
    if (options.method === 'POST' && host.onPost) return host.onPost(options.signal);
    return { status: 200, ok: true, json: async () => host.state };
  }, framed);
  return host;
}

function approveCreate(p) {
  const [check] = p.root.all('input');
  check.checked = true;
  check.dispatchEvent(new Event('change'));
  p.buttons()[0].click();
}

test('the signed-in page reads only its session and opens the fixed verification tab during the click', async () => {
  assert.match(shell(true), /src="\/shopping-agent\/visa\/session\.js"/);
  assert.doesNotMatch(shell(), /session\.js/);
  const h = session(proposal('create'));
  const p = h.page;
  await flush();
  assert.deepEqual(h.calls.map(c => c.method), ['GET']);
  h.state = waiting();
  approveCreate(p);
  assert.deepEqual(h.tabs, [[base + 'passkey', '_blank', 'noopener,noreferrer']]);
  await flush();
  const [link] = p.root.all('a');
  assert.deepEqual([link.href, link.target, link.rel], [base + 'passkey', '_blank', 'noopener noreferrer']);
  p.window.dispatchEvent(new Event('pagehide'));
  h.state = proposal('draw');
  await p.advance(20);
  assert.equal(p.buttons().length, 0);
  p.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  await flush();
  assert.deepEqual(h.calls.map(c => c.method), ['GET', 'POST', 'GET', 'GET']);
  assert.match(p.root.textContent, /Confirm this order/);
  h.state = { status: 'issued' };
  p.buttons()[0].click();
  await flush();
  assert.equal(h.tabs.length, 1);
  assert.match(p.root.textContent, /Authorization ready/);
  assert.deepEqual(h.calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body)), [
    { action: 'create', review_id: review('create', start).review_id },
    { action: 'draw', review_id: review('draw', start).review_id },
  ]);
  for (const c of h.calls) {
    const post = c.method === 'POST';
    assert.equal(c.url, base + (post ? 'decision' : 'status'));
    assert.equal(c.mode, 'same-origin');
    assert.equal(c.credentials, 'same-origin');
    assert.equal(c.cache, 'no-store');
    assert.equal(c.redirect, 'error');
    assert.equal(c.referrerPolicy, 'no-referrer');
    assert.equal(c.headers['X-Pivota-Review'], '1');
    if (post) assert.equal(c.headers['Content-Type'], 'application/json');
    else assert.equal(c.body, undefined);
  }
});

test('only the exact top-level review page can start a session', async () => {
  for (const h of [session(waiting(), {}, true), session(waiting(), { hash: '#x' }),
    session(waiting(), { search: '?passkey=yes' }), session(waiting(), { pathname: base + 'passkey' }),
    session(waiting(), { pathname: '/agenpas/p/example' })]) {
    h.page.wake();
    await h.page.advance(20);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.tabs, []);
  }
});

test('a timed-out draw and a stale confirmation button cannot cause a second write', async () => {
  const h = session(proposal('draw'));
  await flush();
  h.onPost = signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Error('private')));
  });
  const [button] = h.page.buttons();
  button.click();
  await flush();
  h.state = { status: 'issued' };
  await h.page.advance(31);
  button.click();
  await flush();
  assert.equal(h.calls[1].signal.aborted, true);
  assert.deepEqual(h.calls.map(c => c.method), ['GET', 'POST', 'GET']);
  assert.match(h.page.root.textContent, /Authorization ready/);
  assert.deepEqual(h.tabs, []);
});

test('the first decision cannot unlock a changed card, merchant, grant or inflated balance', async () => {
  for (const change of [{ last4: '0000' }, { merchant: 'other.example' }, { limit_minor: 20100 },
    { grant_expires_at: start + 901 }, { remaining_minor: 10401 }]) {
    const h = session(proposal('create'));
    await flush();
    h.state = proposal('draw');
    Object.assign(h.state.view, change);
    approveCreate(h.page);
    await flush();
    assert.equal(h.page.buttons().length, 0);
    assert.match(h.page.root.textContent, /unavailable/);
  }
});

test('repeated wakeups cannot bypass the polling cap', async () => {
  const h = session(waiting());
  await flush();
  for (let i = 0; i < 100; i++) {
    h.page.wake();
    await flush();
  }
  assert.equal(h.calls.length, 90);
  assert.ok(h.calls.every(call => call.method === 'GET'));
  assert.match(h.page.root.textContent, /unavailable/);
});

test('returning from another tab removes stale actions before refreshing either order', async () => {
  for (const operation of ['create', 'draw']) {
    for (const viaBlur of [false, true]) {
      const h = session(proposal(operation));
      await flush();
      const p = h.page;
      const [old] = p.buttons();
      if (operation === 'create') {
        const check = p.root.all('input')[0];
        check.checked = true;
        check.dispatchEvent(new Event('change'));
      }
      if (viaBlur) p.window.dispatchEvent(new Event('blur'));
      else p.hide(true);
      h.state = { status: 'issued' };
      assert.equal(p.buttons().length, 0);
      p.wake();
      old.click();
      await flush();
      assert.deepEqual(h.calls.map(c => c.method), ['GET', 'GET']);
      assert.equal(h.tabs.length, 0);
      assert.match(p.root.textContent, /Authorization ready/);
    }
  }
});

test('same-document navigation invalidates outstanding reads and decisions', async () => {
  for (const pendingRead of [true, false]) {
    const h = session(proposal('draw'));
    if (!pendingRead) await flush();
    h.page.window.location.pathname = '/orders';
    await flush();
    if (!pendingRead) h.page.buttons()[0].click();
    await flush();
    assert.deepEqual(h.calls.map(c => c.method), ['GET']);
    assert.equal(h.page.buttons().length, 0);
  }
});

test('a fresh draw proposal cannot extend a pending session past the earliest deadline', async () => {
  const h = session({ status: 'pending', expires_at: start + 1 });
  await flush();
  h.state = proposal('draw');
  h.page.wake();
  await flush();
  const [button] = h.page.buttons();
  await h.page.advance(2);
  button.click();
  await flush();
  assert.match(h.page.root.textContent, /expired/);
  assert.ok(h.calls.every(call => call.method === 'GET'));
});

test('a slow read spanning a tab switch cannot restore old controls', async () => {
  for (const operation of ['create', 'draw']) {
    for (const regainEarly of [false, true]) {
      let resolve;
      const h = session(new Promise(done => { resolve = done; }));
      const p = h.page;
      await flush();
      p.window.dispatchEvent(new Event('blur'));
      if (regainEarly) p.wake();
      assert.equal(h.calls.length, 1);
      h.state = { status: 'issued' };
      resolve(proposal(operation));
      await flush();
      assert.equal(p.buttons().length, 0);
      if (!regainEarly) {
        assert.equal(h.calls.length, 1);
        p.wake();
        await flush();
      }
      assert.deepEqual(h.calls.map(c => c.method), ['GET', 'GET']);
      assert.match(p.root.textContent, /Authorization ready/);
      assert.equal(h.tabs.length, 0);
    }
  }
});
