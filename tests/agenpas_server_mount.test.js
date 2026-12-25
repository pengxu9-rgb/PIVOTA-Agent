// AgenPas mounted in the real gateway app (src/server.js; docs/agenpas.md). Dark by default: every /agenpas path
// answers exactly what an unknown path answers. Lit with dev fixtures (local only): the page, its assets and its API
// answer, and nothing reaches the backend. Loopback only.
const http = require('node:http');
const net = require('node:net');
const supertest = require('supertest');

// Each request gets its own server listening on 127.0.0.1, on a port the OS picks for IPv4. supertest's own
// `listen(0)` binds the IPv6 wildcard and then connects to 127.0.0.1, which on a busy machine can reach ANOTHER
// process that holds the same port number on IPv4 (seen here as a stray 404 'not found', or a page this app never
// served). Same chaining as supertest: request(app).get(p).set(...).send(...), awaited. Closed after each test.
const servers = [];
function listening(app) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(app);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { servers.push(srv); resolve(srv); });
  });
}
function request(app) {
  const verb = (method) => (path) => {
    const steps = [];
    const chain = {
      set(...x) { steps.push(['set', x]); return chain; },
      send(...x) { steps.push(['send', x]); return chain; },
      then(onOk, onErr) {
        return listening(app).then((srv) => {
          let t = supertest(srv)[method](path);
          for (const [name, x] of steps) t = t[name](...x);
          return t;
        }).then(onOk, onErr);
      },
    };
    return chain;
  };
  return { get: verb('get'), post: verb('post'), options: verb('options') };
}
async function closeServers() {
  const open = servers.splice(0);
  await Promise.all(open.map((srv) => new Promise((resolve) => { srv.closeAllConnections(); srv.close(() => resolve()); })));
}

// RAW requests: the request line goes out byte for byte (supertest's URL handling would resolve dot segments and
// re-encode), which is what a path-traversal probe needs. Returns { status, headers, body }.
function rawRequest(app, requestText) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const socket = net.connect(server.address().port, '127.0.0.1');
      let buf = '';
      socket.on('data', (d) => { buf += d.toString('latin1'); });
      socket.on('end', () => {
        server.close();
        const [head, ...rest] = buf.split('\r\n\r\n');
        const lines = head.split('\r\n');
        const headers = {};
        for (const l of lines.slice(1)) {
          const i = l.indexOf(':');
          if (i > 0) headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim();
        }
        resolve({ status: Number((lines[0] || '').split(' ')[1]), headers, body: rest.join('\r\n\r\n') });
      });
      socket.on('error', (err) => { server.close(); reject(err); });
      socket.write(requestText);
    });
  });
}
const rawGet = (app, path, host, extra = '') => rawRequest(app, `GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${extra}Connection: close\r\n\r\n`);

// The reviewer's traversal probes (review round 2, P1-1) and their encoded variants.
const TRAVERSALS = [
  '/agenpas/..%2findex.html', '/agenpas/..%2F/', '/agenpas/..%2F', '/agenpas//..%2findex.html', '/agenpas/%2e%2e%2findex.html',
  '/agenpas/x/..%2f..%2findex.html', '/agenpas/p/..%2f..%2findex.html', '/agenpas/assets/..%2f..%2findex.html',
  '/agenpas/../index.html', '/agenpas/%2e%2e/index.html', '/agenpas/.%2e/index.html', '/agenpas/%2E%2E%2Findex.html',
  '/agenpas/..%5cindex.html', '/agenpas/..%5Cindex.html', '/agenpas/..\\index.html', '/agenpas/%252e%252e%252findex.html',
  '/agenpas/..%252findex.html', '/agenpas/./assets/app.js', '/agenpas/assets/app.js/', '/agenpas/assets//app.js',
  '/agenpas/..%2fhealth', '/agenpas/..%2fcatalog-image-cache%2fx', '/agenpas/..%2f..%2fpackage.json',
  '/agenpas/p/ap_000000000000000000000001%2f..%2f..%2findex.html', '/agenpas', '/agenpas/',
  // Encoded spellings of LEGITIMATE shapes: refused undecoded, so a decode-first refactor cannot slip (v3 P3-3).
  '/agenpas/assets/app%2ejs', '/agenpas/ass%65ts/app.js', '/agenpas/%61ssets/app.css', '/agenpas/api/p/ap_000000000000000000000001%00',
  '/agenpas/p/ap_00000000000000000000000%31', '/agenpas/p/.', '/agenpas/p/..',
];

const KEYS = [
  'AGENPAS_ENABLED', 'AGENPAS_LINK_SECRET', 'AGENPAS_PUBLIC_BASE_URL', 'AGENPAS_HOSTED_HOSTS', 'AGENPAS_DEV_FIXTURES',
  'AGENPAS_EMBED_HOSTED_PAGES', 'AGENPAS_LINK_TTL_SECONDS', 'AGENPAS_INTERNAL_READ_KEY', 'AGENPAS_COLLECT_SHIPPING',
  'AGENPAS_CONSENT_ENABLED', 'AGENPAS_LEGAL_HOSTS', 'AGENPAS_RAILS', 'AGENPAS_INTERNAL_CONSENT_KEY',
  'AGENPAS_CARD_PICKER_ENABLED',
  'AGENT_PRODUCT_SELECTION_ENABLED', 'AGENT_SELECTION_LINK_SECRET', 'AGENPAS_INTERNAL_SELECTION_KEY',
  'AGENT_PRODUCT_BASKET_ENABLED',
];
const PID = 'ap_000000000000000000000001';

describe('AgenPas routes in the gateway app', () => {
  let saved;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../src/auroraBff/routes', () => ({ mountAuroraBffRoutes: () => {}, __internal: {} }));
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
  });

  afterEach(async () => {
    await closeServers();
    jest.resetModules();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('dark by default: each AgenPas path answers like a path that never existed', async () => {
    const app = require('../src/server');
    const baseline = await request(app).get('/agenpas-path-that-never-existed');
    for (const p of [`/agenpaz/p/${PID}`, `/agenpas/p/${PID}`, `/agenpas/api/p/${PID}`, '/agenpas/assets/app.js', '/agenpas/dev/start', '/agenpaz/opening']) {
      const resp = await request(app).get(p);
      expect(resp.status).toBe(baseline.status);
      expect(resp.headers['content-type']).toBe(baseline.headers['content-type']);
      expect(resp.headers['content-security-policy']).toBe(baseline.headers['content-security-policy']);
      expect(resp.text.replace(p.split('?')[0], '<path>')).toBe(baseline.text.replace('/agenpas-path-that-never-existed', '<path>'));
    }
  });

  test('the page a window opens with is served on the AgenPas host only, at its one address, with no Cross-Origin-Opener-Policy', async () => {
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    const app = require('../src/server');
    const page = await request(app).get('/agenpaz/opening').set('Host', 'agenpas.example');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Getting the secure page ready…');
    expect(page.headers['cross-origin-opener-policy']).toBeUndefined();
    expect((await request(app).get('/agenpaz/opening').set('Host', 'other.example')).status).toBe(404);
    expect((await request(app).get('/agenpaz/opening/approval').set('Host', 'agenpas.example')).status).toBe(200);
    for (const p of ['/agenpaz/opening/', '/agenpaz/openin%67', '/agenpaz/opening/..%2findex.html', '/AGENPAZ/opening']) {
      const r = await rawGet(app, p, 'agenpas.example');
      expect([p, r.status]).toEqual([p, 404]);
    }
  });

  test('the AgenPas host admits exactly the registered assets and a chat preview link', async () => {
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    const app = require('../src/server');
    const { mintAgenpasLink } = require('../src/agenpas/link');
    // request() here has no HEAD; a chat app may send one before its GET.
    const fetchAs = (method, p) => (method === 'head'
      ? listening(app).then((srv) => supertest(srv).head(p).set('Host', 'agenpas.example'))
      : request(app).get(p).set('Host', 'agenpas.example'));
    const ASSETS = ['app.js', 'app.css', 'HankenGrotesk-Variable.woff2', 'agenpaz-lockup-light.svg', 'agenpaz-lockup-dark.svg',
      'agenpaz-mark-light.svg', 'agenpaz-mark-dark.svg',
      ...['review', 'approve', 'add-card', 'address', 'bank', 'pay', 'done']
        .flatMap((step) => [`agenpaz-card-${step}-white-1200x630.png`, `agenpaz-card-${step}-1200x630.png`]),
      'agenpaz-link-preview-1200x630-white.png'];
    for (const name of ASSETS) {
      for (const method of ['get', 'head']) {
        const res = await fetchAs(method, `/agenpas/assets/${name}`);
        expect([name, method, res.status, res.headers['x-agenpas-guard']]).toEqual([name, method, 200, undefined]);
      }
    }
    // Files in the folder that are not registered, and near-misses of registered names, stay at the front guard.
    for (const name of ['money.js', 'HankenGrotesk-OFL.txt', 'agenpaz-card-approve-1200x630.PNG', 'agenpaz-card-approve.png',
      'agenpaz-card-approve-white-1200x630.PNG', 'agenpaz-card-approve-white.png', 'agenpaz-card-unknown-white-1200x630.png',
      'agenpaz-card-unknown-1200x630.png', 'agenpaz-link-preview-1200x630-white.PNG', 'agenpaz-link-preview-1200x630.png', 'agenpaz-link-preview.svg']) {
      const res = await request(app).get(`/agenpas/assets/${name}`).set('Host', 'agenpas.example');
      expect([name, res.status, res.headers['x-agenpas-guard']]).toEqual([name, 404, 'front']);
    }
    // A chat app fetches the link without its fragment: the query passes the guard and the card carries the summary.
    const { url } = mintAgenpasLink({ purchaseId: PID, agentId: 'agent_mount', userRef: 'usr_mount',
      preview: { merchant: 'shop.example', quantity: 2, totalMinor: 12345, currency: 'COP', step: 'approve' } });
    const link = new URL(url);
    expect(link.search).toMatch(/^\?preview=p2\./);
    for (const method of ['get', 'head']) {
      const res = await fetchAs(method, link.pathname + link.search);
      expect([method, res.status, res.headers['x-agenpas-guard']]).toEqual([method, 200, undefined]);
      if (method === 'get') {
        // Intl puts a no-break space between the code and the amount.
        expect(res.text).toMatch(/<meta property="og:title" content="shop\.example · 2 items · COP\s123\.45">/);
        expect(res.text).toContain('<meta property="og:image" content="https://agenpas.example/agenpas/assets/agenpaz-card-approve-white-1200x630.png">');
      }
    }
  });

  test('the AgenPas host is exclusive: every non-AgenPas path is 404 there, and other hosts are unchanged', async () => {
    const app = require('../src/server');
    const OTHER_PATHS = ['/', '/index.html', '/health', '/api/merchant/disputes', '/mcp', '/agenpas/not-a-route'];
    const strip = (r) => ({ status: r.status, type: r.headers['content-type'], text: r.text });
    // Flag off first: the baseline for every host.
    const before = {};
    for (const host of ['agenpas.example', 'gateway.example']) {
      for (const p of OTHER_PATHS) before[`${host}${p}`] = strip(await request(app).get(p).set('Host', host));
    }
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    for (const p of OTHER_PATHS) {
      for (const method of ['get', 'post', 'options']) {
        const res = await request(app)[method](p).set('Host', 'agenpas.example');
        expect([p, method, res.status]).toEqual([p, method, 404]);
        expect(res.text.includes('Internal UI')).toBe(false);
        expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      }
    }
    // A non-GET on an AgenPas path, and a case variant, are refused there too.
    expect((await request(app).post('/agenpas/api/p/ap_000000000000000000000001').set('Host', 'agenpas.example')).status).toBe(404);
    expect((await request(app).get('/AGENPAS/assets/app.js').set('Host', 'agenpas.example')).status).toBe(404);
    // AgenPas itself still answers there.
    expect((await request(app).get('/agenpas/assets/app.js').set('Host', 'agenpas.example')).status).toBe(200);
    // Every other host: exactly what it answered with the flag off.
    for (const p of OTHER_PATHS) {
      const now = strip(await request(app).get(p).set('Host', 'gateway.example'));
      const then = before[`gateway.example${p}`];
      if (p === '/health') expect(now.status).toBe(then.status);
      else expect(now).toEqual(then);
    }
    // And with the flag off, the AgenPas host is an ordinary host again.
    delete process.env.AGENPAS_ENABLED;
    for (const p of OTHER_PATHS) {
      const now = strip(await request(app).get(p).set('Host', 'agenpas.example'));
      const then = before[`agenpas.example${p}`];
      if (p === '/health') expect(now.status).toBe(then.status);
      else expect(now).toEqual(then);
    }
    expect(before['agenpas.example/'].status).toBe(200);
  });

  describe('the AgenPas host, lit (review round 2)', () => {
    let app;
    beforeEach(() => {
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
      app = require('../src/server');
    });

    test.each(TRAVERSALS)('traversal %s on the AgenPas host: refused by the front guard, never the internal UI', async (p) => {
      for (const host of ['agenpas.example', 'AGENPAS.Example', 'agenpas.example:443', 'agenpas.example.', 'agenpas.example:8443']) {
        const res = await rawGet(app, p, host);
        expect([p, host, res.status]).toEqual([p, host, 404]);
        expect(res.body.includes('Internal UI')).toBe(false);
        expect(res.headers['x-agenpas-guard']).toBe('front');
        expect(res.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      }
    });

    test('an absolute-form request line is judged by its path and the Host header', async () => {
      const abs = await rawGet(app, 'http://x/agenpas/..%2findex.html', 'agenpas.example');
      expect(abs.status).toBe(404);
      expect(abs.headers['x-agenpas-guard']).toBe('front');
      const absOk = await rawGet(app, 'https://agenpas.example/agenpas/assets/app.js', 'agenpas.example');
      expect(absOk.status).toBe(200);
      const absRoot = await rawGet(app, 'http://gateway.example/', 'agenpas.example');
      expect(absRoot.status).toBe(404);
    });

    test('host variants of the AgenPas host get nothing but AgenPas (:443 and a trailing dot serve it; :8443 serves nothing)', async () => {
      for (const host of ['agenpas.example:443', 'agenpas.example.', 'AGENPAS.EXAMPLE']) {
        expect((await rawGet(app, '/', host)).status).toBe(404);
        expect((await rawGet(app, '/agenpas/assets/app.js', host)).status).toBe(200);
      }
      const otherPort = await rawGet(app, '/agenpas/assets/app.js', 'agenpas.example:8443');
      expect(otherPort.status).toBe(404);
      expect((await rawGet(app, '/', 'agenpas.example:8443')).headers['x-agenpas-guard']).toBe('front');
    });

    test('X-Forwarded-Host is ignored: only the Host header decides', async () => {
      const spoofIn = await rawGet(app, '/', 'gateway.example', 'X-Forwarded-Host: agenpas.example\r\n');
      expect(spoofIn.status).toBe(200);
      expect(spoofIn.body.includes('Internal UI')).toBe(true);
      const spoofOut = await rawGet(app, '/', 'agenpas.example', 'X-Forwarded-Host: gateway.example\r\n');
      expect(spoofOut.status).toBe(404);
      expect(spoofOut.headers['x-agenpas-guard']).toBe('front');
    });

    test('the AgenPas stylesheet, an admitted shape, passes both locks (front guard, static host gate) and is served', async () => {
      const res = await rawGet(app, '/agenpas/assets/app.css', 'agenpas.example');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/css/);
    });
  });

  describe('the internal UI static host gate, on its own (front guard bypassed)', () => {
    // The real gate from src/server.js, mounted on a bare app with NO front guard in front of it: the only thing
    // between these requests and public/index.html is the gate itself.
    let bare;
    beforeEach(() => {
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
      const { internalUiStaticGate } = require('../src/server')._debug;
      const express = require('express');
      bare = express();
      bare.use(internalUiStaticGate);
      bare.use((req, res) => res.status(404).type('text/plain').send('fell through'));
    });

    test.each(['/', '/index.html', '/agenpas/..%2findex.html', '/agenpas/x/..%2f..%2findex.html'])('%s on the AgenPas host: no internal UI', async (p) => {
      for (const host of ['agenpas.example', 'AGENPAS.EXAMPLE', 'agenpas.example:443', 'agenpas.example.', 'agenpas.example:8443']) {
        const res = await rawGet(bare, p, host);
        expect(res.body.includes('Internal UI')).toBe(false);
        expect(res.body).toBe('fell through');
      }
    });

    test('another host still gets the internal UI from the same gate (the control)', async () => {
      const res = await rawGet(bare, '/index.html', 'gateway.example');
      expect(res.status).toBe(200);
      expect(res.body.includes('Internal UI')).toBe(true);
    });
  });

  test('the buyer\'s page answers under /agenpaz/p/ (links from 12-15 on) and /agenpas/p/ (links sent before) alike', async () => {
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    const app = require('../src/server');
    const now = await rawGet(app, `/agenpaz/p/${PID}`, 'agenpas.example');
    const before = await rawGet(app, `/agenpas/p/${PID}`, 'agenpas.example');
    expect([now.status, before.status]).toEqual([200, 200]);
    expect(now.body).toBe(before.body);
    expect(now.headers['content-security-policy']).toBe(before.headers['content-security-policy']);
    // Only the page has the new spelling; its traversal spellings are refused at the front like the old one's.
    for (const p of [`/agenpaz/api/p/${PID}`, '/agenpaz/assets/app.js', '/agenpaz/p/..%2f..%2findex.html', '/agenpaz/p/.',
      `/agenpaz/p/${PID}/`, '/agenpaz', '/agenpaz/']) {
      const res = await rawGet(app, p, 'agenpas.example');
      expect([p, res.status, res.headers['x-agenpas-guard']]).toEqual([p, 404, 'front']);
    }
  });

  test('a malformed purchase id on the AgenPas host gets the friendly "isn\'t valid" page', async () => {
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    const app = require('../src/server');
    for (const [prefix, id] of ['/agenpaz/p/', '/agenpas/p/'].flatMap((x) => ['not_an_id', 'ap_123', 'AP_000000000000000000000001'].map((i) => [x, i]))) {
      const res = await rawGet(app, `${prefix}${id}`, 'agenpas.example');
      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.body).toMatch(/isn&#39;t valid|isn't valid/);
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['x-agenpas-guard']).toBeUndefined();
    }
  });

  test('the back guard answers on the AgenPas host for an admitted path the router did not serve', async () => {
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_DEV_FIXTURES = '1';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'http://localhost:4000';
    const app = require('../src/server');
    // /agenpas/dev/start is admitted (fixtures armed, loopback Host); an unknown scenario is not served by the router.
    const res = await rawGet(app, '/agenpas/dev/start?scenario=no-such-scenario', 'localhost:4000');
    expect(res.status).toBe(404);
    expect(res.headers['x-agenpas-guard']).toBe('back');
    expect(res.body).toBe('Not found');
    // Off a loopback Host the same path is the front guard's.
    process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    const front = await rawGet(app, '/agenpas/dev/start?scenario=happy', 'agenpas.example');
    expect(front.headers['x-agenpas-guard']).toBe('front');
  });

  describe('the card-choice write on the real server (AGENPAS_CARD_PICKER_ENABLED)', () => {
    const CHOICE = '/agenpas/api/p/ap_000000000000000000000001/card-choice';
    const rawPost = (app, path, host, bodyText, extra = '') => rawRequest(app,
      `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(bodyText)}\r\n${extra}Connection: close\r\n\r\n${bodyText}`);
    beforeEach(() => {
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
      process.env.AGENPAS_CONSENT_ENABLED = '1';
    });

    test('flag off: the POST is refused by the front guard like any other write', async () => {
      const app = require('../src/server');
      const res = await rawPost(app, CHOICE, 'agenpas.example', '{}');
      expect([res.status, res.headers['x-agenpas-guard']]).toEqual([404, 'front']);
    });

    test('flag on: that POST is admitted and routed (its own refusals), traversal spellings and a 5 KB body are not', async () => {
      process.env.AGENPAS_CARD_PICKER_ENABLED = '1';
      const app = require('../src/server');
      const noOrigin = await rawPost(app, CHOICE, 'agenpas.example', '{}');
      expect([noOrigin.status, noOrigin.headers['x-agenpas-guard']]).toEqual([403, undefined]);
      const noLink = await rawPost(app, CHOICE, 'agenpas.example', '{}', 'Origin: https://agenpas.example\r\n');
      expect([noLink.status, JSON.parse(noLink.body)]).toEqual([404, { error: 'link_invalid' }]);
      for (const p of [`${CHOICE}/`, `${CHOICE}%2f`, '/agenpas/api/p/ap_000000000000000000000001//card-choice',
        '/agenpas/api/p/ap_000000000000000000000001/CARD-CHOICE', '/agenpas/api/p/not_an_id/card-choice']) {
        const res = await rawPost(app, p, 'agenpas.example', '{}');
        expect([p, res.status, res.headers['x-agenpas-guard']]).toEqual([p, 404, 'front']);
      }
      const big = await rawPost(app, CHOICE, 'agenpas.example', JSON.stringify({ handle: 'a'.repeat(24), pad: 'x'.repeat(5000) }));
      expect(big.status).toBe(413);
    });
  });

  describe('the shipping-address write on the real server (AGENPAS_COLLECT_SHIPPING)', () => {
    const SHIP = '/agenpas/api/p/ap_000000000000000000000001/shipping-address';
    const rawPost = (app, path, host, bodyText, type = 'application/json', extra = '') => rawRequest(app,
      `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(bodyText)}\r\n${extra}Connection: close\r\n\r\n${bodyText}`);
    beforeEach(() => {
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    });

    test('collection off: the POST is refused by the front guard like any other write', async () => {
      const app = require('../src/server');
      const res = await rawPost(app, SHIP, 'agenpas.example', '{}');
      expect(res.status).toBe(404);
      expect(res.headers['x-agenpas-guard']).toBe('front');
    });

    test('collection on: only that POST is admitted; GET on it, other POSTs and traversal spellings stay refused', async () => {
      process.env.AGENPAS_COLLECT_SHIPPING = '1';
      const app = require('../src/server');
      // Admitted and routed: no token -> the route's own 404 (not the guard's).
      const routed = await rawPost(app, SHIP, 'agenpas.example', '{}');
      expect(routed.status).toBe(404);
      expect(routed.headers['x-agenpas-guard']).toBeUndefined();
      expect(JSON.parse(routed.body)).toEqual({ error: 'link_invalid' });
      for (const p of [
        `${SHIP}/`, `${SHIP}%2f`, '/agenpas/api/p/ap_000000000000000000000001/shipping-address/..%2f..%2findex.html',
        '/agenpas/api/p/ap_000000000000000000000001/..%2fshipping-address', '/agenpas/api/p/ap_000000000000000000000001/shipping%2daddress',
        '/agenpas/api/p/ap_000000000000000000000001//shipping-address', '/agenpas/api/p/ap_000000000000000000000001/shipping-address%00',
        '/agenpas/api/p/ap_000000000000000000000001', '/agenpas/p/ap_000000000000000000000001', '/agenpas/api/p/not_an_id/shipping-address',
        '/', '/mcp', '/agenpas/api/p/ap_000000000000000000000001/SHIPPING-ADDRESS',
      ]) {
        const res = await rawPost(app, p, 'agenpas.example', '{}');
        expect([p, res.status, res.headers['x-agenpas-guard']]).toEqual([p, 404, 'front']);
      }
      const get = await rawGet(app, SHIP, 'agenpas.example');
      expect([get.status, get.headers['x-agenpas-guard']]).toEqual([404, 'front']);
    });

    test('collection on: 415 for anything but JSON and 413 past 4 KB, ahead of the app\'s 10 MB parser', async () => {
      process.env.AGENPAS_COLLECT_SHIPPING = '1';
      const app = require('../src/server');
      for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
        const res = await rawPost(app, SHIP, 'agenpas.example', 'email=x', type);
        expect([type, res.status]).toEqual([type, 415]);
      }
      const big = await rawPost(app, SHIP, 'agenpas.example', JSON.stringify({ addressLine2: 'x'.repeat(6000) }));
      expect(big.status).toBe(413);
    });

    test('collection on, fixtures: the needs_address scenario end to end on the real server', async () => {
      process.env.AGENPAS_COLLECT_SHIPPING = '1';
      process.env.AGENPAS_DEV_FIXTURES = '1';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'http://localhost:4000';
      const app = require('../src/server');
      const start = await request(app).get('/agenpas/dev/start?scenario=needs_address').set('Host', 'localhost:4000');
      const loc = new URL(start.headers.location, 'http://localhost');
      const t = new URLSearchParams(loc.hash.slice(1)).get('t');
      const id = loc.pathname.split('/').pop();
      const first = await request(app).get(`/agenpas/api/p/${id}`).set('Host', 'localhost:4000').set('X-Agenpas-Link', t);
      expect(first.body.screen).toBe('shipping_address');
      const address = { email: 'buyer@example.test', firstName: 'Sam', lastName: 'Placeholder', phone: '415 555 0100',
        addressLine1: '1 Example Way', city: 'Sample City', region: 'CA', postalCode: '94107', country: 'US' };
      const saved = await rawPost(app, `/agenpas/api/p/${id}/shipping-address`, 'localhost:4000', JSON.stringify(address),
        'application/json', `X-Agenpas-Link: ${t}\r\n`);
      expect(saved.status).toBe(200);
      expect(JSON.parse(saved.body).screen).toBe('add_card');
    });

    test('collection + consent on, fixtures: address_consent on the real server (terms, then the form, then the card step)', async () => {
      process.env.AGENPAS_COLLECT_SHIPPING = '1';
      process.env.AGENPAS_CONSENT_ENABLED = '1';
      process.env.AGENPAS_DEV_FIXTURES = '1';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'http://localhost:4000';
      const app = require('../src/server');
      const HOST = 'localhost:4000';
      const start = await request(app).get('/agenpas/dev/start?scenario=address_consent').set('Host', HOST);
      const loc = new URL(start.headers.location, 'http://localhost');
      const t = new URLSearchParams(loc.hash.slice(1)).get('t');
      const id = loc.pathname.split('/').pop();
      const read = () => request(app).get(`/agenpas/api/p/${id}`).set('Host', HOST).set('X-Agenpas-Link', t);
      const address = { email: 'buyer@example.test', firstName: 'Sam', lastName: 'Placeholder', phone: '415 555 0100',
        addressLine1: '1 Example Way', city: 'Sample City', region: 'CA', postalCode: '94107', country: 'US' };
      const send = () => rawPost(app, `/agenpas/api/p/${id}/shipping-address`, HOST, JSON.stringify(address), 'application/json', `X-Agenpas-Link: ${t}\r\n`);
      const first = await read();
      expect(first.body.screen).toBe('shipping_address');
      expect(first.body.consent.step).toBe('shipping_address');
      expect(first.body.address_request).toBeUndefined();
      const early = await send();
      expect(early.status).toBe(409);
      expect(JSON.parse(early.body)).toEqual({ error: 'consent_required' });
      const { offer } = first.body.consent;
      const agreed = await request(app).post(`/agenpas/api/p/${id}/consent`).set('Host', HOST).set('X-Agenpas-Link', t)
        .set('Origin', 'http://localhost:4000').set('Sec-Fetch-Site', 'same-origin')
        .send({ step: 'shipping_address', offer_id: offer.id, issued_at: offer.issued_at });
      expect(agreed.status).toBe(200);
      const form = await read();
      expect(form.body.consent).toBeNull();
      expect(form.body.address_request.fields_missing).toContain('postalCode');
      const saved = await send();
      expect(saved.status).toBe(200);
      expect(JSON.parse(saved.body).screen).toBe('add_card');
    });
  });

  test('the app\'s global JSON parser skips ONLY the AgenPas host, and only while AgenPas is on (the control: other hosts parse)', () => {
    const { globalJsonBodyType } = require('../src/server')._debug;
    const req = (host, type = 'application/json') => ({ method: 'POST', path: '/x', headers: { host, 'content-type': type } });
    expect(globalJsonBodyType(req('agenpas.example'))).toBe(true);
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    expect(globalJsonBodyType(req('agenpas.example'))).toBe(false);
    expect(globalJsonBodyType(req('AGENPAS.example:443'))).toBe(false);
    expect(globalJsonBodyType(req('gateway.example'))).toBe(true);
    expect(globalJsonBodyType(req('localhost:3000'))).toBe(true);
    expect(globalJsonBodyType(req('gateway.example', 'text/plain'))).toBe(false);
  });

  describe('the product picker API on the real server (AGENT_PRODUCT_SELECTION_ENABLED)', () => {
    const API = '/agenpaz/api/s/sel_000000000000000000000001';
    const ORIGIN_HEADER = 'Origin: https://agenpas.example\r\n';
    const rawPost = (app, path, bodyText, type = 'application/json') => rawRequest(app,
      `POST ${path} HTTP/1.1\r\nHost: agenpas.example\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(bodyText)}\r\n${ORIGIN_HEADER}Connection: close\r\n\r\n${bodyText}`);
    const configure = () => {
      process.env.AGENT_PRODUCT_SELECTION_ENABLED = '1';
      process.env.AGENT_SELECTION_LINK_SECRET = 'selection-server-mount-secret-0123456789ab';
      process.env.AGENPAS_INTERNAL_SELECTION_KEY = 's'.repeat(40);
    };
    beforeEach(() => {
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    });

    test('off, or configured with a missing piece: the front guard refuses the POST like any other write', async () => {
      const app = require('../src/server');
      const off = await rawPost(app, API, '{"action":"read"}');
      expect([off.status, off.headers['x-agenpas-guard']]).toEqual([404, 'front']);
      configure();
      process.env.AGENPAS_INTERNAL_SELECTION_KEY = '';
      const noKey = await rawPost(app, API, '{"action":"read"}');
      expect([noKey.status, noKey.headers['x-agenpas-guard']]).toEqual([404, 'front']);
    });

    test('on: only that POST is admitted and routed (no session -> the route\'s own 401); other spellings stay refused', async () => {
      configure();
      const app = require('../src/server');
      const routed = await rawPost(app, API, '{"action":"read"}');
      expect(routed.status).toBe(401);
      expect(routed.headers['x-agenpas-guard']).toBeUndefined();
      expect(routed.headers['set-cookie']).toBeUndefined();
      expect(JSON.parse(routed.body)).toEqual({ error: 'link_invalid', reason: 'invalid' });
      for (const p of [`${API}/`, `${API}%2f`, '/agenpaz/api/s/sel_00000000000000000000000G', '/agenpaz/api/s/SEL_000000000000000000000001',
        `${API}/approve`, '/agenpaz/api/s/', '/agenpaz/s/sel_000000000000000000000001',
        // The internal module name is not a buyer-facing path: the old spelling is refused like any other.
        '/agenpas/api/s/sel_000000000000000000000001']) {
        const res = await rawPost(app, p, '{}');
        expect([p, res.status, res.headers['x-agenpas-guard']]).toEqual([p, 404, 'front']);
      }
      const get = await rawGet(app, API, 'agenpas.example');
      expect([get.status, get.headers['x-agenpas-guard']]).toEqual([404, 'front']);
    });

    test('the page and its two assets: served on the real server only while configured', async () => {
      const page = '/agenpaz/s/sel_000000000000000000000001';
      let app = require('../src/server');
      for (const p of [page, '/agenpas/assets/select.js', '/agenpas/assets/select.css']) {
        const off = await rawGet(app, p, 'agenpas.example');
        expect([p, off.status, off.headers['x-agenpas-guard']]).toEqual([p, 404, 'front']);
      }
      jest.resetModules();
      jest.doMock('../src/auroraBff/routes', () => ({ mountAuroraBffRoutes: () => {}, __internal: {} }));
      configure();
      app = require('../src/server');
      const html = await rawGet(app, page, 'agenpas.example');
      expect(html.status).toBe(200);
      const inApp = await rawGet(app, `${page}?in_app=1`, 'agenpas.example');
      expect([inApp.status, inApp.body]).toEqual([200, html.body]);
      expect(html.headers['content-security-policy']).toContain("script-src 'self'");
      expect(html.body).toContain('/agenpas/assets/select.js');
      for (const p of ['/agenpas/assets/select.js', '/agenpas/assets/select.css', '/agenpas/assets/app.js']) {
        expect([p, (await rawGet(app, p, 'agenpas.example')).status]).toEqual([p, 200]);
      }
      for (const p of [`${page}/`, '/agenpaz/s/sel_0000', '/agenpas/assets/select.mjs', `${page}%2f..`,
        '/agenpas/s/sel_000000000000000000000001']) {
        const res = await rawGet(app, p, 'agenpas.example');
        expect([p, res.status]).toEqual([p, 404]);
      }
    });

    test('on: 415 for anything but JSON and 413 past 4 KB, ahead of the app\'s 10 MB parser', async () => {
      configure();
      const app = require('../src/server');
      const form = await rawPost(app, API, 'action=read', 'application/x-www-form-urlencoded');
      expect(form.status).toBe(415);
      const big = await rawPost(app, API, JSON.stringify({ action: 'open', token: 'x'.repeat(6000) }));
      expect(big.status).toBe(413);
    });
  });

  describe('the basket page and API on the real server (AGENT_PRODUCT_BASKET_ENABLED): the host guard admits them', () => {
    const BSK = 'bsk_000000000000000000000001';
    const API = `/agenpaz/api/b/${BSK}`;
    const PAGE = `/agenpaz/b/${BSK}`;
    const rawPost = (app, path, bodyText) => rawRequest(app,
      `POST ${path} HTTP/1.1\r\nHost: agenpas.example\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(bodyText)}\r\nOrigin: https://agenpas.example\r\nConnection: close\r\n\r\n${bodyText}`);
    const configure = ({ basket = '1' } = {}) => {
      process.env.AGENT_PRODUCT_SELECTION_ENABLED = '1';
      process.env.AGENT_SELECTION_LINK_SECRET = 'selection-server-mount-secret-0123456789ab';
      process.env.AGENPAS_INTERNAL_SELECTION_KEY = 's'.repeat(40);
      process.env.AGENT_PRODUCT_BASKET_ENABLED = basket;
    };
    beforeEach(() => {
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
    });

    test('dial off (the picker on): the front guard refuses the basket page, its assets and its API', async () => {
      configure({ basket: '0' });
      const app = require('../src/server');
      for (const p of [PAGE, '/agenpas/assets/basket.js', '/agenpas/assets/basket.css']) {
        const res = await rawGet(app, p, 'agenpas.example');
        expect([p, res.status, res.headers['x-agenpas-guard']]).toEqual([p, 404, 'front']);
      }
      const post = await rawPost(app, API, '{"action":"read"}');
      expect([post.status, post.headers['x-agenpas-guard']]).toEqual([404, 'front']);
    });

    test('on: the guard admits exactly the page, its two assets and the API POST, and the router answers them', async () => {
      configure();
      const app = require('../src/server');
      const routed = await rawPost(app, API, '{"action":"read"}');
      expect(routed.status).toBe(401);
      expect(routed.headers['x-agenpas-guard']).toBeUndefined();
      expect(JSON.parse(routed.body)).toEqual({ error: 'link_invalid', reason: 'invalid' });
      const html = await rawGet(app, PAGE, 'agenpas.example');
      expect([html.status, html.headers['x-agenpas-guard']]).toEqual([200, undefined]);
      expect(html.headers['content-security-policy']).toContain("script-src 'self'");
      for (const p of ['/agenpas/assets/basket.js', '/agenpas/assets/basket.css']) {
        expect([p, (await rawGet(app, p, 'agenpas.example')).status]).toEqual([p, 200]);
      }
      for (const p of [`${API}/`, `${API}%2f`, '/agenpaz/api/b/bsk_00000000000000000000000G', `${API}/approve`,
        '/agenpas/api/b/bsk_000000000000000000000001', PAGE]) {
        const res = await rawPost(app, p, '{}');
        expect([p, res.status, res.headers['x-agenpas-guard']]).toEqual([p, 404, 'front']);
      }
      for (const p of [`${PAGE}/`, '/agenpaz/b/bsk_0000', `${PAGE}%2f..`, '/agenpas/b/bsk_000000000000000000000001',
        '/agenpas/assets/basket.mjs']) {
        const res = await rawGet(app, p, 'agenpas.example');
        expect([p, res.status]).toEqual([p, 404]);
      }
      const get = await rawGet(app, API, 'agenpas.example');
      expect([get.status, get.headers['x-agenpas-guard']]).toEqual([404, 'front']);
    });
  });

  describe('terms and privacy consent (AGENPAS_CONSENT_ENABLED)', () => {
    const CONSENT_PID = 'rp_000000000000000000000007';
    const CONSENT_PATH = `/agenpas/api/p/${CONSENT_PID}/consent`;

    test('off: a consent POST is the front guard\'s 404 on the AgenPas host, and with AgenPas off it is any unknown POST', async () => {
      const app = require('../src/server');
      const baseline = await request(app).post('/agenpas-path-that-never-existed/consent').set('Host', 'agenpas.example').send({ step: 'card_binding' });
      const dark = await request(app).post(CONSENT_PATH).set('Host', 'agenpas.example').send({ step: 'card_binding' });
      expect(dark.status).toBe(baseline.status);
      expect(dark.headers['content-type']).toBe(baseline.headers['content-type']);
      expect(dark.text.replace(CONSENT_PATH, '<path>')).toBe(baseline.text.replace('/agenpas-path-that-never-existed/consent', '<path>'));
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'https://agenpas.example';
      const lit = await request(app).post(CONSENT_PATH).set('Host', 'agenpas.example').set('Origin', 'https://agenpas.example')
        .set('Sec-Fetch-Site', 'same-origin').send({ step: 'card_binding' });
      expect(lit.status).toBe(404);
      expect(lit.headers['x-agenpas-guard']).toBe('front');
      const preflight = await request(app).options(CONSENT_PATH).set('Host', 'agenpas.example').set('Origin', 'https://evil.example')
        .set('Access-Control-Request-Method', 'POST');
      expect(preflight.status).toBe(404);
      expect(preflight.headers['x-agenpas-guard']).toBe('front');
    });

    test('on, with dev fixtures: offer -> POST -> the hosted page appears; OPTIONS refused; the global parser skips the host (1 kB route limit)', async () => {
      process.env.AGENPAS_ENABLED = '1';
      process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
      process.env.AGENPAS_DEV_FIXTURES = '1';
      process.env.AGENPAS_HOSTED_HOSTS = 'hosted.example';
      process.env.AGENPAS_PUBLIC_BASE_URL = 'http://localhost:4000';
      process.env.AGENPAS_CONSENT_ENABLED = '1';
      const app = require('../src/server');
      const HOST = 'localhost:4000';
      const start = await request(app).get('/agenpas/dev/start?scenario=consent').set('Host', HOST);
      expect(start.status).toBe(302);
      const token = new URLSearchParams(new URL(start.headers.location, 'http://localhost').hash.slice(1)).get('t');
      const before = await request(app).get(`/agenpas/api/p/${CONSENT_PID}`).set('Host', HOST).set('X-Agenpas-Link', token);
      expect(before.status).toBe(200);
      expect(before.body.screen).toBe('add_card');
      expect(before.body.action).toBeNull();
      expect(before.body.consent.step).toBe('card_binding');
      const post = (body, extra = {}) => {
        let r = request(app).post(CONSENT_PATH).set('Host', HOST).set('X-Agenpas-Link', token)
          .set('Origin', 'http://localhost:4000').set('Sec-Fetch-Site', 'same-origin');
        for (const [k, v] of Object.entries(extra)) r = r.set(k, v);
        return r.send(body);
      };
      const offer = before.body.consent.offer;
      // A VALID body padded with 2 kB of whitespace: the route's own 1 kB parser refuses it (413). Had the app's 10 MB
      // parser read it first, it would parse to a small, valid body and be recorded.
      const padded = `{"step":"card_binding",${' '.repeat(2048)}"offer_id":${JSON.stringify(offer.id)},"issued_at":${JSON.stringify(offer.issued_at)}}`;
      const big = await post(padded, { 'Content-Type': 'application/json' });
      expect(big.status).toBe(413);
      expect((await post('step=card_binding', { 'Content-Type': 'application/x-www-form-urlencoded' })).status).toBe(415);
      expect((await request(app).options(CONSENT_PATH).set('Host', HOST)).headers['x-agenpas-guard']).toBe('front');
      const ok = await post({ step: 'card_binding', offer_id: offer.id, issued_at: offer.issued_at });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ recorded: true });
      const after = await request(app).get(`/agenpas/api/p/${CONSENT_PID}`).set('Host', HOST).set('X-Agenpas-Link', token);
      expect(after.body.screen).toBe('add_card');
      expect(after.body.action.url).toMatch(/^https:\/\/hosted\.example\//);
      expect(after.body.consent).toBeNull();
    });
  });

  test('lit with dev fixtures: page, assets and API answer', async () => {
    process.env.AGENPAS_ENABLED = '1';
    process.env.AGENPAS_LINK_SECRET = 'server-mount-test-secret-0123456789abcdef';
    process.env.AGENPAS_DEV_FIXTURES = '1';
    process.env.AGENPAS_HOSTED_HOSTS = 'hosted.example';
    process.env.AGENPAS_PUBLIC_BASE_URL = 'http://localhost:4000';
    const app = require('../src/server');
    const HOST = 'localhost:4000';
    // Not the public host: not served.
    expect((await request(app).get('/agenpas/assets/app.js').set('Host', 'other.example')).status).toBe(404);
    const start = await request(app).get('/agenpas/dev/start?scenario=happy').set('Host', HOST);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.location, 'http://localhost');
    expect(loc.search).toBe('');
    const token = new URLSearchParams(loc.hash.slice(1)).get('t');
    const page = await request(app).get(loc.pathname).set('Host', HOST);
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect((await request(app).get('/agenpas/assets/app.js').set('Host', HOST)).status).toBe(200);
    const api = await request(app).get(`/agenpas/api/p/${PID}`).set('Host', HOST).set('X-Agenpas-Link', token);
    expect(api.status).toBe(200);
    expect(api.body.purchase_id).toBe(PID);
    expect(typeof api.body.screen).toBe('string');
  });
});
