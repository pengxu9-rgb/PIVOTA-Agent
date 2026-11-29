'use strict';

/*
 * The UNBLOCK VENDOR is the one path in the product-URL lane where OUR socket is never opened.
 *
 * `fetchViaZenRows` hands `productUrl` to api.zenrows.com as a query PARAMETER and the vendor fetches it
 * from its own network, so the pinned transport in publicUrlFetch.js — and every guard inside it — is not
 * on this code path at all. Ungated, that is a paid account that will fetch an arbitrary caller-named
 * URL, including one resolving into private space on the vendor's side.
 *
 * REACHABILITY, stated precisely: `shouldTryUnblockVendor` fires only on a `challenge_type` or a
 * 403/406/429, and an address refusal carries neither (verified live in production:
 * `attempts: [{error_code: 'pivota_ssrf_refused'}]`, no status). So with the DEFAULT
 * AURORA_BFF_URL_UNBLOCK_ONLY_ON_BLOCKED=true the vendor already does not run for a refused address —
 * these tests therefore set it to 'false', which is the configuration the gap actually lives in. That is
 * not a contrived setting: URL_UNBLOCK_ENABLED defaults true and the provider defaults to zenrows, so a
 * single env flag is all that stands between the deployed default and an open vendor door.
 *
 * WHAT IS ASSERTED: not "the promise rejected", but that the vendor was never ASKED — no request to
 * api.zenrows.com was built. The url the vendor would have been given is the payload, so the only
 * meaningful observation is whether it was handed over.
 */

/*
 * DNS IS STUBBED for every lane case. The vendor precheck resolves the product host and REFUSES when the
 * resolver has not answered in time (fail closed), so a test that relied on the real resolver was a test of
 * the CI runner's network: F1 went red on a slow runner while passing locally. `node:dns`.lookup is replaced
 * BEFORE the lane is re-required, because the host check captures it when the module loads.
 *   - a name in DNS_ANSWERS answers with that address;
 *   - any other name answers ENOTFOUND (a real, prompt "no such name");
 *   - `stall` never answers.
 * Answers arrive after DNS_ANSWER_DELAY_MS, like a real resolver, not on the next tick: a precheck whose timer
 * fires at once (a "refuse everything" bug) must lose to a resolver that answers in tens of milliseconds, and
 * the positive-control and NXDOMAIN cases below then catch it.
 */
// eslint-disable-next-line global-require
const nodeDns = require('node:dns');

const PUBLIC_ADDRESS = '8.8.8.8';
const DNS_ANSWERS = Object.freeze({
  'cosrx.com': PUBLIC_ADDRESS,
  'www.cosrx.com': PUBLIC_ADDRESS,
  localhost: '127.0.0.1',
  'loopback.unblock.test': '127.0.0.2',
  'private.unblock.test': '10.0.0.7',
  'linklocal.unblock.test': '169.254.10.10',
});

const DNS_ANSWER_DELAY_MS = 30;

function stubDns({ stall = false, delayMs = DNS_ANSWER_DELAY_MS } = {}) {
  const looked = [];
  const spy = jest.spyOn(nodeDns, 'lookup').mockImplementation((hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    looked.push(hostname);
    if (stall) return; // never answers
    const address = DNS_ANSWERS[hostname];
    setTimeout(() => {
      if (!address) {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = 'ENOTFOUND';
        return cb(err);
      }
      const all = options && typeof options === 'object' && options.all;
      return all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4);
    }, delayMs);
  });
  return { spy, looked };
}

const ENV_KEYS = [
  'AURORA_BFF_URL_UNBLOCK_ENABLED',
  'AURORA_BFF_URL_UNBLOCK_PROVIDER',
  'AURORA_BFF_URL_UNBLOCK_ONLY_ON_BLOCKED',
  'AURORA_BFF_URL_UNBLOCK_ZENROWS_API_KEY',
  'ZENROWS_API_KEY',
];

/**
 * routes.js reads these flags at MODULE LOAD into consts, so the env must be set before the require and
 * the module registry reset per case. `process.env` is per jest WORKER, not per file, so the previous
 * values are restored in afterEach rather than left for whatever runs next in this worker.
 */
function loadLaneWithVendorEnabled(overrides = {}) {
  jest.resetModules();
  process.env.AURORA_BFF_URL_UNBLOCK_ENABLED = 'true';
  process.env.AURORA_BFF_URL_UNBLOCK_PROVIDER = 'zenrows';
  // The configuration the gap lives in: the vendor runs on ANY failure, not only a "blocked" one.
  process.env.AURORA_BFF_URL_UNBLOCK_ONLY_ON_BLOCKED = 'false';
  process.env.AURORA_BFF_URL_UNBLOCK_ZENROWS_API_KEY = 'test-key-not-a-real-credential';
  Object.assign(process.env, overrides);
  /*
   * THE AXIOS INSTANCE MUST COME FROM AFTER THE RESET, and this is not a detail. `jest.resetModules()`
   * clears the registry, so the `require('axios')` inside routes.js returns a DIFFERENT module object
   * than one required at the top of this file. Spying on the file-level instance watches an object the
   * lane never touches: every `expect(zenrowsCalls()).toHaveLength(0)` then passes trivially, against a
   * fixed build AND against main. That is exactly what the first draft of this file did — five green
   * negatives proving nothing. The spy is installed on the instance the lane actually resolved.
   */
  // eslint-disable-next-line global-require
  const axiosInstance = require('axios');
  // eslint-disable-next-line global-require
  const lane = require('../src/auroraBff/routes').__internal;
  return { lane, axiosInstance };
}

describe('the unblock vendor is never handed a non-public URL', () => {
  let saved;
  let getSpy;
  let dns;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  });

  afterEach(() => {
    if (getSpy) getSpy.mockRestore();
    getSpy = null;
    if (dns) dns.spy.mockRestore();
    dns = null;
    // `process.env` is per jest WORKER, not per file, so these must be put back or they leak into
    // whatever this worker runs next.
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    jest.resetModules();
  });

  /** Spy the instance the LANE resolved, then hand back its lane. See loadLaneWithVendorEnabled. */
  function armLane(overrides, { dnsOptions } = {}) {
    dns = stubDns(dnsOptions);
    const { lane, axiosInstance } = loadLaneWithVendorEnabled(overrides);
    getSpy = jest.spyOn(axiosInstance, 'get');
    return lane;
  }

  const zenrowsCalls = () => getSpy.mock.calls.filter(([url]) => String(url).includes('api.zenrows.com'));

  /*
   * NOTE ON WHAT THESE FOUR PROVE. They pass on unfixed main and pass with BOTH new guards deleted —
   * they are held up by the `parsePublicHttpUrl(urlText)` input gate shipped in #2144, not by anything
   * in this change. They are kept as coverage of the vendor door for literal forms, but they are NOT
   * evidence for this PR; the tests that are appear below.
   */
  test.each([
    ['an IP literal (refused before any attempt runs)', 'http://127.0.0.1:8080/admin'],
    ['the cloud metadata address', 'http://169.254.169.254/latest/meta-data/'],
    ['an RFC1918 address', 'http://192.168.1.1/'],
    ['a bracketed IPv6 loopback', 'http://[::1]:8080/x'],
  ])('%s is never proxied through the vendor', async (_label, productUrl) => {
    const { fetchProductHtmlWithUnblockChain } = armLane();
    const out = await fetchProductHtmlWithUnblockChain({ productUrl, timeoutMs: 3000 });

    expect(out.ok).toBe(false);
    // THE assertion: our paid account was never asked to fetch it.
    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.used_unblock_vendor).toBe(false);
    expect(out.failure_code).toBe('url_forbidden_address');
  });

  test('a HOSTNAME whose DNS answer is private is never proxied through the vendor', async () => {
    /*
     * The case the early literal gate CANNOT see, and the reason this needed a second guard rather than
     * a tightened first one: a hostname whose DNS answer is private (here `private.unblock.test` -> 10.0.0.7)
     * parses as a perfectly ordinary hostname. Before the precheck it survived the gate, failed the three
     * direct attempts at the resolver, and was then handed to the vendor. (`localhost` itself is now refused
     * BY NAME at the input gate — see the never-a-public-page names test — so it no longer reaches the
     * resolver and cannot stand in for this case.)
     */
    const { fetchProductHtmlWithUnblockChain } = armLane();
    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'http://private.unblock.test:8080/admin',
      timeoutMs: 3000,
    });

    expect(out.ok).toBe(false);
    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.used_unblock_vendor).toBe(false);
    // The refusal is recorded, so an operator can see the vendor was withheld and why.
    expect(out.attempts.some((a) => String(a.error_code || '').startsWith('pivota_ssrf'))).toBe(true);
  });

  test('the EVIDENCE guard alone: an ssrf-refused attempt withholds the vendor even when the host now resolves public', async () => {
    /*
     * ISOLATES GUARD (a). Both guards independently close this door, so each masks the other under
     * mutation — dropping either one left all six tests green, and only dropping BOTH failed. A comment
     * claiming "a test kills each separately" has to be made true rather than asserted.
     *
     * This is the case only guard (a) can catch, and it is a real one rather than a contrivance: DNS
     * REBINDING between the direct attempt and the vendor precheck. The attempt is refused at the
     * resolver (private answer), then the precheck resolves the same name and gets a PUBLIC answer.
     * Guard (b) is satisfied and would hand the URL to the vendor; guard (a) refuses on what we actually
     * observed. cosrx.com is used precisely because it really does resolve public, so the precheck
     * genuinely passes here.
     */
    const { fetchProductHtmlWithUnblockChain } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('merchant endpoint resolved to a non-public address');
      err.code = 'PIVOTA_SSRF_REFUSED';
      throw err;
    });

    // Spelled so the caller's text and the normalised url DIFFER (case): the evidence is recorded against
    // the normalised url the attempt used, and must be matched against that, not against the raw text.
    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'HTTPS://COSRX.COM/products/some-product',
      timeoutMs: 3000,
    });

    expect(out.attempts.some((a) => String(a.error_code || '').startsWith('pivota_ssrf'))).toBe(true);
    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.used_unblock_vendor).toBe(false);
  });

  test('the PRECHECK guard alone: a private host is withheld even when no attempt recorded an ssrf refusal', async () => {
    /*
     * ISOLATES GUARD (b) *as wired into the lane*. The unit tests below pin `createPublicHostCheck`
     * itself, but nothing there proves this function ever calls it — and guard (a) masks it in every
     * other lane case, so deleting the precheck block left all fifteen tests green.
     *
     * The case only the precheck can catch is a private host that produced NO ssrf evidence. Here the
     * direct attempts are made to fail for an UNRELATED reason (ECONNRESET) so `fenceRefusedAddress` is
     * false, while the URL still resolves to loopback. That models the real gap this guard exists for:
     * the direct loop can be skipped entirely when the deadline breaks it before the first attempt, and
     * then there is no evidence to read.
     */
    const { fetchProductHtmlWithUnblockChain } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('socket hang up');
      err.code = 'ECONNRESET';
      throw err;
    });

    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'http://private.unblock.test:8080/admin',
      timeoutMs: 3000,
    });

    // No ssrf evidence exists among the DIRECT attempts, so guard (a) cannot be what refuses this.
    // The precheck's own record is excluded deliberately: it writes `pivota_ssrf_refused` itself, which
    // would otherwise make this assertion describe the guard under test rather than its input.
    const directAttempts = out.attempts.filter((a) => a.strategy !== 'vendor_precheck');
    expect(directAttempts.length).toBeGreaterThan(0);
    expect(directAttempts.some((a) => String(a.error_code || '').startsWith('pivota_ssrf'))).toBe(false);
    // ...and the vendor still never saw it.
    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.used_unblock_vendor).toBe(false);
    // The precheck records WHY it withheld the vendor.
    expect(out.attempts.some((a) => a.strategy === 'vendor_precheck')).toBe(true);
  });

  test('F1: the vendor is sent the NORMALISED url, not the raw string we validated', async () => {
    /*
     * Validating one string and transmitting another. Our own fetches go out normalised, but the vendor
     * was handed the caller's raw input, and the two can disagree about the HOST:
     *   Node WHATWG : http://cosrx.com\\@127.0.0.1/  ->  host cosrx.com  (backslash = path delimiter)
     *   Python urllib: same bytes                    ->  host 127.0.0.1
     * We do not control the vendor's parser. The only safe string to send is the one we judged.
     */
    const { fetchProductHtmlWithUnblockChain } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('blocked'); err.code = 'ECONNRESET'; throw err;
    });
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'http://cosrx.com\\@127.0.0.1/',
      timeoutMs: 3000,
      logger,
    });

    expect(zenrowsCalls().length).toBeGreaterThan(0);
    // Every vendor call (http AND the js_render retry) carries the normalised string.
    for (const call of zenrowsCalls()) {
      expect(call[1].params.url).toBe('http://cosrx.com/@127.0.0.1/');
      expect(call[1].params.url).not.toContain('\\');
    }
    // The precheck resolved the NORMALISED host, not a host read out of the raw string.
    expect(dns.looked).toContain('cosrx.com');
    expect(dns.looked).not.toContain('127.0.0.1');
    // The direct attempts were made on the normalised url too.
    const direct = out.attempts.filter((a) => a.provider === 'native');
    expect(direct.length).toBeGreaterThan(0);
    for (const a of direct) expect(String(a.__url)).not.toContain('\\');
    expect(out.used_unblock_vendor).toBe(true);
  });

  test('F1b: FAIL CLOSED — a precheck lookup that never answers refuses the vendor', async () => {
    /*
     * The precheck races its DNS lookup against a timer. When the timer won, the vendor used to be called
     * anyway ("not proven bad") with the caller's RAW string, because that branch carried no url. A URL whose
     * address was never checked must not reach the vendor at all.
     */
    const { fetchProductHtmlWithUnblockChain } = armLane({}, { dnsOptions: { stall: true } });
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('blocked'); err.code = 'ECONNRESET'; throw err;
    });

    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'http://cosrx.com\\@127.0.0.1/',
      timeoutMs: 3000,
    });

    expect(dns.looked).toContain('cosrx.com');
    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.used_unblock_vendor).toBe(false);
    // Recorded as a precheck TIMEOUT, not as a forbidden address: a slow resolver says nothing about the
    // address, and `pivota_ssrf*` would be reported as url_forbidden_address.
    expect(out.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ strategy: 'vendor_precheck', error_code: 'pivota_precheck_timeout' }),
    ]));
    expect(out.attempts.some((a) => String(a.error_code || '').startsWith('pivota_ssrf'))).toBe(false);
    expect(out.failure_code).toBe('url_fetch_timeout');
  });

  test('a slow resolver after a 403 keeps the 403 as the failure code (default config)', async () => {
    const { fetchProductHtmlWithUnblockChain } = armLane({ AURORA_BFF_URL_UNBLOCK_ONLY_ON_BLOCKED: 'true' }, {
      dnsOptions: { stall: true },
    });
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      return { status: 403, headers: {}, data: 'forbidden' };
    });

    const out = await fetchProductHtmlWithUnblockChain({ productUrl: 'https://cosrx.com/products/x', timeoutMs: 3000 });

    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.failure_code).toBe('url_fetch_forbidden_403');
  });

  test('NO VENDOR KEY: no precheck lookup at all, and the vendor attempts say vendor_not_configured as before', async () => {
    const { fetchProductHtmlWithUnblockChain } = armLane({
      AURORA_BFF_URL_UNBLOCK_ZENROWS_API_KEY: '',
      AURORA_BFF_URL_UNBLOCK_ONLY_ON_BLOCKED: 'true',
    }, { dnsOptions: { stall: true } });
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      return { status: 403, headers: {}, data: 'forbidden' };
    });

    const out = await fetchProductHtmlWithUnblockChain({ productUrl: 'https://cosrx.com/products/x', timeoutMs: 3000 });

    expect(dns.looked).toEqual([]);
    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.attempts.some((a) => a.strategy === 'vendor_precheck')).toBe(false);
    expect(out.attempts.filter((a) => a.provider === 'zenrows').map((a) => a.error_code))
      .toEqual(['vendor_not_configured', 'vendor_not_configured']);
    expect(out.failure_code).toBe('url_fetch_forbidden_403');
  });

  test.each([
    ['loopback', 'http://loopback.unblock.test/p'],
    ['private (RFC1918)', 'https://private.unblock.test/p'],
    ['link-local', 'https://linklocal.unblock.test/p'],
  ])('a host RESOLVING to a %s address is refused and the vendor never called', async (_label, productUrl) => {
    const { fetchProductHtmlWithUnblockChain } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('socket hang up'); err.code = 'ECONNRESET'; throw err;
    });

    const out = await fetchProductHtmlWithUnblockChain({ productUrl, timeoutMs: 3000 });

    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.used_unblock_vendor).toBe(false);
    expect(out.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ strategy: 'vendor_precheck', error_code: 'pivota_ssrf_refused' }),
    ]));
  });

  test('a host the resolver ANSWERS does not exist is still escalated (a prompt NXDOMAIN is not silence)', async () => {
    // The vendor exists to reach hosts our resolver cannot see. This is the deliberate counterpart of F1b:
    // only a resolver that never answers is refused.
    const { fetchProductHtmlWithUnblockChain } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('getaddrinfo ENOTFOUND'); err.code = 'ENOTFOUND'; throw err;
    });

    const out = await fetchProductHtmlWithUnblockChain({ productUrl: 'https://nxdomain.unblock.test/p', timeoutMs: 3000 });

    expect(dns.looked).toContain('nxdomain.unblock.test');
    expect(zenrowsCalls().length).toBeGreaterThan(0);
    expect(zenrowsCalls()[0][1].params.url).toBe('https://nxdomain.unblock.test/p');
  });

  test('the failure log names the normalised host only, never the raw string', async () => {
    const { fetchProductHtmlWithUnblockChain } = armLane({}, { dnsOptions: { stall: true } });
    getSpy.mockImplementation(async () => { const err = new Error('blocked'); err.code = 'ECONNRESET'; throw err; });
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    await fetchProductHtmlWithUnblockChain({ productUrl: 'http://cosrx.com\\@127.0.0.1/', timeoutMs: 3000, logger });

    const line = logger.debug.mock.calls.find(([, msg]) => /product url fetch fallback failed/.test(String(msg)));
    expect(line).toBeTruthy();
    expect(line[0].url_host).toBe('cosrx.com');
    expect(line[0].url).toBeUndefined();
    // Attempts carry their HOST, not the url they tried.
    expect(line[0].attempts.length).toBeGreaterThan(0);
    for (const a of line[0].attempts) {
      expect(a.__url).toBeUndefined();
      if (a.provider === 'native') expect(['cosrx.com', 'www.cosrx.com']).toContain(a.url_host);
    }
    const logged = JSON.stringify(line[0]);
    expect(logged).not.toContain('\\\\@');
    expect(logged).not.toContain('://');
  });

  test('the reco page fetch logs the normalised host only', async () => {
    dns = stubDns({ stall: true });
    const { lane, axiosInstance } = loadLaneWithVendorEnabled();
    getSpy = jest.spyOn(axiosInstance, 'get').mockImplementation(async () => {
      const err = new Error('blocked'); err.code = 'ECONNRESET'; throw err;
    });
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

    await lane.fetchProductPageHtmlForReco({ productUrl: 'http://cosrx.com\\@127.0.0.1/x?q=1', timeoutMs: 3000, logger });

    const line = logger.debug.mock.calls.find(([, msg]) => /reco blocks on-page html fetch failed/.test(String(msg)));
    expect(line).toBeTruthy();
    expect(line[0].url_host).toBe('cosrx.com');
    expect(line[0].url).toBeUndefined();
    expect(JSON.stringify(line[0])).not.toContain('://');
  });

  test('the ingredient-extraction failure warning logs the host only, never the url or attempt urls', async () => {
    dns = stubDns();
    const { lane, axiosInstance } = loadLaneWithVendorEnabled();
    const refuse = async () => { const err = new Error('blocked'); err.code = 'ECONNRESET'; throw err; };
    // Every outbound path this function could take is refused here, so the test cannot reach a real host.
    getSpy = jest.spyOn(axiosInstance, 'get').mockImplementation(refuse);
    const postSpy = jest.spyOn(axiosInstance, 'post').mockImplementation(refuse);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(refuse);
    // eslint-disable-next-line global-require
    const nock = require('nock');
    nock.disableNetConnect();
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    try {
      await lane.buildProductAnalysisFromUrlIngredients({
        productUrl: 'https://shop.example.invalid/p/secret-path?token=abc123',
        lang: 'EN',
        logger,
      });
    } finally {
      postSpy.mockRestore();
      fetchSpy.mockRestore();
      nock.enableNetConnect();
    }

    const line = logger.warn.mock.calls.find(([, msg]) => /product URL ingredient extraction failed/.test(String(msg)));
    expect(line).toBeTruthy();
    expect(line[0].url_host).toBe('shop.example.invalid');
    expect(line[0].url).toBeUndefined();
    expect(line[0].attempts.length).toBeGreaterThan(0);
    for (const a of line[0].attempts) expect(a.__url).toBeUndefined();
    const logged = JSON.stringify(line[0]);
    expect(logged).not.toContain('://');
    expect(logged).not.toContain('secret-path');
    expect(logged).not.toContain('abc123');
  });

  test('a retail page fetch returns the normalised url, never the raw text', async () => {
    const { fetchRetailProductPage } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('blocked'); err.code = 'ECONNRESET'; throw err;
    });

    const out = await fetchRetailProductPage({ productUrl: 'http://cosrx.com\\@127.0.0.1/', timeoutMs: 3000 });
    expect(out.url).toBe('http://cosrx.com/@127.0.0.1/');
    const refused = await fetchRetailProductPage({ productUrl: 'http://127.0.0.1/x', timeoutMs: 3000 });
    expect(refused.url).toBeNull();
  });

  test('F4: a refusal on the www HOST VARIANT does not withhold the vendor for a public canonical url', async () => {
    /*
     * The evidence guard must reason about the url the VENDOR will get, not about a different host that
     * happened to be tried. A merchant whose `www.` label CNAMEs into private space would otherwise lose
     * the fallback for a perfectly public canonical URL — safe direction, but a silent feature loss.
     */
    const { fetchProductHtmlWithUnblockChain } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      if (String(url).includes('www.cosrx.com')) {
        const bad = new Error('resolved to a non-public address');
        bad.code = 'PIVOTA_SSRF_REFUSED';
        throw bad;
      }
      const err = new Error('blocked'); err.code = 'ECONNRESET'; throw err;
    });

    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'https://cosrx.com/products/x',
      timeoutMs: 3000,
      allowHostVariant: true,
    });

    // The variant WAS refused...
    expect(out.attempts.some((a) => String(a.error_code || '') === 'pivota_ssrf_refused')).toBe(true);
    // ...and the vendor still ran for the canonical url, which is public.
    expect(zenrowsCalls().length).toBeGreaterThan(0);
    expect(zenrowsCalls()[0][1].params.url).toBe('https://cosrx.com/products/x');
  });

  test('F2: an address refusal outranks a preceding 403 on the failure_code dial', async () => {
    /*
     * In the DEFAULT config the precheck is only reachable AFTER a 403/406/429 — that is what lets the
     * vendor run at all — so a status-first `buildUrlFetchFailureCode` reported `url_fetch_forbidden_403`
     * and the `url_forbidden_address` dial stayed silent for exactly the case this PR added.
     */
    const { fetchProductHtmlWithUnblockChain } = armLane({
      AURORA_BFF_URL_UNBLOCK_ONLY_ON_BLOCKED: 'true',
    });
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      return { status: 403, headers: {}, data: 'forbidden' };
    });

    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'http://private.unblock.test:8080/admin',
      timeoutMs: 3000,
    });

    expect(zenrowsCalls()).toHaveLength(0);
    expect(out.attempts.some((a) => a.strategy === 'vendor_precheck')).toBe(true);
    expect(out.failure_code).toBe('url_forbidden_address');
  });

  test('POSITIVE CONTROL: a public host that merely fails IS still escalated to the vendor', async () => {
    /*
     * Without this the suite is satisfied by a build that simply never calls the vendor, which would
     * "pass" while deleting a shipped feature. A public hostname that fails for an ordinary reason must
     * still reach zenrows — the gate discriminates on ADDRESS, not on failure.
     */
    const { fetchProductHtmlWithUnblockChain } = armLane();
    getSpy.mockImplementation(async (url) => {
      if (String(url).includes('api.zenrows.com')) {
        return { status: 200, headers: {}, data: '<html>via vendor</html>' };
      }
      const err = new Error('blocked'); err.code = 'ECONNRESET';
      throw err;
    });

    const out = await fetchProductHtmlWithUnblockChain({
      productUrl: 'https://cosrx.com/products/some-product',
      timeoutMs: 3000,
    });

    expect(zenrowsCalls().length).toBeGreaterThan(0);
    // ...and the vendor's url parameter is the caller's public URL, unchanged.
    expect(zenrowsCalls()[0][1].params.url).toBe('https://cosrx.com/products/some-product');
    expect(out.ok).toBe(true);
    expect(out.used_unblock_vendor).toBe(true);
  });
});


describe('createPublicHostCheck is the vendor-side address rule (isolates guard (b))', () => {
  /*
   * ISOLATES GUARD (b). In the lane, guard (a) masks this one under mutation, so the check is pinned
   * directly. A mutant that makes it answer `ok: true` on a resolver error survives every lane test and
   * dies here.
   */
  const { createPublicHostCheck } = require('../src/services/publicUrlFetch');

  test.each([
    ['an IPv4 literal', 'http://127.0.0.1:8080/x', 'PIVOTA_SSRF_LITERAL'],
    ['the metadata address', 'http://169.254.169.254/', 'PIVOTA_SSRF_LITERAL'],
    ['an IPv6 literal', 'http://[::1]/x', 'PIVOTA_SSRF_LITERAL'],
    ['a non-http scheme', 'file:///etc/passwd', 'PIVOTA_SSRF_SCHEME'],
    ['userinfo', 'https://u:p@cosrx.com/x', 'PIVOTA_SSRF_USERINFO'],
  ])('refuses %s before any resolution', async (_label, url, code) => {
    await expect(createPublicHostCheck()(url)).resolves.toEqual({ ok: false, code, reason: 'address_refused', url: null });
  });

  test('refuses a hostname whose DNS answer is private', async () => {
    const privateAnswer = (hostname, options, cb) => cb(null, [{ address: '10.0.0.7', family: 4 }]);
    const check = createPublicHostCheck(privateAnswer);
    await expect(check('http://private.example:8080/x')).resolves.toEqual({
      ok: false, code: 'PIVOTA_SSRF_REFUSED', reason: 'address_refused', url: null,
    });
  });

  test.each([
    ['a Cloud Run URL', 'https://pivota-svc-abc123-uc.a.run.app/admin'],
    ['a Cloud Functions URL', 'https://us-central1-proj.cloudfunctions.net/fn'],
    ['an App Engine URL', 'https://proj.appspot.com/x'],
    ['the metadata server name', 'http://metadata.google.internal/computeMetadata/v1/'],
    ['localhost', 'http://localhost:8080/x'],
    ['a wildcard-IP DNS name', 'http://10.0.0.7.nip.io/x'],
  ])('refuses %s by NAME, before any lookup', async (_label, url) => {
    // A lookup that would call the host PUBLIC: the refusal can only come from the name rule.
    const lookup = jest.fn((hostname, options, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }]));
    await expect(createPublicHostCheck(lookup)(url)).resolves.toEqual({
      ok: false, code: 'PIVOTA_SSRF_NAME', reason: 'address_refused', url: null,
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  test('refuses a MIXED public+private answer, not just an all-private one', async () => {
    // The bypass a naive "is the first record public?" check waves through. The rule lives in
    // createPublicOnlyLookup and is reused here rather than restated, so this pins that reuse.
    const mixed = (hostname, options, cb) => cb(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    await expect(createPublicHostCheck(mixed)('http://mixed.example/x')).resolves.toEqual({
      ok: false, code: 'PIVOTA_SSRF_REFUSED', reason: 'address_refused', url: null,
    });
  });

  test('an UNRESOLVABLE host is allowed through — a DNS failure is not evidence of a private address', async () => {
    /*
     * This distinction is load-bearing and I got it wrong first: the check originally treated ANY
     * resolver error as a refusal, which deleted the unblock vendor for every host our resolver cannot
     * see. An existing suite caught it — `escalates to zenrows when native attempts are blocked` uses
     * the fixture host `blocked.example`, which does not resolve at all — and a transient DNS blip would
     * have disabled the fallback fleet-wide.
     *
     * Failing open here is bounded: the vendor fetches from ITS network, so an unresolvable name cannot
     * reach OUR private space through this path. Our own egress stays fenced by createPublicUrlFetch.
     */
    const nxdomain = (hostname, options, cb) => {
      const err = new Error('getaddrinfo ENOTFOUND');
      err.code = 'ENOTFOUND';
      cb(err);
    };
    await expect(createPublicHostCheck(nxdomain)('https://blocked.example/product')).resolves.toEqual({
      ok: true, code: null, reason: 'unresolved', url: 'https://blocked.example/product',
    });
  });

  test('a definite private answer is still refused, and says so distinctly', async () => {
    // The counterpart to the above: the two outcomes must stay DISTINGUISHABLE, or the fix that made
    // unresolvable hosts pass would also have made private ones pass.
    const priv = (hostname, options, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
    await expect(createPublicHostCheck(priv)('https://evil.example/x')).resolves.toEqual({
      ok: false, code: 'PIVOTA_SSRF_REFUSED', reason: 'address_refused', url: null,
    });
  });

  test('POSITIVE COUNTERPART: an all-public answer is allowed', async () => {
    const publicOnly = (hostname, options, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);
    await expect(createPublicHostCheck(publicOnly)('https://cosrx.com/x')).resolves.toEqual({
      ok: true, code: null, reason: 'public', url: 'https://cosrx.com/x',
    });
  });
});
