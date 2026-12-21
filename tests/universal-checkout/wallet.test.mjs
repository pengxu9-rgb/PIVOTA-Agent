import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM, VirtualConsole } from 'jsdom';
import { prepare } from './contract.mjs';

const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (err) => errors.push(err.name));
test.afterEach(() => assert.deepEqual(errors, []));
const { window } = new JSDOM('<main></main>', { url: 'https://agent.example/', virtualConsole });
for (const key of [
  'window',
  'document',
  'customElements',
  'HTMLElement',
  'CustomEvent',
  'Event',
  'AbortSignal',
  'AbortController',
  'Node',
  'Element',
  'MutationObserver',
  'location',
  'CSSStyleSheet',
])
  globalThis[key] = window[key];
window.open = () => {
  errors.push('popup');
  throw new Error('unexpected popup');
};
window.fetch = globalThis.fetch = () => {
  errors.push('network');
  throw new Error('unexpected network');
};
const { mountWallet, presentToBuyer } = await import('./wallet.mjs');
const src = 'https://shop.app/checkouts/mock?key=placeholder';
function setup(t) {
  const root = document.querySelector('main');
  const dispose = mountWallet(root, src, ['a', 'b']);
  const wallet = root.querySelector('shop-pay');
  const button = root.querySelector('button');
  assert.equal(wallet.src, src);
  assert.equal(wallet.getAttribute('log-level'), 'none');
  let opens = 0;
  wallet.open = () => {
    opens++;
  };
  t.after(() => {
    dispose();
    assert.equal(root.children.length, 0);
    assert.equal(wallet.hasAttribute('src'), false);
  });
  const emit = (name, ...detail) => wallet.dispatchEvent(new CustomEvent(name, { detail }));
  return { button, emit, opens: () => opens, text: () => root.textContent };
}
function row(shopId, revision, status = 'active', sessionId = 'one') {
  return {
    context: { shopId, revision, sessionId, status },
    checkout: { status: 'completed', order: { id: 'opaque-order', label: 'private-label' } },
  };
}

test('real registered element, simulated popup block and sign-in closure require another buyer tap', (t) => {
  const { button, emit, opens, text } = setup(t);
  assert.equal(opens(), 0);
  button.click();
  button.click();
  emit('blocked');
  assert.equal(opens(), 1);
  assert.match(text(), /Allow popups/);
  button.click();
  emit('close');
  assert.equal(opens(), 2);
  assert.match(text(), /Sign-in closed/);
  assert.doesNotMatch(text(), /reported/);
});

test('partial completion, stale and foreign events, recovery and duplicate notifications', (t) => {
  const { button, emit, text } = setup(t);
  button.click();
  emit('start', row('a', 1), row('b', 1));
  emit('update', row('b', 3, 'failed'));
  emit('complete', row('b', 2), row('b', 4, 'active', 'other'), row('foreign', 5));
  assert.match(text(), /trouble/);
  assert.doesNotMatch(text(), /reported/);
  emit('complete', row('a', 4), row('a', 4));
  assert.match(text(), /1 of 2/);
  emit('update', row('b', 5));
  assert.doesNotMatch(text(), /trouble/);
  emit('complete', row('b', 6));
  emit('close');
  assert.match(text(), /2 of 2/);
  assert.doesNotMatch(text(), /opaque-order|private-label|placeholder/);
  assert.ok(button.disabled);
});

test('ejection stays terminal even if a subsequent event reports an order', (t) => {
  const { emit, text } = setup(t);
  emit('update', row('a', 1, 'ejected'));
  emit('complete', row('a', 2), row('b', 2));
  assert.match(text(), /1 of 2/);
  assert.match(text(), /could not continue/);
});

test('a shop error leaves siblings active, session error stops the flow without leaking details', (t) => {
  const { emit, text, button } = setup(t);
  emit('error', { ...row('a', 1), error: { message: src } });
  emit('complete', { context: row('b', 2).context, checkout: { status: 'completed' } });
  assert.doesNotMatch(text(), /reported|placeholder/);
  emit('error', { error: { message: src } });
  emit('complete', row('b', 3));
  assert.match(text(), /stopped/);
  assert.doesNotMatch(text(), /reported|placeholder/);
  assert.ok(button.disabled);
});

test('closing after one report preserves partial status and never reopens checkout', (t) => {
  const { button, emit, text, opens } = setup(t);
  button.click();
  emit('complete', row('a', 1));
  emit('close');
  emit('complete', row('b', 2));
  button.click();
  assert.equal(opens(), 1);
  assert.match(text(), /1 of 2/);
  assert.match(text(), /Window closed/);
});

test('mock contract to real element, separate buyer links on timeout, then unavailable', () => {
  const root = document.querySelector('main');
  const id = 'gid://shopify/Cart/offline?key=placeholder';
  const host = 'fixture.myshopify.com';
  const prepared = prepare([{ id, host, shopId: 'a', currency: 'USD' }]);
  const link = 'https://' + host + '/cart/c/offline?key=placeholder';
  const payload = {
    ucp: { version: 'draft', status: 'success' },
    carts: [{ id, continue_url: link }],
    continue_url: src,
  };
  const rpc = { jsonrpc: '2.0', id: 1, result: { structuredContent: payload } };
  const dispose = presentToBuyer(root, prepared, rpc);
  assert.equal(root.querySelector('shop-pay').src, src);
  assert.equal(root.querySelector('a'), null);
  dispose();
  delete payload.continue_url;
  payload.ucp.status = 'error';
  payload.messages = [{ type: 'error', code: 'checkout_timeout' }];
  const cleanup = presentToBuyer(root, prepared, rpc);
  assert.equal(root.querySelector('shop-pay'), null);
  assert.equal(root.querySelector('a').getAttribute('href'), link);
  assert.equal(root.querySelector('a').referrerPolicy, 'no-referrer');
  assert.doesNotMatch(root.textContent, /placeholder/);
  cleanup();
  rpc.result.isError = true;
  const end = presentToBuyer(root, prepared, rpc);
  assert.match(root.textContent, /unavailable/);
  assert.equal(root.querySelector('a'), null);
  end();
});
