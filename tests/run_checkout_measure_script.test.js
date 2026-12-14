'use strict';

/* scripts/run_checkout_measure.js: inputs, gate, plan, output. The measurer is faked: no browser. */

const { main } = require('../scripts/run_checkout_measure');

const TARGETS = JSON.stringify([{ label: 'S1', url: 'https://shop-s.example/cart/1:1' }, { label: 'W1', url: 'https://shop-w.example/checkout-link/?products=1:1' }]);
const ADDRESS = JSON.stringify({ country: 'US', state: 'CA', postcode: '94000', city: 'Testville', address_1: '1 Secret Rd' });

function harness(env = {}, result = { code: null, stage: 'done' }) {
  const out = []; const err = []; const calls = [];
  const measurer = { measure: jest.fn(async (args) => { calls.push(args); return result; }) };
  const run = (argv = []) => main({ argv, env: { CHECKOUT_MEASURE_TARGETS: TARGETS, CHECKOUT_MEASURE_ADDRESS: ADDRESS, CHECKOUT_MEASURE_MODE: 'dry_run', ...env }, out: (l) => out.push(l), err: (l) => err.push(l), measurer, sleep: async () => {} });
  return { run, out, err, calls };
}

test('--plan opens no browser and needs no gate', async () => {
  const h = harness();
  expect(await h.run(['--plan'])).toBe(0);
  expect(h.calls).toEqual([]);
  expect(h.out[0]).toMatch(/^CHECKOUT_MEASURE_PLAN /);
  expect(JSON.parse(h.out[0].slice(22)).targets).toEqual([{ label: 'S1', host: 'shop-s.example' }, { label: 'W1', host: 'shop-w.example' }]);
});

test('--plan runs nothing even with the gate on', async () => {
  const h = harness({ CHECKOUT_MEASURE_ENABLED: '1' });
  expect(await h.run(['--plan'])).toBe(0);
  expect(h.calls).toEqual([]);
  expect(h.out).toHaveLength(1);
});

test('the gate off runs nothing', async () => {
  const h = harness();
  expect(await h.run()).toBe(0);
  expect(h.calls).toEqual([]);
  expect(h.out).toContain('CHECKOUT_MEASURE_DISABLED');
});

test('a run measures each target once, in order, and never prints the address or the link path', async () => {
  const h = harness({ CHECKOUT_MEASURE_ENABLED: 'true' });
  expect(await h.run()).toBe(0);
  expect(h.calls.map((c) => c.url)).toEqual(['https://shop-s.example/cart/1:1', 'https://shop-w.example/checkout-link/?products=1:1']);
  expect(h.calls[0].mode).toBe('dry_run');
  expect(h.out.at(-1)).toBe('CHECKOUT_MEASURE_DONE {"targets":2,"finished":2,"blocked":0}');
  const all = [...h.out, ...h.err].join('\n');
  for (const secret of ['Secret Rd', '94000', 'Testville', '/cart/1:1', 'products=']) expect(all).not.toContain(secret);
});

test('measure mode hands each target its own allowlist', async () => {
  const allow = JSON.stringify({ S1: ['POST a.example/b'], W1: ['POST c.example/d', 'POST e.example/f action=refresh'] });
  const h = harness({ CHECKOUT_MEASURE_ENABLED: '1', CHECKOUT_MEASURE_MODE: 'measure', CHECKOUT_MEASURE_ALLOWLIST: allow });
  expect(await h.run()).toBe(0);
  expect(h.calls.map((c) => c.allowlist)).toEqual([['POST a.example/b'], ['POST c.example/d', 'POST e.example/f action=refresh']]);
});

test('blocked runs are counted', async () => {
  const h = harness({ CHECKOUT_MEASURE_ENABLED: '1' }, { code: 'blocked_request' });
  await h.run();
  expect(h.out.at(-1)).toBe('CHECKOUT_MEASURE_DONE {"targets":2,"finished":0,"blocked":2}');
});

test.each([
  [{ CHECKOUT_MEASURE_TARGETS: '[]' }],
  [{ CHECKOUT_MEASURE_TARGETS: JSON.stringify([{ label: 'A', url: 'https://a.example/' }, { label: 'A', url: 'https://b.example/' }]) }],
  [{ CHECKOUT_MEASURE_TARGETS: JSON.stringify(Array.from({ length: 5 }, (_, i) => ({ label: `L${i}`, url: 'https://a.example/' }))) }],
  [{ CHECKOUT_MEASURE_TARGETS: JSON.stringify([{ label: 'A', url: 'http://a.example/' }]) }],
  [{ CHECKOUT_MEASURE_TARGETS: JSON.stringify([{ label: 'A', url: 'https://a.example/', x: 1 }]) }],
  [{ CHECKOUT_MEASURE_TARGETS: JSON.stringify([{ label: 'a store', url: 'https://a.example/' }]) }],
  [{ CHECKOUT_MEASURE_ADDRESS: JSON.stringify({ country: 'US', state: 'CA', postcode: '1', city: 'c', email: 'a@b.example' }) }],
  [{ CHECKOUT_MEASURE_ADDRESS: JSON.stringify({ country: 'us', state: 'CA', postcode: '1', city: 'c' }) }],
  [{ CHECKOUT_MEASURE_ADDRESS: JSON.stringify({ country: 'US', state: 'CA', city: 'c' }) }],
  [{ CHECKOUT_MEASURE_MODE: 'live' }],
  [{ CHECKOUT_MEASURE_MODE: 'measure' }],
  [{ CHECKOUT_MEASURE_MODE: 'measure', CHECKOUT_MEASURE_ALLOWLIST: JSON.stringify({ S1: ['POST a/b'] }) }],
  [{ CHECKOUT_MEASURE_MODE: 'measure', CHECKOUT_MEASURE_ALLOWLIST: JSON.stringify({ S1: ['x'], W1: [] }) }],
  [{ CHECKOUT_MEASURE_TARGETS: JSON.stringify([{ label: 'A', url: 'https://a.example/cart/1:1?checkout[email]=x@y.example' }]) }],
  [{ CHECKOUT_MEASURE_TARGETS: JSON.stringify([{ label: 'A', url: 'https://a.example/checkout' }]) }],
  [{ CHECKOUT_MEASURE_MODE: 'measure', CHECKOUT_MEASURE_ALLOWLIST: JSON.stringify({ S1: ['POST a.example/x'], W1: ['POST b.example/checkout/'] }) }],
  [{ CHECKOUT_MEASURE_MODE: 'measure', CHECKOUT_MEASURE_ALLOWLIST: JSON.stringify({ S1: ['POST a.example/x'], W1: ['POST b.example/graphql'] }) }],
])('bad input exits 2 before any browser: %j', async (env) => {
  const h = harness({ CHECKOUT_MEASURE_ENABLED: '1', ...env });
  expect(await h.run()).toBe(2);
  expect(h.calls).toEqual([]);
  expect(h.err[0]).toMatch(/^CHECKOUT_MEASURE_INPUT_ERROR /);
});
