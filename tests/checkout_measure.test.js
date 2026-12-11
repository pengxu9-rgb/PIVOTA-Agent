'use strict';

/* src/services/checkoutMeasure.js (live total P0, probe P). No browser and no store: a fake Playwright
 * drives the run, and the page figures are fixture text. Placeholder hosts only. */

const m = require('../src/services/checkoutMeasure');

const ADDRESS = { country: 'US', state: 'CA', postcode: '94000', city: 'Testville', address_1: '1 Secret Rd' };
const STORE = 'https://shop-w.example/checkout-link/?products=101:1';

const WOO_TEXT = [
  'Order summary', 'Test Serum', '$14.50',
  'Subtotal', '$14.50',
  'Shipping', 'Flat rate', '$6.25',
  'Taxes', '$0.00',
  'Total', '$20.75',
  'Payment options', 'Credit card', 'Place order',
].join('\n');

/** A fake browser. `script` says which requests the page sends on load and on each radio check. */
function fakePlaywright(script = {}) {
  const log = { routes: [], launched: 0, contextOptions: null, closed: false, checks: [], fills: [], selects: [], keys: [], clicks: [], sockets: [], popupsClosed: 0 };
  let handler = null;
  let wsHandler = null;
  const listeners = {};
  const fire = async (req) => {
    if (log.closed) throw new Error('Target page, context or browser has been closed');
    const outcome = await new Promise((resolve) => {
      handler({
        request: () => ({ url: () => req.url, method: () => req.method || 'GET', postData: () => req.postData || null }),
        abort: async () => resolve('abort'),
        continue: async () => resolve('continue'),
      });
    });
    log.routes.push({ ...req, outcome });
    if (log.closed) throw new Error('Target page, context or browser has been closed');
  };
  const radios = script.radios || {
    rates: [{ index: 0, label: 'Express $19.00', checked: true }, { index: 1, label: 'Flat rate $6.25', checked: false }],
    methods: [{ index: 2, label: 'PayPal', checked: true }, { index: 3, label: 'Credit card', checked: false }],
  };
  const locator = (selector, nthIndex = 0) => ({
    first() { return locator(selector, 0); },
    nth(i) { return locator(selector, i); },
    async count() { return (script.missingFields || []).some((f) => m.ADDRESS_FIELDS[f].includes(selector)) ? 0 : 1; },
    async isVisible() { return true; },
    async evaluate() {
      if (selector === 'input[type="radio"]') {
        const all = [...(radios.rates || []), ...(radios.methods || [])];
        const found = all.find((r) => r.index === nthIndex);
        return { kind: script.radioKind || 'INPUT:radio', label: (script.relabel && script.relabel[nthIndex]) || (found ? found.label : '') };
      }
      return /^select/.test(selector) ? 'SELECT' : 'INPUT';
    },
    async press() { log.keys.push(selector); },
    async click() { log.clicks.push(selector); },
    async evaluateAll(fn, kind) { return radios[kind] || []; },
    async selectOption(v) { log.selects.push({ selector, v }); },
    async fill(v) { log.fills.push({ selector, v }); },
    async check() {
      if (log.closed) throw new Error('closed');
      log.checks.push(nthIndex);
      for (const req of (script.onCheck && script.onCheck[nthIndex]) || []) await fire(req);
    },
  });
  const page = {
    on() {},
    async goto(url) {
      for (const req of [{ url }, ...(script.onLoad || [])]) await fire(req);
      if (wsHandler) { const ws = { close: jest.fn() }; log.sockets.push(ws); wsHandler(ws); }
      if (listeners.page) { const popup = { close: async () => { log.popupsClosed += 1; } }; listeners.page(popup); }
    },
    keyboard: { press: async () => { log.keys.push('keyboard'); }, type: async () => { log.keys.push('keyboard'); } },
    url: () => script.landed || 'https://shop-w.example/checkout/',
    frames: () => [{ url: () => 'https://shop-w.example/checkout/' }, { url: () => 'https://js.payments.example/frame' }, { url: () => 'about:blank' }],
    async evaluate(fn, kind) {
      if (log.closed) throw new Error('closed');
      if (kind === 'summary') return { text: script.text || WOO_TEXT, woo: script.woo || null };
      if (kind === 'controls') return { boxes: [{ label: 'Email me with news', checked: false }], groups: [{ label: 'Flat rate', count: 2 }], buttons: ['Place order', 'Back'], card_number_on_page: false, landed_country: 'US' };
      return null;
    },
    locator: (s) => locator(s),
  };
  const context = {
    async route(_p, h) { handler = h; },
    async routeWebSocket(_p, h) { wsHandler = h; },
    on(evt, fn) { listeners[evt] = fn; },
    async newPage() { return page; },
    async close() { log.closed = true; },
  };
  const playwright = { chromium: { async launch(opts) { log.launched += 1; log.launchOptions = opts; return { async newContext(o) { log.contextOptions = o; return context; }, async close() {} }; } } };
  return { playwright, log };
}

function measurer(script, extra = {}) {
  const { playwright, log } = fakePlaywright(script);
  const runner = m.createCheckoutMeasure({
    playwright,
    validateUrl: async () => ({ ok: true }),
    connectProxyFactory: () => ({ start: async () => ({ server: 'http://127.0.0.1:1' }), close: async () => {} }),
    sleep: async () => {},
    now: (() => { let t = 0; return () => (t += 500); })(),
    ...extra,
  });
  return { runner, log };
}

const RATE_POST = { url: 'https://shop-w.example/?wc-ajax=update_order_review', method: 'POST', postData: 'shipping_method=flat' };
const ALLOW = ['POST shop-w.example/ action=update_order_review'];

describe('a run', () => {
  test('a dry run reads the summary, picks the cheapest rate and the card method, and records keys', async () => {
    const { runner, log } = measurer({ onCheck: { 1: [RATE_POST] } });
    const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(r.code).toBeNull();
    expect(r.stage).toBe('done');
    expect(log.checks).toEqual([1, 3]);
    expect(r.rate_picked).toEqual({ value: '6.25', was_default: false });
    expect(r.card_method).toBe('selected');
    expect(r.readings.a.figures.total.value).toBe('20.75');
    expect(r.readings.a.sum_agrees).toBe(true);
    expect(r.readings.a.settled).toBe(true);
    expect(r.requests.keys).toEqual([{ key: ALLOW[0], count: 1 }]);
    expect(r.shape).toEqual({ frame_domains: ['payments.example'], card_number_on_page: false, submit_controls: 1 });
    expect(r.websockets_closed).toBe(1);
    expect(log.sockets[0].close).toHaveBeenCalled();
    expect(r.popups_closed).toBe(1);
    expect(log.popupsClosed).toBe(1);
    expect(log.contextOptions.acceptDownloads).toBe(false);
    expect(log.launchOptions.args).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(log.keys).toEqual([]);
    expect(log.clicks).toEqual([]);
    expect(r.controls.checkboxes).toEqual([{ kind: 'marketing', label_hash: m.labelHash('Email me with news'), checked: false }]);
    expect(r.landed_country).toBe('US');
    expect(log.contextOptions).toMatchObject({ serviceWorkers: 'block', userAgent: m.DECLARED_USER_AGENT });
    expect(log.launchOptions.args).toContain('--disable-quic');
    expect(log.closed).toBe(true);
  });

  test('the address and the page text never reach the result', async () => {
    const { runner } = measurer({ onCheck: { 1: [RATE_POST] } });
    const out = JSON.stringify(await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] }));
    for (const secret of ['Secret Rd', '94000', 'Testville', 'Test Serum', 'checkout-link', 'products=101']) expect(out).not.toContain(secret);
  });

  test('only location fields are filled, country first, contact never', async () => {
    const { runner, log } = measurer({});
    await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(log.selects[0]).toEqual({ selector: m.ADDRESS_FIELDS.country[0], v: { value: 'US' } });
    const values = [...log.fills.map((f) => f.v), ...log.selects.map((s) => s.v.value)];
    expect(values.sort()).toEqual(['1 Secret Rd', '94000', 'CA', 'Testville', 'US'].sort());
  });

  test('measure mode lets through only the allowlist; anything else closes the context', async () => {
    const ok = measurer({ onCheck: { 1: [RATE_POST] } });
    expect((await ok.runner.measure({ url: STORE, address: ADDRESS, mode: 'measure', allowlist: ALLOW })).code).toBeNull();

    const extra = { url: 'https://shop-w.example/wp-admin/admin-ajax.php', method: 'POST', postData: 'action=x' };
    const bad = measurer({ onCheck: { 1: [RATE_POST], 3: [extra] } });
    const r = await bad.runner.measure({ url: STORE, address: ADDRESS, mode: 'measure', allowlist: ALLOW });
    expect(r.code).toBe('blocked_request');
    expect(r.requests.blocked).toEqual({ key: 'POST shop-w.example/wp-admin/admin-ajax.php action=x', why: 'not_allowlisted' });
    expect(bad.log.routes.find((x) => x.url === extra.url).outcome).toBe('abort');
    expect(bad.log.closed).toBe(true);
  });

  test('the first refused request stops the run at once: no later step runs', async () => {
    const extra = { url: 'https://shop-w.example/wp-admin/admin-ajax.php', method: 'POST', postData: 'action=x' };
    const { runner, log } = measurer({ onCheck: { 1: [extra] } });
    const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'measure', allowlist: ALLOW });
    expect(r.code).toBe('blocked_request');
    expect(log.checks).toEqual([1]);
    expect(r.card_method).toBeUndefined();
  });

  test('a known submit call is refused even in a dry run', async () => {
    const submit = { url: 'https://shop-w.example/?wc-ajax=checkout', method: 'POST', postData: 'x=1' };
    const { runner, log } = measurer({ onCheck: { 3: [submit] } });
    const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(r.code).toBe('blocked_request');
    expect(r.requests.blocked.why).toBe('known_submit:action');
    expect(log.routes.find((x) => x.url === submit.url).outcome).toBe('abort');
  });

  test('a click on anything but a radio is refused', async () => {
    const { runner, log } = measurer({ radioKind: 'BUTTON:submit' });
    const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(r.code).toBe('click_refused');
    expect(log.checks).toEqual([]);
  });

  test('a landing on another host or a login page types nothing', async () => {
    for (const landed of ['https://shop.app/checkout', 'https://shop-w.example/account/login']) {
      const { runner, log } = measurer({ landed });
      const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
      expect(['landed_off_host', 'landed_on_login']).toContain(r.code);
      expect(log.fills).toEqual([]);
      expect(log.selects).toEqual([]);
    }
  });

  test('a link carrying anything but the product never opens a browser', async () => {
    const { runner, log } = measurer({});
    const r = await runner.measure({ url: 'https://shop-w.example/checkout-link/?products=101:1&billing_email=a@b.example', address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(r.code).toBe('invalid_target');
    expect(log.launched).toBe(0);
  });

  test('a radio whose label changed between pick and click is not clicked', async () => {
    const { runner, log } = measurer({ relabel: { 1: 'Pay on delivery' } });
    const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(r.code).toBe('radio_moved');
    expect(log.checks).toEqual([]);
  });

  test('a refused allowlist key returns a code and opens no browser', async () => {
    const { runner, log } = measurer({});
    const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'measure', allowlist: ['POST shop-w.example/checkout/'] });
    expect(r.code).toBe('allowlist_key_refused');
    expect(log.launched).toBe(0);
  });

  test('a missing address field stops before any rate is picked', async () => {
    const { runner, log } = measurer({ missingFields: ['state'] });
    const r = await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(r.code).toBe('address_form_unavailable');
    expect(r.address_missing).toEqual(['state']);
    expect(log.checks).toEqual([]);
  });

  test('a host that is not public never opens a browser', async () => {
    const { runner, log } = measurer({}, { validateUrl: async () => ({ ok: false }) });
    expect((await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] })).code).toBe('host_not_public');
    expect(log.launched).toBe(0);
    for (const url of ['http://shop-w.example/', 'https://u:p@shop-w.example/', 'nope']) {
      expect((await runner.measure({ url, address: ADDRESS, mode: 'dry_run', allowlist: [] })).code).toBe('invalid_url');
    }
    expect(log.launched).toBe(0);
  });

  test('a request to a host that is not public is aborted', async () => {
    const { runner, log } = measurer({ onLoad: [{ url: 'https://10.0.0.1/x' }] }, { validateUrl: async (u) => ({ ok: !u.includes('10.0.0.1') }) });
    await runner.measure({ url: STORE, address: ADDRESS, mode: 'dry_run', allowlist: [] });
    expect(log.routes.find((x) => x.url.includes('10.0.0.1')).outcome).toBe('abort');
  });
});

test('the browser declares the backend crawler identity, PivotaAgent', () => {
  expect(m.DECLARED_USER_AGENT).toBe('Mozilla/5.0 (compatible; PivotaAgent/1.0; +https://pivota.cc)');
});

describe('the request gate', () => {
  test('measure mode needs an allowlist of loadable keys; modes are fixed', () => {
    expect(() => m.createRequestGate({ mode: 'measure', allowlist: [] })).toThrow('allowlist_empty');
    expect(() => m.createRequestGate({ mode: 'live' })).toThrow('mode_invalid');
    expect(() => m.createRequestGate({ mode: 'measure', allowlist: ['POST a.example/checkout'] })).toThrow('allowlist_key_refused');
  });

  test('after the first block nothing goes out, a GET included, and onBlock runs once', () => {
    const onBlock = jest.fn();
    const gate = m.createRequestGate({ mode: 'measure', allowlist: ['POST a.example/x'], onBlock });
    expect(gate.decide({ method: 'GET', url: 'https://a.example/' })).toBe('continue');
    expect(gate.decide({ method: 'POST', url: 'https://a.example/x' })).toBe('continue');
    expect(gate.decide({ method: 'PUT', url: 'https://a.example/x' })).toBe('abort');
    expect(gate.decide({ method: 'GET', url: 'https://a.example/' })).toBe('abort');
    expect(gate.decide({ method: 'POST', url: 'https://a.example/y' })).toBe('abort');
    expect(onBlock).toHaveBeenCalledTimes(1);
  });

  test('a submit is refused in measure mode before the allowlist is consulted', () => {
    // The key names no submit word, but the body is an anonymous GraphQL mutation: the submit rule runs first.
    const gate = m.createRequestGate({ mode: 'measure', allowlist: ['POST a.example/api op=Proposal'] });
    const out = gate.decide({ method: 'POST', url: 'https://a.example/api?operationName=Proposal', postData: JSON.stringify({ operationName: 'Proposal', query: 'mutation { placeOrder }' }) });
    expect(out).toBe('abort');
    expect(gate.blocked.why).toBe('known_submit:anonymous_mutation');
  });

  const GQL = (doc, op) => JSON.stringify(op ? { operationName: op, query: doc } : { query: doc });
  test.each([
    ['POST', 'https://s.example/wp-json/wc/store/v1/checkout', null],
    ['PUT', 'https://s.example/wp-json/wc/store/checkout/', null],
    ['POST', 'https://s.example/checkout/', 'billing_email=x'],
    ['POST', 'https://s.example/?wc-ajax=checkout', null],
    ['POST', 'https://s.example/?wc-ajax=ppc-create-order', '{}'],
    ['POST', 'https://s.example/?wc-ajax=wc_stripe_create_order', 'a=1'],
    ['POST', 'https://s.example/wp-admin/admin-ajax.php', 'action=place_order'],
    ['POST', 'https://s.example/wp-admin/admin-ajax.php', 'nonce=1'],
    ['POST', 'https://s.example/rest/default/V1/guest-carts/abc/payment-information', '{}'],
    ['POST', 'https://s.example/checkout/onepage/saveOrder', 'a=1'],
    ['POST', 'https://api.pay.example/v2/checkout/orders/5O190127TN364715T/capture', '{}'],
    ['POST', 'https://api.pay.example/v2/checkout/orders/5O190127TN364715T/authorize', '{}'],
    ['POST', 'https://s.example/api/orders.json', '{}'],
    ['POST', 'https://s.example/1234567/checkouts/0123456789abcdef0123456789abcdef', 'a=1'],
    ['POST', 'https://s.example/checkouts/abc/processing', null],
    ['POST', 'https://pay.example/v1/payment_intents/pi_1/confirm', null],
    ['POST', 'https://s.example/checkouts/unstable/graphql?operationName=SubmitForCompletion', null],
    ['POST', 'https://s.example/graphql?operationName=SUBMIT_FOR_COMPLETION', '{}'],
    ['POST', 'https://s.example/graphql', GQL('mutation PlaceOrder { x }', 'PlaceOrder')],
    ['POST', 'https://s.example/graphql', GQL('mutation createorder { x }')],
    ['POST', 'https://s.example/graphql', GQL('mutation { x }')],
    ['POST', 'https://s.example/graphql', GQL('query { x }')],
    ['POST', 'https://s.example/graphql', 'query=mutation+CREATEORDER+%7Bx%7D'],
    ['POST', 'https://s.example/graphql', '{not json'],
    ['POST', 'https://s.example/graphql', JSON.stringify([{ operationName: 'Proposal' }, { operationName: 'CompletePayment' }])],
    ['POST', 'https://s.example/graphql?operationName=Proposal', JSON.stringify({ operationName: 'Proposal', pad: 'x'.repeat(1024 * 1024) })],
    ['POST', 'https://s.example/graphql?operationName=bad%20op', null],
    ['POST', 'https://s.example/api', JSON.stringify({ action: 'placeOrder' })],
    ['POST', 'https://s.example/' + 'seg/'.repeat(60) + 'checkout', null],
    ['POST', 'https://s.example/wp-json/wc/store/v1/batch', JSON.stringify({ requests: [{ method: 'POST', path: '/wc/store/v1/checkout' }] })],
    ['POST', 'https://s.example/wp-json/wc/store/v1/checkout/123', '{}'],
    ['POST', 'https://s.example/api/cart', JSON.stringify({ action: 'placeOrder', pad: 'x'.repeat(1024 * 1024) })],
    ['POST', 'https://s.example/api/cart', '{"action":"placeOrder"'],
    ['POST', 'https://s.example/' + 'seg/'.repeat(60) + 'x', null],
  ])('%s %s is a submit, refused in a dry run', (method, url, postData) => {
    const gate = m.createRequestGate({ mode: 'dry_run' });
    expect(gate.decide({ method, url, postData })).toBe('abort');
    expect(gate.blocked.why).toMatch(/^known_submit:/);
  });

  test.each([
    ['https://s.example/checkouts/unstable/graphql?operationName=Proposal', JSON.stringify({ operationName: 'Proposal', query: 'query Proposal { a }' })],
    ['https://s.example/checkouts/unstable/graphql?operationName=AddressAutocompleteSuggestions', '{}'],
    ['https://s.example/?wc-ajax=update_order_review', 'shipping_method=x'],
    ['https://s.example/wp-json/wc/store/v1/cart/update-customer', JSON.stringify({ shipping_address: {} })],
    ['https://s.example/wp-json/wc/store/v1/batch', JSON.stringify({ requests: [{ method: 'POST', path: '/wc/store/v1/cart/select-shipping-rate' }] })],
    ['https://metrics.example/v1/produce', JSON.stringify({ schema_id: 'x' })],
  ])('%s is not a submit', (url, postData) => {
    expect(m.createRequestGate({ mode: 'dry_run' }).decide({ method: 'POST', url, postData })).toBe('continue');
  });
});

describe('request keys and the allowlist', () => {
  test('tokens and ids are masked, query and body values dropped, names kept', () => {
    const a = m.requestKey({ method: 'post', url: 'https://S.example/checkouts/cn/Z2NwLXVzOjAxSjk3QUJD/x?key=secret&operationName=Proposal' });
    const b = m.requestKey({ method: 'POST', url: 'https://s.example/checkouts/cn/Z2NwLXVzOjAxSjk4WFla/x?key=other&operationName=Proposal' });
    expect(a.key).toBe('POST s.example/checkouts/cn/*/x op=Proposal');
    expect(b.key).toBe(a.key);
    expect(a.key).not.toContain('secret');
    const batch = m.requestKey({ method: 'POST', url: 'https://s.example/wp-json/wc/store/v1/batch?_locale=user', postData: JSON.stringify({ requests: [{ method: 'POST', path: '/wc/store/v1/cart/select-shipping-rate?x=1' }] }) });
    expect(batch.key).toBe('POST s.example/wp-json/wc/store/v1/batch batch=POST:/wc/store/v1/cart/select-shipping-rate');
    expect(m.requestKey({ method: 'POST', url: 'https://s.example/?wc-ajax=update_order_review&x=1' }).key).toBe('POST s.example/ action=update_order_review');
    expect(m.requestKey({ method: 'POST', url: 'https://s.example/wp-admin/admin-ajax.php', postData: 'action=woo_refresh&nonce=1' }).key).toBe('POST s.example/wp-admin/admin-ajax.php action=woo_refresh');
    expect(m.normalizePath('/orders/123456/items/7')).toBe('/orders/*/items/7');
  });

  test('two admin-ajax actions are two keys: one in the dry run does not let another through', () => {
    const gate = m.createRequestGate({ mode: 'measure', allowlist: ['POST s.example/wp-admin/admin-ajax.php action=woo_refresh'] });
    expect(gate.decide({ method: 'POST', url: 'https://s.example/wp-admin/admin-ajax.php', postData: 'action=woo_refresh' })).toBe('continue');
    expect(gate.decide({ method: 'POST', url: 'https://s.example/wp-admin/admin-ajax.php', postData: 'action=other_thing' })).toBe('abort');
  });

  test.each([
    ['POST s.example/checkouts/unstable/graphql', 'anonymous_graphql'],
    ['POST s.example/wp-admin/admin-ajax.php', 'anonymous_ajax_action'],
    ['POST s.example/x op=unreadable', 'unreadable_name'],
    ['POST s.example/checkout/', 'path'],
    ['POST s.example/ action=checkout', 'action'],
    ['POST s.example/graphql op=SubmitForCompletion', 'operation'],
    ['POST s.example/wp-json/wc/store/v1/batch batch=POST:/wc/store/v1/checkout', 'batch_path'],
    ['GET s.example/x', 'malformed'],
    ['POST s.example', 'malformed'],
    ['anything', 'malformed'],
  ])('allowlist key %s is refused (%s)', (key, why) => {
    expect(m.allowlistKeyRefusal(key)).toBe(why);
  });

  test('keys recorded from safe calls load', () => {
    for (const k of ['POST s.example/ action=update_order_review', 'POST s.example/checkouts/unstable/graphql op=Proposal', 'POST s.example/wp-json/wc/store/v1/batch batch=POST:/wc/store/v1/cart/select-shipping-rate']) {
      expect(m.allowlistKeyRefusal(k)).toBeNull();
    }
  });

  test('operation words ignore case and split camel case and underscores', () => {
    for (const op of ['SubmitForCompletion', 'PlaceOrder', 'PayNow', 'ConfirmPayment', 'place_order', 'CheckoutComplete', 'CREATEORDER', 'createOrder', 'saveOrder']) expect(m.isSubmitOperation(op)).toBe(true);
    for (const op of ['Proposal', 'AddressAutocompleteSuggestions', 'Negotiate', 'ShippingRates', 'update_order_review']) expect(m.isSubmitOperation(op)).toBe(false);
  });
});

describe('the target link', () => {
  test.each([
    ['https://s.example/cart/123456:1', null],
    ['https://s.example/cart/123456:2,654321:1', null],
    ['https://s.example/checkout-link/?products=101:1', null],
    ['https://s.example/cart/123456:1?checkout[email]=a@b.example', 'query_not_allowed'],
    ['https://s.example/cart/123456:1?payment=shop_pay', 'query_not_allowed'],
    ['https://s.example/checkout-link/?products=101:1&coupon=x', 'query_not_allowed'],
    ['https://s.example/checkout-link/?products=101:1&shipping_address[city]=x', 'query_not_allowed'],
    ['https://s.example/checkout-link/?products=abc', 'products_malformed'],
    ['https://s.example/checkout', 'path_not_a_product_link'],
  ])('%s → %s', (url, why) => {
    expect(m.targetRefusal(new URL(url))).toBe(why);
  });

  test('the landed page must be the same store', () => {
    expect(m.sameStore('www.s.example', 's.example')).toBe(true);
    expect(m.sameStore('shop.app', 's.example')).toBe(false);
    expect(m.sameStore('s.example.evil.example', 's.example')).toBe(false);
    expect(m.sameStore('evils.example', 's.example')).toBe(false);
    expect(m.sameStore('www.evils.example', 's.example')).toBe(false);
  });
});

describe('reading figures', () => {
  test('a one-page checkout with the currency code on the total', () => {
    const text = 'Subtotal\n$14.50\nShipping\nEconomy\n$6.25\nEstimated taxes\n$0.00\nTotal\nUSD $20.75';
    const { figures, pending } = m.parseSummaryText(text);
    expect(figures.total).toEqual({ value: '20.75', code: 'USD', symbol: '$', negative: false });
    expect(figures.shipping.value).toBe('6.25');
    expect(m.sumAgrees(figures)).toBe(true);
    expect(pending).toBe(false);
  });

  test('a classic table with tabs, a free rate and a discount', () => {
    const text = 'Product\tSubtotal\nSerum × 2\t$23.98\nSubtotal\t$23.98\nCoupon: save10\t-$2.40\nShipping\tFree shipping\nTax\t$1.73\nTotal\t$23.31';
    const { figures } = m.parseSummaryText(text);
    expect(figures.subtotal.value).toBe('23.98');
    expect(figures.discount).toMatchObject({ value: '2.40', negative: true });
    expect(figures.shipping.value).toBe('0');
    expect(m.sumAgrees(figures)).toBe(true);
  });

  test('label and amount on one line, thousands, yen', () => {
    const { figures } = m.parseSummaryText('Subtotal: $1,234.50\nTotal $1,234.50\n');
    expect(figures.subtotal.value).toBe('1234.50');
    expect(figures.total.value).toBe('1234.50');
    expect(m.parseMoney('¥1,500')).toEqual({ value: '1500', code: null, symbol: '¥', negative: false });
    expect(m.parseMoney('12.99 USD').code).toBe('USD');
    expect(m.parseMoney('about $5')).toBeNull();
  });

  test('shipping not yet calculated is pending, not zero', () => {
    const { figures, pending } = m.parseSummaryText('Subtotal\n$14.50\nShipping\nCalculated at next step\nTotal\n$14.50');
    expect(figures.shipping).toBeUndefined();
    expect(pending).toBe(true);
  });

  test('a second summary that disagrees is counted; the first wins', () => {
    const r = m.parseSummaryText('Total\n$20.75\nTotal\n$25.00');
    expect(r.figures.total.value).toBe('20.75');
    expect(r.disagreements).toBe(1);
  });

  test('sum check needs total and subtotal and is false when the parts do not add up', () => {
    expect(m.sumAgrees({ total: { value: '1' } })).toBeNull();
    expect(m.sumAgrees({ subtotal: { value: '10.00' }, shipping: { value: '1.00' }, total: { value: '11.01' } })).toBe(false);
    expect(m.sumAgrees({ subtotal: { value: '10' }, fees: { value: '0.5' }, total: { value: '10.50' } })).toBe(true);
  });

  test('the Woo store reader keeps only digit strings and the currency', () => {
    expect(m.readWooStore({ total_price: '2075', total_shipping: null, currency_code: 'USD', currency_minor_unit: 2, extra: 'x' }))
      .toMatchObject({ total_price: '2075', total_shipping: null, currency_code: 'USD', currency_minor_unit: 2 });
    expect(m.readWooStore({ total_price: '20.75', currency_code: 'usd', currency_minor_unit: 9 })).toMatchObject({ total_price: null, currency_code: null, currency_minor_unit: null });
    expect(m.readWooStore(null)).toBeNull();
  });
});

describe('choices', () => {
  test('the cheapest rate counts Free and skips unreadable labels', () => {
    expect(m.pickCheapestRate([{ index: 0, label: 'Express $19.00' }, { index: 1, label: 'Free shipping' }, { index: 2, label: 'Pickup' }])).toEqual({ index: 1, checked: false, value: '0', label: 'Free shipping' });
    expect(m.pickCheapestRate([{ index: 0, label: 'A $5.00', checked: true }, { index: 1, label: 'B $5.00' }])).toEqual({ index: 0, checked: true, value: '5.00', label: 'A $5.00' });
    expect(m.pickCheapestRate([{ index: 0, label: 'Standard' }])).toBeNull();
  });

  test('the card method is a card, never a wallet or pay-later', () => {
    expect(m.pickCardMethod([{ index: 0, label: 'PayPal' }, { index: 1, label: 'Shop Pay' }, { index: 2, label: 'Credit / debit card' }])).toEqual({ index: 2, checked: false, label: 'Credit / debit card' });
    expect(m.pickCardMethod([{ index: 0, label: 'Klarna: pay over time with a card' }])).toBeNull();
    for (const label of ['Gift card', 'Store credit', 'Use your card balance', 'Rewards card points']) expect(m.pickCardMethod([{ index: 0, label }])).toBeNull();
  });

  test('control kinds and hashes', () => {
    expect(m.controlKind('Add shipping protection')).toBe('protection');
    expect(m.controlKind('Email me with news and offers')).toBe('marketing');
    expect(m.controlKind('Something')).toBe('other');
    expect(m.labelHash(' Email  ME ')).toBe(m.labelHash('email me'));
    expect(m.labelHash('x')).toHaveLength(12);
  });

  test('submit-looking labels are detected (never clicked)', () => {
    for (const t of ['Place order', 'Pay now', 'Complete order', 'Buy now', '결제하기']) expect(m.SUBMIT_LABEL.test(t)).toBe(true);
    for (const t of ['Back to cart', 'Apply', 'Continue to shipping']) expect(m.SUBMIT_LABEL.test(t)).toBe(false);
  });
});

describe('the address filler', () => {
  test('no selector can reach a contact, name or payment field', () => {
    const all = Object.values(m.ADDRESS_FIELDS).flat().join(' ');
    expect(all).not.toMatch(/email|phone|tel\b|first|last|given|family|cc-|card|cvc|cvv|name="name"/i);
    expect(Object.keys(m.ADDRESS_FIELDS).sort()).toEqual(['address_1', 'city', 'country', 'postcode', 'state']);
  });

  test('checkRadio checks the picked radio and refuses anything else', async () => {
    const radio = { evaluate: async () => ({ kind: 'INPUT:radio', label: 'Flat rate $6.25' }), check: jest.fn(async () => {}) };
    await m.checkRadio(radio, 'Flat rate $6.25');
    expect(radio.check).toHaveBeenCalled();
    for (const kind of ['BUTTON:submit', 'INPUT:submit', 'INPUT:checkbox', 'A:']) {
      const other = { evaluate: async () => ({ kind, label: 'Flat rate $6.25' }), check: jest.fn() };
      await expect(m.checkRadio(other, 'Flat rate $6.25')).rejects.toThrow('click_refused');
      expect(other.check).not.toHaveBeenCalled();
    }
    const moved = { evaluate: async () => ({ kind: 'INPUT:radio', label: 'Pay on delivery' }), check: jest.fn() };
    await expect(m.checkRadio(moved, 'Flat rate $6.25')).rejects.toThrow('radio_moved');
    await expect(m.checkRadio(moved)).rejects.toThrow('radio_moved');
    expect(moved.check).not.toHaveBeenCalled();
  });

  test('the module never presses a key, types, clicks by selector, reloads or goes back', () => {
    const src = require('node:fs').readFileSync(require.resolve('../src/services/checkoutMeasure'), 'utf8');
    for (const forbidden of ['.press(', 'keyboard', '.click(', '.type(', '.reload(', '.goBack(', '.goForward(', '.dispatchEvent(', '.tap(', '.submit(']) {
      expect(src.includes(forbidden)).toBe(false);
    }
  });
});

describe('settle', () => {
  const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };

  test('two identical readings with nothing in flight', async () => {
    const c = clock();
    const r = await m.settle({ read: async () => ({ figures: { total: { value: '1' } }, pending: false }), inFlight: () => 0, ...c });
    expect(r.settled).toBe(true);
    expect(r.ms).toBe(2000);
  });

  test('never settles while a request is in flight or the text is pending; stops at the limit', async () => {
    const c = clock();
    const busy = await m.settle({ read: async () => ({ figures: {}, pending: false }), inFlight: () => 1, ...c });
    expect(busy).toMatchObject({ settled: false, reading: null });
    expect(busy.ms).toBeGreaterThanOrEqual(20000);
    const c2 = clock();
    const pend = await m.settle({ read: async () => ({ figures: {}, pending: true }), inFlight: () => 0, ...c2 });
    expect(pend.settled).toBe(false);
  });

  test('a changing reading waits for two equal ones', async () => {
    const c = clock();
    const values = ['1', '2', '3', '3'];
    let i = 0;
    const r = await m.settle({ read: async () => ({ figures: { total: { value: values[Math.min(i++, 3)] } }, pending: false }), inFlight: () => 0, ...c });
    expect(r.settled).toBe(true);
    expect(r.reading.figures.total.value).toBe('3');
  });
});
