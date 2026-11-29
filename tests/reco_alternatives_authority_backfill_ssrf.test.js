'use strict';

/*
 * SSRF fence for the reco-alternatives authority backfill's brand-domain GUESS probe.
 *
 * THE HOLE THIS PINS. discoverBrandSourcePlanByGuess dials `https://<brand>.com|.us/...` for a
 * model-named brand (POST /v1/dupe/suggest, and the chat reco enrichment, both reach
 * enqueueRecoAlternativesAuthorityBackfill) and used to call a bare `axios.get(url, { maxRedirects: 5 })`.
 * Nothing checked the address a brand host resolved to, and axios's follower re-dialled any Location, so a
 * brand domain answering `302 -> http://169.254.169.254/...` (or resolving to 10/8 outright) turned this
 * gateway's egress into a probe of private space. Reproduced on loopback against the unfixed module: four
 * guessed candidates each followed `302 -> http://127.0.0.1:P/computeMetadata/v1/`.
 *
 * WHAT CAN BE PROVEN WITH REAL SOCKETS, AND WHAT CANNOT. A brand host the fence lets through must live at
 * a PUBLIC address, and a test cannot own one. So:
 *   - the DNS fence is exercised with the REAL axios and a stub resolver (no socket can open, because the
 *     resolver answer is refused before connect; the netGuard preload would fail the test otherwise);
 *   - the redirect hops are exercised against an injected axios stand-in, where the falsifiable claim is
 *     that a forbidden Location is never handed to the transport at all.
 *   - one real-socket POSITIVE CONTROL shows the harness can see a followed hop, so `count === 0` for the
 *     fenced path means something.
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const axios = require('axios');

function loadBackfill() {
  // eslint-disable-next-line global-require
  return require('../src/auroraBff/recoAlternativesAuthorityBackfill');
}

const BRAND = 'zzbrandx';
const isBrandHost = (hostname) => /(^|\.)zzbrandx\.(com|us)$/.test(String(hostname || ''));

/** A stub resolver answering every brand host with `records`, and refusing anything else (no real DNS). */
function stubLookupAnswering(records) {
  const asked = [];
  function lookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const opts = (typeof options === 'function' || !options) ? {} : options;
    asked.push(hostname);
    if (!isBrandHost(hostname)) {
      const error = new Error(`stub lookup: unexpected host ${hostname}`);
      error.code = 'ENOTFOUND';
      return cb(error);
    }
    if (opts.all) return cb(null, records);
    return cb(null, records[0].address, records[0].family);
  }
  return { lookup, asked };
}

function recordingLogger() {
  const debug = [];
  return { debug: (fields) => debug.push(fields), warn() {}, info() {}, entries: debug };
}

/** An axios stand-in that records each URL it is asked for and replays scripted responses. Responses carry
 *  `config.url` the way real axios does, which is how the probe reads the URL it landed on. */
function scriptedAxios(script) {
  const requested = [];
  const instance = {
    get: jest.fn(async (url, config) => {
      requested.push({ url, config });
      const entry = typeof script === 'function' ? script(url) : script[url];
      if (!entry) {
        const error = new Error(`scripted: no route for ${url}`);
        error.code = 'ENOTFOUND';
        throw error;
      }
      return { headers: {}, data: '', ...entry, config: { ...config, url } };
    }),
  };
  return { instance, requested };
}

describe('reco backfill guess probe: the DNS answer is fenced (real axios, stub resolver)', () => {
  let backfill;
  beforeEach(() => {
    jest.resetModules();
    backfill = loadBackfill();
  });
  afterEach(() => backfill._internals.resetRecoAlternativesAuthorityBackfillStateForTest());

  test.each([
    ['RFC1918 10/8', [{ address: '10.0.0.7', family: 4 }]],
    ['RFC1918 172.16/12', [{ address: '172.16.4.2', family: 4 }]],
    ['RFC1918 192.168/16', [{ address: '192.168.1.20', family: 4 }]],
    ['carrier-grade NAT 100.64/10', [{ address: '100.64.0.9', family: 4 }]],
    ['cloud metadata 169.254.169.254', [{ address: '169.254.169.254', family: 4 }]],
    ['loopback', [{ address: '127.0.0.1', family: 4 }]],
    ['IPv6 unique-local', [{ address: 'fd00::7', family: 6 }]],
    ['IPv6 link-local', [{ address: 'fe80::1', family: 6 }]],
    ['IPv4-mapped 10.0.0.7', [{ address: '::ffff:10.0.0.7', family: 6 }]],
    ['IPv4-mapped metadata', [{ address: '::ffff:169.254.169.254', family: 6 }]],
    // A public answer alongside a private one is the rebinding-style fallback; the whole answer is refused.
    ['a mixed public + private answer', [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }]],
  ])('a brand host resolving to %s is refused before any socket opens', async (_label, records) => {
    const { lookup, asked } = stubLookupAnswering(records);
    backfill._internals.setSourceDiscoveryTransportForTest({ axiosInstance: axios, lookup });
    const logger = recordingLogger();

    const out = await backfill._internals.discoverBrandSourcePlanByGuess({
      brand: BRAND, market: 'US', preferredTitles: [], logger,
    });

    expect(out).toMatchObject({ ok: false, reason: 'no_domain_guess_match' });
    // The fence actually ran: the stub was consulted for the brand hosts...
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(isBrandHost)).toBe(true);
    // ...and every candidate was refused as an ADDRESS, not lost as an ordinary network failure.
    expect(logger.entries.length).toBeGreaterThan(0);
    expect(logger.entries.map((e) => e.err_code)).toEqual(logger.entries.map(() => 'PIVOTA_SSRF_REFUSED'));
  });
});

describe('reco backfill guess probe: every redirect hop re-enters the fence', () => {
  let backfill;
  beforeEach(() => {
    jest.resetModules();
    backfill = loadBackfill();
  });
  afterEach(() => backfill._internals.resetRecoAlternativesAuthorityBackfillStateForTest());

  test.each([
    ['cloud metadata', 'http://169.254.169.254/computeMetadata/v1/'],
    ['RFC1918 10/8', 'http://10.0.0.5/admin'],
    ['RFC1918 172.16/12', 'http://172.16.0.1/'],
    ['RFC1918 192.168/16', 'https://192.168.1.1/'],
    ['carrier-grade NAT', 'http://100.64.0.1/'],
    ['loopback with port', 'http://127.0.0.1:9/x'],
    ['IPv4-mapped metadata', 'http://[::ffff:169.254.169.254]/computeMetadata/v1/'],
    ['IPv4-mapped 10/8 in hex', 'http://[::ffff:a00:5]/'],
    ['IPv6 unique-local', 'http://[fd00::1]/'],
    ['IPv6 link-local', 'http://[fe80::1]/'],
    ['decimal-encoded metadata', 'http://2852039166/'],
    ['protocol-relative loopback', '//127.0.0.1:9/x'],
  ])('a 302 to %s is never turned into a request', async (_label, location) => {
    // EVERY brand candidate answers with the same redirect, so the probe walks its whole candidate list.
    const { instance, requested } = scriptedAxios((url) => (
      isBrandHost(new URL(url).hostname) ? { status: 302, headers: { location } } : null
    ));
    backfill._internals.setSourceDiscoveryTransportForTest({ axiosInstance: instance });
    const logger = recordingLogger();

    const out = await backfill._internals.discoverBrandSourcePlanByGuess({
      brand: BRAND, market: 'US', preferredTitles: [], logger,
    });

    expect(out.ok).toBe(false);
    const candidates = backfill._internals.buildBrandDomainGuessCandidates(BRAND, 'US', []);
    // Each candidate was requested exactly once, and nothing else ever was: no Location was dialled.
    expect(requested.map((r) => r.url)).toEqual(candidates.map((c) => new URL(c).toString()));
    expect(logger.entries.map((e) => e.err_code)).toEqual(candidates.map(() => 'PIVOTA_SSRF_LITERAL'));
  });

  test('axios is asked never to follow and never to use an env proxy; timeout and size cap are kept', async () => {
    const { instance, requested } = scriptedAxios(() => ({ status: 200, data: '<html></html>' }));
    backfill._internals.setSourceDiscoveryTransportForTest({ axiosInstance: instance });
    await backfill._internals.discoverBrandSourcePlanByGuess({ brand: BRAND, market: 'US', preferredTitles: [] });
    expect(requested.length).toBeGreaterThan(0);
    const { config } = requested[0];
    expect(config.maxRedirects).toBe(0);
    expect(config.proxy).toBe(false);
    expect(config.httpAgent).toBeInstanceOf(http.Agent);
    expect(config.httpsAgent).toBeInstanceOf(https.Agent);
    expect(config.maxContentLength).toBe(5 * 1024 * 1024);
    expect(config.responseType).toBe('text');
    expect(config.signal).toBeDefined(); // the whole-chain deadline built from `timeout`
  });

  test('POSITIVE: a public brand host that redirects to its www host is still found', async () => {
    const { instance, requested } = scriptedAxios({
      'https://zzbrandx.com/': { status: 301, headers: { location: 'https://www.zzbrandx.com/' } },
      'https://www.zzbrandx.com/': { status: 200, data: '<html><title>ZZ Brand X</title></html>' },
    });
    backfill._internals.setSourceDiscoveryTransportForTest({ axiosInstance: instance });

    const out = await backfill._internals.discoverBrandSourcePlanByGuess({
      brand: BRAND, market: 'US', preferredTitles: [],
    });

    expect(out).toMatchObject({ ok: true, primaryDomain: 'https://www.zzbrandx.com', primaryRole: 'guessed_official' });
    expect(requested.map((r) => r.url)).toEqual(['https://zzbrandx.com/', 'https://www.zzbrandx.com/']);
  });

  test('POSITIVE: a direct product page on the brand host is found without a redirect', async () => {
    const { instance } = scriptedAxios({
      'https://v1.zzbrandx.com/products/glow-serum': { status: 200, data: '<html>Glow Serum</html>' },
    });
    backfill._internals.setSourceDiscoveryTransportForTest({ axiosInstance: instance });

    const out = await backfill._internals.discoverBrandSourcePlanByGuess({
      brand: BRAND, market: 'US', preferredTitles: ['Glow Serum'],
    });

    expect(out).toMatchObject({ ok: true, primaryDomain: 'https://v1.zzbrandx.com/products/glow-serum' });
  });
});

describe('reco backfill guess probe: real-socket positive control', () => {
  /*
   * The unfixed probe's transport (plain axios, default follower) pointed at a brand "host" that is really
   * a local redirector — an https.Agent whose createConnection dials the redirector in plaintext, so no DNS
   * and no TLS are involved. The redirector 302s to a second listener standing in for an internal service.
   * This is the reproduction itself: it shows the follow is observable on real sockets. The fixed probe
   * pins its own public-only agents, so the same brand names go through the fenced resolver instead and
   * neither listener is ever reached.
   */
  function listen(handler) {
    const hits = [];
    const server = http.createServer((req, res) => { hits.push(req.url); handler(req, res); });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve({
        port: server.address().port,
        hits,
        close: () => new Promise((done) => server.close(done)),
      }));
    });
  }

  test('an unfenced follower DOES reach the internal listener; the fenced probe never does', async () => {
    const internal = await listen((req, res) => { res.writeHead(200); res.end('internal'); });
    const redirector = await listen((req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${internal.port}/computeMetadata/v1/` });
      res.end();
    });
    class LoopbackHttpsAgent extends https.Agent {
      // eslint-disable-next-line class-methods-use-this
      createConnection(_options, callback) {
        const socket = net.connect(redirector.port, '127.0.0.1');
        if (callback) socket.once('connect', () => callback(null, socket));
        return socket;
      }
    }
    const trickAgent = new LoopbackHttpsAgent({ keepAlive: false });
    try {
      // Positive control: the transport the probe used before the fix.
      await axios.get('https://zzbrandx.com/', {
        httpsAgent: trickAgent, proxy: false, maxRedirects: 5, timeout: 4000, validateStatus: () => true,
      });
      expect(redirector.hits.length).toBe(1);
      expect(internal.hits).toEqual(['/computeMetadata/v1/']);

      // The fixed probe with the same brand. Its agents are its own, so the trick agent is never used and
      // the stub resolver's loopback answer is refused before connect.
      jest.resetModules();
      const backfill = loadBackfill();
      const { lookup } = stubLookupAnswering([{ address: '127.0.0.1', family: 4 }]);
      backfill._internals.setSourceDiscoveryTransportForTest({ axiosInstance: axios, lookup });
      const out = await backfill._internals.discoverBrandSourcePlanByGuess({
        brand: BRAND, market: 'US', preferredTitles: [],
      });
      backfill._internals.resetRecoAlternativesAuthorityBackfillStateForTest();
      expect(out.ok).toBe(false);
      expect(redirector.hits.length).toBe(1);
      expect(internal.hits.length).toBe(1);
    } finally {
      trickAgent.destroy();
      await redirector.close();
      await internal.close();
    }
  });
});
