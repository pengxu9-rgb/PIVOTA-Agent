'use strict';

// THE LANE-POINTERS CLIENT (src/services/liveLane/identityLaneClient.js), held to the REAL backend's answers: the fixtures
// under tests/fixtures/liveLane were recorded by scripts/fixtures/live_lane_pointers_fixtures.py from the real route,
// its real body schema and its real domain rules (its two statements given their rows). What is pinned:
//   - every answer but a well-formed 200 in mode `on` for EVERY chunk fails closed;
//   - the key goes to the pinned backend origin only, and is never read for another;
//   - it settles within its timeout whatever the fetch does; it never throws;
//   - liveListingRules.sellerDomainKey never makes a domain the backend would refuse the whole chunk for.
// No socket is opened.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const keepLoopAlive = setInterval(() => {}, 1 << 30);
after(() => clearInterval(keepLoopAlive));
const BUDGET_TEST = { timeout: 5000 };

const { createIdentityLaneClient, keyOf, POINTERS_PATH } = require('../src/services/liveLane/identityLaneClient');
const { sellerDomainKey } = require('../src/services/liveLane/liveListingRules');

const FIXTURES = path.join(__dirname, 'fixtures', 'liveLane');
// The sha256 of each fixture file. A regenerated fixture is a change of the backend's contract: update these on purpose.
const SHA256 = {
  'pointers_requests.json': 'd6fb3737efb674952634aacea5a3de6f82e52f4edf96742a3ebf50b7cc0dabb7',
  'pointers_answers.json': '573b22522ad98b817bb720ec29d144c7d087d5626314238a00fa5e43c9e65e0d',
};
const load = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const REQUESTS = load('pointers_requests.json');
const ANSWERS = load('pointers_answers.json');
const answer = (name) => { const c = ANSWERS.cases.find((x) => x.name === name); assert.ok(c, name); return c; };

for (const [name, sha] of Object.entries(SHA256)) {
  test(`fixture ${name} is the recorded one, with its source commit`, () => {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(FIXTURES, name))).digest('hex'), sha);
    const doc = load(name);
    assert.match(doc.source.commit, /^[0-9a-f]{40}$/);
    assert.match(doc.cases_sha256, /^[0-9a-f]{64}$/);
    for (const h of Object.values(doc.source.files)) assert.match(h, /^[0-9a-f]{64}$/);
  });
}

const BASE = 'https://backend.zq-example.invalid/';
const ORIGINS = () => ['https://backend.zq-example.invalid'];
const AUTH = () => ({ 'X-API-Key': 'k-fixture' });

function fakeFetch(respond) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return respond(url, init, calls.length); };
  fn.calls = calls;
  return fn;
}
const json = (status, body) => ({ status, json: async () => body });
const from = (c) => json(c.status, c.body);
const clientOf = (fetchImpl, extra = {}) => createIdentityLaneClient({ baseUrl: BASE, allowedOrigins: ORIGINS, authHeaders: AUTH, fetchImpl, ...extra });
const ANCHOR = { product_key: `sig_${'ab'.repeat(16)}` };
const key = (domain, product, variant) => ({ seller_domain: domain, store_product_id: product, store_variant_id: variant });
const FOUR = answer('on, nothing kept').request.candidates;
const ask = (client, candidates = FOUR) => client.pointers({ market: 'US', anchor: ANCHOR, candidates }, { timeoutMs: 500 });

// ── the real answers ───────────────────────────────────────────────────────────────────────────────────────

test('the body sent is one the real backend accepted, byte for value', async () => {
  const accepted = REQUESTS.cases.find((c) => c.name === 'the four keys of one run (two stores, one proven pair)');
  assert.equal(accepted.status, 200);
  const f = fakeFetch(() => from(answer('on, nothing kept')));
  await ask(clientOf(f));
  assert.deepEqual(f.calls[0].body, accepted.request);
  assert.equal(f.calls[0].url, `https://backend.zq-example.invalid${POINTERS_PATH}`);
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.equal(f.calls[0].init.headers['X-API-Key'], 'k-fixture');
});

test('real: on, nothing kept', async () => {
  const out = await ask(clientOf(fakeFetch(() => from(answer('on, nothing kept')))));
  assert.deepEqual(out, { ok: true, reason: 'ok', blocked: new Set(), pointer_count: 0, chunks: 1, mode: 'on', http_status: 200 });
});

test('real: on, a pointer is counted and blocks nothing', async () => {
  const out = await ask(clientOf(fakeFetch(() => from(answer('on, a pointer')))));
  assert.equal(out.pointer_count, 1);
  assert.equal(out.blocked.size, 0);
});

for (const [name, at] of [['on, one key blocked', 1], ['on, the second key of a proven pair blocked', 3]]) {
  test(`real: ${name}`, async () => {
    const out = await ask(clientOf(fakeFetch(() => from(answer(name)))));
    assert.deepEqual([...out.blocked], [keyOf(FOUR[at])]);
  });
}

for (const [name, reason, mode, status] of [
  ['shadow, one key would be blocked', 'pointers_not_on', 'shadow', 200],
  ['off', 'pointers_off', null, 404],
  ['an unknown mode word', 'pointers_off', null, 404],
  ['the store cannot be read', 'pointers_unavailable', null, 503],
  ['a body it refuses', 'pointers_bad_request', null, 400],
]) {
  test(`real: ${name} fails closed (${reason})`, async () => {
    const out = await ask(clientOf(fakeFetch(() => from(answer(name)))));
    assert.deepEqual(out, { ok: false, reason, blocked: new Set(), pointer_count: 0, chunks: 1, mode, http_status: status });
  });
}

test('real: ready asks with no candidate, a body the backend accepts, and is ok only in mode on', async () => {
  const accepted = REQUESTS.cases.find((c) => c.name === 'preflight: no candidate');
  assert.equal(accepted.status, 200);
  const f = fakeFetch(() => from(answer('on, preflight')));
  assert.deepEqual(await clientOf(f).ready({ market: 'US', anchor: ANCHOR }, { timeoutMs: 500 }), { ok: true, reason: 'ok', mode: 'on', http_status: 200 });
  assert.deepEqual(f.calls[0].body, accepted.request);
  const shadow = await clientOf(fakeFetch(() => from(answer('shadow, preflight')))).ready({ market: 'US', anchor: ANCHOR }, { timeoutMs: 500 });
  assert.deepEqual(shadow, { ok: false, reason: 'pointers_not_on', mode: 'shadow', http_status: 200 });
  const off = await clientOf(fakeFetch(() => from(answer('off')))).ready({ market: 'US', anchor: ANCHOR }, { timeoutMs: 500 });
  assert.deepEqual(off, { ok: false, reason: 'pointers_off', mode: null, http_status: 404 });
});

test('the requests fixture: each body the backend refused is one this lane never builds', () => {
  const refused = REQUESTS.cases.filter((c) => c.status === 400).map((c) => c.name).sort();
  assert.deepEqual(refused, [
    'refused: a UPID as the product id', 'refused: a lower-case market', 'refused: a product id with a leading zero',
    'refused: a raw store id as the anchor', 'refused: a variant id with a query', 'refused: a www. domain',
    'refused: an ext_ anchor', 'refused: an unknown member', 'refused: nine keys', 'refused: one odd domain refuses the whole chunk',
  ]);
});

// ── the domain rule ────────────────────────────────────────────────────────────────────────────────────────

const DOMAINS = answer('domains lane-pointers takes as they are').domains;
// Accepted by lane-pointers as they are, and never a seller here: a platform given alone.
const PLATFORMS = ['myshopify.com', 'vercel.app'];
for (const [domain, accepted] of Object.entries(DOMAINS)) {
  test(`sellerDomainKey(${domain}) never makes a domain lane-pointers refuses`, () => {
    const key1 = sellerDomainKey(domain);
    if (accepted && !PLATFORMS.includes(domain)) assert.equal(key1, domain);
    else assert.notEqual(key1, domain);
    if (key1 !== null && key1 !== domain) assert.equal(DOMAINS[key1], true, key1);
  });
}
test('sellerDomainKey: a subdomain and a www. name reduce to the one seller', () => {
  assert.equal(sellerDomainKey('shop.zq-alpha.invalid'), 'zq-alpha.invalid');
  assert.equal(sellerDomainKey('www.zq-alpha.invalid'), 'zq-alpha.invalid');
  assert.equal(sellerDomainKey('zq-alpha.invalid'), 'zq-alpha.invalid');
});

// ── chunks ─────────────────────────────────────────────────────────────────────────────────────────────────

const many = (n) => Array.from({ length: n }, (_, i) => key('zq-alpha.invalid', '7001', String(1000 + i)));
for (const [n, sizes] of [[0, []], [1, [1]], [8, [8]], [9, [8, 1]], [16, [8, 8]]]) {
  test(`${n} keys go in chunks ${JSON.stringify(sizes)}`, async () => {
    const f = fakeFetch(() => json(200, { mode: 'on', pointers: [], blocked: [] }));
    const out = await ask(clientOf(f), many(n));
    assert.equal(out.ok, true);
    assert.deepEqual(f.calls.map((c) => c.body.candidates.length), sizes);
    assert.equal(out.chunks, sizes.length);
  });
}

test('one failed chunk of two fails the whole', async () => {
  const f = fakeFetch((u, i, n) => (n === 2 ? json(503, {}) : json(200, { mode: 'on', pointers: [], blocked: [] })));
  const out = await ask(clientOf(f), many(9));
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'pointers_unavailable');
});

test('blocked keys of two chunks are one set', async () => {
  const list = many(9);
  const f = fakeFetch((u, i, n) => json(200, { mode: 'on', pointers: [], blocked: [n === 1 ? list[0] : list[8]] }));
  const out = await ask(clientOf(f), list);
  assert.deepEqual([...out.blocked].sort(), [keyOf(list[0]), keyOf(list[8])].sort());
});

// ── malformed, refused, late ───────────────────────────────────────────────────────────────────────────────

for (const [name, body] of [
  ['no mode', { pointers: [], blocked: [] }], ['an unknown mode', { mode: 'enforce', pointers: [], blocked: [] }],
  ['no blocked list', { mode: 'on', pointers: [] }], ['no pointers list', { mode: 'on', blocked: [] }], ['not an object', []], ['null', null],
  ['a blocked key that was not asked about', { mode: 'on', pointers: [], blocked: [key('zq-other.invalid', '1', '2')] }],
  ['a blocked entry that is not a key', { mode: 'on', pointers: [], blocked: ['zq-alpha.invalid'] }],
]) {
  test(`malformed 200 (${name}) fails closed`, async () => {
    const out = await ask(clientOf(fakeFetch(() => json(200, body))));
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'pointers_unparseable');
  });
}

for (const [status, reason] of [[401, 'pointers_auth_refused'], [403, 'pointers_auth_refused'], [413, 'pointers_bad_request'],
  [429, 'pointers_http'], [500, 'pointers_http'], [204, 'pointers_http'], [302, 'pointers_http'], [undefined, 'pointers_http']]) {
  test(`status ${status} fails closed (${reason}), whatever its body says`, async () => {
    const out = await ask(clientOf(fakeFetch(() => json(status, { mode: 'on', pointers: [], blocked: [] }))));
    assert.equal(out.ok, false);
    assert.equal(out.reason, reason);
  });
}

test('a fetch that throws is a reason, never an exception, and carries no text of the error', async () => {
  const out = await ask(clientOf(fakeFetch(() => { throw new Error('zq-alpha.invalid refused'); })));
  assert.deepEqual(out, { ok: false, reason: 'pointers_network', blocked: new Set(), pointer_count: 0, chunks: 1, mode: null, http_status: null });
});

for (const [name, fetchImpl] of [
  ['never answers', () => new Promise(() => {})],
  ['ignores its signal and never ends its body', async () => ({ status: 200, json: () => new Promise(() => {}) })],
  ['rejects when aborted', (u, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))],
]) {
  test(`a fetch that ${name} is cut at the timeout`, BUDGET_TEST, async () => {
    const out = await clientOf(fetchImpl).pointers({ market: 'US', anchor: ANCHOR, candidates: FOUR }, { timeoutMs: 40 });
    assert.equal(out.reason, 'pointers_timeout');
  });
}

for (const [name, extra, reason] of [
  ['no base URL', { baseUrl: '' }, 'pointers_not_configured'],
  ['a base URL with credentials', { baseUrl: 'https://u:p@backend.zq-example.invalid/' }, 'pointers_not_configured'],
  ['a base URL with a query', { baseUrl: 'https://backend.zq-example.invalid/?x=1' }, 'pointers_not_configured'],
  ['a base URL that throws', { baseUrl: () => { throw new Error('x'); } }, 'pointers_not_configured'],
  ['a foreign origin', { baseUrl: 'https://elsewhere.zq-example.invalid/' }, 'pointers_origin_refused'],
  ['another scheme', { baseUrl: 'http://backend.zq-example.invalid/' }, 'pointers_origin_refused'],
  ['another port', { baseUrl: 'https://backend.zq-example.invalid:8443/' }, 'pointers_origin_refused'],
  ['no allowed origins', { allowedOrigins: undefined }, 'pointers_origin_refused'],
]) {
  test(`${name}: nothing is sent and the key is not read`, async () => {
    let keyReads = 0;
    const f = fakeFetch(() => json(200, { mode: 'on', pointers: [], blocked: [] }));
    const client = clientOf(f, { authHeaders: () => { keyReads += 1; return AUTH(); }, ...extra });
    assert.equal(client.configured(), false);
    assert.equal((await ask(client)).reason, reason);
    assert.equal(f.calls.length, 0);
    assert.equal(keyReads, 0);
  });
}

for (const [name, authHeaders] of [['no key', () => null], ['a key that throws', () => { throw new Error('x'); }]]) {
  test(`${name}: nothing is sent`, async () => {
    const f = fakeFetch(() => json(200, { mode: 'on', pointers: [], blocked: [] }));
    assert.equal((await ask(clientOf(f, { authHeaders }))).reason, 'pointers_auth_unavailable');
    assert.equal(f.calls.length, 0);
  });
}

test('this half only: the module has no write-back', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/liveLane/identityLaneClient.js'), 'utf8');
  assert.equal(/lane-intake['"`]/.test(src), false);
  assert.deepEqual(Object.keys(clientOf(fakeFetch(() => json(200, {})))).sort(), ['configured', 'pointers', 'ready']);
});
