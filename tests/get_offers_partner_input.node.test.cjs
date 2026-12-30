'use strict';

// P5: get_offers names a product by gtin / product_url / product (GET_OFFERS_PARTNER_INPUT, default off, read per
// call). See src/agentSignals/getOffersPartnerInput.js. What these tests hold:
//   - the same GTIN and URL rules as the backend (pivota-backend services/offers_partner_input.py: the tables
//     below are its tables, accept/refuse);
//   - off: not declared, not picked, not forwarded; every fetch and answer byte-identical;
//   - on: forwarded only when no product_id / product_group_id; a bad value refused by name before any fetch;
//     the tool's schema and description say what each field means and that only an exact match is answered;
//   - the backend's subject_resolution reaches metadata (fixed vocabularies only); its partner_anchor stays on an
//     internal field and no agent-visible answer carries it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const pi = require('../src/agentSignals/getOffersPartnerInput');
const { makeGetOffers, mapOffersResolveResponse } = require('../src/agentSignals/intelligenceReads');

const SIG_A = `sig_${'a'.repeat(32)}`;
const EAN13 = '4006381333931';
const URL = 'https://shop.invalid/products/serum';

function sampleOffer(over = {}) {
  return {
    offer_id: 'of_1',
    merchant_id: 'merch_one',
    merchant_name: 'Shop One',
    price: 12,
    currency: 'USD',
    availability: 'in_stock',
    ...over,
  };
}

function recorder(res = { offers: [sampleOffer()], product_group_id: null }) {
  const calls = [];
  return {
    calls,
    fetchOffers: async (args) => {
      calls.push(args);
      return typeof res === 'function' ? res(args) : res;
    },
  };
}

// ── the rules (the backend's tables) ────────────────────────────────────────────────────────────

const GTIN_TABLE = [
  [EAN13, `0${EAN13}`],
  ['73513537', '00000073513537'],
  ['036000291452', '00036000291452'],
  ['10036000291459', '10036000291459'],
  [`  ${EAN13}\t`, `0${EAN13}`],
  ['4006381333932', null],
  ['73513538', null],
  ['036000291453', null],
  ['10036000291458', null],
  ['12345678905', null],
  ['123456789012343', null],
  ['1234567', null],
  ['00000000', null],
  ['4006-381333931', null],
  ['4006381 333931', null],
  ['40063813339a1', null],
  ['400638133393１', null],
  ['４００６３８１３３３９３１', null],
  ['٤٠٠٦٣٨١٣٣٣٩٣١', null],
  [4006381333931, null],
  [null, null],
  ['', null],
];

test('gtin: ASCII digits, 8/12/13/14, GS1 check digit, zero-padded to 14 (the backend table)', () => {
  for (const [raw, expected] of GTIN_TABLE) {
    assert.equal(pi.gtin14OrNull(raw), expected, `gtin ${JSON.stringify(raw)}`);
  }
});

const URL_TABLE = [
  [URL, true],
  ['HTTPS://WWW.Shop.INVALID/products/Serum', true],
  [`${URL}/`, true],
  [`${URL}#reviews`, true],
  [`${URL}?utm_source=x&variant=42`, true],
  ['http://shop.invalid:80/p', true],
  ['https://shop.invalid:8443/p', true],
  ['https://shop.invalid:/p', true],
  ['https://shop.invalid:065535/p', true],
  ['https://shop..invalid/p', false],
  ['https://shop.invalid./p', false],
  ['https://-shop.invalid/p', false],
  ['https://www.shop.invalid/', true],
  ['ftp://shop.invalid/p', false],
  ['javascript:alert(1)', false],
  ['shop.invalid/p', false],
  ['https:shop.invalid/p', false],
  ['https://user:pw@shop.invalid/p', false],
  ['https://127.0.0.1/p', false],
  ['https://[::1]/p', false],
  ['https://localhost/p', false],
  ['https://shop.invalid:99999/p', false],
  ['https://shop.invalid:8a/p', false],
  ['https://shop.invalid/a b', false],
  ['https://shop.invalid/a\u0000b', false],
  ['https://shop.invalid/a​b', false],
  ['https://shöp.invalid/p', false],
  [`https://shop.invalid/${'a'.repeat(2100)}`, false],
  [123, false],
  [null, false],
];

test('product_url: what the backend can read (the backend table, accept/refuse); 2048 is the limit', () => {
  for (const [raw, ok] of URL_TABLE) {
    assert.equal(pi.productUrlAcceptable(raw), ok, `url ${JSON.stringify(raw)}`);
  }
  const base = 'https://shop.invalid/';
  assert.equal(pi.productUrlAcceptable(base + 'a'.repeat(2048 - base.length)), true);
  assert.equal(pi.productUrlAcceptable(base + 'a'.repeat(2049 - base.length)), false);
});

test('product: three strings of at most 300 characters; anything else is product_invalid', () => {
  assert.deepEqual(pi.readPartnerInput({ product: { brand: ' B ', title: 'T', variant_title: '' } }), {
    forward: { partner_product: { brand: 'B', title: 'T' } },
  });
  for (const product of [{ title: 5 }, { brand: 'b'.repeat(301) }, { variant_title: ['x'] }, 'a serum', ['x']]) {
    assert.deepEqual(pi.readPartnerInput({ product }), { refused: 'product_invalid' }, JSON.stringify(product));
  }
  assert.deepEqual(pi.readPartnerInput({ product: { title: 'b'.repeat(300) } }).forward.partner_product, { title: 'b'.repeat(300) });
  // An unknown member is not forwarded (the schema refuses it at the door).
  assert.deepEqual(pi.readPartnerInput({ product: { title: 'T', sku: 'x' } }), { forward: { partner_product: { title: 'T' } } });
});

test('the first malformed input is the one named; blank values name nothing', () => {
  assert.deepEqual(pi.readPartnerInput({ gtin: 'x', product_url: 'ftp://x', product: 5 }), { refused: 'gtin_invalid' });
  assert.deepEqual(pi.readPartnerInput({ gtin: EAN13, product_url: 'ftp://x' }), { refused: 'product_url_invalid' });
  assert.deepEqual(pi.readPartnerInput({ gtin: ' ', product_url: '', product: null }), { forward: {} });
  assert.deepEqual(pi.readPartnerInput({ gtin: ` ${EAN13} `, product_url: ` ${URL} ` }), { forward: { gtin: EAN13, product_url: URL } });
});

test('the switch: `on` only, read per call', () => {
  for (const [v, on] of [['on', true], [' ON ', true], ['off', false], ['1', false], ['true', false], ['', false], [undefined, false]]) {
    assert.equal(pi.getOffersPartnerInputEnabled({ GET_OFFERS_PARTNER_INPUT: v }), on, String(v));
  }
});

test('no fetch: the module reads no URL and loads no HTTP client', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agentSignals', 'getOffersPartnerInput.js'), 'utf8');
  const code = src.replace(/^\s*\/\/.*$/gm, '');
  for (const name of ['fetch(', 'require(', 'import(', 'XMLHttpRequest', 'node:http', 'axios', 'undici']) {
    assert.equal(code.includes(name), false, name);
  }
});

test('no fetch: an on call with every partner input reaches no HTTP client (fetch, http, https)', async () => {
  const http = require('node:http');
  const https = require('node:https');
  const seen = [];
  const saved = { fetch: globalThis.fetch, httpRequest: http.request, httpGet: http.get, httpsRequest: https.request, httpsGet: https.get };
  const refuse = (name) => (...args) => {
    seen.push(name);
    throw new Error(`${name} called: ${String(args[0]).slice(0, 60)}`);
  };
  globalThis.fetch = refuse('fetch');
  http.request = refuse('http.request');
  http.get = refuse('http.get');
  https.request = refuse('https.request');
  https.get = refuse('https.get');
  try {
    const r = recorder({ offers: [], subject_resolution: { by: 'gtin', status: 'unresolved' }, partner_anchor: { gtin: EAN13 } });
    await makeGetOffers({ partnerInputEnabled: () => true, fetchOffers: r.fetchOffers })({ payload: { gtin: EAN13, product_url: URL, product: { title: 'Serum' } } });
    await makeGetOffers({ partnerInputEnabled: () => true, fetchOffers: r.fetchOffers })({ payload: { product_url: URL } });
    assert.equal(r.calls.length, 2);
  } finally {
    globalThis.fetch = saved.fetch;
    http.request = saved.httpRequest;
    http.get = saved.httpGet;
    https.request = saved.httpsRequest;
    https.get = saved.httpsGet;
  }
  assert.deepEqual(seen, []);
});

// ── makeGetOffers: off ──────────────────────────────────────────────────────────────────────────

const PARTNER_ARGS = { gtin: EAN13, product_url: URL, product: { brand: 'Brand X', title: 'Serum', variant_title: '30 ml' } };

for (const label of ['no partnerInputEnabled dep', 'partnerInputEnabled false']) {
  test(`off (${label}): the partner arguments are ignored, the fetch and the answer byte-identical`, async () => {
    const deps = label === 'no partnerInputEnabled dep' ? {} : { partnerInputEnabled: () => false };
    for (const base of [{ product_id: 'p1', limit: 3 }, { limit: 3 }, { product_group_id: SIG_A }, { limit: 3, market: 'US' }]) {
      const a = recorder();
      const b = recorder();
      const plain = await makeGetOffers({ ...deps, fetchOffers: a.fetchOffers })({ payload: base });
      const extra = await makeGetOffers({ ...deps, fetchOffers: b.fetchOffers })({ payload: { ...base, ...PARTNER_ARGS } });
      assert.deepEqual(b.calls, a.calls);
      assert.deepEqual(extra, plain);
      // Malformed values are not refused either: nothing reads them.
      const c = recorder();
      const bad = await makeGetOffers({ ...deps, fetchOffers: c.fetchOffers })({ payload: { ...base, gtin: 'x', product: 5 } });
      assert.deepEqual(c.calls, a.calls);
      assert.deepEqual(bad, plain);
    }
  });
}

test('off: a backend that answers subject_resolution changes nothing an agent sees', async () => {
  const res = { offers: [sampleOffer()], subject_resolution: { by: 'product_id', status: 'resolved' } };
  const on = await makeGetOffers({ fetchOffers: recorder(res).fetchOffers })({ payload: { product_id: 'p1' } });
  const base = await makeGetOffers({ fetchOffers: recorder({ offers: [sampleOffer()] }).fetchOffers })({ payload: { product_id: 'p1' } });
  assert.deepEqual(on, base);
});

// ── makeGetOffers: on ───────────────────────────────────────────────────────────────────────────

const on = { partnerInputEnabled: () => true };

test('on: a product_id wins; the partner arguments are not forwarded, not checked', async () => {
  const r = recorder({ offers: [sampleOffer()], subject_resolution: { by: 'product_id', status: 'resolved' } });
  const answer = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { product_id: 'p1', gtin: 'bad', product_url: 'ftp://x', product: 5 } });
  assert.equal(r.calls.length, 1);
  for (const key of ['gtin', 'product_url', 'partner_product']) assert.equal(key in r.calls[0], false, key);
  assert.deepEqual(answer.metadata.subject_resolution, { by: 'product_id', status: 'resolved' });
  assert.equal(answer.metadata.reason, undefined);
});

test('on: a product_group_id (signature or not) also wins, and a signature is named product_group_id', async () => {
  const r = recorder({ offers: [sampleOffer()], subject_resolution: { by: 'product_id', status: 'resolved' } });
  const answer = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { product_group_id: SIG_A.toUpperCase(), gtin: EAN13 } });
  assert.equal(r.calls[0].product_id, SIG_A);
  assert.equal('gtin' in r.calls[0], false);
  assert.deepEqual(answer.metadata.subject_resolution, { by: 'product_group_id', status: 'resolved' });

  const r2 = recorder();
  const refused = await makeGetOffers({ ...on, fetchOffers: r2.fetchOffers })({ payload: { product_group_id: 'pg_1', gtin: 'bad' } });
  assert.equal(refused.metadata.reason, 'product_group_id_not_product_id');
  assert.equal(r2.calls.length, 0);
});

test('on: with no product id, the partner inputs are forwarded (trimmed), and only those sent', async () => {
  for (const [args, forwarded] of [
    [{ gtin: ` ${EAN13} ` }, { gtin: EAN13 }],
    [{ product_url: `${URL}?utm_source=x` }, { product_url: `${URL}?utm_source=x` }],
    [{ product: { brand: 'Brand X', title: ' Serum ', variant_title: null } }, { partner_product: { brand: 'Brand X', title: 'Serum' } }],
    [PARTNER_ARGS, { gtin: EAN13, product_url: URL, partner_product: PARTNER_ARGS.product }],
    [{ gtin: '', product_url: '  ' }, {}],
  ]) {
    const r = recorder({ offers: [] });
    const off = recorder({ offers: [] });
    await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { limit: 3, merchant_id: 'merch_one', ...args } });
    await makeGetOffers({ fetchOffers: off.fetchOffers })({ payload: { limit: 3, merchant_id: 'merch_one' } });
    assert.deepEqual(r.calls[0], { ...off.calls[0], ...forwarded }, JSON.stringify(args));
  }
});

for (const [args, reason] of [
  [{ gtin: '4006381333932' }, 'gtin_invalid'],
  [{ gtin: 4006381333931 }, 'gtin_invalid'],
  [{ gtin: '٤٠٠٦٣٨١٣٣٣٩٣١' }, 'gtin_invalid'],
  [{ product_url: 'ftp://shop.invalid/p' }, 'product_url_invalid'],
  [{ product_url: `https://shop.invalid/${'a'.repeat(2100)}` }, 'product_url_invalid'],
  [{ product: { title: 5 } }, 'product_invalid'],
  [{ product: 'Serum' }, 'product_invalid'],
]) {
  test(`on: ${reason} is refused by name before any backend call (${JSON.stringify(args).slice(0, 40)})`, async () => {
    const r = recorder();
    const answer = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { ...args } });
    assert.equal(r.calls.length, 0);
    assert.equal(answer.metadata.reason, reason);
    assert.equal(answer.metadata.offer_count, 0);
    assert.equal(answer.best_offer, null);
    assert.equal(JSON.stringify(answer).includes('4006381333932'), false);
    assert.equal(JSON.stringify(answer).includes('ftp://'), false);
  });
}

test('on: a bad market is refused first, as before', async () => {
  const r = recorder();
  const answer = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { gtin: 'bad', market: 'USA' } });
  assert.equal(answer.metadata.reason, 'market_invalid');
  assert.equal(r.calls.length, 0);
});

test('on: a resolved gtin carries the backend subject_resolution and names the product it resolved', async () => {
  const r = recorder(mapOffersResolveResponse({
    status: 'success',
    input: { product_id: SIG_A, sku_id: null },
    offers: [sampleOffer()],
    subject_resolution: { by: 'gtin', status: 'resolved' },
  }));
  const answer = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { gtin: EAN13 } });
  assert.deepEqual(answer.metadata.subject_resolution, { by: 'gtin', status: 'resolved' });
  assert.equal(answer.subject.id, SIG_A);
  assert.equal(answer.metadata.offer_count, 1);
  assert.equal(answer[pi.PARTNER_ANCHOR], undefined);
});

function gtinResponse(offers, sku_id = '34') {
  return mapOffersResolveResponse({
    status: 'success', input: { product_id: SIG_A, sku_id }, offers,
    subject_resolution: { by: 'gtin', status: 'resolved' },
  });
}

function exactOffer(variant_id = '34', extra = {}) {
  return sampleOffer({ source: { variant_id, variant_match: 'exact' }, ...extra });
}

for (const market of ['US', undefined]) {
  for (const variantIdEnabled of [false, true]) {
    test(`GTIN SKU constrains ranking before the cut (market=${market}, explicit IDs=${variantIdEnabled})`, async () => {
      const own = exactOffer('34', { variants: [{ variant_id: '777', price: 1 }, { variant_id: '34', price: 12 }], variant_count: 2 });
      const r = recorder(gtinResponse([
        exactOffer('777', { price: 1 }),
        sampleOffer({ source: { variant_id: '34', variant_match: 'fallback' } }),
        own,
      ]));
      const payload = { gtin: EAN13, market, limit: 1, ...(!variantIdEnabled ? { variant_id: '777' } : {}) };
      const a = await makeGetOffers({ ...on, variantIdEnabled, fetchOffers: r.fetchOffers })({ payload });
      assert.equal(r.calls[0].gtin, EAN13);
      assert.equal(a.metadata.offer_count, 1);
      assert.equal(a.best_offer.value.price, 12);
      assert.deepEqual(a.signals[0].value.variants.map((v) => v.variant_id), ['34']);
      assert.equal(a.signals[0].value.variant_count, 1);
      assert.equal(own.variants.length, 2, 'do not mutate the backend response');
    });
  }
}

for (const [name, offer] of [
  ['sibling', exactOffer('777')],
  ['missing variant', sampleOffer()],
  ['fallback even with matching cart', sampleOffer({ source: { variant_match: 'fallback', variant_id: '34' }, execution_spec: { variant_id: '34' } })],
  ['sibling source with matching cart', exactOffer('777', { execution_spec: { variant_id: '34' } })],
  ['sibling cart with matching source', exactOffer('34', { execution_spec: { cart_url: 'https://shop.invalid/cart/777:1' } })],
  ['sibling checkout item', exactOffer('34', { internal_checkout_items: [{ variant_id: '34' }, { variant_id: '777' }] })],
  ['mixed fallback items', sampleOffer({ source: { variant_match: 'fallback' }, internal_checkout_items: [{ variant_id: '34' }, { variant_id: '777' }] })],
  ['fallback with items and matching cart', sampleOffer({ source: { variant_match: 'fallback' }, internal_checkout_items: [{ variant_id: '34' }], execution_spec: { variant_id: '34' } })],
  ['fallback with items and copied SKU', sampleOffer({ source: { variant_match: 'fallback', variant_id: '34' }, internal_checkout_items: [{ variant_id: '34' }] })],
  ['conflicting handoff PDP', exactOffer('34', { execution_spec: { pdp_url: URL + '?variant=777' } })],
  ['ambiguous handoff PDP', exactOffer('34', { execution_spec: { pdp_url: URL + '?variant=34&variant=777' } })],
  ['conflicting product page', exactOffer('34', { url: URL + '?variant=777' })],
  ['conflicting lookup', exactOffer('34', { requires_live_verification: { lookup_variant_id: '777' } })],
  ['unbound lookup', sampleOffer({ requires_live_verification: { lookup_variant_id: '43734829564039' } })],
]) {
  test(`GTIN SKU refuses ${name} before live reads or signing`, async () => {
    const r = recorder(gtinResponse([offer]));
    let reads = 0;
    const a = await makeGetOffers({
      ...on, fetchOffers: r.fetchOffers, readOffersLive: async () => { reads++; },
    })({ payload: { gtin: EAN13, market: 'US' } });
    assert.equal(reads, 0);
    assert.equal(r.calls.length, 1);
    assert.equal(a.best_offer, null);
    assert.deepEqual(a.signals, []);
    assert.equal(a.metadata.reason, 'variant_not_offered');
  });
}

test('GTIN SKU cannot use an unbound merchant lookup to mint a cart for a different SKU', async () => {
  const r = recorder(gtinResponse([sampleOffer({
    requires_live_verification: { lookup_variant_id: '43734829564039' },
    source: { type: 'external_seed', seed_id: 'eps_1', canonical_url: URL },
  })], 'v_30ml'));
  const a = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { gtin: EAN13, market: 'US' } });
  assert.equal(a.metadata.reason, 'variant_not_offered');
  assert.equal(a.signals.length, 0);
});

test('GTIN SKU keeps exact carts and checkout items and excludes unrelated catalog additions', async () => {
  const r = recorder(gtinResponse([
    sampleOffer({ execution_spec: { cart_url: 'https://shop.invalid/cart/34:1' } }),
    sampleOffer({ source: { variant_match: 'fallback', variant_id: null }, internal_checkout_items: [{ variant_id: '34' }] }),
  ]));
  let calls = 0;
  const liveLane = {
    mode: () => 'on', doorCall: () => ({ synthetic: false, startedAtMs: 1 }), observe: () => {},
    serve: async () => { calls++; return { offers: [exactOffer('777', { price: 1 })] }; },
  };
  const a = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers, liveLane })({ payload: { gtin: EAN13, market: 'US' } });
  assert.equal(calls, 0);
  assert.equal(a.signals.length, 2);
  assert.equal(a.metadata.live_lane.status, 'skipped');
});

test('GTIN SKU rejects an unrelated merchant read before signing or projecting it', async () => {
  const id = '43734829564039';
  const r = recorder(gtinResponse([exactOffer(id, {
    source: { seed_id: 'eps_1', variant_id: id, variant_match: 'exact' },
    requires_live_verification: { lookup_variant_id: id },
  })], id));
  const a = await makeGetOffers({
    ...on, fetchOffers: r.fetchOffers,
    readOffersLive: async ([o]) => ({ offers: [{ ...o, price: 1, live_read: { status: 'verified', variant_id: '99999999999999' } }] }),
    liveCartMode: () => 'on', liveVerificationSecret: () => 'x'.repeat(40),
  })({ payload: { gtin: EAN13, market: 'US' } });
  assert.equal(r.calls.length, 1);
  assert.equal(a.metadata.reason, 'variant_not_offered');
  assert.deepEqual(a.signals, []);
});

test('GTIN SKU refuses a conflicting replacement cart before cache writes and keeps the exact first pass', async () => {
  const id = '43734829564039';
  const source = { type: 'external_seed', canonical_url: URL, seed_id: 'eps_1', variant_id: id, variant_match: 'exact' };
  const r = recorder((args) => args.live_verifications
    ? { offers: [sampleOffer({ source, in_stock: true, live_verification: { status: 'verified', variant_id: id },
        execution_spec: { variant_id: id, cart_url: 'https://shop.invalid/cart/99999999999999:1?country=US' } })] }
    : gtinResponse([sampleOffer({ source, requires_live_verification: { lookup_variant_id: id } })], id));
  let writes = 0;
  const a = await makeGetOffers({
    ...on, fetchOffers: r.fetchOffers, priceCache: { recordVerifiedPrice: () => { writes++; } },
    readOffersLive: async ([o]) => ({ offers: [{ ...o, live_read: {
      status: 'verified', handle: 'serum', variant_id: id, currency: 'USD', amount: 12, available: true, host: 'shop.invalid',
    } }] }),
    liveCartMode: () => 'on', liveVerificationSecret: () => 'x'.repeat(40),
  })({ payload: { gtin: EAN13, market: 'US' } });
  assert.equal(r.calls.length, 2);
  assert.equal(writes, 0);
  assert.equal(a.signals.length, 1);
  assert.equal(JSON.stringify(a).includes('99999999999999'), false);
});

test('on: ambiguous / unresolved: no offers, subject_resolution in metadata, partner_anchor internal only', async () => {
  for (const status of ['ambiguous', 'unresolved']) {
    const anchor = { gtin: EAN13, product_url: URL, product: { title: 'Serum' } };
    const r = recorder(mapOffersResolveResponse({
      status: 'success',
      input: { product_id: null },
      offers: [],
      metadata: { reason: `subject_${status}`, sources: [] },
      subject_resolution: { by: 'gtin', status },
      partner_anchor: { ...anchor, internal_note: 'never relayed', product: { title: 'Serum', other: 'x' } },
    }));
    const answer = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { gtin: EAN13, product_url: URL, product: { title: 'Serum' } } });
    assert.deepEqual(answer.metadata.subject_resolution, { by: 'gtin', status });
    assert.equal(answer.metadata.offer_count, 0);
    assert.equal(answer.subject.id, null);
    // Not visible: not a key, not in JSON, not copied by a spread.
    const text = JSON.stringify(answer);
    assert.equal(text.includes('partner_anchor'), false);
    assert.equal(text.includes(URL), false);
    assert.equal(Object.keys(answer).includes('partner_anchor'), false);
    assert.equal({ ...answer }[pi.PARTNER_ANCHOR], undefined);
    // Kept for the live lane, rebuilt from its known members.
    assert.deepEqual(answer[pi.PARTNER_ANCHOR], anchor);
  }
});

test('on: the GET_OFFERS_EMPTY_REASON door still names an unresolved answer from its fixed vocabulary', async () => {
  const r = recorder(mapOffersResolveResponse({
    status: 'success', input: { product_id: null }, offers: [], metadata: { sources: [] },
    subject_resolution: { by: 'product_url', status: 'unresolved' }, partner_anchor: { product_url: URL },
  }, null, { emptyReason: true }));
  const answer = await makeGetOffers({ ...on, emptyReasonDoor: () => true, fetchOffers: r.fetchOffers })({ payload: { product_url: URL } });
  assert.equal(answer.metadata.reason, 'no_offer_for_product');
  assert.equal(answer.metadata.reason_retriable, false);
  assert.deepEqual(answer.metadata.subject_resolution, { by: 'product_url', status: 'unresolved' });
});

test('on: a subject_resolution outside the vocabularies is not relayed', async () => {
  for (const sr of [{ by: 'title_like', status: 'resolved' }, { by: 'gtin', status: 'guessed' }, 'resolved', null]) {
    const r = recorder({ offers: [], subject_resolution: sr });
    const answer = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { gtin: EAN13 } });
    assert.equal('subject_resolution' in answer.metadata, false, JSON.stringify(sr));
  }
});

test('mapOffersResolveResponse: without subject_resolution the mapped shape is what it always was', () => {
  const res = { offers: [sampleOffer()], mapping: { canonical_product_group_id: 'g1' }, input: { product_id: 'p1' }, partner_anchor: { gtin: EAN13 } };
  assert.deepEqual(mapOffersResolveResponse(res), { offers: res.offers, product_group_id: 'g1' });
  assert.deepEqual(
    mapOffersResolveResponse({ ...res, subject_resolution: { by: 'gtin', status: 'ambiguous' } }),
    { offers: res.offers, product_group_id: 'g1', subject_resolution: { by: 'gtin', status: 'ambiguous' }, partner_anchor: { gtin: EAN13 }, input: { product_id: 'p1' } },
  );
});

// ── review fixes ────────────────────────────────────────────────────────────────────────────────

test('on: a call that carries no partner field gains nothing, even when the backend answers subject_resolution', async () => {
  const res = { offers: [sampleOffer()], subject_resolution: { by: 'product_id', status: 'resolved' } };
  for (const payload of [{ product_id: 'p1' }, { product_group_id: SIG_A }, { product_id: 'p1', gtin: '  ', product_url: '' }]) {
    const a = recorder(res);
    const b = recorder(res);
    const onAnswer = await makeGetOffers({ ...on, fetchOffers: a.fetchOffers })({ payload });
    const offAnswer = await makeGetOffers({ fetchOffers: b.fetchOffers })({ payload });
    assert.deepEqual(onAnswer, offAnswer, JSON.stringify(payload));
    assert.deepEqual(a.calls, b.calls);
    assert.equal('subject_resolution' in onAnswer.metadata, false);
  }
});

test('on: an id beside a partner field is answered for the id and says so (product_id / product_group_id)', async () => {
  const r = recorder({ offers: [sampleOffer()] });
  const byId = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { product_id: 'p1', product_url: URL } });
  assert.deepEqual(byId.metadata.subject_resolution, { by: 'product_id', status: 'resolved' });
  const byGroup = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { product_group_id: SIG_A, product: { title: 'Serum' } } });
  assert.deepEqual(byGroup.metadata.subject_resolution, { by: 'product_group_id', status: 'resolved' });
  for (const call of r.calls) for (const key of ['gtin', 'product_url', 'partner_product']) assert.equal(key in call, false);
});

test('on: a variant_id this door forwards is an id (the backend sku_id): the partner fields are not read', async () => {
  const r = recorder({ offers: [] });
  const answer = await makeGetOffers({ ...on, variantIdEnabled: true, fetchOffers: r.fetchOffers })({ payload: { variant_id: 'v1', gtin: 'bad' } });
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].variant_id, 'v1');
  assert.equal('gtin' in r.calls[0], false);
  assert.deepEqual(answer.metadata.subject_resolution, { by: 'product_id', status: 'resolved' });
  // With GET_OFFERS_VARIANT_ID off the argument is ignored entirely, so it names nothing.
  const r2 = recorder({ offers: [] });
  await makeGetOffers({ ...on, fetchOffers: r2.fetchOffers })({ payload: { variant_id: 'v1', gtin: EAN13 } });
  assert.equal(r2.calls[0].gtin, EAN13);
  assert.equal('variant_id' in r2.calls[0], false);
});

test('on: productUrl is the same field; product_url and productUrl that differ are refused before any call', async () => {
  const r = recorder({ offers: [] });
  const refused = await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { product_url: URL, productUrl: `${URL}-mini` } });
  assert.equal(refused.metadata.reason, 'product_url_invalid');
  assert.equal(r.calls.length, 0);
  await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { productUrl: URL } });
  await makeGetOffers({ ...on, fetchOffers: r.fetchOffers })({ payload: { product_url: URL, productUrl: URL } });
  assert.equal(r.calls.length, 2);
  for (const call of r.calls) assert.equal(call.product_url, URL);
});

test('a huge string is refused by its UTF-16 length, before it is spread into code points', () => {
  const big = `https://shop.invalid/${'a'.repeat(4 * 2048)}`;
  const saved = Symbol.iterator in String.prototype ? String.prototype[Symbol.iterator] : null;
  let spread = 0;
  // eslint-disable-next-line no-extend-native
  String.prototype[Symbol.iterator] = function* iter() { spread += 1; yield* saved.call(this); };
  try {
    assert.equal(pi.productUrlAcceptable(big), false);
    assert.deepEqual(pi.readPartnerInput({ product: { title: 'b'.repeat(4 * 300 + 1) } }), { refused: 'product_invalid' });
  } finally {
    String.prototype[Symbol.iterator] = saved;
  }
  assert.equal(spread, 0);
  // A two-unit code point counts as one, as the backend counts it (2048 code points, 4075 UTF-16 units).
  const prefix = 'https://shop.invalid/';
  assert.equal(pi.productUrlAcceptable(prefix + '\u{1F600}'.repeat(2048 - prefix.length)), true);
  assert.equal(pi.productUrlAcceptable(prefix + '\u{1F600}'.repeat(2049 - prefix.length)), false);
  assert.deepEqual(pi.readPartnerInput({ product: { title: '\u{1F600}'.repeat(300) } }).forward.partner_product, { title: '\u{1F600}'.repeat(300) });
  assert.deepEqual(pi.readPartnerInput({ product: { title: '\u{1F600}'.repeat(301) } }), { refused: 'product_invalid' });
});

test('on: an unavailable lookup is retriable: in subject_resolution, and on the empty-reason door', async () => {
  const res = mapOffersResolveResponse({
    status: 'success', input: { product_id: null }, offers: [],
    metadata: { sources: [{ source: 'partner_input', status: 'error' }] },
    subject_resolution: { by: 'gtin', status: 'unavailable', retriable: true }, partner_anchor: { gtin: EAN13 },
  }, null, { emptyReason: true });
  const door = await makeGetOffers({ ...on, emptyReasonDoor: () => true, fetchOffers: recorder(res).fetchOffers })({ payload: { gtin: EAN13 } });
  assert.deepEqual(door.metadata.subject_resolution, { by: 'gtin', status: 'unavailable', retriable: true });
  assert.equal(door.metadata.reason, 'offer_lookup_unavailable');
  assert.equal(door.metadata.reason_retriable, true);
  // Even when the backend's own sources do not say so.
  const bare = { offers: [], subject_resolution: { by: 'product_url', status: 'unavailable' }, empty_reason: 'no_offer_for_product' };
  const door2 = await makeGetOffers({ ...on, emptyReasonDoor: () => true, fetchOffers: recorder(bare).fetchOffers })({ payload: { product_url: URL } });
  assert.equal(door2.metadata.reason, 'offer_lookup_unavailable');
  assert.equal(door2.metadata.reason_retriable, true);
});

test('on: the live-cart second pass asks for the RESOLVED product (and variant) by id, never by the partner inputs', async () => {
  const SECRET = 'test-secret-offer-live-verification-0123456789';
  const flagged = {
    ...sampleOffer({ offer_id: 'of_seed', price: 25 }),
    requires_live_verification: { reasons: ['stale_snapshot'], price_stale: true, lookup_variant_id: '43734829564039' },
    source: { type: 'external_seed', seed_id: 'eps_1', variant_match: 'exact', variant_id: '43734829564039', canonical_url: 'https://shop.invalid/products/serum' },
  };
  const calls = [];
  const fetchOffers = async (args) => {
    calls.push(args);
    return mapOffersResolveResponse({
      status: 'success', input: { product_id: SIG_A, sku_id: 'gid://shopify/ProductVariant/43734829564039' }, offers: [flagged],
      subject_resolution: { by: 'gtin', status: 'resolved' },
    });
  };
  const readOffersLive = async (offers) => ({
    offers: offers.map((o) => ({ ...o, live_read: { status: 'verified', handle: 'serum', variant_id: '43734829564039', currency: 'USD', amount: 25, available: true, host: 'shop.invalid' } })),
    stats: {},
  });
  await makeGetOffers({
    ...on, fetchOffers, readOffersLive, liveCartMode: () => 'on', liveVerificationSecret: () => SECRET,
  })({ payload: { gtin: EAN13, product_url: URL, product: { title: 'Serum' }, market: 'US' } });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].gtin, EAN13);
  const second = calls[1];
  assert.equal(second.product_id, SIG_A);
  assert.equal(second.variant_id, 'gid://shopify/ProductVariant/43734829564039');
  for (const key of ['gtin', 'product_url', 'partner_product']) assert.equal(key in second, false, key);
  assert.ok(Array.isArray(second.live_verifications) && second.live_verifications.length === 1);
});

// The live lane (LIVE_LANE_SERVE=shadow) names the product by the served offer's own id; the call's id is only its
// fallback. For a partner input that fallback is the product the backend resolved, for any other call it is the
// product_id that was sent.
for (const [name, dep, payload, input, resolution, expected] of [
  ['a resolved partner input: the resolved product', true, { gtin: EAN13 }, { product_id: SIG_A, sku_id: null },
    { by: 'gtin', status: 'resolved' }, SIG_A],
  ['a product_id call: the product_id sent', true, { product_id: 'prod_sent' }, { product_id: 'prod_sent' }, undefined, 'prod_sent'],
  ['a product_id beside a partner input: the product_id sent', true, { product_id: 'prod_sent', gtin: EAN13 },
    { product_id: 'prod_sent' }, undefined, 'prod_sent'],
  ['partner input off: a product_id call is unchanged', false, { product_id: 'prod_sent', gtin: EAN13 },
    { product_id: 'prod_sent' }, undefined, 'prod_sent'],
]) {
  for (const own of [null, 'prod_of_the_offer']) {
    test(`the live lane's anchor, ${name}${own ? ' (the served offer\'s own id wins)' : ''}`, async () => {
      const seen = [];
      const liveLane = {
        mode: () => 'shadow',
        doorCall: () => ({ synthetic: false, startedAtMs: 1, memo: new Map() }),
        now: () => 1,
        observe: (args) => { seen.push(args); },
      };
      const offer = sampleOffer(own ? { source: { product_id: own } } : {});
      const r = recorder(mapOffersResolveResponse({
        status: 'success', input, offers: [offer], ...(resolution ? { subject_resolution: resolution } : {}),
      }));
      const answer = await makeGetOffers({ partnerInputEnabled: () => dep, fetchOffers: r.fetchOffers, liveLane })({
        payload: { ...payload, market: 'US' },
      });
      assert.equal(answer.metadata.offer_count, 1);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].anchor.product_id, own || expected);
    });
  }
}

// A partner line's own words. CHANGED ON PURPOSE (owner 2026-12-02: "Partner's three fields", and "Yes, allow the
// search"): this test used to hold that the live lane is handed none of them. Now a line we store nothing for
// (`unresolved`) hands its brand, title and variant title, on `partnerText` and nowhere else, for the five-stage shadow's
// catalog search and judge. Its gtin and its link are still handed to nothing, and a resolved line hands none of its words:
// its anchor is read from the served offers alone, and with none served there is no anchor.
for (const [name, payload, resolution, offers] of [
  ['a resolved gtin', { gtin: EAN13 }, { by: 'gtin', status: 'resolved' }, 1],
  ['a resolved product_url', { product_url: 'https://store.example.test/p/partnerword-link' }, { by: 'product_url', status: 'resolved' }, 1],
  ['a line that resolved to nothing', { product: { brand: 'Partnerword Brand', title: 'Partnerword Title', variant_title: 'Partnerword 3' } },
    { by: 'product', status: 'unresolved' }, 0],
  ['a line whose answer has offers all the same', { product: { brand: 'Partnerword Brand', title: 'Partnerword Title', variant_title: 'Partnerword 3' } },
    { by: 'product', status: 'unresolved' }, 1],
]) {
  test(`the live lane is handed only the partner's three fields, and only for a line we store nothing for: ${name}`, async () => {
    const seen = [];
    const liveLane = {
      mode: () => 'shadow',
      doorCall: () => ({ synthetic: false, startedAtMs: 1, memo: new Map() }),
      now: () => 1,
      observe: (args) => { seen.push(args); },
    };
    const r = recorder(mapOffersResolveResponse({
      status: 'success',
      input: { product_id: SIG_A, sku_id: null },
      offers: offers ? [sampleOffer()] : [],
      subject_resolution: resolution,
      partner_anchor: {
        gtin: EAN13, product_url: 'https://store.example.test/p/partnerword-link',
        product: { brand: 'Partnerword Brand', title: 'Partnerword Title', variant_title: 'Partnerword 3' },
      },
    }));
    await makeGetOffers({ partnerInputEnabled: () => true, fetchOffers: r.fetchOffers, liveLane })({ payload: { ...payload, market: 'US' } });
    assert.equal(r.calls.length, 1);
    assert.equal(seen.length, 1);
    const unresolved = resolution.status === 'unresolved';
    assert.deepEqual(seen[0].partnerText, unresolved
      ? { brand: 'Partnerword Brand', title: 'Partnerword Title', variant_title: 'Partnerword 3' } : null);
    const { partnerText: _text, ...rest } = seen[0];
    const handed = require('node:util').inspect(rest, { depth: null, showHidden: true });
    assert.equal(/partnerword/i.test(handed) || handed.includes(EAN13), false, handed);
    const all = require('node:util').inspect(seen[0], { depth: null, showHidden: true });
    assert.equal(all.includes(EAN13) || all.includes('partnerword-link'), false, 'never the gtin or the link');
    assert.equal(seen[0].anchor === null, offers === 0);
  });
}

test('FLAG_MANIFEST: the backend switch goes on only after migration 306', () => {
  const manifest = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-checkout', 'FLAG_MANIFEST.md'), 'utf8');
  const row = manifest.split('\n').find((l) => l.startsWith('| `OFFERS_RESOLVE_PARTNER_INPUT` |'));
  assert.match(row, /only after migration 306/);
});

// ── the tool surface ────────────────────────────────────────────────────────────────────────────

async function surfaceWithRecorder() {
  const { createCommerceToolSurface } = await import(pathToFileURL(path.join(__dirname, '..', 'mcp-server', 'src', 'commerceToolSurface.js')).href);
  const calls = [];
  const executor = {
    async execute(op, params) {
      calls.push({ op, params });
      return { subject: { kind: 'product', id: null }, best_offer: null, signals: [], metadata: { offer_count: 0 } };
    },
  };
  return { surface: createCommerceToolSurface(executor, { cache: false }), calls };
}

function withEnv(value, fn) {
  const before = process.env.GET_OFFERS_PARTNER_INPUT;
  if (value === undefined) delete process.env.GET_OFFERS_PARTNER_INPUT;
  else process.env.GET_OFFERS_PARTNER_INPUT = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (before === undefined) delete process.env.GET_OFFERS_PARTNER_INPUT;
      else process.env.GET_OFFERS_PARTNER_INPUT = before;
    });
}

test('surface off: get_offers is declared as before, the arguments are refused as unknown, params unchanged', async () => {
  const { surface, calls } = await surfaceWithRecorder();
  const { commerceToolDefinitions } = await import(pathToFileURL(path.join(__dirname, '..', 'mcp-server', 'src', 'commerceToolSurface.js')).href);
  await withEnv(undefined, async () => {
    const listed = surface.tools.find((t) => t.name === 'get_offers');
    assert.deepEqual(listed, commerceToolDefinitions.find((t) => t.name === 'get_offers'));
    for (const key of ['gtin', 'product_url', 'product']) assert.equal(key in listed.inputSchema.properties, false, key);
    assert.equal(listed.description.includes(pi.DESCRIPTION_SENTENCE), false);
    await assert.rejects(() => surface.callTool('get_offers', { gtin: EAN13 }, { agent_id: 'agent_a' }), /unknown argument/);
    await surface.callTool('get_offers', { product_id: 'p1', limit: 3 }, { agent_id: 'agent_a' });
    assert.deepEqual(calls[0].params, { payload: { product_id: 'p1', limit: 3, market: 'US', market_assumed: true } });
  });
  await withEnv('off', async () => {
    await assert.rejects(() => surface.callTool('get_offers', { product_url: URL }, { agent_id: 'agent_a' }), /unknown argument/);
  });
});

test('surface off: the params key (the public tier caches on it) ignores the partner arguments; on, it carries them', async () => {
  const { commerceToolParamsKey } = await import(pathToFileURL(path.join(__dirname, '..', 'mcp-server', 'src', 'commerceToolSurface.js')).href);
  const plain = { product_id: 'p1', limit: 3 };
  const extra = { ...plain, gtin: EAN13, product_url: URL, product: { title: 'Serum' } };
  await withEnv(undefined, async () => {
    assert.equal(commerceToolParamsKey('get_offers', extra), commerceToolParamsKey('get_offers', plain));
  });
  await withEnv('on', async () => {
    assert.notEqual(commerceToolParamsKey('get_offers', extra), commerceToolParamsKey('get_offers', plain));
  });
});

test('surface on (read per call): declared and described, exact match said; arguments picked for makeGetOffers', async () => {
  const { surface, calls } = await surfaceWithRecorder();
  await withEnv('on', async () => {
    const listed = surface.tools.find((t) => t.name === 'get_offers');
    const props = listed.inputSchema.properties;
    assert.equal(props.gtin.type, 'string');
    assert.match(props.gtin.description, /EXACTLY/);
    assert.match(props.gtin.description, /check digit/);
    assert.match(props.product_url.description, /never fetched/);
    assert.match(props.product_url.description, /EXACTLY/);
    assert.equal(props.product.type, 'object');
    assert.equal(props.product.additionalProperties, false);
    assert.deepEqual(Object.keys(props.product.properties), ['brand', 'title', 'variant_title']);
    assert.match(props.product.description, /NOT matched by text/);
    assert.ok(listed.description.endsWith(pi.DESCRIPTION_SENTENCE));
    assert.equal(listed.inputSchema.additionalProperties, false);
    // The other tools are untouched.
    const other = surface.tools.find((t) => t.name === 'get_product');
    assert.equal('gtin' in other.inputSchema.properties, false);

    await surface.callTool('get_offers', { gtin: EAN13, product_url: URL, product: { brand: 'B', title: 'T' }, limit: 2 }, { agent_id: 'agent_a' });
    assert.deepEqual(calls[0].params.payload, {
      limit: 2, market: 'US', market_assumed: true, gtin: EAN13, product_url: URL, product: { brand: 'B', title: 'T' },
    });
    // A non-object product is passed as sent, so makeGetOffers refuses it by name.
    await surface.callTool('get_offers', { product: 'Serum' }, { agent_id: 'agent_a' });
    assert.equal(calls[1].params.payload.product, 'Serum');
    // A member the schema does not declare is still refused.
    await assert.rejects(() => surface.callTool('get_offers', { product: { sku: 'x' } }, { agent_id: 'agent_a' }), /unknown argument/);
  });
  // Off again on the next call: the same surface object answers as before.
  await withEnv(undefined, async () => {
    assert.equal('gtin' in surface.tools.find((t) => t.name === 'get_offers').inputSchema.properties, false);
  });
});

test('server.js: fetchOffers forwards the partner members only when makeGetOffers sends them', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(src, /partnerInputEnabled: \(\) => require\('\.\/agentSignals\/getOffersPartnerInput'\)\.getOffersPartnerInputEnabled\(process\.env\)/);
  assert.match(src, /\.\.\.\(gtin \? \{ gtin \} : \{\}\),/);
  assert.match(src, /\.\.\.\(product_url \? \{ product_url \} : \{\}\),/);
  assert.match(src, /product: \{ product_id, merchant_id, \.\.\.\(variant_id \? \{ sku_id: variant_id \} : \{\}\), \.\.\.\(partner_product \|\| \{\}\) \}/);
});

test('FLAG_MANIFEST records both switches', () => {
  const manifest = fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-checkout', 'FLAG_MANIFEST.md'), 'utf8');
  assert.match(manifest, /^\| `GET_OFFERS_PARTNER_INPUT` \| absent \(off\) \|/m);
  assert.match(manifest, /^\| `OFFERS_RESOLVE_PARTNER_INPUT` \| absent \(off\) \|/m);
});
