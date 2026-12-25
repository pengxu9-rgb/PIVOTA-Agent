'use strict';

// AgenPas routes (src/agenpas/router.js) on a bare Express app with the same fall-through shape as src/server.js,
// the backend reader (src/agenpas/purchaseReader.js) against a stubbed fetch, and the dev fixture guard.
// Loopback only (supertest); no backend, no external host.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const supertest = require('supertest');

const { createAgenpasRouter } = require('../src/agenpas/router');
const { createBackendPurchaseReader, INTERNAL_PURCHASES_PATH } = require('../src/agenpas/purchaseReader');
const { mintLinkToken } = require('../src/agenpas/linkToken');
const { mintAgenpasLink } = require('../src/agenpas/link');
const { CARD_FILES, LEGACY_FILES, SERVED_FILES } = require('../src/agenpas/cards');
const config = require('../src/agenpas/config');
const { SCENARIOS } = require('../src/agenpas/devFixtures');
const { assertPacked, fetchRaw } = require('./_support/packedAssets.cjs');

// Each app listens on 127.0.0.1 itself, on a port the OS picks for IPv4. supertest's own `listen(0)` binds the IPv6
// wildcard and then connects to 127.0.0.1, which on a busy machine can reach ANOTHER process that holds the same port
// number on IPv4 (seen here as a stray 'not found'). Same chaining as supertest: request(app).get(p).set(...).
// Every request carries the public host by default (the routes answer only there); a test's own .set('Host') wins.
const servers = [];
test.after(() => { for (const srv of servers) srv.close(); });
function listening(a) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(a);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { servers.push(srv); resolve(srv); });
  });
}
function request(a) {
  const verb = (method) => (path) => {
    const steps = [];
    const chain = {
      set(...x) { steps.push(['set', x]); return chain; },
      send(...x) { steps.push(['send', x]); return chain; },
      then(onOk, onErr) {
        return listening(a).then((srv) => {
          let t = supertest(srv)[method](path).set('Host', PUBLIC_HOST);
          for (const [name, x] of steps) t = t[name](...x);
          return t;
        }).then(onOk, onErr);
      },
    };
    return chain;
  };
  return { get: verb('get'), head: verb('head'), post: verb('post') };
}

const SECRET = 'route-test-secret-for-agenpas-0123456789';
const PID = 'ap_0123456789abcdef01234567';
const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const PUBLIC_HOST = 'agenpas.example';
const AUD = `https://${PUBLIC_HOST}`;
const CLAIMS = Object.freeze({ purchaseId: PID, agentId: 'agent_fixture_1', userRef: 'usr_fixtureFixtureFixture', aud: AUD });
const ENV_ON = Object.freeze({
  AGENPAS_ENABLED: '1',
  AGENPAS_LINK_SECRET: SECRET,
  AGENPAS_HOSTED_HOSTS: 'pay.partner.example',
  AGENPAS_PUBLIC_BASE_URL: AUD,
});

function body(state = 'needs_payment_method', extra = {}) {
  return {
    purchase_id: 'pp_aaaaaaaaaaaaaaaaaaaaaaaa', rail: 'a2a', executor: 'rail_managed', rail_purchase_id: PID, state,
    totals: { currency: 'USD', our_price_minor: 1800, quoted_total_minor: 2349 },
    poll_after_seconds: 15,
    next_action: { type: 'open_url', kind: 'card_binding', url: 'https://pay.partner.example/bind?s=1', expires_at: '2026-11-17T12:30:00Z' },
    detail: { id: PID, merchant_domain: 'merchant.example', product_name: 'Sample Lip Gloss', quantity: 1, agent_user_ref_hash: 'owner-hash-fixture' },
    ...extra,
  };
}

function recordingReader(answer = { kind: 'accepted', purchase: body() }) {
  const calls = [];
  return { calls, async read(claims) { calls.push(claims); return typeof answer === 'function' ? answer(claims) : answer; } };
}

// The same shape as src/server.js: the AgenPas router, then the app's own not-found.
function app({ env = ENV_ON, reader = recordingReader(), mount = true, now = () => NOW, fixtureReader, logger, limits, dropLater } = {}) {
  const a = express();
  if (mount) a.use(createAgenpasRouter({ reader, env, now, fixtureReader, logger, limits, dropLater }));
  a.use((req, res) => res.status(404).json({ error: 'NOT_FOUND', path: req.path }));
  return a;
}

function token(over = {}) {
  return mintLinkToken({ ...CLAIMS, secret: SECRET, now: NOW, ...over });
}

const PATHS = [
  `/agenpas/p/${PID}`,
  `/agenpas/api/p/${PID}`,
  '/agenpas/assets/app.js',
  '/agenpas/assets/app.css',
  '/agenpas/dev/start',
  '/agenpas/anything',
  '/agenpaz/opening',
];

// ---- what a window shows before the partner's page ----------------------------------------------------------------

test('/agenpaz/opening: words only, and no Cross-Origin-Opener-Policy, which the checkout page does send', async () => {
  const r = await request(app()).get('/agenpaz/opening');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/html/);
  assert.match(r.text, /Getting the secure page ready…/);
  assert.equal(/<script|<link|href=|src=|ap_/.test(r.text), false);
  assert.equal(r.headers['cross-origin-opener-policy'], undefined, 'or Safari cuts the window off from the page that opened it');
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal((await request(app()).get(`/agenpas/p/${PID}`)).headers['cross-origin-opener-policy'], 'same-origin-allow-popups');
  const second = await request(app()).get('/agenpaz/opening/approval');
  assert.deepEqual([second.status, second.headers['cross-origin-opener-policy']], [200, undefined]);
  assert.match(second.text, /Your card was added\. Getting your approval ready…/);
  for (const p of ['/agenpaz/opening/x', '/agenpaz/opening/', '/agenpaz/opening/approval/', '/agenpaz/opening.html', '/agenpas/opening']) assert.equal((await request(app()).get(p)).status, 404, p);
  assert.equal((await request(app()).post('/agenpaz/opening')).status, 404);
});

// ---- the gate --------------------------------------------------------------------------------------------------

test('flag off (default): every /agenpas path answers byte-identically to an app without AgenPas', async () => {
  const reader = recordingReader();
  for (const env of [{}, { ...ENV_ON, AGENPAS_ENABLED: '' }, { ...ENV_ON, AGENPAS_ENABLED: 'off' }]) {
    for (const p of PATHS) {
      const withIt = await request(app({ env, reader })).get(p);
      const without = await request(app({ env, reader, mount: false })).get(p);
      assert.equal(withIt.status, 404, p);
      assert.equal(withIt.text, without.text, p);
      assert.equal(withIt.headers['content-type'], without.headers['content-type'], p);
      assert.equal(withIt.headers['content-security-policy'], undefined, p);
    }
  }
  assert.equal(reader.calls.length, 0);
});

test('on: paths that are not AgenPas routes, other methods, and another host still fall through', async () => {
  const a = app();
  for (const p of ['/agenpas/anything', '/agenpas/assets/other.js', '/agenpas/assets/visa-review.js', '/AGENPAS/p/x', '/other']) {
    const res = await request(a).get(p);
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'NOT_FOUND', p);
  }
  const post = await request(a).post(`/agenpas/api/p/${PID}`).send({});
  assert.equal(post.body.error, 'NOT_FOUND');
  const wrongHost = await request(a).get(`/agenpas/p/${PID}`).set('Host', 'other.example');
  assert.equal(wrongHost.body.error, 'NOT_FOUND');
  const rightHost = await request(a).get(`/agenpas/p/${PID}`).set('Host', PUBLIC_HOST);
  assert.equal(rightHost.status, 200);
});

test('on, but no AGENPAS_PUBLIC_BASE_URL (or an unusable one): no route is served on any host', async () => {
  for (const base of [undefined, '', 'http://agenpas.example', 'https://agenpas.example/sub', 'http://localhost:4000']) {
    const env = { ...ENV_ON, AGENPAS_PUBLIC_BASE_URL: base };
    for (const host of [PUBLIC_HOST, 'localhost:4000', 'anything.example']) {
      for (const p of [`/agenpas/p/${PID}`, `/agenpas/api/p/${PID}`, '/agenpas/assets/app.js']) {
        const res = await request(app({ env })).get(p).set('Host', host);
        assert.equal(res.body.error, 'NOT_FOUND', `${base} ${host} ${p}`);
      }
    }
  }
});

// ---- the page --------------------------------------------------------------------------------------------------

test('page: /agenpaz/p/ (links from 12-15 on) and /agenpas/p/ (links sent before) serve the same shell', async () => {
  const a = app();
  const now = await request(a).get(`/agenpaz/p/${PID}`);
  const before = await request(a).get(`/agenpas/p/${PID}`);
  assert.equal(now.status, 200);
  assert.equal(before.status, 200);
  assert.equal(now.text, before.text);
  assert.equal(now.headers['content-security-policy'], before.headers['content-security-policy']);
  // Only the page moved: the API and the assets keep their one path, and nothing else under /agenpaz/ is this router's.
  for (const p of [`/agenpaz/api/p/${PID}`, '/agenpaz/assets/app.js', '/agenpaz/p/not_an_id', '/agenpaz/dev/start']) {
    assert.equal((await request(a).get(p)).status, 404, p);
  }
});

test('page: the shell is served for any well-formed id under a strict CSP; the server never sees the token', async () => {
  const res = await request(app()).get(`/agenpas/p/${PID}`);
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  const csp = res.headers['content-security-policy'];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /frame-src 'none'/);
  assert.equal(/unsafe-inline|unsafe-eval/.test(csp), false);
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.text.includes(PID), false);
  // No inline script, no card fields anywhere.
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(res.text), false);
  assert.equal(/<input|<form|cardnumber|cvv/i.test(res.text), false);
});

test('page: a ?t= query is not read (same shell, whatever it holds); bad id -> friendly 404; no secret -> 503', async () => {
  const a = app();
  const plain = await request(a).get(`/agenpas/p/${PID}`);
  for (const q of [token(), token({ now: NOW - 31 * 60_000 }), 'v1.forged.sig']) {
    const withQuery = await request(a).get(`/agenpas/p/${PID}?t=${q}`);
    assert.equal(withQuery.status, 200);
    assert.equal(withQuery.text, plain.text);
    assert.equal(withQuery.text.includes(q), false);
  }
  const badId = await request(a).get('/agenpas/p/not_an_id');
  assert.equal(badId.status, 404);
  assert.match(badId.text, /isn&#39;t valid|isn't valid/);
  const noSecret = await request(app({ env: { ...ENV_ON, AGENPAS_LINK_SECRET: '' } })).get(`/agenpas/p/${PID}`);
  assert.equal(noSecret.status, 503);
});

test('repeated crawler HEAD and GET requests for Review and pay leave the buyer link usable and consent untouched', async () => {
  const reader = recordingReader();
  let writes = 0;
  const a = express();
  a.use(createAgenpasRouter({ reader, consentWriter: { async record() { writes++; } },
    env: ENV_ON, now: () => NOW }));
  const { url } = mintAgenpasLink({ ...CLAIMS, env: ENV_ON, now: NOW,
    preview: { merchant: 'shop.example', quantity: 1, step: 'pay' } });
  const link = new URL(url);
  const path = link.pathname + link.search;
  for (const method of ['head', 'get', 'get']) {
    const page = await request(a)[method](path).set('User-Agent', 'Applebot/0.1');
    assert.equal(page.status, 200);
    if (method === 'head') continue;
    assert.ok(page.text.includes('<meta property="og:description" content="Review and pay">'));
    assert.ok(page.text.includes(`<meta property="og:image" content="${AUD}/agenpas/assets/agenpaz-card-pay-white-1200x630.png">`));
    assert.ok(page.text.includes('<meta property="og:title" content="shop.example · 1 item">'));
  }
  assert.equal(reader.calls.length, 0);
  const grant = new URLSearchParams(link.hash.slice(1)).get('t');
  assert.equal((await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', grant)).status, 200);
  assert.equal(reader.calls.length, 1);
  assert.equal(writes, 0);
});

test('chat previews share only the purchase summary and tapping still opens the buyer checkout', async () => {
  for (const [price, expected] of [
    [{ totalMinor: 8400, currency: 'USD' }, 'Acme &amp; Co · 2 items · $84.00'],
    [{}, 'Acme &amp; Co · 2 items'],
  ]) {
    const reader = recordingReader();
    const a = app({ reader });
    const preview = { merchant: 'Acme & Co', quantity: 2, ...price };
    const { url } = mintAgenpasLink({ ...CLAIMS, env: ENV_ON, now: NOW, preview });
    const link = new URL(url);
    const path = link.pathname + link.search;
    const card = await request(a).get(path);
    assert.equal(card.status, 200);
    // iMessage shows the title but never the description: the purchase is the title, the step the picture.
    assert.ok(card.text.includes(`<meta property="og:title" content="${expected}">`));
    assert.ok(card.text.includes('<meta property="og:description" content="Review your purchase">'));
    assert.ok(card.text.includes(`<meta property="og:image" content="${AUD}/agenpas/assets/agenpaz-card-review-white-1200x630.png">`));
    assert.ok(card.text.includes('<meta name="twitter:card" content="summary_large_image">'));
    assert.equal(card.headers['cache-control'], 'no-store');
    for (const value of [CLAIMS.userRef, CLAIMS.agentId, PID, link.searchParams.get('preview')]) {
      assert.ok(value && !card.text.includes(value));
    }
    const api = `/agenpas/api/p/${PID}`;
    assert.notEqual((await request(a).get(api).set('X-Agenpas-Link', link.searchParams.get('preview'))).status, 200);
    assert.equal(reader.calls.length, 0, 'previewing never reads or acts on the purchase');
    const buyerToken = new URLSearchParams(link.hash.slice(1)).get('t');
    assert.equal((await request(a).get(api).set('X-Agenpas-Link', buyerToken)).status, 200);
    assert.equal(reader.calls.length, 1);
  }
});

test('the chat card head carries exactly the design kit\'s tags and the step\'s unchanged artwork', async () => {
  const { url } = mintAgenpasLink({ ...CLAIMS, env: ENV_ON, now: NOW,
    preview: { merchant: 'shop.example', quantity: 2, totalMinor: 8400, currency: 'USD', step: 'approve' } });
  const link = new URL(url);
  const a = app();
  const page = await request(a).get(link.pathname + link.search);
  assert.equal(page.status, 200);
  // The design kit's LinkPreview component, tag for tag and in its order, plus the page title and the favicon.
  assert.deepEqual(page.text.match(/<title>[^<]*<\/title>|<meta (?:property="og:|name="twitter:)[^>]*>|<link rel="icon"[^>]*>/g), [
    '<title>Review your purchase on AgenPaz</title>',
    '<meta property="og:site_name" content="AgenPaz">',
    '<meta property="og:title" content="shop.example · 2 items · $84.00">',
    '<meta property="og:description" content="Approve your purchase">',
    `<meta property="og:image" content="${AUD}/agenpas/assets/agenpaz-card-approve-white-1200x630.png">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="Approve your purchase. AgenPaz secure checkout, started in chat.">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<link rel="icon" type="image/svg+xml" href="/agenpas/assets/agenpaz-mark-light.svg">',
  ]);
  // Each step's picture is the kit's artwork, byte for byte. New artwork gets a new file name (the kit's rule), and
  // its hash here with it; earlier artwork moves to the legacy list below.
  const pictures = {
    'agenpaz-card-review-white-1200x630.png': '7ac87b05e6e0b1b532ac3a07a99065c7f07e4124955714c9c9adbda5f07b57e0',
    'agenpaz-card-approve-white-1200x630.png': '77dc2c15033577109c2e5d37bef9ff19cfcb44b2dc23a074b113359f4e7c431c',
    'agenpaz-card-add-card-white-1200x630.png': '9075a044891b107b76a259033fb677c107e812e4af7fe6ff722ccc41c09cca67',
    'agenpaz-card-address-white-1200x630.png': 'd9eb46176a2bf9f507cb5ac905596767aae8d8d6395c9156ddae90c243ed9c05',
    'agenpaz-card-bank-white-1200x630.png': 'd8257454355dac0581c3b15c929ac3e9d8c8659ea80b788c8bd05c5501583f01',
    'agenpaz-card-pay-white-1200x630.png': 'cdfa2c6a1fb7396f19a27560483071011d6ec6f1258363f15c5e819066213abe',
    'agenpaz-card-done-white-1200x630.png': '9240202832e8faf608b1830403732dcc0a14d42c0498bb488c79aa1ea3a416ea',
  };
  assert.deepEqual(Object.keys(pictures).sort(), [...CARD_FILES].sort());
  for (const [name, sha256] of Object.entries(pictures)) {
    const image = await request(a).get('/agenpas/assets/' + name);
    assert.equal(image.status, 200, name);
    assert.ok(Buffer.isBuffer(image.body));
    assert.equal(crypto.createHash('sha256').update(image.body).digest('hex'), sha256, name);
  }
  // The 12-12 picture and the light teal step cards of 12-15 stay, byte for byte, for cards already posted (no new
  // link names them); the paper one is gone.
  const legacyPictures = {
    'agenpaz-link-preview-1200x630-white.png': '34fa59d2e9b2b7c20511882734bb7d62d21388426d45553883a4e83d506681ee',
    'agenpaz-card-review-1200x630.png': '10b28d1c070a932d1eb02000e9e61100e639e0c8bd85a822678c828c695ed1f7',
    'agenpaz-card-approve-1200x630.png': 'a13543ba3e6f4ee5a938091990b031ee1dac447159470b11d87bb9968bdc48c4',
    'agenpaz-card-add-card-1200x630.png': '378d6ad4ef10732ce394f52f08f33294f013e55244209747703130d6604bcb42',
    'agenpaz-card-address-1200x630.png': 'ada4eec6fa248af2fbc8fc9950038a2a28092bfade47bea9434b724cb06d81af',
    'agenpaz-card-bank-1200x630.png': '0e6914fdfc2d9c5a454c9f58091e32c29cc0c7537345ffe662a193f189829b66',
    'agenpaz-card-pay-1200x630.png': '4ca613835391ad65322b27e1a11fc78543ce04444dae2c199acdd5f9eaf84983',
    'agenpaz-card-done-1200x630.png': '8d2f125d3c6b611c9fec3a6512c090c124545b04353607529f2ee2c020dc109e',
  };
  assert.deepEqual([...LEGACY_FILES].sort(), Object.keys(legacyPictures).sort());
  for (const [name, sha256] of Object.entries(legacyPictures)) {
    const legacy = await request(a).get('/agenpas/assets/' + name);
    assert.equal(legacy.status, 200, name);
    assert.equal(crypto.createHash('sha256').update(legacy.body).digest('hex'), sha256, name);
    assert.ok(!page.text.includes(name), name);
  }
  assert.ok(!page.text.includes('agenpaz-link-preview'));
  assert.equal((await request(a).get('/agenpas/assets/agenpaz-link-preview-1200x630.png')).status, 404);
});

test('each step gets its own picture and words; an unknown step, or no preview, the general card', async () => {
  const a = app();
  const head = async (preview) => {
    const { url } = mintAgenpasLink({ ...CLAIMS, env: ENV_ON, now: NOW, ...(preview ? { preview } : {}) });
    const link = new URL(url);
    const page = await request(a).get(link.pathname + link.search);
    assert.equal(page.status, 200);
    const tag = (re) => page.text.match(re)?.[1];
    return {
      title: tag(/<meta property="og:title" content="([^"]*)">/),
      description: tag(/<meta property="og:description" content="([^"]*)">/),
      image: tag(/<meta property="og:image" content="[^"]*\/agenpas\/assets\/([^"]*)">/),
      alt: tag(/<meta property="og:image:alt" content="([^"]*)">/),
    };
  };
  for (const [step, words] of [
    ['review', 'Review your purchase'], ['approve', 'Approve your purchase'], ['add-card', 'Add a card'],
    ['address', 'Where should we send it?'], ['bank', 'Confirm with your bank'], ['pay', 'Review and pay'],
    ['done', 'Your order is placed'],
  ]) {
    assert.deepEqual(await head({ merchant: 'shop.example', quantity: 1, step }), {
      title: 'shop.example · 1 item', description: words, image: `agenpaz-card-${step}-white-1200x630.png`,
      alt: `${words}. AgenPaz secure checkout, started in chat.`,
    }, step);
  }
  for (const step of ['unknown', 'Approve', '__proto__', 'toString', 42, null]) {
    assert.equal((await head({ merchant: 'shop.example', quantity: 1, step })).image, 'agenpaz-card-review-white-1200x630.png', String(step));
  }
  assert.deepEqual(await head(null), {
    title: 'Review your purchase on AgenPaz', description: undefined, image: 'agenpaz-card-review-white-1200x630.png',
    alt: 'Review your purchase. AgenPaz secure checkout, started in chat.',
  });
});

test('the card title escapes a double quote and an ampersand in its attribute', async () => {
  const { url } = mintAgenpasLink({ ...CLAIMS, env: ENV_ON, now: NOW, preview: { merchant: 'Shop "One" & Co', quantity: 2 } });
  const link = new URL(url);
  const page = await request(app()).get(link.pathname + link.search);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('<meta property="og:title" content="Shop &quot;One&quot; &amp; Co · 2 items">'));
  assert.ok(!page.text.includes('"One"'));
});

test('a fresh fetch at the quote deadline drops the price and the approval card while a tap still opens the buyer purchase', async () => {
  const deadline = NOW + 5 * 60_000 + 123;
  const { url, expiresAt } = mintAgenpasLink({
    ...CLAIMS, env: ENV_ON, now: NOW,
    preview: { merchant: 'Example Store', quantity: 2, totalMinor: 8400, currency: 'USD', quoteExpiresAtMs: deadline, step: 'approve' },
  });
  const link = new URL(url);
  const path = link.pathname + link.search;
  const reader = recordingReader();
  let clock = deadline - 1;
  const a = app({ reader, now: () => clock });
  // The card's purchase line (its title) and its picture.
  const description = async () => {
    const response = await request(a).get(path);
    assert.equal(response.status, 200);
    const title = response.text.match(/<meta property="og:title" content="([^"]*)">/)?.[1];
    const image = response.text.match(/agenpaz-card-([a-z-]+)-white-1200x630\.png/)?.[1];
    return title === 'Review your purchase on AgenPaz' ? undefined : `${title} | ${image}`;
  };
  assert.equal(await description(), 'Example Store · 2 items · $84.00 | approve');
  clock = deadline;
  // The quote it named is gone: no price, and the general card in place of "Approve your purchase".
  assert.equal(await description(), 'Example Store · 2 items | review');
  clock = expiresAt * 1000 - 1;
  assert.equal(await description(), 'Example Store · 2 items | review');
  assert.equal(reader.calls.length, 0);
  const buyer = new URLSearchParams(link.hash.slice(1)).get('t');
  assert.equal((await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', buyer)).status, 200);
  clock = expiresAt * 1000;
  assert.equal(await description(), undefined);
});

test('legacy, expired and invalid preview URLs still return the branded shell without a purchase summary', async () => {
  const { url } = mintAgenpasLink({
    ...CLAIMS, env: ENV_ON, now: NOW - 31 * 60_000, preview: { merchant: 'Expired Store', quantity: 2 },
  });
  const expired = new URL(url);
  for (const query of ['', '?preview=invalid', expired.search]) {
    const result = await request(app()).get(expired.pathname + query);
    assert.equal(result.status, 200);
    assert.ok(result.text.includes('property="og:title"'));
    assert.ok(result.text.includes('property="og:image"'));
    assert.ok(!result.text.includes('og:description'));
    assert.ok(!result.text.includes('Expired Store'));
  }
});

test('assets: served same-origin with nosniff; the script builds DOM without innerHTML and has no card fields', async () => {
  const js = await request(app()).get('/agenpas/assets/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);
  assert.equal(js.headers['x-content-type-options'], 'nosniff');
  const src = js.text;
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(src), false);
  // The only inputs are the shipping-address fields: never a card field (no cc-* autofill, no card / CVV / expiry
  // field or label), and the form posts to nothing but this page's own address route.
  assert.equal(/cc-(?:number|exp|csc|name|type)|['"](?:cardNumber|card_number|cvv|cvv2|cvc|expiry|exp_month|exp_year|pan)['"]|security code/i.test(src), false);
  // The form's fields are exactly the address fields.
  const fieldBlock = /var ADDRESS_ORDER = \[([^\]]+)\]/.exec(src);
  assert.deepEqual(fieldBlock[1].split(',').map((x) => x.trim().replace(/'/g, '')),
    ['email', 'firstName', 'lastName', 'phone', 'addressLine1', 'addressLine2', 'city', 'region', 'postalCode', 'country']);
  // Four inputs: the address field, the consent checkbox (gw#2605), the card choice's radio, whose value is a card's
  // per-purchase handle (never card data), and the in-app sheet's READ-ONLY link field (this page's own link, to copy).
  assert.equal((src.match(/el\('input'/g) || []).length, 4);
  assert.match(src, /var input = el\('input'\);\s*input\.type = 'text';\s*input\.readOnly = true;/);
  assert.match(src, /input\.type = 'checkbox'/);
  assert.match(src, /radio\.type = 'radio';\s*radio\.name = 'card';\s*radio\.value = c\.handle;/);
  assert.equal(/textarea/.test(src), false);
  assert.equal(/https?:\/\/(?!\/)/.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), false, 'no absolute URLs (no CDN, no third party)');
  // The token: read from the fragment, the fragment cleared, sent only as the header; the query is never read,
  // and an expired / invalid link is shown from the API's 410 / 404.
  assert.match(src, /location\.hash/);
  assert.match(src, /history\.replaceState/);
  assert.match(src, /'X-Agenpas-Link': token/);
  assert.equal(/location\.search\)\.get|searchParams\.get\('t'\)/.test(src), false);
  // The one query value the page reads is the agent's in-app marker (display only), never a token.
  assert.deepEqual(src.match(/location\.search[^;]*/g), [
    'location.search)', // kept in the address bar when the fragment is cleared (history.replaceState)
    "location.search || '')).get('in_app') === '1'",
  ]);
  assert.equal(/'\/agenpas\/api\/p\/' \+ match\[1\] \+ '\?/.test(src), false);
  assert.match(src, /r\.status === 410/);
  assert.match(src, /r\.status === 404/);
  const css = await request(app()).get('/agenpas/assets/app.css');
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  assert.doesNotMatch(css.text, /@import/i);
  assert.deepEqual(css.text.match(/url\([^)]*\)/gi), ['url("/agenpas/assets/HankenGrotesk-Variable.woff2")']);
  // In the header, brand colour marks only the Secure label (design kit, CheckoutHeader): no decoration uses it.
  const brandRules = [...css.text.matchAll(/([^{}]+)\{[^}]*var\(--header-brand\)/g)].map((m) => m[1].trim());
  assert.deepEqual(brandRules, ['.checkout-secure']);
});

test('assets: the served app.js is the shared money formatter, then the page script', async () => {
  // app.js reads its formatter from window.agenpazFormatMoney, which only money.js defines; the router serves the two
  // as one script (loadAssets). The page tests run that same pair (agenpas_page_app.node.test.cjs, SRC), so this pins
  // the served bytes to it: without money.js in front, every checkout fails on its first amount.
  const dir = path.join(__dirname, '..', 'src', 'agenpas', 'assets');
  const expected = Buffer.concat([fs.readFileSync(path.join(dir, 'money.js')), Buffer.from('\n'), fs.readFileSync(path.join(dir, 'app.js'))]);
  const js = await request(app()).get('/agenpas/assets/app.js');
  assert.equal(js.status, 200);
  assert.ok(Buffer.from(js.text, 'utf8').equals(expected), 'served app.js = money.js + "\\n" + app.js');
  assert.match(expected.toString('utf8'), /window\.agenpazFormatMoney = formatPurchaseMoney[\s\S]*var money = window\.agenpazFormatMoney;/);
});

test('assets: the script, the style and the logos are sent compressed, as the browser asks; the font and the pictures are as they are', async () => {
  const dir = path.join(__dirname, '..', 'src', 'agenpas', 'assets');
  const file = (name) => fs.readFileSync(path.join(dir, name));
  const a = app();
  await assertPacked(a, { host: PUBLIC_HOST, path: '/agenpas/assets/app.js', file: Buffer.concat([file('money.js'), Buffer.from('\n'), file('app.js')]) });
  for (const name of ['app.css', 'agenpaz-lockup-light.svg', 'agenpaz-mark-dark.svg']) {
    await assertPacked(a, { host: PUBLIC_HOST, path: `/agenpas/assets/${name}`, file: file(name) });
  }
  for (const name of ['HankenGrotesk-Variable.woff2', SERVED_FILES[0]]) {
    const res = await fetchRaw(a, { host: PUBLIC_HOST, path: `/agenpas/assets/${name}`, accept: 'gzip, deflate, br' });
    assert.deepEqual([res.status, res.headers['content-encoding']], [200, undefined], name);
    assert.ok(res.bytes.equals(file(name)), name);
  }
});

test('checkout artwork uses its registered MIME type; only the share image allows cross-origin display', async () => {
  const a = app();
  for (const [name, mime] of [
    ['agenpaz-lockup-light.svg', 'image/svg+xml'], ['agenpaz-lockup-dark.svg', 'image/svg+xml'],
    ['agenpaz-mark-light.svg', 'image/svg+xml'], ['agenpaz-mark-dark.svg', 'image/svg+xml'],
    ['HankenGrotesk-Variable.woff2', 'font/woff2'], ...SERVED_FILES.map((file) => [file, 'image/png']),
  ]) {
    const res = await request(a).get('/agenpas/assets/' + name);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers['content-type'].split(';')[0], mime);
    assert.equal(res.headers['cross-origin-resource-policy'], mime === 'image/png' ? 'cross-origin' : 'same-origin');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    if (mime === 'image/png') {
      assert.equal(res.body.subarray(1, 4).toString(), 'PNG');
      assert.equal(res.body.readUInt32BE(16), 1200);
      assert.equal(res.body.readUInt32BE(20), 630);
    }
  }
});

// ---- the API ---------------------------------------------------------------------------------------------------

test('api: a valid link in the header reads for the token\'s owner and answers the safe projection', async () => {
  const reader = recordingReader();
  const a = app({ reader });
  const viaHeader = await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(viaHeader.status, 200);
  assert.equal(viaHeader.headers['cache-control'], 'no-store');
  assert.equal(viaHeader.body.screen, 'add_card');
  assert.equal(viaHeader.body.action.url, 'https://pay.partner.example/bind?s=1');
  const text = JSON.stringify(viaHeader.body);
  for (const leaked of ['pp_aaaaaaaaaaaaaaaaaaaaaaaa', 'owner-hash-fixture', 'rail_managed', CLAIMS.agentId, CLAIMS.userRef]) {
    assert.equal(text.includes(leaked), false, leaked);
  }
  // A token in the query is never read: tokens travel only in the header, never in a logged URL.
  const viaQuery = await request(a).get(`/agenpas/api/p/${PID}?t=${token()}`);
  assert.equal(viaQuery.status, 404);
  assert.equal(viaQuery.body.error, 'link_invalid');
  assert.deepEqual(reader.calls.map((c) => [c.purchaseId, c.agentId, c.userRef]), [[PID, CLAIMS.agentId, CLAIMS.userRef]]);
});

test('api: the reconciliation hold applies only while the product-link path is on; off, a held body reads as before', async () => {
  const URL_ON = { AGENT_PURCHASE_LINK_ENABLED: 'yes', ORCHESTRATED_PURCHASE_TOOL_ENABLED: 'true', AGENT_PURCHASE_ORDER_READ_ENABLED: 'on' };
  for (const extra of [{ reconciliation_required: true }, { retry_allowed: false }, { detail: { ...body().detail, retry_allowed: false } }]) {
    const held = body('needs_payment_method', extra);
    const plain = (await request(app({ reader: recordingReader({ kind: 'accepted', purchase: body() }) }))
      .get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token())).body;
    // Off (unset, or only some of the three dials): byte-identical to the same body without the hold fields.
    for (const env of [ENV_ON, { ...ENV_ON, AGENT_PURCHASE_LINK_ENABLED: '1' },
      { ...ENV_ON, ...URL_ON, ORCHESTRATED_PURCHASE_TOOL_ENABLED: '0' }, { ...ENV_ON, ...URL_ON, AGENT_PURCHASE_LINK_ENABLED: 'off' }]) {
      const off = await request(app({ env, reader: recordingReader({ kind: 'accepted', purchase: held }) }))
        .get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
      assert.equal(off.status, 200);
      assert.deepEqual(off.body, plain);
      assert.equal(off.body.screen, 'add_card');
    }
    // On: poll only, no step.
    const on = await request(app({ env: { ...ENV_ON, ...URL_ON }, reader: recordingReader({ kind: 'accepted', purchase: held }) }))
      .get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
    assert.equal(on.body.screen, 'outcome_unknown');
    assert.equal(on.body.action, null);
    assert.equal(on.body.terminal, false);
  }
  assert.equal(config.urlPurchaseEnabled({}), false);
  assert.equal(config.urlPurchaseEnabled(URL_ON), true);
});

test('api: refused links never reach the reader', async () => {
  const reader = recordingReader();
  const a = app({ reader });
  assert.equal((await request(a).get(`/agenpas/api/p/${PID}`)).status, 404);
  assert.equal((await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', 'v1.a.b')).body.error, 'link_invalid');
  const expired = await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token({ now: NOW - 31 * 60_000 }));
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error, 'link_expired');
  assert.equal(reader.calls.length, 0);
});

test('api: reader outcomes map to 404 not_found and 503 unavailable (with Retry-After); a throw is unavailable', async () => {
  const notFound = await request(app({ reader: recordingReader({ kind: 'not_found' }) })).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(notFound.status, 404);
  assert.deepEqual(notFound.body, { error: 'not_found' });
  const down = await request(app({ reader: recordingReader({ kind: 'unavailable', code: 'timeout' }) })).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(down.status, 503);
  assert.equal(down.body.error, 'unavailable');
  assert.ok(down.headers['retry-after']);
  const threw = await request(app({ reader: { read: async () => { throw new Error('Traceback: boom at /srv/x.py'); } } }))
    .get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(threw.status, 503);
  assert.equal(threw.text.includes('Traceback'), false);
});

test('api: hosted pages are refused unless the gateway allowlist names their host (default empty)', async () => {
  const res = await request(app({ env: { ...ENV_ON, AGENPAS_HOSTED_HOSTS: '' } })).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(res.status, 200);
  assert.equal(res.body.screen, 'add_card');
  assert.equal(res.body.action, null);
});

test('embed flag: the API marks actions for framing and the page CSP allows exactly the allowlisted hosts', async () => {
  const env = { ...ENV_ON, AGENPAS_EMBED_HOSTED_PAGES: '1' };
  const page = await request(app({ env })).get(`/agenpas/p/${PID}`);
  assert.match(page.headers['content-security-policy'], /frame-src https:\/\/pay\.partner\.example(;|$)/);
  assert.match(page.headers['permissions-policy'], /publickey-credentials-get=\("https:\/\/pay\.partner\.example"\)/);
  const api = await request(app({ env })).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(api.body.action.open_mode, 'embed');
});

// ---- dev fixtures ----------------------------------------------------------------------------------------------

test('dev fixtures: off a dev machine the fixture mode cannot arm, whatever its flag says', () => {
  const on = { AGENPAS_DEV_FIXTURES: '1' };
  assert.equal(config.devFixturesEnabled(on), true);
  for (const managed of [{ K_SERVICE: 'gateway' }, { K_REVISION: 'gateway-001' }, { RAILWAY_ENVIRONMENT: 'staging' },
    { NODE_ENV: 'production' }, { PIVOTA_ENV: 'production' }]) {
    assert.equal(config.devFixturesEnabled({ ...on, ...managed }), false, JSON.stringify(managed));
  }
});

test('dev fixtures: /agenpas/dev/start mints a fixture link locally and is a plain 404 on a managed platform', async () => {
  const local = { ...ENV_ON, AGENPAS_DEV_FIXTURES: '1', AGENPAS_PUBLIC_BASE_URL: 'http://localhost:4000' };
  const reader = recordingReader();
  const a = app({ env: local, reader });
  const lo = (req) => req.set('Host', 'localhost:4000');
  const start = await lo(request(a).get('/agenpas/dev/start?scenario=happy'));
  assert.equal(start.status, 302);
  const loc = new URL(start.headers.location, 'http://localhost');
  assert.equal(loc.pathname, `/agenpaz/p/${SCENARIOS.happy.id}`);
  assert.equal(loc.search, '');
  const api = await lo(request(a).get(`/agenpas/api/p/${SCENARIOS.happy.id}`)).set('X-Agenpas-Link', new URLSearchParams(loc.hash.slice(1)).get('t'));
  assert.equal(api.status, 200);
  assert.equal(api.body.product_name, 'Sample Lip Gloss');
  assert.equal(JSON.stringify(api.body).includes('fixture-owner-hash'), false);
  assert.equal(reader.calls.length, 0, 'the backend reader is not used in fixture mode');

  // A managed platform: the fixture flag is inert, and localhost is no base URL there, so a deploy names its host.
  const deployed = app({ env: { ...local, AGENPAS_PUBLIC_BASE_URL: AUD, K_SERVICE: 'gateway' }, reader });
  const refused = await request(deployed).get('/agenpas/dev/start?scenario=happy');
  assert.equal(refused.status, 404);
  assert.equal(refused.body.error, 'NOT_FOUND');
  // And a link for a fixture id goes to the REAL reader there.
  const t = mintLinkToken({ purchaseId: SCENARIOS.happy.id, agentId: 'a', userRef: 'u', aud: AUD, secret: SECRET, now: NOW });
  await request(deployed).get(`/agenpas/api/p/${SCENARIOS.happy.id}`).set('X-Agenpas-Link', t);
  assert.equal(reader.calls.length, 1);
});

test('dev fixtures: on a dev machine but a non-loopback Host, /agenpas/dev/* is not served and the real reader answers', async () => {
  const reader = recordingReader();
  const a = app({ env: { ...ENV_ON, AGENPAS_DEV_FIXTURES: '1' }, reader });
  const refused = await request(a).get('/agenpas/dev/start?scenario=happy');
  assert.equal(refused.body.error, 'NOT_FOUND');
  const t = mintLinkToken({ purchaseId: SCENARIOS.happy.id, agentId: 'a', userRef: 'u', aud: AUD, secret: SECRET, now: NOW });
  await request(a).get(`/agenpas/api/p/${SCENARIOS.happy.id}`).set('X-Agenpas-Link', t);
  assert.equal(reader.calls.length, 1);
});

// ---- abuse valves ----------------------------------------------------------------------------------------------

test('api: one link token over its bucket gets 429 with Retry-After; another token is unaffected', async () => {
  const reader = recordingReader();
  const a = app({ reader, limits: { token: { capacity: 3, refillPerSecond: 0.0001 }, ip: { capacity: 1000 } } });
  const t1 = token();
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', t1)).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  const limited = await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', t1);
  assert.equal(limited.body.error, 'rate_limited');
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  assert.equal((await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token())).status, 200);
});

test('api: one client IP over its bucket gets 429 before any token is checked', async () => {
  const reader = recordingReader();
  const a = app({ reader, limits: { ip: { capacity: 2, refillPerSecond: 0.0001 } } });
  const ip = (req) => req.set('X-Forwarded-For', '203.0.113.7, 198.51.100.1');
  assert.equal((await ip(request(a).get(`/agenpas/api/p/${PID}`)).set('X-Agenpas-Link', 'v1.junk.junk')).status, 404);
  assert.equal((await ip(request(a).get(`/agenpas/api/p/${PID}`)).set('X-Agenpas-Link', token())).status, 200);
  const third = await ip(request(a).get(`/agenpas/api/p/${PID}`)).set('X-Agenpas-Link', token());
  assert.equal(third.status, 429);
  assert.ok(third.headers['retry-after']);
  // Another client is unaffected.
  const other = await request(a).get(`/agenpas/api/p/${PID}`).set('X-Forwarded-For', '203.0.113.99, 198.51.100.1').set('X-Agenpas-Link', token());
  assert.equal(other.status, 200);
});

test('api: fifty buyers behind one address read at the pace of a purchase, and none is refused', async () => {
  let clock = NOW;
  const a = app({ now: () => clock });
  const links = Array.from({ length: 50 }, () => token());
  for (let t = 0; t < 20; t += 1) { // each page every two seconds
    const from = (t % 2) * 25;
    const codes = await Promise.all(links.slice(from, from + 25).map(async (l) => (await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', l)).status));
    assert.deepEqual([...new Set(codes)], [200], `second ${t}`);
    clock += 1000;
  }
});

test('api: a read is dropped from memory when its second is up, not only called stale (a body can hold an address)', async () => {
  const drops = [];
  const calls = [];
  const reader = { async read(claims) { calls.push(claims); return { kind: 'accepted', purchase: body() }; } };
  const a = app({ reader, now: () => NOW, dropLater: (fn, ms) => drops.push([fn, ms]) });
  const get = () => request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  await get();
  await get();
  assert.equal(calls.length, 1);
  assert.deepEqual(drops.map((d) => d[1]), [1000], 'one timer per read');
  drops[0][0]();
  await get(); // the clock did not move: only the drop makes this a new read
  assert.equal(calls.length, 2);
  drops[0][0](); // an old read's timer never drops a newer one
  await get();
  assert.equal(calls.length, 2);
  // A read that failed is dropped the same way.
  const failed = [];
  const b = app({ reader: { async read() { throw new Error('x'); } }, now: () => NOW, dropLater: (fn, ms) => failed.push(ms) });
  await request(b).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.deepEqual(failed, [1000]);
});

test('api: concurrent and repeated reads of one purchase share ONE backend read for ~1 s', async () => {
  let clock = NOW;
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const reader = { async read(claims) { calls.push(claims); await gate; return { kind: 'accepted', purchase: body() }; } };
  const a = app({ reader, now: () => clock });
  const pending = [1, 2, 3, 4].map(() => request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token()));
  await new Promise((r) => setTimeout(r, 50));
  release();
  const answers = await Promise.all(pending);
  assert.deepEqual(answers.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(calls.length, 1, 'single-flight');
  clock += 750;
  await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(calls.length, 1, 'cached within 1 s');
  clock += 500;
  await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token());
  assert.equal(calls.length, 2, 'read again after 1 s');
  // Another agent's link for the same purchase is its own read.
  await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token({ agentId: 'agent_fixture_2' }));
  assert.equal(calls.length, 3);
});

test('refusal logs are sampled: the first 5 per reason per minute, then a count; never the token', async () => {
  let clock = NOW;
  const lines = [];
  const logger = { info: (o) => lines.push(o), warn: (o) => lines.push(o) };
  const a = app({ logger, now: () => clock, limits: { ip: { capacity: 1000 } } });
  for (let i = 0; i < 12; i += 1) await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', `v1.forged${i}.sig`);
  const refused = lines.filter((l) => l.outcome === 'refused' && l.reason === 'bad_signature');
  assert.equal(refused.length, 5);
  clock += 61_000;
  await request(a).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', 'v1.forged.sig');
  const summary = lines.find((l) => l.outcome === 'refused_suppressed');
  assert.equal(summary.suppressed, 7);
  assert.equal(JSON.stringify(lines).includes('forged'), false);
  assert.equal(JSON.stringify(lines).includes(PID), false);
});

test('api: an expired link answers 410 with the configured lifetime for the page\'s copy', async () => {
  const res = await request(app({ env: { ...ENV_ON, AGENPAS_LINK_TTL_SECONDS: '600' } })).get(`/agenpas/api/p/${PID}`)
    .set('X-Agenpas-Link', token({ now: NOW - 31 * 60_000 }));
  assert.equal(res.status, 410);
  assert.deepEqual(res.body, { error: 'link_expired', link_ttl_minutes: 10 });
});

test('api: a token minted for another public origin is refused', async () => {
  const res = await request(app()).get(`/agenpas/api/p/${PID}`).set('X-Agenpas-Link', token({ aud: 'https://elsewhere.example' }));
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'link_invalid');
});

// ---- the backend reader ----------------------------------------------------------------------------------------

function stubFetch(answer) {
  const calls = [];
  async function fetchImpl(url, init) {
    calls.push({ url, init });
    if (answer instanceof Error) throw answer;
    const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
    return { status: answer.status, text: async () => text };
  }
  return { calls, fetchImpl };
}

test('reader: one GET to the internal route with the internal key and the token\'s owner; no redirects', async () => {
  const stub = stubFetch({ status: 200, body: body() });
  const reader = createBackendPurchaseReader({ baseUrl: 'https://backend.internal.example/', internalKey: () => 'internal-key-fixture', fetchImpl: stub.fetchImpl });
  const out = await reader.read({ ...CLAIMS, iat: 1, exp: 2 });
  assert.equal(out.kind, 'accepted');
  assert.equal(stub.calls.length, 1);
  const [{ url, init }] = stub.calls;
  assert.equal(url, `https://backend.internal.example${INTERNAL_PURCHASES_PATH}/${PID}`);
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['X-Internal-Key'], 'internal-key-fixture');
  assert.equal(init.headers['X-Agenpas-Agent-Id'], CLAIMS.agentId);
  assert.equal(init.headers['X-Agenpas-Agent-User-Ref'], CLAIMS.userRef);
  assert.equal(init.headers['X-API-Key'], undefined);
});

test('reader: outcomes (not found, mismatched body, 5xx, transport, unconfigured) never throw', async () => {
  const mk = (answer, key = 'k') => createBackendPurchaseReader({ baseUrl: 'https://backend.internal.example', internalKey: () => key, fetchImpl: stubFetch(answer).fetchImpl });
  assert.deepEqual(await mk({ status: 404, body: { detail: { error: 'purchase_not_found' } } }).read(CLAIMS), { kind: 'not_found' });
  assert.equal((await mk({ status: 200, body: { ...body(), purchase_id: 'pp_bbbbbbbbbbbbbbbbbbbbbbbb', rail_purchase_id: 'ap_ffffffffffffffffffffffff' } }).read(CLAIMS)).kind, 'unavailable');
  assert.deepEqual(await mk({ status: 404, body: { error: 'not_available' } }).read(CLAIMS), { kind: 'unavailable', code: 'not_available' });
  assert.equal((await mk({ status: 503, body: 'Traceback…' }).read(CLAIMS)).code, 'http_503');
  assert.equal((await mk(new TypeError('fetch failed')).read(CLAIMS)).code, 'transport');
  assert.equal((await mk({ status: 200, body: body() }, '').read(CLAIMS)).code, 'unconfigured');
  assert.deepEqual(await mk({ status: 200, body: body() }).read({ ...CLAIMS, purchaseId: 'bad' }), { kind: 'not_found' });
});
